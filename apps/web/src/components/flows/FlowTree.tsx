'use client';
/** Renders a FlowDefinition as nested cards (no canvas): chains, labelled branches, references and unreachable steps. */
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Alert } from '@/components/ui/Feedback';
import type { FlowDefinition, FlowNode, FlowNodeType } from '@/lib/types';
import {
  countDescendants, deleteOnly, deleteReconnect, deleteSubtree, getPointer, insertAt, isBranching, layoutFlow,
  NODE_TYPES, nodeSummary, TYPE_LABEL, type ChainItem, type Pointer,
} from './graph';
import { NodeForm, type FormCtx } from './NodeForms';

interface TreeProps { def: FlowDefinition; onChange: (d: FlowDefinition) => void; ctx: FormCtx }

const ICON: Record<FlowNodeType, string> = { delay: '◷', wait_for_event: '⧗', condition: '⑂', split: '⚖', send_email: '✉', update_profile: '✎', exit: '⇥' };

export function FlowTree({ def, onChange, ctx }: TreeProps) {
  const [editing, setEditing] = useState<string | null>(null);
  const layout = layoutFlow(def);
  const api: ChainApi = {
    def, ctx, editing,
    setEditing,
    insert: (p, type) => { const r = insertAt(def, p, type); onChange(r.def); if (type !== 'exit') setEditing(r.id); },
    update: (id, n) => onChange({ ...def, nodes: { ...def.nodes, [id]: n } }),
    remove: (id, mode) => {
      onChange(mode === 'reconnect' ? deleteReconnect(def, id) : mode === 'subtree' ? deleteSubtree(def, id) : deleteOnly(def, id));
      if (editing === id) setEditing(null);
    },
    setEntry: (id) => onChange({ ...def, entry: id }),
  };
  return (
    <div className="stack">
      <div className="flow-tree" role="list" aria-label="Flow steps">
        <div className="card-subtle small" role="listitem"><strong>Start</strong> <span className="muted">— trigger fires, entry rules pass</span></div>
        <Chain items={layout.main} api={api} />
      </div>
      {layout.orphans.length > 0 && (
        <section className="stack-sm" aria-labelledby="orphans-title">
          <h3 id="orphans-title">Unreachable steps</h3>
          <Alert tone="warn">These steps are not connected to the start of the flow, so no one will ever reach them. Reconnect them (e.g. make one the first step) or delete them.</Alert>
          {layout.orphans.map((c, i) => <div key={i} className="flow-tree" role="list"><Chain items={c} api={api} orphan /></div>)}
        </section>
      )}
    </div>
  );
}

interface ChainApi {
  def: FlowDefinition; ctx: FormCtx; editing: string | null;
  setEditing: (id: string | null) => void;
  insert: (p: Pointer, t: FlowNodeType) => void;
  update: (id: string, n: FlowNode) => void;
  remove: (id: string, mode: 'reconnect' | 'subtree' | 'only') => void;
  setEntry: (id: string) => void;
}

function Chain({ items, api, orphan }: { items: ChainItem[]; api: ChainApi; orphan?: boolean }) {
  return (
    <>
      {items.map((it, i) => (
        <div key={i} className="stack-sm" style={{ gap: 6 }} role="listitem">
          {it.via && <AddStep via={it.via} api={api} />}
          {it.kind === 'end' && <div className="flow-end">● End of path{items.length === 1 && it.via?.key === 'entry' ? ' — add the first step above' : ''}</div>}
          {it.kind === 'ref' && (
            <div className="flow-end"><span aria-hidden="true">↪</span> continues at <a href={`#node-${it.id}`}>{TYPE_LABEL[api.def.nodes[it.id]!.type]} · <code>{it.id}</code></a></div>
          )}
          {it.kind === 'node' && <NodeCard id={it.id} api={api} orphan={orphan && i === 0} branches={it.branches} />}
        </div>
      ))}
    </>
  );
}

function AddStep({ via, api }: { via: Pointer; api: ChainApi }) {
  const [open, setOpen] = useState(false);
  const target = getPointer(api.def, via);
  const where = via.key === 'entry' ? 'at the start' : `after ${via.from}${via.key !== 'next' ? ` (${via.key})` : ''}`;
  return (
    <div className="row" style={{ paddingLeft: 12 }}>
      <span className="flow-connector" aria-hidden="true" style={{ margin: 0 }} />
      {!open ? (
        <Button size="sm" variant="ghost" onClick={() => setOpen(true)} aria-label={`Add step ${where}`}>+ Add step</Button>
      ) : (
        <div className="row card-subtle" role="group" aria-label={`Choose step type to add ${where}`}>
          {NODE_TYPES.filter((t) => t.type !== 'exit' || target === null).map((t) => (
            <Button key={t.type} size="sm" title={t.help} onClick={() => { api.insert(via, t.type); setOpen(false); }}>
              <span aria-hidden="true">{ICON[t.type]}</span> {t.label}
            </Button>
          ))}
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
        </div>
      )}
    </div>
  );
}

function NodeCard({ id, api, branches, orphan }: { id: string; api: ChainApi; branches: { edge: { key: string; label: string }; chain: ChainItem[] }[]; orphan?: boolean }) {
  const node = api.def.nodes[id]!;
  const [confirm, setConfirm] = useState(false);
  const editing = api.editing === id;
  const branching = isBranching(node);
  const descendants = countDescendants(api.def, id);
  const formId = `node-form-${id}`;
  return (
    <>
      <article className="flow-node" id={`node-${id}`} aria-current={editing ? 'true' : undefined} aria-labelledby={`node-title-${id}`}>
        <div className="flow-node-head">
          <span aria-hidden="true">{ICON[node.type]}</span>
          <span className="flow-node-type">{TYPE_LABEL[node.type]}</span>
          <code className="subtle">{id}</code>
          <span id={`node-title-${id}`} className="grow" style={{ minWidth: 160 }}>{nodeSummary(node, api.ctx)}</span>
          <div className="row">
            {orphan && <Button size="sm" onClick={() => api.setEntry(id)} title="Make this the first step (the current first step becomes unreachable)">Make first step</Button>}
            {node.type !== 'exit' && (
              <Button size="sm" aria-expanded={editing} aria-controls={formId} onClick={() => api.setEditing(editing ? null : id)}>{editing ? 'Done' : 'Edit'}</Button>
            )}
            <Button size="sm" variant="danger" onClick={() => (branching || descendants === 0 ? setConfirm(!confirm) : api.remove(id, 'reconnect'))}
              aria-expanded={branching ? confirm : undefined} aria-label={`Delete step ${id}`}>Delete</Button>
          </div>
        </div>
        {confirm && (
          <div className="card-body" style={{ borderTop: '1px solid var(--border)' }} role="group" aria-label={`Confirm delete ${id}`}>
            <p className="small">Delete <code>{id}</code>{descendants > 0 ? ` — it has ${descendants} step${descendants > 1 ? 's' : ''} after it.` : '?'}</p>
            <div className="row mt-2">
              {descendants > 0 && <Button size="sm" variant="danger" onClick={() => api.remove(id, 'subtree')}>Delete step and everything after it</Button>}
              {descendants > 0 && <Button size="sm" onClick={() => api.remove(id, 'only')}>Delete only this step (keep the rest as unreachable)</Button>}
              {descendants === 0 && <Button size="sm" variant="danger" onClick={() => api.remove(id, 'reconnect')}>Delete</Button>}
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
            </div>
          </div>
        )}
        {editing && (
          <div id={formId} className="card-body" style={{ borderTop: '1px solid var(--border)' }}>
            <NodeForm node={node} onChange={(n) => api.update(id, n)} ctx={api.ctx} />
          </div>
        )}
      </article>
      {branches.length > 0 && (
        <div className="flow-branches">
          {branches.map((b) => (
            <div key={b.edge.key} className="stack-sm" style={{ gap: 6 }} role="list" aria-label={`${id}: ${b.edge.label}`}>
              <div className="flow-branch-label">{b.edge.label}</div>
              <Chain items={b.chain} api={api} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}
