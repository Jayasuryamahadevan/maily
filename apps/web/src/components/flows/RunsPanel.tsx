'use client';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { SelectField } from '@/components/ui/Field';
import { StatusBadge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtRelative } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { FlowDefinition, FlowRunTrace, ListResponse } from '@/lib/types';
import type { NameCtx } from './graph';
import { TraceTimeline } from './TraceTimeline';

type RunDetail = FlowRunTrace | { run: FlowRunTrace; steps?: FlowRunTrace['steps'] };

export function RunsPanel({ brandId, flowId, def, ctx }: { brandId: string; flowId: string; def: FlowDefinition; ctx: NameCtx }) {
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const runs = useApi<ListResponse<FlowRunTrace>>(bp(brandId, `/flows/${flowId}/runs`), { status, limit: 25 });
  return (
    <Card title="Recent runs" id="runs" actions={
      <SelectField label="Status" labelHidden inputSize="sm" value={status} onChange={(e) => setStatus(e.target.value)}>
        <option value="">All statuses</option>
        <option value="active">Active</option><option value="waiting">Waiting</option>
        <option value="completed">Completed</option><option value="exited">Exited</option><option value="failed">Failed</option>
      </SelectField>
    } pad={false}>
      {runs.error ? <div className="card-body"><ErrorBanner error={runs.error} onRetry={runs.reload} /></div>
        : !runs.data ? <div className="card-body"><SkeletonRows rows={3} /></div>
        : runs.data.data.length === 0 ? <EmptyState icon="⤳" title="No runs yet">Runs appear here once profiles enter this flow.</EmptyState>
        : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Profile / run</th><th scope="col">Status</th><th scope="col">Entered</th><th scope="col">Current step</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {runs.data.data.map((r) => {
                  const pid = (r as unknown as { profileId?: string; profileEmail?: string });
                  return (
                    <tr key={r.id}>
                      <td>{pid.profileEmail ?? pid.profileId ?? <code>{r.id}</code>}{r.holdout && <span className="badge badge-info" style={{ marginLeft: 6 }}>holdout</span>}</td>
                      <td><StatusBadge status={r.status} /></td>
                      <td title={fmtDateTime(r.enteredAt)}>{fmtRelative(r.enteredAt)}</td>
                      <td>{r.currentNode ? <code>{r.currentNode}</code> : r.exitReason ?? '—'}{r.nextRunAt && <div className="subtle">next {fmtRelative(r.nextRunAt)}</div>}</td>
                      <td className="right"><Button size="sm" onClick={() => setOpen(r.id)}>Trace</Button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      <Dialog open={open !== null} onClose={() => setOpen(null)} title="Run trace" wide>
        {open && <RunDetailView brandId={brandId} runId={open} def={def} ctx={ctx} />}
      </Dialog>
    </Card>
  );
}

function RunDetailView({ brandId, runId, def, ctx }: { brandId: string; runId: string; def: FlowDefinition; ctx: NameCtx }) {
  const q = useApi<RunDetail>(bp(brandId, `/flow-runs/${runId}`));
  if (q.error) return <ErrorBanner error={q.error} onRetry={q.reload} />;
  if (!q.data) return <SkeletonRows rows={4} />;
  const run: FlowRunTrace = 'run' in q.data ? { ...q.data.run, steps: q.data.steps ?? q.data.run.steps ?? [] } : q.data;
  return (
    <div className="stack">
      <dl className="kv">
        <dt>Status</dt><dd><StatusBadge status={run.status} /></dd>
        <dt>Entered</dt><dd>{fmtDateTime(run.enteredAt)}</dd>
        {run.endedAt && <><dt>Ended</dt><dd>{fmtDateTime(run.endedAt)}{run.exitReason ? ` — ${run.exitReason}` : ''}</dd></>}
        {run.flowVersion !== undefined && <><dt>Flow version</dt><dd>v{run.flowVersion} <span className="subtle">(runs finish on the version they started on)</span></dd></>}
        {run.holdout && <><dt>Holdout</dt><dd>Yes — no emails sent (measures incrementality)</dd></>}
      </dl>
      <TraceTimeline steps={run.steps ?? []} def={def} ctx={ctx} />
    </div>
  );
}
