/**
 * Platform staff console (read-only support access).
 *
 * Every endpoint requires a signed-in staff user (RELAY_STAFF_EMAILS); API keys and non-staff
 * users get 403. These are deliberately cross-tenant aggregate reads, so they use `ctx.sys`
 * (the BYPASSRLS worker role) — the same justification as `/v1/system/queues` — and each read
 * is audited as `staff.admin_read`, mirroring requireBrand()'s `staff.access` convention.
 *
 * The only staff *write* remains POST /v1/admin/brands/:brandId/review (routes/orgs.ts).
 * Responses never include job payloads, webhook bodies, message content or profile data;
 * error text is truncated and email-redacted before it leaves the API.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { forbidden, invalid, DEFAULT_BREAKER } from '@relay/core';
import { one, many, audit } from '@relay/db';
import { route, decodeCursor } from '../http.js';
import { requireUser } from '../auth.js';
import type { AppCtx } from '../context.js';

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** Error strings may carry provider output or addresses: bound and redact before display. */
export const safeError = (s: unknown): string | null =>
  s === null || s === undefined ? null : String(s).replace(EMAIL, '[email]').slice(0, 300);

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const LANES = ['realtime', 'bulk', 'maintenance'] as const;

/** Keyset cursor over (timestamp, id). */
function decodeKeyset(c: string | undefined): { at: string; id: string } | null {
  const raw = decodeCursor(c);
  if (raw === null) return null;
  const i = raw.lastIndexOf('|');
  const at = raw.slice(0, i), id = raw.slice(i + 1);
  if (i < 1 || Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{1,36}$/i.test(id)) throw invalid('Invalid cursor');
  return { at, id };
}
const keyset = (at: Date | string, id: string | number) => b64(`${new Date(at).toISOString()}|${id}`);

function decodeOffset(c: string | undefined): number {
  const raw = decodeCursor(c);
  if (raw === null) return 0;
  const m = /^o:(\d{1,6})$/.exec(raw);
  if (!m) throw invalid('Invalid cursor');
  return Number(m[1]);
}

const rate = (n: number, d: number) => (d > 0 ? n / d : null);

export default async function adminRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { sys } = ctx;

  /** Staff-only gate + read audit (one row per request). */
  async function staff(req: FastifyRequest, detail: Record<string, unknown> = {}) {
    const u = requireUser(req);
    if (!u.isStaff) throw forbidden('Staff only');
    await audit(sys.pool, {
      actor: `staff:${u.userId}`, action: 'staff.admin_read',
      target: `${req.method} ${req.routeOptions.url ?? req.url.split('?')[0]}`, detail, ip: req.ip,
    });
    return u;
  }

  // ---------- platform overview ----------

  route(app, { method: 'GET', url: '/v1/admin/overview', summary: 'Staff: platform totals, review backlog, breakers and daily send capacity' }, async (req) => {
    await staff(req);
    const today = new Date().toISOString().slice(0, 10);
    const counts = await one(sys.pool,
      `SELECT (SELECT count(*) FROM organizations) AS orgs,
              (SELECT count(*) FROM brands) AS brands,
              (SELECT count(*) FROM brands WHERE review_status = 'pending') AS pending_review,
              (SELECT count(*) FROM brands WHERE send_status = 'paused') AS paused,
              (SELECT count(*) FROM brands WHERE send_status = 'throttled') AS throttled,
              (SELECT count(*) FROM brands WHERE send_status = 'warming') AS warming,
              (SELECT count(*) FROM jobs WHERE status = 'dead' AND finished_at > now() - interval '24 hours') AS dead_24h,
              (SELECT count(*) FROM inbound_webhooks WHERE (status = 'pending' AND received_at < now() - interval '15 minutes') OR (status = 'error' AND received_at > now() - interval '7 days')) AS stuck_webhooks`);
    const sent = await one(sys.pool,
      `SELECT COALESCE(sum(sent),0) AS sent, COALESCE(sum(hard_bounces),0) AS hard, COALESCE(sum(complaints),0) AS complaints
       FROM deliverability_daily WHERE provider = 'all' AND day > $1::date - 7`, [today]);
    const capacity = await many(sys.pool,
      `SELECT to_char(g.d, 'YYYY-MM-DD') AS day, COALESCE(c.reserved, 0) AS reserved
       FROM generate_series($1::date - 13, $1::date, interval '1 day') AS g(d)
       LEFT JOIN daily_send_capacity c ON c.scope = 'platform' AND c.day = g.d::date
       ORDER BY g.d`, [today]);
    const limit = ctx.cfg.platformDailySendLimit;
    const reservedToday = capacity[capacity.length - 1]?.reserved ?? 0;
    return {
      orgs: counts!.orgs, brands: counts!.brands,
      pendingReview: counts!.pending_review,
      sendStatus: { paused: counts!.paused, throttled: counts!.throttled, warming: counts!.warming },
      deadJobs24h: counts!.dead_24h, stuckWebhooks: counts!.stuck_webhooks,
      last7d: { sent: sent!.sent, hardBounces: sent!.hard, complaints: sent!.complaints, hardBounceRate: rate(sent!.hard, sent!.sent), complaintRate: rate(sent!.complaints, sent!.sent) },
      capacity: { day: today, limit, reserved: reservedToday, remaining: Math.max(0, limit - reservedToday), daily: capacity.map((c) => ({ day: c.day, reserved: c.reserved })) },
      thresholds: DEFAULT_BREAKER,
    };
  });

  // ---------- org / brand directory (also the review queue) ----------

  route(app, {
    method: 'GET', url: '/v1/admin/brands', summary: 'Staff: brand directory with search and review/send-status filters (cursor-paged)',
    query: z.object({
      q: z.string().trim().max(100).optional(),
      reviewStatus: z.enum(['pending', 'approved', 'rejected']).optional(),
      sendStatus: z.enum(['active', 'warming', 'throttled', 'paused', 'under_review']).optional(),
      order: z.enum(['newest', 'oldest']).default('newest'),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(200).optional(),
    }),
  }, async (req) => {
    const { q, reviewStatus, sendStatus, order, limit, cursor } = req.parsed.query;
    await staff(req, { q: q ?? null, reviewStatus: reviewStatus ?? null, sendStatus: sendStatus ?? null });
    const after = decodeKeyset(cursor);
    const cmp = order === 'newest' ? '<' : '>';
    const dir = order === 'newest' ? 'DESC' : 'ASC';
    const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const rows = await many(sys.pool,
      `SELECT b.id, b.name, b.slug, b.review_status, b.review_notes, b.send_status, b.send_status_reason, b.created_at,
              b.postal_address IS NOT NULL AND b.postal_address <> '' AS has_postal_address,
              b.settings -> 'review' AS review,
              o.id AS org_id, o.name AS org_name, o.kind AS org_kind,
              EXISTS (SELECT 1 FROM sending_domains sd WHERE sd.brand_id = b.id AND sd.status = 'verified') AS domain_verified,
              (SELECT COALESCE(sum(sent),0) FROM deliverability_daily dd WHERE dd.brand_id = b.id AND dd.provider = 'all' AND dd.day > current_date - 7) AS sent_7d
       FROM brands b JOIN organizations o ON o.id = b.org_id
       WHERE ($1::text IS NULL OR b.name ILIKE $1 OR b.slug ILIKE $1 OR o.name ILIKE $1 OR b.id::text = $7)
         AND ($2::text IS NULL OR b.review_status = $2)
         AND ($3::text IS NULL OR b.send_status = $3)
         AND ($4::timestamptz IS NULL OR (b.created_at, b.id) ${cmp} ($4::timestamptz, $5::uuid))
       ORDER BY b.created_at ${dir}, b.id ${dir}
       LIMIT $6`,
      [like, reviewStatus ?? null, sendStatus ?? null, after?.at ?? null, after?.id ?? null, limit + 1, q ?? null]);
    const more = rows.length > limit;
    const data = rows.slice(0, limit).map((r) => {
      const rv = r.review && typeof r.review === 'object' ? r.review : null;
      return {
        id: r.id, name: r.name, slug: r.slug, createdAt: r.created_at,
        org: { id: r.org_id, name: r.org_name, kind: r.org_kind },
        reviewStatus: r.review_status, reviewNotes: r.review_notes, sendStatus: r.send_status, sendStatusReason: r.send_status_reason,
        hasPostalAddress: r.has_postal_address, domainVerified: r.domain_verified, sent7d: r.sent_7d,
        // The brand's own onboarding submission (business info, not subscriber data).
        reviewRequest: rv ? {
          website: typeof rv.website === 'string' ? rv.website : null,
          businessDescription: typeof rv.businessDescription === 'string' ? rv.businessDescription : null,
          listSources: typeof rv.listSources === 'string' ? rv.listSources : null,
          expectedMonthlyVolume: typeof rv.expectedMonthlyVolume === 'number' ? rv.expectedMonthlyVolume : null,
          submittedAt: typeof rv.submittedAt === 'string' ? rv.submittedAt : null,
        } : null,
      };
    });
    const last = rows[limit - 1];
    return { data, nextCursor: more && last ? keyset(last.created_at, last.id) : null };
  });

  // ---------- queue health ----------

  route(app, { method: 'GET', url: '/v1/admin/queues', summary: 'Staff: per-lane backlog, oldest due job age, expired leases and dead letters' }, async (req) => {
    await staff(req);
    const rows = await many(sys.pool,
      `SELECT lane,
              count(*) FILTER (WHERE status = 'queued') AS queued,
              count(*) FILTER (WHERE status = 'queued' AND run_at <= now()) AS due,
              count(*) FILTER (WHERE status = 'running') AS running,
              count(*) FILTER (WHERE status = 'running' AND locked_until < now()) AS expired_leases,
              count(*) FILTER (WHERE status = 'dead' AND finished_at > now() - interval '24 hours') AS dead_24h,
              count(*) FILTER (WHERE status = 'dead') AS dead_total,
              EXTRACT(EPOCH FROM now() - min(run_at) FILTER (WHERE status = 'queued' AND run_at <= now()))::int AS oldest_due_seconds
       FROM jobs WHERE status IN ('queued', 'running', 'dead') GROUP BY lane`);
    const byLane = new Map(rows.map((r) => [r.lane as string, r]));
    const deadKinds = await many(sys.pool,
      `SELECT kind, count(*) AS n FROM jobs WHERE status = 'dead' AND finished_at > now() - interval '7 days' GROUP BY kind ORDER BY n DESC, kind LIMIT 10`);
    return {
      lanes: LANES.map((lane) => {
        const r = byLane.get(lane);
        return {
          lane, queued: r?.queued ?? 0, due: r?.due ?? 0, running: r?.running ?? 0, expiredLeases: r?.expired_leases ?? 0,
          dead24h: r?.dead_24h ?? 0, deadTotal: r?.dead_total ?? 0, oldestDueSeconds: r?.oldest_due_seconds ?? null,
        };
      }),
      deadByKind7d: deadKinds.map((k) => ({ kind: k.kind, count: k.n })),
    };
  });

  route(app, {
    method: 'GET', url: '/v1/admin/jobs/dead', summary: 'Staff: dead-lettered jobs, newest first (no payloads; cursor-paged)',
    query: z.object({
      lane: z.enum(LANES).optional(),
      kind: z.string().trim().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(200).optional(),
    }),
  }, async (req) => {
    const { lane, kind, limit, cursor } = req.parsed.query;
    await staff(req, { lane: lane ?? null, kind: kind ?? null });
    const after = decodeKeyset(cursor);
    if (after && !/^\d+$/.test(after.id)) throw invalid('Invalid cursor');
    const rows = await many(sys.pool,
      `SELECT j.id, j.lane, j.kind, j.brand_id, b.name AS brand_name, j.attempts, j.max_attempts, j.last_error, j.created_at, j.finished_at
       FROM jobs j LEFT JOIN brands b ON b.id = j.brand_id
       WHERE j.status = 'dead' AND j.finished_at IS NOT NULL
         AND ($1::text IS NULL OR j.lane = $1) AND ($2::text IS NULL OR j.kind = $2)
         AND ($3::timestamptz IS NULL OR (j.finished_at, j.id) < ($3::timestamptz, $4::bigint))
       ORDER BY j.finished_at DESC, j.id DESC LIMIT $5`,
      [lane ?? null, kind ?? null, after?.at ?? null, after?.id ?? null, limit + 1]);
    const more = rows.length > limit;
    const data = rows.slice(0, limit).map((r) => ({
      id: String(r.id), lane: r.lane, kind: r.kind, brand: r.brand_id ? { id: r.brand_id, name: r.brand_name } : null,
      attempts: r.attempts, maxAttempts: r.max_attempts, lastError: safeError(r.last_error), createdAt: r.created_at, finishedAt: r.finished_at,
    }));
    const last = rows[limit - 1];
    return { data, nextCursor: more && last ? keyset(last.finished_at, last.id) : null };
  });

  // ---------- inbound webhooks ----------

  route(app, {
    method: 'GET', url: '/v1/admin/webhooks', summary: 'Staff: stuck (pending > 15 min) and failed inbound webhooks, oldest first (no bodies; cursor-paged)',
    query: z.object({
      status: z.enum(['stuck', 'error']).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(200).optional(),
    }),
  }, async (req) => {
    const { status, limit, cursor } = req.parsed.query;
    await staff(req, { status: status ?? null });
    const after = decodeKeyset(cursor);
    if (after && !/^\d+$/.test(after.id)) throw invalid('Invalid cursor');
    const summary = await many(sys.pool,
      `SELECT provider,
              count(*) FILTER (WHERE status = 'pending' AND received_at < now() - interval '15 minutes') AS stuck,
              count(*) FILTER (WHERE status = 'error' AND received_at > now() - interval '7 days') AS errors_7d,
              EXTRACT(EPOCH FROM now() - min(received_at) FILTER (WHERE status = 'pending'))::int AS oldest_pending_seconds
       FROM inbound_webhooks WHERE status IN ('pending', 'error') GROUP BY provider ORDER BY provider`);
    const rows = await many(sys.pool,
      `SELECT w.id, w.provider, w.topic, w.account, w.brand_id, b.name AS brand_name, w.status, w.error, w.received_at
       FROM inbound_webhooks w LEFT JOIN brands b ON b.id = w.brand_id
       WHERE ((w.status = 'pending' AND w.received_at < now() - interval '15 minutes' AND $1::text IS DISTINCT FROM 'error')
           OR (w.status = 'error' AND $1::text IS DISTINCT FROM 'stuck'))
         AND ($2::timestamptz IS NULL OR (w.received_at, w.id) > ($2::timestamptz, $3::bigint))
       ORDER BY w.received_at, w.id LIMIT $4`,
      [status ?? null, after?.at ?? null, after?.id ?? null, limit + 1]);
    const more = rows.length > limit;
    const data = rows.slice(0, limit).map((r) => ({
      id: String(r.id), provider: r.provider, topic: r.topic, account: r.account,
      brand: r.brand_id ? { id: r.brand_id, name: r.brand_name } : null,
      status: r.status === 'pending' ? 'stuck' : 'error', error: safeError(r.error), receivedAt: r.received_at,
    }));
    const last = rows[limit - 1];
    return {
      summary: summary.map((s) => ({ provider: s.provider, stuck: s.stuck, errors7d: s.errors_7d, oldestPendingSeconds: s.oldest_pending_seconds })),
      data, nextCursor: more && last ? keyset(last.received_at, last.id) : null,
    };
  });

  // ---------- deliverability across brands ----------

  route(app, {
    method: 'GET', url: '/v1/admin/deliverability', summary: 'Staff: brands ranked by deliverability risk + recent enforcement actions (cursor-paged)',
    query: z.object({
      days: z.coerce.number().int().min(1).max(90).default(7),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(100).optional(),
    }),
  }, async (req) => {
    const { days, limit, cursor } = req.parsed.query;
    await staff(req, { days });
    const offset = decodeOffset(cursor);
    const rows = await many(sys.pool,
      `WITH d AS (
         SELECT brand_id, sum(sent) AS sent, sum(delivered) AS delivered, sum(hard_bounces) AS hard, sum(complaints) AS complaints, sum(policy_blocks) AS blocks
         FROM deliverability_daily WHERE provider = 'all' AND day > current_date - $1::int GROUP BY brand_id)
       SELECT b.id, b.name, b.send_status, b.send_status_reason, b.send_status_changed_at, o.id AS org_id, o.name AS org_name,
              COALESCE(d.sent,0) AS sent, COALESCE(d.delivered,0) AS delivered, COALESCE(d.hard,0) AS hard,
              COALESCE(d.complaints,0) AS complaints, COALESCE(d.blocks,0) AS blocks
       FROM brands b JOIN organizations o ON o.id = b.org_id LEFT JOIN d ON d.brand_id = b.id
       WHERE COALESCE(d.sent,0) > 0 OR b.send_status IN ('paused', 'throttled')
       ORDER BY CASE b.send_status WHEN 'paused' THEN 0 WHEN 'throttled' THEN 1 ELSE 2 END,
                COALESCE(d.complaints::numeric / NULLIF(d.sent,0), 0) DESC,
                COALESCE(d.hard::numeric / NULLIF(d.sent,0), 0) DESC, b.id
       LIMIT $2 OFFSET $3`, [days, limit + 1, offset]);
    const enforcement = offset === 0 ? await many(sys.pool,
      `SELECT e.id, e.brand_id, b.name AS brand_name, e.from_status, e.to_status, e.actor, e.reasons, e.created_at
       FROM enforcement_actions e JOIN brands b ON b.id = e.brand_id
       ORDER BY e.created_at DESC LIMIT 20`) : [];
    const more = rows.length > limit;
    return {
      days, thresholds: DEFAULT_BREAKER,
      data: rows.slice(0, limit).map((r) => ({
        brand: { id: r.id, name: r.name }, org: { id: r.org_id, name: r.org_name },
        sendStatus: r.send_status, sendStatusReason: r.send_status_reason, sendStatusChangedAt: r.send_status_changed_at,
        sent: r.sent, deliveredRate: rate(r.delivered, r.sent), hardBounceRate: rate(r.hard, r.sent),
        complaintRate: rate(r.complaints, r.sent), blockRate: rate(r.blocks, r.sent),
      })),
      recentEnforcement: enforcement.map((e) => ({
        id: e.id, brand: { id: e.brand_id, name: e.brand_name }, fromStatus: e.from_status, toStatus: e.to_status,
        actor: String(e.actor).split(':')[0], reasons: e.reasons, at: e.created_at,
      })),
      nextCursor: more ? b64(`o:${offset + limit}`) : null,
    };
  });
}
