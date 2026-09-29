/**
 * Flow (automation) definition language and pure interpreter.
 *
 * A flow is a DAG of nodes. The worker persists one `flow_run` per (flow, profile, entry)
 * and repeatedly calls `step()` until the run must wait, sends, or exits. `step()` is pure:
 * all side effects (sending, profile updates, timers) are returned as instructions, which
 * makes every transition recordable in the run trace and every flow testable without a DB.
 */
import { invalid } from './errors.js';
import { type Duration, durationMs } from './time.js';
import { type PropertyFilter, type SegmentGroup, validateSegment } from './segment.js';

export type FlowTrigger =
  | { type: 'event'; metric: string; where?: PropertyFilter[] }
  | { type: 'segment_entered'; segmentId: string }
  | { type: 'list_joined'; listId: string }
  | { type: 'api' };

export type FlowNode =
  | { type: 'delay'; duration: Duration; next: string | null }
  | { type: 'wait_for_event'; metric: string; where?: PropertyFilter[]; timeout: Duration; onEvent: string | null; onTimeout: string | null }
  | { type: 'condition'; condition: SegmentGroup; yes: string | null; no: string | null }
  | { type: 'split'; branches: { percent: number; next: string | null }[] }
  | {
      type: 'send_email';
      templateId: string;
      subject: string;
      preheader?: string;
      /** Recipient-controlled marketing topic. Omit to use the brand's default marketing topic. */
      topicId?: string;
      /** Skip if the profile got any marketing email within this many hours. 0 disables. */
      smartSendingHours?: number;
      next: string | null;
    }
  | { type: 'update_profile'; set: Record<string, string | number | boolean | null>; next: string | null }
  | { type: 'exit' };

export interface ReentryPolicy {
  /** once: never re-enter. window: at most once per windowHours. always: every trigger (use with care). */
  mode: 'once' | 'window' | 'always';
  windowHours?: number;
}

export interface FlowDefinition {
  trigger: FlowTrigger;
  entry: string | null;
  nodes: Record<string, FlowNode>;
  /** Profile must match this to enter; re-checked before every send. */
  profileFilter?: SegmentGroup;
  /** Any of these events ends active runs immediately (e.g. "Placed Order" ends abandoned-cart). */
  exitOn?: { metric: string; where?: PropertyFilter[] }[];
  reentry: ReentryPolicy;
  /** % of entrants held out (no sends) for incrementality measurement. 0–50. */
  holdoutPercent?: number;
}

export const MAX_NODES = 200;
const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Validates structure, references, acyclicity and bounded behaviour. Returns the definition typed. */
export function validateFlow(def: unknown): FlowDefinition {
  const d = def as FlowDefinition;
  if (!d || typeof d !== 'object') throw invalid('Flow definition must be an object');
  if (!d.trigger || !['event', 'segment_entered', 'list_joined', 'api'].includes(d.trigger.type)) throw invalid('Flow needs a valid trigger');
  if (d.trigger.type === 'event' && !d.trigger.metric) throw invalid('Event trigger needs a metric');
  if (!d.nodes || typeof d.nodes !== 'object') throw invalid('Flow needs nodes');
  const ids = Object.keys(d.nodes);
  if (ids.length > MAX_NODES) throw invalid(`Flow has more than ${MAX_NODES} nodes`);
  for (const id of ids) if (!NODE_ID.test(id)) throw invalid(`Bad node id "${id}"`);
  if (d.entry !== null && !Object.hasOwn(d.nodes, d.entry)) throw invalid(`Entry node "${d.entry}" does not exist`);
  if (!d.reentry || !['once', 'window', 'always'].includes(d.reentry.mode)) throw invalid('Flow needs a reentry policy');
  if (d.reentry.mode === 'window' && !(d.reentry.windowHours! > 0)) throw invalid('Reentry window needs windowHours > 0');
  if (d.holdoutPercent !== undefined && !(d.holdoutPercent >= 0 && d.holdoutPercent <= 50)) throw invalid('holdoutPercent must be 0–50');
  if (d.profileFilter) validateSegment(d.profileFilter);

  const ref = (from: string, to: string | null) => {
    if (to !== null && !Object.hasOwn(d.nodes, to)) throw invalid(`Node "${from}" points to missing node "${to}"`);
  };
  for (const [id, n] of Object.entries(d.nodes)) {
    switch (n.type) {
      case 'delay':
        if (!(n.duration && durationMs(n.duration) >= 60_000 && durationMs(n.duration) <= 365 * 86_400_000)) throw invalid(`Delay "${id}" must be between 1 minute and 365 days`);
        ref(id, n.next); break;
      case 'wait_for_event':
        if (!n.metric) throw invalid(`Wait "${id}" needs a metric`);
        if (!(n.timeout && durationMs(n.timeout) > 0)) throw invalid(`Wait "${id}" needs a timeout`);
        ref(id, n.onEvent); ref(id, n.onTimeout); break;
      case 'condition':
        validateSegment(n.condition); ref(id, n.yes); ref(id, n.no); break;
      case 'split': {
        if (!Array.isArray(n.branches) || n.branches.length < 2) throw invalid(`Split "${id}" needs 2+ branches`);
        if (n.branches.some((b) => !(b.percent >= 0))) throw invalid(`Split "${id}" has a negative or missing percent`);
        const total = n.branches.reduce((s, b) => s + b.percent, 0);
        if (Math.abs(total - 100) > 1e-9) throw invalid(`Split "${id}" percents must sum to 100 (got ${total})`);
        n.branches.forEach((b) => ref(id, b.next)); break;
      }
      case 'send_email':
        if (!n.templateId || !n.subject?.trim()) throw invalid(`Email "${id}" needs templateId and subject`);
        if (n.topicId !== undefined && (typeof n.topicId !== 'string' || !n.topicId.trim())) throw invalid(`Email "${id}" has a bad topicId`);
        ref(id, n.next); break;
      case 'update_profile':
        if (!n.set || Object.keys(n.set).length === 0) throw invalid(`Update "${id}" sets nothing`);
        ref(id, n.next); break;
      case 'exit': break;
      default: throw invalid(`Unknown node type at "${id}"`);
    }
  }
  // Acyclic: a cycle could send unbounded email to one person.
  const state = new Map<string, 1 | 2>();
  const dfs = (id: string | null, path: string[]) => {
    if (id === null) return;
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw invalid(`Flow contains a cycle: ${[...path, id].join(' → ')}`);
    state.set(id, 1);
    for (const nx of successors(d.nodes[id]!)) dfs(nx, [...path, id]);
    state.set(id, 2);
  };
  for (const id of ids) dfs(id, []);
  return d;
}

export function successors(n: FlowNode): (string | null)[] {
  switch (n.type) {
    case 'delay': case 'send_email': case 'update_profile': return [n.next];
    case 'wait_for_event': return [n.onEvent, n.onTimeout];
    case 'condition': return [n.yes, n.no];
    case 'split': return n.branches.map((b) => b.next);
    case 'exit': return [];
  }
}

// ---------- interpreter ----------

export interface RunState {
  node: string | null;
  /** When the current wait started (delay / wait_for_event). */
  waitStartedAt?: string;
  /** Deterministic random seed for splits/holdout, derived from run id. */
  seed: number;
}

export type StepResult =
  | { kind: 'exit'; reason: 'completed' | 'exit_node' }
  | { kind: 'wait'; until: Date; node: string; waitStartedAt: string }
  | { kind: 'wait_event'; node: string; metric: string; where?: PropertyFilter[]; timeoutAt: Date; waitStartedAt: string }
  | { kind: 'send'; node: string; action: Extract<FlowNode, { type: 'send_email' }>; next: string | null }
  | { kind: 'update'; node: string; set: Record<string, string | number | boolean | null>; next: string | null }
  | { kind: 'goto'; node: string; next: string | null; note: string };

export interface StepContext {
  now: Date;
  /** Evaluates a segment condition against the run's profile (in-memory or DB-backed). */
  test: (cond: SegmentGroup) => boolean;
  /** Set when the awaited event arrived for a wait_for_event node. */
  eventArrived?: boolean;
}

/**
 * Computes the next transition for a run. Never performs side effects.
 * Delay semantics: the first call on a delay node returns `wait`; the call after the
 * timer fires (now >= until) moves on.
 */
export function step(def: FlowDefinition, run: RunState, ctx: StepContext): StepResult {
  if (run.node === null) return { kind: 'exit', reason: 'completed' };
  const n = Object.hasOwn(def.nodes, run.node) ? def.nodes[run.node] : undefined;
  if (!n) return { kind: 'exit', reason: 'completed' };
  switch (n.type) {
    case 'exit':
      return { kind: 'exit', reason: 'exit_node' };
    case 'delay': {
      if (!run.waitStartedAt) {
        const started = ctx.now.toISOString();
        return { kind: 'wait', node: run.node, until: new Date(ctx.now.getTime() + durationMs(n.duration)), waitStartedAt: started };
      }
      const until = new Date(new Date(run.waitStartedAt).getTime() + durationMs(n.duration));
      if (ctx.now < until) return { kind: 'wait', node: run.node, until, waitStartedAt: run.waitStartedAt };
      return { kind: 'goto', node: run.node, next: n.next, note: 'delay elapsed' };
    }
    case 'wait_for_event': {
      const started = run.waitStartedAt ?? ctx.now.toISOString();
      const timeoutAt = new Date(new Date(started).getTime() + durationMs(n.timeout));
      if (ctx.eventArrived) return { kind: 'goto', node: run.node, next: n.onEvent, note: `event ${n.metric} arrived` };
      if (run.waitStartedAt && ctx.now >= timeoutAt) return { kind: 'goto', node: run.node, next: n.onTimeout, note: 'wait timed out' };
      return { kind: 'wait_event', node: run.node, metric: n.metric, where: n.where, timeoutAt, waitStartedAt: started };
    }
    case 'condition': {
      const r = ctx.test(n.condition);
      return { kind: 'goto', node: run.node, next: r ? n.yes : n.no, note: `condition ${r ? 'true' : 'false'}` };
    }
    case 'split': {
      const roll = seededPercent(run.seed, run.node);
      let acc = 0;
      for (const [i, b] of n.branches.entries()) {
        acc += b.percent;
        if (roll < acc || i === n.branches.length - 1) return { kind: 'goto', node: run.node, next: b.next, note: `split branch ${i} (roll ${roll.toFixed(2)})` };
      }
      return { kind: 'exit', reason: 'completed' };
    }
    case 'send_email':
      return { kind: 'send', node: run.node, action: n, next: n.next };
    case 'update_profile':
      return { kind: 'update', node: run.node, set: n.set, next: n.next };
  }
}

/** Deterministic [0,100) from a seed and a salt (FNV-1a). Same run → same branch on retries. */
export function seededPercent(seed: number, salt: string): number {
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < salt.length; i++) {
    h ^= salt.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 10_000) / 100;
}

/** Whether this entrant is in the holdout group (no sends; measured for incrementality). */
export const isHoldout = (def: FlowDefinition, seed: number): boolean =>
  (def.holdoutPercent ?? 0) > 0 && seededPercent(seed, '$holdout') < def.holdoutPercent!;

/** Reentry guard. `lastEnteredAt` is the latest prior run start for this profile in this flow. */
export function mayEnter(policy: ReentryPolicy, lastEnteredAt: Date | null, now: Date): { ok: boolean; reason?: string } {
  if (!lastEnteredAt) return { ok: true };
  if (policy.mode === 'always') return { ok: true };
  if (policy.mode === 'once') return { ok: false, reason: 'reentry_once' };
  const hours = (now.getTime() - lastEnteredAt.getTime()) / 3_600_000;
  return hours >= policy.windowHours! ? { ok: true } : { ok: false, reason: `reentry_window_${policy.windowHours}h` };
}
