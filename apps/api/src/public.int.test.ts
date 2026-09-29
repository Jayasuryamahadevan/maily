import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256, signToken } from '@relay/core';
import { Db, one, many } from '@relay/db';
import { buildApp } from './main.js';

// Public, unauthenticated surface: tracking, unsubscribe, browser events and signup forms. Tokens are
// signed with the same key the app is configured with, exactly as the worker signs them in email.
const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const SIGNING_KEY = 'integration-signing-key';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = SIGNING_KEY;
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const otherBrandId = randomUUID();
const keyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const auth = { authorization: `Bearer ${apiKey}` };
let app: Awaited<ReturnType<typeof buildApp>>['app'];
let publicKey: string;
let listId: string;

const HUMAN_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
let ipCounter = 10;
/** A fresh documentation-range IP per scenario keeps the per-IP limits independent. */
const nextIp = () => `198.51.100.${ipCounter++}`;

async function profile(email: string, consent = 'subscribed') {
  const r = await one(owner.pool, `INSERT INTO profiles (brand_id, email, email_consent, consent_source, consent_at) VALUES ($1,$2,$3,'test', now()) RETURNING id`,
    [brandId, email, consent]);
  return r!.id as string;
}

async function message(profileId: string, email: string, sentSecondsAgo = 3600) {
  const r = await one(owner.pool,
    `INSERT INTO messages (brand_id, profile_id, idempotency_key, status, decision, to_email, subject, sent_at)
     VALUES ($1,$2,$3,'sent','{}'::jsonb,$4,'Hello', now() - make_interval(secs => $5)) RETURNING id`,
    [brandId, profileId, randomUUID(), email, sentSecondsAgo]);
  return r!.id as string;
}

const tok = (purpose: string, payload: Record<string, unknown>) => signToken(payload, SIGNING_KEY, purpose);
const events = (messageId: string, type: string) =>
  many(owner.pool, `SELECT machine, machine_reasons, detail FROM message_events WHERE message_id = $1 AND type = $2 ORDER BY id`, [messageId, type]);

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Public routes integration test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug, postal_address) VALUES ($1,$2,'Acme & <Sons>',$3,'1 Main St, Springfield')`,
    [brandId, orgId, `public-${brandId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Other brand',$3)`, [otherBrandId, orgId, `public-o-${otherBrandId.slice(0, 8)}`]);
  await owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'forms test key',$3,$4,$5,false)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), ['lists:read', 'lists:write']]);
  publicKey = (await one(owner.pool, `SELECT public_key FROM brands WHERE id = $1`, [brandId]))!.public_key;
  listId = (await one(owner.pool, `INSERT INTO lists (brand_id, name, double_opt_in) VALUES ($1,'Newsletter',false) RETURNING id`, [brandId]))!.id;
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE '%:ip:198.51.100.%' OR subject LIKE '%:ip:127.0.0.1'`);
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1::uuid[])`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1::uuid[])`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM message_events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM messages WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM form_submissions WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM suppressions WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM deliverability_daily WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE '%:ip:198.51.100.%' OR subject LIKE '%:ip:127.0.0.1' OR subject LIKE $1`,
    [`http:%:key:${keyId}`]);
  await owner.end();
});

describe('open and click tracking', () => {
  it('always returns a no-store GIF and classifies Apple MPP-style opens as machine', async () => {
    const pid = await profile('opener@example.test');
    const mid = await message(pid, 'opener@example.test');
    const t = tok('open', { b: brandId, m: mid, p: pid });

    const mpp = await app.inject({ method: 'GET', url: `/t/o/${t}.gif`, headers: { 'user-agent': 'Mozilla/5.0' }, remoteAddress: '17.58.1.1' });
    expect(mpp.statusCode).toBe(200);
    expect(mpp.headers['content-type']).toBe('image/gif');
    expect(mpp.headers['cache-control']).toContain('no-store');
    expect(mpp.rawPayload.subarray(0, 6).toString()).toBe('GIF89a');

    const human = await app.inject({ method: 'GET', url: `/t/o/${t}.gif`, headers: { 'user-agent': HUMAN_UA }, remoteAddress: nextIp() });
    expect(human.statusCode).toBe(200);
    const opens = await events(mid, 'open');
    expect(opens).toHaveLength(2);
    expect(opens[0]).toMatchObject({ machine: true });
    expect(opens[0]!.machine_reasons).toEqual(expect.arrayContaining(['apple_mpp_proxy', 'generic_user_agent']));
    expect(opens[1]).toMatchObject({ machine: false });

    const bad = await app.inject({ method: 'GET', url: `/t/o/${t.slice(0, -2)}xx.gif` });
    expect(bad.statusCode).toBe(200);
    expect(bad.headers['content-type']).toBe('image/gif');
    expect(await events(mid, 'open')).toHaveLength(2);
  });

  it('redirects a valid click, records it, and refuses tampered or non-http tokens without redirecting', async () => {
    const pid = await profile('clicker@example.test');
    const mid = await message(pid, 'clicker@example.test');
    const url = 'https://shop.example.test/products/1?utm_source=relay';
    const t = tok('click', { b: brandId, m: mid, p: pid, u: url, i: 2 });

    const ok = await app.inject({ method: 'GET', url: `/t/c/${t}`, headers: { 'user-agent': HUMAN_UA }, remoteAddress: nextIp() });
    expect(ok.statusCode).toBe(302);
    expect(ok.headers.location).toBe(url);
    expect(ok.headers['referrer-policy']).toBe('no-referrer');
    const clicks = await events(mid, 'click');
    expect(clicks).toHaveLength(1);
    expect(clicks[0]).toMatchObject({ machine: false, detail: { url, index: 2 } });

    const tampered = `${t.slice(0, -1)}${t.endsWith('A') ? 'B' : 'A'}`;
    const bad = await app.inject({ method: 'GET', url: `/t/c/${tampered}`, headers: { 'user-agent': HUMAN_UA } });
    expect(bad.statusCode).toBe(404);
    expect(bad.headers.location).toBeUndefined();
    expect(bad.headers['content-type']).toContain('text/html');

    const js = tok('click', { b: brandId, m: mid, p: pid, u: 'javascript:alert(1)', i: 3 });
    const jsRes = await app.inject({ method: 'GET', url: `/t/c/${js}` });
    expect(jsRes.statusCode).toBe(404);
    expect(jsRes.headers.location).toBeUndefined();
    expect(await events(mid, 'click')).toHaveLength(1);
  });

  it('classifies honeypot link clicks as machine', async () => {
    const pid = await profile('scanner@example.test');
    const mid = await message(pid, 'scanner@example.test');
    const t = tok('click', { b: brandId, m: mid, p: pid, u: 'http://localhost:3000/', i: -1, h: 1 });
    const res = await app.inject({ method: 'GET', url: `/t/c/${t}`, headers: { 'user-agent': HUMAN_UA }, remoteAddress: nextIp() });
    expect(res.statusCode).toBe(302);
    const clicks = await events(mid, 'click');
    expect(clicks[0]!.machine).toBe(true);
    expect(clicks[0]!.machine_reasons).toContain('honeypot_link');
  });
});

describe('unsubscribe', () => {
  it('GET shows a confirmation form and does not unsubscribe', async () => {
    const pid = await profile('reader@example.test');
    const mid = await message(pid, 'reader@example.test');
    const res = await app.inject({ method: 'GET', url: `/u/${tok('unsub', { b: brandId, m: mid, p: pid })}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).toContain('<form method="post"');
    expect(res.body).toContain('Acme &amp; &lt;Sons&gt;'); // brand name is escaped
    expect(res.body).not.toContain('reader@example.test'); // address is masked
    const p = await one(owner.pool, `SELECT email_consent FROM profiles WHERE id = $1`, [pid]);
    expect(p!.email_consent).toBe('subscribed');
    expect(await events(mid, 'unsubscribe')).toHaveLength(0);
  });

  it('RFC 8058 one-click POST unsubscribes and suppresses immediately, idempotently', async () => {
    const pid = await profile('leaver@example.test');
    const mid = await message(pid, 'leaver@example.test');
    const url = `/u/${tok('unsub', { b: brandId, m: mid, p: pid })}`;
    const post = () => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click', remoteAddress: '209.85.220.41' });

    const first = await post();
    expect(first.statusCode).toBe(200);
    expect(first.body).toBe('Unsubscribed');
    const p = await one(owner.pool, `SELECT email_consent FROM profiles WHERE id = $1`, [pid]);
    expect(p!.email_consent).toBe('unsubscribed');
    const sup = await one(owner.pool, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = 'leaver@example.test'`, [brandId]);
    expect(sup!.reason).toBe('unsubscribe');
    const unsubs = await events(mid, 'unsubscribe');
    expect(unsubs).toHaveLength(1);
    expect(unsubs[0]!.detail).toMatchObject({ method: 'one_click' });

    const again = await post();
    expect(again.statusCode).toBe(200);
    expect(await events(mid, 'unsubscribe')).toHaveLength(1);

    const page = await app.inject({ method: 'GET', url });
    expect(page.body).toContain('already unsubscribed');
    expect(page.body).not.toContain('<form');
  });

  it('accepts a multipart one-click body and the confirmation-page form POST', async () => {
    const pid = await profile('multi@example.test');
    const mid = await message(pid, 'multi@example.test');
    const boundary = 'relayboundary';
    const res = await app.inject({
      method: 'POST', url: `/u/${tok('unsub', { b: brandId, m: mid, p: pid })}`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--${boundary}--\r\n`,
    });
    expect(res.statusCode).toBe(200);
    expect((await events(mid, 'unsubscribe'))[0]!.detail).toMatchObject({ method: 'one_click' });

    const pid2 = await profile('button@example.test');
    const mid2 = await message(pid2, 'button@example.test');
    const form = await app.inject({ method: 'POST', url: `/u/${tok('unsub', { b: brandId, m: mid2, p: pid2 })}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'confirm=1' });
    expect(form.statusCode).toBe(200);
    expect(form.headers['content-type']).toContain('text/html');
    expect(form.body).toContain('You are unsubscribed');
    expect((await events(mid2, 'unsubscribe'))[0]!.detail).toMatchObject({ method: 'link' });
    expect((await one(owner.pool, `SELECT email_consent FROM profiles WHERE id = $1`, [pid2]))!.email_consent).toBe('unsubscribed');
  });

  it('renders the template preview page and rejects invalid tokens', async () => {
    const preview = await app.inject({ method: 'GET', url: '/u/preview' });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toContain('preview');
    const bad = await app.inject({ method: 'POST', url: '/u/not-a-token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' });
    expect(bad.statusCode).toBe(404);
  });
});

describe('subscription preferences', () => {
  it('renders a signed preference centre and records only explicit topic changes', async () => {
    const pid = await profile('preferences@example.test');
    const mid = await message(pid, 'preferences@example.test');
    const defaultTopic = await one(owner.pool, `SELECT id FROM subscription_topics WHERE brand_id = $1 AND is_default`, [brandId]);
    const customTopic = await one(owner.pool,
      `INSERT INTO subscription_topics (brand_id, name, description, default_subscribed) VALUES ($1,'Product launches','New releases',true) RETURNING id`, [brandId]);
    const url = `/p/${tok('preferences', { b: brandId, m: mid, p: pid })}`;

    const page = await app.inject({ method: 'GET', url });
    expect(page.statusCode).toBe(200);
    expect(page.headers['cache-control']).toContain('no-store');
    expect(page.body).toContain('Marketing emails');
    expect(page.body).toContain('Product launches');
    expect(page.body).not.toContain('preferences@example.test');
    expect((await one(owner.pool, `SELECT count(*)::int AS n FROM profile_topic_preference_events WHERE brand_id = $1 AND profile_id = $2`, [brandId, pid]))!.n).toBe(0);

    // Leave only Product launches selected. The default topic becomes an explicit opt-out; the
    // custom topic stays at its subscribed default and therefore produces no needless history row.
    const saved = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `intent=preferences&topic=${customTopic!.id}` });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).toContain('Preferences saved');
    const pref = await one(owner.pool, `SELECT state FROM profile_topic_preferences WHERE brand_id = $1 AND profile_id = $2 AND topic_id = $3`, [brandId, pid, defaultTopic!.id]);
    expect(pref!.state).toBe('unsubscribed');
    expect(await one(owner.pool, `SELECT state FROM profile_topic_preferences WHERE brand_id = $1 AND profile_id = $2 AND topic_id = $3`, [brandId, pid, customTopic!.id])).toBeNull();
    const evidence = await one(owner.pool, `SELECT state, source, message_id FROM profile_topic_preference_events WHERE brand_id = $1 AND profile_id = $2`, [brandId, pid]);
    expect(evidence).toMatchObject({ state: 'unsubscribed', source: `preferences:${mid}`, message_id: mid });

    // Token-authorized like /u/*: an ambient Relay session cookie (tracking host on the app's domain)
    // must not turn the recipient's form POST into a CSRF failure.
    const userId = randomUUID();
    const session = `pref-session-${randomUUID()}`;
    await owner.query(`INSERT INTO users (id, email) VALUES ($1,$2)`, [userId, `pref-${userId.slice(0, 8)}@example.test`]);
    await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, expires_at) VALUES ($1,$2,'csrf',true, now() + interval '1 hour')`, [sha256(session), userId]);
    try {
      const withCookie = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `relay_session=${session}` },
        payload: `intent=preferences&topic=${customTopic!.id}` });
      expect(withCookie.statusCode).toBe(200);
      // A token minted for another purpose (unsubscribe) is not a preferences token.
      const wrong = await app.inject({ method: 'POST', url: `/p/${tok('unsubscribe', { b: brandId, m: mid, p: pid })}`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `intent=preferences` });
      expect(wrong.statusCode).toBeGreaterThanOrEqual(400);
    } finally {
      await owner.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }

    // GET must remain scanner-safe: it can display the changed state but cannot mutate it.
    const again = await app.inject({ method: 'GET', url });
    expect(again.body).not.toMatch(new RegExp(`value="${defaultTopic!.id}" checked`));
    expect((await one(owner.pool, `SELECT count(*)::int AS n FROM profile_topic_preference_events WHERE brand_id = $1 AND profile_id = $2`, [brandId, pid]))!.n).toBe(1);
  });
});

describe('/v1/track', () => {
  it('ingests a browser event for an email without touching consent', async () => {
    const ip = nextIp();
    // A public storefront key may annotate a known profile, but must never create arbitrary
    // profiles (which would let anyone inflate a merchant's billable database).
    await profile('shopper@example.test', 'never_subscribed');
    const res = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip,
      headers: { origin: 'https://shop.example.test' },
      payload: { pk: publicKey, metric: 'Viewed Product', email: 'Shopper@Example.test', properties: { sku: 'A1' } } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: true });
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    const p = await one(owner.pool, `SELECT id, email_consent FROM profiles WHERE brand_id = $1 AND email = 'shopper@example.test'`, [brandId]);
    expect(p!.email_consent).toBe('never_subscribed');
    const ev = await one(owner.pool, `SELECT source, properties FROM events WHERE brand_id = $1 AND profile_id = $2 AND metric = 'Viewed Product'`, [brandId, p!.id]);
    expect(ev).toMatchObject({ source: 'browser', properties: { sku: 'A1' } });

    // sendBeacon-style text/plain JSON body
    const beacon = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip, headers: { 'content-type': 'text/plain' },
      payload: JSON.stringify({ pk: publicKey, metric: 'Added to Cart', email: 'shopper@example.test' }) });
    expect(beacon.statusCode).toBe(202);

    const unknown = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip,
      payload: { pk: publicKey, metric: 'Viewed Product', email: 'unknown@example.test' } });
    expect(unknown.statusCode).toBe(202);
    expect(unknown.json()).toEqual({ accepted: false, reason: 'unknown_profile' });
  });

  it('strips links to hosts that are not the brand\'s own, and records what it removed', async () => {
    const ip = nextIp();
    const shopHost = `acme-${brandId.slice(0, 8)}.myshopify.com`;
    await owner.query(`INSERT INTO integrations (brand_id, provider, external_account, status) VALUES ($1,'shopify',$2,'active')`, [brandId, shopHost]);
    await owner.query(`UPDATE brands SET settings = settings || '{"storefrontHosts":["acme-sons.example"]}'::jsonb WHERE id = $1`, [brandId]);
    const pid = await profile('cart@example.test', 'subscribed');
    const res = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip, payload: {
      pk: publicKey, metric: 'Started Checkout', email: 'cart@example.test', properties: {
        recoveryUrl: 'https://acme-login.evil.example/cart', url: `https://${shopHost}/checkouts/cn/abc`,
        items: [{ title: 'Boot', productUrl: 'https://www.acme-sons.example/products/boot' }, { title: 'Hat', productUrl: 'javascript:alert(1)' }],
        $stripped_urls: [],
      } } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: true, strippedProperties: ['recoveryUrl', 'items[1].productUrl', '$stripped_urls'] });
    const ev = await one(owner.pool, `SELECT properties FROM events WHERE brand_id = $1 AND profile_id = $2 AND metric = 'Started Checkout'`, [brandId, pid]);
    expect(ev!.properties).toEqual({
      url: `https://${shopHost}/checkouts/cn/abc`,
      items: [{ title: 'Boot', productUrl: 'https://www.acme-sons.example/products/boot' }, { title: 'Hat' }],
      $stripped_urls: ['recoveryUrl', 'items[1].productUrl', '$stripped_urls'],
    });
  });

  it('answers CORS preflight and rejects reserved metrics, unknown keys and anonymous-only events', async () => {
    const pre = await app.inject({ method: 'OPTIONS', url: '/v1/track',
      headers: { origin: 'https://shop.example.test', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('*');

    const ip = nextIp();
    const reserved = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip, payload: { pk: publicKey, metric: 'Placed Order', email: 'x@example.test' } });
    expect(reserved.statusCode).toBe(422);
    const lifecycle = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip, payload: { pk: publicKey, metric: 'subscribed', email: 'x@example.test' } });
    expect(lifecycle.statusCode).toBe(422);
    const unknown = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip, payload: { pk: 'pk_000000000000000000000000', metric: 'Viewed Product', email: 'x@example.test' } });
    expect(unknown.statusCode).toBe(404);
    const anon = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip, payload: { pk: publicKey, metric: 'Viewed Product', anonymousId: 'abc' } });
    expect(anon.statusCode).toBe(202);
    expect(anon.json()).toEqual({ accepted: false, reason: 'no_identity' });
    const big = await app.inject({ method: 'POST', url: '/v1/track', remoteAddress: ip,
      payload: { pk: publicKey, metric: 'Viewed Product', email: 'x@example.test', properties: { blob: 'x'.repeat(9000) } } });
    expect(big.statusCode).toBe(422);
  });
});

describe('forms', () => {
  const create = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/v1/brands/${brandId}/forms`, headers: auth, payload });
  /** A timing token issued `ageMs` ago, signed directly (the endpoint only issues fresh ones). */
  const aged = (formId: string, ageMs: number) => tok('form', { f: formId, t: Date.now() - ageMs });
  const submit = (formId: string, payload: Record<string, unknown>, ip = nextIp()) =>
    app.inject({ method: 'POST', url: `/v1/forms/${formId}/submit`, remoteAddress: ip, payload });
  const submission = (email: string) => one(owner.pool, `SELECT * FROM form_submissions WHERE brand_id = $1 AND email = $2 ORDER BY created_at DESC LIMIT 1`, [brandId, email]);

  it('supports CRUD shaped like the web SignupForm and validates the list', async () => {
    const otherList = (await one(owner.pool, `INSERT INTO lists (brand_id, name) VALUES ($1,'Theirs') RETURNING id`, [otherBrandId]))!.id;
    const foreign = await create({ name: 'Bad', listId: otherList });
    expect(foreign.statusCode).toBe(422);

    const res = await create({ name: 'Footer', listId, fields: [{ key: 'first_name', label: 'First name' }] });
    expect(res.statusCode).toBe(201);
    const f = res.json();
    expect(f).toMatchObject({ name: 'Footer', listId, doubleOptIn: true, submissions: 0, status: 'live', successMessage: 'Thanks for subscribing!' });
    expect(f.fields).toEqual([{ key: 'email', label: 'Email', required: true, type: 'email' }, { key: 'first_name', label: 'First name', type: 'text' }]);

    const list = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/forms?limit=100`, headers: auth });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.map((x: any) => x.id)).toContain(f.id);

    const patched = await app.inject({ method: 'PATCH', url: `/v1/brands/${brandId}/forms/${f.id}`, headers: auth,
      payload: { name: 'Footer v2', listId: null, doubleOptIn: false, consentText: null, successMessage: 'Welcome!' } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ name: 'Footer v2', listId: null, doubleOptIn: false, successMessage: 'Welcome!',
      consentText: 'I agree to receive marketing emails. Unsubscribe anytime.' });

    const js = await app.inject({ method: 'GET', url: `/v1/forms/${f.id}/embed.js` });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toContain('application/javascript');
    expect(js.body).toContain('Welcome!');
    expect(() => new Function(js.body)).not.toThrow(); // the generated script at least parses

    const del = await app.inject({ method: 'DELETE', url: `/v1/brands/${brandId}/forms/${f.id}`, headers: auth });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/forms/${f.id}`, headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/v1/forms/${f.id}/embed.js` })).statusCode).toBe(404);
  });

  it('rejects too-fast, expired, forged and honeypot submissions with a generic 200', async () => {
    const f = (await create({ name: 'Bots', doubleOptIn: false })).json();
    const issued = await app.inject({ method: 'GET', url: `/v1/forms/${f.id}/token`, remoteAddress: nextIp() });
    expect(issued.statusCode).toBe(200);

    const fast = await submit(f.id, { email: 'fast@example.test', token: issued.json().token, website: '' });
    expect(fast.statusCode).toBe(200);
    expect(fast.json()).toEqual({ ok: true, message: 'Thanks for subscribing!' });
    expect(await submission('fast@example.test')).toMatchObject({ status: 'rejected_bot', reject_reason: 'submitted_too_fast' });

    await submit(f.id, { email: 'old@example.test', token: aged(f.id, 3 * 3600_000), website: '' });
    expect(await submission('old@example.test')).toMatchObject({ status: 'rejected_bot', reject_reason: 'token_expired' });

    await submit(f.id, { email: 'forged@example.test', token: signToken({ f: f.id, t: Date.now() - 10_000 }, 'wrong-key', 'form'), website: '' });
    expect(await submission('forged@example.test')).toMatchObject({ status: 'rejected_bot', reject_reason: 'invalid_token' });

    const hp = await submit(f.id, { email: 'honey@example.test', token: aged(f.id, 10_000), website: 'http://spam.example' });
    expect(hp.json()).toEqual(fast.json());
    expect(await submission('honey@example.test')).toMatchObject({ status: 'rejected_bot', reject_reason: 'honeypot_filled' });
    for (const e of ['fast', 'old', 'forged', 'honey']) {
      expect(await one(owner.pool, `SELECT id FROM profiles WHERE brand_id = $1 AND email = $2`, [brandId, `${e}@example.test`])).toBeNull();
    }
  });

  it('single opt-in subscribes, adds to the list and enqueues list.joined', async () => {
    const f = (await create({ name: 'Single', listId, doubleOptIn: false, fields: [{ key: 'first_name', label: 'First name' }] })).json();
    const ip = nextIp();
    const res = await submit(f.id, { email: 'New@Example.test', token: aged(f.id, 5_000), website: '', fields: { first_name: 'Ada', role: 'admin' } }, ip);
    expect(res.statusCode).toBe(200);
    const p = await one(owner.pool, `SELECT * FROM profiles WHERE brand_id = $1 AND email = 'new@example.test'`, [brandId]);
    expect(p).toMatchObject({ email_consent: 'subscribed', consent_source: `form:${f.id}`, consent_ip: ip, first_name: 'Ada' });
    expect(p!.properties).not.toHaveProperty('role'); // undeclared field ignored
    expect(await one(owner.pool, `SELECT source FROM list_members WHERE list_id = $1 AND profile_id = $2`, [listId, p!.id])).toMatchObject({ source: `form:${f.id}` });
    const job = await one(owner.pool, `SELECT payload FROM jobs WHERE brand_id = $1 AND kind = 'list.joined' AND payload->>'listId' = $2 AND payload->'profileIds' ? $3`, [brandId, listId, p!.id]);
    expect(job).not.toBeNull();
    expect(await one(owner.pool, `SELECT id FROM events WHERE brand_id = $1 AND profile_id = $2 AND metric = 'Subscribed'`, [brandId, p!.id])).not.toBeNull();
    expect(await submission('new@example.test')).toMatchObject({ status: 'confirmed' });
  });

  it('double opt-in keeps the profile pending until the confirmation link is POSTed', async () => {
    const f = (await create({ name: 'DOI', listId, doubleOptIn: true })).json();
    const res = await submit(f.id, { email: 'doi@example.test', token: aged(f.id, 5_000), website: '' });
    expect(res.json().message).toContain('check your inbox');
    const sub = await submission('doi@example.test');
    expect(sub!.status).toBe('pending_confirmation');
    let p = await one(owner.pool, `SELECT * FROM profiles WHERE brand_id = $1 AND email = 'doi@example.test'`, [brandId]);
    expect(p!.email_consent).toBe('never_subscribed');

    const mail = await one(owner.pool, `SELECT payload FROM jobs WHERE brand_id = $1 AND kind = 'platform.email' AND payload->>'to' = 'doi@example.test'`, [brandId]);
    expect(mail!.payload.subject).toContain('Acme & <Sons>');
    expect(mail!.payload.text).toContain('on behalf of Acme & <Sons>');
    const link = /http:\/\/localhost:4000(\/v1\/confirm\/\S+)/.exec(mail!.payload.text)![1]!;

    const view = await app.inject({ method: 'GET', url: link });
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain('<form method="post"');
    expect((await submission('doi@example.test'))!.status).toBe('pending_confirmation'); // GET alone never confirms

    // Exactly what the page's <form> sends: an empty urlencoded body.
    const confirm = await app.inject({ method: 'POST', url: link, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.body).toContain('Subscription confirmed');
    p = await one(owner.pool, `SELECT * FROM profiles WHERE brand_id = $1 AND email = 'doi@example.test'`, [brandId]);
    expect(p).toMatchObject({ email_consent: 'subscribed', consent_source: `form:${f.id}` });
    expect(p!.consent_confirmed_at).not.toBeNull();
    expect(await one(owner.pool, `SELECT 1 FROM list_members WHERE list_id = $1 AND profile_id = $2`, [listId, p!.id])).not.toBeNull();
    expect(await one(owner.pool, `SELECT 1 FROM jobs WHERE brand_id = $1 AND kind = 'list.joined' AND payload->'profileIds' ? $2`, [brandId, p!.id])).not.toBeNull();
    expect((await submission('doi@example.test'))!.status).toBe('confirmed');

    const again = await app.inject({ method: 'POST', url: link });
    expect(again.statusCode).toBe(200);
    expect((await many(owner.pool, `SELECT id FROM events WHERE brand_id = $1 AND profile_id = $2 AND metric = 'Subscribed'`, [brandId, p!.id]))).toHaveLength(1);

    const expired = tok('form_confirm', { b: brandId, s: sub!.id, exp: Math.floor(Date.now() / 1000) - 1 });
    expect((await app.inject({ method: 'POST', url: `/v1/confirm/${expired}` })).statusCode).toBe(404);
  });

  it('never silently re-subscribes an unsubscribed or complaint-suppressed address', async () => {
    const f = (await create({ name: 'Resub', doubleOptIn: false })).json();
    await profile('gone@example.test', 'unsubscribed');
    await submit(f.id, { email: 'gone@example.test', token: aged(f.id, 5_000), website: '' });
    expect((await one(owner.pool, `SELECT email_consent FROM profiles WHERE brand_id = $1 AND email = 'gone@example.test'`, [brandId]))!.email_consent).toBe('unsubscribed');
    expect(await submission('gone@example.test')).toMatchObject({ status: 'pending_confirmation' });

    await owner.query(`INSERT INTO suppressions (brand_id, email, reason) VALUES ($1, 'angry@example.test', 'complaint')`, [brandId]);
    const res = await submit(f.id, { email: 'angry@example.test', token: aged(f.id, 5_000), website: '' });
    expect(res.statusCode).toBe(200);
    expect(await submission('angry@example.test')).toBeNull();
    expect(await one(owner.pool, `SELECT id FROM profiles WHERE brand_id = $1 AND email = 'angry@example.test'`, [brandId])).toBeNull();
  });

  it('lifts an unsubscribe suppression only through a confirmed double opt-in', async () => {
    const f = (await create({ name: 'Win back', doubleOptIn: false })).json();
    await profile('back@example.test', 'unsubscribed');
    await owner.query(`INSERT INTO suppressions (brand_id, email, reason, created_at) VALUES ($1, 'back@example.test', 'unsubscribe', now() - interval '1 day')`, [brandId]);
    await submit(f.id, { email: 'back@example.test', token: aged(f.id, 5_000), website: '' });
    expect(await submission('back@example.test')).toMatchObject({ status: 'pending_confirmation' });
    expect(await one(owner.pool, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = 'back@example.test'`, [brandId])).toEqual({ reason: 'unsubscribe' });
    const mail = await one(owner.pool, `SELECT payload FROM jobs WHERE brand_id = $1 AND kind = 'platform.email' AND payload->>'to' = 'back@example.test'`, [brandId]);
    const link = /http:\/\/localhost:4000(\/v1\/confirm\/\S+)/.exec(mail!.payload.text)![1]!;
    const confirm = await app.inject({ method: 'POST', url: link, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
    expect(confirm.body).toContain('Subscription confirmed');
    expect((await one(owner.pool, `SELECT email_consent FROM profiles WHERE brand_id = $1 AND email = 'back@example.test'`, [brandId]))!.email_consent).toBe('subscribed');
    expect(await one(owner.pool, `SELECT 1 FROM suppressions WHERE brand_id = $1 AND email = 'back@example.test'`, [brandId])).toBeNull();
  });

  it('limits submissions per IP and records rejected_rate', async () => {
    const f = (await create({ name: 'Rate', doubleOptIn: true })).json();
    const ip = nextIp();
    for (let i = 0; i < 5; i++) {
      expect((await submit(f.id, { email: `r${i}@example.test`, token: aged(f.id, 5_000), website: '' }, ip)).statusCode).toBe(200);
    }
    const limited = await submit(f.id, { email: 'r5@example.test', token: aged(f.id, 5_000), website: '' }, ip);
    expect(limited.statusCode).toBe(429);
    expect(await submission('r5@example.test')).toMatchObject({ status: 'rejected_rate' });
  });
});
