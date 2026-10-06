/**
 * Periodic work. In production this runs in every worker; each tick is safe to run concurrently
 * because it only enqueues deduplicated jobs, claims rows with SKIP LOCKED, or runs idempotent
 * maintenance statements. Never send mail or do per-tenant business work inline here.
 */
import { many, enqueue, reapExpired, evaluateSegmentsForProfiles, pruneLimitState, redactError } from '@relay/db';
import type { Ctx } from './context.js';
import { enqueueDeferredRetries } from './campaigns.js';
import { pendingWebhooks } from './feedback.js';
import { deleteExpiredExportFiles } from './exports.js';
import { OPPORTUNITY_SNAPSHOT_RETENTION_DAYS, enqueueStaleOpportunitySnapshots } from './opportunities.js';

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
  // Quiet-hours / capacity deferrals: one deduplicated bulk job per campaign (campaign.retry_deferred).
  { name: 'deferred-messages', everyMs: 60_000, run: (ctx) => enqueueDeferredRetries(ctx) },
  {
    // Safety net for accounting left pending by a fault after provider acceptance (see send.ts).
    name: 'message-accounting', everyMs: 300_000, run: async (ctx) => {
      const brands = await many(ctx.db.pool, `SELECT DISTINCT brand_id FROM messages WHERE accounting_pending AND sent_at < now() - interval '2 minutes' LIMIT 500`);
      for (const b of brands) await enqueue(ctx.db.pool, 'message.accounting', {}, { brandId: b.brand_id, lane: 'maintenance', dedupeKey: `accounting:${b.brand_id}` });
    },
  },
  {
    // Incremental segments: only profiles that changed since the last pass.
    name: 'dirty-segments', everyMs: 10_000, run: async (ctx) => {
      const brands = await many(ctx.db.pool, `SELECT DISTINCT brand_id FROM dirty_profiles LIMIT 200`);
      let failed = 0;
      for (const { brand_id } of brands) {
        // Isolated per brand: one tenant's broken segment rolls back only its own batch (the dirty
        // rows stay for the next pass) and cannot starve every other brand's evaluation.
        try {
          await ctx.db.tx(async (tx) => {
            const rows = await many(tx, `DELETE FROM dirty_profiles WHERE (brand_id, profile_id) IN
                (SELECT brand_id, profile_id FROM dirty_profiles WHERE brand_id = $1 ORDER BY marked_at LIMIT 2000 FOR UPDATE SKIP LOCKED)
              RETURNING profile_id`, [brand_id]);
            const res = await evaluateSegmentsForProfiles(tx, brand_id, rows.map((r) => r.profile_id));
            if (res.failed.length) ctx.log.warn({ brandId: brand_id, failedSegments: res.failed.length }, 'segments marked eval_status=error');
          });
        } catch (e) {
          failed++;
          ctx.log.error({ brandId: brand_id, err: redactError(e) }, 'incremental segment evaluation failed for brand');
        }
      }
      return failed;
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
    // Secrets and personal data that must not outlive their purpose by a day: sign-in and
    // double-opt-in links inside sent platform-email jobs, and erased people's addresses in the
    // proof-of-erasure records (kept as a hash plus the request outcome).
    name: 'scrub-secrets', everyMs: 10 * 60_000, run: (ctx) => scrubSecrets(ctx, `interval '1 hour'`),
  },
  // Restart-safe: only brands whose latest snapshot is stale are enqueued, deduplicated per brand.
  { name: 'revenue-opportunities', everyMs: 3_600_000, run: (ctx) => enqueueStaleOpportunitySnapshots(ctx) },
  { name: 'retention', everyMs: 24 * 3_600_000, run: (ctx) => runRetention(ctx) },
];

/**
 * Retention windows (documented in docs/OPERATIONS.md "Data retention"). Every sweep is idempotent
 * and works in bounded batches, so it is safe in every worker replica and after a long outage.
 */
export const RETENTION = {
  doneJobsDays: 3,
  deadJobsDays: 30,
  webhookPayloadDays: 3,
  webhookRowDays: 14,
  failedWebhookDays: 30,
  unconfirmedFormSubmissionDays: 30,
  idempotencyKeyDays: 2,
  closedPrivacyRequestDays: 30,
} as const;

const BATCH = 5000;

/** Runs a `… LIMIT ${BATCH}`-bounded statement until it touches fewer rows than a batch. */
async function inBatches(ctx: Ctx, sql: string, params: unknown[] = [], maxBatches = 200): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = (await ctx.db.query(sql, params)).rowCount ?? 0;
    total += n;
    if (n < BATCH) break;
  }
  return total;
}

/** By physical row id, for tables without a single-column key (and to keep each batch's lock short). */
const byCtid = (table: string, where: string) =>
  `DELETE FROM ${table} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${table} WHERE ${where} LIMIT ${BATCH}))`;

/** `recent` bounds the scan for the frequent pass; the daily pass covers everything. */
export async function scrubSecrets(ctx: Ctx, recent: string | null) {
  await inBatches(ctx,
    `UPDATE jobs SET payload = '{}'::jsonb WHERE id IN (
       SELECT id FROM jobs WHERE status IN ('done','dead') AND kind = 'platform.email' AND payload <> '{}'::jsonb
         ${recent ? `AND finished_at > now() - ${recent} - interval '30 minutes'` : ''}
         AND (status = 'done' OR finished_at < now() - interval '1 day')
       LIMIT ${BATCH})`);
  await inBatches(ctx,
    `UPDATE privacy_requests SET subject = jsonb_strip_nulls(jsonb_build_object(
       'customer', jsonb_strip_nulls(jsonb_build_object(
         'emailSha256', CASE WHEN subject #>> '{customer,email}' IS NOT NULL
           THEN encode(sha256(convert_to(lower(btrim(subject #>> '{customer,email}')), 'UTF8')), 'hex') END,
         'id', subject #> '{customer,id}')),
       'profileId', subject -> 'profileId', 'shop', subject -> 'shop', 'minimized', true))
     WHERE id IN (SELECT id FROM privacy_requests WHERE kind = 'erase' AND status = 'done' AND subject #> '{customer,email}' IS NOT NULL LIMIT ${BATCH})`);
}

export async function runRetention(ctx: Ctx) {
  const R = RETENTION;
  await inBatches(ctx, `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE status = 'done' AND finished_at < now() - make_interval(days => ${R.doneJobsDays}) LIMIT ${BATCH})`);
  await inBatches(ctx, `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE status = 'dead' AND finished_at < now() - make_interval(days => ${R.deadJobsDays}) LIMIT ${BATCH})`);
  await scrubSecrets(ctx, null);
  // Raw webhook bodies carry customer PII. Processed ones are only kept long enough to investigate;
  // the row (with the payload hash Shopify replays are deduplicated on) outlives Shopify's 72 h
  // retry window. Rows that failed processing are kept a little longer for diagnosis.
  await inBatches(ctx,
    `UPDATE inbound_webhooks SET payload = jsonb_build_object('redacted', 'retention') WHERE id IN (
       SELECT id FROM inbound_webhooks WHERE status IN ('processed','ignored') AND processed_at < now() - make_interval(days => ${R.webhookPayloadDays})
         AND NOT payload ? 'redacted' LIMIT ${BATCH})`);
  await inBatches(ctx, `DELETE FROM inbound_webhooks WHERE id IN (SELECT id FROM inbound_webhooks WHERE status IN ('processed','ignored') AND processed_at < now() - make_interval(days => ${R.webhookRowDays}) LIMIT ${BATCH})`);
  await inBatches(ctx, `DELETE FROM inbound_webhooks WHERE id IN (SELECT id FROM inbound_webhooks WHERE status = 'error' AND received_at < now() - make_interval(days => ${R.failedWebhookDays}) LIMIT ${BATCH})`);
  await inBatches(ctx, byCtid('sessions', `expires_at < now()`));
  await inBatches(ctx, byCtid('login_tokens', `expires_at < now() - interval '1 day'`));
  await inBatches(ctx, byCtid('idempotency_keys', `created_at < now() - make_interval(days => ${R.idempotencyKeyDays})`));
  await inBatches(ctx, byCtid('webauthn_challenges', `expires_at < now()`));
  await inBatches(ctx, byCtid('oauth_states', `expires_at < now()`));
  // Uploaded CSVs are sensitive: an import whose job never ran (e.g. dead-lettered) loses its source too.
  await ctx.db.query(
    `UPDATE profile_imports SET status = 'failed', error = 'Upload expired before processing', source_csv = NULL, source_bytes = 0, completed_at = now()
     WHERE status IN ('queued','running') AND expires_at < now() - interval '1 day'`);
  await ctx.db.query(`DELETE FROM profile_imports WHERE expires_at < now() AND status IN ('draft','completed','failed','cancelled')`);
  // Bot/rate rejections and never-confirmed double opt-ins are not consent evidence (confirmation
  // links expire after 7 days); they only hold addresses and IPs of people who never subscribed.
  await inBatches(ctx, `DELETE FROM form_submissions WHERE id IN (SELECT id FROM form_submissions WHERE status <> 'confirmed'
    AND created_at < now() - make_interval(days => ${R.unconfirmedFormSubmissionDays}) LIMIT ${BATCH})`);
  // Data-request exports name their subject; once the request is closed and its file expired, forget who.
  await ctx.db.query(
    `UPDATE privacy_requests SET subject = jsonb_build_object('minimized', true, 'customer', jsonb_strip_nulls(jsonb_build_object('id', subject #> '{customer,id}')))
     WHERE kind = 'export' AND status = 'done' AND completed_at < now() - make_interval(days => ${R.closedPrivacyRequestDays})
       AND subject #> '{customer,email}' IS NOT NULL`);
  for (let i = 0; i < 100 && (await deleteExpiredExportFiles(ctx)) > 0; i++);
  await ctx.db.query(`UPDATE exports SET params = jsonb_build_object('redacted', true) WHERE kind = 'person' AND expired_at IS NOT NULL AND file_path IS NULL AND params <> jsonb_build_object('redacted', true)`);
  await inBatches(ctx, `DELETE FROM opportunity_snapshots WHERE id IN (SELECT id FROM opportunity_snapshots
    WHERE computed_at < now() - make_interval(days => ${OPPORTUNITY_SNAPSHOT_RETENTION_DAYS}) LIMIT ${BATCH})`);
  await pruneLimitState(ctx.db.pool);
}

export function startScheduler(ctx: Ctx, signal: AbortSignal) {
  const timers: NodeJS.Timeout[] = [];
  for (const t of TASKS) {
    let running = false;
    const tick = async () => {
      if (running || signal.aborted) return;
      running = true;
      try { await t.run(ctx); } catch (e) { ctx.log.error({ err: redactError(e), task: t.name }, 'scheduled task failed'); } finally { running = false; }
    };
    timers.push(setInterval(tick, t.everyMs));
    setTimeout(tick, 1_000 + Math.random() * 2_000);
  }
  signal.addEventListener('abort', () => timers.forEach(clearInterval));
}
