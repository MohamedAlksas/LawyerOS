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
  sanitizeExitGhostTree,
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

  it('sanitizeExitGhostTree strips interactive/ARIA/test attributes, syncs control values, and disables controls', () => {
    type FakeEl = {
      tagName: string;
      attrs: Map<string, string>;
      style: { pointerEvents: string };
      disabled?: boolean;
      inert?: boolean;
      value?: string;
      checked?: boolean;
      removeAttribute: (name: string) => void;
      setAttribute: (name: string, value: string) => void;
      querySelectorAll: (selector: string) => FakeEl[];
    };

    const makeFakeEl = (
      tagName: string,
      attrs: Record<string, string>,
      extras?: { value?: string; checked?: boolean; children?: FakeEl[] },
    ): FakeEl => {
      const attrMap = new Map(Object.entries(attrs));
      const children = extras?.children ?? [];
      return {
        tagName,
        attrs: attrMap,
        style: { pointerEvents: '' },
        value: extras?.value,
        checked: extras?.checked,
        removeAttribute: (name) => {
          attrMap.delete(name);
        },
        setAttribute: (name, value) => {
          attrMap.set(name, value);
        },
        querySelectorAll: (selector) => {
          if (selector === '*') return children;
          if (selector === 'input, textarea, select') {
            return children.filter((c) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(c.tagName));
          }
          return [];
        },
      };
    };

    const srcInput = makeFakeEl('INPUT', { id: 'f-title', name: 'title' }, { value: 'جلسة محدثة', checked: false });
    const srcCheckbox = makeFakeEl('INPUT', { id: 'f-check', 'data-testid': 'chk' }, { value: 'on', checked: true });
    const srcTextarea = makeFakeEl('TEXTAREA', { id: 'f-note' }, { value: 'ملاحظة مهمة' });
    const srcSelect = makeFakeEl('SELECT', { id: 'f-proc', name: 'proc' }, { value: 'proc-2' });
    const srcButton = makeFakeEl('BUTTON', { id: 'f-btn', 'data-testid': 'btn', tabindex: '0' });
    const srcRoot = makeFakeEl(
      'DIV',
      {
        id: 'dialog-root',
        'data-testid': 'tablet-drawer',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'title-id',
        'aria-describedby': 'desc-id',
        tabindex: '-1',
      },
      { children: [srcInput, srcCheckbox, srcTextarea, srcSelect, srcButton] },
    );

    const dstInput = makeFakeEl('INPUT', { id: 'f-title', name: 'title', tabindex: '0' }, { value: '', checked: false });
    const dstCheckbox = makeFakeEl('INPUT', { id: 'f-check', 'data-testid': 'chk' }, { value: '', checked: false });
    const dstTextarea = makeFakeEl('TEXTAREA', { id: 'f-note' }, { value: '' });
    const dstSelect = makeFakeEl('SELECT', { id: 'f-proc', name: 'proc' }, { value: '' });
    const dstButton = makeFakeEl('BUTTON', { id: 'f-btn', 'data-testid': 'btn', tabindex: '0' });
    const dstRoot = makeFakeEl(
      'DIV',
      {
        id: 'dialog-root',
        'data-testid': 'tablet-drawer',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'title-id',
        'aria-describedby': 'desc-id',
        tabindex: '-1',
      },
      { children: [dstInput, dstCheckbox, dstTextarea, dstSelect, dstButton] },
    );

    sanitizeExitGhostTree(srcRoot as unknown as HTMLElement, dstRoot as unknown as HTMLElement);

    for (const attr of ['id', 'data-testid', 'role', 'aria-modal', 'aria-labelledby', 'aria-describedby', 'name', 'tabindex']) {
      expect(dstRoot.attrs.has(attr)).toBe(false);
    }
    expect(dstRoot.attrs.get('aria-hidden')).toBe('true');
    expect(dstRoot.attrs.get('data-diwan-exit-ghost')).toBe('true');
    expect(dstRoot.attrs.get('inert')).toBe('');
    expect(dstRoot.inert).toBe(true);
    expect(dstRoot.style.pointerEvents).toBe('none');

    expect(dstInput.value).toBe('جلسة محدثة');
    expect(dstCheckbox.checked).toBe(true);
    expect(dstTextarea.value).toBe('ملاحظة مهمة');
    expect(dstSelect.value).toBe('proc-2');

    for (const control of [dstInput, dstCheckbox, dstTextarea, dstSelect, dstButton]) {
      expect(control.disabled).toBe(true);
      expect(control.attrs.has('disabled')).toBe(true);
      expect(control.attrs.has('id')).toBe(false);
      expect(control.attrs.has('data-testid')).toBe(false);
      expect(control.attrs.has('tabindex')).toBe(false);
      expect(control.attrs.has('name')).toBe(false);
      expect(control.style.pointerEvents).toBe('none');
    }
  });

  it('R1-01-L: sanitizeExitGhostTree handles selected file inputs, password/hidden/OTP fields, sensitive nodes, scripts, and embedded media without throwing', () => {
    type FakeNode = {
      tagName: string;
      attrs: Map<string, string>;
      style: { pointerEvents: string };
      disabled?: boolean;
      inert?: boolean;
      checked?: boolean;
      textContent: string;
      removed: boolean;
      removeAttribute: (name: string) => void;
      setAttribute: (name: string, value: string) => void;
      getAttribute: (name: string) => string | null;
      remove: () => void;
      replaceChildren: () => void;
      querySelectorAll: (selector: string) => FakeNode[];
    };

    const makeFakeNode = (
      tagName: string,
      attrs: Record<string, string>,
      opts?: {
        initialValue?: string;
        checked?: boolean;
        textContent?: string;
        throwOnNonEmptyValue?: boolean;
        children?: FakeNode[];
      },
    ): FakeNode => {
      const attrMap = new Map(Object.entries(attrs));
      let currentValue = opts?.initialValue ?? '';
      let currentText = opts?.textContent ?? '';
      const children = opts?.children ?? [];
      const node: FakeNode = {
        tagName,
        attrs: attrMap,
        style: { pointerEvents: '' },
        checked: opts?.checked,
        removed: false,
        get textContent() {
          return currentText;
        },
        set textContent(next: string) {
          currentText = next;
        },
        removeAttribute: (name) => {
          attrMap.delete(name);
        },
        setAttribute: (name, value) => {
          attrMap.set(name, value);
        },
        getAttribute: (name) => attrMap.get(name) ?? null,
        remove: () => {
          node.removed = true;
        },
        replaceChildren: () => {
          children.length = 0;
        },
        querySelectorAll: (selector) => {
          if (selector === '*') return children;
          if (selector === 'input, textarea, select') {
            return children.filter((c) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(c.tagName));
          }
          if (selector === 'script') {
            return children.filter((c) => c.tagName === 'SCRIPT');
          }
          if (selector === 'iframe, object, embed, video, audio, source, track') {
            return children.filter((c) =>
              ['IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'SOURCE', 'TRACK'].includes(c.tagName),
            );
          }
          if (selector === 'img') {
            return children.filter((c) => c.tagName === 'IMG');
          }
          if (selector === '[data-sensitive="true"], [data-private="true"]') {
            return children.filter(
              (c) => c.attrs.get('data-sensitive') === 'true' || c.attrs.get('data-private') === 'true',
            );
          }
          return [];
        },
      };

      Object.defineProperty(node, 'value', {
        configurable: true,
        get: () => currentValue,
        set: (next: string) => {
          if (opts?.throwOnNonEmptyValue && next !== '') {
            throw new DOMException(
              'Failed to set the value property on HTMLInputElement: This input element accepts a filename, which may only be programmatically set to the empty string.',
              'InvalidStateError',
            );
          }
          currentValue = next;
        },
      });

      return node;
    };

    const srcFile = makeFakeNode('INPUT', { type: 'file', id: 'f-file' }, { initialValue: 'C:\\fakepath\\secret.pdf', throwOnNonEmptyValue: true });
    const srcPassword = makeFakeNode('INPUT', { type: 'password', autocomplete: 'current-password', id: 'f-pass' }, { initialValue: 'SuperSecret!123' });
    const srcHidden = makeFakeNode('INPUT', { type: 'hidden', name: 'csrf' }, { initialValue: 'tok-abc' });
    const srcOtp = makeFakeNode('INPUT', { type: 'text', autocomplete: 'one-time-code' }, { initialValue: '482910' });
    const srcSensitiveTextarea = makeFakeNode('TEXTAREA', { 'data-sensitive': 'true' }, { initialValue: 'recovery-code-xyz' });
    const srcSensitiveBox = makeFakeNode('DIV', { 'data-sensitive': 'true', id: 'recovery-grid' }, { textContent: 'CODE-1111 CODE-2222' });
    const srcScript = makeFakeNode('SCRIPT', {}, { textContent: 'window.__x = 1;' });
    const srcIframe = makeFakeNode('IFRAME', { src: '/api/documents/doc-1/content?disposition=inline', srcdoc: '<p>x</p>' });
    const srcDocImg = makeFakeNode('IMG', { src: '/api/documents/doc-1/content?disposition=inline', srcset: '/api/documents/doc-1/content 2x', 'data-testid': 'document-preview-image' });
    const srcBlobImg = makeFakeNode('IMG', { src: 'blob:http://127.0.0.1:3209/abc-123' });
    const srcSafeInput = makeFakeNode('INPUT', { type: 'text', id: 'safe-title', href: '/x', action: '/y', form: 'f1', autofocus: '', 'aria-live': 'assertive', 'aria-controls': 'c1', 'aria-owns': 'o1', contenteditable: 'true' }, { initialValue: 'عنوان آمن' });
    const srcLink = makeFakeNode('A', { href: '/matters/123', download: 'secret.pdf', target: '_blank', for: 'x' }, { textContent: 'رابط' });

    const dstFile = makeFakeNode('INPUT', { type: 'file', id: 'f-file', value: 'C:\\fakepath\\secret.pdf' }, { initialValue: '', throwOnNonEmptyValue: true });
    const dstPassword = makeFakeNode('INPUT', { type: 'password', autocomplete: 'current-password', id: 'f-pass', value: 'SuperSecret!123' }, { initialValue: 'SuperSecret!123' });
    const dstHidden = makeFakeNode('INPUT', { type: 'hidden', name: 'csrf', value: 'tok-abc' }, { initialValue: 'tok-abc' });
    const dstOtp = makeFakeNode('INPUT', { type: 'text', autocomplete: 'one-time-code', value: '482910' }, { initialValue: '482910' });
    const dstSensitiveTextarea = makeFakeNode('TEXTAREA', { 'data-sensitive': 'true' }, { initialValue: 'recovery-code-xyz' });
    const dstSensitiveBox = makeFakeNode('DIV', { 'data-sensitive': 'true', id: 'recovery-grid' }, { textContent: 'CODE-1111 CODE-2222' });
    const dstScript = makeFakeNode('SCRIPT', {}, { textContent: 'window.__x = 1;' });
    const dstIframe = makeFakeNode('IFRAME', { src: '/api/documents/doc-1/content?disposition=inline', srcdoc: '<p>x</p>' });
    const dstDocImg = makeFakeNode('IMG', { src: '/api/documents/doc-1/content?disposition=inline', srcset: '/api/documents/doc-1/content 2x', 'data-testid': 'document-preview-image' });
    const dstBlobImg = makeFakeNode('IMG', { src: 'blob:http://127.0.0.1:3209/abc-123' });
    const dstSafeInput = makeFakeNode('INPUT', { type: 'text', id: 'safe-title', href: '/x', action: '/y', form: 'f1', autofocus: '', 'aria-live': 'assertive', 'aria-controls': 'c1', 'aria-owns': 'o1', contenteditable: 'true' }, { initialValue: '' });
    const dstLink = makeFakeNode('A', { href: '/matters/123', download: 'secret.pdf', target: '_blank', for: 'x' }, { textContent: 'رابط' });

    const srcRoot = makeFakeNode('DIV', { role: 'dialog', id: 'dlg' }, {
      children: [srcFile, srcPassword, srcHidden, srcOtp, srcSensitiveTextarea, srcSensitiveBox, srcScript, srcIframe, srcDocImg, srcBlobImg, srcSafeInput, srcLink],
    });
    const dstRoot = makeFakeNode('DIV', { role: 'dialog', id: 'dlg' }, {
      children: [dstFile, dstPassword, dstHidden, dstOtp, dstSensitiveTextarea, dstSensitiveBox, dstScript, dstIframe, dstDocImg, dstBlobImg, dstSafeInput, dstLink],
    });

    expect(() =>
      sanitizeExitGhostTree(srcRoot as unknown as HTMLElement, dstRoot as unknown as HTMLElement),
    ).not.toThrow();

    expect((dstFile as unknown as { value: string }).value).toBe('');
    expect(dstFile.attrs.has('value')).toBe(false);
    expect(dstFile.disabled).toBe(true);

    expect((dstPassword as unknown as { value: string }).value).toBe('');
    expect(dstPassword.attrs.has('value')).toBe(false);
    expect((dstHidden as unknown as { value: string }).value).toBe('');
    expect(dstHidden.attrs.has('value')).toBe(false);
    expect((dstOtp as unknown as { value: string }).value).toBe('');
    expect((dstSensitiveTextarea as unknown as { value: string }).value).toBe('');
    expect(dstSensitiveBox.textContent).toBe('');

    expect(dstScript.removed).toBe(true);
    expect(dstIframe.attrs.has('src')).toBe(false);
    expect(dstIframe.attrs.has('srcdoc')).toBe(false);
    expect(dstDocImg.attrs.has('src')).toBe(false);
    expect(dstDocImg.attrs.has('srcset')).toBe(false);
    expect(dstBlobImg.attrs.has('src')).toBe(false);

    expect((dstSafeInput as unknown as { value: string }).value).toBe('عنوان آمن');
    for (const attr of ['href', 'action', 'form', 'autofocus', 'aria-live', 'aria-controls', 'aria-owns', 'contenteditable']) {
      expect(dstSafeInput.attrs.has(attr)).toBe(false);
    }
    for (const attr of ['href', 'download', 'target', 'for']) {
      expect(dstLink.attrs.has(attr)).toBe(false);
    }
  });
});
