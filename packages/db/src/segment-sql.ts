/**
 * Compiles the segment DSL (see @relay/core segment.ts) into a parameterized SQL predicate over
 * `profiles p`. Semantics must match core `evaluate()`; shared fixtures test both.
 * All user values are bound parameters — never interpolated.
 */
import { type SegmentNode, type FieldOp, type PropertyFilter, PROFILE_FIELDS, invalid } from '@relay/core';

export interface Compiled { sql: string; params: unknown[] }

export function compileSegment(root: SegmentNode, startIndex = 1): Compiled {
  const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${startIndex + params.length - 1}`; };

  const field = (f: string): { expr: string; json: boolean } => {
    if ((PROFILE_FIELDS as readonly string[]).includes(f)) return { expr: `p.${f}`, json: false };
    if (f.startsWith('properties.')) return { expr: `(p.properties ->> ${p(f.slice(11))})`, json: true };
    throw invalid(`Unknown field ${f}`);
  };

  const cmp = (expr: string, op: FieldOp, value: unknown): string => {
    const present = `(${expr} IS NOT NULL AND ${expr}::text <> '')`;
    const txt = `lower(trim(${expr}::text))`;
    const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : String(v));
    switch (op) {
      case 'exists': return present;
      case 'not_exists': return `NOT ${present}`;
      case 'eq': return `(${present} AND ${txt} = ${p(norm(value))})`;
      case 'neq': return `(NOT ${present} OR ${txt} <> ${p(norm(value))})`;
      case 'contains': return `(${present} AND position(${p(String(value).toLowerCase())} in lower(${expr}::text)) > 0)`;
      case 'not_contains': return `(NOT ${present} OR position(${p(String(value).toLowerCase())} in lower(${expr}::text)) = 0)`;
      case 'starts_with': return `(${present} AND starts_with(lower(${expr}::text), ${p(String(value).toLowerCase())}))`;
      case 'in': return `(${present} AND ${txt} = ANY(${p((value as unknown[]).map(norm))}::text[]))`;
      case 'not_in': return `(NOT ${present} OR ${txt} <> ALL(${p((value as unknown[]).map(norm))}::text[]))`;
      case 'gt': case 'gte': case 'lt': case 'lte': {
        const o = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
        // Numeric if both sides parse as numbers; otherwise compare as timestamps.
        // COALESCE: an unparseable value is "no match" (false), never NULL — NULL would leak through NOT.
        if (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)))) {
          return `(${present} AND COALESCE(relay_try_numeric(${expr}::text) ${o} ${p(Number(value))}, false))`;
        }
        return `(${present} AND COALESCE(relay_try_timestamptz(${expr}::text) ${o} relay_try_timestamptz(${p(String(value))}), false))`;
      }
      // Days are exact 24h spans (as in core evaluate()), not calendar days, and may be fractional.
      case 'within_last_days':
        return `(${present} AND COALESCE(relay_try_timestamptz(${expr}::text) >= now() - make_interval(secs => ${p(value)}::float8 * 86400), false))`;
      case 'more_than_days_ago':
        return `(${present} AND COALESCE(relay_try_timestamptz(${expr}::text) < now() - make_interval(secs => ${p(value)}::float8 * 86400), false))`;
    }
  };

  const propFilters = (fs: PropertyFilter[] | undefined) =>
    (fs ?? []).map((f) => cmp(`(e.properties ->> ${p(f.key)})`, f.op, f.value)).join(' AND ');

  const visit = (n: SegmentNode): string => {
    if ('all' in n) return `(${n.all.map(visit).join(' AND ')})`;
    if ('any' in n) return `(${n.any.map(visit).join(' OR ')})`;
    if ('not' in n) return `(NOT ${visit(n.not)})`;
    switch (n.type) {
      case 'profile': {
        const f = field(n.field);
        return cmp(f.expr, n.op, n.value);
      }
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
      case 'list':
        return `(${n.in ? '' : 'NOT '}EXISTS (SELECT 1 FROM list_members lm WHERE lm.list_id = ${p(n.id)}::uuid AND lm.profile_id = p.id))`;
      case 'segment':
        return `(${n.in ? '' : 'NOT '}EXISTS (SELECT 1 FROM segment_members sm WHERE sm.segment_id = ${p(n.id)}::uuid AND sm.profile_id = p.id))`;
    }
  };

  return { sql: visit(root), params };
}
