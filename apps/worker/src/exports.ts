/**
 * Data exports. Portability is a feature: every brand can take all of its data with it, anytime,
 * with no row caps. Files are written to EXPORT_DIR (object storage in production).
 *
 * Export files hold personal data, so they are short-lived: each expires EXPORT_RETENTION_DAYS after
 * it is produced (and at once when an erasure may have touched it), after which the retention sweep
 * deletes the file. A failed run removes its partial file.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { once } from 'node:events';
import { one, many } from '@relay/db';
import type { Ctx } from './context.js';

/** Days a finished export file stays downloadable. */
export const EXPORT_RETENTION_DAYS = 7;

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** One CSV cell. Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and quotes as needed. */
export const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const safe = FORMULA_PREFIX.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The only file an export row may name: EXPORT_DIR/<brandId>/<exportId>.<csv|jsonl>. */
function exportPath(ctx: Ctx, row: { id: string; brand_id: string; file_path: string | null }): string | null {
  if (!row.file_path) return null;
  const name = basename(String(row.file_path));
  const m = /^([0-9a-f-]{36})\.(csv|jsonl)$/i.exec(name);
  if (!m || m[1]!.toLowerCase() !== String(row.id).toLowerCase()) return null;
  return join(ctx.cfg.exportDir, String(row.brand_id), name);
}

async function removeFile(path: string | null) {
  if (!path) return;
  await unlink(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
}

/**
 * Deletes the files of exports that have expired (by age, or invalidated by an erasure) and clears
 * their path. Idempotent and batched; `brandId` limits it to one brand.
 */
export async function deleteExpiredExportFiles(ctx: Ctx, brandId?: string, limit = 500): Promise<number> {
  const rows = await many(ctx.db.pool,
    `SELECT id, brand_id, file_path FROM exports
     WHERE file_path IS NOT NULL AND (expired_at IS NOT NULL OR expires_at < now()) AND ($1::uuid IS NULL OR brand_id = $1)
     ORDER BY COALESCE(expired_at, expires_at) LIMIT $2`, [brandId ?? null, limit]);
  for (const r of rows) {
    await removeFile(exportPath(ctx, r));
    await ctx.db.query(
      `UPDATE exports SET file_path = NULL, expired_at = COALESCE(expired_at, now()), expired_reason = COALESCE(expired_reason, 'retention')
       WHERE id = $1 AND brand_id = $2`, [r.id, r.brand_id]);
  }
  return rows.length;
}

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
  // An erasure that commits while this export is being written may be missed by its snapshot.
  const started: Date = (await one(ctx.db.pool, `SELECT now() AS t`))!.t;
  const jsonl = (type: string) => async (r: any) => { await write(JSON.stringify({ type, data: r }) + '\n'); rows++; };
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
      // A data-subject access request: everything Relay holds about one person in this brand.
      const p = ex.params ?? {};
      const prof = await one(ctx.db.pool, `SELECT * FROM profiles WHERE brand_id = $1 AND (email = $2 OR external_id = $3) AND merged_into IS NULL`, [ex.brand_id, p.email ?? null, p.externalId ?? null]);
      if (prof) {
        const b = ex.brand_id;
        await jsonl('profile')(prof);
        const sup = await one(ctx.db.pool, `SELECT reason, source, created_at FROM suppressions WHERE brand_id = $1 AND email = $2`, [b, prof.email]);
        if (sup) await jsonl('suppression')(sup);
        await streamQuery(ctx, `SELECT l.id AS list_id, l.name AS list_name, m.added_at, m.source FROM list_members m JOIN lists l ON l.id = m.list_id AND l.brand_id = m.brand_id
                                WHERE m.brand_id = $1 AND m.profile_id = $2`, [b, prof.id], jsonl('list_membership'));
        await streamQuery(ctx, `SELECT t.id AS topic_id, t.name AS topic, p.state, p.source, p.updated_at FROM profile_topic_preferences p JOIN subscription_topics t ON t.id = p.topic_id
                                WHERE p.brand_id = $1 AND p.profile_id = $2`, [b, prof.id], jsonl('topic_preference'));
        await streamQuery(ctx, `SELECT topic_id, state, source, message_id, at FROM profile_topic_preference_events WHERE brand_id = $1 AND profile_id = $2 ORDER BY at`,
          [b, prof.id], jsonl('topic_preference_change'));
        await streamQuery(ctx, `SELECT form_id, email, status, reject_reason, ip, user_agent, created_at, confirmed_at FROM form_submissions
                                WHERE brand_id = $1 AND (profile_id = $2 OR email = $3) ORDER BY created_at`, [b, prof.id, prof.email], jsonl('form_submission'));
        await streamQuery(ctx, `SELECT metric, occurred_at, properties, value, source FROM events WHERE brand_id = $1 AND profile_id = $2 ORDER BY occurred_at`,
          [b, prof.id], jsonl('event'));
        await streamQuery(ctx, `SELECT id, kind, to_email, subject, status, skip_reason, campaign_id, flow_id, created_at, sent_at FROM messages
                                WHERE brand_id = $1 AND profile_id = $2 ORDER BY created_at`, [b, prof.id], jsonl('message'));
        await streamQuery(ctx, `SELECT e.message_id, e.type, e.machine, e.at FROM message_events e JOIN messages m ON m.id = e.message_id AND m.brand_id = e.brand_id
                                WHERE e.brand_id = $1 AND m.profile_id = $2 ORDER BY e.at`, [b, prof.id], jsonl('message_event'));
        await streamQuery(ctx, `SELECT external_id, placed_at, currency, total, refunded, status, line_items FROM orders WHERE brand_id = $1 AND profile_id = $2 ORDER BY placed_at`,
          [b, prof.id], jsonl('order'));
      }
    } else {
      // events | full: everything as typed JSON lines.
      const tables = ex.kind === 'events' ? ['events'] : ['profiles', 'lists', 'list_members', 'segments', 'templates', 'flows', 'campaigns', 'events', 'messages', 'suppressions', 'orders', 'attributions'];
      for (const t of tables) await streamQuery(ctx, `SELECT * FROM ${t} WHERE brand_id = $1`, [ex.brand_id], jsonl(t));
    }
    out.end();
    await once(out, 'finish');
    // A brand-wide export that overlapped an erasure is born expired (its file is swept), so it can
    // never hand out the erased person's data.
    const completed = await ctx.db.query(
      `UPDATE exports SET status = 'done', file_path = $2, row_count = $3, completed_at = now(),
         expires_at = now() + make_interval(days => $5),
         expired_at = COALESCE(expired_at, CASE WHEN $6 AND EXISTS (SELECT 1 FROM erased_addresses ea WHERE ea.brand_id = $4 AND ea.created_at >= $7) THEN now() END),
         expired_reason = COALESCE(expired_reason, CASE WHEN $6 AND EXISTS (SELECT 1 FROM erased_addresses ea WHERE ea.brand_id = $4 AND ea.created_at >= $7) THEN 'erasure' END)
       WHERE id = $1 AND brand_id = $4 RETURNING expired_at`, [exportId, path, rows, brandId, EXPORT_RETENTION_DAYS, ex.kind !== 'person', started]);
    // Erasure may have marked this export while its output was still being written, before there
    // was a file_path for the erasure transaction to remove.
    if (completed.rows[0]?.expired_at) await deleteExpiredExportFiles(ctx, brandId);
  } catch (e) {
    out.destroy();
    // Never leave a partial file of personal data behind.
    await removeFile(path).catch(() => {});
    await ctx.db.query(`UPDATE exports SET status = 'error', error = $2 WHERE id = $1 AND brand_id = $3`, [exportId, (e as Error).message, brandId]);
    throw e;
  }
}
