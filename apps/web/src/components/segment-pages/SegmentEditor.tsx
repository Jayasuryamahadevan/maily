'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { SegmentBuilder, EMPTY_SEGMENT, describeSegment } from '@/components/segments/SegmentBuilder';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, ErrorBanner, LiveRegion, Skeleton, SkeletonRows } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { Unavailable } from '@/components/ui/Tooltip';
import { api, ApiError, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime, fmtInt, fmtMs, fmtRelative } from '@/lib/format';
import { useApi, useDebounced, useMutation } from '@/lib/hooks';
import { useLists, useSegments } from '@/lib/lookups';
import type { ListResponse, Profile, Segment, SegmentGroup, SegmentPreview } from '@/lib/types';
import { useConfirm } from '@/components/ui/ConfirmDialog';

const profileName = (p: Profile) => [p.firstName, p.lastName].filter(Boolean).join(' ') || '—';

export function SegmentEditor({ segmentId }: { segmentId?: string }) {
  const { ask, dialog } = useConfirm();
  const { brandId } = useBrand();
  const router = useRouter();
  const base = `/b/${brandId}/segments`;
  const existing = useApi<Segment>(segmentId ? bp(brandId, `/segments/${segmentId}`) : null);
  const lists = useLists(brandId);
  const segments = useSegments(brandId);

  const [name, setName] = useState('');
  const [def, setDef] = useState<SegmentGroup>(EMPTY_SEGMENT);
  const [loaded, setLoaded] = useState(!segmentId);
  const [saved, setSaved] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (existing.data && !loaded) {
      setName(existing.data.name);
      setDef(existing.data.definition);
      setLoaded(true);
    }
  }, [existing.data, loaded]);

  const listItems = useMemo(() => (lists.data?.data ?? []).map((l) => ({ id: l.id, name: l.name })), [lists.data]);
  const segItems = useMemo(() => (segments.data?.data ?? []).map((s) => ({ id: s.id, name: s.name })), [segments.data]);

  // ---- live preview ----
  const debounced = useDebounced(def, 600);
  const [preview, setPreview] = useState<SegmentPreview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => {
    if (!loaded) return;
    const ctrl = new AbortController();
    setPreviewing(true);
    api.post<SegmentPreview>(bp(brandId, '/segments/preview'), { definition: debounced }, { signal: ctrl.signal })
      .then((p) => { setPreview(p); setPreviewErr(null); setPreviewing(false); })
      .catch((e) => { if ((e as Error).name === 'AbortError') return; setPreviewErr(errorMessage(e)); setPreviewing(false); });
    return () => ctrl.abort();
  }, [debounced, brandId, loaded]);

  const save = useMutation(async () => {
    if (segmentId) {
      const s = await api.patch<Segment>(bp(brandId, `/segments/${segmentId}`), { name, definition: def });
      existing.setData(s);
      return s;
    }
    const s = await api.post<Segment>(bp(brandId, '/segments'), { name, definition: def });
    router.replace(`${base}/${s.id}`);
    return s;
  });
  const del = useMutation(async () => {
    await api.del(bp(brandId, `/segments/${segmentId}`));
    router.push(base);
  });

  const onSave = async () => {
    const r = await save.run();
    if (r) { setSaved(`Saved at ${new Date().toLocaleTimeString()}`); setDirty(false); }
  };

  const change = (g: SegmentGroup) => { setDef(g); setDirty(true); setSaved(null); };

  if (segmentId && existing.error && !existing.data) return <ErrorBanner error={existing.error} onRetry={existing.reload} />;
  if (!loaded) return <div className="card card-pad"><SkeletonRows rows={8} label="Loading segment" /></div>;

  const seg = existing.data;
  const nameError = !name.trim() ? 'Give the segment a name' : null;

  return (
    <>
      {dialog}
      <PageHeader
        breadcrumbs={<Link href={base}>Segments</Link>}
        title={segmentId ? name || 'Segment' : 'New segment'}
        actions={<>
          {segmentId && <Button variant="danger" loading={del.pending} onClick={() => ask({ title: `Delete segment “${name}”?`, body: 'Campaigns and flows that use it will stop matching.', tone: 'danger', confirmLabel: 'Delete segment' }, () => void del.run())}>Delete</Button>}
          <Button variant="primary" onClick={onSave} loading={save.pending} disabled={!!nameError}>{segmentId ? 'Save changes' : 'Create segment'}</Button>
        </>}
      />
      <div className="stack">
        {(() => {
          // A definition change to a segment that live flows depend on needs flows:activate; the API lists those flows.
          const d = save.errorObj instanceof ApiError && save.errorObj.status === 403 ? (save.errorObj.details as { flows?: { id: string; name: string }[] } | undefined) : undefined;
          if (!d?.flows?.length) return <ErrorBanner error={save.error} title="Could not save" />;
          return (
            <Alert tone="danger" title="Live flows use this segment">
              Changing its definition changes who those flows reach, so it needs approval-level permission (flows:activate). Ask a marketer, admin or owner, or save a copy as a new segment.
              <ul className="list-disc mt-2">{d.flows.map((f) => <li key={f.id}><Link href={`/b/${brandId}/flows/${f.id}`}>{f.name}</Link></li>)}</ul>
            </Alert>
          );
        })()}
        <ErrorBanner error={del.error} title="Could not delete" />
        <LiveRegion>{saved ?? (dirty && segmentId ? 'Unsaved changes' : '')}</LiveRegion>

        {seg && (
          <div className="card card-pad row" style={{ gap: 24 }}>
            <div><div className="subtle">Members</div><strong className="num">{seg.memberCount == null ? <Unavailable reason="Not evaluated yet" /> : fmtInt(seg.memberCount)}</strong></div>
            <div><div className="subtle">Evaluation</div><StatusBadge status={seg.evalStatus} /></div>
            <div><div className="subtle">Last full evaluation</div><span title={fmtDateTime(seg.lastFullEvalAt)}>{fmtRelative(seg.lastFullEvalAt)}</span></div>
            <div><div className="subtle">Eval time</div><span className="num">{fmtMs(seg.lastEvalMs)}</span></div>
            {seg.timeRelative && <Badge tone="info" icon="◷">Time-relative: re-evaluated periodically</Badge>}
            {seg.evalError && <Alert tone="danger" title="Last evaluation failed">{seg.evalError}</Alert>}
          </div>
        )}

        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', alignItems: 'start' }}>
          <Card title="Definition">
            <div className="stack">
              <TextField label="Name" value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} error={nameError} required />
              <SegmentBuilder value={def} onChange={change} lists={listItems} segments={segItems} selfId={segmentId} />
              <div className="card-subtle small"><strong>In plain English: </strong>{describeSegment(def, { lists: listItems, segments: segItems })}</div>
            </div>
          </Card>
          <PreviewPanel brandId={brandId} preview={preview} error={previewErr} pending={previewing} />
        </div>

        {segmentId && <MembersSection brandId={brandId} segmentId={segmentId} />}
      </div>
    </>
  );
}

function PreviewPanel({ brandId, preview, error, pending }: { brandId: string; preview: SegmentPreview | null; error: string | null; pending: boolean }) {
  return (
    <Card title="Live preview" actions={pending ? <span className="row subtle"><span className="spinner" aria-hidden="true" /> Updating…</span> : null}>
      <div className="stack">
        <LiveRegion>{error ? `Preview failed: ${error}` : preview && !pending ? `Preview updated: ${fmtInt(preview.count)} profiles in ${fmtMs(preview.ms)}` : ''}</LiveRegion>
        {error && <Alert tone="warn" title="This definition can’t be evaluated yet">{error}</Alert>}
        {!preview && !error ? (
          <div className="stack-sm"><Skeleton height={32} width="40%" /><Skeleton height={14} width="60%" /></div>
        ) : preview && (
          <>
            <div className="row" style={{ alignItems: 'baseline', gap: 12, opacity: error ? 0.5 : 1 }}>
              <span className="kpi-value">{fmtInt(preview.count)}</span>
              <span className="muted">matching profiles</span>
              <span className="subtle">computed in {fmtMs(preview.ms)}</span>
            </div>
            {error && <p className="subtle">Showing the last valid preview.</p>}
            {preview.sample.length === 0 ? <p className="subtle">No sample profiles — nobody matches.</p> : (
              <div className="table-wrap">
                <table className="table table-compact">
                  <caption>Sample of up to 10 matching profiles</caption>
                  <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Consent</th></tr></thead>
                  <tbody>
                    {preview.sample.map((p) => (
                      <tr key={p.id}>
                        <td className="break"><Link href={`/b/${brandId}/profiles/${p.id}`}>{p.email ?? p.externalId ?? p.id}</Link></td>
                        <td>{profileName(p)}</td>
                        <td><StatusBadge status={p.emailConsent} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function MembersSection({ brandId, segmentId }: { brandId: string; segmentId: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Profile[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const load = useMutation(async (c?: string | null) => {
    const r = await api.get<ListResponse<Profile>>(bp(brandId, `/segments/${segmentId}/members`), { query: { limit: 50, cursor: c ?? undefined } });
    setRows((prev) => (c ? [...prev, ...r.data] : r.data));
    setCursor(r.nextCursor);
    return r;
  });
  return (
    <section className="card">
      <details className="disclosure" onToggle={(e) => { const o = (e.target as HTMLDetailsElement).open; setOpen(o); if (o && cursor === undefined) void load.run(null); }}>
        <summary className="card-header" style={{ borderBottom: open ? undefined : 0 }}><h2 style={{ fontSize: 15 }}>View members</h2></summary>
        <div className="card-body stack">
          <ErrorBanner error={load.error} onRetry={() => void load.run(null)} />
          {cursor === undefined && load.pending ? <SkeletonRows rows={5} label="Loading members" /> : rows.length === 0 && !load.error ? <p className="subtle">No members yet. If the segment was just saved, evaluation may still be running.</p> : (
            <div className="table-wrap">
              <table className="table table-compact">
                <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Consent</th><th scope="col">Created</th></tr></thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.id}>
                      <td className="break"><Link href={`/b/${brandId}/profiles/${p.id}`}>{p.email ?? p.externalId ?? p.id}</Link></td>
                      <td>{profileName(p)}</td>
                      <td><StatusBadge status={p.emailConsent} /></td>
                      <td className="nowrap">{fmtDateTime(p.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {cursor && <div><Button onClick={() => void load.run(cursor)} loading={load.pending}>Load more</Button></div>}
          <LiveRegion>{rows.length > 0 ? `${rows.length} members shown` : ''}</LiveRegion>
        </div>
      </details>
    </section>
  );
}
