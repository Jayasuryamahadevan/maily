'use client';
import { useParams } from 'next/navigation';
import { CampaignDetail } from '@/components/campaigns/CampaignDetail';

export default function CampaignReportPage() {
  const { campaignId } = useParams<{ campaignId: string }>();
  return <CampaignDetail campaignId={campaignId} />;
}
