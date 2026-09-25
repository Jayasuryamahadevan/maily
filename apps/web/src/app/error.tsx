'use client';
import { useEffect } from 'react';

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error(error); }, [error]);
  return (
    <div className="center-page">
      <div className="card card-pad auth-card stack" role="alert">
        <h1>This page hit an error</h1>
        <p className="muted">{error.message || 'Unexpected error.'}</p>
        <div className="row"><button className="btn btn-primary" onClick={reset}>Try again</button><a className="btn" href="/">Home</a></div>
      </div>
    </div>
  );
}
