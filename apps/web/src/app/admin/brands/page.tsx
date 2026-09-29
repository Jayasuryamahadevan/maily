'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SelectField, TextField } from '@/components/ui/Field';
import { Badge, SendStatusPill, StatusBadge } from '@/components/ui/Status';
import { useDebounced, usePaged } from '@/lib/hooks';
import { fmtDate, fmtInt } from '@/lib/format';
import type { AdminBrand } from '@/lib/types';

export default function AdminDirectoryPage() {
  const [search, setSearch] = useState('');
  const [review, setReview] = useState('');
  const [send, setSend] = useState('');
  const q = useDebounced(search.trim(), 350);
  const list = usePaged<AdminBrand>('/admin/brands', { q: q || undefined, reviewStatus: review || undefined, sendStatus: send || undefined, limit: 25 });
  const filtered = !!(q || review || send);

  return (
    <>
      <PageHeader title="Organizations & brands" breadcrumbs={<Link href="/admin">Staff console</Link>}
        description="Search every tenant by brand name, slug, organization name or brand id. Opening a brand gives read-only support access and is recorded in its audit log." />
      <div className="filter-bar" role="search">
        <TextField label="Search" type="search" className="search-input" placeholder="Brand, slug, org or brand id" value={search} onChange={(e) => setSearch(e.target.value)} />
        <SelectField label="Review status" value={review} onChange={(e) => setReview(e.target.value)} inputSize="sm">
          <option value="">Any</option><option value="pending">Pending</option><option value="approved">Approved</option><option value="rejected">Rejected</option>
        </SelectField>
        <SelectField label="Send status" value={send} onChange={(e) => setSend(e.target.value)} inputSize="sm">
          <option value="">Any</option><option value="active">Active</option><option value="warming">Warming</option><option value="throttled">Throttled</option><option value="paused">Paused</option><option value="under_review">Under review</option>
        </SelectField>
        {filtered && <Button size="sm" variant="ghost" onClick={() => { setSearch(''); setReview(''); setSend(''); }}>Clear filters</Button>}
      </div>
      <Card title="Brands" pad={false}>
        {list.error && !list.items ? <div className="card-body"><ErrorBanner error={list.error} onRetry={list.reload} title="Couldn’t load the directory" /></div>
          : !list.items ? <div className="card-body"><SkeletonRows rows={8} /></div>
            : list.items.length === 0 ? <EmptyState icon="⌕" title="No matching brands">{filtered ? 'Try a different search or clear the filters.' : 'No brands exist yet.'}</EmptyState>
              : (
                <div className={list.loading ? 'refetching' : undefined}>
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th scope="col">Brand</th><th scope="col">Organization</th><th scope="col">Review</th><th scope="col">Send status</th><th scope="col">Setup</th><th scope="col" className="num">Sent (7d)</th><th scope="col">Created</th></tr></thead>
                      <tbody>
                        {list.items.map((b) => (
                          <tr key={b.id}>
                            <th scope="row" style={{ fontWeight: 500 }}><Link href={`/b/${b.id}`}>{b.name}</Link><div className="subtle">{b.slug}</div></th>
                            <td>{b.org.name}{b.org.kind === 'agency' && <> <Badge tone="accent">Agency</Badge></>}</td>
                            <td><StatusBadge status={b.reviewStatus} /></td>
                            <td><SendStatusPill status={b.sendStatus} /></td>
                            <td className="small">{b.domainVerified ? '✓ domain' : '○ no domain'} · {b.hasPostalAddress ? '✓ address' : '○ no address'}</td>
                            <td className="num">{fmtInt(b.sent7d)}</td>
                            <td className="nowrap">{fmtDate(b.createdAt)}</td>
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
    </>
  );
}
