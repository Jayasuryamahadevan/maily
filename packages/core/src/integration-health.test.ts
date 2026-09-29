import { describe, expect, it } from 'vitest';
import { assessShopifyIntegrationHealth, SHOPIFY_RECONCILIATION_STALE_AFTER_MS } from './integration-health.js';

const now = new Date('2026-09-29T12:00:00.000Z');

describe('assessShopifyIntegrationHealth', () => {
  it('does not mistake a quiet storefront for a failed connection', () => {
    const health = assessShopifyIntegrationHealth({
      status: 'active', backfillStatus: 'done', lastReconciledAt: new Date(now.getTime() - 12 * 3_600_000), now,
    });
    expect(health.state).toBe('healthy');
    expect(health.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'reconciliation', state: 'pass' }),
    ]));
  });

  it('reports each durable failure mode with an actionable state', () => {
    expect(assessShopifyIntegrationHealth({ status: 'disconnected', backfillStatus: 'done', now }).state).toBe('disconnected');
    expect(assessShopifyIntegrationHealth({ status: 'active', statusDetail: 'Webhook registration failed', backfillStatus: 'done', now }).state).toBe('attention');
    expect(assessShopifyIntegrationHealth({ status: 'active', backfillStatus: 'running', now }).state).toBe('syncing');
    expect(assessShopifyIntegrationHealth({ status: 'active', backfillStatus: 'error', now }).state).toBe('attention');
    expect(assessShopifyIntegrationHealth({ status: 'active', backfillStatus: 'done', lastReconciledAt: new Date(now.getTime() - SHOPIFY_RECONCILIATION_STALE_AFTER_MS - 1), now }).state).toBe('attention');
  });
});
