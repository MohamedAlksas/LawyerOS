import { describe, it, expect } from 'vitest';
import {
  buildSaturdayMonthGrid,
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
});
