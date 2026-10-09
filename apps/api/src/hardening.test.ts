/** Transport hardening: proxy trust, log redaction, security headers, shutdown, metrics exposition. */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { parseTrustProxy, trustProxyOption } from './config.js';
import { redactUrl, serializeError } from './logging.js';
import { API_CSP, HTML_CSP, installSecurityHeaders } from './security-headers.js';
import { createShutdown } from './shutdown.js';
import { metricsAuthorized, renderPrometheus } from './metrics.js';

describe('TRUST_PROXY', () => {
  it('parses booleans, hop counts and address lists, and rejects anything else', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('10.0.0.0/8, 192.168.1.1,loopback')).toEqual(['10.0.0.0/8', '192.168.1.1', 'loopback']);
    expect(() => parseTrustProxy('0')).toThrow(/between 1 and 10/);
    expect(() => parseTrustProxy('evil.example.com')).toThrow(/TRUST_PROXY/);
  });

  it('turns a hop count into a trust function (Fastify treats a bare number as trust-nothing)', () => {
    const fn = trustProxyOption(2) as (a: string, hop: number) => boolean;
    expect(typeof fn).toBe('function');
    expect([0, 1, 2].map((h) => fn('10.0.0.1', h))).toEqual([true, true, false]);
    expect(trustProxyOption(true)).toBe(true);
    expect(trustProxyOption(['10.0.0.0/8'])).toEqual(['10.0.0.0/8']);
  });

  it('resolves the client address through the trusted hops only', async () => {
    const app = Fastify({ trustProxy: trustProxyOption(1) });
    app.get('/ip', async (req) => ({ ip: req.ip }));
    const r = await app.inject({ method: 'GET', url: '/ip', remoteAddress: '10.0.0.5', headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } });
    // One trusted hop (the LB at 10.0.0.5): the client is the address it appended, not the spoofable first entry.
    expect(r.json().ip).toBe('203.0.113.9');
    await app.close();
  });
});

describe('log redaction', () => {
  it('removes bearer credentials from token routes and sensitive query values', () => {
    expect(redactUrl('/u/eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnopqrstuv')).toBe('/u/[redacted]');
    expect(redactUrl('/t/o/anything.gif')).toBe('/t/o/[redacted]');
    expect(redactUrl('/v/anything-at-all')).toBe('/v/[redacted]');
    expect(redactUrl('/v1/integrations/shopify/callback?code=abc&shop=x.myshopify.com&hmac=f00&state=s'))
      .toBe('/v1/integrations/shopify/callback?code=[redacted]&shop=x.myshopify.com&hmac=[redacted]&state=[redacted]');
    expect(redactUrl('/v1/brands/b/suppressions/jane%40example.com')).toBe('/v1/brands/b/suppressions/[email]');
    expect(redactUrl('/v1/brands/b/profiles?q=jane@example.com&limit=5')).toBe('/v1/brands/b/profiles?q=[email]&limit=5');
    expect(redactUrl('/v1/brands/b/x/eyJwIjoxfQ.abcdefghijklmnopqrstuv')).toBe('/v1/brands/b/x/[redacted]');
    expect(redactUrl('/healthz')).toBe('/healthz');
  });

  it('keeps error shape but strips row values and addresses', () => {
    const e = Object.assign(new Error('duplicate key for jane@example.com'), {
      code: '23505', constraint: 'profiles_brand_email', detail: 'Key (brand_id, email)=(b, jane@example.com) already exists.',
    });
    const s = serializeError(e);
    expect(s.message).not.toContain('jane@example.com');
    expect(s.detail).toBe('Key (brand_id, email)=([redacted]) already exists.');
    expect(s).toMatchObject({ type: 'Error', code: '23505', constraint: 'profiles_brand_email' });
    expect(serializeError('boom')).toEqual({ type: 'string', message: 'boom', stack: '' });
  });
});

describe('security headers', () => {
  it('fills defaults for JSON and HTML without overriding a route policy', async () => {
    const app = Fastify();
    installSecurityHeaders(app, { hsts: true });
    app.get('/json', async () => ({ ok: true }));
    app.get('/page', async (_req, reply) => reply.type('text/html').send('<p>hi</p>'));
    app.get('/own', async (_req, reply) => reply.type('text/html').header('content-security-policy', "default-src 'self'").send('<p>own</p>'));
    const json = await app.inject({ url: '/json' });
    expect(json.headers['content-security-policy']).toBe(API_CSP);
    expect(json.headers['x-content-type-options']).toBe('nosniff');
    expect(json.headers['strict-transport-security']).toContain('max-age=');
    const page = await app.inject({ url: '/page' });
    expect(page.headers['content-security-policy']).toBe(HTML_CSP);
    expect(page.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect((await app.inject({ url: '/own' })).headers['content-security-policy']).toBe("default-src 'self'");
    await app.close();
  });
});

describe('graceful shutdown', () => {
  it('marks the process draining, closes the app and exits 0; a second signal exits at once', async () => {
    const app = Fastify();
    const state = { draining: false };
    const exit = vi.fn();
    const closeExtra = vi.fn(async () => {});
    const s = createShutdown(app, state, { drainDelayMs: 0, timeoutMs: 5_000, closeExtra, exit });
    const done = s.shutdown('SIGTERM');
    expect(state.draining).toBe(true);
    void s.shutdown('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    await done;
    expect(closeExtra).toHaveBeenCalled();
    expect(exit).toHaveBeenLastCalledWith(0);
  });
});

describe('metrics exposition', () => {
  it('renders the Prometheus text format with escaped labels', () => {
    expect(renderPrometheus([{ name: 'relay_x', help: 'X.', type: 'gauge', values: [{ labels: { lane: 'bu"lk' }, value: 3 }, { value: Number.NaN }] }]))
      .toBe('# HELP relay_x X.\n# TYPE relay_x gauge\nrelay_x{lane="bu\\"lk"} 3\nrelay_x 0\n');
  });

  it('requires the exact bearer token; an unset token authorizes nobody', () => {
    const token = 'a'.repeat(40);
    expect(metricsAuthorized({ headers: { authorization: `Bearer ${token}` } }, token)).toBe(true);
    expect(metricsAuthorized({ headers: { authorization: `Bearer ${token}x` } }, token)).toBe(false);
    expect(metricsAuthorized({ headers: {} }, token)).toBe(false);
    expect(metricsAuthorized({ headers: { authorization: 'Bearer ' } }, '')).toBe(false);
  });
});
