'use client';
import { useState, type FormEvent } from 'react';
import { Button } from './Button';
import { SegControl, TextField } from './Field';
import { addDays, rangeLabel, todayUtc, validateCustom, type RangeValue } from '@/lib/range';

/** Presets first (7/30/90 days), custom range behind one more click. Days are UTC. */
export function DateRangePicker({ value, onChange }: { value: RangeValue; onChange: (r: RangeValue) => void }) {
  const [custom, setCustom] = useState(value.preset === 'custom');
  const [from, setFrom] = useState(value.preset === 'custom' ? value.from : addDays(todayUtc(), -29));
  const [to, setTo] = useState(value.preset === 'custom' ? value.to : todayUtc());
  const [touched, setTouched] = useState(false);
  const error = validateCustom(from, to);
  const apply = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!error) onChange({ preset: 'custom', from, to });
  };
  const seg = custom ? 'custom' : value.preset;
  return (
    <div className="stack-sm" style={{ gap: 6 }}>
      <div className="row">
        <SegControl label="Date range" value={seg}
          onChange={(v) => { if (v === 'custom') { setCustom(true); return; } setCustom(false); onChange({ preset: v }); }}
          options={[{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }, { value: 'custom', label: 'Custom' }]} />
        <span className="range-label" aria-live="polite">{rangeLabel(value)} <span className="subtle">(UTC)</span></span>
      </div>
      {custom && (
        <form className="date-custom" onSubmit={apply} noValidate>
          <TextField label="From" type="date" inputSize="sm" value={from} max={todayUtc()} onChange={(e) => setFrom(e.target.value)} />
          <TextField label="To" type="date" inputSize="sm" value={to} max={todayUtc()} onChange={(e) => setTo(e.target.value)} />
          <Button type="submit" size="sm" variant="primary">Apply</Button>
          {touched && error && <span className="field-error" role="alert" style={{ flexBasis: '100%' }}>{error}</span>}
        </form>
      )}
    </div>
  );
}
