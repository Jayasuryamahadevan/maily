/**
 * Profile identity resolution and consent.
 *
 * Identity rules (deterministic, logged, reversible):
 *   1. Match by external_id, then by email.
 *   2. If external_id matches profile A and email matches a different profile B, B is merged into A.
 *      The merge stores full snapshots of both so it can be reverted (a common complaint about
 *      incumbents is that wrong merges are permanent).
 */
import { invalid, type ConsentState } from '@relay/core';
import { one, many, type Queryable } from './client.js';

export interface ProfileInput {
  email?: string | null;
  externalId?: string | null;
  phone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  timezone?: string | null;
  country?: string | null;
  properties?: Record<string, unknown>;
  consent?: { state: Exclude<ConsentState, 'never_subscribed'> | 'never_subscribed'; source: string; ip?: string | null; confirmed?: boolean; at?: Date };
}

export interface ProfileRow {
  id: string; brand_id: string; email: string | null; phone: string | null; external_id: string | null;
  first_name: string | null; last_name: string | null; timezone: string | null; country: string | null;
  properties: Record<string, unknown>; email_consent: ConsentState; consent_source: string | null;
  consent_at: Date | null; consent_ip: string | null; consent_confirmed_at: Date | null;
  merged_into: string | null; created_at: Date; updated_at: Date;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const normalizeEmail = (e: string) => e.trim().toLowerCase();

export async function markDirty(q: Queryable, brandId: string, profileId: string) {
  await q.query(`INSERT INTO dirty_profiles (brand_id, profile_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [brandId, profileId]);
}

export async function getProfile(q: Queryable, brandId: string, id: string): Promise<ProfileRow | null> {
  // Follow merges so stale ids from old events/links still resolve.
  let row = await one<ProfileRow>(q, `SELECT * FROM profiles WHERE brand_id = $1 AND id = $2`, [brandId, id]);
  for (let i = 0; row?.merged_into && i < 5; i++) {
    row = await one<ProfileRow>(q, `SELECT * FROM profiles WHERE brand_id = $1 AND id = $2`, [brandId, row.merged_into]);
  }
  return row;
}

export async function findProfile(q: Queryable, brandId: string, ref: { id?: string; email?: string | null; externalId?: string | null }) {
  if (ref.id) return getProfile(q, brandId, ref.id);
  if (ref.externalId) {
    const r = await one<ProfileRow>(q, `SELECT * FROM profiles WHERE brand_id = $1 AND external_id = $2 AND merged_into IS NULL`, [brandId, ref.externalId]);
    if (r) return r;
  }
  if (ref.email) {
    return one<ProfileRow>(q, `SELECT * FROM profiles WHERE brand_id = $1 AND email = $2 AND merged_into IS NULL`, [brandId, normalizeEmail(ref.email)]);
  }
  return null;
}

export interface UpsertResult { profile: ProfileRow; created: boolean; mergedProfileId?: string; consentChanged: boolean }

export async function upsertProfile(q: Queryable, brandId: string, input: ProfileInput): Promise<UpsertResult> {
  const email = input.email ? normalizeEmail(input.email) : null;
  if (email && !EMAIL.test(email)) throw invalid(`Invalid email address: ${input.email}`);
  if (!email && !input.externalId) throw invalid('A profile needs an email or externalId');

  const byExt = input.externalId
    ? await one<ProfileRow>(q, `SELECT * FROM profiles WHERE brand_id = $1 AND external_id = $2 AND merged_into IS NULL FOR UPDATE`, [brandId, input.externalId])
    : null;
  const byEmail = email
    ? await one<ProfileRow>(q, `SELECT * FROM profiles WHERE brand_id = $1 AND email = $2 AND merged_into IS NULL FOR UPDATE`, [brandId, email])
    : null;

  let target = byExt ?? byEmail;
  let mergedProfileId: string | undefined;
  if (byExt && byEmail && byExt.id !== byEmail.id) {
    await mergeProfiles(q, brandId, byExt, byEmail, 'external_id and email matched different profiles');
    mergedProfileId = byEmail.id;
    target = byExt;
  }

  const props = input.properties ?? {};
  let created = false;
  if (!target) {
    target = (await one<ProfileRow>(q,
      `INSERT INTO profiles (brand_id, email, external_id, phone, first_name, last_name, timezone, country, properties)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (brand_id, email) WHERE email IS NOT NULL AND merged_into IS NULL DO UPDATE SET updated_at = now()
       RETURNING *`,
      [brandId, email, input.externalId ?? null, input.phone ?? null, input.firstName ?? null, input.lastName ?? null,
       input.timezone ?? null, input.country ?? null, JSON.stringify(props)]))!;
    created = true;
  } else {
    target = (await one<ProfileRow>(q,
      `UPDATE profiles SET
         email = COALESCE($3, email), external_id = COALESCE($4, external_id), phone = COALESCE($5, phone),
         first_name = COALESCE($6, first_name), last_name = COALESCE($7, last_name),
         timezone = COALESCE($8, timezone), country = COALESCE($9, country),
         properties = properties || $10::jsonb
       WHERE brand_id = $1 AND id = $2 RETURNING *`,
      [brandId, target.id, email, input.externalId ?? null, input.phone ?? null, input.firstName ?? null,
       input.lastName ?? null, input.timezone ?? null, input.country ?? null, JSON.stringify(props)]))!;
  }

  let consentChanged = false;
  if (input.consent && input.consent.state !== target.email_consent) {
    // Never silently re-subscribe a suppressed complainer: explicit consent sources only.
    if (input.consent.state === 'subscribed') {
      const sup = await one(q, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, target.email]);
      if (sup && (sup.reason === 'complaint' || sup.reason === 'erasure')) {
        throw invalid(`Cannot re-subscribe: address is suppressed (${sup.reason})`);
      }
      if (sup) await q.query(`DELETE FROM suppressions WHERE brand_id = $1 AND email = $2 AND reason = 'unsubscribe'`, [brandId, target.email]);
    }
    target = (await one<ProfileRow>(q,
      `UPDATE profiles SET email_consent = $3, consent_source = $4, consent_at = $5, consent_ip = $6,
         consent_confirmed_at = CASE WHEN $7 THEN now() ELSE consent_confirmed_at END
       WHERE brand_id = $1 AND id = $2 RETURNING *`,
      [brandId, target.id, input.consent.state, input.consent.source, input.consent.at ?? new Date(), input.consent.ip ?? null, !!input.consent.confirmed]))!;
    consentChanged = true;
  }

  await markDirty(q, brandId, target.id);
  return { profile: target, created, mergedProfileId, consentChanged };
}

/** Merges `loser` into `winner`, re-pointing all history. Reversible via revertMerge(). */
export async function mergeProfiles(q: Queryable, brandId: string, winner: ProfileRow, loser: ProfileRow, reason: string) {
  const merge = await one(q,
    `INSERT INTO profile_merges (brand_id, winner_id, loser_id, loser_snapshot, winner_snapshot, reason)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [brandId, winner.id, loser.id, JSON.stringify(loser), JSON.stringify(winner), reason]);
  // Free the unique email slot, then attach events/messages/memberships to the winner.
  await q.query(`UPDATE profiles SET merged_into = $3, email = NULL, external_id = NULL WHERE brand_id = $1 AND id = $2`, [brandId, loser.id, winner.id]);
  await q.query(
    `UPDATE profiles SET
       email = COALESCE(email, $3), phone = COALESCE(phone, $4), first_name = COALESCE(first_name, $5),
       last_name = COALESCE(last_name, $6), properties = $7::jsonb || properties
     WHERE brand_id = $1 AND id = $2`,
    [brandId, winner.id, loser.email, loser.phone, loser.first_name, loser.last_name, JSON.stringify(loser.properties)]);
  const ev = await q.query(`UPDATE events SET profile_id = $3 WHERE brand_id = $1 AND profile_id = $2 RETURNING id`, [brandId, loser.id, winner.id]);
  const ord = await q.query(`UPDATE orders SET profile_id = $3 WHERE brand_id = $1 AND profile_id = $2 RETURNING external_id`, [brandId, loser.id, winner.id]);
  await q.query(`UPDATE profile_merges SET moved_event_ids = $2, moved_order_ids = $3 WHERE id = $1`,
    [merge!.id, ev.rows.map((r) => r.id), ord.rows.map((r) => r.external_id)]);
  await q.query(`INSERT INTO list_members (brand_id, list_id, profile_id, added_at, source)
                 SELECT brand_id, list_id, $3, added_at, source FROM list_members WHERE brand_id = $1 AND profile_id = $2
                 ON CONFLICT DO NOTHING`, [brandId, loser.id, winner.id]);
  // Stricter consent wins: an unsubscribe on either side is kept.
  if (loser.email_consent === 'unsubscribed') {
    await q.query(`UPDATE profiles SET email_consent = 'unsubscribed' WHERE brand_id = $1 AND id = $2`, [brandId, winner.id]);
  }
  await markDirty(q, brandId, winner.id);
  return merge!.id as string;
}

/** Restores the loser profile and moves its events back. Events that arrived after the merge stay with the winner. */
export async function revertMerge(q: Queryable, brandId: string, mergeId: string) {
  const m = await one(q, `SELECT * FROM profile_merges WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [brandId, mergeId]);
  if (!m) throw invalid('Merge not found');
  if (m.reverted_at) throw invalid('Merge already reverted');
  const loser = m.loser_snapshot as ProfileRow;
  const winner = m.winner_snapshot as ProfileRow;
  await q.query(`UPDATE profiles SET email = $3, phone = $4, first_name = $5, last_name = $6, properties = $7 WHERE brand_id = $1 AND id = $2`,
    [brandId, m.winner_id, winner.email, winner.phone, winner.first_name, winner.last_name, JSON.stringify(winner.properties)]);
  await q.query(`UPDATE profiles SET merged_into = NULL, email = $3, external_id = $4 WHERE brand_id = $1 AND id = $2`,
    [brandId, m.loser_id, loser.email, loser.external_id]);
  await q.query(`UPDATE events SET profile_id = $2 WHERE brand_id = $1 AND id = ANY($3::uuid[])`, [brandId, m.loser_id, m.moved_event_ids]);
  await q.query(`UPDATE orders SET profile_id = $2 WHERE brand_id = $1 AND external_id = ANY($3::text[])`, [brandId, m.loser_id, m.moved_order_ids]);
  await q.query(`UPDATE profile_merges SET reverted_at = now() WHERE id = $1`, [mergeId]);
  await markDirty(q, brandId, m.winner_id);
  await markDirty(q, brandId, m.loser_id);
}

export async function listProfiles(q: Queryable, brandId: string, o: { q?: string; limit: number; cursor?: string | null }) {
  const params: unknown[] = [brandId, o.limit + 1];
  let where = `brand_id = $1 AND merged_into IS NULL`;
  if (o.q) {
    params.push(`%${o.q.toLowerCase()}%`, o.q);
    const like = params.length - 1, exact = params.length;
    where += ` AND (email::text ILIKE $${like} OR lower(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) LIKE $${like} OR external_id = $${exact})`;
  }
  if (o.cursor) {
    const [t, id] = Buffer.from(o.cursor, 'base64url').toString().split('|');
    params.push(t, id);
    where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  const rows = await many<ProfileRow>(q, `SELECT * FROM profiles WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $2`, params);
  const more = rows.length > o.limit;
  const data = rows.slice(0, o.limit);
  const last = data[data.length - 1];
  return { data, nextCursor: more && last ? Buffer.from(`${last.created_at.toISOString()}|${last.id}`).toString('base64url') : null };
}
