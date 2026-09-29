'use client';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { CheckList } from '@/components/ui/Checks';
import { CopyButton } from '@/components/ui/CopyButton';
import { Alert, EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { TextField } from '@/components/ui/Field';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { listData } from '@/components/settings/util';
import { api, bp } from '@/lib/api';
import { fmtRelative } from '@/lib/format';
import { useApi, useMutation } from '@/lib/hooks';
import type { Domain, DomainCheck, DomainVerifyResult, ListResponse } from '@/lib/types';
import { useConfirm } from '@/components/ui/ConfirmDialog';

function DnsRecords({ d }: { d: Domain }) {
  const failing = new Set((d.checks ?? []).filter((c) => !c.pass).map((c) => c.name));
  const recordCheck: Record<string, string> = { DKIM: 'dkim', SPF: 'spf', DMARC: 'dmarc', Bounce: 'bounce_mx' };
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th scope="col">Type</th><th scope="col">Host / name</th><th scope="col">Value</th><th scope="col">Purpose</th></tr></thead>
        <tbody>
          {d.dnsRecords.map((r) => {
            const key = Object.keys(recordCheck).find((k) => r.purpose.startsWith(k));
            const bad = key ? failing.has(recordCheck[key]!) : false;
            return (
              <tr key={`${r.type}-${r.host}`}>
                <td className="nowrap"><Badge tone={bad ? 'danger' : 'outline'}>{r.type}</Badge></td>
                <td style={{ minWidth: 180 }}>
                  <div className="stack-sm"><code className="break">{r.host}</code><div><CopyButton text={r.host} label="Copy host" /></div></div>
                </td>
                <td style={{ minWidth: 220, maxWidth: 420 }}>
                  <div className="stack-sm"><code className="break">{r.value}</code><div><CopyButton text={r.value} label="Copy value" /></div></div>
                </td>
                <td className="small muted">{r.purpose}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function DomainCard({ brandId, d, canManage, onChanged }: { brandId: string; d: Domain; canManage: boolean; onChanged: () => void }) {
  const { ask, dialog } = useConfirm();
  const [result, setResult] = useState<DomainVerifyResult | null>(null);
  const [msg, setMsg] = useState('');
  const verify = useMutation(async () => {
    const r = await api.post<DomainVerifyResult>(bp(brandId, `/domains/${encodeURIComponent(d.id)}/verify`));
    setResult(r);
    setMsg(r.status === 'verified' ? `${d.domain} is verified.` : `${d.domain}: ${r.checks.filter((c) => !c.pass).length} check(s) failing.`);
    onChanged();
  });
  const remove = useMutation(async () => {
    await api.del(bp(brandId, `/domains/${encodeURIComponent(d.id)}`));
    onChanged();
  });
  const checks: DomainCheck[] = result?.checks ?? d.checks ?? [];
  const status = result?.status ?? d.status;
  const dmarc = checks.find((c) => c.name === 'dmarc');
  return (
    <div className="card-subtle stack">
      {dialog}
      <div className="row-between">
        <div className="row" style={{ gap: 8 }}>
          <strong style={{ fontSize: 15 }}>{d.domain}</strong>
          <StatusBadge status={status} />
          {dmarc && (dmarc.pass ? <Badge tone="ok" icon="✓">DMARC</Badge> : <Badge tone="warn" icon="▲">No DMARC</Badge>)}
        </div>
        <div className="row">
          <span className="subtle">{d.lastCheckedAt ? `Checked ${fmtRelative(d.lastCheckedAt)}` : 'Not checked yet'}</span>
          {canManage && <Button size="sm" variant="primary" loading={verify.pending} onClick={() => void verify.run()}>Verify now</Button>}
          {canManage && (
            <Button size="sm" variant="danger" loading={remove.pending}
              onClick={() => ask({ title: `Remove ${d.domain}?`, body: 'Email from this domain stops immediately and its DKIM key is deleted.', tone: 'danger', confirmLabel: 'Remove domain' }, () => void remove.run())}>Remove</Button>
          )}
        </div>
      </div>
      {status !== 'verified' && (
        <p className="small muted">
          Publish these records at your DNS provider, then press <em>Verify now</em>. DNS changes can take a few minutes to an hour to appear. Relay also re-checks every domain daily;
          a verified domain whose records break stops sending until fixed.
        </p>
      )}
      <DnsRecords d={{ ...d, checks }} />
      {checks.length > 0 && (
        <div>
          <h3 style={{ marginBottom: 6 }}>Check results</h3>
          <CheckList checks={checks} label={`DNS checks for ${d.domain}`} />
          {checks.some((c) => !c.pass && (c.found || c.expected)) && (
            <details className="disclosure mt-2">
              <summary className="small">What we found vs. what we expect</summary>
              <dl className="kv mt-2">
                {checks.filter((c) => !c.pass).map((c) => (
                  <div key={c.name} style={{ display: 'contents' }}>
                    <dt>{c.name.toUpperCase().replace(/_/g, ' ')}</dt>
                    <dd><div className="small">Found: <code className="break">{c.found ?? '(nothing)'}</code></div>{c.expected && <div className="small">Expected: <code className="break">{c.expected}</code></div>}</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
        </div>
      )}
      <ErrorBanner error={verify.error} title="Could not verify" />
      <ErrorBanner error={remove.error} title="Could not remove domain" />
      <LiveRegion>{msg}</LiveRegion>
    </div>
  );
}

export function DomainsSection({ brandId, canManage }: { brandId: string; canManage: boolean }) {
  const q = useApi<ListResponse<Domain> | Domain[]>(bp(brandId, '/domains'));
  const domains = listData<Domain>(q.data);
  const [domain, setDomain] = useState('');
  const add = useMutation(async () => {
    await api.post<Domain>(bp(brandId, '/domains'), { domain: domain.trim() });
    setDomain('');
    q.reload();
  });
  const onSubmit = (e: FormEvent) => { e.preventDefault(); if (domain.trim()) void add.run(); };

  return (
    <Card title="Sending domains" id="domains">
      <div className="stack">
        <p className="muted">
          Gmail, Yahoo and Microsoft reject bulk mail that isn’t authenticated. Each sending domain needs SPF and DKIM (required to send) and DMARC (required by the major
          mailbox providers for bulk senders). Relay generates a DKIM key per domain; only its public half is ever shown.
        </p>
        {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} />
          : !q.data ? <SkeletonRows rows={3} label="Loading sending domains" />
          : domains.length === 0 ? <EmptyState icon="@" title="No sending domain yet">Add the domain you send from (we recommend a subdomain such as <code>mail.yourbrand.com</code>) to get its DNS records.</EmptyState>
          : <div className="stack">{domains.map((d) => <DomainCard key={d.id} brandId={brandId} d={d} canManage={canManage} onChanged={q.reload} />)}</div>}
        {canManage ? (
          <form className="stack-sm" onSubmit={onSubmit}>
            <div className="row" style={{ alignItems: 'flex-end' }}>
              <TextField className="grow" label="Add a domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="mail.yourbrand.com"
                hint="A domain you control. Public mailbox domains (gmail.com, outlook.com…) can’t be authenticated." autoComplete="off" spellCheck={false} maxLength={253} />
              <Button type="submit" variant="primary" loading={add.pending} disabled={!domain.trim()}>Add domain</Button>
            </div>
            <ErrorBanner error={add.error} title="Could not add domain" />
          </form>
        ) : (
          <Alert tone="info">Adding, verifying and removing domains requires the admin or owner role.</Alert>
        )}
      </div>
    </Card>
  );
}
