import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  isTopmostModalLayer,
  isUncertainMutationOutcome,
  registerModalLayer,
  unregisterModalLayer,
} from '@/components/productivity/productivity-ui-types';

export function hearingDraftOwner(actorId: string, command: 'cancel' | 'reschedule', hearingId: string) {
  return `${actorId}:${command}-hearing${hearingId}`;
}

export function isUncertainHearingOutcome(code?: string): boolean {
  return isUncertainMutationOutcome(code);
}

/**
 * Shared modal lifecycle: initial focus, locking #app-shell-content via inert/aria-hidden,
 * Escape close, and focus trapping including anchor recovery links.
 */
export function useHearingModalEffects(options: {
  isOpen: boolean;
  isSubmitting?: boolean;
  hasPending: boolean;
  onClose: () => void;
  dialogRef: RefObject<HTMLDivElement | null>;
  initialFocusRef: RefObject<HTMLElement | null>;
}) {
  const { isOpen, isSubmitting = false, hasPending, onClose, dialogRef, initialFocusRef } = options;
  const [layerId] = useState(() => Symbol('hearing-modal'));
  const onCloseRef = useRef(onClose);
  const hasPendingRef = useRef(hasPending);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    hasPendingRef.current = hasPending;
  }, [hasPending]);

  useEffect(() => {
    if (!isOpen) return;
    registerModalLayer(layerId, dialogRef.current);
    return () => {
      unregisterModalLayer(layerId);
    };
  }, [isOpen, layerId, dialogRef]);

  useEffect(() => {
    if (!isOpen || hasPendingRef.current) return;
    const frameId = requestAnimationFrame(() => {
      initialFocusRef.current?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [isOpen, initialFocusRef]);

  useEffect(() => {
    if (!isOpen || !hasPending || isSubmitting) return;
    const frameId = requestAnimationFrame(() => {
      const submitBtn = dialogRef.current?.querySelector<HTMLButtonElement>(
        'button[type="submit"]:not(:disabled), button[data-modal-retry="true"]:not(:disabled)'
      );
      submitBtn?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [isOpen, hasPending, isSubmitting, dialogRef]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isTopmostModalLayer(layerId)) return;
      const dialog = dialogRef.current;
      if (!dialog || dialog.closest('[hidden]') !== null || dialog.getClientRects().length === 0) return;

      if (e.key === 'Escape') {
        if (!isSubmitting && !hasPendingRef.current) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key === 'Tab') {
        const focusables = dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'
        );
        if (focusables.length === 0) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];

        if (e.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, dialogRef, layerId]);
}

export function renderHearingModalPortal(node: ReactNode) {
  if (typeof document === 'undefined') return null;
  return createPortal(node, document.getElementById('app-shell-modal-root') ?? document.body);
}
