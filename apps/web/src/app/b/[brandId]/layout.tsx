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
    { items: [{ href: base, label: 'Overview', icon: '◧', exact: true }] },
    { title: 'Audience', items: [
      { href: `${base}/profiles`, label: 'Profiles', icon: '☺' },
      { href: `${base}/segments`, label: 'Segments', icon: '⧉' },
      { href: `${base}/forms`, label: 'Forms', icon: '▭' },
    ] },
    { title: 'Messaging', items: [
      { href: `${base}/campaigns`, label: 'Campaigns', icon: '✉' },
      { href: `${base}/flows`, label: 'Flows', icon: '⤳' },
      { href: `${base}/templates`, label: 'Templates', icon: '▤' },
    ] },
    { title: 'Trust', items: [
      { href: `${base}/deliverability`, label: 'Deliverability', icon: '◉' },
      { href: `${base}/reports`, label: 'Reports', icon: '▦' },
    ] },
    { title: 'Brand', items: [
      { href: `${base}/integrations`, label: 'Integrations', icon: '⇄' },
      { href: `${base}/settings`, label: 'Settings', icon: '⚙' },
    ] },
  ], [base]);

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
        ) : children}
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
