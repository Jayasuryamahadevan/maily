/**
 * Request/response types for the Relay REST API v1 (docs/API.md).
 *
 * Where docs/API.md names a shape exactly, it is reproduced here. Where the doc only describes
 * a response in prose (explain, simulate, flow report...), the type is our best reading of it and
 * extra fields are allowed so the client never breaks on additive server changes.
 */
import type {
  Check, ConsentState, FlowDefinition, PropertyFilter, Role, SegmentGroup, SkipReason, BreakerVerdict,
} from '@relay/core';

export type { Check, FlowDefinition, SegmentGroup, SkipReason, Role, ConsentState };

// ---------- conventions ----------

export interface Page<T> { data: T[]; nextCursor: string | null }
export interface PageParams { limit?: number; cursor?: string }
export type Iso = string;

// ---------- auth ----------

export type SendStatus = 'active' | 'warming' | 'throttled' | 'paused' | 'under_review';
export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export type Principal =
  | { type: 'user'; userId: string }
  | { type: 'api_key'; keyId: string; brandId: string; scopes: string[]; isAgent: boolean };

export interface Whoami {
  principal: Principal;
  user?: { id: string; email: string; name: string | null; mfaEnabled: boolean; hasPasskey: boolean };
  csrfToken?: string;
  isStaff: boolean;
  orgs: {
    id: string; name: string; kind: 'agency' | 'brand'; role: Role;
    brands: { id: string; name: string; slug: string; sendStatus: SendStatus; reviewStatus: ReviewStatus }[];
  }[];
}

// ---------- brand ----------

export interface Brand {
  id: string; orgId: string; name: string; slug: string; timezone: string; currency: string;
  postalAddress: string | null; defaultFromName: string | null; defaultFromEmail: string | null; replyTo: string | null;
  reviewStatus: ReviewStatus; sendStatus: SendStatus; sendStatusReason: string | null; publicKey: string;
  settings: {
    quietHours: [number, number] | null;
    smartSendingHours: number;
    attribution: { touch: 'click' | 'click_or_human_open'; windowHours: number };
    doubleOptInDefault: boolean;
  };
  createdAt: Iso;
}

// ---------- profiles & events ----------

export interface Profile {
  id: string; email: string | null; phone: string | null; externalId: string | null;
  firstName: string | null; lastName: string | null; timezone: string | null; country: string | null;
  properties: Record<string, unknown>;
  emailConsent: ConsentState; consentSource: string | null; consentAt: Iso | null; consentConfirmedAt: Iso | null;
  suppression: { reason: string; createdAt: Iso } | null;
  lists: { id: string; name: string }[];
  segments: { id: string; name: string }[];
  createdAt: Iso; updatedAt: Iso;
}

export interface ProfileUpsert {
  email?: string; externalId?: string; phone?: string; firstName?: string; lastName?: string;
  timezone?: string; country?: string; properties?: Record<string, unknown>;
  consent?: { state: 'subscribed' | 'unsubscribed'; source: string; ip?: string };
}

export interface TimelineItem {
  type: 'event' | 'message' | string;
  at: Iso;
  /** Event metric name, or message subject. */
  metric?: string;
  subject?: string;
  properties?: Record<string, unknown>;
  [k: string]: unknown;
}

/** One recorded delivery decision (docs/ARCHITECTURE.md §4). */
export interface MessageDecision {
  messageId: string;
  source: 'campaign' | 'flow' | string;
  campaignId?: string | null;
  campaignName?: string | null;
  flowId?: string | null;
  flowName?: string | null;
  nodeId?: string | null;
  subject?: string | null;
  outcome: 'send' | 'skip' | 'defer';
  reason?: SkipReason | string | null;
  deferredUntil?: Iso | null;
  checks: Check[];
  status?: string | null;
  decidedAt: Iso;
  [k: string]: unknown;
}

export interface FlowRunStep { at: Iso; node: string | null; kind: string; note?: string | null; [k: string]: unknown }

export interface FlowRun {
  id: string; flowId: string; flowName?: string | null; flowVersion?: number; profileId: string;
  status: 'active' | 'waiting' | 'completed' | 'exited' | 'failed' | string;
  holdout?: boolean;
  currentNode?: string | null;
  nextRunAt?: Iso | null;
  exitReason?: string | null;
  startedAt: Iso; endedAt?: Iso | null;
  steps?: FlowRunStep[];
  messages?: MessageDecision[];
  [k: string]: unknown;
}

export interface FlowEntryRejection { flowId: string; flowName?: string | null; at: Iso; reason: string; [k: string]: unknown }

export interface ProfileExplanation {
  profile?: Partial<Profile>;
  decisions: MessageDecision[];
  flowRuns: FlowRun[];
  entryRejections: FlowEntryRejection[];
  [k: string]: unknown;
}

export interface ProfileRef { email?: string; externalId?: string; id?: string }
export interface TrackEvent {
  profile: ProfileRef; metric: string; properties?: Record<string, unknown>; value?: number;
  occurredAt?: Iso; idempotencyKey?: string;
}
export interface TrackResult { eventId: string; profileId: string; duplicate: boolean }

// ---------- lists & segments ----------

export interface List { id: string; name: string; doubleOptIn: boolean; memberCount?: number; createdAt: Iso; [k: string]: unknown }

export interface Segment {
  id: string; name: string; definition: SegmentGroup;
  memberCount: number; evalStatus: string; lastFullEvalAt: Iso | null; lastEvalMs: number | null; timeRelative: boolean;
  createdAt?: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}
export interface SegmentPreview { count: number; sample: Profile[]; ms: number }

// ---------- templates ----------

export type TemplateFormat = 'mjml' | 'html';
export interface Template {
  id: string; name: string; format: TemplateFormat; source: string; textSource?: string | null;
  version?: number; createdAt?: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}
export interface TemplateCreate { name: string; format: TemplateFormat; source: string; textSource?: string }
export interface RenderRequest { templateId?: string; format?: TemplateFormat; source?: string; profileId?: string; subject?: string }
export interface RenderResult { html: string; text: string; subject: string; warnings: string[] }

// ---------- campaigns ----------

export type AudienceRef = { type: 'list' | 'segment'; id: string };
export type CampaignStatus =
  | 'draft' | 'pending_approval' | 'scheduled' | 'sending' | 'sent' | 'paused' | 'cancelled' | 'failed';

export interface CampaignCreate {
  name: string; templateId: string; subject: string; preheader?: string; fromName?: string; fromEmail?: string;
  audience: { include: AudienceRef[]; exclude: AudienceRef[] };
  smartSendingHours?: number; holdoutPercent?: number;
}
export interface Campaign extends CampaignCreate {
  id: string; status: CampaignStatus | string; sendAt?: Iso | null; createdAt?: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}
export interface Preflight {
  audienceSize: number; suppressed: number; notSubscribed: number; estimatedSends: number;
  blocking: string[]; warnings: string[]; checks: Check[];
}
export interface HoldoutLift {
  treatedRate: number; holdoutRate: number; absoluteLift: number; relativeLift: number | null; z: number; significant: boolean;
}
export interface CampaignReport {
  recipients: number; sent: number; skipped: Partial<Record<SkipReason, number>>; delivered: number;
  hardBounces: number; softBounces: number; complaints: number; unsubscribes: number;
  humanOpens: number; machineOpens: number; humanClicks: number; botClicks: number; uniqueHumanClickers: number;
  revenue: number; orders: number;
  holdout: { n: number; converted: number } | null; lift: HoldoutLift | null;
  linkClicks: { url: string; humanClicks: number; botClicks: number }[];
}

// ---------- flows ----------

export interface Flow {
  id: string; name: string; status: 'draft' | 'live' | 'paused' | 'archived' | string; version?: number;
  definition: FlowDefinition; createdAt?: Iso; updatedAt?: Iso;
  [k: string]: unknown;
}
export interface FlowValidation { valid: boolean; errors: string[] }
export interface FlowSimulateRequest {
  profileId: string;
  triggerEvent?: { metric?: string; properties?: Record<string, unknown>; occurredAt?: Iso };
}
export interface FlowSimulation {
  wouldEnter?: boolean;
  entryRejection?: string | null;
  holdout?: boolean;
  steps: FlowRunStep[];
  /** Messages that would have been sent (or skipped, with the decision). Never actually sent. */
  messages?: { nodeId: string; subject?: string; decision?: { outcome: string; reason?: string | null; checks?: Check[] } }[];
  [k: string]: unknown;
}
export interface FlowNodeReport {
  nodeId: string; type?: string; sends: number; skipped: Record<string, number>;
  humanClicks?: number; revenue?: number; [k: string]: unknown;
}
export interface FlowReport {
  days?: number; entered?: number; nodes: FlowNodeReport[]; revenue?: number;
  holdout?: { n: number; converted: number } | null; lift?: HoldoutLift | null;
  [k: string]: unknown;
}
export interface FlowExport { relayFlow: 1; name: string; definition: FlowDefinition; templates: TemplateCreate[] | Template[] }
export interface FlowLibraryItem { key: string; name: string; description?: string; definition: FlowDefinition; [k: string]: unknown }
export interface FlowRunQuery { profileId?: string; status?: string; limit?: number; cursor?: string }

// ---------- deliverability ----------

export interface DeliverabilityDay {
  date: string; sent: number; delivered: number; hardBounces: number; softBounces: number; complaints: number;
  [k: string]: unknown;
}
export interface EnforcementAction { at: Iso; action: string; reason: string; [k: string]: unknown }
export interface Deliverability {
  sendStatus: SendStatus; sendStatusReason: string | null;
  breaker: BreakerVerdict;
  warmup: { day: number; dailyCap: number; sentToday: number } | null;
  daily: DeliverabilityDay[];
  byProvider: Record<string, unknown>;
  enforcement: EnforcementAction[];
}
export interface DnsRecord { type: string; host: string; value: string; purpose: string }
export interface Domain { id: string; domain: string; status: string; dnsRecords?: DnsRecord[]; [k: string]: unknown }
export interface DomainVerification { status: string; checks: Check[] }
export interface Suppression { email: string; reason: string; createdAt: Iso; [k: string]: unknown }

// ---------- reports, billing, audit ----------

export type ReportOverview = Record<string, unknown>;
export interface AttributionReport {
  models?: { name: string; touch?: string; windowHours?: number; revenue: number; orders: number; [k: string]: unknown }[];
  shopifyTruth?: { revenue: number; orders: number } | null;
  [k: string]: unknown;
}
export interface BillingUsage { period: string; messagedProfiles: number; forecast: Record<string, unknown> }
export interface AuditEntry { id: string; at: Iso; actor: string; action: string; target?: string; details?: unknown; [k: string]: unknown }

export type { PropertyFilter };
