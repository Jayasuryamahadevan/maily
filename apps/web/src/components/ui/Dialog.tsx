'use client';
import { useEffect, useRef, type ReactNode } from 'react';

/** Modal built on native <dialog> (focus trap + Esc handled by the browser). */
export function Dialog({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="dialog-title" style={wide ? { width: 'min(860px, calc(100vw - 24px))' } : undefined}>
      <div className="dialog-head">
        <h2 id="dialog-title" style={{ fontSize: 16 }}>{title}</h2>
        <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}>✕</button>
      </div>
      <div className="dialog-body">{open && children}</div>
    </dialog>
  );
}
