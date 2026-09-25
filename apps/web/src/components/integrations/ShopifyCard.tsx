'use client';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { TextField } from '@/components/ui/Field';
import { Alert } from '@/components/ui/Feedback';
import { StatusBadge } from '@/components/ui/Status';
import { Unavailable } from '@/components/ui/Tooltip';
import { fmtDateTime, fmtInt, fmtPct, fmtRelative, humanize } from '@/lib/format';
import type { Integration } from '@/lib/types';

export function normalizeShop(input: string): string {
  let s = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (s && !s.includes('.')) s = `${s}.myshopify.com`;
  return s;
}
export const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

function When({ iso, none }: { iso?: string | null; none: string }) {
  if (!iso) return <Unavailable reason={none} />;
  return <span title={fmtDateTime(iso)}>{fmtRelative(iso)} <span className="subtle">({fmtDateTime(iso)})</span></span>;
}

function ConnectForm({ brandId, initial, label }: { brandId: string; initial?: string; label: string }) {
  const [shop, setShop] = useState(initial ?? '');
  const [err, setErr] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const s = normalizeShop(shop);
    if (!SHOP_RE.test(s)) { setErr('Enter your store’s myshopify.com domain, e.g. acme.myshopify.com'); return; }
    setErr(null);
    window.location.assign(`/api/v1/integrations/shopify/install?brandId=${encodeURIComponent(brandId)}&shop=${encodeURIComponent(s)}`);
  };
  return (
    <form onSubmit={submit} className="row" style={{ alignItems: 'flex-end' }} noValidate>
      <TextField label="Shop domain" className="grow" placeholder="your-store.myshopify.com" value={shop} error={err} onChange={(e) => setShop(e.target.value)}
        hint="Find it in Shopify admin → Settings → Domains. You’ll approve access on Shopify." autoComplete="off" spellCheck={false} />
      <Button type="submit" variant="primary">{label}</Button>
    </form>
  );
}

export function ShopifyCard({ brandId, integration }: { brandId: string; integration: Integration | undefined }) {
  const [reconnect, setReconnect] = useState(false);
  const connected = integration?.status === 'connected';
  const bf = integration?.backfill;
  const progress = bf && typeof bf.processed === 'number' && typeof bf.total === 'number' && bf.total > 0 ? bf.processed / bf.total : null;
  return (
    <Card title="Shopify" id="shopify" actions={<StatusBadge status={integration?.status ?? 'disconnected'} label={integration ? humanize(integration.status) : 'Not connected'} />}>
      {!integration || !connected ? (
        <div className="stack">
          {integration?.error && <Alert tone="danger" title="Connection problem">{integration.error}</Alert>}
          <p className="muted">Connect your store to sync customers, orders, carts and browse events, and to attribute real orders to human clicks.</p>
          <ConnectForm brandId={brandId} initial={integration?.shop ?? undefined} label={integration ? 'Reconnect Shopify' : 'Connect Shopify'} />
        </div>
      ) : (
        <div className="stack">
          {integration.error && <Alert tone="warn" title="Recent error">{integration.error}</Alert>}
          <dl className="kv">
            <dt>Store</dt><dd><code>{integration.shop ?? '—'}</code></dd>
            <dt>Connected</dt><dd><When iso={integration.connectedAt} none="Connection time not recorded" /></dd>
            <dt>Historical backfill</dt>
            <dd>
              {bf ? (
                <span className="row">
                  <StatusBadge status={bf.status} />
                  {typeof bf.processed === 'number' && <span className="num">{fmtInt(bf.processed)}{typeof bf.total === 'number' ? ` of ${fmtInt(bf.total)}` : ''} records{progress !== null ? ` (${fmtPct(progress, 0)})` : ''}</span>}
                  {bf.completedAt && <span className="subtle">finished {fmtRelative(bf.completedAt)}</span>}
                  {!bf.completedAt && bf.startedAt && <span className="subtle">started {fmtRelative(bf.startedAt)}</span>}
                </span>
              ) : <Unavailable reason="Backfill hasn’t started yet" />}
            </dd>
            <dt>Last webhook</dt><dd><When iso={integration.lastWebhookAt} none="No webhooks received yet" /></dd>
            <dt>Last reconciliation</dt>
            <dd>
              <When iso={integration.lastReconciliationAt} none="No reconciliation run yet" />
              {integration.lastReconciliation && (
                <div className="subtle">
                  {[typeof integration.lastReconciliation.checked === 'number' && `${fmtInt(integration.lastReconciliation.checked)} orders checked`,
                    typeof integration.lastReconciliation.missing === 'number' && `${fmtInt(integration.lastReconciliation.missing)} missing from webhooks`,
                    typeof integration.lastReconciliation.repaired === 'number' && `${fmtInt(integration.lastReconciliation.repaired)} repaired`].filter(Boolean).join(' · ')}
                  {integration.lastReconciliation.detail && <div>{integration.lastReconciliation.detail}</div>}
                </div>
              )}
            </dd>
          </dl>
          <p className="subtle">Why reconciliation? Shopify webhooks can arrive late, out of order, or not at all — and Shopify removes a subscription after repeated failures. Every night Relay compares its orders against Shopify’s API and repairs anything missed, so attribution and flows use complete data.</p>
          <div>
            {reconnect ? <ConnectForm brandId={brandId} initial={integration.shop ?? undefined} label="Reconnect" />
              : <Button size="sm" onClick={() => setReconnect(true)}>Reconnect or change store</Button>}
          </div>
        </div>
      )}
    </Card>
  );
}
