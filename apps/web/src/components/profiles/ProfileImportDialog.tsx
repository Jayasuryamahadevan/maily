'use client';
import { useEffect, useRef, useState } from 'react';
import { api, bp, errorMessage } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Alert, ErrorBanner, LiveRegion } from '@/components/ui/Feedback';
import { Checkbox, TextField } from '@/components/ui/Field';

type Import = { id: string; status: string; totalRows: number; processedRows: number; createdRows: number; updatedRows: number; skippedRows: number; error?: string | null; errorSummary?: { line: number; message: string }[] };

const MAX_BYTES = 20 * 1024 * 1024;

/** A deliberately narrow UI around the API's staged import protocol. No client-side parsing means
 * the server remains the sole source of mapping, consent and audit decisions. */
export function ProfileImportDialog({ brandId, onCompleted, list, label = 'Import CSV' }: {
  brandId: string; onCompleted: () => void;
  /** Also add every imported profile to this list. */
  list?: { id: string; name: string; doubleOptIn: boolean };
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [attested, setAttested] = useState(false);
  const [source, setSource] = useState('');
  const [importing, setImporting] = useState(false);
  const [current, setCurrent] = useState<Import | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const close = () => { if (importing) return; setOpen(false); setError(null); setCurrent(null); };
  const poll = async (id: string) => {
    try {
      const next = await api.get<Import>(bp(brandId, `/profile-imports/${id}`));
      setCurrent(next);
      if (next.status === 'completed') { setImporting(false); onCompleted(); return; }
      if (next.status === 'failed' || next.status === 'cancelled') { setImporting(false); return; }
      timer.current = setTimeout(() => void poll(id), 1500);
    } catch (e) { setError(errorMessage(e)); setImporting(false); }
  };
  const upload = async () => {
    if (!file) { setError('Choose a CSV file.'); return; }
    if (file.size > MAX_BYTES) { setError('The CSV must be 20 MiB or smaller.'); return; }
    if (!/\.csv$/i.test(file.name) && file.type !== 'text/csv') { setError('Choose a .csv file.'); return; }
    if (attested && source.trim().length < 10) { setError('Describe the documented consent source (at least 10 characters).'); return; }
    if (attested && list?.doubleOptIn) { setError(`“${list.name}” uses double opt-in, so contacts can’t be added to it as already subscribed. Import without the attestation, or use a single opt-in list.`); return; }
    setError(null); setImporting(true);
    try {
      const staged = await api.post<{ id: string; uploadPath: string }>(bp(brandId, '/profile-imports'), {
        ...(list ? { listId: list.id } : {}),
        consent: attested ? { state: 'subscribed', source: source.trim(), attested: true } : { state: 'never_subscribed' },
      });
      const queued = await api.putRaw<Import>(staged.uploadPath.replace(`/v1/brands/${brandId}`, ''), file, 'text/csv');
      setCurrent(queued);
      void poll(staged.id);
    } catch (e) { setError(errorMessage(e)); setImporting(false); }
  };
  const done = current?.status === 'completed' || current?.status === 'failed' || current?.status === 'cancelled';
  return <>
    <Button onClick={() => setOpen(true)}>{label}</Button>
    <Dialog open={open} onClose={close} title={list ? `Import profiles into “${list.name}”` : 'Import profiles from CSV'}>
      <div className="stack-md">
        {list && <p className="small muted">Every valid row is created or updated as a profile and added to this list.</p>}
        <p className="small">Accepted columns: <code>email</code>, <code>external_id</code>, <code>first_name</code>, <code>last_name</code>, <code>phone</code>, <code>timezone</code>, <code>country</code>, and <code>property.name</code>. Maximum 100,000 rows and 20 MiB.</p>
        {error && <ErrorBanner error={error} />}
        {!current && <>
          <label className="field"><span className="field-label">CSV file</span><input type="file" accept=".csv,text/csv" disabled={importing} onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
          <Checkbox label="These contacts gave documented permission to receive marketing email" checked={attested} disabled={importing} onChange={(e) => setAttested(e.target.checked)} />
          {attested && <TextField label="Consent source" value={source} disabled={importing} onChange={(e) => setSource(e.target.value)} hint="For example: Checkout opt-in, retained consent record, 2026-09 export." />}
          <Alert tone="warn">Without this attestation, imported profiles are stored as non-subscribed and cannot receive marketing email.</Alert>
          <div className="row end"><Button variant="ghost" onClick={close} disabled={importing}>Cancel</Button><Button onClick={upload} loading={importing}>Upload and import</Button></div>
        </>}
        {current && <>
          <LiveRegion>Import {current.status}. {current.processedRows} of {current.totalRows} rows processed.</LiveRegion>
          <p><strong>{current.status}</strong> — {current.processedRows}/{current.totalRows} processed; {current.createdRows} created, {current.updatedRows} updated, {current.skippedRows} skipped.</p>
          {current.error && <Alert tone="danger">{current.error}</Alert>}
          {current.errorSummary?.length ? <Alert tone="warn" title="First invalid rows">{current.errorSummary.slice(0, 5).map((e) => <div key={`${e.line}:${e.message}`}>Line {e.line}: {e.message}</div>)}</Alert> : null}
          {done && <div className="row end"><Button onClick={close}>Done</Button></div>}
        </>}
      </div>
    </Dialog>
  </>;
}
