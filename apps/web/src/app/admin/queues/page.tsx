'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SelectField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { useApi, usePaged } from '@/lib/hooks';
import { fmtDateTime, fmtDuration, fmtInt, fmtRelative } from '@/lib/format';
import type { AdminDeadJob, AdminQueues } from '@/lib/types';

const LANE_HELP: Record<string, string> = {
  realtime: 'Event processing and flow progress',
  bulk: 'Campaign batches and Shopify backfills',
  maintenance: 'Breakers, domains, privacy, exports, cleanup',
};

export default function AdminQueuesPage() {
  const q = useApi<AdminQueues>('/admin/queues');
  const [lane, setLane] = useState('');
  const [kind, setKind] = useState('');
  const dead = usePaged<AdminDeadJob>('/admin/jobs/dead', { lane: lane || undefined, kind: kind || undefined, limit: 25 });

  return (
    <>
      <PageHeader title="Queues & dead letters" breadcrumbs={<Link href="/admin">Staff console</Link>}
        description="Durable Postgres queue health per lane. A growing oldest-due age means workers aren’t keeping up; expired leases mean a worker died mid-job (the scheduler reaps them)."
        actions={<Button onClick={() => { q.reload(); dead.reload(); }} loading={q.loading}>Refresh</Button>} />
      <div className="stack-lg">
        <Card title="Lanes" pad={false}>
          {q.error && !q.data ? <div className="card-body"><ErrorBanner error={q.error} onRetry={q.reload} /></div> : !q.data ? <div className="card-body"><SkeletonRows rows={3} /></div> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Lane</th><th scope="col" className="num">Queued</th><th scope="col" className="num">Due now</th><th scope="col" className="num">Oldest due</th><th scope="col" className="num">Running</th><th scope="col" className="num">Expired leases</th><th scope="col" className="num">Dead (24h)</th><th scope="col" className="num">Dead (all)</th></tr></thead>
                <tbody>
                  {q.data.lanes.map((l) => (
                    <tr key={l.lane}>
                      <th scope="row" style={{ fontWeight: 500 }}>{l.lane}<div className="subtle">{LANE_HELP[l.lane]}</div></th>
                      <td className="num">{fmtInt(l.queued)}</td>
                      <td className="num">{fmtInt(l.due)}</td>
                      <td className="num">{l.oldestDueSeconds === null ? <span className="subtle">—</span> : l.oldestDueSeconds > 300 ? <span className="tone-warn"><span aria-hidden="true">▲ </span>{fmtDuration(l.oldestDueSeconds)}</span> : fmtDuration(l.oldestDueSeconds)}</td>
                      <td className="num">{fmtInt(l.running)}</td>
                      <td className="num">{l.expiredLeases > 0 ? <span className="tone-warn"><span aria-hidden="true">▲ </span>{fmtInt(l.expiredLeases)}</span> : '0'}</td>
                      <td className="num">{l.dead24h > 0 ? <span className="tone-danger"><span aria-hidden="true">✕ </span>{fmtInt(l.dead24h)}</span> : '0'}</td>
                      <td className="num">{fmtInt(l.deadTotal)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {q.data && q.data.deadByKind7d.length > 0 && (
          <Card title="Dead letters by job kind (7 days)">
            <div className="row">{q.data.deadByKind7d.map((k) => (
              <button key={k.kind} type="button" className="btn btn-sm" aria-pressed={kind === k.kind} onClick={() => setKind(kind === k.kind ? '' : k.kind)}>
                <code>{k.kind}</code> <Badge tone="danger">{fmtInt(k.count)}</Badge>
              </button>
            ))}</div>
          </Card>
        )}

        <Card title="Dead-lettered jobs" pad={false} actions={<div className="row">
          <SelectField label="Lane" labelHidden inputSize="sm" value={lane} onChange={(e) => setLane(e.target.value)}>
            <option value="">All lanes</option><option value="realtime">realtime</option><option value="bulk">bulk</option><option value="maintenance">maintenance</option>
          </SelectField>
          {kind && <Button size="sm" variant="ghost" onClick={() => setKind('')}>Kind: {kind} ✕</Button>}
        </div>}>
          {dead.error && !dead.items ? <div className="card-body"><ErrorBanner error={dead.error} onRetry={dead.reload} /></div>
            : !dead.items ? <div className="card-body"><SkeletonRows rows={5} /></div>
              : dead.items.length === 0 ? <EmptyState icon="✓" title="No dead-lettered jobs">Jobs land here after exhausting their retries.</EmptyState>
                : (
                  <div className={dead.loading ? 'refetching' : undefined}>
                    <div className="table-wrap">
                      <table className="table">
                        <caption>Job payloads are never shown. Error text is truncated and email addresses are redacted.</caption>
                        <thead><tr><th scope="col">Job</th><th scope="col">Brand</th><th scope="col" className="num">Attempts</th><th scope="col">Last error</th><th scope="col">Died</th></tr></thead>
                        <tbody>
                          {dead.items.map((j) => (
                            <tr key={j.id}>
                              <th scope="row" style={{ fontWeight: 400 }}><code>{j.kind}</code><div className="subtle">#{j.id} · {j.lane}</div></th>
                              <td>{j.brand ? <Link href={`/b/${j.brand.id}`}>{j.brand.name}</Link> : <span className="subtle">Platform</span>}</td>
                              <td className="num">{j.attempts}/{j.maxAttempts}</td>
                              <td className="small" style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>{j.lastError ?? <span className="subtle">—</span>}</td>
                              <td className="nowrap" title={fmtDateTime(j.finishedAt)}>{fmtRelative(j.finishedAt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {dead.error && <div className="card-body"><ErrorBanner error={dead.error} onRetry={dead.loadMore} /></div>}
                    {dead.hasMore && <div className="card-footer"><Button size="sm" onClick={dead.loadMore} loading={dead.loading}>Load more</Button></div>}
                  </div>
                )}
        </Card>
      </div>
    </>
  );
}
