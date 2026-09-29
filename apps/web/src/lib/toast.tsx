'use client';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

type Tone = 'ok' | 'info' | 'danger';
interface Toast { id: number; tone: Tone; message: string }
interface ToastValue { toast: (message: string, tone?: Tone) => void }

const ToastContext = createContext<ToastValue | null>(null);
const ICON: Record<Tone, string> = { ok: '✓', info: 'i', danger: '✕' };

/** Transient confirmations ("Member invited"). Announced politely; errors stay inline, not here. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const toast = useCallback((message: string, tone: Tone = 'ok') => {
    const id = next.current++;
    setItems((xs) => [...xs.slice(-3), { id, tone, message }]);
    setTimeout(() => dismiss(id), 5000);
  }, [dismiss]);
  const value = useMemo(() => ({ toast }), [toast]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`}>
            <span aria-hidden="true" className="toast-icon">{ICON[t.tone]}</span>
            <span className="grow">{t.message}</span>
            <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="Dismiss notification" onClick={() => dismiss(t.id)}>✕</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastValue {
  return useContext(ToastContext) ?? { toast: () => {} };
}
