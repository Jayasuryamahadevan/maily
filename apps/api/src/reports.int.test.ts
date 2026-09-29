import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { monthKey, sha256 } from '@relay/core';
import { Db, one } from '@relay/db';
import { runExport } from '../../worker/src/exports.js';
import type { Ctx } from '../../worker/src/context.js';
import { buildApp } from './main.js';

// Reports, billing, exports and audit across the real HTTP boundary, RLS-enforced app role,
// the transactional outbox and the worker's export writer.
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
const worker = new Db(process.env.DATABASE_URL_WORKER, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const otherBrandId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const memberEmail = `reports-member-${memberId.slice(0, 8)}@example.test`;
const outsiderEmail = `reports-outsider-${outsiderId.slice(0, 8)}@example.test`;

const mkKey = (id: string) => `rk_live_${id.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const fullKeyId = randomUUID();
const limitedKeyId = randomUUID();
const agentKeyId = randomUUID();
const fullKey = mkKey(fullKeyId);
const limitedKey = mkKey(limitedKeyId);
const auth = (k: string) => ({ authorization: `Bearer ${k}` });

let exportDir: string;
let app: Awaited<ReturnType<typeof buildApp>>['app'];
const HOUR = 3_600_000;
const now = Date.now();
const at = (msAgo: number) => new Date(now - msAgo);

async function profile(email: string) {
  return (await one(owner.pool, `INSERT INTO profiles (brand_id, email, email_consent) VALUES ($1,$2,'subscribed') RETURNING id`, [brandId, email]))!.id as string;
}
async function message(profileId: string, sentAgo: number) {
  return (await one(owner.pool,
    `INSERT INTO messages (brand_id, profile_id, idempotency_key, status, decision, created_at, sent_at)
     VALUES ($1,$2,$3,'delivered','{}',$4,$4) RETURNING id`, [brandId, profileId, randomUUID(), at(sentAgo)]))!.id as string;
}
async function event(messageId: string, type: 'open' | 'click', ago: number, machine = false) {
  await owner.query(`INSERT INTO message_events (brand_id, message_id, type, machine, at) VALUES ($1,$2,$3,$4,$5)`, [brandId, messageId, type, machine, at(ago)]);
}
async function order(externalId: string, profileId: string | null, placedAgo: number, total: number, refunded = 0, status = 'paid') {
  await owner.query(
    `INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, refunded, status, source_updated_at)
     VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,now())`, [brandId, externalId, profileId, at(placedAgo), total, refunded, status]);
}

beforeAll(async () => {
  exportDir = await mkdtemp(join(tmpdir(), 'relay-exports-'));
  process.env.EXPORT_DIR = exportDir;

  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Reports integration test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug, currency) VALUES ($1,$2,'Reports test',$3,'USD'), ($4,$2,'Reports other',$5,'USD')`,
    [brandId, orgId, `reports-${brandId.slice(0, 8)}`, otherBrandId, `reports-${otherBrandId.slice(0, 8)}`]);
  await owner.query(`INSERT INTO users (id, email) VALUES ($1,$2), ($3,$4)`, [memberId, memberEmail, outsiderId, outsiderEmail]);
  await owner.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'admin')`, [orgId, memberId]);
  for (const [id, scopes, isAgent] of [
    [fullKeyId, ['reports:read', 'data:export', 'settings:read'], false],
    [limitedKeyId, ['reports:read', 'settings:read'], false],
    [agentKeyId, ['reports:read'], true],
  ] as const) {
    await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, brandId, isAgent ? 'Copilot' : `Key ${id.slice(0, 4)}`, `rk_live_${id.slice(0, 8)}`, sha256(mkKey(id)), scopes, isAgent]);
  }

  // Attribution fixtures (see expectations in the attribution test).
  const p1 = await profile('p1@example.test');
  const p2 = await profile('p2@example.test');
  const p3 = await profile('p3@example.test');
  const p4 = await profile('p4@example.test');
  const m1 = await message(p1, 60 * HOUR);
  await event(m1, 'click', 50 * HOUR); // human click 49h before O1 → 3d/5d, not 1d
  const m2 = await message(p2, 20 * HOUR);
  await event(m2, 'open', 12 * HOUR, true); // machine open only → raw-open model only
  const m3 = await message(p3, 5 * HOUR);
  await event(m3, 'click', 5 * HOUR); // human click 2h before O3 → every model
  const m4 = await message(p4, 40 * HOUR);
  await event(m4, 'open', 34 * HOUR); // human open 30h before O4 → click-or-open and raw only
  await order('O1', p1, 1 * HOUR, 100);
  await order('O2', p2, 2 * HOUR, 50);
  await order('O3', p3, 3 * HOUR, 30, 10);
  await order('O4', p4, 4 * HOUR, 40);
  await order('O5', null, 5 * HOUR, 70);
  await order('O6', p1, 6 * HOUR, 999, 0, 'cancelled');
  await order('OLD', p1, 90 * 24 * HOUR, 5000);

  // Overview fixtures.
  const day = (n: number) => new Date(now - n * 24 * HOUR).toISOString().slice(0, 10);
  await owner.query(
    `INSERT INTO deliverability_daily (brand_id, day, provider, sent, delivered, human_clicks, bot_clicks, unsubscribes, complaints, human_opens, machine_opens) VALUES
       ($1,$2,'all',100,95,10,3,2,1,20,30), ($1,$2,'gmail',60,58,6,1,1,0,10,10), ($1,$3,'all',50,50,0,0,0,0,0,0), ($1,$4,'all',1000,1000,0,0,0,0,0,0)`,
    [brandId, day(0), day(5), day(40)]);
  await owner.query(
    `INSERT INTO attributions (brand_id, order_external_id, model, amount, currency, reason, order_at) VALUES
       ($1,'O1','{}',100,'USD','test',$2), ($1,'OLD','{}',500,'USD','test',$3)`, [brandId, at(1 * HOUR), at(60 * 24 * HOUR)]);

  // Billing fixtures.
  const period = monthKey(new Date());
  await owner.query(`INSERT INTO billing_usage (brand_id, period, profile_id) VALUES ($1,$2,$3), ($1,$2,$4), ($1,$2,$5), ($1,'2000-01',$3)`, [brandId, period, p1, p2, p3]);

  // Audit fixtures, oldest first.
  for (const actor of [`user:${memberId}`, `user:${outsiderId}`, `agent:${agentKeyId}`, 'system:scheduler', `staff:${outsiderId}`]) {
    await owner.query(`INSERT INTO audit_log (org_id, brand_id, actor, action, detail) VALUES ($1,$2,$3,'test.seeded',$4)`, [orgId, brandId, actor, JSON.stringify({ some_key: 1 })]);
  }
  await owner.query(`INSERT INTO audit_log (org_id, brand_id, actor, action) VALUES ($1,$2,'system:x','other.brand')`, [orgId, otherBrandId]);

  ({ app } = await buildApp());
});

afterAll(async () => {
  await app?.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1::uuid[])`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1::uuid[]) OR org_id = $2`, [[brandId, otherBrandId], orgId]);
    await tx.query(`DELETE FROM message_events WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM messages WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await tx.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[memberId, outsiderId]]);
  });
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE ANY($1)`, [[fullKeyId, limitedKeyId, agentKeyId].map((k) => `http:%:key:${k}`)]);
  await Promise.all([owner.end(), worker.end()]);
  if (exportDir) await rm(exportDir, { recursive: true, force: true });
});

describe('reports', () => {
  it('overview returns window totals and a zero-filled daily series', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/overview?days=30`, headers: auth(fullKey) });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.days).toBe(30);
    expect(body.currency).toBe('USD');
    expect(body.daily).toHaveLength(30);
    expect(body.daily[29].date).toBe(new Date().toISOString().slice(0, 10));
    expect(body.totals).toMatchObject({
      sent: 150, delivered: 145, humanClicks: 10, botClicks: 3, unsubscribes: 2, complaints: 1,
      humanOpens: 20, machineOpens: 30, revenue: 100, orders: 1,
    });
    expect(body.daily.filter((d: any) => d.sent === 0)).toHaveLength(28);

    const week = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/overview?days=7`, headers: auth(fullKey) });
    expect(week.json().daily).toHaveLength(7);
    const bad = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/overview?days=400`, headers: auth(fullKey) });
    expect(bad.statusCode).toBe(422);
  });

  it('attribution compares models side by side against Shopify order truth', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/attribution?days=30`, headers: auth(fullKey) });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    const m = Object.fromEntries(body.models.map((x: any) => [x.key, x]));
    expect(m.human_click_1d).toMatchObject({ revenue: 20, orders: 1 });
    expect(m.human_click_3d).toMatchObject({ revenue: 120, orders: 2, isDefault: true });
    expect(m.human_click_5d).toMatchObject({ revenue: 120, orders: 2, isDefault: false });
    expect(m.human_click_or_open_5d).toMatchObject({ revenue: 160, orders: 3 });
    expect(m.raw_open_5d).toMatchObject({ revenue: 210, orders: 4, isIndustryDefault: true, humanOnly: false });
    expect(body.models.filter((x: any) => x.isDefault)).toHaveLength(1);
    expect(body.shopifyTruth).toEqual({ revenue: 280, orders: 5 });
    expect(body.capped).toBe(false);
  });

  it('adds the brand’s own model when it is not one of the comparison models', async () => {
    await owner.query(`UPDATE brands SET settings = settings || '{"attribution":{"touch":"click","windowHours":48}}' WHERE id = $1`, [brandId]);
    try {
      const body = (await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/attribution?days=30`, headers: auth(fullKey) })).json();
      const mine = body.models.filter((x: any) => x.isDefault);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ key: 'brand_click_48h', windowHours: 48, revenue: 20, orders: 1 });
    } finally {
      await owner.query(`UPDATE brands SET settings = settings - 'attribution' WHERE id = $1`, [brandId]);
    }
  });

  it('shopifyTruth is null for a brand without orders', async () => {
    const k = randomUUID();
    await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes) VALUES ($1,$2,'o2',$3,$4,$5)`,
      [k, otherBrandId, `rk_live_${k.slice(0, 8)}`, sha256(mkKey(k)), ['reports:read']]);
    const body = (await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/reports/attribution`, headers: auth(mkKey(k)) })).json();
    expect(body.shopifyTruth).toBeNull();
    expect(body.models.every((x: any) => x.revenue === 0 && x.orders === 0)).toBe(true);
    await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${k}`]);
  });

  it('billing usage counts this month’s messaged profiles with a forecast', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/billing/usage`, headers: auth(fullKey) });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.period).toBe(monthKey(new Date()));
    expect(body.messagedProfiles).toBe(3);
    expect(body.forecast).toMatchObject({ messagedSoFar: 3, currentTier: { name: 'Starter' } });
  });
});

describe('exports', () => {
  let exportId: string;

  it('creates, runs in the worker, and downloads a CSV with attachment headers', async () => {
    const create = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/exports`, headers: auth(fullKey), payload: { kind: 'profiles' } });
    expect(create.statusCode).toBe(201);
    const ex = create.json();
    exportId = ex.id;
    expect(ex).toMatchObject({ kind: 'profiles', status: 'pending', sizeBytes: null });

    const job = await one(worker.pool, `SELECT lane FROM jobs WHERE kind = 'export.run' AND dedupe_key = $1`, [exportId]);
    expect(job?.lane).toBe('bulk');
    const row = await one(worker.pool, `SELECT requested_by FROM exports WHERE id = $1`, [exportId]);
    expect(row?.requested_by).toBe(`apikey:${fullKeyId}`);

    const notReady = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports/${exportId}/download`, headers: auth(fullKey) });
    expect(notReady.statusCode).toBe(404);

    await runExport({ db: worker, cfg: { exportDir } } as unknown as Ctx, brandId, exportId);

    const status = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports/${exportId}`, headers: auth(fullKey) });
    expect(status.json()).toMatchObject({ id: exportId, status: 'ready', rowCount: 4, error: null });
    expect(status.json().sizeBytes).toBeGreaterThan(0);

    const list = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports`, headers: auth(fullKey) });
    expect(list.json().data.map((x: any) => x.id)).toContain(exportId);

    const dl = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports/${exportId}/download`, headers: auth(fullKey) });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toMatch(/^text\/csv/);
    expect(dl.headers['content-disposition']).toMatch(/^attachment; filename="relay-profiles-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(dl.headers['cache-control']).toContain('no-store');
    expect(dl.body.split('\n')[0]).toMatch(/^id,email,/);
    expect(dl.body).toContain('p3@example.test');
    expect(Number(dl.headers['content-length'])).toBe(status.json().sizeBytes);

    const audited = await one(owner.pool, `SELECT count(*)::int AS n FROM audit_log WHERE brand_id = $1 AND target = $2 AND action IN ('export.requested','export.downloaded')`, [brandId, `export:${exportId}`]);
    expect(audited?.n).toBe(2);
  });

  it('never serves another brand’s export or a file outside the export directory', async () => {
    const otherId = randomUUID();
    await mkdir(join(exportDir, otherBrandId), { recursive: true });
    await writeFile(join(exportDir, otherBrandId, `${otherId}.csv`), 'id,email\nx,secret@example.test\n');
    await owner.query(`INSERT INTO exports (id, brand_id, kind, status, file_path, row_count, completed_at) VALUES ($1,$2,'profiles','done',$3,1,now())`,
      [otherId, otherBrandId, join(exportDir, otherBrandId, `${otherId}.csv`)]);
    const viaMine = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports/${otherId}/download`, headers: auth(fullKey) });
    expect(viaMine.statusCode).toBe(404);
    const viaOther = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/exports/${otherId}/download`, headers: auth(fullKey) });
    expect(viaOther.statusCode).toBe(404);

    // A row in THIS brand pointing outside EXPORT_DIR/<brand> (or at another brand's file) is refused.
    for (const path of ['/etc/passwd', join(exportDir, otherBrandId, `${otherId}.csv`), `${exportDir}/${brandId}/../${otherBrandId}/${otherId}.csv`]) {
      const evil = randomUUID();
      await owner.query(`INSERT INTO exports (id, brand_id, kind, status, file_path, completed_at) VALUES ($1,$2,'profiles','done',$3,now())`, [evil, brandId, path]);
      const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports/${evil}/download`, headers: auth(fullKey) });
      expect(r.statusCode).toBe(404);
      expect(r.body).not.toContain('secret@example.test');
      await owner.query(`DELETE FROM exports WHERE id = $1`, [evil]);
    }
  });

  it('requires data:export and limits concurrent pending exports', async () => {
    const denied = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/exports`, headers: auth(limitedKey), payload: { kind: 'full' } });
    expect(denied.statusCode).toBe(403);
    const deniedDl = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/exports/${exportId}/download`, headers: auth(limitedKey) });
    expect(deniedDl.statusCode).toBe(403);
    const badKind = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/exports`, headers: auth(fullKey), payload: { kind: 'secrets' } });
    expect(badKind.statusCode).toBe(422);

    for (let i = 0; i < 3; i++) {
      const r = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/exports`, headers: auth(fullKey), payload: { kind: 'events' } });
      expect(r.statusCode).toBe(201);
    }
    const tooMany = await app.inject({ method: 'POST', url: `/v1/brands/${brandId}/exports`, headers: auth(fullKey), payload: { kind: 'events' } });
    expect(tooMany.statusCode).toBe(429);
    expect(tooMany.json().error.code).toBe('too_many_exports');
  });
});

describe('audit log', () => {
  it('pages newest first with a keyset cursor and parses actors', async () => {
    const seen: any[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const query: Record<string, string> = cursor ? { limit: '2', cursor } : { limit: '2' };
      const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/audit`, query, headers: auth(fullKey) });
      expect(r.statusCode).toBe(200);
      const body: { data: any[]; nextCursor: string | null } = r.json();
      expect(body.data.length).toBeLessThanOrEqual(2);
      seen.push(...body.data);
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    const ids = seen.map((e) => Number(e.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    expect(seen.some((e) => e.action === 'other.brand')).toBe(false);

    const seeded = seen.filter((e) => e.action === 'test.seeded').reverse();
    expect(seeded.map((e) => e.actor)).toEqual([
      { type: 'user', id: memberId, isAgent: false, label: memberEmail, raw: `user:${memberId}` },
      { type: 'user', id: outsiderId, isAgent: false, label: 'Former member', raw: `user:${outsiderId}` },
      { type: 'agent', id: agentKeyId, isAgent: true, label: 'Copilot (agent key)', raw: `agent:${agentKeyId}` },
      { type: 'system', id: 'scheduler', isAgent: false, label: 'System · scheduler', raw: 'system:scheduler' },
      { type: 'staff', id: outsiderId, isAgent: false, label: 'Relay support', raw: `staff:${outsiderId}` },
    ]);
    expect(JSON.stringify(seen)).not.toContain(outsiderEmail);
    expect(seeded[0].details).toEqual({ some_key: 1 });
    expect(seen.some((e) => e.action === 'export.downloaded' && e.actor.type === 'api_key')).toBe(true);
  });

  it('filters by actor type and action prefix, and rejects bad cursors', async () => {
    const agents = (await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/audit?actorType=agent`, headers: auth(fullKey) })).json();
    expect(agents.data).toHaveLength(1);
    expect(agents.data[0].actor.isAgent).toBe(true);
    const exportsOnly = (await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/audit?action=export.`, headers: auth(fullKey) })).json();
    expect(exportsOnly.data.length).toBeGreaterThan(0);
    expect(exportsOnly.data.every((e: any) => e.action.startsWith('export.'))).toBe(true);
    const bad = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/audit?cursor=${Buffer.from('1 OR 1=1').toString('base64url')}`, headers: auth(fullKey) });
    expect(bad.statusCode).toBe(422);
  });
});

describe('analytics dashboard', () => {
  const campaignId = randomUUID();
  const today = () => new Date().toISOString().slice(0, 10);
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * HOUR).toISOString().slice(0, 10);

  beforeAll(async () => {
    const p1 = (await one(owner.pool, `SELECT id FROM profiles WHERE brand_id = $1 AND email = 'p1@example.test'`, [brandId]))!.id;
    await owner.query(`UPDATE profiles SET consent_at = now() - interval '1 hour' WHERE id = $1`, [p1]);
    await owner.query(`INSERT INTO campaigns (id, brand_id, name, status) VALUES ($1,$2,'Launch','sent')`, [campaignId, brandId]);
    const msg = (status: string, extra: { campaign?: string; reason?: string; error?: string } = {}) => owner.query(
      `INSERT INTO messages (brand_id, profile_id, campaign_id, idempotency_key, status, decision, skip_reason, error, created_at)
       VALUES ($1,$2,$3,$4,$5,'{}',$6,$7, now() - interval '2 hours')`,
      [brandId, p1, extra.campaign ?? null, randomUUID(), status, extra.reason ?? null, extra.error ?? null]);
    await msg('sent', { campaign: campaignId });
    await msg('skipped', { campaign: campaignId, reason: 'suppressed' });
    await msg('deferred', { reason: 'quiet_hours' });
    await msg('failed', { error: 'ambiguous: worker stopped mid-send; not retried to avoid duplicates' });
    await owner.query(
      `INSERT INTO attributions (brand_id, order_external_id, campaign_id, model, amount, currency, reason, order_at)
       VALUES ($1,'O3',$2,'{}',20,'USD','test', now() - interval '3 hours')`, [brandId, campaignId]);
  });

  it('returns current vs previous KPIs, rates, a zero-filled series and the channel split', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/dashboard?days=30`, headers: auth(fullKey) });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.range).toEqual({ from: daysAgo(29), to: today(), days: 30 });
    expect(b.previousRange).toEqual({ from: daysAgo(59), to: daysAgo(30), days: 30 });
    expect(b.daily).toHaveLength(30);
    expect(b.daily[29].date).toBe(today());
    expect(b.current).toMatchObject({
      sent: 150, delivered: 145, complaints: 1, unsubscribes: 2, humanClicks: 10, botClicks: 3,
      recipients: 4, received: 5, uniqueHumanOpeners: 3, uniqueHumanClickers: 2,
      attributedRevenue: 120, attributedOrders: 2, storeRevenue: 280, storeOrders: 5,
      newSubscribers: 1, netSubscriberGrowth: -2,
    });
    expect(b.current.deliveredRate).toBeCloseTo(145 / 150);
    expect(b.current.humanClickRate).toBeCloseTo(2 / 5);
    expect(b.current.revenuePerRecipient).toBeCloseTo(30);
    expect(b.current.attributedShareOfStore).toBeCloseTo(120 / 280);
    expect(b.previous).toMatchObject({ sent: 1000, attributedRevenue: 0, storeRevenue: 0, recipients: 0 });
    expect(b.previous.humanClickRate).toBeNull();
    expect(b.subscribedNow).toBe(4);
    const ch = Object.fromEntries(b.channels.map((c: any) => [c.channel, c]));
    expect(ch.campaign).toMatchObject({ sent: 1, attributedRevenue: 20, attributedOrders: 1 });
    expect(ch.flow).toMatchObject({ sent: 0, attributedRevenue: 0 });
    expect(ch.other).toMatchObject({ sent: 4, uniqueHumanClickers: 2, attributedRevenue: 100 });
    expect(b.daily.reduce((s: number, d: any) => s + d.newSubscribers, 0)).toBe(1);
  });

  it('accepts an explicit from/to window and rejects invalid ranges', async () => {
    const one5 = (await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/dashboard?from=${daysAgo(5)}&to=${daysAgo(5)}`, headers: auth(fullKey) })).json();
    expect(one5.range).toEqual({ from: daysAgo(5), to: daysAgo(5), days: 1 });
    expect(one5.current.sent).toBe(50);
    expect(one5.previousRange).toEqual({ from: daysAgo(6), to: daysAgo(6), days: 1 });
    for (const qs of [
      `from=${daysAgo(1)}&to=${daysAgo(3)}`,
      `from=${today()}&to=2999-01-01`,
      `from=2000-01-01&to=${today()}`,
      `to=${today()}`,
      'from=2024-02-30',
      'days=0',
    ]) {
      const bad = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/dashboard?${qs}`, headers: auth(fullKey) });
      expect(bad.statusCode, qs).toBe(422);
    }
  });

  it('ranks campaigns and flows with cursor paging', async () => {
    const c = (await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/leaderboard?kind=campaigns&days=30&limit=5`, headers: auth(fullKey) })).json();
    expect(c.data).toEqual([expect.objectContaining({ id: campaignId, name: 'Launch', status: 'sent', sent: 1, attributedRevenue: 20, attributedOrders: 1 })]);
    expect(c.nextCursor).toBeNull();
    const f = (await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/leaderboard?kind=flows&days=30`, headers: auth(fullKey) })).json();
    expect(f.data).toEqual([]);
    const bad = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/leaderboard?kind=campaigns&cursor=${Buffer.from('x').toString('base64url')}`, headers: auth(fullKey) });
    expect(bad.statusCode).toBe(422);
  });

  it('explains why mail was not sent, without leaking failure text', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/decisions?days=7`, headers: auth(fullKey) });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.outcomes).toEqual({ handedOff: 5, skipped: 1, deferred: 1, failed: 1, pending: 0 });
    expect(b.reasons).toEqual(expect.arrayContaining([
      { outcome: 'skipped', reason: 'suppressed', total: 1, campaign: 1, flow: 0, other: 0 },
      { outcome: 'deferred', reason: 'quiet_hours', total: 1, campaign: 0, flow: 0, other: 1 },
      { outcome: 'failed', reason: 'ambiguous_after_crash', total: 1, campaign: 0, flow: 0, other: 1 },
    ]));
    expect(JSON.stringify(b)).not.toContain('worker stopped');
  });

  it('is brand-isolated and requires reports:read', async () => {
    for (const path of ['dashboard', 'decisions', 'leaderboard?kind=campaigns']) {
      const other = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/reports/${path}`, headers: auth(fullKey) });
      expect(other.statusCode).toBe(404);
    }
    const k = randomUUID();
    await owner.query(`INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes) VALUES ($1,$2,'noreports',$3,$4,$5)`,
      [k, brandId, `rk_live_${k.slice(0, 8)}`, sha256(mkKey(k)), ['settings:read']]);
    const denied = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/reports/dashboard`, headers: auth(mkKey(k)) });
    expect(denied.statusCode).toBe(403);
    await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${k}`]);
  });
});
