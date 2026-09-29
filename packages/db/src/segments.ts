/**
 * Segment membership computation.
 *  - Full evaluation: recompute a segment and apply the diff (entered / exited).
 *  - Incremental evaluation: re-check only dirty profiles against all segments of a brand.
 * Entries are enqueued as `segment.entered` jobs (flow triggers) in the same transaction.
 */
import { validateSegment, isTimeRelative, dependencies, type SegmentGroup } from '@relay/core';
import { many, one, type Queryable } from './client.js';
import { compileSegment } from './segment-sql.js';
import { enqueue } from './queue.js';

export interface SegmentRow { id: string; brand_id: string; name: string; definition: SegmentGroup; time_relative: boolean }

export async function previewSegment(q: Queryable, brandId: string, definition: unknown, sampleSize = 10) {
  const def = validateSegment(definition);
  const c = compileSegment(def, 2);
  const t0 = Date.now();
  const count = await one(q, `SELECT count(*)::int AS n FROM profiles p WHERE p.brand_id = $1 AND p.merged_into IS NULL AND ${c.sql}`, [brandId, ...c.params]);
  const sample = await many(q, `SELECT p.* FROM profiles p WHERE p.brand_id = $1 AND p.merged_into IS NULL AND ${c.sql} ORDER BY p.updated_at DESC LIMIT ${sampleSize}`, [brandId, ...c.params]);
  return { count: count!.n as number, sample, ms: Date.now() - t0 };
}

/** Throws if `definition` would create a dependency cycle through other segments. */
export async function assertNoSegmentCycle(q: Queryable, brandId: string, selfId: string | null, definition: SegmentGroup) {
  const seen = new Set<string>();
  const stack = [...dependencies(definition)];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === selfId) throw Object.assign(new Error('Segment references itself (directly or indirectly)'), { status: 422 });
    if (seen.has(id)) continue;
    seen.add(id);
    const s = await one(q, `SELECT definition FROM segments WHERE brand_id = $1 AND id = $2`, [brandId, id]);
    if (s) stack.push(...dependencies(s.definition));
  }
}

export async function evaluateSegmentFull(q: Queryable, seg: SegmentRow) {
  const t0 = Date.now();
  const c = compileSegment(seg.definition, 3);
  // Compute the new member set once, then diff against the stored set.
  await q.query(`CREATE TEMP TABLE IF NOT EXISTS _seg_now (profile_id uuid PRIMARY KEY) ON COMMIT DROP`);
  await q.query(`TRUNCATE _seg_now`);
  await q.query(`INSERT INTO _seg_now SELECT p.id FROM profiles p WHERE p.brand_id = $1 AND p.merged_into IS NULL AND $2::uuid IS NOT NULL AND ${c.sql}`,
    [seg.brand_id, seg.id, ...c.params]);
  const entered = await many(q,
    `INSERT INTO segment_members (brand_id, segment_id, profile_id)
     SELECT $1, $2, n.profile_id FROM _seg_now n
     ON CONFLICT DO NOTHING RETURNING profile_id`, [seg.brand_id, seg.id]);
  const exited = await q.query(
    `DELETE FROM segment_members m WHERE m.segment_id = $1 AND NOT EXISTS (SELECT 1 FROM _seg_now n WHERE n.profile_id = m.profile_id)`, [seg.id]);
  const count = await one(q, `SELECT count(*)::int AS n FROM _seg_now`);
  const ms = Date.now() - t0;
  await q.query(`UPDATE segments SET member_count = $2, last_full_eval_at = now(), last_eval_ms = $3, eval_status = 'ready', eval_error = NULL WHERE id = $1`,
    [seg.id, count!.n, ms]);
  await enqueueEntries(q, seg, entered.map((r) => r.profile_id));
  // Segments defined in terms of this one are now stale: cascade a full evaluation to them (after
  // this transaction commits they read the new membership; the dedupe key merges with queued work).
  let dependents = 0;
  if (entered.length || exited.rowCount) {
    const deps = await many(q,
      `SELECT id FROM segments WHERE brand_id = $1 AND id <> $2
         AND jsonb_path_exists(definition, '$.** ? (@.type == "segment" && @.id == $id)', jsonb_build_object('id', $2::text))`,
      [seg.brand_id, seg.id]);
    for (const d of deps) {
      await enqueue(q, 'segment.evaluate', { segmentId: d.id }, { brandId: seg.brand_id, lane: 'bulk', dedupeKey: d.id, runAt: new Date(Date.now() + 1_000) });
    }
    dependents = deps.length;
  }
  return { members: count!.n as number, entered: entered.length, exited: exited.rowCount ?? 0, ms, dependents };
}

/**
 * Orders segments so that every segment comes after the segments it references (Kahn's algorithm,
 * ties broken by the input order). Cycles are rejected on save; any that exist anyway (legacy rows)
 * are appended in input order rather than dropped.
 */
export function orderByDependencies<T extends { id: string; definition: SegmentGroup }>(segs: T[]): T[] {
  const byId = new Map(segs.map((s) => [s.id, s]));
  const deps = new Map(segs.map((s) => {
    let d: string[] = [];
    try { d = [...dependencies(s.definition)].filter((id) => id !== s.id && byId.has(id)); } catch { /* malformed: no deps */ }
    return [s.id, new Set(d)];
  }));
  const out: T[] = [];
  const done = new Set<string>();
  let progress = true;
  while (progress && out.length < segs.length) {
    progress = false;
    for (const s of segs) {
      if (done.has(s.id) || [...deps.get(s.id)!].some((d) => !done.has(d))) continue;
      out.push(s); done.add(s.id); progress = true;
    }
  }
  for (const s of segs) if (!done.has(s.id)) out.push(s);
  return out;
}

/**
 * Re-evaluates the given profiles against every segment of the brand, dependencies first so a
 * segment that references another sees that segment's updated membership in the same pass.
 * One broken segment (e.g. a legacy definition the compiler rejects) is isolated with a savepoint
 * and marked eval_status = 'error'; the brand's other segments still evaluate. Must run inside a
 * transaction (the worker's dirty-profile pass does).
 */
export async function evaluateSegmentsForProfiles(q: Queryable, brandId: string, profileIds: string[]) {
  if (profileIds.length === 0) return { entered: 0, exited: 0, failed: [] as string[] };
  const segs = orderByDependencies(await many<SegmentRow>(q,
    `SELECT id, brand_id, name, definition, time_relative FROM segments WHERE brand_id = $1 ORDER BY created_at, id`, [brandId]));
  let entered = 0, exited = 0;
  const failed: string[] = [];
  for (const seg of segs) {
    await q.query('SAVEPOINT relay_segment_eval');
    try {
      const c = compileSegment(seg.definition, 4);
      const now = await many(q,
        `SELECT p.id FROM profiles p WHERE p.brand_id = $1 AND p.id = ANY($2::uuid[]) AND p.merged_into IS NULL AND $3::uuid IS NOT NULL AND ${c.sql}`,
        [brandId, profileIds, seg.id, ...c.params]);
      const nowIds = now.map((r) => r.id as string);
      const ins = await many(q,
        `INSERT INTO segment_members (brand_id, segment_id, profile_id) SELECT $1, $2, unnest($3::uuid[]) ON CONFLICT DO NOTHING RETURNING profile_id`,
        [brandId, seg.id, nowIds]);
      const del = await q.query(
        `DELETE FROM segment_members WHERE segment_id = $1 AND profile_id = ANY($2::uuid[]) AND NOT (profile_id = ANY($3::uuid[]))`,
        [seg.id, profileIds, nowIds]);
      if (ins.length || del.rowCount) {
        await q.query(`UPDATE segments SET member_count = GREATEST(0, member_count + $2 - $3) WHERE id = $1`, [seg.id, ins.length, del.rowCount ?? 0]);
      }
      await enqueueEntries(q, seg, ins.map((r) => r.profile_id));
      await q.query('RELEASE SAVEPOINT relay_segment_eval');
      entered += ins.length; exited += del.rowCount ?? 0;
    } catch (e) {
      await q.query('ROLLBACK TO SAVEPOINT relay_segment_eval');
      await q.query('RELEASE SAVEPOINT relay_segment_eval');
      // The message comes from the compiler/Postgres about the definition, never profile data.
      await q.query(`UPDATE segments SET eval_status = 'error', eval_error = $2 WHERE id = $1`,
        [seg.id, `Incremental evaluation failed: ${String((e as Error).message).slice(0, 300)}`]);
      failed.push(seg.id);
    }
  }
  return { entered, exited, failed };
}

async function enqueueEntries(q: Queryable, seg: SegmentRow, profileIds: string[]) {
  // Only bother if a live flow is triggered by this segment.
  if (profileIds.length === 0) return;
  const f = await one(q, `SELECT 1 FROM flows WHERE brand_id = $1 AND status = 'live' AND trigger_type = 'segment_entered' AND trigger_key = $2 LIMIT 1`,
    [seg.brand_id, seg.id]);
  if (!f) return;
  for (let i = 0; i < profileIds.length; i += 500) {
    await enqueue(q, 'segment.entered', { segmentId: seg.id, profileIds: profileIds.slice(i, i + 500) }, { brandId: seg.brand_id });
  }
}

export const segmentIsTimeRelative = (def: SegmentGroup) => isTimeRelative(def);
