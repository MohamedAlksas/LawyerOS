'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ExpenseCategory,
  PaymentMethod,
  formatEgpPiastres,
  parseEgpToPiastres,
  type ExpenseDTO,
  type FinanceOverviewDTO,
  type PostTransactionResult,
} from '@/modules/finance/finance-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';

const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategory, string> = {
  COURT_FEES: 'رسوم قضائية ومحاكم',
  BAILIFF_FEES: 'رسوم محضرين وإعلانات',
  EXPERT_FEES: 'أمانات خبراء',
  PHOTOCOPY_PRINTING: 'تصوير وطباعة مستندات',
  CERTIFICATES_EXTRACTS: 'شهادات ومستخرجات رسمية',
  TRANSPORTATION: 'انتقالات خاصة بالقضية',
  PUBLICATION_FEES: 'رسوم نشر وإعلانات رسمية',
  TRANSLATION_FEES: 'ترجمة مستندات القضية',
  OTHER_MATTER_EXPENSE: 'مصروف قضائي آخر',
};

const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'نقدي (خزينة المكتب)',
  BANK_TRANSFER: 'تحويل بنكي',
  INSTAPAY: 'إنستاباي (InstaPay)',
  CHEQUE: 'شيك',
  WALLET: 'محفظة إلكترونية',
  OTHER: 'وسيلة أخرى',
};

function EgpAmount({ piastres, className = '' }: { piastres: string | bigint; className?: string }) {
  return (
    <bdi dir="ltr" className={`inline-block font-mono tabular-nums ${className}`}>
      {formatEgpPiastres(piastres)}
    </bdi>
  );
}

function tryParseEgpSafe(raw: string): bigint | null {
  try {
    if (!raw.trim()) return null;
    return parseEgpToPiastres(raw);
  } catch {
    return null;
  }
}

type ActiveFormTab = 'expense' | 'advance_receipt' | 'reimburse' | 'advance_to_fee' | null;

interface ExpensesAdvancesSectionProps {
  overview: FinanceOverviewDTO;
  selectedMatterId: string;
  canWriteFinance: boolean;
  effectiveReadOnly: boolean;
  headingLevel?: 'h2' | 'h3';
  onTransactionPosted: (result: PostTransactionResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function ExpensesAdvancesSection({
  overview,
  selectedMatterId,
  canWriteFinance,
  effectiveReadOnly,
  headingLevel = 'h2',
  onTransactionPosted,
  onDirtyChange,
}: ExpensesAdvancesSectionProps) {
  const SectionHeading = headingLevel;
  const summary = overview.selectedMatterSummary;
  const selectedMatter = useMemo(
    () => overview.selectableMatters.find((m) => m.matterId === selectedMatterId) ?? null,
    [overview.selectableMatters, selectedMatterId]
  );
  const clients = useMemo(
    () => selectedMatter?.clients ?? summary?.clients ?? [],
    [selectedMatter?.clients, summary?.clients]
  );

  const [activeTab, setActiveTab] = useState<ActiveFormTab>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusSuccess, setStatusSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [frozenPayload, setFrozenPayload] = useState<Record<string, unknown> | null>(null);

  const defaultClientId = clients[0]?.clientMatterPartyId ?? '';
  const todayStr = useMemo(() => getCairoTodayDateString(), []);

  // Expense form state
  const [expClientIdState, setExpClientId] = useState(defaultClientId);
  const expClientId = clients.some((c) => c.clientMatterPartyId === expClientIdState)
    ? expClientIdState
    : defaultClientId;
  const [expFundingChoice, setExpFundingChoice] = useState<'LAWYER' | 'CLIENT_ADVANCE' | 'MIXED'>('LAWYER');
  const [expCategory, setExpCategory] = useState<ExpenseCategory>('COURT_FEES');
  const [expDate, setExpDate] = useState(todayStr);
  const [expPaymentMethod, setExpPaymentMethod] = useState<PaymentMethod>('CASH');
  const [expAmountEgp, setExpAmountEgp] = useState('');
  const [expAdvancePartEgp, setExpAdvancePartEgp] = useState('');
  const [expLawyerPartEgp, setExpLawyerPartEgp] = useState('');
  const [expDescription, setExpDescription] = useState('');
  const [expProceedingId, setExpProceedingId] = useState('');
  const [expEvidenceDocId, setExpEvidenceDocId] = useState('');
  const [expReference, setExpReference] = useState('');

  // Advance receipt form state
  const [advClientIdState, setAdvClientId] = useState(defaultClientId);
  const advClientId = clients.some((c) => c.clientMatterPartyId === advClientIdState)
    ? advClientIdState
    : defaultClientId;
  const [advDate, setAdvDate] = useState(todayStr);
  const [advPaymentMethod, setAdvPaymentMethod] = useState<PaymentMethod>('CASH');
  const [advAmountEgp, setAdvAmountEgp] = useState('');
  const [advReference, setAdvReference] = useState('');
  const [advDescription, setAdvDescription] = useState('');

  // Reimbursement form state
  const [reimbClientIdState, setReimbClientId] = useState(defaultClientId);
  const reimbClientId = clients.some((c) => c.clientMatterPartyId === reimbClientIdState)
    ? reimbClientIdState
    : defaultClientId;
  const [reimbDate, setReimbDate] = useState(todayStr);
  const [reimbPaymentMethod, setReimbPaymentMethod] = useState<PaymentMethod>('CASH');
  const [reimbAmountEgp, setReimbAmountEgp] = useState('');
  const [reimbReference, setReimbReference] = useState('');
  const [reimbDescription, setReimbDescription] = useState('');
  const [reimbAllocInputs, setReimbAllocInputs] = useState<Record<string, string>>({});

  // Advance-to-fee form state
  const [atfClientIdState, setAtfClientId] = useState(defaultClientId);
  const atfClientId = clients.some((c) => c.clientMatterPartyId === atfClientIdState)
    ? atfClientIdState
    : defaultClientId;
  const [atfDate, setAtfDate] = useState(todayStr);
  const [atfAmountEgp, setAtfAmountEgp] = useState('');
  const [atfReason, setAtfReason] = useState('');
  const [atfConfirmed, setAtfConfirmed] = useState(false);
  const [atfAllocInputs, setAtfAllocInputs] = useState<Record<string, string>>({});

  useEffect(() => {
    const dirty = Boolean(
      frozenPayload ||
        (activeTab === 'expense' && (expAmountEgp || expDescription || expAdvancePartEgp || expLawyerPartEgp)) ||
        (activeTab === 'advance_receipt' && (advAmountEgp || advDescription)) ||
        (activeTab === 'reimburse' && (reimbAmountEgp || reimbDescription)) ||
        (activeTab === 'advance_to_fee' && (atfAmountEgp || atfReason))
    );
    onDirtyChange?.(dirty);
  }, [
    activeTab,
    frozenPayload,
    expAmountEgp,
    expDescription,
    expAdvancePartEgp,
    expLawyerPartEgp,
    advAmountEgp,
    advDescription,
    reimbAmountEgp,
    reimbDescription,
    atfAmountEgp,
    atfReason,
    onDirtyChange,
  ]);

  const expensesList: ExpenseDTO[] = summary?.expenses ?? overview.expenses ?? [];
  const openReimbursableExpenses = useMemo(() => {
    const list = summary?.openReimbursableExpenses ?? overview.openReimbursableExpenses ?? [];
    if (!reimbClientId) return list;
    return list.filter((e) => e.clientMatterPartyId === reimbClientId);
  }, [summary?.openReimbursableExpenses, overview.openReimbursableExpenses, reimbClientId]);

  const openFeeChargesForAtf = useMemo(() => {
    const list = overview.openCharges ?? [];
    if (!atfClientId) return list;
    return list.filter((c) => c.clientMatterPartyId === atfClientId);
  }, [overview.openCharges, atfClientId]);

  const baseFeesDue = BigInt(overview.totals.feesDuePiastres);
  const baseExpensesDue = BigInt(overview.totals.expensesDuePiastres);
  const baseAdvanceAvail = BigInt(overview.totals.advanceAvailablePiastres);
  const baseCashNet = BigInt(overview.totals.recordedCashNetPiastres);

  const submitFrozenOrNew = async (payload: Record<string, unknown>, successMsg: string) => {
    setStatusError(null);
    setStatusSuccess(null);
    setIsSubmitting(true);
    try {
      const res = await fetch('/api/finance/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        const msg = json?.error ?? 'تعذر ترحيل العملية المالية. يرجى التحقق من البيانات.';
        setStatusError(msg);
        if (res.status >= 500) {
          setFrozenPayload(payload);
        } else {
          setFrozenPayload(null);
        }
        return;
      }

      setFrozenPayload(null);
      setStatusSuccess(successMsg);
      setActiveTab(null);
      setExpAmountEgp('');
      setExpAdvancePartEgp('');
      setExpLawyerPartEgp('');
      setExpDescription('');
      setExpProceedingId('');
      setExpEvidenceDocId('');
      setExpReference('');
      setAdvAmountEgp('');
      setAdvDescription('');
      setAdvReference('');
      setReimbAmountEgp('');
      setReimbDescription('');
      setReimbReference('');
      setReimbAllocInputs({});
      setAtfAmountEgp('');
      setAtfReason('');
      setAtfConfirmed(false);
      setAtfAllocInputs({});
      onTransactionPosted(json.data as PostTransactionResult);
    } catch {
      setFrozenPayload(payload);
      setStatusError(
        'انقطع الاتصال أثناء ترحيل العملية. تم تجميد الطلب بنفس مفتاح منع التكرار — اضغط إعادة المحاولة بأمان دون تكرار القيد.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleExpenseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMatterId || !expClientId) {
      setStatusError('يجب اختيار ملف القضية والموكل أولاً.');
      return;
    }
    const total = tryParseEgpSafe(expAmountEgp);
    if (!total) {
      setStatusError('أدخل مبلغ المصروف الصحيح بالجنيه المصري.');
      return;
    }
    const key = crypto.randomUUID();
    if (expFundingChoice === 'CLIENT_ADVANCE') {
      await submitFrozenOrNew(
        {
          kind: 'ADVANCE_SPEND',
          matterId: selectedMatterId,
          clientMatterPartyId: expClientId,
          ...(expProceedingId ? { proceedingId: expProceedingId } : {}),
          expenseDate: expDate,
          paymentMethod: expPaymentMethod,
          category: expCategory,
          description: expDescription.trim(),
          totalAmountPiastres: total.toString(),
          ...(expEvidenceDocId ? { evidenceDocumentId: expEvidenceDocId } : {}),
          ...(expReference.trim() ? { reference: expReference.trim() } : {}),
          idempotencyKey: key,
        },
        'تم تسجيل الصرف من الدفعة المقدمة للموكل بنجاح.'
      );
      return;
    }

    if (expFundingChoice === 'MIXED') {
      const advPart = tryParseEgpSafe(expAdvancePartEgp);
      const lawPart = tryParseEgpSafe(expLawyerPartEgp);
      if (!advPart || !lawPart || advPart + lawPart !== total) {
        setStatusError('في التمويل المختلط يجب أن يساوي مجموع حصة الدفعة المقدمة وحصة المحامي إجمالي المصروف تماماً.');
        return;
      }
      await submitFrozenOrNew(
        {
          kind: 'REIMBURSABLE_EXPENSE',
          matterId: selectedMatterId,
          clientMatterPartyId: expClientId,
          ...(expProceedingId ? { proceedingId: expProceedingId } : {}),
          expenseDate: expDate,
          paymentMethod: expPaymentMethod,
          category: expCategory,
          description: expDescription.trim(),
          totalAmountPiastres: total.toString(),
          fundingMode: 'MIXED',
          advancePartPiastres: advPart.toString(),
          lawyerPartPiastres: lawPart.toString(),
          ...(expEvidenceDocId ? { evidenceDocumentId: expEvidenceDocId } : {}),
          ...(expReference.trim() ? { reference: expReference.trim() } : {}),
          idempotencyKey: key,
        },
        'تم تسجيل المصروف بالتمويل المختلط بنجاح.'
      );
      return;
    }

    await submitFrozenOrNew(
      {
        kind: 'REIMBURSABLE_EXPENSE',
        matterId: selectedMatterId,
        clientMatterPartyId: expClientId,
        ...(expProceedingId ? { proceedingId: expProceedingId } : {}),
        expenseDate: expDate,
        paymentMethod: expPaymentMethod,
        category: expCategory,
        description: expDescription.trim(),
        totalAmountPiastres: total.toString(),
        fundingMode: 'LAWYER',
        ...(expEvidenceDocId ? { evidenceDocumentId: expEvidenceDocId } : {}),
        ...(expReference.trim() ? { reference: expReference.trim() } : {}),
        idempotencyKey: key,
      },
      'تم تسجيل المصروف المسترد على حساب الموكل بنجاح.'
    );
  };

  const handleAdvanceReceiptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMatterId || !advClientId) {
      setStatusError('يجب اختيار ملف القضية والموكل أولاً.');
      return;
    }
    const total = tryParseEgpSafe(advAmountEgp);
    if (!total) {
      setStatusError('أدخل مبلغ الدفعة المقدمة الصحيح بالجنيه المصري.');
      return;
    }
    await submitFrozenOrNew(
      {
        kind: 'ADVANCE_RECEIPT',
        matterId: selectedMatterId,
        clientMatterPartyId: advClientId,
        transactionDate: advDate,
        paymentMethod: advPaymentMethod,
        totalAmountPiastres: total.toString(),
        ...(advReference.trim() ? { reference: advReference.trim() } : {}),
        ...(advDescription.trim() ? { description: advDescription.trim() } : {}),
        idempotencyKey: crypto.randomUUID(),
      },
      'تم استلام الدفعة المقدمة وإصدار إيصال القبض الإداري بنجاح.'
    );
  };

  const handleReimburseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMatterId || !reimbClientId) {
      setStatusError('يجب اختيار ملف القضية والموكل أولاً.');
      return;
    }
    const total = tryParseEgpSafe(reimbAmountEgp);
    if (!total) {
      setStatusError('أدخل مبلغ الاسترداد الصحيح بالجنيه المصري.');
      return;
    }
    const allocations: Array<{ expenseId: string; amountPiastres: string }> = [];
    for (const exp of openReimbursableExpenses) {
      const raw = reimbAllocInputs[exp.id] ?? '';
      const parsed = tryParseEgpSafe(raw);
      if (parsed && parsed > 0n) {
        allocations.push({ expenseId: exp.id, amountPiastres: parsed.toString() });
      }
    }
    if (allocations.length === 0) {
      setStatusError('حدد مبلغ السداد على مصروف مسترد واحد على الأقل.');
      return;
    }
    await submitFrozenOrNew(
      {
        kind: 'EXPENSE_REIMBURSEMENT',
        matterId: selectedMatterId,
        clientMatterPartyId: reimbClientId,
        transactionDate: reimbDate,
        paymentMethod: reimbPaymentMethod,
        totalAmountPiastres: total.toString(),
        ...(reimbReference.trim() ? { reference: reimbReference.trim() } : {}),
        ...(reimbDescription.trim() ? { description: reimbDescription.trim() } : {}),
        allocations,
        idempotencyKey: crypto.randomUUID(),
      },
      'تم تسجيل استرداد المصاريف وإصدار الإيصال الإداري بنجاح.'
    );
  };

  const handleAdvanceToFeeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMatterId || !atfClientId) {
      setStatusError('يجب اختيار ملف القضية والموكل أولاً.');
      return;
    }
    const total = tryParseEgpSafe(atfAmountEgp);
    if (!total) {
      setStatusError('أدخل مبلغ التحويل الصحيح بالجنيه المصري.');
      return;
    }
    if (!atfConfirmed) {
      setStatusError('يجب تأكيد موافقة الموكل الصريحة على التحويل للأتعاب.');
      return;
    }
    if (!atfReason.trim()) {
      setStatusError('يجب إدخال سبب مكتوب للتحويل الصريح.');
      return;
    }
    const allocations: Array<{ feeChargeId: string; amountPiastres: string }> = [];
    for (const ch of openFeeChargesForAtf) {
      const raw = atfAllocInputs[ch.id] ?? '';
      const parsed = tryParseEgpSafe(raw);
      if (parsed && parsed > 0n) {
        allocations.push({ feeChargeId: ch.id, amountPiastres: parsed.toString() });
      }
    }
    if (allocations.length === 0) {
      setStatusError('حدد قسط أتعاب واحد على الأقل لتوجيه التحويل إليه.');
      return;
    }
    await submitFrozenOrNew(
      {
        kind: 'ADVANCE_TO_FEE',
        matterId: selectedMatterId,
        clientMatterPartyId: atfClientId,
        transactionDate: atfDate,
        totalAmountPiastres: total.toString(),
        reason: atfReason.trim(),
        explicitClientApprovalConfirmed: true,
        allocations,
        idempotencyKey: crypto.randomUUID(),
      },
      'تم تنفيذ التحويل الصريح من الدفعة المقدمة إلى الأتعاب المستحقة بنجاح.'
    );
  };

  const parsedExpTotal = tryParseEgpSafe(expAmountEgp) ?? 0n;
  const parsedExpAdv = tryParseEgpSafe(expAdvancePartEgp) ?? 0n;
  const parsedExpLaw = tryParseEgpSafe(expLawyerPartEgp) ?? 0n;
  const expPreviewLawyerDelta =
    expFundingChoice === 'LAWYER' ? parsedExpTotal : expFundingChoice === 'MIXED' ? parsedExpLaw : 0n;
  const expPreviewAdvDelta =
    expFundingChoice === 'CLIENT_ADVANCE'
      ? parsedExpTotal
      : expFundingChoice === 'MIXED'
        ? parsedExpAdv
        : 0n;

  const parsedAdvAmt = tryParseEgpSafe(advAmountEgp) ?? 0n;
  const parsedReimbAmt = tryParseEgpSafe(reimbAmountEgp) ?? 0n;
  const parsedAtfAmt = tryParseEgpSafe(atfAmountEgp) ?? 0n;

  return (
    <section
      data-testid="expenses-advances-section"
      className="bg-white border border-[#D5DFE3] rounded-[6px] p-5 shadow-xs space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E8EEF1]">
        <div>
          <SectionHeading className="text-base font-bold text-[#172A35]">
            مصاريف القضايا وأموال الموكل (العُهد)
          </SectionHeading>
          <p className="text-sm text-[#4D606A]">
            فصل تام بين مصاريف القضايا المستردة وعُهد الموكلين والأتعاب. مصاريف التشغيل المكتبية (الإيجار والإنترنت والمرافق) مستبعدة من هذا النظام.
          </p>
        </div>
        {canWriteFinance && !effectiveReadOnly && selectedMatterId && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="toggle-record-expense-button"
              onClick={() => {
                setStatusError(null);
                setStatusSuccess(null);
                setActiveTab((prev) => (prev === 'expense' ? null : 'expense'));
              }}
              className="px-3 py-2 text-sm font-bold rounded-[6px] min-h-[44px] bg-[#14566B] text-white hover:bg-[#0F4354] focus-visible:ring-2 focus-visible:ring-[#14566B]"
            >
              تسجيل مصروف قضية
            </button>
            <button
              type="button"
              data-testid="toggle-receive-advance-button"
              onClick={() => {
                setStatusError(null);
                setStatusSuccess(null);
                setActiveTab((prev) => (prev === 'advance_receipt' ? null : 'advance_receipt'));
              }}
              className="px-3 py-2 text-sm font-bold rounded-[6px] min-h-[44px] border border-[#14566B] text-[#14566B] bg-white hover:bg-[#E9F2F5] focus-visible:ring-2 focus-visible:ring-[#14566B]"
            >
              استلام دفعة مقدمة
            </button>
            <button
              type="button"
              data-testid="toggle-reimburse-expense-button"
              onClick={() => {
                setStatusError(null);
                setStatusSuccess(null);
                setActiveTab((prev) => (prev === 'reimburse' ? null : 'reimburse'));
              }}
              className="px-3 py-2 text-sm font-bold rounded-[6px] min-h-[44px] border border-[#D5DFE3] text-[#172A35] bg-white hover:bg-[#F9FBFC] focus-visible:ring-2 focus-visible:ring-[#14566B]"
            >
              سداد مصروف مسترد
            </button>
            <button
              type="button"
              data-testid="toggle-advance-to-fee-button"
              onClick={() => {
                setStatusError(null);
                setStatusSuccess(null);
                setActiveTab((prev) => (prev === 'advance_to_fee' ? null : 'advance_to_fee'));
              }}
              className="px-3 py-2 text-sm font-bold rounded-[6px] min-h-[44px] border border-[#D5DFE3] text-[#172A35] bg-white hover:bg-[#F9FBFC] focus-visible:ring-2 focus-visible:ring-[#14566B]"
            >
              تحويل صريح للأتعاب
            </button>
          </div>
        )}
      </div>

      {statusError && (
        <div
          role="alert"
          data-testid="expenses-advances-error"
          className="p-3 rounded-[6px] bg-red-50 border border-red-200 text-sm text-[#A4262C] space-y-2"
        >
          <p>{statusError}</p>
          {frozenPayload && (
            <button
              type="button"
              data-testid="retry-frozen-expense-tx-button"
              disabled={isSubmitting}
              onClick={() => void submitFrozenOrNew(frozenPayload, 'تمت إعادة المحاولة وتأكيد الترحيل بنجاح.')}
              className="px-3 py-1.5 bg-[#A4262C] text-white text-xs font-bold rounded min-h-[36px]"
            >
              إعادة المحاولة بنفس مفتاح منع التكرار
            </button>
          )}
        </div>
      )}

      {statusSuccess && (
        <div
          role="status"
          data-testid="expenses-advances-success"
          className="p-3 rounded-[6px] bg-emerald-50 border border-emerald-200 text-sm text-emerald-900"
        >
          {statusSuccess}
        </div>
      )}

      {activeTab === 'expense' && (
        <form
          onSubmit={(e) => void handleExpenseSubmit(e)}
          data-testid="record-expense-form"
          className="p-4 bg-[#F9FBFC] border border-[#D5DFE3] rounded-[6px] space-y-4"
        >
          <h3 className="text-sm font-bold text-[#14566B]">تسجيل مصروف قضية</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label htmlFor="exp-client" className="block text-xs font-semibold text-[#172A35] mb-1">
                الموكل
              </label>
              <select
                id="exp-client"
                data-testid="exp-client-select"
                value={expClientId}
                onChange={(e) => setExpClientId(e.target.value)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              >
                {clients.map((cl) => (
                  <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>
                    {cl.partyName}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="exp-category" className="block text-xs font-semibold text-[#172A35] mb-1">
                تصنيف مصروف القضية
              </label>
              <select
                id="exp-category"
                data-testid="exp-category-select"
                value={expCategory}
                onChange={(e) => setExpCategory(e.target.value as ExpenseCategory)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              >
                {Object.entries(EXPENSE_CATEGORY_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="exp-date" className="block text-xs font-semibold text-[#172A35] mb-1">
                تاريخ الصرف
              </label>
              <input
                id="exp-date"
                type="date"
                data-testid="exp-date-input"
                value={expDate}
                onChange={(e) => setExpDate(e.target.value)}
                required
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
          </div>

          <fieldset className="space-y-2 border border-[#D5DFE3] rounded-[6px] p-3 bg-white">
            <legend className="text-xs font-bold text-[#172A35] px-1">مصدر تمويل المصروف</legend>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
              <label className="flex items-start gap-2 p-2 rounded border border-[#E8EEF1] cursor-pointer">
                <input
                  type="radio"
                  name="exp-funding"
                  value="LAWYER"
                  data-testid="exp-funding-lawyer"
                  checked={expFundingChoice === 'LAWYER'}
                  onChange={() => setExpFundingChoice('LAWYER')}
                  className="mt-1"
                />
                <span>
                  <strong className="block text-[#172A35]">تمويل المحامي (مسترد من الموكل)</strong>
                  <span className="text-[#4D606A]">يفتح ذمة مصاريف مستحقة على الموكل ولا يمس العهدة.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 p-2 rounded border border-[#E8EEF1] cursor-pointer">
                <input
                  type="radio"
                  name="exp-funding"
                  value="CLIENT_ADVANCE"
                  data-testid="exp-funding-advance"
                  checked={expFundingChoice === 'CLIENT_ADVANCE'}
                  onChange={() => setExpFundingChoice('CLIENT_ADVANCE')}
                  className="mt-1"
                />
                <span>
                  <strong className="block text-[#172A35]">صرف من الدفعة المقدمة للموكل</strong>
                  <span className="text-[#4D606A]">يُخصم من رصيد أمانة الموكل دون إنشاء مديونية جديدة.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 p-2 rounded border border-[#E8EEF1] cursor-pointer">
                <input
                  type="radio"
                  name="exp-funding"
                  value="MIXED"
                  data-testid="exp-funding-mixed"
                  checked={expFundingChoice === 'MIXED'}
                  onChange={() => setExpFundingChoice('MIXED')}
                  className="mt-1"
                />
                <span>
                  <strong className="block text-[#172A35]">تمويل مختلط (دفعة مقدمة + المحامي)</strong>
                  <span className="text-[#4D606A]">يقسم المصروف بين العهدة المتاحة وذمة المصاريف في قيد واحد.</span>
                </span>
              </label>
            </div>
          </fieldset>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label htmlFor="exp-amount" className="block text-xs font-semibold text-[#172A35] mb-1">
                المبلغ الإجمالي (ج.م.)
              </label>
              <input
                id="exp-amount"
                type="text"
                inputMode="decimal"
                data-testid="exp-amount-input"
                value={expAmountEgp}
                onChange={(e) => setExpAmountEgp(e.target.value)}
                placeholder="مثال: 1200"
                required
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
            <div>
              <label htmlFor="exp-method" className="block text-xs font-semibold text-[#172A35] mb-1">
                وسيلة الصرف
              </label>
              <select
                id="exp-method"
                data-testid="exp-method-select"
                value={expPaymentMethod}
                onChange={(e) => setExpPaymentMethod(e.target.value as PaymentMethod)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              >
                {Object.entries(PAYMENT_METHOD_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="exp-desc" className="block text-xs font-semibold text-[#172A35] mb-1">
                البيان
              </label>
              <input
                id="exp-desc"
                type="text"
                data-testid="exp-desc-input"
                value={expDescription}
                onChange={(e) => setExpDescription(e.target.value)}
                placeholder="مثال: رسوم إقامة دعوى"
                required
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
          </div>

          {expFundingChoice === 'MIXED' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-3 bg-white border border-[#D5DFE3] rounded-[6px]">
              <div>
                <label htmlFor="exp-adv-part" className="block text-xs font-semibold text-[#172A35] mb-1">
                  حصة الدفعة المقدمة (ج.م.)
                </label>
                <input
                  id="exp-adv-part"
                  type="text"
                  inputMode="decimal"
                  data-testid="exp-adv-part-input"
                  value={expAdvancePartEgp}
                  onChange={(e) => setExpAdvancePartEgp(e.target.value)}
                  required
                  className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
                />
              </div>
              <div>
                <label htmlFor="exp-law-part" className="block text-xs font-semibold text-[#172A35] mb-1">
                  حصة المحامي المستردة (ج.م.)
                </label>
                <input
                  id="exp-law-part"
                  type="text"
                  inputMode="decimal"
                  data-testid="exp-law-part-input"
                  value={expLawyerPartEgp}
                  onChange={(e) => setExpLawyerPartEgp(e.target.value)}
                  required
                  className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {summary && summary.proceedings.length > 0 && (
              <div>
                <label htmlFor="exp-proc" className="block text-xs font-semibold text-[#172A35] mb-1">
                  الإجراء القضائي (اختياري)
                </label>
                <select
                  id="exp-proc"
                  value={expProceedingId}
                  onChange={(e) => setExpProceedingId(e.target.value)}
                  className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
                >
                  <option value="">-- بدون تحديد إجراء --</option>
                  {summary.proceedings.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {summary && summary.linkableDocuments.length > 0 && (
              <div>
                <label htmlFor="exp-doc" className="block text-xs font-semibold text-[#172A35] mb-1">
                  مستند الإثبات الجاهز (اختياري)
                </label>
                <select
                  id="exp-doc"
                  data-testid="exp-evidence-select"
                  value={expEvidenceDocId}
                  onChange={(e) => setExpEvidenceDocId(e.target.value)}
                  className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
                >
                  <option value="">-- بدون مستند مرفق --</option>
                  {summary.linkableDocuments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.title}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label htmlFor="exp-ref" className="block text-xs font-semibold text-[#172A35] mb-1">
                مرجع (اختياري)
              </label>
              <input
                id="exp-ref"
                type="text"
                value={expReference}
                onChange={(e) => setExpReference(e.target.value)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
          </div>

          <div
            data-testid="exp-preview-effects"
            className="p-3 bg-[#E9F2F5] border border-[#B9D3DC] rounded-[6px] text-xs text-[#172A35] grid grid-cols-2 md:grid-cols-4 gap-2"
          >
            <div>
              <span className="block text-[#4D606A]">الأتعاب المستحقة بعد القيد:</span>
              <EgpAmount piastres={baseFeesDue} className="font-bold" />
            </div>
            <div>
              <span className="block text-[#4D606A]">ذمم المصاريف بعد القيد:</span>
              <EgpAmount piastres={baseExpensesDue + expPreviewLawyerDelta} className="font-bold" />
            </div>
            <div>
              <span className="block text-[#4D606A]">الدفعة المقدمة بعد القيد:</span>
              <EgpAmount piastres={baseAdvanceAvail - expPreviewAdvDelta} className="font-bold" />
            </div>
            <div>
              <span className="block text-[#4D606A]">صافي النقدية المسجلة:</span>
              <EgpAmount piastres={baseCashNet - parsedExpTotal} className="font-bold" />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setActiveTab(null)}
              className="px-4 py-2 border border-[#D5DFE3] rounded-[6px] text-sm font-semibold min-h-[44px]"
            >
              إلغاء
            </button>
            <button
              type="submit"
              data-testid="submit-record-expense-button"
              disabled={isSubmitting || Boolean(frozenPayload)}
              className="px-5 py-2 bg-[#14566B] text-white rounded-[6px] text-sm font-bold min-h-[44px] disabled:opacity-50"
            >
              {isSubmitting ? 'جارٍ الترحيل...' : 'حفظ وترحيل المصروف'}
            </button>
          </div>
        </form>
      )}

      {activeTab === 'advance_receipt' && (
        <form
          onSubmit={(e) => void handleAdvanceReceiptSubmit(e)}
          data-testid="receive-advance-form"
          className="p-4 bg-[#F9FBFC] border border-[#D5DFE3] rounded-[6px] space-y-4"
        >
          <h3 className="text-sm font-bold text-[#14566B]">استلام دفعة مقدمة على حساب المصاريف</h3>
          <p className="text-xs text-[#4D606A]">
            تُقيد هذه الأموال كأمانة للموكل في ملف القضية ولا تُحتسب كتحصيل أتعاب.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label htmlFor="adv-client" className="block text-xs font-semibold mb-1">الموكل</label>
              <select
                id="adv-client"
                data-testid="adv-client-select"
                value={advClientId}
                onChange={(e) => setAdvClientId(e.target.value)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              >
                {clients.map((cl) => (
                  <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>{cl.partyName}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="adv-date" className="block text-xs font-semibold mb-1">التاريخ</label>
              <input
                id="adv-date"
                type="date"
                value={advDate}
                onChange={(e) => setAdvDate(e.target.value)}
                required
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
            <div>
              <label htmlFor="adv-method" className="block text-xs font-semibold mb-1">وسيلة الاستلام</label>
              <select
                id="adv-method"
                value={advPaymentMethod}
                onChange={(e) => setAdvPaymentMethod(e.target.value as PaymentMethod)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              >
                {Object.entries(PAYMENT_METHOD_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="adv-amount" className="block text-xs font-semibold mb-1">المبلغ (ج.م.)</label>
              <input
                id="adv-amount"
                type="text"
                inputMode="decimal"
                data-testid="adv-amount-input"
                value={advAmountEgp}
                onChange={(e) => setAdvAmountEgp(e.target.value)}
                required
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor="adv-ref" className="block text-xs font-semibold mb-1">مرجع (اختياري)</label>
              <input
                id="adv-ref"
                type="text"
                value={advReference}
                onChange={(e) => setAdvReference(e.target.value)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
            <div>
              <label htmlFor="adv-desc" className="block text-xs font-semibold mb-1">ملاحظة (اختياري)</label>
              <input
                id="adv-desc"
                type="text"
                value={advDescription}
                onChange={(e) => setAdvDescription(e.target.value)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              />
            </div>
          </div>
          <div className="p-3 bg-[#E9F2F5] border border-[#B9D3DC] rounded-[6px] text-xs grid grid-cols-2 md:grid-cols-4 gap-2">
            <div><span className="block text-[#4D606A]">الأتعاب المستحقة:</span><EgpAmount piastres={baseFeesDue} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">ذمم المصاريف:</span><EgpAmount piastres={baseExpensesDue} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">الدفعة المقدمة بعد الاستلام:</span><EgpAmount piastres={baseAdvanceAvail + parsedAdvAmt} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">صافي النقدية المسجلة:</span><EgpAmount piastres={baseCashNet + parsedAdvAmt} className="font-bold" /></div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setActiveTab(null)} className="px-4 py-2 border border-[#D5DFE3] rounded-[6px] text-sm font-semibold min-h-[44px]">إلغاء</button>
            <button type="submit" data-testid="submit-receive-advance-button" disabled={isSubmitting || Boolean(frozenPayload)} className="px-5 py-2 bg-[#14566B] text-white rounded-[6px] text-sm font-bold min-h-[44px] disabled:opacity-50">
              {isSubmitting ? 'جارٍ الترحيل...' : 'استلام الدفعة وإصدار الإيصال'}
            </button>
          </div>
        </form>
      )}

      {activeTab === 'reimburse' && (
        <form
          onSubmit={(e) => void handleReimburseSubmit(e)}
          data-testid="reimburse-expense-form"
          className="p-4 bg-[#F9FBFC] border border-[#D5DFE3] rounded-[6px] space-y-4"
        >
          <h3 className="text-sm font-bold text-[#14566B]">سداد مصروف قضية مسترد من الموكل</h3>
          <p className="text-xs text-[#4D606A]">
            يسوّي هذا التحصيل ذمة المصاريف المستردة فقط دون زيادة رصيد تحصيل الأتعاب.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label htmlFor="reimb-client" className="block text-xs font-semibold mb-1">الموكل</label>
              <select
                id="reimb-client"
                value={reimbClientId}
                onChange={(e) => setReimbClientId(e.target.value)}
                className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]"
              >
                {clients.map((cl) => (
                  <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>{cl.partyName}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="reimb-date" className="block text-xs font-semibold mb-1">تاريخ السداد</label>
              <input id="reimb-date" type="date" value={reimbDate} onChange={(e) => setReimbDate(e.target.value)} required className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]" />
            </div>
            <div>
              <label htmlFor="reimb-method" className="block text-xs font-semibold mb-1">وسيلة السداد</label>
              <select id="reimb-method" value={reimbPaymentMethod} onChange={(e) => setReimbPaymentMethod(e.target.value as PaymentMethod)} className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]">
                {Object.entries(PAYMENT_METHOD_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="reimb-amount" className="block text-xs font-semibold mb-1">المبلغ الإجمالي (ج.م.)</label>
              <input id="reimb-amount" type="text" inputMode="decimal" data-testid="reimb-amount-input" value={reimbAmountEgp} onChange={(e) => setReimbAmountEgp(e.target.value)} required className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]" />
            </div>
          </div>
          {openReimbursableExpenses.length === 0 ? (
            <p className="text-xs text-[#4D606A]">لا توجد مصاريف مستردة مفتوحة لهذا الموكل حالياً.</p>
          ) : (
            <div className="space-y-2">
              {openReimbursableExpenses.map((exp) => (
                <div key={exp.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white border border-[#D5DFE3] rounded-[6px] text-xs">
                  <div className="min-w-0">
                    <span className="font-bold text-[#172A35]">{exp.description}</span>{' '}
                    <span className="text-[#4D606A]">(المتبقي: <EgpAmount piastres={exp.remainingPiastres} />)</span>
                  </div>
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid={`reimb-alloc-input-${exp.id}`}
                    aria-label={`مبلغ السداد لبند ${exp.description}`}
                    value={reimbAllocInputs[exp.id] ?? ''}
                    onChange={(e) => setReimbAllocInputs((prev) => ({ ...prev, [exp.id]: e.target.value }))}
                    placeholder="المبلغ المسدد (ج.م.)"
                    className="w-40 px-2.5 py-1.5 border border-[#D5DFE3] rounded-[6px] min-h-[40px]"
                  />
                </div>
              ))}
            </div>
          )}
          <div className="p-3 bg-[#E9F2F5] border border-[#B9D3DC] rounded-[6px] text-xs grid grid-cols-2 md:grid-cols-4 gap-2">
            <div><span className="block text-[#4D606A]">الأتعاب المستحقة:</span><EgpAmount piastres={baseFeesDue} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">ذمم المصاريف بعد السداد:</span><EgpAmount piastres={baseExpensesDue - parsedReimbAmt} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">الدفعة المقدمة:</span><EgpAmount piastres={baseAdvanceAvail} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">صافي النقدية المسجلة:</span><EgpAmount piastres={baseCashNet + parsedReimbAmt} className="font-bold" /></div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setActiveTab(null)} className="px-4 py-2 border border-[#D5DFE3] rounded-[6px] text-sm font-semibold min-h-[44px]">إلغاء</button>
            <button type="submit" data-testid="submit-reimburse-expense-button" disabled={isSubmitting || Boolean(frozenPayload)} className="px-5 py-2 bg-[#14566B] text-white rounded-[6px] text-sm font-bold min-h-[44px] disabled:opacity-50">
              {isSubmitting ? 'جارٍ الترحيل...' : 'تسجيل الاسترداد وإصدار الإيصال'}
            </button>
          </div>
        </form>
      )}

      {activeTab === 'advance_to_fee' && (
        <form
          onSubmit={(e) => void handleAdvanceToFeeSubmit(e)}
          data-testid="advance-to-fee-form"
          className="p-4 bg-[#F9FBFC] border border-[#D5DFE3] rounded-[6px] space-y-4"
        >
          <h3 className="text-sm font-bold text-[#14566B]">تحويل صريح من الدفعة المقدمة إلى الأتعاب المستحقة</h3>
          <p className="text-xs text-[#7A4A00] bg-amber-50 border border-amber-200 p-2 rounded">
            تنبيه: هذه العملية غير نقدية (لا حركة بالخزينة) ولا تتم تلقائياً أبداً؛ تتطلب موافقة صريحة من الموكل وسبباً مكتوباً.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label htmlFor="atf-client" className="block text-xs font-semibold mb-1">الموكل</label>
              <select id="atf-client" value={atfClientId} onChange={(e) => setAtfClientId(e.target.value)} className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]">
                {clients.map((cl) => (
                  <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>{cl.partyName}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="atf-date" className="block text-xs font-semibold mb-1">التاريخ</label>
              <input id="atf-date" type="date" value={atfDate} onChange={(e) => setAtfDate(e.target.value)} required className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]" />
            </div>
            <div>
              <label htmlFor="atf-amount" className="block text-xs font-semibold mb-1">المبلغ المحول (ج.م.)</label>
              <input id="atf-amount" type="text" inputMode="decimal" data-testid="atf-amount-input" value={atfAmountEgp} onChange={(e) => setAtfAmountEgp(e.target.value)} required className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]" />
            </div>
          </div>
          <div>
            <label htmlFor="atf-reason" className="block text-xs font-semibold mb-1">سبب التحويل الصريح</label>
            <input id="atf-reason" type="text" data-testid="atf-reason-input" value={atfReason} onChange={(e) => setAtfReason(e.target.value)} required placeholder="مثال: موافقة الموكل على تسوية القسط من رصيد العهدة" className="w-full px-3 py-2 border border-[#D5DFE3] rounded-[6px] bg-white text-base sm:text-sm min-h-[44px]" />
          </div>
          <label className="flex items-center gap-2 text-xs font-semibold text-[#172A35]">
            <input type="checkbox" data-testid="atf-confirm-checkbox" checked={atfConfirmed} onChange={(e) => setAtfConfirmed(e.target.checked)} />
            <span>أؤكد موافقة الموكل الصريحة على تحويل هذا الجزء من الدفعة المقدمة لسداد الأتعاب.</span>
          </label>
          {openFeeChargesForAtf.length === 0 ? (
            <p className="text-xs text-[#4D606A]">لا توجد أقساط أتعاب مفتوحة لهذا الموكل.</p>
          ) : (
            <div className="space-y-2">
              {openFeeChargesForAtf.map((ch) => (
                <div key={ch.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white border border-[#D5DFE3] rounded-[6px] text-xs">
                  <div>
                    <span className="font-bold">{ch.description}</span>{' '}
                    <span className="text-[#4D606A]">(المتبقي: <EgpAmount piastres={ch.remainingPiastres} />)</span>
                  </div>
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid={`atf-alloc-input-${ch.id}`}
                    value={atfAllocInputs[ch.id] ?? ''}
                    onChange={(e) => setAtfAllocInputs((prev) => ({ ...prev, [ch.id]: e.target.value }))}
                    placeholder="المبلغ المحول (ج.م.)"
                    className="w-40 px-2.5 py-1.5 border border-[#D5DFE3] rounded-[6px] min-h-[40px]"
                  />
                </div>
              ))}
            </div>
          )}
          <div className="p-3 bg-[#E9F2F5] border border-[#B9D3DC] rounded-[6px] text-xs grid grid-cols-2 md:grid-cols-4 gap-2">
            <div><span className="block text-[#4D606A]">الأتعاب المستحقة بعد التحويل:</span><EgpAmount piastres={baseFeesDue - parsedAtfAmt} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">ذمم المصاريف:</span><EgpAmount piastres={baseExpensesDue} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">الدفعة المقدمة بعد التحويل:</span><EgpAmount piastres={baseAdvanceAvail - parsedAtfAmt} className="font-bold" /></div>
            <div><span className="block text-[#4D606A]">صافي النقدية المسجلة (لا يتغير):</span><EgpAmount piastres={baseCashNet} className="font-bold" /></div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setActiveTab(null)} className="px-4 py-2 border border-[#D5DFE3] rounded-[6px] text-sm font-semibold min-h-[44px]">إلغاء</button>
            <button type="submit" data-testid="submit-advance-to-fee-button" disabled={isSubmitting || Boolean(frozenPayload)} className="px-5 py-2 bg-[#14566B] text-white rounded-[6px] text-sm font-bold min-h-[44px] disabled:opacity-50">
              {isSubmitting ? 'جارٍ الترحيل...' : 'تنفيذ التحويل الصريح'}
            </button>
          </div>
        </form>
      )}

      <div data-testid="expenses-list" className="space-y-2">
        <h3 className="text-sm font-bold text-[#172A35]">سجل مصاريف القضايا المسجلة</h3>
        {expensesList.length === 0 ? (
          <p className="text-sm text-[#4D606A]">لا توجد مصاريف قضايا مسجلة في هذا النطاق بعد.</p>
        ) : (
          <div className="space-y-2">
            {expensesList.map((exp) => (
              <div
                key={exp.id}
                data-testid={`expense-row-${exp.id}`}
                className="p-3 border border-[#D5DFE3] rounded-[6px] bg-[#F9FBFC] flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-[#172A35]">{exp.description}</span>
                    <span
                      className={`text-xs font-semibold px-2 py-0.5 rounded ${
                        exp.funding === 'LAWYER'
                          ? 'bg-amber-100 text-amber-900'
                          : 'bg-[#E9F2F5] text-[#14566B]'
                      }`}
                    >
                      {exp.funding === 'LAWYER' ? 'تمويل المحامي — مسترد' : 'من الدفعة المقدمة'}
                    </span>
                    <span className="text-xs text-[#4D606A]">{EXPENSE_CATEGORY_LABELS[exp.category]}</span>
                  </div>
                  <div className="text-xs text-[#4D606A] flex flex-wrap gap-3">
                    <span>التاريخ: <bdi dir="ltr">{exp.expenseDate}</bdi></span>
                    <span>الموكل: {exp.clientName}</span>
                    {exp.proceedingLabel && <span>الإجراء: {exp.proceedingLabel}</span>}
                    {exp.evidenceDocumentId && (
                      <Link
                        href={`/documents/${exp.evidenceDocumentId}`}
                        data-testid={`expense-evidence-link-${exp.id}`}
                        className="text-[#14566B] underline font-semibold"
                      >
                        مستند الإثبات: {exp.evidenceDocumentTitle ?? 'عرض المستند'}
                      </Link>
                    )}
                  </div>
                </div>
                <div className="text-left space-y-0.5">
                  <div className="font-bold text-[#172A35]">
                    <EgpAmount piastres={exp.amountPiastres} />
                  </div>
                  {exp.funding === 'LAWYER' && (
                    <div className="text-xs text-[#4D606A]">
                      المتبقي للاسترداد: <EgpAmount piastres={exp.remainingPiastres} />
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

