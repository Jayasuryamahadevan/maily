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
  return { cfg, db: new Db(cfg.databaseUrl, 20), sys: new Db(cfg.systemDatabaseUrl, 10), keys: new LocalKeyProvider(cfg.masterKey) };
}
