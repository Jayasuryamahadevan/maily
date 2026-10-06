'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, LinkButton } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDate, fmtInt } from '@/lib/format';
import { useApi, useMutation } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import { useToast } from '@/lib/toast';
import type { List, ListResponse } from '@/lib/types';
import { DOI_HELP, SOI_HELP } from '@/components/lists/copy';

export default function ListsPage() {
  const { brandId, role } = useBrand();
  const router = useRouter();
  const { toast } = useToast();
  const q = useApi<ListResponse<List>>(bp(brandId, '/lists'));
  const canWrite = roleAtLeast(role, 'marketer');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [doubleOptIn, setDoubleOptIn] = useState(true);
  const create = useMutation(async () => {
    const l = await api.post<List>(bp(brandId, '/lists'), { name: name.trim(), doubleOptIn });
    toast(`Created “${l.name}”.`);
    router.push(`/b/${brandId}/lists/${l.id}`);
  });
  const start = () => { setName(''); setDoubleOptIn(true); create.reset(); setOpen(true); };
  const lists = q.data?.data;

  return (
    <>
      <PageHeader title="Lists" description="Static groups people join explicitly — through a signup form, a CSV import, the API or by hand. Joining a list never changes anyone’s consent; segments are the dynamic alternative."
        actions={canWrite && <Button variant="primary" onClick={start}>New list</Button>} />
      {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load lists" />
        : !lists ? <div className="card card-pad"><SkeletonRows rows={5} label="Loading lists" /></div>
          : lists.length === 0 ? (
            <div className="card"><EmptyState icon="☰" title="No lists yet" action={canWrite && <Button variant="primary" onClick={start}>Create your first list</Button>}>
              Lists collect people who signed up for something specific — a newsletter, a waitlist, a VIP club. Signup forms add people to a list, and a list can start a flow.
            </EmptyState></div>
          ) : (
            <div className="card table-wrap">
              <table className="table">
                <caption className="sr-only">Lists</caption>
                <thead><tr>
                  <th scope="col">Name</th><th scope="col" className="num">Members</th><th scope="col">Opt-in</th><th scope="col">Created</th><th scope="col"><span className="sr-only">Actions</span></th>
                </tr></thead>
                <tbody>
                  {lists.map((l) => (
                    <tr key={l.id}>
                      <td><Link href={`/b/${brandId}/lists/${l.id}`}><strong>{l.name}</strong></Link></td>
                      <td className="num">{fmtInt(l.memberCount ?? 0)}</td>
                      <td>{l.doubleOptIn ? <Badge tone="ok" icon="✓" title={DOI_HELP}>Double opt-in</Badge> : <Badge tone="outline" title={SOI_HELP}>Single opt-in</Badge>}</td>
                      <td className="nowrap">{fmtDate(l.createdAt)}</td>
                      <td className="right"><LinkButton size="sm" href={`/b/${brandId}/lists/${l.id}`}>Open</LinkButton></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

      <Dialog open={open} onClose={() => setOpen(false)} title="New list">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void create.run(); }}>
          <TextField label="List name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Newsletter" autoFocus />
          <Checkbox label="Require double opt-in for signups" checked={doubleOptIn} onChange={(e) => setDoubleOptIn(e.target.checked)} hint={DOI_HELP} />
          <ErrorBanner error={create.error} title="Couldn’t create the list" />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={create.pending} disabled={!name.trim()}>Create list</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
