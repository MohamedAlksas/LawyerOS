import { describe, expect, it } from 'vitest';
import {
  buildHearingOutcomeSummaryModel,
  formatArabicTaskCountLabel,
} from '@/components/hearings/hearing-ui-types';
import {
  QUEUE_STATUS_META,
  shouldShowEverydayScanAlert,
} from '@/components/documents/document-ui-helpers';
import {
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
} from '@/lib/idempotency';
import {
  DuplicateChecksumWarningError,
  UNSCANNED_POLICY_DETAIL_AR,
  UNSCANNED_POLICY_NOTICE_AR,
} from '@/modules/documents/document-types';
import {
  buildPeriodTitleArabic,
  formatCairoDateArabicIndic,
} from '@/modules/operations/court-roll-data';
import { COURT_ROLL_SHEET_CSS } from '@/modules/operations/court-roll-shared';
import { renderCourtRollPrintHtml } from '@/modules/operations/court-roll-template';
import {
  COURT_ROLL_MAX_ROWS,
  courtRollRequestSchema,
  type CourtRollDataDTO,
} from '@/modules/operations/court-roll-types';

const SENTINEL_LAWYER = 'SENTINEL-LAWYER-XYZ';
const SENTINEL_PHONE = '01999998888';
const SENTINEL_EMAIL = 'sentinel-b@example.test';
const SENTINEL_ADDR = 'SENTINEL-ADDR-99';

function makeMinimalRoll(officeName: string, usedFallback = false): CourtRollDataDTO {
  const dateAr = formatCairoDateArabicIndic('2026-11-10', { includeWeekday: true });
  return {
    schemaVersion: 1,
    snapshotHash: 'b'.repeat(64),
    periodTitleAr: buildPeriodTitleArabic('2026-11-10', '2026-11-10'),
    generatedAtIso: '2026-11-10T07:00:00.000Z',
    generatedAtArabic: '١٠ نوفمبر ٢٠٢٦',
    generatedById: 'owner-u1',
    generatedByName: SENTINEL_LAWYER,
    officeHeading: {
      officeName,
      usedFallback,
      fallbackNoticeAr: usedFallback
        ? 'اسم المكتب في الترويسة افتراضي. يمكنك تحديث اسم المكتب من إعدادات المكتب.'
        : null,
      settingsHref: '/settings/reference',
    },
    filters: {
      preset: 'TODAY',
      dateFrom: '2026-11-10',
      dateTo: '2026-11-10',
      courtId: null,
      courtName: null,
    },
    totalRowCount: 1,
    totalRowCountArabic: '١',
    maxRows: COURT_ROLL_MAX_ROWS,
    exceedsLimit: false,
    limitResolution: null,
    dayGroups: [
      {
        hearingDate: '2026-11-10',
        hearingDateArabic: dateAr,
        rowCount: 1,
        rowCountArabic: '١',
        courtGroups: [
          {
            courtId: '11111111-2222-4333-8444-555555555555',
            courtName: 'محكمة شمال القاهرة',
            rowCount: 1,
            rowCountArabic: '١',
            rows: [
              {
                dailySequence: 1,
                dailySequenceArabic: '١',
                hearingId: 'h-u1',
                hearingDate: '2026-11-10',
                hearingDateArabic: dateAr,
                hearingTime: null,
                hearingTimeDisplay: 'الساعة غير محددة',
                hearingStatus: 'SCHEDULED',
                hearingStatusLabel: 'محددة',
                matterId: 'm-u1',
                matterFileCode: 'LO-2026-001',
                matterTitle: 'دعوى اختبارية',
                paperLocationName: null,
                paperFileCode: null,
                matterVerificationStatus: 'VERIFIED',
                proceedingId: 'p-u1',
                proceedingInstance: 'FIRST_INSTANCE',
                courtId: '11111111-2222-4333-8444-555555555555',
                courtName: 'محكمة شمال القاهرة',
                circuit: 'الدائرة الأولى',
                registerType: 'مدني كلي',
                caseNumberText: '0012',
                caseYearLabel: '2026',
                caseNumberLabel: '0012 / 2026',
                courtHall: null,
                purpose: null,
                clients: [],
                opponents: [],
                previousHearing: {
                  status: 'FIRST_HEARING',
                  resolutionSource: 'NONE',
                  priorHearingId: null,
                  priorHearingDate: null,
                  priorHearingDateArabic: null,
                  priorHearingStatus: null,
                  priorResult: null,
                  priorResultRevision: null,
                  priorResultRecorded: false,
                  displayTextAr: 'أول جلسة',
                  historyWarningCode: null,
                  historyWarningAr: null,
                  notesAr: null,
                },
              },
            ],
          },
        ],
      },
    ],
    warnings: [],
    privacyNotice: 'هذا الكشف يحتوي على بيانات سرية.',
  };
}

describe('T20 UX-B Unit Tests', () => {
  describe('B1: Court roll heading-only contract', () => {
    it('renders officeName once in <h1> with no lawyer/contact markup or CSS classes', () => {
      const roll = makeMinimalRoll('مكتب ديوان للمحاماة');
      const html = renderCourtRollPrintHtml(roll);

      expect(Object.keys(roll.officeHeading).sort()).toEqual([
        'fallbackNoticeAr',
        'officeName',
        'settingsHref',
        'usedFallback',
      ]);
      expect(html).toContain('<h1 class="court-roll-office">مكتب ديوان للمحاماة</h1>');
      expect(html.split('مكتب ديوان للمحاماة').length - 1).toBe(1);
      expect(html).not.toContain('court-roll-lawyer');
      expect(html).not.toContain('court-roll-contact');
      expect(COURT_ROLL_SHEET_CSS).not.toContain('court-roll-lawyer');
      expect(COURT_ROLL_SHEET_CSS).not.toContain('court-roll-contact');
      for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
        expect(html).not.toContain(sentinel);
      }
    });

    it('uses simplified validation wording for invalid snapshot hash', () => {
      const parsed = courtRollRequestSchema.safeParse({
        preset: 'TODAY',
        expectedSnapshotHash: 'not-a-hash',
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        const msg = parsed.error.issues[0]?.message ?? '';
        expect(msg).toBe('بيانات معاينة رول الجلسات غير صالحة.');
        expect(msg).not.toContain('بصمة');
      }
    });
  });

  describe('B3: Hearing outcome summary model & Arabic task count grammar', () => {
    it('formats singular, dual, and plural Arabic task counts across edge boundaries', () => {
      const cases: Array<[number, string]> = [
        [1, 'مهمة واحدة'],
        [2, 'مهمتان'],
        [3, '3 مهام'],
        [10, '10 مهام'],
        [11, '11 مهمة'],
        [21, '21 مهمة'],
        [100, '100 مهمة'],
        [101, '101 مهمة'],
        [102, '102 مهمة'],
        [111, '111 مهمة'],
      ];
      for (const [count, expected] of cases) {
        expect(formatArabicTaskCountLabel(count)).toBe(expected);
      }
    });

    it('returns null for empty outcome and empty correction states', () => {
      expect(
        buildHearingOutcomeSummaryModel({
          mode: 'outcome',
          decision: '   ',
          nextDateDisposition: 'NONE',
          nextHearingDate: '2027-03-01',
          nextHearingTime: '09:00',
          tasks: [],
        })
      ).toBeNull();

      expect(
        buildHearingOutcomeSummaryModel({
          mode: 'correction',
          decision: '',
          reason: '   ',
        })
      ).toBeNull();
    });

    it('keeps unknown next hearing time explicit and omits next hearing/tasks in correction mode', () => {
      const nextOnly = buildHearingOutcomeSummaryModel({
        mode: 'outcome',
        decision: '',
        nextDateDisposition: 'KNOWN',
        nextHearingDate: '2027-03-15',
        nextHearingTime: '',
        tasks: [
          { id: 't1', title: 'إيداع مذكرة', dueDate: null },
          { id: 't2', title: 'استخراج شهادة', dueDate: '2027-03-10' },
          { id: 't3', title: '   ', dueDate: '2027-03-11' },
        ],
      });
      expect(nextOnly?.mode).toBe('outcome');
      if (nextOnly?.mode === 'outcome') {
        expect(nextOnly.decision).toBeNull();
        expect(nextOnly.nextHearing?.timeLabel).toBe('الساعة غير محددة');
        expect(nextOnly.nextHearing?.isTimeUnknown).toBe(true);
        expect(nextOnly.tasks).toHaveLength(2);
        expect(nextOnly.taskCountLabel).toBe('مهمتان');
      }

      const correction = buildHearingOutcomeSummaryModel({
        mode: 'correction',
        decision: 'منطوق مصحح',
        reason: 'تصحيح تاريخ',
      });
      expect(correction).toEqual({
        mode: 'correction',
        decision: 'منطوق مصحح',
        reason: 'تصحيح تاريخ',
      });
      expect(Object.keys(correction!).sort()).toEqual(['decision', 'mode', 'reason']);
    });
  });

  describe('B4: Everyday scan alert gating & plain-Arabic copy helpers', () => {
    it('suppresses routine NOT_SCANNED_POLICY and CLEAN badges while showing alerts for all non-policy/missing states', () => {
      expect(shouldShowEverydayScanAlert('NOT_SCANNED_POLICY')).toBe(false);
      expect(shouldShowEverydayScanAlert('CLEAN')).toBe(false);

      expect(shouldShowEverydayScanAlert('PENDING')).toBe(true);
      expect(shouldShowEverydayScanAlert('INFECTED')).toBe(true);
      expect(shouldShowEverydayScanAlert('FAILED')).toBe(true);
      expect(shouldShowEverydayScanAlert('TIMEOUT')).toBe(true);
      expect(shouldShowEverydayScanAlert('STALE_DEFINITIONS')).toBe(true);
      expect(shouldShowEverydayScanAlert(null)).toBe(true);
      expect(shouldShowEverydayScanAlert(undefined)).toBe(true);
    });

    it('keeps truthful unscanned label verbatim while removing internal jargon from default messages', () => {
      expect(UNSCANNED_POLICY_NOTICE_AR).toBe('لم يُفحص ضد الفيروسات');
      expect(UNSCANNED_POLICY_DETAIL_AR).toContain('لم يُفحص ضد الفيروسات');
      expect(UNSCANNED_POLICY_DETAIL_AR).not.toContain('ADR 0003');

      const dupErr = new DuplicateChecksumWarningError([], 'a'.repeat(64));
      expect(dupErr.message).not.toContain('SHA-256');
      expect(dupErr.message).not.toContain('بصمة');
      expect(QUEUE_STATUS_META.DUPLICATE_WARNING.label).not.toContain('بصمة');

      expect(new IdempotencyPayloadMismatchError().message).not.toContain('مفتاح التكرار');
      expect(new IdempotencyConcurrentConflictError().message).not.toContain('مفتاح التكرار');
    });
  });
});