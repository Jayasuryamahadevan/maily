'use client';
import { useState } from 'react';
import { SegControl } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Feedback';

/**
 * Sandboxed email preview. `sandbox=""` disables scripts, forms and same-origin access,
 * so template HTML can never run code in the app.
 */
export function EmailPreview({ html, text, loading, compact }: { html: string | null; text?: string | null; loading?: boolean; compact?: boolean }) {
  const [width, setWidth] = useState<'desktop' | 'mobile'>('desktop');
  const [dark, setDark] = useState(false);
  const [view, setView] = useState<'html' | 'text'>('html');
  const px = width === 'desktop' ? 680 : 375;
  return (
    <div className="stack-sm">
      <div className="row">
        <SegControl label="Preview width" value={width} onChange={setWidth} options={[{ value: 'desktop', label: 'Desktop' }, { value: 'mobile', label: 'Mobile' }]} />
        <SegControl label="Color scheme" value={dark ? 'dark' : 'light'} onChange={(v) => setDark(v === 'dark')} options={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark (approx.)' }]} />
        {text !== undefined && <SegControl label="Version" value={view} onChange={setView} options={[{ value: 'html', label: 'HTML' }, { value: 'text', label: 'Plain text' }]} />}
      </div>
      {dark && <p className="subtle" role="note"><span aria-hidden="true">ⓘ </span>Approximation: real clients (Apple Mail, Gmail, Outlook) each apply their own dark-mode rules. This inverts colours to reveal images and text that may disappear.</p>}
      <div className="preview-frame-wrap" aria-busy={loading || undefined}>
        {html === null ? (
          <div style={{ width: px, maxWidth: '100%' }}><Skeleton height={compact ? 240 : 480} /></div>
        ) : view === 'text' && text !== undefined ? (
          <pre className="code-block" style={{ width: px, maxWidth: '100%', minHeight: 240, background: 'var(--surface)' }}>{text || '(empty plain-text version)'}</pre>
        ) : (
          <iframe
            title="Email preview"
            sandbox=""
            srcDoc={html}
            className={`preview-frame${dark ? ' preview-dark' : ''}`}
            style={{ width: px, height: compact ? 360 : 640, opacity: loading ? 0.6 : 1 }}
          />
        )}
      </div>
    </div>
  );
}
