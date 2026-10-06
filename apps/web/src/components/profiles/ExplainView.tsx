'use client';
/**
 * The flagship "why" view: every message decision (with all checks), every flow run
 * (with its step trace) and every flow-entry rejection for one profile, newest first.
 * The response is normalized in ./explain-model so this view renders what the API really returns.
 */
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { CheckList } from '@/components/ui/Checks';
import { Checkbox } from '@/components/ui/Field';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge, type Tone } from '@/components/ui/Status';
import { CopyButton } from '@/components/ui/CopyButton';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtRelative, humanize } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { failingCheck, reasonInfo, rejectionText } from './reasons';
import { normalizeExplain, type Decision, type Outcome, type Rejection, type Run, type Step } from './explain-model';

type Item =
  | { kind: 'decision'; at: string | null; d: Decision }
  | { kind: 'run'; at: string | null; r: Run }
  | { kind: 'rejection'; at: string | null; x: Rejection };

type Filter = 'all' | 'decision' | 'run' | 'rejection';

const time = (s: string | null | undefined) => { const t = s ? new Date(s).getTime() : NaN; return Number.isNaN(t) ? 0 : t; };

/** DOM id of a decision row, so other views can deep-link with `?tab=explain#message-<id>`. */
export const messageAnchor = (messageId: string) => `message-${messageId}`;

export function ExplainView({ brandId, profileId }: { brandId: string; profileId: string }) {
  const q = useApi<unknown>(bp(brandId, `/profiles/${profileId}/explain`));
  const [filter, setFilter] = useState<Filter>('all');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const data = useMemo(() => (q.data === undefined ? undefined : normalizeExplain(q.data)), [q.data]);

  const items = useMemo<Item[]>(() => {
    if (!data) return [];
    const all: Item[] = [
      ...data.decisions.map((x) => ({ kind: 'decision' as const, at: x.at, d: x })),
      ...data.runs.map((x) => ({ kind: 'run' as const, at: x.startedAt, r: x })),
      ...data.rejections.map((x) => ({ kind: 'rejection' as const, at: x.at, x })),
    ];
    return all.sort((a, b) => time(b.at) - time(a.at));
  }, [data]);

  // Deep link from the timeline / reports: scroll to and highlight one decision once it renders.
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    if (!data || typeof window === 'undefined') return;
    const id = window.location.hash.slice(1);
    if (!id.startsWith('message-')) return;
    setTarget(id);
    const el = document.getElementById(id);
    if (el) { el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true }); }
  }, [data]);

  const visible = items.filter((i) => {
    if (filter !== 'all' && i.kind !== filter) return false;
    if (!problemsOnly) return true;
    if (i.kind === 'decision') return i.d.outcome !== 'send';
    if (i.kind === 'rejection') return true;
    return i.r.status === 'failed' || i.r.steps.some((s) => s.outcome !== null && s.outcome !== 'send');
  });

  const counts = {
    all: items.length,
    decision: items.filter((i) => i.kind === 'decision').length,
    run: items.filter((i) => i.kind === 'run').length,
    rejection: items.filter((i) => i.kind === 'rejection').length,
  };
  const chips: { key: Filter; label: string }[] = [
    { key: 'all', label: 'All' }, { key: 'decision', label: 'Messages' }, { key: 'run', label: 'Flow runs' }, { key: 'rejection', label: 'Entry rejections' },
  ];

  return (
    <div className="stack">
      <div className="alert alert-info">
        <span className="alert-icon" aria-hidden="true">i</span>
        <div>
          <strong>Every send, skip and deferral is a recorded decision.</strong> This is exactly what Relay decided for this person and why —
          the checks are stored at decision time, not re-derived later. The 50 most recent messages and 20 most recent flow runs are shown.
        </div>
      </div>

      <div className="row-between">
        <div className="row" role="group" aria-label="Filter explain items">
          {chips.map((c) => (
            <button key={c.key} type="button" className={`btn btn-sm${filter === c.key ? ' btn-primary' : ''}`} aria-pressed={filter === c.key} onClick={() => setFilter(c.key)}>
              {c.label} <span className="subtle" style={{ color: 'inherit', opacity: 0.8 }}>({counts[c.key]})</span>
            </button>
          ))}
        </div>
        <Checkbox label="Only skipped / deferred / failed / rejected" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} />
      </div>

      {q.error && !data && <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load decisions" />}
      {!data && !q.error && <SkeletonRows rows={6} label="Loading decisions" />}
      {data && items.length === 0 && (
        <EmptyState icon="?" title="Nothing to explain yet">No messages have been considered for this profile, and it has not entered or been rejected from any flow.</EmptyState>
      )}
      {data && items.length > 0 && visible.length === 0 && <EmptyState icon="✓" title="Nothing matches this filter" />}
      {visible.length > 0 && (
        <ol className="timeline" aria-label="Decision history, newest first">
          {visible.map((i, idx) =>
            i.kind === 'decision' ? <DecisionItem key={`d-${i.d.messageId}-${idx}`} d={i.d} brandId={brandId} highlighted={target === messageAnchor(i.d.messageId)} />
              : i.kind === 'run' ? <RunItem key={`r-${i.r.id}`} r={i.r} brandId={brandId} />
                : <RejectionItem key={`x-${idx}`} x={i.x} brandId={brandId} />)}
        </ol>
      )}
    </div>
  );
}

export const OUTCOME: Record<Outcome, { label: string; icon: string; tone: Tone; dot: string }> = {
  send: { label: 'SENT', icon: '✓', tone: 'ok', dot: 'ok' },
  skip: { label: 'SKIPPED', icon: '⊘', tone: 'danger', dot: 'danger' },
  defer: { label: 'DEFERRED', icon: '◷', tone: 'warn', dot: 'warn' },
  failed: { label: 'FAILED', icon: '✕', tone: 'danger', dot: 'danger' },
  pending: { label: 'IN FLIGHT', icon: '…', tone: 'info', dot: 'info' },
};

function sourceTitle(d: Decision): string {
  const s = d.source;
  if (s.type === 'flow') return [s.name ?? 'Flow', s.nodeId].filter(Boolean).join(' › ');
  if (s.type === 'campaign') return s.name ? `Campaign: ${s.name}` : 'Campaign';
  return d.subject ? `Test send: ${d.subject}` : 'Test send';
}

function sourceHref(d: Decision, brandId: string): string | null {
  if (!d.source.id) return null;
  return d.source.type === 'flow' ? `/b/${brandId}/flows/${d.source.id}` : d.source.type === 'campaign' ? `/b/${brandId}/campaigns/${d.source.id}` : null;
}

function Time({ at }: { at: string | null | undefined }) {
  if (!at) return <span className="tl-time subtle">time not recorded</span>;
  return <time className="tl-time" dateTime={at} title={fmtDateTime(at)}>{fmtRelative(at)} · {fmtDateTime(at)}</time>;
}

const FAILED_TEXT = 'The message passed every check but the email provider did not accept it, or the result was ambiguous. Ambiguous sends are never retried, so the person can’t receive a duplicate.';

function DecisionItem({ d, brandId, highlighted }: { d: Decision; brandId: string; highlighted: boolean }) {
  const o = OUTCOME[d.outcome];
  const failed = failingCheck(d.checks);
  const reason = d.reason ?? (failed?.name ?? null);
  const info = reasonInfo(reason);
  const detail = failed?.detail;
  const href = sourceHref(d, brandId);
  const problem = d.outcome === 'skip' || d.outcome === 'defer' || d.outcome === 'failed';
  return (
    <li className="tl-item" id={d.messageId ? messageAnchor(d.messageId) : undefined} tabIndex={-1}
      style={highlighted ? { outline: '2px solid var(--accent)', outlineOffset: 4, borderRadius: 6 } : undefined}>
      <span className={`tl-dot ${o.dot}`} aria-hidden="true">{o.icon}</span>
      <div className="tl-head">
        <span className="tl-title">
          {href ? <Link href={href}>{sourceTitle(d)}</Link> : sourceTitle(d)}
          {' — '}{o.label}{problem && reason ? `: ${humanize(reason)}` : ''}
          {d.outcome === 'defer' && d.until ? ` until ${fmtDateTime(d.until)}` : ''}
        </span>
        <Badge tone={o.tone} icon={o.icon}>{o.label}</Badge>
        {d.status && d.outcome === 'send' && d.status !== 'sent' && <StatusBadge status={d.status} label={`Delivery: ${humanize(d.status)}`} />}
        <Time at={d.at} />
      </div>
      <div className="tl-body stack-sm">
        {d.subject && d.source.type !== 'test' && <div className="subtle">Subject: “{d.subject}”</div>}
        {problem && (
          <div className="card-subtle stack-sm" style={{ gap: 4 }}>
            <div>
              {detail && <strong>({detail}) </strong>}
              {d.outcome === 'failed'
                ? (reason ? <>{FAILED_TEXT} <span className="subtle">Provider detail: {reason}</span></> : FAILED_TEXT)
                : info?.what ?? `Relay did not send because the “${humanize(reason ?? 'unknown')}” check did not pass.`}
            </div>
            {info?.fix && <div className="small"><strong>How to fix:</strong> {info.fix(brandId)}</div>}
          </div>
        )}
        {d.outcome === 'pending' && <div className="small muted">The worker has claimed this message and not finished deciding or sending yet.</div>}
        <details className="disclosure" open={problem}>
          <summary className="small">All {d.checks.length} checks, in the order they ran</summary>
          <CheckList checks={d.checks} label={`Checks for ${sourceTitle(d)}`} />
          {d.messageId && (
            <div className="row small subtle mt-2" style={{ gap: 6 }}>
              Message ID <code className="break">{d.messageId}</code><CopyButton text={d.messageId} label="Copy ID" />
            </div>
          )}
        </details>
      </div>
    </li>
  );
}

const STEP_ICON: Record<Step['kind'], string> = {
  enter: '→', send: '✉', wait: '◷', wait_event: '⧗', goto: '↳', update: '✎', exit: '⇥', event: '⚡', hold: '❚❚', other: '•',
};

function stepLabel(s: Step): string {
  if (s.note) return s.note;
  switch (s.kind) {
    case 'send': return s.outcome ? `Email ${OUTCOME[s.outcome].label.toLowerCase()}${s.reason ? `: ${humanize(s.reason)}` : ''}` : 'Send email';
    case 'update': return 'Updated profile';
    case 'goto': return 'Moved on';
    case 'exit': return 'Exited';
    default: return humanize(s.action);
  }
}

function RunItem({ r, brandId }: { r: Run; brandId: string }) {
  const bad = r.steps.some((s) => s.outcome === 'skip' || s.outcome === 'failed');
  const tone = r.status === 'failed' ? 'danger' : bad ? 'warn' : r.status === 'completed' ? 'ok' : 'info';
  const ended = r.finishedAt;
  return (
    <li className="tl-item">
      <span className={`tl-dot ${tone}`} aria-hidden="true">⤳</span>
      <div className="tl-head">
        <span className="tl-title"><Link href={`/b/${brandId}/flows/${r.flowId}`}>{r.flowName ?? 'Flow'}</Link> — run {humanize(r.status).toLowerCase()}</span>
        <StatusBadge status={r.status} />
        {r.holdout && <Badge tone="accent" icon="◌" title="Held out: no emails sent by design, for lift measurement">Holdout</Badge>}
        {r.flowVersion !== null && <span className="subtle">v{r.flowVersion}</span>}
        <Time at={r.startedAt} />
      </div>
      <div className="tl-body stack-sm">
        <div className="subtle">
          Entered {fmtDateTime(r.startedAt)}
          {ended ? ` · ended ${fmtDateTime(ended)}` : r.nextRunAt ? ` · next step ${fmtDateTime(r.nextRunAt)}` : ''}
          {r.exitReason ? ` · exit reason: ${humanize(r.exitReason)}` : ''}
          {r.currentNode && !ended ? ` · at step ${r.currentNode}` : ''}
        </div>
        {r.holdout && <div className="small muted">Held out: no emails are sent to this person in this flow by design, so the flow’s true incremental lift can be measured.</div>}
        <details className="disclosure" open={r.status === 'failed' || bad}>
          <summary className="small">Step-by-step trace ({r.steps.length} step{r.steps.length === 1 ? '' : 's'})</summary>
          {r.steps.length ? (
            <ol className="stack-sm" style={{ margin: '8px 0 0', paddingLeft: 20 }}>
              {r.steps.map((s, i) => <StepRow key={i} s={s} brandId={brandId} />)}
            </ol>
          ) : <p className="subtle">No steps recorded.</p>}
        </details>
      </div>
    </li>
  );
}

function StepRow({ s, brandId }: { s: Step; brandId: string }) {
  const info = s.outcome && s.outcome !== 'send' && s.outcome !== 'failed' ? reasonInfo(s.reason) : null;
  return (
    <li>
      <div className="row" style={{ gap: 6 }}>
        <span aria-hidden="true" style={{ width: 16, display: 'inline-block', textAlign: 'center' }}>{STEP_ICON[s.kind]}</span>
        <strong>{stepLabel(s)}</strong>
        {s.nodeId && <code>{s.nodeId}</code>}
        {s.outcome && <Badge tone={OUTCOME[s.outcome].tone} icon={OUTCOME[s.outcome].icon}>{OUTCOME[s.outcome].label}</Badge>}
        <span className="subtle">{fmtDateTime(s.at)}</span>
      </div>
      {info && (
        <div style={{ marginLeft: 22 }} className="stack-sm">
          <div className="small muted">{info.what}</div>
          {info.fix && <div className="small"><strong>How to fix:</strong> {info.fix(brandId)}</div>}
        </div>
      )}
      {s.messageId && (
        <div className="small" style={{ marginLeft: 22 }}>
          <a href={`#${messageAnchor(s.messageId)}`}>See this email’s checks</a>
        </div>
      )}
    </li>
  );
}

function RejectionItem({ x, brandId }: { x: Rejection; brandId: string }) {
  return (
    <li className="tl-item">
      <span className="tl-dot warn" aria-hidden="true">✕</span>
      <div className="tl-head">
        <span className="tl-title"><Link href={`/b/${brandId}/flows/${x.flowId}`}>{x.flowName ?? 'Flow'}</Link> — did not enter: {rejectionText(x.reason)}</span>
        <Badge tone="warn" icon="✕">Not entered</Badge>
        <Time at={x.at} />
      </div>
      {x.triggerEventId && <div className="tl-body small subtle">Trigger event <code>{x.triggerEventId}</code></div>}
    </li>
  );
}
