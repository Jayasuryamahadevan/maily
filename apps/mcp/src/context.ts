import { AGENT_DEFAULT_SCOPES, ROLE_SCOPES, SCOPES, type Scope } from '@relay/core';
import type { RelayClient, Whoami } from '@relay/sdk';

export interface RelayContext {
  brandId: string;
  scopes: Scope[];
  /** How this principal appears in the audit log, e.g. `agent:<keyId>`. */
  actor: string;
  whoami: Whoami;
}

const isScope = (s: string): s is Scope => (SCOPES as readonly string[]).includes(s);

/**
 * Works out which brand and scopes the MCP session acts with.
 * API keys are bound to exactly one brand; for user principals the brand must be given
 * (RELAY_BRAND_ID) and scopes are the user's role scopes intersected with AGENT_DEFAULT_SCOPES,
 * so an agent riding on a human session still cannot send or activate.
 */
export async function resolveContext(client: RelayClient, brandIdHint?: string): Promise<RelayContext> {
  const whoami = await client.whoami();
  const p = whoami.principal;
  if (p.type === 'api_key') {
    if (brandIdHint && brandIdHint !== p.brandId) {
      throw new Error(`RELAY_BRAND_ID (${brandIdHint}) does not match the API key's brand (${p.brandId}).`);
    }
    return { brandId: p.brandId, scopes: p.scopes.filter(isScope), actor: `${p.isAgent ? 'agent' : 'key'}:${p.keyId}`, whoami };
  }
  const brands = whoami.orgs.flatMap((o) => o.brands.map((b) => ({ ...b, role: o.role })));
  const brand = brandIdHint ? brands.find((b) => b.id === brandIdHint) : brands.length === 1 ? brands[0] : undefined;
  if (!brand) {
    throw new Error(brandIdHint
      ? `Brand ${brandIdHint} is not accessible to this user.`
      : 'Set RELAY_BRAND_ID: this user can access several brands.');
  }
  const roleScopes = brand.role ? ROLE_SCOPES[brand.role] : [];
  return { brandId: brand.id, scopes: roleScopes.filter((s) => AGENT_DEFAULT_SCOPES.includes(s)), actor: `user:${p.userId}`, whoami };
}
