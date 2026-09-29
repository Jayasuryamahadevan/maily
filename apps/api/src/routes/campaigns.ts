/**
 * Campaigns: drafts, preflight, test sends, scheduling with human approval, lifecycle controls
 * and the evidence report. Sending itself happens in the worker (apps/worker/src/campaigns.ts):
 * this module only moves the campaign through its state machine, and the worker's scheduler
 * picks up `scheduled` campaigns whose time has come.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { notFound, invalid, forbidden, conflict, RelayError, holdoutLift, warmupDailyCap, DEFAULT_ATTRIBUTION, type Check } from '@relay/core';
import { one, many, enqueue, audit, upsertProfile, capacityRemaining, activeTopic, defaultTopic, type Queryable } from '@relay/db';
import { renderTemplate, renderSubject, lintEmail } from '@relay/mail';
import { route, camel, page } from '../http.js';
import { requireBrand, requireUser, type BrandAccess } from '../auth.js';
import type { AppCtx } from '../context.js';

const STATUSES = ['draft', 'pending_approval', 'scheduled', 'sending', 'sent', 'paused', 'cancelled', 'failed'] as const;
const MAX_SCHEDULE_AHEAD_MS = 366 * 86_400_000;

const audienceRef = z.object({ type: z.enum(['list', 'segment']), id: z.string().uuid() });
const audienceSchema = z.object({
  include: z.array(audienceRef).max(50).default([]),
  exclude: z.array(audienceRef).max(50).default([]),
});
// Drafts may be saved incomplete (the wizard saves after step one); preflight blocks scheduling
// until template, subject and audience are all present.
const optText = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v === '' ? null : v));
const campaignFields = {
  name: z.string().trim().min(1).max(200),
  templateId: z.union([z.string().uuid(), z.literal('')]).nullable().optional().transform((v) => (v === '' ? null : v)),
  topicId: z.string().uuid().optional(),
  subject: z.string().max(500).optional(),
  preheader: optText(500),
  fromName: optText(120),
  fromEmail: z.union([z.string().trim().toLowerCase().email().max(254), z.literal('')]).nullable().optional().transform((v) => (v === '' ? null : v)),
  audience: audienceSchema.optional(),
  smartSendingHours: z.number().int().min(0).max(168).optional(),
  holdoutPercent: z.number().min(0).max(50).optional(),
};
const createBody = z.object(campaignFields);
const patchBody = z.object(campaignFields).partial();
type Audience = z.infer<typeof audienceSchema>;

/** Matches the web `Campaign` type while keeping the raw columns for API clients. */
export function campaignJson(c: any) {
  return { ...camel(c), holdoutPercent: Number(c.holdout_percent), sendAt: c.scheduled_at, sentAt: c.send_finished_at };
}

const ids = (refs: { type: string; id: string }[], t: 'list' | 'segment') => refs.filter((r) => r.type === t).map((r) => r.id);

/** Same audience predicate as the worker's prepareCampaign, so preflight counts match what gets snapshotted. */
function audienceSql(param: number) {
  return `(p.id IN (SELECT profile_id FROM list_members WHERE list_id = ANY($${param}::uuid[]))
        OR p.id IN (SELECT profile_id FROM segment_members WHERE segment_id = ANY($${param + 1}::uuid[])))`;
}

async function assertAudienceOwned(tx: Queryable, brandId: string, a: Audience) {
  const all = [...a.include, ...a.exclude];
  const lists = [...new Set(ids(all, 'list'))];
  const segs = [...new Set(ids(all, 'segment'))];
  if (lists.length) {
    const r = await one(tx, `SELECT count(*)::int AS n FROM lists WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [brandId, lists]);
    if (r!.n !== lists.length) throw invalid('Audience references a list that does not exist in this brand');
  }
  if (segs.length) {
    const r = await one(tx, `SELECT count(*)::int AS n FROM segments WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [brandId, segs]);
    if (r!.n !== segs.length) throw invalid('Audience references a segment that does not exist in this brand');
  }
}

async function assertTemplateOwned(tx: Queryable, brandId: string, templateId: string | null | undefined) {
  if (!templateId) return;
  if (!await one(tx, `SELECT 1 FROM templates WHERE brand_id = $1 AND id = $2`, [brandId, templateId])) throw invalid('Template does not exist in this brand');
}

async function resolveTopic(tx: Queryable, brandId: string, topicId?: string | null) {
  const topic = topicId ? await activeTopic(tx, brandId, topicId) : await defaultTopic(tx, brandId);
  if (!topic) throw invalid(topicId ? 'Subscription topic does not exist or is archived in this brand' : 'Brand has no active default subscription topic');
  return topic;
}

async function lockCampaign(tx: Queryable, brandId: string, id: string) {
  const c = await one(tx, `SELECT * FROM campaigns WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [brandId, id]);
  if (!c) throw notFound('Campaign');
  return c;
}

export interface PreflightResult {
  audienceSize: number; suppressed: number; notSubscribed: number; estimatedSends: number;
  blocking: string[]; warnings: string[]; checks: Check[];
}

/**
 * Everything the worker would check per message, evaluated once for the whole campaign, plus
 * content and volume checks. Blocking issues would make every message skip (or break the law);
 * warnings are things a human should know before pressing send.
 */
async function runPreflight(ctx: AppCtx, tx: Queryable, c: any): Promise<PreflightResult> {
  const brandId: string = c.brand_id;
  const checks: Check[] = [];
  const blocking: string[] = [];
  const warnings: string[] = [];
  const check = (name: string, pass: boolean, detail: string, severity: 'block' | 'warn' | 'info' = 'block') => {
    checks.push({ name, pass, detail });
    if (!pass && severity === 'block') blocking.push(detail);
    if (!pass && severity === 'warn') warnings.push(detail);
  };
  const brand = await one(tx, `SELECT * FROM brands WHERE id = $1`, [brandId]);
  const topic = c.topic_id ? await activeTopic(tx, brandId, c.topic_id) : null;

  // ---- audience ----
  const include = c.audience?.include ?? [];
  const exclude = c.audience?.exclude ?? [];
  const aud = [ids(include, 'list'), ids(include, 'segment'), ids(exclude, 'list'), ids(exclude, 'segment')];
  const stats = await one(tx,
    `WITH a AS (
       SELECT p.id, p.email_consent = 'subscribed' AS subscribed,
              EXISTS (SELECT 1 FROM suppressions s WHERE s.brand_id = p.brand_id AND s.email = p.email) AS suppressed
       FROM profiles p WHERE p.brand_id = $1 AND p.merged_into IS NULL AND p.email IS NOT NULL
         AND ${audienceSql(2)} AND NOT ${audienceSql(4)})
     SELECT count(*)::int AS matched,
            count(*) FILTER (WHERE suppressed)::int AS suppressed,
            count(*) FILTER (WHERE NOT suppressed AND NOT subscribed)::int AS not_subscribed,
            count(*) FILTER (WHERE NOT suppressed AND subscribed)::int AS eligible,
            count(*) FILTER (WHERE NOT suppressed AND subscribed AND $6::int > 0 AND EXISTS (
              SELECT 1 FROM messages m WHERE m.brand_id = $1 AND m.profile_id = a.id AND m.kind = 'marketing'
                AND m.status IN ('sent','delivered') AND m.sent_at > now() - make_interval(hours => $6::int)))::int AS recently_mailed
     FROM a`, [brandId, ...aud, c.smart_sending_hours]);
  const holdoutPct = Number(c.holdout_percent);
  const expectedHoldout = Math.round(stats!.eligible * holdoutPct / 100);
  // Matches the funnel the UI shows: audience − suppressed − not subscribed. Holdout and smart
  // sending are applied per recipient at send time, so they only refine the capacity estimate.
  const estimatedSends = stats!.eligible;
  const likelySends = Math.max(0, estimatedSends - expectedHoldout - stats!.recently_mailed);

  check('audience_selected', include.length > 0, include.length > 0 ? `${include.length} list(s)/segment(s) included, ${exclude.length} excluded` : 'No audience: include at least one list or segment');
  if (include.length > 0) {
    check('audience_size', stats!.eligible > 0, stats!.eligible > 0
      ? `${stats!.eligible} subscribed, unsuppressed profiles in the audience`
      : 'The audience has no subscribed, unsuppressed profiles with an email address — nobody would receive this campaign');
  }
  check('subscription_topic', !!topic, topic
    ? `Recipients can manage the “${topic.name}” preference from every email`
    : 'The campaign subscription topic is unavailable; choose an active topic before scheduling');

  // ---- brand ----
  check('brand_review', brand.review_status === 'approved', brand.review_status === 'approved'
    ? 'Brand onboarding review approved'
    : `Brand onboarding review is ${brand.review_status}; marketing email is blocked until it is approved`);
  const paused = brand.send_status === 'paused' || brand.send_status === 'under_review';
  check('brand_status', !paused, paused
    ? `Brand sending is ${brand.send_status.replace('_', ' ')}${brand.send_status_reason ? ` (${brand.send_status_reason})` : ''}; see Deliverability`
    : `Brand send status: ${brand.send_status}`);
  check('postal_address', !!brand.postal_address?.trim(), brand.postal_address?.trim()
    ? 'Postal address configured'
    : 'No postal address configured for this brand; CAN-SPAM requires one in every marketing email (Settings)');

  // ---- sender authentication (same domain choice as the worker's gatherFacts) ----
  const fromEmail: string | null = c.from_email ?? brand.default_from_email;
  const fromDomain = fromEmail?.split('@')[1]?.toLowerCase() ?? '';
  let domain: any = null;
  if (!fromEmail) {
    check('from_address', false, 'No From address: set one on the campaign or a default From email on the brand');
  } else {
    checks.push({ name: 'from_address', pass: true, detail: fromEmail });
    domain = await one(tx,
      `SELECT * FROM sending_domains WHERE brand_id = $1 AND ($2 = domain::text OR $2 LIKE '%.' || domain::text)
       ORDER BY (status = 'verified') DESC, length(domain::text) DESC LIMIT 1`, [brandId, fromDomain]);
    const devSkipDns = process.env.RELAY_DEV_SKIP_DNS === 'true' && ctx.cfg.mailProvider !== 'ses';
    if (!domain) {
      check('sending_domain', false, `The From domain ${fromDomain} is not a sending domain of this brand; add and verify it (or a parent domain) in Deliverability`);
    } else {
      const verified = devSkipDns || domain.status === 'verified';
      check('sending_domain', verified, verified
        ? `${fromDomain} is aligned with verified sending domain ${domain.domain}${devSkipDns && domain.status !== 'verified' ? ' (DNS checks skipped in development)' : ''}`
        : `Sending domain ${domain.domain} is ${domain.status}: SPF/DKIM are not verified yet`);
      const dmarc = devSkipDns || !!domain.last_check?.dmarcPresent;
      check('dmarc', dmarc, dmarc ? 'DMARC record present' : `No DMARC record found for ${domain.domain}; Gmail, Yahoo and Microsoft reject bulk mail without one`);
    }
  }

  // ---- content ----
  const subject = (c.subject ?? '').trim();
  check('subject', subject.length > 0, subject ? `Subject set (${subject.length} characters)` : 'Subject is empty');
  const t = c.template_id ? await one(tx, `SELECT format, source, text_source FROM templates WHERE brand_id = $1 AND id = $2`, [brandId, c.template_id]) : null;
  if (!t) {
    check('template', false, c.template_id ? 'The selected template no longer exists' : 'No template selected');
  } else {
    const unsub = `${ctx.cfg.trackingUrl}/u/preview`;
    const context = {
      profile: { email: 'jane@example.com', first_name: 'Jane', last_name: 'Doe' },
      brand: { name: brand.name, postal_address: brand.postal_address ?? '' },
      event: {}, unsubscribe_url: unsub, preferences_url: unsub, view_in_browser_url: '#',
    };
    try {
      const r = await renderTemplate({ format: t.format, source: t.source, textSource: t.text_source }, context);
      if (subject) await renderSubject(c.subject, context);
      if (c.preheader) await renderSubject(c.preheader, context);
      const lint = [...r.warnings, ...lintEmail(r.html, { requireUnsubscribe: true, postalAddress: brand.postal_address, unsubscribeUrl: unsub })];
      const errors = lint.filter((l) => l.startsWith('error:'));
      check('template_render', true, 'Template renders with sample data', 'info');
      check('content_lint', errors.length === 0, errors.length ? `Content: ${errors.map((e) => e.slice(7)).join('; ')}` : 'Unsubscribe link and postal address present');
      for (const w of lint.filter((l) => !l.startsWith('error:'))) warnings.push(`Content: ${w.replace(/^warning:\s*/, '')}`);
    } catch (e) {
      check('template_render', false, `Template or subject failed to render: ${(e as Error).message.slice(0, 300)}`);
    }
  }

  // ---- volume ----
  if (stats!.recently_mailed > 0) {
    check('smart_sending', false, `Smart sending: about ${stats!.recently_mailed} profile(s) got a marketing email in the last ${c.smart_sending_hours}h and will be skipped`, 'warn');
  } else {
    checks.push({ name: 'smart_sending', pass: true, detail: c.smart_sending_hours > 0 ? `Smart sending window ${c.smart_sending_hours}h; nobody in the audience is inside it` : 'Smart sending disabled' });
  }
  if (holdoutPct > 0) {
    const ok = expectedHoldout >= 100 && stats!.eligible - expectedHoldout >= 100;
    check('holdout', ok, ok ? `Holdout ${holdoutPct}% ≈ ${expectedHoldout} profiles` : `Holdout ${holdoutPct}% ≈ ${expectedHoldout} profiles; both groups need at least 100 profiles to measure lift`, 'warn');
  } else {
    checks.push({ name: 'holdout', pass: true, detail: 'No holdout: incremental revenue will not be measurable' });
  }
  const remaining = await remainingCapacity(ctx, tx, brand, domain);
  check('daily_capacity', likelySends <= remaining, likelySends <= remaining
    ? `${remaining} sends left in today's capacity`
    : `About ${likelySends} sends but only ${Math.max(0, remaining)} left in today's capacity${brand.send_status === 'warming' ? ' (domain warm-up)' : ''}; the rest are deferred to the next day(s)`, 'warn');
  if (brand.settings?.quietHours) {
    checks.push({ name: 'quiet_hours', pass: true, detail: `Quiet hours ${brand.settings.quietHours[0]}:00–${brand.settings.quietHours[1]}:00 recipient-local; sends inside them are deferred` });
  }

  return { audienceSize: stats!.matched, suppressed: stats!.suppressed, notSubscribed: stats!.not_subscribed, estimatedSends, blocking, warnings, checks };
}

/** Mirrors the worker's dailyLimits(); the counters themselves are only readable through the system role. */
async function remainingCapacity(ctx: AppCtx, tx: Queryable, brand: any, domain: any): Promise<number> {
  const now = new Date();
  const configured = Number(brand.settings?.dailySendLimit ?? ctx.cfg.defaultBrandDailySendLimit);
  let brandLimit = Math.min(Math.max(1, configured), ctx.cfg.maxBrandDailySendLimit);
  if (brand.send_status === 'warming') {
    const start = domain?.warmup_started_at ? new Date(domain.warmup_started_at) : now;
    brandLimit = Math.min(brandLimit, warmupDailyCap(Math.floor((now.getTime() - start.getTime()) / 86_400_000)));
  } else if (brand.send_status === 'throttled') {
    const avg = await one(tx, `SELECT COALESCE(avg(sent), 0)::int AS a FROM deliverability_daily WHERE brand_id = $1 AND provider = 'all' AND day >= current_date - 7 AND day < current_date`, [brand.id]);
    brandLimit = Math.min(brandLimit, Math.max(500, Math.floor((avg?.a ?? 0) / 2)));
  }
  return capacityRemaining(ctx.sys.pool, {
    day: now.toISOString().slice(0, 10), brandId: brand.id, brandLimit, platformLimit: ctx.cfg.platformDailySendLimit,
  });
}

/** Records the template version and audience segment versions that this schedule/approval covers. */
async function pin(tx: Queryable, c: any) {
  const segIds = (c.audience?.include ?? []).concat(c.audience?.exclude ?? []).filter((r: any) => r.type === 'segment').map((r: any) => r.id);
  const segs = await many(tx, `SELECT id, version FROM segments WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [c.brand_id, segIds]);
  await tx.query(
    `UPDATE campaigns SET template_version = (SELECT version FROM templates WHERE brand_id = $1 AND id = $3), audience_versions = $4 WHERE brand_id = $1 AND id = $2`,
    [c.brand_id, c.id, c.template_id, JSON.stringify(Object.fromEntries(segs.map((s) => [s.id, s.version])))]);
}

function blockingError(p: PreflightResult) {
  return new RelayError('preflight_failed', `Campaign cannot be scheduled: ${p.blocking.join('; ')}`, 422, { blocking: p.blocking, preflight: p });
}

export default async function campaignsRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  const P = (req: any) => req.params as { brandId: string; id: string };

  /** Loads + locks the campaign, checks the transition, applies `set`, audits. */
  async function transition(a: BrandAccess, id: string, action: string, from: readonly string[], set: (c: any, tx: Queryable) => Promise<any>) {
    return db.brand(a.brandId, async (tx) => {
      const c = await lockCampaign(tx, a.brandId, id);
      if (!from.includes(c.status)) throw conflict(`Cannot ${action} a campaign that is ${c.status.replace('_', ' ')} (allowed from: ${from.join(', ')})`);
      const u = await set(c, tx);
      await audit(tx, { orgId: a.orgId, brandId: a.brandId, actor: a.actor, action: `campaign.${action}`, target: `campaign:${id}`, detail: { from: c.status, to: u.status } });
      return campaignJson(u);
    });
  }

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/campaigns', summary: 'List campaigns', scope: 'campaigns:read',
    query: page.extend({ status: z.enum(STATUSES).optional() }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'campaigns:read');
    const q = req.parsed.query;
    // Cursor is (created_at text, id): the text form round-trips microseconds exactly.
    const [at, after] = q.cursor ? Buffer.from(q.cursor, 'base64url').toString().split('|') : [];
    if (q.cursor && (!at || !after || !/^[0-9a-f-]{36}$/.test(after))) throw invalid('Malformed cursor');
    return db.brand(brandId, async (tx) => {
      const rows = await many(tx,
        `SELECT *, created_at::text AS _cursor FROM campaigns WHERE brand_id = $1 AND ($2::text IS NULL OR status = $2)
           AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
         ORDER BY created_at DESC, id DESC LIMIT $5`,
        [brandId, q.status ?? null, at ?? null, after ?? null, q.limit + 1]);
      const more = rows.length > q.limit;
      const data = rows.slice(0, q.limit);
      const last = data[data.length - 1];
      return {
        data: data.map(({ _cursor, ...c }) => campaignJson(c)),
        nextCursor: more && last ? Buffer.from(`${last._cursor}|${last.id}`).toString('base64url') : null,
      };
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/campaigns', summary: 'Create a draft campaign', scope: 'campaigns:write', body: createBody }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    const b = req.parsed.body;
    const out = await db.brand(brandId, async (tx) => {
      await assertTemplateOwned(tx, brandId, b.templateId);
      const topic = await resolveTopic(tx, brandId, b.topicId);
      const audience = b.audience ?? { include: [], exclude: [] };
      await assertAudienceOwned(tx, brandId, audience);
      const brand = await one(tx, `SELECT settings FROM brands WHERE id = $1`, [brandId]);
      const c = await one(tx,
        `INSERT INTO campaigns (brand_id, name, template_id, topic_id, subject, preheader, from_name, from_email, audience, smart_sending_hours, holdout_percent, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [brandId, b.name, b.templateId ?? null, topic.id, b.subject ?? '', b.preheader ?? null, b.fromName ?? null, b.fromEmail ?? null, JSON.stringify(audience),
         b.smartSendingHours ?? Number(brand?.settings?.smartSendingHours ?? 16), b.holdoutPercent ?? 0, a.actor]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'campaign.created', target: `campaign:${c.id}`, detail: { topicId: topic.id } });
      return campaignJson(c);
    });
    reply.status(201);
    return out;
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/campaigns/:id', summary: 'Get a campaign', scope: 'campaigns:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'campaigns:read');
    return db.brand(brandId, async (tx) => {
      const c = await one(tx, `SELECT * FROM campaigns WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!c) throw notFound('Campaign');
      return campaignJson(c);
    });
  });

  route(app, { method: 'PATCH', url: '/v1/brands/:brandId/campaigns/:id', summary: 'Update a draft campaign', scope: 'campaigns:write', body: patchBody }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const c = await lockCampaign(tx, brandId, id);
      if (c.status !== 'draft') throw conflict(`Only draft campaigns can be edited; this one is ${c.status.replace('_', ' ')}`);
      if (b.templateId !== undefined) await assertTemplateOwned(tx, brandId, b.templateId);
      if (b.topicId !== undefined) await resolveTopic(tx, brandId, b.topicId);
      if (b.audience) await assertAudienceOwned(tx, brandId, b.audience);
      const cols: Record<string, unknown> = {
        name: b.name, template_id: b.templateId, topic_id: b.topicId, subject: b.subject, preheader: b.preheader, from_name: b.fromName, from_email: b.fromEmail,
        audience: b.audience && JSON.stringify(b.audience), smart_sending_hours: b.smartSendingHours, holdout_percent: b.holdoutPercent,
      };
      const set = Object.entries(cols).filter(([, v]) => v !== undefined);
      const u = await one(tx,
        `UPDATE campaigns SET ${[...set.map(([k], i) => `${k} = $${i + 3}`), 'version = version + 1'].join(', ')} WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, ...set.map(([, v]) => v)]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'campaign.updated', target: `campaign:${id}`, detail: { fields: set.map(([k]) => k) } });
      return campaignJson(u);
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/campaigns/:id', summary: 'Delete a draft campaign', scope: 'campaigns:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    await db.brand(brandId, async (tx) => {
      const c = await lockCampaign(tx, brandId, id);
      // Anything past draft has an approval/send history that the report and audit trail rely on.
      if (c.status !== 'draft') throw conflict(`Only draft campaigns can be deleted; this one is ${c.status.replace('_', ' ')} (cancel it instead)`);
      await tx.query(`DELETE FROM campaigns WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'campaign.deleted', target: `campaign:${id}`, detail: { name: c.name } });
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/preflight', summary: 'Check a campaign before scheduling', scope: 'campaigns:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'campaigns:read');
    return db.brand(brandId, async (tx) => {
      const c = await one(tx, `SELECT * FROM campaigns WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!c) throw notFound('Campaign');
      return runPreflight(ctx, tx, c);
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/test-send', summary: 'Send a test to org members', scope: 'campaigns:write',
    body: z.object({ emails: z.array(z.string().trim().toLowerCase().email().max(254)).min(1).max(5) }),
    config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
  }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    const emails = [...new Set(req.parsed.body.emails)];
    // Test sends skip consent checks, so they may only reach people inside the organization
    // who can see this brand — never an arbitrary (possibly purchased) address.
    const members = await many(ctx.sys.pool,
      `SELECT lower(u.email) AS email FROM users u JOIN memberships m ON m.user_id = u.id
       WHERE m.org_id = $1 AND u.email = ANY($2::citext[]) AND (m.brand_ids IS NULL OR $3::uuid = ANY(m.brand_ids))`, [a.orgId, emails, brandId]);
    const allowed = new Set(members.map((m) => m.email as string));
    const rejected = emails.filter((e) => !allowed.has(e));
    if (rejected.length) throw forbidden(`Test sends can only go to members of this organization with access to this brand. Not allowed: ${rejected.join(', ')}`);
    return db.brand(brandId, async (tx) => {
      const c = await one(tx, `SELECT * FROM campaigns WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!c) throw notFound('Campaign');
      if (!c.template_id || !c.subject?.trim()) throw invalid('Choose a template and a subject before sending a test');
      for (const email of emails) {
        const { profile } = await upsertProfile(tx, brandId, { email });
        await enqueue(tx, 'message.test', {
          profileId: profile.id, templateId: c.template_id, subject: c.subject, preheader: c.preheader,
          fromName: c.from_name, fromEmail: c.from_email, campaignId: c.id,
        }, { brandId });
      }
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'campaign.test_sent', target: `campaign:${id}`, detail: { emails } });
      return { queued: emails.length };
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/schedule', summary: 'Schedule a campaign (pending approval without campaigns:send)', scope: 'campaigns:write',
    body: z.object({ sendAt: z.string().datetime({ offset: true }).optional() }),
  }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    const sendAt = req.parsed.body.sendAt ? new Date(req.parsed.body.sendAt) : null;
    if (sendAt && sendAt.getTime() <= Date.now()) throw invalid('sendAt must be in the future (omit it to send now)');
    if (sendAt && sendAt.getTime() > Date.now() + MAX_SCHEDULE_AHEAD_MS) throw invalid('sendAt must be within one year');
    // Agent/API keys without campaigns:send can prepare a send, but a human must approve it.
    const canSend = a.scopes.includes('campaigns:send');
    return db.brand(brandId, async (tx) => {
      const c = await lockCampaign(tx, brandId, id);
      if (c.status !== 'draft') throw conflict(`Only draft campaigns can be scheduled; this one is ${c.status.replace('_', ' ')}`);
      const p = await runPreflight(ctx, tx, c);
      if (p.blocking.length) throw blockingError(p);
      await pin(tx, c);
      const u = canSend
        ? await one(tx, `UPDATE campaigns SET status = 'scheduled', scheduled_at = COALESCE($3, now()), requested_by = $4 WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id, sendAt, a.actor])
        : await one(tx, `UPDATE campaigns SET status = 'pending_approval', scheduled_at = $3, requested_by = $4 WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id, sendAt, a.actor]);
      // Same job + dedupe key as the worker scheduler, so an immediate send can't be prepared twice.
      if (canSend && !sendAt) await enqueue(tx, 'campaign.prepare', { campaignId: id }, { brandId, lane: 'bulk', dedupeKey: id });
      await audit(tx, {
        orgId: a.orgId, brandId, actor: a.actor, action: canSend ? 'campaign.scheduled' : 'campaign.approval_requested', target: `campaign:${id}`,
        detail: { sendAt: sendAt?.toISOString() ?? 'now', estimatedSends: p.estimatedSends, warnings: p.warnings },
      });
      return campaignJson(u);
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/approve', summary: 'Approve a pending campaign (humans with campaigns:send only)', scope: 'campaigns:send' }, async (req) => {
    const { brandId, id } = P(req);
    const user = requireUser(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:send');
    return db.brand(brandId, async (tx) => {
      const c = await lockCampaign(tx, brandId, id);
      if (c.status !== 'pending_approval') throw conflict(`Only campaigns pending approval can be approved; this one is ${c.status.replace('_', ' ')}`);
      // Conditions may have changed since it was requested (domain, brand status, template edits).
      const p = await runPreflight(ctx, tx, c);
      if (p.blocking.length) throw blockingError(p);
      // The human approves what exists now; pinning stops later template or segment edits (e.g. by
      // the agent that requested the send) from changing what goes out.
      await pin(tx, c);
      const u = await one(tx,
        `UPDATE campaigns SET status = 'scheduled', approved_by = $3, approved_at = now(), scheduled_at = COALESCE(scheduled_at, now())
         WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id, user.userId]);
      if (new Date(u.scheduled_at).getTime() <= Date.now()) await enqueue(tx, 'campaign.prepare', { campaignId: id }, { brandId, lane: 'bulk', dedupeKey: id });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'campaign.approved', target: `campaign:${id}`, detail: { requestedBy: c.requested_by, sendAt: u.scheduled_at } });
      return campaignJson(u);
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/pause', summary: 'Pause a scheduled or sending campaign', scope: 'campaigns:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:write');
    return transition(a, id, 'pause', ['scheduled', 'sending'], (_c, tx) =>
      one(tx, `UPDATE campaigns SET status = 'paused' WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id]));
  });

  // Resuming releases real mail, so it needs the send permission, not just write.
  route(app, { method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/resume', summary: 'Resume a paused campaign', scope: 'campaigns:send' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:send');
    // A not-yet-prepared campaign goes back to the scheduler, which prepares it once scheduled_at has passed.
    return transition(a, id, 'resume', ['paused'], async (c, tx) => {
      if (!c.send_started_at) return one(tx, `UPDATE campaigns SET status = 'scheduled' WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id]);
      // Batches that finished (or were dropped) while paused have no job left; re-queue every batch
      // with pending recipients that isn't already queued, or finish the campaign if none remain.
      const pending = await many(tx, `SELECT DISTINCT batch FROM campaign_recipients WHERE campaign_id = $1 AND status = 'pending' ORDER BY batch`, [id]);
      if (!pending.length) return one(tx, `UPDATE campaigns SET status = 'sent', send_finished_at = COALESCE(send_finished_at, now()) WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id]);
      const queued = new Set((await many(tx,
        `SELECT (payload->>'batch')::int AS batch FROM jobs WHERE brand_id = $1 AND kind = 'campaign.batch' AND payload->>'campaignId' = $2 AND status IN ('queued','running')`,
        [brandId, id])).map((j) => j.batch as number));
      for (const { batch } of pending) {
        if (!queued.has(batch)) await enqueue(tx, 'campaign.batch', { campaignId: id, batch }, { brandId, lane: 'bulk', dedupeKey: `${id}:${batch}` });
      }
      return one(tx, `UPDATE campaigns SET status = 'sending' WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id]);
    });
  });

  // Cancelling is terminal and discards a human's approval/schedule, so like approve and resume it is
  // a send-level decision (agent keys draft and may pause, but cannot cancel). Pause stays at
  // campaigns:write because stopping mail is always a safe, reversible action.
  route(app, { method: 'POST', url: '/v1/brands/:brandId/campaigns/:id/cancel', summary: 'Cancel a campaign (requires campaigns:send)', scope: 'campaigns:send' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'campaigns:send');
    // The worker checks status between messages, so cancelling mid-send stops the remainder.
    return transition(a, id, 'cancel', ['draft', 'pending_approval', 'scheduled', 'paused', 'sending'], (_c, tx) =>
      one(tx, `UPDATE campaigns SET status = 'cancelled' WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id]));
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/campaigns/:id/report', summary: 'Campaign results with holdout lift', scope: 'campaigns:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'campaigns:read');
    return db.brand(brandId, async (tx) => {
      const c = await one(tx, `SELECT * FROM campaigns WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!c) throw notFound('Campaign');
      const brand = await one(tx, `SELECT currency, settings FROM brands WHERE id = $1`, [brandId]);
      // Test sends carry the campaign id for traceability but are not part of the results.
      const real = `m.brand_id = $1 AND m.campaign_id = $2 AND m.idempotency_key NOT LIKE 'test:%'`;
      const rec = await one(tx,
        `SELECT count(*) FILTER (WHERE NOT holdout)::int AS treated, count(*) FILTER (WHERE holdout)::int AS holdout
         FROM campaign_recipients WHERE brand_id = $1 AND campaign_id = $2`, [brandId, id]);
      const sent = await one(tx, `SELECT count(*)::int AS n FROM messages m WHERE ${real} AND m.sent_at IS NOT NULL`, [brandId, id]);
      const skipped = await many(tx, `SELECT skip_reason, count(*)::int AS n FROM messages m WHERE ${real} AND m.status = 'skipped' GROUP BY 1`, [brandId, id]);
      const ev = await one(tx,
        `SELECT count(DISTINCT e.message_id) FILTER (WHERE e.type = 'delivered')::int AS delivered,
                count(DISTINCT e.message_id) FILTER (WHERE e.type IN ('bounce','reject') AND e.detail->>'class' = 'hard')::int AS hard_bounces,
                count(DISTINCT e.message_id) FILTER (WHERE e.type IN ('bounce','reject') AND COALESCE(e.detail->>'class', '') <> 'hard')::int AS soft_bounces,
                count(DISTINCT e.message_id) FILTER (WHERE e.type = 'complaint')::int AS complaints,
                count(DISTINCT e.message_id) FILTER (WHERE e.type = 'unsubscribe')::int AS unsubscribes,
                count(DISTINCT e.message_id) FILTER (WHERE e.type = 'open' AND NOT e.machine)::int AS human_opens,
                count(DISTINCT e.message_id) FILTER (WHERE e.type = 'open' AND e.machine)::int AS machine_opens,
                count(*) FILTER (WHERE e.type = 'click' AND NOT e.machine)::int AS human_clicks,
                count(*) FILTER (WHERE e.type = 'click' AND e.machine)::int AS bot_clicks,
                count(DISTINCT m.profile_id) FILTER (WHERE e.type = 'click' AND NOT e.machine)::int AS unique_human_clickers
         FROM message_events e JOIN messages m ON m.id = e.message_id WHERE ${real}`, [brandId, id]);
      const links = await many(tx,
        `SELECT e.detail->>'url' AS url, count(*) FILTER (WHERE NOT e.machine)::int AS human_clicks, count(*) FILTER (WHERE e.machine)::int AS bot_clicks
         FROM message_events e JOIN messages m ON m.id = e.message_id
         WHERE ${real} AND e.type = 'click' AND e.detail->>'url' IS NOT NULL
         GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 100`, [brandId, id]);
      const attr = await one(tx, `SELECT COALESCE(sum(amount), 0)::float8 AS revenue, count(*)::int AS orders FROM attributions WHERE brand_id = $1 AND campaign_id = $2`, [brandId, id]);

      // Incrementality: did recipients buy more than the randomly held-out group over the same
      // window? Uses all orders (not attributed ones), which is the point of a holdout.
      let holdout: { n: number; converted: number } | null = null;
      let lift = null;
      if (rec!.holdout > 0 && c.send_started_at) {
        const windowHours = Number(brand?.settings?.attribution?.windowHours ?? DEFAULT_ATTRIBUTION.windowHours);
        const conv = await one(tx,
          `SELECT count(*) FILTER (WHERE r.holdout)::int AS holdout, count(*) FILTER (WHERE NOT r.holdout)::int AS treated
           FROM campaign_recipients r WHERE r.brand_id = $1 AND r.campaign_id = $2 AND EXISTS (
             SELECT 1 FROM orders o WHERE o.brand_id = $1 AND o.profile_id = r.profile_id
               AND o.placed_at >= $3 AND o.placed_at < $3::timestamptz + make_interval(hours => $4::int))`,
          [brandId, id, c.send_started_at, windowHours]);
        holdout = { n: rec!.holdout, converted: conv!.holdout };
        lift = holdoutLift({ n: rec!.treated, converted: conv!.treated }, holdout);
      } else if (rec!.holdout > 0) {
        holdout = { n: rec!.holdout, converted: 0 };
      }

      return {
        recipients: rec!.treated, sent: sent!.n,
        skipped: Object.fromEntries(skipped.map((s) => [s.skip_reason ?? 'unknown', s.n])),
        delivered: ev!.delivered, hardBounces: ev!.hard_bounces, softBounces: ev!.soft_bounces, complaints: ev!.complaints, unsubscribes: ev!.unsubscribes,
        humanOpens: ev!.human_opens, machineOpens: ev!.machine_opens, humanClicks: ev!.human_clicks, botClicks: ev!.bot_clicks,
        uniqueHumanClickers: ev!.unique_human_clickers,
        revenue: attr!.revenue, orders: attr!.orders, currency: brand?.currency ?? 'USD',
        holdout, lift, linkClicks: camel(links),
      };
    });
  });
}
