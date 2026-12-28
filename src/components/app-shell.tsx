'use client';

import React, {
  createContext,
  useContext,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useTransition,
  useCallback,
  useSyncExternalStore,
  Suspense,
} from 'react';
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
import { NavigationGuardProvider, bypassBeforeUnload } from './navigation-guard';
import { setDrawerShellInert } from './productivity/productivity-ui-types';
import { CommandPalette } from './command-palette';
import { isCommandPaletteShortcut } from '@/lib/command-palette';
import { DiwanPreferencesProvider } from './diwan-preferences';
import { DiwanPageTransition, clearAllDialogExitGhosts } from './diwan-motion';
import { QuickAddProvider } from './quick-add-context';
import { DiwanAppLaunchOverlay } from './diwan-launch-stage';
import {
  markLaunchCompleted,
  resolveInitialLaunchDecision,
  subscribeLaunchLifecycle,
  type DiwanLaunchDecision,
} from '@/lib/diwan-launch-lifecycle';

interface AppShellProps {
  children: React.ReactNode;
}

type ViewSession = { actorId: string; sessionId: string; role: UserRole; name?: string; email?: string };

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function getServerLaunchSnapshot(): DiwanLaunchDecision {
  return 'skip';
}

const AppShellViewLockedContext = createContext(false);

export function useAppShellViewLocked(): boolean {
  return useContext(AppShellViewLockedContext);
}

export function AppShell({ children }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const handleCloseDrawer = useCallback(() => setIsDrawerOpen(false), []);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const handleOpenCommandPalette = useCallback(() => setIsCommandPaletteOpen(true), []);
  const handleCloseCommandPalette = useCallback(() => setIsCommandPaletteOpen(false), []);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);
  const [sessionStatus, setSessionStatus] = useState<'checking' | 'ready' | 'expired' | 'unavailable'>('checking');
  const sessionStatusRef = useRef(sessionStatus);
  useEffect(() => {
    sessionStatusRef.current = sessionStatus;
  }, [sessionStatus]);
  const [draftResetKey, setDraftResetKey] = useState(0);
  const [viewUser, setViewUser] = useState<{ name?: string; email?: string; role?: UserRole } | null>(null);
  const [actorKey, setActorKey] = useState<string | null>(null);
  const [refreshingSession, startSessionRefresh] = useTransition();
  const privateViewRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const mobileNavRef = useRef<HTMLElement>(null);
  const sessionRef = useRef<ViewSession | null>(null);
  const lastSessionRef = useRef<ViewSession | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const drawerOpenerRef = useRef<HTMLButtonElement | null>(null);
  const commandPaletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const desktopQuickAddTriggerRef = useRef<HTMLButtonElement | null>(null);
  const quickAddReturnFocusRef = useRef<HTMLButtonElement | null>(null);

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

    const mediaQuery = window.matchMedia('(min-width: 1031px)');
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

  const launchDecision = useSyncExternalStore<DiwanLaunchDecision>(
    subscribeLaunchLifecycle,
    () => (isPublicAuthPage ? 'skip' : resolveInitialLaunchDecision(pathname)),
    getServerLaunchSnapshot
  );

  const isLaunchOverlayActive =
    !isPublicAuthPage &&
    launchDecision === 'play' &&
    sessionStatus !== 'expired' &&
    sessionStatus !== 'unavailable';

  const isLaunchOverlayActiveRef = useRef(isLaunchOverlayActive);
  useIsomorphicLayoutEffect(() => {
    isLaunchOverlayActiveRef.current = isLaunchOverlayActive;
  }, [isLaunchOverlayActive]);

  const handleLaunchOverlayComplete = useCallback(() => {
    markLaunchCompleted();
  }, []);

  useEffect(() => {
    if (pathname.startsWith('/offline')) {
      document.documentElement.removeAttribute('data-diwan-launch');
      return;
    }
    if (isPublicAuthPage) return;
    if (launchDecision === 'play' && (sessionStatus === 'expired' || sessionStatus === 'unavailable')) {
      markLaunchCompleted();
      document.documentElement.removeAttribute('data-diwan-launch');
      return;
    }
    if (launchDecision === 'skip') {
      document.documentElement.removeAttribute('data-diwan-launch');
    }
  }, [isPublicAuthPage, launchDecision, pathname, sessionStatus]);

  const [prevPublicAuthPage, setPrevPublicAuthPage] = useState(isPublicAuthPage);
  if (prevPublicAuthPage !== isPublicAuthPage) {
    setPrevPublicAuthPage(isPublicAuthPage);
    // A return from the public auth screens needs a new check before the private shell paints.
    if (isPublicAuthPage) {
      setIsDrawerOpen(false);
      setIsCommandPaletteOpen(false);
      setIsQuickAddOpen(false);
      setSessionStatus('checking');
      setViewUser(null);
      setActorKey(null);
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
    const reserveSpace = () => {
      const pos = getComputedStyle(nav).position;
      rootStyle.setProperty('--mobile-nav-height', pos === 'static' ? '0px' : `${nav.offsetHeight}px`);
    };
    reserveSpace();
    const observer = new ResizeObserver(reserveSpace);
    observer.observe(nav);
    const shortMq = window.matchMedia('(max-height: 500px)');
    if (typeof shortMq.addEventListener === 'function') {
      shortMq.addEventListener('change', reserveSpace);
    } else {
      shortMq.addListener(reserveSpace);
    }
    return () => {
      observer.disconnect();
      if (typeof shortMq.removeEventListener === 'function') {
        shortMq.removeEventListener('change', reserveSpace);
      } else {
        shortMq.removeListener(reserveSpace);
      }
      rootStyle.removeProperty('--mobile-nav-height');
    };
  }, [isPublicAuthPage, sessionStatus, draftResetKey]);

  useIsomorphicLayoutEffect(() => {
    const topBar = topBarRef.current;
    if (!topBar) return;

    const rootStyle = document.documentElement.style;
    const reserveTop = () => {
      const pos = getComputedStyle(topBar).position;
      rootStyle.setProperty('--shell-top-height', pos === 'static' ? '0px' : `${topBar.offsetHeight}px`);
    };
    reserveTop();
    const observer = new ResizeObserver(reserveTop);
    observer.observe(topBar);
    const shortMq = window.matchMedia('(max-height: 500px)');
    if (typeof shortMq.addEventListener === 'function') {
      shortMq.addEventListener('change', reserveTop);
    } else {
      shortMq.addListener(reserveTop);
    }
    return () => {
      observer.disconnect();
      if (typeof shortMq.removeEventListener === 'function') {
        shortMq.removeEventListener('change', reserveTop);
      } else {
        shortMq.removeListener(reserveTop);
      }
      rootStyle.removeProperty('--shell-top-height');
    };
  }, [isPublicAuthPage, sessionStatus, draftResetKey]);

  const viewLocked = sessionStatus !== 'ready' || refreshingSession;
  const concealPrivateView = viewLocked || isLaunchOverlayActive;

  useIsomorphicLayoutEffect(() => {
    if (!isPublicAuthPage && privateViewRef.current) {
      privateViewRef.current.hidden = concealPrivateView;
    }
  }, [isPublicAuthPage, concealPrivateView]);

  useEffect(() => {
    if (isPublicAuthPage) {
      sessionRef.current = null;
      lastSessionRef.current = null;
      return;
    }

    let pending: AbortController | undefined;
    const conceal = () => {
      pending?.abort();
      pending = undefined;
      clearAllDialogExitGhosts();
      // Conceal synchronously so a browser's history snapshot cannot paint private content on resume.
      if (privateViewRef.current) privateViewRef.current.hidden = true;
      setIsDrawerOpen(false);
      setIsCommandPaletteOpen(false);
      setIsQuickAddOpen(false);
      sessionStatusRef.current = 'checking';
      setSessionStatus('checking');
    };
    const checkSession = async (options?: { lockOnTransientFailure?: boolean }) => {
      const lockOnTransientFailure = options?.lockOnTransientFailure ?? true;
      if (pending || document.visibilityState === 'hidden') return;
      const request = new AbortController();
      pending = request;
      let timedOut = false;
      const timeout = window.setTimeout(() => {
        if (pending !== request) return;
        timedOut = true;
        request.abort();
        if (lockOnTransientFailure || sessionRef.current === null) {
          conceal();
          sessionStatusRef.current = 'unavailable';
          setSessionStatus('unavailable');
        }
      }, 5_000);

      try {
        const response = await fetch('/api/auth/view-session', { cache: 'no-store', signal: request.signal });
        if (request.signal.aborted) return;
        if (response.status === 401) {
          sessionRef.current = null;
          clearSearchSessionStore();
          setViewUser(null);
          setActorKey(null);
          conceal();
          sessionStatusRef.current = 'expired';
          setSessionStatus('expired');
          return;
        }
        if (!response.ok) throw new Error('Session check unavailable');
        const session: ViewSession = await response.json();
        if (request.signal.aborted) return;
        const nextActorKey = `${session.actorId}:${session.role}:${session.sessionId}`;
        setActorKey((prev) => (prev === nextActorKey ? prev : nextActorKey));
        setViewUser((prev) =>
          prev &&
          prev.name === session.name &&
          prev.email === session.email &&
          prev.role === session.role
            ? prev
            : { name: session.name, email: session.email, role: session.role }
        );
        const previous = lastSessionRef.current;
        sessionRef.current = session;
        lastSessionRef.current = session;
        if (previous && (previous.actorId !== session.actorId || previous.role !== session.role || previous.sessionId !== session.sessionId)) {
          clearSearchSessionStore();
          conceal();
          if (previous.actorId !== session.actorId || previous.role !== session.role) {
            bypassBeforeUnload();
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
        if (privateViewRef.current) privateViewRef.current.hidden = isLaunchOverlayActiveRef.current;
        sessionStatusRef.current = 'ready';
        setSessionStatus('ready');
      } catch {
        if (timedOut || request.signal.aborted) return;
        if (lockOnTransientFailure || sessionRef.current === null) {
          conceal();
          sessionStatusRef.current = 'unavailable';
          setSessionStatus('unavailable');
        }
      } finally {
        window.clearTimeout(timeout);
        if (pending === request) pending = undefined;
      }
    };

    const resume = () => {
      conceal();
      void checkSession({ lockOnTransientFailure: true });
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        resume();
      }
    };

    void checkSession({ lockOnTransientFailure: true });
    const interval = window.setInterval(() => {
      if (sessionStatusRef.current === 'expired') return;
      void checkSession({ lockOnTransientFailure: false });
    }, 30_000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pagehide', conceal);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('popstate', resume, true);
    const endSession = () => {
      sessionRef.current = null;
      lastSessionRef.current = null;
      setActorKey(null);
      setViewUser(null);
      setIsQuickAddOpen(false);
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
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('popstate', resume, true);
      window.removeEventListener('lawoffice:recheck-session', resume);
      window.removeEventListener('lawoffice:session-ended', endSession);
    };
  }, [isPublicAuthPage, router]);

  const commandPaletteEnabled =
    !isPublicAuthPage &&
    !isLaunchOverlayActive &&
    sessionStatus === 'ready' &&
    !refreshingSession &&
    viewUser?.role === 'OWNER';

  useEffect(() => {
    if (!commandPaletteEnabled) return;
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !isCommandPaletteShortcut(event)) return;
      const openDialogs = Array.from(
        document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')
      );
      const hasBlockingDialog = openDialogs.some((dialog) => {
        const testId = dialog.getAttribute('data-testid');
        return testId !== 'command-palette-dialog' && testId !== 'tablet-drawer';
      });
      if (hasBlockingDialog) return;
      event.preventDefault();
      setIsDrawerOpen(false);
      setIsCommandPaletteOpen((prev) => !prev);
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [commandPaletteEnabled]);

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

  return (
    <>
      {isLaunchOverlayActive && (
        <DiwanAppLaunchOverlay onComplete={handleLaunchOverlayComplete} />
      )}
      {viewLocked && !isLaunchOverlayActive && <ConnectivityBanner />}
      {viewLocked && !isLaunchOverlayActive && (
        <main className="pointer-events-auto mx-auto max-w-xl space-y-3 p-6 text-[#182E2A]" aria-live="polite" data-testid="protected-view-lock">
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
      <div ref={privateViewRef} hidden={concealPrivateView}>
    <AppShellViewLockedContext.Provider value={viewLocked}>
    <DiwanPreferencesProvider actorKey={actorKey}>
    <QuickAddProvider>
    <NavigationGuardProvider key={draftResetKey}>
      <div
        id="app-shell-content"
        className="min-h-screen flex flex-col bg-[#F5F6F2] text-[#162E2A] overflow-x-clip max-w-full"
      >
        {/* 1. Skip to Content Link */}
        <SkipLink />

        {/* 2-4. Sticky Top Bar (Accessible Header) */}
        <div
          ref={topBarRef}
          className="sticky top-0 [@media(max-height:500px)]:static z-40 min-[1031px]:ms-[var(--diwan-rail-w)]"
        >
          {!viewLocked && <ConnectivityBanner />}
          <AppHeader
            onToggleDrawer={() => {
              drawerOpenerRef.current = triggerRef.current;
              setIsDrawerOpen((prev) => !prev);
            }}
            isDrawerOpen={isDrawerOpen}
            drawerTriggerRef={triggerRef}
            user={viewUser}
            showNotifications={sessionStatus === 'ready' && viewUser?.role === 'OWNER'}
            showQuickSearch={commandPaletteEnabled}
            isCommandPaletteOpen={isCommandPaletteOpen}
            onOpenCommandPalette={handleOpenCommandPalette}
            commandPaletteTriggerRef={commandPaletteTriggerRef}
            quickAddOpen={isQuickAddOpen}
            onQuickAddOpenChange={(nextOpen) => {
              if (nextOpen) {
                quickAddReturnFocusRef.current = desktopQuickAddTriggerRef.current;
              }
              setIsQuickAddOpen(nextOpen);
            }}
            quickAddReturnFocusRef={quickAddReturnFocusRef}
            onRegisterDesktopQuickAddTrigger={(el) => {
              desktopQuickAddTriggerRef.current = el;
            }}
          />
        </div>

        {/* 5. Desktop Body: Sidebar + Main Content */}
        <div className="flex-1 flex flex-row">
          {/* Right Desktop Sidebar (228px wide, 200px medium desktop) */}
          <DesktopSidebar userRole={viewUser?.role} user={viewUser} />

          {/* Primary Main Landmark */}
          <main
            id="main-content"
            role="main"
            dir="rtl"
            tabIndex={-1}
            data-testid="main-content"
            className="flex-1 min-w-0 px-[14px] max-[360px]:px-[10px] pt-[17px] min-[740px]:px-[18px] min-[740px]:pt-[22px] min-[1031px]:px-[clamp(20px,2.55vw,46px)] min-[1031px]:pt-[26px] pb-[max(5.5rem,calc(var(--mobile-nav-height,0px)+1rem))] [@media(max-height:500px)]:pb-4 min-[1031px]:pb-[46px] overflow-x-clip min-[1031px]:ms-[var(--diwan-rail-w)] focus:outline-hidden"
          >
            <div className="max-w-[1580px] mx-auto w-full">
              <DiwanPageTransition>{children}</DiwanPageTransition>
            </div>
          </main>
        </div>

        {/* 6. Mobile / Tablet Bottom Nav Bar */}
        <MobileBottomNav
          navRef={mobileNavRef}
          isDrawerOpen={isDrawerOpen}
          isQuickAddOpen={isQuickAddOpen}
          onOpenDrawer={(opener) => {
            drawerOpenerRef.current = opener;
            setIsDrawerOpen(true);
          }}
          onOpenQuickAdd={(opener) => {
            quickAddReturnFocusRef.current = opener;
            setIsQuickAddOpen(true);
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
      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={handleCloseCommandPalette}
        enabled={commandPaletteEnabled}
        triggerRef={commandPaletteTriggerRef}
      />
      <div id="app-shell-modal-root" />
    </NavigationGuardProvider>
    </QuickAddProvider>
    </DiwanPreferencesProvider>
    </AppShellViewLockedContext.Provider>
      </div>
    </>
  );
}
