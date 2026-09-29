/**
 * Flow engine: entry (with reentry guard + profile filter), advancement via the pure core
 * interpreter, durable timers (flow_runs.next_run_at), wait-for-event resumption and exits.
 * Every transition is written to flow_run_steps — the trace users see in "Explain".
 * Condition evaluation and the dry-run simulator live in @relay/db, shared with the API.
 */
import { step, isHoldout, mayEnter, type FlowDefinition } from '@relay/core';
import { one, many, enqueue, profileMatches, matchesWhere, type Queryable } from '@relay/db';
import type { Ctx } from './context.js';
import { sendMessage } from './send.js';

const MAX_STEPS_PER_TICK = 25;

interface FlowRow { id: string; brand_id: string; status: string; definition: FlowDefinition; version: number }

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
    const last = await one(tx, `SELECT started_at FROM flow_runs WHERE brand_id = $1 AND flow_id = $2 AND profile_id = $3 ORDER BY started_at DESC LIMIT 1`, [flow.brand_id, flow.id, profileId]);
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

/**
 * Run status transitions. Terminal states (completed/exited/failed) are sticky: every write that
 * moves a run is guarded by `status IN (LIVE)` so a concurrent exit (processEvent) can never be
 * undone by an in-flight advance, and a guarded write that touches no row tells the advancer to stop.
 */
const LIVE = `('active','waiting','waiting_event')`;

/** The send-node template version pinned on the run's flow version (null = legacy, send latest). */
export function pinnedTemplateVersion(pins: unknown, nodeId: string): number | null {
  const v = pins && typeof pins === 'object' ? (pins as Record<string, unknown>)[nodeId] : undefined;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

/** Advances a run until it waits, exits, or hits the per-tick step limit. */
export async function advanceRun(ctx: Ctx, runId: string): Promise<void> {
  await advance(ctx, runId);
}

/** 'busy' = another worker holds the lease (the caller may need to know a signal was queued). */
async function advance(ctx: Ctx, runId: string): Promise<'busy' | 'done'> {
  const { db } = ctx;
  // Lease the run so two workers never advance it concurrently.
  const run = await one(db.pool,
    `UPDATE flow_runs SET locked_until = now() + interval '2 minutes'
     WHERE id = $1 AND status IN ${LIVE} AND (locked_until IS NULL OR locked_until < now())
     RETURNING *`, [runId]);
  if (!run) {
    const cur = await one(db.pool, `SELECT status IN ${LIVE} AS live FROM flow_runs WHERE id = $1`, [runId]);
    return cur?.live ? 'busy' : 'done';
  }
  const brandId: string = run.brand_id;
  const guarded = (sql: string, params: unknown[]) => db.query(sql, [runId, brandId, ...params]).then((r) => (r.rowCount ?? 0) > 0);
  try {
    const fv = await one(db.pool, `SELECT definition, template_versions FROM flow_versions WHERE brand_id = $1 AND flow_id = $2 AND version = $3`, [brandId, run.flow_id, run.flow_version]);
    const flow = await one(db.pool, `SELECT f.status, b.settings FROM flows f JOIN brands b ON b.id = f.brand_id WHERE f.brand_id = $1 AND f.id = $2`, [brandId, run.flow_id]);
    if (!fv || !flow) { await finish(ctx, run, 'failed', 'flow_version_missing'); return 'done'; }
    if (flow.status === 'paused') {
      // Paused flows keep runs parked; resume re-queues them.
      await guarded(`UPDATE flow_runs SET next_run_at = now() + interval '15 minutes' WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`, []);
      return 'done';
    }
    if (flow.status === 'archived') { await finish(ctx, run, 'exited', 'flow_archived'); return 'done'; }
    const def = fv.definition as FlowDefinition;

    let node: string | null = run.node;
    let waitStartedAt: string | undefined = run.wait_started_at ? new Date(run.wait_started_at).toISOString() : undefined;
    // A signal recorded for a step the run has already left can never apply; say so in the trace.
    if (run.pending_event_node && run.pending_event_node !== node) {
      await db.query(`UPDATE flow_runs SET pending_event_id = NULL, pending_event_node = NULL WHERE id = $1 AND brand_id = $2`, [runId, brandId]);
      await trace(db.pool, brandId, runId, run.pending_event_node, 'event_signal_dropped', { eventId: run.pending_event_id, reason: 'run_left_step' });
    }

    /**
     * Re-checks, immediately before a side effect, that the run is still live and its flow still
     * live. An exit or pause that committed before this point stops the run here; one that lands
     * later can at most race this single step, never resurrect the run for the steps after it.
     */
    const mayAct = async (at: string): Promise<boolean> => {
      const g = await one(db.pool,
        `UPDATE flow_runs r SET node = $3, status = 'active' FROM flows f
         WHERE r.id = $1 AND r.brand_id = $2 AND r.status IN ${LIVE} AND f.id = r.flow_id AND f.brand_id = r.brand_id
         RETURNING f.status`, [runId, brandId, at]);
      if (!g) return false; // exited/completed concurrently; its trace is already written
      if (g.status === 'live') return true;
      await trace(db.pool, brandId, runId, at, 'step_held', { reason: `flow_${g.status}` });
      if (g.status === 'archived') await finish(ctx, run, 'exited', 'flow_archived');
      else await guarded(`UPDATE flow_runs SET next_run_at = now() + interval '15 minutes' WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`, []);
      return false;
    };

    for (let i = 0; i < MAX_STEPS_PER_TICK; i++) {
      const now = ctx.now();
      const current = node ? def.nodes[node] : undefined;
      let condResult = false;
      if (current?.type === 'condition') condResult = await profileMatches(db.pool, brandId, run.profile_id, current.condition);
      // Consume a durably recorded event signal for this wait step (at most once: the row update
      // is atomic and the node guard prevents applying it to any other step).
      let eventArrived = false;
      if (current?.type === 'wait_for_event' && node) {
        const sig = await one(db.pool,
          `UPDATE flow_runs r SET pending_event_id = NULL, pending_event_node = NULL
           FROM (SELECT id, pending_event_id FROM flow_runs WHERE id = $1 AND brand_id = $2 FOR UPDATE) old
           WHERE r.id = old.id AND r.brand_id = $2 AND r.pending_event_node = $3 AND r.status IN ${LIVE}
           RETURNING old.pending_event_id`, [runId, brandId, node]);
        if (sig) {
          eventArrived = true;
          await trace(db.pool, brandId, runId, node, 'event_applied', { eventId: sig.pending_event_id });
        }
      }

      const r = step(def, { node, waitStartedAt, seed: run.seed }, { now, test: () => condResult, eventArrived });

      switch (r.kind) {
        case 'exit':
          await finish(ctx, run, 'completed', r.reason, { node, action: r.reason === 'exit_node' ? 'exit_node' : 'completed' });
          return 'done';
        case 'wait':
          if (await guarded(`UPDATE flow_runs SET status = 'waiting', node = $3, wait_started_at = $4, next_run_at = $5, steps = steps + $6 WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`,
            [r.node, r.waitStartedAt, r.until, i]) && !waitStartedAt) {
            await trace(db.pool, brandId, runId, r.node, 'waiting', { until: r.until.toISOString() });
          }
          return 'done';
        case 'wait_event':
          if (await guarded(`UPDATE flow_runs SET status = 'waiting_event', node = $3, wait_started_at = $4, wait_metric = $5, next_run_at = $6, steps = steps + $7 WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`,
            [r.node, r.waitStartedAt, r.metric, r.timeoutAt, i]) && !waitStartedAt) {
            await trace(db.pool, brandId, runId, r.node, 'waiting_for_event', { metric: r.metric, timeoutAt: r.timeoutAt.toISOString() });
          }
          return 'done';
        case 'goto':
          await trace(db.pool, brandId, runId, r.node, 'transition', { to: r.next, note: r.note });
          node = r.next; waitStartedAt = undefined;
          break;
        case 'update': {
          if (!(await mayAct(r.node))) return 'done';
          await db.query(`UPDATE profiles SET properties = properties || $3::jsonb WHERE brand_id = $1 AND id = $2`,
            [brandId, run.profile_id, JSON.stringify(r.set)]);
          await db.query(`INSERT INTO dirty_profiles (brand_id, profile_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [brandId, run.profile_id]);
          await trace(db.pool, brandId, runId, r.node, 'profile_updated', { set: r.set });
          node = r.next; waitStartedAt = undefined;
          break;
        }
        case 'send': {
          if (def.profileFilter && !(await profileMatches(db.pool, brandId, run.profile_id, def.profileFilter))) {
            await finish(ctx, run, 'exited', 'profile_filter', { node: r.node, action: 'exited', detail: { reason: 'profile_filter_no_longer_matches' } });
            return 'done';
          }
          if (!(await mayAct(r.node))) return 'done';
          const out = await sendMessage(ctx, {
            brandId, profileId: run.profile_id, kind: 'marketing',
            templateId: r.action.templateId, subject: r.action.subject, preheader: r.action.preheader,
            // The content a human published with this flow version (see migration 0017).
            templateVersion: pinnedTemplateVersion(fv.template_versions, r.node),
            topicId: r.action.topicId,
            // Omission means the safe brand default, never “no cooldown”. A node may explicitly
            // set 0 only when a marketer consciously disables smart sending for that email.
            smartSendingHours: r.action.smartSendingHours ?? Number(flow.settings?.smartSendingHours ?? 16), holdout: run.holdout,
            idempotencyKey: `flow:${runId}:${r.node}`,
            source: { flowId: run.flow_id, flowRunId: runId, flowNode: r.node },
            eventContext: run.trigger_context,
          });
          await trace(db.pool, brandId, runId, r.node, `email_${out.outcome}`, { messageId: out.messageId, reason: out.reason ?? null });
          if (out.outcome === 'deferred') {
            await guarded(`UPDATE flow_runs SET status = 'waiting', node = $3, next_run_at = $4 WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`, [r.node, out.until]);
            return 'done';
          }
          node = r.next; waitStartedAt = undefined;
          break;
        }
      }
      // A run that ended concurrently (e.g. an exit event) stops here instead of being resurrected.
      if (!(await guarded(`UPDATE flow_runs SET node = $3, wait_started_at = NULL, status = 'active' WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`, [node]))) return 'done';
    }
    // Step budget exhausted: continue on the next tick (keeps one run from monopolizing a worker).
    await guarded(`UPDATE flow_runs SET next_run_at = now(), node = $3 WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`, [node]);
    return 'done';
  } finally {
    // A signal recorded while we held the lease is picked up by the next flow-timers tick.
    await db.query(
      `UPDATE flow_runs SET locked_until = NULL,
         next_run_at = CASE WHEN pending_event_id IS NOT NULL AND status IN ${LIVE} THEN now() ELSE next_run_at END
       WHERE id = $1 AND brand_id = $2`, [runId, brandId]);
  }
}

/** Ends a live run; a no-op (returns false) if it already ended. The trace is written only on success. */
async function finish(ctx: Ctx, run: { id: string; brand_id: string }, status: 'completed' | 'exited' | 'failed', reason: string,
  t?: { node: string | null; action: string; detail?: Record<string, unknown> }): Promise<boolean> {
  const r = await ctx.db.query(
    `UPDATE flow_runs SET status = $3, exit_reason = $4, finished_at = now(), next_run_at = NULL, pending_event_id = NULL, pending_event_node = NULL
     WHERE id = $1 AND brand_id = $2 AND status IN ${LIVE}`, [run.id, run.brand_id, status, reason]);
  const done = (r.rowCount ?? 0) > 0;
  if (done && t) await trace(ctx.db.pool, run.brand_id, run.id, t.node, t.action, t.detail ?? {});
  return done;
}

/** Handles a newly ingested event: exits, wait resumption, then new entries. */
export async function processEvent(ctx: Ctx, brandId: string, eventId: string, profileId: string, metric: string) {
  const { db } = ctx;
  const ev = await one(db.pool, `SELECT properties, occurred_at FROM events WHERE brand_id = $1 AND id = $2`, [brandId, eventId]);
  if (!ev) return;
  const props = ev.properties as Record<string, unknown>;
  const now = ctx.now();

  // 1. Exit conditions on active runs (e.g. Placed Order ends abandoned-cart). The exit applies
  //    even while another worker is advancing the run: terminal status is sticky, so that
  //    advance stops at its next guarded write / pre-send check instead of mailing on.
  const active = await many(db.pool,
    `SELECT r.id, r.brand_id, fv.definition FROM flow_runs r
     JOIN flow_versions fv ON fv.brand_id = r.brand_id AND fv.flow_id = r.flow_id AND fv.version = r.flow_version
     WHERE r.brand_id = $1 AND r.profile_id = $2 AND r.status IN ${LIVE}`, [brandId, profileId]);
  for (const r of active) {
    const def = r.definition as FlowDefinition;
    const hit = (def.exitOn ?? []).find((x) => x.metric === metric && matchesWhere(props, x.where, now));
    if (hit) await finish(ctx, r, 'exited', `exit_on:${metric}`, { node: null, action: 'exited', detail: { reason: `exit_on:${metric}`, eventId } });
  }

  // 2. Resume runs waiting for this event. The signal is recorded on the run first, so it survives
  //    another worker holding the run's lease (applied when the lease frees) and a crash here.
  //    Redelivery of the same event is a no-op: a run records each event at most once.
  const waiting = await many(db.pool,
    `SELECT r.id, r.node, fv.definition FROM flow_runs r
     JOIN flow_versions fv ON fv.brand_id = r.brand_id AND fv.flow_id = r.flow_id AND fv.version = r.flow_version
     WHERE r.brand_id = $1 AND r.profile_id = $2 AND r.status = 'waiting_event' AND r.wait_metric = $3`, [brandId, profileId, metric]);
  for (const w of waiting) {
    const n = (w.definition as FlowDefinition).nodes[w.node];
    if (n?.type !== 'wait_for_event' || !matchesWhere(props, n.where, now)) continue;
    const seen = await one(db.pool,
      `SELECT 1 FROM flow_run_steps WHERE run_id = $1 AND brand_id = $2 AND action = 'event_received' AND detail->>'eventId' = $3 LIMIT 1`, [w.id, brandId, eventId]);
    if (seen) continue;
    const recorded = await one(db.pool,
      `UPDATE flow_runs SET pending_event_id = $3, pending_event_node = $4, next_run_at = now()
       WHERE id = $1 AND brand_id = $2 AND status = 'waiting_event' AND node = $4 RETURNING id`, [w.id, brandId, eventId, w.node]);
    if (!recorded) continue; // the run moved on or ended since the select
    await trace(db.pool, brandId, w.id, w.node, 'event_received', { eventId, metric });
    if ((await advance(ctx, w.id)) === 'busy') {
      await trace(db.pool, brandId, w.id, w.node, 'event_queued', { eventId, reason: 'run_leased' });
    }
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
