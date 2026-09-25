'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, Loadable, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { AttributionTable, isBrandDefault, isIndustry } from '@/components/reports/AttributionTable';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import { fmtMoney } from '@/lib/format';
import type { AttributionReport } from '@/lib/types';

export default function ReportsPage() {
  const { brandId, brand, currency } = useBrand();
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const q = useApi<AttributionReport>(bp(brandId, '/reports/attribution'), { days });
  const cur = q.data?.currency ?? currency;
  const ind = q.data?.models.find(isIndustry);
  const mine = q.data?.models.find((m) => isBrandDefault(m, brand?.settings?.attribution));
  const inflation = ind && mine && mine.revenue > 0 ? ind.revenue / mine.revenue : null;

  return (
    <>
      <PageHeader title="Reports" description="The same orders, credited under different attribution models side by side — so you can see how much “email revenue” depends on the model."
        actions={<SegControl label="Period" value={days} onChange={setDays} options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }]} />} />
      <div className="stack-lg">
        <Card title="Attribution comparison" pad={false}>
          <Loadable state={q} skeleton={<div className="card-body"><SkeletonRows rows={6} /></div>}
            empty={(d) => d.models.length === 0 ? <EmptyState icon="▦" title="No attributed orders yet">Once emails are sent and orders arrive, each model’s revenue appears here.</EmptyState> : null}>
            {(d) => <AttributionTable report={d} attribution={brand?.settings?.attribution} currency={cur} />}
          </Loadable>
        </Card>
        {inflation !== null && inflation > 1 && ind && mine && (
          <p className="alert alert-warn" aria-live="polite">
            <span className="alert-icon" aria-hidden="true">!</span>
            <span>The industry-default model credits email with <strong>{fmtMoney(ind.revenue, cur)}</strong> — {inflation.toFixed(1)}× the {fmtMoney(mine.revenue, cur)} your model attributes to human clicks.</span>
          </p>
        )}
        <div className="grid grid-2">
          <Card title="Why is “raw opens, 5 days” inflated?" headingLevel={2}>
            <div className="stack-sm">
              <p><strong>Opens aren’t people.</strong> Apple Mail Privacy Protection downloads every image in every email on delivery, so an Apple Mail user “opens” every message whether or not they read it. Corporate security scanners do the same.</p>
              <p><strong>Five days is a long time.</strong> A loyal customer who gets two emails a week will almost always have an “open” within five days of any order — so email gets credit for purchases that would have happened anyway.</p>
              <p>That’s why open-based attribution often disagrees wildly with Shopify and GA4. We show it only so you can compare with tools that use it.</p>
            </div>
          </Card>
          <Card title="How Relay attributes revenue" headingLevel={2}>
            <div className="stack-sm">
              <p>Each attributed order is a ledger entry linking it to one specific human click (bots and machine opens excluded), inside your window{brand ? <> — currently <strong>{brand.settings.attribution.touch === 'click' ? 'human clicks' : 'human clicks or human opens'}</strong>, <strong>{brand.settings.attribution.windowHours}h</strong></> : null}. Change it in <Link href={`/b/${brandId}/settings`}>Settings</Link>.</p>
              <p>For true incremental impact, use holdouts: see the lift on each <Link href={`/b/${brandId}/campaigns`}>campaign report</Link> and <Link href={`/b/${brandId}/flows`}>flow report</Link>.</p>
            </div>
          </Card>
        </div>
      </div>
    </>
  );
}
