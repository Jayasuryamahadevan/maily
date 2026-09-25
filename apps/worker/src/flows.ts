/**
 * Flow engine: entry (with reentry guard + profile filter), advancement via the pure core
 * interpreter, durable timers (flow_runs.next_run_at), wait-for-event resumption and exits.
 * Every transition is written to flow_run_steps — the trace users see in "Explain".
 */
import { step, isHoldout, mayEnter, matchValue, validateFlow, type FlowDefinition, type PropertyFilter, type SegmentGroup } from '@relay/core';
import { one, many, enqueue, compileSegment, type Queryable } from '@relay/db';
import type { Ctx } from './context.js';
import { sendMessage } from './send.js';

const MAX_STEPS_PER_TICK = 25;

interface FlowRow { id: string; brand_id: string; status: string; definition: FlowDefinition; version: number }

const matchesWhere = (props: Record<string, unknown>, where: PropertyFilter[] | undefined, now: Date) =>
  (where ?? []).every((f) => matchValue(props[f.key], f.op, f.value, now));

export async function profileMatches(q: Queryable, brandId: string, profileId: string, cond: SegmentGroup): Promise<boolean> {
  const c = compileSegment(cond, 3);
  const r = await one(q, `SELECT 1 AS ok FROM profiles p WHERE p.brand_id = $1 AND p.id = $2 AND ${c.sql}`, [brandId, profileId, ...c.params]);
  return !!r;
}

async function trace(q: Queryable, brandId: string, runId: string, node: string | null, action: string, detail: Record<string, unknown> = {}) {
  await q.query(`INSERT INTO flow_run_steps (run_id, brand_id, node, action, detail) VALUES ($1,$2,$3,$4,$5)`,
    [runId, brandId, node, action, JSON.stringify(detail)]);
}

async function reject(q: Queryable, brandId: string, flowId: string, profileId: string, reason: string, eventId?: string | null) {
  await q.query(`INSERT INTO flow_entry_rejections (brand_id, flow_id, profile_id, reason, trigger_event_id) VALUES ($1,$2,$3,$4,$5)`,
    [brandId, flowId, profileId, reason, eventId ?? null]);
}

/** Attempts to start a run. Returns the run id, or null if rejected (reason recorded). */
export async function tryEnter(ctx: Ctx, flow: FlowRow, profileId: string, entryKey: string,
  trigger: { eventId?: string | null; context?: Record<string, unknown> } = {}): Promise<string | null> {
  const def = flow.definition;
  const now = ctx.now();
  return ctx.db.tx(async (tx) => {
    // Serialize entries per (flow, profile) so concurrent triggers can't both pass the reentry check.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${flow.id}:${profileId}`]);
    const last = await one(tx, `SELECT started_at FROM flow_runs WHERE flow_id = $1 AND profile_id = $2 ORDER BY started_at DESC LIMIT 1`, [flow.id, profileId]);
    const guard = mayEnter(def.reentry, last ? new Date(last.started_at) : null, now);
    if (!guard.ok) { await reject(tx, flow.brand_id, flow.id, profileId, guard.reason!, trigger.eventId); return null; }
    if (def.profileFilter && !(await profileMatches(tx, flow.brand_id, profileId, def.profileFilter))) {
      await reject(tx, flow.brand_id, flow.id, profileId, 'profile_filter', trigger.eventId); return null;
    }
    const seed = Math.floor(Math.random() * 2 ** 31);
    const holdout = isHoldout(def, seed);
    const run = await one(tx,
      `INSERT INTO flow_runs (brand_id, flow_id, flow_version, profile_id, entry_key, trigger_event_id, trigger_context, node, seed, holdout, status, next_run_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active',now())
       ON CONFLICT (flow_id, entry_key) DO NOTHING RETURNING id`,
      [flow.brand_id, flow.id, flow.version, profileId, entryKey, trigger.eventId ?? null, JSON.stringify(trigger.context ?? {}), def.entry, seed, holdout]);
    if (!run) return null; // duplicate trigger delivery
    await trace(tx, flow.brand_id, run.id, def.entry, 'entered', { entryKey, holdout, flowVersion: flow.version });
    await enqueue(tx, 'flow.advance', { runId: run.id }, { brandId: flow.brand_id, dedupeKey: `run:${run.id}` });
    return run.id as string;
  });
}

/** Advances a run until it waits, exits, or hits the per-tick step limit. */
export async function advanceRun(ctx: Ctx, runId: string, opts: { eventArrived?: boolean } = {}) {
  const { db } = ctx;
  // Lease the run so two workers never advance it concurrently.
  const run = await one(db.pool,
    `UPDATE flow_runs SET locked_until = now() + interval '2 minutes'
     WHERE id = $1 AND status IN ('active','waiting','waiting_event') AND (locked_until IS NULL OR locked_until < now())
     RETURNING *`, [runId]);
  if (!run) return;
  try {
    const fv = await one(db.pool, `SELECT definition FROM flow_versions WHERE flow_id = $1 AND version = $2`, [run.flow_id, run.flow_version]);
    const flow = await one(db.pool, `SELECT f.status, b.settings FROM flows f JOIN brands b ON b.id = f.brand_id WHERE f.id = $1`, [run.flow_id]);
    if (!fv || !flow) return finish(ctx, run, 'failed', 'flow_version_missing');
    if (flow.status === 'paused') {
      // Paused flows keep runs parked; resume re-queues them.
      await db.query(`UPDATE flow_runs SET next_run_at = now() + interval '15 minutes' WHERE id = $1`, [runId]);
      return;
    }
    if (flow.status === 'archived') return finish(ctx, run, 'exited', 'flow_archived');
    const def = fv.definition as FlowDefinition;

    let node: string | null = run.node;
    let waitStartedAt: string | undefined = run.wait_started_at ? new Date(run.wait_started_at).toISOString() : undefined;
    let eventArrived = opts.eventArrived ?? false;

    for (let i = 0; i < MAX_STEPS_PER_TICK; i++) {
      const now = ctx.now();
      const current = node ? def.nodes[node] : undefined;
      let condResult = false;
      if (current?.type === 'condition') condResult = await profileMatches(db.pool, run.brand_id, run.profile_id, current.condition);

      const r = step(def, { node, waitStartedAt, seed: run.seed }, { now, test: () => condResult, eventArrived });
      eventArrived = false;

      switch (r.kind) {
        case 'exit':
          await trace(db.pool, run.brand_id, runId, node, r.reason === 'exit_node' ? 'exit_node' : 'completed');
          return finish(ctx, run, 'completed', r.reason);
        case 'wait':
          if (!waitStartedAt) await trace(db.pool, run.brand_id, runId, r.node, 'waiting', { until: r.until.toISOString() });
          await db.query(`UPDATE flow_runs SET status = 'waiting', node = $2, wait_started_at = $3, next_run_at = $4, steps = steps + $5 WHERE id = $1`,
            [runId, r.node, r.waitStartedAt, r.until, i]);
          return;
        case 'wait_event':
          if (!waitStartedAt) await trace(db.pool, run.brand_id, runId, r.node, 'waiting_for_event', { metric: r.metric, timeoutAt: r.timeoutAt.toISOString() });
          await db.query(`UPDATE flow_runs SET status = 'waiting_event', node = $2, wait_started_at = $3, wait_metric = $4, next_run_at = $5, steps = steps + $6 WHERE id = $1`,
            [runId, r.node, r.waitStartedAt, r.metric, r.timeoutAt, i]);
          return;
        case 'goto':
          await trace(db.pool, run.brand_id, runId, r.node, 'transition', { to: r.next, note: r.note });
          node = r.next; waitStartedAt = undefined;
          break;
        case 'update': {
          await db.query(`UPDATE profiles SET properties = properties || $3::jsonb WHERE brand_id = $1 AND id = $2`,
            [run.brand_id, run.profile_id, JSON.stringify(r.set)]);
          await db.query(`INSERT INTO dirty_profiles (brand_id, profile_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [run.brand_id, run.profile_id]);
          await trace(db.pool, run.brand_id, runId, r.node, 'profile_updated', { set: r.set });
          node = r.next; waitStartedAt = undefined;
          break;
        }
        case 'send': {
          if (def.profileFilter && !(await profileMatches(db.pool, run.brand_id, run.profile_id, def.profileFilter))) {
            await trace(db.pool, run.brand_id, runId, r.node, 'exited', { reason: 'profile_filter_no_longer_matches' });
            return finish(ctx, run, 'exited', 'profile_filter');
          }
          const out = await sendMessage(ctx, {
            brandId: run.brand_id, profileId: run.profile_id, kind: 'marketing',
            templateId: r.action.templateId, subject: r.action.subject, preheader: r.action.preheader,
            // Omission means the safe brand default, never “no cooldown”. A node may explicitly
            // set 0 only when a marketer consciously disables smart sending for that email.
            smartSendingHours: r.action.smartSendingHours ?? Number(flow.settings?.smartSendingHours ?? 16), holdout: run.holdout,
            idempotencyKey: `flow:${runId}:${r.node}`,
            source: { flowId: run.flow_id, flowRunId: runId, flowNode: r.node },
            eventContext: run.trigger_context,
          });
          await trace(db.pool, run.brand_id, runId, r.node, `email_${out.outcome}`, { messageId: out.messageId, reason: out.reason ?? null });
          if (out.outcome === 'deferred') {
            await db.query(`UPDATE flow_runs SET status = 'waiting', node = $2, next_run_at = $3 WHERE id = $1`, [runId, r.node, out.until]);
            return;
          }
          node = r.next; waitStartedAt = undefined;
          break;
        }
      }
      await db.query(`UPDATE flow_runs SET node = $2, wait_started_at = NULL, status = 'active' WHERE id = $1`, [runId, node]);
    }
    // Step budget exhausted: continue on the next tick (keeps one run from monopolizing a worker).
    await db.query(`UPDATE flow_runs SET next_run_at = now(), node = $2 WHERE id = $1`, [runId, node]);
  } finally {
    await db.query(`UPDATE flow_runs SET locked_until = NULL WHERE id = $1`, [runId]);
  }
}

async function finish(ctx: Ctx, run: { id: string }, status: 'completed' | 'exited' | 'failed', reason: string) {
  await ctx.db.query(`UPDATE flow_runs SET status = $2, exit_reason = $3, finished_at = now(), next_run_at = NULL WHERE id = $1`, [run.id, status, reason]);
}

/** Handles a newly ingested event: exits, wait resumption, then new entries. */
export async function processEvent(ctx: Ctx, brandId: string, eventId: string, profileId: string, metric: string) {
  const { db } = ctx;
  const ev = await one(db.pool, `SELECT properties, occurred_at FROM events WHERE brand_id = $1 AND id = $2`, [brandId, eventId]);
  if (!ev) return;
  const props = ev.properties as Record<string, unknown>;
  const now = ctx.now();

  // 1. Exit conditions on active runs (e.g. Placed Order ends abandoned-cart).
  const active = await many(db.pool,
    `SELECT r.id, fv.definition FROM flow_runs r JOIN flow_versions fv ON fv.flow_id = r.flow_id AND fv.version = r.flow_version
     WHERE r.brand_id = $1 AND r.profile_id = $2 AND r.status IN ('active','waiting','waiting_event')`, [brandId, profileId]);
  for (const r of active) {
    const def = r.definition as FlowDefinition;
    const hit = (def.exitOn ?? []).find((x) => x.metric === metric && matchesWhere(props, x.where, now));
    if (hit) {
      await trace(db.pool, brandId, r.id, null, 'exited', { reason: `exit_on:${metric}`, eventId });
      await finish(ctx, r, 'exited', `exit_on:${metric}`);
    }
  }

  // 2. Resume runs waiting for this event.
  const waiting = await many(db.pool,
    `SELECT r.id, r.node, fv.definition FROM flow_runs r JOIN flow_versions fv ON fv.flow_id = r.flow_id AND fv.version = r.flow_version
     WHERE r.brand_id = $1 AND r.profile_id = $2 AND r.status = 'waiting_event' AND r.wait_metric = $3`, [brandId, profileId, metric]);
  for (const w of waiting) {
    const n = (w.definition as FlowDefinition).nodes[w.node];
    if (n?.type === 'wait_for_event' && matchesWhere(props, n.where, now)) await advanceRun(ctx, w.id, { eventArrived: true });
  }

  // 3. New entries for event-triggered flows.
  const flows = await many<FlowRow>(db.pool,
    `SELECT id, brand_id, status, definition, version FROM flows WHERE brand_id = $1 AND status = 'live' AND trigger_type = 'event' AND trigger_key = $2`,
    [brandId, metric]);
  for (const f of flows) {
    const t = f.definition.trigger;
    if (t.type === 'event' && !matchesWhere(props, t.where, now)) continue;
    await tryEnter(ctx, f, profileId, `evt:${eventId}`, { eventId, context: props });
  }
}

export async function processSegmentEntered(ctx: Ctx, brandId: string, segmentId: string, profileIds: string[]) {
  const flows = await many<FlowRow>(ctx.db.pool,
    `SELECT id, brand_id, status, definition, version FROM flows WHERE brand_id = $1 AND status = 'live' AND trigger_type = 'segment_entered' AND trigger_key = $2`,
    [brandId, segmentId]);
  const bucket = Math.floor(ctx.now().getTime() / 3_600_000);
  for (const f of flows) for (const pid of profileIds) await tryEnter(ctx, f, pid, `seg:${segmentId}:${pid}:${bucket}`);
}

export async function processListJoined(ctx: Ctx, brandId: string, listId: string, profileIds: string[]) {
  const flows = await many<FlowRow>(ctx.db.pool,
    `SELECT id, brand_id, status, definition, version FROM flows WHERE brand_id = $1 AND status = 'live' AND trigger_type = 'list_joined' AND trigger_key = $2`,
    [brandId, listId]);
  for (const f of flows) for (const pid of profileIds) await tryEnter(ctx, f, pid, `list:${listId}:${pid}`);
}

/**
 * Dry run: walks a flow for a profile without sending or persisting, evaluating conditions
 * against current data and treating delays as elapsed. Returns the path taken.
 */
export async function simulateFlow(q: Queryable, brandId: string, definition: unknown, profileId: string) {
  const def = validateFlow(definition);
  const out: { node: string | null; action: string; detail?: unknown }[] = [];
  const last = await one(q, `SELECT max(sent_at) AS at FROM messages WHERE brand_id = $1 AND profile_id = $2 AND kind = 'marketing' AND status IN ('sent','delivered')`, [brandId, profileId]);
  if (def.profileFilter && !(await profileMatches(q, brandId, profileId, def.profileFilter))) {
    return { entered: false, reason: 'profile_filter', path: out };
  }
  let node = def.entry;
  const seed = Math.floor(Math.random() * 2 ** 31);
  for (let i = 0; i < 200 && node; i++) {
    const n = def.nodes[node]!;
    let cond = false;
    if (n.type === 'condition') cond = await profileMatches(q, brandId, profileId, n.condition);
    const r = step(def, { node, waitStartedAt: new Date(0).toISOString(), seed }, { now: new Date(), test: () => cond, eventArrived: false });
    if (r.kind === 'exit') { out.push({ node, action: 'exit' }); break; }
    if (r.kind === 'send') {
      out.push({ node, action: 'would_send', detail: { templateId: r.action.templateId, subject: r.action.subject,
        lastMarketingHoursAgo: last?.at ? Number(((Date.now() - new Date(last.at).getTime()) / 3_600_000).toFixed(1)) : null } });
      node = r.next; continue;
    }
    if (r.kind === 'update') { out.push({ node, action: 'would_update_profile', detail: r.set }); node = r.next; continue; }
    if (r.kind === 'goto') { out.push({ node, action: 'transition', detail: r.note }); node = r.next; continue; }
    if (r.kind === 'wait_event') {
      out.push({ node, action: 'wait_for_event', detail: `assumes timeout (${r.metric} not received)` });
      const w = def.nodes[node]!;
      node = w.type === 'wait_for_event' ? w.onTimeout : null; continue;
    }
    out.push({ node, action: 'wait', detail: 'delay treated as elapsed' });
    node = n.type === 'delay' ? n.next : null;
  }
  return { entered: true, holdoutPercent: def.holdoutPercent ?? 0, path: out };
}
