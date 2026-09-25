'use client';
/** Trigger and entry-rule forms for the flow editor. */
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Alert } from '@/components/ui/Feedback';
import { Checkbox, SelectField, TextField } from '@/components/ui/Field';
import { InfoTip } from '@/components/ui/Tooltip';
import { EMPTY_SEGMENT, PropertyFilters, SegmentBuilder } from '@/components/segments/SegmentBuilder';
import type { FlowDefinition, FlowTrigger, ReentryPolicy } from '@/lib/types';
import type { FormCtx } from './NodeForms';

export function TriggerCard({ def, onChange, ctx }: { def: FlowDefinition; onChange: (d: FlowDefinition) => void; ctx: FormCtx }) {
  const t = def.trigger;
  const set = (trigger: FlowTrigger) => onChange({ ...def, trigger });
  const setType = (type: FlowTrigger['type']) => {
    if (type === t.type) return;
    if (type === 'event') set({ type, metric: 'Started Checkout' });
    else if (type === 'segment_entered') set({ type, segmentId: ctx.segments[0]?.id ?? '' });
    else if (type === 'list_joined') set({ type, listId: ctx.lists[0]?.id ?? '' });
    else set({ type: 'api' });
  };
  return (
    <Card title="Trigger" id="trigger">
      <div className="stack-sm">
        <SelectField label="Start this flow when…" value={t.type} onChange={(e) => setType(e.target.value as FlowTrigger['type'])}>
          <option value="event">Someone does an event (e.g. Started Checkout)</option>
          <option value="segment_entered">Someone enters a segment</option>
          <option value="list_joined">Someone joins a list</option>
          <option value="api">Triggered via the API</option>
        </SelectField>
        {t.type === 'event' && (
          <>
            <TextField label="Event (metric)" list={ctx.metricsListId} value={t.metric} error={!t.metric.trim() ? 'Enter a metric' : undefined}
              onChange={(e) => set({ ...t, metric: e.target.value })} />
            <PropertyFilters where={t.where ?? []} onChange={(w) => set({ ...t, where: w.length ? w : undefined })} />
          </>
        )}
        {t.type === 'segment_entered' && (
          <SelectField label="Segment" value={t.segmentId} error={!t.segmentId ? 'Choose a segment' : undefined} onChange={(e) => set({ ...t, segmentId: e.target.value })}>
            <option value="">Choose…</option>
            {ctx.segments.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </SelectField>
        )}
        {t.type === 'list_joined' && (
          <SelectField label="List" value={t.listId} error={!t.listId ? 'Choose a list' : undefined} onChange={(e) => set({ ...t, listId: e.target.value })}>
            <option value="">Choose…</option>
            {ctx.lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </SelectField>
        )}
        {t.type === 'api' && <p className="subtle">Start runs with the API (scoped key). Useful for custom back-office events.</p>}
      </div>
    </Card>
  );
}

export function EntryRulesCard({ def, onChange, ctx }: { def: FlowDefinition; onChange: (d: FlowDefinition) => void; ctx: FormCtx }) {
  const setReentry = (reentry: ReentryPolicy) => onChange({ ...def, reentry });
  const exitOn = def.exitOn ?? [];
  const setExit = (x: NonNullable<FlowDefinition['exitOn']>) => onChange({ ...def, exitOn: x.length ? x : undefined });
  const hp = def.holdoutPercent ?? 0;
  return (
    <Card title="Entry & exit rules" id="entry">
      <div className="stack">
        <div className="stack-sm">
          <Checkbox label="Only profiles matching a condition may enter" checked={!!def.profileFilter}
            hint="Checked at entry and re-checked before every email."
            onChange={(e) => onChange({ ...def, profileFilter: e.target.checked ? EMPTY_SEGMENT : undefined })} />
          {def.profileFilter && <SegmentBuilder label="Profile filter" value={def.profileFilter} lists={ctx.lists} segments={ctx.segments} onChange={(g) => onChange({ ...def, profileFilter: g })} />}
        </div>

        <fieldset className="stack-sm">
          <legend>Re-entry</legend>
          <SelectField label="Can a profile enter again?" value={def.reentry.mode}
            onChange={(e) => {
              const mode = e.target.value as ReentryPolicy['mode'];
              setReentry(mode === 'window' ? { mode, windowHours: def.reentry.windowHours ?? 168 } : { mode });
            }}>
            <option value="once">Once ever</option>
            <option value="window">At most once per time window</option>
            <option value="always">Every time the trigger fires</option>
          </SelectField>
          {def.reentry.mode === 'window' && (
            <TextField label="Window (hours)" type="number" min={1} value={def.reentry.windowHours ?? ''} style={{ maxWidth: 160 }}
              hint={def.reentry.windowHours ? `≈ ${(def.reentry.windowHours / 24).toFixed(1)} days` : undefined}
              error={!(Number(def.reentry.windowHours) > 0) ? 'Must be greater than 0' : undefined}
              onChange={(e) => setReentry({ mode: 'window', windowHours: Number(e.target.value) })} />
          )}
          {def.reentry.mode === 'always' && <Alert tone="warn">Every trigger starts a new run. With frequent events (e.g. Viewed Product) this can send the same email many times — smart sending is the only guard.</Alert>}
        </fieldset>

        <fieldset className="stack-sm">
          <legend>Exit when… <InfoTip>Any of these events ends active runs immediately, e.g. “Placed Order” ends an abandoned-cart flow so nobody gets a reminder after buying.</InfoTip></legend>
          {exitOn.length === 0 && <p className="subtle">No exit events. Runs continue until they reach the end.</p>}
          {exitOn.map((x, i) => (
            <div key={i} className="card-subtle stack-sm">
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <TextField label="Event" inputSize="sm" list={ctx.metricsListId} value={x.metric} error={!x.metric.trim() ? 'Enter a metric' : undefined}
                  onChange={(e) => setExit(exitOn.map((y, j) => (j === i ? { ...y, metric: e.target.value } : y)))} />
                <Button size="sm" variant="ghost" aria-label={`Remove exit event ${x.metric}`} onClick={() => setExit(exitOn.filter((_, j) => j !== i))}>✕ Remove</Button>
              </div>
              <PropertyFilters where={x.where ?? []} onChange={(w) => setExit(exitOn.map((y, j) => (j === i ? { ...y, where: w.length ? w : undefined } : y)))} />
            </div>
          ))}
          <div><Button size="sm" onClick={() => setExit([...exitOn, { metric: 'Placed Order' }])}>+ Exit event</Button></div>
        </fieldset>

        <fieldset className="stack-sm">
          <legend>Holdout group</legend>
          <TextField label="Hold out % of entrants" type="number" min={0} max={50} value={hp} style={{ maxWidth: 160 }}
            error={hp < 0 || hp > 50 ? 'Must be between 0 and 50' : undefined}
            hint="Held-out profiles enter the flow but receive no emails. Comparing their conversion with everyone else shows the revenue this flow actually causes (incrementality), not just revenue it touched."
            onChange={(e) => onChange({ ...def, holdoutPercent: e.target.value === '' || Number(e.target.value) === 0 ? undefined : Number(e.target.value) })} />
          {hp === 0 && <p className="subtle">No holdout: the report can show attributed revenue but not lift. 5–10% is typical.</p>}
        </fieldset>
      </div>
    </Card>
  );
}
