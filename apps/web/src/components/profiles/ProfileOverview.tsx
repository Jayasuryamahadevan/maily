'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { ErrorBanner } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { DASH, fmtDateTime, humanize } from '@/lib/format';
import { useMutation } from '@/lib/hooks';
import type { Profile } from '@/lib/types';

const show = (v: unknown) => (v === null || v === undefined || v === '' ? DASH : String(v));

export function ProfileOverview({ brandId, profile, onChange }: { brandId: string; profile: Profile; onChange: (p: Profile) => void }) {
  const router = useRouter();
  const [unsubOpen, setUnsubOpen] = useState(false);
  const [eraseOpen, setEraseOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const path = bp(brandId, `/profiles/${profile.id}`);

  const unsub = useMutation(async () => {
    const r = await api.post<Profile | { ok: boolean }>(`${path}/unsubscribe`);
    if (r && 'id' in r) onChange(r);
    else onChange({ ...profile, emailConsent: 'unsubscribed' });
    setUnsubOpen(false);
  });
  const erase = useMutation(async () => {
    await api.del(path);
    router.push(`/b/${brandId}/profiles`);
  });

  const props = Object.entries(profile.properties ?? {});
  const eraseKey = profile.email ?? profile.id;

  return (
    <div className="stack">
      <div className="grid grid-2">
        <Card title="Fields" id="fields">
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
            <div>
              <h4>Lists</h4>
              {profile.lists?.length ? <ul className="list-disc">{profile.lists.map((l) => <li key={l.id}>{l.name}</li>)}</ul> : <p className="subtle">Not on any list.</p>}
            </div>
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

      <Card title="Actions" id="actions">
        <div className="row">
          <Button onClick={() => setUnsubOpen(true)} disabled={profile.emailConsent === 'unsubscribed'}>Unsubscribe</Button>
          <Button variant="danger" onClick={() => { setConfirmText(''); erase.reset(); setEraseOpen(true); }}>Erase profile (GDPR)…</Button>
        </div>
      </Card>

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
          <p>This deletes the profile, its events and message history. It cannot be undone.</p>
          <p className="small muted">A <strong>hashed</strong> suppression entry is kept so the address is never mailed again by accident (documented legal basis). Requires the <code>data:erase</code> permission.</p>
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
