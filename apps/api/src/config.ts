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
  };
  if (process.env.NODE_ENV === 'production') {
    for (const [name, value] of Object.entries({ API_PUBLIC_URL: cfg.apiUrl, WEB_PUBLIC_URL: cfg.webUrl, TRACKING_PUBLIC_URL: cfg.trackingUrl })) {
      if (!value.startsWith('https://')) throw new Error(`${name} must use HTTPS in production`);
    }
    if (process.env.TRUST_PROXY !== 'true') throw new Error('TRUST_PROXY=true is required in production behind a TLS proxy');
    if (!process.env.RELAY_MAX_BRAND_DAILY_SEND_LIMIT) throw new Error('RELAY_MAX_BRAND_DAILY_SEND_LIMIT must be explicitly set in production');
  }
  return cfg;
}
export type Config = ReturnType<typeof loadConfig>;
