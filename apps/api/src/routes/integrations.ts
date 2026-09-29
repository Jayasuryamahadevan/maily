/**
 * Integrations: the Shopify OAuth install flow, the brand-facing integration status/controls, and
 * the two internet-facing webhook receivers (Shopify, SES via SNS).
 *
 * Webhook receivers do the minimum on the request thread: authenticate the sender over the exact
 * bytes/fields it signed, store the raw delivery in inbound_webhooks (deduplicated by the provider's
 * delivery id and, for Shopify, by the hash of the signed payload) and enqueue the worker job in the same transaction. All processing happens in the
 * worker (apps/worker/src/shopify.ts, feedback.ts), which also re-enqueues anything left pending.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { assessShopifyIntegrationHealth, RelayError, ROLE_SCOPES, notFound, invalid, randomToken, seal, sha256, type Role } from '@relay/core';
import { one, many, enqueue, audit, type Queryable } from '@relay/db';
import {
  isValidShopDomain, buildInstallUrl, verifyOAuthHmac, exchangeCodeForToken, hasRequiredScopes,
  verifyWebhookHmac, parseWebhookHeaders, registerWebhooks, ShopifyGraphQL,
} from '@relay/shopify';
import { verifySnsSignature, snsTimestampProblem, SnsCertUnavailableError, type SnsMessage } from '@relay/mail';
import { route } from '../http.js';
import { requireBrand, requireUser } from '../auth.js';
import type { AppCtx } from '../context.js';

const STATE_TTL_MINUTES = 10;
const SHOPIFY_WEBHOOK_BODY_LIMIT = 5 * 1024 * 1024;
// SNS caps a message at 256 KB; the envelope adds a few hundred bytes of metadata.
const SNS_BODY_LIMIT = 1024 * 1024;

/**
 * Shopify retries a failed delivery 8 times over 4 hours (and has historically retried for up to
 * 48 hours), so a genuine delivery is never older than that. 72 hours keeps every legitimate retry
 * and refuses the stale replays; the header is unsigned, so this is defence in depth next to the
 * payload-hash dedupe, which is what actually stops a replayed body.
 */
export const SHOPIFY_WEBHOOK_MAX_AGE_MS = 72 * 3600_000;
const SHOPIFY_WEBHOOK_FUTURE_SKEW_MS = 5 * 60_000;

/** Shop identity embedded in (signed) payloads that carry one: compliance topics and app/uninstalled. */
export function payloadShopDomain(body: Record<string, unknown>): string | null {
  for (const k of ['shop_domain', 'myshopify_domain']) {
    const v = body[k];
    if (typeof v === 'string' && v) return v.toLowerCase();
  }
  return null;
}

const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;
const TOPIC_ARN = /^arn:aws(-[a-z]+)*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/;

/** Outbound calls to Shopify made on a request thread must not hold the request open indefinitely. */
const timedFetch = (ms: number): typeof fetch => (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(ms) });

/**
 * Postgres jsonb rejects the NUL escape (\u0000). Drop it (only when not itself escaped, i.e. preceded
 * by an even number of backslashes) so one odd payload can't make Shopify retry a delivery forever.
 */
export const stripJsonNul = (text: string) => (text.includes('\\u0000') ? text.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1') : text);

const shopifyConfigured = (ctx: AppCtx) => !!ctx.cfg.shopify.apiKey && !!ctx.cfg.shopify.apiSecret;
const notConfigured = () => new RelayError('not_configured', 'Shopify app not configured on this server', 503);

/** Web `Integration` shape (apps/web/src/lib/types.ts). Tokens and scopes never leave the server. */
function integrationJson(r: any) {
  const status = r.status === 'active' ? 'connected' : r.status;
  const stage = typeof r.backfill_cursor?.stage === 'string' ? r.backfill_cursor.stage : null;
  const health = r.provider === 'shopify'
    ? assessShopifyIntegrationHealth({
      status: r.status,
      statusDetail: r.status_detail,
      backfillStatus: r.backfill_status,
      lastReconciledAt: r.last_reconciled_at,
    })
    : null;
  return {
    id: r.id,
    type: r.provider as string,
    status,
    shop: r.external_account as string,
    connectedAt: r.connected_at ?? r.created_at,
    backfill: {
      status: r.backfill_status === 'done' ? 'completed' : r.backfill_status,
      stage: r.backfill_status === 'running' ? stage : null,
    },
    lastWebhookAt: r.last_webhook_at,
    lastReconciliationAt: r.last_reconciled_at,
    lastReconciliation: r.last_reconciliation ?? null,
    health,
    error: r.status_detail ?? null,
  };
}

/**
 * The install and callback endpoints are browser navigations, so failures are shown on the web
 * integrations page (via `?error=<code>`) instead of as a raw JSON document. API clients that ask
 * for JSON still get the normal error envelope.
 */
const wantsHtml = (req: FastifyRequest) => String(req.headers.accept ?? '').includes('text/html');

function webIntegrationsUrl(ctx: AppCtx, brandId: string, params: Record<string, string>) {
  return `${ctx.cfg.webUrl}/b/${encodeURIComponent(brandId)}/integrations?${new URLSearchParams(params).toString()}`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Used only when the brand is unknown (e.g. a forged or reused state), so there is nowhere safer to send the user. */
function errorPage(ctx: AppCtx, reply: FastifyReply, status: number, message: string) {
  return reply.status(status).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shopify connection failed</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 16px;line-height:1.5">` +
    `<h1 style="font-size:20px">Shopify connection failed</h1><p>${escapeHtml(message)}</p>` +
    `<p><a href="${escapeHtml(ctx.cfg.webUrl)}">Return to Relay</a> and start the connection again from Integrations.</p></body></html>`,
  );
}

// ---------- SES / SNS ----------

/**
 * SubscribeURL is attacker-influenced data inside a (signed) message; we fetch it, so accept only
 * the exact AWS confirmation endpoint shape for the same topic: https, an SNS regional host, the
 * root path, Action=ConfirmSubscription, and a TopicArn that matches the envelope.
 */
export function isValidSnsSubscribeUrl(url: unknown, topicArn: unknown): boolean {
  if (typeof url !== 'string' || typeof topicArn !== 'string') return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && SNS_HOST.test(u.hostname) && u.port === '' && !u.username && !u.password
    && u.pathname === '/' && u.searchParams.get('Action') === 'ConfirmSubscription'
    && u.searchParams.get('TopicArn') === topicArn && !!u.searchParams.get('Token');
}

/** Comma-separated TopicArn allowlist. Empty means "any topic" (development only; see sesAllowlist()). */
export function parseTopicAllowlist(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Inner SES notification type ("Bounce", "Delivery", ...) for the topic column; 'ses' if unparseable. */
function sesTopic(msg: SnsMessage): string {
  if (typeof msg.Message !== 'string') return 'ses';
  try {
    const inner = JSON.parse(msg.Message) as Record<string, unknown>;
    const t = inner?.eventType ?? inner?.notificationType;
    return typeof t === 'string' && t ? t.slice(0, 64) : 'ses';
  } catch {
    return 'ses';
  }
}

/**
 * Stores a VERIFIED SNS Notification and enqueues its processing in the same transaction. The payload
 * is the full SNS envelope, which is what the worker's parseSesNotification() expects (it derives
 * per-recipient idempotency keys from the envelope MessageId). Redelivery is a no-op.
 */
export async function storeSesNotification(q: Queryable, msg: SnsMessage): Promise<{ id: number | null; duplicate: boolean }> {
  const ts = typeof msg.Timestamp === 'string' && !Number.isNaN(new Date(msg.Timestamp).getTime()) ? new Date(msg.Timestamp) : null;
  const row = await one(q,
    `INSERT INTO inbound_webhooks (provider, external_id, topic, account, triggered_at, payload)
     VALUES ('ses', $1, $2, $3, $4, $5) ON CONFLICT (provider, external_id) DO NOTHING RETURNING id`,
    [String(msg.MessageId), sesTopic(msg), String(msg.TopicArn), ts, JSON.stringify(msg)]);
  if (!row) return { id: null, duplicate: true };
  const id = Number(row.id);
  await enqueue(q, 'ses.feedback', { webhookId: id }, { dedupeKey: String(id) });
  return { id, duplicate: false };
}

export default async function integrationsRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db, sys, cfg } = ctx;
  const P = (req: any) => req.params as { brandId: string };
  const shopifyWebhookUrl = `${cfg.apiUrl}/webhooks/shopify`;
  // Through the web origin's /api proxy (like the install link), so the callback carries the session
  // cookie and can be bound to the user who started the install.
  const callbackUrl = `${cfg.webUrl}/api/v1/integrations/shopify/callback`;

  // ---------- brand-facing status and controls ----------

  route(app, { method: 'GET', url: '/v1/brands/:brandId/integrations', summary: 'List integrations and their sync health', scope: 'settings:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'settings:read');
    const rows = await db.brand(brandId, (tx) => many(tx,
      `SELECT id, provider, external_account, status, status_detail, backfill_status, backfill_cursor, last_webhook_at, last_reconciled_at, last_reconciliation, connected_at, created_at
       FROM integrations WHERE brand_id = $1
       ORDER BY (status = 'active') DESC, COALESCE(connected_at, created_at) DESC`, [brandId]));
    // `providers` tells the UI whether a connect button can work at all on this deployment.
    return { data: rows.map(integrationJson), providers: { shopify: { configured: shopifyConfigured(ctx) } } };
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/integrations/shopify', summary: 'Disconnect Shopify (forget the access token)', scope: 'settings:write' }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    await db.brand(brandId, async (tx) => {
      const rows = await many(tx,
        `UPDATE integrations SET status = 'disconnected', status_detail = NULL, access_token_sealed = NULL
         WHERE brand_id = $1 AND provider = 'shopify' AND status <> 'disconnected' RETURNING id, external_account`, [brandId]);
      if (!rows.length) throw notFound('Shopify connection');
      for (const r of rows) {
        await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'integration.disconnected', target: `integration:${r.id}`, detail: { provider: 'shopify', shop: r.external_account }, ip: req.ip });
      }
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/integrations/shopify/backfill', summary: 'Re-run the Shopify historical backfill', scope: 'settings:write' }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    const out = await db.brand(brandId, async (tx) => {
      const integ = await one(tx, `SELECT id, backfill_status FROM integrations WHERE brand_id = $1 AND provider = 'shopify' AND status = 'active' FOR UPDATE`, [brandId]);
      if (!integ) throw invalid('Connect Shopify before re-syncing');
      // A running backfill owns a Shopify bulk operation (one per shop at a time); restarting it
      // would orphan that operation, so a re-sync request while running just reports the state.
      if (integ.backfill_status !== 'running') {
        await tx.query(`UPDATE integrations SET backfill_status = 'pending', backfill_cursor = NULL WHERE id = $1`, [integ.id]);
        await enqueue(tx, 'shopify.backfill', { integrationId: integ.id }, { brandId, lane: 'bulk', dedupeKey: `backfill:${integ.id}` });
        await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'integration.backfill_requested', target: `integration:${integ.id}`, ip: req.ip });
      }
      return { status: integ.backfill_status === 'running' ? 'running' : 'pending' };
    });
    reply.status(202);
    return out;
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/integrations/shopify/reconcile', summary: 'Reconcile recent Shopify orders on demand', scope: 'settings:write' }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    // Recent Shopify events can enter a live flow. Like campaign approval and deliverability
    // recovery, that is a deliberate human decision—not merely a capability omitted from MCP.
    requireUser(req);
    const out = await db.brand(brandId, async (tx) => {
      const integ = await one(tx,
        `SELECT id, external_account, backfill_status
         FROM integrations
         WHERE brand_id = $1 AND provider = 'shopify' AND status = 'active'
         FOR UPDATE`, [brandId]);
      if (!integ) throw invalid('Connect Shopify before reconciling recent changes');
      // A Shopify store permits only one bulk operation at a time. A full backfill owns that
      // operation, so the incremental repair must wait until the historical snapshot is complete.
      if (integ.backfill_status !== 'done') throw invalid('Wait for the historical Shopify sync to complete before reconciling recent changes');
      // Share the scheduler's dedupe key. A human click never creates a competing reconciliation;
      // it either queues one or reports the job that is already queued/running.
      const jobId = await enqueue(tx, 'shopify.reconcile', { integrationId: integ.id }, {
        brandId, lane: 'maintenance', dedupeKey: integ.id,
      });
      if (jobId) {
        await audit(tx, {
          orgId: a.orgId, brandId, actor: a.actor, action: 'integration.reconciliation_requested',
          target: `integration:${integ.id}`, detail: { provider: 'shopify', shop: integ.external_account, jobId }, ip: req.ip,
        });
      }
      return { status: jobId ? 'queued' : 'already_queued' };
    });
    reply.status(202);
    return out;
  });

  // ---------- Shopify OAuth ----------

  route(app, {
    method: 'GET', url: '/v1/integrations/shopify/install', summary: 'Start the Shopify OAuth install (browser redirect; signed-in user with settings:write)',
    config: { rateLimit: { max: 30, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const brandId = typeof q.brandId === 'string' ? q.brandId : '';
    try {
      const user = requireUser(req);
      await requireBrand(ctx, req, brandId, 'settings:write');
      if (!shopifyConfigured(ctx)) throw notConfigured();
      const shop = typeof q.shop === 'string' ? q.shop.trim().toLowerCase() : '';
      if (!isValidShopDomain(shop)) throw invalid('Enter the store’s myshopify.com domain, e.g. acme.myshopify.com');
      const state = randomToken();
      // Expired states are swept opportunistically; the table only ever holds in-flight installs.
      await sys.query(`DELETE FROM oauth_states WHERE expires_at < now() - interval '1 hour'`);
      await sys.query(
        `INSERT INTO oauth_states (state, brand_id, provider, shop, user_id, expires_at) VALUES ($1,$2,'shopify',$3,$4, now() + make_interval(mins => $5))`,
        [state, brandId, shop, user.userId, STATE_TTL_MINUTES]);
      return reply.header('Cache-Control', 'no-store').redirect(buildInstallUrl({ shop, apiKey: cfg.shopify.apiKey, scopes: cfg.shopify.scopes, redirectUri: callbackUrl, state }), 302);
    } catch (e) {
      if (!(e instanceof RelayError) || !wantsHtml(req)) throw e;
      if (e.status === 401) return reply.redirect(`${cfg.webUrl}/login?next=${encodeURIComponent(`/b/${brandId}/integrations`)}`, 302);
      // Only a syntactically valid id is echoed into our own web URL; anything else goes to the app root.
      if (!/^[0-9a-f-]{36}$/i.test(brandId)) return reply.redirect(cfg.webUrl, 302);
      return reply.redirect(webIntegrationsUrl(ctx, brandId, { error: e.code === 'invalid_request' ? 'invalid_shop' : e.code }), 302);
    }
  });

  route(app, {
    method: 'GET', url: '/v1/integrations/shopify/callback', summary: 'Shopify OAuth callback', public: true,
    config: { rateLimit: { max: 60, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    if (!shopifyConfigured(ctx)) return errorPage(ctx, reply, 503, 'The Shopify app is not configured on this server.');
    const q = (req.query ?? {}) as Record<string, string | string[] | undefined>;
    // 1. Authenticity: Shopify signs every callback parameter with the app secret.
    if (!verifyOAuthHmac(q, cfg.shopify.apiSecret)) return errorPage(ctx, reply, 400, 'The request signature is invalid.');
    const { shop, state, code } = q;
    if (!isValidShopDomain(shop) || typeof state !== 'string' || typeof code !== 'string' || !code) {
      return errorPage(ctx, reply, 400, 'The request is missing required parameters.');
    }
    // 2. Single use: the state is deleted whatever happens next, so a replayed callback always fails.
    const st = await one(sys.pool,
      `DELETE FROM oauth_states WHERE state = $1 AND provider = 'shopify' RETURNING brand_id, shop, user_id, expires_at > now() AS fresh`, [state]);
    if (!st) return errorPage(ctx, reply, 400, 'This connection link has expired or was already used.');
    const brandId: string = st.brand_id;
    const fail = (error: string) => reply.redirect(webIntegrationsUrl(ctx, brandId, { error }), 302);
    if (!st.fresh) return fail('state_expired');
    if (st.shop !== shop) return fail('shop_mismatch');
    // Login CSRF / account linking: a state link sent to someone else (e.g. the victim store's owner)
    // must not connect their store to the sender's brand. Only the browser that started it may finish.
    if (req.principal?.type !== 'user' || req.principal.userId !== st.user_id) return fail('session_mismatch');

    // 3. The installing user must still be allowed to change this brand's settings.
    const m = await one(sys.pool,
      `SELECT b.org_id, m.role, m.brand_ids FROM brands b JOIN memberships m ON m.org_id = b.org_id AND m.user_id = $2 WHERE b.id = $1`, [brandId, st.user_id]);
    if (!m || (m.brand_ids && !m.brand_ids.includes(brandId)) || !ROLE_SCOPES[m.role as Role]?.includes('settings:write')) return fail('forbidden');

    // 4. Exchange the one-time code and insist on every scope the product needs.
    let token: { accessToken: string; scopes: string[] };
    try {
      token = await exchangeCodeForToken({ shop, code, apiKey: cfg.shopify.apiKey, apiSecret: cfg.shopify.apiSecret, fetchImpl: timedFetch(10_000) });
    } catch (e) {
      req.log.warn({ err: e, shop }, 'shopify token exchange failed');
      return fail('token_exchange_failed');
    }
    if (!hasRequiredScopes(token.scopes, cfg.shopify.scopes)) return fail('missing_scopes');

    // 5. Store. A shop belongs to at most one brand: the upsert only takes over a row that is ours
    //    or explicitly disconnected, so an active store can't be silently moved between tenants.
    const sealed = await seal(ctx.keys, token.accessToken);
    const actor = `user:${st.user_id}`;
    const integ = await sys.tx(async (tx) => {
      const row = await one(tx,
        `INSERT INTO integrations (brand_id, provider, external_account, access_token_sealed, scopes, status, backfill_status, connected_at)
         VALUES ($1, 'shopify', $2, $3, $4, 'active', 'pending', now())
         ON CONFLICT (provider, external_account) DO UPDATE SET
           brand_id = EXCLUDED.brand_id, access_token_sealed = EXCLUDED.access_token_sealed, scopes = EXCLUDED.scopes,
           status = 'active', status_detail = NULL, connected_at = now(),
           -- Keep an in-flight backfill (it owns a Shopify bulk operation); otherwise start a fresh one.
           backfill_status = CASE WHEN integrations.brand_id = EXCLUDED.brand_id AND integrations.backfill_status = 'running' THEN 'running' ELSE 'pending' END,
           backfill_cursor = CASE WHEN integrations.brand_id = EXCLUDED.brand_id AND integrations.backfill_status = 'running' THEN integrations.backfill_cursor ELSE NULL END
         WHERE integrations.brand_id = EXCLUDED.brand_id OR integrations.status = 'disconnected'
         RETURNING id, backfill_status`,
        [brandId, shop, sealed, token.scopes]);
      if (!row) return null;
      // One store per brand: connecting a different store replaces the previous connection.
      const replaced = await many(tx,
        `UPDATE integrations SET status = 'disconnected', status_detail = $3, access_token_sealed = NULL
         WHERE brand_id = $1 AND provider = 'shopify' AND id <> $2 AND status <> 'disconnected' RETURNING id`, [brandId, row.id, `Replaced by ${shop}`]);
      if (row.backfill_status === 'pending') {
        await enqueue(tx, 'shopify.backfill', { integrationId: row.id }, { brandId, lane: 'bulk', dedupeKey: `backfill:${row.id}` });
      }
      await audit(tx, { orgId: m.org_id, brandId, actor, action: 'integration.connected', target: `integration:${row.id}`, detail: { provider: 'shopify', shop, scopes: token.scopes, replaced: replaced.map((r) => r.id) }, ip: req.ip });
      return row;
    });
    if (!integ) {
      await audit(sys.pool, { orgId: m.org_id, brandId, actor, action: 'integration.connect_refused', detail: { provider: 'shopify', shop, reason: 'shop connected to another brand' }, ip: req.ip });
      return fail('shop_connected_elsewhere');
    }

    // 6. Webhook subscriptions. Not fatal: the store is connected and backfill runs regardless;
    //    the failure is shown on the card so the merchant can reconnect once it is fixed.
    try {
      const client = new ShopifyGraphQL({ shop, accessToken: token.accessToken, apiVersion: cfg.shopify.apiVersion, maxRetries: 2, fetchImpl: timedFetch(10_000) });
      await registerWebhooks(client, shopifyWebhookUrl);
    } catch (e) {
      req.log.warn({ err: e, shop }, 'shopify webhook registration failed');
      await sys.query(`UPDATE integrations SET status_detail = $2 WHERE id = $1`,
        [integ.id, `Webhook registration failed: ${String((e as Error).message).slice(0, 300)}`]);
    }
    return reply.header('Cache-Control', 'no-store').redirect(webIntegrationsUrl(ctx, brandId, { connected: 'shopify' }), 302);
  });

  // ---------- inbound webhooks (raw body) ----------

  // Encapsulated child context: the raw-buffer parsers below apply to these two routes only, so
  // the brand routes above and every other plugin keep Fastify's normal JSON parsing.
  const sesTopics = parseTopicAllowlist(process.env.SES_SNS_TOPIC_ARNS);
  const production = process.env.NODE_ENV === 'production';
  if (production && !sesTopics.length) app.log.warn('SES_SNS_TOPIC_ARNS is not set: /webhooks/ses will refuse all messages');

  await app.register(async (hooks) => {
    hooks.removeContentTypeParser(['application/json', 'text/plain']);
    hooks.addContentTypeParser(['application/json', 'text/plain'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    // route() has no bodyLimit option; the hook must be added before the routes it applies to.
    hooks.addHook('onRoute', (opts) => {
      if (opts.url === '/webhooks/shopify') opts.bodyLimit = SHOPIFY_WEBHOOK_BODY_LIMIT;
      if (opts.url === '/webhooks/ses') opts.bodyLimit = SNS_BODY_LIMIT;
    });

    route(hooks, {
      method: 'POST', url: '/webhooks/shopify', summary: 'Shopify webhooks (HMAC-verified, includes compliance topics)', public: true,
      // Shopify delivers from a shared pool of IPs and bursts during sales; the per-IP default is too low.
      config: { rateLimit: { max: 6000, timeWindow: '1 minute' } },
    }, async (req, reply) => {
      if (!cfg.shopify.apiSecret) return reply.status(503).send({ error: { code: 'not_configured', message: 'Shopify app not configured on this server' } });
      const raw = Buffer.isBuffer(req.body) ? req.body : null;
      // Authenticate before looking at anything else in the request.
      if (!raw || !verifyWebhookHmac(raw, req.headers['x-shopify-hmac-sha256'] as string | undefined, cfg.shopify.apiSecret)) {
        return reply.status(401).send({ error: { code: 'unauthorized', message: 'Invalid webhook signature' } });
      }
      const h = parseWebhookHeaders(req.headers);
      if (!h || !isValidShopDomain(h.shop) || h.webhookId.length > 255 || h.topic.length > 128) {
        return reply.status(400).send({ error: { code: 'invalid_request', message: 'Missing or malformed Shopify webhook headers' } });
      }
      // Every header (webhook id, shop, topic, triggered-at) is unsigned: only the body is covered by
      // the app-wide secret, which is shared by all shops. So: refuse deliveries outside Shopify's
      // retry window, cross-check any shop identity inside the signed body against the header, and
      // deduplicate on the signed bytes themselves so a captured body cannot be replayed under a
      // fresh webhook id or another shop's domain.
      if (!h.triggeredAt) {
        return reply.status(400).send({ error: { code: 'invalid_request', message: 'Missing or malformed X-Shopify-Triggered-At' } });
      }
      const age = Date.now() - h.triggeredAt.getTime();
      if (age > SHOPIFY_WEBHOOK_MAX_AGE_MS || age < -SHOPIFY_WEBHOOK_FUTURE_SKEW_MS) {
        req.log.warn({ shop: h.shop, topic: h.topic, triggeredAt: h.triggeredAt }, 'Shopify webhook outside the accepted delivery window');
        return reply.status(400).send({ error: { code: 'stale_webhook', message: 'Webhook is outside the accepted delivery window' } });
      }
      const text = raw.toString('utf8');
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      } catch {
        return reply.status(400).send({ error: { code: 'invalid_request', message: 'Webhook body is not a JSON object' } });
      }
      const bodyShop = payloadShopDomain(parsed);
      if (bodyShop && bodyShop !== h.shop.toLowerCase()) {
        req.log.warn({ shop: h.shop, topic: h.topic }, 'Shopify webhook shop header does not match the signed payload');
        return reply.status(401).send({ error: { code: 'unauthorized', message: 'Shop domain does not match the signed payload' } });
      }
      const payloadSha = sha256(`${h.topic}\n${text}`);
      await sys.tx(async (tx) => {
        const integ = await one(tx, `SELECT brand_id FROM integrations WHERE provider = 'shopify' AND external_account = $1`, [h.shop]);
        // The raw text goes straight to jsonb so 64-bit Shopify ids keep full precision. A conflict on
        // either the delivery id or the signed-payload hash is a redelivery/replay: store nothing.
        const row = await one(tx,
          `INSERT INTO inbound_webhooks (provider, external_id, topic, account, brand_id, triggered_at, payload, payload_sha256)
           VALUES ('shopify', $1, $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT DO NOTHING RETURNING id`,
          [h.webhookId, h.topic, h.shop, integ?.brand_id ?? null, h.triggeredAt, stripJsonNul(text), payloadSha]);
        if (row) await enqueue(tx, 'shopify.webhook', { webhookId: Number(row.id) }, { brandId: integ?.brand_id ?? null, dedupeKey: String(row.id) });
      });
      // 200 for first delivery and redelivery alike: Shopify only needs to know we have it.
      return { ok: true };
    });

    route(hooks, {
      method: 'POST', url: '/webhooks/ses', summary: 'SES feedback via SNS (signature-verified)', public: true,
      config: { rateLimit: { max: 6000, timeWindow: '1 minute' } },
    }, async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : null;
      let msg: SnsMessage;
      try {
        msg = JSON.parse(raw ? raw.toString('utf8') : '') as SnsMessage;
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('not an object');
      } catch {
        return reply.status(400).send({ error: { code: 'invalid_request', message: 'Body is not an SNS JSON message' } });
      }
      const type = msg.Type;
      if (type !== 'Notification' && type !== 'SubscriptionConfirmation' && type !== 'UnsubscribeConfirmation') {
        return reply.status(400).send({ error: { code: 'invalid_request', message: 'Unsupported SNS message type' } });
      }
      if (typeof msg.TopicArn !== 'string' || !TOPIC_ARN.test(msg.TopicArn) || typeof msg.MessageId !== 'string' || !msg.MessageId || msg.MessageId.length > 255) {
        return reply.status(400).send({ error: { code: 'invalid_request', message: 'Malformed SNS message' } });
      }
      // A valid SNS signature only proves AWS sent it, not that it is OUR topic: anyone can create a
      // topic and subscribe this URL. The allowlist is required in production.
      if ((production && !sesTopics.length) || (sesTopics.length && !sesTopics.includes(msg.TopicArn))) {
        req.log.warn({ topicArn: msg.TopicArn }, 'SNS message from a topic that is not allowlisted');
        return reply.status(403).send({ error: { code: 'forbidden', message: 'Topic not allowed' } });
      }
      let valid: boolean;
      try {
        valid = await verifySnsSignature(msg);
      } catch (e) {
        // SNS retries 5xx but not 4xx: a cert outage must not permanently drop a complaint.
        if (e instanceof SnsCertUnavailableError) {
          req.log.warn({ err: e }, 'SNS certificate unavailable; asking SNS to retry');
          return reply.status(503).send({ error: { code: 'unavailable', message: 'Signing certificate temporarily unavailable' } });
        }
        throw e;
      }
      if (!valid) return reply.status(403).send({ error: { code: 'forbidden', message: 'Invalid SNS signature' } });
      // The signed Timestamp bounds replay of a captured message once its dedupe row is gone.
      const stale = snsTimestampProblem(msg);
      if (stale) {
        req.log.warn({ topicArn: msg.TopicArn, problem: stale }, 'SNS message outside the accepted time window');
        return reply.status(400).send({ error: { code: 'stale_message', message: `SNS message timestamp is ${stale}` } });
      }

      if (type === 'SubscriptionConfirmation') {
        if (!isValidSnsSubscribeUrl(msg.SubscribeURL, msg.TopicArn)) {
          return reply.status(400).send({ error: { code: 'invalid_request', message: 'Unexpected SubscribeURL' } });
        }
        const res = await fetch(String(msg.SubscribeURL), { signal: AbortSignal.timeout(5_000), redirect: 'error' }).catch((e: Error) => e);
        if (res instanceof Error || !res.ok) {
          req.log.error({ topicArn: msg.TopicArn, err: res instanceof Error ? res : undefined, status: res instanceof Error ? undefined : res.status }, 'SNS subscription confirmation failed');
          return reply.status(502).send({ error: { code: 'upstream_error', message: 'Could not confirm the SNS subscription' } });
        }
        req.log.info({ topicArn: msg.TopicArn }, 'SNS subscription confirmed');
        return { ok: true };
      }
      if (type === 'UnsubscribeConfirmation') {
        req.log.warn({ topicArn: msg.TopicArn }, 'SNS subscription removed; SES feedback will stop arriving for this topic');
        return { ok: true };
      }
      await sys.tx((tx) => storeSesNotification(tx, msg));
      return { ok: true };
    });
  });
}
