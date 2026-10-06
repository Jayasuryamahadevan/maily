/**
 * HTTP plumbing shared by all routes: route registry (feeds /openapi.json), zod parsing,
 * error mapping, pagination, camelCase serialization.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RelayError } from '@relay/core';

export interface RouteDoc { method: string; url: string; summary: string; scope?: string; body?: z.ZodType; query?: z.ZodType; public?: boolean }
export const registry: RouteDoc[] = [];

type Handler<B, Q> = (req: FastifyRequest & { parsed: { body: B; query: Q } }, reply: FastifyReply) => Promise<unknown>;

export function route<B = unknown, Q = Record<string, string>>(
  app: FastifyInstance,
  o: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT'; url: string; summary: string; scope?: string; body?: z.ZodType<B>; query?: z.ZodType<Q>; public?: boolean; config?: Record<string, unknown> },
  handler: Handler<B, Q>,
) {
  registry.push(o as RouteDoc);
  app.route({
    method: o.method,
    url: o.url,
    config: o.config,
    handler: async (req, reply) => {
      const body = o.body ? parse(o.body, req.body ?? {}, 'body') : (req.body as B);
      const query = o.query ? parse(o.query, req.query ?? {}, 'query') : (req.query as Q);
      (req as any).parsed = { body, query };
      const out = await handler(req as any, reply);
      if (reply.sent) return;
      return out === undefined ? { ok: true } : out;
    },
  });
}

function parse<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new RelayError('invalid_request', `Invalid ${where}: ${r.error.issues.map((i) => `${i.path.join('.') || where} ${i.message}`).join('; ')}`, 422, r.error.issues);
  }
  return r.data;
}

export const page = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
});

export function camel(v: any): any {
  if (Array.isArray(v)) return v.map(camel);
  if (v instanceof Date || v === null || typeof v !== 'object' || Buffer.isBuffer(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    // Never camelCase inside free-form JSON documents (properties, definitions, payloads).
    const key = k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
    out[key] = ['properties', 'definition', 'settings', 'detail', 'evidence', 'decision', 'audience', 'payload', 'params', 'trigger_context', 'last_check', 'line_items', 'model', 'result', 'subject', 'audience_stats'].includes(k) ? val : camel(val);
  }
  return out;
}

export function installErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof RelayError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err.statusCode === 429) return reply.status(429).send({ error: { code: 'rate_limited', message: 'Too many requests' } });
    if (err.validation || err.statusCode === 400) return reply.status(400).send({ error: { code: 'invalid_request', message: err.message } });
    if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
      return reply.status(err.status).send({ error: { code: 'invalid_request', message: err.message } });
    }
    // Fastify's own transport errors (body too large, unsupported media type, malformed JSON, …).
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      const code = err.statusCode === 413 ? 'payload_too_large' : err.statusCode === 415 ? 'unsupported_media_type' : 'invalid_request';
      return reply.status(err.statusCode).send({ error: { code, message: err.message } });
    }
    // Postgres constraint violations are client errors, not 500s.
    if (err.code === '23505') return reply.status(409).send({ error: { code: 'conflict', message: 'Already exists' } });
    if (err.code === '23503') return reply.status(422).send({ error: { code: 'invalid_request', message: 'Referenced resource does not exist' } });
    if (err.code === '22P02') return reply.status(422).send({ error: { code: 'invalid_request', message: 'Malformed identifier' } });
    // Bad date/time text, e.g. a hand-edited pagination cursor.
    if (err.code === '22007' || err.code === '22008') return reply.status(422).send({ error: { code: 'invalid_request', message: 'Malformed cursor or date' } });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal', message: 'Internal error', requestId: req.id } });
  });
}

/** Unknown routes answer in the API's error shape, without echoing the (possibly token-bearing) URL. */
export function installNotFoundHandler(app: FastifyInstance) {
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'not_found', message: 'Not found' } }));
}

export function cursorPage<T extends Record<string, any>>(rows: T[], limit: number, key: (r: T) => string) {
  const more = rows.length > limit;
  const data = rows.slice(0, limit);
  const last = data[data.length - 1];
  return { data: camel(data), nextCursor: more && last ? Buffer.from(key(last)).toString('base64url') : null };
}
export const decodeCursor = (c?: string) => (c ? Buffer.from(c, 'base64url').toString() : null);
