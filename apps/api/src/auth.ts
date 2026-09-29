/**
 * Principal resolution and authorization.
 *
 *  - Cookie sessions for humans (opaque token; DB stores its SHA-256), CSRF header on mutations.
 *  - Bearer API keys (rk_live_<id>_<secret>) bound to one brand and a scope list; agent keys are
 *    flagged so the audit log attributes their actions to "agent:<keyId>".
 *  - `requireBrand()` is the single gate for brand-scoped routes: it checks membership/brand
 *    restriction/role scopes (users) or brand binding/scopes (keys).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {} from '@fastify/cookie';
import { ROLE_SCOPES, sha256, forbidden, RelayError, type Role, type Scope } from '@relay/core';
import { one, many, audit, consumeRateLimit } from '@relay/db';
import type { AppCtx } from './context.js';

export type Principal =
  | { type: 'user'; userId: string; email: string; isStaff: boolean; sessionId: string; csrf: string; mfaPassed: boolean; mfaEnabled: boolean }
  | { type: 'api_key'; keyId: string; brandId: string; scopes: string[]; isAgent: boolean };

declare module 'fastify' {
  interface FastifyRequest { principal: Principal | null }
}

export const SESSION_COOKIE = 'relay_session';
// Matched route patterns (not raw URLs, which dot-segments or encodings could dress up) of endpoints
// authorized by signed tokens or HMAC, or fully public; a session cookie is irrelevant to them.
const TOKEN_AUTHORIZED = new Set(['/u/*', '/p/*', '/t/o/*', '/t/c/*', '/v1/confirm/*', '/v1/track', '/v1/forms/:id/submit', '/v1/forms/:id/token',
  '/v1/forms/:id/embed.js', '/webhooks/shopify', '/webhooks/ses']);
const unauthorized = () => new RelayError('unauthorized', 'Authentication required', 401);

/** Failed bearer-key authentications tolerated per client IP per window before answering 429. */
export const FAILED_AUTH_MAX = 30;
export const FAILED_AUTH_WINDOW_S = 300;
const tooManyFailures = () => new RelayError('rate_limited', 'Too many failed authentication attempts. Please retry later.', 429);

export function actorOf(p: Principal): string {
  return p.type === 'user' ? `user:${p.userId}` : p.isAgent ? `agent:${p.keyId}` : `apikey:${p.keyId}`;
}

export function installAuth(app: FastifyInstance, ctx: AppCtx) {
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (req) => {
    req.principal = null;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      // Failed bearer authentications are limited per client IP: unknown or malformed keys never
      // reach the principal-keyed HTTP limiter (it runs after auth), so without this every guess was
      // unthrottled and even wrote to api_keys. A valid key is still accepted from an IP that is over
      // its failure budget, so one abusive client behind a shared egress IP (e.g. the MCP HTTP
      // server) cannot lock out everyone else; the over-budget client just gets 429 with no writes.
      const failSubject = `auth-fail:ip:${req.ip}`;
      const key = auth.slice(7).trim();
      const m = /^rk_(live|test)_([a-z0-9]{8,})_([A-Za-z0-9_-]{20,})$/.exec(key);
      // One read-only round trip: this IP's current failure count plus the (indexed) key match.
      const r = await one(ctx.sys.pool,
        `SELECT (SELECT hits FROM api_rate_limit_buckets WHERE subject = $1 AND window_seconds = $2
                   AND window_started_at = to_timestamp(floor(extract(epoch FROM clock_timestamp()) / $2) * $2)) AS fails,
                k.id, k.brand_id, k.scopes, k.is_agent, k.last_used_at
         FROM (SELECT 1) one_row
         LEFT JOIN api_keys k ON $3::text IS NOT NULL AND k.secret_hash = $3 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())`,
        [failSubject, FAILED_AUTH_WINDOW_S, m ? sha256(key) : null]);
      const row = r?.id ? r : null;
      if (!row) {
        if ((r?.fails ?? 0) >= FAILED_AUTH_MAX) throw tooManyFailures();
        await consumeRateLimit(ctx.sys.pool, failSubject, FAILED_AUTH_MAX, FAILED_AUTH_WINDOW_S);
        throw unauthorized();
      }
      // Only a verified key is ever written, and at most once a minute (not once per request).
      if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 60_000) {
        await ctx.sys.query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [row.id]);
      }
      req.principal = { type: 'api_key', keyId: row.id, brandId: row.brand_id, scopes: row.scopes, isAgent: row.is_agent };
      return;
    }
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) return;
    const s = await one(ctx.sys.pool,
      `SELECT s.id, s.csrf_token, s.mfa_passed, u.id AS user_id, u.email, (u.totp_secret_sealed IS NOT NULL AND u.mfa_required) AS mfa_enabled
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.expires_at > now()`, [sha256(token)]);
    if (!s) return;
    req.principal = {
      type: 'user', userId: s.user_id, email: s.email, sessionId: s.id, csrf: s.csrf_token, mfaPassed: s.mfa_passed,
      mfaEnabled: s.mfa_enabled, isStaff: ctx.cfg.staffEmails.includes(String(s.email).toLowerCase()),
    };
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    // These are authorized by signed tokens (or are public), never by the session, so an ambient
    // cookie (e.g. tracking host sharing the app's domain) must not turn them into CSRF failures.
    if (TOKEN_AUTHORIZED.has(req.routeOptions.url ?? '')) return;
    if (mutating && req.headers['x-relay-csrf'] !== s.csrf_token) {
      throw new RelayError('forbidden', 'Missing or invalid CSRF token (x-relay-csrf header)', 403);
    }
    // With MFA enabled, a session that hasn't passed the second factor can only finish MFA or log out.
    if (s.mfa_enabled && !s.mfa_passed && !/^\/v1\/auth\/(mfa\/totp\/verify|logout|whoami)/.test(req.url)) {
      throw new RelayError('mfa_required', 'Complete two-factor verification first', 401);
    }
  });
}

export function requirePrincipal(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}

export function requireUser(req: FastifyRequest) {
  const p = requirePrincipal(req);
  if (p.type !== 'user') throw forbidden('This endpoint requires a signed-in user, not an API key');
  return p;
}

export interface BrandAccess { brandId: string; orgId: string; role: Role | null; scopes: string[]; principal: Principal; actor: string }

/** Authorizes a brand-scoped request for `scope`. Throws 404 (not 403) for brands the caller can't see. */
export async function requireBrand(ctx: AppCtx, req: FastifyRequest, brandId: string, scope: Scope): Promise<BrandAccess> {
  const p = requirePrincipal(req);
  if (!/^[0-9a-f-]{36}$/i.test(brandId)) throw new RelayError('not_found', 'Brand not found', 404);
  const cacheKey = `${brandId}`;
  const cache = ((req as any)._brandAccess ??= new Map<string, Omit<BrandAccess, 'principal' | 'actor'>>());
  let a = cache.get(cacheKey);
  if (!a) {
    if (p.type === 'api_key') {
      if (p.brandId !== brandId) throw new RelayError('not_found', 'Brand not found', 404);
      const b = await one(ctx.sys.pool, `SELECT org_id FROM brands WHERE id = $1`, [brandId]);
      a = { brandId, orgId: b!.org_id, role: null, scopes: p.scopes };
    } else {
      const m = await one(ctx.sys.pool,
        `SELECT b.org_id, m.role, m.brand_ids FROM brands b JOIN memberships m ON m.org_id = b.org_id AND m.user_id = $2 WHERE b.id = $1`,
        [brandId, p.userId]);
      if (!m || (m.brand_ids && !m.brand_ids.includes(brandId))) {
        if (!p.isStaff) throw new RelayError('not_found', 'Brand not found', 404);
        // Staff get read-only support access; every use is audited (once per request).
        const b = await one(ctx.sys.pool, `SELECT org_id FROM brands WHERE id = $1`, [brandId]);
        if (!b) throw new RelayError('not_found', 'Brand not found', 404);
        a = { brandId, orgId: b.org_id, role: 'viewer', scopes: ROLE_SCOPES.viewer };
        await audit(ctx.sys.pool, { orgId: b.org_id, brandId, actor: `staff:${p.userId}`, action: 'staff.access', target: `${req.method} ${req.routeOptions.url ?? req.url.split('?')[0]}`, ip: req.ip });
      } else {
        a = { brandId, orgId: m.org_id, role: m.role, scopes: ROLE_SCOPES[m.role as Role] };
      }
    }
    cache.set(cacheKey, a);
  }
  if (!a.scopes.includes(scope)) throw forbidden(`Missing permission: ${scope}`);
  return { ...a, principal: p, actor: actorOf(p) };
}

export const ROLE_RANK: Role[] = ['viewer', 'analyst', 'marketer', 'admin', 'owner'];

/** Org-level authorization for users (agency portfolio, members, brand creation). */
export async function requireOrg(ctx: AppCtx, req: FastifyRequest, orgId: string, minRole: Role = 'viewer') {
  const p = requireUser(req);
  if (!/^[0-9a-f-]{36}$/i.test(orgId)) throw new RelayError('not_found', 'Organization not found', 404);
  const m = await one(ctx.sys.pool, `SELECT role, brand_ids FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, p.userId]);
  if (!m) throw new RelayError('not_found', 'Organization not found', 404);
  if (ROLE_RANK.indexOf(m.role) < ROLE_RANK.indexOf(minRole)) throw forbidden(`Requires ${minRole} role`);
  // Brand-restricted members only see their brands in org-wide views.
  const brands = await many(ctx.sys.pool, `SELECT id FROM brands WHERE org_id = $1`, [orgId]);
  const visible = brands.map((b) => b.id as string).filter((id) => !m.brand_ids || m.brand_ids.includes(id));
  // `restrictedTo` is the membership's own brand restriction (null = every brand, now and future).
  return { user: p, role: m.role as Role, brandIds: visible, restrictedTo: (m.brand_ids as string[] | null) ?? null, actor: actorOf(p) };
}
