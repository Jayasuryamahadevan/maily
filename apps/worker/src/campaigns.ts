/**
 * Campaign sending: snapshot the audience once (so membership churn mid-send can't double-send
 * or skip), then send in batches on the bulk lane. Pausing takes effect between messages.
 */
import { one, many, enqueue } from '@relay/db';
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

export async function prepareCampaign(ctx: Ctx, campaignId: string) {
  await ctx.db.tx(async (tx) => {
    const c = await one(tx, `SELECT * FROM campaigns WHERE id = $1 FOR UPDATE`, [campaignId]);
    if (!c || c.status !== 'scheduled') return;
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
    const batches = await one(tx, `SELECT COALESCE(max(batch), -1)::int AS m FROM campaign_recipients WHERE campaign_id = $1`, [campaignId]);
    await tx.query(`UPDATE campaigns SET status = 'sending', send_started_at = now(), recipient_count = $2, audience_stats = $3 WHERE id = $1`,
      [campaignId, ins.rowCount ?? 0, JSON.stringify({ ...stats, recipients: ins.rowCount ?? 0 })]);
    for (let b = 0; b <= batches!.m; b++) {
      await enqueue(tx, 'campaign.batch', { campaignId, batch: b }, { brandId: c.brand_id, lane: 'bulk', dedupeKey: `${campaignId}:${b}` });
    }
    if (batches!.m < 0) await tx.query(`UPDATE campaigns SET status = 'sent', send_finished_at = now() WHERE id = $1`, [campaignId]);
  });
}

export async function sendCampaignBatch(ctx: Ctx, campaignId: string, batch: number) {
  const c = await one(ctx.db.pool, `SELECT * FROM campaigns WHERE id = $1`, [campaignId]);
  if (!c) return;
  if (c.status === 'paused') {
    // Re-check later rather than dropping the batch.
    await enqueue(ctx.db.pool, 'campaign.batch', { campaignId, batch }, { brandId: c.brand_id, lane: 'bulk', runAt: new Date(Date.now() + 60_000), dedupeKey: `${campaignId}:${batch}` });
    return;
  }
  if (c.status !== 'sending') return;
  const rows = await many(ctx.db.pool,
    `SELECT profile_id, holdout FROM campaign_recipients WHERE campaign_id = $1 AND batch = $2 AND status = 'pending'`, [campaignId, batch]);
  for (const [i, r] of rows.entries()) {
    if (i > 0 && i % 50 === 0) {
      const s = await one(ctx.db.pool, `SELECT status FROM campaigns WHERE id = $1`, [campaignId]);
      if (s?.status !== 'sending') {
        if (s?.status === 'paused') await enqueue(ctx.db.pool, 'campaign.batch', { campaignId, batch }, { brandId: c.brand_id, lane: 'bulk', runAt: new Date(Date.now() + 60_000) });
        return;
      }
    }
    await sendCampaignMessage(ctx, c, r.profile_id, r.holdout);
    await ctx.db.query(`UPDATE campaign_recipients SET status = 'done' WHERE campaign_id = $1 AND profile_id = $2`, [campaignId, r.profile_id]);
  }
  const pending = await one(ctx.db.pool, `SELECT 1 FROM campaign_recipients WHERE campaign_id = $1 AND status = 'pending' LIMIT 1`, [campaignId]);
  if (!pending) await ctx.db.query(`UPDATE campaigns SET status = 'sent', send_finished_at = now() WHERE id = $1 AND status = 'sending'`, [campaignId]);
}

export function sendCampaignMessage(ctx: Ctx, c: any, profileId: string, holdout: boolean) {
  return sendMessage(ctx, {
    brandId: c.brand_id, profileId, kind: 'marketing', templateId: c.template_id, subject: c.subject, preheader: c.preheader,
    fromName: c.from_name, fromEmail: c.from_email, smartSendingHours: c.smart_sending_hours, holdout,
    idempotencyKey: `camp:${c.id}:${profileId}`, source: { campaignId: c.id },
  });
}

/** Retries campaign messages deferred by quiet hours or daily capacity. */
export async function retryDeferred(ctx: Ctx, limit = 500) {
  const rows = await many(ctx.db.pool,
    `SELECT m.profile_id, m.campaign_id FROM messages m
     WHERE m.status = 'deferred' AND m.deferred_until <= now() AND m.campaign_id IS NOT NULL
     ORDER BY m.deferred_until LIMIT $1`, [limit]);
  for (const r of rows) {
    const c = await one(ctx.db.pool, `SELECT * FROM campaigns WHERE id = $1`, [r.campaign_id]);
    if (!c || !['sending', 'sent'].includes(c.status)) continue;
    const rec = await one(ctx.db.pool, `SELECT holdout FROM campaign_recipients WHERE campaign_id = $1 AND profile_id = $2`, [c.id, r.profile_id]);
    await sendCampaignMessage(ctx, c, r.profile_id, rec?.holdout ?? false);
  }
  return rows.length;
}
