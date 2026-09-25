'use client';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { Unavailable } from '@/components/ui/Tooltip';
import { ReviewRequestForm } from './ReviewRequestForm';
import { bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useApi } from '@/lib/hooks';
import { useFlows } from '@/lib/lookups';
import type { Domain, Integration, ListResponse } from '@/lib/types';

type State = boolean | null; // null = unknown (request failed / loading)

function toArray<T>(d: unknown): T[] | undefined {
  if (Array.isArray(d)) return d as T[];
  if (d && typeof d === 'object' && Array.isArray((d as { data?: unknown }).data)) return (d as { data: T[] }).data;
  return undefined;
}

function Item({ done, label, reason, action }: { done: State; label: ReactNode; reason?: string; action?: ReactNode }) {
  return (
    <li>
      <span aria-hidden="true" style={{ width: 20, fontWeight: 700 }} className={done ? 'tone-ok' : undefined}>{done === null ? '' : done ? '✓' : '○'}</span>
      {done === null && <Unavailable reason={reason ?? 'Checking…'} />}
      <span className="grow">
        <span style={done ? { color: 'var(--text-2)' } : undefined}>{label}</span>
        <span className="sr-only">{done === null ? ' (status unknown)' : done ? ' (done)' : ' (to do)'}</span>
      </span>
      {!done && action}
    </li>
  );
}

export function OnboardingChecklist() {
  const { brandId, brand, brandError, reloadBrand } = useBrand();
  const base = `/b/${brandId}`;
  const domains = useApi<ListResponse<Domain> | Domain[]>(bp(brandId, '/domains'));
  const integrations = useApi<ListResponse<Integration> | Integration[]>(bp(brandId, '/integrations'));
  const flows = useFlows(brandId);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewSent, setReviewSent] = useState(false);

  const domainList = toArray<Domain>(domains.data);
  const intList = toArray<Integration>(integrations.data);
  const domainVerified: State = domainList ? domainList.some((d) => d.status === 'verified') : null;
  const dmarc: State = domainList
    ? domainList.some((d) => d.dmarcPresent === true || (d.checks ?? []).some((c) => /dmarc/i.test(c.name) && c.pass))
    : null;
  const reviewed: State = brand ? brand.reviewStatus === 'approved' : null;
  const postal: State = brand ? !!brand.postalAddress?.trim() : null;
  const shopify: State = intList ? intList.some((i) => i.type === 'shopify' && i.status === 'connected') : null;
  const flowLive: State = flows.data ? flows.data.data.some((f) => f.status === 'live' || f.status === 'active') : null;

  const all = [reviewed, domainVerified, dmarc, postal, shopify, flowLive];
  const doneCount = all.filter((x) => x === true).length;
  if (all.every((x) => x === true)) {
    return <p className="subtle" role="status"><span aria-hidden="true" className="tone-ok">✓ </span>Setup complete — review approved, domain authenticated, Shopify connected and a flow is live.</p>;
  }
  const why = (e: string | null) => (e ? `Couldn’t check: ${e}` : 'Checking…');

  return (
    <Card title="Get ready to send" id="onboarding" actions={<span className="subtle" aria-live="polite">{doneCount} of {all.length} done</span>}>
      <ul className="checklist">
        <Item done={reviewed} reason={why(brandError)}
          label={<>Brand review {brand && brand.reviewStatus !== 'approved' && <span className="subtle">({reviewSent ? 'submitted' : brand.reviewStatus})</span>}</>}
          action={brand?.reviewStatus === 'rejected' || (brand?.reviewStatus === 'pending' && !reviewSent) ? <Button size="sm" onClick={() => setReviewOpen(true)}>Request review</Button> : undefined} />
        <Item done={domainVerified} reason={why(domains.error)} label="Sending domain verified (SPF + DKIM)" action={<Link className="btn btn-sm" href={`${base}/deliverability#domains`}>Set up domain</Link>} />
        <Item done={dmarc} reason={why(domains.error)} label="DMARC record published (required by Gmail, Yahoo and Microsoft)" action={<Link className="btn btn-sm" href={`${base}/deliverability#domains`}>Add DMARC</Link>} />
        <Item done={postal} reason={why(brandError)} label="Postal address set (legally required in marketing email)" action={<Link className="btn btn-sm" href={`${base}/settings`}>Add address</Link>} />
        <Item done={shopify} reason={why(integrations.error)} label="Shopify connected" action={<Link className="btn btn-sm" href={`${base}/integrations`}>Connect</Link>} />
        <Item done={flowLive} reason={why(flows.error)} label="First flow live" action={<Link className="btn btn-sm" href={`${base}/flows`}>Start from a template</Link>} />
      </ul>
      <Dialog open={reviewOpen} onClose={() => setReviewOpen(false)} title="Request brand review">
        <ReviewRequestForm brandId={brandId} onDone={() => { setReviewOpen(false); setReviewSent(true); reloadBrand(); }} />
      </Dialog>
    </Card>
  );
}
