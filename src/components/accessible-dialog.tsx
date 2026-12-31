'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useAppShellViewLocked } from '@/components/app-shell';
import { useDialogExitGhost } from '@/components/diwan-motion';
import {
  isFocusableElement,
  isTopModalLayer,
  registerModalLayer,
  unregisterModalLayer,
} from '@/components/productivity/productivity-ui-types';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const AccessibleDialogTitle = Dialog.Title;
export const AccessibleDialogDescription = Dialog.Description;

export interface AccessibleDialogProps {
  isOpen: boolean;
  onClose: () => void;
  isSubmitting?: boolean;
  hasPending?: boolean;
  allowEscapeWhileSubmitting?: boolean;
  allowBackdropDismiss?: boolean;
  printable?: boolean;
  dataTestId?: string;
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  shouldRestoreFocusRef?: React.RefObject<boolean>;
  layerLevel?: number;
  overlayClassName?: string;
  contentClassName?: string;
  children: React.ReactNode;
}

export function AccessibleDialog({
  isOpen,
  onClose,
  isSubmitting = false,
  hasPending = false,
  allowEscapeWhileSubmitting = false,
  allowBackdropDismiss = true,
  printable = false,
  dataTestId,
  id,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  initialFocusRef,
  returnFocusRef,
  shouldRestoreFocusRef,
  layerLevel = 0,
  overlayClassName,
  contentClassName,
  children,
}: AccessibleDialogProps) {
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const layerIdRef = useRef<symbol | null>(null);
  const isOpenRef = useRef(isOpen);
  useIsomorphicLayoutEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const prevOpenForFocusRef = useRef(isOpen);
  const prevIsSubmittingRef = useRef(isSubmitting);
  const pendingAutoFocusedForOpenRef = useRef(false);
  const viewLocked = useAppShellViewLocked();
  const prevViewLockedRef = useRef(viewLocked);
  const dismissedInTickRef = useRef(false);
  const overlayZClass = layerLevel >= 1 ? 'z-[55]' : 'z-50';
  const contentZClass = layerLevel >= 1 ? 'z-[56]' : 'z-[51]';
  const resolvedOverlayClass =
    overlayClassName ?? `fixed inset-0 ${overlayZClass} bg-black/50 backdrop-blur-xs print:hidden diwan-backdrop-in`;
  const ghostBackdropClass = resolvedOverlayClass.replace(/\bdiwan-backdrop-in\b/g, '').trim();
  const { captureContentNode } = useDialogExitGhost({
    isOpen,
    mountedRoot,
    backdropClassName: ghostBackdropClass,
    enterClass: 'diwan-dialog-in',
    exitClass: 'diwan-dialog-exit',
    durationMs: 155,
    disabled: viewLocked,
  });
  const setContentRef = useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node;
      captureContentNode(node);
      if (isOpenRef.current && layerIdRef.current) {
        registerModalLayer(layerIdRef.current, node);
      }
    },
    [captureContentNode]
  );

  useEffect(() => {
    const wasOpen = prevOpenForFocusRef.current;
    prevOpenForFocusRef.current = isOpen;
    if (!wasOpen && isOpen) {
      const frameId = requestAnimationFrame(() => {
        const target = initialFocusRef?.current ?? contentRef.current;
        if (isFocusableElement(target)) {
          target.focus();
        } else {
          contentRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(frameId);
    }
  }, [isOpen, initialFocusRef]);

  useEffect(() => {
    const wasLocked = prevViewLockedRef.current;
    prevViewLockedRef.current = viewLocked;
    if (wasLocked && !viewLocked && isOpen) {
      const frameId = requestAnimationFrame(() => {
        const target = initialFocusRef?.current ?? contentRef.current;
        if (isFocusableElement(target)) {
          target.focus();
        } else {
          contentRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(frameId);
    }
  }, [viewLocked, isOpen, initialFocusRef]);

  useIsomorphicLayoutEffect(() => {
    setMountedRoot(document.getElementById('app-shell-modal-root') ?? document.body);
  }, [isOpen]);

  useIsomorphicLayoutEffect(() => {
    dismissedInTickRef.current = false;
  }, [isOpen]);

  const requestClose = useCallback(() => {
    if (viewLocked || (isSubmitting && !allowEscapeWhileSubmitting) || dismissedInTickRef.current) {
      return;
    }
    dismissedInTickRef.current = true;
    queueMicrotask(() => {
      dismissedInTickRef.current = false;
    });
    onClose();
  }, [viewLocked, isSubmitting, allowEscapeWhileSubmitting, onClose]);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    const layerId = Symbol('accessible-dialog');
    layerIdRef.current = layerId;
    registerModalLayer(layerId, contentRef.current);
    return () => {
      layerIdRef.current = null;
      unregisterModalLayer(layerId);
    };
  }, [isOpen]);

  useEffect(() => {
    const wasSubmitting = prevIsSubmittingRef.current;
    prevIsSubmittingRef.current = isSubmitting;
    if (!isOpen) {
      pendingAutoFocusedForOpenRef.current = false;
      return;
    }
    if (!hasPending || isSubmitting) return;
    const shouldConsiderAutoFocus = wasSubmitting || !pendingAutoFocusedForOpenRef.current;
    if (!shouldConsiderAutoFocus) return;
    pendingAutoFocusedForOpenRef.current = true;
    const frameId = requestAnimationFrame(() => {
      const active = document.activeElement as HTMLElement | null;
      const content = contentRef.current;
      if (active && content && content.contains(active) && active !== content) {
        return;
      }
      const submitBtn = content?.querySelector<HTMLButtonElement>(
        'button[type="submit"]:not(:disabled), button[data-modal-retry="true"]:not(:disabled)'
      );
      if (isFocusableElement(submitBtn ?? null)) {
        submitBtn?.focus();
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [isOpen, hasPending, isSubmitting]);

  return (
    <Dialog.Root
      open={isOpen}
      modal={!viewLocked}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          requestClose();
        }
      }}
    >
      {mountedRoot && (
        <Dialog.Portal container={mountedRoot}>
          <Dialog.Overlay
            onClick={() => {
              if (!viewLocked && allowBackdropDismiss && !isSubmitting) {
                requestClose();
              }
            }}
            className={resolvedOverlayClass}
          />
          <Dialog.Content
            ref={setContentRef}
            id={id}
            data-testid={dataTestId}
            data-printable-modal={printable ? 'true' : undefined}
            aria-modal="true"
            dir="rtl"
            lang="ar-EG"
            {...(ariaLabel !== undefined ? { 'aria-label': ariaLabel } : {})}
            {...(ariaLabelledBy !== undefined ? { 'aria-labelledby': ariaLabelledBy } : {})}
            {...(ariaDescribedBy !== undefined ? { 'aria-describedby': ariaDescribedBy } : {})}
            onOpenAutoFocus={(e) => {
              const target = initialFocusRef?.current ?? null;
              if (isFocusableElement(target)) {
                e.preventDefault();
                target.focus();
              }
            }}
            onCloseAutoFocus={(e) => {
              if (shouldRestoreFocusRef?.current === false) {
                e.preventDefault();
                return;
              }
              const preferred = returnFocusRef?.current ?? null;
              const fallback = previouslyFocusedRef.current;
              const target = isFocusableElement(preferred)
                ? preferred
                : isFocusableElement(fallback)
                  ? fallback
                  : null;
              if (target) {
                e.preventDefault();
                target.focus();
              }
            }}
            onEscapeKeyDown={(e) => {
              if (!isTopModalLayer(layerIdRef.current)) {
                e.preventDefault();
                return;
              }
              e.stopImmediatePropagation?.();
              e.stopPropagation();
              if (viewLocked || (isSubmitting && !allowEscapeWhileSubmitting)) {
                e.preventDefault();
              }
            }}
            onPointerDownOutside={(e) => {
              if (!isTopModalLayer(layerIdRef.current) || viewLocked || !allowBackdropDismiss || isSubmitting) {
                e.preventDefault();
              }
            }}
            onInteractOutside={(e) => {
              if (!isTopModalLayer(layerIdRef.current) || viewLocked || !allowBackdropDismiss || isSubmitting) {
                e.preventDefault();
              }
            }}
            className={`fixed left-1/2 top-1/2 ${contentZClass} -translate-x-1/2 -translate-y-1/2 w-[calc(100%-2rem)] max-h-[90vh] overflow-y-auto focus:outline-none diwan-dialog-in ${
              printable
                ? 'print:static print:inset-auto print:translate-x-0 print:translate-y-0 print:w-full print:max-w-none print:max-h-none print:overflow-visible print:shadow-none print:border-0 '
                : 'print:hidden '
            }${contentClassName ?? 'bg-white rounded-[15px] border border-[#E1E5DF] shadow-xl max-w-lg p-6 space-y-4 text-right'}`}
          >
            {children}
          </Dialog.Content>
        </Dialog.Portal>
      )}
    </Dialog.Root>
  );
}
