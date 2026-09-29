/**
 * Internet-facing, unauthenticated endpoints plus signup-form management.
 *
 *  - Tracking: open pixel (`/t/o/:token.gif`) and click redirect (`/t/c/:token`), classified for
 *    machine engagement (Apple MPP, link scanners, honeypot links) before they are recorded.
 *  - Unsubscribe (`/u/:token`): GET only renders a confirmation page, because link scanners and
 *    mailbox previews prefetch GETs; POST unsubscribes immediately (RFC 8058 one-click from the
 *    mailbox provider, or the page's own button). The signed token is the only authorization.
 *  - `/v1/track`: browser events keyed by the brand's public key. It can never touch consent, cannot
 *    forge Relay lifecycle or server-truth commerce events, and links to hosts that are not the
 *    brand's own are stripped from its properties (browser-urls.ts).
 *  - Forms: CRUD (lists:read / lists:write) and the public embed/token/submit/confirm flow with a
 *    honeypot, a signed timing token, per-IP limits and double opt-in.
 *
 * The system pool is used only to resolve which brand a public request belongs to (from a verified
 * token, a public key or a form id); every read and write afterwards runs RLS-scoped to that brand.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  signToken, verifyToken, classifyOpen, classifyClick, METRICS, notFound, invalid, RelayError,
} from '@relay/core';
import {
  one, many, audit, enqueue, recordMessageEvent, getProfile, findProfile, upsertProfile, ingestEvent,
  unsubscribeProfile, suppress, suppressionFor, profileTopicPreferences, setTopicPreference, type Queryable,
} from '@relay/db';
import { route, camel, page, cursorPage, decodeCursor } from '../http.js';
import { requireBrand } from '../auth.js';
import { brandHosts, sanitizeBrowserProperties, STRIPPED_KEY } from '../browser-urls.js';
import type { AppCtx } from '../context.js';

// ---------- constants ----------

/** A 1×1 transparent GIF. */
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** Public JSON bodies are tiny; never let an anonymous client stream the API-wide 21 MB limit. */
const PUBLIC_BODY_LIMIT = 16 * 1024;

/** Cross-origin, credential-less CORS for storefront calls (merged over the global policy by @fastify/cors). */
const PUBLIC_CORS = { origin: '*', credentials: false, methods: 'GET,POST,OPTIONS', allowedHeaders: 'Content-Type', maxAge: 86_400 };

const FORM_TOKEN_MIN_AGE_MS = 3_000;
const FORM_TOKEN_MAX_AGE_MS = 2 * 60 * 60_000;
const CONFIRM_TOKEN_TTL_S = 7 * 24 * 3600;
/** Accepted submissions allowed from one IP to one brand per window before rejected_rate. */
const SUBMIT_IP_MAX = 5;
const SUBMIT_IP_WINDOW = '10 minutes';
/** Confirmation emails sent to one address per brand per day (stops using a form to mail-bomb someone). */
const CONFIRM_EMAILS_PER_DAY = 3;

const DEFAULT_SUCCESS = 'Thanks for subscribing!';
const DEFAULT_DOI_SUCCESS = 'Almost done: check your inbox to confirm your subscription.';
const DEFAULT_CONSENT = 'I agree to receive marketing emails. Unsubscribe anytime.';

/**
 * Metrics a browser may never send: Relay's own lifecycle events (consent and engagement) and
 * commerce events whose truth comes from Shopify (a forged "Placed Order" would inflate attribution).
 */
const RESERVED_METRICS = new Set([
  METRICS.receivedEmail, METRICS.openedEmail, METRICS.clickedEmail, METRICS.bouncedEmail, METRICS.markedSpam,
  METRICS.unsubscribed, METRICS.subscribed, METRICS.placedOrder, METRICS.orderedProduct, METRICS.refundedOrder, METRICS.fulfilledOrder,
].map((m) => m.toLowerCase()));

// ---------- token payloads ----------

const uuid = z.string().uuid();
const unsubToken = z.object({ b: uuid, m: uuid, p: uuid });
const preferenceToken = unsubToken;
const openToken = unsubToken;
const clickToken = unsubToken.extend({ u: z.string().min(1).max(4096), i: z.number().int(), h: z.literal(1).optional() });
/** Form timing token: form id and issue time (ms). */
const formToken = z.object({ f: uuid, t: z.number().int().positive() });
/** Double opt-in confirmation: brand + submission. Expiry is enforced by verifyToken via `exp`. */
const confirmToken = z.object({ b: uuid, s: uuid, exp: z.number() });

function readToken<T>(raw: string | undefined, purpose: string, key: string, schema: z.ZodType<T>): T | null {
  if (!raw || raw.length > 8192) return null;
  const payload = verifyToken(raw, key, purpose);
  if (!payload) return null;
  const r = schema.safeParse(payload);
  return r.success ? r.data : null;
}

// ---------- HTTP helpers ----------

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Headers for every token endpoint: nothing cached, no referrer leaks the token onward. */
function privateHeaders(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store, max-age=0').header('Pragma', 'no-cache')
    .header('Referrer-Policy', 'no-referrer').header('X-Content-Type-Options', 'nosniff')
    .header('X-Robots-Tag', 'noindex, nofollow');
}

/** Server-rendered page: no scripts at all, forms may only post back to this origin. */
function htmlPage(reply: FastifyReply, status: number, o: { title: string; brand?: string | null; body: string }) {
  privateHeaders(reply);
  reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    .header('X-Frame-Options', 'DENY');
  const heading = o.brand ? `<p class="brand">${esc(o.brand)}</p>` : '';
  return reply.status(status).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(o.title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f5f5f4; color: #1c1917; }
  main { max-width: 32rem; margin: 10vh auto; padding: 2rem; background: #fff; border-radius: 12px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .brand { margin: 0 0 .5rem; font-weight: 600; color: #57534e; }
  h1 { margin: 0 0 1rem; font-size: 1.4rem; line-height: 1.3; }
  p { margin: 0 0 1rem; }
  .muted { color: #78716c; font-size: .9rem; }
  button { font: inherit; font-weight: 600; padding: .7rem 1.2rem; border: 0; border-radius: 8px; background: #1c1917; color: #fff; cursor: pointer; }
  button:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
  @media (prefers-color-scheme: dark) {
    body { background: #1c1917; color: #f5f5f4; } main { background: #292524; box-shadow: none; }
    .brand, .muted { color: #a8a29e; } button { background: #f5f5f4; color: #1c1917; }
  }
  @media (max-width: 36rem) { main { margin: 0; border-radius: 0; min-height: 100vh; box-sizing: border-box; } }
</style></head>
<body><main>${heading}<h1>${esc(o.title)}</h1>${o.body}</main></body></html>`);
}

/** Only absolute http(s) URLs ever leave a click redirect. */
function safeRedirect(u: string): string | null {
  try {
    const url = new URL(u);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!local || !domain) return null;
  return `${local.slice(0, 1)}${'*'.repeat(Math.min(6, Math.max(2, local.length - 1)))}@${domain}`;
}

/**
 * Token routes are wildcards (`/u/*`), not `:token` params: Fastify caps a path parameter at 100
 * characters, and signed tokens (click tokens carry the destination URL) are routinely longer.
 */
const tokenParam = (req: FastifyRequest) => String((req.params as Record<string, string>)['*'] ?? '');

const userAgent = (req: FastifyRequest) => String(req.headers['user-agent'] ?? '').slice(0, 512);

/** RFC 8058: the provider POSTs `List-Unsubscribe=One-Click` (urlencoded or multipart). */
function isOneClick(body: unknown): boolean {
  if (body && typeof body === 'object') return (body as Record<string, unknown>)['List-Unsubscribe'] === 'One-Click';
  if (typeof body === 'string') return /(^|&)List-Unsubscribe=One-Click(&|$)/.test(body.trim()) || /name="List-Unsubscribe"\r?\n\r?\n\s*One-Click/.test(body);
  return false;
}

// ---------- forms: shapes ----------

export interface FormFieldDef { key: string; label: string; required?: boolean; type?: 'text' | 'email' | 'tel' }

const EMAIL_FIELD: FormFieldDef = { key: 'email', label: 'Email', required: true, type: 'email' };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const fieldSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'must be lower_snake_case'),
  label: z.string().trim().min(1).max(80),
  required: z.boolean().optional(),
  type: z.enum(['text', 'email', 'tel']).optional(),
});

/** Stored fields may be legacy strings (`["email"]`); the email field always exists, first, required. */
function normalizeFields(raw: unknown): FormFieldDef[] {
  const out: FormFieldDef[] = [];
  for (const f of Array.isArray(raw) ? raw : []) {
    const def = typeof f === 'string' ? { key: f, label: f.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) } : f;
    const r = fieldSchema.safeParse(def);
    if (!r.success || r.data.key === 'email' || out.some((o) => o.key === r.data.key)) continue;
    out.push({ ...r.data, type: r.data.type ?? 'text' });
  }
  return [EMAIL_FIELD, ...out];
}

const formBody = z.object({
  name: z.string().trim().min(1).max(120),
  listId: z.string().uuid().nullable().optional(),
  doubleOptIn: z.boolean().optional(),
  fields: z.array(fieldSchema).max(10).optional(),
  successMessage: z.string().trim().max(500).nullable().optional(),
  consentText: z.string().trim().max(1000).nullable().optional(),
  status: z.enum(['live', 'paused']).optional(),
});

const FORM_SELECT = `
  SELECT f.*,
    (SELECT count(*)::int FROM form_submissions s WHERE s.form_id = f.id AND s.status IN ('pending_confirmation', 'confirmed')) AS submissions,
    (SELECT count(*)::int FROM form_submissions s WHERE s.form_id = f.id AND s.status = 'confirmed') AS confirmed,
    (SELECT count(*)::int FROM form_submissions s WHERE s.form_id = f.id AND s.status = 'pending_confirmation') AS pending_confirmation,
    (SELECT count(*)::int FROM form_submissions s WHERE s.form_id = f.id AND s.status IN ('rejected_bot', 'rejected_rate')) AS rejected
  FROM forms f`;

function successMessageFor(f: { success_message: string; double_opt_in: boolean; list_double_opt_in?: boolean | null }) {
  const doi = f.double_opt_in || !!f.list_double_opt_in;
  return doi && f.success_message === DEFAULT_SUCCESS ? DEFAULT_DOI_SUCCESS : f.success_message;
}

// ---------- plugin ----------

export default async function publicRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db, sys, cfg } = ctx;
  const formJson = (row: any) => ({ ...camel(row), fields: normalizeFields(row.fields), embedUrl: `${cfg.apiUrl}/v1/forms/${row.id}/embed.js` });

  // Every route in this (encapsulated) plugin gets a small body limit unless it declares its own.
  app.addHook('onRoute', (opts) => { opts.bodyLimit ??= PUBLIC_BODY_LIMIT; });
  // Some mailbox providers send the RFC 8058 POST as multipart/form-data. Only this plugin accepts it,
  // as an opaque bounded string; nothing but the one-click marker is ever read from it.
  app.addContentTypeParser('multipart/form-data', { parseAs: 'string', bodyLimit: PUBLIC_BODY_LIMIT }, (_req, body, done) => done(null, body));

  /** CORS preflight for storefront-called endpoints; @fastify/cors answers it in its onRequest hook. */
  const preflight = (url: string) => app.route({ method: 'OPTIONS', url, config: { cors: PUBLIC_CORS }, handler: async (_req, reply) => reply.code(204).send() });

  // ---------- tracking ----------

  route(app, {
    method: 'GET', url: '/t/o/*', summary: 'Open-tracking pixel (always a 1x1 GIF)', public: true,
    config: { rateLimit: { max: 3000, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const t = readToken(tokenParam(req).replace(/\.gif$/i, ''), 'open', cfg.signingKey, openToken);
    if (t) {
      try {
        await db.brand(t.b, async (tx) => {
          const msg = await one(tx, `SELECT sent_at, created_at FROM messages WHERE brand_id = $1 AND id = $2`, [t.b, t.m]);
          if (!msg) return;
          const sentAt: Date = msg.sent_at ?? msg.created_at;
          const verdict = classifyOpen({ userAgent: userAgent(req), ip: req.ip, secondsSinceSend: (Date.now() - sentAt.getTime()) / 1000 });
          await recordMessageEvent(tx, { brandId: t.b, messageId: t.m, type: 'open', machine: verdict.machine, machineReasons: verdict.reasons });
        });
      } catch (err) {
        req.log.warn({ err }, 'open recording failed');
      }
    }
    privateHeaders(reply);
    return reply.type('image/gif').header('Content-Length', PIXEL.length).send(PIXEL);
  });

  route(app, {
    method: 'GET', url: '/t/c/*', summary: 'Click-tracking redirect (bot-classified)', public: true,
    config: { rateLimit: { max: 1200, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const t = readToken(tokenParam(req), 'click', cfg.signingKey, clickToken);
    const target = t ? safeRedirect(t.u) : null;
    if (!t || !target) {
      return htmlPage(reply, 404, { title: 'This link is not valid', body: '<p>The link may have been copied incompletely. Please open it again from the original email.</p>' });
    }
    // The redirect is what the recipient is waiting for: recording is best-effort.
    try {
      await db.brand(t.b, async (tx) => {
        const msg = await one(tx, `SELECT sent_at, created_at FROM messages WHERE brand_id = $1 AND id = $2`, [t.b, t.m]);
        if (!msg) return;
        const sentAt: Date = msg.sent_at ?? msg.created_at;
        const burst = await one(tx,
          `SELECT count(DISTINCT detail ->> 'index')::int AS n FROM message_events
           WHERE brand_id = $1 AND message_id = $2 AND type = 'click' AND at > now() - interval '5 seconds' AND detail ->> 'index' <> $3`,
          [t.b, t.m, String(t.i)]);
        const verdict = classifyClick({
          userAgent: userAgent(req), ip: req.ip, secondsSinceSend: (Date.now() - sentAt.getTime()) / 1000,
          honeypot: t.h === 1, burstLinks: (burst?.n ?? 0) + 1,
        });
        await recordMessageEvent(tx, {
          brandId: t.b, messageId: t.m, type: 'click', machine: verdict.machine, machineReasons: verdict.reasons,
          detail: { url: target, index: t.i },
        });
      });
    } catch (err) {
      req.log.warn({ err }, 'click recording failed');
    }
    privateHeaders(reply);
    return reply.redirect(target, 302);
  });

  // ---------- unsubscribe ----------

  const PREVIEW_BODY = '<p>This is a preview of the unsubscribe page. Recipients of a real email see a one-button confirmation here; nothing happens in preview.</p>';
  const INVALID_UNSUB_BODY = '<p>This unsubscribe link is incomplete or damaged. Please open it again from the original email, or reply to that email and ask to be unsubscribed.</p>';

  /** Brand name + the recipient's current state, for rendering. */
  async function unsubState(tx: Queryable, t: z.infer<typeof unsubToken>) {
    const brand = await one(tx, `SELECT name FROM brands WHERE id = $1`, [t.b]);
    const msg = await one(tx, `SELECT profile_id, to_email FROM messages WHERE brand_id = $1 AND id = $2`, [t.b, t.m]);
    const profile = await getProfile(tx, t.b, msg?.profile_id ?? t.p);
    const email: string | null = profile?.email ?? msg?.to_email ?? null;
    const sup = email ? await one(tx, `SELECT reason FROM suppressions WHERE brand_id = $1 AND email = $2`, [t.b, email]) : null;
    // No live profile (erased) and no address means there is nothing left to mail.
    const done = profile ? profile.email_consent === 'unsubscribed' && !!sup : true;
    return { brandName: (brand?.name as string | undefined) ?? null, email, done };
  }

  route(app, {
    method: 'GET', url: '/u/*', summary: 'Unsubscribe confirmation page (does not unsubscribe)', public: true,
    config: { rateLimit: { max: 3000, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const raw = tokenParam(req);
    if (raw === 'preview') return htmlPage(reply, 200, { title: 'Unsubscribe (preview)', body: PREVIEW_BODY });
    const t = readToken(raw, 'unsub', cfg.signingKey, unsubToken);
    if (!t) return htmlPage(reply, 404, { title: 'Link not recognised', body: INVALID_UNSUB_BODY });
    const s = await db.brand(t.b, (tx) => unsubState(tx, t));
    const who = maskEmail(s.email);
    if (s.done) {
      return htmlPage(reply, 200, { title: 'You are unsubscribed', brand: s.brandName,
        body: `<p>${who ? `<strong>${esc(who)}</strong> is` : 'This address is'} already unsubscribed from ${esc(s.brandName ?? 'these')} marketing emails.</p>` });
    }
    return htmlPage(reply, 200, { title: 'Unsubscribe from marketing emails?', brand: s.brandName, body: `
      <p>${who ? `<strong>${esc(who)}</strong> will` : 'You will'} stop receiving marketing emails from ${esc(s.brandName ?? 'this sender')}. It takes effect immediately.</p>
      <form method="post" action=""><input type="hidden" name="confirm" value="1"><button type="submit">Unsubscribe</button></form>
      <p class="muted" style="margin-top:1.5rem">This unsubscribes you from all marketing email from this brand. You can instead manage individual topics through the Preferences link in any email.
      Order and account emails you need (such as receipts) may still be sent.</p>` });
  });

  route(app, {
    method: 'POST', url: '/u/*', summary: 'Unsubscribe (RFC 8058 one-click or the confirmation form)', public: true,
    // Gmail and Yahoo send every recipient's one-click POST from a few shared IPs: a tight per-IP
    // limit here would silently drop legally required unsubscribes. The HMAC is the real gate.
    config: { rateLimit: { max: 20_000, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const raw = tokenParam(req);
    const oneClick = isOneClick(req.body);
    if (raw === 'preview') {
      if (oneClick) { privateHeaders(reply); return reply.type('text/plain; charset=utf-8').send('Preview: nothing was changed'); }
      return htmlPage(reply, 200, { title: 'Unsubscribe (preview)', body: PREVIEW_BODY });
    }
    const t = readToken(raw, 'unsub', cfg.signingKey, unsubToken);
    if (!t) {
      if (oneClick) { privateHeaders(reply); return reply.status(404).type('text/plain; charset=utf-8').send('Unknown unsubscribe token'); }
      return htmlPage(reply, 404, { title: 'Link not recognised', body: INVALID_UNSUB_BODY });
    }
    const method = oneClick ? 'one_click' : 'link';
    let state: { brandName: string | null; email: string | null };
    try {
      state = await db.brand(t.b, async (tx) => {
        // Lock the message so a provider one-click and a human click racing each other apply once.
        const msg = await one(tx, `SELECT id, profile_id, to_email FROM messages WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [t.b, t.m]);
        const s = await unsubState(tx, t);
        if (s.done) return s; // idempotent: a repeat POST changes nothing and records nothing
        if (msg) {
          await recordMessageEvent(tx, { brandId: t.b, messageId: msg.id, type: 'unsubscribe', detail: { method } });
        }
        // recordMessageEvent unsubscribes the profile the message was sent to. Also cover the live
        // profile when that one has since been merged away, and the exact address that got the mail.
        const live = await getProfile(tx, t.b, msg?.profile_id ?? t.p);
        if (live && (!msg || live.id !== msg.profile_id) && live.email_consent !== 'unsubscribed') {
          await unsubscribeProfile(tx, t.b, live.id, `message:${t.m}`, msg ? t.m : null);
        }
        for (const email of new Set([live?.email, msg?.to_email].filter((e): e is string => !!e))) {
          await suppress(tx, t.b, email, 'unsubscribe', { source: `message:${t.m}`, messageId: msg ? t.m : null });
        }
        return s;
      });
    } catch (err) {
      req.log.error({ err }, 'unsubscribe failed');
      if (oneClick) { privateHeaders(reply); return reply.status(500).type('text/plain; charset=utf-8').send('Temporary failure, please retry'); }
      return htmlPage(reply, 500, { title: 'Something went wrong', body: '<p>We could not process your request. Please try again in a moment.</p>' });
    }
    if (oneClick) { privateHeaders(reply); return reply.type('text/plain; charset=utf-8').send('Unsubscribed'); }
    const who = maskEmail(state.email);
    return htmlPage(reply, 200, { title: 'You are unsubscribed', brand: state.brandName, body: `
      <p>${who ? `<strong>${esc(who)}</strong> will` : 'You will'} no longer receive marketing emails from ${esc(state.brandName ?? 'this sender')}.</p>
      <p class="muted">Unsubscribed by mistake? You can sign up again on the brand's website at any time.</p>` });
  });

  // ---------- recipient-managed subscription preferences ----------

  const INVALID_PREFERENCE_BODY = '<p>This preferences link is incomplete or damaged. Please open it again from the original email.</p>';

  async function preferenceState(tx: Queryable, t: z.infer<typeof preferenceToken>) {
    const brand = await one(tx, `SELECT name FROM brands WHERE id = $1`, [t.b]);
    const msg = await one(tx, `SELECT profile_id, to_email FROM messages WHERE brand_id = $1 AND id = $2`, [t.b, t.m]);
    const profile = await getProfile(tx, t.b, msg?.profile_id ?? t.p);
    if (!profile) return { brandName: (brand?.name as string | undefined) ?? null, profile: null, topics: [] };
    return {
      brandName: (brand?.name as string | undefined) ?? null,
      profile,
      topics: await profileTopicPreferences(tx, t.b, profile.id),
    };
  }

  route(app, {
    method: 'GET', url: '/p/*', summary: 'Subscription preferences page (does not change preferences)', public: true,
    config: { rateLimit: { max: 3000, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const raw = tokenParam(req);
    const t = readToken(raw, 'preferences', cfg.signingKey, preferenceToken);
    if (!t) return htmlPage(reply, 404, { title: 'Link not recognised', body: INVALID_PREFERENCE_BODY });
    const s = await db.brand(t.b, (tx) => preferenceState(tx, t));
    if (!s.profile || s.profile.email_consent !== 'subscribed') {
      return htmlPage(reply, 200, { title: 'Email preferences', brand: s.brandName,
        body: '<p>Your marketing-email subscription is no longer active. To receive marketing email again, please use this brand’s signup form.</p>' });
    }
    const options = s.topics.map((topic) => {
      const checked = topic.preference_state === 'subscribed' ? ' checked' : '';
      const description = topic.description ? `<span class="muted" style="display:block;margin-left:1.7rem">${esc(topic.description)}</span>` : '';
      return `<p><label><input type="checkbox" name="topic" value="${esc(topic.id)}"${checked}> <strong>${esc(topic.name)}</strong></label>${description}</p>`;
    }).join('');
    const allUrl = `${cfg.trackingUrl}/u/${signToken(t, cfg.signingKey, 'unsub')}`;
    return htmlPage(reply, 200, { title: 'Email preferences', brand: s.brandName, body: `
      <p>Choose the marketing email you want from ${esc(s.brandName ?? 'this sender')}. Your changes take effect before the next send.</p>
      <form method="post" action=""><input type="hidden" name="intent" value="preferences">${options || '<p class="muted">This brand has no active subscription topics.</p>'}<button type="submit">Save preferences</button></form>
      <form method="post" action="${esc(allUrl)}" style="margin-top:1.25rem"><input type="hidden" name="confirm" value="1"><button type="submit">Unsubscribe from all marketing email</button></form>` });
  });

  route(app, {
    method: 'POST', url: '/p/*', summary: 'Update subscription preferences', public: true,
    config: { rateLimit: { max: 3000, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const raw = tokenParam(req);
    const t = readToken(raw, 'preferences', cfg.signingKey, preferenceToken);
    if (!t) return htmlPage(reply, 404, { title: 'Link not recognised', body: INVALID_PREFERENCE_BODY });
    const body = req.body as Record<string, unknown> | undefined;
    if (body?.intent !== 'preferences') return htmlPage(reply, 400, { title: 'Could not save preferences', body: '<p>Please use the form on the preferences page.</p>' });
    const supplied = body.topic;
    const selected = new Set((Array.isArray(supplied) ? supplied : supplied === undefined ? [] : [supplied])
      .filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)));
    const out = await db.brand(t.b, async (tx) => {
      const s = await preferenceState(tx, t);
      if (!s.profile || s.profile.email_consent !== 'subscribed') return { ...s, changed: 0 };
      let changed = 0;
      for (const topic of s.topics) {
        const r = await setTopicPreference(tx, {
          brandId: t.b, profileId: s.profile.id, topicId: topic.id,
          state: selected.has(topic.id) ? 'subscribed' : 'unsubscribed', source: `preferences:${t.m}`, messageId: t.m,
        });
        if (r.changed) changed++;
      }
      return { ...s, changed };
    });
    return htmlPage(reply, 200, { title: 'Preferences saved', brand: out.brandName, body: `
      <p>Your email preferences have been saved${out.changed ? '' : '; nothing needed to change'}.</p>
      <p class="muted">They are applied before every marketing send. You can return to this page from any future email.</p>` });
  });

  // ---------- browser events ----------

  const trackBody = z.object({
    pk: z.string().regex(/^pk_[a-f0-9]{8,64}$/, 'is not a public key'),
    metric: z.string().trim().min(1).max(128),
    email: z.string().trim().email().max(254).optional(),
    anonymousId: z.string().max(128).optional(),
    properties: z.record(z.string().max(128), z.unknown()).optional()
      .refine((p) => !p || (Object.keys(p).length <= 50 && JSON.stringify(p).length <= 8192), 'must have at most 50 keys and 8 KB'),
    occurredAt: z.coerce.date().optional(),
  });

  preflight('/v1/track');
  route(app, {
    method: 'POST', url: '/v1/track', summary: 'Browser event (public key; cannot change consent)', public: true, body: z.unknown(),
    config: { rateLimit: { max: 120, timeWindow: '1 minute' }, cors: PUBLIC_CORS },
  }, async (req, reply) => {
    // navigator.sendBeacon posts JSON as text/plain to skip the CORS preflight.
    let raw: unknown = req.parsed.body;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { throw invalid('Body must be JSON'); }
    }
    const r = trackBody.safeParse(raw ?? {});
    if (!r.success) throw new RelayError('invalid_request', `Invalid body: ${r.error.issues.map((i) => `${i.path.join('.') || 'body'} ${i.message}`).join('; ')}`, 422, r.error.issues);
    const b = r.data;
    if (RESERVED_METRICS.has(b.metric.toLowerCase())) throw invalid(`"${b.metric}" is recorded by Relay or Shopify and cannot be sent from a browser`);
    if (b.occurredAt && b.occurredAt.getTime() < Date.now() - 7 * 86_400_000) throw invalid('occurredAt is more than 7 days old');
    const brand = await one(sys.pool,
      `SELECT b.id, b.settings,
         ARRAY(SELECT i.external_account FROM integrations i WHERE i.brand_id = b.id AND i.provider = 'shopify' AND i.status = 'active') AS shops,
         ARRAY(SELECT d.domain::text FROM sending_domains d WHERE d.brand_id = b.id AND d.status = 'verified') AS sending_domains
       FROM brands b WHERE b.public_key = $1`, [b.pk]);
    if (!brand) throw notFound('Public key');
    reply.status(202);
    // Relay has no anonymous-visitor identity store: an event with no email cannot be attached to a
    // profile, so it is acknowledged and deliberately dropped rather than silently half-stored.
    if (!b.email) return { accepted: false, reason: 'no_identity' };
    // A public key is public: browser events may only annotate people Relay already knows (via a form,
    // Shopify or the API), never create profiles, and never resurrect a complained/erased address.
    const known = await db.brand(brand.id, async (tx) => {
      const s = await suppressionFor(tx, brand.id, b.email!);
      if (s === 'complaint' || s === 'erasure') return null;
      return findProfile(tx, brand.id, { email: b.email });
    });
    if (!known) return { accepted: false, reason: 'unknown_profile' };
    // Browser properties can end up in email links (e.g. {{ event.recoveryUrl }}): keep only links to
    // the brand's own hosts, and record what was removed so the event explains itself.
    const clean = sanitizeBrowserProperties(b.properties ?? {},
      brandHosts({ shops: brand.shops, sendingDomains: brand.sending_domains, settings: brand.settings }));
    const res = await db.brand(brand.id, (tx) => ingestEvent(tx, brand.id, {
      // Only identity is passed: a browser can never set consent or overwrite profile fields.
      profile: { email: b.email },
      metric: b.metric,
      properties: {
        ...clean.properties, ...(b.anonymousId ? { $anonymous_id: b.anonymousId } : {}),
        ...(clean.stripped.length ? { [STRIPPED_KEY]: clean.stripped } : {}),
      },
      occurredAt: b.occurredAt, source: 'browser',
    }));
    return { accepted: true, eventId: res.eventId, ...(clean.stripped.length ? { strippedProperties: clean.stripped } : {}) };
  });

  // ---------- forms: management ----------

  const P = (req: any) => req.params as { brandId: string; id: string };

  async function assertList(tx: Queryable, brandId: string, listId: string | null | undefined) {
    if (!listId) return;
    const l = await one(tx, `SELECT id FROM lists WHERE brand_id = $1 AND id = $2`, [brandId, listId]);
    if (!l) throw invalid('listId does not refer to a list in this brand');
  }

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/forms', summary: 'List signup forms', scope: 'lists:read', query: page,
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:read');
    const { limit, cursor } = req.parsed.query;
    const c = decodeCursor(cursor)?.split('|');
    return db.brand(brandId, async (tx) => {
      const rows = await many(tx,
        `${FORM_SELECT} WHERE f.brand_id = $1 ${c ? 'AND (f.created_at, f.id) < ($3::timestamptz, $4::uuid)' : ''}
         ORDER BY f.created_at DESC, f.id DESC LIMIT $2`,
        c ? [brandId, limit + 1, c[0], c[1]] : [brandId, limit + 1]);
      const r = cursorPage(rows, limit, (f) => `${new Date(f.created_at).toISOString()}|${f.id}`);
      return { data: rows.slice(0, limit).map(formJson), nextCursor: r.nextCursor };
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/forms', summary: 'Create a signup form', scope: 'lists:write', body: formBody,
  }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'lists:write');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      await assertList(tx, brandId, b.listId);
      const brand = await one(tx, `SELECT settings FROM brands WHERE id = $1`, [brandId]);
      const doi = b.doubleOptIn ?? (brand?.settings?.doubleOptInDefault as boolean | undefined) ?? true;
      const row = await one(tx,
        `INSERT INTO forms (brand_id, name, list_id, double_opt_in, fields, success_message, consent_text, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [brandId, b.name, b.listId ?? null, doi, JSON.stringify(normalizeFields(b.fields ?? [])),
         b.successMessage || DEFAULT_SUCCESS, b.consentText || DEFAULT_CONSENT, b.status ?? 'live']);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'form.created', target: `form:${row!.id}`, detail: { doubleOptIn: doi, listId: b.listId ?? null }, ip: req.ip });
      reply.status(201);
      return formJson(await one(tx, `${FORM_SELECT} WHERE f.brand_id = $1 AND f.id = $2`, [brandId, row!.id]));
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/forms/:id', summary: 'Get a signup form', scope: 'lists:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:read');
    if (!uuid.safeParse(id).success) throw notFound('Form');
    return db.brand(brandId, async (tx) => {
      const f = await one(tx, `${FORM_SELECT} WHERE f.brand_id = $1 AND f.id = $2`, [brandId, id]);
      if (!f) throw notFound('Form');
      return formJson(f);
    });
  });

  route(app, {
    method: 'PATCH', url: '/v1/brands/:brandId/forms/:id', summary: 'Update a signup form', scope: 'lists:write', body: formBody.partial(),
  }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'lists:write');
    if (!uuid.safeParse(id).success) throw notFound('Form');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const cur = await one(tx, `SELECT * FROM forms WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [brandId, id]);
      if (!cur) throw notFound('Form');
      if (b.listId !== undefined) await assertList(tx, brandId, b.listId);
      // `null`/empty resets a text to its default; `undefined` leaves the column unchanged.
      const text = (v: string | null | undefined, current: string, dflt: string) => (v === undefined ? current : v || dflt);
      await tx.query(
        `UPDATE forms SET name = $3, list_id = $4, double_opt_in = $5, fields = $6, success_message = $7, consent_text = $8, status = $9
         WHERE brand_id = $1 AND id = $2`,
        [brandId, id, b.name ?? cur.name, b.listId === undefined ? cur.list_id : b.listId, b.doubleOptIn ?? cur.double_opt_in,
         JSON.stringify(normalizeFields(b.fields ?? cur.fields)), text(b.successMessage, cur.success_message, DEFAULT_SUCCESS),
         text(b.consentText, cur.consent_text, DEFAULT_CONSENT), b.status ?? cur.status]);
      const changed = Object.keys(b);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'form.updated', target: `form:${id}`, detail: { changed }, ip: req.ip });
      return formJson(await one(tx, `${FORM_SELECT} WHERE f.brand_id = $1 AND f.id = $2`, [brandId, id]));
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/forms/:id', summary: 'Delete a signup form (profiles and their consent are kept)', scope: 'lists:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'lists:write');
    if (!uuid.safeParse(id).success) throw notFound('Form');
    await db.brand(brandId, async (tx) => {
      const r = await tx.query(`DELETE FROM forms WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!r.rowCount) throw notFound('Form');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'form.deleted', target: `form:${id}`, ip: req.ip });
    });
  });

  // ---------- forms: public ----------

  /** Resolves a live form (any brand) from its public id, with its list's double-opt-in flag. */
  async function liveForm(id: string) {
    if (!uuid.safeParse(id).success) return null;
    return one(sys.pool,
      `SELECT f.*, l.double_opt_in AS list_double_opt_in, b.name AS brand_name, b.org_id, b.postal_address
       FROM forms f JOIN brands b ON b.id = f.brand_id LEFT JOIN lists l ON l.id = f.list_id AND l.brand_id = f.brand_id
       WHERE f.id = $1 AND f.status = 'live'`, [id]);
  }

  route(app, {
    method: 'GET', url: '/v1/forms/:id/embed.js', summary: 'Embeddable signup form script', public: true,
    config: { rateLimit: { max: 300, timeWindow: '1 minute' }, cors: PUBLIC_CORS },
  }, async (req, reply) => {
    const f = await liveForm((req.params as { id: string }).id);
    reply.type('application/javascript; charset=utf-8').header('X-Content-Type-Options', 'nosniff');
    if (!f) return reply.status(404).header('Cache-Control', 'no-store').send('/* Relay: this signup form is unavailable. */\n');
    const config = {
      id: f.id, base: cfg.apiUrl, fields: normalizeFields(f.fields), consentText: f.consent_text,
      successMessage: successMessageFor(f), button: 'Subscribe',
    };
    // Short cache: edits in the dashboard reach storefronts within minutes.
    return reply.header('Cache-Control', 'public, max-age=300').send(embedScript(config));
  });

  preflight('/v1/forms/:id/token');
  route(app, {
    method: 'GET', url: '/v1/forms/:id/token', summary: 'Issue a signed form timing token', public: true,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' }, cors: PUBLIC_CORS },
  }, async (req, reply) => {
    const f = await liveForm((req.params as { id: string }).id);
    if (!f) throw notFound('Form');
    reply.header('Cache-Control', 'no-store');
    return { token: signToken({ f: f.id, t: Date.now() }, cfg.signingKey, 'form') };
  });

  const submitBody = z.object({
    email: z.string().trim().max(320),
    token: z.string().max(1024),
    website: z.string().max(500).optional(),
    fields: z.record(z.string().max(40), z.string().max(500)).optional()
      .refine((v) => !v || Object.keys(v).length <= 20, 'at most 20 fields'),
  });

  preflight('/v1/forms/:id/submit');
  route(app, {
    method: 'POST', url: '/v1/forms/:id/submit', summary: 'Submit a signup form (honeypot + timing token + per-IP limits)', public: true, body: submitBody,
    config: { rateLimit: { max: 30, timeWindow: '10 minutes' }, cors: PUBLIC_CORS },
  }, async (req, reply) => {
    const f = await liveForm((req.params as { id: string }).id);
    if (!f) throw notFound('Form');
    reply.header('Cache-Control', 'no-store');
    const b = req.parsed.body;
    const brandId: string = f.brand_id;
    const email = b.email.toLowerCase();
    const ua = userAgent(req);
    // Bots get exactly the response a human gets, so they cannot learn which defense tripped.
    const generic = { ok: true, message: successMessageFor(f) };
    const recordRejection = (tx: Queryable, status: 'rejected_bot' | 'rejected_rate', reason: string) =>
      tx.query(`INSERT INTO form_submissions (brand_id, form_id, email, status, reject_reason, ip, user_agent) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [brandId, f.id, email.slice(0, 254), status, reason, req.ip, ua]);

    const limited = await db.brand(brandId, async (tx) => {
      const r = await one(tx,
        `SELECT count(*)::int AS n FROM form_submissions
         WHERE ip = $2 AND brand_id = $1 AND created_at > now() - $3::interval AND status <> 'rejected_rate'`,
        [brandId, req.ip, SUBMIT_IP_WINDOW]);
      if ((r?.n ?? 0) < SUBMIT_IP_MAX) return false;
      await recordRejection(tx, 'rejected_rate', `more than ${SUBMIT_IP_MAX} submissions per ${SUBMIT_IP_WINDOW} from this IP`);
      return true;
    });
    if (limited) throw new RelayError('rate_limited', 'Too many signups from this network. Please try again later.', 429);

    const tok = readToken(b.token, 'form', cfg.signingKey, formToken);
    const age = tok ? Date.now() - tok.t : -1;
    const botReason = !tok || tok.f !== f.id ? 'invalid_token'
      : age < FORM_TOKEN_MIN_AGE_MS ? 'submitted_too_fast'
        : age > FORM_TOKEN_MAX_AGE_MS ? 'token_expired'
          : b.website ? 'honeypot_filled' : null;
    if (botReason) {
      await db.brand(brandId, (tx) => recordRejection(tx, 'rejected_bot', botReason));
      return generic;
    }
    if (!EMAIL_RE.test(email) || email.length > 254) throw invalid('Please enter a valid email address');

    // Complaint/erasure suppressions are final: nothing is stored or sent (an erasure must not be
    // undone by re-collecting the address), and the caller cannot tell the difference.
    const suppression = await db.brand(brandId, (tx) => suppressionFor(tx, brandId, email));
    if (suppression === 'complaint' || suppression === 'erasure') {
      req.log.info({ formId: f.id, reason: suppression }, 'form submission ignored for suppressed address');
      return generic;
    }

    await db.brand(brandId, async (tx) => {
      const existing = await findProfile(tx, brandId, { email });
      // An anonymous form may create a profile but never overwrite an existing one's data.
      const extra = existing ? {} : profileFieldsFrom(normalizeFields(f.fields), b.fields ?? {});
      const upserted = (await upsertProfile(tx, brandId, { email, ...extra })).profile;
      // Double opt-in when the form or its list asks for it, and always to re-subscribe someone who
      // unsubscribed: otherwise anyone could type another person's address and undo their opt-out.
      const needsConfirm = upserted.email_consent !== 'subscribed'
        && (f.double_opt_in || !!f.list_double_opt_in || upserted.email_consent === 'unsubscribed' || suppression === 'unsubscribe');

      if (!needsConfirm) {
        const sub = await one(tx,
          `INSERT INTO form_submissions (brand_id, form_id, profile_id, email, status, ip, user_agent, confirmed_at)
           VALUES ($1,$2,$3,$4,'confirmed',$5,$6, now()) RETURNING id`, [brandId, f.id, upserted.id, email, req.ip, ua]);
        await subscribeFromForm(tx, { brandId, orgId: f.org_id, formId: f.id, listId: f.list_id, profileId: upserted.id, email,
          ip: req.ip, submissionId: sub!.id, method: 'single_opt_in' });
        return;
      }
      const sub = await one(tx,
        `INSERT INTO form_submissions (brand_id, form_id, profile_id, email, status, ip, user_agent)
         VALUES ($1,$2,$3,$4,'pending_confirmation',$5,$6) RETURNING id`, [brandId, f.id, upserted.id, email, req.ip, ua]);
      const recent = await one(tx,
        `SELECT count(*)::int AS n FROM form_submissions WHERE brand_id = $1 AND email = $2 AND status = 'pending_confirmation'
         AND created_at > now() - interval '24 hours'`, [brandId, email]);
      if ((recent?.n ?? 0) > CONFIRM_EMAILS_PER_DAY) return;
      if (suppression && suppression !== 'unsubscribe') return; // known-undeliverable: don't bounce platform mail
      const link = `${cfg.apiUrl}/v1/confirm/${signToken({ b: brandId, s: sub!.id, exp: Math.floor(Date.now() / 1000) + CONFIRM_TOKEN_TTL_S }, cfg.signingKey, 'form_confirm')}`;
      await enqueue(tx, 'platform.email', confirmationEmail({ to: email, brand: f.brand_name, postal: f.postal_address, link }),
        { brandId, dedupeKey: `form_confirm:${sub!.id}` });
    });
    return generic;
  });

  // ---------- double opt-in confirmation ----------

  const INVALID_CONFIRM_BODY = '<p>This confirmation link is incomplete or has expired (links work for 7 days). Please sign up again to get a new one.</p>';

  route(app, {
    method: 'GET', url: '/v1/confirm/*', summary: 'Double opt-in confirmation page', public: true,
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const t = readToken(tokenParam(req), 'form_confirm', cfg.signingKey, confirmToken);
    if (!t) return htmlPage(reply, 404, { title: 'Link not valid', body: INVALID_CONFIRM_BODY });
    const s = await db.brand(t.b, (tx) => one(tx,
      `SELECT s.status, s.email, b.name AS brand_name FROM form_submissions s JOIN brands b ON b.id = s.brand_id WHERE s.brand_id = $1 AND s.id = $2`, [t.b, t.s]));
    if (!s) return htmlPage(reply, 404, { title: 'Link not valid', body: INVALID_CONFIRM_BODY });
    if (s.status === 'confirmed') {
      return htmlPage(reply, 200, { title: 'Subscription confirmed', brand: s.brand_name, body: `<p>You're already subscribed to ${esc(s.brand_name)} emails. Thank you!</p>` });
    }
    // Confirmation happens on POST: corporate link scanners open every GET link in an email, and a
    // scanner must not be able to manufacture the consent that double opt-in exists to prove.
    return htmlPage(reply, 200, { title: 'Confirm your subscription', brand: s.brand_name, body: `
      <p>Confirm that <strong>${esc(maskEmail(s.email))}</strong> should receive marketing emails from ${esc(s.brand_name)}.</p>
      <form method="post" action=""><button type="submit">Yes, subscribe me</button></form>
      <p class="muted" style="margin-top:1.5rem">Didn't sign up? Just close this page: you won't be subscribed.</p>` });
  });

  route(app, {
    method: 'POST', url: '/v1/confirm/*', summary: 'Confirm a double opt-in subscription', public: true,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const t = readToken(tokenParam(req), 'form_confirm', cfg.signingKey, confirmToken);
    if (!t) return htmlPage(reply, 404, { title: 'Link not valid', body: INVALID_CONFIRM_BODY });
    const out = await db.brand(t.b, async (tx) => {
      const s = await one(tx,
        `SELECT s.*, f.list_id, b.name AS brand_name, b.org_id FROM form_submissions s
         JOIN brands b ON b.id = s.brand_id LEFT JOIN forms f ON f.id = s.form_id
         WHERE s.brand_id = $1 AND s.id = $2 FOR UPDATE OF s`, [t.b, t.s]);
      if (!s) return null;
      if (s.status === 'confirmed') return { brand: s.brand_name as string, ok: true };
      if (s.status !== 'pending_confirmation') return null;
      const sup = await suppressionFor(tx, t.b, s.email);
      if (sup === 'complaint' || sup === 'erasure') return { brand: s.brand_name as string, ok: false };
      const profile = (await upsertProfile(tx, t.b, { email: s.email })).profile;
      await tx.query(`UPDATE form_submissions SET status = 'confirmed', confirmed_at = now(), profile_id = $3 WHERE brand_id = $1 AND id = $2`,
        [t.b, t.s, profile.id]);
      await subscribeFromForm(tx, { brandId: t.b, orgId: s.org_id, formId: s.form_id, listId: s.list_id, profileId: profile.id, email: s.email,
        ip: s.ip ?? req.ip, confirmIp: req.ip, submissionId: s.id, method: 'double_opt_in' });
      return { brand: s.brand_name as string, ok: true };
    });
    if (!out) return htmlPage(reply, 404, { title: 'Link not valid', body: INVALID_CONFIRM_BODY });
    if (!out.ok) return htmlPage(reply, 200, { title: 'We could not confirm this subscription', brand: out.brand, body: '<p>Please contact the brand directly if you would like to receive their emails.</p>' });
    return htmlPage(reply, 200, { title: 'Subscription confirmed', brand: out.brand, body: `<p>Thanks! You'll now receive emails from ${esc(out.brand)}. Every email has an unsubscribe link.</p>` });
  });
}

// ---------- form helpers (module scope; used by the public routes) ----------

/** Maps submitted values onto a NEW profile, accepting only fields the form actually declares. */
function profileFieldsFrom(defs: FormFieldDef[], values: Record<string, string>) {
  const out: { firstName?: string; lastName?: string; phone?: string; properties?: Record<string, string> } = {};
  const props: Record<string, string> = {};
  for (const d of defs) {
    const v = values[d.key]?.trim();
    if (d.key === 'email' || !v) continue;
    if (d.key === 'first_name') out.firstName = v.slice(0, 120);
    else if (d.key === 'last_name') out.lastName = v.slice(0, 120);
    else if (d.key === 'phone') out.phone = v.slice(0, 32);
    else props[d.key] = v;
  }
  if (Object.keys(props).length) out.properties = props;
  return out;
}

/** Records consent (source `form:<id>`), list membership (+ list.joined for welcome flows) and a Subscribed event. */
async function subscribeFromForm(tx: Queryable, o: {
  brandId: string; orgId: string; formId: string; listId: string | null; profileId: string; email: string;
  ip: string; confirmIp?: string; submissionId: string; method: 'single_opt_in' | 'double_opt_in';
}) {
  const r = await upsertProfile(tx, o.brandId, {
    email: o.email, consent: {
      state: 'subscribed', source: `form:${o.formId}`, ip: o.ip, confirmed: o.method === 'double_opt_in',
      // A confirmed double opt-in is the person's own fresh consent: the only form path that may lift
      // an earlier unsubscribe (single opt-in re-subscriptions are always routed through confirmation).
      ...(o.method === 'double_opt_in' ? { freshConsent: { method: 'double_opt_in' as const, at: new Date(), reference: `form_submission:${o.submissionId}` } } : {}),
    },
  });
  if (o.listId) {
    const added = await tx.query(
      `INSERT INTO list_members (brand_id, list_id, profile_id, source) SELECT $1, l.id, $3, $4 FROM lists l WHERE l.brand_id = $1 AND l.id = $2
       ON CONFLICT DO NOTHING`, [o.brandId, o.listId, r.profile.id, `form:${o.formId}`]);
    if (added.rowCount) await enqueue(tx, 'list.joined', { listId: o.listId, profileIds: [r.profile.id] }, { brandId: o.brandId });
  }
  if (r.consentChanged) {
    await ingestEvent(tx, o.brandId, {
      profile: { id: r.profile.id }, metric: METRICS.subscribed, source: 'form',
      properties: { form_id: o.formId, list_id: o.listId, method: o.method, submission_id: o.submissionId },
    });
    await audit(tx, { orgId: o.orgId, brandId: o.brandId, actor: `form:${o.formId}`, action: 'profile.consent.subscribed', target: `profile:${r.profile.id}`,
      detail: { method: o.method, submissionId: o.submissionId }, ip: o.confirmIp ?? o.ip });
  }
}

/** Double opt-in email. Sent from the platform address, so it says plainly whom it is for. */
function confirmationEmail(o: { to: string; brand: string; postal: string | null; link: string }) {
  const text = [
    'Hi,',
    '',
    `Someone (hopefully you) asked to receive marketing emails from ${o.brand} at ${o.to}. Please confirm by opening this link:`,
    '',
    o.link,
    '',
    `If this wasn't you, ignore this email: you won't be subscribed and won't hear from ${o.brand}. The link expires in 7 days.`,
    '',
    `Sent by Relay on behalf of ${o.brand}.${o.postal ? `\n${o.postal}` : ''}`,
  ].join('\n');
  const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1c1917;line-height:1.5">
<p>Hi,</p>
<p>Someone (hopefully you) asked to receive marketing emails from <strong>${esc(o.brand)}</strong> at ${esc(o.to)}.</p>
<p><a href="${esc(o.link)}" style="display:inline-block;padding:10px 18px;background:#1c1917;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">Confirm subscription</a></p>
<p style="color:#57534e;font-size:14px">If this wasn't you, ignore this email: you won't be subscribed. The link expires in 7 days.</p>
<p style="color:#78716c;font-size:12px">Sent by Relay on behalf of ${esc(o.brand)}.${o.postal ? `<br>${esc(o.postal)}` : ''}</p>
</body></html>`;
  return { to: o.to, subject: `Confirm your subscription to ${o.brand}`, text, html };
}

/**
 * The embed script. Plain ES5 with no dependencies: it mounts next to its own <script> tag (or into
 * `[data-relay-form="<id>"]`), fetches a timing token, and posts without cookies. All text is set
 * with textContent. The config is JSON with `<` and line separators escaped so it cannot end the script.
 */
function embedScript(config: Record<string, unknown>): string {
  const json = JSON.stringify(config).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `/* Relay signup form */
(function () {
  'use strict';
  var C = ${json};
  var script = document.currentScript;
  var src = script && script.src ? script.src : '';
  var at = src.indexOf('/v1/forms/');
  var base = at > 0 ? src.slice(0, at) : C.base;
  var mount = document.querySelector('[data-relay-form="' + C.id + '"]');
  if (!mount) {
    mount = document.createElement('div');
    if (script && script.parentNode) script.parentNode.insertBefore(mount, script.nextSibling); else document.body.appendChild(mount);
  }
  if (mount.getAttribute('data-relay-mounted')) return;
  mount.setAttribute('data-relay-mounted', '1');

  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  var AUTO = { email: 'email', first_name: 'given-name', last_name: 'family-name', phone: 'tel' };
  var form = el('form', { 'class': 'relay-form', novalidate: '' });
  form.style.cssText = 'display:grid;gap:8px;max-width:420px;font:inherit';
  var inputs = {};
  for (var i = 0; i < C.fields.length; i++) {
    var f = C.fields[i];
    var id = 'relay-' + C.id.slice(0, 8) + '-' + f.key;
    var label = el('label', { 'for': id }, f.label + (f.required ? '' : ' (optional)'));
    var input = el('input', { id: id, name: f.key, type: f.type || 'text', autocomplete: AUTO[f.key] || 'off', maxlength: f.key === 'email' ? '254' : '200' });
    if (f.required) input.setAttribute('required', '');
    input.style.cssText = 'font:inherit;padding:8px 10px;border:1px solid #a8a29e;border-radius:6px';
    inputs[f.key] = input;
    form.appendChild(label);
    form.appendChild(input);
  }
  // Honeypot: off-screen and hidden from assistive technology; people never fill it, bots do.
  var trap = el('div', { 'aria-hidden': 'true' });
  trap.style.cssText = 'position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden';
  var hp = el('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off' });
  trap.appendChild(hp);
  form.appendChild(trap);
  if (C.consentText) { var consent = el('p', {}, C.consentText); consent.style.cssText = 'margin:0;font-size:.85em;opacity:.8'; form.appendChild(consent); }
  var button = el('button', { type: 'submit' }, C.button);
  button.style.cssText = 'font:inherit;font-weight:600;padding:9px 14px;border:0;border-radius:6px;background:#1c1917;color:#fff;cursor:pointer';
  form.appendChild(button);
  var status = el('p', { role: 'status', 'aria-live': 'polite' });
  status.style.cssText = 'margin:0;font-size:.9em';
  form.appendChild(status);
  mount.appendChild(form);

  var token = null, tokenAt = 0;
  function getToken() {
    return fetch(base + '/v1/forms/' + encodeURIComponent(C.id) + '/token', { credentials: 'omit', cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('token'); return r.json(); })
      .then(function (j) { token = j.token; tokenAt = Date.now(); });
  }
  getToken()['catch'](function () {});

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var email = (inputs.email.value || '').trim();
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(email)) { status.textContent = 'Please enter a valid email address.'; inputs.email.focus(); return; }
    for (var k in inputs) {
      if (Object.prototype.hasOwnProperty.call(inputs, k) && inputs[k].hasAttribute('required') && !inputs[k].value.trim()) {
        status.textContent = 'Please fill in all required fields.'; inputs[k].focus(); return;
      }
    }
    button.disabled = true;
    status.textContent = 'Submitting...';
    var fresh = !token || Date.now() - tokenAt > 100 * 60 * 1000 ? getToken() : Promise.resolve();
    fresh.then(function () {
      // The server rejects submissions less than 3 seconds after the token was issued.
      return new Promise(function (res) { setTimeout(res, Math.max(0, 3200 - (Date.now() - tokenAt))); });
    }).then(function () {
      var fields = {};
      for (var k in inputs) if (Object.prototype.hasOwnProperty.call(inputs, k) && k !== 'email' && inputs[k].value.trim()) fields[k] = inputs[k].value.trim();
      return fetch(base + '/v1/forms/' + encodeURIComponent(C.id) + '/submit', {
        method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, token: token, website: hp.value, fields: fields })
      });
    }).then(function (r) {
      return r.json()['catch'](function () { return {}; }).then(function (j) { return { r: r, j: j }; });
    }).then(function (x) {
      if (x.r.ok) {
        var done = el('p', { role: 'status' }, (x.j && x.j.message) || C.successMessage);
        done.style.cssText = 'margin:0;font-weight:600';
        mount.replaceChild(done, form);
        return;
      }
      button.disabled = false;
      status.textContent = x.r.status === 429 ? 'Too many attempts. Please try again later.'
        : (x.j && x.j.error && x.j.error.message) || 'Something went wrong. Please try again.';
    })['catch'](function () {
      button.disabled = false;
      status.textContent = 'Could not reach the server. Please try again.';
    });
  });
})();
`;
}
