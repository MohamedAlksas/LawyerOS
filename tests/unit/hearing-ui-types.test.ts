import { describe, it, expect } from 'vitest';
import {
  buildHearingOutcomeSummaryModel,
  formatArabicTaskCountLabel,
  formatHearingDateDisplay,
  formatHearingTimeDisplay,
  formatRecordResultSummary,
  HEARING_STATUS_LABELS,
  NEXT_DATE_DISPOSITION_LABELS,
} from '@/components/hearings/hearing-ui-types';

describe('T08 Unit Tests: Frontend UI Formatting & Invariants', () => {
  describe('formatHearingTimeDisplay — Unknown Time Invariant', () => {
    it('returns literal «الساعة غير محددة» when time is null, undefined, or empty (T08-TC-01, T08-TC-07)', () => {
      expect(formatHearingTimeDisplay(null)).toBe('الساعة غير محددة');
      expect(formatHearingTimeDisplay(undefined)).toBe('الساعة غير محددة');
      expect(formatHearingTimeDisplay('')).toBe('الساعة غير محددة');
      expect(formatHearingTimeDisplay('   ')).toBe('الساعة غير محددة');
    });

    it('never fabricates 00:00 or midnight for missing time', () => {
      const formatted = formatHearingTimeDisplay(null);
      expect(formatted).not.toContain('00:00');
      expect(formatted).not.toContain('12:00 ص');
      expect(formatted).toBe('الساعة غير محددة');
    });

    it('formats valid hours and minutes with Arabic indicators', () => {
      expect(formatHearingTimeDisplay('10:30')).toBe('10:30 ص');
      expect(formatHearingTimeDisplay('14:15')).toBe('2:15 م');
      expect(formatHearingTimeDisplay('09:00')).toBe('9:00 ص');
      expect(formatHearingTimeDisplay('00:30')).toBe('12:30 ص');
      expect(formatHearingTimeDisplay('12:00')).toBe('12:00 م');
    });

    it('returns out-of-range time strings unchanged without wrapping hours', () => {
      expect(formatHearingTimeDisplay('25:99')).toBe('25:99');
      expect(formatHearingTimeDisplay('24:00')).toBe('24:00');
    });
  });

  describe('formatRecordResultSummary & structured outcome summary model (T20 UX-B)', () => {
    it('formats Arabic task counts with singular, dual, and plural forms', () => {
      expect(formatArabicTaskCountLabel(1)).toBe('مهمة واحدة');
      expect(formatArabicTaskCountLabel(2)).toBe('مهمتان');
      expect(formatArabicTaskCountLabel(3)).toBe('3 مهام');
      expect(formatArabicTaskCountLabel(10)).toBe('10 مهام');
      expect(formatArabicTaskCountLabel(11)).toBe('11 مهمة');
      expect(formatArabicTaskCountLabel(21)).toBe('21 مهمة');
      expect(formatArabicTaskCountLabel(100)).toBe('100 مهمة');
      expect(formatArabicTaskCountLabel(101)).toBe('101 مهمة');
      expect(formatArabicTaskCountLabel(102)).toBe('102 مهمة');
      expect(formatArabicTaskCountLabel(111)).toBe('111 مهمة');
    });

    it('generates natural Arabic summary strings without broken pluralization', () => {
      expect(
        formatRecordResultSummary({ nextDate: '2027-02-09', taskCount: 2 })
      ).toBe('ستُحفظ النتيجة، وتُضاف جلسة بتاريخ 2027-02-09، ومهمتان');
      expect(
        formatRecordResultSummary({ nextDate: '2027-02-09', taskCount: 0 })
      ).toBe('ستُحفظ النتيجة، وتُضاف جلسة بتاريخ 2027-02-09، بدون مهام متابعة');
      expect(
        formatRecordResultSummary({ nextDate: null, taskCount: 3 })
      ).toBe('ستُحفظ النتيجة بدون جلسة قادمة، و3 مهام');
      expect(
        formatRecordResultSummary({ nextDate: null, taskCount: 0 })
      ).toBe('ستُحفظ النتيجة بدون جلسة قادمة، وبدون مهام متابعة');
    });

    it('builds structured outcome and correction models and omits empty cards', () => {
      expect(
        buildHearingOutcomeSummaryModel({
          mode: 'outcome',
          decision: '   ',
          nextDateDisposition: 'UNDETERMINED',
          nextHearingDate: '2027-02-09',
          nextHearingTime: '10:30',
          tasks: [{ id: '1', title: '   ' }],
        })
      ).toBeNull();

      const outcome = buildHearingOutcomeSummaryModel({
        mode: 'outcome',
        decision: 'تأجيل للمذكرات',
        nextDateDisposition: 'KNOWN',
        nextHearingDate: '2027-02-09',
        nextHearingTime: '',
        tasks: [
          { id: 't1', title: 'إعداد مذكرة', dueDate: '2027-02-01' },
          { id: 't2', title: '   ', dueDate: '' },
        ],
      });
      expect(outcome?.mode).toBe('outcome');
      if (outcome?.mode === 'outcome') {
        expect(outcome.decision).toBe('تأجيل للمذكرات');
        expect(outcome.nextHearing?.timeLabel).toBe('الساعة غير محددة');
        expect(outcome.nextHearing?.isTimeUnknown).toBe(true);
        expect(outcome.tasks).toHaveLength(1);
        expect(outcome.taskCountLabel).toBe('مهمة واحدة');
      }

      expect(
        buildHearingOutcomeSummaryModel({ mode: 'correction', decision: ' ', reason: '' })
      ).toBeNull();
      expect(
        buildHearingOutcomeSummaryModel({
          mode: 'correction',
          decision: 'منطوق مصحح',
          reason: 'تصحيح خطأ مطبعي',
        })
      ).toEqual({
        mode: 'correction',
        decision: 'منطوق مصحح',
        reason: 'تصحيح خطأ مطبعي',
      });
    });
  });

  describe('formatHearingDateDisplay', () => {
    it('returns placeholder for missing date', () => {
      expect(formatHearingDateDisplay(null)).toBe('—');
      expect(formatHearingDateDisplay('')).toBe('—');
    });

    it('formats valid YYYY-MM-DD date string into readable Arabic', () => {
      const formatted = formatHearingDateDisplay('2027-01-12');
      expect(formatted).toBeTruthy();
      expect(formatted).not.toBe('—');
      // Should format in Egyptian Arabic locale with month name
      expect(formatted).toContain('يناير');
    });

    it('returns impossible calendar dates unchanged instead of rolling over', () => {
      expect(formatHearingDateDisplay('2026-02-31')).toBe('2026-02-31');
    });
  });

  describe('Labels and Status Mappings', () => {
    it('provides correct Egyptian Arabic labels for hearing status', () => {
      expect(HEARING_STATUS_LABELS.SCHEDULED).toBe('محددة');
      expect(HEARING_STATUS_LABELS.COMPLETED).toBe('تمت الجلسة');
      expect(HEARING_STATUS_LABELS.CANCELLED).toBe('ملغاة');
      expect(HEARING_STATUS_LABELS.RESCHEDULED).toBe('تم تعديل الموعد');
    });

    it('provides correct labels for next date dispositions', () => {
      expect(NEXT_DATE_DISPOSITION_LABELS.KNOWN).toBe('تأجيل لجلسة قادمة (تاريخ محدد)');
      expect(NEXT_DATE_DISPOSITION_LABELS.NONE).toBe('لا توجد جلسة أخرى (انتهت الدعوى / حجز للحكم)');
      expect(NEXT_DATE_DISPOSITION_LABELS.UNDETERMINED).toBe('تأجيل إداري / لم يحدد موعد بعد');
    });
  });
});
