'use client';
/**
 * One revenue opportunity with its evidence. Money is shown in exactly the three forms the API
 * distinguishes — value at stake (fact), planning scenario (rate + formula, never a forecast) and
 * realized revenue from live flows — so a reader can always tell which kind of number they see.
 */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, LinkButton } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { ErrorBanner } from '@/components/ui/Feedback';
import { SelectField, TextAreaField, TextField } from '@/components/ui/Field';
import { Badge, type Tone } from '@/components/ui/Status';
import { flowIdOf } from '@/components/flows/ImportFlowButton';
import { api, bp } from '@/lib/api';
import { fmtDate, fmtInt, fmtMoney } from '@/lib/format';
import { useMutation } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import type { DismissReason, Flow, FlowLibraryItem, Opportunity } from '@/lib/types';

export const CATEGORY: Record<Opportunity['category'], { label: string; tone: Tone }> = {
  revenue: { label: 'Revenue', tone: 'accent' },
  retention: { label: 'Retention', tone: 'info' },
  risk: { label: 'Deliverability risk', tone: 'warn' },
  data: { label: 'Data gap', tone: 'warn' },
};
const DISMISS_LABEL: Record<DismissReason, string> = {
  not_relevant: 'Not relevant for this brand',
  handled_elsewhere: 'Handled outside Relay',
  later: 'Snoozed',
};

function EvidenceValue({ value, unit, currency }: { value: number; unit: 'count' | 'money' | 'percent'; currency: string }) {
  if (unit === 'money') return <>{fmtMoney(value, currency)}</>;
  if (unit === 'percent') return <>{value.toLocaleString('en-US', { maximumFractionDigits: 1 })}%</>;
  return <>{fmtInt(value)}</>;
}

/** Drafts the suggested library flow (a draft only: a human with flows:activate turns it on). */
async function draftLibraryFlow(brandId: string, libraryId: string): Promise<string | undefined> {
  const lib = await api.get<FlowLibraryItem[] | { data: FlowLibraryItem[] }>(bp(brandId, '/flow-library'));
  const items = Array.isArray(lib) ? lib : lib.data;
  const item = items.find((i) => i.id === libraryId);
  if (!item) throw new Error('That flow template is no longer in the library.');
  const created = await api.post<Flow>(bp(brandId, '/flows/import'), { relayFlow: 1, name: item.name, definition: item.definition, templates: item.templates ?? [] });
  return flowIdOf(created);
}

export function OpportunityCard({ o, brandId, currency, canAct, onChanged }: {
  o: Opportunity; brandId: string; currency: string; canAct: boolean; onChanged: () => void;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState<DismissReason>('later');
  const [note, setNote] = useState('');
  const [days, setDays] = useState('30');
  const cat = CATEGORY[o.category];
  const href = (path: string) => `/b/${brandId}${path}`;

  const draft = useMutation(async () => {
    const id = await draftLibraryFlow(brandId, o.action!.libraryId!);
    toast('Draft flow created. Review it, then activate when you are ready.');
    if (id) router.push(href(`/flows/${id}`));
  });
  const dismiss = useMutation(async () => {
    await api.post(bp(brandId, `/opportunities/${o.key}/dismiss`), { reason, note: note.trim() || undefined, days: Number(days) || 30 });
    setDismissing(false);
    toast(reason === 'later' ? `Snoozed for ${days} days.` : 'Dismissed. You can restore it from the dismissed list.');
    onChanged();
  });
  const restore = useMutation(async () => {
    await api.del(bp(brandId, `/opportunities/${o.key}/dismiss`));
    toast('Restored.');
    onChanged();
  });

  const action = o.action;
  return (
    <article className="card card-pad stack-sm" aria-labelledby={`opp-${o.key}`}>
      <div className="row-between row-top">
        <div className="stack-sm grow">
          <div className="row" style={{ gap: 8 }}>
            <Badge tone={cat.tone}>{cat.label}</Badge>
            {o.state === 'covered' && <Badge tone="ok" icon="✓">Covered by a live flow</Badge>}
            {o.state === 'insufficient_data' && <Badge tone="outline">Not enough data yet</Badge>}
            {o.dismissal && <Badge tone="neutral" title={o.dismissal.note ?? undefined}>{DISMISS_LABEL[o.dismissal.reason]}{o.dismissal.until ? ` until ${fmtDate(o.dismissal.until)}` : ''}</Badge>}
          </div>
          <h3 id={`opp-${o.key}`} style={{ fontSize: 16 }}>{o.title}</h3>
          <p className="subtle">{o.summary}</p>
        </div>
        <div className="right" style={{ minWidth: 180 }}>
          {o.state === 'covered' && o.realized ? (
            <>
              <div className="kpi-value" style={{ fontSize: 22 }}>{fmtMoney(o.realized.amount, o.realized.currency)}</div>
              <div className="small subtle">realized from {fmtInt(o.realized.orders)} order{o.realized.orders === 1 ? '' : 's'} in {o.realized.windowDays} days</div>
            </>
          ) : o.estimate ? (
            <>
              <div className="kpi-value" style={{ fontSize: 22 }}>{fmtMoney(o.estimate.amount, o.estimate.currency)}<span className="small subtle"> /month</span></div>
              <div className="small subtle">planning scenario: {o.estimate.formula}</div>
            </>
          ) : o.valueAtStake ? (
            <>
              <div className="kpi-value" style={{ fontSize: 22 }}>{fmtMoney(o.valueAtStake.amount, o.valueAtStake.currency)}</div>
              <div className="small subtle">value at stake</div>
            </>
          ) : null}
        </div>
      </div>

      <details>
        <summary className="small">Evidence and how this was sized</summary>
        <dl className="kv" style={{ marginTop: 10 }}>
          {o.evidence.map((e) => (
            <div key={e.label} style={{ display: 'contents' }}>
              <dt>{e.label}</dt>
              <dd><EvidenceValue value={e.value} unit={e.unit} currency={currency} /></dd>
            </div>
          ))}
          {o.valueAtStake && (<><dt>Value at stake (fact)</dt><dd>{fmtMoney(o.valueAtStake.amount, o.valueAtStake.currency)}</dd></>)}
          {o.estimate && (<><dt>Planning scenario</dt><dd>{o.estimate.basis}: {o.estimate.formula} = {fmtMoney(o.estimate.amount, o.estimate.currency)}. Not a forecast; replaced by measured results once a flow covers this.</dd></>)}
          {o.coveredBy.length > 0 && (<><dt>Covered by</dt><dd>{o.coveredBy.map((f, i) => <span key={f.id}>{i > 0 && ', '}<Link href={href(`/flows/${f.id}/report`)}>{f.name}</Link></span>)}</dd></>)}
          {o.dismissal && (<><dt>Dismissed</dt><dd>{DISMISS_LABEL[o.dismissal.reason]} by {o.dismissal.dismissedBy} on {fmtDate(o.dismissal.dismissedAt)}{o.dismissal.note ? ` — “${o.dismissal.note}”` : ''}</dd></>)}
        </dl>
      </details>

      <ErrorBanner error={draft.error ?? dismiss.error ?? restore.error} title="That didn’t work" />
      {(action || canAct) && (
        <div className="row">
          {action && !o.dismissal && o.state !== 'covered' && (
            action.kind === 'install_flow' && action.libraryId && canAct
              ? <Button variant={o.state === 'open' ? 'primary' : 'default'} size="sm" loading={draft.pending} onClick={() => void draft.run()}>{action.label}</Button>
              : action.kind !== 'install_flow' ? <LinkButton size="sm" variant={o.state === 'open' ? 'primary' : 'default'} href={href(action.href)}>{action.label}</LinkButton> : null
          )}
          {canAct && o.key !== 'tracking_gap' && (o.dismissal
            ? <Button size="sm" variant="ghost" loading={restore.pending} onClick={() => void restore.run()}>Restore</Button>
            : o.state !== 'covered' && <Button size="sm" variant="ghost" onClick={() => { dismiss.reset(); setDismissing(true); }}>Dismiss…</Button>)}
        </div>
      )}

      <Dialog open={dismissing} onClose={() => setDismissing(false)} title={`Dismiss “${o.title}”`}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void dismiss.run(); }}>
          <p className="subtle">Dismissing only hides this advice for the brand. It changes nothing about sending, and it is recorded in the audit log.</p>
          <SelectField label="Reason" value={reason} onChange={(e) => setReason(e.target.value as DismissReason)}>
            <option value="later">Not now — snooze it</option>
            <option value="handled_elsewhere">We handle this outside Relay</option>
            <option value="not_relevant">Not relevant for this brand</option>
          </SelectField>
          {reason === 'later' && <TextField label="Snooze for (days)" type="number" min={1} max={180} value={days} onChange={(e) => setDays(e.target.value)} />}
          <TextAreaField label="Note (optional)" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
          <ErrorBanner error={dismiss.error} />
          <div className="row"><Button type="submit" variant="primary" loading={dismiss.pending}>Dismiss</Button><Button onClick={() => setDismissing(false)}>Cancel</Button></div>
        </form>
      </Dialog>
    </article>
  );
}
