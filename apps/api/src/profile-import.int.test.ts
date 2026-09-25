import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@relay/core';
import { Db, one } from '@relay/db';
import { processProfileImport } from '../../worker/src/imports.js';
import type { Ctx } from '../../worker/src/context.js';
import { buildApp } from './main.js';

// This test crosses the public HTTP boundary, the transactional outbox, and the worker parser.
// It is deliberately separate from the worker-only tests so a broken raw-body parser or route
// authorization cannot be mistaken for a working import pipeline.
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
const worker = new Db(process.env.DATABASE_URL_WORKER, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const keyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
let app: Awaited<ReturnType<typeof buildApp>>['app'];

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'CSV import API integration test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'CSV import API test',$3)`, [brandId, orgId, `csv-api-${brandId.slice(0, 8)}`]);
  await owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent)
     VALUES ($1,$2,'CSV import test key',$3,$4,$5,false)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), ['profiles:read', 'profiles:write']],
  );
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${keyId}`]);
  await Promise.all([owner.end(), worker.end()]);
});

describe('CSV profile import HTTP pipeline', () => {
  it('stages CSV, enqueues it transactionally, processes it off-request, and exposes safe status', async () => {
    const create = await app.inject({
      method: 'POST',
      url: `/v1/brands/${brandId}/profile-imports`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { consent: { state: 'never_subscribed' } },
    });
    expect(create.statusCode).toBe(201);
    const staged = create.json() as { id: string; uploadPath: string; status: string };
    expect(staged).toMatchObject({ status: 'draft', uploadPath: expect.stringContaining(staged.id) });

    const csv = 'email,first_name,property.plan\napi-import@example.test,Pat,enterprise';
    const upload = await app.inject({
      method: 'PUT',
      url: staged.uploadPath,
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'text/csv' },
      payload: csv,
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json()).toMatchObject({ id: staged.id, status: 'queued', sourceBytes: Buffer.byteLength(csv) });

    const job = await one(worker.pool, `SELECT id FROM jobs WHERE kind = 'profile_import.process' AND payload->>'importId' = $1`, [staged.id]);
    expect(job).not.toBeNull();
    await processProfileImport({ db: worker } as Ctx, staged.id);

    const status = await app.inject({
      method: 'GET',
      url: `/v1/brands/${brandId}/profile-imports/${staged.id}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      id: staged.id,
      status: 'completed',
      totalRows: 1,
      createdRows: 1,
      skippedRows: 0,
      sourceBytes: 0,
    });
    expect(JSON.stringify(status.json())).not.toContain('api-import@example.test');
  });
});
