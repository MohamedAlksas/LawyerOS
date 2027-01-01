import {
  CAIRO_TIMEZONE,
  addCairoDays,
  getCairoMonthRange,
  getCairoTodayDateString,
  validateStrictCalendarDate,
} from '@/lib/cairo-date';
import type {
  CourtConflictWarningDTO,
  TodayOperatingAlertItemDTO,
  TodayOverviewDTO,
} from '@/modules/productivity/productivity-types';

export function parseHearingTimeMinutes(time: string | null | undefined): number | null {
  if (!time) return null;
  const trimmed = time.trim();
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (!match) return null;
  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function getCairoNowMinutes(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CAIRO_TIMEZONE,
    hour12: false,
    numberingSystem: 'latn',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);

  const hourRaw = parts.find((p) => p.type === 'hour')?.value ?? '0';
  const minuteRaw = parts.find((p) => p.type === 'minute')?.value ?? '0';
  const hours = Number.parseInt(hourRaw, 10) % 24;
  const minutes = Number.parseInt(minuteRaw, 10);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return 0;
  return hours * 60 + minutes;
}

export interface CairoNowParts {
  date: string;
  minutes: number;
}

export function getCairoNowParts(now: Date = new Date()): CairoNowParts {
  return {
    date: getCairoTodayDateString(now),
    minutes: getCairoNowMinutes(now),
  };
}

export interface FeaturedHearingContext {
  loadedCairoDate: string;
  currentCairoDate: string;
  currentCairoMinutes: number;
}

export type FeaturedHearingCandidate = {
  id: string;
  hearingTime?: string | null;
  hearingDate?: string | Date | null;
  status?: string | null;
};

function extractYmd(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  }
  const trimmed = val.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : null;
}

export function selectFeaturedHearing<T extends FeaturedHearingCandidate>(
  timedHearings: readonly T[],
  nowOrContext: number | FeaturedHearingContext,
  nextOutsidePreview?: T,
): { featured: T | null; remaining: T[]; isStaleDate: boolean } {
  const currentMinutes =
    typeof nowOrContext === 'number' ? nowOrContext : nowOrContext.currentCairoMinutes;
  const loadedDate =
    typeof nowOrContext === 'number' ? null : nowOrContext.loadedCairoDate;
  const currentDate =
    typeof nowOrContext === 'number' ? null : nowOrContext.currentCairoDate;

  if (loadedDate && currentDate && loadedDate !== currentDate) {
    return {
      featured: null,
      remaining: [...timedHearings],
      isStaleDate: true,
    };
  }

  let best: T | null = null;
  let bestMinutes = Number.POSITIVE_INFINITY;

  const candidates = nextOutsidePreview ? [...timedHearings, nextOutsidePreview] : timedHearings;
  for (const hearing of candidates) {
    if (hearing.status !== undefined && hearing.status !== null && hearing.status !== 'SCHEDULED') {
      continue;
    }
    if (loadedDate && hearing.hearingDate !== undefined && hearing.hearingDate !== null) {
      const ymd = extractYmd(hearing.hearingDate);
      if (ymd && ymd !== loadedDate) continue;
    }
    const mins = parseHearingTimeMinutes(hearing.hearingTime);
    if (mins === null) continue;
    if (mins >= currentMinutes && mins < bestMinutes) {
      best = hearing;
      bestMinutes = mins;
    }
  }

  if (!best) {
    return {
      featured: null,
      remaining: [...timedHearings],
      isStaleDate: false,
    };
  }

  return {
    featured: best,
    remaining: timedHearings.filter((h) => h.id !== best.id),
    isStaleDate: false,
  };
}

export interface ConsolidatedTodayAlerts {
  conflictAlerts: Array<{
    key: string;
    message: string;
    date: string;
    courtIds: string[];
  }>;
  summaryItems: TodayOperatingAlertItemDTO[];
  extraNotes: string[];
}

const GENERIC_CONFLICT_SUMMARY_EXACT = 'تنبيه: يوجد تعارض جلسات في نفس اليوم أمام محاكم متعددة.';

export function buildConsolidatedTodayAlerts(
  agenda: { sameDayCourtConflicts: readonly CourtConflictWarningDTO[] },
  operatingAlerts: Pick<TodayOverviewDTO['operatingAlerts'], 'notes' | 'alertItems'>,
): ConsolidatedTodayAlerts {
  const conflictMap = new Map<
    string,
    { key: string; message: string; date: string; courtIds: string[] }
  >();
  for (const c of agenda.sameDayCourtConflicts) {
    const normalizedIds = [...c.courtIds].sort();
    const key = `${c.date}:${normalizedIds.join(',')}`;
    if (!conflictMap.has(key)) {
      conflictMap.set(key, {
        key,
        message: c.message,
        date: c.date,
        courtIds: normalizedIds,
      });
    }
  }
  const conflictAlerts = Array.from(conflictMap.values());
  const hasDetailedConflicts = conflictAlerts.length > 0;

  const summaryItems: TodayOperatingAlertItemDTO[] = [];
  const seenKeys = new Set<string>();
  const extraNotes: string[] = [];

  if (Array.isArray(operatingAlerts.alertItems) && operatingAlerts.alertItems.length > 0) {
    for (const item of operatingAlerts.alertItems) {
      if (hasDetailedConflicts && item.kind === 'CONFLICT') continue;
      if (seenKeys.has(item.key)) continue;
      seenKeys.add(item.key);
      summaryItems.push(item);
    }
  } else {
    for (const note of operatingAlerts.notes) {
      if (hasDetailedConflicts && note === GENERIC_CONFLICT_SUMMARY_EXACT) continue;
      if (!extraNotes.includes(note)) {
        extraNotes.push(note);
      }
    }
  }

  return {
    conflictAlerts,
    summaryItems,
    extraNotes,
  };
}

export interface SaturdayMonthGridDay {
  date: string;
  dayNumber: number;
  inMonth: boolean;
}

export interface SaturdayMonthGrid {
  monthStart: string;
  monthEnd: string;
  monthLabel: string;
  days: SaturdayMonthGridDay[];
}

function getWeekdaySatFirst(dateStr: string): number {
  const [yStr, mStr, dStr] = dateStr.split('-');
  const utcDay = new Date(
    Date.UTC(Number.parseInt(yStr, 10), Number.parseInt(mStr, 10) - 1, Number.parseInt(dStr, 10)),
  ).getUTCDay();
  return utcDay === 6 ? 0 : utcDay + 1;
}

export function formatCairoShortDateArabic(dateStr: string): string {
  if (!validateStrictCalendarDate(dateStr)) {
    return dateStr;
  }
  const [yStr, mStr, dStr] = dateStr.split('-');
  const utcMidday = new Date(
    Date.UTC(
      Number.parseInt(yStr, 10),
      Number.parseInt(mStr, 10) - 1,
      Number.parseInt(dStr, 10),
      12,
      0,
      0,
    ),
  );
  if (Number.isNaN(utcMidday.getTime())) {
    return dateStr;
  }
  return new Intl.DateTimeFormat('ar-EG', {
    timeZone: CAIRO_TIMEZONE,
    calendar: 'gregory',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(utcMidday);
}

export function formatCairoMonthLabel(anchorDate: string): string {
  const { startDate } = getCairoMonthRange(anchorDate);
  const [yStr, mStr] = startDate.split('-');
  const utcMidday = new Date(
    Date.UTC(Number.parseInt(yStr, 10), Number.parseInt(mStr, 10) - 1, 15, 12, 0, 0),
  );
  return new Intl.DateTimeFormat('ar-EG', {
    timeZone: CAIRO_TIMEZONE,
    calendar: 'gregory',
    month: 'long',
    year: 'numeric',
  }).format(utcMidday);
}

export function buildSaturdayMonthGrid(anchorDate: string): SaturdayMonthGrid {
  if (!validateStrictCalendarDate(anchorDate)) {
    throw new Error(`Invalid Cairo calendar date: ${anchorDate}`);
  }
  const { startDate: monthStart, endDate: monthEnd } = getCairoMonthRange(anchorDate);
  const leadingCount = getWeekdaySatFirst(monthStart);
  const gridStart = addCairoDays(monthStart, -leadingCount);

  const endWeekday = getWeekdaySatFirst(monthEnd);
  const trailingCount = 6 - endWeekday;
  const gridEnd = addCairoDays(monthEnd, trailingCount);

  const days: SaturdayMonthGridDay[] = [];
  let cursor = gridStart;
  let guard = 0;
  while (cursor <= gridEnd && guard < 42) {
    const dayNumber = Number.parseInt(cursor.slice(8, 10), 10);
    days.push({
      date: cursor,
      dayNumber,
      inMonth: cursor >= monthStart && cursor <= monthEnd,
    });
    cursor = addCairoDays(cursor, 1);
    guard += 1;
  }

  return {
    monthStart,
    monthEnd,
    monthLabel: formatCairoMonthLabel(monthStart),
    days,
  };
}
