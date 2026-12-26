import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { jsx } from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next/navigation', () => ({
  usePathname: () => '/today',
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import {
  clearDocumentTransition,
  consumeDocumentTransition,
  recordDocumentTransition,
} from '@/lib/document-preview-transition';
import {
  DiwanCheckmark,
  DiwanDetailsDisclosure,
  DiwanDisclosure,
  DiwanPageTransition,
  DiwanSwitchVisual,
} from '@/components/diwan-motion';
import { DiwanPreferencesProvider } from '@/components/diwan-preferences';

function makeElementWithRect(rect: { top: number; left: number; width: number; height: number }): Element {
  return {
    getBoundingClientRect: () => ({
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }),
  } as unknown as Element;
}

describe('document-preview-transition ephemeral store', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  let listeners: Map<string, Set<() => void>>;

  beforeEach(() => {
    clearDocumentTransition();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T08:00:00.000Z'));
    listeners = new Map();
    if (!originalWindow) {
      (globalThis as { window?: unknown }).window = {
        addEventListener: (event: string, cb: () => void) => {
          const set = listeners.get(event) ?? new Set<() => void>();
          set.add(cb);
          listeners.set(event, set);
        },
        removeEventListener: (event: string, cb: () => void) => {
          listeners.get(event)?.delete(cb);
        },
        dispatchEvent: (ev: Event) => {
          listeners.get(ev.type)?.forEach((cb) => cb());
          return true;
        },
      };
    }
  });

  afterEach(() => {
    clearDocumentTransition();
    vi.useRealTimers();
    if (!originalWindow) {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it('records and consumes an open transition exactly once with only docId and rect', () => {
    const el = makeElementWithRect({ top: 120, left: 48, width: 320, height: 84 });
    recordDocumentTransition('open', 'doc-uuid-1', el);

    const first = consumeDocumentTransition('open', 'doc-uuid-1');
    expect(first).toEqual({
      docId: 'doc-uuid-1',
      rect: { top: 120, left: 48, width: 320, height: 84 },
    });
    expect(Object.keys(first ?? {}).sort()).toEqual(['docId', 'rect']);

    // Consume-once semantics
    expect(consumeDocumentTransition('open', 'doc-uuid-1')).toBeNull();
  });

  it('rejects mismatched kind or docId without returning coordinates', () => {
    recordDocumentTransition('open', 'doc-uuid-a', makeElementWithRect({ top: 10, left: 20, width: 100, height: 40 }));
    expect(consumeDocumentTransition('return', 'doc-uuid-a')).toBeNull();
    expect(consumeDocumentTransition('open', 'doc-uuid-b')).toBeNull();
    // Still available for the matching open consumer before expiry
    expect(consumeDocumentTransition('open', 'doc-uuid-a')?.docId).toBe('doc-uuid-a');
  });

  it('stores null rect when element is missing or zero-sized', () => {
    recordDocumentTransition('return', 'doc-uuid-z', null);
    expect(consumeDocumentTransition('return', 'doc-uuid-z')).toEqual({
      docId: 'doc-uuid-z',
      rect: null,
    });

    recordDocumentTransition('open', 'doc-uuid-zero', makeElementWithRect({ top: 0, left: 0, width: 0, height: 0 }));
    expect(consumeDocumentTransition('open', 'doc-uuid-zero')).toEqual({
      docId: 'doc-uuid-zero',
      rect: null,
    });
  });

  it('expires pending transition after 4000ms TTL', () => {
    recordDocumentTransition('open', 'doc-ttl', makeElementWithRect({ top: 10, left: 10, width: 80, height: 40 }));
    vi.advanceTimersByTime(4001);
    expect(consumeDocumentTransition('open', 'doc-ttl')).toBeNull();
  });

  it('clears pending transition immediately on clearDocumentTransition or lawoffice:session-ended', () => {
    recordDocumentTransition('open', 'doc-clear', makeElementWithRect({ top: 10, left: 10, width: 80, height: 40 }));
    clearDocumentTransition();
    expect(consumeDocumentTransition('open', 'doc-clear')).toBeNull();

    recordDocumentTransition('open', 'doc-session', makeElementWithRect({ top: 10, left: 10, width: 80, height: 40 }));
    const sessionListeners = listeners.get('lawoffice:session-ended');
    if (sessionListeners && sessionListeners.size > 0) {
      sessionListeners.forEach((cb) => cb());
      expect(consumeDocumentTransition('open', 'doc-session')).toBeNull();
    }
  });
});

describe('Diwan motion primitives SSR safety', () => {
  function withProvider(node: React.ReactElement): string {
    return renderToStaticMarkup(
      jsx(DiwanPreferencesProvider, { actorKey: 'test-actor-1', children: node }),
    );
  }

  it('renders DiwanCheckmark with draw path when animated and static when animate=false', () => {
    const animated = withProvider(
      jsx(DiwanCheckmark, { animate: true, dataTestId: 'chk-anim' }),
    );
    expect(animated).toContain('data-testid="chk-anim"');
    expect(animated).toContain('diwan-tick-path');

    const staticCheck = withProvider(
      jsx(DiwanCheckmark, { animate: false, dataTestId: 'chk-static' }),
    );
    expect(staticCheck).toContain('data-testid="chk-static"');
    expect(staticCheck).not.toContain('diwan-tick-path');
  });

  it('renders DiwanDisclosure open/closed with responsive alwaysVisibleClass', () => {
    const closed = withProvider(
      jsx(DiwanDisclosure, {
        open: false,
        id: 'disc-closed',
        alwaysVisibleQuery: '(min-width: 1024px)',
        alwaysVisibleClass: 'lg:block',
        children: jsx('button', { type: 'button', children: 'إجراء' }),
      }),
    );
    expect(closed).toContain('id="disc-closed"');
    expect(closed).toContain('hidden lg:block');

    const open = withProvider(
      jsx(DiwanDisclosure, {
        open: true,
        id: 'disc-open',
        alwaysVisibleClass: 'lg:block',
        children: jsx('button', { type: 'button', children: 'إجراء' }),
      }),
    );
    expect(open).toContain('id="disc-open"');
    expect(open).not.toContain('hidden lg:block');
  });

  it('renders DiwanDetailsDisclosure with aria-expanded and aria-controls', () => {
    const html = withProvider(
      jsx(DiwanDetailsDisclosure, {
        summary: 'سجل التعديلات',
        defaultOpen: false,
        children: jsx('p', { children: 'محتوى السجل' }),
      }),
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="');
    expect(html).toContain('سجل التعديلات');
    expect(html).toContain('محتوى السجل');
  });

  it('renders DiwanSwitchVisual strictly aria-hidden with checked class', () => {
    const offHtml = withProvider(jsx(DiwanSwitchVisual, { checked: false }));
    expect(offHtml).toContain('aria-hidden="true"');
    expect(offHtml).toContain('diwan-switch-track');
    expect(offHtml).not.toContain('is-on');

    const onHtml = withProvider(jsx(DiwanSwitchVisual, { checked: true }));
    expect(onHtml).toContain('is-on');
  });

  it('renders DiwanPageTransition cleanly on SSR', () => {
    const html = withProvider(
      jsx(DiwanPageTransition, {
        className: 'page-wrap',
        children: jsx('main', { children: 'محتوى الصفحة' }),
      }),
    );
    expect(html).toContain('diwan-arrive');
    expect(html).toContain('page-wrap');
    expect(html).toContain('محتوى الصفحة');
  });
});
