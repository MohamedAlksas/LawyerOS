'use client';

/**
 * Ephemeral in-memory transition coordinate store for document card ↔ preview continuity.
 * Strictly stores ONLY opaque UUID + bounding box + timestamp.
 * Never persists to localStorage/sessionStorage/IndexedDB and clears on session end.
 */

export interface TransitionRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface PendingDocTransition {
  kind: 'open' | 'return';
  docId: string;
  rect: TransitionRect | null;
  timestampMs: number;
}

const TRANSITION_TTL_MS = 4000;
let pendingTransition: PendingDocTransition | null = null;
let listenerBound = false;

function ensureSessionListener() {
  if (listenerBound || typeof window === 'undefined') return;
  listenerBound = true;
  window.addEventListener('lawoffice:session-ended', () => {
    pendingTransition = null;
  });
}

export function recordDocumentTransition(
  kind: 'open' | 'return',
  docId: string,
  element: Element | null
): void {
  ensureSessionListener();
  if (!docId) return;
  const r = element?.getBoundingClientRect();
  const rect: TransitionRect | null =
    r && r.width > 0 && r.height > 0
      ? { top: r.top, left: r.left, width: r.width, height: r.height }
      : null;
  pendingTransition = {
    kind,
    docId,
    rect,
    timestampMs: Date.now(),
  };
}

export function consumeDocumentTransition(
  kind: 'open' | 'return',
  docId?: string
): { docId: string; rect: TransitionRect | null } | null {
  ensureSessionListener();
  const current = pendingTransition;
  if (!current) return null;
  if (Date.now() - current.timestampMs > TRANSITION_TTL_MS) {
    pendingTransition = null;
    return null;
  }
  if (current.kind !== kind) return null;
  if (docId !== undefined && current.docId !== docId) return null;
  pendingTransition = null;
  return { docId: current.docId, rect: current.rect };
}

export function clearDocumentTransition(): void {
  pendingTransition = null;
}
