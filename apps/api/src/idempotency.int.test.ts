import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@relay/core';
import { Db, one } from '@relay/db';
import { buildApp } from './main.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const keyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzIDEM`;
let app: Awaited<ReturnType<typeof buildApp>>['app'];

const post = (url: string, payload: unknown, key?: string) => app.inject({
  method: 'POST', url, payload: payload as object,
  headers: { authorization: `Bearer ${apiKey}`, ...(key ? { 'idempotency-key': key } : {}) },
});

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Idempotency test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Idempotency test',$3)`, [brandId, orgId, `idem-${brandId.slice(0, 8)}`]);
  await owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes) VALUES ($1,$2,'idem key',$3,$4,$5)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), ['lists:read', 'lists:write']]);
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await owner.query(`DELETE FROM idempotency_keys WHERE scope = $1`, [`key:${keyId}`]);
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${keyId}`]);
  await owner.end();
});

describe('Idempotency-Key', () => {
  const url = () => `/v1/brands/${brandId}/lists`;

  it('replays the first response instead of executing twice', async () => {
    const key = randomUUID();
    const first = await post(url(), { name: 'Replay me' }, key);
    expect(first.statusCode).toBe(200);
    const again = await post(url(), { name: 'Replay me' }, key);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json().id).toBe(first.json().id);
    const n = await one(owner.pool, `SELECT count(*)::int AS n FROM lists WHERE brand_id = $1 AND name = 'Replay me'`, [brandId]);
    expect(n!.n).toBe(1);
  });

  it('rejects the same key with a different body', async () => {
    const key = randomUUID();
    expect((await post(url(), { name: 'Body A' }, key)).statusCode).toBe(200);
    const clash = await post(url(), { name: 'Body B' }, key);
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe('conflict');
  });

  it('stores client errors as final answers and validates the key format', async () => {
    const key = randomUUID();
    expect((await post(url(), { name: '' }, key)).statusCode).toBe(422);
    const replay = await post(url(), { name: '' }, key);
    expect(replay.statusCode).toBe(422);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect((await post(url(), { name: 'x' }, 'short')).statusCode).toBe(422);
  });

  it('is scoped per principal and ignored without the header', async () => {
    expect((await post(url(), { name: 'No key' })).statusCode).toBe(200);
    expect((await post(url(), { name: 'No key' })).statusCode).toBe(200);
    const n = await one(owner.pool, `SELECT count(*)::int AS n FROM lists WHERE brand_id = $1 AND name = 'No key'`, [brandId]);
    expect(n!.n).toBe(2);
  });
});
