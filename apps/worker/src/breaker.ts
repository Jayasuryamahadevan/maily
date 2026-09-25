/**
 * Per-brand circuit breaker ("stop the line"). Runs every few minutes over a rolling 7-day window.
 * Transitions are recorded in enforcement_actions WITH the numbers that caused them, and shown to
 * the customer. Automatic: warming → active, active → throttled; a throttle can recover only
 * after both healthy rolling metrics and a minimum cooldown. * → paused.
 * Leaving 'paused' always requires a human (POST /deliverability/resume), with a recorded reason.
 */
import { evaluateBreaker, WARMUP_DAYS } from '@relay/core';
import { one, many, audit, enqueue } from '@relay/db';
import type { Ctx } from './context.js';

export async function evaluateBrand(ctx: Ctx, brandId: string) {
  const b = await one(ctx.db.pool, `SELECT id, org_id, name, send_status, send_status_changed_at FROM brands WHERE id = $1`, [brandId]);
  if (!b || b.send_status === 'paused' || b.send_status === 'under_review') return;
  const w = await one(ctx.db.pool,
    `SELECT COALESCE(sum(sent),0)::int AS sent, COALESCE(sum(hard_bounces),0)::int AS hard, COALESCE(sum(complaints),0)::int AS complaints,
            COALESCE(sum(policy_blocks),0)::int AS blocks
     FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day >= current_date - 6`, [brandId]);
  const v = evaluateBreaker({ sent: w!.sent, hardBounces: w!.hard, complaints: w!.complaints, policyBlocks: w!.blocks });

  let to: string | null = null;
  if (v.state === 'pause') to = 'paused';
  else if (v.state === 'throttle' && b.send_status === 'active') to = 'throttled';
  else if (v.state === 'ok' && b.send_status === 'throttled' &&
           Date.now() - new Date(b.send_status_changed_at).getTime() >= ctx.cfg.throttleRecoveryCooldownHours * 3_600_000) to = 'active';
  else if (v.state === 'ok' && b.send_status === 'warming') {
    const d = await one(ctx.db.pool, `SELECT min(warmup_started_at) AS s FROM sending_domains WHERE brand_id = $1 AND status = 'verified'`, [brandId]);
    if (d?.s && Date.now() - new Date(d.s).getTime() > WARMUP_DAYS * 86_400_000) to = 'active';
  }
  if (!to || to === b.send_status) return;

  const reasons = to === 'active' ? ['metrics back within thresholds and throttle cooldown elapsed'] : v.reasons;
  await ctx.db.tx(async (tx) => {
    await tx.query(`UPDATE brands SET send_status = $2, send_status_reason = $3, send_status_changed_at = now() WHERE id = $1`, [brandId, to, reasons.join('; ')]);
    await tx.query(`INSERT INTO enforcement_actions (brand_id, from_status, to_status, actor, reasons, evidence) VALUES ($1,$2,$3,'system:breaker',$4,$5)`,
      [brandId, b.send_status, to, reasons, JSON.stringify({ window: '7d', ...w, rates: v.rates })]);
    await audit(tx, { orgId: b.org_id, brandId, actor: 'system:breaker', action: `brand.send_status.${to}`, detail: { reasons, rates: v.rates } });
    if (to === 'paused' || to === 'throttled') {
      // Warn humans immediately, with the evidence — no silent throttling.
      const owners = await many(tx, `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role IN ('owner','admin')`, [b.org_id]);
      for (const o of owners) {
        await enqueue(tx, 'platform.email', {
          to: o.email,
          subject: `[Relay] ${b.name}: sending ${to}`,
          text: `Relay ${to} sending for ${b.name}.\n\nWhy: ${reasons.join('; ')}\n7-day window: ${w!.sent} sent, ${w!.hard} hard bounces, ${w!.complaints} complaints.\n\n` +
                `See Deliverability in Relay for details and next steps.${to === 'paused' ? ' A human must review and resume sending.' : ` Throttling lifts only after metrics recover and the ${ctx.cfg.throttleRecoveryCooldownHours}h cooldown elapses.`}`,
        });
      }
    }
  });
  ctx.log.warn({ brandId, from: b.send_status, to, reasons }, 'brand send status changed');
}
