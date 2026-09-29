import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  randomToken, sha256, SCOPES, AGENT_DEFAULT_SCOPES, DEFAULT_ATTRIBUTION, forecastMonth, monthKey, notFound, forbidden, invalid,
  type Scope,
} from '@relay/core';
import { one, many, audit } from '@relay/db';
import { route, camel } from '../http.js';
import { requireUser, requireOrg, requireBrand } from '../auth.js';
import { memberChangeDenial, type MemberAccess } from '../membership-policy.js';
import { hostOf } from '../browser-urls.js';
import type { AppCtx } from '../context.js';

const DEFAULT_SETTINGS = { quietHours: null, smartSendingHours: 16, attribution: DEFAULT_ATTRIBUTION, doubleOptInDefault: true };

export const brandJson = (b: any) => ({
  ...camel({ ...b, settings: undefined }),
  settings: { ...DEFAULT_SETTINGS, ...(b.settings ?? {}) },
});

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'brand';

const brandBody = z.object({
  name: z.string().min(1).max(120),
  timezone: z.string().max(64).optional(),
  currency: z.string().length(3).optional(),
  postalAddress: z.string().max(500).optional(),
  defaultFromName: z.string().max(120).optional(),
  defaultFromEmail: z.string().email().optional(),
  replyTo: z.string().email().optional(),
});

export default async function orgRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db, sys } = ctx;

  route(app, {
    method: 'POST', url: '/v1/orgs', summary: 'Create an organization (agency or brand company)',
    body: z.object({ name: z.string().min(1).max(120), kind: z.enum(['agency', 'brand']).default('brand') }),
  }, async (req) => {
    const u = requireUser(req);
    return sys.tx(async (tx) => {
      const o = await one(tx, `INSERT INTO organizations (name, kind) VALUES ($1,$2) RETURNING *`, [req.parsed.body.name, req.parsed.body.kind]);
      await tx.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')`, [o.id, u.userId]);
      await audit(tx, { orgId: o.id, actor: `user:${u.userId}`, action: 'org.created', ip: req.ip });
      return camel(o);
    });
  });

  route(app, { method: 'GET', url: '/v1/orgs/:orgId/members', summary: 'List members' }, async (req) => {
    const { orgId } = req.params as any;
    await requireOrg(ctx, req, orgId, 'viewer');
    const rows = await many(sys.pool,
      `SELECT u.id AS user_id, u.email, u.name, m.role, m.brand_ids, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY u.email`, [orgId]);
    return { data: camel(rows) };
  });

  /**
   * Membership changes run under the organization row lock, re-reading the actor's own membership
   * and the target's, so concurrent edits cannot jointly remove the last owner or race a demotion.
   * Refusals are audited too: probing for escalation is itself worth seeing.
   */
  async function changeMembership(req: any, orgId: string, target: { email?: string; userId?: string }, next: MemberAccess | null) {
    const o = await requireOrg(ctx, req, orgId, 'admin');
    const action = next ? 'member.upserted' : 'member.removed';
    const out = await sys.tx(async (tx) => {
      await tx.query(`SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE`, [orgId]);
      const me = await one(tx, `SELECT role, brand_ids FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, o.user.userId]);
      if (!me) return { denied: 'Requires admin role' } as const;
      let user = target.userId
        ? await one(tx, `SELECT id, email FROM users WHERE id = $1`, [target.userId])
        : await one(tx, `SELECT id, email FROM users WHERE email = $1`, [target.email!.toLowerCase()]);
      const ex = user ? await one(tx, `SELECT role, brand_ids FROM memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE`, [orgId, user.id]) : null;
      if (!next && !ex) throw notFound('Member');
      const existing: MemberAccess | null = ex ? { role: ex.role, brandIds: ex.brand_ids ?? null } : null;
      const denied = memberChangeDenial({
        actorId: o.user.userId, actor: { role: me.role, brandIds: me.brand_ids ?? null }, targetId: user?.id ?? null, existing, next,
      });
      if (denied) return { denied, targetUserId: user?.id ?? null } as const;
      if (existing?.role === 'owner' && next?.role !== 'owner') {
        const others = await one(tx, `SELECT count(*)::int AS n FROM memberships WHERE org_id = $1 AND role = 'owner' AND user_id <> $2`, [orgId, user!.id]);
        if (others.n === 0) throw invalid('An organization must keep at least one owner');
      }
      if (next) {
        user ??= await one(tx, `INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id, email`, [target.email!.toLowerCase()]);
        await tx.query(`INSERT INTO memberships (org_id, user_id, role, brand_ids) VALUES ($1,$2,$3,$4)
                        ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, brand_ids = EXCLUDED.brand_ids`,
          [orgId, user!.id, next.role, next.brandIds]);
      } else {
        await tx.query(`DELETE FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, user!.id]);
        await tx.query(`DELETE FROM sessions WHERE user_id = $1 AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1)`, [user!.id]);
      }
      await audit(tx, { orgId, actor: o.actor, action, target: `user:${user!.id}`, detail: { before: existing, after: next }, ip: req.ip });
      return { user: user! } as const;
    });
    if ('denied' in out) {
      await audit(sys.pool, { orgId, actor: o.actor, action: 'member.change_denied', target: out.targetUserId ? `user:${out.targetUserId}` : undefined,
        detail: { attempted: next ? 'upsert' : 'remove', requested: next, reason: out.denied }, ip: req.ip });
      throw forbidden(out.denied!);
    }
    return out.user;
  }

  route(app, {
    method: 'POST', url: '/v1/orgs/:orgId/members', summary: 'Add or update a member',
    body: z.object({ email: z.string().email(), role: z.enum(['owner', 'admin', 'marketer', 'analyst', 'viewer']), brandIds: z.array(z.string().uuid()).max(500).nullable().optional() }),
  }, async (req) => {
    const { orgId } = req.params as any;
    const b = req.parsed.body;
    const brandIds = b.brandIds ? [...new Set(b.brandIds)] : null;
    if (b.role === 'owner' && brandIds) throw invalid('Owners always have access to every brand; omit brandIds');
    if (brandIds) {
      const valid = await many(sys.pool, `SELECT id FROM brands WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, brandIds]);
      if (valid.length !== brandIds.length) throw invalid('brandIds must belong to this organization');
    }
    const u = await changeMembership(req, orgId, { email: b.email }, { role: b.role, brandIds });
    return { userId: u.id, email: u.email, role: b.role, brandIds };
  });

  route(app, { method: 'DELETE', url: '/v1/orgs/:orgId/members/:userId', summary: 'Remove a member' }, async (req) => {
    const { orgId, userId } = req.params as any;
    if (!/^[0-9a-f-]{36}$/i.test(userId)) throw notFound('Member');
    await changeMembership(req, orgId, { userId }, null);
  });

  route(app, { method: 'POST', url: '/v1/orgs/:orgId/brands', summary: 'Create a brand', body: brandBody }, async (req) => {
    const { orgId } = req.params as any;
    const o = await requireOrg(ctx, req, orgId, 'admin');
    // A new brand widens the organization for every unrestricted member: an org-wide action that a
    // brand-restricted admin may not take.
    if (o.restrictedTo) {
      await audit(sys.pool, { orgId, actor: o.actor, action: 'brand.create_denied', detail: { reason: 'brand_restricted_admin' }, ip: req.ip });
      throw forbidden('Only owners and admins with access to every brand can create brands');
    }
    const b = req.parsed.body;
    return sys.tx(async (tx) => {
      const base = slugify(b.name);
      const taken = await many(tx, `SELECT slug FROM brands WHERE org_id = $1 AND slug LIKE $2`, [orgId, `${base}%`]);
      const slug = taken.some((t) => t.slug === base) ? `${base}-${taken.length + 1}` : base;
      const row = await one(tx,
        `INSERT INTO brands (org_id, name, slug, timezone, currency, postal_address, default_from_name, default_from_email, reply_to, settings)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [orgId, b.name, slug, b.timezone ?? 'UTC', b.currency ?? 'USD', b.postalAddress ?? null, b.defaultFromName ?? b.name,
         b.defaultFromEmail ?? null, b.replyTo ?? null, JSON.stringify(DEFAULT_SETTINGS)]);
      await tx.query(`INSERT INTO lists (brand_id, name, double_opt_in) VALUES ($1, 'Newsletter', true)`, [row.id]);
      await audit(tx, { orgId, brandId: row.id, actor: o.actor, action: 'brand.created', ip: req.ip });
      return brandJson(row);
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId', summary: 'Get brand' }, async (req) => {
    const { brandId } = req.params as any;
    await requireBrand(ctx, req, brandId, 'settings:read');
    return db.brand(brandId, async (tx) => brandJson(await one(tx, `SELECT * FROM brands WHERE id = $1`, [brandId])));
  });

  route(app, {
    method: 'PATCH', url: '/v1/brands/:brandId', summary: 'Update brand settings',
    body: brandBody.partial().extend({
      settings: z.object({
        quietHours: z.tuple([z.number().int().min(0).max(23), z.number().int().min(0).max(23)]).nullable().optional(),
        smartSendingHours: z.number().int().min(0).max(168).optional(),
        /** Absolute per-brand daily hand-off ceiling. Platform policy may impose a lower cap. */
        dailySendLimit: z.number().int().min(1).max(10_000_000).optional(),
        attribution: z.object({ touch: z.enum(['click', 'click_or_human_open']), windowHours: z.number().int().min(1).max(720) }).optional(),
        doubleOptInDefault: z.boolean().optional(),
        /**
         * The brand's own storefront hosts (custom domains) beyond the connected Shopify shop,
         * website and verified sending domains. Browser events may only carry links to these.
         */
        storefrontHosts: z.array(z.string().max(253).transform((h, c) => {
          const host = hostOf(h);
          if (!host) { c.addIssue({ code: 'custom', message: 'must be a hostname such as shop.example.com' }); return z.NEVER; }
          return host;
        })).max(20).optional(),
      }).optional(),
    }),
  }, async (req) => {
    const { brandId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    const b = req.parsed.body;
    if (b.settings?.dailySendLimit && b.settings.dailySendLimit > ctx.cfg.maxBrandDailySendLimit) {
      throw invalid('dailySendLimit exceeds the platform-approved maximum');
    }
    return db.brand(brandId, async (tx) => {
      const row = await one(tx,
        `UPDATE brands SET name = COALESCE($2, name), timezone = COALESCE($3, timezone), currency = COALESCE($4, currency),
           postal_address = COALESCE($5, postal_address), default_from_name = COALESCE($6, default_from_name),
           default_from_email = COALESCE($7, default_from_email), reply_to = COALESCE($8, reply_to),
           settings = settings || $9::jsonb
         WHERE id = $1 RETURNING *`,
        [brandId, b.name ?? null, b.timezone ?? null, b.currency ?? null, b.postalAddress ?? null, b.defaultFromName ?? null,
         b.defaultFromEmail ?? null, b.replyTo ?? null, JSON.stringify(b.settings ?? {})]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'brand.updated', detail: b as any, ip: req.ip });
      return brandJson(row);
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/review/request', summary: 'Submit brand for sending review',
    body: z.object({ website: z.string().url(), businessDescription: z.string().min(10).max(2000), listSources: z.string().min(5).max(2000), expectedMonthlyVolume: z.number().int().min(0) }),
  }, async (req) => {
    const { brandId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    await db.brand(brandId, async (tx) => {
      await tx.query(`UPDATE brands SET review_status = CASE WHEN review_status = 'rejected' THEN 'pending' ELSE review_status END,
                      settings = settings || jsonb_build_object('review', $2::jsonb) WHERE id = $1`,
        [brandId, JSON.stringify({ ...req.parsed.body, submittedAt: new Date().toISOString() })]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'brand.review_requested', ip: req.ip });
    });
    return { ok: true, reviewStatus: 'pending' };
  });

  route(app, {
    method: 'POST', url: '/v1/admin/brands/:brandId/review', summary: 'Staff: approve or reject a brand',
    body: z.object({ status: z.enum(['approved', 'rejected']), notes: z.string().max(2000).default('') }),
  }, async (req) => {
    const u = requireUser(req);
    if (!u.isStaff) throw forbidden('Staff only');
    const { brandId } = req.params as any;
    const b = await one(sys.pool, `UPDATE brands SET review_status = $2, review_notes = $3 WHERE id = $1 RETURNING org_id`, [brandId, req.parsed.body.status, req.parsed.body.notes]);
    if (!b) throw notFound('Brand');
    await audit(sys.pool, { orgId: b.org_id, brandId, actor: `staff:${u.userId}`, action: `brand.review.${req.parsed.body.status}`, detail: { notes: req.parsed.body.notes }, ip: req.ip });
    return { ok: true };
  });

  // ---------- API keys ----------
  route(app, { method: 'GET', url: '/v1/brands/:brandId/api-keys', summary: 'List API keys' }, async (req) => {
    const { brandId } = req.params as any;
    await requireBrand(ctx, req, brandId, 'settings:read');
    return db.brand(brandId, async (tx) => ({
      data: camel(await many(tx, `SELECT id, name, prefix, scopes, is_agent, created_at, last_used_at, expires_at, revoked_at FROM api_keys WHERE brand_id = $1 ORDER BY created_at DESC`, [brandId])),
    }));
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/api-keys', summary: 'Create an API key (secret shown once)', config: { idempotency: 'no-store' },
    body: z.object({ name: z.string().min(1).max(100), scopes: z.array(z.enum(SCOPES)).optional(), isAgent: z.boolean().default(false), expiresInDays: z.number().int().min(1).max(730).optional() }),
  }, async (req) => {
    const { brandId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    const b = req.parsed.body;
    // An AI agent holding settings:write may mint only further agent keys (attributed and
    // restricted as agents), never a human-style key that would shed the agent label.
    if (a.principal.type === 'api_key' && a.principal.isAgent && !b.isAgent) {
      await audit(sys.pool, { orgId: a.orgId, brandId, actor: a.actor, action: 'api_key.create_denied', detail: { reason: 'agent_non_agent_key' }, ip: req.ip });
      throw forbidden('An agent key can only create agent keys (isAgent: true)');
    }
    const scopes: Scope[] = b.scopes ?? (b.isAgent ? AGENT_DEFAULT_SCOPES : []);
    if (scopes.length === 0) throw invalid('Choose at least one scope');
    // A key can never exceed its creator's own permissions.
    const over = scopes.filter((s) => !a.scopes.includes(s));
    if (over.length) throw forbidden(`You cannot grant scopes you don't have: ${over.join(', ')}`);
    const id = randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(8, '0').slice(0, 8);
    const secret = `rk_live_${id}_${randomToken(30)}`;
    return db.brand(brandId, async (tx) => {
      const row = await one(tx,
        `INSERT INTO api_keys (brand_id, name, prefix, secret_hash, scopes, is_agent, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8::int IS NULL THEN NULL ELSE now() + make_interval(days => $8::int) END)
         RETURNING id, name, prefix, scopes, is_agent, created_at, expires_at`,
        [brandId, b.name, `rk_live_${id}`, sha256(secret), scopes, b.isAgent, a.principal.type === 'user' ? a.principal.userId : null, b.expiresInDays ?? null]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'api_key.created', target: `apikey:${row.id}`, detail: { scopes, isAgent: b.isAgent }, ip: req.ip });
      return { key: camel(row), secret };
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/api-keys/:keyId', summary: 'Revoke an API key' }, async (req) => {
    const { brandId, keyId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    await db.brand(brandId, async (tx) => {
      const r = await tx.query(`UPDATE api_keys SET revoked_at = now() WHERE brand_id = $1 AND id = $2 AND revoked_at IS NULL`, [brandId, keyId]);
      if (!r.rowCount) throw notFound('API key');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'api_key.revoked', target: `apikey:${keyId}`, ip: req.ip });
    });
  });

  // ---------- Agency portfolio ----------
  route(app, { method: 'GET', url: '/v1/orgs/:orgId/portfolio', summary: 'Cross-brand health and performance' }, async (req) => {
    const { orgId } = req.params as any;
    const o = await requireOrg(ctx, req, orgId, 'viewer');
    const days = Math.min(90, Math.max(1, Number((req.query as any).days ?? 30)));
    if (o.brandIds.length === 0) return { data: [] };
    return db.brand(o.brandIds, async (tx) => {
      const rows = await many(tx,
        `SELECT b.id, b.name, b.slug, b.send_status, b.review_status, b.currency, b.postal_address,
           COALESCE(d.sent,0)::int AS sent, COALESCE(d.delivered,0)::int AS delivered, COALESCE(d.hard,0)::int AS hard,
           COALESCE(d.complaints,0)::int AS complaints, COALESCE(d.hc,0)::int AS human_clicks, COALESCE(d.bc,0)::int AS bot_clicks,
           COALESCE(a.revenue,0) AS revenue, COALESCE(u.n,0)::int AS billable,
           EXISTS (SELECT 1 FROM sending_domains sd WHERE sd.brand_id = b.id AND sd.status = 'verified') AS domain_ok,
           (SELECT count(*)::int FROM integrations i WHERE i.brand_id = b.id AND i.status <> 'active') AS broken_integrations
         FROM brands b
         LEFT JOIN (SELECT brand_id, sum(sent) sent, sum(delivered) delivered, sum(hard_bounces) hard, sum(complaints) complaints,
                           sum(human_clicks) hc, sum(bot_clicks) bc
                    FROM deliverability_daily WHERE provider = 'all' AND day >= current_date - $2::int GROUP BY brand_id) d ON d.brand_id = b.id
         LEFT JOIN (SELECT brand_id, sum(amount) revenue FROM attributions WHERE order_at >= now() - make_interval(days => $2::int) GROUP BY brand_id) a ON a.brand_id = b.id
         LEFT JOIN (SELECT brand_id, count(*) n FROM billing_usage WHERE period = $3 GROUP BY brand_id) u ON u.brand_id = b.id
         WHERE b.id = ANY($1::uuid[]) ORDER BY b.name`, [o.brandIds, days, monthKey(new Date())]);
      return {
        data: rows.map((r) => {
          const rate = (n: number) => (r.sent > 0 ? n / r.sent : null);
          const alerts: { level: 'info' | 'warn' | 'critical'; message: string }[] = [];
          if (r.send_status === 'paused') alerts.push({ level: 'critical', message: 'Sending paused by circuit breaker — review Deliverability' });
          if (r.send_status === 'throttled') alerts.push({ level: 'warn', message: 'Sending throttled: complaint or bounce rate elevated' });
          if (r.review_status !== 'approved') alerts.push({ level: 'info', message: `Onboarding review ${r.review_status}` });
          if (!r.domain_ok) alerts.push({ level: 'warn', message: 'No verified sending domain' });
          if (!r.postal_address) alerts.push({ level: 'warn', message: 'Postal address missing (required in marketing email)' });
          if (r.broken_integrations > 0) alerts.push({ level: 'warn', message: 'An integration is disconnected' });
          const complaintRate = rate(r.complaints);
          if (complaintRate !== null && complaintRate >= 0.0008 && r.send_status === 'active') alerts.push({ level: 'warn', message: `Complaint rate ${(complaintRate * 100).toFixed(2)}%` });
          const clicks = r.human_clicks + r.bot_clicks;
          return {
            brand: { id: r.id, name: r.name, slug: r.slug, sendStatus: r.send_status, reviewStatus: r.review_status },
            sent: r.sent, deliveredRate: rate(r.delivered), hardBounceRate: rate(r.hard), complaintRate,
            humanClickRate: rate(r.human_clicks), botClickShare: clicks ? r.bot_clicks / clicks : null,
            attributedRevenue: Number(r.revenue), currency: r.currency, billableProfilesThisMonth: r.billable, alerts,
          };
        }),
      };
    });
  });

  route(app, { method: 'GET', url: '/v1/orgs/:orgId/billing', summary: 'Billing usage across brands' }, async (req) => {
    const { orgId } = req.params as any;
    const o = await requireOrg(ctx, req, orgId, 'viewer');
    if (o.brandIds.length === 0) return { data: [] };
    const now = new Date();
    return db.brand(o.brandIds, async (tx) => {
      const rows = await many(tx, `SELECT b.id, b.name, (SELECT count(*)::int FROM billing_usage u WHERE u.brand_id = b.id AND u.period = $2) AS n
                                   FROM brands b WHERE b.id = ANY($1::uuid[]) ORDER BY b.name`, [o.brandIds, monthKey(now)]);
      return { period: monthKey(now), data: rows.map((r) => ({ brandId: r.id, name: r.name, messagedProfiles: r.n, forecast: forecastMonth(now, r.n) })) };
    });
  });
}
