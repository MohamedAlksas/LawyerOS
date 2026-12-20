'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export interface QuickAddMatterContext {
  matterId: string;
  matterTitle: string;
  matterFileCode: string;
  activeTab?: string;
}

interface QuickAddContextValue {
  matterContext: QuickAddMatterContext | null;
  setMatterContext: (ctx: QuickAddMatterContext | null) => void;
}

const QuickAddContext = createContext<QuickAddContextValue>({
  matterContext: null,
  setMatterContext: () => undefined,
});

export function QuickAddProvider({ children }: { children: React.ReactNode }) {
  const [matterContext, setMatterContextState] = useState<QuickAddMatterContext | null>(null);

  const setMatterContext = useCallback((ctx: QuickAddMatterContext | null) => {
    setMatterContextState(ctx);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionEnded = () => {
      setMatterContextState(null);
    };
    window.addEventListener('lawoffice:session-ended', handleSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', handleSessionEnded);
  }, []);

  const value = useMemo(
    () => ({ matterContext, setMatterContext }),
    [matterContext, setMatterContext]
  );

  return <QuickAddContext.Provider value={value}>{children}</QuickAddContext.Provider>;
}

export function useQuickAddMatterContext(): QuickAddMatterContext | null {
  return useContext(QuickAddContext).matterContext;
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