'use client';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/Field';
import { ErrorBanner } from '@/components/ui/Feedback';
import { api } from '@/lib/api';
import { useMutation } from '@/lib/hooks';
import type { Org, OrgKind } from '@/lib/types';

export function CreateOrgForm({ onCreated }: { onCreated: (o: Org) => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<OrgKind>('brand');
  const m = useMutation((body: { name: string; kind: OrgKind }) => api.post<Org>('/orgs', body));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const o = await m.run({ name: name.trim(), kind });
    if (o) onCreated(o);
  };
  return (
    <form onSubmit={submit} className="stack">
      <TextField label="Organization name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Inc. or Northwind Agency" />
      <fieldset>
        <legend>What kind of organization?</legend>
        <div className="stack-sm">
          <label className="check"><input type="radio" name="kind" value="brand" checked={kind === 'brand'} onChange={() => setKind('brand')} />
            <span><strong>A brand</strong><span className="field-hint" style={{ display: 'block' }}>You run marketing for your own store.</span></span></label>
          <label className="check"><input type="radio" name="kind" value="agency" checked={kind === 'agency'} onChange={() => setKind('agency')} />
            <span><strong>An agency</strong><span className="field-hint" style={{ display: 'block' }}>You manage several client brands. Each brand’s data stays separate; you get a cross-client portfolio view.</span></span></label>
        </div>
      </fieldset>
      <ErrorBanner error={m.error} title="Couldn’t create organization" />
      <div className="row"><Button type="submit" variant="primary" loading={m.pending} disabled={!name.trim()}>Create organization</Button></div>
    </form>
  );
}
