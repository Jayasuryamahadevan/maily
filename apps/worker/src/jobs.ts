/** Job kind → handler. Handlers must be idempotent: the queue delivers at least once. */
import { enqueue, evaluateSegmentFull, one, redactEmails, type Job } from '@relay/db';
import { METRICS } from '@relay/core';
import type { Ctx } from './context.js';
import { processEvent, processSegmentEntered, processListJoined, advanceRun } from './flows.js';
import { prepareCampaign, sendCampaignBatch, retryDeferred } from './campaigns.js';
import { processShopifyWebhook, runBackfill, reconcile, processPrivacyRequest } from './shopify.js';
import { processSesFeedback } from './feedback.js';
import { attributeOrder } from './attribution.js';
import { evaluateBrand } from './breaker.js';
import { runExport } from './exports.js';
import { verifyDomain } from './domains.js';
import { sendPlatformEmail } from './platform-email.js';
import { sendMessage, sweepPendingAccounting } from './send.js';
import { processProfileImport } from './imports.js';
import { computeOpportunities } from './opportunities.js';

/** Per-run context. `signal` aborts when the job's lease is lost (see heartbeat in main.ts). */
export interface JobRun { signal: AbortSignal }

export type Handler = (ctx: Ctx, job: Job, run?: JobRun) => Promise<void | { retryInMs: number }>;

/** Tenant-bound jobs must carry the brand on the job row; worker queries constrain by it. */
function brandOf(j: Job): string {
  if (!j.brand_id) throw new Error(`Job ${j.kind} #${j.id} has no brand_id`);
  return j.brand_id;
}

export const handlers: Record<string, Handler> = {
  'event.process': async (ctx, j) => {
    const { eventId, profileId, metric } = j.payload;
    await processEvent(ctx, j.brand_id!, eventId, profileId, metric);
    if (metric === METRICS.placedOrder) {
      const ev = await one(ctx.db.pool, `SELECT properties FROM events WHERE brand_id = $1 AND id = $2`, [j.brand_id, eventId]);
      // Shopify mappers store camelCase `orderId`; `order_id` is kept for events ingested via the API.
      const orderId = ev?.properties?.orderId ?? ev?.properties?.order_id;
      if (orderId) await attributeOrder(ctx, j.brand_id!, String(orderId));
    }
  },
  'flow.advance': (ctx, j) => advanceRun(ctx, j.payload.runId),
  'segment.entered': (ctx, j) => processSegmentEntered(ctx, j.brand_id!, j.payload.segmentId, j.payload.profileIds),
  'list.joined': (ctx, j) => processListJoined(ctx, j.brand_id!, j.payload.listId, j.payload.profileIds),
  'opportunities.compute': (ctx, j) => computeOpportunities(ctx, brandOf(j)),
  'segment.evaluate': async (ctx, j) => {
    const brandId = brandOf(j);
    await ctx.db.tx(async (tx) => {
      const seg = await one(tx, `SELECT id, brand_id, name, definition, time_relative FROM segments WHERE brand_id = $1 AND id = $2 FOR UPDATE SKIP LOCKED`,
        [brandId, j.payload.segmentId]);
      if (!seg) return;
      await tx.query(`UPDATE segments SET eval_status = 'evaluating' WHERE brand_id = $1 AND id = $2`, [brandId, seg.id]);
      const r = await evaluateSegmentFull(tx, seg);
      ctx.log.info({ segmentId: seg.id, ...r }, 'segment evaluated');
    }).catch(async (e) => {
      await ctx.db.query(`UPDATE segments SET eval_status = 'error', eval_error = $3 WHERE brand_id = $1 AND id = $2`,
        [brandId, j.payload.segmentId, redactEmails((e as Error).message).slice(0, 1000)]);
      throw e;
    });
  },
  'campaign.prepare': (ctx, j) => prepareCampaign(ctx, brandOf(j), j.payload.campaignId),
  'campaign.batch': (ctx, j, run) => sendCampaignBatch(ctx, brandOf(j), j.payload.campaignId, j.payload.batch, run?.signal),
  'campaign.retry_deferred': async (ctx, j, run) => { await retryDeferred(ctx, brandOf(j), j.payload.campaignId, 500, run?.signal); },
  'message.accounting': async (ctx, j) => { await sweepPendingAccounting(ctx, brandOf(j)); },
  'message.test': async (ctx, j) => {
    const p = j.payload;
    await sendMessage(ctx, {
      brandId: j.brand_id!, profileId: p.profileId, kind: 'marketing', templateId: p.templateId, subject: `[TEST] ${p.subject}`,
      preheader: p.preheader, fromName: p.fromName, fromEmail: p.fromEmail, smartSendingHours: 0, holdout: false,
      idempotencyKey: `test:${j.id}:${p.profileId}`, source: { campaignId: p.campaignId ?? null }, test: true,
    });
  },
  'shopify.webhook': async (ctx, j) => { await processShopifyWebhook(ctx, j.payload.webhookId); },
  'shopify.backfill': async (ctx, j) => {
    const again = await runBackfill(ctx, j.payload.integrationId);
    if (again !== null) {
      await enqueue(ctx.db.pool, 'shopify.backfill', j.payload, { brandId: j.brand_id, lane: 'bulk', runAt: new Date(Date.now() + again) });
    }
  },
  'shopify.reconcile': async (ctx, j) => { await reconcile(ctx, j.payload.integrationId); },
  'ses.feedback': (ctx, j) => processSesFeedback(ctx, j.payload.webhookId),
  'attribution.order': (ctx, j) => attributeOrder(ctx, j.brand_id!, j.payload.orderExternalId),
  'breaker.evaluate': (ctx, j) => evaluateBrand(ctx, j.payload.brandId),
  'export.run': (ctx, j) => runExport(ctx, brandOf(j), j.payload.exportId),
  'privacy.request': (ctx, j) => processPrivacyRequest(ctx, j.payload.requestId),
  'domain.verify': async (ctx, j) => { await verifyDomain(ctx, brandOf(j), j.payload.domainId); },
  'platform.email': (ctx, j) => sendPlatformEmail(ctx, j.payload),
  'profile_import.process': (ctx, j) => processProfileImport(ctx, j.payload.importId),
};
