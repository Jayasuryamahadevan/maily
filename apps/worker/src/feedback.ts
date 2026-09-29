import { many, one, recordMessageEvent } from '@relay/db';
import { parseSesNotification } from '@relay/mail';
import type { Ctx } from './context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Applies SES delivery/bounce/complaint notifications stored by the API.
 *
 * SES webhooks are platform-level (no brand on the webhook row), so the tenant is derived from
 * the message the notification names: Relay's message UUID (tag/header) or the SES MessageId,
 * cross-checked against the recipient when SES reports one, and constrained to the webhook's
 * brand when it has one. Every write then uses that message's brand_id. The tag is
 * attacker-influenced input as far as the parser is concerned: a malformed id is ignored (it
 * would otherwise make Postgres throw and dead-letter the webhook forever), and notifications for
 * unknown messages still mark the webhook processed, with a note.
 */
export async function processSesFeedback(ctx: Ctx, webhookId: number) {
  const w = await one(ctx.db.pool, `SELECT * FROM inbound_webhooks WHERE id = $1`, [webhookId]);
  if (!w || w.status === 'processed') return;
  const events = parseSesNotification(w.payload);
  let unmatched = 0, invalid = 0;
  for (const e of events) {
    const relayId = e.relayMessageId && UUID.test(e.relayMessageId) ? e.relayMessageId : null;
    if (e.relayMessageId && !relayId) invalid++;
    const where = `AND ($2::uuid IS NULL OR brand_id = $2) AND ($3::citext IS NULL OR to_email IS NULL OR to_email = $3)`;
    const params = [w.brand_id ?? null, e.recipient ?? null];
    const msg = relayId
      ? await one(ctx.db.pool, `SELECT id, brand_id FROM messages WHERE id = $1 ${where}`, [relayId, ...params])
      : e.providerMessageId
        ? await one(ctx.db.pool, `SELECT id, brand_id FROM messages WHERE provider_message_id = $1 ${where} LIMIT 1`, [e.providerMessageId, ...params])
        : null;
    if (!msg) { unmatched++; continue; }
    await ctx.db.tx((tx) => recordMessageEvent(tx, {
      brandId: msg.brand_id, messageId: msg.id, type: e.type, at: e.at, externalId: e.externalId,
      bounce: e.bounce ? { enhanced: e.bounce.enhanced ?? null, smtp: e.bounce.smtp ?? null, diagnostic: e.bounce.diagnostic ?? null } : undefined,
      detail: e.complaint ? { feedbackType: e.complaint.feedbackType } : {},
    }));
  }
  // `error` doubles as a processing note here; the row is still 'processed' (not retried).
  const note = unmatched || invalid
    ? `${unmatched} of ${events.length} notification event(s) matched no message${invalid ? ` (${invalid} with a malformed relay_message_id)` : ''}`
    : null;
  await ctx.db.query(`UPDATE inbound_webhooks SET status = 'processed', processed_at = now(), error = $2 WHERE id = $1`, [webhookId, note]);
}

export async function pendingWebhooks(ctx: Ctx) {
  return many(ctx.db.pool, `SELECT id, provider FROM inbound_webhooks WHERE status = 'pending' AND received_at < now() - interval '2 minutes' ORDER BY id LIMIT 500`);
}
