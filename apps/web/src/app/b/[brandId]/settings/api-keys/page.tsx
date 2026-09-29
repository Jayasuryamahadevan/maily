'use client';
import { useState, type FormEvent } from 'react';
import { ScopePicker } from '@/components/settings/ScopePicker';
import { HIGH_RISK_SCOPES, listData } from '@/components/settings/util';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { CopyButton } from '@/components/ui/CopyButton';
import { Alert, EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDate, fmtRelative } from '@/lib/format';
import { useApi, useMutation } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import { AGENT_DEFAULT_SCOPES, READ_SCOPES, type ApiKey, type CreatedApiKey, type ListResponse } from '@/lib/types';
import { useConfirm } from '@/components/ui/ConfirmDialog';

export default function ApiKeysPage() {
  const { ask, dialog } = useConfirm();
  const { brandId, role } = useBrand();
  const keysQ = useApi<ListResponse<ApiKey> | ApiKey[]>(bp(brandId, '/api-keys'));
  const keys = listData<ApiKey>(keysQ.data).filter((k) => !k.revokedAt);
  const canManage = roleAtLeast(role, 'admin');

  const [name, setName] = useState('');
  const [isAgent, setIsAgent] = useState(false);
  const [expires, setExpires] = useState('');
  const [scopes, setScopes] = useState<string[]>([...READ_SCOPES]);
  const [secret, setSecret] = useState<CreatedApiKey | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const create = useMutation(async () => {
    const body: Record<string, unknown> = { name: name.trim(), scopes, isAgent };
    if (expires) body.expiresInDays = Number(expires);
    const r = await api.post<CreatedApiKey>(bp(brandId, '/api-keys'), body);
    setSecret(r);
    setName(''); setExpires('');
    keysQ.reload();
    return r;
  });
  const revoke = useMutation(async (k: ApiKey) => {
    await api.del(bp(brandId, `/api-keys/${encodeURIComponent(k.id)}`));
    setMsg(`Revoked “${k.name}”.`);
    keysQ.reload();
  });

  const agentPreset = () => { setIsAgent(true); setScopes([...AGENT_DEFAULT_SCOPES]); if (!name) setName('AI agent'); };
  const risky = scopes.filter((s) => HIGH_RISK_SCOPES[s]);
  const onSubmit = (e: FormEvent) => { e.preventDefault(); if (name.trim() && scopes.length) void create.run(); };

  return (
    <div className="stack-lg">
      {dialog}
      {secret && (
        <div className="secret-box stack-sm" role="alert">
          <strong>New key “{secret.key.name}” created. This is the only time you’ll see this secret.</strong>
          <p>Copy it now and store it in a secret manager. Relay stores only a hash and cannot show it again.</p>
          <div className="row"><code className="break grow">{secret.secret}</code><CopyButton text={secret.secret} label="Copy secret" /></div>
          <div><Button variant="primary" size="sm" onClick={() => setSecret(null)}>I’ve saved it — hide secret</Button></div>
        </div>
      )}

      <Card title="Active keys" id="keys" pad={false}>
        {keysQ.error && !keysQ.data ? <div className="card-body"><ErrorBanner error={keysQ.error} onRetry={keysQ.reload} /></div>
          : !keysQ.data ? <div className="card-body"><SkeletonRows rows={3} label="Loading API keys" /></div>
          : keys.length === 0 ? <EmptyState icon="⚿" title="No API keys">Create a key to connect a server, script or AI agent to this brand. Keys are bound to one brand and a list of scopes.</EmptyState>
          : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Name</th><th scope="col">Scopes</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Expires</th>{canManage && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
                <tbody>
                  {keys.map((k) => {
                    const kr = k.scopes.filter((s) => HIGH_RISK_SCOPES[s]);
                    return (
                      <tr key={k.id}>
                        <td>
                          <div className="row" style={{ gap: 6 }}><strong>{k.name}</strong>{k.isAgent && <Badge tone="accent" icon="✦">AI agent</Badge>}</div>
                          {k.prefix && <code className="subtle">{k.prefix}…</code>}
                        </td>
                        <td>
                          <details className="disclosure">
                            <summary>{k.scopes.length} scope{k.scopes.length === 1 ? '' : 's'}{kr.length > 0 && <Badge tone="danger" icon="▲">{kr.length} high risk</Badge>}</summary>
                            <div className="row mt-2" style={{ gap: 4 }}>{k.scopes.map((s) => <Badge key={s} tone={HIGH_RISK_SCOPES[s] ? 'danger' : 'outline'}>{s}</Badge>)}</div>
                          </details>
                        </td>
                        <td className="nowrap">{fmtDate(k.createdAt)}</td>
                        <td className="nowrap">{k.lastUsedAt ? fmtRelative(k.lastUsedAt) : <span className="subtle">Never</span>}</td>
                        <td className="nowrap">{k.expiresAt ? fmtDate(k.expiresAt) : <span className="subtle">No expiry</span>}</td>
                        {canManage && (
                          <td className="right">
                            <Button size="sm" variant="danger" loading={revoke.pending} onClick={() => ask({ title: `Revoke “${k.name}”?`, body: 'Anything using it will stop working immediately. This cannot be undone.', tone: 'danger', confirmLabel: 'Revoke key' }, () => void revoke.run(k))}>Revoke</Button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
      </Card>
      <ErrorBanner error={revoke.error} title="Could not revoke key" />
      <LiveRegion>{msg}</LiveRegion>

      {canManage ? (
        <Card title="Create a key" id="create">
          <form className="stack" onSubmit={onSubmit}>
            <Alert tone="info" title="Connecting an AI agent?" actions={<Button variant="primary" onClick={agentPreset}>✦ Use AI agent preset</Button>}>
              The preset grants read access to everything plus drafting (segments, templates, campaigns, flows). The agent can prepare work but can
              never send or activate: campaigns it schedules wait in <em>pending approval</em> until a human approves them here. Every agent action is audit-logged.
            </Alert>
            <div className="form-grid">
              <TextField label="Key name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Storefront server" />
              <TextField label="Expires in (days)" type="number" min={1} max={3650} value={expires} onChange={(e) => setExpires(e.target.value)} hint="Leave empty for no expiry." />
              <Checkbox className="span-2" label="This key is used by an AI agent" checked={isAgent} onChange={(e) => setIsAgent(e.target.checked)} hint="Marks its actions as agent actions in the audit log." />
            </div>
            <div className="row-between">
              <h3>Scopes ({scopes.length})</h3>
              <div className="row">
                <Button size="sm" onClick={() => setScopes([...new Set([...scopes, ...READ_SCOPES])])}>Select all read</Button>
                <Button size="sm" variant="ghost" onClick={() => setScopes([])}>Clear</Button>
              </div>
            </div>
            <ScopePicker value={scopes} onChange={setScopes} />
            {risky.length > 0 && (
              <Alert tone="warn" title={`High-risk scopes selected (${risky.length})`}>
                <ul className="list-disc">{risky.map((s) => <li key={s}><code>{s}</code> — {HIGH_RISK_SCOPES[s]}</li>)}</ul>
                {isAgent && <p className="mt-2"><strong>This is an agent key.</strong> Granting these removes the human-approval safety net.</p>}
              </Alert>
            )}
            <ErrorBanner error={create.error} title="Could not create key" />
            <div className="row">
              <Button type="submit" variant="primary" loading={create.pending} disabled={!name.trim() || scopes.length === 0}>Create key</Button>
              {scopes.length === 0 && <span className="subtle">Select at least one scope.</span>}
            </div>
          </form>
        </Card>
      ) : (
        <Alert tone="info">Creating and revoking API keys requires the admin or owner role.</Alert>
      )}
    </div>
  );
}
