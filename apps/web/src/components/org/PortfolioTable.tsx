'use client';
import Link from 'next/link';
import { Badge, RateCell, SendStatusPill } from '@/components/ui/Status';
import { InfoTip, Unavailable } from '@/components/ui/Tooltip';
import { DEFAULT_BREAKER, type Alert, type PortfolioRow } from '@/lib/types';
import { fmtInt, fmtMoney, fmtPct } from '@/lib/format';

const ALERT_ICON: Record<Alert['level'], string> = { info: 'i', warn: '▲', critical: '✕' };
const ALERT_TONE = { info: 'info', warn: 'warn', critical: 'danger' } as const;

function Pct({ v, reason = 'No sends in this period' }: { v: number | null; reason?: string }) {
  return v === null || !Number.isFinite(v) ? <Unavailable reason={reason} /> : <>{fmtPct(v)}</>;
}

export function PortfolioTable({ rows, days }: { rows: PortfolioRow[]; days: number }) {
  const b = DEFAULT_BREAKER;
  return (
    <div className="table-wrap">
      <table className="table">
        <caption>
          Last {days} days. Hard bounce: warn ≥ {fmtPct(b.bounceWarn)}, critical ≥ {fmtPct(b.bouncePause)}. Complaints: warn ≥ {fmtPct(b.complaintWarn)}, critical ≥ {fmtPct(b.complaintPause)} — the same thresholds the circuit breaker uses to throttle and pause. Clicks exclude bots; opens are not shown because Apple MPP makes them unreliable.
        </caption>
        <thead>
          <tr>
            <th scope="col">Brand</th>
            <th scope="col">Send status</th>
            <th scope="col" className="num">Sent</th>
            <th scope="col" className="num">Delivered</th>
            <th scope="col" className="num">Hard bounce</th>
            <th scope="col" className="num">Complaints</th>
            <th scope="col" className="num">Human click</th>
            <th scope="col" className="num">Bot click share <InfoTip label="About bot click share">Share of all recorded clicks made by security scanners and link checkers (not people). These are excluded from every engagement and attribution number in Relay.</InfoTip></th>
            <th scope="col" className="num">Attributed revenue</th>
            <th scope="col" className="num">Billable profiles <InfoTip label="About billable profiles">Unique profiles actually messaged this calendar month. Stored, suppressed, unsubscribed and bot-created profiles are never billed.</InfoTip></th>
            <th scope="col">Alerts</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.brand.id}>
              <th scope="row" style={{ fontWeight: 500 }}>
                <Link href={`/b/${r.brand.id}`}>{r.brand.name}</Link>
                {r.brand.reviewStatus !== 'approved' && <div><Badge tone={r.brand.reviewStatus === 'rejected' ? 'danger' : 'warn'} icon="⧗">Review {r.brand.reviewStatus}</Badge></div>}
              </th>
              <td><SendStatusPill status={r.brand.sendStatus} href={`/b/${r.brand.id}/deliverability`} /></td>
              <td className="num">{fmtInt(r.sent)}</td>
              <td className="num"><Pct v={r.deliveredRate} /></td>
              <td className="num"><RateCell rate={r.hardBounceRate} warn={b.bounceWarn} critical={b.bouncePause} format={(n) => fmtPct(n)} /></td>
              <td className="num"><RateCell rate={r.complaintRate} warn={b.complaintWarn} critical={b.complaintPause} format={(n) => fmtPct(n, 2)} /></td>
              <td className="num"><Pct v={r.humanClickRate} reason="No delivered emails in this period" /></td>
              <td className="num"><Pct v={r.botClickShare} reason="No clicks recorded in this period" /></td>
              <td className="num">{fmtMoney(r.attributedRevenue, r.currency)}</td>
              <td className="num">{fmtInt(r.billableProfilesThisMonth)}</td>
              <td>
                {r.alerts.length === 0 ? <span className="subtle">None</span> : (
                  <ul className="list-plain stack-sm" style={{ gap: 4 }}>
                    {r.alerts.map((a, i) => (
                      <li key={i}><Badge tone={ALERT_TONE[a.level]} icon={ALERT_ICON[a.level]}>{a.level === 'critical' ? 'Critical' : a.level === 'warn' ? 'Warning' : 'Info'}</Badge> <span className="small">{a.message}</span></li>
                    ))}
                  </ul>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
