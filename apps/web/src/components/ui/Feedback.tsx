'use client';
import type { CSSProperties, ReactNode } from 'react';

type Tone = 'info' | 'warn' | 'danger' | 'ok';
const ICON: Record<Tone, string> = { info: 'i', warn: '!', danger: '✕', ok: '✓' };

export function Alert({ tone = 'info', title, children, actions }: { tone?: Tone; title?: ReactNode; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className={`alert alert-${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <span className="alert-icon" aria-hidden="true">{ICON[tone]}</span>
      <div className="grow stack-sm" style={{ gap: 4 }}>
        {title && <strong>{title}</strong>}
        {children && <div>{children}</div>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}

/** Inline API error. Shows the server's error.message verbatim. */
export function ErrorBanner({ error, onRetry, title = 'Something went wrong' }: { error: string | null | undefined; onRetry?: () => void; title?: string }) {
  if (!error) return null;
  return (
    <Alert tone="danger" title={title} actions={onRetry && <button className="btn btn-sm" onClick={onRetry}>Retry</button>}>
      {error}
    </Alert>
  );
}

export function Skeleton({ width = '100%', height = 14, style, className }: { width?: number | string; height?: number | string; style?: CSSProperties; className?: string }) {
  return <span className={['skeleton', className].filter(Boolean).join(' ')} style={{ display: 'block', width, height, ...style }} aria-hidden="true" />;
}

export function SkeletonRows({ rows = 5, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="stack-sm" role="status" aria-live="polite">
      <span className="sr-only">{label}…</span>
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} height={18} width={`${90 - (i % 3) * 12}%`} />)}
    </div>
  );
}

export function SkeletonCards({ count = 4, height = 92 }: { count?: number; height?: number }) {
  return (
    <div className="grid grid-kpi" role="status" aria-live="polite">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: count }, (_, i) => <div key={i} className="card card-pad"><Skeleton height={12} width="50%" /><Skeleton height={height - 50} width="70%" style={{ marginTop: 12 }} /></div>)}
    </div>
  );
}

export function EmptyState({ icon = '○', title, children, action }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon" aria-hidden="true">{icon}</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

/** Polite live region for async results ("Saved", "Preview updated", …). */
export function LiveRegion({ children, assertive }: { children?: ReactNode; assertive?: boolean }) {
  return <div aria-live={assertive ? 'assertive' : 'polite'} role="status" className="small">{children}</div>;
}

/** Standard loading/error/empty wrapper for a fetched resource. */
export function Loadable<T>({ state, children, skeleton, empty }: {
  state: { data: T | undefined; loading: boolean; error: string | null; reload: () => void };
  children: (data: T) => ReactNode;
  skeleton?: ReactNode;
  empty?: (data: T) => ReactNode | null;
}) {
  if (state.error && state.data === undefined) return <ErrorBanner error={state.error} onRetry={state.reload} />;
  if (state.data === undefined) return <>{skeleton ?? <SkeletonRows />}</>;
  const e = empty?.(state.data);
  if (e) return <>{e}</>;
  return <>{children(state.data)}</>;
}
