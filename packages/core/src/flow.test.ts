import { describe, expect, it } from 'vitest';
import {
  isHoldout, mayEnter, seededPercent, step, successors, validateFlow,
  type FlowDefinition, type FlowNode, type RunState, type StepContext,
} from './flow.js';
import { RelayError } from './errors.js';

const T0 = new Date('2026-09-25T10:00:00Z');
const H = 3_600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

const base = (nodes: Record<string, FlowNode>, extra: Partial<FlowDefinition> = {}): FlowDefinition => ({
  trigger: { type: 'event', metric: 'Started Checkout' },
  entry: Object.keys(nodes)[0] ?? null,
  nodes,
  reentry: { mode: 'once' },
  ...extra,
});

const abandonedCart = (): FlowDefinition => base({
  wait: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'check' },
  check: { type: 'condition', condition: { all: [{ type: 'event', metric: 'Placed Order', op: 'none' }] }, yes: 'email1', no: null },
  email1: { type: 'send_email', templateId: 't1', subject: 'You left something', smartSendingHours: 0, next: 'waitClick' },
  waitClick: { type: 'wait_for_event', metric: 'Clicked Email', timeout: { amount: 2, unit: 'days' }, onEvent: 'tag', onTimeout: 'ab' },
  ab: { type: 'split', branches: [{ percent: 50, next: 'email2' }, { percent: 50, next: null }] },
  email2: { type: 'send_email', templateId: 't2', subject: 'Last chance', next: 'done' },
  tag: { type: 'update_profile', set: { engaged: true }, next: 'done' },
  done: { type: 'exit' },
}, { exitOn: [{ metric: 'Placed Order' }], holdoutPercent: 10 });

const rejects = (def: unknown, msg: RegExp) => {
  let err: unknown;
  try { validateFlow(def); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(RelayError);
  expect((err as Error).message).toMatch(msg);
};

const ctx = (o: Partial<StepContext> = {}): StepContext => ({ now: T0, test: () => true, ...o });

describe('validateFlow', () => {
  it('accepts a realistic flow', () => {
    const d = abandonedCart();
    expect(validateFlow(d)).toBe(d);
    expect(() => validateFlow(base({}, { entry: null }))).not.toThrow();
  });

  it('rejects bad triggers, entry and reentry policy', () => {
    rejects(null, /must be an object/);
    rejects({ ...abandonedCart(), trigger: { type: 'cron' } }, /valid trigger/);
    rejects({ ...abandonedCart(), trigger: { type: 'event' } }, /needs a metric/);
    rejects({ ...abandonedCart(), nodes: undefined }, /needs nodes/);
    rejects({ ...abandonedCart(), entry: 'nope' }, /Entry node "nope" does not exist/);
    rejects({ ...abandonedCart(), reentry: undefined }, /reentry policy/);
    rejects({ ...abandonedCart(), reentry: { mode: 'sometimes' } }, /reentry policy/);
    rejects({ ...abandonedCart(), reentry: { mode: 'window' } }, /windowHours > 0/);
    rejects({ ...abandonedCart(), reentry: { mode: 'window', windowHours: 0 } }, /windowHours > 0/);
    expect(() => validateFlow({ ...abandonedCart(), reentry: { mode: 'window', windowHours: 24 } })).not.toThrow();
  });

  it('rejects holdout out of 0–50 and an invalid profile filter', () => {
    rejects({ ...abandonedCart(), holdoutPercent: 51 }, /holdoutPercent/);
    rejects({ ...abandonedCart(), holdoutPercent: -1 }, /holdoutPercent/);
    expect(() => validateFlow({ ...abandonedCart(), holdoutPercent: 50 })).not.toThrow();
    rejects({ ...abandonedCart(), profileFilter: { all: [] } }, /Empty group/);
  });

  it('rejects bad node ids and too many nodes', () => {
    rejects(base({ 'bad id!': { type: 'exit' } }), /Bad node id/);
    const many: Record<string, FlowNode> = {};
    for (let i = 0; i < 201; i++) many[`n${i}`] = { type: 'exit' };
    rejects(base(many), /more than 200 nodes/);
  });

  it('rejects references to missing nodes, including Object.prototype names', () => {
    rejects(base({ a: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'ghost' } }), /points to missing node "ghost"/);
    rejects(base({ a: { type: 'wait_for_event', metric: 'X', timeout: { amount: 1, unit: 'days' }, onEvent: null, onTimeout: 'ghost' } }), /missing node/);
    rejects(base({ a: { type: 'condition', condition: { all: [{ type: 'list', id: '00000000-0000-4000-8000-000000000001', in: true }] }, yes: null, no: 'ghost' } }), /missing node/);
    rejects(base({ a: { type: 'split', branches: [{ percent: 50, next: null }, { percent: 50, next: 'ghost' }] } }), /missing node/);
    rejects(base({ a: { type: 'send_email', templateId: 't', subject: 's', next: 'constructor' } }), /missing node "constructor"/);
    rejects(base({ a: { type: 'exit' } }, { entry: 'toString' }), /Entry node "toString"/);
  });

  it('rejects cycles, including self-loops and cycles unreachable from entry', () => {
    rejects(base({
      a: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'b' },
      b: { type: 'send_email', templateId: 't', subject: 's', next: 'a' },
    }), /cycle: a → b → a/);
    rejects(base({ a: { type: 'update_profile', set: { x: 1 }, next: 'a' } }), /cycle/);
    rejects(base({
      start: { type: 'exit' },
      x: { type: 'condition', condition: { all: [{ type: 'list', id: '00000000-0000-4000-8000-000000000001', in: true }] }, yes: 'y', no: null },
      y: { type: 'wait_for_event', metric: 'M', timeout: { amount: 1, unit: 'days' }, onEvent: null, onTimeout: 'x' },
    }), /cycle/);
    // A diamond (shared successor) is not a cycle.
    expect(() => validateFlow(base({
      s: { type: 'split', branches: [{ percent: 50, next: 'a' }, { percent: 50, next: 'b' }] },
      a: { type: 'update_profile', set: { x: 1 }, next: 'end' },
      b: { type: 'update_profile', set: { x: 2 }, next: 'end' },
      end: { type: 'exit' },
    }))).not.toThrow();
  });

  it('checks split branches and percent sums', () => {
    rejects(base({ s: { type: 'split', branches: [{ percent: 100, next: null }] } }), /2\+ branches/);
    rejects(base({ s: { type: 'split', branches: [{ percent: 50, next: null }, { percent: 40, next: null }] } }), /sum to 100 \(got 90\)/);
    rejects(base({ s: { type: 'split', branches: [{ percent: 150, next: null }, { percent: -50, next: null }] } }), /negative/);
    expect(() => validateFlow(base({ s: { type: 'split', branches: [{ percent: 33.3, next: null }, { percent: 33.3, next: null }, { percent: 33.4, next: null }] } }))).not.toThrow();
  });

  it('bounds delays to 1 minute – 365 days and requires wait timeouts', () => {
    const delay = (amount: number, unit: string) => base({ d: { type: 'delay', duration: { amount, unit } as never, next: null } });
    expect(() => validateFlow(delay(1, 'minutes'))).not.toThrow();
    expect(() => validateFlow(delay(365, 'days'))).not.toThrow();
    rejects(delay(0, 'hours'), /between 1 minute and 365 days/);
    rejects(delay(-1, 'hours'), /between 1 minute/);
    rejects(delay(0.5, 'minutes'), /between 1 minute/);
    rejects(delay(366, 'days'), /between 1 minute/);
    rejects(delay(8761, 'hours'), /between 1 minute/);
    rejects(delay(1, 'weeks'), /between 1 minute/);
    rejects(base({ d: { type: 'delay', next: null } as never }), /between 1 minute/);
    rejects(base({ w: { type: 'wait_for_event', metric: '', timeout: { amount: 1, unit: 'days' }, onEvent: null, onTimeout: null } }), /needs a metric/);
    rejects(base({ w: { type: 'wait_for_event', metric: 'X', timeout: { amount: 0, unit: 'days' }, onEvent: null, onTimeout: null } }), /needs a timeout/);
    rejects(base({ w: { type: 'wait_for_event', metric: 'X', timeout: { amount: 1, unit: 'fortnights' } as never, onEvent: null, onTimeout: null } }), /needs a timeout/);
  });

  it('checks email, update and unknown nodes', () => {
    rejects(base({ e: { type: 'send_email', templateId: '', subject: 's', next: null } }), /needs templateId and subject/);
    rejects(base({ e: { type: 'send_email', templateId: 't', subject: '  ', next: null } }), /needs templateId and subject/);
    rejects(base({ e: { type: 'send_email', templateId: 't', subject: 's', topicId: '' as never, next: null } }), /bad topicId/);
    rejects(base({ u: { type: 'update_profile', set: {}, next: null } }), /sets nothing/);
    rejects(base({ c: { type: 'condition', condition: { all: [] }, yes: null, no: null } }), /Empty group/);
    rejects(base({ q: { type: 'teleport' } as never }), /Unknown node type at "q"/);
  });
});

describe('successors', () => {
  it('lists outgoing edges per node type', () => {
    const d = abandonedCart();
    expect(successors(d.nodes.wait!)).toEqual(['check']);
    expect(successors(d.nodes.check!)).toEqual(['email1', null]);
    expect(successors(d.nodes.waitClick!)).toEqual(['tag', 'ab']);
    expect(successors(d.nodes.ab!)).toEqual(['email2', null]);
    expect(successors(d.nodes.done!)).toEqual([]);
  });
});

describe('step', () => {
  const d = abandonedCart();
  const run = (node: string | null, o: Partial<RunState> = {}): RunState => ({ node, seed: 42, ...o });

  it('exits when the run has no node or the node vanished', () => {
    expect(step(d, run(null), ctx())).toEqual({ kind: 'exit', reason: 'completed' });
    expect(step(d, run('removedInNewVersion'), ctx())).toEqual({ kind: 'exit', reason: 'completed' });
    expect(step(d, run('constructor'), ctx())).toEqual({ kind: 'exit', reason: 'completed' });
    expect(step(d, run('done'), ctx())).toEqual({ kind: 'exit', reason: 'exit_node' });
  });

  it('delay: first call starts the timer, later calls wait until it elapses, then move on', () => {
    const r1 = step(d, run('wait'), ctx());
    expect(r1).toEqual({ kind: 'wait', node: 'wait', until: at(H), waitStartedAt: T0.toISOString() });
    // Woken early (e.g. a retry): keep waiting for the original deadline, not a fresh one.
    const r2 = step(d, run('wait', { waitStartedAt: T0.toISOString() }), ctx({ now: at(H / 2) }));
    expect(r2).toEqual({ kind: 'wait', node: 'wait', until: at(H), waitStartedAt: T0.toISOString() });
    const r3 = step(d, run('wait', { waitStartedAt: T0.toISOString() }), ctx({ now: at(H) }));
    expect(r3).toEqual({ kind: 'goto', node: 'wait', next: 'check', note: 'delay elapsed' });
    const r4 = step(d, run('wait', { waitStartedAt: T0.toISOString() }), ctx({ now: at(5 * H) }));
    expect(r4.kind).toBe('goto');
  });

  it('delay: first call never moves on, even though no time has passed', () => {
    const tiny = base({ d: { type: 'delay', duration: { amount: 1, unit: 'minutes' }, next: null } });
    expect(step(tiny, run('d'), ctx()).kind).toBe('wait');
  });

  it('condition: branches on ctx.test with the node condition', () => {
    const seen: unknown[] = [];
    const yes = step(d, run('check'), ctx({ test: (c) => { seen.push(c); return true; } }));
    expect(yes).toMatchObject({ kind: 'goto', next: 'email1', note: 'condition true' });
    expect(seen[0]).toBe((d.nodes.check as Extract<FlowNode, { type: 'condition' }>).condition);
    expect(step(d, run('check'), ctx({ test: () => false }))).toMatchObject({ kind: 'goto', next: null, note: 'condition false' });
  });

  it('send_email and update_profile return side-effect instructions', () => {
    expect(step(d, run('email1'), ctx())).toEqual({ kind: 'send', node: 'email1', action: d.nodes.email1, next: 'waitClick' });
    expect(step(d, run('tag'), ctx())).toEqual({ kind: 'update', node: 'tag', set: { engaged: true }, next: 'done' });
  });

  it('wait_for_event: waits, follows onEvent on arrival, onTimeout after the timeout', () => {
    const w1 = step(d, run('waitClick'), ctx());
    expect(w1).toEqual({ kind: 'wait_event', node: 'waitClick', metric: 'Clicked Email', where: undefined, timeoutAt: at(48 * H), waitStartedAt: T0.toISOString() });
    const started = { waitStartedAt: T0.toISOString() };
    expect(step(d, run('waitClick', started), ctx({ now: at(47 * H) })).kind).toBe('wait_event');
    expect(step(d, run('waitClick', started), ctx({ now: at(47 * H) })) ).toMatchObject({ timeoutAt: at(48 * H) });
    expect(step(d, run('waitClick', started), ctx({ now: at(3 * H), eventArrived: true })))
      .toEqual({ kind: 'goto', node: 'waitClick', next: 'tag', note: 'event Clicked Email arrived' });
    expect(step(d, run('waitClick', started), ctx({ now: at(48 * H) })))
      .toEqual({ kind: 'goto', node: 'waitClick', next: 'ab', note: 'wait timed out' });
    // Arrival wins even if processed after the timeout.
    expect(step(d, run('waitClick', started), ctx({ now: at(50 * H), eventArrived: true }))).toMatchObject({ next: 'tag' });
  });

  it('split: deterministic per seed and node', () => {
    for (let seed = 0; seed < 50; seed++) {
      const a = step(d, run('ab', { seed }), ctx());
      const b = step(d, run('ab', { seed }), ctx({ now: at(99 * H) }));
      expect(a).toEqual(b);
      const roll = seededPercent(seed, 'ab');
      expect(a).toMatchObject({ kind: 'goto', next: roll < 50 ? 'email2' : null });
    }
  });

  it('split: branch shares roughly match percents, and a 0% branch is never taken', () => {
    const three = base({
      s: { type: 'split', branches: [{ percent: 20, next: 'a' }, { percent: 0, next: 'z' }, { percent: 80, next: 'b' }] },
      a: { type: 'exit' }, b: { type: 'exit' }, z: { type: 'exit' },
    });
    const counts: Record<string, number> = { a: 0, b: 0, z: 0 };
    const N = 10_000;
    for (let seed = 0; seed < N; seed++) {
      const r = step(three, { node: 's', seed }, ctx());
      counts[(r as { next: string }).next]!++;
    }
    expect(counts.z).toBe(0);
    expect(Math.abs(counts.a! / N - 0.2)).toBeLessThan(0.015);
    expect(Math.abs(counts.b! / N - 0.8)).toBeLessThan(0.015);
  });

  it('seededPercent is in [0,100) and deterministic', () => {
    for (const seed of [0, 1, -1, 2 ** 31 - 1, -(2 ** 31), 123456]) {
      const v = seededPercent(seed, 'x');
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(100);
      expect(seededPercent(seed, 'x')).toBe(v);
    }
    expect(seededPercent(1, 'a')).not.toBe(seededPercent(1, 'b'));
  });
});

describe('isHoldout', () => {
  it('is never true at 0% or when unset', () => {
    const d = abandonedCart();
    for (let s = 0; s < 1000; s++) {
      expect(isHoldout({ ...d, holdoutPercent: 0 }, s)).toBe(false);
      expect(isHoldout({ ...d, holdoutPercent: undefined }, s)).toBe(false);
    }
  });

  for (const pct of [5, 10, 25, 50]) {
    it(`holds out ~${pct}% of 10k sequential seeds (±1.5%)`, () => {
      const d = { ...abandonedCart(), holdoutPercent: pct };
      let n = 0;
      for (let s = 0; s < 10_000; s++) if (isHoldout(d, s)) n++;
      expect(Math.abs(n / 100 - pct)).toBeLessThanOrEqual(1.5);
    });
  }

  it('is deterministic and independent of split rolls', () => {
    const d = { ...abandonedCart(), holdoutPercent: 10 };
    expect(isHoldout(d, 777)).toBe(isHoldout(d, 777));
    expect(seededPercent(777, '$holdout')).not.toBe(seededPercent(777, 'ab'));
  });
});

describe('mayEnter', () => {
  const now = at(0);
  it('always allows first entry', () => {
    for (const mode of ['once', 'window', 'always'] as const) expect(mayEnter({ mode, windowHours: 24 }, null, now)).toEqual({ ok: true });
  });
  it('once: never re-enters', () => {
    expect(mayEnter({ mode: 'once' }, at(-1000 * H), now)).toEqual({ ok: false, reason: 'reentry_once' });
  });
  it('always: re-enters immediately', () => {
    expect(mayEnter({ mode: 'always' }, now, now)).toEqual({ ok: true });
  });
  it('window: re-enters only after windowHours (inclusive)', () => {
    const p = { mode: 'window' as const, windowHours: 24 };
    expect(mayEnter(p, at(-23.9 * H), now)).toEqual({ ok: false, reason: 'reentry_window_24h' });
    expect(mayEnter(p, at(-24 * H), now)).toEqual({ ok: true });
    expect(mayEnter(p, at(-48 * H), now)).toEqual({ ok: true });
  });
});
