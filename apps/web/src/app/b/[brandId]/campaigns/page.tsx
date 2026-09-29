'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { audienceSummary } from '@/components/campaigns/audience';
import { Button, LinkButton } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SelectField } from '@/components/ui/Field';
import { StatusBadge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime, fmtInt, fmtRelative, humanize } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { useLists, useSegments } from '@/lib/lookups';
import { roleAtLeast } from '@/lib/session';
import type { Campaign, CampaignStatus, ListResponse } from '@/lib/types';

const STATUSES: CampaignStatus[] = ['draft', 'pending_approval', 'scheduled', 'sending', 'paused', 'sent', 'cancelled', 'failed'];
const PAGE = 50;

export default function CampaignsPage() {
  const { brandId } = useParams<{ brandId: string }>();
  const { role } = useBrand();
  const [status, setStatus] = useState('');
  // Stack of cursors: the last entry is the page being shown.
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1];
  const q = useApi<ListResponse<Campaign>>(bp(brandId, '/campaigns'), { limit: PAGE, status: status || undefined, cursor: cursor ?? undefined });
  const lists = useLists(brandId);
  const segments = useSegments(brandId);
  const base = `/b/${brandId}/campaigns`;
  const canCreate = roleAtLeast(role, 'marketer');
  const newButton = canCreate ? <LinkButton href={`${base}/new`} variant="primary">New campaign</LinkButton> : null;

  return (
    <>
      <PageHeader title="Campaigns" description="One-off sends to lists and segments. Every campaign runs preflight before it can be scheduled, and agents need a human’s approval to send."
        actions={newButton} />
      <div className="row" style={{ alignItems: 'end', marginBottom: 16 }}>
        <SelectField label="Status" inputSize="sm" value={status} onChange={(e) => { setStatus(e.target.value); setCursors([null]); }}>
          <option value="">All statuses</option>
          {STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
        </SelectField>
      </div>
      {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} /> : !q.data ? <div className="card card-pad"><SkeletonRows rows={6} label="Loading campaigns" /></div> : q.data.data.length === 0 ? (
        <div className="card">
          {status || cursors.length > 1
            ? <EmptyState icon="✉" title={`No ${humanize(status).toLowerCase()} campaigns`} action={<Button onClick={() => { setStatus(''); setCursors([null]); }}>Show all campaigns</Button>} />
            : <EmptyState icon="✉" title="No campaigns yet" action={canCreate ? <LinkButton href={`${base}/new`} variant="primary">Create your first campaign</LinkButton> : undefined}>
                Pick a template, choose lists or segments, and run preflight. Add a small holdout to measure the revenue each campaign really causes.
              </EmptyState>}
        </div>
      ) : (
        <>
          <ErrorBanner error={q.error} onRetry={q.reload} />
          <div className="card table-wrap">
            <table className="table">
              <thead><tr>
                <th scope="col">Name</th><th scope="col">Status</th><th scope="col">Audience</th>
                <th scope="col">Send time</th><th scope="col" className="num">Recipients</th><th scope="col">Updated</th><th scope="col"><span className="sr-only">Actions</span></th>
              </tr></thead>
              <tbody>
                {q.data.data.map((c) => (
                  <tr key={c.id}>
                    <td><Link href={`${base}/${c.id}`}><strong>{c.name}</strong></Link>{c.subject && <div className="subtle">{c.subject}</div>}</td>
                    <td><StatusBadge status={c.status} /></td>
                    <td className="muted">{audienceSummary(c.audience, lists.data?.data, segments.data?.data)}</td>
                    <td className="nowrap">{c.sentAt ? <>Sent {fmtDateTime(c.sentAt)}</> : c.sendAt ? fmtDateTime(c.sendAt) : <span className="subtle">—</span>}</td>
                    <td className="num">{c.recipientCount != null ? fmtInt(c.recipientCount) : <span className="subtle">—</span>}</td>
                    <td className="nowrap" title={fmtDateTime(c.updatedAt)}>{fmtRelative(c.updatedAt)}</td>
                    <td className="right">
                      <LinkButton size="sm" href={c.status === 'draft' ? `${base}/${c.id}` : `${base}/${c.id}/report`}>{c.status === 'draft' ? 'Edit' : 'Report'}</LinkButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(cursors.length > 1 || q.data.nextCursor) && (
            <div className="row-between mt-4">
              <Button disabled={cursors.length <= 1} onClick={() => setCursors((cs) => cs.slice(0, -1))}>← Newer</Button>
              <Button disabled={!q.data.nextCursor} onClick={() => setCursors((cs) => [...cs, q.data!.nextCursor])}>Older →</Button>
            </div>
          )}
        </>
      )}
    </>
  );
}
