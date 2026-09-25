'use client';
import { Checkbox, SelectField, TextAreaField, TextField } from '@/components/ui/Field';
import { Alert } from '@/components/ui/Feedback';
import { CopyButton } from '@/components/ui/CopyButton';
import type { List } from '@/lib/types';

export interface FormDraft { name: string; listId: string; doubleOptIn: boolean; consentText: string; successMessage: string }

export const DEFAULT_CONSENT = 'Yes, email me news and offers. I can unsubscribe at any time.';

export function FormFields({ draft, onChange, lists, listsError }: { draft: FormDraft; onChange: (d: FormDraft) => void; lists: List[] | undefined; listsError?: string | null }) {
  const set = <K extends keyof FormDraft>(k: K, v: FormDraft[K]) => onChange({ ...draft, [k]: v });
  return (
    <div className="stack">
      <TextField label="Form name" required value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder="Footer signup" />
      <SelectField label="Add signups to list" value={draft.listId} onChange={(e) => set('listId', e.target.value)}
        hint={listsError ? `Could not load lists: ${listsError}` : 'Optional. Signups always become profiles; a list makes them easy to target.'}>
        <option value="">No list</option>
        {lists?.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
      </SelectField>
      <Checkbox
        label={<strong>Require double opt-in (recommended)</strong>}
        hint="Sends a confirmation email first. Stops bots and typo’d addresses from becoming subscribed — and billable — profiles."
        checked={draft.doubleOptIn}
        onChange={(e) => set('doubleOptIn', e.target.checked)}
      />
      {!draft.doubleOptIn && (
        <Alert tone="warn" title="Double opt-in is off">
          Unconfirmed signups will be subscribed immediately. Bot signups and mistyped addresses raise bounce and complaint rates, which can throttle or pause your sending.
        </Alert>
      )}
      <TextAreaField label="Consent text" rows={2} value={draft.consentText} onChange={(e) => set('consentText', e.target.value)} hint="Shown next to the submit button and stored as consent evidence on each profile." />
      <TextField label="Success message" value={draft.successMessage} onChange={(e) => set('successMessage', e.target.value)} placeholder={draft.doubleOptIn ? 'Check your inbox to confirm.' : 'Thanks for subscribing!'} />
    </div>
  );
}

export function apiOrigin(): string {
  const env = process.env.NEXT_PUBLIC_API_PUBLIC_URL;
  if (env) return env.replace(/\/$/, '');
  if (typeof window !== 'undefined') return `${window.location.origin}/api`;
  return '/api';
}

export function EmbedSnippet({ formId }: { formId: string }) {
  const snippet = `<script src="${apiOrigin()}/v1/forms/${formId}/embed.js" async></script>`;
  return (
    <div className="stack-sm">
      <div className="row-between">
        <span className="field-label" id={`embed-${formId}`}>Embed snippet</span>
        <CopyButton text={snippet} label="Copy snippet" />
      </div>
      <pre className="code-block" aria-labelledby={`embed-${formId}`}>{snippet}</pre>
      <p className="field-hint">
        Paste into your Shopify theme where the form should appear. The URL uses <code>NEXT_PUBLIC_API_PUBLIC_URL</code> when configured,
        otherwise this app’s <code>/api</code> proxy — make sure it is publicly reachable from your storefront.
      </p>
    </div>
  );
}

export function BotDefenses() {
  return (
    <ul className="list-disc small muted">
      <li><strong>Honeypot field</strong> — an invisible input humans never fill; bots do.</li>
      <li><strong>Signed timing token</strong> — a submit must arrive ≥ 3 seconds and ≤ 2 hours after the form loaded.</li>
      <li><strong>Rate limits</strong> per IP address on the public endpoints.</li>
      <li><strong>Double opt-in</strong> (when on) — only confirmed addresses become subscribed.</li>
    </ul>
  );
}
