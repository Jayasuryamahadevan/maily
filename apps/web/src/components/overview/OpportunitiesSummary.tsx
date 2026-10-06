'use client';
import Link from 'next/link';
import { Card } from '@/components/ui/Card';
import { SkeletonRows } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { CATEGORY } from '@/components/opportunities/OpportunityCard';
import { bp } from '@/lib/api';
import { fmtMoney } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { OpportunitiesResponse } from '@/lib/types';

/** Overview teaser: the three largest open opportunities and what live flows already earn. */
export function OpportunitiesSummary({ brandId }: { brandId: string }) {
  const q = useApi<OpportunitiesResponse>(bp(brandId, '/opportunities'));
  const r = q.data?.report;
  // A missing scope (403) or an unavailable snapshot simply hides the card; the page explains more.
  if (q.error && !q.data) return null;
  const href = `/b/${brandId}/opportunities`;
  if (!q.data) return <Card title="Revenue opportunities"><SkeletonRows rows={3} /></Card>;
  if (!r) {
    return (
      <Card title="Revenue opportunities" actions={<Link className="btn btn-sm" href={href}>Analyse</Link>}>
        <p className="subtle">Find abandoned checkouts, first-time buyers, lapsed customers and dormant subscribers — each with the evidence behind it.</p>
      </Card>
    );
  }
  const top = r.opportunities.filter((o) => o.state === 'open' && !o.dismissal).slice(0, 3);
  return (
    <Card title="Revenue opportunities" actions={<Link className="btn btn-sm btn-ghost" href={href}>See all</Link>}>
      <p className="subtle" role="status">
        {r.totals.open > 0
          ? <>{r.totals.open} open, a planning total of <strong>{fmtMoney(r.totals.openEstimate, r.currency)}/month</strong>.</>
          : 'Nothing open right now.'}
        {r.totals.realized > 0 && <> Live flows covering opportunities earned <strong>{fmtMoney(r.totals.realized, r.currency)}</strong> in 30 days.</>}
      </p>
      {top.length > 0 && (
        <ul className="health-list" style={{ marginTop: 14 }}>
          {top.map((o) => (
            <li key={o.key}>
              <div className="grow">
                <div className="row" style={{ gap: 8 }}><strong>{o.title}</strong><Badge tone={CATEGORY[o.category].tone}>{CATEGORY[o.category].label}</Badge></div>
                <div className="subtle" style={{ marginTop: 3 }}>{o.summary}</div>
              </div>
              <div className="right nowrap">
                {o.estimate ? <><strong>{fmtMoney(o.estimate.amount, o.estimate.currency)}</strong><div className="small subtle">scenario /month</div></>
                  : o.valueAtStake ? <><strong>{fmtMoney(o.valueAtStake.amount, o.valueAtStake.currency)}</strong><div className="small subtle">at stake</div></> : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
