'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, EmptyState, ErrorBanner, SkeletonCards, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Kpi } from '@/components/ui/Kpi';
import { Badge } from '@/components/ui/Status';
import { InfoTip } from '@/components/ui/Tooltip';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtInt, fmtMoney, fmtPct, humanize, safeRatio } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { Flow, FlowReport } from '@/lib/types';

const MIN_N = 100;

export default function FlowReportPage() {
  const { flowId } = useParams<{ flowId: string }>();
  const { brandId, currency: brandCurrency } = useBrand();
  const [days, setDays] = useState('30');
  const flow = useApi<Flow>(bp(brandId, `/flows/${flowId}`));
  const rep = useApi<FlowReport>(bp(brandId, `/flows/${flowId}/report`), { days });
  const r = rep.data;
  const currency = r?.currency ?? brandCurrency;

  return (
    <>
      <PageHeader
        breadcrumbs={<><Link href={`/b/${brandId}/flows`}>Flows</Link> / <Link href={`/b/${brandId}/flows/${flowId}`}>{flow.data?.name ?? 'Flow'}</Link></>}
        title="Flow report"
        description="Sends, skips (with the reason for each), human vs bot clicks and attributed revenue per email step — plus the holdout comparison that shows what the flow actually caused."
        actions={<SegControl label="Period" value={days} onChange={setDays} options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]} />}
      />
      {rep.error ? <ErrorBanner error={rep.error} onRetry={rep.reload} />
        : !r ? <><SkeletonCards count={4} /><div className="card card-pad mt-4"><SkeletonRows rows={4} /></div></>
        : (
          <div className="stack-lg">
            <div className="grid grid-kpi">
              <Kpi label="Entered" value={r.entered} format={fmtInt} sub={`last ${r.days} days`} />
              <Kpi label="Emails sent" value={r.totals?.sent ?? r.nodes.reduce((s, n) => s + n.sent, 0)} format={fmtInt} />
              <Kpi label="Human clicks" value={r.totals?.humanClicks ?? r.nodes.reduce((s, n) => s + n.humanClicks, 0)} format={fmtInt}
                tip="Clicks from security scanners and link prefetchers are detected and excluded." />
              <Kpi label="Attributed revenue" value={r.totals?.revenue ?? r.nodes.reduce((s, n) => s + n.revenue, 0)} format={(n) => fmtMoney(n, currency)}
                sub={`${fmtInt(r.totals?.orders ?? 0)} orders`} tip="Orders attributed to a human click on an email from this flow. Attribution is not causation — see the holdout comparison." />
            </div>

            <HoldoutCard r={r} />

            <Card title="Email steps" id="steps" pad={false}>
              {r.nodes.length === 0 ? <EmptyState icon="✉" title="No email steps">This flow has no send-email steps yet.</EmptyState> : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr>
                      <th scope="col">Step</th><th scope="col" className="num">Reached</th><th scope="col" className="num">Sent</th>
                      <th scope="col">Skipped</th><th scope="col" className="num">Delivered</th>
                      <th scope="col" className="num">Human clicks</th><th scope="col" className="num">Bot clicks</th>
                      <th scope="col" className="num">Orders</th><th scope="col" className="num">Revenue</th>
                    </tr></thead>
                    <tbody>
                      {r.nodes.map((n) => {
                        const skipped = Object.entries(n.skipped ?? {}).sort((a, b) => b[1] - a[1]);
                        return (
                          <tr key={n.nodeId}>
                            <td><strong>{n.label ?? n.nodeId}</strong><div className="subtle"><code>{n.nodeId}</code></div></td>
                            <td className="num">{fmtInt(n.reached)}</td>
                            <td className="num">{fmtInt(n.sent)}</td>
                            <td>
                              {skipped.length === 0 ? <span className="subtle">none</span> : (
                                <ul className="list-plain small">{skipped.map(([reason, c]) => <li key={reason}>{humanize(reason)}: <span className="num">{fmtInt(c)}</span></li>)}</ul>
                              )}
                              {(n.deferred ?? 0) > 0 && <div className="subtle">{fmtInt(n.deferred)} deferred</div>}
                              {(n.failed ?? 0) > 0 && <div className="tone-danger small">{fmtInt(n.failed)} failed</div>}
                            </td>
                            <td className="num">{fmtInt(n.delivered)}</td>
                            <td className="num">{fmtInt(n.humanClicks)}</td>
                            <td className="num subtle">{fmtInt(n.botClicks)}</td>
                            <td className="num">{fmtInt(n.orders)}</td>
                            <td className="num">{fmtMoney(n.revenue, currency)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>
        )}
    </>
  );
}

function HoldoutCard({ r }: { r: FlowReport }) {
  const t = r.treated ?? null;
  const h = r.holdout;
  return (
    <Card title={<>Incrementality (holdout) <InfoTip>Held-out entrants get no emails. Conversion = placed an order after entering the flow, within the period. The difference between the groups is what the flow caused.</InfoTip></>} id="holdout">
      {!h ? (
        <Alert tone="info">No holdout group. Set a holdout % in the flow’s entry rules to measure lift — attributed revenue alone over-credits email.</Alert>
      ) : (
        <div className="stack-sm">
          <div className="table-wrap">
            <table className="table table-compact">
              <thead><tr><th scope="col">Group</th><th scope="col" className="num">Profiles</th><th scope="col" className="num">Converted</th><th scope="col" className="num">Rate</th></tr></thead>
              <tbody>
                <tr><td>Received emails</td><td className="num">{fmtInt(t?.n)}</td><td className="num">{fmtInt(t?.converted)}</td><td className="num">{fmtPct(safeRatio(t?.converted, t?.n))}</td></tr>
                <tr><td>Holdout ({r.holdoutPercent ?? '—'}%)</td><td className="num">{fmtInt(h.n)}</td><td className="num">{fmtInt(h.converted)}</td><td className="num">{fmtPct(safeRatio(h.converted, h.n))}</td></tr>
              </tbody>
            </table>
          </div>
          {r.lift ? (
            <div className="row">
              <strong>Lift: {fmtPct(r.lift.absoluteLift)} points{r.lift.relativeLift !== null ? ` (${r.lift.relativeLift >= 0 ? '+' : ''}${fmtPct(r.lift.relativeLift)} relative)` : ''}</strong>
              {r.lift.significant ? <Badge tone="ok" icon="✓">Statistically significant (|z| = {Math.abs(r.lift.z).toFixed(2)})</Badge>
                : <Badge tone="warn">Not significant yet (|z| = {Math.abs(r.lift.z).toFixed(2)} &lt; 1.96)</Badge>}
            </div>
          ) : (
            <p className="subtle">Lift needs at least {MIN_N} profiles in each group before it is shown; smaller samples are mostly noise.</p>
          )}
        </div>
      )}
    </Card>
  );
}
