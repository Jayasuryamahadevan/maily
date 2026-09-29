'use client';
import Link from 'next/link';
import { useEffect } from 'react';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, ErrorBanner, SkeletonCards, SkeletonRows } from '@/components/ui/Feedback';
import { Kpi } from '@/components/ui/Kpi';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { InfoTip } from '@/components/ui/Tooltip';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime, fmtInt, fmtMoney, fmtPct, humanize, safeRatio } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { useLists, useSegments, useTemplates } from '@/lib/lookups';
import { roleAtLeast, useSession } from '@/lib/session';
import type { Campaign, CampaignReport } from '@/lib/types';
import { audienceSummary, SKIP_REASON_HELP } from './audience';
import { StatusActions } from './CampaignWizard';

const LIVE = ['scheduled', 'sending', 'paused'];

/** Status, lifecycle actions and the evidence report for a campaign that has left draft. */
export function CampaignDetail({ campaignId }: { campaignId: string }) {
  const { brandId, role, currency } = useBrand();
  const { whoami } = useSession();
  const base = `/b/${brandId}/campaigns`;
  const q = useApi<Campaign>(bp(brandId, `/campaigns/${campaignId}`));
  const report = useApi<CampaignReport>(bp(brandId, `/campaigns/${campaignId}/report`));
  const lists = useLists(brandId);
  const segments = useSegments(brandId);
  const templates = useTemplates(brandId);
  const c = q.data;
  const { reload: reloadCampaign } = q;
  const { reload: reloadReport } = report;

  // Numbers move while a send is in flight; poll gently until it settles.
  const live = !!c && LIVE.includes(c.status);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { reloadCampaign(); reloadReport(); }, 15_000);
    return () => clearInterval(t);
  }, [live, reloadCampaign, reloadReport]);

  if (q.error && !c) return <ErrorBanner error={q.error} onRetry={q.reload} />;
  if (!c) return <div className="card card-pad"><SkeletonRows rows={8} label="Loading campaign" /></div>;

  const isUser = whoami?.principal.type === 'user';
  const canAct = roleAtLeast(role, 'marketer');
  const tpl = templates.data?.data.find((t) => t.id === c.templateId);

  return (
    <>
      <PageHeader
        breadcrumbs={<Link href={base}>Campaigns</Link>}
        title={c.name}
        description={<span className="row"><StatusBadge status={c.status} />
          {c.sendAt && c.status !== 'sent' && <span className="subtle">Send at {fmtDateTime(c.sendAt)}</span>}
          {c.sentAt && <span className="subtle">Finished {fmtDateTime(c.sentAt)}</span>}</span>}
      />
      <div className="stack">
        {c.status === 'pending_approval' && !canAct && (
          <Alert tone="warn" title="Waiting for approval">Waiting for a human with send permission to approve this campaign. Nothing is sent until then.</Alert>
        )}
        {canAct && <StatusActions campaign={c} brandId={brandId} canApprove={isUser} onChange={(u) => { q.setData(u); report.reload(); }} />}
        {c.status === 'scheduled' && c.sendAt && new Date(c.sendAt).getTime() > Date.now() && (
          <Alert tone="info">Scheduled for {fmtDateTime(c.sendAt)}. The audience is snapshotted at that moment, so list and segment changes until then are included.</Alert>
        )}
        {c.status === 'paused' && <Alert tone="warn">Paused. No further messages go out until it is resumed; messages already handed to the provider cannot be recalled.</Alert>}

        <Card title="Settings">
          <dl className="kv">
            <dt>Template</dt><dd>{tpl ? <Link href={`/b/${brandId}/templates/${tpl.id}`}>{tpl.name}</Link> : c.templateId ?? '—'}</dd>
            <dt>Subject</dt><dd>{c.subject || '—'}</dd>
            <dt>Preheader</dt><dd>{c.preheader || '—'}</dd>
            <dt>From</dt><dd>{c.fromName || 'Brand default'} &lt;{c.fromEmail || 'brand default'}&gt;</dd>
            <dt>Audience</dt><dd>{audienceSummary(c.audience, lists.data?.data, segments.data?.data)}</dd>
            <dt>Smart sending</dt><dd>{c.smartSendingHours ? `${c.smartSendingHours}h` : 'Off'}</dd>
            <dt>Holdout</dt><dd>{c.holdoutPercent ? `${c.holdoutPercent}%` : 'None'}</dd>
            {c.requestedBy && <><dt>Scheduled by</dt><dd><code>{c.requestedBy}</code></dd></>}
            {c.approvedAt && <><dt>Approved</dt><dd>{fmtDateTime(c.approvedAt)}</dd></>}
            {c.sendStartedAt && <><dt>Send started</dt><dd>{fmtDateTime(c.sendStartedAt)}</dd></>}
          </dl>
        </Card>

        <ErrorBanner error={report.data ? null : report.error} onRetry={report.reload} title="Could not load the report" />
        {!report.data ? (!report.error && <SkeletonCards count={8} />) : <ReportView r={report.data} currency={report.data.currency ?? currency} status={c.status} />}
      </div>
    </>
  );
}

function ReportView({ r, currency, status }: { r: CampaignReport; currency: string; status: string }) {
  const notStarted = ['pending_approval', 'scheduled'].includes(status) && r.sent === 0;
  const reason = notStarted ? 'Not sent yet' : 'No data yet';
  const skipped = Object.entries(r.skipped).sort((a, b) => b[1] - a[1]);
  const totalSkipped = skipped.reduce((s, [, n]) => s + n, 0);
  const deliveredBase = r.delivered || r.sent;
  return (
    <>
      <div className="grid grid-kpi" aria-live="polite">
        <Kpi label="Recipients" value={r.recipients} format={fmtInt} reason={reason} tip="Profiles in the audience snapshot (excluding the holdout group). Suppressed or ineligible profiles are skipped with a reason." />
        <Kpi label="Sent" value={r.sent} format={fmtInt} reason={reason} sub={totalSkipped ? `${fmtInt(totalSkipped)} skipped` : undefined} />
        <Kpi label="Delivered" value={r.delivered} format={fmtInt} reason={reason} sub={`${fmtPct(safeRatio(r.delivered, r.sent))} of sent`} />
        <Kpi label="Human opens" value={r.humanOpens} format={fmtInt} reason={reason}
          tip="Unique messages opened by people. Apple Mail Privacy Protection and scanner opens are detected and shown separately."
          sub={`${fmtPct(safeRatio(r.humanOpens, deliveredBase))} · ${fmtInt(r.machineOpens)} machine opens excluded`} />
        <Kpi label="Human clicks" value={r.humanClicks} format={fmtInt} reason={reason}
          tip="Clicks by people. Security-scanner and link-checker clicks are detected and excluded."
          sub={`${fmtInt(r.uniqueHumanClickers)} unique clickers · ${fmtInt(r.botClicks)} bot clicks excluded`} />
        <Kpi label="Revenue attributed" value={r.revenue} format={(n) => fmtMoney(n, currency)} reason={reason} sub={`${fmtInt(r.orders)} orders`}
          tip="Orders credited to this campaign in the attribution ledger (last human click in the window). Correlation, not causation — see holdout lift for that." />
        <Kpi label="Unsubscribes" value={r.unsubscribes} format={fmtInt} reason={reason} sub={`${fmtPct(safeRatio(r.unsubscribes, deliveredBase))} of delivered`} />
        <Kpi label="Complaints" value={r.complaints} format={fmtInt} reason={reason} sub={`${fmtPct(safeRatio(r.complaints, deliveredBase), 3)} complaint rate`} />
        <Kpi label="Bounces" value={r.hardBounces + r.softBounces} format={fmtInt} reason={reason} sub={`${fmtInt(r.hardBounces)} hard · ${fmtInt(r.softBounces)} soft`}
          tip="Hard bounces are suppressed immediately; repeated soft bounces are suppressed after several attempts." />
      </div>

      <Lift r={r} />

      <div className="grid grid-2" style={{ alignItems: 'start' }}>
        <Card title={`Skipped by reason (${fmtInt(totalSkipped)})`} pad={false}>
          {skipped.length === 0 ? <p className="card-body subtle">Nobody was skipped.</p> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Reason</th><th scope="col" className="num">Profiles</th></tr></thead>
                <tbody>
                  {skipped.map(([k, n]) => (
                    <tr key={k}>
                      <th scope="row" style={{ fontWeight: 500 }}>{humanize(k)}{SKIP_REASON_HELP[k] && <div className="subtle">{SKIP_REASON_HELP[k]}</div>}</th>
                      <td className="num">{fmtInt(n)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title="Link clicks" pad={false}>
          {r.linkClicks.length === 0 ? <p className="card-body subtle">No clicks yet.</p> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">URL</th><th scope="col" className="num">Human</th><th scope="col" className="num">Bot</th></tr></thead>
                <tbody>
                  {r.linkClicks.map((l) => (
                    <tr key={l.url}>
                      <td style={{ wordBreak: 'break-all' }}>{l.url}</td>
                      <td className="num">{fmtInt(l.humanClicks)}</td>
                      <td className="num subtle">{fmtInt(l.botClicks)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}

function Lift({ r }: { r: CampaignReport }) {
  const title = <span className="row">Incremental lift (holdout)<InfoTip label="About holdout lift">A random share of the audience was deliberately not emailed. Comparing how often each group ordered during the attribution window shows the revenue this campaign actually caused, rather than orders that would have happened anyway.</InfoTip></span>;
  if (!r.holdout) {
    return <Card title={title}><p className="subtle">No holdout group, so incrementality can’t be measured for this campaign. Set a 5–10% holdout on future campaigns to see true lift.</p></Card>;
  }
  const l = r.lift;
  return (
    <Card title={title}>
      <div className="stack-sm">
        <p className="muted">Holdout group: <strong>{fmtInt(r.holdout.n)}</strong> profiles, <strong>{fmtInt(r.holdout.converted)}</strong> ordered in the window.</p>
        {!l ? (
          <Alert tone="info">Not enough data yet: both the recipient and holdout groups need at least 100 profiles, and orders are counted once sending has started.</Alert>
        ) : (
          <>
            <dl className="kv">
              <dt>Recipients’ conversion</dt><dd>{fmtPct(l.treatedRate, 2)}</dd>
              <dt>Holdout conversion</dt><dd>{fmtPct(l.holdoutRate, 2)}</dd>
              <dt>Absolute lift</dt><dd>{l.absoluteLift >= 0 ? '+' : ''}{(l.absoluteLift * 100).toFixed(2)} pts</dd>
              <dt>Relative lift</dt><dd>{l.relativeLift === null ? '—' : `${l.relativeLift >= 0 ? '+' : ''}${fmtPct(l.relativeLift)}`}</dd>
            </dl>
            {l.significant
              ? <p><Badge tone={l.absoluteLift >= 0 ? 'ok' : 'danger'}>{l.absoluteLift >= 0 ? 'Significant lift' : 'Significant negative effect'}</Badge> <span className="subtle">z = {l.z.toFixed(2)} (|z| ≥ 1.96 ≈ 95% confidence)</span></p>
              : <p><Badge tone="neutral">Not statistically significant</Badge> <span className="subtle">z = {l.z.toFixed(2)}; the difference could be chance. Larger audiences or holdouts give clearer answers.</span></p>}
          </>
        )}
      </div>
    </Card>
  );
}
