/**
 * Event ingestion. Idempotent by (brand, idempotencyKey). The follow-up processing job
 * (flow triggers, flow exits, wait_for_event resumption) is enqueued in the same transaction.
 */
import { invalid } from '@relay/core';
import { one, type Queryable } from './client.js';
import { enqueue } from './queue.js';
import { findProfile, upsertProfile, markDirty, type ProfileInput } from './profiles.js';

export interface EventInput {
  profile: { id?: string; email?: string | null; externalId?: string | null } & Partial<ProfileInput>;
  metric: string;
  properties?: Record<string, unknown>;
  value?: number | null;
  occurredAt?: Date;
  idempotencyKey?: string | null;
  source?: string;
  isMachine?: boolean;
  messageId?: string | null;
  /** Skip flow/segment processing (used for Relay's own lifecycle events that shouldn't trigger flows). */
  process?: boolean;
}

export interface IngestResult { eventId: string; profileId: string; duplicate: boolean }

const MAX_PROPS_BYTES = 64 * 1024;
// Future timestamps beyond clock skew are rejected; very old ones are allowed (backfills).
const MAX_FUTURE_MS = 10 * 60_000;

export async function ingestEvent(q: Queryable, brandId: string, e: EventInput): Promise<IngestResult> {
  const metric = e.metric?.trim();
  if (!metric || metric.length > 128) throw invalid('metric is required (≤128 chars)');
  const props = e.properties ?? {};
  if (JSON.stringify(props).length > MAX_PROPS_BYTES) throw invalid('event properties exceed 64KB');
  const occurredAt = e.occurredAt ?? new Date();
  if (Number.isNaN(occurredAt.getTime())) throw invalid('occurredAt is not a valid date');
  if (occurredAt.getTime() > Date.now() + MAX_FUTURE_MS) throw invalid('occurredAt is in the future');

  if (e.idempotencyKey) {
    const prior = await one(q, `SELECT event_id FROM event_dedupe WHERE brand_id = $1 AND key = $2`, [brandId, e.idempotencyKey]);
    if (prior) {
      const ev = await one(q, `SELECT profile_id FROM events WHERE brand_id = $1 AND id = $2`, [brandId, prior.event_id]);
      return { eventId: prior.event_id, profileId: ev?.profile_id, duplicate: true };
    }
  }

  let profile = await findProfile(q, brandId, e.profile);
  if (!profile) {
    if (e.profile.id) throw invalid('Profile not found');
    const { id: _ignored, ...rest } = e.profile;
    profile = (await upsertProfile(q, brandId, rest)).profile;
  }

  const ev = await one(q,
    `INSERT INTO events (brand_id, profile_id, metric, occurred_at, properties, value, source, is_machine, message_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [brandId, profile.id, metric, occurredAt, JSON.stringify(props), e.value ?? null, e.source ?? 'api', !!e.isMachine, e.messageId ?? null]);

  if (e.idempotencyKey) {
    const ins = await q.query(`INSERT INTO event_dedupe (brand_id, key, event_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [brandId, e.idempotencyKey, ev!.id]);
    if (ins.rowCount === 0) {
      // Lost a race with a concurrent identical event: undo ours (same transaction) and report duplicate.
      throw Object.assign(new Error('duplicate event (race)'), { code: 'DUPLICATE_EVENT_RACE' });
    }
  }

  await markDirty(q, brandId, profile.id);
  if (e.process !== false) {
    await enqueue(q, 'event.process', { eventId: ev!.id, profileId: profile.id, metric, occurredAt: occurredAt.toISOString() },
      { brandId, lane: 'realtime' });
  }
  return { eventId: ev!.id, profileId: profile.id, duplicate: false };
}
