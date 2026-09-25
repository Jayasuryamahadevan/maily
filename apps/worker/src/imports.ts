/**
 * Bounded, auditable profile CSV imports. A source file is accepted only through the API's
 * two-step upload flow, parsed off-request, and discarded once the import completes. Importing
 * does not grant marketing consent unless the creator made an explicit, audited attestation.
 */
import { audit, one, upsertProfile } from '@relay/db';
import { invalid } from '@relay/core';
import type { Ctx } from './context.js';

const MAX_ROWS = 100_000;
const MAX_COLUMNS = 64;
const MAX_CELL = 10_000;
const ERROR_LIMIT = 100;
const BASE_COLUMNS = new Set(['email', 'external_id', 'phone', 'first_name', 'last_name', 'timezone', 'country']);

type CsvRow = { line: number; cells: string[] };
type ImportOptions = { consent?: { state: 'never_subscribed' | 'subscribed'; source?: string; attested?: boolean } };

class CsvValidationError extends Error {}

/** RFC 4180-style parser with escaped quotes and quoted newlines. It enforces bounds while parsing. */
function parseCsv(source: string): CsvRow[] {
  if (source.includes('\0') || source.includes('\uFFFD')) throw new CsvValidationError('CSV must be valid UTF-8 text without NUL bytes');
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const pushCell = () => {
    if (cell.length > MAX_CELL) throw new CsvValidationError(`Cell on line ${rowLine} exceeds ${MAX_CELL} characters`);
    cells.push(cell);
    if (cells.length > MAX_COLUMNS) throw new CsvValidationError(`Line ${rowLine} has more than ${MAX_COLUMNS} columns`);
    cell = '';
  };
  const pushRow = () => {
    pushCell();
    // Ignore a final completely empty line, but preserve meaningful empty cells within rows.
    if (cells.length !== 1 || cells[0] !== '' || rows.length > 0) rows.push({ line: rowLine, cells });
    if (rows.length > MAX_ROWS + 1) throw new CsvValidationError(`CSV has more than ${MAX_ROWS} data rows`);
    cells = [];
    rowLine = line + 1;
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else {
        cell += ch;
        if (ch === '\n') line++;
      }
      continue;
    }
    if (ch === '"') {
      if (cell !== '') throw new CsvValidationError(`Unexpected quote on line ${line}`);
      quoted = true;
    } else if (ch === ',') {
      pushCell();
    } else if (ch === '\n') {
      pushRow();
      line++;
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (quoted) throw new CsvValidationError('CSV has an unterminated quoted field');
  if (cell !== '' || cells.length > 0) pushRow();
  if (rows.length < 2) throw new CsvValidationError('CSV needs a header row and at least one data row');
  return rows;
}

function headers(row: CsvRow): string[] {
  const hs = row.cells.map((raw) => raw.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[ -]+/g, '_'));
  if (new Set(hs).size !== hs.length || hs.some((h) => !h)) throw new CsvValidationError('CSV headers must be non-empty and unique');
  for (const h of hs) {
    if (BASE_COLUMNS.has(h)) continue;
    if (/^property\.[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(h)) continue;
    throw new CsvValidationError(`Unsupported CSV column "${h}". Use profile fields or property.<name>.`);
  }
  if (!hs.includes('email') && !hs.includes('external_id')) throw new CsvValidationError('CSV needs an email or external_id column');
  return hs;
}

const value = (row: CsvRow, index: Map<string, number>, name: string) => {
  const at = index.get(name);
  return at === undefined ? null : (row.cells[at] ?? '').trim() || null;
};

function toInput(row: CsvRow, index: Map<string, number>, opts: ImportOptions) {
  const properties: Record<string, string> = {};
  for (const [name, at] of index) {
    if (!name.startsWith('property.')) continue;
    const v = (row.cells[at] ?? '').trim();
    if (v) properties[name.slice('property.'.length)] = v;
  }
  const email = value(row, index, 'email');
  const externalId = value(row, index, 'external_id');
  if (!email && !externalId) throw invalid('email or external_id is required');
  const consent = opts.consent?.state === 'subscribed'
    ? { state: 'subscribed' as const, source: opts.consent.source!, confirmed: false }
    : undefined;
  return {
    email, externalId, phone: value(row, index, 'phone'), firstName: value(row, index, 'first_name'),
    lastName: value(row, index, 'last_name'), timezone: value(row, index, 'timezone'), country: value(row, index, 'country'),
    properties, consent,
  };
}

export async function processProfileImport(ctx: Ctx, importId: string) {
  let imp: any;
  await ctx.db.tx(async (tx) => {
    imp = await one(tx, `SELECT * FROM profile_imports WHERE id = $1 FOR UPDATE`, [importId]);
    if (!imp || ['completed', 'cancelled', 'failed'].includes(imp.status)) return;
    if (!imp.source_csv || imp.expires_at < new Date()) {
      await tx.query(`UPDATE profile_imports SET status = 'failed', error = 'Upload expired before processing', source_csv = NULL, source_bytes = 0, completed_at = now() WHERE id = $1`, [importId]);
      return;
    }
    await tx.query(`UPDATE profile_imports SET status = 'running', started_at = COALESCE(started_at, now()), error = NULL WHERE id = $1`, [importId]);
  });
  if (!imp || ['completed', 'cancelled', 'failed'].includes(imp.status) || !imp.source_csv) return;

  let rows: CsvRow[];
  let header: string[];
  try {
    rows = parseCsv(imp.source_csv);
    header = headers(rows[0]!);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid CSV';
    await ctx.db.query(`UPDATE profile_imports SET status = 'failed', error = $2, source_csv = NULL, source_bytes = 0, completed_at = now() WHERE id = $1`, [importId, message]);
    return;
  }
  const index = new Map(header.map((name, i) => [name, i]));
  const options = (imp.options ?? {}) as ImportOptions;
  const errors: { line: number; message: string }[] = [];
  let created = 0, updated = 0, skipped = 0, processed = 0;

  try {
    for (let offset = 1; offset < rows.length; offset += 200) {
      const batch = rows.slice(offset, offset + 200);
      await ctx.db.tx(async (tx) => {
        for (const row of batch) {
          processed++;
          try {
            if (row.cells.length !== header.length) throw invalid(`Expected ${header.length} columns, found ${row.cells.length}`);
            // A bad row must not abort the entire batch transaction. Savepoints also make an
            // unexpected per-row constraint error reportable rather than leaving the connection
            // in PostgreSQL's aborted-transaction state.
            await tx.query('SAVEPOINT profile_import_row');
            const result = await upsertProfile(tx, imp.brand_id, toInput(row, index, options));
            if (result.created) created++; else updated++;
            if (imp.list_id) {
              await tx.query(`INSERT INTO list_members (brand_id, list_id, profile_id, source) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
                [imp.brand_id, imp.list_id, result.profile.id, `csv_import:${importId}`]);
            }
            await tx.query('RELEASE SAVEPOINT profile_import_row');
          } catch (err) {
            await tx.query('ROLLBACK TO SAVEPOINT profile_import_row').catch(() => undefined);
            skipped++;
            if (errors.length < ERROR_LIMIT) errors.push({ line: row.line, message: err instanceof Error ? err.message.slice(0, 300) : 'Invalid row' });
          }
        }
        await tx.query(
          `UPDATE profile_imports SET total_rows = $2, processed_rows = $3, created_rows = $4, updated_rows = $5, skipped_rows = $6, error_summary = $7::jsonb WHERE id = $1`,
          [importId, rows.length - 1, processed, created, updated, skipped, JSON.stringify(errors)],
        );
      });
    }
    const brand = await one(ctx.db.pool, `SELECT org_id FROM brands WHERE id = $1`, [imp.brand_id]);
    await ctx.db.tx(async (tx) => {
      await tx.query(
        `UPDATE profile_imports SET status = 'completed', total_rows = $2, processed_rows = $3, created_rows = $4, updated_rows = $5,
         skipped_rows = $6, error_summary = $7::jsonb, source_csv = NULL, source_bytes = 0, completed_at = now() WHERE id = $1`,
        [importId, rows.length - 1, processed, created, updated, skipped, JSON.stringify(errors)],
      );
      await audit(tx, { orgId: brand?.org_id, brandId: imp.brand_id, actor: imp.created_by, action: 'profile_import.completed', target: `profile_import:${importId}`,
        detail: { totalRows: rows.length - 1, created, updated, skipped } });
    });
  } catch (err) {
    // Retain the source only for a retriable worker fault. A malformed file took the
    // non-retryable path above and was discarded immediately.
    await ctx.db.query(`UPDATE profile_imports SET status = 'queued', error = $2 WHERE id = $1`, [importId, (err as Error).message.slice(0, 1000)]);
    throw err;
  }
}

/**
 * A worker fault is retried by the queue. Once that retry budget is exhausted, deliberately
 * discard the original CSV as well: keeping an unprocessed contact file indefinitely is both a
 * privacy problem and makes a later manual retry ambiguous. Operators can create a fresh import
 * after fixing the underlying incident.
 */
export async function failProfileImport(ctx: Ctx, importId: string) {
  await ctx.db.tx(async (tx) => {
    const imp = await one(tx,
      `UPDATE profile_imports
       SET status = 'failed', error = 'Import processing exhausted its retry budget',
           source_csv = NULL, source_bytes = 0, completed_at = now()
       WHERE id = $1 AND status IN ('queued', 'running')
       RETURNING brand_id, created_by`,
      [importId],
    );
    if (!imp) return;
    const brand = await one(tx, `SELECT org_id FROM brands WHERE id = $1`, [imp.brand_id]);
    await audit(tx, {
      orgId: brand?.org_id,
      brandId: imp.brand_id,
      actor: imp.created_by,
      action: 'profile_import.failed',
      target: `profile_import:${importId}`,
      detail: { reason: 'retry_budget_exhausted' },
    });
  });
}
