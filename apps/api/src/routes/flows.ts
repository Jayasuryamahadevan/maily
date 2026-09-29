import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  validateFlow, holdoutLift, successors, notFound, invalid, forbidden, RelayError,
  type FlowDefinition, type SegmentNode,
} from '@relay/core';
import { one, many, audit, simulateFlow, type Queryable } from '@relay/db';
import { route, camel, page, cursorPage, decodeCursor } from '../http.js';
import { requireBrand } from '../auth.js';
import type { AppCtx } from '../context.js';
import { FLOW_LIBRARY } from '../flow-library.js';

// ---------- definition checks ----------

const MAX_DEFINITION_BYTES = 256_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROP_KEY = /^[A-Za-z0-9_$][A-Za-z0-9_ .$-]{0,127}$/;

/** validateFlow plus the bounds it leaves to the API (sizes of free text and profile writes). */
export function parseDefinition(raw: unknown): FlowDefinition {
  if (JSON.stringify(raw ?? null).length > MAX_DEFINITION_BYTES) throw invalid(`Flow definition exceeds ${MAX_DEFINITION_BYTES / 1000}KB`);
  let def: FlowDefinition;
  try {
    def = validateFlow(raw);
  } catch (e) {
    // The core validator assumes object-shaped nodes; anything that trips it is malformed input.
    if (e instanceof RelayError) throw e;
    throw invalid('Malformed flow definition');
  }
  for (const [id, n] of Object.entries(def.nodes)) {
    if (n.type === 'send_email') {
      if (typeof n.templateId !== 'string' || n.templateId.length > 100) throw invalid(`Email "${id}" has a bad templateId`);
      if (n.topicId !== undefined && !UUID.test(n.topicId)) throw invalid(`Email "${id}" has a bad topicId`);
      if (typeof n.subject !== 'string' || n.subject.length > 500 || (n.preheader?.length ?? 0) > 500) throw invalid(`Email "${id}" subject/preheader must be at most 500 characters`);
      if (n.smartSendingHours !== undefined && !(Number.isFinite(n.smartSendingHours) && n.smartSendingHours >= 0 && n.smartSendingHours <= 720)) {
        throw invalid(`Email "${id}" smartSendingHours must be 0–720`);
      }
    }
    if (n.type === 'update_profile') {
      const keys = Object.keys(n.set);
      if (keys.length > 50) throw invalid(`Update "${id}" sets more than 50 properties`);
      for (const k of keys) {
        if (!PROP_KEY.test(k)) throw invalid(`Update "${id}" has a bad property key "${k.slice(0, 40)}"`);
        const v = n.set[k];
        if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) throw invalid(`Update "${id}" property "${k}" must be a string, number, boolean or null`);
        if (typeof v === 'string' && v.length > 1000) throw invalid(`Update "${id}" property "${k}" is longer than 1000 characters`);
      }
    }
  }
  return def;
}

interface Refs { templates: Set<string>; segments: Set<string>; lists: Set<string>; topics: Set<string> }

function refsOf(def: FlowDefinition): Refs {
  const r: Refs = { templates: new Set(), segments: new Set(), lists: new Set(), topics: new Set() };
  const walk = (n: SegmentNode) => {
    if ('all' in n) n.all.forEach(walk);
    else if ('any' in n) n.any.forEach(walk);
    else if ('not' in n) walk(n.not);
    else if (n.type === 'segment') r.segments.add(n.id);
    else if (n.type === 'list') r.lists.add(n.id);
  };
  if (def.trigger.type === 'segment_entered' && def.trigger.segmentId) r.segments.add(def.trigger.segmentId);
  if (def.trigger.type === 'list_joined' && def.trigger.listId) r.lists.add(def.trigger.listId);
  if (def.profileFilter) walk(def.profileFilter);
  for (const n of Object.values(def.nodes)) {
    if (n.type === 'send_email') {
      r.templates.add(n.templateId);
      if (n.topicId) r.topics.add(n.topicId);
    }
    if (n.type === 'condition') walk(n.condition);
  }
  return r;
}

async function missing(tx: Queryable, table: 'templates' | 'segments' | 'lists' | 'subscription_topics', brandId: string, ids: Set<string>): Promise<string[]> {
  const valid = [...ids].filter((id) => UUID.test(id));
  const found = valid.length
    ? new Set((await many(tx, `SELECT id FROM ${table} WHERE brand_id = $1 AND id = ANY($2::uuid[])${table === 'subscription_topics' ? " AND status = 'active'" : ''}`, [brandId, valid])).map((r) => r.id as string))
    : new Set<string>();
  return [...ids].filter((id) => !found.has(id.toLowerCase()));
}

/**
 * Every referenced template/segment/list/topic must belong to this brand: RLS would hide another
 * brand's rows at send time anyway, but failing here gives the author a clear message.
 * Drafts may leave the trigger's segment/list unpicked; going live requires it.
 */
async function checkRefs(tx: Queryable, brandId: string, def: FlowDefinition, o: { live: boolean; skipTemplates?: Set<string> }) {
  const t = def.trigger;
  if (o.live && t.type === 'segment_entered' && !t.segmentId) throw invalid('Choose the segment that triggers this flow before activating it');
  if (o.live && t.type === 'list_joined' && !t.listId) throw invalid('Choose the list that triggers this flow before activating it');
  const r = refsOf(def);
  for (const id of o.skipTemplates ?? []) r.templates.delete(id);
  const problems: string[] = [];
  const mt = await missing(tx, 'templates', brandId, r.templates);
  if (mt.length) problems.push(`templates not found in this brand: ${mt.slice(0, 10).join(', ')}`);
  const ms = await missing(tx, 'segments', brandId, r.segments);
  if (ms.length) problems.push(`segments not found in this brand: ${ms.slice(0, 10).join(', ')}`);
  const ml = await missing(tx, 'lists', brandId, r.lists);
  if (ml.length) problems.push(`lists not found in this brand: ${ml.slice(0, 10).join(', ')}`);
  const mp = await missing(tx, 'subscription_topics', brandId, r.topics);
  if (mp.length) problems.push(`subscription topics not found or archived in this brand: ${mp.slice(0, 10).join(', ')}`);
  if (problems.length) throw invalid(`Flow references ${problems.join('; ')}`, { templates: mt, segments: ms, lists: ml, topics: mp });
}

/** The worker finds flows to enter by these columns (see apps/worker/src/flows.ts). */
function triggerColumns(def: FlowDefinition): [string, string | null] {
  const t = def.trigger;
  switch (t.type) {
    case 'event': return ['event', t.metric];
    case 'segment_entered': return ['segment_entered', t.segmentId || null];
    case 'list_joined': return ['list_joined', t.listId || null];
    case 'api': return ['api', null];
  }
}

/** Non-blocking advice for the editor: steps nothing points to never run. */
function warningsFor(def: FlowDefinition): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const stack = [def.entry];
  while (stack.length) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    stack.push(...successors(def.nodes[id]!));
  }
  const orphans = Object.keys(def.nodes).filter((id) => !seen.has(id));
  if (orphans.length) out.push(`Unreachable steps (never run): ${orphans.slice(0, 10).join(', ')}`);
  if (def.entry === null) out.push('The flow has no steps; entrants exit immediately');
  if (def.trigger.type === 'segment_entered' && !def.trigger.segmentId) out.push('Choose a trigger segment before activating');
  if (def.trigger.type === 'list_joined' && !def.trigger.listId) out.push('Choose a trigger list before activating');
  return out;
}

const definitionField = z.unknown().refine((v) => v !== undefined, 'Required');
const FLOW_COLS = `f.id, f.brand_id, f.name, f.status, f.definition, f.trigger_type, f.trigger_key, f.version, f.created_by, f.created_at, f.updated_at`;

async function flowById(tx: Queryable, brandId: string, id: string, lock = false) {
  if (!UUID.test(id)) throw notFound('Flow');
  const f = await one(tx, `SELECT ${FLOW_COLS} FROM flows f WHERE f.brand_id = $1 AND f.id = $2${lock ? ' FOR UPDATE' : ''}`, [brandId, id]);
  if (!f) throw notFound('Flow');
  return f;
}

async function runCounts(tx: Queryable, brandId: string, flowId: string) {
  const rows = await many(tx, `SELECT status, count(*)::int AS n FROM flow_runs WHERE brand_id = $1 AND flow_id = $2 GROUP BY status`, [brandId, flowId]);
  const c: Record<string, number> = { active: 0, waiting: 0, completed: 0, exited: 0, failed: 0, total: 0 };
  for (const r of rows) {
    const k = r.status === 'waiting_event' ? 'waiting' : r.status;
    c[k] = (c[k] ?? 0) + r.n;
    c.total! += r.n;
  }
  return c;
}

// ---------- pinned template content ----------

type Pins = Record<string, number>;

/**
 * Resolves each send node's current template version for pinning on a flow version, snapshotting
 * the current content into template_versions if no row exists yet (older templates). The worker
 * sends exactly these versions, so later template edits don't change live flow mail.
 */
async function resolvePins(tx: Queryable, brandId: string, def: FlowDefinition): Promise<Pins> {
  const nodes = Object.entries(def.nodes).flatMap(([id, n]) => (n.type === 'send_email' && UUID.test(n.templateId) ? [[id, n.templateId.toLowerCase()] as const] : []));
  if (!nodes.length) return {};
  const ids = [...new Set(nodes.map(([, t]) => t))];
  await tx.query(
    `INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source, created_by)
     SELECT id, brand_id, version, format, source, text_source, 'flow_pin' FROM templates WHERE brand_id = $1 AND id = ANY($2::uuid[])
     ON CONFLICT DO NOTHING`, [brandId, ids]);
  const latest = new Map((await many(tx, `SELECT id, version FROM templates WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [brandId, ids])).map((r) => [r.id as string, r.version as number]));
  const pins: Pins = {};
  for (const [id, t] of nodes) if (latest.has(t)) pins[id] = latest.get(t)!;
  return pins;
}

/** Which template versions a flow version sends and whether newer content exists ("stale"). */
async function templateContent(tx: Queryable, brandId: string, def: FlowDefinition, version: number, pins: Pins | null) {
  const nodes = Object.entries(def.nodes).flatMap(([id, n]) => (n.type === 'send_email' ? [{ nodeId: id, templateId: n.templateId }] : []));
  const ids = [...new Set(nodes.map((n) => n.templateId.toLowerCase()).filter((t) => UUID.test(t)))];
  const latest = ids.length
    ? new Map((await many(tx, `SELECT id, version FROM templates WHERE brand_id = $1 AND id = ANY($2::uuid[])`, [brandId, ids])).map((r) => [r.id as string, r.version as number]))
    : new Map<string, number>();
  const out = nodes.map((n) => {
    const latestVersion = latest.get(n.templateId.toLowerCase()) ?? null;
    const pinnedVersion = pins ? pins[n.nodeId] ?? null : null;
    return { ...n, pinnedVersion, latestVersion, stale: pins !== null && pinnedVersion !== null && latestVersion !== null && latestVersion > pinnedVersion };
  });
  // Drafts are unpinned: they track the latest content until activation pins it.
  return { flowVersion: version, pinned: pins !== null, stale: out.some((n) => n.stale), nodes: out };
}

// ---------- run traces ----------

/** Maps worker trace rows (flow_run_steps) onto the UI's step shape. */
function traceStep(s: any, def: FlowDefinition | null, msgs: Map<string, any>) {
  const d = s.detail ?? {};
  const base = { at: s.at, nodeId: s.node as string | null, nodeType: (s.node && def?.nodes[s.node]?.type) || undefined };
  switch (s.action) {
    case 'entered': return { ...base, kind: 'enter', note: d.holdout ? 'Entered flow (holdout group: no emails will be sent)' : `Entered flow (v${d.flowVersion ?? '?'})` };
    case 'waiting': return { ...base, kind: 'wait', until: d.until ?? null };
    case 'waiting_for_event': return { ...base, kind: 'wait_event', until: d.timeoutAt ?? null, note: `Waiting for "${d.metric}"` };
    case 'transition': return { ...base, kind: 'goto', next: d.to ?? null, note: d.note ?? null };
    case 'profile_updated': return { ...base, kind: 'update', note: `Set ${Object.keys(d.set ?? {}).join(', ')}` };
    case 'completed': return { ...base, kind: 'exit', note: 'Reached the end of the flow' };
    case 'exit_node': return { ...base, kind: 'exit', note: 'Exit step' };
    case 'exited': return { ...base, kind: 'exit', note: `Exited: ${d.reason ?? 'unknown'}` };
    case 'event_received': return { ...base, kind: s.action, note: `"${d.metric ?? 'event'}" happened` };
    case 'event_queued': return { ...base, kind: s.action, note: 'Run was busy; the event is applied as soon as it is free' };
    case 'event_applied': return { ...base, kind: s.action, note: 'Event applied to this wait step' };
    case 'event_signal_dropped': return { ...base, kind: s.action, note: 'Event arrived after the run had left this step' };
    case 'step_held': return { ...base, kind: s.action, note: `Step not run: ${d.reason ?? 'flow not live'}` };
    default: {
      if (typeof s.action === 'string' && s.action.startsWith('email_')) {
        const outcome = s.action.slice(6);
        const m = d.messageId ? msgs.get(d.messageId) : null;
        const fallback = outcome === 'sent' ? 'send' : outcome === 'skipped' ? 'skip' : outcome === 'deferred' ? 'defer' : null;
        const decision = m?.decision?.outcome
          ? { outcome: m.decision.outcome, reason: m.decision.reason ?? m.skip_reason ?? null, checks: m.decision.checks ?? [] }
          : fallback ? { outcome: fallback, reason: d.reason ?? null } : null;
        const note = outcome === 'failed' ? `Send failed: ${m?.error ?? d.reason ?? 'unknown error'}`
          : outcome === 'duplicate' ? 'Already decided on an earlier attempt (idempotent retry)' : m?.subject ? `Subject: ${m.subject}` : null;
        return { ...base, kind: 'send', messageId: d.messageId ?? null, decision, note };
      }
      return { ...base, kind: s.action, note: null };
    }
  }
}

/** Emails are profile data: callers without profiles:read (viewers, staff support access) get ids only. */
function runJson(r: any, showEmail: boolean) {
  return {
    id: r.id, flowId: r.flow_id, flowName: r.flow_name ?? undefined, flowVersion: r.flow_version, profileId: r.profile_id,
    profileEmail: showEmail ? r.profile_email ?? null : null,
    status: r.status, holdout: r.holdout, currentNode: r.node, nextRunAt: r.next_run_at, exitReason: r.exit_reason,
    enteredAt: r.started_at, endedAt: r.finished_at, steps: r.steps_count,
  };
}

// ---------- import ----------

const exportTemplate = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(120),
  format: z.enum(['mjml', 'html']),
  source: z.string().min(1).max(500_000),
  textSource: z.string().max(100_000).nullable().optional(),
});
const importBody = z.object({
  relayFlow: z.literal(1),
  name: z.string().trim().min(1).max(120),
  definition: definitionField,
  templates: z.array(exportTemplate).max(50).default([]),
});

/** Rewrites send_email template ids; returns a new definition. */
function remapTemplates(def: FlowDefinition, map: Map<string, string>): FlowDefinition {
  const nodes: FlowDefinition['nodes'] = {};
  for (const [id, n] of Object.entries(def.nodes)) nodes[id] = n.type === 'send_email' && map.has(n.templateId) ? { ...n, templateId: map.get(n.templateId)! } : n;
  return { ...def, nodes };
}

export default async function flowsRoutes(app: FastifyInstance, ctx: AppCtx) {
  const { db } = ctx;
  const P = (req: any) => req.params as { brandId: string; id: string; runId: string };

  async function createFlow(tx: Queryable, brandId: string, a: { orgId: string; actor: string }, name: string, def: FlowDefinition, action: string, detail: Record<string, unknown> = {}) {
    const [tt, tk] = triggerColumns(def);
    const f = await one(tx,
      `INSERT INTO flows (brand_id, name, status, definition, trigger_type, trigger_key, version, created_by) VALUES ($1,$2,'draft',$3,$4,$5,1,$6) RETURNING *`,
      [brandId, name, JSON.stringify(def), tt, tk, a.actor]);
    await tx.query(`INSERT INTO flow_versions (flow_id, brand_id, version, definition, created_by) VALUES ($1,$2,1,$3,$4)`, [f.id, brandId, JSON.stringify(def), a.actor]);
    await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action, target: `flow:${f.id}`, detail });
    return f;
  }

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/flows', summary: 'List flows', scope: 'flows:read',
    query: page.extend({ status: z.enum(['draft', 'live', 'paused', 'archived']).optional() }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'flows:read');
    const { limit, cursor, status } = req.parsed.query;
    const c = decodeCursor(cursor)?.split('|');
    if (c && (c.length !== 2 || !UUID.test(c[1]!) || Number.isNaN(Date.parse(c[0]!)))) throw invalid('Bad cursor');
    return db.brand(brandId, async (tx) => {
      const rows = await many(tx,
        `SELECT ${FLOW_COLS}, f.updated_at::text AS cursor_ts FROM flows f
         WHERE f.brand_id = $1 AND ($2::text IS NULL OR f.status = $2) AND ($3::timestamptz IS NULL OR (f.updated_at, f.id) < ($3::timestamptz, $4::uuid))
         ORDER BY f.updated_at DESC, f.id DESC LIMIT $5`,
        [brandId, status ?? null, c?.[0] ?? null, c?.[1] ?? null, limit + 1]);
      const out = cursorPage(rows, limit, (r) => `${r.cursor_ts}|${r.id}`);
      return { data: out.data.map(({ cursorTs: _, ...f }: any) => f), nextCursor: out.nextCursor };
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/flows', summary: 'Create a draft flow', scope: 'flows:write',
    body: z.object({ name: z.string().trim().min(1).max(120), definition: definitionField }),
  }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'flows:write');
    const def = parseDefinition(req.parsed.body.definition);
    const f = await db.brand(brandId, async (tx) => {
      await checkRefs(tx, brandId, def, { live: false });
      return createFlow(tx, brandId, a, req.parsed.body.name, def, 'flow.created');
    });
    reply.status(201);
    return camel(f);
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/flows/validate', summary: 'Validate a flow definition without saving', scope: 'flows:read',
    body: z.object({ definition: z.unknown() }),
  }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'flows:read');
    let def: FlowDefinition;
    try {
      def = parseDefinition(req.parsed.body.definition);
      await db.brand(brandId, (tx) => checkRefs(tx, brandId, def, { live: false }));
    } catch (e) {
      if (e instanceof RelayError) return { valid: false, errors: [e.message], warnings: [] };
      throw e;
    }
    return { valid: true, errors: [], warnings: warningsFor(def) };
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/flows/import', summary: 'Import a flow export (creates templates and a draft flow)', scope: 'flows:write',
    body: importBody,
  }, async (req, reply) => {
    const { brandId } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'flows:write');
    await requireBrand(ctx, req, brandId, 'templates:write');
    const b = req.parsed.body;
    const def = parseDefinition(b.definition);
    const ids = b.templates.map((t) => t.id);
    if (new Set(ids).size !== ids.length) throw invalid('Duplicate template ids in the export');
    const referenced = refsOf(def).templates;
    const warnings: string[] = [];
    const out = await db.brand(brandId, async (tx) => {
      // Segment and list references are rejected, never silently dropped: removing a condition
      // or filter would change who gets email. Templates missing from the export must already exist here.
      await checkRefs(tx, brandId, def, { live: false, skipTemplates: new Set(ids) });
      const map = new Map<string, string>();
      const created: { sourceId: string; id: string; name: string }[] = [];
      for (const t of b.templates) {
        if (!referenced.has(t.id)) { warnings.push(`Template "${t.name}" is not used by the flow and was not imported`); continue; }
        const row = await one(tx, `INSERT INTO templates (brand_id, name, format, source, text_source) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [brandId, t.name, t.format, t.source, t.textSource ?? null]);
        await tx.query(`INSERT INTO template_versions (template_id, brand_id, version, format, source, text_source, created_by) VALUES ($1,$2,1,$3,$4,$5,$6)`,
          [row.id, brandId, t.format, t.source, t.textSource ?? null, a.actor]);
        await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'template.created', target: `template:${row.id}`, detail: { via: 'flow_import' } });
        map.set(t.id, row.id);
        created.push({ sourceId: t.id, id: row.id, name: t.name });
      }
      const f = await createFlow(tx, brandId, a, b.name, remapTemplates(def, map), 'flow.imported', { templates: created.length });
      return { ...camel(f), imported: { templates: created }, warnings: [...warnings, ...warningsFor(def)] };
    });
    reply.status(201);
    return out;
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/flow-library', summary: 'Built-in flow templates (POST an item to /flows/import to use it)', scope: 'flows:read' }, async (req) => {
    const { brandId } = P(req);
    await requireBrand(ctx, req, brandId, 'flows:read');
    const list = await db.brand(brandId, (tx) => one(tx, `SELECT id, name FROM lists WHERE brand_id = $1 ORDER BY created_at, id LIMIT 1`, [brandId]));
    return {
      data: FLOW_LIBRARY.map((it) => {
        const item = { ...it, relayFlow: 1 as const, definition: structuredClone(it.definition), requires: [...it.requires] };
        // List-triggered items default to the brand's oldest list; the author confirms before activating.
        if (item.definition.trigger.type === 'list_joined') {
          if (list) {
            item.definition.trigger = { type: 'list_joined', listId: list.id };
            item.requires = [`Starts when someone joins the list “${list.name}”. Change the trigger if your signup list is different.`];
          } else {
            item.requires = ['Create a signup list, then choose it as this flow’s trigger before activating.'];
          }
        }
        return item;
      }),
      nextCursor: null,
    };
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/flows/:id', summary: 'Get a flow', scope: 'flows:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'flows:read');
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id);
      const counts = await runCounts(tx, brandId, id);
      const lastEntry = await one(tx, `SELECT max(started_at) AS at FROM flow_runs WHERE brand_id = $1 AND flow_id = $2`, [brandId, id]);
      const fv = await one(tx, `SELECT template_versions FROM flow_versions WHERE brand_id = $1 AND flow_id = $2 AND version = $3`, [brandId, id, f.version]);
      const content = await templateContent(tx, brandId, f.definition as FlowDefinition, f.version, f.status === 'draft' ? null : (fv?.template_versions ?? null));
      return { ...camel(f), runCounts: counts, lastEnteredAt: lastEntry?.at ?? null, templateContent: content };
    });
  });

  route(app, {
    method: 'PATCH', url: '/v1/brands/:brandId/flows/:id', summary: 'Update a flow (a live/paused flow gets a new version; runs finish on theirs)', scope: 'flows:write',
    body: z.object({ name: z.string().trim().min(1).max(120).optional(), definition: z.unknown().optional() }),
  }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'flows:write');
    const b = req.parsed.body;
    const def = b.definition !== undefined ? parseDefinition(b.definition) : null;
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id, true);
      if (f.status === 'archived') throw invalid('Archived flows cannot be edited');
      let version = f.version as number;
      let changed = false;
      if (def && JSON.stringify(def) !== JSON.stringify(f.definition)) {
        // A live flow's new version takes effect for new entrants immediately, which is as consequential
        // as activating it: without flows:activate (e.g. a default agent key) pause it first.
        if (f.status === 'live' && !a.scopes.includes('flows:activate')) {
          throw forbidden('Changing a live flow requires flows:activate; pause it and edit, then have someone with activate permission resume it');
        }
        await checkRefs(tx, brandId, def, { live: f.status === 'live' });
        changed = true;
        if (f.status === 'draft') {
          // Drafts have no runs, so their current version is edited in place.
          await tx.query(`UPDATE flow_versions SET definition = $3, created_by = $4 WHERE flow_id = $1 AND brand_id = $2 AND version = $5`,
            [id, brandId, JSON.stringify(def), a.actor, version]);
        } else {
          version += 1;
          // A published version pins the template content it sends (resume re-checks with flows:activate).
          await tx.query(`INSERT INTO flow_versions (flow_id, brand_id, version, definition, created_by, template_versions) VALUES ($1,$2,$3,$4,$5,$6)`,
            [id, brandId, version, JSON.stringify(def), a.actor, JSON.stringify(await resolvePins(tx, brandId, def))]);
        }
      }
      const [tt, tk] = def ? triggerColumns(def) : [f.trigger_type, f.trigger_key];
      const row = await one(tx,
        `UPDATE flows SET name = COALESCE($3, name), definition = COALESCE($4, definition), trigger_type = $5, trigger_key = $6, version = $7
         WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [brandId, id, b.name ?? null, changed ? JSON.stringify(def) : null, tt, tk, version]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'flow.updated', target: `flow:${id}`, detail: { version, definitionChanged: changed, renamed: b.name !== undefined } });
      return camel(row);
    });
  });

  route(app, { method: 'DELETE', url: '/v1/brands/:brandId/flows/:id', summary: 'Delete a flow (archived instead if it has runs)', scope: 'flows:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'flows:write');
    return db.brand(brandId, async (tx) => {
      await flowById(tx, brandId, id, true);
      const hasRuns = await one(tx, `SELECT 1 FROM flow_runs WHERE brand_id = $1 AND flow_id = $2 LIMIT 1`, [brandId, id]);
      if (hasRuns) {
        // Runs and their traces are evidence (explain view, reports); keep them. Wake open runs
        // so the worker ends them now ('flow_archived') rather than at their next timer.
        await tx.query(`UPDATE flows SET status = 'archived' WHERE brand_id = $1 AND id = $2`, [brandId, id]);
        await tx.query(`UPDATE flow_runs SET next_run_at = now() WHERE brand_id = $1 AND flow_id = $2 AND status IN ('active','waiting','waiting_event')`, [brandId, id]);
        await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'flow.archived', target: `flow:${id}` });
        return { ok: true, archived: true };
      }
      await tx.query(`DELETE FROM flows WHERE brand_id = $1 AND id = $2`, [brandId, id]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'flow.deleted', target: `flow:${id}` });
      return { ok: true, archived: false };
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/flows/:id/activate', summary: 'Make a flow live (or resume a paused one)', scope: 'flows:activate' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'flows:activate');
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id, true);
      if (f.status === 'archived') throw invalid('Archived flows cannot be activated; duplicate it instead');
      if (f.status === 'live') return camel(f);
      // Referenced content may have been deleted or changed since the last save.
      const def = parseDefinition(f.definition);
      await checkRefs(tx, brandId, def, { live: true });
      const [tt, tk] = triggerColumns(def);
      // Pin the template content this version sends. A draft pins the latest content now; resuming
      // a paused flow keeps its existing pins (adopting newer content is refresh-content) and only
      // fills steps that have none (versions created before pinning existed).
      const fv = await one(tx, `SELECT template_versions FROM flow_versions WHERE brand_id = $1 AND flow_id = $2 AND version = $3 FOR UPDATE`, [brandId, id, f.version]);
      const resolved = await resolvePins(tx, brandId, def);
      const pins: Pins = f.status === 'draft' ? resolved : { ...resolved, ...(fv?.template_versions ?? {}) };
      for (const k of Object.keys(pins)) if (!(k in resolved)) delete pins[k];
      await tx.query(`UPDATE flow_versions SET template_versions = $4 WHERE brand_id = $1 AND flow_id = $2 AND version = $3`, [brandId, id, f.version, JSON.stringify(pins)]);
      const row = await one(tx, `UPDATE flows SET status = 'live', trigger_type = $3, trigger_key = $4 WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id, tt, tk]);
      let requeued = 0;
      if (f.status === 'paused') {
        // The worker parks runs of paused flows 15 minutes at a time; wake them now. Runs whose
        // delay has not elapsed simply re-arm their timer from wait_started_at.
        const r = await tx.query(`UPDATE flow_runs SET next_run_at = now() WHERE brand_id = $1 AND flow_id = $2 AND status IN ('active','waiting','waiting_event')`, [brandId, id]);
        requeued = r.rowCount ?? 0;
      }
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: f.status === 'paused' ? 'flow.resumed' : 'flow.activated', target: `flow:${id}`, detail: { version: f.version, requeued, templateVersions: pins } });
      return camel(row);
    });
  });

  route(app, { method: 'POST', url: '/v1/brands/:brandId/flows/:id/pause', summary: 'Pause a live flow (runs are parked, not ended)', scope: 'flows:write' }, async (req) => {
    const { brandId, id } = P(req);
    const a = await requireBrand(ctx, req, brandId, 'flows:write');
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id, true);
      if (f.status === 'paused') return camel(f);
      if (f.status !== 'live') throw invalid(`Only live flows can be paused (this one is ${f.status})`);
      const row = await one(tx, `UPDATE flows SET status = 'paused' WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id]);
      await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'flow.paused', target: `flow:${id}` });
      return camel(row);
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/flows/:id/refresh-content',
    summary: 'Adopt the latest content of the templates a live/paused flow sends (creates a new flow version)', scope: 'flows:activate',
  }, async (req) => {
    const { brandId, id } = P(req);
    // Changing what a live flow sends is as consequential as activating it (default agent keys can't).
    const a = await requireBrand(ctx, req, brandId, 'flows:activate');
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id, true);
      if (f.status !== 'live' && f.status !== 'paused') throw invalid(`Only live or paused flows pin template content (this one is ${f.status}); drafts use the latest content until activation`);
      const def = parseDefinition(f.definition);
      await checkRefs(tx, brandId, def, { live: true });
      const fv = await one(tx, `SELECT template_versions FROM flow_versions WHERE brand_id = $1 AND flow_id = $2 AND version = $3`, [brandId, id, f.version]);
      const before: Pins = fv?.template_versions ?? {};
      const pins = await resolvePins(tx, brandId, def);
      const changes = Object.entries(pins).filter(([n, v]) => before[n] !== v).map(([nodeId, v]) => ({ nodeId, from: before[nodeId] ?? null, to: v }));
      let row = f;
      if (changes.length) {
        // A new version, like any other edit: runs in progress finish with the content they started with.
        const version = (f.version as number) + 1;
        await tx.query(`INSERT INTO flow_versions (flow_id, brand_id, version, definition, created_by, template_versions) VALUES ($1,$2,$3,$4,$5,$6)`,
          [id, brandId, version, JSON.stringify(def), a.actor, JSON.stringify(pins)]);
        row = await one(tx, `UPDATE flows SET version = $3 WHERE brand_id = $1 AND id = $2 RETURNING *`, [brandId, id, version]);
        await audit(tx, { orgId: a.orgId, brandId, actor: a.actor, action: 'flow.content_refreshed', target: `flow:${id}`, detail: { fromVersion: f.version, version, changes } });
      }
      return { ...camel(row), refreshed: changes.length > 0, changes, templateContent: await templateContent(tx, brandId, def, row.version, pins) };
    });
  });

  route(app, {
    method: 'POST', url: '/v1/brands/:brandId/flows/:id/simulate', summary: 'Dry-run a flow for one profile (no sends, no writes)', scope: 'flows:read',
    body: z.object({
      profileId: z.string().uuid(),
      triggerEvent: z.object({
        metric: z.string().max(200).optional(),
        properties: z.record(z.string(), z.unknown()).refine((p) => JSON.stringify(p).length <= 64_000, 'properties must be at most 64KB').optional(),
      }).optional(),
    }),
  }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'flows:read');
    // The trace reveals the profile's consent, suppression and engagement state.
    await requireBrand(ctx, req, brandId, 'profiles:read');
    const b = req.parsed.body;
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id);
      const p = await one(tx, `SELECT id FROM profiles WHERE brand_id = $1 AND id = $2`, [brandId, b.profileId]);
      if (!p) throw notFound('Profile');
      return simulateFlow(tx, brandId, f.definition, b.profileId, {
        flowId: id, triggerEvent: b.triggerEvent,
        skipDnsChecks: process.env.RELAY_DEV_SKIP_DNS === 'true' && ctx.cfg.mailProvider !== 'ses',
      });
    });
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/flows/:id/runs', summary: 'Runs of a flow', scope: 'flows:read',
    query: page.extend({ profileId: z.string().uuid().optional(), status: z.enum(['active', 'waiting', 'waiting_event', 'completed', 'exited', 'failed']).optional() }),
  }, async (req) => {
    const { brandId, id } = P(req);
    const access = await requireBrand(ctx, req, brandId, 'flows:read');
    const { limit, cursor, profileId, status } = req.parsed.query;
    const c = decodeCursor(cursor)?.split('|');
    if (c && (c.length !== 2 || !UUID.test(c[1]!) || Number.isNaN(Date.parse(c[0]!)))) throw invalid('Bad cursor');
    // "waiting" in the UI covers both timers and event waits.
    const statuses = status === 'waiting' ? ['waiting', 'waiting_event'] : status ? [status] : null;
    return db.brand(brandId, async (tx) => {
      await flowById(tx, brandId, id);
      const rows = await many(tx,
        `SELECT r.id, r.flow_id, r.flow_version, r.profile_id, p.email AS profile_email, r.status, r.holdout, r.node, r.next_run_at, r.exit_reason,
                r.started_at, r.finished_at, r.steps AS steps_count, r.started_at::text AS cursor_ts
         FROM flow_runs r LEFT JOIN profiles p ON p.id = r.profile_id AND p.brand_id = r.brand_id
         WHERE r.brand_id = $1 AND r.flow_id = $2 AND ($3::uuid IS NULL OR r.profile_id = $3) AND ($4::text[] IS NULL OR r.status = ANY($4))
           AND ($5::timestamptz IS NULL OR (r.started_at, r.id) < ($5::timestamptz, $6::uuid))
         ORDER BY r.started_at DESC, r.id DESC LIMIT $7`,
        [brandId, id, profileId ?? null, statuses, c?.[0] ?? null, c?.[1] ?? null, limit + 1]);
      const more = rows.length > limit;
      const data = rows.slice(0, limit);
      const last = data[data.length - 1];
      return { data: data.map((r) => runJson(r, access.scopes.includes('profiles:read'))), nextCursor: more && last ? Buffer.from(`${last.cursor_ts}|${last.id}`).toString('base64url') : null };
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/flow-runs/:runId', summary: 'A flow run with its step trace and message decisions', scope: 'flows:read' }, async (req) => {
    const { brandId, runId } = P(req);
    const access = await requireBrand(ctx, req, brandId, 'flows:read');
    if (!UUID.test(runId)) throw notFound('Flow run');
    return db.brand(brandId, async (tx) => {
      const r = await one(tx,
        `SELECT r.*, r.steps AS steps_count, f.name AS flow_name, p.email AS profile_email, fv.definition
         FROM flow_runs r JOIN flows f ON f.id = r.flow_id
         LEFT JOIN profiles p ON p.id = r.profile_id AND p.brand_id = r.brand_id
         LEFT JOIN flow_versions fv ON fv.flow_id = r.flow_id AND fv.version = r.flow_version
         WHERE r.brand_id = $1 AND r.id = $2`, [brandId, runId]);
      if (!r) throw notFound('Flow run');
      const msgs = await many(tx,
        `SELECT id, flow_node, status, subject, skip_reason, decision, error, deferred_until, created_at, sent_at
         FROM messages WHERE brand_id = $1 AND flow_run_id = $2 ORDER BY created_at LIMIT 500`, [brandId, runId]);
      const steps = await many(tx, `SELECT node, action, detail, at FROM flow_run_steps WHERE brand_id = $1 AND run_id = $2 ORDER BY id LIMIT 2000`, [brandId, runId]);
      const byId = new Map(msgs.map((m) => [m.id as string, m]));
      return {
        ...runJson(r, access.scopes.includes('profiles:read')),
        steps: steps.map((s) => traceStep(s, r.definition, byId)),
        messages: msgs.map((m) => ({
          id: m.id, nodeId: m.flow_node, status: m.status, subject: m.subject, skipReason: m.skip_reason, error: m.error,
          decision: m.decision, deferredUntil: m.deferred_until, createdAt: m.created_at, sentAt: m.sent_at,
        })),
      };
    });
  });

  route(app, {
    method: 'GET', url: '/v1/brands/:brandId/flows/:id/report', summary: 'Per-step sends/skips/clicks/revenue and holdout lift', scope: 'reports:read',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
  }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'reports:read');
    const { days } = req.parsed.query;
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id);
      const def = f.definition as FlowDefinition;
      const since = new Date(Date.now() - days * 86_400_000);
      const brand = await one(tx, `SELECT currency FROM brands WHERE id = $1`, [brandId]);
      const msgRows = await many(tx,
        `SELECT flow_node, status, skip_reason, count(*)::int AS n FROM messages
         WHERE brand_id = $1 AND flow_id = $2 AND created_at >= $3 GROUP BY 1, 2, 3`, [brandId, id, since]);
      const evRows = await many(tx,
        `SELECT m.flow_node,
                count(DISTINCT e.message_id) FILTER (WHERE e.type = 'delivered')::int AS delivered,
                count(*) FILTER (WHERE e.type = 'click' AND NOT e.machine)::int AS human_clicks,
                count(*) FILTER (WHERE e.type = 'click' AND e.machine)::int AS bot_clicks
         FROM messages m JOIN message_events e ON e.message_id = m.id AND e.brand_id = m.brand_id
         WHERE m.brand_id = $1 AND m.flow_id = $2 AND m.created_at >= $3 GROUP BY 1`, [brandId, id, since]);
      const revRows = await many(tx,
        `SELECT m.flow_node, COALESCE(sum(a.amount), 0)::float8 AS revenue, count(*)::int AS orders
         FROM attributions a JOIN messages m ON m.id = a.message_id AND m.brand_id = a.brand_id
         WHERE a.brand_id = $1 AND a.flow_id = $2 AND a.order_at >= $3 GROUP BY 1`, [brandId, id, since]);
      // Conversion = placed an order after entering (within the report window). Profiles are
      // counted once per group, so repeat entrants don't inflate either side.
      const groups = await many(tx,
        `SELECT r.holdout, count(DISTINCT r.profile_id)::int AS n,
                count(DISTINCT r.profile_id) FILTER (WHERE EXISTS (
                  SELECT 1 FROM orders o WHERE o.brand_id = r.brand_id AND o.profile_id = r.profile_id AND o.placed_at >= r.started_at))::int AS converted,
                count(*)::int AS runs
         FROM flow_runs r WHERE r.brand_id = $1 AND r.flow_id = $2 AND r.started_at >= $3 GROUP BY r.holdout`, [brandId, id, since]);

      const sentStatuses = new Set(['sent', 'delivered', 'bounced', 'complained']);
      const emailNodes = Object.entries(def.nodes).filter(([, n]) => n.type === 'send_email');
      // Nodes removed in later versions still have history; report them too.
      const known = new Set(emailNodes.map(([nid]) => nid));
      const extra = [...new Set(msgRows.map((m) => m.flow_node as string | null).filter((n): n is string => !!n && !known.has(n)))];
      const nodes = [...emailNodes.map(([nid, n]) => ({ nid, label: n.type === 'send_email' ? n.subject : nid })), ...extra.map((nid) => ({ nid, label: `${nid} (removed)` }))]
        .map(({ nid, label }) => {
          const mine = msgRows.filter((m) => m.flow_node === nid);
          const skipped: Record<string, number> = {};
          for (const m of mine.filter((x) => x.status === 'skipped')) skipped[m.skip_reason ?? 'unknown'] = (skipped[m.skip_reason ?? 'unknown'] ?? 0) + m.n;
          const ev = evRows.find((e) => e.flow_node === nid);
          const rev = revRows.find((e) => e.flow_node === nid);
          return {
            nodeId: nid, type: 'send_email' as const, label,
            reached: mine.reduce((s, m) => s + m.n, 0),
            sent: mine.filter((m) => sentStatuses.has(m.status)).reduce((s, m) => s + m.n, 0),
            skipped,
            deferred: mine.filter((m) => m.status === 'deferred').reduce((s, m) => s + m.n, 0),
            failed: mine.filter((m) => m.status === 'failed').reduce((s, m) => s + m.n, 0),
            delivered: ev?.delivered ?? 0, humanClicks: ev?.human_clicks ?? 0, botClicks: ev?.bot_clicks ?? 0,
            revenue: Math.round((rev?.revenue ?? 0) * 100) / 100, orders: rev?.orders ?? 0,
          };
        });
      const g = (h: boolean) => {
        const r = groups.find((x) => x.holdout === h);
        return { n: r?.n ?? 0, converted: r?.converted ?? 0 };
      };
      const treated = g(false);
      const holdout = g(true);
      const hasHoldout = holdout.n > 0 || (def.holdoutPercent ?? 0) > 0;
      return {
        days, currency: brand?.currency ?? 'USD',
        entered: groups.reduce((s, x) => s + x.runs, 0),
        holdoutPercent: def.holdoutPercent ?? 0,
        nodes,
        totals: {
          sent: nodes.reduce((s, n) => s + n.sent, 0), revenue: Math.round(nodes.reduce((s, n) => s + n.revenue, 0) * 100) / 100,
          orders: nodes.reduce((s, n) => s + n.orders, 0), humanClicks: nodes.reduce((s, n) => s + n.humanClicks, 0),
        },
        treated,
        holdout: hasHoldout ? holdout : null,
        lift: hasHoldout ? holdoutLift(treated, holdout) : null,
      };
    });
  });

  route(app, { method: 'GET', url: '/v1/brands/:brandId/flows/:id/export', summary: 'Portable flow JSON including its templates', scope: 'flows:read' }, async (req) => {
    const { brandId, id } = P(req);
    await requireBrand(ctx, req, brandId, 'flows:read');
    await requireBrand(ctx, req, brandId, 'templates:read');
    return db.brand(brandId, async (tx) => {
      const f = await flowById(tx, brandId, id);
      const ids = [...refsOf(f.definition as FlowDefinition).templates].filter((t) => UUID.test(t));
      const templates = ids.length
        ? await many(tx, `SELECT id, name, format, source, text_source FROM templates WHERE brand_id = $1 AND id = ANY($2::uuid[]) ORDER BY name`, [brandId, ids])
        : [];
      return { relayFlow: 1, name: f.name, definition: f.definition, templates: templates.map((t) => ({ id: t.id, name: t.name, format: t.format, source: t.source, textSource: t.text_source })) };
    });
  });
}
