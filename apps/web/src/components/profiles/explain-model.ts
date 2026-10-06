/**
 * Normalizes the `/profiles/:id/explain` and `/profiles/:id/timeline` responses into the shapes the
 * views render. The API (apps/api/src/routes/profiles.ts) returns snake-derived camelCase rows —
 * `decidedAt`, `startedAt`, `source: 'campaign' | 'flow' | 'test'` with `campaignId`/`flowId`
 * beside it, steps keyed by the worker's `flow_run_steps.action` — so the views must not assume an
 * idealised contract. Both the real shape and the older assumed shape are accepted.
 */
import type { Check } from '@/lib/types';

export type Outcome = 'send' | 'skip' | 'defer' | 'failed' | 'pending';

export interface Source { type: 'campaign' | 'flow' | 'test'; id: string | null; name: string | null; nodeId: string | null }

export interface Decision {
  messageId: string;
  at: string | null;
  sentAt: string | null;
  source: Source;
  subject: string | null;
  outcome: Outcome;
  reason: string | null;
  until: string | null;
  /** Current delivery status of the message row (sent, delivered, bounced, …). */
  status: string | null;
  checks: Check[];
}

export interface Step {
  at: string | null;
  nodeId: string | null;
  /** Normalized kind used for the icon. */
  kind: 'enter' | 'wait' | 'wait_event' | 'goto' | 'send' | 'update' | 'exit' | 'event' | 'hold' | 'other';
  /** Raw worker action (`email_skipped`, `waiting_for_event`, …). */
  action: string;
  note: string | null;
  messageId: string | null;
  outcome: Outcome | null;
  reason: string | null;
}

export interface Run {
  id: string; flowId: string; flowName: string | null; flowVersion: number | null; status: string;
  holdout: boolean; currentNode: string | null; nextRunAt: string | null; exitReason: string | null;
  startedAt: string | null; finishedAt: string | null; steps: Step[];
}

export interface Rejection { flowId: string; flowName: string | null; reason: string; at: string | null; triggerEventId: string | null }

export interface Explain { decisions: Decision[]; runs: Run[]; rejections: Rejection[] }

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Decision outcome (`send`/`skip`/`defer`) or, when no decision was recorded, the message status. */
export function outcomeOf(v: unknown): Outcome {
  switch (v) {
    case 'send': case 'sent': case 'delivered': case 'sending': return v === 'sending' ? 'pending' : 'send';
    case 'skip': case 'skipped': return 'skip';
    case 'defer': case 'deferred': return 'defer';
    case 'failed': case 'bounced': case 'complained': return 'failed';
    default: return 'pending';
  }
}

/** Checks are `{ name, pass, detail? }`; tolerate `{ name, result: 'pass' | 'fail' }` rows from fixtures. */
export function checksOf(v: unknown): Check[] {
  return arr(v).map((c) => {
    const o = obj(c);
    const pass = typeof o.pass === 'boolean' ? o.pass : o.result === 'pass' || o.result === true;
    return { name: str(o.name) ?? 'check', pass, detail: str(o.detail) ?? undefined };
  });
}

function sourceOf(d: Raw): Source {
  const s = d.source;
  if (s && typeof s === 'object') {
    const o = obj(s);
    const type = o.type === 'flow' ? 'flow' : o.type === 'campaign' ? 'campaign' : 'test';
    return { type, id: str(o.id), name: str(o.name), nodeId: str(o.nodeId) };
  }
  if (s === 'flow' || (!s && d.flowId)) return { type: 'flow', id: str(d.flowId), name: str(d.flowName), nodeId: str(d.nodeId) };
  if (s === 'campaign' || (!s && d.campaignId)) return { type: 'campaign', id: str(d.campaignId), name: str(d.campaignName), nodeId: null };
  return { type: 'test', id: null, name: null, nodeId: null };
}

function decisionOf(d: Raw): Decision {
  return {
    messageId: str(d.messageId) ?? '',
    at: str(d.decidedAt) ?? str(d.at),
    sentAt: str(d.sentAt),
    source: sourceOf(d),
    subject: str(d.subject),
    outcome: outcomeOf(d.outcome),
    reason: str(d.reason),
    until: str(d.deferredUntil) ?? str(d.until),
    status: str(d.status) ?? str(d.deliveryStatus),
    checks: checksOf(d.checks),
  };
}

const STEP_KIND: Record<string, Step['kind']> = {
  entered: 'enter', enter: 'enter',
  waiting: 'wait', wait: 'wait',
  waiting_for_event: 'wait_event', wait_event: 'wait_event',
  transition: 'goto', goto: 'goto',
  profile_updated: 'update', update: 'update',
  exited: 'exit', completed: 'exit', exit_node: 'exit', exit: 'exit',
  event_received: 'event', event_applied: 'event', event_queued: 'event', event_signal_dropped: 'event',
  step_held: 'hold',
};

function stepOf(s: Raw): Step {
  const action = str(s.kind) ?? str(s.action) ?? 'step';
  const detail = obj(s.detail);
  const decision = obj(s.decision);
  const email = action.match(/^email_(sent|skipped|deferred|failed|duplicate)$/);
  const outcome: Outcome | null = email
    ? email[1] === 'duplicate' ? 'send' : outcomeOf(email[1])
    : s.decision ? outcomeOf(decision.outcome) : null;
  return {
    at: str(s.at),
    nodeId: str(s.node) ?? str(s.nodeId),
    kind: email || action === 'send' ? 'send' : STEP_KIND[action] ?? 'other',
    action,
    note: str(s.note),
    messageId: str(detail.messageId) ?? str(s.messageId),
    outcome,
    reason: str(detail.reason) ?? str(decision.reason),
  };
}

function runOf(r: Raw): Run {
  return {
    id: str(r.id) ?? '',
    flowId: str(r.flowId) ?? '',
    flowName: str(r.flowName),
    flowVersion: typeof r.flowVersion === 'number' ? r.flowVersion : null,
    status: str(r.status) ?? 'unknown',
    holdout: r.holdout === true,
    currentNode: str(r.currentNode),
    nextRunAt: str(r.nextRunAt),
    exitReason: str(r.exitReason),
    startedAt: str(r.startedAt) ?? str(r.enteredAt),
    finishedAt: str(r.finishedAt) ?? str(r.endedAt),
    steps: arr(r.steps).map((s) => stepOf(obj(s))),
  };
}

export function normalizeExplain(raw: unknown): Explain {
  const d = obj(raw);
  return {
    decisions: arr(d.decisions).map((x) => decisionOf(obj(x))),
    runs: arr(d.flowRuns).map((x) => runOf(obj(x))),
    rejections: arr(d.entryRejections).map((x) => {
      const o = obj(x);
      return { flowId: str(o.flowId) ?? '', flowName: str(o.flowName), reason: str(o.reason) ?? 'unknown', at: str(o.at), triggerEventId: str(o.triggerEventId) };
    }),
  };
}

// ---------- timeline ----------

export interface TimelineEntry {
  kind: 'event' | 'message';
  id: string;
  at: string | null;
  /** Event metric, or message subject. */
  title: string;
  /** Event properties (events only). */
  properties: Record<string, unknown>;
  machine: boolean;
  machineReasons: string[];
  /** Where an event came from (`shopify`, `api`, `relay`, `browser`, …). */
  origin: string | null;
  /** Message rows only. */
  status: string | null;
  skipReason: string | null;
  campaignId: string | null;
  flowId: string | null;
}

export function normalizeTimelineItem(raw: unknown): TimelineEntry {
  const i = obj(raw);
  const kind = i.kind === 'message' ? 'message' : 'event';
  // Real shape: { title, detail, machine, source: string }. Older assumed: { metric|subject, properties, isMachine, status, source: {…} }.
  const detail = obj(i.detail ?? i.properties);
  const src = i.source && typeof i.source === 'object' ? obj(i.source) : null;
  const msg = kind === 'message';
  return {
    kind,
    id: str(i.id) ?? '',
    at: str(i.at),
    title: str(i.title) ?? str(msg ? i.subject : i.metric) ?? (msg ? '(no subject)' : 'Event'),
    properties: msg ? {} : detail,
    machine: i.machine === true || i.isMachine === true,
    machineReasons: arr(i.machineReasons).filter((x): x is string => typeof x === 'string'),
    origin: typeof i.source === 'string' ? i.source : null,
    status: msg ? str(detail.status) ?? str(i.status) : null,
    skipReason: msg ? str(detail.skipReason) : null,
    campaignId: msg ? str(detail.campaignId) ?? (src?.type === 'campaign' ? str(src.id) : null) : null,
    flowId: msg ? str(detail.flowId) ?? (src?.type === 'flow' ? str(src.id) : null) : null,
  };
}
