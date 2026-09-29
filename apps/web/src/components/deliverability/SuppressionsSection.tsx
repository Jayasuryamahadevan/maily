'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { SelectField, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { InfoTip } from '@/components/ui/Tooltip';
import { api, bp, errorMessage } from '@/lib/api';
import { fmtDateTime, humanize } from '@/lib/format';
import { useDebounced, useMutation } from '@/lib/hooks';
import type { ListResponse, Suppression } from '@/lib/types';
import { useConfirm } from '@/components/ui/ConfirmDialog';

const REASONS = ['hard_bounce', 'soft_bounce_limit', 'complaint', 'unsubscribe', 'manual', 'erasure', 'invalid'] as const;
const REASON_TONE: Record<string, 'danger' | 'warn' | 'neutral' | 'outline'> = {
  complaint: 'danger', hard_bounce: 'danger', invalid: 'danger', soft_bounce_limit: 'warn', unsubscribe: 'warn', erasure: 'neutral', manual: 'outline',
};

export function SuppressionsSection({ brandId, canManage }: { brandId: string; canManage: boolean }) {
  const { ask, dialog } = useConfirm();
  const [q, setQ] = useState('');
  const [reason, setReason] = useState('');
  const dq = useDebounced(q.trim(), 350);
  const [rows, setRows] = useState<Suppression[] | undefined>(undefined);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [tick, setTick] = useState(0);
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    api.get<ListResponse<Suppression>>(bp(brandId, '/suppressions'), { query: { q: dq, reason, limit: 50 }, signal: ctrl.signal })
      .then((r) => { setRows(r.data); setCursor(r.nextCursor); })
      .catch((e) => { if ((e as Error).name !== 'AbortError') setError(errorMessage(e)); });
    return () => ctrl.abort();
  }, [brandId, dq, reason, tick]);

  const more = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const r = await api.get<ListResponse<Suppression>>(bp(brandId, '/suppressions'), { query: { q: dq, reason, limit: 50, cursor } });
      setRows((prev) => [...(prev ?? []), ...r.data]);
      setCursor(r.nextCursor);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const add = useMutation(async () => {
    const s = await api.post<Suppression>(bp(brandId, '/suppressions'), { email: email.trim(), reason: 'manual' });
    setMsg(s.reason === 'manual' ? `${s.email} suppressed.` : `${s.email} was already suppressed (${humanize(s.reason)}); the stronger reason is kept.`);
    setEmail('');
    setTick((t) => t + 1);
  });
  const remove = useMutation(async (s: Suppression) => {
    await api.del(bp(brandId, `/suppressions/${encodeURIComponent(s.email)}`));
    setMsg(`${s.email} can receive email again (if they are subscribed).`);
    setRows((prev) => prev?.filter((r) => r.email !== s.email));
  });
  const onAdd = (e: FormEvent) => { e.preventDefault(); if (email.trim()) void add.run(); };

  return (
    <Card title="Suppressions" id="suppressions">
      {dialog}
      <div className="stack">
        <p className="muted">
          Suppressed addresses never receive email from this brand — checked before every send. Only <strong>manual</strong> suppressions can be removed here.
          Unsubscribes and spam complaints are the person’s decision and can only be lifted by fresh consent (e.g. they sign up again); bounces and erasures are permanent.
        </p>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <TextField className="grow" label="Search by email" labelHidden type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by email prefix…" maxLength={254} />
          <SelectField label="Reason" labelHidden value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="">All reasons</option>
            {REASONS.map((r) => <option key={r} value={r}>{humanize(r)}</option>)}
          </SelectField>
        </div>
        {error && !rows ? <ErrorBanner error={error} onRetry={() => setTick((t) => t + 1)} />
          : !rows ? <SkeletonRows rows={4} label="Loading suppressions" />
          : rows.length === 0 ? <EmptyState icon="⊘" title={dq || reason ? 'No matching suppressions' : 'No suppressed addresses'}>Unsubscribes, complaints and hard bounces are added here automatically.</EmptyState>
          : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Email</th><th scope="col">Reason</th><th scope="col">Source</th><th scope="col">Since</th>{canManage && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
                <tbody>
                  {rows.map((s) => (
                    <tr key={s.email}>
                      <td className="break">{s.email}</td>
                      <td><Badge tone={REASON_TONE[s.reason] ?? 'neutral'}>{humanize(s.reason)}</Badge></td>
                      <td className="small muted">{s.source ?? '—'}</td>
                      <td className="nowrap">{fmtDateTime(s.createdAt)}</td>
                      {canManage && (
                        <td className="right">
                          {s.reason === 'manual'
                            ? <Button size="sm" loading={remove.pending} onClick={() => ask({ title: `Remove the manual suppression for ${s.email}?`, body: 'Relay may email this address again if it has marketing consent.', confirmLabel: 'Remove suppression', tone: 'danger' }, () => void remove.run(s))}>Remove</Button>
                            : <InfoTip label={`Why ${s.email} can't be removed`}>{s.reason === 'unsubscribe' || s.reason === 'complaint' ? 'Requires fresh consent from the person.' : 'Permanent: mailing this address again would harm deliverability or breach an erasure request.'}</InfoTip>}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        {cursor && rows && <div><Button size="sm" loading={loadingMore} onClick={() => void more()}>Load more</Button></div>}
        <ErrorBanner error={remove.error} title="Could not remove suppression" />

        {canManage && (
          <form className="stack-sm" onSubmit={onAdd}>
            <div className="row" style={{ alignItems: 'flex-end' }}>
              <TextField className="grow" label="Suppress an address manually" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="person@example.com" maxLength={254} autoComplete="off" />
              <Button type="submit" loading={add.pending} disabled={!email.trim()}>Suppress</Button>
            </div>
            <ErrorBanner error={add.error} title="Could not suppress address" />
          </form>
        )}
        <LiveRegion>{msg}</LiveRegion>
      </div>
    </Card>
  );
}
