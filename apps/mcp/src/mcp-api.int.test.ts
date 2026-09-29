/**
 * End to end: MCP tools → @relay/sdk → real HTTP API (buildApp on an ephemeral port) → Postgres.
 * Proves that every field the MCP server reads exists in what the API actually returns, and that
 * the agent safety gate holds (an agent key without campaigns:send only reaches pending_approval).
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AGENT_DEFAULT_SCOPES, sha256, validateSegment } from '@relay/core';
import { RelayClient } from '@relay/sdk';
// Relative imports: @relay/db and the API are not dependencies of the MCP package.
import { Db, one } from '../../../packages/db/src/index.js';
import { buildApp } from '../../api/src/main.js';
import { FLOW_LIBRARY } from '../../api/src/flow-library.js';
import { FLOW_EXAMPLES } from './docs.js';
import { resolveContext } from './context.js';
import { createRelayMcpServer } from './server.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';
process.env.LOG_LEVEL = 'warn';
delete process.env.RELAY_DEV_SKIP_DNS;

const owner = new Db(`postgres://relay_owner:relay_owner@${HOST}/relay`, 2);
const orgId = randomUUID();
const brandId = randomUUID();
const keyId = randomUUID();
const tag = brandId.slice(0, 8);
const domain = `mcp-${tag}.example.test`;
const apiKey = `rk_live_${keyId.slice(0, 8)}_abcdefghijklmnopqrstuvwxyzABCD`;
const brandName = `MCP e2e ${tag}`;

let app: Awaited<ReturnType<typeof buildApp>>['app'];
let mcp: Client;
let templateId: string;
let listId: string;
const profiles: Record<string, string> = {};

const text = (r: unknown) => (((r as { content?: { type: string; text: string }[] }).content ?? [])[0]?.text ?? '');
const sc = <T = Record<string, unknown>>(r: unknown) => (r as { structuredContent: T }).structuredContent;
async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await mcp.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name} failed: ${text(r)}`);
  return r;
}

const TEMPLATE_HTML = '<html><body><p>Hello {{ profile.first_name | default: "there" }}, the new collection is here and ready for you to explore today.</p>'
  + '<a href="https://shop.example.test/new">Shop now</a><p>{{ brand.postal_address }}</p><a href="{{ unsubscribe_url }}">Unsubscribe</a></body></html>';

beforeAll(async () => {
  await owner.query(`INSERT INTO organizations (id, name) VALUES ($1, 'MCP e2e test')`, [orgId]);
  await owner.query(
    `INSERT INTO brands (id, org_id, name, slug, postal_address, default_from_name, default_from_email, review_status)
     VALUES ($1,$2,$3,$4,'1 Main Street, Springfield','MCP',$5,'approved')`,
    [brandId, orgId, brandName, `mcp-${tag}`, `news@${domain}`]);
  await owner.query(
    `INSERT INTO sending_domains (brand_id, domain, dkim_selector, dkim_private_key_sealed, dkim_public_key, status, last_check, verified_at, warmup_started_at)
     VALUES ($1,$2,'relay','x','p=test','verified','{"dmarcPresent":true}', now(), now())`, [brandId, domain]);
  templateId = (await one(owner.pool, `INSERT INTO templates (brand_id, name, format, source) VALUES ($1,'Seed launch','html',$2) RETURNING id`, [brandId, TEMPLATE_HTML]))!.id;
  listId = (await one(owner.pool, `INSERT INTO lists (brand_id, name) VALUES ($1,'Newsletter') RETURNING id`, [brandId]))!.id;
  // a, b, c subscribed; d never subscribed; e subscribed but suppressed (unsubscribed).
  for (const [who, consent] of [['a', 'subscribed'], ['b', 'subscribed'], ['c', 'subscribed'], ['d', 'never_subscribed'], ['e', 'subscribed']] as const) {
    const p = await one(owner.pool, `INSERT INTO profiles (brand_id, email, first_name, email_consent) VALUES ($1,$2,$3,$4) RETURNING id`,
      [brandId, `${who}-${tag}@example.test`, who.toUpperCase(), consent]);
    profiles[who] = p!.id;
    await owner.query(`INSERT INTO list_members (brand_id, list_id, profile_id) VALUES ($1,$2,$3)`, [brandId, listId, p!.id]);
  }
  await owner.query(`INSERT INTO suppressions (brand_id, email, reason) VALUES ($1,$2,'unsubscribe')`, [brandId, `e-${tag}@example.test`]);
  // Agent key with the default agent scopes: no campaigns:send, no flows:activate.
  await owner.query(
    `INSERT INTO api_keys (id, brand_id, name, prefix, secret_hash, scopes, is_agent) VALUES ($1,$2,'MCP e2e agent',$3,$4,$5,true)`,
    [keyId, brandId, `rk_live_${keyId.slice(0, 8)}`, sha256(apiKey), AGENT_DEFAULT_SCOPES]);

  ({ app } = await buildApp());
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const client = new RelayClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey, retry: { maxRetries: 0 } });
  const ctx = await resolveContext(client);
  expect(ctx).toMatchObject({ brandId, actor: `agent:${keyId}` });
  const server = createRelayMcpServer({ client, brandId: ctx.brandId, scopes: ctx.scopes });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  mcp = new Client({ name: 'mcp-e2e', version: '0' });
  await mcp.connect(ct);
});

afterAll(async () => {
  await mcp?.close();
  await app?.close();
  await owner.tx(async (tx) => {
    await tx.query(`SELECT set_config('relay.allow_erasure', 'on', true)`);
    await tx.query(`DELETE FROM jobs WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM audit_log WHERE brand_id = $1 OR org_id = $2`, [brandId, orgId]);
    await tx.query(`DELETE FROM messages WHERE brand_id = $1`, [brandId]);
    await tx.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  });
  await owner.query(`DELETE FROM idempotency_keys WHERE scope = $1`, [`key:${keyId}`]);
  await owner.query(`DELETE FROM api_rate_limit_buckets WHERE subject LIKE $1`, [`http:%:key:${keyId}`]);
  await owner.end();
});

describe('MCP tools against the real API', () => {
  it('whoami reports the agent key, its brand and the approval requirement', async () => {
    const t = text(await call('whoami'));
    expect(t).toContain(`agent:${keyId}`);
    expect(t).toContain(`Brand: ${brandName} (${brandId}), send status warming, review approved`);
    expect(t).toContain('Campaign sends require human approval');
    expect(t).toContain('track_event (needs events:write)');
  });

  it('lists, creates and renders templates', async () => {
    const list = await call('list_templates');
    expect(text(list)).toMatch(new RegExp(`${templateId} "Seed launch" html v1`));

    const created = await call('create_template', { name: 'Agent draft', format: 'html', source: TEMPLATE_HTML });
    const createdData = sc<{ template: { id: string; version: number }; warnings: string[] | null }>(created);
    expect(text(created)).toContain(`Created template ${createdData.template.id} "Agent draft".`);
    expect(createdData.template.version).toBe(1);
    expect(createdData.warnings).toEqual(expect.any(Array));

    const bare = await call('render_template', { templateId });
    expect(text(bare)).not.toContain('Subject');
    expect(text(bare)).toMatch(/HTML size: \d+\.\d KB/);

    const withSubject = await call('render_template', { templateId, subject: 'Hi {{ profile.first_name }}', profileId: profiles.a });
    expect(text(withSubject)).toContain('Subject: Hi A');
    expect(sc<{ text: string }>(withSubject).text).toContain('Hello A');
  });

  it('previews a segment with the real count and sample', async () => {
    const definition = { all: [{ type: 'profile', field: 'email_consent', op: 'eq', value: 'subscribed' }] };
    validateSegment(definition);
    const r = await call('preview_segment', { definition });
    // a, b, c and e are subscribed (e is suppressed, but consent is still "subscribed").
    expect(text(r)).toMatch(/^4 profiles match \(evaluated in \d+ ms\)\. Sample: /);
    expect(text(r)).toContain(`a-${tag}@example.test`);
  });

  it('drafts a campaign, runs preflight, and an agent send becomes pending approval', async () => {
    const created = await call('create_campaign_draft', {
      name: 'Launch', templateId, subject: 'The new collection', include: [{ type: 'list', id: listId }],
    });
    const campaignId = sc<{ id: string }>(created).id;
    expect(text(created)).toContain(`Created draft campaign ${campaignId} "Launch" (status draft). Nothing was sent.`);

    const pre = await call('campaign_preflight', { campaignId });
    expect(text(pre)).toContain('Audience 5; suppressed 1; not subscribed 1; estimated sends 3.');
    expect(text(pre)).toContain('No blocking issues.');

    const sent = await call('request_campaign_send', { campaignId, confirm: true });
    expect(text(sent)).toContain(`Campaign ${campaignId} is now PENDING APPROVAL. Nothing has been sent.`);
    expect(text(sent)).toContain('Estimated sends: 3.');
    const row = await one(owner.pool, `SELECT status, requested_by FROM campaigns WHERE id = $1`, [campaignId]);
    expect(row).toMatchObject({ status: 'pending_approval', requested_by: `agent:${keyId}` });
    expect(await one(owner.pool, `SELECT 1 FROM jobs WHERE kind = 'campaign.prepare' AND dedupe_key = $1`, [campaignId])).toBeNull();

    const listed = await call('list_campaigns', { status: 'pending_approval' });
    expect(text(listed)).toContain(`${campaignId} "Launch" pending_approval subject="The new collection"`);
  });

  it('flow library → validate → create draft → simulate → report', async () => {
    const lib = await call('flow_library');
    for (const item of FLOW_LIBRARY) expect(text(lib)).toContain(`- ${item.id} "${item.name}": ${item.description}`);
    expect(text(lib)).not.toContain('undefined');

    const def = structuredClone(FLOW_EXAMPLES[0]!.definition);
    for (const n of Object.values(def.nodes)) if (n.type === 'send_email') n.templateId = templateId;

    const bogus = structuredClone(def);
    (bogus.nodes.email1 as { templateId: string }).templateId = randomUUID();
    expect(text(await call('validate_flow', { definition: bogus }))).toMatch(/^Invalid:\n- Flow references templates not found in this brand/);
    expect(text(await call('validate_flow', { definition: def }))).toMatch(/^Valid\./);

    const created = await call('create_flow_draft', { name: 'Checkout recovery', definition: def });
    const flowId = sc<{ flow: { id: string; status: string } }>(created).flow.id;
    expect(text(created)).toContain(`Created draft flow ${flowId} "Checkout recovery" (status draft).`);

    const got = await call('get_flow', { flowId });
    expect(text(got)).toContain('trigger event "Started Checkout", 5 nodes, reentry window 168h, holdout 10%, exitOn Placed Order.');
    expect(text(got)).toContain('Runs: 0 total');

    const sim = await call('simulate_flow', { flowId, profileId: profiles.a, triggerEvent: { metric: 'Started Checkout', properties: { value: 42 } } });
    const st = text(sim);
    expect(st).toMatch(/^Would enter\./);
    expect(st).toContain('Path: wait1:enter');
    expect(st).toContain('email1:send(Subject: You left something behind)');
    expect(st).toMatch(/- email1 Subject: You left something behind: send\b/);
    expect(st).toContain('Note: 10% of real entrants are held out');
    expect(st).not.toContain('undefined');
    expect(sc<{ entered: boolean }>(sim).entered).toBe(true);

    const rejected = await call('simulate_flow', { flowId, email: `d-${tag}@example.test`, triggerEvent: { metric: 'Started Checkout' } });
    expect(text(rejected)).toMatch(/^Would NOT enter: \w+/);
    expect(text(rejected)).not.toContain('unknown reason');

    const wrongMetric = await call('simulate_flow', { flowId, profileId: profiles.b, triggerEvent: { metric: 'Viewed Product' } });
    expect(text(wrongMetric)).toContain('Would NOT enter: trigger_metric_mismatch (The flow is triggered by "Started Checkout", not "Viewed Product").');

    // Evidence for the report: two sends and one skip at email1, one human click and a bot click.
    const at = `now() - interval '2 hours'`;
    const msg = async (who: string, status: string, skip: string | null) => (await one(owner.pool,
      `INSERT INTO messages (brand_id, profile_id, flow_id, flow_node, idempotency_key, status, decision, skip_reason, subject, created_at, sent_at)
       VALUES ($1,$2,$3,'email1',$4,$5,$6,$7,'You left something behind', ${at}, CASE WHEN $5 = 'sent' THEN ${at} END) RETURNING id`,
      [brandId, profiles[who], flowId, `e2e:${who}:${flowId}`, status, JSON.stringify(skip ? { outcome: 'skip', reason: skip, checks: [] } : { outcome: 'send', checks: [] }), skip]))!.id as string;
    const mA = await msg('a', 'sent', null);
    await msg('b', 'sent', null);
    await msg('d', 'skipped', 'not_subscribed');
    await owner.query(`INSERT INTO message_events (brand_id, message_id, type, machine, detail, at) VALUES ($1,$2,'click',false,'{"url":"https://shop.example.test/new"}', now() - interval '1 hour')`, [brandId, mA]);
    await owner.query(`INSERT INTO message_events (brand_id, message_id, type, machine, detail, at) VALUES ($1,$2,'click',true,'{"url":"https://shop.example.test/new"}', now() - interval '1 hour')`, [brandId, mA]);

    const rep = await call('flow_report', { flowId, days: 7 });
    const rt = text(rep);
    expect(rt).toContain(`Flow ${flowId}, last 7 days: 0 entered.`);
    expect(rt).toContain('Totals: sends 2, human clicks 1, revenue 0 USD from 0 orders.');
    expect(rt).toContain('- email1 "You left something behind": reached 3, sends 2, skipped not_subscribed×1, delivered 0, human clicks 1 (bot clicks excluded: 1)');
    expect(rt).toContain('- email2 "Still thinking it over?": reached 0, sends 0');
    expect(rt).toContain('Holdout 10%: 0 held out vs 0 treated; too few for lift');
    expect(rt).not.toContain('undefined');
  });

  it('summarises deliverability from the real status, breaker and domains', async () => {
    const t = text(await call('deliverability_status', { days: 30 }));
    expect(t).toContain('Send status: warming.');
    expect(t).toMatch(/Breaker: ok — insufficient volume \(0 < \d+\)\./);
    expect(t).toMatch(/Breaker rates \(rolling 7d, 0 sent\): complaints 0\.000%/);
    expect(t).toMatch(/Warm-up day 0: 0\/\d+ sent today\./);
    expect(t).toContain(`Domains: ${domain}=verified.`);
    expect(t).toContain('No enforcement actions.');
  });

  it('compares attribution models against Shopify order truth', async () => {
    // Profile a clicked (human) an hour ago and ordered 30 minutes ago.
    await owner.query(
      `INSERT INTO orders (brand_id, external_id, profile_id, placed_at, currency, total, source_updated_at)
       VALUES ($1,$2,$3, now() - interval '30 minutes', 'USD', 50, now())`, [brandId, `e2e-${tag}`, profiles.a]);
    const r = await call('attribution_report', { days: 30 });
    const t = text(r);
    expect(t).toContain('Attribution, last 30 days (1 profile-linked orders considered):');
    expect(t).toContain('- Human clicks, 1 day: revenue 50 USD, orders 1');
    expect(t).toContain('- Any open or click, 5 days (industry default): revenue 50 USD, orders 1 [counts machine opens/bot clicks]');
    expect(t).toContain('Shopify total: revenue 50 USD, orders 1.');
    expect(t).not.toContain('undefined');
  });

  it('reports billing usage with the forecast', async () => {
    const period = new Date().toISOString().slice(0, 7);
    await owner.query(`INSERT INTO billing_usage (brand_id, period, profile_id) VALUES ($1,$2,$3), ($1,$2,$4)`, [brandId, period, profiles.a, profiles.b]);
    const t = text(await call('billing_usage'));
    expect(t).toMatch(new RegExp(`^Period ${period}: 2 messaged profiles so far \\(tier Starter\\)\\. Month-end forecast \\d+ \\([^)]+\\)`));
    expect(t).toContain('method: linear upper bound');
  });

  it('explains a profile and shows its timeline from real records', async () => {
    const x = text(await call('explain_profile', { email: `d-${tag}@example.test` }));
    expect(x).toContain('consent never_subscribed, not suppressed');
    expect(x).toContain('SKIPPED "You left something behind" via flow Checkout recovery / node email1');
    expect(x).toContain('reason not_subscribed');

    const tl = text(await call('profile_timeline', { profileId: profiles.a }));
    expect(tl).toMatch(/message: You left something behind \[sent\]/);
    expect(tl).not.toContain('undefined');
  });
});
