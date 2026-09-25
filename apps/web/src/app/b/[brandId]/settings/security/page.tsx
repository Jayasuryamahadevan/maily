'use client';
import { startRegistration } from '@simplewebauthn/browser';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { CopyButton } from '@/components/ui/CopyButton';
import { Alert, ErrorBanner, LiveRegion } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useMutation } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import type { TotpSetup } from '@/lib/types';

type CreationJSON = Parameters<typeof startRegistration>[0]['optionsJSON'];

function unwrapOptions(r: unknown): CreationJSON {
  const o = r as Record<string, unknown>;
  const inner = (o?.options ?? o?.publicKey ?? o) as Record<string, unknown>;
  if (inner && typeof inner === 'object' && 'publicKey' in inner && !('challenge' in inner)) return inner.publicKey as CreationJSON;
  return inner as unknown as CreationJSON;
}

export default function SecurityPage() {
  const { whoami, refresh } = useSession();
  const { role } = useBrand();
  const user = whoami?.user;
  const [pkName, setPkName] = useState('');
  const [pkMsg, setPkMsg] = useState<string | null>(null);
  const [totp, setTotp] = useState<TotpSetup | null>(null);
  const [code, setCode] = useState('');
  const [totpMsg, setTotpMsg] = useState<string | null>(null);

  const register = useMutation(async () => {
    setPkMsg(null);
    const opts = await api.post<unknown>('/auth/passkeys/register/options');
    let response;
    try {
      response = await startRegistration({ optionsJSON: unwrapOptions(opts) });
    } catch (e) {
      const n = (e as Error).name;
      if (n === 'NotAllowedError' || n === 'AbortError') { setPkMsg('Passkey registration was cancelled.'); return; }
      if (n === 'InvalidStateError') throw new Error('This device already has a passkey registered for your account.');
      throw e;
    }
    await api.post('/auth/passkeys/register/verify', { response, name: pkName.trim() || undefined });
    setPkName('');
    setPkMsg('Passkey registered. You can now sign in with it.');
    await refresh();
  });

  const setup = useMutation(async () => {
    setTotpMsg(null);
    const r = await api.post<TotpSetup>('/auth/mfa/totp/setup');
    setTotp(r);
  });
  const enable = useMutation(async () => {
    await api.post('/auth/mfa/totp/enable', { code });
    setTotp(null); setCode('');
    setTotpMsg('Authenticator app enabled. You’ll be asked for a code when you sign in.');
    await refresh();
  });

  if (!user) return <Alert tone="info">Security settings apply to signed-in users. This session is an API key.</Alert>;
  const chunks = totp?.secret.replace(/\s+/g, '').match(/.{1,4}/g)?.join(' ') ?? '';
  const onEnable = (e: FormEvent) => { e.preventDefault(); if (/^\d{6}$/.test(code)) void enable.run(); };

  return (
    <div className="stack-lg">
      <Card title="Your account" id="acct">
        <dl className="kv">
          <dt>Email</dt><dd>{user.email}</dd>
          <dt>Two-factor (authenticator app)</dt><dd>{user.mfaEnabled ? <Badge tone="ok" icon="✓">Enabled</Badge> : <Badge tone="warn" icon="!">Not enabled</Badge>}</dd>
          <dt>Passkey</dt><dd>{user.hasPasskey ? <Badge tone="ok" icon="✓">Registered</Badge> : <Badge tone="outline" icon="○">None</Badge>}</dd>
        </dl>
        {role === 'owner' && !user.mfaEnabled && !user.hasPasskey && (
          <div className="mt-4"><Alert tone="warn" title="Owners must use multi-factor authentication">Account takeovers at other email platforms have led to mass phishing sends. Add a passkey or an authenticator app to protect this brand.</Alert></div>
        )}
      </Card>

      <Card title="Passkeys" id="passkeys">
        <div className="stack">
          <p className="muted">Passkeys use your device’s fingerprint, face or PIN. They can’t be phished and replace magic-link sign-in.</p>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <TextField label="Passkey name (optional)" value={pkName} onChange={(e) => setPkName(e.target.value)} placeholder="e.g. MacBook Touch ID" />
            <Button variant="primary" loading={register.pending} onClick={() => void register.run()}>Add a passkey</Button>
          </div>
          <ErrorBanner error={register.error} title="Could not register passkey" />
          <LiveRegion>{pkMsg}</LiveRegion>
        </div>
      </Card>

      <Card title="Authenticator app (TOTP)" id="totp">
        <div className="stack">
          {user.mfaEnabled && !totp && <p className="muted">An authenticator app is enabled. Setting it up again replaces the existing secret.</p>}
          {!totp && <div><Button variant={user.mfaEnabled ? 'default' : 'primary'} loading={setup.pending} onClick={() => void setup.run()}>{user.mfaEnabled ? 'Reconfigure authenticator app' : 'Set up authenticator app'}</Button></div>}
          <ErrorBanner error={setup.error} title="Could not start setup" />
          {totp && (
            <div className="stack">
              <ol className="list-disc" style={{ listStyle: 'decimal' }}>
                <li>In your authenticator app (1Password, Google Authenticator, Authy…), add an account.</li>
                <li>Enter the secret below manually — or on your phone, open the setup link. (No QR code library is bundled, so there’s no QR image.)</li>
                <li>Type the 6-digit code the app shows to confirm.</li>
              </ol>
              <div className="stack-sm">
                <span className="field-label">Secret key</span>
                <div className="row"><code className="mono" style={{ fontSize: 15, letterSpacing: '.06em' }} aria-label={`Secret: ${totp.secret}`}>{chunks}</code><CopyButton text={totp.secret} label="Copy secret" /></div>
              </div>
              <div className="stack-sm">
                <span className="field-label">Setup link</span>
                <div className="code-block">{totp.otpauthUrl}</div>
                <div className="row"><a className="btn btn-sm" href={totp.otpauthUrl}>Open in authenticator app</a><CopyButton text={totp.otpauthUrl} label="Copy link" /></div>
              </div>
              <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={onEnable}>
                <TextField label="6-digit code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
                <Button type="submit" variant="primary" loading={enable.pending} disabled={code.length !== 6}>Verify & enable</Button>
                <Button variant="ghost" onClick={() => { setTotp(null); setCode(''); }}>Cancel</Button>
              </form>
              <ErrorBanner error={enable.error} title="Code not accepted" />
            </div>
          )}
          <LiveRegion>{totpMsg}</LiveRegion>
        </div>
      </Card>
    </div>
  );
}
