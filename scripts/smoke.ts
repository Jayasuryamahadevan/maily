/**
 * End-to-end smoke test against a running local stack (API + worker + Mailpit), exercising the
 * product the way a customer does: magic-link sign-in, campaign preflight and send, delivery,
 * a tracked click, and an RFC 8058 one-click unsubscribe.
 *
 *   docker compose up -d && pnpm db:migrate && pnpm db:seed
 *   (start the API and worker with RELAY_DEV_SKIP_DNS=true), then:
 *   pnpm smoke
 *
 * Development only: it reads mail from Mailpit and sends to the seeded example.com audience.
 */
const API = process.env.SMOKE_API_URL ?? 'http://localhost:4000';
const MAILPIT = process.env.SMOKE_MAILPIT_URL ?? 'http://localhost:8025';
const EMAIL = process.env.RELAY_SEED_EMAIL ?? 'demo@relay.test';

let cookie = '';
let csrf = '';

function step(msg: string) { console.log(`• ${msg}`); }
function fail(msg: string): never { console.error(`✗ ${msg}`); process.exit(1); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { 'x-relay-csrf': csrf } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) fail(`${method} ${path} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined>, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

async function mailpitLatest(to: string, since: number) {
  const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=5`);
  const j = await r.json() as { messages: { ID: string; Created: string; Subject: string }[] };
  return j.messages.find((m) => new Date(m.Created).getTime() >= since) ?? null;
}

async function main() {
  const started = Date.now() - 1000;
  const ready = await fetch(`${API}/readyz`).catch(() => null);
  if (!ready?.ok) fail(`API not ready at ${API}`);

  step(`sign in as ${EMAIL} via magic link`);
  await api('POST', '/v1/auth/login', { email: EMAIL });
  const loginMail = await until('login email', () => mailpitLatest(EMAIL, started));
  const loginBody = await (await fetch(`${MAILPIT}/api/v1/message/${loginMail.ID}`)).json() as { Text: string };
  const token = /token=([A-Za-z0-9_-]+)/.exec(loginBody.Text)?.[1] ?? fail('no token in login email');
  const verify = await fetch(`${API}/v1/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  if (!verify.ok) fail(`verify → ${verify.status}`);
  cookie = (verify.headers.get('set-cookie') ?? '').split(';')[0]!;
  csrf = ((await verify.json()) as { csrfToken: string }).csrfToken;

  const who = await api('GET', '/v1/auth/whoami');
  const brand = who.orgs.flatMap((o: any) => o.brands).find((b: any) => b.slug === 'northwind') ?? fail('seeded brand not found (run pnpm db:seed)');
  const b = `/v1/brands/${brand.id}`;

  const [templates, lists] = await Promise.all([api('GET', `${b}/templates`), api('GET', `${b}/lists`)]);
  const template = templates.data.find((t: any) => t.name === 'Autumn launch') ?? fail('seeded template missing');
  // A fresh subscriber per run keeps the test repeatable (the run ends by unsubscribing them).
  const list = lists.data.find((l: any) => l.name === 'Smoke tests')
    ?? await api('POST', `${b}/lists`, { name: 'Smoke tests', doubleOptIn: false });
  const recipient = `smoke+${Date.now()}@example.com`;
  const person = await api('POST', `${b}/profiles`, { email: recipient, firstName: 'Smoke', consent: { state: 'subscribed', source: 'smoke-test' } });
  await api('POST', `${b}/lists/${list.id}/members`, { profileIds: [person.id] });

  step('create campaign and run preflight');
  const subject = `Smoke test ${new Date().toISOString()}`;
  const campaign = await api('POST', `${b}/campaigns`, {
    name: subject, templateId: template.id, subject, audience: { include: [{ type: 'list', id: list.id }], exclude: [] }, smartSendingHours: 0,
  });
  const pre = await api('POST', `${b}/campaigns/${campaign.id}/preflight`);
  if (pre.blocking.length) fail(`preflight blocked: ${pre.blocking.join('; ')} (is the worker/API running with RELAY_DEV_SKIP_DNS=true?)`);
  console.log(`  audience ${pre.audienceSize}, estimated sends ${pre.estimatedSends}`);

  step('schedule (send now) and wait for the worker');
  await api('POST', `${b}/campaigns/${campaign.id}/schedule`, {});
  const sent = await until('campaign sent', async () => {
    const c = await api('GET', `${b}/campaigns/${campaign.id}`);
    return c.status === 'sent' ? c : null;
  }, 120_000);
  console.log(`  status ${sent.status}`);

  const mail = await until(`delivery to ${recipient}`, async () => {
    const m = await mailpitLatest(recipient, started);
    return m?.Subject === subject ? m : null;
  });
  const full = await (await fetch(`${MAILPIT}/api/v1/message/${mail.ID}`)).json() as { HTML: string };
  const headers = await (await fetch(`${MAILPIT}/api/v1/message/${mail.ID}/headers`)).json() as Record<string, string[]>;
  if (!headers['Dkim-Signature']?.length) fail('message is not DKIM-signed');
  console.log(`  delivered to ${recipient} (DKIM-signed)`);

  step('open the signed preference centre');
  const preferenceUrl = /href="([^"']*\/p\/[^"']+)"/.exec(full.HTML)?.[1]?.replace(/&amp;/g, '&') ?? fail('no preferences link in email');
  const preferences = await fetch(preferenceUrl);
  if (!preferences.ok || !(await preferences.text()).includes('Email preferences')) fail(`preferences page → ${preferences.status}`);
  console.log('  preference centre opened without changing consent');

  step('follow a tracked click');
  // Skip the invisible honeypot link (its signed payload carries h=1); follow a real one.
  const links = [...full.HTML.matchAll(/href="([^"]*\/t\/c\/[^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));
  const payload = (u: string) => JSON.parse(Buffer.from(u.split('/t/c/')[1]!.split('.')[0]!, 'base64url').toString());
  const click = links.find((u) => !payload(u).h) ?? fail('no tracked link in email');
  const clickRes = await fetch(click, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) smoke-test' } });
  if (clickRes.status !== 302) fail(`click → ${clickRes.status}`);
  console.log(`  302 → ${clickRes.headers.get('location')}`);

  step('one-click unsubscribe (RFC 8058)');
  const listUnsub = headers['List-Unsubscribe']?.[0] ?? fail('no List-Unsubscribe header');
  const unsubUrl = /<(https?:[^>]+)>/.exec(listUnsub)?.[1] ?? fail('no https unsubscribe URL in header');
  if (headers['List-Unsubscribe-Post']?.[0] !== 'List-Unsubscribe=One-Click') fail('missing List-Unsubscribe-Post header');
  const u = await fetch(unsubUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  if (!u.ok) fail(`one-click unsubscribe → ${u.status}`);
  const p = await api('GET', `${b}/profiles/${person.id}`);
  if (p?.emailConsent !== 'unsubscribed' || !p.suppression) fail(`profile not unsubscribed: ${JSON.stringify(p)}`);
  console.log(`  ${recipient} is unsubscribed and suppressed (${p.suppression.reason})`);
  console.log('\n✓ smoke test passed');
}

main().catch((e) => fail(String(e?.stack ?? e)));
