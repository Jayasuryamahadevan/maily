import { emailHash } from '@relay/core';
import { one, type Queryable } from './client.js';
import { markDirty } from './profiles.js';

export type SuppressionReason = 'hard_bounce' | 'soft_bounce_limit' | 'complaint' | 'unsubscribe' | 'manual' | 'erasure' | 'invalid';

/** Suppression reason for an address, including the platform-wide invalid list. Null = sendable. */
export async function suppressionFor(q: Queryable, brandId: string, email: string | null): Promise<string | null> {
  if (!email) return null;
  const r = await one(q, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, email]);
  if (r) return r.reason;
  const g = await one(q, `SELECT reason FROM global_invalid_addresses WHERE email_hash = $1`, [emailHash(email)]);
  return g ? `global_${g.reason}` : null;
}

export async function suppress(q: Queryable, brandId: string, email: string, reason: SuppressionReason, o: { source?: string; messageId?: string | null } = {}) {
  // A stronger reason (complaint/erasure) overwrites a weaker one; never downgrade.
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
