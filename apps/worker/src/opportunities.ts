/**
 * Revenue-opportunity snapshots (rules: @relay/core opportunities.ts, facts: @relay/db opportunities.ts).
 *
 * Read-only over tenant data: the job gathers aggregates in one consistent read-only snapshot and
 * appends an `opportunity_snapshots` row. Running it twice only adds a second, equivalent snapshot
 * (the latest wins), so at-least-once delivery is harmless.
 */
import { assessRevenueOpportunities, assessShopifyIntegrationHealth } from '@relay/core';
import { enqueueOpportunityRefresh, gatherOpportunityFacts, insertOpportunitySnapshot, many, one } from '@relay/db';
import type { Ctx } from './context.js';

/** A brand's snapshot is refreshed by the scheduler when its latest one is older than this. */
export const OPPORTUNITY_REFRESH_HOURS = 20;
/** Snapshots older than this are deleted by the retention task. */
export const OPPORTUNITY_SNAPSHOT_RETENTION_DAYS = 180;
const FACTS_STATEMENT_TIMEOUT_MS = 120_000;

export async function computeOpportunities(ctx: Ctx, brandId: string): Promise<void> {
  const now = ctx.now();
  const result = await ctx.db.tx(async (tx) => {
    // Every fact comes from the same instant, so counts cannot disagree with each other.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await tx.query(`SELECT set_config('statement_timeout', $1, true)`, [String(FACTS_STATEMENT_TIMEOUT_MS)]);
    if (!(await one(tx, `SELECT 1 FROM brands WHERE id = $1`, [brandId]))) return null;
    const shopify = await one(tx,
      `SELECT status, status_detail, backfill_status, last_reconciled_at FROM integrations
       WHERE brand_id = $1 AND provider = 'shopify' ORDER BY (status = 'active') DESC LIMIT 1`, [brandId]);
    const health = shopify ? assessShopifyIntegrationHealth({
      status: shopify.status, statusDetail: shopify.status_detail, backfillStatus: shopify.backfill_status, lastReconciledAt: shopify.last_reconciled_at,
    }).state : null;
    const facts = await gatherOpportunityFacts(tx, brandId, now, { connected: shopify?.status === 'active', healthy: health === 'healthy' });
    return { facts, report: assessRevenueOpportunities(facts) };
  });
  if (!result) return; // brand deleted meanwhile
  await insertOpportunitySnapshot(ctx.db.pool, brandId, now, result.facts, result.report);
  ctx.log.info({ brandId, open: result.report.totals.open, covered: result.report.totals.covered }, 'opportunities computed');
}

/** Enqueues a refresh for brands whose latest snapshot is missing or stale (deduplicated per brand). */
export async function enqueueStaleOpportunitySnapshots(ctx: Ctx, limit = 500): Promise<number> {
  const stale = await many(ctx.db.pool,
    `SELECT b.id FROM brands b
     WHERE NOT EXISTS (SELECT 1 FROM opportunity_snapshots s WHERE s.brand_id = b.id AND s.computed_at > now() - make_interval(hours => $1))
     ORDER BY b.id LIMIT $2`, [OPPORTUNITY_REFRESH_HOURS, limit]);
  for (const b of stale) await enqueueOpportunityRefresh(ctx.db.pool, b.id);
  return stale.length;
}
