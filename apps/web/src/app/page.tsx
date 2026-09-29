'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { AppShell, SessionGate } from '@/components/shell/AppShell';
import { Card, PageHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Badge, SendStatusPill } from '@/components/ui/Status';
import { CreateOrgForm } from '@/components/org/CreateOrgForm';
import { CreateBrandForm } from '@/components/org/CreateBrandForm';
import { roleAtLeast, useSession } from '@/lib/session';
import { humanize } from '@/lib/format';
import type { WhoamiOrg } from '@/lib/types';

function OrgCard({ org, onAddBrand }: { org: WhoamiOrg; onAddBrand: () => void }) {
  const canCreate = roleAtLeast(org.role, 'admin');
  return (
    <Card
      title={<span className="row"><Link href={`/o/${org.id}`}>{org.name}</Link></span>}
      actions={<><Badge tone={org.kind === 'agency' ? 'accent' : 'outline'} icon={org.kind === 'agency' ? '▦' : '◆'}>{org.kind === 'agency' ? 'Agency' : 'Brand'}</Badge><Badge tone="outline">{humanize(org.role)}</Badge></>}
      footer={<>
        <Link className="btn btn-sm" href={`/o/${org.id}`}>{org.kind === 'agency' ? 'Open portfolio' : 'Manage organization'}</Link>
        {canCreate && <Button size="sm" onClick={onAddBrand}>+ Add brand</Button>}
      </>}
    >
      {org.brands.length === 0 ? (
        <p className="muted">No brands yet.{canCreate ? ' Add your first brand to start sending.' : ' Ask an admin to add one.'}</p>
      ) : (
        <ul className="list-plain stack-sm">
          <li className="subtle">{org.brands.length} brand{org.brands.length === 1 ? '' : 's'}</li>
          {org.brands.map((b) => (
            <li key={b.id} className="row-between">
              <Link href={`/b/${b.id}`}>{b.name}</Link>
              <span className="row">
                {b.reviewStatus !== 'approved' && <Badge tone={b.reviewStatus === 'rejected' ? 'danger' : 'warn'} icon={b.reviewStatus === 'rejected' ? '✕' : '⧗'}>Review {b.reviewStatus}</Badge>}
                <SendStatusPill status={b.sendStatus} href={`/b/${b.id}/deliverability`} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Home() {
  const { whoami, refresh } = useSession();
  const router = useRouter();
  const [brandFor, setBrandFor] = useState<string | null>(null);
  const [creatingOrg, setCreatingOrg] = useState(false);
  const orgs = useMemo(() => whoami?.orgs ?? [], [whoami]);

  useEffect(() => {
    if (orgs.length === 1 && orgs[0]!.kind === 'brand' && orgs[0]!.brands.length === 1) router.replace(`/b/${orgs[0]!.brands[0]!.id}`);
  }, [orgs, router]);

  const onboarding = orgs.length === 0;
  const firstEmpty = orgs.find((o) => o.brands.length === 0 && roleAtLeast(o.role, 'admin'));

  return (
    <AppShell nav={[{ items: [{ href: '/', label: 'Organizations', icon: 'organization', exact: true }] }]} topbar={<span className="topbar-title">Organizations</span>}>
      {onboarding ? (
        <div className="stack-lg" style={{ maxWidth: 640 }}>
          <PageHeader title="Welcome to Relay" description="Create an organization to get started. Every send, skip and dollar in Relay is explainable — let’s set up the brand you’ll send for." />
          <Card title="1. Create your organization"><CreateOrgForm onCreated={async (o) => { await refresh(); setBrandFor(o.id); }} /></Card>
        </div>
      ) : (
        <>
          <PageHeader title="Organizations" description="Choose a brand to work in. Agencies can compare all client brands in the portfolio view."
            actions={<Button onClick={() => setCreatingOrg(true)}>+ New organization</Button>} />
          {firstEmpty && !brandFor && orgs.every((o) => o.brands.length === 0) && (
            <Card title={`Add a brand to ${firstEmpty.name}`} className="mt-4">
              <CreateBrandForm orgId={firstEmpty.id} onCreated={async (b) => { await refresh(); router.push(`/b/${b.id}`); }} />
            </Card>
          )}
          <div className="grid grid-cards mt-4">
            {orgs.map((o) => <OrgCard key={o.id} org={o} onAddBrand={() => setBrandFor(o.id)} />)}
          </div>
        </>
      )}
      <Dialog open={brandFor !== null} onClose={() => setBrandFor(null)} title="Add a brand">
        {brandFor && <CreateBrandForm orgId={brandFor} onCreated={async (b) => { setBrandFor(null); await refresh(); router.push(`/b/${b.id}`); }} />}
      </Dialog>
      <Dialog open={creatingOrg} onClose={() => setCreatingOrg(false)} title="New organization">
        <CreateOrgForm onCreated={async (o) => { setCreatingOrg(false); await refresh(); setBrandFor(o.id); }} />
      </Dialog>
    </AppShell>
  );
}

export default function Page() {
  return <SessionGate><Home /></SessionGate>;
}
