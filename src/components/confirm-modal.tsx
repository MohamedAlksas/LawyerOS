'use client';

import React, { useEffect, useLayoutEffect, useRef } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import {
  isFocusableElement,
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
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!isOpen) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    const layerId = Symbol('confirm-modal');
    registerModalLayer(layerId, null);
    return () => unregisterModalLayer(layerId);
  }, [isOpen]);

  if (!isOpen) return null;

  const portalContainer =
    typeof document !== 'undefined'
      ? (document.getElementById('app-shell-modal-root') ?? document.body)
      : undefined;

  return (
    <AlertDialog.Root
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isSubmitting) {
          onCancel();
        }
      }}
    >
      <AlertDialog.Portal container={portalContainer}>
        <AlertDialog.Overlay
          className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-xs print:hidden lo-animate-fade-in"
        />
        <AlertDialog.Content
          data-testid="confirm-modal"
          aria-modal="true"
          dir="rtl"
          lang="ar-EG"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            cancelButtonRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            const fallback = previouslyFocusedRef.current;
            if (isFocusableElement(fallback)) {
              e.preventDefault();
              fallback.focus();
            }
          }}
          onEscapeKeyDown={(e) => {
            if (isSubmitting) e.preventDefault();
          }}
          className="fixed left-1/2 top-1/2 z-[61] -translate-x-1/2 -translate-y-1/2 bg-white rounded-[6px] border border-[#D5DFE3] shadow-xl w-[calc(100%-2rem)] max-w-md p-6 space-y-4 text-right max-h-[90vh] overflow-y-auto print:hidden focus:outline-none lo-animate-dialog-in"
        >
          <AlertDialog.Title className="text-base font-bold text-[#172A35]">
            {title}
          </AlertDialog.Title>
          <AlertDialog.Description className="text-sm text-[#4D606A] leading-relaxed">
            {message}
          </AlertDialog.Description>
          <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-[#E8EEF1]">
            <button
              ref={cancelButtonRef}
              type="button"
              data-testid="confirm-modal-cancel"
              disabled={isSubmitting}
              onClick={onCancel}
              className="px-4 py-2 bg-[#F4F6F7] hover:bg-[#E8EEF1] text-[#172A35] text-sm font-semibold rounded-[6px] border border-[#D5DFE3] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#14566B]"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              data-testid="confirm-modal-confirm"
              disabled={isSubmitting}
              onClick={onConfirm}
              className={`px-4 py-2 text-white text-sm font-bold rounded-[6px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
                tone === 'danger'
                  ? 'bg-[#A4262C] hover:bg-[#881D22] focus-visible:ring-[#A4262C]'
                  : 'bg-[#14566B] hover:bg-[#0F4354] focus-visible:ring-[#14566B]'
              }`}
            >
              {confirmLabel}
            </button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
