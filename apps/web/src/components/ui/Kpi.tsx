import type { ReactNode } from 'react';
import { InfoTip, Unavailable } from './Tooltip';

/** KPI tile. `value` null/undefined → explained dash, never 0. */
export function Kpi({ label, value, format, reason, sub, tip, children }: {
  label: string; value: number | null | undefined; format: (n: number) => string;
  reason?: string; sub?: ReactNode; tip?: ReactNode; children?: ReactNode;
}) {
  const has = value !== null && value !== undefined && Number.isFinite(value);
  return (
    <div className="card kpi">
      <div className="kpi-label">{label}{tip && <InfoTip label={`About ${label}`}>{tip}</InfoTip>}</div>
      <div className="kpi-value">{has ? format(value) : <Unavailable reason={reason ?? 'No data for this period yet'} />}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
      {children}
    </div>
  );
}
