'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Button, LinkButton } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { ProfileImportDialog } from '@/components/profiles/ProfileImportDialog';
import { DOI_HELP, SOI_HELP } from '@/components/lists/copy';
import { api, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { DASH, fmtDateTime, fmtInt } from '@/lib/format';
import { isNotFound, useApi, useDebounced, useMutation } from '@/lib/hooks';
import { useFlows } from '@/lib/lookups';
import { roleAtLeast } from '@/lib/session';
import { useToast } from '@/lib/toast';
import type { List, ListResponse, Profile, SegmentPreview, SignupForm } from '@/lib/types';

const SAMPLE = 10;

export default function ListDetailPage() {
  const { brandId, role } = useBrand();
  const { listId } = useParams<{ listId: string }>();
  const router = useRouter();
  const { toast } = useToast();
  const canWrite = roleAtLeast(role, 'marketer');
  const q = useApi<List>(bp(brandId, `/lists/${listId}`));
  const l = q.data;
  const back = <Link href={`/b/${brandId}/lists`}>Lists</Link>;

  // Members: the API has no paged members endpoint for lists, so show a live sample through the
  // segment preview (same evaluator as segments) and offer a segment for the full membership.
  const [tick, setTick] = useState(0);
  const [members, setMembers] = useState<SegmentPreview | null>(null);
  const [membersErr, setMembersErr] = useState<string | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    api.post<SegmentPreview>(bp(brandId, '/segments/preview'), { definition: { all: [{ type: 'list', id: listId, in: true }] } }, { signal: ctrl.signal })
      .then((p) => { setMembers(p); setMembersErr(null); })
      .catch((e) => { if ((e as Error).name !== 'AbortError') setMembersErr(errorMessage(e)); });
    return () => ctrl.abort();
  }, [brandId, listId, tick]);
  const refresh = () => { setTick((t) => t + 1); q.reload(); };

  const remove = useMutation(async (p: Profile) => {
    await api.del(bp(brandId, `/lists/${listId}/members/${p.id}`));
    toast(`Removed ${p.email ?? 'profile'} from the list.`);
    refresh();
  });
  const [deleting, setDeleting] = useState(false);

  if (q.error && !l) {
    return <><PageHeader title="List" breadcrumbs={back} /><ErrorBanner title={isNotFound(q.errorObj) ? 'List not found' : 'Couldn’t load the list'} error={q.error} onRetry={q.reload} /></>;
  }
  if (!l) return <><PageHeader title="List" breadcrumbs={back} /><SkeletonRows rows={6} label="Loading list" /></>;

  return (
    <>
      <PageHeader breadcrumbs={back} title={l.name}
        description={<span className="row" style={{ marginTop: 4 }}>
          <span>{fmtInt(l.memberCount ?? 0)} member{l.memberCount === 1 ? '' : 's'}</span>
          {l.doubleOptIn ? <Badge tone="ok" icon="✓" title={DOI_HELP}>Double opt-in</Badge> : <Badge tone="outline" title={SOI_HELP}>Single opt-in</Badge>}
        </span>}
        actions={<>
          <LinkButton href={`/b/${brandId}/segments/new?fromList=${encodeURIComponent(l.id)}&name=${encodeURIComponent(l.name)}`}>Segment from this list</LinkButton>
          {canWrite && <ProfileImportDialog brandId={brandId} list={{ id: l.id, name: l.name, doubleOptIn: l.doubleOptIn }} label="Import CSV into list" onCompleted={refresh} />}
        </>} />

      <div className="stack-lg">
        <Card title="Members" id="members" actions={<span className="subtle">{members ? `${fmtInt(members.count)} total` : ''}</span>}>
          <div className="stack">
            {canWrite && <AddMembers brandId={brandId} listId={l.id} onAdded={refresh} />}
            {membersErr && !members ? <ErrorBanner error={membersErr} onRetry={() => setTick((t) => t + 1)} title="Couldn’t load members" />
              : !members ? <SkeletonRows rows={4} label="Loading members" />
                : members.count === 0 ? <EmptyState icon="☺" title="Nobody is on this list yet">People join through a signup form that targets this list, a CSV import, the API, or by adding them here or from their profile.</EmptyState>
                  : (
                    <>
                      <div className="table-wrap">
                        <table className="table">
                          <caption className="sr-only">Most recently updated members</caption>
                          <thead><tr><th scope="col">Email</th><th scope="col">Email consent</th><th scope="col">Updated</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                          <tbody>
                            {members.sample.map((p) => (
                              <tr key={p.id}>
                                <td><Link className="break" href={`/b/${brandId}/profiles/${p.id}`}>{p.email ?? p.externalId ?? p.id}</Link></td>
                                <td><StatusBadge status={p.emailConsent} /></td>
                                <td className="nowrap">{fmtDateTime(p.updatedAt)}</td>
                                <td className="right">{canWrite && <Button size="sm" variant="ghost" loading={remove.pending} onClick={() => void remove.run(p)} aria-label={`Remove ${p.email ?? 'profile'} from the list`}>Remove</Button>}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {members.count > members.sample.length && (
                        <p className="small subtle">Showing the {Math.min(SAMPLE, members.sample.length)} most recently updated of {fmtInt(members.count)} members. To browse, export or target everyone, <Link href={`/b/${brandId}/segments/new?fromList=${encodeURIComponent(l.id)}&name=${encodeURIComponent(l.name)}`}>create a segment from this list</Link>.</p>
                      )}
                    </>
                  )}
            <ErrorBanner error={remove.error} title="Couldn’t remove the member" />
            <p className="small subtle">Being on a list doesn’t make someone marketable: every send still checks consent, topic preferences and suppression first.</p>
          </div>
        </Card>

        <UsedBy brandId={brandId} listId={l.id} />

        {canWrite && <ListSettings brandId={brandId} list={l} onSaved={(n) => { q.setData(n); toast('List saved.'); }} onDelete={() => setDeleting(true)} />}
      </div>

      <ConfirmDialog open={deleting} onClose={() => setDeleting(false)} title={`Delete “${l.name}”?`} tone="danger" confirmLabel="Delete list" typeToConfirm={l.name}
        onConfirm={async () => { await api.del(bp(brandId, `/lists/${l.id}`)); toast(`Deleted “${l.name}”. Its profiles were kept.`); router.push(`/b/${brandId}/lists`); }}>
        <p>The list and its memberships are removed. Profiles, their consent and their history are kept.</p>
        <p className="small muted">Signup forms that target this list stop adding people to it, and flows triggered by joining it stop receiving new entrants. A list used by a scheduled or sending campaign can’t be deleted.</p>
      </ConfirmDialog>
    </>
  );
}

function AddMembers({ brandId, listId, onAdded }: { brandId: string; listId: string; onAdded: () => void }) {
  const { toast } = useToast();
  const [term, setTerm] = useState('');
  const dq = useDebounced(term.trim(), 300);
  const results = useApi<ListResponse<Profile>>(dq.length >= 2 ? bp(brandId, '/profiles') : null, { q: dq, limit: 8 });
  const add = useMutation(async (p: Profile) => {
    const r = await api.post<{ added: number }>(bp(brandId, `/lists/${listId}/members`), { profileIds: [p.id] });
    toast(r?.added ? `Added ${p.email ?? 'profile'}.` : `${p.email ?? 'That profile'} is already on the list.`, r?.added ? 'ok' : 'info');
    setTerm('');
    onAdded();
  });
  return (
    <div className="stack-sm">
      <form role="search" onSubmit={(e) => e.preventDefault()} style={{ maxWidth: 420 }}>
        <TextField label="Add a profile" type="search" placeholder="Search by email, name or external ID…" value={term} onChange={(e) => setTerm(e.target.value)} autoComplete="off" />
      </form>
      {dq.length >= 2 && (
        results.error ? <ErrorBanner error={results.error} onRetry={results.reload} />
          : !results.data ? <SkeletonRows rows={2} label="Searching" />
            : results.data.data.length === 0 ? <p className="subtle">No profiles match “{dq}”.</p>
              : (
                <ul className="list-plain stack-sm" aria-label="Matching profiles">
                  {results.data.data.map((p) => (
                    <li key={p.id} className="row-between">
                      <span className="break">{p.email ?? p.externalId ?? p.id} <StatusBadge status={p.emailConsent} /></span>
                      <Button size="sm" onClick={() => void add.run(p)} loading={add.pending}>Add</Button>
                    </li>
                  ))}
                </ul>
              )
      )}
      <LiveRegion>{results.data && dq.length >= 2 ? `${results.data.data.length} matching profiles` : ''}</LiveRegion>
      <ErrorBanner error={add.error} title="Couldn’t add the profile" />
    </div>
  );
}

function UsedBy({ brandId, listId }: { brandId: string; listId: string }) {
  const forms = useApi<ListResponse<SignupForm>>(bp(brandId, '/forms'), { limit: 200 });
  const flows = useFlows(brandId);
  const f = (forms.data?.data ?? []).filter((x) => x.listId === listId);
  const fl = (flows.data?.data ?? []).filter((x) => x.definition?.trigger?.type === 'list_joined' && 'listId' in x.definition.trigger && x.definition.trigger.listId === listId);
  const loading = !forms.data && !forms.error;
  return (
    <Card title="Where this list is used">
      {loading ? <SkeletonRows rows={2} label="Loading usage" /> : (
        <div className="grid grid-2">
          <div>
            <h3 style={{ fontSize: 14 }}>Signup forms</h3>
            {forms.error ? <p className="subtle">{DASH} couldn’t load forms</p> : f.length === 0 ? <p className="subtle">No signup form adds people to this list.</p>
              : <ul className="list-disc">{f.map((x) => <li key={x.id}><Link href={`/b/${brandId}/forms/${x.id}`}>{x.name}</Link></li>)}</ul>}
          </div>
          <div>
            <h3 style={{ fontSize: 14 }}>Flows started by joining</h3>
            {flows.error ? <p className="subtle">{DASH} couldn’t load flows</p> : fl.length === 0 ? <p className="subtle">No flow is triggered when someone joins this list.</p>
              : <ul className="list-disc">{fl.map((x) => <li key={x.id}><Link href={`/b/${brandId}/flows/${x.id}`}>{x.name}</Link> <StatusBadge status={x.status} /></li>)}</ul>}
          </div>
        </div>
      )}
    </Card>
  );
}

function ListSettings({ brandId, list, onSaved, onDelete }: { brandId: string; list: List; onSaved: (l: List) => void; onDelete: () => void }) {
  const [name, setName] = useState(list.name);
  const [doi, setDoi] = useState(list.doubleOptIn);
  const dirty = name.trim() !== list.name || doi !== list.doubleOptIn;
  const save = useMutation(async () => {
    const n = await api.patch<List>(bp(brandId, `/lists/${list.id}`), { name: name.trim(), doubleOptIn: doi });
    onSaved({ ...list, ...n, memberCount: list.memberCount });
  });
  return (
    <Card title="List settings">
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (dirty && name.trim()) void save.run(); }}>
        <TextField label="Name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        <Checkbox label="Require double opt-in for signups" checked={doi} onChange={(e) => setDoi(e.target.checked)}
          hint={<>{DOI_HELP} Changing this affects future signups only; existing members keep their consent.</>} />
        <ErrorBanner error={save.error} title="Couldn’t save the list" />
        <div className="row-between">
          <Button type="submit" variant="primary" loading={save.pending} disabled={!dirty || !name.trim()}>Save changes</Button>
          <Button variant="danger" onClick={onDelete}>Delete list…</Button>
        </div>
      </form>
    </Card>
  );
}
