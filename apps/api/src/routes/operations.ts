/**
 * Brand operating brief: a read-only synthesis of the durable facts a marketer needs before
 * scaling email. It deliberately does not replace campaign preflight or expose an action that an
 * API key/agent can use to change sending, flows, consent, or commerce data.
 */
import type { FastifyInstance } from 'fastify';
import { assessMarketingOperatingHealth, assessShopifyIntegrationHealth, notFound } from '@relay/core';
import { many, one } from '@relay/db';
import { route } from '../http.js';
import { requireBrand } from '../auth.js';
import type { AppCtx } from '../context.js';

const number = (v: unknown) => Number(v ?? 0);

export default async function operationsRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  const P = (req: any) => req.params as { brandId: string };

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/operations/brief',
    summary: 'Evidence-backed readiness across audience, content, campaigns, flows, deliverability, commerce and measurement',
    scope: 'reports:read',
  }, async (req) => {
    const { brandId } = P(req);
    // This composite intentionally needs every source-specific read scope. It does not turn a
    // broad dashboard route into a way around integrations, flow or deliverability permissions.
    await requireBrand(ctx, req, brandId, 'reports:read');
    await requireBrand(ctx, req, brandId, 'campaigns:read');
    await requireBrand(ctx, req, brandId, 'flows:read');
    await requireBrand(ctx, req, brandId, 'deliverability:read');
    await requireBrand(ctx, req, brandId, 'settings:read');

    return db.brand(brandId, async (tx) => {
      const facts = await one(tx,
        `SELECT b.review_status, b.send_status, b.send_status_reason, b.postal_address,
          (SELECT count(*)::int FROM profiles p
            WHERE p.brand_id = b.id AND p.merged_into IS NULL AND p.email IS NOT NULL AND p.email_consent = 'subscribed') AS subscribed_profiles,
          (SELECT count(*)::int FROM templates t WHERE t.brand_id = b.id) AS template_count,
          (SELECT count(*)::int FROM sending_domains d WHERE d.brand_id = b.id AND d.status = 'verified') AS verified_domain_count,
          (SELECT count(*)::int FROM campaigns c WHERE c.brand_id = b.id AND c.status = 'draft') AS campaign_drafts,
          (SELECT count(*)::int FROM campaigns c WHERE c.brand_id = b.id AND c.status = 'pending_approval') AS campaign_pending_approval,
          (SELECT count(*)::int FROM campaigns c WHERE c.brand_id = b.id AND c.status = 'scheduled') AS campaign_scheduled,
          (SELECT count(*)::int FROM flows f WHERE f.brand_id = b.id AND f.status = 'live') AS live_flows,
          (SELECT count(*)::int FROM flow_runs fr WHERE fr.brand_id = b.id AND fr.status = 'failed' AND fr.started_at >= now() - interval '7 days') AS failed_flow_runs_7d,
          (SELECT COALESCE(sum(dd.sent), 0)::int FROM deliverability_daily dd
            WHERE dd.brand_id = b.id AND dd.provider = 'all' AND dd.day >= current_date - 6) AS sent_7d,
          (SELECT count(*)::int FROM messages m
            WHERE m.brand_id = b.id AND m.kind = 'marketing' AND m.sent_at >= now() - interval '30 days') AS sent_30d,
          (SELECT count(*)::int FROM messages m JOIN message_events me ON me.message_id = m.id AND me.brand_id = b.id
            WHERE m.brand_id = b.id AND m.kind = 'marketing' AND me.type = 'click' AND me.machine = false AND me.at >= now() - interval '30 days') AS human_clicks_30d,
          (SELECT count(*)::int FROM attributions a WHERE a.brand_id = b.id AND a.order_at >= now() - interval '30 days') AS attributed_orders_30d,
          (SELECT count(*)::int FROM orders o WHERE o.brand_id = b.id AND o.status <> 'cancelled' AND o.placed_at >= now() - interval '30 days') AS store_orders_30d
         FROM brands b WHERE b.id = $1`, [brandId]);
      // A concurrent deletion after authorization is possible; it must remain an ordinary 404,
      // never turn this read-only dashboard request into an opaque 500.
      if (!facts) throw notFound('Brand');

      const integrations = await many(tx,
        `SELECT provider, status, status_detail, backfill_status, last_reconciled_at
         FROM integrations WHERE brand_id = $1 ORDER BY (status = 'active') DESC`, [brandId]);
      const shopify = integrations.find((x) => x.provider === 'shopify');
      const shopifyHealth = shopify ? assessShopifyIntegrationHealth({
        status: shopify.status,
        statusDetail: shopify.status_detail,
        backfillStatus: shopify.backfill_status,
        lastReconciledAt: shopify.last_reconciled_at,
      }).state : null;

      const brief = assessMarketingOperatingHealth({
        reviewStatus: facts.review_status,
        sendStatus: facts.send_status,
        sendStatusReason: facts.send_status_reason,
        postalAddressConfigured: !!facts.postal_address?.trim(),
        subscribedProfiles: number(facts.subscribed_profiles),
        templateCount: number(facts.template_count),
        verifiedDomainCount: number(facts.verified_domain_count),
        campaigns: {
          drafts: number(facts.campaign_drafts),
          pendingApproval: number(facts.campaign_pending_approval),
          scheduled: number(facts.campaign_scheduled),
        },
        automations: { liveFlows: number(facts.live_flows), failedRunsLast7Days: number(facts.failed_flow_runs_7d) },
        commerce: { configured: !!shopify, health: shopifyHealth },
        measurement: {
          sentLast30Days: number(facts.sent_30d),
          humanClicksLast30Days: number(facts.human_clicks_30d),
          attributedOrdersLast30Days: number(facts.attributed_orders_30d),
          // Partial, stale or disconnected commerce data must not be presented as order truth.
          storeOrdersLast30Days: shopifyHealth === 'healthy' ? number(facts.store_orders_30d) : null,
        },
      });
      return { generatedAt: new Date().toISOString(), ...brief };
    });
  });
}
