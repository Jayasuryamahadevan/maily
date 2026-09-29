'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell, SessionGate, type NavSection } from '@/components/shell/AppShell';
import { Alert } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { useSession } from '@/lib/session';

function OrgShell({ orgId, children }: { orgId: string; children: ReactNode }) {
  const { whoami } = useSession();
  const org = whoami?.orgs.find((o) => o.id === orgId);
  const base = `/o/${orgId}`;
  const nav: NavSection[] = [
    { items: [
      { href: base, label: org?.kind === 'agency' ? 'Portfolio' : 'Overview', icon: org?.kind === 'agency' ? 'portfolio' : 'overview', exact: true },
      { href: `${base}/members`, label: 'Members', icon: 'profiles' },
      { href: `${base}/billing`, label: 'Billing usage', icon: 'billing' },
    ] },
    ...(org && org.brands.length ? [{ title: 'Brands', items: org.brands.map((b) => ({ href: `/b/${b.id}`, label: b.name, icon: 'organization' as const })) }] : []),
  ];
  return (
    <AppShell nav={nav} topbar={<div className="row grow"><Link href="/" className="subtle nowrap">Organizations /</Link><span className="topbar-title">{org?.name ?? 'Organization'}</span>{org && <Badge tone={org.kind === 'agency' ? 'accent' : 'outline'}>{org.kind === 'agency' ? 'Agency' : 'Brand org'}</Badge>}</div>}>
      {org ? children : <Alert tone="danger" title="Organization not found">You’re not a member of this organization, or it doesn’t exist. <Link href="/">Choose another organization</Link>.</Alert>}
    </AppShell>
  );
}

export default function OrgLayout({ children }: { children: ReactNode }) {
  const { orgId } = useParams<{ orgId: string }>();
  return <SessionGate><OrgShell orgId={orgId}>{children}</OrgShell></SessionGate>;
}
