import { describe, expect, it } from 'vitest';
import { RelayApiError, RelayClient, paginate, parseRetryAfter } from './client.js';

interface Call { url: string; init: RequestInit; headers: Record<string, string> }

function fakeFetch(responses: (Response | Error | ((c: Call) => Response))[]) {
  const calls: Call[] = [];
  const impl = async (url: string, init: RequestInit) => {
    const call = { url, init, headers: { ...(init.headers as Record<string, string>) } };
    calls.push(call);
    const next = responses.shift();
    if (!next) throw new Error('no more fake responses');
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(call) : next;
  };
  return { impl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(responses: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(responses);
  const sleeps: number[] = [];
  const c = new RelayClient({
    baseUrl: 'http://api.test/', apiKey: 'rk_live_k1_secret', fetchImpl: f.impl,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { c, calls: f.calls, sleeps };
}

describe('RelayClient', () => {
  it('sends bearer auth, user agent and query params', async () => {
    const { c, calls } = client([json(200, { data: [], nextCursor: null })]);
    await c.brand('b 1').profiles.search('jane@x.com', { limit: 10 });
    expect(calls[0]!.url).toBe('http://api.test/v1/brands/b%201/profiles?limit=10&q=jane%40x.com');
    expect(calls[0]!.headers.authorization).toBe('Bearer rk_live_k1_secret');
    expect(calls[0]!.headers['user-agent']).toMatch(/relay-sdk/);
    expect(calls[0]!.headers['idempotency-key']).toBeUndefined();
  });

  it('adds an Idempotency-Key to POSTs and keeps it across retries', async () => {
    const { c, calls, sleeps } = client([
      json(503, { error: { code: 'unavailable', message: 'x' } }),
      json(429, { error: { code: 'rate_limited', message: 'slow down' } }, { 'retry-after': '2' }),
      json(200, { eventId: 'e1', profileId: 'p1', duplicate: false }),
    ]);
    const r = await c.brand('b1').events.track({ profile: { email: 'a@b.co' }, metric: 'Viewed Product' });
    expect(r.eventId).toBe('e1');
    expect(calls).toHaveLength(3);
    const keys = calls.map((x) => x.headers['idempotency-key']);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
    expect(sleeps[1]).toBe(2000);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ profile: { email: 'a@b.co' }, metric: 'Viewed Product' });
  });

  it('uses a caller-provided idempotency key', async () => {
    const { c, calls } = client([json(200, { id: 's1' })]);
    await c.post('/v1/x', { a: 1 }, { idempotencyKey: 'my-key' });
    expect(calls[0]!.headers['idempotency-key']).toBe('my-key');
  });

  it('gives up after 3 retries and throws RelayApiError', async () => {
    const { c, calls } = client([json(502, {}), json(502, {}), json(502, {}), json(502, { error: { code: 'bad_gateway', message: 'upstream' } })]);
    const err = await c.whoami().catch((e) => e);
    expect(calls).toHaveLength(4);
    expect(err).toBeInstanceOf(RelayApiError);
    expect(err).toMatchObject({ status: 502, code: 'bad_gateway', message: 'upstream' });
  });

  it('does not retry client errors and exposes details', async () => {
    const { c, calls } = client([json(422, { error: { code: 'invalid_request', message: 'bad def', details: { path: '$.all[0]' } } })]);
    const err = await c.brand('b1').segments.preview({ all: [] }).catch((e) => e);
    expect(calls).toHaveLength(1);
    expect(err).toMatchObject({ status: 422, code: 'invalid_request', message: 'bad def', details: { path: '$.all[0]' } });
  });

  it('maps non-JSON errors to a default code', async () => {
    const { c } = client([new Response('nope', { status: 403 })]);
    await expect(c.whoami()).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('does not retry PATCH on 503 but does on 429', async () => {
    const a = client([json(503, {})]);
    await expect(a.c.brand('b1').flows.update('f1', { name: 'x' })).rejects.toMatchObject({ status: 503 });
    expect(a.calls).toHaveLength(1);
    const b = client([json(429, {}), json(200, { id: 'f1' })]);
    await b.c.brand('b1').flows.update('f1', { name: 'x' });
    expect(b.calls).toHaveLength(2);
  });

  it('retries network errors for idempotent requests', async () => {
    const { c, calls } = client([new TypeError('ECONNRESET'), json(200, { principal: { type: 'user', userId: 'u' }, isStaff: false, orgs: [] })]);
    const w = await c.whoami();
    expect(w.principal.type).toBe('user');
    expect(calls).toHaveLength(2);
  });

  it('handles 204 empty bodies', async () => {
    const { c } = client([new Response(null, { status: 204 })]);
    await expect(c.brand('b1').lists.delete('l1')).resolves.toBeUndefined();
  });

  it('routes campaign schedule and flow simulate correctly', async () => {
    const { c, calls } = client([json(200, { id: 'c1', status: 'pending_approval' }), json(200, { steps: [] })]);
    const b = c.brand('b1');
    await b.campaigns.schedule('c1', { sendAt: '2026-10-01T10:00:00Z' });
    await b.flows.simulate('f1', { profileId: 'p1' });
    expect(calls.map((x) => `${x.init.method} ${x.url}`)).toEqual([
      'POST http://api.test/v1/brands/b1/campaigns/c1/schedule',
      'POST http://api.test/v1/brands/b1/flows/f1/simulate',
    ]);
  });

  it('paginates across cursors', async () => {
    const { c, calls } = client([
      json(200, { data: [{ id: 1 }, { id: 2 }], nextCursor: 'c2' }),
      json(200, { data: [{ id: 3 }], nextCursor: null }),
    ]);
    const b = c.brand('b1');
    const ids: unknown[] = [];
    for await (const p of c.paginate((q) => b.audit.list(q))) ids.push((p as { id: unknown }).id);
    expect(ids).toEqual([1, 2, 3]);
    expect(calls[1]!.url).toContain('cursor=c2');
  });

  it('paginates unpaged collections that return only { data }', async () => {
    const { c, calls } = client([json(200, { data: [{ id: 's1' }, { id: 's2' }] })]);
    const ids: string[] = [];
    for await (const s of c.paginate((q) => c.brand('b1').segments.list(q))) ids.push(s.id);
    expect(ids).toEqual(['s1', 's2']);
    expect(calls).toHaveLength(1);
  });

  it('paginate() stops at maxItems and on repeated cursors', async () => {
    let n = 0;
    const out: number[] = [];
    for await (const x of paginate(async () => ({ data: [n++, n++], nextCursor: 'same' }))) out.push(x);
    expect(out).toEqual([0, 1, 2, 3]);
    const limited: number[] = [];
    for await (const x of paginate(async () => ({ data: [1, 2, 3], nextCursor: null }), { maxItems: 2 })) limited.push(x);
    expect(limited).toEqual([1, 2]);
  });

  it('parses Retry-After dates', () => {
    const now = Date.parse('2026-09-25T00:00:00Z');
    expect(parseRetryAfter('Fri, 25 Sep 2026 00:00:05 GMT', now)).toBe(5000);
    expect(parseRetryAfter('1.5')).toBe(1500);
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('caps Retry-After at maxDelayMs', async () => {
    const { c, sleeps } = client([json(429, {}, { 'retry-after': '3600' }), json(200, {})]);
    await c.brand('b1').billing.usage();
    expect(sleeps[0]).toBe(30_000);
  });
});
