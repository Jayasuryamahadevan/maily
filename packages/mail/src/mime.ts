/**
 * Minimal MIME reader for machine-generated reports (ARF, DSN). Those are simple, well-formed
 * multipart/report messages, so a small parser beats pulling in a full mail-parsing library.
 */

export interface MimePart {
  headers: Map<string, string[]>;
  contentType: string;
  params: Record<string, string>;
  body: string;
  parts: MimePart[];
}

/** Header block -> lowercase name -> values (unfolded, in order). */
export function parseHeaderBlock(block: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const unfolded = block.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ');
  for (const line of unfolded.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    out.set(k, [...(out.get(k) ?? []), v]);
  }
  return out;
}

export const header = (h: Map<string, string[]>, name: string) => h.get(name.toLowerCase())?.[0];

function parseContentType(v: string | undefined): { type: string; params: Record<string, string> } {
  if (!v) return { type: 'text/plain', params: {} };
  const [type, ...rest] = v.split(';');
  const params: Record<string, string> = {};
  for (const p of rest) {
    const m = /^\s*([^=\s]+)\s*=\s*(?:"([^"]*)"|([^\s;]*))/.exec(p);
    if (m) params[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  return { type: (type ?? '').trim().toLowerCase(), params };
}

function decodeBody(body: string, cte: string | undefined): string {
  const enc = (cte ?? '').toLowerCase();
  if (enc === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (enc === 'quoted-printable') {
    return Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  }
  return body;
}

export function parseMime(raw: string, depth = 0): MimePart {
  const text = raw.replace(/\r\n/g, '\n');
  const sep = text.indexOf('\n\n');
  const headBlock = sep >= 0 ? text.slice(0, sep) : text;
  const rawBody = sep >= 0 ? text.slice(sep + 2) : '';
  const headers = parseHeaderBlock(headBlock);
  const { type, params } = parseContentType(header(headers, 'content-type'));
  const body = decodeBody(rawBody, header(headers, 'content-transfer-encoding'));
  const parts: MimePart[] = [];
  if (depth < 8 && type.startsWith('multipart/') && params.boundary) {
    const b = params.boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const chunks = body.split(new RegExp(`^--${b}(?:--)?[ \\t]*$`, 'm'));
    // chunks[0] is the preamble; the last chunk after the closing delimiter is the epilogue.
    for (const c of chunks.slice(1)) {
      const trimmed = c.replace(/^\n/, '').replace(/\n$/, '');
      if (trimmed.trim()) parts.push(parseMime(trimmed, depth + 1));
    }
  } else if (depth < 8 && type === 'message/rfc822') {
    parts.push(parseMime(body, depth + 1));
  }
  return { headers, contentType: type, params, body, parts };
}

/** Depth-first search over the part tree. */
export function findPart(p: MimePart, pred: (p: MimePart) => boolean): MimePart | undefined {
  if (pred(p)) return p;
  for (const c of p.parts) {
    const f = findPart(c, pred);
    if (f) return f;
  }
  return undefined;
}

/** Headers of the embedded original message, from message/rfc822 or text/rfc822-headers. */
export function originalHeaders(root: MimePart): Map<string, string[]> | undefined {
  const orig = findPart(root, (p) => p.contentType === 'message/rfc822' || p.contentType === 'text/rfc822-headers');
  if (!orig) return undefined;
  if (orig.contentType === 'message/rfc822') return orig.parts[0]?.headers;
  return parseHeaderBlock(orig.body.split(/\r?\n\r?\n/)[0] ?? '');
}
