import { describe, expect, it } from 'vitest';
import {
  buildPeriodTitleArabic,
  formatCairoDateArabicIndic,
  resolveCourtRollDateRange,
  resolvePreviousHearingForRow,
  toArabicIndicDigits,
} from '@/modules/operations/court-roll-data';
import {
  COURT_ROLL_COLUMNS,
  COURT_ROLL_ROW_TEXT_WARN_CHARS,
  formatCourtRollPartyLabel,
  getCourtRollRowOversizedWarning,
  getProceedingInstanceTagAr,
} from '@/modules/operations/court-roll-shared';
import { renderCourtRollPrintHtml } from '@/modules/operations/court-roll-template';
import {
  COURT_ROLL_MAX_ROWS,
  courtRollRequestSchema,
  type CourtRollDataDTO,
  type CourtRollRowDTO,
  type PriorHearingCandidate,
  type PriorHearingLinkEdge,
} from '@/modules/operations/court-roll-types';
import { ExportValidationError } from '@/modules/operations/export-types';

const VALID_COURT_UUID = '11111111-2222-4333-8444-555555555555';
const VALID_HASH = 'a'.repeat(64);
const PROC_A = 'aaaa0000-0000-4000-8000-000000000001';
const PROC_B = 'bbbb0000-0000-4000-8000-000000000002';

function makeCandidate(overrides: Partial<PriorHearingCandidate> & { id: string; hearingDate: string }): PriorHearingCandidate {
  return {
    proceedingId: PROC_A,
    status: 'COMPLETED',
    supersedesHearingId: null,
    rescheduleReason: null,
    cancellationReason: null,
    priorResultSummary: null,
    priorResultText: null,
    priorResultRevision: null,
    ...overrides,
  };
}

function makeRollRow(overrides: Partial<CourtRollRowDTO> = {}): CourtRollRowDTO {
  return {
    dailySequence: 1,
    dailySequenceArabic: '١',
    hearingId: 'h-row-1',
    hearingDate: '2026-06-15',
    hearingDateArabic: formatCairoDateArabicIndic('2026-06-15', { includeWeekday: true }),
    hearingTime: '09:30',
    hearingTimeDisplay: '09:30',
    hearingStatus: 'SCHEDULED',
    hearingStatusLabel: 'مجدولة',
    matterId: 'm-1',
    matterFileCode: 'LO-2026-001',
    matterTitle: 'دعوى مدنية تجريبية',
    paperLocationName: null,
    paperFileCode: null,
    matterVerificationStatus: 'VERIFIED',
    proceedingId: PROC_A,
    proceedingInstance: 'FIRST_INSTANCE',
    courtId: VALID_COURT_UUID,
    courtName: 'محكمة شمال القاهرة الابتدائية',
    circuit: 'الدائرة الثانية مدني',
    registerType: 'مدني كلي',
    caseNumberText: '0042',
    caseYearLabel: '2026',
    caseNumberLabel: '0042/2026',
    courtHall: 'قاعة ٣',
    purpose: 'PURPOSE-FORBIDDEN-777',
    clients: [
      {
        matterPartyId: 'mp-c1',
        partyId: 'p-c1',
        name: 'طارق محمود إبراهيم',
        capacityText: 'مدعي',
        legalCapacity: 'PLAINTIFF',
        capacitySource: 'PROCEEDING_PARTY',
        isPrimaryContact: true,
      },
    ],
    opponents: [
      {
        matterPartyId: 'mp-o1',
        partyId: 'p-o1',
        name: 'شركة النيل للتجارة',
        capacityText: 'مدعى عليه',
        legalCapacity: 'DEFENDANT',
        capacitySource: 'PROCEEDING_PARTY',
        isPrimaryContact: false,
      },
    ],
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
    ...overrides,
  };
}

function makeRollData(overrides: Partial<CourtRollDataDTO> = {}): CourtRollDataDTO {
  const row1 = makeRollRow();
  const row2 = makeRollRow({
    dailySequence: 2,
    dailySequenceArabic: '٢',
    hearingId: 'h-row-2',
    proceedingId: PROC_B,
    proceedingInstance: 'APPEAL',
    caseNumberText: 'A-0015',
    caseYearLabel: '2025',
    caseNumberLabel: 'A-0015/2025',
    registerType: 'استئناف مدني',
    clients: [
      {
        matterPartyId: 'mp-c2',
        partyId: 'p-c2',
        name: 'سعيد حسن علي',
        capacityText: 'مستأنف',
        legalCapacity: 'APPELLANT',
        capacitySource: 'PROCEEDING_PARTY',
        isPrimaryContact: true,
      },
      {
        matterPartyId: 'mp-c3',
        partyId: 'p-c3',
        name: 'منى عبد الله سالم',
        capacityText: 'مستأنفة منضمة',
        legalCapacity: 'INTERVENOR',
        capacitySource: 'PROCEEDING_PARTY',
        isPrimaryContact: false,
      },
    ],
    opponents: [
      {
        matterPartyId: 'mp-o2',
        partyId: 'p-o2',
        name: 'خالد فؤاد ناصر',
        capacityText: 'مستأنف ضده',
        legalCapacity: 'APPELLEE',
        capacitySource: 'PROCEEDING_PARTY',
        isPrimaryContact: false,
      },
    ],
  });

  const dateArabic = formatCairoDateArabicIndic('2026-06-15', { includeWeekday: true });
  return {
    schemaVersion: 1,
    snapshotHash: VALID_HASH,
    periodTitleAr: buildPeriodTitleArabic('2026-06-15', '2026-06-15'),
    generatedAtIso: '2026-06-15T07:00:00.000Z',
    generatedAtArabic: '١٥ يونيو ٢٠٢٦',
    generatedById: 'owner-1',
    generatedByName: 'الأستاذ أحمد المحامي',
    officeHeading: {
      officeName: 'مكتب العدالة للمحاماة',
      usedFallback: false,
      fallbackNoticeAr: null,
      settingsHref: '/settings/reference',
    },
    filters: {
      preset: 'TODAY',
      dateFrom: '2026-06-15',
      dateTo: '2026-06-15',
      courtId: null,
      courtName: null,
    },
    totalRowCount: 2,
    totalRowCountArabic: '٢',
    maxRows: COURT_ROLL_MAX_ROWS,
    exceedsLimit: false,
    limitResolution: null,
    dayGroups: [
      {
        hearingDate: '2026-06-15',
        hearingDateArabic: dateArabic,
        rowCount: 2,
        rowCountArabic: '٢',
        courtGroups: [
          {
            courtId: VALID_COURT_UUID,
            courtName: 'محكمة شمال القاهرة الابتدائية',
            rowCount: 2,
            rowCountArabic: '٢',
            rows: [row1, row2],
          },
        ],
      },
    ],
    warnings: [],
    privacyNotice: 'بيانات سرية للاختبار.',
    ...overrides,
  };
}

describe('Court Roll unit contracts', () => {
  describe('resolveCourtRollDateRange & Cairo midnight/DST boundaries', () => {
    it('resolves TODAY, TOMORROW, THIS_WEEK (Sat-Fri), NEXT_WEEK (Sat-Fri), and inclusive CUSTOM', () => {
      // Wednesday 2026-06-17 in Cairo (EEST UTC+3)
      const now = new Date('2026-06-17T09:00:00.000Z');

      expect(resolveCourtRollDateRange({ preset: 'TODAY' }, now)).toEqual({
        preset: 'TODAY',
        dateFrom: '2026-06-17',
        dateTo: '2026-06-17',
      });
      expect(resolveCourtRollDateRange({ preset: 'TOMORROW' }, now)).toEqual({
        preset: 'TOMORROW',
        dateFrom: '2026-06-18',
        dateTo: '2026-06-18',
      });
      expect(resolveCourtRollDateRange({ preset: 'THIS_WEEK' }, now)).toEqual({
        preset: 'THIS_WEEK',
        dateFrom: '2026-06-13',
        dateTo: '2026-06-19',
      });
      expect(resolveCourtRollDateRange({ preset: 'NEXT_WEEK' }, now)).toEqual({
        preset: 'NEXT_WEEK',
        dateFrom: '2026-06-20',
        dateTo: '2026-06-26',
      });

      // Saturday boundary stays in the same Sat-Fri week
      expect(
        resolveCourtRollDateRange({ preset: 'THIS_WEEK' }, new Date('2026-06-13T08:00:00.000Z'))
      ).toEqual({
        preset: 'THIS_WEEK',
        dateFrom: '2026-06-13',
        dateTo: '2026-06-19',
      });

      // Friday boundary stays at the end of the same Sat-Fri week
      expect(
        resolveCourtRollDateRange({ preset: 'THIS_WEEK' }, new Date('2026-06-19T12:00:00.000Z'))
      ).toEqual({
        preset: 'THIS_WEEK',
        dateFrom: '2026-06-13',
        dateTo: '2026-06-19',
      });

      // Inclusive CUSTOM range (single day and full month)
      expect(
        resolveCourtRollDateRange(
          { preset: 'CUSTOM', dateFrom: '2026-06-01', dateTo: '2026-06-30' },
          now
        )
      ).toEqual({
        preset: 'CUSTOM',
        dateFrom: '2026-06-01',
        dateTo: '2026-06-30',
      });
      expect(
        resolveCourtRollDateRange(
          { preset: 'CUSTOM', dateFrom: '2026-06-10', dateTo: '2026-06-10' },
          now
        )
      ).toEqual({
        preset: 'CUSTOM',
        dateFrom: '2026-06-10',
        dateTo: '2026-06-10',
      });
    });

    it('respects Cairo midnight boundaries in EEST (UTC+3) and EET (UTC+2)', () => {
      // EEST summer: 2026-06-15T20:59:59Z = 2026-06-15 23:59:59 Cairo
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-06-15T20:59:59Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-06-15', dateTo: '2026-06-15' });
      // EEST summer: 2026-06-15T21:00:00Z = 2026-06-16 00:00:00 Cairo
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-06-15T21:00:00Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-06-16', dateTo: '2026-06-16' });
      expect(
        resolveCourtRollDateRange({ preset: 'TOMORROW' }, new Date('2026-06-15T21:00:00Z'))
      ).toEqual({ preset: 'TOMORROW', dateFrom: '2026-06-17', dateTo: '2026-06-17' });

      // EET winter: 2026-01-15T21:59:59Z = 2026-01-15 23:59:59 Cairo
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-01-15T21:59:59Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-01-15', dateTo: '2026-01-15' });
      // EET winter: 2026-01-15T22:00:00Z = 2026-01-16 00:00:00 Cairo
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-01-15T22:00:00Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-01-16', dateTo: '2026-01-16' });
    });

    it('handles Egypt DST spring-forward (2026-04-24) and fall-back (2026-10-29) without shifting dates', () => {
      // Spring forward on Friday 2026-04-24: 2026-04-23T21:59:59Z (23:59:59 EET) -> 2026-04-23T22:00:00Z (01:00:00 EEST)
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-04-23T21:59:59Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-04-23', dateTo: '2026-04-23' });
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-04-23T22:00:00Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-04-24', dateTo: '2026-04-24' });
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-04-24T20:59:59Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-04-24', dateTo: '2026-04-24' });
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-04-24T21:00:00Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-04-25', dateTo: '2026-04-25' });
      expect(
        resolveCourtRollDateRange({ preset: 'THIS_WEEK' }, new Date('2026-04-24T10:00:00Z'))
      ).toEqual({ preset: 'THIS_WEEK', dateFrom: '2026-04-18', dateTo: '2026-04-24' });
      expect(
        resolveCourtRollDateRange({ preset: 'NEXT_WEEK' }, new Date('2026-04-24T10:00:00Z'))
      ).toEqual({ preset: 'NEXT_WEEK', dateFrom: '2026-04-25', dateTo: '2026-05-01' });

      // Fall back on Thursday 2026-10-29: 2026-10-29T20:59:59Z (23:59:59 EEST) -> 2026-10-29T21:59:59Z (23:59:59 EET) -> 2026-10-29T22:00:00Z (00:00:00 EET Oct 30)
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-10-29T20:59:59Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-10-29', dateTo: '2026-10-29' });
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-10-29T21:59:59Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-10-29', dateTo: '2026-10-29' });
      expect(
        resolveCourtRollDateRange({ preset: 'TODAY' }, new Date('2026-10-29T22:00:00Z'))
      ).toEqual({ preset: 'TODAY', dateFrom: '2026-10-30', dateTo: '2026-10-30' });
      expect(
        resolveCourtRollDateRange({ preset: 'THIS_WEEK' }, new Date('2026-10-29T10:00:00Z'))
      ).toEqual({ preset: 'THIS_WEEK', dateFrom: '2026-10-24', dateTo: '2026-10-30' });
      expect(
        resolveCourtRollDateRange({ preset: 'NEXT_WEEK' }, new Date('2026-10-29T10:00:00Z'))
      ).toEqual({ preset: 'NEXT_WEEK', dateFrom: '2026-10-31', dateTo: '2026-11-06' });
    });

    it('throws ExportValidationError when CUSTOM range is inverted or invalid directly', () => {
      expect(() =>
        resolveCourtRollDateRange({
          preset: 'CUSTOM',
          dateFrom: '2026-06-20',
          dateTo: '2026-06-10',
        })
      ).toThrow(ExportValidationError);
      expect(() =>
        resolveCourtRollDateRange({
          preset: 'CUSTOM',
          dateFrom: '2026-02-30',
          dateTo: '2026-03-01',
        })
      ).toThrow(ExportValidationError);
      expect(() => resolveCourtRollDateRange({ preset: 'CUSTOM', dateFrom: '2026-06-01' })).toThrow(
        ExportValidationError
      );
    });
  });

  describe('courtRollRequestSchema validation', () => {
    it('accepts defaults, empty optional strings, valid UUID, and lowercase sha256 hash', () => {
      expect(courtRollRequestSchema.parse({})).toEqual({ preset: 'TODAY' });
      expect(
        courtRollRequestSchema.parse({
          preset: 'CUSTOM',
          dateFrom: '2026-06-01',
          dateTo: '2026-06-30',
          courtId: VALID_COURT_UUID,
          expectedSnapshotHash: VALID_HASH,
        })
      ).toEqual({
        preset: 'CUSTOM',
        dateFrom: '2026-06-01',
        dateTo: '2026-06-30',
        courtId: VALID_COURT_UUID,
        expectedSnapshotHash: VALID_HASH,
      });
      expect(
        courtRollRequestSchema.parse({
          preset: 'TODAY',
          courtId: '',
          dateFrom: null,
          dateTo: '   ',
        })
      ).toEqual({ preset: 'TODAY' });
    });

    it('rejects inverted range, nonexistent dates, invalid UUID, malformed snapshot hash, missing custom bounds, and unknown keys', () => {
      expect(
        courtRollRequestSchema.safeParse({
          preset: 'CUSTOM',
          dateFrom: '2026-06-25',
          dateTo: '2026-06-10',
        }).success
      ).toBe(false);

      expect(
        courtRollRequestSchema.safeParse({
          preset: 'CUSTOM',
          dateFrom: '2026-02-30',
          dateTo: '2026-03-01',
        }).success
      ).toBe(false);

      expect(
        courtRollRequestSchema.safeParse({
          preset: 'CUSTOM',
          dateFrom: '2025-02-29',
          dateTo: '2025-03-01',
        }).success
      ).toBe(false);

      expect(
        courtRollRequestSchema.safeParse({
          preset: 'TODAY',
          courtId: 'not-a-valid-uuid',
        }).success
      ).toBe(false);

      expect(
        courtRollRequestSchema.safeParse({
          preset: 'TODAY',
          expectedSnapshotHash: 'abc123',
        }).success
      ).toBe(false);

      expect(
        courtRollRequestSchema.safeParse({
          preset: 'TODAY',
          expectedSnapshotHash: 'A'.repeat(64),
        }).success
      ).toBe(false);

      expect(
        courtRollRequestSchema.safeParse({
          preset: 'TODAY',
          expectedSnapshotHash: 'g'.repeat(64),
        }).success
      ).toBe(false);

      expect(courtRollRequestSchema.safeParse({ preset: 'CUSTOM', dateFrom: '2026-06-01' }).success).toBe(
        false
      );
      expect(courtRollRequestSchema.safeParse({ preset: 'CUSTOM', dateTo: '2026-06-30' }).success).toBe(
        false
      );
      expect(courtRollRequestSchema.safeParse({ preset: 'TODAY', unexpected: true }).success).toBe(
        false
      );
    });
  });

  describe('Arabic-Indic formatting helpers', () => {
    it('converts ASCII digits to Arabic-Indic digits while preserving letters and punctuation', () => {
      expect(toArabicIndicDigits('0123456789')).toBe('٠١٢٣٤٥٦٧٨٩');
      expect(toArabicIndicDigits(115)).toBe('١١٥');
      expect(toArabicIndicDigits('A-0042/2026')).toBe('A-٠٠٤٢/٢٠٢٦');
    });

    it('formats Cairo dates and period titles with Arabic-Indic digits and zero ASCII digits', () => {
      const formatted = formatCairoDateArabicIndic('2026-06-15');
      expect(formatted).toContain('١٥');
      expect(formatted).toContain('يونيو');
      expect(formatted).toContain('٢٠٢٦');
      expect(formatted).not.toMatch(/[0-9]/);

      const withWeekday = formatCairoDateArabicIndic('2026-06-15', { includeWeekday: true });
      expect(withWeekday).toMatch(/الاثنين|الإثنين/);
      expect(withWeekday).not.toMatch(/[0-9]/);

      const singleTitle = buildPeriodTitleArabic('2026-06-15', '2026-06-15');
      expect(singleTitle).toContain('رول الجلسات ليوم ');
      expect(singleTitle).toContain('٢٠٢٦');
      expect(singleTitle).not.toMatch(/[0-9]/);

      const rangeTitle = buildPeriodTitleArabic('2026-06-13', '2026-06-19');
      expect(rangeTitle).toContain('رول الجلسات في الفترة من ');
      expect(rangeTitle).toContain(' وحتى ');
      expect(rangeTitle).toContain('١٣');
      expect(rangeTitle).toContain('١٩');
      expect(rangeTitle).not.toMatch(/[0-9]/);
    });
  });

  describe('resolvePreviousHearingForRow edge cases', () => {
    const target = {
      id: 'h-target',
      proceedingId: PROC_A,
      hearingDate: '2026-06-15',
      supersedesHearingId: null as string | null,
    };

    it('returns FIRST_HEARING ("أول جلسة") only when matter is VERIFIED and has no prior hearings', () => {
      const res = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [],
        sameProceedingLinks: [],
      });
      expect(res.status).toBe('FIRST_HEARING');
      expect(res.displayTextAr).toBe('أول جلسة');
      expect(res.historyWarningCode).toBeNull();
      expect(res.resolutionSource).toBe('NONE');
    });

    it('returns UNVERIFIED_HISTORY blank with warning for UNREVIEWED and DISPUTED matters', () => {
      for (const status of ['UNREVIEWED', 'DISPUTED'] as const) {
        const res = resolvePreviousHearingForRow({
          targetHearing: target,
          matterVerificationStatus: status,
          sameProceedingHearings: [],
          sameProceedingLinks: [],
        });
        expect(res.status).toBe('UNVERIFIED_HISTORY');
        expect(res.displayTextAr).toBe('');
        expect(res.historyWarningCode).toBe('UNVERIFIED_HISTORY');
        expect(res.historyWarningAr).toBeTruthy();
      }
    });

    it('returns NO_PRIOR_HEARING blank with warning when verification status is null', () => {
      const res = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: null,
        sameProceedingHearings: [],
        sameProceedingLinks: [],
      });
      expect(res.status).toBe('NO_PRIOR_HEARING');
      expect(res.displayTextAr).toBe('');
      expect(res.historyWarningCode).toBe('NO_PRIOR_HEARING');
      expect(res.historyWarningAr).toBeTruthy();
    });

    it('resolves direct ADJOURNED_TO link with recorded result and ignores target self-result', () => {
      const prior = makeCandidate({
        id: 'h-prior',
        hearingDate: '2026-05-10',
        priorResultSummary: 'تأجيل لتقديم المذكرات',
        priorResultRevision: 1,
      });
      const selfLeak = makeCandidate({
        id: 'h-target',
        hearingDate: '2026-06-15',
        priorResultSummary: 'DO-NOT-LEAK-SELF',
        priorResultRevision: 2,
      });
      const res = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [prior, selfLeak],
        sameProceedingLinks: [
          { fromHearingId: 'h-prior', toHearingId: 'h-target', relation: 'ADJOURNED_TO' },
        ],
      });
      expect(res.status).toBe('RESOLVED');
      expect(res.resolutionSource).toBe('ADJOURNED_TO');
      expect(res.priorHearingId).toBe('h-prior');
      expect(res.priorResultRecorded).toBe(true);
      expect(res.priorResult).toBe('تأجيل لتقديم المذكرات');
      expect(res.displayTextAr).toContain('تأجيل لتقديم المذكرات');
      expect(res.displayTextAr).not.toContain('DO-NOT-LEAK-SELF');
      expect(res.historyWarningCode).toBeNull();
    });

    it('resolves ADJOURNED_TO through RESCHEDULED_TO ancestor chain and guards against cycles', () => {
      const originalPrior = makeCandidate({
        id: 'h-orig',
        hearingDate: '2026-04-20',
        priorResultSummary: 'تأجيل للإعلان',
        priorResultRevision: 1,
      });
      const rescheduledMid = makeCandidate({
        id: 'h-mid',
        hearingDate: '2026-05-20',
        status: 'RESCHEDULED',
        rescheduleReason: 'إجازة رسمية',
        supersedesHearingId: 'h-target', // deliberate cycle back to target
      });
      const links: PriorHearingLinkEdge[] = [
        { fromHearingId: 'h-orig', toHearingId: 'h-mid', relation: 'ADJOURNED_TO' },
        { fromHearingId: 'h-mid', toHearingId: 'h-target', relation: 'RESCHEDULED_TO' },
        { fromHearingId: 'h-target', toHearingId: 'h-mid', relation: 'RESCHEDULED_TO' }, // cycle
      ];

      const res = resolvePreviousHearingForRow({
        targetHearing: { ...target, supersedesHearingId: 'h-mid' },
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [originalPrior, rescheduledMid],
        sameProceedingLinks: links,
      });
      expect(res.status).toBe('RESOLVED');
      expect(res.resolutionSource).toBe('ADJOURNED_TO');
      expect(res.priorHearingId).toBe('h-orig');
      expect(res.priorResult).toBe('تأجيل للإعلان');
      expect(res.notesAr).toContain('أُعيدت جدولتها');
      expect(res.notesAr).toContain('إجازة رسمية');
    });

    it('handles RESCHEDULED_TO only and supersedesHearingId fallback', () => {
      const mid = makeCandidate({
        id: 'h-mid',
        hearingDate: '2026-05-20',
        status: 'RESCHEDULED',
        rescheduleReason: 'نقل الدائرة',
      });
      const viaLink = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [mid],
        sameProceedingLinks: [
          { fromHearingId: 'h-mid', toHearingId: 'h-target', relation: 'RESCHEDULED_TO' },
        ],
      });
      expect(viaLink.status).toBe('RESOLVED');
      expect(viaLink.resolutionSource).toBe('RESCHEDULED_TO');
      expect(viaLink.historyWarningCode).toBe('PRIOR_RESCHEDULED_LINK');
      expect(viaLink.priorResultRecorded).toBe(false);
      expect(viaLink.notesAr).toContain('نقل الدائرة');

      const viaSupersedes = resolvePreviousHearingForRow({
        targetHearing: { ...target, supersedesHearingId: 'h-mid' },
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [mid],
        sameProceedingLinks: [],
      });
      expect(viaSupersedes.status).toBe('RESOLVED');
      expect(viaSupersedes.resolutionSource).toBe('SUPERSEDES_HEARING_ID');
      expect(viaSupersedes.historyWarningCode).toBe('PRIOR_RESCHEDULED_LINK');
      expect(viaSupersedes.notesAr).toContain('نقل الدائرة');
    });

    it('flags AMBIGUOUS_SAME_DAY for unlinked same-day hearings and ties on max prior date', () => {
      // Unlinked same-day hearing on target date
      const sameDayPeer = makeCandidate({
        id: 'h-peer',
        hearingDate: '2026-06-15',
        status: 'SCHEDULED',
      });
      const resSameDay = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [sameDayPeer],
        sameProceedingLinks: [],
      });
      expect(resSameDay.status).toBe('AMBIGUOUS_SAME_DAY');
      expect(resSameDay.displayTextAr).toBe('');
      expect(resSameDay.historyWarningCode).toBe('AMBIGUOUS_SAME_DAY');
      expect(resSameDay.candidateCount).toBe(2);

      // Tie on max prior date (chronological)
      const tie1 = makeCandidate({ id: 'h-t1', hearingDate: '2026-05-01', priorResultSummary: 'أ' });
      const tie2 = makeCandidate({ id: 'h-t2', hearingDate: '2026-05-01', priorResultSummary: 'ب' });
      const resTie = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [tie1, tie2],
        sameProceedingLinks: [],
      });
      expect(resTie.status).toBe('AMBIGUOUS_SAME_DAY');
      expect(resTie.displayTextAr).toBe('');
      expect(resTie.candidateCount).toBe(2);
    });

    it('flags CANCELLED_ONLY and PRIOR_HEARING_RESULT_MISSING accurately', () => {
      const cancelled = makeCandidate({
        id: 'h-cancel',
        hearingDate: '2026-05-05',
        status: 'CANCELLED',
        cancellationReason: 'قيد مكرر بالخطأ',
      });
      const resCancelled = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [cancelled],
        sameProceedingLinks: [],
      });
      expect(resCancelled.status).toBe('CANCELLED_ONLY');
      expect(resCancelled.displayTextAr).toBe('');
      expect(resCancelled.historyWarningCode).toBe('CANCELLED_ONLY');
      expect(resCancelled.notesAr).toBe('قيد مكرر بالخطأ');

      const unrecorded = makeCandidate({
        id: 'h-sched',
        hearingDate: '2026-05-12',
        status: 'SCHEDULED',
      });
      const resMissing = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [unrecorded],
        sameProceedingLinks: [],
      });
      expect(resMissing.status).toBe('RESOLVED');
      expect(resMissing.historyWarningCode).toBe('PRIOR_HEARING_RESULT_MISSING');
      expect(resMissing.priorResultRecorded).toBe(false);
      expect(resMissing.displayTextAr).toBe(formatCairoDateArabicIndic('2026-05-12'));
    });

    it('isolates proceedings strictly and ignores hearings/links from another proceedingId', () => {
      const otherProcHearing = makeCandidate({
        id: 'h-other-proc',
        proceedingId: PROC_B,
        hearingDate: '2026-05-10',
        priorResultSummary: 'OTHER-PROCEEDING-RESULT',
      });
      const res = resolvePreviousHearingForRow({
        targetHearing: target,
        matterVerificationStatus: 'VERIFIED',
        sameProceedingHearings: [otherProcHearing],
        sameProceedingLinks: [
          { fromHearingId: 'h-other-proc', toHearingId: 'h-target', relation: 'ADJOURNED_TO' },
        ],
      });
      expect(res.status).toBe('FIRST_HEARING');
      expect(res.displayTextAr).toBe('أول جلسة');
      expect(res.displayTextAr).not.toContain('OTHER-PROCEEDING-RESULT');
    });
  });

  describe('shared label helpers', () => {
    it('formats party labels, instance tags, and oversized row warnings', () => {
      expect(
        formatCourtRollPartyLabel({
          matterPartyId: 'mp-1',
          partyId: 'p-1',
          name: 'علي حسن',
          capacityText: 'وكيل عن القاصر',
          legalCapacity: 'PLAINTIFF',
          capacitySource: 'PROCEEDING_PARTY',
          isPrimaryContact: true,
        })
      ).toBe('علي حسن — وكيل عن القاصر');

      expect(
        formatCourtRollPartyLabel({
          matterPartyId: 'mp-2',
          partyId: 'p-2',
          name: 'سالم عمر',
          capacityText: null,
          legalCapacity: 'DEFENDANT',
          capacitySource: 'PROCEEDING_PARTY',
          isPrimaryContact: false,
        })
      ).toBe('سالم عمر — مدعى عليه');

      expect(getProceedingInstanceTagAr('FIRST_INSTANCE')).toBeNull();
      expect(getProceedingInstanceTagAr('APPEAL')).toBe('استئناف');
      expect(getProceedingInstanceTagAr('CASSATION')).toBe('نقض');

      const hugeRow = makeRollRow({
        clients: [
          {
            matterPartyId: 'mp-big',
            partyId: 'p-big',
            name: 'أ'.repeat(COURT_ROLL_ROW_TEXT_WARN_CHARS + 50),
            capacityText: 'مدعي',
            legalCapacity: 'PLAINTIFF',
            capacitySource: 'PROCEEDING_PARTY',
            isPrimaryContact: true,
          },
        ],
      });
      expect(getCourtRollRowOversizedWarning(hugeRow)).toBeTruthy();
      expect(getCourtRollRowOversizedWarning(makeRollRow())).toBeNull();
    });
  });

  describe('renderCourtRollPrintHtml contract', () => {
    it('renders exact 8 RTL headings in order, bdi LTR mixed refs, Arabic-Indic digits, empty cols 7 & 8, no ellipsis/hidden overflow, and no forbidden tokens', () => {
      const data = makeRollData();
      // Inject forbidden runtime fields to confirm template never emits them
      const rowWithSecrets = data.dayGroups[0].courtGroups[0].rows[0] as CourtRollRowDTO & {
        rollNumber?: string;
        decisionText?: string;
      };
      rowWithSecrets.rollNumber = 'ROLL-FORBIDDEN-999';
      rowWithSecrets.decisionText = 'DECISION-FORBIDDEN-888';

      const html = renderCourtRollPrintHtml(data);

      expect(html).toContain('<html lang="ar-EG" dir="rtl">');
      expect(html).toContain('<section class="court-roll-sheet" lang="ar-EG" dir="rtl">');

      const theadMatch = html.match(/<thead[^>]*>([\s\S]*?)<\/thead>/);
      expect(theadMatch).not.toBeNull();
      const headings = Array.from(theadMatch![1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)).map(
        (m) => m[1].trim()
      );
      expect(headings).toEqual([
        'م',
        'المحكمة',
        'رقم الدعوى',
        'اسم الموكل وصفته',
        'الخصم وصفته',
        'الجلسة السابقة',
        'رول',
        'القرار',
      ]);
      expect(COURT_ROLL_COLUMNS.map((c) => c.label)).toEqual(headings);

      // Mixed refs wrapped in bdi dir="ltr"
      expect(html).toContain('<bdi dir="ltr" class="court-roll-ref">0042/2026</bdi>');
      expect(html).toContain('<bdi dir="ltr" class="court-roll-ref">A-0015/2025</bdi>');

      // Arabic-Indic digits on period, divider, and daily sequence
      expect(html).toContain(data.periodTitleAr);
      expect(html).toContain(data.dayGroups[0].hearingDateArabic);
      expect(html).toContain('<td class="court-roll-seq">١</td>');
      expect(html).toContain('<td class="court-roll-seq">٢</td>');

      // Multi-client list markup
      expect(html).toContain('<ul class="court-roll-party-list">');

      // Zero ellipsis anywhere; zero overflow: hidden outside .court-roll-sr-only
      expect(html).not.toMatch(/text-overflow\s*:\s*ellipsis/i);
      const htmlWithoutSrOnly = html.replace(
        /\.court-roll-sheet\s+\.court-roll-sr-only\s*\{[\s\S]*?\}/,
        ''
      );
      expect(htmlWithoutSrOnly).not.toMatch(/overflow\s*:\s*hidden/i);

      // Literally empty columns 7 and 8 on every row
      const rowMatches = Array.from(
        html.matchAll(/<tr class="court-roll-row">([\s\S]*?)<\/tr>/g)
      );
      expect(rowMatches).toHaveLength(2);
      for (const rowMatch of rowMatches) {
        const tds = Array.from(rowMatch[1].matchAll(/<td\b[^>]*>[\s\S]*?<\/td>/g)).map((m) => m[0]);
        expect(tds).toHaveLength(8);
        expect(tds[6]).toBe('<td class="court-roll-blank-cell"></td>');
        expect(tds[7]).toBe('<td class="court-roll-blank-cell"></td>');
      }

      // Zero outcome/secret leakage and office-name-only heading
      expect(html).toContain('<h1 class="court-roll-office">مكتب العدالة للمحاماة</h1>');
      expect(html).not.toContain('court-roll-lawyer');
      expect(html).not.toContain('court-roll-contact');
      expect(html).not.toContain('الأستاذ أحمد المحامي');
      expect(html).not.toContain('01000000000');
      expect(html).not.toContain('office@example.test');
      expect(html).not.toContain('القاهرة - وسط البلد');
      expect(html).not.toContain('ROLL-FORBIDDEN-999');
      expect(html).not.toContain('DECISION-FORBIDDEN-888');
      expect(html).not.toContain('PURPOSE-FORBIDDEN-777');
    });

    it('escapes HTML special characters and throws ExportValidationError when exceedsLimit is true', () => {
      const xssData = makeRollData();
      xssData.officeHeading.officeName = '<script>alert("x")</script>';
      xssData.dayGroups[0].courtGroups[0].rows[0].clients[0].name = 'موكل <b>خطر</b>';
      const xssHtml = renderCourtRollPrintHtml(xssData);
      expect(xssHtml).not.toContain('<script>');
      expect(xssHtml).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
      expect(xssHtml).toContain('موكل &lt;b&gt;خطر&lt;/b&gt;');

      const overLimit = makeRollData({
        exceedsLimit: true,
        dayGroups: [],
        totalRowCount: 301,
        totalRowCountArabic: '٣٠١',
        limitResolution: {
          messageAr: 'تجاوز عدد الجلسات الحد الأقصى المسموح.',
          maxRows: COURT_ROLL_MAX_ROWS,
          totalRowCount: 301,
          courtCounts: [],
          suggestedDateSplits: [],
        },
      });
      expect(() => renderCourtRollPrintHtml(overLimit)).toThrow(ExportValidationError);
    });
  });
});