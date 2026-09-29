import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_DEFAULT_SCOPES, LocalKeyProvider, seal, sha256 } from '@relay/core';
import { Db, one } from '@relay/db';
import { MemoryProvider } from '@relay/mail';
import { prepareCampaign, sendCampaignBatch } from '../../worker/src/campaigns.js';
import type { Ctx } from '../../worker/src/context.js';
import { buildApp } from './main.js';

// Crosses the HTTP boundary (authorization, approval gate, state machine) and then runs the
// worker's real prepare/batch steps against a memory provider, so "scheduled" provably means sent.
const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';
process.env.MAIL_PROVIDER = 'smtp';
delete process.env.RELAY_DEV_SKIP_DNS;

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const worker = new Db(process.env.DATABASE_URL_WORKER, 4);
const keys = new LocalKeyProvider(process.env.RELAY_MASTER_KEY);
const orgId = randomUUID();
const brandId = randomUUID();
const otherBrandId = randomUUID();
const userId = randomUUID();
const keyId = randomUUID();
const tag = brandId.slice(0, 8);
const domain = `camp-${tag}.example.test`;
const memberEmail = `member-${tag}@example.test`;
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const sessionToken = `sess-${randomUUID()}`;
const csrf = `csrf-${randomUUID()}`;
let app: Awaited<ReturnType<typeof buildApp>>['app'];
let templateId: string;
let listId: string;
let otherListId: string;

const asKey = { authorization: `Bearer ${apiKey}` };
const asUser = { cookie: `relay_session=${sessionToken}`, 'x-relay-csrf': csrf };
const url = (p = '') => `/v1/brands/${brandId}/campaigns${p}`;

const mail = new MemoryProvider();
const wctx = {
  cfg: {
    signingKey: process.env.RELAY_SIGNING_KEY, trackingUrl: 'http://localhost:4000', webUrl: 'http://localhost:3000', feedbackIdSender: 'relay',
    mail: { MAIL_PROVIDER: 'smtp' }, platformDailySendLimit: 100_000, defaultBrandDailySendLimit: 10_000, maxBrandDailySendLimit: 50_000,
  },
  db: worker, mail, keys, now: () => new Date(),
  log: { info() {}, warn() {}, error() {}, debug() {} },
} as unknown as Ctx;

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Campaigns integration test')`, [orgId]);
  await owner.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, memberEmail]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'marketer')`, [orgId, userId]);
  await owner.query(`INSERT INTO sessions (id, user_id, csrf_token, mfa_passed, expires_at) VALUES ($1,$2,$3,true, now() + interval '1 day')`, [sha256(sessionToken), userId, csrf]);
  await owner.query(
    `INSERT INTO brands (id, org_id, name, slug, postal_address, default_from_name, default_from_email) VALUES ($1,$2,'Campaign test',$3,'1 Main Street, Springfield','Camp',$4)`,
    [brandId, orgId, `camp-${tag}`, `news@${domain}`]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Other brand',$3)`, [otherBrandId, orgId, `camp-other-${tag}`]);
  templateId = (await one(owner.pool,
    `INSERT INTO templates (brand_id, name, format, source) VALUES ($1, 'Launch', 'html', $2) RETURNING id`,
    [brandId, '<html><body><p>Hello {{ profile.first_name | default: "there" }}, our new collection is here and ready for you.</p><a href="https://shop.example.test/new">Shop now</a><p>{{ brand.postal_address }}</p><a href="{{ unsubscribe_url }}">Unsubscribe</a></body></html>']))!.id;
  // Production template creation writes an immutable v1 row. The campaign pins that row when it
  // is approved, so this direct SQL fixture must model the same invariant.
  await owner.query(
    `INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source)
     SELECT id, brand_id, version, format, source, text_source FROM templates WHERE id = $1`, [templateId]);
  listId = (await one(owner.pool, `INSERT INTO lists (brand_id, name) VALUES ($1, 'Newsletter') RETURNING id`, [brandId]))!.id;
  otherListId = (await one(owner.pool, `INSERT INTO lists (brand_id, name) VALUES ($1, 'Other') RETURNING id`, [otherBrandId]))!.id;
  const people: [string, string][] = [
    ['a', 'subscribed'], ['b', 'subscribed'], ['c', 'subscribed'], ['d', 'never_subscribed'], ['e', 'subscribed'],
  ];
  for (const [who, consent] of people) {
    const p = await one(owner.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,$3) RETURNING id`, [brandId, `${who}-${tag}@example.test`, consent]);
    await owner.query(`INSERT INTO list_members (brand_id, list_id, profile_id) VALUES ($1,$2,$3)`, [brandId, listId, p!.id]);
  }
  await owner.query(`INSERT INTO suppressions (brand_id, email, reason) VALUES ($1, $2, 'unsubscribe')`, [brandId, `e-${tag}@example.test`]);
  await owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'Agent key',$3,$4,$5,true)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), AGENT_DEFAULT_SCOPES]);
  ({ app } = await buildApp());
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1::uuid[])`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1::uuid[]) OR org_id = $2`, [[brandId, otherBrandId], orgId]);
    await tx.query(`DELETE FROM events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM daily_send_capacity WHERE scope = $1`, [`brand:${brandId}`]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await tx.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1 OR subject LIKE $2`, [`http:%:key:${keyId}`, `http:%:user:${userId}`]);
  await Promise.all([owner.end(), worker.end()]);
});

describe('campaigns HTTP lifecycle', () => {
  let id: string;

  it('validates ownership of template and audience on create', async () => {
    const base = { name: 'Launch', templateId, subject: 'New drop', audience: { include: [{ type: 'list', id: listId }], exclude: [] } };
    const badTemplate = await app.inject({ method: 'POST', url: url(), headers: asKey, payload: { ...base, templateId: randomUUID() } });
    expect(badTemplate.statusCode).toBe(422);
    const crossTenant = await app.inject({ method: 'POST', url: url(), headers: asKey, payload: { ...base, audience: { include: [{ type: 'list', id: otherListId }], exclude: [] } } });
    expect(crossTenant.statusCode).toBe(422);
    const badHoldout = await app.inject({ method: 'POST', url: url(), headers: asKey, payload: { ...base, holdoutPercent: 60 } });
    expect(badHoldout.statusCode).toBe(422);

    const res = await app.inject({ method: 'POST', url: url(), headers: asKey, payload: base });
    expect(res.statusCode).toBe(201);
    const c = res.json();
    expect(c).toMatchObject({ name: 'Launch', status: 'draft', templateId, subject: 'New drop', holdoutPercent: 0, smartSendingHours: 16, sendAt: null, sentAt: null });
    expect(c.audience.include).toEqual([{ type: 'list', id: listId }]);
    id = c.id;

    const list = await app.inject({ method: 'GET', url: url('?status=draft'), headers: asKey });
    expect(list.json().data.map((x: any) => x.id)).toContain(id);
    const none = await app.inject({ method: 'GET', url: url('?status=sent'), headers: asKey });
    expect(none.json().data).toEqual([]);
    const patched = await app.inject({ method: 'PATCH', url: url(`/${id}`), headers: asKey, payload: { subject: 'New drop, {{ profile.first_name | default: "friend" }}', preheader: 'Fresh' } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ preheader: 'Fresh', version: 2 });
  });

  it('pages the campaign list with a cursor', async () => {
    const extra = await app.inject({ method: 'POST', url: url(), headers: asKey, payload: { name: 'Paging draft' } });
    expect(extra.statusCode).toBe(201);
    const p1 = await app.inject({ method: 'GET', url: url('?limit=1'), headers: asKey });
    expect(p1.json().data).toHaveLength(1);
    expect(p1.json().nextCursor).toBeTruthy();
    const p2 = await app.inject({ method: 'GET', url: url(`?limit=1&cursor=${p1.json().nextCursor}`), headers: asKey });
    expect(p2.json().data).toHaveLength(1);
    expect(p2.json().data[0].id).not.toBe(p1.json().data[0].id);
    const del = await app.inject({ method: 'DELETE', url: url(`/${extra.json().id}`), headers: asKey });
    expect(del.statusCode).toBe(200);
  });

  it('preflight blocks an unapproved brand without a sending domain', async () => {
    const res = await app.inject({ method: 'POST', url: url(`/${id}/preflight`), headers: asKey });
    expect(res.statusCode).toBe(200);
    const p = res.json();
    expect(p).toMatchObject({ audienceSize: 5, suppressed: 1, notSubscribed: 1, estimatedSends: 3 });
    expect(p.blocking.join('\n')).toMatch(/review is pending/);
    expect(p.blocking.join('\n')).toMatch(/not a sending domain/);
    expect(p.checks.find((c: any) => c.name === 'content_lint').pass).toBe(true);

    const sched = await app.inject({ method: 'POST', url: url(`/${id}/schedule`), headers: asKey, payload: {} });
    expect(sched.statusCode).toBe(422);
    expect(sched.json().error.code).toBe('preflight_failed');
  });

  it('routes a key without campaigns:send through human approval', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    await owner.query(`UPDATE brands SET review_status = 'approved' WHERE id = $1`, [brandId]);
    await owner.query(
      `INSERT INTO sending_domains (brand_id, domain, dkim_selector, dkim_private_key_sealed, dkim_public_key, status, last_check, warmup_started_at)
       VALUES ($1,$2,'relay',$3,'p=test','verified','{"dmarcPresent":true}', now())`, [brandId, domain, await seal(keys, privateKey)]);

    const pf = (await app.inject({ method: 'POST', url: url(`/${id}/preflight`), headers: asKey })).json();
    expect(pf.blocking).toEqual([]);

    const past = await app.inject({ method: 'POST', url: url(`/${id}/schedule`), headers: asKey, payload: { sendAt: new Date(Date.now() - 60_000).toISOString() } });
    expect(past.statusCode).toBe(422);
    const tooFar = await app.inject({ method: 'POST', url: url(`/${id}/schedule`), headers: asKey, payload: { sendAt: new Date(Date.now() + 400 * 86_400_000).toISOString() } });
    expect(tooFar.statusCode).toBe(422);

    const sched = await app.inject({ method: 'POST', url: url(`/${id}/schedule`), headers: asKey, payload: {} });
    expect(sched.statusCode).toBe(200);
    expect(sched.json()).toMatchObject({ status: 'pending_approval', requestedBy: `agent:${keyId}` });
    expect(await one(owner.pool, `SELECT 1 FROM jobs WHERE kind = 'campaign.prepare' AND dedupe_key = $1`, [id])).toBeNull();

    expect((await app.inject({ method: 'PATCH', url: url(`/${id}`), headers: asKey, payload: { name: 'x' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: url(`/${id}`), headers: asKey })).statusCode).toBe(409);

    const keyApprove = await app.inject({ method: 'POST', url: url(`/${id}/approve`), headers: asKey });
    expect(keyApprove.statusCode).toBe(403);

    const approve = await app.inject({ method: 'POST', url: url(`/${id}/approve`), headers: asUser });
    expect(approve.statusCode).toBe(200);
    expect(approve.json()).toMatchObject({ status: 'scheduled', approvedBy: userId });
    expect(approve.json().sendAt).toBeTruthy();
    expect(await one(owner.pool, `SELECT 1 FROM jobs WHERE kind = 'campaign.prepare' AND dedupe_key = $1`, [id])).not.toBeNull();
    const audit = await one(owner.pool, `SELECT actor FROM audit_log WHERE brand_id = $1 AND action = 'campaign.approved'`, [brandId]);
    expect(audit?.actor).toBe(`user:${userId}`);
  });

  it('enforces pause/resume transitions and permissions', async () => {
    const pause = await app.inject({ method: 'POST', url: url(`/${id}/pause`), headers: asKey });
    expect(pause.json()).toMatchObject({ status: 'paused' });
    expect((await app.inject({ method: 'POST', url: url(`/${id}/pause`), headers: asKey })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: url(`/${id}/resume`), headers: asKey })).statusCode).toBe(403);
    const resume = await app.inject({ method: 'POST', url: url(`/${id}/resume`), headers: asUser });
    // Not prepared yet, so it goes back to the scheduler rather than straight to sending.
    expect(resume.json()).toMatchObject({ status: 'scheduled' });
  });

  it('only test-sends to org members', async () => {
    const outsider = await app.inject({ method: 'POST', url: url(`/${id}/test-send`), headers: asKey, payload: { emails: ['stranger@example.test'] } });
    expect(outsider.statusCode).toBe(403);
    expect(outsider.json().error.message).toMatch(/stranger@example.test/);
    const tooMany = await app.inject({ method: 'POST', url: url(`/${id}/test-send`), headers: asKey, payload: { emails: Array.from({ length: 6 }, (_, i) => `m${i}@example.test`) } });
    expect(tooMany.statusCode).toBe(422);
    const ok = await app.inject({ method: 'POST', url: url(`/${id}/test-send`), headers: asKey, payload: { emails: [memberEmail.toUpperCase()] } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ queued: 1 });
    const job = await one(owner.pool, `SELECT payload FROM jobs WHERE brand_id = $1 AND kind = 'message.test'`, [brandId]);
    expect(job!.payload).toMatchObject({ templateId, campaignId: id, subject: expect.stringContaining('New drop') });
  });

  it('sends through the worker and reports the results', async () => {
    // The snapshot takes every subscribed profile; the suppressed one is skipped (with its reason) at send time.
    await prepareCampaign(wctx, brandId, id);
    const prepared = await one(worker.pool, `SELECT status, recipient_count FROM campaigns WHERE id = $1`, [id]);
    expect(prepared).toMatchObject({ status: 'sending', recipient_count: 4 });
    await sendCampaignBatch(wctx, brandId, id, 0);
    expect(mail.sent).toHaveLength(3);
    const done = (await app.inject({ method: 'GET', url: url(`/${id}`), headers: asKey })).json();
    expect(done.status).toBe('sent');
    expect(done.sentAt).toBeTruthy();

    const msg = await one(worker.pool, `SELECT id, brand_id FROM messages WHERE campaign_id = $1 AND status = 'sent' LIMIT 1`, [id]);
    await owner.query(`INSERT INTO message_events (brand_id, message_id, type, detail) VALUES ($1,$2,'click','{"url":"https://shop.example.test/new"}'), ($1,$2,'open','{}')`, [brandId, msg!.id]);
    await owner.query(`INSERT INTO message_events (brand_id, message_id, type, machine, detail) VALUES ($1,$2,'click',true,'{"url":"https://shop.example.test/new"}')`, [brandId, msg!.id]);

    const res = await app.inject({ method: 'GET', url: url(`/${id}/report`), headers: asKey });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      recipients: 4, sent: 3, skipped: { suppressed: 1 }, delivered: 0, hardBounces: 0, softBounces: 0, complaints: 0, unsubscribes: 0,
      humanOpens: 1, machineOpens: 0, humanClicks: 1, botClicks: 1, uniqueHumanClickers: 1, revenue: 0, orders: 0, currency: 'USD',
      holdout: null, lift: null, linkClicks: [{ url: 'https://shop.example.test/new', humanClicks: 1, botClicks: 1 }],
    });
    expect((await app.inject({ method: 'POST', url: url(`/${id}/cancel`), headers: asUser })).statusCode).toBe(409);
  });

  it('schedules for later with send permission and cancels', async () => {
    const c = (await app.inject({ method: 'POST', url: url(), headers: asUser, payload: {
      name: 'Later', templateId, subject: 'Soon', audience: { include: [{ type: 'list', id: listId }], exclude: [] }, holdoutPercent: 10,
    } })).json();
    const sendAt = new Date(Date.now() + 86_400_000).toISOString();
    const sched = await app.inject({ method: 'POST', url: url(`/${c.id}/schedule`), headers: asUser, payload: { sendAt } });
    expect(sched.statusCode).toBe(200);
    expect(sched.json()).toMatchObject({ status: 'scheduled', holdoutPercent: 10 });
    expect(new Date(sched.json().sendAt).toISOString()).toBe(sendAt);
    // A future send is left to the scheduler.
    expect(await one(owner.pool, `SELECT 1 FROM jobs WHERE kind = 'campaign.prepare' AND dedupe_key = $1`, [c.id])).toBeNull();
    expect((await app.inject({ method: 'POST', url: url(`/${c.id}/approve`), headers: asUser })).statusCode).toBe(409);
    // Default agent keys may pause but never cancel: cancelling discards a human's scheduling decision.
    const agentCancel = await app.inject({ method: 'POST', url: url(`/${c.id}/cancel`), headers: asKey });
    expect(agentCancel.statusCode).toBe(403);
    expect(agentCancel.json().error.message).toMatch(/campaigns:send/);
    const cancel = await app.inject({ method: 'POST', url: url(`/${c.id}/cancel`), headers: asUser });
    expect(cancel.json()).toMatchObject({ status: 'cancelled' });
    const report = (await app.inject({ method: 'GET', url: url(`/${c.id}/report`), headers: asKey })).json();
    expect(report).toMatchObject({ recipients: 0, sent: 0, holdout: null, lift: null });
  });

  it('measures holdout conversions from orders in the attribution window', async () => {
    const c = await one(owner.pool,
      `INSERT INTO campaigns (brand_id, name, status, template_id, subject, holdout_percent, send_started_at, send_finished_at)
       VALUES ($1, 'Holdout', 'sent', $2, 'Hi', 50, now() - interval '1 hour', now()) RETURNING id`, [brandId, templateId]);
    const ps = await owner.query(`SELECT id FROM profiles WHERE brand_id = $1 ORDER BY email LIMIT 3`, [brandId]);
    const [h1, h2, t1] = ps.rows.map((r) => r.id);
    await owner.query(`INSERT INTO campaign_recipients (campaign_id, brand_id, profile_id, batch, holdout, status) VALUES ($1,$2,$3,0,true,'done'), ($1,$2,$4,0,true,'done'), ($1,$2,$5,0,false,'done')`,
      [c!.id, brandId, h1, h2, t1]);
    // One holdout order inside the window, one long after it (not counted).
    await owner.query(`INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, source_updated_at) VALUES
      ($1, $2, $3, now(), 'USD', 40, now()), ($1, $4, $5, now() + interval '10 days', 'USD', 40, now())`, [brandId, `o1-${tag}`, h1, `o2-${tag}`, h2]);
    const r = (await app.inject({ method: 'GET', url: url(`/${c!.id}/report`), headers: asKey })).json();
    expect(r).toMatchObject({ recipients: 1, holdout: { n: 2, converted: 1 }, lift: null });
  });

  it('hides campaigns from other brands', async () => {
    const other = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/campaigns`, headers: asKey });
    expect(other.statusCode).toBe(404);
    const foreign = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/campaigns/${id}`, headers: asUser });
    expect(foreign.statusCode).toBe(404);
  });
});
