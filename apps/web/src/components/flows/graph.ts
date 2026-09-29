/**
 * Pure helpers for editing a FlowDefinition DAG (packages/core/src/flow.ts):
 * pointers, insertion, deletion, id generation, tree layout and plain-English summaries.
 */
import { describeSegment, type PickerItem } from '@/components/segments/SegmentBuilder';
import type { Duration, FlowDefinition, FlowNode, FlowNodeType, FlowTrigger } from '@/lib/types';

// ---------- pointers ----------

/** A pointer is an edge slot: the flow entry, or a named slot on a node. */
export type PointerKey = 'entry' | 'next' | 'yes' | 'no' | 'onEvent' | 'onTimeout' | `branch:${number}`;
export interface Pointer { from: string | null; key: PointerKey }

export interface Edge { key: PointerKey; label: string; target: string | null }

export const branchLetter = (i: number) => String.fromCharCode(65 + (i % 26)) + (i >= 26 ? String(Math.floor(i / 26)) : '');

export function edgesOf(n: FlowNode): Edge[] {
  switch (n.type) {
    case 'delay': case 'send_email': case 'update_profile': return [{ key: 'next', label: 'Then', target: n.next }];
    case 'wait_for_event': return [
      { key: 'onEvent', label: `Event arrived (${n.metric || 'event'})`, target: n.onEvent },
      { key: 'onTimeout', label: 'Timed out', target: n.onTimeout },
    ];
    case 'condition': return [{ key: 'yes', label: 'Yes', target: n.yes }, { key: 'no', label: 'No', target: n.no }];
    case 'split': return n.branches.map((b, i) => ({ key: `branch:${i}` as PointerKey, label: `Branch ${branchLetter(i)} · ${b.percent}%`, target: b.next }));
    case 'exit': return [];
  }
}

export const isBranching = (n: FlowNode) => n.type === 'condition' || n.type === 'split' || n.type === 'wait_for_event';

export function getPointer(def: FlowDefinition, p: Pointer): string | null {
  if (p.key === 'entry' || p.from === null) return def.entry;
  const n = def.nodes[p.from];
  if (!n) return null;
  return edgesOf(n).find((e) => e.key === p.key)?.target ?? null;
}

export function setEdge(n: FlowNode, key: PointerKey, target: string | null): FlowNode {
  switch (n.type) {
    case 'delay': case 'send_email': case 'update_profile': return key === 'next' ? { ...n, next: target } : n;
    case 'wait_for_event': return key === 'onEvent' ? { ...n, onEvent: target } : key === 'onTimeout' ? { ...n, onTimeout: target } : n;
    case 'condition': return key === 'yes' ? { ...n, yes: target } : key === 'no' ? { ...n, no: target } : n;
    case 'split': {
      if (!key.startsWith('branch:')) return n;
      const i = Number(key.slice(7));
      return { ...n, branches: n.branches.map((b, j) => (j === i ? { ...b, next: target } : b)) };
    }
    case 'exit': return n;
  }
}

export function setPointer(def: FlowDefinition, p: Pointer, target: string | null): FlowDefinition {
  if (p.key === 'entry' || p.from === null) return { ...def, entry: target };
  const n = def.nodes[p.from];
  if (!n) return def;
  return { ...def, nodes: { ...def.nodes, [p.from]: setEdge(n, p.key, target) } };
}

/** Replace every pointer (and entry) that targets `from` with `to`. */
function repoint(def: FlowDefinition, from: string, to: string | null): FlowDefinition {
  const nodes: Record<string, FlowNode> = {};
  for (const [id, n] of Object.entries(def.nodes)) {
    let m = n;
    for (const e of edgesOf(n)) if (e.target === from) m = setEdge(m, e.key, to);
    nodes[id] = m;
  }
  return { ...def, entry: def.entry === from ? to : def.entry, nodes };
}

// ---------- ids & defaults ----------

const PREFIX: Record<FlowNodeType, string> = {
  delay: 'delay', wait_for_event: 'wait', condition: 'if', split: 'split', send_email: 'email', update_profile: 'update', exit: 'exit',
};

export function newNodeId(def: FlowDefinition, type: FlowNodeType): string {
  const p = PREFIX[type];
  let i = 1;
  while (`${p}_${i}` in def.nodes) i++;
  return `${p}_${i}`;
}

export const NODE_TYPES: { type: FlowNodeType; label: string; help: string }[] = [
  { type: 'send_email', label: 'Send email', help: 'Send a template (passes preflight: consent, suppression, smart sending…)' },
  { type: 'delay', label: 'Delay', help: 'Wait a fixed time' },
  { type: 'wait_for_event', label: 'Wait for event', help: 'Branch on whether an event happens before a timeout' },
  { type: 'condition', label: 'Condition', help: 'Branch yes/no on a segment condition' },
  { type: 'split', label: 'Random split', help: 'A/B split by percentage' },
  { type: 'update_profile', label: 'Update profile', help: 'Set profile properties' },
  { type: 'exit', label: 'Exit', help: 'End the run here' },
];

export const TYPE_LABEL: Record<FlowNodeType, string> = Object.fromEntries(NODE_TYPES.map((t) => [t.type, t.label])) as Record<FlowNodeType, string>;

/** A new node whose primary outgoing pointer is `target` (so insertion keeps the rest of the flow connected). */
export function makeNode(type: FlowNodeType, target: string | null): FlowNode {
  switch (type) {
    case 'delay': return { type, duration: { amount: 1, unit: 'days' }, next: target };
    case 'wait_for_event': return { type, metric: 'Placed Order', timeout: { amount: 3, unit: 'days' }, onEvent: target, onTimeout: null };
    case 'condition': return { type, condition: { all: [{ type: 'event', metric: 'Placed Order', op: 'at_least', count: 1, withinDays: 30, humanOnly: true }] }, yes: target, no: null };
    case 'split': return { type, branches: [{ percent: 50, next: target }, { percent: 50, next: null }] };
    case 'send_email': return { type, templateId: '', subject: '', smartSendingHours: 16, next: target };
    case 'update_profile': return { type, set: { '': '' }, next: target };
    case 'exit': return { type };
  }
}

export function insertAt(def: FlowDefinition, p: Pointer, type: FlowNodeType): { def: FlowDefinition; id: string } {
  const id = newNodeId(def, type);
  const target = getPointer(def, p);
  const withNode = { ...def, nodes: { ...def.nodes, [id]: makeNode(type, target) } };
  return { def: setPointer(withNode, p, id), id };
}

// ---------- deletion ----------

export function reachableFrom(def: FlowDefinition, start: (string | null)[]): Set<string> {
  const seen = new Set<string>();
  const stack = start.filter((s): s is string => s !== null);
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || !def.nodes[id]) continue;
    seen.add(id);
    for (const e of edgesOf(def.nodes[id]!)) if (e.target) stack.push(e.target);
  }
  return seen;
}

/** Remove one node; everything pointing at it now points at `replacement` (default: its first successor). */
export function deleteReconnect(def: FlowDefinition, id: string): FlowDefinition {
  const n = def.nodes[id];
  if (!n) return def;
  const replacement = edgesOf(n)[0]?.target ?? null;
  const d = repoint(def, id, replacement === id ? null : replacement);
  const { [id]: _removed, ...rest } = d.nodes;
  return { ...d, nodes: rest };
}

/** Remove only this node; parents point to null and its successors become unreachable (kept for re-use). */
export function deleteOnly(def: FlowDefinition, id: string): FlowDefinition {
  const d = repoint(def, id, null);
  const { [id]: _removed, ...rest } = d.nodes;
  return { ...d, nodes: rest };
}

/** Remove the node and every descendant no longer reachable from the entry once it is gone. */
export function deleteSubtree(def: FlowDefinition, id: string): FlowDefinition {
  const n = def.nodes[id];
  if (!n) return def;
  const descendants = reachableFrom(def, [id]);
  const d = deleteOnly(def, id);
  const stillReachable = reachableFrom(d, [d.entry]);
  const nodes: Record<string, FlowNode> = {};
  for (const [k, v] of Object.entries(d.nodes)) if (!descendants.has(k) || stillReachable.has(k)) nodes[k] = v;
  return { ...d, nodes };
}

export const countDescendants = (def: FlowDefinition, id: string) => reachableFrom(def, [id]).size - 1;

// ---------- tree layout ----------

export type ChainItem =
  | { kind: 'node'; id: string; via: Pointer | null; branches: { edge: Edge; chain: ChainItem[] }[] }
  | { kind: 'ref'; id: string; via: Pointer | null }
  | { kind: 'end'; via: Pointer | null };

export interface FlowLayout { main: ChainItem[]; orphans: ChainItem[][]; order: string[] }

/**
 * Lays the DAG out as nested chains from the entry. A node reached a second time is rendered
 * as a reference ("continues at …") so each node appears once. Unreachable nodes are laid out separately.
 */
export function layoutFlow(def: FlowDefinition): FlowLayout {
  const visited = new Set<string>();
  const order: string[] = [];
  const chain = (start: string | null, via: Pointer | null): ChainItem[] => {
    const out: ChainItem[] = [];
    let cur = start;
    let v = via;
    for (;;) {
      if (cur === null || !def.nodes[cur]) { out.push({ kind: 'end', via: v }); return out; }
      if (visited.has(cur)) { out.push({ kind: 'ref', id: cur, via: v }); return out; }
      visited.add(cur);
      order.push(cur);
      const n: FlowNode = def.nodes[cur]!;
      if (n.type === 'exit') { out.push({ kind: 'node', id: cur, via: v, branches: [] }); return out; }
      if (isBranching(n)) {
        const id = cur;
        out.push({ kind: 'node', id, via: v, branches: edgesOf(n).map((e) => ({ edge: e, chain: chain(e.target, { from: id, key: e.key }) })) });
        return out;
      }
      out.push({ kind: 'node', id: cur, via: v, branches: [] });
      v = { from: cur, key: 'next' };
      cur = edgesOf(n)[0]!.target;
    }
  };
  const main = chain(def.entry, { from: null, key: 'entry' });
  const orphans: ChainItem[][] = [];
  // Roots first: orphan nodes with no orphan parent.
  const ids = Object.keys(def.nodes);
  const targeted = new Set(ids.flatMap((id) => edgesOf(def.nodes[id]!).map((e) => e.target)).filter(Boolean) as string[]);
  for (const id of [...ids.filter((i) => !targeted.has(i)), ...ids]) {
    if (!visited.has(id)) orphans.push(chain(id, null));
  }
  return { main, orphans, order };
}

// ---------- summaries ----------

export interface NameCtx { templates?: PickerItem[]; lists?: PickerItem[]; segments?: PickerItem[]; topics?: PickerItem[] }

export function durationText(d: Duration | undefined): string {
  if (!d) return '?';
  const unit = d.amount === 1 ? d.unit.replace(/s$/, '') : d.unit;
  return `${d.amount} ${unit}`;
}

const nameOf = (items: PickerItem[] | undefined, id: string) => items?.find((i) => i.id === id)?.name;

export function nodeSummary(n: FlowNode, ctx: NameCtx = {}): string {
  switch (n.type) {
    case 'delay': return `Wait ${durationText(n.duration)}`;
    case 'wait_for_event': return `Wait up to ${durationText(n.timeout)} for “${n.metric || '?'}”${n.where?.length ? ` (${n.where.length} filter${n.where.length > 1 ? 's' : ''})` : ''}`;
    case 'condition': return `If ${describeSegment(n.condition, ctx)}`;
    case 'split': return `Random split ${n.branches.map((b) => `${b.percent}%`).join(' / ')}`;
    case 'send_email': {
      const t = n.templateId ? nameOf(ctx.templates, n.templateId) ?? n.templateId : 'no template';
      const ss = n.smartSendingHours === 0 ? 'smart sending off' : `smart sending ${n.smartSendingHours ?? 16}h`;
      const topic = n.topicId ? nameOf(ctx.topics, n.topicId) ?? n.topicId : 'default topic';
      return `Send “${n.subject || 'Untitled'}” (${t}) · ${topic} · ${ss}`;
    }
    case 'update_profile': {
      const keys = Object.keys(n.set).filter(Boolean);
      return keys.length ? `Set ${keys.map((k) => `${k} = ${JSON.stringify(n.set[k])}`).join(', ')}` : 'Set nothing yet';
    }
    case 'exit': return 'Exit flow';
  }
}

export function triggerSummary(t: FlowTrigger | undefined, ctx: NameCtx = {}): string {
  if (!t) return '—';
  switch (t.type) {
    case 'event': return `When someone does “${t.metric || '?'}”${t.where?.length ? ` (${t.where.length} filter${t.where.length > 1 ? 's' : ''})` : ''}`;
    case 'segment_entered': return `When someone enters segment “${nameOf(ctx.segments, t.segmentId) ?? (t.segmentId || '?')}”`;
    case 'list_joined': return `When someone joins list “${nameOf(ctx.lists, t.listId) ?? (t.listId || '?')}”`;
    case 'api': return 'When triggered via the API';
  }
}

/** Client-side checks shown inline before the server validate call. */
export function localIssues(def: FlowDefinition): string[] {
  const out: string[] = [];
  if (def.trigger.type === 'event' && !def.trigger.metric.trim()) out.push('Trigger needs an event metric.');
  if (def.trigger.type === 'segment_entered' && !def.trigger.segmentId) out.push('Trigger needs a segment.');
  if (def.trigger.type === 'list_joined' && !def.trigger.listId) out.push('Trigger needs a list.');
  if (def.entry === null) out.push('The flow has no steps yet.');
  for (const [id, n] of Object.entries(def.nodes)) {
    if (n.type === 'split') {
      const sum = n.branches.reduce((s, b) => s + (Number(b.percent) || 0), 0);
      if (Math.abs(sum - 100) > 1e-9) out.push(`Split “${id}” percents sum to ${sum}, not 100.`);
    }
    if (n.type === 'send_email' && (!n.templateId || !n.subject.trim())) out.push(`Email “${id}” needs a template and subject.`);
    if (n.type === 'update_profile' && Object.keys(n.set).filter(Boolean).length === 0) out.push(`Update “${id}” sets nothing.`);
    if (n.type === 'wait_for_event' && !n.metric.trim()) out.push(`Wait “${id}” needs a metric.`);
  }
  return out;
}

export const BLANK_FLOW: FlowDefinition = {
  trigger: { type: 'event', metric: 'Started Checkout' },
  entry: null,
  nodes: {},
  reentry: { mode: 'window', windowHours: 24 * 7 },
};

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'flow';
