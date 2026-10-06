'use client';
import Link from 'next/link';
import { HBarList, SERIES_COLORS } from '@/components/charts/Charts';
import { Card } from '@/components/ui/Card';
import { SkeletonRows } from '@/components/ui/Feedback';
import { fmtMoney } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { OrgOpportunityRow } from '@/lib/types';

/** Agency view: which brands have the most open, evidence-backed revenue opportunity. */
export function OrgOpportunities({ orgId }: { orgId: string }) {
  const q = useApi<{ data: OrgOpportunityRow[] }>(`/orgs/${encodeURIComponent(orgId)}/opportunities`);
  if (q.error && !q.data) return null;
  const rows = q.data?.data;
  const analysed = rows?.filter((r) => r.openEstimate !== null) ?? [];
  const currencies = [...new Set(analysed.map((r) => r.currency))];
  const one = currencies.length === 1 ? currencies[0]! : null;
  return (
    <Card title="Revenue opportunities by brand">
      {!rows ? <SkeletonRows rows={4} />
        : analysed.length === 0 ? <p className="subtle">No brand has been analysed yet. Each brand’s Opportunities page runs the analysis; Relay also refreshes it daily.</p>
          : (
            <>
              <p className="subtle" style={{ marginBottom: 12 }}>
                Planning totals per month, from each brand’s own data{one ? <> — <strong>{fmtMoney(analysed.reduce((s, r) => s + (r.openEstimate ?? 0), 0), one)}</strong> across the portfolio</> : ''}. Scenarios use declared rates and are not forecasts.
              </p>
              <HBarList label="Open opportunity planning total by brand" color={SERIES_COLORS[2]}
                items={analysed.slice(0, 10).map((r) => ({
                  key: r.brand.id,
                  label: <Link href={`/b/${r.brand.id}/opportunities`}>{r.brand.name}</Link>,
                  value: one ? r.openEstimate ?? 0 : 0,
                  display: fmtMoney(r.openEstimate ?? 0, r.currency),
                  sub: r.top[0] ? `Top: ${r.top[0].title}${r.realized ? ` · ${fmtMoney(r.realized, r.currency)} realized by live flows` : ''}` : 'Nothing open',
                }))} />
              {!one && <p className="subtle mt-2">Bars are hidden because brands report in different currencies.</p>}
            </>
          )}
    </Card>
  );
}
