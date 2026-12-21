'use client';

import React, { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useDiwanPreferences } from './diwan-preferences';

const FLIP_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';
const FLIP_DURATION_MS = 260;

/**
 * Triggers the Diwan 2.0 `diwan-arrive` transition ONLY when the route pathname changes.
 * Data refreshes on the same pathname never replay the arrival animation.
 */
export function DiwanPageTransition({
  children,
  className = '',
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const pathname = usePathname();
  const { isReducedMotion } = useDiwanPreferences();

  return (
    <div
      key={pathname}
      className={`${isReducedMotion ? '' : 'diwan-arrive'} ${className}`.trim()}
    >
      {children}
    </div>
  );
}

/**
 * Smoothly slides an active highlight indicator element across sibling links/tabs
 * using the Web Animations API FLIP technique, guarded by `!isReducedMotion`.
 */
export function useSlidingIndicator(activeKey: string | null | undefined) {
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const prevRectRef = useRef<DOMRect | null>(null);
  const { isReducedMotion } = useDiwanPreferences();

  useEffect(() => {
    const el = indicatorRef.current;
    if (!el) return;
    const nextRect = el.getBoundingClientRect();
    const prevRect = prevRectRef.current;
    prevRectRef.current = nextRect;

    if (isReducedMotion || !prevRect || typeof el.animate !== 'function') {
      return;
    }

    const dx = prevRect.left - nextRect.left;
    const dy = prevRect.top - nextRect.top;
    const sx = nextRect.width > 0 ? prevRect.width / nextRect.width : 1;
    const sy = nextRect.height > 0 ? prevRect.height / nextRect.height : 1;

    if (
      Math.abs(dx) < 1 &&
      Math.abs(dy) < 1 &&
      Math.abs(sx - 1) < 0.01 &&
      Math.abs(sy - 1) < 0.01
    ) {
      return;
    }

    const anim = el.animate(
      [
        {
          transformOrigin: 'top left',
          transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
        },
        {
          transformOrigin: 'top left',
          transform: 'translate(0px, 0px) scale(1, 1)',
        },
      ],
      {
        duration: FLIP_DURATION_MS,
        easing: FLIP_EASING,
      }
    );

    return () => {
      anim.cancel();
    };
  }, [activeKey, isReducedMotion]);

  return indicatorRef;
}