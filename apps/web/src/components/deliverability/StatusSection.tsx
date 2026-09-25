'use client';
import { useState } from 'react';
import { Meter } from '@/components/charts/Charts';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Alert, ErrorBanner, LiveRegion } from '@/components/ui/Feedback';
import { TextAreaField } from '@/components/ui/Field';
import { Badge, SEND_STATUS, SendStatusPill } from '@/components/ui/Status';
import { Unavailable } from '@/components/ui/Tooltip';
import { api, bp } from '@/lib/api';
import { fmtInt, fmtPct } from '@/lib/format';
import { useMutation } from '@/lib/hooks';
import { DEFAULT_BREAKER, type BreakerThresholds, type Deliverability, type SendStatus } from '@/lib/types';

const pct2 = (n: number) => fmtPct(n, 2);

export function thresholdsOf(d: Deliverability): { t: BreakerThresholds; fallback: boolean } {
  return d.thresholds ? { t: d.thresholds, fallback: false } : { t: DEFAULT_BREAKER, fallback: true };
}

function StateCell({ rate, warn, pause, volumeOk }: { rate: number | undefined; warn: number | null; pause: number; volumeOk: boolean }) {
  if (rate === undefined || !Number.isFinite(rate)) return <Unavailable reason="Rate not reported" />;
  if (!volumeOk) return <Badge tone="outline" icon="○">Not enforced (low volume)</Badge>;
  if (rate >= pause) return <Badge tone="danger" icon="✕">Over pause limit</Badge>;
  if (warn !== null && rate >= warn) return <Badge tone="warn" icon="▲">Over warning</Badge>;
  return <Badge tone="ok" icon="✓">Within limits</Badge>;
}

const BREAKER_STATE = {
  ok: { tone: 'ok' as const, icon: '✓', text: 'Breaker OK — all rates within limits.' },
  throttle: { tone: 'warn' as const, icon: '▲', text: 'Breaker THROTTLE — a warning threshold was crossed; daily volume is reduced.' },
  pause: { tone: 'danger' as const, icon: '■', text: 'Breaker PAUSE — a pause threshold was crossed; sending is stopped.' },
};

export function StatusSection({ brandId, d, canResume, onResumed }: { brandId: string; d: Deliverability; canResume: boolean; onResumed: () => void }) {
  const { t, fallback } = thresholdsOf(d);
  const rates = d.breaker?.rates;
  const volume = d.window?.sent;
  const lowVolume = d.breaker?.reasons?.some((r) => r.startsWith('insufficient volume')) ?? (volume !== undefined && volume < t.minVolume);
  const volumeOk = !lowVolume;
  const st = SEND_STATUS[d.sendStatus as SendStatus];
  const bs = BREAKER_STATE[d.breaker?.state ?? 'ok'] ?? BREAKER_STATE.ok;
  const [reason, setReason] = useState('');
  const [done, setDone] = useState('');
  const resume = useMutation(async () => {
    await api.post(bp(brandId, '/deliverability/resume'), { reason: reason.trim() });
    setDone('Sending resumed. Your reason was recorded in the enforcement history and audit log.');
    setReason('');
    onResumed();
  });
  const needsResume = d.sendStatus === 'paused' || d.sendStatus === 'throttled';

  const rules: { metric: string; rate: number | undefined; warn: number | null; pause: number; note: string }[] = [
    { metric: 'Spam complaint rate', rate: rates?.complaint, warn: t.complaintWarn, pause: t.complaintPause, note: 'Complaints ÷ sent (feedback loops)' },
    { metric: 'Hard bounce rate', rate: rates?.bounce, warn: t.bounceWarn, pause: t.bouncePause, note: 'Hard bounces ÷ sent' },
    { metric: 'Policy block rate', rate: rates?.block, warn: null, pause: t.blockPause, note: 'Auth/reputation rejections ÷ sent' },
  ];

  return (
    <Card title="Send status" id="status">
      <div className="stack">
        <div className="row" style={{ gap: 12 }}>
          <SendStatusPill status={d.sendStatus} large />
          <span className="muted">{st?.help}</span>
        </div>
        <p style={{ fontSize: 15 }}>{d.sendStatusReason ?? (d.sendStatus === 'active' ? 'Everything is healthy — no limits are applied to this brand.' : 'No reason recorded.')}</p>
        <Alert tone={bs.tone === 'ok' ? 'ok' : bs.tone === 'warn' ? 'warn' : 'danger'} title={bs.text}>
          {d.breaker?.reasons?.length ? <ul className="list-disc">{d.breaker.reasons.map((r) => <li key={r}>{r}</li>)}</ul> : null}
        </Alert>

        <div>
          <h3 style={{ marginBottom: 4 }}>The exact rules we apply {fallback && <span className="badge badge-outline">platform defaults</span>}</h3>
          <p className="subtle" style={{ marginBottom: 8 }}>
            Evaluated over the recent sending window{d.window?.days ? ` (${d.window.days} days)` : ''}
            {volume !== undefined ? ` · ${fmtInt(volume)} sent` : ''}. Rules apply only once at least {fmtInt(t.minVolume)} messages have been sent, so a handful of bounces can’t pause a small brand.
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Metric</th><th scope="col" className="num">Current</th><th scope="col" className="num">Throttle at</th><th scope="col" className="num">Pause at</th><th scope="col">State</th></tr></thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.metric}>
                    <th scope="row" style={{ fontWeight: 500 }}>{r.metric}<div className="subtle">{r.note}</div></th>
                    <td className="num">{r.rate === undefined ? <Unavailable reason="Not reported" /> : pct2(r.rate)}</td>
                    <td className="num">{r.warn === null ? <span className="subtle">—</span> : `≥ ${pct2(r.warn)}`}</td>
                    <td className="num">≥ {pct2(r.pause)}</td>
                    <td><StateCell rate={r.rate} warn={r.warn} pause={r.pause} volumeOk={volumeOk} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="subtle mt-2">
            Why so strict? Gmail starts filtering at a 0.3% spam rate, and Amazon SES reviews accounts at 0.1% complaints / 5% bounces and pauses at 0.5% / 10%.
            Relay pauses a brand at {pct2(t.complaintPause)} complaints — well before those limits — so one brand can’t damage deliverability for everyone else.
          </p>
        </div>

        {needsResume && canResume && (
          <form className="card-subtle stack-sm" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) void resume.run(); }}>
            <h3>Resume sending (admin override)</h3>
            <p className="small muted">Only resume once you have fixed the cause (e.g. removed a bad list). Your reason is stored with the evidence in the enforcement history and the audit log.</p>
            <TextAreaField label="Reason for resuming" required rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Removed the purchased list imported on Sept 20; bounces were from that list." />
            <ErrorBanner error={resume.error} title="Could not resume" />
            <div className="row"><Button type="submit" variant="primary" loading={resume.pending} disabled={!reason.trim()}>Resume sending</Button></div>
          </form>
        )}
        {needsResume && !canResume && <p className="subtle">An admin or owner can resume sending with a recorded reason.</p>}
        <LiveRegion>{done}</LiveRegion>
      </div>
    </Card>
  );
}

export function WarmupCard({ d }: { d: Deliverability }) {
  const w = d.warmup;
  return (
    <Card title="Warm-up" id="warmup">
      {!w ? (
        <p className="muted"><Unavailable reason="This brand is not in warm-up" /> Not warming up — no warm-up cap applies.</p>
      ) : (
        <div className="stack-sm">
          <dl className="kv">
            <dt>Warm-up day</dt><dd className="num">Day {fmtInt(w.day)}</dd>
            <dt>Today’s cap</dt><dd className="num">{fmtInt(w.dailyCap)} emails</dd>
            <dt>Sent today</dt><dd className="num">{fmtInt(w.sentToday)} ({fmtPct(w.dailyCap ? w.sentToday / w.dailyCap : null, 0)} of cap)</dd>
          </dl>
          <Meter value={w.sentToday} max={w.dailyCap} label="Sent today versus daily warm-up cap" />
          <p className="subtle">New sending domains ramp up geometrically (×1.5 per day from 250). Mail over the cap is deferred to tomorrow, not dropped. Throttled brands get half the cap.</p>
        </div>
      )}
    </Card>
  );
}
