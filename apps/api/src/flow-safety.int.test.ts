import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256, AGENT_DEFAULT_SCOPES } from '@relay/core';
import { Db, one, many } from '@relay/db';
import type { SendSpec, SendOutcome } from '../../worker/src/send.js';
import type { Ctx } from '../../worker/src/context.js';

// Flow safety against a real database: sticky exits vs a concurrent advance, event signals that
// arrive while a run is leased, and template content pinned on published flow versions.
// sendMessage is replaced by a recorder so each test can observe (and interleave with) sends.
const sends: SendSpec[] = [];
let duringSend: ((s: SendSpec) => Promise<void>) | null = null;
vi.mock('../../worker/src/send.js', () => ({
  sendMessage: async (_ctx: unknown, s: SendSpec): Promise<SendOutcome> => {
    sends.push(s);
    if (duringSend) await duringSend(s);
    return { messageId: randomUUID(), outcome: 'sent' };
  },
}));

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';
// Imported after the environment is set (the API reads its config at import/build time).
const { tryEnter, advanceRun, processEvent } = await import('../../worker/src/flows.js');
const { buildApp } = await import('./main.js');

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const worker = new Db(process.env.DATABASE_URL_WORKER, 4);
const orgId = randomUUID();
const brandId = randomUUID();
const keyId = randomUUID();
const agentKeyId = randomUUID();
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const agentKey = `rk_live_${agentKeyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const SCOPES = ['flows:read', 'flows:write', 'flows:activate', 'templates:read', 'templates:write', 'profiles:read', 'profiles:write'];
let app: Awaited<ReturnType<typeof buildApp>>['app'];
const wctx = { db: worker, now: () => new Date() } as unknown as Ctx;

const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown, key = apiKey) =>
  app.inject({ method, url: `/v1/brands/${brandId}${path}`, headers: { authorization: `Bearer ${key}` }, payload: payload as any });

const MJML = (text: string) => `<mjml><mj-body><mj-section><mj-column><mj-text>${text} <a href="{{ unsubscribe_url }}">unsubscribe</a></mj-text></mj-column></mj-section></mj-body></mjml>`;
let templateId: string;
let profileSeq = 0;

async function newProfile() {
  const p = await call('POST', '/profiles', { email: `flow-safety-${++profileSeq}-${randomUUID().slice(0, 6)}@example.test`, consent: { state: 'subscribed', source: 'test' } });
  expect(p.statusCode).toBeLessThan(300);
  return (p.json().profile ?? p.json()).id as string;
}

async function liveFlow(name: string, definition: unknown) {
  const r = await call('POST', '/flows', { name, definition });
  expect(r.statusCode).toBe(201);
  const act = await call('POST', `/flows/${r.json().id}/activate`);
  expect(act.statusCode).toBe(200);
  return (await one(worker.pool, `SELECT id, brand_id, status, definition, version FROM flows WHERE brand_id = $1 AND id = $2`, [brandId, r.json().id])) as any;
}

async function event(profileId: string, metric: string, properties: Record<string, unknown> = {}) {
  const id = randomUUID();
  await owner.query(`INSERT INTO events (id, brand_id, profile_id, metric, occurred_at, properties) VALUES ($1,$2,$3,$4,now(),$5)`,
    [id, brandId, profileId, metric, JSON.stringify(properties)]);
  return id;
}

const runRow = (id: string) => one(owner.pool, `SELECT * FROM flow_runs WHERE id = $1`, [id]);
const actions = async (id: string) => (await many(owner.pool, `SELECT action FROM flow_run_steps WHERE run_id = $1 ORDER BY id`, [id])).map((r) => r.action as string);

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Flow safety integration test')`, [orgId]);
  await owner.query(`INSERT INTO brands (id, org_id, name, slug) VALUES ($1,$2,'Flow safety',$3)`, [brandId, orgId, `flow-safety-${brandId.slice(0, 8)}`]);
  const key = (id: string, secret: string, scopes: string[], agent: boolean) => owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'flow safety key',$3,$4,$5,$6)`,
    [id, brandId, `rk_live_${id.slice(0, 8)}`, sha256(secret), scopes, agent]);
  await key(keyId, apiKey, SCOPES, false);
  await key(agentKeyId, agentKey, AGENT_DEFAULT_SCOPES, true);
  ({ app } = await buildApp());
  const t = await call('POST', '/templates', { name: 'Cart', format: 'mjml', source: MJML('Version one') });
  expect(t.statusCode).toBeLessThan(300);
  templateId = t.json().id;
});

beforeEach(() => { sends.length = 0; duringSend = null; });

afterAll(async () => {
  await app.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  for (const k of [keyId, agentKeyId]) await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${k}`]);
  await Promise.all([owner.end(), worker.end()]);
});

describe('flow exit vs concurrent advance', () => {
  const twoEmails = (tpl: string) => ({
    trigger: { type: 'event', metric: 'Started Checkout' },
    entry: 'first',
    nodes: {
      first: { type: 'send_email', templateId: tpl, subject: 'You left something', next: 'second' },
      second: { type: 'send_email', templateId: tpl, subject: 'Last chance', next: null },
    },
    exitOn: [{ metric: 'Placed Order' }],
    reentry: { mode: 'always' },
  });

  it('an exit that lands mid-advance is sticky: the run is not resurrected and mails no further steps', async () => {
    const flow = await liveFlow('Race: exit mid-send', twoEmails(templateId));
    const profileId = await newProfile();
    const runId = (await tryEnter(wctx, flow, profileId, `race:${randomUUID()}`))!;
    // Placed Order is processed by another worker while this advance is handing off the first email.
    duringSend = async () => {
      duringSend = null;
      const ev = await event(profileId, 'Placed Order');
      await processEvent(wctx, brandId, ev, profileId, 'Placed Order');
    };
    await advanceRun(wctx, runId);
    expect(sends.map((s) => s.source.flowNode)).toEqual(['first']);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'exited', exit_reason: 'exit_on:Placed Order', locked_until: null });
    // The exit committed during the hand-off, so its trace precedes the send result; nothing after.
    expect(await actions(runId)).toEqual(['entered', 'exited', 'email_sent']);
    // A later tick (duplicate job, scheduler) finds nothing to do.
    await advanceRun(wctx, runId);
    expect(sends).toHaveLength(1);
    expect((await runRow(runId))!.status).toBe('exited');
  });

  it('an exit committed while the run is leased stops it before its next send', async () => {
    const flow = await liveFlow('Race: exit while leased', twoEmails(templateId));
    const profileId = await newProfile();
    const runId = (await tryEnter(wctx, flow, profileId, `race:${randomUUID()}`))!;
    await owner.query(`UPDATE flow_runs SET locked_until = now() + interval '2 minutes' WHERE id = $1`, [runId]);
    await processEvent(wctx, brandId, await event(profileId, 'Placed Order'), profileId, 'Placed Order');
    expect((await runRow(runId))!.status).toBe('exited');
    // The lease holder's stale writes can no longer move the run (guarded transitions).
    await owner.query(`UPDATE flow_runs SET locked_until = NULL WHERE id = $1`, [runId]);
    await advanceRun(wctx, runId);
    expect(sends).toHaveLength(0);
    expect((await runRow(runId))!.status).toBe('exited');
  });
});

describe('wait-for-event signal while the run is leased', () => {
  it('is recorded durably, applied once the lease frees (event path, not timeout), and redelivery is a no-op', async () => {
    const flow = await liveFlow('Wait for click', {
      trigger: { type: 'event', metric: 'Viewed Product' },
      entry: 'wait',
      nodes: {
        wait: { type: 'wait_for_event', metric: 'Clicked', timeout: { amount: 1, unit: 'hours' }, onEvent: 'thanks', onTimeout: 'nudge' },
        thanks: { type: 'send_email', templateId, subject: 'Thanks', next: null },
        nudge: { type: 'send_email', templateId, subject: 'Still there?', next: null },
      },
      reentry: { mode: 'always' },
    });
    const profileId = await newProfile();
    const runId = (await tryEnter(wctx, flow, profileId, `wait:${randomUUID()}`))!;
    await advanceRun(wctx, runId);
    expect((await runRow(runId))!.status).toBe('waiting_event');

    // Another worker holds the lease (e.g. the timeout tick) and the timeout has already elapsed.
    await owner.query(`UPDATE flow_runs SET locked_until = now() + interval '2 minutes', wait_started_at = now() - interval '2 hours' WHERE id = $1`, [runId]);
    const ev = await event(profileId, 'Clicked');
    await processEvent(wctx, brandId, ev, profileId, 'Clicked');
    let run = await runRow(runId);
    expect(run).toMatchObject({ status: 'waiting_event', pending_event_id: ev, pending_event_node: 'wait' });
    expect(new Date(run!.next_run_at).getTime()).toBeLessThanOrEqual(Date.now());
    expect((await actions(runId)).slice(-2)).toEqual(['event_received', 'event_queued']);
    expect(sends).toHaveLength(0);

    // Redelivery while still leased records nothing new.
    await processEvent(wctx, brandId, ev, profileId, 'Clicked');
    expect((await actions(runId)).filter((a) => a === 'event_received')).toHaveLength(1);

    // Lease frees; the next tick applies the event even though the timeout also elapsed.
    await owner.query(`UPDATE flow_runs SET locked_until = NULL WHERE id = $1`, [runId]);
    await advanceRun(wctx, runId);
    expect(sends.map((s) => s.source.flowNode)).toEqual(['thanks']);
    run = await runRow(runId);
    expect(run).toMatchObject({ status: 'completed', pending_event_id: null });
    expect(await actions(runId)).toContain('event_applied');

    // Redelivery after completion changes nothing.
    await processEvent(wctx, brandId, ev, profileId, 'Clicked');
    await advanceRun(wctx, runId);
    expect(sends).toHaveLength(1);
  });
});

describe('pinned template content', () => {
  it('survives a template edit and changes only after a refresh by someone with flows:activate', async () => {
    const tpl = (await call('POST', '/templates', { name: 'Pinned', format: 'mjml', source: MJML('Original') })).json().id as string;
    const flow = await liveFlow('Pinned content', {
      trigger: { type: 'event', metric: 'Started Checkout' },
      entry: 'email',
      nodes: { email: { type: 'send_email', templateId: tpl, subject: 'Hello', next: null } },
      reentry: { mode: 'always' },
    });
    let got = (await call('GET', `/flows/${flow.id}`)).json();
    expect(got.templateContent).toMatchObject({ pinned: true, stale: false, nodes: [{ nodeId: 'email', templateId: tpl, pinnedVersion: 1, latestVersion: 1, stale: false }] });

    // An agent (templates:write) edits the template: live flow mail must not change.
    const patch = await call('PATCH', `/templates/${tpl}`, { source: MJML('Edited by an agent') }, agentKey);
    expect(patch.statusCode).toBe(200);
    got = (await call('GET', `/flows/${flow.id}`)).json();
    expect(got.templateContent).toMatchObject({ stale: true, nodes: [{ pinnedVersion: 1, latestVersion: 2, stale: true }] });

    const p1 = await newProfile();
    await advanceRun(wctx, (await tryEnter(wctx, flow, p1, `pin:${randomUUID()}`))!);
    expect(sends.at(-1)).toMatchObject({ templateId: tpl, templateVersion: 1 });

    // Default agent keys cannot adopt new content.
    const denied = await call('POST', `/flows/${flow.id}/refresh-content`, undefined, agentKey);
    expect(denied.statusCode).toBe(403);

    const ref = await call('POST', `/flows/${flow.id}/refresh-content`);
    expect(ref.statusCode).toBe(200);
    expect(ref.json()).toMatchObject({ refreshed: true, version: 2, changes: [{ nodeId: 'email', from: 1, to: 2 }], templateContent: { stale: false } });
    const auditRow = await one(owner.pool, `SELECT detail FROM audit_log WHERE brand_id = $1 AND action = 'flow.content_refreshed' AND target = $2`, [brandId, `flow:${flow.id}`]);
    expect(auditRow!.detail).toMatchObject({ fromVersion: 1, version: 2 });
    // Idempotent: nothing newer, nothing changes.
    expect((await call('POST', `/flows/${flow.id}/refresh-content`)).json()).toMatchObject({ refreshed: false, version: 2 });

    const refreshed = await one(worker.pool, `SELECT id, brand_id, status, definition, version FROM flows WHERE id = $1`, [flow.id]);
    const p2 = await newProfile();
    await advanceRun(wctx, (await tryEnter(wctx, refreshed as any, p2, `pin:${randomUUID()}`))!);
    expect(sends.at(-1)).toMatchObject({ templateId: tpl, templateVersion: 2 });
  });

  it('lets a default agent key pause a live flow but not resume it', async () => {
    const flow = await liveFlow('Agent pause', {
      trigger: { type: 'event', metric: 'Started Checkout' }, entry: null, nodes: {}, reentry: { mode: 'always' },
    });
    expect((await call('POST', `/flows/${flow.id}/pause`, undefined, agentKey)).json().status).toBe('paused');
    expect((await call('POST', `/flows/${flow.id}/activate`, undefined, agentKey)).statusCode).toBe(403);
    expect((await call('GET', `/flows/${flow.id}`)).json().status).toBe('paused');
    expect((await call('POST', `/flows/${flow.id}/activate`)).json().status).toBe('live');
  });
});
