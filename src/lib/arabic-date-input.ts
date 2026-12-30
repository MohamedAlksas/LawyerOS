import {
  CAIRO_TIMEZONE,
  addCairoDays,
  formatCairoDateArabic,
  getCairoTodayDateString,
  validateStrictCalendarDate,
} from './cairo-date';

export {
  CAIRO_TIMEZONE,
  addCairoDays,
  formatCairoDateArabic,
  getCairoTodayDateString,
  validateStrictCalendarDate,
};

export const EGYPTIAN_MONTHS_AR = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
] as const;

export const EGYPTIAN_WEEKDAYS_SHORT_SAT_FIRST = [
  'سبت',
  'أحد',
  'اثن',
  'ثلاث',
  'أرب',
  'خميس',
  'جمعة',
] as const;

export type DateBounds = {
  min?: string;
  max?: string;
};

export type ParsedArabicDate =
  | { status: 'empty'; iso: '' }
  | { status: 'valid'; iso: string }
  | { status: 'invalid'; iso: ''; error: string }
  | { status: 'out_of_bounds'; iso: string; error: string };

export type ParsedDateRange =
  | { status: 'empty'; fromIso: ''; toIso: '' }
  | { status: 'valid'; fromIso: string; toIso: string }
  | {
      status: 'invalid';
      fromIso: string;
      toIso: string;
      error: string;
      fieldErrors: { from?: string; to?: string };
    };

export type AccessibleDayFlags = {
  today?: boolean;
  selected?: boolean;
  rangeStart?: boolean;
  rangeEnd?: boolean;
  rangeMiddle?: boolean;
  disabled?: boolean;
};

const DIRECTIONAL_MARKS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/g;
const NON_ASCII_DIGITS_RE = /[\u0660-\u0669\u06f0-\u06f9]/g;
const ASCII_DIGITS_RE = /[0-9]/g;
const ISO_INPUT_RE = /^(\d{4})([/.-])(\d{1,2})\2(\d{1,2})$/;
const DMY_INPUT_RE = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/;

const cairoFullAccessibleFormatter = new Intl.DateTimeFormat('ar-EG', {
  timeZone: CAIRO_TIMEZONE,
  calendar: 'gregory',
  numberingSystem: 'arab',
  weekday: 'long',
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});

/**
 * Strips Unicode bidi and directional control marks often inserted by RTL copy/paste.
 */
export function stripDirectionalMarks(value: string): string {
  return value.replace(DIRECTIONAL_MARKS_RE, '');
}

/**
 * Converts Arabic-Indic (٠-٩) and Extended Arabic-Indic/Persian (۰-۹) digits to ASCII 0-9.
 */
export function normalizeToAsciiDigits(value: string): string {
  return value.replace(NON_ASCII_DIGITS_RE, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) {
      return String(code - 0x0660);
    }
    return String(code - 0x06f0);
  });
}

/**
 * Converts ASCII digits 0-9 to Arabic-Indic digits ٠-٩ for Egyptian Arabic display.
 */
export function toArabicIndicDigits(value: string | number): string {
  return String(value).replace(ASCII_DIGITS_RE, (digit) =>
    String.fromCharCode(0x0660 + Number(digit))
  );
}

/**
 * Anchors a strict YYYY-MM-DD Gregorian calendar date at UTC noon so timezone
 * conversion never shifts the calendar day, avoiding 2-digit year 1900 quirks.
 */
export function isoToUtcNoonDate(iso: string): Date | null {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return null;
  }
  const [yearStr, monthStr, dayStr] = trimmed.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const day = parseInt(dayStr, 10);
  const noonUtc = new Date(Date.UTC(2000, month - 1, day, 12, 0, 0));
  noonUtc.setUTCFullYear(year);
  return noonUtc;
}

/**
 * Converts a Date instant into its Gregorian YYYY-MM-DD date in Africa/Cairo.
 */
export function dateToCairoIso(d: Date): string {
  return getCairoTodayDateString(d);
}

/**
 * Formats a strict YYYY-MM-DD date as DD/MM/YYYY using Arabic-Indic digits.
 */
export function formatIsoToArabicDmy(iso: string): string {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return '';
  }
  const [year, month, day] = trimmed.split('-');
  return toArabicIndicDigits(`${day}/${month}/${year}`);
}

/**
 * Formats a strict YYYY-MM-DD date as DD/MM/YYYY using Western digits.
 */
export function formatIsoToWesternDmy(iso: string): string {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return '';
  }
  const [year, month, day] = trimmed.split('-');
  return `${day}/${month}/${year}`;
}

/**
 * Formats a strict YYYY-MM-DD date as a full Egyptian Gregorian accessible label
 * in Africa/Cairo with Arabic-Indic digits (e.g. "الأربعاء، ٣٠ ديسمبر ٢٠٢٦").
 */
export function formatCairoFullAccessibleDate(iso: string): string {
  const noonUtc = isoToUtcNoonDate(iso);
  if (!noonUtc) {
    return '';
  }
  return cairoFullAccessibleFormatter.format(noonUtc);
}

/**
 * Formats the Gregorian month and year of a strict YYYY-MM-DD date in Egyptian Arabic
 * (e.g. "ديسمبر ٢٠٢٦").
 */
export function formatIsoMonthYearArabic(iso: string): string {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return '';
  }
  const [yearStr, monthStr] = trimmed.split('-');
  const monthIndex = parseInt(monthStr, 10) - 1;
  const monthName = EGYPTIAN_MONTHS_AR[monthIndex];
  if (!monthName) {
    return '';
  }
  return `${monthName} ${toArabicIndicDigits(yearStr)}`;
}

/**
 * Returns today's and tomorrow's Gregorian YYYY-MM-DD dates in Africa/Cairo.
 */
export function getCairoTodayAndTomorrow(now?: Date): { today: string; tomorrow: string } {
  const today = getCairoTodayDateString(now);
  const tomorrow = addCairoDays(today, 1);
  return { today, tomorrow };
}

/**
 * Checks whether a strict YYYY-MM-DD date falls within optional inclusive [min, max] bounds.
 * Empty/whitespace bounds are treated as unset; malformed non-empty bounds fail closed.
 */
export function isIsoWithinBounds(iso: string, opts?: DateBounds): boolean {
  const trimmed = iso.trim();
  if (!trimmed || !validateStrictCalendarDate(trimmed)) {
    return false;
  }
  const min = opts?.min?.trim();
  if (min) {
    if (!validateStrictCalendarDate(min) || trimmed < min) {
      return false;
    }
  }
  const max = opts?.max?.trim();
  if (max) {
    if (!validateStrictCalendarDate(max) || trimmed > max) {
      return false;
    }
  }
  return true;
}

/**
 * Strictly parses typed or pasted Arabic/Egyptian or ISO Gregorian dates into YYYY-MM-DD.
 * Never coerces partial inputs, missing parts, or impossible calendar dates.
 */
export function parseArabicDateInput(raw: string, opts?: DateBounds): ParsedArabicDate {
  const cleaned = normalizeToAsciiDigits(stripDirectionalMarks(raw)).trim();
  if (!cleaned) {
    return { status: 'empty', iso: '' };
  }

  // Allow harmless whitespace around separators (e.g. "٣٠ / ١٢ / ٢٠٢٦") without coercing missing parts.
  // Numeric mobile keyboards may not offer separators. Accept exactly DDMMYYYY.
  const compact = cleaned
    .replace(/^(\d{2})(\d{2})(\d{4})$/, '$1/$2/$3')
    .replace(/\s*([/.-])\s*/g, '$1');

  let yearStr = '';
  let monthStr = '';
  let dayStr = '';

  const isoMatch = compact.match(ISO_INPUT_RE);
  if (isoMatch) {
    yearStr = isoMatch[1];
    monthStr = isoMatch[3];
    dayStr = isoMatch[4];
  } else {
    const dmyMatch = compact.match(DMY_INPUT_RE);
    if (dmyMatch) {
      dayStr = dmyMatch[1];
      monthStr = dmyMatch[3];
      yearStr = dmyMatch[4];
    } else {
      return {
        status: 'invalid',
        iso: '',
        error: 'صيغة التاريخ غير مكتملة أو غير صحيحة. اكتب التاريخ بصيغة يوم/شهر/سنة مثل \u2066٢٥/١٢/٢٠٢٦\u2069.',
      };
    }
  }

  const iso = `${yearStr.padStart(4, '0')}-${monthStr.padStart(2, '0')}-${dayStr.padStart(2, '0')}`;
  if (!validateStrictCalendarDate(iso)) {
    return {
      status: 'invalid',
      iso: '',
      error: 'هذا التاريخ غير موجود في التقويم. اكتب تاريخًا صحيحًا بصيغة يوم/شهر/سنة مثل \u2066٢٥/١٢/٢٠٢٦\u2069.',
    };
  }

  const min = opts?.min?.trim();
  if (min && validateStrictCalendarDate(min) && iso < min) {
    return {
      status: 'out_of_bounds',
      iso,
      error: `التاريخ يجب ألا يكون قبل ${formatCairoFullAccessibleDate(min)} (${formatIsoToArabicDmy(min)}).`,
    };
  }

  const max = opts?.max?.trim();
  if (max && validateStrictCalendarDate(max) && iso > max) {
    return {
      status: 'out_of_bounds',
      iso,
      error: `التاريخ يجب ألا يكون بعد ${formatCairoFullAccessibleDate(max)} (${formatIsoToArabicDmy(max)}).`,
    };
  }

  return { status: 'valid', iso };
}

/**
 * Returns true when both endpoints are strict valid Gregorian dates and fromIso <= toIso.
 * Same-day ranges (fromIso === toIso) are inclusive and valid.
 */
export function isRangeOrdered(fromIso: string, toIso: string): boolean {
  const from = fromIso.trim();
  const to = toIso.trim();
  if (!validateStrictCalendarDate(from) || !validateStrictCalendarDate(to)) {
    return false;
  }
  return from <= to;
}

/**
 * Parses a draft date range pair (from/to). By default both empty returns 'empty';
 * set allowEmpty: false to require both dates. Single-ended drafts report the missing side.
 */
export function parseDateRangeDraft(
  fromRaw: string,
  toRaw: string,
  opts?: DateBounds & { allowEmpty?: boolean }
): ParsedDateRange {
  const allowEmpty = opts?.allowEmpty ?? true;
  const fromParsed = parseArabicDateInput(fromRaw, opts);
  const toParsed = parseArabicDateInput(toRaw, opts);

  if (fromParsed.status === 'empty' && toParsed.status === 'empty') {
    if (allowEmpty) {
      return { status: 'empty', fromIso: '', toIso: '' };
    }
    return {
      status: 'invalid',
      fromIso: '',
      toIso: '',
      error: 'يرجى تحديد تاريخ البداية وتاريخ النهاية.',
      fieldErrors: {
        from: 'يرجى تحديد تاريخ البداية.',
        to: 'يرجى تحديد تاريخ النهاية.',
      },
    };
  }

  const fieldErrors: { from?: string; to?: string } = {};
  let fromIso = '';
  let toIso = '';

  if (fromParsed.status === 'empty') {
    fieldErrors.from = 'يرجى تحديد تاريخ البداية.';
  } else if (fromParsed.status === 'invalid') {
    fieldErrors.from = fromParsed.error;
  } else if (fromParsed.status === 'out_of_bounds') {
    fromIso = fromParsed.iso;
    fieldErrors.from = fromParsed.error;
  } else {
    fromIso = fromParsed.iso;
  }

  if (toParsed.status === 'empty') {
    fieldErrors.to = 'يرجى تحديد تاريخ النهاية.';
  } else if (toParsed.status === 'invalid') {
    fieldErrors.to = toParsed.error;
  } else if (toParsed.status === 'out_of_bounds') {
    toIso = toParsed.iso;
    fieldErrors.to = toParsed.error;
  } else {
    toIso = toParsed.iso;
  }

  if (fieldErrors.from || fieldErrors.to) {
    return {
      status: 'invalid',
      fromIso,
      toIso,
      error: fieldErrors.from ?? fieldErrors.to ?? 'نطاق التاريخ غير صحيح.',
      fieldErrors,
    };
  }

  if (!isRangeOrdered(fromIso, toIso)) {
    const message = 'تاريخ البداية يجب ألا يكون بعد تاريخ النهاية.';
    return {
      status: 'invalid',
      fromIso,
      toIso,
      error: message,
      fieldErrors: {
        to: 'يجب أن يكون تاريخ النهاية مساويًا لتاريخ البداية أو بعده.',
      },
    };
  }

  return { status: 'valid', fromIso, toIso };
}

/**
 * Builds the Arabic screen-reader label for a calendar day button, including state flags.
 */
export function formatCairoAccessibleDayLabel(
  iso: string,
  flags?: AccessibleDayFlags
): string {
  const base = formatCairoFullAccessibleDate(iso);
  if (!base) {
    return '';
  }

  const parts = [base];
  if (flags?.today) {
    parts.push('اليوم');
  }
  if (flags?.rangeStart && flags?.rangeEnd) {
    parts.push('بداية ونهاية الفترة المختارة');
  } else if (flags?.rangeStart) {
    parts.push('بداية الفترة المختارة');
  } else if (flags?.rangeEnd) {
    parts.push('نهاية الفترة المختارة');
  } else if (flags?.rangeMiddle) {
    parts.push('ضمن الفترة المختارة');
  } else if (flags?.selected) {
    parts.push('محدد');
  }
  if (flags?.disabled) {
    parts.push('غير متاح');
  }

  return parts.join('، ');
}
