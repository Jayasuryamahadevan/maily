import Link from 'next/link';
import type { ReactNode } from 'react';
import type { SendStatus } from '@/lib/types';
import { humanize } from '@/lib/format';

export type Tone = 'ok' | 'info' | 'warn' | 'danger' | 'neutral' | 'accent' | 'outline';

export function Badge({ tone = 'neutral', icon, children, title, large }: { tone?: Tone; icon?: ReactNode; children: ReactNode; title?: string; large?: boolean }) {
  return (
    <span className={`badge${tone !== 'neutral' ? ` badge-${tone}` : ''}${large ? ' badge-lg' : ''}`} title={title}>
      {icon && <span aria-hidden="true">{icon}</span>}
      {children}
    </span>
  );
}

export const SEND_STATUS: Record<SendStatus, { tone: Tone; icon: string; label: string; help: string }> = {
  active: { tone: 'ok', icon: '●', label: 'Active', help: 'Sending normally.' },
  warming: { tone: 'info', icon: '◐', label: 'Warming', help: 'New sending domain: daily volume is capped and ramps up each day.' },
  throttled: { tone: 'warn', icon: '▲', label: 'Throttled', help: 'Bounce or complaint rate crossed a warning threshold: daily volume is reduced.' },
  paused: { tone: 'danger', icon: '■', label: 'Paused', help: 'Sending stopped by the circuit breaker or an admin. See Deliverability for the evidence.' },
  under_review: { tone: 'warn', icon: '⧗', label: 'Under review', help: 'Brand is awaiting onboarding review; marketing sends are held.' },
};

export function SendStatusPill({ status, href, large }: { status: SendStatus | string | null | undefined; href?: string; large?: boolean }) {
  const s = SEND_STATUS[status as SendStatus] ?? { tone: 'neutral' as Tone, icon: '?', label: humanize(status ?? 'unknown'), help: 'Unknown status' };
  const pill = <Badge tone={s.tone} icon={s.icon} large={large} title={s.help}>{s.label}</Badge>;
  if (!href) return pill;
  return <Link href={href} className="pill-link" aria-label={`Send status: ${s.label}. ${s.help} View deliverability.`}>{pill}</Link>;
}

/** Generic status → tone mapping for campaigns, flows, domains, exports, segments… */
const STATUS_TONE: Record<string, [Tone, string]> = {
  draft: ['outline', '✎'], pending_approval: ['warn', '⧗'], scheduled: ['info', '◷'], sending: ['accent', '➤'], sent: ['ok', '✓'],
  paused: ['warn', '❚❚'], cancelled: ['neutral', '✕'], failed: ['danger', '✕'], live: ['ok', '●'], active: ['ok', '●'],
  verified: ['ok', '✓'], pending: ['warn', '⧗'], ready: ['ok', '✓'], completed: ['ok', '✓'], running: ['info', '◷'],
  evaluating: ['info', '◷'], error: ['danger', '✕'], connected: ['ok', '✓'], disconnected: ['neutral', '○'],
  healthy: ['ok', '✓'], syncing: ['info', '◷'], attention: ['warn', '▲'],
  blocked: ['danger', '■'], pass: ['ok', '✓'], info: ['info', 'i'],
  approved: ['ok', '✓'], rejected: ['danger', '✕'], waiting: ['info', '◷'], exited: ['neutral', '⇥'],
  subscribed: ['ok', '✓'], unsubscribed: ['danger', '✕'], never_subscribed: ['neutral', '○'],
  send: ['ok', '✓'], skip: ['danger', '⊘'], defer: ['warn', '◷'],
};

export function StatusBadge({ status, label }: { status: string | null | undefined; label?: string }) {
  const [tone, icon] = STATUS_TONE[status ?? ''] ?? ['neutral', '•'];
  return <Badge tone={tone} icon={icon}>{label ?? humanize(status ?? 'unknown')}</Badge>;
}

export function PassFail({ pass, children }: { pass: boolean; children?: ReactNode }) {
  return <Badge tone={pass ? 'ok' : 'danger'} icon={pass ? '✓' : '✕'}>{children ?? (pass ? 'Pass' : 'Fail')}</Badge>;
}

/** Threshold-coloured rate: text + icon, never colour alone. */
export function RateCell({ rate, warn, critical, format }: { rate: number | null | undefined; warn: number; critical: number; format: (n: number) => string }) {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return <span className="dash" title="No sends in this period">—</span>;
  if (rate >= critical) return <span className="tone-danger nowrap" title={`Critical: ≥ ${format(critical)}`}><span aria-hidden="true">✕ </span>{format(rate)}<span className="sr-only"> (critical)</span></span>;
  if (rate >= warn) return <span className="tone-warn nowrap" title={`Warning: ≥ ${format(warn)}`}><span aria-hidden="true">▲ </span>{format(rate)}<span className="sr-only"> (warning)</span></span>;
  return <span className="nowrap">{format(rate)}</span>;
}
