/**
 * Typed REST client for the Relay API v1 (docs/API.md).
 *
 * - Bearer API-key auth (or none, e.g. behind a same-origin proxy with cookies).
 * - Every POST gets an `Idempotency-Key` (random UUID) unless the caller provides one; the same
 *   key is reused across retries, so a retried POST can never create a duplicate.
 * - Retries 429/502/503/504 (and network failures on idempotent requests), honouring Retry-After.
 * - Non-2xx responses throw `RelayApiError { status, code, message, details }`.
 */
import type * as T from './types.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface RetryOptions {
  /** Max retries after the first attempt. Default 3. */
  maxRetries?: number;
  /** Base backoff when no Retry-After header is present. Default 500 ms (exponential, jittered). */
  baseDelayMs?: number;
  /** Upper bound for any single wait, including Retry-After. Default 30 s. */
  maxDelayMs?: number;
}

export interface RelayClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  userAgent?: string;
  retry?: RetryOptions;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export class RelayApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'RelayApiError';
  }
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Parses Retry-After (delta-seconds or HTTP-date) to milliseconds. */
export function parseRetryAfter(v: string | null, now = Date.now()): number | null {
  if (!v) return null;
  const s = Number(v.trim());
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}

/** Iterates every item across cursor pages. `fetchPage` receives the cursor for the next page. */
export async function* paginate<I>(
  fetchPage: (cursor: string | undefined) => Promise<T.Page<I>>,
  opts: { maxItems?: number } = {},
): AsyncGenerator<I, void, undefined> {
  let cursor: string | undefined;
  let n = 0;
  const seen = new Set<string>();
  for (;;) {
    const page = await fetchPage(cursor);
    for (const item of page.data) {
      if (opts.maxItems !== undefined && n >= opts.maxItems) return;
      n++;
      yield item;
    }
    if (!page.nextCursor || seen.has(page.nextCursor)) return;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export class RelayClient {
  readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: FetchLike;
  private readonly userAgent: string;
  private readonly retry: Required<RetryOptions>;
  private readonly extraHeaders: Record<string, string>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: RelayClientOptions) {
    if (!opts.baseUrl) throw new TypeError('RelayClient: baseUrl is required');
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? ((i, init) => fetch(i, init));
    this.userAgent = opts.userAgent ?? 'relay-sdk/0.1.0';
    this.retry = { maxRetries: 3, baseDelayMs: 500, maxDelayMs: 30_000, ...opts.retry };
    this.extraHeaders = opts.headers ?? {};
    this.sleep = opts.sleep ?? sleepReal;
  }

  /** Low-level request. Returns parsed JSON (or undefined for empty bodies). */
  async request<R>(method: string, path: string, o: RequestOptions = {}): Promise<R> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(o.query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.userAgent,
      ...this.extraHeaders,
      ...o.headers,
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const m = method.toUpperCase();
    if (m === 'POST') headers['idempotency-key'] = o.idempotencyKey ?? crypto.randomUUID();
    else if (o.idempotencyKey) headers['idempotency-key'] = o.idempotencyKey;
    let body: string | undefined;
    if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    // Safe to retry: reads, and writes carrying an idempotency key. PATCH only on 429 (not processed).
    const replaySafe = m === 'GET' || m === 'HEAD' || m === 'DELETE' || m === 'PUT' || 'idempotency-key' in headers;

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), { method: m, headers, body, signal: o.signal });
      } catch (err) {
        if (o.signal?.aborted || !replaySafe || attempt >= this.retry.maxRetries) {
          throw new RelayApiError(0, 'network_error', `Request to ${m} ${path} failed: ${(err as Error)?.message ?? String(err)}`);
        }
        await this.sleep(this.backoff(attempt, null));
        continue;
      }
      if (res.ok) return (await readBody(res)) as R;
      const retryable = RETRY_STATUS.has(res.status) && (replaySafe || res.status === 429);
      if (retryable && attempt < this.retry.maxRetries) {
        await res.body?.cancel().catch(() => undefined);
        await this.sleep(this.backoff(attempt, parseRetryAfter(res.headers.get('retry-after'))));
        continue;
      }
      throw await toError(res);
    }
  }

  private backoff(attempt: number, retryAfterMs: number | null): number {
    const base = retryAfterMs ?? this.retry.baseDelayMs * 2 ** attempt * (0.5 + Math.random() / 2);
    return Math.min(this.retry.maxDelayMs, Math.max(0, base));
  }

  get<R>(path: string, query?: RequestOptions['query']) { return this.request<R>('GET', path, { query }); }
  post<R>(path: string, body?: unknown, o: Omit<RequestOptions, 'body'> = {}) { return this.request<R>('POST', path, { ...o, body }); }
  patch<R>(path: string, body: unknown) { return this.request<R>('PATCH', path, { body }); }
  del<R = unknown>(path: string) { return this.request<R>('DELETE', path); }

  /** Who is calling: user session or API key (with its brand and scopes). */
  whoami(): Promise<T.Whoami> { return this.get('/v1/auth/whoami'); }

  /** Brand-scoped resource groups. */
  brand(brandId: string): BrandClient { return new BrandClient(this, brandId); }

  /** Revenue opportunities across an organization's brands you can see (session auth; agency view). */
  orgOpportunities(orgId: string): Promise<{ data: T.OrgOpportunityRow[] }> { return this.get(`/v1/orgs/${enc(orgId)}/opportunities`); }

  /** Iterates all items of a paginated endpoint: `client.paginate((p) => brand.profiles.list(p))`. */
  paginate<I>(list: (p: T.PageParams) => Promise<T.Page<I>>, opts: { pageSize?: number; maxItems?: number } = {}) {
    return paginate<I>((cursor) => list({ limit: opts.pageSize ?? 50, cursor }), { maxItems: opts.maxItems });
  }
}

async function readBody(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('json') || /^[\s]*[{[]/.test(text)) {
    try { return JSON.parse(text); } catch { /* fall through */ }
  }
  return text;
}

async function toError(res: Response): Promise<RelayApiError> {
  let parsed: unknown;
  try { parsed = await readBody(res); } catch { parsed = undefined; }
  const e = (parsed && typeof parsed === 'object' && 'error' in parsed ? (parsed as { error: unknown }).error : null) as
    | { code?: unknown; message?: unknown; details?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : defaultCode(res.status);
  const message = typeof e?.message === 'string' ? e.message : `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
  return new RelayApiError(res.status, code, message, e?.details);
}

function defaultCode(status: number): string {
  switch (status) {
    case 400: case 422: return 'invalid_request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    case 409: return 'conflict';
    case 429: return 'rate_limited';
    default: return status >= 500 ? 'server_error' : `http_${status}`;
  }
}

const enc = encodeURIComponent;
type Q = RequestOptions['query'];
type Days = { days?: number };

/** All `/v1/brands/:brandId/...` routes. */
export class BrandClient {
  private readonly p: string;
  constructor(private readonly c: RelayClient, readonly brandId: string) {
    this.p = `/v1/brands/${enc(brandId)}`;
  }

  get = () => this.c.get<T.Brand>(this.p);
  update = (patch: T.BrandUpdate) => this.c.patch<T.Brand>(this.p, patch);

  /** Read-only cross-functional evidence; campaign preflight remains the final send gate. */
  readonly operations = {
    brief: () => this.c.get<T.MarketingOperatingBrief & { generatedAt: T.Iso }>(`${this.p}/operations/brief`),
  };

  /** Evidence-backed revenue opportunities (worker-computed snapshots). Advice only: acting on one means drafting a flow or campaign. */
  readonly opportunities = {
    get: () => this.c.get<T.OpportunitiesResponse>(`${this.p}/opportunities`),
    refresh: () => this.c.post<{ queued: boolean; alreadyQueued: boolean }>(`${this.p}/opportunities/refresh`),
    history: (q: Days = {}) => this.c.get<{ days: number; data: T.OpportunityHistoryPoint[] }>(`${this.p}/opportunities/history`, q as Q),
    dismiss: (key: T.OpportunityKey, body: { reason: T.OpportunityDismissal['reason']; note?: string; days?: number }) =>
      this.c.post<{ key: T.OpportunityKey; dismissal: T.OpportunityDismissal }>(`${this.p}/opportunities/${enc(key)}/dismiss`, body),
    restore: (key: T.OpportunityKey) => this.c.del<{ key: T.OpportunityKey; restored: boolean }>(`${this.p}/opportunities/${enc(key)}/dismiss`),
  };

  readonly profiles = {
    list: (q: T.PageParams & { q?: string } = {}) => this.c.get<T.Page<T.ProfileSummary>>(`${this.p}/profiles`, q as Q),
    search: (q: string, page: T.PageParams = {}) => this.c.get<T.Page<T.ProfileSummary>>(`${this.p}/profiles`, { ...page, q }),
    get: (id: string) => this.c.get<T.Profile>(`${this.p}/profiles/${enc(id)}`),
    upsert: (body: T.ProfileUpsert, o?: { idempotencyKey?: string }) => this.c.post<T.ProfileUpsertResult>(`${this.p}/profiles`, body, o),
    update: (id: string, patch: Partial<T.ProfileUpsert>) => this.c.patch<T.Profile>(`${this.p}/profiles/${enc(id)}`, patch),
    erase: (id: string) => this.c.del<T.ProfileErasure>(`${this.p}/profiles/${enc(id)}`),
    timeline: (id: string, q: T.PageParams = {}) => this.c.get<T.Page<T.TimelineItem>>(`${this.p}/profiles/${enc(id)}/timeline`, q as Q),
    explain: (id: string) => this.c.get<T.ProfileExplanation>(`${this.p}/profiles/${enc(id)}/explain`),
    unsubscribe: (id: string) => this.c.post<{ ok: true }>(`${this.p}/profiles/${enc(id)}/unsubscribe`),
    revertMerge: (mergeId: string) => this.c.post<{ ok: true }>(`${this.p}/profile-merges/${enc(mergeId)}/revert`),
  };

  readonly events = {
    track: (e: T.TrackEvent, o?: { idempotencyKey?: string }) =>
      this.c.post<T.TrackResult>(`${this.p}/events`, e, { idempotencyKey: o?.idempotencyKey ?? e.idempotencyKey }),
    batch: (events: T.TrackEvent[], o?: { idempotencyKey?: string }) => {
      if (events.length > 1000) throw new RangeError('events.batch accepts at most 1000 events');
      return this.c.post<T.TrackBatchResult>(`${this.p}/events/batch`, { events }, o);
    },
  };

  readonly lists = {
    list: (q: T.PageParams = {}) => this.c.get<T.Page<T.List>>(`${this.p}/lists`, q as Q),
    get: (id: string) => this.c.get<T.List>(`${this.p}/lists/${enc(id)}`),
    create: (body: { name: string; doubleOptIn?: boolean }) => this.c.post<T.List>(`${this.p}/lists`, body),
    update: (id: string, patch: { name?: string; doubleOptIn?: boolean }) => this.c.patch<T.List>(`${this.p}/lists/${enc(id)}`, patch),
    delete: (id: string) => this.c.del(`${this.p}/lists/${enc(id)}`),
    addMembers: (id: string, profileIds: string[]) => this.c.post<T.ListMembersResult>(`${this.p}/lists/${enc(id)}/members`, { profileIds }),
    removeMember: (id: string, profileId: string) => this.c.del(`${this.p}/lists/${enc(id)}/members/${enc(profileId)}`),
  };

  readonly segments = {
    list: (q: T.PageParams = {}) => this.c.get<T.Page<T.Segment>>(`${this.p}/segments`, q as Q),
    get: (id: string) => this.c.get<T.Segment>(`${this.p}/segments/${enc(id)}`),
    create: (body: { name: string; definition: T.SegmentGroup }) => this.c.post<T.Segment>(`${this.p}/segments`, body),
    update: (id: string, patch: { name?: string; definition?: T.SegmentGroup }) => this.c.patch<T.Segment>(`${this.p}/segments/${enc(id)}`, patch),
    delete: (id: string) => this.c.del(`${this.p}/segments/${enc(id)}`),
    preview: (definition: T.SegmentGroup) => this.c.post<T.SegmentPreview>(`${this.p}/segments/preview`, { definition }),
    members: (id: string, q: T.PageParams = {}) => this.c.get<T.Page<T.ProfileSummary>>(`${this.p}/segments/${enc(id)}/members`, q as Q),
  };

  readonly templates = {
    list: (q: T.PageParams = {}) => this.c.get<T.Page<T.TemplateSummary>>(`${this.p}/templates`, q as Q),
    get: (id: string) => this.c.get<T.Template>(`${this.p}/templates/${enc(id)}`),
    create: (body: T.TemplateCreate) => this.c.post<T.Template>(`${this.p}/templates`, body),
    update: (id: string, patch: Partial<T.TemplateCreate>) => this.c.patch<T.Template>(`${this.p}/templates/${enc(id)}`, patch),
    delete: (id: string) => this.c.del(`${this.p}/templates/${enc(id)}`),
    versions: (id: string) => this.c.get<T.Page<T.TemplateVersion>>(`${this.p}/templates/${enc(id)}/versions`),
    render: (body: T.RenderRequest) => this.c.post<T.RenderResult>(`${this.p}/templates/render`, body),
  };

  readonly campaigns = {
    list: (q: T.PageParams & { status?: string } = {}) => this.c.get<T.Page<T.Campaign>>(`${this.p}/campaigns`, q as Q),
    get: (id: string) => this.c.get<T.Campaign>(`${this.p}/campaigns/${enc(id)}`),
    create: (body: T.CampaignCreate) => this.c.post<T.Campaign>(`${this.p}/campaigns`, body),
    update: (id: string, patch: Partial<T.CampaignCreate>) => this.c.patch<T.Campaign>(`${this.p}/campaigns/${enc(id)}`, patch),
    delete: (id: string) => this.c.del(`${this.p}/campaigns/${enc(id)}`),
    preflight: (id: string) => this.c.post<T.Preflight>(`${this.p}/campaigns/${enc(id)}/preflight`),
    testSend: (id: string, emails: string[]) => {
      if (emails.length > 5) throw new RangeError('testSend accepts at most 5 addresses');
      return this.c.post<T.TestSendResult>(`${this.p}/campaigns/${enc(id)}/test-send`, { emails });
    },
    /** Without the `campaigns:send` scope the campaign becomes `pending_approval` (a human approves). */
    schedule: (id: string, body: { sendAt?: string } = {}) => this.c.post<T.Campaign>(`${this.p}/campaigns/${enc(id)}/schedule`, body),
    approve: (id: string) => this.c.post<T.Campaign>(`${this.p}/campaigns/${enc(id)}/approve`),
    /** Needs `campaigns:write` only: stopping mail is always allowed. */
    pause: (id: string) => this.c.post<T.Campaign>(`${this.p}/campaigns/${enc(id)}/pause`),
    /** Needs `campaigns:send` (releases real mail). */
    resume: (id: string) => this.c.post<T.Campaign>(`${this.p}/campaigns/${enc(id)}/resume`),
    /** Needs `campaigns:send`: cancelling is terminal and discards a human's schedule/approval. */
    cancel: (id: string) => this.c.post<T.Campaign>(`${this.p}/campaigns/${enc(id)}/cancel`),
    report: (id: string) => this.c.get<T.CampaignReport>(`${this.p}/campaigns/${enc(id)}/report`),
  };

  readonly flows = {
    list: (q: T.PageParams & { status?: string } = {}) => this.c.get<T.Page<T.Flow>>(`${this.p}/flows`, q as Q),
    get: (id: string) => this.c.get<T.FlowDetail>(`${this.p}/flows/${enc(id)}`),
    create: (body: { name: string; definition: T.FlowDefinition }) => this.c.post<T.Flow>(`${this.p}/flows`, body),
    update: (id: string, patch: { name?: string; definition?: T.FlowDefinition }) => this.c.patch<T.Flow>(`${this.p}/flows/${enc(id)}`, patch),
    /** Archives instead of deleting when the flow has runs. */
    delete: (id: string) => this.c.del<T.FlowDeleteResult>(`${this.p}/flows/${enc(id)}`),
    validate: (definition: unknown) => this.c.post<T.FlowValidation>(`${this.p}/flows/validate`, { definition }),
    simulate: (id: string, body: T.FlowSimulateRequest) => this.c.post<T.FlowSimulation>(`${this.p}/flows/${enc(id)}/simulate`, body),
    runs: (id: string, q: T.FlowRunQuery = {}) => this.c.get<T.Page<T.FlowRun>>(`${this.p}/flows/${enc(id)}/runs`, q as Q),
    run: (runId: string) => this.c.get<T.FlowRunDetail>(`${this.p}/flow-runs/${enc(runId)}`),
    report: (id: string, q: Days = {}) => this.c.get<T.FlowReport>(`${this.p}/flows/${enc(id)}/report`, q),
    export: (id: string) => this.c.get<T.FlowExport>(`${this.p}/flows/${enc(id)}/export`),
    import: (data: T.FlowExport) => this.c.post<T.FlowImportResult>(`${this.p}/flows/import`, data),
    library: () => this.c.get<T.Page<T.FlowLibraryItem>>(`${this.p}/flow-library`),
    /** Requires `flows:activate`. */
    activate: (id: string) => this.c.post<T.Flow>(`${this.p}/flows/${enc(id)}/activate`),
    pause: (id: string) => this.c.post<T.Flow>(`${this.p}/flows/${enc(id)}/pause`),
  };

  readonly deliverability = {
    get: (q: Days = {}) => this.c.get<T.Deliverability>(`${this.p}/deliverability`, q),
    /** Human sessions only; API keys get 403. */
    resume: (reason: string) => this.c.post<T.DeliverabilityResumeResult>(`${this.p}/deliverability/resume`, { reason }),
    domains: () => this.c.get<T.Page<T.Domain>>(`${this.p}/domains`),
    addDomain: (domain: string) => this.c.post<T.Domain>(`${this.p}/domains`, { domain }),
    verifyDomain: (id: string) => this.c.post<T.DomainVerification>(`${this.p}/domains/${enc(id)}/verify`),
  };

  readonly integrations = {
    list: () => this.c.get<T.IntegrationsResponse>(`${this.p}/integrations`),
    /** Queues one safe, deduplicated comparison of recent Shopify orders. Human UI only; MCP does not expose it. */
    reconcileShopify: () => this.c.post<{ status: 'queued' | 'already_queued' }>(`${this.p}/integrations/shopify/reconcile`),
  };

  readonly suppressions = {
    list: (q: T.SuppressionQuery = {}) => this.c.get<T.Page<T.Suppression>>(`${this.p}/suppressions`, q as Q),
    add: (email: string) => this.c.post<T.Suppression>(`${this.p}/suppressions`, { email, reason: 'manual' }),
    remove: (email: string) => this.c.del(`${this.p}/suppressions/${enc(email)}`),
  };

  readonly reports = {
    overview: (q: Days = {}) => this.c.get<T.ReportOverview>(`${this.p}/reports/overview`, q),
    attribution: (q: Days = {}) => this.c.get<T.AttributionReport>(`${this.p}/reports/attribution`, q),
  };

  readonly billing = {
    usage: () => this.c.get<T.BillingUsage>(`${this.p}/billing/usage`),
  };

  readonly audit = {
    list: (q: T.AuditQuery = {}) => this.c.get<T.Page<T.AuditEntry>>(`${this.p}/audit`, q as Q),
  };
}
