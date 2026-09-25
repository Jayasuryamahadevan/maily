/**
 * Minimal inline-SVG charts (no chart library). Each chart has an accessible label and
 * a hidden data table; nulls are gaps, never zeros.
 */
import type { ReactNode } from 'react';

type Num = number | null | undefined;
const ok = (n: Num): n is number => typeof n === 'number' && Number.isFinite(n);

export function Sparkline({ values, label, width = 120, height = 32, color = 'var(--chart-1)' }: { values: Num[]; label: string; width?: number; height?: number; color?: string }) {
  const nums = values.filter(ok);
  if (nums.length < 2) return <span className="subtle" aria-label={`${label}: not enough data`}>—</span>;
  const max = Math.max(...nums), min = Math.min(0, ...nums);
  const span = max - min || 1;
  const step = width / Math.max(1, values.length - 1);
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (!ok(v)) { pen = false; return; }
    const x = i * step, y = height - 2 - ((v - min) / span) * (height - 4);
    d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
    pen = true;
  });
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`${label}: ${nums.length} points, min ${Math.min(...nums)}, max ${max}`} preserveAspectRatio="none" style={{ width, height }}>
      <path d={d} fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export interface Series { key: string; label: string; color: string; values: Num[] }
export interface Threshold { value: number; label: string; color: string }

function DataTable({ labels, series, format }: { labels: string[]; series: Series[]; format: (n: number) => string }) {
  return (
    <details className="disclosure mt-2">
      <summary className="subtle">Show data table</summary>
      <div className="table-wrap mt-2">
        <table className="table table-compact">
          <thead><tr><th scope="col">Date</th>{series.map((s) => <th key={s.key} scope="col" className="num">{s.label}</th>)}</tr></thead>
          <tbody>
            {labels.map((l, i) => (
              <tr key={l + i}><th scope="row" style={{ fontWeight: 400 }}>{l}</th>{series.map((s) => { const v = s.values[i]; return <td key={s.key} className="num">{ok(v) ? format(v) : '—'}</td>; })}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Legend({ series, thresholds }: { series: Series[]; thresholds?: Threshold[] }) {
  return (
    <div className="legend" aria-hidden="true">
      {series.map((s) => <span key={s.key}><span className="legend-swatch" style={{ background: s.color }} />{s.label}</span>)}
      {thresholds?.map((t) => <span key={t.label}><span className="legend-line" style={{ borderColor: t.color }} />{t.label}</span>)}
    </div>
  );
}

const W = 640, H = 180, PL = 44, PR = 8, PT = 8, PB = 22;

function yTicks(max: number) {
  return [0, max / 2, max];
}

/** Grouped bar chart over categories (usually days). */
export function BarChart({ labels, series, label, format = (n) => String(Math.round(n)), height = H, footer }: { labels: string[]; series: Series[]; label: string; format?: (n: number) => string; height?: number; footer?: ReactNode }) {
  const all = series.flatMap((s) => s.values.filter(ok));
  if (labels.length === 0 || all.length === 0) return <p className="subtle">No data for this period yet.</p>;
  const max = Math.max(1e-9, ...all);
  const iw = W - PL - PR, ih = height - PT - PB;
  const band = iw / labels.length;
  const bw = Math.max(1, (band * 0.8) / series.length);
  const every = Math.ceil(labels.length / 8);
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${height}`} role="img" aria-label={label}>
        {yTicks(max).map((t) => { const y = PT + ih - (t / max) * ih; return <g key={t}><line className="grid-line" x1={PL} x2={W - PR} y1={y} y2={y} /><text x={PL - 6} y={y + 3} textAnchor="end">{format(t)}</text></g>; })}
        {labels.map((l, i) => (
          <g key={l + i}>
            {series.map((s, j) => {
              const v = s.values[i];
              if (!ok(v)) return null;
              const h = (v / max) * ih;
              return <rect key={s.key} x={PL + i * band + band * 0.1 + j * bw} y={PT + ih - h} width={bw} height={Math.max(0, h)} fill={s.color} rx={1}><title>{`${l} · ${s.label}: ${format(v)}`}</title></rect>;
            })}
            {i % every === 0 && <text x={PL + i * band + band / 2} y={height - 6} textAnchor="middle">{l.slice(5)}</text>}
          </g>
        ))}
      </svg>
      <Legend series={series} />
      {footer}
      <DataTable labels={labels} series={series} format={format} />
    </figure>
  );
}

/** Line chart with optional horizontal threshold lines (e.g. breaker warn/pause). */
export function LineChart({ labels, series, thresholds = [], label, format = (n) => String(n), height = H }: { labels: string[]; series: Series[]; thresholds?: Threshold[]; label: string; format?: (n: number) => string; height?: number }) {
  const all = series.flatMap((s) => s.values.filter(ok));
  if (labels.length === 0 || all.length === 0) return <p className="subtle">No data for this period yet.</p>;
  const max = Math.max(1e-9, ...all, ...thresholds.map((t) => t.value * 1.15));
  const iw = W - PL - PR, ih = height - PT - PB;
  const x = (i: number) => PL + (labels.length === 1 ? iw / 2 : (i / (labels.length - 1)) * iw);
  const y = (v: number) => PT + ih - (v / max) * ih;
  const every = Math.ceil(labels.length / 8);
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${height}`} role="img" aria-label={label}>
        {yTicks(max).map((t) => <g key={t}><line className="grid-line" x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} /><text x={PL - 6} y={y(t) + 3} textAnchor="end">{format(t)}</text></g>)}
        {thresholds.map((t) => <line key={t.label} x1={PL} x2={W - PR} y1={y(t.value)} y2={y(t.value)} stroke={t.color} strokeDasharray="5 4" strokeWidth={1.5}><title>{`${t.label}: ${format(t.value)}`}</title></line>)}
        {series.map((s) => {
          let d = '', pen = false;
          s.values.forEach((v, i) => { if (!ok(v)) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true; });
          return (
            <g key={s.key}>
              <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" />
              {s.values.map((v, i) => ok(v) ? <circle key={i} cx={x(i)} cy={y(v)} r={2.5} fill={s.color}><title>{`${labels[i]} · ${s.label}: ${format(v)}`}</title></circle> : null)}
            </g>
          );
        })}
        {labels.map((l, i) => i % every === 0 ? <text key={l + i} x={x(i)} y={height - 6} textAnchor="middle">{l.slice(5)}</text> : null)}
      </svg>
      <Legend series={series} thresholds={thresholds} />
      <DataTable labels={labels} series={series} format={format} />
    </figure>
  );
}

/** Horizontal meter with text value. */
export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max} aria-label={label} className="meter">
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}
