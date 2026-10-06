import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AGENT_DEFAULT_SCOPES, SCOPES, validateFlow, validateSegment } from '@relay/core';
import { RelayClient } from '@relay/sdk';
import { FLOW_EXAMPLES, SEGMENT_EXAMPLES, flowDslMarkdown, segmentDslMarkdown } from './docs.js';
import { TOOL_SCOPES, createRelayMcpServer, flowAdvice, toolsForScopes } from './server.js';
import { resolveContext } from './context.js';

type Handler = (req: { method: string; path: string; query: URLSearchParams; body: unknown }) => [number, unknown];

export function fakeApi(routes: Record<string, Handler | unknown>) {
  const calls: { method: string; path: string; body: unknown; headers: Record<string, string> }[] = [];
  const fetchImpl = async (input: string, init: RequestInit) => {
    const u = new URL(input);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body, headers: init.headers as Record<string, string> });
    const key = `${method} ${u.pathname}`;
    const r = routes[key];
    if (r === undefined) return new Response(JSON.stringify({ error: { code: 'not_found', message: `no route ${key}` } }), { status: 404 });
    const [status, payload] = typeof r === 'function' ? (r as Handler)({ method, path: u.pathname, query: u.searchParams, body }) : [200, r];
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  };
  return { client: new RelayClient({ baseUrl: 'http://api.test', apiKey: 'rk_live_k_s', fetchImpl, sleep: async () => {} }), calls };
}

async function connect(scopes: readonly string[], routes: Record<string, Handler | unknown> = {}) {
  const api = fakeApi(routes);
  const server = createRelayMcpServer({ client: api.client, brandId: 'b1', scopes });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  return { client, calls: api.calls };
}

const B = '/v1/brands/b1';
const text = (r: unknown) => (((r as { content?: { type: string; text: string }[] }).content ?? [])[0]?.text ?? '');

describe('tool registration by scope', () => {
  it('agent default scopes: drafts yes, track_event no', async () => {
    const { client } = await connect(AGENT_DEFAULT_SCOPES);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toContain('explain_profile');
    expect(names).toContain('create_flow_draft');
    expect(names).toContain('request_campaign_send');
    expect(names).not.toContain('track_event');
    expect(names).toEqual([...toolsForScopes(AGENT_DEFAULT_SCOPES)].sort());
  });

  it('read-only viewer scopes get no write tools', async () => {
    const { client } = await connect(['campaigns:read', 'flows:read', 'reports:read']);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['whoami', 'list_campaigns', 'campaign_report', 'list_flows', 'flow_report', 'attribution_report']));
    for (const n of ['create_campaign_draft', 'request_campaign_send', 'create_flow_draft', 'search_profiles', 'simulate_flow', 'track_event']) {
      expect(names).not.toContain(n);
    }
  });

  it('never exposes activation, approval or erasure tools, even with every scope', async () => {
    const { client } = await connect(SCOPES);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(Object.keys(TOOL_SCOPES).length);
    for (const n of names) expect(n).not.toMatch(/activate|approve|cancel|erase|delete|unsubscribe|resume|suppress/);
  });

  it('annotates tools', async () => {
    const { client } = await connect(SCOPES);
    const tools = (await client.listTools()).tools;
    const by = (n: string) => tools.find((t) => t.name === n)!;
    expect(by('explain_profile').annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(by('request_campaign_send').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(by('create_segment').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(by('create_segment').inputSchema.required).toEqual(expect.arrayContaining(['name', 'definition']));
  });
});

describe('tool calls (MCP round trip)', () => {
  it('explain_profile resolves email and summarises decisions and runs', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`GET ${B}/profiles`]: { data: [{ id: 'p1', email: 'jane@x.com', emailConsent: 'subscribed' }], nextCursor: null },
      [`GET ${B}/profiles/p1/explain`]: {
        profile: { id: 'p1', email: 'jane@x.com', emailConsent: 'subscribed', suppression: null },
        decisions: [
          { messageId: 'm1', source: 'flow', flowId: 'f1', flowName: 'Abandoned cart', nodeId: 'email1', subject: 'You left something',
            outcome: 'skip', reason: 'smart_sending', decidedAt: '2026-09-24T10:00:00Z',
            checks: [{ name: 'has_email', pass: true }, { name: 'smart_sending', pass: false, detail: 'Last marketing email 3.0h ago (< 16h)' }] },
          { messageId: 'm2', source: 'campaign', campaignId: 'c1', campaignName: 'Fall sale', subject: 'Fall', outcome: 'send', decidedAt: '2026-09-24T07:00:00Z', checks: [] },
        ],
        flowRuns: [{ id: 'r1', flowId: 'f1', flowName: 'Abandoned cart', profileId: 'p1', status: 'exited', exitReason: 'exit_on:Placed Order', startedAt: '2026-09-24T06:00:00Z',
          steps: [{ at: '2026-09-24T06:00:00Z', node: 'wait1', kind: 'wait' }] }],
        entryRejections: [{ flowId: 'f2', flowName: 'Browse', at: '2026-09-23T00:00:00Z', reason: 'reentry_window_168h' }],
      },
    });
    const r = await client.callTool({ name: 'explain_profile', arguments: { email: 'jane@x.com' } });
    expect(r.isError).toBeFalsy();
    const t = text(r);
    expect(t).toContain('SKIPPED "You left something" via flow Abandoned cart / node email1');
    expect(t).toContain('smart_sending (Last marketing email 3.0h ago (< 16h))');
    expect(t).toContain('SENT "Fall" via campaign Fall sale');
    expect(t).toContain('exit reason exit_on:Placed Order');
    expect(t).toContain('reentry_window_168h');
    expect((r.structuredContent as { decisions: unknown[] }).decisions).toHaveLength(2);
    expect(calls.map((c) => c.path)).toEqual([`${B}/profiles`, `${B}/profiles/p1/explain`]);
  });

  it('returns API errors as isError with code and message, no stack', async () => {
    const { client } = await connect(AGENT_DEFAULT_SCOPES, {
      [`GET ${B}/flows/nope`]: () => [404, { error: { code: 'not_found', message: 'Flow not found' } }],
    });
    const r = await client.callTool({ name: 'get_flow', arguments: { flowId: 'nope' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^Relay API error 404 not_found: Flow not found/);
    expect(text(r)).not.toMatch(/at .*\.ts:\d+/);
  });

  it('preview_segment validates locally before calling the API', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`POST ${B}/segments/preview`]: { count: 42, sample: [{ id: 'p1', email: 'a@b.co' }], ms: 12 },
    });
    const bad = await client.callTool({ name: 'preview_segment', arguments: { definition: { all: [{ type: 'profile', field: 'bogus', op: 'eq', value: 1 }] } } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('Unknown profile field "bogus"');
    expect(calls).toHaveLength(0);
    const good = await client.callTool({ name: 'preview_segment', arguments: { definition: SEGMENT_EXAMPLES[0]!.definition } });
    expect(text(good)).toContain('42 profiles match');
  });

  it('request_campaign_send refuses on blocking preflight and explains pending approval', async () => {
    let blocking = ['Sending domain not verified'];
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`POST ${B}/campaigns/c1/preflight`]: () => [200, { audienceSize: 100, suppressed: 2, notSubscribed: 3, estimatedSends: 95, blocking, warnings: [], checks: [] }],
      [`POST ${B}/campaigns/c1/schedule`]: { id: 'c1', name: 'Fall', status: 'pending_approval' },
    });
    const r1 = await client.callTool({ name: 'request_campaign_send', arguments: { campaignId: 'c1', confirm: true } });
    expect(r1.isError).toBe(true);
    expect(text(r1)).toContain('Sending domain not verified');
    expect(calls.some((c) => c.path.endsWith('/schedule'))).toBe(false);

    blocking = [];
    const r2 = await client.callTool({ name: 'request_campaign_send', arguments: { campaignId: 'c1', confirm: true } });
    expect(r2.isError).toBeFalsy();
    expect(text(r2)).toContain('PENDING APPROVAL');
    expect(calls.filter((c) => c.path.endsWith('/schedule'))).toHaveLength(1);
    const post = calls.find((c) => c.path.endsWith('/schedule'))!;
    expect(post.headers['idempotency-key']).toBeTruthy();
  });

  it('request_campaign_send rejects a missing confirm flag', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES);
    const r = await client.callTool({ name: 'request_campaign_send', arguments: { campaignId: 'c1' } }).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('reports durable Shopify health without treating webhook silence as a failure', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`GET ${B}/integrations`]: {
        data: [{
          id: 'i1', type: 'shopify', status: 'connected', shop: 'acme.myshopify.com',
          lastReconciliationAt: '2026-09-29T10:00:00.000Z',
          health: {
            state: 'healthy', summary: 'Shopify is connected, historical data is imported, and recent changes are reconciled.',
            checks: [
              { key: 'connection', state: 'pass', detail: 'OAuth connection is active.' },
              { key: 'historical_sync', state: 'pass', detail: 'Historical sync completed.' },
              { key: 'reconciliation', state: 'pass', detail: 'Recent store changes were reconciled successfully.' },
            ],
          },
        }],
        providers: { shopify: { configured: true } },
      },
    });
    const r = await client.callTool({ name: 'integration_health', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Shopify acme.myshopify.com: healthy.');
    expect(text(r)).toContain('historical sync: pass');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', path: `${B}/integrations` });
  });

  it('starts a broad marketer diagnosis from the read-only operating brief', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`GET ${B}/operations/brief`]: {
        generatedAt: '2026-09-29T10:00:00.000Z', state: 'attention', blockers: 0, needsAttention: 1,
        summary: '1 area needs attention before scaling. Campaign preflight remains the final send gate.',
        areas: [
          { key: 'audience', label: 'Audience', state: 'pass', detail: '120 subscribed profiles can receive marketing email.', href: '/profiles' },
          { key: 'campaigns', label: 'Campaigns', state: 'attention', detail: '1 campaign awaits human approval.', href: '/campaigns' },
          { key: 'deliverability', label: 'Deliverability', state: 'pass', detail: 'Sending is active.', href: '/deliverability' },
        ],
      },
    });
    const r = await client.callTool({ name: 'operating_brief', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Marketing operating brief: attention.');
    expect(text(r)).toContain('Campaigns: attention — 1 campaign awaits human approval.');
    expect(text(r)).toContain('Campaign preflight remains the final send gate');
    expect(calls).toEqual([expect.objectContaining({ method: 'GET', path: `${B}/operations/brief` })]);
  });

  it('reads revenue opportunities and labels scenarios as planning arithmetic', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`GET ${B}/opportunities`]: {
        status: 'ready', computedAt: '2026-10-06T08:00:00.000Z', stale: false, refreshing: false, scenarios: [],
        report: {
          windowDays: 30, currency: 'USD', totals: { openEstimate: 3000, realized: 1200, open: 1, covered: 1, dismissed: 0 },
          opportunities: [
            { key: 'abandoned_checkout', category: 'revenue', state: 'open', title: 'Recover abandoned checkouts', summary: '500 checkouts from subscribers ended without an order in the last 30 days.',
              evidence: [], valueAtStake: { amount: 60000, currency: 'USD' }, estimate: { amount: 3000, currency: 'USD', rate: 0.05, basis: 'x', formula: 'abandoned checkout value × 5%' },
              realized: null, coveredBy: [], action: { kind: 'install_flow', label: 'Draft abandoned-checkout flow', href: '/flows/new?library=abandoned-cart', libraryId: 'abandoned-cart' }, dismissal: null },
            { key: 'welcome', category: 'revenue', state: 'covered', title: 'Welcome new subscribers', summary: '800 people subscribed.', evidence: [], valueAtStake: null, estimate: null,
              realized: { amount: 1200, currency: 'USD', orders: 15, windowDays: 30 }, coveredBy: [{ id: 'f1', name: 'Welcome' }], action: null, dismissal: null },
          ],
        },
      },
    });
    const r = await client.callTool({ name: 'revenue_opportunities', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('planning total USD 3,000/month');
    expect(text(r)).toContain('scenario USD 3,000/month (abandoned checkout value × 5%)');
    expect(text(r)).toContain('Next: draft library flow "abandoned-cart"');
    expect(text(r)).toContain('realized USD 1,200 from 15 orders in 30 days');
    expect(text(r)).toContain('not forecasts');
    expect(calls).toEqual([expect.objectContaining({ method: 'GET', path: `${B}/opportunities` })]);
  });

  it('create_flow_draft validates locally and returns advice', async () => {
    const { client, calls } = await connect(AGENT_DEFAULT_SCOPES, {
      [`POST ${B}/flows`]: ({ body }: { body: unknown }) => [201, { id: 'f9', name: (body as { name: string }).name, status: 'draft', definition: (body as { definition: unknown }).definition }],
    });
    const cyclic = { trigger: { type: 'api' }, entry: 'a', reentry: { mode: 'once' }, nodes: {
      a: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'b' },
      b: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'a' } } };
    const bad = await client.callTool({ name: 'create_flow_draft', arguments: { name: 'x', definition: cyclic } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('cycle');
    expect(calls).toHaveLength(0);

    const def = structuredClone(FLOW_EXAMPLES[0]!.definition);
    delete def.exitOn;
    const good = await client.callTool({ name: 'create_flow_draft', arguments: { name: 'Cart', definition: def } });
    expect(text(good)).toContain('Created draft flow f9');
    expect(text(good)).toContain('Placed Order');
  });

  it('list tools cap output at 50 items and pass nextCursor through', async () => {
    const data = Array.from({ length: 80 }, (_, i) => ({ id: `s${i}`, name: `Seg ${i}`, memberCount: i, evalStatus: 'ready', timeRelative: false }));
    const { client } = await connect(AGENT_DEFAULT_SCOPES, { [`GET ${B}/segments`]: { data, nextCursor: 'next123' } });
    const r = await client.callTool({ name: 'list_segments', arguments: {} });
    const sc = r.structuredContent as { data: unknown[]; nextCursor: string; omitted: number };
    expect(sc.data).toHaveLength(50);
    expect(sc.omitted).toBe(30);
    expect(sc.nextCursor).toBe('next123');
    expect(text(r)).toContain('cursor "next123"');
  });

  it('whoami reports unavailable tools', async () => {
    const { client } = await connect(AGENT_DEFAULT_SCOPES, {
      'GET /v1/auth/whoami': { principal: { type: 'api_key', keyId: 'k1', brandId: 'b1', scopes: AGENT_DEFAULT_SCOPES, isAgent: true }, isStaff: false, orgs: [] },
    });
    const r = await client.callTool({ name: 'whoami', arguments: {} });
    expect(text(r)).toContain('agent:k1');
    expect(text(r)).toContain('track_event (needs events:write)');
    expect(text(r)).toContain('require human approval');
  });

  it('serves DSL resources and prompts', async () => {
    const { client } = await connect(AGENT_DEFAULT_SCOPES);
    const res = await client.listResources();
    expect(res.resources.map((r) => r.uri).sort()).toEqual(['relay://docs/flow-dsl', 'relay://docs/segment-dsl']);
    const seg = await client.readResource({ uri: 'relay://docs/segment-dsl' });
    expect((seg.contents[0] as { text: string }).text).toContain('within_last_days');
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort();
    expect(prompts).toEqual(['build_abandoned_cart_flow', 'diagnose_deliverability']);
    const p = await client.getPrompt({ name: 'build_abandoned_cart_flow', arguments: {} });
    expect(JSON.stringify(p.messages)).toContain('Placed Order');
  });
});

describe('docs and helpers', () => {
  it('every DSL example is valid according to @relay/core', () => {
    for (const e of SEGMENT_EXAMPLES) expect(() => validateSegment(e.definition)).not.toThrow();
    for (const e of FLOW_EXAMPLES) expect(() => validateFlow(e.definition)).not.toThrow();
    expect(segmentDslMarkdown()).toContain('properties.<key>');
    expect(flowDslMarkdown()).toContain('wait_for_event');
  });

  it('flowAdvice is quiet for the recommended example', () => {
    expect(flowAdvice(FLOW_EXAMPLES[0]!.definition)).toEqual([]);
  });

  it('resolveContext uses the key brand/scopes and rejects mismatched RELAY_BRAND_ID', async () => {
    const { client } = fakeApi({ 'GET /v1/auth/whoami': { principal: { type: 'api_key', keyId: 'k1', brandId: 'b1', scopes: ['flows:read', 'bogus'], isAgent: true }, isStaff: false, orgs: [] } });
    await expect(resolveContext(client)).resolves.toMatchObject({ brandId: 'b1', scopes: ['flows:read'], actor: 'agent:k1' });
    await expect(resolveContext(client, 'b2')).rejects.toThrow(/does not match/);
  });

  it('resolveContext never grants send/activate to user principals', async () => {
    const { client } = fakeApi({ 'GET /v1/auth/whoami': { principal: { type: 'user', userId: 'u1' }, isStaff: false,
      orgs: [{ id: 'o', name: 'O', kind: 'brand', role: 'owner', brands: [{ id: 'b1', name: 'B', slug: 'b', sendStatus: 'active', reviewStatus: 'approved' }] }] } });
    const ctx = await resolveContext(client);
    expect(ctx.scopes).not.toContain('campaigns:send');
    expect(ctx.scopes).not.toContain('flows:activate');
  });
});
