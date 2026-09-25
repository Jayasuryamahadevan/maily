import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GraphQLClient } from './graphql.js';
import { CREATE_WEBHOOK_MUTATION, parseWebhookHeaders, registerWebhooks, verifyWebhookHmac, WEBHOOK_TOPICS } from './webhooks.js';
import { fixture } from './test-helpers.js';

describe('verifyWebhookHmac', () => {
  const raw = fixture('orders_create.json');
  const good = createHmac('sha256', 's3cret').update(raw).digest('base64');
  it('accepts a valid signature over raw bytes', () => {
    expect(verifyWebhookHmac(raw, good, 's3cret')).toBe(true);
    expect(verifyWebhookHmac(Buffer.from(raw), good, 's3cret')).toBe(true);
  });
  it('rejects tampering, wrong secret, missing header, and re-serialized JSON', () => {
    expect(verifyWebhookHmac(raw + ' ', good, 's3cret')).toBe(false);
    expect(verifyWebhookHmac(raw, good, 'other')).toBe(false);
    expect(verifyWebhookHmac(raw, undefined, 's3cret')).toBe(false);
    expect(verifyWebhookHmac(JSON.stringify(JSON.parse(raw)), good, 's3cret')).toBe(false);
    expect(verifyWebhookHmac(raw, 'short', 's3cret')).toBe(false);
  });
});

describe('parseWebhookHeaders', () => {
  it('parses node-style headers case-insensitively', () => {
    const h = parseWebhookHeaders({
      'x-shopify-topic': 'orders/create',
      'X-Shopify-Shop-Domain': 'a.myshopify.com',
      'x-shopify-webhook-id': 'b54557e4-bdd9-4b37-8a5f-bf7d70bcd043',
      'x-shopify-api-version': '2026-07',
      'x-shopify-triggered-at': '2026-09-20T18:03:13.000Z',
    });
    expect(h).toEqual({ topic: 'orders/create', shop: 'a.myshopify.com', webhookId: 'b54557e4-bdd9-4b37-8a5f-bf7d70bcd043', apiVersion: '2026-07', triggeredAt: new Date('2026-09-20T18:03:13.000Z') });
  });
  it('supports Headers objects and returns null when required headers are missing', () => {
    const h = new Headers({ 'x-shopify-topic': 't', 'x-shopify-shop-domain': 's', 'x-shopify-webhook-id': 'w', 'x-shopify-api-version': 'v', 'x-shopify-triggered-at': 'garbage' });
    expect(parseWebhookHeaders(h)).toEqual({ topic: 't', shop: 's', webhookId: 'w', apiVersion: 'v' });
    expect(parseWebhookHeaders({ 'x-shopify-topic': 't' })).toBeNull();
  });
});

describe('registerWebhooks', () => {
  it('lists (paginated) then creates only missing topic+url pairs', async () => {
    const url = 'https://api.relay.test/webhooks/shopify';
    const created: string[] = [];
    const client: GraphQLClient = {
      async query<T>(q: string, v?: Record<string, unknown>): Promise<T> {
        if (q === CREATE_WEBHOOK_MUTATION) {
          created.push(String(v?.topic));
          expect(v?.sub).toEqual({ uri: url, format: 'JSON' });
          return { webhookSubscriptionCreate: { userErrors: [] } } as T;
        }
        if (!v?.after) {
          return { webhookSubscriptions: { edges: [{ node: { id: '1', topic: 'ORDERS_CREATE', uri: url } }, { node: { id: '2', topic: 'ORDERS_PAID', uri: 'https://old.example/hook' } }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } as T;
        }
        return { webhookSubscriptions: { edges: [{ node: { id: '3', topic: 'APP_UNINSTALLED', uri: url } }], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
      },
    };
    const r = await registerWebhooks(client, url);
    expect(r.existing.sort()).toEqual(['APP_UNINSTALLED', 'ORDERS_CREATE']);
    expect(created).toContain('ORDERS_PAID');
    expect(created).toHaveLength(Object.keys(WEBHOOK_TOPICS).length - 2);
  });

  it('throws on userErrors', async () => {
    const client: GraphQLClient = {
      async query<T>(q: string): Promise<T> {
        if (q === CREATE_WEBHOOK_MUTATION) return { webhookSubscriptionCreate: { userErrors: [{ field: ['topic'], message: 'bad topic' }] } } as T;
        return { webhookSubscriptions: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
      },
    };
    await expect(registerWebhooks(client, 'https://x', ['CUSTOMERS_MERGE'])).rejects.toThrow(/bad topic/);
  });
});
