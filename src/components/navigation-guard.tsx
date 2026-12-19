'use client';

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import Link from 'next/link';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type GuardEntry = { dirty: boolean; pending: boolean };
const NavigationGuards = createContext<Set<GuardEntry> | null>(null);
const FormDrafts = createContext<Map<string, unknown> | null>(null);
const activeBeforeUnloadCleanups = new Set<() => void>();

export function bypassBeforeUnload(): void {
  for (const cleanup of Array.from(activeBeforeUnloadCleanups)) {
    cleanup();
  }
  activeBeforeUnloadCleanups.clear();
}

export function NavigationGuardProvider({ children }: { children: ReactNode }) {
  const [guards] = useState(() => new Set<GuardEntry>());
  const [drafts] = useState(() => new Map<string, unknown>());
  return (
    <NavigationGuards value={guards}>
      <FormDrafts value={drafts}>{children}</FormDrafts>
    </NavigationGuards>
  );
}

// Same-document browser history can leave a form without invoking Link.onNavigate.
// Keep its draft inside the private shell, scoped to the authorized actor and URL.
export function useFormDraft<T>(ownerId: string, pathname: string) {
  const drafts = useContext(FormDrafts);
  const key = `${ownerId}:${pathname}`;
  const [restored] = useState(() => drafts?.get(key) as T | undefined);
  const mounted = useRef(false);

  useIsomorphicLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  return {
    restored,
    read: () => drafts?.get(key) as T | undefined,
    keep: (snapshot: T) => drafts?.set(key, snapshot),
    clear: () => drafts?.delete(key),
    isCurrent: () => mounted.current && window.location.pathname === pathname,
  };
}

export function useHasFormDraft() {
  const drafts = useContext(FormDrafts);
  return (ownerId: string, pathname: string) => drafts?.has(`${ownerId}:${pathname}`) ?? false;
}

export function useLeaveGuard(dirty: boolean, pending: boolean) {
  const guards = useContext(NavigationGuards);

  useEffect(() => {
    if (!dirty && !pending) return;

    const entry: GuardEntry = { dirty, pending };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };

    const cleanup = () => {
      guards?.delete(entry);
      window.removeEventListener('beforeunload', beforeUnload);
      activeBeforeUnloadCleanups.delete(cleanup);
    };

    guards?.add(entry);
    window.addEventListener('beforeunload', beforeUnload);
    activeBeforeUnloadCleanups.add(cleanup);
    return cleanup;
  }, [dirty, guards, pending]);
}

export function useCanLeavePage() {
  const guards = useContext(NavigationGuards);
  return () => {
    if (!guards || guards.size === 0) return true;
    const entries = Array.from(guards);
    if (entries.some((entry) => entry.pending)) {
      window.alert('انتظر نتيجة الحفظ أو أعد محاولة العملية الأصلية قبل مغادرة الصفحة.');
      return false;
    }
    if (entries.some((entry) => entry.dirty)) {
      return window.confirm('لديك تغييرات غير محفوظة. هل تريد مغادرة الصفحة؟');
    }
    return true;
  };
}

export function GuardedLink({ onNavigate, ...props }: ComponentProps<typeof Link>) {
  const canLeavePage = useCanLeavePage();
  return (
    <Link
      {...props}
      onNavigate={(event) => {
        const href =
          typeof props.href === 'string'
            ? props.href
            : (() => {
                const path = props.href.pathname ?? '';
                if (!props.href.query) return path;
                if (typeof props.href.query === 'string') return `${path}?${props.href.query}`;
                const sp = new URLSearchParams();
                for (const [k, v] of Object.entries(props.href.query)) {
                  if (v === undefined || v === null) continue;
                  if (Array.isArray(v)) v.forEach((item) => sp.append(k, String(item)));
                  else sp.set(k, String(v));
                }
                const qs = sp.toString();
                return qs ? `${path}?${qs}` : path;
              })();
        if (typeof window !== 'undefined' && href) {
          try {
            const targetUrl = new URL(href, window.location.href);
            if (
              targetUrl.origin === window.location.origin &&
              targetUrl.pathname === window.location.pathname &&
              targetUrl.search === window.location.search
            ) {
              onNavigate?.(event);
              return;
            }
          } catch {
            // Fall through to standard leave guard check
          }
        }
        if (!canLeavePage()) {
          event.preventDefault();
          return;
        }
        onNavigate?.(event);
      }}
    />
  );
}
