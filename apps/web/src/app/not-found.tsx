import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="center-page">
      <div className="card card-pad auth-card stack">
        <h1>Page not found</h1>
        <p className="muted">That page doesn’t exist, or you don’t have access to it.</p>
        <div><Link className="btn btn-primary" href="/">Go to your organizations</Link></div>
      </div>
    </div>
  );
}
