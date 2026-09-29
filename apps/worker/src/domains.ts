import { one } from '@relay/db';
import { checkDomainAuth } from '@relay/mail';
import type { Ctx } from './context.js';

/** Verifies (or re-verifies) a sending domain's DNS. A domain that breaks later stops sending until fixed. */
export async function verifyDomain(ctx: Ctx, brandId: string, domainId: string) {
  const d = await one(ctx.db.pool, `SELECT * FROM sending_domains WHERE id = $1 AND brand_id = $2`, [domainId, brandId]);
  if (!d) return null;
  const r = await checkDomainAuth({
    domain: d.domain, dkimSelector: d.dkim_selector, dkimPublicKeyDns: d.dkim_public_key,
    returnPathDomain: d.return_path_domain, spfInclude: ctx.cfg.mail.MAIL_PROVIDER === 'ses' ? 'amazonses.com' : undefined,
  });
  const status = r.verified ? 'verified' : d.status === 'verified' ? 'failed' : 'pending';
  await ctx.db.query(
    `UPDATE sending_domains SET status = $2, last_check = $3, last_checked_at = now(),
       verified_at = CASE WHEN $2 = 'verified' AND verified_at IS NULL THEN now() ELSE verified_at END,
       warmup_started_at = CASE WHEN $2 = 'verified' AND warmup_started_at IS NULL THEN now() ELSE warmup_started_at END
     WHERE id = $1 AND brand_id = $4`, [domainId, status, JSON.stringify({ ...r, dmarcPresent: r.dmarcPresent }), brandId]);
  return { status, ...r };
}
