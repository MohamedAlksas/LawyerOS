'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { SavedMatterAssociation } from '@/lib/contextual-return-notice';

export interface QuickAddMatterContext {
  matterId: string;
  matterTitle: string;
  matterFileCode: string;
  activeTab?: string;
}

export interface ContextualReturnFocusIntent {
  matterId: string;
  tab: string;
  outcome: 'saved' | 'cancelled';
  entityKind: 'task' | 'deadline';
  createdId?: string;
  savedAssociation?: SavedMatterAssociation;
  savedStatus?: string;
  timestampMs: number;
}

const CONTEXTUAL_RETURN_FOCUS_TTL_MS = 15_000;

export function parseReturnMatterTarget(href: string): { matterId: string; tab: string } | null {
  try {
    const parsed = new URL(href, 'http://127.0.0.1');
    const match = /^\/matters\/([^/]+)$/.exec(parsed.pathname);
    if (!match) return null;
    const matterId = decodeURIComponent(match[1]!);
    if (!matterId) return null;
    const tab = parsed.searchParams.get('tab')?.trim() || 'overview';
    return { matterId, tab };
  } catch {
    return null;
  }
}

interface QuickAddContextValue {
  matterContext: QuickAddMatterContext | null;
  setMatterContext: (ctx: QuickAddMatterContext | null) => void;
  setPendingReturnFocus: (intent: ContextualReturnFocusIntent | null) => void;
  consumePendingReturnFocus: (matterId: string) => ContextualReturnFocusIntent | null;
}

const QuickAddContext = createContext<QuickAddContextValue>({
  matterContext: null,
  setMatterContext: () => undefined,
  setPendingReturnFocus: () => undefined,
  consumePendingReturnFocus: () => null,
});

export function QuickAddProvider({ children }: { children: React.ReactNode }) {
  const [matterContext, setMatterContextState] = useState<QuickAddMatterContext | null>(null);
  const pendingReturnFocusRef = useRef<ContextualReturnFocusIntent | null>(null);

  const setMatterContext = useCallback((ctx: QuickAddMatterContext | null) => {
    setMatterContextState(ctx);
  }, []);

  const setPendingReturnFocus = useCallback((intent: ContextualReturnFocusIntent | null) => {
    pendingReturnFocusRef.current = intent;
  }, []);

  const consumePendingReturnFocus = useCallback((matterId: string): ContextualReturnFocusIntent | null => {
    const intent = pendingReturnFocusRef.current;
    if (!intent) return null;
    if (Date.now() - intent.timestampMs > CONTEXTUAL_RETURN_FOCUS_TTL_MS) {
      pendingReturnFocusRef.current = null;
      return null;
    }
    if (intent.matterId !== matterId) return null;
    pendingReturnFocusRef.current = null;
    return intent;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionEnded = () => {
      setMatterContextState(null);
      pendingReturnFocusRef.current = null;
    };
    window.addEventListener('lawoffice:session-ended', handleSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', handleSessionEnded);
  }, []);

  const value = useMemo(
    () => ({ matterContext, setMatterContext, setPendingReturnFocus, consumePendingReturnFocus }),
    [matterContext, setMatterContext, setPendingReturnFocus, consumePendingReturnFocus]
  );

  return <QuickAddContext.Provider value={value}>{children}</QuickAddContext.Provider>;
}

export function useQuickAddMatterContext(): QuickAddMatterContext | null {
  return useContext(QuickAddContext).matterContext;
}

export function useQuickAddContext(): QuickAddContextValue {
  return useContext(QuickAddContext);
}

/**
 * Registers the active matter on `/matters/[id]` so the global Quick Add Sheet
 * switches to contextual "إضافة للملف" mode while viewing that matter.
 */
export function useRegisterQuickAddMatter(ctx: QuickAddMatterContext | null) {
  const { setMatterContext } = useContext(QuickAddContext);
  const matterId = ctx?.matterId ?? null;
  const matterTitle = ctx?.matterTitle ?? null;
  const matterFileCode = ctx?.matterFileCode ?? null;
  const activeTab = ctx?.activeTab;

  useEffect(() => {
    if (!matterId || !matterTitle || !matterFileCode) {
      setMatterContext(null);
      return;
    }
    setMatterContext({ matterId, matterTitle, matterFileCode, activeTab });
    return () => setMatterContext(null);
  }, [matterId, matterTitle, matterFileCode, activeTab, setMatterContext]);
}