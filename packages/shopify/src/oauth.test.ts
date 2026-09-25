import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildInstallUrl, exchangeCodeForToken, hasRequiredScopes, isValidShopDomain, verifyOAuthHmac } from './oauth.js';
import { jsonResponse } from './test-helpers.js';

const SECRET = 'hush';

describe('oauth', () => {
  it('validates shop domains', () => {
    expect(isValidShopDomain('relay-demo.myshopify.com')).toBe(true);
    expect(isValidShopDomain('evil.com')).toBe(false);
    expect(isValidShopDomain('x.myshopify.com.evil.com')).toBe(false);
    expect(isValidShopDomain('-bad.myshopify.com')).toBe(false);
    expect(isValidShopDomain('UPPER.myshopify.com')).toBe(false);
  });

  it('builds an offline-token install URL', () => {
    const u = new URL(buildInstallUrl({ shop: 'a.myshopify.com', apiKey: 'k', scopes: ['read_orders', 'read_customers'], redirectUri: 'https://api.relay/cb', state: 'n1' }));
    expect(u.origin + u.pathname).toBe('https://a.myshopify.com/admin/oauth/authorize');
    expect(u.searchParams.get('scope')).toBe('read_orders,read_customers');
    expect(u.searchParams.get('state')).toBe('n1');
    expect(u.searchParams.has('grant_options[]')).toBe(false);
    expect(() => buildInstallUrl({ shop: 'evil.com', apiKey: 'k', scopes: [], redirectUri: 'x', state: 's' })).toThrow();
  });

  it('verifies sorted-params HMAC', () => {
    const q: Record<string, string> = { shop: 'a.myshopify.com', code: 'abc', timestamp: '1700000000', state: 'n1', host: 'YWRtaW4' };
    const msg = Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join('&');
    const hmac = createHmac('sha256', SECRET).update(msg).digest('hex');
    expect(verifyOAuthHmac({ ...q, hmac }, SECRET)).toBe(true);
    expect(verifyOAuthHmac({ ...q, code: 'tampered', hmac }, SECRET)).toBe(false);
    expect(verifyOAuthHmac({ ...q, hmac: 'zz' }, SECRET)).toBe(false);
    expect(verifyOAuthHmac(q, SECRET)).toBe(false);
  });

  it('exchanges code for token', async () => {
    let body: unknown;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      expect(url).toBe('https://a.myshopify.com/admin/oauth/access_token');
      body = JSON.parse(String(init.body));
      return jsonResponse({ access_token: 'shpat_x', scope: 'read_orders,write_customers' });
    }) as unknown as typeof fetch;
    const r = await exchangeCodeForToken({ shop: 'a.myshopify.com', code: 'c', apiKey: 'k', apiSecret: 's', fetchImpl });
    expect(r).toEqual({ accessToken: 'shpat_x', scopes: ['read_orders', 'write_customers'] });
    expect(body).toEqual({ client_id: 'k', client_secret: 's', code: 'c' });
  });

  it('checks scopes with write implying read', () => {
    expect(hasRequiredScopes(['read_orders', 'write_customers'], ['read_orders', 'read_customers'])).toBe(true);
    expect(hasRequiredScopes('read_orders', ['read_orders', 'read_products'])).toBe(false);
  });
});
