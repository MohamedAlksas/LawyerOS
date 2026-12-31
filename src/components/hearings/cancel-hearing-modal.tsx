'use client';

import React, { useState, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { cancelHearingAction } from '@/modules/scheduling/hearing-actions';
import type { CancelHearingInput } from '@/modules/scheduling/hearing-types';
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
import { HearingDTO, formatHearingDateDisplay } from './hearing-ui-types';
import { generateClientRequestId, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';

interface CancelHearingModalProps {
  actorId: string;
  proceedingId: string;
  isOpen: boolean;
  onClose: () => void;
  hearing: HearingDTO;
  formContext?: HearingFormContext;
  instanceToken?: string | number;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  shouldRestoreFocusRef?: React.RefObject<boolean>;
  onSuccess: (cancelledHearing: HearingDTO) => void;
}

export function CancelHearingModal({
  actorId,
  proceedingId,
  isOpen,
  onClose,
  hearing,
  formContext = 'proceeding',
  instanceToken,
  returnFocusRef,
  shouldRestoreFocusRef,
  onSuccess,
}: CancelHearingModalProps) {
  const pathname = usePathname();
  const firstInputRef = useRef<HTMLTextAreaElement>(null);
  const errorSummaryRef = useRef<HTMLDivElement>(null);
  const closedOnceRef = useRef(false);

  const draftScope = hearingActionDraftScope('cancel', hearing.matterId, proceedingId, hearing.id, formContext);
  const activePathname = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : draftScope);
  const draft = useFormDraft<CancelHearingInput>(actorId, draftScope, {
    activePathname,
    instanceToken,
  });
  const pending = useRef(draft.restored);
  const submittingRef = useRef(false);
  const [reason, setReason] = useState(() => draft.restored?.reason ?? '');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [isFrozenRetry, setIsFrozenRetry] = useState(Boolean(draft.restored));
  const [sessionExpired, setSessionExpired] = useState(false);
  useLeaveGuard((isOpen && Boolean(reason.trim())) || isFrozenRetry, isSubmitting);

  const closeOnce = () => {
    if (closedOnceRef.current) return;
    closedOnceRef.current = true;
    onClose();
  };

  if (!isOpen) return null;

  const focusFieldOrSummary = (errors?: Record<string, string>) => {
    requestAnimationFrame(() => {
      if (errors?.reason && firstInputRef.current) {
        firstInputRef.current.focus();
      } else {
        errorSummaryRef.current?.focus();
      }
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;

    if (!pending.current && !reason.trim()) {
      const nextErrors = { reason: 'سبب إلغاء الجلسة مطلوب للتوثيق القضائي والإداري' };
      setFieldErrors(nextErrors);
      setError('يرجى إدخال سبب إلغاء الجلسة قبل التأكيد.');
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
        reason: reason.trim(),
        idempotencyKey: generateClientRequestId('cancel'),
      };
      pending.current = input;
      draft.keep(input);
      const res = await cancelHearingAction(input);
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
        setError(res.error || 'تعذر إلغاء الجلسة.');
        if (res.fieldErrors) {
          setFieldErrors(res.fieldErrors);
          focusFieldOrSummary(res.fieldErrors);
        } else if (!uncertain) {
          focusFieldOrSummary();
        }
        return;
      }

      pending.current = undefined;
      onSuccess(res.data);
      closeOnce();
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

  return (
    <AccessibleDialog
      isOpen={isOpen}
      onClose={closeOnce}
      isSubmitting={isSubmitting}
      hasPending={isFrozenRetry}
      allowBackdropDismiss={false}
      returnFocusRef={returnFocusRef}
      shouldRestoreFocusRef={shouldRestoreFocusRef}
      ariaLabelledBy="cancel-hearing-modal-title"
      initialFocusRef={firstInputRef}
      contentClassName="bg-white rounded-[8px] border border-red-200 shadow-lg max-w-lg p-6 space-y-5 text-right"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-[#E8F2ED]">
        <div className="space-y-0.5 min-w-0 flex-1">
          <AccessibleDialogTitle id="cancel-hearing-modal-title" className="text-base sm:text-lg font-bold text-red-900 [overflow-wrap:anywhere]">
            إلغاء موعد الجلسة
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-xs text-[#586B65] [overflow-wrap:anywhere]">
            إلغاء جلسة لم تنعقد مع تعطيل التذكيرات المرتبطة وتوثيق السبب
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

        {/* Warning Note */}
        <div className="p-3 bg-red-50 border border-red-200 rounded-[9px] text-xs text-red-900 space-y-1">
          <p className="font-bold">
            جلسة يوم {formatHearingDateDisplay(hearing.hearingDate)}
          </p>
          <p className="leading-relaxed">
            سيتم تحويل حالة الجلسة إلى &laquo;ملغاة&raquo; وإلغاء أي تذكيرات مجدولة لها. لا يتم تسجيل منطوق نتيجة لجلسة تم إلغاؤها قبل انعقادها.
          </p>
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
                data-testid="cancel-hearing-start-new-button"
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
            data-testid="cancel-hearing-retry-banner"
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
                data-testid="cancel-hearing-start-new-button"
                className="px-3 py-1.5 bg-white border border-[#E1E5DF] text-[#182E2A] font-semibold rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                بدء طلب جديد
              </button>
            </div>
          </div>
        )}

        {/* Error message */}
        {error && !isFrozenRetry && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            data-testid="cancel-hearing-error-banner"
            className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-xs text-red-900 font-semibold [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            {error}
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} noValidate className="space-y-4 text-xs">
          <div className="space-y-1">
            <label htmlFor="cancel-hearing-reason" className="block font-bold text-[#182E2A]">
              سبب إلغاء الجلسة <span className="text-red-600">*</span>
            </label>
            <textarea
              ref={firstInputRef}
              id="cancel-hearing-reason"
              name="reason"
              rows={3}
              required
              placeholder="مثال: شطب الدعوى، ترك الخصومة، أو تسوية النزاع ودياً..."
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={isSubmitting || isFrozenRetry}
              aria-invalid={Boolean(fieldErrors.reason)}
              aria-describedby={fieldErrors.reason ? 'cancel-hearing-reason-error' : undefined}
              data-testid="cancel-hearing-reason-input"
              className={`w-full p-2.5 bg-white border rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-red-500 ${
                fieldErrors.reason ? 'border-red-500' : 'border-[#E1E5DF]'
              }`}
            />
            {fieldErrors.reason && (
              <p id="cancel-hearing-reason-error" className="text-red-700 text-xs font-semibold [overflow-wrap:anywhere]">
                {fieldErrors.reason}
              </p>
            )}
          </div>

          {/* Action buttons */}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-4 border-t border-[#E8F2ED]">
            <button
              type="button"
              onClick={closeOnce}
              disabled={isSubmitting}
              data-testid="cancel-hearing-back-button"
              className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              رجوع
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              data-testid="cancel-hearing-confirm-button"
              className="px-5 py-2 bg-red-600 hover:bg-red-700 disabled:bg-gray-400 text-white font-bold rounded-[9px] transition-colors shadow-xs min-h-[44px] flex items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-1"
            >
              {isSubmitting ? (
                <>
                  <span>جارٍ الإلغاء...</span>
                </>
              ) : isFrozenRetry ? (
                <>
                  <span>إعادة المحاولة بنفس الطلب</span>
                </>
              ) : (
                <>
                  <span>تأكيد إلغاء الجلسة</span>
                </>
              )}
            </button>
          </div>
        </form>
    </AccessibleDialog>
  );
}
