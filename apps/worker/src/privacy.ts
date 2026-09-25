/**
 * Erasure (GDPR Art. 17 / Shopify customers/redact). Deletes the profile and everything keyed to it.
 * The address is kept ONLY as a suppression entry (reason 'erasure'), so the person is never
 * re-imported and mailed again — the documented legal basis is honouring their objection.
 */
import { one } from '@relay/db';
import { suppress, audit } from '@relay/db';
import type { Ctx } from './context.js';

export async function erasePerson(ctx: Ctx, brandId: string, profileId: string, requestedBy: string) {
  await ctx.db.tx(async (tx) => {
    const p = await one(tx, `SELECT email FROM profiles WHERE brand_id = $1 AND id = $2`, [brandId, profileId]);
    if (!p) return;
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    if (p.email) await suppress(tx, brandId, p.email, 'erasure', { source: requestedBy });
    // Events have no FK (partitioned), so delete explicitly; the rest cascades from profiles.
    await tx.query(`DELETE FROM events WHERE brand_id = $1 AND profile_id = $2`, [brandId, profileId]);
    await tx.query(`DELETE FROM event_dedupe WHERE brand_id = $1 AND event_id NOT IN (SELECT id FROM events WHERE brand_id = $1)`, [brandId]);
    await tx.query(`DELETE FROM form_submissions WHERE brand_id = $1 AND profile_id = $2`, [brandId, profileId]);
    await tx.query(`DELETE FROM profiles WHERE brand_id = $1 AND (id = $2 OR merged_into = $2)`, [brandId, profileId]);
    await audit(tx, { brandId, actor: requestedBy, action: 'profile.erased', target: `profile:${profileId}` });
  });
}
