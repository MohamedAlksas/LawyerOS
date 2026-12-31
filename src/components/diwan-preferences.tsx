'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { clearAllDialogExitGhosts } from './diwan-motion';
import type { MatterKind } from '@/modules/matters/matter-types';

export interface RecentMatterItem {
  id: string;
  kind: MatterKind;
  title: string;
  fileCode: string;
  clientName: string;
}

interface ActorScopedPrefsState {
  actorKey: string;
  privacyMode: boolean;
  reducedMotionPref: boolean;
  largeText: boolean;
  pinnedMatterIds: Set<string>;
  recentMatters: RecentMatterItem[];
}

interface DiwanPreferencesContextValue {
  privacyMode: boolean;
  togglePrivacyMode: () => void;
  setPrivacyMode: (next: boolean) => void;
  maskMoneyDisplay: (text: string) => string;
  reducedMotionPref: boolean;
  largeText: boolean;
  toggleLargeText: () => void;
  toggleReducedMotion: () => void;
  setReducedMotionPref: (next: boolean) => void;
  prefersReducedMotion: boolean;
  isReducedMotion: boolean;
  pinnedMatterIds: Set<string>;
  togglePinMatter: (id: string) => void;
  isMatterPinned: (id: string) => boolean;
  recentMatters: RecentMatterItem[];
  recordRecentMatter: (item: RecentMatterItem) => void;
  showToast: (message: string) => void;
}

const MAX_RECENT_MATTERS = 5;
const MASKED_MONEY_TEXT = '•••• ج.م';
const TOAST_AUTO_DISMISS_MS = 2600;

function createEmptyState(actorKey: string): ActorScopedPrefsState {
  return {
    actorKey,
    privacyMode: false,
    reducedMotionPref: false,
    largeText: false,
    pinnedMatterIds: new Set<string>(),
    recentMatters: [],
  };
}

const defaultContext: DiwanPreferencesContextValue = {
  privacyMode: false,
  togglePrivacyMode: () => undefined,
  setPrivacyMode: () => undefined,
  maskMoneyDisplay: (text) => text,
  reducedMotionPref: false,
  largeText: false,
  toggleLargeText: () => undefined,
  toggleReducedMotion: () => undefined,
  setReducedMotionPref: () => undefined,
  prefersReducedMotion: false,
  isReducedMotion: false,
  pinnedMatterIds: new Set<string>(),
  togglePinMatter: () => undefined,
  isMatterPinned: () => false,
  recentMatters: [],
  recordRecentMatter: () => undefined,
  showToast: () => undefined,
};

const DiwanPreferencesContext = createContext<DiwanPreferencesContextValue>(defaultContext);

export function useDiwanPreferences(): DiwanPreferencesContextValue {
  return useContext(DiwanPreferencesContext);
}

interface DiwanPreferencesProviderProps {
  actorKey: string | null;
  children: React.ReactNode;
}

export function DiwanPreferencesProvider({ actorKey, children }: DiwanPreferencesProviderProps) {
  const normalizedKey = actorKey ?? '';
  const [state, setState] = useState<ActorScopedPrefsState>(() => createEmptyState(normalizedKey));
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [toastOpen, setToastOpen] = useState(false);
  const toastTimerRef = useRef<number | null>(null);
  const toastClearTimerRef = useRef<number | null>(null);

  // Reset all in-memory preferences whenever actor/role/session changes.
  const effectiveState = state.actorKey === normalizedKey ? state : createEmptyState(normalizedKey);
  if (state.actorKey !== normalizedKey) {
    setState(createEmptyState(normalizedKey));
  }

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setPrefersReducedMotion(mq.matches);
    sync();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionEnded = () => {
      clearAllDialogExitGhosts();
      setState(createEmptyState(normalizedKey));
      setToastOpen(false);
      setToastMessage(null);
    };
    window.addEventListener('lawoffice:session-ended', handleSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', handleSessionEnded);
  }, [normalizedKey]);

  const isReducedMotion = effectiveState.reducedMotionPref || prefersReducedMotion;

  useEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute('data-diwan-large-text', effectiveState.largeText);
    return () => root.removeAttribute('data-diwan-large-text');
  }, [effectiveState.largeText]);

  const toggleLargeText = useCallback(() => {
    setState((prev) => {
      const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
      return { ...base, largeText: !base.largeText };
    });
  }, [normalizedKey]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const shell = document.getElementById('app-shell-content');
    if (effectiveState.reducedMotionPref) {
      root.setAttribute('data-diwan-reduced-motion', 'true');
      shell?.setAttribute('data-diwan-reduced-motion', 'true');
    } else {
      root.removeAttribute('data-diwan-reduced-motion');
      shell?.removeAttribute('data-diwan-reduced-motion');
    }
    return () => {
      root.removeAttribute('data-diwan-reduced-motion');
      shell?.removeAttribute('data-diwan-reduced-motion');
    };
  }, [effectiveState.reducedMotionPref]);

  // Immediately cancel any in-flight WAAPI/CSS/SVG animations after CSS suppression is applied.
  useEffect(() => {
    if (!isReducedMotion || typeof document === 'undefined') {
      return;
    }
    try {
      clearAllDialogExitGhosts();
      if (typeof document.getAnimations === 'function') {
        for (const anim of document.getAnimations()) {
          anim.cancel();
        }
      }
    } catch {
      // Ignore if environment does not implement animation queries
    }
  }, [isReducedMotion]);

  useEffect(() => {
    if (!effectiveState.privacyMode) return;
    clearAllDialogExitGhosts();
  }, [effectiveState.privacyMode]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (toastClearTimerRef.current !== null) window.clearTimeout(toastClearTimerRef.current);
    };
  }, []);

  const showToast = useCallback((message: string) => {
    if (typeof window === 'undefined') return;
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    if (toastClearTimerRef.current !== null) window.clearTimeout(toastClearTimerRef.current);
    setToastMessage(message);
    setToastOpen(true);
    toastTimerRef.current = window.setTimeout(() => {
      setToastOpen(false);
      toastTimerRef.current = null;
      toastClearTimerRef.current = window.setTimeout(() => {
        setToastMessage(null);
        toastClearTimerRef.current = null;
      }, 260);
    }, TOAST_AUTO_DISMISS_MS);
  }, []);

  const setPrivacyMode = useCallback(
    (next: boolean) => {
      setState((prev) => {
        const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
        return { ...base, privacyMode: next };
      });
    },
    [normalizedKey]
  );

  const togglePrivacyMode = useCallback(() => {
    setState((prev) => {
      const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
      return { ...base, privacyMode: !base.privacyMode };
    });
  }, [normalizedKey]);

  const setReducedMotionPref = useCallback(
    (next: boolean) => {
      setState((prev) => {
        const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
        return { ...base, reducedMotionPref: next };
      });
    },
    [normalizedKey]
  );

  const toggleReducedMotion = useCallback(() => {
    setState((prev) => {
      const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
      return { ...base, reducedMotionPref: !base.reducedMotionPref };
    });
  }, [normalizedKey]);

  const togglePinMatter = useCallback(
    (id: string) => {
      if (!id) return;
      setState((prev) => {
        const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
        const nextPins = new Set(base.pinnedMatterIds);
        if (nextPins.has(id)) nextPins.delete(id);
        else nextPins.add(id);
        return { ...base, pinnedMatterIds: nextPins };
      });
    },
    [normalizedKey]
  );

  const isMatterPinned = useCallback(
    (id: string) => effectiveState.pinnedMatterIds.has(id),
    [effectiveState.pinnedMatterIds]
  );

  const recordRecentMatter = useCallback(
    (item: RecentMatterItem) => {
      if (!item.id) return;
      setState((prev) => {
        const base = prev.actorKey === normalizedKey ? prev : createEmptyState(normalizedKey);
        const existingFirst = base.recentMatters[0];
        if (
          existingFirst &&
          existingFirst.id === item.id &&
          existingFirst.kind === item.kind &&
          existingFirst.title === item.title &&
          existingFirst.fileCode === item.fileCode &&
          existingFirst.clientName === item.clientName
        ) {
          return prev;
        }
        const deduped = base.recentMatters.filter((entry) => entry.id !== item.id);
        return {
          ...base,
          recentMatters: [item, ...deduped].slice(0, MAX_RECENT_MATTERS),
        };
      });
    },
    [normalizedKey]
  );

  const maskMoneyDisplay = useCallback(
    (text: string) => (effectiveState.privacyMode ? MASKED_MONEY_TEXT : text),
    [effectiveState.privacyMode]
  );

  const value = useMemo<DiwanPreferencesContextValue>(
    () => ({
      privacyMode: effectiveState.privacyMode,
      togglePrivacyMode,
      setPrivacyMode,
      maskMoneyDisplay,
      reducedMotionPref: effectiveState.reducedMotionPref,
      largeText: effectiveState.largeText,
      toggleLargeText,
      toggleReducedMotion,
      setReducedMotionPref,
      prefersReducedMotion,
      isReducedMotion,
      pinnedMatterIds: effectiveState.pinnedMatterIds,
      togglePinMatter,
      isMatterPinned,
      recentMatters: effectiveState.recentMatters,
      recordRecentMatter,
      showToast,
    }),
    [
      effectiveState.privacyMode,
      effectiveState.reducedMotionPref,
      effectiveState.largeText,
      toggleLargeText,
      effectiveState.pinnedMatterIds,
      effectiveState.recentMatters,
      togglePrivacyMode,
      setPrivacyMode,
      maskMoneyDisplay,
      toggleReducedMotion,
      setReducedMotionPref,
      prefersReducedMotion,
      isReducedMotion,
      togglePinMatter,
      isMatterPinned,
      recordRecentMatter,
      showToast,
    ]
  );

  return (
    <DiwanPreferencesContext.Provider value={value}>
      {children}
      <DiwanToast message={toastMessage} open={toastOpen} />
    </DiwanPreferencesContext.Provider>
  );
}

export function DiwanToast({ message, open }: { message: string | null; open: boolean }) {
  return (
    <div
      id="diwan-toast"
      data-testid="diwan-toast"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={`diwan-toast ${open && message ? 'open' : ''}`}
    >
      {message ?? ''}
    </div>
  );
}
