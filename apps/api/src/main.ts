/**
 * Relay API entry point. Keep setup here deliberately small: route modules own
 * their authorization and business rules, while this file owns transport policy.
 */
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import swagger from '@fastify/swagger';
import { one, queueStats } from '@relay/db';
import { forbidden } from '@relay/core';
import { installAuth, requireUser } from './auth.js';
import { loadConfig } from './config.js';
import { createAppCtx } from './context.js';
import { installErrorHandler, registry } from './http.js';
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

export async function buildApp() {
  const cfg = loadConfig();
  const ctx = createAppCtx(cfg);
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 21 * 1024 * 1024, // imports permit a 20 MB CSV body
    trustProxy: process.env.TRUST_PROXY === 'true',
  });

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

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await one(ctx.sys.pool, 'SELECT 1 AS ok');
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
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
  return { app, cfg };
}

async function main() {
  const { app, cfg } = await buildApp();
  const close = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void close('SIGTERM'));
  process.once('SIGINT', () => void close('SIGINT'));
  await app.listen({ port: cfg.port, host: cfg.host });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
