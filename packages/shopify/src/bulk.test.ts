import { describe, expect, it } from 'vitest';
import type { GraphQLClient } from './graphql.js';
import { assembleBulkLines, BACKFILL_QUERIES, readBulkJsonl, startBulkQuery, waitForBulk } from './bulk.js';
import { fixture } from './test-helpers.js';

function streamingResponse(text: string, chunk = 7): Response {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (i >= bytes.length) return ctrl.close();
      ctrl.enqueue(bytes.slice(i, i + chunk));
      i += chunk;
    },
  });
  return new Response(body, { status: 200 });
}

describe('readBulkJsonl', () => {
  it('streams tiny chunks and reassembles children under parents', async () => {
    const text = fixture('bulk_orders.jsonl');
    const fetchImpl = (async () => streamingResponse(text)) as unknown as typeof fetch;
    const out = [];
    for await (const n of readBulkJsonl('https://storage/x.jsonl', fetchImpl)) out.push(n);
    expect(out).toHaveLength(2);
    expect(out[0]?.id).toBe('gid://shopify/Order/5836410061045');
    expect(out[0]?.children.map((c) => c.title)).toEqual(['Merino Crew Sock', 'Trail Runner Jacket']);
    expect(out[1]?.children).toEqual([]);
  });

  it('handles multi-byte UTF-8 split across chunks and a missing trailing newline', async () => {
    const text = '{"id":"gid://shopify/Product/1","title":"Café ☕"}\n{"id":"gid://shopify/Product/2","title":"日本"}';
    const fetchImpl = (async () => streamingResponse(text, 3)) as unknown as typeof fetch;
    const titles = [];
    for await (const n of readBulkJsonl('u', fetchImpl)) titles.push(n.title);
    expect(titles).toEqual(['Café ☕', '日本']);
  });

  it('attaches grandchildren and rejects orphans', async () => {
    const lines = [
      '{"id":"gid://shopify/Product/1"}',
      '{"id":"gid://shopify/ProductVariant/2","__parentId":"gid://shopify/Product/1"}',
      '{"id":"gid://shopify/InventoryLevel/3","__parentId":"gid://shopify/ProductVariant/2"}',
    ];
    const out = [];
    for await (const n of assembleBulkLines(lines)) out.push(n);
    expect(out[0]?.children[0]?.children[0]?.id).toBe('gid://shopify/InventoryLevel/3');
    await expect(async () => {
      for await (const _ of assembleBulkLines(['{"id":"a","__parentId":"missing"}'])) void _;
    }).rejects.toThrow(/unknown parent/);
  });

  it('throws on HTTP failure', async () => {
    const fetchImpl = (async () => new Response('gone', { status: 403 })) as unknown as typeof fetch;
    await expect(readBulkJsonl('u', fetchImpl).next()).rejects.toThrow(/403/);
  });
});

describe('bulk operations', () => {
  it('starts, polls until terminal', async () => {
    const statuses = ['RUNNING', 'RUNNING', 'COMPLETED'];
    const client: GraphQLClient = {
      async query<T>(q: string, v?: Record<string, unknown>): Promise<T> {
        if (q.includes('bulkOperationRunQuery')) {
          expect(v?.query).toBe(BACKFILL_QUERIES.orders);
          return { bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/1', status: 'CREATED' }, userErrors: [] } } as T;
        }
        const status = statuses.shift();
        return { node: { id: v?.id, status, url: status === 'COMPLETED' ? 'https://storage/r.jsonl' : null, errorCode: null, objectCount: '3' } } as T;
      },
    };
    const op = await startBulkQuery(client, BACKFILL_QUERIES.orders);
    const sleeps: number[] = [];
    const done = await waitForBulk(client, op.id, { pollMs: 10, sleep: async (ms) => void sleeps.push(ms) });
    expect(done).toMatchObject({ status: 'COMPLETED', url: 'https://storage/r.jsonl' });
    expect(sleeps).toEqual([10, 10]);
  });

  it('surfaces userErrors (e.g. concurrency limit)', async () => {
    const client: GraphQLClient = {
      async query<T>(): Promise<T> {
        return { bulkOperationRunQuery: { bulkOperation: null, userErrors: [{ field: null, message: 'A bulk query operation for this app and shop is already in progress', code: 'OPERATION_IN_PROGRESS' }] } } as T;
      },
    };
    await expect(startBulkQuery(client, '{ x }')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
  });

  it('times out', async () => {
    let t = 0;
    const client: GraphQLClient = { query: async <T>() => ({ node: { id: 'x', status: 'RUNNING' } }) as T };
    await expect(
      waitForBulk(client, 'x', { pollMs: 1000, timeoutMs: 2500, now: () => t, sleep: async (ms) => void (t += ms) }),
    ).rejects.toMatchObject({ code: 'BULK_TIMEOUT' });
  });
});
