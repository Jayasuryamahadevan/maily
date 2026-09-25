'use client';
import { useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';

interface FieldShell { label: ReactNode; hint?: ReactNode; error?: string | null; className?: string; labelHidden?: boolean }

function Shell({ id, label, hint, error, className, labelHidden, children }: FieldShell & { id: string; children: ReactNode }) {
  return (
    <div className={['field', className].filter(Boolean).join(' ')}>
      <label htmlFor={id} className={labelHidden ? 'sr-only' : 'field-label'}>{label}</label>
      {children}
      {hint && <span id={`${id}-hint`} className="field-hint">{hint}</span>}
      {error && <span id={`${id}-err`} className="field-error" role="alert">{error}</span>}
    </div>
  );
}

const describedBy = (id: string, hint?: ReactNode, error?: string | null) =>
  [hint ? `${id}-hint` : null, error ? `${id}-err` : null].filter(Boolean).join(' ') || undefined;

export function TextField({ label, hint, error, className, labelHidden, inputSize, ...rest }: FieldShell & InputHTMLAttributes<HTMLInputElement> & { inputSize?: 'sm' }) {
  const auto = useId();
  const id = rest.id ?? auto;
  return (
    <Shell id={id} label={label} hint={hint} error={error} className={className} labelHidden={labelHidden}>
      <input id={id} className={`input${inputSize === 'sm' ? ' input-sm' : ''}`} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, hint, error)} {...rest} />
    </Shell>
  );
}

export function SelectField({ label, hint, error, className, labelHidden, children, inputSize, ...rest }: FieldShell & SelectHTMLAttributes<HTMLSelectElement> & { inputSize?: 'sm' }) {
  const auto = useId();
  const id = rest.id ?? auto;
  return (
    <Shell id={id} label={label} hint={hint} error={error} className={className} labelHidden={labelHidden}>
      <select id={id} className={`select${inputSize === 'sm' ? ' select-sm' : ''}`} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, hint, error)} {...rest}>
        {children}
      </select>
    </Shell>
  );
}

export function TextAreaField({ label, hint, error, className, labelHidden, code, ...rest }: FieldShell & TextareaHTMLAttributes<HTMLTextAreaElement> & { code?: boolean }) {
  const auto = useId();
  const id = rest.id ?? auto;
  return (
    <Shell id={id} label={label} hint={hint} error={error} className={className} labelHidden={labelHidden}>
      <textarea id={id} className={`textarea${code ? ' code-editor' : ''}`} spellCheck={code ? false : undefined} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, hint, error)} {...rest} />
    </Shell>
  );
}

export function Checkbox({ label, hint, className, ...rest }: { label: ReactNode; hint?: ReactNode; className?: string } & Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const auto = useId();
  const id = rest.id ?? auto;
  return (
    <div className={className}>
      <label className="check" htmlFor={id}>
        <input id={id} type="checkbox" aria-describedby={hint ? `${id}-hint` : undefined} {...rest} />
        <span>
          {label}
          {hint && <span id={`${id}-hint`} className="field-hint" style={{ display: 'block' }}>{hint}</span>}
        </span>
      </label>
    </div>
  );
}

/** Segmented toggle (radio-like buttons using aria-pressed). */
export function SegControl<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="seg-control" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}
