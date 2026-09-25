'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/Field';
import { Alert, ErrorBanner } from '@/components/ui/Feedback';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';
import type { VerifyResult } from '@/lib/types';

/** Only allow same-origin relative redirects. */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//')) return '/';
  return next;
}

export function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get('next'));
  const { setToken, refresh } = useSession();
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [pending, setPending] = useState<'link' | 'passkey' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const sendLink = async (e: FormEvent) => {
    e.preventDefault();
    setError(null); setNotice(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setError('Enter a valid email address.'); return; }
    setPending('link');
    try {
      await api.post('/auth/login', { email: email.trim() }, { noAuthRedirect: true });
      setSentTo(email.trim());
    } catch (x) {
      setError(errorMessage(x));
    } finally {
      setPending(null);
    }
  };

  const passkey = async () => {
    setError(null); setNotice(null);
    setPending('passkey');
    try {
      const raw = await api.post<Record<string, unknown>>('/auth/passkeys/login/options', email.trim() ? { email: email.trim() } : {}, { noAuthRedirect: true });
      const challengeId = raw.challengeId as string;
      const inner = (raw.options ?? raw.publicKey ?? raw) as Record<string, unknown>;
      const { challengeId: _c, ...optionsJSON } = inner;
      const response = await startAuthentication({ optionsJSON: optionsJSON as unknown as Parameters<typeof startAuthentication>[0]['optionsJSON'] });
      const res = await api.post<VerifyResult>('/auth/passkeys/login/verify', { challengeId, response }, { noAuthRedirect: true });
      setToken(res.csrfToken);
      await refresh();
      router.replace(next);
    } catch (x) {
      const name = (x as Error)?.name;
      if (name === 'NotAllowedError' || name === 'AbortError') setNotice('Passkey sign-in was cancelled. You can try again or use an email link.');
      else setError(errorMessage(x));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="card auth-card">
      <div className="card-body stack">
        <div className="logo" style={{ padding: 0 }}><span className="logo-mark" aria-hidden="true">R</span>Relay</div>
        <div>
          <h1>Sign in</h1>
          <p className="muted mt-2">We’ll email you a one-time sign-in link. No password to leak.</p>
        </div>
        <div aria-live="polite">
          {sentTo && (
            <Alert tone="ok" title="Check your email">
              We sent a sign-in link to <strong>{sentTo}</strong>. It expires shortly; you can close this tab.
            </Alert>
          )}
          {notice && <Alert tone="info">{notice}</Alert>}
        </div>
        <ErrorBanner error={error} title="Couldn’t sign you in" />
        <form onSubmit={sendLink} className="stack" noValidate>
          <TextField label="Work email" type="email" autoComplete="username webauthn" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@brand.com" />
          <Button type="submit" variant="primary" loading={pending === 'link'} disabled={pending !== null}>Email me a sign-in link</Button>
        </form>
        <div className="row" aria-hidden="true"><hr className="grow" style={{ margin: 0 }} /><span className="subtle">or</span><hr className="grow" style={{ margin: 0 }} /></div>
        <Button onClick={passkey} loading={pending === 'passkey'} disabled={pending !== null}>
          <span aria-hidden="true">🔑</span> Sign in with passkey
        </Button>
        <p className="subtle">Passkeys are phishing-resistant. Add one under Settings → Security after you sign in.</p>
      </div>
    </div>
  );
}
