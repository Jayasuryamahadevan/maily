'use client';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { SelectField, TextAreaField, TextField } from '@/components/ui/Field';
import { ErrorBanner } from '@/components/ui/Feedback';
import { api } from '@/lib/api';
import { useMutation } from '@/lib/hooks';
import type { Brand } from '@/lib/types';

const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'INR', 'JPY', 'SEK', 'DKK', 'NOK', 'CHF'];

function defaultTz() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export function CreateBrandForm({ orgId, onCreated }: { orgId: string; onCreated: (b: Brand) => void }) {
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState(defaultTz);
  const [currency, setCurrency] = useState('USD');
  const [postalAddress, setPostal] = useState('');
  const [defaultFromName, setFromName] = useState('');
  const [defaultFromEmail, setFromEmail] = useState('');
  const m = useMutation((body: Record<string, unknown>) => api.post<Brand>(`/orgs/${encodeURIComponent(orgId)}/brands`, body));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const body: Record<string, unknown> = { name: name.trim(), timezone, currency };
    if (postalAddress.trim()) body.postalAddress = postalAddress.trim();
    if (defaultFromName.trim()) body.defaultFromName = defaultFromName.trim();
    if (defaultFromEmail.trim()) body.defaultFromEmail = defaultFromEmail.trim();
    const b = await m.run(body);
    if (b) onCreated(b);
  };

  return (
    <form onSubmit={submit} className="stack">
      <div className="form-grid">
        <TextField label="Brand name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Outdoor" className="span-2" />
        <TextField label="Timezone" value={timezone} onChange={(e) => setTimezone(e.target.value)} hint="IANA name, used for quiet hours and reporting days." />
        <SelectField label="Currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>
          {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </SelectField>
        <TextField label="Default from name" value={defaultFromName} onChange={(e) => setFromName(e.target.value)} placeholder="Acme" />
        <TextField label="Default from email" type="email" value={defaultFromEmail} onChange={(e) => setFromEmail(e.target.value)} placeholder="hello@acme.com" />
        <TextAreaField label="Postal address" className="span-2" rows={2} value={postalAddress} onChange={(e) => setPostal(e.target.value)}
          hint="Required in every marketing email by CAN-SPAM/CASL. You can add it later in Settings." />
      </div>
      <ErrorBanner error={m.error} title="Couldn’t create brand" />
      <div className="row"><Button type="submit" variant="primary" loading={m.pending} disabled={!name.trim()}>Create brand</Button></div>
    </form>
  );
}
