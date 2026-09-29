'use client';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Alert, EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, TextAreaField, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi, useMutation } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import type { SubscriptionTopic } from '@/lib/types';
import { useConfirm } from '@/components/ui/ConfirmDialog';

export default function SubscriptionSettingsPage() {
  const { ask, dialog } = useConfirm();
  const { brandId, role } = useBrand();
  const topics = useApi<{ data: SubscriptionTopic[] }>(bp(brandId, '/subscription-topics'));
  const canEdit = roleAtLeast(role, 'admin');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [defaultSubscribed, setDefaultSubscribed] = useState(true);
  const [saved, setSaved] = useState('');
  const create = useMutation(async () => {
    const row = await api.post<SubscriptionTopic>(bp(brandId, '/subscription-topics'), { name: name.trim(), description: description.trim() || undefined, defaultSubscribed });
    topics.setData((old) => old ? { data: [...old.data, row] } : { data: [row] });
    setName(''); setDescription(''); setDefaultSubscribed(true); setSaved(`Created “${row.name}”.`);
    return row;
  });
  const archive = useMutation(async (topic: SubscriptionTopic) => {
    const row = await api.patch<SubscriptionTopic>(bp(brandId, `/subscription-topics/${topic.id}`), { status: 'archived' });
    topics.setData((old) => old ? { data: old.data.map((t) => t.id === row.id ? row : t) } : { data: [row] });
    setSaved(`Archived “${row.name}”. Existing records remain intact.`);
    return row;
  });
  const submit = (e: FormEvent) => { e.preventDefault(); setSaved(''); if (name.trim()) void create.run(); };

  return (
    <div className="stack-lg">
      {dialog}
      <Card title="Recipient subscription topics">
        <div className="stack">
          <p className="muted">Topics let a subscriber choose which categories of marketing email they receive. Every campaign selects one topic, and the worker checks the latest preference immediately before sending. Global unsubscribe, complaints and bounces always win.</p>
          {!canEdit && <Alert tone="info">Only admins and owners can create or archive topics.</Alert>}
          {topics.error && !topics.data ? <ErrorBanner error={topics.error} onRetry={topics.reload} /> : !topics.data ? <SkeletonRows rows={4} label="Loading subscription topics" /> : topics.data.data.length === 0 ? <EmptyState title="No topics configured" /> : (
            <div className="table-wrap"><table className="table"><thead><tr><th>Topic</th><th>Default</th><th>Status</th><th className="num">Opted out</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
              {topics.data.data.map((t) => <tr key={t.id}><td><strong>{t.name}</strong>{t.description && <div className="small subtle">{t.description}</div>}</td><td>{t.defaultSubscribed ? 'Subscribed' : 'Unsubscribed'}</td><td><Badge tone={t.status === 'active' ? 'ok' : 'neutral'}>{t.status}</Badge>{t.isDefault && <Badge tone="accent">Default</Badge>}</td><td className="num">{t.optedOutCount ?? 0}</td><td className="right">{canEdit && t.status === 'active' && !t.isDefault && <Button size="sm" variant="ghost" loading={archive.pending} onClick={() => ask({ title: `Archive “${t.name}”?`, body: 'It cannot be selected for future campaigns.', confirmLabel: 'Archive topic' }, () => void archive.run(t))}>Archive</Button>}</td></tr>)}
            </tbody></table></div>
          )}
          <ErrorBanner error={archive.error} title="Could not archive topic" />
        </div>
      </Card>
      {canEdit && <Card title="Create a topic"><form className="stack" onSubmit={submit}><div className="form-grid"><TextField label="Topic name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} placeholder="Product updates" /><TextAreaField label="What recipients should expect" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} rows={2} placeholder="New releases and product tips." /></div><Checkbox label="Subscribe existing and future subscribers by default" checked={defaultSubscribed} onChange={(e) => setDefaultSubscribed(e.target.checked)} hint="People can change this from their email preferences page." /><ErrorBanner error={create.error} title="Could not create topic" /><div><Button type="submit" variant="primary" loading={create.pending} disabled={!name.trim()}>Create topic</Button></div></form></Card>}
      <LiveRegion>{saved}</LiveRegion>
    </div>
  );
}
