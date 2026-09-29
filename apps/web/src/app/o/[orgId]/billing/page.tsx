'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Meter } from '@/components/charts/Charts';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Kpi } from '@/components/ui/Kpi';
import { Badge } from '@/components/ui/Status';
import { isForbidden, useApi } from '@/lib/hooks';
import { fmtInt } from '@/lib/format';
import { useSession } from '@/lib/session';
import type { OrgBilling, PlanTier } from '@/lib/types';

const tier = (t: PlanTier | undefined) => (t ? `${t.name}${t.upTo !== null ? ` (≤ ${fmtInt(t.upTo)})` : ''}` : '—');

export default function OrgBillingPage() {
  const { orgId } = useParams<{ orgId: string }>();
  const { whoami } = useSession();
  const org = whoami?.orgs.find((o) => o.id === orgId);
  const q = useApi<OrgBilling>(`/orgs/${encodeURIComponent(orgId)}/billing`);
  const rows = q.data?.data;
  const total = rows?.reduce((s, r) => s + (r.messagedProfiles ?? 0), 0);
  const projected = rows?.reduce((s, r) => s + (r.forecast?.projected ?? 0), 0);
  const changing = rows?.filter((r) => r.forecast?.willChangeTier).length;

  return (
    <>
      <PageHeader title="Billing usage" breadcrumbs={<Link href={`/o/${orgId}`}>{org?.name ?? 'Organization'}</Link>}
        description="Relay bills unique profiles actually messaged each calendar month — never stored, suppressed, unsubscribed or bot-created profiles. Forecasts show their method so you can check them." />
      {q.error && !q.data ? (
        isForbidden(q.errorObj)
          ? <ErrorBanner title="You can’t view billing for this organization" error={q.error} />
          : <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load billing usage" />
      ) : (
        <div className="stack-lg">
          <div className="grid grid-kpi">
            <Kpi label={`Messaged profiles${q.data?.period ? ` (${q.data.period})` : ''}`} value={total} format={fmtInt} reason="Loading" tip="Sum over brands of unique profiles messaged this month. A person messaged by two brands counts once per brand." />
            <Kpi label="Projected month-end" value={projected} format={fmtInt} reason="Loading" tip="Sum of each brand’s linear projection; an upper bound because repeat recipients don’t add to the count." />
            <Kpi label="Brands changing tier" value={changing} format={fmtInt} reason="Loading" sub={changing ? 'At the current pace' : undefined} />
          </div>
          <Card title="By brand" pad={false}>
            {!rows ? <div className="card-body"><SkeletonRows rows={5} /></div> : rows.length === 0 ? (
              <EmptyState icon="$" title="No brands yet" action={<Link className="btn" href={`/o/${orgId}`}>Create a brand</Link>}>Usage appears here once a brand sends its first email.</EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th scope="col">Brand</th><th scope="col" className="num">Messaged so far</th><th scope="col" style={{ minWidth: 140 }}>Current tier</th><th scope="col" className="num">Projected</th><th scope="col">Projected tier</th></tr></thead>
                  <tbody>
                    {rows.map((r) => {
                      const f = r.forecast;
                      const cap = f?.currentTier?.upTo ?? null;
                      return (
                        <tr key={r.brandId}>
                          <th scope="row" style={{ fontWeight: 500 }}><Link href={`/b/${r.brandId}/settings/billing`}>{r.name ?? r.brandName ?? 'Brand'}</Link></th>
                          <td className="num">{fmtInt(r.messagedProfiles)}</td>
                          <td>
                            <div className="small">{tier(f?.currentTier)}</div>
                            {cap !== null && <Meter value={r.messagedProfiles ?? 0} max={cap} label={`${r.name}: share of current tier used`} tone={(r.messagedProfiles ?? 0) / cap > 0.9 ? 'warn' : undefined} />}
                          </td>
                          <td className="num">{fmtInt(f?.projected)}</td>
                          <td>{f?.willChangeTier ? <Badge tone="warn" icon="▲">{tier(f.projectedTier)}</Badge> : <span className="subtle">{tier(f?.projectedTier)}</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          {rows?.[0]?.forecast?.method && <p className="subtle">Forecast method: <code>{rows[0].forecast.method}</code></p>}
        </div>
      )}
    </>
  );
}
