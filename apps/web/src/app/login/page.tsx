'use client';
import { Suspense } from 'react';
import { LoginForm } from '@/components/auth/LoginForm';

export default function LoginPage() {
  return (
    <div className="center-page">
      <Suspense fallback={<span className="spinner" aria-hidden="true" />}>
        <LoginForm />
      </Suspense>
    </div>
  );
}
