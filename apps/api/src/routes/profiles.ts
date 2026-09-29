import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { notFound, forbidden, RelayError } from '@relay/core';
import {
  one, many, upsertProfile, getProfile, listProfiles, ingestEvent, unsubscribeProfile, revertMerge, audit, enqueue, FRESH_CONSENT_METHODS,
  type Queryable, type ProfileRow, type UpsertResult,
} from '@relay/db';
import { route, camel, page } from '../http.js';
import { requireBrand, type BrandAccess } from '../auth.js';
import type { AppCtx } from '../context.js';

export async function profileJson(q: Queryable, brandId: string, p: ProfileRow) {
  // Most callers pass a transaction client. node-postgres must not receive
  // concurrent queries on one client (it currently queues them, but warns that
  // this is deprecated), so preserve the transaction's single-query order.
  const sup = await one(q, `SELECT reason, created_at FROM suppressions WHERE brand_id = $1 AND email = $2`, [brandId, p.email]);
  const lists = await many(q, `SELECT l.id, l.name FROM list_members m JOIN lists l ON l.id = m.list_id WHERE m.profile_id = $1`, [p.id]);
  const segs = await many(q, `SELECT s.id, s.name FROM segment_members m JOIN segments s ON s.id = m.segment_id WHERE m.profile_id = $1`, [p.id]);
  return { ...camel(p), suppression: sup ? camel(sup) : null, lists, segments: segs };
}

const profileBody = z.object({
  email: z.string().email().max(254).nullable().optional(),
  externalId: z.string().max(255).nullable().optional(),
  phone: z.string().max(32).nullable().optional(),
  firstName: z.string().max(120).nullable().optional(),
  lastName: z.string().max(120).nullable().optional(),
  timezone: z.string().max(64).nullable().optional(),
  country: z.string().max(2).nullable().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  consent: z.object({
    state: z.enum(['subscribed', 'unsubscribed']), source: z.string().min(1).max(200), ip: z.string().max(64).optional(),
    /**
     * Documented fresh consent. Required (with deliverability:write) to re-subscribe an address
     * that unsubscribed: how the person opted in again, when, and a reference to the record.
     */
    evidence: z.object({
      method: z.enum(FRESH_CONSENT_METHODS), capturedAt: z.coerce.date(), reference: z.string().trim().min(3).max(500),
    }).optional(),
  }).optional(),
});

type ProfileBody = z.infer<typeof profileBody>;

/** Maps the route's consent body to the DB input; evidence is honoured only for callers allowed to lift suppressions. */
function consentInput(a: BrandAccess, c: ProfileBody['consent'], ip: string) {
  if (!c) return undefined;
  const { evidence, ...rest } = c;
  if (evidence && !a.scopes.includes('deliverability:write')) {
    throw forbidden('Recording fresh consent to lift an unsubscribe requires deliverability:write');
  }
  return { ...rest, ip: rest.ip ?? ip, ...(evidence ? { freshConsent: { method: evidence.method, at: evidence.capturedAt, reference: evidence.reference } } : {}) };
}

async function auditConsent(tx: Queryable, a: BrandAccess, r: UpsertResult, c: ProfileBody['consent'], ip: string) {
  if (r.clearedSuppression) {
    await audit(tx, { orgId: a.orgId, brandId: a.brandId, actor: a.actor, action: 'suppression.removed', target: `email:${r.profile.email}`,
      detail: { reason: 'unsubscribe', via: 'fresh_consent', evidence: r.clearedSuppression.freshConsent, profileId: r.profile.id }, ip });
  }
  if (r.consentChanged) {
    await audit(tx, { orgId: a.orgId, brandId: a.brandId, actor: a.actor, action: `profile.consent.${c!.state}`, target: `profile:${r.profile.id}`,
      detail: { source: c!.source, ...(c!.evidence ? { evidence: c!.evidence } : {}) }, ip });
  }
}

const eventBody = z.object({
  profile: z.object({ id: z.string().uuid().optional(), email: z.string().email().optional(), externalId: z.string().max(255).optional() })
    .refine((p) => p.id || p.email || p.externalId, 'profile needs id, email or externalId'),
  metric: z.string().min(1).max(128),
  properties: z.record(z.string(), z.unknown()).optional(),
  value: z.number().finite().optional(),
  occurredAt: z.coerce.date().optional(),
  idempotencyKey: z.string().max(255).optional(),
});

const importCreateBody = z.object({
  listId: z.string().uuid().optional(),
  // Imported contacts remain non-marketable unless an authorized operator explicitly attests to
  // their consent basis. The attestation and source are retained in both the import and audit log.
  consent: z.discriminatedUnion('state', [
    z.object({ state: z.literal('never_subscribed') }),
    z.object({ state: z.literal('subscribed'), source: z.string().min(10).max(500), attested: z.literal(true) }),
  ]).default({ state: 'never_subscribed' }),
});

const importUploadBody = z.string().min(1).max(20 * 1024 * 1024);

const importJson = (row: any) => {
  const { source_csv: _source, ...safe } = row;
  return camel(safe);
};

/** Ingest with one retry for the benign concurrent-duplicate race. */
async function ingestWithRetry(ctx: AppCtx, brandId: string, e: z.infer<typeof eventBody>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ctx.db.brand(brandId, (tx) => ingestEvent(tx, brandId, { ...e, source: 'api' }));
    } catch (err: any) {
      if (err.code === 'DUPLICATE_EVENT_RACE' && attempt === 0) continue;
      throw err;
    }
  }
}

export default async function profileRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/profiles', summary: 'Search profiles', scope: 'profiles:read',
    query: page.extend({ q: z.string().max(200).optional() }),
  }, async (req) => {
    const { brandId } = req.params as any;
    await requireBrand(ctx, req, brandId, 'profiles:read');
    return db.brand(brandId, async (tx) => {
      const r = await listProfiles(tx, brandId, { q: req.parsed.query.q, limit: req.parsed.query.limit, cursor: req.parsed.query.cursor });
      return { data: camel(r.data), nextCursor: r.nextCursor };
    });
  });

  // ---------- CSV profile imports ----------
  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/profile-imports', summary: 'Create a staged CSV profile import', scope: 'profiles:write',
    body: importCreateBody, config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const { brandId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    const body = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      if (body.listId) {
        const list = await one(tx, `SELECT id, double_opt_in FROM lists WHERE brand_id = $1 AND id = $2`, [brandId, body.listId]);
        if (!list) throw notFound('List');
        if (list.double_opt_in && body.consent.state === 'subscribed') {
          throw new RelayError('invalid_request', 'A direct CSV subscription cannot be added to a double-opt-in list', 422);
        }
      }
      const row = await one(tx,
        `INSERT INTO profile_imports (brand_id, list_id, options, created_by) VALUES ($1,$2,$3,$4) RETURNING *`,
        [brandId, body.listId ?? null, JSON.stringify({ consent: body.consent }), a.actor]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'profile_import.created', target: `profile_import:${row!.id}`,
        detail: { listId: body.listId ?? null, consent: body.consent } , ip: req.ip });
      reply.status(201);
      return { ...importJson(row), uploadPath: `/v1/brands/${brandId}/profile-imports/${row!.id}/file` };
    });
  });

  route(app, {
    method: 'PUT', url: '/v1/brands/:brandId/profile-imports/:id/file', summary: 'Upload CSV data for a staged profile import', scope: 'profiles:write',
    body: importUploadBody, config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
  }, async (req) => {
    const { brandId, id } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!/^(text\/csv|application\/csv|application\/vnd\.ms-excel)(?:;|$)/.test(type)) throw new RelayError('invalid_request', 'Upload Content-Type must be text/csv', 415);
    const source = req.parsed.body.replace(/^\uFEFF/, '');
    if (source.includes('\0') || source.includes('\uFFFD')) throw new RelayError('invalid_request', 'CSV must be valid UTF-8 without NUL bytes', 422);
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > 20 * 1024 * 1024) throw new RelayError('invalid_request', 'CSV exceeds the 20 MiB import limit', 413);
    return db.brand(brandId, async (tx) => {
      const imp = await one(tx, `SELECT * FROM profile_imports WHERE brand_id = $1 AND id = $2 FOR UPDATE`, [brandId, id]);
      if (!imp) throw notFound('Profile import');
      if (imp.status !== 'draft') throw new RelayError('conflict', `Import is already ${imp.status}`, 409);
      if (new Date(imp.expires_at) <= new Date()) throw new RelayError('invalid_request', 'Import upload has expired; create a new import', 410);
      const row = await one(tx,
        `UPDATE profile_imports SET source_csv = $3, source_bytes = $4, status = 'queued', error = NULL WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, source, bytes]);
      await enqueue(tx, 'profile_import.process', { importId: id }, { brandId, lane: 'bulk', dedupeKey: id, maxAttempts: 3 });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'profile_import.uploaded', target: `profile_import:${id}`, detail: { bytes }, ip: req.ip });
      return importJson(row);
    });
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/profile-imports/:id', summary: 'Get CSV profile import status', scope: 'profiles:read',
  }, async (req) => {
    const { brandId, id } = req.params as any;
    await requireBrand(ctx, req, brandId, 'profiles:read');
    return db.brand(brandId, async (tx) => {
      const imp = await one(tx, `SELECT * FROM profile_imports WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      if (!imp) throw notFound('Profile import');
      return importJson(imp);
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/profiles', summary: 'Create or update a profile', scope: 'profiles:write', body: profileBody }, async (req) => {
    const { brandId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    return db.brand(brandId, async (tx) => {
      const b = req.parsed.body;
      const r = await upsertProfile(tx, brandId, { ...b, consent: consentInput(a, b.consent, req.ip) });
      await auditConsent(tx, a, r, b.consent, req.ip);
      return { ...(await profileJson(tx, brandId, r.profile)), created: r.created, mergedProfileId: r.mergedProfileId ?? null };
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/profiles/:id', summary: 'Get a profile', scope: 'profiles:read' }, async (req) => {
    const { brandId, id } = req.params as any;
    await requireBrand(ctx, req, brandId, 'profiles:read');
    return db.brand(brandId, async (tx) => {
      const p = await getProfile(tx, brandId, id);
      if (!p) throw notFound('Profile');
      return profileJson(tx, brandId, p);
    });
  });

  route(app, { method: 'PATCH', url: '/v1/brands/:brandId/profiles/:id', summary: 'Update a profile', scope: 'profiles:write', body: profileBody }, async (req) => {
    const { brandId, id } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    return db.brand(brandId, async (tx) => {
      const p = await getProfile(tx, brandId, id);
      if (!p) throw notFound('Profile');
      const b = req.parsed.body;
      const r = await upsertProfile(tx, brandId, { ...b, email: b.email ?? p.email, externalId: b.externalId ?? p.external_id,
        consent: consentInput(a, b.consent, req.ip) });
      await auditConsent(tx, a, r, b.consent, req.ip);
      return profileJson(tx, brandId, r.profile);
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/profiles/:id', summary: 'Erase a profile (GDPR)', scope: 'data:erase' }, async (req) => {
    const { brandId, id } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'data:erase');
    const p = await db.brand(brandId, (tx) => getProfile(tx, brandId, id));
    if (!p) throw notFound('Profile');
    // Erasure runs in the worker (it needs the owner-level append-only override), tracked as a privacy
    // request. Request, job and audit commit together: no request without its job, or vice versa.
    const pr = await ctx.sys.tx(async (tx) => {
      const row = await one(tx, `INSERT INTO privacy_requests (brand_id, kind, subject, source) VALUES ($1,'erase',$2,'api') RETURNING id, due_at`,
        [brandId, JSON.stringify({ customer: { email: p.email, id: p.external_id?.replace(/^shopify:/, '') ?? null }, profileId: p.id })]);
      await enqueue(tx, 'privacy.request', { requestId: row.id }, { brandId });
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'profile.erasure_requested', target: `profile:${id}`, detail: { privacyRequestId: row.id }, ip: req.ip });
      return row;
    });
    return { privacyRequestId: pr.id, status: 'pending' };
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/profiles/:id/timeline', summary: 'Events and messages for a profile', scope: 'profiles:read',
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().optional() }),
  }, async (req) => {
    const { brandId, id } = req.params as any;
    await requireBrand(ctx, req, brandId, 'profiles:read');
    const before = req.parsed.query.cursor ? new Date(Buffer.from(req.parsed.query.cursor, 'base64url').toString()) : new Date(Date.now() + 60_000);
    return db.brand(brandId, async (tx) => {
      const rows = await many(tx,
        `SELECT * FROM (
           SELECT 'event' AS kind, id::text, metric AS title, occurred_at AS at, properties AS detail, is_machine AS machine, source FROM events
           WHERE brand_id = $1 AND profile_id = $2 AND occurred_at < $3
           UNION ALL
           SELECT 'message', id::text, COALESCE(subject, '(no subject)'), created_at, jsonb_build_object('status', status, 'skipReason', skip_reason, 'campaignId', campaign_id, 'flowId', flow_id), false, 'relay'
           FROM messages WHERE brand_id = $1 AND profile_id = $2 AND created_at < $3
         ) t ORDER BY at DESC LIMIT $4`, [brandId, id, before, req.parsed.query.limit + 1]);
      const more = rows.length > req.parsed.query.limit;
      const data = rows.slice(0, req.parsed.query.limit);
      const last = data[data.length - 1];
      return { data: camel(data), nextCursor: more && last ? Buffer.from(new Date(last.at).toISOString()).toString('base64url') : null };
    });
  });

  // The flagship "why" view: every recent decision with all checks, every flow run with its trace.
  route(app, { method: 'GET', url: '/v1/brands/:brandId/profiles/:id/explain', summary: 'Why a profile did or did not receive messages', scope: 'profiles:read' }, async (req) => {
    const { brandId, id } = req.params as any;
    await requireBrand(ctx, req, brandId, 'profiles:read');
    return db.brand(brandId, async (tx) => {
      const p = await getProfile(tx, brandId, id);
      if (!p) throw notFound('Profile');
      const msgs = await many(tx,
        `SELECT m.*, c.name AS campaign_name, f.name AS flow_name FROM messages m
         LEFT JOIN campaigns c ON c.id = m.campaign_id LEFT JOIN flows f ON f.id = m.flow_id
         WHERE m.brand_id = $1 AND m.profile_id = $2 ORDER BY m.created_at DESC LIMIT 50`, [brandId, p.id]);
      const runs = await many(tx,
        `SELECT r.*, f.name AS flow_name FROM flow_runs r JOIN flows f ON f.id = r.flow_id
         WHERE r.brand_id = $1 AND r.profile_id = $2 ORDER BY r.started_at DESC LIMIT 20`, [brandId, p.id]);
      const steps = runs.length
        ? await many(tx, `SELECT run_id, node, action, detail, at FROM flow_run_steps WHERE run_id = ANY($1::uuid[]) ORDER BY id`, [runs.map((r) => r.id)])
        : [];
      const rejections = await many(tx,
        `SELECT j.*, f.name AS flow_name FROM flow_entry_rejections j JOIN flows f ON f.id = j.flow_id
         WHERE j.brand_id = $1 AND j.profile_id = $2 ORDER BY j.at DESC LIMIT 50`, [brandId, p.id]);
      return {
        profile: await profileJson(tx, brandId, p),
        decisions: msgs.map((m) => ({
          messageId: m.id, source: m.campaign_id ? 'campaign' : m.flow_id ? 'flow' : 'test',
          campaignId: m.campaign_id, campaignName: m.campaign_name, flowId: m.flow_id, flowName: m.flow_name, nodeId: m.flow_node,
          subject: m.subject, outcome: m.decision?.outcome ?? (m.status === 'queued' ? 'pending' : m.status),
          reason: m.skip_reason ?? m.decision?.reason ?? m.error ?? null, deferredUntil: m.deferred_until,
          checks: m.decision?.checks ?? [], status: m.status, decidedAt: m.created_at, sentAt: m.sent_at,
        })),
        flowRuns: runs.map((r) => ({
          id: r.id, flowId: r.flow_id, flowName: r.flow_name, flowVersion: r.flow_version, status: r.status, holdout: r.holdout,
          currentNode: r.node, nextRunAt: r.next_run_at, exitReason: r.exit_reason, startedAt: r.started_at, finishedAt: r.finished_at,
          steps: steps.filter((s) => s.run_id === r.id).map((s) => ({ at: s.at, node: s.node, kind: s.action, note: describeStep(s.action, s.detail), detail: s.detail })),
        })),
        entryRejections: rejections.map((j) => ({ flowId: j.flow_id, flowName: j.flow_name, reason: j.reason, at: j.at, triggerEventId: j.trigger_event_id })),
      };
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/profiles/:id/unsubscribe', summary: 'Unsubscribe a profile', scope: 'profiles:write' }, async (req) => {
    const { brandId, id } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    await db.brand(brandId, async (tx) => {
      if (!(await unsubscribeProfile(tx, brandId, id, `manual:${a.actor}`))) throw notFound('Profile');
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'profile.unsubscribed', target: `profile:${id}`, ip: req.ip });
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/profile-merges/:mergeId/revert', summary: 'Undo a profile merge', scope: 'profiles:write' }, async (req) => {
    const { brandId, mergeId } = req.params as any;
    const a = await requireBrand(ctx, req, brandId, 'profiles:write');
    await db.brand(brandId, async (tx) => {
      await revertMerge(tx, brandId, mergeId);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'profile.merge_reverted', target: `merge:${mergeId}`, ip: req.ip });
    });
  });

  // ---------- events ----------
  route(app, { method: 'POST', url: '/v1/brands/:brandId/events', summary: 'Track an event', scope: 'events:write', body: eventBody }, async (req) => {
    const { brandId } = req.params as any;
    await requireBrand(ctx, req, brandId, 'events:write');
    return ingestWithRetry(ctx, brandId, req.parsed.body);
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/events/batch', summary: 'Track up to 1000 events', scope: 'events:write',
    body: z.object({ events: z.array(eventBody).min(1).max(1000) }),
  }, async (req) => {
    const { brandId } = req.params as any;
    await requireBrand(ctx, req, brandId, 'events:write');
    const results = [];
    for (const e of req.parsed.body.events) {
      try { results.push({ ok: true, ...(await ingestWithRetry(ctx, brandId, e)) }); }
      catch (err: any) { results.push({ ok: false, error: err instanceof RelayError ? err.message : 'failed' }); }
    }
    return { results };
  });
}

function describeStep(action: string, d: any): string {
  switch (action) {
    case 'entered': return d?.holdout ? 'Entered flow (holdout group: no emails will be sent)' : 'Entered flow';
    case 'waiting': return `Waiting until ${d?.until}`;
    case 'waiting_for_event': return `Waiting for "${d?.metric}" until ${d?.timeoutAt}`;
    case 'transition': return String(d?.note ?? 'Moved on');
    case 'email_sent': return 'Email sent';
    case 'email_skipped': return `Email skipped: ${d?.reason}`;
    case 'email_deferred': return `Email deferred: ${d?.reason}`;
    case 'email_failed': return `Email failed: ${d?.reason}`;
    case 'email_duplicate': return 'Already sent earlier (idempotent retry)';
    case 'profile_updated': return `Profile updated: ${Object.keys(d?.set ?? {}).join(', ')}`;
    case 'exited': return `Exited: ${d?.reason}`;
    case 'completed': case 'exit_node': return 'Completed';
    default: return action;
  }
}
