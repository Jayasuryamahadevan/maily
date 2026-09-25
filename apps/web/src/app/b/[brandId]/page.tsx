'use client';
import { useState } from 'react';
import { BarChart, Sparkline } from '@/components/charts/Charts';
import { Card, PageHeader } from '@/components/ui/Card';
import { ErrorBanner, SkeletonCards, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Kpi } from '@/components/ui/Kpi';
import { BillingCard } from '@/components/overview/BillingCard';
import { OnboardingChecklist } from '@/components/overview/OnboardingChecklist';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import { fmtCompact, fmtInt, fmtMoney, fmtPct, safeRatio } from '@/lib/format';
import type { OverviewReport } from '@/lib/types';

export default function OverviewPage() {
  const { brandId, brand, currency } = useBrand();
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const q = useApi<OverviewReport>(bp(brandId, '/reports/overview'), { days });
  const r = q.data;
  const t = r?.totals;
  const daily = r?.daily ?? [];
  const cur = r?.currency ?? currency;
  const labels = daily.map((d) => d.date);
  const series = (k: keyof (typeof daily)[number]) => daily.map((d) => (typeof d[k] === 'number' ? (d[k] as number) : null));
  const attr = brand?.settings?.attribution;
  const model = attr ? `${attr.touch === 'click' ? 'human click' : 'human click or human open'}, ${attr.windowHours}h window` : undefined;
  const noData = q.error ? `Couldn’t load: ${q.error}` : 'No data for this period yet';

  return (
    <>
      <PageHeader title="Overview" description="Honest numbers: clicks exclude bots and security scanners, and revenue is only credited to human clicks inside your attribution window."
        actions={<SegControl label="Period" value={days} onChange={setDays} options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]} />} />
      <div className="stack-lg">
        <OnboardingChecklist />
        {q.error && !r && <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the overview" />}
        {!r && !q.error ? <SkeletonCards count={6} /> : (
          <div className="grid grid-kpi" aria-live="polite">
            <Kpi label="Sent" value={t?.sent} format={fmtInt} reason={noData}><Sparkline values={series('sent')} label="Sent per day" /></Kpi>
            <Kpi label="Delivered" value={t?.delivered} format={fmtInt} reason={noData} sub={t ? `${fmtPct(safeRatio(t.delivered, t.sent))} of sent` : undefined}><Sparkline values={series('delivered')} label="Delivered per day" /></Kpi>
            <Kpi label="Human clicks" value={t?.humanClicks} format={fmtInt} reason={noData}
              tip="Clicks by people. Security-scanner and link-checker clicks are detected and excluded."
              sub={typeof t?.botClicks === 'number' ? `${fmtInt(t.botClicks)} bot clicks excluded` : undefined}><Sparkline values={series('humanClicks')} label="Human clicks per day" /></Kpi>
            <Kpi label="Revenue attributed" value={t?.revenue} format={(n) => fmtMoney(n, cur)} reason={noData} sub={model ? `Model: ${model}` : undefined}
              tip="Orders credited to email via a ledger entry linking the order to a specific human click. See Reports to compare models."><Sparkline values={series('revenue')} label="Attributed revenue per day" /></Kpi>
            <Kpi label="Unsubscribes" value={t?.unsubscribes} format={fmtInt} reason={noData} sub={t ? `${fmtPct(safeRatio(t.unsubscribes, t.delivered))} of delivered` : undefined}><Sparkline values={series('unsubscribes')} label="Unsubscribes per day" /></Kpi>
            <Kpi label="Complaints" value={t?.complaints} format={fmtInt} reason={noData} sub={t ? `${fmtPct(safeRatio(t.complaints, t.delivered), 3)} complaint rate` : undefined}
              tip="Spam reports from mailbox providers. Relay throttles at 0.08% and pauses at 0.2%, well below Gmail’s 0.3% limit."><Sparkline values={series('complaints')} label="Complaints per day" color="var(--chart-3)" /></Kpi>
          </div>
        )}
        <div className="grid grid-2">
          <Card title="Sent vs delivered per day">
            {!r ? (q.error ? <p className="subtle">—</p> : <SkeletonRows rows={4} />) : (
              <BarChart labels={labels} label={`Daily sent and delivered emails, last ${days} days`} format={fmtCompact}
                series={[{ key: 'sent', label: 'Sent', color: 'var(--chart-1)', values: series('sent') }, { key: 'delivered', label: 'Delivered', color: 'var(--chart-2)', values: series('delivered') }]} />
            )}
          </Card>
          <Card title="Human clicks per day">
            {!r ? (q.error ? <p className="subtle">—</p> : <SkeletonRows rows={4} />) : (
              <BarChart labels={labels} label={`Daily human clicks, last ${days} days`} format={fmtCompact}
                series={[{ key: 'hc', label: 'Human clicks', color: 'var(--chart-2)', values: series('humanClicks') }]} />
            )}
          </Card>
        </div>
        <BillingCard brandId={brandId} />
      </div>
    </>
  );
}
