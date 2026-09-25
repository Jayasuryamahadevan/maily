'use client';
/** Vertical timeline of flow-run steps (dry-run simulation or a real run trace). */
import { CheckList } from '@/components/ui/Checks';
import { StatusBadge } from '@/components/ui/Status';
import { fmtDateTime, humanize } from '@/lib/format';
import type { FlowDefinition, FlowTraceStep } from '@/lib/types';
import { nodeSummary, TYPE_LABEL, type NameCtx } from './graph';

function tone(s: FlowTraceStep): { cls: string; icon: string } {
  if (s.decision?.outcome === 'skip') return { cls: 'danger', icon: '⊘' };
  if (s.decision?.outcome === 'defer') return { cls: 'warn', icon: '◷' };
  if (s.kind === 'send' || s.decision?.outcome === 'send') return { cls: 'ok', icon: '✓' };
  if (s.kind === 'exit') return { cls: 'info', icon: '⇥' };
  if (s.kind === 'wait' || s.kind === 'wait_event') return { cls: 'info', icon: '◷' };
  return { cls: '', icon: '•' };
}

export function TraceTimeline({ steps, def, ctx }: { steps: FlowTraceStep[]; def?: FlowDefinition; ctx?: NameCtx }) {
  if (!steps.length) return <p className="subtle">No steps recorded.</p>;
  return (
    <ol className="timeline" aria-label="Run steps">
      {steps.map((s, i) => {
        const t = tone(s);
        const node = s.nodeId && def ? def.nodes[s.nodeId] : undefined;
        const title = node ? `${TYPE_LABEL[node.type]} · ${s.nodeId}` : s.nodeId ? `${humanize(s.nodeType ?? 'step')} · ${s.nodeId}` : humanize(s.kind);
        const outcome = s.decision ? `${s.decision.outcome === 'send' ? 'SENT' : s.decision.outcome === 'skip' ? 'SKIPPED' : 'DEFERRED'}${s.decision.reason ? `: ${s.decision.reason}` : ''}` : null;
        const failed = s.decision?.checks?.find((c) => !c.pass);
        return (
          <li key={i} className="tl-item">
            <span className={`tl-dot ${t.cls}`} aria-hidden="true">{t.icon}</span>
            <div className="tl-head">
              <span className="tl-title">{title}</span>
              <StatusBadge status={s.decision?.outcome ?? s.kind} label={humanize(s.decision?.outcome ?? s.kind)} />
              {s.at && <time className="tl-time" dateTime={s.at}>{fmtDateTime(s.at)}</time>}
            </div>
            <div className="tl-body stack-sm" style={{ gap: 4 }}>
              {node && <span className="muted small">{nodeSummary(node, ctx)}</span>}
              {outcome && <strong className={s.decision?.outcome === 'skip' ? 'tone-danger' : s.decision?.outcome === 'defer' ? 'tone-warn' : 'tone-ok'}>{outcome}{failed?.detail ? ` (${failed.detail})` : ''}</strong>}
              {s.note && <span className="small">{s.note}</span>}
              {s.until && <span className="small">Waits until {fmtDateTime(s.until)}</span>}
              {s.next !== undefined && s.kind !== 'exit' && <span className="subtle">Next: {s.next ?? 'end'}</span>}
              {s.decision?.checks && s.decision.checks.length > 0 && <CheckList checks={s.decision.checks} label={`Checks for ${s.nodeId ?? 'step'}`} />}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
