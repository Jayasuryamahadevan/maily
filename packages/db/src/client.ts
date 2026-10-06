/**
 * Database access with tenant scoping.
 *
 * - `appDb.brand(brandIds, fn)`: runs fn in a transaction as the RLS-enforced app role with
 *   `relay.brand_ids` set, so even a buggy query cannot read another tenant's rows.
 * - `workerDb.tx(fn)`: worker role (BYPASSRLS) for cross-brand claiming; worker code must still
 *   filter by brand_id explicitly.
 *
 * Every pool is bounded in time as well as size: a statement timeout (per-transaction override
 * via `tx(fn, { statementTimeoutMs })` for deliberate bulk work), an idle-in-transaction timeout
 * so a leaked transaction cannot hold locks forever, and a pool-checkout timeout so connection
 * exhaustion surfaces as an error instead of a request that hangs indefinitely.
 */
import pg from 'pg';

// Return bigint/numeric as JS numbers where safe; timestamps stay Date.
pg.types.setTypeParser(20, (v) => Number(v)); // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric

export type Queryable = Pick<pg.PoolClient, 'query'>;
export type Tx = pg.PoolClient;

export interface DbOptions {
  /** Maximum pooled connections. Default 10. */
  max?: number;
  /** Server-side `statement_timeout` for every statement. Default 30 s; 0 disables. */
  statementTimeoutMs?: number;
  /** Server-side `idle_in_transaction_session_timeout`. Default 5 min; 0 disables. */
  idleInTransactionTimeoutMs?: number;
  /** How long to wait for a free pooled connection before failing. Default 10 s. */
  connectionTimeoutMs?: number;
  /** Idle pooled connections are closed after this long. Default 30 s. */
  idleTimeoutMs?: number;
  /** Shown in `pg_stat_activity.application_name`. Default `relay`. */
  applicationName?: string;
  /**
   * Called when an idle pooled connection errors (e.g. the server restarted). Without a
   * listener node-postgres would emit an unhandled 'error' event and crash the process.
   */
  onError?: (err: Error) => void;
}

export interface TxOptions {
  /** `SET LOCAL statement_timeout` for this transaction only (bulk work that needs longer). */
  statementTimeoutMs?: number;
}

const DEFAULTS = { max: 10, statementTimeoutMs: 30_000, idleInTransactionTimeoutMs: 300_000, connectionTimeoutMs: 10_000, idleTimeoutMs: 30_000 };

const nonNegativeInt = (name: string, v: number) => {
  if (!Number.isInteger(v) || v < 0) throw new Error(`Db option ${name} must be a non-negative integer`);
  return v;
};

export class Db {
  readonly pool: pg.Pool;
  constructor(connectionString: string, maxOrOptions: number | DbOptions = {}) {
    const o = typeof maxOrOptions === 'number' ? { max: maxOrOptions } : maxOrOptions;
    const max = o.max ?? DEFAULTS.max;
    if (!Number.isInteger(max) || max < 1) throw new Error('Db option max must be a positive integer');
    const statementTimeout = nonNegativeInt('statementTimeoutMs', o.statementTimeoutMs ?? DEFAULTS.statementTimeoutMs);
    const idleInTx = nonNegativeInt('idleInTransactionTimeoutMs', o.idleInTransactionTimeoutMs ?? DEFAULTS.idleInTransactionTimeoutMs);
    this.pool = new pg.Pool({
      connectionString,
      max,
      idleTimeoutMillis: o.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
      connectionTimeoutMillis: o.connectionTimeoutMs ?? DEFAULTS.connectionTimeoutMs,
      // Startup parameters: applied by the server to every session from this pool.
      ...(statementTimeout ? { statement_timeout: statementTimeout } : {}),
      ...(idleInTx ? { idle_in_transaction_session_timeout: idleInTx } : {}),
      application_name: (o.applicationName ?? 'relay').slice(0, 63),
      keepAlive: true,
    } as pg.PoolConfig);
    const onError = o.onError ?? ((err: Error) => {
      // Never print the connection string or query parameters; the message is enough to alert on.
      process.stderr.write(`${JSON.stringify({ level: 50, time: Date.now(), msg: 'idle database connection error', err: { type: err.name, message: err.message } })}\n`);
    });
    this.pool.on('error', onError);
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      if (opts.statementTimeoutMs !== undefined) {
        await c.query(`SELECT set_config('statement_timeout', $1, true)`, [String(nonNegativeInt('statementTimeoutMs', opts.statementTimeoutMs))]);
      }
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Transaction scoped to a set of brands via RLS. */
  brand<T>(brandIds: string | string[], fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    const ids = Array.isArray(brandIds) ? brandIds : [brandIds];
    return this.tx(async (tx) => {
      await tx.query(`SELECT set_config('relay.brand_ids', $1, true)`, [`{${ids.join(',')}}`]);
      return fn(tx);
    }, opts);
  }

  query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]) {
    return this.pool.query<R>(text, params);
  }

  /** Pool occupancy, for readiness and metrics. */
  stats(): { total: number; idle: number; waiting: number; max: number } {
    return { total: this.pool.totalCount, idle: this.pool.idleCount, waiting: this.pool.waitingCount, max: this.pool.options.max ?? 10 };
  }

  end() { return this.pool.end(); }
}

export async function one<R extends pg.QueryResultRow = any>(q: Queryable, text: string, params?: unknown[]): Promise<R | null> {
  const r = await q.query<R>(text, params);
  return r.rows[0] ?? null;
}

export async function many<R extends pg.QueryResultRow = any>(q: Queryable, text: string, params?: unknown[]): Promise<R[]> {
  return (await q.query<R>(text, params)).rows;
}
