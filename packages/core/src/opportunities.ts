/**
 * Revenue opportunities: where a brand is leaving money (or sender reputation) on the table, with
 * the evidence for each claim.
 *
 * This is deliberately not a prediction engine. Every opportunity is built from durable facts the
 * brand can verify (abandoned checkouts, first-time buyers, dormant subscribers …). Money appears in
 * exactly three forms, each labelled for what it is:
 *  - `valueAtStake`: a fact, e.g. the summed value of abandoned checkouts from reachable profiles;
 *  - `estimate`: a planning scenario — explicit arithmetic over facts with a declared rate from
 *    OPPORTUNITY_SCENARIOS, never presented as a forecast, and never shown once real results exist;
 *  - `realized`: revenue the brand's own covering flows were attributed in the window.
 *
 * Pure: the worker gathers facts (`@relay/db` opportunities.ts) and stores the report, so the UI,
 * the API and an MCP agent all discuss the same evidence. Advice here never sends anything: acting
 * on an opportunity means drafting a flow or campaign that a human still activates or approves.
 */
import { successors, type FlowDefinition, type FlowNode } from './flow.js';
import { durationMs } from './time.js';

export const OPPORTUNITY_KEYS = [
  'tracking_gap', 'abandoned_checkout', 'browse_abandonment', 'welcome',
  'post_purchase', 'win_back', 'dormant_subscribers', 'unengaged_subscribers',
] as const;
export type OpportunityKey = (typeof OPPORTUNITY_KEYS)[number];
export type OpportunityCategory = 'revenue' | 'retention' | 'risk' | 'data';
export type OpportunityState = 'open' | 'covered' | 'insufficient_data';

/** Look-back window for every monthly cohort, so estimates are comparable and can be summed. */
export const OPPORTUNITY_WINDOW_DAYS = 30;
/** A cohort smaller than this is reported as insufficient data instead of an opportunity. */
export const OPPORTUNITY_MIN_COHORT = 20;
/** A checkout or product view only counts as abandoned once this long has passed without an order. */
export const ABANDONMENT_GRACE_HOURS = 24;
/** A customer is lapsed when their last order is older than this. */
export const LAPSED_AFTER_DAYS = 90;
export const DORMANT_AFTER_DAYS = 60;
export const UNENGAGED_AFTER_DAYS = 180;
/** A flow whose first email goes out at least this long after a purchase is a win-back, not post-purchase. */
export const WIN_BACK_MIN_DELAY_DAYS = 30;

/**
 * Planning scenarios. These are deliberately round, conservative rates used to size an opportunity
 * before the brand has its own results — not benchmarks, not predictions. The UI shows the rate and
 * formula beside every estimate, and an opportunity that is covered shows measured revenue instead.
 */
export const OPPORTUNITY_SCENARIOS = {
  abandoned_checkout: { rate: 0.05, describe: 'Recover 5% of abandoned checkout value' },
  browse_abandonment: { rate: 0.01, describe: '1% of browsing shoppers place an average order' },
  welcome: { rate: 0.02, describe: '2% of new subscribers who have not bought place a first average order' },
  post_purchase: { rate: 0.03, describe: '3% of first-time buyers place a second average order' },
  win_back: { rate: 0.01, describe: '1% of newly lapsed customers come back with an average order' },
  dormant_subscribers: { rate: 1, describe: 'One campaign at the brand’s own measured revenue per recipient' },
} as const satisfies Partial<Record<OpportunityKey, { rate: number; describe: string }>>;

export interface LiveFlowSummary { id: string; name: string; definition: FlowDefinition }
export interface FlowResult { flowId: string; attributedRevenue: number; attributedOrders: number; sent: number }

/** Durable facts for one brand over the trailing window (counts are of reachable profiles unless named otherwise). */
export interface OpportunityFacts {
  currency: string;
  commerce: { connected: boolean; healthy: boolean };
  /** Non-cancelled orders, net of refunds. `count90d`/`revenue90d` give the average order value. */
  orders: { count30d: number; count90d: number; revenue90d: number };
  /** Subscribed, addressable, not suppressed or erased. */
  reachable: number;
  tracking: { viewedProduct30d: number; startedCheckout30d: number };
  checkout: { abandoned: number; abandonedReachable: number; abandonedValueReachable: number };
  browse: { shoppersReachable: number };
  welcome: { newSubscribers: number; newSubscribersWithoutOrder: number };
  postPurchase: { firstTimeBuyersReachable: number };
  winBack: { lapsedReachable: number; newlyLapsedReachable: number };
  dormant: { notMailedReachable: number };
  unengaged: { mailedReachable: number; unengagedReachable: number };
  campaigns: { recipients90d: number; attributedRevenue90d: number };
  liveFlows: LiveFlowSummary[];
  /** Attribution for live flows over the trailing window. */
  flowResults: FlowResult[];
}

export type EvidenceUnit = 'count' | 'money' | 'percent';
export interface OpportunityEvidence { label: string; value: number; unit: EvidenceUnit }
export interface Money { amount: number; currency: string }
export interface OpportunityEstimate extends Money { rate: number; basis: string; formula: string }
export interface OpportunityRealized extends Money { orders: number; windowDays: number }
export type OpportunityActionKind = 'install_flow' | 'create_campaign' | 'open_integrations';
export interface OpportunityAction { kind: OpportunityActionKind; label: string; href: string; libraryId?: string }

export interface Opportunity {
  key: OpportunityKey;
  category: OpportunityCategory;
  state: OpportunityState;
  title: string;
  summary: string;
  evidence: OpportunityEvidence[];
  valueAtStake: Money | null;
  /** Planning scenario for the window; null when covered, when data is insufficient, or when no honest basis exists. */
  estimate: OpportunityEstimate | null;
  realized: OpportunityRealized | null;
  coveredBy: { id: string; name: string }[];
  /** Advice, never an authorization: drafts still need a human to activate or approve. */
  action: OpportunityAction | null;
}

export interface OpportunityReport {
  windowDays: number;
  currency: string;
  /** Sum of open estimates (same window, so the sum is meaningful) and of realized revenue. */
  totals: { openEstimate: number; realized: number; open: number; covered: number };
  opportunities: Opportunity[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (num: number, den: number) => (den > 0 ? round2((num / den) * 100) : 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const money = (amount: number, currency: string): Money => ({ amount: round2(amount), currency });

// ---------- flow coverage ----------

/**
 * Shortest elapsed time (hours) from entering the flow to its first email along any path, or null
 * when no email is reachable. Delays add their duration; a wait-for-event may continue immediately
 * on its event edge and after its timeout otherwise. Unknown node types add nothing (conservative).
 */
export function firstSendDelayHours(def: FlowDefinition): number | null {
  const memo = new Map<string, number | null>();
  const visit = (id: string | null, depth: number): number | null => {
    if (id === null || depth > 250) return null;
    if (memo.has(id)) return memo.get(id)!;
    const n = def.nodes?.[id] as FlowNode | undefined;
    if (!n) return null;
    let best: number | null = null;
    const consider = (next: string | null, add: number) => {
      const v = visit(next, depth + 1);
      if (v !== null && (best === null || v + add < best)) best = v + add;
    };
    if (n.type === 'send_email') best = 0;
    else if (n.type === 'delay') consider(n.next, durationMs(n.duration) / 3_600_000);
    else if (n.type === 'wait_for_event') { consider(n.onEvent, 0); consider(n.onTimeout, durationMs(n.timeout) / 3_600_000); }
    else for (const next of successors(n) ?? []) consider(next, 0);
    memo.set(id, best);
    return best;
  };
  return visit(def.entry, 0);
}

const WELCOME_METRIC = /subscri|sign[\s_-]?up|newsletter|welcome|joined/i;

/** Which opportunity (if any) a live flow addresses, judged only from its trigger and timing. */
export function opportunityCoveredByFlow(def: FlowDefinition): OpportunityKey | null {
  const delay = firstSendDelayHours(def);
  if (delay === null) return null;
  const t = def.trigger;
  if (t.type === 'list_joined') return 'welcome';
  if (t.type !== 'event') return null;
  switch (t.metric) {
    case 'Started Checkout': case 'Added to Cart': return 'abandoned_checkout';
    case 'Viewed Product': return 'browse_abandonment';
    case 'Placed Order': case 'Fulfilled Order': case 'Ordered Product':
      return delay >= WIN_BACK_MIN_DELAY_DAYS * 24 ? 'win_back' : 'post_purchase';
    case 'Received Email': return 'unengaged_subscribers';
    default: return WELCOME_METRIC.test(t.metric) ? 'welcome' : null;
  }
}

// ---------- assessment ----------

const LIBRARY: Partial<Record<OpportunityKey, string>> = {
  abandoned_checkout: 'abandoned-cart', browse_abandonment: 'browse-abandonment', welcome: 'welcome-series',
  post_purchase: 'post-purchase', win_back: 'win-back', unengaged_subscribers: 'sunset',
};

const installFlow = (key: OpportunityKey, label: string): OpportunityAction =>
  ({ kind: 'install_flow', label, href: `/flows/new?library=${LIBRARY[key]}`, libraryId: LIBRARY[key] });

/** Ranks open revenue first (largest estimate), then blockers, risks, covered and insufficient. */
function rankOf(o: Opportunity): number {
  if (o.state === 'insufficient_data') return 4e12;
  if (o.state === 'covered') return 3e12 - (o.realized?.amount ?? 0);
  if (o.category === 'data') return 0; // a tracking gap hides other opportunities: fix it first
  if (o.estimate) return 1e12 - o.estimate.amount;
  return 2e12 - (o.valueAtStake?.amount ?? 0);
}

export function assessRevenueOpportunities(f: OpportunityFacts): OpportunityReport {
  const cur = f.currency;
  const aov = f.orders.count90d > 0 ? f.orders.revenue90d / f.orders.count90d : null;
  const covering = new Map<OpportunityKey, LiveFlowSummary[]>();
  for (const flow of f.liveFlows) {
    let key: OpportunityKey | null = null;
    try { key = opportunityCoveredByFlow(flow.definition); } catch { /* a malformed legacy definition covers nothing */ }
    if (key) covering.set(key, [...(covering.get(key) ?? []), flow]);
  }
  const resultFor = (flows: LiveFlowSummary[]): OpportunityRealized | null => {
    if (!flows.length) return null;
    const ids = new Set(flows.map((x) => x.id));
    const rows = f.flowResults.filter((r) => ids.has(r.flowId));
    return {
      ...money(rows.reduce((s, r) => s + r.attributedRevenue, 0), cur),
      orders: rows.reduce((s, r) => s + r.attributedOrders, 0),
      windowDays: OPPORTUNITY_WINDOW_DAYS,
    };
  };
  const aovEvidence: OpportunityEvidence[] = aov !== null ? [{ label: 'Average order value (90 days)', value: round2(aov), unit: 'money' }] : [];

  const out: Opportunity[] = [];
  const add = (o: Omit<Opportunity, 'state' | 'estimate' | 'realized' | 'coveredBy'> & {
    cohort: number; scenario?: { base: number; basis: string; formula: string; rate: number } | null; minCohort?: number;
  }) => {
    const flows = covering.get(o.key) ?? [];
    const insufficient = o.cohort < (o.minCohort ?? OPPORTUNITY_MIN_COHORT);
    const state: OpportunityState = flows.length ? 'covered' : insufficient ? 'insufficient_data' : 'open';
    const { cohort: _c, scenario, minCohort: _m, ...rest } = o;
    out.push({
      ...rest,
      state,
      estimate: state === 'open' && scenario && scenario.base > 0
        ? { ...money(scenario.base * scenario.rate, cur), rate: scenario.rate, basis: scenario.basis, formula: scenario.formula }
        : null,
      realized: resultFor(flows),
      coveredBy: flows.map((x) => ({ id: x.id, name: x.name })),
      action: state === 'covered' ? null : rest.action,
    });
  };

  // Data gaps first: without store or storefront events, most other opportunities are invisible.
  if (!f.commerce.connected) {
    out.push({
      key: 'tracking_gap', category: 'data', state: 'open', title: 'Connect your Shopify store',
      summary: 'Abandoned checkouts, first-time buyers and lapsed customers come from your store. Without it, Relay cannot find (or measure) the opportunities below.',
      evidence: [{ label: 'Orders received from a store (30 days)', value: f.orders.count30d, unit: 'count' }],
      valueAtStake: null, estimate: null, realized: null, coveredBy: [],
      action: { kind: 'open_integrations', label: 'Connect Shopify', href: '/integrations' },
    });
  } else {
    const noCheckout = f.tracking.startedCheckout30d === 0;
    const noBrowse = f.tracking.viewedProduct30d === 0;
    const enoughOrders = f.orders.count30d >= OPPORTUNITY_MIN_COHORT;
    out.push({
      key: 'tracking_gap', category: 'data',
      state: (noCheckout || noBrowse) && enoughOrders ? 'open' : (noCheckout || noBrowse) ? 'insufficient_data' : 'covered',
      title: noCheckout ? 'Capture checkouts and product views' : 'Capture product views',
      summary: (noCheckout || noBrowse)
        ? `Your store took ${plural(f.orders.count30d, 'order')} in ${OPPORTUNITY_WINDOW_DAYS} days, but Relay received ${noCheckout ? 'no checkout events' : 'no product-view events'}. Turn on checkout webhooks and the Relay customer-events pixel so abandonment can be recovered.`
        : 'Checkout and product-view events are arriving, so abandonment opportunities are measurable.',
      evidence: [
        { label: 'Store orders (30 days)', value: f.orders.count30d, unit: 'count' },
        { label: 'Started Checkout events (30 days)', value: f.tracking.startedCheckout30d, unit: 'count' },
        { label: 'Viewed Product events (30 days)', value: f.tracking.viewedProduct30d, unit: 'count' },
      ],
      valueAtStake: null, estimate: null, realized: null, coveredBy: [],
      action: (noCheckout || noBrowse) ? { kind: 'open_integrations', label: 'Check tracking setup', href: '/integrations' } : null,
    });
  }

  const ab = f.checkout;
  add({
    key: 'abandoned_checkout', category: 'revenue', title: 'Recover abandoned checkouts',
    summary: `${plural(ab.abandonedReachable, 'checkout')} from subscribers ended without an order in the last ${OPPORTUNITY_WINDOW_DAYS} days.`,
    evidence: [
      { label: `Abandoned checkouts (no order within ${ABANDONMENT_GRACE_HOURS}h)`, value: ab.abandoned, unit: 'count' },
      { label: 'From subscribers you can email', value: ab.abandonedReachable, unit: 'count' },
      { label: 'Their checkout value', value: round2(ab.abandonedValueReachable), unit: 'money' },
    ],
    valueAtStake: ab.abandonedValueReachable > 0 ? money(ab.abandonedValueReachable, cur) : null,
    cohort: ab.abandonedReachable,
    scenario: {
      base: ab.abandonedValueReachable, rate: OPPORTUNITY_SCENARIOS.abandoned_checkout.rate,
      basis: OPPORTUNITY_SCENARIOS.abandoned_checkout.describe, formula: 'abandoned checkout value × 5%',
    },
    action: installFlow('abandoned_checkout', 'Draft abandoned-checkout flow'),
  });

  const sizedByAov = (key: keyof typeof OPPORTUNITY_SCENARIOS, n: number, noun: string) => (aov !== null ? {
    base: n * aov, rate: OPPORTUNITY_SCENARIOS[key].rate, basis: OPPORTUNITY_SCENARIOS[key].describe,
    formula: `${noun} × ${OPPORTUNITY_SCENARIOS[key].rate * 100}% × average order value`,
  } : null);

  add({
    key: 'browse_abandonment', category: 'revenue', title: 'Follow up on product views',
    summary: `${plural(f.browse.shoppersReachable, 'subscriber')} viewed products without adding to cart or buying in the last ${OPPORTUNITY_WINDOW_DAYS} days.`,
    evidence: [{ label: 'Subscribers who browsed without buying', value: f.browse.shoppersReachable, unit: 'count' }, ...aovEvidence],
    valueAtStake: null, cohort: f.browse.shoppersReachable,
    scenario: sizedByAov('browse_abandonment', f.browse.shoppersReachable, 'browsing shoppers'),
    action: installFlow('browse_abandonment', 'Draft browse-abandonment flow'),
  });

  add({
    key: 'welcome', category: 'revenue', title: 'Welcome new subscribers',
    summary: `${plural(f.welcome.newSubscribers, 'person', 'people')} subscribed in the last ${OPPORTUNITY_WINDOW_DAYS} days; ${f.welcome.newSubscribersWithoutOrder.toLocaleString('en-US')} have not bought yet.`,
    evidence: [
      { label: 'New subscribers (30 days)', value: f.welcome.newSubscribers, unit: 'count' },
      { label: 'Not yet customers', value: f.welcome.newSubscribersWithoutOrder, unit: 'count' },
      ...aovEvidence,
    ],
    valueAtStake: null, cohort: f.welcome.newSubscribersWithoutOrder,
    scenario: sizedByAov('welcome', f.welcome.newSubscribersWithoutOrder, 'new subscribers without an order'),
    action: installFlow('welcome', 'Draft welcome series'),
  });

  add({
    key: 'post_purchase', category: 'retention', title: 'Turn first orders into second orders',
    summary: `${plural(f.postPurchase.firstTimeBuyersReachable, 'subscriber')} placed their first order in the last ${OPPORTUNITY_WINDOW_DAYS} days.`,
    evidence: [{ label: 'First-time buyers you can email (30 days)', value: f.postPurchase.firstTimeBuyersReachable, unit: 'count' }, ...aovEvidence],
    valueAtStake: null, cohort: f.postPurchase.firstTimeBuyersReachable,
    scenario: sizedByAov('post_purchase', f.postPurchase.firstTimeBuyersReachable, 'first-time buyers'),
    action: installFlow('post_purchase', 'Draft post-purchase flow'),
  });

  add({
    key: 'win_back', category: 'retention', title: 'Win back lapsed customers',
    summary: `${plural(f.winBack.newlyLapsedReachable, 'customer')} reached ${LAPSED_AFTER_DAYS} days without an order in the last ${OPPORTUNITY_WINDOW_DAYS} days (${f.winBack.lapsedReachable.toLocaleString('en-US')} lapsed in total).`,
    evidence: [
      { label: `Newly lapsed this window (last order ${LAPSED_AFTER_DAYS}–${LAPSED_AFTER_DAYS + OPPORTUNITY_WINDOW_DAYS} days ago)`, value: f.winBack.newlyLapsedReachable, unit: 'count' },
      { label: 'All lapsed customers you can email', value: f.winBack.lapsedReachable, unit: 'count' },
      ...aovEvidence,
    ],
    valueAtStake: null, cohort: f.winBack.newlyLapsedReachable,
    scenario: sizedByAov('win_back', f.winBack.newlyLapsedReachable, 'newly lapsed customers'),
    action: installFlow('win_back', 'Draft win-back flow'),
  });

  // Dormant subscribers: only sized from the brand's own campaign results, never from a guess.
  const rpr = f.campaigns.recipients90d >= 500 && f.campaigns.attributedRevenue90d > 0 ? f.campaigns.attributedRevenue90d / f.campaigns.recipients90d : null;
  const dormantShare = pct(f.dormant.notMailedReachable, f.reachable);
  add({
    key: 'dormant_subscribers', category: 'revenue', title: 'Email subscribers you have not contacted',
    summary: `${plural(f.dormant.notMailedReachable, 'subscriber')} (${dormantShare}% of your audience) received no marketing email in ${DORMANT_AFTER_DAYS} days.`,
    evidence: [
      { label: `Subscribers not emailed in ${DORMANT_AFTER_DAYS} days`, value: f.dormant.notMailedReachable, unit: 'count' },
      { label: 'Share of reachable subscribers', value: dormantShare, unit: 'percent' },
      ...(rpr !== null ? [{ label: 'Your campaign revenue per recipient (90 days)', value: round2(rpr), unit: 'money' as const }] : []),
    ],
    valueAtStake: null,
    cohort: dormantShare >= 10 ? f.dormant.notMailedReachable : 0,
    minCohort: Math.max(OPPORTUNITY_MIN_COHORT, 50),
    scenario: rpr !== null ? {
      base: f.dormant.notMailedReachable * rpr, rate: 1, basis: OPPORTUNITY_SCENARIOS.dormant_subscribers.describe,
      formula: 'dormant subscribers × your campaign revenue per recipient',
    } : null,
    action: { kind: 'create_campaign', label: 'Plan a campaign', href: '/campaigns/new' },
  });

  const unengagedShare = pct(f.unengaged.unengagedReachable, f.unengaged.mailedReachable);
  add({
    key: 'unengaged_subscribers', category: 'risk', title: 'Protect deliverability from unengaged subscribers',
    summary: `${plural(f.unengaged.unengagedReachable, 'subscriber')} received several emails in ${UNENGAGED_AFTER_DAYS} days without a single human open or click. Mailing them indefinitely erodes inbox placement for everyone else.`,
    evidence: [
      { label: `Unengaged for ${UNENGAGED_AFTER_DAYS} days (5+ emails, no human open or click)`, value: f.unengaged.unengagedReachable, unit: 'count' },
      { label: 'Share of recently mailed subscribers', value: unengagedShare, unit: 'percent' },
    ],
    valueAtStake: null,
    cohort: unengagedShare >= 10 ? f.unengaged.unengagedReachable : 0,
    minCohort: 50,
    scenario: null,
    action: installFlow('unengaged_subscribers', 'Draft sunset flow'),
  });

  const opportunities = out
    .map((o, i) => ({ o, i, r: rankOf(o) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.o);
  const open = opportunities.filter((o) => o.state === 'open');
  const covered = opportunities.filter((o) => o.state === 'covered' && o.key !== 'tracking_gap');
  return {
    windowDays: OPPORTUNITY_WINDOW_DAYS,
    currency: cur,
    totals: {
      openEstimate: round2(open.reduce((s, o) => s + (o.estimate?.amount ?? 0), 0)),
      // Each flow is counted once even if (unusually) it covers nothing else.
      realized: round2([...new Map(covered.flatMap((o) => o.coveredBy.map((c) => [c.id, c] as const))).keys()]
        .reduce((s, id) => s + (f.flowResults.find((r) => r.flowId === id)?.attributedRevenue ?? 0), 0)),
      open: open.length,
      covered: covered.length,
    },
    opportunities,
  };
}
