'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { useSession } from '@/lib/session';
import { BrandSwitcher } from './BrandSwitcher';

export type NavIconName =
  | 'overview' | 'opportunities' | 'profiles' | 'segments' | 'lists' | 'forms' | 'campaigns' | 'flows' | 'templates'
  | 'deliverability' | 'reports' | 'integrations' | 'settings' | 'organization' | 'billing'
  | 'portfolio' | 'review' | 'queues' | 'webhooks';

export interface NavItem { href: string; label: string; icon: NavIconName; exact?: boolean }
export interface NavSection { title?: string; items: NavItem[] }

/** Deliberately small, consistent line icons for navigation. Keeping them local avoids a heavy
 * icon dependency and prevents browser-dependent glyphs from making the shell look improvised. */
function NavIcon({ name }: { name: NavIconName }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  let paths: ReactNode;
  switch (name) {
    case 'overview': paths = <><rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1" /><rect x="14" y="3.5" width="6.5" height="6.5" rx="1" /><rect x="3.5" y="14" width="6.5" height="6.5" rx="1" /><rect x="14" y="14" width="6.5" height="6.5" rx="1" /></>; break;
    case 'profiles': paths = <><circle cx="9" cy="8" r="3" /><path d="M3.5 20c.6-3.3 2.5-5 5.5-5s4.9 1.7 5.5 5" /><path d="M16 5.5a3 3 0 0 1 0 5" /><path d="M17 15c2 0 3.3 1.4 3.8 3.6" /></>; break;
    case 'segments': paths = <><circle cx="7" cy="7" r="2.5" /><circle cx="17" cy="7" r="2.5" /><circle cx="12" cy="17" r="2.5" /><path d="m9 8.5 2 5.8m4-5.8-2 5.8" /></>; break;
    case 'opportunities': paths = <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r="1" fill="currentColor" /><path d="m15.5 8.5 4-4M17 4.5h2.5V7" /></>; break;
    case 'lists': paths = <><path d="M9 6.5h11M9 12h11M9 17.5h11" /><path d="m3.5 6.5 1 1 2-2M3.5 12l1 1 2-2M3.5 17.5l1 1 2-2" /></>; break;
    case 'forms': paths = <><path d="M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20z" /><path d="M14 3.5V8h4M9 12h6M9 16h4" /></>; break;
    case 'campaigns': paths = <><path d="M4 6.5h16v11H4z" /><path d="m4.5 7 7.5 6 7.5-6" /></>; break;
    case 'flows': paths = <><circle cx="6" cy="5.5" r="2" /><circle cx="18" cy="18.5" r="2" /><circle cx="18" cy="10" r="2" /><path d="M8 5.5h3a3 3 0 0 1 3 3v2a3 3 0 0 0 3 3h1M14 10h2" /></>; break;
    case 'templates': paths = <><rect x="5" y="4" width="14" height="16" rx="1.5" /><path d="M8.5 8h7M8.5 12h7M8.5 16h4" /></>; break;
    case 'deliverability': paths = <><path d="M12 3.5 19 6v5c0 4.5-2.9 7.7-7 9.5-4.1-1.8-7-5-7-9.5V6z" /><path d="m9 12 2 2 4-4" /></>; break;
    case 'reports': paths = <><path d="M4 20V4M4 20h16" /><path d="M8 16v-4M12 16V7M16 16v-6" /></>; break;
    case 'integrations': paths = <><path d="M8 8h8M8 16h8" /><path d="m13 5 3 3-3 3M11 13l-3 3 3 3" /></>; break;
    case 'settings': paths = <><circle cx="12" cy="12" r="3" /><path d="M19 12a7.2 7.2 0 0 0-.1-1.2l2-1.5-2-3.4-2.4 1a7 7 0 0 0-2.1-1.2L14 3h-4l-.4 2.7a7 7 0 0 0-2.1 1.2l-2.4-1-2 3.4 2 1.5A7.2 7.2 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.4-1a7 7 0 0 0 2.1 1.2L10 21h4l.4-2.7a7 7 0 0 0 2.1-1.2l2.4 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2Z" /></>; break;
    case 'organization': paths = <><path d="M4 20.5V5.5h10v15M14 9h6v11.5M2.5 20.5h19" /><path d="M7 9h3M7 13h3M7 17h3M16.5 13h1M16.5 17h1" /></>; break;
    case 'billing': paths = <><rect x="4" y="5" width="16" height="14" rx="1.5" /><path d="M4 9h16M8 14h3" /></>; break;
    case 'portfolio': paths = <><rect x="4" y="5" width="7" height="6" rx="1" /><rect x="13" y="5" width="7" height="6" rx="1" /><rect x="8.5" y="13" width="7" height="6" rx="1" /></>; break;
    case 'review': paths = <><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></>; break;
    case 'queues': paths = <><path d="M5 6h14M5 12h14M5 18h14" /><circle cx="3" cy="6" r=".5" fill="currentColor" /><circle cx="3" cy="12" r=".5" fill="currentColor" /><circle cx="3" cy="18" r=".5" fill="currentColor" /></>; break;
    case 'webhooks': paths = <><path d="M8.5 14.5 6.7 16.3a3 3 0 0 1-4.2-4.2l3-3a3 3 0 0 1 4.2 0" /><path d="m15.5 9.5 1.8-1.8a3 3 0 0 1 4.2 4.2l-3 3a3 3 0 0 1-4.2 0" /><path d="m8.5 15.5 7-7" /></>; break;
  }
  return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true" {...common}>{paths}</svg>;
}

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
                  <NavIcon name={it.icon} />{it.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot stack-sm">
          {whoami?.user && <div className="subtle break" title={whoami.user.email}>{whoami.user.email}</div>}
          {whoami?.isStaff && <Link href="/admin" className="btn btn-sm" aria-current={pathname.startsWith('/admin') ? 'page' : undefined}><span aria-hidden="true">⛨</span> Platform admin</Link>}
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
