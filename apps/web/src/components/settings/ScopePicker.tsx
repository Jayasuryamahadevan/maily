'use client';
import { Checkbox } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { SCOPES } from '@/lib/types';
import { HIGH_RISK_SCOPES } from './util';

const GROUPS = ['profiles', 'events', 'segments', 'lists', 'templates', 'campaigns', 'flows', 'reports', 'deliverability', 'settings', 'members', 'data'];

export function ScopePicker({ value, onChange }: { value: string[]; onChange: (s: string[]) => void }) {
  const toggle = (s: string, on: boolean) => onChange(on ? [...new Set([...value, s])] : value.filter((x) => x !== s));
  return (
    <div className="grid grid-3">
      {GROUPS.map((g) => {
        const scopes = SCOPES.filter((s) => s.split(':')[0] === g);
        return (
          <fieldset key={g}>
            <legend>{g}</legend>
            <div className="stack-sm">
              {scopes.map((s) => (
                <Checkbox key={s} checked={value.includes(s)} onChange={(e) => toggle(s, e.target.checked)}
                  label={<span className="row" style={{ gap: 6 }}><code>{s}</code>{HIGH_RISK_SCOPES[s] && <Badge tone="danger" icon="▲" title={HIGH_RISK_SCOPES[s]}>high risk</Badge>}</span>}
                  hint={HIGH_RISK_SCOPES[s]} />
              ))}
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}
