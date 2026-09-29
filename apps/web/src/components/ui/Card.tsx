import type { ReactNode } from 'react';

export function Card({ title, actions, children, footer, className, pad = true, id, headingLevel = 2 }:
  { title?: ReactNode; actions?: ReactNode; children?: ReactNode; footer?: ReactNode; className?: string; pad?: boolean; id?: string; headingLevel?: 2 | 3 }) {
  const H = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <section id={id} className={['card', 'scroll-mt', className].filter(Boolean).join(' ')} aria-labelledby={title && id ? `${id}-title` : undefined}>
      {(title || actions) && (
        <div className="card-header">
          {title ? <H id={id ? `${id}-title` : undefined} style={{ fontSize: 15 }}>{title}</H> : <span />}
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      {children !== undefined && <div className={pad ? 'card-body' : undefined}>{children}</div>}
      {footer && <div className="card-footer">{footer}</div>}
    </section>
  );
}

export function PageHeader({ title, description, actions, breadcrumbs }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; breadcrumbs?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="grow">
        {breadcrumbs && <nav className="breadcrumbs" aria-label="Breadcrumb">{breadcrumbs}</nav>}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </header>
  );
}
