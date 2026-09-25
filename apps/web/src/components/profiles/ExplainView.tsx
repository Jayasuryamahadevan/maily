'use client';
/**
 * The flagship "why" view: every message decision (with all checks), every flow run
 * (with its step trace) and every flow-entry rejection for one profile, newest first.
 */
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { CheckList } from '@/components/ui/Checks';
import { Checkbox } from '@/components/ui/Field';
import { EmptyState, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { bp } from '@/lib/api';
import { fmtDateTime, fmtRelative, humanize } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import type { EntryRejection, ExplainResponse, FlowRunTrace, FlowTraceStep, MessageDecision } from '@/lib/types';
import { failingCheck, reasonInfo, rejectionText } from './reasons';

type Item =
  | { kind: 'decision'; at: string; d: MessageDecision }
  | { kind: 'run'; at: string; r: FlowRunTrace }
  | { kind: 'rejection'; at: string; x: EntryRejection };

type Filter = 'all' | 'decision' | 'run' | 'rejection';

const time = (s: string | null | undefined) => { const t = s ? new Date(s).getTime() : NaN; return Number.isNaN(t) ? 0 : t; };

export function ExplainView({ brandId, profileId }: { brandId: string; profileId: string }) {
  const q = useApi<ExplainResponse>(bp(brandId, `/profiles/${profileId}/explain`));
  const [filter, setFilter] = useState<Filter>('all');
  const [problemsOnly, setProblemsOnly] = useState(false);

  const items = useMemo<Item[]>(() => {
    const d = q.data;
    if (!d) return [];
    const all: Item[] = [
      ...(d.decisions ?? []).map((x) => ({ kind: 'decision' as const, at: x.at, d: x })),
      ...(d.flowRuns ?? []).map((x) => ({ kind: 'run' as const, at: x.enteredAt, r: x })),
      ...(d.entryRejections ?? []).map((x) => ({ kind: 'rejection' as const, at: x.at, x })),
    ];
    return all.sort((a, b) => time(b.at) - time(a.at));
  }, [q.data]);

  const visible = items.filter((i) => {
    if (filter !== 'all' && i.kind !== filter) return false;
    if (!problemsOnly) return true;
    if (i.kind === 'decision') return i.d.outcome !== 'send';
    if (i.kind === 'rejection') return true;
    return i.r.steps?.some((s) => s.decision && s.decision.outcome !== 'send') ?? false;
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
          the checks are stored at decision time, not re-derived later.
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
        <Checkbox label="Only skipped / deferred / rejected" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} />
      </div>

      {q.error && !q.data && <ErrorBanner error={q.error} onRetry={q.reload} />}
      {!q.data && !q.error && <SkeletonRows rows={6} label="Loading decisions" />}
      {q.data && items.length === 0 && (
        <EmptyState icon="?" title="Nothing to explain yet">No messages have been considered for this profile, and it has not entered or been rejected from any flow.</EmptyState>
      )}
      {q.data && items.length > 0 && visible.length === 0 && <EmptyState icon="✓" title="Nothing matches this filter" />}
      {visible.length > 0 && (
        <ol className="timeline" aria-label="Decision history, newest first">
          {visible.map((i, idx) =>
            i.kind === 'decision' ? <DecisionItem key={`d-${i.d.messageId}-${idx}`} d={i.d} brandId={brandId} />
              : i.kind === 'run' ? <RunItem key={`r-${i.r.id}`} r={i.r} brandId={brandId} />
                : <RejectionItem key={`x-${idx}`} x={i.x} brandId={brandId} />)}
        </ol>
      )}
    </div>
  );
}

function sourceTitle(d: MessageDecision): string {
  const s = d.source;
  if (!s) return d.subject ?? 'Message';
  if (s.type === 'flow') return [s.name ?? 'Flow', s.nodeLabel ?? s.nodeId].filter(Boolean).join(' › ');
  return s.name ? `Campaign: ${s.name}` : 'Campaign';
}

const OUTCOME = {
  send: { label: 'SENT', icon: '✓', tone: 'ok' as const, dot: 'ok' },
  skip: { label: 'SKIPPED', icon: '⊘', tone: 'danger' as const, dot: 'danger' },
  defer: { label: 'DEFERRED', icon: '◷', tone: 'warn' as const, dot: 'warn' },
};

function Time({ at }: { at: string | null | undefined }) {
  return <time className="tl-time" dateTime={at ?? undefined} title={fmtDateTime(at)}>{fmtRelative(at)} · {fmtDateTime(at)}</time>;
}

function DecisionItem({ d, brandId }: { d: MessageDecision; brandId: string }) {
  const o = OUTCOME[d.outcome] ?? OUTCOME.skip;
  const failed = failingCheck(d.checks);
  const reason = d.reason ?? (failed?.name ?? null);
  const info = reasonInfo(reason);
  const detail = failed?.detail;
  const href = d.source ? (d.source.type === 'flow' ? `/b/${brandId}/flows/${d.source.id}` : `/b/${brandId}/campaigns/${d.source.id}`) : null;
  return (
    <li className="tl-item">
      <span className={`tl-dot ${o.dot}`} aria-hidden="true">{o.icon}</span>
      <div className="tl-head">
        <span className="tl-title">
          {href ? <Link href={href}>{sourceTitle(d)}</Link> : sourceTitle(d)}
          {' — '}{o.label}{d.outcome !== 'send' && reason ? `: ${reason}` : ''}
          {d.outcome === 'defer' && d.until ? ` until ${fmtDateTime(d.until)}` : ''}
        </span>
        <Badge tone={o.tone} icon={o.icon}>{o.label}</Badge>
        {d.deliveryStatus && <StatusBadge status={d.deliveryStatus} />}
        <Time at={d.at} />
      </div>
      <div className="tl-body stack-sm">
        {d.subject && d.source && <div className="subtle">Subject: “{d.subject}”</div>}
        {d.outcome !== 'send' && (
          <div className="card-subtle stack-sm" style={{ gap: 4 }}>
            <div>{detail && <strong>({detail}) </strong>}{info?.what ?? `Relay did not send because the “${humanize(reason)}” check did not pass.`}</div>
            {info?.fix && <div className="small"><strong>How to fix:</strong> {info.fix(brandId)}</div>}
          </div>
        )}
        <details className="disclosure" open={d.outcome !== 'send'}>
          <summary className="small">All {d.checks?.length ?? 0} checks, in the order they ran</summary>
          <CheckList checks={d.checks} label={`Checks for ${sourceTitle(d)}`} />
        </details>
      </div>
    </li>
  );
}

const STEP_ICON: Record<string, string> = {
  enter: '→', send: '✉', wait: '◷', wait_event: '⧗', goto: '↳', update: '✎', exit: '⇥', holdout: '◌', skip: '⊘',
};

function stepLabel(s: FlowTraceStep): string {
  switch (s.kind) {
    case 'wait': return `Waiting${s.until ? ` until ${fmtDateTime(s.until)}` : ''}`;
    case 'wait_event': return `Waiting for event${s.until ? ` (timeout ${fmtDateTime(s.until)})` : ''}`;
    case 'send': return s.decision ? `Email ${OUTCOME[s.decision.outcome]?.label.toLowerCase() ?? s.decision.outcome}${s.decision.reason ? `: ${s.decision.reason}` : ''}` : 'Send email';
    case 'update': return 'Updated profile';
    case 'goto': return 'Moved on';
    case 'exit': return 'Exited';
    default: return humanize(s.kind);
  }
}

function RunItem({ r, brandId }: { r: FlowRunTrace; brandId: string }) {
  const bad = r.steps?.some((s) => s.decision && s.decision.outcome === 'skip');
  const tone = r.status === 'failed' ? 'danger' : bad ? 'warn' : r.status === 'completed' ? 'ok' : 'info';
  return (
    <li className="tl-item">
      <span className={`tl-dot ${tone}`} aria-hidden="true">⤳</span>
      <div className="tl-head">
        <span className="tl-title"><Link href={`/b/${brandId}/flows/${r.flowId}`}>{r.flowName ?? 'Flow'}</Link> — run {humanize(r.status).toLowerCase()}</span>
        <StatusBadge status={r.status} />
        {r.holdout && <Badge tone="accent" icon="◌" title="Held out: no emails sent by design, for lift measurement">Holdout</Badge>}
        {r.flowVersion !== undefined && <span className="subtle">v{r.flowVersion}</span>}
        <Time at={r.enteredAt} />
      </div>
      <div className="tl-body stack-sm">
        <div className="subtle">
          Entered {fmtDateTime(r.enteredAt)}
          {r.endedAt ? ` · ended ${fmtDateTime(r.endedAt)}` : r.nextRunAt ? ` · next step ${fmtDateTime(r.nextRunAt)}` : ''}
          {r.exitReason ? ` · exit reason: ${humanize(r.exitReason)}` : ''}
          {r.currentNode && !r.endedAt ? ` · at node ${r.currentNode}` : ''}
        </div>
        {r.holdout && <div className="small muted">Held out: no emails are sent to this person in this flow by design, so the flow’s true incremental lift can be measured.</div>}
        <details className="disclosure" open>
          <summary className="small">Step-by-step trace ({r.steps?.length ?? 0} steps)</summary>
          {r.steps?.length ? (
            <ol className="stack-sm" style={{ margin: '8px 0 0', paddingLeft: 20 }}>
              {r.steps.map((s, i) => <StepRow key={i} s={s} brandId={brandId} />)}
            </ol>
          ) : <p className="subtle">No steps recorded.</p>}
        </details>
      </div>
    </li>
  );
}

export function StepRow({ s, brandId }: { s: FlowTraceStep; brandId: string }) {
  const failed = s.decision ? failingCheck(s.decision.checks) : null;
  const info = s.decision && s.decision.outcome !== 'send' ? reasonInfo(s.decision.reason ?? failed?.name) : null;
  return (
    <li>
      <div className="row" style={{ gap: 6 }}>
        <span aria-hidden="true" style={{ width: 16, display: 'inline-block', textAlign: 'center' }}>{STEP_ICON[s.kind] ?? '•'}</span>
        <strong>{stepLabel(s)}</strong>
        {s.nodeId && <code>{s.nodeId}</code>}
        {s.nodeType && <span className="subtle">{humanize(s.nodeType)}</span>}
        {s.decision && <Badge tone={OUTCOME[s.decision.outcome]?.tone ?? 'neutral'} icon={OUTCOME[s.decision.outcome]?.icon}>{OUTCOME[s.decision.outcome]?.label ?? s.decision.outcome}</Badge>}
        <span className="subtle">{fmtDateTime(s.at)}</span>
      </div>
      {(s.note || s.next !== undefined) && (
        <div className="small muted" style={{ marginLeft: 22 }}>
          {s.note}{s.next !== undefined && s.kind === 'goto' ? `${s.note ? ' → ' : '→ '}${s.next ?? 'end of flow'}` : ''}
        </div>
      )}
      {s.decision && (
        <div style={{ marginLeft: 22 }} className="stack-sm">
          {failed?.detail && <div className="small"><strong>({failed.detail})</strong> {info?.what}</div>}
          {info?.fix && <div className="small"><strong>How to fix:</strong> {info.fix(brandId)}</div>}
          {s.decision.checks && s.decision.checks.length > 0 && <CheckList checks={s.decision.checks} label="Send checks" />}
        </div>
      )}
      {s.messageId && !s.decision && <div className="subtle" style={{ marginLeft: 22 }}>Message {s.messageId}</div>}
    </li>
  );
}

function RejectionItem({ x, brandId }: { x: EntryRejection; brandId: string }) {
  return (
    <li className="tl-item">
      <span className="tl-dot warn" aria-hidden="true">✕</span>
      <div className="tl-head">
        <span className="tl-title"><Link href={`/b/${brandId}/flows/${x.flowId}`}>{x.flowName ?? 'Flow'}</Link> — did not enter: {rejectionText(x.reason)}</span>
        <Badge tone="warn" icon="✕">Not entered</Badge>
        <Time at={x.at} />
      </div>
      {x.detail && <div className="tl-body small muted">{x.detail}</div>}
    </li>
  );
}
