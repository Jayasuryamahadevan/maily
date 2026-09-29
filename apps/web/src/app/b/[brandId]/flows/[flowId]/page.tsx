'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState } from 'react';
import { Button, LinkButton } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { TabPanel, Tabs } from '@/components/ui/Tabs';
import { FlowTree } from '@/components/flows/FlowTree';
import { FlowContentCard } from '@/components/flows/FlowContentCard';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EntryRulesCard, TriggerCard } from '@/components/flows/FlowSettings';
import { MetricsDatalist, type FormCtx } from '@/components/flows/NodeForms';
import { RunsPanel } from '@/components/flows/RunsPanel';
import { SimulatePanel } from '@/components/flows/SimulatePanel';
import { localIssues, slugify, triggerSummary } from '@/components/flows/graph';
import { api, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { downloadJson, fmtDateTime, fmtInt, fmtRelative } from '@/lib/format';
import { useApi, useDebounced, useMutation } from '@/lib/hooks';
import { useLists, useSegments, useTemplates } from '@/lib/lookups';
import { roleAtLeast } from '@/lib/session';
import type { Flow, FlowDefinition, FlowExport, FlowValidateResult, SubscriptionTopic } from '@/lib/types';

type Tab = 'builder' | 'runs' | 'simulate';

export default function FlowDetailPage() {
  const { flowId } = useParams<{ flowId: string }>();
  const { brandId, role } = useBrand();
  const router = useRouter();
  const base = `/b/${brandId}/flows`;
  const flow = useApi<Flow>(bp(brandId, `/flows/${flowId}`));
  const templates = useTemplates(brandId);
  const lists = useLists(brandId);
  const segments = useSegments(brandId);
  const topics = useApi<{ data: SubscriptionTopic[] }>(bp(brandId, '/subscription-topics'));
  const metricsListId = useId();

  const [name, setName] = useState('');
  const [def, setDef] = useState<FlowDefinition | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<Tab>('builder');
  const [saved, setSaved] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<null | 'activate' | 'delete'>(null);

  useEffect(() => {
    if (flow.data && def === null) { setName(flow.data.name); setDef(flow.data.definition); }
  }, [flow.data, def]);

  const ctx: FormCtx = useMemo(() => ({
    brandId, metricsListId,
    templates: (templates.data?.data ?? []).map((t) => ({ id: t.id, name: t.name })),
    lists: (lists.data?.data ?? []).map((l) => ({ id: l.id, name: l.name })),
    segments: (segments.data?.data ?? []).map((s) => ({ id: s.id, name: s.name })),
    topics: (topics.data?.data ?? []).filter((t) => t.status === 'active').map((t) => ({ id: t.id, name: t.name })),
  }), [brandId, metricsListId, templates.data, lists.data, segments.data, topics.data]);

  // Server-side validation (structure + brand references) as the author edits.
  const debounced = useDebounced(def, 600);
  const [check, setCheck] = useState<FlowValidateResult | null>(null);
  useEffect(() => {
    if (!debounced) return;
    const ctrl = new AbortController();
    api.post<FlowValidateResult>(bp(brandId, '/flows/validate'), { definition: debounced }, { signal: ctrl.signal })
      .then(setCheck)
      .catch((e) => { if ((e as Error).name !== 'AbortError') setCheck({ valid: false, errors: [errorMessage(e)] }); });
    return () => ctrl.abort();
  }, [debounced, brandId]);

  const canWrite = roleAtLeast(role, 'marketer');
  const f = flow.data;
  const archived = f?.status === 'archived';
  const editable = canWrite && !archived;

  const save = useMutation(async () => {
    const r = await api.patch<Flow>(bp(brandId, `/flows/${flowId}`), { name: name.trim(), definition: def });
    flow.setData((prev) => ({ ...prev, ...r }));
    setDirty(false);
    setSaved(`Saved${r.version ? ` as v${r.version}` : ''} at ${new Date().toLocaleTimeString()}`);
    return r;
  });
  const lifecycle = useMutation(async (action: 'activate' | 'pause') => {
    const r = await api.post<Flow>(bp(brandId, `/flows/${flowId}/${action}`));
    flow.setData((prev) => ({ ...prev, ...r }));
    setSaved(action === 'pause' ? 'Flow paused' : 'Flow is live');
    return r;
  });
  const exportJson = useMutation(async () => {
    const data = await api.get<FlowExport>(bp(brandId, `/flows/${flowId}/export`));
    downloadJson(`${slugify(data.name)}.relay-flow.json`, data);
    return data;
  });

  if (flow.error && !f) return <ErrorBanner error={flow.error} onRetry={flow.reload} />;
  if (!f || !def) return <div className="card card-pad"><SkeletonRows rows={8} label="Loading flow" /></div>;

  const change = (d: FlowDefinition) => { setDef(d); setDirty(true); setSaved(null); };
  const issues = localIssues(def);
  const nameError = !name.trim() ? 'Give the flow a name' : null;
  const counts = f.runCounts;
  const canActivate = canWrite && !archived && f.status !== 'live';

  return (
    <>
      <PageHeader
        breadcrumbs={<Link href={base}>Flows</Link>}
        title={<span className="row">{f.name} <StatusBadge status={f.status} />{f.version !== undefined && <Badge tone="outline">v{f.version}</Badge>}</span>}
        description={triggerSummary(f.definition.trigger, ctx)}
        actions={<>
          <LinkButton href={`${base}/${flowId}/report`}>Report</LinkButton>
          <Button onClick={() => void exportJson.run()} loading={exportJson.pending}>Export JSON</Button>
          {canWrite && f.status === 'live' && <Button onClick={() => void lifecycle.run('pause')} loading={lifecycle.pending}>Pause</Button>}
          {canActivate && (
            <Button variant="primary" loading={lifecycle.pending} disabled={dirty}
              title={dirty ? 'Save your changes first' : undefined}
              onClick={() => setConfirming('activate')}>
              {f.status === 'paused' ? 'Resume' : 'Activate'}
            </Button>
          )}
        </>}
      />
      <div className="stack">
        <ErrorBanner error={lifecycle.error} title="Could not change the flow status" />
        <ErrorBanner error={exportJson.error} title="Export failed" />
        <LiveRegion>{saved ?? ''}</LiveRegion>
        {saved && <Alert tone="ok">{saved}</Alert>}
        {archived && <Alert tone="info" title="Archived">This flow is archived: it no longer starts runs and cannot be edited. Its runs and report are kept.</Alert>}
        {!canWrite && <Alert tone="info">You have read-only access to flows.</Alert>}
        <FlowContentCard brandId={brandId} flowId={flowId} content={f.templateContent} nodes={f.definition.nodes} canActivate={canWrite}
          templateName={(id) => templates.data?.data.find((t) => t.id === id)?.name ?? 'Template'}
          onRefreshed={(r) => flow.setData((prev) => ({ ...prev, ...r }))} />
        {editable && f.status !== 'draft' && dirty && (
          <Alert tone="warn">This flow is {f.status}. Saving creates version {(f.version ?? 1) + 1}; people already in the flow finish on the version they started.</Alert>
        )}

        {counts && (
          <div className="card card-pad row" style={{ gap: 24 }}>
            <div><div className="subtle">In progress</div><strong className="num">{fmtInt(counts.active + counts.waiting)}</strong></div>
            <div><div className="subtle">Completed</div><strong className="num">{fmtInt(counts.completed)}</strong></div>
            <div><div className="subtle">Exited early</div><strong className="num">{fmtInt(counts.exited)}</strong></div>
            <div><div className="subtle">Failed</div><strong className="num">{fmtInt(counts.failed)}</strong></div>
            <div><div className="subtle">Last entry</div><span title={fmtDateTime(f.lastEnteredAt)}>{f.lastEnteredAt ? fmtRelative(f.lastEnteredAt) : 'never'}</span></div>
          </div>
        )}

        <Tabs label="Flow sections" value={tab} onChange={setTab}
          tabs={[{ key: 'builder', label: `Builder${dirty ? ' •' : ''}` }, { key: 'runs', label: 'Runs' }, { key: 'simulate', label: 'Simulate', flagship: true }]} />

        {tab === 'builder' && (
          <TabPanel id="builder">
            <div className="stack">
              <MetricsDatalist id={metricsListId} />
              <Card title="Details" id="details" actions={editable ? <>
                <Button variant="danger" onClick={() => setConfirming('delete')}>Delete</Button>
                <Button variant="primary" onClick={() => void save.run()} loading={save.pending} disabled={!dirty || !!nameError}>Save changes</Button>
              </> : null}>
                <div className="stack-sm">
                  <TextField label="Name" value={name} error={nameError} disabled={!editable} maxLength={120}
                    onChange={(e) => { setName(e.target.value); setDirty(true); setSaved(null); }} />
                  <ErrorBanner error={save.error} title="Could not save" />
                  {(issues.length > 0 || (check && (!check.valid || (check.warnings?.length ?? 0) > 0))) && (
                    <Alert tone={check && !check.valid ? 'danger' : 'warn'} title={check && !check.valid ? 'This flow can’t be saved yet' : 'Check before activating'}>
                      <ul className="list-plain">
                        {[...new Set([...issues, ...(check?.errors ?? []).map((e) => (typeof e === 'string' ? e : e.message)), ...(check?.warnings ?? [])])].map((m) => <li key={m}>{m}</li>)}
                      </ul>
                    </Alert>
                  )}
                </div>
              </Card>
              <fieldset disabled={!editable} className="stack" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                <TriggerCard def={def} onChange={change} ctx={ctx} />
                <Card title="Steps" id="steps">
                  <FlowTree def={def} onChange={change} ctx={ctx} />
                </Card>
                <EntryRulesCard def={def} onChange={change} ctx={ctx} />
              </fieldset>
            </div>
          </TabPanel>
        )}
        {tab === 'runs' && <TabPanel id="runs"><RunsPanel brandId={brandId} flowId={flowId} def={f.definition} ctx={ctx} /></TabPanel>}
        {tab === 'simulate' && <TabPanel id="simulate"><SimulatePanel brandId={brandId} flowId={flowId} def={f.definition} dirty={dirty} ctx={ctx} /></TabPanel>}
      </div>
      <ConfirmDialog open={confirming === 'activate'} onClose={() => setConfirming(null)}
        title={f.status === 'paused' ? 'Resume this flow?' : 'Make this flow live?'} confirmLabel={f.status === 'paused' ? 'Resume flow' : 'Activate flow'}
        onConfirm={async () => {
          const r = await api.post<Flow>(bp(brandId, `/flows/${flowId}/activate`));
          flow.setData((prev) => ({ ...prev, ...r }));
          setSaved('Flow is live');
        }}>
        <p>{f.status === 'paused' ? 'Parked runs continue immediately and new people can enter again.' : 'It will start sending to people who trigger it. The current template versions are pinned as the live content.'}</p>
      </ConfirmDialog>
      <ConfirmDialog open={confirming === 'delete'} onClose={() => setConfirming(null)} tone="danger" title={`Delete flow “${f.name}”?`} confirmLabel="Delete flow"
        onConfirm={async () => { await api.del(bp(brandId, `/flows/${flowId}`)); router.push(base); }}>
        <p>Flows that already have runs are archived instead, so their history and report are kept.</p>
      </ConfirmDialog>
    </>
  );
}
