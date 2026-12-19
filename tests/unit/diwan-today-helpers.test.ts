import { describe, it, expect } from 'vitest';
import {
  buildConsolidatedTodayAlerts,
  buildSaturdayMonthGrid,
  getCairoNowParts,
  parseHearingTimeMinutes,
  selectFeaturedHearing,
} from '@/components/productivity/diwan-today-helpers';

describe('diwan-today-helpers', () => {
  it('parseHearingTimeMinutes parses valid 24h times and rejects invalid values', () => {
    expect(parseHearingTimeMinutes('09:00')).toBe(540);
    expect(parseHearingTimeMinutes('13:45:00')).toBe(825);
    expect(parseHearingTimeMinutes(null)).toBeNull();
    expect(parseHearingTimeMinutes('25:00')).toBeNull();
    expect(parseHearingTimeMinutes('unknown')).toBeNull();
  });

  it('selectFeaturedHearing picks earliest upcoming hearing and excludes it from remaining', () => {
    const hearings = [
      { id: 'h1', hearingTime: '08:30' },
      { id: 'h2', hearingTime: '11:30' },
      { id: 'h3', hearingTime: '09:45' },
    ];
    const result = selectFeaturedHearing(hearings, 9 * 60);
    expect(result.featured?.id).toBe('h3');
    expect(result.remaining.map((h) => h.id)).toEqual(['h1', 'h2']);
  });

  it('selectFeaturedHearing returns null featured when all timed hearings are in the past or unparseable', () => {
    const hearings = [
      { id: 'h1', hearingTime: '08:30' },
      { id: 'h2', hearingTime: null },
    ];
    const result = selectFeaturedHearing(hearings, 14 * 60);
    expect(result.featured).toBeNull();
    expect(result.remaining.map((h) => h.id)).toEqual(['h1', 'h2']);
  });

  it('buildSaturdayMonthGrid starts on Saturday and ends on Friday with accurate inMonth flags', () => {
    // December 2026: 2026-12-01 is Tuesday -> leading Sat 28, Sun 29, Mon 30 (Nov)
    const grid = buildSaturdayMonthGrid('2026-12-20');
    expect(grid.monthStart).toBe('2026-12-01');
    expect(grid.monthEnd).toBe('2026-12-31');
    expect(grid.days.length % 7).toBe(0);
    expect(grid.days[0]).toEqual({ date: '2026-11-28', dayNumber: 28, inMonth: false });
    expect(grid.days[3]).toEqual({ date: '2026-12-01', dayNumber: 1, inMonth: true });
    expect(grid.days[grid.days.length - 1]).toEqual({
      date: '2027-01-01',
      dayNumber: 1,
      inMonth: false,
    });
  });

  describe('R01 — selectFeaturedHearing & getCairoNowParts', () => {
    it('picks 11:30 upcoming over 00:01 past at 09:00 Cairo', () => {
      const hearings = [
        { id: 'h-past', hearingTime: '00:01', hearingDate: '2026-12-19', status: 'SCHEDULED' },
        { id: 'h-next', hearingTime: '11:30', hearingDate: '2026-12-19', status: 'SCHEDULED' },
      ];
      const result = selectFeaturedHearing(hearings, {
        loadedCairoDate: '2026-12-19',
        currentCairoDate: '2026-12-19',
        currentCairoMinutes: 9 * 60,
      });
      expect(result.isStaleDate).toBe(false);
      expect(result.featured?.id).toBe('h-next');
      expect(result.remaining.map((h) => h.id)).toEqual(['h-past']);
    });

    it('returns null featured when all hearings are past, only untimed, or empty', () => {
      const allPast = selectFeaturedHearing(
        [{ id: 'h1', hearingTime: '00:01', hearingDate: '2026-12-19', status: 'SCHEDULED' }],
        { loadedCairoDate: '2026-12-19', currentCairoDate: '2026-12-19', currentCairoMinutes: 23 * 60 + 59 },
      );
      expect(allPast.featured).toBeNull();
      expect(allPast.isStaleDate).toBe(false);
      expect(allPast.remaining.map((h) => h.id)).toEqual(['h1']);

      const onlyUntimed = selectFeaturedHearing(
        [{ id: 'h2', hearingTime: null, hearingDate: '2026-12-19', status: 'SCHEDULED' }],
        { loadedCairoDate: '2026-12-19', currentCairoDate: '2026-12-19', currentCairoMinutes: 9 * 60 },
      );
      expect(onlyUntimed.featured).toBeNull();
      expect(onlyUntimed.remaining.map((h) => h.id)).toEqual(['h2']);

      const empty = selectFeaturedHearing([], {
        loadedCairoDate: '2026-12-19',
        currentCairoDate: '2026-12-19',
        currentCairoMinutes: 9 * 60,
      });
      expect(empty.featured).toBeNull();
      expect(empty.remaining).toEqual([]);
      expect(empty.isStaleDate).toBe(false);
    });

    it('suppresses featured hearing and flags isStaleDate on Cairo midnight rollover and month/year rollover', () => {
      const hearings = [
        { id: 'h-0001', hearingTime: '00:01', hearingDate: '2026-12-19', status: 'SCHEDULED' },
        { id: 'h-1130', hearingTime: '11:30', hearingDate: '2026-12-19', status: 'SCHEDULED' },
      ];
      const midnightRollover = selectFeaturedHearing(hearings, {
        loadedCairoDate: '2026-12-19',
        currentCairoDate: '2026-12-20',
        currentCairoMinutes: 0,
      });
      expect(midnightRollover.isStaleDate).toBe(true);
      expect(midnightRollover.featured).toBeNull();
      expect(midnightRollover.remaining.map((h) => h.id)).toEqual(['h-0001', 'h-1130']);

      const yearRollover = selectFeaturedHearing(
        [{ id: 'h-ny', hearingTime: '10:00', hearingDate: '2026-12-31', status: 'SCHEDULED' }],
        {
          loadedCairoDate: '2026-12-31',
          currentCairoDate: '2027-01-01',
          currentCairoMinutes: 5,
        },
      );
      expect(yearRollover.isStaleDate).toBe(true);
      expect(yearRollover.featured).toBeNull();
    });

    it('excludes non-SCHEDULED hearings from featured selection', () => {
      const hearings = [
        { id: 'h-done', hearingTime: '10:00', hearingDate: '2026-12-19', status: 'COMPLETED' },
        { id: 'h-cancel', hearingTime: '10:30', hearingDate: '2026-12-19', status: 'CANCELLED' },
        { id: 'h-sched', hearingTime: '11:00', hearingDate: '2026-12-19', status: 'SCHEDULED' },
      ];
      const result = selectFeaturedHearing(hearings, {
        loadedCairoDate: '2026-12-19',
        currentCairoDate: '2026-12-19',
        currentCairoMinutes: 9 * 60,
      });
      expect(result.featured?.id).toBe('h-sched');
      expect(result.remaining.map((h) => h.id)).toEqual(['h-done', 'h-cancel']);
    });

    it('getCairoNowParts computes Cairo date and minutes accurately across Cairo DST transitions', () => {
      // Spring DST in Cairo (last Friday of April 2026: 2026-04-24 00:00 EET -> 01:00 EEST)
      const springBefore = new Date('2026-04-23T21:59:00Z'); // 23:59 EET (UTC+2)
      expect(getCairoNowParts(springBefore)).toEqual({ date: '2026-04-23', minutes: 23 * 60 + 59 });

      const springAfter = new Date('2026-04-23T22:01:00Z'); // 01:01 EEST (UTC+3) on 2026-04-24
      expect(getCairoNowParts(springAfter)).toEqual({ date: '2026-04-24', minutes: 1 * 60 + 1 });

      // Fall DST in Cairo (last Thursday of October 2026: 2026-10-29 23:59 EEST -> 23:00 EET)
      const fallBefore = new Date('2026-10-29T20:30:00Z'); // 23:30 EEST (UTC+3)
      expect(getCairoNowParts(fallBefore)).toEqual({ date: '2026-10-29', minutes: 23 * 60 + 30 });

      const fallAfter = new Date('2026-10-29T22:15:00Z'); // 00:15 EET (UTC+2) on 2026-10-30
      expect(getCairoNowParts(fallAfter)).toEqual({ date: '2026-10-30', minutes: 15 });
    });
  });

  describe('V01 — buildConsolidatedTodayAlerts', () => {
    it('returns empty collections when there are no conflicts or notes', () => {
      const result = buildConsolidatedTodayAlerts(
        { sameDayCourtConflicts: [] },
        { notes: [], alertItems: [] },
      );
      expect(result.conflictAlerts).toEqual([]);
      expect(result.summaryItems).toEqual([]);
      expect(result.extraNotes).toEqual([]);
    });

    it('deduplicates identical court conflict and suppresses generic CONFLICT summary item', () => {
      const result = buildConsolidatedTodayAlerts(
        {
          sameDayCourtConflicts: [
            {
              date: '2026-12-19',
              hearingIds: ['h1', 'h2'],
              courtIds: ['c2', 'c1'],
              courtNames: ['محكمة ب', 'محكمة أ'],
              message: 'تنبيه تعارض جلسات في نفس اليوم أمام أكثر من محكمة: محكمة أ، محكمة ب.',
            },
            {
              date: '2026-12-19',
              hearingIds: ['h1', 'h2'],
              courtIds: ['c1', 'c2'],
              courtNames: ['محكمة أ', 'محكمة ب'],
              message: 'تنبيه تعارض جلسات في نفس اليوم أمام أكثر من محكمة: محكمة أ، محكمة ب.',
            },
          ],
        },
        {
          notes: ['تنبيه: يوجد تعارض جلسات في نفس اليوم أمام محاكم متعددة.'],
          alertItems: [
            {
              key: 'conflict:2026-12-19',
              kind: 'CONFLICT',
              severity: 'warning',
              count: 1,
              message: 'تنبيه: يوجد تعارض جلسات في نفس اليوم أمام محاكم متعددة.',
              href: '/today',
            },
            {
              key: 'draft_deadlines:2026-12-19',
              kind: 'DRAFT_DEADLINES',
              severity: 'warning',
              count: 2,
              message: 'يوجد 2 موعداً قانونياً في حالة مسودة.',
              href: '/deadlines',
            },
          ],
        },
      );

      expect(result.conflictAlerts).toHaveLength(1);
      expect(result.conflictAlerts[0].courtIds).toEqual(['c1', 'c2']);
      expect(result.summaryItems.map((i) => i.kind)).toEqual(['DRAFT_DEADLINES']);
      expect(result.summaryItems[0].count).toBe(2);
      expect(result.summaryItems[0].href).toBe('/deadlines');
    });

    it('preserves multiple distinct conflicts and unrelated notes', () => {
      const result = buildConsolidatedTodayAlerts(
        {
          sameDayCourtConflicts: [
            {
              date: '2026-12-19',
              hearingIds: ['h1', 'h2'],
              courtIds: ['c1', 'c2'],
              courtNames: ['محكمة أ', 'محكمة ب'],
              message: 'تعارض 1',
            },
            {
              date: '2026-12-19',
              hearingIds: ['h3', 'h4'],
              courtIds: ['c3', 'c4'],
              courtNames: ['محكمة ج', 'محكمة د'],
              message: 'تعارض 2',
            },
          ],
        },
        {
          notes: ['تنبيه: يوجد تعارض جلسات في نفس اليوم أمام محاكم متعددة.', 'ملاحظة تشغيلية مستقلة'],
        },
      );

      expect(result.conflictAlerts).toHaveLength(2);
      expect(result.extraNotes).toEqual(['ملاحظة تشغيلية مستقلة']);
    });
  });
});
