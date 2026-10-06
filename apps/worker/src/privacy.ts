/**
 * Erasure (GDPR Art. 17 / Shopify customers/redact). Deletes the profile, every profile merged into
 * it, and everything keyed to them. Each address the person used is kept ONLY as a hash
 * (erased_addresses), so they are never re-collected and mailed again — the documented legal basis
 * is honouring their objection. Re-running an erasure is a no-op.
 *
 * Covered: profiles (+ merged-away profiles, merge snapshots, consent and topic-preference history,
 * list/segment memberships, flow runs and traces, messages and their engagement — by cascade),
 * events and their dedupe keys, form submissions (also unlinked ones for the same address), flow
 * entry rejections, plain-text suppression rows, `email:` audit targets, and export files that may
 * contain the person. Kept: orders/attributions (commerce records, unlinked from the person by
 * `ON DELETE SET NULL`) and the pseudonymous billing meter. Raw webhook payloads expire on the
 * retention schedule (docs/OPERATIONS.md "Data retention").
 */
import { emailHash } from '@relay/core';
import { one, many, recordErasure, audit } from '@relay/db';
import type { Ctx } from './context.js';
import { deleteExpiredExportFiles } from './exports.js';

/** Export kinds that can contain any profile's data (person exports name one subject explicitly). */
const BRAND_WIDE_EXPORTS = ['profiles', 'messages', 'events', 'full'];

export async function erasePerson(ctx: Ctx, brandId: string, profileId: string, requestedBy: string) {
  const erased = await ctx.db.tx(async (tx) => {
    const p = await one(tx, `SELECT id FROM profiles WHERE brand_id = $1 AND id = $2`, [brandId, profileId]);
    if (!p) return false;
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    // The person's history lives on this profile and on every profile merged (transitively) into it.
    const ids: string[] = (await many(tx,
      `WITH RECURSIVE m(id) AS (
         SELECT $2::uuid
         UNION SELECT p.id FROM profiles p JOIN m ON p.merged_into = m.id WHERE p.brand_id = $1
       ) SELECT id FROM m`, [brandId, profileId])).map((r) => r.id);
    // Every address they used: current ones, ones freed by merges (kept in merge snapshots), and
    // ones mail was actually sent to.
    const emails: string[] = (await many(tx,
      `SELECT DISTINCT lower(e) AS email FROM (
         SELECT email::text AS e FROM profiles WHERE brand_id = $1 AND id = ANY($2::uuid[])
         -- A reverted merge joined two different people: its loser is not this person.
         UNION ALL SELECT loser_snapshot ->> 'email' FROM profile_merges WHERE brand_id = $1 AND loser_id = ANY($2::uuid[]) AND reverted_at IS NULL
         UNION ALL SELECT winner_snapshot ->> 'email' FROM profile_merges WHERE brand_id = $1 AND winner_id = ANY($2::uuid[])
         UNION ALL SELECT to_email::text FROM messages WHERE brand_id = $1 AND profile_id = ANY($2::uuid[])
       ) x WHERE e IS NOT NULL AND e <> ''`, [brandId, ids])).map((r) => r.email);
    const externalIds: string[] = (await many(tx,
      `SELECT DISTINCT e AS external_id FROM (
         SELECT external_id AS e FROM profiles WHERE brand_id = $1 AND id = ANY($2::uuid[])
         UNION ALL SELECT loser_snapshot ->> 'external_id' FROM profile_merges WHERE brand_id = $1 AND loser_id = ANY($2::uuid[]) AND reverted_at IS NULL
         UNION ALL SELECT winner_snapshot ->> 'external_id' FROM profile_merges WHERE brand_id = $1 AND winner_id = ANY($2::uuid[])
       ) x WHERE e IS NOT NULL AND e <> ''`, [brandId, ids])).map((r) => r.external_id);

    for (const email of emails) {
      await recordErasure(tx, brandId, email, requestedBy);
      // The audit trail keeps its shape, but no longer names the address.
      await tx.query(`UPDATE audit_log SET target = $3 WHERE brand_id = $1 AND target = $2`,
        [brandId, `email:${email}`, `email_sha256:${emailHash(email)}`]);
    }
    // Events have no FK (partitioned), so delete explicitly, with exactly their dedupe keys.
    const ev = await many(tx, `DELETE FROM events WHERE brand_id = $1 AND profile_id = ANY($2::uuid[]) RETURNING id`, [brandId, ids]);
    if (ev.length) await tx.query(`DELETE FROM event_dedupe WHERE brand_id = $1 AND event_id = ANY($2::uuid[])`, [brandId, ev.map((r) => r.id)]);
    await tx.query(`DELETE FROM form_submissions WHERE brand_id = $1 AND (profile_id = ANY($2::uuid[]) OR email = ANY($3::citext[]))`, [brandId, ids, emails]);
    await tx.query(`DELETE FROM flow_entry_rejections WHERE brand_id = $1 AND profile_id = ANY($2::uuid[])`, [brandId, ids]);
    await tx.query(`DELETE FROM dirty_profiles WHERE brand_id = $1 AND profile_id = ANY($2::uuid[])`, [brandId, ids]);
    // One statement, so merged_into references between the deleted rows are satisfied.
    await tx.query(`DELETE FROM profiles WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [brandId, ids]);
    // Brand-wide exports and this person's Shopify data exports may contain the person: they stop
    // being downloadable at once, and files are deleted after commit. An export still being built
    // checks the same durable marker when it finishes and removes its own file.
    await tx.query(
      `UPDATE exports SET expired_at = now(), expired_reason = 'erasure'
       WHERE brand_id = $1 AND expired_at IS NULL AND (
         kind = ANY($2::text[]) OR (kind = 'person' AND (
           lower(btrim(params ->> 'email')) = ANY($3::text[]) OR params ->> 'externalId' = ANY($4::text[])
         ))
       )`, [brandId, BRAND_WIDE_EXPORTS, emails, externalIds]);
    await audit(tx, { brandId, actor: requestedBy, action: 'profile.erased', target: `profile:${profileId}`, detail: { profiles: ids.length, addresses: emails.length, events: ev.length } });
    return true;
  });
  if (erased) await deleteExpiredExportFiles(ctx, brandId);
}
