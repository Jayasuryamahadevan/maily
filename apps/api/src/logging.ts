/**
 * API log hygiene. Access logs must never carry a usable credential: signed link tokens live in
 * URL paths (`/u/<token>`, `/p/<token>`, `/t/c/<token>`, `/t/o/<token>.gif`, `/v/<token>`, `/v1/confirm/<token>`,
 * and any future token route), OAuth callbacks carry `code`/`state`/`hmac` in the query string,
 * and headers carry session cookies, CSRF tokens and API keys. Error details from Postgres can
 * quote row values (e.g. an email address in a unique-violation detail), so those are redacted too.
 */
import type { FastifyRequest } from 'fastify';
import { redactEmails } from '@relay/db';

const REDACTED = '[redacted]';

/**
 * `signToken()` output: base64url(JSON payload, so it starts `eyJ`) + "." + a 22-char base64url
 * MAC, optionally with a file extension (the open pixel's `.gif`).
 */
const SIGNED_TOKEN = /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{22}(\.[a-z]{2,4})?$/;
const HAS_EMAIL = /@|%40/i;
/** Path prefixes whose remainder is a bearer credential regardless of its shape. */
const TOKEN_PREFIXES = ['/u/', '/p/', '/t/c/', '/t/o/', '/v/', '/v1/confirm/'];
const SENSITIVE_QUERY = new Set(['token', 'code', 'state', 'hmac', 'signature', 'sig', 'key', 'api_key', 'apikey', 'secret', 'password', 'session', 'access_token', 'refresh_token', 'id_token', 'email']);

/** Returns `url` with credential-bearing path segments and query values replaced. */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q + 1);

  const prefix = TOKEN_PREFIXES.find((p) => path.startsWith(p) && path.length > p.length);
  const safePath = prefix
    ? `${prefix}${REDACTED}`
    // Signed tokens anywhere in the path (future token routes), and email addresses (e.g.
    // DELETE /suppressions/:email) — access logs must not become a contact list.
    : path.split('/').map((seg) => (SIGNED_TOKEN.test(seg) ? REDACTED : HAS_EMAIL.test(seg) ? '[email]' : seg)).join('/');

  if (!query) return safePath;
  const parts = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    let key = rawKey;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    if (eq === -1) return pair;
    if (SENSITIVE_QUERY.has(key.toLowerCase())) return `${rawKey}=${REDACTED}`;
    return HAS_EMAIL.test(pair.slice(eq + 1)) ? `${rawKey}=[email]` : pair;
  });
  return `${safePath}?${parts.join('&')}`;
}

/** Header/field paths pino must censor wherever they are logged. */
export const REDACT_PATHS = [
  'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-relay-csrf"]', 'req.headers["x-shopify-hmac-sha256"]',
  'res.headers["set-cookie"]', 'headers.authorization', 'headers.cookie', 'headers["set-cookie"]',
  '*.authorization', '*.cookie', '*.password', '*.secret', '*.apiKey', '*.api_key', '*.apiSecret', '*.accessToken',
  '*.access_token', '*.refreshToken', '*.privateKey', '*.token', '*.csrf',
];

/** Fastify's default request serializer, with the URL redacted. */
export function serializeRequest(req: FastifyRequest) {
  return {
    method: req.method,
    url: redactUrl(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket ? req.socket.remotePort : undefined,
  };
}

/** Error serializer: keeps type/code/stack for debugging, strips email addresses everywhere. */
export function serializeError(err: unknown) {
  if (!(err instanceof Error)) return { type: typeof err, message: redactEmails(String(err)), stack: '' };
  const e = err as Error & { code?: unknown; statusCode?: unknown; detail?: unknown; constraint?: unknown; table?: unknown };
  return {
    type: e.name,
    message: redactEmails(e.message),
    ...(e.code !== undefined ? { code: String(e.code) } : {}),
    ...(typeof e.statusCode === 'number' ? { statusCode: e.statusCode } : {}),
    ...(typeof e.constraint === 'string' ? { constraint: e.constraint } : {}),
    ...(typeof e.table === 'string' ? { table: e.table } : {}),
    // Postgres `detail` quotes row values; keep its shape for debugging but never the values.
    ...(typeof e.detail === 'string' ? { detail: redactEmails(e.detail).replace(/=\((.*)\)/g, '=([redacted])') } : {}),
    stack: e.stack ? redactEmails(e.stack) : '',
  };
}

export function loggerOptions(level: string) {
  return {
    level,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    serializers: { req: serializeRequest, err: serializeError },
  };
}
