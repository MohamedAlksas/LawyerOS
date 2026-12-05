'use client';

import React, { useState, useRef, useEffect, useLayoutEffect, useTransition, useCallback, Suspense } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { clearSearchSessionStore } from '@/lib/search-session-store';
import type { UserRole } from '@/modules/identity/types';
import { ConnectivityBanner } from './connectivity-banner';
import { SkipLink } from './skip-link';
import { AppHeader } from './app-header';
import { DesktopSidebar } from './desktop-sidebar';
import { TabletDrawer } from './tablet-drawer';
import { MobileBottomNav } from './mobile-bottom-nav';
import { SessionExpiredAlert } from './session-expired-alert';
import { NavigationGuardProvider } from './navigation-guard';
import { setDrawerShellInert } from './productivity/productivity-ui-types';

interface AppShellProps {
  children: React.ReactNode;
}

type ViewSession = { actorId: string; sessionId: string; role: UserRole; name?: string; email?: string };

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function AppShell({ children }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const handleCloseDrawer = useCallback(() => setIsDrawerOpen(false), []);
  const [sessionStatus, setSessionStatus] = useState<'checking' | 'ready' | 'expired' | 'unavailable'>('checking');
  const sessionStatusRef = useRef(sessionStatus);
  useEffect(() => {
    sessionStatusRef.current = sessionStatus;
  }, [sessionStatus]);
  const [draftResetKey, setDraftResetKey] = useState(0);
  const [viewUser, setViewUser] = useState<{ name?: string; email?: string; role?: UserRole } | null>(null);
  const [refreshingSession, startSessionRefresh] = useTransition();
  const privateViewRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const mobileNavRef = useRef<HTMLElement>(null);
  const sessionRef = useRef<ViewSession | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const drawerOpenerRef = useRef<HTMLButtonElement | null>(null);

  // Safely register public-only service worker
  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Silently ignore if worker registration is disallowed by sandbox/context
      });
    }
  }, []);

  // Reset drawer state when crossing into desktop breakpoint (>= 1024px)
  // to prevent hidden drawer leaving #app-shell-content permanently inert/aria-hidden (T04-R2-02)
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const mediaQuery = window.matchMedia('(min-width: 1024px)');
    const handleBreakpointChange = (e: MediaQueryListEvent | MediaQueryList) => {
      if (e.matches) {
        setIsDrawerOpen(false);
      }
    };

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleBreakpointChange);
      return () => mediaQuery.removeEventListener('change', handleBreakpointChange);
    } else {
      mediaQuery.addListener(handleBreakpointChange);
      return () => mediaQuery.removeListener(handleBreakpointChange);
    }
  }, []);

  // For public auth and offline pages, omit the operational navigation shell
  const isPublicAuthPage =
    pathname.startsWith('/login') ||
    pathname.startsWith('/verify') ||
    pathname.startsWith('/offline');

  const [prevPublicAuthPage, setPrevPublicAuthPage] = useState(isPublicAuthPage);
  if (prevPublicAuthPage !== isPublicAuthPage) {
    setPrevPublicAuthPage(isPublicAuthPage);
    // A return from the public auth screens needs a new check before the private shell paints.
    if (isPublicAuthPage) {
      setIsDrawerOpen(false);
      setSessionStatus('checking');
      setViewUser(null);
    }
  }

  useEffect(() => {
    setDrawerShellInert(!isPublicAuthPage && isDrawerOpen);
    return () => setDrawerShellInert(false);
  }, [isPublicAuthPage, isDrawerOpen]);

  useIsomorphicLayoutEffect(() => {
    const nav = mobileNavRef.current;
    if (!nav) return;

    const rootStyle = document.documentElement.style;
    const reserveSpace = () => rootStyle.setProperty('--mobile-nav-height', `${nav.offsetHeight}px`);
    reserveSpace();
    const observer = new ResizeObserver(reserveSpace);
    observer.observe(nav);
    return () => {
      observer.disconnect();
      rootStyle.removeProperty('--mobile-nav-height');
    };
  }, [isPublicAuthPage]);

  useIsomorphicLayoutEffect(() => {
    const topBar = topBarRef.current;
    if (!topBar) return;

    const rootStyle = document.documentElement.style;
    const reserveTop = () => rootStyle.setProperty('--shell-top-height', `${topBar.offsetHeight}px`);
    reserveTop();
    const observer = new ResizeObserver(reserveTop);
    observer.observe(topBar);
    return () => {
      observer.disconnect();
      rootStyle.removeProperty('--shell-top-height');
    };
  }, [isPublicAuthPage, sessionStatus]);

  useIsomorphicLayoutEffect(() => {
    if (!isPublicAuthPage && privateViewRef.current) {
      privateViewRef.current.hidden = true;
    }
  }, [isPublicAuthPage]);

  useEffect(() => {
    if (isPublicAuthPage) return;

    let pending: AbortController | undefined;
    const conceal = () => {
      pending?.abort();
      pending = undefined;
      // Conceal synchronously so a browser's history snapshot cannot paint private content on resume.
      if (privateViewRef.current) privateViewRef.current.hidden = true;
      sessionStatusRef.current = 'checking';
      setSessionStatus('checking');
    };
    const checkSession = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      const request = new AbortController();
      pending = request;
      const timeout = window.setTimeout(() => {
        if (pending !== request) return;
        conceal();
        sessionStatusRef.current = 'unavailable';
        setSessionStatus('unavailable');
      }, 5_000);

      try {
        const response = await fetch('/api/auth/view-session', { cache: 'no-store', signal: request.signal });
        if (request.signal.aborted) return;
        if (response.status === 401) {
          clearSearchSessionStore();
          setViewUser(null);
          conceal();
          sessionStatusRef.current = 'expired';
          setSessionStatus('expired');
          return;
        }
        if (!response.ok) throw new Error('Session check unavailable');
        const session: ViewSession = await response.json();
        if (request.signal.aborted) return;
        setViewUser((prev) =>
          prev &&
          prev.name === session.name &&
          prev.email === session.email &&
          prev.role === session.role
            ? prev
            : { name: session.name, email: session.email, role: session.role }
        );
        const previous = sessionRef.current;
        sessionRef.current = session;
        if (previous && (previous.actorId !== session.actorId || previous.role !== session.role || previous.sessionId !== session.sessionId)) {
          clearSearchSessionStore();
          conceal();
          if (previous.actorId !== session.actorId || previous.role !== session.role) {
            setDraftResetKey((k) => k + 1);
            window.location.reload();
            return;
          }
          // Update session-scoped Server Component props while keeping same-actor drafts mounted.
          startSessionRefresh(() => {
            router.refresh();
            setSessionStatus('ready');
          });
          return;
        }
        if (privateViewRef.current) privateViewRef.current.hidden = false;
        sessionStatusRef.current = 'ready';
        setSessionStatus('ready');
      } catch {
        if (request.signal.aborted) return;
        conceal();
        sessionStatusRef.current = 'unavailable';
        setSessionStatus('unavailable');
      } finally {
        window.clearTimeout(timeout);
        if (pending === request) pending = undefined;
      }
    };

    const resume = () => {
      conceal();
      void checkSession();
    };

    void checkSession();
    const interval = window.setInterval(() => {
      if (sessionStatusRef.current === 'expired') return;
      void checkSession();
    }, 30_000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pagehide', conceal);
    window.addEventListener('pageshow', resume);
    window.addEventListener('popstate', resume, true);
    const endSession = () => {
      setDraftResetKey((k) => k + 1);
      conceal();
    };
    window.addEventListener('lawoffice:recheck-session', resume);
    window.addEventListener('lawoffice:session-ended', endSession);
    return () => {
      pending?.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('pagehide', conceal);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('popstate', resume, true);
      window.removeEventListener('lawoffice:recheck-session', resume);
      window.removeEventListener('lawoffice:session-ended', endSession);
    };
  }, [isPublicAuthPage, router]);

  if (isPublicAuthPage) {
    return (
      <>
        <Suspense fallback={null}>
          <SessionExpiredAlert />
        </Suspense>
        {!pathname.startsWith('/offline') && <ConnectivityBanner />}
        {children}
      </>
    );
  }

  const viewLocked = sessionStatus !== 'ready' || refreshingSession;
  return (
    <>
      {viewLocked && (
        <main className="mx-auto max-w-xl space-y-3 p-6 text-[#172A35]" aria-live="polite" data-testid="protected-view-lock">
          {sessionStatus === 'expired' ? (
            <>
              <p role="alert">انتهت الجلسة. يرجى تسجيل الدخول مرة أخرى.</p>
              <a className="font-semibold underline min-h-[44px] inline-flex items-center" href="/login" target="_blank" rel="noopener noreferrer">
                فتح تسجيل الدخول في نافذة جديدة
              </a>
            </>
          ) : sessionStatus === 'unavailable' ? (
            <p role="alert">تعذر التحقق من الجلسة. تحقق من الاتصال ثم أعد المحاولة.</p>
          ) : (
            <p>جارٍ التحقق من الجلسة...</p>
          )}
          {(sessionStatus === 'expired' || sessionStatus === 'unavailable') && (
            <button type="button" className="block min-h-[44px] font-semibold underline"
              onClick={() => window.dispatchEvent(new Event('lawoffice:recheck-session'))}>
              إعادة التحقق من الجلسة
            </button>
          )}
        </main>
      )}
      <div ref={privateViewRef} hidden={viewLocked}>
    <NavigationGuardProvider key={draftResetKey}>
      <div
        id="app-shell-content"
        className="min-h-screen flex flex-col bg-[#F4F6F7] text-[#172A35] overflow-x-clip max-w-full"
      >
        {/* 1. Skip to Content Link */}
        <SkipLink />

        {/* 2-4. Sticky Top Bar (Connectivity Banner + Accessible Header) */}
        <div ref={topBarRef} className="sticky top-0 z-40">
          <ConnectivityBanner sticky={false} />

          {/* 3. Session Expiry Feedback if triggered */}
          <Suspense fallback={null}>
            <SessionExpiredAlert />
          </Suspense>

          <AppHeader
            onToggleDrawer={() => {
              drawerOpenerRef.current = triggerRef.current;
              setIsDrawerOpen((prev) => !prev);
            }}
            isDrawerOpen={isDrawerOpen}
            drawerTriggerRef={triggerRef}
            user={viewUser}
            showNotifications={sessionStatus === 'ready' && viewUser?.role === 'OWNER'}
          />
        </div>

        {/* 5. Desktop Body: Main Content + Sidebar */}
        <div className="flex-1 flex flex-row">
          {/* Primary Main Landmark */}
          <main
            id="main-content"
            role="main"
            dir="rtl"
            tabIndex={-1}
            data-testid="main-content"
            className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8 pb-[max(5rem,calc(var(--mobile-nav-height,0px)+1rem))] sm:pb-8 overflow-x-clip lg:ms-[232px] focus:outline-hidden"
          >
            {children}
          </main>

          {/* Right Desktop Sidebar (232px) */}
          <DesktopSidebar userRole={viewUser?.role} />
        </div>

        {/* 6. Mobile Bottom Nav Bar */}
        <MobileBottomNav
          navRef={mobileNavRef}
          isDrawerOpen={isDrawerOpen}
          onOpenDrawer={(opener) => {
            drawerOpenerRef.current = opener;
            setIsDrawerOpen(true);
          }}
          userRole={viewUser?.role}
        />
      </div>

      {/* 7. Accessible Tablet/Mobile Drawer Modal & Portal Target (outside #app-shell-content, inside auth-locked wrapper) */}
      <TabletDrawer
        isOpen={isDrawerOpen}
        onClose={handleCloseDrawer}
        triggerRef={drawerOpenerRef}
        userRole={viewUser?.role}
      />
      <div id="app-shell-modal-root" />
    </NavigationGuardProvider>
      </div>
    </>
  );
}
