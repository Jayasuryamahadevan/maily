'use client';
import { BarChart, LineChart } from '@/components/charts/Charts';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/Feedback';
import { RateCell, SendStatusPill } from '@/components/ui/Status';
import { Unavailable } from '@/components/ui/Tooltip';
import { fmtDateTime, fmtInt, fmtPct, humanize } from '@/lib/format';
import type { Deliverability, MailboxProvider, ProviderStats } from '@/lib/types';
import { thresholdsOf } from './StatusSection';

const pct2 = (n: number) => fmtPct(n, 2);

export function DailyCharts({ d }: { d: Deliverability }) {
  const { t } = thresholdsOf(d);
  const days = d.daily ?? [];
  const labels = days.map((x) => x.date);
  return (
    <Card title="Daily rates vs thresholds" id="daily">
      {days.length === 0 ? <EmptyState icon="▦" title="No sends in this period">Daily bounce and complaint rates will appear once this brand sends.</EmptyState> : (
        <div className="stack-lg">
          <div>
            <h3 style={{ marginBottom: 6 }}>Spam complaint rate</h3>
            <LineChart label="Daily spam complaint rate with throttle and pause thresholds" labels={labels} format={pct2}
              series={[{ key: 'c', label: 'Complaint rate', color: 'var(--chart-1)', values: days.map((x) => x.complaintRate) }]}
              thresholds={[
                { value: t.complaintWarn, label: `Throttle ${pct2(t.complaintWarn)}`, color: 'var(--chart-threshold-warn)' },
                { value: t.complaintPause, label: `Pause ${pct2(t.complaintPause)}`, color: 'var(--chart-threshold-crit)' },
              ]} />
          </div>
          <div>
            <h3 style={{ marginBottom: 6 }}>Hard bounce rate</h3>
            <LineChart label="Daily hard bounce rate with throttle and pause thresholds" labels={labels} format={pct2}
              series={[{ key: 'b', label: 'Hard bounce rate', color: 'var(--chart-2)', values: days.map((x) => x.bounceRate) }]}
              thresholds={[
                { value: t.bounceWarn, label: `Throttle ${pct2(t.bounceWarn)}`, color: 'var(--chart-threshold-warn)' },
                { value: t.bouncePause, label: `Pause ${pct2(t.bouncePause)}`, color: 'var(--chart-threshold-crit)' },
              ]} />
          </div>
          <div>
            <h3 style={{ marginBottom: 6 }}>Emails sent per day</h3>
            <BarChart label="Emails sent per day" labels={labels} format={(n) => fmtInt(n)}
              series={[{ key: 's', label: 'Sent', color: 'var(--chart-1)', values: days.map((x) => x.sent) }]} />
          </div>
        </div>
      )}
    </Card>
  );
}

const PROVIDERS: { key: MailboxProvider; label: string }[] = [
  { key: 'gmail', label: 'Gmail' }, { key: 'microsoft', label: 'Microsoft (Outlook/Hotmail)' }, { key: 'yahoo', label: 'Yahoo / AOL' },
  { key: 'apple', label: 'Apple iCloud' }, { key: 'other', label: 'Other' },
];

const rate = (p: ProviderStats | undefined, direct: number | null | undefined, num: number | undefined): number | null => {
  if (direct !== undefined && direct !== null) return direct;
  if (p && num !== undefined && p.sent > 0) return num / p.sent;
  return null;
};

export function ProviderTable({ d }: { d: Deliverability }) {
  const { t } = thresholdsOf(d);
  const bp = d.byProvider ?? {};
  return (
    <Card title="By mailbox provider" id="providers" pad={false}>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th scope="col">Provider</th><th scope="col" className="num">Sent</th><th scope="col" className="num">Delivered</th><th scope="col" className="num">Hard bounce</th><th scope="col" className="num">Complaints</th></tr></thead>
          <tbody>
            {PROVIDERS.map(({ key, label }) => {
              const p = bp[key];
              const delivered = rate(p, p?.deliveredRate, p?.delivered);
              return (
                <tr key={key}>
                  <th scope="row" style={{ fontWeight: 500 }}>{label}</th>
                  <td className="num">{p ? fmtInt(p.sent) : <Unavailable reason="No sends to this provider in this period" />}</td>
                  <td className="num">{p ? (delivered === null ? <Unavailable reason="Not reported" /> : fmtPct(delivered)) : '—'}</td>
                  <td className="num">{p ? <RateCell rate={rate(p, p.bounceRate, p.hardBounces)} warn={t.bounceWarn} critical={t.bouncePause} format={pct2} /> : '—'}</td>
                  <td className="num">{p ? <RateCell rate={rate(p, p.complaintRate, p.complaints)} warn={t.complaintWarn} critical={t.complaintPause} format={pct2} /> : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="subtle" style={{ padding: '8px 16px 12px' }}>Microsoft and Yahoo report complaints via feedback loops; Gmail reports spam rate only in Postmaster Tools, so Gmail complaints here may undercount.</p>
    </Card>
  );
}

function Evidence({ ev }: { ev: unknown }) {
  if (ev === null || ev === undefined) return null;
  if (typeof ev !== 'object') return <div className="small">{String(ev)}</div>;
  const entries = Object.entries(ev as Record<string, unknown>);
  const flat = entries.every(([, v]) => v === null || typeof v !== 'object');
  return (
    <details className="disclosure">
      <summary className="small">Evidence</summary>
      {flat ? (
        <dl className="kv mt-2">
          {entries.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt>{humanize(k)}</dt>
              <dd className="num">{typeof v === 'number' && v > 0 && v < 1 && /rate/i.test(k) ? pct2(v) : String(v)}</dd>
            </div>
          ))}
        </dl>
      ) : <pre className="code-block mt-2">{JSON.stringify(ev, null, 2)}</pre>}
    </details>
  );
}

export function EnforcementHistory({ d }: { d: Deliverability }) {
  const items = [...(d.enforcement ?? [])].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return (
    <Card title="Enforcement history" id="enforcement">
      {items.length === 0 ? (
        <EmptyState icon="✓" title="No enforcement actions">Your brand has never been throttled or paused. Every future status change will be listed here with its evidence.</EmptyState>
      ) : (
        <ol className="timeline" aria-label="Send status changes, newest first">
          {items.map((e) => {
            const tone = e.toStatus === 'paused' ? 'danger' : e.toStatus === 'throttled' || e.toStatus === 'under_review' ? 'warn' : e.toStatus === 'active' ? 'ok' : 'info';
            return (
              <li key={e.id} className="tl-item">
                <span className={`tl-dot ${tone}`} aria-hidden="true">⇄</span>
                <div className="tl-head">
                  <span className="row" style={{ gap: 6 }}>
                    {e.fromStatus ? <SendStatusPill status={e.fromStatus} /> : <span className="subtle">(new)</span>}
                    <span aria-label="changed to">→</span>
                    <SendStatusPill status={e.toStatus} />
                  </span>
                  <time className="tl-time" dateTime={e.at}>{fmtDateTime(e.at)}</time>
                  <span className="subtle">by {e.actor ?? 'system (automatic)'}</span>
                </div>
                <div className="tl-body stack-sm">
                  <div>{e.reason}</div>
                  <Evidence ev={e.evidence} />
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
