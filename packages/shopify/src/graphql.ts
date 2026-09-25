/**
 * Minimal Shopify GraphQL Admin API client.
 *
 * WHY custom instead of @shopify/shopify-api: no extra deps, and we need
 * explicit control over the leaky bucket so a large backfill for one shop
 * never trips THROTTLED storms (the bucket is per app+store).
 */

export const DEFAULT_API_VERSION = '2026-07';

export type FetchLike = typeof fetch;

export class ShopifyApiError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly details: unknown;
  constructor(message: string, o: { code: string; status?: number; retryable?: boolean; details?: unknown }) {
    super(message);
    this.name = 'ShopifyApiError';
    this.code = o.code;
    this.status = o.status;
    this.retryable = o.retryable ?? false;
    this.details = o.details;
  }
}

/** 401/403: token revoked or scopes removed. Callers should mark the integration disconnected. */
export class ShopifyAuthError extends ShopifyApiError {
  constructor(message: string, status = 401, details?: unknown) {
    super(message, { code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', status, retryable: false, details });
    this.name = 'ShopifyAuthError';
  }
}

export interface UserError {
  field?: string[] | null;
  message: string;
  code?: string | null;
}

/** Throw if a mutation payload returned userErrors (they arrive with HTTP 200 and no top-level `errors`). */
export function assertNoUserErrors(payload: { userErrors?: UserError[] | null } | null | undefined, op = 'mutation'): void {
  const errs = payload?.userErrors ?? [];
  if (errs.length > 0) {
    throw new ShopifyApiError(`${op} failed: ${errs.map((e) => e.message).join('; ')}`, {
      code: errs[0]?.code ?? 'USER_ERROR',
      retryable: false,
      details: errs,
    });
  }
}

export interface GraphQLClient {
  query<T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

export interface ShopifyGraphQLOptions {
  shop: string;
  accessToken: string;
  apiVersion?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  /** Injected for deterministic tests. */
  now?: () => number;
  random?: () => number;
}

interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

const DEFAULT_COST = 50;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ShopifyGraphQL implements GraphQLClient {
  readonly shop: string;
  readonly apiVersion: string;
  private readonly accessToken: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private throttle: (ThrottleStatus & { at: number }) | null = null;
  private readonly costByQuery = new Map<string, number>();

  constructor(o: ShopifyGraphQLOptions) {
    this.shop = o.shop;
    this.accessToken = o.accessToken;
    this.apiVersion = o.apiVersion ?? DEFAULT_API_VERSION;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? defaultSleep;
    this.maxRetries = o.maxRetries ?? 5;
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
  }

  get endpoint(): string {
    return `https://${this.shop}/admin/api/${this.apiVersion}/graphql.json`;
  }

  /** Estimated points available now, extrapolating the bucket refill since the last response. */
  estimatedAvailable(): number | null {
    if (!this.throttle) return null;
    const t = this.throttle;
    const elapsedS = (this.now() - t.at) / 1000;
    return Math.min(t.maximumAvailable, t.currentlyAvailable + elapsedS * t.restoreRate);
  }

  private async waitForBudget(query: string): Promise<void> {
    if (!this.throttle) return;
    const cost = Math.min(this.costByQuery.get(query) ?? DEFAULT_COST, this.throttle.maximumAvailable);
    const avail = this.estimatedAvailable() ?? Infinity;
    if (avail >= cost || this.throttle.restoreRate <= 0) return;
    await this.sleep(Math.ceil(((cost - avail) / this.throttle.restoreRate) * 1000));
  }

  private backoff(attempt: number): number {
    // Full jitter: spreads retries from many workers hitting the same shop.
    const cap = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
    return Math.floor(cap / 2 + this.random() * (cap / 2));
  }

  async query<T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.waitForBudget(query);
      let res: Response;
      try {
        res = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Shopify-Access-Token': this.accessToken,
          },
          body: JSON.stringify({ query, variables: variables ?? {} }),
        });
      } catch (err) {
        lastErr = new ShopifyApiError(`network error: ${(err as Error).message}`, { code: 'NETWORK', retryable: true, details: err });
        await this.sleep(this.backoff(attempt));
        continue;
      }

      if (res.status === 401 || res.status === 403) {
        throw new ShopifyAuthError(`Shopify rejected token for ${this.shop} (HTTP ${res.status})`, res.status, await safeText(res));
      }
      if (res.status === 429) {
        lastErr = new ShopifyApiError('HTTP 429', { code: 'THROTTLED', status: 429, retryable: true });
        const ra = Number(res.headers.get('Retry-After'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : this.backoff(attempt));
        continue;
      }
      if (res.status >= 500) {
        lastErr = new ShopifyApiError(`HTTP ${res.status}`, { code: 'SERVER_ERROR', status: res.status, retryable: true, details: await safeText(res) });
        await this.sleep(this.backoff(attempt));
        continue;
      }
      if (!res.ok) {
        throw new ShopifyApiError(`HTTP ${res.status}`, { code: 'HTTP_ERROR', status: res.status, details: await safeText(res) });
      }

      const body = (await res.json()) as {
        data?: T;
        errors?: { message: string; extensions?: { code?: string } }[];
        extensions?: { cost?: { requestedQueryCost?: number; actualQueryCost?: number; throttleStatus?: ThrottleStatus } };
      };
      const cost = body.extensions?.cost;
      if (cost?.throttleStatus) this.throttle = { ...cost.throttleStatus, at: this.now() };
      if (typeof cost?.requestedQueryCost === 'number') this.costByQuery.set(query, cost.requestedQueryCost);

      const errors = body.errors ?? [];
      if (errors.length > 0) {
        if (errors.some((e) => e.extensions?.code === 'THROTTLED')) {
          lastErr = new ShopifyApiError('THROTTLED', { code: 'THROTTLED', status: res.status, retryable: true, details: errors });
          // The proactive wait at the top of the loop sleeps until the bucket refills;
          // if we have no throttle info, fall back to backoff.
          if (!this.throttle) await this.sleep(this.backoff(attempt));
          continue;
        }
        const code = errors[0]?.extensions?.code ?? 'GRAPHQL_ERROR';
        if (code === 'ACCESS_DENIED') throw new ShopifyAuthError(errors.map((e) => e.message).join('; '), 403, errors);
        throw new ShopifyApiError(errors.map((e) => e.message).join('; '), { code, status: res.status, details: errors });
      }
      return body.data as T;
    }
    throw lastErr instanceof Error ? lastErr : new ShopifyApiError('retries exhausted', { code: 'RETRIES_EXHAUSTED', retryable: true });
  }
}

async function safeText(res: Response): Promise<string | undefined> {
  try {
    return await res.text();
  } catch {
    return undefined;
  }
}
