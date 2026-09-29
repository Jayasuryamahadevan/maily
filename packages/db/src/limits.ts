/** Shared, database-backed safety limits.  These helpers are deliberately atomic so they hold
 * across API/worker replicas; do not replace them with process-local counters. */
import type { Db, Queryable } from './client.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/** Consume one fixed-window request slot. `subject` must be a stable, non-secret identifier. */
export async function consumeRateLimit(q: Queryable, subject: string, max: number, windowSeconds: number): Promise<RateLimitResult> {
  const r = await q.query<{ hits: number; started_at: Date; now: Date }>(
    `WITH clock AS (
       SELECT clock_timestamp() AS now,
              to_timestamp(floor(extract(epoch FROM clock_timestamp()) / $2) * $2) AS started_at
     )
     INSERT INTO api_rate_limit_buckets (subject, window_started_at, window_seconds, hits)
     SELECT $1, started_at, $2, 1 FROM clock
     ON CONFLICT (subject, window_started_at, window_seconds)
       DO UPDATE SET hits = api_rate_limit_buckets.hits + 1
     RETURNING hits, window_started_at AS started_at, (SELECT now FROM clock) AS now`,
    [subject, windowSeconds],
  );
  const row = r.rows[0]!;
  const remaining = Math.max(0, max - row.hits);
  const retryAfterSeconds = Math.max(1, Math.ceil((row.started_at.getTime() + windowSeconds * 1000 - row.now.getTime()) / 1000));
  return { allowed: row.hits <= max, remaining, retryAfterSeconds };
}

export interface DailyCapacityLimits {
  day: string;
  brandId: string;
  brandLimit: number;
  platformLimit: number;
}

export type CapacityReservation =
  | { ok: true; limits: DailyCapacityLimits; remainingBrand: number; remainingPlatform: number }
  | { ok: false; limits: DailyCapacityLimits; exhausted: 'brand' | 'platform' };

const platformScope = 'platform';
const brandScope = (brandId: string) => `brand:${brandId}`;

/** Atomically reserve both the brand and platform slots immediately before provider hand-off. */
export async function reserveDailyCapacity(db: Db, limits: DailyCapacityLimits): Promise<CapacityReservation> {
  return db.tx((tx) => reserveDailyCapacityIn(tx, limits));
}

/**
 * The same reservation inside a caller-owned transaction, so it can commit or roll back together
 * with another write (the send pipeline's claim of a message into 'sending'). `tx` MUST be inside
 * a transaction: the capacity rows are locked FOR UPDATE until it ends.
 */
export async function reserveDailyCapacityIn(tx: Queryable, limits: DailyCapacityLimits): Promise<CapacityReservation> {
  const scopes = [platformScope, brandScope(limits.brandId)].sort();
  for (const scope of scopes) {
    await tx.query(`INSERT INTO daily_send_capacity (scope, day) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [scope, limits.day]);
  }
  const rows = await tx.query<{ scope: string; reserved: number }>(
    `SELECT scope, reserved FROM daily_send_capacity WHERE day = $1 AND scope = ANY($2::text[]) ORDER BY scope FOR UPDATE`,
    [limits.day, scopes],
  );
  const used = new Map(rows.rows.map((r) => [r.scope, r.reserved]));
  const platformUsed = used.get(platformScope) ?? 0;
  const brandUsed = used.get(brandScope(limits.brandId)) ?? 0;
  if (platformUsed >= limits.platformLimit) return { ok: false, limits, exhausted: 'platform' };
  if (brandUsed >= limits.brandLimit) return { ok: false, limits, exhausted: 'brand' };
  await tx.query(`UPDATE daily_send_capacity SET reserved = reserved + 1, updated_at = now() WHERE day = $1 AND scope = ANY($2::text[])`, [limits.day, scopes]);
  return {
    ok: true,
    limits,
    remainingBrand: limits.brandLimit - brandUsed - 1,
    remainingPlatform: limits.platformLimit - platformUsed - 1,
  };
}

/** Release only a definitely-unaccepted hand-off (provider rejects before accepting the message). */
export async function releaseDailyCapacity(db: Db, limits: DailyCapacityLimits): Promise<void> {
  await db.tx(async (tx) => {
    const scopes = [platformScope, brandScope(limits.brandId)];
    await tx.query(
      `UPDATE daily_send_capacity SET reserved = GREATEST(0, reserved - 1), updated_at = now()
       WHERE day = $1 AND scope = ANY($2::text[])`,
      [limits.day, scopes],
    );
  });
}

export async function capacityRemaining(q: Queryable, limits: DailyCapacityLimits): Promise<number> {
  const r = await q.query<{ scope: string; reserved: number }>(
    `SELECT scope, reserved FROM daily_send_capacity WHERE day = $1 AND scope = ANY($2::text[])`,
    [limits.day, [platformScope, brandScope(limits.brandId)]],
  );
  const used = new Map(r.rows.map((row) => [row.scope, row.reserved]));
  return Math.min(
    limits.platformLimit - (used.get(platformScope) ?? 0),
    limits.brandLimit - (used.get(brandScope(limits.brandId)) ?? 0),
  );
}

export async function pruneLimitState(q: Queryable): Promise<void> {
  await q.query(`DELETE FROM api_rate_limit_buckets WHERE window_started_at < now() - interval '2 days'`);
  await q.query(`DELETE FROM daily_send_capacity WHERE day < current_date - 14`);
}
