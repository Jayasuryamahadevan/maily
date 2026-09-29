/** Lease heartbeat and stale-worker guards for the durable queue. */
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Db, type Tx } from './client.js';
import { claim, complete, enqueue, fail, heartbeat, reapExpired, redactEmails } from './queue.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const worker = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 2);
const PAST = new Date('2000-01-01T00:00:00Z');
const asDb = (tx: Tx) => ({ query: tx.query.bind(tx) }) as unknown as Db;
class Rollback extends Error {}
async function inRolledBackTx(fn: (tx: Tx) => Promise<void>) {
  await worker.tx(async (tx) => { await fn(tx); throw new Rollback(); }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}
const row = async (tx: Tx, id: number) => (await tx.query(`SELECT * FROM jobs WHERE id = $1`, [id])).rows[0];
/** Hide every other queued job in the lane for this rolled-back transaction. */
const isolate = (tx: Tx, lane: string) => tx.query(`UPDATE jobs SET run_at = 'infinity' WHERE status = 'queued' AND lane = $1`, [lane]);

afterAll(() => worker.end());

describe('job leases', () => {
  it('heartbeat extends the lease only while this worker holds it', async () => {
    await inRolledBackTx(async (tx) => {
      await isolate(tx, 'maintenance');
      const db = asDb(tx);
      const id = await enqueue(tx, 'test.lease', {}, { lane: 'maintenance', brandId: randomUUID(), runAt: PAST });
      const [job] = await claim(db, 'maintenance', 'w1', 1, 5);
      expect(job).toMatchObject({ id, locked_by: 'w1', attempts: 1 });
      const before = (await row(tx, id!)).locked_until as Date;
      expect(await heartbeat(db, job!, 600)).toBe(true);
      expect(((await row(tx, id!)).locked_until as Date).getTime()).toBeGreaterThan(before.getTime());
      // A job object without lease identity can never renew.
      expect(await heartbeat(db, { ...job!, locked_by: undefined })).toBe(false);
    });
  });

  it('a stale worker cannot complete, fail or renew a job that was reaped and re-claimed', async () => {
    await inRolledBackTx(async (tx) => {
      await isolate(tx, 'maintenance');
      const db = asDb(tx);
      const id = await enqueue(tx, 'test.lease', {}, { lane: 'maintenance', brandId: randomUUID(), runAt: PAST });
      const [stale] = await claim(db, 'maintenance', 'w1', 1);
      // w1 stalls past its lease; the reaper returns the job; w2 claims it.
      await tx.query(`UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1`, [id]);
      expect(await reapExpired(db)).toBeGreaterThanOrEqual(1);
      expect(await heartbeat(db, stale!)).toBe(false); // reaped, not yet re-claimed
      const [fresh] = await claim(db, 'maintenance', 'w2', 1);
      expect(fresh).toMatchObject({ id, locked_by: 'w2', attempts: 2 });

      expect(await heartbeat(db, stale!)).toBe(false);
      expect(await complete(db, stale!)).toBe(false);
      expect(await fail(db, stale!, new Error('late'))).toBe('stale');
      expect(await row(tx, id!)).toMatchObject({ status: 'running', locked_by: 'w2', last_error: null });

      // Even the same worker id on a later attempt is a different lease.
      expect(await complete(db, { ...fresh!, attempts: 1 })).toBe(false);
      expect(await complete(db, fresh!)).toBe(true);
      expect((await row(tx, id!)).status).toBe('done');
      expect(await fail(db, fresh!, new Error('after done'))).toBe('stale');
    });
  });

  it('stored job errors have recipient email addresses redacted', async () => {
    await inRolledBackTx(async (tx) => {
      await isolate(tx, 'maintenance');
      const db = asDb(tx);
      await enqueue(tx, 'test.redact', {}, { lane: 'maintenance', brandId: randomUUID(), runAt: PAST });
      const [job] = await claim(db, 'maintenance', 'w1', 1);
      expect(await fail(db, job!, new Error('550 5.1.1 <Jane.Doe+x@Example.co.uk>: user unknown'))).toBe('retry');
      expect((await row(tx, job!.id)).last_error).toBe('Error: 550 5.1.1 <[email]>: user unknown');
    });
    expect(redactEmails('a@b.io and c.d@e-f.example')).toBe('[email] and [email]');
  });
});
