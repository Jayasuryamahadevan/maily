import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { validateSegment, isTimeRelative, notFound, invalid, RelayError } from '@relay/core';
import { one, many, enqueue, audit, previewSegment, assertNoSegmentCycle, getProfile, type Queryable } from '@relay/db';
import { renderTemplate, renderSubject, lintEmail } from '@relay/mail';
import { route, camel, page } from '../http.js';
import { requireBrand } from '../auth.js';
import type { AppCtx } from '../context.js';
import { profileJson } from './profiles.js';

/**
 * Live or paused flows whose definition (any version, so runs still finishing an older version
 * count) references the segment, directly or through segments that nest it. Ids are UUIDs, so a
 * text match is exact enough and deliberately conservative across trigger, filter and conditions.
 */
export async function flowsDependingOnSegment(tx: Queryable, brandId: string, segmentId: string): Promise<{ id: string; name: string }[]> {
  return many(tx,
    `WITH RECURSIVE up(id, depth) AS (
       SELECT $2::uuid, 0
       UNION
       SELECT s.id, up.depth + 1 FROM segments s JOIN up ON s.definition::text LIKE '%' || up.id::text || '%'
       WHERE s.brand_id = $1 AND s.id <> up.id AND up.depth < 10
     ), ids AS (SELECT DISTINCT id::text AS id FROM up)
     SELECT f.id, f.name FROM flows f
     WHERE f.brand_id = $1 AND f.status IN ('live', 'paused') AND EXISTS (
       SELECT 1 FROM ids WHERE f.definition::text LIKE '%' || ids.id || '%'
         OR EXISTS (SELECT 1 FROM flow_versions v WHERE v.brand_id = $1 AND v.flow_id = f.id AND v.definition::text LIKE '%' || ids.id || '%'))
     ORDER BY f.name`, [brandId, segmentId]) as Promise<{ id: string; name: string }[]>;
}

export default async function contentRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  // Every route in this module has a brand id; the remaining fields are only read by
  // routes which declare them. This avoids an unhelpful `string | undefined` from a
  // generic index signature while Fastify owns the actual route matching.
  const P = (req: any) => req.params as { brandId: string; id: string; profileId: string };

  // ---------- lists ----------
  route(app, { method: 'GET', url: '/v1/brands/:brandId/lists', summary: 'List lists', scope: 'lists:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:read');
    return db.brand(brandId, async (tx) => ({
      data: camel(await many(tx, `SELECT l.*, (SELECT count(*)::int FROM list_members m WHERE m.list_id = l.id) AS member_count FROM lists l WHERE brand_id = $1 ORDER BY name`, [brandId])),
    }));
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/lists', summary: 'Create a list', scope: 'lists:write',
    body: z.object({ name: z.string().min(1).max(120), doubleOptIn: z.boolean().default(true) }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:write');
    return db.brand(brandId, async (tx) => camel(await one(tx, `INSERT INTO lists (brand_id, name, double_opt_in) VALUES ($1,$2,$3) RETURNING *`, [brandId, req.parsed.body.name, req.parsed.body.doubleOptIn])));
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/lists/:id', summary: 'Get a list', scope: 'lists:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:read');
    return db.brand(brandId, async (tx) => {
      const l = await one(tx, `SELECT l.*, (SELECT count(*)::int FROM list_members m WHERE m.list_id = l.id) AS member_count FROM lists l WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!l) throw notFound('List');
      return camel(l);
    });
  });

  route(app, {
    method: 'PATCH', url: '/v1/brands/:brandId/lists/:id', summary: 'Update a list', scope: 'lists:write',
    body: z.object({ name: z.string().min(1).max(120).optional(), doubleOptIn: z.boolean().optional() }),
  }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:write');
    return db.brand(brandId, async (tx) => {
      const l = await one(tx, `UPDATE lists SET name = COALESCE($3, name), double_opt_in = COALESCE($4, double_opt_in) WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, req.parsed.body.name ?? null, req.parsed.body.doubleOptIn ?? null]);
      if (!l) throw notFound('List');
      return camel(l);
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/lists/:id', summary: 'Delete a list (profiles are kept)', scope: 'lists:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'lists:write');
    await db.brand(brandId, async (tx) => {
      const used = await one(tx, `SELECT name FROM campaigns WHERE brand_id = $1 AND status IN ('scheduled','sending','pending_approval') AND audience::text LIKE '%' || $2 || '%' LIMIT 1`, [brandId, id]);
      if (used) throw invalid(`List is used by campaign "${used.name}"`);
      const r = await tx.query(`DELETE FROM lists WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!r.rowCount) throw notFound('List');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'list.deleted', target: `list:${id}` });
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/lists/:id/members', summary: 'Add profiles to a list', scope: 'lists:write',
    body: z.object({ profileIds: z.array(z.string().uuid()).min(1).max(1000) }),
  }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:write');
    return db.brand(brandId, async (tx) => {
      const added = await many(tx,
        `INSERT INTO list_members (brand_id, list_id, profile_id, source) SELECT $1, $2, p.id, 'api' FROM profiles p
         WHERE p.brand_id = $1 AND p.id = ANY($3::uuid[]) ON CONFLICT DO NOTHING RETURNING profile_id`, [brandId, id, req.parsed.body.profileIds]);
      if (added.length) {
        await tx.query(`INSERT INTO dirty_profiles (brand_id, profile_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`, [brandId, added.map((r) => r.profile_id)]);
        await enqueue(tx, 'list.joined', { listId: id, profileIds: added.map((r) => r.profile_id) }, { brandId });
      }
      return { added: added.length };
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/lists/:id/members/:profileId', summary: 'Remove a profile from a list', scope: 'lists:write' }, async (req) => {
    const { brandId, id, profileId } = P(req);
    await requireBrand(ctx, req, brandId, 'lists:write');
    await db.brand(brandId, async (tx) => {
      await tx.query(`DELETE FROM list_members WHERE brand_id = $1 AND list_id = $2 AND profile_id = $3`, [brandId, id, profileId]);
      await tx.query(`INSERT INTO dirty_profiles (brand_id, profile_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [brandId, profileId]);
    });
  });

  // CSV contact imports use the staged, worker-parsed flow (POST /v1/brands/:brandId/profile-imports,
  // routes/profiles.ts). The former inline POST /imports parsed up to 20 MB on the request thread and
  // could bulk-subscribe; it was removed rather than kept as a second, weaker path.

  // ---------- segments ----------
  route(app, { method: 'GET', url: '/v1/brands/:brandId/segments', summary: 'List segments', scope: 'segments:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'segments:read');
    return db.brand(brandId, async (tx) => ({ data: camel(await many(tx, `SELECT * FROM segments WHERE brand_id = $1 ORDER BY name`, [brandId])) }));
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/segments', summary: 'Create a segment', scope: 'segments:write',
    body: z.object({ name: z.string().min(1).max(120), definition: z.any() }),
  }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'segments:write');
    const def = validateSegment(req.parsed.body.definition);
    return db.brand(brandId, async (tx) => {
      await assertNoSegmentCycle(tx, brandId, null, def);
      const s = await one(tx, `INSERT INTO segments (brand_id, name, definition, time_relative) VALUES ($1,$2,$3,$4) RETURNING *`,
        [brandId, req.parsed.body.name, JSON.stringify(def), isTimeRelative(def)]);
      await enqueue(tx, 'segment.evaluate', { segmentId: s.id }, { brandId, lane: 'bulk', dedupeKey: s.id });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'segment.created', target: `segment:${s.id}` });
      return camel(s);
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/segments/preview', summary: 'Count and sample a segment definition without saving', scope: 'segments:read',
    body: z.object({ definition: z.any() }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'segments:read');
    return db.brand(brandId, async (tx) => {
      const r = await previewSegment(tx, brandId, req.parsed.body.definition);
      // `tx` is one PostgreSQL client, so profile serialization remains
      // sequential instead of issuing concurrent client.query() calls.
      const sample = [];
      for (const p of r.sample) sample.push(await profileJson(tx, brandId, p));
      return { count: r.count, ms: r.ms, sample };
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/segments/:id', summary: 'Get a segment', scope: 'segments:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'segments:read');
    return db.brand(brandId, async (tx) => {
      const s = await one(tx, `SELECT * FROM segments WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!s) throw notFound('Segment');
      return camel(s);
    });
  });

  route(app, {
    method: 'PATCH', url: '/v1/brands/:brandId/segments/:id', summary: 'Update a segment', scope: 'segments:write',
    body: z.object({ name: z.string().min(1).max(120).optional(), definition: z.any().optional() }),
  }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'segments:write');
    const def = req.parsed.body.definition !== undefined ? validateSegment(req.parsed.body.definition) : null;
    return db.brand(brandId, async (tx) => {
      if (def) await assertNoSegmentCycle(tx, brandId, id, def);
      // Changing who a live flow reaches is equivalent to editing and re-activating it, so a
      // definition change to a segment a live/paused flow depends on (directly or via nested
      // segments) also needs flows:activate. Renames change nothing and stay segments:write.
      const flows = def ? await flowsDependingOnSegment(tx, brandId, id) : [];
      if (flows.length && !a.scopes.includes('flows:activate')) {
        throw new RelayError('forbidden', `This segment is used by live flows (${flows.map((f) => `"${f.name}"`).join(', ')}); changing its definition requires flows:activate`,
          403, { requires: 'flows:activate', flows });
      }
      const s = await one(tx,
        `UPDATE segments SET name = COALESCE($3, name), definition = COALESCE($4, definition), time_relative = COALESCE($5, time_relative),
           version = version + CASE WHEN $4::jsonb IS NULL THEN 0 ELSE 1 END, eval_status = CASE WHEN $4::jsonb IS NULL THEN eval_status ELSE 'pending' END
         WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, req.parsed.body.name ?? null, def ? JSON.stringify(def) : null, def ? isTimeRelative(def) : null]);
      if (!s) throw notFound('Segment');
      if (def) await enqueue(tx, 'segment.evaluate', { segmentId: id }, { brandId, lane: 'bulk', dedupeKey: id });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'segment.updated', target: `segment:${id}`,
        detail: { definitionChanged: !!def, version: s.version, ...(flows.length ? { liveFlows: flows } : {}) }, ip: req.ip });
      return camel(s);
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/segments/:id', summary: 'Delete a segment', scope: 'segments:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'segments:write');
    await db.brand(brandId, async (tx) => {
      const dep = await one(tx, `SELECT name FROM segments WHERE brand_id = $1 AND definition::text LIKE '%' || $2 || '%' AND id <> $2 LIMIT 1`, [brandId, id]);
      if (dep) throw invalid(`Segment is referenced by segment "${dep.name}"`);
      const flow = await one(tx, `SELECT name FROM flows WHERE brand_id = $1 AND status <> 'archived' AND definition::text LIKE '%' || $2 || '%' LIMIT 1`, [brandId, id]);
      if (flow) throw invalid(`Segment is used by flow "${flow.name}"`);
      const r = await tx.query(`DELETE FROM segments WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!r.rowCount) throw notFound('Segment');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'segment.deleted', target: `segment:${id}` });
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/segments/:id/members', summary: 'Segment members', scope: 'segments:read', query: page }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'segments:read');
    const after = req.parsed.query.cursor ? Buffer.from(req.parsed.query.cursor, 'base64url').toString() : '00000000-0000-0000-0000-000000000000';
    return db.brand(brandId, async (tx) => {
      const rows = await many(tx, `SELECT p.* FROM segment_members m JOIN profiles p ON p.id = m.profile_id WHERE m.segment_id = $1 AND p.id > $2 ORDER BY p.id LIMIT $3`,
        [id, after, req.parsed.query.limit + 1]);
      const more = rows.length > req.parsed.query.limit;
      const data = rows.slice(0, req.parsed.query.limit);
      return { data: camel(data), nextCursor: more ? Buffer.from(data[data.length - 1]!.id).toString('base64url') : null };
    });
  });

  // ---------- templates ----------
  const templateBody = z.object({ name: z.string().min(1).max(120), format: z.enum(['mjml', 'html']), source: z.string().min(1).max(500_000), textSource: z.string().max(100_000).nullable().optional() });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/templates', summary: 'List templates', scope: 'templates:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'templates:read');
    return db.brand(brandId, async (tx) => ({ data: camel(await many(tx, `SELECT id, brand_id, name, format, version, created_at, updated_at FROM templates WHERE brand_id = $1 ORDER BY updated_at DESC`, [brandId])) }));
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/templates', summary: 'Create a template', scope: 'templates:write', body: templateBody }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'templates:write');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const t = await one(tx, `INSERT INTO templates (brand_id, name, format, source, text_source) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [brandId, b.name, b.format, b.source, b.textSource ?? null]);
      await tx.query(`INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source, created_by) VALUES ($1,$2,1,$3,$4,$5,$6)`, [t.id, brandId, b.format, b.source, b.textSource ?? null, a.actor]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'template.created', target: `template:${t.id}` });
      return camel(t);
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/templates/:id', summary: 'Get a template', scope: 'templates:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'templates:read');
    return db.brand(brandId, async (tx) => {
      const t = await one(tx, `SELECT * FROM templates WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!t) throw notFound('Template');
      return camel(t);
    });
  });

  route(app, { method: 'PATCH', url: '/v1/brands/:brandId/templates/:id', summary: 'Update a template (creates a new version)', scope: 'templates:write', body: templateBody.partial() }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'templates:write');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const t = await one(tx,
        `UPDATE templates SET name = COALESCE($3, name), format = COALESCE($4, format), source = COALESCE($5, source),
           text_source = CASE WHEN $7 THEN $6 ELSE text_source END,
           version = version + CASE WHEN $5::text IS NULL AND $4::text IS NULL AND NOT $7 THEN 0 ELSE 1 END
         WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, b.name ?? null, b.format ?? null, b.source ?? null, b.textSource ?? null, b.textSource !== undefined]);
      if (!t) throw notFound('Template');
      await tx.query(`INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [id, brandId, t.version, t.format, t.source, t.text_source, a.actor]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'template.updated', target: `template:${id}`, detail: { version: t.version } });
      return camel(t);
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/templates/:id', summary: 'Delete a template', scope: 'templates:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'templates:write');
    await db.brand(brandId, async (tx) => {
      const c = await one(tx, `SELECT name FROM campaigns WHERE brand_id = $1 AND template_id = $2 AND status NOT IN ('sent','cancelled','failed') LIMIT 1`, [brandId, id]);
      if (c) throw invalid(`Template is used by campaign "${c.name}"`);
      const f = await one(tx, `SELECT name FROM flows WHERE brand_id = $1 AND status <> 'archived' AND definition::text LIKE '%' || $2 || '%' LIMIT 1`, [brandId, id]);
      if (f) throw invalid(`Template is used by flow "${f.name}"`);
      const r = await tx.query(`DELETE FROM templates WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!r.rowCount) throw notFound('Template');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'template.deleted', target: `template:${id}` });
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/templates/:id/versions', summary: 'Template version history', scope: 'templates:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'templates:read');
    return db.brand(brandId, async (tx) => ({ data: camel(await many(tx, `SELECT version, format, created_by, created_at FROM template_versions WHERE brand_id = $1 AND template_id = $2 ORDER BY version DESC`, [brandId, id])) }));
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/templates/render', summary: 'Render a template with sample or real profile data', scope: 'templates:read',
    body: z.object({ templateId: z.string().uuid().optional(), format: z.enum(['mjml', 'html']).optional(), source: z.string().max(500_000).optional(),
      textSource: z.string().optional(), profileId: z.string().uuid().optional(), subject: z.string().max(500).optional() }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'templates:read');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      let t = b.source ? { format: b.format ?? 'mjml', source: b.source, textSource: b.textSource ?? null } : null;
      if (!t && b.templateId) {
        const row = await one(tx, `SELECT format, source, text_source FROM templates WHERE brand_id = $1 AND id = $2`, [brandId, b.templateId]);
        if (!row) throw notFound('Template');
        t = { format: row.format, source: row.source, textSource: row.text_source };
      }
      if (!t) throw invalid('Provide templateId or source');
      const brand = await one(tx, `SELECT name, postal_address FROM brands WHERE id = $1`, [brandId]);
      const p = b.profileId ? await getProfile(tx, brandId, b.profileId) : null;
      const unsub = `${ctx.cfg.trackingUrl}/u/preview`;
      const context = {
        profile: p ? { ...p.properties, email: p.email, first_name: p.first_name, last_name: p.last_name, country: p.country }
                   : { email: 'jane@example.com', first_name: 'Jane', last_name: 'Doe' },
        brand: { name: brand.name, postal_address: brand.postal_address ?? '' },
        event: {}, unsubscribe_url: unsub, preferences_url: unsub, view_in_browser_url: '#',
      };
      const r = await renderTemplate(t, context);
      const warnings = [...r.warnings, ...lintEmail(r.html, { requireUnsubscribe: true, postalAddress: brand.postal_address, unsubscribeUrl: unsub })];
      return { html: r.html, text: r.text, subject: b.subject ? await renderSubject(b.subject, context) : null, warnings };
    });
  });
}
