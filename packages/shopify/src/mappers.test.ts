import { describe, expect, it } from 'vitest';
import { METRICS } from '@relay/core';
import { assembleBulkLines } from './bulk.js';
import { mapCheckout, mapConsentState, mapCustomer, mapOrder, mapProduct, mapRefund, shopifyId, toRelayEvents } from './mappers.js';
import { fixture, jsonFixture } from './test-helpers.js';

async function bulk(name: string) {
  const out = [];
  for await (const n of assembleBulkLines(fixture(name).split('\n').filter(Boolean))) out.push(n);
  return out;
}

describe('shopifyId', () => {
  it('strips gids and stringifies numbers', () => {
    expect(shopifyId('gid://shopify/Customer/123')).toBe('123');
    expect(shopifyId(123)).toBe('123');
    expect(shopifyId(null)).toBeNull();
  });
});

describe('mapCustomer', () => {
  it('maps a webhook payload', () => {
    const c = mapCustomer(jsonFixture('customers_update.json'));
    expect(c).toMatchObject({
      externalId: '7012345678901',
      email: 'jane.doe@example.com',
      phone: '+16135550142',
      firstName: 'Jane',
      country: 'CA',
      tags: ['vip', 'newsletter'],
      consent: 'subscribed',
      optInLevel: 'confirmed_opt_in',
    });
    expect(c.consentUpdatedAt?.toISOString()).toBe('2026-01-04T15:01:00.000Z');
  });

  it('maps both GraphQL shapes and matches webhook ids', async () => {
    const [modern, legacy] = await bulk('bulk_customers.jsonl');
    const m = mapCustomer(modern);
    expect(m).toMatchObject({ externalId: '7012345678901', email: 'jane.doe@example.com', phone: '+16135550142', consent: 'subscribed', country: 'CA' });
    const l = mapCustomer(legacy);
    expect(l).toMatchObject({ externalId: '7012345678902', email: 'legacy@example.com', consent: 'never_subscribed', country: null, consentUpdatedAt: null });
  });

  it('maps consent states conservatively', () => {
    expect(mapConsentState('pending')).toBe('never_subscribed');
    expect(mapConsentState('not_subscribed')).toBe('never_subscribed');
    expect(mapConsentState('NOT_SUBSCRIBED')).toBe('never_subscribed');
    expect(mapConsentState('redacted')).toBe('unsubscribed');
    expect(mapConsentState('invalid')).toBe('unsubscribed');
    expect(mapConsentState(undefined)).toBe('never_subscribed');
  });
});

describe('mapOrder', () => {
  it('maps orders/create webhook', () => {
    const o = mapOrder(jsonFixture('orders_create.json'));
    expect(o).toMatchObject({
      externalId: '5836410061045',
      customerExternalId: '7012345678901',
      email: 'jane.doe@example.com',
      currency: 'USD',
      total: 117.48,
      refunded: 0,
      status: 'paid',
      tags: ['vip', 'wholesale'],
      checkoutToken: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    });
    expect(o.placedAt.toISOString()).toBe('2026-09-20T18:03:10.000Z');
    expect(o.lineItems).toEqual([
      { productId: '8123456789012', variantId: '44123456789012', title: 'Merino Crew Sock', quantity: 2, price: 18, sku: 'SOCK-MER-M-CH' },
      { productId: '8123456789099', variantId: '44123456789099', title: 'Trail Runner Jacket', quantity: 1, price: 68, sku: null },
    ]);
  });

  it('maps bulk GraphQL orders with children line items to the same shape', async () => {
    const [a, b] = await bulk('bulk_orders.jsonl');
    const o = mapOrder(a);
    expect(o).toMatchObject({ externalId: '5836410061045', customerExternalId: '7012345678901', total: 117.48, refunded: 19.47, status: 'partially_refunded', tags: ['vip', 'wholesale'], checkoutToken: null });
    expect(o.lineItems).toHaveLength(2);
    expect(o.lineItems[0]).toEqual({ productId: '8123456789012', variantId: '44123456789012', title: 'Merino Crew Sock', quantity: 2, price: 18, sku: 'SOCK-MER-M-CH' });
    expect(o.lineItems[1]?.productId).toBeNull();
    const c = mapOrder(b);
    expect(c).toMatchObject({ status: 'cancelled', currency: 'CAD', email: null, customerExternalId: null, lineItems: [] });
  });

  it('derives fulfilled status and fulfilledAt', () => {
    const o = mapOrder(jsonFixture('orders_fulfilled.json'));
    expect(o.status).toBe('fulfilled');
    expect(o.fulfilledAt?.toISOString()).toBe('2026-09-21T13:14:58.000Z');
  });

  it('detects full refund from webhook refunds', () => {
    const base = jsonFixture('orders_create.json') as Record<string, unknown>;
    const o = mapOrder({ ...base, financial_status: 'refunded', refunds: [{ transactions: [{ kind: 'refund', status: 'success', amount: '117.48' }] }] });
    expect(o).toMatchObject({ status: 'refunded', refunded: 117.48 });
  });

  it('throws without an id', () => {
    expect(() => mapOrder({})).toThrow(/no id/);
  });
});

describe('mapRefund / mapCheckout / mapProduct', () => {
  it('maps refunds counting only successful refund transactions', () => {
    const r = mapRefund(jsonFixture('refunds_create.json'));
    expect(r).toMatchObject({ externalId: '929361465', orderExternalId: '5836410061045', amount: 19.47, currency: 'USD' });
    expect(r.lineItems[0]).toMatchObject({ productId: '8123456789012', quantity: 1 });
  });

  it('maps checkouts by token', () => {
    const c = mapCheckout(jsonFixture('checkouts_update.json'));
    expect(c).toMatchObject({
      externalId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
      email: 'jane.doe@example.com',
      customerExternalId: '7012345678901',
      total: 117.48,
      currency: 'USD',
      completedAt: null,
    });
    expect(c.recoveryUrl).toContain('/recover?key=');
    expect(c.lineItems).toHaveLength(1);
  });

  it('maps webhook and GraphQL products', () => {
    expect(mapProduct(jsonFixture('products_update.json'), 'relay-demo.myshopify.com')).toEqual({
      externalId: '8123456789012',
      title: 'Merino Crew Sock',
      handle: 'merino-crew-sock',
      url: 'https://relay-demo.myshopify.com/products/merino-crew-sock',
      imageUrl: 'https://cdn.shopify.com/s/files/1/0000/0001/products/sock.jpg',
      price: 16,
      status: 'active',
    });
    const g = mapProduct(
      {
        id: 'gid://shopify/Product/1',
        title: 'T',
        handle: 't',
        status: 'DRAFT',
        onlineStoreUrl: 'https://shop.example/products/t',
        featuredMedia: { preview: { image: { url: 'https://cdn/x.png' } } },
        priceRangeV2: { minVariantPrice: { amount: '9.5', currencyCode: 'USD' } },
      },
      'x.myshopify.com',
    );
    expect(g).toMatchObject({ externalId: '1', url: 'https://shop.example/products/t', imageUrl: 'https://cdn/x.png', price: 9.5, status: 'draft' });
  });
});

describe('toRelayEvents', () => {
  it('orders/create → Placed Order + Ordered Product per line item', () => {
    const o = mapOrder(jsonFixture('orders_create.json'));
    const ev = toRelayEvents('orders/create', o);
    expect(ev.map((e) => e.metric)).toEqual([METRICS.placedOrder, METRICS.orderedProduct, METRICS.orderedProduct]);
    expect(ev[0]).toMatchObject({ value: 117.48, idempotencyKey: 'shopify:order:5836410061045:placed', profile: { email: 'jane.doe@example.com', externalId: '7012345678901' } });
    expect(ev[1]).toMatchObject({ idempotencyKey: 'shopify:order:5836410061045:li:0', value: 36 });
    expect(ev[2]?.idempotencyKey).toBe('shopify:order:5836410061045:li:1');
  });

  it('webhook and bulk orders produce identical idempotency keys (dedupe across paths)', async () => {
    const [a] = await bulk('bulk_orders.jsonl');
    const k1 = toRelayEvents('orders/create', mapOrder(a)).map((e) => e.idempotencyKey);
    const k2 = toRelayEvents('orders/create', mapOrder(jsonFixture('orders_create.json'))).map((e) => e.idempotencyKey);
    expect(k1).toEqual(k2);
  });

  it('orders/updated produces no events', () => {
    expect(toRelayEvents('orders/updated', mapOrder(jsonFixture('orders_fulfilled.json')))).toEqual([]);
  });

  it('orders/fulfilled → Fulfilled Order', () => {
    const [e] = toRelayEvents('orders/fulfilled', mapOrder(jsonFixture('orders_fulfilled.json')));
    expect(e).toMatchObject({ metric: METRICS.fulfilledOrder, idempotencyKey: 'shopify:order:5836410061045:fulfilled' });
    expect(e?.occurredAt.toISOString()).toBe('2026-09-21T13:14:58.000Z');
  });

  it('refunds/create → Refunded Order attributed via stored order', () => {
    const order = mapOrder(jsonFixture('orders_create.json'));
    const [e] = toRelayEvents('refunds/create', mapRefund(jsonFixture('refunds_create.json')), order);
    expect(e).toMatchObject({ metric: METRICS.refundedOrder, value: 19.47, idempotencyKey: 'shopify:refund:929361465', profile: { email: 'jane.doe@example.com' } });
  });

  it('checkouts create/update share one idempotency key; completed checkouts emit nothing', () => {
    const c = mapCheckout(jsonFixture('checkouts_update.json'));
    const [a] = toRelayEvents('checkouts/create', c);
    const [b] = toRelayEvents('checkouts/update', { ...c, total: 200 });
    expect(a?.metric).toBe(METRICS.startedCheckout);
    expect(a?.idempotencyKey).toBe('shopify:checkout:a1b2c3d4e5f60718293a4b5c6d7e8f90:started');
    expect(b?.idempotencyKey).toBe(a?.idempotencyKey);
    expect(a?.properties).toMatchObject({ recoveryUrl: c.recoveryUrl, items: c.lineItems });
    expect(toRelayEvents('checkouts/update', { ...c, completedAt: new Date() })).toEqual([]);
    expect(toRelayEvents('checkouts/create', { ...c, email: null, customerExternalId: null })).toEqual([]);
  });
});
