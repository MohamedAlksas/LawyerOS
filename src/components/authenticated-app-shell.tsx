'use client';

import React, {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useTransition,
  useCallback,
  useSyncExternalStore,
} from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { clearSearchSessionStore } from '@/lib/search-session-store';
import type { UserRole } from '@/modules/identity/types';
import { ConnectivityBanner } from './connectivity-banner';
import { SkipLink } from './skip-link';
import { NavigationGuardProvider, bypassBeforeUnload } from './navigation-guard';
import { setDrawerShellInert } from './productivity/productivity-ui-types';
import { isCommandPaletteShortcut } from '@/lib/command-palette';
import { DiwanPreferencesProvider } from './diwan-preferences';
import { DiwanPageTransition, clearAllDialogExitGhosts } from './diwan-motion';
import { QuickAddProvider } from './quick-add-context';
import { DiwanAppLaunchOverlay } from './diwan-launch-stage';
import { AppShellViewLockedContext } from './app-shell-context';
import {
  markLaunchCompleted,
  resolveInitialLaunchDecision,
  subscribeLaunchLifecycle,
  type DiwanLaunchDecision,
} from '@/lib/diwan-launch-lifecycle';

interface AuthenticatedAppShellProps {
  children: React.ReactNode;
}

type ViewSession = {
  actorId: string;
  sessionId: string;
  role: UserRole;
  name?: string;
  email?: string;
  resumed?: boolean;
  sessionExpiresAt?: string | null;
  rememberedBrowserExpiresAt?: string | null;
};

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type AuthenticatedShellChromeModule = typeof import('./authenticated-shell-chrome');

let cachedShellChromeModule: AuthenticatedShellChromeModule | null = null;
let pendingShellChromePromise: Promise<AuthenticatedShellChromeModule> | null = null;

function loadShellChromeModule(): Promise<AuthenticatedShellChromeModule> {
  if (cachedShellChromeModule) return Promise.resolve(cachedShellChromeModule);
  if (!pendingShellChromePromise) {
    pendingShellChromePromise = import('./authenticated-shell-chrome')
      .then((mod) => {
        cachedShellChromeModule = mod;
        return mod;
      })
      .catch((err) => {
        pendingShellChromePromise = null;
        throw err;
      });
  }
  return pendingShellChromePromise;
}

function getServerLaunchSnapshot(): DiwanLaunchDecision {
  return 'skip';
}

export default function AuthenticatedAppShell({ children }: AuthenticatedAppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const handleCloseDrawer = useCallback(() => setIsDrawerOpen(false), []);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const handleOpenCommandPalette = useCallback(() => setIsCommandPaletteOpen(true), []);
  const handleCloseCommandPalette = useCallback(() => setIsCommandPaletteOpen(false), []);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);
  const [shellChrome, setShellChrome] = useState<AuthenticatedShellChromeModule | null>(
    () => cachedShellChromeModule
  );
  const shellChromeRef = useRef<AuthenticatedShellChromeModule | null>(shellChrome);
  useIsomorphicLayoutEffect(() => {
    shellChromeRef.current = shellChrome;
  }, [shellChrome]);
  const [sessionStatus, setSessionStatus] = useState<'checking' | 'ready' | 'expired' | 'unavailable'>('checking');
  const sessionStatusRef = useRef(sessionStatus);
  useEffect(() => {
    sessionStatusRef.current = sessionStatus;
  }, [sessionStatus]);
  const [draftResetKey, setDraftResetKey] = useState(0);
  const [viewUser, setViewUser] = useState<{ name?: string; email?: string; role?: UserRole } | null>(null);
  const [actorKey, setActorKey] = useState<string | null>(null);
  const [refreshingSession, startSessionRefresh] = useTransition();
  const refreshingSessionRef = useRef(refreshingSession);
  useIsomorphicLayoutEffect(() => {
    refreshingSessionRef.current = refreshingSession;
  }, [refreshingSession]);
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

  // Reset drawer state when crossing into desktop breakpoint (>= 1031px)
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

  const launchDecision = useSyncExternalStore<DiwanLaunchDecision>(
    subscribeLaunchLifecycle,
    () => resolveInitialLaunchDecision(pathname),
    getServerLaunchSnapshot
  );

  const isLaunchOverlayActive =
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
    if (launchDecision === 'play' && (sessionStatus === 'expired' || sessionStatus === 'unavailable')) {
      markLaunchCompleted();
      document.documentElement.removeAttribute('data-diwan-launch');
      return;
    }
    if (launchDecision === 'skip') {
      document.documentElement.removeAttribute('data-diwan-launch');
    }
  }, [launchDecision, sessionStatus]);

  useEffect(() => {
    setDrawerShellInert(isDrawerOpen);
    return () => setDrawerShellInert(false);
  }, [isDrawerOpen]);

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
  }, [sessionStatus, draftResetKey, shellChrome]);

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
  }, [sessionStatus, draftResetKey, shellChrome]);

  const viewLocked = sessionStatus !== 'ready' || refreshingSession || !shellChrome;
  // Only the verified home view may paint beneath the moving curtain.
  const homeReady = pathname === '/' && !viewLocked;
  const concealPrivateView = viewLocked || (isLaunchOverlayActive && !homeReady);

  useIsomorphicLayoutEffect(() => {
    if (privateViewRef.current) {
      privateViewRef.current.hidden = concealPrivateView;
    }
  }, [concealPrivateView]);

  useEffect(() => {
    let cancelled = false;
    let pendingChromeLoad = false;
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
    const ensureShellChromeLoaded = () => {
      if (cancelled || shellChromeRef.current || pendingChromeLoad) return;
      pendingChromeLoad = true;
      void loadShellChromeModule()
        .then((mod) => {
          pendingChromeLoad = false;
          if (cancelled) return;
          shellChromeRef.current = mod;
          setShellChrome(mod);
        })
        .catch(() => {
          pendingChromeLoad = false;
          // A late chunk failure must not replace the expired-session login action.
          if (cancelled || sessionStatusRef.current === 'expired') return;
          conceal();
          sessionStatusRef.current = 'unavailable';
          setSessionStatus('unavailable');
        });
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
          // Silent remembered-browser resume (resumed: true) or same-actor rotation:
          // refresh Server Component props while keeping same-actor drafts mounted and without redirecting to /login.
          startSessionRefresh(() => {
            router.refresh();
            setSessionStatus('ready');
          });
          return;
        }
        if (privateViewRef.current) {
          privateViewRef.current.hidden =
            isLaunchOverlayActiveRef.current || refreshingSessionRef.current || !shellChromeRef.current;
        }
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
      if (!shellChromeRef.current && document.visibilityState !== 'hidden') {
        ensureShellChromeLoaded();
      }
      void checkSession({ lockOnTransientFailure: true });
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        resume();
      }
    };

    ensureShellChromeLoaded();
    void checkSession({ lockOnTransientFailure: true });
    const interval = window.setInterval(() => {
      if (sessionStatusRef.current === 'expired') return;
      if (sessionStatusRef.current === 'unavailable' && !shellChromeRef.current) return;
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
      cancelled = true;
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
  }, [router]);

  const commandPaletteEnabled =
    !isLaunchOverlayActive &&
    sessionStatus === 'ready' &&
    !refreshingSession &&
    Boolean(shellChrome) &&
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

  return (
    <>
      {isLaunchOverlayActive && (
        <DiwanAppLaunchOverlay
          homeReady={homeReady}
          shellRef={privateViewRef}
          onComplete={handleLaunchOverlayComplete}
        />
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
      <div
        ref={privateViewRef}
        hidden={concealPrivateView}
        inert={isLaunchOverlayActive}
        aria-hidden={isLaunchOverlayActive || undefined}
      >
    <AppShellViewLockedContext.Provider value={viewLocked}>
    <DiwanPreferencesProvider actorKey={actorKey}>
    <QuickAddProvider>
    <NavigationGuardProvider key={draftResetKey}>
      <div
        id="app-shell-content"
        className="min-h-screen flex flex-col bg-[#F5F6F2] print:bg-white text-[#162E2A] overflow-x-clip max-w-full"
      >
        {/* 1. Skip to Content Link */}
        <SkipLink />

        {/* 2-4. Sticky Top Bar (Accessible Header) */}
        <div
          ref={topBarRef}
          className="sticky top-0 [@media(max-height:500px)]:static z-40 min-[1031px]:ms-[var(--diwan-rail-w)]"
        >
          {!viewLocked && <ConnectivityBanner />}
          {shellChrome && (
            <shellChrome.AppHeader
              onToggleDrawer={() => {
                drawerOpenerRef.current = triggerRef.current;
                setIsDrawerOpen((prev) => !prev);
              }}
              isDrawerOpen={isDrawerOpen}
              drawerTriggerRef={triggerRef}
              user={viewUser}
              showNotifications={sessionStatus === 'ready' && viewUser?.role === 'OWNER'}
              showQuickSearch={commandPaletteEnabled || (homeReady && viewUser?.role === 'OWNER')}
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
          )}
        </div>

        {/* 5. Desktop Body: Sidebar + Main Content */}
        <div className="flex-1 flex flex-row">
          {/* Right Desktop Sidebar (228px wide, 200px medium desktop) */}
          {shellChrome && <shellChrome.DesktopSidebar userRole={viewUser?.role} user={viewUser} />}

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
        {shellChrome && (
          <shellChrome.MobileBottomNav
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
        )}
      </div>

      {/* 7. Accessible Tablet/Mobile Drawer Modal & Portal Target (outside #app-shell-content, inside auth-locked wrapper) */}
      {shellChrome && (
        <shellChrome.TabletDrawer
          isOpen={isDrawerOpen}
          onClose={handleCloseDrawer}
          triggerRef={drawerOpenerRef}
          userRole={viewUser?.role}
        />
      )}
      {shellChrome && (
        <shellChrome.CommandPalette
          isOpen={isCommandPaletteOpen}
          onClose={handleCloseCommandPalette}
          enabled={commandPaletteEnabled}
          triggerRef={commandPaletteTriggerRef}
        />
      )}
      <div id="app-shell-modal-root" />
    </NavigationGuardProvider>
    </QuickAddProvider>
    </DiwanPreferencesProvider>
    </AppShellViewLockedContext.Provider>
      </div>
    </>
  );
}
