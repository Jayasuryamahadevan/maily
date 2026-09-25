import pino from 'pino';
import { Db } from '@relay/db';
import { LocalKeyProvider, type KeyProvider } from '@relay/core';
import { createProvider, type MailProvider } from '@relay/mail';
import type { Config } from './config.js';

export interface Ctx {
  cfg: Config;
  db: Db;
  log: pino.Logger;
  mail: MailProvider;
  keys: KeyProvider;
  now: () => Date;
}

export function createContext(cfg: Config, overrides: Partial<Ctx> = {}): Ctx {
  const log = pino({
    name: 'relay-worker',
    // Never log secrets or message bodies.
    redact: ['*.accessToken', '*.access_token', '*.privateKey', '*.raw', '*.html', 'payload.token'],
  });
  return {
    cfg,
    db: new Db(cfg.databaseUrl, 20),
    log,
    mail: createProvider(cfg.mail),
    keys: new LocalKeyProvider(cfg.masterKey),
    now: () => new Date(),
    ...overrides,
  };
}
