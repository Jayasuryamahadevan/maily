import type { ReactNode } from 'react';
import { InfoTip, Unavailable } from './Tooltip';

export interface KpiDelta {
  /** Value in the comparison period. null/undefined → no delta shown. */
  previous: number | null | undefined;
  /** Which direction is good news; colours only (the arrow + sign carry direction too). */
  good: 'up' | 'down' | 'neutral';
  /** `relative`: % change (counts, money). `points`: percentage-point change (rates as fractions). */
  mode?: 'relative' | 'points';
  /** e.g. "prev 30 days" */
  vs: string;
}

function Delta({ value, d }: { value: number; d: KpiDelta }) {
  const prev = d.previous;
  if (prev === null || prev === undefined || !Number.isFinite(prev)) return null;
  const mode = d.mode ?? 'relative';
  let diff: number | null;
  let text: string;
  if (mode === 'points') {
    diff = value - prev;
    text = `${Math.abs(diff * 100) < 0.1 ? (diff * 100).toFixed(2) : (diff * 100).toFixed(1)} pts`;
  } else if (prev === 0) {
    diff = value === 0 ? 0 : null;
    text = value === 0 ? '0%' : 'new';
  } else {
    diff = (value - prev) / Math.abs(prev);
    text = `${Math.abs(diff) >= 10 ? Math.round(diff * 100) : (diff * 100).toFixed(1)}%`;
  }
  const dir = diff === null ? 'up' : Math.abs(diff) < 1e-9 ? 'flat' : diff > 0 ? 'up' : 'down';
  const tone = dir === 'flat' || d.good === 'neutral' ? 'flat' : dir === d.good ? 'good' : 'bad';
  const arrow = dir === 'flat' ? '→' : dir === 'up' ? '▲' : '▼';
  const sign = dir === 'up' && diff !== null ? '+' : dir === 'down' ? '−' : '';
  const shown = text.replace(/^-/, '');
  return (
    <span className={`delta delta-${tone}`}>
      <span aria-hidden="true">{arrow}</span>
      <span>{sign}{shown}</span>
      <span className="delta-vs">vs {d.vs}</span>
      <span className="sr-only">{tone === 'good' ? '(improvement)' : tone === 'bad' ? '(worse)' : ''}</span>
    </span>
  );
}

/** KPI tile. `value` null/undefined → explained dash, never 0. */
export function Kpi({ label, value, format, reason, sub, tip, delta, children, className }: {
  label: string; value: number | null | undefined; format: (n: number) => string;
  reason?: string; sub?: ReactNode; tip?: ReactNode; delta?: KpiDelta; children?: ReactNode; className?: string;
}) {
  const has = value !== null && value !== undefined && Number.isFinite(value);
  return (
    <div className={['card kpi', className].filter(Boolean).join(' ')}>
      <div className="kpi-label">{label}{tip && <InfoTip label={`About ${label}`}>{tip}</InfoTip>}</div>
      <div className="kpi-value">{has ? format(value) : <Unavailable reason={reason ?? 'No data for this period yet'} />}</div>
      {has && delta && <Delta value={value} d={delta} />}
      {sub && <div className="kpi-sub">{sub}</div>}
      {children}
    </div>
  );
}
