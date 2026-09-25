'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { useSession } from '@/lib/session';
import { BrandSwitcher } from './BrandSwitcher';

export interface NavItem { href: string; label: string; icon: string; exact?: boolean }
export interface NavSection { title?: string; items: NavItem[] }

export function AppShell({ nav, currentBrandId, topbar, children }: { nav: NavSection[]; currentBrandId?: string; topbar?: ReactNode; children: ReactNode }) {
  const pathname = usePathname() ?? '';
  const { whoami, logout } = useSession();
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const isActive = (i: NavItem) => (i.exact ? pathname === i.href : pathname === i.href || pathname.startsWith(i.href + '/'));

  return (
    <div className="shell" data-nav-open={open}>
      <a href="#main" className="skip-link">Skip to content</a>
      <aside className="sidebar" id="sidebar" aria-label="Primary">
        <Link href="/" className="logo" aria-label="Relay home"><span className="logo-mark" aria-hidden="true">R</span>Relay</Link>
        {whoami && whoami.orgs.length > 0 && <BrandSwitcher orgs={whoami.orgs} currentBrandId={currentBrandId} />}
        <nav className="nav" aria-label="Main navigation">
          {nav.map((s, i) => (
            <div key={s.title ?? i} role="group" aria-label={s.title}>
              {s.title && <div className="nav-section" aria-hidden="true">{s.title}</div>}
              {s.items.map((it) => (
                <Link key={it.href} href={it.href} aria-current={isActive(it) ? 'page' : undefined}>
                  <span className="nav-icon" aria-hidden="true">{it.icon}</span>{it.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot stack-sm">
          {whoami?.user && <div className="subtle break" title={whoami.user.email}>{whoami.user.email}</div>}
          <div className="row">
            <Link href="/" className="btn btn-sm btn-ghost">All orgs</Link>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void logout()}>Sign out</button>
          </div>
        </div>
      </aside>
      <div className="scrim" onClick={() => setOpen(false)} aria-hidden="true" />
      <div className="main-col">
        <header className="topbar">
          <button type="button" className="btn btn-ghost btn-icon menu-btn" aria-label="Open navigation" aria-expanded={open} aria-controls="sidebar" onClick={() => setOpen((o) => !o)}>☰</button>
          {topbar}
        </header>
        <main id="main" className="content" tabIndex={-1}>{children}</main>
      </div>
    </div>
  );
}

/** Full-page gate: shows a skeleton while the session loads. */
export function SessionGate({ children }: { children: ReactNode }) {
  const { whoami, loading, error, refresh } = useSession();
  if (loading && !whoami) {
    return <div className="center-page" role="status" aria-live="polite"><span className="spinner" aria-hidden="true" /> <span className="sr-only">Loading your account…</span></div>;
  }
  if (!whoami) {
    return (
      <div className="center-page">
        <div className="card card-pad auth-card stack">
          <h1>Can’t load your account</h1>
          <p className="muted">{error ?? 'You are signed out.'}</p>
          <div className="row"><button className="btn btn-primary" onClick={() => void refresh()}>Retry</button><Link className="btn" href="/login">Sign in</Link></div>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}
