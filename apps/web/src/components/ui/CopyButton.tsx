'use client';
import { useState } from 'react';

export function CopyButton({ text, label = 'Copy', size = 'sm' }: { text: string; label?: string; size?: 'sm' | 'md' }) {
  const [copied, setCopied] = useState<null | 'ok' | 'fail'>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
    setTimeout(() => setCopied(null), 1800);
  };
  return (
    <button type="button" className={`btn${size === 'sm' ? ' btn-sm' : ''}`} onClick={copy} aria-label={`${label}: ${text.length > 40 ? text.slice(0, 40) + '…' : text}`}>
      <span aria-hidden="true">{copied === 'ok' ? '✓' : '⧉'}</span>
      <span aria-live="polite">{copied === 'ok' ? 'Copied' : copied === 'fail' ? 'Copy failed' : label}</span>
    </button>
  );
}
