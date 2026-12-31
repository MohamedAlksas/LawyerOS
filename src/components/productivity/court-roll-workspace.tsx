'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { validateStrictCalendarDate } from '@/lib/cairo-date';
import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';
import {
  COURT_ROLL_DATE_PRESETS,
  type CourtRollDataDTO,
  type CourtRollDatePreset,
} from '@/modules/operations/court-roll-types';
import {
  COURT_ROLL_PAGE_CSS,
  COURT_ROLL_ROW_TEXT_WARN_CHARS,
} from '@/modules/operations/court-roll-shared';
import { EmptyStateContainer, LoadingIndicator } from '@/components/presentation-state';
import {
  IconBack,
  IconDownload,
  IconInfo,
  IconPrint,
  IconRefresh,
  IconWarning,
} from '@/components/stitch-icons';
import { isAuthErrorResponse } from './productivity-ui-types';
import { CourtRollSheet, collectCourtRollReviewNotices } from './court-roll-sheet';
import { ArabicDateRangeField } from '@/components/ui/arabic-date-range-picker';
import styles from './court-roll.module.css';

interface CourtRollWorkspaceProps {
  initialRoll: CourtRollDataDTO | null;
  initialError?: string;
  initialErrorCode?: string;
  initialFilters: {
    preset: CourtRollDatePreset;
    dateFrom: string;
    dateTo: string;
    courtId: string;
  };
  initialCourts: Array<{ id: string; name: string }>;
  returnTo: string;
  cairoToday: string;
}

const PRESET_OPTIONS: ReadonlyArray<{
  id: CourtRollDatePreset;
  label: string;
  testId: string;
}> = [
  { id: 'TODAY', label: 'اليوم', testId: 'court-roll-preset-today' },
  { id: 'TOMORROW', label: 'غداً', testId: 'court-roll-preset-tomorrow' },
  { id: 'THIS_WEEK', label: 'هذا الأسبوع', testId: 'court-roll-preset-this-week' },
  { id: 'NEXT_WEEK', label: 'الأسبوع القادم', testId: 'court-roll-preset-next-week' },
  { id: 'CUSTOM', label: 'فترة مخصصة', testId: 'court-roll-preset-custom' },
];

interface ApiErrorPayload {
  success?: false;
  code?: string;
  error?: string;
  currentSnapshotHash?: string;
}

interface ApiSuccessPayload {
  success: true;
  roll: CourtRollDataDTO;
}

function buildCourtRollBrowserUrl(params: {
  preset: CourtRollDatePreset;
  dateFrom: string;
  dateTo: string;
  courtId: string;
  returnTo: string;
}): string {
  const sp = new URLSearchParams();
  if (params.preset !== 'TODAY') {
    sp.set('preset', params.preset);
  }
  if (params.preset === 'CUSTOM') {
    if (params.dateFrom) sp.set('dateFrom', params.dateFrom);
    if (params.dateTo) sp.set('dateTo', params.dateTo);
  }
  if (params.courtId) {
    sp.set('courtId', params.courtId);
  }
  if (params.returnTo && params.returnTo !== '/agenda') {
    sp.set('returnTo', params.returnTo);
  }
  const qs = sp.toString();
  return qs ? `/agenda/court-roll?${qs}` : '/agenda/court-roll';
}

interface CustomDateError {
  field: 'from' | 'to' | 'both';
  message: string;
}

function validateCustomRange(dateFrom: string, dateTo: string): CustomDateError | null {
  const from = dateFrom.trim();
  const to = dateTo.trim();
  if (!from) {
    return { field: 'from', message: 'يرجى تحديد تاريخ البداية للفترة المخصصة.' };
  }
  if (!validateStrictCalendarDate(from)) {
    return { field: 'from', message: 'صيغة تاريخ البداية غير صالحة.' };
  }
  if (!to) {
    return { field: 'to', message: 'يرجى تحديد تاريخ النهاية للفترة المخصصة.' };
  }
  if (!validateStrictCalendarDate(to)) {
    return { field: 'to', message: 'صيغة تاريخ النهاية غير صالحة.' };
  }
  if (from > to) {
    return {
      field: 'both',
      message: 'تاريخ النهاية يجب أن يكون مساوياً أو لاحقاً لتاريخ البداية.',
    };
  }
  return null;
}

function buildRequestBody(params: {
  preset: CourtRollDatePreset;
  dateFrom: string;
  dateTo: string;
  courtId: string;
  expectedSnapshotHash?: string;
}): Record<string, string> {
  const body: Record<string, string> = { preset: params.preset };
  if (params.preset === 'CUSTOM') {
    body.dateFrom = params.dateFrom.trim();
    body.dateTo = params.dateTo.trim();
  }
  if (params.courtId.trim()) {
    body.courtId = params.courtId.trim();
  }
  if (params.expectedSnapshotHash) {
    body.expectedSnapshotHash = params.expectedSnapshotHash;
  }
  return body;
}

async function waitForPrintReadiness(): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }
  await new Promise<void>((resolve) => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      resolve();
      return;
    }
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

function startsWithPdfMagic(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer);
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  );
}

const FOCUS_RING =
  'focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2';

export function CourtRollWorkspace({
  initialRoll,
  initialError,
  initialErrorCode,
  initialFilters,
  initialCourts,
  returnTo,
  cairoToday,
}: CourtRollWorkspaceProps) {
  const [roll, setRoll] = useState<CourtRollDataDTO | null>(initialRoll);
  const [preset, setPreset] = useState<CourtRollDatePreset>(
    (COURT_ROLL_DATE_PRESETS as readonly string[]).includes(initialFilters.preset)
      ? initialFilters.preset
      : 'TODAY'
  );
  const [dateFrom, setDateFrom] = useState<string>(
    initialFilters.dateFrom || initialRoll?.filters.dateFrom || cairoToday
  );
  const [dateTo, setDateTo] = useState<string>(
    initialFilters.dateTo || initialRoll?.filters.dateTo || cairoToday
  );
  const [courtId, setCourtId] = useState<string>(initialFilters.courtId);
  const [customDateError, setCustomDateError] = useState<string | null>(null);
  const [customDateErrorField, setCustomDateErrorField] = useState<
    CustomDateError['field'] | null
  >(null);
  const [dateDraftErrors, setDateDraftErrors] = useState<{ from?: string; to?: string }>({});
  const [fromErrorTrigger, setFromErrorTrigger] = useState(0);
  const [toErrorTrigger, setToErrorTrigger] = useState(0);

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isValidatingPrint, setIsValidatingPrint] = useState<boolean>(false);
  const [isDownloadingPdf, setIsDownloadingPdf] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState<boolean>(
    initialErrorCode === 'UNAUTHENTICATED' ||
      initialErrorCode === 'SESSION_EXPIRED' ||
      initialErrorCode === 'SESSION_INACTIVE' ||
      initialErrorCode === 'MFA_REQUIRED'
  );
  const [accessDenied, setAccessDenied] = useState<boolean>(initialErrorCode === 'FORBIDDEN');
  const [snapshotStale, setSnapshotStale] = useState<boolean>(false);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const dateFromRef = useRef<HTMLInputElement | null>(null);
  const dateToRef = useRef<HTMLInputElement | null>(null);

  const isBusy = isLoading || isValidatingPrint || isDownloadingPdf;

  const setValidationError = useCallback((err: CustomDateError | null) => {
    setCustomDateError(err?.message ?? null);
    setCustomDateErrorField(err?.field ?? null);
  }, []);

  const focusInvalidDateField = useCallback((field: CustomDateError['field']) => {
    if (field === 'to') {
      dateToRef.current?.focus();
    } else {
      dateFromRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      actionAbortRef.current?.abort();
    };
  }, []);

  const syncUrl = useCallback(
    (next: {
      preset: CourtRollDatePreset;
      dateFrom: string;
      dateTo: string;
      courtId: string;
    }) => {
      if (typeof window === 'undefined' || window.location.pathname !== '/agenda/court-roll') {
        return;
      }
      const nextUrl = buildCourtRollBrowserUrl({
        preset: next.preset,
        dateFrom: next.dateFrom,
        dateTo: next.dateTo,
        courtId: next.courtId,
        returnTo,
      });
      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    },
    [returnTo]
  );

  const handleFailureResponse = useCallback(
    (status: number, body: ApiErrorPayload | null, fallbackMessage: string) => {
      const code = body?.code;
      if (isAuthErrorResponse(status, code)) {
        setAuthExpired(true);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        return body?.error || 'انتهت جلسة تسجيل الدخول. يرجى إعادة تسجيل الدخول للمتابعة.';
      }
      if (status === 403) {
        setAccessDenied(true);
        return body?.error || 'لا تمتلك الصلاحيات الكافية لطباعة رول الجلسات.';
      }
      if (status === 409 && code === 'SNAPSHOT_CHANGED') {
        setSnapshotStale(true);
        return (
          body?.error ||
          'تغيّرت بيانات رول الجلسات منذ آخر معاينة. يرجى تحديث المعاينة قبل الطباعة.'
        );
      }
      return body?.error || fallbackMessage;
    },
    []
  );

  const fetchRoll = useCallback(
    async (next: {
      preset: CourtRollDatePreset;
      dateFrom: string;
      dateTo: string;
      courtId: string;
    }) => {
      if (next.preset === 'CUSTOM') {
        const rangeErr = validateCustomRange(next.dateFrom, next.dateTo);
        if (rangeErr) {
          setValidationError(rangeErr);
          return;
        }
      }

      abortRef.current?.abort();
      actionAbortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      setValidationError(null);
      setActionError(null);
      setLoadError(null);
      setSnapshotStale(false);
      setAccessDenied(false);
      setIsLoading(true);
      syncUrl(next);

      try {
        const res = await fetch('/api/agenda/court-roll', {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildRequestBody(next)),
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => null)) as
          | ApiSuccessPayload
          | ApiErrorPayload
          | null;

        if (seq !== requestSeqRef.current) return;

        if (!res.ok || !body || !body.success) {
          const message = handleFailureResponse(
            res.status,
            body && !body.success ? body : null,
            'تعذر تحميل معاينة رول الجلسات من الخادم.'
          );
          throw new LocalizedApiError(message);
        }

        setAuthExpired(false);
        setAccessDenied(false);
        setSnapshotStale(false);
        setRoll(body.roll);
        setDateFrom(body.roll.filters.dateFrom);
        setDateTo(body.roll.filters.dateTo);
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل معاينة رول الجلسات من الخادم.'));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [handleFailureResponse, setValidationError, syncUrl]
  );

  const hasInvalidCustomDraft = useCallback(() => {
    if (dateDraftErrors.from) {
      setValidationError({ field: 'from', message: dateDraftErrors.from });
      setFromErrorTrigger((c) => c + 1);
      focusInvalidDateField('from');
      return true;
    }
    if (dateDraftErrors.to) {
      setValidationError({ field: 'to', message: dateDraftErrors.to });
      setToErrorTrigger((c) => c + 1);
      focusInvalidDateField('to');
      return true;
    }
    return false;
  }, [dateDraftErrors, setValidationError, focusInvalidDateField]);

  const selectPreset = (nextPreset: CourtRollDatePreset) => {
    if (isBusy) return;
    setPreset(nextPreset);
    setActionError(null);
    if (nextPreset === 'CUSTOM') {
      const nextFrom = roll?.filters.dateFrom || dateFrom || cairoToday;
      const nextTo = roll?.filters.dateTo || dateTo || cairoToday;
      setDateFrom(nextFrom);
      setDateTo(nextTo);
      setValidationError(null);
      syncUrl({ preset: 'CUSTOM', dateFrom: nextFrom, dateTo: nextTo, courtId });
      return;
    }
    setDateDraftErrors({});
    setValidationError(null);
    void fetchRoll({ preset: nextPreset, dateFrom, dateTo, courtId });
  };

  const handleCourtChange = (nextCourtId: string) => {
    if (isValidatingPrint || isDownloadingPdf) return;
    setCourtId(nextCourtId);
    if (preset === 'CUSTOM') {
      if (hasInvalidCustomDraft()) return;
      const rangeErr = validateCustomRange(dateFrom, dateTo);
      if (rangeErr) {
        setValidationError(rangeErr);
        focusInvalidDateField(rangeErr.field);
        return;
      }
    }
    void fetchRoll({ preset, dateFrom, dateTo, courtId: nextCourtId });
  };

  const handleCustomSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isBusy) return;
    if (hasInvalidCustomDraft()) return;
    const rangeErr = validateCustomRange(dateFrom, dateTo);
    if (rangeErr) {
      setValidationError(rangeErr);
      focusInvalidDateField(rangeErr.field);
      return;
    }
    void fetchRoll({ preset: 'CUSTOM', dateFrom, dateTo, courtId });
  };

  const handleRefresh = () => {
    if (isBusy) return;
    if (preset === 'CUSTOM' && hasInvalidCustomDraft()) return;
    void fetchRoll({ preset, dateFrom, dateTo, courtId });
  };

  const handleApplyDateSplit = (splitFrom: string, splitTo: string) => {
    setPreset('CUSTOM');
    setDateFrom(splitFrom);
    setDateTo(splitTo);
    setDateDraftErrors({});
    setValidationError(null);
    void fetchRoll({
      preset: 'CUSTOM',
      dateFrom: splitFrom,
      dateTo: splitTo,
      courtId,
    });
  };

  const handleApplyCourtSplit = (targetCourtId: string) => {
    setCourtId(targetCourtId);
    void fetchRoll({ preset, dateFrom, dateTo, courtId: targetCourtId });
  };

  const buildActiveActionRequest = () => {
    if (!roll) return null;
    return buildRequestBody({
      preset: roll.filters.preset,
      dateFrom: roll.filters.dateFrom,
      dateTo: roll.filters.dateTo,
      courtId: roll.filters.courtId ?? '',
      expectedSnapshotHash: roll.snapshotHash,
    });
  };

  const handlePrint = async () => {
    if (isBusy || actionsUnavailable) return;
    const bodyPayload = buildActiveActionRequest();
    if (!roll || !bodyPayload) return;

    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;

    setIsValidatingPrint(true);
    setActionError(null);

    try {
      const res = await fetch('/api/agenda/court-roll', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => null)) as
        | ApiSuccessPayload
        | ApiErrorPayload
        | null;

      if (!res.ok || !body || !body.success) {
        const message = handleFailureResponse(
          res.status,
          body && !body.success ? body : null,
          'تعذر التحقق من تطابق بيانات الرول قبل الطباعة.'
        );
        setActionError(message);
        return;
      }

      if (body.roll.snapshotHash !== roll.snapshotHash) {
        setSnapshotStale(true);
        setActionError(
          'تغيّرت بيانات رول الجلسات منذ آخر معاينة. يرجى تحديث المعاينة قبل الطباعة.'
        );
        return;
      }
      if (body.roll.exceedsLimit || body.roll.totalRowCount === 0) {
        setRoll(body.roll);
        return;
      }

      await waitForPrintReadiness();
      if (controller.signal.aborted) return;
      window.print();
    } catch (err) {
      if (controller.signal.aborted) return;
      setActionError(
        toLocalizedErrorMessage(err, 'تعذر التحقق من بيانات رول الجلسات قبل الطباعة.')
      );
    } finally {
      if (actionAbortRef.current === controller) {
        actionAbortRef.current = null;
      }
      setIsValidatingPrint(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (isBusy || actionsUnavailable) return;
    const bodyPayload = buildActiveActionRequest();
    if (!roll || !bodyPayload) return;

    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;

    setIsDownloadingPdf(true);
    setActionError(null);

    try {
      const res = await fetch('/api/agenda/court-roll/pdf', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as ApiErrorPayload | null;
        const fallback =
          res.status === 404
            ? 'خدمة إنشاء ملف PDF لرول الجلسات غير متاحة حالياً. يمكنك استخدام زر الطباعة.'
            : 'تعذر إنشاء ملف PDF لرول الجلسات.';
        const message = handleFailureResponse(res.status, errBody, fallback);
        setActionError(message);
        return;
      }

      const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
      if (!contentType.includes('application/pdf')) {
        setActionError('استجابة الخادم ليست ملف PDF صالحاً. يرجى إعادة المحاولة.');
        return;
      }

      const pdfBuffer = await res.arrayBuffer();
      if (!startsWithPdfMagic(pdfBuffer)) {
        setActionError('الملف المستلم من الخادم ليس ملف PDF صالحاً.');
        return;
      }

      const blob = new Blob([pdfBuffer], { type: 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `court-roll-${roll.filters.dateFrom}-${roll.filters.dateTo}.pdf`;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
    } catch (err) {
      if (controller.signal.aborted) return;
      setActionError(toLocalizedErrorMessage(err, 'تعذر تحميل ملف PDF لرول الجلسات.'));
    } finally {
      if (actionAbortRef.current === controller) {
        actionAbortRef.current = null;
      }
      setIsDownloadingPdf(false);
    }
  };
  const reviewNotices = useMemo(
    () => (roll && !roll.exceedsLimit ? collectCourtRollReviewNotices(roll) : []),
    [roll]
  );

  const historyNotices = useMemo(
    () => reviewNotices.filter((n) => n.historyWarningAr),
    [reviewNotices]
  );
  const oversizedNotices = useMemo(
    () => reviewNotices.filter((n) => n.oversizedWarning),
    [reviewNotices]
  );

  const courtOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of initialCourts) map.set(c.id, c.name);
    if (roll?.filters.courtId && roll.filters.courtName && !map.has(roll.filters.courtId)) {
      map.set(roll.filters.courtId, roll.filters.courtName);
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [initialCourts, roll]);

  const pendingFilters = Boolean(
    roll && (
      courtId !== (roll.filters.courtId ?? '') ||
      preset !== roll.filters.preset ||
      (preset === 'CUSTOM' &&
        (dateFrom !== roll.filters.dateFrom || dateTo !== roll.filters.dateTo))
    )
  );
  const showPendingFilters = pendingFilters && !isBusy && !customDateError &&
    !authExpired && !accessDenied && !snapshotStale && !loadError;
  const actionsUnavailable =
    pendingFilters ||
    Boolean(loadError) ||
    authExpired ||
    accessDenied ||
    snapshotStale ||
    !roll ||
    roll.exceedsLimit ||
    roll.totalRowCount === 0 ||
    Boolean(customDateError);

  const actionsDescribedBy = authExpired
    ? 'court-roll-auth-expired'
    : accessDenied
      ? 'court-roll-access-denied'
      : snapshotStale
        ? 'court-roll-snapshot-stale'
        : customDateError
          ? 'court-roll-date-error'
          : loadError
            ? 'court-roll-load-error'
            : roll?.exceedsLimit
              ? 'court-roll-limit-resolution'
              : roll?.totalRowCount === 0
                ? 'court-roll-empty-state'
                : undefined;

  return (
    <div
      className={styles.workspace}
      data-testid="court-roll-workspace"
      data-print-blocked={actionsUnavailable || isLoading || Boolean(actionError) || undefined}
    >
      <style>{COURT_ROLL_PAGE_CSS}</style>
      <p className={styles.printBlockedMessage} data-testid="court-roll-print-blocked">
        لا يمكن طباعة الرول الحالي. حدّث المعاينة وتحقق من الفترة والمحكمة قبل الطباعة.
      </p>

      <section
        aria-label="إعدادات طباعة رول الجلسات"
        className={`${styles.controls} ${styles.noPrint}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <h1 className="text-xl lg:text-2xl font-bold text-[#162E2A]">
              طباعة رول الجلسات
            </h1>
            <p className="text-sm text-[#435E56]">
              معاينة طباعة <bdi dir="ltr">A4</bdi> بالطول — بالأبيض والأسود مع خانات كتابة فارغة لعمودي «رول» و«القرار».
            </p>
          </div>
          <Link
            href={returnTo}
            data-testid="court-roll-back-link"
            className={`inline-flex items-center justify-center gap-2 min-h-[44px] min-w-[44px] px-4 py-2 rounded-[10px] border border-[#B6C7BF] bg-white hover:bg-[#F5F9F6] text-sm font-semibold text-[#162E2A] ${FOCUS_RING}`}
          >
            <IconBack className="w-4 h-4 text-[#15594B] shrink-0" />
            <span>العودة إلى الأجندة</span>
          </Link>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-3 pt-2 border-t border-[#E8F2ED]">
          <div
            role="group"
            aria-label="فترة الرول"
            className="flex flex-wrap items-center gap-2 min-w-0"
          >
            {PRESET_OPTIONS.map((opt) => {
              const selected = preset === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={opt.testId}
                  aria-pressed={selected}
                  aria-disabled={isBusy}
                  aria-busy={isBusy}
                  onClick={() => selectPreset(opt.id)}
                  className={`min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-[10px] text-sm font-bold border transition-colors aria-disabled:opacity-60 aria-disabled:cursor-not-allowed ${FOCUS_RING} ${
                    selected
                      ? 'bg-[#15594B] text-white border-[#15594B]'
                      : 'bg-white text-[#162E2A] border-[#B6C7BF] hover:bg-[#F5F9F6]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-end gap-2 min-w-0 max-w-full">
            <div className="space-y-1 min-w-[180px] max-w-full flex-1 sm:flex-none">
              <label
                htmlFor="court-roll-court-select"
                className="block text-sm font-bold text-[#162E2A]"
              >
                المحكمة
              </label>
              <select
                id="court-roll-court-select"
                data-testid="court-roll-court-select"
                value={courtId}
                aria-disabled={isValidatingPrint || isDownloadingPdf}
                aria-busy={isBusy}
                onChange={(e) => handleCourtChange(e.target.value)}
                className={`w-full min-w-0 max-w-full min-h-[44px] px-3 py-2 text-base bg-white text-[#162E2A] border border-[#74877E] rounded-[10px] aria-disabled:opacity-60 aria-disabled:cursor-not-allowed ${FOCUS_RING}`}
              >
                <option value="">كل المحاكم</option>
                {courtOptions.map((court) => (
                  <option key={court.id} value={court.id}>
                    {court.name}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              data-testid="court-roll-refresh-button"
              aria-disabled={isBusy}
              aria-busy={isLoading}
              onClick={handleRefresh}
              className={`inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-[10px] border border-[#B6C7BF] bg-white hover:bg-[#F5F9F6] text-sm font-semibold text-[#162E2A] aria-disabled:opacity-60 aria-disabled:cursor-not-allowed ${FOCUS_RING}`}
            >
              <IconRefresh className="w-4 h-4 text-[#15594B] shrink-0" />
              <span>تحديث المعاينة</span>
            </button>
          </div>
        </div>

        {preset === 'CUSTOM' && (
          <form
            onSubmit={handleCustomSubmit}
            noValidate
            className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-3 items-end pt-3 border-t border-[#E8F2ED]"
          >
            <ArabicDateRangeField
              fromId="court-roll-date-from"
              toId="court-roll-date-to"
              fromTestId="court-roll-date-from"
              toTestId="court-roll-date-to"
              fromRef={dateFromRef}
              toRef={dateToRef}
              fromValue={dateFrom}
              toValue={dateTo}
              disabled={isBusy}
              fromAriaInvalid={Boolean(
                customDateError &&
                  (customDateErrorField === 'from' || customDateErrorField === 'both')
              )}
              toAriaInvalid={Boolean(
                customDateError &&
                  (customDateErrorField === 'to' || customDateErrorField === 'both')
              )}
              fromAriaDescribedBy={customDateError ? 'court-roll-date-error' : undefined}
              toAriaDescribedBy={customDateError ? 'court-roll-date-error' : undefined}
              onChangeFrom={(val) => {
                setDateFrom(val);
                if (customDateError) setValidationError(validateCustomRange(val, dateTo));
              }}
              onChangeTo={(val) => {
                setDateTo(val);
                if (customDateError) setValidationError(validateCustomRange(dateFrom, val));
              }}
              onChangeRange={(nextFrom, nextTo) => {
                setDateFrom(nextFrom);
                setDateTo(nextTo);
                setDateDraftErrors({});
                if (customDateError) setValidationError(validateCustomRange(nextFrom, nextTo));
              }}
              fromShowErrorTrigger={fromErrorTrigger}
              toShowErrorTrigger={toErrorTrigger}
              onValidityChange={(side, isValid, err) => {
                setDateDraftErrors((prev) => {
                  if (isValid) {
                    if (!(side in prev)) return prev;
                    const next = { ...prev };
                    delete next[side];
                    return next;
                  }
                  const msg = err ?? 'تاريخ غير صالح.';
                  return prev[side] === msg ? prev : { ...prev, [side]: msg };
                });
              }}
              labelClassName="block text-sm font-bold text-[#162E2A] mb-1"
              inputClassName="border-[#74877E] text-[#162E2A] rounded-[10px]"
              className="sm:col-span-2"
            />

            <button
              type="submit"
              data-testid="court-roll-apply-custom-button"
              aria-disabled={isBusy}
              aria-busy={isBusy}
              className={`min-h-[44px] min-w-[44px] px-4 py-2 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-sm font-bold aria-disabled:opacity-60 aria-disabled:cursor-not-allowed ${FOCUS_RING}`}
            >
              عرض الفترة
            </button>

            {customDateError && (
              <p
                id="court-roll-date-error"
                role="alert"
                data-testid="court-roll-date-error"
                className="sm:col-span-3 text-sm font-semibold text-[#8A2015] bg-[#FCECE8] border border-[#A83828]/40 rounded-[10px] px-3 py-2"
              >
                {customDateError}
              </p>
            )}
          </form>
        )}

        {showPendingFilters && (
          <p id="court-roll-pending" role="status" data-testid="court-roll-pending"
            className="text-sm font-semibold text-[#714408]">
            {preset === 'CUSTOM'
              ? 'المعاينة لا تطابق الاختيارات الحالية. اضغط «عرض الفترة» قبل الطباعة أو تنزيل الملف.'
              : 'المعاينة لا تطابق الاختيارات الحالية. اضغط «تحديث المعاينة» قبل الطباعة أو تنزيل الملف.'}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[#E8F2ED]">
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="text-sm font-semibold text-[#162E2A]"
            data-testid="court-roll-count-summary"
          >
            {isLoading ? (
              <span>جارٍ تحديث معاينة رول الجلسات...</span>
            ) : roll ? (
              <>
                إجمالي الجلسات: <span>{roll.totalRowCountArabic}</span>
                <span aria-hidden="true"> — </span>
                <span>{roll.periodTitleAr}</span>
              </>
            ) : (
              <span>لم يتم تحميل المعاينة بعد.</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="court-roll-print-button"
              disabled={actionsUnavailable}
              aria-disabled={actionsUnavailable || isBusy}
              aria-busy={isValidatingPrint}
              aria-describedby={showPendingFilters ? 'court-roll-pending' : actionsDescribedBy}
              onClick={() => void handlePrint()}
              className={`inline-flex items-center justify-center gap-2 min-h-[44px] min-w-[44px] px-4 py-2 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] disabled:opacity-50 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed text-white text-sm font-bold ${FOCUS_RING}`}
            >
              <IconPrint className="w-4 h-4 shrink-0" />
              <span>{isValidatingPrint ? 'جارٍ التحقق...' : 'طباعة'}</span>
            </button>
            <button
              type="button"
              data-testid="court-roll-pdf-button"
              disabled={actionsUnavailable}
              aria-disabled={actionsUnavailable || isBusy}
              aria-busy={isDownloadingPdf}
              aria-describedby={showPendingFilters ? 'court-roll-pending' : actionsDescribedBy}
              onClick={() => void handleDownloadPdf()}
              className={`inline-flex items-center justify-center gap-2 min-h-[44px] min-w-[44px] px-4 py-2 rounded-[10px] border border-[#15594B] bg-white hover:bg-[#E9F3ED] disabled:opacity-50 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed text-[#15594B] text-sm font-bold ${FOCUS_RING}`}
            >
              <IconDownload className="w-4 h-4 shrink-0" />
              <span>{isDownloadingPdf ? 'جارٍ التجهيز...' : 'حفظ كملف PDF'}</span>
            </button>
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-[10px] border border-[#C6D5CD] bg-[#F5F8F6] px-3 py-2.5 text-sm text-[#162E2A]">
          <IconInfo className="w-4 h-4 text-[#15594B] shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold">إرشادات الطباعة:</p>
            <p>
              اضبط الطباعة على مقاس <bdi dir="ltr">A4</bdi> بالطول وأوقف خيار «الرؤوس والتذييلات /{' '}
              <bdi dir="ltr">Headers &amp; footers</bdi>» في المتصفح حتى لا يُطبع رابط الصفحة أو
              تاريخها. كما ينشئ زر «حفظ كملف <bdi dir="ltr">PDF</bdi>» نسخة مطابقة تماماً للصفوف المعروضة.
            </p>
            {roll?.privacyNotice && <p className="text-sm text-[#435E56]">{roll.privacyNotice}</p>}
          </div>
        </div>
      </section>

      {authExpired && (
        <div
          id="court-roll-auth-expired"
          role="alert"
          data-testid="court-roll-auth-expired"
          className={`${styles.noPrint} rounded-[12px] border border-[#A83828] bg-[#FCECE8] p-4 text-[#6B1910] flex flex-wrap items-center justify-between gap-3`}
        >
          <div className="flex items-start gap-2">
            <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
            <p className="text-sm font-bold">
              انتهت جلسة تسجيل الدخول أو يلزم التحقق منها قبل طباعة الرول أو تنزيله.
            </p>
          </div>
          <Link
            href="/login"
            className={`inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-[10px] bg-[#8A2015] text-white text-sm font-bold ${FOCUS_RING}`}
          >
            تسجيل الدخول
          </Link>
        </div>
      )}

      {accessDenied && !authExpired && (
        <div
          id="court-roll-access-denied"
          role="alert"
          data-testid="court-roll-access-denied"
          className={`${styles.noPrint} rounded-[12px] border border-[#A83828] bg-[#FCECE8] p-4 text-[#6B1910] flex items-start gap-2`}
        >
          <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
          <p className="text-sm font-bold">
            لا تمتلك الصلاحيات الكافية لاستخراج أو طباعة رول الجلسات.
          </p>
        </div>
      )}

      {snapshotStale && !authExpired && (
        <div
          id="court-roll-snapshot-stale"
          role="alert"
          data-testid="court-roll-snapshot-stale"
          className={`${styles.noPrint} rounded-[12px] border border-[#B67A21] bg-[#FFF4DC] p-4 text-[#5C3A06] flex flex-wrap items-center justify-between gap-3`}
        >
          <div className="flex items-start gap-2">
            <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
            <p className="text-sm font-bold">
              {actionError ||
                'تغيّرت بيانات رول الجلسات منذ آخر معاينة. تم إيقاف الطباعة مؤقتاً حتى يتم تحديث المعاينة.'}
            </p>
          </div>
          <button
            type="button"
            onClick={handleRefresh}
            aria-disabled={isBusy}
            aria-busy={isLoading}
            className={`min-h-[44px] px-4 py-2 rounded-[10px] bg-[#895613] text-white text-sm font-bold aria-disabled:opacity-60 aria-disabled:cursor-not-allowed ${FOCUS_RING}`}
          >
            تحديث المعاينة
          </button>
        </div>
      )}

      {actionError && !snapshotStale && !authExpired && !accessDenied && (
        <div
          role="alert"
          data-testid="court-roll-action-error"
          className={`${styles.noPrint} rounded-[12px] border border-[#A83828] bg-[#FCECE8] p-4 text-[#6B1910] flex items-start gap-2`}
        >
          <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
          <p className="text-sm font-semibold">{actionError}</p>
        </div>
      )}

      {roll && roll.officeHeading.usedFallback && !loadError && (
        <div
          role="status"
          data-testid="court-roll-office-fallback-notice"
          className={`${styles.noPrint} rounded-[12px] border border-[#B67A21] bg-[#FFF4DC] p-4 text-[#5C3A06] flex flex-wrap items-center justify-between gap-3`}
        >
          <div className="flex items-start gap-2 min-w-0">
            <IconInfo className="w-5 h-5 shrink-0 mt-0.5" />
            <p className="text-sm font-semibold">
              {roll.officeHeading.fallbackNoticeAr ||
                'اسم المكتب في الترويسة افتراضي.'}
            </p>
          </div>
          <Link
            href={roll.officeHeading.settingsHref}
            className={`inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-[10px] border border-[#895613] bg-white text-[#5C3A06] text-sm font-bold ${FOCUS_RING}`}
          >
            إعدادات المكتب
          </Link>
        </div>
      )}

      {isLoading ? (
        <div
          data-testid="court-roll-loading"
          className={`${styles.noPrint} bg-white rounded-[16px] border border-[#DFE6DF] p-8`}
        >
          <LoadingIndicator label="جارٍ تحميل معاينة رول الجلسات..." />
        </div>
      ) : loadError ? (
        <div
          id="court-roll-load-error"
          role="alert"
          data-testid="court-roll-load-error"
          className={`${styles.noPrint} bg-white rounded-[16px] border border-[#A83828]/50 p-6 text-center space-y-3`}
        >
          <IconWarning className="w-7 h-7 mx-auto text-[#8A2015]" />
          <h2 className="text-base font-bold text-[#162E2A]">تعذر تحميل رول الجلسات</h2>
          <p className="text-sm text-[#435E56] max-w-lg mx-auto">{loadError}</p>
          <button
            type="button"
            onClick={handleRefresh}
            className={`min-h-[44px] px-5 py-2 rounded-[10px] bg-[#15594B] text-white text-sm font-bold ${FOCUS_RING}`}
          >
            إعادة المحاولة
          </button>
        </div>
      ) : !roll ? (
        <div className={styles.noPrint}>
          <EmptyStateContainer
            title="اختر فترة لعرض رول الجلسات"
            description="حدد فترة زمنية أو محكمة لعرض المعاينة القابلة للطباعة."
          />
        </div>
      ) : roll.exceedsLimit && roll.limitResolution ? (
        <section
          id="court-roll-limit-resolution"
          aria-label="تجاوز الحد الأقصى للطباعة المباشرة"
          data-testid="court-roll-limit-resolution"
          className={`${styles.noPrint} rounded-[16px] border border-[#B67A21] bg-[#FFF4DC] p-5 text-[#5C3A06] space-y-4`}
        >
          <div className="flex items-start gap-2.5">
            <IconWarning className="w-6 h-6 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h2 className="text-base font-bold">تم إيقاف الطباعة لتجنّب اقتطاع الصفوف</h2>
              <p className="text-sm font-semibold">{roll.limitResolution.messageAr}</p>
            </div>
          </div>

          {roll.limitResolution.suggestedDateSplits.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-bold">تقسيم مقترح حسب التاريخ:</h3>
              <div className="flex flex-wrap gap-2">
                {roll.limitResolution.suggestedDateSplits.map((split) => (
                  <button
                    key={`${split.dateFrom}-${split.dateTo}`}
                    type="button"
                    disabled={split.exceedsSingleDayLimit}
                    onClick={() => handleApplyDateSplit(split.dateFrom, split.dateTo)}
                    className={`min-h-[44px] px-3.5 py-2 rounded-[10px] border border-[#895613] bg-white hover:bg-[#FFFDF5] disabled:opacity-60 text-sm font-semibold text-[#5C3A06] ${FOCUS_RING}`}
                  >
                    {split.labelAr}
                  </button>
                ))}
              </div>
            </div>
          )}

          {roll.limitResolution.courtCounts.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-bold">تصفية حسب محكمة واحدة:</h3>
              <div className="flex flex-wrap gap-2">
                {roll.limitResolution.courtCounts.map((cc) => (
                  <button
                    key={cc.courtId}
                    type="button"
                    onClick={() => handleApplyCourtSplit(cc.courtId)}
                    className={`min-h-[44px] px-3.5 py-2 rounded-[10px] border border-[#895613] bg-white hover:bg-[#FFFDF5] text-sm font-semibold text-[#5C3A06] ${FOCUS_RING}`}
                  >
                    {cc.courtName} ({cc.countArabic})
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      ) : roll.totalRowCount === 0 ? (
        <div id="court-roll-empty-state" data-testid="court-roll-empty-state" className={styles.noPrint}>
          <EmptyStateContainer
            title="لا توجد جلسات في هذه الفترة"
            description="لا توجد جلسات مجدولة أو مكتملة مطابقة للفترة أو المحكمة المحددة."
          />
        </div>
      ) : (
        <>
          {(historyNotices.length > 0 || oversizedNotices.length > 0) && (
            <section
              aria-label="ملاحظات مراجعة قبل الطباعة"
              data-testid="court-roll-review-notices"
              className={`${styles.noPrint} rounded-[12px] border border-[#B67A21] bg-[#FFF4DC] p-4 text-[#5C3A06] space-y-3`}
            >
              {historyNotices.length > 0 && (
                <div className="space-y-2">
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <IconWarning className="w-4 h-4 shrink-0" />
                    <span role="status" aria-live="polite">
                      جلسات تحتاج مراجعة الجلسة السابقة قبل الطباعة ({historyNotices.length})
                    </span>
                  </h2>
                  <ul className="space-y-1.5 text-sm list-disc ps-5">
                    {historyNotices.map((notice) => (
                      <li key={`hist-${notice.key}`}>
                        <strong>م {notice.dailySequenceArabic}</strong> · {notice.hearingDateArabic} ·{' '}
                        {notice.courtName} · <bdi dir="ltr">{notice.caseNumberLabel}</bdi>:{' '}
                        {notice.historyWarningAr}
                        {notice.notesAr ? ` (${notice.notesAr})` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {oversizedNotices.length > 0 && (
                <div className="space-y-2">
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <IconWarning className="w-4 h-4 shrink-0" />
                    <span role="status" aria-live="polite">
                      صفوف تتجاوز {COURT_ROLL_ROW_TEXT_WARN_CHARS} حرفاً في المعاينة (
                      {oversizedNotices.length})
                    </span>
                  </h2>
                  <ul className="space-y-1.5 text-sm list-disc ps-5">
                    {oversizedNotices.map((notice) => (
                      <li key={`size-${notice.key}`}>
                        <strong>م {notice.dailySequenceArabic}</strong> · {notice.hearingDateArabic} ·{' '}
                        {notice.courtName} · <bdi dir="ltr">{notice.caseNumberLabel}</bdi>:{' '}
                        {notice.oversizedWarning}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}

          <p className={`${styles.noPrint} lg:hidden text-sm text-[#435E56] px-1`}>
            مرّر أفقياً لمشاهدة كامل الأعمدة، بما فيها عمودا «رول» و«القرار».
          </p>

          <div
            role="region"
            aria-label="معاينة ورقة رول الجلسات"
            tabIndex={0}
            className={`${styles.previewFrame} ${FOCUS_RING}`}
          >
            <div className={styles.paper}>
              <CourtRollSheet roll={roll} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
