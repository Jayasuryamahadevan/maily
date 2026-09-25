'use client';
import { useState, type FormEvent } from 'react';
import { listData } from '@/components/settings/util';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Alert, EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, SelectField, TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { api } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi, useMutation } from '@/lib/hooks';
import { roleAtLeast, useSession } from '@/lib/session';
import { ROLES, type ListResponse, type Member, type Role } from '@/lib/types';

const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including billing, erasure and deleting the org.',
  admin: 'Manage settings, members, API keys, deliverability overrides.',
  marketer: 'Build and send campaigns and flows, manage audiences.',
  analyst: 'Read everything and export data; cannot change or send.',
  viewer: 'Read-only access to content and reports.',
};

export default function MembersPage() {
  const { org, role } = useBrand();
  const { whoami } = useSession();
  const orgId = org?.id ?? null;
  const q = useApi<ListResponse<Member> | Member[]>(orgId ? `/orgs/${encodeURIComponent(orgId)}/members` : null);
  const members = listData<Member>(q.data);
  const canManage = roleAtLeast(role, 'admin');
  const brands = org?.brands ?? [];
  const brandName = (id: string) => brands.find((b) => b.id === id)?.name ?? id;
  const selfId = whoami?.user?.id;

  const [email, setEmail] = useState('');
  const [newRole, setNewRole] = useState<Role>('marketer');
  const [scope, setScope] = useState<'all' | 'some'>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const invite = useMutation(async () => {
    await api.post(`/orgs/${encodeURIComponent(orgId!)}/members`, { email: email.trim(), role: newRole, brandIds: scope === 'all' ? null : picked });
    setMsg(`Invitation sent to ${email.trim()}.`);
    setEmail(''); setPicked([]); setScope('all');
    q.reload();
  });
  const remove = useMutation(async (m: Member) => {
    await api.del(`/orgs/${encodeURIComponent(orgId!)}/members/${encodeURIComponent(m.userId)}`);
    setMsg(`Removed ${m.email}.`);
    q.reload();
  });

  if (!org) return <Alert tone="warn">Organization details are unavailable for this brand, so members can’t be shown.</Alert>;
  const onSubmit = (e: FormEvent) => { e.preventDefault(); if (email.trim() && (scope === 'all' || picked.length)) void invite.run(); };

  return (
    <div className="stack-lg">
      <p className="muted">Members belong to the organization <strong>{org.name}</strong>{org.kind === 'agency' ? ' (agency)' : ''}. Access can be limited to specific brands — useful for agencies whose client contracts forbid mixing data.</p>
      <Card title={`Members${q.data ? ` (${members.length})` : ''}`} id="members" pad={false}>
        {q.error && !q.data ? <div className="card-body"><ErrorBanner error={q.error} onRetry={q.reload} /></div>
          : !q.data ? <div className="card-body"><SkeletonRows rows={4} label="Loading members" /></div>
          : members.length === 0 ? <EmptyState icon="☺" title="No members yet">Invite teammates below.</EmptyState>
          : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Member</th><th scope="col">Role</th><th scope="col">Brand access</th><th scope="col">Status</th>{canManage && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.userId}>
                      <td><div><strong>{m.name || m.email}</strong>{m.userId === selfId && <Badge tone="outline">You</Badge>}</div>{m.name && <div className="subtle">{m.email}</div>}</td>
                      <td><Badge tone={m.role === 'owner' || m.role === 'admin' ? 'accent' : 'neutral'} title={ROLE_HELP[m.role]}>{m.role}</Badge></td>
                      <td>{m.brandIds === null || m.brandIds === undefined ? 'All brands' : m.brandIds.length === 0 ? <span className="subtle">No brands</span> : m.brandIds.map(brandName).join(', ')}</td>
                      <td>{m.status ? <StatusBadge status={m.status} /> : <span className="subtle">—</span>}</td>
                      {canManage && (
                        <td className="right">
                          {m.userId !== selfId && (
                            <Button size="sm" variant="danger" loading={remove.pending} onClick={() => { if (window.confirm(`Remove ${m.email} from ${org.name}? They lose access to all its brands.`)) void remove.run(m); }}>Remove</Button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Card>
      <ErrorBanner error={remove.error} title="Could not remove member" />
      <LiveRegion>{msg}</LiveRegion>

      {canManage ? (
        <Card title="Invite a member" id="invite">
          <form className="stack" onSubmit={onSubmit}>
            <div className="form-grid">
              <TextField label="Email" type="email" required autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
              <SelectField label="Role" value={newRole} onChange={(e) => setNewRole(e.target.value as Role)} hint={ROLE_HELP[newRole]}>
                {ROLES.map((r) => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}
              </SelectField>
            </div>
            <fieldset>
              <legend>Brand access</legend>
              <div className="stack-sm">
                <label className="check"><input type="radio" name="scope" checked={scope === 'all'} onChange={() => setScope('all')} /><span>All brands in {org.name} (including future ones)</span></label>
                <label className="check"><input type="radio" name="scope" checked={scope === 'some'} onChange={() => setScope('some')} /><span>Only selected brands</span></label>
                {scope === 'some' && (
                  <div className="stack-sm" style={{ paddingLeft: 24 }}>
                    {brands.length === 0 && <p className="subtle">This org has no brands yet.</p>}
                    {brands.map((b) => <Checkbox key={b.id} label={b.name} checked={picked.includes(b.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, b.id] : picked.filter((x) => x !== b.id))} />)}
                    {picked.length === 0 && <span className="field-error">Select at least one brand.</span>}
                  </div>
                )}
              </div>
            </fieldset>
            <ErrorBanner error={invite.error} title="Could not invite member" />
            <div><Button type="submit" variant="primary" loading={invite.pending} disabled={!email.trim() || (scope === 'some' && picked.length === 0)}>Send invitation</Button></div>
          </form>
        </Card>
      ) : (
        <Alert tone="info">Only admins and owners can invite or remove members.</Alert>
      )}
    </div>
  );
}
