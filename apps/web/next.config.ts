import type { NextConfig } from 'next';

const API_URL = process.env.API_URL || 'http://localhost:4000';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  typescript: { ignoreBuildErrors: false },
  // Next 16.3's CLI bridge can observe TypeScript 5.9's --showConfig stream
  // before its final chunk in this pnpm layout. The compiler API is supported
  // by this TypeScript release and avoids that non-deterministic build failure.
  experimental: { useTypeScriptCli: false },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API_URL}/:path*` }];
  },
};

export default nextConfig;
