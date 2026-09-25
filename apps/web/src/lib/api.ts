/**
 * Typed fetch wrapper for the Relay REST API (docs/API.md).
 *
 * - Paths are given without the `/api/v1` prefix: `api.get('/brands/b1/segments')`.
 * - Sends cookies, the CSRF header on mutating requests, and an Idempotency-Key on every POST.
 * - A 401 redirects to /login (preserving the current path), except on the auth pages themselves.
 * - Non-2xx responses throw `ApiError` whose `.message` is the API's human-readable message.
 */
import type { ApiErrorBody } from './types';

export const API_PREFIX = '/api/v1';

let csrfToken: string | null = null;
/** Set by SessionProvider whenever whoami/verify returns a token. */
export function setCsrfToken(token: string | null | undefined) { csrfToken = token ?? null; }

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** Override the generated Idempotency-Key (e.g. to make a retry of the same click safe). */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Don't redirect to /login on 401 (used by the session probe on public pages). */
  noAuthRedirect?: boolean;
  /** Raw request payload for bounded file uploads. Mutually exclusive with `body`. */
  rawBody?: BodyInit;
  contentType?: string;
}

export function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function buildUrl(path: string, query?: Query): string {
  const p = path.startsWith('/') ? path : `/${path}`;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return `${API_PREFIX}${p}${s ? `?${s}` : ''}`;
}

const AUTH_PAGES = ['/login', '/auth/verify'];

function redirectToLogin() {
  if (typeof window === 'undefined') return;
  const here = window.location.pathname;
  if (AUTH_PAGES.some((p) => here.startsWith(p))) return;
  const next = encodeURIComponent(here + window.location.search);
  window.location.assign(`/login?next=${next}`);
}

async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const mutating = method !== 'GET' && method !== 'HEAD';
  if (mutating && csrfToken) headers['x-relay-csrf'] = csrfToken;
  if (method === 'POST') headers['Idempotency-Key'] = opts.idempotencyKey ?? uuid();
  let body: BodyInit | undefined;
  if (opts.rawBody !== undefined) {
    headers['Content-Type'] = opts.contentType ?? 'application/octet-stream';
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  let res: Response;
  try {
    res = await fetch(buildUrl(path, opts.query), { method, headers, body, credentials: 'include', signal: opts.signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'network_error', 'Could not reach the Relay API. Check your connection and try again.');
  }

  if (res.status === 401 && !opts.noAuthRedirect) redirectToLogin();

  const text = await res.text();
  let json: unknown = undefined;
  if (text) {
    try { json = JSON.parse(text); } catch { json = undefined; }
  }

  if (!res.ok) {
    const err = (json as ApiErrorBody | undefined)?.error;
    const retry = res.headers.get('Retry-After');
    const fallback = res.status === 429
      ? `Rate limited. Try again${retry ? ` in ${retry}s` : ' shortly'}.`
      : `Request failed (${res.status}).`;
    throw new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? fallback, err?.details);
  }
  return json as T;
}

export const api = {
  get: <T>(path: string, opts?: Omit<RequestOptions, 'body'>) => request<T>('GET', path, opts),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>('POST', path, { ...opts, body }),
  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>('PATCH', path, { ...opts, body }),
  putRaw: <T>(path: string, rawBody: BodyInit, contentType: string, opts?: Omit<RequestOptions, 'body' | 'rawBody' | 'contentType'>) =>
    request<T>('PUT', path, { ...opts, rawBody, contentType }),
  del: <T = unknown>(path: string, opts?: RequestOptions) => request<T>('DELETE', path, opts),
};

/** Brand-scoped path helper: `bp(brandId, '/segments')` → `/brands/:brandId/segments`. */
export const bp = (brandId: string, path: string) => `/brands/${encodeURIComponent(brandId)}${path}`;

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return 'Something went wrong.';
}
