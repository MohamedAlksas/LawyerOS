'use client';

import React, { useEffect, useRef, useState } from 'react';
import type {
  ReversalPreviewDTO,
  ReverseTransactionInput,
  ReverseTransactionResult,
  TransactionDTO,
} from '@/modules/finance/finance-types';
import { formatCairoDateArabic, getCairoTodayDateString } from '@/lib/cairo-date';
import { formatEgpPiastres } from '@/lib/egp-money';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import NextLink from 'next/link';
import {
  isAuthErrorResponse,
  isUncertainMutationOutcome,
} from '@/components/productivity/productivity-ui-types';
import { IconCheck, IconRefresh, IconWarning } from '@/components/stitch-icons';

function createClientIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `rev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function EgpReadOnly({ piastres }: { piastres: string }) {
  return (
    <>
      <bdi dir="ltr">{formatEgpPiastres(piastres, { includeCurrency: false })}</bdi>{' '}
      <span>ج.م.</span>
    </>
  );
}

export interface TransactionReversalDialogProps {
  transaction: TransactionDTO;
  transactionKindLabel: string;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSuccess: (result: ReverseTransactionResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}

export function TransactionReversalDialog({
  transaction,
  transactionKindLabel,
  returnFocusRef,
  onClose,
  onSuccess,
  onDirtyChange,
  onPendingChange,
}: TransactionReversalDialogProps) {
  const [preview, setPreview] = useState<ReversalPreviewDTO | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [transactionDate, setTransactionDate] = useState(() => getCairoTodayDateString());
  const [reason, setReason] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ transactionDate?: string; reason?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [frozenPayload, setFrozenPayload] = useState<ReverseTransactionInput | null>(null);
  const [confirmDiscardFrozen, setConfirmDiscardFrozen] = useState(false);

  const submittingRef = useRef(false);
  const previewGenRef = useRef(0);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const reasonInputRef = useRef<HTMLTextAreaElement | null>(null);
  const submitErrorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const dirty = Boolean(reason.trim() || frozenPayload !== null);
    onDirtyChange?.(dirty);
  }, [reason, frozenPayload, onDirtyChange]);

  useEffect(() => {
    onPendingChange?.(isSubmitting || frozenPayload !== null);
  }, [isSubmitting, frozenPayload, onPendingChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
      onPendingChange?.(false);
    };
  }, [onDirtyChange, onPendingChange]);

  const [prevTxId, setPrevTxId] = useState(transaction.id);
  if (transaction.id !== prevTxId) {
    setPrevTxId(transaction.id);
    setPreviewLoading(true);
    setPreviewError(null);
    setPreview(null);
    setTransactionDate(getCairoTodayDateString());
    setReason('');
    setFieldErrors({});
    setSubmitError(null);
    setSessionExpired(false);
    setFrozenPayload(null);
    setConfirmDiscardFrozen(false);
  }

  useEffect(() => {
    if (submitError) {
      submitErrorRef.current?.focus();
    }
  }, [submitError]);

  useEffect(() => {
    const controller = new AbortController();
    const gen = ++previewGenRef.current;
    let cancelled = false;
    fetch(`/api/finance/transactions/${encodeURIComponent(transaction.id)}/reversal-preview`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as
          | { success: true; data: ReversalPreviewDTO }
          | { success: false; error?: string; code?: string }
          | null;
        if (cancelled || controller.signal.aborted || gen !== previewGenRef.current) return;
        if (isAuthErrorResponse(res.status, body && !body.success ? body.code : undefined)) {
          setSessionExpired(true);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('lawoffice:recheck-session'));
          }
          throw new Error('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مرة أخرى للمتابعة.');
        }
        if (!res.ok || !body || !body.success) {
          throw new Error(
            (body && !body.success && body.error) || 'تعذر تحميل معاينة العكس المحاسبي.'
          );
        }
        setPreview(body.data);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted || gen !== previewGenRef.current) return;
        setPreviewError(
          err instanceof Error ? err.message : 'تعذر تحميل معاينة العكس المحاسبي.'
        );
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted && gen === previewGenRef.current) {
          setPreviewLoading(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [transaction.id]);

  const executeReversal = async (payload: ReverseTransactionInput) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    setFieldErrors({});

    try {
      const res = await fetch(
        `/api/finance/transactions/${encodeURIComponent(payload.transactionId)}/reverse`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );

      type ReversalApiResponse =
        | { success: true; data: ReverseTransactionResult }
        | { success: false; error?: string; code?: string; fieldErrors?: Record<string, string> };
      let body: ReversalApiResponse | null = null;
      try {
        body = (await res.json()) as ReversalApiResponse;
      } catch {
        body = null;
      }

      if (!res.ok || !body) {
        const errCode = body && !body.success ? body.code : undefined;
        if (isAuthErrorResponse(res.status, errCode)) {
          setSessionExpired(true);
          setFrozenPayload(payload);
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setSubmitError(
            'انتهت الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة بنفس المفتاح.'
          );
          return;
        }
        if (res.status >= 500 || isUncertainMutationOutcome(errCode)) {
          setFrozenPayload(payload);
          setSubmitError(
            'انتهت مهلة الاتصال أو لم يصل تأكيد من الخادم. تم حفظ مفتاح منع التكرار للمحاولة الآمنة بنفس البيانات.'
          );
          return;
        }
        if (body && !body.success && body.fieldErrors) {
          setFieldErrors({
            transactionDate: body.fieldErrors.transactionDate,
            reason: body.fieldErrors.reason,
          });
        }
        setFrozenPayload(null);
        setSubmitError(
          (body && !body.success && body.error) || 'تعذر تنفيذ عكس السجل المالي.'
        );
        return;
      }

      if (!body.success) {
        if (body.fieldErrors) {
          setFieldErrors({
            transactionDate: body.fieldErrors.transactionDate,
            reason: body.fieldErrors.reason,
          });
        }
        setFrozenPayload(null);
        setSubmitError(body.error || 'تعذر تنفيذ عكس السجل المالي.');
        return;
      }

      setFrozenPayload(null);
      onDirtyChange?.(false);
      onPendingChange?.(false);
      onSuccess(body.data);
    } catch {
      setFrozenPayload(payload);
      setSubmitError(
        'انقطع الاتصال بالخادم أثناء تنفيذ العكس. يمكنك إعادة المحاولة بأمان بنفس مفتاح منع التكرار.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!preview || !preview.canReverse) return;

    if (frozenPayload) {
      void executeReversal(frozenPayload);
      return;
    }

    const nextErrors: { transactionDate?: string; reason?: string } = {};
    const trimmedDate = transactionDate.trim();
    if (!trimmedDate) {
      nextErrors.transactionDate = 'يجب تحديد تاريخ قيد العكس.';
    }

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      nextErrors.reason = 'يجب إدخال سبب واضح لعكس السجل المالي.';
    }

    if (nextErrors.transactionDate || nextErrors.reason) {
      setFieldErrors(nextErrors);
      if (nextErrors.transactionDate) {
        dateInputRef.current?.focus();
      } else {
        reasonInputRef.current?.focus();
      }
      return;
    }
    setFieldErrors({});

    const payload: ReverseTransactionInput = {
      transactionId: transaction.id,
      transactionDate: trimmedDate,
      reason: trimmedReason,
      idempotencyKey: createClientIdempotencyKey(),
    };
    void executeReversal(payload);
  };

  const handleRequestClose = () => {
    if (isSubmitting) return;
    if (frozenPayload !== null && !confirmDiscardFrozen) {
      setConfirmDiscardFrozen(true);
      return;
    }
    setConfirmDiscardFrozen(false);
    onClose();
  };

  const canSubmit = Boolean(preview?.canReverse) && !previewLoading && !isSubmitting;

  return (
    <AccessibleDialog
      isOpen
      onClose={handleRequestClose}
      allowBackdropDismiss={frozenPayload === null}
      dataTestId="transaction-reversal-dialog"
      ariaLabelledBy="transaction-reversal-dialog-title"
      isSubmitting={isSubmitting}
      hasPending={frozenPayload !== null}
      initialFocusRef={closeBtnRef}
      returnFocusRef={returnFocusRef}
      contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-xl p-5 sm:p-6 shadow-xl space-y-4 text-right max-h-[90vh] overflow-y-auto"
    >
      <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#E8F2ED]">
        <div className="space-y-1 min-w-0">
          <AccessibleDialogTitle
            id="transaction-reversal-dialog-title"
            className="text-base font-bold text-[#182E2A]"
          >
            عكس تسجيل خاطئ (تصحيح دفتري كامل)
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-sm text-[#586B65]">
            {transactionKindLabel} — {transaction.description}
          </AccessibleDialogDescription>
        </div>
        <button
          ref={closeBtnRef}
          type="button"
          data-testid="close-reversal-dialog-button"
          disabled={isSubmitting}
          onClick={handleRequestClose}
          className="px-3 py-2 text-sm text-[#586B65] hover:text-[#182E2A] border border-[#E1E5DF] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
        >
          <span aria-hidden="true">✕</span> إغلاق
        </button>
      </div>

      <div
        data-testid="reversal-ledger-only-notice"
        className="p-3 rounded-[9px] bg-amber-50 border border-amber-200 text-amber-950 text-sm space-y-1"
      >
        <p className="font-bold flex items-center gap-1.5">
          <IconWarning className="w-4 h-4 shrink-0" />
          <span>تنبيه مهم: عكس التسجيل الخاطئ لا يصرف أموالاً فعلية</span>
        </p>
        <p className="leading-relaxed">
          هذا الإجراء مخصص لتصحيح قيد مكرر أو خاطئ دفترياً بكامل قيمته مع إبقاء القيد الأصلي في السجل.
          لا يمثل أمراً بصرف أو رد مبلغ نقدي فعلي للموكل.
        </p>
      </div>

      {/* Read-only full amount summary — no partial amount input */}
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-3 rounded-[9px] bg-[#F9FBFC] border border-[#E8F2ED] text-sm">
        <div>
          <dt className="text-xs text-[#586B65]">مبلغ العكس الكامل (للقراءة فقط)</dt>
          <dd data-testid="reversal-readonly-amount" className="font-bold text-base text-[#15594B]">
            <EgpReadOnly piastres={transaction.totalAmountPiastres} />
          </dd>
        </div>
        <div>
          <dt className="text-xs text-[#586B65]">تاريخ القيد الأصلي</dt>
          <dd className="font-semibold text-[#182E2A]">
            {formatCairoDateArabic(transaction.transactionDate)}
          </dd>
        </div>
        {transaction.receiptNumber && (
          <div>
            <dt className="text-xs text-[#586B65]">رقم الإيصال المرتبط</dt>
            <dd className="font-mono font-bold text-[#15594B]">
              <bdi dir="ltr">{transaction.receiptNumber}</bdi>
            </dd>
          </div>
        )}
        {transaction.matterFileCode && (
          <div>
            <dt className="text-xs text-[#586B65]">ملف القضية</dt>
            <dd className="font-semibold text-[#182E2A]">
              <bdi dir="ltr">{transaction.matterFileCode}</bdi>
            </dd>
          </div>
        )}
      </dl>

      {previewLoading && (
        <p className="text-sm text-[#586B65]" role="status">
          جارٍ فحص التبعيات وحساب الأثر المحاسبي المتوقع...
        </p>
      )}

      {previewError && (
        <div
          role="alert"
          className="p-3 rounded-[9px] bg-red-50 border border-red-200 text-red-900 text-sm space-y-2"
        >
          <p>{previewError}</p>
          {sessionExpired && (
            <NextLink
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center px-3 py-2 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px]"
            >
              تسجيل الدخول في نافذة جديدة
            </NextLink>
          )}
        </div>
      )}

      {preview && !preview.canReverse && (
        <div
          data-testid="reversal-blockers-alert"
          role="alert"
          className="p-3 rounded-[9px] bg-red-50 border border-red-200 text-red-900 text-sm space-y-1.5"
        >
          <p className="font-bold">يتعذر عكس هذا القيد حالياً للأسباب التالية:</p>
          <ul className="list-disc list-inside space-y-1">
            {preview.blockers.map((b) => (
              <li key={b.code}>{b.message}</li>
            ))}
          </ul>
        </div>
      )}

      {preview && preview.canReverse && (
        <div
          data-testid="reversal-effect-preview"
          className="p-3 rounded-[9px] bg-[#E8F2ED]/60 border border-[#15594B]/25 text-sm space-y-2"
        >
          <p className="font-bold text-[#182E2A]">الأثر المتوقع قبل الترحيل:</p>
          <p className="text-[#182E2A] leading-relaxed">{preview.effectSummaryAr}</p>
          {preview.affectedMatters && preview.affectedMatters.length > 1 && (
            <div
              data-testid="reversal-multi-matter-warning"
              className="p-2.5 rounded-[9px] bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-1"
            >
              <p className="font-bold">
                تنبيه: هذا القيد مشترك بين {preview.affectedMatters.length} ملفات قضايا، وسيؤدي عكسه إلى إلغاء أثره في جميع الملفات التالية:
              </p>
              <ul className="list-disc list-inside space-y-0.5">
                {preview.affectedMatters.map((m) => (
                  <li key={m.matterId}>
                    <bdi dir="ltr">{m.fileCode}</bdi> — {m.title} (<EgpReadOnly piastres={m.amountPiastres} />)
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.beforeBalances && preview.afterBalances && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-[#15594B]/15 text-xs">
              <div>
                <span className="text-[#586B65]">الأتعاب المستحقة (قبل ← بعد): </span>
                <strong className="text-[#182E2A]">
                  <EgpReadOnly piastres={preview.beforeBalances.feesDuePiastres} /> ←{' '}
                  <EgpReadOnly piastres={preview.afterBalances.feesDuePiastres} />
                </strong>
              </div>
              <div>
                <span className="text-[#586B65]">صافي النقد الدفتري (قبل ← بعد): </span>
                <strong className="text-[#182E2A]">
                  <EgpReadOnly piastres={preview.beforeBalances.recordedCashNetPiastres} /> ←{' '}
                  <EgpReadOnly piastres={preview.afterBalances.recordedCashNetPiastres} />
                </strong>
              </div>
              <div>
                <span className="text-[#586B65]">مصاريف مستحقة (قبل ← بعد): </span>
                <strong className="text-[#182E2A]">
                  <EgpReadOnly piastres={preview.beforeBalances.expensesDuePiastres} /> ←{' '}
                  <EgpReadOnly piastres={preview.afterBalances.expensesDuePiastres} />
                </strong>
              </div>
              <div>
                <span className="text-[#586B65]">رصيد الدفعة المقدمة (قبل ← بعد): </span>
                <strong className="text-[#182E2A]">
                  <EgpReadOnly piastres={preview.beforeBalances.advanceAvailablePiastres} /> ←{' '}
                  <EgpReadOnly piastres={preview.afterBalances.advanceAvailablePiastres} />
                </strong>
              </div>
            </div>
          )}
        </div>
      )}

      {submitError && (
        <div
          role="alert"
          tabIndex={-1}
          ref={submitErrorRef}
          data-testid="reversal-submit-error"
          className="p-3 rounded-[9px] bg-red-50 border border-red-200 text-red-900 text-sm space-y-2 focus:outline-none focus:ring-2 focus:ring-[#A4262C]"
        >
          <p>{submitError}</p>
          {sessionExpired && (
            <NextLink
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center px-3 py-2 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px]"
            >
              تسجيل الدخول في نافذة جديدة
            </NextLink>
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-3" noValidate>
        <div className="space-y-1">
          <label
            htmlFor="reversal-date-input"
            className="block text-sm font-semibold text-[#182E2A]"
          >
            تاريخ قيد العكس
          </label>
          <input
            ref={dateInputRef}
            id="reversal-date-input"
            data-testid="reversal-date-input"
            type="date"
            dir="ltr"
            value={transactionDate}
            disabled={
              isSubmitting ||
              Boolean(frozenPayload) ||
              previewLoading ||
              Boolean(previewError) ||
              !preview?.canReverse
            }
            onChange={(e) => {
              setTransactionDate(e.target.value);
              if (fieldErrors.transactionDate) {
                setFieldErrors((prev) => ({ ...prev, transactionDate: undefined }));
              }
              if (submitError) setSubmitError(null);
            }}
            aria-invalid={Boolean(fieldErrors.transactionDate)}
            aria-describedby={fieldErrors.transactionDate ? 'reversal-date-error' : undefined}
            className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          />
          {fieldErrors.transactionDate && (
            <p id="reversal-date-error" className="text-xs text-red-700 font-semibold">
              {fieldErrors.transactionDate}
            </p>
          )}
        </div>

        <div className="space-y-1">
          <label
            htmlFor="reversal-reason-input"
            className="block text-sm font-semibold text-[#182E2A]"
          >
            سبب العكس <span className="text-red-700">*</span>
          </label>
          <textarea
            ref={reasonInputRef}
            id="reversal-reason-input"
            data-testid="reversal-reason-input"
            rows={3}
            maxLength={500}
            required
            disabled={
              isSubmitting ||
              Boolean(frozenPayload) ||
              previewLoading ||
              Boolean(previewError) ||
              !preview?.canReverse
            }
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              if (fieldErrors.reason) {
                setFieldErrors((prev) => ({ ...prev, reason: undefined }));
              }
              if (submitError) setSubmitError(null);
            }}
            placeholder="مثال: قيد مكرر بالخطأ — تم تحصيل المبلغ مرة واحدة فقط"
            aria-invalid={Boolean(fieldErrors.reason)}
            aria-describedby={fieldErrors.reason ? 'reversal-reason-error' : undefined}
            className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm text-[#182E2A] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          />
          {fieldErrors.reason && (
            <p id="reversal-reason-error" className="text-xs text-red-700 font-semibold">
              {fieldErrors.reason}
            </p>
          )}
        </div>

        {confirmDiscardFrozen && frozenPayload && (
          <div
            role="alert"
            className="p-3 rounded-[9px] bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2"
          >
            <p className="font-bold">
              تنبيه: قد يكون الخادم قد سجّل هذا العكس أثناء انقطاع الاتصال. تحقق من سجل المعاملات قبل إلغاء المحاولة وإصدار مفتاح جديد.
            </p>
            <div className="flex flex-wrap gap-2 justify-end">
              <button
                type="button"
                onClick={() => setConfirmDiscardFrozen(false)}
                className="px-3 py-1.5 bg-white border border-amber-300 text-amber-950 rounded-[9px] font-semibold min-h-[44px]"
              >
                الاحتفاظ بالمفتاح
              </button>
              <button
                type="button"
                onClick={() => {
                  setFrozenPayload(null);
                  setConfirmDiscardFrozen(false);
                  setSubmitError(null);
                  setSessionExpired(false);
                }}
                className="px-3 py-1.5 bg-amber-800 text-white rounded-[9px] font-bold min-h-[44px]"
              >
                تأكيد إلغاء المحاولة
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmDiscardFrozen(false);
                  onClose();
                }}
                className="px-3 py-1.5 bg-red-700 text-white rounded-[9px] font-bold min-h-[44px]"
              >
                إغلاق النافذة وتجاهل المفتاح
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-[#E8F2ED]">
          {frozenPayload && !confirmDiscardFrozen && (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setConfirmDiscardFrozen(true)}
              className="px-3 py-2 text-xs font-semibold text-[#586B65] hover:text-[#182E2A] border border-[#E1E5DF] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] disabled:opacity-50"
            >
              إلغاء المحاولة وتعديل البيانات
            </button>
          )}
          <button
            type="button"
            disabled={isSubmitting}
            onClick={handleRequestClose}
            className="px-4 py-2 text-sm font-semibold text-[#586B65] border border-[#E1E5DF] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
          >
            إلغاء
          </button>
          <button
            type="submit"
            data-testid={frozenPayload ? 'reversal-retry-button' : 'confirm-reverse-tx-button'}
            disabled={!canSubmit}
            aria-busy={isSubmitting}
            className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
          >
            {frozenPayload ? (
              <>
                <IconRefresh className="w-4 h-4" />
                <span>{isSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة بنفس المفتاح'}</span>
              </>
            ) : (
              <>
                <IconCheck className="w-4 h-4" />
                <span>{isSubmitting ? 'جارٍ تنفيذ العكس...' : 'تأكيد عكس التسجيل الخاطئ'}</span>
              </>
            )}
          </button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
