/**
 * Periodic work. In production this runs in every worker; each tick is safe to run concurrently
 * because it only enqueues deduplicated jobs or claims rows with SKIP LOCKED.
 */
import { many, enqueue, reapExpired, evaluateSegmentsForProfiles, pruneLimitState } from '@relay/db';
import type { Ctx } from './context.js';
import { retryDeferred } from './campaigns.js';
import { pendingWebhooks } from './feedback.js';

interface Task { name: string; everyMs: number; run: (ctx: Ctx) => Promise<unknown> }

export const TASKS: Task[] = [
  { name: 'reap-expired-jobs', everyMs: 30_000, run: (ctx) => reapExpired(ctx.db) },
  {
    // Durable flow timers: claim due runs and hand them to the realtime lane.
    name: 'flow-timers', everyMs: 5_000, run: async (ctx) => {
      const due = await many(ctx.db.pool,
        `SELECT id, brand_id FROM flow_runs WHERE status IN ('active','waiting','waiting_event') AND next_run_at <= now()
           AND (locked_until IS NULL OR locked_until < now()) ORDER BY next_run_at LIMIT 1000`);
      for (const r of due) await enqueue(ctx.db.pool, 'flow.advance', { runId: r.id }, { brandId: r.brand_id, dedupeKey: `run:${r.id}` });
      return due.length;
    },
  },
  {
    name: 'scheduled-campaigns', everyMs: 15_000, run: async (ctx) => {
      const due = await many(ctx.db.pool, `SELECT id, brand_id FROM campaigns WHERE status = 'scheduled' AND (scheduled_at IS NULL OR scheduled_at <= now())`);
      for (const c of due) await enqueue(ctx.db.pool, 'campaign.prepare', { campaignId: c.id }, { brandId: c.brand_id, lane: 'bulk', dedupeKey: c.id });
    },
  },
  { name: 'deferred-messages', everyMs: 60_000, run: (ctx) => retryDeferred(ctx) },
  {
    // Incremental segments: only profiles that changed since the last pass.
    name: 'dirty-segments', everyMs: 10_000, run: async (ctx) => {
      const brands = await many(ctx.db.pool, `SELECT DISTINCT brand_id FROM dirty_profiles LIMIT 200`);
      for (const { brand_id } of brands) {
        await ctx.db.tx(async (tx) => {
          const rows = await many(tx, `DELETE FROM dirty_profiles WHERE (brand_id, profile_id) IN
              (SELECT brand_id, profile_id FROM dirty_profiles WHERE brand_id = $1 ORDER BY marked_at LIMIT 2000 FOR UPDATE SKIP LOCKED)
            RETURNING profile_id`, [brand_id]);
          await evaluateSegmentsForProfiles(tx, brand_id, rows.map((r) => r.profile_id));
        });
      }
    },
  },
  {
    // Time-relative segments change with the clock alone ("no purchase in 90 days"): full re-eval hourly.
    name: 'time-relative-segments', everyMs: 3_600_000, run: async (ctx) => {
      const segs = await many(ctx.db.pool, `SELECT id, brand_id FROM segments WHERE time_relative OR last_full_eval_at IS NULL OR last_full_eval_at < now() - interval '24 hours'`);
      for (const s of segs) await enqueue(ctx.db.pool, 'segment.evaluate', { segmentId: s.id }, { brandId: s.brand_id, lane: 'bulk', dedupeKey: s.id });
    },
  },
  {
    name: 'breakers', everyMs: 300_000, run: async (ctx) => {
      const brands = await many(ctx.db.pool, `SELECT DISTINCT brand_id FROM deliverability_daily WHERE day >= current_date - 6 AND provider = 'all' AND sent > 0`);
      for (const b of brands) await enqueue(ctx.db.pool, 'breaker.evaluate', { brandId: b.brand_id }, { brandId: b.brand_id, lane: 'maintenance', dedupeKey: b.brand_id });
    },
  },
  {
    name: 'shopify-reconcile', everyMs: 6 * 3_600_000, run: async (ctx) => {
      const ints = await many(ctx.db.pool, `SELECT id, brand_id FROM integrations WHERE provider = 'shopify' AND status = 'active' AND backfill_status = 'done'
                                             AND (last_reconciled_at IS NULL OR last_reconciled_at < now() - interval '20 hours')`);
      for (const i of ints) await enqueue(ctx.db.pool, 'shopify.reconcile', { integrationId: i.id }, { brandId: i.brand_id, lane: 'maintenance', dedupeKey: i.id });
    },
  },
  {
    name: 'reverify-domains', everyMs: 24 * 3_600_000, run: async (ctx) => {
      const ds = await many(ctx.db.pool, `SELECT id, brand_id FROM sending_domains WHERE last_checked_at IS NULL OR last_checked_at < now() - interval '24 hours'`);
      for (const d of ds) await enqueue(ctx.db.pool, 'domain.verify', { domainId: d.id }, { brandId: d.brand_id, lane: 'maintenance', dedupeKey: d.id });
    },
  },
  {
    // Safety net: webhooks stored but whose job never ran (e.g. enqueue failed) get re-enqueued.
    name: 'stuck-webhooks', everyMs: 120_000, run: async (ctx) => {
      for (const w of await pendingWebhooks(ctx)) {
        await enqueue(ctx.db.pool, w.provider === 'ses' ? 'ses.feedback' : 'shopify.webhook', { webhookId: w.id }, { dedupeKey: String(w.id) });
      }
    },
  },
  {
    name: 'event-partitions', everyMs: 24 * 3_600_000, run: async (ctx) =>
      void await ctx.db.query(`SELECT relay_ensure_event_partition((date_trunc('month', now()) + make_interval(months => m))::date) FROM generate_series(0, 3) m`),
  },
  {
    name: 'retention', everyMs: 24 * 3_600_000, run: async (ctx) => {
      await ctx.db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < now() - interval '3 days'`);
      await ctx.db.query(`DELETE FROM inbound_webhooks WHERE status IN ('processed','ignored') AND processed_at < now() - interval '14 days'`);
      await ctx.db.query(`DELETE FROM sessions WHERE expires_at < now()`);
      await ctx.db.query(`DELETE FROM login_tokens WHERE expires_at < now() - interval '1 day'`);
      await ctx.db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '2 days'`);
      await ctx.db.query(`DELETE FROM webauthn_challenges WHERE expires_at < now()`);
      await ctx.db.query(`DELETE FROM oauth_states WHERE expires_at < now()`);
      await ctx.db.query(`DELETE FROM profile_imports WHERE expires_at < now() AND status IN ('draft','completed','failed','cancelled')`);
      await pruneLimitState(ctx.db.pool);
    },
  },
];

export function startScheduler(ctx: Ctx, signal: AbortSignal) {
  const timers: NodeJS.Timeout[] = [];
  for (const t of TASKS) {
    let running = false;
    const tick = async () => {
      if (running || signal.aborted) return;
      running = true;
      try { await t.run(ctx); } catch (e) { ctx.log.error({ err: e, task: t.name }, 'scheduled task failed'); } finally { running = false; }
    };
    timers.push(setInterval(tick, t.everyMs));
    setTimeout(tick, 1_000 + Math.random() * 2_000);
  }
  signal.addEventListener('abort', () => timers.forEach(clearInterval));
}
