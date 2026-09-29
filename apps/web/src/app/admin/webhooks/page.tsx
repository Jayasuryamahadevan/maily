'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl } from '@/components/ui/Field';
import { Kpi } from '@/components/ui/Kpi';
import { StatusBadge } from '@/components/ui/Status';
import { usePaged } from '@/lib/hooks';
import { fmtDateTime, fmtDuration, fmtInt, fmtRelative } from '@/lib/format';
import type { AdminWebhook, AdminWebhooks } from '@/lib/types';

export default function AdminWebhooksPage() {
  const [status, setStatus] = useState<'all' | 'stuck' | 'error'>('all');
  const list = usePaged<AdminWebhook>('/admin/webhooks', { status: status === 'all' ? undefined : status, limit: 25 });
  const summary = (list.first as Partial<AdminWebhooks> | undefined)?.summary;

  return (
    <>
      <PageHeader title="Inbound webhooks" breadcrumbs={<Link href="/admin">Staff console</Link>}
        description="Shopify and SES webhooks are accepted fast and processed by workers. Rows pending for over 15 minutes are stuck; errors need a look. Bodies are never shown."
        actions={<SegControl label="Filter" value={status} onChange={setStatus} options={[{ value: 'all', label: 'All' }, { value: 'stuck', label: 'Stuck' }, { value: 'error', label: 'Failed' }]} />} />
      <div className="stack-lg">
        {summary && summary.length > 0 && (
          <div className="grid grid-kpi">
            {summary.map((s) => (
              <Kpi key={s.provider} label={`${s.provider}: stuck`} value={s.stuck} format={fmtInt}
                sub={`${fmtInt(s.errors7d)} failed (7d)${s.oldestPendingSeconds !== null ? ` · oldest pending ${fmtDuration(s.oldestPendingSeconds)}` : ''}`} />
            ))}
          </div>
        )}
        <Card title="Needs attention" pad={false}>
          {list.error && !list.items ? <div className="card-body"><ErrorBanner error={list.error} onRetry={list.reload} /></div>
            : !list.items ? <div className="card-body"><SkeletonRows rows={5} /></div>
              : list.items.length === 0 ? <EmptyState icon="✓" title="All webhooks processed">Nothing is stuck or failed.</EmptyState>
                : (
                  <div className={list.loading ? 'refetching' : undefined}>
                    <div className="table-wrap">
                      <table className="table">
                        <thead><tr><th scope="col">Webhook</th><th scope="col">Account</th><th scope="col">Brand</th><th scope="col">Status</th><th scope="col">Error</th><th scope="col">Received</th></tr></thead>
                        <tbody>
                          {list.items.map((w) => (
                            <tr key={w.id}>
                              <th scope="row" style={{ fontWeight: 400 }}><code>{w.topic}</code><div className="subtle">{w.provider} · #{w.id}</div></th>
                              <td className="break">{w.account}</td>
                              <td>{w.brand ? <Link href={`/b/${w.brand.id}/integrations`}>{w.brand.name}</Link> : <span className="subtle">Unmatched</span>}</td>
                              <td><StatusBadge status={w.status === 'stuck' ? 'pending' : 'error'} label={w.status === 'stuck' ? 'Stuck' : 'Failed'} /></td>
                              <td className="small" style={{ maxWidth: 360, overflowWrap: 'anywhere' }}>{w.error ?? <span className="subtle">—</span>}</td>
                              <td className="nowrap" title={fmtDateTime(w.receivedAt)}>{fmtRelative(w.receivedAt)}</td>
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
      </div>
    </>
  );
}
