'use client';

import React, { useEffect, useState, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { scheduleHearingAction } from '@/modules/scheduling/hearing-actions';
import type { ScheduleHearingInput } from '@/modules/scheduling/hearing-types';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import {
  hearingScheduleDraftScope,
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
} from './hearing-ui-types';
import { generateClientRequestId, getCairoTodayDate, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';

interface ScheduleHearingModalProps {
  actorId: string;
  isOpen: boolean;
  onClose: () => void;
  proceedingId: string;
  matterId: string;
  formContext?: HearingFormContext;
  instanceToken?: string | number;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  shouldRestoreFocusRef?: React.RefObject<boolean>;
  defaultCourtName?: string | null;
  defaultCircuit?: string | null;
  existingHearings?: ReadonlyArray<DuplicateHearingCandidate>;
  handlesDuplicateWarning?: boolean;
  onSuccess: (hearing: HearingDTO) => void;
}

export function ScheduleHearingModal({
  actorId,
  isOpen,
  onClose,
  proceedingId,
  matterId,
  formContext = 'proceeding',
  instanceToken,
  returnFocusRef,
  shouldRestoreFocusRef,
  defaultCourtName,
  defaultCircuit,
  existingHearings,
  handlesDuplicateWarning = false,
  onSuccess,
}: ScheduleHearingModalProps) {
  const pathname = usePathname();
  const { showToast } = useDiwanPreferences();
  const formRef = useRef<HTMLFormElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const errorSummaryRef = useRef<HTMLDivElement>(null);
  const closedOnceRef = useRef(false);

  const draftScope = hearingScheduleDraftScope(matterId, proceedingId, formContext);
  const activePathname = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : draftScope);
  const draft = useFormDraft<ScheduleHearingInput>(actorId, draftScope, {
    activePathname,
    instanceToken,
  });
  const pending = useRef(draft.restored);
  const submittingRef = useRef(false);
  const [initialDate] = useState(() => getCairoTodayDate());
  const [hearingDate, setHearingDate] = useState(() => draft.restored?.hearingDate ?? initialDate);
  const [hasSpecificTime, setHasSpecificTime] = useState(() => Boolean(draft.restored?.hearingTime));
  const [hearingTime, setHearingTime] = useState(() => draft.restored?.hearingTime ?? '');
  const [locationRoom, setLocationRoom] = useState(() => draft.restored?.locationRoom ?? '');
  const [rollNumber, setRollNumber] = useState(() => draft.restored?.rollNumber ?? '');
  const [purpose, setPurpose] = useState(() => draft.restored?.purpose ?? '');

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
    hasSpecificTime || hearingTime || locationRoom || rollNumber || purpose || hearingDate !== initialDate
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
        // Silent fallback: duplicate pre-warning must never block scheduling.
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
    targetDate: hearingDate,
  });

  const closeOnce = () => {
    if (closedOnceRef.current) return;
    closedOnceRef.current = true;
    onClose();
  };

  if (!isOpen) return null;

  const handleStartNewRequest = () => {
    if (isSubmitting) return;
    const previousKey = pending.current?.idempotencyKey;
    pending.current = undefined;
    if (previousKey) {
      draft.clearIfMatch((saved) => saved?.idempotencyKey === previousKey, draft.key);
    }
    setIsFrozenRetry(false);
    setSessionExpired(false);
    setError(null);
    setFieldErrors({});
  };

  const focusFieldOrSummary = (errors?: Record<string, string>) => {
    const fieldIdMap: Record<string, string> = {
      hearingDate: 'schedule-hearing-date',
      hearingTime: 'schedule-hearing-time',
      locationRoom: 'schedule-hearing-room',
      rollNumber: 'schedule-hearing-roll',
      purpose: 'schedule-hearing-purpose',
    };
    requestAnimationFrame(() => {
      const firstKey = errors ? Object.keys(errors)[0] : undefined;
      const targetId = firstKey ? fieldIdMap[firstKey] : undefined;
      const target =
        (targetId ? document.getElementById(targetId) : null) ??
        (firstKey ? formRef.current?.querySelector<HTMLElement>(`[name="${CSS.escape(firstKey)}"]`) ?? null : null) ??
        errorSummaryRef.current;
      target?.focus();
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;

    if (!pending.current && !hearingDate.trim()) {
      const nextFieldErrors = { hearingDate: 'تاريخ الجلسة مطلوب.' };
      setFieldErrors(nextFieldErrors);
      setError('يرجى مراجعة الحقول الموضحة أدناه قبل حفظ موعد الجلسة.');
      focusFieldOrSummary(nextFieldErrors);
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
        proceedingId,
        hearingDate,
        hearingTime: hasSpecificTime && hearingTime.trim() ? hearingTime.trim() : null,
        locationRoom: locationRoom.trim() || null,
        rollNumber: rollNumber.trim() || null,
        purpose: purpose.trim() || null,
        idempotencyKey: generateClientRequestId('schedule'),
      };
      pending.current = input;
      draft.keep(input);
      const res = await scheduleHearingAction(input);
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
        setError(res.error || 'تعذر جدولة الجلسة.');
        if (res.fieldErrors) {
          setFieldErrors(res.fieldErrors);
          focusFieldOrSummary(res.fieldErrors);
        } else if (!uncertain) {
          focusFieldOrSummary();
        }
        return;
      }

      const created = res.data;
      pending.current = undefined;
      onSuccess(created);
      closeOnce();
      if (created.duplicateDateWarning && !handlesDuplicateWarning) {
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            showToast(formatDuplicateDateSavedWarning(created.hearingDate, 'schedule'))
          )
        );
      }
    } catch {
      if (!draft.isGuardCurrent(guard)) return;
      // Network timeout / unexpected crash: retain input in memory, keep key, enable frozen retry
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
      ariaLabelledBy="schedule-hearing-modal-title"
      initialFocusRef={firstInputRef}
      contentClassName="bg-white rounded-[8px] border border-[#E1E5DF] shadow-lg max-w-lg p-4 sm:p-6 space-y-5 text-right"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-[#E8F2ED]">
        <div className="space-y-0.5 min-w-0 flex-1">
          <AccessibleDialogTitle id="schedule-hearing-modal-title" className="text-base sm:text-lg font-bold text-[#182E2A] [overflow-wrap:anywhere]">
            إضافة وتحديد موعد جلسة جديدة
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-xs text-[#586B65] [overflow-wrap:anywhere]">
            تحديد موعد جلسة مرافعة أو إدارية في هذا القيد القضائي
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
                data-testid="schedule-hearing-start-new-button"
                className="px-3 py-1.5 bg-white border border-[#E1E5DF] text-[#182E2A] font-semibold rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                بدء طلب جديد
              </button>
            </div>
          </div>
        )}

        {/* Frozen Retry Banner on Network Failure */}
        {isFrozenRetry && !sessionExpired && (
          <div
            role="alert"
            data-testid="schedule-hearing-retry-banner"
            className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 space-y-2"
          >
            <div className="flex items-center gap-1.5 font-bold">
              <span>تعذّر تأكيد حفظ الجلسة</span>
            </div>
            <p>
              البيانات ما زالت في هذه الصفحة فقط ولم يتأكد حفظها بعد — لا تغلق الصفحة. أعد المحاولة بنفس الطلب، وتحقق من جدول الجلسات قبل بدء طلب جديد.
            </p>
            <div>
              <button
                type="button"
                onClick={handleStartNewRequest}
                disabled={isSubmitting}
                data-testid="schedule-hearing-start-new-button"
                className="px-3 py-1.5 bg-white border border-[#E1E5DF] text-[#182E2A] font-semibold rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                بدء طلب جديد
              </button>
            </div>
          </div>
        )}

        {/* General Error Message */}
        {error && !isFrozenRetry && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            data-testid="schedule-hearing-error-banner"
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
        <form ref={formRef} onSubmit={handleSubmit} noValidate className="@container space-y-4 text-xs">
          {/* Proceeding details (read-only reference) */}
          {(defaultCourtName || defaultCircuit) && (
            <div className="p-2.5 bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF] text-[#586B65] space-y-0.5 [overflow-wrap:anywhere]">
              <span className="font-semibold text-[#182E2A]">المحكمة المحددة للقيد: </span>
              <span>{defaultCourtName || '—'}</span>
              {defaultCircuit && (() => {
                const token = defaultCircuit.trim().replace(/^دائرة(?:\s+|$)/, '').trim();
                const isCodeOnly =
                  Boolean(token) &&
                  /^[A-Za-z0-9\u0660-\u0669\u06F0-\u06F9/\-_.]+$/.test(token);
                return (
                  <span>
                    {' '}• دائرة
                    {token ? (
                      <>
                        {' '}
                        <bdi dir={isCodeOnly ? 'ltr' : 'auto'}>{token}</bdi>
                      </>
                    ) : null}
                  </span>
                );
              })()}
            </div>
          )}

          {/* Hearing Date */}
          <div className="space-y-1">
            <label htmlFor="schedule-hearing-date" className="block font-bold text-[#182E2A]">
              تاريخ الجلسة <span className="text-red-600">*</span>
            </label>
            <ArabicDateField
              ref={firstInputRef}
              id="schedule-hearing-date"
              name="hearingDate"
              required
              value={hearingDate}
              onChange={setHearingDate}
              disabled={isSubmitting || isFrozenRetry}
              ariaInvalid={Boolean(fieldErrors.hearingDate)}
              ariaDescribedBy={fieldErrors.hearingDate ? 'schedule-hearing-date-error' : undefined}
              dataTestId="schedule-hearing-date-input"
              inputClassName={`p-2.5 text-base sm:text-sm text-[#182E2A] ${
                fieldErrors.hearingDate ? 'border-red-500' : 'border-[#74877E]'
              }`}
            />
            {fieldErrors.hearingDate && (
              <p id="schedule-hearing-date-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                {fieldErrors.hearingDate}
              </p>
            )}
            {duplicateMatches.length > 0 && (
              <div
                role="status"
                aria-live="polite"
                data-testid="schedule-duplicate-date-warning"
                className="mt-1.5 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] p-2.5 text-xs font-medium text-[var(--diwan-pending)] leading-relaxed [overflow-wrap:anywhere]"
              >
                {formatDuplicateDatePreWarning(hearingDate, duplicateMatches)}
              </div>
            )}
          </div>

          {/* Hearing Time (Optional with explicit Unknown Time toggle) */}
          <div className="space-y-2 p-3 bg-slate-50 border border-slate-200 rounded-[9px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {hasSpecificTime ? (
                <label htmlFor="schedule-hearing-time" className="font-bold text-[#182E2A] min-w-0">
                  وقت الجلسة (اختياري)
                </label>
              ) : (
                <span className="font-bold text-[#182E2A] min-w-0">
                  وقت الجلسة (اختياري)
                </span>
              )}
              <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-[#15594B] font-semibold min-h-[44px]">
                <input
                  type="checkbox"
                  checked={hasSpecificTime}
                  onChange={(e) => {
                    setHasSpecificTime(e.target.checked);
                    if (!e.target.checked) setHearingTime('');
                  }}
                  disabled={isSubmitting || isFrozenRetry}
                  data-testid="schedule-hearing-time-toggle"
                  className="w-4 h-4 shrink-0 rounded text-[#15594B] focus:ring-[#15594B]"
                />
                <span>تحديد ساعة معينة</span>
              </label>
            </div>

            {hasSpecificTime ? (
              <div className="space-y-1 pt-1">
                <input
                  id="schedule-hearing-time"
                  name="hearingTime"
                  type="time"
                  dir="ltr"
                  value={hearingTime}
                  onChange={(e) => setHearingTime(e.target.value)}
                  disabled={isSubmitting || isFrozenRetry}
                  aria-invalid={Boolean(fieldErrors.hearingTime)}
                  aria-describedby={fieldErrors.hearingTime ? 'schedule-hearing-time-error' : undefined}
                  data-testid="schedule-hearing-time-input"
                  className="w-full p-2 bg-white border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                />
                {fieldErrors.hearingTime && (
                  <p id="schedule-hearing-time-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                    {fieldErrors.hearingTime}
                  </p>
                )}
              </div>
            ) : (
              <div className="text-xs text-[#586B65] italic flex items-center gap-1 pt-1 [overflow-wrap:anywhere]" data-testid="schedule-hearing-unknown-time-indicator">
                <span>الساعة غير محددة (سيتم عرضها &laquo;الساعة غير محددة&raquo; دون افتراض وقت عشوائي)</span>
              </div>
            )}
          </div>

          {/* Location / Court Hall & Roll Number */}
          <div className="grid grid-cols-1 @[26rem]:grid-cols-2 gap-3">
            <div className="space-y-1 min-w-0">
              <label htmlFor="schedule-hearing-room" className="block font-semibold text-[#182E2A]">
                القاعة / الدور (اختياري)
              </label>
              <input
                id="schedule-hearing-room"
                name="locationRoom"
                type="text"
                placeholder="مثال: قاعة 4 بالدور الثاني"
                value={locationRoom}
                onChange={(e) => setLocationRoom(e.target.value)}
                disabled={isSubmitting || isFrozenRetry}
                aria-invalid={Boolean(fieldErrors.locationRoom)}
                aria-describedby={fieldErrors.locationRoom ? 'schedule-hearing-room-error' : undefined}
                data-testid="schedule-hearing-room-input"
                className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
              {fieldErrors.locationRoom && (
                <p id="schedule-hearing-room-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                  {fieldErrors.locationRoom}
                </p>
              )}
            </div>

            <div className="space-y-1 min-w-0">
              <label htmlFor="schedule-hearing-roll" className="block font-semibold text-[#182E2A]">
                رقم الرول (اختياري)
              </label>
              <input
                id="schedule-hearing-roll"
                name="rollNumber"
                type="text"
                placeholder="مثال: رول 12"
                value={rollNumber}
                onChange={(e) => setRollNumber(e.target.value)}
                disabled={isSubmitting || isFrozenRetry}
                aria-invalid={Boolean(fieldErrors.rollNumber)}
                aria-describedby={fieldErrors.rollNumber ? 'schedule-hearing-roll-error' : undefined}
                data-testid="schedule-hearing-roll-input"
                className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
              {fieldErrors.rollNumber && (
                <p id="schedule-hearing-roll-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                  {fieldErrors.rollNumber}
                </p>
              )}
            </div>
          </div>

          {/* Purpose / Required Work */}
          <div className="space-y-1">
            <label htmlFor="schedule-hearing-purpose" className="block font-semibold text-[#182E2A]">
              الغرض من الجلسة أو المطلوب تجهيزه (اختياري)
            </label>
            <input
              id="schedule-hearing-purpose"
              name="purpose"
              type="text"
              placeholder="مثال: مرافعة وتقديم أصل الصحيفة والمستندات"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              disabled={isSubmitting || isFrozenRetry}
              aria-invalid={Boolean(fieldErrors.purpose)}
              aria-describedby={fieldErrors.purpose ? 'schedule-hearing-purpose-error' : undefined}
              data-testid="schedule-hearing-purpose-input"
              className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
            />
            {fieldErrors.purpose && (
              <p id="schedule-hearing-purpose-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                {fieldErrors.purpose}
              </p>
            )}
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-4 border-t border-[#E8F2ED]">
            <button
              type="button"
              onClick={closeOnce}
              disabled={isSubmitting}
              data-testid="schedule-hearing-cancel-button"
              className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              data-testid="schedule-hearing-submit-button"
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
                  <span>حفظ موعد الجلسة</span>
                </>
              )}
            </button>
          </div>
        </form>
    </AccessibleDialog>
  );
}
