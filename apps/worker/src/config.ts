import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
/** Worker configuration from environment. Fails fast on missing required secrets. */
const req = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env var ${k}`);
  return v;
};

const provider = (value: string): 'smtp' | 'ses' | 'log' => {
  if (value === 'smtp' || value === 'ses' || value === 'log') return value;
  throw new Error('MAIL_PROVIDER must be one of smtp, ses, or log');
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
    databaseUrl: req('DATABASE_URL_WORKER'),
    masterKey: req('RELAY_MASTER_KEY'),
    signingKey: req('RELAY_SIGNING_KEY'),
    trackingUrl: process.env.TRACKING_PUBLIC_URL ?? 'http://localhost:4000',
    webUrl: process.env.WEB_PUBLIC_URL ?? 'http://localhost:3000',
    apiUrl: process.env.API_PUBLIC_URL ?? 'http://localhost:4000',
    mail: {
      MAIL_PROVIDER: provider(process.env.MAIL_PROVIDER ?? 'smtp'),
      SMTP_HOST: process.env.SMTP_HOST ?? '127.0.0.1',
      SMTP_PORT: boundedInt('SMTP_PORT', 1025, 1, 65_535),
      SMTP_SECURE: process.env.SMTP_SECURE === 'true',
      AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
      SES_CONFIGURATION_SET: process.env.SES_CONFIGURATION_SET,
    },
    feedbackIdSender: process.env.FEEDBACK_ID_SENDER ?? 'relay',
    platformFrom: process.env.PLATFORM_FROM_EMAIL ?? 'no-reply@relay.localhost',
    shopify: {
      apiKey: process.env.SHOPIFY_API_KEY ?? '',
      apiSecret: process.env.SHOPIFY_API_SECRET ?? '',
      apiVersion: process.env.SHOPIFY_API_VERSION ?? '2026-07',
    },
    // Relative paths resolve against the repo root: API and worker run from different package dirs
    // under `pnpm dev`, and must agree on where export files live.
    exportDir: resolve(fileURLToPath(new URL('../../../', import.meta.url)), process.env.EXPORT_DIR ?? 'data/exports'),
    // Hard quotas are independent of warm-up and the provider's own quotas. Operators must set
    // these explicitly for production; safe defaults keep local development from becoming open-ended.
    platformDailySendLimit: boundedInt('RELAY_PLATFORM_DAILY_SEND_LIMIT', 100_000, 1, 100_000_000),
    defaultBrandDailySendLimit: boundedInt('RELAY_DEFAULT_BRAND_DAILY_SEND_LIMIT', 10_000, 1, 10_000_000),
    maxBrandDailySendLimit: boundedInt('RELAY_MAX_BRAND_DAILY_SEND_LIMIT', 50_000, 1, 100_000_000),
    throttleRecoveryCooldownHours: boundedInt('RELAY_THROTTLE_RECOVERY_COOLDOWN_HOURS', 24, 1, 168),
    concurrency: {
      realtime: boundedInt('WORKER_REALTIME_CONCURRENCY', 8, 1, 64),
      bulk: boundedInt('WORKER_BULK_CONCURRENCY', 4, 1, 64),
      maintenance: boundedInt('WORKER_MAINTENANCE_CONCURRENCY', 2, 1, 32),
    },
    workerId: process.env.WORKER_ID ?? `worker-${process.pid}`,
  };
  if (process.env.NODE_ENV === 'production') {
    for (const name of ['RELAY_PLATFORM_DAILY_SEND_LIMIT', 'RELAY_DEFAULT_BRAND_DAILY_SEND_LIMIT', 'RELAY_MAX_BRAND_DAILY_SEND_LIMIT']) {
      if (!process.env[name]) throw new Error(`${name} must be explicitly set in production`);
    }
    if (cfg.mail.MAIL_PROVIDER !== 'ses') throw new Error('MAIL_PROVIDER=ses is required in production');
    if (!process.env.AWS_REGION) throw new Error('AWS_REGION is required for SES in production');
    if (cfg.defaultBrandDailySendLimit > cfg.maxBrandDailySendLimit) {
      throw new Error('RELAY_DEFAULT_BRAND_DAILY_SEND_LIMIT cannot exceed RELAY_MAX_BRAND_DAILY_SEND_LIMIT');
    }
    for (const [name, value] of Object.entries({ API_PUBLIC_URL: cfg.apiUrl, WEB_PUBLIC_URL: cfg.webUrl, TRACKING_PUBLIC_URL: cfg.trackingUrl })) {
      if (!value.startsWith('https://')) throw new Error(`${name} must use HTTPS in production`);
    }
  }
  return cfg;
}

export type Config = ReturnType<typeof loadConfig>;
