/**
 * Revenue opportunities: the latest worker-computed snapshot (@relay/core opportunities.ts), with
 * people's dismissals applied. Reading never computes anything in the request thread; a refresh only
 * enqueues the deduplicated `opportunities.compute` job. Acting on an opportunity happens elsewhere
 * (drafting a library flow or a campaign) and still needs a human to activate or approve it.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  OPPORTUNITY_KEYS, OPPORTUNITY_SCENARIOS, notFound,
  type Opportunity, type OpportunityKey, type OpportunityReport,
} from '@relay/core';
import { audit, enqueueOpportunityRefresh, latestOpportunitySnapshot, many, one, opportunityHistory, type Queryable } from '@relay/db';
import { route } from '../http.js';
import { requireBrand, requireOrg } from '../auth.js';
import type { AppCtx } from '../context.js';

/** A snapshot older than this is shown with a "stale" flag (the scheduler refreshes daily). */
const STALE_AFTER_HOURS = 36;
const round2 = (n: number) => Math.round(n * 100) / 100;

const dismissBody = z.object({
  reason: z.enum(['not_relevant', 'handled_elsewhere', 'later']),
  note: z.string().trim().max(500).optional().transform((v) => (v ? v : null)),
  /** `later` only: snooze length. */
  days: z.number().int().min(1).max(180).default(30),
});
const historyQuery = z.object({ days: z.coerce.number().int().min(7).max(180).default(90) });
const keyParam = z.enum(OPPORTUNITY_KEYS);

interface Dismissal { reason: string; note: string | null; dismissedBy: string; dismissedAt: string; until: string | null }

async function dismissalsFor(q: Queryable, brandId: string): Promise<Map<string, Dismissal>> {
  const rows = await many(q,
    `SELECT key, reason, note, dismissed_by, dismissed_at, until FROM opportunity_dismissals
     WHERE brand_id = $1 AND (until IS NULL OR until > now())`, [brandId]);
  return new Map(rows.map((r) => [r.key as string, {
    reason: r.reason, note: r.note, dismissedBy: r.dismissed_by, dismissedAt: r.dismissed_at, until: r.until,
  }]));
}

/** The snapshot as served: dismissals applied, totals recomputed over what is still open. */
export function presentReport(report: OpportunityReport, dismissals: Map<string, Dismissal>) {
  const opportunities = report.opportunities.map((o: Opportunity) => ({ ...o, dismissal: dismissals.get(o.key) ?? null }));
  const open = opportunities.filter((o) => o.state === 'open' && !o.dismissal);
  return {
    windowDays: report.windowDays,
    currency: report.currency,
    totals: {
      ...report.totals,
      openEstimate: round2(open.reduce((s, o) => s + (o.estimate?.amount ?? 0), 0)),
      open: open.length,
      dismissed: opportunities.filter((o) => o.dismissal).length,
    },
    opportunities,
  };
}

const isRefreshing = async (q: Queryable, brandId: string) =>
  !!(await one(q, `SELECT 1 FROM jobs WHERE kind = 'opportunities.compute' AND dedupe_key = $1 AND status IN ('queued','running')`, [`opportunities:${brandId}`]));

export default async function opportunityRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  const P = (req: any) => req.params as { brandId: string; key: string; orgId: string };
  // Live flow names and attributed revenue appear in the report, so both read scopes are needed.
  const authorizeRead = async (req: any, brandId: string) => {
    await requireBrand(ctx, req, brandId, 'reports:read');
    return requireBrand(ctx, req, brandId, 'flows:read');
  };

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/opportunities',
    summary: 'Evidence-backed revenue opportunities from the latest snapshot (counts, value at stake, labelled scenarios, measured results)',
    scope: 'reports:read',
  }, async (req) => {
    const { brandId } = P(req);
    await authorizeRead(req, brandId);
    return db.brand(brandId, async (tx) => {
      const refreshing = await isRefreshing(tx, brandId);
      const snap = await latestOpportunitySnapshot(tx, brandId);
      const scenarios = Object.entries(OPPORTUNITY_SCENARIOS).map(([key, s]) => ({ key, rate: s.rate, description: s.describe }));
      if (!snap) return { status: refreshing ? 'computing' : 'empty', computedAt: null, stale: false, refreshing, scenarios, report: null };
      const computedAt = new Date(snap.computed_at);
      return {
        status: 'ready',
        computedAt: computedAt.toISOString(),
        stale: Date.now() - computedAt.getTime() > STALE_AFTER_HOURS * 3_600_000,
        refreshing,
        scenarios,
        report: presentReport(snap.report as OpportunityReport, await dismissalsFor(tx, brandId)),
      };
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/opportunities/refresh',
    summary: 'Recompute opportunities in the background (deduplicated per brand)',
    scope: 'reports:read',
    config: { rateLimit: { max: 6, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const { brandId } = P(req);
    await authorizeRead(req, brandId);
    const jobId = await db.brand(brandId, (tx) => enqueueOpportunityRefresh(tx, brandId));
    reply.status(202);
    return { queued: jobId !== null, alreadyQueued: jobId === null };
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/opportunities/history',
    summary: 'Daily opportunity totals and per-opportunity amounts, to show whether acting moved them',
    scope: 'reports:read', query: historyQuery,
  }, async (req) => {
    const { brandId } = P(req);
    await authorizeRead(req, brandId);
    const rows = await db.brand(brandId, (tx) => opportunityHistory(tx, brandId, req.parsed.query.days));
    return {
      days: req.parsed.query.days,
      data: rows.map((r) => ({ day: new Date(r.computed_at).toISOString().slice(0, 10), computedAt: r.computed_at, totals: r.totals, byKey: r.by_key ?? {} })),
    };
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/opportunities/:key/dismiss',
    summary: 'Dismiss or snooze an opportunity with a reason (hides advice only; audited)',
    scope: 'campaigns:write', body: dismissBody,
  }, async (req) => {
    const { brandId } = P(req);
    const key = keyParam.safeParse(P(req).key);
    if (!key.success) throw notFound('Opportunity');
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const row = await one(tx,
        `INSERT INTO opportunity_dismissals (brand_id, key, reason, note, dismissed_by, until)
         VALUES ($1,$2,$3,$4,$5, CASE WHEN $3 = 'later' THEN now() + make_interval(days => $6::int) END)
         ON CONFLICT (brand_id, key) DO UPDATE SET reason = EXCLUDED.reason, note = EXCLUDED.note,
           dismissed_by = EXCLUDED.dismissed_by, dismissed_at = now(), until = EXCLUDED.until
         RETURNING reason, note, dismissed_by, dismissed_at, until`,
        [brandId, key.data, b.reason, b.note, a.actor, b.days]);
      await audit(tx, {
        orgId: a.orgId, brandId, actor: a.actor, action: 'opportunity.dismissed', target: `opportunity:${key.data}`,
        detail: { reason: b.reason, note: b.note, until: row!.until }, ip: req.ip,
      });
      return { key: key.data as OpportunityKey, dismissal: { reason: row!.reason, note: row!.note, dismissedBy: row!.dismissed_by, dismissedAt: row!.dismissed_at, until: row!.until } };
    });
  });

  route(app, {
    method: 'DELETE', url: '/v1/brands/:brandId/opportunities/:key/dismiss',
    summary: 'Restore a dismissed opportunity', scope: 'campaigns:write',
  }, async (req) => {
    const { brandId } = P(req);
    const key = keyParam.safeParse(P(req).key);
    if (!key.success) throw notFound('Opportunity');
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    return db.brand(brandId, async (tx) => {
      const gone = await one(tx, `DELETE FROM opportunity_dismissals WHERE brand_id = $1 AND key = $2 RETURNING reason`, [brandId, key.data]);
      if (gone) await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'opportunity.restored', target: `opportunity:${key.data}`, ip: req.ip });
      return { key: key.data, restored: !!gone };
    });
  });

  route(app, {
    method: 'GET', url: '/v1/orgs/:orgId/opportunities',
    summary: 'Revenue opportunities across the brands you can see, largest first (agency view)',
  }, async (req) => {
    const { orgId } = P(req);
    const o = await requireOrg(ctx, req, orgId, 'viewer');
    if (o.brandIds.length === 0) return { data: [] };
    return db.brand(o.brandIds, async (tx) => {
      const rows = await many(tx,
        `SELECT b.id, b.name, b.currency, s.computed_at, s.report
         FROM brands b
         LEFT JOIN LATERAL (SELECT computed_at, report FROM opportunity_snapshots WHERE brand_id = b.id ORDER BY computed_at DESC LIMIT 1) s ON true
         WHERE b.id = ANY($1::uuid[])`, [o.brandIds]);
      const dismissed = await many(tx,
        `SELECT brand_id, key FROM opportunity_dismissals WHERE brand_id = ANY($1::uuid[]) AND (until IS NULL OR until > now())`, [o.brandIds]);
      const data = rows.map((r) => {
        const mine = new Map(dismissed.filter((d) => d.brand_id === r.id).map((d) => [d.key as string, {} as Dismissal]));
        const report = r.report ? presentReport(r.report as OpportunityReport, mine) : null;
        const top = report?.opportunities.filter((x) => x.state === 'open' && !x.dismissal).slice(0, 3)
          .map((x) => ({ key: x.key, title: x.title, category: x.category, estimate: x.estimate?.amount ?? null, valueAtStake: x.valueAtStake?.amount ?? null })) ?? [];
        return {
          brand: { id: r.id, name: r.name },
          currency: report?.currency ?? r.currency ?? 'USD',
          computedAt: r.computed_at ?? null,
          openEstimate: report?.totals.openEstimate ?? null,
          realized: report?.totals.realized ?? null,
          open: report?.totals.open ?? null,
          covered: report?.totals.covered ?? null,
          top,
        };
      });
      data.sort((x, y) => (y.openEstimate ?? -1) - (x.openEstimate ?? -1) || x.brand.name.localeCompare(y.brand.name));
      return { data };
    });
  });
}
