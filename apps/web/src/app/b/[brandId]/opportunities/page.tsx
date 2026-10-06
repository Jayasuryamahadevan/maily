'use client';
import { useEffect } from 'react';
import { LineChart, SERIES_COLORS, dayLabel } from '@/components/charts/Charts';
import { OpportunityCard } from '@/components/opportunities/OpportunityCard';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, EmptyState, ErrorBanner, SkeletonCards } from '@/components/ui/Feedback';
import { Kpi } from '@/components/ui/Kpi';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtInt, fmtMoney, fmtRelative } from '@/lib/format';
import { useApi, useMutation } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import type { Opportunity, OpportunitiesResponse, OpportunityHistoryPoint } from '@/lib/types';

export default function OpportunitiesPage() {
  const { brandId, currency: brandCurrency, role } = useBrand();
  const q = useApi<OpportunitiesResponse>(bp(brandId, '/opportunities'));
  const hist = useApi<{ days: number; data: OpportunityHistoryPoint[] }>(bp(brandId, '/opportunities/history'), { days: 90 });
  const canAct = roleAtLeast(role, 'marketer');
  const refresh = useMutation(async () => {
    await api.post(bp(brandId, '/opportunities/refresh'));
    q.reload();
  });
  const data = q.data;
  const report = data?.report;
  const currency = report?.currency ?? brandCurrency;
  const reload = q.reload;
  const reloadHistory = hist.reload;

  // While a background recompute is queued or running, check back every few seconds.
  const waiting = data?.refreshing === true;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => { reload(); reloadHistory(); }, 4_000);
    return () => clearInterval(t);
  }, [waiting, reload, reloadHistory]);

  const all = report?.opportunities ?? [];
  const group = (pred: (o: Opportunity) => boolean) => all.filter(pred);
  const open = group((o) => o.state === 'open' && !o.dismissal);
  const covered = group((o) => o.state === 'covered' && !o.dismissal && o.key !== 'tracking_gap');
  const thin = group((o) => o.state === 'insufficient_data' && !o.dismissal);
  const dismissed = group((o) => !!o.dismissal);
  const checkout = all.find((o) => o.key === 'abandoned_checkout');
  const points = hist.data?.data ?? [];

  const card = (o: Opportunity) => <OpportunityCard key={o.key} o={o} brandId={brandId} currency={currency} canAct={canAct} onChanged={q.reload} />;

  return (
    <>
      <PageHeader title="Revenue opportunities"
        description="Where this brand is leaving money on the table, built only from your own store and email data. Every figure says what it is: a fact, a clearly labelled planning scenario, or revenue your live flows actually earned."
        actions={<>
          {data?.computedAt && <span className="subtle small" title={new Date(data.computedAt).toLocaleString()}>Updated {fmtRelative(data.computedAt)}</span>}
          <Button onClick={() => void refresh.run()} loading={refresh.pending || waiting} disabled={waiting}>{waiting ? 'Recomputing…' : 'Refresh'}</Button>
        </>} />
      <div className="stack-lg">
        <ErrorBanner error={refresh.error} title="Couldn’t start a refresh" />
        {q.error && !data ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load opportunities" />
          : !data ? <SkeletonCards count={4} height={160} />
            : !report ? (
              <div className="card">
                <EmptyState icon="◎" title={data.status === 'computing' ? 'Finding opportunities…' : 'No analysis yet'}
                  action={data.status !== 'computing' && <Button variant="primary" loading={refresh.pending} onClick={() => void refresh.run()}>Analyse this brand</Button>}>
                  Relay reads your orders, checkouts, product views, subscribers and email history, then lists concrete opportunities with the evidence behind each one. It runs in the background and usually takes under a minute.
                </EmptyState>
              </div>
            ) : (
              <>
                {data.stale && <Alert tone="warn" title="This analysis is more than a day old">Press Refresh to recompute it from the latest data.</Alert>}
                <div className="grid grid-kpi">
                  <Kpi label="Open opportunities (planning total)" value={report.totals.openEstimate} format={(n) => `${fmtMoney(n, currency)}/mo`}
                    sub={`${fmtInt(report.totals.open)} open`}
                    tip="Sum of the planning scenarios of open opportunities over the same 30-day window. Scenarios use declared rates (listed below), not forecasts." />
                  <Kpi label="Realized by live flows (30d)" value={report.totals.realized} format={(n) => fmtMoney(n, currency)}
                    sub={`${fmtInt(report.totals.covered)} opportunit${report.totals.covered === 1 ? 'y' : 'ies'} covered`}
                    tip="Revenue attributed (your brand’s attribution model) to the live flows that cover these opportunities." />
                  <Kpi label="Abandoned checkout value (30d)" value={checkout?.valueAtStake?.amount ?? null} format={(n) => fmtMoney(n, currency)}
                    reason="No abandoned checkouts from subscribers in the window" tip="A fact: the summed value of checkouts from emailable subscribers that ended without an order within 24 hours." />
                  <Kpi label="Dismissed" value={report.totals.dismissed} format={fmtInt} sub="hidden on purpose" />
                </div>

                {points.length > 1 && (
                  <Card title="Is acting on opportunities paying off?">
                    <LineChart label="Open planning total and realized revenue by day" format={(n) => fmtMoney(n, currency)}
                      labels={points.map((p) => dayLabel(p.day))}
                      series={[
                        { key: 'open', label: 'Open planning total (per month)', color: SERIES_COLORS[1], values: points.map((p) => p.totals.openEstimate) },
                        { key: 'realized', label: 'Realized by live flows (30d)', color: SERIES_COLORS[0], values: points.map((p) => p.totals.realized) },
                      ]} />
                    <p className="subtle small mt-2">When a flow goes live, its opportunity moves from the planning total to measured revenue.</p>
                  </Card>
                )}

                <section className="stack" aria-labelledby="open-h">
                  <h2 id="open-h">Open</h2>
                  {open.length === 0
                    ? <div className="card"><EmptyState icon="✓" title="Nothing open">Every opportunity Relay can measure is covered, too small to act on yet, or dismissed.</EmptyState></div>
                    : open.map(card)}
                </section>

                {covered.length > 0 && (
                  <section className="stack" aria-labelledby="covered-h">
                    <h2 id="covered-h">Covered by live flows</h2>
                    {covered.map(card)}
                  </section>
                )}

                {thin.length > 0 && (
                  <section className="stack" aria-labelledby="thin-h">
                    <h2 id="thin-h">Not enough data yet</h2>
                    <p className="subtle">These are below the minimum size worth acting on (or the share is too small to matter). They will appear as open opportunities when the data grows.</p>
                    {thin.map(card)}
                  </section>
                )}

                {dismissed.length > 0 && (
                  <details className="card card-pad">
                    <summary><strong>Dismissed ({dismissed.length})</strong></summary>
                    <div className="stack mt-2">{dismissed.map(card)}</div>
                  </details>
                )}

                <Card title="How Relay sizes opportunities">
                  <div className="stack-sm">
                    <p className="subtle">Counts only include people you can actually email: subscribed, with an address, and not suppressed. A checkout or product view counts as abandoned after 24 hours without an order. Windows are the last 30 days unless the evidence says otherwise.</p>
                    <p className="subtle">Planning scenarios use these declared rates until a live flow produces measured results. They are deliberately conservative and never shown as predictions:</p>
                    <ul className="list-disc">
                      {data.scenarios.map((s) => <li key={s.key} className="small">{s.description}</li>)}
                    </ul>
                  </div>
                </Card>
              </>
            )}
      </div>
    </>
  );
}
