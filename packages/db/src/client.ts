/**
 * Database access with tenant scoping.
 *
 * - `appDb.brand(brandIds, fn)`: runs fn in a transaction as the RLS-enforced app role with
 *   `relay.brand_ids` set, so even a buggy query cannot read another tenant's rows.
 * - `workerDb.tx(fn)`: worker role (BYPASSRLS) for cross-brand claiming; worker code must still
 *   filter by brand_id explicitly.
 */
import pg from 'pg';

// Return bigint/numeric as JS numbers where safe; timestamps stay Date.
pg.types.setTypeParser(20, (v) => Number(v)); // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric

export type Queryable = Pick<pg.PoolClient, 'query'>;
export type Tx = pg.PoolClient;

export class Db {
  readonly pool: pg.Pool;
  constructor(connectionString: string, max = 10) {
    this.pool = new pg.Pool({ connectionString, max, idleTimeoutMillis: 30_000, statement_timeout: 30_000 } as pg.PoolConfig);
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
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
  brand<T>(brandIds: string | string[], fn: (tx: Tx) => Promise<T>): Promise<T> {
    const ids = Array.isArray(brandIds) ? brandIds : [brandIds];
    return this.tx(async (tx) => {
      await tx.query(`SELECT set_config('relay.brand_ids', $1, true)`, [`{${ids.join(',')}}`]);
      return fn(tx);
    });
  }

  query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]) {
    return this.pool.query<R>(text, params);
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
