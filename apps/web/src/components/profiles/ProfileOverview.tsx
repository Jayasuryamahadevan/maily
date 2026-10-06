'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { ErrorBanner } from '@/components/ui/Feedback';
import { SelectField, TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { DASH, fmtDateTime, humanize } from '@/lib/format';
import { useMutation } from '@/lib/hooks';
import { useLists } from '@/lib/lookups';
import { roleAtLeast } from '@/lib/session';
import { useToast } from '@/lib/toast';
import type { List, Profile } from '@/lib/types';

const show = (v: unknown) => (v === null || v === undefined || v === '' ? DASH : String(v));

export function ProfileOverview({ brandId, profile, onChange }: { brandId: string; profile: Profile; onChange: (p: Profile) => void }) {
  const router = useRouter();
  const { role } = useBrand();
  const { toast } = useToast();
  // Controls are hidden by role only for clarity; the API enforces every permission.
  const canWrite = roleAtLeast(role, 'marketer');
  const canErase = roleAtLeast(role, 'admin');
  const [unsubOpen, setUnsubOpen] = useState(false);
  const [eraseOpen, setEraseOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const path = bp(brandId, `/profiles/${profile.id}`);
  const reload = async () => onChange(await api.get<Profile>(path));

  const unsub = useMutation(async () => {
    const r = await api.post<Profile | { ok: boolean }>(`${path}/unsubscribe`);
    if (r && 'id' in r) onChange(r);
    else onChange({ ...profile, emailConsent: 'unsubscribed' });
    setUnsubOpen(false);
  });
  const erase = useMutation(async () => {
    await api.del(path);
    toast('Erasure requested. Relay deletes the profile in the background, usually within a few minutes.', 'info');
    router.push(`/b/${brandId}/profiles`);
  });

  const props = Object.entries(profile.properties ?? {});
  const eraseKey = profile.email ?? profile.id;

  return (
    <div className="stack">
      <div className="grid grid-2">
        <Card title="Fields" id="fields" actions={canWrite && <Button size="sm" onClick={() => setEditOpen(true)}>Edit</Button>}>
          <dl className="kv">
            <dt>Email</dt><dd className="break">{show(profile.email)}</dd>
            <dt>First name</dt><dd>{show(profile.firstName)}</dd>
            <dt>Last name</dt><dd>{show(profile.lastName)}</dd>
            <dt>Phone</dt><dd>{show(profile.phone)}</dd>
            <dt>External ID</dt><dd className="break">{show(profile.externalId)}</dd>
            <dt>Timezone</dt><dd>{show(profile.timezone)}</dd>
            <dt>Country</dt><dd>{show(profile.country)}</dd>
            <dt>Created</dt><dd>{fmtDateTime(profile.createdAt)}</dd>
            <dt>Updated</dt><dd>{fmtDateTime(profile.updatedAt)}</dd>
            <dt>Relay ID</dt><dd><code className="break">{profile.id}</code></dd>
          </dl>
        </Card>

        <Card title="Consent evidence" id="consent">
          <dl className="kv">
            <dt>Email consent</dt><dd><StatusBadge status={profile.emailConsent} /></dd>
            <dt>Source</dt><dd>{show(profile.consentSource)}</dd>
            <dt>Consented at</dt><dd>{fmtDateTime(profile.consentAt)}</dd>
            <dt>Double opt-in</dt>
            <dd>{profile.consentConfirmedAt
              ? <Badge tone="ok" icon="✓">Confirmed {fmtDateTime(profile.consentConfirmedAt)}</Badge>
              : <Badge tone="outline" icon="○">Not confirmed</Badge>}</dd>
          </dl>
          <p className="subtle mt-2">Marketing email is only sent to “subscribed” profiles. This evidence is what you would show a regulator or mailbox provider.</p>
        </Card>
      </div>

      <div className="grid grid-2">
        <Card title="Suppression" id="suppression">
          {profile.suppression ? (
            <div className="stack-sm">
              <div className="row"><Badge tone="danger" icon="⊘">Suppressed: {humanize(profile.suppression.reason)}</Badge><span className="subtle">since {fmtDateTime(profile.suppression.createdAt)}</span></div>
              <p className="small muted">Suppression is checked before every send, marketing or flow. No email will go to this address. <Link href={`/b/${brandId}/deliverability#suppressions`}>Manage suppressions</Link>.</p>
            </div>
          ) : (
            <p className="muted"><span aria-hidden="true" className="tone-ok">✓ </span>Not suppressed. Suppression (unsubscribe, hard bounce, complaint, manual) is checked before every send.</p>
          )}
        </Card>
        <Card title="Lists & segments" id="memberships">
          <div className="stack-sm">
            <ListMemberships brandId={brandId} profile={profile} canWrite={canWrite} onChanged={reload} />
            <div>
              <h4>Segments</h4>
              {profile.segments?.length
                ? <ul className="list-disc">{profile.segments.map((s) => <li key={s.id}><Link href={`/b/${brandId}/segments/${s.id}`}>{s.name}</Link></li>)}</ul>
                : <p className="subtle">Not in any segment.</p>}
            </div>
          </div>
        </Card>
      </div>

      <Card title="Custom properties" id="props">
        {props.length === 0 ? <p className="subtle">No custom properties.</p> : (
          <dl className="kv">
            {props.map(([k, v]) => (
              <div key={k} style={{ display: 'contents' }}>
                <dt className="mono">{k}</dt>
                <dd>{v !== null && typeof v === 'object' ? <pre className="code-block">{JSON.stringify(v, null, 2)}</pre> : show(v)}</dd>
              </div>
            ))}
          </dl>
        )}
      </Card>

      {(canWrite || canErase) && (
        <Card title="Actions" id="actions">
          <div className="row">
            {canWrite && <Button onClick={() => setUnsubOpen(true)} disabled={profile.emailConsent === 'unsubscribed'}>Unsubscribe</Button>}
            {canErase && <Button variant="danger" onClick={() => { setConfirmText(''); erase.reset(); setEraseOpen(true); }}>Erase profile (GDPR)…</Button>}
          </div>
          {!canErase && <p className="small subtle mt-2">Erasing a profile requires an admin or owner (the <code>data:erase</code> permission).</p>}
        </Card>
      )}

      <EditProfileDialog open={editOpen} onClose={() => setEditOpen(false)} path={path} profile={profile}
        onSaved={(p) => { onChange(p); setEditOpen(false); toast('Profile updated.'); }} />

      <Dialog open={unsubOpen} onClose={() => setUnsubOpen(false)} title="Unsubscribe this profile?">
        <div className="stack">
          <p>{profile.email ?? 'This profile'} will stop receiving marketing email immediately and be added to suppressions. Re-subscribing requires fresh consent from the person.</p>
          <ErrorBanner error={unsub.error} />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={() => setUnsubOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={unsub.pending} onClick={() => void unsub.run()}>Unsubscribe</Button>
          </div>
        </div>
      </Dialog>

      <Dialog open={eraseOpen} onClose={() => setEraseOpen(false)} title="Erase this profile permanently?">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (confirmText.trim() === eraseKey) void erase.run(); }}>
          <p>This permanently deletes the profile together with its events, messages, list memberships and form submissions. Shopify order records stay with the store but are unlinked from the person. It cannot be undone.</p>
          <p className="small muted">Erasure runs in the background as a tracked privacy request and is recorded in the audit log. The email address is kept only on this brand’s suppression list (reason: erasure) so the person is never mailed or re-imported by accident — the documented legal basis for honouring their request.</p>
          <TextField label={<>Type <code>{eraseKey}</code> to confirm</>} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoComplete="off" />
          <ErrorBanner error={erase.error} title="Erase failed" />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={() => setEraseOpen(false)}>Cancel</Button>
            <Button type="submit" variant="danger" loading={erase.pending} disabled={confirmText.trim() !== eraseKey}>Erase permanently</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function ListMemberships({ brandId, profile, canWrite, onChanged }: { brandId: string; profile: Profile; canWrite: boolean; onChanged: () => Promise<void> }) {
  const lists = useLists(brandId);
  const [pick, setPick] = useState('');
  const member = new Set((profile.lists ?? []).map((l) => l.id));
  const all: List[] = lists.data?.data ?? [];
  const candidates = all.filter((l) => !member.has(l.id));
  const add = useMutation(async (listId: string) => {
    await api.post(bp(brandId, `/lists/${listId}/members`), { profileIds: [profile.id] });
    setPick('');
    await onChanged();
  });
  const remove = useMutation(async (listId: string) => {
    await api.del(bp(brandId, `/lists/${listId}/members/${profile.id}`));
    await onChanged();
  });
  return (
    <div className="stack-sm">
      <h4>Lists</h4>
      {profile.lists?.length ? (
        <ul className="list-plain stack-sm">
          {profile.lists.map((l) => (
            <li key={l.id} className="row-between">
              <Link href={`/b/${brandId}/lists/${l.id}`}>{l.name}</Link>
              {canWrite && <Button size="sm" variant="ghost" loading={remove.pending} onClick={() => void remove.run(l.id)} aria-label={`Remove from ${l.name}`}>Remove</Button>}
            </li>
          ))}
        </ul>
      ) : <p className="subtle">Not on any list.</p>}
      {canWrite && candidates.length > 0 && (
        <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={(e) => { e.preventDefault(); if (pick) void add.run(pick); }}>
          <SelectField label="Add to list" inputSize="sm" value={pick} onChange={(e) => setPick(e.target.value)} className="grow">
            <option value="">Choose a list…</option>
            {candidates.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </SelectField>
          <Button type="submit" size="sm" disabled={!pick} loading={add.pending}>Add</Button>
        </form>
      )}
      <p className="small subtle">Adding someone to a list never changes their consent; list-joined flows may start for them.</p>
      <ErrorBanner error={add.error ?? remove.error} title="Couldn’t update list membership" />
    </div>
  );
}

const COUNTRY = /^[A-Za-z]{2}$/;

function EditProfileDialog({ open, onClose, path, profile, onSaved }: { open: boolean; onClose: () => void; path: string; profile: Profile; onSaved: (p: Profile) => void }) {
  // Dialog mounts its children only while open, so the form starts from the current profile each time.
  return (
    <Dialog open={open} onClose={onClose} title="Edit profile details">
      <EditProfileForm onClose={onClose} path={path} profile={profile} onSaved={onSaved} />
    </Dialog>
  );
}

function EditProfileForm({ onClose, path, profile, onSaved }: { onClose: () => void; path: string; profile: Profile; onSaved: (p: Profile) => void }) {
  const [f, setF] = useState({
    firstName: profile.firstName ?? '', lastName: profile.lastName ?? '', phone: profile.phone ?? '',
    timezone: profile.timezone ?? '', country: profile.country ?? '',
  });
  // The API merges updates (a missing or null field keeps its current value), so only changed,
  // non-empty values are sent and the form says plainly that clearing is not supported.
  const changes = Object.fromEntries(Object.entries(f)
    .map(([k, v]) => [k, k === 'country' ? v.trim().toUpperCase() : v.trim()] as const)
    .filter(([k, v]) => v !== '' && v !== ((profile as unknown as Record<string, string | null>)[k] ?? '')));
  const save = useMutation(async () => onSaved(await api.patch<Profile>(path, changes)));
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const countryErr = f.country.trim() && !COUNTRY.test(f.country.trim()) ? 'Use a two-letter country code, e.g. US' : null;
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); if (!countryErr && Object.keys(changes).length) void save.run(); }}>
      <div className="form-grid">
        <TextField label="First name" value={f.firstName} onChange={set('firstName')} maxLength={120} autoComplete="off" />
        <TextField label="Last name" value={f.lastName} onChange={set('lastName')} maxLength={120} autoComplete="off" />
        <TextField label="Phone" value={f.phone} onChange={set('phone')} maxLength={32} autoComplete="off" />
        <TextField label="Timezone" value={f.timezone} onChange={set('timezone')} maxLength={64} placeholder="e.g. America/New_York" hint="Used for quiet hours; blank uses the brand timezone." />
        <TextField label="Country" value={f.country} onChange={set('country')} maxLength={2} placeholder="US" error={countryErr} />
      </div>
      <p className="small subtle">Blank fields are left unchanged — a saved value can be replaced but not cleared here. Email and consent aren’t edited here: identity comes from the source system, and consent needs evidence from the person.</p>
      <ErrorBanner error={save.error} title="Couldn’t save" />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={save.pending} disabled={!!countryErr || Object.keys(changes).length === 0}>Save</Button>
      </div>
    </form>
  );
}
