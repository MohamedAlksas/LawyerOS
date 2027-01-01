'use client';

import React, { useEffect, useState, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { rescheduleHearingAction } from '@/modules/scheduling/hearing-actions';
import type { RescheduleHearingInput } from '@/modules/scheduling/hearing-types';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import {
  hearingActionDraftScope,
  isUncertainHearingOutcome,
  type HearingFormContext,
} from './hearing-recovery';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import {
  HearingDTO,
  type DuplicateHearingCandidate,
  findSameDayScheduledDuplicates,
  formatDuplicateDatePreWarning,
  formatDuplicateDateSavedWarning,
  formatHearingDateDisplay,
} from './hearing-ui-types';
import { generateClientRequestId, getCairoTodayDate, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';

interface RescheduleHearingModalProps {
  actorId: string;
  proceedingId: string;
  isOpen: boolean;
  onClose: () => void;
  hearing: HearingDTO;
  formContext?: HearingFormContext;
  instanceToken?: string | number;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  shouldRestoreFocusRef?: React.RefObject<boolean>;
  existingHearings?: ReadonlyArray<DuplicateHearingCandidate>;
  handlesDuplicateWarning?: boolean;
  onSuccess: (newHearing: HearingDTO) => void;
}

export function RescheduleHearingModal({
  actorId,
  proceedingId,
  isOpen,
  onClose,
  hearing,
  formContext = 'proceeding',
  instanceToken,
  returnFocusRef,
  shouldRestoreFocusRef,
  existingHearings,
  handlesDuplicateWarning = false,
  onSuccess,
}: RescheduleHearingModalProps) {
  const pathname = usePathname();
  const { showToast } = useDiwanPreferences();
  const firstInputRef = useRef<HTMLInputElement>(null);
  const errorSummaryRef = useRef<HTMLDivElement>(null);
  const closedOnceRef = useRef(false);

  const draftScope = hearingActionDraftScope('reschedule', hearing.matterId, proceedingId, hearing.id, formContext);
  const activePathname = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : draftScope);
  const draft = useFormDraft<RescheduleHearingInput>(actorId, draftScope, {
    activePathname,
    instanceToken,
  });
  const pending = useRef(draft.restored);
  const submittingRef = useRef(false);
  const restored = draft.restored;
  const [initialDate] = useState(() => getCairoTodayDate());
  const [newHearingDate, setNewHearingDate] = useState(() => restored?.newHearingDate ?? initialDate);
  const [hasSpecificTime, setHasSpecificTime] = useState(() =>
    restored ? Boolean(restored.newHearingTime) : Boolean(hearing.hearingTime)
  );
  const [newHearingTime, setNewHearingTime] = useState(
    () => (restored ? (restored.newHearingTime ?? '') : (hearing.hearingTime ?? ''))
  );
  const [reason, setReason] = useState(() => restored?.reason ?? '');
  const [locationRoom, setLocationRoom] = useState(() =>
    restored ? (restored.locationRoom ?? '') : (hearing.locationRoom ?? '')
  );

  const [taskChanges, setTaskChanges] = useState(() => draft.restored?.taskChanges ?? []);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [isFrozenRetry, setIsFrozenRetry] = useState(Boolean(draft.restored));
  const [sessionExpired, setSessionExpired] = useState(false);
  const [fetchedState, setFetchedState] = useState<{
    proceedingId: string;
    hearings: DuplicateHearingCandidate[];
  }>({ proceedingId: '', hearings: [] });
  const dirty = isOpen && Boolean(
    hasSpecificTime !== Boolean(hearing.hearingTime) ||
    newHearingTime !== (hearing.hearingTime ?? '') ||
    reason.trim() ||
    locationRoom !== (hearing.locationRoom ?? '') ||
    taskChanges.length > 0 ||
    newHearingDate !== initialDate
  );
  useLeaveGuard(dirty || isFrozenRetry, isSubmitting);

  useEffect(() => {
    if (!isOpen || existingHearings !== undefined) {
      return;
    }
    const controller = new AbortController();
    fetch(`/api/scheduling/hearings?proceedingId=${encodeURIComponent(proceedingId)}`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { success?: boolean; hearings?: DuplicateHearingCandidate[] } | null) => {
        if (!controller.signal.aborted && json?.success && Array.isArray(json.hearings)) {
          setFetchedState({ proceedingId, hearings: json.hearings });
        }
      })
      .catch(() => {
        // Silent fallback: duplicate pre-warning must never block rescheduling.
      });
    return () => {
      controller.abort();
    };
  }, [isOpen, existingHearings, proceedingId]);

  const effectiveHearings =
    existingHearings ??
    (isOpen && fetchedState.proceedingId === proceedingId ? fetchedState.hearings : []);
  const duplicateMatches = findSameDayScheduledDuplicates(effectiveHearings, {
    proceedingId,
    targetDate: newHearingDate,
    excludeHearingId: hearing.id,
  });

  const closeOnce = () => {
    if (closedOnceRef.current) return;
    closedOnceRef.current = true;
    onClose();
  };

  if (!isOpen) return null;

  const focusFieldOrSummary = (errors?: Record<string, string>) => {
    const fieldIdMap: Record<string, string> = {
      newHearingDate: 'reschedule-new-date',
      newHearingTime: 'reschedule-new-time',
      reason: 'reschedule-reason',
      locationRoom: 'reschedule-location-room',
    };
    requestAnimationFrame(() => {
      const firstKey = errors ? Object.keys(errors)[0] : undefined;
      const targetId = firstKey ? fieldIdMap[firstKey] : undefined;
      const target = (targetId ? document.getElementById(targetId) : null) ?? errorSummaryRef.current;
      target?.focus();
    });
  };

  const handleStartNewRequest = () => {
    if (isSubmitting) return;
    const previousKey = pending.current?.idempotencyKey;
    pending.current = undefined;
    if (previousKey) {
      draft.clearIfMatch((saved) => saved?.idempotencyKey === previousKey, draft.key);
    }
    setTaskChanges([]);
    setIsFrozenRetry(false);
    setSessionExpired(false);
    setError(null);
    setFieldErrors({});
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;

    if (!pending.current && !reason.trim()) {
      const nextErrors = { reason: 'سبب تعديل الموعد مطلوب لتسجيل سجل التغيير' };
      setFieldErrors(nextErrors);
      setError('يرجى إدخال سبب تعديل الموعد قبل التأكيد.');
      focusFieldOrSummary(nextErrors);
      return;
    }

    setError(null);
    setSessionExpired(false);
    setFieldErrors({});
    submittingRef.current = true;
    setIsSubmitting(true);

    const guard = draft.captureGuard();
    try {
      const input = pending.current ?? {
        hearingId: hearing.id,
        expectedVersion: hearing.version,
        newHearingDate,
        newHearingTime: hasSpecificTime && newHearingTime.trim() ? newHearingTime.trim() : null,
        reason: reason.trim(),
        taskChanges,
        locationRoom: locationRoom.trim() || null,
        idempotencyKey: generateClientRequestId('reschedule'),
      };
      pending.current = input;
      draft.keep(input);
      const res = await rescheduleHearingAction(input);
      if (res.success || (!isAuthRecoveryCode(res.code) && !isUncertainHearingOutcome(res.code))) {
        draft.clearIfMatch((saved) => saved?.idempotencyKey === input.idempotencyKey, guard.key);
      }
      if (!draft.isGuardCurrent(guard)) return;

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setSessionExpired(true);
          setIsFrozenRetry(true);
          setError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
          return;
        }
        const uncertain = isUncertainHearingOutcome(res.code);
        setIsFrozenRetry(uncertain);
        if (!uncertain) {
          pending.current = undefined;
        }
        setError(res.error || 'تعذر تعديل موعد الجلسة.');
        if (res.fieldErrors) {
          setFieldErrors(res.fieldErrors);
          focusFieldOrSummary(res.fieldErrors);
        } else if (!uncertain) {
          focusFieldOrSummary();
        }
        return;
      }

      const replacement = res.data.newHearing || res.data.replacementHearing;
      pending.current = undefined;
      onSuccess(replacement);
      closeOnce();
      if (replacement.duplicateDateWarning && !handlesDuplicateWarning) {
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            showToast(formatDuplicateDateSavedWarning(replacement.hearingDate, 'reschedule'))
          )
        );
      }
    } catch {
      if (!draft.isGuardCurrent(guard)) return;
      setIsFrozenRetry(true);
      setError('تعذر تأكيد الحفظ. يمكنك إعادة محاولة نفس الطلب.');
    } finally {
      if (draft.isGuardCurrent(guard)) {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    }
  };

  return (
    <AccessibleDialog
      isOpen={isOpen}
      onClose={closeOnce}
      isSubmitting={isSubmitting}
      hasPending={isFrozenRetry}
      allowBackdropDismiss={false}
      returnFocusRef={returnFocusRef}
      shouldRestoreFocusRef={shouldRestoreFocusRef}
      ariaLabelledBy="reschedule-modal-title"
      initialFocusRef={firstInputRef}
      contentClassName="bg-white rounded-[8px] border border-[#E1E5DF] shadow-lg max-w-lg p-4 sm:p-6 space-y-5 text-right"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-[#E8F2ED]">
        <div className="space-y-0.5 min-w-0 flex-1">
          <AccessibleDialogTitle id="reschedule-modal-title" className="text-base sm:text-lg font-bold text-[#182E2A] [overflow-wrap:anywhere]">
            تعديل موعد جلسة لم تنعقد
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-xs text-[#586B65] [overflow-wrap:anywhere]">
            تعديل الموعد المحدد مع الاحتفاظ بسجل الجلسة السابقة كـ &laquo;تم تعديل الموعد&raquo;
          </AccessibleDialogDescription>
        </div>
          <button
            type="button"
            onClick={closeOnce}
            disabled={isSubmitting}
            aria-label="إغلاق النافذة"
            className="p-1.5 text-[#586B65] hover:text-[#182E2A] hover:bg-gray-100 rounded-[9px] transition-colors min-h-[44px] min-w-[44px] shrink-0 flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        {/* Current Hearing Context */}
        <div className="p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF] text-xs space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[#586B65]">الموعد الحالي المسجل:</span>
            <span className="font-bold text-[#182E2A] [overflow-wrap:anywhere]">{formatHearingDateDisplay(hearing.hearingDate)}</span>
          </div>
          {hearing.purpose && (
            <div className="text-[11px] text-[#586B65] [overflow-wrap:anywhere]">
              <span>الغرض: </span>
              <span>{hearing.purpose}</span>
            </div>
          )}
        </div>

        {sessionExpired && (
          <div
            role="alert"
            data-testid="hearing-modal-session-recovery-alert"
            className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 space-y-2"
          >
            <p className="font-bold">انتهت صلاحية الجلسة أو يلزم استكمال التحقق</p>
            <p>أُبقيت البيانات في هذه الصفحة فقط ولم يتأكد حفظها بعد — لا تغلق الصفحة. سجّل الدخول ثم أعد المحاولة بنفس الطلب.</p>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="/login"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center px-3 py-1.5 bg-[#15594B] text-white font-semibold rounded-[9px] hover:bg-[#114252] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
              </a>
              <button
                type="button"
                onClick={handleStartNewRequest}
                disabled={isSubmitting}
                data-testid="reschedule-hearing-start-new-button"
                className="px-3 py-1.5 bg-white border border-[#E1E5DF] text-[#182E2A] font-semibold rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                بدء طلب جديد
              </button>
            </div>
          </div>
        )}

        {/* Frozen Retry Banner */}
        {isFrozenRetry && !sessionExpired && (
          <div
            role="alert"
            data-testid="reschedule-hearing-retry-banner"
            className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 space-y-2"
          >
            <div className="flex items-center gap-1.5 font-bold">
              <span>تعذّر تأكيد الحفظ</span>
            </div>
            <p>
              البيانات ما زالت في هذه الصفحة فقط ولم يتأكد حفظها بعد — لا تغلق الصفحة. أعد المحاولة بنفس الطلب، وتحقق من جدول الجلسات قبل بدء طلب جديد.
            </p>
            <div>
              <button
                type="button"
                onClick={handleStartNewRequest}
                disabled={isSubmitting}
                data-testid="reschedule-hearing-start-new-button"
                className="px-3 py-1.5 bg-white border border-[#E1E5DF] text-[#182E2A] font-semibold rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                بدء طلب جديد
              </button>
            </div>
          </div>
        )}

        {/* Error Banner */}
        {error && !isFrozenRetry && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            data-testid="reschedule-hearing-error-banner"
            className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-xs text-red-900 space-y-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            <p className="font-bold [overflow-wrap:anywhere]">{error}</p>
            {Object.keys(fieldErrors).length > 1 && (
              <ul className="list-disc list-inside space-y-0.5">
                {Object.entries(fieldErrors).map(([k, msg]) => (
                  <li key={k}>{msg}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} noValidate className="space-y-4 text-xs">
          {/* New Hearing Date */}
          <div className="space-y-1">
            <label htmlFor="reschedule-new-date" className="block font-bold text-[#182E2A]">
              الموعد الجديد للجلسة <span className="text-red-600">*</span>
            </label>
            <ArabicDateField
              ref={firstInputRef}
              id="reschedule-new-date"
              name="newHearingDate"
              required
              value={newHearingDate}
              onChange={setNewHearingDate}
              disabled={isSubmitting || isFrozenRetry}
              ariaInvalid={Boolean(fieldErrors.newHearingDate)}
              ariaDescribedBy={fieldErrors.newHearingDate ? 'reschedule-new-date-error' : undefined}
              dataTestId="reschedule-new-date-input"
              inputClassName={`p-2.5 text-base sm:text-sm text-[#182E2A] ${
                fieldErrors.newHearingDate ? 'border-red-500' : 'border-[#74877E]'
              }`}
            />
            {fieldErrors.newHearingDate && (
              <p id="reschedule-new-date-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                {fieldErrors.newHearingDate}
              </p>
            )}
            {duplicateMatches.length > 0 && (
              <div
                role="status"
                aria-live="polite"
                data-testid="reschedule-duplicate-date-warning"
                className="mt-1.5 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] p-2.5 text-xs font-medium text-[var(--diwan-pending)] leading-relaxed [overflow-wrap:anywhere]"
              >
                {formatDuplicateDatePreWarning(newHearingDate, duplicateMatches)}
              </div>
            )}
          </div>

          {/* Time (Optional with Unknown Time indication) */}
          <div className="space-y-2 p-3 bg-slate-50 border border-slate-200 rounded-[9px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {hasSpecificTime ? (
                <label htmlFor="reschedule-new-time" className="font-bold text-[#182E2A] min-w-0">
                  تحديد وقت الجلسة الجديدة (اختياري)
                </label>
              ) : (
                <span className="font-bold text-[#182E2A] min-w-0">
                  تحديد وقت الجلسة الجديدة (اختياري)
                </span>
              )}
              <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-[#15594B] font-semibold min-h-[44px]">
                <input
                  type="checkbox"
                  checked={hasSpecificTime}
                  onChange={(e) => {
                    setHasSpecificTime(e.target.checked);
                    if (!e.target.checked) setNewHearingTime('');
                  }}
                  disabled={isSubmitting || isFrozenRetry}
                  data-testid="reschedule-time-toggle"
                  className="w-4 h-4 shrink-0 rounded text-[#15594B] focus:ring-[#15594B]"
                />
                <span>تحديد ساعة</span>
              </label>
            </div>
            {hasSpecificTime ? (
              <div className="space-y-1">
                <input
                  id="reschedule-new-time"
                  name="newHearingTime"
                  type="time"
                  dir="ltr"
                  value={newHearingTime}
                  onChange={(e) => setNewHearingTime(e.target.value)}
                  disabled={isSubmitting || isFrozenRetry}
                  aria-invalid={Boolean(fieldErrors.newHearingTime)}
                  aria-describedby={fieldErrors.newHearingTime ? 'reschedule-new-time-error' : undefined}
                  data-testid="reschedule-new-time-input"
                  className="w-full p-2 bg-white border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                />
                {fieldErrors.newHearingTime && (
                  <p id="reschedule-new-time-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                    {fieldErrors.newHearingTime}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs text-[#586B65] italic [overflow-wrap:anywhere]">
                الساعة غير محددة (سيتم عرضها &laquo;الساعة غير محددة&raquo; دون افتراض وقت عشوائي).
              </p>
            )}
          </div>

          {/* Location / Court Hall */}
          <div className="space-y-1">
            <label htmlFor="reschedule-location-room" className="block font-semibold text-[#182E2A]">
              القاعة / الدور (اختياري)
            </label>
            <input
              id="reschedule-location-room"
              name="locationRoom"
              type="text"
              placeholder="مثال: قاعة 4"
              value={locationRoom}
              onChange={(e) => setLocationRoom(e.target.value)}
              disabled={isSubmitting || isFrozenRetry}
              aria-invalid={Boolean(fieldErrors.locationRoom)}
              aria-describedby={fieldErrors.locationRoom ? 'reschedule-location-room-error' : undefined}
              data-testid="reschedule-location-room-input"
              className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
            />
            {fieldErrors.locationRoom && (
              <p id="reschedule-location-room-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                {fieldErrors.locationRoom}
              </p>
            )}
          </div>

          {/* Reason (Required for Audit Trail) */}
          <div className="space-y-1">
            <label htmlFor="reschedule-reason" className="block font-bold text-[#182E2A]">
              سبب تعديل الموعد <span className="text-red-600">*</span>
            </label>
            <textarea
              id="reschedule-reason"
              name="reason"
              rows={2}
              required
              placeholder="مثال: عطلة رسمية طارئة، أو تقديم موعد نظر الدعوى بقرار من رئيس المحكمة"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={isSubmitting || isFrozenRetry}
              aria-invalid={Boolean(fieldErrors.reason)}
              aria-describedby={fieldErrors.reason ? 'reschedule-reason-error' : undefined}
              data-testid="reschedule-reason-input"
              className={`w-full p-2.5 bg-white border rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                fieldErrors.reason ? 'border-red-500' : 'border-[#E1E5DF]'
              }`}
            />
            {fieldErrors.reason && (
              <p id="reschedule-reason-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                {fieldErrors.reason}
              </p>
            )}
          </div>

          {/* Actions */}
          {Boolean(hearing.followUpTasks?.length) && (
            <fieldset disabled={isSubmitting || isFrozenRetry} className="space-y-2 rounded border p-2 text-sm min-w-0">
              <legend>مهام الجلسة المرتبطة</legend>
              {hearing.followUpTasks?.map((task) => {
                const selected = taskChanges.find(({ taskId }) => taskId === task.id);
                return (
                  <div key={task.id} className="min-w-0">
                    <label className="flex items-start gap-2 min-h-[44px] cursor-pointer py-1 [overflow-wrap:anywhere]">
                      <input type="checkbox" className="w-4 h-4 shrink-0 mt-1 rounded text-[#15594B] focus:ring-[#15594B]" checked={Boolean(selected)} onChange={(event) => {
                        setTaskChanges(event.target.checked
                          ? [...taskChanges, { taskId: task.id, expectedVersion: task.version, dueDate: newHearingDate || null }]
                          : taskChanges.filter(({ taskId }) => taskId !== task.id));
                      }} />
                      <span className="min-w-0">نقل {task.title} (الموعد الحالي: {task.dueDate ? formatHearingDateDisplay(task.dueDate) : 'غير محدد'})</span>
                    </label>
                    {selected && (
                      <ArabicDateField
                        ariaLabel={`الموعد الجديد لمهمة ${task.title}`}
                        value={selected.dueDate ?? ''}
                        onChange={(nextIso) => {
                          setTaskChanges(taskChanges.map((change) => change.taskId === task.id
                            ? { ...change, dueDate: nextIso || null } : change));
                        }}
                        className="mt-1.5"
                        inputClassName="p-2 border-[#74877E] text-base sm:text-sm text-[#182E2A]"
                      />
                    )}
                  </div>
                );
              })}
            </fieldset>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-4 border-t border-[#E8F2ED]">
            <button
              type="button"
              onClick={closeOnce}
              disabled={isSubmitting}
              data-testid="reschedule-cancel-button"
              className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              data-testid="reschedule-submit-button"
              className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:bg-gray-400 text-white font-bold rounded-[9px] transition-colors shadow-xs min-h-[44px] flex items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
            >
              {isSubmitting ? (
                <>
                  <span>جارٍ الحفظ...</span>
                </>
              ) : isFrozenRetry ? (
                <>
                  <span>إعادة المحاولة بنفس الطلب</span>
                </>
              ) : (
                <>
                  <span>تأكيد تعديل الموعد</span>
                </>
              )}
            </button>
          </div>
        </form>
    </AccessibleDialog>
  );
}
