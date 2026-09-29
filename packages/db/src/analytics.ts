/**
 * Brand analytics read models for the reports dashboard (apps/api/src/routes/reports.ts).
 *
 * All windows are inclusive UTC calendar days, matching how bumpDaily() keys
 * deliverability_daily. Three sources, each named in the response so the UI can say where a
 * number came from:
 *  - deliverability_daily rollups (event counts by the day the event happened);
 *  - the message cohort: messages *decided* in the window (messages.created_at), which carries
 *    the send/skip/defer decision, the channel and the unique-engagement flags;
 *  - the attribution ledger and Shopify orders, by order date.
 * Every query is brand-constrained; callers run them inside `db.brand()` (RLS) as well.
 */
import { one, many, type Queryable } from './client.js';

export interface DateRange { from: string; to: string; days: number }
export interface ResolvedRange extends DateRange { previous: DateRange }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_DAY = 86_400_000;
/** Longest window any dashboard query accepts (keeps scans bounded). */
export const MAX_RANGE_DAYS = 366;

const iso = (d: Date) => d.toISOString().slice(0, 10);
function parseDay(s: string): Date | null {
  if (!DAY_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || iso(d) !== s ? null : d;
}

/**
 * Resolves `days` (trailing window ending today) or an explicit `from`/`to` (inclusive) into a
 * window plus the equally long window immediately before it. Throws a RangeError with a
 * user-facing message for invalid input.
 */
export function resolveDateRange(q: { days?: number; from?: string; to?: string }, now = new Date()): ResolvedRange {
  const today = parseDay(iso(now))!;
  let from: Date;
  let to: Date;
  if (q.from || q.to) {
    if (!q.from) throw new RangeError('from is required when to is given');
    const f = parseDay(q.from);
    const t = q.to ? parseDay(q.to) : today;
    if (!f) throw new RangeError('from must be a valid YYYY-MM-DD date');
    if (!t) throw new RangeError('to must be a valid YYYY-MM-DD date');
    if (t.getTime() > today.getTime()) throw new RangeError('to cannot be in the future');
    if (f.getTime() > t.getTime()) throw new RangeError('from must be on or before to');
    from = f;
    to = t;
  } else {
    const n = q.days ?? 30;
    to = today;
    from = new Date(today.getTime() - (n - 1) * MS_DAY);
  }
  const days = Math.round((to.getTime() - from.getTime()) / MS_DAY) + 1;
  if (days > MAX_RANGE_DAYS) throw new RangeError(`A range can span at most ${MAX_RANGE_DAYS} days`);
  const prevTo = new Date(from.getTime() - MS_DAY);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * MS_DAY);
  return { from: iso(from), to: iso(to), days, previous: { from: iso(prevFrom), to: iso(prevTo), days } };
}

/** Message statuses that mean the provider accepted a hand-off. */
export const HANDED_OFF = ['sent', 'delivered', 'bounced', 'complained'] as const;

// [$2 00:00 UTC, $3 + 1 day 00:00 UTC)
const WINDOW = `>= ($2::date::timestamp AT TIME ZONE 'UTC') AND %s < (($3::date + 1)::timestamp AT TIME ZONE 'UTC')`;
const inWindow = (col: string) => `${col} ${WINDOW.replace('%s', col)}`;

export interface DashboardTotals {
  // rollups
  sent: number; delivered: number; hardBounces: number; softBounces: number; policyBlocks: number;
  complaints: number; unsubscribes: number; humanOpens: number; machineOpens: number; humanClicks: number; botClicks: number;
  // message cohort
  recipients: number; received: number; uniqueHumanOpeners: number; uniqueHumanClickers: number;
  // money
  attributedRevenue: number; attributedOrders: number;
  storeRevenue: number | null; storeOrders: number | null;
  // audience
  newSubscribers: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function dashboardTotals(q: Queryable, brandId: string, r: DateRange): Promise<DashboardTotals> {
  const args = [brandId, r.from, r.to];
  // Sequential on purpose: one transaction client runs one query at a time.
  const roll = await one(q,
      `SELECT COALESCE(sum(sent),0) AS sent, COALESCE(sum(delivered),0) AS delivered, COALESCE(sum(hard_bounces),0) AS hard,
              COALESCE(sum(soft_bounces),0) AS soft, COALESCE(sum(policy_blocks),0) AS blocks, COALESCE(sum(complaints),0) AS complaints,
              COALESCE(sum(unsubscribes),0) AS unsubscribes, COALESCE(sum(human_opens),0) AS human_opens,
              COALESCE(sum(machine_opens),0) AS machine_opens, COALESCE(sum(human_clicks),0) AS human_clicks, COALESCE(sum(bot_clicks),0) AS bot_clicks
       FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day BETWEEN $2::date AND $3::date`, args);
  // Unique human engagement per handed-off message; machine opens / bot clicks never count.
  const cohort = await one(q,
      `SELECT count(DISTINCT m.profile_id) AS recipients,
              count(*) FILTER (WHERE m.status <> 'bounced') AS received,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = m.id AND e.type = 'open' AND NOT e.machine)
                                   OR EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = m.id AND e.type = 'click' AND NOT e.machine)) AS openers,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = m.id AND e.type = 'click' AND NOT e.machine)) AS clickers
       FROM messages m
       WHERE m.brand_id = $1 AND m.kind = 'marketing' AND m.status = ANY($4::text[]) AND ${inWindow('m.created_at')}`, [...args, HANDED_OFF]);
  const money = await one(q,
      `SELECT (SELECT COALESCE(sum(amount),0) FROM attributions WHERE brand_id = $1 AND ${inWindow('order_at')}) AS attr_revenue,
              (SELECT count(*) FROM attributions WHERE brand_id = $1 AND ${inWindow('order_at')}) AS attr_orders,
              EXISTS (SELECT 1 FROM orders WHERE brand_id = $1) AS any_orders,
              (SELECT COALESCE(sum(GREATEST(total - refunded, 0)),0) FROM orders WHERE brand_id = $1 AND status <> 'cancelled' AND ${inWindow('placed_at')}) AS store_revenue,
              (SELECT count(*) FROM orders WHERE brand_id = $1 AND status <> 'cancelled' AND ${inWindow('placed_at')}) AS store_orders`, args);
  const subs = await one(q,
      `SELECT count(*) AS n FROM profiles
       WHERE brand_id = $1 AND email_consent = 'subscribed' AND merged_into IS NULL AND ${inWindow('consent_at')}`, args);
  return {
    sent: roll!.sent, delivered: roll!.delivered, hardBounces: roll!.hard, softBounces: roll!.soft, policyBlocks: roll!.blocks,
    complaints: roll!.complaints, unsubscribes: roll!.unsubscribes, humanOpens: roll!.human_opens, machineOpens: roll!.machine_opens,
    humanClicks: roll!.human_clicks, botClicks: roll!.bot_clicks,
    recipients: cohort!.recipients, received: cohort!.received, uniqueHumanOpeners: cohort!.openers, uniqueHumanClickers: cohort!.clickers,
    attributedRevenue: round2(Number(money!.attr_revenue)), attributedOrders: money!.attr_orders,
    storeRevenue: money!.any_orders ? round2(Number(money!.store_revenue)) : null,
    storeOrders: money!.any_orders ? money!.store_orders : null,
    newSubscribers: subs!.n,
  };
}

export interface DashboardDay {
  date: string; sent: number; delivered: number; hardBounces: number; complaints: number; unsubscribes: number;
  humanOpens: number; humanClicks: number; attributedRevenue: number; storeRevenue: number; newSubscribers: number;
}

/** Zero-filled daily series for the window. */
export async function dashboardDaily(q: Queryable, brandId: string, r: DateRange): Promise<DashboardDay[]> {
  const rows = await many(q,
    `WITH d AS (SELECT generate_series($2::date, $3::date, interval '1 day')::date AS day),
          a AS (SELECT (order_at AT TIME ZONE 'UTC')::date AS day, sum(amount) AS revenue FROM attributions
                WHERE brand_id = $1 AND ${inWindow('order_at')} GROUP BY 1),
          o AS (SELECT (placed_at AT TIME ZONE 'UTC')::date AS day, sum(GREATEST(total - refunded, 0)) AS revenue FROM orders
                WHERE brand_id = $1 AND status <> 'cancelled' AND ${inWindow('placed_at')} GROUP BY 1),
          s AS (SELECT (consent_at AT TIME ZONE 'UTC')::date AS day, count(*) AS n FROM profiles
                WHERE brand_id = $1 AND email_consent = 'subscribed' AND merged_into IS NULL AND ${inWindow('consent_at')} GROUP BY 1)
     SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
            COALESCE(dd.sent,0) AS sent, COALESCE(dd.delivered,0) AS delivered, COALESCE(dd.hard_bounces,0) AS hard,
            COALESCE(dd.complaints,0) AS complaints, COALESCE(dd.unsubscribes,0) AS unsubscribes,
            COALESCE(dd.human_opens,0) AS human_opens, COALESCE(dd.human_clicks,0) AS human_clicks,
            COALESCE(a.revenue,0) AS attr, COALESCE(o.revenue,0) AS store, COALESCE(s.n,0) AS subs
     FROM d
     LEFT JOIN deliverability_daily dd ON dd.brand_id = $1 AND dd.provider = 'all' AND dd.day = d.day
     LEFT JOIN a ON a.day = d.day LEFT JOIN o ON o.day = d.day LEFT JOIN s ON s.day = d.day
     ORDER BY d.day`, [brandId, r.from, r.to]);
  return rows.map((x) => ({
    date: x.date, sent: x.sent, delivered: x.delivered, hardBounces: x.hard, complaints: x.complaints, unsubscribes: x.unsubscribes,
    humanOpens: x.human_opens, humanClicks: x.human_clicks, attributedRevenue: round2(Number(x.attr)), storeRevenue: round2(Number(x.store)),
    newSubscribers: x.subs,
  }));
}

export type Channel = 'campaign' | 'flow' | 'other';
export interface ChannelSplit { channel: Channel; sent: number; uniqueHumanClickers: number; attributedRevenue: number; attributedOrders: number }

/** Campaigns vs flows (vs test/other sends) for the window. */
export async function channelSplit(q: Queryable, brandId: string, r: DateRange): Promise<ChannelSplit[]> {
  const rows = await many(q,
    `WITH m AS (
       SELECT CASE WHEN campaign_id IS NOT NULL THEN 'campaign' WHEN flow_id IS NOT NULL THEN 'flow' ELSE 'other' END AS channel,
              count(*) AS sent,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = messages.id AND e.type = 'click' AND NOT e.machine)) AS clickers
       FROM messages WHERE brand_id = $1 AND kind = 'marketing' AND status = ANY($4::text[]) AND ${inWindow('created_at')} GROUP BY 1),
     a AS (
       SELECT CASE WHEN campaign_id IS NOT NULL THEN 'campaign' WHEN flow_id IS NOT NULL THEN 'flow' ELSE 'other' END AS channel,
              sum(amount) AS revenue, count(*) AS orders
       FROM attributions WHERE brand_id = $1 AND ${inWindow('order_at')} GROUP BY 1)
     SELECT c.channel, COALESCE(m.sent,0) AS sent, COALESCE(m.clickers,0) AS clickers, COALESCE(a.revenue,0) AS revenue, COALESCE(a.orders,0) AS orders
     FROM (VALUES ('campaign'), ('flow'), ('other')) AS c(channel)
     LEFT JOIN m ON m.channel = c.channel LEFT JOIN a ON a.channel = c.channel`, [brandId, r.from, r.to, HANDED_OFF]);
  return rows.map((x) => ({ channel: x.channel, sent: x.sent, uniqueHumanClickers: x.clickers, attributedRevenue: round2(Number(x.revenue)), attributedOrders: x.orders }));
}

export interface LeaderRow {
  id: string; name: string; status: string; sent: number; uniqueHumanClickers: number; attributedRevenue: number; attributedOrders: number;
}

/**
 * Campaigns or flows ranked by attributed revenue (then sends) in the window. Includes every
 * campaign/flow that sent or earned revenue in the window; `offset`/`limit` page the ranking.
 */
export async function leaderboard(q: Queryable, brandId: string, kind: 'campaigns' | 'flows', r: DateRange, limit: number, offset: number): Promise<LeaderRow[]> {
  const col = kind === 'campaigns' ? 'campaign_id' : 'flow_id';
  const table = kind === 'campaigns' ? 'campaigns' : 'flows';
  const rows = await many(q,
    `WITH m AS (
       SELECT ${col} AS id, count(*) AS sent,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = messages.id AND e.type = 'click' AND NOT e.machine)) AS clickers
       FROM messages WHERE brand_id = $1 AND ${col} IS NOT NULL AND status = ANY($4::text[]) AND ${inWindow('created_at')} GROUP BY 1),
     a AS (SELECT ${col} AS id, sum(amount) AS revenue, count(*) AS orders FROM attributions
           WHERE brand_id = $1 AND ${col} IS NOT NULL AND ${inWindow('order_at')} GROUP BY 1)
     SELECT t.id, t.name, t.status, COALESCE(m.sent,0) AS sent, COALESCE(m.clickers,0) AS clickers,
            COALESCE(a.revenue,0) AS revenue, COALESCE(a.orders,0) AS orders
     FROM ${table} t
     LEFT JOIN m ON m.id = t.id LEFT JOIN a ON a.id = t.id
     WHERE t.brand_id = $1 AND (m.id IS NOT NULL OR a.id IS NOT NULL)
     ORDER BY COALESCE(a.revenue,0) DESC, COALESCE(m.sent,0) DESC, t.id
     LIMIT $5 OFFSET $6`, [brandId, r.from, r.to, HANDED_OFF, limit, offset]);
  return rows.map((x) => ({
    id: x.id, name: x.name, status: x.status, sent: x.sent, uniqueHumanClickers: x.clickers,
    attributedRevenue: round2(Number(x.revenue)), attributedOrders: x.orders,
  }));
}

export interface DecisionReason { outcome: 'skipped' | 'deferred' | 'failed'; reason: string; total: number; campaign: number; flow: number; other: number }
export interface DecisionBreakdown {
  outcomes: { handedOff: number; skipped: number; deferred: number; failed: number; pending: number };
  reasons: DecisionReason[];
}

/**
 * Why mail was (not) sent: every message decided in the window grouped by its current outcome
 * and structured reason. Failure detail text is never returned (it can carry provider output);
 * failures are classified as ambiguous-after-crash or provider errors.
 */
export async function decisionBreakdown(q: Queryable, brandId: string, r: DateRange): Promise<DecisionBreakdown> {
  const rows = await many(q,
    `SELECT status,
            CASE WHEN status = 'failed' THEN (CASE WHEN error LIKE 'ambiguous%' THEN 'ambiguous_after_crash' ELSE 'provider_error' END)
                 ELSE COALESCE(skip_reason, 'unspecified') END AS reason,
            count(*) AS total,
            count(*) FILTER (WHERE campaign_id IS NOT NULL) AS campaign,
            count(*) FILTER (WHERE campaign_id IS NULL AND flow_id IS NOT NULL) AS flow
     FROM messages WHERE brand_id = $1 AND ${inWindow('created_at')}
     GROUP BY 1, 2`, [brandId, r.from, r.to]);
  const outcomes = { handedOff: 0, skipped: 0, deferred: 0, failed: 0, pending: 0 };
  const reasons: DecisionReason[] = [];
  for (const x of rows) {
    if ((HANDED_OFF as readonly string[]).includes(x.status)) { outcomes.handedOff += x.total; continue; }
    if (x.status === 'queued' || x.status === 'sending') { outcomes.pending += x.total; continue; }
    const outcome = x.status as DecisionReason['outcome'];
    outcomes[outcome] += x.total;
    reasons.push({ outcome, reason: x.reason, total: x.total, campaign: x.campaign, flow: x.flow, other: x.total - x.campaign - x.flow });
  }
  reasons.sort((a, b) => b.total - a.total || a.reason.localeCompare(b.reason));
  return { outcomes, reasons };
}

/** Currently subscribed (and not merged) profiles: the list size snapshot for context. */
export async function subscribedNow(q: Queryable, brandId: string): Promise<number> {
  return (await one(q, `SELECT count(*) AS n FROM profiles WHERE brand_id = $1 AND email_consent = 'subscribed' AND merged_into IS NULL`, [brandId]))!.n;
}
