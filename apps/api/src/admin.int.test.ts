import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@relay/core';
import { Db, one } from '@relay/db';
import { buildApp } from './main.js';

// Staff console over the real HTTP boundary: staff-only gate (non-staff users and API keys get
// 403), audited cross-tenant reads, keyset paging, and no payload/PII leakage.
const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';

const tag = randomUUID().slice(0, 8);
const staffId = randomUUID();
const staffEmail = `staff-${tag}@relay.test`;
process.env.RELAY_STAFF_EMAILS = staffEmail;

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const pendingBrand = randomUUID();
const pausedBrand = randomUUID();
const userId = randomUUID();
const keyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const sess = (id: string) => ({ token: `session-${randomUUID()}`, csrf: `csrf-${randomUUID()}`, id });
const staffSession = sess(staffId);
const userSession = sess(userId);
const asStaff = { cookie: `relay_session=${staffSession.token}`, 'x-relay-csrf': staffSession.csrf };
const asUser = { cookie: `relay_session=${userSession.token}`, 'x-relay-csrf': userSession.csrf };
const asKey = { authorization: `Bearer ${apiKey}` };
let deadJobId: string;
let webhookId: string;
let app: Awaited<ReturnType<typeof buildApp>>['app'];

const ENDPOINTS = ['/v1/admin/overview', '/v1/admin/brands', '/v1/admin/queues', '/v1/admin/jobs/dead', '/v1/admin/webhooks', '/v1/admin/deliverability'];

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name, kind) VALUES ($1,$2,'agency')`, [orgId, `Admin test agency ${tag}`]);
  await owner.query(
    `INSERT INTO brands (id, org_id, name, slug, review_status, send_status, settings, created_at) VALUES
       ($1,$3,$4,$5,'pending','warming',$8, now() - interval '2 days'),
       ($2,$3,$6,$7,'approved','paused','{}', now() - interval '1 day')`,
    [pendingBrand, pausedBrand, orgId, `Pending ${tag}`, `pending-${tag}`, `Paused ${tag}`, `paused-${tag}`,
     JSON.stringify({ review: { website: 'https://acme.test', businessDescription: 'Candles', listSources: 'Checkout opt-in', expectedMonthlyVolume: 5000, submittedAt: '2026-09-01T00:00:00Z' } })]);
  await owner.query(`INSERT INTO users (id, email) VALUES ($1,$2), ($3,$4)`, [staffId, staffEmail, userId, `admin-user-${tag}@example.test`]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')`, [orgId, userId]);
  for (const s of [staffSession, userSession]) {
    await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, expires_at) VALUES ($1,$2,$3,true, now() + interval '1 hour')`, [sha256(s.token), s.id, s.csrf]);
  }
  await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes) VALUES ($1,$2,'k',$3,$4,$5)`,
    [keyId, pendingBrand, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), ['reports:read', 'settings:read']]);
  await owner.query(
    `INSERT INTO deliverability_daily (brand_id, day, provider, sent, delivered, hard_bounces, complaints)
     VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 'all', 400, 380, 20, 2)`, [pausedBrand]);
  deadJobId = String((await one(owner.pool,
    `INSERT INTO jobs (lane, kind, brand_id, payload, status, attempts, max_attempts, last_error, finished_at)
     VALUES ('bulk', 'admin.test.kind', $1, '{"email":"secret@example.test"}', 'dead', 8, 8, 'SMTP 550 rejected for victim@example.test', now()) RETURNING id`, [pausedBrand]))!.id);
  webhookId = String((await one(owner.pool,
    `INSERT INTO inbound_webhooks (provider, external_id, topic, account, brand_id, payload, status, received_at)
     VALUES ('shopify', $1, 'orders/create', $2, $3, '{"customer":{"email":"buyer@example.test"}}', 'pending', now() - interval '1 hour') RETURNING id`,
    [`admin-test-${tag}`, `admin-${tag}.myshopify.com`, pausedBrand]))!.id);
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app?.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE id = $1 OR brand_id = ANY($2::uuid[])`, [deadJobId, [pendingBrand, pausedBrand]]);
    await tx.query(`DELETE FROM inbound_webhooks WHERE id = $1`, [webhookId]);
    await tx.query(`DELETE FROM audit_log WHERE actor = $1 OR org_id = $2`, [`staff:${staffId}`, orgId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await tx.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[staffId, userId]]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE ANY($1)`, [[`http:%:user:${staffId}`, `http:%:user:${userId}`, `http:%:key:${keyId}`]]);
  await owner.end();
});

describe('staff console authorization', () => {
  it('rejects anonymous callers, API keys and non-staff users (even org owners)', async () => {
    for (const url of ENDPOINTS) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
      expect((await app.inject({ method: 'GET', url, headers: asKey })).statusCode, url).toBe(403);
      expect((await app.inject({ method: 'GET', url, headers: asUser })).statusCode, url).toBe(403);
    }
  });

  it('audits every staff read', async () => {
    const before = (await one(owner.pool, `SELECT count(*)::int AS n FROM audit_log WHERE actor = $1 AND action = 'staff.admin_read'`, [`staff:${staffId}`]))!.n;
    expect((await app.inject({ method: 'GET', url: '/v1/admin/queues', headers: asStaff })).statusCode).toBe(200);
    const after = await one(owner.pool, `SELECT count(*)::int AS n, max(target) AS target FROM audit_log WHERE actor = $1 AND action = 'staff.admin_read'`, [`staff:${staffId}`]);
    expect(after!.n).toBe(before + 1);
    expect(after!.target).toBe('GET /v1/admin/queues');
  });
});

describe('staff console reads', () => {
  it('overview reports review backlog, breakers and platform capacity', async () => {
    const b = (await app.inject({ method: 'GET', url: '/v1/admin/overview', headers: asStaff })).json();
    expect(b.pendingReview).toBeGreaterThanOrEqual(1);
    expect(b.sendStatus.paused).toBeGreaterThanOrEqual(1);
    expect(b.deadJobs24h).toBeGreaterThanOrEqual(1);
    expect(b.stuckWebhooks).toBeGreaterThanOrEqual(1);
    expect(b.capacity.limit).toBeGreaterThan(0);
    expect(b.capacity.daily).toHaveLength(14);
    expect(b.last7d.sent).toBeGreaterThanOrEqual(400);
  });

  it('searches the brand directory, filters the review queue and pages with a keyset cursor', async () => {
    const queue = (await app.inject({ method: 'GET', url: `/v1/admin/brands?reviewStatus=pending&order=oldest&q=${tag}`, headers: asStaff })).json();
    expect(queue.data).toHaveLength(1);
    expect(queue.data[0]).toMatchObject({
      id: pendingBrand, reviewStatus: 'pending', org: { id: orgId, kind: 'agency' },
      reviewRequest: { website: 'https://acme.test', expectedMonthlyVolume: 5000 },
    });
    const p1 = (await app.inject({ method: 'GET', url: `/v1/admin/brands?q=${tag}&limit=1`, headers: asStaff })).json();
    expect(p1.data.map((b: any) => b.id)).toEqual([pausedBrand]);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await app.inject({ method: 'GET', url: `/v1/admin/brands?q=${tag}&limit=1&cursor=${p1.nextCursor}`, headers: asStaff })).json();
    expect(p2.data.map((b: any) => b.id)).toEqual([pendingBrand]);
    expect(p2.nextCursor).toBeNull();
    const bad = await app.inject({ method: 'GET', url: `/v1/admin/brands?cursor=${Buffer.from('nope').toString('base64url')}`, headers: asStaff });
    expect(bad.statusCode).toBe(422);
    const wild = (await app.inject({ method: 'GET', url: `/v1/admin/brands?q=${encodeURIComponent('%')}${tag}`, headers: asStaff })).json();
    expect(wild.data).toHaveLength(0);
  });

  it('shows queue health and dead letters without payloads or raw addresses', async () => {
    const q = (await app.inject({ method: 'GET', url: '/v1/admin/queues', headers: asStaff })).json();
    expect(q.lanes.map((l: any) => l.lane)).toEqual(['realtime', 'bulk', 'maintenance']);
    expect(q.lanes[1].dead24h).toBeGreaterThanOrEqual(1);
    expect(q.deadByKind7d).toEqual(expect.arrayContaining([{ kind: 'admin.test.kind', count: 1 }]));
    const dead = (await app.inject({ method: 'GET', url: '/v1/admin/jobs/dead?kind=admin.test.kind', headers: asStaff })).json();
    expect(dead.data).toEqual([expect.objectContaining({ id: deadJobId, lane: 'bulk', attempts: 8, brand: { id: pausedBrand, name: `Paused ${tag}` }, lastError: 'SMTP 550 rejected for [email]' })]);
    expect(JSON.stringify(dead)).not.toContain('example.test');
    expect(dead.data[0]).not.toHaveProperty('payload');
  });

  it('lists stuck webhooks without bodies', async () => {
    const w = (await app.inject({ method: 'GET', url: '/v1/admin/webhooks?status=stuck&limit=100', headers: asStaff })).json();
    const mine = w.data.find((x: any) => x.id === webhookId);
    expect(mine).toMatchObject({ provider: 'shopify', topic: 'orders/create', status: 'stuck', brand: { id: pausedBrand } });
    expect(JSON.stringify(w)).not.toContain('buyer@example.test');
    expect(w.summary.find((s: any) => s.provider === 'shopify').stuck).toBeGreaterThanOrEqual(1);
    const errorsOnly = (await app.inject({ method: 'GET', url: '/v1/admin/webhooks?status=error&limit=100', headers: asStaff })).json();
    expect(errorsOnly.data.some((x: any) => x.id === webhookId)).toBe(false);
  });

  it('ranks brands by deliverability risk with paused brands first', async () => {
    const d = (await app.inject({ method: 'GET', url: '/v1/admin/deliverability?days=7&limit=100', headers: asStaff })).json();
    const idx = d.data.findIndex((r: any) => r.brand.id === pausedBrand);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(d.data.slice(0, idx).every((r: any) => r.sendStatus === 'paused')).toBe(true);
    expect(d.data[idx]).toMatchObject({ sendStatus: 'paused', sent: 400 });
    expect(d.data[idx].hardBounceRate).toBeCloseTo(0.05);
    expect(d.thresholds.bouncePause).toBeGreaterThan(0);
  });
});
