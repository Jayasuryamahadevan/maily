'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { LinkButton } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { StatusBadge } from '@/components/ui/Status';
import { ImportFlowButton } from '@/components/flows/ImportFlowButton';
import { triggerSummary } from '@/components/flows/graph';
import { fmtDateTime, fmtRelative } from '@/lib/format';
import { useFlows, useLists, useSegments } from '@/lib/lookups';

export default function FlowsPage() {
  const { brandId } = useParams<{ brandId: string }>();
  const flows = useFlows(brandId);
  const lists = useLists(brandId);
  const segments = useSegments(brandId);
  const ctx = { lists: lists.data?.data, segments: segments.data?.data };
  return (
    <>
      <PageHeader title="Flows" description="Automations that react to what customers do. Every run records a step-by-step trace, so you can always see why someone got — or didn’t get — an email."
        actions={<><ImportFlowButton brandId={brandId} /><LinkButton variant="primary" href={`/b/${brandId}/flows/new`}>+ New flow</LinkButton></>} />
      {flows.error ? <ErrorBanner error={flows.error} onRetry={flows.reload} />
        : !flows.data ? <div className="card card-pad"><SkeletonRows rows={5} label="Loading flows" /></div>
        : flows.data.data.length === 0 ? (
          <div className="card">
            <EmptyState icon="⤳" title="No flows yet" action={<LinkButton variant="primary" href={`/b/${brandId}/flows/new`}>Browse the flow library</LinkButton>}>
              Start from a proven template — welcome series, abandoned cart, browse abandonment, post-purchase, win-back or sunset — or import a flow exported from another brand.
            </EmptyState>
          </div>
        ) : (
          <div className="card table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Name</th><th scope="col">Status</th><th scope="col">Trigger</th><th scope="col" className="num">Steps</th><th scope="col" className="num">Version</th><th scope="col">Updated</th><th scope="col"><span className="sr-only">Report</span></th></tr></thead>
              <tbody>
                {flows.data.data.map((f) => (
                  <tr key={f.id}>
                    <td><Link href={`/b/${brandId}/flows/${f.id}`}><strong>{f.name}</strong></Link></td>
                    <td><StatusBadge status={f.status} /></td>
                    <td className="muted">{triggerSummary(f.definition?.trigger, ctx)}</td>
                    <td className="num">{f.definition ? Object.keys(f.definition.nodes ?? {}).length : '—'}</td>
                    <td className="num">{f.version !== undefined ? `v${f.version}` : '—'}</td>
                    <td title={fmtDateTime(f.updatedAt)}>{fmtRelative(f.updatedAt)}</td>
                    <td className="right"><Link href={`/b/${brandId}/flows/${f.id}/report`}>Report</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </>
  );
}
