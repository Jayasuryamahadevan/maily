import { many, one, recordMessageEvent } from '@relay/db';
import { parseSesNotification } from '@relay/mail';
import type { Ctx } from './context.js';

/** Applies SES delivery/bounce/complaint notifications stored by the API. */
export async function processSesFeedback(ctx: Ctx, webhookId: number) {
  const w = await one(ctx.db.pool, `SELECT * FROM inbound_webhooks WHERE id = $1`, [webhookId]);
  if (!w || w.status === 'processed') return;
  const events = parseSesNotification(w.payload);
  for (const e of events) {
    const msg = e.relayMessageId
      ? await one(ctx.db.pool, `SELECT id, brand_id FROM messages WHERE id = $1`, [e.relayMessageId])
      : await one(ctx.db.pool, `SELECT id, brand_id FROM messages WHERE provider_message_id = $1`, [e.providerMessageId]);
    if (!msg) continue;
    await ctx.db.tx((tx) => recordMessageEvent(tx, {
      brandId: msg.brand_id, messageId: msg.id, type: e.type, at: e.at, externalId: e.externalId,
      bounce: e.bounce ? { enhanced: e.bounce.enhanced ?? null, smtp: e.bounce.smtp ?? null, diagnostic: e.bounce.diagnostic ?? null } : undefined,
      detail: e.complaint ? { feedbackType: e.complaint.feedbackType } : {},
    }));
  }
  await ctx.db.query(`UPDATE inbound_webhooks SET status = 'processed', processed_at = now() WHERE id = $1`, [webhookId]);
}

export async function pendingWebhooks(ctx: Ctx) {
  return many(ctx.db.pool, `SELECT id, provider FROM inbound_webhooks WHERE status = 'pending' AND received_at < now() - interval '2 minutes' ORDER BY id LIMIT 500`);
}
