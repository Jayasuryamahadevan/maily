'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/Field';
import { ErrorBanner } from '@/components/ui/Feedback';
import { api, errorMessage } from '@/lib/api';
import { useSession } from '@/lib/session';
import type { VerifyResult } from '@/lib/types';

export function VerifyToken() {
  const router = useRouter();
  const token = useSearchParams().get('token');
  const { setToken, refresh } = useSession();
  const started = useRef(false);
  const [phase, setPhase] = useState<'verifying' | 'mfa' | 'done' | 'error'>('verifying');
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!token) { setPhase('error'); setError('This sign-in link is missing its token.'); return; }
    (async () => {
      try {
        const res = await api.post<VerifyResult>('/auth/verify', { token }, { noAuthRedirect: true });
        setToken(res.csrfToken);
        if (res.mfaRequired) { setPhase('mfa'); return; }
        await refresh();
        setPhase('done');
        router.replace('/');
      } catch (x) {
        setPhase('error');
        setError(errorMessage(x));
      }
    })();
  }, [token, setToken, refresh, router]);

  const submitMfa = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true); setError(null);
    try {
      await api.post('/auth/mfa/totp/verify', { code: code.replace(/\s/g, '') }, { noAuthRedirect: true });
      await refresh();
      setPhase('done');
      router.replace('/');
    } catch (x) {
      setError(errorMessage(x));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="card auth-card">
      <div className="card-body stack" aria-live="polite">
        {phase === 'verifying' && <div className="row" role="status"><span className="spinner" aria-hidden="true" /> Signing you in…</div>}
        {phase === 'done' && <div className="row" role="status"><span aria-hidden="true">✓</span> Signed in. Redirecting…</div>}
        {phase === 'mfa' && (
          <form onSubmit={submitMfa} className="stack">
            <h1>Two-factor code</h1>
            <p className="muted">Enter the 6-digit code from your authenticator app.</p>
            <TextField label="Authentication code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]*" maxLength={8} required autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
            <ErrorBanner error={error} title="Code not accepted" />
            <Button type="submit" variant="primary" loading={pending}>Verify</Button>
          </form>
        )}
        {phase === 'error' && (
          <>
            <h1>Link didn’t work</h1>
            <ErrorBanner error={error} title="Sign-in failed" />
            <p className="muted">Links are single-use and expire. Request a new one.</p>
            <Link className="btn btn-primary" href="/login">Back to sign in</Link>
          </>
        )}
      </div>
    </div>
  );
}
