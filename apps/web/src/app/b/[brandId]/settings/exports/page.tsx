'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Alert, EmptyState, ErrorBanner, LiveRegion } from '@/components/ui/Feedback';
import { SelectField } from '@/components/ui/Field';
import { StatusBadge } from '@/components/ui/Status';
import { api, API_PREFIX, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtBytes, fmtDateTime } from '@/lib/format';
import { useMutation } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import type { DataExport, ExportKind } from '@/lib/types';

const KINDS: { value: ExportKind; label: string; help: string }[] = [
  { value: 'profiles', label: 'Profiles', help: 'All profiles with properties, consent evidence and suppression state.' },
  { value: 'messages', label: 'Messages', help: 'Every message decision: sent, skipped (with reason) or deferred, plus delivery results.' },
  { value: 'events', label: 'Events', help: 'The raw, immutable event log (orders, clicks, opens with machine/bot flags…).' },
  { value: 'full', label: 'Full account', help: 'Everything above plus segments, templates, flows (portable JSON) and campaigns.' },
];
const DONE = ['ready', 'completed', 'failed'];
const isReady = (s: string) => s === 'ready' || s === 'completed';

export default function ExportsPage() {
  const { brandId, role } = useBrand();
  const storeKey = `relay.exports.${brandId}`;
  const [kind, setKind] = useState<ExportKind>('profiles');
  const [items, setItems] = useState<DataExport[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const loaded = useRef(false);

  useEffect(() => {
    try { const raw = localStorage.getItem(storeKey); if (raw) setItems(JSON.parse(raw) as DataExport[]); } catch { /* storage unavailable */ }
    loaded.current = true;
  }, [storeKey]);
  useEffect(() => {
    if (!loaded.current) return;
    try { localStorage.setItem(storeKey, JSON.stringify(items.slice(0, 20))); } catch { /* ignore */ }
  }, [items, storeKey]);

  const pendingIds = items.filter((i) => !DONE.includes(i.status)).map((i) => i.id).join(',');
  useEffect(() => {
    if (!pendingIds) return;
    const ids = pendingIds.split(',');
    const t = setInterval(async () => {
      for (const id of ids) {
        try {
          const r = await api.get<DataExport>(bp(brandId, `/exports/${encodeURIComponent(id)}`));
          setPollError(null);
          setItems((prev) => prev.map((p) => (p.id === id ? r : p)));
          if (isReady(r.status)) setMsg(`${r.kind} export is ready to download.`);
          if (r.status === 'failed') setMsg(`${r.kind} export failed.`);
        } catch (e) { setPollError((e as Error).message); }
      }
    }, 3000);
    return () => clearInterval(t);
  }, [pendingIds, brandId]);

  const request = useMutation(async () => {
    const r = await api.post<DataExport>(bp(brandId, '/exports'), { kind });
    setItems((prev) => [r, ...prev.filter((p) => p.id !== r.id)]);
    setMsg(`Requested a ${kind} export. This page checks its progress every few seconds.`);
  });

  const canExport = roleAtLeast(role, 'analyst');
  const onSubmit = (e: FormEvent) => { e.preventDefault(); void request.run(); };
  const sel = KINDS.find((k) => k.value === kind)!;

  return (
    <div className="stack-lg">
      <Alert tone="info" title="Everything is exportable — no lock-in">
        Your profiles, consent evidence, events, message decisions and flow definitions belong to you. Exports are audit-logged.
      </Alert>
      {canExport ? (
        <Card title="Request an export" id="req">
          <form className="stack" onSubmit={onSubmit}>
            <SelectField label="What to export" value={kind} onChange={(e) => setKind(e.target.value as ExportKind)} hint={sel.help}>
              {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </SelectField>
            <ErrorBanner error={request.error} title="Could not request export" />
            <div><Button type="submit" variant="primary" loading={request.pending}>Request export</Button></div>
          </form>
        </Card>
      ) : <Alert tone="info">Exporting data requires the analyst role or higher.</Alert>}

      <Card title="Your recent exports" id="list" pad={false}>
        {items.length === 0 ? (
          <EmptyState icon="⇩" title="No exports requested from this browser">Exports you request here are tracked on this device until they’re ready.</EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">Requested</th><th scope="col">Completed</th><th scope="col" className="num">Size</th><th scope="col"><span className="sr-only">Download</span></th></tr></thead>
              <tbody>
                {items.map((x) => (
                  <tr key={x.id}>
                    <td>{KINDS.find((k) => k.value === x.kind)?.label ?? x.kind}</td>
                    <td><StatusBadge status={x.status} />{x.error && <div className="field-error">{x.error}</div>}</td>
                    <td className="nowrap">{fmtDateTime(x.createdAt)}</td>
                    <td className="nowrap">{fmtDateTime(x.completedAt)}</td>
                    <td className="num">{fmtBytes(x.sizeBytes)}</td>
                    <td className="right">
                      {isReady(x.status)
                        ? <a className="btn btn-sm btn-primary" href={`${API_PREFIX}${bp(brandId, `/exports/${encodeURIComponent(x.id)}/download`)}`}>Download</a>
                        : x.status === 'failed' ? null : <span className="subtle row" style={{ gap: 6 }}><span className="spinner" aria-hidden="true" />Preparing…</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {pollError && <ErrorBanner error={pollError} title="Could not check export progress" />}
      <LiveRegion>{msg}</LiveRegion>
    </div>
  );
}
