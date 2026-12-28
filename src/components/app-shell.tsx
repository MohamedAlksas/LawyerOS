'use client';

import React, { Suspense, useEffect } from 'react';
import { usePathname } from 'next/navigation';
import AuthenticatedAppShell from './authenticated-app-shell';
import { ConnectivityBanner } from './connectivity-banner';
import { SessionExpiredAlert } from './session-expired-alert';

export { useAppShellViewLocked } from './app-shell-context';

interface AppShellProps {
  children: React.ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const pathname = usePathname();

  // Safely register public-only service worker
  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Silently ignore if worker registration is disallowed by sandbox/context
      });
    }
  }, []);

  // For public auth and offline pages, omit the operational navigation shell
  const isOfflinePage = pathname.startsWith('/offline');
  const isPublicAuthPage =
    pathname.startsWith('/login') ||
    pathname.startsWith('/verify') ||
    isOfflinePage;

  useEffect(() => {
    if (isOfflinePage) {
      document.documentElement.removeAttribute('data-diwan-launch');
    }
  }, [isOfflinePage]);

  if (isPublicAuthPage) {
    return (
      <>
        <Suspense fallback={null}>
          <SessionExpiredAlert />
        </Suspense>
        {!isOfflinePage && <ConnectivityBanner />}
        {children}
      </>
    );
  }

  return <AuthenticatedAppShell>{children}</AuthenticatedAppShell>;
}
