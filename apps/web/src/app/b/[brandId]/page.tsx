'use client';
import Link from 'next/link';
import { Card, PageHeader } from '@/components/ui/Card';
import { ErrorBanner, SkeletonCards, SkeletonRows } from '@/components/ui/Feedback';
import { DateRangePicker } from '@/components/ui/DateRangePicker';
import { BillingCard } from '@/components/overview/BillingCard';
import { OnboardingChecklist } from '@/components/overview/OnboardingChecklist';
import { OperatingBrief } from '@/components/overview/OperatingBrief';
import { OpportunitiesSummary } from '@/components/overview/OpportunitiesSummary';
import { DashboardKpis, DecisionsPanel, HealthPanel, Leaderboard, RevenueTrend, VolumeTrend } from '@/components/analytics/Analytics';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import { rangeLabel, rangeQuery, useDateRange } from '@/lib/range';
import { roleAtLeast } from '@/lib/session';
import type { BillingUsage, DashboardReport } from '@/lib/types';

export default function OverviewPage() {
  const { brandId, brand, currency, role } = useBrand();
  const [range, setRange] = useDateRange();
  const query = rangeQuery(range);
  const q = useApi<DashboardReport>(bp(brandId, '/reports/dashboard'), query);
  const billing = useApi<BillingUsage>(bp(brandId, '/billing/usage'));
  const r = q.data;
  const cur = r?.currency ?? currency;
  const refetch = q.loading && r ? 'refetching' : undefined;
  const canCreate = roleAtLeast(role, 'marketer');

  return (
    <>
      <PageHeader title={brand?.name ? `${brand.name} overview` : 'Overview'}
        description="Honest numbers: opens and clicks exclude bots and machine opens, revenue is credited only to human clicks, and every skipped email is explained."
        actions={<>
          <Link className="btn" href={`/b/${brandId}/reports`}>Full reports</Link>
          {canCreate && <Link className="btn btn-primary" href={`/b/${brandId}/campaigns/new`}>+ New campaign</Link>}
        </>} />
      <div className="filter-bar"><DateRangePicker value={range} onChange={setRange} /></div>
      <div className="stack-lg">
        <OnboardingChecklist />
        <OperatingBrief brandId={brandId} />
        <OpportunitiesSummary brandId={brandId} />
        {q.error && !r ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the overview" />
          : !r ? <SkeletonCards count={6} />
            : <div className={refetch} aria-busy={q.loading}>
              <DashboardKpis r={r} brandId={brandId} billing={billing.data}
                keys={['sent', 'deliveredRate', 'humanClickRate', 'attributedRevenue', 'revenuePerRecipient', 'netGrowth']} />
            </div>}

        <div className="grid grid-2">
          <Card title="Emails sent and delivered" actions={<span className="subtle">{rangeLabel(range)}</span>}>
            {r ? <div className={refetch}><VolumeTrend r={r} /></div> : q.error ? <p className="subtle">—</p> : <SkeletonRows rows={5} />}
          </Card>
          <Card title="Revenue" actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/reports#attribution`}>Compare models</Link>}>
            {r ? <div className={refetch}><RevenueTrend r={r} /></div> : q.error ? <p className="subtle">—</p> : <SkeletonRows rows={5} />}
          </Card>
        </div>

        <div className="grid grid-2">
          <Card title="Top campaigns" pad={false} actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/reports#leaders`}>See all</Link>}>
            <Leaderboard brandId={brandId} kind="campaigns" query={query} limit={5} currency={cur} compact />
          </Card>
          <Card title="Top flows" pad={false} actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/reports#leaders`}>See all</Link>}>
            <Leaderboard brandId={brandId} kind="flows" query={query} limit={5} currency={cur} compact />
          </Card>
        </div>

        <div className="grid grid-2">
          <Card title="Why mail wasn’t sent">
            <DecisionsPanel brandId={brandId} query={query} top={4} />
          </Card>
          <Card title="Deliverability health" actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/deliverability`}>Details</Link>}>
            <HealthPanel brandId={brandId} />
          </Card>
        </div>
        <BillingCard brandId={brandId} />
      </div>
    </>
  );
}
