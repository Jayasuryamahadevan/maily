import { describe, expect, it } from 'vitest';
import type { FlowDefinition } from './flow.js';
import {
  assessRevenueOpportunities, firstSendDelayHours, opportunityCoveredByFlow,
  type OpportunityFacts, type OpportunityKey,
} from './opportunities.js';

const send = (next: string | null = null) => ({ type: 'send_email' as const, templateId: 't', subject: 's', next });
const flow = (trigger: FlowDefinition['trigger'], nodes: FlowDefinition['nodes'], entry = Object.keys(nodes)[0]!): FlowDefinition =>
  ({ trigger, entry, nodes, reentry: { mode: 'once' } });

function facts(over: Partial<OpportunityFacts> = {}): OpportunityFacts {
  return {
    currency: 'USD',
    commerce: { connected: true, healthy: true },
    orders: { count30d: 400, count90d: 1200, revenue90d: 96_000 }, // AOV 80
    reachable: 10_000,
    tracking: { viewedProduct30d: 30_000, startedCheckout30d: 2_000 },
    checkout: { abandoned: 900, abandonedReachable: 500, abandonedValueReachable: 60_000 },
    browse: { shoppersReachable: 2_500 },
    welcome: { newSubscribers: 800, newSubscribersWithoutOrder: 600 },
    postPurchase: { firstTimeBuyersReachable: 250 },
    winBack: { lapsedReachable: 3_000, newlyLapsedReachable: 300 },
    dormant: { notMailedReachable: 2_000 },
    unengaged: { mailedReachable: 8_000, unengagedReachable: 1_600 },
    campaigns: { recipients90d: 40_000, attributedRevenue90d: 8_000 }, // 0.20 per recipient
    liveFlows: [],
    flowResults: [],
    ...over,
  };
}
const byKey = (r: ReturnType<typeof assessRevenueOpportunities>, k: OpportunityKey) => r.opportunities.find((o) => o.key === k)!;

describe('flow coverage', () => {
  it('measures the shortest time to a first email across delays and waits', () => {
    expect(firstSendDelayHours(flow({ type: 'event', metric: 'Placed Order' }, {
      wait: { type: 'delay', duration: { amount: 60, unit: 'days' }, next: 'email' }, email: send(),
    }))).toBe(1440);
    expect(firstSendDelayHours(flow({ type: 'event', metric: 'Viewed Product' }, {
      w: { type: 'wait_for_event', metric: 'Added to Cart', timeout: { amount: 2, unit: 'hours' }, onEvent: 'e', onTimeout: null }, e: send(),
    }))).toBe(0);
    expect(firstSendDelayHours(flow({ type: 'event', metric: 'Placed Order' }, { u: { type: 'update_profile', set: { a: 1 }, next: null } }))).toBeNull();
    expect(firstSendDelayHours({ ...flow({ type: 'api' }, { e: send() }), entry: null })).toBeNull();
  });

  it('maps a live flow to the opportunity its trigger and timing address', () => {
    const quick = { a: { type: 'delay' as const, duration: { amount: 1, unit: 'hours' as const }, next: 'e' }, e: send() };
    const slow = { a: { type: 'delay' as const, duration: { amount: 45, unit: 'days' as const }, next: 'e' }, e: send() };
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Started Checkout' }, quick))).toBe('abandoned_checkout');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Added to Cart' }, quick))).toBe('abandoned_checkout');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Viewed Product' }, quick))).toBe('browse_abandonment');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Placed Order' }, quick))).toBe('post_purchase');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Placed Order' }, slow))).toBe('win_back');
    expect(opportunityCoveredByFlow(flow({ type: 'list_joined', listId: 'l' }, quick))).toBe('welcome');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Subscribed to Newsletter' }, quick))).toBe('welcome');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Received Email' }, slow))).toBe('unengaged_subscribers');
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Custom Thing' }, quick))).toBeNull();
    // A flow that never emails covers nothing, whatever its trigger.
    expect(opportunityCoveredByFlow(flow({ type: 'event', metric: 'Started Checkout' }, { u: { type: 'update_profile', set: {}, next: null } }))).toBeNull();
  });
});

describe('assessRevenueOpportunities', () => {
  it('sizes open opportunities with explicit, labelled scenario arithmetic', () => {
    const r = assessRevenueOpportunities(facts());
    const ab = byKey(r, 'abandoned_checkout');
    expect(ab.state).toBe('open');
    expect(ab.valueAtStake).toEqual({ amount: 60_000, currency: 'USD' });
    expect(ab.estimate).toMatchObject({ amount: 3_000, rate: 0.05, formula: 'abandoned checkout value × 5%' });
    expect(ab.action).toMatchObject({ kind: 'install_flow', libraryId: 'abandoned-cart' });
    expect(byKey(r, 'browse_abandonment').estimate?.amount).toBe(2_000); // 2,500 × 1% × 80
    expect(byKey(r, 'welcome').estimate?.amount).toBe(960); // 600 × 2% × 80
    expect(byKey(r, 'post_purchase').estimate?.amount).toBe(600); // 250 × 3% × 80
    expect(byKey(r, 'win_back').estimate?.amount).toBe(240); // 300 × 1% × 80
    expect(byKey(r, 'dormant_subscribers').estimate?.amount).toBe(400); // 2,000 × 0.20
    expect(byKey(r, 'unengaged_subscribers')).toMatchObject({ state: 'open', category: 'risk', estimate: null });
    expect(r.totals.openEstimate).toBe(3_000 + 2_000 + 960 + 600 + 240 + 400);
    expect(r.totals.open).toBe(7);
  });

  it('ranks by estimated value, with data gaps first and covered or thin opportunities last', () => {
    const r = assessRevenueOpportunities(facts({ tracking: { viewedProduct30d: 0, startedCheckout30d: 0 }, postPurchase: { firstTimeBuyersReachable: 3 } }));
    const keys = r.opportunities.map((o) => o.key);
    expect(keys[0]).toBe('tracking_gap');
    expect(keys.slice(1, 3)).toEqual(['abandoned_checkout', 'browse_abandonment']);
    expect(keys.at(-1)).toBe('post_purchase');
    expect(byKey(r, 'post_purchase')).toMatchObject({ state: 'insufficient_data', estimate: null });
  });

  it('replaces the scenario with measured results once a live flow covers the opportunity', () => {
    const cart = { id: 'f1', name: 'Abandoned cart', definition: flow({ type: 'event', metric: 'Started Checkout' }, { e: send() }) };
    const r = assessRevenueOpportunities(facts({
      liveFlows: [cart],
      flowResults: [{ flowId: 'f1', attributedRevenue: 4_321.5, attributedOrders: 41, sent: 900 }, { flowId: 'other', attributedRevenue: 99, attributedOrders: 1, sent: 9 }],
    }));
    const ab = byKey(r, 'abandoned_checkout');
    expect(ab).toMatchObject({ state: 'covered', estimate: null, action: null, coveredBy: [{ id: 'f1', name: 'Abandoned cart' }] });
    expect(ab.realized).toEqual({ amount: 4_321.5, currency: 'USD', orders: 41, windowDays: 30 });
    expect(r.totals.realized).toBe(4_321.5);
    expect(r.totals.openEstimate).toBe(2_000 + 960 + 600 + 240 + 400);
  });

  it('never invents money without a basis', () => {
    const r = assessRevenueOpportunities(facts({
      orders: { count30d: 0, count90d: 0, revenue90d: 0 },
      campaigns: { recipients90d: 100, attributedRevenue90d: 50 },
    }));
    for (const k of ['browse_abandonment', 'welcome', 'post_purchase', 'win_back', 'dormant_subscribers'] as const) {
      expect(byKey(r, k).estimate).toBeNull();
    }
    expect(byKey(r, 'abandoned_checkout').estimate?.amount).toBe(3_000); // checkout value is itself a fact
  });

  it('asks for a store connection before anything commerce-derived', () => {
    const r = assessRevenueOpportunities(facts({ commerce: { connected: false, healthy: false } }));
    expect(r.opportunities[0]).toMatchObject({ key: 'tracking_gap', state: 'open', title: 'Connect your Shopify store', action: { kind: 'open_integrations' } });
  });

  it('only flags dormant and unengaged audiences that are a material share', () => {
    const r = assessRevenueOpportunities(facts({ dormant: { notMailedReachable: 400 }, unengaged: { mailedReachable: 8_000, unengagedReachable: 300 } }));
    expect(byKey(r, 'dormant_subscribers').state).toBe('insufficient_data'); // 4% of reachable
    expect(byKey(r, 'unengaged_subscribers').state).toBe('insufficient_data'); // 3.75%
  });
});
