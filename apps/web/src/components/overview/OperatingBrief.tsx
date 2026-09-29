'use client';
import Link from 'next/link';
import { Card } from '@/components/ui/Card';
import { ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { StatusBadge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import type { MarketingOperatingBrief } from '@/lib/types';

const badgeState = (state: string) => state === 'block' ? 'blocked' : state;

/** One shared evidence view for a marketer and an MCP agent; it never offers a send shortcut. */
export function OperatingBrief({ brandId }: { brandId: string }) {
  const q = useApi<MarketingOperatingBrief>(bp(brandId, '/operations/brief'));
  const brief = q.data;
  if (q.error && !brief) return <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load the marketing operating brief" />;
  if (!brief) return <Card title="Marketing operating brief" id="operating-brief"><SkeletonRows rows={6} /></Card>;

  const areas = [...brief.areas].sort((a, b) => {
    const rank: Record<string, number> = { block: 0, attention: 1, info: 2, pass: 3 };
    return rank[a.state] - rank[b.state];
  });
  return (
    <Card title="Marketing operating brief" id="operating-brief"
      actions={<StatusBadge status={brief.state} label={brief.state === 'ready' ? 'Ready' : brief.state === 'blocked' ? 'Action required' : 'Needs attention'} />}>
      <p className="subtle" role="status">{brief.summary}</p>
      <ul className="health-list" style={{ marginTop: 14 }}>
        {areas.map((a) => (
          <li key={a.key}>
            <div className="grow">
              <div className="row" style={{ gap: 8 }}><strong>{a.label}</strong><StatusBadge status={badgeState(a.state)} /></div>
              <div className="subtle" style={{ marginTop: 3 }}>{a.detail}</div>
            </div>
            {(a.state === 'block' || a.state === 'attention') && <Link className="btn btn-sm" href={`/b/${brandId}${a.href}`}>Review</Link>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
