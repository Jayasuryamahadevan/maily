import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertNoUserErrors, type GraphQLClient, type UserError } from './graphql.js';

/** Verify X-Shopify-Hmac-Sha256 over the RAW body bytes (re-serialized JSON will not match). */
export function verifyWebhookHmac(rawBody: Buffer | string, hmacHeader: string | null | undefined, secret: string): boolean {
  if (!hmacHeader) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  let got: Buffer;
  try {
    got = Buffer.from(hmacHeader, 'base64');
  } catch {
    return false;
  }
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export interface WebhookHeaders {
  topic: string;
  shop: string;
  webhookId: string;
  triggeredAt?: Date;
  apiVersion: string;
}

type HeaderBag = Record<string, string | string[] | undefined> | { get(name: string): string | null };

function header(h: HeaderBag, name: string): string | undefined {
  if (typeof (h as { get?: unknown }).get === 'function') {
    return (h as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const bag = h as Record<string, string | string[] | undefined>;
  const lower = name.toLowerCase();
  const key = Object.keys(bag).find((k) => k.toLowerCase() === lower);
  const v = key === undefined ? undefined : bag[key];
  return Array.isArray(v) ? v[0] : v;
}

/** Returns null if any required header is missing: treat as not-a-Shopify-webhook. */
export function parseWebhookHeaders(headers: HeaderBag): WebhookHeaders | null {
  const topic = header(headers, 'x-shopify-topic');
  const shop = header(headers, 'x-shopify-shop-domain');
  const webhookId = header(headers, 'x-shopify-webhook-id');
  const apiVersion = header(headers, 'x-shopify-api-version');
  if (!topic || !shop || !webhookId || !apiVersion) return null;
  const out: WebhookHeaders = { topic, shop, webhookId, apiVersion };
  const t = header(headers, 'x-shopify-triggered-at');
  if (t) {
    const d = new Date(t);
    // triggeredAt is used for reordering (delivery is unordered), so drop garbage rather than store NaN.
    if (!Number.isNaN(d.getTime())) out.triggeredAt = d;
  }
  return out;
}

/** GraphQL WebhookSubscriptionTopic enum → REST-style topic string sent in X-Shopify-Topic. */
export const WEBHOOK_TOPICS = {
  CUSTOMERS_CREATE: 'customers/create',
  CUSTOMERS_UPDATE: 'customers/update',
  CUSTOMERS_DELETE: 'customers/delete',
  // Available since 2022-10 (customer merge in admin). Needed so identity can merge the two Relay profiles.
  CUSTOMERS_MERGE: 'customers/merge',
  ORDERS_CREATE: 'orders/create',
  ORDERS_UPDATED: 'orders/updated',
  ORDERS_PAID: 'orders/paid',
  ORDERS_FULFILLED: 'orders/fulfilled',
  ORDERS_CANCELLED: 'orders/cancelled',
  REFUNDS_CREATE: 'refunds/create',
  CHECKOUTS_CREATE: 'checkouts/create',
  CHECKOUTS_UPDATE: 'checkouts/update',
  PRODUCTS_CREATE: 'products/create',
  PRODUCTS_UPDATE: 'products/update',
  APP_UNINSTALLED: 'app/uninstalled',
  BULK_OPERATIONS_FINISH: 'bulk_operations/finish',
} as const;

export type WebhookTopicEnum = keyof typeof WEBHOOK_TOPICS;
export type WebhookTopic = (typeof WEBHOOK_TOPICS)[WebhookTopicEnum];

export const LIST_WEBHOOKS_QUERY = /* GraphQL */ `
  query RelayListWebhooks($after: String) {
    webhookSubscriptions(first: 100, after: $after) {
      edges { node { id topic uri } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export const CREATE_WEBHOOK_MUTATION = /* GraphQL */ `
  mutation RelayCreateWebhook($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
      webhookSubscription { id topic }
      userErrors { field message }
    }
  }
`;

interface ListResp {
  webhookSubscriptions: {
    edges: { node: { id: string; topic: string; uri?: string | null } }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

export interface RegisterResult {
  created: WebhookTopicEnum[];
  existing: WebhookTopicEnum[];
}

/**
 * Idempotent: safe to run on every install AND from nightly reconciliation, which is how we
 * recover subscriptions Shopify deleted after 8 failed deliveries.
 * Compliance topics are NOT registered here; they are declared in shopify.app.toml.
 */
export async function registerWebhooks(
  client: GraphQLClient,
  callbackUrl: string,
  topics: WebhookTopicEnum[] = Object.keys(WEBHOOK_TOPICS) as WebhookTopicEnum[],
): Promise<RegisterResult> {
  const have = new Set<string>();
  let after: string | null = null;
  do {
    const r: ListResp = await client.query<ListResp>(LIST_WEBHOOKS_QUERY, { after });
    for (const { node } of r.webhookSubscriptions.edges) {
      if (node.uri) have.add(`${node.topic}|${node.uri}`);
    }
    after = r.webhookSubscriptions.pageInfo.hasNextPage ? r.webhookSubscriptions.pageInfo.endCursor : null;
  } while (after);

  const result: RegisterResult = { created: [], existing: [] };
  for (const topic of topics) {
    if (have.has(`${topic}|${callbackUrl}`)) {
      result.existing.push(topic);
      continue;
    }
    const r = await client.query<{ webhookSubscriptionCreate: { userErrors: UserError[] } }>(CREATE_WEBHOOK_MUTATION, {
      topic,
      // `uri` replaced the deprecated `callbackUrl`/`endpoint` fields in 2025-04.
      sub: { uri: callbackUrl, format: 'JSON' },
    });
    assertNoUserErrors(r.webhookSubscriptionCreate, `webhookSubscriptionCreate(${topic})`);
    result.created.push(topic);
  }
  return result;
}
