import { afterAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpServer } from './http.js';

const seen: { path: string; auth: string | undefined }[] = [];
const fetchImpl = async (input: string, init: RequestInit) => {
  const u = new URL(input);
  const auth = (init.headers as Record<string, string>).authorization;
  seen.push({ path: u.pathname, auth });
  if (auth !== 'Bearer rk_live_good' && auth !== 'Bearer rk_live_other') {
    return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'bad key' } }), { status: 401 });
  }
  if (u.pathname === '/v1/auth/whoami') {
    return Response.json({ principal: { type: 'api_key', keyId: 'k1', brandId: 'b1', scopes: ['flows:read'], isAgent: true }, isStaff: false, orgs: [] });
  }
  if (u.pathname === '/v1/brands/b1/flows') return Response.json({ data: [{ id: 'f1', name: 'Welcome', status: 'live', definition: { trigger: { type: 'api' } } }], nextCursor: null });
  return new Response('{}', { status: 404 });
};

const server = startHttpServer({ apiUrl: 'http://api.test', port: 0, fetchImpl, log: () => {} });
await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('HTTP transport', () => {
  it('rejects requests without a bearer key', async () => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
  });

  it('accepts only bounded JSON-RPC input', async () => {
    const res = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer rk_live_good', 'content-type': 'text/plain' }, body: '{}' });
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({ error: { message: 'Content-Type must be application/json' } });
  });

  it('rejects an invalid key at initialize', async () => {
    const client = new Client({ name: 't', version: '0' });
    const t = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer rk_live_bad' } } });
    await expect(client.connect(t)).rejects.toThrow();
  });

  it('round-trips a tool call, forwarding the caller key to the API', async () => {
    const client = new Client({ name: 't', version: '0' });
    const t = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer rk_live_good' } } });
    await client.connect(t);
    const tools = (await client.listTools()).tools.map((x) => x.name);
    expect(tools).toContain('list_flows');
    expect(tools).not.toContain('create_flow_draft');
    const r = await client.callTool({ name: 'list_flows', arguments: {} });
    expect((r.content as { text: string }[])[0]!.text).toContain('f1 "Welcome" live');
    const flowCall = seen.find((s) => s.path === '/v1/brands/b1/flows')!;
    expect(flowCall.auth).toBe('Bearer rk_live_good');

    // Stateless mode deliberately returns no session id, so this same flow can be served by
    // different replicas without sticky routing or in-memory credential state.
    expect(t.sessionId).toBeUndefined();
    await client.close();
  });
});
