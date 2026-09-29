/**
 * Deterministic health rules for a Shopify connection. A quiet store can legitimately have no
 * recent webhooks, so webhook recency is evidence, not a failure condition. A completed
 * reconciliation is the authoritative liveness signal because it reads the store directly.
 */

/** The scheduler targets a successful reconciliation every 20 hours; leave room for its cadence and retries. */
export const SHOPIFY_RECONCILIATION_STALE_AFTER_MS = 30 * 3_600_000;

export type IntegrationHealthState = 'healthy' | 'syncing' | 'attention' | 'disconnected';
export type IntegrationCheckState = 'pass' | 'pending' | 'fail';

export interface IntegrationHealthCheck {
  key: 'connection' | 'historical_sync' | 'reconciliation';
  state: IntegrationCheckState;
  detail: string;
}

export interface IntegrationHealth {
  state: IntegrationHealthState;
  summary: string;
  checks: IntegrationHealthCheck[];
}

export interface ShopifyIntegrationHealthInput {
  status: string;
  statusDetail?: string | null;
  backfillStatus: string;
  lastReconciledAt?: Date | string | null;
  now?: Date;
}

function ageMs(value: Date | string | null | undefined, now: Date): number | null {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, now.getTime() - time) : null;
}

const check = (key: IntegrationHealthCheck['key'], state: IntegrationCheckState, detail: string): IntegrationHealthCheck => ({ key, state, detail });

/**
 * Assess Shopify using only durable evidence. `statusDetail` is intentionally treated as an
 * attention signal even when the connection remains active: it is currently used for failures to
 * register webhooks, which makes an otherwise healthy-looking integration incomplete.
 */
export function assessShopifyIntegrationHealth(input: ShopifyIntegrationHealthInput): IntegrationHealth {
  const now = input.now ?? new Date();
  const status = input.status;
  const backfill = input.backfillStatus;
  const reconciledAge = ageMs(input.lastReconciledAt, now);

  if (status === 'disconnected') {
    return {
      state: 'disconnected',
      summary: 'Shopify is disconnected. Relay is not receiving new store data.',
      checks: [
        check('connection', 'fail', 'Reconnect Shopify to resume data collection.'),
        check('historical_sync', 'fail', 'Historical data cannot sync while disconnected.'),
        check('reconciliation', 'fail', 'Recent changes cannot be checked while disconnected.'),
      ],
    };
  }

  if (status !== 'active') {
    return {
      state: 'attention',
      summary: 'Shopify needs attention before Relay can rely on store data.',
      checks: [
        check('connection', 'fail', `Connection status is ${status}.`),
        check('historical_sync', backfill === 'done' ? 'pass' : 'fail', `Historical sync status is ${backfill}.`),
        check('reconciliation', 'fail', 'Relay cannot verify recent store changes until the connection is active.'),
      ],
    };
  }

  if (input.statusDetail) {
    return {
      state: 'attention',
      summary: 'Shopify is connected, but Relay recorded a connection problem that needs review.',
      checks: [
        check('connection', 'fail', input.statusDetail),
        check('historical_sync', backfill === 'done' ? 'pass' : 'pending', `Historical sync status is ${backfill}.`),
        check('reconciliation', reconciledAge === null ? 'pending' : 'pass', reconciledAge === null ? 'No successful reconciliation has completed yet.' : 'A successful reconciliation is recorded.'),
      ],
    };
  }

  if (backfill === 'pending' || backfill === 'running') {
    return {
      state: 'syncing',
      summary: 'Shopify is connected and Relay is importing historical store data.',
      checks: [
        check('connection', 'pass', 'OAuth connection is active.'),
        check('historical_sync', 'pending', backfill === 'running' ? 'Historical sync is running.' : 'Historical sync is queued.'),
        check('reconciliation', 'pending', 'Reconciliation starts after the historical sync completes.'),
      ],
    };
  }

  if (backfill !== 'done') {
    return {
      state: 'attention',
      summary: 'Shopify is connected, but the historical sync did not complete.',
      checks: [
        check('connection', 'pass', 'OAuth connection is active.'),
        check('historical_sync', 'fail', `Historical sync status is ${backfill}.`),
        check('reconciliation', 'fail', 'Finish the historical sync before relying on reconciliation.'),
      ],
    };
  }

  if (reconciledAge === null) {
    return {
      state: 'attention',
      summary: 'Shopify is connected, but Relay has not completed its first reconciliation.',
      checks: [
        check('connection', 'pass', 'OAuth connection is active.'),
        check('historical_sync', 'pass', 'Historical sync completed.'),
        check('reconciliation', 'fail', 'No successful reconciliation is recorded yet.'),
      ],
    };
  }

  if (reconciledAge > SHOPIFY_RECONCILIATION_STALE_AFTER_MS) {
    return {
      state: 'attention',
      summary: 'Shopify reconciliation is overdue; check recent store changes before relying on reports or automations.',
      checks: [
        check('connection', 'pass', 'OAuth connection is active.'),
        check('historical_sync', 'pass', 'Historical sync completed.'),
        check('reconciliation', 'fail', `Last successful reconciliation was more than ${Math.floor(SHOPIFY_RECONCILIATION_STALE_AFTER_MS / 3_600_000)} hours ago.`),
      ],
    };
  }

  return {
    state: 'healthy',
    summary: 'Shopify is connected, historical data is imported, and recent changes are reconciled.',
    checks: [
      check('connection', 'pass', 'OAuth connection is active.'),
      check('historical_sync', 'pass', 'Historical sync completed.'),
      check('reconciliation', 'pass', 'Recent store changes were reconciled successfully.'),
    ],
  };
}
