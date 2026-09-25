'use client';
import Link from 'next/link';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { ExplainView } from '@/components/profiles/ExplainView';
import { ProfileOverview } from '@/components/profiles/ProfileOverview';
import { fullName } from '@/components/profiles/reasons';
import { TimelineView } from '@/components/profiles/TimelineView';
import { PageHeader } from '@/components/ui/Card';
import { ErrorBanner, SkeletonRows } from '@/components/ui/Feedback';
import { Badge, StatusBadge } from '@/components/ui/Status';
import { TabPanel, Tabs } from '@/components/ui/Tabs';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { humanize } from '@/lib/format';
import { isNotFound, useApi } from '@/lib/hooks';
import type { Profile } from '@/lib/types';

type TabKey = 'overview' | 'timeline' | 'explain';
const TABS: { key: TabKey; label: string; flagship?: boolean }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'timeline', label: 'Timeline' },
  { key: 'explain', label: 'Explain — why?', flagship: true },
];

function ProfileDetail() {
  const { brandId } = useBrand();
  const { profileId } = useParams<{ profileId: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const raw = search.get('tab');
  const tab: TabKey = raw === 'timeline' || raw === 'explain' ? raw : 'overview';
  const setTab = (k: TabKey) => router.replace(`${pathname}?tab=${k}`, { scroll: false });

  const q = useApi<Profile>(bp(brandId, `/profiles/${profileId}`));
  const p = q.data;
  const back = <Link href={`/b/${brandId}/profiles`}>Profiles</Link>;

  if (q.error && !p) {
    return (
      <>
        <PageHeader title="Profile" breadcrumbs={back} />
        <ErrorBanner title={isNotFound(q.errorObj) ? 'Profile not found' : 'Could not load profile'} error={q.error} onRetry={q.reload} />
      </>
    );
  }
  if (!p) return <><PageHeader title="Profile" breadcrumbs={back} /><SkeletonRows rows={6} label="Loading profile" /></>;

  const name = fullName(p);
  return (
    <>
      <PageHeader
        breadcrumbs={back}
        title={<span className="break">{p.email ?? name ?? p.externalId ?? p.id}</span>}
        description={
          <span className="row" style={{ marginTop: 4 }}>
            {name && p.email && <span>{name}</span>}
            <StatusBadge status={p.emailConsent} />
            {p.suppression && <Badge tone="danger" icon="⊘">Suppressed: {humanize(p.suppression.reason)}</Badge>}
          </span>
        }
      />
      <Tabs label="Profile sections" tabs={TABS} value={tab} onChange={setTab} />
      <TabPanel id={tab}>
        {tab === 'overview' && <ProfileOverview brandId={brandId} profile={p} onChange={(np) => q.setData(np)} />}
        {tab === 'timeline' && <TimelineView brandId={brandId} profileId={p.id} />}
        {tab === 'explain' && <ExplainView brandId={brandId} profileId={p.id} />}
      </TabPanel>
    </>
  );
}

export default function ProfilePage() {
  return <Suspense fallback={<SkeletonRows rows={6} label="Loading profile" />}><ProfileDetail /></Suspense>;
}
