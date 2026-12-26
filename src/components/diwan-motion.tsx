'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useDiwanPreferences } from './diwan-preferences';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const DIWAN_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
export const DIWAN_FLIP_DURATION_MS = 260;
export const DIWAN_EXIT_DURATION_MS = 155;

/**
 * Triggers the Diwan `diwan-arrive` transition ONLY when the route pathname changes.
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
 * Smoothly slides an active highlight indicator element across sibling links/tabs/options
 * using the Web Animations API FLIP technique, guarded by `!isReducedMotion`.
 * Handles zero-rect guards, rapid interruptions, and immediate reduced-motion cancellation.
 */
export function useSlidingIndicator(
  activeKey: string | null | undefined,
  options?: { duration?: number }
) {
  const duration = options?.duration ?? DIWAN_FLIP_DURATION_MS;
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const prevRectRef = useRef<DOMRect | null>(null);
  const activeAnimRef = useRef<Animation | null>(null);
  const { isReducedMotion } = useDiwanPreferences();

  useIsomorphicLayoutEffect(() => {
    const el = indicatorRef.current;
    if (!el) {
      activeAnimRef.current?.cancel();
      activeAnimRef.current = null;
      return;
    }

    // If an animation is currently running, capture its live visual rect before canceling.
    const liveRect = activeAnimRef.current ? el.getBoundingClientRect() : null;
    if (activeAnimRef.current) {
      activeAnimRef.current.cancel();
      activeAnimRef.current = null;
    }

    const nextRect = el.getBoundingClientRect();
    const prevRect = liveRect ?? prevRectRef.current;
    prevRectRef.current = nextRect;

    if (
      isReducedMotion ||
      !prevRect ||
      prevRect.width === 0 ||
      prevRect.height === 0 ||
      nextRect.width === 0 ||
      nextRect.height === 0 ||
      typeof el.animate !== 'function'
    ) {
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
        duration,
        easing: DIWAN_EASE,
      }
    );
    activeAnimRef.current = anim;

    const handleFinish = () => {
      if (activeAnimRef.current === anim) {
        activeAnimRef.current = null;
      }
    };
    anim.addEventListener('finish', handleFinish, { once: true });
    anim.addEventListener('cancel', handleFinish, { once: true });

    return () => {
      anim.cancel();
      if (activeAnimRef.current === anim) {
        activeAnimRef.current = null;
      }
    };
  }, [activeKey, duration, isReducedMotion]);

  return indicatorRef;
}

/**
 * Keeps an overlay/dialog/sheet mounted briefly for its exit animation when `!isReducedMotion`.
 * Under reduced motion, closes synchronously with zero exit delay.
 * Rapid close→reopen cancels any pending unmount timer cleanly.
 */
export function useAnimatedPresence(isOpen: boolean, exitDurationMs = DIWAN_EXIT_DURATION_MS) {
  const { isReducedMotion } = useDiwanPreferences();
  const [rendered, setRendered] = useState(isOpen);
  const [isClosing, setIsClosing] = useState(false);
  const timerRef = useRef<number | null>(null);

  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (prevIsOpen !== isOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setRendered(true);
      setIsClosing(false);
    } else if (isReducedMotion) {
      setRendered(false);
      setIsClosing(false);
    } else if (rendered) {
      setIsClosing(true);
    }
  }

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (isOpen) {
      return;
    }

    if (isReducedMotion) {
      const raf = window.requestAnimationFrame(() => {
        setRendered(false);
        setIsClosing(false);
      });
      return () => window.cancelAnimationFrame(raf);
    }

    if (rendered) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setRendered(false);
        setIsClosing(false);
      }, exitDurationMs);
    }

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [isOpen, isReducedMotion, rendered, exitDurationMs]);

  if (isReducedMotion) {
    return { shouldRender: isOpen, isClosing: false };
  }

  return { shouldRender: isOpen || rendered, isClosing: !isOpen && isClosing };
}

/**
 * Smooth collapsible disclosure powered by WAAPI height/opacity animation.
 * - Zero hidden focus targets (`inert` applied immediately when closing/collapsed).
 * - Handles responsive breakpoints via `alwaysVisibleQuery` (e.g. `(min-width: 1024px)`).
 * - Handles rapid reversals from live mid-flight height.
 * - Synchronous zero-animation toggle under reduced motion.
 */
export function DiwanDisclosure({
  open,
  id,
  alwaysVisibleQuery,
  alwaysVisibleClass = '',
  className = '',
  children,
}: {
  open: boolean;
  id?: string;
  alwaysVisibleQuery?: string;
  alwaysVisibleClass?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const hasMountedRef = useRef(false);
  const { isReducedMotion } = useDiwanPreferences();
  const [isCollapsedDom, setIsCollapsedDom] = useState(!open);
  const [prevOpen, setPrevOpen] = useState(open);

  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) {
      setIsCollapsedDom(false);
    } else if (isReducedMotion) {
      setIsCollapsedDom(true);
    }
  }

  const applyVisibilityAndInert = useCallback((el: HTMLDivElement, shouldShow: boolean) => {
    if (shouldShow) {
      el.hidden = false;
      el.removeAttribute('inert');
      el.style.display = '';
    } else {
      el.setAttribute('inert', '');
      el.hidden = true;
      el.style.display = 'none';
    }
    el.style.height = '';
    el.style.overflow = '';
    el.style.opacity = '';
  }, []);

  useEffect(() => {
    if (!alwaysVisibleQuery || typeof window === 'undefined') return;
    const mq = window.matchMedia(alwaysVisibleQuery);
    const onBreakpoint = () => {
      const el = ref.current;
      if (!el) return;
      if (animRef.current) {
        animRef.current.cancel();
        animRef.current = null;
      }
      if (mq.matches) {
        el.hidden = false;
        el.removeAttribute('inert');
        el.style.display = '';
        el.style.height = '';
        el.style.overflow = '';
        el.style.opacity = '';
      } else {
        applyVisibilityAndInert(el, open);
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onBreakpoint);
      return () => mq.removeEventListener('change', onBreakpoint);
    }
    mq.addListener(onBreakpoint);
    return () => mq.removeListener(onBreakpoint);
  }, [alwaysVisibleQuery, applyVisibilityAndInert, open]);

  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const isAlwaysVisible =
      alwaysVisibleQuery && typeof window !== 'undefined'
        ? window.matchMedia(alwaysVisibleQuery).matches
        : false;

    if (isAlwaysVisible) {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (animRef.current) {
        animRef.current.cancel();
        animRef.current = null;
      }
      el.hidden = false;
      el.removeAttribute('inert');
      el.style.display = '';
      el.style.height = '';
      el.style.overflow = '';
      el.style.opacity = '';
      hasMountedRef.current = true;
      return;
    }

    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      applyVisibilityAndInert(el, open);
      return;
    }

    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    const wasRunning = Boolean(animRef.current);
    const currentHeight = wasRunning ? el.getBoundingClientRect().height : open ? 0 : el.scrollHeight;
    const currentOpacity = wasRunning ? Number.parseFloat(getComputedStyle(el).opacity || '1') : open ? 0 : 1;

    if (animRef.current) {
      animRef.current.cancel();
      animRef.current = null;
    }

    if (isReducedMotion || typeof el.animate !== 'function') {
      applyVisibilityAndInert(el, open);
      setIsCollapsedDom(!open);
      return;
    }

    if (open) {
      el.hidden = false;
      el.removeAttribute('inert');
      el.style.display = '';
      el.style.height = 'auto';
      el.style.overflow = 'hidden';
      const targetHeight = el.scrollHeight;
      el.style.height = `${currentHeight}px`;

      const anim = el.animate(
        [
          { height: `${currentHeight}px`, opacity: String(currentOpacity) },
          { height: `${targetHeight}px`, opacity: '1' },
        ],
        { duration: 180, easing: DIWAN_EASE }
      );
      animRef.current = anim;
      anim.addEventListener(
        'finish',
        () => {
          if (animRef.current === anim) {
            animRef.current = null;
            el.style.height = '';
            el.style.overflow = '';
            el.style.opacity = '';
          }
        },
        { once: true }
      );
    } else {
      // Prevent focus entering a closing disclosure immediately.
      el.setAttribute('inert', '');
      el.style.overflow = 'hidden';

      const finishClose = () => {
        if (closeTimerRef.current !== null) {
          window.clearTimeout(closeTimerRef.current);
          closeTimerRef.current = null;
        }
        applyVisibilityAndInert(el, false);
        setIsCollapsedDom(true);
      };

      const anim = el.animate(
        [
          { height: `${currentHeight}px`, opacity: String(currentOpacity) },
          { height: '0px', opacity: '0' },
        ],
        { duration: 160, easing: DIWAN_EASE }
      );
      animRef.current = anim;
      anim.addEventListener(
        'finish',
        () => {
          if (animRef.current === anim) {
            animRef.current = null;
            finishClose();
          }
        },
        { once: true }
      );
      // Safety fallback so collapsed final state never depends solely on animation finish.
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        if (animRef.current === anim) {
          anim.cancel();
          animRef.current = null;
        }
        finishClose();
      }, 190);
    }

    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (animRef.current) {
        animRef.current.cancel();
        animRef.current = null;
      }
    };
  }, [open, alwaysVisibleQuery, applyVisibilityAndInert, isReducedMotion]);

  const shouldApplyHidden = !open && (isReducedMotion || isCollapsedDom);
  const resolvedClass = shouldApplyHidden ? `hidden ${alwaysVisibleClass} ${className}`.trim() : className;

  return (
    <div ref={ref} id={id} className={resolvedClass}>
      {children}
    </div>
  );
}

/**
 * Accessible collapsible replacement for raw <details>, animating smoothly without
 * leaving hidden focus targets when collapsed.
 */
export function DiwanDetailsDisclosure({
  summary,
  defaultOpen = false,
  className = '',
  children,
}: {
  summary: React.ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = React.useId();

  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((prev) => !prev)}
        className="w-full min-h-[44px] flex items-center justify-between gap-2 text-start font-bold cursor-pointer rounded-[8px] px-2 py-1.5 hover:bg-[#F5F9F6] text-[#162E2A] focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 diwan-pressable"
      >
        <span>{summary}</span>
        <svg
          viewBox="0 0 24 24"
          className={`w-4 h-4 shrink-0 text-[#586E68] transition-transform duration-[180ms] ${open ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      <DiwanDisclosure open={open} id={contentId} className="pt-2">
        {children}
      </DiwanDisclosure>
    </div>
  );
}

const EMPTY_ID_SET = new Set<string>();

/**
 * Tracks strictly newly inserted IDs after initial mount so list items animate ONCE
 * on genuine arrival and NEVER replay/stagger on first render, polling, or navigation.
 */
export function useNewItemIds(ids: readonly string[], durationMs = 260): Set<string> {
  const { isReducedMotion } = useDiwanPreferences();
  const seenRef = useRef<Set<string> | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const [newIds, setNewIds] = useState<Set<string>>(EMPTY_ID_SET);
  const idsSignature = ids.join('\0');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSessionEnded = () => {
      seenRef.current = null;
      setNewIds((prev) => (prev.size === 0 ? prev : EMPTY_ID_SET));
    };
    window.addEventListener('lawoffice:session-ended', onSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', onSessionEnded);
  }, []);

  useEffect(() => {
    const currentIds = idsSignature ? idsSignature.split('\0') : [];
    if (seenRef.current === null) {
      seenRef.current = new Set(currentIds);
      return;
    }

    const added: string[] = [];
    for (const id of currentIds) {
      if (id && !seenRef.current.has(id)) {
        added.push(id);
        seenRef.current.add(id);
      }
    }

    if (added.length === 0 || isReducedMotion) {
      return;
    }

    const addedSet = new Set(added);
    const raf = window.requestAnimationFrame(() => {
      setNewIds(addedSet);
    });

    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
    }
    clearTimerRef.current = window.setTimeout(() => {
      clearTimerRef.current = null;
      setNewIds((prev) => (prev.size === 0 ? prev : EMPTY_ID_SET));
    }, durationMs);

    return () => {
      window.cancelAnimationFrame(raf);
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, [idsSignature, isReducedMotion, durationMs]);

  return isReducedMotion ? EMPTY_ID_SET : newIds;
}

/**
 * Restrained SVG checkmark that draws its stroke (320ms) ONLY on confirmed success
 * when `!isReducedMotion`. Static completed check under reduced motion.
 */
export function DiwanCheckmark({
  animate = true,
  className = 'w-4 h-4',
  dataTestId,
}: {
  animate?: boolean;
  className?: string;
  dataTestId?: string;
}) {
  const { isReducedMotion } = useDiwanPreferences();
  const shouldAnimate = animate && !isReducedMotion;

  return (
    <svg
      viewBox="0 0 24 24"
      className={`${className} shrink-0 fill-none stroke-current`}
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-testid={dataTestId}
    >
      <path d="M20 6L9 17l-5-5" className={shouldAnimate ? 'diwan-tick-path' : undefined} />
    </svg>
  );
}

/**
 * Visual-only RTL-logical pill switch track and thumb to pair inside existing
 * `aria-pressed` toggle buttons without changing accessible semantics or labels.
 */
export function DiwanSwitchVisual({
  checked,
  onDark = false,
}: {
  checked: boolean;
  onDark?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`diwan-switch-track ${checked ? 'is-on' : ''} ${
        onDark ? 'border border-white/50 !bg-white/25' : ''
      }`.trim()}
    >
      <span className="diwan-switch-thumb" />
    </span>
  );
}

/**
 * Small reusable helper for clipboard copy buttons (resets confirmation after durationMs).
 * No clipboard permissions are requested until invoked.
 */
export function useCopyConfirmation(durationMs = 1800) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyText = useCallback(
    async (text: string, key = 'default'): Promise<boolean> => {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        return false;
      }
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopiedKey(null);
        }, durationMs);
        return true;
      } catch {
        return false;
      }
    },
    [durationMs]
  );

  return { copiedKey, copyText };
}

const EXIT_GHOST_STRIP_ATTRS = [
  'id',
  'data-testid',
  'role',
  'aria-modal',
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
  'aria-live',
  'name',
  'tabindex',
  'for',
  'form',
  'autofocus',
  'action',
  'method',
  'href',
  'download',
  'target',
  'contenteditable',
] as const;

const FORM_CONTROL_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'FIELDSET',
  'OPTGROUP',
  'OPTION',
]);

const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
]);

function isSensitiveControl(el: HTMLElement): boolean {
  const getAttr = typeof el.getAttribute === 'function' ? el.getAttribute.bind(el) : () => null;
  if (getAttr('data-sensitive') === 'true' || getAttr('data-private') === 'true') {
    return true;
  }
  const type = getAttr('type')?.toLowerCase() ?? '';
  if (type === 'password' || type === 'hidden') {
    return true;
  }
  const ac = getAttr('autocomplete')?.toLowerCase() ?? '';
  if (ac) {
    for (const token of ac.split(/\s+/)) {
      if (SENSITIVE_AUTOCOMPLETE_TOKENS.has(token)) {
        return true;
      }
    }
  }
  return false;
}

interface ActiveExitGhostRecord {
  wrapper: HTMLDivElement;
  cleanup: () => void;
}

const activeExitGhosts = new Set<ActiveExitGhostRecord>();

/**
 * Immediately removes all active visual exit ghosts and cancels their animations.
 * Safe to invoke during reduced-motion activation, privacy lock, or session termination.
 */
export function clearAllDialogExitGhosts(): void {
  for (const record of Array.from(activeExitGhosts)) {
    record.cleanup();
  }
  if (typeof document !== 'undefined') {
    document
      .querySelectorAll('[data-diwan-exit-ghost-wrapper="true"], [data-diwan-exit-ghost="true"]')
      .forEach((el) => el.remove());
  }
}

/**
 * Sanitizes a cloned dialog/drawer DOM tree so it can serve purely as a
 * non-interactive visual exit animation ghost without duplicate IDs, test IDs,
 * ARIA landmarks, focus targets, sensitive values, scripts, or active media requests.
 */
export function sanitizeExitGhostTree(source: HTMLElement, clone: HTMLElement): void {
  const sourceControls = source.querySelectorAll<HTMLElement>('input, textarea, select');
  const cloneControls = clone.querySelectorAll<HTMLElement>('input, textarea, select');
  const pairCount = Math.min(sourceControls.length, cloneControls.length);
  for (let i = 0; i < pairCount; i += 1) {
    const srcEl = sourceControls[i];
    const dstEl = cloneControls[i];
    if (!srcEl || !dstEl) continue;
    const tag = srcEl.tagName?.toUpperCase();
    if (tag === 'INPUT') {
      const srcInput = srcEl as HTMLInputElement;
      const dstInput = dstEl as HTMLInputElement;
      const inputType =
        srcEl.getAttribute?.('type')?.toLowerCase() ??
        dstEl.getAttribute?.('type')?.toLowerCase() ??
        '';
      if (inputType === 'file') {
        // Never assign a non-empty value to a file input (throws DOMException InvalidStateError).
        dstInput.removeAttribute('value');
        continue;
      }
      if (isSensitiveControl(srcEl) || isSensitiveControl(dstEl)) {
        try {
          dstInput.value = '';
        } catch {
          // Ignore non-writable value properties
        }
        dstInput.checked = false;
        dstInput.removeAttribute('value');
        dstInput.removeAttribute('checked');
        continue;
      }
      if (inputType === 'checkbox' || inputType === 'radio') {
        dstInput.checked = Boolean(srcInput.checked);
      } else {
        try {
          dstInput.value = srcInput.value;
        } catch {
          // Ignore inputs that disallow programmatic value assignment
        }
        if (typeof srcInput.checked === 'boolean') {
          dstInput.checked = srcInput.checked;
        }
      }
    } else if (tag === 'TEXTAREA') {
      if (isSensitiveControl(srcEl) || isSensitiveControl(dstEl)) {
        (dstEl as HTMLTextAreaElement).value = '';
        dstEl.removeAttribute('value');
      } else {
        (dstEl as HTMLTextAreaElement).value = (srcEl as HTMLTextAreaElement).value;
      }
    } else if (tag === 'SELECT') {
      if (isSensitiveControl(srcEl) || isSensitiveControl(dstEl)) {
        (dstEl as HTMLSelectElement).value = '';
      } else {
        (dstEl as HTMLSelectElement).value = (srcEl as HTMLSelectElement).value;
      }
    }
  }

  // Remove any script tags from the visual clone
  clone.querySelectorAll?.('script').forEach((node) => node.remove());

  // Neutralize embedded/active media so cloning never triggers duplicate loads or plugins
  clone
    .querySelectorAll?.('iframe, object, embed, video, audio, source, track')
    .forEach((node) => {
      for (const attr of ['src', 'srcdoc', 'data', 'poster', 'srcset', 'autoplay', 'controls']) {
        node.removeAttribute(attr);
      }
      if (typeof (node as HTMLElement).replaceChildren === 'function') {
        (node as HTMLElement).replaceChildren();
      }
    });

  // Strip private document preview or blob image URLs to avoid leaking or refetching private content
  clone.querySelectorAll?.('img').forEach((node) => {
    const src = node.getAttribute?.('src') ?? '';
    const testId = node.getAttribute?.('data-testid') ?? '';
    if (
      src.includes('/api/documents/') ||
      src.startsWith('blob:') ||
      testId === 'document-preview-image'
    ) {
      node.removeAttribute('src');
      node.removeAttribute('srcset');
    }
  });

  // Clear explicitly marked sensitive content containers (e.g. one-time recovery codes)
  clone
    .querySelectorAll?.('[data-sensitive="true"], [data-private="true"]')
    .forEach((node) => {
      node.textContent = '';
    });

  const sanitizeNode = (el: HTMLElement) => {
    for (const attr of EXIT_GHOST_STRIP_ATTRS) {
      el.removeAttribute(attr);
    }
    const tag = el.tagName?.toUpperCase();
    if (tag && FORM_CONTROL_TAGS.has(tag)) {
      (el as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled = true;
      el.setAttribute('disabled', '');
    }
    el.style.pointerEvents = 'none';
  };

  sanitizeNode(clone);
  const descendants = clone.querySelectorAll<HTMLElement>('*');
  for (let i = 0; i < descendants.length; i += 1) {
    const node = descendants[i];
    if (node) sanitizeNode(node);
  }

  clone.setAttribute('aria-hidden', 'true');
  clone.setAttribute('data-diwan-exit-ghost', 'true');
  clone.setAttribute('inert', '');
  (clone as HTMLElement & { inert?: boolean }).inert = true;
  clone.style.pointerEvents = 'none';
}

interface UseDialogExitGhostOptions {
  isOpen: boolean;
  mountedRoot: HTMLElement | null;
  backdropClassName: string;
  enterClass: string;
  exitClass: string;
  durationMs?: number;
  disabled?: boolean;
}

/**
 * Spawns a sanitized, non-interactive visual exit clone when a Radix dialog/drawer
 * unmounts synchronously on close. Captures the real committed DOM node via a stable
 * callback ref so layout-effect ordering never drops the reference.
 * Clears immediately on reopen, route change, unmount, privacy lock, session end,
 * or live/OS reduced-motion activation.
 */
export function useDialogExitGhost({
  isOpen,
  mountedRoot,
  backdropClassName,
  enterClass,
  exitClass,
  durationMs = DIWAN_EXIT_DURATION_MS,
  disabled = false,
}: UseDialogExitGhostOptions) {
  const { isReducedMotion, privacyMode } = useDiwanPreferences();
  const pathname = usePathname();
  const liveNodeRef = useRef<HTMLElement | null>(null);
  const activeRecordRef = useRef<ActiveExitGhostRecord | null>(null);
  const timerRef = useRef<number | null>(null);
  const prevIsOpenRef = useRef(isOpen);
  const prevPathnameRef = useRef(pathname);
  const isReducedMotionRef = useRef(isReducedMotion);
  const disabledRef = useRef(disabled);
  const mountedRootRef = useRef(mountedRoot);
  const isUnmountedRef = useRef(false);
  const optionsRef = useRef({ backdropClassName, enterClass, exitClass, durationMs });

  useIsomorphicLayoutEffect(() => {
    isReducedMotionRef.current = isReducedMotion;
  }, [isReducedMotion]);

  useIsomorphicLayoutEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useIsomorphicLayoutEffect(() => {
    mountedRootRef.current = mountedRoot;
  }, [mountedRoot]);

  useIsomorphicLayoutEffect(() => {
    optionsRef.current = { backdropClassName, enterClass, exitClass, durationMs };
  }, [backdropClassName, enterClass, exitClass, durationMs]);

  const clearGhost = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const record = activeRecordRef.current;
    if (record) {
      activeRecordRef.current = null;
      activeExitGhosts.delete(record);
      try {
        if (typeof record.wrapper.getAnimations === 'function') {
          for (const anim of record.wrapper.getAnimations({ subtree: true })) {
            anim.cancel();
          }
        }
      } catch {
        // Ignore if environment does not implement getAnimations
      }
      record.wrapper.remove();
    }
  }, []);

  const captureContentNode = useCallback((node: HTMLElement | null) => {
    if (node) {
      liveNodeRef.current = node;
    }
  }, []);

  const spawnGhost = useCallback(
    (sourceEl: HTMLElement) => {
      if (
        isUnmountedRef.current ||
        isReducedMotionRef.current ||
        disabledRef.current ||
        typeof document === 'undefined' ||
        typeof window === 'undefined'
      ) {
        return;
      }
      if (
        document.documentElement.getAttribute('data-diwan-reduced-motion') === 'true' ||
        (typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      ) {
        return;
      }
      const root = mountedRootRef.current ?? document.getElementById('app-shell-modal-root') ?? document.body;
      if (!root) return;

      const {
        backdropClassName: currentBackdropClass,
        enterClass: currentEnterClass,
        exitClass: currentExitClass,
        durationMs: currentDurationMs,
      } = optionsRef.current;

      clearGhost();

      const wrapper = document.createElement('div');
      wrapper.setAttribute('aria-hidden', 'true');
      wrapper.setAttribute('data-diwan-exit-ghost-wrapper', 'true');
      wrapper.setAttribute('inert', '');
      (wrapper as HTMLElement & { inert?: boolean }).inert = true;
      wrapper.style.pointerEvents = 'none';

      const backdrop = document.createElement('div');
      backdrop.setAttribute('aria-hidden', 'true');
      backdrop.style.pointerEvents = 'none';
      backdrop.className = `${currentBackdropClass} diwan-backdrop-exit pointer-events-none`.trim();
      wrapper.appendChild(backdrop);

      let clone: HTMLElement | null = null;
      try {
        clone = sourceEl.cloneNode(true) as HTMLElement;
        if (currentEnterClass) {
          clone.classList.remove(currentEnterClass);
        }
        if (currentExitClass) {
          clone.classList.add(currentExitClass);
        }
        clone.classList.add('pointer-events-none');
        sanitizeExitGhostTree(sourceEl, clone);
        wrapper.appendChild(clone);
      } catch {
        // Safe fallback: animate backdrop fade only if cloning/sanitizing throws
        clone = null;
      }

      root.appendChild(wrapper);

      const handleAnimationDone = (event: Event) => {
        if (clone && event.target === clone) {
          clearGhost();
        }
      };
      if (clone) {
        clone.addEventListener('animationend', handleAnimationDone, { once: true });
        clone.addEventListener('animationcancel', handleAnimationDone, { once: true });
      }

      const record: ActiveExitGhostRecord = {
        wrapper,
        cleanup: () => {
          if (clone) {
            clone.removeEventListener('animationend', handleAnimationDone);
            clone.removeEventListener('animationcancel', handleAnimationDone);
          }
          clearGhost();
        },
      };
      activeRecordRef.current = record;
      activeExitGhosts.add(record);

      // Bounded safety fallback so cleanup never depends solely on animationend firing
      timerRef.current = window.setTimeout(() => {
        record.cleanup();
      }, currentDurationMs + 45);
    },
    [clearGhost]
  );

  useIsomorphicLayoutEffect(() => {
    const wasOpen = prevIsOpenRef.current;
    const pathnameChanged = prevPathnameRef.current !== pathname;
    prevIsOpenRef.current = isOpen;
    prevPathnameRef.current = pathname;

    if (pathnameChanged || isReducedMotion || disabled) {
      clearGhost();
      if (!isOpen) {
        liveNodeRef.current = null;
      }
      return;
    }

    if (isOpen) {
      clearGhost();
      return;
    }

    if (wasOpen && !isOpen) {
      const node = liveNodeRef.current;
      liveNodeRef.current = null;
      if (node) {
        spawnGhost(node);
      }
    }
  }, [isOpen, pathname, isReducedMotion, disabled, clearGhost, spawnGhost]);

  useIsomorphicLayoutEffect(() => {
    if (privacyMode) {
      clearGhost();
    }
  }, [privacyMode, clearGhost]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSessionEnded = () => {
      liveNodeRef.current = null;
      clearGhost();
    };
    window.addEventListener('lawoffice:session-ended', onSessionEnded);

    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const onMotionChange = (event: MediaQueryListEvent | MediaQueryList) => {
      if (event.matches) {
        clearGhost();
      }
    };
    if (mq) {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onMotionChange);
      } else {
        mq.addListener(onMotionChange);
      }
    }

    return () => {
      window.removeEventListener('lawoffice:session-ended', onSessionEnded);
      if (mq) {
        if (typeof mq.removeEventListener === 'function') {
          mq.removeEventListener('change', onMotionChange);
        } else {
          mq.removeListener(onMotionChange);
        }
      }
    };
  }, [clearGhost]);

  useIsomorphicLayoutEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      liveNodeRef.current = null;
      clearGhost();
    };
  }, [clearGhost]);

  return { captureContentNode, clearGhost };
}
