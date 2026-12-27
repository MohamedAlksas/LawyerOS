import { describe, it, expect } from 'vitest';
import {
  formatDraftDeadlinesAlert,
  formatOverdueConfirmedDeadlinesAlert,
  formatOverdueTasksAlert,
} from '@/lib/arabic-alerts';

describe('T20-DR-02 — Natural Arabic alert count formatters (ar-EG)', () => {
  it('hides zero and negative counts across all three alert formatters', () => {
    for (const bad of [0, -1, -10]) {
      expect(formatDraftDeadlinesAlert(bad)).toBeNull();
      expect(formatOverdueConfirmedDeadlinesAlert(bad)).toBeNull();
      expect(formatOverdueTasksAlert(bad)).toBeNull();
    }
  });

  it('formats draft legal deadlines accurately for 0, 1, 2, 3, 10, 11, 99, 100, 101, 102, 103, 111, 200, 201, 202', () => {
    const cases: Array<[number, string | null]> = [
      [0, null],
      [1, 'يوجد موعد قانوني واحد في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
      [2, 'يوجد موعدان قانونيان في حالة مسودة يحتاجان إلى مراجعة واعتماد يدوي.'],
      [3, 'يوجد 3 مواعيد قانونية في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.'],
      [10, 'يوجد 10 مواعيد قانونية في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.'],
      [11, 'يوجد 11 موعداً قانونياً في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.'],
      [99, 'يوجد 99 موعداً قانونياً في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.'],
      [100, 'يوجد 100 موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
      [101, 'يوجد 101 موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
      [102, 'يوجد 102 موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
      [103, 'يوجد 103 مواعيد قانونية في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.'],
      [111, 'يوجد 111 موعداً قانونياً في حالة مسودة تحتاج إلى مراجعة واعتماد يدوي.'],
      [200, 'يوجد 200 موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
      [201, 'يوجد 201 موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
      [202, 'يوجد 202 موعد قانوني في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'],
    ];

    for (const [count, expected] of cases) {
      const actual = formatDraftDeadlinesAlert(count);
      expect(actual, `draft deadline count=${count}`).toBe(expected);
      if (actual && count >= 100) {
        expect(actual).toContain(String(count));
      }
      if (actual) {
        expect(actual).toContain('مسودة');
        expect(actual).toContain('يدوي');
      }
    }
  });

  it('formats overdue confirmed legal deadlines accurately and preserves confirmed distinction', () => {
    const cases: Array<[number, string | null]> = [
      [0, null],
      [1, 'يوجد موعد قانوني مؤكد واحد متأخر عن تاريخ اليوم.'],
      [2, 'يوجد موعدان قانونيان مؤكدان متأخران عن تاريخ اليوم.'],
      [3, 'يوجد 3 مواعيد قانونية مؤكدة متأخرة عن تاريخ اليوم.'],
      [10, 'يوجد 10 مواعيد قانونية مؤكدة متأخرة عن تاريخ اليوم.'],
      [11, 'يوجد 11 موعداً قانونياً مؤكداً متأخراً عن تاريخ اليوم.'],
      [99, 'يوجد 99 موعداً قانونياً مؤكداً متأخراً عن تاريخ اليوم.'],
      [100, 'يوجد 100 موعد قانوني مؤكد متأخر عن تاريخ اليوم.'],
      [101, 'يوجد 101 موعد قانوني مؤكد متأخر عن تاريخ اليوم.'],
      [102, 'يوجد 102 موعد قانوني مؤكد متأخر عن تاريخ اليوم.'],
      [110, 'يوجد 110 مواعيد قانونية مؤكدة متأخرة عن تاريخ اليوم.'],
      [111, 'يوجد 111 موعداً قانونياً مؤكداً متأخراً عن تاريخ اليوم.'],
    ];

    for (const [count, expected] of cases) {
      const actual = formatOverdueConfirmedDeadlinesAlert(count);
      expect(actual, `overdue confirmed deadline count=${count}`).toBe(expected);
      if (actual && count >= 100) {
        expect(actual).toContain(String(count));
      }
      if (actual) {
        expect(actual).not.toContain('مسودة');
        expect(actual).toMatch(/مؤكد/);
      }
    }
  });

  it('formats overdue tasks accurately for 0, 1, 2, 3, 10, 11, 99, 100, 101, 102', () => {
    const cases: Array<[number, string | null]> = [
      [0, null],
      [1, 'توجد مهمة واحدة متأخرة عن موعدها.'],
      [2, 'توجد مهمتان متأخرتان عن موعدهما.'],
      [3, 'توجد 3 مهام متأخرة عن موعدها.'],
      [10, 'توجد 10 مهام متأخرة عن موعدها.'],
      [11, 'توجد 11 مهمة متأخرة عن موعدها.'],
      [99, 'توجد 99 مهمة متأخرة عن موعدها.'],
      [100, 'توجد 100 مهمة متأخرة عن موعدها.'],
      [101, 'توجد 101 مهمة متأخرة عن موعدها.'],
      [102, 'توجد 102 مهمة متأخرة عن موعدها.'],
      [103, 'توجد 103 مهام متأخرة عن موعدها.'],
      [111, 'توجد 111 مهمة متأخرة عن موعدها.'],
    ];

    for (const [count, expected] of cases) {
      const actual = formatOverdueTasksAlert(count);
      expect(actual, `overdue task count=${count}`).toBe(expected);
      if (actual && count >= 100) {
        expect(actual).toContain(String(count));
      }
    }
  });
});
