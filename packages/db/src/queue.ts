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
  /** The worker that holds the lease (set by claim()). With `attempts`, it identifies this lease. */
  locked_by?: string | null;
}

/**
 * Default lease. A running handler renews it with heartbeat() every third of this, so a long
 * campaign batch keeps its lease while a crashed worker's job is reaped within ~2 minutes.
 */
export const LEASE_SECONDS = 120;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** Replaces anything that looks like an email address. Job errors and logs must not carry recipient PII. */
export function redactEmails(s: string): string {
  return s.replace(EMAIL_RE, '[email]');
}

/** A log-safe error summary: name, message and stack with email addresses redacted. */
export function redactError(err: unknown): { type: string; message: string; stack?: string } {
  if (err instanceof Error) {
    return { type: err.name, message: redactEmails(err.message), ...(err.stack ? { stack: redactEmails(err.stack) } : {}) };
  }
  return { type: typeof err, message: redactEmails(String(err)) };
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

export async function claim(db: Db, lane: Lane, workerId: string, limit = 10, leaseSeconds = LEASE_SECONDS): Promise<Job[]> {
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
     RETURNING j.id, j.lane, j.kind, j.brand_id, j.payload, j.attempts, j.max_attempts, j.locked_by`,
    [lane, workerId, limit, leaseSeconds],
  );
  return r.rows;
}

/**
 * SQL guard that matches only the lease `job` was claimed under. After a lease expires and the
 * job is reaped and re-claimed, `attempts` and usually `locked_by` differ, so a stale worker can
 * no longer renew, complete or fail it. Jobs built without `locked_by` (tests, legacy callers)
 * are updated unconditionally.
 */
function leaseGuard(job: Pick<Job, 'locked_by' | 'attempts'>, first: number): { sql: string; params: unknown[] } {
  if (!job.locked_by) return { sql: '', params: [] };
  return { sql: ` AND status = 'running' AND locked_by = $${first} AND attempts = $${first + 1}`, params: [job.locked_by, job.attempts] };
}

/** Extends a running job's lease. Returns false once the lease is lost (reaped / re-claimed / finished). */
export async function heartbeat(db: Pick<Db, 'query'>, job: Job, leaseSeconds = LEASE_SECONDS): Promise<boolean> {
  if (!job.locked_by) return false;
  const g = leaseGuard(job, 3);
  const r = await db.query(
    `UPDATE jobs SET locked_until = now() + make_interval(secs => $2) WHERE id = $1${g.sql}`,
    [job.id, leaseSeconds, ...g.params],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Marks a job done. Returns false (and changes nothing) if `job`'s lease is no longer current. */
export async function complete(db: Pick<Db, 'query'>, job: number | Job): Promise<boolean> {
  const j = typeof job === 'number' ? { id: job, locked_by: null, attempts: 0 } : job;
  const g = leaseGuard(j, 2);
  const r = await db.query(`UPDATE jobs SET status = 'done', finished_at = now(), locked_until = NULL WHERE id = $1${g.sql}`, [j.id, ...g.params]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Exponential backoff with full jitter, capped at 1h. Dead-letters after max_attempts. Returns
 * 'stale' when this worker no longer holds the lease (the job's current owner decides its fate).
 * The stored error has email addresses redacted.
 */
export async function fail(db: Pick<Db, 'query'>, job: Job, err: unknown, retryAfterMs?: number): Promise<'dead' | 'retry' | 'stale'> {
  const msg = redactEmails(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  const g = leaseGuard(job, 3);
  if (job.attempts >= job.max_attempts) {
    const r = await db.query(`UPDATE jobs SET status = 'dead', last_error = $2, finished_at = now(), locked_until = NULL WHERE id = $1${g.sql}`,
      [job.id, msg.slice(0, 4000), ...g.params]);
    return (r.rowCount ?? 0) > 0 ? 'dead' : 'stale';
  }
  const base = Math.min(3_600_000, 1000 * 2 ** job.attempts);
  const delay = retryAfterMs ?? Math.floor(Math.random() * base);
  const g2 = leaseGuard(job, 4);
  const r = await db.query(
    `UPDATE jobs SET status = 'queued', last_error = $2, run_at = now() + make_interval(secs => $3), locked_until = NULL WHERE id = $1${g2.sql}`,
    [job.id, msg.slice(0, 4000), delay / 1000, ...g2.params],
  );
  return (r.rowCount ?? 0) > 0 ? 'retry' : 'stale';
}

/**
 * Returns expired leases (crashed workers) to the queue. A job whose every attempt ended with a
 * lost lease (it crashes or stalls its worker) is dead-lettered at max_attempts instead of being
 * retried forever, since fail() never runs for it.
 */
export async function reapExpired(db: Db): Promise<number> {
  const r = await db.query(
    `UPDATE jobs SET locked_until = NULL,
       status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
       finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE finished_at END,
       last_error = CASE WHEN attempts >= max_attempts
         THEN 'lease expired on every attempt (worker crashed or stalled while running it)' ELSE last_error END
     WHERE status = 'running' AND locked_until < now()`);
  return r.rowCount ?? 0;
}

export async function queueStats(q: Queryable) {
  const r = await q.query(`
    SELECT lane, status, count(*)::int AS n, EXTRACT(EPOCH FROM now() - min(run_at))::int AS oldest_seconds
    FROM jobs WHERE status IN ('queued','running','dead') GROUP BY lane, status`);
  return r.rows;
}
