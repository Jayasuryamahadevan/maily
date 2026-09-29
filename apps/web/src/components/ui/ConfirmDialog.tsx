'use client';
import { useState, type ReactNode } from 'react';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { ErrorBanner } from './Feedback';
import { TextField } from './Field';
import { errorMessage } from '@/lib/api';

/**
 * Accessible confirmation for consequential actions (replaces window.confirm). The action runs
 * inside the dialog so its error is shown in place and the dialog stays open for a retry.
 * `typeToConfirm` requires typing a word (e.g. the brand name) for irreversible actions.
 */
export function ConfirmDialog({ open, onClose, title, children, confirmLabel = 'Confirm', tone = 'primary', onConfirm, typeToConfirm }: {
  open: boolean; onClose: () => void; title: ReactNode; children?: ReactNode; confirmLabel?: string;
  tone?: 'primary' | 'danger'; onConfirm: () => Promise<unknown>; typeToConfirm?: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const close = () => { if (pending) return; setError(null); setTyped(''); onClose(); };
  const run = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
      setTyped('');
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };
  const blocked = typeToConfirm !== undefined && typed.trim() !== typeToConfirm;
  return (
    <Dialog open={open} onClose={close} title={title}>
      <div className="stack">
        {children && <div className="stack-sm">{children}</div>}
        {typeToConfirm !== undefined && (
          <TextField label={<>Type <strong>{typeToConfirm}</strong> to confirm</>} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        )}
        <ErrorBanner error={error} title="That didn’t work" />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={close} disabled={pending}>Cancel</Button>
          <Button variant={tone} onClick={() => void run()} loading={pending} disabled={blocked} autoFocus={typeToConfirm === undefined}>{confirmLabel}</Button>
        </div>
      </div>
    </Dialog>
  );
}

interface AskOptions { title: ReactNode; body?: ReactNode; confirmLabel?: string; tone?: 'primary' | 'danger' }

/**
 * Drop-in replacement for `if (window.confirm(msg)) doIt()`: `ask({ title }, doIt)` opens an
 * accessible dialog (focus-trapped, Esc to cancel). Render `dialog` once in the component. The
 * action's own pending/error UI stays where it was.
 */
export function useConfirm(): { ask: (o: AskOptions, onYes: () => void) => void; dialog: ReactNode } {
  const [state, setState] = useState<(AskOptions & { onYes: () => void }) | null>(null);
  const dialog = (
    <Dialog open={state !== null} onClose={() => setState(null)} title={state?.title ?? ''}>
      {state && (
        <div className="stack">
          {state.body && <div className="stack-sm">{state.body}</div>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={() => setState(null)}>Cancel</Button>
            <Button variant={state.tone ?? 'primary'} autoFocus onClick={() => { const f = state.onYes; setState(null); f(); }}>{state.confirmLabel ?? 'Confirm'}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
  return { ask: (o, onYes) => setState({ ...o, onYes }), dialog };
}
