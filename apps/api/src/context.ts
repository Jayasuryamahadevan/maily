import { Db } from '@relay/db';
import { LocalKeyProvider, type KeyProvider } from '@relay/core';
import type { Config } from './config.js';

export interface AppCtx {
  cfg: Config;
  /** relay_app role — RLS enforced. Use `db.brand(brandId, tx => ...)` for tenant data. */
  db: Db;
  /** relay_worker role — BYPASSRLS. Only for auth, public token endpoints and webhooks. */
  sys: Db;
  keys: KeyProvider;
}

export function createAppCtx(cfg: Config): AppCtx {
  const d = cfg.database;
  const common = { statementTimeoutMs: d.statementTimeoutMs, idleInTransactionTimeoutMs: d.idleInTransactionTimeoutMs, connectionTimeoutMs: d.connectionTimeoutMs };
  return {
    cfg,
    db: new Db(cfg.databaseUrl, { ...common, max: d.appPoolMax, applicationName: 'relay-api' }),
    sys: new Db(cfg.systemDatabaseUrl, { ...common, max: d.systemPoolMax, applicationName: 'relay-api-system' }),
    keys: new LocalKeyProvider(cfg.masterKey),
  };
}
