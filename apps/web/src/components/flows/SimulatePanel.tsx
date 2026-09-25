'use client';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Alert, ErrorBanner, LiveRegion } from '@/components/ui/Feedback';
import { TextAreaField, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useApi, useDebounced, useMutation } from '@/lib/hooks';
import type { FlowDefinition, FlowSimulateResult, FlowTraceStep, ListResponse, Profile } from '@/lib/types';
import type { NameCtx } from './graph';
import { TraceTimeline } from './TraceTimeline';

const label = (p: Profile) => [p.email, [p.firstName, p.lastName].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || p.id;

export function ProfilePicker({ brandId, value, onChange }: { brandId: string; value: Profile | null; onChange: (p: Profile | null) => void }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 350);
  const res = useApi<ListResponse<Profile>>(dq && !value ? bp(brandId, '/profiles') : null, { q: dq, limit: 8 });
  if (value) {
    return (
      <div className="row">
        <span className="field-label">Profile:</span> <span>{label(value)}</span>
        <Button size="sm" variant="ghost" onClick={() => onChange(null)}>Change</Button>
      </div>
    );
  }
  return (
    <div className="stack-sm">
      <TextField label="Find a profile" type="search" value={q} placeholder="Email, name or external id" onChange={(e) => setQ(e.target.value)} />
      <div aria-live="polite">
        {res.loading && <span className="subtle">Searching…</span>}
        {res.error && <span className="field-error">{res.error}</span>}
        {res.data && res.data.data.length === 0 && <span className="subtle">No profiles match “{dq}”.</span>}
        {res.data && res.data.data.length > 0 && (
          <ul className="list-plain stack-sm" style={{ gap: 4 }}>
            {res.data.data.map((p) => (
              <li key={p.id}><Button size="sm" variant="ghost" onClick={() => onChange(p)}>{label(p)}</Button></li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function SimulatePanel({ brandId, flowId, def, dirty, ctx }: { brandId: string; flowId: string; def: FlowDefinition; dirty: boolean; ctx: NameCtx }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [props, setProps] = useState('');
  const [propsErr, setPropsErr] = useState<string | null>(null);
  const [result, setResult] = useState<FlowSimulateResult | null>(null);
  const sim = useMutation((body: unknown) => api.post<FlowSimulateResult>(bp(brandId, `/flows/${flowId}/simulate`), body));
  const isEvent = def.trigger.type === 'event';

  const run = async () => {
    if (!profile) return;
    let triggerEvent: { metric: string; properties: Record<string, unknown> } | undefined;
    if (isEvent && def.trigger.type === 'event') {
      let properties: Record<string, unknown> = {};
      if (props.trim()) {
        try {
          const p = JSON.parse(props);
          if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Must be a JSON object');
          properties = p as Record<string, unknown>;
        } catch (e) { setPropsErr(`Invalid JSON: ${(e as Error).message}`); return; }
      }
      setPropsErr(null);
      triggerEvent = { metric: def.trigger.metric, properties };
    }
    const r = await sim.run({ profileId: profile.id, ...(triggerEvent ? { triggerEvent } : {}) });
    if (r) setResult(r);
  };

  const steps: FlowTraceStep[] | null = result && Array.isArray(result.steps) ? result.steps : null;
  return (
    <Card title="Simulate" id="simulate">
      <div className="stack">
        <p className="muted">Dry run: nothing is sent and no profile is changed. See exactly which path a profile would take and why each email would send or skip.</p>
        {dirty && <Alert tone="warn">You have unsaved changes. Simulation runs against the <strong>saved</strong> version — save first to test your edits.</Alert>}
        <ProfilePicker brandId={brandId} value={profile} onChange={setProfile} />
        {isEvent && (
          <TextAreaField label={`Trigger event properties (${def.trigger.type === 'event' ? def.trigger.metric : ''})`} code rows={4} value={props} error={propsErr}
            hint='Optional JSON object, e.g. {"value": 89.5, "items": 2}' onChange={(e) => setProps(e.target.value)} style={{ minHeight: 90 }} />
        )}
        <div className="row"><Button variant="primary" onClick={() => void run()} disabled={!profile} loading={sim.pending}>Run simulation</Button></div>
        <ErrorBanner error={sim.error} title="Simulation failed" />
        <LiveRegion>{result && !sim.pending ? 'Simulation complete.' : ''}</LiveRegion>
        {result && (
          <div className="stack-sm">
            <div className="row">
              {result.entered === false
                ? <Badge tone="danger" icon="⊘">Would not enter{result.rejection ? `: ${result.rejection}` : ''}</Badge>
                : result.entered === true ? <Badge tone="ok" icon="✓">Would enter</Badge> : null}
              {result.holdout && <Badge tone="info" icon="◌">In holdout group — no emails would be sent</Badge>}
            </div>
            {steps ? <TraceTimeline steps={steps} def={def} ctx={ctx} /> : (
              <details className="disclosure" open><summary>Raw result</summary><pre className="code-block mt-2">{JSON.stringify(result, null, 2)}</pre></details>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
