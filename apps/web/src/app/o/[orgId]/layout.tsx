'use client';
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell, SessionGate, type NavSection } from '@/components/shell/AppShell';
import { Badge } from '@/components/ui/Status';
import { useSession } from '@/lib/session';

function OrgShell({ orgId, children }: { orgId: string; children: ReactNode }) {
  const { whoami } = useSession();
  const org = whoami?.orgs.find((o) => o.id === orgId);
  const nav: NavSection[] = [
    { items: [{ href: `/o/${orgId}`, label: 'Portfolio', icon: '▦', exact: true }] },
    ...(org && org.brands.length ? [{ title: 'Brands', items: org.brands.map((b) => ({ href: `/b/${b.id}`, label: b.name, icon: '◆' })) }] : []),
  ];
  return (
    <AppShell nav={nav} topbar={<div className="row grow"><span className="topbar-title">{org?.name ?? 'Organization'}</span>{org && <Badge tone={org.kind === 'agency' ? 'accent' : 'outline'}>{org.kind === 'agency' ? 'Agency' : 'Brand org'}</Badge>}</div>}>
      {children}
    </AppShell>
  );
}

export default function OrgLayout({ children }: { children: ReactNode }) {
  const { orgId } = useParams<{ orgId: string }>();
  return <SessionGate><OrgShell orgId={orgId}>{children}</OrgShell></SessionGate>;
}
