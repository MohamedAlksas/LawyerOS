export const DIWAN_LAUNCH_DURATION_MS = 3600;
export const DIWAN_LAUNCH_FALLBACK_TIMEOUT_MS = 4300;
export const DIWAN_LAUNCH_STORAGE_KEY = 'diwan_launch_seen';

export type DiwanLaunchDecision = 'play' | 'skip';

let cachedDecision: DiwanLaunchDecision | null = null;
let startedAtMs: number | null = null;
let completed = false;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Isolate listener errors so lifecycle settlement cannot be blocked
    }
  }
}

function readSeenFlag(): boolean {
  try {
    return typeof window !== 'undefined' && window.sessionStorage.getItem(DIWAN_LAUNCH_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSeenFlag(): void {
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(DIWAN_LAUNCH_STORAGE_KEY, '1');
    }
  } catch {
    // Gracefully degrade when storage is unavailable or blocked
  }
}

function isReducedMotionPreferred(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return true;
    }
  } catch {
    // Ignore matchMedia errors
  }
  try {
    if (typeof document !== 'undefined' && document.documentElement?.getAttribute('data-diwan-reduced-motion') === 'true') {
      return true;
    }
  } catch {
    // Ignore DOM attribute errors
  }
  return false;
}

function getNavigationEntryType(): string | null {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return null;
  }
  try {
    const entries = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    return entries?.[0]?.type ?? null;
  } catch {
    return null;
  }
}

/**
 * Idempotent per-document launch lifecycle resolver.
 * Decides once per document whether the 3.6s Diwan launch intro should play.
 */
export function resolveInitialLaunchDecision(pathname?: string): DiwanLaunchDecision {
  if (typeof window === 'undefined') {
    return 'skip';
  }

  if (pathname && (pathname === '/offline' || pathname.startsWith('/offline/'))) {
    return 'skip';
  }

  if (completed) {
    return 'skip';
  }

  if (cachedDecision !== null) {
    return cachedDecision;
  }

  if (isReducedMotionPreferred()) {
    writeSeenFlag();
    completed = true;
    cachedDecision = 'skip';
    return 'skip';
  }

  const navType = getNavigationEntryType();
  if (navType === 'reload' || navType === 'back_forward') {
    writeSeenFlag();
    completed = true;
    cachedDecision = 'skip';
    return 'skip';
  }

  if (readSeenFlag()) {
    completed = true;
    cachedDecision = 'skip';
    return 'skip';
  }

  cachedDecision = 'play';
  startedAtMs = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  writeSeenFlag();
  return 'play';
}

export function getLaunchElapsedMs(): number {
  if (completed) {
    return DIWAN_LAUNCH_DURATION_MS;
  }
  if (startedAtMs === null) {
    return 0;
  }
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  return Math.max(0, now - startedAtMs);
}

export function markLaunchCompleted(): void {
  const changed = !completed || cachedDecision !== 'skip';
  writeSeenFlag();
  completed = true;
  cachedDecision = 'skip';
  if (changed) {
    notifyListeners();
  }
}

export function isLaunchCompleted(): boolean {
  return completed;
}

export function subscribeLaunchLifecycle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeLaunchReducedMotion(cb: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const cleanups: Array<() => void> = [];

  try {
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      const onMediaChange = (event: MediaQueryListEvent | MediaQueryList) => {
        if (event.matches) cb();
      };
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onMediaChange);
        cleanups.push(() => mq.removeEventListener('change', onMediaChange));
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(onMediaChange);
        cleanups.push(() => mq.removeListener(onMediaChange));
      }
    }
  } catch {
    // Ignore matchMedia subscription errors
  }

  try {
    if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
      const observer = new MutationObserver(() => {
        if (document.documentElement.getAttribute('data-diwan-reduced-motion') === 'true') {
          cb();
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-diwan-reduced-motion'],
      });
      cleanups.push(() => observer.disconnect());
    }
  } catch {
    // Ignore MutationObserver errors
  }

  return () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}

/**
 * Unit-test helper to reset per-document singleton state cleanly between test cases.
 */
export function __resetLaunchLifecycleForTest(): void {
  cachedDecision = null;
  startedAtMs = null;
  completed = false;
  listeners.clear();
}