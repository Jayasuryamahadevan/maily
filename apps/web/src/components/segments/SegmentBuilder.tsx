'use client';
/**
 * Visual editor for the SegmentGroup DSL (packages/core/src/segment.ts):
 * nested all/any/not groups over profile / event / list / segment conditions,
 * with a raw JSON toggle. Used by the segment editor and by flow condition nodes.
 */
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Checkbox, SegControl, SelectField, TextAreaField, TextField } from '@/components/ui/Field';
import { InfoTip } from '@/components/ui/Tooltip';
import { KNOWN_METRICS } from '@/lib/lookups';
import {
  isGroup, PROFILE_FIELDS,
  type EventCondition, type FieldOp, type MembershipCondition, type ProfileCondition, type PropertyFilter,
  type Scalar, type SegmentCondition, type SegmentGroup, type SegmentNode,
} from '@/lib/types';

export interface PickerItem { id: string; name: string }

export interface SegmentBuilderProps {
  value: SegmentGroup;
  onChange: (g: SegmentGroup) => void;
  lists: PickerItem[];
  segments: PickerItem[];
  /** Hide this segment in pickers (a segment can't reference itself). */
  selfId?: string;
  label?: string;
}

const MAX_DEPTH = 6;

export const EMPTY_SEGMENT: SegmentGroup = { all: [{ type: 'profile', field: 'email_consent', op: 'eq', value: 'subscribed' }] };

export const HUMAN_ONLY_HELP =
  'Excludes machine opens (Apple Mail Privacy Protection pre-fetches every image, so ~50%+ of "opens" are not people) and bot clicks (corporate security scanners click every link). Leave this on unless you are debugging raw tracking.';

export function SegmentBuilder({ value, onChange, lists, segments, selfId, label = 'Conditions' }: SegmentBuilderProps) {
  const [mode, setMode] = useState<'visual' | 'json'>('visual');
  return (
    <div className="stack-sm">
      <div className="row-between">
        <span className="field-label">{label}</span>
        <SegControl label="Editor mode" value={mode} onChange={setMode} options={[{ value: 'visual', label: 'Visual' }, { value: 'json', label: 'JSON' }]} />
      </div>
      {mode === 'visual'
        ? <GroupEditor node={value} onChange={(n) => onChange(n)} depth={1} ctx={{ lists, segments: segments.filter((s) => s.id !== selfId) }} />
        : <JsonEditor value={value} onChange={onChange} />}
    </div>
  );
}

// ---------- JSON mode ----------

function JsonEditor({ value, onChange }: { value: SegmentGroup; onChange: (g: SegmentGroup) => void }) {
  const [text, setText] = useState(() => JSON.stringify(value, null, 2));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    // Sync external changes without clobbering in-progress edits.
    try { if (JSON.stringify(JSON.parse(text)) !== JSON.stringify(value)) setText(JSON.stringify(value, null, 2)); } catch { /* keep draft */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <TextAreaField
      label="Segment definition (JSON)" labelHidden code rows={16} value={text} error={err}
      hint={'Root must be {"all": [...]}, {"any": [...]} or {"not": {...}}.'}
      onChange={(e) => {
        setText(e.target.value);
        try {
          const parsed = JSON.parse(e.target.value) as SegmentNode;
          if (!parsed || typeof parsed !== 'object' || !isGroup(parsed)) { setErr('Root must be a group: all, any or not.'); return; }
          setErr(null);
          onChange(parsed);
        } catch (x) {
          setErr(`Invalid JSON: ${(x as Error).message}`);
        }
      }}
    />
  );
}

// ---------- groups ----------

type GroupKind = 'all' | 'any' | 'not';
interface Ctx { lists: PickerItem[]; segments: PickerItem[] }

const kindOf = (g: SegmentGroup): GroupKind => ('all' in g ? 'all' : 'any' in g ? 'any' : 'not');
const childrenOf = (g: SegmentGroup): SegmentNode[] => ('all' in g ? g.all : 'any' in g ? g.any : [g.not]);
function makeGroup(kind: GroupKind, children: SegmentNode[]): SegmentGroup {
  if (kind === 'not') return { not: children.length === 1 ? children[0]! : { all: children } };
  return kind === 'all' ? { all: children } : { any: children };
}

const NEW_PROFILE: ProfileCondition = { type: 'profile', field: 'email', op: 'exists' };

function GroupEditor({ node, onChange, onRemove, depth, ctx }: { node: SegmentGroup; onChange: (g: SegmentGroup) => void; onRemove?: () => void; depth: number; ctx: Ctx }) {
  const kind = kindOf(node);
  const kids = childrenOf(node);
  const setKids = (next: SegmentNode[]) => onChange(makeGroup(kind, next.length ? next : [NEW_PROFILE]));
  const setKind = (k: GroupKind) => {
    if (k === kind) return;
    if (kind === 'not') {
      const inner = kids[0]!;
      const flat = isGroup(inner) && !('not' in inner) ? childrenOf(inner) : [inner];
      onChange(makeGroup(k, flat));
    } else onChange(makeGroup(k, kids));
  };
  const joiner = kind === 'all' ? 'and' : kind === 'any' ? 'or' : '';
  const canAdd = true;
  const replaceAt = (i: number, n: SegmentNode) => setKids(kids.map((k, j) => (j === i ? n : k)));
  const removeAt = (i: number) => setKids(kids.filter((_, j) => j !== i));
  const add = (n: SegmentNode) => {
    if (kind === 'not') onChange({ not: { all: [...(isGroup(kids[0]!) && 'all' in kids[0]! ? (kids[0] as { all: SegmentNode[] }).all : [kids[0]!]), n] } });
    else setKids([...kids, n]);
  };
  const gid = useId();

  return (
    <div className="sb-group" data-kind={kind} role="group" aria-labelledby={gid}>
      <div className="row-between">
        <div className="row">
          <span id={gid} className="sr-only">Condition group (depth {depth})</span>
          <SelectField label="Group match" labelHidden inputSize="sm" value={kind} onChange={(e) => setKind(e.target.value as GroupKind)}>
            <option value="all">Match ALL of (and)</option>
            <option value="any">Match ANY of (or)</option>
            <option value="not">Match NONE of (not)</option>
          </SelectField>
        </div>
        {onRemove && <Button size="sm" variant="ghost" onClick={onRemove} aria-label="Remove group">✕ Remove group</Button>}
      </div>
      {kids.map((c, i) => (
        <div key={i} className="stack-sm" style={{ gap: 4 }}>
          {i > 0 && joiner && <div className="sb-joiner" aria-hidden="true">{joiner}</div>}
          {isGroup(c)
            ? <GroupEditor node={c} depth={depth + 1} ctx={ctx} onChange={(n) => replaceAt(i, n)} onRemove={() => removeAt(i)} />
            : <ConditionEditor cond={c} ctx={ctx} onChange={(n) => replaceAt(i, n)} onRemove={kids.length > 1 || depth > 1 ? () => removeAt(i) : undefined} />}
        </div>
      ))}
      {canAdd && (
        <div className="row">
          <Button size="sm" onClick={() => add({ ...NEW_PROFILE })}>+ Condition</Button>
          {depth < MAX_DEPTH - 1 && <Button size="sm" variant="ghost" onClick={() => add({ any: [{ ...NEW_PROFILE }] })}>+ Nested group</Button>}
        </div>
      )}
    </div>
  );
}

// ---------- conditions ----------

type FieldType = 'string' | 'enum' | 'date' | 'any';
const FIELD_TYPE: Record<string, FieldType> = {
  email: 'string', phone: 'string', external_id: 'string', first_name: 'string', last_name: 'string',
  timezone: 'string', country: 'string', email_consent: 'enum', created_at: 'date', updated_at: 'date',
};
const OPS_BY_TYPE: Record<FieldType, FieldOp[]> = {
  string: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'in', 'not_in', 'exists', 'not_exists'],
  enum: ['eq', 'neq', 'in', 'not_in'],
  date: ['within_last_days', 'more_than_days_ago', 'gt', 'lt', 'exists', 'not_exists'],
  any: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'exists', 'not_exists', 'within_last_days', 'more_than_days_ago'],
};
const OP_LABEL: Record<FieldOp, string> = {
  eq: 'is', neq: 'is not', contains: 'contains', not_contains: 'does not contain', starts_with: 'starts with',
  gt: 'is greater than / after', gte: 'is at least', lt: 'is less than / before', lte: 'is at most',
  exists: 'is set', not_exists: 'is not set', in: 'is one of', not_in: 'is none of',
  within_last_days: 'in the last N days', more_than_days_ago: 'more than N days ago',
};
const CONSENT = ['subscribed', 'unsubscribed', 'never_subscribed'];

function ConditionEditor({ cond, onChange, onRemove, ctx }: { cond: SegmentCondition; onChange: (c: SegmentCondition) => void; onRemove?: () => void; ctx: Ctx }) {
  const setType = (t: SegmentCondition['type']) => {
    if (t === cond.type) return;
    if (t === 'profile') onChange({ ...NEW_PROFILE });
    else if (t === 'event') onChange({ type: 'event', metric: 'Placed Order', op: 'at_least', count: 1, withinDays: 30, humanOnly: true });
    else {
      const items = t === 'list' ? ctx.lists : ctx.segments;
      onChange({ type: t, id: items[0]?.id ?? '', in: true });
    }
  };
  return (
    <div className="sb-cond">
      <SelectField label="Condition type" inputSize="sm" className="narrow" value={cond.type} onChange={(e) => setType(e.target.value as SegmentCondition['type'])}>
        <option value="profile">Profile property</option>
        <option value="event">What someone did</option>
        <option value="list">List membership</option>
        <option value="segment">Segment membership</option>
      </SelectField>
      {cond.type === 'profile' && <ProfileEditor cond={cond} onChange={onChange} />}
      {cond.type === 'event' && <EventEditor cond={cond} onChange={onChange} />}
      {(cond.type === 'list' || cond.type === 'segment') && <MembershipEditor cond={cond} onChange={onChange} items={cond.type === 'list' ? ctx.lists : ctx.segments} />}
      {onRemove && <Button size="sm" variant="ghost" onClick={onRemove} aria-label="Remove condition">✕</Button>}
    </div>
  );
}

function MembershipEditor({ cond, onChange, items }: { cond: MembershipCondition; onChange: (c: MembershipCondition) => void; items: PickerItem[] }) {
  const missing = cond.id && !items.some((i) => i.id === cond.id);
  return (
    <>
      <SelectField label="Membership" inputSize="sm" value={cond.in ? 'in' : 'out'} onChange={(e) => onChange({ ...cond, in: e.target.value === 'in' })}>
        <option value="in">is in</option>
        <option value="out">is not in</option>
      </SelectField>
      <SelectField label={cond.type === 'list' ? 'List' : 'Segment'} inputSize="sm" value={cond.id} onChange={(e) => onChange({ ...cond, id: e.target.value })}
        error={!cond.id ? `Choose a ${cond.type}` : undefined}>
        <option value="">Choose…</option>
        {missing && <option value={cond.id}>{cond.id} (not found)</option>}
        {items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
      </SelectField>
    </>
  );
}

function ProfileEditor({ cond, onChange }: { cond: ProfileCondition; onChange: (c: ProfileCondition) => void }) {
  const isCustom = cond.field.startsWith('properties.');
  const ftype: FieldType = isCustom ? 'any' : FIELD_TYPE[cond.field] ?? 'any';
  const ops = OPS_BY_TYPE[ftype];
  const setField = (f: string) => {
    const t: FieldType = f.startsWith('properties.') ? 'any' : FIELD_TYPE[f] ?? 'any';
    const op = OPS_BY_TYPE[t].includes(cond.op) ? cond.op : OPS_BY_TYPE[t][0]!;
    onChange(normalizeValue({ ...cond, field: f, op }, t));
  };
  return (
    <>
      <SelectField label="Field" inputSize="sm" value={isCustom ? '__custom' : cond.field} onChange={(e) => setField(e.target.value === '__custom' ? 'properties.' : e.target.value)}>
        {PROFILE_FIELDS.map((f) => <option key={f} value={f}>{f}</option>)}
        <option value="__custom">Custom property…</option>
      </SelectField>
      {isCustom && (
        <TextField label="Property key" inputSize="sm" value={cond.field.slice(11)} placeholder="e.g. vip_tier"
          error={cond.field.length <= 11 ? 'Enter a property key' : undefined}
          onChange={(e) => onChange({ ...cond, field: `properties.${e.target.value}` })} />
      )}
      <SelectField label="Operator" inputSize="sm" value={cond.op} onChange={(e) => onChange(normalizeValue({ ...cond, op: e.target.value as FieldOp }, ftype))}>
        {ops.map((o) => <option key={o} value={o}>{OP_LABEL[o]}</option>)}
      </SelectField>
      <ValueEditor op={cond.op} ftype={ftype} field={cond.field} value={cond.value} onChange={(v) => onChange({ ...cond, value: v })} />
    </>
  );
}

function normalizeValue<T extends { op: FieldOp; value?: Scalar | Scalar[] }>(c: T, ftype: FieldType): T {
  const { op } = c;
  if (op === 'exists' || op === 'not_exists') { const { value: _v, ...rest } = c; return rest as T; }
  if (op === 'in' || op === 'not_in') return { ...c, value: Array.isArray(c.value) ? c.value : c.value != null && c.value !== '' ? [c.value] : [] };
  if (op === 'within_last_days' || op === 'more_than_days_ago') return { ...c, value: typeof c.value === 'number' ? c.value : 30 };
  if (Array.isArray(c.value)) return { ...c, value: c.value[0] ?? '' };
  if (ftype === 'enum' && (c.value === undefined || !CONSENT.includes(String(c.value)))) return { ...c, value: 'subscribed' };
  return { ...c, value: c.value ?? '' };
}

type ValKind = 'text' | 'number' | 'boolean';
const kindOfScalar = (v: unknown): ValKind => (typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'text');
function coerce(s: string, k: ValKind): Scalar {
  if (k === 'number') { const n = Number(s); return s.trim() === '' || Number.isNaN(n) ? s : n; }
  if (k === 'boolean') return s === 'true';
  return s;
}

function ValueEditor({ op, ftype, field, value, onChange }: { op: FieldOp; ftype: FieldType; field: string; value: Scalar | Scalar[] | undefined; onChange: (v: Scalar | Scalar[]) => void }) {
  if (op === 'exists' || op === 'not_exists') return null;
  if (op === 'within_last_days' || op === 'more_than_days_ago') {
    return <TextField label="Days" inputSize="sm" className="narrow" type="number" min={1} value={typeof value === 'number' ? value : ''} onChange={(e) => onChange(Number(e.target.value))} />;
  }
  if (ftype === 'enum' && field === 'email_consent') {
    if (op === 'in' || op === 'not_in') {
      const arr = Array.isArray(value) ? value.map(String) : [];
      return (
        <fieldset className="row" style={{ padding: '4px 8px' }}>
          <legend className="sr-only">Consent states</legend>
          {CONSENT.map((c) => <Checkbox key={c} label={c} checked={arr.includes(c)} onChange={(e) => onChange(e.target.checked ? [...arr, c] : arr.filter((x) => x !== c))} />)}
        </fieldset>
      );
    }
    return (
      <SelectField label="Value" inputSize="sm" value={String(value ?? 'subscribed')} onChange={(e) => onChange(e.target.value)}>
        {CONSENT.map((c) => <option key={c} value={c}>{c}</option>)}
      </SelectField>
    );
  }
  if (ftype === 'date' && (op === 'gt' || op === 'lt')) {
    return <TextField label="Date" inputSize="sm" type="date" value={typeof value === 'string' ? value.slice(0, 10) : ''} onChange={(e) => onChange(e.target.value)} />;
  }
  if (op === 'in' || op === 'not_in') return <ListValueInput value={Array.isArray(value) ? value : []} onChange={onChange} typed={ftype === 'any'} />;
  return <ScalarInput value={Array.isArray(value) ? value[0] ?? '' : value ?? ''} onChange={onChange} typed={ftype === 'any'} numeric={['gt', 'gte', 'lt', 'lte'].includes(op)} />;
}

function ScalarInput({ value, onChange, typed, numeric }: { value: Scalar; onChange: (v: Scalar) => void; typed: boolean; numeric?: boolean }) {
  const [k, setK] = useState<ValKind>(() => (numeric && typeof value !== 'string' ? 'number' : kindOfScalar(value)));
  return (
    <>
      {typed && (
        <SelectField label="Type" inputSize="sm" className="narrow" value={k} onChange={(e) => { const nk = e.target.value as ValKind; setK(nk); onChange(coerce(String(value ?? ''), nk)); }}>
          <option value="text">Text</option><option value="number">Number</option><option value="boolean">Yes/No</option>
        </SelectField>
      )}
      {k === 'boolean'
        ? <SelectField label="Value" inputSize="sm" value={String(value === true)} onChange={(e) => onChange(e.target.value === 'true')}><option value="true">true</option><option value="false">false</option></SelectField>
        : <TextField label="Value" inputSize="sm" type={k === 'number' ? 'number' : 'text'} value={value === null ? '' : String(value)} onChange={(e) => onChange(coerce(e.target.value, k))} />}
    </>
  );
}

function ListValueInput({ value, onChange, typed }: { value: Scalar[]; onChange: (v: Scalar[]) => void; typed: boolean }) {
  const [draft, setDraft] = useState(() => value.map(String).join(', '));
  const [k, setK] = useState<ValKind>(() => kindOfScalar(value[0]));
  const parse = (s: string, kind: ValKind) => s.split(',').map((x) => x.trim()).filter(Boolean).map((x) => coerce(x, kind));
  useEffect(() => {
    if (JSON.stringify(parse(draft, k)) !== JSON.stringify(value)) setDraft(value.map(String).join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <>
      {typed && (
        <SelectField label="Type" inputSize="sm" className="narrow" value={k} onChange={(e) => { const nk = e.target.value as ValKind; setK(nk); onChange(parse(draft, nk)); }}>
          <option value="text">Text</option><option value="number">Number</option>
        </SelectField>
      )}
      <TextField label="Values (comma-separated)" inputSize="sm" value={draft} onChange={(e) => { setDraft(e.target.value); onChange(parse(e.target.value, k)); }} />
    </>
  );
}

function EventEditor({ cond, onChange }: { cond: EventCondition; onChange: (c: EventCondition) => void }) {
  const listId = useId();
  const humanOnly = cond.humanOnly ?? true;
  const engagement = /open|click/i.test(cond.metric);
  const setWhere = (where: PropertyFilter[]) => onChange({ ...cond, where: where.length ? where : undefined });
  return (
    <div className="stack-sm" style={{ flex: '1 1 100%' }}>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <TextField label="Event (metric)" inputSize="sm" list={listId} value={cond.metric} onChange={(e) => onChange({ ...cond, metric: e.target.value })} error={!cond.metric.trim() ? 'Enter a metric' : undefined} />
        <datalist id={listId}>{KNOWN_METRICS.map((m) => <option key={m} value={m} />)}</datalist>
        <SelectField label="How often" inputSize="sm" value={cond.op} onChange={(e) => {
          const op = e.target.value as EventCondition['op'];
          onChange(op === 'none' ? { ...cond, op, count: undefined } : { ...cond, op, count: cond.count ?? 1 });
        }}>
          <option value="at_least">at least</option>
          <option value="at_most">at most</option>
          <option value="exactly">exactly</option>
          <option value="none">zero times</option>
        </SelectField>
        {cond.op !== 'none' && (
          <TextField label="Times" inputSize="sm" className="narrow" type="number" min={0} step={1} value={cond.count ?? ''} onChange={(e) => onChange({ ...cond, count: e.target.value === '' ? undefined : Math.max(0, Math.floor(Number(e.target.value))) })} />
        )}
        <TextField label="In the last (days)" inputSize="sm" className="narrow" type="number" min={1} max={3650} placeholder="all time" value={cond.withinDays ?? ''}
          hint={cond.withinDays === undefined ? 'Empty = all time' : undefined}
          onChange={(e) => onChange({ ...cond, withinDays: e.target.value === '' ? undefined : Number(e.target.value) })} />
      </div>
      <div className="row">
        <Checkbox
          label={<>Human activity only {!engagement && <span className="subtle">(affects opens &amp; clicks)</span>}</>}
          checked={humanOnly}
          onChange={(e) => onChange({ ...cond, humanOnly: e.target.checked })}
        />
        <InfoTip label="Why human only?">{HUMAN_ONLY_HELP}</InfoTip>
        {!humanOnly && engagement && <span className="badge badge-warn"><span aria-hidden="true">▲</span> Includes bots &amp; Apple MPP — inflated</span>}
      </div>
      <PropertyFilters where={cond.where ?? []} onChange={setWhere} />
    </div>
  );
}

export function PropertyFilters({ where, onChange, label = 'Where event property' }: { where: PropertyFilter[]; onChange: (w: PropertyFilter[]) => void; label?: string }) {
  return (
    <div className="stack-sm" style={{ gap: 6 }}>
      {where.map((f, i) => (
        <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
          <span className="subtle">{i === 0 ? 'where' : 'and'}</span>
          <TextField label="Property" inputSize="sm" value={f.key} placeholder="e.g. value" onChange={(e) => onChange(where.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
          <SelectField label="Operator" inputSize="sm" value={f.op} onChange={(e) => onChange(where.map((x, j) => (j === i ? normalizeValue({ ...x, op: e.target.value as FieldOp }, 'any') : x)))}>
            {OPS_BY_TYPE.any.map((o) => <option key={o} value={o}>{OP_LABEL[o]}</option>)}
          </SelectField>
          <ValueEditor op={f.op} ftype="any" field={f.key} value={f.value} onChange={(v) => onChange(where.map((x, j) => (j === i ? { ...x, value: v } : x)))} />
          <Button size="sm" variant="ghost" aria-label="Remove property filter" onClick={() => onChange(where.filter((_, j) => j !== i))}>✕</Button>
        </div>
      ))}
      <div><Button size="sm" variant="ghost" onClick={() => onChange([...where, { key: '', op: 'eq', value: '' }])}>+ {label}</Button></div>
    </div>
  );
}

/** One-line plain-English summary of a segment definition (for lists and flow cards). */
export function describeSegment(n: SegmentNode, names?: { lists?: PickerItem[]; segments?: PickerItem[] }): string {
  if ('all' in n) return n.all.map((c) => wrap(c, names)).join(' AND ');
  if ('any' in n) return n.any.map((c) => wrap(c, names)).join(' OR ');
  if ('not' in n) return `NOT ${wrap(n.not, names)}`;
  switch (n.type) {
    case 'profile': {
      const v = n.value === undefined ? '' : Array.isArray(n.value) ? ` [${n.value.join(', ')}]` : ` ${String(n.value)}`;
      return `${n.field} ${OP_LABEL[n.op]}${v}`;
    }
    case 'event': {
      const times = n.op === 'none' ? 'zero times' : `${n.op.replace('_', ' ')} ${n.count ?? 1}×`;
      return `${n.metric} ${times}${n.withinDays ? ` in ${n.withinDays}d` : ''}${n.humanOnly === false ? ' (incl. bots)' : ''}`;
    }
    case 'list':
    case 'segment': {
      const nm = (n.type === 'list' ? names?.lists : names?.segments)?.find((x) => x.id === n.id)?.name ?? n.id;
      return `${n.in ? 'in' : 'not in'} ${n.type} “${nm}”`;
    }
  }
}
const wrap = (c: SegmentNode, names?: { lists?: PickerItem[]; segments?: PickerItem[] }) => (isGroup(c) ? `(${describeSegment(c, names)})` : describeSegment(c, names));
