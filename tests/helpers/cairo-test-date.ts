import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
export { getCairoYear } from '@/modules/matters/file-code-allocator';

/**
 * Formats a YYYY-MM-DD calendar date offset from today (or `base`) anchored to Africa/Cairo.
 */
export function formatCairoOffsetYmd(daysFromNow: number, base: Date = new Date()): string {
  const todayCairo = getCairoTodayDateString(base);
  return addCairoDays(todayCairo, daysFromNow);
}

const CAIRO_STRICT_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  hourCycle: 'h23',
  numberingSystem: 'latn',
});

/**
 * Strictly converts an Africa/Cairo local date (`YYYY-MM-DD`) and time (`HH:mm` or `HH:mm:ss`)
 * to UTC epoch milliseconds.
 *
 * - Probes both Egypt offsets (`UTC+3` EEST and `UTC+2` EET) and round-trips through
 *   `Intl.DateTimeFormat` to verify exact local wall-clock parts.
 * - Throws if the local time does not exist (e.g., spring-forward skipped hour).
 * - For ambiguous autumn-fallback repeated hours, selects the earlier UTC instant for
 *   `occurrence === 'first'` (default) and the later UTC instant for `occurrence === 'second'`.
 */
export function cairoLocalToUtcMsStrict(
  ymd: string,
  hhmmss: string,
  occurrence: 'first' | 'second' = 'first',
): number {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!dateMatch) {
    throw new Error(`Invalid Cairo date "${ymd}": expected YYYY-MM-DD`);
  }
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(hhmmss);
  if (!timeMatch) {
    throw new Error(`Invalid Cairo time "${hhmmss}": expected HH:mm or HH:mm:ss`);
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Out-of-range Cairo wall-clock value "${ymd} ${hhmmss}"`);
  }

  const candidates: number[] = [];
  // Probe UTC+3 (earlier UTC instant) then UTC+2 (later UTC instant)
  for (const offsetHours of [3, 2]) {
    const utcMs = Date.UTC(year, month - 1, day, hour - offsetHours, minute, second);
    const parts = CAIRO_STRICT_FORMATTER.formatToParts(new Date(utcMs));
    const getPart = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((p) => p.type === type)?.value ?? '-1');
    const pHourRaw = getPart('hour');
    const pHour = pHourRaw === 24 ? 0 : pHourRaw;

    if (
      getPart('year') === year &&
      getPart('month') === month &&
      getPart('day') === day &&
      pHour === hour &&
      getPart('minute') === minute &&
      getPart('second') === second
    ) {
      candidates.push(utcMs);
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `Non-existent Africa/Cairo local time "${ymd} ${hhmmss}" (e.g. spring-forward skipped hour or invalid calendar date)`,
    );
  }

  candidates.sort((a, b) => a - b);
  if (candidates.length === 2 && occurrence === 'second') {
    return candidates[1];
  }
  return candidates[0];
}
