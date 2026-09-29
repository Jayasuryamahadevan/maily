'use client';
import Link from 'next/link';
import { useParams, usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { PageHeader } from '@/components/ui/Card';

const SECTIONS = [
  { path: '', label: 'General' },
  { path: '/api-keys', label: 'API keys' },
  { path: '/members', label: 'Members' },
  { path: '/security', label: 'Security' },
  { path: '/subscriptions', label: 'Subscriptions' },
  { path: '/audit', label: 'Audit log' },
  { path: '/exports', label: 'Data export' },
  { path: '/billing', label: 'Billing' },
];

export default function SettingsLayout({ children }: { children: ReactNode }) {
  const { brandId } = useParams<{ brandId: string }>();
  const pathname = usePathname() ?? '';
  const base = `/b/${brandId}/settings`;
  return (
    <>
      <PageHeader title="Settings" description="Brand configuration, access, security, audit trail, exports and billing." />
      <nav className="tabs" aria-label="Settings sections">
        {SECTIONS.map((s) => {
          const href = base + s.path;
          const active = s.path === '' ? pathname === base : pathname.startsWith(href);
          return (
            <Link key={s.path} href={href} className="tab" aria-current={active ? 'page' : undefined} style={active ? { color: 'var(--accent)', borderBottomColor: 'var(--accent)', textDecoration: 'none' } : { textDecoration: 'none' }}>
              {s.label}
            </Link>
          );
        })}
      </nav>
      {children}
    </>
  );
}
