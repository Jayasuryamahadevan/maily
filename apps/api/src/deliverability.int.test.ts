import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@relay/core';
import { Db, one, many } from '@relay/db';
import { buildApp } from './main.js';

// Deliverability & compliance over the real HTTP boundary: breaker/warm-up reporting, sending
// domain registration and DNS verification, suppression rules and the human-only resume path.
const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const otherOrgId = randomUUID();
const otherBrandId = randomUUID();
const keyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const userId = randomUUID();
const sessionToken = `session-${randomUUID()}`;
const csrf = `csrf-${randomUUID()}`;
const domain = `mail.relay-${brandId.slice(0, 8)}.test`;
let app: Awaited<ReturnType<typeof buildApp>>['app'];

const key = { authorization: `Bearer ${apiKey}` };
const user = { cookie: `relay_session=${sessionToken}`, 'x-relay-csrf': csrf };
const url = (p: string) => `/v1/brands/${brandId}${p}`;

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1,'Deliverability test'), ($2,'Deliverability other tenant')`, [orgId, otherOrgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Deliverability test',$3), ($4,$5,'Other tenant',$6)`,
    [brandId, orgId, `deliv-${brandId.slice(0, 8)}`, otherBrandId, otherOrgId, `deliv-${otherBrandId.slice(0, 8)}`]);
  await owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'Deliverability key',$3,$4,$5,false)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), ['deliverability:read', 'deliverability:write']]);
  await owner.query(`INSERT INTO users (id, email) VALUES ($1,$2)`, [userId, `deliv-${userId.slice(0, 8)}@example.test`]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'admin')`, [orgId, userId]);
  await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, expires_at) VALUES ($1,$2,$3,true, now() + interval '1 hour')`,
    [sha256(sessionToken), userId, csrf]);
  // 300 sent today with a 5% hard bounce rate: over the 4% pause threshold.
  await owner.query(
    `INSERT INTO deliverability_daily (brand_id, day, provider, sent, delivered, hard_bounces, complaints)
     VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 'all', 300, 280, 15, 1), ($1, (now() AT TIME ZONE 'UTC')::date, 'gmail', 200, 190, 10, 0)`, [brandId]);
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1)`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1)`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM organizations WHERE id = ANY($1)`, [[orgId, otherOrgId]]);
    await tx.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1 OR subject LIKE $2`, [`http:%:key:${keyId}`, `http:%:user:${userId}`]);
  await owner.query(`DELETE FROM idempotency_keys WHERE scope = $1 OR scope = $2`, [`key:${keyId}`, `user:${userId}`]);
  await owner.end();
});

describe('deliverability status', () => {
  it('reports the breaker verdict over the 7-day window, thresholds, warm-up, daily and per-provider rates', async () => {
    const r = await app.inject({ method: 'GET', url: url('/deliverability?days=7'), headers: key });
    expect(r.statusCode).toBe(200);
    const d = r.json();
    expect(d.sendStatus).toBe('warming');
    expect(d.breaker.state).toBe('pause');
    expect(d.breaker.reasons.join(' ')).toMatch(/hard bounce rate/);
    expect(d.thresholds).toMatchObject({ minVolume: 200, bouncePause: 0.04 });
    expect(d.window).toEqual({ sent: 300, hardBounces: 15, complaints: 1, policyBlocks: 0, days: 7, since: null });
    expect(d.warmup).toEqual({ day: 0, dailyCap: 250, sentToday: 300 });
    expect(d.daily).toHaveLength(7);
    expect(d.daily[6]).toMatchObject({ sent: 300, hardBounces: 15, bounceRate: 0.05 });
    expect(d.daily[0]).toMatchObject({ sent: 0, bounceRate: null });
    expect(d.byProvider.gmail).toMatchObject({ sent: 200, hardBounces: 10, bounceRate: 0.05 });
    expect(d.byProvider.all).toBeUndefined();
    expect(d.enforcement).toEqual([]);
    expect(d.capacity).toMatchObject({ reserved: 0, limit: 250, remaining: 250 });
  });

  it('bounds the requested period', async () => {
    const r = await app.inject({ method: 'GET', url: url('/deliverability?days=365'), headers: key });
    expect(r.statusCode).toBe(422);
  });

  it('hides other tenants', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/deliverability`, headers: key });
    expect(r.statusCode).toBe(404);
  });
});

describe('sending domains', () => {
  let domainId = '';

  it('adds a domain with DNS records and never returns the private key', async () => {
    const r = await app.inject({ method: 'POST', url: url('/domains'), headers: key, payload: { domain: `${domain.toUpperCase()}.` } });
    expect(r.statusCode).toBe(201);
    const d = r.json();
    domainId = d.id;
    expect(d).toMatchObject({ domain, status: 'pending', returnPathDomain: `bounce.${domain}`, checks: [], dmarcPresent: false });
    const hosts = d.dnsRecords.map((x: any) => `${x.type} ${x.host}`);
    expect(hosts).toEqual(expect.arrayContaining([
      `TXT ${d.dkimSelector}._domainkey.${domain}`, `TXT bounce.${domain}`, `TXT _dmarc.${domain}`, `MX bounce.${domain}`,
    ]));
    expect(d.dnsRecords.find((x: any) => x.type === 'TXT' && x.host.includes('_domainkey')).value).toMatch(/^v=DKIM1; k=rsa; p=/);
    expect(r.body).not.toMatch(/PRIVATE KEY|private_key|privateKey|sealed/i);

    const job = await one(owner.pool, `SELECT lane, dedupe_key FROM jobs WHERE kind = 'domain.verify' AND brand_id = $1`, [brandId]);
    expect(job).toEqual({ lane: 'maintenance', dedupe_key: domainId });
    const row = await one(owner.pool, `SELECT dkim_private_key_sealed FROM sending_domains WHERE id = $1`, [domainId]);
    expect(row!.dkim_private_key_sealed).toMatch(/^v1:/);

    const list = await app.inject({ method: 'GET', url: url('/domains'), headers: key });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(1);
    expect(list.body).not.toMatch(/PRIVATE KEY|sealed/i);
  });

  it('rejects duplicates (from any tenant) without revealing the owner, public mailbox domains and malformed names', async () => {
    const dup = await app.inject({ method: 'POST', url: url('/domains'), headers: key, payload: { domain } });
    expect(dup.statusCode).toBe(409);
    await owner.query(`INSERT INTO sending_domains (brand_id, domain, dkim_selector, dkim_private_key_sealed, dkim_public_key) VALUES ($1,$2,'s','x','p')`,
      [otherBrandId, `other-${domain}`]);
    const cross = await app.inject({ method: 'POST', url: url('/domains'), headers: key, payload: { domain: `other-${domain}` } });
    expect(cross.statusCode).toBe(409);
    expect(cross.body).not.toContain(otherBrandId);
    expect(cross.body).not.toContain('Other tenant');

    for (const bad of ['gmail.com', 'outlook.com', 'mail.yahoo.com', 'icloud.com']) {
      const r = await app.inject({ method: 'POST', url: url('/domains'), headers: key, payload: { domain: bad } });
      expect(r.statusCode, bad).toBe(422);
      expect(r.json().error.message).toMatch(/public mailbox/);
    }
    for (const bad of ['https://example.com', 'ops@example.com', 'localhost', 'exa mple.com', '-bad.example.com']) {
      const r = await app.inject({ method: 'POST', url: url('/domains'), headers: key, payload: { domain: bad } });
      expect(r.statusCode, bad).toBe(422);
    }
  });

  it('verifies synchronously and returns every check as an array', async () => {
    const r = await app.inject({ method: 'POST', url: url(`/domains/${domainId}/verify`), headers: key });
    expect(r.statusCode).toBe(200);
    const v = r.json();
    expect(v.status).toBe('pending');
    const names = v.checks.map((c: any) => c.name);
    expect(names).toEqual(expect.arrayContaining(['spf', 'dkim', 'dmarc', 'return_path_alignment']));
    for (const c of v.checks) expect(c).toMatchObject({ pass: expect.any(Boolean), detail: expect.any(String) });
    expect(v.checks.find((c: any) => c.name === 'dkim').pass).toBe(false);

    const list = await app.inject({ method: 'GET', url: url('/domains'), headers: key });
    const d = list.json().data[0];
    expect(d.lastCheckedAt).toBeTruthy();
    expect(d.checks.map((c: any) => c.name)).toEqual(names);
  });

  it('cannot verify or delete another tenant\'s domain', async () => {
    const other = await one(owner.pool, `SELECT id FROM sending_domains WHERE brand_id = $1`, [otherBrandId]);
    const v = await app.inject({ method: 'POST', url: url(`/domains/${other!.id}/verify`), headers: key });
    expect(v.statusCode).toBe(404);
    const del = await app.inject({ method: 'DELETE', url: url(`/domains/${other!.id}`), headers: key });
    expect(del.statusCode).toBe(404);
  });

  it('deletes a domain and audits it', async () => {
    const r = await app.inject({ method: 'DELETE', url: url(`/domains/${domainId}`), headers: key });
    expect(r.statusCode).toBe(200);
    const audits = await many(owner.pool, `SELECT action FROM audit_log WHERE brand_id = $1 AND target = $2 ORDER BY id`, [brandId, `domain:${domainId}`]);
    expect(audits.map((a) => a.action)).toEqual(['domain.created', 'domain.deleted']);
  });
});

describe('suppressions', () => {
  it('adds, searches, pages and removes manual suppressions', async () => {
    for (const e of ['alpha1@example.test', 'alpha2@example.test', 'beta@example.test']) {
      const r = await app.inject({ method: 'POST', url: url('/suppressions'), headers: key, payload: { email: e, reason: 'manual' } });
      expect(r.statusCode).toBe(201);
      expect(r.json()).toMatchObject({ email: e, reason: 'manual' });
    }
    const search = await app.inject({ method: 'GET', url: url('/suppressions?q=ALPHA'), headers: key });
    expect(search.json().data.map((s: any) => s.email).sort()).toEqual(['alpha1@example.test', 'alpha2@example.test']);
    const wild = await app.inject({ method: 'GET', url: url('/suppressions?q=%25'), headers: key });
    expect(wild.json().data).toEqual([]);

    const p1 = await app.inject({ method: 'GET', url: url('/suppressions?limit=2'), headers: key });
    expect(p1.json().data).toHaveLength(2);
    expect(p1.json().nextCursor).toBeTruthy();
    expect(p1.json().data[0].cursorTs).toBeUndefined();
    const p2 = await app.inject({ method: 'GET', url: url(`/suppressions?limit=2&cursor=${p1.json().nextCursor}`), headers: key });
    expect(p2.json().data).toHaveLength(1);
    expect(p2.json().nextCursor).toBeNull();
    const all = [...p1.json().data, ...p2.json().data].map((s: any) => s.email).sort();
    expect(all).toEqual(['alpha1@example.test', 'alpha2@example.test', 'beta@example.test']);

    const del = await app.inject({ method: 'DELETE', url: url('/suppressions/beta%40example.test'), headers: key });
    expect(del.statusCode).toBe(200);
    const gone = await app.inject({ method: 'DELETE', url: url('/suppressions/beta%40example.test'), headers: key });
    expect(gone.statusCode).toBe(404);
  });

  it('refuses to lift an unsubscribe (needs fresh consent) and never downgrades it to manual', async () => {
    await owner.query(`INSERT INTO suppressions (brand_id, email, reason) VALUES ($1,'unsub@example.test','unsubscribe')`, [brandId]);
    const add = await app.inject({ method: 'POST', url: url('/suppressions'), headers: key, payload: { email: 'unsub@example.test' } });
    expect(add.json().reason).toBe('unsubscribe');
    const r = await app.inject({ method: 'DELETE', url: url('/suppressions/unsub@example.test'), headers: key });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/fresh consent/);
    expect(await one(owner.pool, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = 'unsub@example.test'`, [brandId])).toEqual({ reason: 'unsubscribe' });
  });

  it('audits suppression changes', async () => {
    const a = await many(owner.pool, `SELECT action FROM audit_log WHERE brand_id = $1 AND action LIKE 'suppression.%'`, [brandId]);
    expect(a.filter((x) => x.action === 'suppression.created').length).toBe(4);
    expect(a.filter((x) => x.action === 'suppression.removed').length).toBe(1);
  });
});

describe('human resume', () => {
  it('refuses API keys even with deliverability:write', async () => {
    await owner.query(`UPDATE brands SET send_status = 'paused', send_status_reason = 'hard bounce rate 5.00% ≥ 4.00%' WHERE id = $1`, [brandId]);
    const r = await app.inject({ method: 'POST', url: url('/deliverability/resume'), headers: key, payload: { reason: 'Removed the purchased list' } });
    expect(r.statusCode).toBe(403);
  });

  it('requires a meaningful reason', async () => {
    const r = await app.inject({ method: 'POST', url: url('/deliverability/resume'), headers: user, payload: { reason: 'ok' } });
    expect(r.statusCode).toBe(422);
  });

  it('resumes a paused brand for an admin user, records evidence, and refuses a second resume', async () => {
    const r = await app.inject({ method: 'POST', url: url('/deliverability/resume'), headers: user, payload: { reason: 'Removed the purchased list imported yesterday' } });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    // No verified domain has finished warm-up, so sending resumes in warm-up.
    expect(body).toMatchObject({ sendStatus: 'warming', previousStatus: 'paused' });
    expect(body.warning).toMatch(/pause threshold/);

    const b = await one(owner.pool, `SELECT send_status, send_status_reason FROM brands WHERE id = $1`, [brandId]);
    expect(b).toMatchObject({ send_status: 'warming', send_status_reason: expect.stringContaining('Removed the purchased list') });
    const e = await one(owner.pool, `SELECT from_status, to_status, actor, reasons, evidence FROM enforcement_actions WHERE brand_id = $1`, [brandId]);
    expect(e).toMatchObject({ from_status: 'paused', to_status: 'warming', actor: `user:${userId}`, reasons: ['Removed the purchased list imported yesterday'] });
    expect(e!.evidence).toMatchObject({ window: '7d', sent: 300, hard: 15 });
    const audit = await one(owner.pool, `SELECT actor FROM audit_log WHERE brand_id = $1 AND action = 'brand.send_status.warming'`, [brandId]);
    expect(audit).toEqual({ actor: `user:${userId}` });

    const again = await app.inject({ method: 'POST', url: url('/deliverability/resume'), headers: user, payload: { reason: 'Trying to resume twice in a row' } });
    expect(again.statusCode).toBe(409);

    const d = (await app.inject({ method: 'GET', url: url('/deliverability'), headers: user })).json();
    expect(d.enforcement).toHaveLength(1);
    expect(d.enforcement[0]).toMatchObject({ fromStatus: 'paused', toStatus: 'warming', actor: `user:${userId}`, reason: 'Removed the purchased list imported yesterday' });
  });

  it('rejects a mutation without the CSRF header', async () => {
    const r = await app.inject({ method: 'POST', url: url('/deliverability/resume'), headers: { cookie: user.cookie }, payload: { reason: 'Missing csrf header here' } });
    expect(r.statusCode).toBe(403);
  });
});
