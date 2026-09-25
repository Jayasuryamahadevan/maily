'use client';
import { CheckList } from '@/components/ui/Checks';
import { Alert } from '@/components/ui/Feedback';
import { fmtInt } from '@/lib/format';
import type { Preflight } from '@/lib/types';

/** Audience funnel + blocking issues vs warnings + every check. */
export function PreflightResult({ p }: { p: Preflight }) {
  const steps: [string, number, string][] = [
    ['Audience (include − exclude)', p.audienceSize, ''],
    ['Suppressed', -p.suppressed, 'Unsubscribed, complained, bounced or manually suppressed'],
    ['Not subscribed', -p.notSubscribed, 'No marketing consent'],
  ];
  const max = Math.max(1, p.audienceSize);
  return (
    <div className="stack">
      <div className="table-wrap">
        <table className="table">
          <caption>Estimated sends before smart sending, holdout and quiet hours are applied per recipient at send time.</caption>
          <tbody>
            {steps.map(([label, n, help]) => (
              <tr key={label}>
                <th scope="row" style={{ fontWeight: 500 }}>{label}{help && <div className="subtle">{help}</div>}</th>
                <td className="num nowrap">{n < 0 ? `− ${fmtInt(-n)}` : fmtInt(n)}</td>
                <td style={{ width: '40%' }}><div className="meter" aria-hidden="true"><span style={{ width: `${(Math.abs(n) / max) * 100}%`, background: n < 0 ? 'var(--warn)' : 'var(--accent)' }} /></div></td>
              </tr>
            ))}
            <tr>
              <th scope="row">Estimated sends</th>
              <td className="num"><strong>{fmtInt(p.estimatedSends)}</strong></td>
              <td><div className="meter" aria-hidden="true"><span style={{ width: `${(p.estimatedSends / max) * 100}%`, background: 'var(--ok)' }} /></div></td>
            </tr>
          </tbody>
        </table>
      </div>
      {p.blocking.length > 0 && (
        <div className="stack-sm">
          <h3>Blocking issues ({p.blocking.length}) — fix before scheduling</h3>
          {p.blocking.map((b, i) => <Alert key={i} tone="danger">{b}</Alert>)}
        </div>
      )}
      {p.warnings.length > 0 && (
        <div className="stack-sm">
          <h3>Warnings ({p.warnings.length})</h3>
          {p.warnings.map((w, i) => <Alert key={i} tone="warn">{w}</Alert>)}
        </div>
      )}
      {p.blocking.length === 0 && p.warnings.length === 0 && <Alert tone="ok">No blocking issues or warnings.</Alert>}
      <details className="disclosure">
        <summary><strong>All checks ({p.checks.length})</strong></summary>
        <div className="mt-2"><CheckList checks={p.checks} label="Preflight checks" /></div>
      </details>
    </div>
  );
}
