/**
 * Erasure and data-lifecycle: an erased person survives only as an address hash, every artefact that
 * could hold them is removed or invalidated, and retention sweeps strip secrets and personal data on
 * schedule.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailHash } from '@relay/core';
import { Db, one, many, reapExpired, suppressionFor, upsertProfile } from '@relay/db';
import { erasePerson } from './privacy.js';
import { deleteExpiredExportFiles } from './exports.js';
import { runRetention, scrubSecrets } from './scheduler.js';
import { runExport } from './exports.js';
import type { Ctx } from './context.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const db = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 4);
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
let exportDir = '';
let ctx: Ctx;

beforeAll(async () => {
  exportDir = await mkdtemp(join(tmpdir(), 'relay-privacy-'));
  ctx = { db, cfg: { exportDir } } as unknown as Ctx;
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'privacy integration test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Privacy test',$3)`, [brandId, orgId, `priv-${brandId.slice(0, 8)}`]);
});

afterAll(async () => {
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM inbound_webhooks WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await rm(exportDir, { recursive: true, force: true });
  await Promise.all([db.end(), owner.end()]);
});

async function exportFile(kind: string, params: Record<string, unknown> = {}) {
  const id = randomUUID();
  const ext = kind === 'profiles' ? 'csv' : 'jsonl';
  const path = join(exportDir, brandId, `${id}.${ext}`);
  await mkdir(join(exportDir, brandId), { recursive: true });
  await writeFile(path, 'personal data\n');
  await db.query(
    `INSERT INTO exports (id, brand_id, kind, status, params, file_path, row_count, completed_at, expires_at)
     VALUES ($1,$2,$3,'done',$4,$5,1,now(),now() + interval '7 days')`, [id, brandId, kind, JSON.stringify(params), path]);
  return { id, path };
}

const exists = (p: string) => stat(p).then(() => true, () => false);

describe('erasure', () => {
  it('erases the person and everything merged into them, keeping only address hashes', async () => {
    const jane = `jane-${randomUUID().slice(0, 8)}@example.test`;
    const old = `old-${randomUUID().slice(0, 8)}@example.test`;
    const keep = `keep-${randomUUID().slice(0, 8)}@example.test`;
    const a = (await one(db.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'subscribed') RETURNING id`, [brandId, jane]))!.id;
    const b = (await one(db.pool, `INSERT INTO profiles (brand_id, email, merged_into) VALUES ($1,NULL,$2) RETURNING id`, [brandId, a]))!.id;
    const other = (await one(db.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'subscribed') RETURNING id`, [brandId, keep]))!.id;
    await db.query(`INSERT INTO profile_merges (brand_id, winner_id, loser_id, loser_snapshot, winner_snapshot, reason) VALUES ($1,$2,$3,$4,$5,'test')`,
      [brandId, a, b, JSON.stringify({ email: old }), JSON.stringify({ email: jane })]);
    await db.query(`INSERT INTO events (brand_id, profile_id, metric, occurred_at) VALUES ($1,$2,'Viewed Product',now()), ($1,$3,'Viewed Product',now()), ($1,$4,'Viewed Product',now())`, [brandId, a, b, other]);
    const form = (await one(db.pool, `INSERT INTO forms (brand_id, name) VALUES ($1,'Signup') RETURNING id`, [brandId]))!.id;
    // An unlinked submission for the old address is the same person too.
    await db.query(`INSERT INTO form_submissions (brand_id, form_id, profile_id, email, status) VALUES ($1,$2,$3,$4,'confirmed'), ($1,$2,NULL,$5,'pending_confirmation'), ($1,$2,$6,$7,'confirmed')`,
      [brandId, form, a, jane, old, other, keep]);
    await db.query(`INSERT INTO suppressions (brand_id, email, reason, source) VALUES ($1,$2,'unsubscribe','test')`, [brandId, jane]);
    await db.query(`INSERT INTO audit_log (brand_id, actor, action, target) VALUES ($1,'user:test','suppression.added',$2)`, [brandId, `email:${jane}`]);
    const wide = await exportFile('profiles');
    const personErased = await exportFile('person', { email: jane });
    const person = await exportFile('person', { email: keep });

    await erasePerson(ctx, brandId, a, 'privacy-request:test');

    expect(await many(db.pool, `SELECT id FROM profiles WHERE brand_id = $1 ORDER BY id`, [brandId])).toEqual([{ id: other }]);
    const hashes = (await many(db.pool, `SELECT email_hash FROM erased_addresses WHERE brand_id = $1`, [brandId])).map((r) => r.email_hash).sort();
    expect(hashes).toEqual([emailHash(jane), emailHash(old)].sort());
    // No plain-text copy of the address survives as a suppression; the hash still blocks sending.
    expect(await one(db.pool, `SELECT 1 FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, jane])).toBeNull();
    expect(await suppressionFor(db.pool, brandId, jane)).toBe('erasure');
    expect(await suppressionFor(db.pool, brandId, old.toUpperCase())).toBe('erasure');
    expect(await suppressionFor(db.pool, brandId, keep)).toBeNull();
    expect((await many(db.pool, `SELECT profile_id FROM events WHERE brand_id = $1`, [brandId])).map((r) => r.profile_id)).toEqual([other]);
    expect((await many(db.pool, `SELECT email::text FROM form_submissions WHERE brand_id = $1`, [brandId])).map((r) => r.email)).toEqual([keep]);
    expect(await one(db.pool, `SELECT target FROM audit_log WHERE brand_id = $1 AND action = 'suppression.added'`, [brandId]))
      .toEqual({ target: `email_sha256:${emailHash(jane)}` });
    // Brand-wide exports made before the erasure are withdrawn and their files deleted; a person
    // export about someone else is untouched.
    expect(await one(db.pool, `SELECT file_path, expired_reason FROM exports WHERE id = $1`, [wide.id])).toEqual({ file_path: null, expired_reason: 'erasure' });
    expect(await exists(wide.path)).toBe(false);
    expect(await one(db.pool, `SELECT file_path, expired_reason FROM exports WHERE id = $1`, [personErased.id])).toEqual({ file_path: null, expired_reason: 'erasure' });
    expect(await exists(personErased.path)).toBe(false);
    expect(await one(db.pool, `SELECT expired_at FROM exports WHERE id = $1`, [person.id])).toEqual({ expired_at: null });
    expect(await exists(person.path)).toBe(true);

    // If the erase commits before an already-running person export has assigned its file_path,
    // the export must remove its output when it finishes rather than resurrecting the file.
    const racingId = randomUUID();
    await db.query(`INSERT INTO exports (id, brand_id, kind, params, expired_at, expired_reason)
      VALUES ($1,$2,'person',$3,now(),'erasure')`, [racingId, brandId, JSON.stringify({ email: jane })]);
    await runExport(ctx, brandId, racingId);
    expect(await one(db.pool, `SELECT file_path, expired_reason FROM exports WHERE id = $1`, [racingId]))
      .toEqual({ file_path: null, expired_reason: 'erasure' });
    expect(await exists(join(exportDir, brandId, `${racingId}.jsonl`))).toBe(false);

    // Re-running is a no-op, and the address can never be re-subscribed.
    await erasePerson(ctx, brandId, a, 'privacy-request:test');
    await expect(db.tx((tx) => upsertProfile(tx, brandId, { email: jane, consent: { state: 'subscribed', source: 'form' } } as never)))
      .rejects.toThrow(/erasure/);
  });
});

describe('retention', () => {
  it('scrubs sign-in links from finished platform-email jobs', async () => {
    const job = await one(db.pool,
      `INSERT INTO jobs (kind, brand_id, payload, status, finished_at) VALUES ('platform.email',$1,'{"to":"x@example.test","link":"https://relay.test/login?token=secret"}','done',now() - interval '5 minutes') RETURNING id`, [brandId]);
    await scrubSecrets(ctx, `interval '1 hour'`);
    expect(await one(db.pool, `SELECT payload FROM jobs WHERE id = $1`, [job!.id])).toEqual({ payload: {} });
  });

  it('redacts old webhook bodies, deletes old rows and expired export files', async () => {
    const ins = (processedAgo: string) => one(db.pool,
      `INSERT INTO inbound_webhooks (provider, external_id, topic, account, brand_id, payload, status, processed_at)
       VALUES ('shopify',$1,'orders/create','shop.test',$2,'{"email":"buyer@example.test"}','processed',now() - $3::interval) RETURNING id`,
      [randomUUID(), brandId, processedAgo]);
    const recent = await ins('1 hour');
    const stale = await ins('4 days');
    const ancient = await ins('15 days');
    const expired = await exportFile('messages');
    await db.query(`UPDATE exports SET expires_at = now() - interval '1 minute' WHERE id = $1`, [expired.id]);

    await runRetention(ctx);

    expect(await one(db.pool, `SELECT payload FROM inbound_webhooks WHERE id = $1`, [recent!.id])).toEqual({ payload: { email: 'buyer@example.test' } });
    expect(await one(db.pool, `SELECT payload FROM inbound_webhooks WHERE id = $1`, [stale!.id])).toEqual({ payload: { redacted: 'retention' } });
    expect(await one(db.pool, `SELECT 1 FROM inbound_webhooks WHERE id = $1`, [ancient!.id])).toBeNull();
    expect(await one(db.pool, `SELECT file_path, expired_reason FROM exports WHERE id = $1`, [expired.id])).toEqual({ file_path: null, expired_reason: 'retention' });
    expect(await exists(expired.path)).toBe(false);
    expect(await deleteExpiredExportFiles(ctx, brandId)).toBe(0);
  });

  it('dead-letters a job whose every attempt lost its lease instead of retrying it forever', async () => {
    const stuck = await one(db.pool,
      `INSERT INTO jobs (kind, brand_id, status, attempts, max_attempts, locked_until, locked_by) VALUES ('test.noop',$1,'running',3,3,now() - interval '1 minute','w1') RETURNING id`, [brandId]);
    const retry = await one(db.pool,
      `INSERT INTO jobs (kind, brand_id, status, attempts, max_attempts, locked_until, locked_by) VALUES ('test.noop',$1,'running',1,3,now() - interval '1 minute','w1') RETURNING id`, [brandId]);
    await reapExpired(db);
    expect(await one(db.pool, `SELECT status FROM jobs WHERE id = $1`, [stuck!.id])).toEqual({ status: 'dead' });
    expect(await one(db.pool, `SELECT status FROM jobs WHERE id = $1`, [retry!.id])).toEqual({ status: 'queued' });
  });
});
