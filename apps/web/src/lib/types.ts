/**
 * API response types mirroring docs/API.md.
 *
 * Shapes marked `ASSUMED` are not fully specified by the contract; the UI treats every
 * assumed field defensively (optional → rendered as "—" with a reason).
 * The DSL types (SegmentGroup, FlowDefinition, …) mirror packages/core/src/segment.ts and flow.ts.
 */

// ---------- primitives ----------

export type Role = 'owner' | 'admin' | 'marketer' | 'analyst' | 'viewer';
export const ROLES: Role[] = ['owner', 'admin', 'marketer', 'analyst', 'viewer'];
export type SendStatus = 'active' | 'warming' | 'throttled' | 'paused' | 'under_review';
export type ReviewStatus = 'pending' | 'approved' | 'rejected';
export type OrgKind = 'agency' | 'brand';
export type ISODate = string;

export interface ApiErrorBody {
  error: {
    code: 'invalid_request' | 'not_found' | 'forbidden' | 'conflict' | 'unauthorized' | 'rate_limited' | 'blocked' | string;
    message: string;
    details?: unknown;
  };
}

export interface ListResponse<T> { data: T[]; nextCursor: string | null }

// ---------- scopes (mirror packages/core/src/scopes.ts) ----------

export const SCOPES = [
  'profiles:read', 'profiles:write',
  'events:write',
  'segments:read', 'segments:write',
  'lists:read', 'lists:write',
  'templates:read', 'templates:write',
  'campaigns:read', 'campaigns:write', 'campaigns:send',
  'flows:read', 'flows:write', 'flows:activate',
  'reports:read',
  'deliverability:read', 'deliverability:write',
  'settings:read', 'settings:write',
  'members:write',
  'data:export', 'data:erase',
] as const;
export type Scope = (typeof SCOPES)[number];
export const READ_SCOPES: Scope[] = ['profiles:read', 'segments:read', 'lists:read', 'templates:read', 'campaigns:read', 'flows:read', 'reports:read', 'deliverability:read', 'settings:read'];
/** Safe default for agent keys: read everything, draft content, never send or activate. */
export const AGENT_DEFAULT_SCOPES: Scope[] = [...READ_SCOPES, 'segments:write', 'templates:write', 'campaigns:write', 'flows:write'];

// ---------- auth ----------

export interface WhoamiBrand { id: string; name: string; slug: string; sendStatus: SendStatus; reviewStatus: ReviewStatus }
export interface WhoamiOrg { id: string; name: string; kind: OrgKind; role: Role; brands: WhoamiBrand[] }
export interface User { id: string; email: string; name: string | null; mfaEnabled: boolean; hasPasskey: boolean }
export interface Whoami {
  principal: { type: 'user'; userId: string } | { type: 'api_key'; keyId: string; brandId: string; scopes: string[]; isAgent: boolean };
  user?: User;
  csrfToken?: string;
  isStaff: boolean;
  orgs: WhoamiOrg[];
}
export interface VerifyResult { user: User; csrfToken: string; mfaRequired: boolean }
export interface PasskeyLoginOptions { challengeId: string; [k: string]: unknown }
export interface TotpSetup { otpauthUrl: string; secret: string }

// ---------- orgs, brands, members, keys ----------

export interface Org { id: string; name: string; kind: OrgKind; createdAt?: ISODate }

export interface BrandSettings {
  quietHours: [number, number] | null;
  smartSendingHours: number;
  attribution: { touch: 'click' | 'click_or_human_open'; windowHours: number };
  doubleOptInDefault: boolean;
  /** Hostnames whose links are kept on browser (pixel/track) events; other URLs are dropped. */
  storefrontHosts?: string[];
}
export interface Brand {
  id: string; orgId: string; name: string; slug: string; timezone: string; currency: string;
  postalAddress: string | null; defaultFromName: string | null; defaultFromEmail: string | null; replyTo: string | null;
  reviewStatus: ReviewStatus; sendStatus: SendStatus; sendStatusReason: string | null; publicKey: string;
  settings: BrandSettings; createdAt: ISODate;
}

/** ASSUMED: member row shape. */
export interface Member {
  userId: string; email: string; name?: string | null; role: Role; brandIds: string[] | null;
  createdAt?: ISODate; status?: 'active' | 'invited';
}

export interface Alert { level: 'info' | 'warn' | 'critical'; message: string }
export interface PortfolioRow {
  brand: { id: string; name: string; slug: string; sendStatus: SendStatus; reviewStatus: ReviewStatus };
  sent: number; deliveredRate: number | null; hardBounceRate: number | null; complaintRate: number | null;
  humanClickRate: number | null; botClickShare: number | null; attributedRevenue: number; currency: string;
  billableProfilesThisMonth: number; alerts: Alert[];
}

/** ASSUMED: API key row. */
export interface ApiKey {
  id: string; name: string; scopes: string[]; isAgent: boolean; prefix?: string;
  createdAt: ISODate; lastUsedAt?: ISODate | null; expiresAt?: ISODate | null; revokedAt?: ISODate | null;
}
export interface CreatedApiKey { key: ApiKey; secret: string }

// ---------- profiles & events ----------

export type ConsentState = 'subscribed' | 'unsubscribed' | 'never_subscribed';
export interface Profile {
  id: string; email: string | null; phone: string | null; externalId: string | null;
  firstName: string | null; lastName: string | null; timezone: string | null; country: string | null;
  properties: Record<string, unknown>;
  emailConsent: ConsentState; consentSource: string | null; consentAt: ISODate | null; consentConfirmedAt: ISODate | null;
  suppression: { reason: string; createdAt: ISODate } | null;
  lists?: { id: string; name: string }[]; segments?: { id: string; name: string }[];
  createdAt: ISODate; updatedAt: ISODate;
}

/** ASSUMED: timeline item (events + messages, newest first). */
export interface TimelineItem {
  kind: 'event' | 'message';
  id: string;
  at: ISODate;
  metric?: string;
  properties?: Record<string, unknown>;
  value?: number | null;
  isMachine?: boolean;
  machineReasons?: string[];
  subject?: string;
  status?: string;
  source?: MessageSource;
}

export interface Check { name: string; pass: boolean; detail?: string }
export type SkipReason =
  | 'no_email' | 'invalid_email' | 'suppressed' | 'not_subscribed' | 'brand_paused' | 'brand_not_approved'
  | 'domain_unverified' | 'dmarc_missing' | 'smart_sending' | 'holdout' | 'topic_unsubscribed' | 'topic_unavailable';

/** ASSUMED: identifies where a message came from. */
export interface MessageSource { type: 'campaign' | 'flow'; id: string; name?: string; nodeId?: string; nodeLabel?: string }

/** ASSUMED: explain response pieces. */
export interface MessageDecision {
  messageId: string;
  at: ISODate;
  source?: MessageSource;
  subject?: string | null;
  outcome: 'send' | 'skip' | 'defer';
  reason?: string | null;
  until?: ISODate | null;
  checks: Check[];
  deliveryStatus?: string | null;
}
export interface FlowTraceStep {
  at: ISODate;
  nodeId: string | null;
  nodeType?: string;
  kind: string; // exit | wait | wait_event | send | update | goto | enter | holdout ...
  note?: string | null;
  next?: string | null;
  until?: ISODate | null;
  messageId?: string | null;
  decision?: { outcome: 'send' | 'skip' | 'defer'; reason?: string | null; checks?: Check[] } | null;
}
export interface FlowRunTrace {
  id: string; flowId: string; flowName?: string; flowVersion?: number;
  status: string; enteredAt: ISODate; endedAt?: ISODate | null; exitReason?: string | null; holdout?: boolean;
  currentNode?: string | null; nextRunAt?: ISODate | null;
  steps: FlowTraceStep[];
}
export interface EntryRejection { at: ISODate; flowId: string; flowName?: string; reason: string; detail?: string | null }
export interface ExplainResponse { decisions: MessageDecision[]; flowRuns: FlowRunTrace[]; entryRejections: EntryRejection[] }

// ---------- lists & segments ----------

export interface List { id: string; name: string; doubleOptIn: boolean; memberCount?: number; createdAt?: ISODate }

export type FieldOp =
  | 'eq' | 'neq' | 'contains' | 'not_contains' | 'starts_with'
  | 'gt' | 'gte' | 'lt' | 'lte'
  | 'exists' | 'not_exists'
  | 'in' | 'not_in'
  | 'within_last_days' | 'more_than_days_ago';
export type Scalar = string | number | boolean | null;
export const PROFILE_FIELDS = [
  'email', 'phone', 'external_id', 'first_name', 'last_name',
  'email_consent', 'created_at', 'updated_at', 'timezone', 'country',
] as const;
export interface PropertyFilter { key: string; op: FieldOp; value?: Scalar | Scalar[] }
export interface ProfileCondition { type: 'profile'; field: string; op: FieldOp; value?: Scalar | Scalar[] }
export interface EventCondition {
  type: 'event'; metric: string; op: 'at_least' | 'at_most' | 'exactly' | 'none';
  count?: number; withinDays?: number; where?: PropertyFilter[]; humanOnly?: boolean;
}
export interface MembershipCondition { type: 'list' | 'segment'; id: string; in: boolean }
export type SegmentCondition = ProfileCondition | EventCondition | MembershipCondition;
export type SegmentNode = SegmentCondition | SegmentGroup;
export type SegmentGroup = { all: SegmentNode[] } | { any: SegmentNode[] } | { not: SegmentNode };
export const isGroup = (n: SegmentNode): n is SegmentGroup => 'all' in n || 'any' in n || 'not' in n;

export interface Segment {
  id: string; name: string; definition: SegmentGroup;
  memberCount: number | null; evalStatus: 'pending' | 'evaluating' | 'ready' | 'error' | string;
  lastFullEvalAt: ISODate | null; lastEvalMs: number | null; timeRelative: boolean;
  createdAt?: ISODate; updatedAt?: ISODate; evalError?: string | null;
}
export interface SegmentPreview { count: number; sample: Profile[]; ms: number }

// ---------- templates ----------

export type TemplateFormat = 'mjml' | 'html';
export interface Template {
  id: string; name: string; format: TemplateFormat; source: string; textSource?: string | null;
  version?: number; createdAt?: ISODate; updatedAt?: ISODate;
}
/** ASSUMED */
export interface TemplateVersion { id?: string; version: number; createdAt: ISODate; createdBy?: string | null; source?: string; format?: TemplateFormat }
export interface RenderResult { html: string; text: string; subject: string; warnings: string[] }

// ---------- recipient subscription preferences ----------

export interface SubscriptionTopic {
  id: string; name: string; description: string | null; defaultSubscribed: boolean;
  isDefault: boolean; status: 'active' | 'archived'; createdAt: ISODate; updatedAt?: ISODate;
  explicitPreferenceCount?: number; optedOutCount?: number;
}

// ---------- campaigns ----------

export type CampaignStatus = 'draft' | 'pending_approval' | 'scheduled' | 'sending' | 'sent' | 'paused' | 'cancelled' | 'failed';
export interface AudienceRef { type: 'list' | 'segment'; id: string }
export interface Campaign {
  id: string; name: string; status: CampaignStatus | string; templateId: string;
  topicId?: string | null;
  subject: string; preheader?: string | null; fromName?: string | null; fromEmail?: string | null;
  audience: { include: AudienceRef[]; exclude: AudienceRef[] };
  smartSendingHours?: number | null; holdoutPercent?: number | null;
  sendAt?: ISODate | null; sentAt?: ISODate | null; createdAt?: ISODate; updatedAt?: ISODate;
  recipientCount?: number | null; sendStartedAt?: ISODate | null; requestedBy?: string | null; approvedBy?: string | null; approvedAt?: ISODate | null;
}
export interface Preflight {
  audienceSize: number; suppressed: number; notSubscribed: number; estimatedSends: number;
  blocking: string[]; warnings: string[]; checks: Check[];
}
export interface HoldoutLift {
  treatedRate: number; holdoutRate: number; absoluteLift: number; relativeLift: number | null; z: number; significant: boolean;
}
export interface CampaignReport {
  recipients: number; sent: number; skipped: Record<string, number>; delivered: number;
  hardBounces: number; softBounces: number; complaints: number; unsubscribes: number;
  humanOpens: number; machineOpens: number; humanClicks: number; botClicks: number; uniqueHumanClickers: number;
  revenue: number; orders: number; currency?: string;
  holdout: { n: number; converted: number } | null; lift: HoldoutLift | null;
  linkClicks: { url: string; humanClicks: number; botClicks: number }[];
}

// ---------- flows ----------

export type DurationUnit = 'minutes' | 'hours' | 'days';
export interface Duration { amount: number; unit: DurationUnit }
export type FlowTrigger =
  | { type: 'event'; metric: string; where?: PropertyFilter[] }
  | { type: 'segment_entered'; segmentId: string }
  | { type: 'list_joined'; listId: string }
  | { type: 'api' };
export type DelayNode = { type: 'delay'; duration: Duration; next: string | null };
export type WaitNode = { type: 'wait_for_event'; metric: string; where?: PropertyFilter[]; timeout: Duration; onEvent: string | null; onTimeout: string | null };
export type ConditionNode = { type: 'condition'; condition: SegmentGroup; yes: string | null; no: string | null };
export type SplitNode = { type: 'split'; branches: { percent: number; next: string | null }[] };
export type SendEmailNode = { type: 'send_email'; templateId: string; subject: string; preheader?: string; topicId?: string; smartSendingHours?: number; next: string | null };
export type UpdateProfileNode = { type: 'update_profile'; set: Record<string, string | number | boolean | null>; next: string | null };
export type ExitNode = { type: 'exit' };
export type FlowNode = DelayNode | WaitNode | ConditionNode | SplitNode | SendEmailNode | UpdateProfileNode | ExitNode;
export type FlowNodeType = FlowNode['type'];
export interface ReentryPolicy { mode: 'once' | 'window' | 'always'; windowHours?: number }
export interface FlowDefinition {
  trigger: FlowTrigger;
  entry: string | null;
  nodes: Record<string, FlowNode>;
  profileFilter?: SegmentGroup;
  exitOn?: { metric: string; where?: PropertyFilter[] }[];
  reentry: ReentryPolicy;
  holdoutPercent?: number;
}
export type FlowStatus = 'draft' | 'live' | 'active' | 'paused' | string;
export interface Flow {
  id: string; name: string; status: FlowStatus; definition: FlowDefinition;
  version?: number; createdAt?: ISODate; updatedAt?: ISODate; activatedAt?: ISODate | null;
  /** GET /flows/:id only. `waiting` includes event waits. */
  runCounts?: { active: number; waiting: number; completed: number; exited: number; failed: number; total: number };
  lastEnteredAt?: ISODate | null;
  /** GET /flows/:id only: which template versions this flow version sends. */
  templateContent?: FlowTemplateContent;
}
export interface FlowTemplatePin { nodeId: string; templateId: string; pinnedVersion: number | null; latestVersion: number | null; stale: boolean }
/** Drafts are unpinned (`pinned: false`) and always use the latest template content. */
export interface FlowTemplateContent { flowVersion: number; pinned: boolean; stale: boolean; nodes: FlowTemplatePin[] }
export interface FlowRefreshResult extends Flow {
  refreshed: boolean;
  changes: { nodeId: string; from: number | null; to: number }[];
  templateContent: FlowTemplateContent;
}
export interface FlowValidateResult { valid: boolean; errors: (string | { path?: string; message: string })[]; warnings?: string[] }
/** ASSUMED: dry-run trace. */
export interface FlowSimulateResult {
  entered?: boolean;
  rejection?: string | null;
  holdout?: boolean;
  steps: FlowTraceStep[];
  [k: string]: unknown;
}
/** ASSUMED: per-node report. */
export interface FlowReportNode {
  nodeId: string; type?: FlowNodeType; label?: string;
  reached?: number; sent: number; skipped: Record<string, number>;
  delivered?: number; humanClicks: number; botClicks?: number; revenue: number; orders?: number;
  deferred?: number; failed?: number;
}
export interface FlowReport {
  days: number; entered?: number; currency?: string;
  nodes: FlowReportNode[];
  holdout: { n: number; converted: number } | null;
  treated?: { n: number; converted: number } | null;
  lift: HoldoutLift | null;
  holdoutPercent?: number;
  totals?: { sent: number; revenue: number; orders: number; humanClicks: number };
}
export interface FlowExport { relayFlow: 1; name: string; definition: FlowDefinition; templates: unknown[] }
/** ASSUMED */
export interface FlowLibraryItem { id: string; name: string; description?: string; definition: FlowDefinition; templates?: unknown[]; tags?: string[]; requires?: string[] }

// ---------- deliverability ----------

export interface BreakerThresholds {
  minVolume: number;
  complaintWarn: number; complaintPause: number;
  bounceWarn: number; bouncePause: number;
  blockPause: number;
}
/** Mirrors DEFAULT_BREAKER in packages/core/src/deliverability.ts; used only when the API omits thresholds. */
export const DEFAULT_BREAKER: BreakerThresholds = {
  minVolume: 200, complaintWarn: 0.0008, complaintPause: 0.002, bounceWarn: 0.02, bouncePause: 0.04, blockPause: 0.05,
};
export interface BreakerVerdict { state: 'ok' | 'throttle' | 'pause'; reasons: string[]; rates: { complaint: number; bounce: number; block: number } }
/** ASSUMED */
export interface DeliverabilityDay {
  date: string; sent: number; delivered?: number; hardBounces?: number; complaints?: number;
  bounceRate: number | null; complaintRate: number | null;
}
export type MailboxProvider = 'gmail' | 'microsoft' | 'yahoo' | 'apple' | 'other';
/** ASSUMED */
export interface ProviderStats {
  sent: number; delivered?: number; hardBounces?: number; complaints?: number;
  deliveredRate?: number | null; bounceRate?: number | null; complaintRate?: number | null;
  humanOpens?: number; machineOpens?: number;
}
/** ASSUMED */
export interface EnforcementAction {
  id: string; at: ISODate; fromStatus: SendStatus | null; toStatus: SendStatus;
  reason: string; evidence?: unknown; actor?: string | null;
}
export interface Deliverability {
  sendStatus: SendStatus; sendStatusReason: string | null;
  breaker: BreakerVerdict;
  /** ASSUMED optional: thresholds actually in force. Falls back to DEFAULT_BREAKER (labelled). */
  thresholds?: BreakerThresholds;
  /** ASSUMED optional: window the breaker evaluates. */
  window?: { sent: number; hardBounces: number; complaints: number; policyBlocks: number; days?: number };
  warmup: { day: number; dailyCap: number; sentToday: number } | null;
  daily: DeliverabilityDay[];
  byProvider: Partial<Record<MailboxProvider, ProviderStats>>;
  enforcement: EnforcementAction[];
  /** Today's hard send capacity. `limit` is null when it depends on a platform default the API can't see. */
  capacity?: { day: string; reserved: number; limit: number | null; remaining: number | null };
}
export interface DnsRecord { type: string; host: string; value: string; purpose: string }
export interface DomainCheck { name: string; pass: boolean; detail?: string; expected?: string; found?: string | null }
export interface Domain {
  id: string; domain: string; status: 'pending' | 'verified' | 'failed' | string;
  dnsRecords: DnsRecord[]; checks?: DomainCheck[]; verifiedAt?: ISODate | null; dmarcPresent?: boolean; lastCheckedAt?: ISODate | null;
  returnPathDomain?: string | null; dkimSelector?: string; createdAt?: ISODate;
}
export interface DomainVerifyResult { status: string; checks: DomainCheck[] }
export interface Suppression { email: string; reason: string; createdAt: ISODate; source?: string | null }

// ---------- forms ----------

export interface FormField { key: string; label: string; required?: boolean; type?: string }
export interface SignupForm {
  id: string; name: string; listId: string | null; doubleOptIn: boolean;
  fields?: FormField[]; successMessage?: string | null; consentText?: string | null;
  createdAt?: ISODate; submissions?: number;
}

// ---------- reports, billing, exports, audit ----------

/** ASSUMED */
export interface OverviewTotals {
  sent: number; delivered: number; humanClicks: number; botClicks?: number; revenue: number;
  unsubscribes: number; complaints: number; humanOpens?: number; machineOpens?: number; orders?: number;
}
export interface OverviewDay { date: string; sent?: number; delivered?: number; humanClicks?: number; revenue?: number; unsubscribes?: number; complaints?: number }
export interface OverviewReport { days: number; currency?: string; totals: OverviewTotals; daily: OverviewDay[] }

/** ASSUMED */
export interface AttributionModelResult {
  key: string; label: string; touch?: string; windowHours?: number; humanOnly?: boolean;
  revenue: number; orders: number; isDefault?: boolean; isIndustryDefault?: boolean;
}
export interface AttributionReport {
  days: number; currency?: string;
  models: AttributionModelResult[];
  shopifyTruth: { revenue: number; orders: number; emailTaggedRevenue?: number | null } | null;
  ordersConsidered?: number; capped?: boolean; notes?: string[];
}

export interface PlanTier { upTo: number | null; monthlyPriceCents: number; name: string }
export interface BillingForecast {
  method: string; messagedSoFar: number; daysElapsed: number; daysInMonth: number; projected: number;
  currentTier: PlanTier; projectedTier: PlanTier; willChangeTier: boolean;
}
export interface BillingUsage { period: string; messagedProfiles: number; forecast: BillingForecast }
/** ASSUMED */
export interface OrgBilling { period?: string; data: ({ brandId: string; name?: string; brandName?: string } & Partial<BillingUsage>)[] ; total?: number }

export type ExportKind = 'profiles' | 'messages' | 'events' | 'full';
/** ASSUMED */
export interface DataExport { id: string; kind: ExportKind; status: 'pending' | 'running' | 'ready' | 'completed' | 'failed' | string; createdAt: ISODate; completedAt?: ISODate | null; sizeBytes?: number | null; error?: string | null; rowCount?: number | null; requestedBy?: string | null }

/** ASSUMED */
export interface AuditEntry {
  id: string; at: ISODate; action: string;
  actor?: { type: string; id?: string; label?: string | null; isAgent?: boolean } | string | null;
  target?: string | null; details?: unknown; ip?: string | null;
}

/** ASSUMED */
export interface Integration {
  type: 'shopify' | string; status: 'connected' | 'disconnected' | 'error' | string; shop?: string | null;
  connectedAt?: ISODate | null;
  backfill?: { status: string; stage?: string | null; startedAt?: ISODate | null; completedAt?: ISODate | null; processed?: number; total?: number | null } | null;
  lastWebhookAt?: ISODate | null;
  lastReconciliationAt?: ISODate | null;
  lastReconciliation?: { checked?: number; missing?: number; repaired?: number; detail?: string } | null;
  /** Derived only from durable connection/backfill/reconciliation evidence. Webhook silence is not an error for a quiet store. */
  health?: {
    state: 'healthy' | 'syncing' | 'attention' | 'disconnected' | string;
    summary: string;
    checks: { key: 'connection' | 'historical_sync' | 'reconciliation' | string; state: 'pass' | 'pending' | 'fail' | string; detail: string }[];
  } | null;
  error?: string | null;
}

// ---------- marketing operating brief (GET /operations/brief) ----------

export type OperatingBriefState = 'ready' | 'attention' | 'blocked';
export type OperatingAreaState = 'pass' | 'info' | 'attention' | 'block';
export interface MarketingOperatingBrief {
  generatedAt: ISODate;
  state: OperatingBriefState;
  summary: string;
  blockers: number;
  needsAttention: number;
  areas: { key: 'audience' | 'content' | 'campaigns' | 'automations' | 'deliverability' | 'commerce' | 'measurement'; label: string; state: OperatingAreaState; detail: string; href: string }[];
}

// ---------- analytics dashboard (GET /brands/:id/reports/dashboard|leaderboard|decisions) ----------

export interface DateWindow { from: string; to: string; days: number }
export interface DashboardTotals {
  sent: number; delivered: number; hardBounces: number; softBounces: number; policyBlocks: number;
  complaints: number; unsubscribes: number; humanOpens: number; machineOpens: number; humanClicks: number; botClicks: number;
  recipients: number; received: number; uniqueHumanOpeners: number; uniqueHumanClickers: number;
  attributedRevenue: number; attributedOrders: number; storeRevenue: number | null; storeOrders: number | null;
  newSubscribers: number;
  deliveredRate: number | null; hardBounceRate: number | null; bounceRate: number | null; complaintRate: number | null;
  unsubscribeRate: number | null; humanOpenRate: number | null; humanClickRate: number | null;
  revenuePerRecipient: number | null; attributedShareOfStore: number | null; netSubscriberGrowth: number;
}
export interface DashboardDay {
  date: string; sent: number; delivered: number; hardBounces: number; complaints: number; unsubscribes: number;
  humanOpens: number; humanClicks: number; attributedRevenue: number; storeRevenue: number; newSubscribers: number;
}
export interface ChannelSplit { channel: 'campaign' | 'flow' | 'other'; sent: number; uniqueHumanClickers: number; attributedRevenue: number; attributedOrders: number }
export interface DashboardReport {
  range: DateWindow; previousRange: DateWindow; currency: string; subscribedNow: number;
  current: DashboardTotals; previous: DashboardTotals; daily: DashboardDay[]; channels: ChannelSplit[];
  definitions: Record<string, string>;
}
export interface LeaderRow {
  id: string; name: string; status: string; sent: number; uniqueHumanClickers: number;
  attributedRevenue: number; attributedOrders: number; humanClickRate: number | null;
}
export interface LeaderboardResponse { range: DateWindow; data: LeaderRow[]; nextCursor: string | null }
export interface DecisionReason { outcome: 'skipped' | 'deferred' | 'failed'; reason: string; total: number; campaign: number; flow: number; other: number }
export interface DecisionBreakdown {
  range: DateWindow;
  outcomes: { handedOff: number; skipped: number; deferred: number; failed: number; pending: number };
  reasons: DecisionReason[];
}

// ---------- platform staff console (GET /admin/*) ----------

export interface AdminOverview {
  orgs: number; brands: number; pendingReview: number;
  sendStatus: { paused: number; throttled: number; warming: number };
  deadJobs24h: number; stuckWebhooks: number;
  last7d: { sent: number; hardBounces: number; complaints: number; hardBounceRate: number | null; complaintRate: number | null };
  capacity: { day: string; limit: number; reserved: number; remaining: number; daily: { day: string; reserved: number }[] };
  thresholds: BreakerThresholds;
}
export interface AdminBrand {
  id: string; name: string; slug: string; createdAt: ISODate;
  org: { id: string; name: string; kind: OrgKind };
  reviewStatus: ReviewStatus; reviewNotes: string | null; sendStatus: SendStatus; sendStatusReason: string | null;
  hasPostalAddress: boolean; domainVerified: boolean; sent7d: number;
  reviewRequest: { website: string | null; businessDescription: string | null; listSources: string | null; expectedMonthlyVolume: number | null; submittedAt: string | null } | null;
}
export interface AdminLane { lane: 'realtime' | 'bulk' | 'maintenance'; queued: number; due: number; running: number; expiredLeases: number; dead24h: number; deadTotal: number; oldestDueSeconds: number | null }
export interface AdminQueues { lanes: AdminLane[]; deadByKind7d: { kind: string; count: number }[] }
export interface AdminDeadJob { id: string; lane: string; kind: string; brand: { id: string; name: string } | null; attempts: number; maxAttempts: number; lastError: string | null; createdAt: ISODate; finishedAt: ISODate }
export interface AdminWebhook { id: string; provider: string; topic: string; account: string; brand: { id: string; name: string } | null; status: 'stuck' | 'error'; error: string | null; receivedAt: ISODate }
export interface AdminWebhooks extends ListResponse<AdminWebhook> { summary: { provider: string; stuck: number; errors7d: number; oldestPendingSeconds: number | null }[] }
export interface AdminDeliverabilityRow {
  brand: { id: string; name: string }; org: { id: string; name: string };
  sendStatus: SendStatus; sendStatusReason: string | null; sendStatusChangedAt: ISODate;
  sent: number; deliveredRate: number | null; hardBounceRate: number | null; complaintRate: number | null; blockRate: number | null;
}
export interface AdminDeliverability extends ListResponse<AdminDeliverabilityRow> {
  days: number; thresholds: BreakerThresholds;
  recentEnforcement: { id: string; brand: { id: string; name: string }; fromStatus: string; toStatus: string; actor: string; reasons: string[]; at: ISODate }[];
}

// ---------- revenue opportunities (mirror packages/core/src/opportunities.ts) ----------

export type OpportunityKey =
  | 'tracking_gap' | 'abandoned_checkout' | 'browse_abandonment' | 'welcome'
  | 'post_purchase' | 'win_back' | 'dormant_subscribers' | 'unengaged_subscribers';
export type OpportunityCategory = 'revenue' | 'retention' | 'risk' | 'data';
export type OpportunityState = 'open' | 'covered' | 'insufficient_data';
export type DismissReason = 'not_relevant' | 'handled_elsewhere' | 'later';
export interface OpportunityMoney { amount: number; currency: string }
export interface OpportunityDismissal { reason: DismissReason; note: string | null; dismissedBy: string; dismissedAt: ISODate; until: ISODate | null }
export interface Opportunity {
  key: OpportunityKey;
  category: OpportunityCategory;
  state: OpportunityState;
  title: string;
  summary: string;
  evidence: { label: string; value: number; unit: 'count' | 'money' | 'percent' }[];
  valueAtStake: OpportunityMoney | null;
  estimate: (OpportunityMoney & { rate: number; basis: string; formula: string }) | null;
  realized: (OpportunityMoney & { orders: number; windowDays: number }) | null;
  coveredBy: { id: string; name: string }[];
  action: { kind: 'install_flow' | 'create_campaign' | 'open_integrations'; label: string; href: string; libraryId?: string } | null;
  dismissal: OpportunityDismissal | null;
}
export interface OpportunitiesResponse {
  status: 'ready' | 'computing' | 'empty';
  computedAt: ISODate | null;
  stale: boolean;
  refreshing: boolean;
  scenarios: { key: OpportunityKey; rate: number; description: string }[];
  report: {
    windowDays: number;
    currency: string;
    totals: { openEstimate: number; realized: number; open: number; covered: number; dismissed: number };
    opportunities: Opportunity[];
  } | null;
}
export interface OpportunityHistoryPoint {
  day: string;
  computedAt: ISODate;
  totals: { openEstimate: number; realized: number; open: number; covered: number };
  byKey: Partial<Record<OpportunityKey, { state: string; estimate: number | null; realized: number | null; valueAtStake: number | null }>>;
}
export interface OrgOpportunityRow {
  brand: { id: string; name: string };
  currency: string;
  computedAt: ISODate | null;
  openEstimate: number | null;
  realized: number | null;
  open: number | null;
  covered: number | null;
  top: { key: OpportunityKey; title: string; category: OpportunityCategory; estimate: number | null; valueAtStake: number | null }[];
}
