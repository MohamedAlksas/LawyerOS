import { z } from 'zod';
import type {
  HearingStatus,
  MigrationVerificationStatus,
  ProceedingInstance,
  ProceedingLegalCapacity,
} from '@prisma/client';
import { validateStrictCalendarDate } from '@/lib/cairo-date';

export const COURT_ROLL_MAX_ROWS = 300;

export const COURT_ROLL_DATE_PRESETS = [
  'TODAY',
  'TOMORROW',
  'THIS_WEEK',
  'NEXT_WEEK',
  'CUSTOM',
] as const;

export type CourtRollDatePreset = (typeof COURT_ROLL_DATE_PRESETS)[number];

const optionalUuidSchema = z.preprocess(
  (v) =>
    v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
      ? undefined
      : v,
  z.string().uuid('معرف المحكمة غير صالح.').optional()
);

const optionalCalendarDateSchema = z.preprocess(
  (v) =>
    v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
      ? undefined
      : typeof v === 'string'
        ? v.trim()
        : v,
  z
    .string()
    .refine((val) => validateStrictCalendarDate(val), {
      message: 'صيغة التاريخ غير صالحة (YYYY-MM-DD).',
    })
    .optional()
);

export const courtRollRequestSchema = z
  .object({
    preset: z.enum(COURT_ROLL_DATE_PRESETS).default('TODAY'),
    dateFrom: optionalCalendarDateSchema,
    dateTo: optionalCalendarDateSchema,
    courtId: optionalUuidSchema,
    expectedSnapshotHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/, 'بصمة معاينة رول الجلسات غير صالحة.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.preset === 'CUSTOM') {
      if (!data.dateFrom) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dateFrom'],
          message: 'يرجى تحديد تاريخ البداية للفترة المخصصة.',
        });
      }
      if (!data.dateTo) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dateTo'],
          message: 'يرجى تحديد تاريخ النهاية للفترة المخصصة.',
        });
      }
    }
    if (data.dateFrom && data.dateTo && data.dateFrom > data.dateTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dateTo'],
        message: 'تاريخ النهاية يجب أن يكون مساوياً أو لاحقاً لتاريخ البداية.',
      });
    }
  });

export type CourtRollRequestInput = z.input<typeof courtRollRequestSchema>;
export type ParsedCourtRollRequest = z.output<typeof courtRollRequestSchema>;

export type CourtRollPreviousHearingStatus =
  | 'RESOLVED'
  | 'FIRST_HEARING'
  | 'NO_PRIOR_HEARING'
  | 'AMBIGUOUS_SAME_DAY'
  | 'CANCELLED_ONLY'
  | 'UNVERIFIED_HISTORY';

export type CourtRollPreviousResolutionSource =
  | 'ADJOURNED_TO'
  | 'RESCHEDULED_TO'
  | 'SUPERSEDES_HEARING_ID'
  | 'CHRONOLOGICAL'
  | 'NONE';

export type CourtRollHistoryWarningCode =
  | 'UNVERIFIED_HISTORY'
  | 'NO_PRIOR_HEARING'
  | 'AMBIGUOUS_SAME_DAY'
  | 'CANCELLED_ONLY'
  | 'PRIOR_HEARING_RESULT_MISSING'
  | 'PRIOR_RESCHEDULED_LINK';

export interface CourtRollPartyCapacityDTO {
  matterPartyId: string;
  partyId: string;
  name: string;
  capacityText: string | null;
  legalCapacity: ProceedingLegalCapacity | null;
  capacitySource: 'PROCEEDING_PARTY' | 'NONE';
  isPrimaryContact: boolean;
}

export interface CourtRollPreviousHearingDTO {
  status: CourtRollPreviousHearingStatus;
  resolutionSource: CourtRollPreviousResolutionSource;
  priorHearingId: string | null;
  priorHearingDate: string | null;
  priorHearingDateArabic: string | null;
  priorHearingStatus: HearingStatus | null;
  priorResult: string | null;
  priorResultRevision: number | null;
  priorResultRecorded: boolean;
  displayTextAr: string;
  historyWarningCode: CourtRollHistoryWarningCode | null;
  historyWarningAr: string | null;
  notesAr: string | null;
  candidateCount?: number;
}

export interface CourtRollRowDTO {
  dailySequence: number;
  dailySequenceArabic: string;
  hearingId: string;
  hearingDate: string;
  hearingDateArabic: string;
  hearingTime: string | null;
  hearingTimeDisplay: string;
  hearingStatus: 'SCHEDULED' | 'COMPLETED';
  hearingStatusLabel: string;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  paperLocationName: string | null;
  paperFileCode: string | null;
  matterVerificationStatus: MigrationVerificationStatus | null;
  proceedingId: string;
  proceedingInstance: ProceedingInstance;
  courtId: string;
  courtName: string;
  circuit: string | null;
  registerType: string | null;
  caseNumberText: string | null;
  caseYearLabel: string | null;
  caseNumberLabel: string;
  courtHall: string | null;
  purpose: string | null;
  clients: CourtRollPartyCapacityDTO[];
  opponents: CourtRollPartyCapacityDTO[];
  previousHearing: CourtRollPreviousHearingDTO;
}

export interface CourtRollCourtGroupDTO {
  courtId: string;
  courtName: string;
  rowCount: number;
  rowCountArabic: string;
  rows: CourtRollRowDTO[];
}

export interface CourtRollDayGroupDTO {
  hearingDate: string;
  hearingDateArabic: string;
  rowCount: number;
  rowCountArabic: string;
  courtGroups: CourtRollCourtGroupDTO[];
}

export interface CourtRollOfficeHeadingDTO {
  officeName: string;
  lawyerName: string | null;
  contactLine: string | null;
  address: string | null;
  usedFallback: boolean;
  fallbackNoticeAr: string | null;
  settingsHref: '/settings/reference';
}

export interface CourtRollCourtCountDTO {
  courtId: string;
  courtName: string;
  count: number;
  countArabic: string;
}

export interface CourtRollSuggestedDateSplitDTO {
  dateFrom: string;
  dateTo: string;
  count: number;
  countArabic: string;
  exceedsSingleDayLimit: boolean;
  labelAr: string;
}

export interface CourtRollLimitResolutionDTO {
  messageAr: string;
  maxRows: number;
  totalRowCount: number;
  courtCounts: CourtRollCourtCountDTO[];
  suggestedDateSplits: CourtRollSuggestedDateSplitDTO[];
}

export interface CourtRollDataDTO {
  schemaVersion: 1;
  snapshotHash: string;
  periodTitleAr: string;
  generatedAtIso: string;
  generatedAtArabic: string;
  generatedById: string;
  generatedByName: string;
  officeHeading: CourtRollOfficeHeadingDTO;
  filters: {
    preset: CourtRollDatePreset;
    dateFrom: string;
    dateTo: string;
    courtId: string | null;
    courtName: string | null;
  };
  totalRowCount: number;
  totalRowCountArabic: string;
  maxRows: number;
  exceedsLimit: boolean;
  limitResolution: CourtRollLimitResolutionDTO | null;
  dayGroups: CourtRollDayGroupDTO[];
  warnings: string[];
  privacyNotice: string;
}

export interface PriorHearingLinkEdge {
  fromHearingId: string;
  toHearingId: string;
  relation: 'ADJOURNED_TO' | 'RESCHEDULED_TO';
}

export interface PriorHearingCandidate {
  id: string;
  proceedingId: string;
  hearingDate: string;
  status: HearingStatus;
  supersedesHearingId: string | null;
  rescheduleReason: string | null;
  cancellationReason: string | null;
  priorResultSummary: string | null;
  priorResultText: string | null;
  priorResultRevision: number | null;
}

export interface ResolvePreviousHearingInput {
  targetHearing: {
    id: string;
    proceedingId: string;
    hearingDate: string;
    supersedesHearingId: string | null;
  };
  matterVerificationStatus: MigrationVerificationStatus | null;
  sameProceedingHearings: PriorHearingCandidate[];
  sameProceedingLinks: PriorHearingLinkEdge[];
}

export class CourtRollSnapshotChangedError extends Error {
  public readonly code = 'SNAPSHOT_CHANGED';
  public readonly currentSnapshotHash: string;

  constructor(
    currentSnapshotHash: string,
    message = 'تغيّرت بيانات رول الجلسات منذ آخر معاينة. يرجى تحديث المعاينة قبل الطباعة.'
  ) {
    super(message);
    this.name = 'CourtRollSnapshotChangedError';
    this.currentSnapshotHash = currentSnapshotHash;
  }
}