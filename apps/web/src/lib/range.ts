'use client';
import { useCallback, useEffect, useState } from 'react';

/** Dashboard window: a trailing preset or an explicit inclusive UTC-day range. */
export type RangeValue = { preset: '7' | '30' | '90' } | { preset: 'custom'; from: string; to: string };

export const MAX_RANGE_DAYS = 366; // mirrors packages/db/src/analytics.ts MAX_RANGE_DAYS
const KEY = 'relay.dashboard-range';
const DAY_MS = 86_400_000;

export const todayUtc = () => new Date().toISOString().slice(0, 10);
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const spanDays = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

export function rangeQuery(r: RangeValue): { days?: number; from?: string; to?: string } {
  return r.preset === 'custom' ? { from: r.from, to: r.to } : { days: Number(r.preset) };
}
export function rangeDays(r: RangeValue): number {
  return r.preset === 'custom' ? spanDays(r.from, r.to) : Number(r.preset);
}
export function rangeLabel(r: RangeValue): string {
  if (r.preset !== 'custom') return `Last ${r.preset} days`;
  const f = (s: string) => new Date(`${s}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return r.from === r.to ? f(r.from) : `${f(r.from)} – ${f(r.to)}`;
}

/** Client-side mirror of the API's range rules, for inline form feedback (the API re-validates). */
export function validateCustom(from: string, to: string): string | null {
  if (!from || !to) return 'Choose both a start and an end date.';
  if (from > to) return 'The start date must be on or before the end date.';
  if (to > todayUtc()) return 'The end date can’t be in the future.';
  if (spanDays(from, to) > MAX_RANGE_DAYS) return `A range can cover at most ${MAX_RANGE_DAYS} days.`;
  return null;
}

function read(): RangeValue {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as RangeValue | null;
    if (v && (v.preset === '7' || v.preset === '30' || v.preset === '90')) return { preset: v.preset };
    if (v && v.preset === 'custom' && !validateCustom(v.from, v.to)) return v;
  } catch { /* storage unavailable */ }
  return { preset: '30' };
}

/** Shared across the overview and reports pages for this browser tab (a per-viewer convenience). */
export function useDateRange(): [RangeValue, (r: RangeValue) => void] {
  const [r, setR] = useState<RangeValue>({ preset: '30' });
  useEffect(() => { setR(read()); }, []);
  const set = useCallback((v: RangeValue) => {
    setR(v);
    try { sessionStorage.setItem(KEY, JSON.stringify(v)); } catch { /* ignore */ }
  }, []);
  return [r, set];
}
