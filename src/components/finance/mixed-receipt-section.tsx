'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import NextLink from 'next/link';
import type {
  ExpenseDTO,
  FeeChargeDTO,
  OpeningReceivableLineDTO,
  PaymentMethod,
  PostMixedReceiptInput,
  PostReceiptTransactionResult,
  SelectableFinanceMatterDTO,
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
import { IconCheck, IconPlus, IconRefresh, IconWarning } from '@/components/stitch-icons';

function createClientIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mix-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'نقداً بالخزينة',
  BANK_TRANSFER: 'تحويل بنكي',
  INSTAPAY: 'إنستا باي',
  CHEQUE: 'شيك',
  WALLET: 'محفظة إلكترونية',
  OTHER: 'وسيلة أخرى',
};

type DistributionTargetKind =
  | 'FEE_CHARGE'
  | 'OPENING_FEE_LINE'
  | 'EXPENSE'
  | 'OPENING_EXPENSE_LINE'
  | 'CLIENT_ADVANCE';

interface DistributionRowState {
  rowKey: string;
  targetKind: DistributionTargetKind;
  matterId: string;
  clientMatterPartyId: string;
  feeChargeId: string;
  expenseId: string;
  receivableLineId: string;
  amountEgp: string;
}

export interface MixedReceiptSectionProps {
  selectableMatters: SelectableFinanceMatterDTO[];
  selectableParties?: Array<{ id: string; name: string }>;
  openCharges: FeeChargeDTO[];
  openReimbursableExpenses: ExpenseDTO[];
  openingReceivableLines: OpeningReceivableLineDTO[];
  canWriteFinance: boolean;
  isFiltered?: boolean;
  isPartyScoped?: boolean;
  headingLevel?: 'h2' | 'h3';
  initialTodayDate?: string;
  defaultMatterId?: string;
  lockedMatterId?: string;
  onSuccess: (result: PostReceiptTransactionResult) => void;
  onRefreshNeeded?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}

export function MixedReceiptSection({
  selectableMatters,
  selectableParties,
  openCharges,
  openReimbursableExpenses,
  openingReceivableLines,
  canWriteFinance,
  isFiltered = false,
  isPartyScoped = false,
  headingLevel = 'h3',
  initialTodayDate,
  defaultMatterId,
  lockedMatterId,
  onSuccess,
  onRefreshNeeded,
  onDirtyChange,
  onPendingChange,
}: MixedReceiptSectionProps) {
  const SectionHeading = headingLevel;
  const effectiveDefaultMatterId = lockedMatterId ?? defaultMatterId;
  const initialMatter = useMemo(
    () =>
      selectableMatters.find((m) => m.matterId === effectiveDefaultMatterId) ?? selectableMatters[0] ?? null,
    [selectableMatters, effectiveDefaultMatterId]
  );

  const payerOptions = useMemo(() => {
    const merged = new Map<string, string>();
    for (const m of selectableMatters) {
      for (const c of m.clients) {
        merged.set(c.partyId, c.partyName);
      }
    }
    for (const p of selectableParties ?? []) {
      if (p.id && p.name) {
        merged.set(p.id, p.name);
      }
    }
    return Array.from(merged.entries()).map(([id, name]) => ({ id, name }));
  }, [selectableMatters, selectableParties]);

  const [hasUserChangedPayer, setHasUserChangedPayer] = useState(false);
  const [payerPartyId, setPayerPartyId] = useState<string>(
    () => initialMatter?.clients[0]?.partyId ?? payerOptions[0]?.id ?? ''
  );
  const effectivePayerPartyId =
    payerPartyId || (!hasUserChangedPayer ? (payerOptions[0]?.id ?? '') : '');
  const [sessionExpired, setSessionExpired] = useState(false);
  const [extraTargetsByMatter, setExtraTargetsByMatter] = useState<
    Record<
      string,
      {
        charges: FeeChargeDTO[];
        expenses: ExpenseDTO[];
        openingLines: OpeningReceivableLineDTO[];
      }
    >
  >({});
  const [prevParentTargets, setPrevParentTargets] = useState({
    openCharges,
    openReimbursableExpenses,
    openingReceivableLines,
  });
  if (
    prevParentTargets.openCharges !== openCharges ||
    prevParentTargets.openReimbursableExpenses !== openReimbursableExpenses ||
    prevParentTargets.openingReceivableLines !== openingReceivableLines
  ) {
    setPrevParentTargets({
      openCharges,
      openReimbursableExpenses,
      openingReceivableLines,
    });
    if (Object.keys(extraTargetsByMatter).length > 0) {
      setExtraTargetsByMatter({});
    }
  }
  const [transactionDate, setTransactionDate] = useState(
    () => initialTodayDate || getCairoTodayDateString()
  );
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH');
  const [totalAmountEgp, setTotalAmountEgp] = useState('');
  const [reference, setReference] = useState('');
  const [description, setDescription] = useState('');

  const [distributions, setDistributions] = useState<DistributionRowState[]>(() => [
    {
      rowKey: 'dist-1',
      targetKind: 'FEE_CHARGE',
      matterId: initialMatter?.matterId ?? '',
      clientMatterPartyId: initialMatter?.clients[0]?.clientMatterPartyId ?? '',
      feeChargeId: '',
      expenseId: '',
      receivableLineId: '',
      amountEgp: '',
    },
  ]);

  const [errorMessage, setErrorMessageRaw] = useState<string | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const setErrorMessage = (msg: string | null) => {
    setErrorMessageRaw(msg);
    if (msg) setErrorSeq((s) => s + 1);
  };
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [targetLoadError, setTargetLoadError] = useState(false);
  const [targetRetryNonce, setTargetRetryNonce] = useState(0);
  const [frozenPayload, setFrozenPayload] = useState<PostMixedReceiptInput | null>(null);
  const [confirmDiscardFrozen, setConfirmDiscardFrozen] = useState(false);
  const submittingRef = useRef(false);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);
  const rowKeySeqRef = useRef(1);
  const loadedMattersRef = useRef<Set<string>>(new Set());
  const inFlightControllersRef = useRef<Map<string, AbortController>>(new Map());
  const targetGenRef = useRef(0);

  useEffect(() => {
    const dirty = Boolean(
      totalAmountEgp.trim() ||
        reference.trim() ||
        description.trim() ||
        distributions.length > 1 ||
        distributions.some((d) => d.amountEgp.trim()) ||
        frozenPayload !== null
    );
    onDirtyChange?.(dirty);
  }, [totalAmountEgp, reference, description, distributions, frozenPayload, onDirtyChange]);

  const [prevDefaultMatterId, setPrevDefaultMatterId] = useState(effectiveDefaultMatterId);
  if (effectiveDefaultMatterId !== prevDefaultMatterId) {
    setPrevDefaultMatterId(effectiveDefaultMatterId);
    const isClean =
      !totalAmountEgp.trim() &&
      !reference.trim() &&
      !description.trim() &&
      distributions.length === 1 &&
      !distributions[0]?.amountEgp.trim() &&
      frozenPayload === null;
    if (isClean && initialMatter) {
      if (!hasUserChangedPayer) {
        setPayerPartyId(initialMatter.clients[0]?.partyId ?? '');
      }
      setDistributions((prev) =>
        prev.length === 1
          ? [
              {
                ...prev[0],
                matterId: initialMatter.matterId,
                clientMatterPartyId: initialMatter.clients[0]?.clientMatterPartyId ?? '',
                feeChargeId: '',
                expenseId: '',
                receivableLineId: '',
              },
            ]
          : prev
      );
    }
  }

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

  const tryParseEgp = (raw: string): bigint | null => {
    if (!raw.trim()) return 0n;
    try {
      return parseEgpToPiastres(raw);
    } catch {
      return null;
    }
  };

  const totalEnteredPiastres = tryParseEgp(totalAmountEgp);
  let distributionsSumPiastres: bigint | null = 0n;
  for (const row of distributions) {
    if (!row.amountEgp.trim()) continue;
    const parsedRow = tryParseEgp(row.amountEgp);
    if (parsedRow === null) {
      distributionsSumPiastres = null;
      break;
    }
    distributionsSumPiastres += parsedRow;
  }

  const handleAddDistribution = () => {
    const fallbackMatter =
      (lockedMatterId
        ? selectableMatters.find((m) => m.matterId === lockedMatterId)
        : undefined) ??
      initialMatter ??
      selectableMatters[0] ??
      null;
    const nextSeq = ++rowKeySeqRef.current;
    setDistributions((prev) => [
      ...prev,
      {
        rowKey: `dist-${nextSeq}`,
        targetKind: 'CLIENT_ADVANCE',
        matterId: fallbackMatter?.matterId ?? '',
        clientMatterPartyId: fallbackMatter?.clients[0]?.clientMatterPartyId ?? '',
        feeChargeId: '',
        expenseId: '',
        receivableLineId: '',
        amountEgp: '',
      },
    ]);
    setFrozenPayload(null);
  };

  const handleRemoveDistribution = (rowKey: string) => {
    setDistributions((prev) => (prev.length > 1 ? prev.filter((r) => r.rowKey !== rowKey) : prev));
    setFrozenPayload(null);
  };

  const updateRow = (rowKey: string, patch: Partial<DistributionRowState>) => {
    setDistributions((prev) =>
      prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row))
    );
    setFrozenPayload(null);
  };

  const submitPayload = async (payload: PostMixedReceiptInput) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const response = await fetch('/api/finance/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await response.json().catch(() => null);
      if (isAuthErrorResponse(response.status, json?.code)) {
        setSessionExpired(true);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('lawoffice:recheck-session'));
        }
        setFrozenPayload(payload);
        setErrorMessage('انتهت صلاحية الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة بنفس الطلب.');
        return;
      }
      if (!response.ok || !json?.success) {
        if (response.status >= 500 || isUncertainMutationOutcome(json?.code)) {
          setFrozenPayload(payload);
        } else {
          setFrozenPayload(null);
          if (response.status === 409 || json?.code === 'CONCURRENCY_CONFLICT') {
            targetGenRef.current += 1;
            for (const c of inFlightControllersRef.current.values()) c.abort();
            inFlightControllersRef.current.clear();
            loadedMattersRef.current.clear();
            setExtraTargetsByMatter({});
            setTargetRetryNonce((n) => n + 1);
            onRefreshNeeded?.();
          }
        }
        setErrorMessage(json?.error || 'تعذر ترحيل الإيصال المجمع. يرجى مراجعة البيانات.');
        return;
      }
      const result = json.data as PostReceiptTransactionResult;
      setFrozenPayload(null);
      targetGenRef.current += 1;
      for (const c of inFlightControllersRef.current.values()) c.abort();
      inFlightControllersRef.current.clear();
      loadedMattersRef.current.clear();
      setExtraTargetsByMatter({});
      setSessionExpired(false);
      setTotalAmountEgp('');
      setReference('');
      setDescription('');
      setDistributions([
        {
          rowKey: `dist-${++rowKeySeqRef.current}`,
          targetKind: 'FEE_CHARGE',
          matterId: initialMatter?.matterId ?? '',
          clientMatterPartyId: initialMatter?.clients[0]?.clientMatterPartyId ?? '',
          feeChargeId: '',
          expenseId: '',
          receivableLineId: '',
          amountEgp: '',
        },
      ]);
      setSuccessMessage(
        `تم ترحيل الإيصال المجمع رقم ${result.receipt.receiptNumber} بنجاح بقيمة ${formatEgpPiastres(result.transaction.totalAmountPiastres)}.`
      );
      onDirtyChange?.(false);
      onPendingChange?.(false);
      onSuccess(result);
    } catch {
      setFrozenPayload(payload);
      setErrorMessage(
        'انقطع الاتصال أثناء ترحيل الإيصال المجمع. اضغط "إعادة المحاولة بنفس الطلب" لتجنب تكرار الإيصال.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const mergedOpenCharges = useMemo(() => {
    const map = new Map<string, FeeChargeDTO>();
    for (const c of openCharges) map.set(c.id, c);
    if (isFiltered) {
      for (const [mId, entry] of Object.entries(extraTargetsByMatter)) {
        if (!isPartyScoped && mId === effectiveDefaultMatterId) continue;
        for (const c of entry.charges) if (!map.has(c.id)) map.set(c.id, c);
      }
    }
    return Array.from(map.values());
  }, [isFiltered, isPartyScoped, effectiveDefaultMatterId, openCharges, extraTargetsByMatter]);

  const mergedOpenExpenses = useMemo(() => {
    const map = new Map<string, ExpenseDTO>();
    for (const e of openReimbursableExpenses) map.set(e.id, e);
    if (isFiltered) {
      for (const [mId, entry] of Object.entries(extraTargetsByMatter)) {
        if (!isPartyScoped && mId === effectiveDefaultMatterId) continue;
        for (const e of entry.expenses) if (!map.has(e.id)) map.set(e.id, e);
      }
    }
    return Array.from(map.values());
  }, [isFiltered, isPartyScoped, effectiveDefaultMatterId, openReimbursableExpenses, extraTargetsByMatter]);

  const mergedOpeningLines = useMemo(() => {
    const map = new Map<string, OpeningReceivableLineDTO>();
    for (const l of openingReceivableLines) map.set(l.lineId, l);
    if (isFiltered) {
      for (const [mId, entry] of Object.entries(extraTargetsByMatter)) {
        if (!isPartyScoped && mId === effectiveDefaultMatterId) continue;
        for (const l of entry.openingLines) if (!map.has(l.lineId)) map.set(l.lineId, l);
      }
    }
    return Array.from(map.values());
  }, [isFiltered, isPartyScoped, effectiveDefaultMatterId, openingReceivableLines, extraTargetsByMatter]);

  const neededMatterIdsKey = useMemo(() => {
    if (!isFiltered) return '';
    return Array.from(
      new Set(
        distributions
          .map((r) => r.matterId)
          .filter((id) => Boolean(id) && (isPartyScoped || id !== effectiveDefaultMatterId))
      )
    )
      .sort()
      .join(',');
  }, [isFiltered, isPartyScoped, distributions, effectiveDefaultMatterId]);

  useEffect(() => {
    targetGenRef.current += 1;
    const controllers = inFlightControllersRef.current;
    for (const c of controllers.values()) c.abort();
    controllers.clear();
    loadedMattersRef.current.clear();
  }, [openCharges, openReimbursableExpenses, openingReceivableLines]);

  useEffect(() => {
    const controllers = inFlightControllersRef.current;
    return () => {
      targetGenRef.current += 1;
      for (const c of controllers.values()) c.abort();
      controllers.clear();
    };
  }, []);

  useEffect(() => {
    if (!neededMatterIdsKey) return;
    const neededMatterIds = neededMatterIdsKey
      .split(',')
      .filter(
        (id) =>
          id &&
          !loadedMattersRef.current.has(id) &&
          !inFlightControllersRef.current.has(id)
      );
    if (neededMatterIds.length === 0) return;

    const gen = targetGenRef.current;
    for (const mId of neededMatterIds) {
      const controller = new AbortController();
      inFlightControllersRef.current.set(mId, controller);
      fetch(`/api/finance?matterId=${encodeURIComponent(mId)}`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async (res) => {
          const body = await res.json().catch(() => null);
          if (gen !== targetGenRef.current || controller.signal.aborted) return;
          if (isAuthErrorResponse(res.status, body?.code)) {
            setSessionExpired(true);
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('lawoffice:recheck-session'));
            }
            setErrorMessage('انتهت صلاحية الجلسة أثناء تحميل بنود الملف المختار.');
            return;
          }
          if (!res.ok || !body?.success || !body.data) {
            setTargetLoadError(true);
            setErrorMessage(body?.error || 'تعذر تحميل البنود المفتوحة للملف المختار.');
            return;
          }
          setTargetLoadError(false);
          loadedMattersRef.current.add(mId);
          setExtraTargetsByMatter((prev) => ({
            ...prev,
            [mId]: {
              charges: body.data.openCharges ?? [],
              expenses: body.data.openReimbursableExpenses ?? [],
              openingLines: body.data.openingReceivableLines ?? [],
            },
          }));
        })
        .catch(() => {
          if (gen === targetGenRef.current && !controller.signal.aborted) {
            setTargetLoadError(true);
            setErrorMessage('تعذر الاتصال بالخادم لتحميل بنود الملف المختار.');
          }
        })
        .finally(() => {
          if (inFlightControllersRef.current.get(mId) === controller) {
            inFlightControllersRef.current.delete(mId);
          }
        });
    }
  }, [neededMatterIdsKey, openCharges, openReimbursableExpenses, openingReceivableLines, targetRetryNonce]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWriteFinance) return;
    setErrorMessage(null);
    setSessionExpired(false);
    setSuccessMessage(null);

    if (frozenPayload) {
      await submitPayload(frozenPayload);
      return;
    }

    if (!effectivePayerPartyId) {
      setErrorMessage('يرجى اختيار الدافع الفعلي.');
      return;
    }
    if (!transactionDate.trim()) {
      setErrorMessage('يرجى تحديد تاريخ التحصيل.');
      return;
    }

    let totalPiastres: bigint;
    try {
      totalPiastres = parseEgpToPiastres(totalAmountEgp);
      if (totalPiastres <= 0n) throw new Error('non-positive');
    } catch {
      setErrorMessage('يرجى إدخال إجمالي مبلغ صحيح أكبر من صفر.');
      return;
    }

    const builtDistributions: PostMixedReceiptInput['distributions'] = [];
    const seenTargetKeys = new Set<string>();
    let sum = 0n;
    for (const row of distributions) {
      if (!row.matterId || !row.clientMatterPartyId) {
        setErrorMessage('يرجى تحديد الملف والموكل المسؤول في كل سطر توزيع.');
        return;
      }
      let rowPiastres: bigint;
      try {
        rowPiastres = parseEgpToPiastres(row.amountEgp);
        if (rowPiastres <= 0n) throw new Error('non-positive');
      } catch {
        setErrorMessage('يرجى إدخال مبلغ صحيح أكبر من صفر في كل سطر توزيع.');
        return;
      }
      sum += rowPiastres;

      if (row.targetKind === 'FEE_CHARGE') {
        if (!row.feeChargeId) {
          setErrorMessage('يرجى اختيار قسط الأتعاب المستحق في سطر التوزيع.');
          return;
        }
        const key = `FEE_CHARGE:${row.feeChargeId}`;
        if (seenTargetKeys.has(key)) {
          setErrorMessage('لا يمكن تكرار نفس قسط الأتعاب في أكثر من سطر توزيع.');
          return;
        }
        seenTargetKeys.add(key);
        const charge = mergedOpenCharges.find((c) => c.id === row.feeChargeId);
        if (charge && rowPiastres > BigInt(charge.remainingPiastres)) {
          setErrorMessage(
            `المبلغ المخصص لقسط الأتعاب يتجاوز المتبقي (${formatEgpPiastres(charge.remainingPiastres)}).`
          );
          return;
        }
        builtDistributions.push({
          targetKind: 'FEE_CHARGE',
          matterId: row.matterId,
          clientMatterPartyId: row.clientMatterPartyId,
          feeChargeId: row.feeChargeId,
          amountPiastres: rowPiastres.toString(),
        });
      } else if (row.targetKind === 'EXPENSE') {
        if (!row.expenseId) {
          setErrorMessage('يرجى اختيار بند المصروف المسترد في سطر التوزيع.');
          return;
        }
        const key = `EXPENSE:${row.expenseId}`;
        if (seenTargetKeys.has(key)) {
          setErrorMessage('لا يمكن تكرار نفس بند المصروف في أكثر من سطر توزيع.');
          return;
        }
        seenTargetKeys.add(key);
        const exp = mergedOpenExpenses.find((x) => x.id === row.expenseId);
        if (exp && rowPiastres > BigInt(exp.remainingPiastres)) {
          setErrorMessage(
            `المبلغ المخصص للمصروف يتجاوز المتبقي (${formatEgpPiastres(exp.remainingPiastres)}).`
          );
          return;
        }
        builtDistributions.push({
          targetKind: 'EXPENSE',
          matterId: row.matterId,
          clientMatterPartyId: row.clientMatterPartyId,
          expenseId: row.expenseId,
          amountPiastres: rowPiastres.toString(),
        });
      } else if (
        row.targetKind === 'OPENING_FEE_LINE' ||
        row.targetKind === 'OPENING_EXPENSE_LINE'
      ) {
        if (!row.receivableLineId) {
          setErrorMessage('يرجى اختيار بند الرصيد الافتتاحي في سطر التوزيع.');
          return;
        }
        const key = `${row.targetKind}:${row.receivableLineId}`;
        if (seenTargetKeys.has(key)) {
          setErrorMessage('لا يمكن تكرار نفس بند الرصيد الافتتاحي في أكثر من سطر توزيع.');
          return;
        }
        seenTargetKeys.add(key);
        const opening = mergedOpeningLines.find((l) => l.lineId === row.receivableLineId);
        if (opening && rowPiastres > BigInt(opening.remainingPiastres)) {
          setErrorMessage(
            `المبلغ المخصص للرصيد الافتتاحي يتجاوز المتبقي (${formatEgpPiastres(opening.remainingPiastres)}).`
          );
          return;
        }
        builtDistributions.push({
          targetKind: row.targetKind,
          matterId: row.matterId,
          clientMatterPartyId: row.clientMatterPartyId,
          receivableLineId: row.receivableLineId,
          amountPiastres: rowPiastres.toString(),
        });
      } else {
        const key = `CLIENT_ADVANCE:${row.matterId}:${row.clientMatterPartyId}`;
        if (seenTargetKeys.has(key)) {
          setErrorMessage('لا يمكن تكرار بند الدفعة المقدمة لنفس الموكل ونفس الملف في التوزيع الواحد.');
          return;
        }
        seenTargetKeys.add(key);
        builtDistributions.push({
          targetKind: 'CLIENT_ADVANCE',
          matterId: row.matterId,
          clientMatterPartyId: row.clientMatterPartyId,
          amountPiastres: rowPiastres.toString(),
        });
      }
    }

    if (sum !== totalPiastres) {
      setErrorMessage(
        `مجموع التوزيعات (${formatEgpPiastres(sum)}) لا يطابق إجمالي المبلغ المدفوع (${formatEgpPiastres(totalPiastres)}).`
      );
      return;
    }

    const payload: PostMixedReceiptInput = {
      kind: 'MIXED_RECEIPT',
      payerPartyId: effectivePayerPartyId,
      transactionDate,
      paymentMethod,
      totalAmountPiastres: totalPiastres.toString(),
      reference: reference.trim() || null,
      description: description.trim() || undefined,
      distributions: builtDistributions,
      idempotencyKey: createClientIdempotencyKey(),
    };

    void submitPayload(payload);
  };

  if (!canWriteFinance) {
    return null;
  }

  const remainingToAllocate =
    totalEnteredPiastres !== null && distributionsSumPiastres !== null
      ? totalEnteredPiastres - distributionsSumPiastres
      : null;

  return (
    <section
      data-testid="mixed-receipt-section"
      className="bg-white rounded-[6px] border border-[#D5DFE3] p-4 sm:p-5 space-y-4"
      dir="rtl"
      lang="ar-EG"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-[#E8EEF1]">
        <div>
          <SectionHeading className="text-base sm:text-lg font-bold text-[#172A35]">
            توزيع دفعة مجمعة / سداد متعدد البنود أو الموكلين
          </SectionHeading>
          <p className="text-xs text-[#4D606A] mt-1">
            افتراضياً يتم التوزيع لموكل واحد، ويمكنك إضافة توزيع لموكل أو ملف آخر صراحةً مع تحديد الدافع الفعلي وإصدار إيصال موحد.
          </p>
        </div>
        <button
          type="button"
          data-testid="mixed-add-distribution-btn"
          disabled={isSubmitting || frozenPayload !== null}
          onClick={handleAddDistribution}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] rounded-[6px] text-xs font-semibold border border-[#1E566E] text-[#1E566E] hover:bg-[#F2F7F9] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:opacity-50"
        >
          <IconPlus className="w-4 h-4" />
          <span>{lockedMatterId ? 'إضافة بند توزيع آخر' : 'إضافة توزيع لموكل/ملف آخر'}</span>
        </button>
      </div>

      {errorMessage && (
        <div
          ref={errorAlertRef}
          tabIndex={-1}
          role="alert"
          data-testid="mixed-receipt-error"
          className="flex flex-col gap-2 p-3 rounded-[6px] bg-red-50 border border-red-200 text-xs sm:text-sm text-[#A4262C] focus:outline-none"
        >
          <div className="flex items-start gap-2">
            <IconWarning className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          {targetLoadError && !sessionExpired && (
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setTargetLoadError(false);
                setTargetRetryNonce((n) => n + 1);
              }}
              className="self-start inline-flex items-center px-3 py-1.5 rounded-[6px] bg-white border border-red-300 text-[#A4262C] text-xs font-bold hover:bg-red-100 min-h-[44px]"
            >
              إعادة المحاولة
            </button>
          )}
          {sessionExpired && (
            <NextLink
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              className="self-start inline-flex items-center px-3 py-2 rounded-[6px] bg-[#14566B] text-white text-xs font-bold hover:bg-[#0F4354] min-h-[44px]"
            >
              تسجيل الدخول في نافذة جديدة
            </NextLink>
          )}
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          data-testid="mixed-receipt-success"
          className="flex items-start gap-2 p-3 rounded-[6px] bg-emerald-50 border border-emerald-200 text-xs sm:text-sm text-[#1F5E3B]"
        >
          <IconCheck className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label
              htmlFor="mixed-payer"
              className="block text-sm font-semibold text-[#172A35] mb-1"
            >
              الدافع الفعلي
            </label>
            <select
              id="mixed-payer"
              data-testid="mixed-payer-select"
              disabled={isSubmitting || frozenPayload !== null}
              value={effectivePayerPartyId}
              onChange={(e) => {
                setHasUserChangedPayer(true);
                setPayerPartyId(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[6px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            >
              <option value="">اختر الدافع الفعلي...</option>
              {payerOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="mixed-date"
              className="block text-sm font-semibold text-[#172A35] mb-1"
            >
              تاريخ التحصيل
            </label>
            <input
              id="mixed-date"
              data-testid="mixed-date-input"
              type="date"
              dir="ltr"
              disabled={isSubmitting || frozenPayload !== null}
              value={transactionDate}
              onChange={(e) => {
                setTransactionDate(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[6px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>

          <div>
            <label
              htmlFor="mixed-method"
              className="block text-sm font-semibold text-[#172A35] mb-1"
            >
              طريقة السداد
            </label>
            <select
              id="mixed-method"
              data-testid="mixed-method-select"
              disabled={isSubmitting || frozenPayload !== null}
              value={paymentMethod}
              onChange={(e) => {
                setPaymentMethod(e.target.value as PaymentMethod);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[6px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            >
              {Object.entries(PAYMENT_METHOD_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="mixed-total"
              className="block text-sm font-semibold text-[#172A35] mb-1"
            >
              إجمالي المبلغ المدفوع (ج.م)
            </label>
            <input
              id="mixed-total"
              data-testid="mixed-total-input"
              type="text"
              inputMode="decimal"
              dir="ltr"
              disabled={isSubmitting || frozenPayload !== null}
              placeholder="3000"
              value={totalAmountEgp}
              onChange={(e) => {
                setTotalAmountEgp(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[6px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="mixed-reference"
              className="block text-sm font-semibold text-[#172A35] mb-1"
            >
              مرجع التحويل / الشيك (اختياري)
            </label>
            <input
              id="mixed-reference"
              data-testid="mixed-reference-input"
              type="text"
              dir="auto"
              maxLength={120}
              disabled={isSubmitting || frozenPayload !== null}
              value={reference}
              onChange={(e) => {
                setReference(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[6px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>
          <div>
            <label
              htmlFor="mixed-description"
              className="block text-sm font-semibold text-[#172A35] mb-1"
            >
              بيان الإيصال (اختياري)
            </label>
            <input
              id="mixed-description"
              data-testid="mixed-description-input"
              type="text"
              maxLength={500}
              disabled={isSubmitting || frozenPayload !== null}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setFrozenPayload(null);
              }}
              placeholder="تحصيل مجمع موزع"
              className="w-full min-h-[44px] rounded-[6px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>
        </div>

        <div className="space-y-3">
          {distributions.map((row, idx) => {
            const matterObj = selectableMatters.find((m) => m.matterId === row.matterId) ?? null;
            const clients = matterObj?.clients ?? [];
            const matterCharges = mergedOpenCharges.filter(
              (c) =>
                c.matterId === row.matterId &&
                c.clientMatterPartyId === row.clientMatterPartyId &&
                BigInt(c.remainingPiastres) > 0n
            );
            const matterExpenses = mergedOpenExpenses.filter(
              (e) =>
                e.matterId === row.matterId &&
                e.clientMatterPartyId === row.clientMatterPartyId &&
                BigInt(e.remainingPiastres) > 0n
            );
            const matterOpeningFees = mergedOpeningLines.filter(
              (l) =>
                !l.matterArchived &&
                l.matterId === row.matterId &&
                l.clientMatterPartyId === row.clientMatterPartyId &&
                l.accountType === 'FEE_RECEIVABLE' &&
                BigInt(l.remainingPiastres) > 0n
            );
            const matterOpeningExpenses = mergedOpeningLines.filter(
              (l) =>
                !l.matterArchived &&
                l.matterId === row.matterId &&
                l.clientMatterPartyId === row.clientMatterPartyId &&
                l.accountType === 'EXPENSE_RECEIVABLE' &&
                BigInt(l.remainingPiastres) > 0n
            );

            return (
              <div
                key={row.rowKey}
                data-testid={`mixed-dist-row-${idx}`}
                className="rounded-[6px] border border-[#D5DFE3] bg-[#F8FAFB] p-3 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#172A35]">
                    بند التوزيع رقم {idx + 1}
                  </span>
                  {distributions.length > 1 && (
                    <button
                      type="button"
                      disabled={isSubmitting || frozenPayload !== null}
                      onClick={() => handleRemoveDistribution(row.rowKey)}
                      className="inline-flex items-center px-2.5 min-h-[44px] text-xs font-semibold text-[#A4262C] hover:underline focus:outline-none focus:ring-2 focus:ring-[#A4262C] rounded disabled:opacity-50"
                    >
                      حذف البند
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  <div>
                    <label
                      htmlFor={`mixed-row-matter-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      ملف القضية
                    </label>
                    <select
                      id={`mixed-row-matter-${row.rowKey}`}
                      data-testid={`mixed-row-matter-${idx}`}
                      disabled={Boolean(lockedMatterId) || isSubmitting || frozenPayload !== null}
                      value={row.matterId}
                      onChange={(e) => {
                        const nextMatter = selectableMatters.find(
                          (m) => m.matterId === e.target.value
                        );
                        updateRow(row.rowKey, {
                          matterId: e.target.value,
                          clientMatterPartyId: nextMatter?.clients[0]?.clientMatterPartyId ?? '',
                          feeChargeId: '',
                          expenseId: '',
                          receivableLineId: '',
                        });
                      }}
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    >
                      <option value="">اختر الملف...</option>
                      {selectableMatters.map((m) => (
                        <option key={m.matterId} value={m.matterId}>
                          {m.fileCode} — {m.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor={`mixed-row-client-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      الموكل المدين / المستفيد
                    </label>
                    <select
                      id={`mixed-row-client-${row.rowKey}`}
                      data-testid={`mixed-row-client-${idx}`}
                      disabled={isSubmitting || frozenPayload !== null}
                      value={row.clientMatterPartyId}
                      onChange={(e) =>
                        updateRow(row.rowKey, {
                          clientMatterPartyId: e.target.value,
                          feeChargeId: '',
                          expenseId: '',
                          receivableLineId: '',
                        })
                      }
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    >
                      <option value="">اختر الموكل...</option>
                      {clients.map((c) => (
                        <option key={c.clientMatterPartyId} value={c.clientMatterPartyId}>
                          {c.partyName}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor={`mixed-row-kind-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      التصنيف المالي
                    </label>
                    <select
                      id={`mixed-row-kind-${row.rowKey}`}
                      data-testid={`mixed-row-kind-${idx}`}
                      disabled={isSubmitting || frozenPayload !== null}
                      value={row.targetKind}
                      onChange={(e) =>
                        updateRow(row.rowKey, {
                          targetKind: e.target.value as DistributionTargetKind,
                          feeChargeId: '',
                          expenseId: '',
                          receivableLineId: '',
                        })
                      }
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    >
                      <option value="FEE_CHARGE">قسط أتعاب مستحق</option>
                      <option value="OPENING_FEE_LINE">رصيد افتتاحي — أتعاب</option>
                      <option value="EXPENSE">مصروف قضية مسترد</option>
                      <option value="OPENING_EXPENSE_LINE">رصيد افتتاحي — مصاريف</option>
                      <option value="CLIENT_ADVANCE">دفعة مقدمة لحساب الموكل</option>
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor={`mixed-row-amount-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      المبلغ المخصص (ج.م)
                    </label>
                    <input
                      id={`mixed-row-amount-${row.rowKey}`}
                      data-testid={`mixed-row-amount-${idx}`}
                      type="text"
                      inputMode="decimal"
                      dir="ltr"
                      disabled={isSubmitting || frozenPayload !== null}
                      placeholder="1000"
                      value={row.amountEgp}
                      onChange={(e) => updateRow(row.rowKey, { amountEgp: e.target.value })}
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    />
                  </div>
                </div>

                {row.targetKind === 'FEE_CHARGE' && (
                  <div>
                    <label
                      htmlFor={`mixed-row-target-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      بند الأتعاب المستحق
                    </label>
                    <select
                      id={`mixed-row-target-${row.rowKey}`}
                      data-testid={`mixed-row-target-${idx}`}
                      disabled={isSubmitting || frozenPayload !== null}
                      value={row.feeChargeId}
                      onChange={(e) => {
                        const charge = matterCharges.find((c) => c.id === e.target.value);
                        updateRow(row.rowKey, {
                          feeChargeId: e.target.value,
                          amountEgp:
                            !row.amountEgp && charge
                              ? piastresToEgpDecimalString(charge.remainingPiastres)
                              : row.amountEgp,
                        });
                      }}
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    >
                      <option value="">اختر قسط الأتعاب...</option>
                      {matterCharges.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.description} — المتبقي {formatEgpPiastres(c.remainingPiastres)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {row.targetKind === 'EXPENSE' && (
                  <div>
                    <label
                      htmlFor={`mixed-row-target-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      بند المصروف المسترد
                    </label>
                    <select
                      id={`mixed-row-target-${row.rowKey}`}
                      data-testid={`mixed-row-target-${idx}`}
                      disabled={isSubmitting || frozenPayload !== null}
                      value={row.expenseId}
                      onChange={(e) => {
                        const exp = matterExpenses.find((x) => x.id === e.target.value);
                        updateRow(row.rowKey, {
                          expenseId: e.target.value,
                          amountEgp:
                            !row.amountEgp && exp
                              ? piastresToEgpDecimalString(exp.remainingPiastres)
                              : row.amountEgp,
                        });
                      }}
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    >
                      <option value="">اختر المصروف...</option>
                      {matterExpenses.map((exp) => (
                        <option key={exp.id} value={exp.id}>
                          {exp.description} — المتبقي {formatEgpPiastres(exp.remainingPiastres)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {(row.targetKind === 'OPENING_FEE_LINE' ||
                  row.targetKind === 'OPENING_EXPENSE_LINE') && (
                  <div>
                    <label
                      htmlFor={`mixed-row-target-${row.rowKey}`}
                      className="block text-sm font-medium text-[#4D606A] mb-1"
                    >
                      بند الرصيد الافتتاحي
                    </label>
                    <select
                      id={`mixed-row-target-${row.rowKey}`}
                      data-testid={`mixed-row-target-${idx}`}
                      disabled={isSubmitting || frozenPayload !== null}
                      value={row.receivableLineId}
                      onChange={(e) => {
                        const list =
                          row.targetKind === 'OPENING_FEE_LINE'
                            ? matterOpeningFees
                            : matterOpeningExpenses;
                        const found = list.find((l) => l.lineId === e.target.value);
                        updateRow(row.rowKey, {
                          receivableLineId: e.target.value,
                          amountEgp:
                            !row.amountEgp && found
                              ? piastresToEgpDecimalString(found.remainingPiastres)
                              : row.amountEgp,
                        });
                      }}
                      className="w-full rounded-[6px] border border-[#C3D1D7] bg-white px-2.5 py-1.5 min-h-[44px] text-base sm:text-sm text-[#172A35] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
                    >
                      <option value="">اختر الرصيد الافتتاحي...</option>
                      {(row.targetKind === 'OPENING_FEE_LINE'
                        ? matterOpeningFees
                        : matterOpeningExpenses
                      ).map((l) => (
                        <option key={l.lineId} value={l.lineId}>
                          {l.description} ({l.sourceReference}) — المتبقي{' '}
                          {formatEgpPiastres(l.remainingPiastres)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div
          data-testid="mixed-parity-summary"
          className="space-y-3 rounded-[6px] border border-[#D5DFE3] bg-[#F2F7F9] px-3 py-2.5 text-xs sm:text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <span>
                إجمالي المدفوع:{' '}
                <strong className="text-[#172A35]">
                  {totalEnteredPiastres !== null ? (
                    <>
                      <bdi dir="ltr">
                        {formatEgpPiastres(totalEnteredPiastres, { includeCurrency: false })}
                      </bdi>{' '}
                      <span>ج.م.</span>
                    </>
                  ) : (
                    '—'
                  )}
                </strong>
              </span>
              <span>
                مجموع التوزيعات:{' '}
                <strong className="text-[#172A35]">
                  {distributionsSumPiastres !== null ? (
                    <>
                      <bdi dir="ltr">
                        {formatEgpPiastres(distributionsSumPiastres, { includeCurrency: false })}
                      </bdi>{' '}
                      <span>ج.م.</span>
                    </>
                  ) : (
                    '—'
                  )}
                </strong>
              </span>
              <span>
                المتبقي للتوزيع:{' '}
                <strong
                  className={
                    totalEnteredPiastres !== null &&
                    totalEnteredPiastres > 0n &&
                    remainingToAllocate === 0n
                      ? 'text-[#1F5E3B]'
                      : 'text-[#A4262C]'
                  }
                >
                  {remainingToAllocate !== null ? (
                    <>
                      <bdi dir="ltr">
                        {formatEgpPiastres(remainingToAllocate, { includeCurrency: false })}
                      </bdi>{' '}
                      <span>ج.م.</span>
                    </>
                  ) : (
                    '—'
                  )}
                </strong>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {frozenPayload && !confirmDiscardFrozen && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setConfirmDiscardFrozen(true)}
                  className="px-3 py-2 min-h-[44px] rounded-[6px] border border-[#D5DFE3] text-[#4D606A] hover:text-[#172A35] text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1E566E] disabled:opacity-50"
                >
                  إلغاء المحاولة وتعديل البيانات
                </button>
              )}
              <button
                type="submit"
                data-testid="mixed-submit-btn"
                disabled={isSubmitting}
                className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[44px] rounded-[6px] bg-[#1E566E] text-white text-xs sm:text-sm font-semibold hover:bg-[#174356] disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-[#1E566E]"
              >
                {frozenPayload ? (
                  <>
                    <IconRefresh className="w-4 h-4" />
                    <span>{isSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة بنفس الطلب'}</span>
                  </>
                ) : (
                  <span>{isSubmitting ? 'جارٍ الترحيل وإصدار الإيصال...' : 'ترحيل التوزيع وإصدار إيصال موحد'}</span>
                )}
              </button>
            </div>
          </div>

          {distributions.some((r) => r.amountEgp.trim() && r.matterId && r.clientMatterPartyId) && (
            <div className="pt-2 border-t border-[#D5DFE3] text-xs text-[#4D606A] space-y-1">
              <p className="font-bold text-[#172A35]">
                ملخص الأثر قبل الترحيل (الدافع:{' '}
                {payerOptions.find((p) => p.id === effectivePayerPartyId)?.name ?? 'غير محدد'})
              </p>
              <ul className="list-disc list-inside space-y-0.5">
                {distributions.map((r) => {
                  const m = selectableMatters.find((item) => item.matterId === r.matterId);
                  const c = m?.clients.find((cl) => cl.clientMatterPartyId === r.clientMatterPartyId);
                  const kindAr =
                    r.targetKind === 'FEE_CHARGE' || r.targetKind === 'OPENING_FEE_LINE'
                      ? 'أتعاب'
                      : r.targetKind === 'EXPENSE' || r.targetKind === 'OPENING_EXPENSE_LINE'
                        ? 'مصروف مسترد'
                        : 'دفعة مقدمة';
                  const pVal = tryParseEgp(r.amountEgp);
                  if (!pVal || pVal <= 0n) return null;
                  return (
                    <li key={r.rowKey}>
                      {c?.partyName ?? 'موكل'} (<bdi dir="ltr">{m?.fileCode ?? ''}</bdi>) — {kindAr}:{' '}
                      <strong className="text-[#172A35]">
                        <bdi dir="ltr">{formatEgpPiastres(pVal, { includeCurrency: false })}</bdi>{' '}
                        <span>ج.م.</span>
                      </strong>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {confirmDiscardFrozen && frozenPayload && (
            <div
              role="alert"
              className="p-3 rounded-[6px] bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2"
            >
              <p className="font-bold">
                تنبيه: قد يكون الخادم قد سجّل هذا الإيصال المجمع أثناء انقطاع الاتصال. تحقق من السجل المالي قبل إلغاء المحاولة وإصدار مفتاح جديد.
              </p>
              <div className="flex flex-wrap gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => setConfirmDiscardFrozen(false)}
                  className="px-3 py-1.5 bg-white border border-amber-300 text-amber-950 rounded-[6px] font-semibold min-h-[44px]"
                >
                  الاحتفاظ بالطلب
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
        </div>
      </form>
    </section>
  );
}
