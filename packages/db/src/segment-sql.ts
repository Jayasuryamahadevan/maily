/**
 * Compiles the segment DSL (see @relay/core segment.ts) into a parameterized SQL predicate over
 * `profiles p`. Semantics must match core `evaluate()`; shared fixtures test both.
 * All user values are bound parameters — never interpolated.
 */
import {
  type SegmentNode, type FieldOp, type PropertyFilter, PROFILE_FIELDS, invalid, isUuid, normText, segmentNumber, segmentTime,
} from '@relay/core';

export interface Compiled { sql: string; params: unknown[] }

/**
 * A value to compare: `text` is its text form; `json` (custom/event properties) lets the value
 * grammar distinguish JSON numbers and exclude objects/arrays; `ts` is a native timestamptz column.
 */
interface Operand { text: string; json?: string; ts?: string }

const TIMESTAMP_FIELDS = new Set(['created_at', 'updated_at']);

export function compileSegment(root: SegmentNode, startIndex = 1): Compiled {
  const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${startIndex + params.length - 1}`; };

  const field = (f: string): Operand => {
    if ((PROFILE_FIELDS as readonly string[]).includes(f)) {
      return TIMESTAMP_FIELDS.has(f) ? { text: `p.${f}::text`, ts: `p.${f}` } : { text: `p.${f}::text` };
    }
    if (f.startsWith('properties.')) return prop('p.properties', f.slice(11));
    throw invalid(`Unknown field ${f}`);
  };
  const prop = (col: string, key: string): Operand => {
    const k = p(key);
    return { text: `(${col} ->> ${k})`, json: `(${col} -> ${k})` };
  };

  // Implements the value grammar documented in @relay/core segment.ts; every predicate below is
  // TRUE/FALSE, never NULL, so NOT over it behaves exactly like the in-memory evaluator.
  // `operand` is a thunk: it binds the property key, so it must only run once the predicate is known
  // to reference it (a bound-but-unreferenced parameter breaks the statement).
  const cmp = (operand: () => Operand, op: FieldOp, value: unknown): string => {
    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      if (Number.isNaN(segmentNumber(value)) && Number.isNaN(segmentTime(value))) return 'FALSE';
    }
    const v = operand();
    const present = `(${v.text} IS NOT NULL AND ${v.text} <> '')`;
    // Objects/arrays exist but never compare.
    const comparable = v.json ? `(${present} AND jsonb_typeof(${v.json}) IN ('string', 'number', 'boolean'))` : present;
    const txt = `lower(trim(${v.text}))`;
    const lowerText = `lower(${v.text})`;
    // eq for one target: normalized text, or numerically when the value is a JSON number and the target numeric.
    const same = (targets: unknown[]): string => {
      const alts = [targets.length === 1 ? `${txt} = ${p(normText(targets[0]))}` : `${txt} = ANY(${p(targets.map(normText))}::text[])`];
      const nums = targets.map(segmentNumber).filter((n) => !Number.isNaN(n));
      if (v.json && nums.length) {
        const rhs = nums.length === 1 ? `${p(nums[0])}::float8` : `ANY(${p(nums)}::float8[])`;
        alts.push(`(jsonb_typeof(${v.json}) = 'number' AND COALESCE(relay_seg_number(${v.text}) = ${rhs}, false))`);
      }
      return `(${alts.join(' OR ')})`;
    };
    const time = v.ts ? `date_trunc('milliseconds', ${v.ts})` : `relay_seg_time(${v.text})`;
    switch (op) {
      case 'exists': return present;
      case 'not_exists': return `(NOT ${present})`;
      case 'eq': return `(${comparable} AND ${same([value])})`;
      case 'neq': return `(NOT (${comparable} AND ${same([value])}))`;
      case 'in': return `(${comparable} AND ${same(value as unknown[])})`;
      case 'not_in': return `(NOT (${comparable} AND ${same(value as unknown[])}))`;
      case 'contains': return `(${comparable} AND position(${p(String(value).toLowerCase())} in ${lowerText}) > 0)`;
      case 'not_contains': return `(NOT (${comparable} AND position(${p(String(value).toLowerCase())} in ${lowerText}) > 0))`;
      case 'starts_with': return `(${comparable} AND starts_with(${lowerText}, ${p(String(value).toLowerCase())}))`;
      case 'gt': case 'gte': case 'lt': case 'lte': {
        const o = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
        // A numeric target compares numerically, anything else as a timestamp. The target is parsed
        // here with the same grammar; an unparseable target matched nothing above (and bound nothing).
        const n = segmentNumber(value);
        if (!Number.isNaN(n)) return `(${comparable} AND COALESCE(relay_seg_number(${v.text}) ${o} ${p(n)}::float8, false))`;
        return `(${comparable} AND COALESCE(${time} ${o} ${p(new Date(segmentTime(value)).toISOString())}::timestamptz, false))`;
      }
      // Days are exact 24h spans (as in core evaluate()), not calendar days, and may be fractional.
      case 'within_last_days':
        return `(${comparable} AND COALESCE(${time} >= now() - make_interval(secs => ${p(value)}::float8 * 86400), false))`;
      case 'more_than_days_ago':
        return `(${comparable} AND COALESCE(${time} < now() - make_interval(secs => ${p(value)}::float8 * 86400), false))`;
    }
  };

  const propFilters = (fs: PropertyFilter[] | undefined) =>
    (fs ?? []).map((f) => cmp(() => prop('e.properties', f.key), f.op, f.value)).join(' AND ');

  const visit = (n: SegmentNode): string => {
    if ('all' in n) return `(${n.all.map(visit).join(' AND ')})`;
    if ('any' in n) return `(${n.any.map(visit).join(' OR ')})`;
    if ('not' in n) return `(NOT ${visit(n.not)})`;
    switch (n.type) {
      case 'profile':
        return cmp(() => field(n.field), n.op, n.value);
      case 'event': {
        // Decide before binding anything: parameters pushed but never referenced break the statement.
        if (n.op === 'at_least' && (n.count ?? 1) === 0) return 'TRUE';
        const conds = [`e.brand_id = p.brand_id`, `e.profile_id = p.id`, `e.metric = ${p(n.metric)}`];
        if (n.withinDays !== undefined) conds.push(`e.occurred_at >= now() - make_interval(secs => ${p(n.withinDays)}::float8 * 86400)`);
        if (n.humanOnly ?? true) conds.push(`NOT e.is_machine`);
        const pf = propFilters(n.where);
        if (pf) conds.push(pf);
        const where = conds.join(' AND ');
        if (n.op === 'none') return `(NOT EXISTS (SELECT 1 FROM events e WHERE ${where}))`;
        if (n.op === 'at_least' && (n.count ?? 1) === 1) return `(EXISTS (SELECT 1 FROM events e WHERE ${where}))`;
        const o = n.op === 'at_least' ? '>=' : n.op === 'at_most' ? '<=' : '=';
        return `((SELECT count(*) FROM events e WHERE ${where}) ${o} ${p(n.count)})`;
      }
      // A non-uuid id (legacy stored definitions predating validation) has no members — exactly what
      // the in-memory evaluator concludes — instead of a ::uuid cast error aborting the evaluation.
      case 'list':
        if (!isUuid(n.id)) return n.in ? 'FALSE' : 'TRUE';
        return `(${n.in ? '' : 'NOT '}EXISTS (SELECT 1 FROM list_members lm WHERE lm.list_id = ${p(n.id)}::uuid AND lm.profile_id = p.id))`;
      case 'segment':
        if (!isUuid(n.id)) return n.in ? 'FALSE' : 'TRUE';
        return `(${n.in ? '' : 'NOT '}EXISTS (SELECT 1 FROM segment_members sm WHERE sm.segment_id = ${p(n.id)}::uuid AND sm.profile_id = p.id))`;
    }
  };

  return { sql: visit(root), params };
}
