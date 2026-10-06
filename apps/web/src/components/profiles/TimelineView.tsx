'use client';
import Link from 'next/link';
import { useMemo } from 'react';
import { Button } from '@/components/ui/Button';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtRelative, humanize } from '@/lib/format';
import { usePaged } from '@/lib/hooks';
import { messageAnchor } from './ExplainView';
import { normalizeTimelineItem } from './explain-model';

function summarize(props: Record<string, unknown>): string {
  const entries = Object.entries(props).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
  const s = entries.slice(0, 5).map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
  const extra = Object.keys(props).length - Math.min(5, entries.length);
  return extra > 0 ? `${s}${s ? ' · ' : ''}+${extra} more` : s;
}

const ORIGIN: Record<string, string> = { shopify: 'Shopify', api: 'API', relay: 'Relay', browser: 'Website', form: 'Signup form', import: 'CSV import' };

export function TimelineView({ brandId, profileId }: { brandId: string; profileId: string }) {
  const q = usePaged<unknown>(bp(brandId, `/profiles/${profileId}/timeline`), { limit: 100 });
  const items = useMemo(() => q.items?.map(normalizeTimelineItem), [q.items]);
  if (q.error && !items) return <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the timeline" />;
  if (!items) return <SkeletonRows rows={8} label="Loading timeline" />;
  if (items.length === 0) return <EmptyState icon="◷" title="No activity yet">Events (orders, site activity, email engagement) and messages will appear here, newest first.</EmptyState>;
  const machineCount = items.filter((i) => i.machine).length;
  const explainBase = `/b/${brandId}/profiles/${profileId}?tab=explain`;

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
          const isMsg = i.kind === 'message';
          const sourceHref = i.flowId ? `/b/${brandId}/flows/${i.flowId}` : i.campaignId ? `/b/${brandId}/campaigns/${i.campaignId}` : null;
          const notSent = isMsg && i.status && ['skipped', 'deferred', 'failed'].includes(i.status);
          const props = summarize(i.properties);
          return (
            <li key={`${i.kind}-${i.id}`} className="tl-item" style={i.machine ? { opacity: 0.6 } : undefined}>
              <span className={`tl-dot ${isMsg ? (notSent ? 'warn' : 'info') : i.machine ? '' : 'ok'}`} aria-hidden="true">{isMsg ? '✉' : i.machine ? '◌' : '•'}</span>
              <div className="tl-head">
                <span className="tl-title">{isMsg ? `Email: “${i.title}”` : i.title}</span>
                {i.machine && (
                  <Badge tone="outline" icon="◌" title={i.machineReasons.join(', ') || undefined}>
                    {/click/i.test(i.title) ? 'Bot click' : /open/i.test(i.title) ? 'Machine open' : 'Machine'}
                  </Badge>
                )}
                {isMsg && i.status && <StatusBadge status={i.status} />}
                {i.at && <time className="tl-time" dateTime={i.at} title={fmtDateTime(i.at)}>{fmtRelative(i.at)} · {fmtDateTime(i.at)}</time>}
              </div>
              <div className="tl-body small muted stack-sm" style={{ gap: 2 }}>
                {isMsg && (
                  <div className="row" style={{ gap: 8 }}>
                    {sourceHref && <span>From {i.flowId ? 'a flow' : 'a campaign'}: <Link href={sourceHref}>open</Link></span>}
                    {i.skipReason && <span>Reason: {humanize(i.skipReason)}</span>}
                    <Link href={`${explainBase}#${messageAnchor(i.id)}`}>{notSent ? 'Why wasn’t this sent?' : 'Why was this sent?'}</Link>
                  </div>
                )}
                {!isMsg && i.origin && <div>Source: {ORIGIN[i.origin] ?? humanize(i.origin)}</div>}
                {props && <div className="break">{props}</div>}
                {i.machine && i.machineReasons.length > 0 && <div>Classified as machine because: {i.machineReasons.map(humanize).join(', ')}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      {q.hasMore && <div className="row" style={{ justifyContent: 'center' }}><Button onClick={q.loadMore} loading={q.loading}>Load older activity</Button></div>}
      {q.error && <ErrorBanner error={q.error} onRetry={q.loadMore} title="Couldn’t load more activity" />}
    </div>
  );
}
