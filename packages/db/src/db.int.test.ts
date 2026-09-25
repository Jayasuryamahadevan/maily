/**
 * Integration tests against the docker-compose Postgres (migrations already applied).
 * Every test works in its own random org/brand rows and cleans up after itself.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, type Tx } from './client.js';
import { claim, complete, enqueue, fail, reapExpired, type Job } from './queue.js';
import { consumeRateLimit, releaseDailyCapacity, reserveDailyCapacity, type DailyCapacityLimits } from './limits.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 4);
const app = new Db(`postgres://relay_app:relay_app@${HOST}/relay`, 4);
const worker = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 4);

const orgs: string[] = [];
const brands: string[] = [];

async function makeBrand(): Promise<string> {
  const org = randomUUID(), brand = randomUUID();
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'test org')`, [org]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1, $2, 'test brand', $3)`, [brand, org, `t-${brand.slice(0, 8)}`]);
  orgs.push(org); brands.push(brand);
  return brand;
}

type Q = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
async function insertProfile(q: Q, brand: string, email = `${randomUUID()}@example.com`): Promise<string> {
  const r = await q.query(`INSERT INTO profiles (brand_id, email) VALUES ($1, $2) RETURNING id`, [brand, email]);
  return r.rows[0].id;
}

/** A Db-shaped view over one transaction, so queue tests run isolated and are rolled back. */
const asDb = (tx: Tx) => ({ query: tx.query.bind(tx) }) as unknown as Db;
class Rollback extends Error {}
async function inRolledBackTx(db: Db, fn: (tx: Tx) => Promise<void>) {
  await db.tx(async (tx) => { await fn(tx); throw new Rollback(); }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

beforeAll(async () => {
  await owner.query('SELECT 1');
});

afterAll(async () => {
  if (brands.length) {
    await owner.tx(async (tx) => {
      await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
      await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1::uuid[])`, [brands]);
      await tx.query(`DELETE FROM events WHERE brand_id = ANY($1::uuid[])`, [brands]);
      await tx.query(`DELETE FROM event_dedupe WHERE brand_id = ANY($1::uuid[])`, [brands]);
      await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1::uuid[])`, [brands]);
      await tx.query(`DELETE FROM messages WHERE brand_id = ANY($1::uuid[])`, [brands]);
      await tx.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
    });
    const left = await owner.query(`SELECT count(*)::int AS n FROM brands WHERE id = ANY($1::uuid[])`, [brands]);
    expect(left.rows[0].n).toBe(0);
  }
  await Promise.all([owner.end(), app.end(), worker.end()]);
});

// ------------------------------------------------------------------ shared production limits

describe('shared API and send limits', () => {
  it('enforces one rate window across concurrent callers', async () => {
    const subject = `test:${randomUUID()}`;
    try {
      const results = await Promise.all(Array.from({ length: 8 }, () => consumeRateLimit(worker.pool, subject, 3, 60)));
      expect(results.filter((r) => r.allowed)).toHaveLength(3);
      expect(results.filter((r) => !r.allowed)).toHaveLength(5);
      expect(results.every((r) => r.retryAfterSeconds >= 1 && r.retryAfterSeconds <= 60)).toBe(true);
    } finally {
      await worker.query(`DELETE FROM api_rate_limit_buckets WHERE subject = $1`, [subject]);
    }
  });

  it('atomically reserves brand and platform capacity, and releases only a rejected hand-off', async () => {
    const brandId = randomUUID();
    const limits: DailyCapacityLimits = { brandId, day: '2099-01-01', brandLimit: 2, platformLimit: 3 };
    const scopes = ['platform', `brand:${brandId}`];
    try {
      const results = await Promise.all(Array.from({ length: 5 }, () => reserveDailyCapacity(worker, limits)));
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.exhausted === 'brand')).toBe(true);
      await releaseDailyCapacity(worker, limits);
      expect(await reserveDailyCapacity(worker, limits)).toMatchObject({ ok: true, remainingBrand: 0 });
    } finally {
      await worker.query(`DELETE FROM daily_send_capacity WHERE day = $1 AND scope = ANY($2::text[])`, [limits.day, scopes]);
    }
  });

  it('enforces the platform ceiling across different brands concurrently', async () => {
    const day = '2099-01-02';
    const brandIds = [randomUUID(), randomUUID(), randomUUID()];
    const limits = brandIds.map((brandId) => ({ brandId, day, brandLimit: 10, platformLimit: 2 }));
    try {
      const results = await Promise.all(limits.map((limit) => reserveDailyCapacity(worker, limit)));
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.exhausted === 'platform')).toBe(true);
    } finally {
      await worker.query(`DELETE FROM daily_send_capacity WHERE day = $1`, [day]);
    }
  });
});

// ------------------------------------------------------------------ RLS

describe('RLS brand isolation (relay_app)', () => {
  let A: string, B: string, profB: string;
  beforeAll(async () => {
    A = await makeBrand(); B = await makeBrand();
    profB = await insertProfile(owner, B, 'secret@b.example');
    await insertProfile(owner, A, 'mine@a.example');
  });

  it('reads only the scoped brand', async () => {
    const rows = await app.brand(A, async (tx) => (await tx.query(`SELECT brand_id, email FROM profiles`)).rows);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((r) => r.brand_id === A)).toBe(true);
    const direct = await app.brand(A, async (tx) => (await tx.query(`SELECT * FROM profiles WHERE brand_id = $1 OR id = $2`, [B, profB])).rows);
    expect(direct).toEqual([]);
  });

  it('cannot insert rows for another brand (WITH CHECK)', async () => {
    await expect(app.brand(A, (tx) => insertProfile(tx, B, 'intruder@b.example'))).rejects.toThrow(/row-level security/);
    const n = await owner.query(`SELECT count(*)::int AS n FROM profiles WHERE brand_id = $1 AND email = 'intruder@b.example'`, [B]);
    expect(n.rows[0].n).toBe(0);
  });

  it('cannot move its own rows into another brand', async () => {
    await expect(app.brand(A, (tx) => tx.query(`UPDATE profiles SET brand_id = $1 WHERE brand_id = $2`, [B, A]))).rejects.toThrow(/row-level security/);
  });

  it('cannot update or delete another brand\'s rows', async () => {
    const u = await app.brand(A, (tx) => tx.query(`UPDATE profiles SET first_name = 'pwned' WHERE id = $1`, [profB]));
    const d = await app.brand(A, (tx) => tx.query(`DELETE FROM profiles WHERE id = $1`, [profB]));
    expect(u.rowCount).toBe(0);
    expect(d.rowCount).toBe(0);
    const r = await owner.query(`SELECT first_name FROM profiles WHERE id = $1`, [profB]);
    expect(r.rows).toEqual([{ first_name: null }]);
  });

  it('sees nothing without a brand scope, and several brands when scoped to several', async () => {
    const none = await app.query(`SELECT count(*)::int AS n FROM profiles`);
    expect(none.rows[0].n).toBe(0);
    const both = await app.brand([A, B], async (tx) => (await tx.query(`SELECT DISTINCT brand_id FROM profiles WHERE brand_id = ANY($1::uuid[])`, [[A, B]])).rows);
    expect(both.map((r) => r.brand_id).sort()).toEqual([A, B].sort());
  });

  it('scopes the brands table itself and events', async () => {
    const bs = await app.brand(A, async (tx) => (await tx.query(`SELECT id FROM brands`)).rows);
    expect(bs).toEqual([{ id: A }]);
    await owner.query(`INSERT INTO events (brand_id, profile_id, metric, occurred_at) VALUES ($1, $2, 'Secret', now())`, [B, profB]);
    const ev = await app.brand(A, async (tx) => (await tx.query(`SELECT * FROM events WHERE brand_id = $1`, [B])).rows);
    expect(ev).toEqual([]);
  });

  it('the scope is transaction-local and does not leak to the next pooled use', async () => {
    await app.brand(B, (tx) => tx.query('SELECT 1'));
    const r = await app.query(`SELECT count(*)::int AS n FROM profiles WHERE brand_id = $1`, [B]);
    expect(r.rows[0].n).toBe(0);
  });

  it('cannot query event partitions directly', async () => {
    const part = (await owner.query(`SELECT tableoid::regclass::text AS t FROM events WHERE brand_id = $1 LIMIT 1`, [B])).rows[0].t;
    // Partitions have RLS and the API role has no direct table privilege. All
    // event access must go through the protected `events` parent table.
    await expect(app.brand(A, async (tx) => (await tx.query(`SELECT * FROM ${part} WHERE brand_id = $1`, [B])).rows))
      .rejects.toThrow(/permission denied/);
  });
});

// ------------------------------------------------------------------ append-only

describe('append-only tables', () => {
  let A: string, prof: string, messageId: string;
  beforeAll(async () => {
    A = await makeBrand();
    prof = await insertProfile(owner, A);
    messageId = await app.brand(A, async (tx) => {
      const m = await tx.query(
        `INSERT INTO messages (brand_id, profile_id, idempotency_key, status, decision) VALUES ($1, $2, $3, 'sent', '{}') RETURNING id`,
        [A, prof, `test:${randomUUID()}`]);
      await tx.query(`INSERT INTO message_events (brand_id, message_id, type) VALUES ($1, $2, 'delivered')`, [A, m.rows[0].id]);
      await tx.query(`INSERT INTO audit_log (brand_id, actor, action) VALUES ($1, 'system:test', 'test.write')`, [A]);
      return m.rows[0].id;
    });
  });

  it('relay_app can append to audit_log but not UPDATE or DELETE it', async () => {
    await expect(app.brand(A, (tx) => tx.query(`UPDATE audit_log SET action = 'x' WHERE brand_id = $1`, [A]))).rejects.toThrow(/permission denied/);
    await expect(app.brand(A, (tx) => tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [A]))).rejects.toThrow(/permission denied/);
    const r = await owner.query(`SELECT action FROM audit_log WHERE brand_id = $1`, [A]);
    expect(r.rows).toEqual([{ action: 'test.write' }]);
  });

  it('even roles with UPDATE privilege cannot rewrite audit_log (trigger)', async () => {
    await expect(worker.query(`UPDATE audit_log SET action = 'x' WHERE brand_id = $1`, [A])).rejects.toThrow(/audit_log is append-only/);
    await expect(worker.query(`DELETE FROM audit_log WHERE brand_id = $1`, [A])).rejects.toThrow(/audit_log is append-only/);
  });

  it('message_events rejects UPDATE', async () => {
    await expect(app.brand(A, (tx) => tx.query(`UPDATE message_events SET machine = true WHERE message_id = $1`, [messageId])))
      .rejects.toThrow(/message_events is append-only/);
    await expect(worker.query(`UPDATE message_events SET type = 'click' WHERE message_id = $1`, [messageId]))
      .rejects.toThrow(/message_events is append-only/);
    const r = await owner.query(`SELECT type, machine FROM message_events WHERE message_id = $1`, [messageId]);
    expect(r.rows).toEqual([{ type: 'delivered', machine: false }]);
  });

  it('relay_app cannot bypass append-only by setting relay.allow_erasure', async () => {
    await expect(app.brand(A, async (tx) => {
      await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
      return tx.query(`UPDATE message_events SET machine = true WHERE message_id = $1`, [messageId]);
    })).rejects.toThrow(/append-only/);
  });
});

// ------------------------------------------------------------------ queue

describe('queue', () => {
  let A: string, B: string;
  const PAST = new Date('2020-01-01T00:00:00Z');
  beforeAll(async () => { A = await makeBrand(); B = await makeBrand(); });

  /** Hides other tenants' queued jobs in this lane for the (rolled back) transaction. */
  const isolateLane = (tx: Tx, lane: string) =>
    tx.query(`UPDATE jobs SET run_at = 'infinity' WHERE status = 'queued' AND lane = $1 AND (brand_id IS NULL OR brand_id <> ALL($2::uuid[]))`, [lane, [A, B]]);
  const row = async (tx: Tx, id: number) => (await tx.query(`SELECT * FROM jobs WHERE id = $1`, [id])).rows[0];

  it('enqueue returns null on a live dedupe_key conflict', async () => {
    await inRolledBackTx(worker, async (tx) => {
      const k = `dk-${randomUUID()}`;
      const id1 = await enqueue(tx, 'test.kind', { a: 1 }, { brandId: A, dedupeKey: k });
      expect(typeof id1).toBe('number');
      expect(await enqueue(tx, 'test.kind', { a: 2 }, { brandId: A, dedupeKey: k })).toBeNull();
      // Same key under another kind is a different job.
      expect(await enqueue(tx, 'test.other', {}, { brandId: A, dedupeKey: k })).not.toBeNull();
      // Without a key there is no dedupe.
      expect(await enqueue(tx, 'test.kind', {}, { brandId: A })).not.toBeNull();
      expect(await enqueue(tx, 'test.kind', {}, { brandId: A })).not.toBeNull();
      // Once the job finishes, the key may be reused.
      await complete(asDb(tx), id1!);
      expect(await enqueue(tx, 'test.kind', { a: 3 }, { brandId: A, dedupeKey: k })).not.toBeNull();
      const j = await row(tx, id1!);
      expect(j).toMatchObject({ status: 'done', lane: 'realtime', max_attempts: 8, payload: { a: 1 } });
      expect(j.finished_at).toBeInstanceOf(Date);
    });
  });

  it('claim is fair across brands: one brand\'s backlog cannot starve another', async () => {
    await inRolledBackTx(worker, async (tx) => {
      await isolateLane(tx, 'bulk');
      for (let i = 0; i < 50; i++) await enqueue(tx, 'test.send', { i }, { lane: 'bulk', brandId: A, runAt: new Date(PAST.getTime() + i) });
      const bJob = await enqueue(tx, 'test.send', { b: true }, { lane: 'bulk', brandId: B, runAt: new Date(PAST.getTime() + 1000) });
      const batch = await claim(asDb(tx), 'bulk', 'w1', 2);
      expect(batch).toHaveLength(2);
      expect(batch.map((j) => j.brand_id).sort()).toEqual([A, B].sort());
      expect(batch.find((j) => j.brand_id === B)!.id).toBe(bJob);
      // A's oldest job is the one taken.
      expect(batch.find((j) => j.brand_id === A)!.payload).toEqual({ i: 0 });
      for (const j of batch) {
        expect(j).toMatchObject({ lane: 'bulk', kind: 'test.send', attempts: 1, max_attempts: 8 });
        expect(await row(tx, j.id)).toMatchObject({ status: 'running', locked_by: 'w1' });
      }
      // The rest fill in oldest-first; nothing is claimed twice.
      const next = await claim(asDb(tx), 'bulk', 'w2', 10);
      expect(next).toHaveLength(10);
      expect(next.every((j) => j.brand_id === A)).toBe(true);
      expect(new Set([...batch, ...next].map((j) => j.id)).size).toBe(12);
    });
  });

  it('claim respects lanes and run_at', async () => {
    await inRolledBackTx(worker, async (tx) => {
      await isolateLane(tx, 'maintenance');
      await enqueue(tx, 'test.rt', {}, { lane: 'realtime', brandId: A, runAt: PAST });
      await enqueue(tx, 'test.later', {}, { lane: 'maintenance', brandId: A, runAt: new Date(Date.now() + 3_600_000) });
      const now = await enqueue(tx, 'test.now', {}, { lane: 'maintenance', brandId: null, runAt: PAST });
      const got = await claim(asDb(tx), 'maintenance', 'w', 10);
      expect(got.map((j) => j.id)).toEqual([now]);
      expect(got[0]!.brand_id).toBeNull();
    });
  });

  it('fail() backs off exponentially, then dead-letters after max_attempts', async () => {
    await inRolledBackTx(worker, async (tx) => {
      await isolateLane(tx, 'bulk');
      const id = await enqueue(tx, 'test.flaky', {}, { lane: 'bulk', brandId: A, runAt: PAST, maxAttempts: 3 });
      const db = asDb(tx);
      const txNow: Date = (await tx.query(`SELECT now() AS t`)).rows[0].t;

      let [job] = await claim(db, 'bulk', 'w', 1);
      expect(job!.id).toBe(id);
      expect(await fail(db, job!, new Error('boom'))).toBe('retry');
      let j = await row(tx, id!);
      expect(j).toMatchObject({ status: 'queued', attempts: 1, last_error: 'Error: boom', locked_until: null });
      // attempt 1 → full jitter within [0, 2s)
      expect(j.run_at.getTime() - txNow.getTime()).toBeGreaterThanOrEqual(0);
      expect(j.run_at.getTime() - txNow.getTime()).toBeLessThan(2_000);

      // Honour an explicit Retry-After.
      await tx.query(`UPDATE jobs SET run_at = $2 WHERE id = $1`, [id, PAST]);
      [job] = await claim(db, 'bulk', 'w', 1);
      expect(job!.attempts).toBe(2);
      expect(await fail(db, job!, 'rate limited', 60_000)).toBe('retry');
      j = await row(tx, id!);
      expect(j.run_at.getTime() - txNow.getTime()).toBe(60_000);
      expect(j.last_error).toBe('rate limited');
      // Not claimable until then.
      expect(await claim(db, 'bulk', 'w', 1)).toEqual([]);

      await tx.query(`UPDATE jobs SET run_at = $2 WHERE id = $1`, [id, PAST]);
      [job] = await claim(db, 'bulk', 'w', 1);
      expect(job!.attempts).toBe(3);
      expect(await fail(db, job!, new TypeError('x'.repeat(5000)))).toBe('dead');
      j = await row(tx, id!);
      expect(j.status).toBe('dead');
      expect(j.finished_at).toBeInstanceOf(Date);
      expect(j.last_error).toHaveLength(4000);
      expect(await claim(db, 'bulk', 'w', 1)).toEqual([]);
    });
  });

  it('backoff delay grows with attempts and is capped at 1h', async () => {
    await inRolledBackTx(worker, async (tx) => {
      const id = await enqueue(tx, 'test.backoff', {}, { lane: 'bulk', brandId: A, runAt: PAST, maxAttempts: 100 });
      const txNow: Date = (await tx.query(`SELECT now() AS t`)).rows[0].t;
      const job = { id: id!, lane: 'bulk', kind: 'test.backoff', brand_id: A, payload: {}, attempts: 30, max_attempts: 100 } as Job;
      let max = 0;
      for (let i = 0; i < 20; i++) {
        await fail(asDb(tx), job, 'e');
        max = Math.max(max, (await row(tx, id!)).run_at.getTime() - txNow.getTime());
      }
      expect(max).toBeLessThanOrEqual(3_600_000);
      expect(max).toBeGreaterThan(60_000); // 20 draws from U[0,1h): essentially certain
    });
  });

  it('reapExpired returns crashed workers\' jobs to the queue', async () => {
    await inRolledBackTx(worker, async (tx) => {
      await isolateLane(tx, 'bulk');
      const db = asDb(tx);
      const dead = await enqueue(tx, 'test.crash', {}, { lane: 'bulk', brandId: A, runAt: PAST });
      const alive = await enqueue(tx, 'test.alive', {}, { lane: 'bulk', brandId: B, runAt: PAST });
      const got = await claim(db, 'bulk', 'w', 2, 120);
      expect(got.map((j) => j.id).sort()).toEqual([dead, alive].sort());
      await tx.query(`UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1`, [dead]);
      expect(await reapExpired(db)).toBeGreaterThanOrEqual(1);
      expect(await row(tx, dead!)).toMatchObject({ status: 'queued', locked_until: null, attempts: 1 });
      expect((await row(tx, alive!)).status).toBe('running');
      const again = await claim(db, 'bulk', 'w2', 5);
      expect(again.map((j) => j.id)).toEqual([dead]);
      expect(again[0]!.attempts).toBe(2);
    });
  });

  it('SKIP LOCKED: concurrent workers never receive the same job', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push((await enqueue(worker.pool, 'test.concurrent', { i }, { lane: 'bulk', brandId: i % 2 ? A : B, runAt: PAST }))!);
    try {
      const c1 = await worker.pool.connect(), c2 = await worker.pool.connect();
      try {
        await c1.query('BEGIN'); await c2.query('BEGIN');
        const [j1, j2] = await Promise.all([claim(asDb(c1), 'bulk', 'w1', 3), claim(asDb(c2), 'bulk', 'w2', 3)]);
        const mine = [...j1, ...j2].filter((j) => ids.includes(j.id)).map((j) => j.id);
        expect(new Set(mine).size).toBe(mine.length);
        await c1.query('ROLLBACK'); await c2.query('ROLLBACK');
      } finally { c1.release(); c2.release(); }
    } finally {
      await worker.query(`DELETE FROM jobs WHERE id = ANY($1::bigint[])`, [ids]);
    }
  });
});

// ------------------------------------------------------------------ events

describe('events partitioning and dedupe', () => {
  let A: string, prof: string;
  beforeAll(async () => { A = await makeBrand(); prof = await insertProfile(owner, A); });

  it('stores current-month events in that month\'s partition', async () => {
    const id = await app.brand(A, async (tx) => (await tx.query(
      `INSERT INTO events (brand_id, profile_id, metric, occurred_at, properties, value) VALUES ($1, $2, 'Placed Order', now(), '{"sku":"A"}', 12.5) RETURNING id`,
      [A, prof])).rows[0].id);
    const r = await owner.query(`SELECT tableoid::regclass::text AS part, value, is_machine FROM events WHERE id = $1`, [id]);
    const month = new Date().toISOString().slice(0, 7).replace('-', '_');
    expect(r.rows).toEqual([{ part: `events_${month}`, value: 12.5, is_machine: false }]);
  });

  it('months without a partition land in events_default', async () => {
    const id = await app.brand(A, async (tx) => (await tx.query(
      `INSERT INTO events (brand_id, profile_id, metric, occurred_at) VALUES ($1, $2, 'Old', '2019-03-01T00:00:00Z') RETURNING id`, [A, prof])).rows[0].id);
    const r = await owner.query(`SELECT tableoid::regclass::text AS part FROM events WHERE id = $1`, [id]);
    expect(r.rows[0].part).toBe('events_default');
  });

  it('relay_ensure_event_partition is idempotent', async () => {
    const m = new Date(); m.setUTCDate(1);
    await owner.query(`SELECT relay_ensure_event_partition($1::date)`, [m.toISOString().slice(0, 10)]);
    await owner.query(`SELECT relay_ensure_event_partition($1::date)`, [m.toISOString().slice(0, 10)]);
  });

  it('lets the worker pre-create secured event partitions without granting it DDL rights', async () => {
    const m = new Date(Date.UTC(new Date().getUTCFullYear() + 2, 0, 1));
    const name = `events_${m.getUTCFullYear()}_01`;
    await worker.query(`SELECT relay_ensure_event_partition($1::date)`, [m.toISOString().slice(0, 10)]);
    const r = await owner.query(
      `SELECT relrowsecurity, has_table_privilege('relay_app', oid, 'SELECT') AS api_can_select FROM pg_class WHERE relname = $1`, [name]);
    expect(r.rows).toEqual([{ relrowsecurity: true, api_can_select: false }]);
  });

  it('event_dedupe primary key prevents duplicate ingestion', async () => {
    const key = `shopify:order:${randomUUID()}`;
    await app.brand(A, (tx) => tx.query(`INSERT INTO event_dedupe (brand_id, key, event_id) VALUES ($1, $2, $3)`, [A, key, randomUUID()]));
    await expect(app.brand(A, (tx) => tx.query(`INSERT INTO event_dedupe (brand_id, key, event_id) VALUES ($1, $2, $3)`, [A, key, randomUUID()])))
      .rejects.toMatchObject({ code: '23505' });
    const r = await app.brand(A, (tx) => tx.query(
      `INSERT INTO event_dedupe (brand_id, key, event_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING event_id`, [A, key, randomUUID()]));
    expect(r.rowCount).toBe(0);
    // The same key in another brand is independent.
    const B = await makeBrand();
    await app.brand(B, (tx) => tx.query(`INSERT INTO event_dedupe (brand_id, key, event_id) VALUES ($1, $2, $3)`, [B, key, randomUUID()]));
  });

  it('the events primary key rejects an exact duplicate row', async () => {
    const id = randomUUID(), at = new Date();
    const ins = (tx: Tx) => tx.query(`INSERT INTO events (id, brand_id, profile_id, metric, occurred_at) VALUES ($1, $2, $3, 'Dup', $4)`, [id, A, prof, at]);
    await app.brand(A, ins);
    await expect(app.brand(A, ins)).rejects.toMatchObject({ code: '23505' });
  });
});
