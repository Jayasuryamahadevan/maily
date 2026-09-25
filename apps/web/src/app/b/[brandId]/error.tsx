'use client';
import { useEffect } from 'react';

export default function BrandError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error(error); }, [error]);
  return (
    <div className="alert alert-danger" role="alert">
      <span className="alert-icon" aria-hidden="true">✕</span>
      <div className="grow stack-sm">
        <strong>This view failed to render</strong>
        <span>{error.message || 'Unexpected error.'}</span>
        <div><button className="btn btn-sm" onClick={reset}>Try again</button></div>
      </div>
    </div>
  );
}
