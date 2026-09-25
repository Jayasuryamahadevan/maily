'use client';
import { Suspense } from 'react';
import { VerifyToken } from '@/components/auth/VerifyToken';

export default function VerifyPage() {
  return (
    <div className="center-page">
      <Suspense fallback={<span className="spinner" aria-hidden="true" />}>
        <VerifyToken />
      </Suspense>
    </div>
  );
}
