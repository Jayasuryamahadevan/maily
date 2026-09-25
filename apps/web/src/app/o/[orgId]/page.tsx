'use client';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState, Loadable, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Kpi } from '@/components/ui/Kpi';
import { CreateBrandForm } from '@/components/org/CreateBrandForm';
import { PortfolioTable } from '@/components/org/PortfolioTable';
import { useApi } from '@/lib/hooks';
import { roleAtLeast, useSession } from '@/lib/session';
import { fmtInt } from '@/lib/format';
import type { PortfolioRow } from '@/lib/types';

export default function PortfolioPage() {
  const { orgId } = useParams<{ orgId: string }>();
  const router = useRouter();
  const { whoami, refresh } = useSession();
  const org = whoami?.orgs.find((o) => o.id === orgId);
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const [creating, setCreating] = useState(false);
  const q = useApi<{ data: PortfolioRow[] }>(`/orgs/${encodeURIComponent(orgId)}/portfolio`, { days });
  const rows = q.data?.data;
  const critical = rows?.filter((r) => r.alerts.some((a) => a.level === 'critical')).length;
  const canCreate = roleAtLeast(org?.role, 'admin');

  return (
    <>
      <PageHeader
        title="Portfolio"
        description="Every client brand side by side, with the same thresholds Relay uses to throttle and pause sending. Each brand’s data stays isolated; this view only shows aggregates."
        actions={<>
          <SegControl label="Period" value={days} onChange={setDays} options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]} />
          {canCreate && <Button variant="primary" onClick={() => setCreating(true)}>+ Create brand</Button>}
        </>}
      />
      <div className="grid grid-kpi" aria-live="polite">
        <Kpi label="Brands" value={rows?.length} format={fmtInt} reason={q.error ? q.error : 'Loading'} />
        <Kpi label={`Emails sent (${days}d)`} value={rows ? rows.reduce((s, r) => s + r.sent, 0) : undefined} format={fmtInt} reason={q.error ?? 'Loading'} />
        <Kpi label="Brands with critical alerts" value={critical} format={fmtInt} reason={q.error ?? 'Loading'} sub={critical ? 'Review these first' : undefined} />
        <Kpi label="Billable profiles (month)" value={rows ? rows.reduce((s, r) => s + r.billableProfilesThisMonth, 0) : undefined} format={fmtInt} reason={q.error ?? 'Loading'} tip="Sum of unique messaged profiles per brand this calendar month." />
      </div>
      <Card title="Brands" className="mt-4" pad={false}>
        <Loadable state={q} skeleton={<div className="card-body"><SkeletonRows rows={6} /></div>}
          empty={(d) => d.data.length === 0 ? (
            <EmptyState icon="▦" title="No brands yet" action={canCreate && <Button variant="primary" onClick={() => setCreating(true)}>Create your first brand</Button>}>
              Add a client brand to see its sending health, engagement and billable usage here.
            </EmptyState>
          ) : null}>
          {(d) => <PortfolioTable rows={d.data} days={Number(days)} />}
        </Loadable>
      </Card>
      <Dialog open={creating} onClose={() => setCreating(false)} title="Create brand">
        <CreateBrandForm orgId={orgId} onCreated={async (b) => { setCreating(false); await refresh(); router.push(`/b/${b.id}`); }} />
      </Dialog>
    </>
  );
}
