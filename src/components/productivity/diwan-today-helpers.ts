import {
  CAIRO_TIMEZONE,
  addCairoDays,
  getCairoMonthRange,
  validateStrictCalendarDate,
} from '@/lib/cairo-date';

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

export function selectFeaturedHearing<T extends { id: string; hearingTime?: string | null }>(
  timedHearings: readonly T[],
  cairoNowMinutes: number,
): { featured: T | null; remaining: T[] } {
  let best: T | null = null;
  let bestMinutes = Number.POSITIVE_INFINITY;

  for (const hearing of timedHearings) {
    const mins = parseHearingTimeMinutes(hearing.hearingTime);
    if (mins === null) continue;
    if (mins >= cairoNowMinutes && mins < bestMinutes) {
      best = hearing;
      bestMinutes = mins;
    }
  }

  if (!best) {
    return {
      featured: null,
      remaining: [...timedHearings],
    };
  }

  return {
    featured: best,
    remaining: timedHearings.filter((h) => h.id !== best.id),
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
