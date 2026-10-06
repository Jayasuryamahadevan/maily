import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const req = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env var ${k}`);
  return v;
};

function boundedInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

/**
 * TRUST_PROXY: `true` (trust every hop — only behind a proxy that overwrites X-Forwarded-For),
 * a hop count (e.g. `2` for load balancer + web proxy; robust when the edge appends to a
 * client-supplied header), or a comma-separated list of trusted proxy addresses/CIDRs.
 */
export function parseTrustProxy(raw: string | undefined): boolean | number | string[] {
  const v = (raw ?? '').trim();
  if (v === '' || v === 'false') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) {
    const hops = Number(v);
    if (hops < 1 || hops > 10) throw new Error('TRUST_PROXY hop count must be between 1 and 10');
    return hops;
  }
  const list = v.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length || list.some((s) => !/^[0-9A-Fa-f:.]+(\/\d{1,3})?$/.test(s) && !['loopback', 'linklocal', 'uniquelocal'].includes(s))) {
    throw new Error('TRUST_PROXY must be true, false, a hop count, or a comma-separated list of IP addresses/CIDRs');
  }
  return list;
}

/**
 * Fastify's trust function. A bare hop count is deliberately *not* passed through: Fastify 5.12+
 * treats a numeric trustProxy as "trust nothing", which would put every client behind the proxy's
 * address (one shared rate-limit bucket). Trusting the nearest `n` hops is the documented meaning.
 */
export function trustProxyOption(v: boolean | number | string[]): boolean | string[] | ((address: string, hop: number) => boolean) {
  return typeof v === 'number' ? (_address: string, hop: number) => hop < v : v;
}

export function loadConfig() {
  const cfg = {
    port: boundedInt('PORT', 4000, 1, 65_535),
    host: process.env.HOST ?? '127.0.0.1',
    /** RLS-enforced role for all tenant data access. */
    databaseUrl: req('DATABASE_URL_APP'),
    /** BYPASSRLS role, used ONLY for auth lookups, public token endpoints and inbound webhooks. */
    systemDatabaseUrl: req('DATABASE_URL_WORKER'),
    masterKey: req('RELAY_MASTER_KEY'),
    signingKey: req('RELAY_SIGNING_KEY'),
    cookieSecret: req('SESSION_COOKIE_SECRET'),
    apiUrl: process.env.API_PUBLIC_URL ?? 'http://localhost:4000',
    webUrl: process.env.WEB_PUBLIC_URL ?? 'http://localhost:3000',
    trackingUrl: process.env.TRACKING_PUBLIC_URL ?? 'http://localhost:4000',
    secureCookies: (process.env.WEB_PUBLIC_URL ?? '').startsWith('https://'),
    staffEmails: (process.env.RELAY_STAFF_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    mailProvider: process.env.MAIL_PROVIDER ?? 'smtp',
    shopify: {
      apiKey: process.env.SHOPIFY_API_KEY ?? '',
      apiSecret: process.env.SHOPIFY_API_SECRET ?? '',
      scopes: (process.env.SHOPIFY_SCOPES ?? 'read_customers,read_orders,read_products,read_checkouts').split(','),
      apiVersion: process.env.SHOPIFY_API_VERSION ?? '2026-07',
    },
    webauthn: {
      rpId: process.env.WEBAUTHN_RP_ID ?? 'localhost',
      rpName: process.env.WEBAUTHN_RP_NAME ?? 'Relay',
      origin: process.env.WEBAUTHN_ORIGIN ?? 'http://localhost:3000',
    },
    // Relative paths resolve against the repo root: API and worker run from different package dirs
    // under `pnpm dev`, and must agree on where export files live.
    exportDir: resolve(fileURLToPath(new URL('../../../', import.meta.url)), process.env.EXPORT_DIR ?? 'data/exports'),
    maxBrandDailySendLimit: boundedInt('RELAY_MAX_BRAND_DAILY_SEND_LIMIT', 50_000, 1, 100_000_000),
    // Same variables and defaults as the worker, so preflight and deliverability report the caps it enforces.
    platformDailySendLimit: boundedInt('RELAY_PLATFORM_DAILY_SEND_LIMIT', 100_000, 1, 100_000_000),
    defaultBrandDailySendLimit: boundedInt('RELAY_DEFAULT_BRAND_DAILY_SEND_LIMIT', 10_000, 1, 10_000_000),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    http: {
      /** Default request-body ceiling; a few routes (CSV upload, templates, flow import) raise it explicitly. */
      bodyLimitBytes: boundedInt('HTTP_BODY_LIMIT_BYTES', 1024 * 1024, 16 * 1024, 64 * 1024 * 1024),
      /** Whole request (headers + body) must arrive within this; bounds slow-upload clients. */
      requestTimeoutMs: boundedInt('HTTP_REQUEST_TIMEOUT_MS', 300_000, 1_000, 3_600_000),
      /** Keep above the load balancer's idle timeout (60 s on most) to avoid spurious 502s. */
      keepAliveTimeoutMs: boundedInt('HTTP_KEEP_ALIVE_TIMEOUT_MS', 72_000, 1_000, 600_000),
    },
    shutdown: {
      /** After SIGTERM, /readyz fails for this long before the listener closes (lets the LB drain). */
      drainDelayMs: boundedInt('SHUTDOWN_DRAIN_DELAY_MS', 0, 0, 120_000),
      /** In-flight requests get this long to finish before the process exits anyway. */
      timeoutMs: boundedInt('SHUTDOWN_TIMEOUT_MS', 25_000, 1_000, 600_000),
    },
    database: {
      appPoolMax: boundedInt('DB_POOL_MAX', 20, 1, 500),
      systemPoolMax: boundedInt('DB_SYSTEM_POOL_MAX', 10, 1, 500),
      statementTimeoutMs: boundedInt('DB_STATEMENT_TIMEOUT_MS', 30_000, 0, 3_600_000),
      idleInTransactionTimeoutMs: boundedInt('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', 300_000, 0, 3_600_000),
      connectionTimeoutMs: boundedInt('DB_CONNECTION_TIMEOUT_MS', 10_000, 100, 600_000),
    },
    /**
     * Internal Prometheus listener (GET /metrics). Unset/0 = disabled. Never route it through the
     * public load balancer; beyond loopback every scrape needs `Authorization: Bearer METRICS_TOKEN`.
     */
    metricsPort: boundedInt('METRICS_PORT', 0, 0, 65_535),
    metricsHost: process.env.METRICS_HOST ?? '127.0.0.1',
    metricsToken: process.env.METRICS_TOKEN ?? '',
  };
  if (process.env.NODE_ENV === 'production') {
    for (const [name, value] of Object.entries({ API_PUBLIC_URL: cfg.apiUrl, WEB_PUBLIC_URL: cfg.webUrl, TRACKING_PUBLIC_URL: cfg.trackingUrl })) {
      if (!value.startsWith('https://')) throw new Error(`${name} must use HTTPS in production`);
    }
    if (cfg.trustProxy === false) throw new Error('TRUST_PROXY (true, a hop count, or proxy CIDRs) is required in production behind a TLS proxy');
    if (!process.env.RELAY_MAX_BRAND_DAILY_SEND_LIMIT) throw new Error('RELAY_MAX_BRAND_DAILY_SEND_LIMIT must be explicitly set in production');
    if (cfg.metricsToken && cfg.metricsToken.length < 32) throw new Error('METRICS_TOKEN must be at least 32 characters in production');
  }
  if (cfg.metricsToken && /\s/.test(cfg.metricsToken)) throw new Error('METRICS_TOKEN must not contain whitespace');
  if (cfg.metricsPort && cfg.metricsPort === cfg.port) throw new Error('METRICS_PORT must differ from PORT');
  if (cfg.metricsPort && !['127.0.0.1', '::1', 'localhost'].includes(cfg.metricsHost) && !cfg.metricsToken) {
    throw new Error('METRICS_TOKEN is required when the metrics listener binds beyond loopback (METRICS_HOST)');
  }
  return cfg;
}
export type Config = ReturnType<typeof loadConfig>;
