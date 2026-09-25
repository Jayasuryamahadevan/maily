/** Accepts either `{ data: [...] }` (contract) or a bare array. */
export function listData<T>(resp: { data?: T[] } | T[] | undefined | null): T[] {
  if (!resp) return [];
  if (Array.isArray(resp)) return resp;
  return Array.isArray(resp.data) ? resp.data : [];
}

export const HIGH_RISK_SCOPES: Record<string, string> = {
  'campaigns:send': 'Can send campaigns to real recipients without human approval',
  'flows:activate': 'Can make flows live (they will start sending)',
  'data:erase': 'Can permanently erase profiles (GDPR deletion)',
  'members:write': 'Can invite and remove team members',
};
