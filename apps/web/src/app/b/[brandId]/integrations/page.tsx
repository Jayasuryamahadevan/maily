'use client';
import { PageHeader } from '@/components/ui/Card';
import { ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { ShopifyCard } from '@/components/integrations/ShopifyCard';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import type { Integration } from '@/lib/types';

export default function IntegrationsPage() {
  const { brandId } = useBrand();
  const q = useApi<{ data: Integration[] } | Integration[]>(bp(brandId, '/integrations'));
  const list = Array.isArray(q.data) ? q.data : q.data?.data;
  const shopify = list?.find((i) => i.type === 'shopify');
  return (
    <>
      <PageHeader title="Integrations" description="Connect the systems Relay reads from. Webhooks are acknowledged fast, deduplicated, and reconciled nightly." />
      <div aria-live="polite">
        {q.error && !q.data ? <ErrorBanner error={q.error} onRetry={q.reload} title="Couldn’t load integrations" />
          : !q.data ? <div className="card card-pad"><SkeletonRows rows={5} /></div>
          : <ShopifyCard brandId={brandId} integration={shopify} />}
      </div>
    </>
  );
}
