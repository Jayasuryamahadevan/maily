import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DEFAULT_BREAKER, WARMUP_DAYS, warmupDailyCap, seal, notFound, invalid, conflict } from '@relay/core';
import { one, many, enqueue, audit, suppress, breakerWindow as sharedBreakerWindow, type Queryable } from '@relay/db';
import { checkDomainAuth, dnsRecordsFor, generateDkimKeyPair, dkimSelectorFor, type DomainAuthResult } from '@relay/mail';
import { route, camel, page, cursorPage, decodeCursor } from '../http.js';
import { requireBrand, requireUser } from '../auth.js';
import type { AppCtx } from '../context.js';

// ---------- sending domains ----------

// Consumer mailbox domains: a brand can never publish DKIM/SPF for these, and sending "from"
// them fails DMARC at every major receiver. Subdomains are rejected too (e.g. mail.gmail.com).
const PUBLIC_MAILBOX = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
  'rocketmail.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net', 'mail.com',
  'zoho.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'web.de']);

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** Normalizes and validates a DNS hostname we can publish records under. Null = not acceptable. */
export function normalizeDomain(input: string): string | null {
  const d = input.trim().toLowerCase().replace(/\.$/, '');
  if (d.length > 253) return null;
  const labels = d.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1]!;
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]{1,59}$/.test(tld)) return null;
  return d;
}

export const isPublicMailboxDomain = (d: string) => [...PUBLIC_MAILBOX].some((p) => d === p || d.endsWith(`.${p}`));

// Same provider settings the worker verifies against (apps/worker/src/domains.ts).
const SPF_INCLUDE = 'amazonses.com';
const region = /^[a-z]{2}(-[a-z]+)+-\d$/.test(process.env.AWS_REGION ?? '') ? process.env.AWS_REGION! : 'us-east-1';
const BOUNCE_MX = `feedback-smtp.${region}.amazonses.com`;

// Explicit column list: the sealed DKIM private key never leaves the database through the API.
const DOMAIN_COLS = `id, domain, return_path_domain, dkim_selector, dkim_public_key, status, last_check, last_checked_at, verified_at, warmup_started_at, created_at`;

const CHECK_NAMES: [keyof DomainAuthResult['checks'], string][] = [
  ['spf', 'spf'], ['dkim', 'dkim'], ['dmarc', 'dmarc'], ['returnPath', 'return_path_alignment'], ['mx', 'bounce_mx'],
];

/** The checks object from checkDomainAuth → the ordered DomainCheck[] the UI renders. */
export function checkArray(checks: Partial<DomainAuthResult['checks']> | null | undefined) {
  if (!checks) return [];
  return CHECK_NAMES.filter(([k]) => checks[k]).map(([k, name]) => {
    const c = checks[k]!;
    return { name, pass: c.pass, detail: c.detail, expected: c.expected ?? null, found: c.found ?? null };
  });
}

function domainJson(d: any) {
  const lc = d.last_check as (DomainAuthResult & { checks?: DomainAuthResult['checks'] }) | null;
  return {
    id: d.id, domain: d.domain, status: d.status, returnPathDomain: d.return_path_domain, dkimSelector: d.dkim_selector,
    dnsRecords: dnsRecordsFor(d.domain, d.dkim_selector, d.dkim_public_key, d.return_path_domain, SPF_INCLUDE, BOUNCE_MX),
    checks: checkArray(lc?.checks), dmarcPresent: lc?.dmarcPresent ?? false,
    verifiedAt: d.verified_at, lastCheckedAt: d.last_checked_at, warmupStartedAt: d.warmup_started_at, createdAt: d.created_at,
  };
}

// ---------- deliverability metrics ----------

const rate = (num: number, den: number) => (den > 0 ? num / den : null);

/** The breaker's own window (packages/db breakerWindow), so the UI shows the verdict the worker reaches. */
async function breakerWindow(q: Queryable, brandId: string) {
  const w = await sharedBreakerWindow(q, brandId);
  return { ...w, raw: { sent: w.stats.sent, hard: w.stats.hardBounces, complaints: w.stats.complaints, blocks: w.stats.policyBlocks } };
}

/** Warm-up day from the earliest verified domain (as the breaker does). Day 0 until a domain verifies. */
async function warmupStart(q: Queryable, brandId: string): Promise<Date | null> {
  const d = await one(q, `SELECT min(warmup_started_at) AS s FROM sending_domains WHERE brand_id = $1 AND status = 'verified'`, [brandId]);
  return d?.s ? new Date(d.s) : null;
}

// Suppression reasons that record a person's choice or a proven failure. Lifting them would mean
// mailing someone who said no (or an address that bounced) — only fresh consent can do that.
const PROTECTED_REASON: Record<string, string> = {
  unsubscribe: 'This address unsubscribed. It can only receive email again after the person re-subscribes (fresh consent): a confirmed double opt-in through a signup form, or a profile update carrying documented consent evidence (consent.evidence, requires deliverability:write).',
  complaint: 'This address marked your email as spam. It can only receive email again after the person re-subscribes (fresh consent).',
  erasure: 'This address was erased under a privacy request; the suppression is kept so it is never mailed again.',
  hard_bounce: 'This address hard-bounced (mailbox does not exist). Mailing it again harms deliverability; it needs fresh consent with a working address.',
  soft_bounce_limit: 'This address bounced repeatedly. It can only be mailed again after fresh consent confirms it works.',
  invalid: 'This address is invalid and cannot be mailed.',
};

const LIKE_ESCAPE = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export default async function deliverabilityRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  const P = (req: any) => req.params as { brandId: string; id: string; email: string };

  // ---------- status, breaker, history ----------
  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/deliverability', summary: 'Send status, breaker verdict, warm-up, daily and per-provider rates, enforcement history',
    scope: 'deliverability:read', query: z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'deliverability:read');
    const days = req.parsed.query.days;
    // Deliverability rollups are keyed by UTC day (packages/db/src/engagement.ts bumpDaily).
    const today = new Date().toISOString().slice(0, 10);
    const out = await db.brand(brandId, async (tx) => {
      const b = await one(tx, `SELECT send_status, send_status_reason, send_status_changed_at, settings FROM brands WHERE id = $1`, [brandId]);
      if (!b) throw notFound('Brand');
      const w = await breakerWindow(tx, brandId);

      const rows = await many(tx,
        `SELECT to_char(g.d, 'YYYY-MM-DD') AS date, x.sent, x.delivered, x.hard_bounces, x.complaints
         FROM generate_series($2::date - ($3::int - 1), $2::date, interval '1 day') AS g(d)
         LEFT JOIN deliverability_daily x ON x.brand_id = $1 AND x.provider = 'all' AND x.day = g.d::date
         ORDER BY g.d`, [brandId, today, days]);
      // A zero-filled series only when there is something to plot; otherwise the UI shows its empty state.
      const daily = rows.some((r) => r.sent !== null) ? rows.map((r) => {
        const sent = r.sent ?? 0, hard = r.hard_bounces ?? 0, complaints = r.complaints ?? 0;
        return { date: r.date, sent, delivered: r.delivered ?? 0, hardBounces: hard, complaints, bounceRate: rate(hard, sent), complaintRate: rate(complaints, sent) };
      }) : [];

      const prov = await many(tx,
        `SELECT provider, sum(sent)::int AS sent, sum(delivered)::int AS delivered, sum(hard_bounces)::int AS hard,
                sum(complaints)::int AS complaints, sum(human_opens)::int AS human_opens, sum(machine_opens)::int AS machine_opens
         FROM deliverability_daily WHERE brand_id = $1 AND provider <> 'all' AND day > $2::date - $3::int
         GROUP BY provider`, [brandId, today, days]);
      const byProvider: Record<string, unknown> = {};
      for (const p of prov) {
        byProvider[p.provider] = {
          sent: p.sent, delivered: p.delivered, hardBounces: p.hard, complaints: p.complaints, humanOpens: p.human_opens, machineOpens: p.machine_opens,
          deliveredRate: rate(p.delivered, p.sent), bounceRate: rate(p.hard, p.sent), complaintRate: rate(p.complaints, p.sent),
        };
      }

      const enforcement = (await many(tx,
        `SELECT id, created_at, from_status, to_status, reasons, evidence, actor FROM enforcement_actions WHERE brand_id = $1 ORDER BY created_at DESC LIMIT 100`,
        [brandId])).map((e) => ({ id: e.id, at: e.created_at, fromStatus: e.from_status, toStatus: e.to_status, reason: (e.reasons as string[]).join('; '), evidence: e.evidence, actor: e.actor }));

      const sentToday = (await one(tx, `SELECT sent FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day = $2::date`, [brandId, today]))?.sent ?? 0;
      const start = await warmupStart(tx, brandId);
      const warmDay = start ? Math.max(0, Math.floor((Date.now() - start.getTime()) / 86_400_000)) : 0;
      const warmup = b.send_status === 'warming' ? { day: warmDay, dailyCap: warmupDailyCap(warmDay), sentToday } : null;

      // Today's brand cap, mirroring apps/worker/src/send.ts dailyLimits (same env defaults).
      const configured = Number(b.settings?.dailySendLimit ?? ctx.cfg.defaultBrandDailySendLimit);
      let limit = Math.min(Math.max(1, configured), ctx.cfg.maxBrandDailySendLimit);
      if (b.send_status === 'warming') limit = Math.min(limit, warmupDailyCap(warmDay));
      else if (b.send_status === 'throttled') {
        const avg = await one(tx, `SELECT COALESCE(avg(sent), 0)::int AS a FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day >= $2::date - 7 AND day < $2::date`, [brandId, today]);
        limit = Math.min(limit, Math.max(500, Math.floor((avg?.a ?? 0) / 2)));
      }
      return {
        sendStatus: b.send_status, sendStatusReason: b.send_status_reason, sendStatusChangedAt: b.send_status_changed_at,
        breaker: w.verdict, thresholds: DEFAULT_BREAKER, window: { ...w.stats, days: 7, since: w.since },
        warmup, daily, byProvider, enforcement, limit,
      };
    });
    // Capacity reservations are platform accounting (not readable by the tenant role); this reads
    // exactly one row, this brand's, for today.
    const cap = await one(ctx.sys.pool, `SELECT reserved FROM daily_send_capacity WHERE scope = $1 AND day = $2::date`, [`brand:${brandId}`, today]);
    const { limit, ...rest } = out;
    return { ...rest, capacity: { day: today, reserved: cap?.reserved ?? 0, limit, remaining: limit === null ? null : Math.max(0, limit - (cap?.reserved ?? 0)) } };
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/deliverability/resume', summary: 'Human override: resume a paused or throttled brand with a recorded reason',
    scope: 'deliverability:write', body: z.object({ reason: z.string().trim().min(10).max(2000) }),
  }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'deliverability:write');
    // Leaving 'paused' is a human decision: API keys and agents can never do it.
    requireUser(req);
    const reason = req.parsed.body.reason;
    return db.brand(brandId, async (tx) => {
      const b = await one(tx, `SELECT send_status FROM brands WHERE id = $1`, [brandId]);
      if (!b) throw notFound('Brand');
      if (b.send_status !== 'paused' && b.send_status !== 'throttled') {
        throw conflict(b.send_status === 'under_review'
          ? 'This brand is under review by Relay staff and cannot be resumed here'
          : `Sending is ${b.send_status}; only a paused or throttled brand can be resumed`);
      }
      const start = await warmupStart(tx, brandId);
      const to = start && Date.now() - start.getTime() > WARMUP_DAYS * 86_400_000 ? 'active' : 'warming';
      const w = await breakerWindow(tx, brandId);
      // Guarded on the status we read, so a concurrent breaker transition is never overwritten.
      const u = await one(tx,
        `UPDATE brands SET send_status = $3, send_status_reason = $4, send_status_changed_at = now() WHERE id = $1 AND send_status = $2 RETURNING send_status`,
        [brandId, b.send_status, to, `Resumed by a human: ${reason}`]);
      if (!u) throw conflict('Send status changed concurrently; reload and try again');
      const evidence = { window: w.since ? `since ${w.since.toISOString()}` : '7d', ...w.raw, rates: w.verdict.rates, breaker: w.verdict.state };
      const e = await one(tx,
        `INSERT INTO enforcement_actions (brand_id, from_status, to_status, actor, reasons, evidence) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at`,
        [brandId, b.send_status, to, a.actor, [reason], JSON.stringify(evidence)]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: `brand.send_status.${to}`, target: `brand:${brandId}`, detail: { from: b.send_status, reason, ...evidence }, ip: req.ip });
      return {
        sendStatus: to, previousStatus: b.send_status,
        enforcement: { id: e!.id, at: e!.created_at, fromStatus: b.send_status, toStatus: to, reason, evidence, actor: a.actor },
        // The breaker re-evaluates the same rolling window within minutes; say so rather than surprise.
        warning: w.verdict.state === 'pause' ? `The 7-day window still exceeds a pause threshold (${w.verdict.reasons.join('; ')}); the breaker now ignores that history and judges only sends from the next UTC day on, so fix the cause before sending more.` : null,
      };
    });
  });

  // ---------- sending domains ----------
  route(app, { method: 'GET', url: '/v1/brands/:brandId/domains', summary: 'List sending domains with DNS records and last check results', scope: 'deliverability:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'deliverability:read');
    return db.brand(brandId, async (tx) => ({
      data: (await many(tx, `SELECT ${DOMAIN_COLS} FROM sending_domains WHERE brand_id = $1 ORDER BY created_at`, [brandId])).map(domainJson),
    }));
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/domains', summary: 'Add a sending domain (generates a DKIM key; returns the DNS records to publish)',
    scope: 'deliverability:write', body: z.object({ domain: z.string().min(3).max(253) }),
    config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'deliverability:write');
    const domain = normalizeDomain(req.parsed.body.domain);
    if (!domain) throw invalid('Enter a domain name like mail.example.com (no protocol, path or @)');
    if (isPublicMailboxDomain(domain)) throw invalid(`${domain} is a public mailbox provider. Send from a domain you own, e.g. mail.yourbrand.com, so you can publish SPF, DKIM and DMARC for it.`);
    // Domains are globally unique. The tenant role can't see other brands' rows, so check through
    // the system pool — and never say which tenant holds it.
    const taken = await one(ctx.sys.pool, `SELECT 1 FROM sending_domains WHERE domain = $1`, [domain]);
    if (taken) throw conflict('This domain is already registered with Relay. If you own it, contact support.');
    const keys = generateDkimKeyPair();
    const sealed = await seal(ctx.keys, keys.privateKeyPem);
    const d = await db.brand(brandId, async (tx) => {
      const row = await one(tx,
        `INSERT INTO sending_domains (brand_id, domain, return_path_domain, dkim_selector, dkim_private_key_sealed, dkim_public_key)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (domain) DO NOTHING RETURNING ${DOMAIN_COLS}`,
        [brandId, domain, `bounce.${domain}`, dkimSelectorFor(), sealed, keys.publicKeyDns]);
      if (!row) throw conflict('This domain is already registered with Relay. If you own it, contact support.');
      await enqueue(tx, 'domain.verify', { domainId: row.id }, { brandId, lane: 'maintenance', dedupeKey: row.id });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'domain.created', target: `domain:${row.id}`, detail: { domain }, ip: req.ip });
      return row;
    });
    reply.code(201);
    return domainJson(d);
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/domains/:id/verify', summary: 'Check the domain\'s DNS now → { status, checks }', scope: 'deliverability:write',
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
  }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'deliverability:write');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Domain');
    const d = await db.brand(brandId, (tx) => one(tx, `SELECT ${DOMAIN_COLS} FROM sending_domains WHERE brand_id = $1 AND id = $2`, [brandId, id]));
    if (!d) throw notFound('Domain');
    // DNS runs outside the transaction; only the result write holds a connection.
    const r = await checkDomainAuth({
      domain: d.domain, dkimSelector: d.dkim_selector, dkimPublicKeyDns: d.dkim_public_key,
      returnPathDomain: d.return_path_domain, spfInclude: ctx.cfg.mailProvider === 'ses' ? SPF_INCLUDE : undefined,
    });
    // Same transitions as the worker: a verified domain that breaks becomes 'failed' and stops sending.
    return db.brand(brandId, async (tx) => {
      const u = await one(tx,
        `UPDATE sending_domains SET status = CASE WHEN $3::boolean THEN 'verified' WHEN status = 'verified' THEN 'failed' ELSE 'pending' END,
           last_check = $4, last_checked_at = now(),
           verified_at = CASE WHEN $3::boolean AND verified_at IS NULL THEN now() ELSE verified_at END,
           warmup_started_at = CASE WHEN $3::boolean AND warmup_started_at IS NULL THEN now() ELSE warmup_started_at END
         WHERE brand_id = $1 AND id = $2 RETURNING status`,
        [brandId, id, r.verified, JSON.stringify(r)]);
      if (!u) throw notFound('Domain');
      if (u.status !== d.status) {
        await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: `domain.${u.status}`, target: `domain:${id}`, detail: { domain: d.domain, from: d.status }, ip: req.ip });
      }
      return { status: u.status, verified: r.verified, dmarcPresent: r.dmarcPresent, checks: checkArray(r.checks) };
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/domains/:id', summary: 'Remove a sending domain (mail from it stops immediately)', scope: 'deliverability:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'deliverability:write');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Domain');
    await db.brand(brandId, async (tx) => {
      const d = await one(tx, `DELETE FROM sending_domains WHERE brand_id = $1 AND id = $2 RETURNING domain`, [brandId, id]);
      if (!d) throw notFound('Domain');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'domain.deleted', target: `domain:${id}`, detail: { domain: d.domain }, ip: req.ip });
    });
  });

  // ---------- suppressions ----------
  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/suppressions', summary: 'List suppressed addresses (newest first; q = email prefix)', scope: 'deliverability:read',
    query: page.extend({
      q: z.string().trim().toLowerCase().min(1).max(254).optional(),
      reason: z.enum(['hard_bounce', 'soft_bounce_limit', 'complaint', 'unsubscribe', 'manual', 'erasure', 'invalid']).optional(),
    }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'deliverability:read');
    // Deliverability readers need to identify suppressed addresses in order to investigate a
    // bounce, complaint, or opt-out. Keep this endpoint on its documented deliverability scope;
    // it intentionally does not expose the rest of a profile's data.
    const { limit, cursor, q, reason } = req.parsed.query;
    // Cursor = "<created_at as exact text>|<email>": microsecond timestamps survive the round trip.
    const c = decodeCursor(cursor);
    const sep = c ? c.indexOf('|') : -1;
    if (c && sep < 0) throw invalid('Malformed cursor');
    const rows = await db.brand(brandId, (tx) => many(tx,
      `SELECT email, reason, source, created_at, created_at::text AS cursor_ts FROM suppressions
       WHERE brand_id = $1 AND ($2::text IS NULL OR email LIKE $2 ESCAPE '\\') AND ($3::text IS NULL OR reason = $3)
         AND ($4::timestamptz IS NULL OR (created_at, email) < ($4::timestamptz, $5::citext))
       ORDER BY created_at DESC, email DESC LIMIT $6`,
      [brandId, q ? `${LIKE_ESCAPE(q)}%` : null, reason ?? null, c ? c.slice(0, sep) : null, c ? c.slice(sep + 1) : null, limit + 1]));
    const out = cursorPage(rows, limit, (r) => `${r.cursor_ts}|${r.email}`);
    return { data: out.data.map(({ cursorTs: _c, ...r }: any) => r), nextCursor: out.nextCursor };
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/suppressions', summary: 'Manually suppress an address', scope: 'deliverability:write',
    body: z.object({ email: z.string().trim().toLowerCase().email().max(254), reason: z.literal('manual').default('manual') }),
  }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'deliverability:write');
    const { email } = req.parsed.body;
    const row = await db.brand(brandId, async (tx) => {
      // suppress() never downgrades: an existing unsubscribe/complaint row keeps its stronger reason.
      await suppress(tx, brandId, email, 'manual', { source: a.actor });
      await tx.query(`INSERT INTO dirty_profiles (brand_id, profile_id) SELECT $1, id FROM profiles WHERE brand_id = $1 AND email = $2 ON CONFLICT DO NOTHING`, [brandId, email]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'suppression.created', target: `email:${email}`, detail: { reason: 'manual' }, ip: req.ip });
      return one(tx, `SELECT email, reason, source, created_at FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, email]);
    });
    reply.code(201);
    return camel(row);
  });

  route(app, {
    method: 'DELETE', url: '/v1/brands/:brandId/suppressions/:email', summary: 'Remove a manual suppression (other reasons need fresh consent)', scope: 'deliverability:write',
  }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'deliverability:write');
    const parsed = z.string().trim().toLowerCase().email().max(254).safeParse(P(req).email);
    if (!parsed.success) throw notFound('Suppression');
    const email = parsed.data;
    await db.brand(brandId, async (tx) => {
      const s = await one(tx, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = $2 FOR UPDATE`, [brandId, email]);
      if (!s) throw notFound('Suppression');
      if (s.reason !== 'manual') {
        throw invalid(`Cannot remove a "${s.reason}" suppression: ${PROTECTED_REASON[s.reason] ?? 'it requires fresh consent from the person.'}`, { reason: s.reason, requires: 'fresh_consent' });
      }
      await tx.query(`DELETE FROM suppressions WHERE brand_id = $1 AND email = $2 AND reason = 'manual'`, [brandId, email]);
      await tx.query(`INSERT INTO dirty_profiles (brand_id, profile_id) SELECT $1, id FROM profiles WHERE brand_id = $1 AND email = $2 ON CONFLICT DO NOTHING`, [brandId, email]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'suppression.removed', target: `email:${email}`, detail: { reason: 'manual' }, ip: req.ip });
    });
  });
}
