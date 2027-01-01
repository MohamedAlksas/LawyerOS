'use client';

import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';

import React, { useState, useRef, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { completeTaskAction } from '@/modules/productivity/productivity-actions';
import type {
  ActionResult,
  AgendaDeadlineItemDTO,
  AgendaHearingItemDTO,
  AgendaTaskItemDTO,
  TodayOverviewDTO,
} from '@/modules/productivity/productivity-types';
import { formatCairoDateArabic } from '@/lib/cairo-date';
import { LoadingIndicator, EmptyStateContainer } from '@/components/presentation-state';
import { CourtElevationArt } from '@/components/diwan-artwork';
import { DiwanMonthNavigator } from './diwan-month-navigator';
import { AgendaNavTabs } from './agenda-nav-tabs';
import {
  buildConsolidatedTodayAlerts,
  formatCairoShortDateArabic,
  getCairoNowParts,
  selectFeaturedHearing,
  type CairoNowParts,
} from './diwan-today-helpers';
import {
  generateClientRequestId,
  isAuthFailureResponse,
  isAuthRecoveryCode,
} from '@/components/matters/matter-ui-types';
import {
  IconBell,
  IconCalendar,
  IconCheck,
  IconClock,
  IconDeadline,
  IconFolder,
  IconGavel,
  IconRefresh,
  IconTask,
  IconWarning,
} from '@/components/stitch-icons';
import {
  TASK_PRIORITY_CLASSES,
  TASK_PRIORITY_LABELS,
  isUncertainMutationOutcome,
  renderArabicTimeLabel,
} from './productivity-ui-types';
import { PreviewNotice } from './today-list';

interface TodayViewProps {
  initialOverview: TodayOverviewDTO | null;
  initialError?: string;
  initialServerNowIso?: string;
}

let cachedCairoClientParts: CairoNowParts | null = null;

function getCairoNowSnapshot(): CairoNowParts {
  const next = getCairoNowParts();
  if (
    cachedCairoClientParts &&
    cachedCairoClientParts.date === next.date &&
    cachedCairoClientParts.minutes === next.minutes
  ) {
    return cachedCairoClientParts;
  }
  cachedCairoClientParts = next;
  return next;
}

function subscribeCairoClock(callback: () => void) {
  const intervalId = window.setInterval(callback, 15_000);
  const onFocus = () => callback();
  const onVisibility = () => {
    if (document.visibilityState === 'visible') callback();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) callback();
  };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onPageShow);
  return () => {
    window.clearInterval(intervalId);
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onPageShow);
  };
}

const ALERT_SHORT_LABELS: Record<string, string> = {
  PAST_HEARINGS_UNRECORDED: 'جلسات سابقة دون نتيجة',
  DRAFT_DEADLINES: 'مواعيد تحتاج مراجعة',
  OVERDUE_DEADLINES: 'مواعيد متأخرة',
  OVERDUE_TASKS: 'مهام متأخرة',
  FAILED_REMINDERS: 'تذكيرات متعثرة',
  UNREAD_REMINDERS: 'تنبيهات غير مقروءة',
};

export function TodayView({ initialOverview, initialError, initialServerNowIso }: TodayViewProps) {
  const router = useRouter();
  const [overview, setOverview] = useState<TodayOverviewDTO | null>(initialOverview);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [taskActionNotice, setTaskActionNotice] = useState<string | null>(null);
  const [taskActionError, setTaskActionError] = useState<string | null>(null);
  const [completingTaskId, setCompletingTaskId] = useState<string | null>(null);

  const resolvedServerNowIso = initialOverview?.generatedAtIso ?? initialServerNowIso;
  const serverCairoSnapshot = useMemo<CairoNowParts>(
    () =>
      resolvedServerNowIso
        ? getCairoNowParts(new Date(resolvedServerNowIso))
        : { date: initialOverview?.cairoToday ?? '1970-01-01', minutes: 0 },
    [resolvedServerNowIso, initialOverview?.cairoToday],
  );
  const getServerSnapshot = useCallback(() => serverCairoSnapshot, [serverCairoSnapshot]);

  const currentCairoParts = useSyncExternalStore(
    subscribeCairoClock,
    getCairoNowSnapshot,
    getServerSnapshot,
  );
  const overviewRef = useRef<TodayOverviewDTO | null>(initialOverview);
  const pendingCompleteKeysRef = useRef<Map<string, string>>(new Map());
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const autoRefreshedDateRef = useRef<string | null>(null);
  const inFlightRolloverDateRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    overviewRef.current = overview;
  }, [overview]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      refreshAbortRef.current?.abort();
    };
  }, []);

  const refreshToday = useCallback(
    async (opts?: { manual?: boolean; rolloverForDate?: string }) => {
      const manual = Boolean(opts?.manual);
      const rolloverForDate = opts?.rolloverForDate ?? null;

      if (!manual && rolloverForDate && inFlightRolloverDateRef.current === rolloverForDate) {
        return;
      }

      if (manual) {
        autoRefreshedDateRef.current = null;
      }

      refreshAbortRef.current?.abort();
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      const seq = ++refreshSeqRef.current;

      if (rolloverForDate) {
        inFlightRolloverDateRef.current = rolloverForDate;
      } else if (manual) {
        inFlightRolloverDateRef.current = null;
      }

      const hasExisting = overviewRef.current !== null;
      if (!hasExisting) {
        setIsLoading(true);
        setLoadError(null);
      } else {
        setIsLoading(true);
        setRefreshError(null);
      }
      try {
        const res = await fetch('/api/today', { cache: 'no-store', signal: controller.signal });
        const body = (await res.json().catch(() => null)) as ActionResult<TodayOverviewDTO> | null;
        if (
          isAuthFailureResponse(res, body && !body.success ? body.code : null) &&
          typeof window !== 'undefined'
        ) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (!isMountedRef.current || seq !== refreshSeqRef.current) return;
        if (!res.ok || !body || !body.success) {
          throw new LocalizedApiError(
            body && !body.success ? body.error : 'تعذر تحميل ملخص اليوم من الخادم.',
          );
        }

        const liveCairoDate = getCairoNowParts().date;
        overviewRef.current = body.data;
        setOverview(body.data);
        setLoadError(null);
        if (body.data.cairoToday === liveCairoDate) {
          setRefreshError(null);
          autoRefreshedDateRef.current = null;
        } else {
          autoRefreshedDateRef.current = liveCairoDate;
          if (manual) {
            setRefreshError(
              `ما زال الخادم يعرض بيانات يوم ${formatCairoShortDateArabic(body.data.cairoToday)} (${body.data.cairoToday})؛ لم تتوفر أجندة اليوم الحالي بعد.`,
            );
          }
        }
      } catch (err) {
        if (!isMountedRef.current || controller.signal.aborted || seq !== refreshSeqRef.current) {
          return;
        }
        const msg = toLocalizedErrorMessage(err, 'تعذر تحميل ملخص اليوم من الخادم.');
        if (overviewRef.current !== null) {
          setRefreshError(msg);
        } else {
          setLoadError(msg);
        }
      } finally {
        if (refreshAbortRef.current === controller) {
          refreshAbortRef.current = null;
        }
        if (rolloverForDate && inFlightRolloverDateRef.current === rolloverForDate) {
          inFlightRolloverDateRef.current = null;
        }
        if (isMountedRef.current && seq === refreshSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [],
  );

  const loadedCairoDate = overview?.cairoToday ?? null;
  useEffect(() => {
    if (!loadedCairoDate) return;
    if (
      currentCairoParts.date !== loadedCairoDate &&
      autoRefreshedDateRef.current !== currentCairoParts.date &&
      inFlightRolloverDateRef.current !== currentCairoParts.date
    ) {
      autoRefreshedDateRef.current = currentCairoParts.date;
      void refreshToday({ rolloverForDate: currentCairoParts.date });
    }
  }, [loadedCairoDate, currentCairoParts.date, refreshToday]);

  const completingIdsRef = useRef<Set<string>>(new Set());

  const handleCompleteTask = async (task: AgendaTaskItemDTO) => {
    if (completingTaskId || completingIdsRef.current.size > 0) return;
    completingIdsRef.current.add(task.id);
    setTaskActionError(null);
    setTaskActionNotice(null);

    const opKey = `today-complete:${task.id}:${task.version}`;
    const idempotencyKey =
      pendingCompleteKeysRef.current.get(opKey) ?? generateClientRequestId('today-done');
    pendingCompleteKeysRef.current.set(opKey, idempotencyKey);

    setCompletingTaskId(task.id);
    try {
      const res = await completeTaskAction({
        taskId: task.id,
        expectedVersion: task.version,
        idempotencyKey,
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (!isUncertainMutationOutcome(res.code)) {
          pendingCompleteKeysRef.current.delete(opKey);
        }
        setTaskActionError(res.error || 'تعذر تسجيل إتمام المهمة.');
        return;
      }

      pendingCompleteKeysRef.current.delete(opKey);
      setTaskActionNotice('تم تسجيل إتمام المهمة (ولم يتم تعديل أي موعد قانوني مرتبط).');
      await refreshToday();
      router.refresh();
    } catch {
      setTaskActionError('تعذر الاتصال بالخادم لإتمام المهمة. يمكنك إعادة المحاولة.');
    } finally {
      completingIdsRef.current.delete(task.id);
      setCompletingTaskId(null);
    }
  };

  if (!overview && isLoading) {
    return (
      <div className="space-y-6" data-testid="today-view">
        <div data-testid="agenda-loading-state" className="bg-white rounded-[15px] border border-[#E1E5DF] p-8">
          <LoadingIndicator label="جارٍ تحميل لوحة المتابعة اليومية..." />
        </div>
      </div>
    );
  }

  if (!overview || loadError) {
    return (
      <div className="space-y-6" data-testid="today-view">
        <div data-testid="agenda-error-state">
          <div
            role="alert"
            data-testid="error-container"
            className="bg-white rounded-[15px] border border-[#A4262C]/30 p-6 sm:p-8 text-center space-y-4 shadow-xs"
          >
            <div
              className="w-12 h-12 mx-auto rounded-[9px] bg-[#FFF4F4] border border-[#A4262C]/30 flex items-center justify-center text-[#A4262C] select-none"
              aria-hidden="true"
            >
              <IconWarning className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <h1 className="text-base font-bold text-[#182E2A]">تعذر تحميل بيانات اليوم</h1>
              <p className="text-sm text-[#586B65] max-w-md mx-auto leading-relaxed">
                {loadError || 'حدث خطأ أثناء الاتصال بالخادم. يرجى المحاولة مجدداً.'}
              </p>
            </div>
            <div className="pt-2">
              <button
                type="button"
                data-testid="agenda-error-retry-button"
                onClick={() => void refreshToday({ manual: true })}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px] min-w-[44px]"
              >
                إعادة المحاولة
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const { agenda, operatingAlerts, weeklySummary } = overview;

  const upcomingDeadlineMap = new Map<string, AgendaDeadlineItemDTO>();
  for (const d of agenda.overdueDeadlines) upcomingDeadlineMap.set(d.id, d);
  for (const d of agenda.confirmedDeadlines) {
    if (!upcomingDeadlineMap.has(d.id)) upcomingDeadlineMap.set(d.id, d);
  }
  const upcomingConfirmedDeadlines = Array.from(upcomingDeadlineMap.values());

  const taskMap = new Map<string, AgendaTaskItemDTO>();
  for (const t of agenda.overdueTasks) taskMap.set(t.id, t);
  for (const t of agenda.datedTasks) {
    if (!taskMap.has(t.id)) taskMap.set(t.id, t);
  }
  const dueAndOverdueTasks = Array.from(taskMap.values());

  const totals = agenda.dailyOverflow;
  const hearingCount = totals?.hearings ?? agenda.hearings.length;
  const untimedCount = totals?.untimed ?? agenda.untimedHearings.length;
  const deadlinesCount = totals?.deadlines ?? upcomingConfirmedDeadlines.length;
  const tasksCount = totals?.tasks ?? dueAndOverdueTasks.length;
  const draftCount = operatingAlerts.draftDeadlinesCount;
  const undatedCount = totals?.undated ?? agenda.undatedTasks.length;
  const currentCairoDate = currentCairoParts.date;
  const {
    featured: featuredHearing,
    remaining: remainingTimedHearings,
    isStaleDate,
  } = selectFeaturedHearing(agenda.timedHearings, {
    loadedCairoDate: overview.cairoToday,
    currentCairoDate,
    currentCairoMinutes: currentCairoParts.minutes,
  }, agenda.nextOutsidePreview);
  const otherHearingCount = hearingCount - (featuredHearing ? 1 : 0);
  const loadedShortDate = formatCairoShortDateArabic(overview.cairoToday);
  const currentCairoFormatted = formatCairoDateArabic(currentCairoDate);

  const consolidatedAlerts = buildConsolidatedTodayAlerts(agenda, operatingAlerts);

  const hasAnyItems =
    agenda.hearings.length > 0 ||
    agenda.draftDeadlines.length > 0 ||
    upcomingConfirmedDeadlines.length > 0 ||
    dueAndOverdueTasks.length > 0 ||
    agenda.undatedTasks.length > 0;

  const renderStaleActionBadge = (id: string, testId: string) =>
    isStaleDate ? (
      <span
        id={id}
        data-testid={testId}
        data-stale-action-context="true"
        className="block w-full text-xs font-semibold text-[#A4262C] bg-[#FFF4F4] border border-[#A4262C]/30 rounded-[6px] px-[6px] py-[2px] leading-tight text-center sm:text-start"
      >
        <IconWarning className="inline-block w-3.5 h-3.5 me-1 align-text-bottom shrink-0" aria-hidden="true" />
        <span>
          بيانات {loadedShortDate} — ليست أجندة اليوم
        </span>
      </span>
    ) : null;

  const renderHearingRow = (h: AgendaHearingItemDTO) => (
    <article
      key={h.id}
      data-testid={`agenda-item-hearing-${h.id}`}
      className="p-[10px] sm:p-5 hover:bg-[#F7F8F5]/70 transition-colors flex flex-col sm:flex-row gap-3.5 sm:gap-4"
    >
      {/* Time Column */}
      <div className="sm:w-28 shrink-0 flex sm:flex-col items-center sm:items-start justify-between sm:justify-start gap-1 sm:pt-0.5 sm:border-e sm:border-[#E1E5DF] sm:pe-3">
        {h.hearingTime ? (
          <>
            <span className="inline-flex items-center gap-1.5 text-sm font-bold text-[#15594B] bg-[#E8F2ED] border border-[#206452]/20 px-2.5 py-1 rounded-[9px]">
              <IconClock className="w-3.5 h-3.5 shrink-0" />
              <span>{renderArabicTimeLabel(h.timeLabel)}</span>
            </span>
            <span className="text-xs text-[#586B65]">موعد محدد</span>
          </>
        ) : (
          <span
            data-testid={`hearing-unknown-time-${h.id}`}
            className="inline-block text-xs font-semibold px-2.5 py-1 rounded-[9px] bg-[#FBF3DF] text-[#805C24] border border-[#EACA88]"
          >
            {h.timeLabel}
          </span>
        )}
      </div>

      {/* Hearing Details Column */}
      <div className="flex-1 min-w-0 flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Link
              href={`/matters/${h.matterId}`}
              className="inline-flex min-h-[44px] items-center text-base font-bold text-[#182E2A] hover:text-[#15594B] hover:underline [overflow-wrap:anywhere]"
            >
              {h.matterTitle}
            </Link>
            <bdi
              dir="ltr"
              className="text-xs font-mono font-semibold text-[#15594B] bg-[#E8F2ED] px-2 py-0.5 rounded-[9px] border border-[#206452]/20"
            >
              {h.matterFileCode}
            </bdi>
          </div>
          <span className="text-xs font-medium px-2.5 py-0.5 rounded-[9px] bg-[#F7F8F5] text-[#586B65] border border-[#E1E5DF]">
            جلسة قضائية
          </span>
        </div>

        <div className="text-sm text-[#586B65] flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span>
            <strong className="text-[#182E2A] font-semibold">{h.courtName}</strong>
          </span>
          {h.circuit && (
            <>
              <span aria-hidden="true" className="text-[#E1E5DF]">•</span>
              <span>{h.circuit}</span>
            </>
          )}
          <span aria-hidden="true" className="text-[#E1E5DF]">•</span>
          <span>
            قيد: <bdi dir="ltr">{h.proceedingLabel}</bdi>
          </span>
        </div>

        {(h.clientNames.length > 0 || h.paperLocationName) && (
          <div className="text-xs text-[#586B65] flex flex-wrap items-center gap-x-4 gap-y-1">
            {h.clientNames.length > 0 && (
              <span>
                الموكل: <strong className="text-[#182E2A]">{h.clientNames.join('، ')}</strong>
              </span>
            )}
            {h.paperLocationName && (
              <span>
                الحفظ الورقي: <strong className="text-[#182E2A]">{h.paperLocationName}</strong>
              </span>
            )}
          </div>
        )}

        {h.purpose && (
          <div className="bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] p-2.5 text-xs text-[#182E2A] flex items-center gap-2">
            <IconGavel className="w-4 h-4 text-[#15594B] shrink-0" />
            <span>
              <strong className="text-[#586B65]">المطلوب قبل الجلسة:</strong> {h.purpose}
            </span>
          </div>
        )}

        <div className="pt-1 flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          <Link
            href={`/hearings/${h.id}/result`}
            aria-labelledby={isStaleDate ? `hearing-result-label-${h.id}` : undefined}
            aria-describedby={isStaleDate ? `hearing-stale-context-result-${h.id}` : undefined}
            className={
              isStaleDate
                ? 'w-full sm:w-auto min-h-[44px] px-[10px] py-[6px] leading-tight bg-[#15594B] hover:bg-[#0E4338] text-white rounded-[9px] text-sm font-semibold inline-flex flex-col items-stretch sm:items-start justify-center gap-[4px] max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2'
                : 'min-h-[44px] px-3 py-1.5 leading-tight bg-[#15594B] hover:bg-[#0E4338] text-white rounded-[9px] text-sm font-semibold inline-flex flex-wrap items-center justify-center text-center gap-2 max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2'
            }
          >
            <span
              id={isStaleDate ? `hearing-result-label-${h.id}` : undefined}
              className="inline-flex items-center justify-center gap-1.5"
            >
              <IconGavel className="w-4 h-4 shrink-0" />
              <span>تسجيل النتيجة</span>
            </span>
            {renderStaleActionBadge(
              `hearing-stale-context-result-${h.id}`,
              `hearing-stale-context-result-${h.id}`
            )}
          </Link>
          <Link
            href={`/matters/${h.matterId}`}
            aria-labelledby={isStaleDate ? `hearing-matter-label-${h.id}` : undefined}
            aria-describedby={isStaleDate ? `hearing-stale-context-matter-${h.id}` : undefined}
            className={
              isStaleDate
                ? 'w-full sm:w-auto min-h-[44px] px-[10px] py-[6px] leading-tight bg-white border border-[#E1E5DF] hover:bg-[#F7F8F5] text-[#182E2A] rounded-[9px] text-sm font-medium inline-flex flex-col items-stretch sm:items-start justify-center gap-[4px] max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2'
                : 'min-h-[44px] px-3 py-1.5 leading-tight bg-white border border-[#E1E5DF] hover:bg-[#F7F8F5] text-[#182E2A] rounded-[9px] text-sm font-medium inline-flex flex-wrap items-center justify-center text-center gap-1.5 max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2'
            }
          >
            <span
              id={isStaleDate ? `hearing-matter-label-${h.id}` : undefined}
              className="inline-flex items-center justify-center gap-1.5"
            >
              <IconFolder className="w-4 h-4 text-[#586B65] shrink-0" />
              <span>فتح الملف</span>
            </span>
            {renderStaleActionBadge(
              `hearing-stale-context-matter-${h.id}`,
              `hearing-stale-context-matter-${h.id}`
            )}
          </Link>
        </div>
      </div>
    </article>
  );

  const renderWeeklySummaryCard = () => (
    <section
      aria-label={isStaleDate ? `ملخص أسبوع يوم ${overview.cairoToday}` : 'ملخص الأسبوع الحالي'}
      className="bg-white rounded-[15px] border border-[#E1E5DF] p-4 sm:p-5 shadow-xs space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
        <div className="flex items-center gap-2">
          <IconCalendar className="w-5 h-5 text-[#15594B]" />
          <h2 className="text-base font-bold text-[#182E2A]">
            {isStaleDate ? `ملخص الأسبوع (يوم ${loadedShortDate})` : 'ملخص الأسبوع'}
          </h2>
        </div>
        <span className="text-xs font-medium text-[#586B65] bg-[#F7F8F5] px-2.5 py-1 rounded-[9px] border border-[#E1E5DF]">
          <bdi dir="ltr">{weeklySummary.startDate}</bdi> — <bdi dir="ltr">{weeklySummary.endDate}</bdi>
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2.5 text-center">
        <div className="p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF]">
          <span className="text-[11px] text-[#586B65] block">الجلسات</span>
          <strong className="text-lg font-bold text-[#15594B] mt-0.5 block">{weeklySummary.hearingsCount}</strong>
        </div>
        <div className="p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF]">
          <span className="text-[11px] text-[#586B65] block">المواعيد</span>
          <strong className="text-lg font-bold text-[#15594B] mt-0.5 block">{weeklySummary.confirmedDeadlinesCount}</strong>
        </div>
        <div className="p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF]">
          <span className="text-[11px] text-[#586B65] block">المهام</span>
          <strong className="text-lg font-bold text-[#15594B] mt-0.5 block">{weeklySummary.tasksCount}</strong>
        </div>
      </div>

      <div className="text-xs text-[#586B65] leading-relaxed bg-[#F7F8F5] p-3 rounded-[9px] border border-[#E1E5DF] space-y-2">
        <p>{operatingAlerts.workerStatusNote}</p>
        <Link
          href="/inbox"
          data-testid="today-inbox-link"
          className="font-bold text-[#15594B] hover:underline min-h-[44px] inline-flex items-center gap-2"
        >
          <IconBell className="w-4 h-4 shrink-0" />
          <span>صندوق التنبيهات وحالة العامل</span>
          {(operatingAlerts.unreadRemindersCount > 0 || operatingAlerts.failedRemindersCount > 0) && (
            <span
              className={`text-xs font-bold px-2 py-0.5 rounded-full border ${
                operatingAlerts.failedRemindersCount > 0
                  ? 'bg-[#FFF4F4] text-[#A4262C] border-[#A4262C]/30'
                  : 'bg-[#E8F2ED] text-[#15594B] border-[#206452]/20'
              }`}
            >
              {operatingAlerts.failedRemindersCount > 0
                ? `${operatingAlerts.failedRemindersCount} فشل`
                : operatingAlerts.unreadRemindersCount}
            </span>
          )}
        </Link>
      </div>
    </section>
  );

  return (
    <div
      className="space-y-3 sm:space-y-5 max-w-[1280px] mx-auto"
      data-testid="today-view"
      data-snapshot-date={overview.cairoToday}
      data-snapshot-generated-at={overview.generatedAtIso}
    >
      <AgendaNavTabs activeTab="today" />
      {/* Diwan Header Bar (compact on mobile/tablet so featured actions sit above the fold) */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 sm:pb-3 border-b border-[#E1E5DF]">
        <div className="min-w-0 space-y-0.5">
          <h1 className="text-[1.44rem] sm:text-[1.8rem] font-bold text-[#182E2A] leading-tight">
            {isStaleDate ? `أجندة يوم ${loadedShortDate}` : 'أجندة اليوم'}
          </h1>
          <div className="flex flex-wrap items-center gap-1.5 text-xs sm:text-sm text-[#586B65]">
            <IconCalendar className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-[#15594B] shrink-0" />
            <p className="font-semibold text-[#182E2A]" data-testid="today-cairo-date">
              {isStaleDate ? (
                <>
                  بيانات يوم {overview.cairoTodayFormatted} — اليوم بتوقيت القاهرة {currentCairoFormatted}
                </>
              ) : (
                <>
                  {overview.cairoTodayFormatted}<bdi className="sr-only" dir="ltr">{overview.cairoToday}</bdi>
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0 max-w-full">
          <Link
            href="/agenda"
            aria-label="فتح الأجندة"
            className="min-h-[44px] min-w-[44px] max-w-full px-2.5 sm:px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] inline-flex flex-wrap items-center justify-center gap-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <IconCalendar className="w-4 h-4 text-[#15594B] shrink-0" />
            <span className="hidden sm:inline">فتح الأجندة</span>
            <span className="sm:hidden text-xs">الأجندة</span>
          </Link>
          <button
            type="button"
            data-testid="today-refresh-button"
            onClick={() => void refreshToday({ manual: true })}
            disabled={isLoading}
            aria-busy={isLoading}
            className="min-h-[44px] min-w-[44px] max-w-full px-2.5 sm:px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-xs sm:text-sm font-semibold rounded-[9px] border border-[#E1E5DF] inline-flex flex-wrap items-center justify-center gap-1.5 disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <IconRefresh className={`w-4 h-4 text-[#15594B] shrink-0 ${isLoading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
            <span>{isLoading ? 'جارٍ التحديث...' : 'تحديث'}</span>
          </button>
        </div>
      </div>

      {isStaleDate && (
        <div
          role="alert"
          data-testid="today-stale-date-banner"
          className="p-3 bg-[#FFF4F4] border border-[#A4262C]/35 rounded-[9px] text-xs sm:text-sm font-semibold text-[#A4262C] flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            البيانات المعروضة تخص يوم {overview.cairoTodayFormatted} وليست أجندة اليوم الحالي بتوقيت القاهرة ({currentCairoFormatted}).
          </span>
          <button
            type="button"
            data-testid="today-stale-retry-button"
            onClick={() => void refreshToday({ manual: true })}
            disabled={isLoading}
            className="min-h-[44px] px-3 py-1.5 rounded-[9px] bg-[#A4262C] hover:bg-[#881D22] text-white text-xs font-bold disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            {isLoading ? 'جارٍ التحديث...' : 'تحديث لليوم الحالي'}
          </button>
        </div>
      )}

      {refreshError && (
        <div
          role="alert"
          className="p-3 bg-[#FFF4F4] border border-[#A4262C]/30 rounded-[9px] text-xs font-medium text-[#A4262C] flex items-center justify-between gap-2"
        >
          <span>{refreshError}</span>
          <button
            type="button"
            onClick={() => setRefreshError(null)}
            aria-label="إغلاق تنبيه التحديث"
            className="px-2 py-1 font-bold min-h-[44px] min-w-[44px] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {/* Consolidated Operational Alerts & Court Conflicts (V01 + V02) */}
      {(consolidatedAlerts.conflictAlerts.length > 0 ||
        consolidatedAlerts.summaryItems.length > 0 ||
        consolidatedAlerts.extraNotes.length > 0) && (
        <div role="region" aria-label="تنبيهات التشغيل" className="space-y-2">
          {consolidatedAlerts.conflictAlerts.map((c) => (
            <div
              key={c.key}
              role="alert"
              className="p-2.5 sm:p-3 bg-[#FBF3DF] border border-[#EACA88] text-[#805C24] rounded-[9px] text-xs sm:text-sm font-semibold flex items-center gap-2"
            >
              <IconWarning className="w-4 h-4 shrink-0" />
              <span>{c.message}</span>
            </div>
          ))}
          {consolidatedAlerts.summaryItems.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {consolidatedAlerts.summaryItems.map((item) => {
                const chipClass =
                  item.severity === 'danger'
                    ? 'bg-[#FFF4F4] border-[#A4262C]/30 text-[#A4262C] hover:bg-[#FFE8E8]'
                    : item.severity === 'warning'
                      ? 'bg-[#FFF0E8] border-[#944224]/25 text-[#944224] hover:bg-[#FCE3D5]'
                      : 'bg-[#E8F2ED] border-[#206452]/20 text-[#15594B] hover:bg-[#D8EAE0]';
                const shortLabel = ALERT_SHORT_LABELS[item.kind] ?? item.message;
                return (
                  <Link
                    key={item.key}
                    href={item.href ?? '/today'}
                    aria-label={item.message}
                    className={`min-h-[44px] px-2.5 py-1.5 rounded-[9px] border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${chipClass}`}
                  >
                    <span>{shortLabel}:</span>
                    <strong className="font-bold">
                      <bdi dir="ltr">{item.count}</bdi>
                    </strong>
                  </Link>
                );
              })}
            </div>
          )}
          {consolidatedAlerts.extraNotes.map((note, idx) => (
            <div
              key={idx}
              className="p-2.5 sm:p-3 bg-[#E8F2ED] border border-[#206452]/20 text-[#15594B] rounded-[9px] text-xs sm:text-sm font-medium"
            >
              {note}
            </div>
          ))}
        </div>
      )}

      {taskActionNotice && (
        <div role="status" className="p-3 bg-[#E8F2ED] border border-[#206452]/25 text-[#206452] rounded-[9px] text-sm font-medium">
          {taskActionNotice}
        </div>
      )}
      {taskActionError && (
        <div role="alert" className="p-3 bg-[#FFF4F4] border border-[#A4262C]/30 text-[#A4262C] rounded-[9px] text-sm font-medium">
          {taskActionError}
        </div>
      )}

      {!hasAnyItems ? (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(315px,31.5%)] gap-5 items-start">
          <div className="space-y-5">
            <div data-testid="agenda-empty-state">
              <EmptyStateContainer
                title={
                  isStaleDate
                    ? `لا توجد عناصر في البيانات المحمّلة ليوم ${loadedShortDate}`
                    : 'لا توجد جلسات أو مواعيد أو مهام مستحقة اليوم'
                }
                description={
                  isStaleDate
                    ? `البيانات المعروضة تخص يوم ${overview.cairoTodayFormatted} (${overview.cairoToday}) ولا تثبت خلو اليوم الحالي بتوقيت القاهرة (${currentCairoDate}). استخدم زر التحديث لتحميل أجندة اليوم الحالي.`
                    : 'يومك خالٍ من الأعمال المجدولة حالياً. يمكنك مراجعة الأجندة الكاملة أو إضافة مهمة جديدة أو موعد قانوني.'
                }
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    {isStaleDate && (
                      <button
                        type="button"
                        onClick={() => void refreshToday({ manual: true })}
                        disabled={isLoading}
                        className="px-4 py-2 bg-[#A4262C] hover:bg-[#881D22] text-white text-sm font-bold rounded-[9px] min-h-[44px] inline-flex items-center disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
                      >
                        {isLoading ? 'جارٍ التحديث...' : 'تحديث لليوم الحالي'}
                      </button>
                    )}
                    <Link
                      href="/agenda"
                      className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] inline-flex items-center"
                    >
                      عرض الأجندة
                    </Link>
                    <Link
                      href="/tasks"
                      className="px-4 py-2 bg-white text-[#15594B] border border-[#E1E5DF] hover:bg-[#F7F8F5] text-sm font-bold rounded-[9px] min-h-[44px] inline-flex items-center"
                    >
                      إضافة مهمة
                    </Link>
                  </div>
                }
              />
            </div>
          </div>

          <div className="space-y-5">
            <DiwanMonthNavigator
              currentCairoDate={currentCairoDate}
              snapshotCairoDate={overview.cairoToday}
            />
            {renderWeeklySummaryCard()}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(315px,31.5%)] gap-5 items-start">
          {/* WORKING COLUMN (Right in RTL ~68.5%) */}
          <div className="flex flex-col gap-5 min-w-0">
            {/* Truthful Featured Upcoming Hearing Card */}
            {featuredHearing && (
              <article
                data-testid={`agenda-item-hearing-${featuredHearing.id}`}
                className="relative overflow-hidden rounded-[15px] bg-[#174C41] text-[#E6F0E9] p-4 sm:p-6 shadow-sm"
              >
                <CourtElevationArt className="hidden sm:block absolute bottom-0 end-0 w-[42%] max-w-[330px] h-auto text-[#E6CB8E] opacity-[0.17]" />

                <div className="relative z-10 space-y-2 sm:space-y-3">
                  <div className="flex flex-wrap items-center gap-2.5 text-xs font-semibold">
                    <span className="inline-flex items-center gap-1.5 text-[#FFE6B1]">
                      <span className="w-2 h-2 rounded-full bg-[#FFE6B1]" aria-hidden="true" />
                      <span>الجلسة القادمة</span>
                    </span>
                    <span aria-hidden="true" className="text-[#E6F0E9]/30">|</span>
                    <span className="inline-flex items-center gap-1.5 text-white">
                      <IconClock className="w-3.5 h-3.5 text-[#FFE6B1]" />
                      <span>{renderArabicTimeLabel(featuredHearing.timeLabel)}</span>
                    </span>
                  </div>

                  <div className="space-y-1.5">
                    <h2 className="text-xl sm:text-2xl font-bold text-white leading-snug [overflow-wrap:anywhere]">
                      <Link
                        href={`/matters/${featuredHearing.matterId}`}
                        className="hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] rounded"
                      >
                        {featuredHearing.matterTitle}
                      </Link>
                    </h2>

                    <div className="text-sm text-[#E6F0E9] flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <span>{featuredHearing.courtName}</span>
                      {featuredHearing.circuit && (
                        <>
                          <span aria-hidden="true" className="text-[#E6F0E9]/40">•</span>
                          <span>{featuredHearing.circuit}</span>
                        </>
                      )}
                    </div>

                    <div className="text-xs sm:text-sm text-[#D4E3DD] flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>
                        قضية <bdi dir="ltr" className="font-mono font-semibold text-white">{featuredHearing.proceedingLabel}</bdi>
                      </span>
                      <span aria-hidden="true" className="text-[#E6F0E9]/40">•</span>
                      <span>
                        ملف <bdi dir="ltr" className="font-mono font-semibold text-white">{featuredHearing.matterFileCode}</bdi>
                      </span>
                    </div>

                    {(featuredHearing.clientNames.length > 0 || featuredHearing.paperLocationName) && (
                      <div className="text-xs text-[#D4E3DD] flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5">
                        {featuredHearing.clientNames.length > 0 && (
                          <span>
                            الموكل: <strong className="text-white">{featuredHearing.clientNames.join('، ')}</strong>
                          </span>
                        )}
                        {featuredHearing.paperLocationName && (
                          <span>
                            الحفظ الورقي: <strong className="text-white">{featuredHearing.paperLocationName}</strong>
                          </span>
                        )}
                      </div>
                    )}

                    {featuredHearing.purpose && (
                      <p className="text-xs sm:text-sm text-[#FFE6B1] pt-1">
                        المطلوب قبل الجلسة: {featuredHearing.purpose}
                      </p>
                    )}
                  </div>

                  <div className="pt-1.5 flex flex-wrap items-center gap-2 sm:gap-2.5 min-w-0 max-w-full">
                    <Link
                      href={`/hearings/${featuredHearing.id}/result`}
                      className="min-h-[44px] px-4 py-2 rounded-[9px] bg-[#FFE6B1] hover:bg-[#EACA88] text-[#203D34] text-sm font-bold inline-flex flex-wrap items-center justify-center text-center gap-2 max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <IconGavel className="w-4 h-4 shrink-0" />
                      <span>تسجيل النتيجة</span>
                    </Link>
                    <Link
                      href={`/matters/${featuredHearing.matterId}`}
                      className="min-h-[44px] px-4 py-2 rounded-[9px] border border-[#E6F0E9]/35 bg-[#102F2B]/40 hover:bg-[#102F2B]/70 text-white text-sm font-semibold inline-flex flex-wrap items-center justify-center text-center gap-2 max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1]"
                    >
                      <IconFolder className="w-4 h-4 shrink-0" />
                      <span>فتح الملف</span>
                    </Link>
                  </div>
                </div>
              </article>
            )}

            {/* Remaining Hearings */}
            <section
              id="today-hearings-section"
              data-testid="today-hearings-section"
              aria-labelledby="today-hearings-heading"
              className="bg-white border border-[#E1E5DF] rounded-[15px] overflow-hidden shadow-xs"
            >
              <div className="p-4 px-5 border-b border-[#E1E5DF] flex flex-wrap items-center justify-between gap-2 bg-white">
                <div className="flex flex-wrap items-center gap-2.5">
                  <IconGavel className="w-5 h-5 text-[#15594B]" />
                  <h2 id="today-hearings-heading" className="text-lg font-bold text-[#182E2A]">
                    {isStaleDate
                      ? `جلسات ${loadedShortDate} (${hearingCount})`
                      : `${featuredHearing ? 'باقي جلسات اليوم' : 'جلسات اليوم'} (${otherHearingCount})`}
                  </h2>
                  {isStaleDate && (
                    <span
                      data-testid="today-hearings-stale-badge"
                      className="text-xs font-bold px-2.5 py-0.5 rounded-[9px] bg-[#FFF4F4] text-[#A4262C] border border-[#A4262C]/30"
                    >
                      بيانات يوم <bdi dir="ltr">{overview.cairoToday}</bdi> — ليست اليوم الحالي
                    </span>
                  )}
                </div>
                <Link
                  href="/agenda"
                  className="min-h-[44px] px-3 py-1.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] border border-[#E1E5DF] rounded-[9px] text-xs font-semibold text-[#15594B] inline-flex items-center gap-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <IconCalendar className="w-3.5 h-3.5" />
                  <span>عرض الأجندة</span>
                </Link>
              </div>

              <PreviewNotice date={overview.cairoToday} section="hearings" shown={remainingTimedHearings.length + agenda.untimedHearings.length} total={otherHearingCount} stale={isStaleDate} />
              {agenda.hearings.length === 0 ? (
                <p className="text-sm text-[#586B65] p-5">
                  {isStaleDate
                    ? `لا توجد جلسات قضائية مسجلة يوم ${loadedShortDate}. حدّث الصفحة لعرض اليوم الحالي.`
                    : 'لا توجد جلسات قضائية محددة لهذا اليوم.'}
                </p>
              ) : remainingTimedHearings.length === 0 && agenda.untimedHearings.length === 0 ? (
                <p className="text-sm text-[#586B65] p-5">
                  لا توجد جلسات أخرى متبقية اليوم.
                </p>
              ) : (
                <div className="divide-y divide-[#E1E5DF]">
                  {remainingTimedHearings.map(renderHearingRow)}

                  {untimedCount > 0 && (
                    <div
                      data-testid="agenda-unknown-time-group"
                      className="bg-[#F7F8F5] p-[8px] sm:p-4 space-y-2.5 sm:space-y-3"
                    >
                      <div className="flex items-center gap-2 px-1">
                        <IconClock className="w-4 h-4 text-[#805C24]" />
                        <h3 className="text-sm font-bold text-[#182E2A]">
                          جلسات بدون ساعة محددة ({untimedCount})
                        </h3>
                      </div>
                      <PreviewNotice date={overview.cairoToday} section="untimed" shown={agenda.untimedHearings.length} total={untimedCount} stale={isStaleDate} />
                      <div className="bg-white border border-[#E1E5DF] rounded-[9px] divide-y divide-[#E1E5DF]">
                        {agenda.untimedHearings.map(renderHearingRow)}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Draft Deadlines Needing Manual Review */}
            <section
              id="today-deadlines-review-section"
              data-testid="today-deadlines-review-section"
              aria-labelledby="today-deadlines-review-heading"
              className="bg-white border border-[#E1E5DF] rounded-[15px] overflow-hidden shadow-xs"
            >
              <div className="p-4 px-5 border-b border-[#E1E5DF] flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <IconWarning className="w-5 h-5 text-[#944224] shrink-0" />
                  <h2 id="today-deadlines-review-heading" className="text-base font-bold text-[#182E2A] [overflow-wrap:anywhere]">
                    {isStaleDate
                      ? `المواعيد القانونية — تحتاج مراجعة · يوم ${loadedShortDate} (${draftCount})`
                      : `المواعيد القانونية — تحتاج مراجعة (${draftCount})`}
                  </h2>
                </div>
                <span className="bg-[#FFF0E8] text-[#944224] text-xs font-bold px-2.5 py-0.5 rounded-[9px] shrink-0 max-w-full">
                  يحتاج مراجعة
                </span>
              </div>

              <PreviewNotice date={overview.cairoToday} section="drafts" shown={agenda.draftDeadlines.length} total={draftCount} stale={isStaleDate} />
              {agenda.draftDeadlines.length === 0 ? (
                <p className="text-sm text-[#586B65] p-4 px-5">
                  لا توجد مسودات مواعيد قانونية بانتظار المراجعة.
                </p>
              ) : (
                <div className="divide-y divide-[#E1E5DF]">
                  {agenda.draftDeadlines.map((d) => (
                    <article
                      key={d.id}
                      data-testid={`agenda-item-deadline-${d.id}`}
                      className="p-4 px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-bold text-[#182E2A] [overflow-wrap:anywhere]">{d.title}</h3>
                          <bdi dir="ltr" className="text-xs font-mono text-[#15594B] bg-[#E8F2ED] px-2 py-0.5 rounded-[9px]">
                            {d.matterFileCode}
                          </bdi>
                        </div>
                        <div className="text-xs text-[#586B65]">
                          {d.matterTitle} • {d.dueDate ? formatCairoDateArabic(d.dueDate) : 'بدون تاريخ محدد'}
                        </div>
                      </div>
                      <div className="flex flex-col items-stretch sm:items-end gap-1.5 shrink-0 max-w-full">
                        <Link
                          href={`/deadlines?review=${d.id}`}
                          aria-labelledby={isStaleDate ? `deadline-review-label-${d.id}` : undefined}
                          aria-describedby={isStaleDate ? `deadline-stale-context-${d.id}` : undefined}
                          className={
                            isStaleDate
                              ? 'shrink-0 min-h-[44px] px-[10px] py-[6px] bg-[#FFF0E8] hover:bg-[#FCE3D5] text-[#944224] text-xs font-bold rounded-[9px] inline-flex flex-col items-stretch sm:items-start justify-center gap-[4px] max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#944224]'
                              : 'shrink-0 min-h-[44px] px-3.5 py-2 bg-[#FFF0E8] hover:bg-[#FCE3D5] text-[#944224] text-xs font-bold rounded-[9px] inline-flex items-center justify-center gap-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#944224]'
                          }
                        >
                          <span
                            id={isStaleDate ? `deadline-review-label-${d.id}` : undefined}
                            className="inline-flex items-center justify-center gap-1.5"
                          >
                            <IconCheck className="w-4 h-4" />
                            <span>يحتاج مراجعة</span>
                          </span>
                          {renderStaleActionBadge(
                            `deadline-stale-context-${d.id}`,
                            `deadline-stale-context-${d.id}`
                          )}
                        </Link>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>

            {/* Confirmed & Overdue Deadlines */}
            <section
              id="today-deadlines-upcoming-section"
              data-testid="today-deadlines-upcoming-section"
              aria-labelledby="today-deadlines-upcoming-heading"
              className="bg-white border border-[#E1E5DF] rounded-[15px] overflow-hidden shadow-xs"
            >
              <div className="p-4 px-5 border-b border-[#E1E5DF] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <IconDeadline className="w-5 h-5 text-[#15594B] shrink-0" />
                  <h2 id="today-deadlines-upcoming-heading" className="text-base font-bold text-[#182E2A]">
                    {isStaleDate
                      ? `مواعيد قانونية مؤكدة · يوم ${loadedShortDate} (${deadlinesCount})`
                      : `مواعيد قانونية مؤكدة (${deadlinesCount})`}
                  </h2>
                </div>
              </div>

              <PreviewNotice date={overview.cairoToday} section="deadlines" shown={upcomingConfirmedDeadlines.length} total={deadlinesCount} stale={isStaleDate} />
              {upcomingConfirmedDeadlines.length === 0 ? (
                <p className="text-sm text-[#586B65] p-4 px-5">
                  {isStaleDate
                    ? `لا توجد مواعيد قانونية مؤكدة يوم ${loadedShortDate}. حدّث الصفحة لعرض اليوم الحالي.`
                    : 'لا توجد مواعيد قانونية مؤكدة مستحقة اليوم أو متأخرة.'}
                </p>
              ) : (
                <div className="divide-y divide-[#E1E5DF]">
                  {upcomingConfirmedDeadlines.map((d) => (
                    <article
                      key={d.id}
                      data-testid={`agenda-item-deadline-${d.id}`}
                      className={`p-4 px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        d.isOverdue ? 'bg-[#FFF4F4]/60' : ''
                      }`}
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-bold text-[#182E2A] [overflow-wrap:anywhere]">{d.title}</h3>
                          {d.isOverdue && (
                            <span
                              data-testid={`deadline-overdue-badge-${d.id}`}
                              className="text-xs font-bold px-2 py-0.5 rounded-[9px] bg-[#FFF4F4] text-[#A4262C] border border-[#A4262C]/30"
                            >
                              متأخر
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-[#586B65] space-y-0.5">
                          <div>
                            ملف <bdi dir="ltr">{d.matterFileCode}</bdi> — {d.matterTitle}
                          </div>
                          {d.dueDate && (
                            <div>
                              {formatCairoDateArabic(d.dueDate)} — {d.dueTime ? renderArabicTimeLabel(d.timeLabel) : d.timeLabel}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col items-stretch sm:items-end gap-1.5 shrink-0 max-w-full">
                        <Link
                          href="/deadlines"
                          aria-labelledby={isStaleDate ? `deadline-manage-label-${d.id}` : undefined}
                          aria-describedby={isStaleDate ? `deadline-stale-context-${d.id}` : undefined}
                          className={
                            isStaleDate
                              ? 'shrink-0 min-h-[44px] px-[10px] py-[6px] bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#15594B] text-xs font-bold rounded-[9px] border border-[#E1E5DF] inline-flex flex-col items-stretch sm:items-start justify-center gap-[4px] max-w-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]'
                              : 'shrink-0 min-h-[44px] px-3.5 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#15594B] text-xs font-bold rounded-[9px] border border-[#E1E5DF] inline-flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]'
                          }
                        >
                          <span
                            id={isStaleDate ? `deadline-manage-label-${d.id}` : undefined}
                            className="inline-flex items-center justify-center"
                          >
                            إدارة الموعد القانوني
                          </span>
                          {renderStaleActionBadge(
                            `deadline-stale-context-${d.id}`,
                            `deadline-stale-context-${d.id}`
                          )}
                        </Link>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* SUPPORTING COLUMN (Left in RTL ~31.5%, min 315px) */}
          <div className="flex flex-col gap-5 min-w-0">
            <DiwanMonthNavigator
              currentCairoDate={currentCairoDate}
              snapshotCairoDate={overview.cairoToday}
            />

            {/* Overdue, Today's & Undated Tasks */}
            <section
              id="today-overdue-tasks-section"
              data-testid="today-overdue-tasks-section"
              aria-labelledby="today-tasks-heading"
              className="bg-white border border-[#E1E5DF] rounded-[15px] overflow-hidden shadow-xs"
            >
              <div className="p-4 border-b border-[#E1E5DF] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <IconTask className="w-5 h-5 text-[#15594B] shrink-0" />
                  <h2 id="today-tasks-heading" className="text-base font-bold text-[#182E2A]">
                    {isStaleDate
                      ? `مهام ${loadedShortDate} (${tasksCount})`
                      : `مهام اليوم والمتأخرة (${tasksCount})`}
                  </h2>
                </div>
                <Link
                  href="/tasks"
                  aria-label="عرض جميع المهام"
                  className="text-xs font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px] inline-flex items-center justify-center px-2"
                >
                  الكل
                </Link>
              </div>

              <PreviewNotice date={overview.cairoToday} section="tasks" shown={dueAndOverdueTasks.length} total={tasksCount} stale={isStaleDate} />
              <div className="p-4 space-y-3">
                {dueAndOverdueTasks.length === 0 ? (
                  <p className="text-sm text-[#586B65]">
                    {isStaleDate
                      ? `لا توجد مهام متأخرة أو مستحقة يوم ${loadedShortDate}. حدّث الصفحة لعرض اليوم الحالي.`
                      : 'لا توجد مهام متأخرة أو مستحقة اليوم.'}
                  </p>
                ) : (
                  <div className="space-y-3">
                    {dueAndOverdueTasks.map((t) => (
                      <article
                        key={t.id}
                        data-testid={`agenda-item-task-${t.id}`}
                        className={`bg-white rounded-[9px] border p-3.5 space-y-2.5 ${
                          t.isOverdue ? 'border-[#A4262C]/50 bg-[#FFF4F4]/30' : 'border-[#E1E5DF]'
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`text-xs font-semibold px-2 py-0.5 rounded border ${TASK_PRIORITY_CLASSES[t.priority]}`}>
                            مهمة • {TASK_PRIORITY_LABELS[t.priority]}
                          </span>
                          {t.isOverdue && (
                            <span className="text-xs font-bold px-2 py-0.5 rounded border bg-[#FFF4F4] text-[#A4262C] border-[#A4262C]/30">
                              متأخرة
                            </span>
                          )}
                        </div>
                        <h3 className="text-sm font-bold text-[#182E2A] [overflow-wrap:anywhere]">{t.title}</h3>
                        <div className="text-xs text-[#586B65] space-y-1">
                          <div>
                            {t.matterTitle ? (
                              <>
                                ملف <bdi dir="ltr">{t.matterFileCode}</bdi> — {t.matterTitle}
                              </>
                            ) : (
                              'مهمة عامة'
                            )}
                          </div>
                          {t.dueDate && (
                            <div>
                              {formatCairoDateArabic(t.dueDate)} ({t.dueTime ? renderArabicTimeLabel(t.timeLabel) : t.timeLabel})
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(completingTaskId)}
                          aria-labelledby={isStaleDate ? `task-complete-label-${t.id}` : undefined}
                          aria-describedby={isStaleDate ? `task-stale-context-${t.id}` : undefined}
                          onClick={() => handleCompleteTask(t)}
                          className={
                            isStaleDate
                              ? 'w-full px-[10px] py-[6px] bg-[#206452] hover:bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] inline-flex flex-col items-stretch justify-center gap-[4px] disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]'
                              : 'w-full px-3 py-2 bg-[#206452] hover:bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] inline-flex items-center justify-center gap-1.5 disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]'
                          }
                        >
                          <span
                            id={isStaleDate ? `task-complete-label-${t.id}` : undefined}
                            className="inline-flex items-center justify-center gap-1.5"
                          >
                            <IconCheck className="w-4 h-4" />
                            <span>{completingTaskId === t.id ? 'جارٍ التنفيذ...' : 'تمت'}</span>
                          </span>
                          {renderStaleActionBadge(
                            `task-stale-context-${t.id}`,
                            `task-stale-context-${t.id}`
                          )}
                        </button>
                      </article>
                    ))}
                  </div>
                )}

                {agenda.undatedTasks.length > 0 && (
                  <div
                    data-testid="agenda-undated-tasks-group"
                    className="bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] p-3.5 space-y-2.5"
                  >
                    <h3 className="text-sm font-bold text-[#182E2A]">
                      مهام بدون تاريخ محدد ({undatedCount})
                    </h3>
                    <PreviewNotice date={overview.cairoToday} section="undated" shown={agenda.undatedTasks.length} total={undatedCount} stale={isStaleDate} />
                    <div className="space-y-2">
                      {agenda.undatedTasks.map((t) => (
                        <div
                          key={t.id}
                          data-testid={`agenda-item-task-${t.id}`}
                          className="bg-white rounded-[9px] border border-[#E1E5DF] p-3 space-y-2"
                        >
                          <div>
                            <p className="text-sm font-bold text-[#182E2A] [overflow-wrap:anywhere]">{t.title}</p>
                            <p className="text-xs text-[#586B65]">
                              {t.matterTitle ? (
                                <>
                                  <bdi dir="ltr">{t.matterFileCode}</bdi> — {t.matterTitle}
                                </>
                              ) : (
                                'مهمة عامة بدون تاريخ'
                              )}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={Boolean(completingTaskId)}
                            aria-labelledby={isStaleDate ? `task-complete-label-${t.id}` : undefined}
                            aria-describedby={isStaleDate ? `task-stale-context-${t.id}` : undefined}
                            onClick={() => handleCompleteTask(t)}
                            className={
                              isStaleDate
                                ? 'w-full px-[10px] py-[6px] bg-[#206452] hover:bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] inline-flex flex-col items-stretch justify-center gap-[4px] disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]'
                                : 'w-full px-3 py-2 bg-[#206452] hover:bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] inline-flex items-center justify-center gap-1.5 disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]'
                            }
                          >
                            <span
                              id={isStaleDate ? `task-complete-label-${t.id}` : undefined}
                              className="inline-flex items-center justify-center gap-1.5"
                            >
                              <IconCheck className="w-4 h-4" />
                              <span>{completingTaskId === t.id ? 'جارٍ التنفيذ...' : 'تمت'}</span>
                            </span>
                            {renderStaleActionBadge(
                              `task-stale-context-${t.id}`,
                              `task-stale-context-${t.id}`
                            )}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {renderWeeklySummaryCard()}
          </div>
        </div>
      )}
    </div>
  );
}
