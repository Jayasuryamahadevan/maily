'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/Card';
import { EmptyState, ErrorBanner, SkeletonCards } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { ImportFlowButton, flowIdOf } from '@/components/flows/ImportFlowButton';
import { BLANK_FLOW, triggerSummary } from '@/components/flows/graph';
import { api, bp } from '@/lib/api';
import { useApi, useMutation } from '@/lib/hooks';
import { useLists } from '@/lib/lookups';
import type { Flow, FlowDefinition, FlowLibraryItem } from '@/lib/types';

type LibraryResponse = FlowLibraryItem[] | { data: FlowLibraryItem[] };

export default function NewFlowPage() {
  const { brandId } = useParams<{ brandId: string }>();
  const router = useRouter();
  const lib = useApi<LibraryResponse>(bp(brandId, '/flow-library'));
  const lists = useLists(brandId);
  const ctx = { lists: lists.data?.data };
  const items = lib.data ? (Array.isArray(lib.data) ? lib.data : lib.data.data ?? []) : undefined;
  const [blankName, setBlankName] = useState('Untitled flow');
  const [pendingId, setPendingId] = useState<string | null>(null);
  // `?library=<id>` (from an opportunity) highlights that template.
  const [focusId, setFocusId] = useState<string | null>(null);
  useEffect(() => { setFocusId(new URLSearchParams(window.location.search).get('library')); }, []);
  const libraryLoaded = items !== undefined;
  useEffect(() => {
    if (focusId && libraryLoaded) document.getElementById(`lib-${focusId}`)?.scrollIntoView({ block: 'center' });
  }, [focusId, libraryLoaded]);

  const create = useMutation(async (name: string, definition: FlowDefinition, templates?: unknown[]) => {
    const r = templates && templates.length
      ? await api.post<Flow>(bp(brandId, '/flows/import'), { relayFlow: 1, name, definition, templates })
      : await api.post<Flow>(bp(brandId, '/flows'), { name, definition });
    const id = flowIdOf(r);
    if (id) router.push(`/b/${brandId}/flows/${id}`);
    return r;
  });

  const use = (key: string, name: string, def: FlowDefinition, templates?: unknown[]) => {
    setPendingId(key);
    void create.run(name, def, templates).finally(() => setPendingId(null));
  };

  return (
    <>
      <PageHeader title="New flow" breadcrumbs={<Link href={`/b/${brandId}/flows`}>Flows</Link>}
        description="Start from a template (you can edit everything before it goes live), start blank, or import a flow JSON."
        actions={<ImportFlowButton brandId={brandId} />} />
      <div className="stack-lg">
        <ErrorBanner error={create.error} title="Couldn’t create the flow" />
        <section className="card card-pad stack-sm" aria-labelledby="blank-title">
          <h2 id="blank-title">Start blank</h2>
          <p className="muted">Triggered by “Started Checkout”, re-entry at most once per 7 days. Change anything in the editor.</p>
          <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={(e) => { e.preventDefault(); use('__blank', blankName.trim() || 'Untitled flow', BLANK_FLOW); }}>
            <TextField label="Flow name" value={blankName} onChange={(e) => setBlankName(e.target.value)} required />
            <Button type="submit" variant="primary" loading={pendingId === '__blank'} disabled={pendingId !== null}>Create blank flow</Button>
          </form>
        </section>

        <section aria-labelledby="lib-title" className="stack">
          <h2 id="lib-title">Flow library</h2>
          {lib.error ? <ErrorBanner error={lib.error} onRetry={lib.reload} />
            : !items ? <SkeletonCards count={6} height={140} />
            : items.length === 0 ? <div className="card"><EmptyState title="No templates available">The flow library is empty. Start blank instead.</EmptyState></div>
            : (
              <ul className="grid grid-cards list-plain">
                {items.map((it) => {
                  const nodes = it.definition ? Object.values(it.definition.nodes ?? {}) : [];
                  const emails = nodes.filter((n) => n.type === 'send_email').length;
                  return (
                    <li key={it.id} id={`lib-${it.id}`} className="card gallery-card" aria-current={focusId === it.id ? 'true' : undefined}
                      style={focusId === it.id ? { outline: '2px solid var(--accent, currentColor)', outlineOffset: 2 } : undefined}>
                      <h3>{it.name}</h3>
                      <p>{it.description ?? 'No description.'}</p>
                      <div className="subtle">{triggerSummary(it.definition?.trigger, ctx)}</div>
                      {it.requires?.map((r) => <p key={r} className="small">⚑ {r}</p>)}
                      <div className="row">
                        <Badge tone="outline">{nodes.length} steps</Badge>
                        <Badge tone="outline">{emails} email{emails === 1 ? '' : 's'}</Badge>
                        {(it.definition?.holdoutPercent ?? 0) > 0 && <Badge tone="info">{it.definition.holdoutPercent}% holdout</Badge>}
                        {it.tags?.map((t) => <Badge key={t}>{t}</Badge>)}
                      </div>
                      <div>
                        <Button variant="primary" size="sm" loading={pendingId === it.id} disabled={pendingId !== null}
                          onClick={() => use(it.id, it.name, it.definition, it.templates)} aria-label={`Use template ${it.name}`}>Use template</Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
        </section>
      </div>
    </>
  );
}
