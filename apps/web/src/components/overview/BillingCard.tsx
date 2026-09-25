'use client';
import { Card } from '@/components/ui/Card';
import { ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { Meter } from '@/components/charts/Charts';
import { bp } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { fmtInt } from '@/lib/format';
import type { BillingUsage, PlanTier } from '@/lib/types';

const tierLabel = (t: PlanTier | undefined) => (t ? `${t.name}${t.upTo !== null ? ` (up to ${fmtInt(t.upTo)})` : ''}` : '—');

/** Billing usage with forecast and the forecast method shown verbatim (transparency). */
export function BillingCard({ brandId }: { brandId: string }) {
  const q = useApi<BillingUsage>(bp(brandId, '/billing/usage'));
  const u = q.data;
  const f = u?.forecast;
  return (
    <Card title="Billing usage" id="billing" actions={u && <span className="subtle">Period {u.period}</span>}>
      {q.error && !u ? <ErrorBanner error={q.error} onRetry={q.reload} /> : !u ? <SkeletonRows rows={4} /> : (
        <div className="stack">
          <p className="muted small">Billing counts only profiles you actually messaged this month — never stored, suppressed, unsubscribed or bot-created profiles.</p>
          <div className="row-between">
            <div>
              <div className="kpi-label">Messaged profiles so far</div>
              <div className="kpi-value">{fmtInt(u.messagedProfiles)}</div>
            </div>
            {f && <Badge tone="outline">{tierLabel(f.currentTier)}</Badge>}
          </div>
          {f?.currentTier?.upTo != null && <Meter value={u.messagedProfiles} max={f.currentTier.upTo} label="Usage of current tier" />}
          {f ? (
            <>
              <dl className="kv">
                <dt>Projected month-end</dt><dd className="num">{fmtInt(f.projected)} → {tierLabel(f.projectedTier)}</dd>
                <dt>Inputs</dt><dd className="num">{fmtInt(f.messagedSoFar)} messaged · {f.daysElapsed} of {f.daysInMonth} days elapsed</dd>
                <dt>Method</dt><dd><code>{f.method}</code></dd>
              </dl>
              {f.willChangeTier
                ? <div className="alert alert-warn"><span className="alert-icon" aria-hidden="true">!</span><div>At this pace you’ll move from <strong>{f.currentTier.name}</strong> to <strong>{f.projectedTier.name}</strong> this month. The projection is an upper bound (repeat recipients don’t add to the count).</div></div>
                : <p className="subtle">On track to stay in {f.currentTier.name}. The projection is an upper bound.</p>}
            </>
          ) : <p className="subtle">No forecast available yet.</p>}
        </div>
      )}
    </Card>
  );
}
