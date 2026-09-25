'use client';
import { useRouter, usePathname } from 'next/navigation';
import { useId } from 'react';
import type { WhoamiOrg } from '@/lib/types';

/** Brand switcher grouped by org. Keeps the current section (e.g. /segments) when switching brands. */
export function BrandSwitcher({ orgs, currentBrandId }: { orgs: WhoamiOrg[]; currentBrandId?: string }) {
  const router = useRouter();
  const pathname = usePathname() ?? '';
  const id = useId();
  const section = pathname.match(/^\/b\/[^/]+\/([^/]+)/)?.[1];
  const onChange = (brandId: string) => {
    if (brandId.startsWith('org:')) { router.push(`/o/${brandId.slice(4)}`); return; }
    router.push(`/b/${brandId}${section ? `/${section}` : ''}`);
  };
  const total = orgs.reduce((s, o) => s + o.brands.length, 0);
  return (
    <div className="field">
      <label htmlFor={id} className="field-label" style={{ fontSize: 12, color: 'var(--text-3)' }}>Brand{total > 1 ? ` (${total})` : ''}</label>
      <select id={id} className="select" value={currentBrandId ?? ''} onChange={(e) => onChange(e.target.value)}>
        {!currentBrandId && <option value="">Choose a brand…</option>}
        {orgs.map((o) => (
          <optgroup key={o.id} label={`${o.name}${o.kind === 'agency' ? ' (agency)' : ''}`}>
            {o.kind === 'agency' && <option value={`org:${o.id}`}>↳ Portfolio overview</option>}
            {o.brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            {o.brands.length === 0 && <option disabled value="">No brands yet</option>}
          </optgroup>
        ))}
      </select>
    </div>
  );
}
