'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import NextLink from 'next/link';
import type {
  FeeChargeDTO,
  MatterFinanceSummaryDTO,
  PostFeeAdjustmentInput,
  PostNonReceiptTransactionResult,
  TransactionDTO,
} from '@/modules/finance/finance-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import {
  formatEgpPiastres,
  parseEgpToPiastres,
  piastresToEgpDecimalString,
} from '@/lib/egp-money';
import {
  isAuthErrorResponse,
  isUncertainMutationOutcome,
} from '@/components/productivity/productivity-ui-types';
import { IconCheck, IconRefresh, IconWarning } from '@/components/stitch-icons';

function createClientIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `adj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function EgpReadOnly({ piastres }: { piastres: string }) {
  return (
    <>
      <bdi dir="ltr">{formatEgpPiastres(piastres, { includeCurrency: false })}</bdi>{' '}
      <span>ج.م.</span>
    </>
  );
}

export interface FeeAdjustmentSectionProps {
  matterSummary: MatterFinanceSummaryDTO;
  canWriteFinance: boolean;
  initialTodayDate?: string;
  headingLevel?: 'h2' | 'h3';
  onSuccess: (result: PostNonReceiptTransactionResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}

export function FeeAdjustmentSection({
  matterSummary,
  canWriteFinance,
  initialTodayDate,
  headingLevel = 'h3',
  onSuccess,
  onDirtyChange,
  onPendingChange,
}: FeeAdjustmentSectionProps) {
  const SectionHeading = headingLevel;
  const [adjustmentType, setAdjustmentType] = useState<'FEE_REDUCTION' | 'RECLASSIFY_FEE_TO_ADVANCE'>(
    'FEE_REDUCTION'
  );
  const [selectedReductionKey, setSelectedReductionKey] = useState('');
  const [selectedFeeLineKey, setSelectedFeeLineKey] = useState('');
  const [amountEgp, setAmountEgp] = useState('');
  const [transactionDate, setTransactionDate] = useState(
    () => initialTodayDate || getCairoTodayDateString()
  );
  const [reason, setReason] = useState('');
  const [explicitReviewConfirmed, setExplicitReviewConfirmed] = useState(false);

  const [errorMessage, setErrorMessageRaw] = useState<string | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const setErrorMessage = (msg: string | null) => {
    setErrorMessageRaw(msg);
    if (msg) setErrorSeq((s) => s + 1);
  };
  const [sessionExpired, setSessionExpired] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [frozenPayload, setFrozenPayload] = useState<PostFeeAdjustmentInput | null>(null);
  const [confirmDiscardFrozen, setConfirmDiscardFrozen] = useState(false);
  const submittingRef = useRef(false);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);

  const openCharges: FeeChargeDTO[] = useMemo(
    () => matterSummary.charges.filter((c) => BigInt(c.remainingPiastres) > 0n),
    [matterSummary.charges]
  );

  const reducibleTargets = useMemo(() => {
    const chargeItems = openCharges.map((c) => ({
      key: `charge:${c.id}`,
      kind: 'CHARGE' as const,
      id: c.id,
      clientMatterPartyId: c.clientMatterPartyId,
      description: c.description,
      remainingPiastres: c.remainingPiastres,
    }));
    const openingItems = matterSummary.openingReceivableLines
      .filter((l) => l.accountType === 'FEE_RECEIVABLE' && BigInt(l.remainingPiastres) > 0n)
      .map((l) => ({
        key: `opening:${l.lineId}`,
        kind: 'OPENING' as const,
        id: l.lineId,
        clientMatterPartyId: l.clientMatterPartyId,
        description: `رصيد افتتاحي — ${l.description}`,
        remainingPiastres: l.remainingPiastres,
      }));
    return [...chargeItems, ...openingItems];
  }, [openCharges, matterSummary.openingReceivableLines]);

  const eligibleFeeLines = useMemo(() => {
    const items: Array<{
      key: string;
      tx: TransactionDTO;
      lineId: string;
      clientMatterPartyId: string;
      clientName: string | null;
      availablePiastres: string;
    }> = [];
    for (const tx of matterSummary.transactions) {
      if (
        tx.status !== 'POSTED' ||
        tx.isReversed ||
        (tx.kind !== 'FEE_PAYMENT' && tx.kind !== 'MIXED_RECEIPT') ||
        BigInt(tx.refundableRemainingPiastres) <= 0n
      ) {
        continue;
      }
      const txRem = BigInt(tx.refundableRemainingPiastres);
      for (const l of tx.lines) {
        if (
          l.accountType === 'FEE_RECEIVABLE' &&
          l.side === 'CREDIT' &&
          l.matterId === matterSummary.matterId &&
          l.clientMatterPartyId
        ) {
          const lineRem =
            l.reclassifiableRemainingPiastres !== undefined
              ? BigInt(l.reclassifiableRemainingPiastres)
              : BigInt(l.amountPiastres);
          const cap = lineRem < txRem ? lineRem : txRem;
          if (cap <= 0n) continue;
          const clientMatch = matterSummary.clients.find(
            (c) => c.clientMatterPartyId === l.clientMatterPartyId
          );
          items.push({
            key: `${tx.id}:${l.id}`,
            tx,
            lineId: l.id,
            clientMatterPartyId: l.clientMatterPartyId,
            clientName: clientMatch?.partyName ?? null,
            availablePiastres: cap.toString(),
          });
        }
      }
    }
    return items;
  }, [matterSummary.transactions, matterSummary.matterId, matterSummary.clients]);

  useEffect(() => {
    const dirty = Boolean(amountEgp.trim() || reason.trim() || frozenPayload !== null);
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

  useEffect(() => {
    if (errorMessage && errorSeq > 0) {
      errorAlertRef.current?.focus();
    }
  }, [errorMessage, errorSeq]);

  const selectedReductionTarget =
    reducibleTargets.find((t) => t.key === selectedReductionKey) ?? reducibleTargets[0] ?? null;
  const selectedFeeLine =
    eligibleFeeLines.find((e) => e.key === selectedFeeLineKey) ?? eligibleFeeLines[0] ?? null;
  const effectiveReductionKey = selectedReductionTarget?.key ?? '';
  const effectiveFeeLineKey = selectedFeeLine?.key ?? '';

  const parsedAmountPiastres = useMemo(() => {
    if (!amountEgp.trim()) return null;
    try {
      const p = parseEgpToPiastres(amountEgp);
      return p > 0n ? p : null;
    } catch {
      return null;
    }
  }, [amountEgp]);

  if (!canWriteFinance || matterSummary.matterArchived) {
    return null;
  }

  const executeAdjustment = async (payload: PostFeeAdjustmentInput) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);
    setSessionExpired(false);
    setSuccessMessage(null);

    try {
      const res = await fetch('/api/finance/transactions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

      type ApiResp =
        | { success: true; data: PostNonReceiptTransactionResult }
        | { success: false; error?: string; code?: string };
      let body: ApiResp | null = null;
      try {
        body = (await res.json()) as ApiResp;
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
          setErrorMessage('انتهت صلاحية الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة بنفس المفتاح.');
          return;
        }
        if (res.status >= 500 || isUncertainMutationOutcome(errCode)) {
          setFrozenPayload(payload);
          setErrorMessage(
            'انتهت مهلة الاتصال أو لم يصل تأكيد من الخادم. تم حفظ مفتاح منع التكرار للمحاولة الآمنة بنفس البيانات.'
          );
          return;
        }
        setFrozenPayload(null);
        setErrorMessage(
          (body && !body.success && body.error) || 'تعذر ترحيل تسوية الأتعاب غير النقدية.'
        );
        return;
      }

      if (!body.success) {
        setFrozenPayload(null);
        setErrorMessage(body.error || 'تعذر ترحيل تسوية الأتعاب غير النقدية.');
        return;
      }

      setFrozenPayload(null);
      setAmountEgp('');
      setReason('');
      setExplicitReviewConfirmed(false);
      setSuccessMessage(
        payload.adjustmentType === 'FEE_REDUCTION'
          ? 'تم اعتماد وترحيل تخفيض الأتعاب غير النقدي بنجاح دون تغيير في النقدية.'
          : 'تمت إعادة التصنيف غير النقدية إلى الدفعة المقدمة بنجاح دون تغيير في النقدية.'
      );
      onDirtyChange?.(false);
      onPendingChange?.(false);
      onSuccess(body.data);
    } catch {
      setFrozenPayload(payload);
      setErrorMessage(
        'انقطع الاتصال بالخادم أثناء ترحيل التسوية. يمكنك إعادة المحاولة بأمان بنفس مفتاح منع التكرار.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (frozenPayload) {
      void executeAdjustment(frozenPayload);
      return;
    }

    if (parsedAmountPiastres === null) {
      setErrorMessage('يرجى إدخال مبلغ صحيح أكبر من صفر.');
      return;
    }
    const trimmedDate = transactionDate.trim();
    if (!trimmedDate) {
      setErrorMessage('يجب تحديد تاريخ التسوية.');
      return;
    }
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setErrorMessage('يجب إدخال سبب واضح للتسوية غير النقدية.');
      return;
    }

    if (adjustmentType === 'FEE_REDUCTION') {
      if (!selectedReductionTarget) {
        setErrorMessage('لا يوجد بند أتعاب مستحق متاح للتخفيض.');
        return;
      }
      if (parsedAmountPiastres > BigInt(selectedReductionTarget.remainingPiastres)) {
        setErrorMessage(
          `مبلغ التخفيض يتجاوز الرصيد المتبقي على البند (${formatEgpPiastres(selectedReductionTarget.remainingPiastres)}).`
        );
        return;
      }
      const payload: PostFeeAdjustmentInput = {
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId: matterSummary.matterId,
        clientMatterPartyId: selectedReductionTarget.clientMatterPartyId,
        ...(selectedReductionTarget.kind === 'CHARGE'
          ? { feeChargeId: selectedReductionTarget.id }
          : { openingReceivableLineId: selectedReductionTarget.id }),
        transactionDate: trimmedDate,
        totalAmountPiastres: parsedAmountPiastres.toString(),
        reason: trimmedReason,
        idempotencyKey: createClientIdempotencyKey(),
      };
      void executeAdjustment(payload);
      return;
    }

    if (!selectedFeeLine) {
      setErrorMessage('لا توجد دفعة تحصيل أتعاب متاحة لإعادة التصنيف.');
      return;
    }
    if (parsedAmountPiastres > BigInt(selectedFeeLine.availablePiastres)) {
      setErrorMessage(
        `مبلغ إعادة التصنيف يتجاوز المتاح في البند المحدد (${formatEgpPiastres(selectedFeeLine.availablePiastres)}).`
      );
      return;
    }
    if (!explicitReviewConfirmed) {
      setErrorMessage('يجب تأكيد المراجعة الصريحة قبل ترحيل إعادة التصنيف غير النقدية.');
      return;
    }

    const payload: PostFeeAdjustmentInput = {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
      matterId: matterSummary.matterId,
      clientMatterPartyId: selectedFeeLine.clientMatterPartyId,
      sourceTransactionId: selectedFeeLine.tx.id,
      transactionDate: transactionDate.trim() || getCairoTodayDateString(),
      totalAmountPiastres: parsedAmountPiastres.toString(),
      reason: trimmedReason,
      explicitReviewConfirmed: true,
      idempotencyKey: createClientIdempotencyKey(),
    };
    void executeAdjustment(payload);
  };

  return (
    <section
      data-testid="fee-adjustment-section"
      aria-labelledby="fee-adjustment-section-title"
      className="bg-white rounded-[6px] border border-[#D5DFE3] p-4 sm:p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E8EEF1]">
        <div>
          <SectionHeading id="fee-adjustment-section-title" className="text-base font-bold text-[#172A35]">
            تسوية أتعاب أو إعادة تصنيف (قيد غير نقدي)
          </SectionHeading>
          <p className="text-xs text-[#4D606A]">
            تخفيض أتعاب مستحقة أو إعادة تصنيف مبالغ محصلة إلى دفعة مقدمة — لا يترتب عليه أي صرف أو تحصيل نقدي.
          </p>
        </div>
        <div
          role="group"
          aria-label="نوع تسوية الأتعاب"
          className="flex items-center gap-1.5 bg-[#F4F7F9] p-1 rounded-[6px] border border-[#E8EEF1]"
        >
          <button
            type="button"
            data-testid="adjustment-tab-reduction"
            aria-pressed={adjustmentType === 'FEE_REDUCTION'}
            disabled={isSubmitting || frozenPayload !== null}
            onClick={() => {
              setAdjustmentType('FEE_REDUCTION');
              setAmountEgp('');
              setReason('');
              setExplicitReviewConfirmed(false);
              setFrozenPayload(null);
              setErrorMessage(null);
              setSessionExpired(false);
              setSuccessMessage(null);
            }}
            className={`px-3 py-1.5 text-xs font-semibold rounded-[4px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] ${
              adjustmentType === 'FEE_REDUCTION'
                ? 'bg-[#14566B] text-white'
                : 'text-[#4D606A] hover:text-[#172A35]'
            }`}
          >
            تخفيض أتعاب
          </button>
          <button
            type="button"
            data-testid="adjustment-tab-reclassify"
            aria-pressed={adjustmentType === 'RECLASSIFY_FEE_TO_ADVANCE'}
            disabled={isSubmitting || frozenPayload !== null}
            onClick={() => {
              setAdjustmentType('RECLASSIFY_FEE_TO_ADVANCE');
              setAmountEgp('');
              setReason('');
              setExplicitReviewConfirmed(false);
              setFrozenPayload(null);
              setErrorMessage(null);
              setSessionExpired(false);
              setSuccessMessage(null);
            }}
            className={`px-3 py-1.5 text-xs font-semibold rounded-[4px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] ${
              adjustmentType === 'RECLASSIFY_FEE_TO_ADVANCE'
                ? 'bg-[#14566B] text-white'
                : 'text-[#4D606A] hover:text-[#172A35]'
            }`}
          >
            إعادة تصنيف إلى دفعة مقدمة
          </button>
        </div>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        {errorMessage && (
          <div
            ref={errorAlertRef}
            tabIndex={-1}
            role="alert"
            data-testid="adj-error-alert"
            className="p-3 rounded-[6px] bg-rose-50 border border-rose-200 text-rose-900 text-sm space-y-2 focus:outline-none"
          >
            <p>{errorMessage}</p>
            {sessionExpired && (
              <NextLink
                href="/login"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center px-3 py-2 rounded-[6px] bg-[#14566B] text-white text-xs font-bold hover:bg-[#0F4354] min-h-[44px]"
              >
                تسجيل الدخول في نافذة جديدة
              </NextLink>
            )}
          </div>
        )}

        {successMessage && (
          <div
            role="status"
            data-testid="adj-success-alert"
            className="p-3 rounded-[6px] bg-emerald-50 border border-emerald-200 text-emerald-900 text-sm"
          >
            {successMessage}
          </div>
        )}
        {adjustmentType === 'FEE_REDUCTION' ? (
          reducibleTargets.length === 0 ? (
            <p className="text-sm text-[#4D606A] p-3 rounded-[6px] bg-[#F9FBFC] border border-[#E8EEF1]">
              لا توجد بنود أتعاب مفتوحة قابلة للتخفيض في هذا الملف حالياً.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="adj-fee-charge"
                  className="block text-sm font-semibold text-[#172A35] mb-1"
                >
                  بند الأتعاب المستحق <span className="text-rose-700">*</span>
                </label>
                <select
                  id="adj-fee-charge"
                  data-testid="adj-fee-charge-select"
                  disabled={isSubmitting || frozenPayload !== null}
                  value={effectiveReductionKey}
                  onChange={(e) => setSelectedReductionKey(e.target.value)}
                  className="w-full px-3 py-2 text-base sm:text-sm border border-[#D5DFE3] rounded-[6px] bg-white text-[#172A35] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:bg-[#F3F6F8]"
                >
                  {reducibleTargets.map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.description} — المتبقي: {formatEgpPiastres(t.remainingPiastres)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="adj-amount-egp"
                  className="block text-sm font-semibold text-[#172A35] mb-1"
                >
                  مبلغ التخفيض (جنيه مصري) <span className="text-rose-700">*</span>
                </label>
                <div className="flex gap-2">
                  <input
                    id="adj-amount-egp"
                    data-testid="adj-amount-input"
                    type="text"
                    inputMode="decimal"
                    dir="ltr"
                    disabled={isSubmitting || frozenPayload !== null}
                    value={amountEgp}
                    onChange={(e) => setAmountEgp(e.target.value)}
                    placeholder="500"
                    className="w-full px-3 py-2 text-base sm:text-sm border border-[#D5DFE3] rounded-[6px] bg-white text-[#172A35] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:bg-[#F3F6F8]"
                  />
                  {selectedReductionTarget && (
                    <button
                      type="button"
                      disabled={isSubmitting || frozenPayload !== null}
                      onClick={() =>
                        setAmountEgp(
                          piastresToEgpDecimalString(selectedReductionTarget.remainingPiastres)
                        )
                      }
                      className="px-2.5 py-2 text-xs font-semibold text-[#14566B] border border-[#D5DFE3] rounded-[6px] whitespace-nowrap min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:opacity-50"
                    >
                      كامل المتبقي
                    </button>
                  )}
                </div>
              </div>
            </div>
          )
        ) : eligibleFeeLines.length === 0 ? (
          <p className="text-sm text-[#4D606A] p-3 rounded-[6px] bg-[#F9FBFC] border border-[#E8EEF1]">
            لا توجد دفعات تحصيل أتعاب مؤهلة لإعادة التصنيف في هذا الملف.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="adj-source-tx"
                  className="block text-sm font-semibold text-[#172A35] mb-1"
                >
                  معاملة التحصيل الأصلية <span className="text-rose-700">*</span>
                </label>
                <select
                  id="adj-source-tx"
                  data-testid="adj-source-tx-select"
                  disabled={isSubmitting || frozenPayload !== null}
                  value={effectiveFeeLineKey}
                  onChange={(e) => setSelectedFeeLineKey(e.target.value)}
                  className="w-full px-3 py-2 text-base sm:text-sm border border-[#D5DFE3] rounded-[6px] bg-white text-[#172A35] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:bg-[#F3F6F8]"
                >
                  {eligibleFeeLines.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.tx.receiptNumber ? `${item.tx.receiptNumber} — ` : ''}
                      {item.clientName ? `${item.clientName} — ` : ''}
                      {item.tx.description} (المتاح: {formatEgpPiastres(item.availablePiastres)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="adj-amount-egp"
                  className="block text-sm font-semibold text-[#172A35] mb-1"
                >
                  المبلغ المعاد تصنيفه (جنيه مصري) <span className="text-rose-700">*</span>
                </label>
                <input
                  id="adj-amount-egp"
                  data-testid="adj-amount-input"
                  type="text"
                  inputMode="decimal"
                  dir="ltr"
                  disabled={isSubmitting || frozenPayload !== null}
                  value={amountEgp}
                  onChange={(e) => setAmountEgp(e.target.value)}
                  placeholder="1000"
                  className="w-full px-3 py-2 text-base sm:text-sm border border-[#D5DFE3] rounded-[6px] bg-white text-[#172A35] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:bg-[#F3F6F8]"
                />
              </div>
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-[6px] bg-amber-50 border border-amber-200 text-sm text-amber-950 cursor-pointer">
              <input
                type="checkbox"
                data-testid="adj-explicit-review-checkbox"
                checked={explicitReviewConfirmed}
                disabled={isSubmitting || frozenPayload !== null}
                onChange={(e) => setExplicitReviewConfirmed(e.target.checked)}
                className="mt-1 h-4 w-4 accent-[#14566B]"
              />
              <span>
                أقرّ بمراجعة أثر إعادة التصنيف غير النقدية: سيزداد رصيد الدفعة المقدمة للموكل وتُعاد فتح مديونية الأتعاب المقابلة دون أي حركة نقدية في الخزينة.
              </span>
            </label>
          </div>
        )}

        {(adjustmentType === 'FEE_REDUCTION' ? reducibleTargets.length > 0 : eligibleFeeLines.length > 0) && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label
                  htmlFor="adj-date"
                  className="block text-sm font-semibold text-[#172A35] mb-1"
                >
                  تاريخ التسوية <span className="text-rose-700">*</span>
                </label>
                <input
                  id="adj-date"
                  data-testid="adj-date-input"
                  type="date"
                  dir="ltr"
                  disabled={isSubmitting || frozenPayload !== null}
                  value={transactionDate}
                  onChange={(e) => setTransactionDate(e.target.value)}
                  className="w-full px-3 py-2 text-base sm:text-sm border border-[#D5DFE3] rounded-[6px] bg-white text-[#172A35] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:bg-[#F3F6F8]"
                />
              </div>
              <div className="sm:col-span-2">
                <label
                  htmlFor="adj-reason"
                  className="block text-sm font-semibold text-[#172A35] mb-1"
                >
                  سبب التسوية غير النقدية <span className="text-rose-700">*</span>
                </label>
                <input
                  id="adj-reason"
                  data-testid="adj-reason-input"
                  type="text"
                  maxLength={500}
                  disabled={isSubmitting || frozenPayload !== null}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="مثال: خصم ودي معتمد من المحامي..."
                  className="w-full px-3 py-2 text-base sm:text-sm border border-[#D5DFE3] rounded-[6px] bg-white text-[#172A35] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B] disabled:bg-[#F3F6F8]"
                />
              </div>
            </div>

            <div
              data-testid="adj-effect-preview"
              className="p-3 rounded-[6px] bg-[#F9FBFC] border border-[#E8EEF1] text-xs space-y-1"
            >
              <p className="font-bold text-[#172A35] flex items-center gap-1.5">
                <IconWarning className="w-4 h-4 shrink-0 text-[#14566B]" />
                <span>
                  معاينة الأثر الدفتري (قيد غير نقدي — أثر النقدية ={' '}
                  <bdi dir="ltr">{formatEgpPiastres('0', { includeCurrency: false })}</bdi>{' '}
                  <span>ج.م.</span>)
                </span>
              </p>
              {parsedAmountPiastres !== null ? (
                adjustmentType === 'FEE_REDUCTION' ? (
                  <p className="text-[#4D606A]">
                    سيتم تخفيض الأتعاب المستحقة بمقدار{' '}
                    <strong className="text-[#172A35]">
                      <EgpReadOnly piastres={parsedAmountPiastres.toString()} />
                    </strong>{' '}
                    مع بقاء إجمالي النقدية المحصلة دون أي تغيير.
                  </p>
                ) : (
                  <p className="text-[#4D606A]">
                    سيتم نقل{' '}
                    <strong className="text-[#172A35]">
                      <EgpReadOnly piastres={parsedAmountPiastres.toString()} />
                    </strong>{' '}
                    من تحصيلات الأتعاب إلى رصيد الدفعة المقدمة وإعادة فتح مديونية الأتعاب بنفس المبلغ مع بقاء إجمالي النقدية دون تغيير.
                  </p>
                )
              ) : (
                <p className="text-[#4D606A]">أدخل المبلغ لمعاينة الأثر الدفتري قبل الترحيل.</p>
              )}
            </div>

            {confirmDiscardFrozen && frozenPayload !== null && (
              <div
                role="alert"
                className="p-3 rounded-[6px] bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2"
              >
                <p className="font-bold">
                  تنبيه: قد يكون الخادم قد سجّل هذه التسوية أثناء انقطاع الاتصال. تحقق من السجل المالي قبل إلغاء المحاولة وإصدار مفتاح جديد.
                </p>
                <div className="flex flex-wrap gap-2 justify-end">
                  <button
                    type="button"
                    onClick={() => setConfirmDiscardFrozen(false)}
                    className="px-3 py-1.5 bg-white border border-amber-300 text-amber-950 rounded-[6px] font-semibold min-h-[44px]"
                  >
                    الاحتفاظ بالمفتاح
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFrozenPayload(null);
                      setConfirmDiscardFrozen(false);
                      setErrorMessage(null);
                      setSessionExpired(false);
                    }}
                    className="px-3 py-1.5 bg-amber-800 text-white rounded-[6px] font-bold min-h-[44px]"
                  >
                    تأكيد إلغاء المحاولة
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              {frozenPayload !== null && !confirmDiscardFrozen && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setConfirmDiscardFrozen(true)}
                  className="px-3 py-2 text-xs font-semibold text-[#172A35] border border-[#D5DFE3] rounded-[6px] min-h-[44px] hover:bg-[#F9FBFC] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#14566B]"
                >
                  إلغاء المحاولة وتعديل البيانات
                </button>
              )}
              <button
                type="submit"
                data-testid="submit-fee-adjustment-button"
                disabled={isSubmitting}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-bold text-white bg-[#14566B] hover:bg-[#0F4354] rounded-[6px] min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#14566B]"
              >
                {frozenPayload ? (
                  <>
                    <IconRefresh className="w-4 h-4" />
                    <span>إعادة المحاولة بنفس المفتاح</span>
                  </>
                ) : (
                  <>
                    <IconCheck className="w-4 h-4" />
                    <span>{isSubmitting ? 'جارٍ الترحيل...' : 'ترحيل التسوية غير النقدية'}</span>
                  </>
                )}
              </button>
            </div>
          </>
        )}

      </form>
    </section>
  );
}
