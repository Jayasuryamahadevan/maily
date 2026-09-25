import { describe, expect, it } from 'vitest';
import { attribute, DEFAULT_ATTRIBUTION, holdoutLift, type Touch } from './attribution.js';

const ORDER = new Date('2026-09-25T12:00:00Z');
const hAgo = (h: number) => new Date(ORDER.getTime() - h * 3_600_000);
const touch = (messageId: string, kind: Touch['kind'], hours: number, machine = false): Touch =>
  ({ messageId, kind, at: hAgo(hours), machine });

describe('attribute', () => {
  it('defaults to human clicks within 72h', () => {
    expect(DEFAULT_ATTRIBUTION).toEqual({ touch: 'click', windowHours: 72 });
  });

  it('last human click wins', () => {
    const r = attribute(ORDER, [touch('m1', 'click', 48), touch('m2', 'click', 2), touch('m3', 'click', 30)]);
    expect(r.messageId).toBe('m2');
    expect(r.touch?.messageId).toBe('m2');
    expect(r.reason).toBe('last human click within 72h');
  });

  it('excludes machine clicks even when they are later', () => {
    const r = attribute(ORDER, [touch('human', 'click', 10), touch('bot', 'click', 1, true)]);
    expect(r.messageId).toBe('human');
  });

  it('explains when only machine touches exist', () => {
    expect(attribute(ORDER, [touch('bot', 'click', 1, true)])).toEqual({ messageId: null, touch: null, reason: 'only machine/bot touches in window' });
    expect(attribute(ORDER, [])).toEqual({ messageId: null, touch: null, reason: 'no touch in window' });
  });

  it('ignores opens under the click model', () => {
    expect(attribute(ORDER, [touch('m1', 'open', 1)]).messageId).toBeNull();
    expect(attribute(ORDER, [touch('m1', 'open', 1), touch('m2', 'click', 5)]).messageId).toBe('m2');
  });

  it('window boundaries are inclusive; touches after the order never count', () => {
    expect(attribute(ORDER, [touch('edge', 'click', 72)]).messageId).toBe('edge');
    expect(attribute(ORDER, [touch('old', 'click', 72.001)]).messageId).toBeNull();
    expect(attribute(ORDER, [touch('same', 'click', 0)]).messageId).toBe('same');
    expect(attribute(ORDER, [touch('after', 'click', -0.01)]).messageId).toBeNull();
    expect(attribute(ORDER, [touch('m', 'click', 30)], { touch: 'click', windowHours: 24 }).messageId).toBeNull();
  });

  it('click_or_human_open counts human opens but not machine opens', () => {
    const m = { touch: 'click_or_human_open' as const, windowHours: 120 };
    const r = attribute(ORDER, [touch('c', 'click', 50), touch('o', 'open', 5), touch('mpp', 'open', 1, true)], m);
    expect(r.messageId).toBe('o');
    expect(r.reason).toBe('last human open within 120h');
    expect(attribute(ORDER, [touch('mpp', 'open', 1, true)], m).messageId).toBeNull();
    expect(attribute(ORDER, [touch('c', 'click', 100)], m).messageId).toBe('c');
  });

  it('does not mutate the input order', () => {
    const ts = [touch('a', 'click', 5), touch('b', 'click', 1)];
    attribute(ORDER, ts);
    expect(ts.map((t) => t.messageId)).toEqual(['a', 'b']);
  });
});

describe('holdoutLift', () => {
  it('returns null below min N in either group', () => {
    expect(holdoutLift({ n: 99, converted: 10 }, { n: 1000, converted: 10 })).toBeNull();
    expect(holdoutLift({ n: 1000, converted: 10 }, { n: 99, converted: 1 })).toBeNull();
    expect(holdoutLift({ n: 50, converted: 10 }, { n: 50, converted: 1 }, 50)).not.toBeNull();
  });

  it('computes rates and lift', () => {
    const r = holdoutLift({ n: 1000, converted: 50 }, { n: 1000, converted: 40 })!;
    expect(r.treatedRate).toBeCloseTo(0.05);
    expect(r.holdoutRate).toBeCloseTo(0.04);
    expect(r.absoluteLift).toBeCloseTo(0.01);
    expect(r.relativeLift).toBeCloseTo(0.25);
  });

  it('flags significance with a two-proportion z-test', () => {
    // p = 0.045, se = sqrt(.045*.955*(2/1000)) ≈ 0.00927 → z ≈ 1.08: not significant.
    const small = holdoutLift({ n: 1000, converted: 50 }, { n: 1000, converted: 40 })!;
    expect(small.z).toBeCloseTo(1.078, 2);
    expect(small.significant).toBe(false);
    // Same rates, 10× the sample → z ≈ 3.41: significant.
    const big = holdoutLift({ n: 10_000, converted: 500 }, { n: 10_000, converted: 400 })!;
    expect(big.z).toBeCloseTo(3.41, 1);
    expect(big.significant).toBe(true);
    // Negative lift can also be significant.
    expect(holdoutLift({ n: 10_000, converted: 400 }, { n: 10_000, converted: 500 })!.significant).toBe(true);
  });

  it('handles degenerate rates', () => {
    const none = holdoutLift({ n: 500, converted: 0 }, { n: 500, converted: 0 })!;
    expect(none).toMatchObject({ z: 0, significant: false, relativeLift: null, absoluteLift: 0 });
    const zeroHoldout = holdoutLift({ n: 500, converted: 25 }, { n: 500, converted: 0 })!;
    expect(zeroHoldout.relativeLift).toBeNull();
    expect(zeroHoldout.significant).toBe(true);
    expect(holdoutLift({ n: 500, converted: 500 }, { n: 500, converted: 500 })!.z).toBe(0);
  });
});
