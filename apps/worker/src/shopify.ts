/**
 * Shopify processing. Webhooks are acknowledged by the API in milliseconds (stored raw in
 * inbound_webhooks) and processed here. Because Shopify webhooks can be dropped or reordered,
 * orders are upserted by id guarded by source updated_at, and a nightly reconciliation job
 * re-reads recently updated orders and customers.
 */
import { unseal } from '@relay/core';
import { one, many, enqueue, upsertProfile, ingestEvent, type Queryable } from '@relay/db';
import {
  ShopifyGraphQL, ShopifyAuthError, startBulkQuery, getBulkOperation, readBulkJsonl, BACKFILL_QUERIES,
  mapCustomer, mapOrder, mapRefund, mapCheckout, mapProduct, toRelayEvents, parseComplianceWebhook, registerWebhooks,
} from '@relay/shopify';
import type { Ctx } from './context.js';
import { erasePerson } from './privacy.js';

async function clientFor(ctx: Ctx, integration: any) {
  if (!integration.access_token_sealed) throw new ShopifyAuthError('Integration has no access token');
  return new ShopifyGraphQL({
    shop: integration.external_account,
    accessToken: await unseal(ctx.keys, integration.access_token_sealed),
    apiVersion: ctx.cfg.shopify.apiVersion,
  });
}

async function markDisconnected(ctx: Ctx, integrationId: string, detail: string) {
  await ctx.db.query(`UPDATE integrations SET status = 'disconnected', status_detail = $2, access_token_sealed = NULL WHERE id = $1`, [integrationId, detail]);
}

export async function applyCustomer(q: Queryable, brandId: string, raw: unknown) {
  const c = mapCustomer(raw);
  if (!c.email && !c.externalId) return;
  await upsertProfile(q, brandId, {
    externalId: `shopify:${c.externalId}`, email: c.email, phone: c.phone, firstName: c.firstName, lastName: c.lastName, country: c.country,
    properties: { shopify_tags: c.tags, shopify_customer_id: c.externalId },
    // Only Shopify's explicit states change consent; "never subscribed" never overrides a Relay opt-in.
    consent: c.consent !== 'never_subscribed' ? { state: c.consent, source: 'shopify', at: c.consentUpdatedAt ?? undefined } : undefined,
  }).catch((e) => {
    // A complainer re-subscribed in Shopify must not be silently re-mailed; keep Relay's suppression.
    if (!String(e.message).includes('Cannot re-subscribe')) throw e;
  });
}

export async function applyOrder(ctx: Ctx, q: Queryable, brandId: string, raw: unknown, topic: string) {
  const o = mapOrder(raw);
  const profileRef = o.customerExternalId ? { externalId: `shopify:${o.customerExternalId}`, email: o.email } : { email: o.email };
  let profileId: string | null = null;
  if (o.email || o.customerExternalId) {
    profileId = (await upsertProfile(q, brandId, profileRef)).profile.id;
  }
  // Upsert guarded by source updated_at: an older webhook arriving late can't overwrite newer data.
  await q.query(
    `INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, refunded, status, tags, line_items, source_updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (brand_id, external_id) DO UPDATE SET
       profile_id = COALESCE(EXCLUDED.profile_id, orders.profile_id), total = EXCLUDED.total, refunded = EXCLUDED.refunded,
       status = EXCLUDED.status, tags = EXCLUDED.tags, line_items = EXCLUDED.line_items,
       source_updated_at = EXCLUDED.source_updated_at, updated_at = now()
     WHERE orders.source_updated_at <= EXCLUDED.source_updated_at`,
    [brandId, o.externalId, profileId, o.placedAt, o.currency, o.total, o.refunded, o.status, o.tags, JSON.stringify(o.lineItems), o.updatedAt]);
  if (!profileId) return;
  for (const ev of toRelayEvents(topic, o)) {
    await ingestEvent(q, brandId, { ...ev, profile: { id: profileId }, source: 'shopify' });
  }
  await enqueue(q, 'attribution.order', { orderExternalId: o.externalId }, { brandId, dedupeKey: `${brandId}:${o.externalId}`, runAt: new Date(Date.now() + 5_000) });
}

export async function processShopifyWebhook(ctx: Ctx, webhookId: number) {
  const w = await one(ctx.db.pool, `SELECT * FROM inbound_webhooks WHERE id = $1`, [webhookId]);
  if (!w || w.status === 'processed') return;
  const integration = await one(ctx.db.pool, `SELECT * FROM integrations WHERE provider = 'shopify' AND external_account = $1`, [w.account]);
  const done = (status: 'processed' | 'ignored', error?: string) =>
    ctx.db.query(`UPDATE inbound_webhooks SET status = $2, error = $3, processed_at = now(), brand_id = $4 WHERE id = $1`,
      [webhookId, status, error ?? null, integration?.brand_id ?? null]);

  const topic: string = w.topic;
  // Compliance topics must be honoured even if the integration is gone.
  if (topic === 'customers/data_request' || topic === 'customers/redact' || topic === 'shop/redact') {
    const c = parseComplianceWebhook(topic, w.payload);
    const kind = c.kind === 'customer_data_request' ? 'export' : c.kind === 'customer_redact' ? 'erase' : 'shop_redact';
    const pr = await one(ctx.db.pool,
      `INSERT INTO privacy_requests (brand_id, kind, subject, source) VALUES ($1,$2,$3,'shopify') RETURNING id`,
      [integration?.brand_id ?? null, kind, JSON.stringify(c)]);
    await enqueue(ctx.db.pool, 'privacy.request', { requestId: pr!.id }, { brandId: integration?.brand_id ?? null });
    return done('processed');
  }
  if (!integration) return done('ignored', 'no integration for shop');
  const brandId: string = integration.brand_id;

  await ctx.db.tx(async (tx) => {
    switch (topic) {
      case 'customers/create': case 'customers/update':
        await applyCustomer(tx, brandId, w.payload); break;
      case 'orders/create': case 'orders/updated': case 'orders/paid': case 'orders/fulfilled': case 'orders/cancelled':
        await applyOrder(ctx, tx, brandId, w.payload, topic); break;
      case 'refunds/create': {
        const rf = mapRefund(w.payload);
        const ord = await one(tx, `SELECT * FROM orders WHERE brand_id = $1 AND external_id = $2`, [brandId, rf.orderExternalId]);
        // Idempotent: a redelivered refund webhook must not double-count the refunded amount.
        const first = await tx.query(`INSERT INTO event_dedupe (brand_id, key, event_id) VALUES ($1, $2, gen_random_uuid()) ON CONFLICT DO NOTHING`,
          [brandId, `shopify:refund-amount:${rf.externalId}`]);
        if (ord && first.rowCount) {
          await tx.query(`UPDATE orders SET refunded = refunded + $3, updated_at = now() WHERE brand_id = $1 AND external_id = $2`, [brandId, rf.orderExternalId, rf.amount]);
        }
        if (ord?.profile_id) {
          const stored = mapOrder({ id: ord.external_id, created_at: ord.placed_at, updated_at: ord.source_updated_at, currency: ord.currency,
            total_price: String(ord.total), tags: (ord.tags ?? []).join(', '), line_items: [] });
          for (const ev of toRelayEvents('refunds/create', rf, stored)) {
            await ingestEvent(tx, brandId, { ...ev, profile: { id: ord.profile_id }, source: 'shopify' });
          }
        }
        await enqueue(tx, 'attribution.order', { orderExternalId: rf.orderExternalId }, { brandId, dedupeKey: `${brandId}:${rf.orderExternalId}` });
        break;
      }
      case 'checkouts/create': case 'checkouts/update': {
        const c = mapCheckout(w.payload);
        if (c.completedAt || (!c.email && !c.customerExternalId)) break;
        const p = await upsertProfile(tx, brandId, c.customerExternalId ? { externalId: `shopify:${c.customerExternalId}`, email: c.email } : { email: c.email });
        for (const ev of toRelayEvents(topic, c)) await ingestEvent(tx, brandId, { ...ev, profile: { id: p.profile.id }, source: 'shopify' });
        break;
      }
      case 'products/create': case 'products/update': {
        const p = mapProduct(w.payload, integration.external_account);
        await tx.query(
          `INSERT INTO products (brand_id, external_id, title, handle, url, image_url, price, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (brand_id, external_id) DO UPDATE SET title = EXCLUDED.title, handle = EXCLUDED.handle, url = EXCLUDED.url,
             image_url = EXCLUDED.image_url, price = EXCLUDED.price, status = EXCLUDED.status, updated_at = now()`,
          [brandId, p.externalId, p.title, p.handle, p.url, p.imageUrl, p.price, p.status]);
        break;
      }
      case 'app/uninstalled':
        await tx.query(`UPDATE integrations SET status = 'disconnected', status_detail = 'app uninstalled', access_token_sealed = NULL WHERE id = $1`, [integration.id]);
        break;
      case 'bulk_operations/finish':
        await enqueue(tx, 'shopify.backfill', { integrationId: integration.id }, { brandId, dedupeKey: `backfill:${integration.id}` });
        break;
    }
    await tx.query(`UPDATE integrations SET last_webhook_at = now() WHERE id = $1`, [integration.id]);
  });
  await done('processed');
}

/**
 * Backfill as a resumable state machine stored in integrations.backfill_cursor:
 * customers → orders → products, each via a Shopify bulk operation.
 * Returns a delay in ms if it should be re-run later (bulk op still running), else null.
 */
export async function runBackfill(ctx: Ctx, integrationId: string): Promise<number | null> {
  const integ = await one(ctx.db.pool, `SELECT * FROM integrations WHERE id = $1`, [integrationId]);
  if (!integ || integ.status !== 'active' || integ.backfill_status === 'done') return null;
  const stages = ['customers', 'orders', 'products'] as const;
  const cur: { stage: (typeof stages)[number]; opId?: string } = integ.backfill_cursor ?? { stage: 'customers' };
  try {
    const client = await clientFor(ctx, integ);
    if (!integ.backfill_cursor) {
      await registerWebhooks(client, `${ctx.cfg.apiUrl}/webhooks/shopify`);
    }
    if (!cur.opId) {
      const op = await startBulkQuery(client, BACKFILL_QUERIES[cur.stage]);
      await ctx.db.query(`UPDATE integrations SET backfill_status = 'running', backfill_cursor = $2 WHERE id = $1`, [integrationId, JSON.stringify({ ...cur, opId: op.id })]);
      return 30_000;
    }
    const op = await getBulkOperation(client, cur.opId);
    if (op.status === 'RUNNING' || op.status === 'CREATED') return 30_000;
    if (op.status !== 'COMPLETED') throw new Error(`Bulk operation ${op.status} ${op.errorCode ?? ''}`);
    let n = 0;
    if (op.url) {
      for await (const row of readBulkJsonl(op.url)) {
        await ctx.db.tx(async (tx) => {
          if (cur.stage === 'customers') await applyCustomer(tx, integ.brand_id, row);
          else if (cur.stage === 'orders') await applyOrder(ctx, tx, integ.brand_id, row, 'orders/backfill');
          else {
            const p = mapProduct(row, integ.external_account);
            await tx.query(`INSERT INTO products (brand_id, external_id, title, handle, url, image_url, price, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
              ON CONFLICT (brand_id, external_id) DO NOTHING`, [integ.brand_id, p.externalId, p.title, p.handle, p.url, p.imageUrl, p.price, p.status]);
          }
        });
        n++;
      }
    }
    ctx.log.info({ integrationId, stage: cur.stage, rows: n }, 'backfill stage done');
    const next = stages[stages.indexOf(cur.stage) + 1];
    if (!next) {
      await ctx.db.query(`UPDATE integrations SET backfill_status = 'done', backfill_cursor = NULL, last_reconciled_at = now() WHERE id = $1`, [integrationId]);
      return null;
    }
    await ctx.db.query(`UPDATE integrations SET backfill_cursor = $2 WHERE id = $1`, [integrationId, JSON.stringify({ stage: next })]);
    return 1_000;
  } catch (e) {
    if (e instanceof ShopifyAuthError) { await markDisconnected(ctx, integrationId, e.message); return null; }
    await ctx.db.query(`UPDATE integrations SET backfill_status = 'error', status_detail = $2 WHERE id = $1`, [integrationId, (e as Error).message]);
    throw e;
  }
}

const RECONCILE_ORDERS = `query($q: String!, $after: String) {
  orders(first: 100, after: $after, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id name email createdAt updatedAt processedAt cancelledAt displayFinancialStatus displayFulfillmentStatus tags currencyCode
      customer { id email }
      totalPriceSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount } }
      lineItems(first: 50) { nodes { title quantity sku product { id } variant { id } originalUnitPriceSet { shopMoney { amount } } } } }
  }
}`;

/** Nightly: re-read orders updated since the last reconciliation (minus a safety margin) to heal dropped webhooks. */
export async function reconcile(ctx: Ctx, integrationId: string) {
  const integ = await one(ctx.db.pool, `SELECT * FROM integrations WHERE id = $1 AND status = 'active'`, [integrationId]);
  if (!integ || integ.backfill_status !== 'done') return;
  const since = new Date((integ.last_reconciled_at ? new Date(integ.last_reconciled_at).getTime() : Date.now()) - 86_400_000);
  const startedAt = new Date();
  try {
    const client = await clientFor(ctx, integ);
    let after: string | null = null;
    let n = 0;
    for (let page = 0; page < 500; page++) {
      const r: any = await client.query(RECONCILE_ORDERS, { q: `updated_at:>='${since.toISOString()}'`, after });
      for (const node of r.orders.nodes) {
        await ctx.db.tx((tx) => applyOrder(ctx, tx, integ.brand_id, node, 'orders/reconcile'));
        n++;
      }
      if (!r.orders.pageInfo.hasNextPage) break;
      after = r.orders.pageInfo.endCursor;
    }
    await ctx.db.query(`UPDATE integrations SET last_reconciled_at = $2 WHERE id = $1`, [integrationId, startedAt]);
    ctx.log.info({ integrationId, orders: n }, 'shopify reconciliation done');
  } catch (e) {
    if (e instanceof ShopifyAuthError) return markDisconnected(ctx, integrationId, e.message);
    throw e;
  }
}

export async function processPrivacyRequest(ctx: Ctx, requestId: string) {
  const r = await one(ctx.db.pool, `SELECT * FROM privacy_requests WHERE id = $1`, [requestId]);
  if (!r || r.status === 'done') return;
  const subj = r.subject as any;
  let result: Record<string, unknown> = {};
  if (r.kind === 'erase' && r.brand_id) {
    const emails = [subj.customer?.email].filter(Boolean);
    const extIds = subj.customer?.id ? [`shopify:${subj.customer.id}`] : [];
    const profiles = await many(ctx.db.pool,
      `SELECT id FROM profiles WHERE brand_id = $1 AND (email = ANY($2::citext[]) OR external_id = ANY($3::text[]))`, [r.brand_id, emails, extIds]);
    for (const p of profiles) await erasePerson(ctx, r.brand_id, p.id, `privacy_request:${requestId}`);
    result = { erasedProfiles: profiles.length };
  } else if (r.kind === 'shop_redact' && r.brand_id) {
    // Shop uninstalled 48h+ ago: delete the store's commerce data. Profiles/consent records belong to the brand.
    const o = await ctx.db.query(`DELETE FROM orders WHERE brand_id = $1`, [r.brand_id]);
    const p = await ctx.db.query(`DELETE FROM products WHERE brand_id = $1`, [r.brand_id]);
    await ctx.db.query(`DELETE FROM integrations WHERE brand_id = $1 AND provider = 'shopify'`, [r.brand_id]);
    result = { ordersDeleted: o.rowCount, productsDeleted: p.rowCount };
  } else if (r.kind === 'export' && r.brand_id) {
    // Data request: produce the export for the merchant to deliver to the customer.
    const ex = await one(ctx.db.pool, `INSERT INTO exports (brand_id, kind, params, requested_by) VALUES ($1,'person',$2,'shopify') RETURNING id`,
      [r.brand_id, JSON.stringify({ email: subj.customer?.email, externalId: subj.customer?.id ? `shopify:${subj.customer.id}` : null })]);
    await enqueue(ctx.db.pool, 'export.run', { exportId: ex!.id }, { brandId: r.brand_id, lane: 'bulk' });
    result = { exportId: ex!.id };
  }
  await ctx.db.query(`UPDATE privacy_requests SET status = 'done', result = $2, completed_at = now() WHERE id = $1`, [requestId, JSON.stringify(result)]);
}
