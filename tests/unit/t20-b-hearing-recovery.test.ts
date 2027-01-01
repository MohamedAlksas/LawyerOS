import { describe, expect, it } from 'vitest';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import {
  findSameDayScheduledDuplicates,
  formatDuplicateDatePreWarning,
  formatDuplicateDateSavedWarning,
  isHearingDateInFutureCairo,
  type DuplicateHearingCandidate,
} from '@/components/hearings/hearing-ui-types';
import { selectNextScheduledReminderRule } from '@/modules/reminders/reminder-outbox';
import { isFutureHearingDate } from '@/modules/scheduling/hearing-types';
import { cairoLocalToUtcMsStrict } from '../helpers/cairo-test-date';

describe('Task B Unit Tests: Cairo Future Dates, Reminder Rule Selection & Duplicate Warnings', () => {
  describe('isFutureHearingDate & isHearingDateInFutureCairo', () => {
    const boundaryCases = [
      {
        label: 'Cairo winter midnight -1s (2027-02-10T21:59:59Z -> Cairo 2027-02-10)',
        nowIso: '2027-02-10T21:59:59.000Z',
        expectedToday: '2027-02-10',
        past: '2027-02-09',
        today: '2027-02-10',
        future: '2027-02-11',
      },
      {
        label: 'Cairo winter midnight exact (2027-02-10T22:00:00Z -> Cairo 2027-02-11)',
        nowIso: '2027-02-10T22:00:00.000Z',
        expectedToday: '2027-02-11',
        past: '2027-02-10',
        today: '2027-02-11',
        future: '2027-02-12',
      },
      {
        label: 'UTC boundary (2027-02-10T23:30:00Z -> UTC Feb 10, Cairo Feb 11)',
        nowIso: '2027-02-10T23:30:00.000Z',
        expectedToday: '2027-02-11',
        past: '2027-02-10',
        today: '2027-02-11',
        future: '2027-02-12',
      },
      {
        label: 'Spring DST -1s (2027-04-29T21:59:59Z -> Cairo 2027-04-29)',
        nowIso: '2027-04-29T21:59:59.000Z',
        expectedToday: '2027-04-29',
        past: '2027-04-28',
        today: '2027-04-29',
        future: '2027-04-30',
      },
      {
        label: 'Spring DST start (2027-04-29T22:00:00Z -> Cairo 2027-04-30 UTC+3)',
        nowIso: '2027-04-29T22:00:00.000Z',
        expectedToday: '2027-04-30',
        past: '2027-04-29',
        today: '2027-04-30',
        future: '2027-05-01',
      },
      {
        label: 'Autumn DST end hour (2027-10-28T21:00:00Z -> Cairo 2027-10-28 23:00 EET)',
        nowIso: '2027-10-28T21:00:00.000Z',
        expectedToday: '2027-10-28',
        past: '2027-10-27',
        today: '2027-10-28',
        future: '2027-10-29',
      },
      {
        label: 'Autumn DST next day (2027-10-28T22:00:00Z -> Cairo 2027-10-29 00:00 EET)',
        nowIso: '2027-10-28T22:00:00.000Z',
        expectedToday: '2027-10-29',
        past: '2027-10-28',
        today: '2027-10-29',
        future: '2027-10-30',
      },
    ];

    it.each(boundaryCases)('$label', (c) => {
      const cairoToday = getCairoTodayDateString(new Date(c.nowIso));
      expect(cairoToday).toBe(c.expectedToday);

      expect(isFutureHearingDate(c.past, cairoToday)).toBe(false);
      expect(isFutureHearingDate(c.today, cairoToday)).toBe(false);
      expect(isFutureHearingDate(c.future, cairoToday)).toBe(true);

      expect(isHearingDateInFutureCairo(c.past, cairoToday)).toBe(false);
      expect(isHearingDateInFutureCairo(c.today, cairoToday)).toBe(false);
      expect(isHearingDateInFutureCairo(c.future, cairoToday)).toBe(true);
    });

    it('returns false when either date string is empty', () => {
      expect(isFutureHearingDate('', '2027-02-10')).toBe(false);
      expect(isFutureHearingDate('2027-02-11', '')).toBe(false);
      expect(isHearingDateInFutureCairo('', '2027-02-10')).toBe(false);
      expect(isHearingDateInFutureCairo('2027-02-11', '')).toBe(false);
    });
  });

  describe('selectNextScheduledReminderRule', () => {
    it('selects rule before due time, exact at due time (including with later 0d rule and allowElapsedFallback=false), and falls back after due time', () => {
      const rules = [
        { id: 'r-0d-10', dayOffset: 0, reminderTime: '10:00' },
        { id: 'r-0d-14', dayOffset: 0, reminderTime: '14:00' },
      ];
      const at10Ms = cairoLocalToUtcMsStrict('2027-02-10', '10:00');
      const at14Ms = cairoLocalToUtcMsStrict('2027-02-10', '14:00');

      const before = selectNextScheduledReminderRule(
        '2027-02-10',
        rules,
        new Date(cairoLocalToUtcMsStrict('2027-02-10', '09:00'))
      );
      expect(before?.rule.id).toBe('r-0d-10');
      expect(before?.instant.getTime()).toBe(at10Ms);

      const exactWithLaterRule = selectNextScheduledReminderRule(
        '2027-02-10',
        rules,
        new Date(at10Ms),
        { allowElapsedFallback: false }
      );
      expect(exactWithLaterRule?.rule.id).toBe('r-0d-10');
      expect(exactWithLaterRule?.instant.getTime()).toBe(at10Ms);

      const betweenRules = selectNextScheduledReminderRule(
        '2027-02-10',
        rules,
        new Date(cairoLocalToUtcMsStrict('2027-02-10', '11:00'))
      );
      expect(betweenRules?.rule.id).toBe('r-0d-14');
      expect(betweenRules?.instant.getTime()).toBe(at14Ms);

      const afterAllFallback = selectNextScheduledReminderRule(
        '2027-02-10',
        rules,
        new Date(cairoLocalToUtcMsStrict('2027-02-10', '16:00'))
      );
      expect(afterAllFallback?.rule.id).toBe('r-0d-14');
      expect(afterAllFallback?.instant.getTime()).toBe(at14Ms);

      const afterAllNoFallback = selectNextScheduledReminderRule(
        '2027-02-10',
        rules,
        new Date(cairoLocalToUtcMsStrict('2027-02-10', '16:00')),
        { allowElapsedFallback: false }
      );
      expect(afterAllNoFallback).toBeNull();
    });

    it('handles single 0d rule, empty rules, and spring/autumn Cairo DST transitions', () => {
      expect(selectNextScheduledReminderRule('2027-02-10', [], new Date('2027-02-10T07:00:00.000Z'))).toBeNull();

      const single0d = [{ id: 'only-0d', dayOffset: 0, reminderTime: '10:00' }];
      const springExactMs = cairoLocalToUtcMsStrict('2027-04-30', '10:00');
      const autumnExactMs = cairoLocalToUtcMsStrict('2027-10-29', '10:00');

      const springPick = selectNextScheduledReminderRule(
        '2027-04-30',
        single0d,
        new Date('2027-04-29T22:00:00.000Z'),
        { allowElapsedFallback: false }
      );
      expect(springPick?.instant.getTime()).toBe(springExactMs);

      const springAfterFallback = selectNextScheduledReminderRule(
        '2027-04-30',
        single0d,
        new Date(springExactMs + 3_600_000)
      );
      expect(springAfterFallback?.instant.getTime()).toBe(springExactMs);

      const autumnPick = selectNextScheduledReminderRule(
        '2027-10-29',
        single0d,
        new Date('2027-10-28T22:00:00.000Z'),
        { allowElapsedFallback: false }
      );
      expect(autumnPick?.instant.getTime()).toBe(autumnExactMs);

      const multiOffset = [
        { id: 'r-1d', dayOffset: 1, reminderTime: '09:00' },
        { id: 'r-0d', dayOffset: 0, reminderTime: '10:00' },
      ];
      const before1d = selectNextScheduledReminderRule(
        '2027-04-30',
        multiOffset,
        new Date(cairoLocalToUtcMsStrict('2027-04-29', '08:00'))
      );
      expect(before1d?.rule.id).toBe('r-1d');
      expect(before1d?.instant.getTime()).toBe(cairoLocalToUtcMsStrict('2027-04-29', '09:00'));

      const after1d = selectNextScheduledReminderRule(
        '2027-04-30',
        multiOffset,
        new Date(cairoLocalToUtcMsStrict('2027-04-29', '09:00') + 1)
      );
      expect(after1d?.rule.id).toBe('r-0d');
      expect(after1d?.instant.getTime()).toBe(springExactMs);
    });
  });

  describe('duplicate hearing helpers & warning formatters', () => {
    const candidates: DuplicateHearingCandidate[] = [
      { id: 'h-active-1', proceedingId: 'p-1', hearingDate: '2027-05-10', hearingTime: '09:30', status: 'SCHEDULED' },
      { id: 'h-active-2', proceedingId: 'p-1', hearingDate: '2027-05-10', hearingTime: null, status: 'SCHEDULED' },
      { id: 'h-active-3', proceedingId: 'p-1', hearingDate: '2027-05-10', hearingTime: '12:00', status: 'SCHEDULED' },
      { id: 'h-other-proc', proceedingId: 'p-2', hearingDate: '2027-05-10', hearingTime: '10:00', status: 'SCHEDULED' },
      { id: 'h-cancelled', proceedingId: 'p-1', hearingDate: '2027-05-10', hearingTime: '10:00', status: 'CANCELLED' },
      { id: 'h-completed', proceedingId: 'p-1', hearingDate: '2027-05-10', hearingTime: '10:00', status: 'COMPLETED' },
      { id: 'h-rescheduled', proceedingId: 'p-1', hearingDate: '2027-05-10', hearingTime: '10:00', status: 'RESCHEDULED' },
    ];

    it('matches only same-proceeding SCHEDULED hearings and respects excludeHearingId', () => {
      expect(findSameDayScheduledDuplicates(candidates, { proceedingId: 'p-1', targetDate: '' })).toEqual([]);
      expect(findSameDayScheduledDuplicates(candidates, { proceedingId: 'p-1', targetDate: '2027-02-30' })).toEqual([]);

      const allMatches = findSameDayScheduledDuplicates(candidates, {
        proceedingId: 'p-1',
        targetDate: '2027-05-10',
      });
      expect(allMatches.map((h) => h.id)).toEqual(['h-active-1', 'h-active-2', 'h-active-3']);

      const selfExcluded = findSameDayScheduledDuplicates(candidates, {
        proceedingId: 'p-1',
        targetDate: '2027-05-10',
        excludeHearingId: 'h-active-1',
      });
      expect(selfExcluded.map((h) => h.id)).toEqual(['h-active-2', 'h-active-3']);

      const otherProc = findSameDayScheduledDuplicates(candidates, {
        proceedingId: 'p-2',
        targetDate: '2027-05-10',
      });
      expect(otherProc.map((h) => h.id)).toEqual(['h-other-proc']);
    });

    it('formats deliberate pre-save warnings and preserves exact saved success substrings', () => {
      const oneWithTime = formatDuplicateDatePreWarning('2027-05-10', [candidates[0]]);
      expect(oneWithTime).toContain('تنبيه:');
      expect(oneWithTime).toContain('مقصوداً');
      expect(oneWithTime).toContain('9:30 ص');

      const oneNoTime = formatDuplicateDatePreWarning('2027-05-10', [candidates[1]]);
      expect(oneNoTime).toContain('مقصوداً');
      expect(oneNoTime).not.toContain('()');

      const two = formatDuplicateDatePreWarning('2027-05-10', [candidates[0], candidates[1]]);
      expect(two).toContain('جلستان مجدولتان أخريان');
      expect(two).toContain('مقصوداً');

      const three = formatDuplicateDatePreWarning('2027-05-10', candidates.slice(0, 3));
      expect(three).toContain('3 جلسات مجدولة أخرى');
      expect(three).toContain('مقصوداً');

      expect(formatDuplicateDateSavedWarning('2027-05-10', 'schedule')).toContain('تمت جدولة الجلسة بنجاح');
      expect(formatDuplicateDateSavedWarning('2027-05-10', 'reschedule')).toContain('تم تعديل موعد الجلسة بنجاح');
      expect(formatDuplicateDateSavedWarning('2027-05-10', 'nextHearing')).toContain('تم حفظ النتيجة والجلسة القادمة بنجاح');
    });
  });
});