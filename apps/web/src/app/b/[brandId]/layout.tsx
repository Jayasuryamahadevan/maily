'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, type ReactNode } from 'react';
import { AppShell, SessionGate, type NavSection } from '@/components/shell/AppShell';
import { SendStatusPill } from '@/components/ui/Status';
import { BrandProvider } from '@/lib/brand';
import { bp } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { findBrand, useSession } from '@/lib/session';
import type { Brand } from '@/lib/types';

function BrandShell({ brandId, children }: { brandId: string; children: ReactNode }) {
  const { whoami } = useSession();
  const found = findBrand(whoami, brandId);
  const brandQ = useApi<Brand>(bp(brandId, ''));
  const base = `/b/${brandId}`;
  const nav: NavSection[] = useMemo(() => [
    { items: [
      { href: base, label: 'Overview', icon: 'overview', exact: true },
      { href: `${base}/opportunities`, label: 'Opportunities', icon: 'opportunities' },
    ] },
    { title: 'Audience', items: [
      { href: `${base}/profiles`, label: 'Profiles', icon: 'profiles' },
      { href: `${base}/segments`, label: 'Segments', icon: 'segments' },
      { href: `${base}/lists`, label: 'Lists', icon: 'lists' },
      { href: `${base}/forms`, label: 'Forms', icon: 'forms' },
    ] },
    { title: 'Messaging', items: [
      { href: `${base}/campaigns`, label: 'Campaigns', icon: 'campaigns' },
      { href: `${base}/flows`, label: 'Flows', icon: 'flows' },
      { href: `${base}/templates`, label: 'Templates', icon: 'templates' },
    ] },
    { title: 'Trust', items: [
      { href: `${base}/deliverability`, label: 'Deliverability', icon: 'deliverability' },
      { href: `${base}/reports`, label: 'Reports', icon: 'reports' },
    ] },
    { title: 'Brand', items: [
      { href: `${base}/integrations`, label: 'Integrations', icon: 'integrations' },
      { href: `${base}/settings`, label: 'Settings', icon: 'settings' },
      ...(found ? [{ href: `/o/${found.org.id}`, label: found.org.kind === 'agency' ? 'Agency portfolio' : 'Organization', icon: found.org.kind === 'agency' ? 'portfolio' as const : 'organization' as const }] : []),
    ] },
  ], [base, found]);

  const sendStatus = brandQ.data?.sendStatus ?? found?.brand.sendStatus;
  const name = brandQ.data?.name ?? found?.brand.name ?? 'Brand';
  const topbar = (
    <>
      <div className="grow row" style={{ minWidth: 0 }}>
        {found?.org.kind === 'agency' && <Link href={`/o/${found.org.id}`} className="subtle nowrap">{found.org.name} /</Link>}
        <span className="topbar-title">{name}</span>
      </div>
      {sendStatus && <SendStatusPill status={sendStatus} href={`${base}/deliverability`} />}
    </>
  );

  const value = {
    brandId,
    brand: brandQ.data,
    brandError: brandQ.error,
    reloadBrand: brandQ.reload,
    setBrand: (b: Brand) => brandQ.setData(b),
    summary: found?.brand ?? null,
    org: found?.org ?? null,
    role: found?.org.role,
    currency: brandQ.data?.currency ?? 'USD',
  };

  return (
    <AppShell nav={nav} currentBrandId={brandId} topbar={topbar}>
      <BrandProvider value={value}>
        {!found && whoami && !whoami.isStaff && brandQ.error ? (
          <div className="alert alert-danger" role="alert"><span className="alert-icon" aria-hidden="true">✕</span><div>You don’t have access to this brand, or it doesn’t exist. <Link href="/">Choose another brand</Link>.</div></div>
        ) : <>
          {!found && whoami?.isStaff && (
            <div className="alert alert-info" role="status" style={{ marginBottom: 16 }}><span className="alert-icon" aria-hidden="true">⛨</span><div><strong>Staff support view.</strong> Read-only access; every page you open here is recorded in this brand’s audit log. <Link href="/admin/brands">Back to the staff console</Link>.</div></div>
          )}
          {children}
        </>}
      </BrandProvider>
    </AppShell>
  );
}

export default function BrandLayout({ children }: { children: ReactNode }) {
  const params = useParams<{ brandId: string }>();
  return (
    <SessionGate>
      <BrandShell brandId={params.brandId}>{children}</BrandShell>
    </SessionGate>
  );
}
