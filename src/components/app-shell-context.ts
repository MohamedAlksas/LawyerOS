'use client';

import { createContext, useContext } from 'react';

export const AppShellViewLockedContext = createContext(false);

export function useAppShellViewLocked(): boolean {
  return useContext(AppShellViewLockedContext);
}
