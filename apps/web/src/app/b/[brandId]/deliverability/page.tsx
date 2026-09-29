'use client';
import { useState } from 'react';
import { Meter } from '@/components/charts/Charts';
import { DomainsSection } from '@/components/deliverability/DomainsSection';
import { DailyCharts, EnforcementHistory, ProviderTable } from '@/components/deliverability/HistorySections';
import { StatusSection, WarmupCard } from '@/components/deliverability/StatusSection';
import { SuppressionsSection } from '@/components/deliverability/SuppressionsSection';
import { Card, PageHeader } from '@/components/ui/Card';
import { ErrorBanner, SkeletonCards } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Unavailable } from '@/components/ui/Tooltip';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtInt } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import type { Deliverability } from '@/lib/types';

function CapacityCard({ d }: { d: Deliverability }) {
  const c = d.capacity;
  return (
    <Card title="Today’s send capacity" id="capacity">
      {!c ? <p className="muted"><Unavailable reason="Not reported" /> Capacity is not available.</p> : (
        <div className="stack-sm">
          <dl className="kv">
            <dt>Reserved today (UTC)</dt><dd className="num">{fmtInt(c.reserved)} emails</dd>
            <dt>Daily limit</dt><dd className="num">{c.limit === null ? <Unavailable reason="Not reported by this server" /> : `${fmtInt(c.limit)} emails`}</dd>
            {c.remaining !== null && <><dt>Remaining</dt><dd className="num">{fmtInt(c.remaining)} emails</dd></>}
          </dl>
          {c.limit !== null && <Meter value={c.reserved} max={c.limit} label="Emails reserved today versus the daily limit" />}
          <p className="subtle">Each email reserves a slot just before hand-off to the provider. Mail over the limit is deferred to the next UTC day, never dropped.</p>
        </div>
      )}
    </Card>
  );
}

export default function DeliverabilityPage() {
  const { brandId, role, reloadBrand } = useBrand();
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const q = useApi<Deliverability>(bp(brandId, '/deliverability'), { days });
  const canManage = roleAtLeast(role, 'admin');
  const d = q.data;

  return (
    <>
      <PageHeader title="Deliverability" description="Your send status, the exact rules behind it, and everything that authenticates and protects your sending: domains and suppressions."
        actions={<SegControl label="Period" value={days} onChange={setDays} options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]} />} />
      <div className="stack-lg">
        {q.error && !d ? <ErrorBanner error={q.error} onRetry={q.reload} />
          : !d ? <SkeletonCards count={3} height={160} />
          : (
            <>
              <StatusSection brandId={brandId} d={d} canResume={canManage} onResumed={() => { q.reload(); reloadBrand(); }} />
              <div className="grid grid-2">
                <WarmupCard d={d} />
                <CapacityCard d={d} />
              </div>
              <DailyCharts d={d} />
              <ProviderTable d={d} />
              <EnforcementHistory d={d} />
            </>
          )}
        <DomainsSection brandId={brandId} canManage={canManage} />
        <SuppressionsSection brandId={brandId} canManage={canManage} />
      </div>
    </>
  );
}
