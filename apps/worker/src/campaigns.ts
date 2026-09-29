/**
 * Campaign sending: snapshot the audience once (so membership churn mid-send can't double-send
 * or skip), then send in batches on the bulk lane. Pausing takes effect between messages.
 */
import { one, many, enqueue, audit } from '@relay/db';
import type { Ctx } from './context.js';
import { sendMessage } from './send.js';

const BATCH = 500;

interface AudienceRef { type: 'list' | 'segment'; id: string }

/** Profiles in any of the given lists ($param) or segments ($param+1). */
function audienceSql(param: number) {
  // Always references both arrays (empty arrays match nothing) so every bound parameter is typed.
  return `(p.id IN (SELECT profile_id FROM list_members WHERE list_id = ANY($${param}::uuid[]))
        OR p.id IN (SELECT profile_id FROM segment_members WHERE segment_id = ANY($${param + 1}::uuid[])))`;
}
const ids = (refs: AudienceRef[], t: 'list' | 'segment') => refs.filter((r) => r.type === t).map((r) => r.id);

export async function prepareCampaign(ctx: Ctx, brandId: string, campaignId: string) {
  await ctx.db.tx(async (tx) => {
    const c = await one(tx, `SELECT * FROM campaigns WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [brandId, campaignId]);
    if (!c || c.status !== 'scheduled') return;
    // A segment redefined after scheduling/approval would change who receives it: ask a human again.
    if (c.audience_versions) {
      const pinned = c.audience_versions as Record<string, number>;
      const now = await many(tx, `SELECT id, version FROM segments WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [c.brand_id, Object.keys(pinned)]);
      const changed = Object.keys(pinned).filter((id) => now.find((s) => s.id === id)?.version !== pinned[id]);
      if (changed.length) {
        await tx.query(`UPDATE campaigns SET status = 'pending_approval', approved_by = NULL, approved_at = NULL WHERE brand_id = $2 AND id = $1`, [campaignId, brandId]);
        await audit(tx, { brandId: c.brand_id, actor: 'system:worker', action: 'campaign.approval_invalidated', target: `campaign:${campaignId}`, detail: { changedSegments: changed } });
        return;
      }
    }
    const include: AudienceRef[] = c.audience.include ?? [];
    const exclude: AudienceRef[] = c.audience.exclude ?? [];
    const aud = [ids(include, 'list'), ids(include, 'segment'), ids(exclude, 'list'), ids(exclude, 'segment')];
    // Audience predicate; `o` is the parameter index of the first audience array.
    const base = (o: number) => `FROM profiles p WHERE p.brand_id = $1 AND p.merged_into IS NULL AND p.email IS NOT NULL
      AND ${audienceSql(o)} AND NOT ${audienceSql(o + 2)}`;
    const stats = await one(tx,
      `SELECT count(*)::int AS matched,
              count(*) FILTER (WHERE p.email_consent <> 'subscribed')::int AS not_subscribed,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM suppressions s WHERE s.brand_id = p.brand_id AND s.email = p.email))::int AS suppressed
       ${base(2)}`, [c.brand_id, ...aud]);
    const ins = await tx.query(
      `INSERT INTO campaign_recipients (campaign_id, brand_id, profile_id, batch, holdout)
       SELECT $2, $1, p.id, (row_number() OVER (ORDER BY p.id) - 1) / $3, random() < $4
       ${base(5)} AND p.email_consent = 'subscribed'
       ON CONFLICT DO NOTHING`, [c.brand_id, campaignId, BATCH, Number(c.holdout_percent) / 100, ...aud]);
    const batches = await one(tx, `SELECT COALESCE(max(batch), -1)::int AS m FROM campaign_recipients WHERE brand_id = $2 AND campaign_id = $1`, [campaignId, brandId]);
    await tx.query(`UPDATE campaigns SET status = 'sending', send_started_at = now(), recipient_count = $2, audience_stats = $3 WHERE brand_id = $4 AND id = $1`,
      [campaignId, ins.rowCount ?? 0, JSON.stringify({ ...stats, recipients: ins.rowCount ?? 0 }), brandId]);
    for (let b = 0; b <= batches!.m; b++) {
      await enqueue(tx, 'campaign.batch', { campaignId, batch: b }, { brandId: c.brand_id, lane: 'bulk', dedupeKey: `${campaignId}:${b}` });
    }
    if (batches!.m < 0) await tx.query(`UPDATE campaigns SET status = 'sent', send_finished_at = now() WHERE brand_id = $2 AND id = $1`, [campaignId, brandId]);
  });
}

/**
 * Sends one snapshotted batch. `brandId` comes from the job row and constrains every read.
 * Campaign status is re-read before EVERY message (a primary-key lookup), so pause/cancel takes
 * effect after at most the one in-flight message. `signal` aborts when the job's lease is lost:
 * another worker may then own the batch, so we stop rather than race it (sendMessage's claim
 * would make a race safe, but not cheap).
 */
export async function sendCampaignBatch(ctx: Ctx, brandId: string, campaignId: string, batch: number, signal?: AbortSignal) {
  const c = await one(ctx.db.pool, `SELECT * FROM campaigns WHERE id = $1 AND brand_id = $2`, [campaignId, brandId]);
  if (!c) return;
  const recheckLater = () =>
    // No dedupe key: this job is still 'running', so an insert with the same key would be
    // silently skipped and the batch lost.
    enqueue(ctx.db.pool, 'campaign.batch', { campaignId, batch }, { brandId, lane: 'bulk', runAt: new Date(Date.now() + 60_000) });
  if (c.status === 'paused') { await recheckLater(); return; }
  if (c.status !== 'sending') return;
  const rows = await many(ctx.db.pool,
    `SELECT profile_id, holdout FROM campaign_recipients WHERE brand_id = $1 AND campaign_id = $2 AND batch = $3 AND status = 'pending'`,
    [brandId, campaignId, batch]);
  for (const r of rows) {
    if (signal?.aborted) return;
    const st = await one(ctx.db.pool, `SELECT status FROM campaigns WHERE id = $1 AND brand_id = $2`, [campaignId, brandId]);
    if (st?.status !== 'sending') {
      if (st?.status === 'paused') await recheckLater();
      return;
    }
    await sendCampaignMessage(ctx, c, r.profile_id, r.holdout);
    await ctx.db.query(`UPDATE campaign_recipients SET status = 'done' WHERE brand_id = $1 AND campaign_id = $2 AND profile_id = $3`, [brandId, campaignId, r.profile_id]);
  }
  const pending = await one(ctx.db.pool, `SELECT 1 FROM campaign_recipients WHERE brand_id = $1 AND campaign_id = $2 AND status = 'pending' LIMIT 1`, [brandId, campaignId]);
  if (!pending) await ctx.db.query(`UPDATE campaigns SET status = 'sent', send_finished_at = now() WHERE id = $1 AND brand_id = $2 AND status = 'sending'`, [campaignId, brandId]);
}

export function sendCampaignMessage(ctx: Ctx, c: any, profileId: string, holdout: boolean) {
  return sendMessage(ctx, {
    brandId: c.brand_id, profileId, kind: 'marketing', templateId: c.template_id, templateVersion: c.template_version, subject: c.subject, preheader: c.preheader,
    topicId: c.topic_id, fromName: c.from_name, fromEmail: c.from_email, smartSendingHours: c.smart_sending_hours, holdout,
    idempotencyKey: `camp:${c.id}:${profileId}`, source: { campaignId: c.id },
  });
}

/**
 * Scheduler side of deferred retries: enqueues one deduplicated bulk job per campaign that has
 * due deferred messages. Safe in every replica — the (kind, dedupe_key) index admits one live job.
 */
export async function enqueueDeferredRetries(ctx: Ctx, limit = 1000): Promise<number> {
  const due = await many(ctx.db.pool,
    `SELECT DISTINCT brand_id, campaign_id FROM messages
     WHERE status = 'deferred' AND deferred_until <= now() AND campaign_id IS NOT NULL LIMIT $1`, [limit]);
  let n = 0;
  for (const d of due) {
    if (await enqueue(ctx.db.pool, 'campaign.retry_deferred', { campaignId: d.campaign_id }, { brandId: d.brand_id, lane: 'bulk', dedupeKey: `retry-deferred:${d.campaign_id}` })) n++;
  }
  return n;
}

/**
 * Job side: retries one campaign's messages deferred by quiet hours or daily capacity. Each
 * message goes through sendMessage(), whose exclusive claim makes an overlapping run harmless.
 * Leftovers beyond `limit` are picked up by the next scheduler tick.
 */
export async function retryDeferred(ctx: Ctx, brandId: string, campaignId: string, limit = 500, signal?: AbortSignal): Promise<number> {
  const c = await one(ctx.db.pool, `SELECT * FROM campaigns WHERE id = $1 AND brand_id = $2`, [campaignId, brandId]);
  if (!c || !['sending', 'sent'].includes(c.status)) return 0;
  const rows = await many(ctx.db.pool,
    `SELECT m.profile_id, cr.holdout FROM messages m
     LEFT JOIN campaign_recipients cr ON cr.brand_id = m.brand_id AND cr.campaign_id = m.campaign_id AND cr.profile_id = m.profile_id
     WHERE m.brand_id = $1 AND m.campaign_id = $2 AND m.status = 'deferred' AND m.deferred_until <= now()
     ORDER BY m.deferred_until LIMIT $3`, [brandId, campaignId, limit]);
  let n = 0;
  for (const r of rows) {
    if (signal?.aborted) break;
    const st = await one(ctx.db.pool, `SELECT status FROM campaigns WHERE id = $1 AND brand_id = $2`, [campaignId, brandId]);
    if (!st || !['sending', 'sent'].includes(st.status)) break;
    await sendCampaignMessage(ctx, c, r.profile_id, r.holdout ?? false);
    n++;
  }
  return n;
}
