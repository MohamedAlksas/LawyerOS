'use client';

import React, { useEffect, useLayoutEffect, useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  isFocusableElement,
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
  overlayClassName,
  contentClassName,
  children,
}: AccessibleDialogProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    const layerId = Symbol('accessible-dialog');
    registerModalLayer(layerId, null);
    return () => unregisterModalLayer(layerId);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !hasPending || isSubmitting) return;
    const frameId = requestAnimationFrame(() => {
      const submitBtn = contentRef.current?.querySelector<HTMLButtonElement>(
        'button[type="submit"]:not(:disabled), button[data-modal-retry="true"]:not(:disabled)'
      );
      if (isFocusableElement(submitBtn ?? null)) {
        submitBtn?.focus();
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [isOpen, hasPending, isSubmitting]);

  if (!isOpen) return null;

  const portalContainer =
    typeof document !== 'undefined'
      ? (document.getElementById('app-shell-modal-root') ?? document.body)
      : undefined;

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && (!isSubmitting || allowEscapeWhileSubmitting)) {
          onClose();
        }
      }}
    >
      <Dialog.Portal container={portalContainer}>
        <Dialog.Overlay
          className={
            overlayClassName ??
            'fixed inset-0 z-50 bg-black/50 backdrop-blur-xs print:hidden lo-animate-fade-in'
          }
        />
        <Dialog.Content
          ref={contentRef}
          id={id}
          data-testid={dataTestId}
          data-printable-modal={printable ? 'true' : undefined}
          aria-modal="true"
          dir="rtl"
          lang="ar-EG"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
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
            if (isSubmitting && !allowEscapeWhileSubmitting) {
              e.preventDefault();
            }
          }}
          onPointerDownOutside={(e) => {
            if (!allowBackdropDismiss || isSubmitting) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            if (!allowBackdropDismiss || isSubmitting) {
              e.preventDefault();
            }
          }}
          className={`fixed left-1/2 top-1/2 z-[51] -translate-x-1/2 -translate-y-1/2 w-[calc(100%-2rem)] max-h-[90vh] overflow-y-auto focus:outline-none lo-animate-dialog-in ${
            printable
              ? 'print:static print:inset-auto print:translate-x-0 print:translate-y-0 print:w-full print:max-w-none print:max-h-none print:overflow-visible print:shadow-none print:border-0 '
              : 'print:hidden '
          }${contentClassName ?? 'bg-white rounded-[6px] border border-[#D5DFE3] shadow-xl max-w-lg p-6 space-y-4 text-right'}`}
        >
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
