'use client';
/** Per-type edit forms for flow nodes. Forms never edit outgoing pointers except adding/removing split branches. */
import Link from 'next/link';
import { Button } from '@/components/ui/Button';
import { SelectField, TextField } from '@/components/ui/Field';
import { PropertyFilters, SegmentBuilder, type PickerItem } from '@/components/segments/SegmentBuilder';
import { KNOWN_METRICS } from '@/lib/lookups';
import type { Duration, DurationUnit, FlowNode, SendEmailNode, SplitNode, UpdateProfileNode } from '@/lib/types';
import { branchLetter } from './graph';

export interface FormCtx { brandId: string; templates: PickerItem[]; lists: PickerItem[]; segments: PickerItem[]; topics: PickerItem[]; metricsListId: string }

export function MetricsDatalist({ id }: { id: string }) {
  return <datalist id={id}>{KNOWN_METRICS.map((m) => <option key={m} value={m} />)}</datalist>;
}

export function DurationInput({ label, value, onChange }: { label: string; value: Duration; onChange: (d: Duration) => void }) {
  return (
    <fieldset className="row" style={{ alignItems: 'flex-end' }}>
      <legend>{label}</legend>
      <TextField label="Amount" inputSize="sm" type="number" min={1} value={value.amount} style={{ width: 100 }}
        error={!(value.amount > 0) ? 'Must be greater than 0' : undefined}
        onChange={(e) => onChange({ ...value, amount: Number(e.target.value) })} />
      <SelectField label="Unit" inputSize="sm" value={value.unit} onChange={(e) => onChange({ ...value, unit: e.target.value as DurationUnit })}>
        <option value="minutes">minutes</option>
        <option value="hours">hours</option>
        <option value="days">days</option>
      </SelectField>
    </fieldset>
  );
}

export function NodeForm({ node, onChange, ctx }: { node: FlowNode; onChange: (n: FlowNode) => void; ctx: FormCtx }) {
  switch (node.type) {
    case 'delay':
      return <DurationInput label="Wait for" value={node.duration} onChange={(duration) => onChange({ ...node, duration })} />;
    case 'wait_for_event':
      return (
        <div className="stack-sm">
          <TextField label="Event to wait for" list={ctx.metricsListId} value={node.metric} error={!node.metric.trim() ? 'Enter a metric' : undefined}
            onChange={(e) => onChange({ ...node, metric: e.target.value })} />
          <PropertyFilters where={node.where ?? []} onChange={(w) => onChange({ ...node, where: w.length ? w : undefined })} />
          <DurationInput label="Give up after" value={node.timeout} onChange={(timeout) => onChange({ ...node, timeout })} />
        </div>
      );
    case 'condition':
      return <SegmentBuilder label="Continue down “Yes” if the profile matches" value={node.condition} lists={ctx.lists} segments={ctx.segments} onChange={(condition) => onChange({ ...node, condition })} />;
    case 'split':
      return <SplitForm node={node} onChange={onChange} />;
    case 'send_email':
      return <EmailForm node={node} onChange={onChange} ctx={ctx} />;
    case 'update_profile':
      return <UpdateForm node={node} onChange={onChange} />;
    case 'exit':
      return <p className="muted">The run ends here. No further steps.</p>;
  }
}

function SplitForm({ node, onChange }: { node: SplitNode; onChange: (n: FlowNode) => void }) {
  const sum = node.branches.reduce((s, b) => s + (Number(b.percent) || 0), 0);
  const ok = Math.abs(sum - 100) < 1e-9;
  return (
    <div className="stack-sm">
      {node.branches.map((b, i) => (
        <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
          <TextField label={`Branch ${branchLetter(i)} %`} inputSize="sm" type="number" min={0} max={100} value={b.percent} style={{ width: 110 }}
            onChange={(e) => onChange({ ...node, branches: node.branches.map((x, j) => (j === i ? { ...x, percent: Number(e.target.value) } : x)) })} />
          {node.branches.length > 2 && (
            <Button size="sm" variant="ghost" aria-label={`Remove branch ${branchLetter(i)}`}
              onClick={() => onChange({ ...node, branches: node.branches.filter((_, j) => j !== i) })}>✕ Remove</Button>
          )}
        </div>
      ))}
      <div className="row">
        <Button size="sm" onClick={() => onChange({ ...node, branches: [...node.branches, { percent: 0, next: null }] })}>+ Branch</Button>
        <span className={ok ? 'tone-ok' : 'tone-danger'} aria-live="polite">
          <span aria-hidden="true">{ok ? '✓ ' : '✕ '}</span>Total {sum}%{ok ? '' : ' — must sum to 100%'}
        </span>
      </div>
      {node.branches.length > 2 && <p className="subtle">Removing a branch makes the steps below it unreachable (they stay listed under “Unreachable steps”).</p>}
    </div>
  );
}

function EmailForm({ node, onChange, ctx }: { node: SendEmailNode; onChange: (n: FlowNode) => void; ctx: FormCtx }) {
  const missing = node.templateId && !ctx.templates.some((t) => t.id === node.templateId);
  const topicMissing = node.topicId && !ctx.topics.some((t) => t.id === node.topicId);
  return (
    <div className="form-grid">
      <div className="stack-sm span-2">
        <SelectField label="Template" value={node.templateId} error={!node.templateId ? 'Choose a template' : undefined}
          onChange={(e) => onChange({ ...node, templateId: e.target.value })}>
          <option value="">Choose a template…</option>
          {missing && <option value={node.templateId}>{node.templateId} (not found)</option>}
          {ctx.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </SelectField>
        <div className="row small">
          {node.templateId && <Link href={`/b/${ctx.brandId}/templates/${node.templateId}`}>Open template editor ↗</Link>}
          <Link href={`/b/${ctx.brandId}/templates`}>Manage templates</Link>
        </div>
      </div>
      <TextField className="span-2" label="Subject" value={node.subject} error={!node.subject.trim() ? 'Subject is required' : undefined}
        hint="Liquid allowed, e.g. {{ profile.first_name | default: &quot;there&quot; }}"
        onChange={(e) => onChange({ ...node, subject: e.target.value })} />
      <TextField className="span-2" label="Preheader" value={node.preheader ?? ''}
        onChange={(e) => onChange({ ...node, preheader: e.target.value || undefined })} />
      <div className="span-2 stack-sm">
        <SelectField label="Subscription topic" value={node.topicId ?? ''}
          hint="Checked immediately before sending. Choose a category or use the brand’s default marketing topic."
          onChange={(e) => onChange({ ...node, topicId: e.target.value || undefined })}>
          <option value="">Marketing emails (brand default)</option>
          {topicMissing && <option value={node.topicId}>{node.topicId} (not found or archived)</option>}
          {ctx.topics.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </SelectField>
        <Link className="small" href={`/b/${ctx.brandId}/settings/subscriptions`}>Manage subscription topics</Link>
      </div>
      <TextField label="Smart sending (hours)" type="number" min={0} value={node.smartSendingHours ?? ''}
        hint="Skip if the profile got any marketing email within this many hours. 0 disables; default 16h."
        onChange={(e) => onChange({ ...node, smartSendingHours: e.target.value === '' ? undefined : Math.max(0, Number(e.target.value)) })} />
    </div>
  );
}

type VK = 'text' | 'number' | 'boolean' | 'null';
const vkOf = (v: unknown): VK => (v === null ? 'null' : typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'text');

function UpdateForm({ node, onChange }: { node: UpdateProfileNode; onChange: (n: FlowNode) => void }) {
  const rows = Object.entries(node.set);
  const write = (next: [string, string | number | boolean | null][]) => onChange({ ...node, set: Object.fromEntries(next) });
  const dupKeys = new Set(rows.map(([k]) => k).filter((k, i, a) => a.indexOf(k) !== i));
  return (
    <div className="stack-sm">
      {rows.map(([k, v], i) => {
        const kind = vkOf(v);
        const setRow = (nk: string, nv: string | number | boolean | null) => write(rows.map((r, j) => (j === i ? [nk, nv] : r)));
        return (
          <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
            <TextField label="Property" inputSize="sm" value={k} placeholder="e.g. vip_tier" error={!k ? 'Required' : dupKeys.has(k) ? 'Duplicate' : undefined}
              onChange={(e) => setRow(e.target.value, v)} />
            <SelectField label="Type" inputSize="sm" value={kind} onChange={(e) => {
              const t = e.target.value as VK;
              setRow(k, t === 'null' ? null : t === 'boolean' ? true : t === 'number' ? Number(v) || 0 : String(v ?? ''));
            }}>
              <option value="text">Text</option><option value="number">Number</option><option value="boolean">Yes/No</option><option value="null">Clear (null)</option>
            </SelectField>
            {kind === 'boolean' && (
              <SelectField label="Value" inputSize="sm" value={String(v)} onChange={(e) => setRow(k, e.target.value === 'true')}>
                <option value="true">true</option><option value="false">false</option>
              </SelectField>
            )}
            {(kind === 'text' || kind === 'number') && (
              <TextField label="Value" inputSize="sm" type={kind === 'number' ? 'number' : 'text'} value={String(v ?? '')}
                onChange={(e) => setRow(k, kind === 'number' ? Number(e.target.value) : e.target.value)} />
            )}
            <Button size="sm" variant="ghost" aria-label={`Remove ${k || 'row'}`} onClick={() => write(rows.filter((_, j) => j !== i))}>✕</Button>
          </div>
        );
      })}
      <div><Button size="sm" onClick={() => write([...rows, ['', '']])} disabled={'' in node.set}>+ Property</Button></div>
    </div>
  );
}
