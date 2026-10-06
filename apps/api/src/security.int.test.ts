import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate } from 'otplib';
import { AGENT_DEFAULT_SCOPES, sha256 } from '@relay/core';
import { Db, one, many } from '@relay/db';
import { FAILED_AUTH_MAX } from './auth.js';
import { buildApp } from './main.js';

// Authorization and consent hardening over the real HTTP boundary: org membership escalation,
// agent key minting, failed bearer auth limits, TOTP changes, fresh-consent re-subscription,
// atomic erasure requests, segment edits under live flows and the removed inline CSV import.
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
const run = randomUUID().slice(0, 8);
const orgId = randomUUID();
const [b1, b2, b3] = [randomUUID(), randomUUID(), randomUUID()];
const users: string[] = [];
const keys: string[] = [];
const failIp = `203.0.113.${Math.floor(Math.random() * 200) + 20}`;
let app: Awaited<ReturnType<typeof buildApp>>['app'];

async function mkUser(role: string, brandIds: string[] | null = null) {
  const id = randomUUID();
  const token = `sec-${run}-${randomUUID()}`;
  const csrf = `csrf-${randomUUID()}`;
  await owner.query(`INSERT INTO users (id, email) VALUES ($1,$2)`, [id, `sec-${run}-${id.slice(0, 8)}@example.test`]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role, brand_ids) VALUES ($1,$2,$3,$4)`, [orgId, id, role, brandIds]);
  await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, expires_at) VALUES ($1,$2,$3,true, now() + interval '1 hour')`, [sha256(token), id, csrf]);
  users.push(id);
  return { id, headers: { cookie: `relay_session=${token}`, 'x-relay-csrf': csrf } };
}

async function mkKey(brandId: string, scopes: string[], isAgent = false) {
  const id = randomUUID();
  const secret = `rk_live_${id.slice(0, 8)}_${randomUUID().replace(/-/g, '')}`;
  await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'sec',$3,$4,$5,$6)`,
    [id, brandId, `rk_live_${id.slice(0, 8)}`, sha256(secret), scopes, isAgent]);
  keys.push(id);
  return { id, headers: { authorization: `Bearer ${secret}` } };
}

const email = (tag: string) => `${tag}-${run}@example.test`;
const deniedCount = async () => (await one(owner.pool, `SELECT count(*)::int AS n FROM audit_log WHERE org_id = $1 AND action = 'member.change_denied'`, [orgId]))!.n;

let O: Awaited<ReturnType<typeof mkUser>>;
let A: Awaited<ReturnType<typeof mkUser>>;
let R: Awaited<ReturnType<typeof mkUser>>;

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1,'Security test')`, [orgId]);
  for (const [i, b] of [b1, b2, b3].entries()) {
    await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,$3,$4)`, [b, orgId, `Sec ${i}`, `sec-${run}-${i}`]);
  }
  O = await mkUser('owner');
  A = await mkUser('admin');
  R = await mkUser('admin', [b1]);
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    const brands = [b1, b2, b3];
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1) OR (brand_id IS NULL AND kind = 'platform.email' AND payload->>'to' LIKE $2)`, [brands, `%-${run}@example.test`]);
    await tx.query(`DELETE FROM privacy_requests WHERE brand_id = ANY($1)`, [brands]);
    await tx.query(`DELETE FROM audit_log WHERE org_id = $1 OR brand_id = ANY($2) OR actor = ANY($3)`, [orgId, brands, users.map((u) => `user:${u}`)]);
    await tx.query(`DELETE FROM events WHERE brand_id = ANY($1)`, [brands]);
    await tx.query(`DELETE FROM suppressions WHERE brand_id = ANY($1)`, [brands]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await tx.query(`DELETE FROM users WHERE id = ANY($1) OR email LIKE $2`, [users, `%-${run}@example.test`]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject = $1 OR subject LIKE ANY($2)`,
    [`auth-fail:ip:${failIp}`, [...users.map((u) => `http:%:user:${u}`), ...keys.map((k) => `http:%:key:${k}`)]]);
  await owner.query(`DELETE FROM idempotency_keys WHERE scope = ANY($1)`, [[...users.map((u) => `user:${u}`), ...keys.map((k) => `key:${k}`)]]);
  await owner.end();
});

const members = (who: { headers: Record<string, string> }, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/members`, headers: who.headers, payload });
const removeMember = (who: { headers: Record<string, string> }, userId: string) =>
  app.inject({ method: 'DELETE', url: `/v1/orgs/${orgId}/members/${userId}`, headers: who.headers });

describe('organization membership', () => {
  it('confines a brand-restricted admin to its own brands, and audits refusals', async () => {
    const before = await deniedCount();
    expect((await members(R, { email: email('r-b2'), role: 'marketer', brandIds: [b2] })).statusCode).toBe(403);
    expect((await members(R, { email: email('r-all'), role: 'marketer', brandIds: null })).statusCode).toBe(403);
    expect((await members(R, { email: email('r-all2'), role: 'marketer' })).statusCode).toBe(403);
    // Not itself either: widening its own access is an escalation.
    const self = await one(owner.pool, `SELECT email FROM users WHERE id = $1`, [R.id]);
    expect((await members(R, { email: self!.email, role: 'admin', brandIds: null })).statusCode).toBe(403);
    expect((await members(R, { email: self!.email, role: 'admin', brandIds: [b1, b2] })).statusCode).toBe(403);
    // A member with access beyond R's brands can be neither edited nor removed by R.
    expect((await members(R, { email: (await one(owner.pool, `SELECT email FROM users WHERE id = $1`, [A.id]))!.email, role: 'viewer', brandIds: [b1] })).statusCode).toBe(403);
    expect((await removeMember(R, A.id)).statusCode).toBe(403);
    expect(await deniedCount()).toBe(before + 7);
    // Within its own brands it can still manage people.
    const ok = await members(R, { email: email('r-ok'), role: 'marketer', brandIds: [b1] });
    expect(ok.statusCode).toBe(200);
    expect((await removeMember(R, ok.json().userId)).statusCode).toBe(200);
    expect((await one(owner.pool, `SELECT role, brand_ids FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, R.id]))).toEqual({ role: 'admin', brand_ids: [b1] });
  });

  it('only unrestricted admins and owners create brands', async () => {
    const denied = await app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/brands`, headers: R.headers, payload: { name: 'Sneaky' } });
    expect(denied.statusCode).toBe(403);
    expect(await one(owner.pool, `SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'brand.create_denied'`, [orgId])).not.toBeNull();
    expect((await app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/brands`, headers: A.headers, payload: { name: `Allowed ${run}` } })).statusCode).toBe(200);
  });

  it('reserves owners to owners and forbids self-escalation', async () => {
    const oEmail = (await one(owner.pool, `SELECT email FROM users WHERE id = $1`, [O.id]))!.email;
    const aEmail = (await one(owner.pool, `SELECT email FROM users WHERE id = $1`, [A.id]))!.email;
    expect((await members(A, { email: oEmail, role: 'viewer' })).statusCode).toBe(403);
    expect((await removeMember(A, O.id)).statusCode).toBe(403);
    expect((await members(A, { email: aEmail, role: 'owner' })).statusCode).toBe(403);
    expect((await members(A, { email: email('new-owner'), role: 'owner' })).statusCode).toBe(403);
    expect((await members(O, { email: email('bad-owner'), role: 'owner', brandIds: [b1] })).statusCode).toBe(422);
    expect((await one(owner.pool, `SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, O.id]))!.role).toBe('owner');
  });

  it('always keeps at least one owner, even under concurrent removals', async () => {
    const oEmail = (await one(owner.pool, `SELECT email FROM users WHERE id = $1`, [O.id]))!.email;
    expect((await members(O, { email: oEmail, role: 'admin' })).statusCode).toBe(422);
    expect((await removeMember(O, O.id)).statusCode).toBe(422);

    // Two owners leaving at the same moment: the organization lock serializes them, so exactly one
    // can go and the other is refused as the last owner.
    const O2 = await mkUser('owner');
    const [x, y] = await Promise.all([removeMember(O, O.id), removeMember(O2, O2.id)]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 422]);
    const owners = await many(owner.pool, `SELECT user_id FROM memberships WHERE org_id = $1 AND role = 'owner'`, [orgId]);
    expect(owners).toHaveLength(1);
    if (owners[0]!.user_id !== O.id) O = O2; // whoever stayed is the owner for later tests
    expect(await one(owner.pool, `SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'member.removed'`, [orgId])).not.toBeNull();
  });
});

describe('API keys minted by agents', () => {
  it('lets an agent key create only agent keys within its own scopes', async () => {
    const agent = await mkKey(b1, ['settings:read', 'settings:write', 'profiles:read'], true);
    const url = `/v1/brands/${b1}/api-keys`;
    const human = await app.inject({ method: 'POST', url, headers: agent.headers, payload: { name: 'x', isAgent: false, scopes: ['profiles:read'] } });
    expect(human.statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: agent.headers, payload: { name: 'x', isAgent: true, scopes: ['profiles:write'] } })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url, headers: agent.headers, payload: { name: 'x', isAgent: true, scopes: ['profiles:read'] } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().key).toMatchObject({ isAgent: true, scopes: ['profiles:read'] });
    keys.push(ok.json().key.id);
  });
});

describe('failed bearer authentication', () => {
  it('limits unknown and malformed keys per IP without locking out valid keys', async () => {
    const valid = await mkKey(b1, ['settings:read']);
    for (let i = 0; i < FAILED_AUTH_MAX; i++) {
      const bad = i % 2 ? `rk_live_deadbeef_${'x'.repeat(30)}${i}` : `garbage-${i}`;
      const r = await app.inject({ method: 'GET', url: `/v1/brands/${b1}`, remoteAddress: failIp, headers: { authorization: `Bearer ${bad}` } });
      expect(r.statusCode).toBe(401);
    }
    const limited = await app.inject({ method: 'GET', url: `/v1/brands/${b1}`, remoteAddress: failIp, headers: { authorization: 'Bearer nope' } });
    expect(limited.statusCode).toBe(429);
    const good = await app.inject({ method: 'GET', url: `/v1/brands/${b1}`, remoteAddress: failIp, headers: valid.headers });
    expect(good.statusCode).toBe(200);
    expect((await one(owner.pool, `SELECT last_used_at FROM api_keys WHERE id = $1`, [valid.id]))!.last_used_at).not.toBeNull();
  });
});

/** Codes are single-use per 30 s time step; tests that need several codes pretend the clock moved on. */
const nextTimeStep = (userId: string) => owner.query(`UPDATE users SET totp_last_step = totp_last_step - 1 WHERE id = $1`, [userId]);

describe('TOTP changes', () => {
  it('accepts each code once, even under concurrent use', async () => {
    const u = await mkUser('viewer');
    const secret = (await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/setup', headers: u.headers })).json().secret as string;
    const code = await generate({ secret });
    expect((await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/enable', headers: u.headers, payload: { code } })).statusCode).toBe(200);
    // The code that enabled MFA cannot be replayed as a second factor.
    expect((await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/verify', headers: u.headers, payload: { code } })).statusCode).toBe(422);
    await nextTimeStep(u.id);
    const fresh = await generate({ secret });
    const both = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/verify', headers: u.headers, payload: { code: fresh } })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 422]);
  });

  it('requires a current code to re-enroll or disable, and keeps MFA on until the new factor is confirmed', async () => {
    const u = await mkUser('viewer');
    const setup = await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/setup', headers: u.headers });
    expect(setup.statusCode).toBe(200);
    const secret = setup.json().secret as string;
    expect((await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/enable', headers: u.headers, payload: { code: await generate({ secret }) } })).statusCode).toBe(200);
    await nextTimeStep(u.id);
    const enabled = () => one(owner.pool, `SELECT mfa_required, totp_secret_sealed IS NOT NULL AS has_secret FROM users WHERE id = $1`, [u.id]);
    expect(await enabled()).toEqual({ mfa_required: true, has_secret: true });

    const noCode = await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/setup', headers: u.headers });
    expect(noCode.statusCode).toBe(403);
    expect(noCode.json().error.code).toBe('mfa_code_required');
    const bad = String((Number(await generate({ secret })) + 500_000) % 1_000_000).padStart(6, '0');
    const wrong = await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/setup', headers: u.headers, payload: { currentCode: bad } });
    expect(wrong.statusCode).toBe(422);
    expect(await one(owner.pool, `SELECT 1 FROM audit_log WHERE actor = $1 AND action = 'auth.mfa.change_denied'`, [`user:${u.id}`])).not.toBeNull();

    const re = await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/setup', headers: u.headers, payload: { currentCode: await generate({ secret }) } });
    expect(re.statusCode).toBe(200);
    await nextTimeStep(u.id);
    // Still enforced with the old factor until the new one proves itself.
    expect(await enabled()).toEqual({ mfa_required: true, has_secret: true });
    const next = re.json().secret as string;
    expect((await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/enable', headers: u.headers, payload: { code: await generate({ secret: next }) } })).statusCode).toBe(200);
    expect(await one(owner.pool, `SELECT 1 FROM audit_log WHERE actor = $1 AND action = 'auth.mfa.reenrolled'`, [`user:${u.id}`])).not.toBeNull();
    await nextTimeStep(u.id);

    expect((await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/disable', headers: u.headers, payload: {} })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/mfa/totp/disable', headers: u.headers, payload: { code: await generate({ secret: next }) } })).statusCode).toBe(200);
    expect(await enabled()).toEqual({ mfa_required: false, has_secret: false });
  });
});

describe('re-subscribing an unsubscribed address', () => {
  it('needs fresh, documented consent after the unsubscribe, from a caller allowed to lift suppressions', async () => {
    const writer = await mkKey(b1, ['profiles:read', 'profiles:write']);
    const lifter = await mkKey(b1, ['profiles:read', 'profiles:write', 'deliverability:write']);
    const addr = email('unsub');
    const p = await one(owner.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'unsubscribed') RETURNING id`, [b1, addr]);
    await owner.query(`INSERT INTO suppressions (brand_id, email, reason, created_at) VALUES ($1,$2,'unsubscribe', now() - interval '2 days')`, [b1, addr]);
    const patch = (k: { headers: Record<string, string> }, consent: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/v1/brands/${b1}/profiles/${p!.id}`, headers: k.headers, payload: { consent } });

    const plain = await patch(writer, { state: 'subscribed', source: 'crm' });
    expect(plain.statusCode).toBe(422);
    expect(plain.json().error.code).toBe('fresh_consent_required');
    const evidence = { method: 'double_opt_in', capturedAt: new Date().toISOString(), reference: 'crm-optin-123' };
    expect((await patch(writer, { state: 'subscribed', source: 'crm', evidence })).statusCode).toBe(403);
    const old = await patch(lifter, { state: 'subscribed', source: 'crm', evidence: { ...evidence, capturedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() } });
    expect(old.statusCode).toBe(422);
    expect((await patch(lifter, { state: 'subscribed', source: 'crm', evidence: { ...evidence, method: 'import' } })).statusCode).toBe(422);
    expect(await one(owner.pool, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = $2`, [b1, addr])).toEqual({ reason: 'unsubscribe' });

    const ok = await patch(lifter, { state: 'subscribed', source: 'crm', evidence });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ emailConsent: 'subscribed', suppression: null });
    const a = await one(owner.pool, `SELECT detail FROM audit_log WHERE brand_id = $1 AND action = 'suppression.removed' AND target = $2`, [b1, `email:${addr}`]);
    expect(a!.detail).toMatchObject({ reason: 'unsubscribe', via: 'fresh_consent', evidence: { method: 'double_opt_in', reference: 'crm-optin-123' } });

    // Complaints are never lifted, whatever the evidence.
    const angry = email('complaint');
    const q = await one(owner.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'unsubscribed') RETURNING id`, [b1, angry]);
    await owner.query(`INSERT INTO suppressions (brand_id, email, reason) VALUES ($1,$2,'complaint')`, [b1, angry]);
    const c = await app.inject({ method: 'PATCH', url: `/v1/brands/${b1}/profiles/${q!.id}`, headers: lifter.headers, payload: { consent: { state: 'subscribed', source: 'crm', evidence } } });
    expect(c.statusCode).toBe(422);
  });
});

describe('erasure requests', () => {
  it('records the privacy request, its job and the audit entry together', async () => {
    const eraser = await mkKey(b1, ['profiles:read', 'data:erase']);
    const p = await one(owner.pool, `INSERT INTO profiles (brand_id, email) VALUES ($1,$2) RETURNING id`, [b1, email('erase')]);
    const r = await app.inject({ method: 'DELETE', url: `/v1/brands/${b1}/profiles/${p!.id}`, headers: eraser.headers });
    expect(r.statusCode).toBe(200);
    const id = r.json().privacyRequestId;
    expect(await one(owner.pool, `SELECT 1 FROM jobs WHERE kind = 'privacy.request' AND payload->>'requestId' = $1`, [id])).not.toBeNull();
    expect(await one(owner.pool, `SELECT detail FROM audit_log WHERE brand_id = $1 AND action = 'profile.erasure_requested' AND target = $2`, [b1, `profile:${p!.id}`]))
      .toMatchObject({ detail: { privacyRequestId: id } });
  });
});

describe('segments used by live flows', () => {
  it('require flows:activate to change their definition (directly or through a nested segment)', async () => {
    const agent = await mkKey(b2, AGENT_DEFAULT_SCOPES, true);
    const human = await mkUser('marketer', [b2]);
    const segUrl = `/v1/brands/${b2}/segments`;
    const def = (country: string) => ({ all: [{ type: 'profile', field: 'country', op: 'eq', value: country }] });
    const base = (await app.inject({ method: 'POST', url: segUrl, headers: agent.headers, payload: { name: 'US', definition: def('US') } })).json();
    const outer = (await app.inject({ method: 'POST', url: segUrl, headers: agent.headers, payload: { name: 'Outer', definition: { all: [{ type: 'segment', id: base.id, in: true }] } } })).json();
    const flowDef = { trigger: { type: 'segment_entered', segmentId: outer.id }, entry: 'end', nodes: { end: { type: 'exit' } }, reentry: { mode: 'once' } };
    const flow = await one(owner.pool,
      `INSERT INTO flows (brand_id, name, status, definition, trigger_type, trigger_key) VALUES ($1,'Live welcome','live',$2,'segment_entered',$3) RETURNING id`,
      [b2, JSON.stringify(flowDef), outer.id]);

    // Renaming never changes who the flow reaches.
    expect((await app.inject({ method: 'PATCH', url: `${segUrl}/${base.id}`, headers: agent.headers, payload: { name: 'US shoppers' } })).statusCode).toBe(200);
    for (const s of [base, outer]) {
      const r = await app.inject({ method: 'PATCH', url: `${segUrl}/${s.id}`, headers: agent.headers, payload: { definition: def('CA') } });
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toMatchObject({ details: { requires: 'flows:activate', flows: [{ id: flow!.id, name: 'Live welcome' }] } });
    }
    const ok = await app.inject({ method: 'PATCH', url: `${segUrl}/${base.id}`, headers: human.headers, payload: { definition: def('CA') } });
    expect(ok.statusCode).toBe(200);
    expect((await one(owner.pool, `SELECT detail FROM audit_log WHERE brand_id = $1 AND action = 'segment.updated' AND target = $2 ORDER BY id DESC LIMIT 1`, [b2, `segment:${base.id}`]))!.detail)
      .toMatchObject({ definitionChanged: true, liveFlows: [{ id: flow!.id }] });
    // Once the flow is archived the segment is ordinary draft material again.
    await owner.query(`UPDATE flows SET status = 'archived' WHERE id = $1`, [flow!.id]);
    expect((await app.inject({ method: 'PATCH', url: `${segUrl}/${base.id}`, headers: agent.headers, payload: { definition: def('MX') } })).statusCode).toBe(200);
  });
});

describe('legacy inline CSV import', () => {
  it('is gone in favour of the staged, worker-parsed import', async () => {
    const k = await mkKey(b1, ['profiles:write']);
    const r = await app.inject({ method: 'POST', url: `/v1/brands/${b1}/imports`, headers: k.headers,
      payload: { csv: 'email\na@example.test', consent: { state: 'subscribed', attestation: 'they said yes', source: 'x' } } });
    expect(r.statusCode).toBe(404);
  });
});

describe('transport policy', () => {
  it('answers unknown routes in the API error shape with a request id and restrictive headers', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/does-not-exist?token=secret' });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    // A client cannot choose its own request id (log correlation must be trustworthy).
    const spoofed = await app.inject({ method: 'GET', url: '/healthz', headers: { 'request-id': 'mine' } });
    expect(spoofed.headers['x-request-id']).not.toBe('mine');
  });

  it('keeps ordinary JSON bodies small while the large-body routes accept more', async () => {
    const k = await mkKey(b1, ['lists:write', 'templates:write']);
    const big = 'x'.repeat(1_200_000);
    const list = await app.inject({ method: 'POST', url: `/v1/brands/${b1}/lists`, headers: k.headers, payload: { name: big } });
    expect(list.statusCode).toBe(413);
    const tpl = await app.inject({ method: 'POST', url: `/v1/brands/${b1}/templates/render`, headers: k.headers, payload: { format: 'html', source: `<p>${big}</p>` } });
    expect(tpl.statusCode).not.toBe(413);
  });

  it('reports readiness of both database roles', async () => {
    const r = await app.inject({ method: 'GET', url: '/readyz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });
});
