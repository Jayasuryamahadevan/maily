/**
 * Authorization model: org roles for humans, scopes for API keys and AI agents.
 * Agents (MCP) get API keys; by default a key can draft but not send. Sending to real
 * recipients from an agent requires either the explicit `campaigns:send` scope or a
 * human approval in the UI.
 */

export type Role = 'owner' | 'admin' | 'marketer' | 'analyst' | 'viewer';

export const SCOPES = [
  'profiles:read', 'profiles:write',
  'events:write',
  'segments:read', 'segments:write',
  'lists:read', 'lists:write',
  'templates:read', 'templates:write',
  'campaigns:read', 'campaigns:write', 'campaigns:send',
  'flows:read', 'flows:write', 'flows:activate',
  'reports:read',
  'deliverability:read', 'deliverability:write',
  'settings:read', 'settings:write',
  'members:write',
  'data:export', 'data:erase',
] as const;
export type Scope = (typeof SCOPES)[number];

const READ: Scope[] = ['profiles:read', 'segments:read', 'lists:read', 'templates:read', 'campaigns:read', 'flows:read', 'reports:read', 'deliverability:read', 'settings:read'];
const MARKETER: Scope[] = [...READ, 'profiles:write', 'events:write', 'segments:write', 'lists:write', 'templates:write', 'campaigns:write', 'campaigns:send', 'flows:write', 'flows:activate', 'data:export'];

export const ROLE_SCOPES: Record<Role, Scope[]> = {
  viewer: ['segments:read', 'lists:read', 'templates:read', 'campaigns:read', 'flows:read', 'reports:read', 'deliverability:read'],
  analyst: [...READ, 'data:export'],
  marketer: MARKETER,
  admin: [...MARKETER, 'deliverability:write', 'settings:write', 'members:write', 'data:erase'],
  owner: [...SCOPES],
};

/** Safe default for agent keys: read everything, draft content, never send or activate. */
export const AGENT_DEFAULT_SCOPES: Scope[] = [...READ, 'segments:write', 'templates:write', 'campaigns:write', 'flows:write'];

export const hasScope = (granted: readonly string[], needed: Scope) => granted.includes(needed);
