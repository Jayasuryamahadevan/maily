import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { validateSegment, isTimeRelative, notFound, invalid, emailHash } from '@relay/core';
import { one, many, enqueue, audit, upsertProfile, previewSegment, assertNoSegmentCycle, getProfile } from '@relay/db';
import { renderTemplate, renderSubject, lintEmail } from '@relay/mail';
import { route, camel, page } from '../http.js';
import { requireBrand } from '../auth.js';
import type { AppCtx } from '../context.js';
import { profileJson } from './profiles.js';

// ---------- list-import screening ----------

const ROLE_LOCALS = new Set(['admin', 'administrator', 'info', 'sales', 'support', 'contact', 'hello', 'office', 'noreply', 'no-reply', 'postmaster',
  'abuse', 'webmaster', 'hostmaster', 'billing', 'marketing', 'team', 'help', 'mail', 'root', 'security', 'privacy', 'jobs', 'careers', 'hr']);
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'yopmail.com',
  'trashmail.com', 'sharklasers.com', 'getnada.com', 'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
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

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/imports', summary: 'Import a CSV of contacts with consent attestation and list screening', scope: 'profiles:write',
    body: z.object({
      listId: z.string().uuid().optional(),
      csv: z.string().min(1).max(20_000_000),
      consent: z.object({ state: z.enum(['subscribed', 'never_subscribed']), attestation: z.string().min(10).max(1000), source: z.string().min(1).max(200) }),
    }),
  }, async (req) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    const b = req.parsed.body;
    const rows = parseCsv(b.csv);
    if (rows.length < 2) throw invalid('CSV needs a header row and at least one contact');
    if (rows.length > 50_001) throw invalid('At most 50,000 rows per import; split the file');
    const header = rows[0]!.map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
    const ei = header.indexOf('email');
    if (ei < 0) throw invalid('CSV needs an "email" column');
    const known: Record<string, string> = { first_name: 'firstName', last_name: 'lastName', phone: 'phone', country: 'country', timezone: 'timezone', external_id: 'externalId' };

    const report = { rows: rows.length - 1, imported: 0, duplicates: 0, invalid: 0, role: 0, disposable: 0, suppressed: 0, globallyInvalid: 0, consentDowngraded: false, warnings: [] as string[] };
    const seen = new Set<string>();
    const candidates: { email: string; fields: string[] }[] = [];
    for (const r of rows.slice(1)) {
      const email = (r[ei] ?? '').trim().toLowerCase();
      if (!EMAIL.test(email)) { report.invalid++; continue; }
      if (seen.has(email)) { report.duplicates++; continue; }
      seen.add(email);
      const [local, domain] = email.split('@') as [string, string];
      if (ROLE_LOCALS.has(local)) { report.role++; continue; }
      if (DISPOSABLE.has(domain)) { report.disposable++; continue; }
      candidates.push({ email, fields: r });
    }
    // Purchased/scraped lists look like this: many role accounts and invalid addresses.
    const n = report.rows || 1;
    if ((report.role + report.invalid) / n > 0.1 && b.consent.state === 'subscribed') {
      report.consentDowngraded = true;
      report.warnings.push('More than 10% of rows are role accounts or invalid — this looks like a purchased or scraped list. Contacts were imported as "never subscribed" and will not receive marketing email. Collect consent (e.g. a re-permission campaign sent by you from your own systems, or a signup form) instead.');
    }
    const consentState = report.consentDowngraded ? 'never_subscribed' : b.consent.state;

    await db.brand(brandId, async (tx) => {
      for (const c of candidates) {
        const sup = await one(tx, `SELECT 1 FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, c.email]);
        if (sup) { report.suppressed++; continue; }
        const g = await one(tx, `SELECT 1 FROM global_invalid_addresses WHERE email_hash = $1`, [emailHash(c.email)]);
        if (g) { report.globallyInvalid++; continue; }
        const props: Record<string, unknown> = {};
        const input: Record<string, unknown> = { email: c.email };
        header.forEach((h, i) => {
          if (i === ei || !h) return;
          const v = c.fields[i]?.trim();
          if (!v) return;
          if (known[h]) input[known[h]] = v; else props[h] = v;
        });
        const r = await upsertProfile(tx, brandId, {
          ...input, properties: props,
          consent: consentState === 'subscribed' ? { state: 'subscribed', source: `import:${b.consent.source}` } : undefined,
        } as any);
        if (b.listId) await tx.query(`INSERT INTO list_members (brand_id, list_id, profile_id, source) VALUES ($1,$2,$3,'import') ON CONFLICT DO NOTHING`, [brandId, b.listId, r.profile.id]);
        report.imported++;
      }
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'import.completed', detail: { ...report, attestation: b.consent.attestation, source: b.consent.source }, ip: req.ip });
    });
    return report;
  });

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
      const s = await one(tx,
        `UPDATE segments SET name = COALESCE($3, name), definition = COALESCE($4, definition), time_relative = COALESCE($5, time_relative),
           version = version + CASE WHEN $4::jsonb IS NULL THEN 0 ELSE 1 END, eval_status = CASE WHEN $4::jsonb IS NULL THEN eval_status ELSE 'pending' END
         WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, req.parsed.body.name ?? null, def ? JSON.stringify(def) : null, def ? isTimeRelative(def) : null]);
      if (!s) throw notFound('Segment');
      if (def) await enqueue(tx, 'segment.evaluate', { segmentId: id }, { brandId, lane: 'bulk', dedupeKey: id });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'segment.updated', target: `segment:${id}` });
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
