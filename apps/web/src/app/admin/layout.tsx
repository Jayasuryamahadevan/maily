'use client';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AppShell, SessionGate, type NavSection } from '@/components/shell/AppShell';
import { Alert } from '@/components/ui/Feedback';
import { Badge } from '@/components/ui/Status';
import { useSession } from '@/lib/session';

const NAV: NavSection[] = [
  { items: [{ href: '/admin', label: 'Platform overview', icon: 'overview', exact: true }] },
  { title: 'Trust & safety', items: [
    { href: '/admin/reviews', label: 'Review queue', icon: 'review' },
    { href: '/admin/deliverability', label: 'Deliverability', icon: 'deliverability' },
  ] },
  { title: 'Directory', items: [{ href: '/admin/brands', label: 'Orgs & brands', icon: 'organization' }] },
  { title: 'Operations', items: [
    { href: '/admin/queues', label: 'Queues & dead letters', icon: 'queues' },
    { href: '/admin/webhooks', label: 'Inbound webhooks', icon: 'webhooks' },
  ] },
];

function StaffShell({ children }: { children: ReactNode }) {
  const { whoami } = useSession();
  return (
    <AppShell nav={NAV} topbar={<div className="row grow"><span className="topbar-title">Relay staff console</span><Badge tone="warn" icon="⛨">Read-only support access</Badge></div>}>
      {whoami?.isStaff ? children : (
        <Alert tone="danger" title="Staff only">This console is for Relay platform staff. <Link href="/">Back to your organizations</Link>.</Alert>
      )}
    </AppShell>
  );
}

export default function AdminLayout({ children }: { children: ReactNode }) {
  return <SessionGate><StaffShell>{children}</StaffShell></SessionGate>;
}
