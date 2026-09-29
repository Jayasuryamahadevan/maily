import { describe, expect, it } from 'vitest';
import {
  dependencies, evaluate, isTimeRelative, isUuid, matchValue, segmentNumber, segmentTime, validateSegment,
  type EvalProfile, type SegmentGroup, type SegmentNode,
} from './segment.js';
import { RelayError } from './errors.js';
import { SEGMENT_CASES, toEvalProfile } from './fixtures/segment-cases.js';

const NOW = new Date('2026-09-25T12:00:00Z');
const L1 = '11111111-1111-4111-8111-111111111111';
const S1 = '22222222-2222-4222-8222-222222222222';
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

const profile = (o: Partial<EvalProfile> = {}): EvalProfile => ({
  fields: {}, properties: {}, events: [], lists: new Set(), segments: new Set(), ...o,
});
const cond = (field: string, op: string, value?: unknown): SegmentGroup =>
  ({ all: [{ type: 'profile', field, op, value } as SegmentNode] });

const rejects = (def: unknown, msg: RegExp) => {
  let err: unknown;
  try { validateSegment(def); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(RelayError);
  expect((err as RelayError).code).toBe('invalid_request');
  expect((err as Error).message).toMatch(msg);
};

describe('validateSegment', () => {
  it('accepts a well-formed nested definition', () => {
    const def = {
      all: [
        { type: 'profile', field: 'email', op: 'contains', value: '@' },
        { type: 'profile', field: 'properties.lifetime_value', op: 'gt', value: 10 },
        { any: [{ type: 'list', id: L1, in: true }, { not: { type: 'segment', id: S1.toUpperCase(), in: true } }] },
        { type: 'event', metric: 'Placed Order', op: 'at_least', count: 2, withinDays: 30, where: [{ key: 'value', op: 'gte', value: 5 }] },
        { type: 'event', metric: 'Opened Email', op: 'none' },
        { type: 'profile', field: 'first_name', op: 'exists' },
        { type: 'profile', field: 'created_at', op: 'within_last_days', value: 7 },
        { type: 'profile', field: 'country', op: 'in', value: ['US'] },
      ],
    };
    expect(validateSegment(def)).toBe(def);
  });

  it('accepts depth 6 and rejects depth 7', () => {
    const nest = (levels: number): unknown => {
      let n: unknown = { type: 'profile', field: 'email', op: 'exists' };
      for (let i = 0; i < levels; i++) n = { all: [n] };
      return n;
    };
    expect(() => validateSegment(nest(6))).not.toThrow();
    rejects(nest(7), /deeper than 6/);
    rejects({ not: { not: { not: { not: { not: { not: { not: { type: 'list', id: L1, in: true } } } } } } } }, /deeper/);
  });

  it('rejects more than 50 conditions', () => {
    const c = { type: 'profile', field: 'email', op: 'exists' };
    expect(() => validateSegment({ all: Array(50).fill(c) })).not.toThrow();
    rejects({ all: Array(51).fill(c) }, /More than 50/);
  });

  it('rejects unknown fields and bad property keys', () => {
    rejects(cond('password_hash', 'exists'), /Unknown profile field/);
    rejects(cond('properties.', 'exists'), /Unknown profile field/);
    rejects(cond("properties.x'); DROP TABLE p; --", 'exists'), /Unknown profile field/);
    rejects({ all: [{ type: 'profile', field: 42, op: 'exists' }] }, /Unknown profile field/);
    expect(() => validateSegment(cond('properties.weird key.with-dots$', 'exists'))).not.toThrow();
  });

  it('rejects operators without the value they need', () => {
    rejects(cond('email', 'eq'), /needs a value/);
    rejects(cond('country', 'in', 'US'), /needs an array/);
    rejects(cond('country', 'not_in'), /needs an array/);
    rejects(cond('created_at', 'within_last_days', '7'), /needs a number/);
    rejects(cond('created_at', 'more_than_days_ago'), /needs a number/);
    rejects(cond('email', 'like', 'x'), /Unknown operator/);
    expect(() => validateSegment(cond('email', 'exists'))).not.toThrow();
    expect(() => validateSegment(cond('email', 'eq', null))).not.toThrow();
  });

  it('rejects empty groups, non-group roots and junk nodes', () => {
    rejects({ all: [] }, /Empty group/);
    rejects({ any: [] }, /Empty group/);
    rejects({ all: [{ any: [] }] }, /Empty group at \$\.all\[0\]/);
    rejects({ all: 'x' }, /Empty group/);
    rejects({ type: 'profile', field: 'email', op: 'exists' }, /root must be a group/);
    rejects(null, /Invalid node/);
    rejects({ all: [null] }, /Invalid node/);
    rejects({ all: [{ type: 'magic' }] }, /Unknown condition type/);
  });

  it('rejects malformed event and membership conditions', () => {
    rejects({ all: [{ type: 'event', metric: ' ', op: 'none' }] }, /needs a metric/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'more_than', count: 1 }] }, /Bad event op/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'at_least' }] }, /integer count/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'at_least', count: 1.5 }] }, /integer count/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'exactly', count: -1 }] }, /integer count/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'none', withinDays: 0 }] }, /withinDays/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'none', withinDays: 3651 }] }, /withinDays/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'none', where: [{ key: 'a;b', op: 'exists' }] }] }, /Bad property key/);
    rejects({ all: [{ type: 'event', metric: 'X', op: 'none', where: [{ key: 'a', op: 'in', value: 1 }] }] }, /needs an array/);
    rejects({ all: [{ type: 'list', id: 1, in: true }] }, /Bad membership/);
    rejects({ all: [{ type: 'segment', id: S1, in: 'yes' }] }, /Bad membership/);
  });

  it('requires uuid list and segment ids (a bad id used to abort SQL evaluation of every segment)', () => {
    rejects({ all: [{ type: 'list', id: 'l1', in: true }] }, /must be a uuid/);
    rejects({ all: [{ type: 'segment', id: `${S1}x`, in: false }] }, /must be a uuid/);
    rejects({ all: [{ type: 'list', id: "x'::uuid OR TRUE", in: true }] }, /must be a uuid/);
    rejects({ all: [{ type: 'segment', id: '', in: true }] }, /must be a uuid/);
    expect(isUuid(L1)).toBe(true);
    expect(isUuid(S1.toUpperCase())).toBe(true);
  });
});

describe('isTimeRelative', () => {
  it('detects time-relative conditions anywhere in the tree', () => {
    expect(isTimeRelative(cond('email', 'exists'))).toBe(false);
    expect(isTimeRelative(cond('created_at', 'within_last_days', 3))).toBe(true);
    expect(isTimeRelative(cond('created_at', 'more_than_days_ago', 3))).toBe(true);
    expect(isTimeRelative(cond('created_at', 'gt', '2026-01-01'))).toBe(false);
    expect(isTimeRelative({ any: [{ type: 'list', id: 'l', in: true }, { not: { type: 'event', metric: 'X', op: 'none', withinDays: 5 } }] })).toBe(true);
    expect(isTimeRelative({ all: [{ type: 'event', metric: 'X', op: 'none' }] })).toBe(false);
  });
});

describe('dependencies', () => {
  it('collects segment ids only (lists are not segment dependencies)', () => {
    const d = dependencies({
      all: [
        { type: 'segment', id: 's1', in: true },
        { any: [{ type: 'segment', id: 's2', in: false }, { not: { type: 'segment', id: 's1', in: true } }] },
        { type: 'list', id: 'l1', in: true },
      ],
    });
    expect([...d].sort()).toEqual(['s1', 's2']);
    expect(dependencies(cond('email', 'exists')).size).toBe(0);
  });
});

describe('matchValue', () => {
  const m = (v: unknown, op: string, t?: unknown) => matchValue(v, op as never, t, NOW);

  it('treats undefined, null and empty string as missing', () => {
    for (const v of [undefined, null, '']) {
      expect(m(v, 'exists')).toBe(false);
      expect(m(v, 'not_exists')).toBe(true);
      expect(m(v, 'eq', '')).toBe(false);
      expect(m(v, 'contains', '')).toBe(false);
      expect(m(v, 'starts_with', '')).toBe(false);
      expect(m(v, 'in', [''])).toBe(false);
      expect(m(v, 'gt', 0)).toBe(false);
      expect(m(v, 'lte', 0)).toBe(false);
      expect(m(v, 'within_last_days', 1)).toBe(false);
      expect(m(v, 'more_than_days_ago', 1)).toBe(false);
      // Negative operators are true when the value is missing.
      expect(m(v, 'neq', 'x')).toBe(true);
      expect(m(v, 'not_contains', 'x')).toBe(true);
      expect(m(v, 'not_in', ['x'])).toBe(true);
    }
    expect(m(0, 'exists')).toBe(true);
    expect(m(false, 'exists')).toBe(true);
    expect(m(' ', 'exists')).toBe(true);
  });

  it('eq/neq/in/not_in compare trimmed, case-insensitive text', () => {
    expect(m(' Gold ', 'eq', 'gold')).toBe(true);
    expect(m('Gold', 'eq', ' GOLD')).toBe(true);
    expect(m('Gold', 'neq', 'gold')).toBe(false);
    expect(m('Silver', 'neq', 'gold')).toBe(true);
    expect(m(5, 'eq', '5')).toBe(true);
    expect(m('5', 'eq', 5)).toBe(true);
    expect(m(true, 'eq', 'true')).toBe(true);
    expect(m(false, 'eq', true)).toBe(false);
    expect(m('US', 'in', ['ca', ' us'])).toBe(true);
    expect(m('MX', 'in', ['ca', 'us'])).toBe(false);
    expect(m(1, 'in', ['1', 2])).toBe(true);
    expect(m('US', 'not_in', ['us'])).toBe(false);
    expect(m('MX', 'not_in', ['us'])).toBe(true);
    expect(m('x', 'in', [])).toBe(false);
    expect(m('x', 'not_in', [])).toBe(true);
  });

  it('contains/not_contains/starts_with are case-insensitive substring tests', () => {
    expect(m('Hello World', 'contains', 'WORLD')).toBe(true);
    expect(m('Hello World', 'contains', 'mars')).toBe(false);
    expect(m('Hello World', 'not_contains', 'world')).toBe(false);
    expect(m('Hello World', 'not_contains', 'mars')).toBe(true);
    expect(m('Hello World', 'starts_with', 'hello')).toBe(true);
    expect(m('Hello World', 'starts_with', 'world')).toBe(false);
    expect(m(12345, 'contains', 234)).toBe(true);
  });

  it('gt/gte/lt/lte compare numbers, numeric strings and dates', () => {
    expect(m(10, 'gt', 5)).toBe(true);
    expect(m('10', 'gt', 5)).toBe(true);
    expect(m('10', 'gt', '9')).toBe(true); // numeric, not lexicographic
    expect(m(' 10 ', 'gte', 10)).toBe(true);
    expect(m(5, 'gte', 5)).toBe(true);
    expect(m(5, 'gt', 5)).toBe(false);
    expect(m(5, 'lt', 5)).toBe(false);
    expect(m(5, 'lte', '5.0')).toBe(true);
    expect(m(-1.5, 'lt', 0)).toBe(true);
    expect(m('abc', 'gt', 1)).toBe(false);
    expect(m(true, 'gt', 0)).toBe(false);
    expect(m('2026-09-01', 'gt', '2026-08-31')).toBe(true);
    expect(m('2026-09-01T00:00:00Z', 'lt', '2026-09-01T00:00:01Z')).toBe(true);
    expect(m(new Date('2026-09-01T00:00:00Z'), 'gte', '2026-09-01')).toBe(true);
    expect(m('2026-09-01', 'lte', '2026-09-01T00:00:00Z')).toBe(true);
    // A numeric target never matches a date, and a date target never matches a number.
    expect(m('2026-09-01', 'gt', 5)).toBe(false);
    expect(m(5, 'lt', '2026-09-01')).toBe(false);
    expect(m('not a date', 'lt', '2026-09-01')).toBe(false);
    expect(m('2026-13-45', 'lt', '2030-01-01')).toBe(false);
    expect(m('2026-09-01', 'lt', 'garbage')).toBe(false);
  });

  it('within_last_days / more_than_days_ago use exact 24h days relative to now', () => {
    expect(m(ago(2).toISOString(), 'within_last_days', 3)).toBe(true);
    expect(m(ago(4).toISOString(), 'within_last_days', 3)).toBe(false);
    expect(m(ago(3), 'within_last_days', 3)).toBe(true); // boundary inclusive
    expect(m(ago(3), 'more_than_days_ago', 3)).toBe(false);
    expect(m(ago(3.0001), 'more_than_days_ago', 3)).toBe(true);
    expect(m(ago(0.4).toISOString(), 'within_last_days', 0.5)).toBe(true);
    expect(m('not a date', 'within_last_days', 3)).toBe(false);
    expect(m(NOW.getTime(), 'within_last_days', 3)).toBe(false); // epoch numbers are not timestamps
  });
});

describe('value grammar (shared with the SQL helpers in migration 0019)', () => {
  it('parses only the documented number grammar', () => {
    for (const [v, n] of [['5', 5], [' -1.5 ', -1.5], ['+2', 2], ['.5', 0.5], ['5.', 5], ['1e3', 1000], ['1E-2', 0.01], [7, 7]] as const) {
      expect(segmentNumber(v)).toBe(n);
    }
    for (const v of ['NaN', 'Infinity', '-Infinity', '0x10', '1_000', '0b1', '', ' ', '1e400', '1e-400', '\t5', '5 5', true, null, {}, NaN, Infinity]) {
      expect(segmentNumber(v)).toBeNaN();
    }
    expect(segmentNumber('0e5')).toBe(0);
  });

  it('parses only ISO-8601 timestamps, offset-less as UTC, at millisecond precision', () => {
    const t = (s: string) => new Date(s).getTime();
    expect(segmentTime('2026-01-15')).toBe(t('2026-01-15T00:00:00Z'));
    expect(segmentTime('2026-01-15T10:00')).toBe(t('2026-01-15T10:00:00Z'));
    expect(segmentTime('2026-01-15 10:00:00')).toBe(t('2026-01-15T10:00:00Z'));
    expect(segmentTime('2026-01-15T10:00:00+05:30')).toBe(t('2026-01-15T04:30:00Z'));
    expect(segmentTime('2026-01-15T10:00:00-0200')).toBe(t('2026-01-15T12:00:00Z'));
    expect(segmentTime('2026-01-15T10:00:00+01')).toBe(t('2026-01-15T09:00:00Z'));
    expect(segmentTime('2026-01-15T10:00:00.1239Z')).toBe(t('2026-01-15T10:00:00.123Z'));
    expect(segmentTime('2024-02-29')).toBe(t('2024-02-29T00:00:00Z'));
    expect(segmentTime(new Date(5))).toBe(5);
    for (const v of ['yesterday', 'now', 'epoch', 'today', '01/15/2026', 'Jan 15 2026', '2026-02-30', '2025-02-29', '2026-13-01',
      '2026-01-15Z', '2026-01-15T24:00', '2026-01-15T10:60', '0999-01-01', '2026-1-5', '20260115', '2026-01-15t10:00', 1700000000000]) {
      expect(segmentTime(v)).toBeNaN();
    }
  });

  it('never compares objects or arrays', () => {
    const m = (v: unknown, op: string, t?: unknown) => matchValue(v, op as never, t, NOW);
    expect(m({ a: 1 }, 'exists')).toBe(true);
    expect(m([1], 'eq', '1')).toBe(false);
    expect(m({ a: 1 }, 'neq', 'x')).toBe(true);
    expect(m({ a: 1 }, 'contains', 'a')).toBe(false);
    expect(m({ a: 1 }, 'not_contains', 'a')).toBe(true);
    expect(m([5], 'gt', 1)).toBe(false);
    expect(m([1], 'not_in', ['1'])).toBe(true);
  });
});

describe('evaluate', () => {
  const p = profile({
    fields: { email: 'a@b.co', country: 'US', created_at: ago(5) },
    properties: { ltv: '120.50', tags: 'vip' },
    events: [
      { metric: 'Placed Order', occurredAt: ago(1), properties: { value: 50, sku: 'A' } },
      { metric: 'Placed Order', occurredAt: ago(10), properties: { value: 200, sku: 'B' } },
      { metric: 'Placed Order', occurredAt: ago(100), properties: { value: 5, sku: 'A' } },
      { metric: 'Opened Email', occurredAt: ago(1), properties: {}, isMachine: true },
      { metric: 'Opened Email', occurredAt: ago(2), properties: {} },
      { metric: 'Clicked Email', occurredAt: ago(1), properties: {}, isMachine: true },
    ],
    lists: new Set(['l1']),
    segments: new Set(['s1']),
  });
  const ev = (n: Record<string, unknown>) => evaluate({ all: [{ type: 'event', ...n } as SegmentNode] }, p, NOW);

  it('reads built-in fields and properties.<key>', () => {
    expect(evaluate(cond('country', 'eq', 'us'), p, NOW)).toBe(true);
    expect(evaluate(cond('properties.ltv', 'gt', 100), p, NOW)).toBe(true);
    expect(evaluate(cond('properties.missing', 'neq', 'x'), p, NOW)).toBe(true);
    expect(evaluate(cond('created_at', 'within_last_days', 7), p, NOW)).toBe(true);
    expect(evaluate(cond('created_at', 'more_than_days_ago', 7), p, NOW)).toBe(false);
  });

  it('counts events for each operator', () => {
    expect(ev({ metric: 'Placed Order', op: 'at_least', count: 3 })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'at_least', count: 4 })).toBe(false);
    expect(ev({ metric: 'Placed Order', op: 'at_most', count: 3 })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'at_most', count: 2 })).toBe(false);
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 3 })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'none' })).toBe(false);
    expect(ev({ metric: 'Refunded', op: 'none' })).toBe(true);
    expect(ev({ metric: 'Refunded', op: 'at_least', count: 0 })).toBe(true);
    expect(ev({ metric: 'placed order', op: 'at_least', count: 1 })).toBe(false); // metric is exact
  });

  it('applies withinDays', () => {
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 1, withinDays: 7 })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 2, withinDays: 30 })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 2, withinDays: 10 })).toBe(true); // boundary inclusive
    expect(ev({ metric: 'Placed Order', op: 'none', withinDays: 0.5 })).toBe(true);
  });

  it('applies where filters (all must match)', () => {
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 2, where: [{ key: 'sku', op: 'eq', value: 'a' }] })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 1, where: [{ key: 'sku', op: 'eq', value: 'A' }, { key: 'value', op: 'gt', value: 10 }] })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'exactly', count: 1, where: [{ key: 'value', op: 'gte', value: '200' }], withinDays: 30 })).toBe(true);
    expect(ev({ metric: 'Placed Order', op: 'none', where: [{ key: 'coupon', op: 'exists' }] })).toBe(true);
  });

  it('excludes machine events by default (humanOnly)', () => {
    expect(ev({ metric: 'Opened Email', op: 'exactly', count: 1 })).toBe(true);
    expect(ev({ metric: 'Opened Email', op: 'exactly', count: 2, humanOnly: false })).toBe(true);
    expect(ev({ metric: 'Clicked Email', op: 'none' })).toBe(true);
    expect(ev({ metric: 'Clicked Email', op: 'none', humanOnly: true })).toBe(true);
    expect(ev({ metric: 'Clicked Email', op: 'at_least', count: 1, humanOnly: false })).toBe(true);
  });

  it('evaluates membership and boolean groups', () => {
    expect(evaluate({ all: [{ type: 'list', id: 'l1', in: true }] }, p, NOW)).toBe(true);
    expect(evaluate({ all: [{ type: 'list', id: 'l2', in: false }] }, p, NOW)).toBe(true);
    expect(evaluate({ all: [{ type: 'segment', id: 's1', in: false }] }, p, NOW)).toBe(false);
    expect(evaluate({ any: [cond('country', 'eq', 'CA'), cond('country', 'eq', 'US')] }, p, NOW)).toBe(true);
    expect(evaluate({ all: [cond('country', 'eq', 'CA'), cond('country', 'eq', 'US')] }, p, NOW)).toBe(false);
    expect(evaluate({ not: cond('country', 'eq', 'CA') }, p, NOW)).toBe(true);
  });
});

describe('shared fixtures (in-memory evaluator)', () => {
  it('has fixtures', () => expect(SEGMENT_CASES.length).toBeGreaterThan(40));

  for (const c of SEGMENT_CASES) {
    it(c.name, () => {
      if (!c.unvalidated) expect(() => validateSegment(c.definition)).not.toThrow();
      else expect(() => validateSegment(c.definition)).toThrow(RelayError);
      const now = new Date();
      const got = c.profiles.filter((pr) => evaluate(c.definition, toEvalProfile(pr), now)).map((pr) => pr.key);
      expect(got).toEqual(c.profiles.filter((pr) => pr.expected).map((pr) => pr.key));
    });
  }
});
