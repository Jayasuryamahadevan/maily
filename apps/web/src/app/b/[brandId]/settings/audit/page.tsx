'use client';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime, fmtRelative } from '@/lib/format';
import type { AuditEntry, ListResponse } from '@/lib/types';

function actorOf(a: AuditEntry['actor']): { label: string; type: string; agent: boolean } {
  if (!a) return { label: 'System', type: 'system', agent: false };
  if (typeof a === 'string') return { label: a, type: 'user', agent: false };
  return { label: a.label || a.id || a.type, type: a.type, agent: !!a.isAgent };
}

export default function AuditPage() {
  const { brandId } = useBrand();
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const load = async (from: string | null) => {
    setLoading(true); setError(null);
    try {
      const r = await api.get<ListResponse<AuditEntry>>(bp(brandId, '/audit'), { query: { limit: 50, cursor: from } });
      setRows((prev) => (from && prev ? [...prev, ...(r.data ?? [])] : r.data ?? []));
      setCursor(r.nextCursor ?? null);
    } catch (e) { setError(errorMessage(e)); } finally { setLoading(false); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setRows(null); void load(null); }, [brandId]);

  const f = filter.trim().toLowerCase();
  const shown = (rows ?? []).filter((r) => !f || JSON.stringify(r).toLowerCase().includes(f));

  return (
    <div className="stack">
      <p className="muted">Every change, key creation, export, approval and enforcement override is recorded here — including every action taken by an AI agent key.</p>
      <div className="toolbar">
        <TextField label="Filter loaded entries" labelHidden type="search" placeholder="Filter by action, actor, target…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        {rows && f && <span className="subtle" aria-live="polite">{shown.length} of {rows.length} loaded entries match</span>}
      </div>
      <Card pad={false}>
        {error && !rows ? <div className="card-body"><ErrorBanner error={error} onRetry={() => void load(null)} /></div>
          : !rows ? <div className="card-body"><SkeletonRows rows={6} label="Loading audit log" /></div>
          : rows.length === 0 ? <EmptyState icon="☰" title="No audit entries yet">Actions on this brand will appear here.</EmptyState>
          : shown.length === 0 ? <EmptyState icon="⌕" title="No matching entries">Try a different filter, or load more entries.</EmptyState>
          : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">When</th><th scope="col">Actor</th><th scope="col">Action</th><th scope="col">Target</th><th scope="col">Details</th></tr></thead>
                <tbody>
                  {shown.map((r) => {
                    const a = actorOf(r.actor);
                    return (
                      <tr key={r.id}>
                        <td className="nowrap"><time dateTime={r.at} title={fmtDateTime(r.at)}>{fmtRelative(r.at)}</time></td>
                        <td>
                          <div className="row" style={{ gap: 6 }}>
                            <span className="break">{a.label}</span>
                            {a.agent ? <Badge tone="accent" icon="✦">AI agent</Badge> : a.type === 'api_key' ? <Badge tone="outline">API key</Badge> : a.type === 'system' ? <Badge>System</Badge> : a.type === 'staff' ? <Badge tone="warn">Staff access</Badge> : null}
                          </div>
                          {r.ip && <div className="subtle">{r.ip}</div>}
                        </td>
                        <td><code>{r.action}</code></td>
                        <td className="break">{r.target ?? <span className="subtle">—</span>}</td>
                        <td>
                          {r.details !== undefined && r.details !== null
                            ? <details className="disclosure"><summary className="subtle">View</summary><pre className="code-block mt-2">{JSON.stringify(r.details, null, 2)}</pre></details>
                            : <span className="subtle">—</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
      </Card>
      {rows && error && <ErrorBanner error={error} onRetry={() => void load(cursor)} />}
      {rows && cursor && <div><Button loading={loading} onClick={() => void load(cursor)}>Load more</Button></div>}
      {rows && !cursor && rows.length > 0 && <p className="subtle">End of audit log.</p>}
      <LiveRegion>{loading && rows ? 'Loading more entries…' : ''}</LiveRegion>
    </div>
  );
}
