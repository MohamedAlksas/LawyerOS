import crypto from 'node:crypto';
import {
  Prisma,
  type HearingStatus,
  type PrismaClient,
  type ProceedingLegalCapacity,
} from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  CAIRO_TIMEZONE,
  addCairoDays,
  formatCairoInstantArabic,
  formatTimeOrUnspecified,
  formatUtcDateToIsoDate,
  getCairoTodayDateString,
  getCairoWeekRange,
  validateStrictCalendarDate,
} from '@/lib/cairo-date';
import { canonicalizeJson } from '@/lib/idempotency';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import {
  COURT_ROLL_MAX_ROWS,
  CourtRollSnapshotChangedError,
  courtRollRequestSchema,
  type CourtRollCourtCountDTO,
  type CourtRollCourtGroupDTO,
  type CourtRollDataDTO,
  type CourtRollDatePreset,
  type CourtRollDayGroupDTO,
  type CourtRollLimitResolutionDTO,
  type CourtRollOfficeHeadingDTO,
  type CourtRollPartyCapacityDTO,
  type CourtRollPreviousHearingDTO,
  type CourtRollRequestInput,
  type CourtRollRowDTO,
  type CourtRollSuggestedDateSplitDTO,
  type PriorHearingCandidate,
  type PriorHearingLinkEdge,
  type ResolvePreviousHearingInput,
} from './court-roll-types';
import { HEARING_STATUS_AR } from './export-labels';
import {
  ExportNotFoundError,
  ExportRenderError,
  ExportValidationError,
} from './export-types';

export const COURT_ROLL_PRIVACY_NOTICE_AR =
  'هذا الكشف يحتوي على بيانات سرية تخص المكتب والموكلين. يُولَّد للطباعة الفورية ولا يُحفظ داخل النظام أو في المتصفح.';

const DEFAULT_OFFICE_NAME = 'مكتب المحاماة';
const OFFICE_SETTINGS_FALLBACK_NOTICE_AR =
  'اسم المكتب في الترويسة افتراضي. يمكنك تحديث اسم المكتب من إعدادات المكتب.';

function formatArabicIndicCount(
  count: number,
  forms: { singular: string; dual: string; plural: string; elevenTo99: string; other: string }
): string {
  const mod100 = count % 100;
  if (count === 1) return forms.singular;
  if (count === 2) return forms.dual;
  const digits = toArabicIndicDigits(count);
  if (mod100 >= 3 && mod100 <= 10) return `${digits} ${forms.plural}`;
  if (mod100 >= 11 && mod100 <= 99) return `${digits} ${forms.elevenTo99}`;
  return `${digits} ${forms.other}`;
}

function formatArabicIndicHearingsCount(count: number): string {
  return formatArabicIndicCount(count, {
    singular: 'جلسة واحدة',
    dual: 'جلستان',
    plural: 'جلسات',
    elevenTo99: 'جلسة',
    other: 'جلسة',
  });
}

function formatArabicIndicDaysCount(count: number): string {
  return formatArabicIndicCount(count, {
    singular: 'يوم واحد',
    dual: 'يومان',
    plural: 'أيام',
    elevenTo99: 'يوماً',
    other: 'يوم',
  });
}

const LEGAL_CAPACITY_LABELS_AR: Record<ProceedingLegalCapacity, string> = {
  PLAINTIFF: 'مدعي',
  DEFENDANT: 'مدعى عليه',
  APPELLANT: 'مستأنف',
  APPELLEE: 'مستأنف ضده',
  INTERVENOR: 'متدخل',
  OTHER: 'صفة أخرى',
};

const MAX_RESCHEDULE_CHAIN_DEPTH = 50;
const COURT_ROLL_TX_TIMEOUT_MS = 30_000;
const MAX_TRANSIENT_TX_ATTEMPTS = 3;

export interface BuildCourtRollDataOptions {
  prisma?: PrismaClient;
  now?: Date;
  maxRows?: number;
}

export function toArabicIndicDigits(value: string | number): string {
  return String(value).replace(/[0-9]/g, (digit) =>
    String.fromCharCode(0x0660 + Number(digit))
  );
}

export function formatCairoDateArabicIndic(
  ymd: string,
  opts?: { includeWeekday?: boolean }
): string {
  const trimmed = ymd.trim();
  if (!validateStrictCalendarDate(trimmed)) {
    return toArabicIndicDigits(trimmed);
  }
  const [yearStr, monthStr, dayStr] = trimmed.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const day = parseInt(dayStr, 10);
  const noonUtc = new Date(Date.UTC(2000, month - 1, day, 12, 0, 0));
  noonUtc.setUTCFullYear(year);

  const formatted = new Intl.DateTimeFormat('ar-EG', {
    timeZone: CAIRO_TIMEZONE,
    calendar: 'gregory',
    numberingSystem: 'arab',
    ...(opts?.includeWeekday ? { weekday: 'long' } : {}),
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(noonUtc);

  return toArabicIndicDigits(formatted);
}

export function buildPeriodTitleArabic(dateFrom: string, dateTo: string): string {
  if (dateFrom === dateTo) {
    return `رول الجلسات ليوم ${formatCairoDateArabicIndic(dateFrom, { includeWeekday: true })}`;
  }
  return `رول الجلسات في الفترة من ${formatCairoDateArabicIndic(dateFrom, { includeWeekday: true })} وحتى ${formatCairoDateArabicIndic(dateTo, { includeWeekday: true })}`;
}

export function resolveCourtRollDateRange(
  input: { preset?: CourtRollDatePreset; dateFrom?: string; dateTo?: string },
  now: Date = new Date()
): { preset: CourtRollDatePreset; dateFrom: string; dateTo: string } {
  const preset: CourtRollDatePreset = input.preset ?? 'TODAY';
  const cairoToday = getCairoTodayDateString(now);

  switch (preset) {
    case 'TODAY':
      return { preset, dateFrom: cairoToday, dateTo: cairoToday };
    case 'TOMORROW': {
      const tomorrow = addCairoDays(cairoToday, 1);
      return { preset, dateFrom: tomorrow, dateTo: tomorrow };
    }
    case 'THIS_WEEK': {
      const { startDate, endDate } = getCairoWeekRange(cairoToday);
      return { preset, dateFrom: startDate, dateTo: endDate };
    }
    case 'NEXT_WEEK': {
      const { startDate, endDate } = getCairoWeekRange(addCairoDays(cairoToday, 7));
      return { preset, dateFrom: startDate, dateTo: endDate };
    }
    case 'CUSTOM': {
      const dateFrom = input.dateFrom?.trim() ?? '';
      const dateTo = input.dateTo?.trim() ?? '';
      if (!dateFrom || !validateStrictCalendarDate(dateFrom)) {
        throw new ExportValidationError('تاريخ البداية غير صالح أو مفقود.', {
          dateFrom: 'يرجى تحديد تاريخ بداية صالح بصيغة YYYY-MM-DD.',
        });
      }
      if (!dateTo || !validateStrictCalendarDate(dateTo)) {
        throw new ExportValidationError('تاريخ النهاية غير صالح أو مفقود.', {
          dateTo: 'يرجى تحديد تاريخ نهاية صالح بصيغة YYYY-MM-DD.',
        });
      }
      if (dateFrom > dateTo) {
        throw new ExportValidationError(
          'تاريخ النهاية يجب أن يكون مساوياً أو لاحقاً لتاريخ البداية.',
          { dateTo: 'تاريخ النهاية يجب أن يكون مساوياً أو لاحقاً لتاريخ البداية.' }
        );
      }
      return { preset: 'CUSTOM', dateFrom, dateTo };
    }
  }
}

function buildOfficeHeading(
  row: {
    officeName: string;
  } | null
): CourtRollOfficeHeadingDTO {
  const trimmedName = row?.officeName?.trim() || '';
  const officeName = trimmedName || DEFAULT_OFFICE_NAME;
  const usedFallback = !row || !trimmedName || officeName === DEFAULT_OFFICE_NAME;

  return {
    officeName,
    usedFallback,
    fallbackNoticeAr: usedFallback ? OFFICE_SETTINGS_FALLBACK_NOTICE_AR : null,
    settingsHref: '/settings/reference',
  };
}

function pickMaxHearingDate(candidates: PriorHearingCandidate[]): PriorHearingCandidate[] {
  if (candidates.length === 0) return [];
  let maxDate = candidates[0].hearingDate;
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].hearingDate > maxDate) {
      maxDate = candidates[i].hearingDate;
    }
  }
  return candidates.filter((c) => c.hearingDate === maxDate);
}

function extractPriorResult(
  candidate: PriorHearingCandidate,
  targetHearingId: string
): {
  priorResult: string | null;
  priorResultRevision: number | null;
  priorResultRecorded: boolean;
} {
  if (candidate.id === targetHearingId) {
    return {
      priorResult: null,
      priorResultRevision: null,
      priorResultRecorded: false,
    };
  }
  const text =
    candidate.priorResultSummary?.trim() ||
    candidate.priorResultText?.trim() ||
    null;
  const recorded = text !== null || candidate.priorResultRevision !== null;
  return {
    priorResult: text,
    priorResultRevision: candidate.priorResultRevision ?? null,
    priorResultRecorded: recorded,
  };
}

function formatRescheduleChainNote(node: PriorHearingCandidate | undefined): string | null {
  if (!node) return null;
  const dateAr = formatCairoDateArabicIndic(node.hearingDate);
  const reason = node.rescheduleReason?.trim();
  return reason
    ? `أُعيدت جدولتها من ${dateAr} — ${reason}`
    : `أُعيدت جدولتها من ${dateAr}`;
}

function uniqueCandidatesById(
  ids: string[],
  byId: Map<string, PriorHearingCandidate>,
  targetHearingId: string
): PriorHearingCandidate[] {
  const seen = new Set<string>();
  const out: PriorHearingCandidate[] = [];
  for (const id of ids) {
    if (id === targetHearingId || seen.has(id)) continue;
    const node = byId.get(id);
    if (!node) continue;
    seen.add(id);
    out.push(node);
  }
  return out;
}

/**
 * Resolves the previous hearing context strictly within a single proceeding.
 * Never crosses parent/appeal proceeding boundaries and never leaks target hearing data.
 */
export function resolvePreviousHearingForRow(
  input: ResolvePreviousHearingInput
): CourtRollPreviousHearingDTO {
  const { targetHearing, matterVerificationStatus } = input;
  const byId = new Map<string, PriorHearingCandidate>();
  for (const candidate of input.sameProceedingHearings) {
    if (candidate.proceedingId !== targetHearing.proceedingId) continue;
    byId.set(candidate.id, candidate);
  }

  const inboundAdj = new Map<string, string[]>();
  const inboundResched = new Map<string, string[]>();
  for (const edge of input.sameProceedingLinks) {
    const validFrom = edge.fromHearingId === targetHearing.id || byId.has(edge.fromHearingId);
    const validTo = edge.toHearingId === targetHearing.id || byId.has(edge.toHearingId);
    if (!validFrom || !validTo) continue;

    if (edge.relation === 'ADJOURNED_TO') {
      const list = inboundAdj.get(edge.toHearingId) ?? [];
      list.push(edge.fromHearingId);
      inboundAdj.set(edge.toHearingId, list);
    } else if (edge.relation === 'RESCHEDULED_TO') {
      const list = inboundResched.get(edge.toHearingId) ?? [];
      list.push(edge.fromHearingId);
      inboundResched.set(edge.toHearingId, list);
    }
  }

  const rescheduleChain: string[] = [targetHearing.id];
  const rescheduleVisited = new Set<string>([targetHearing.id]);
  for (
    let i = 0;
    i < rescheduleChain.length && rescheduleChain.length < MAX_RESCHEDULE_CHAIN_DEPTH;
    i++
  ) {
    const currentId = rescheduleChain[i];
    const nextIds: string[] = [...(inboundResched.get(currentId) ?? [])];
    const supersededId =
      currentId === targetHearing.id
        ? targetHearing.supersedesHearingId
        : byId.get(currentId)?.supersedesHearingId ?? null;
    if (supersededId) {
      nextIds.push(supersededId);
    }

    for (const prevId of nextIds) {
      if (rescheduleVisited.has(prevId) || !byId.has(prevId)) continue;
      rescheduleVisited.add(prevId);
      rescheduleChain.push(prevId);
      if (rescheduleChain.length >= MAX_RESCHEDULE_CHAIN_DEPTH) break;
    }
  }

  const rescheduleAncestors = rescheduleChain.slice(1);
  const directRescheduleNode =
    rescheduleAncestors.length > 0 ? byId.get(rescheduleAncestors[0]) : undefined;

  let adjCandidates = uniqueCandidatesById(
    inboundAdj.get(targetHearing.id) ?? [],
    byId,
    targetHearing.id
  );
  let viaRescheduleNote: string | null = null;
  if (adjCandidates.length === 0 && rescheduleAncestors.length > 0) {
    const ancestorAdjIds: string[] = [];
    for (const ancestorId of rescheduleAncestors) {
      ancestorAdjIds.push(...(inboundAdj.get(ancestorId) ?? []));
    }
    adjCandidates = uniqueCandidatesById(ancestorAdjIds, byId, targetHearing.id);
    if (adjCandidates.length > 0) {
      viaRescheduleNote = formatRescheduleChainNote(directRescheduleNode);
    }
  }

  if (adjCandidates.length > 0) {
    const substantiveAdj = adjCandidates.filter((c) => c.status !== 'CANCELLED');
    const pool = substantiveAdj.length > 0 ? substantiveAdj : adjCandidates;
    const latest = pickMaxHearingDate(pool);
    const maxDate = latest[0].hearingDate;
    const maxDateAr = formatCairoDateArabicIndic(maxDate);

    if (latest.length > 1) {
      return {
        status: 'AMBIGUOUS_SAME_DAY',
        resolutionSource: 'ADJOURNED_TO',
        priorHearingId: null,
        priorHearingDate: maxDate,
        priorHearingDateArabic: maxDateAr,
        priorHearingStatus: null,
        priorResult: null,
        priorResultRevision: null,
        priorResultRecorded: false,
        displayTextAr: '',
        historyWarningCode: 'AMBIGUOUS_SAME_DAY',
        historyWarningAr: `توجد ${toArabicIndicDigits(latest.length)} جلسات تأجيل سابقة في نفس التاريخ (${maxDateAr})؛ يرجى المراجعة قبل الطباعة.`,
        notesAr: viaRescheduleNote,
        candidateCount: latest.length,
      };
    }

    const prior = latest[0];
    const priorResultInfo = extractPriorResult(prior, targetHearing.id);

    if (prior.status === 'CANCELLED' && !priorResultInfo.priorResultRecorded) {
      return {
        status: 'CANCELLED_ONLY',
        resolutionSource: 'ADJOURNED_TO',
        priorHearingId: prior.id,
        priorHearingDate: prior.hearingDate,
        priorHearingDateArabic: maxDateAr,
        priorHearingStatus: prior.status,
        priorResult: null,
        priorResultRevision: null,
        priorResultRecorded: false,
        displayTextAr: '',
        historyWarningCode: 'CANCELLED_ONLY',
        historyWarningAr: `أقرب جلسة سابقة مرتبطة (${maxDateAr}) ملغاة فقط ولا توجد نتيجة سابقة مكتملة.`,
        notesAr: prior.cancellationReason?.trim() || viaRescheduleNote,
      };
    }

    if (priorResultInfo.priorResult) {
      return {
        status: 'RESOLVED',
        resolutionSource: 'ADJOURNED_TO',
        priorHearingId: prior.id,
        priorHearingDate: prior.hearingDate,
        priorHearingDateArabic: maxDateAr,
        priorHearingStatus: prior.status,
        priorResult: priorResultInfo.priorResult,
        priorResultRevision: priorResultInfo.priorResultRevision,
        priorResultRecorded: true,
        displayTextAr: `${maxDateAr} — ${priorResultInfo.priorResult}`,
        historyWarningCode: null,
        historyWarningAr: null,
        notesAr: viaRescheduleNote,
      };
    }

    return {
      status: 'RESOLVED',
      resolutionSource: 'ADJOURNED_TO',
      priorHearingId: prior.id,
      priorHearingDate: prior.hearingDate,
      priorHearingDateArabic: maxDateAr,
      priorHearingStatus: prior.status,
      priorResult: null,
      priorResultRevision: priorResultInfo.priorResultRevision,
      priorResultRecorded: priorResultInfo.priorResultRecorded,
      displayTextAr: maxDateAr,
      historyWarningCode: 'PRIOR_HEARING_RESULT_MISSING',
      historyWarningAr: 'لم تُسجّل نتيجة الجلسة السابقة بعد.',
      notesAr: viaRescheduleNote,
    };
  }

  const directReschedCandidates = uniqueCandidatesById(
    inboundResched.get(targetHearing.id) ?? [],
    byId,
    targetHearing.id
  );
  if (directReschedCandidates.length > 0) {
    const latest = pickMaxHearingDate(directReschedCandidates);
    const maxDate = latest[0].hearingDate;
    const maxDateAr = formatCairoDateArabicIndic(maxDate);

    if (latest.length > 1) {
      return {
        status: 'AMBIGUOUS_SAME_DAY',
        resolutionSource: 'RESCHEDULED_TO',
        priorHearingId: null,
        priorHearingDate: maxDate,
        priorHearingDateArabic: maxDateAr,
        priorHearingStatus: null,
        priorResult: null,
        priorResultRevision: null,
        priorResultRecorded: false,
        displayTextAr: '',
        historyWarningCode: 'AMBIGUOUS_SAME_DAY',
        historyWarningAr: `توجد ${toArabicIndicDigits(latest.length)} جلسات معاد جدولتها في نفس التاريخ (${maxDateAr})؛ يرجى المراجعة قبل الطباعة.`,
        notesAr: null,
        candidateCount: latest.length,
      };
    }

    const prior = latest[0];
    const reason = prior.rescheduleReason?.trim();
    return {
      status: 'RESOLVED',
      resolutionSource: 'RESCHEDULED_TO',
      priorHearingId: prior.id,
      priorHearingDate: prior.hearingDate,
      priorHearingDateArabic: maxDateAr,
      priorHearingStatus: prior.status,
      priorResult: null,
      priorResultRevision: null,
      priorResultRecorded: false,
      displayTextAr: maxDateAr,
      historyWarningCode: 'PRIOR_RESCHEDULED_LINK',
      historyWarningAr: 'هذه الجلسة مُعاد جدولتها ولا توجد نتيجة تأجيل سابقة مرتبطة بها.',
      notesAr: reason
        ? `أُعيدت جدولتها — ${reason}`
        : 'أُعيدت جدولتها دون تسجيل سبب إضافي.',
    };
  }

  if (
    targetHearing.supersedesHearingId &&
    targetHearing.supersedesHearingId !== targetHearing.id &&
    byId.has(targetHearing.supersedesHearingId)
  ) {
    const prior = byId.get(targetHearing.supersedesHearingId)!;
    const dateAr = formatCairoDateArabicIndic(prior.hearingDate);
    const reason = prior.rescheduleReason?.trim();
    return {
      status: 'RESOLVED',
      resolutionSource: 'SUPERSEDES_HEARING_ID',
      priorHearingId: prior.id,
      priorHearingDate: prior.hearingDate,
      priorHearingDateArabic: dateAr,
      priorHearingStatus: prior.status,
      priorResult: null,
      priorResultRevision: null,
      priorResultRecorded: false,
      displayTextAr: dateAr,
      historyWarningCode: 'PRIOR_RESCHEDULED_LINK',
      historyWarningAr: 'هذه الجلسة تحل محل جلسة سابقة ولا توجد نتيجة تأجيل مسجلة.',
      notesAr: reason
        ? `تحل محل جلسة معاد جدولتها — ${reason}`
        : 'تحل محل جلسة سابقة دون رابط تأجيل صريح.',
    };
  }

  const sameDayUnlinked: PriorHearingCandidate[] = [];
  const earlierSubstantive: PriorHearingCandidate[] = [];
  const earlierCancelled: PriorHearingCandidate[] = [];

  for (const candidate of Array.from(byId.values())) {
    if (candidate.id === targetHearing.id || rescheduleVisited.has(candidate.id)) {
      continue;
    }
    if (candidate.hearingDate === targetHearing.hearingDate) {
      if (candidate.status === 'SCHEDULED' || candidate.status === 'COMPLETED') {
        sameDayUnlinked.push(candidate);
      }
    } else if (candidate.hearingDate < targetHearing.hearingDate) {
      if (candidate.status === 'SCHEDULED' || candidate.status === 'COMPLETED') {
        earlierSubstantive.push(candidate);
      } else if (candidate.status === 'CANCELLED') {
        earlierCancelled.push(candidate);
      }
    }
  }

  if (sameDayUnlinked.length > 0) {
    const dateAr = formatCairoDateArabicIndic(targetHearing.hearingDate);
    const totalSameDay = sameDayUnlinked.length + 1;
    return {
      status: 'AMBIGUOUS_SAME_DAY',
      resolutionSource: 'CHRONOLOGICAL',
      priorHearingId: null,
      priorHearingDate: targetHearing.hearingDate,
      priorHearingDateArabic: dateAr,
      priorHearingStatus: null,
      priorResult: null,
      priorResultRevision: null,
      priorResultRecorded: false,
      displayTextAr: '',
      historyWarningCode: 'AMBIGUOUS_SAME_DAY',
      historyWarningAr: `توجد ${toArabicIndicDigits(totalSameDay)} جلسات في نفس اليوم (${dateAr}) لهذا القيد دون ربط صريح؛ يرجى المراجعة قبل الطباعة.`,
      notesAr: null,
      candidateCount: totalSameDay,
    };
  }

  if (earlierSubstantive.length > 0) {
    const latest = pickMaxHearingDate(earlierSubstantive);
    const maxDate = latest[0].hearingDate;
    const maxDateAr = formatCairoDateArabicIndic(maxDate);

    if (latest.length > 1) {
      return {
        status: 'AMBIGUOUS_SAME_DAY',
        resolutionSource: 'CHRONOLOGICAL',
        priorHearingId: null,
        priorHearingDate: maxDate,
        priorHearingDateArabic: maxDateAr,
        priorHearingStatus: null,
        priorResult: null,
        priorResultRevision: null,
        priorResultRecorded: false,
        displayTextAr: '',
        historyWarningCode: 'AMBIGUOUS_SAME_DAY',
        historyWarningAr: `توجد ${toArabicIndicDigits(latest.length)} جلسات في نفس التاريخ السابق (${maxDateAr}) دون ربط صريح؛ يرجى المراجعة قبل الطباعة.`,
        notesAr: null,
        candidateCount: latest.length,
      };
    }

    const prior = latest[0];
    const priorResultInfo = extractPriorResult(prior, targetHearing.id);
    if (priorResultInfo.priorResult) {
      return {
        status: 'RESOLVED',
        resolutionSource: 'CHRONOLOGICAL',
        priorHearingId: prior.id,
        priorHearingDate: prior.hearingDate,
        priorHearingDateArabic: maxDateAr,
        priorHearingStatus: prior.status,
        priorResult: priorResultInfo.priorResult,
        priorResultRevision: priorResultInfo.priorResultRevision,
        priorResultRecorded: true,
        displayTextAr: `${maxDateAr} — ${priorResultInfo.priorResult}`,
        historyWarningCode: null,
        historyWarningAr: null,
        notesAr: null,
      };
    }

    return {
      status: 'RESOLVED',
      resolutionSource: 'CHRONOLOGICAL',
      priorHearingId: prior.id,
      priorHearingDate: prior.hearingDate,
      priorHearingDateArabic: maxDateAr,
      priorHearingStatus: prior.status,
      priorResult: null,
      priorResultRevision: priorResultInfo.priorResultRevision,
      priorResultRecorded: priorResultInfo.priorResultRecorded,
      displayTextAr: maxDateAr,
      historyWarningCode: 'PRIOR_HEARING_RESULT_MISSING',
      historyWarningAr: 'لم تُسجّل نتيجة الجلسة السابقة بعد.',
      notesAr: null,
    };
  }

  if (earlierCancelled.length > 0) {
    const latestCancelled = pickMaxHearingDate(earlierCancelled);
    const maxDate = latestCancelled[0].hearingDate;
    const maxDateAr = formatCairoDateArabicIndic(maxDate);
    return {
      status: 'CANCELLED_ONLY',
      resolutionSource: 'CHRONOLOGICAL',
      priorHearingId: latestCancelled.length === 1 ? latestCancelled[0].id : null,
      priorHearingDate: maxDate,
      priorHearingDateArabic: maxDateAr,
      priorHearingStatus: 'CANCELLED',
      priorResult: null,
      priorResultRevision: null,
      priorResultRecorded: false,
      displayTextAr: '',
      historyWarningCode: 'CANCELLED_ONLY',
      historyWarningAr: `لا توجد جلسة سابقة مكتملة؛ أقرب جلسة سابقة (${maxDateAr}) ملغاة فقط.`,
      notesAr:
        latestCancelled.length === 1
          ? latestCancelled[0].cancellationReason?.trim() || null
          : null,
      ...(latestCancelled.length > 1 ? { candidateCount: latestCancelled.length } : {}),
    };
  }

  if (
    matterVerificationStatus === 'UNREVIEWED' ||
    matterVerificationStatus === 'DISPUTED'
  ) {
    return {
      status: 'UNVERIFIED_HISTORY',
      resolutionSource: 'NONE',
      priorHearingId: null,
      priorHearingDate: null,
      priorHearingDateArabic: null,
      priorHearingStatus: null,
      priorResult: null,
      priorResultRevision: null,
      priorResultRecorded: false,
      displayTextAr: '',
      historyWarningCode: 'UNVERIFIED_HISTORY',
      historyWarningAr:
        'سجل هذا الملف غير مراجع أو محل خلاف؛ لا يمكن الجزم بأن هذه أول جلسة.',
      notesAr: null,
    };
  }

  if (matterVerificationStatus === 'VERIFIED') {
    return {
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
    };
  }

  return {
    status: 'NO_PRIOR_HEARING',
    resolutionSource: 'NONE',
    priorHearingId: null,
    priorHearingDate: null,
    priorHearingDateArabic: null,
    priorHearingStatus: null,
    priorResult: null,
    priorResultRevision: null,
    priorResultRecorded: false,
    displayTextAr: '',
    historyWarningCode: 'NO_PRIOR_HEARING',
    historyWarningAr:
      'لا توجد جلسة سابقة مسجلة في هذا القيد؛ يرجى التأكد يدوياً قبل اعتبارها أول جلسة.',
    notesAr: null,
  };
}
function buildSuggestedDateSplits(
  dateCounts: Array<{ hearingDate: string; count: number }>,
  maxRows: number
): CourtRollSuggestedDateSplitDTO[] {
  const splits: CourtRollSuggestedDateSplitDTO[] = [];
  let binStart = '';
  let binEnd = '';
  let binCount = 0;

  const flushBin = () => {
    if (!binStart) return;
    const countArabic = toArabicIndicDigits(binCount);
    const countLabel = formatArabicIndicHearingsCount(binCount);
    const labelAr =
      binStart === binEnd
        ? `${formatCairoDateArabicIndic(binStart)} (${countLabel})`
        : `من ${formatCairoDateArabicIndic(binStart)} إلى ${formatCairoDateArabicIndic(binEnd)} (${countLabel})`;
    splits.push({
      dateFrom: binStart,
      dateTo: binEnd,
      count: binCount,
      countArabic,
      exceedsSingleDayLimit: false,
      labelAr,
    });
    binStart = '';
    binEnd = '';
    binCount = 0;
  };

  for (const day of dateCounts) {
    if (day.count <= 0) continue;
    if (day.count > maxRows) {
      flushBin();
      const countArabic = toArabicIndicDigits(day.count);
      splits.push({
        dateFrom: day.hearingDate,
        dateTo: day.hearingDate,
        count: day.count,
        countArabic,
        exceedsSingleDayLimit: true,
        labelAr: `${formatCairoDateArabicIndic(day.hearingDate)} (${formatArabicIndicHearingsCount(day.count)} — يلزم التصفية حسب المحكمة)`,
      });
      continue;
    }

    if (!binStart) {
      binStart = day.hearingDate;
      binEnd = day.hearingDate;
      binCount = day.count;
      continue;
    }

    if (binCount + day.count > maxRows) {
      flushBin();
      binStart = day.hearingDate;
      binEnd = day.hearingDate;
      binCount = day.count;
    } else {
      binEnd = day.hearingDate;
      binCount += day.count;
    }
  }

  flushBin();
  return splits;
}

function isTransientTxError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'P2034' || code === '40001' || code === '40P01') {
    return true;
  }
  const metaCode = (err as { meta?: { code?: unknown } }).meta?.code;
  return metaCode === '40001' || metaCode === '40P01';
}

function computeSnapshotHash(payload: Record<string, unknown>): string {
  return crypto
    .createHash('sha256')
    .update(canonicalizeJson(payload))
    .digest('hex');
}

function buildCaseNumberLabel(
  numberText: string | null | undefined,
  yearLabel: string | null | undefined
): string {
  const num = numberText?.trim() || null;
  const yr = yearLabel?.trim() || null;
  const parts = [num, yr].filter((p): p is string => Boolean(p));
  return parts.length > 0 ? parts.join(' / ') : 'بدون رقم قضية';
}

function mapPartyCapacity(
  mp: {
    id: string;
    partyId: string;
    isPrimaryContact: boolean;
    party: { name: string };
  },
  pp:
    | {
        capacityText: string;
        legalCapacity: ProceedingLegalCapacity | null;
      }
    | undefined
): CourtRollPartyCapacityDTO {
  if (!pp) {
    return {
      matterPartyId: mp.id,
      partyId: mp.partyId,
      name: mp.party.name,
      capacityText: null,
      legalCapacity: null,
      capacitySource: 'NONE',
      isPrimaryContact: mp.isPrimaryContact,
    };
  }
  const trimmedCapacity = pp.capacityText.trim();
  const legalLabel = pp.legalCapacity
    ? LEGAL_CAPACITY_LABELS_AR[pp.legalCapacity] ?? null
    : null;
  return {
    matterPartyId: mp.id,
    partyId: mp.partyId,
    name: mp.party.name,
    capacityText: trimmedCapacity || legalLabel,
    legalCapacity: pp.legalCapacity,
    capacitySource: 'PROCEEDING_PARTY',
    isPrimaryContact: mp.isPrimaryContact,
  };
}

function collectRollWarnings(
  officeHeading: CourtRollOfficeHeadingDTO,
  dayGroups: CourtRollDayGroupDTO[]
): string[] {
  const warnings: string[] = [];
  if (officeHeading.usedFallback && officeHeading.fallbackNoticeAr) {
    warnings.push(officeHeading.fallbackNoticeAr);
  }

  let unverifiedCount = 0;
  let noPriorCount = 0;
  let ambiguousCount = 0;
  let cancelledOnlyCount = 0;
  let missingPriorResultCount = 0;
  let rescheduledLinkCount = 0;
  let multiCourtConflictDays = 0;

  for (const day of dayGroups) {
    if (day.courtGroups.length >= 2) {
      multiCourtConflictDays += 1;
    }
    for (const cg of day.courtGroups) {
      for (const row of cg.rows) {
        switch (row.previousHearing.historyWarningCode) {
          case 'UNVERIFIED_HISTORY':
            unverifiedCount += 1;
            break;
          case 'NO_PRIOR_HEARING':
            noPriorCount += 1;
            break;
          case 'AMBIGUOUS_SAME_DAY':
            ambiguousCount += 1;
            break;
          case 'CANCELLED_ONLY':
            cancelledOnlyCount += 1;
            break;
          case 'PRIOR_HEARING_RESULT_MISSING':
            missingPriorResultCount += 1;
            break;
          case 'PRIOR_RESCHEDULED_LINK':
            rescheduledLinkCount += 1;
            break;
          default:
            break;
        }
      }
    }
  }

  if (multiCourtConflictDays > 0) {
    const dayPrep =
      multiCourtConflictDays === 1 ? 'به' : multiCourtConflictDays === 2 ? 'بهما' : 'بها';
    warnings.push(
      `تنبيه تعارض محاكم: يوجد ${formatArabicIndicDaysCount(multiCourtConflictDays)} ${dayPrep} جلسات أمام أكثر من محكمة في نفس اليوم.`
    );
  }
  if (unverifiedCount > 0) {
    warnings.push(
      `توجد ${formatArabicIndicHearingsCount(unverifiedCount)} في ملفات غير مراجعة أو محل خلاف؛ يُرجى مراجعة السجل قبل الطباعة.`
    );
  }
  if (noPriorCount > 0) {
    warnings.push(
      `توجد ${formatArabicIndicHearingsCount(noPriorCount)} بدون جلسة سابقة مسجلة وبدون تأكيد مراجعة للسجل.`
    );
  }
  if (ambiguousCount > 0) {
    warnings.push(
      `توجد ${formatArabicIndicHearingsCount(ambiguousCount)} بها أكثر من جلسة مرشحة في نفس التاريخ دون ربط صريح.`
    );
  }
  if (cancelledOnlyCount > 0) {
    warnings.push(
      `توجد ${formatArabicIndicHearingsCount(cancelledOnlyCount)} أقرب جلسة سابقة لها ملغاة فقط.`
    );
  }
  if (missingPriorResultCount > 0) {
    warnings.push(
      `توجد ${formatArabicIndicHearingsCount(missingPriorResultCount)} لم تُسجّل نتيجة جلستها السابقة بعد.`
    );
  }
  if (rescheduledLinkCount > 0) {
    warnings.push(
      `توجد ${formatArabicIndicHearingsCount(rescheduledLinkCount)} مُعاد جدولتها بدون نتيجة تأجيل سابقة مرتبطة بها.`
    );
  }

  return warnings;
}

export async function buildCourtRollData(
  actor: Actor,
  rawInput: CourtRollRequestInput,
  options?: BuildCourtRollDataOptions
): Promise<CourtRollDataDTO> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const parsedResult = courtRollRequestSchema.safeParse(rawInput);
  if (!parsedResult.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsedResult.error.issues) {
      const key = issue.path.join('.') || 'scope';
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    throw new ExportValidationError(
      parsedResult.error.issues[0]?.message || 'معايير رول الجلسات غير صالحة.',
      fieldErrors
    );
  }
  const parsed = parsedResult.data;

  const now = options?.now ?? new Date();
  const effectiveMaxRows =
    options?.maxRows !== undefined ? options.maxRows : COURT_ROLL_MAX_ROWS;
  if (!Number.isInteger(effectiveMaxRows) || effectiveMaxRows < 1) {
    throw new ExportValidationError('الحد الأقصى لعدد الجلسات غير صالح.');
  }

  const range = resolveCourtRollDateRange(
    { preset: parsed.preset, dateFrom: parsed.dateFrom, dateTo: parsed.dateTo },
    now
  );
  const periodTitleAr = buildPeriodTitleArabic(range.dateFrom, range.dateTo);
  const startUtc = new Date(`${range.dateFrom}T00:00:00.000Z`);
  const endUtc = new Date(`${range.dateTo}T00:00:00.000Z`);
  const courtFilterId = parsed.courtId ?? null;
  const prisma = options?.prisma ?? getPrismaClient();

  if (typeof prisma.$transaction !== 'function') {
    throw new ExportRenderError('تعذر بدء معاملة قراءة متسقة لرول الجلسات.');
  }

  const runReadSnapshot = async (
    tx: Prisma.TransactionClient
  ): Promise<CourtRollDataDTO> => {
    const [settingsRow, courtRow] = await Promise.all([
      tx.officeSettings.findUnique({
        where: { id: 'singleton' },
        select: {
          officeName: true,
        },
      }),
      courtFilterId
        ? tx.court.findUnique({
            where: { id: courtFilterId },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
    ]);

    if (courtFilterId && !courtRow) {
      throw new ExportNotFoundError('المحكمة المحددة غير موجودة.');
    }

    const officeHeading = buildOfficeHeading(settingsRow);

    const targetWhere: Prisma.HearingWhereInput = {
      status: { in: ['SCHEDULED', 'COMPLETED'] },
      hearingDate: {
        gte: startUtc,
        lte: endUtc,
      },
      proceeding: {
        archivedAt: null,
        ...(courtFilterId ? { courtId: courtFilterId } : {}),
        matter: {
          archivedAt: null,
          status: { not: 'ARCHIVED' },
        },
      },
    };

    const totalRowCount = await tx.hearing.count({ where: targetWhere });

    const baseMeta = {
      schemaVersion: 1 as const,
      periodTitleAr,
      generatedAtIso: now.toISOString(),
      generatedAtArabic: formatCairoInstantArabic(now),
      generatedById: actor.id,
      generatedByName: actor.name,
      officeHeading,
      filters: {
        preset: range.preset,
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        courtId: courtFilterId,
        courtName: courtRow?.name ?? null,
      },
      totalRowCount,
      totalRowCountArabic: toArabicIndicDigits(totalRowCount),
      maxRows: effectiveMaxRows,
      privacyNotice: COURT_ROLL_PRIVACY_NOTICE_AR,
    };

    if (totalRowCount > effectiveMaxRows) {
      if (parsed.expectedSnapshotHash !== undefined) {
        throw new ExportValidationError(
          `يتجاوز عدد الجلسات (${toArabicIndicDigits(totalRowCount)}) الحد الأقصى المسموح لطباعة رول الجلسات (${toArabicIndicDigits(effectiveMaxRows)} جلسة). يرجى التصفية حسب المحكمة أو تقسيم نطاق التاريخ.`
        );
      }

      const courtClause = courtFilterId
        ? Prisma.sql`AND p."courtId" = ${courtFilterId}`
        : Prisma.empty;

      const [courtCountRows, dateCountRows] = await Promise.all([
        tx.$queryRaw<Array<{ courtId: string; courtName: string; count: number }>>`
          SELECT p."courtId" AS "courtId", c."name" AS "courtName", COUNT(*)::int AS "count"
          FROM "hearing" h
          JOIN "proceeding" p ON p."id" = h."proceeding_id"
          JOIN "matter" m ON m."id" = p."matterId"
          JOIN "court" c ON c."id" = p."courtId"
          WHERE h.trashed_at IS NULL AND p.trashed_at IS NULL AND m.trashed_at IS NULL
            AND h."status"::text IN ('SCHEDULED', 'COMPLETED')
            AND h."hearing_date" >= ${range.dateFrom}::date
            AND h."hearing_date" <= ${range.dateTo}::date
            AND p."archivedAt" IS NULL
            AND m."archivedAt" IS NULL
            AND m."status"::text <> 'ARCHIVED'
            ${courtClause}
          GROUP BY p."courtId", c."name"
          ORDER BY COUNT(*) DESC, c."name" ASC, p."courtId" ASC
        `,
        tx.$queryRaw<Array<{ hearingDate: Date; count: number }>>`
          SELECT h."hearing_date" AS "hearingDate", COUNT(*)::int AS "count"
          FROM "hearing" h
          JOIN "proceeding" p ON p."id" = h."proceeding_id"
          JOIN "matter" m ON m."id" = p."matterId"
          WHERE h.trashed_at IS NULL AND p.trashed_at IS NULL AND m.trashed_at IS NULL
            AND h."status"::text IN ('SCHEDULED', 'COMPLETED')
            AND h."hearing_date" >= ${range.dateFrom}::date
            AND h."hearing_date" <= ${range.dateTo}::date
            AND p."archivedAt" IS NULL
            AND m."archivedAt" IS NULL
            AND m."status"::text <> 'ARCHIVED'
            ${courtClause}
          GROUP BY h."hearing_date"
          ORDER BY h."hearing_date" ASC
        `,
      ]);

      const courtCounts: CourtRollCourtCountDTO[] = courtCountRows.map((row) => ({
        courtId: row.courtId,
        courtName: row.courtName,
        count: Number(row.count),
        countArabic: toArabicIndicDigits(row.count),
      }));

      const normalizedDateCounts = dateCountRows.map((row) => ({
        hearingDate: formatUtcDateToIsoDate(row.hearingDate) ?? '',
        count: Number(row.count),
      }));
      const suggestedDateSplits = buildSuggestedDateSplits(
        normalizedDateCounts,
        effectiveMaxRows
      );

      const messageAr =
        `يتجاوز عدد الجلسات (${toArabicIndicDigits(totalRowCount)}) الحد الأقصى المسموح لطباعة رول الجلسات (${toArabicIndicDigits(effectiveMaxRows)} جلسة). ` +
        `يرجى التصفية حسب المحكمة أو تقسيم نطاق التاريخ قبل الطباعة.`;

      const limitResolution: CourtRollLimitResolutionDTO = {
        messageAr,
        maxRows: effectiveMaxRows,
        totalRowCount,
        courtCounts,
        suggestedDateSplits,
      };

      const warnings: string[] = [];
      if (officeHeading.usedFallback && officeHeading.fallbackNoticeAr) {
        warnings.push(officeHeading.fallbackNoticeAr);
      }
      warnings.push(messageAr);

      const snapshotHash = computeSnapshotHash({
        schemaVersion: 1,
        filters: {
          dateFrom: range.dateFrom,
          dateTo: range.dateTo,
          courtId: courtFilterId,
        },
        officeHeading: {
          officeName: officeHeading.officeName,
          usedFallback: officeHeading.usedFallback,
        },
        totalRowCount,
        maxRows: effectiveMaxRows,
        exceedsLimit: true,
        limitResolution,
        dayGroups: [],
      });

      return {
        ...baseMeta,
        snapshotHash,
        exceedsLimit: true,
        limitResolution,
        dayGroups: [],
        warnings,
      };
    }

    if (totalRowCount === 0) {
      const warnings = collectRollWarnings(officeHeading, []);
      const snapshotHash = computeSnapshotHash({
        schemaVersion: 1,
        filters: {
          dateFrom: range.dateFrom,
          dateTo: range.dateTo,
          courtId: courtFilterId,
        },
        officeHeading: {
          officeName: officeHeading.officeName,
          usedFallback: officeHeading.usedFallback,
        },
        totalRowCount: 0,
        maxRows: effectiveMaxRows,
        exceedsLimit: false,
        limitResolution: null,
        dayGroups: [],
      });
      return {
        ...baseMeta,
        snapshotHash,
        exceedsLimit: false,
        limitResolution: null,
        dayGroups: [],
        warnings,
      };
    }

    const targetHearings = await tx.hearing.findMany({
      where: targetWhere,
      take: effectiveMaxRows,
      orderBy: [
        { hearingDate: 'asc' },
        { hearingTime: { sort: 'asc', nulls: 'last' } },
        { createdAt: 'asc' },
        { id: 'asc' },
      ],
      select: {
        id: true,
        proceedingId: true,
        hearingDate: true,
        hearingTime: true,
        courtHall: true,
        purpose: true,
        status: true,
        version: true,
        supersedesHearingId: true,
        createdAt: true,
        proceeding: {
          select: {
            id: true,
            matterId: true,
            courtId: true,
            instance: true,
            registerType: true,
            circuit: true,
            numberText: true,
            yearLabel: true,
            court: { select: { id: true, name: true } },
            matter: {
              select: {
                id: true,
                fileCode: true,
                title: true,
                paperFileCode: true,
                verificationStatus: true,
                paperLocation: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (targetHearings.length !== totalRowCount) {
      throw new ExportRenderError(
        'تعارض عدد الجلسات أثناء القراءة المتسقة. يرجى إعادة المحاولة.'
      );
    }

    const matterIds = Array.from(
      new Set(targetHearings.map((h) => h.proceeding.matterId))
    );
    const proceedingIds = Array.from(
      new Set(targetHearings.map((h) => h.proceedingId))
    );

    const [matterParties, proceedingParties, rawLinks] = await Promise.all([
      tx.matterParty.findMany({
        where: {
          matterId: { in: matterIds },
          role: { in: ['CLIENT', 'OPPONENT'] },
        },
        orderBy: [
          { isPrimaryContact: 'desc' },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
        select: {
          id: true,
          matterId: true,
          partyId: true,
          role: true,
          isPrimaryContact: true,
          version: true,
          party: {
            select: {
              id: true,
              name: true,
              version: true,
            },
          },
        },
      }),
      tx.proceedingParty.findMany({
        where: {
          proceedingId: { in: proceedingIds },
        },
        select: {
          proceedingId: true,
          matterPartyId: true,
          capacityText: true,
          legalCapacity: true,
        },
      }),
      tx.hearingLink.findMany({
        where: {
          toHearing: {
            proceedingId: { in: proceedingIds },
          },
        },
        select: {
          fromHearingId: true,
          toHearingId: true,
          relation: true,
          fromHearing: { select: { proceedingId: true } },
          toHearing: { select: { proceedingId: true } },
        },
      }),
    ]);

    const linksByProceeding = new Map<string, PriorHearingLinkEdge[]>();
    const extraCandidateIdSet = new Set<string>();
    for (const h of targetHearings) {
      if (h.supersedesHearingId) {
        extraCandidateIdSet.add(h.supersedesHearingId);
      }
    }
    for (const link of rawLinks) {
      if (link.fromHearing.proceedingId !== link.toHearing.proceedingId) {
        continue;
      }
      const procId = link.toHearing.proceedingId;
      const list = linksByProceeding.get(procId) ?? [];
      list.push({
        fromHearingId: link.fromHearingId,
        toHearingId: link.toHearingId,
        relation: link.relation,
      });
      linksByProceeding.set(procId, list);
      extraCandidateIdSet.add(link.fromHearingId);
    }

    let maxTargetDate =
      formatUtcDateToIsoDate(targetHearings[0].hearingDate) ?? range.dateTo;
    for (const h of targetHearings) {
      const ymd = formatUtcDateToIsoDate(h.hearingDate);
      if (ymd && ymd > maxTargetDate) {
        maxTargetDate = ymd;
      }
    }

    const extraCandidateIds = Array.from(extraCandidateIdSet);
    const extraIdClause =
      extraCandidateIds.length > 0
        ? Prisma.sql`OR h."id" = ANY(${extraCandidateIds}::text[])`
        : Prisma.empty;

    const priorRowsRaw = await tx.$queryRaw<
      Array<{
        id: string;
        proceedingId: string;
        hearingDate: Date;
        status: HearingStatus;
        supersedesHearingId: string | null;
        rescheduleReason: string | null;
        cancellationReason: string | null;
        priorResultSummary: string | null;
        priorResultText: string | null;
        priorResultRevision: number | null;
      }>
    >`
      SELECT
        h."id" AS "id",
        h."proceeding_id" AS "proceedingId",
        h."hearing_date" AS "hearingDate",
        h."status"::text AS "status",
        h."supersedes_hearing_id" AS "supersedesHearingId",
        h."reschedule_reason" AS "rescheduleReason",
        h."cancellation_reason" AS "cancellationReason",
        lr."summary" AS "priorResultSummary",
        lr."decision_text" AS "priorResultText",
        lr."revision" AS "priorResultRevision"
      FROM "hearing" h
      LEFT JOIN LATERAL (
        SELECT hr."summary", hr."decision_text", hr."revision"
        FROM "hearing_result" hr
        WHERE hr."hearing_id" = h."id"
        ORDER BY hr."revision" DESC, hr."created_at" DESC
        LIMIT 1
      ) lr ON TRUE
      WHERE h.trashed_at IS NULL AND h."proceeding_id" = ANY(${proceedingIds}::text[])
        AND (h."hearing_date" <= ${maxTargetDate}::date ${extraIdClause})
    `;

    const candidatesByProceeding = new Map<string, PriorHearingCandidate[]>();
    for (const row of priorRowsRaw) {
      const ymd = formatUtcDateToIsoDate(row.hearingDate);
      if (!ymd) continue;
      const list = candidatesByProceeding.get(row.proceedingId) ?? [];
      list.push({
        id: row.id,
        proceedingId: row.proceedingId,
        hearingDate: ymd,
        status: row.status,
        supersedesHearingId: row.supersedesHearingId,
        rescheduleReason: row.rescheduleReason,
        cancellationReason: row.cancellationReason,
        priorResultSummary: row.priorResultSummary,
        priorResultText: row.priorResultText,
        priorResultRevision: row.priorResultRevision,
      });
      candidatesByProceeding.set(row.proceedingId, list);
    }

    const matterPartiesByMatter = new Map<
      string,
      { clients: typeof matterParties; opponents: typeof matterParties }
    >();
    for (const mp of matterParties) {
      let bucket = matterPartiesByMatter.get(mp.matterId);
      if (!bucket) {
        bucket = { clients: [], opponents: [] };
        matterPartiesByMatter.set(mp.matterId, bucket);
      }
      if (mp.role === 'CLIENT') {
        bucket.clients.push(mp);
      } else if (mp.role === 'OPPONENT') {
        bucket.opponents.push(mp);
      }
    }

    const proceedingPartyMap = new Map<
      string,
      { capacityText: string; legalCapacity: ProceedingLegalCapacity | null }
    >();
    for (const pp of proceedingParties) {
      proceedingPartyMap.set(`${pp.proceedingId}:${pp.matterPartyId}`, {
        capacityText: pp.capacityText,
        legalCapacity: pp.legalCapacity,
      });
    }

    const versionByHearingId = new Map<string, number>();
    const createdAtMsByHearingId = new Map<string, number>();
    const partyVersionsByHearingId = new Map<
      string,
      Array<{ id: string; v: number; pv: number }>
    >();

    const dayBuckets = new Map<
      string,
      Map<
        string,
        {
          courtName: string;
          rows: Array<
            Omit<CourtRollRowDTO, 'dailySequence' | 'dailySequenceArabic'>
          >;
        }
      >
    >();

    for (const h of targetHearings) {
      if (h.status !== 'SCHEDULED' && h.status !== 'COMPLETED') {
        throw new ExportRenderError('حالة الجلسة غير صالحة لطباعة رول الجلسات.');
      }

      const hearingDate = formatUtcDateToIsoDate(h.hearingDate);
      if (!hearingDate) {
        throw new ExportRenderError('تاريخ الجلسة غير صالح في قاعدة البيانات.');
      }
      const proc = h.proceeding;
      const matter = proc.matter;
      const mpBucket = matterPartiesByMatter.get(matter.id) ?? {
        clients: [],
        opponents: [],
      };

      const clients = mpBucket.clients.map((mp) =>
        mapPartyCapacity(mp, proceedingPartyMap.get(`${proc.id}:${mp.id}`))
      );
      const opponents = mpBucket.opponents.map((mp) =>
        mapPartyCapacity(mp, proceedingPartyMap.get(`${proc.id}:${mp.id}`))
      );

      const previousHearing = resolvePreviousHearingForRow({
        targetHearing: {
          id: h.id,
          proceedingId: h.proceedingId,
          hearingDate,
          supersedesHearingId: h.supersedesHearingId,
        },
        matterVerificationStatus: matter.verificationStatus,
        sameProceedingHearings: candidatesByProceeding.get(h.proceedingId) ?? [],
        sameProceedingLinks: linksByProceeding.get(h.proceedingId) ?? [],
      });

      versionByHearingId.set(h.id, h.version);
      createdAtMsByHearingId.set(h.id, h.createdAt.getTime());
      partyVersionsByHearingId.set(
        h.id,
        [...mpBucket.clients, ...mpBucket.opponents].map((mp) => ({
          id: mp.id,
          v: mp.version,
          pv: mp.party.version,
        }))
      );

      let courtBuckets = dayBuckets.get(hearingDate);
      if (!courtBuckets) {
        courtBuckets = new Map();
        dayBuckets.set(hearingDate, courtBuckets);
      }
      let courtBucket = courtBuckets.get(proc.courtId);
      if (!courtBucket) {
        courtBucket = { courtName: proc.court.name, rows: [] };
        courtBuckets.set(proc.courtId, courtBucket);
      }

      courtBucket.rows.push({
        hearingId: h.id,
        hearingDate,
        hearingDateArabic: formatCairoDateArabicIndic(hearingDate, {
          includeWeekday: true,
        }),
        hearingTime: h.hearingTime ?? null,
        hearingTimeDisplay: formatTimeOrUnspecified(h.hearingTime),
        hearingStatus: h.status,
        hearingStatusLabel: HEARING_STATUS_AR[h.status] ?? h.status,
        matterId: matter.id,
        matterFileCode: matter.fileCode,
        matterTitle: matter.title,
        paperLocationName: matter.paperLocation?.name ?? null,
        paperFileCode: matter.paperFileCode ?? null,
        matterVerificationStatus: matter.verificationStatus ?? null,
        proceedingId: proc.id,
        proceedingInstance: proc.instance,
        courtId: proc.courtId,
        courtName: proc.court.name,
        circuit: proc.circuit ?? null,
        registerType: proc.registerType ?? null,
        caseNumberText: proc.numberText ?? null,
        caseYearLabel: proc.yearLabel ?? null,
        caseNumberLabel: buildCaseNumberLabel(proc.numberText, proc.yearLabel),
        courtHall: h.courtHall ?? null,
        purpose: h.purpose ?? null,
        clients,
        opponents,
        previousHearing,
      });
    }

    const sortedDates = Array.from(dayBuckets.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );

    const dayGroups: CourtRollDayGroupDTO[] = sortedDates.map((hearingDate) => {
      const courtBuckets = dayBuckets.get(hearingDate)!;
      const sortedCourtEntries = Array.from(courtBuckets.entries()).sort(
        ([idA, bucketA], [idB, bucketB]) =>
          bucketA.courtName.localeCompare(bucketB.courtName, 'ar') ||
          idA.localeCompare(idB)
      );

      let dailySeq = 1;
      const courtGroups: CourtRollCourtGroupDTO[] = sortedCourtEntries.map(
        ([courtId, bucket]) => {
          const sortedRows = bucket.rows.sort((a, b) => {
            if (a.hearingTime !== b.hearingTime) {
              if (a.hearingTime === null) return 1;
              if (b.hearingTime === null) return -1;
              return a.hearingTime < b.hearingTime ? -1 : 1;
            }
            const createdDiff =
              (createdAtMsByHearingId.get(a.hearingId) ?? 0) -
              (createdAtMsByHearingId.get(b.hearingId) ?? 0);
            if (createdDiff !== 0) return createdDiff;
            return a.hearingId < b.hearingId
              ? -1
              : a.hearingId > b.hearingId
                ? 1
                : 0;
          });

          const sequencedRows: CourtRollRowDTO[] = sortedRows.map((row) => {
            const seq = dailySeq++;
            return {
              dailySequence: seq,
              dailySequenceArabic: toArabicIndicDigits(seq),
              ...row,
            };
          });

          return {
            courtId,
            courtName: bucket.courtName,
            rowCount: sequencedRows.length,
            rowCountArabic: toArabicIndicDigits(sequencedRows.length),
            rows: sequencedRows,
          };
        }
      );

      const dayRowCount = dailySeq - 1;
      return {
        hearingDate,
        hearingDateArabic: formatCairoDateArabicIndic(hearingDate, {
          includeWeekday: true,
        }),
        rowCount: dayRowCount,
        rowCountArabic: toArabicIndicDigits(dayRowCount),
        courtGroups,
      };
    });

    const warnings = collectRollWarnings(officeHeading, dayGroups);

    const snapshotHash = computeSnapshotHash({
      schemaVersion: 1,
      filters: {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        courtId: courtFilterId,
      },
      officeHeading: {
        officeName: officeHeading.officeName,
        usedFallback: officeHeading.usedFallback,
      },
      totalRowCount,
      maxRows: effectiveMaxRows,
      exceedsLimit: false,
      limitResolution: null,
      dayGroups: dayGroups.map((dg) => ({
        hearingDate: dg.hearingDate,
        rowCount: dg.rowCount,
        courtGroups: dg.courtGroups.map((cg) => ({
          courtId: cg.courtId,
          courtName: cg.courtName,
          rowCount: cg.rowCount,
          rows: cg.rows.map((r) => ({
            ...r,
            hearingVersion: versionByHearingId.get(r.hearingId) ?? 0,
            partyVersions: partyVersionsByHearingId.get(r.hearingId) ?? [],
          })),
        })),
      })),
    });

    return {
      ...baseMeta,
      snapshotHash,
      exceedsLimit: false,
      limitResolution: null,
      dayGroups,
      warnings,
    };
  };

  let snapshotResult: CourtRollDataDTO | undefined;
  for (let attempt = 1; attempt <= MAX_TRANSIENT_TX_ATTEMPTS; attempt++) {
    try {
      snapshotResult = await prisma.$transaction(runReadSnapshot, {
        isolationLevel: 'RepeatableRead',
        timeout: COURT_ROLL_TX_TIMEOUT_MS,
      });
      break;
    } catch (err) {
      if (attempt < MAX_TRANSIENT_TX_ATTEMPTS && isTransientTxError(err)) {
        continue;
      }
      throw err;
    }
  }

  if (!snapshotResult) {
    throw new ExportRenderError('تعذر إتمام القراءة المتسقة لرول الجلسات.');
  }

  if (
    parsed.expectedSnapshotHash !== undefined &&
    parsed.expectedSnapshotHash !== snapshotResult.snapshotHash
  ) {
    throw new CourtRollSnapshotChangedError(snapshotResult.snapshotHash);
  }

  return snapshotResult;
}