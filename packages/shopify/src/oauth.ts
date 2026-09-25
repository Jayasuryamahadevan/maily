import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FetchLike } from './graphql.js';

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** Reject anything but a canonical myshopify domain: the shop param is attacker-controlled and ends up in URLs we fetch (SSRF). */
export function isValidShopDomain(shop: unknown): shop is string {
  return typeof shop === 'string' && SHOP_RE.test(shop);
}

export interface InstallUrlInput {
  shop: string;
  apiKey: string;
  scopes: string[];
  redirectUri: string;
  state: string;
}

/**
 * Authorization-code grant URL. No `grant_options[]=per-user`, so Shopify issues an
 * offline token: background sync must keep working when no staff member is logged in.
 */
export function buildInstallUrl(i: InstallUrlInput): string {
  if (!isValidShopDomain(i.shop)) throw new Error(`invalid shop domain: ${i.shop}`);
  const p = new URLSearchParams({
    client_id: i.apiKey,
    scope: i.scopes.join(','),
    redirect_uri: i.redirectUri,
    state: i.state,
  });
  return `https://${i.shop}/admin/oauth/authorize?${p.toString()}`;
}

/**
 * Shopify OAuth/app-proxy style HMAC: drop `hmac` (and legacy `signature`), sort keys,
 * join `k=v` with `&` (array values joined as `["a","b"]` per Shopify), HMAC-SHA256 hex.
 */
export function verifyOAuthHmac(query: Record<string, string | string[] | undefined>, secret: string): boolean {
  const provided = query.hmac;
  if (typeof provided !== 'string' || !/^[0-9a-f]+$/i.test(provided)) return false;
  const message = Object.keys(query)
    .filter((k) => k !== 'hmac' && k !== 'signature' && query[k] !== undefined)
    .sort()
    .map((k) => {
      const v = query[k]!;
      const val = Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(', ')}]` : v;
      return `${k}=${val}`;
    })
    .join('&');
  const expected = createHmac('sha256', secret).update(message).digest();
  const got = Buffer.from(provided, 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export interface ExchangeInput {
  shop: string;
  code: string;
  apiKey: string;
  apiSecret: string;
  fetchImpl?: FetchLike;
}

export async function exchangeCodeForToken(i: ExchangeInput): Promise<{ accessToken: string; scopes: string[] }> {
  if (!isValidShopDomain(i.shop)) throw new Error(`invalid shop domain: ${i.shop}`);
  const f = i.fetchImpl ?? fetch;
  const res = await f(`https://${i.shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: i.apiKey, client_secret: i.apiSecret, code: i.code }),
  });
  if (!res.ok) throw new Error(`Shopify token exchange failed: HTTP ${res.status}`);
  const body = (await res.json()) as { access_token?: string; scope?: string };
  if (!body.access_token) throw new Error('Shopify token exchange returned no access_token');
  return { accessToken: body.access_token, scopes: splitScopes(body.scope ?? '') };
}

function splitScopes(s: string): string[] {
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

/**
 * Shopify implies read_X when write_X is granted and returns only the write scope,
 * so a naive includes() check would wrongly demand re-auth.
 */
export function hasRequiredScopes(granted: string[] | string, required: string[]): boolean {
  const g = new Set(typeof granted === 'string' ? splitScopes(granted) : granted);
  return required.every((r) => {
    if (g.has(r)) return true;
    const m = /^read_(.+)$/.exec(r);
    if (m && g.has(`write_${m[1]}`)) return true;
    const u = /^unauthenticated_read_(.+)$/.exec(r);
    return !!u && g.has(`unauthenticated_write_${u[1]}`);
  });
}
