import type { Queryable } from './client.js';

export interface AuditEntry {
  orgId?: string | null; brandId?: string | null; actor: string; action: string;
  target?: string | null; detail?: Record<string, unknown>; ip?: string | null;
}

/** Append-only audit trail. Agent actions are recorded as `agent:<keyId>` so humans can see what AI did. */
export async function audit(q: Queryable, e: AuditEntry) {
  await q.query(`INSERT INTO audit_log (org_id, brand_id, actor, action, target, detail, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.orgId ?? null, e.brandId ?? null, e.actor, e.action, e.target ?? null, JSON.stringify(e.detail ?? {}), e.ip ?? null]);
}
