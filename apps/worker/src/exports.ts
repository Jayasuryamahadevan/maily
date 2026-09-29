/**
 * Data exports. Portability is a feature: every brand can take all of its data with it, anytime,
 * with no row caps. Files are written to EXPORT_DIR (object storage in production).
 */
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { one } from '@relay/db';
import type { Ctx } from './context.js';

const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Neutralize spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

async function streamQuery(ctx: Ctx, sql: string, params: unknown[], onRow: (r: any) => Promise<void> | void) {
  // Keyset-free cursor via a server-side cursor to bound memory.
  const c = await ctx.db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`DECLARE exp CURSOR FOR ${sql}`, params);
    for (;;) {
      const r = await c.query('FETCH 1000 FROM exp');
      for (const row of r.rows) await onRow(row);
      if (r.rows.length < 1000) break;
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** `brandId` comes from the job row; the export must belong to it. */
export async function runExport(ctx: Ctx, brandId: string, exportId: string) {
  const ex = await one(ctx.db.pool, `SELECT * FROM exports WHERE id = $1 AND brand_id = $2`, [exportId, brandId]);
  if (!ex || ex.status === 'done') return;
  const dir = join(ctx.cfg.exportDir, ex.brand_id);
  await mkdir(dir, { recursive: true });
  const ext = ex.kind === 'profiles' || ex.kind === 'messages' ? 'csv' : 'jsonl';
  const path = join(dir, `${exportId}.${ext}`);
  const out = createWriteStream(path, { encoding: 'utf8' });
  const write = async (s: string) => { if (!out.write(s)) await once(out, 'drain'); };
  let rows = 0;
  try {
    if (ex.kind === 'profiles') {
      const cols = ['id', 'email', 'phone', 'external_id', 'first_name', 'last_name', 'country', 'timezone', 'email_consent', 'consent_source', 'consent_at', 'consent_confirmed_at', 'properties', 'created_at'];
      await write(cols.join(',') + '\n');
      await streamQuery(ctx, `SELECT ${cols.join(',')} FROM profiles WHERE brand_id = $1 AND merged_into IS NULL ORDER BY created_at`, [ex.brand_id],
        async (r) => { await write(cols.map((c) => csvCell(r[c])).join(',') + '\n'); rows++; });
    } else if (ex.kind === 'messages') {
      const cols = ['id', 'profile_id', 'to_email', 'kind', 'campaign_id', 'flow_id', 'flow_node', 'status', 'skip_reason', 'subject', 'created_at', 'sent_at', 'decision'];
      await write(cols.join(',') + '\n');
      await streamQuery(ctx, `SELECT ${cols.join(',')} FROM messages WHERE brand_id = $1 ORDER BY created_at`, [ex.brand_id],
        async (r) => { await write(cols.map((c) => csvCell(r[c])).join(',') + '\n'); rows++; });
    } else if (ex.kind === 'person') {
      const p = ex.params ?? {};
      const prof = await one(ctx.db.pool, `SELECT * FROM profiles WHERE brand_id = $1 AND (email = $2 OR external_id = $3) AND merged_into IS NULL`, [ex.brand_id, p.email ?? null, p.externalId ?? null]);
      if (prof) {
        await write(JSON.stringify({ type: 'profile', data: prof }) + '\n'); rows++;
        await streamQuery(ctx, `SELECT metric, occurred_at, properties, value FROM events WHERE brand_id = $1 AND profile_id = $2 ORDER BY occurred_at`, [ex.brand_id, prof.id],
          async (r) => { await write(JSON.stringify({ type: 'event', data: r }) + '\n'); rows++; });
        await streamQuery(ctx, `SELECT id, subject, status, sent_at, created_at FROM messages WHERE brand_id = $1 AND profile_id = $2`, [ex.brand_id, prof.id],
          async (r) => { await write(JSON.stringify({ type: 'message', data: r }) + '\n'); rows++; });
      }
    } else {
      // events | full: everything as typed JSON lines.
      const tables = ex.kind === 'events' ? ['events'] : ['profiles', 'lists', 'list_members', 'segments', 'templates', 'flows', 'campaigns', 'events', 'messages', 'suppressions', 'orders', 'attributions'];
      for (const t of tables) {
        await streamQuery(ctx, `SELECT * FROM ${t} WHERE brand_id = $1`, [ex.brand_id],
          async (r) => { await write(JSON.stringify({ type: t, data: r }) + '\n'); rows++; });
      }
    }
    out.end();
    await once(out, 'finish');
    await ctx.db.query(`UPDATE exports SET status = 'done', file_path = $2, row_count = $3, completed_at = now() WHERE id = $1 AND brand_id = $4`, [exportId, path, rows, brandId]);
  } catch (e) {
    out.destroy();
    await ctx.db.query(`UPDATE exports SET status = 'error', error = $2 WHERE id = $1 AND brand_id = $3`, [exportId, (e as Error).message, brandId]);
    throw e;
  }
}
