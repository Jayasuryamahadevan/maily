/**
 * `Idempotency-Key` for authenticated POSTs (docs/API.md "Conventions"). The first request with a
 * key claims it; a replay with the same body returns the stored response; the same key with a
 * different body is a 409. A replay that arrives while the first request is still running is also
 * a 409, never a second execution: that is the whole point for "send"-like actions.
 *
 * Successes and deterministic validation failures (400/422) are stored. Authorization, conflict,
 * rate-limit, and server failures are not final answers: their conditions can change, so their key
 * is released for a later retry. Keys are scoped per principal and kept for two days (the worker's
 * retention task prunes them). Routes returning secrets opt out of storage with config.idempotency = 'no-store'.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sha256 } from '@relay/core';
import { one } from '@relay/db';
import type { AppCtx } from './context.js';

const KEY = /^[A-Za-z0-9_-]{8,255}$/;
// Responses above this size are not stored; replays of those get a 409 instead of a copy.
const MAX_STORED_BYTES = 256 * 1024;

declare module 'fastify' {
  interface FastifyRequest { idempotency?: { scope: string; key: string } }
}

const scopeOf = (req: FastifyRequest) =>
  req.principal ? (req.principal.type === 'user' ? `user:${req.principal.userId}` : `key:${req.principal.keyId}`) : null;

export function installIdempotency(app: FastifyInstance, ctx: AppCtx) {
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'POST') return;
    const header = req.headers['idempotency-key'];
    if (typeof header !== 'string' || header === '') return;
    const scope = scopeOf(req);
    if (!scope) return; // public endpoints have their own dedupe (signed tokens, rate limits)
    if (!KEY.test(header)) {
      return reply.code(422).send({ error: { code: 'invalid_request', message: 'Idempotency-Key must be 8-255 characters of [A-Za-z0-9_-]' } });
    }
    // The concrete URL (path params + query), not the route pattern: the same key on /lists/A and
    // /lists/B is two different requests and must not replay A's answer for B.
    const hash = sha256(`${req.method} ${req.url}\n${typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? null)}`);
    const claimed = await one(ctx.sys.pool,
      `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`, [scope, header, hash]);
    if (claimed) {
      req.idempotency = { scope, key: header };
      return;
    }
    const prior = await one(ctx.sys.pool, `SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE scope = $1 AND key = $2`, [scope, header]);
    if (!prior || prior.request_hash !== hash) {
      return reply.code(409).send({ error: { code: 'conflict', message: 'Idempotency-Key was already used with a different request' } });
    }
    if (prior.response_status === null) {
      return reply.code(409).send({ error: { code: 'conflict', message: 'A request with this Idempotency-Key is still in progress or its response could not be stored' } });
    }
    reply.header('Idempotent-Replayed', 'true');
    return reply.code(prior.response_status).send(prior.response_body);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    const idem = req.idempotency;
    if (!idem) return payload;
    const status = reply.statusCode;
    // Validation is deterministic for an identical request, so replay it exactly. Other 4xx
    // responses depend on mutable state or permissions (for example a 409 draft transition), and
    // 429/5xx are explicitly retryable; release those keys.
    const final = (status >= 200 && status < 300) || status === 400 || status === 422;
    if (!final) {
      await ctx.sys.query(`DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2`, [idem.scope, idem.key]);
      return payload;
    }
    // Responses carrying one-time secrets (new API keys, TOTP enrolment) are never written to the
    // database; the claim stays, so a replay gets a 409 rather than a second secret or a stored copy.
    if ((req.routeOptions.config as { idempotency?: string } | undefined)?.idempotency === 'no-store') return payload;
    const text = typeof payload === 'string' ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8') : null;
    let body: unknown = null;
    if (text !== null && Buffer.byteLength(text) <= MAX_STORED_BYTES) {
      try { body = JSON.parse(text); } catch { body = null; }
    }
    if (body !== null) {
      await ctx.sys.query(`UPDATE idempotency_keys SET response_status = $3, response_body = $4 WHERE scope = $1 AND key = $2`,
        [idem.scope, idem.key, status, JSON.stringify(body)]);
    }
    return payload;
  });
}
