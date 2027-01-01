import { validateStrictCalendarDate } from '@/lib/cairo-date';
import {
  HearingStatus,
  NextDateDisposition,
  TaskPriority,
  HearingDTO,
  HearingResultDTO,
  HearingResultSummaryDTO,
  TaskDTO,
} from '@/modules/scheduling/hearing-types';

export {
  HearingStatus,
  NextDateDisposition,
  TaskPriority,
};

export type {
  HearingDTO,
  HearingResultDTO,
  HearingResultSummaryDTO,
  TaskDTO,
};

export const HEARING_STATUS_LABELS: Record<HearingStatus, string> = {
  SCHEDULED: 'محددة',
  COMPLETED: 'تمت الجلسة',
  CANCELLED: 'ملغاة',
  RESCHEDULED: 'تم تعديل الموعد',
};

export const HEARING_STATUS_CLASSES: Record<HearingStatus, string> = {
  SCHEDULED: 'bg-blue-50 text-blue-800 border-blue-200',
  COMPLETED: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  CANCELLED: 'bg-stone-100 text-stone-700 border-stone-300',
  RESCHEDULED: 'bg-amber-50 text-amber-800 border-amber-300',
};

export const NEXT_DATE_DISPOSITION_LABELS: Record<NextDateDisposition, string> = {
  KNOWN: 'تأجيل لجلسة قادمة (تاريخ محدد)',
  NONE: 'لا توجد جلسة أخرى (انتهت الدعوى / حجز للحكم)',
  UNDETERMINED: 'تأجيل إداري / لم يحدد موعد بعد',
};

export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = {
  LOW: 'منخفضة',
  NORMAL: 'عادية',
  HIGH: 'عاجلة',
  URGENT: 'قصوى',
};

/**
 * Formats a Cairo date string (YYYY-MM-DD) into readable Egyptian Arabic date.
 * If date is null or invalid, returns fallback.
 */
export function formatHearingDateDisplay(dateStr?: string | null): string {
  if (!dateStr) return '—';
  const trimmed = dateStr.trim();
  if (!trimmed) return '—';
  if (!validateStrictCalendarDate(trimmed)) return dateStr;
  try {
    const parts = trimmed.split('-');
    const year = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10) - 1;
    const day = parseInt(parts[2], 10);
    const d = new Date(Date.UTC(2000, month, day, 12, 0, 0));
    d.setUTCFullYear(year);
    return new Intl.DateTimeFormat('ar-EG', {
      timeZone: 'Africa/Cairo',
      calendar: 'gregory',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'long',
    }).format(d);
  } catch {
    return dateStr;
  }
}

/**
 * Formats time string (HH:mm) into Arabic display, or returns «الساعة غير محددة»
 * if time is null, undefined, or empty. Never returns 00:00 or a fake time.
 */
export function formatHearingTimeDisplay(timeStr?: string | null): string {
  if (!timeStr || !timeStr.trim()) {
    return 'الساعة غير محددة';
  }
  const trimmed = timeStr.trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    return trimmed;
  }
  const hours = parseInt(match[1], 10);
  const minutesNum = parseInt(match[2], 10);
  if (hours < 0 || hours > 23 || minutesNum < 0 || minutesNum > 59) {
    return trimmed;
  }
  const minutes = match[2];
  const isPM = hours >= 12;
  const displayHours = hours % 12 === 0 ? 12 : hours % 12;
  const suffix = isPM ? 'م' : 'ص';
  return `${displayHours}:${minutes} ${suffix}`;
}

/**
 * Formats a positive task count in natural Egyptian/MSA Arabic (singular, dual, plural).
 */
export function formatArabicTaskCountLabel(count: number): string {
  const n = Math.max(0, Math.trunc(count));
  if (n === 1) return 'مهمة واحدة';
  if (n === 2) return 'مهمتان';
  const mod100 = n % 100;
  if (mod100 >= 3 && mod100 <= 10) return `${n} مهام`;
  if (mod100 >= 11 && mod100 <= 99) return `${n} مهمة`;
  return `${n} مهمة`;
}

export type HearingOutcomeSummaryInput =
  | {
      mode: 'outcome';
      decision: string;
      nextDateDisposition: NextDateDisposition;
      nextHearingDate: string;
      nextHearingTime: string;
      tasks: ReadonlyArray<{ id: string; title: string; dueDate?: string | null }>;
    }
  | {
      mode: 'correction';
      decision: string;
      reason: string;
    };

export interface HearingOutcomeSummaryNextHearing {
  dateRaw: string;
  dateLabel: string;
  timeLabel: string;
  isTimeUnknown: boolean;
}

export interface HearingOutcomeSummaryTaskItem {
  id: string;
  title: string;
  dueDateRaw: string | null;
  dueDateLabel: string | null;
}

export type HearingOutcomeSummaryModel =
  | {
      mode: 'outcome';
      decision: string | null;
      nextHearing: HearingOutcomeSummaryNextHearing | null;
      tasks: HearingOutcomeSummaryTaskItem[];
      taskCountLabel: string | null;
    }
  | {
      mode: 'correction';
      decision: string | null;
      reason: string | null;
    };

/**
 * Builds the structured live preview model for either initial hearing result entry
 * or result correction. Returns null when there is nothing meaningful to preview yet.
 */
export function buildHearingOutcomeSummaryModel(
  input: HearingOutcomeSummaryInput
): HearingOutcomeSummaryModel | null {
  if (input.mode === 'correction') {
    const decision = input.decision.trim();
    const reason = input.reason.trim();
    if (!decision && !reason) return null;
    return {
      mode: 'correction',
      decision: decision || null,
      reason: reason || null,
    };
  }

  const decision = input.decision.trim();
  const nextDateRaw =
    input.nextDateDisposition === 'KNOWN' ? input.nextHearingDate.trim() : '';
  const nextTimeRaw =
    input.nextDateDisposition === 'KNOWN' ? input.nextHearingTime.trim() : '';
  const tasks: HearingOutcomeSummaryTaskItem[] = input.tasks
    .map((task) => {
      const title = task.title.trim();
      const dueDateRaw = task.dueDate?.trim() || null;
      return {
        id: task.id,
        title,
        dueDateRaw,
        dueDateLabel: dueDateRaw ? formatHearingDateDisplay(dueDateRaw) : null,
      };
    })
    .filter((task) => task.title.length > 0);

  if (!decision && !nextDateRaw && tasks.length === 0) {
    return null;
  }

  const nextHearing: HearingOutcomeSummaryNextHearing | null = nextDateRaw
    ? {
        dateRaw: nextDateRaw,
        dateLabel: formatHearingDateDisplay(nextDateRaw),
        timeLabel: formatHearingTimeDisplay(nextTimeRaw || null),
        isTimeUnknown: !nextTimeRaw,
      }
    : null;

  return {
    mode: 'outcome',
    decision: decision || null,
    nextHearing,
    tasks,
    taskCountLabel: tasks.length > 0 ? formatArabicTaskCountLabel(tasks.length) : null,
  };
}

/**
 * Returns a concise Arabic pre-save summary string with natural Arabic task counts.
 */
export function formatRecordResultSummary(params: {
  nextDate?: string | null;
  taskCount: number;
}): string {
  const { nextDate, taskCount } = params;
  const hasNextDate = Boolean(nextDate && nextDate.trim());
  const taskLabel = taskCount > 0 ? formatArabicTaskCountLabel(taskCount) : null;

  if (hasNextDate) {
    if (taskLabel) {
      return `ستُحفظ النتيجة، وتُضاف جلسة بتاريخ ${nextDate!.trim()}، و${taskLabel}`;
    }
    return `ستُحفظ النتيجة، وتُضاف جلسة بتاريخ ${nextDate!.trim()}، بدون مهام متابعة`;
  }

  if (taskLabel) {
    return `ستُحفظ النتيجة بدون جلسة قادمة، و${taskLabel}`;
  }
  return 'ستُحفظ النتيجة بدون جلسة قادمة، وبدون مهام متابعة';
}

export interface DuplicateHearingCandidate {
  id: string;
  proceedingId?: string;
  hearingDate: string;
  hearingTime?: string | null;
  status: HearingStatus;
}

/**
 * Finds other SCHEDULED hearings in the same proceeding on the exact same strict calendar date.
 */
export function findSameDayScheduledDuplicates(
  candidates: ReadonlyArray<DuplicateHearingCandidate>,
  params: { proceedingId: string; targetDate: string; excludeHearingId?: string }
): DuplicateHearingCandidate[] {
  const targetDate = params.targetDate.trim();
  if (!targetDate || !validateStrictCalendarDate(targetDate)) {
    return [];
  }
  return candidates.filter((candidate) => {
    if (candidate.status !== 'SCHEDULED') return false;
    if (candidate.proceedingId !== undefined && candidate.proceedingId !== params.proceedingId) {
      return false;
    }
    if (params.excludeHearingId && candidate.id === params.excludeHearingId) {
      return false;
    }
    return candidate.hearingDate.trim() === targetDate;
  });
}

/**
 * Natural Egyptian Arabic pre-save notice when another scheduled hearing exists on the same date.
 */
export function formatDuplicateDatePreWarning(
  dateYmd: string,
  matches: ReadonlyArray<DuplicateHearingCandidate> | { count: number; time: string | null }
): string {
  const dateLabel = formatHearingDateDisplay(dateYmd);
  const count = 'count' in matches ? matches.count : matches.length;
  if (count === 1) {
    const rawTime = ('count' in matches ? matches.time : matches[0]?.hearingTime)?.trim();
    const timeNote = rawTime ? ` (${formatHearingTimeDisplay(rawTime)})` : '';
    return `تنبيه: توجد جلسة مجدولة أخرى في هذا القيد بتاريخ ${dateLabel}${timeNote}. يمكنك المتابعة والحفظ إذا كان تسجيل جلسة ثانية في نفس اليوم مقصوداً.`;
  }
  const countLabel =
    count === 2 ? 'جلستان مجدولتان أخريان' : `${count} جلسات مجدولة أخرى`;
  return `تنبيه: توجد ${countLabel} في هذا القيد بتاريخ ${dateLabel}. يمكنك المتابعة والحفظ إذا كان تسجيل جلسة إضافية في نفس اليوم مقصوداً.`;
}

/**
 * Natural Egyptian Arabic post-save confirmation + same-day duplicate warning.
 */
export function formatDuplicateDateSavedWarning(
  dateYmd: string,
  mode: 'schedule' | 'reschedule' | 'nextHearing'
): string {
  const dateLabel = formatHearingDateDisplay(dateYmd);
  if (mode === 'reschedule') {
    return `تم تعديل موعد الجلسة بنجاح — تنبيه: توجد جلسة مجدولة أخرى في نفس اليوم (${dateLabel}) لهذا القيد.`;
  }
  if (mode === 'nextHearing') {
    return `تم حفظ النتيجة والجلسة القادمة بنجاح — تنبيه: توجد جلسة مجدولة أخرى في نفس اليوم (${dateLabel}) لهذا القيد.`;
  }
  return `تمت جدولة الجلسة بنجاح — تنبيه: توجد جلسة مجدولة أخرى في نفس اليوم (${dateLabel}) لهذا القيد.`;
}

/**
 * Returns true when a YYYY-MM-DD hearing date is strictly after Cairo today (YYYY-MM-DD).
 */
export function isHearingDateInFutureCairo(
  hearingDateYmd: string,
  cairoTodayYmd: string
): boolean {
  return Boolean(hearingDateYmd && cairoTodayYmd && hearingDateYmd > cairoTodayYmd);
}
