import { describe, expect, it } from 'vitest';
import { DEFAULT_TIERS, forecastMonth, tierFor, type PlanTier } from './billing.js';

describe('tierFor', () => {
  it.each([
    [0, 'Starter'], [1_000, 'Starter'], [1_001, 'Growth 5k'], [5_000, 'Growth 5k'], [5_001, 'Growth 15k'],
    [15_000, 'Growth 15k'], [15_001, 'Scale 50k'], [50_000, 'Scale 50k'], [50_001, 'Scale 150k'],
    [150_000, 'Scale 150k'], [150_001, 'Enterprise'], [10_000_000, 'Enterprise'],
  ])('%i messaged profiles → %s', (n, name) => expect(tierFor(n).name).toBe(name));

  it('tiers are ordered with Enterprise last', () => {
    const caps = DEFAULT_TIERS.map((t) => t.upTo);
    expect(caps.at(-1)).toBeNull();
    const finite = caps.slice(0, -1) as number[];
    expect([...finite].sort((a, b) => a - b)).toEqual(finite);
  });

  it('accepts a custom price book', () => {
    const tiers: PlanTier[] = [{ name: 'A', upTo: 10, monthlyPriceCents: 0 }, { name: 'B', upTo: null, monthlyPriceCents: 100 }];
    expect(tierFor(10, tiers).name).toBe('A');
    expect(tierFor(11, tiers).name).toBe('B');
  });
});

describe('forecastMonth', () => {
  it('projects linearly from month-to-date', () => {
    // Sep has 30 days; at Sep 11 00:00Z, 10 days have elapsed.
    const f = forecastMonth(new Date('2026-09-11T00:00:00Z'), 2_000);
    expect(f).toMatchObject({ daysElapsed: 10, daysInMonth: 30, projected: 6_000, messagedSoFar: 2_000 });
    expect(f.currentTier.name).toBe('Growth 5k');
    expect(f.projectedTier.name).toBe('Growth 15k');
    expect(f.willChangeTier).toBe(true);
    expect(f.method).toMatch(/linear/);
  });

  it('counts partial days by hour', () => {
    const f = forecastMonth(new Date('2026-09-25T12:00:00Z'), 2_450);
    expect(f.daysElapsed).toBe(24.5);
    expect(f.projected).toBe(3_000);
    expect(f.willChangeTier).toBe(false);
  });

  it('treats the first day as at least one day elapsed', () => {
    const f = forecastMonth(new Date('2026-02-01T06:00:00Z'), 100);
    expect(f.daysElapsed).toBe(1);
    expect(f.daysInMonth).toBe(28);
    expect(f.projected).toBe(2_800);
  });

  it('knows month lengths, including leap years', () => {
    expect(forecastMonth(new Date('2028-02-15T00:00:00Z'), 0).daysInMonth).toBe(29);
    expect(forecastMonth(new Date('2026-12-31T23:00:00Z'), 0).daysInMonth).toBe(31);
    expect(forecastMonth(new Date('2026-04-30T00:00:00Z'), 0).daysInMonth).toBe(30);
  });

  it('near month end the projection approaches the actual count', () => {
    const f = forecastMonth(new Date('2026-09-30T23:00:00Z'), 29_000);
    expect(f.projected).toBeGreaterThanOrEqual(29_000);
    expect(f.projected).toBeLessThan(29_100);
  });
});
