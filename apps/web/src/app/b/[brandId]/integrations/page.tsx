'use client';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/ui/Card';
import { Alert, ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { ShopifyCard } from '@/components/integrations/ShopifyCard';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import type { Integration } from '@/lib/types';

interface IntegrationsResponse { data: Integration[]; providers?: { shopify?: { configured: boolean } } }

/** `?error=` codes set by the API's install/callback redirects (apps/api/src/routes/integrations.ts). */
const OAUTH_ERRORS: Record<string, string> = {
  not_configured: 'The Shopify app is not configured on this server. Ask your Relay administrator to set SHOPIFY_API_KEY and SHOPIFY_API_SECRET.',
  invalid_shop: 'That isn’t a valid myshopify.com store domain.',
  forbidden: 'You need admin access to this brand to connect a store.',
  not_found: 'You need admin access to this brand to connect a store.',
  state_expired: 'The connection took longer than 10 minutes and expired. Start again.',
  shop_mismatch: 'Shopify returned a different store than the one you entered. Start again with the correct store domain.',
  token_exchange_failed: 'Shopify didn’t issue an access token. Start again; if it keeps failing, check the app credentials.',
  missing_scopes: 'Shopify granted fewer permissions than Relay needs. Reconnect and approve every requested permission.',
  shop_connected_elsewhere: 'This store is already connected to another Relay brand. Disconnect it there first, then connect it here.',
};

type Banner = { tone: 'ok' | 'danger'; title: string; text: string };

/** Reads the one-shot OAuth result from the URL, then removes it so a reload doesn't repeat the banner. */
function useOAuthResult(): [Banner | null, () => void] {
  const [banner, setBanner] = useState<Banner | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get('connected');
    const error = params.get('error');
    if (!connected && !error) return;
    if (error) setBanner({ tone: 'danger', title: 'Shopify wasn’t connected', text: OAUTH_ERRORS[error] ?? 'The connection failed. Please try again.' });
    else setBanner({ tone: 'ok', title: 'Shopify connected', text: 'Historical customers, orders and products are importing now. Live webhooks keep them current from here on.' });
    params.delete('connected');
    params.delete('error');
    const qs = params.toString();
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
  }, []);
  return [banner, () => setBanner(null)];
}

export default function IntegrationsPage() {
  const { brandId } = useBrand();
  const q = useApi<IntegrationsResponse>(bp(brandId, '/integrations'));
  const [banner, dismiss] = useOAuthResult();
  const list = q.data?.data;
  const shopify = list?.find((i) => i.type === 'shopify');
  // Older API builds don't send `providers`; assume configured and let the install endpoint explain.
  const configured = q.data?.providers?.shopify?.configured ?? true;
  return (
    <>
      <PageHeader title="Integrations" description="Connect the systems Relay reads from. Webhooks are acknowledged fast, deduplicated, and reconciled nightly." />
      <div className="stack" aria-live="polite">
        {banner && (
          <Alert tone={banner.tone} title={banner.title} actions={<button type="button" className="btn btn-sm btn-ghost" onClick={dismiss}>Dismiss</button>}>
            {banner.text}
          </Alert>
        )}
        {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load integrations" />
          : !q.data ? <div className="card card-pad"><SkeletonRows rows={5} /></div>
          : <ShopifyCard brandId={brandId} integration={shopify} configured={configured} onChange={q.reload} />}
      </div>
    </>
  );
}
