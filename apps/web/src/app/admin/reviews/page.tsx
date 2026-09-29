'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SegControl, TextAreaField } from '@/components/ui/Field';
import { Badge, SendStatusPill } from '@/components/ui/Status';
import { api, errorMessage } from '@/lib/api';
import { usePaged } from '@/lib/hooks';
import { fmtDate, fmtInt, fmtRelative } from '@/lib/format';
import { useToast } from '@/lib/toast';
import type { AdminBrand, ReviewStatus } from '@/lib/types';

type Decision = 'approved' | 'rejected';

export default function ReviewQueuePage() {
  const { toast } = useToast();
  const [status, setStatus] = useState<ReviewStatus>('pending');
  const q = usePaged<AdminBrand>('/admin/brands', { reviewStatus: status, order: status === 'pending' ? 'oldest' : 'newest', limit: 20 });
  const [deciding, setDeciding] = useState<{ brand: AdminBrand; decision: Decision } | null>(null);
  const [notes, setNotes] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const notesError = deciding?.decision === 'rejected' && notes.trim().length < 10 ? 'Explain the rejection (at least 10 characters) — the brand sees why and what to fix.' : null;

  const open = (brand: AdminBrand, decision: Decision) => { setDeciding({ brand, decision }); setNotes(''); setError(null); setTouched(false); };
  const submit = async () => {
    if (!deciding) return;
    setTouched(true);
    if (notesError) return;
    setPending(true);
    setError(null);
    try {
      await api.post(`/admin/brands/${encodeURIComponent(deciding.brand.id)}/review`, { status: deciding.decision, notes: notes.trim() });
      toast(`${deciding.brand.name} ${deciding.decision}.`);
      setDeciding(null);
      q.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <PageHeader title="Brand review queue" breadcrumbs={<Link href="/admin">Staff console</Link>}
        description="New brands can’t send marketing email until reviewed. Check the business, list sources and setup, then approve or reject with notes. Decisions are audited."
        actions={<SegControl label="Review status" value={status} onChange={setStatus} options={[{ value: 'pending', label: 'Pending' }, { value: 'rejected', label: 'Rejected' }, { value: 'approved', label: 'Approved' }]} />} />
      {q.error && !q.items ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the review queue" />
        : !q.items ? <div className="card card-pad"><SkeletonRows rows={6} /></div>
          : q.items.length === 0 ? <div className="card"><EmptyState icon="✓" title={status === 'pending' ? 'Queue is clear' : `No ${status} brands`}>{status === 'pending' ? 'No brands are waiting for review.' : 'Nothing to show.'}</EmptyState></div>
            : (
              <div className={['stack', q.loading ? 'refetching' : ''].join(' ')}>
                {q.items.map((b) => {
                  const rr = b.reviewRequest;
                  return (
                    <Card key={b.id} title={<span className="row">{b.name}<span className="subtle">· {b.org.name}{b.org.kind === 'agency' ? ' (agency)' : ''}</span></span>}
                      actions={<><SendStatusPill status={b.sendStatus} /><Badge tone="outline">Created {fmtRelative(b.createdAt)}</Badge></>}
                      footer={<>
                        <Link className="btn btn-sm btn-ghost" href={`/b/${b.id}`}>Open brand (read-only)</Link>
                        {b.reviewStatus !== 'rejected' && <Button size="sm" variant="danger" onClick={() => open(b, 'rejected')}>Reject…</Button>}
                        {b.reviewStatus !== 'approved' && <Button size="sm" variant="primary" onClick={() => open(b, 'approved')}>Approve…</Button>}
                      </>}>
                      <div className="grid grid-2">
                        {rr ? (
                          <dl className="review-detail">
                            <dt>Website</dt><dd>{rr.website ? <a href={rr.website} target="_blank" rel="noopener noreferrer nofollow">{rr.website}</a> : '—'}</dd>
                            <dt>Sells</dt><dd>{rr.businessDescription ?? '—'}</dd>
                            <dt>List sources</dt><dd>{rr.listSources ?? '—'}</dd>
                            <dt>Expected volume</dt><dd>{rr.expectedMonthlyVolume !== null ? `${fmtInt(rr.expectedMonthlyVolume)} / month` : '—'}</dd>
                            <dt>Submitted</dt><dd>{fmtDate(rr.submittedAt)}</dd>
                          </dl>
                        ) : <p className="subtle">The brand hasn’t submitted a review request yet.</p>}
                        <ul className="health-list" aria-label="Setup checks">
                          <li><span>Verified sending domain</span>{b.domainVerified ? <Badge tone="ok" icon="✓">Yes</Badge> : <Badge tone="warn" icon="○">No</Badge>}</li>
                          <li><span>Postal address</span>{b.hasPostalAddress ? <Badge tone="ok" icon="✓">Set</Badge> : <Badge tone="warn" icon="○">Missing</Badge>}</li>
                          <li><span>Sent in last 7 days</span><span className="num">{fmtInt(b.sent7d)}</span></li>
                          {b.reviewNotes && <li><span>Previous notes</span><span className="small muted">{b.reviewNotes}</span></li>}
                        </ul>
                      </div>
                    </Card>
                  );
                })}
                {q.error && <ErrorBanner error={q.error} onRetry={q.loadMore} />}
                {q.hasMore && <div><Button onClick={q.loadMore} loading={q.loading}>Load more</Button></div>}
              </div>
            )}
      <Dialog open={deciding !== null} onClose={() => { if (!pending) setDeciding(null); }} title={deciding ? `${deciding.decision === 'approved' ? 'Approve' : 'Reject'} ${deciding.brand.name}?` : 'Review'}>
        {deciding && (
          <div className="stack">
            <p>{deciding.decision === 'approved'
              ? 'The brand can start sending marketing email (subject to domain verification, warm-up limits and the circuit breaker).'
              : 'Marketing sends stay blocked. The brand can fix the issues and request review again.'}</p>
            <TextAreaField label={deciding.decision === 'rejected' ? 'Reason (shown to the brand)' : 'Notes (optional)'} rows={4} maxLength={2000}
              value={notes} onChange={(e) => setNotes(e.target.value)} error={touched ? notesError : null} />
            <ErrorBanner error={error} title="Couldn’t record the decision" />
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <Button onClick={() => setDeciding(null)} disabled={pending}>Cancel</Button>
              <Button variant={deciding.decision === 'approved' ? 'primary' : 'danger'} loading={pending} onClick={() => void submit()}>
                {deciding.decision === 'approved' ? 'Approve brand' : 'Reject brand'}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </>
  );
}
