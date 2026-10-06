/**
 * Relay API entry point. Keep setup here deliberately small: route modules own
 * their authorization and business rules, while this file owns transport policy.
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import swagger from '@fastify/swagger';
import { one, queueStats } from '@relay/db';
import { forbidden } from '@relay/core';
import { installAuth, requireUser } from './auth.js';
import { loadConfig, trustProxyOption } from './config.js';
import { createAppCtx } from './context.js';
import { installErrorHandler, installNotFoundHandler, registry } from './http.js';
import { loggerOptions } from './logging.js';
import { installSecurityHeaders } from './security-headers.js';
import { createShutdown, type DrainState } from './shutdown.js';
import { startMetricsServer } from './metrics.js';
import { installDistributedRateLimit } from './rate-limit.js';
import { installIdempotency } from './idempotency.js';
import authRoutes from './routes/auth.js';
import contentRoutes from './routes/content.js';
import orgRoutes from './routes/orgs.js';
import profileRoutes from './routes/profiles.js';
import campaignsRoutes from './routes/campaigns.js';
import flowsRoutes from './routes/flows.js';
import deliverabilityRoutes from './routes/deliverability.js';
import publicRoutes from './routes/public.js';
import integrationsRoutes from './routes/integrations.js';
import reportsRoutes from './routes/reports.js';
import operationsRoutes from './routes/operations.js';
import adminRoutes from './routes/admin.js';
import subscriptionTopicRoutes from './routes/subscription-topics.js';
import opportunityRoutes from './routes/opportunities.js';

const MiB = 1024 * 1024;
/**
 * Routes allowed a larger body than the global HTTP_BODY_LIMIT_BYTES default (1 MiB). Everything
 * else — notably every unauthenticated JSON endpoint — keeps the small default. Route modules may
 * still set their own (smaller) limits; an explicit route bodyLimit always wins.
 */
const LARGE_BODY_ROUTES: Record<string, number> = {
  '/v1/brands/:brandId/profile-imports/:id/file': 21 * MiB, // bounded 20 MiB CSV upload
  '/v1/brands/:brandId/flows/import': 21 * MiB, // portable flow bundle with up to 50 templates
  '/v1/brands/:brandId/templates': 4 * MiB, // 500k-character template sources
  '/v1/brands/:brandId/templates/:id': 4 * MiB,
  '/v1/brands/:brandId/templates/render': 4 * MiB,
  '/v1/brands/:brandId/events/batch': 4 * MiB, // up to 1000 events
};

export async function buildApp() {
  const cfg = loadConfig();
  const ctx = createAppCtx(cfg);
  const state: DrainState = { draining: false };
  const app = Fastify({
    logger: loggerOptions(cfg.logLevel),
    bodyLimit: cfg.http.bodyLimitBytes,
    trustProxy: trustProxyOption(cfg.trustProxy),
    // Unique across replicas (the default counter restarts per process); never taken from the client.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    requestTimeout: cfg.http.requestTimeoutMs,
    keepAliveTimeout: cfg.http.keepAliveTimeoutMs,
    return503OnClosing: true,
  });
  app.addHook('onRoute', (opts) => {
    const limit = LARGE_BODY_ROUTES[opts.url];
    if (limit && opts.bodyLimit === undefined) opts.bodyLimit = limit;
  });
  app.addHook('onRequest', async (req, reply) => { reply.header('x-request-id', req.id); });
  installSecurityHeaders(app, { hsts: cfg.apiUrl.startsWith('https://') });

  await app.register(cookie, { secret: cfg.cookieSecret });
  await app.register(cors, { origin: cfg.webUrl, credentials: true });
  await app.register(formbody);
  // Profile imports use a bounded raw CSV body. Parsing happens in the worker, never on a request
  // thread; accepting only these explicit media types prevents a browser form from smuggling an
  // arbitrary multipart payload through the JSON API.
  app.addContentTypeParser(['text/csv', 'application/csv', 'application/vnd.ms-excel'], { parseAs: 'string' }, (_req, body, done) => done(null, body));
  // Authentication must run first so the shared rate limiter keys requests by a
  // stable principal (rather than falling back to a shared NAT/IP address).
  installAuth(app, ctx);
  installDistributedRateLimit(app, ctx);
  installIdempotency(app, ctx);
  await app.register(swagger, {
    openapi: { info: { title: 'Relay API', version: '0.1.0' } },
  });

  installErrorHandler(app);
  installNotFoundHandler(app);

  // Liveness: the process can serve HTTP. Never depends on the database (a DB outage must not
  // make the orchestrator restart every API replica in a loop).
  app.get('/healthz', async () => ({ ok: true }));
  // Readiness: both database roles answer quickly and we are not draining for shutdown.
  app.get('/readyz', async (_req, reply) => {
    if (state.draining) return reply.status(503).send({ ok: false, reason: 'draining' });
    try {
      await withTimeout(Promise.all([one(ctx.sys.pool, 'SELECT 1 AS ok'), one(ctx.db.pool, 'SELECT 1 AS ok')]), 2_000);
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false, reason: 'database' });
    }
  });
  app.get('/openapi.json', async () => ({
    openapi: '3.1.0',
    info: { title: 'Relay API', version: '0.1.0' },
    paths: Object.fromEntries(registry.map((r) => [r.url, {
      [r.method.toLowerCase()]: { summary: r.summary, ...(r.scope ? { security: [{ bearerAuth: [] }] } : {}) },
    }])),
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  }));
  app.get('/v1/system/queues', async (req) => {
    const user = requireUser(req);
    if (!user.isStaff) throw forbidden('Staff only');
    return { data: await queueStats(ctx.sys.pool) };
  });

  await app.register(authRoutes, ctx);
  await app.register(orgRoutes, ctx);
  await app.register(profileRoutes, ctx);
  await app.register(contentRoutes, ctx);
  await app.register(subscriptionTopicRoutes, ctx);
  await app.register(opportunityRoutes, ctx);
  await app.register(campaignsRoutes, ctx);
  await app.register(flowsRoutes, ctx);
  await app.register(deliverabilityRoutes, ctx);
  await app.register(publicRoutes, ctx);
  await app.register(integrationsRoutes, ctx);
  await app.register(reportsRoutes, ctx);
  await app.register(operationsRoutes, ctx);
  await app.register(adminRoutes, ctx);

  app.addHook('onClose', async () => {
    await Promise.all([ctx.db.end(), ctx.sys.end()]);
  });
  return { app, cfg, ctx, state };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

async function main() {
  const { app, cfg, ctx, state } = await buildApp();
  const metrics = cfg.metricsPort ? await startMetricsServer(ctx, state, cfg.metricsPort, cfg.metricsHost) : null;
  const lifecycle = createShutdown(app, state, {
    drainDelayMs: cfg.shutdown.drainDelayMs,
    timeoutMs: cfg.shutdown.timeoutMs,
    closeExtra: metrics ? () => new Promise<void>((r) => metrics.close(() => r())) : undefined,
  });
  lifecycle.install();
  await app.listen({ port: cfg.port, host: cfg.host });
  if (metrics) app.log.info({ host: cfg.metricsHost, port: cfg.metricsPort }, 'metrics listener started');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
