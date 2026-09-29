import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256, validateFlow } from '@relay/core';
import { Db, one, many } from '@relay/db';
import { tryEnter, advanceRun } from '../../worker/src/flows.js';
import type { Ctx } from '../../worker/src/context.js';
import { buildApp } from './main.js';

// Flows over HTTP: authoring, versioning, lifecycle, simulation, run traces, reports and the
// portable export/import format, with the worker entering and advancing real runs.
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
const keyId = randomUUID();
const otherKeyId = randomUUID();
const draftKeyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const otherKey = `rk_live_${otherKeyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const draftKey = `rk_live_${draftKeyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const SCOPES = ['flows:read', 'flows:write', 'flows:activate', 'templates:read', 'templates:write', 'profiles:read', 'profiles:write', 'lists:read', 'lists:write', 'reports:read', 'settings:write'];
let app: Awaited<ReturnType<typeof buildApp>>['app'];
const wctx = { db: worker, now: () => new Date() } as unknown as Ctx;

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: unknown, key = apiKey) =>
  app.inject({ method, url: `/v1/brands/${key === otherKey ? otherBrandId : brandId}${path}`, headers: { authorization: `Bearer ${key}` }, payload: payload as any });

let templateId: string;
let profileId: string;
let flowId: string;
let topicId: string;
const definition = (tpl: string, subject = 'You left something', selectedTopicId?: string) => ({
  trigger: { type: 'event', metric: 'Started Checkout' },
  entry: 'wait',
  nodes: {
    wait: { type: 'delay', duration: { amount: 4, unit: 'hours' }, next: 'email' },
    email: { type: 'send_email', templateId: tpl, subject, ...(selectedTopicId ? { topicId: selectedTopicId } : {}), next: null },
  },
  exitOn: [{ metric: 'Placed Order' }],
  reentry: { mode: 'window', windowHours: 168 },
  holdoutPercent: 10,
});

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Flows API integration test')`, [orgId]);
  for (const [id, slug] of [[brandId, 'a'], [otherBrandId, 'b']]) {
    await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Flows test',$3)`, [id, orgId, `flows-${slug}-${id!.slice(0, 8)}`]);
  }
  const key = (id: string, b: string, secret: string, scopes: string[]) => owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'flows test key',$3,$4,$5,false)`,
    [id, b, `rk_live_${id.slice(0, 8)}`, sha256(secret), scopes]);
  await key(keyId, brandId, apiKey, SCOPES);
  await key(otherKeyId, otherBrandId, otherKey, SCOPES);
  await key(draftKeyId, brandId, draftKey, ['flows:read', 'flows:write']);
  ({ app } = await buildApp());

  const t = await call('POST', '/templates', { name: 'Cart', format: 'mjml', source: '<mjml><mj-body><mj-section><mj-column><mj-text>Hi <a href="{{ unsubscribe_url }}">unsubscribe</a></mj-text></mj-column></mj-section></mj-body></mjml>' });
  templateId = t.json().id;
  const p = await call('POST', '/profiles', { email: 'flow-sim@example.test', consent: { state: 'subscribed', source: 'test' } });
  expect(p.statusCode).toBeLessThan(300);
  profileId = (p.json().profile ?? p.json()).id;
  topicId = (await one(owner.pool,
    `INSERT INTO subscription_topics (brand_id, name, description) VALUES ($1,'Restock alerts','Back-in-stock and restock notices.') RETURNING id`, [brandId]))!.id;
});

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = ANY($1::uuid[])`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = ANY($1::uuid[])`, [[brandId, otherBrandId]]);
    await tx.query(`DELETE FROM attributions WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  for (const k of [keyId, otherKeyId, draftKeyId]) await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${k}`]);
  await Promise.all([owner.end(), worker.end()]);
});

describe('flows API', () => {
  it('validates definitions without 500s and checks brand references', async () => {
    const ok = await call('POST', '/flows/validate', { definition: definition(templateId) });
    expect(ok.json()).toMatchObject({ valid: true, errors: [] });
    const cyc = await call('POST', '/flows/validate', { definition: { ...definition(templateId), nodes: { wait: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'wait' } } } });
    expect(cyc.statusCode).toBe(200);
    expect(cyc.json().valid).toBe(false);
    expect(cyc.json().errors[0]).toMatch(/cycle/);
    const garbage = await call('POST', '/flows/validate', { definition: { trigger: { type: 'api' }, entry: null, nodes: { a: null }, reentry: { mode: 'once' } } });
    expect(garbage.statusCode).toBe(200);
    expect(garbage.json().valid).toBe(false);
    const foreign = await call('POST', '/flows/validate', { definition: definition(randomUUID()) });
    expect(foreign.json()).toMatchObject({ valid: false });
    expect(foreign.json().errors[0]).toMatch(/templates not found in this brand/);
    const withTopic = await call('POST', '/flows/validate', { definition: definition(templateId, 'Restocked', topicId) });
    expect(withTopic.json()).toMatchObject({ valid: true, errors: [] });
    const foreignTopic = await call('POST', '/flows/validate', { definition: definition(templateId, 'Nope', randomUUID()) });
    expect(foreignTopic.json()).toMatchObject({ valid: false });
    expect(foreignTopic.json().errors[0]).toMatch(/subscription topics not found or archived/);
  });

  it('creates a draft with version 1 and trigger columns', async () => {
    const r = await call('POST', '/flows', { name: 'Abandoned cart', definition: definition(templateId) });
    expect(r.statusCode).toBe(201);
    flowId = r.json().id;
    expect(r.json()).toMatchObject({ status: 'draft', version: 1, triggerType: 'event', triggerKey: 'Started Checkout' });
    const v = await one(owner.pool, `SELECT count(*)::int AS n FROM flow_versions WHERE flow_id = $1`, [flowId]);
    expect(v!.n).toBe(1);
    const list = await call('GET', '/flows?status=draft');
    expect(list.json().data.map((f: any) => f.id)).toContain(flowId);
    const bad = await call('POST', '/flows', { name: 'x', definition: definition(templateId).nodes });
    expect(bad.statusCode).toBe(422);
  });

  it('requires flows:activate to go live; PATCH on a live flow creates a new version', async () => {
    expect((await call('POST', `/flows/${flowId}/activate`, undefined, draftKey)).statusCode).toBe(403);
    const act = await call('POST', `/flows/${flowId}/activate`);
    expect(act.statusCode).toBe(200);
    expect(act.json().status).toBe('live');

    const flow = await one(worker.pool, `SELECT id, brand_id, status, definition, version FROM flows WHERE id = $1`, [flowId]);
    const runId = await tryEnter(wctx, flow as any, profileId, `test:${randomUUID()}`);
    expect(runId).toBeTruthy();
    await advanceRun(wctx, runId!);
    const run = await one(owner.pool, `SELECT status, flow_version FROM flow_runs WHERE id = $1`, [runId]);
    expect(run).toMatchObject({ status: 'waiting', flow_version: 1 });

    const patch = await call('PATCH', `/flows/${flowId}`, { definition: definition(templateId, 'Still thinking?') });
    expect(patch.json()).toMatchObject({ version: 2, status: 'live' });
    const versions = await many(owner.pool, `SELECT version FROM flow_versions WHERE flow_id = $1 ORDER BY version`, [flowId]);
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    // The existing run stays on the version it started on.
    expect((await one(owner.pool, `SELECT flow_version FROM flow_runs WHERE id = $1`, [runId]))!.flow_version).toBe(1);
    // Renaming alone does not bump the version.
    expect((await call('PATCH', `/flows/${flowId}`, { name: 'Cart recovery' })).json()).toMatchObject({ version: 2, name: 'Cart recovery' });

    const got = await call('GET', `/flows/${flowId}`);
    expect(got.json().runCounts).toMatchObject({ waiting: 1, total: 1 });

    // Runs list and trace.
    const runs = await call('GET', `/flows/${flowId}/runs?status=waiting`);
    expect(runs.json().data).toHaveLength(1);
    expect(runs.json().data[0]).toMatchObject({ id: runId, profileId, profileEmail: 'flow-sim@example.test', flowVersion: 1 });
    const trace = await call('GET', `/flow-runs/${runId}`);
    expect(trace.statusCode).toBe(200);
    expect(trace.json().steps.map((s: any) => s.kind)).toEqual(['enter', 'wait']);
    expect(trace.json().steps[1]).toMatchObject({ nodeId: 'wait', nodeType: 'delay' });
    expect((await call('GET', `/flows/${flowId}/runs?profileId=${randomUUID()}`)).json().data).toHaveLength(0);

    // Pause parks runs; resume wakes them.
    expect((await call('POST', `/flows/${flowId}/pause`)).json().status).toBe('paused');
    await owner.query(`UPDATE flow_runs SET next_run_at = now() + interval '15 minutes' WHERE id = $1`, [runId]);
    expect((await call('POST', `/flows/${flowId}/activate`)).json().status).toBe('live');
    const woken = await one(owner.pool, `SELECT next_run_at <= now() AS due FROM flow_runs WHERE id = $1`, [runId]);
    expect(woken!.due).toBe(true);
  });

  it('simulates a profile path with preflight decisions and no writes', async () => {
    const before = await one(owner.pool, `SELECT count(*)::int AS n FROM messages WHERE brand_id = $1`, [brandId]);
    const sim = await call('POST', `/flows/${flowId}/simulate`, { profileId, triggerEvent: { metric: 'Started Checkout', properties: { total: 10 } } });
    expect(sim.statusCode).toBe(200);
    const body = sim.json();
    // The profile already has a run within the 168h re-entry window.
    expect(body).toMatchObject({ entered: false, rejection: 'reentry_window_168h' });

    await owner.query(`UPDATE flows SET definition = jsonb_set(definition, '{reentry}', '{"mode":"always"}') WHERE id = $1`, [flowId]);
    const sim2 = (await call('POST', `/flows/${flowId}/simulate`, { profileId })).json();
    expect(sim2.entered).toBe(true);
    expect(sim2.steps.map((s: any) => s.kind)).toEqual(['enter', 'wait', 'send', 'exit']);
    const send = sim2.steps[2];
    expect(send.decision.outcome).toBe('skip');
    // Fresh test brand: onboarding review not approved yet, which the preflight explains.
    expect(send.decision.reason).toBe('brand_not_approved');
    expect(send.decision.checks.find((c: any) => c.name === 'consent').pass).toBe(true);
    const after = await one(owner.pool, `SELECT count(*)::int AS n FROM messages WHERE brand_id = $1`, [brandId]);
    expect(after!.n).toBe(before!.n);

    expect((await call('POST', `/flows/${flowId}/simulate`, { profileId: randomUUID() })).statusCode).toBe(404);
    const mismatch = (await call('POST', `/flows/${flowId}/simulate`, { profileId, triggerEvent: { metric: 'Viewed Product' } })).json();
    expect(mismatch).toMatchObject({ entered: false, rejection: 'trigger_metric_mismatch' });
  });

  it('reports per-node sends, skips, revenue and holdout groups', async () => {
    const msg = await one(owner.pool,
      `INSERT INTO messages (brand_id, profile_id, flow_id, flow_node, idempotency_key, status, decision, sent_at)
       VALUES ($1,$2,$3,'email',$4,'sent','{"outcome":"send","checks":[]}', now()) RETURNING id`, [brandId, profileId, flowId, `t:${randomUUID()}`]);
    await owner.query(`INSERT INTO messages (brand_id, profile_id, flow_id, flow_node, idempotency_key, status, decision, skip_reason)
       VALUES ($1,$2,$3,'email',$4,'skipped','{"outcome":"skip","reason":"smart_sending","checks":[]}','smart_sending')`, [brandId, profileId, flowId, `t:${randomUUID()}`]);
    await owner.query(`INSERT INTO message_events (brand_id, message_id, type, machine) VALUES ($1,$2,'delivered',false),($1,$2,'click',false),($1,$2,'click',true)`, [brandId, msg!.id]);
    await owner.query(`INSERT INTO attributions (brand_id, order_external_id, message_id, flow_id, model, amount, currency, reason, order_at)
       VALUES ($1,$2,$3,$4,'{}',42.5,'USD','test',now())`, [brandId, `o-${randomUUID()}`, msg!.id, flowId]);
    const r = await call('GET', `/flows/${flowId}/report?days=7`);
    expect(r.statusCode).toBe(200);
    const rep = r.json();
    const entered = await one(owner.pool, `SELECT holdout FROM flow_runs WHERE flow_id = $1 ORDER BY started_at LIMIT 1`, [flowId]);
    expect(rep).toMatchObject({
      days: 7, entered: 1, holdoutPercent: 10,
      treated: { n: entered!.holdout ? 0 : 1, converted: 0 },
      holdout: { n: entered!.holdout ? 1 : 0, converted: 0 },
      lift: null,
    });
    expect(rep.nodes).toEqual([expect.objectContaining({
      nodeId: 'email', sent: 1, skipped: { smart_sending: 1 }, delivered: 1, humanClicks: 1, botClicks: 1, revenue: 42.5, orders: 1, reached: 2,
    })]);
  });

  it('round-trips export → import with new template ids and rejects foreign references', async () => {
    const exp = await call('GET', `/flows/${flowId}/export`);
    const data = exp.json();
    expect(data).toMatchObject({ relayFlow: 1, name: 'Cart recovery', templates: [{ id: templateId, name: 'Cart', format: 'mjml' }] });

    // Importing into another brand creates its own template copy.
    const imp = await call('POST', '/flows/import', data, otherKey);
    expect(imp.statusCode).toBe(201);
    const newTpl = imp.json().imported.templates[0].id;
    expect(newTpl).not.toBe(templateId);
    expect(imp.json().definition.nodes.email.templateId).toBe(newTpl);
    expect(imp.json().status).toBe('draft');
    const owned = await one(owner.pool, `SELECT brand_id FROM templates WHERE id = $1`, [newTpl]);
    expect(owned!.brand_id).toBe(otherBrandId);

    const withSeg = { ...data, definition: { ...data.definition, profileFilter: { all: [{ type: 'segment', id: randomUUID(), in: true }] } } };
    const rej = await call('POST', '/flows/import', withSeg, otherKey);
    expect(rej.statusCode).toBe(422);
    expect(rej.json().error.message).toMatch(/segments not found in this brand/);
  });

  it('serves a library whose items validate and import', async () => {
    await call('POST', '/lists', { name: 'Newsletter' });
    const lib = (await call('GET', '/flow-library')).json().data;
    expect(lib.map((i: any) => i.id)).toEqual(['welcome-series', 'abandoned-cart', 'browse-abandonment', 'post-purchase', 'win-back', 'sunset']);
    for (const it of lib) expect(() => validateFlow(it.definition)).not.toThrow();
    const welcome = lib.find((i: any) => i.id === 'welcome-series');
    expect(welcome.definition.trigger.listId).toMatch(/^[0-9a-f-]{36}$/);
    for (const it of lib) {
      const r = await call('POST', '/flows/import', it);
      expect(r.statusCode, it.id).toBe(201);
      expect(r.json().imported.templates).toHaveLength(it.templates.length);
    }
    const imported = await one(owner.pool, `SELECT id FROM flows WHERE brand_id = $1 AND trigger_type = 'list_joined'`, [brandId]);
    expect((await call('POST', `/flows/${imported!.id}/activate`)).json().status).toBe('live');
  });

  it('isolates brands: another brand’s key gets 404', async () => {
    expect((await call('GET', `/flows/${flowId}`, undefined, otherKey)).statusCode).toBe(404);
    // Same brand path with the other key never reaches the data either.
    const direct = await app.inject({ method: 'GET', url: `/v1/brands/${brandId}/flows/${flowId}`, headers: { authorization: `Bearer ${otherKey}` } });
    expect(direct.statusCode).toBe(404);
    const runs = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/flows/${flowId}/runs`, headers: { authorization: `Bearer ${otherKey}` } });
    expect(runs.statusCode).toBe(404);
    const run = await one(owner.pool, `SELECT id FROM flow_runs WHERE flow_id = $1`, [flowId]);
    const trace = await app.inject({ method: 'GET', url: `/v1/brands/${otherBrandId}/flow-runs/${run!.id}`, headers: { authorization: `Bearer ${otherKey}` } });
    expect(trace.statusCode).toBe(404);
    expect((await call('PATCH', `/flows/${flowId}`, { name: 'pwned' }, otherKey)).statusCode).toBe(404);
  });

  it('applies topic choices in flow simulation and protects a topic used by a live flow', async () => {
    await owner.query(
      `INSERT INTO profile_topic_preferences (brand_id, profile_id, topic_id, state, source)
       VALUES ($1,$2,$3,'unsubscribed','test')`, [brandId, profileId, topicId]);
    const def = { ...definition(templateId, 'Restock available', topicId), reentry: { mode: 'always' as const } };
    const changed = await call('PATCH', `/flows/${flowId}`, { definition: def });
    expect(changed.statusCode).toBe(200);
    const sim = (await call('POST', `/flows/${flowId}/simulate`, { profileId })).json();
    const send = sim.steps.find((s: any) => s.kind === 'send');
    expect(send.decision).toMatchObject({ outcome: 'skip', reason: 'topic_unsubscribed' });

    const archive = await call('PATCH', `/subscription-topics/${topicId}`, { status: 'archived' });
    expect(archive.statusCode).toBe(422);
    expect(archive.json().error.message).toMatch(/live or paused flow/);
  });

  it('archives flows with runs and deletes flows without', async () => {
    const del = await call('DELETE', `/flows/${flowId}`);
    expect(del.json()).toMatchObject({ archived: true });
    expect((await call('GET', `/flows/${flowId}`)).json().status).toBe('archived');
    expect((await call('PATCH', `/flows/${flowId}`, { name: 'x' })).statusCode).toBe(422);
    const draft = (await call('POST', '/flows', { name: 'Tmp', definition: definition(templateId) })).json();
    expect((await call('DELETE', `/flows/${draft.id}`)).json()).toMatchObject({ archived: false });
    expect((await call('GET', `/flows/${draft.id}`)).statusCode).toBe(404);
  });
});
