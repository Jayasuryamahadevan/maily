'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Badge, RateCell, SendStatusPill } from '@/components/ui/Status';
import { usePaged } from '@/lib/hooks';
import { fmtDateTime, fmtInt, fmtPct, fmtRelative, humanize } from '@/lib/format';
import { DEFAULT_BREAKER, type AdminDeliverability, type AdminDeliverabilityRow } from '@/lib/types';

export default function AdminDeliverabilityPage() {
  const [days, setDays] = useState<'1' | '7' | '30'>('7');
  const list = usePaged<AdminDeliverabilityRow>('/admin/deliverability', { days, limit: 25 });
  const first = list.first as Partial<AdminDeliverability> | undefined;
  const t = first?.thresholds ?? DEFAULT_BREAKER;
  const enforcement = first?.recentEnforcement ?? [];

  return (
    <>
      <PageHeader title="Deliverability across brands" breadcrumbs={<Link href="/admin">Staff console</Link>}
        description="Brands ranked by risk: paused first, then throttled, then by complaint and bounce rate. Colours use the same thresholds as the circuit breaker."
        actions={<SegControl label="Window" value={days} onChange={setDays} options={[{ value: '1', label: 'Today' }, { value: '7', label: '7d' }, { value: '30', label: '30d' }]} />} />
      <div className="stack-lg">
        <Card title="Brands by risk" pad={false}>
          {list.error && !list.items ? <div className="card-body"><ErrorBanner error={list.error} onRetry={list.reload} /></div>
            : !list.items ? <div className="card-body"><SkeletonRows rows={6} /></div>
              : list.items.length === 0 ? <EmptyState icon="◉" title="No sending in this window">Brands appear here once they send, or if they are paused or throttled.</EmptyState>
                : (
                  <div className={list.loading ? 'refetching' : undefined}>
                    <div className="table-wrap">
                      <table className="table">
                        <caption>Hard bounce warn ≥ {fmtPct(t.bounceWarn)} / pause ≥ {fmtPct(t.bouncePause)}; complaints warn ≥ {fmtPct(t.complaintWarn, 2)} / pause ≥ {fmtPct(t.complaintPause, 2)}; blocks pause ≥ {fmtPct(t.blockPause)}. Enforced from {fmtInt(t.minVolume)} sends.</caption>
                        <thead><tr><th scope="col">Brand</th><th scope="col">Status</th><th scope="col" className="num">Sent</th><th scope="col" className="num">Delivered</th><th scope="col" className="num">Hard bounce</th><th scope="col" className="num">Complaints</th><th scope="col" className="num">Blocks</th></tr></thead>
                        <tbody>
                          {list.items.map((r) => (
                            <tr key={r.brand.id}>
                              <th scope="row" style={{ fontWeight: 500 }}><Link href={`/b/${r.brand.id}/deliverability`}>{r.brand.name}</Link><div className="subtle">{r.org.name}</div></th>
                              <td><SendStatusPill status={r.sendStatus} />{r.sendStatusReason && <div className="subtle" style={{ maxWidth: 260 }}>{r.sendStatusReason}</div>}</td>
                              <td className="num">{fmtInt(r.sent)}</td>
                              <td className="num">{r.deliveredRate === null ? '—' : fmtPct(r.deliveredRate)}</td>
                              <td className="num"><RateCell rate={r.hardBounceRate} warn={t.bounceWarn} critical={t.bouncePause} format={(n) => fmtPct(n, 2)} /></td>
                              <td className="num"><RateCell rate={r.complaintRate} warn={t.complaintWarn} critical={t.complaintPause} format={(n) => fmtPct(n, 3)} /></td>
                              <td className="num"><RateCell rate={r.blockRate} warn={t.blockPause} critical={t.blockPause} format={(n) => fmtPct(n, 2)} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {list.error && <div className="card-body"><ErrorBanner error={list.error} onRetry={list.loadMore} /></div>}
                    {list.hasMore && <div className="card-footer"><Button size="sm" onClick={list.loadMore} loading={list.loading}>Load more</Button></div>}
                  </div>
                )}
        </Card>
        <Card title="Recent enforcement actions" pad={false}>
          {!first ? <div className="card-body"><SkeletonRows rows={4} /></div> : enforcement.length === 0 ? <EmptyState icon="✓" title="No enforcement actions yet" /> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">When</th><th scope="col">Brand</th><th scope="col">Change</th><th scope="col">By</th><th scope="col">Reasons</th></tr></thead>
                <tbody>
                  {enforcement.map((e) => (
                    <tr key={e.id}>
                      <td className="nowrap" title={fmtDateTime(e.at)}>{fmtRelative(e.at)}</td>
                      <td><Link href={`/b/${e.brand.id}/deliverability`}>{e.brand.name}</Link></td>
                      <td className="nowrap"><SendStatusPill status={e.fromStatus} /> → <SendStatusPill status={e.toStatus} /></td>
                      <td><Badge tone="outline">{humanize(e.actor)}</Badge></td>
                      <td className="small">{e.reasons.join('; ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
