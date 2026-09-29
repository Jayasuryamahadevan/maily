'use client';
/**
 * Inline-SVG charts (no chart library). Conventions (see the dataviz method):
 *  - one y-axis per chart, clean rounded ticks, hairline recessive grid;
 *  - bars ≤ 24px with a 4px rounded data end and a 2px gap; lines 2px; markers r=4 with a surface ring;
 *  - categorical colors come from --chart-1..4 in fixed order (never cycled), legends for ≥ 2 series;
 *  - hover AND keyboard (focus + ←/→) show one tooltip listing every series at that x;
 *  - every chart has an accessible label and a data table; nulls are gaps, never zeros.
 */
import { useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

type Num = number | null | undefined;
const ok = (n: Num): n is number => typeof n === 'number' && Number.isFinite(n);

/** The fixed categorical order. Assign by entity, never by rank. */
export const SERIES_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** "2026-09-03" → "Sep 3" (UTC, matching how the API keys days). */
export function dayLabel(l: string, withYear = false): string {
  if (!DATE_RE.test(l)) return l;
  return new Date(`${l}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
}

/** Rounded tick values from 0 to ≥ max (1-2-5 steps). */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const top = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

export function Sparkline({ values, label, width = 120, height = 32, color = 'var(--chart-1)' }: { values: Num[]; label: string; width?: number; height?: number; color?: string }) {
  const nums = values.filter(ok);
  if (nums.length < 2) return <span className="subtle" aria-label={`${label}: not enough data`}>—</span>;
  const max = Math.max(...nums), min = Math.min(0, ...nums);
  const span = max - min || 1;
  const step = width / Math.max(1, values.length - 1);
  let d = '';
  let pen = false;
  let last: [number, number] | null = null;
  values.forEach((v, i) => {
    if (!ok(v)) { pen = false; return; }
    const x = i * step, y = height - 3 - ((v - min) / span) * (height - 6);
    d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
    pen = true;
    last = [x, y];
  });
  const end = last as [number, number] | null;
  return (
    <svg className="chart" viewBox={`-3 0 ${width + 6} ${height}`} width={width} height={height} role="img" aria-label={`${label}: ${nums.length} points, min ${Math.min(...nums)}, max ${max}, latest ${nums[nums.length - 1]}`} style={{ width, height }}>
      <path d={d} fill="none" stroke="var(--text-3)" strokeOpacity={0.55} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      {end && <circle cx={end[0]} cy={end[1]} r={2.5} fill={color} />}
    </svg>
  );
}

export interface Series { key: string; label: string; color: string; values: Num[] }
export interface Threshold { value: number; label: string; color: string }

function DataTable({ labels, series, format, caption }: { labels: string[]; series: Series[]; format: (n: number) => string; caption?: string }) {
  return (
    <details className="disclosure mt-2">
      <summary className="subtle">Show data table</summary>
      <div className="table-wrap mt-2" style={{ maxHeight: 320 }}>
        <table className="table table-compact">
          {caption && <caption>{caption}</caption>}
          <thead><tr><th scope="col">{labels.every((l) => DATE_RE.test(l)) ? 'Date' : 'Item'}</th>{series.map((s) => <th key={s.key} scope="col" className="num">{s.label}</th>)}</tr></thead>
          <tbody>
            {labels.map((l, i) => (
              <tr key={l + i}><th scope="row" style={{ fontWeight: 400 }}>{dayLabel(l, true)}</th>{series.map((s) => { const v = s.values[i]; return <td key={s.key} className="num">{ok(v) ? format(v) : '—'}</td>; })}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Legend({ series, thresholds, kind }: { series: Series[]; thresholds?: Threshold[]; kind: 'bar' | 'line' }) {
  if (series.length < 2 && !thresholds?.length) return null;
  return (
    <div className="legend" aria-hidden="true">
      {series.map((s) => <span key={s.key}>{kind === 'bar' ? <span className="legend-swatch" style={{ background: s.color }} /> : <span className="line-key" style={{ borderColor: s.color, marginRight: 5, verticalAlign: 3 }} />}{s.label}</span>)}
      {thresholds?.map((t) => <span key={t.label}><span className="legend-line" style={{ borderColor: t.color }} />{t.label}</span>)}
    </div>
  );
}

const W = 640, H = 200, PL = 48, PR = 12, PT = 10, PB = 24;

/** Pointer + keyboard index tracking shared by the bar and line charts. */
function useHover(n: number, xOf: (i: number) => number) {
  const [idx, setIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    const vx = ((e.clientX - r.left) / r.width) * W;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < n; i++) { const d = Math.abs(xOf(i) - vx); if (d < bestD) { best = i; bestD = d; } }
    setIdx(best);
  };
  const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    const cur = idx ?? n - 1;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = Math.min(n - 1, cur + 1);
    else if (e.key === 'ArrowLeft') next = Math.max(0, cur - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') { setIdx(null); return; }
    if (next === null) return;
    e.preventDefault();
    setIdx(next);
  };
  return {
    idx, svgRef,
    svgProps: {
      ref: svgRef, tabIndex: 0, onPointerMove, onPointerLeave: () => setIdx(null), onKeyDown,
      onFocus: () => setIdx((i) => i ?? n - 1), onBlur: () => setIdx(null),
    },
  };
}

function Tip({ id, idx, x, labels, series, format }: { id: string; idx: number | null; x: number; labels: string[]; series: Series[]; format: (n: number) => string }) {
  if (idx === null) return <div id={id} className="sr-only" aria-live="polite" />;
  const pct = (x / W) * 100;
  const shift = pct > 70 ? '-100%' : pct < 30 ? '0%' : '-50%';
  return (
    <div id={id} className="chart-tip" style={{ left: `${pct}%`, transform: `translateX(${shift})` }} aria-live="polite">
      <div className="chart-tip-title">{dayLabel(labels[idx] ?? '', true)}</div>
      {series.map((s) => {
        const v = s.values[idx];
        return <div key={s.key} className="chart-tip-row"><span className="line-key" style={{ borderColor: s.color }} /><strong>{ok(v) ? format(v) : '—'}</strong><span className="k">{s.label}</span></div>;
      })}
    </div>
  );
}

function XLabels({ labels, x, height }: { labels: string[]; x: (i: number) => number; height: number }) {
  const every = Math.max(1, Math.ceil(labels.length / 7));
  return <>{labels.map((l, i) => i % every === 0
    ? <text key={l + i} x={x(i)} y={height - 6} textAnchor="middle">{dayLabel(l)}</text> : null)}</>;
}

/** Rounded-top bar path: 4px radius at the data end, square at the baseline. */
function barPath(x: number, y: number, w: number, h: number) {
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + w - r},${y} Q${x + w},${y} ${x + w},${y + r} L${x + w},${y + h} Z`;
}

/** Grouped column chart over categories (usually days). */
export function BarChart({ labels, series, label, format = (n) => String(Math.round(n)), height = H, footer }: { labels: string[]; series: Series[]; label: string; format?: (n: number) => string; height?: number; footer?: ReactNode }) {
  const tipId = useId();
  const iw = W - PL - PR, ih = height - PT - PB;
  const band = labels.length ? iw / labels.length : iw;
  const xMid = (i: number) => PL + i * band + band / 2;
  const hover = useHover(labels.length, xMid);
  const all = series.flatMap((s) => s.values.filter(ok));
  if (labels.length === 0 || all.length === 0) return <p className="subtle">No data for this period yet.</p>;
  const ticks = niceTicks(Math.max(...all));
  const max = ticks[ticks.length - 1]!;
  const gap = series.length > 1 ? 2 : 0;
  const bw = Math.max(1, Math.min(24, (band * 0.72 - gap * (series.length - 1)) / series.length));
  const groupW = bw * series.length + gap * (series.length - 1);
  const y = (v: number) => PT + ih - (v / max) * ih;
  return (
    <figure className="chart-fig">
      <svg className="chart" viewBox={`0 0 ${W} ${height}`} role="img" aria-label={`${label}. Use left and right arrow keys to read values.`} aria-describedby={tipId} {...hover.svgProps}>
        {ticks.map((t) => <g key={t}><line className="grid-line" x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} /><text x={PL - 6} y={y(t) + 3} textAnchor="end">{format(t)}</text></g>)}
        {hover.idx !== null && <rect x={PL + hover.idx * band} y={PT} width={band} height={ih} fill="var(--surface-2)" />}
        {labels.map((l, i) => (
          <g key={l + i}>
            {series.map((s, j) => {
              const v = s.values[i];
              if (!ok(v) || v <= 0) return null;
              const x0 = xMid(i) - groupW / 2 + j * (bw + gap);
              return <path key={s.key} d={barPath(x0, y(v), bw, y(0) - y(v))} fill={s.color} />;
            })}
          </g>
        ))}
        <line className="axis-line" x1={PL} x2={W - PR} y1={y(0)} y2={y(0)} />
        <XLabels labels={labels} x={xMid} height={height} />
      </svg>
      <Tip id={tipId} idx={hover.idx} x={hover.idx === null ? 0 : xMid(hover.idx)} labels={labels} series={series} format={format} />
      <Legend series={series} kind="bar" />
      {footer}
      <DataTable labels={labels} series={series} format={format} />
    </figure>
  );
}

/** Line chart (one y-scale) with optional horizontal threshold lines (e.g. breaker warn/pause). */
export function LineChart({ labels, series, thresholds = [], label, format = (n) => String(n), height = H, area }: { labels: string[]; series: Series[]; thresholds?: Threshold[]; label: string; format?: (n: number) => string; height?: number; area?: boolean }) {
  const tipId = useId();
  const iw = W - PL - PR, ih = height - PT - PB;
  const x = (i: number) => PL + (labels.length <= 1 ? iw / 2 : (i / (labels.length - 1)) * iw);
  const hover = useHover(labels.length, x);
  const all = series.flatMap((s) => s.values.filter(ok));
  if (labels.length === 0 || all.length === 0) return <p className="subtle">No data for this period yet.</p>;
  const ticks = niceTicks(Math.max(...all, ...thresholds.map((t) => t.value * 1.1)));
  const max = ticks[ticks.length - 1]!;
  const y = (v: number) => PT + ih - (v / max) * ih;
  return (
    <figure className="chart-fig">
      <svg className="chart" viewBox={`0 0 ${W} ${height}`} role="img" aria-label={`${label}. Use left and right arrow keys to read values.`} aria-describedby={tipId} {...hover.svgProps}>
        {ticks.map((t) => <g key={t}><line className="grid-line" x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} /><text x={PL - 6} y={y(t) + 3} textAnchor="end">{format(t)}</text></g>)}
        {thresholds.map((t) => <line key={t.label} x1={PL} x2={W - PR} y1={y(t.value)} y2={y(t.value)} stroke={t.color} strokeDasharray="5 4" strokeWidth={1.5}><title>{`${t.label}: ${format(t.value)}`}</title></line>)}
        <line className="axis-line" x1={PL} x2={W - PR} y1={y(0)} y2={y(0)} />
        {series.map((s) => {
          let d = '', pen = false, fill = '', start = -1, lastI = -1;
          s.values.forEach((v, i) => {
            if (!ok(v)) { pen = false; return; }
            d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `;
            if (start < 0) start = i;
            lastI = i;
            pen = true;
          });
          if (area && series.length === 1 && start >= 0 && s.values.every((v, i) => i < start || i > lastI || ok(v))) {
            fill = `${d} L${x(lastI).toFixed(1)},${y(0)} L${x(start).toFixed(1)},${y(0)} Z`;
          }
          const lastV = s.values[lastI];
          return (
            <g key={s.key}>
              {fill && <path d={fill} fill={s.color} fillOpacity={0.1} stroke="none" />}
              <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {lastI >= 0 && ok(lastV) && hover.idx === null && <circle cx={x(lastI)} cy={y(lastV)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} />}
            </g>
          );
        })}
        {hover.idx !== null && (
          <g>
            <line className="crosshair" x1={x(hover.idx)} x2={x(hover.idx)} y1={PT} y2={PT + ih} />
            {series.map((s) => { const v = s.values[hover.idx!]; return ok(v) ? <circle key={s.key} cx={x(hover.idx!)} cy={y(v)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} /> : null; })}
          </g>
        )}
        <XLabels labels={labels} x={x} height={height} />
      </svg>
      <Tip id={tipId} idx={hover.idx} x={hover.idx === null ? 0 : x(hover.idx)} labels={labels} series={series} format={format} />
      <Legend series={series} thresholds={thresholds} kind="line" />
      <DataTable labels={labels} series={series} format={format} />
    </figure>
  );
}

export interface HBarItem { key: string; label: ReactNode; value: number; display?: string; sub?: ReactNode; color?: string }

/**
 * Ranked horizontal bars as a list (names read as text, not squeezed axis labels). Values are
 * printed at the end of each row, so the chart needs no separate table view.
 */
export function HBarList({ items, label, format = (n) => String(n), color = 'var(--chart-1)', max: maxIn }: { items: HBarItem[]; label: string; format?: (n: number) => string; color?: string; max?: number }) {
  if (items.length === 0) return <p className="subtle">Nothing to show for this period.</p>;
  const max = maxIn ?? Math.max(1e-9, ...items.map((i) => i.value));
  return (
    <ul className="hbars" aria-label={label}>
      {items.map((it) => (
        <li key={it.key}>
          <div className="hbar-head"><span className="grow">{it.label}</span><span className="v">{it.display ?? format(it.value)}</span></div>
          <div className="hbar-track" aria-hidden="true"><span className="hbar-fill" style={{ width: `${Math.max(0, Math.min(100, (it.value / max) * 100))}%`, background: it.color ?? color }} /></div>
          {it.sub && <div className="hbar-sub">{it.sub}</div>}
        </li>
      ))}
    </ul>
  );
}

/** Horizontal meter with text value. `tone` shifts the fill for warning/critical usage. */
export function Meter({ value, max, label, tone }: { value: number; max: number; label: string; tone?: 'warn' | 'danger' }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max} aria-label={label} className="meter">
      <span style={{ width: `${pct}%`, background: tone === 'danger' ? 'var(--danger)' : tone === 'warn' ? 'var(--warn)' : undefined }} />
    </div>
  );
}
