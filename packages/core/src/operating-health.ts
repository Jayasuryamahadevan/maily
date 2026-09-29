/**
 * A compact, deterministic view of the conditions marketers need before they scale email.
 *
 * This is intentionally an operating brief, not a send decision: campaign and per-recipient
 * preflight remain the authority for every message. It combines only durable facts so the UI and
 * an MCP agent can discuss the same evidence without either being able to change it.
 */

export type OperatingState = 'ready' | 'attention' | 'blocked';
export type OperatingCheckState = 'pass' | 'info' | 'attention' | 'block';
export type OperatingAreaKey = 'audience' | 'content' | 'campaigns' | 'automations' | 'deliverability' | 'commerce' | 'measurement';

export interface OperatingArea {
  key: OperatingAreaKey;
  label: string;
  state: OperatingCheckState;
  detail: string;
  /** A relative control-plane destination. It is advice, never an authorization to act. */
  href: string;
}

export interface MarketingOperatingFacts {
  reviewStatus: string;
  sendStatus: string;
  sendStatusReason?: string | null;
  postalAddressConfigured: boolean;
  subscribedProfiles: number;
  templateCount: number;
  verifiedDomainCount: number;
  campaigns: { drafts: number; pendingApproval: number; scheduled: number };
  automations: { liveFlows: number; failedRunsLast7Days: number };
  commerce: { configured: boolean; health?: 'healthy' | 'syncing' | 'attention' | 'disconnected' | null };
  measurement: { sentLast30Days: number; humanClicksLast30Days: number; attributedOrdersLast30Days: number; storeOrdersLast30Days: number | null };
}

export interface MarketingOperatingBrief {
  state: OperatingState;
  summary: string;
  blockers: number;
  needsAttention: number;
  areas: OperatingArea[];
}

const plural = (n: number, singular: string, pluralWord = `${singular}s`) => `${n} ${n === 1 ? singular : pluralWord}`;

function area(key: OperatingAreaKey, label: string, state: OperatingCheckState, detail: string, href: string): OperatingArea {
  return { key, label, state, detail, href };
}

/**
 * Produces operational guidance from already-collected facts. Absence of optional capabilities
 * (Shopify, flows, prior sends) is information, not an error: a new or lifecycle-light brand can
 * still run compliant campaigns. A failed send control or a compliance prerequisite is different
 * and is elevated accordingly.
 */
export function assessMarketingOperatingHealth(facts: MarketingOperatingFacts): MarketingOperatingBrief {
  const areas: OperatingArea[] = [];

  if (facts.subscribedProfiles === 0) {
    areas.push(area('audience', 'Audience', 'attention', 'No subscribed profiles are ready to receive marketing email. Importing contacts does not subscribe them; capture documented consent first.', '/profiles'));
  } else {
    areas.push(area('audience', 'Audience', 'pass', `${plural(facts.subscribedProfiles, 'subscribed profile')} can receive marketing email, subject to suppression and per-message checks.`, '/profiles'));
  }

  if (!facts.postalAddressConfigured) {
    areas.push(area('content', 'Content & sender', 'block', 'Add a postal address before marketing email. Relay campaign preflight blocks messages without it.', '/settings'));
  } else if (facts.verifiedDomainCount === 0) {
    areas.push(area('content', 'Content & sender', 'attention', 'No verified sending domain is available. Set up SPF, DKIM and DMARC before production campaigns.', '/deliverability#domains'));
  } else if (facts.templateCount === 0) {
    areas.push(area('content', 'Content & sender', 'attention', 'Sender details are ready, but there is no reusable template yet. Create and preview one before scheduling a campaign.', '/templates/new'));
  } else {
    areas.push(area('content', 'Content & sender', 'pass', `${plural(facts.templateCount, 'template')} and ${plural(facts.verifiedDomainCount, 'verified sending domain')} are available. Campaign preflight will still render and lint the selected content.`, '/templates'));
  }

  if (facts.campaigns.pendingApproval > 0) {
    areas.push(area('campaigns', 'Campaigns', 'attention', `${plural(facts.campaigns.pendingApproval, 'campaign')} awaits human approval. Review its current preflight before approving; drafts never send automatically.`, '/campaigns'));
  } else if (facts.campaigns.scheduled > 0) {
    areas.push(area('campaigns', 'Campaigns', 'pass', `${plural(facts.campaigns.scheduled, 'campaign')} is scheduled. Its audience and content versions stay pinned through dispatch.`, '/campaigns'));
  } else if (facts.campaigns.drafts > 0) {
    areas.push(area('campaigns', 'Campaigns', 'info', `${plural(facts.campaigns.drafts, 'draft')} is available. Run campaign preflight when it is ready for review.`, '/campaigns'));
  } else {
    areas.push(area('campaigns', 'Campaigns', 'info', 'No campaigns are awaiting review or scheduled. Create a draft when there is a deliberate send plan.', '/campaigns/new'));
  }

  if (facts.automations.failedRunsLast7Days > 0) {
    areas.push(area('automations', 'Automations', 'attention', `${plural(facts.automations.failedRunsLast7Days, 'flow run')} failed in the last 7 days. Inspect its trace before changing or expanding live automation.`, '/flows'));
  } else if (facts.automations.liveFlows > 0) {
    areas.push(area('automations', 'Automations', 'pass', `${plural(facts.automations.liveFlows, 'live flow')} has no failed run recorded in the last 7 days.`, '/flows'));
  } else {
    areas.push(area('automations', 'Automations', 'info', 'No flow is live. Automations are optional; draft and simulate one before activation when a lifecycle use case is ready.', '/flows'));
  }

  const sendProblem = facts.sendStatus === 'paused' || facts.sendStatus === 'under_review' || facts.reviewStatus !== 'approved';
  if (sendProblem) {
    const reason = facts.sendStatusReason ? ` ${facts.sendStatusReason}` : '';
    areas.push(area('deliverability', 'Deliverability', 'block', `Marketing sending is ${facts.sendStatus.replace('_', ' ')} and brand review is ${facts.reviewStatus}.${reason} Resolve the recorded evidence before sending.`, '/deliverability'));
  } else if (facts.sendStatus === 'throttled') {
    areas.push(area('deliverability', 'Deliverability', 'attention', `Sending is throttled${facts.sendStatusReason ? `: ${facts.sendStatusReason}` : ''}. Relay is reducing volume to protect reputation.`, '/deliverability'));
  } else if (facts.sendStatus === 'warming') {
    areas.push(area('deliverability', 'Deliverability', 'info', 'Sending is in domain warm-up. Relay applies a durable daily cap and ramps it gradually.', '/deliverability'));
  } else {
    areas.push(area('deliverability', 'Deliverability', 'pass', 'Sending is active. Circuit-breaker and capacity checks still run immediately before every provider hand-off.', '/deliverability'));
  }

  if (!facts.commerce.configured) {
    areas.push(area('commerce', 'Commerce data', 'info', 'No commerce source is connected. Email can still use first-party forms, imports and API events; store-wide attribution and store-event automations are unavailable.', '/integrations'));
  } else if (facts.commerce.health === 'healthy') {
    areas.push(area('commerce', 'Commerce data', 'pass', 'Shopify is connected, historically synced and recently reconciled. Commerce reports and store-driven flows have current evidence.', '/integrations'));
  } else if (facts.commerce.health === 'syncing') {
    areas.push(area('commerce', 'Commerce data', 'info', 'Shopify is connected and historical data is still syncing. Wait for completion before relying on full store history.', '/integrations'));
  } else {
    areas.push(area('commerce', 'Commerce data', 'attention', 'Shopify needs attention before relying on store reports or store-driven automations. Inspect the connection and reconciliation evidence.', '/integrations'));
  }

  const m = facts.measurement;
  if (m.sentLast30Days === 0) {
    areas.push(area('measurement', 'Measurement', 'info', 'No marketing email was sent in the last 30 days, so engagement and incremental-revenue trends are not available yet.', '/reports'));
  } else if (m.storeOrdersLast30Days !== null) {
    areas.push(area('measurement', 'Measurement', 'pass', `${plural(m.sentLast30Days, 'marketing message')} produced ${plural(m.humanClicksLast30Days, 'human click')} and ${plural(m.attributedOrdersLast30Days, 'attributed order')} against ${plural(m.storeOrdersLast30Days, 'store order')} in the last 30 days. Raw opens and bot clicks remain excluded by default.`, '/reports#attribution'));
  } else {
    areas.push(area('measurement', 'Measurement', 'info', `${plural(m.sentLast30Days, 'marketing message')} produced ${plural(m.humanClicksLast30Days, 'human click')} and ${plural(m.attributedOrdersLast30Days, 'attributed order')} in the last 30 days. Connect a commerce source to compare email claims with store-wide order truth.`, '/reports#attribution'));
  }

  const blockers = areas.filter((x) => x.state === 'block').length;
  const needsAttention = areas.filter((x) => x.state === 'attention').length;
  const state: OperatingState = blockers ? 'blocked' : needsAttention ? 'attention' : 'ready';
  const summary = blockers
    ? `${plural(blockers, 'operational blocker')} must be resolved before the next marketing send. Campaign preflight remains the final send gate.`
    : needsAttention
      ? `${plural(needsAttention, 'area')} needs attention before scaling. Campaign preflight remains the final send gate.`
      : 'Core marketing operations are ready. Campaign and per-recipient preflight still run before every send.';

  return { state, summary, blockers, needsAttention, areas };
}
