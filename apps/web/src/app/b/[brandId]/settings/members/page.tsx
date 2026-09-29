'use client';
import Link from 'next/link';
import { OrgMembers } from '@/components/org/OrgMembers';
import { Alert } from '@/components/ui/Feedback';
import { useBrand } from '@/lib/brand';

export default function MembersPage() {
  const { org } = useBrand();
  if (!org) return <Alert tone="warn">Organization details are unavailable for this brand, so members can’t be shown.</Alert>;
  return (
    <div className="stack-lg">
      <p className="muted">
        Members belong to the organization <strong>{org.name}</strong>{org.kind === 'agency' ? ' (agency)' : ''}. Access can be limited to specific brands — useful for agencies whose client contracts forbid mixing data.
        {' '}Manage everything for the organization in the <Link href={`/o/${org.id}/members`}>organization console</Link>.
      </p>
      <OrgMembers org={org} />
    </div>
  );
}
