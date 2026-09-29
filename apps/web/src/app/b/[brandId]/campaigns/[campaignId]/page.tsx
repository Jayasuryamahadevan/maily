'use client';
import { useParams } from 'next/navigation';
import { CampaignDetail } from '@/components/campaigns/CampaignDetail';
import { CampaignWizard } from '@/components/campaigns/CampaignWizard';
import { ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { bp } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import type { Campaign } from '@/lib/types';

/** Drafts open in the wizard; anything past draft shows status, actions and the report. */
export default function CampaignPage() {
  const { brandId, campaignId } = useParams<{ brandId: string; campaignId: string }>();
  const q = useApi<Campaign>(bp(brandId, `/campaigns/${campaignId}`));
  if (q.error && !q.data) return <ErrorBanner error={q.error} onRetry={q.reload} />;
  if (!q.data) return <div className="card card-pad"><SkeletonRows rows={8} label="Loading campaign" /></div>;
  return q.data.status === 'draft' ? <CampaignWizard campaignId={campaignId} /> : <CampaignDetail campaignId={campaignId} />;
}
