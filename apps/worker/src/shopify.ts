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
  mapCustomer, mapOrder, mapRefund, mapCheckout, mapProduct, toRelayEvents, orderEvents, parseComplianceWebhook, isComplianceTopic,
  registerWebhooks, type RelayRefund, type RelayEvent,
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

/**
 * How an order payload reached us. Webhooks and reconciliation heal live state and may drive flows;
 * backfill replays history and must never start or exit a flow for an old order.
 */
export type OrderSource = 'webhook' | 'reconcile' | 'backfill';

/**
 * Events older than this never trigger flows (entry, exit or wait resumption), even from a webhook
 * or reconciliation: covers Shopify's 48h webhook retry window plus a nightly reconciliation that
 * heals a dropped delivery, while an edit to a years-old order cannot enter it into a post-purchase
 * flow. Segments, reporting and attribution still see every event.
 */
export const LIVE_EVENT_WINDOW_MS = 3 * 86_400_000;

/** Records one refund by Shopify refund id (idempotent). Shop-currency data wins over presentment-only data. */
export async function upsertRefund(q: Queryable, brandId: string, r: RelayRefund) {
  await q.query(
    `INSERT INTO order_refunds (brand_id, refund_id, order_external_id, amount, currency, in_shop_currency, refunded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (brand_id, refund_id) DO UPDATE SET
       amount = EXCLUDED.amount, currency = EXCLUDED.currency, in_shop_currency = EXCLUDED.in_shop_currency,
       refunded_at = EXCLUDED.refunded_at, updated_at = now()
     WHERE EXCLUDED.in_shop_currency OR NOT order_refunds.in_shop_currency`,
    [brandId, r.externalId, r.orderExternalId, r.amount, r.currency, r.inShopCurrency, r.createdAt]);
}

/**
 * orders.refunded = GREATEST(order-level total from the newest order payload, sum of shop-currency
 * refunds recorded by id — rows flagged in_shop_currency or whose currency equals the order's). Both are lower bounds of a quantity that only grows, so the result is
 * the same whatever order refunds/create, orders/updated, reconciliation and backfill arrive in,
 * and duplicates change nothing.
 */
export async function recomputeRefunded(q: Queryable, brandId: string, orderExternalId: string) {
  await q.query(
    `UPDATE orders o SET refunded = s.refunded, updated_at = now(),
       status = CASE WHEN o.status = 'cancelled' THEN o.status
                     WHEN o.total > 0 AND s.refunded >= o.total THEN 'refunded'
                     WHEN s.refunded > 0 AND o.status IN ('placed', 'paid', 'fulfilled') THEN 'partially_refunded'
                     ELSE o.status END
     FROM (SELECT GREATEST(o2.refunded_reported, COALESCE((SELECT sum(r.amount) FROM order_refunds r
             WHERE r.brand_id = o2.brand_id AND r.order_external_id = o2.external_id
               -- A raw amount recorded before the order (currency unknown then) counts once its
               -- currency is known to be the shop currency.
               AND (r.in_shop_currency OR upper(r.currency) = upper(o2.currency))), 0)) AS refunded
           FROM orders o2 WHERE o2.brand_id = $1 AND o2.external_id = $2) s
     WHERE o.brand_id = $1 AND o.external_id = $2 AND o.refunded IS DISTINCT FROM s.refunded`,
    [brandId, orderExternalId]);
}

export async function applyOrder(ctx: Ctx, q: Queryable, brandId: string, raw: unknown, source: OrderSource, shop: string | null = null) {
  const o = mapOrder(raw);
  const profileRef = o.customerExternalId ? { externalId: `shopify:${o.customerExternalId}`, email: o.email } : { email: o.email };
  let profileId: string | null = null;
  if (o.email || o.customerExternalId) {
    profileId = (await upsertProfile(q, brandId, profileRef)).profile.id;
  }
  // Upsert guarded by source updated_at: an older webhook arriving late can't overwrite newer data.
  // refunded_reported is Shopify's order-level total; refunded itself is derived by recomputeRefunded().
  await q.query(
    `INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, refunded, refunded_reported, status, tags, line_items, source_updated_at, shop)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (brand_id, external_id) DO UPDATE SET
       profile_id = COALESCE(EXCLUDED.profile_id, orders.profile_id), total = EXCLUDED.total, refunded_reported = EXCLUDED.refunded_reported,
       status = EXCLUDED.status, tags = EXCLUDED.tags, line_items = EXCLUDED.line_items,
       source_updated_at = EXCLUDED.source_updated_at, shop = COALESCE(EXCLUDED.shop, orders.shop), updated_at = now()
     WHERE orders.source_updated_at <= EXCLUDED.source_updated_at`,
    [brandId, o.externalId, profileId, o.placedAt, o.currency, o.total, o.refunded, o.status, o.tags, JSON.stringify(o.lineItems), o.updatedAt, shop]);
  for (const r of o.refunds) await upsertRefund(q, brandId, r);
  await recomputeRefunded(q, brandId, o.externalId);
  if (!profileId) return;
  // The same deterministic events whatever the path, so webhook + reconcile + backfill never duplicate.
  await ingestShopifyEvents(ctx, q, brandId, profileId, orderEvents(o), source);
  await enqueue(q, 'attribution.order', { orderExternalId: o.externalId }, { brandId, dedupeKey: `${brandId}:${o.externalId}`, runAt: new Date(Date.now() + 5_000) });
}

async function ingestShopifyEvents(ctx: Ctx, q: Queryable, brandId: string, profileId: string, events: RelayEvent[], source: OrderSource) {
  const liveSince = ctx.now().getTime() - LIVE_EVENT_WINDOW_MS;
  for (const ev of events) {
    await ingestEvent(q, brandId, {
      ...ev, profile: { id: profileId }, source: 'shopify',
      process: source !== 'backfill' && ev.occurredAt.getTime() >= liveSince,
    });
  }
}

const COMPLIANCE_KIND = { customer_data_request: 'export', customer_redact: 'erase', shop_redact: 'shop_redact' } as const;

/**
 * Every brand that may hold this shop's data, deterministically ordered: the connection history
 * (0019 shopify_shop_brands — survives disconnects, reassignment and shop/redact), the current
 * integration, and the brand the delivery was attributed to at intake.
 */
export async function brandsForShop(q: Queryable, shop: string, intakeBrandId: string | null): Promise<string[]> {
  const rows = await many(q,
    `SELECT brand_id FROM shopify_shop_brands WHERE shop = lower($1)
     UNION SELECT brand_id FROM integrations WHERE provider = 'shopify' AND lower(external_account) = lower($1)
     UNION SELECT id FROM brands WHERE id = $2::uuid
     ORDER BY 1`, [shop, intakeBrandId]);
  return rows.map((r) => r.brand_id as string);
}

/**
 * Compliance webhooks fan out to one privacy request per brand that ever held the shop's data, in
 * the same transaction that marks the delivery processed (a retry can't double-create). With no
 * brand at all, a completed request records explicitly that nothing was held.
 */
async function processComplianceWebhook(ctx: Ctx, w: any) {
  const c = parseComplianceWebhook(w.topic, w.payload);
  const kind = COMPLIANCE_KIND[c.kind];
  await ctx.db.tx(async (tx) => {
    const locked = await one(tx, `SELECT status FROM inbound_webhooks WHERE id = $1 FOR UPDATE`, [w.id]);
    if (!locked || locked.status === 'processed') return;
    const brands = await brandsForShop(tx, c.shop, w.brand_id ?? null);
    const subject = JSON.stringify({ ...c, webhookId: Number(w.id) });
    if (brands.length === 0) {
      await tx.query(
        `INSERT INTO privacy_requests (brand_id, kind, subject, source, status, result, completed_at) VALUES (NULL,$1,$2,'shopify','done',$3,now())`,
        [kind, subject, JSON.stringify({ brandsProcessed: [], reason: 'No Relay brand has ever been connected to this shop; no data held.' })]);
    }
    for (const brandId of brands) {
      const pr = await one(tx, `INSERT INTO privacy_requests (brand_id, kind, subject, source) VALUES ($1,$2,$3,'shopify') RETURNING id`, [brandId, kind, subject]);
      await enqueue(tx, 'privacy.request', { requestId: pr!.id }, { brandId, dedupeKey: `privacy:${pr!.id}` });
    }
    await tx.query(`UPDATE inbound_webhooks SET status = 'processed', error = NULL, processed_at = now(), brand_id = COALESCE(brand_id, $2) WHERE id = $1`,
      [w.id, brands[0] ?? null]);
  });
}

export async function processShopifyWebhook(ctx: Ctx, webhookId: number) {
  const w = await one(ctx.db.pool, `SELECT * FROM inbound_webhooks WHERE id = $1`, [webhookId]);
  if (!w || w.status === 'processed') return;
  const topic: string = w.topic;
  // Compliance topics must be honoured even if the integration is gone.
  if (isComplianceTopic(topic)) return processComplianceWebhook(ctx, w);

  // (provider, external_account) is unique, so at most one current integration owns the shop.
  const integration = await one(ctx.db.pool, `SELECT * FROM integrations WHERE provider = 'shopify' AND external_account = $1`, [w.account]);
  const done = (status: 'processed' | 'ignored', error?: string) =>
    ctx.db.query(`UPDATE inbound_webhooks SET status = $2, error = $3, processed_at = now(), brand_id = COALESCE(brand_id, $4) WHERE id = $1`,
      [webhookId, status, error ?? null, integration?.brand_id ?? null]);

  if (!integration) return done('ignored', 'no integration for shop');
  // Data delivered while the shop belonged to another brand must not leak into the new owner.
  if (w.brand_id && w.brand_id !== integration.brand_id) return done('ignored', 'shop was reconnected to another brand after delivery');
  // A merchant who disconnected in Relay may still have the app installed; their store data must stop flowing in.
  if (integration.status !== 'active' && topic !== 'app/uninstalled') return done('ignored', `integration ${integration.status}`);
  const brandId: string = integration.brand_id;
  const shop: string = integration.external_account;

  await ctx.db.tx(async (tx) => {
    switch (topic) {
      case 'customers/create': case 'customers/update':
        await applyCustomer(tx, brandId, w.payload); break;
      case 'orders/create': case 'orders/updated': case 'orders/paid': case 'orders/fulfilled': case 'orders/cancelled':
        await applyOrder(ctx, tx, brandId, w.payload, 'webhook', shop); break;
      case 'refunds/create': {
        const ord = await one(tx, `SELECT * FROM orders WHERE brand_id = $1 AND external_id = $2`, [brandId, mapRefund(w.payload).orderExternalId]);
        // Re-mapped with the order's shop currency so a same-currency transaction counts as shop money.
        const rf = mapRefund(w.payload, ord?.currency ?? null);
        // Upsert by refund id: redelivery changes nothing, and orders/updated carrying the same refund
        // in refunds[] is the same ledger row. A refund arriving before its order is kept and counted
        // when the order lands (applyOrder recomputes).
        await upsertRefund(tx, brandId, rf);
        if (ord) await recomputeRefunded(tx, brandId, rf.orderExternalId);
        if (ord?.profile_id) {
          const stored = mapOrder({ id: ord.external_id, created_at: ord.placed_at, updated_at: ord.source_updated_at, currency: ord.currency,
            total_price: String(ord.total), tags: (ord.tags ?? []).join(', '), line_items: [] });
          await ingestShopifyEvents(ctx, tx, brandId, ord.profile_id, toRelayEvents('refunds/create', rf, stored), 'webhook');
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
        const p = mapProduct(w.payload, shop);
        await tx.query(
          `INSERT INTO products (brand_id, external_id, title, handle, url, image_url, price, status, shop) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (brand_id, external_id) DO UPDATE SET title = EXCLUDED.title, handle = EXCLUDED.handle, url = EXCLUDED.url,
             image_url = EXCLUDED.image_url, price = EXCLUDED.price, status = EXCLUDED.status, shop = EXCLUDED.shop, updated_at = now()`,
          [brandId, p.externalId, p.title, p.handle, p.url, p.imageUrl, p.price, p.status, shop]);
        break;
      }
      case 'app/uninstalled':
        await tx.query(`UPDATE integrations SET status = 'disconnected', status_detail = 'app uninstalled', access_token_sealed = NULL WHERE id = $1`, [integration.id]);
        break;
      case 'bulk_operations/finish':
        await enqueue(tx, 'shopify.backfill', { integrationId: integration.id }, { brandId, lane: 'bulk', dedupeKey: `backfill:${integration.id}` });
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
          // Historical orders get their events (segments/reports/attribution) but never trigger flows.
          else if (cur.stage === 'orders') await applyOrder(ctx, tx, integ.brand_id, row, 'backfill', integ.external_account);
          else {
            const p = mapProduct(row, integ.external_account);
            await tx.query(`INSERT INTO products (brand_id, external_id, title, handle, url, image_url, price, status, shop) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
              ON CONFLICT (brand_id, external_id) DO NOTHING`, [integ.brand_id, p.externalId, p.title, p.handle, p.url, p.imageUrl, p.price, p.status, integ.external_account]);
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
      totalRefundedSet { shopMoney { amount currencyCode } }
      refunds { id createdAt totalRefundedSet { shopMoney { amount currencyCode } } }
      fulfillments { createdAt }
      lineItems(first: 50) { nodes { id title quantity sku product { id } variant { id } originalUnitPriceSet { shopMoney { amount } } } } }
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
        // Heals dropped webhooks: recent events behave as the webhook would have (LIVE_EVENT_WINDOW_MS).
        await ctx.db.tx((tx) => applyOrder(ctx, tx, integ.brand_id, node, 'reconcile', integ.external_account));
        n++;
      }
      if (!r.orders.pageInfo.hasNextPage) break;
      after = r.orders.pageInfo.endCursor;
    }
    const completedAt = new Date();
    // Keep an operational summary separate from raw webhook/order evidence. It lets the API report
    // whether marketers and agents can trust current Shopify-based reports without exposing any
    // customer or order payloads.
    await ctx.db.query(
      `UPDATE integrations
       SET last_reconciled_at = $2,
           last_reconciliation = $3
       WHERE id = $1`,
      [integrationId, completedAt, JSON.stringify({ checked: n, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString() })],
    );
    ctx.log.info({ integrationId, orders: n }, 'shopify reconciliation done');
  } catch (e) {
    if (e instanceof ShopifyAuthError) return markDisconnected(ctx, integrationId, e.message);
    throw e;
  }
}

/**
 * One privacy request = one brand. The result always names the brand and what was done, so a
 * request is never marked done with nothing processed silently.
 */
export async function processPrivacyRequest(ctx: Ctx, requestId: string) {
  const r = await one(ctx.db.pool, `SELECT * FROM privacy_requests WHERE id = $1`, [requestId]);
  if (!r || r.status === 'done') return;
  const subj = r.subject as any;
  const brandId: string | null = r.brand_id;
  let result: Record<string, unknown>;
  if (!brandId) {
    // brand_id is only NULL when the brand was deleted (ON DELETE SET NULL cascades its data away)
    // or, for Shopify, when no brand ever held the shop (recorded as done at intake).
    result = { brandId: null, processed: false, reason: 'Brand no longer exists; its data was deleted with it.' };
  } else if (r.kind === 'erase') {
    const emails = [subj.customer?.email].filter(Boolean);
    const extIds = subj.customer?.id ? [`shopify:${subj.customer.id}`] : [];
    const profiles = emails.length || extIds.length
      ? await many(ctx.db.pool,
        `SELECT id FROM profiles WHERE brand_id = $1 AND (email = ANY($2::citext[]) OR external_id = ANY($3::text[]))`, [brandId, emails, extIds])
      : [];
    for (const p of profiles) await erasePerson(ctx, brandId, p.id, `privacy_request:${requestId}`);
    result = { brandId, processed: true, erasedProfiles: profiles.length, ...(emails.length || extIds.length ? {} : { reason: 'Request carried no email or customer id.' }) };
  } else if (r.kind === 'shop_redact') {
    // Shop uninstalled 48h+ ago: delete that store's commerce data in this brand. Rows recorded
    // before 0019 have no shop; they are deleted only if this brand never held another shop.
    // Profiles/consent records belong to the brand.
    const shop = String(subj.shop ?? '');
    result = await ctx.db.tx(async (tx) => {
      const other = await one(tx, `SELECT 1 FROM shopify_shop_brands WHERE brand_id = $1 AND shop <> lower($2) LIMIT 1`, [brandId, shop]);
      const onlyShop = !other;
      const o = await many(tx, `DELETE FROM orders WHERE brand_id = $1 AND (lower(shop) = lower($2) OR (shop IS NULL AND $3)) RETURNING external_id`, [brandId, shop, onlyShop]);
      const rf = await tx.query(`DELETE FROM order_refunds WHERE brand_id = $1 AND (order_external_id = ANY($2::text[]) OR $3)`,
        [brandId, o.map((x) => x.external_id), onlyShop]);
      const p = await tx.query(`DELETE FROM products WHERE brand_id = $1 AND (lower(shop) = lower($2) OR (shop IS NULL AND $3))`, [brandId, shop, onlyShop]);
      await tx.query(`DELETE FROM integrations WHERE brand_id = $1 AND provider = 'shopify' AND lower(external_account) = lower($2)`, [brandId, shop]);
      return { brandId, processed: true, shop, ordersDeleted: o.length, refundsDeleted: rf.rowCount ?? 0, productsDeleted: p.rowCount ?? 0 };
    });
  } else if (r.kind === 'export') {
    // Data request: produce the export for the merchant to deliver to the customer.
    const ex = await one(ctx.db.pool, `INSERT INTO exports (brand_id, kind, params, requested_by) VALUES ($1,'person',$2,'shopify') RETURNING id`,
      [brandId, JSON.stringify({ email: subj.customer?.email, externalId: subj.customer?.id ? `shopify:${subj.customer.id}` : null })]);
    await enqueue(ctx.db.pool, 'export.run', { exportId: ex!.id }, { brandId, lane: 'bulk' });
    result = { brandId, processed: true, exportId: ex!.id };
  } else {
    result = { brandId, processed: false, reason: `Unknown privacy request kind ${r.kind}` };
  }
  await ctx.db.query(`UPDATE privacy_requests SET status = 'done', result = $2, completed_at = now() WHERE id = $1`, [requestId, JSON.stringify(result)]);
}
