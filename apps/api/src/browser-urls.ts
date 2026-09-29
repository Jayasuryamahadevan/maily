/**
 * Link hygiene for browser-sourced events (`POST /v1/track`).
 *
 * The public key is embedded in every storefront, so anyone can send "Started Checkout" or "Viewed
 * Product" for a known subscriber with arbitrary properties — and built-in flows put
 * `{{ event.recoveryUrl }}` / `{{ event.url }}` into email buttons. Without this, a stranger could
 * make the brand's own, DKIM-signed abandoned-cart email link to a phishing site.
 *
 * Rule: in a browser event, every URL-looking string (and every value under a link-named key) must
 * be an absolute http(s) URL on one of the brand's own hosts — or a plain site-relative path —
 * otherwise it is dropped. What was dropped is listed in `$stripped_urls` for explainability.
 * Trusted links (e.g. Shopify's abandoned_checkout_url) arrive through the verified webhook path,
 * which does not pass through here.
 */

/** Keys whose values are rendered as links by convention (recoveryUrl, productUrl, url, href, link…). */
const LINK_KEY = /(url|uri|href|link)$/i;
/** Image keys may also point at Shopify's asset CDN (product photos from the pixel). */
const IMAGE_KEY = /(image|img|photo|thumbnail)/i;
const IMAGE_CDN_HOSTS = ['cdn.shopify.com'];
/** Absolute or scheme-bearing strings, including the protocol-relative and backslash forms browsers accept. */
const URL_LIKE = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|\\\\|\/\\|www\.|(?:javascript|data|vbscript|file|blob|mailto|tel|sms|intent):)/i;
/** A same-site path: "/products/x", but never "//host" or "/\host" (both mean another host to a browser). */
const RELATIVE_PATH = /^\/(?![/\\])[^\s\\]*$/;
const MAX_DEPTH = 6;

export const STRIPPED_KEY = '$stripped_urls';

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/** Normalizes a configured host or URL ("https://www.shop.com/x" → "shop.com"); null if unusable. */
export function hostOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let h = value.trim().toLowerCase();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(h)) h = new URL(h).hostname;
  } catch {
    return null;
  }
  h = h.replace(/\.$/, '').replace(/^www\./, '');
  return HOST.test(h) ? h : null;
}

const onHost = (host: string, allowed: readonly string[]) => allowed.some((a) => host === a || host.endsWith(`.${a}`));

function allowedUrl(value: string, key: string, hosts: readonly string[]): boolean {
  if (RELATIVE_PATH.test(value)) return true;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  return onHost(host, hosts) || (IMAGE_KEY.test(key) && onHost(host, IMAGE_CDN_HOSTS));
}

/**
 * Returns a copy of `props` without off-brand links, plus the dotted paths that were removed.
 * Client-supplied `$`-prefixed keys are Relay-reserved and dropped too (they would let a browser
 * forge `$stripped_urls` or identity annotations).
 */
export function sanitizeBrowserProperties(props: Record<string, unknown>, allowedHosts: readonly string[]) {
  const stripped: string[] = [];
  const walk = (v: unknown, key: string, path: string, depth: number): unknown => {
    if (typeof v === 'string') {
      const linkish = LINK_KEY.test(key) || URL_LIKE.test(v);
      if (linkish && v !== '' && !allowedUrl(v.trim(), key, allowedHosts)) {
        stripped.push(path);
        return undefined;
      }
      return v;
    }
    if (Array.isArray(v)) {
      if (depth >= MAX_DEPTH) { stripped.push(path); return undefined; }
      return v.map((x, i) => walk(x, key, `${path}[${i}]`, depth + 1)).filter((x) => x !== undefined);
    }
    if (v && typeof v === 'object') {
      if (depth >= MAX_DEPTH) { stripped.push(path); return undefined; }
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        const p = path ? `${path}.${k}` : k;
        if (k.startsWith('$')) { stripped.push(p); continue; }
        const w = walk(x, k, p, depth + 1);
        if (w !== undefined) out[k] = w;
      }
      return out;
    }
    return v;
  };
  const properties = walk(props, '', '', 0) as Record<string, unknown>;
  return { properties, stripped };
}

/** The brand's own hosts: connected Shopify shops, declared storefront hosts, website, verified sending domains. */
export function brandHosts(o: { shops?: unknown[] | null; sendingDomains?: unknown[] | null; settings?: Record<string, any> | null }): string[] {
  const s = o.settings ?? {};
  const raw = [
    ...(o.shops ?? []), ...(o.sendingDomains ?? []),
    ...(Array.isArray(s.storefrontHosts) ? s.storefrontHosts : []),
    s.website, s.review?.website,
  ];
  return [...new Set(raw.map(hostOf).filter((h): h is string => !!h))];
}
