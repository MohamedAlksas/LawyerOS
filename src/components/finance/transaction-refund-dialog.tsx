'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import NextLink from 'next/link';
import type {
  PostNonReceiptTransactionResult,
  PostRefundInput,
  RefundPreviewDTO,
  TransactionDTO,
} from '@/modules/finance/finance-types';
import { PaymentMethod } from '@/modules/finance/finance-types';
import { formatCairoDateArabic, getCairoTodayDateString } from '@/lib/cairo-date';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import { SearchableRecordPicker } from '@/components/ui/searchable-record-picker';
import {
  parseEgpToPiastres,
  piastresToEgpDecimalString,
} from '@/lib/egp-money';
import { createClientIdempotencyKey, EgpAmount, useMaskedMoney } from './finance-ui-helpers';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import {
  isAuthErrorResponse,
  isUncertainMutationOutcome,
} from '@/components/productivity/productivity-ui-types';
import { IconCheck, IconRefresh, IconWarning } from '@/components/stitch-icons';

const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'نقدي (خزينة المكتب)',
  BANK_TRANSFER: 'تحويل بنكي',
  INSTAPAY: 'إنستاباي (InstaPay)',
  CHEQUE: 'شيك',
  WALLET: 'محفظة إلكترونية',
  OTHER: 'أخرى',
};

export interface TransactionRefundDialogProps {
  transaction: TransactionDTO;
  transactionKindLabel: string;
  selectableParties?: Array<{ id: string; name: string }>;
  initialPartiesTotal?: number;
  scopedMatterId?: string;
  scopedPartyId?: string;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSuccess: (result: PostNonReceiptTransactionResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}

export function TransactionRefundDialog({
  transaction,
  transactionKindLabel,
  selectableParties = [],
  initialPartiesTotal,
  scopedMatterId,
  scopedPartyId,
  returnFocusRef,
  onClose,
  onSuccess,
  onDirtyChange,
  onPendingChange,
}: TransactionRefundDialogProps) {
  const { formatMoney } = useMaskedMoney();
  const [preview, setPreview] = useState<RefundPreviewDTO | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [amountEgp, setAmountEgp] = useState('');
  const [selectedSourceLineId, setSelectedSourceLineId] = useState('');
  const [payeePartyId, setPayeePartyId] = useState('');
  const [extraPartiesById, setExtraPartiesById] = useState<
    Record<string, { id: string; name: string; archived?: boolean; primaryMatterFileCode?: string | null }>
  >({});
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    transaction.paymentMethod ?? PaymentMethod.CASH
  );
  const [transactionDate, setTransactionDate] = useState(() => getCairoTodayDateString());
  const [reason, setReason] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{
    amount?: string;
    transactionDate?: string;
    reason?: string;
  }>({});
  const [submitError, setSubmitErrorRaw] = useState<string | null>(null);
  const [submitErrorSeq, setSubmitErrorSeq] = useState(0);
  const setSubmitError = (msg: string | null) => {
    setSubmitErrorRaw(msg);
    if (msg) setSubmitErrorSeq((s) => s + 1);
  };
  const [sessionExpired, setSessionExpired] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [frozenPayload, setFrozenPayload] = useState<PostRefundInput | null>(null);
  const [confirmDiscardFrozen, setConfirmDiscardFrozen] = useState(false);

  const submittingRef = useRef(false);
  const previewGenRef = useRef(0);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const amountInputRef = useRef<HTMLInputElement | null>(null);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const reasonInputRef = useRef<HTMLTextAreaElement | null>(null);
  const submitErrorRef = useRef<HTMLDivElement | null>(null);
  const initialAmountEgpRef = useRef('');

  useEffect(() => {
    const trimmedAmount = amountEgp.trim();
    const amountChanged =
      trimmedAmount !== '' && trimmedAmount !== initialAmountEgpRef.current;
    const dirty = Boolean(amountChanged || reason.trim() || frozenPayload !== null);
    onDirtyChange?.(dirty);
  }, [amountEgp, reason, frozenPayload, onDirtyChange]);

  useEffect(() => {
    onPendingChange?.(isSubmitting || frozenPayload !== null);
  }, [isSubmitting, frozenPayload, onPendingChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
      onPendingChange?.(false);
    };
  }, [onDirtyChange, onPendingChange]);

  const previewScopeKey = `${transaction.id}|${scopedMatterId ?? ''}|${scopedPartyId ?? ''}`;
  const [prevPreviewScopeKey, setPrevPreviewScopeKey] = useState(previewScopeKey);
  if (previewScopeKey !== prevPreviewScopeKey) {
    setPrevPreviewScopeKey(previewScopeKey);
    setPreviewLoading(true);
    setPreviewError(null);
    setPreview(null);
  }

  const [prevTxId, setPrevTxId] = useState(transaction.id);
  if (transaction.id !== prevTxId) {
    setPrevTxId(transaction.id);
    setPreviewLoading(true);
    setPreviewError(null);
    setPreview(null);
    setSelectedSourceLineId('');
    setPayeePartyId('');
    setPaymentMethod(transaction.paymentMethod ?? PaymentMethod.CASH);
    setTransactionDate(getCairoTodayDateString());
    setAmountEgp('');
    setReason('');
    setFieldErrors({});
    setSubmitError(null);
    setSessionExpired(false);
    setFrozenPayload(null);
    setConfirmDiscardFrozen(false);
  }

  useEffect(() => {
    const controller = new AbortController();
    const gen = ++previewGenRef.current;
    let cancelled = false;
    initialAmountEgpRef.current = '';

    const qs = new URLSearchParams();
    if (scopedMatterId) qs.set('matterId', scopedMatterId);
    if (scopedPartyId) qs.set('partyId', scopedPartyId);
    const previewQuery = qs.toString() ? `?${qs.toString()}` : '';

    fetch(`/api/finance/transactions/${encodeURIComponent(transaction.id)}/refund-preview${previewQuery}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as
          | { success: true; data: RefundPreviewDTO }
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
            (body && !body.success && body.error) || 'تعذر تحميل معاينة رد المبلغ.'
          );
        }
        setPreview(body.data);
        const firstLine =
          body.data.refundableLines?.find((l) => BigInt(l.refundableRemainingPiastres) > 0n) ??
          body.data.refundableLines?.[0];
        if (firstLine) {
          setSelectedSourceLineId(firstLine.lineId);
          setPayeePartyId(body.data.defaultPayeePartyId ?? firstLine.clientPartyId ?? '');
          if (BigInt(firstLine.refundableRemainingPiastres) > 0n) {
            const initialStr = piastresToEgpDecimalString(firstLine.refundableRemainingPiastres);
            initialAmountEgpRef.current = initialStr;
            setAmountEgp(initialStr);
          }
        } else {
          setPayeePartyId(body.data.defaultPayeePartyId ?? '');
          if (BigInt(body.data.refundableRemainingPiastres) > 0n) {
            const initialStr = piastresToEgpDecimalString(body.data.refundableRemainingPiastres);
            initialAmountEgpRef.current = initialStr;
            setAmountEgp(initialStr);
          }
        }
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted || gen !== previewGenRef.current) return;
        setPreviewError(
          err instanceof Error ? err.message : 'تعذر تحميل معاينة رد المبلغ.'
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
  }, [transaction.id, scopedMatterId, scopedPartyId]);

  const parsedAmountPiastres = useMemo(() => {
    if (!amountEgp.trim()) return null;
    try {
      const p = parseEgpToPiastres(amountEgp);
      return p > 0n ? p : null;
    } catch {
      return null;
    }
  }, [amountEgp]);

  useEffect(() => {
    if (submitError && submitErrorSeq > 0) {
      submitErrorRef.current?.focus();
    }
  }, [submitError, submitErrorSeq]);

  const executeRefund = async (payload: PostRefundInput) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    setFieldErrors({});

    try {
      const res = await fetch('/api/finance/transactions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

      type RefundApiResponse =
        | { success: true; data: PostNonReceiptTransactionResult }
        | { success: false; error?: string; code?: string; fieldErrors?: Record<string, string> };
      let body: RefundApiResponse | null = null;
      try {
        body = (await res.json()) as RefundApiResponse;
      } catch {
        body = null;
      }

      if (!res.ok || !body) {
        const errCode = body && !body.success ? body.code : undefined;
        if (isAuthErrorResponse(res.status, errCode)) {
          setSessionExpired(true);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('lawoffice:recheck-session'));
          }
          setFrozenPayload(payload);
          setSubmitError('انتهت صلاحية الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة بنفس الطلب.');
          return;
        }
        if (res.status >= 500 || isUncertainMutationOutcome(errCode)) {
          setFrozenPayload(payload);
          setSubmitError(
            'انتهت مهلة الاتصال أو تعذّر تأكيد الحفظ. أعد المحاولة بنفس الطلب أولاً، وتحقق من السجل المالي قبل بدء طلب جديد.'
          );
          return;
        }
        if (body && !body.success && body.fieldErrors) {
          setFieldErrors({
            amount: body.fieldErrors.totalAmountPiastres,
            transactionDate: body.fieldErrors.transactionDate,
            reason: body.fieldErrors.reason,
          });
        }
        setFrozenPayload(null);
        setSubmitError(
          (body && !body.success && body.error) || 'تعذر تسجيل رد المبلغ الفعلي.'
        );
        return;
      }

      if (!body.success) {
        if (body.fieldErrors) {
          setFieldErrors({
            amount: body.fieldErrors.totalAmountPiastres,
            transactionDate: body.fieldErrors.transactionDate,
            reason: body.fieldErrors.reason,
          });
        }
        setFrozenPayload(null);
        setSubmitError(body.error || 'تعذر تسجيل رد المبلغ الفعلي.');
        return;
      }

      setFrozenPayload(null);
      onDirtyChange?.(false);
      onPendingChange?.(false);
      onSuccess(body.data);
    } catch {
      setFrozenPayload(payload);
      setSubmitError(
        'انقطع الاتصال أثناء تسجيل رد المبلغ. أعد المحاولة بنفس الطلب أولاً لضمان عدم التكرار، وتحقق من السجل المالي قبل بدء طلب جديد.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!preview || !preview.canRefund) return;

    if (frozenPayload) {
      void executeRefund(frozenPayload);
      return;
    }

    const selectedLine =
      preview?.refundableLines?.find((l) => l.lineId === selectedSourceLineId) ??
      preview?.refundableLines?.[0] ??
      null;
    const effectiveLimit =
      selectedLine?.refundableRemainingPiastres ?? preview?.refundableRemainingPiastres ?? '0';

    const nextErrors: { amount?: string; transactionDate?: string; reason?: string } = {};
    if (parsedAmountPiastres === null) {
      nextErrors.amount = 'يرجى إدخال مبلغ صحيح أكبر من صفر.';
    } else if (preview && parsedAmountPiastres > BigInt(effectiveLimit)) {
      nextErrors.amount = `المبلغ المطلوب يتجاوز الرصيد المتاح للرد (${formatMoney(effectiveLimit)}).`;
    }

    const trimmedDate = transactionDate.trim();
    if (!trimmedDate) {
      nextErrors.transactionDate = 'يجب تحديد تاريخ الصرف.';
    }

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      nextErrors.reason = 'يجب إدخال سبب واضح لرد المبلغ الفعلي.';
    }

    if (nextErrors.amount || nextErrors.transactionDate || nextErrors.reason) {
      setFieldErrors(nextErrors);
      setSubmitError(null);
      if (nextErrors.amount) amountInputRef.current?.focus();
      else if (nextErrors.transactionDate) dateInputRef.current?.focus();
      else reasonInputRef.current?.focus();
      return;
    }
    setFieldErrors({});

    const payload: PostRefundInput = {
      kind: 'REFUND',
      refundOfId: transaction.id,
      transactionDate: trimmedDate,
      paymentMethod,
      payeePartyId: payeePartyId.trim() || null,
      ...(selectedLine ? { sourceLineId: selectedLine.lineId } : {}),
      totalAmountPiastres: parsedAmountPiastres!.toString(),
      reason: trimmedReason,
      idempotencyKey: createClientIdempotencyKey(),
    };
    void executeRefund(payload);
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

  const activePreviewLine = useMemo(
    () =>
      preview?.refundableLines?.find((l) => l.lineId === selectedSourceLineId) ??
      preview?.refundableLines?.[0] ??
      null,
    [preview, selectedSourceLineId]
  );

  const payeeOptions = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; archived?: boolean; primaryMatterFileCode?: string | null }
    >();
    for (const p of selectableParties) {
      if (p.id && !map.has(p.id)) map.set(p.id, { id: p.id, name: p.name });
    }
    for (const line of preview?.refundableLines ?? []) {
      if (line.clientPartyId && !map.has(line.clientPartyId)) {
        map.set(line.clientPartyId, {
          id: line.clientPartyId,
          name: line.clientName ?? 'موكل',
        });
      }
    }
    if (preview?.defaultPayeePartyId && !map.has(preview.defaultPayeePartyId)) {
      map.set(preview.defaultPayeePartyId, {
        id: preview.defaultPayeePartyId,
        name: preview.defaultPayeeName ?? 'المستفيد الافتراضي',
      });
    }
    for (const [id, p] of Object.entries(extraPartiesById)) {
      map.set(id, { ...(map.get(id) ?? {}), ...p });
    }
    return Array.from(map.values());
  }, [selectableParties, preview, extraPartiesById]);

  const effectiveLimitPiastres =
    activePreviewLine?.refundableRemainingPiastres ?? preview?.refundableRemainingPiastres ?? '0';

  const canSubmit = Boolean(preview?.canRefund) && !previewLoading && !isSubmitting;

  return (
    <AccessibleDialog
      isOpen
      onClose={handleRequestClose}
      allowBackdropDismiss={frozenPayload === null}
      isSubmitting={isSubmitting}
      hasPending={frozenPayload !== null}
      dataTestId="transaction-refund-dialog"
      ariaLabelledBy="transaction-refund-dialog-title"
      initialFocusRef={closeBtnRef}
      returnFocusRef={returnFocusRef}
      contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-xl p-5 sm:p-6 shadow-xl space-y-4 text-right max-h-[90vh] overflow-y-auto"
    >
      <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#E8F2ED]">
        <div className="space-y-1 min-w-0">
          <AccessibleDialogTitle
            id="transaction-refund-dialog-title"
            className="text-base font-bold text-[#182E2A]"
          >
            رد مبلغ فعلي (صرف نقدي حقيقي للموكل)
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-sm text-[#586B65]">
            {transactionKindLabel} — {transaction.description}
          </AccessibleDialogDescription>
        </div>
        <button
          ref={closeBtnRef}
          type="button"
          data-testid="close-refund-dialog-button"
          disabled={isSubmitting}
          onClick={handleRequestClose}
          className="px-3 py-2 text-sm text-[#586B65] hover:text-[#182E2A] border border-[#E1E5DF] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
        >
          <span aria-hidden="true">✕</span> إغلاق
        </button>
      </div>

      <div
        data-testid="refund-cash-disbursement-notice"
        className="p-3 rounded-[9px] bg-sky-50 border border-sky-200 text-sky-950 text-sm space-y-1"
      >
        <p className="font-bold flex items-center gap-1.5">
          <IconWarning className="w-4 h-4 shrink-0" />
          <span>حركة صرف نقدي فعلية — تختلف عن العكس المحاسبي</span>
        </p>
        <p className="leading-relaxed">
          يسجل هذا الإجراء أموالاً تخرج فعلياً من المكتب (رد جزئي أو كلي) مع إبقاء المعاملة الأصلية والإيصال الأصلي كما هما دون تعديل أو حذف.
        </p>
      </div>

      {previewLoading ? (
        <div className="p-4 rounded-[9px] border border-[#E8F2ED] bg-[#F9FBFC] text-sm text-[#586B65]">
          جارٍ تحميل الرصيد القابل للاسترداد ومعاينة الأثر المالي...
        </div>
      ) : previewError ? (
        <div
          role="alert"
          className="p-3 rounded-[9px] bg-rose-50 border border-rose-200 text-rose-900 text-sm space-y-2"
        >
          <p>{previewError}</p>
          {sessionExpired && (
            <NextLink
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center px-3 py-2 rounded-[9px] bg-[#15594B] text-white text-xs font-bold hover:bg-[#0E4338] min-h-[44px]"
            >
              تسجيل الدخول في نافذة جديدة
            </NextLink>
          )}
        </div>
      ) : preview ? (
        <>
          <dl className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 p-3 rounded-[9px] bg-[#F9FBFC] border border-[#E8F2ED] text-sm">
            <div>
              <dt className="text-xs text-[#586B65]">
                {activePreviewLine && activePreviewLine.amountPiastres !== preview.originalAmountPiastres
                  ? 'مبلغ البند الأصلي'
                  : 'المبلغ الأصلي'}
              </dt>
              <dd className="font-bold text-[#182E2A]">
                <EgpAmount
                  piastres={
                    activePreviewLine && activePreviewLine.amountPiastres !== preview.originalAmountPiastres
                      ? activePreviewLine.amountPiastres
                      : preview.originalAmountPiastres
                  }
                />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#586B65]">المسترد سابقاً</dt>
              <dd className="font-semibold text-[#182E2A]">
                <EgpAmount
                  piastres={
                    activePreviewLine
                      ? activePreviewLine.alreadyRefundedPiastres
                      : preview.alreadyRefundedPiastres
                  }
                />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#586B65]">
                {preview.refundableLines && preview.refundableLines.length > 1
                  ? 'المتاح للبند المحدد'
                  : 'المتاح للاسترداد'}
              </dt>
              <dd
                data-testid="refund-remaining-limit"
                className="font-bold text-[#15594B]"
              >
                <EgpAmount piastres={effectiveLimitPiastres} />
              </dd>
            </div>
          </dl>

          {!preview.canRefund && preview.blockerMessage ? (
            <div
              role="alert"
              data-testid="refund-blocker-alert"
              className="p-3 rounded-[9px] bg-rose-50 border border-rose-200 text-rose-900 text-sm font-medium"
            >
              {preview.blockerMessage}
            </div>
          ) : (
            <form onSubmit={handleSubmit} noValidate className="space-y-4">
              {preview.refundableLines && preview.refundableLines.length > 1 && (
                <div>
                  <label
                    htmlFor="refund-source-line"
                    className="block text-sm font-semibold text-[#182E2A] mb-1"
                  >
                    البند المستهدف للاسترداد <span className="text-rose-700">*</span>
                  </label>
                  <select
                    id="refund-source-line"
                    data-testid="refund-source-line-select"
                    disabled={isSubmitting || frozenPayload !== null}
                    value={selectedSourceLineId}
                    onChange={(e) => {
                      const line = preview.refundableLines?.find((l) => l.lineId === e.target.value);
                      setSelectedSourceLineId(e.target.value);
                      setFieldErrors({});
                      setSubmitError(null);
                      if (line) {
                        setPayeePartyId(preview.defaultPayeePartyId ?? line.clientPartyId ?? '');
                        const nextStr = piastresToEgpDecimalString(line.refundableRemainingPiastres);
                        initialAmountEgpRef.current = nextStr;
                        setAmountEgp(nextStr);
                      }
                    }}
                    className="w-full px-3 py-2 text-base sm:text-sm border border-[#E1E5DF] rounded-[9px] bg-white text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:bg-[#F3F6F8]"
                  >
                    {preview.refundableLines.map((line) => {
                      const typeLabel =
                        line.accountType === 'FEE_RECEIVABLE'
                          ? 'أتعاب'
                          : line.accountType === 'EXPENSE_RECEIVABLE'
                            ? 'مصروف'
                            : 'دفعة مقدمة';
                      return (
                        <option key={line.lineId} value={line.lineId}>
                          {typeLabel} — {line.matterFileCode ? `${line.matterFileCode} — ` : ''}
                          {line.clientName ?? 'موكل'} (المتاح: {formatMoney(line.refundableRemainingPiastres)})
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="refund-amount-egp"
                    className="block text-sm font-semibold text-[#182E2A] mb-1"
                  >
                    مبلغ الرد الفعلي (جنيه مصري) <span className="text-rose-700">*</span>
                  </label>
                  <div className="flex gap-2">
                    <input
                      ref={amountInputRef}
                      id="refund-amount-egp"
                      data-testid="refund-amount-input"
                      type="text"
                      inputMode="decimal"
                      dir="ltr"
                      disabled={isSubmitting || frozenPayload !== null}
                      value={amountEgp}
                      onChange={(e) => {
                        setAmountEgp(e.target.value);
                        if (fieldErrors.amount) setFieldErrors((p) => ({ ...p, amount: undefined }));
                      }}
                      aria-invalid={Boolean(fieldErrors.amount)}
                      aria-describedby={fieldErrors.amount ? 'refund-amount-error' : undefined}
                      placeholder="1000"
                      className="w-full px-3 py-2 text-base sm:text-sm border border-[#E1E5DF] rounded-[9px] bg-white text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:bg-[#F3F6F8]"
                    />
                    <button
                      type="button"
                      disabled={isSubmitting || frozenPayload !== null}
                      onClick={() => {
                        setAmountEgp(piastresToEgpDecimalString(effectiveLimitPiastres));
                        setFieldErrors((p) => ({ ...p, amount: undefined }));
                        setSubmitError(null);
                      }}
                      className="px-2.5 py-2 text-xs font-semibold text-[#15594B] border border-[#E1E5DF] rounded-[9px] hover:bg-[#F2F7F9] whitespace-nowrap min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-50"
                    >
                      كامل المتاح
                    </button>
                  </div>
                  {fieldErrors.amount && (
                    <p id="refund-amount-error" role="alert" className="text-xs text-rose-700 mt-1">
                      {fieldErrors.amount}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="refund-payment-method"
                    className="block text-sm font-semibold text-[#182E2A] mb-1"
                  >
                    طريقة الصرف <span className="text-rose-700">*</span>
                  </label>
                  <select
                    id="refund-payment-method"
                    data-testid="refund-payment-method-select"
                    disabled={isSubmitting || frozenPayload !== null}
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                    className="w-full px-3 py-2 text-base sm:text-sm border border-[#E1E5DF] rounded-[9px] bg-white text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:bg-[#F3F6F8]"
                  >
                    {Object.entries(PAYMENT_METHOD_LABELS).map(([val, label]) => (
                      <option key={val} value={val}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="refund-date"
                    className="block text-sm font-semibold text-[#182E2A] mb-1"
                  >
                    تاريخ الصرف <span className="text-rose-700">*</span>
                  </label>
                  <ArabicDateField
                    ref={dateInputRef}
                    id="refund-date"
                    dataTestId="refund-date-input"
                    required
                    disabled={isSubmitting || frozenPayload !== null}
                    value={transactionDate}
                    onChange={(nextIso) => {
                      setTransactionDate(nextIso);
                      if (fieldErrors.transactionDate) {
                        setFieldErrors((p) => ({ ...p, transactionDate: undefined }));
                      }
                    }}
                    ariaInvalid={Boolean(fieldErrors.transactionDate)}
                    ariaDescribedBy={fieldErrors.transactionDate ? 'refund-date-error' : undefined}
                    inputClassName="text-base sm:text-sm border-[#74877E] text-[#182E2A] disabled:bg-[#F3F6F8]"
                  />
                  {fieldErrors.transactionDate && (
                    <p id="refund-date-error" role="alert" className="text-xs text-rose-700 mt-1">
                      {fieldErrors.transactionDate}
                    </p>
                  )}
                </div>
                {payeeOptions.length > 0 ? (
                  <div>
                    <label
                      htmlFor="refund-payee-party"
                      className="block text-sm font-semibold text-[#182E2A] mb-1"
                    >
                      المستفيد من الرد
                    </label>
                    <SearchableRecordPicker<{
                      id: string;
                      name: string;
                      archived?: boolean;
                      primaryMatterFileCode?: string | null;
                    }>
                      id="refund-payee-party"
                      testId="refund-payee-select"
                      endpoint="/api/pickers/parties?context=finance_payer"
                      label="المستفيد من الرد"
                      value={payeePartyId}
                      options={payeeOptions}
                      initialTotal={initialPartiesTotal}
                      allowEmpty
                      emptyLabel="— اختر المستفيد —"
                      disabled={isSubmitting || frozenPayload !== null}
                      selectClassName="w-full px-3 py-2 text-base border border-[#E1E5DF] rounded-[9px] bg-white text-[#182E2A] min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)] disabled:bg-[#F3F6F8]"
                      searchPlaceholder="ابحث باسم المستفيد..."
                      renderOptionLabel={(party) => party.name}
                      mapItem={(party) => ({
                        id: party.id,
                        label: party.name,
                        secondaryLabel: party.primaryMatterFileCode ?? undefined,
                        secondaryDir: 'ltr',
                        archived: party.archived === true,
                      })}
                      onChangeValue={(nextId) => setPayeePartyId(nextId)}
                      onSelect={(item) => {
                        if (item) {
                          setExtraPartiesById((prev) => ({ ...prev, [item.id]: item }));
                          setPayeePartyId(item.id);
                        } else {
                          setPayeePartyId('');
                        }
                      }}
                      onAuthError={() => setSessionExpired(true)}
                    />
                  </div>
                ) : (
                  <div className="flex flex-col justify-end text-xs text-[#586B65] pb-2">
                    <span>تاريخ المعاملة الأصلية: {formatCairoDateArabic(preview.originalDate)}</span>
                    {preview.receiptNumber && (
                      <span>
                        الإيصال الأصلي: <bdi dir="ltr">{preview.receiptNumber}</bdi> (يبقى ثابتاً)
                      </span>
                    )}
                  </div>
                )}
              </div>

              {payeeOptions.length > 0 && (
                <div className="flex flex-wrap items-center gap-3 text-xs text-[#586B65]">
                  <span>تاريخ المعاملة الأصلية: {formatCairoDateArabic(preview.originalDate)}</span>
                  {preview.receiptNumber && (
                    <span>
                      الإيصال الأصلي: <bdi dir="ltr">{preview.receiptNumber}</bdi> (يبقى ثابتاً)
                    </span>
                  )}
                </div>
              )}

              <div>
                <label
                  htmlFor="refund-reason"
                  className="block text-sm font-semibold text-[#182E2A] mb-1"
                >
                  سبب الرد الفعلي <span className="text-rose-700">*</span>
                </label>
                <textarea
                  ref={reasonInputRef}
                  id="refund-reason"
                  data-testid="refund-reason-input"
                  rows={2}
                  maxLength={500}
                  disabled={isSubmitting || frozenPayload !== null}
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value);
                    if (fieldErrors.reason) setFieldErrors((p) => ({ ...p, reason: undefined }));
                  }}
                  aria-invalid={Boolean(fieldErrors.reason)}
                  aria-describedby={fieldErrors.reason ? 'refund-reason-error' : undefined}
                  placeholder="مثال: رد جزء من الأتعاب بالاتفاق مع الموكل..."
                  className="w-full px-3 py-2 text-base sm:text-sm border border-[#E1E5DF] rounded-[9px] bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:bg-[#F3F6F8]"
                />
                {fieldErrors.reason && (
                  <p id="refund-reason-error" role="alert" className="text-xs text-rose-700 mt-1">
                    {fieldErrors.reason}
                  </p>
                )}
              </div>

              {/* Pre-posting effect preview */}
              <div
                data-testid="refund-effect-preview"
                className="p-3 rounded-[9px] bg-[#F9FBFC] border border-[#E1E5DF] text-sm space-y-1.5"
              >
                <p className="font-bold text-[#182E2A]">معاينة الأثر قبل الترحيل</p>
                <p className="text-[#586B65] leading-relaxed">{preview.effectSummaryAr}</p>
                {parsedAmountPiastres !== null && (
                  <div className="space-y-1.5 pt-1 border-t border-[#E8F2ED] text-xs">
                    {parsedAmountPiastres > BigInt(effectiveLimitPiastres) && (
                      <p role="alert" className="text-rose-700 font-semibold">
                        تنبيه: المبلغ المدخل يتجاوز المتاح للاسترداد (<EgpAmount piastres={effectiveLimitPiastres} />).
                      </p>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <span className="text-[#586B65]">صرف نقدي فعلي (خروج نقدية): </span>
                        <span className="font-bold text-rose-800">
                          <EgpAmount piastres={(-parsedAmountPiastres).toString()} />
                        </span>
                      </div>
                      <div>
                        <span className="text-[#586B65]">
                          {(() => {
                            if (activePreviewLine?.accountType === 'FEE_RECEIVABLE') {
                              return 'إعادة فتح مديونية الأتعاب: ';
                            }
                            if (activePreviewLine?.accountType === 'EXPENSE_RECEIVABLE') {
                              return 'إعادة فتح مديونية المصروف: ';
                            }
                            if (activePreviewLine?.accountType === 'CLIENT_ADVANCE') {
                              return 'تخفيض رصيد الدفعة المقدمة: ';
                            }
                            return preview.originalKind === 'FEE_PAYMENT'
                              ? 'إعادة فتح مديونية الأتعاب: '
                              : preview.originalKind === 'EXPENSE_REIMBURSEMENT'
                                ? 'إعادة فتح مديونية المصروف: '
                                : 'تخفيض رصيد الدفعة المقدمة: ';
                          })()}
                        </span>
                        <span className="font-bold text-[#182E2A]">
                          <EgpAmount piastres={parsedAmountPiastres.toString()} />
                        </span>
                      </div>
                    </div>
                    {parsedAmountPiastres <= BigInt(effectiveLimitPiastres) && (
                      <div className="text-[#586B65]">
                        المتبقي القابل للاسترداد بعد العملية:{' '}
                        <span className="font-semibold text-[#182E2A]">
                          <EgpAmount piastres={effectiveLimitPiastres} /> ←{' '}
                          <EgpAmount
                            piastres={(BigInt(effectiveLimitPiastres) - parsedAmountPiastres).toString()}
                          />
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {submitError && (
                <div
                  ref={submitErrorRef}
                  tabIndex={-1}
                  role="alert"
                  data-testid="refund-submit-error"
                  className="p-3 rounded-[9px] bg-rose-50 border border-rose-200 text-rose-900 text-sm space-y-2 focus:outline-none"
                >
                  <p>{submitError}</p>
                  {sessionExpired && (
                    <NextLink
                      href="/login"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center px-3 py-2 rounded-[9px] bg-[#15594B] text-white text-xs font-bold hover:bg-[#0E4338] min-h-[44px]"
                    >
                      تسجيل الدخول في نافذة جديدة
                    </NextLink>
                  )}
                </div>
              )}

              {confirmDiscardFrozen && frozenPayload !== null && (
                <div
                  role="alert"
                  className="p-3 rounded-[9px] bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2"
                >
                  <p className="font-bold">
                    تنبيه: قد يكون هذا الرد الفعلي قد سُجّل أثناء انقطاع الاتصال. أعد المحاولة بنفس الطلب أولاً، وتحقق من السجل المالي قبل إلغاء المحاولة وبدء طلب جديد.
                  </p>
                  <div className="flex flex-wrap gap-2 justify-end">
                    <button
                      type="button"
                      onClick={() => setConfirmDiscardFrozen(false)}
                      className="px-3 py-1.5 bg-white border border-amber-300 text-amber-950 rounded-[9px] font-semibold min-h-[44px]"
                    >
                      الاحتفاظ بالطلب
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
                      إغلاق النافذة وإلغاء الطلب
                    </button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-[#E8F2ED]">
                {frozenPayload !== null && !confirmDiscardFrozen && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setConfirmDiscardFrozen(true)}
                    className="px-3 py-2 text-xs font-semibold text-[#182E2A] border border-[#E1E5DF] rounded-[9px] min-h-[44px] hover:bg-[#F9FBFC] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] disabled:opacity-50"
                  >
                    إلغاء المحاولة وتعديل البيانات
                  </button>
                )}
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleRequestClose}
                  className="px-4 py-2 text-sm font-medium text-[#586B65] border border-[#E1E5DF] rounded-[9px] min-h-[44px] hover:bg-[#F9FBFC] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] disabled:opacity-50"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  data-testid="submit-refund-button"
                  disabled={!canSubmit}
                  aria-busy={isSubmitting}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-bold text-white bg-[#15594B] hover:bg-[#0E4338] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] disabled:opacity-50"
                >
                  {frozenPayload ? (
                    <>
                      <IconRefresh className="w-4 h-4" />
                      <span>{isSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة بنفس الطلب'}</span>
                    </>
                  ) : (
                    <>
                      <IconCheck className="w-4 h-4" />
                      <span>{isSubmitting ? 'جارٍ الترحيل...' : 'اعتماد وترحيل الرد الفعلي'}</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </>
      ) : null}
    </AccessibleDialog>
  );
}
