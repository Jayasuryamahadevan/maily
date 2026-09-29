/**
 * compileSegment parity: runs every shared fixture (core/src/fixtures/segment-cases.ts) through the SQL
 * compiler against real Postgres and requires exactly the membership the in-memory evaluator produces.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, type Tx } from './client.js';
import { compileSegment } from './segment-sql.js';
import {
  LIST_IDS, POPULATION, SEGMENT_CASES, SEGMENT_IDS, resolveIds, toEvalProfile, type FixtureProfile,
} from '../../core/src/fixtures/segment-cases.js';
import { evaluate, type SegmentNode } from '@relay/core';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const app = new Db(`postgres://relay_app:relay_app@${HOST}/relay`, 4);

let orgId: string, brandId: string;
const idMap: Record<string, string> = {};
const keyById = new Map<string, string>();

async function seed(tx: Tx, people: FixtureProfile[]) {
  for (const sym of LIST_IDS) {
    idMap[sym] = (await tx.query(`INSERT INTO lists (brand_id, name) VALUES ($1, $2) RETURNING id`, [brandId, sym])).rows[0].id;
  }
  for (const sym of SEGMENT_IDS) {
    idMap[sym] = (await tx.query(`INSERT INTO segments (brand_id, name, definition) VALUES ($1, $2, '{"all":[]}') RETURNING id`, [brandId, sym])).rows[0].id;
  }
  for (const p of people) {
    const f = p.fields;
    const r = await tx.query(
      `INSERT INTO profiles (brand_id, email, phone, external_id, first_name, last_name, timezone, country, email_consent, properties, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, 'never_subscribed'), $10, now() - make_interval(secs => $11::float8 * 86400))
       RETURNING id`,
      [brandId, f.email ?? null, f.phone ?? null, f.external_id ?? null, f.first_name ?? null, f.last_name ?? null,
        f.timezone ?? null, f.country ?? null, f.email_consent ?? null, JSON.stringify(p.properties), p.createdDaysAgo ?? 0]);
    const id = r.rows[0].id as string;
    keyById.set(id, p.key);
    for (const e of p.events) {
      await tx.query(
        `INSERT INTO events (brand_id, profile_id, metric, occurred_at, properties, is_machine)
         VALUES ($1, $2, $3, now() - make_interval(secs => $4::float8 * 86400), $5, $6)`,
        [brandId, id, e.metric, e.daysAgo, JSON.stringify(e.properties ?? {}), e.isMachine ?? false]);
    }
    for (const l of p.lists) await tx.query(`INSERT INTO list_members (brand_id, list_id, profile_id) VALUES ($1, $2, $3)`, [brandId, idMap[l], id]);
    for (const s of p.segments) await tx.query(`INSERT INTO segment_members (brand_id, segment_id, profile_id) VALUES ($1, $2, $3)`, [brandId, idMap[s], id]);
  }
}

/** Members of `def` according to SQL, as fixture keys in population order. */
async function sqlMembers(def: SegmentNode): Promise<string[]> {
  const { sql, params } = compileSegment(resolveIds(def, idMap), 2);
  const rows = await app.brand(brandId, async (tx) => {
    // A non-UTC session (with a 45-minute offset) proves offset-less datetimes are read as UTC, not
    // in the session TimeZone — the in-memory evaluator has no session.
    await tx.query(`SET LOCAL TimeZone = 'Pacific/Chatham'`);
    return (await tx.query(`SELECT p.id FROM profiles p WHERE p.brand_id = $1 AND ${sql}`, [brandId, ...params])).rows;
  });
  const keys = new Set(rows.map((r) => keyById.get(r.id)));
  return POPULATION.map((p) => p.key).filter((k) => keys.has(k));
}

beforeAll(async () => {
  orgId = randomUUID(); brandId = randomUUID();
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'segment parity')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1, $2, 'segment parity', $3)`, [brandId, orgId, `seg-${brandId.slice(0, 8)}`]);
  // Seed through the RLS-enforced role, exactly as the API would.
  await app.brand(brandId, (tx) => seed(tx, POPULATION));
});

afterAll(async () => {
  // Security hardening makes events append-only. Test teardown is explicitly
  // owner-authorized, exactly like the privacy-erasure worker path.
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await Promise.all([owner.end(), app.end()]);
});

describe('compileSegment ↔ evaluate parity (shared fixtures)', () => {
  it('every case uses the shared population', () => {
    for (const c of SEGMENT_CASES) expect(c.profiles.map((p) => p.key)).toEqual(POPULATION.map((p) => p.key));
  });

  for (const c of SEGMENT_CASES) {
    it(c.name, async () => {
      const expected = c.profiles.filter((p) => p.expected).map((p) => p.key);
      const inMemory = c.profiles.filter((p) => evaluate(c.definition, toEvalProfile(p), new Date())).map((p) => p.key);
      const sql = await sqlMembers(c.definition);
      expect(sql).toEqual(inMemory);
      expect(sql).toEqual(expected);
    });
  }

  it('hostile input did not change the database', async () => {
    const r = await owner.query(`SELECT count(*)::int AS n FROM profiles WHERE brand_id = $1`, [brandId]);
    expect(r.rows[0].n).toBe(POPULATION.length);
    const t = await owner.query(`SELECT to_regclass('public.profiles') IS NOT NULL AS ok`);
    expect(t.rows[0].ok).toBe(true);
  });
});

describe('compileSegment output', () => {
  it('binds every user value and key as a parameter', () => {
    const evil = "x'); DROP TABLE profiles; --";
    const { sql, params } = compileSegment({
      all: [
        { type: 'profile', field: `properties.${evil}`, op: 'eq', value: evil },
        { type: 'profile', field: 'country', op: 'in', value: [evil] },
        { type: 'event', metric: evil, op: 'at_least', count: 3, withinDays: 2, where: [{ key: evil, op: 'contains', value: evil }] },
        { type: 'profile', field: 'created_at', op: 'lt', value: evil },
      ],
    });
    expect(sql).not.toContain('DROP');
    expect(sql).not.toContain("'x'");
    expect(params.filter((p) => p === evil || (Array.isArray(p) && p.includes(evil)))).not.toHaveLength(0);
    expect(params).toContain(evil);
  });

  it('numbers placeholders from startIndex', () => {
    const { sql, params } = compileSegment({ all: [{ type: 'profile', field: 'email', op: 'eq', value: 'a' }, { type: 'profile', field: 'country', op: 'eq', value: 'b' }] }, 5);
    expect(params).toEqual(['a', 'b']);
    expect(sql).toContain('$5');
    expect(sql).toContain('$6');
    expect(sql).not.toContain('$4');
  });

  it('binds nothing for a comparison that can never match (unparseable target)', () => {
    const c = compileSegment({ all: [{ type: 'profile', field: 'properties.signup', op: 'gt', value: 'yesterday' }] });
    expect(c).toEqual({ sql: '(FALSE)', params: [] });
  });

  it('compiles legacy non-uuid membership ids to constants instead of a failing ::uuid cast', () => {
    expect(compileSegment({ all: [{ type: 'list', id: 'oops', in: true }, { type: 'segment', id: 'x', in: false }] })).toEqual({ sql: '(FALSE AND TRUE)', params: [] });
  });

  it('rejects unknown built-in fields rather than interpolating them', () => {
    expect(() => compileSegment({ all: [{ type: 'profile', field: 'id; DROP TABLE x', op: 'exists' }] })).toThrow(/Unknown field/);
  });

  it('runs a hostile, unvalidated definition as data', async () => {
    expect(await sqlMembers({ any: [
      { type: 'profile', field: "properties.a' OR '1'='1", op: 'exists' },
      { type: 'event', metric: "x' OR 1=1 --", op: 'at_least', count: 1, where: [{ key: "k') OR TRUE OR ('", op: 'exists' }] },
    ] })).toEqual([]);
  });
});
