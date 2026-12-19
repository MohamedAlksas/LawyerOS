import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { randomUUID } from 'node:crypto';
import { cairoLocalToUtcMsStrict } from '../helpers/cairo-test-date';
import { createDedicatedTestDatabase, createValidatedTestPool } from '../helpers/test-db';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import {
  buildConsolidatedTodayAlerts,
  buildSaturdayMonthGrid,
  formatCairoShortDateArabic,
  getCairoNowParts,
  parseHearingTimeMinutes,
  selectFeaturedHearing,
} from '@/components/productivity/diwan-today-helpers';
import { TodayView } from '@/components/productivity/today-view';
import type {
  AgendaHearingItemDTO,
  TodayOverviewDTO,
} from '@/modules/productivity/productivity-types';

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

  describe('formatCairoShortDateArabic', () => {
    it('formats valid Cairo YYYY-MM-DD dates in short Arabic form and falls back safely', () => {
      expect(formatCairoShortDateArabic('2026-12-19')).toBe('١٩ ديسمبر ٢٠٢٦');
      expect(formatCairoShortDateArabic('2027-01-01')).toBe('١ يناير ٢٠٢٧');
      expect(formatCairoShortDateArabic('not-a-date')).toBe('not-a-date');
    });
  });

  describe('Deterministic React SSR Matrix (TodayView renderToString)', () => {
    function makeHearing(
      id: string,
      matterId: string,
      hearingDate: string,
      hearingTime: string | null,
      status: AgendaHearingItemDTO['status'] = 'SCHEDULED',
    ): AgendaHearingItemDTO {
      return {
        itemType: 'HEARING',
        id,
        matterId,
        matterFileCode: `LO-2026-${id}`,
        matterTitle: `دعوى ${id}`,
        clientNames: [`موكل ${id}`],
        paperLocationName: 'خزانة أ',
        proceedingId: `proc-${id}`,
        proceedingLabel: `2026/${id}`,
        courtId: `court-${id}`,
        courtName: `محكمة ${id}`,
        circuit: 'مدني كلي',
        hearingDate,
        hearingTime,
        timeLabel: hearingTime ?? 'غير محدد الساعة',
        courtHall: 'قاعة 1',
        purpose: 'مرافعة',
        rollNumber: '12',
        status,
        isOverdue: false,
        version: 1,
      };
    }

    function makeOverview(
      cairoToday: string,
      hearings: AgendaHearingItemDTO[],
      generatedAtIso?: string,
    ): TodayOverviewDTO {
      const timedHearings = hearings.filter((h) => Boolean(h.hearingTime));
      const untimedHearings = hearings.filter((h) => !h.hearingTime);
      return {
        cairoToday,
        cairoTodayFormatted: formatCairoShortDateArabic(cairoToday),
        ...(generatedAtIso ? { generatedAtIso } : {}),
        agenda: {
          view: 'day',
          anchorDate: cairoToday,
          cairoToday,
          rangeStart: cairoToday,
          rangeEnd: cairoToday,
          hearings,
          timedHearings,
          untimedHearings,
          confirmedDeadlines: [],
          draftDeadlines: [],
          overdueDeadlines: [],
          datedTasks: [],
          overdueTasks: [],
          undatedTasks: [],
          sameDayCourtConflicts: [],
          availableCourts: [],
        },
        operatingAlerts: {
          draftDeadlinesCount: 0,
          overdueDeadlinesCount: 0,
          overdueTasksCount: 0,
          sameDayCourtConflictsCount: 0,
          failedRemindersCount: 0,
          unreadRemindersCount: 0,
          workerStatus: 'HEALTHY',
          workerStatusNote: 'يعمل بشكل طبيعي',
          notes: [],
          alertItems: [],
        },
        weeklySummary: {
          startDate: cairoToday,
          endDate: cairoToday,
          hearingsCount: hearings.length,
          confirmedDeadlinesCount: 0,
          tasksCount: 0,
        },
      };
    }

    function countOccurrences(haystack: string, needle: string): number {
      return haystack.split(needle).length - 1;
    }

    function extractFeaturedHearingIds(html: string): string[] {
      const matches: string[] = [];
      const regex = /data-testid="agenda-item-hearing-([^"]+)"[^>]*>[\s\S]*?(?=data-testid="agenda-item-hearing-|data-testid="today-hearings-section"|$)/g;
      let m: RegExpExecArray | null;
      while ((m = regex.exec(html)) !== null) {
        if (m[0].includes('الجلسة القادمة')) {
          matches.push(m[1]);
        }
      }
      return matches;
    }

    it('renders exact featured hearing across 00:00, 00:01, 00:02, 09:00, and 11:31 on 2026-12-19', () => {
      const hA = makeHearing('h-a', 'm-a', '2026-12-19', '00:01');
      const hB = makeHearing('h-b', 'm-b', '2026-12-19', '11:30');
      const hC = makeHearing('h-c', 'm-c', '2026-12-19', null);
      const hearings = [hA, hB, hC];

      const cases: Array<{ iso: string; expectedFeaturedId: string | null }> = [
        { iso: '2026-12-18T22:00:00.000Z', expectedFeaturedId: 'h-a' }, // 00:00 Cairo
        { iso: '2026-12-18T22:01:00.000Z', expectedFeaturedId: 'h-a' }, // 00:01 Cairo
        { iso: '2026-12-18T22:02:00.000Z', expectedFeaturedId: 'h-b' }, // 00:02 Cairo
        { iso: '2026-12-19T07:00:00.000Z', expectedFeaturedId: 'h-b' }, // 09:00 Cairo
        { iso: '2026-12-19T09:31:00.000Z', expectedFeaturedId: null },  // 11:31 Cairo
      ];

      for (const tc of cases) {
        const overview = makeOverview('2026-12-19', hearings, tc.iso);
        const html = renderToString(
          React.createElement(TodayView, {
            initialOverview: overview,
            initialServerNowIso: tc.iso,
          }),
        );

        expect(countOccurrences(html, 'data-testid="agenda-item-hearing-h-a"')).toBe(1);
        expect(countOccurrences(html, 'data-testid="agenda-item-hearing-h-b"')).toBe(1);
        expect(countOccurrences(html, 'data-testid="agenda-item-hearing-h-c"')).toBe(1);
        expect(html).toContain('data-testid="agenda-unknown-time-group"');
        const unknownIdx = html.indexOf('data-testid="agenda-unknown-time-group"');
        const hCIdx = html.indexOf('data-testid="agenda-item-hearing-h-c"');
        expect(hCIdx).toBeGreaterThan(unknownIdx);

        for (const h of hearings) {
          expect(html).toContain(`href="/hearings/${h.id}/result"`);
          expect(html).toContain(`href="/matters/${h.matterId}"`);
        }

        if (tc.expectedFeaturedId) {
          expect(countOccurrences(html, 'الجلسة القادمة')).toBe(1);
          expect(extractFeaturedHearingIds(html)).toEqual([tc.expectedFeaturedId]);
        } else {
          expect(countOccurrences(html, 'الجلسة القادمة')).toBe(0);
          expect(extractFeaturedHearingIds(html)).toEqual([]);
        }
      }
    });

    it('renders stale-date banner, loaded date headings, and current-only aria-current="date" on 2026-12-20 and 2027-01-01 mismatch', () => {
      const hA = makeHearing('h-a', 'm-a', '2026-12-19', '11:30');
      const overview = makeOverview('2026-12-19', [hA]);

      for (const target of [
        { iso: '2026-12-20T07:00:00.000Z', expectedDate: '2026-12-20' },
        { iso: '2027-01-01T07:00:00.000Z', expectedDate: '2027-01-01' },
      ]) {
        const html = renderToString(
          React.createElement(TodayView, {
            initialOverview: overview,
            initialServerNowIso: target.iso,
          }),
        );

        expect(countOccurrences(html, 'الجلسة القادمة')).toBe(0);
        expect(html).toContain('data-testid="today-stale-date-banner"');
        expect(html).toContain('١٩ ديسمبر ٢٠٢٦');
        expect(html).not.toContain('جلسات اليوم');
        expect(html).not.toContain('مهام اليوم');

        const ariaCurrentMatches = html.match(/<a\b[^>]*aria-current="date"[^>]*>/g) ?? [];
        expect(ariaCurrentMatches).toHaveLength(1);
        expect(ariaCurrentMatches[0]).toContain(`anchorDate=${target.expectedDate}`);
        expect(ariaCurrentMatches[0]).not.toContain('anchorDate=2026-12-19');
      }
    });

    it('excludes COMPLETED and CANCELLED hearings from featured selection in SSR', () => {
      const hearings = [
        makeHearing('h-comp', 'm-1', '2026-12-19', '11:00', 'COMPLETED'),
        makeHearing('h-canc', 'm-2', '2026-12-19', '11:30', 'CANCELLED'),
      ];
      const iso = '2026-12-19T07:00:00.000Z';
      const html = renderToString(
        React.createElement(TodayView, {
          initialOverview: makeOverview('2026-12-19', hearings, iso),
          initialServerNowIso: iso,
        }),
      );

      expect(countOccurrences(html, 'الجلسة القادمة')).toBe(0);
      expect(countOccurrences(html, 'data-testid="agenda-item-hearing-h-comp"')).toBe(1);
      expect(countOccurrences(html, 'data-testid="agenda-item-hearing-h-canc"')).toBe(1);
    });

    it('distinguishes fresh empty Today from stale empty snapshot in SSR', () => {
      const freshIso = '2026-12-19T07:00:00.000Z';
      const freshHtml = renderToString(
        React.createElement(TodayView, {
          initialOverview: makeOverview('2026-12-19', [], freshIso),
          initialServerNowIso: freshIso,
        }),
      );
      expect(freshHtml).toContain('data-testid="agenda-empty-state"');
      expect(freshHtml).not.toContain('data-testid="today-stale-date-banner"');
      expect(freshHtml).toContain('لا توجد جلسات أو مواعيد أو مهام مستحقة اليوم');

      const staleHtml = renderToString(
        React.createElement(TodayView, {
          initialOverview: makeOverview('2026-12-19', []),
          initialServerNowIso: '2026-12-20T07:00:00.000Z',
        }),
      );
      expect(staleHtml).toContain('data-testid="agenda-empty-state"');
      expect(staleHtml).toContain('data-testid="today-stale-date-banner"');
      expect(staleHtml).not.toContain('لا توجد جلسات أو مواعيد أو مهام مستحقة اليوم');
      expect(staleHtml).not.toContain('يومك خالٍ');
      expect(staleHtml).toContain('لا توجد عناصر في البيانات المحمّلة ليوم ١٩ ديسمبر ٢٠٢٦');
    });

    it('handles Cairo spring DST, fall DST, and year rollover accurately in TodayView SSR', () => {
      // Spring DST: 2026-04-23T22:01:00Z is 2026-04-24 01:01 EEST in Cairo
      const hSpring = makeHearing('h-spr', 'm-spr', '2026-04-24', '02:00');
      const springIso = '2026-04-23T22:01:00.000Z';
      const springHtml = renderToString(
        React.createElement(TodayView, {
          initialOverview: makeOverview('2026-04-24', [hSpring], springIso),
          initialServerNowIso: springIso,
        }),
      );
      expect(springHtml).not.toContain('data-testid="today-stale-date-banner"');
      expect(extractFeaturedHearingIds(springHtml)).toEqual(['h-spr']);

      // Fall DST: 2026-10-29T22:15:00Z is 2026-10-30 00:15 EET in Cairo
      const hFall = makeHearing('h-fal', 'm-fal', '2026-10-30', '00:30');
      const fallIso = '2026-10-29T22:15:00.000Z';
      const fallHtml = renderToString(
        React.createElement(TodayView, {
          initialOverview: makeOverview('2026-10-30', [hFall], fallIso),
          initialServerNowIso: fallIso,
        }),
      );
      expect(fallHtml).not.toContain('data-testid="today-stale-date-banner"');
      expect(extractFeaturedHearingIds(fallHtml)).toEqual(['h-fal']);

      // Year rollover: loaded 2026-12-31, server now 2027-01-01 Cairo
      const hNy = makeHearing('h-ny', 'm-ny', '2026-12-31', '10:00');
      const nyHtml = renderToString(
        React.createElement(TodayView, {
          initialOverview: makeOverview('2026-12-31', [hNy]),
          initialServerNowIso: '2026-12-31T22:05:00.000Z',
        }),
      );
      expect(nyHtml).toContain('data-testid="today-stale-date-banner"');
      expect(countOccurrences(nyHtml, 'الجلسة القادمة')).toBe(0);
    });
  });

  describe('R01b-1 — cairoLocalToUtcMsStrict DST and year-end precision', () => {
    it('converts normal Cairo winter wall-clock times accurately', () => {
      expect(new Date(cairoLocalToUtcMsStrict('2026-12-19', '00:00:00')).toISOString()).toBe(
        '2026-12-18T22:00:00.000Z',
      );
      expect(new Date(cairoLocalToUtcMsStrict('2026-12-19', '00:01:00')).toISOString()).toBe(
        '2026-12-18T22:01:00.000Z',
      );
      expect(new Date(cairoLocalToUtcMsStrict('2026-12-19', '11:30:00')).toISOString()).toBe(
        '2026-12-19T09:30:00.000Z',
      );
      expect(new Date(cairoLocalToUtcMsStrict('2026-12-19', '23:59:20')).toISOString()).toBe(
        '2026-12-19T21:59:20.000Z',
      );
    });

    it('rejects spring-forward skipped hour and handles 2027-04-29 -> 2027-04-30 transition', () => {
      expect(() => cairoLocalToUtcMsStrict('2027-04-30', '00:01:00')).toThrow(
        /Non-existent Africa\/Cairo local time/,
      );

      const beforeSpring = cairoLocalToUtcMsStrict('2027-04-29', '23:59:59');
      expect(new Date(beforeSpring).toISOString()).toBe('2027-04-29T21:59:59.000Z');
      const afterSpring = beforeSpring + 1000;
      expect(new Date(afterSpring).toISOString()).toBe('2027-04-29T22:00:00.000Z');
      expect(afterSpring).toBe(cairoLocalToUtcMsStrict('2027-04-30', '01:00:00'));
      expect(getCairoNowParts(new Date(afterSpring))).toEqual({ date: '2027-04-30', minutes: 60 });
    });

    it('distinguishes first and second occurrences during autumn-fallback repeated hour (2027-10-28)', () => {
      const firstOccurrence = cairoLocalToUtcMsStrict('2027-10-28', '23:00:26', 'first');
      const secondOccurrence = cairoLocalToUtcMsStrict('2027-10-28', '23:00:26', 'second');

      expect(new Date(firstOccurrence).toISOString()).toBe('2027-10-28T20:00:26.000Z');
      expect(new Date(secondOccurrence).toISOString()).toBe('2027-10-28T21:00:26.000Z');
      expect(cairoLocalToUtcMsStrict('2027-10-28', '23:00:26')).toBe(firstOccurrence);

      const preFallbackUtc = Date.parse('2027-10-28T20:59:20.000Z');
      expect(preFallbackUtc + 66_000).toBe(secondOccurrence);
      expect(getCairoNowParts(new Date(secondOccurrence))).toEqual({
        date: '2027-10-28',
        minutes: 23 * 60,
      });
    });

    it('handles year-end rollover 2026-12-31 23:59:20 + 66s -> 2027-01-01 00:00:26', () => {
      const preYearEnd = cairoLocalToUtcMsStrict('2026-12-31', '23:59:20');
      expect(new Date(preYearEnd).toISOString()).toBe('2026-12-31T21:59:20.000Z');

      const postYearEnd = preYearEnd + 66_000;
      expect(new Date(postYearEnd).toISOString()).toBe('2026-12-31T22:00:26.000Z');
      expect(postYearEnd).toBe(cairoLocalToUtcMsStrict('2027-01-01', '00:00:26'));
      expect(getCairoNowParts(new Date(postYearEnd))).toEqual({
        date: '2027-01-01',
        minutes: 0,
      });
    });
  });

  describe('R04a — partial-startup disposable database cleanup', () => {
    it('drops disposable _test database on simulated migration/startup failure without touching base test DB', async () => {
      const dbName = `r04a_partial_cleanup_${randomUUID().slice(0, 8)}_test`;
      const dedicated = await createDedicatedTestDatabase(dbName);
      let caughtError: Error | null = null;

      try {
        throw new Error('simulated partial startup failure');
      } catch (err) {
        caughtError = err as Error;
      } finally {
        await dedicated.drop();
      }

      expect(caughtError?.message).toBe('simulated partial startup failure');

      const { pool, env } = createValidatedTestPool();
      try {
        const baseDbName = new URL(env.TEST_DATABASE_URL!).pathname.replace(/^\//, '');
        const res = await pool.query<{ datname: string }>(
          'SELECT datname FROM pg_database WHERE datname = ANY($1::text[])',
          [[dbName, baseDbName]],
        );
        const found = res.rows.map((r) => r.datname);
        expect(found).not.toContain(dbName);
        expect(found).toContain(baseDbName);
      } finally {
        await pool.end();
      }
    });
  });
});
