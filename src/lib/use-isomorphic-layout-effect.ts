'use client';

import { useEffect, useLayoutEffect } from 'react';

/**
 * Uses useLayoutEffect in the browser and falls back to useEffect during SSR
 * to avoid React SSR hydration warnings while running synchronously on client commit.
 */
export const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;
