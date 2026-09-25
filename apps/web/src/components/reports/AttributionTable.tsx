'use client';
import { Badge } from '@/components/ui/Status';
import { Unavailable } from '@/components/ui/Tooltip';
import { fmtInt, fmtMoney, fmtPct, humanize } from '@/lib/format';
import type { AttributionModelResult, AttributionReport, BrandSettings } from '@/lib/types';

export const isIndustry = (m: AttributionModelResult) =>
  m.isIndustryDefault === true || /raw[_ -]?open/i.test(m.key) || /industry/i.test(m.label);

export const isBrandDefault = (m: AttributionModelResult, a?: BrandSettings['attribution']) =>
  m.isDefault === true || (!!a && m.touch === a.touch && m.windowHours === a.windowHours && m.humanOnly !== false && !isIndustry(m));

function touchLabel(m: AttributionModelResult) {
  if (isIndustry(m)) return 'Any open (incl. Apple MPP & bots)';
  if (m.touch === 'click') return `Human click${m.humanOnly === false ? ' (incl. bots)' : ''}`;
  if (m.touch === 'click_or_human_open') return 'Human click or human open';
  return m.touch ? humanize(m.touch) : '—';
}

function windowLabel(h?: number) {
  if (h === undefined) return '—';
  return h % 24 === 0 ? `${h / 24} day${h === 24 ? '' : 's'}` : `${h}h`;
}

export function AttributionTable({ report, attribution, currency }: { report: AttributionReport; attribution?: BrandSettings['attribution']; currency: string }) {
  const truth = report.shopifyTruth;
  const max = Math.max(1, ...report.models.map((m) => m.revenue), truth?.revenue ?? 0);
  return (
    <div className="table-wrap">
      <table className="table">
        <caption>
          “Share of store” = attributed revenue ÷ total Shopify revenue in the same period. Any model that credits email with a large share of all store revenue deserves scepticism.
        </caption>
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Touch counted</th>
            <th scope="col">Window</th>
            <th scope="col" className="num">Attributed revenue</th>
            <th scope="col" className="num">Orders</th>
            <th scope="col" className="num">Share of store</th>
            <th scope="col" style={{ minWidth: 160 }}><span className="sr-only">Revenue bar</span></th>
          </tr>
        </thead>
        <tbody>
          {report.models.map((m) => {
            const ind = isIndustry(m);
            const def = isBrandDefault(m, attribution);
            const share = truth && truth.revenue > 0 ? m.revenue / truth.revenue : null;
            return (
              <tr key={m.key} style={ind ? { background: 'var(--warn-soft)' } : def ? { background: 'var(--accent-soft)' } : undefined}>
                <th scope="row" style={{ fontWeight: 500 }}>
                  <div>{m.label}</div>
                  <div className="row mt-2" style={{ gap: 4 }}>
                    {def && <Badge tone="accent" icon="★">Your model</Badge>}
                    {ind && <Badge tone="warn" icon="▲">Industry default — inflated</Badge>}
                  </div>
                </th>
                <td>{touchLabel(m)}</td>
                <td className="nowrap">{windowLabel(m.windowHours)}</td>
                <td className="num">{fmtMoney(m.revenue, currency)}</td>
                <td className="num">{fmtInt(m.orders)}</td>
                <td className="num">{share === null ? <Unavailable reason={truth ? 'No Shopify revenue in this period' : 'Connect Shopify to compare against order truth'} /> : fmtPct(share)}</td>
                <td><Bar value={m.revenue} max={max} tone={ind ? 'var(--chart-3)' : 'var(--chart-1)'} label={`${m.label}: ${fmtMoney(m.revenue, currency)}`} /></td>
              </tr>
            );
          })}
          <tr style={{ borderTop: '2px solid var(--border-strong)' }}>
            <th scope="row" style={{ fontWeight: 600 }}>Shopify order truth <div className="subtle" style={{ fontWeight: 400 }}>All store orders in the period</div></th>
            <td colSpan={2} className="subtle">Source of truth, not a model</td>
            {truth ? (
              <>
                <td className="num"><strong>{fmtMoney(truth.revenue, currency)}</strong></td>
                <td className="num"><strong>{fmtInt(truth.orders)}</strong></td>
                <td className="num">100%</td>
                <td><Bar value={truth.revenue} max={max} tone="var(--chart-2)" label={`Shopify total: ${fmtMoney(truth.revenue, currency)}`} /></td>
              </>
            ) : (
              <td colSpan={4} className="subtle">Connect Shopify to compare every model against real orders.</td>
            )}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function Bar({ value, max, tone, label }: { value: number; max: number; tone: string; label: string }) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div role="img" aria-label={label} style={{ height: 12, background: 'var(--surface-3)', borderRadius: 999, overflow: 'hidden' }}>
      <div style={{ width: `${pct}%`, height: '100%', background: tone, borderRadius: 999 }} />
    </div>
  );
}
