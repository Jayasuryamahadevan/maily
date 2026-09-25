import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, one } from '@relay/db';
import { failProfileImport, processProfileImport } from './imports.js';
import type { Ctx } from './context.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const db = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 4);
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const ctx = { db } as Ctx;

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'CSV import integration test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'CSV import test',$3)`, [brandId, orgId, `csv-${brandId.slice(0, 8)}`]);
});

afterAll(async () => {
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await Promise.all([db.end(), owner.end()]);
});

describe('CSV profile import worker', () => {
  it('imports bounded rows off-request, preserves non-subscribed consent, records row errors, and deletes the source', async () => {
    const csv = [
      'email,first_name,property.plan',
      'first@example.test,Ada,pro',
      ',Missing email,basic',
      'second@example.test,Grace,team',
    ].join('\n');
    const imp = await one(db.pool,
      `INSERT INTO profile_imports (brand_id, status, source_csv, source_bytes, options, created_by)
       VALUES ($1,'queued',$2,octet_length($2),$3::jsonb,'user:test') RETURNING id`,
      [brandId, csv, JSON.stringify({ consent: { state: 'never_subscribed' } })]);
    await processProfileImport(ctx, imp!.id);

    const done = await one(db.pool, `SELECT * FROM profile_imports WHERE id = $1`, [imp!.id]);
    expect(done).toMatchObject({ status: 'completed', total_rows: 3, processed_rows: 3, created_rows: 2, skipped_rows: 1, source_csv: null, source_bytes: 0 });
    expect(done!.error_summary).toHaveLength(1);
    const profiles = await db.query(`SELECT email, first_name, email_consent, properties FROM profiles WHERE brand_id = $1 ORDER BY email`, [brandId]);
    expect(profiles.rows).toEqual([
      { email: 'first@example.test', first_name: 'Ada', email_consent: 'never_subscribed', properties: { plan: 'pro' } },
      { email: 'second@example.test', first_name: 'Grace', email_consent: 'never_subscribed', properties: { plan: 'team' } },
    ]);
  });

  it('rejects malformed CSV without retrying or retaining its raw contents', async () => {
    const imp = await one(db.pool,
      `INSERT INTO profile_imports (brand_id, status, source_csv, source_bytes, options, created_by)
       VALUES ($1,'queued','email,unknown field\na@example.test,x',33,'{}','user:test') RETURNING id`, [brandId]);
    await processProfileImport(ctx, imp!.id);
    const failed = await one(db.pool, `SELECT status, error, source_csv, source_bytes FROM profile_imports WHERE id = $1`, [imp!.id]);
    expect(failed).toMatchObject({ status: 'failed', source_csv: null, source_bytes: 0 });
    expect(failed!.error).toMatch(/Unsupported CSV column/);
  });

  it('discards sensitive source data when the queue exhausts a retriable import', async () => {
    const imp = await one(db.pool,
      `INSERT INTO profile_imports (brand_id, status, source_csv, source_bytes, options, created_by)
       VALUES ($1,'queued','email\na@example.test',20,'{}','user:test') RETURNING id`, [brandId]);
    await failProfileImport(ctx, imp!.id);
    const failed = await one(db.pool, `SELECT status, error, source_csv, source_bytes FROM profile_imports WHERE id = $1`, [imp!.id]);
    expect(failed).toMatchObject({
      status: 'failed',
      error: 'Import processing exhausted its retry budget',
      source_csv: null,
      source_bytes: 0,
    });
  });
});
