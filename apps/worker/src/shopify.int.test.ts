/**
 * Shopify processing against real Postgres: order events from every path (webhook, reconcile,
 * backfill) are ingested exactly once and only recent ones may drive flows; refunds are an
 * idempotent, order-independent ledger in shop currency; compliance webhooks reach every brand
 * that ever held the shop's data.
 */
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, one, many } from '@relay/db';
import { METRICS } from '@relay/core';
import { applyOrder, processShopifyWebhook, processPrivacyRequest, brandsForShop } from './shopify.js';
import type { Ctx } from './context.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const db = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 4);
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const ctx = { db, now: () => new Date(), log: pino({ level: 'silent' }) } as unknown as Ctx;
const orgId = randomUUID();
const brandA = randomUUID();
const brandB = randomUUID();
const shop = `relay-test-${orgId.slice(0, 8)}.myshopify.com`;
const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

let orderSeq = Math.floor(Math.random() * 1e9);
function order(o: { placedAgo: number; updatedAgo?: number; refunds?: unknown[]; email?: string; customerId?: number }) {
  const id = ++orderSeq;
  return {
    id, name: `#${id}`, email: o.email ?? 'jane@example.test', currency: 'USD', presentment_currency: 'EUR',
    created_at: iso(o.placedAgo), processed_at: iso(o.placedAgo), updated_at: iso(o.updatedAgo ?? o.placedAgo),
    total_price: '100.00', financial_status: 'paid', fulfillment_status: null, tags: '',
    customer: { id: o.customerId ?? 7000001, email: o.email ?? 'jane@example.test' },
    line_items: [{ id: id * 10 + 1, product_id: 1, variant_id: 2, title: 'Sock', quantity: 2, price: '50.00' }],
    refunds: o.refunds ?? [],
  };
}
const eurRefund = (id: number, orderId: number, usd: string) => ({
  id, order_id: orderId, created_at: iso(DAY / 2),
  refund_line_items: [{ quantity: 1, subtotal: Number(usd), total_tax: 0,
    subtotal_set: { shop_money: { amount: usd, currency_code: 'USD' }, presentment_money: { amount: '1.00', currency_code: 'EUR' } },
    line_item: { id: orderId * 10 + 1, product_id: 1, title: 'Sock', price: '50.00' } }],
  transactions: [{ kind: 'refund', status: 'success', amount: '1.00', currency: 'EUR' }],
});

let hookSeq = 0;
async function hook(topic: string, payload: unknown, account = shop, brandId: string | null = brandA) {
  const r = await owner.query(
    `INSERT INTO inbound_webhooks (provider, external_id, topic, account, brand_id, payload) VALUES ('shopify',$1,$2,$3,$4,$5) RETURNING id`,
    [`${orgId}-${++hookSeq}`, topic, account, brandId, JSON.stringify(payload)]);
  await processShopifyWebhook(ctx, Number(r.rows[0].id));
  return Number(r.rows[0].id);
}
const events = (brandId: string, orderId: number) => many(db.pool,
  `SELECT metric, value::float8 AS value FROM events WHERE brand_id = $1 AND properties->>'orderId' = $2 ORDER BY metric`, [brandId, String(orderId)]);
const processJobs = async (brandId: string) =>
  (await one(db.pool, `SELECT count(*)::int AS n FROM jobs WHERE brand_id = $1 AND kind = 'event.process'`, [brandId]))!.n as number;
const refunded = async (brandId: string, orderId: number) =>
  one(db.pool, `SELECT refunded::float8 AS refunded, refunded_reported::float8 AS reported, status FROM orders WHERE brand_id = $1 AND external_id = $2`, [brandId, String(orderId)]);

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'shopify worker int')`, [orgId]);
  for (const [id, n] of [[brandA, 'a'], [brandB, 'b']] as const) {
    await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,$3,$4)`, [id, orgId, `shopify ${n}`, `shop-${n}-${id.slice(0, 8)}`]);
  }
  await owner.query(`INSERT INTO integrations (brand_id, provider, external_account, status, backfill_status) VALUES ($1,'shopify',$2,'active','done')`, [brandA, shop]);
});

afterAll(async () => {
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    for (const b of [brandA, brandB]) {
      await tx.query(`DELETE FROM events WHERE brand_id = $1`, [b]);
      await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [b]);
      await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [b]);
    }
    await tx.query(`DELETE FROM privacy_requests WHERE subject->>'shop' LIKE $1`, [`%${orgId.slice(0, 8)}%`]);
    await tx.query(`DELETE FROM inbound_webhooks WHERE external_id LIKE $1`, [`${orgId}-%`]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await Promise.all([db.end(), owner.end()]);
});

describe('order events from every sync path', () => {
  it('backfill emits Placed/Ordered/Refunded events once and never drives flows', async () => {
    const o = order({ placedAgo: 400 * DAY });
    o.refunds = [eurRefund(o.id * 100, o.id, '20.00')];
    const before = await processJobs(brandA);
    await db.tx((tx) => applyOrder(ctx, tx, brandA, o, 'backfill', shop));
    // A later reconcile / webhook of the same (old) order adds nothing and still does not drive flows.
    await db.tx((tx) => applyOrder(ctx, tx, brandA, o, 'reconcile', shop));
    await hook('orders/updated', o);
    expect((await events(brandA, o.id)).map((e) => [e.metric, e.value])).toEqual([
      [METRICS.orderedProduct, 100], [METRICS.placedOrder, 100], [METRICS.refundedOrder, 20],
    ]);
    expect(await processJobs(brandA)).toBe(before);
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 20 });
  });

  it('reconcile healing a dropped webhook for a recent order behaves like the webhook', async () => {
    const o = order({ placedAgo: 2 * 3_600_000 });
    const before = await processJobs(brandA);
    await db.tx((tx) => applyOrder(ctx, tx, brandA, o, 'reconcile', shop));
    expect((await events(brandA, o.id)).map((e) => e.metric)).toEqual([METRICS.orderedProduct, METRICS.placedOrder]);
    expect(await processJobs(brandA)).toBe(before + 2);
    // The late original webhook is a no-op.
    await hook('orders/create', o);
    expect(await events(brandA, o.id)).toHaveLength(2);
    expect(await processJobs(brandA)).toBe(before + 2);
  });
});

describe('refund ledger', () => {
  it('is idempotent and order-independent (refund first, duplicate, then orders/updated, then a stale order payload)', async () => {
    const o = order({ placedAgo: DAY, updatedAgo: DAY });
    const rf = { id: o.id * 100, order_id: o.id, created_at: iso(DAY / 2), refund_line_items: [],
      transactions: [{ kind: 'refund', status: 'success', amount: '30.00', currency: 'USD' }] };
    await hook('refunds/create', rf); // before the order exists: kept in the ledger
    await hook('orders/create', o);
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 30, status: 'partially_refunded' });
    await hook('refunds/create', rf); // redelivery (distinct delivery id)
    const updated = { ...o, updated_at: iso(DAY / 3), financial_status: 'partially_refunded', refunds: [rf] };
    await hook('orders/updated', updated);
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 30, reported: 30 });
    await hook('orders/updated', o); // stale payload without the refund arrives last
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 30 });
    // A second refund via orders/updated only (its refunds/create webhook dropped).
    const rf2 = { ...rf, id: rf.id + 1, transactions: [{ kind: 'refund', status: 'success', amount: '70.00', currency: 'USD' }] };
    await hook('orders/updated', { ...updated, updated_at: iso(DAY / 4), financial_status: 'refunded', refunds: [rf, rf2] });
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 100, status: 'refunded' });
    await hook('refunds/create', rf2);
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 100 });
    const refundEvents = (await events(brandA, o.id)).filter((e) => e.metric === METRICS.refundedOrder);
    expect(refundEvents.map((e) => e.value).sort()).toEqual([30, 70]);
  });

  it('never sums presentment-currency amounts into the shop-currency total', async () => {
    const o = order({ placedAgo: DAY });
    await hook('orders/create', o);
    // Amount-only refund in EUR with no shop money: recorded, not counted.
    await hook('refunds/create', { id: o.id * 100, order_id: o.id, created_at: iso(DAY / 2), transactions: [{ kind: 'refund', status: 'success', amount: '9.00', currency: 'EUR' }] });
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 0 });
    const row = await one(db.pool, `SELECT amount::float8 AS amount, currency, in_shop_currency FROM order_refunds WHERE brand_id = $1 AND refund_id = $2`, [brandA, String(o.id * 100)]);
    expect(row).toEqual({ amount: 9, currency: 'EUR', in_shop_currency: false });
    // The order payload later carries the same refund with shop money: it replaces the presentment row.
    await hook('orders/updated', { ...o, updated_at: iso(DAY / 3), refunds: [eurRefund(o.id * 100, o.id, '10.00')] });
    expect(await refunded(brandA, o.id)).toMatchObject({ refunded: 10 });
  });
});

describe('compliance routing', () => {
  it('erases in every brand that ever held the shop, even after reassignment and shop/redact', async () => {
    // Both brands hold the same customer.
    for (const b of [brandA, brandB]) {
      await db.query(`INSERT INTO profiles (brand_id, email, external_id) VALUES ($1,'gone@example.test','shopify:9990001')`, [b]);
    }
    // Shop moves from A to B (disconnect, then B connects: the OAuth upsert rewrites brand_id).
    await owner.query(`UPDATE integrations SET status = 'disconnected' WHERE external_account = $1`, [shop]);
    await owner.query(`UPDATE integrations SET brand_id = $2, status = 'active', connected_at = now() WHERE external_account = $1`, [shop, brandB]);
    expect(await brandsForShop(db.pool, shop.toUpperCase(), null)).toEqual([brandA, brandB].sort());

    // Late business webhook recorded for A at intake must not be applied to B.
    const late = await hook('orders/create', order({ placedAgo: 1000, email: 'late@example.test' }), shop, brandA);
    expect(await one(db.pool, `SELECT status, error FROM inbound_webhooks WHERE id = $1`, [late])).toMatchObject({ status: 'ignored' });

    const redact = { shop_id: 1, shop_domain: shop, customer: { id: 9990001, email: 'GONE@example.test' }, orders_to_redact: [] };
    const hid = await hook('customers/redact', redact, shop, brandB);
    await processShopifyWebhook(ctx, hid); // a retried job creates nothing new
    const reqs = await many(db.pool, `SELECT id, brand_id FROM privacy_requests WHERE subject->>'webhookId' = $1 ORDER BY brand_id`, [String(hid)]);
    expect(reqs.map((r) => r.brand_id)).toEqual([brandA, brandB].sort());
    for (const r of reqs) await processPrivacyRequest(ctx, r.id);
    const done = await many(db.pool, `SELECT status, result FROM privacy_requests WHERE subject->>'webhookId' = $1 ORDER BY brand_id`, [String(hid)]);
    expect(done.map((d) => [d.status, d.result.brandId, d.result.erasedProfiles])).toEqual([[ 'done', reqs[0]!.brand_id, 1], ['done', reqs[1]!.brand_id, 1]]);
    expect((await one(db.pool, `SELECT count(*)::int AS n FROM profiles WHERE brand_id = ANY($1::uuid[]) AND email = 'gone@example.test'`, [[brandA, brandB]]))!.n).toBe(0);

    // shop/redact for B deletes only this shop's rows and its integration; history survives.
    const shopHook = await hook('shop/redact', { shop_id: 1, shop_domain: shop }, shop, brandB);
    for (const r of await many(db.pool, `SELECT id FROM privacy_requests WHERE subject->>'webhookId' = $1`, [String(shopHook)])) await processPrivacyRequest(ctx, r.id);
    expect(await one(db.pool, `SELECT 1 FROM integrations WHERE external_account = $1`, [shop])).toBeNull();
    const aOrders = await one(db.pool, `SELECT count(*)::int AS n FROM orders WHERE brand_id = $1`, [brandA]);
    expect(aOrders!.n).toBe(0);

    await db.query(`INSERT INTO profiles (brand_id, email) VALUES ($1,'later@example.test')`, [brandA]);
    const again = await hook('customers/redact', { ...redact, customer: { id: null, email: 'later@example.test' } }, shop, null);
    const later = await many(db.pool, `SELECT id, brand_id FROM privacy_requests WHERE subject->>'webhookId' = $1 ORDER BY brand_id`, [String(again)]);
    expect(later.map((r) => r.brand_id)).toEqual([brandA, brandB].sort());
    for (const r of later) await processPrivacyRequest(ctx, r.id);
    expect(await one(db.pool, `SELECT 1 FROM profiles WHERE brand_id = $1 AND email = 'later@example.test'`, [brandA])).toBeNull();
  });

  it('records explicitly when no brand ever held the shop', async () => {
    const other = `nobody-${orgId.slice(0, 8)}.myshopify.com`;
    const hid = await hook('customers/redact', { shop_domain: other, customer: { id: 1, email: 'x@example.test' } }, other, null);
    const r = await many(db.pool, `SELECT brand_id, status, result FROM privacy_requests WHERE subject->>'webhookId' = $1`, [String(hid)]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ brand_id: null, status: 'done', result: { brandsProcessed: [] } });
    expect(r[0]!.result.reason).toMatch(/no data held/);
    expect(await one(db.pool, `SELECT status FROM inbound_webhooks WHERE id = $1`, [hid])).toEqual({ status: 'processed' });
  });
});
