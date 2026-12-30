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

interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
  isSubmitting?: boolean;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  shouldRestoreFocusRef?: React.RefObject<boolean>;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  isOpen,
  title,
  message,
  confirmLabel = 'تأكيد',
  cancelLabel = 'إلغاء',
  tone = 'danger',
  isSubmitting = false,
  returnFocusRef,
  shouldRestoreFocusRef,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const layerIdRef = useRef<symbol | null>(null);
  const isOpenRef = useRef(isOpen);
  useIsomorphicLayoutEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const prevOpenForFocusRef = useRef(isOpen);
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const viewLocked = useAppShellViewLocked();
  const onCancelRef = useRef(onCancel);
  const viewLockedRef = useRef(viewLocked);
  const isSubmittingRef = useRef(isSubmitting);
  useIsomorphicLayoutEffect(() => {
    onCancelRef.current = onCancel;
    viewLockedRef.current = viewLocked;
    isSubmittingRef.current = isSubmitting;
  }, [onCancel, viewLocked, isSubmitting]);
  const { captureContentNode } = useDialogExitGhost({
    isOpen,
    mountedRoot,
    backdropClassName: 'fixed inset-0 z-[60] bg-black/50 backdrop-blur-xs print:hidden',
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
        if (isFocusableElement(cancelButtonRef.current)) {
          cancelButtonRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(frameId);
    }
  }, [isOpen]);

  useIsomorphicLayoutEffect(() => {
    setMountedRoot(document.getElementById('app-shell-modal-root') ?? document.body);
  }, [isOpen]);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    const layerId = Symbol('confirm-modal');
    layerIdRef.current = layerId;
    registerModalLayer(layerId, contentRef.current);
    return () => {
      layerIdRef.current = null;
      unregisterModalLayer(layerId);
    };
  }, [isOpen]);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen) return;
    const handleWindowEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      if (!isTopModalLayer(layerIdRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!viewLockedRef.current && !isSubmittingRef.current) {
        onCancelRef.current();
      }
    };
    window.addEventListener('keydown', handleWindowEscape, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleWindowEscape, { capture: true });
    };
  }, [isOpen]);

  return (
    <Dialog.Root
      open={isOpen}
      modal={!viewLocked}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !viewLocked && !isSubmitting) {
          onCancel();
        }
      }}
    >
      {mountedRoot && (
        <Dialog.Portal container={mountedRoot}>
          <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-xs print:hidden diwan-backdrop-in" />
          <Dialog.Content
            ref={setContentRef}
            role="alertdialog"
            data-testid="confirm-modal"
            aria-modal="true"
            dir="rtl"
            lang="ar-EG"
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              cancelButtonRef.current?.focus();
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
              if (viewLocked || isSubmitting) e.preventDefault();
            }}
            onPointerDownOutside={(e) => {
              e.preventDefault();
            }}
            onInteractOutside={(e) => {
              e.preventDefault();
            }}
            className="fixed left-1/2 top-1/2 z-[61] -translate-x-1/2 -translate-y-1/2 bg-white rounded-[15px] border border-[#E1E5DF] shadow-xl w-[calc(100%-2rem)] max-w-md p-6 space-y-4 text-right max-h-[90vh] overflow-y-auto print:hidden focus:outline-none diwan-dialog-in"
          >
            <Dialog.Title className="text-base font-bold text-[#182E2A]">
            {title}
          </Dialog.Title>
          <Dialog.Description className="text-sm text-[#586B65] leading-relaxed">
            {message}
          </Dialog.Description>
          <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-[#E1E5DF]">
            <button
              ref={cancelButtonRef}
              type="button"
              data-testid="confirm-modal-cancel"
              disabled={isSubmitting}
              onClick={onCancel}
              className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              data-testid="confirm-modal-confirm"
              disabled={isSubmitting}
              onClick={onConfirm}
              className={`px-4 py-2 text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
                tone === 'danger'
                  ? 'bg-[#A4262C] hover:bg-[#881D22] focus-visible:ring-[#A4262C]'
                  : 'bg-[#15594B] hover:bg-[#0E4338] focus-visible:ring-[#15594B]'
              }`}
            >
              {confirmLabel}
            </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      )}
    </Dialog.Root>
  );
}
