'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { LinkButton } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtRelative } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { ListResponse, Template } from '@/lib/types';

export default function TemplatesPage() {
  const { brandId } = useParams<{ brandId: string }>();
  const q = useApi<ListResponse<Template>>(bp(brandId, '/templates'), { limit: 200 });
  const base = `/b/${brandId}/templates`;
  return (
    <>
      <PageHeader title="Templates" description="Reusable email designs in MJML or HTML with Liquid personalisation. Every save is versioned."
        actions={<LinkButton href={`${base}/new`} variant="primary">New template</LinkButton>} />
      {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} /> : !q.data ? <div className="card card-pad"><SkeletonRows rows={6} label="Loading templates" /></div> : q.data.data.length === 0 ? (
        <div className="card"><EmptyState icon="▤" title="No templates yet" action={<LinkButton href={`${base}/new`} variant="primary">Create a template</LinkButton>}>
          Start from the responsive MJML starter; it already includes the unsubscribe link and postal address that inbox providers require.
        </EmptyState></div>
      ) : (
        <div className="card table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Name</th><th scope="col">Format</th><th scope="col" className="num">Version</th><th scope="col">Updated</th></tr></thead>
            <tbody>
              {q.data.data.map((t) => (
                <tr key={t.id}>
                  <td><Link href={`${base}/${t.id}`}><strong>{t.name}</strong></Link></td>
                  <td><Badge tone={t.format === 'mjml' ? 'accent' : 'outline'}>{t.format.toUpperCase()}</Badge></td>
                  <td className="num">{t.version != null ? `v${t.version}` : '—'}</td>
                  <td className="nowrap" title={fmtDateTime(t.updatedAt)}>{fmtRelative(t.updatedAt ?? t.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
