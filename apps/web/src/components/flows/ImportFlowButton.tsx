'use client';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { ErrorBanner } from '@/components/ui/Feedback';
import { api, bp, errorMessage } from '@/lib/api';
import type { Flow, FlowExport } from '@/lib/types';

/** Extracts the new flow id from an import/create response ({...Flow} or {flow: Flow}). */
export const flowIdOf = (r: unknown): string | undefined => {
  const o = r as { id?: string; flow?: { id?: string } } | undefined;
  return o?.id ?? o?.flow?.id;
};

export function ImportFlowButton({ brandId }: { brandId: string }) {
  const router = useRouter();
  const ref = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onFile = async (file: File) => {
    setError(null);
    let body: FlowExport;
    try {
      body = JSON.parse(await file.text()) as FlowExport;
    } catch (e) {
      setError(`${file.name} is not valid JSON: ${(e as Error).message}`);
      return;
    }
    if (!body || body.relayFlow !== 1 || typeof body.definition !== 'object') {
      setError(`${file.name} is not a Relay flow export (expected {"relayFlow": 1, "name", "definition", "templates"}).`);
      return;
    }
    setBusy(true);
    try {
      const r = await api.post<Flow>(bp(brandId, '/flows/import'), body);
      const id = flowIdOf(r);
      if (id) router.push(`/b/${brandId}/flows/${id}`);
      else router.refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      if (ref.current) ref.current.value = '';
    }
  };

  return (
    <>
      <label className="btn" aria-busy={busy || undefined}>
        {busy ? <span className="spinner" aria-hidden="true" /> : <span aria-hidden="true">⇪</span>} Import JSON
        <input ref={ref} type="file" accept="application/json,.json" className="sr-only" disabled={busy}
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFile(f); }} />
      </label>
      {error && <div style={{ flexBasis: '100%' }}><ErrorBanner error={error} title="Import failed" /></div>}
    </>
  );
}
