'use client';
/**
 * Brand analytics building blocks, all fed by GET /reports/dashboard, /reports/leaderboard,
 * /reports/decisions and /deliverability. Rates and definitions come from the API; this file
 * only formats and lays them out.
 */
import Link from 'next/link';
import type { ReactNode } from 'react';
import { BarChart, HBarList, LineChart, Meter, SERIES_COLORS, Sparkline, type Series } from '@/components/charts/Charts';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Kpi, type KpiDelta } from '@/components/ui/Kpi';
import { Badge, SendStatusPill, StatusBadge } from '@/components/ui/Status';
import { Unavailable } from '@/components/ui/Tooltip';
import { REASONS } from '@/components/profiles/reasons';
import { thresholdsOf } from '@/components/deliverability/StatusSection';
import { bp } from '@/lib/api';
import { useApi, usePaged } from '@/lib/hooks';
import { fmtCompact, fmtInt, fmtMoney, fmtPct, humanize } from '@/lib/format';
import type { BillingUsage, DashboardReport, DecisionBreakdown, DecisionReason, Deliverability, LeaderRow } from '@/lib/types';

type Q = Record<string, string | number | undefined>;
const pct = (n: number) => fmtPct(n);
const pct2 = (n: number) => fmtPct(n, 2);

/** Consistent entity colours for channels (fixed order, never by rank). */
export const CHANNEL = {
  campaign: { label: 'Campaigns', color: SERIES_COLORS[0] },
  flow: { label: 'Flows', color: SERIES_COLORS[1] },
  other: { label: 'Tests & other', color: SERIES_COLORS[2] },
} as const;

// ---------- KPI tiles ----------

export type KpiKey =
  | 'sent' | 'deliveredRate' | 'humanOpenRate' | 'humanClickRate' | 'unsubscribeRate' | 'bounceRate' | 'complaintRate'
  | 'attributedRevenue' | 'storeRevenue' | 'revenuePerRecipient' | 'recipients' | 'netGrowth';

export function DashboardKpis({ r, keys, brandId, billing }: { r: DashboardReport; keys: KpiKey[]; brandId: string; billing?: BillingUsage }) {
  const c = r.current, p = r.previous, cur = r.currency;
  const vs = `prev ${r.range.days} day${r.range.days === 1 ? '' : 's'}`;
  const d = (previous: number | null, good: KpiDelta['good'], mode: KpiDelta['mode'] = 'relative'): KpiDelta => ({ previous, good, mode, vs });
  const noSends = 'Nothing was sent in this period';
  const money = (n: number) => fmtMoney(n, cur);
  const daily = r.daily;
  const tiles: Record<KpiKey, ReactNode> = {
    sent: <Kpi key="sent" label="Emails sent" value={c.sent} format={fmtInt} delta={d(p.sent, 'neutral')}
      tip="Messages handed to the mail provider, by the day they were sent."><Sparkline values={daily.map((x) => x.sent)} label="Sent per day" /></Kpi>,
    deliveredRate: <Kpi key="dr" label="Delivered rate" value={c.deliveredRate} format={pct} reason={noSends} delta={d(p.deliveredRate, 'up', 'points')}
      sub={`${fmtInt(c.delivered)} delivered`} tip="Delivery confirmations from the provider ÷ emails sent." />,
    humanOpenRate: <Kpi key="or" label="Human open rate" value={c.humanOpenRate} format={pct} reason={noSends} delta={d(p.humanOpenRate, 'up', 'points')}
      sub={`${fmtInt(c.uniqueHumanOpeners)} unique · ${fmtInt(c.machineOpens)} machine opens excluded`}
      tip="Unique recipients who opened as a person (or clicked). Apple Mail Privacy Protection and security-scanner opens are excluded, so this is lower than tools that count raw opens." />,
    humanClickRate: <Kpi key="cr" label="Human click rate" value={c.humanClickRate} format={pct} reason={noSends} delta={d(p.humanClickRate, 'up', 'points')}
      sub={`${fmtInt(c.uniqueHumanClickers)} unique · ${fmtInt(c.botClicks)} bot clicks excluded`}
      tip="Unique recipients who clicked as a person ÷ recipients whose email didn’t bounce. Link scanners are excluded." />,
    unsubscribeRate: <Kpi key="ur" label="Unsubscribe rate" value={c.unsubscribeRate} format={pct2} reason={noSends} delta={d(p.unsubscribeRate, 'down', 'points')}
      sub={`${fmtInt(c.unsubscribes)} unsubscribes`} />,
    bounceRate: <Kpi key="br" label="Bounce rate" value={c.bounceRate} format={pct2} reason={noSends} delta={d(p.bounceRate, 'down', 'points')}
      sub={c.hardBounceRate !== null ? `Hard bounces ${fmtPct(c.hardBounceRate, 2)}` : undefined}
      tip="Hard + soft bounces + policy blocks ÷ sent. Relay throttles at a 2% and pauses at a 4% hard-bounce rate." />,
    complaintRate: <Kpi key="cpr" label="Complaint rate" value={c.complaintRate} format={(n) => fmtPct(n, 3)} reason={noSends} delta={d(p.complaintRate, 'down', 'points')}
      sub={`${fmtInt(c.complaints)} spam reports`} tip="Spam reports ÷ sent. Relay throttles at 0.08% and pauses at 0.2%, well below Gmail’s 0.3% limit." />,
    attributedRevenue: <Kpi key="ar" label="Attributed revenue" value={c.attributedRevenue} format={money} delta={d(p.attributedRevenue, 'up')}
      sub={c.attributedShareOfStore !== null ? `${fmtPct(c.attributedShareOfStore)} of store revenue · ${fmtInt(c.attributedOrders)} orders` : `${fmtInt(c.attributedOrders)} orders`}
      tip="Orders credited to a specific human click under your attribution model (the ledger). Compare models below.">
      <Sparkline values={daily.map((x) => x.attributedRevenue)} label="Attributed revenue per day" /></Kpi>,
    storeRevenue: <Kpi key="sr" label="Total store revenue" value={c.storeRevenue} format={money} delta={d(p.storeRevenue, 'up')}
      reason="Connect Shopify to see total store revenue" sub={c.storeOrders !== null ? `${fmtInt(c.storeOrders)} Shopify orders, net of refunds` : undefined}
      tip="Every non-cancelled Shopify order in the period — the source of truth attributed revenue is measured against." />,
    revenuePerRecipient: <Kpi key="rpr" label="Revenue per recipient" value={c.revenuePerRecipient} format={money} reason={noSends} delta={d(p.revenuePerRecipient, 'up')}
      tip="Attributed revenue ÷ unique profiles messaged in the period." />,
    recipients: <Kpi key="rc" label="Messaged profiles" value={c.recipients} format={fmtInt} delta={d(p.recipients, 'neutral')}
      sub={billing ? <>Billing meter this month: <strong>{fmtInt(billing.messagedProfiles)}</strong> (<Link href={`/b/${brandId}/settings/billing`}>usage</Link>)</> : undefined}
      tip="Unique profiles who were actually sent marketing email in the period. Billing counts unique messaged profiles per calendar month — never stored, suppressed or unsubscribed profiles." />,
    netGrowth: <Kpi key="ng" label="Net subscriber growth" value={c.netSubscriberGrowth} format={(n) => `${n > 0 ? '+' : ''}${fmtInt(n)}`} delta={d(p.netSubscriberGrowth, 'up')}
      sub={`${fmtInt(c.newSubscribers)} new − ${fmtInt(c.unsubscribes + c.complaints)} lost · ${fmtInt(r.subscribedNow)} subscribed now`}
      tip="Profiles that became subscribed in the period minus unsubscribes and spam complaints." />,
  };
  return <div className="grid grid-kpi">{keys.map((k) => tiles[k])}</div>;
}

// ---------- trends ----------

export function VolumeTrend({ r }: { r: DashboardReport }) {
  const labels = r.daily.map((x) => x.date);
  return <BarChart labels={labels} label={`Emails sent and delivered per day, ${r.range.from} to ${r.range.to}`} format={fmtCompact}
    series={[{ key: 'sent', label: 'Sent', color: SERIES_COLORS[0], values: r.daily.map((x) => x.sent) },
      { key: 'delivered', label: 'Delivered', color: SERIES_COLORS[1], values: r.daily.map((x) => x.delivered) }]} />;
}

export function EngagementTrend({ r }: { r: DashboardReport }) {
  const labels = r.daily.map((x) => x.date);
  return <LineChart labels={labels} label="Human opens and human clicks per day" format={fmtCompact}
    series={[{ key: 'opens', label: 'Human opens', color: SERIES_COLORS[0], values: r.daily.map((x) => x.humanOpens) },
      { key: 'clicks', label: 'Human clicks', color: SERIES_COLORS[1], values: r.daily.map((x) => x.humanClicks) }]} />;
}

export function RevenueTrend({ r }: { r: DashboardReport }) {
  const labels = r.daily.map((x) => x.date);
  const money = (n: number) => fmtMoney(n, r.currency);
  const series: Series[] = [{ key: 'attr', label: 'Attributed to email', color: SERIES_COLORS[0], values: r.daily.map((x) => x.attributedRevenue) }];
  if (r.current.storeRevenue === null && r.daily.every((x) => x.attributedRevenue === 0)) {
    return <p className="subtle">No revenue was attributed to email in this period. Connect Shopify to compare against total store revenue.</p>;
  }
  if (r.current.storeRevenue !== null) series.push({ key: 'store', label: 'Total store (Shopify)', color: SERIES_COLORS[1], values: r.daily.map((x) => x.storeRevenue) });
  return <LineChart labels={labels} label="Attributed revenue vs total store revenue per day" format={money} series={series} area={series.length === 1} />;
}

export function GrowthTrend({ r }: { r: DashboardReport }) {
  const labels = r.daily.map((x) => x.date);
  return <BarChart labels={labels} label="New subscribers and unsubscribes per day" format={fmtCompact}
    series={[{ key: 'new', label: 'New subscribers', color: SERIES_COLORS[0], values: r.daily.map((x) => x.newSubscribers) },
      { key: 'lost', label: 'Unsubscribes + complaints', color: SERIES_COLORS[1], values: r.daily.map((x) => x.unsubscribes + x.complaints) }]} />;
}

// ---------- channel split ----------

export function ChannelSplitPanel({ r }: { r: DashboardReport }) {
  const rows = r.channels.filter((c) => c.channel !== 'other' || c.sent > 0 || c.attributedRevenue > 0);
  const totalSent = rows.reduce((s, c) => s + c.sent, 0);
  const totalRev = rows.reduce((s, c) => s + c.attributedRevenue, 0);
  if (totalSent === 0 && totalRev === 0) return <p className="subtle">No campaign or flow activity in this period.</p>;
  return (
    <div className="grid grid-2">
      <div>
        <h3 className="subtle" style={{ marginBottom: 8 }}>Emails sent</h3>
        <HBarList label="Emails sent by channel" format={fmtInt} max={Math.max(1, ...rows.map((c) => c.sent))}
          items={rows.map((c) => ({ key: c.channel, label: CHANNEL[c.channel].label, value: c.sent, color: CHANNEL[c.channel].color,
            display: `${fmtInt(c.sent)}${totalSent ? ` · ${fmtPct(c.sent / totalSent)}` : ''}`,
            sub: c.sent ? `${fmtPct(c.uniqueHumanClickers / c.sent)} human click rate` : undefined }))} />
      </div>
      <div>
        <h3 className="subtle" style={{ marginBottom: 8 }}>Attributed revenue</h3>
        <HBarList label="Attributed revenue by channel" max={Math.max(1e-9, ...rows.map((c) => c.attributedRevenue))}
          items={rows.map((c) => ({ key: c.channel, label: CHANNEL[c.channel].label, value: c.attributedRevenue, color: CHANNEL[c.channel].color,
            display: `${fmtMoney(c.attributedRevenue, r.currency)}${totalRev ? ` · ${fmtPct(c.attributedRevenue / totalRev)}` : ''}`,
            sub: `${fmtInt(c.attributedOrders)} orders` }))} />
      </div>
    </div>
  );
}

// ---------- leaderboards ----------

export function Leaderboard({ brandId, kind, query, limit = 10, currency, compact }: { brandId: string; kind: 'campaigns' | 'flows'; query: Q; limit?: number; currency: string; compact?: boolean }) {
  const q = usePaged<LeaderRow>(bp(brandId, '/reports/leaderboard'), { ...query, kind, limit });
  const noun = kind === 'campaigns' ? 'campaign' : 'flow';
  if (q.error && !q.items) return <div className="card-body"><ErrorBanner error={q.error} onRetry={q.reload} title={`Couldn’t load top ${noun}s`} /></div>;
  if (!q.items) return <div className="card-body"><SkeletonRows rows={compact ? 3 : 5} /></div>;
  if (q.items.length === 0) {
    return (
      <EmptyState icon={kind === 'campaigns' ? '✉' : '⤳'} title={`No ${noun} activity in this period`}
        action={<Link className="btn btn-sm" href={`/b/${brandId}/${kind}${kind === 'campaigns' ? '/new' : ''}`}>{kind === 'campaigns' ? 'Create a campaign' : 'Browse flows'}</Link>}>
        {kind === 'campaigns' ? 'Campaigns that send or earn revenue in the selected dates are ranked here.' : 'Live flows that send or earn revenue in the selected dates are ranked here.'}
      </EmptyState>
    );
  }
  return (
    <div className={q.loading ? 'refetching' : undefined}>
      <div className="table-wrap">
        <table className="table">
          <caption>Ranked by revenue attributed under your model, then by emails sent. Click rate = unique human clickers ÷ sent.</caption>
          <thead><tr>
            <th scope="col">#</th><th scope="col">{kind === 'campaigns' ? 'Campaign' : 'Flow'}</th>
            {!compact && <th scope="col">Status</th>}
            <th scope="col" className="num">Sent</th><th scope="col" className="num">Click rate</th>
            {!compact && <th scope="col" className="num">Orders</th>}
            <th scope="col" className="num">Revenue</th>
          </tr></thead>
          <tbody>
            {q.items.map((x, i) => (
              <tr key={x.id}>
                <td className="num subtle">{i + 1}</td>
                <th scope="row" style={{ fontWeight: 500 }}><Link href={`/b/${brandId}/${kind}/${x.id}/report`}>{x.name}</Link></th>
                {!compact && <td><StatusBadge status={x.status} /></td>}
                <td className="num">{fmtInt(x.sent)}</td>
                <td className="num">{x.humanClickRate === null ? <Unavailable reason="Nothing sent in this period" /> : fmtPct(x.humanClickRate)}</td>
                {!compact && <td className="num">{fmtInt(x.attributedOrders)}</td>}
                <td className="num">{fmtMoney(x.attributedRevenue, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {q.error && <div className="card-body"><ErrorBanner error={q.error} onRetry={q.loadMore} /></div>}
      {q.hasMore && !compact && <div className="card-footer"><Button size="sm" onClick={q.loadMore} loading={q.loading}>Load more</Button></div>}
    </div>
  );
}

// ---------- why mail was not sent ----------

const FAILURE_TEXT: Record<string, string> = {
  provider_error: 'The mail provider rejected the hand-off. Relay records it as failed and never retries a message whose outcome is unknown.',
  ambiguous_after_crash: 'A worker stopped mid-hand-off. To guarantee no duplicate email, Relay marks it failed instead of re-sending.',
  unspecified: 'No structured reason was recorded.',
};
const OUTCOME_BADGE: Record<DecisionReason['outcome'], { tone: 'danger' | 'warn' | 'neutral'; label: string }> = {
  skipped: { tone: 'danger', label: 'Skipped' }, deferred: { tone: 'warn', label: 'Deferred' }, failed: { tone: 'neutral', label: 'Failed' },
};

export function DecisionsPanel({ brandId, query, top }: { brandId: string; query: Q; top?: number }) {
  const q = useApi<DecisionBreakdown>(bp(brandId, '/reports/decisions'), query);
  const b = q.data;
  if (q.error && !b) return <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load send decisions" />;
  if (!b) return <SkeletonRows rows={4} />;
  const o = b.outcomes;
  const decided = o.handedOff + o.skipped + o.deferred + o.failed + o.pending;
  if (decided === 0) return <p className="subtle">No send decisions in this period yet. Every email Relay considers — sent or not — will be explained here.</p>;
  const reasons = top ? b.reasons.slice(0, top) : b.reasons;
  const notSent = o.skipped + o.deferred + o.failed;
  return (
    <div className={['stack', q.loading ? 'refetching' : ''].join(' ')}>
      <div className="row" style={{ gap: 20 }}>
        <div><div className="subtle">Decisions</div><strong className="num">{fmtInt(decided)}</strong></div>
        <div><div className="subtle">Sent</div><strong className="num">{fmtInt(o.handedOff)}</strong></div>
        <div><div className="subtle">Skipped</div><strong className="num">{fmtInt(o.skipped)}</strong></div>
        <div><div className="subtle">Deferred</div><strong className="num">{fmtInt(o.deferred)}</strong></div>
        <div><div className="subtle">Failed</div><strong className="num">{fmtInt(o.failed)}</strong></div>
        {o.pending > 0 && <div><div className="subtle">In flight</div><strong className="num">{fmtInt(o.pending)}</strong></div>}
      </div>
      {notSent === 0 ? <p className="subtle"><span className="tone-ok" aria-hidden="true">✓ </span>Every decided email in this period was sent.</p> : (
        <HBarList label="Reasons emails were not sent" format={fmtInt} max={Math.max(...b.reasons.map((x) => x.total))} color="var(--chart-2)"
          items={reasons.map((x) => ({
            key: `${x.outcome}:${x.reason}`, value: x.total,
            display: `${fmtInt(x.total)} · ${fmtPct(x.total / decided)}`,
            label: <span className="row" style={{ gap: 6 }}><Badge tone={OUTCOME_BADGE[x.outcome].tone}>{OUTCOME_BADGE[x.outcome].label}</Badge>{humanize(x.reason)}</span>,
            sub: <>{REASONS[x.reason]?.what ?? FAILURE_TEXT[x.reason] ?? ''}{' '}
              <span className="nowrap">({[x.campaign && `campaigns ${fmtInt(x.campaign)}`, x.flow && `flows ${fmtInt(x.flow)}`, x.other && `other ${fmtInt(x.other)}`].filter(Boolean).join(' · ')})</span></>,
          }))} />
      )}
      {top && b.reasons.length > top && <p className="subtle">{b.reasons.length - top} more reason{b.reasons.length - top === 1 ? '' : 's'} in <Link href={`/b/${brandId}/reports#decisions`}>Reports</Link>.</p>}
      <p className="subtle">To see the exact checks for one person, open their profile’s <Link href={`/b/${brandId}/profiles`}>Explain</Link> view.</p>
    </div>
  );
}

// ---------- deliverability health ----------

export function HealthPanel({ brandId }: { brandId: string }) {
  const q = useApi<Deliverability>(bp(brandId, '/deliverability'), { days: 7 });
  const d = q.data;
  if (q.error && !d) return <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load deliverability" />;
  if (!d) return <SkeletonRows rows={5} />;
  const { t } = thresholdsOf(d);
  const rates = d.breaker?.rates;
  const verdict = d.breaker?.state ?? 'ok';
  const level = (rate: number | undefined, warn: number, pause: number) =>
    rate === undefined ? null : rate >= pause ? <Badge tone="danger" icon="✕">Over pause</Badge> : rate >= warn ? <Badge tone="warn" icon="▲">Warning</Badge> : <Badge tone="ok" icon="✓">OK</Badge>;
  const cap = d.capacity;
  return (
    <div className="stack">
      <div className="row-between">
        <SendStatusPill status={d.sendStatus} large href={`/b/${brandId}/deliverability`} />
        <Badge tone={verdict === 'ok' ? 'ok' : verdict === 'throttle' ? 'warn' : 'danger'} icon={verdict === 'ok' ? '✓' : verdict === 'throttle' ? '▲' : '■'}>Breaker {verdict}</Badge>
      </div>
      {d.sendStatusReason && <p className="small muted">{d.sendStatusReason}</p>}
      <ul className="health-list" aria-label="Breaker rates, last 7 days">
        <li><span>Complaint rate <span className="subtle">(pause ≥ {fmtPct(t.complaintPause, 2)})</span></span><span className="row"><span className="num">{rates ? fmtPct(rates.complaint, 3) : '—'}</span>{level(rates?.complaint, t.complaintWarn, t.complaintPause)}</span></li>
        <li><span>Hard bounce rate <span className="subtle">(pause ≥ {fmtPct(t.bouncePause)})</span></span><span className="row"><span className="num">{rates ? fmtPct(rates.bounce, 2) : '—'}</span>{level(rates?.bounce, t.bounceWarn, t.bouncePause)}</span></li>
        <li><span>Policy block rate <span className="subtle">(pause ≥ {fmtPct(t.blockPause)})</span></span><span className="row"><span className="num">{rates ? fmtPct(rates.block, 2) : '—'}</span>{level(rates?.block, t.blockPause, t.blockPause)}</span></li>
      </ul>
      {d.window && d.window.sent < t.minVolume && <p className="subtle">Only {fmtInt(d.window.sent)} sent in the 7-day window — the breaker enforces from {fmtInt(t.minVolume)}.</p>}
      {cap && (
        <div className="stack-sm">
          <div className="row-between small"><span>Today’s send capacity</span><span className="num">{fmtInt(cap.reserved)}{cap.limit !== null ? ` / ${fmtInt(cap.limit)}` : ''}</span></div>
          {cap.limit !== null && <Meter value={cap.reserved} max={cap.limit} label="Share of today’s send capacity used" tone={cap.reserved / Math.max(1, cap.limit) > 0.9 ? 'warn' : undefined} />}
        </div>
      )}
      {d.warmup && <p className="small">Warming up: day {d.warmup.day}, cap {fmtInt(d.warmup.dailyCap)}/day.</p>}
    </div>
  );
}

/** Card wrapper with a consistent loading/error state for a dashboard fetch. */
export function DashboardCard({ title, id, actions, children, pad = true }: { title: ReactNode; id?: string; actions?: ReactNode; children: ReactNode; pad?: boolean }) {
  return <Card title={title} id={id} actions={actions} pad={pad} className="scroll-mt">{children}</Card>;
}
