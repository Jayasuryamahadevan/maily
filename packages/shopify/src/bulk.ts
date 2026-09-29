import { assertNoUserErrors, ShopifyApiError, type FetchLike, type GraphQLClient, type UserError } from './graphql.js';

export type BulkStatus = 'CREATED' | 'RUNNING' | 'COMPLETED' | 'CANCELING' | 'CANCELED' | 'FAILED' | 'EXPIRED';

export interface BulkOperation {
  id: string;
  status: BulkStatus;
  errorCode: string | null;
  url: string | null;
  partialDataUrl: string | null;
  objectCount: string;
  createdAt?: string;
  completedAt?: string | null;
}

const BULK_FIELDS = 'id status errorCode url partialDataUrl objectCount createdAt completedAt';

const RUN_MUTATION = /* GraphQL */ `
  mutation RelayBulkRun($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { ${BULK_FIELDS} }
      userErrors { field message code }
    }
  }
`;

const NODE_QUERY = /* GraphQL */ `
  query RelayBulkNode($id: ID!) {
    node(id: $id) { ... on BulkOperation { ${BULK_FIELDS} } }
  }
`;

/**
 * Starts a bulk query. Up to 5 may run concurrently per shop (2026-01+); beyond that
 * userErrors come back and assertNoUserErrors throws a non-retryable ShopifyApiError.
 */
export async function startBulkQuery(client: GraphQLClient, query: string): Promise<BulkOperation> {
  const r = await client.query<{ bulkOperationRunQuery: { bulkOperation: BulkOperation | null; userErrors: UserError[] } }>(
    RUN_MUTATION,
    { query },
  );
  assertNoUserErrors(r.bulkOperationRunQuery, 'bulkOperationRunQuery');
  const op = r.bulkOperationRunQuery.bulkOperation;
  if (!op) throw new ShopifyApiError('bulkOperationRunQuery returned no operation', { code: 'BULK_START_FAILED' });
  return op;
}

/** Throws BULK_NOT_FOUND if the id is unknown (e.g. expired after 7 days), so callers can restart the stage. */
export async function getBulkOperation(client: GraphQLClient, id: string): Promise<BulkOperation> {
  const r = await client.query<{ node: BulkOperation | null }>(NODE_QUERY, { id });
  if (!r.node || !r.node.id) throw new ShopifyApiError(`bulk operation ${id} not found`, { code: 'BULK_NOT_FOUND' });
  return r.node;
}

const TERMINAL: ReadonlySet<BulkStatus> = new Set(['COMPLETED', 'CANCELED', 'FAILED', 'EXPIRED']);

/**
 * Polling fallback. Prefer the bulk_operations/finish webhook in production; this exists
 * because webhook delivery is not guaranteed.
 */
export async function waitForBulk(
  client: GraphQLClient,
  id: string,
  o: { pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<BulkOperation> {
  const pollMs = o.pollMs ?? 5_000;
  const timeoutMs = o.timeoutMs ?? 60 * 60_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const deadline = now() + timeoutMs;
  for (;;) {
    const op = await getBulkOperation(client, id);
    if (TERMINAL.has(op.status)) return op;
    if (now() + pollMs > deadline) throw new ShopifyApiError(`bulk operation ${id} timed out (${op.status})`, { code: 'BULK_TIMEOUT', retryable: true });
    await sleep(pollMs);
  }
}

export type BulkNode = Record<string, unknown> & { id?: string; children: BulkNode[] };

/**
 * Streams a bulk JSONL result and reassembles nested connections.
 * Shopify flattens connections into separate lines carrying `__parentId`, and guarantees
 * children follow their parent, so a parent is complete once the next top-level line starts.
 * Grandchildren (parentId → a child) are attached to that child.
 */
export async function* readBulkJsonl(url: string, fetchImpl: FetchLike = fetch): AsyncGenerator<BulkNode> {
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new ShopifyApiError(`bulk download failed: HTTP ${res.status}`, { code: 'BULK_DOWNLOAD', status: res.status, retryable: res.status >= 500 });
  yield* assembleBulkLines(readLines(res.body));
}

async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) yield line;
      }
    }
    buf += decoder.decode();
    if (buf.trim()) yield buf;
  } finally {
    reader.releaseLock();
  }
}

export async function* assembleBulkLines(lines: AsyncIterable<string> | Iterable<string>): AsyncGenerator<BulkNode> {
  let current: BulkNode | null = null;
  // Index of nodes in the current tree only, so memory stays O(one parent + its children).
  let index = new Map<string, BulkNode>();
  for await (const line of lines) {
    const raw = JSON.parse(line) as Record<string, unknown>;
    const parentId = typeof raw.__parentId === 'string' ? raw.__parentId : undefined;
    const node = { ...raw, children: [] } as BulkNode;
    if (!parentId) {
      if (current) yield current;
      current = node;
      index = new Map();
      if (typeof node.id === 'string') index.set(node.id, node);
      continue;
    }
    const parent = index.get(parentId);
    if (!parent) {
      // Should not happen given Shopify's ordering guarantee; fail loudly rather than silently drop line items.
      throw new ShopifyApiError(`bulk JSONL child references unknown parent ${parentId}`, { code: 'BULK_ORPHAN' });
    }
    parent.children.push(node);
    if (typeof node.id === 'string') index.set(node.id, node);
  }
  if (current) yield current;
}

/**
 * Backfill queries. Kept to <=5 connections / 2 nesting levels (bulk limits).
 * Customer uses the 2025+ `defaultEmailAddress`/`defaultPhoneNumber` shapes: the legacy
 * `email`/`phone`/`emailMarketingConsent` fields are deprecated and risk removal; mappers accept both.
 */
export const BACKFILL_QUERIES = {
  customers: /* GraphQL */ `
{
  customers {
    edges {
      node {
        id
        firstName
        lastName
        tags
        createdAt
        updatedAt
        defaultEmailAddress { emailAddress marketingState marketingOptInLevel marketingUpdatedAt }
        defaultPhoneNumber { phoneNumber }
        defaultAddress { countryCodeV2 }
      }
    }
  }
}`,
  orders: /* GraphQL */ `
{
  orders {
    edges {
      node {
        id
        name
        email
        createdAt
        processedAt
        updatedAt
        cancelledAt
        tags
        displayFinancialStatus
        displayFulfillmentStatus
        currencyCode
        customer { id }
        totalPriceSet { shopMoney { amount currencyCode } }
        totalRefundedSet { shopMoney { amount currencyCode } }
        refunds { id createdAt totalRefundedSet { shopMoney { amount currencyCode } } }
        fulfillments { createdAt }
        lineItems {
          edges {
            node {
              id
              title
              quantity
              sku
              product { id }
              variant { id }
              originalUnitPriceSet { shopMoney { amount currencyCode } }
            }
          }
        }
      }
    }
  }
}`,
  products: /* GraphQL */ `
{
  products {
    edges {
      node {
        id
        title
        handle
        status
        onlineStoreUrl
        updatedAt
        featuredMedia { preview { image { url } } }
        priceRangeV2 { minVariantPrice { amount currencyCode } }
      }
    }
  }
}`,
} as const;
