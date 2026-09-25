'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/Field';
import { EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { api, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useDebounced } from '@/lib/hooks';
import { DASH, fmtDate, fmtInt, humanize } from '@/lib/format';
import type { ListResponse, Profile } from '@/lib/types';
import { fullName } from '@/components/profiles/reasons';
import { ProfileImportDialog } from '@/components/profiles/ProfileImportDialog';

export default function ProfilesPage() {
  const { brandId } = useBrand();
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 350);
  const [rows, setRows] = useState<Profile[] | undefined>(undefined);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api.get<ListResponse<Profile>>(bp(brandId, '/profiles'), { query: { q: dq, limit: 50 }, signal: ctrl.signal })
      .then((r) => { setRows(r.data); setCursor(r.nextCursor); setLoading(false); })
      .catch((e) => { if ((e as Error).name !== 'AbortError') { setError(errorMessage(e)); setLoading(false); } });
    return () => ctrl.abort();
  }, [brandId, dq, tick]);

  const more = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const r = await api.get<ListResponse<Profile>>(bp(brandId, '/profiles'), { query: { q: dq, limit: 50, cursor } });
      setRows((prev) => [...(prev ?? []), ...r.data]);
      setCursor(r.nextCursor);
    } catch (e) { setError(errorMessage(e)); } finally { setLoadingMore(false); }
  };

  return (
    <>
      <PageHeader title="Profiles" description="Everyone this brand knows about. Open a profile and use Explain to see exactly why each email was sent, skipped or deferred." actions={<ProfileImportDialog brandId={brandId} onCompleted={() => setTick((t) => t + 1)} />} />
      <div className="card">
        <div className="card-header">
          <form role="search" className="grow" style={{ maxWidth: 420 }} onSubmit={(e) => e.preventDefault()}>
            <TextField label="Search profiles" labelHidden type="search" placeholder="Search by email, name or external ID…" value={q} onChange={(e) => setQ(e.target.value)} />
          </form>
          <LiveRegion>{!loading && rows ? `${fmtInt(rows.length)}${cursor ? '+' : ''} profile${rows.length === 1 ? '' : 's'}${dq ? ` matching “${dq}”` : ''}` : ''}</LiveRegion>
        </div>
        <div className="card-body" style={{ padding: 0 }}>
          {error && <div style={{ padding: 16 }}><ErrorBanner error={error} onRetry={() => setTick((t) => t + 1)} /></div>}
          {loading && !rows ? <div style={{ padding: 16 }}><SkeletonRows rows={8} label="Loading profiles" /></div>
            : rows && rows.length === 0 ? (
              dq ? <EmptyState icon="⌕" title="No matching profiles">Nothing matches “{dq}”. Search covers email, first/last name and external ID.</EmptyState>
                : <EmptyState icon="☺" title="No profiles yet">Profiles arrive from your Shopify store, a CSV import, signup forms, or the events API. Connect Shopify under Integrations to backfill existing customers.</EmptyState>
            ) : rows && (
              <div className="table-wrap" aria-busy={loading || undefined}>
                <table className="table">
                  <caption className="sr-only">Profiles</caption>
                  <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Email consent</th><th scope="col">Country</th><th scope="col">Created</th></tr></thead>
                  <tbody>
                    {rows.map((p) => (
                      <tr key={p.id}>
                        <td><Link href={`/b/${brandId}/profiles/${p.id}`} className="break">{p.email ?? <span className="muted">(no email) {p.externalId ?? p.id}</span>}</Link></td>
                        <td>{fullName(p) || DASH}</td>
                        <td><div className="row"><StatusBadge status={p.emailConsent} />{p.suppression && <Badge tone="danger" icon="⊘" title={`Suppressed since ${fmtDate(p.suppression.createdAt)}`}>Suppressed: {humanize(p.suppression.reason)}</Badge>}</div></td>
                        <td>{p.country ?? DASH}</td>
                        <td className="nowrap">{fmtDate(p.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        </div>
        {cursor && <div className="card-footer" style={{ justifyContent: 'center' }}><Button onClick={more} loading={loadingMore}>Load more</Button></div>}
      </div>
    </>
  );
}
