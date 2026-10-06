/**
 * Revenue-opportunity facts and snapshots (assessment rules: @relay/core opportunities.ts).
 *
 * Every fact is a count or a sum over durable rows for ONE brand, as of `now` (passed in so a run is
 * reproducible and testable). "Reachable" means subscribed, with an email address, not merged away
 * and not on the brand's suppression list — the people a marketing email could actually reach.
 * No query returns profile identifiers: snapshots hold aggregates only.
 */
import {
  ABANDONMENT_GRACE_HOURS, DORMANT_AFTER_DAYS, LAPSED_AFTER_DAYS, OPPORTUNITY_WINDOW_DAYS, UNENGAGED_AFTER_DAYS,
  firstSendDelayHours, opportunityCoveredByFlow,
  type FlowDefinition, type OpportunityFacts, type OpportunityReport,
} from '@relay/core';
import { many, one, type Queryable } from './client.js';
import { enqueue } from './queue.js';

const REACHABLE = `p.brand_id = $1 AND p.merged_into IS NULL AND p.email IS NOT NULL AND p.email_consent = 'subscribed'
  AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.brand_id = p.brand_id AND s.email = p.email)`;
const num = (v: unknown) => Number(v ?? 0);
const days = (n: number) => `make_interval(days => ${Math.trunc(n)})`;
const W = days(OPPORTUNITY_WINDOW_DAYS);

export interface GatheredOpportunityFacts extends OpportunityFacts {
  /** Live flows as stored in the snapshot (definitions are summarised, not copied). */
  liveFlowSummaries: { id: string; name: string; covers: string | null; firstSendDelayHours: number | null }[];
}

export async function gatherOpportunityFacts(
  q: Queryable, brandId: string, now: Date,
  commerce: { connected: boolean; healthy: boolean },
): Promise<GatheredOpportunityFacts> {
  const p = [brandId, now];
  const brand = await one(q, `SELECT currency FROM brands WHERE id = $1`, [brandId]);

  const orders = await one(q,
    `SELECT count(*) FILTER (WHERE placed_at >= $2::timestamptz - ${W})::int AS c30,
            count(*)::int AS c90, COALESCE(sum(GREATEST(total - refunded, 0)), 0) AS rev90
     FROM orders WHERE brand_id = $1 AND status <> 'cancelled' AND placed_at >= $2::timestamptz - ${days(90)} AND placed_at <= $2`, p);

  const reachable = await one(q, `SELECT count(*)::int AS n FROM profiles p WHERE ${REACHABLE}`, [brandId]);

  const tracking = await one(q,
    `SELECT count(*) FILTER (WHERE metric = 'Viewed Product')::int AS viewed, count(*) FILTER (WHERE metric = 'Started Checkout')::int AS checkout
     FROM events WHERE brand_id = $1 AND metric IN ('Viewed Product', 'Started Checkout') AND occurred_at >= $2::timestamptz - ${W} AND occurred_at <= $2`, p);

  // A checkout is abandoned when the same person placed no order from an hour before it to a day after.
  const checkout = await one(q,
    `WITH ab AS (
       SELECT e.profile_id, COALESCE(e.value, 0) AS value FROM events e
       WHERE e.brand_id = $1 AND e.metric = 'Started Checkout' AND NOT e.is_machine
         AND e.occurred_at >= $2::timestamptz - ${W} AND e.occurred_at < $2::timestamptz - make_interval(hours => ${ABANDONMENT_GRACE_HOURS})
         AND NOT EXISTS (SELECT 1 FROM events o WHERE o.brand_id = $1 AND o.profile_id = e.profile_id AND o.metric = 'Placed Order'
               AND o.occurred_at >= e.occurred_at - interval '1 hour' AND o.occurred_at <= e.occurred_at + make_interval(hours => ${ABANDONMENT_GRACE_HOURS}))
     ), reach AS (SELECT p.id FROM profiles p WHERE ${REACHABLE} AND p.id IN (SELECT profile_id FROM ab))
     SELECT count(*)::int AS abandoned, count(r.id)::int AS reachable, COALESCE(sum(ab.value) FILTER (WHERE r.id IS NOT NULL), 0) AS value
     FROM ab LEFT JOIN reach r ON r.id = ab.profile_id`, p);

  const browse = await one(q,
    `SELECT count(DISTINCT v.profile_id)::int AS n FROM events v JOIN profiles p ON p.id = v.profile_id AND ${REACHABLE}
     WHERE v.brand_id = $1 AND v.metric = 'Viewed Product' AND NOT v.is_machine
       AND v.occurred_at >= $2::timestamptz - ${W} AND v.occurred_at < $2::timestamptz - make_interval(hours => ${ABANDONMENT_GRACE_HOURS})
       AND NOT EXISTS (SELECT 1 FROM events x WHERE x.brand_id = $1 AND x.profile_id = v.profile_id
             AND x.metric IN ('Added to Cart', 'Started Checkout', 'Placed Order') AND x.occurred_at >= $2::timestamptz - ${W} AND x.occurred_at <= $2)`, p);

  const welcome = await one(q,
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.brand_id = $1 AND o.profile_id = p.id AND o.status <> 'cancelled'))::int AS without_order
     FROM profiles p WHERE ${REACHABLE} AND p.consent_at >= $2::timestamptz - ${W} AND p.consent_at <= $2`, p);

  // One pass over each customer's order history: first-time buyers and (newly) lapsed customers.
  const customers = await one(q,
    `WITH c AS (
       SELECT o.profile_id, min(o.placed_at) AS first_at, max(o.placed_at) AS last_at, count(*) AS n
       FROM orders o WHERE o.brand_id = $1 AND o.profile_id IS NOT NULL AND o.status <> 'cancelled' AND o.placed_at <= $2
       GROUP BY o.profile_id
     )
     SELECT count(*) FILTER (WHERE c.n = 1 AND c.first_at >= $2::timestamptz - ${W})::int AS first_time,
            count(*) FILTER (WHERE c.last_at < $2::timestamptz - ${days(LAPSED_AFTER_DAYS)} AND c.last_at >= $2::timestamptz - ${days(730)})::int AS lapsed,
            count(*) FILTER (WHERE c.last_at < $2::timestamptz - ${days(LAPSED_AFTER_DAYS)}
                              AND c.last_at >= $2::timestamptz - ${days(LAPSED_AFTER_DAYS + OPPORTUNITY_WINDOW_DAYS)})::int AS newly_lapsed
     FROM c JOIN profiles p ON p.id = c.profile_id AND ${REACHABLE}`, p);

  // Only people who have been subscribed long enough to have been mailed count as dormant.
  const dormant = await one(q,
    `SELECT count(*)::int AS n FROM profiles p WHERE ${REACHABLE}
       AND COALESCE(p.consent_at, p.created_at) < $2::timestamptz - ${days(DORMANT_AFTER_DAYS)}
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.brand_id = $1 AND m.profile_id = p.id AND m.kind = 'marketing'
             AND m.created_at >= $2::timestamptz - ${days(DORMANT_AFTER_DAYS + 1)} AND m.sent_at >= $2::timestamptz - ${days(DORMANT_AFTER_DAYS)})`, p);

  const unengaged = await one(q,
    `WITH mailed AS (
       SELECT m.profile_id, count(*) AS n FROM messages m
       WHERE m.brand_id = $1 AND m.kind = 'marketing' AND m.sent_at >= $2::timestamptz - ${days(UNENGAGED_AFTER_DAYS)} AND m.sent_at <= $2
       GROUP BY m.profile_id
     )
     SELECT count(*)::int AS mailed,
            count(*) FILTER (WHERE mailed.n >= 5 AND NOT EXISTS (
              SELECT 1 FROM messages m2 JOIN message_events me ON me.message_id = m2.id AND me.brand_id = $1
              WHERE m2.brand_id = $1 AND m2.profile_id = mailed.profile_id AND me.type IN ('open', 'click') AND NOT me.machine
                AND me.at >= $2::timestamptz - ${days(UNENGAGED_AFTER_DAYS)}))::int AS unengaged
     FROM mailed JOIN profiles p ON p.id = mailed.profile_id AND ${REACHABLE}`, p);

  const campaigns = await one(q,
    `SELECT (SELECT count(*)::int FROM messages m WHERE m.brand_id = $1 AND m.campaign_id IS NOT NULL AND m.kind = 'marketing'
               AND m.sent_at >= $2::timestamptz - ${days(90)} AND m.sent_at <= $2) AS recipients,
            (SELECT COALESCE(sum(a.amount), 0) FROM attributions a WHERE a.brand_id = $1 AND a.campaign_id IS NOT NULL
               AND a.order_at >= $2::timestamptz - ${days(90)} AND a.order_at <= $2) AS revenue`, p);

  const flows = await many(q, `SELECT id, name, definition FROM flows WHERE brand_id = $1 AND status = 'live' ORDER BY created_at`, [brandId]);
  const results = await many(q,
    `SELECT f.id AS flow_id,
            COALESCE((SELECT sum(a.amount) FROM attributions a WHERE a.brand_id = $1 AND a.flow_id = f.id AND a.order_at >= $2::timestamptz - ${W} AND a.order_at <= $2), 0) AS revenue,
            (SELECT count(*)::int FROM attributions a WHERE a.brand_id = $1 AND a.flow_id = f.id AND a.order_at >= $2::timestamptz - ${W} AND a.order_at <= $2) AS orders,
            (SELECT count(*)::int FROM messages m WHERE m.brand_id = $1 AND m.flow_id = f.id AND m.sent_at >= $2::timestamptz - ${W} AND m.sent_at <= $2) AS sent
     FROM flows f WHERE f.brand_id = $1 AND f.status = 'live'`, p);

  const liveFlows = flows.map((f) => ({ id: f.id as string, name: f.name as string, definition: f.definition as FlowDefinition }));
  return {
    currency: brand?.currency ?? 'USD',
    commerce,
    orders: { count30d: num(orders?.c30), count90d: num(orders?.c90), revenue90d: num(orders?.rev90) },
    reachable: num(reachable?.n),
    tracking: { viewedProduct30d: num(tracking?.viewed), startedCheckout30d: num(tracking?.checkout) },
    checkout: { abandoned: num(checkout?.abandoned), abandonedReachable: num(checkout?.reachable), abandonedValueReachable: num(checkout?.value) },
    browse: { shoppersReachable: num(browse?.n) },
    welcome: { newSubscribers: num(welcome?.n), newSubscribersWithoutOrder: num(welcome?.without_order) },
    postPurchase: { firstTimeBuyersReachable: num(customers?.first_time) },
    winBack: { lapsedReachable: num(customers?.lapsed), newlyLapsedReachable: num(customers?.newly_lapsed) },
    dormant: { notMailedReachable: num(dormant?.n) },
    unengaged: { mailedReachable: num(unengaged?.mailed), unengagedReachable: num(unengaged?.unengaged) },
    campaigns: { recipients90d: num(campaigns?.recipients), attributedRevenue90d: num(campaigns?.revenue) },
    liveFlows,
    flowResults: results.map((r) => ({ flowId: r.flow_id, attributedRevenue: num(r.revenue), attributedOrders: num(r.orders), sent: num(r.sent) })),
    liveFlowSummaries: liveFlows.map((f) => {
      let covers: string | null = null;
      let delay: number | null = null;
      try { covers = opportunityCoveredByFlow(f.definition); delay = firstSendDelayHours(f.definition); } catch { /* malformed legacy definition: covers nothing */ }
      return { id: f.id, name: f.name, covers, firstSendDelayHours: delay };
    }),
  };
}

/** The stored inputs: identical facts, but live flows are summarised rather than copied. */
export function snapshotFacts(f: GatheredOpportunityFacts) {
  const { liveFlows: _defs, liveFlowSummaries, ...rest } = f;
  return { ...rest, liveFlows: liveFlowSummaries };
}

export async function insertOpportunitySnapshot(q: Queryable, brandId: string, at: Date, facts: GatheredOpportunityFacts, report: OpportunityReport) {
  return one(q,
    `INSERT INTO opportunity_snapshots (brand_id, computed_at, window_days, currency, facts, report)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, computed_at`,
    [brandId, at, report.windowDays, report.currency, JSON.stringify(snapshotFacts(facts)), JSON.stringify(report)]);
}

export function latestOpportunitySnapshot(q: Queryable, brandId: string) {
  return one(q,
    `SELECT id, computed_at, window_days, currency, facts, report FROM opportunity_snapshots
     WHERE brand_id = $1 ORDER BY computed_at DESC LIMIT 1`, [brandId]);
}

/** One point per day (the day's latest snapshot) for trend charts. */
export function opportunityHistory(q: Queryable, brandId: string, daysBack: number) {
  return many(q,
    `SELECT DISTINCT ON (computed_at::date) computed_at, report -> 'totals' AS totals,
            (SELECT jsonb_object_agg(o ->> 'key', jsonb_build_object('state', o ->> 'state', 'estimate', o #> '{estimate,amount}',
                     'realized', o #> '{realized,amount}', 'valueAtStake', o #> '{valueAtStake,amount}'))
             FROM jsonb_array_elements(report -> 'opportunities') o) AS by_key
     FROM opportunity_snapshots
     WHERE brand_id = $1 AND computed_at >= now() - make_interval(days => $2::int)
     ORDER BY computed_at::date, computed_at DESC`, [brandId, daysBack]);
}

/** The one way to request a recompute (API refresh button, scheduler): deduplicated per brand. */
export const enqueueOpportunityRefresh = (q: Queryable, brandId: string) =>
  enqueue(q, 'opportunities.compute', {}, { brandId, lane: 'maintenance', dedupeKey: `opportunities:${brandId}`, maxAttempts: 3 });
