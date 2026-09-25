import { describe, expect, it } from 'vitest';
import { parseComplianceWebhook } from './compliance.js';
import { jsonFixture } from './test-helpers.js';

describe('parseComplianceWebhook', () => {
  it('customers/redact', () => {
    expect(parseComplianceWebhook('customers/redact', jsonFixture('customers_redact.json'))).toEqual({
      kind: 'customer_redact',
      shop: 'relay-demo.myshopify.com',
      shopId: '954889',
      customer: { id: '191167', email: 'john@example.com', phone: '555-625-1199' },
      ordersToRedact: ['299938', '280263', '220458'],
    });
  });
  it('customers/data_request', () => {
    const r = parseComplianceWebhook('customers/data_request', jsonFixture('customers_data_request.json'));
    expect(r).toMatchObject({ kind: 'customer_data_request', ordersRequested: ['299938', '280263', '220458'], dataRequestId: '9999' });
  });
  it('shop/redact', () => {
    expect(parseComplianceWebhook('shop/redact', jsonFixture('shop_redact.json'))).toEqual({ kind: 'shop_redact', shop: 'relay-demo.myshopify.com', shopId: '954889' });
  });
  it('rejects other topics and missing shop', () => {
    expect(() => parseComplianceWebhook('orders/create', {})).toThrow();
    expect(() => parseComplianceWebhook('shop/redact', {})).toThrow(/shop_domain/);
  });
});
