import { describe, expect, it } from 'vitest';
import { assessMarketingOperatingHealth, type MarketingOperatingFacts } from './operating-health.js';

const baseline: MarketingOperatingFacts = {
  reviewStatus: 'approved', sendStatus: 'active', postalAddressConfigured: true,
  subscribedProfiles: 120, templateCount: 2, verifiedDomainCount: 1,
  campaigns: { drafts: 0, pendingApproval: 0, scheduled: 0 },
  automations: { liveFlows: 1, failedRunsLast7Days: 0 },
  commerce: { configured: true, health: 'healthy' },
  measurement: { sentLast30Days: 500, humanClicksLast30Days: 20, attributedOrdersLast30Days: 4, storeOrdersLast30Days: 30 },
};

describe('assessMarketingOperatingHealth', () => {
  it('shows a ready cross-functional operating posture without treating optional automation as required', () => {
    const r = assessMarketingOperatingHealth(baseline);
    expect(r).toMatchObject({ state: 'ready', blockers: 0, needsAttention: 0 });
    expect(r.areas.map((x) => x.key)).toEqual(['audience', 'content', 'campaigns', 'automations', 'deliverability', 'commerce', 'measurement']);
    expect(r.areas.find((x) => x.key === 'commerce')).toMatchObject({ state: 'pass' });
  });

  it('elevates real sending/compliance blockers, not missing optional integrations', () => {
    const r = assessMarketingOperatingHealth({
      ...baseline,
      reviewStatus: 'pending', sendStatus: 'under_review', postalAddressConfigured: false,
      commerce: { configured: false }, automations: { liveFlows: 0, failedRunsLast7Days: 0 },
    });
    expect(r.state).toBe('blocked');
    expect(r.blockers).toBe(2);
    expect(r.areas.find((x) => x.key === 'commerce')).toMatchObject({ state: 'info' });
    expect(r.areas.find((x) => x.key === 'automations')).toMatchObject({ state: 'info' });
  });

  it('surfaces pending human approval, failed flow runs, sender setup and stale commerce as attention', () => {
    const r = assessMarketingOperatingHealth({
      ...baseline,
      verifiedDomainCount: 0,
      campaigns: { drafts: 1, pendingApproval: 2, scheduled: 0 },
      automations: { liveFlows: 2, failedRunsLast7Days: 3 },
      commerce: { configured: true, health: 'attention' },
      sendStatus: 'throttled',
    });
    expect(r).toMatchObject({ state: 'attention', blockers: 0, needsAttention: 5 });
    expect(r.areas.filter((x) => x.state === 'attention').map((x) => x.key))
      .toEqual(['content', 'campaigns', 'automations', 'deliverability', 'commerce']);
  });
});
