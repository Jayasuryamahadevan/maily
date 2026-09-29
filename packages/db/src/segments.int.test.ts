/**
 * Segment membership maintenance: per-segment failure isolation, dependency ordering of the
 * incremental pass, and cascading full evaluation to dependent segments.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SegmentGroup } from '@relay/core';
import { Db } from './client.js';
import { evaluateSegmentFull, evaluateSegmentsForProfiles, orderByDependencies } from './segments.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const worker = new Db(`postgres://relay_worker:relay_worker@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();

async function segment(name: string, definition: unknown, createdAt: string) {
  const r = await owner.query(`INSERT INTO segments (brand_id, name, definition, created_at) VALUES ($1,$2,$3,$4) RETURNING id`,
    [brandId, name, JSON.stringify(definition), createdAt]);
  return r.rows[0].id as string;
}
async function members(segmentId: string) {
  const r = await owner.query(`SELECT p.email FROM segment_members m JOIN profiles p ON p.id = m.profile_id WHERE m.segment_id = $1 ORDER BY 1`, [segmentId]);
  return r.rows.map((x) => x.email);
}

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'segments int')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'segments int',$3)`, [brandId, orgId, `segs-${brandId.slice(0, 8)}`]);
});

afterAll(async () => {
  await owner.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
  await owner.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  await Promise.all([owner.end(), worker.end()]);
});

describe('orderByDependencies', () => {
  const s = (id: string, deps: string[]) => ({ id, definition: { all: deps.length ? deps.map((d) => ({ type: 'segment', id: d, in: true })) : [{ type: 'profile', field: 'email', op: 'exists' }] } as SegmentGroup });
  it('puts referenced segments first', () => {
    expect(orderByDependencies([s('c', ['b']), s('a', []), s('b', ['a']), s('d', [])]).map((x) => x.id)).toEqual(['a', 'b', 'd', 'c']);
  });
  it('keeps cyclic or self-referencing legacy rows instead of dropping them', () => {
    expect(orderByDependencies([s('x', ['y']), s('y', ['x']), s('z', ['z'])]).map((x) => x.id)).toEqual(['z', 'x', 'y']);
  });
});

describe('segment evaluation', () => {
  it('evaluates dependencies first, isolates a broken segment, and cascades full evaluation to dependents', async () => {
    const p = await owner.query(`INSERT INTO profiles (brand_id, email, country) VALUES ($1,'a@example.test','US'), ($1,'b@example.test','CA') RETURNING id`, [brandId]);
    const ids = p.rows.map((r) => r.id as string);
    // Created BEFORE the segment it references: created_at order would evaluate it against stale membership.
    const baseId = randomUUID();
    const dependent = await segment('US and base', { all: [{ type: 'segment', id: baseId, in: true }] }, '2026-01-01T00:00:00Z');
    // A legacy row whose definition the compiler rejects: must not abort the others.
    const broken = await segment('broken', { all: [{ type: 'profile', field: 'no_such_column', op: 'exists' }] }, '2026-01-02T00:00:00Z');
    await owner.query(`INSERT INTO segments (id, brand_id, name, definition, created_at) VALUES ($1,$2,'US',$3,'2026-01-03T00:00:00Z')`,
      [baseId, brandId, JSON.stringify({ all: [{ type: 'profile', field: 'country', op: 'eq', value: 'us' }] })]);

    const r = await worker.tx((tx) => evaluateSegmentsForProfiles(tx, brandId, ids));
    expect(r.failed).toEqual([broken]);
    expect(await members(baseId)).toEqual(['a@example.test']);
    expect(await members(dependent)).toEqual(['a@example.test']);
    const b = await owner.query(`SELECT eval_status, eval_error FROM segments WHERE id = $1`, [broken]);
    expect(b.rows[0].eval_status).toBe('error');
    expect(b.rows[0].eval_error).toMatch(/Unknown field/);
    expect(b.rows[0].eval_error).not.toContain('example.test');

    // Full re-evaluation of the base segment that changes membership enqueues its dependents.
    await owner.query(`UPDATE profiles SET country = 'US' WHERE brand_id = $1 AND email = 'b@example.test'`, [brandId]);
    const base = (await owner.query(`SELECT id, brand_id, name, definition, time_relative FROM segments WHERE id = $1`, [baseId])).rows[0];
    const full = await worker.tx((tx) => evaluateSegmentFull(tx, base));
    expect(full).toMatchObject({ entered: 1, exited: 0, dependents: 1 });
    const jobs = await owner.query(`SELECT payload FROM jobs WHERE brand_id = $1 AND kind = 'segment.evaluate' AND status = 'queued'`, [brandId]);
    expect(jobs.rows.map((j) => j.payload.segmentId)).toEqual([dependent]);

    // No membership change → no cascade.
    await owner.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    expect(await worker.tx((tx) => evaluateSegmentFull(tx, base))).toMatchObject({ entered: 0, exited: 0, dependents: 0 });
  });
});
