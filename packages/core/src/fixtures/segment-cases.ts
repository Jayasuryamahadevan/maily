/**
 * Shared segment fixtures. Used by BOTH the in-memory evaluator test (core/segment.test.ts) and the
 * SQL compiler integration test (db/segment-sql.int.test.ts); the two evaluators must agree.
 *
 * Times are relative to module load (`daysAgo`) so the SQL side (which uses now()) and the in-memory
 * side (which uses a `now` argument) see the same picture. Keep event times well away from window
 * boundaries so the few milliseconds between the two clocks never matter.
 *
 * List and segment ids are symbolic uuids (VIP, NEWS, OLD); the SQL test maps them to real uuids with
 * `resolveIds()` before compiling.
 */
import type { EvalProfile, ProfileField, SegmentGroup, SegmentNode } from '../segment.js';

export interface FixtureEvent {
  metric: string;
  daysAgo: number;
  properties?: Record<string, unknown>;
  isMachine?: boolean;
}

export interface FixtureProfile {
  key: string;
  /** Built-in profile columns (text). */
  fields: Partial<Record<Exclude<ProfileField, 'created_at' | 'updated_at'>, string | null>>;
  createdDaysAgo?: number;
  properties: Record<string, unknown>;
  events: FixtureEvent[];
  lists: string[];
  segments: string[];
}

export interface SegmentCase {
  name: string;
  definition: SegmentGroup;
  profiles: (FixtureProfile & { expected: boolean })[];
  /** Deliberately hostile definitions that validateSegment rejects; both evaluators must still agree. */
  unvalidated?: boolean;
}

const DAY = 86_400_000;
const LOADED_AT = Date.now();
export const isoDaysAgo = (d: number) => new Date(LOADED_AT - d * DAY).toISOString();

// Symbolic ids are uuid-shaped because validateSegment requires uuids; the SQL test maps them to real rows.
const VIP = 'a0000000-0000-4000-8000-00000000f001';
const NEWS = 'a0000000-0000-4000-8000-00000000f002';
const OLD = 'a0000000-0000-4000-8000-00000000f003';
export const LIST_IDS = [VIP, NEWS] as const;
export const SEGMENT_IDS = [OLD] as const;

export const POPULATION: FixtureProfile[] = [
  {
    key: 'alice',
    fields: { email: 'alice@example.com', first_name: 'Alice', country: 'US', email_consent: 'subscribed', timezone: 'America/New_York' },
    createdDaysAgo: 10,
    properties: {
      vip: true, lifetime_value: 250, orders: '3', tier: 'Gold', signup: '2026-01-15T00:00:00Z', last_seen: isoDaysAgo(2),
      // Grammar edge cases (see the value grammar in segment.ts): each has a case below.
      dt_local: '2026-01-15T10:00:00', offs: '2026-01-15T10:00:00+05:30', when_word: 'yesterday', us_date: '01/15/2026',
      nanv: 'NaN', inf: 'Infinity', numish: '0x10', obj: { a: 1 }, feb30: '2026-02-30', precise: '2026-01-15T10:00:00.0009Z',
      numf: 1.5, tabbed: '\tgold', dz: '2026-01-15Z',
    },
    events: [
      { metric: 'Placed Order', daysAgo: 2, properties: { value: 120, category: 'shoes' } },
      { metric: 'Placed Order', daysAgo: 40, properties: { value: 30, category: 'hats' } },
      { metric: 'Opened Email', daysAgo: 1 },
      { metric: 'Clicked Email', daysAgo: 1 },
    ],
    lists: [VIP],
    segments: [],
  },
  {
    key: 'bob',
    fields: { email: 'bob@example.org', first_name: 'Bob', country: 'ca', email_consent: 'unsubscribed' },
    createdDaysAgo: 100,
    properties: {
      lifetime_value: '80.5', orders: 1, tier: ' gold ', signup: '2025-06-01', last_seen: isoDaysAgo(50),
      dt_local: '2026-01-15 09:59:59', offs: '2026-01-15T10:00:00Z', when_word: 'now', us_date: 'January 15 2026',
      nanv: 5, inf: 10, numish: '1_000', obj: 'a', feb30: '2026-02-28', numf: '1.50', tabbed: 'gold  ', dz: '2026-01-15T00:00Z',
    },
    events: [
      { metric: 'Opened Email', daysAgo: 2, isMachine: true },
      { metric: 'Opened Email', daysAgo: 3, isMachine: true },
      { metric: 'Viewed Product', daysAgo: 1, properties: { name: 'Red Shoe' } },
    ],
    lists: [NEWS],
    segments: [],
  },
  {
    key: 'carol',
    fields: { email: 'carol@example.com', first_name: null, country: null, email_consent: 'never_subscribed' },
    properties: {
      lifetime_value: 'n/a', tier: '', vip: false, note: "O'Reilly; DROP TABLE profiles; --",
      when_word: 'epoch', nanv: '-Infinity', numish: '1e3', obj: [1, 2], precise: '2026-01-15T10:00:00.001Z', numf: 2,
    },
    events: [
      { metric: 'Placed Order', daysAgo: 1, properties: { value: '15' } },
      { metric: 'Placed Order', daysAgo: 5, properties: { value: '15' } },
      { metric: 'Placed Order', daysAgo: 20, properties: { value: '15' } },
      { metric: 'Opened Email', daysAgo: 1 },
    ],
    lists: [VIP, NEWS],
    segments: [],
  },
  {
    key: 'dave',
    fields: { email: null, phone: '+15550001', email_consent: 'never_subscribed' },
    createdDaysAgo: 400,
    properties: {},
    events: [],
    lists: [],
    segments: [],
  },
  {
    key: 'erin',
    fields: { email: 'ERIN@Example.com', first_name: 'Erin', country: 'US', email_consent: 'subscribed' },
    properties: { lifetime_value: 1000, orders: 10, signup: 'not a date', 'weird key.with dots': 'x', $special: 'yes', numish: ' +5 ', inf: '1e400' },
    events: [
      { metric: 'Placed Order', daysAgo: 100 },
      { metric: 'Checkout Started', daysAgo: 1 },
    ],
    lists: [],
    segments: [OLD],
  },
];

const P = (field: string, op: string, value?: unknown): SegmentNode => ({ type: 'profile', field, op, value } as SegmentNode);
const E = (metric: string, op: string, extra: Record<string, unknown> = {}): SegmentNode =>
  ({ type: 'event', metric, op, ...extra } as SegmentNode);
const all = (...c: SegmentNode[]): SegmentGroup => ({ all: c });

/** [name, definition, expected member keys, unvalidated?] */
const RAW: [string, SegmentGroup, string[], boolean?][] = [
  // --- profile field operators ---
  ['eq email is case-insensitive', all(P('email', 'eq', 'erin@example.com')), ['erin']],
  ['eq country trims and lowercases target', all(P('country', 'eq', '  us ')), ['alice', 'erin']],
  ['neq country is true when missing', all(P('country', 'neq', 'US')), ['bob', 'carol', 'dave']],
  ['contains email', all(P('email', 'contains', 'EXAMPLE.COM')), ['alice', 'carol', 'erin']],
  ['not_contains email is true when missing', all(P('email', 'not_contains', 'example.com')), ['bob', 'dave']],
  ['starts_with first_name', all(P('first_name', 'starts_with', 'al')), ['alice']],
  ['exists first_name', all(P('first_name', 'exists')), ['alice', 'bob', 'erin']],
  ['not_exists first_name', all(P('first_name', 'not_exists')), ['carol', 'dave']],
  ['in country', all(P('country', 'in', ['us', 'CA'])), ['alice', 'bob', 'erin']],
  ['not_in country is true when missing', all(P('country', 'not_in', ['US'])), ['bob', 'carol', 'dave']],
  ['eq email_consent', all(P('email_consent', 'eq', 'subscribed')), ['alice', 'erin']],
  ['exists phone', all(P('phone', 'exists')), ['dave']],
  ['within_last_days created_at', all(P('created_at', 'within_last_days', 30)), ['alice', 'carol', 'erin']],
  ['more_than_days_ago created_at', all(P('created_at', 'more_than_days_ago', 90)), ['bob', 'dave']],
  // --- custom properties ---
  ['gt number (numbers and numeric strings)', all(P('properties.lifetime_value', 'gt', 100)), ['alice', 'erin']],
  ['lte numeric-string target', all(P('properties.lifetime_value', 'lte', '80.5')), ['bob']],
  ['gte numeric string value', all(P('properties.orders', 'gte', 3)), ['alice', 'erin']],
  ['lt number', all(P('properties.orders', 'lt', 3)), ['bob']],
  ['gt date', all(P('properties.signup', 'gt', '2026-01-01')), ['alice']],
  ['lt date with time', all(P('properties.signup', 'lt', '2026-01-01T00:00:00Z')), ['bob']],
  ['numeric target never matches a date value', all(P('properties.signup', 'gt', 5)), []],
  ['date target never matches a number value', all(P('properties.lifetime_value', 'gt', '2000-01-01')), []],
  ['unparseable target matches nothing', all(P('properties.signup', 'gt', 'yesterday-ish')), []],
  ['NOT over an unparseable comparison includes it', { not: P('properties.lifetime_value', 'gt', 100) }, ['bob', 'carol', 'dave']],
  ['NOT over a date comparison includes non-dates', { not: P('properties.signup', 'gte', '2026-01-01') }, ['bob', 'carol', 'dave', 'erin']],
  ['eq boolean property', all(P('properties.vip', 'eq', true)), ['alice']],
  ['eq boolean property with string target', all(P('properties.vip', 'eq', 'TRUE')), ['alice']],
  ['eq number property with string target', all(P('properties.orders', 'eq', '10')), ['erin']],
  ['eq numeric-string property with number target', all(P('properties.orders', 'eq', 3)), ['alice']],
  ['neq boolean property (missing counts)', all(P('properties.vip', 'neq', true)), ['bob', 'carol', 'dave', 'erin']],
  ['eq trims stored value', all(P('properties.tier', 'eq', 'gold')), ['alice', 'bob']],
  ['empty string is not present', all(P('properties.tier', 'exists')), ['alice', 'bob']],
  ['not_exists property', all(P('properties.lifetime_value', 'not_exists')), ['dave']],
  ['in over numbers', all(P('properties.orders', 'in', [1, '10'])), ['bob', 'erin']],
  ['within_last_days property', all(P('properties.last_seen', 'within_last_days', 7)), ['alice']],
  ['more_than_days_ago property', all(P('properties.last_seen', 'more_than_days_ago', 30)), ['bob']],
  ['key with dots and spaces', all(P('properties.weird key.with dots', 'eq', 'X')), ['erin']],
  ['key with $', all(P('properties.$special', 'exists')), ['erin']],
  // --- events ---
  ['event at_least 1', all(E('Placed Order', 'at_least', { count: 1 })), ['alice', 'carol', 'erin']],
  ['event at_least 0 is everyone', all(E('Placed Order', 'at_least', { count: 0 })), ['alice', 'bob', 'carol', 'dave', 'erin']],
  ['event at_least 2 within 30 days', all(E('Placed Order', 'at_least', { count: 2, withinDays: 30 })), ['carol']],
  ['event exactly 1 within 30 days', all(E('Placed Order', 'exactly', { count: 1, withinDays: 30 })), ['alice']],
  ['event at_most 1', all(E('Placed Order', 'at_most', { count: 1 })), ['bob', 'dave', 'erin']],
  ['event none', all(E('Placed Order', 'none')), ['bob', 'dave']],
  ['event fractional withinDays', all(E('Placed Order', 'at_least', { count: 1, withinDays: 1.5 })), ['carol']],
  ['event where numeric', all(E('Placed Order', 'at_least', { count: 1, where: [{ key: 'value', op: 'gt', value: 100 }] })), ['alice']],
  ['event where eq case-insensitive', all(E('Placed Order', 'at_least', { count: 1, where: [{ key: 'category', op: 'eq', value: 'SHOES' }] })), ['alice']],
  ['event where numeric string counted', all(E('Placed Order', 'exactly', { count: 3, where: [{ key: 'value', op: 'eq', value: 15 }] })), ['carol']],
  ['event where contains', all(E('Viewed Product', 'at_least', { count: 1, where: [{ key: 'name', op: 'contains', value: 'red' }] })), ['bob']],
  ['humanOnly default excludes machine opens', all(E('Opened Email', 'at_least', { count: 1 })), ['alice', 'carol']],
  ['humanOnly false counts machine opens', all(E('Opened Email', 'at_least', { count: 2, humanOnly: false })), ['bob']],
  ['event none ignores machine opens', all(E('Opened Email', 'none')), ['bob', 'dave', 'erin']],
  // --- membership ---
  ['in list', all({ type: 'list', id: VIP, in: true }), ['alice', 'carol']],
  ['not in list', all({ type: 'list', id: NEWS, in: false }), ['alice', 'dave', 'erin']],
  ['in segment', all({ type: 'segment', id: OLD, in: true }), ['erin']],
  // --- composition ---
  ['nested any/all/not', {
    any: [
      all(P('email_consent', 'eq', 'subscribed'), P('country', 'eq', 'us')),
      { not: { type: 'list', id: VIP, in: true } },
    ],
  }, ['alice', 'bob', 'dave', 'erin']],
  ['not of all', { not: all(P('country', 'eq', 'US'), E('Placed Order', 'at_least', { count: 1, withinDays: 7 })) }, ['bob', 'carol', 'dave', 'erin']],
  // --- value grammar: every former core/SQL divergence (the SQL test runs these in a non-UTC session) ---
  ['offset-less datetime is UTC', all(P('properties.dt_local', 'gte', '2026-01-15T10:00:00Z')), ['alice']],
  ['offset-less target is UTC', all(P('properties.dt_local', 'lt', '2026-01-15T10:00:00')), ['bob']],
  ['explicit offsets are honoured', all(P('properties.offs', 'lt', '2026-01-15T05:00:00Z')), ['alice']],
  ['date-only value compares as UTC midnight', all(P('properties.signup', 'gte', '2026-01-15T00:00:00+00:00')), ['alice']],
  ['words are not timestamps (yesterday/now/epoch)', all(P('properties.when_word', 'lt', '2100-01-01')), []],
  ['word targets are not timestamps', all(P('properties.signup', 'lt', 'now')), []],
  ['US and prose dates are not timestamps', all(P('properties.us_date', 'lt', '2100-01-01')), []],
  ['offset without a time is not a timestamp', all(P('properties.dz', 'lt', '2100-01-01')), ['bob']],
  ['impossible calendar dates are not timestamps', all(P('properties.feb30', 'gt', '2000-01-01')), ['bob']],
  ['timestamps compare at millisecond precision', all(P('properties.precise', 'gt', '2026-01-15T10:00:00Z')), ['carol']],
  ['sub-millisecond digits are truncated', all(P('properties.precise', 'lte', '2026-01-15T10:00:00.000Z')), ['alice']],
  ['NaN never matches a comparison', all(P('properties.nanv', 'gt', 0)), ['bob']],
  ['NOT over NaN comparison includes it', { not: P('properties.nanv', 'gt', 0) }, ['alice', 'carol', 'dave', 'erin']],
  ['Infinity and overflow never match', all(P('properties.inf', 'gt', 5)), ['bob']],
  ['hex and underscores are not numbers; exponents and signs are', all(P('properties.numish', 'gt', 1)), ['carol', 'erin']],
  ['objects and arrays exist', all(P('properties.obj', 'exists')), ['alice', 'bob', 'carol']],
  ['objects and arrays never compare as text', all(P('properties.obj', 'contains', 'a')), ['bob']],
  ['neq treats objects and arrays as missing', all(P('properties.obj', 'neq', 'a')), ['alice', 'carol', 'dave', 'erin']],
  ['in never matches an array value', all(P('properties.obj', 'in', ['[1, 2]', '[1,2]', 'a'])), ['bob']],
  ['JSON number eq compares numerically; numeric strings as text', all(P('properties.numf', 'eq', '1.50')), ['alice', 'bob']],
  ['numeric-string value vs number target compares as text', all(P('properties.numf', 'eq', 1.5)), ['alice']],
  ['JSON number in compares numerically', all(P('properties.numf', 'in', ['2.0', 'x'])), ['carol']],
  ['only ASCII spaces are trimmed', all(P('properties.tabbed', 'eq', 'gold')), ['bob']],
  // --- invalid membership ids (rejected by validation; stored legacy rows must still evaluate) ---
  ['non-uuid list id is never a member', all({ type: 'list', id: 'not-a-uuid', in: true }), [], true],
  ['non-uuid segment id: not-in matches everyone', all({ type: 'segment', id: "x'::uuid", in: false }), ['alice', 'bob', 'carol', 'dave', 'erin'], true],
  // --- hostile input: must be treated as data ---
  ['injection in value', all(P('properties.note', 'eq', "O'Reilly; DROP TABLE profiles; --")), ['carol']],
  ['injection in in-list', all(P('country', 'in', ["x'); DELETE FROM profiles; --", 'US'])), ['alice', 'erin']],
  ['injection in contains', all(P('email', 'contains', "' OR '1'='1")), []],
  ['injection in metric', all(E("Placed Order' OR '1'='1", 'at_least', { count: 1 })), []],
  ['injection in property key', all(P("properties.x') IS NULL OR ('1'='1", 'exists')), [], true],
  ['injection in where key', all(E('Placed Order', 'at_least', { count: 1, where: [{ key: "value') IS NOT NULL OR ('1", op: 'exists' }] })), [], true],
  ['injection in date target', all(P('properties.signup', 'lt', "2030-01-01'::timestamptz OR TRUE --")), [], false],
];

export const SEGMENT_CASES: SegmentCase[] = RAW.map(([name, definition, members, unvalidated]) => ({
  name,
  definition,
  unvalidated: unvalidated ?? false,
  profiles: POPULATION.map((p) => ({ ...p, expected: members.includes(p.key) })),
}));

/** Builds the in-memory evaluator's view of a fixture profile. */
export function toEvalProfile(p: FixtureProfile, now = LOADED_AT): EvalProfile {
  return {
    fields: { ...p.fields, created_at: new Date(now - (p.createdDaysAgo ?? 0) * DAY) },
    properties: p.properties,
    events: p.events.map((e) => ({
      metric: e.metric,
      occurredAt: new Date(now - e.daysAgo * DAY),
      properties: e.properties ?? {},
      isMachine: e.isMachine ?? false,
    })),
    lists: new Set(p.lists),
    segments: new Set(p.segments),
  };
}

/** Deep-copies a definition replacing symbolic list/segment ids (e.g. real uuids for SQL). */
export function resolveIds<T extends SegmentNode>(n: T, map: Record<string, string>): T {
  return JSON.parse(JSON.stringify(n), (k, v) => (k === 'id' && typeof v === 'string' && v in map ? map[v] : v));
}
