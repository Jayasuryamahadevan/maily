export type DurationUnit = 'minutes' | 'hours' | 'days';
export interface Duration { amount: number; unit: DurationUnit }

const MS: Record<DurationUnit, number> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

export const durationMs = (d: Duration): number => d.amount * MS[d.unit];
export const addDuration = (t: Date, d: Duration): Date => new Date(t.getTime() + durationMs(d));
export const daysAgo = (now: Date, days: number): Date => new Date(now.getTime() - days * MS.days);
export const hoursBetween = (a: Date, b: Date): number => Math.abs(b.getTime() - a.getTime()) / MS.hours;

/** Calendar month key in UTC, e.g. "2026-09". Billing periods use this. */
export const monthKey = (t: Date): string => t.toISOString().slice(0, 7);
