'use client';
import Link from 'next/link';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Variant = 'default' | 'primary' | 'danger' | 'ghost';
type Size = 'md' | 'sm';

const cls = (variant: Variant, size: Size, extra?: string) =>
  ['btn', variant !== 'default' && `btn-${variant}`, size === 'sm' && 'btn-sm', extra].filter(Boolean).join(' ');

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
}

export function Button({ variant = 'default', size = 'md', loading, disabled, className, children, type = 'button', ...rest }: ButtonProps) {
  return (
    <button type={type} className={cls(variant, size, className)} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

export function LinkButton({ href, variant = 'default', size = 'md', className, children, ...rest }:
  { href: string; variant?: Variant; size?: Size; className?: string; children: ReactNode; target?: string; rel?: string; download?: string }) {
  return <Link href={href} className={cls(variant, size, className)} {...rest}>{children}</Link>;
}
