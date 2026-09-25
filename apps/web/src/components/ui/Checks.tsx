import type { Check } from '@/lib/types';
import { humanize } from '@/lib/format';

/** Every check that ran, pass or fail, with its detail. Used by Explain, preflight, simulate, domain verify. */
export function CheckList({ checks, label = 'Checks' }: { checks: Check[] | undefined | null; label?: string }) {
  if (!checks || checks.length === 0) return <p className="subtle">No checks recorded.</p>;
  return (
    <ul className="checks" aria-label={label}>
      {checks.map((c, i) => (
        <li key={`${c.name}-${i}`} className={c.pass ? 'pass' : 'fail'}>
          <span className="ci" aria-hidden="true">{c.pass ? '✓' : '✕'}</span>
          <span className="cn">{humanize(c.name)}<span className="sr-only">: {c.pass ? 'passed' : 'failed'}</span></span>
          <span className="cd muted">{c.detail ?? (c.pass ? 'passed' : 'failed')}</span>
        </li>
      ))}
    </ul>
  );
}
