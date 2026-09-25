'use client';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { TextAreaField, TextField } from '@/components/ui/Field';
import { ErrorBanner } from '@/components/ui/Feedback';
import { api, bp } from '@/lib/api';
import { useMutation } from '@/lib/hooks';

export function ReviewRequestForm({ brandId, onDone }: { brandId: string; onDone: () => void }) {
  const [website, setWebsite] = useState('');
  const [businessDescription, setDesc] = useState('');
  const [listSources, setSources] = useState('');
  const [volume, setVolume] = useState('');
  const m = useMutation((body: unknown) => api.post(bp(brandId, '/review/request'), body));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await m.run({ website: website.trim(), businessDescription: businessDescription.trim(), listSources: listSources.trim(), expectedMonthlyVolume: Number(volume) || 0 });
    if (r !== undefined) onDone();
  };
  return (
    <form onSubmit={submit} className="stack">
      <p className="muted">New brands are reviewed before marketing sends begin. This protects every sender on the platform from phishing and purchased lists. Reviews usually take one business day.</p>
      <TextField label="Store website" type="url" required placeholder="https://acme.com" value={website} onChange={(e) => setWebsite(e.target.value)} />
      <TextAreaField label="What do you sell?" required rows={3} value={businessDescription} onChange={(e) => setDesc(e.target.value)} />
      <TextAreaField label="Where do your subscribers come from?" required rows={3} hint="e.g. Shopify checkout opt-in, site signup form. Purchased or rented lists are not allowed." value={listSources} onChange={(e) => setSources(e.target.value)} />
      <TextField label="Expected emails per month" type="number" min={0} required value={volume} onChange={(e) => setVolume(e.target.value)} />
      <ErrorBanner error={m.error} title="Couldn’t submit review request" />
      <div className="row"><Button type="submit" variant="primary" loading={m.pending}>Submit for review</Button></div>
    </form>
  );
}
