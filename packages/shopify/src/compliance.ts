/**
 * Mandatory GDPR/compliance webhooks (declared in shopify.app.toml, not via API).
 * App Store review rejects apps that don't answer these; we have 30 days to act.
 */

export const COMPLIANCE_TOPICS = ['customers/data_request', 'customers/redact', 'shop/redact'] as const;
export type ComplianceTopic = (typeof COMPLIANCE_TOPICS)[number];

export interface ComplianceCustomer {
  id: string | null;
  email: string | null;
  phone: string | null;
}

export interface ComplianceRequest {
  kind: 'customer_data_request' | 'customer_redact' | 'shop_redact';
  shop: string;
  shopId?: string;
  customer?: ComplianceCustomer;
  /** customers/data_request: orders the customer asked about. */
  ordersRequested?: string[];
  /** customers/redact: orders to redact. */
  ordersToRedact?: string[];
  dataRequestId?: string;
}

export function isComplianceTopic(topic: string): topic is ComplianceTopic {
  return (COMPLIANCE_TOPICS as readonly string[]).includes(topic);
}

type Obj = Record<string, unknown>;
const s = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null);
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map(s).filter((x): x is string => x !== null) : []);

export function parseComplianceWebhook(topic: string, payload: unknown): ComplianceRequest {
  if (!isComplianceTopic(topic)) throw new Error(`not a compliance topic: ${topic}`);
  const p = (payload && typeof payload === 'object' ? payload : {}) as Obj;
  const shop = s(p.shop_domain);
  if (!shop) throw new Error('compliance payload missing shop_domain');
  const base: ComplianceRequest = { kind: 'shop_redact', shop };
  const shopId = s(p.shop_id);
  if (shopId) base.shopId = shopId;

  if (topic === 'shop/redact') return base;

  const c = (p.customer && typeof p.customer === 'object' ? p.customer : {}) as Obj;
  const customer: ComplianceCustomer = {
    id: s(c.id),
    // Lowercased so it matches Relay's normalized profile email when looking up what to erase.
    email: s(c.email)?.toLowerCase() ?? null,
    phone: s(c.phone),
  };
  if (topic === 'customers/redact') {
    return { ...base, kind: 'customer_redact', customer, ordersToRedact: ids(p.orders_to_redact) };
  }
  const out: ComplianceRequest = { ...base, kind: 'customer_data_request', customer, ordersRequested: ids(p.orders_requested) };
  const dr = p.data_request as Obj | undefined;
  const drId = dr && typeof dr === 'object' ? s(dr.id) : null;
  if (drId) out.dataRequestId = drId;
  return out;
}
