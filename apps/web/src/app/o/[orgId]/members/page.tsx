'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { PageHeader } from '@/components/ui/Card';
import { OrgMembers } from '@/components/org/OrgMembers';
import { useSession } from '@/lib/session';

export default function OrgMembersPage() {
  const { orgId } = useParams<{ orgId: string }>();
  const { whoami } = useSession();
  const org = whoami?.orgs.find((o) => o.id === orgId);
  if (!org) return null;
  return (
    <>
      <PageHeader title="Members" breadcrumbs={<Link href={`/o/${orgId}`}>{org.name}</Link>}
        description="Everyone with access to this organization. Restrict a member to specific brands to keep agency clients’ data separate." />
      <OrgMembers org={org} />
    </>
  );
}
