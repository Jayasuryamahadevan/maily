/** Brand-side subscription-topic management. Public recipient choices live in public.ts. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, many, one } from '@relay/db';
import { invalid, notFound } from '@relay/core';
import { camel, route } from '../http.js';
import { requireBrand } from '../auth.js';
import type { AppCtx } from '../context.js';

const createBody = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional().transform((v) => v === '' ? null : v),
  defaultSubscribed: z.boolean().default(true),
});
const patchBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional().transform((v) => v === '' ? null : v),
  defaultSubscribed: z.boolean().optional(),
  status: z.enum(['active', 'archived']).optional(),
});

export default async function subscriptionTopicRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  const P = (req: any) => req.params as { brandId: string; id: string };

  route(app, { method: 'GET', url: '/v1/brands/:brandId/subscription-topics', summary: 'List subscription topics', scope: 'campaigns:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'campaigns:read');
    return db.brand(brandId, async (tx) => ({
      data: camel(await many(tx,
        `SELECT t.*, count(p.profile_id)::int AS explicit_preference_count,
                count(p.profile_id) FILTER (WHERE p.state = 'unsubscribed')::int AS opted_out_count
           FROM subscription_topics t
           LEFT JOIN profile_topic_preferences p ON p.brand_id = t.brand_id AND p.topic_id = t.id
          WHERE t.brand_id = $1 GROUP BY t.id ORDER BY t.is_default DESC, t.created_at, t.id`, [brandId])),
    }));
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/subscription-topics', summary: 'Create a subscription topic', scope: 'settings:write', body: createBody }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    return db.brand(brandId, async (tx) => {
      const b = req.parsed.body;
      const row = await one(tx,
        `INSERT INTO subscription_topics (brand_id, name, description, default_subscribed)
         VALUES ($1,$2,$3,$4) RETURNING *`, [brandId, b.name, b.description ?? null, b.defaultSubscribed]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'subscription_topic.created', target: `subscription_topic:${row!.id}`, detail: b, ip: req.ip });
      reply.status(201);
      return camel(row);
    });
  });

  route(app, { method: 'PATCH', url: '/v1/brands/:brandId/subscription-topics/:id', summary: 'Update or archive a subscription topic', scope: 'settings:write', body: patchBody }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'settings:write');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const topic = await one(tx, `SELECT * FROM subscription_topics WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [brandId, id]);
      if (!topic) throw notFound('Subscription topic');
      if (topic.is_default && (b.status === 'archived' || b.defaultSubscribed === false)) {
        throw invalid('The default marketing topic must remain active and subscribed by default');
      }
      if (b.status === 'archived') {
        const live = await one(tx, `SELECT 1 FROM campaigns WHERE brand_id = $1 AND topic_id = $2 AND status IN ('pending_approval','scheduled','sending') LIMIT 1`, [brandId, id]);
        if (live) throw invalid('This topic is used by a campaign in progress; pause or finish that campaign before archiving it');
        const flow = await one(tx,
          `SELECT 1 FROM flows
            WHERE brand_id = $1 AND status IN ('live','paused')
              AND jsonb_path_exists(definition, '$.nodes.* ? (@.type == "send_email" && @.topicId == $topic)', jsonb_build_object('topic', to_jsonb($2::text)))
            LIMIT 1`, [brandId, id]);
        if (flow) throw invalid('This topic is used by a live or paused flow; change that email step before archiving it');
        const runningVersion = await one(tx,
          `SELECT 1
             FROM flow_runs r
             JOIN flow_versions v ON v.flow_id = r.flow_id AND v.version = r.flow_version
            WHERE r.brand_id = $1 AND r.status IN ('active','waiting','waiting_event')
              AND jsonb_path_exists(v.definition, '$.nodes.* ? (@.type == "send_email" && @.topicId == $topic)', jsonb_build_object('topic', to_jsonb($2::text)))
            LIMIT 1`, [brandId, id]);
        if (runningVersion) throw invalid('This topic is used by an in-progress flow version; wait for its runs to finish before archiving it');
      }
      const row = await one(tx,
        `UPDATE subscription_topics SET name = COALESCE($3, name), description = CASE WHEN $4 THEN $5 ELSE description END,
           default_subscribed = COALESCE($6, default_subscribed), status = COALESCE($7, status)
         WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, b.name ?? null, b.description !== undefined, b.description ?? null, b.defaultSubscribed ?? null, b.status ?? null]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'subscription_topic.updated', target: `subscription_topic:${id}`, detail: b, ip: req.ip });
      return camel(row);
    });
  });
}
