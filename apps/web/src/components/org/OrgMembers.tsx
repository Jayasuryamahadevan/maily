'use client';
import { useState, type FormEvent } from 'react';
import { listData } from '@/components/settings/util';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Dialog } from '@/components/ui/Dialog';
import { Alert, EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, SelectField, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import { useToast } from '@/lib/toast';
import { ROLES, type ListResponse, type Member, type Role, type WhoamiOrg } from '@/lib/types';

export const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including billing, erasure and adding other owners.',
  admin: 'Manage settings, members, API keys and deliverability overrides.',
  marketer: 'Build, approve and send campaigns and flows; manage audiences.',
  analyst: 'Read everything and export data; cannot change or send.',
  viewer: 'Read-only access to content and reports.',
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Explains a refusal from the API: permission problems get a plain-language prefix. */
function why(e: unknown): string {
  if (e instanceof ApiError && e.status === 403) return `Your role can’t make this change: ${e.message}`;
  return errorMessage(e);
}

/** Brand access editor: all brands (incl. future) or a subset. */
function BrandAccess({ org, all, setAll, picked, setPicked, name, allowed }: {
  org: WhoamiOrg; all: boolean; setAll: (b: boolean) => void; picked: string[]; setPicked: (p: string[]) => void; name: string;
  /** Brands the current user may grant; null = any (and "all brands"). */
  allowed: string[] | null;
}) {
  const grantable = org.brands.filter((b) => allowed === null || allowed.includes(b.id));
  return (
    <fieldset>
      <legend className="field-label">Brand access</legend>
      <div className="stack-sm">
        <label className="check"><input type="radio" name={name} checked={all} disabled={allowed !== null} onChange={() => setAll(true)} /><span>All brands in {org.name}, including future ones{allowed !== null && <span className="subtle"> — only unrestricted admins and owners can grant this</span>}</span></label>
        <label className="check"><input type="radio" name={name} checked={!all} onChange={() => setAll(false)} /><span>Only selected brands</span></label>
        {!all && (
          <div className="stack-sm" style={{ paddingLeft: 24 }}>
            {grantable.length === 0 && <p className="subtle">{org.brands.length === 0 ? 'This organization has no brands yet.' : 'You have no brands you can grant.'}</p>}
            {grantable.map((b) => <Checkbox key={b.id} label={b.name} checked={picked.includes(b.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, b.id] : picked.filter((x) => x !== b.id))} />)}
            {picked.length === 0 && <span className="field-error" role="alert">Select at least one brand.</span>}
          </div>
        )}
      </div>
    </fieldset>
  );
}

/**
 * Organization members: list, invite, change role / brand restriction, remove. The UI only hides
 * controls by role; the API decides (e.g. only owners add owners, the last owner stays).
 */
export function OrgMembers({ org }: { org: WhoamiOrg }) {
  const { whoami } = useSession();
  const { toast } = useToast();
  const path = `/orgs/${encodeURIComponent(org.id)}/members`;
  const q = useApi<ListResponse<Member> | Member[]>(path);
  const members = listData<Member>(q.data);
  const canManage = org.role === 'owner' || org.role === 'admin';
  const selfId = whoami?.user?.id;
  const self = members.find((m) => m.userId === selfId);
  /** The current user's own brand restriction (null = all brands). UI hint only; the API enforces. */
  const myBrands: string[] | null = self?.brandIds ?? null;
  const withinMine = (m: Member) => myBrands === null || (Array.isArray(m.brandIds) && m.brandIds.every((b) => myBrands.includes(b)));
  const canTouch = (m: Member) => m.userId !== selfId && (m.role !== 'owner' || org.role === 'owner') && withinMine(m);
  const brandName = (id: string) => org.brands.find((b) => b.id === id)?.name ?? 'Unknown brand';
  const roleOptions = ROLES.filter((r) => r !== 'owner' || org.role === 'owner');

  // invite form
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('marketer');
  const [allState, setAll] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [touched, setTouched] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const all = allState && myBrands === null;
  const emailError = !email.trim() ? 'Enter an email address.' : !EMAIL_RE.test(email.trim()) ? 'That doesn’t look like an email address.' : null;

  // edit / remove
  const [editing, setEditing] = useState<Member | null>(null);
  const [editRole, setEditRole] = useState<Role>('viewer');
  const [editAll, setEditAll] = useState(true);
  const [editPicked, setEditPicked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);

  const invite = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (emailError || (role !== 'owner' && !all && picked.length === 0)) return;
    setInviting(true);
    setInviteError(null);
    try {
      const existing = members.find((m) => m.email.toLowerCase() === email.trim().toLowerCase());
      await api.post(path, { email: email.trim(), role, ...(role === 'owner' ? {} : { brandIds: all ? null : picked }) });
      toast(existing ? `Updated ${email.trim()}’s access.` : `Invited ${email.trim()} as ${role}. They can sign in with a magic link.`);
      setEmail(''); setPicked([]); setAll(true); setTouched(false);
      q.reload();
    } catch (err) {
      setInviteError(why(err));
    } finally {
      setInviting(false);
    }
  };

  const openEdit = (m: Member) => {
    setEditing(m);
    setEditRole(m.role);
    setEditAll(m.brandIds === null || m.brandIds === undefined);
    setEditPicked(m.brandIds ?? []);
    setEditError(null);
  };
  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing || (editRole !== 'owner' && !(editAll && myBrands === null) && editPicked.length === 0)) return;
    setSaving(true);
    setEditError(null);
    try {
      await api.post(path, { email: editing.email, role: editRole, ...(editRole === 'owner' ? {} : { brandIds: editAll && myBrands === null ? null : editPicked }) });
      toast(`Saved ${editing.email}.`);
      setEditing(null);
      q.reload();
    } catch (err) {
      setEditError(why(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stack-lg">
      <Card title={`Members${q.data ? ` (${members.length})` : ''}`} id="members" pad={false}>
        {q.error && !q.data ? <div className="card-body"><ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load members" /></div>
          : !q.data ? <div className="card-body"><SkeletonRows rows={4} label="Loading members" /></div>
            : members.length === 0 ? <EmptyState icon="☺" title="No members yet">Invite teammates below.</EmptyState>
              : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th scope="col">Member</th><th scope="col">Role</th><th scope="col">Brand access</th>{canManage && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
                    <tbody>
                      {members.map((m) => (
                        <tr key={m.userId}>
                          <th scope="row" style={{ fontWeight: 400 }}>
                            <div className="row" style={{ gap: 6 }}><strong>{m.name || m.email}</strong>{m.userId === selfId && <Badge tone="outline">You</Badge>}</div>
                            {m.name && <div className="subtle">{m.email}</div>}
                          </th>
                          <td><Badge tone={m.role === 'owner' || m.role === 'admin' ? 'accent' : 'neutral'} title={ROLE_HELP[m.role]}>{m.role}</Badge></td>
                          <td>{m.brandIds === null || m.brandIds === undefined ? 'All brands' : m.brandIds.length === 0 ? <span className="subtle">No brands</span> : m.brandIds.map(brandName).join(', ')}</td>
                          {canManage && (
                            <td className="right nowrap">
                              {canTouch(m) && <>
                                <Button size="sm" variant="ghost" onClick={() => openEdit(m)} aria-label={`Edit access for ${m.email}`}>Edit</Button>
                                <Button size="sm" variant="danger" onClick={() => setRemoving(m)} aria-label={`Remove ${m.email}`}>Remove</Button>
                              </>}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
      </Card>

      {canManage && myBrands !== null && (
        <Alert tone="info">Your access is limited to {myBrands.length === 1 ? 'one brand' : `${myBrands.length} brands`}, so you can only grant those brands and manage members whose access stays within them.</Alert>
      )}
      {canManage ? (
        <Card title="Invite a member" id="invite">
          <form className="stack" onSubmit={invite} noValidate>
            <div className="grid grid-2">
              <TextField label="Email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} error={touched ? emailError : null} />
              <SelectField label="Role" value={role} onChange={(e) => setRole(e.target.value as Role)} hint={ROLE_HELP[role]}>
                {roleOptions.map((r) => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}
              </SelectField>
            </div>
            {role === 'owner' ? <p className="subtle">Owners always have access to every brand.</p>
              : <BrandAccess org={org} all={all} setAll={setAll} picked={picked} setPicked={setPicked} name="invite-scope" allowed={myBrands} />}
            <ErrorBanner error={inviteError} title="Couldn’t invite this member" />
            <div><Button type="submit" variant="primary" loading={inviting}>Send invitation</Button></div>
          </form>
        </Card>
      ) : (
        <Alert tone="info">Only admins and owners can invite, change or remove members.</Alert>
      )}

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing ? `Edit ${editing.email}` : 'Edit member'}>
        {editing && (
          <form className="stack" onSubmit={saveEdit}>
            <SelectField label="Role" value={editRole} onChange={(e) => setEditRole(e.target.value as Role)} hint={ROLE_HELP[editRole]}>
              {roleOptions.map((r) => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}
            </SelectField>
            {editRole === 'owner' ? <p className="subtle">Owners always have access to every brand.</p>
              : <BrandAccess org={org} all={editAll && myBrands === null} setAll={setEditAll} picked={editPicked} setPicked={setEditPicked} name="edit-scope" allowed={myBrands} />}
            <ErrorBanner error={editError} title="Couldn’t save" />
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <Button onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" variant="primary" loading={saving} disabled={editRole !== 'owner' && !(editAll && myBrands === null) && editPicked.length === 0}>Save</Button>
            </div>
          </form>
        )}
      </Dialog>

      <ConfirmDialog open={removing !== null} onClose={() => setRemoving(null)} tone="danger" confirmLabel="Remove member"
        title={removing ? `Remove ${removing.email}?` : 'Remove member?'}
        onConfirm={async () => {
          if (!removing) return;
          try {
            await api.del(`${path}/${encodeURIComponent(removing.userId)}`);
          } catch (err) {
            throw new Error(why(err), { cause: err });
          }
          toast(`Removed ${removing.email} from ${org.name}.`);
          q.reload();
        }}>
        <p>They immediately lose access to every brand in {org.name}. Their past actions stay in the audit log.</p>
      </ConfirmDialog>
    </div>
  );
}
