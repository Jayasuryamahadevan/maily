/**
 * The circuit breaker's evidence window, shared by the worker (which acts on it) and the API (which
 * shows it), so the Deliverability page always displays the verdict the breaker will reach.
 *
 * Normally: the rolling 7 UTC days of rollups. After a human resume within that period, only what
 * happened since the resume counts, measured from raw messages/feedback at the exact timestamp, so
 * the pre-resume evidence can't instantly re-pause the brand and nothing sent after it goes unjudged.
 */
import { evaluateBreaker, type BreakerVerdict } from '@relay/core';
import { one, type Queryable } from './client.js';

export interface BreakerWindow {
  stats: { sent: number; hardBounces: number; complaints: number; policyBlocks: number };
  since: Date | null;
  verdict: BreakerVerdict;
}

export async function breakerWindow(q: Queryable, brandId: string): Promise<BreakerWindow> {
  const resumed = await one(q,
    `SELECT max(created_at) AS at FROM enforcement_actions WHERE brand_id = $1 AND actor LIKE 'user:%' AND created_at >= now() - interval '7 days'`, [brandId]);
  const since: Date | null = resumed?.at ?? null;
  const w = since
    ? await one(q,
      `SELECT (SELECT count(*) FROM messages WHERE brand_id = $1 AND sent_at > $2)::int AS sent,
              count(*) FILTER (WHERE me.type IN ('bounce','reject') AND me.detail->>'class' = 'hard')::int AS hard,
              count(*) FILTER (WHERE me.type = 'complaint')::int AS complaints,
              count(*) FILTER (WHERE me.type IN ('bounce','reject') AND me.detail->>'class' IN ('policy','block'))::int AS blocks
       FROM message_events me WHERE me.brand_id = $1 AND me.at > $2 AND me.type IN ('bounce','reject','complaint')`, [brandId, since])
    : await one(q,
      `SELECT COALESCE(sum(sent),0)::int AS sent, COALESCE(sum(hard_bounces),0)::int AS hard, COALESCE(sum(complaints),0)::int AS complaints,
              COALESCE(sum(policy_blocks),0)::int AS blocks
       FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day >= current_date - 6`, [brandId]);
  const stats = { sent: w!.sent as number, hardBounces: w!.hard as number, complaints: w!.complaints as number, policyBlocks: w!.blocks as number };
  return { stats, since, verdict: evaluateBreaker(stats) };
}
