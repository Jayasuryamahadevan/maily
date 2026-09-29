import { createHmac, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@relay/core';
import { Db, one, many } from '@relay/db';
import { snsStringToSign, type SnsMessage } from '@relay/mail';
import { isValidSnsSubscribeUrl, parseTopicAllowlist, storeSesNotification, stripJsonNul } from './routes/integrations.js';
import { buildApp } from './main.js';

// Crosses the HTTP boundary for the Shopify OAuth flow and both webhook receivers. Shopify itself
// is never contacted: the token exchange and GraphQL calls go through a stubbed global fetch.
const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'https://api.relay.test';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';
process.env.LOG_LEVEL ??= 'warn';

const SECRET = 'shpss_integration_test_secret';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:relay-ses-feedback';
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const worker = new Db(process.env.DATABASE_URL_WORKER, 2);
const run = randomUUID().slice(0, 8);
const orgId = randomUUID();
const brandId = randomUUID();
const otherBrandId = randomUUID();
const userId = randomUUID();
const keyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const sessionToken = `integration-session-${run}-${randomUUID()}`;
const csrf = `csrf-${run}`;
const cookie = `relay_session=${sessionToken}`;
const shop = `relay-int-${run}.myshopify.com`;
const otherShop = `relay-int-other-${run}.myshopify.com`;
const sesMessageIds: string[] = [];
let app: Awaited<ReturnType<typeof buildApp>>['app'];
let bare: Awaited<ReturnType<typeof buildApp>>['app'];

function signedQuery(q: Record<string, string>) {
  const msg = Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join('&');
  return new URLSearchParams({ ...q, hmac: createHmac('sha256', SECRET).update(msg).digest('hex') }).toString();
}

async function newState(o: { brand?: string; shop?: string; expired?: boolean } = {}) {
  const state = `st-${randomUUID()}`;
  await worker.query(`INSERT INTO oauth_states (state, brand_id, provider, shop, user_id, expires_at) VALUES ($1,$2,'shopify',$3,$4, now() + $5::interval)`,
    [state, o.brand ?? brandId, o.shop ?? shop, userId, o.expired ? '-1 minute' : '10 minutes']);
  return state;
}

/** Fake Shopify: token exchange + webhook list/create GraphQL. */
function stubShopify(o: { scope?: string; tokenStatus?: number } = {}) {
  const calls: { url: string; body: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/admin/oauth/access_token')) {
      if (o.tokenStatus) return json({ error: 'nope' }, o.tokenStatus);
      return json({ access_token: 'shpat_plaintext_token', scope: o.scope ?? 'read_customers,read_orders,read_products,read_checkouts' });
    }
    if (url.includes('/graphql.json')) {
      if (String(body.query).includes('webhookSubscriptionCreate')) return json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: 'x', topic: body.variables.topic }, userErrors: [] } } });
      return json({ data: { webhookSubscriptions: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    return json({}, 404);
  }));
  return calls;
}

const NOW_ISO = new Date().toISOString();
function shopifyWebhook(body: string, o: { id?: string; topic?: string; hmac?: string; shopDomain?: string; triggeredAt?: string | null } = {}) {
  return app.inject({
    method: 'POST', url: '/webhooks/shopify', payload: body,
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': o.hmac ?? createHmac('sha256', SECRET).update(body).digest('base64'),
      'x-shopify-topic': o.topic ?? 'orders/create',
      'x-shopify-shop-domain': o.shopDomain ?? shop,
      'x-shopify-webhook-id': o.id ?? randomUUID(),
      'x-shopify-api-version': '2026-07',
      ...(o.triggeredAt === null ? {} : { 'x-shopify-triggered-at': o.triggeredAt ?? NOW_ISO }),
    },
  });
}

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Integrations API test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Integrations test',$3), ($4,$2,'Integrations test 2',$5)`,
    [brandId, orgId, `int-${run}`, otherBrandId, `int2-${run}`]);
  await owner.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `integrations-${run}@example.test`]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'admin')`, [orgId, userId]);
  await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, expires_at) VALUES ($1,$2,$3, now() + interval '1 hour')`, [sha256(sessionToken), userId, csrf]);
  await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes) VALUES ($1,$2,'int test',$3,$4,$5)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), ['lists:read', 'lists:write', 'settings:read']]);

  process.env.SHOPIFY_API_KEY = '';
  process.env.SHOPIFY_API_SECRET = '';
  ({ app: bare } = await buildApp());
  process.env.SHOPIFY_API_KEY = 'test-api-key';
  process.env.SHOPIFY_API_SECRET = SECRET;
  process.env.SES_SNS_TOPIC_ARNS = TOPIC;
  ({ app } = await buildApp());
});

afterEach(() => { vi.unstubAllGlobals(); });

afterAll(async () => {
  await Promise.all([app.close(), bare.close()]);
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    const hooks = await many(tx, `SELECT id FROM inbound_webhooks WHERE account = ANY($1) OR (provider = 'ses' AND external_id = ANY($2))`, [[shop, otherShop], sesMessageIds]);
    await tx.query(`DELETE FROM jobs WHERE kind IN ('shopify.webhook','ses.feedback') AND payload->>'webhookId' = ANY($1)`, [hooks.map((h) => String(h.id))]);
    await tx.query(`DELETE FROM inbound_webhooks WHERE id = ANY($1)`, [hooks.map((h) => h.id)]);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1)`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1) OR org_id = $2`, [[brandId, otherBrandId], orgId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await tx.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1 OR subject LIKE $2`, [`http:%:user:${userId}`, `http:%:key:${keyId}`]);
  await Promise.all([owner.end(), worker.end()]);
});

describe('Shopify OAuth install', () => {
  it('returns 503 (or a web redirect for browsers) when the Shopify app is not configured', async () => {
    const url = `/v1/integrations/shopify/install?brandId=${brandId}&shop=${shop}`;
    const r = await bare.inject({ method: 'GET', url, headers: { cookie } });
    expect(r.statusCode).toBe(503);
    expect(r.json().error.message).toMatch(/not configured/);
    const browser = await bare.inject({ method: 'GET', url, headers: { cookie, accept: 'text/html,application/xhtml+xml' } });
    expect(browser.statusCode).toBe(302);
    expect(browser.headers.location).toBe(`http://localhost:3000/b/${brandId}/integrations?error=not_configured`);
    const list = await bare.inject({ method: 'GET', url: `/v1/brands/${brandId}/integrations`, headers: { cookie } });
    expect(list.json().providers).toEqual({ shopify: { configured: false } });
  });

  it('requires a signed-in user with settings:write and a valid shop', async () => {
    expect((await app.inject({ method: 'GET', url: `/v1/integrations/shopify/install?brandId=${brandId}&shop=${shop}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/v1/integrations/shopify/install?brandId=${brandId}&shop=${shop}`, headers: { authorization: `Bearer ${apiKey}` } })).statusCode).toBe(403);
    const bad = await app.inject({ method: 'GET', url: `/v1/integrations/shopify/install?brandId=${brandId}&shop=evil.com`, headers: { cookie } });
    expect(bad.statusCode).toBe(422);
    const foreign = await app.inject({ method: 'GET', url: `/v1/integrations/shopify/install?brandId=${randomUUID()}&shop=${shop}`, headers: { cookie } });
    expect(foreign.statusCode).toBe(404);
  });

  it('stores a bound, expiring state and redirects to Shopify', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/integrations/shopify/install?brandId=${brandId}&shop=${shop.toUpperCase()}`, headers: { cookie } });
    expect(r.statusCode).toBe(302);
    const loc = new URL(String(r.headers.location));
    expect(loc.origin + loc.pathname).toBe(`https://${shop}/admin/oauth/authorize`);
    expect(loc.searchParams.get('client_id')).toBe('test-api-key');
    // Shopify returns through the web origin's /api proxy so the browser retains the session that
    // started the install; the proxy forwards the callback to the API route.
    expect(loc.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/v1/integrations/shopify/callback');
    const st = await one(worker.pool, `SELECT brand_id, shop, user_id, expires_at FROM oauth_states WHERE state = $1`, [loc.searchParams.get('state')]);
    expect(st).toMatchObject({ brand_id: brandId, shop, user_id: userId });
    const ttl = new Date(st!.expires_at).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(9 * 60_000);
    expect(ttl).toBeLessThanOrEqual(10 * 60_000 + 5_000);
  });
});

describe('Shopify OAuth callback', () => {
  // The production redirect reaches this API route through the web app's /api proxy, carrying the
  // installer's session cookie. It prevents a forwarded OAuth callback from linking a shop to the
  // wrong Relay account.
  const cb = (q: Record<string, string>) => app.inject({ method: 'GET', url: `/v1/integrations/shopify/callback?${signedQuery(q)}`, headers: { cookie } });

  it('rejects a bad HMAC without consuming the state', async () => {
    const state = await newState();
    const qs = signedQuery({ shop, code: 'c', state, timestamp: '1700000000' }).replace('code=c', 'code=tampered');
    const r = await app.inject({ method: 'GET', url: `/v1/integrations/shopify/callback?${qs}` });
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('signature is invalid');
    expect(await one(worker.pool, `SELECT 1 FROM oauth_states WHERE state = $1`, [state])).not.toBeNull();
  });

  it('rejects unknown, expired and shop-mismatched states, consuming them', async () => {
    const unknown = await cb({ shop, code: 'c', state: 'never-issued', timestamp: '1700000000' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).toContain('expired or was already used');

    const expired = await newState({ expired: true });
    const r1 = await cb({ shop, code: 'c', state: expired, timestamp: '1700000000' });
    expect(r1.statusCode).toBe(302);
    expect(r1.headers.location).toBe(`http://localhost:3000/b/${brandId}/integrations?error=state_expired`);
    expect(await one(worker.pool, `SELECT 1 FROM oauth_states WHERE state = $1`, [expired])).toBeNull();

    const mismatch = await newState({ shop: otherShop });
    const r2 = await cb({ shop, code: 'c', state: mismatch, timestamp: '1700000000' });
    expect(r2.headers.location).toContain('error=shop_mismatch');
    // Single use: the same (validly signed) callback cannot be replayed.
    const r3 = await cb({ shop: otherShop, code: 'c', state: mismatch, timestamp: '1700000000' });
    expect(r3.statusCode).toBe(400);
  });

  it('refuses tokens missing required scopes and failed exchanges', async () => {
    stubShopify({ scope: 'read_orders' });
    const r = await cb({ shop, code: 'c', state: await newState(), timestamp: '1700000000' });
    expect(r.headers.location).toContain('error=missing_scopes');
    stubShopify({ tokenStatus: 400 });
    const r2 = await cb({ shop, code: 'c', state: await newState(), timestamp: '1700000000' });
    expect(r2.headers.location).toContain('error=token_exchange_failed');
    expect(await one(worker.pool, `SELECT 1 FROM integrations WHERE external_account = $1`, [shop])).toBeNull();
  });

  it('connects: seals the token, enqueues backfill, registers webhooks, audits, redirects to the web app', async () => {
    const calls = stubShopify();
    const r = await cb({ shop, code: 'good-code', state: await newState(), timestamp: '1700000000' });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`http://localhost:3000/b/${brandId}/integrations?connected=shopify`);
    expect(calls[0]!.body).toEqual({ client_id: 'test-api-key', client_secret: SECRET, code: 'good-code' });
    const creates = calls.filter((c) => String(c.body?.query).includes('webhookSubscriptionCreate'));
    expect(creates.length).toBeGreaterThan(10);
    expect(creates[0]!.body.variables.sub).toEqual({ uri: 'https://api.relay.test/webhooks/shopify', format: 'JSON' });

    const integ = await one(worker.pool, `SELECT * FROM integrations WHERE external_account = $1`, [shop]);
    expect(integ).toMatchObject({ brand_id: brandId, status: 'active', backfill_status: 'pending', status_detail: null });
    expect(integ!.access_token_sealed).toMatch(/^v1:/);
    expect(integ!.access_token_sealed).not.toContain('shpat_plaintext_token');
    expect(integ!.connected_at).not.toBeNull();
    const job = await one(worker.pool, `SELECT lane, dedupe_key FROM jobs WHERE kind = 'shopify.backfill' AND payload->>'integrationId' = $1`, [integ!.id]);
    expect(job).toEqual({ lane: 'bulk', dedupe_key: `backfill:${integ!.id}` });
    expect(await one(worker.pool, `SELECT 1 FROM audit_log WHERE brand_id = $1 AND action = 'integration.connected'`, [brandId])).not.toBeNull();

    const list = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/integrations`, headers: { cookie } });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.providers).toEqual({ shopify: { configured: true } });
    expect(body.data[0]).toMatchObject({ type: 'shopify', status: 'connected', shop, backfill: { status: 'pending' }, lastWebhookAt: null, error: null });
    expect(JSON.stringify(body)).not.toMatch(/access|sealed|scopes|shpat/i);
  });

  it('records webhook registration failure without failing the connection', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/access_token')
      ? new Response(JSON.stringify({ access_token: 'shpat_2', scope: 'read_customers,read_orders,read_products,read_checkouts' }), { status: 200 })
      : new Response(JSON.stringify({ errors: 'Invalid API key or access token' }), { status: 401 })));
    const r = await cb({ shop, code: 'again', state: await newState(), timestamp: '1700000001' });
    expect(r.headers.location).toContain('connected=shopify');
    const integ = await one(worker.pool, `SELECT status, status_detail FROM integrations WHERE external_account = $1`, [shop]);
    expect(integ!.status).toBe('active');
    expect(integ!.status_detail).toMatch(/^Webhook registration failed/);
  });

  it('refuses to move a shop that is connected to a different brand', async () => {
    stubShopify();
    const r = await cb({ shop, code: 'c', state: await newState({ brand: otherBrandId }), timestamp: '1700000000' });
    expect(r.headers.location).toBe(`http://localhost:3000/b/${otherBrandId}/integrations?error=shop_connected_elsewhere`);
    expect((await one(worker.pool, `SELECT brand_id FROM integrations WHERE external_account = $1`, [shop]))!.brand_id).toBe(brandId);
    expect(await one(worker.pool, `SELECT 1 FROM audit_log WHERE brand_id = $1 AND action = 'integration.connect_refused'`, [otherBrandId])).not.toBeNull();
  });
});

describe('Shopify webhooks', () => {
  it('stores a verified delivery with its job, and redelivery is idempotent', async () => {
    const id = randomUUID();
    // 64-bit ids must survive untouched (JSON.parse would round this one).
    const body = `{"id":9007199254740993,"email":"buyer-${run}@example.test","total_price":"10.00"}`;
    const r = await shopifyWebhook(body, { id });
    expect(r.statusCode).toBe(200);
    const w = await one(worker.pool, `SELECT id, topic, account, brand_id, triggered_at, status, payload::text AS payload FROM inbound_webhooks WHERE provider = 'shopify' AND external_id = $1`, [id]);
    expect(w).toMatchObject({ topic: 'orders/create', account: shop, brand_id: brandId, status: 'pending' });
    expect(new Date(w!.triggered_at).toISOString()).toBe(NOW_ISO);
    expect(w!.payload).toContain('9007199254740993');
    const jobs = await many(worker.pool, `SELECT brand_id, dedupe_key FROM jobs WHERE kind = 'shopify.webhook' AND payload->>'webhookId' = $1`, [String(w!.id)]);
    expect(jobs).toEqual([{ brand_id: brandId, dedupe_key: String(w!.id) }]);

    const again = await shopifyWebhook(body, { id });
    expect(again.statusCode).toBe(200);
    expect(await many(worker.pool, `SELECT id FROM inbound_webhooks WHERE provider = 'shopify' AND external_id = $1`, [id])).toHaveLength(1);
  });

  it('accepts compliance topics for shops without an integration', async () => {
    const id = randomUUID();
    const body = JSON.stringify({ shop_id: 1, shop_domain: otherShop });
    // The signed body names the shop: a header claiming another shop is refused.
    expect((await shopifyWebhook(body, { id: randomUUID(), topic: 'shop/redact', shopDomain: shop })).statusCode).toBe(401);
    const r = await shopifyWebhook(body, { id, topic: 'shop/redact', shopDomain: otherShop });
    expect(r.statusCode).toBe(200);
    expect(await one(worker.pool, `SELECT brand_id, topic FROM inbound_webhooks WHERE provider = 'shopify' AND external_id = $1`, [id])).toEqual({ brand_id: null, topic: 'shop/redact' });
  });

  it('stores payloads containing a NUL escape instead of failing forever', async () => {
    expect(stripJsonNul('{"a":"x\\u0000y","b":"\\\\u0000"}')).toBe('{"a":"xy","b":"\\\\u0000"}');
    const id = randomUUID();
    const r = await shopifyWebhook(`{"id":3,"run":"${run}","note":"bad\\u0000byte"}`, { id });
    expect(r.statusCode).toBe(200);
    expect((await one(worker.pool, `SELECT payload FROM inbound_webhooks WHERE provider = 'shopify' AND external_id = $1`, [id]))!.payload).toEqual({ id: 3, run, note: 'badbyte' });
  });

  it('refuses replays: a signed body under a fresh id or another shop header, and stale or future deliveries', async () => {
    const body = `{"id":77,"email":"replay-${run}@example.test"}`;
    const first = randomUUID();
    expect((await shopifyWebhook(body, { id: first })).statusCode).toBe(200);
    // Headers are unsigned: a new webhook id, or another shop's domain, does not make it a new delivery.
    expect((await shopifyWebhook(body, { id: randomUUID() })).statusCode).toBe(200);
    expect((await shopifyWebhook(body, { id: randomUUID(), shopDomain: otherShop })).statusCode).toBe(200);
    const rows = await many(worker.pool, `SELECT external_id, account FROM inbound_webhooks WHERE provider = 'shopify' AND payload->>'email' = $1`, [`replay-${run}@example.test`]);
    expect(rows).toEqual([{ external_id: first, account: shop }]);

    const fresh = `{"id":78,"run":"${run}"}`;
    const stale = await shopifyWebhook(fresh, { triggeredAt: new Date(Date.now() - 73 * 3600_000).toISOString() });
    expect(stale.statusCode).toBe(400);
    expect(stale.json().error.code).toBe('stale_webhook');
    expect((await shopifyWebhook(fresh, { triggeredAt: new Date(Date.now() + 3600_000).toISOString() })).statusCode).toBe(400);
    expect((await shopifyWebhook(fresh, { triggeredAt: null })).statusCode).toBe(400);
    // Shopify's own retries (hours later) are still accepted.
    expect((await shopifyWebhook(fresh, { triggeredAt: new Date(Date.now() - 47 * 3600_000).toISOString() })).statusCode).toBe(200);
  });

  it('rejects bad signatures and re-serialized bodies with 401, storing nothing', async () => {
    const id = randomUUID();
    const body = '{"id": 1, "note": "spaced"}';
    const sig = createHmac('sha256', SECRET).update(body).digest('base64');
    expect((await shopifyWebhook(body, { id, hmac: createHmac('sha256', 'wrong').update(body).digest('base64') })).statusCode).toBe(401);
    expect((await shopifyWebhook(JSON.stringify(JSON.parse(body)), { id, hmac: sig })).statusCode).toBe(401);
    expect((await shopifyWebhook(body, { id, hmac: '' })).statusCode).toBe(401);
    expect(await one(worker.pool, `SELECT 1 FROM inbound_webhooks WHERE provider = 'shopify' AND external_id = $1`, [id])).toBeNull();
  });

  it('rejects signed deliveries with missing headers', async () => {
    const body = '{"id":2}';
    const r = await app.inject({ method: 'POST', url: '/webhooks/shopify', payload: body,
      headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': createHmac('sha256', SECRET).update(body).digest('base64') } });
    expect(r.statusCode).toBe(400);
  });

  it('leaves JSON parsing untouched for every other route', async () => {
    const r = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/lists`, headers: { authorization: `Bearer ${apiKey}` }, payload: { name: `Parser check ${run}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ name: `Parser check ${run}` });
    const invalid = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/lists`, headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, payload: '{broken' });
    expect(invalid.statusCode).toBe(400);
  });
});

describe('brand integration controls', () => {
  it('reports durable health and deduplicates a human-requested reconciliation', async () => {
    const integ = await one(worker.pool, `SELECT id FROM integrations WHERE external_account = $1`, [shop]);
    await worker.query(
      `UPDATE integrations
       SET status = 'active', status_detail = NULL, backfill_status = 'done', backfill_cursor = NULL,
           last_reconciled_at = now(), last_reconciliation = '{"checked":12}'::jsonb
       WHERE id = $1`, [integ!.id]);

    const list = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/integrations`, headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json().data[0]).toMatchObject({
      type: 'shopify',
      health: { state: 'healthy', checks: expect.arrayContaining([expect.objectContaining({ key: 'reconciliation', state: 'pass' })]) },
      lastReconciliation: { checked: 12 },
    });

    // The operating brief joins independent marketer concerns without leaking raw profiles,
    // webhook payloads or provider credentials. Its only attention item here is a real, human
    // approval boundary; every other required source is ready.
    await worker.query(`UPDATE brands SET review_status = 'approved', send_status = 'active', postal_address = '1 Main Street' WHERE id = $1`, [brandId]);
    await worker.query(`INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'subscribed')`, [brandId, `brief-${run}@example.test`]);
    const template = await one(worker.pool,
      `INSERT INTO templates (brand_id, name, format, source) VALUES ($1,$2,'html','<p>Hello</p>') RETURNING id`, [brandId, `Brief ${run}`]);
    await worker.query(
      `INSERT INTO sending_domains (brand_id, domain, return_path_domain, dkim_selector, dkim_private_key_sealed, dkim_public_key, status)
       VALUES ($1,$2,$3,'relay','sealed-for-test','test-key','verified')`, [brandId, `mail-${run}.example.test`, `bounce.mail-${run}.example.test`]);
    await worker.query(`INSERT INTO campaigns (brand_id, name, status, template_id) VALUES ($1,$2,'pending_approval',$3)`, [brandId, `Awaiting review ${run}`, template!.id]);
    await worker.query(`INSERT INTO flows (brand_id, name, status, definition, trigger_type) VALUES ($1,$2,'live','{}','api')`, [brandId, `Lifecycle ${run}`]);
    const operating = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/operations/brief`, headers: { cookie } });
    expect(operating.statusCode).toBe(200);
    expect(operating.json()).toMatchObject({
      state: 'attention', blockers: 0, needsAttention: 1,
      areas: expect.arrayContaining([
        expect.objectContaining({ key: 'audience', state: 'pass' }),
        expect.objectContaining({ key: 'content', state: 'pass' }),
        expect.objectContaining({ key: 'campaigns', state: 'attention' }),
        expect.objectContaining({ key: 'automations', state: 'pass' }),
        expect.objectContaining({ key: 'deliverability', state: 'pass' }),
        expect.objectContaining({ key: 'commerce', state: 'pass' }),
      ]),
    });

    const mut = { cookie, 'x-relay-csrf': csrf };
    const r1 = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/integrations/shopify/reconcile`, headers: mut });
    expect(r1.statusCode).toBe(202);
    expect(r1.json()).toEqual({ status: 'queued' });
    const r2 = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/integrations/shopify/reconcile`, headers: mut });
    expect(r2.statusCode).toBe(202);
    expect(r2.json()).toEqual({ status: 'already_queued' });
    expect(await many(worker.pool, `SELECT id FROM jobs WHERE kind = 'shopify.reconcile' AND payload->>'integrationId' = $1 AND status = 'queued'`, [integ!.id])).toHaveLength(1);
    expect(await one(worker.pool, `SELECT 1 FROM audit_log WHERE brand_id = $1 AND action = 'integration.reconciliation_requested'`, [brandId])).not.toBeNull();
    // Even an API key deliberately granted settings:write cannot import recent events that may
    // trigger live flows; the UI action is a human control boundary.
    await worker.query(`UPDATE api_keys SET scopes = ARRAY['settings:read','settings:write']::text[] WHERE id = $1`, [keyId]);
    expect((await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/integrations/shopify/reconcile`, headers: { authorization: `Bearer ${apiKey}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/operations/brief`, headers: { authorization: `Bearer ${apiKey}` } })).statusCode).toBe(403);
  });

  it('re-syncs (deduplicated) and disconnects, clearing the token', async () => {
    const mut = { cookie, 'x-relay-csrf': csrf };
    const integ = await one(worker.pool, `SELECT id FROM integrations WHERE external_account = $1`, [shop]);
    const r1 = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/integrations/shopify/backfill`, headers: mut });
    expect(r1.statusCode).toBe(202);
    expect(r1.json()).toEqual({ status: 'pending' });
    await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/integrations/shopify/backfill`, headers: mut });
    expect(await many(worker.pool, `SELECT 1 FROM jobs WHERE kind = 'shopify.backfill' AND payload->>'integrationId' = $1 AND status = 'queued'`, [integ!.id])).toHaveLength(1);

    expect((await app.inject({ method: 'DELETE', url: `/v1/brands/${brandId}/integrations/shopify`, headers: { cookie } })).statusCode).toBe(403);
    const del = await app.inject({ method: 'DELETE', url: `/v1/brands/${brandId}/integrations/shopify`, headers: mut });
    expect(del.statusCode).toBe(200);
    const after = await one(worker.pool, `SELECT status, access_token_sealed FROM integrations WHERE id = $1`, [integ!.id]);
    expect(after).toEqual({ status: 'disconnected', access_token_sealed: null });
    expect((await app.inject({ method: 'DELETE', url: `/v1/brands/${brandId}/integrations/shopify`, headers: mut })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/integrations/shopify/backfill`, headers: mut })).statusCode).toBe(422);
  });

  it('lets a disconnected shop be connected to another brand', async () => {
    stubShopify();
    const state = await newState({ brand: otherBrandId });
    const r = await app.inject({
      method: 'GET',
      url: `/v1/integrations/shopify/callback?${signedQuery({ shop, code: 'c', state, timestamp: '1700000002' })}`,
      headers: { cookie },
    });
    expect(r.headers.location).toContain(`/b/${otherBrandId}/integrations?connected=shopify`);
    expect((await one(worker.pool, `SELECT brand_id FROM integrations WHERE external_account = $1`, [shop]))!.brand_id).toBe(otherBrandId);
  });
});

describe('SES feedback via SNS', () => {
  const envelope = (o: Record<string, unknown> = {}) => ({
    Type: 'Notification', MessageId: randomUUID(), TopicArn: TOPIC, Timestamp: '2026-09-20T18:03:13.000Z',
    Message: JSON.stringify({ notificationType: 'Bounce', mail: { messageId: 'ses-1' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'x@example.test' }] } }),
    SignatureVersion: '1', Signature: 'AAAA', SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-x.pem', ...o,
  });
  const post = (msg: unknown) => app.inject({ method: 'POST', url: '/webhooks/ses', headers: { 'content-type': 'text/plain; charset=UTF-8' }, payload: JSON.stringify(msg) });

  it('rejects topics outside the allowlist, forged signatures and garbage', async () => {
    const other = await post(envelope({ TopicArn: 'arn:aws:sns:us-east-1:999999999999:attacker' }));
    expect(other.statusCode).toBe(403);
    expect(other.json().error.message).toBe('Topic not allowed');
    // A cert URL off the AWS host pattern fails verification without any network access.
    const forged = await post(envelope({ SigningCertURL: 'https://evil.example/cert.pem' }));
    expect(forged.statusCode).toBe(403);
    expect(forged.json().error.message).toBe('Invalid SNS signature');
    const unsigned = await post(envelope({ SignatureVersion: undefined }));
    expect(unsigned.statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/webhooks/ses', headers: { 'content-type': 'text/plain' }, payload: 'not json' })).statusCode).toBe(400);
    expect((await post({ Type: 'Weird', MessageId: 'x', TopicArn: TOPIC })).statusCode).toBe(400);
  });

  it('stores a verified notification as the SNS envelope with an idempotent job', async () => {
    const msg = envelope();
    sesMessageIds.push(msg.MessageId);
    const first = await worker.tx((tx) => storeSesNotification(tx, msg));
    expect(first.duplicate).toBe(false);
    const again = await worker.tx((tx) => storeSesNotification(tx, msg));
    expect(again).toEqual({ id: null, duplicate: true });
    const w = await one(worker.pool, `SELECT topic, account, payload FROM inbound_webhooks WHERE id = $1`, [first.id]);
    expect(w).toMatchObject({ topic: 'Bounce', account: TOPIC });
    expect(w!.payload).toMatchObject({ Type: 'Notification', MessageId: msg.MessageId, Message: msg.Message });
    expect(await many(worker.pool, `SELECT dedupe_key FROM jobs WHERE kind = 'ses.feedback' AND payload->>'webhookId' = $1`, [String(first.id)])).toEqual([{ dedupe_key: String(first.id) }]);
  });

  it('refuses a validly signed notification whose signed Timestamp is stale or in the future', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const certUrl = `https://sns.us-east-1.amazonaws.com/SimpleNotificationService-${run}.pem`;
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u) === certUrl
      ? new Response(publicKey.export({ type: 'spki', format: 'pem' }) as string) : new Response('no', { status: 404 }))));
    const signed = (timestamp: string) => {
      const m = envelope({ Timestamp: timestamp, SignatureVersion: '2', SigningCertURL: certUrl });
      m.Signature = createSign('RSA-SHA256').update(snsStringToSign(m as unknown as SnsMessage)!, 'utf8').sign(privateKey, 'base64');
      sesMessageIds.push(m.MessageId);
      return m;
    };
    const stale = await post(signed(new Date(Date.now() - 3 * 3600_000).toISOString()));
    expect(stale.statusCode).toBe(400);
    expect(stale.json().error.code).toBe('stale_message');
    expect((await post(signed(new Date(Date.now() + 3600_000).toISOString()))).statusCode).toBe(400);
    const fresh = signed(new Date(Date.now() - 60_000).toISOString());
    expect((await post(fresh)).statusCode).toBe(200);
    expect(await one(worker.pool, `SELECT topic FROM inbound_webhooks WHERE provider = 'ses' AND external_id = $1`, [fresh.MessageId])).toEqual({ topic: 'Bounce' });
  });

  it('only follows a SubscribeURL that is the AWS confirmation endpoint for the same topic', () => {
    const ok = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=abc`;
    expect(isValidSnsSubscribeUrl(ok, TOPIC)).toBe(true);
    expect(isValidSnsSubscribeUrl(ok.replace('https:', 'http:'), TOPIC)).toBe(false);
    expect(isValidSnsSubscribeUrl(ok.replace('sns.us-east-1.amazonaws.com', 'sns.us-east-1.amazonaws.com.evil.example'), TOPIC)).toBe(false);
    expect(isValidSnsSubscribeUrl(ok.replace('amazonaws.com/', 'amazonaws.com:8443/'), TOPIC)).toBe(false);
    expect(isValidSnsSubscribeUrl(ok.replace('/?', '/redirect?'), TOPIC)).toBe(false);
    expect(isValidSnsSubscribeUrl(ok.replace('ConfirmSubscription', 'Publish'), TOPIC)).toBe(false);
    expect(isValidSnsSubscribeUrl(ok, 'arn:aws:sns:us-east-1:123456789012:other')).toBe(false);
    expect(isValidSnsSubscribeUrl(ok.replace('&Token=abc', ''), TOPIC)).toBe(false);
    expect(parseTopicAllowlist(` ${TOPIC}, ,arn:b `)).toEqual([TOPIC, 'arn:b']);
  });
});
