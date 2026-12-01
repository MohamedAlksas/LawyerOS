'use client';

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { TaskPriority, TaskStatus } from '@/modules/productivity/productivity-types';
import type { DeadlineStatus } from '@/modules/scheduling/deadline-types';
import { addCairoDays, formatCairoInstantArabic, getCairoMonthRange } from '@/lib/cairo-date';

export { formatCairoInstantArabic };

export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = {
  LOW: 'منخفضة',
  NORMAL: 'عادية',
  HIGH: 'عاجلة',
  URGENT: 'قصوى',
};

export const TASK_PRIORITY_CLASSES: Record<TaskPriority, string> = {
  LOW: 'bg-slate-100 text-slate-800 border-slate-300',
  NORMAL: 'bg-sky-50 text-sky-900 border-sky-200',
  HIGH: 'bg-amber-50 text-[#7A4A00] border-amber-300',
  URGENT: 'bg-red-50 text-[#A4262C] border-red-300',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  OPEN: 'مفتوحة',
  IN_PROGRESS: 'قيد التنفيذ',
  DONE: 'تمت',
  CANCELLED: 'ملغاة',
};

export const TASK_STATUS_CLASSES: Record<TaskStatus, string> = {
  OPEN: 'bg-sky-50 text-[#14566B] border-sky-200',
  IN_PROGRESS: 'bg-amber-50 text-[#7A4A00] border-amber-300',
  DONE: 'bg-emerald-50 text-[#176449] border-emerald-200',
  CANCELLED: 'bg-stone-100 text-stone-700 border-stone-300',
};

export const DEADLINE_STATUS_LABELS: Record<DeadlineStatus, string> = {
  DRAFT: 'مسودة تحتاج مراجعة',
  CONFIRMED: 'مؤكد',
  COMPLETED: 'تم الإجراء',
  CANCELLED: 'ألغي',
};

export const DEADLINE_STATUS_CLASSES: Record<DeadlineStatus, string> = {
  DRAFT: 'bg-amber-50 text-[#7A4A00] border-amber-300',
  CONFIRMED: 'bg-sky-50 text-[#14566B] border-sky-300',
  COMPLETED: 'bg-emerald-50 text-[#176449] border-emerald-300',
  CANCELLED: 'bg-stone-100 text-stone-700 border-stone-300',
};

export function isUncertainMutationOutcome(code?: string): boolean {
  return !code || ['INTERNAL_ERROR', 'DATABASE_UNAVAILABLE', 'IDEMPOTENCY_CONCURRENT_CONFLICT'].includes(code);
}

export function shiftCairoMonth(anchorDate: string, deltaMonths: number): string {
  const { startDate } = getCairoMonthRange(anchorDate);
  if (deltaMonths === 0) return startDate;
  const [yStr, mStr] = startDate.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10) - 1 + deltaMonths;
  const shifted = new Date(Date.UTC(year, month, 1));
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}-01`;
}

export function listCairoDateRange(startDate: string, endDate: string): string[] {
  const result: string[] = [];
  let cursor = startDate;
  let guard = 0;
  while (cursor <= endDate && guard < 62) {
    result.push(cursor);
    cursor = addCairoDays(cursor, 1);
    guard += 1;
  }
  return result;
}

export function getCairoWeekdayIndexSatFirst(dateStr: string): number {
  const [yStr, mStr, dStr] = dateStr.split('-');
  const utcDay = new Date(Date.UTC(parseInt(yStr, 10), parseInt(mStr, 10) - 1, parseInt(dStr, 10))).getUTCDay();
  // 0=Sun..6=Sat -> Sat=0, Sun=1, Mon=2, Tue=3, Wed=4, Thu=5, Fri=6
  return utcDay === 6 ? 0 : utcDay + 1;
}

export function renderModalPortal(node: ReactNode) {
  if (typeof document === 'undefined') return null;
  return createPortal(node, document.getElementById('app-shell-modal-root') ?? document.body);
}

const activeModalStack: symbol[] = [];
let drawerControlledInert = false;

function syncAppShellInert() {
  if (typeof document === 'undefined') return;
  const shell = document.getElementById('app-shell-content') as (HTMLElement & { inert: boolean }) | null;
  if (!shell) return;
  const shouldBeInert = activeModalStack.length > 0 || drawerControlledInert;
  if (shouldBeInert) {
    shell.inert = true;
    shell.setAttribute('aria-hidden', 'true');
  } else {
    shell.inert = false;
    shell.removeAttribute('aria-hidden');
  }
}

export function setDrawerShellInert(isOpen: boolean) {
  drawerControlledInert = isOpen;
  syncAppShellInert();
}

export function registerModalLayer(layerId: symbol) {
  if (!activeModalStack.includes(layerId)) {
    activeModalStack.push(layerId);
  }
  syncAppShellInert();
}

export function unregisterModalLayer(layerId: symbol) {
  const index = activeModalStack.indexOf(layerId);
  if (index !== -1) {
    activeModalStack.splice(index, 1);
  }
  syncAppShellInert();
}

export function isTopmostModalLayer(layerId: symbol): boolean {
  return activeModalStack.length > 0 && activeModalStack[activeModalStack.length - 1] === layerId;
}

/**
 * Accessible modal lifecycle: captures previous active element, marks #app-shell-content inert
 * via shared stack, handles Escape & Tab focus trapping for the topmost layer, and restores focus on close.
 */
export function useAccessibleModal(options: {
  isOpen: boolean;
  isSubmitting?: boolean;
  hasPending: boolean;
  onClose: () => void;
  dialogRef: RefObject<HTMLDivElement | null>;
  initialFocusRef: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { isOpen, isSubmitting = false, hasPending, onClose, dialogRef, initialFocusRef, returnFocusRef } = options;
  const [layerId] = useState(() => Symbol('accessible-modal'));
  const onCloseRef = useRef(onClose);
  const hasPendingRef = useRef(hasPending);
  const returnFocusRefHolder = useRef(returnFocusRef);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    hasPendingRef.current = hasPending;
  }, [hasPending]);

  useEffect(() => {
    returnFocusRefHolder.current = returnFocusRef;
  }, [returnFocusRef]);

  useEffect(() => {
    if (!isOpen) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    registerModalLayer(layerId);

    return () => {
      unregisterModalLayer(layerId);
      const preferredTarget = returnFocusRefHolder.current?.current ?? null;
      const isFocusableTarget = (el: HTMLElement | null): el is HTMLElement => {
        if (!el || !el.isConnected) return false;
        if (el === document.body || el === document.documentElement) return false;
        if ('disabled' in el && (el as HTMLButtonElement).disabled) return false;
        if (el.getAttribute('aria-disabled') === 'true') return false;
        return typeof el.focus === 'function';
      };

      if (preferredTarget || previouslyFocused) {
        requestAnimationFrame(() => {
          if (isFocusableTarget(preferredTarget)) {
            preferredTarget.focus();
          } else if (isFocusableTarget(previouslyFocused)) {
            previouslyFocused.focus();
          } else if (
            !document.activeElement ||
            document.activeElement === document.body ||
            document.activeElement === document.documentElement
          ) {
            document.getElementById('main-content')?.focus();
          }
        });
      }
    };
  }, [isOpen, layerId]);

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

      if (e.key === 'Escape') {
        if (!isSubmitting) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first || !dialog.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !dialog.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, dialogRef, layerId]);
}