'use client';
import { useId, type ReactNode } from 'react';

/** Hover/focus tooltip. The trigger is focusable and linked via aria-describedby. */
export function Tooltip({ content, children, label = 'More information' }: { content: ReactNode; children?: ReactNode; label?: string }) {
  const id = useId();
  return (
    <span className="tip">
      {children ? (
        <span tabIndex={0} aria-describedby={id}>{children}</span>
      ) : (
        <button type="button" className="tip-trigger" aria-label={label} aria-describedby={id}>ⓘ</button>
      )}
      <span role="tooltip" id={id} className="tip-bubble">{content}</span>
    </span>
  );
}

export const InfoTip = ({ children, label }: { children: ReactNode; label?: string }) => <Tooltip content={children} label={label} />;

/** Renders "—" with a tooltip explaining why no number is shown. Never a fake number. */
export function Unavailable({ reason }: { reason: string }) {
  return (
    <Tooltip content={reason}>
      <span className="dash" aria-label={`Not available: ${reason}`}>—</span>
    </Tooltip>
  );
}

/** Shows `formatted` if `value` is a real number, else an explained dash. */
export function Value({ value, format, reason = 'No data for this period yet' }: { value: number | null | undefined; format: (n: number) => string; reason?: string }) {
  if (value === null || value === undefined || !Number.isFinite(value)) return <Unavailable reason={reason} />;
  return <>{format(value)}</>;
}
