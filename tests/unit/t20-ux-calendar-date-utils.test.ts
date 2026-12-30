import { describe, expect, it } from 'vitest';
import {
  EGYPTIAN_MONTHS_AR,
  EGYPTIAN_WEEKDAYS_SHORT_SAT_FIRST,
  addCairoDays,
  dateToCairoIso,
  formatCairoAccessibleDayLabel,
  formatCairoFullAccessibleDate,
  formatIsoMonthYearArabic,
  formatIsoToArabicDmy,
  formatIsoToWesternDmy,
  getCairoTodayAndTomorrow,
  isIsoWithinBounds,
  isRangeOrdered,
  isoToUtcNoonDate,
  normalizeToAsciiDigits,
  parseArabicDateInput,
  parseDateRangeDraft,
  stripDirectionalMarks,
  toArabicIndicDigits,
} from '../../src/lib/arabic-date-input';

describe('arabic-date-input utilities', () => {
  it('exports Egyptian Arabic months and Saturday-first weekday headers', () => {
    expect(EGYPTIAN_MONTHS_AR).toEqual([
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
    ]);
    expect(EGYPTIAN_WEEKDAYS_SHORT_SAT_FIRST).toEqual([
      'سبت',
      'أحد',
      'اثن',
      'ثلاث',
      'أرب',
      'خميس',
      'جمعة',
    ]);
  });

  it('normalizes Arabic-Indic/Persian digits, converts back to Arabic-Indic, and strips directional marks', () => {
    expect(normalizeToAsciiDigits('٠١٢٣٤٥٦٧٨٩')).toBe('0123456789');
    expect(normalizeToAsciiDigits('۰۱۲۳۴۵۶۷۸۹')).toBe('0123456789');
    expect(normalizeToAsciiDigits('٢٥/١٢/٢٠٢٦')).toBe('25/12/2026');
    expect(toArabicIndicDigits('2026-12-30')).toBe('٢٠٢٦-١٢-٣٠');
    expect(toArabicIndicDigits(2026)).toBe('٢٠٢٦');
    expect(
      stripDirectionalMarks('\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u061c25/12/2026')
    ).toBe('25/12/2026');
  });

  it('parses Arabic-Indic, Persian, Western, ISO, single-digit, directional-mark, and spaced-separator inputs', () => {
    expect(parseArabicDateInput('٢٥/١٢/٢٠٢٦')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('۲۵/۱۲/۲۰۲۶')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('25/12/2026')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('25-12-2026')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('25.12.2026')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('2026-12-25')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('2026/12/25')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('2026.12.25')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('٢٠٢٦-١٢-٢٥')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('\u200f٢٥/١٢/٢٠٢٦\u200e')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('\u20662026-12-25\u2069')).toEqual({ status: 'valid', iso: '2026-12-25' });
    expect(parseArabicDateInput('5/3/2026')).toEqual({ status: 'valid', iso: '2026-03-05' });
    expect(parseArabicDateInput('٥/٣/٢٠٢٦')).toEqual({ status: 'valid', iso: '2026-03-05' });
    expect(parseArabicDateInput('٣٠ / ١٢ / ٢٠٢٦')).toEqual({ status: 'valid', iso: '2026-12-30' });
  });

  it('allows eight keypad digits only as a complete, valid, bounded DDMMYYYY', () => {
    for (const raw of ['25122026', '٢٥١٢٢٠٢٦', '۲۵۱۲۲۰۲۶', '٢5۱٢2026']) {
      expect(parseArabicDateInput(raw)).toEqual({ status: 'valid', iso: '2026-12-25' });
    }
    for (const raw of ['2512202', '251220260', '31022026', '29022025', '20261225']) {
      expect(parseArabicDateInput(raw).status).toBe('invalid');
    }
    expect(parseArabicDateInput('29022024', { max: '2024-02-28' }).status).toBe('out_of_bounds');
  });

  it('returns empty for empty, whitespace, or directional-mark-only inputs', () => {
    expect(parseArabicDateInput('')).toEqual({ status: 'empty', iso: '' });
    expect(parseArabicDateInput('   \t  ')).toEqual({ status: 'empty', iso: '' });
    expect(parseArabicDateInput('\u200f \u200e')).toEqual({ status: 'empty', iso: '' });
  });

  it('handles Gregorian leap-year rules strictly', () => {
    expect(parseArabicDateInput('2024-02-29')).toEqual({ status: 'valid', iso: '2024-02-29' });
    expect(parseArabicDateInput('29/02/2028')).toEqual({ status: 'valid', iso: '2028-02-29' });
    expect(parseArabicDateInput('2000-02-29')).toEqual({ status: 'valid', iso: '2000-02-29' });

    for (const invalidLeap of ['2025-02-29', '29/02/2026', '1900-02-29']) {
      const res = parseArabicDateInput(invalidLeap);
      expect(res.status).toBe('invalid');
      expect(res.iso).toBe('');
      if (res.status === 'invalid') {
        expect(res.error).toContain('٢٥/١٢/٢٠٢٦');
      }
    }
  });

  it('rejects impossible calendar dates, partial inputs, mixed separators, timestamps, and garbage', () => {
    const invalidInputs = [
      '31/02/2026',
      '31/04/2026',
      '15/13/2026',
      '00/05/2026',
      '2026-00-01',
      '30/12',
      '30/12/26',
      '2026-12',
      '25/12-2026',
      '2026-12/25',
      '2026-12-25T10:00:00Z',
      '30 12 2026',
      'غير تاريخ',
      '2026/12/25/1',
      '01/01/0999',
    ];

    for (const raw of invalidInputs) {
      const res = parseArabicDateInput(raw);
      expect(res.status, `Expected invalid for ${raw}`).toBe('invalid');
      expect(res.iso).toBe('');
      if (res.status === 'invalid') {
        expect(res.error).toContain('يوم/شهر/سنة');
        expect(res.error).toContain('٢٥/١٢/٢٠٢٦');
      }
    }
  });

  it('enforces inclusive min/max bounds and preserves iso on out_of_bounds', () => {
    const bounds = { min: '2026-01-10', max: '2026-01-20' };

    expect(parseArabicDateInput('10/01/2026', bounds)).toEqual({ status: 'valid', iso: '2026-01-10' });
    expect(parseArabicDateInput('20/01/2026', bounds)).toEqual({ status: 'valid', iso: '2026-01-20' });
    expect(isIsoWithinBounds('2026-01-10', bounds)).toBe(true);
    expect(isIsoWithinBounds('2026-01-20', bounds)).toBe(true);
    expect(isIsoWithinBounds('2026-01-09', bounds)).toBe(false);
    expect(isIsoWithinBounds('2026-01-21', bounds)).toBe(false);
    expect(isIsoWithinBounds('2026-02-31', bounds)).toBe(false);
    expect(isIsoWithinBounds('2026-01-15', { min: 'not-a-date' })).toBe(false);

    const beforeMin = parseArabicDateInput('09/01/2026', bounds);
    expect(beforeMin.status).toBe('out_of_bounds');
    expect(beforeMin.iso).toBe('2026-01-09');
    if (beforeMin.status === 'out_of_bounds') {
      expect(beforeMin.error).toContain('١٠/٠١/٢٠٢٦');
    }

    const afterMax = parseArabicDateInput('21/01/2026', bounds);
    expect(afterMax.status).toBe('out_of_bounds');
    expect(afterMax.iso).toBe('2026-01-21');
    if (afterMax.status === 'out_of_bounds') {
      expect(afterMax.error).toContain('٢٠/٠١/٢٠٢٦');
    }

    // Impossible date remains invalid even when bounds are supplied.
    expect(parseArabicDateInput('31/04/2026', { min: '2026-05-01' }).status).toBe('invalid');
  });

  it('formats Arabic/Western DMY, month-year, and full accessible Cairo dates cleanly', () => {
    expect(formatIsoToArabicDmy('2026-12-30')).toBe('٣٠/١٢/٢٠٢٦');
    expect(formatIsoToArabicDmy('2026-03-05')).toBe('٠٥/٠٣/٢٠٢٦');
    expect(formatIsoToArabicDmy('')).toBe('');
    expect(formatIsoToArabicDmy('2026-02-29')).toBe('');

    expect(formatIsoToWesternDmy('2026-12-30')).toBe('30/12/2026');
    expect(formatIsoToWesternDmy('2026-03-05')).toBe('05/03/2026');
    expect(formatIsoToWesternDmy('')).toBe('');
    expect(formatIsoToWesternDmy('invalid')).toBe('');

    expect(formatIsoMonthYearArabic('2026-12-30')).toBe('ديسمبر ٢٠٢٦');
    expect(formatIsoMonthYearArabic('2026-01-01')).toBe('يناير ٢٠٢٦');
    expect(formatIsoMonthYearArabic('2026-13-01')).toBe('');

    expect(formatCairoFullAccessibleDate('2026-12-30')).toBe('الأربعاء، ٣٠ ديسمبر ٢٠٢٦');
    expect(formatCairoFullAccessibleDate('')).toBe('');
    expect(formatCairoFullAccessibleDate('2026-02-30')).toBe('');
  });

  it('handles month/year rollover, Cairo midnight boundaries (EET/EEST), and DST dates', () => {
    expect(addCairoDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addCairoDays('2026-01-31', 1)).toBe('2026-02-01');

    // Winter EET (UTC+2)
    expect(dateToCairoIso(new Date('2026-12-30T21:59:59Z'))).toBe('2026-12-30');
    expect(dateToCairoIso(new Date('2026-12-30T22:00:00Z'))).toBe('2026-12-31');
    expect(getCairoTodayAndTomorrow(new Date('2026-12-31T21:59:59Z'))).toEqual({
      today: '2026-12-31',
      tomorrow: '2027-01-01',
    });
    expect(getCairoTodayAndTomorrow(new Date('2026-12-31T22:00:00Z'))).toEqual({
      today: '2027-01-01',
      tomorrow: '2027-01-02',
    });

    // Summer EEST (UTC+3)
    expect(dateToCairoIso(new Date('2026-07-15T20:59:59Z'))).toBe('2026-07-15');
    expect(dateToCairoIso(new Date('2026-07-15T21:00:00Z'))).toBe('2026-07-16');

    // Egypt 2026 DST spring-forward (last Friday of April: 2026-04-24)
    expect(dateToCairoIso(new Date('2026-04-23T21:59:59Z'))).toBe('2026-04-23');
    expect(dateToCairoIso(new Date('2026-04-23T22:00:00Z'))).toBe('2026-04-24');
    expect(dateToCairoIso(new Date('2026-04-24T20:59:59Z'))).toBe('2026-04-24');
    expect(dateToCairoIso(new Date('2026-04-24T21:00:00Z'))).toBe('2026-04-25');
    expect(addCairoDays('2026-04-23', 1)).toBe('2026-04-24');
    expect(addCairoDays('2026-04-24', 1)).toBe('2026-04-25');

    // Egypt 2026 DST fall-back (last Thursday of October: 2026-10-29)
    expect(dateToCairoIso(new Date('2026-10-29T20:59:59Z'))).toBe('2026-10-29');
    expect(dateToCairoIso(new Date('2026-10-29T21:30:00Z'))).toBe('2026-10-29');
    expect(dateToCairoIso(new Date('2026-10-29T21:59:59Z'))).toBe('2026-10-29');
    expect(dateToCairoIso(new Date('2026-10-29T22:00:00Z'))).toBe('2026-10-30');
    expect(addCairoDays('2026-10-29', 1)).toBe('2026-10-30');
    expect(addCairoDays('2026-10-30', 1)).toBe('2026-10-31');
  });

  it('keeps UTC-noon dates and Intl formatting invariant across opposite timezones', () => {
    const samples = ['2026-12-30', '2026-01-01', '2024-02-29', '1900-01-01'];
    const zones = ['America/New_York', 'Asia/Tokyo', 'Africa/Cairo'];

    for (const iso of samples) {
      const noon = isoToUtcNoonDate(iso);
      expect(noon).not.toBeNull();
      const formattedByZone = zones.map((timeZone) => {
        const parts = new Intl.DateTimeFormat('en-US', {
          timeZone,
          calendar: 'gregory',
          numberingSystem: 'latn',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).formatToParts(noon!);
        const y = parts.find((p) => p.type === 'year')?.value;
        const m = parts.find((p) => p.type === 'month')?.value;
        const d = parts.find((p) => p.type === 'day')?.value;
        return `${y}-${m}-${d}`;
      });
      expect(formattedByZone).toEqual([iso, iso, iso]);
    }

    expect(isoToUtcNoonDate('2026-02-29')).toBeNull();

    const originalTz = process.env.TZ;
    try {
      const outputs = zones.map((tz) => {
        process.env.TZ = tz;
        return {
          full: formatCairoFullAccessibleDate('2026-12-30'),
          dmy: formatIsoToArabicDmy('2026-12-30'),
          monthYear: formatIsoMonthYearArabic('2026-12-30'),
          today: dateToCairoIso(new Date('2026-12-30T22:30:00Z')),
        };
      });
      expect(outputs).toEqual([
        {
          full: 'الأربعاء، ٣٠ ديسمبر ٢٠٢٦',
          dmy: '٣٠/١٢/٢٠٢٦',
          monthYear: 'ديسمبر ٢٠٢٦',
          today: '2026-12-31',
        },
        {
          full: 'الأربعاء، ٣٠ ديسمبر ٢٠٢٦',
          dmy: '٣٠/١٢/٢٠٢٦',
          monthYear: 'ديسمبر ٢٠٢٦',
          today: '2026-12-31',
        },
        {
          full: 'الأربعاء، ٣٠ ديسمبر ٢٠٢٦',
          dmy: '٣٠/١٢/٢٠٢٦',
          monthYear: 'ديسمبر ٢٠٢٦',
          today: '2026-12-31',
        },
      ]);
    } finally {
      if (originalTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTz;
      }
    }
  });

  it('validates ordered, same-day, reversed, empty, single-ended, and out-of-bounds date ranges', () => {
    expect(isRangeOrdered('2026-05-01', '2026-05-10')).toBe(true);
    expect(isRangeOrdered('2026-05-10', '2026-05-10')).toBe(true);
    expect(isRangeOrdered('2026-05-11', '2026-05-10')).toBe(false);
    expect(isRangeOrdered('2026-02-29', '2026-05-10')).toBe(false);

    expect(parseDateRangeDraft('', '')).toEqual({ status: 'empty', fromIso: '', toIso: '' });
    expect(parseDateRangeDraft('', '', { allowEmpty: false }).status).toBe('invalid');

    expect(parseDateRangeDraft('01/05/2026', '١٠/٠٥/٢٠٢٦')).toEqual({
      status: 'valid',
      fromIso: '2026-05-01',
      toIso: '2026-05-10',
    });
    expect(parseDateRangeDraft('10/05/2026', '10/05/2026')).toEqual({
      status: 'valid',
      fromIso: '2026-05-10',
      toIso: '2026-05-10',
    });

    const reversed = parseDateRangeDraft('11/05/2026', '10/05/2026');
    expect(reversed.status).toBe('invalid');
    if (reversed.status === 'invalid') {
      expect(reversed.fromIso).toBe('2026-05-11');
      expect(reversed.toIso).toBe('2026-05-10');
      expect(reversed.fieldErrors.to).toBeTruthy();
    }

    const singleEnded = parseDateRangeDraft('01/05/2026', '');
    expect(singleEnded.status).toBe('invalid');
    if (singleEnded.status === 'invalid') {
      expect(singleEnded.fromIso).toBe('2026-05-01');
      expect(singleEnded.toIso).toBe('');
      expect(singleEnded.fieldErrors.to).toBeTruthy();
    }

    const outOfBounds = parseDateRangeDraft('01/05/2026', '20/05/2026', {
      min: '2026-05-05',
      max: '2026-05-15',
    });
    expect(outOfBounds.status).toBe('invalid');
    if (outOfBounds.status === 'invalid') {
      expect(outOfBounds.fromIso).toBe('2026-05-01');
      expect(outOfBounds.toIso).toBe('2026-05-20');
      expect(outOfBounds.fieldErrors.from).toContain('٠٥/٠٥/٢٠٢٦');
      expect(outOfBounds.fieldErrors.to).toContain('١٥/٠٥/٢٠٢٦');
    }
  });

  it('builds readable screen-reader day labels with state flags', () => {
    expect(formatCairoAccessibleDayLabel('2026-12-30')).toBe('الأربعاء، ٣٠ ديسمبر ٢٠٢٦');
    expect(formatCairoAccessibleDayLabel('2026-12-30', { today: true, selected: true })).toBe(
      'الأربعاء، ٣٠ ديسمبر ٢٠٢٦، اليوم، محدد'
    );
    expect(formatCairoAccessibleDayLabel('2026-12-30', { rangeStart: true, rangeEnd: true })).toBe(
      'الأربعاء، ٣٠ ديسمبر ٢٠٢٦، بداية ونهاية الفترة المختارة'
    );
    expect(formatCairoAccessibleDayLabel('2026-12-30', { rangeStart: true })).toBe(
      'الأربعاء، ٣٠ ديسمبر ٢٠٢٦، بداية الفترة المختارة'
    );
    expect(formatCairoAccessibleDayLabel('2026-12-30', { rangeMiddle: true })).toBe(
      'الأربعاء، ٣٠ ديسمبر ٢٠٢٦، ضمن الفترة المختارة'
    );
    expect(formatCairoAccessibleDayLabel('2026-12-30', { rangeEnd: true, disabled: true })).toBe(
      'الأربعاء، ٣٠ ديسمبر ٢٠٢٦، نهاية الفترة المختارة، غير متاح'
    );
    expect(formatCairoAccessibleDayLabel('invalid')).toBe('');
  });
});
