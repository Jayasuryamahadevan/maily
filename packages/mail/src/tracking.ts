/**
 * Click/open instrumentation. Runs on final HTML (after Liquid + MJML), so it only needs to
 * understand `<a ... href=...>` tags; a regex is sufficient and avoids a DOM dependency.
 */

export interface InstrumentOptions {
  /** Builds the tracked redirect URL for link `index` (0-based, in document order). */
  clickUrl: (index: number, originalUrl: string) => string;
  openPixelUrl?: string;
  /** Invisible link only machines follow; clicks on it mark the recipient's clicks as bot. */
  honeypotUrl?: string;
  /** Return true to leave a URL untouched (unsubscribe links must never be rewritten). */
  skip?: (url: string) => boolean;
}

export interface InstrumentResult { html: string; links: { index: number; url: string }[] }

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decodes the entities that legitimately appear inside href attributes. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Encodes for a double-quoted attribute value. */
export function encodeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const HREF = /(\bhref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

export function instrumentHtml(html: string, o: InstrumentOptions): InstrumentResult {
  const links: { index: number; url: string }[] = [];
  let out = html.replace(/<a\b[^>]*>/gi, (tag) => {
    // Opt-out marker for links authors know must stay verbatim (e.g. deep links).
    if (/\bdata-relay-notrack\b/i.test(tag)) return tag;
    const m = HREF.exec(tag);
    if (!m) return tag;
    const url = decodeEntities((m[2] ?? m[3] ?? m[4] ?? '').trim());
    if (!/^https?:\/\//i.test(url) || o.skip?.(url)) return tag;
    const index = links.length;
    links.push({ index, url });
    return tag.slice(0, m.index) + `${m[1]}"${encodeAttr(o.clickUrl(index, url))}"` + tag.slice(m.index + m[0].length);
  });

  if (o.honeypotUrl) {
    // Placed first in the body: link scanners follow every href, humans can't see or tab to it.
    const trap = `<a href="${encodeAttr(o.honeypotUrl)}" style="display:none !important;visibility:hidden;mso-hide:all;font-size:0;max-height:0;overflow:hidden" aria-hidden="true" tabindex="-1"></a>`;
    const body = /<body\b[^>]*>/i.exec(out);
    out = body ? out.slice(0, body.index + body[0].length) + trap + out.slice(body.index + body[0].length) : trap + out;
  }

  if (o.openPixelUrl) {
    const pixel = `<img src="${encodeAttr(o.openPixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0" />`;
    const close = out.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
    out = close >= 0 ? out.slice(0, close) + pixel + out.slice(close) : out + pixel;
  }
  return { html: out, links };
}
