import type { NextConfig } from 'next';

const production = process.env.NODE_ENV === 'production';
const baseHeaders = [
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  ...(production ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }] : []),
];
// Pages whose URL carries a one-time token: never leak it through Referer.
const noReferrer = [{ key: 'Referrer-Policy', value: 'no-referrer' }];

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // lib/rbac.ts re-exports the pure permission matrix from packages/shared (used only to hide controls).
  experimental: { externalDir: true },
  // The browser only talks to this origin and never to the API: all API calls are made server-side (server components/actions)
  // with the forwarded session cookie, so there is deliberately NO /api/v1 rewrite and no API URL in client code.
  // No CSP: Next's inline bootstrap scripts need per-request nonces (dynamic rendering of every page); deliberately skipped.
  async headers() {
    return [
      { source: '/:path*', headers: baseHeaders },
      // Later matching entries override earlier same-key headers.
      ...['/verify-email', '/reset-password', '/invitations/accept'].map((source) => ({ source, headers: noReferrer })),
    ];
  },
};
export default config;
