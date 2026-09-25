/**
 * Segment definition language.
 *
 * A segment is a boolean tree of conditions over a profile, its events, and its
 * list/segment memberships. The same definition is:
 *   - validated here (pure),
 *   - evaluated in memory here (used for flow conditions, simulation and tests),
 *   - compiled to SQL in @relay/db (used for bulk membership computation).
 * Both evaluators must agree; tests in both packages share fixtures.
 */
import { invalid } from './errors.js';

export type FieldOp =
  | 'eq' | 'neq' | 'contains' | 'not_contains' | 'starts_with'
  | 'gt' | 'gte' | 'lt' | 'lte'
  | 'exists' | 'not_exists'
  | 'in' | 'not_in'
  | 'within_last_days' | 'more_than_days_ago';

export type Scalar = string | number | boolean | null;

/** Built-in profile columns. Anything else must be addressed as `properties.<key>`. */
export const PROFILE_FIELDS = [
  'email', 'phone', 'external_id', 'first_name', 'last_name',
  'email_consent', 'created_at', 'updated_at', 'timezone', 'country',
] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

export interface PropertyFilter { key: string; op: FieldOp; value?: Scalar | Scalar[] }

export interface ProfileCondition {
  type: 'profile';
  /** A built-in field, or `properties.<key>` for custom properties. */
  field: string;
  op: FieldOp;
  value?: Scalar | Scalar[];
}

export interface EventCondition {
  type: 'event';
  metric: string;
  /** How many matching events. `none` = zero occurrences. */
  op: 'at_least' | 'at_most' | 'exactly' | 'none';
  count?: number;
  withinDays?: number;
  where?: PropertyFilter[];
  /**
   * Exclude machine opens (Apple MPP etc.) and bot clicks. Default true.
   * Engagement built on raw opens/clicks is the root of inflated metrics.
   */
  humanOnly?: boolean;
}

export interface MembershipCondition { type: 'list' | 'segment'; id: string; in: boolean }

export type SegmentCondition = ProfileCondition | EventCondition | MembershipCondition;
export type SegmentNode = SegmentCondition | SegmentGroup;
export type SegmentGroup = { all: SegmentNode[] } | { any: SegmentNode[] } | { not: SegmentNode };

export const isGroup = (n: SegmentNode): n is SegmentGroup =>
  'all' in n || 'any' in n || 'not' in n;

// ---------- validation ----------

const MAX_DEPTH = 6;
const MAX_CONDITIONS = 50;
const PROP_KEY = /^[A-Za-z0-9_$][A-Za-z0-9_ .$-]{0,127}$/;

export function validateSegment(root: unknown): SegmentGroup {
  let count = 0;
  const visit = (n: any, depth: number, path: string): void => {
    if (depth > MAX_DEPTH) throw invalid(`Segment nesting deeper than ${MAX_DEPTH} at ${path}`);
    if (!n || typeof n !== 'object') throw invalid(`Invalid node at ${path}`);
    if ('all' in n || 'any' in n) {
      const arr = n.all ?? n.any;
      if (!Array.isArray(arr) || arr.length === 0) throw invalid(`Empty group at ${path}`);
      arr.forEach((c: unknown, i: number) => visit(c, depth + 1, `${path}.${'all' in n ? 'all' : 'any'}[${i}]`));
      return;
    }
    if ('not' in n) return visit(n.not, depth + 1, `${path}.not`);
    if (++count > MAX_CONDITIONS) throw invalid(`More than ${MAX_CONDITIONS} conditions`);
    switch (n.type) {
      case 'profile': {
        const ok = (PROFILE_FIELDS as readonly string[]).includes(n.field) ||
          (typeof n.field === 'string' && n.field.startsWith('properties.') && PROP_KEY.test(n.field.slice(11)));
        if (!ok) throw invalid(`Unknown profile field "${n.field}" at ${path}`);
        checkOp(n.op, n.value, path);
        return;
      }
      case 'event': {
        if (typeof n.metric !== 'string' || !n.metric.trim()) throw invalid(`Event condition needs a metric at ${path}`);
        if (!['at_least', 'at_most', 'exactly', 'none'].includes(n.op)) throw invalid(`Bad event op at ${path}`);
        if (n.op !== 'none' && !(Number.isInteger(n.count) && n.count >= 0)) throw invalid(`Event condition needs integer count at ${path}`);
        if (n.withinDays !== undefined && !(n.withinDays > 0 && n.withinDays <= 3650)) throw invalid(`withinDays out of range at ${path}`);
        for (const f of n.where ?? []) {
          if (!PROP_KEY.test(f.key)) throw invalid(`Bad property key at ${path}`);
          checkOp(f.op, f.value, path);
        }
        return;
      }
      case 'list':
      case 'segment':
        if (typeof n.id !== 'string' || typeof n.in !== 'boolean') throw invalid(`Bad membership condition at ${path}`);
        return;
      default:
        throw invalid(`Unknown condition type at ${path}`);
    }
  };
  visit(root, 0, '$');
  if (!isGroup(root as SegmentNode)) throw invalid('Segment root must be a group ({all}, {any} or {not})');
  return root as SegmentGroup;
}

function checkOp(op: FieldOp, value: unknown, path: string) {
  const needsNothing = op === 'exists' || op === 'not_exists';
  const needsArray = op === 'in' || op === 'not_in';
  const needsNumber = op === 'within_last_days' || op === 'more_than_days_ago';
  const known: FieldOp[] = ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'gt', 'gte', 'lt', 'lte',
    'exists', 'not_exists', 'in', 'not_in', 'within_last_days', 'more_than_days_ago'];
  if (!known.includes(op)) throw invalid(`Unknown operator "${op}" at ${path}`);
  if (needsNothing) return;
  if (needsArray && !Array.isArray(value)) throw invalid(`Operator ${op} needs an array at ${path}`);
  if (needsNumber && typeof value !== 'number') throw invalid(`Operator ${op} needs a number of days at ${path}`);
  if (!needsArray && !needsNumber && value === undefined) throw invalid(`Operator ${op} needs a value at ${path}`);
}

/** Time-relative segments change membership with the clock alone and need periodic re-evaluation. */
export function isTimeRelative(n: SegmentNode): boolean {
  if ('all' in n) return n.all.some(isTimeRelative);
  if ('any' in n) return n.any.some(isTimeRelative);
  if ('not' in n) return isTimeRelative(n.not);
  if (n.type === 'event') return n.withinDays !== undefined;
  if (n.type === 'profile') return n.op === 'within_last_days' || n.op === 'more_than_days_ago';
  return false;
}

/** Segment/list ids this definition depends on (for dependency ordering and cycle checks). */
export function dependencies(n: SegmentNode, out = new Set<string>()): Set<string> {
  if ('all' in n) n.all.forEach((c) => dependencies(c, out));
  else if ('any' in n) n.any.forEach((c) => dependencies(c, out));
  else if ('not' in n) dependencies(n.not, out);
  else if (n.type === 'segment') out.add(n.id);
  return out;
}

// ---------- in-memory evaluation ----------

export interface EvalEvent {
  metric: string;
  occurredAt: Date;
  properties: Record<string, unknown>;
  /** Machine open (MPP) or bot click. */
  isMachine?: boolean;
}

export interface EvalProfile {
  fields: Partial<Record<ProfileField, unknown>>;
  properties: Record<string, unknown>;
  events: EvalEvent[];
  lists: Set<string>;
  segments: Set<string>;
}

export function evaluate(n: SegmentNode, p: EvalProfile, now = new Date()): boolean {
  if ('all' in n) return n.all.every((c) => evaluate(c, p, now));
  if ('any' in n) return n.any.some((c) => evaluate(c, p, now));
  if ('not' in n) return !evaluate(n.not, p, now);
  switch (n.type) {
    case 'profile': {
      const v = n.field.startsWith('properties.')
        ? p.properties[n.field.slice(11)]
        : p.fields[n.field as ProfileField];
      return matchValue(v, n.op, n.value, now);
    }
    case 'event': {
      const since = n.withinDays !== undefined ? now.getTime() - n.withinDays * 86_400_000 : -Infinity;
      const humanOnly = n.humanOnly ?? true;
      const c = p.events.filter((e) =>
        e.metric === n.metric &&
        e.occurredAt.getTime() >= since &&
        !(humanOnly && e.isMachine) &&
        (n.where ?? []).every((f) => matchValue(e.properties[f.key], f.op, f.value, now)),
      ).length;
      switch (n.op) {
        case 'none': return c === 0;
        case 'at_least': return c >= (n.count ?? 1);
        case 'at_most': return c <= (n.count ?? 0);
        case 'exactly': return c === n.count;
      }
      return false;
    }
    case 'list': return p.lists.has(n.id) === n.in;
    case 'segment': return p.segments.has(n.id) === n.in;
  }
}

export function matchValue(v: unknown, op: FieldOp, target: unknown, now: Date): boolean {
  const present = v !== undefined && v !== null && v !== '';
  switch (op) {
    case 'exists': return present;
    case 'not_exists': return !present;
    case 'eq': return present && norm(v) === norm(target);
    case 'neq': return !present || norm(v) !== norm(target);
    case 'contains': return present && String(v).toLowerCase().includes(String(target).toLowerCase());
    case 'not_contains': return !present || !String(v).toLowerCase().includes(String(target).toLowerCase());
    case 'starts_with': return present && String(v).toLowerCase().startsWith(String(target).toLowerCase());
    case 'in': return present && (target as unknown[]).map(norm).includes(norm(v));
    case 'not_in': return !present || !(target as unknown[]).map(norm).includes(norm(v));
    case 'gt': case 'gte': case 'lt': case 'lte': {
      if (!present) return false;
      // Same rule as the SQL compiler: a numeric target compares numerically, anything else as a timestamp.
      const numeric = isNumeric(target);
      const a = numeric ? toNumber(v) : toTime(v), b = numeric ? toNumber(target) : toTime(target);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
    }
    case 'within_last_days': case 'more_than_days_ago': {
      if (!present) return false;
      const t = toTime(v);
      if (Number.isNaN(t)) return false;
      const cutoff = now.getTime() - (target as number) * 86_400_000;
      return op === 'within_last_days' ? t >= cutoff : t < cutoff;
    }
  }
}

/** Text equality after trim + lowercase, like the SQL compiler (so 5 == "5" and true == "true"). */
const norm = (v: unknown) => String(v).trim().toLowerCase();
const isNumeric = (v: unknown) =>
  typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)));
function toNumber(v: unknown): number {
  return isNumeric(v) ? Number(v) : NaN;
}
/** ISO-8601 strings and Dates compare by epoch; anything else is not a timestamp. */
function toTime(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v.trim())) return new Date(v.trim()).getTime();
  return NaN;
}
