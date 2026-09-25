'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { LinkButton } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { Tooltip, Unavailable } from '@/components/ui/Tooltip';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtInt, fmtMs, fmtRelative } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { ListResponse, Segment } from '@/lib/types';

const TIME_RELATIVE_HELP = 'Membership changes with the clock alone (e.g. "in the last 30 days"), so Relay re-evaluates this segment periodically even when no new events arrive.';

export default function SegmentsPage() {
  const { brandId } = useParams<{ brandId: string }>();
  const q = useApi<ListResponse<Segment>>(bp(brandId, '/segments'), { limit: 200 });
  const base = `/b/${brandId}/segments`;
  return (
    <>
      <PageHeader title="Segments" description="Dynamic groups of profiles, evaluated from events and properties. Engagement conditions count human activity only by default."
        actions={<LinkButton href={`${base}/new`} variant="primary">New segment</LinkButton>} />
      <ErrorBanner error={q.data ? q.error : null} onRetry={q.reload} />
      {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} /> : !q.data ? <div className="card card-pad"><SkeletonRows rows={6} label="Loading segments" /></div> : q.data.data.length === 0 ? (
        <div className="card"><EmptyState icon="⧉" title="No segments yet" action={<LinkButton href={`${base}/new`} variant="primary">Create your first segment</LinkButton>}>
          Segments power campaign audiences and flow conditions. Try “Placed an order in the last 90 days”.
        </EmptyState></div>
      ) : (
        <div className="card table-wrap">
          <table className="table">
            <thead><tr>
              <th scope="col">Name</th><th scope="col" className="num">Members</th><th scope="col">Evaluation</th>
              <th scope="col">Last evaluated</th><th scope="col" className="num">Eval time</th><th scope="col">Type</th><th scope="col"><span className="sr-only">Actions</span></th>
            </tr></thead>
            <tbody>
              {q.data.data.map((s) => (
                <tr key={s.id}>
                  <td><Link href={`${base}/${s.id}`}><strong>{s.name}</strong></Link></td>
                  <td className="num">{s.memberCount === null || s.memberCount === undefined
                    ? <Unavailable reason={s.evalStatus === 'evaluating' || s.evalStatus === 'pending' ? 'Evaluation in progress — count will appear when it finishes' : 'Not evaluated yet'} />
                    : fmtInt(s.memberCount)}</td>
                  <td>
                    <span className="row">
                      <StatusBadge status={s.evalStatus} />
                      {s.evalError && <Tooltip content={s.evalError} label="Evaluation error details" />}
                    </span>
                  </td>
                  <td className="nowrap" title={fmtDateTime(s.lastFullEvalAt)}>{fmtRelative(s.lastFullEvalAt)}</td>
                  <td className="num">{fmtMs(s.lastEvalMs)}</td>
                  <td>{s.timeRelative ? <span className="row"><Badge tone="info" icon="◷">Time-relative</Badge><Tooltip content={TIME_RELATIVE_HELP} label="What is time-relative?" /></span> : <span className="subtle">Event-driven</span>}</td>
                  <td className="right"><LinkButton size="sm" href={`${base}/${s.id}`}>Edit</LinkButton></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
