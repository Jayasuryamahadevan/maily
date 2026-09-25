/**
 * Database-backed HTTP rate limits. Fastify's default limiter keeps counters in process memory,
 * which is fine for a development server but silently multiplies a customer's allowance once the
 * API is scaled. This hook deliberately uses the system pool and an atomic SQL upsert instead.
 */
import type { FastifyInstance } from 'fastify';
import { consumeRateLimit } from '@relay/db';
import type { AppCtx } from './context.js';

interface Rule { max: number; timeWindow: string | number }

const DEFAULT: Rule = { max: 600, timeWindow: '1 minute' };

function seconds(value: string | number): number {
  if (typeof value === 'number') return Math.max(1, Math.ceil(value / 1000));
  const m = /^\s*(\d+)\s*(second|seconds|minute|minutes|hour|hours)\s*$/i.exec(value);
  if (!m) throw new Error(`Unsupported rate-limit window: ${value}`);
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  return n * (unit.startsWith('hour') ? 3600 : unit.startsWith('minute') ? 60 : 1);
}

export function installDistributedRateLimit(app: FastifyInstance, ctx: AppCtx) {
  app.addHook('preHandler', async (req, reply) => {
    // Health/readiness must remain callable by an infrastructure probe during an incident.
    if (req.routeOptions.url === '/healthz' || req.routeOptions.url === '/readyz') return;
    const configured = (req.routeOptions.config as unknown as { rateLimit?: Partial<Rule> } | undefined)?.rateLimit;
    const rule: Rule = { ...DEFAULT, ...(configured ?? {}) };
    const windowSeconds = seconds(rule.timeWindow);
    const principal = req.principal
      ? req.principal.type === 'user' ? `user:${req.principal.userId}` : `key:${req.principal.keyId}`
      : `ip:${req.ip}`;
    // Use Fastify's matched URL, never the raw URL, so query strings cannot create fresh buckets.
    const route = req.routeOptions.url ?? req.url.split('?')[0]!;
    const result = await consumeRateLimit(ctx.sys.pool, `http:${req.method}:${route}:${principal}`, rule.max, windowSeconds);
    reply.header('RateLimit-Limit', rule.max).header('RateLimit-Remaining', result.remaining).header('RateLimit-Reset', result.retryAfterSeconds);
    if (!result.allowed) {
      reply.header('Retry-After', result.retryAfterSeconds);
      return reply.code(429).send({ error: { code: 'rate_limited', message: 'Too many requests. Please retry later.' } });
    }
  });
}
