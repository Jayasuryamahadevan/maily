/**
 * Records delivery feedback and engagement for a message, idempotently, and applies its
 * consequences: status changes, suppression, profile timeline events, daily deliverability rollups.
 */
import { classifyBounce, mailboxProvider, METRICS, SOFT_BOUNCE_SUPPRESS_AFTER } from '@relay/core';
import { one, type Queryable } from './client.js';
import { ingestEvent } from './events.js';
import { suppress, unsubscribeProfile } from './suppression.js';

export type MessageEventType = 'delivered' | 'bounce' | 'complaint' | 'open' | 'click' | 'unsubscribe' | 'reject';

export interface MessageEventInput {
  brandId: string;
  messageId: string;
  type: MessageEventType;
  at?: Date;
  machine?: boolean;
  machineReasons?: string[];
  detail?: Record<string, unknown>;
  /** Provider event id; makes redelivered webhooks no-ops. */
  externalId?: string | null;
  bounce?: { enhanced?: string | null; smtp?: number | null; diagnostic?: string | null };
}

type DailyField = 'sent' | 'delivered' | 'hard_bounces' | 'soft_bounces' | 'policy_blocks' | 'complaints' | 'unsubscribes'
  | 'human_opens' | 'machine_opens' | 'human_clicks' | 'bot_clicks';

export async function bumpDaily(q: Queryable, brandId: string, email: string | null, field: DailyField, at = new Date(), n = 1) {
  const day = at.toISOString().slice(0, 10);
  const providers = ['all', email ? mailboxProvider(email) : 'other'];
  for (const provider of providers) {
    await q.query(
      `INSERT INTO deliverability_daily (brand_id, day, provider, ${field}) VALUES ($1, $2, $3, $4)
       ON CONFLICT (brand_id, day, provider) DO UPDATE SET ${field} = deliverability_daily.${field} + EXCLUDED.${field}`,
      [brandId, day, provider, n]);
  }
}

export async function recordMessageEvent(q: Queryable, e: MessageEventInput): Promise<{ recorded: boolean; bounceClass?: string }> {
  const msg = await one(q, `SELECT id, brand_id, profile_id, to_email, campaign_id, flow_id, status, sent_at FROM messages WHERE brand_id = $1 AND id = $2`,
    [e.brandId, e.messageId]);
  if (!msg) return { recorded: false };
  const at = e.at ?? new Date();

  let detail = e.detail ?? {};
  let bounceClass: string | undefined;
  if (e.type === 'bounce' || e.type === 'reject') {
    const v = classifyBounce(e.bounce?.enhanced, e.bounce?.smtp, e.bounce?.diagnostic ?? '');
    bounceClass = v.class;
    detail = { ...detail, ...e.bounce, class: v.class, suppress: v.suppress, reason: v.reason };
  }

  const ins = await q.query(
    `INSERT INTO message_events (brand_id, message_id, type, machine, machine_reasons, detail, external_id, at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO NOTHING RETURNING id`,
    [e.brandId, e.messageId, e.type, !!e.machine, e.machineReasons ?? null, JSON.stringify(detail), e.externalId ?? null, at]);
  if (ins.rowCount === 0) return { recorded: false };

  const email: string | null = msg.to_email;
  const lifecycle = (metric: string, extra: Record<string, unknown> = {}, isMachine = false) =>
    ingestEvent(q, e.brandId, {
      profile: { id: msg.profile_id }, metric, occurredAt: at, source: 'relay', isMachine, messageId: msg.id,
      properties: { message_id: msg.id, campaign_id: msg.campaign_id, flow_id: msg.flow_id, ...extra },
      // Machine engagement is recorded for transparency but never triggers flows.
      process: !isMachine,
    });

  switch (e.type) {
    case 'delivered':
      await q.query(`UPDATE messages SET status = 'delivered' WHERE brand_id = $1 AND id = $2 AND status IN ('sent')`, [e.brandId, msg.id]);
      await bumpDaily(q, e.brandId, email, 'delivered', at);
      break;
    case 'bounce':
    case 'reject': {
      await q.query(`UPDATE messages SET status = 'bounced' WHERE brand_id = $1 AND id = $2`, [e.brandId, msg.id]);
      const d = detail as { class: string; suppress: boolean };
      if (d.class === 'hard') {
        await bumpDaily(q, e.brandId, email, 'hard_bounces', at);
        if (email) await suppress(q, e.brandId, email, 'hard_bounce', { source: 'feedback', messageId: msg.id });
      } else if (d.class === 'policy' || d.class === 'block') {
        await bumpDaily(q, e.brandId, email, 'policy_blocks', at);
      } else {
        await bumpDaily(q, e.brandId, email, 'soft_bounces', at);
        if (email) await maybeSuppressSoft(q, e.brandId, email, msg.id);
      }
      await lifecycle(METRICS.bouncedEmail, { bounce_class: d.class }, true);
      break;
    }
    case 'complaint':
      await q.query(`UPDATE messages SET status = 'complained' WHERE brand_id = $1 AND id = $2`, [e.brandId, msg.id]);
      await bumpDaily(q, e.brandId, email, 'complaints', at);
      if (email) await suppress(q, e.brandId, email, 'complaint', { source: 'feedback', messageId: msg.id });
      await unsubscribeProfile(q, e.brandId, msg.profile_id, 'complaint', msg.id);
      await lifecycle(METRICS.markedSpam, {}, true);
      break;
    case 'open':
      await bumpDaily(q, e.brandId, email, e.machine ? 'machine_opens' : 'human_opens', at);
      await lifecycle(METRICS.openedEmail, { machine_reasons: e.machineReasons ?? [] }, !!e.machine);
      break;
    case 'click':
      await bumpDaily(q, e.brandId, email, e.machine ? 'bot_clicks' : 'human_clicks', at);
      await lifecycle(METRICS.clickedEmail, { url: detail.url, link_index: detail.index, machine_reasons: e.machineReasons ?? [] }, !!e.machine);
      break;
    case 'unsubscribe':
      await bumpDaily(q, e.brandId, email, 'unsubscribes', at);
      await unsubscribeProfile(q, e.brandId, msg.profile_id, `message:${msg.id}`, msg.id);
      await lifecycle(METRICS.unsubscribed, { method: detail.method ?? 'link' }, true);
      break;
  }
  return { recorded: true, bounceClass };
}

/** After N consecutive soft bounces with no delivery in between, stop mailing the address. */
async function maybeSuppressSoft(q: Queryable, brandId: string, email: string, messageId: string) {
  const r = await one(q,
    `WITH recent AS (
       SELECT me.type, (me.detail ->> 'class') AS cls FROM message_events me
       JOIN messages m ON m.id = me.message_id
       WHERE m.brand_id = $1 AND m.to_email = $2 AND me.type IN ('delivered', 'bounce')
       ORDER BY me.at DESC LIMIT $3)
     SELECT count(*) FILTER (WHERE type = 'bounce' AND cls = 'soft')::int AS soft, count(*)::int AS total FROM recent`,
    [brandId, email, SOFT_BOUNCE_SUPPRESS_AFTER]);
  if (r && r.total >= SOFT_BOUNCE_SUPPRESS_AFTER && r.soft === r.total) {
    await suppress(q, brandId, email, 'soft_bounce_limit', { source: 'feedback', messageId });
  }
}
