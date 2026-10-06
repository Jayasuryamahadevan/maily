import { emailHash } from '@relay/core';
import { one, type Queryable } from './client.js';
import { markDirty } from './profiles.js';

export type SuppressionReason = 'hard_bounce' | 'soft_bounce_limit' | 'complaint' | 'unsubscribe' | 'manual' | 'erasure' | 'invalid';

/**
 * Suppression reason for an address, including erasures (stored only as a hash, see
 * recordErasure) and the platform-wide invalid list. Null = sendable.
 */
export async function suppressionFor(q: Queryable, brandId: string, email: string | null): Promise<string | null> {
  return (await suppressionRecord(q, brandId, email))?.reason ?? null;
}

/** The suppression that applies to an address, with when it began. Erasure outranks any plain-text row. */
export async function suppressionRecord(q: Queryable, brandId: string, email: string | null): Promise<{ reason: string; created_at: Date } | null> {
  if (!email) return null;
  const hash = emailHash(email);
  const erased = await one(q, `SELECT created_at FROM erased_addresses WHERE brand_id = $1 AND email_hash = $2`, [brandId, hash]);
  if (erased) return { reason: 'erasure', created_at: erased.created_at };
  const r = await one(q, `SELECT reason, created_at FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, email]);
  if (r) return r;
  const g = await one(q, `SELECT reason, created_at FROM global_invalid_addresses WHERE email_hash = $1`, [hash]);
  return g ? { reason: `global_${g.reason}`, created_at: g.created_at } : null;
}

/**
 * Erasure: the address is remembered only as a hash, so the person is never re-collected or mailed
 * again, and every plain-text suppression row for it is removed. Worker role only (the API role
 * cannot write erased_addresses).
 */
export async function recordErasure(q: Queryable, brandId: string, email: string, source: string) {
  await q.query(`INSERT INTO erased_addresses (brand_id, email_hash, source) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [brandId, emailHash(email), source]);
  await q.query(`DELETE FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, email.toLowerCase()]);
}

export async function suppress(q: Queryable, brandId: string, email: string, reason: SuppressionReason, o: { source?: string; messageId?: string | null } = {}) {
  if (reason === 'erasure') {
    await recordErasure(q, brandId, email, o.source ?? 'erasure');
    return;
  }
  // A stronger reason (complaint) overwrites a weaker one; never downgrade.
  const strength: Record<string, number> = { manual: 1, unsubscribe: 2, soft_bounce_limit: 3, invalid: 3, hard_bounce: 4, complaint: 5, erasure: 6 };
  await q.query(
    `INSERT INTO suppressions (brand_id, email, reason, source, message_id) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (brand_id, email) DO UPDATE SET reason = EXCLUDED.reason, source = EXCLUDED.source, message_id = EXCLUDED.message_id, created_at = now()
     WHERE ($6::jsonb ->> suppressions.reason)::int < ($6::jsonb ->> EXCLUDED.reason)::int`,
    [brandId, email.toLowerCase(), reason, o.source ?? null, o.messageId ?? null, JSON.stringify(strength)]);
  if (reason === 'hard_bounce') {
    await q.query(`INSERT INTO global_invalid_addresses (email_hash, reason) VALUES ($1, 'hard_bounce') ON CONFLICT DO NOTHING`, [emailHash(email)]);
  }
}

/** Unsubscribe: consent → unsubscribed, suppression row, lifecycle event. Idempotent. Takes effect immediately. */
export async function unsubscribeProfile(q: Queryable, brandId: string, profileId: string, source: string, messageId?: string | null) {
  const p = await one(q, `UPDATE profiles SET email_consent = 'unsubscribed', consent_source = $3, consent_at = now()
                          WHERE brand_id = $1 AND id = $2 RETURNING email, (xmax <> 0) AS updated`, [brandId, profileId, source]);
  if (!p) return false;
  if (p.email) await suppress(q, brandId, p.email, 'unsubscribe', { source, messageId });
  // Stop any running flows for this profile at their next step (preflight also blocks sends).
  await markDirty(q, brandId, profileId);
  return true;
}
