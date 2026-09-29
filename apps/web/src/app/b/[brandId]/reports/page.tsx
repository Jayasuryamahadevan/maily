'use client';
import Link from 'next/link';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, Loadable, SkeletonCards, SkeletonRows } from '@/components/ui/Feedback';
import { DateRangePicker } from '@/components/ui/DateRangePicker';
import { AttributionTable, isBrandDefault, isIndustry } from '@/components/reports/AttributionTable';
import {
  ChannelSplitPanel, DashboardKpis, DecisionsPanel, EngagementTrend, GrowthTrend, HealthPanel, Leaderboard, RevenueTrend, VolumeTrend,
} from '@/components/analytics/Analytics';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import { fmtMoney } from '@/lib/format';
import { rangeDays, rangeLabel, rangeQuery, useDateRange } from '@/lib/range';
import type { AttributionReport, BillingUsage, DashboardReport } from '@/lib/types';

const SECTIONS = [
  ['kpis', 'Key metrics'], ['trends', 'Trends'], ['channels', 'Campaigns vs flows'], ['leaders', 'Top campaigns & flows'],
  ['decisions', 'Why mail wasn’t sent'], ['health', 'Deliverability'], ['attribution', 'Attribution models'],
] as const;

export default function ReportsPage() {
  const { brandId, brand, currency } = useBrand();
  const [range, setRange] = useDateRange();
  const query = rangeQuery(range);
  const dash = useApi<DashboardReport>(bp(brandId, '/reports/dashboard'), query);
  const billing = useApi<BillingUsage>(bp(brandId, '/billing/usage'));
  // The attribution comparison recomputes a trailing window (it has no from/to): use the same length.
  const attrDays = Math.min(365, rangeDays(range));
  const attr = useApi<AttributionReport>(bp(brandId, '/reports/attribution'), { days: attrDays });
  const r = dash.data;
  const cur = r?.currency ?? currency;
  const acur = attr.data?.currency ?? currency;
  const ind = attr.data?.models.find(isIndustry);
  const mine = attr.data?.models.find((m) => isBrandDefault(m, brand?.settings?.attribution));
  const inflation = ind && mine && mine.revenue > 0 ? ind.revenue / mine.revenue : null;
  const refetch = dash.loading && r ? 'refetching' : undefined;

  return (
    <div className="reports-page">
      <PageHeader title="Analytics" breadcrumbs={<Link href={`/b/${brandId}`}>Overview</Link>}
        description="Delivery, human engagement, and revenue — with the evidence behind every number." />
      <div className="filter-bar"><DateRangePicker value={range} onChange={setRange} /></div>
      <nav className="section-nav" aria-label="Report sections">
        {SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
      </nav>

      <div className="stack-lg">
        <section id="kpis" className="scroll-mt" aria-labelledby="kpis-title">
          <div className="analytics-section-heading">
            <div><p className="section-kicker">Performance</p><h2 id="kpis-title">The operating picture</h2></div>
            <p>Only human opens and clicks count toward engagement. Revenue is linked to a recorded touch.</p>
          </div>
          {dash.error && !r ? <ErrorBanner error={dash.error} onRetry={dash.reload} title="Couldn’t load analytics" />
            : !r ? <SkeletonCards count={12} />
              : (
                <div className={refetch} aria-busy={dash.loading}>
                  {r.current.sent === 0 && r.previous.sent === 0 && r.current.attributedRevenue === 0 && (
                    <EmptyState icon="▦" title="No sending activity in this period"
                      action={<Link className="btn btn-primary" href={`/b/${brandId}/campaigns/new`}>Create a campaign</Link>}>
                      Try a longer date range, or send your first campaign or flow — results appear here as soon as mail goes out.
                    </EmptyState>
                  )}
                  <div className="report-primary">
                    <DashboardKpis r={r} brandId={brandId} billing={billing.data}
                      keys={['sent', 'deliveredRate', 'humanOpenRate', 'humanClickRate', 'attributedRevenue', 'storeRevenue', 'revenuePerRecipient', 'recipients']} />
                  </div>
                  <div className="report-guardrails">
                    <div className="analytics-section-heading compact">
                      <div><p className="section-kicker">Guardrails</p><h3>Audience and sending health</h3></div>
                      <p>Early indicators that deserve attention before they become a deliverability problem.</p>
                    </div>
                    <DashboardKpis r={r} brandId={brandId} billing={billing.data}
                      keys={['unsubscribeRate', 'bounceRate', 'complaintRate', 'netGrowth']} />
                  </div>
                  <p className="subtle report-comparison-note">Deltas compare {rangeLabel(range).toLowerCase()} with the previous {r.range.days} days ({r.previousRange.from} to {r.previousRange.to}, UTC).</p>
                </div>
              )}
        </section>

        <section id="trends" className="scroll-mt grid grid-2" aria-label="Trends">
          <Card title="Emails sent and delivered">{r ? <div className={refetch}><VolumeTrend r={r} /></div> : <SkeletonRows rows={5} />}</Card>
          <Card title="Human engagement">{r ? <div className={refetch}><EngagementTrend r={r} /></div> : <SkeletonRows rows={5} />}</Card>
          <Card title="Attributed vs total store revenue">{r ? <div className={refetch}><RevenueTrend r={r} /></div> : <SkeletonRows rows={5} />}</Card>
          <Card title="List growth">{r ? <div className={refetch}><GrowthTrend r={r} /></div> : <SkeletonRows rows={5} />}</Card>
        </section>

        <Card title="Campaigns vs flows" id="channels">
          {r ? <div className={refetch}><ChannelSplitPanel r={r} /></div> : <SkeletonRows rows={4} />}
        </Card>

        <div id="leaders" className="scroll-mt grid grid-2">
          <Card title="Top campaigns" pad={false} actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/campaigns`}>All campaigns</Link>}>
            <Leaderboard brandId={brandId} kind="campaigns" query={query} currency={cur} />
          </Card>
          <Card title="Top flows" pad={false} actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/flows`}>All flows</Link>}>
            <Leaderboard brandId={brandId} kind="flows" query={query} currency={cur} />
          </Card>
        </div>

        <div className="grid grid-2">
          <Card title="Why mail wasn’t sent" id="decisions">
            <DecisionsPanel brandId={brandId} query={query} />
          </Card>
          <Card title="Deliverability health (last 7 days)" id="health" actions={<Link className="btn btn-sm btn-ghost" href={`/b/${brandId}/deliverability`}>Details</Link>}>
            <HealthPanel brandId={brandId} />
          </Card>
        </div>

        <Card title={`Attribution comparison (last ${attrDays} days)`} id="attribution" pad={false}>
          <Loadable state={attr} skeleton={<div className="card-body"><SkeletonRows rows={6} /></div>}
            empty={(d) => d.models.length === 0 || (!d.shopifyTruth && d.models.every((m) => m.orders === 0)) ? (
              <EmptyState icon="▦" title="No orders yet" action={<Link className="btn" href={`/b/${brandId}/integrations`}>Connect Shopify</Link>}>
                Once orders arrive, each model’s credited revenue appears here side by side with your store’s real order total.
              </EmptyState>) : null}>
            {(d) => <AttributionTable report={d} attribution={brand?.settings?.attribution} currency={acur} />}
          </Loadable>
        </Card>
        {attr.data?.notes?.map((n) => (
          <p key={n} className="alert alert-info" role="status"><span className="alert-icon" aria-hidden="true">i</span><span>{n}</span></p>
        ))}
        {inflation !== null && inflation > 1 && ind && mine && (
          <p className="alert alert-warn">
            <span className="alert-icon" aria-hidden="true">!</span>
            <span>The industry-default model credits email with <strong>{fmtMoney(ind.revenue, acur)}</strong> — {inflation.toFixed(1)}× the {fmtMoney(mine.revenue, acur)} your model attributes to human clicks.</span>
          </p>
        )}
        <div className="grid grid-2">
          <Card title="Why is “any open, 5 days” inflated?">
            <div className="stack-sm">
              <p><strong>Opens aren’t people.</strong> Apple Mail Privacy Protection downloads every image in every email on delivery, so an Apple Mail user “opens” every message whether or not they read it. Corporate security scanners do the same.</p>
              <p><strong>Five days is a long time.</strong> A loyal customer who gets two emails a week will almost always have an “open” within five days of any order — so email gets credit for purchases that would have happened anyway.</p>
            </div>
          </Card>
          <Card title="How Relay measures">
            <div className="stack-sm">
              <p>Each attributed order is a ledger entry linking it to one specific human click{brand ? <> — currently <strong>{brand.settings.attribution.touch === 'click' ? 'human clicks' : 'human clicks or human opens'}</strong>, <strong>{brand.settings.attribution.windowHours}h</strong></> : null}. Change it in <Link href={`/b/${brandId}/settings`}>Settings</Link>.</p>
              {r && <ul className="list-disc small muted">{Object.entries(r.definitions).map(([k, v]) => <li key={k}>{v.charAt(0).toUpperCase() + v.slice(1)}.</li>)}</ul>}
              <p>For true incremental impact, use holdouts: see the lift on each <Link href={`/b/${brandId}/campaigns`}>campaign report</Link> and <Link href={`/b/${brandId}/flows`}>flow report</Link>.</p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
