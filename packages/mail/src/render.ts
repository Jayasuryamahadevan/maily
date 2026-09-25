/**
 * Template rendering: Liquid (personalization) -> MJML (responsive layout) -> HTML + plain text.
 * Liquid runs first so templates can loop products into MJML sections. Templates are
 * tenant-authored, so Liquid is sandboxed: no file access, no prototype walking, bounded work.
 */
import { Liquid } from 'liquidjs';
import mjml2html from 'mjml';
import { convert } from 'html-to-text';

export interface TemplateInput {
  format: 'mjml' | 'html';
  source: string;
  textSource?: string | null;
}

export interface RenderResult { html: string; text: string; warnings: string[] }

/** Shared sandbox options. `templates: {}` routes include/render/layout to an empty in-memory map. */
const SANDBOX = {
  templates: {} as Record<string, string>,
  dynamicPartials: false,
  relativeReference: false,
  strictFilters: true,
  ownPropertyOnly: true,
  // Bounds against hostile or accidental runaway templates (a giant loop in a campaign).
  parseLimit: 1_000_000, // characters of template source
  renderLimit: 2_000, // ms of render time
  memoryLimit: 50_000_000, // approx. bytes allocated by strings/arrays in filters and loops
} as const;

function engine(escapeHtml: boolean, strict: boolean): Liquid {
  return new Liquid({
    ...SANDBOX,
    strictVariables: strict,
    // HTML context escapes profile data by default, so a first_name like "<a href=...>"
    // can't inject markup; authors opt out per output with `| raw`.
    ...(escapeHtml ? { outputEscape: 'escape' as const } : {}),
  });
}

const htmlEngines = { strict: engine(true, true), lax: engine(true, false) };
const textEngines = { strict: engine(false, true), lax: engine(false, false) };

export async function renderTemplate(
  t: TemplateInput,
  ctx: Record<string, unknown>,
  opts: { strict?: boolean } = {},
): Promise<RenderResult> {
  const mode = opts.strict ? 'strict' : 'lax';
  const warnings: string[] = [];
  const source = await htmlEngines[mode].parseAndRender(t.source, ctx);

  let html = source;
  if (t.format === 'mjml') {
    // ignoreIncludes: mj-include would otherwise read arbitrary files from the worker's disk.
    const out = await mjml2html(source, { validationLevel: 'soft', ignoreIncludes: true, keepComments: false });
    for (const e of out.errors) warnings.push(`mjml: ${e.tagName ? `<${e.tagName}> ` : ''}line ${e.line}: ${e.message}`);
    html = out.html;
  }

  const text = t.textSource
    ? await textEngines[mode].parseAndRender(t.textSource, ctx)
    : htmlToText(html);
  return { html, text, warnings };
}

export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: 78,
    selectors: [
      { selector: 'img', format: 'skip' },
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
    ],
  }).trim();
}

/** Subjects are a single header line: newlines would be header injection or ugly folding. */
export async function renderSubject(subject: string, ctx: Record<string, unknown>, opts: { strict?: boolean } = {}): Promise<string> {
  const out = await textEngines[opts.strict ? 'strict' : 'lax'].parseAndRender(subject, ctx);
  return out.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export interface LintOptions {
  requireUnsubscribe: boolean;
  postalAddress?: string | null;
  /** The rendered unsubscribe URL; when given, the lint checks for that exact link. */
  unsubscribeUrl?: string | null;
}

/** Gmail clips messages whose HTML exceeds ~102KB, hiding the footer (and unsubscribe link). */
export const GMAIL_CLIP_BYTES = 102 * 1024;

/**
 * Pre-send lint. Messages prefixed "error:" should block a send; "warning:" are advisory.
 */
export function lintEmail(html: string, o: LintOptions): string[] {
  const out: string[] = [];
  const decoded = html.replace(/&amp;/g, '&');

  if (o.requireUnsubscribe) {
    const hasLink = o.unsubscribeUrl
      ? decoded.includes(o.unsubscribeUrl)
      : /<a\b[^>]*href\s*=\s*["'][^"']*unsubscribe[^"']*["']/i.test(html) || /<a\b[^>]*>[^<]*unsubscribe/i.test(html);
    if (!hasLink) out.push('error: missing unsubscribe link in the body (CAN-SPAM/CASL require a visible opt-out)');
  }

  const text = htmlToText(html);
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  if (o.postalAddress) {
    // Compare on the first line only: templates often reflow a multi-line address.
    const firstLine = norm(o.postalAddress.split(/[\n,]/)[0] ?? '');
    if (firstLine && !norm(text).includes(firstLine)) out.push('error: postal address not found in the email body (CAN-SPAM)');
  } else if (o.requireUnsubscribe) {
    out.push('error: no postal address configured for this brand (CAN-SPAM)');
  }

  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > GMAIL_CLIP_BYTES) out.push(`warning: HTML is ${Math.round(bytes / 1024)}KB; Gmail clips above 102KB`);

  const imgs = html.match(/<img\b[^>]*>/gi) ?? [];
  const textLen = text.replace(/\s+/g, '').length;
  if (imgs.length > 0 && (textLen < 50 || (imgs.length >= 3 && textLen / imgs.length < 60))) {
    out.push('warning: image-heavy email with little text; spam filters and image-blocking clients penalize this');
  }
  const noAlt = imgs.filter((i) => !/\balt\s*=/i.test(i)).length;
  if (noAlt > 0) out.push(`warning: ${noAlt} image(s) missing alt text`);

  if (!/<meta\b[^>]*name\s*=\s*["']?color-scheme/i.test(html)) {
    out.push('warning: no <meta name="color-scheme"> tag; dark-mode clients may invert colors unpredictably');
  }

  // Entity-encoded colons and embedded whitespace are classic filter bypasses; normalize them first.
  const attrs = [...html.matchAll(/\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)];
  for (const m of attrs) {
    const isHref = m[1]!.toLowerCase() === 'href';
    const v = (m[2] ?? m[3] ?? m[4] ?? '').replace(/&#0*58;|&#x0*3a;|&colon;/gi, ':').replace(/\s+/g, '').toLowerCase();
    if (v.startsWith('javascript:') || v.startsWith('vbscript:') || (v.startsWith('data:') && (isHref || !v.startsWith('data:image/')))) {
      out.push(`error: unsafe URI scheme in link: ${v.slice(0, 40)}`);
    }
  }
  return out;
}
