import type { NextConfig } from 'next';

const SECURITY_HEADERS = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  ...(process.env.NODE_ENV === 'production'
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
];

const PAGE_CSP_VALUE =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const PAGE_SECURITY_HEADERS = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy', value: PAGE_CSP_VALUE },
];

const NO_STORE_HEADER = [{ key: 'Cache-Control', value: 'private, no-store' }];

const NO_STORE_PATHS = [
  // Preserve /api/documents/:id/content and /api/exports/:id/download route-level Cache-Control ('private, no-store, max-age=0' on 200 downloads, 'private, no-store' on errors).
  '/api/:path((?!documents/[^/]+/content$|exports/[^/]+/download$).*)',
  '/',
  '/today',
  '/agenda',
  '/inbox',
  '/inbox/:path*',
  '/tasks',
  '/deadlines',
  '/deadlines/:path*',
  '/matters',
  '/matters/:path*',
  '/parties',
  '/parties/:path*',
  '/documents',
  '/documents/:path*',
  '/finance',
  '/finance/:path*',
  '/reports',
  '/reports/:path*',
  '/hearings',
  '/hearings/:path*',
  '/search',
  '/settings',
  '/settings/:path*',
  '/login',
  '/verify',
];

const DEFAULT_DENY_NO_STORE_SOURCES = [
  '/',
  '/:path((?!_next/static/|icons/|fonts/|manifest\\.webmanifest$|offline\\.html$|sw\\.js$|api/documents/[^/]+/content$|api/exports/[^/]+/download$).*)',
];

const SW_NO_CACHE_HEADERS = [{ key: 'Cache-Control', value: 'no-cache' }];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: ['playwright-core', 'playwright', '@playwright/test'],
  async headers() {
    return [
      { source: '/(.*)', headers: SECURITY_HEADERS },
      {
        source: '/:path((?!api/documents/[^/]+/content$|api/exports/[^/]+/download$).*)',
        headers: PAGE_SECURITY_HEADERS,
      },
      { source: '/sw.js', headers: SW_NO_CACHE_HEADERS },
      ...DEFAULT_DENY_NO_STORE_SOURCES.map((source) => ({ source, headers: NO_STORE_HEADER })),
      ...NO_STORE_PATHS.map((source) => ({ source, headers: NO_STORE_HEADER })),
    ];
  },
};

export default nextConfig;
