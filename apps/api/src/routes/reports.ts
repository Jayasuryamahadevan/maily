/**
 * Reports, billing usage, data exports and the audit log.
 *
 *  - Overview: deliverability_daily rollups + the attribution ledger, zero-filled per UTC day.
 *  - Attribution: recomputed from raw data (orders × message_events) under several models side by
 *    side, so a brand can see how much "email revenue" depends on the model. Each order credits at
 *    most one message per model (last qualifying touch), via the same pure `attribute()` the ledger uses.
 *  - Exports: rows are created here and produced by the worker (`export.run`); downloads stream only
 *    the file the brand's own row names, confined to EXPORT_DIR/<brandId>/, and are audit-logged.
 *  - Audit: keyset-paged newest first; actors are parsed and labelled without leaking identities
 *    of users outside the brand's organization.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  attribute, DEFAULT_ATTRIBUTION, forecastMonth, monthKey, notFound, invalid, RelayError,
  type AttributionModel, type Touch,
} from '@relay/core';
import {
  one, many, audit, enqueue, resolveDateRange, dashboardTotals, dashboardDaily, channelSplit, leaderboard, decisionBreakdown, subscribedNow,
  type Queryable, type ResolvedRange,
} from '@relay/db';
import { route, decodeCursor, page } from '../http.js';
import { requireBrand } from '../auth.js';
import type { AppCtx } from '../context.js';

const days = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

/** Dashboard window: trailing `days` ending today (UTC), or an explicit inclusive `from`/`to`. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const rangeQuery = z.object({
  days: z.coerce.number().int().min(1).max(366).optional(),
  from: z.string().regex(DAY, 'must be YYYY-MM-DD').optional(),
  to: z.string().regex(DAY, 'must be YYYY-MM-DD').optional(),
});
function range(q: z.infer<typeof rangeQuery>): ResolvedRange {
  try {
    return resolveDateRange(q);
  } catch (e) {
    if (e instanceof RangeError) throw invalid(`Invalid query: ${e.message}`);
    throw e;
  }
}
/** Offset cursors for ranked aggregates (rankings have no stable keyset). */
const offsetCursor = (n: number) => Buffer.from(`o:${n}`).toString('base64url');
function decodeOffset(c: string | undefined): number {
  const raw = decodeCursor(c);
  if (raw === null) return 0;
  const m = /^o:(\d{1,6})$/.exec(raw);
  if (!m) throw invalid('Invalid cursor');
  return Number(m[1]);
}
const ratio = (num: number, den: number | null | undefined) => (den ? num / den : null);

/** Upper bound on orders recomputed per attribution report request. */
export const ATTRIBUTION_ORDER_CAP = 5_000;
/** Upper bound on engagement touches loaded per attribution report request. */
export const ATTRIBUTION_TOUCH_CAP = 250_000;
/** Pending exports allowed per brand at once (recent ones; stale rows don't block forever). */
export const MAX_PENDING_EXPORTS = 3;

const EXPORT_KINDS = ['profiles', 'messages', 'events', 'full'] as const;

// ---------- attribution models ----------

interface ModelSpec {
  key: string;
  label: string;
  /** Model passed to attribute(); for the raw model touches are un-flagged first. */
  model: AttributionModel;
  /** Count machine opens/bot clicks too (the industry-default comparison). */
  includeMachine: boolean;
  isIndustryDefault: boolean;
}

const COMPARISON_MODELS: ModelSpec[] = [
  { key: 'human_click_1d', label: 'Human clicks, 1 day', model: { touch: 'click', windowHours: 24 }, includeMachine: false, isIndustryDefault: false },
  { key: 'human_click_3d', label: 'Human clicks, 3 days', model: { touch: 'click', windowHours: 72 }, includeMachine: false, isIndustryDefault: false },
  { key: 'human_click_5d', label: 'Human clicks, 5 days', model: { touch: 'click', windowHours: 120 }, includeMachine: false, isIndustryDefault: false },
  { key: 'human_click_or_open_5d', label: 'Human clicks or human opens, 5 days', model: { touch: 'click_or_human_open', windowHours: 120 }, includeMachine: false, isIndustryDefault: false },
  { key: 'raw_open_5d', label: 'Any open or click, 5 days (industry default)', model: { touch: 'click_or_human_open', windowHours: 120 }, includeMachine: true, isIndustryDefault: true },
];

const sameModel = (a: AttributionModel, b: AttributionModel) => a.touch === b.touch && a.windowHours === b.windowHours;

function brandModel(settings: any): AttributionModel {
  const m = settings?.attribution;
  if (m && (m.touch === 'click' || m.touch === 'click_or_human_open') && Number.isInteger(m.windowHours) && m.windowHours > 0) {
    return { touch: m.touch, windowHours: m.windowHours };
  }
  return DEFAULT_ATTRIBUTION;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------- audit actors ----------

type ActorType = 'user' | 'agent' | 'api_key' | 'system' | 'staff' | 'unknown';
const ACTOR_PREFIX: Record<Exclude<ActorType, 'unknown'>, string> = { user: 'user:', agent: 'agent:', api_key: 'apikey:', system: 'system:', staff: 'staff:' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseActor(raw: string): { type: ActorType; id: string; isAgent: boolean } {
  const i = raw.indexOf(':');
  const prefix = i > 0 ? raw.slice(0, i) : '';
  const id = i > 0 ? raw.slice(i + 1) : raw;
  switch (prefix) {
    case 'user': return { type: 'user', id, isAgent: false };
    case 'agent': return { type: 'agent', id, isAgent: true };
    case 'apikey': return { type: 'api_key', id, isAgent: false };
    case 'system': return { type: 'system', id, isAgent: false };
    case 'staff': return { type: 'staff', id, isAgent: false };
    default: return { type: 'unknown', id: raw, isAgent: false };
  }
}

// ---------- exports ----------

function exportStatus(row: any): 'pending' | 'running' | 'ready' | 'failed' {
  if (row.status === 'done') return 'ready';
  if (row.status === 'error') return 'failed';
  return row.job_status === 'running' ? 'running' : 'pending';
}

/**
 * Resolves the file an export row points at, or null. Only the file NAME comes from the row (and it
 * must be exactly `<exportId>.<csv|jsonl>`); the directory is always EXPORT_DIR/<brandId> from our
 * own config, and symlinks are resolved before the containment check.
 */
async function exportFile(ctx: AppCtx, row: any): Promise<{ path: string; size: number; ext: 'csv' | 'jsonl' } | null> {
  if (row.status !== 'done' || !row.file_path) return null;
  // Expired (retention) or invalidated by an erasure: never served, even if the file is still on disk.
  if (row.expired_at || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) return null;
  const name = basename(String(row.file_path));
  const m = /^([0-9a-f-]{36})\.(csv|jsonl)$/i.exec(name);
  if (!m || m[1]!.toLowerCase() !== String(row.id).toLowerCase()) return null;
  try {
    const root = await realpath(resolve(ctx.cfg.exportDir));
    const brandDir = join(root, String(row.brand_id));
    const real = await realpath(join(brandDir, name));
    if (!real.startsWith(brandDir + sep)) return null;
    const st = await stat(real);
    if (!st.isFile()) return null;
    return { path: real, size: st.size, ext: m[2]!.toLowerCase() as 'csv' | 'jsonl' };
  } catch {
    return null;
  }
}

async function exportJson(ctx: AppCtx, row: any) {
  const file = await exportFile(ctx, row);
  const status = exportStatus(row);
  return {
    id: row.id,
    kind: row.kind,
    // A row marked done whose file is gone (retention, lost volume) can't be downloaded.
    status: status === 'ready' && !file ? 'failed' : status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    // Export files contain personal data and are deleted after this time.
    expiresAt: row.status === 'done' ? row.expires_at ?? null : null,
    rowCount: row.row_count,
    sizeBytes: file?.size ?? null,
    error: status === 'ready' && !file ? unavailableReason(row) : row.error ? String(row.error).slice(0, 500) : null,
    requestedBy: row.requested_by,
  };
}

function unavailableReason(row: any): string {
  if (row.expired_reason === 'erasure') return 'This export was withdrawn because a person in it asked to be erased; request a new export.';
  if (row.expired_at || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) return 'This export has expired (files are kept for 7 days); request a new export.';
  return 'Export file is no longer available; request a new export.';
}

const EXPORT_SELECT = `SELECT e.id, e.brand_id, e.kind, e.status, e.file_path, e.row_count, e.requested_by, e.error, e.created_at, e.completed_at,
    e.expires_at, e.expired_at, e.expired_reason, j.status AS job_status
  FROM exports e
  LEFT JOIN LATERAL (SELECT status FROM jobs WHERE kind = 'export.run' AND dedupe_key = e.id::text AND status IN ('queued','running') ORDER BY id DESC LIMIT 1) j ON true`;

async function getExport(tx: Queryable, brandId: string, id: string) {
  if (!UUID.test(id)) throw notFound('Export');
  const row = await one(tx, `${EXPORT_SELECT} WHERE e.brand_id = $1 AND e.id = $2`, [brandId, id]);
  if (!row) throw notFound('Export');
  return row;
}

export default async function reportsRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db, sys } = ctx;
  const P = (req: any) => req.params as { brandId: string; id: string };

  // ---------- reports ----------

  route(app, { method: 'GET', url: '/v1/brands/:brandId/reports/overview', summary: 'Totals and zero-filled daily series', scope: 'reports:read', query: days }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const n = req.parsed.query.days;
    return db.brand(brandId, async (tx) => {
      const brand = await one(tx, `SELECT currency FROM brands WHERE id = $1`, [brandId]);
      // UTC days, matching how bumpDaily() keys deliverability_daily.
      const rows = await many(tx,
        `WITH bounds AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today),
              d AS (SELECT generate_series(b.today - ($2::int - 1), b.today, interval '1 day')::date AS day FROM bounds b),
              a AS (SELECT (order_at AT TIME ZONE 'UTC')::date AS day, sum(amount) AS revenue, count(*)::int AS orders
                    FROM attributions, bounds b
                    WHERE brand_id = $1 AND order_at >= ((b.today - ($2::int - 1))::timestamp AT TIME ZONE 'UTC')
                    GROUP BY 1)
         SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
                COALESCE(dd.sent, 0) AS sent, COALESCE(dd.delivered, 0) AS delivered,
                COALESCE(dd.human_clicks, 0) AS human_clicks, COALESCE(dd.bot_clicks, 0) AS bot_clicks,
                COALESCE(dd.human_opens, 0) AS human_opens, COALESCE(dd.machine_opens, 0) AS machine_opens,
                COALESCE(dd.unsubscribes, 0) AS unsubscribes, COALESCE(dd.complaints, 0) AS complaints,
                COALESCE(a.revenue, 0) AS revenue, COALESCE(a.orders, 0) AS orders
         FROM d
         LEFT JOIN deliverability_daily dd ON dd.brand_id = $1 AND dd.provider = 'all' AND dd.day = d.day
         LEFT JOIN a ON a.day = d.day
         ORDER BY d.day`, [brandId, n]);
      const daily = rows.map((r) => ({
        date: r.date, sent: r.sent, delivered: r.delivered, humanClicks: r.human_clicks, botClicks: r.bot_clicks,
        humanOpens: r.human_opens, machineOpens: r.machine_opens, unsubscribes: r.unsubscribes, complaints: r.complaints,
        revenue: round2(Number(r.revenue)), orders: r.orders,
      }));
      const sum = (k: keyof (typeof daily)[number]) => daily.reduce((s, d) => s + (d[k] as number), 0);
      return {
        days: n,
        from: daily[0]?.date ?? null,
        to: daily[daily.length - 1]?.date ?? null,
        currency: brand?.currency ?? 'USD',
        totals: {
          sent: sum('sent'), delivered: sum('delivered'), humanClicks: sum('humanClicks'), botClicks: sum('botClicks'),
          revenue: round2(sum('revenue')), unsubscribes: sum('unsubscribes'), complaints: sum('complaints'),
          humanOpens: sum('humanOpens'), machineOpens: sum('machineOpens'), orders: sum('orders'),
        },
        daily,
      };
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/reports/attribution', summary: 'Revenue under several attribution models + Shopify order truth', scope: 'reports:read', query: days }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const n = req.parsed.query.days;
    return db.brand(brandId, async (tx) => {
      const brand = await one(tx, `SELECT currency, settings FROM brands WHERE id = $1`, [brandId]);
      const mine = brandModel(brand?.settings);
      const specs: ModelSpec[] = COMPARISON_MODELS.map((s) => ({ ...s }));
      if (!specs.some((s) => !s.includeMachine && sameModel(s.model, mine))) {
        const label = `${mine.touch === 'click' ? 'Human clicks' : 'Human clicks or human opens'}, ${mine.windowHours % 24 === 0 ? `${mine.windowHours / 24} day${mine.windowHours === 24 ? '' : 's'}` : `${mine.windowHours}h`}`;
        specs.unshift({ key: `brand_${mine.touch}_${mine.windowHours}h`, label, model: mine, includeMachine: false, isIndustryDefault: false });
      }
      const maxWindowHours = Math.max(...specs.map((s) => s.model.windowHours));

      // Shopify order truth: every non-cancelled order in the window, net of refunds.
      const truth = await one(tx,
        `SELECT EXISTS (SELECT 1 FROM orders WHERE brand_id = $1) AS any_orders,
                count(*)::int AS orders, COALESCE(sum(GREATEST(total - refunded, 0)), 0) AS revenue
         FROM orders WHERE brand_id = $1 AND placed_at >= now() - make_interval(days => $2::int) AND placed_at <= now() AND status <> 'cancelled'`,
        [brandId, n]);

      // Orders that can be attributed at all (linked to a profile), newest first, bounded.
      const orders = await many(tx,
        `SELECT external_id, profile_id, placed_at, GREATEST(total - refunded, 0) AS net
         FROM orders
         WHERE brand_id = $1 AND profile_id IS NOT NULL AND status <> 'cancelled'
           AND placed_at >= now() - make_interval(days => $2::int) AND placed_at <= now()
         ORDER BY placed_at DESC LIMIT $3`, [brandId, n, ATTRIBUTION_ORDER_CAP + 1]);
      const ordersCapped = orders.length > ATTRIBUTION_ORDER_CAP;
      if (ordersCapped) orders.length = ATTRIBUTION_ORDER_CAP;

      const byProfile = new Map<string, Touch[]>();
      let touchesCapped = false;
      if (orders.length) {
        const newest = new Date(orders[0]!.placed_at);
        const oldest = new Date(orders[orders.length - 1]!.placed_at);
        const from = new Date(oldest.getTime() - maxWindowHours * 3_600_000);
        const profileIds = [...new Set(orders.map((o) => o.profile_id as string))];
        const touches = await many(tx,
          `SELECT m.profile_id, me.message_id, me.type, me.at, me.machine
           FROM messages m JOIN message_events me ON me.message_id = m.id AND me.brand_id = $1
           WHERE m.brand_id = $1 AND m.profile_id = ANY($2::uuid[]) AND m.created_at <= $4
             AND me.type IN ('open', 'click') AND me.at >= $3 AND me.at <= $4
           ORDER BY me.at DESC LIMIT $5`, [brandId, profileIds, from, newest, ATTRIBUTION_TOUCH_CAP + 1]);
        touchesCapped = touches.length > ATTRIBUTION_TOUCH_CAP;
        if (touchesCapped) touches.length = ATTRIBUTION_TOUCH_CAP;
        for (const t of touches) {
          const list = byProfile.get(t.profile_id) ?? [];
          list.push({ messageId: t.message_id, kind: t.type, at: new Date(t.at), machine: t.machine });
          byProfile.set(t.profile_id, list);
        }
      }

      const totals = specs.map(() => ({ revenue: 0, orders: 0 }));
      for (const o of orders) {
        const touches = byProfile.get(o.profile_id);
        if (!touches?.length) continue;
        const at = new Date(o.placed_at);
        specs.forEach((s, i) => {
          const input = s.includeMachine ? touches.map((t) => ({ ...t, machine: false })) : touches;
          if (attribute(at, input, s.model).messageId) {
            totals[i]!.revenue += Number(o.net);
            totals[i]!.orders += 1;
          }
        });
      }

      const notes: string[] = [];
      if (ordersCapped) notes.push(`Only the ${ATTRIBUTION_ORDER_CAP.toLocaleString('en-US')} most recent profile-linked orders were recomputed; shorten the period for complete figures.`);
      if (touchesCapped) notes.push(`Engagement touches were capped at ${ATTRIBUTION_TOUCH_CAP.toLocaleString('en-US')}; older touches were not considered.`);
      return {
        days: n,
        currency: brand?.currency ?? 'USD',
        brandModel: mine,
        ordersConsidered: orders.length,
        capped: ordersCapped || touchesCapped,
        notes,
        models: specs.map((s, i) => ({
          key: s.key,
          label: s.label,
          name: s.label,
          touch: s.includeMachine ? 'any_open_or_click' : s.model.touch,
          windowHours: s.model.windowHours,
          humanOnly: !s.includeMachine,
          revenue: round2(totals[i]!.revenue),
          orders: totals[i]!.orders,
          isDefault: !s.includeMachine && sameModel(s.model, mine),
          isIndustryDefault: s.isIndustryDefault,
        })),
        shopifyTruth: truth?.any_orders ? { revenue: round2(Number(truth.revenue)), orders: truth.orders } : null,
      };
    });
  });

  // ---------- analytics dashboard ----------

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/reports/dashboard',
    summary: 'KPIs for a window vs the previous equal window, zero-filled daily series and campaign/flow split', scope: 'reports:read', query: rangeQuery,
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const r = range(req.parsed.query);
    return db.brand(brandId, async (tx) => {
      const brand = await one(tx, `SELECT currency FROM brands WHERE id = $1`, [brandId]);
      const current = await dashboardTotals(tx, brandId, r);
      const previous = await dashboardTotals(tx, brandId, r.previous);
      const daily = await dashboardDaily(tx, brandId, r);
      const channels = await channelSplit(tx, brandId, r);
      const subscribed = await subscribedNow(tx, brandId);
      // Rates are derived here once so every client computes them the same way.
      const rates = (t: typeof current) => ({
        deliveredRate: ratio(t.delivered, t.sent),
        hardBounceRate: ratio(t.hardBounces, t.sent),
        bounceRate: ratio(t.hardBounces + t.softBounces + t.policyBlocks, t.sent),
        complaintRate: ratio(t.complaints, t.sent),
        unsubscribeRate: ratio(t.unsubscribes, t.sent),
        humanOpenRate: ratio(t.uniqueHumanOpeners, t.received),
        humanClickRate: ratio(t.uniqueHumanClickers, t.received),
        revenuePerRecipient: ratio(t.attributedRevenue, t.recipients),
        attributedShareOfStore: t.storeRevenue === null ? null : ratio(t.attributedRevenue, t.storeRevenue),
        netSubscriberGrowth: t.newSubscribers - t.unsubscribes - t.complaints,
      });
      return {
        range: { from: r.from, to: r.to, days: r.days },
        previousRange: r.previous,
        currency: brand?.currency ?? 'USD',
        subscribedNow: subscribed,
        current: { ...current, ...rates(current) },
        previous: { ...previous, ...rates(previous) },
        daily,
        channels,
        definitions: {
          rollups: 'sent, delivered, bounces, complaints, unsubscribes, opens and clicks are counted on the UTC day the event happened',
          cohort: 'recipients, unique human openers/clickers and channel sends cover marketing messages decided in the window; machine opens and bot clicks never count',
          revenue: 'attributed revenue is the attribution ledger (your model) by order date; store revenue is every non-cancelled Shopify order net of refunds',
          growth: 'net subscriber growth = profiles that became subscribed in the window minus unsubscribes and complaints',
        },
      };
    });
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/reports/leaderboard',
    summary: 'Campaigns or flows ranked by attributed revenue in a window (cursor-paged)', scope: 'reports:read',
    query: rangeQuery.extend({
      kind: z.enum(['campaigns', 'flows']),
      limit: z.coerce.number().int().min(1).max(100).default(10),
      cursor: z.string().max(100).optional(),
    }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const { kind, limit, cursor } = req.parsed.query;
    const r = range(req.parsed.query);
    const offset = decodeOffset(cursor);
    const rows = await db.brand(brandId, (tx) => leaderboard(tx, brandId, kind, r, limit + 1, offset));
    const more = rows.length > limit;
    return {
      range: { from: r.from, to: r.to, days: r.days },
      data: rows.slice(0, limit).map((x) => ({ ...x, humanClickRate: ratio(x.uniqueHumanClickers, x.sent) })),
      nextCursor: more ? offsetCursor(offset + limit) : null,
    };
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/reports/decisions',
    summary: 'Why mail was not sent: send/skip/defer/fail outcomes and structured reasons for messages decided in a window', scope: 'reports:read', query: rangeQuery,
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const r = range(req.parsed.query);
    const b = await db.brand(brandId, (tx) => decisionBreakdown(tx, brandId, r));
    return { range: { from: r.from, to: r.to, days: r.days }, ...b };
  });

  // ---------- billing ----------

  route(app, { method: 'GET', url: '/v1/brands/:brandId/billing/usage', summary: 'Messaged profiles this month + transparent forecast', scope: 'reports:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const now = new Date();
    const period = monthKey(now);
    return db.brand(brandId, async (tx) => {
      const r = await one(tx, `SELECT count(*)::int AS n FROM billing_usage WHERE brand_id = $1 AND period = $2`, [brandId, period]);
      return { period, messagedProfiles: r.n, forecast: forecastMonth(now, r.n) };
    });
  });

  // ---------- exports ----------

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/exports', summary: 'Request a data export (produced asynchronously)', scope: 'data:export',
    body: z.object({ kind: z.enum(EXPORT_KINDS) }),
  }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'data:export');
    const { kind } = req.parsed.body;
    const row = await db.brand(brandId, async (tx) => {
      // Serialize export requests per brand so the pending limit can't be raced past.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('relay.exports:' || $1, 0))`, [brandId]);
      const pending = await one(tx, `SELECT count(*)::int AS n FROM exports WHERE brand_id = $1 AND status = 'pending' AND created_at > now() - interval '1 day'`, [brandId]);
      if (pending.n >= MAX_PENDING_EXPORTS) {
        throw new RelayError('too_many_exports', `This brand already has ${pending.n} exports in progress. Wait for one to finish before requesting another.`, 429);
      }
      const ex = await one(tx, `INSERT INTO exports (brand_id, kind, requested_by) VALUES ($1,$2,$3) RETURNING id`, [brandId, kind, a.actor]);
      await enqueue(tx, 'export.run', { exportId: ex.id }, { brandId, lane: 'bulk', dedupeKey: ex.id, maxAttempts: 3 });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'export.requested', target: `export:${ex.id}`, detail: { kind }, ip: req.ip });
      return getExport(tx, brandId, ex.id);
    });
    reply.status(201);
    return exportJson(ctx, row);
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/exports', summary: 'List recent exports', scope: 'data:export',
    query: z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'data:export');
    const rows = await db.brand(brandId, (tx) => many(tx, `${EXPORT_SELECT} WHERE e.brand_id = $1 ORDER BY e.created_at DESC LIMIT $2`, [brandId, req.parsed.query.limit]));
    return { data: await Promise.all(rows.map((r) => exportJson(ctx, r))) };
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/exports/:id', summary: 'Get export status', scope: 'data:export' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'data:export');
    return exportJson(ctx, await db.brand(brandId, (tx) => getExport(tx, brandId, id)));
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/exports/:id/download', summary: 'Download a finished export file', scope: 'data:export' }, async (req, reply: FastifyReply) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'data:export');
    const row = await db.brand(brandId, (tx) => getExport(tx, brandId, id));
    const file = await exportFile(ctx, row);
    if (!file) throw new RelayError('not_found', row.status === 'done' ? unavailableReason(row) : 'Export is not ready yet', 404);
    // Exports contain personal data: every download is recorded before a byte is sent.
    await db.brand(brandId, (tx) => audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'export.downloaded', target: `export:${id}`, detail: { kind: row.kind, bytes: file.size }, ip: req.ip }));
    const date = new Date(row.created_at).toISOString().slice(0, 10);
    const kind = String(row.kind).replace(/[^a-z0-9_-]/gi, '');
    return reply
      .header('content-type', file.ext === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8')
      .header('content-disposition', `attachment; filename="relay-${kind}-${date}.${file.ext}"`)
      .header('content-length', String(file.size))
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .send(createReadStream(file.path));
  });

  // ---------- audit log ----------

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/audit', summary: 'Audit log (newest first, cursor-paged)', scope: 'settings:read',
    query: page.extend({
      action: z.string().trim().min(1).max(100).optional(),
      actorType: z.enum(['user', 'agent', 'api_key', 'system', 'staff']).optional(),
    }),
  }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'settings:read');
    const { limit, cursor, action, actorType } = req.parsed.query;
    const before = decodeCursor(cursor);
    if (before !== null && !/^\d{1,18}$/.test(before)) throw invalid('Invalid cursor');
    const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
    const rows = await db.brand(brandId, (tx) => many(tx,
      `SELECT id, at, actor, action, target, detail, host(ip) AS ip FROM audit_log
       WHERE brand_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint)
         AND ($3::text IS NULL OR action LIKE $3 ESCAPE '\\')
         AND ($4::text IS NULL OR actor LIKE $4 ESCAPE '\\')
       ORDER BY id DESC LIMIT $5`,
      [brandId, before, action ? `${likeEscape(action)}%` : null, actorType ? `${likeEscape(ACTOR_PREFIX[actorType])}%` : null, limit + 1]));

    // Labels: emails only for users who belong to this brand's organization; key names via RLS.
    const parsed = rows.map((r) => parseActor(String(r.actor)));
    const userIds = [...new Set(parsed.filter((p) => p.type === 'user' && UUID.test(p.id)).map((p) => p.id))];
    const keyIds = [...new Set(parsed.filter((p) => (p.type === 'api_key' || p.type === 'agent') && UUID.test(p.id)).map((p) => p.id))];
    const [users, keys] = await Promise.all([
      userIds.length
        ? many(sys.pool, `SELECT u.id, u.email FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = ANY($2::uuid[])`, [a.orgId, userIds])
        : Promise.resolve([]),
      keyIds.length
        ? db.brand(brandId, (tx) => many(tx, `SELECT id, name FROM api_keys WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [brandId, keyIds]))
        : Promise.resolve([]),
    ]);
    const email = new Map(users.map((u) => [String(u.id), String(u.email)]));
    const keyName = new Map(keys.map((k) => [String(k.id), String(k.name)]));
    const label = (p: ReturnType<typeof parseActor>): string | null => {
      switch (p.type) {
        case 'user': return email.get(p.id) ?? 'Former member';
        case 'agent': return keyName.has(p.id) ? `${keyName.get(p.id)} (agent key)` : 'AI agent key';
        case 'api_key': return keyName.has(p.id) ? `${keyName.get(p.id)} (API key)` : 'API key';
        case 'system': return `System · ${p.id}`;
        case 'staff': return 'Relay support';
        default: return null;
      }
    };

    // Shaped by hand (not camel()) so free-form `details` documents are returned verbatim.
    const more = rows.length > limit;
    const data = rows.slice(0, limit).map((r, i) => ({
      id: String(r.id), at: r.at, action: r.action,
      actor: { ...parsed[i]!, label: label(parsed[i]!), raw: String(r.actor) },
      target: r.target, details: r.detail, ip: r.ip,
    }));
    const last = data[data.length - 1];
    return { data, nextCursor: more && last ? Buffer.from(last.id).toString('base64url') : null };
  });
}
