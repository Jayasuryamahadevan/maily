import { describe, expect, it } from 'vitest';
import { memberChangeDenial, type MemberAccess } from './membership-policy.js';

const B1 = 'b1', B2 = 'b2';
const owner: MemberAccess = { role: 'owner', brandIds: null };
const admin: MemberAccess = { role: 'admin', brandIds: null };
const restricted: MemberAccess = { role: 'admin', brandIds: [B1] };
const deny = (actor: MemberAccess, existing: MemberAccess | null, next: MemberAccess | null, self = false) =>
  memberChangeDenial({ actorId: 'me', actor, targetId: self ? 'me' : 'them', existing, next });

describe('memberChangeDenial', () => {
  it('lets owners and unrestricted admins manage ordinary members', () => {
    expect(deny(owner, null, { role: 'owner', brandIds: null })).toBeNull();
    expect(deny(admin, { role: 'viewer', brandIds: [B2] }, { role: 'admin', brandIds: null })).toBeNull();
    expect(deny(admin, { role: 'marketer', brandIds: null }, null)).toBeNull();
  });

  it('reserves owners to owners', () => {
    expect(deny(admin, null, { role: 'owner', brandIds: null })).toMatch(/Only owners can add owners/);
    expect(deny(admin, { role: 'owner', brandIds: null }, { role: 'viewer', brandIds: null })).toMatch(/change or remove an owner/);
    expect(deny(admin, { role: 'owner', brandIds: null }, null)).toMatch(/change or remove an owner/);
  });

  it('confines a brand-restricted admin to its own brands', () => {
    expect(deny(restricted, null, { role: 'marketer', brandIds: [B1] })).toBeNull();
    expect(deny(restricted, null, { role: 'marketer', brandIds: [B1, B2] })).toMatch(/brands you can access/);
    expect(deny(restricted, null, { role: 'marketer', brandIds: null })).toMatch(/all brands/);
    expect(deny(restricted, { role: 'viewer', brandIds: [B2] }, { role: 'viewer', brandIds: [B1] })).toMatch(/outside yours/);
    expect(deny(restricted, { role: 'viewer', brandIds: null }, null)).toMatch(/outside yours/);
    expect(deny(restricted, { role: 'viewer', brandIds: [B1] }, null)).toBeNull();
  });

  it('never lets anyone escalate themselves', () => {
    expect(deny(restricted, restricted, { role: 'admin', brandIds: null }, true)).toMatch(/all brands|widen/);
    expect(deny(restricted, restricted, { role: 'admin', brandIds: [B1, B2] }, true)).toMatch(/widen|brands you can access/);
    expect(deny(admin, admin, { role: 'owner', brandIds: null }, true)).toMatch(/owner/);
    expect(deny({ role: 'marketer', brandIds: null }, null, { role: 'admin', brandIds: null }, true)).toMatch(/Requires admin/);
    expect(deny(admin, admin, { role: 'viewer', brandIds: null }, true)).toBeNull();
  });
});
