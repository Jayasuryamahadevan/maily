/**
 * Who may change whose organization membership. Pure so every rule is unit-tested; the orgs routes
 * evaluate it under the organization row lock with freshly read memberships.
 *
 *  - Owners manage everyone. Only owners add owners, or change/remove an existing owner.
 *  - An admin restricted to a subset of brands can only manage members whose access lies wholly
 *    inside that subset, and can only grant brands from it — never "all brands" (brandIds null),
 *    which would include every present and future brand.
 *  - Nobody raises their own role or widens their own brand access (lowering is fine).
 *  - Keeping at least one owner is enforced separately (it needs a count under the lock).
 */
import type { Role } from '@relay/core';
import { ROLE_RANK } from './auth.js';

export interface MemberAccess { role: Role; brandIds: string[] | null }

const rank = (r: Role) => ROLE_RANK.indexOf(r);
const within = (ids: string[] | null, allowed: string[]) => ids !== null && ids.every((id) => allowed.includes(id));

/** Returns why the change is not allowed, or null. `next` null means removing the membership. */
export function memberChangeDenial(o: {
  actorId: string;
  actor: MemberAccess;
  targetId: string | null;
  existing: MemberAccess | null;
  next: MemberAccess | null;
}): string | null {
  const { actor, existing, next } = o;
  if (rank(actor.role) < rank('admin')) return 'Requires admin role';
  const owner = actor.role === 'owner';
  if (existing?.role === 'owner' && !owner) return 'Only owners can change or remove an owner';
  if (next?.role === 'owner' && !owner) return 'Only owners can add owners';
  if (o.targetId !== null && o.targetId === o.actorId && next) {
    if (rank(next.role) > rank(actor.role)) return 'You cannot raise your own role';
    if (actor.brandIds !== null && !within(next.brandIds, actor.brandIds)) return 'You cannot widen your own brand access';
  }
  if (actor.brandIds !== null) {
    if (next && next.brandIds === null) return 'Brand-restricted admins cannot grant access to all brands';
    if (next && !within(next.brandIds, actor.brandIds)) return 'You can only grant access to brands you can access';
    if (existing && !within(existing.brandIds, actor.brandIds)) return 'This member has access to brands outside yours';
  }
  return null;
}
