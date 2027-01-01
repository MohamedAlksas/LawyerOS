'use client';

import { RecoveryControl } from '@/components/recovery/control';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { GuardedLink as Link, useHasFormDraft } from '@/components/navigation-guard';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import {
  hearingActionDraftScope,
  hearingScheduleDraftScope,
  reconcileHearingsWithMutations,
  type LocalHearingMutation,
} from './hearing-recovery';
import { renderArabicTimeLabel } from '@/components/productivity/productivity-ui-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import {
  HearingDTO,
  HEARING_STATUS_LABELS,
  HEARING_STATUS_CLASSES,
  formatDuplicateDateSavedWarning,
  formatHearingDateDisplay,
  formatHearingTimeDisplay,
  isHearingDateInFutureCairo,
} from './hearing-ui-types';
import { ScheduleHearingModal } from './schedule-hearing-modal';
import { RescheduleHearingModal } from './reschedule-hearing-modal';
import { CancelHearingModal } from './cancel-hearing-modal';

interface HearingListProps {
  actorId: string;
  proceedingId: string;
  matterId: string;
  initialHearings: HearingDTO[];
  courtName?: string | null;
  circuit?: string | null;
  isReadOnly?: boolean;
  serverCairoToday?: string;
}

function sortHearingsForProceeding(a: HearingDTO, b: HearingDTO): number {
  return a.hearingDate.localeCompare(b.hearingDate) || a.id.localeCompare(b.id);
}

function mergeHearingIntoList(list: HearingDTO[], incoming: HearingDTO): HearingDTO[] {
  const withoutExisting = list.filter((h) => h.id !== incoming.id);
  const next = [...withoutExisting, incoming];
  next.sort(sortHearingsForProceeding);
  return next;
}

export function HearingList({
  actorId,
  proceedingId,
  matterId,
  initialHearings,
  courtName,
  circuit,
  isReadOnly = false,
  serverCairoToday,
}: HearingListProps) {
  const router = useRouter();
  const { showToast } = useDiwanPreferences();
  const effectiveCairoToday = serverCairoToday ?? getCairoTodayDateString();
  const [hearings, setHearings] = useState<HearingDTO[]>(initialHearings);
  const hearingsRef = useRef<HearingDTO[]>(initialHearings);
  useEffect(() => {
    hearingsRef.current = hearings;
  }, [hearings]);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [duplicateDateBanner, setDuplicateDateBanner] = useState<{ message: string } | null>(null);
  const duplicateBannerRef = useRef<HTMLDivElement | null>(null);
  const refreshGenRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const localMutationsRef = useRef<Map<string, LocalHearingMutation<HearingDTO>>>(new Map());
  const prevProceedingIdRef = useRef(proceedingId);
  const prevInitialHearingsRef = useRef(initialHearings);

  useEffect(() => {
    if (prevProceedingIdRef.current !== proceedingId) {
      prevProceedingIdRef.current = proceedingId;
      prevInitialHearingsRef.current = initialHearings;
      refreshGenRef.current += 1;
      mutationSeqRef.current = 0;
      localMutationsRef.current.clear();
      setHearings(initialHearings);
      setRefreshError(null);
      setIsRefreshing(false);
      setDuplicateDateBanner(null);
      return;
    }
    if (prevInitialHearingsRef.current !== initialHearings) {
      prevInitialHearingsRef.current = initialHearings;
      setHearings(
        reconcileHearingsWithMutations(
          initialHearings,
          localMutationsRef.current,
          sortHearingsForProceeding
        )
      );
    }
  }, [initialHearings, proceedingId]);

  const hasDraft = useHasFormDraft();
  const pendingSchedule = hasDraft(
    actorId,
    hearingScheduleDraftScope(matterId, proceedingId, 'proceeding')
  );

  // Modal active states & epochs (fresh mount per open)
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [scheduleDialogEpoch, setScheduleDialogEpoch] = useState(0);
  const [selectedHearingForReschedule, setSelectedHearingForReschedule] = useState<HearingDTO | null>(null);
  const [rescheduleDialogEpoch, setRescheduleDialogEpoch] = useState(0);
  const [selectedHearingForCancel, setSelectedHearingForCancel] = useState<HearingDTO | null>(null);
  const [cancelDialogEpoch, setCancelDialogEpoch] = useState(0);

  // Trigger element reference to restore focus on close
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const scheduleButtonRef = useRef<HTMLButtonElement | null>(null);

  const openWithFocus = (triggerEl?: HTMLElement | null) => {
    lastTriggerRef.current = triggerEl || (document.activeElement as HTMLElement | null);
  };

  const closeAndRestoreFocus = useCallback((callback: () => void) => {
    const trigger = lastTriggerRef.current;
    callback();
    requestAnimationFrame(() => {
      if (trigger?.isConnected) {
        trigger.focus();
      } else if (scheduleButtonRef.current?.isConnected) {
        scheduleButtonRef.current.focus();
      } else {
        document.getElementById('main-content')?.focus();
      }
    });
  }, []);

  const dismissDuplicateDateBanner = useCallback(() => {
    const trigger = lastTriggerRef.current;
    setDuplicateDateBanner(null);
    requestAnimationFrame(() => {
      if (scheduleButtonRef.current?.isConnected) {
        scheduleButtonRef.current.focus();
      } else if (trigger?.isConnected) {
        trigger.focus();
      } else {
        document.getElementById('main-content')?.focus();
      }
    });
  }, []);

  const refreshHearingsList = useCallback(async () => {
    const gen = ++refreshGenRef.current;
    const snapshotAtStart = prevInitialHearingsRef.current;
    const startedAtSeq = mutationSeqRef.current;
    setIsRefreshing(true);
    try {
      const res = await fetch(
        `/api/scheduling/hearings?proceedingId=${encodeURIComponent(proceedingId)}`,
        {
          method: 'GET',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        }
      );
      if (!res.ok) {
        throw new Error('HEARINGS_REFRESH_FAILED');
      }
      const json = (await res.json()) as { success?: boolean; hearings?: HearingDTO[] };
      if (!json.success || !Array.isArray(json.hearings)) {
        throw new Error('HEARINGS_REFRESH_FAILED');
      }
      if (gen !== refreshGenRef.current) return;
      // Do not overwrite a newer same-proceeding render with an older GET.
      // A successful retry still clears its own error.
      if (snapshotAtStart === prevInitialHearingsRef.current) {
        setHearings(
          reconcileHearingsWithMutations(
            json.hearings,
            localMutationsRef.current,
            sortHearingsForProceeding,
            startedAtSeq
          )
        );
      }
      setRefreshError(null);
      router.refresh();
    } catch {
      if (gen !== refreshGenRef.current) return;
      setRefreshError(
        'تم حفظ التغيير ولكن تعذر تحديث قائمة الجلسات. اضغط على «تحديث القائمة» دون إعادة الإرسال.'
      );
    } finally {
      if (gen === refreshGenRef.current) {
        setIsRefreshing(false);
      }
    }
  }, [proceedingId, router]);

  const recordLocalHearingMutation = useCallback((row: HearingDTO) => {
    const seq = ++mutationSeqRef.current;
    localMutationsRef.current.set(row.id, { row, seq });
    return seq;
  }, []);

  const handleScheduleSuccess = useCallback(
    (created: HearingDTO) => {
      recordLocalHearingMutation(created);
      setHearings((prev) => mergeHearingIntoList(prev, created));
      if (created.duplicateDateWarning) {
        const message = formatDuplicateDateSavedWarning(created.hearingDate, 'schedule');
        setDuplicateDateBanner({ message });
        requestAnimationFrame(() => {
          showToast(message);
          requestAnimationFrame(() => {
            duplicateBannerRef.current?.focus();
          });
        });
      } else {
        requestAnimationFrame(() => {
          showToast('تمت جدولة الجلسة بنجاح');
        });
      }
      void refreshHearingsList();
    },
    [recordLocalHearingMutation, refreshHearingsList, showToast]
  );

  const handleRescheduleSuccess = useCallback(
    (replacement: HearingDTO) => {
      const superseded = replacement.supersedesHearingId
        ? hearingsRef.current.find((h) => h.id === replacement.supersedesHearingId)
        : undefined;
      const supersededRow = superseded
        ? ({ ...superseded, status: 'RESCHEDULED' } as HearingDTO)
        : undefined;
      if (supersededRow) {
        recordLocalHearingMutation(supersededRow);
      }
      recordLocalHearingMutation(replacement);
      setHearings((prev) => {
        const next = supersededRow ? mergeHearingIntoList(prev, supersededRow) : prev;
        return mergeHearingIntoList(next, replacement);
      });
      if (replacement.duplicateDateWarning) {
        const message = formatDuplicateDateSavedWarning(replacement.hearingDate, 'reschedule');
        setDuplicateDateBanner({ message });
        requestAnimationFrame(() => {
          showToast(message);
          requestAnimationFrame(() => {
            duplicateBannerRef.current?.focus();
          });
        });
      } else {
        requestAnimationFrame(() => {
          showToast('تم تعديل موعد الجلسة بنجاح');
        });
      }
      void refreshHearingsList();
    },
    [recordLocalHearingMutation, refreshHearingsList, showToast]
  );

  const handleCancelSuccess = useCallback(
    (cancelled: HearingDTO) => {
      recordLocalHearingMutation(cancelled);
      setHearings((prev) => mergeHearingIntoList(prev, cancelled));
      requestAnimationFrame(() => {
        showToast('تم إلغاء الجلسة بنجاح');
      });
      void refreshHearingsList();
    },
    [recordLocalHearingMutation, refreshHearingsList, showToast]
  );

  return (
    <div className="space-y-4" data-testid="hearings-list-section">
      {/* Section Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E8F2ED]">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-[#182E2A]" data-testid="hearings-section-heading">
              رول وجدول الجلسات القضائية
            </h2>
            <span
              data-testid="hearings-count-badge"
              className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-[#15594B]"
            >
              {hearings.length}
            </span>
          </div>
          <p className="text-xs text-[#586B65]">
            سجل مواعيد الجلسات، القرارات والنتائج المسجلة، والتأجيلات الإجرائية
          </p>
        </div>

        {!isReadOnly && (
          <button
            ref={scheduleButtonRef}
            type="button"
            onClick={(e) => {
              openWithFocus(e.currentTarget);
              setScheduleDialogEpoch((epoch) => epoch + 1);
              setShowScheduleModal(true);
            }}
            data-testid="schedule-hearing-button"
            className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] transition-colors shadow-xs min-h-[44px] flex items-center justify-center gap-1.5 shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
          >
            <span>{pendingSchedule ? 'إعادة محاولة جدولة الجلسة' : 'إضافة وتحديد موعد جلسة'}</span>
          </button>
        )}
      </div>

      {duplicateDateBanner && (
        <div
          ref={duplicateBannerRef}
          tabIndex={-1}
          role="alert"
          data-testid="hearing-duplicate-date-warning-banner"
          className="flex flex-wrap items-start justify-between gap-2 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] p-3 text-xs text-[var(--diwan-pending)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-pending)]"
        >
          <p className="font-semibold leading-relaxed [overflow-wrap:anywhere] min-w-0 flex-1">
            {duplicateDateBanner.message}
          </p>
          <button
            type="button"
            onClick={dismissDuplicateDateBanner}
            aria-label="إغلاق التنبيه"
            className="min-h-[44px] min-w-[44px] shrink-0 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-paper)] text-[var(--diwan-pending)] font-bold hover:opacity-90 flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-pending)]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {refreshError && (
        <div
          role="alert"
          data-testid="hearings-refresh-error"
          className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2"
        >
          <span className="font-semibold [overflow-wrap:anywhere]">{refreshError}</span>
          <button
            type="button"
            data-testid="retry-refresh-hearings-button"
            disabled={isRefreshing}
            onClick={() => void refreshHearingsList()}
            className="px-3 py-1.5 bg-white hover:bg-amber-100 border border-amber-400 text-amber-950 font-bold rounded-[9px] min-h-[44px] shrink-0 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            {isRefreshing ? 'جارٍ التحديث...' : 'تحديث القائمة'}
          </button>
        </div>
      )}

      {/* Empty State */}
      {hearings.length === 0 ? (
        <div
          data-testid="empty-hearings-container"
          className="bg-white rounded-[9px] border border-dashed border-[#E1E5DF] p-8 text-center space-y-3"
        >
          <div className="space-y-1">
            <p className="font-bold text-sm text-[#182E2A]">
              لا توجد جلسات مسجلة لهذا القيد القضائي بعد
            </p>
            <p className="text-xs text-[#586B65] max-w-md mx-auto">
              يمكنك تحديد موعد الجلسة الأولى لمتابعة رول المرافعة والقرارات القضائية المرتبطة بهذا القيد.
            </p>
          </div>
          {!isReadOnly && (
            <button
              type="button"
              onClick={(e) => {
                openWithFocus(e.currentTarget);
                setScheduleDialogEpoch((epoch) => epoch + 1);
                setShowScheduleModal(true);
              }}
              data-testid="empty-schedule-hearing-button"
              className="inline-flex items-center gap-2 px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
            >
              <span>تحديد موعد الجلسة الأولى</span>
            </button>
          )}
        </div>
      ) : (
        /* Hearings List */
        <div className="space-y-3" data-testid="hearings-items-container">
          {hearings.map((hearing) => {
            const isScheduled = hearing.status === 'SCHEDULED';
            const isCompleted = hearing.status === 'COMPLETED';
            const isCancelled = hearing.status === 'CANCELLED';
            const isRescheduled = hearing.status === 'RESCHEDULED';
            const isFutureScheduled =
              isScheduled && isHearingDateInFutureCairo(hearing.hearingDate, effectiveCairoToday);
            const pendingReschedule = hasDraft(
              actorId,
              hearingActionDraftScope('reschedule', matterId, proceedingId, hearing.id, 'proceeding')
            );
            const pendingCancel = hasDraft(
              actorId,
              hearingActionDraftScope('cancel', matterId, proceedingId, hearing.id, 'proceeding')
            );

            const latestResult = hearing.latestResult;
            const timeDisplay = formatHearingTimeDisplay(hearing.hearingTime);
            const isUnknownTime = !hearing.hearingTime || !hearing.hearingTime.trim();

            return (
              <div
                key={hearing.id}
                data-testid={`hearing-card-${hearing.id}`}
                className={`bg-white rounded-[9px] border p-4 sm:p-5 shadow-xs transition-shadow space-y-3 ${
                  isScheduled
                    ? 'border-[#15594B]/30 hover:border-[#15594B]'
                    : isCompleted
                    ? 'border-emerald-200'
                    : 'border-[#E1E5DF] bg-[#FAFBFB]'
                }`}
              >
                {/* Header row: Date, Time, Status badge */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-[#E8F2ED]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-[#182E2A]" data-testid={`hearing-date-${hearing.id}`}>
                      {formatHearingDateDisplay(hearing.hearingDate)}
                    </span>
                    <span aria-hidden="true" className="text-[#E1E5DF]">|</span>
                    <span
                      data-testid={`hearing-time-${hearing.id}`}
                      className={`text-xs px-2 py-0.5 rounded font-medium ${
                        isUnknownTime
                          ? 'bg-stone-100 text-[#586B65] italic'
                          : 'bg-blue-50 text-blue-900 font-mono'
                      }`}
                    >
                      {isUnknownTime ? timeDisplay : renderArabicTimeLabel(timeDisplay)}
                    </span>
                    {hearing.rollNumber && (
                      <span className="text-xs bg-slate-100 text-[#182E2A] px-2 py-0.5 rounded border border-slate-200 font-semibold">
                        رول <bdi dir="ltr" className="font-mono">{hearing.rollNumber}</bdi>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid={`hearing-status-badge-${hearing.id}`}
                      className={`text-xs font-bold px-2.5 py-0.5 rounded border ${
                        HEARING_STATUS_CLASSES[hearing.status]
                      }`}
                    >
                      {HEARING_STATUS_LABELS[hearing.status]}
                    </span>
                    {isScheduled && hearing.duplicateDateWarning && (
                      <span
                        data-testid={`hearing-duplicate-date-badge-${hearing.id}`}
                        className="text-xs font-bold px-2.5 py-0.5 rounded border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] text-[var(--diwan-pending)] [overflow-wrap:anywhere]"
                      >
                        توجد جلسة أخرى في نفس اليوم
                      </span>
                    )}
                  </div>
                </div>

                {/* Hearing Purpose and Court Location */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  {hearing.purpose && (
                    <div className="text-[#182E2A] [overflow-wrap:anywhere]">
                      <span className="font-semibold text-[#586B65]">الغرض / المطلوب: </span>
                      <span>{hearing.purpose}</span>
                    </div>
                  )}
                  {hearing.locationRoom && (
                    <div className="text-[#182E2A] [overflow-wrap:anywhere]">
                      <span className="font-semibold text-[#586B65]">القاعة / الدور: </span>
                      <span>{hearing.locationRoom}</span>
                    </div>
                  )}
                </div>

                {/* Result Section (for completed hearings) */}
                {isCompleted && latestResult && (
                  <div
                    data-testid={`hearing-result-section-${hearing.id}`}
                    className="p-3.5 bg-emerald-50/60 border border-emerald-200 rounded-[9px] text-xs space-y-2 text-emerald-950"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-emerald-900 flex items-center gap-1">
                        <span>
                          {latestResult.revision > 1
                            ? `قرار المحكمة (مصحح — مراجعة ${latestResult.revision}):`
                            : 'قرار المحكمة:'}
                        </span>
                      </span>
                      {latestResult.correctionReason && (
                        <span className="text-[11px] bg-amber-100 text-amber-900 px-2 py-0.5 rounded border border-amber-300 font-semibold [overflow-wrap:anywhere]">
                          مصحح: {latestResult.correctionReason}
                        </span>
                      )}
                    </div>
                    <p className="font-bold text-[#182E2A] bg-white p-2.5 rounded border border-emerald-200 leading-relaxed [overflow-wrap:anywhere]">
                      {latestResult.courtDecision || latestResult.decisionText}
                    </p>
                    {latestResult.attendance && (
                      <div className="text-emerald-900 [overflow-wrap:anywhere]">
                        <span className="font-semibold">حضور الجلسة: </span>
                        <span>{latestResult.attendance}</span>
                      </div>
                    )}
                    {latestResult.summary && (
                      <div className="text-emerald-900 [overflow-wrap:anywhere]">
                        <span className="font-semibold">ملخص ما تم: </span>
                        <span>{latestResult.summary}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* Reschedule Reason */}
                {isRescheduled && hearing.rescheduleReason && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-[9px] text-xs text-amber-900 [overflow-wrap:anywhere]">
                    <span className="font-bold">سبب تعديل الموعد: </span>
                    <span>{hearing.rescheduleReason}</span>
                  </div>
                )}

                {/* Cancellation Reason */}
                {isCancelled && hearing.cancellationReason && (
                  <div className="p-3 bg-stone-100 border border-stone-300 rounded-[9px] text-xs text-stone-800 [overflow-wrap:anywhere]">
                    <span className="font-bold">سبب الإلغاء: </span>
                    <span>{hearing.cancellationReason}</span>
                  </div>
                )}

                {/* Action Buttons */}
                <div id={"hearing-actions-"+hearing.id} tabIndex={-1} className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#E8F2ED]">
                  <Link
                    href={`/hearings/${hearing.id}`}
                    data-testid={`view-hearing-detail-${hearing.id}`}
                    className="px-3.5 py-1.5 bg-white hover:bg-[#F7F8F5] text-[#15594B] text-xs font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors diwan-pressable min-h-[44px] flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    <span>عرض التفاصيل</span>
                  </Link>
                  {!isReadOnly && (
                    <>
                      {isScheduled && <RecoveryControl kind="Hearing" title={hearing.hearingDate} id={hearing.id} version={hearing.version}/>}
                      {isScheduled && (
                        isFutureScheduled ? (
                          <span
                            data-testid={`future-hearing-result-hint-${hearing.id}`}
                            className="px-3 py-1.5 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] text-[var(--diwan-pending)] text-xs font-semibold min-h-[44px] inline-flex items-center [overflow-wrap:anywhere]"
                          >
                            النتيجة تُسجَّل يوم الجلسة
                          </span>
                        ) : (
                          <Link
                            href={`/hearings/${hearing.id}/result`}
                            data-testid={`record-result-button-${hearing.id}`}
                            className="px-3.5 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] transition-colors diwan-pressable min-h-[44px] flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                          >
                            <span>تسجيل النتيجة</span>
                          </Link>
                        )
                      )}
                      {(isScheduled || pendingReschedule) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            openWithFocus(e.currentTarget);
                            setRescheduleDialogEpoch((epoch) => epoch + 1);
                            setSelectedHearingForReschedule(hearing);
                          }}
                          data-testid={`reschedule-hearing-button-${hearing.id}`}
                          className="px-3 py-1.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#15594B] text-xs font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          <span>{pendingReschedule ? 'إعادة محاولة تعديل الموعد' : 'تعديل الموعد'}</span>
                        </button>
                      )}
                      {(isScheduled || pendingCancel) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            openWithFocus(e.currentTarget);
                            setCancelDialogEpoch((epoch) => epoch + 1);
                            setSelectedHearingForCancel(hearing);
                          }}
                          data-testid={`cancel-hearing-button-${hearing.id}`}
                          className="px-3 py-1.5 bg-white hover:bg-red-50 text-red-700 text-xs font-semibold rounded-[9px] border border-red-200 transition-colors min-h-[44px] flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
                        >
                          <span>{pendingCancel ? 'إعادة محاولة إلغاء الجلسة' : 'إلغاء'}</span>
                        </button>
                      )}

                      {isCompleted && (
                        <Link
                          href={`/hearings/${hearing.id}/result`}
                          data-testid={`correct-result-button-${hearing.id}`}
                          className="px-3 py-1.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#15594B] text-xs font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          <span>تصحيح منطوق القرار</span>
                        </Link>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modals */}
      {showScheduleModal && (
        <ScheduleHearingModal
          key={`${actorId}:${matterId}:${proceedingId}:schedule:${scheduleDialogEpoch}`}
          actorId={actorId}
          matterId={matterId}
          proceedingId={proceedingId}
          formContext="proceeding"
          instanceToken={scheduleDialogEpoch}
          isOpen={showScheduleModal}
          onClose={() => closeAndRestoreFocus(() => setShowScheduleModal(false))}
          defaultCourtName={courtName}
          defaultCircuit={circuit}
          existingHearings={hearings}
          handlesDuplicateWarning
          onSuccess={handleScheduleSuccess}
        />
      )}

      {selectedHearingForReschedule && (
        <RescheduleHearingModal
          key={`${actorId}:${matterId}:${proceedingId}:reschedule:${selectedHearingForReschedule.id}:${rescheduleDialogEpoch}`}
          actorId={actorId}
          proceedingId={proceedingId}
          formContext="proceeding"
          instanceToken={rescheduleDialogEpoch}
          isOpen={Boolean(selectedHearingForReschedule)}
          onClose={() => closeAndRestoreFocus(() => setSelectedHearingForReschedule(null))}
          hearing={selectedHearingForReschedule}
          existingHearings={hearings}
          handlesDuplicateWarning
          onSuccess={handleRescheduleSuccess}
        />
      )}

      {selectedHearingForCancel && (
        <CancelHearingModal
          key={`${actorId}:${matterId}:${proceedingId}:cancel:${selectedHearingForCancel.id}:${cancelDialogEpoch}`}
          actorId={actorId}
          proceedingId={proceedingId}
          formContext="proceeding"
          instanceToken={cancelDialogEpoch}
          isOpen={Boolean(selectedHearingForCancel)}
          onClose={() => closeAndRestoreFocus(() => setSelectedHearingForCancel(null))}
          hearing={selectedHearingForCancel}
          onSuccess={handleCancelSuccess}
        />
      )}
    </div>
  );
}
