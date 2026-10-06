/**
 * Revenue opportunities over HTTP: reading snapshots, refresh deduplication, audited dismissals,
 * scope enforcement, tenant isolation and the agency roll-up.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_DEFAULT_SCOPES, assessRevenueOpportunities, sha256, type OpportunityFacts } from '@relay/core';
import { Db, one } from '@relay/db';
import { buildApp } from './main.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';
process.env.LOG_LEVEL ??= 'warn';

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const appRole = new Db(`postgres://relay_app:relay_app@${HOST}/relay`, 2);
const orgId = randomUUID();
const [b1, b2] = [randomUUID(), randomUUID()];
const userId = randomUUID();
let app: Awaited<ReturnType<typeof buildApp>>['app'];
let user: Record<string, string>;

async function mkKey(brandId: string, scopes: string[], isAgent = false) {
  const id = randomUUID();
  const secret = `rk_live_${id.slice(0, 8)}_${randomUUID().replace(/-/g, '')}`;
  await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'opp',$3,$4,$5,$6)`,
    [id, brandId, `rk_live_${id.slice(0, 8)}`, sha256(secret), scopes, isAgent]);
  return { authorization: `Bearer ${secret}` };
}

const facts = (over: Partial<OpportunityFacts> = {}): OpportunityFacts => ({
  currency: 'USD', commerce: { connected: true, healthy: true },
  orders: { count30d: 300, count90d: 900, revenue90d: 72_000 }, reachable: 5_000,
  tracking: { viewedProduct30d: 9_000, startedCheckout30d: 1_200 },
  checkout: { abandoned: 600, abandonedReachable: 400, abandonedValueReachable: 40_000 },
  browse: { shoppersReachable: 1_000 }, welcome: { newSubscribers: 300, newSubscribersWithoutOrder: 250 },
  postPurchase: { firstTimeBuyersReachable: 120 }, winBack: { lapsedReachable: 900, newlyLapsedReachable: 90 },
  dormant: { notMailedReachable: 100 }, unengaged: { mailedReachable: 4_000, unengagedReachable: 100 },
  campaigns: { recipients90d: 0, attributedRevenue90d: 0 }, liveFlows: [], flowResults: [], ...over,
});

async function snapshot(brandId: string, f: OpportunityFacts, at = new Date()) {
  const report = assessRevenueOpportunities(f);
  await owner.query(`INSERT INTO opportunity_snapshots (brand_id, computed_at, window_days, currency, facts, report) VALUES ($1,$2,30,'USD',$3,$4)`,
    [brandId, at, JSON.stringify(f), JSON.stringify(report)]);
  return report;
}

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name, kind) VALUES ($1,'Opportunity agency','agency')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$3,'Alpha Goods',$4), ($2,$3,'Beta Supply',$5)`,
    [b1, b2, orgId, `opp-a-${b1.slice(0, 8)}`, `opp-b-${b2.slice(0, 8)}`]);
  const token = `opp-${randomUUID()}`;
  const csrf = `csrf-${randomUUID()}`;
  await owner.query(`INSERT INTO users (id, email) VALUES ($1,$2)`, [userId, `opp-${userId.slice(0, 8)}@example.test`]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'marketer')`, [orgId, userId]);
  await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, expires_at) VALUES ($1,$2,$3,true, now() + interval '1 hour')`, [sha256(token), userId, csrf]);
  user = { cookie: `relay_session=${token}`, 'x-relay-csrf': csrf };
  ({ app } = await buildApp());
});

afterAll(async () => {
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1::uuid[]) OR org_id = $2`, [[b1, b2], orgId]);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1::uuid[])`, [[b1, b2]]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await tx.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });
  await app.close();
  await Promise.all([owner.end(), appRole.end()]);
});

const url = (b: string, p = '') => `/v1/brands/${b}/opportunities${p}`;

describe('revenue opportunities API', () => {
  it('reports an empty state, then deduplicates background refreshes', async () => {
    const agent = await mkKey(b1, AGENT_DEFAULT_SCOPES, true);
    const empty = await app.inject({ method: 'GET', url: url(b1), headers: agent });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ status: 'empty', report: null, refreshing: false });
    expect(empty.json().scenarios.find((s: { key: string }) => s.key === 'abandoned_checkout')).toEqual({ key: 'abandoned_checkout', rate: 0.05, description: 'Recover 5% of abandoned checkout value' });

    const first = await app.inject({ method: 'POST', url: url(b1, '/refresh'), headers: agent });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ queued: true, alreadyQueued: false });
    expect((await app.inject({ method: 'POST', url: url(b1, '/refresh'), headers: agent })).json()).toEqual({ queued: false, alreadyQueued: true });
    expect((await app.inject({ method: 'GET', url: url(b1), headers: agent })).json()).toMatchObject({ status: 'computing', refreshing: true });
    const jobs = await owner.query(`SELECT count(*)::int AS n FROM jobs WHERE brand_id = $1 AND kind = 'opportunities.compute'`, [b1]);
    expect(jobs.rows[0].n).toBe(1);
  });

  it('serves the latest snapshot, and an audited dismissal hides an opportunity until restored', async () => {
    await snapshot(b1, facts(), new Date(Date.now() - 3_600_000));
    const latest = await snapshot(b1, facts({ checkout: { abandoned: 700, abandonedReachable: 500, abandonedValueReachable: 50_000 } }));
    const r = await app.inject({ method: 'GET', url: url(b1), headers: user });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ status: 'ready', stale: false });
    expect(body.report.totals.openEstimate).toBe(latest.totals.openEstimate);
    const ab = body.report.opportunities.find((o: { key: string }) => o.key === 'abandoned_checkout');
    expect(ab).toMatchObject({ state: 'open', valueAtStake: { amount: 50_000 }, estimate: { amount: 2_500 }, dismissal: null });

    const d = await app.inject({ method: 'POST', url: url(b1, '/abandoned_checkout/dismiss'), headers: user, payload: { reason: 'later', days: 7, note: 'After the holiday sale' } });
    expect(d.statusCode).toBe(200);
    expect(d.json().dismissal).toMatchObject({ reason: 'later', note: 'After the holiday sale', dismissedBy: `user:${userId}` });
    expect(new Date(d.json().dismissal.until).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    const after = (await app.inject({ method: 'GET', url: url(b1), headers: user })).json();
    expect(after.report.totals.openEstimate).toBe(latest.totals.openEstimate - 2_500);
    expect(after.report.totals.dismissed).toBe(1);
    expect(await one(owner.pool, `SELECT detail FROM audit_log WHERE brand_id = $1 AND action = 'opportunity.dismissed' AND target = 'opportunity:abandoned_checkout'`, [b1]))
      .toMatchObject({ detail: { reason: 'later', note: 'After the holiday sale' } });

    const restore = await app.inject({ method: 'DELETE', url: url(b1, '/abandoned_checkout/dismiss'), headers: user });
    expect(restore.json()).toEqual({ key: 'abandoned_checkout', restored: true });
    expect((await app.inject({ method: 'GET', url: url(b1), headers: user })).json().report.totals.openEstimate).toBe(latest.totals.openEstimate);
    expect(await one(owner.pool, `SELECT 1 FROM audit_log WHERE brand_id = $1 AND action = 'opportunity.restored'`, [b1])).not.toBeNull();

    const hist = (await app.inject({ method: 'GET', url: url(b1, '/history?days=30'), headers: user })).json();
    expect(hist.data).toHaveLength(1); // one point per day: the day's latest snapshot
    expect(hist.data[0].byKey.abandoned_checkout).toMatchObject({ state: 'open', estimate: 2_500, valueAtStake: 50_000 });
  });

  it('enforces scopes and tenant isolation, and the API role cannot author evidence', async () => {
    const reportsOnly = await mkKey(b1, ['reports:read']);
    expect((await app.inject({ method: 'GET', url: url(b1), headers: reportsOnly })).statusCode).toBe(403);
    const reader = await mkKey(b1, ['reports:read', 'flows:read']);
    expect((await app.inject({ method: 'GET', url: url(b1), headers: reader })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: url(b1, '/welcome/dismiss'), headers: reader, payload: { reason: 'not_relevant' } })).statusCode).toBe(403);
    const other = await mkKey(b2, ['reports:read', 'flows:read', 'campaigns:write']);
    expect([403, 404]).toContain((await app.inject({ method: 'GET', url: url(b1), headers: other })).statusCode);
    expect([403, 404]).toContain((await app.inject({ method: 'POST', url: url(b1, '/welcome/dismiss'), headers: other, payload: { reason: 'not_relevant' } })).statusCode);
    expect((await app.inject({ method: 'POST', url: url(b2, '/not_a_thing/dismiss'), headers: other, payload: { reason: 'not_relevant' } })).statusCode).toBe(404);
    await expect(appRole.brand(b1, (tx) => tx.query(`INSERT INTO opportunity_snapshots (brand_id, window_days, currency, facts, report) VALUES ($1,30,'USD','{}','{}')`, [b1])))
      .rejects.toThrow(/permission denied/);
  });

  it('rolls opportunities up across an agency’s brands, largest first', async () => {
    await snapshot(b2, facts({ checkout: { abandoned: 2_000, abandonedReachable: 1_500, abandonedValueReachable: 300_000 } }));
    await app.inject({ method: 'POST', url: url(b2, '/browse_abandonment/dismiss'), headers: user, payload: { reason: 'handled_elsewhere' } });
    const r = await app.inject({ method: 'GET', url: `/v1/orgs/${orgId}/opportunities`, headers: user });
    expect(r.statusCode).toBe(200);
    const rows = r.json().data;
    expect(rows.map((x: { brand: { name: string } }) => x.brand.name)).toEqual(['Beta Supply', 'Alpha Goods']);
    expect(rows[0].top[0]).toMatchObject({ key: 'abandoned_checkout', estimate: 15_000, valueAtStake: 300_000 });
    expect(rows[0].top.map((t: { key: string }) => t.key)).not.toContain('browse_abandonment');
  });
});
