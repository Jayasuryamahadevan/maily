'use client';
import Link from 'next/link';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtRelative, humanize } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { ListResponse, TimelineItem } from '@/lib/types';

function summarize(props: Record<string, unknown> | undefined): string {
  if (!props) return '';
  const entries = Object.entries(props).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
  const s = entries.slice(0, 5).map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
  const extra = Object.keys(props).length - Math.min(5, entries.length);
  return extra > 0 ? `${s}${s ? ' · ' : ''}+${extra} more` : s;
}

export function TimelineView({ brandId, profileId }: { brandId: string; profileId: string }) {
  const q = useApi<ListResponse<TimelineItem> | TimelineItem[]>(bp(brandId, `/profiles/${profileId}/timeline`), { limit: 100 });
  if (q.error && !q.data) return <ErrorBanner error={q.error} onRetry={q.reload} />;
  if (!q.data) return <SkeletonRows rows={8} label="Loading timeline" />;
  const items = Array.isArray(q.data) ? q.data : q.data.data ?? [];
  if (items.length === 0) return <EmptyState icon="◷" title="No activity yet">Events (orders, site activity, email engagement) and messages will appear here, newest first.</EmptyState>;
  const machineCount = items.filter((i) => i.isMachine).length;

  return (
    <div className="stack">
      {machineCount > 0 && (
        <p className="subtle">
          <span aria-hidden="true">◌ </span>{machineCount} machine open{machineCount === 1 ? '' : 's'} / bot click{machineCount === 1 ? '' : 's'} shown faded.
          They are recorded but excluded from engagement, segments and attribution by default.
        </p>
      )}
      <ol className="timeline" aria-label="Activity, newest first">
        {items.map((i) => {
          const machine = !!i.isMachine;
          const isMsg = i.kind === 'message';
          const sourceHref = i.source ? `/b/${brandId}/${i.source.type === 'flow' ? 'flows' : 'campaigns'}/${i.source.id}` : null;
          return (
            <li key={`${i.kind}-${i.id}`} className="tl-item" style={machine ? { opacity: 0.6 } : undefined}>
              <span className={`tl-dot ${isMsg ? 'info' : machine ? '' : 'ok'}`} aria-hidden="true">{isMsg ? '✉' : machine ? '◌' : '•'}</span>
              <div className="tl-head">
                <span className="tl-title">{isMsg ? (i.subject ? `Email: “${i.subject}”` : 'Email') : i.metric ?? 'Event'}</span>
                {machine && (
                  <Badge tone="outline" icon="◌" title={i.machineReasons?.join(', ')}>
                    {/click/i.test(i.metric ?? '') ? 'Bot click' : /open/i.test(i.metric ?? '') ? 'Machine open' : 'Machine'}
                  </Badge>
                )}
                {isMsg && i.status && <StatusBadge status={i.status} />}
                <time className="tl-time" dateTime={i.at} title={fmtDateTime(i.at)}>{fmtRelative(i.at)} · {fmtDateTime(i.at)}</time>
              </div>
              <div className="tl-body small muted stack-sm" style={{ gap: 2 }}>
                {i.source && (
                  <div>From {i.source.type}: {sourceHref ? <Link href={sourceHref}>{i.source.name ?? i.source.id}</Link> : i.source.name}{i.source.nodeLabel || i.source.nodeId ? ` › ${i.source.nodeLabel ?? i.source.nodeId}` : ''}</div>
                )}
                {typeof i.value === 'number' && <div>Value: {i.value}</div>}
                {summarize(i.properties) && <div className="break">{summarize(i.properties)}</div>}
                {machine && i.machineReasons && i.machineReasons.length > 0 && <div>Classified as machine because: {i.machineReasons.map(humanize).join(', ')}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
