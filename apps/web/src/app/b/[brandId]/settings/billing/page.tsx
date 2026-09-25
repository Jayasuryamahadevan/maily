'use client';
import { Card } from '@/components/ui/Card';
import { Alert, ErrorBanner, SkeletonCards, SkeletonRows } from '@/components/ui/Feedback';
import { Kpi } from '@/components/ui/Kpi';
import { Meter } from '@/components/charts/Charts';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtInt, fmtMoney } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import type { BillingUsage, OrgBilling, PlanTier } from '@/lib/types';

const price = (t: PlanTier | undefined) => (!t ? '—' : t.upTo === null && t.monthlyPriceCents === 0 ? 'Custom pricing' : `${fmtMoney(t.monthlyPriceCents / 100, 'USD')}/mo`);
const limit = (t: PlanTier | undefined) => (!t ? '—' : t.upTo === null ? 'unlimited' : `up to ${fmtInt(t.upTo)} messaged profiles`);

export default function BillingPage() {
  const { brandId, org, role } = useBrand();
  const q = useApi<BillingUsage>(bp(brandId, '/billing/usage'));
  const showOrg = org?.kind === 'agency' && roleAtLeast(role, 'admin');
  const orgQ = useApi<OrgBilling>(showOrg && org ? `/orgs/${encodeURIComponent(org.id)}/billing` : null);
  const u = q.data;
  const f = u?.forecast;

  return (
    <div className="stack-lg">
      <Alert tone="info" title="You pay only for profiles you actually message">
        The billable unit is a unique profile that received at least one email this calendar month. Stored, suppressed, unsubscribed,
        never-messaged and bot-created profiles are never billed.
      </Alert>
      {q.error && !u && <ErrorBanner error={q.error} onRetry={q.reload} />}
      {!u && !q.error && <SkeletonCards count={3} />}
      {u && f && (
        <>
          <div className="grid grid-kpi">
            <Kpi label={`Messaged profiles (${u.period})`} value={u.messagedProfiles} format={fmtInt} sub="Billable so far this month" />
            <Kpi label="Projected month-end" value={f.projected} format={fmtInt} sub="Linear upper bound" tip="Unique counts grow slower than linearly (people receive several emails), so the real number is usually lower." />
            <div className="card kpi">
              <div className="kpi-label">Current tier</div>
              <div className="kpi-value" style={{ fontSize: 20 }}>{f.currentTier?.name ?? '—'}</div>
              <div className="kpi-sub">{price(f.currentTier)} · {limit(f.currentTier)}</div>
            </div>
          </div>
          {f.currentTier?.upTo ? (
            <div className="stack-sm">
              <div className="row-between small"><span>Usage of current tier</span><span className="num">{fmtInt(u.messagedProfiles)} / {fmtInt(f.currentTier.upTo)}</span></div>
              <Meter value={u.messagedProfiles} max={f.currentTier.upTo} label="Usage of current tier" />
            </div>
          ) : null}
          {f.willChangeTier ? (
            <Alert tone="warn" title={`Projected to move to ${f.projectedTier?.name} (${price(f.projectedTier)})`}>
              At the current pace you’ll message about {fmtInt(f.projected)} unique profiles this month, above your current tier. This is an upper bound; nothing changes until it actually happens.
            </Alert>
          ) : (
            <Alert tone="ok" title="No tier change projected">At the current pace you’ll stay on {f.currentTier?.name}.</Alert>
          )}
          <Card title="How the forecast is calculated" id="method">
            <div className="stack">
              <p className="muted">Shown with its inputs so you can check it by hand.</p>
              <div className="code-block">{f.method}</div>
              <dl className="kv">
                <dt>Messaged so far</dt><dd className="num">{fmtInt(f.messagedSoFar)}</dd>
                <dt>Days elapsed</dt><dd className="num">{f.daysElapsed}</dd>
                <dt>Days in month</dt><dd className="num">{f.daysInMonth}</dd>
                <dt>Projection</dt>
                <dd className="num">{fmtInt(f.messagedSoFar)} ÷ {f.daysElapsed} × {f.daysInMonth} = <strong>{fmtInt(f.projected)}</strong></dd>
                <dt>Projected tier</dt><dd>{f.projectedTier?.name ?? '—'} ({price(f.projectedTier)})</dd>
              </dl>
            </div>
          </Card>
        </>
      )}

      {showOrg && (
        <Card title={`Agency billing — ${org?.name}`} id="org" pad={false}>
          {orgQ.error && !orgQ.data ? <div className="card-body"><ErrorBanner error={orgQ.error} onRetry={orgQ.reload} /></div>
            : !orgQ.data ? <div className="card-body"><SkeletonRows rows={3} label="Loading agency billing" /></div>
            : Array.isArray(orgQ.data.data) ? (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th scope="col">Brand</th><th scope="col" className="num">Messaged profiles</th><th scope="col" className="num">Projected</th><th scope="col">Tier</th><th scope="col">Projected tier</th></tr></thead>
                  <tbody>
                    {orgQ.data.data.map((r) => {
                      const name = r.brandName ?? org?.brands.find((b) => b.id === r.brandId)?.name ?? r.brandId;
                      return (
                        <tr key={r.brandId}>
                          <th scope="row" style={{ fontWeight: 500 }}>{name}</th>
                          <td className="num">{fmtInt(r.messagedProfiles)}</td>
                          <td className="num">{fmtInt(r.forecast?.projected)}</td>
                          <td>{r.forecast?.currentTier?.name ?? '—'}</td>
                          <td>{r.forecast?.projectedTier?.name ?? '—'}{r.forecast?.willChangeTier && <span className="tone-warn"> ▲ change</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  {typeof orgQ.data.total === 'number' && <tfoot><tr><th scope="row">Total</th><td className="num">{fmtInt(orgQ.data.total)}</td><td colSpan={3} /></tr></tfoot>}
                </table>
              </div>
            ) : <div className="card-body"><pre className="code-block">{JSON.stringify(orgQ.data, null, 2)}</pre></div>}
        </Card>
      )}
    </div>
  );
}
