/**
 * Baseline response headers for every API response. Routes that render their own HTML (the
 * unsubscribe/preferences/confirmation pages, Shopify error page, hosted views) may set a more
 * specific policy; these defaults only fill in what a route left unset.
 */
import type { FastifyInstance } from 'fastify';

/** JSON/API responses: nothing may be framed, sniffed, or used to load sub-resources. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
/** Server-rendered HTML that did not declare its own policy: no scripts, same-origin forms only. */
export const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export interface SecurityHeaderOptions {
  /** Send HSTS. Only meaningful (and only honoured by browsers) when the API is served over HTTPS. */
  hsts: boolean;
}

export function installSecurityHeaders(app: FastifyInstance, o: SecurityHeaderOptions) {
  app.addHook('onSend', async (_req, reply, payload) => {
    const set = (name: string, value: string) => { if (!reply.hasHeader(name)) reply.header(name, value); };
    const type = String(reply.getHeader('content-type') ?? '');
    const html = type.startsWith('text/html');
    set('x-content-type-options', 'nosniff');
    set('referrer-policy', 'no-referrer');
    set('x-frame-options', 'DENY');
    set('content-security-policy', html ? HTML_CSP : API_CSP);
    if (html) {
      set('cross-origin-opener-policy', 'same-origin');
      set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    }
    if (o.hsts) set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    return payload;
  });
}
