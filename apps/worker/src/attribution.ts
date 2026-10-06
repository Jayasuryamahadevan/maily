import { attribute, DEFAULT_ATTRIBUTION, type AttributionModel, type Touch } from '@relay/core';
import { one, many } from '@relay/db';
import type { Ctx } from './context.js';

/** (Re)computes the attribution ledger row for one order. Idempotent; reruns on refunds/updates. */
export async function attributeOrder(ctx: Ctx, brandId: string, orderExternalId: string) {
  const o = await one(ctx.db.pool, `SELECT * FROM orders WHERE brand_id = $1 AND external_id = $2`, [brandId, orderExternalId]);
  if (!o || !o.profile_id) return;
  const brand = await one(ctx.db.pool, `SELECT settings FROM brands WHERE id = $1`, [brandId]);
  const model: AttributionModel = brand?.settings?.attribution ?? DEFAULT_ATTRIBUTION;
  const touches = await many(ctx.db.pool,
    `SELECT me.message_id, me.type, me.at, me.machine FROM message_events me JOIN messages m ON m.id = me.message_id
     WHERE m.brand_id = $1 AND m.profile_id = $2 AND m.idempotency_key NOT LIKE 'test:%' AND me.type IN ('click','open') AND me.at <= $3 AND me.at >= $3 - make_interval(hours => $4)`,
    [brandId, o.profile_id, o.placed_at, model.windowHours]);
  const r = attribute(new Date(o.placed_at), touches.map<Touch>((t) => ({ messageId: t.message_id, kind: t.type, at: new Date(t.at), machine: t.machine })), model);
  if (!r.messageId) {
    await ctx.db.query(`DELETE FROM attributions WHERE brand_id = $1 AND order_external_id = $2`, [brandId, orderExternalId]);
    return;
  }
  const msg = await one(ctx.db.pool, `SELECT campaign_id, flow_id FROM messages WHERE brand_id = $1 AND id = $2`, [brandId, r.messageId]);
  const amount = Math.max(0, Number(o.total) - Number(o.refunded));
  await ctx.db.query(
    `INSERT INTO attributions (brand_id, order_external_id, message_id, campaign_id, flow_id, model, amount, currency, reason, touch_at, order_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (brand_id, order_external_id) DO UPDATE SET message_id = EXCLUDED.message_id, campaign_id = EXCLUDED.campaign_id,
       flow_id = EXCLUDED.flow_id, model = EXCLUDED.model, amount = EXCLUDED.amount, reason = EXCLUDED.reason,
       touch_at = EXCLUDED.touch_at, computed_at = now()`,
    [brandId, orderExternalId, r.messageId, msg?.campaign_id ?? null, msg?.flow_id ?? null, JSON.stringify(model), amount, o.currency, r.reason, r.touch?.at ?? null, o.placed_at]);
}
