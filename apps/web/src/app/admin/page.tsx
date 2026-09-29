'use client';
import Link from 'next/link';
import { LineChart, SERIES_COLORS } from '@/components/charts/Charts';
import { Card, PageHeader } from '@/components/ui/Card';
import { ErrorBanner, SkeletonCards } from '@/components/ui/Feedback';
import { Kpi } from '@/components/ui/Kpi';
import { Meter } from '@/components/charts/Charts';
import { RateCell } from '@/components/ui/Status';
import { useApi } from '@/lib/hooks';
import { fmtCompact, fmtInt, fmtPct } from '@/lib/format';
import type { AdminOverview } from '@/lib/types';

export default function AdminOverviewPage() {
  const q = useApi<AdminOverview>('/admin/overview');
  const o = q.data;
  const used = o ? o.capacity.reserved / Math.max(1, o.capacity.limit) : 0;
  return (
    <>
      <PageHeader title="Platform overview" description="Cross-tenant health for Relay staff. Every read here is audited; the only action available is brand review." />
      {q.error && !o ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the platform overview" /> : !o ? <SkeletonCards count={6} /> : (
        <div className="stack-lg">
          <div className="grid grid-kpi">
            <Kpi label="Brands awaiting review" value={o.pendingReview} format={fmtInt} sub={<Link href="/admin/reviews">Open review queue</Link>} />
            <Kpi label="Paused brands" value={o.sendStatus.paused} format={fmtInt} sub={`${fmtInt(o.sendStatus.throttled)} throttled · ${fmtInt(o.sendStatus.warming)} warming`} />
            <Kpi label="Dead jobs (24h)" value={o.deadJobs24h} format={fmtInt} sub={<Link href="/admin/queues">Queues</Link>} />
            <Kpi label="Stuck / failed webhooks" value={o.stuckWebhooks} format={fmtInt} sub={<Link href="/admin/webhooks">Inbound webhooks</Link>} tip="Pending for over 15 minutes, or failed in the last 7 days." />
            <Kpi label="Emails sent (7d)" value={o.last7d.sent} format={fmtInt} sub={`${fmtInt(o.brands)} brands · ${fmtInt(o.orgs)} orgs`} />
            <Kpi label="Platform complaint rate (7d)" value={o.last7d.complaintRate} format={(n) => fmtPct(n, 3)} reason="Nothing sent in the last 7 days"
              sub={<>Hard bounces <RateCell rate={o.last7d.hardBounceRate} warn={o.thresholds.bounceWarn} critical={o.thresholds.bouncePause} format={(n) => fmtPct(n, 2)} /></>} />
          </div>
          <Card title="Platform daily send capacity">
            <div className="stack">
              <div className="row-between"><span>Today ({o.capacity.day} UTC): <strong className="num">{fmtInt(o.capacity.reserved)}</strong> of <span className="num">{fmtInt(o.capacity.limit)}</span> reserved</span><span className="subtle">{fmtInt(o.capacity.remaining)} remaining</span></div>
              <Meter value={o.capacity.reserved} max={o.capacity.limit} label="Platform send capacity used today" tone={used > 0.95 ? 'danger' : used > 0.8 ? 'warn' : undefined} />
              <LineChart labels={o.capacity.daily.map((d) => d.day)} label="Platform capacity reserved per day, last 14 days" format={fmtCompact} area
                series={[{ key: 'reserved', label: 'Reserved', color: SERIES_COLORS[0], values: o.capacity.daily.map((d) => d.reserved) }]}
                thresholds={[{ value: o.capacity.limit, label: 'Platform daily limit (current setting)', color: 'var(--chart-threshold-crit)' }]} />
              <p className="subtle">Reservations are taken immediately before provider hand-off and kept on accepted sends (fail-closed), so this can slightly exceed delivered volume.</p>
            </div>
          </Card>
        </div>
      )}
    </>
  );
}
