'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { BotDefenses, EmbedSnippet, FormFields, type FormDraft } from '@/components/forms/FormFields';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime, fmtInt } from '@/lib/format';
import { isNotFound, useApi, useMutation } from '@/lib/hooks';
import { useLists } from '@/lib/lookups';
import type { SignupForm } from '@/lib/types';

const toDraft = (f: SignupForm): FormDraft => ({ name: f.name, listId: f.listId ?? '', doubleOptIn: f.doubleOptIn, consentText: f.consentText ?? '', successMessage: f.successMessage ?? '' });

export default function FormDetailPage() {
  const { brandId } = useBrand();
  const { formId } = useParams<{ formId: string }>();
  const router = useRouter();
  const path = bp(brandId, `/forms/${formId}`);
  const q = useApi<SignupForm>(path);
  const lists = useLists(brandId);
  const [draft, setDraft] = useState<FormDraft | null>(null);
  const [saved, setSaved] = useState('');
  const [delOpen, setDelOpen] = useState(false);
  useEffect(() => { if (q.data && !draft) setDraft(toDraft(q.data)); }, [q.data, draft]);

  const save = useMutation(async () => {
    if (!draft) return;
    setSaved('');
    const f = await api.patch<SignupForm>(path, {
      name: draft.name.trim(), listId: draft.listId || null, doubleOptIn: draft.doubleOptIn,
      consentText: draft.consentText || null, successMessage: draft.successMessage || null,
    });
    if (f && f.id) { q.setData(f); setDraft(toDraft(f)); }
    setSaved(`Saved at ${new Date().toLocaleTimeString()}`);
  });
  const del = useMutation(async () => { await api.del(path); router.push(`/b/${brandId}/forms`); });

  const back = <Link href={`/b/${brandId}/forms`}>Forms</Link>;
  if (q.error && !q.data) return <><PageHeader title="Form" breadcrumbs={back} /><ErrorBanner title={isNotFound(q.errorObj) ? 'Form not found' : 'Could not load form'} error={q.error} onRetry={q.reload} /></>;
  if (!q.data || !draft) return <><PageHeader title="Form" breadcrumbs={back} /><SkeletonRows rows={6} label="Loading form" /></>;
  const f = q.data;
  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(f));

  return (
    <>
      <PageHeader breadcrumbs={back} title={f.name}
        description={<span className="row">{f.doubleOptIn ? <Badge tone="ok" icon="✓">Double opt-in on</Badge> : <Badge tone="warn" icon="▲">Double opt-in off</Badge>}<span className="subtle">Created {fmtDateTime(f.createdAt)}{f.submissions !== undefined ? ` · ${fmtInt(f.submissions)} submissions` : ''}</span></span>}
        actions={<Button variant="danger" onClick={() => setDelOpen(true)}>Delete</Button>} />
      <div className="grid grid-2" style={{ alignItems: 'start' }}>
        <Card title="Install">
          <div className="stack">
            <EmbedSnippet formId={f.id} />
            <div>
              <h3 style={{ marginBottom: 6 }}>Bot defenses (always on)</h3>
              <BotDefenses />
            </div>
          </div>
        </Card>
        <Card title="Settings">
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
            <FormFields draft={draft} onChange={setDraft} lists={lists.data?.data} listsError={lists.error} />
            <ErrorBanner error={save.error} title="Could not save" />
            <div className="row-between">
              <LiveRegion>{saved}</LiveRegion>
              <div className="row">
                <Button disabled={!dirty} onClick={() => setDraft(toDraft(f))}>Reset</Button>
                <Button type="submit" variant="primary" loading={save.pending} disabled={!dirty || !draft.name.trim()}>Save changes</Button>
              </div>
            </div>
          </form>
        </Card>
      </div>
      <Dialog open={delOpen} onClose={() => setDelOpen(false)} title="Delete this form?">
        <div className="stack">
          <p>The embed script will stop working on your site. Existing profiles and their consent evidence are kept.</p>
          <ErrorBanner error={del.error} />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={() => setDelOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={del.pending} onClick={() => void del.run()}>Delete form</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
