/**
 * Request/response types for the Relay REST API v1.
 *
 * These mirror what the route handlers in apps/api/src/routes/*.ts actually return (row columns
 * pass through `camel()`, so snake_case columns arrive as camelCase). Where a handler returns a
 * whole table row, an index signature allows additive server changes without breaking callers.
 */
import type {
  Check, ConsentState, FlowDefinition, PropertyFilter, Role, SegmentGroup, SkipReason, BreakerVerdict, MarketingOperatingBrief,
  Opportunity, OpportunityKey, OpportunityReport,
} from '@relay/core';

export type { Check, FlowDefinition, SegmentGroup, SkipReason, Role, ConsentState, MarketingOperatingBrief, Opportunity, OpportunityKey };

// ---------- conventions ----------

/**
 * A list response. Cursor-paged endpoints always include `nextCursor`; small unpaged collections
 * (lists, segments, templates, domains, template versions) return only `data`.
 */
export interface Page<T> { data: T[]; nextCursor?: string | null }
export interface PageParams { limit?: number; cursor?: string }
export type Iso = string;

// ---------- auth ----------

export type SendStatus = 'active' | 'warming' | 'throttled' | 'paused' | 'under_review';
export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export type Principal =
  | { type: 'user'; userId: string }
  | { type: 'api_key'; keyId: string; brandId: string; scopes: string[]; isAgent: boolean };

export interface WhoamiBrand { id: string; name: string; slug: string; sendStatus: SendStatus; reviewStatus: ReviewStatus }

export interface Whoami {
  principal: Principal;
  /** Only for user sessions. */
  user?: { id: string; email: string; name: string | null; mfaEnabled: boolean; hasPasskey: boolean };
  csrfToken?: string;
  /** Only for user sessions: MFA is enabled but not yet passed in this session. */
  mfaPending?: boolean;
  isStaff: boolean;
  orgs: {
    /** `role` is null for API keys (they carry scopes, not a membership role). */
    id: string; name: string; kind: 'agency' | 'brand'; role: Role | null;
    brands: WhoamiBrand[];
  }[];
}

// ---------- brand ----------

export interface Brand {
  id: string; orgId: string; name: string; slug: string; timezone: string; currency: string;
  postalAddress: string | null; defaultFromName: string | null; defaultFromEmail: string | null; replyTo: string | null;
  reviewStatus: ReviewStatus; reviewNotes?: string | null;
  sendStatus: SendStatus; sendStatusReason: string | null; sendStatusChangedAt?: Iso | null; publicKey: string;
  settings: {
    quietHours: [number, number] | null;
    smartSendingHours: number;
    attribution: { touch: 'click' | 'click_or_human_open'; windowHours: number };
    doubleOptInDefault: boolean;
    dailySendLimit?: number;
    [k: string]: unknown;
  };
  createdAt: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}

export type BrandUpdate = Partial<Pick<Brand, 'name' | 'timezone' | 'currency' | 'postalAddress' | 'defaultFromName' | 'defaultFromEmail' | 'replyTo'>> & {
  settings?: Partial<Pick<Brand['settings'], 'quietHours' | 'smartSendingHours' | 'attribution' | 'doubleOptInDefault' | 'dailySendLimit'>>;
};

// ---------- integrations ----------

export type IntegrationHealthState = 'healthy' | 'syncing' | 'attention' | 'disconnected';
export type IntegrationCheckState = 'pass' | 'pending' | 'fail';

/** A non-sensitive summary of one connected data source. Tokens, scopes and raw payloads never appear here. */
export interface Integration {
  id: string;
  type: 'shopify' | string;
  status: 'connected' | 'disconnected' | 'error' | string;
  shop: string | null;
  connectedAt: Iso | null;
  backfill: { status: 'pending' | 'running' | 'completed' | 'error' | string; stage: string | null };
  lastWebhookAt: Iso | null;
  lastReconciliationAt: Iso | null;
  lastReconciliation: { checked?: number; startedAt?: Iso; completedAt?: Iso } | null;
  health: {
    state: IntegrationHealthState | string;
    summary: string;
    checks: { key: 'connection' | 'historical_sync' | 'reconciliation' | string; state: IntegrationCheckState | string; detail: string }[];
  } | null;
  error: string | null;
}

export interface IntegrationsResponse {
  data: Integration[];
  providers: { shopify: { configured: boolean } };
}

// ---------- profiles & events ----------

/** A profile row as returned by search and segment membership listings. */
export interface ProfileSummary {
  id: string; brandId?: string; email: string | null; phone: string | null; externalId: string | null;
  firstName: string | null; lastName: string | null; timezone: string | null; country: string | null;
  properties: Record<string, unknown>;
  emailConsent: ConsentState; consentSource: string | null; consentAt: Iso | null; consentIp?: string | null; consentConfirmedAt: Iso | null;
  mergedInto?: string | null;
  createdAt: Iso; updatedAt: Iso;
  [k: string]: unknown;
}

/** A single profile (get / upsert / segment preview sample), with suppression and memberships. */
export interface Profile extends ProfileSummary {
  suppression: { reason: string; createdAt: Iso } | null;
  lists: { id: string; name: string }[];
  segments: { id: string; name: string }[];
}

export interface ProfileUpsertResult extends Profile { created: boolean; mergedProfileId: string | null }
export interface ProfileErasure { privacyRequestId: string; status: 'pending' | string }

export interface ProfileUpsert {
  email?: string | null; externalId?: string | null; phone?: string | null; firstName?: string | null; lastName?: string | null;
  timezone?: string | null; country?: string | null; properties?: Record<string, unknown>;
  consent?: { state: 'subscribed' | 'unsubscribed'; source: string; ip?: string };
}

export interface TimelineItem {
  kind: 'event' | 'message';
  id: string;
  /** Event metric name, or message subject. */
  title: string;
  at: Iso;
  /** Event properties, or `{ status, skipReason, campaignId, flowId }` for a message. */
  detail: Record<string, unknown> | null;
  /** True for machine opens / bot clicks. */
  machine: boolean;
  source: string;
}

/** One recorded delivery decision (explain view). */
export interface MessageDecision {
  messageId: string;
  source: 'campaign' | 'flow' | 'test' | string;
  campaignId: string | null;
  campaignName: string | null;
  flowId: string | null;
  flowName: string | null;
  nodeId: string | null;
  subject: string | null;
  /** send / skip / defer from the decision; otherwise 'pending' (queued) or the message status. */
  outcome: 'send' | 'skip' | 'defer' | 'pending' | string;
  reason: SkipReason | string | null;
  deferredUntil: Iso | null;
  checks: Check[];
  status: string | null;
  decidedAt: Iso;
  sentAt: Iso | null;
}

/** A step of a flow run as shown in the explain view (raw worker trace). */
export interface ExplainRunStep { at: Iso; node: string | null; kind: string; note: string; detail: unknown }

/** A flow run as shown in the explain view. */
export interface ExplainFlowRun {
  id: string; flowId: string; flowName: string | null; flowVersion: number;
  status: 'active' | 'waiting' | 'waiting_event' | 'completed' | 'exited' | 'failed' | string;
  holdout: boolean;
  currentNode: string | null;
  nextRunAt: Iso | null;
  exitReason: string | null;
  startedAt: Iso; finishedAt: Iso | null;
  steps: ExplainRunStep[];
}

export interface FlowEntryRejection { flowId: string; flowName: string | null; at: Iso; reason: string; triggerEventId: string | null }

export interface ProfileExplanation {
  profile: Profile;
  decisions: MessageDecision[];
  flowRuns: ExplainFlowRun[];
  entryRejections: FlowEntryRejection[];
}

export interface ProfileRef { email?: string; externalId?: string; id?: string }
export interface TrackEvent {
  profile: ProfileRef; metric: string; properties?: Record<string, unknown>; value?: number;
  occurredAt?: Iso; idempotencyKey?: string;
}
/** `profileId` can be missing on a duplicate whose original event has since been erased. */
export interface TrackResult { eventId: string; profileId?: string; duplicate: boolean }
export interface TrackBatchResult { results: (({ ok: true } & TrackResult) | { ok: false; error: string })[] }

// ---------- lists & segments ----------

export interface List {
  id: string; brandId?: string; name: string; doubleOptIn: boolean;
  /** Present on list/get, not on create/update. */
  memberCount?: number;
  createdAt: Iso;
  [k: string]: unknown;
}
export interface ListMembersResult { added: number }

export interface Segment {
  id: string; brandId?: string; name: string; definition: SegmentGroup;
  memberCount: number; evalStatus: string; evalError?: string | null; lastFullEvalAt: Iso | null; lastEvalMs: number | null; timeRelative: boolean;
  version?: number; createdAt?: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}
export interface SegmentPreview { count: number; sample: Profile[]; ms: number }

// ---------- templates ----------

export type TemplateFormat = 'mjml' | 'html';
/** Template listing rows (no source). */
export interface TemplateSummary {
  id: string; brandId?: string; name: string; format: TemplateFormat;
  version: number; createdAt: Iso; updatedAt: Iso;
  [k: string]: unknown;
}
export interface Template extends TemplateSummary { source: string; textSource: string | null }
export interface TemplateVersion { version: number; format: TemplateFormat; createdBy: string | null; createdAt: Iso }
export interface TemplateCreate { name: string; format: TemplateFormat; source: string; textSource?: string | null }
export interface RenderRequest {
  templateId?: string; format?: TemplateFormat; source?: string; textSource?: string; profileId?: string; subject?: string;
}
/** `subject` is null unless a subject was supplied in the request. */
export interface RenderResult { html: string; text: string; subject: string | null; warnings: string[] }

// ---------- campaigns ----------

export type AudienceRef = { type: 'list' | 'segment'; id: string };
export type CampaignStatus =
  | 'draft' | 'pending_approval' | 'scheduled' | 'sending' | 'sent' | 'paused' | 'cancelled' | 'failed';

/** Drafts may be saved incomplete; preflight blocks scheduling until template, subject and audience are set. */
export interface CampaignCreate {
  name: string; templateId?: string | null; subject?: string; preheader?: string | null; fromName?: string | null; fromEmail?: string | null;
  /** Defaults to the brand's “Marketing emails” topic when omitted. */
  topicId?: string;
  audience?: { include: AudienceRef[]; exclude: AudienceRef[] };
  smartSendingHours?: number; holdoutPercent?: number;
}
export interface Campaign {
  id: string; brandId?: string; name: string; status: CampaignStatus | string;
  templateId: string | null; subject: string; preheader: string | null; fromName: string | null; fromEmail: string | null;
  topicId?: string | null;
  audience: { include: AudienceRef[]; exclude: AudienceRef[] };
  smartSendingHours: number; holdoutPercent: number;
  /** Alias of `scheduledAt`. */
  sendAt: Iso | null;
  scheduledAt?: Iso | null;
  sendStartedAt?: Iso | null;
  /** Alias of `sendFinishedAt`. */
  sentAt: Iso | null;
  recipientCount?: number | null;
  requestedBy?: string | null; approvedBy?: string | null; approvedAt?: Iso | null; createdBy?: string | null;
  /** Template version and segment versions pinned when the send was requested/approved. */
  templateVersion?: number | null; audienceVersions?: Record<string, number> | null;
  version?: number; createdAt: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}
export interface Preflight {
  audienceSize: number; suppressed: number; notSubscribed: number; estimatedSends: number;
  blocking: string[]; warnings: string[]; checks: Check[];
}
export interface TestSendResult { queued: number }
export interface HoldoutLift {
  treatedRate: number; holdoutRate: number; absoluteLift: number; relativeLift: number | null; z: number; significant: boolean;
}
export interface CampaignReport {
  recipients: number; sent: number; skipped: Partial<Record<SkipReason | 'unknown', number>>; delivered: number;
  hardBounces: number; softBounces: number; complaints: number; unsubscribes: number;
  humanOpens: number; machineOpens: number; humanClicks: number; botClicks: number; uniqueHumanClickers: number;
  revenue: number; orders: number; currency: string;
  holdout: { n: number; converted: number } | null; lift: HoldoutLift | null;
  linkClicks: { url: string; humanClicks: number; botClicks: number }[];
}

// ---------- flows ----------

export type FlowStatus = 'draft' | 'live' | 'paused' | 'archived';
export interface Flow {
  id: string; brandId?: string; name: string; status: FlowStatus | string; version: number;
  definition: FlowDefinition; triggerType?: string; triggerKey?: string | null; createdBy?: string | null;
  createdAt: Iso; updatedAt: Iso;
  [k: string]: unknown;
}
export interface FlowRunCounts { active: number; waiting: number; completed: number; exited: number; failed: number; total: number; [k: string]: number }
/** GET /flows/:id adds run counts and the time of the latest entry. */
export interface FlowDetail extends Flow { runCounts: FlowRunCounts; lastEnteredAt: Iso | null }
export interface FlowDeleteResult { ok: true; archived: boolean }
export interface FlowValidation { valid: boolean; errors: string[]; warnings: string[] }
export interface FlowSimulateRequest {
  profileId: string;
  triggerEvent?: { metric?: string; properties?: Record<string, unknown> };
}
export interface FlowDecision { outcome: 'send' | 'skip' | 'defer' | string; reason?: string | null; checks?: Check[] }
/** One step of a flow trace (simulation or a run's detail). */
export interface FlowTraceStep {
  at: Iso;
  nodeId: string | null;
  nodeType?: string;
  kind: 'enter' | 'wait' | 'wait_event' | 'goto' | 'send' | 'update' | 'exit' | 'reject' | string;
  note?: string | null;
  next?: string | null;
  until?: string | null;
  messageId?: string | null;
  /** On `send` steps: the preflight decision (never actually sent in a simulation). */
  decision?: FlowDecision | null;
}
export interface FlowSimulation {
  entered: boolean;
  /** Machine-readable reason when `entered` is false (e.g. reentry_once, profile_filter, trigger_metric_mismatch). */
  rejection: string | null;
  /** Simulations always take the treated path. */
  holdout: boolean;
  holdoutPercent: number;
  steps: FlowTraceStep[];
  notes: string[];
}
/** Row of GET /flows/:id/runs. `steps` is the number of trace steps. */
export interface FlowRun {
  id: string; flowId: string; flowName?: string; flowVersion: number; profileId: string; profileEmail: string | null;
  status: 'active' | 'waiting' | 'waiting_event' | 'completed' | 'exited' | 'failed' | string;
  holdout: boolean;
  currentNode: string | null;
  nextRunAt: Iso | null;
  exitReason: string | null;
  enteredAt: Iso; endedAt: Iso | null;
  steps: number;
}
export interface FlowRunMessage {
  id: string; nodeId: string | null; status: string; subject: string | null; skipReason: string | null; error: string | null;
  decision: (FlowDecision & Record<string, unknown>) | null; deferredUntil: Iso | null; createdAt: Iso; sentAt: Iso | null;
}
/** GET /flow-runs/:runId: the run with its full trace and message decisions. */
export interface FlowRunDetail extends Omit<FlowRun, 'steps'> { steps: FlowTraceStep[]; messages: FlowRunMessage[] }
export interface FlowNodeReport {
  nodeId: string; type: 'send_email' | string; label: string;
  /** Messages created at this node (sent + skipped + deferred + failed). */
  reached: number; sent: number; skipped: Record<string, number>; deferred: number; failed: number;
  delivered: number; humanClicks: number; botClicks: number; revenue: number; orders: number;
}
export interface FlowReport {
  days: number; currency: string; entered: number; holdoutPercent: number;
  nodes: FlowNodeReport[];
  totals: { sent: number; revenue: number; orders: number; humanClicks: number };
  treated: { n: number; converted: number };
  holdout: { n: number; converted: number } | null; lift: HoldoutLift | null;
}
export interface FlowExportTemplate { id: string; name: string; format: TemplateFormat; source: string; textSource?: string | null }
export interface FlowExport { relayFlow: 1; name: string; definition: FlowDefinition; templates: FlowExportTemplate[] }
export interface FlowImportResult extends Flow { imported: { templates: { sourceId: string; id: string; name: string }[] }; warnings: string[] }
/** Built-in flow template; POST it to /flows/import to use it. */
export interface FlowLibraryItem extends FlowExport {
  id: string; description: string; tags: string[];
  /** What a human must do before activating (e.g. confirm the trigger list). */
  requires: string[];
}
export interface FlowRunQuery { profileId?: string; status?: string; limit?: number; cursor?: string }

// ---------- deliverability ----------

export interface DeliverabilityDay {
  date: string; sent: number; delivered: number; hardBounces: number; complaints: number;
  bounceRate: number | null; complaintRate: number | null;
}
export interface ProviderStats {
  sent: number; delivered: number; hardBounces: number; complaints: number; humanOpens: number; machineOpens: number;
  deliveredRate: number | null; bounceRate: number | null; complaintRate: number | null;
}
export interface EnforcementAction {
  id: string; at: Iso; fromStatus: SendStatus | string; toStatus: SendStatus | string;
  /** Reasons joined with "; ". */
  reason: string; evidence: unknown; actor: string;
}
export interface Deliverability {
  sendStatus: SendStatus; sendStatusReason: string | null; sendStatusChangedAt: Iso | null;
  /** Verdict over the rolling 7-day `window` (not the `days` query). */
  breaker: BreakerVerdict;
  thresholds: Record<string, number>;
  window: { sent: number; hardBounces: number; complaints: number; policyBlocks: number; days: number };
  warmup: { day: number; dailyCap: number; sentToday: number } | null;
  /** Empty when nothing was sent in the period. */
  daily: DeliverabilityDay[];
  byProvider: Record<string, ProviderStats>;
  enforcement: EnforcementAction[];
  capacity: { day: string; reserved: number; limit: number | null; remaining: number | null };
}
export interface DeliverabilityResumeResult {
  sendStatus: SendStatus; previousStatus: SendStatus; enforcement: EnforcementAction; warning: string | null;
}
export interface DnsRecord { type: string; host: string; value: string; purpose: string; [k: string]: unknown }
export interface DomainCheck { name: string; pass: boolean; detail?: string; expected: string | null; found: string | null }
export interface Domain {
  id: string; domain: string; status: 'pending' | 'verified' | 'failed' | string;
  returnPathDomain: string | null; dkimSelector: string;
  dnsRecords: DnsRecord[]; checks: DomainCheck[]; dmarcPresent: boolean;
  verifiedAt: Iso | null; lastCheckedAt: Iso | null; warmupStartedAt: Iso | null; createdAt: Iso;
}
export interface DomainVerification { status: string; verified: boolean; dmarcPresent: boolean; checks: DomainCheck[] }
export interface Suppression { email: string; reason: string; source: string | null; createdAt: Iso }
export interface SuppressionQuery extends PageParams { q?: string; reason?: string }

// ---------- reports, billing, audit ----------

export interface OverviewDay {
  date: string; sent: number; delivered: number; humanClicks: number; botClicks: number; humanOpens: number; machineOpens: number;
  unsubscribes: number; complaints: number; revenue: number; orders: number;
}
export interface ReportOverview {
  days: number; from: string | null; to: string | null; currency: string;
  totals: Omit<OverviewDay, 'date'>;
  daily: OverviewDay[];
}
export interface AttributionModelResult {
  key: string; label: string; name: string;
  touch: 'click' | 'click_or_human_open' | 'any_open_or_click';
  windowHours: number; humanOnly: boolean;
  revenue: number; orders: number;
  /** The brand's own configured model. */
  isDefault: boolean;
  /** Counts machine opens and bot clicks (for comparison only). */
  isIndustryDefault: boolean;
}
export interface AttributionReport {
  days: number; currency: string;
  brandModel: { touch: 'click' | 'click_or_human_open'; windowHours: number };
  ordersConsidered: number; capped: boolean; notes: string[];
  models: AttributionModelResult[];
  shopifyTruth: { revenue: number; orders: number } | null;
}
export interface PlanTier { name: string; upTo: number | null; monthlyPriceCents: number }
export interface BillingForecast {
  method: string; messagedSoFar: number; daysElapsed: number; daysInMonth: number; projected: number;
  currentTier: PlanTier; projectedTier: PlanTier; willChangeTier: boolean;
}
export interface BillingUsage { period: string; messagedProfiles: number; forecast: BillingForecast }
export interface AuditActor {
  type: 'user' | 'agent' | 'api_key' | 'system' | 'staff' | 'unknown';
  id: string; isAgent: boolean;
  /** Human-readable label (member email, key name...), or null when unknown. */
  label: string | null;
  /** The raw actor string, e.g. `agent:<keyId>`. */
  raw: string;
}
export interface AuditEntry { id: string; at: Iso; actor: AuditActor; action: string; target: string | null; details: unknown; ip: string | null }
export interface AuditQuery extends PageParams { action?: string; actorType?: 'user' | 'agent' | 'api_key' | 'system' | 'staff' }

export type { PropertyFilter };

// ---------- revenue opportunities ----------

export interface OpportunityDismissal { reason: 'not_relevant' | 'handled_elsewhere' | 'later'; note: string | null; dismissedBy: string; dismissedAt: Iso; until: Iso | null }
export type PresentedOpportunity = Opportunity & { dismissal: OpportunityDismissal | null };
export interface OpportunitiesResponse {
  status: 'ready' | 'computing' | 'empty';
  computedAt: Iso | null;
  stale: boolean;
  refreshing: boolean;
  /** The planning-scenario rates behind every estimate. */
  scenarios: { key: OpportunityKey; rate: number; description: string }[];
  report: (Omit<OpportunityReport, 'opportunities' | 'totals'> & {
    totals: OpportunityReport['totals'] & { dismissed: number };
    opportunities: PresentedOpportunity[];
  }) | null;
}
export interface OpportunityHistoryPoint {
  day: string;
  computedAt: Iso;
  totals: OpportunityReport['totals'];
  byKey: Partial<Record<OpportunityKey, { state: string; estimate: number | null; realized: number | null; valueAtStake: number | null }>>;
}
export interface OrgOpportunityRow {
  brand: { id: string; name: string };
  currency: string;
  computedAt: Iso | null;
  openEstimate: number | null;
  realized: number | null;
  open: number | null;
  covered: number | null;
  top: { key: OpportunityKey; title: string; category: string; estimate: number | null; valueAtStake: number | null }[];
}
