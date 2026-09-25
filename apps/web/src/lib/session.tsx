'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { api, ApiError, errorMessage, setCsrfToken } from './api';
import type { Role, Whoami, WhoamiBrand, WhoamiOrg } from './types';

interface SessionValue {
  whoami: Whoami | null;
  csrfToken: string | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<Whoami | null>;
  /** Called after verify/passkey login with the returned token. */
  setToken: (t: string | null) => void;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

const PUBLIC_PATHS = ['/login', '/auth/verify'];

export function SessionProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '/';
  const isPublic = PUBLIC_PATHS.some((p) => pathname.startsWith(p));
  const [whoami, setWhoami] = useState<Whoami | null>(null);
  const [csrfToken, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const applyToken = useCallback((t: string | null) => {
    setToken(t);
    setCsrfToken(t);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const w = await api.get<Whoami>('/auth/whoami', { noAuthRedirect: isPublic });
      setWhoami(w);
      if (w.csrfToken) applyToken(w.csrfToken);
      return w;
    } catch (e) {
      setWhoami(null);
      if (!(e instanceof ApiError && e.status === 401)) setError(errorMessage(e));
      return null;
    } finally {
      setLoading(false);
    }
  }, [applyToken, isPublic]);

  useEffect(() => { void refresh(); }, [refresh]);

  const logout = useCallback(async () => {
    try { await api.post('/auth/logout'); } catch { /* ignore */ }
    applyToken(null);
    setWhoami(null);
    window.location.assign('/login');
  }, [applyToken]);

  const value = useMemo<SessionValue>(
    () => ({ whoami, csrfToken, loading, error, refresh, setToken: applyToken, logout }),
    [whoami, csrfToken, loading, error, refresh, applyToken, logout],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error('useSession must be used inside SessionProvider');
  return v;
}

/** Finds the brand (and its org) in the session. */
export function findBrand(w: Whoami | null, brandId: string): { org: WhoamiOrg; brand: WhoamiBrand } | null {
  for (const org of w?.orgs ?? []) {
    const brand = org.brands.find((b) => b.id === brandId);
    if (brand) return { org, brand };
  }
  return null;
}

const RANK: Record<Role, number> = { viewer: 0, analyst: 1, marketer: 2, admin: 3, owner: 4 };
/** Whether `role` is at least `min`. Used only to hide controls; the API enforces permissions. */
export const roleAtLeast = (role: Role | undefined, min: Role) => role !== undefined && RANK[role] >= RANK[min];
