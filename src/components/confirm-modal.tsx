'use client';

import React, { useId, useRef } from 'react';
import { renderModalPortal, useAccessibleModal } from '@/components/productivity/productivity-ui-types';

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
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  useAccessibleModal({
    isOpen,
    isSubmitting,
    hasPending: false,
    onClose: onCancel,
    dialogRef,
    initialFocusRef: cancelButtonRef,
  });

  if (!isOpen) return null;

  return renderModalPortal(
    <div
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onCancel();
      }}
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs overflow-y-auto print:hidden"
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        tabIndex={-1}
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="confirm-modal"
        dir="rtl"
        lang="ar-EG"
        className="bg-white rounded-[6px] border border-[#D5DFE3] shadow-xl w-full max-w-md p-6 space-y-4 text-right my-auto max-h-[90vh] overflow-y-auto"
      >
        <h2 id={titleId} className="text-base font-bold text-[#172A35]">
          {title}
        </h2>
        <p id={descId} className="text-sm text-[#4D606A] leading-relaxed">
          {message}
        </p>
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
      </div>
    </div>
  );
}
