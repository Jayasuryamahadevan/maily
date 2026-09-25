'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { BotDefenses, DEFAULT_CONSENT, FormFields, type FormDraft } from '@/components/forms/FormFields';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { DASH, fmtDate, fmtInt } from '@/lib/format';
import { useApi, useMutation } from '@/lib/hooks';
import { useLists } from '@/lib/lookups';
import type { ListResponse, SignupForm } from '@/lib/types';

export default function FormsPage() {
  const { brandId, brand } = useBrand();
  const router = useRouter();
  const q = useApi<ListResponse<SignupForm>>(bp(brandId, '/forms'), { limit: 100 });
  const lists = useLists(brandId);
  const [open, setOpen] = useState(false);
  const blank = (): FormDraft => ({ name: '', listId: '', doubleOptIn: brand?.settings.doubleOptInDefault ?? true, consentText: DEFAULT_CONSENT, successMessage: '' });
  const [draft, setDraft] = useState<FormDraft>(blank);

  const create = useMutation(async () => {
    const f = await api.post<SignupForm>(bp(brandId, '/forms'), {
      name: draft.name.trim(), listId: draft.listId || undefined, doubleOptIn: draft.doubleOptIn,
      consentText: draft.consentText || undefined, successMessage: draft.successMessage || undefined,
    });
    router.push(`/b/${brandId}/forms/${f.id}`);
  });

  const listName = (id: string | null) => (id ? lists.data?.data.find((l) => l.id === id)?.name ?? id : null);
  const forms = q.data?.data;

  return (
    <>
      <PageHeader title="Signup forms" description="Embeddable forms with built-in bot defense. Double opt-in is on by default."
        actions={<Button variant="primary" onClick={() => { setDraft(blank()); create.reset(); setOpen(true); }}>+ New form</Button>} />
      <div className="stack">
        <Card pad={false}>
          {q.error && !q.data ? <div className="card-body"><ErrorBanner error={q.error} onRetry={q.reload} /></div>
            : !forms ? <div className="card-body"><SkeletonRows rows={4} label="Loading forms" /></div>
              : forms.length === 0 ? (
                <EmptyState icon="▭" title="No forms yet" action={<Button variant="primary" onClick={() => setOpen(true)}>Create your first form</Button>}>
                  Create a form, paste one script tag into your theme, and signups arrive as profiles with consent evidence attached.
                </EmptyState>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th scope="col">Name</th><th scope="col">List</th><th scope="col">Double opt-in</th><th scope="col" className="num">Submissions</th><th scope="col">Created</th></tr></thead>
                    <tbody>
                      {forms.map((f) => (
                        <tr key={f.id}>
                          <td><Link href={`/b/${brandId}/forms/${f.id}`}>{f.name}</Link></td>
                          <td>{listName(f.listId) ?? DASH}</td>
                          <td>{f.doubleOptIn ? <Badge tone="ok" icon="✓">On</Badge> : <Badge tone="warn" icon="▲">Off</Badge>}</td>
                          <td className="num">{f.submissions === undefined ? <span className="dash" title="Not reported by the API">—</span> : fmtInt(f.submissions)}</td>
                          <td>{fmtDate(f.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
        </Card>
        <Card title="How forms keep bots out">
          <BotDefenses />
        </Card>
      </div>

      <Dialog open={open} onClose={() => setOpen(false)} title="New signup form">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (draft.name.trim()) void create.run(); }}>
          <FormFields draft={draft} onChange={setDraft} lists={lists.data?.data} listsError={lists.error} />
          <ErrorBanner error={create.error} title="Could not create form" />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={create.pending} disabled={!draft.name.trim()}>Create form</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
