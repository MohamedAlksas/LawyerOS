import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { jsx } from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next/navigation', () => ({
  usePathname: () => '/login',
}));

import {
  DIWAN_LAUNCH_DURATION_MS,
  DIWAN_LAUNCH_FALLBACK_TIMEOUT_MS,
  DIWAN_LAUNCH_STORAGE_KEY,
  __resetLaunchLifecycleForTest,
  getLaunchElapsedMs,
  isLaunchCompleted,
  markLaunchCompleted,
  resolveInitialLaunchDecision,
  subscribeLaunchLifecycle,
  subscribeLaunchReducedMotion,
} from '@/lib/diwan-launch-lifecycle';
import { DiwanAuthStage } from '@/components/diwan-launch-stage';
import { DiwanCompactLockup, DiwanMark, DiwanSmallEmblem } from '@/components/diwan-artwork';

const SENSITIVE_KEY_PATTERN =
  /session|token|secret|password|passwd|mfa|totp|backup|client|matter|document|invoice|finance/i;

function installMockBrowser(options?: {
  navType?: 'navigate' | 'reload' | 'back_forward';
  reducedMotion?: boolean;
  dataReducedMotion?: boolean;
  initialSessionStorage?: Record<string, string>;
  throwOnStorage?: boolean;
  now?: () => number;
}) {
  const sessionStore = new Map<string, string>(
    Object.entries(options?.initialSessionStorage ?? {})
  );
  const localStore = new Map<string, string>();
  const mqListeners = new Set<(e: MediaQueryListEvent) => void>();
  let reducedMotionMatches = options?.reducedMotion ?? false;
  let dataReducedAttr: string | null = options?.dataReducedMotion ? 'true' : null;
  let mutationCb: (() => void) | null = null;

  const sessionStorageMock = {
    getItem: vi.fn((key: string) => {
      if (options?.throwOnStorage) throw new Error('SecurityError');
      return sessionStore.get(key) ?? null;
    }),
    setItem: vi.fn((key: string, value: string) => {
      if (options?.throwOnStorage) throw new Error('SecurityError');
      sessionStore.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      sessionStore.delete(key);
    }),
    clear: vi.fn(() => {
      sessionStore.clear();
    }),
  };

  const localStorageMock = {
    getItem: vi.fn((key: string) => localStore.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      localStore.set(key, value);
    }),
  };

  const matchMediaMock = vi.fn((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotionMatches : false,
    media: query,
    addEventListener: (_event: string, cb: (e: MediaQueryListEvent) => void) => {
      mqListeners.add(cb);
    },
    removeEventListener: (_event: string, cb: (e: MediaQueryListEvent) => void) => {
      mqListeners.delete(cb);
    },
  }));

  const performanceMock = {
    now: options?.now ?? (() => 1000),
    getEntriesByType: vi.fn((type: string) =>
      type === 'navigation' ? [{ type: options?.navType ?? 'navigate' }] : []
    ),
  };

  const documentElementMock = {
    getAttribute: vi.fn((attr: string) =>
      attr === 'data-diwan-reduced-motion' ? dataReducedAttr : null
    ),
    setAttribute: vi.fn((attr: string, value: string) => {
      if (attr === 'data-diwan-reduced-motion') dataReducedAttr = value;
    }),
    removeAttribute: vi.fn((attr: string) => {
      if (attr === 'data-diwan-reduced-motion') dataReducedAttr = null;
    }),
  };

  class MockMutationObserver {
    constructor(cb: () => void) {
      mutationCb = cb;
    }
    observe() {}
    disconnect() {
      mutationCb = null;
    }
  }

  vi.stubGlobal('window', {
    sessionStorage: sessionStorageMock,
    localStorage: localStorageMock,
    matchMedia: matchMediaMock,
  });
  vi.stubGlobal('document', {
    documentElement: documentElementMock,
  });
  vi.stubGlobal('performance', performanceMock);
  vi.stubGlobal('MutationObserver', MockMutationObserver);

  return {
    sessionStore,
    localStore,
    sessionStorageMock,
    localStorageMock,
    triggerReducedMotionMedia: (matches: boolean) => {
      reducedMotionMatches = matches;
      for (const cb of mqListeners) {
        cb({ matches } as MediaQueryListEvent);
      }
    },
    triggerDataReducedMotion: (active: boolean) => {
      dataReducedAttr = active ? 'true' : null;
      mutationCb?.();
    },
  };
}

describe('diwan-launch-lifecycle', () => {
  beforeEach(() => {
    __resetLaunchLifecycleForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetLaunchLifecycleForTest();
  });

  it('uses a strictly non-sensitive storage key and expected duration constants', () => {
    expect(DIWAN_LAUNCH_DURATION_MS).toBe(3600);
    expect(DIWAN_LAUNCH_FALLBACK_TIMEOUT_MS).toBe(4300);
    expect(DIWAN_LAUNCH_STORAGE_KEY).toBe('diwan_launch_seen');
    expect(SENSITIVE_KEY_PATTERN.test(DIWAN_LAUNCH_STORAGE_KEY)).toBe(false);
  });

  it('returns skip safely during SSR when window is undefined', () => {
    vi.stubGlobal('window', undefined);
    expect(resolveInitialLaunchDecision('/login')).toBe('skip');
    expect(isLaunchCompleted()).toBe(false);
    expect(getLaunchElapsedMs()).toBe(0);
  });

  it('plays once on fresh navigate launch, writes only sessionStorage constant "1", and stays idempotent under Strict Mode double-call', () => {
    let clock = 500;
    const env = installMockBrowser({ navType: 'navigate', now: () => clock });

    expect(resolveInitialLaunchDecision('/login')).toBe('play');
    expect(env.sessionStore.get(DIWAN_LAUNCH_STORAGE_KEY)).toBe('1');
    expect(env.localStore.size).toBe(0);
    expect(isLaunchCompleted()).toBe(false);

    // Advance wall clock and simulate React 19 Strict Mode second render/mount
    clock = 1150;
    expect(resolveInitialLaunchDecision('/login')).toBe('play');
    expect(getLaunchElapsedMs()).toBe(650);

    // Completing updates listeners, clamps elapsed to duration, and prevents replay
    const listener = vi.fn();
    const unsub = subscribeLaunchLifecycle(listener);
    markLaunchCompleted();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(isLaunchCompleted()).toBe(true);
    expect(getLaunchElapsedMs()).toBe(DIWAN_LAUNCH_DURATION_MS);
    expect(resolveInitialLaunchDecision('/login')).toBe('skip');
    unsub();
  });

  it('skips on reload and back_forward navigations and marks seen', () => {
    const reloadEnv = installMockBrowser({ navType: 'reload' });
    expect(resolveInitialLaunchDecision('/login')).toBe('skip');
    expect(reloadEnv.sessionStore.get(DIWAN_LAUNCH_STORAGE_KEY)).toBe('1');
    expect(isLaunchCompleted()).toBe(true);

    __resetLaunchLifecycleForTest();
    const bfEnv = installMockBrowser({ navType: 'back_forward' });
    expect(resolveInitialLaunchDecision('/')).toBe('skip');
    expect(bfEnv.sessionStore.get(DIWAN_LAUNCH_STORAGE_KEY)).toBe('1');
    expect(isLaunchCompleted()).toBe(true);
  });

  it('skips when sessionStorage already has diwan_launch_seen === "1"', () => {
    installMockBrowser({
      navType: 'navigate',
      initialSessionStorage: { [DIWAN_LAUNCH_STORAGE_KEY]: '1' },
    });
    expect(resolveInitialLaunchDecision('/login')).toBe('skip');
    expect(isLaunchCompleted()).toBe(true);
  });

  it('skips on prefers-reduced-motion or data-diwan-reduced-motion="true"', () => {
    const mediaEnv = installMockBrowser({ reducedMotion: true });
    expect(resolveInitialLaunchDecision('/login')).toBe('skip');
    expect(mediaEnv.sessionStore.get(DIWAN_LAUNCH_STORAGE_KEY)).toBe('1');
    expect(isLaunchCompleted()).toBe(true);

    __resetLaunchLifecycleForTest();
    const attrEnv = installMockBrowser({ dataReducedMotion: true });
    expect(resolveInitialLaunchDecision('/login')).toBe('skip');
    expect(attrEnv.sessionStore.get(DIWAN_LAUNCH_STORAGE_KEY)).toBe('1');
    expect(isLaunchCompleted()).toBe(true);
  });

  it('always skips on /offline routes without throwing', () => {
    installMockBrowser({ navType: 'navigate' });
    expect(resolveInitialLaunchDecision('/offline')).toBe('skip');
    expect(resolveInitialLaunchDecision('/offline/status')).toBe('skip');
  });

  it('degrades gracefully when sessionStorage throws SecurityError', () => {
    installMockBrowser({ navType: 'navigate', throwOnStorage: true });
    expect(() => resolveInitialLaunchDecision('/login')).not.toThrow();
    expect(resolveInitialLaunchDecision('/login')).toBe('play');
    expect(() => markLaunchCompleted()).not.toThrow();
    expect(isLaunchCompleted()).toBe(true);
  });

  it('notifies live reduced-motion subscribers on matchMedia or html attribute change', () => {
    const env = installMockBrowser({ reducedMotion: false, dataReducedMotion: false });
    const onReduced = vi.fn();
    const unsub = subscribeLaunchReducedMotion(onReduced);

    env.triggerReducedMotionMedia(true);
    expect(onReduced).toHaveBeenCalledTimes(1);

    env.triggerDataReducedMotion(true);
    expect(onReduced).toHaveBeenCalledTimes(2);

    unsub();
  });
});

describe('Diwan brand & launch stage SSR markup hygiene', () => {
  it('renders DiwanAuthStage with single logo, official motto, and zero prototype controls or demo auth strings', () => {
    const html = renderToStaticMarkup(
      jsx(DiwanAuthStage, {
        playIntro: true,
        children: ({ isIntroActive }: { isIntroActive: boolean }) =>
          React.createElement(
            'form',
            null,
            React.createElement(
              'fieldset',
              { disabled: isIntroActive },
              React.createElement('h1', null, 'تسجيل الدخول')
            )
          ),
      })
    );

    const logoMatches = html.match(/data-testid="diwan-brand-logo"/g) ?? [];
    expect(logoMatches).toHaveLength(1);
    expect(html).toContain('نظام إدارة مكاتب المحاماة');
    expect(html).toContain('data-testid="diwan-auth-card"');

    // Zero prototype controls or demo auth fixtures
    for (const forbidden of [
      'تخطّي المقدمة',
      'إعادة العرض',
      'إيقاف مؤقت',
      'demo@diwan.test',
      'Demo-only!',
      'الدخول بمفتاح مرور',
      'dskip',
      'dplay',
      'dseek',
      'dspeed',
      'dreplay',
      '<script',
      '<foreignObject',
    ]) {
      expect(html, `Unexpected prototype/demo token "${forbidden}"`).not.toContain(forbidden);
    }
  });

  it('renders clean static SVG geometry for DiwanCompactLockup, DiwanMark, and DiwanSmallEmblem', () => {
    const reversed = renderToStaticMarkup(React.createElement(DiwanCompactLockup, { variant: 'reversed' }));
    const light = renderToStaticMarkup(React.createElement(DiwanCompactLockup, { variant: 'light' }));
    const mark = renderToStaticMarkup(React.createElement(DiwanMark));
    const small = renderToStaticMarkup(React.createElement(DiwanSmallEmblem));

    expect(reversed).toContain('viewBox="0 0 800 258"');
    expect(reversed).toContain('#fcf7ea');
    expect(reversed).toContain('#efce89');

    expect(light).toContain('viewBox="0 0 800 258"');
    expect(light).toContain('#102f2b');
    expect(light).toContain('#996d29');

    expect(mark).toContain('viewBox="0 0 320 320"');
    expect(small).toContain('viewBox="0 0 256 256"');

    for (const svg of [reversed, light, mark, small]) {
      expect(svg).not.toMatch(/<script|<foreignObject|\son[a-z]+\s*=/i);
    }
  });
});

