'use client';

import { Fragment, createElement, type ReactNode } from 'react';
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
  HIGH: 'bg-amber-50 text-[#805C24] border-amber-300',
  URGENT: 'bg-red-50 text-[#A4262C] border-red-300',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  OPEN: 'مفتوحة',
  IN_PROGRESS: 'قيد التنفيذ',
  DONE: 'تمت',
  CANCELLED: 'ملغاة',
};

export const TASK_STATUS_CLASSES: Record<TaskStatus, string> = {
  OPEN: 'bg-sky-50 text-[#15594B] border-sky-200',
  IN_PROGRESS: 'bg-amber-50 text-[#805C24] border-amber-300',
  DONE: 'bg-emerald-50 text-[#206452] border-emerald-200',
  CANCELLED: 'bg-stone-100 text-stone-700 border-stone-300',
};

export const DEADLINE_STATUS_LABELS: Record<DeadlineStatus, string> = {
  DRAFT: 'مسودة تحتاج مراجعة',
  CONFIRMED: 'مؤكد',
  COMPLETED: 'تم الإجراء',
  CANCELLED: 'ألغي',
};

export const DEADLINE_STATUS_CLASSES: Record<DeadlineStatus, string> = {
  DRAFT: 'bg-amber-50 text-[#805C24] border-amber-300',
  CONFIRMED: 'bg-sky-50 text-[#15594B] border-sky-300',
  COMPLETED: 'bg-emerald-50 text-[#206452] border-emerald-300',
  CANCELLED: 'bg-stone-100 text-stone-700 border-stone-300',
};

export function isAuthErrorResponse(status: number, code?: string): boolean {
  return (
    status === 401 ||
    code === 'UNAUTHENTICATED' ||
    code === 'SESSION_EXPIRED' ||
    code === 'SESSION_INACTIVE' ||
    code === 'MFA_REQUIRED'
  );
}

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

export function renderArabicTimeLabel(label: string): ReactNode {
  const match = /^(\d{1,2}:\d{2})\s+([صم])$/.exec(label.trim());
  if (!match) return label;
  return createElement(Fragment, null, createElement('bdi', { dir: 'ltr' }, match[1]), ' ', match[2]);
}

type ModalLayerEntry = { id: symbol; element: HTMLElement | null };
const activeModalStack: ModalLayerEntry[] = [];
let drawerControlledInert = false;

function setElementInert(el: HTMLElement | null, inert: boolean) {
  if (!el) return;
  const target = el as HTMLElement & { inert: boolean };
  if (inert) {
    target.inert = true;
    target.setAttribute('aria-hidden', 'true');
  } else {
    target.inert = false;
    target.removeAttribute('aria-hidden');
  }
}

function syncAppShellInert() {
  if (typeof document === 'undefined') return;
  const shell = document.getElementById('app-shell-content');
  setElementInert(shell, activeModalStack.length > 0 || drawerControlledInert);

  const topIndex = activeModalStack.length - 1;
  activeModalStack.forEach((entry, index) => {
    if (entry.element) {
      setElementInert(entry.element, index < topIndex);
    }
  });
}

export function setDrawerShellInert(isOpen: boolean) {
  drawerControlledInert = isOpen;
  syncAppShellInert();
}

export function registerModalLayer(layerId: symbol, element: HTMLElement | null = null) {
  const existing = activeModalStack.find((entry) => entry.id === layerId);
  if (existing) {
    existing.element = element;
  } else {
    activeModalStack.push({ id: layerId, element });
  }
  syncAppShellInert();
}

export function isFocusableElement(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.closest('[inert]') !== null) return false;
  if ('disabled' in el && (el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  return typeof el.focus === 'function';
}

export function isTopModalLayer(layerId: symbol | null): boolean {
  if (layerId === null || activeModalStack.length === 0) return true;
  return activeModalStack[activeModalStack.length - 1].id === layerId;
}

export function unregisterModalLayer(layerId: symbol) {
  const index = activeModalStack.findIndex((entry) => entry.id === layerId);
  if (index !== -1) {
    const [removed] = activeModalStack.splice(index, 1);
    if (removed?.element) {
      setElementInert(removed.element, false);
    }
  }
  syncAppShellInert();
}
