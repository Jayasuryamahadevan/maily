'use client';
import { createContext, useContext, type ReactNode } from 'react';
import type { Brand, Role, WhoamiBrand, WhoamiOrg } from './types';

export interface BrandContextValue {
  brandId: string;
  /** Full brand from GET /brands/:id (undefined while loading). */
  brand: Brand | undefined;
  brandError: string | null;
  reloadBrand: () => void;
  setBrand: (b: Brand) => void;
  /** From whoami (available immediately). */
  summary: WhoamiBrand | null;
  org: WhoamiOrg | null;
  role: Role | undefined;
  currency: string;
}

const BrandContext = createContext<BrandContextValue | null>(null);

export function BrandProvider({ value, children }: { value: BrandContextValue; children: ReactNode }) {
  return <BrandContext.Provider value={value}>{children}</BrandContext.Provider>;
}

export function useBrand(): BrandContextValue {
  const v = useContext(BrandContext);
  if (!v) throw new Error('useBrand must be used under /b/[brandId]');
  return v;
}
