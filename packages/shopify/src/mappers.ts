/**
 * Pure mappers: Shopify (GraphQL bulk nodes in camelCase AND REST-style webhook payloads
 * in snake_case) → Relay shapes. Both shapes must be accepted because backfill/reconciliation
 * use GraphQL while real-time uses webhooks, and they must converge on identical records.
 */
import { METRICS, type MetricName } from '@relay/core';

type Obj = Record<string, unknown>;

// ---------- small defensive helpers ----------

function obj(v: unknown): Obj | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined;
}
function pick(x: Obj, ...keys: string[]): unknown {
  for (const k of keys) {
    const v = x[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}
function str(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() === '' ? null : v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  return null;
}
/** gid://shopify/Customer/123 → "123"; 123 → "123". Keeps IDs identical across GraphQL and webhooks. */
export function shopifyId(v: unknown): string | null {
  const s = str(v);
  if (s === null) return null;
  const m = /^gid:\/\/shopify\/[^/]+\/([^/?]+)/.exec(s);
  return m ? m[1]! : s;
}
/** Accepts "12.50", 12.5, { amount }, { shopMoney: { amount } }. */
function money(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const n = Number(v);
    return v.trim() !== '' && Number.isFinite(n) ? n : null;
  }
  const o = obj(v);
  if (!o) return null;
  if (o.shopMoney !== undefined) return money(o.shopMoney);
  if (o.shop_money !== undefined) return money(o.shop_money);
  if (o.amount !== undefined) return money(o.amount);
  return null;
}
function moneyCurrency(v: unknown): string | null {
  const o = obj(v);
  if (!o) return null;
  const sm = obj(o.shopMoney) ?? obj(o.shop_money) ?? o;
  return str(pick(sm, 'currencyCode', 'currency_code'));
}
function date(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
function tags(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((t) => String(t).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((t) => t.trim()).filter(Boolean);
  return [];
}
function lower(v: unknown): string | null {
  const s = str(v);
  return s ? s.toLowerCase() : null;
}
function email(v: unknown): string | null {
  const s = str(v);
  return s ? s.trim().toLowerCase() : null;
}
/** GraphQL connection ({edges:[{node}]} or {nodes}) or plain array → array of objects. */
function list(v: unknown): Obj[] {
  if (Array.isArray(v)) return v.map(obj).filter((x): x is Obj => !!x);
  const o = obj(v);
  if (!o) return [];
  if (Array.isArray(o.nodes)) return list(o.nodes);
  if (Array.isArray(o.edges)) return o.edges.map((e) => obj(obj(e)?.node)).filter((x): x is Obj => !!x);
  return [];
}
function requireId(x: Obj, kind: string, ...keys: string[]): string {
  const id = shopifyId(pick(x, ...keys));
  if (!id) throw new Error(`Shopify ${kind} payload has no id`);
  return id;
}
function childrenOfType(x: Obj, gidType: string): Obj[] {
  // Bulk JSONL children (see readBulkJsonl) carry gids we can type-discriminate on.
  return list(x.children).filter((c) => typeof c.id === 'string' && c.id.startsWith(`gid://shopify/${gidType}/`));
}

// ---------- customers ----------

export type Consent = 'subscribed' | 'unsubscribed' | 'never_subscribed';

export interface RelayCustomer {
  externalId: string;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  country: string | null;
  tags: string[];
  consent: Consent;
  consentUpdatedAt: Date | null;
  optInLevel?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Shopify states: subscribed | unsubscribed | not_subscribed | pending | redacted | invalid.
 * pending = awaiting double opt-in confirmation, so NOT yet consent.
 * redacted/invalid → unsubscribed: we must never mail them, and unlike never_subscribed a
 * later signup form must not silently re-subscribe a redacted address.
 */
export function mapConsentState(state: unknown): Consent {
  switch (lower(state)) {
    case 'subscribed':
      return 'subscribed';
    case 'unsubscribed':
    case 'redacted':
    case 'invalid':
      return 'unsubscribed';
    default:
      return 'never_subscribed';
  }
}

export function mapCustomer(input: unknown): RelayCustomer {
  const x = obj(input) ?? {};
  const dea = obj(x.defaultEmailAddress);
  // Legacy GraphQL (emailMarketingConsent) and webhook (email_marketing_consent) shapes.
  const emc = obj(x.emailMarketingConsent) ?? obj(x.email_marketing_consent);
  const state = pick(dea ?? {}, 'marketingState') ?? pick(emc ?? {}, 'marketingState', 'state');
  const optIn = lower(pick(dea ?? {}, 'marketingOptInLevel') ?? pick(emc ?? {}, 'marketingOptInLevel', 'opt_in_level'));
  const consentUpdatedAt = date(pick(dea ?? {}, 'marketingUpdatedAt') ?? pick(emc ?? {}, 'consentUpdatedAt', 'consent_updated_at'));
  const addr = obj(pick(x, 'defaultAddress', 'default_address')) ?? {};
  const createdAt = date(pick(x, 'createdAt', 'created_at'));
  const updatedAt = date(pick(x, 'updatedAt', 'updated_at'));
  const out: RelayCustomer = {
    externalId: requireId(x, 'customer', 'id', 'admin_graphql_api_id'),
    email: email(pick(dea ?? {}, 'emailAddress') ?? x.email),
    phone: str(pick(obj(x.defaultPhoneNumber) ?? {}, 'phoneNumber') ?? x.phone),
    firstName: str(pick(x, 'firstName', 'first_name')),
    lastName: str(pick(x, 'lastName', 'last_name')),
    country: str(pick(addr, 'countryCodeV2', 'country_code', 'countryCode')),
    tags: tags(x.tags),
    consent: mapConsentState(state),
    consentUpdatedAt,
    createdAt: createdAt ?? updatedAt ?? new Date(0),
    updatedAt: updatedAt ?? createdAt ?? new Date(0),
  };
  if (optIn) out.optInLevel = optIn;
  return out;
}

// ---------- line items ----------

export interface RelayLineItem {
  productId: string | null;
  variantId: string | null;
  title: string;
  quantity: number;
  price: number;
  sku: string | null;
}

function mapLineItem(li: Obj): RelayLineItem {
  const product = obj(li.product);
  const variant = obj(li.variant);
  return {
    productId: shopifyId(pick(li, 'product_id') ?? product?.id),
    variantId: shopifyId(pick(li, 'variant_id') ?? variant?.id),
    title: str(pick(li, 'title', 'name')) ?? '',
    quantity: Number(pick(li, 'quantity') ?? 0) || 0,
    price: money(pick(li, 'originalUnitPriceSet', 'price', 'price_set', 'originalUnitPrice')) ?? 0,
    sku: str(li.sku),
  };
}

function lineItemsOf(x: Obj): RelayLineItem[] {
  const direct = list(pick(x, 'line_items', 'lineItems'));
  const items = direct.length > 0 ? direct : childrenOfType(x, 'LineItem');
  return items.map(mapLineItem);
}

// ---------- orders ----------

export type OrderStatus = 'placed' | 'paid' | 'fulfilled' | 'cancelled' | 'refunded' | 'partially_refunded';

export interface RelayOrder {
  externalId: string;
  name: string | null;
  customerExternalId: string | null;
  email: string | null;
  placedAt: Date;
  updatedAt: Date;
  fulfilledAt: Date | null;
  currency: string;
  total: number;
  refunded: number;
  status: OrderStatus;
  tags: string[];
  lineItems: RelayLineItem[];
  checkoutToken: string | null;
}

function refundAmount(r: Obj): number {
  const set = money(pick(r, 'totalRefundedSet', 'total_refunded_set'));
  if (set !== null) return set;
  // Webhook refunds: successful refund transactions are the money actually returned.
  const tx = list(r.transactions).filter((t) => lower(t.kind) === 'refund' && (t.status === undefined || lower(t.status) === 'success'));
  if (tx.length > 0) return tx.reduce((s, t) => s + (money(t.amount) ?? 0), 0);
  return list(pick(r, 'refund_line_items')).reduce((s, rli) => s + (money(pick(rli, 'subtotal')) ?? 0), 0);
}

export function mapOrder(input: unknown): RelayOrder {
  const x = obj(input) ?? {};
  const customer = obj(x.customer);
  const total = money(pick(x, 'totalPriceSet', 'total_price_set', 'total_price', 'totalPrice')) ?? 0;
  const refundedTop = money(pick(x, 'totalRefundedSet', 'total_refunded_set'));
  const refunds = list(x.refunds);
  const refunded = refundedTop ?? refunds.reduce((s, r) => s + refundAmount(r), 0);
  const financial = lower(pick(x, 'financial_status', 'displayFinancialStatus'));
  const fulfillment = lower(pick(x, 'fulfillment_status', 'displayFulfillmentStatus'));
  const cancelledAt = date(pick(x, 'cancelled_at', 'cancelledAt'));

  // Precedence: terminal money states outrank fulfilment, which outranks payment.
  let status: OrderStatus = 'placed';
  if (cancelledAt) status = 'cancelled';
  else if (financial === 'refunded' || (total > 0 && refunded >= total)) status = 'refunded';
  else if (financial === 'partially_refunded' || refunded > 0) status = 'partially_refunded';
  else if (fulfillment === 'fulfilled') status = 'fulfilled';
  else if (financial === 'paid') status = 'paid';

  const fulfillments = list(x.fulfillments);
  const fulfilledAt =
    fulfillments
      .map((f) => date(pick(f, 'created_at', 'createdAt')))
      .filter((d): d is Date => !!d)
      .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

  const createdAt = date(pick(x, 'created_at', 'createdAt'));
  const placedAt = date(pick(x, 'processed_at', 'processedAt')) ?? createdAt ?? new Date(0);
  return {
    externalId: requireId(x, 'order', 'id', 'admin_graphql_api_id'),
    name: str(x.name),
    customerExternalId: shopifyId(customer?.id),
    email: email(pick(x, 'email', 'contact_email') ?? customer?.email),
    placedAt,
    updatedAt: date(pick(x, 'updated_at', 'updatedAt')) ?? placedAt,
    fulfilledAt,
    currency:
      str(pick(x, 'currency', 'currencyCode')) ?? moneyCurrency(pick(x, 'totalPriceSet', 'total_price_set')) ?? 'USD',
    total,
    refunded,
    status,
    tags: tags(x.tags),
    lineItems: lineItemsOf(x),
    checkoutToken: str(pick(x, 'checkout_token', 'checkoutToken')),
  };
}

// ---------- refunds (refunds/create payload is a Refund, not an Order) ----------

export interface RelayRefund {
  externalId: string;
  orderExternalId: string;
  amount: number;
  currency: string | null;
  createdAt: Date;
  lineItems: RelayLineItem[];
}

export function mapRefund(input: unknown): RelayRefund {
  const x = obj(input) ?? {};
  const orderId = shopifyId(pick(x, 'order_id') ?? obj(x.order)?.id);
  if (!orderId) throw new Error('Shopify refund payload has no order_id');
  const tx = list(x.transactions)[0];
  return {
    externalId: requireId(x, 'refund', 'id', 'admin_graphql_api_id'),
    orderExternalId: orderId,
    amount: refundAmount(x),
    currency: str(tx?.currency) ?? moneyCurrency(pick(x, 'totalRefundedSet', 'total_refunded_set')),
    createdAt: date(pick(x, 'created_at', 'createdAt', 'processed_at')) ?? new Date(0),
    lineItems: list(pick(x, 'refund_line_items', 'refundLineItems')).map((rli) => {
      const li = obj(pick(rli, 'line_item', 'lineItem')) ?? {};
      return { ...mapLineItem(li), quantity: Number(rli.quantity ?? 0) || 0 };
    }),
  };
}

// ---------- checkouts ----------

export interface RelayCheckout {
  externalId: string;
  email: string | null;
  customerExternalId: string | null;
  recoveryUrl: string | null;
  total: number;
  currency: string;
  lineItems: RelayLineItem[];
  updatedAt: Date;
  completedAt: Date | null;
}

export function mapCheckout(input: unknown): RelayCheckout {
  const x = obj(input) ?? {};
  // Token, not numeric id: orders reference checkouts by checkout_token, which lets us close the abandoned-cart flow on purchase.
  const token = str(pick(x, 'token', 'cart_token'));
  if (!token) throw new Error('Shopify checkout payload has no token');
  const createdAt = date(pick(x, 'created_at', 'createdAt'));
  return {
    externalId: token,
    email: email(pick(x, 'email', 'contact_email') ?? obj(x.customer)?.email),
    customerExternalId: shopifyId(obj(x.customer)?.id),
    recoveryUrl: str(pick(x, 'abandoned_checkout_url', 'abandonedCheckoutUrl')),
    total: money(pick(x, 'total_price', 'totalPriceSet', 'totalPrice')) ?? 0,
    currency: str(pick(x, 'presentment_currency', 'currency', 'currencyCode')) ?? 'USD',
    lineItems: lineItemsOf(x),
    updatedAt: date(pick(x, 'updated_at', 'updatedAt')) ?? createdAt ?? new Date(0),
    completedAt: date(pick(x, 'completed_at', 'completedAt')),
  };
}

// ---------- products ----------

export interface RelayProduct {
  externalId: string;
  title: string;
  handle: string;
  url: string;
  imageUrl: string | null;
  price: number | null;
  status: string;
}

export function mapProduct(input: unknown, shopDomain: string): RelayProduct {
  const x = obj(input) ?? {};
  const handle = str(x.handle) ?? '';
  const image =
    str(obj(obj(obj(x.featuredMedia)?.preview)?.image)?.url) ??
    str(obj(x.featuredImage)?.url) ??
    str(obj(x.image)?.src) ??
    str(list(x.images)[0]?.src);
  const variantPrices = list(x.variants)
    .map((v) => money(v.price))
    .filter((n): n is number => n !== null);
  const minVariant = obj(obj(x.priceRangeV2)?.minVariantPrice) ?? obj(obj(x.priceRange)?.minVariantPrice);
  return {
    externalId: requireId(x, 'product', 'id', 'admin_graphql_api_id'),
    title: str(x.title) ?? '',
    handle,
    // onlineStoreUrl is null for unpublished products; fall back to myshopify URL (redirects to primary domain).
    url: str(x.onlineStoreUrl) ?? `https://${shopDomain}/products/${handle}`,
    imageUrl: image,
    price: minVariant ? money(minVariant) : variantPrices.length ? Math.min(...variantPrices) : null,
    status: lower(x.status) ?? 'active',
  };
}

// ---------- events ----------

export interface RelayEvent {
  metric: MetricName;
  occurredAt: Date;
  properties: Record<string, unknown>;
  value?: number;
  idempotencyKey: string;
  profile: { email?: string; externalId?: string };
}

/** Tolerates callers passing a RelayOrder (legacy usage) instead of a RelayRefund. */
function asRefund(m: unknown): RelayRefund {
  const x = obj(m) ?? {};
  if (typeof x.orderExternalId === 'string') return x as unknown as RelayRefund;
  const o = x as unknown as RelayOrder;
  return { externalId: o.externalId, orderExternalId: o.externalId, amount: o.refunded ?? 0, currency: o.currency ?? null, createdAt: o.updatedAt ?? new Date(), lineItems: [] };
}

function profileOf(m: { email: string | null; customerExternalId: string | null }): RelayEvent['profile'] {
  const p: RelayEvent['profile'] = {};
  if (m.email) p.email = m.email;
  if (m.customerExternalId) p.externalId = m.customerExternalId;
  return p;
}

export function toRelayEvents(topic: 'orders/create' | 'orders/fulfilled', mapped: RelayOrder): RelayEvent[];
export function toRelayEvents(topic: 'refunds/create', mapped: RelayRefund, order?: RelayOrder): RelayEvent[];
export function toRelayEvents(topic: 'checkouts/create' | 'checkouts/update', mapped: RelayCheckout): RelayEvent[];
export function toRelayEvents(topic: string, mapped: unknown, order?: RelayOrder): RelayEvent[];
export function toRelayEvents(topic: string, mapped: unknown, order?: RelayOrder): RelayEvent[] {
  switch (topic) {
    case 'orders/create': {
      const o = mapped as RelayOrder;
      const profile = profileOf(o);
      const base = { orderId: o.externalId, orderName: o.name, currency: o.currency };
      const events: RelayEvent[] = [
        {
          metric: METRICS.placedOrder,
          occurredAt: o.placedAt,
          value: o.total,
          idempotencyKey: `shopify:order:${o.externalId}:placed`,
          profile,
          properties: {
            ...base,
            total: o.total,
            tags: o.tags,
            itemCount: o.lineItems.reduce((s, li) => s + li.quantity, 0),
            items: o.lineItems,
            productIds: o.lineItems.map((li) => li.productId).filter(Boolean),
            checkoutToken: o.checkoutToken,
          },
        },
      ];
      o.lineItems.forEach((li, n) => {
        events.push({
          metric: METRICS.orderedProduct,
          occurredAt: o.placedAt,
          value: li.price * li.quantity,
          idempotencyKey: `shopify:order:${o.externalId}:li:${n}`,
          profile,
          properties: { ...base, ...li },
        });
      });
      return events;
    }
    case 'orders/fulfilled': {
      const o = mapped as RelayOrder;
      return [
        {
          metric: METRICS.fulfilledOrder,
          occurredAt: o.fulfilledAt ?? o.updatedAt,
          value: o.total,
          idempotencyKey: `shopify:order:${o.externalId}:fulfilled`,
          profile: profileOf(o),
          properties: { orderId: o.externalId, orderName: o.name, currency: o.currency, total: o.total, items: o.lineItems },
        },
      ];
    }
    case 'refunds/create': {
      const r = asRefund(mapped);
      // Refund payloads carry no customer; the caller passes the stored order to attribute it.
      const profile = order ? profileOf(order) : {};
      return [
        {
          metric: METRICS.refundedOrder,
          occurredAt: r.createdAt,
          value: r.amount,
          idempotencyKey: `shopify:refund:${r.externalId}`,
          profile,
          properties: { orderId: r.orderExternalId, refundId: r.externalId, currency: r.currency ?? order?.currency ?? null, amount: r.amount, items: r.lineItems },
        },
      ];
    }
    case 'checkouts/create':
    case 'checkouts/update': {
      const c = mapped as RelayCheckout;
      // Shopify completes a checkout via checkouts/update; that is a purchase, not an abandonment signal.
      if (c.completedAt) return [];
      // No email/customer yet = nobody to recover; the event would only create an anonymous profile.
      if (!c.email && !c.customerExternalId) return [];
      return [
        {
          metric: METRICS.startedCheckout,
          occurredAt: c.updatedAt,
          value: c.total,
          // One key per checkout token: updates refresh nothing and never re-trigger abandoned-cart flows.
          idempotencyKey: `shopify:checkout:${c.externalId}:started`,
          profile: profileOf(c),
          properties: { checkoutToken: c.externalId, total: c.total, currency: c.currency, items: c.lineItems, recoveryUrl: c.recoveryUrl },
        },
      ];
    }
    // orders/updated (and orders/paid, orders/cancelled): NO event. They correct the order
    // record (upsert by order id). Late tags or edits must update the existing order, not
    // append new events, otherwise flows re-fire and revenue double counts.
    default:
      return [];
  }
}
