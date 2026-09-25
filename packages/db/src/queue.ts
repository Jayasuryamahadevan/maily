/**
 * Postgres-backed job queue. Enqueue inside the same transaction as the business write and you
 * get the transactional-outbox guarantee for free (no lost or phantom jobs).
 *
 * Claiming is fair across brands: each claim batch takes at most one job per brand first
 * (DISTINCT ON brand_id), so one brand's 1M-recipient campaign cannot starve another brand's
 * abandoned-cart flow. Lanes add priority on top: realtime is polled before bulk.
 */
import type { Queryable, Db } from './client.js';

export type Lane = 'realtime' | 'bulk' | 'maintenance';

export interface EnqueueOptions {
  lane?: Lane;
  brandId?: string | null;
  runAt?: Date;
  dedupeKey?: string;
  maxAttempts?: number;
}

export interface Job<P = any> {
  id: number;
  lane: Lane;
  kind: string;
  brand_id: string | null;
  payload: P;
  attempts: number;
  max_attempts: number;
}

export async function enqueue(q: Queryable, kind: string, payload: unknown, o: EnqueueOptions = {}): Promise<number | null> {
  const r = await q.query(
    `INSERT INTO jobs (lane, kind, brand_id, payload, run_at, dedupe_key, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (kind, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
     RETURNING id`,
    [o.lane ?? 'realtime', kind, o.brandId ?? null, JSON.stringify(payload ?? {}), o.runAt ?? new Date(), o.dedupeKey ?? null, o.maxAttempts ?? 8],
  );
  return r.rows[0]?.id ?? null;
}

export async function claim(db: Db, lane: Lane, workerId: string, limit = 10, leaseSeconds = 120): Promise<Job[]> {
  const r = await db.query(
    `WITH fair AS (
       SELECT DISTINCT ON (COALESCE(brand_id, '00000000-0000-0000-0000-000000000000'::uuid)) id
       FROM jobs
       WHERE status = 'queued' AND lane = $1 AND run_at <= now()
       ORDER BY COALESCE(brand_id, '00000000-0000-0000-0000-000000000000'::uuid), run_at
       LIMIT $3
     ), picked AS (
       SELECT id FROM jobs
       -- status is re-checked on the locked row version, so two workers can never claim the same job.
       WHERE status = 'queued' AND (id IN (SELECT id FROM fair)
          OR id IN (SELECT id FROM jobs WHERE status = 'queued' AND lane = $1 AND run_at <= now() ORDER BY run_at LIMIT $3))
       ORDER BY (id IN (SELECT id FROM fair)) DESC, run_at
       LIMIT $3
       FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs j SET status = 'running', attempts = attempts + 1, locked_by = $2,
            locked_until = now() + make_interval(secs => $4)
     FROM picked WHERE j.id = picked.id
     RETURNING j.id, j.lane, j.kind, j.brand_id, j.payload, j.attempts, j.max_attempts`,
    [lane, workerId, limit, leaseSeconds],
  );
  return r.rows;
}

export async function complete(db: Db, id: number) {
  await db.query(`UPDATE jobs SET status = 'done', finished_at = now(), locked_until = NULL WHERE id = $1`, [id]);
}

/** Exponential backoff with full jitter, capped at 1h. Dead-letters after max_attempts. */
export async function fail(db: Db, job: Job, err: unknown, retryAfterMs?: number) {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (job.attempts >= job.max_attempts) {
    await db.query(`UPDATE jobs SET status = 'dead', last_error = $2, finished_at = now(), locked_until = NULL WHERE id = $1`, [job.id, msg.slice(0, 4000)]);
    return 'dead' as const;
  }
  const base = Math.min(3_600_000, 1000 * 2 ** job.attempts);
  const delay = retryAfterMs ?? Math.floor(Math.random() * base);
  await db.query(
    `UPDATE jobs SET status = 'queued', last_error = $2, run_at = now() + make_interval(secs => $3), locked_until = NULL WHERE id = $1`,
    [job.id, msg.slice(0, 4000), delay / 1000],
  );
  return 'retry' as const;
}

/** Returns expired leases (crashed workers) to the queue. */
export async function reapExpired(db: Db): Promise<number> {
  const r = await db.query(`UPDATE jobs SET status = 'queued', locked_until = NULL WHERE status = 'running' AND locked_until < now()`);
  return r.rowCount ?? 0;
}

export async function queueStats(q: Queryable) {
  const r = await q.query(`
    SELECT lane, status, count(*)::int AS n, EXTRACT(EPOCH FROM now() - min(run_at))::int AS oldest_seconds
    FROM jobs WHERE status IN ('queued','running','dead') GROUP BY lane, status`);
  return r.rows;
}
