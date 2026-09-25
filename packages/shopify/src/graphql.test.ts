import { describe, expect, it } from 'vitest';
import { ShopifyApiError, ShopifyAuthError, ShopifyGraphQL, assertNoUserErrors } from './graphql.js';
import { jsonResponse } from './test-helpers.js';

function setup(responses: (() => Response | Promise<Response>)[]) {
  const sleeps: number[] = [];
  let t = 0;
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next();
  }) as unknown as typeof fetch;
  const client = new ShopifyGraphQL({
    shop: 'a.myshopify.com',
    accessToken: 'tok',
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
    random: () => 0.5,
    maxRetries: 3,
  });
  return { client, sleeps, calls };
}

const cost = (available: number, requested = 10) => ({
  cost: { requestedQueryCost: requested, actualQueryCost: requested, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: available, restoreRate: 100 } },
});

describe('ShopifyGraphQL', () => {
  it('posts to the versioned endpoint with the token', async () => {
    const { client, calls } = setup([() => jsonResponse({ data: { shop: { name: 'A' } }, extensions: cost(1990) })]);
    await expect(client.query('{ shop { name } }')).resolves.toEqual({ shop: { name: 'A' } });
    expect(calls[0]?.url).toBe('https://a.myshopify.com/admin/api/2026-07/graphql.json');
    expect((calls[0]?.init.headers as Record<string, string>)['X-Shopify-Access-Token']).toBe('tok');
  });

  it('waits proactively when the bucket cannot cover the last known cost of the query', async () => {
    const { client, sleeps } = setup([
      () => jsonResponse({ data: {}, extensions: cost(100, 300) }),
      () => jsonResponse({ data: {}, extensions: cost(1800, 300) }),
    ]);
    await client.query('{ big }');
    await client.query('{ big }');
    // Need 300, have 100, restore 100/s → wait 2s.
    expect(sleeps).toEqual([2000]);
  });

  it('retries THROTTLED errors after waiting for the bucket', async () => {
    const { client, sleeps, calls } = setup([
      () => jsonResponse({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: cost(0, 50) }),
      () => jsonResponse({ data: { ok: true }, extensions: cost(1950) }),
    ]);
    await expect(client.query('{ q }')).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([500]);
  });

  it('honours Retry-After on 429 and retries 5xx / network errors', async () => {
    const { client, sleeps } = setup([
      () => new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } }),
      () => new Response('oops', { status: 502 }),
      () => {
        throw new TypeError('fetch failed');
      },
      () => jsonResponse({ data: { ok: 1 } }),
    ]);
    await expect(client.query('{ q }')).resolves.toEqual({ ok: 1 });
    expect(sleeps[0]).toBe(2000);
    expect(sleeps).toHaveLength(3);
  });

  it('gives up after maxRetries with a retryable error', async () => {
    const { client } = setup(Array.from({ length: 4 }, () => () => new Response('x', { status: 503 })));
    const err = await client.query('{ q }').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShopifyApiError);
    expect((err as ShopifyApiError).retryable).toBe(true);
    expect((err as ShopifyApiError).status).toBe(503);
  });

  it('throws non-retryable ShopifyAuthError on 401/403', async () => {
    const { client, calls } = setup([() => new Response('[API] Invalid API key or access token', { status: 401 })]);
    const err = await client.query('{ q }').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShopifyAuthError);
    expect((err as ShopifyAuthError).retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('throws ShopifyApiError on other GraphQL errors without retrying', async () => {
    const { client, calls } = setup([() => jsonResponse({ errors: [{ message: "Field 'x' doesn't exist", extensions: { code: 'undefinedField' } }] })]);
    await expect(client.query('{ x }')).rejects.toMatchObject({ code: 'undefinedField', retryable: false });
    expect(calls).toHaveLength(1);
  });

  it('assertNoUserErrors', () => {
    expect(() => assertNoUserErrors({ userErrors: [] })).not.toThrow();
    expect(() => assertNoUserErrors({ userErrors: [{ message: 'nope', code: 'INVALID' }] }, 'op')).toThrow(/op failed: nope/);
  });
});
