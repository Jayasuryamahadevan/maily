'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { HBarList, SERIES_COLORS } from '@/components/charts/Charts';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState, ErrorBanner, Loadable, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Kpi } from '@/components/ui/Kpi';
import { Badge, SendStatusPill } from '@/components/ui/Status';
import { CreateBrandForm } from '@/components/org/CreateBrandForm';
import { PortfolioTable } from '@/components/org/PortfolioTable';
import { OrgOpportunities } from '@/components/org/OrgOpportunities';
import { isForbidden, useApi } from '@/lib/hooks';
import { roleAtLeast, useSession } from '@/lib/session';
import { useToast } from '@/lib/toast';
import { fmtInt, fmtMoney, fmtPct } from '@/lib/format';
import type { Member, PortfolioRow } from '@/lib/types';

export default function PortfolioPage() {
  const { orgId } = useParams<{ orgId: string }>();
  const router = useRouter();
  const { toast } = useToast();
  const { whoami, refresh } = useSession();
  const org = whoami?.orgs.find((o) => o.id === orgId);
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const [creating, setCreating] = useState(false);
  const q = useApi<{ data: PortfolioRow[] }>(`/orgs/${encodeURIComponent(orgId)}/portfolio`, { days });
  const rows = q.data?.data;
  const critical = rows?.filter((r) => r.alerts.some((a) => a.level === 'critical')).length;
  const needsAttention = rows?.filter((r) => r.alerts.some((a) => a.level !== 'info'));
  const currencies = [...new Set(rows?.map((r) => r.currency) ?? [])];
  const oneCurrency = currencies.length === 1 ? currencies[0]! : null;
  const sent = rows?.reduce((s, r) => s + r.sent, 0);
  // Creating a brand needs an owner or an admin without a brand restriction (the API enforces it;
  // this only hides the button). Members are readable by any org member.
  const membersQ = useApi<{ data: Member[] }>(`/orgs/${encodeURIComponent(orgId)}/members`);
  const self = membersQ.data?.data.find((m) => m.userId === whoami?.user?.id);
  const canCreate = org?.role === 'owner' || (roleAtLeast(org?.role, 'admin') && self !== undefined && (self.brandIds === null || self.brandIds === undefined));
  const loading = q.loading && q.data ? 'refetching' : undefined;

  return (
    <>
      <PageHeader
        title={org?.kind === 'agency' ? 'Portfolio' : 'Organization overview'}
        description="Every brand side by side, with the same thresholds Relay uses to throttle and pause sending. Each brand’s data stays isolated; this view only shows aggregates."
        actions={<>
          <SegControl label="Period" value={days} onChange={setDays} options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]} />
          {canCreate && <Button variant="primary" onClick={() => setCreating(true)}>+ Create brand</Button>}
        </>}
      />
      {q.error && !q.data ? (
        isForbidden(q.errorObj)
          ? <ErrorBanner title="You can’t view this portfolio" error={q.error} />
          : <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the portfolio" />
      ) : (
        <div className={['stack-lg', loading].filter(Boolean).join(' ')}>
          <div className="grid grid-kpi" aria-live="polite">
            <Kpi label="Brands" value={rows?.length} format={fmtInt} reason="Loading" sub={rows ? `${rows.filter((r) => r.brand.reviewStatus !== 'approved').length} awaiting review` : undefined} />
            <Kpi label={`Emails sent (${days}d)`} value={sent} format={fmtInt} reason="Loading" />
            <Kpi label={`Attributed revenue (${days}d)`} value={oneCurrency ? rows!.reduce((s, r) => s + r.attributedRevenue, 0) : null} format={(n) => fmtMoney(n, oneCurrency ?? 'USD')}
              reason={rows ? 'Brands use different currencies — see the table' : 'Loading'} />
            <Kpi label="Brands with critical alerts" value={critical} format={fmtInt} reason="Loading" sub={critical ? 'Review these first' : undefined} />
            <Kpi label="Billable profiles (this month)" value={rows ? rows.reduce((s, r) => s + r.billableProfilesThisMonth, 0) : undefined} format={fmtInt} reason="Loading"
              sub={<Link href={`/o/${orgId}/billing`}>Billing usage</Link>} tip="Sum of unique messaged profiles per brand this calendar month." />
          </div>

          {needsAttention && needsAttention.length > 0 && (
            <Card title="Needs attention">
              <ul className="list-plain stack-sm">
                {needsAttention.map((r) => (
                  <li key={r.brand.id} className="row-between">
                    <span className="row"><Link href={`/b/${r.brand.id}`}><strong>{r.brand.name}</strong></Link><SendStatusPill status={r.brand.sendStatus} href={`/b/${r.brand.id}/deliverability`} /></span>
                    <span className="row">{r.alerts.filter((a) => a.level !== 'info').map((a, i) => <Badge key={i} tone={a.level === 'critical' ? 'danger' : 'warn'} icon={a.level === 'critical' ? '✕' : '▲'}>{a.message}</Badge>)}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {rows && rows.length > 0 && (
            <div className="grid grid-2">
              <Card title={`Emails sent by brand (${days}d)`}>
                <HBarList label="Emails sent by brand" format={fmtInt} color={SERIES_COLORS[0]}
                  items={[...rows].sort((a, b) => b.sent - a.sent).slice(0, 10).map((r) => ({
                    key: r.brand.id, label: <Link href={`/b/${r.brand.id}/reports`}>{r.brand.name}</Link>, value: r.sent,
                    sub: r.humanClickRate !== null ? `${fmtPct(r.humanClickRate)} human click rate` : 'No deliveries yet',
                  }))} />
              </Card>
              <Card title={`Attributed revenue by brand (${days}d)`}>
                <HBarList label="Attributed revenue by brand" color={SERIES_COLORS[0]}
                  items={[...rows].sort((a, b) => b.attributedRevenue - a.attributedRevenue).slice(0, 10).map((r) => ({
                    key: r.brand.id, label: <Link href={`/b/${r.brand.id}/reports#attribution`}>{r.brand.name}</Link>,
                    value: oneCurrency ? r.attributedRevenue : 0, display: fmtMoney(r.attributedRevenue, r.currency),
                  }))} />
                {!oneCurrency && <p className="subtle mt-2">Bars are hidden because brands report in different currencies.</p>}
              </Card>
            </div>
          )}

          <OrgOpportunities orgId={orgId} />

          <Card title="Brands" pad={false}>
            <Loadable state={q} skeleton={<div className="card-body"><SkeletonRows rows={6} /></div>}
              empty={(d) => d.data.length === 0 ? (
                <EmptyState icon="▦" title="No brands yet" action={canCreate && <Button variant="primary" onClick={() => setCreating(true)}>Create your first brand</Button>}>
                  Add a brand to see its sending health, engagement and billable usage here.{!canCreate && ' Ask an admin to add one.'}
                </EmptyState>
              ) : null}>
              {(d) => <PortfolioTable rows={d.data} days={Number(days)} />}
            </Loadable>
          </Card>
        </div>
      )}
      <Dialog open={creating} onClose={() => setCreating(false)} title="Create brand">
        <CreateBrandForm orgId={orgId} onCreated={async (b) => { setCreating(false); toast(`Created ${b.name}. Next: submit it for review and verify a sending domain.`); await refresh(); router.push(`/b/${b.id}`); }} />
      </Dialog>
    </>
  );
}
