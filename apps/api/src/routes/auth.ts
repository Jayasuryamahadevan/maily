import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { randomToken, sha256, seal, unseal, RelayError, invalid } from '@relay/core';
import { one, many, enqueue, audit, consumeRateLimit } from '@relay/db';
import { generateSecret, generateURI, verify } from 'otplib';
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { route } from '../http.js';
import { requirePrincipal, requireUser, SESSION_COOKIE } from '../auth.js';
import type { AppCtx } from '../context.js';

const SESSION_DAYS = 14;
/** Magic links minted per email address (in addition to the per-IP route limit). */
export const LOGIN_LINKS_PER_15_MIN = 5;
export const LOGIN_LINKS_PER_DAY = 20;
const totpCode = z.string().regex(/^\d{6}$/);

export default async function authRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { sys, cfg } = ctx;

  async function startSession(reply: any, req: any, userId: string, mfaPassed: boolean) {
    const token = randomToken(32);
    const csrf = randomToken(24);
    await sys.query(
      `INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7))`,
      [sha256(token), userId, csrf, mfaPassed, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300), SESSION_DAYS]);
    await sys.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [userId]);
    reply.setCookie(SESSION_COOKIE, token, {
      path: '/', httpOnly: true, sameSite: 'lax', secure: cfg.secureCookies, maxAge: SESSION_DAYS * 86400,
    });
    return csrf;
  }

  const userJson = async (userId: string) => {
    const u = await one(sys.pool, `SELECT id, email, name, (totp_secret_sealed IS NOT NULL AND mfa_required) AS mfa_enabled,
      EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = users.id) AS has_passkey FROM users WHERE id = $1`, [userId]);
    return { id: u.id, email: u.email, name: u.name, mfaEnabled: u.mfa_enabled, hasPasskey: u.has_passkey };
  };

  route(app, {
    method: 'POST', url: '/v1/auth/login', summary: 'Email a magic sign-in link', public: true,
    body: z.object({ email: z.string().email().max(254) }),
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    const email = req.parsed.body.email.toLowerCase();
    // Per-address throttle on top of the per-IP route limit: rotating IPs must not turn this into a
    // mail bomb against one inbox. Durable (Postgres buckets, shared by every API replica) and keyed
    // by a hash so the bucket table holds no addresses. Over the limit the response is identical —
    // no link is minted or mailed, and nothing reveals whether the account exists.
    const subject = `login-email:${sha256(email)}`;
    const [burst, daily] = [
      await consumeRateLimit(sys.pool, `${subject}:15m`, LOGIN_LINKS_PER_15_MIN, 15 * 60),
      await consumeRateLimit(sys.pool, `${subject}:1d`, LOGIN_LINKS_PER_DAY, 86_400),
    ];
    if (!burst.allowed || !daily.allowed) {
      req.log.warn({ throttled: true }, 'magic-link request throttled for this address');
      reply.status(202);
      return { sent: true };
    }
    const token = randomToken(32);
    await sys.query(`INSERT INTO login_tokens (id, email, expires_at) VALUES ($1,$2, now() + interval '15 minutes')`, [sha256(token), email]);
    const link = `${cfg.webUrl}/auth/verify?token=${token}`;
    await enqueue(sys.pool, 'platform.email', {
      to: email, subject: 'Your Relay sign-in link',
      text: `Sign in to Relay:\n\n${link}\n\nThis link expires in 15 minutes and can be used once. If you didn't request it, ignore this email.`,
    });
    // Same response whether or not the account exists (no account enumeration).
    reply.status(202);
    return { sent: true };
  });

  route(app, {
    method: 'POST', url: '/v1/auth/verify', summary: 'Exchange a magic link token for a session', public: true,
    body: z.object({ token: z.string().min(20).max(200) }),
    config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    const t = await one(sys.pool,
      `UPDATE login_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now() RETURNING email`, [sha256(req.parsed.body.token)]);
    if (!t) throw new RelayError('unauthorized', 'This sign-in link is invalid or has expired', 401);
    const u = await one(sys.pool,
      `INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
       RETURNING id, (totp_secret_sealed IS NOT NULL AND mfa_required) AS mfa_enabled`, [t.email]);
    const csrfToken = await startSession(reply, req, u.id, !u.mfa_enabled);
    await audit(sys.pool, { actor: `user:${u.id}`, action: 'auth.login', detail: { method: 'magic_link' }, ip: req.ip });
    return { user: await userJson(u.id), csrfToken, mfaRequired: u.mfa_enabled };
  });

  route(app, { method: 'POST', url: '/v1/auth/logout', summary: 'End the session' }, async (req, reply) => {
    const p = req.principal;
    if (p?.type === 'user') await sys.query(`DELETE FROM sessions WHERE id = $1`, [p.sessionId]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  route(app, { method: 'GET', url: '/v1/auth/whoami', summary: 'Current principal, orgs and brands' }, async (req) => {
    const p = requirePrincipal(req);
    if (p.type === 'api_key') {
      const b = await one(sys.pool, `SELECT b.id, b.name, b.slug, b.send_status, b.review_status, o.id AS org_id, o.name AS org_name, o.kind
        FROM brands b JOIN organizations o ON o.id = b.org_id WHERE b.id = $1`, [p.brandId]);
      return {
        principal: { type: 'api_key', keyId: p.keyId, brandId: p.brandId, scopes: p.scopes, isAgent: p.isAgent }, isStaff: false,
        orgs: [{ id: b.org_id, name: b.org_name, kind: b.kind, role: null,
          brands: [{ id: b.id, name: b.name, slug: b.slug, sendStatus: b.send_status, reviewStatus: b.review_status }] }],
      };
    }
    const orgs = await many(sys.pool,
      `SELECT o.id, o.name, o.kind, m.role, m.brand_ids FROM memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.name`, [p.userId]);
    const out = [];
    for (const o of orgs) {
      const brands = await many(sys.pool, `SELECT id, name, slug, send_status, review_status FROM brands WHERE org_id = $1 ORDER BY name`, [o.id]);
      out.push({
        id: o.id, name: o.name, kind: o.kind, role: o.role,
        brands: brands.filter((b) => !o.brand_ids || o.brand_ids.includes(b.id))
          .map((b) => ({ id: b.id, name: b.name, slug: b.slug, sendStatus: b.send_status, reviewStatus: b.review_status })),
      });
    }
    return { principal: { type: 'user', userId: p.userId }, user: await userJson(p.userId), csrfToken: p.csrf, isStaff: p.isStaff, mfaPending: p.mfaEnabled && !p.mfaPassed, orgs: out };
  });

  // ---------- TOTP ----------
  const totpState = (userId: string) => one(sys.pool,
    `SELECT totp_secret_sealed, totp_pending_secret_sealed, (totp_secret_sealed IS NOT NULL AND mfa_required) AS enabled FROM users WHERE id = $1`, [userId]);
  /**
   * A code is accepted once: its RFC 6238 time step must be newer than the last accepted one, and
   * recording it is a compare-and-set, so two concurrent requests cannot both spend the same code.
   */
  const codeMatches = async (userId: string, sealed: string | null, code: string) => {
    if (!sealed) return false;
    const r = await verify({ secret: await unseal(ctx.keys, sealed), token: code });
    if (!r.valid || !('timeStep' in r)) return false;
    const spent = await one(sys.pool,
      `UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id`, [userId, r.timeStep]);
    return !!spent;
  };
  /** Proof of the CURRENT factor, required to replace or remove an enrolled authenticator. */
  const requireCurrentCode = async (req: any, userId: string, code: string | undefined, action: string) => {
    const u = await totpState(userId);
    if (!u?.enabled) return;
    if (!code) throw new RelayError('mfa_code_required', 'Enter a current code from your authenticator app to change two-factor settings', 403);
    if (!(await codeMatches(userId, u.totp_secret_sealed, code))) {
      await audit(sys.pool, { actor: `user:${userId}`, action: 'auth.mfa.change_denied', detail: { action, reason: 'incorrect_code' }, ip: req.ip });
      throw invalid('Incorrect code');
    }
  };

  route(app, {
    method: 'POST', url: '/v1/auth/mfa/totp/setup', summary: 'Begin TOTP enrollment (a current code is required when already enrolled)',
    body: z.object({ currentCode: totpCode.optional() }),
    config: { idempotency: 'no-store', rateLimit: { max: 10, timeWindow: '5 minutes' } },
  }, async (req) => {
    const p = requireUser(req);
    await requireCurrentCode(req, p.userId, req.parsed.body.currentCode, 'reenroll');
    const secret = generateSecret();
    // The candidate is stored beside the live secret: an enrolled factor keeps protecting the
    // account until the new authenticator proves itself via /enable.
    await sys.query(`UPDATE users SET totp_pending_secret_sealed = $2 WHERE id = $1`, [p.userId, await seal(ctx.keys, secret)]);
    await audit(sys.pool, { actor: `user:${p.userId}`, action: 'auth.mfa.setup_started', ip: req.ip });
    return { secret, otpauthUrl: generateURI({ issuer: 'Relay', label: p.email, secret }) };
  });

  const checkTotp = async (userId: string, code: string) => {
    const u = await totpState(userId);
    if (!u?.totp_secret_sealed) throw invalid('TOTP is not set up');
    return codeMatches(userId, u.totp_secret_sealed, code);
  };

  route(app, {
    method: 'POST', url: '/v1/auth/mfa/totp/enable', summary: 'Confirm TOTP enrollment', body: z.object({ code: totpCode }),
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
  }, async (req) => {
    const p = requireUser(req);
    const u = await totpState(p.userId);
    // Legacy in-progress enrollments (secret written before pending secrets existed, never enabled).
    const candidate = u?.totp_pending_secret_sealed ?? (u && !u.enabled ? u.totp_secret_sealed : null);
    if (!candidate) throw invalid('Start TOTP setup first');
    if (!(await codeMatches(p.userId, candidate, req.parsed.body.code))) throw invalid('Incorrect code');
    await sys.query(`UPDATE users SET totp_secret_sealed = $2, totp_pending_secret_sealed = NULL, mfa_required = true WHERE id = $1`, [p.userId, candidate]);
    await sys.query(`UPDATE sessions SET mfa_passed = true WHERE id = $1`, [p.sessionId]);
    await audit(sys.pool, { actor: `user:${p.userId}`, action: u!.enabled ? 'auth.mfa.reenrolled' : 'auth.mfa.enabled', ip: req.ip });
    return { ok: true };
  });

  route(app, {
    method: 'POST', url: '/v1/auth/mfa/totp/disable', summary: 'Turn off TOTP (requires a current code)', body: z.object({ code: totpCode }),
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
  }, async (req) => {
    const p = requireUser(req);
    const u = await totpState(p.userId);
    if (!u?.enabled) throw invalid('Two-factor authentication is not enabled');
    await requireCurrentCode(req, p.userId, req.parsed.body.code, 'disable');
    await sys.query(`UPDATE users SET totp_secret_sealed = NULL, totp_pending_secret_sealed = NULL, mfa_required = false WHERE id = $1`, [p.userId]);
    await audit(sys.pool, { actor: `user:${p.userId}`, action: 'auth.mfa.disabled', ip: req.ip });
    return { ok: true };
  });

  route(app, {
    method: 'POST', url: '/v1/auth/mfa/totp/verify', summary: 'Pass the second factor for this session', body: z.object({ code: totpCode }),
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
  }, async (req) => {
    const p = requireUser(req);
    if (!(await checkTotp(p.userId, req.parsed.body.code))) throw invalid('Incorrect code');
    await sys.query(`UPDATE sessions SET mfa_passed = true WHERE id = $1`, [p.sessionId]);
    return { ok: true };
  });

  // ---------- Passkeys (phishing-resistant; a passkey login counts as MFA) ----------
  const wa = cfg.webauthn;

  route(app, { method: 'POST', url: '/v1/auth/passkeys/register/options', summary: 'WebAuthn registration options' }, async (req) => {
    const p = requireUser(req);
    const existing = await many(sys.pool, `SELECT id, transports FROM passkeys WHERE user_id = $1`, [p.userId]);
    const options = await generateRegistrationOptions({
      rpName: wa.rpName, rpID: wa.rpId, userName: p.email, userID: new TextEncoder().encode(p.userId),
      attestationType: 'none', excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ?? undefined })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    });
    await sys.query(`INSERT INTO webauthn_challenges (user_id, challenge, kind, expires_at) VALUES ($1,$2,'register', now() + interval '5 minutes')`, [p.userId, options.challenge]);
    return options;
  });

  route(app, {
    method: 'POST', url: '/v1/auth/passkeys/register/verify', summary: 'Store a verified passkey',
    body: z.object({ response: z.any(), name: z.string().max(100).optional() }),
  }, async (req) => {
    const p = requireUser(req);
    const ch = await one(sys.pool,
      `DELETE FROM webauthn_challenges WHERE id = (SELECT id FROM webauthn_challenges WHERE user_id = $1 AND kind = 'register' AND expires_at > now() ORDER BY expires_at DESC LIMIT 1) RETURNING challenge`, [p.userId]);
    if (!ch) throw invalid('Registration expired; try again');
    const v = await verifyRegistrationResponse({ response: req.parsed.body.response, expectedChallenge: ch.challenge, expectedOrigin: wa.origin, expectedRPID: wa.rpId });
    if (!v.verified) throw invalid('Passkey could not be verified');
    const c = v.registrationInfo.credential;
    await sys.query(`INSERT INTO passkeys (id, user_id, public_key, counter, transports, name) VALUES ($1,$2,$3,$4,$5,$6)`,
      [c.id, p.userId, Buffer.from(c.publicKey), c.counter, c.transports ?? null, req.parsed.body.name ?? 'Passkey']);
    await audit(sys.pool, { actor: `user:${p.userId}`, action: 'auth.passkey.added', ip: req.ip });
    return { ok: true };
  });

  route(app, {
    method: 'POST', url: '/v1/auth/passkeys/login/options', summary: 'WebAuthn authentication options', public: true,
    body: z.object({ email: z.string().email().optional() }),
    config: { rateLimit: { max: 30, timeWindow: '15 minutes' } },
  }, async (req) => {
    let allow: { id: string; transports?: string[] }[] | undefined;
    if (req.parsed.body.email) {
      const creds = await many(sys.pool, `SELECT p.id, p.transports FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.email = $1`, [req.parsed.body.email]);
      allow = creds.map((c) => ({ id: c.id, transports: c.transports ?? undefined }));
    }
    const options = await generateAuthenticationOptions({ rpID: wa.rpId, allowCredentials: allow, userVerification: 'preferred' });
    const ch = await one(sys.pool, `INSERT INTO webauthn_challenges (challenge, kind, expires_at) VALUES ($1,'authenticate', now() + interval '5 minutes') RETURNING id`, [options.challenge]);
    return { ...options, challengeId: ch.id };
  });

  route(app, {
    method: 'POST', url: '/v1/auth/passkeys/login/verify', summary: 'Sign in with a passkey', public: true,
    body: z.object({ challengeId: z.string().uuid(), response: z.any() }),
    config: { rateLimit: { max: 30, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    const ch = await one(sys.pool, `DELETE FROM webauthn_challenges WHERE id = $1 AND kind = 'authenticate' AND expires_at > now() RETURNING challenge`, [req.parsed.body.challengeId]);
    if (!ch) throw new RelayError('unauthorized', 'Sign-in expired; try again', 401);
    const resp = req.parsed.body.response;
    const cred = await one(sys.pool, `SELECT * FROM passkeys WHERE id = $1`, [resp?.id]);
    if (!cred) throw new RelayError('unauthorized', 'Unknown passkey', 401);
    const v = await verifyAuthenticationResponse({
      response: resp, expectedChallenge: ch.challenge, expectedOrigin: wa.origin, expectedRPID: wa.rpId,
      credential: { id: cred.id, publicKey: new Uint8Array(cred.public_key), counter: Number(cred.counter), transports: cred.transports ?? undefined },
    });
    if (!v.verified) throw new RelayError('unauthorized', 'Passkey verification failed', 401);
    await sys.query(`UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1`, [cred.id, v.authenticationInfo.newCounter]);
    const csrfToken = await startSession(reply, req, cred.user_id, true);
    await audit(sys.pool, { actor: `user:${cred.user_id}`, action: 'auth.login', detail: { method: 'passkey' }, ip: req.ip });
    return { user: await userJson(cred.user_id), csrfToken };
  });
}
