'use client';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/Field';
import { api, bp } from '@/lib/api';
import { useDebounced } from '@/lib/hooks';
import type { ListResponse, Profile } from '@/lib/types';

const label = (p: Profile) => p.email ?? p.externalId ?? p.id;

/** Search a profile to personalise a preview. `null` = sample data. */
export function ProfilePicker({ brandId, value, onChange }: { brandId: string; value: Profile | null; onChange: (p: Profile | null) => void }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 300);
  const [results, setResults] = useState<Profile[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const listId = useId();
  useEffect(() => {
    if (!dq.trim()) { setResults([]); return; }
    const ctrl = new AbortController();
    api.get<ListResponse<Profile>>(bp(brandId, '/profiles'), { query: { q: dq, limit: 8 }, signal: ctrl.signal })
      .then((r) => { setResults(r.data); setErr(null); })
      .catch((e) => { if ((e as Error).name !== 'AbortError') setErr((e as Error).message); });
    return () => ctrl.abort();
  }, [dq, brandId]);

  if (value) {
    return (
      <div className="row">
        <span className="small">Personalised for <strong>{label(value)}</strong></span>
        <Button size="sm" variant="ghost" onClick={() => onChange(null)}>Use sample data</Button>
      </div>
    );
  }
  return (
    <div className="stack-sm" style={{ gap: 4 }}>
      <TextField label="Preview as profile" inputSize="sm" placeholder="Search email or name (optional)" value={q} onChange={(e) => setQ(e.target.value)}
        hint="Without a profile the preview uses sample data." error={err} aria-controls={listId} />
      {results.length > 0 && (
        <ul id={listId} className="list-plain card-subtle stack-sm" style={{ gap: 2, padding: 4 }} aria-label="Matching profiles">
          {results.map((p) => (
            <li key={p.id}><button type="button" className="btn btn-ghost btn-sm" style={{ width: '100%', justifyContent: 'flex-start' }} onClick={() => { onChange(p); setQ(''); setResults([]); }}>{label(p)}{p.firstName ? ` · ${p.firstName}` : ''}</button></li>
          ))}
        </ul>
      )}
      {dq.trim() && results.length === 0 && !err && <span className="subtle" aria-live="polite">No matching profiles.</span>}
    </div>
  );
}
