'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import NextLink from 'next/link';
import type {
  ClientStatementDTO,
  FeeAgreementDTO,
  FeeChargingMethod,
  FeeChargeDTO,
  FinanceOverviewDTO,
  OpeningReceivableLineDTO,
  PaymentMethod,
  ReceiptDTO,
  SelectableFinanceMatterDTO,
  TransactionDTO,
} from '@/modules/finance/finance-types';
import type { PartyPickerItemDTO } from '@/modules/pickers/picker-types';
import {
  SearchableRecordPicker,
  fetchPickerRecordById,
} from '@/components/ui/searchable-record-picker';
import { ExpensesAdvancesSection } from './expenses-advances-section';
import { FeeAdjustmentSection } from './fee-adjustment-section';
import { MixedReceiptSection } from './mixed-receipt-section';
import { OpeningBalanceSection } from './opening-balance-section';
import { TransactionRefundDialog } from './transaction-refund-dialog';
import { TransactionReversalDialog } from './transaction-reversal-dialog';
import {
  formatCairoDateArabic,
  formatCairoInstantArabic,
  getCairoTodayDateString,
} from '@/lib/cairo-date';
import { parseEgpToPiastres } from '@/lib/egp-money';
import { EgpAmount } from './finance-ui-helpers';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { DiwanCheckmark } from '@/components/diwan-motion';
import {
  isAuthErrorResponse,
  isUncertainMutationOutcome,
} from '@/components/productivity/productivity-ui-types';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import { useLeaveGuard } from '@/components/navigation-guard';
import {
  IconDocument,
  IconPlus,
  IconPrint,
  IconRefresh,
  IconWallet,
  IconWarning,
} from '@/components/stitch-icons';

const CHARGING_METHOD_LABELS: Record<FeeChargingMethod, string> = {
  FIXED: 'أتعاب مقطوعة',
  INSTALLMENTS: 'دفعات / أقساط محددة',
  HOURLY_ESTIMATE: 'تقدير بالساعات',
  OTHER: 'طريقة أخرى',
};

const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'نقداً',
  BANK_TRANSFER: 'تحويل بنكي',
  INSTAPAY: 'إنستاباي',
  CHEQUE: 'شيك',
  WALLET: 'محفظة إلكترونية',
  OTHER: 'أخرى',
};

const AGREEMENT_STATUS_LABELS: Record<FeeAgreementDTO['status'], string> = {
  DRAFT: 'مسودة (بلا أثر مالي)',
  APPROVED: 'معتمد ومرحّل',
  CANCELLED: 'ملغى',
};

const TRANSACTION_KIND_LABELS: Record<string, string> = {
  FEE_CHARGE: 'قيد إثبات استحقاق أتعاب',
  FEE_PAYMENT: 'سند تحصيل أتعاب',
  REIMBURSABLE_EXPENSE: 'مصروف قضية مسترد',
  EXPENSE_REIMBURSEMENT: 'سداد مصروف قضية مسترد',
  ADVANCE_RECEIPT: 'استلام دفعة مقدمة (عُهدة)',
  ADVANCE_SPEND: 'صرف من الدفعة المقدمة',
  ADVANCE_TO_FEE: 'تحويل صريح من الدفعة المقدمة للأتعاب',
  MIXED_RECEIPT: 'إيصال مجمع موزع على بنود وموكلين',
  OPENING_BALANCE: 'رصيد افتتاحي مراجَع للانتقال',
  REVERSAL: 'عكس قيد مالي خاطئ',
  REFUND: 'رد مبلغ فعلي (صرف نقدي)',
  FEE_ADJUSTMENT: 'تسوية أتعاب غير نقدية',
};

const ADMINISTRATIVE_NOTICE =
  'إيصال تحصيل إداري — للاستخدام الداخلي بالمكتب وليس مستنداً ضريبياً.';

function createClientIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `fin-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Pure BigInt parser delegating to canonical parseEgpToPiastres without throwing. */
function tryParseEgpToPiastres(raw: string): bigint | null {
  try {
    if (!raw.trim()) return null;
    return parseEgpToPiastres(raw);
  } catch {
    return null;
  }
}

function formatPiastresToInputEgp(piastresStr: string): string {
  const val = BigInt(piastresStr || '0');
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 100n;
  const frac = abs % 100n;
  const sign = neg ? '-' : '';
  return frac === 0n ? `${sign}${whole.toString()}` : `${sign}${whole.toString()}.${frac.toString().padStart(2, '0')}`;
}

type FinancePromptModalState =
  | { kind: 'pendingOpAlert' }
  | { kind: 'confirmMatterChange'; nextMatterId: string }
  | { kind: 'confirmClearPartyScope' }
  | { kind: 'confirmCancelFrozenPayment' }
  | null;

interface DraftInstallmentRow {
  key: string;
  description: string;
  dueDate: string;
  amountEgp: string;
}

interface FinanceWorkspaceProps {
  initialOverview: FinanceOverviewDTO;
  initialStatement?: ClientStatementDTO | null;
  initialPartyId?: string;
  initialTodayDate?: string;
  initialMattersTotal?: number;
  initialPayerPartiesTotal?: number;
  initialStatementPartiesTotal?: number;
  lockedMatterId?: string;
  isReadOnly?: boolean;
  canWriteFinance: boolean;
  headingLevel?: 'h2' | 'h3';
  onDataChanged?: () => void;
}

type FinancePartyOption = {
  id: string;
  name: string;
  archived?: boolean;
  primaryMatterFileCode?: string | null;
};

export function FinanceWorkspace({
  initialOverview,
  initialStatement = null,
  initialPartyId,
  initialTodayDate,
  initialMattersTotal,
  initialPayerPartiesTotal,
  initialStatementPartiesTotal,
  lockedMatterId,
  isReadOnly = false,
  canWriteFinance,
  headingLevel = 'h2',
  onDataChanged,
}: FinanceWorkspaceProps) {
  const SectionHeading = headingLevel;
  const SubHeading = headingLevel === 'h2' ? 'h3' : 'h4';
  const defaultDate = initialTodayDate ?? getCairoTodayDateString();

  const [overview, setOverview] = useState<FinanceOverviewDTO>(initialOverview);
  const [extraMattersById, setExtraMattersById] = useState<Record<string, SelectableFinanceMatterDTO & { archived?: boolean }>>({});
  const [extraPartiesById, setExtraPartiesById] = useState<Record<string, FinancePartyOption>>({});
  const [payTargetsByMatter, setPayTargetsByMatter] = useState<
    Record<string, { charges: FeeChargeDTO[]; openingLines: OpeningReceivableLineDTO[] }>
  >({});
  const [payTargetsErrorByMatter, setPayTargetsErrorByMatter] = useState<Record<string, string>>({});
  const [payTargetsRetryNonce, setPayTargetsRetryNonce] = useState(0);
  const [statementPartyLookupAttempted, setStatementPartyLookupAttempted] = useState<Record<string, boolean>>({});

  const [selectedMatterId, setSelectedMatterId] = useState<string>(
    lockedMatterId || initialOverview.selectedMatterSummary?.matterId || ''
  );
  const [activePartyId, setActivePartyId] = useState<string>(
    initialPartyId ?? initialStatement?.scope.partyId ?? ''
  );
  const [scopedPartyId, setScopedPartyId] = useState<string>(initialPartyId ?? '');
  const [matterResetGen, setMatterResetGen] = useState(0);
  const [isLoadingOverview, setIsLoadingOverview] = useState(false);
  const [actionError, setActionError] = useState<React.ReactNode | null>(null);
  const [actionNotice, setActionNotice] = useState<React.ReactNode | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [sessionExpired, setSessionExpired] = useState(false);
  const [promptModal, setPromptModal] = useState<FinancePromptModalState>(null);

  // Draft fee agreement form (supports create & DRAFT update)
  const [showDraftForm, setShowDraftForm] = useState(false);
  const [editingAgreementId, setEditingAgreementId] = useState<string | null>(null);
  const [editingAgreementVersion, setEditingAgreementVersion] = useState<number | null>(null);
  const [draftMatterId, setDraftMatterId] = useState<string>(
    lockedMatterId || initialOverview.selectedMatterSummary?.matterId || initialOverview.selectableMatters[0]?.matterId || ''
  );
  const [draftClientId, setDraftClientId] = useState<string>(
    initialOverview.selectableMatters.find(
      (m) =>
        m.matterId ===
        (lockedMatterId || initialOverview.selectedMatterSummary?.matterId || initialOverview.selectableMatters[0]?.matterId)
    )?.clients[0]?.clientMatterPartyId ||
      initialOverview.selectedMatterSummary?.clients[0]?.clientMatterPartyId ||
      ''
  );
  const [draftClientTouched, setDraftClientTouched] = useState(false);
  const [draftDescription, setDraftDescription] = useState('');
  const [draftTotalEgp, setDraftTotalEgp] = useState('');
  const [draftDate, setDraftDate] = useState(defaultDate);
  const [draftMethod, setDraftMethod] = useState<FeeChargingMethod>('INSTALLMENTS');
  const [draftNotes, setDraftNotes] = useState('');
  const [draftIdempotencyKey, setDraftIdempotencyKey] = useState(() => createClientIdempotencyKey());
  const [frozenDraftPayload, setFrozenDraftPayload] = useState<Record<string, unknown> | null>(null);
  const [isSavingDraft, setIsSavingDraft] = useState(false);

  // Approve agreement state
  const [approvingAgreementId, setApprovingAgreementId] = useState<string | null>(null);
  const [approveDate, setApproveDate] = useState(defaultDate);
  const [dateValidityErrors, setDateValidityErrors] = useState<Record<string, string>>({});
  const [approveDateErrorTrigger, setApproveDateErrorTrigger] = useState(0);
  const setDateValidityError = (key: string, isValid: boolean, error: string | null) => {
    setDateValidityErrors((prev) => {
      if (isValid) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      const msg = error ?? 'تاريخ غير صالح.';
      return prev[key] === msg ? prev : { ...prev, [key]: msg };
    });
  };
  const [approveInstallments, setApproveInstallments] = useState<DraftInstallmentRow[]>([]);
  const [approveIdempotencyKey, setApproveIdempotencyKey] = useState(() => createClientIdempotencyKey());
  const [frozenApprovePayload, setFrozenApprovePayload] = useState<{
    feeAgreementId: string;
    expectedVersion: number;
    transactionDate: string;
    installments: Array<{ description: string; dueDate: string | null; amountPiastres: string }>;
    idempotencyKey: string;
  } | null>(null);
  const [isApproving, setIsApproving] = useState(false);

  // Collect fee payment state
  const firstCharge = initialOverview.openCharges[0] ?? null;
  const firstOpeningFee =
    initialOverview.openingReceivableLines?.find(
      (l) => !l.matterArchived && l.accountType === 'FEE_RECEIVABLE' && BigInt(l.remainingPiastres) > 0n
    ) ?? null;
  const initialPayMatterId =
    lockedMatterId ||
    initialOverview.selectedMatterSummary?.matterId ||
    firstCharge?.matterId ||
    firstOpeningFee?.matterId ||
    initialOverview.selectableMatters[0]?.matterId ||
    '';
  const [payMatterId, setPayMatterId] = useState<string>(initialPayMatterId);
  const [payClientId, setPayClientId] = useState<string>(
    firstCharge?.clientMatterPartyId ||
      firstOpeningFee?.clientMatterPartyId ||
      initialOverview.selectedMatterSummary?.clients[0]?.clientMatterPartyId ||
      initialOverview.selectableMatters.find((m) => m.matterId === initialPayMatterId)?.clients[0]
        ?.clientMatterPartyId ||
      ''
  );
  const [payClientTouched, setPayClientTouched] = useState(false);
  const [payDate, setPayDate] = useState(defaultDate);
  const [payMethod, setPayMethod] = useState<PaymentMethod>('CASH');
  const [payAmountEgp, setPayAmountEgp] = useState('');
  const [payReference, setPayReference] = useState('');
  const [payDescription, setPayDescription] = useState('');
  const [chargeAllocations, setChargeAllocations] = useState<Record<string, string>>({});
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState(() => createClientIdempotencyKey());
  const [frozenPaymentPayload, setFrozenPaymentPayload] = useState<Record<string, unknown> | null>(null);
  const [isPostingPayment, setIsPostingPayment] = useState(false);

  // Statement & Receipt modal state
  const [statementClientKey, setStatementClientKey] = useState<string>('');
  const [loadedStatement, setLoadedStatement] = useState<ClientStatementDTO | null>(initialStatement);
  const [isLoadingStatement, setIsLoadingStatement] = useState(false);
  const [activeReceipt, setActiveReceipt] = useState<ReceiptDTO | null>(null);
  const [isLoadingReceipt, setIsLoadingReceipt] = useState(false);
  const [expensesDirty, setExpensesDirty] = useState(false);
  const [expensesPending, setExpensesPending] = useState(false);

  const [reversingTransaction, setReversingTransaction] = useState<TransactionDTO | null>(null);
  const [reversalDirty, setReversalDirty] = useState(false);
  const [reversalPending, setReversalPending] = useState(false);
  const reversalTriggerRef = useRef<HTMLElement | null>(null);

  const [refundingTransaction, setRefundingTransaction] = useState<TransactionDTO | null>(null);
  const [refundDirty, setRefundDirty] = useState(false);
  const [refundPending, setRefundPending] = useState(false);
  const refundTriggerRef = useRef<HTMLElement | null>(null);

  const [feeAdjDirty, setFeeAdjDirty] = useState(false);
  const [feeAdjPending, setFeeAdjPending] = useState(false);

  const [mixedDirty, setMixedDirty] = useState(false);
  const [mixedPending, setMixedPending] = useState(false);

  const [openingDirty, setOpeningDirty] = useState(false);
  const [openingPending, setOpeningPending] = useState(false);

  const [prevOverviewProps, setPrevOverviewProps] = useState({ initialOverview, lockedMatterId });
  if (
    prevOverviewProps.initialOverview !== initialOverview ||
    prevOverviewProps.lockedMatterId !== lockedMatterId
  ) {
    const lockedChanged = prevOverviewProps.lockedMatterId !== lockedMatterId;
    const selectedMatterChanged =
      prevOverviewProps.initialOverview.selectedMatterSummary?.matterId !==
      initialOverview.selectedMatterSummary?.matterId;
    setPrevOverviewProps({ initialOverview, lockedMatterId });
    if (lockedChanged || selectedMatterChanged || lockedMatterId || !selectedMatterId) {
      setOverview(initialOverview);
    }
    if (lockedChanged || selectedMatterChanged) {
      const nextMatter = lockedMatterId || initialOverview.selectedMatterSummary?.matterId || '';
      setSelectedMatterId(nextMatter);
      setPayMatterId(nextMatter || initialOverview.openCharges[0]?.matterId || '');
      setPayClientId('');
      setPayClientTouched(false);
      setDraftMatterId(nextMatter || initialOverview.selectableMatters[0]?.matterId || '');
      setDraftClientId('');
      setDraftClientTouched(false);
      setStatementClientKey('');
      setLoadedStatement(null);
      setChargeAllocations({});
      setSessionExpired(false);
    }
  }

  const errorBannerRef = useRef<HTMLDivElement>(null);
  const closeReceiptBtnRef = useRef<HTMLButtonElement>(null);
  const promptDismissBtnRef = useRef<HTMLButtonElement>(null);
  const promptReturnFocusRef = useRef<HTMLElement | null>(null);
  const submitBtnRef = useRef<HTMLButtonElement>(null);
  const lastFocusRef = useRef<HTMLElement | null>(null);

  const saveDraftSubmittingRef = useRef(false);
  const approveSubmittingRef = useRef(false);
  const paymentSubmittingRef = useRef(false);

  const overviewGenRef = useRef(0);
  const statementGenRef = useRef(0);
  const receiptGenRef = useRef(0);
  const overviewAbortRef = useRef<AbortController | null>(null);
  const statementAbortRef = useRef<AbortController | null>(null);
  const receiptAbortRef = useRef<AbortController | null>(null);
  const payTargetsGenRef = useRef(0);
  const knownMattersByIdRef = useRef<Set<string>>(new Set());
  const payMatterIdRef = useRef(payMatterId);
  useEffect(() => {
    payMatterIdRef.current = payMatterId;
  }, [payMatterId]);

  useEffect(() => {
    return () => {
      overviewAbortRef.current?.abort();
      statementAbortRef.current?.abort();
      receiptAbortRef.current?.abort();
    };
  }, []);

  const summary =
    overview.selectedMatterSummary &&
    (!selectedMatterId || overview.selectedMatterSummary.matterId === selectedMatterId)
      ? overview.selectedMatterSummary
      : null;
  const scopedSummary = scopedPartyId ? null : summary;
  const effectiveReadOnly =
    isReadOnly ||
    Boolean(overview.selectedMatterArchived) ||
    Boolean(summary?.matterArchived || summary?.matterStatus === 'ARCHIVED');

  const hasUnsavedInput = Boolean(
    (showDraftForm &&
      (draftDescription.trim() || draftTotalEgp.trim() || draftNotes.trim() || editingAgreementId !== null)) ||
      approvingAgreementId !== null ||
      payAmountEgp.trim() ||
      payReference.trim() ||
      payDescription.trim() ||
      Object.values(chargeAllocations).some((v) => v.trim() !== '') ||
      frozenPaymentPayload !== null ||
      frozenDraftPayload !== null ||
      frozenApprovePayload !== null ||
      expensesDirty ||
      reversalDirty ||
      refundDirty ||
      feeAdjDirty ||
      mixedDirty ||
      openingDirty
  );

  useLeaveGuard(
    hasUnsavedInput,
    isPostingPayment ||
      isApproving ||
      isSavingDraft ||
      Boolean(frozenPaymentPayload) ||
      Boolean(frozenDraftPayload) ||
      Boolean(frozenApprovePayload) ||
      expensesPending ||
      reversalPending ||
      refundPending ||
      feeAdjPending ||
      mixedPending ||
      openingPending
  );

  const focusFirstErrorTarget = (errors: Record<string, string>) => {
    requestAnimationFrame(() => {
      for (const key of Object.keys(errors)) {
        const directEl = document.getElementById(key);
        if (directEl) {
          directEl.scrollIntoView({ block: 'nearest' });
          directEl.focus();
          return;
        }
      }
      errorBannerRef.current?.scrollIntoView({ block: 'nearest' });
      errorBannerRef.current?.focus();
    });
  };

  const focusFrozenRetry = (retryTestId: string, fallbackTestId?: string) => {
    requestAnimationFrame(() => {
      const target =
        document.querySelector<HTMLElement>(`[data-testid="${retryTestId}"]`) ??
        (fallbackTestId ? document.querySelector<HTMLElement>(`[data-testid="${fallbackTestId}"]`) : null) ??
        errorBannerRef.current;
      if (target) {
        target.scrollIntoView({ block: 'nearest' });
        target.focus();
      }
    });
  };

  const refreshOverview = async (
    matterFilter: string,
    activeStatementClientId: string | null = loadedStatement?.scope.clientMatterPartyId ?? null,
    pageNumber: number = overview.page,
    statementPartyOverride?: string | null,
    partyScopeOverride?: string,
    refreshStatement: boolean = true
  ): Promise<FinanceOverviewDTO | null> => {
    overviewAbortRef.current?.abort();
    const controller = new AbortController();
    overviewAbortRef.current = controller;
    const gen = ++overviewGenRef.current;
    setIsLoadingOverview(true);
    setActionError(null);
    try {
      const searchParams = new URLSearchParams();
      if (matterFilter) searchParams.set('matterId', matterFilter);
      const effectivePartyScope =
        partyScopeOverride !== undefined ? partyScopeOverride : scopedPartyId;
      if (effectivePartyScope) searchParams.set('partyId', effectivePartyScope);
      if (pageNumber > 1) searchParams.set('page', String(pageNumber));
      const qs = searchParams.toString() ? `?${searchParams.toString()}` : '';
      const res = await fetch(`/api/finance${qs}`, { cache: 'no-store', signal: controller.signal });
      const json = await res.json().catch(() => null);
      if (controller.signal.aborted || gen !== overviewGenRef.current) return null;

      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة.');
        return null;
      }
      if (!res.ok || !json?.success) {
        setActionError(json?.error || 'تعذر تحديث البيانات المالية.');
        return null;
      }
      const next = json.data as FinanceOverviewDTO;
      setOverview(next);
      payTargetsGenRef.current += 1;
      setPayTargetsByMatter({});
      setPayTargetsErrorByMatter({});
      setSessionExpired(false);
      if (!lockedMatterId) {
        const payInSelectable =
          payMatterIdRef.current &&
          (next.selectableMatters.some((m) => m.matterId === payMatterIdRef.current) ||
            next.selectedMatterSummary?.matterId === payMatterIdRef.current ||
            knownMattersByIdRef.current.has(payMatterIdRef.current));
        if (!payInSelectable) {
          const fallbackOpening = next.openingReceivableLines?.find(
            (l) => !l.matterArchived && l.accountType === 'FEE_RECEIVABLE' && BigInt(l.remainingPiastres) > 0n
          );
          const fallbackMatter =
            next.openCharges[0]?.matterId ||
            fallbackOpening?.matterId ||
            next.selectableMatters[0]?.matterId ||
            '';
          const fallbackClient =
            next.openCharges[0]?.clientMatterPartyId ||
            fallbackOpening?.clientMatterPartyId ||
            next.selectableMatters.find((m) => m.matterId === fallbackMatter)?.clients[0]?.clientMatterPartyId ||
            '';
          setPayMatterId(fallbackMatter);
          setPayClientId(fallbackClient);
        }
      }
      const effectiveStatementPartyId =
        statementPartyOverride !== undefined
          ? statementPartyOverride
          : loadedStatement?.scope.partyId ?? null;
      if (
        refreshStatement &&
        (activeStatementClientId || effectiveStatementPartyId || loadedStatement?.scope.matterId)
      ) {
        statementAbortRef.current?.abort();
        const stmtController = new AbortController();
        statementAbortRef.current = stmtController;
        const stmtGen = ++statementGenRef.current;
        setIsLoadingStatement(true);
        try {
          const stmtQs = new URLSearchParams();
          if (activeStatementClientId) {
            stmtQs.set('clientMatterPartyId', activeStatementClientId);
          } else if (effectiveStatementPartyId) {
            stmtQs.set('partyId', effectiveStatementPartyId);
            if (loadedStatement?.scope.matterId) {
              stmtQs.set('matterId', loadedStatement.scope.matterId);
            }
          } else if (loadedStatement?.scope.matterId) {
            stmtQs.set('matterId', loadedStatement.scope.matterId);
          }
          const stmtRes = await fetch(
            `/api/finance/statement?${stmtQs.toString()}`,
            { cache: 'no-store', signal: stmtController.signal }
          );
          const stmtJson = await stmtRes.json().catch(() => null);
          if (stmtController.signal.aborted || gen !== overviewGenRef.current || stmtGen !== statementGenRef.current) return null;

          if (isAuthErrorResponse(stmtRes.status, stmtJson?.code)) {
            setSessionExpired(true);
            setLoadedStatement(null);
            setStatementClientKey('');
            setActivePartyId('');
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
            setActionError('انتهت الجلسة أثناء تحديث كشف الحساب. يرجى تسجيل الدخول في نافذة جديدة.');
            return next;
          }
          if (stmtRes.ok && stmtJson?.success) {
            setLoadedStatement(stmtJson.data as ClientStatementDTO);
          } else {
            setLoadedStatement(null);
            setStatementClientKey('');
            setActivePartyId('');
            setActionError(stmtJson?.error || 'تعذر تحديث كشف حساب الموكل.');
          }
        } catch {
          if (stmtController.signal.aborted || gen !== overviewGenRef.current || stmtGen !== statementGenRef.current) {
            return null;
          }
          setLoadedStatement(null);
          setStatementClientKey('');
          setActivePartyId('');
          setActionError('تعذر الاتصال لتحديث كشف حساب الموكل.');
          return next;
        } finally {
          if (stmtGen === statementGenRef.current) {
            setIsLoadingStatement(false);
          }
        }
      }
      return next;
    } catch {
      if (!controller.signal.aborted && gen === overviewGenRef.current) {
        setActionError('تعذر الاتصال لتحديث البيانات المالية.');
      }
      return null;
    } finally {
      if (gen === overviewGenRef.current) {
        setIsLoadingOverview(false);
      }
    }
  };

  const matterOptions = useMemo(() => {
    const map = new Map<string, SelectableFinanceMatterDTO & { archived?: boolean }>();
    if (summary) {
      map.set(summary.matterId, {
        matterId: summary.matterId,
        fileCode: summary.matterFileCode,
        title: summary.matterTitle,
        status: summary.matterStatus,
        archived: summary.matterArchived || summary.matterStatus === 'ARCHIVED',
        clients: summary.clients,
      });
    }
    for (const m of overview.selectableMatters) {
      if (!map.has(m.matterId)) {
        map.set(m.matterId, {
          ...m,
          archived: m.status === 'ARCHIVED',
        });
      }
    }
    for (const [id, m] of Object.entries(extraMattersById)) {
      if (!map.has(id)) {
        map.set(id, m);
      }
    }
    return Array.from(map.values());
  }, [overview.selectableMatters, summary, extraMattersById]);

  useEffect(() => {
    const set = new Set<string>();
    for (const m of matterOptions) set.add(m.matterId);
    knownMattersByIdRef.current = set;
  }, [matterOptions]);

  const partyOptions = useMemo<FinancePartyOption[]>(() => {
    const map = new Map<string, FinancePartyOption>();
    for (const p of overview.selectableParties ?? []) {
      map.set(p.id, { id: p.id, name: p.name });
    }
    for (const [id, p] of Object.entries(extraPartiesById)) {
      map.set(id, { ...(map.get(id) ?? {}), ...p });
    }
    if (loadedStatement?.scope.partyId && !map.has(loadedStatement.scope.partyId)) {
      map.set(loadedStatement.scope.partyId, {
        id: loadedStatement.scope.partyId,
        name: loadedStatement.scope.partyName || 'موكل',
      });
    }
    return Array.from(map.values());
  }, [overview.selectableParties, extraPartiesById, loadedStatement]);

  const statementPartyToResolve =
    loadedStatement?.scope.partyId &&
    !extraPartiesById[loadedStatement.scope.partyId] &&
    !(overview.selectableParties ?? []).some((p) => p.id === loadedStatement.scope.partyId) &&
    !statementPartyLookupAttempted[loadedStatement.scope.partyId]
      ? loadedStatement.scope.partyId
      : null;

  useEffect(() => {
    if (!statementPartyToResolve) return;
    const controller = new AbortController();
    void fetchPickerRecordById<PartyPickerItemDTO>(
      '/api/pickers/parties?context=finance_statement&includeArchived=true',
      statementPartyToResolve,
      controller.signal,
      { includeArchived: true }
    ).then((result) => {
      if (controller.signal.aborted) return;
      setStatementPartyLookupAttempted((prev) => ({ ...prev, [statementPartyToResolve]: true }));
      if (!result.ok) {
        if (result.authExpired) setSessionExpired(true);
        return;
      }
      if (result.item) {
        const resolved = result.item;
        setExtraPartiesById((prev) => ({ ...prev, [resolved.id]: resolved }));
      }
    });
    return () => controller.abort();
  }, [statementPartyToResolve]);

  const activeTotals = scopedSummary
    ? {
        feesChargedPiastres: scopedSummary.feesChargedPiastres,
        feesCollectedPiastres: scopedSummary.feesCollectedPiastres,
        feesDuePiastres: scopedSummary.feesDuePiastres,
        feesCashCollectedPiastres: scopedSummary.feesCashCollectedPiastres,
        feesSettledFromAdvancePiastres: scopedSummary.feesSettledFromAdvancePiastres,
        expensesDuePiastres: scopedSummary.expensesDuePiastres,
        expensesIncurredLawyerPiastres: scopedSummary.expensesIncurredLawyerPiastres,
        expensesReimbursedPiastres: scopedSummary.expensesReimbursedPiastres,
        expensesSpentFromAdvancePiastres: scopedSummary.expensesSpentFromAdvancePiastres,
        advanceAvailablePiastres: scopedSummary.advanceAvailablePiastres,
        advancesReceivedPiastres: scopedSummary.advancesReceivedPiastres,
        advancesSpentPiastres: scopedSummary.advancesSpentPiastres,
        advancesTransferredToFeesPiastres: scopedSummary.advancesTransferredToFeesPiastres,
        recordedCashNetPiastres: scopedSummary.recordedCashNetPiastres,
      }
    : overview.totals;

  const agreements = scopedSummary ? scopedSummary.agreements : overview.agreements;
  const allOpenCharges: FeeChargeDTO[] = scopedSummary
    ? scopedSummary.charges.filter((c) => BigInt(c.remainingPiastres) > 0n)
    : overview.openCharges;
  const allOpenOpeningFeeLines = (scopedSummary?.openingReceivableLines ?? overview.openingReceivableLines ?? []).filter(
    (l) => !l.matterArchived && l.accountType === 'FEE_RECEIVABLE' && BigInt(l.remainingPiastres) > 0n
  );
  const hasAnyOpenFeeTarget = allOpenCharges.length > 0 || allOpenOpeningFeeLines.length > 0;
  const transactions: TransactionDTO[] = scopedSummary ? scopedSummary.transactions : overview.recentTransactions;

  const effectivePayMatterId = lockedMatterId || payMatterId;
  const needsUnfilteredPayTargetsFetch = Boolean(
    !lockedMatterId &&
      !selectedMatterId &&
      !scopedSummary &&
      effectivePayMatterId &&
      (!summary || summary.matterId !== effectivePayMatterId) &&
      !(effectivePayMatterId in payTargetsByMatter) &&
      !(effectivePayMatterId in payTargetsErrorByMatter)
  );
  useEffect(() => {
    if (!needsUnfilteredPayTargetsFetch || !effectivePayMatterId) return;
    const targetMatterId = effectivePayMatterId;
    const gen = payTargetsGenRef.current;
    const controller = new AbortController();
    fetch(`/api/finance?matterId=${encodeURIComponent(targetMatterId)}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        const json = await res.json().catch(() => null);
        if (controller.signal.aborted || gen !== payTargetsGenRef.current) return;
        if (isAuthErrorResponse(res.status, json?.code)) {
          setSessionExpired(true);
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setPayTargetsErrorByMatter((prev) => ({
            ...prev,
            [targetMatterId]: 'انتهت صلاحية الجلسة أثناء تحميل بنود أتعاب الملف المختار.',
          }));
          return;
        }
        if (!res.ok || !json?.success || !json.data) {
          setPayTargetsErrorByMatter((prev) => ({
            ...prev,
            [targetMatterId]: json?.error || 'تعذر تحميل بنود الأتعاب المستحقة للملف المختار.',
          }));
          return;
        }
        const payload = json.data as FinanceOverviewDTO;
        setPayTargetsErrorByMatter((prev) => {
          if (!(targetMatterId in prev)) return prev;
          const next = { ...prev };
          delete next[targetMatterId];
          return next;
        });
        setPayTargetsByMatter((prev) => ({
          ...prev,
          [targetMatterId]: {
            charges: (payload.openCharges ?? []).filter((c) => c.matterId === targetMatterId),
            openingLines: (payload.openingReceivableLines ?? []).filter(
              (l) => l.matterId === targetMatterId
            ),
          },
        }));
      })
      .catch(() => {
        if (controller.signal.aborted || gen !== payTargetsGenRef.current) return;
        setPayTargetsErrorByMatter((prev) => ({
          ...prev,
          [targetMatterId]: 'تعذر الاتصال بالخادم لتحميل بنود الأتعاب للملف المختار.',
        }));
      });
    return () => controller.abort();
  }, [needsUnfilteredPayTargetsFetch, effectivePayMatterId, payTargetsRetryNonce]);

  const cachedPayTargets =
    !scopedSummary && !selectedMatterId && !lockedMatterId && effectivePayMatterId
      ? payTargetsByMatter[effectivePayMatterId]
      : undefined;
  const effectivePayOpenCharges = cachedPayTargets ? cachedPayTargets.charges : allOpenCharges;
  const effectivePayOpeningFeeLines = cachedPayTargets
    ? cachedPayTargets.openingLines.filter(
        (l) => !l.matterArchived && l.accountType === 'FEE_RECEIVABLE' && BigInt(l.remainingPiastres) > 0n
      )
    : allOpenOpeningFeeLines;

  const payMatterOption = matterOptions.find((m) => m.matterId === effectivePayMatterId);
  const payMatterClients =
    payMatterOption?.clients ??
    (summary && summary.matterId === effectivePayMatterId ? summary.clients : []);
  const defaultPayClientId =
    effectivePayOpenCharges.find((c) => c.matterId === effectivePayMatterId)?.clientMatterPartyId ||
    effectivePayOpeningFeeLines.find((l) => l.matterId === effectivePayMatterId)?.clientMatterPartyId ||
    payMatterClients[0]?.clientMatterPartyId ||
    '';
  const effectivePayClientId =
    payClientId && payMatterClients.some((c) => c.clientMatterPartyId === payClientId)
      ? payClientId
      : payClientTouched && payClientId === ''
        ? ''
        : defaultPayClientId;
  const payEligibleCharges =
    effectivePayMatterId && effectivePayClientId
      ? effectivePayOpenCharges.filter(
          (c) =>
            c.matterId === effectivePayMatterId &&
            c.clientMatterPartyId === effectivePayClientId
        )
      : [];
  const payEligibleOpeningFeeLines =
    effectivePayMatterId && effectivePayClientId
      ? effectivePayOpeningFeeLines.filter(
          (l) =>
            l.matterId === effectivePayMatterId &&
            l.clientMatterPartyId === effectivePayClientId
        )
      : [];

  const editingAgreement = editingAgreementId
    ? agreements.find((a) => a.id === editingAgreementId) ?? null
    : null;
  const draftMatterClients = useMemo(() => {
    const fromOption = matterOptions.find((m) => m.matterId === draftMatterId)?.clients;
    if (fromOption && fromOption.length > 0) return fromOption;
    if (summary && summary.matterId === draftMatterId && summary.clients.length > 0) {
      return summary.clients;
    }
    if (editingAgreement && editingAgreement.matterId === draftMatterId) {
      return [
        {
          clientMatterPartyId: editingAgreement.clientMatterPartyId,
          partyId: editingAgreement.clientPartyId,
          partyName: editingAgreement.clientName,
          isPrimaryContact: true,
          billingEnabled: true,
        },
      ];
    }
    return [];
  }, [matterOptions, draftMatterId, summary, editingAgreement]);

  const effectiveDraftClientId =
    draftClientId && draftMatterClients.some((c) => c.clientMatterPartyId === draftClientId)
      ? draftClientId
      : draftClientTouched && draftClientId === ''
        ? ''
        : draftMatterClients[0]?.clientMatterPartyId || '';

  const resetDraftFormState = () => {
    setShowDraftForm(false);
    setEditingAgreementId(null);
    setEditingAgreementVersion(null);
    setDraftClientTouched(false);
    setDraftDescription('');
    setDraftTotalEgp('');
    setDraftDate(getCairoTodayDateString());
    setDraftNotes('');
    setFrozenDraftPayload(null);
    setDraftIdempotencyKey(createClientIdempotencyKey());
    setSessionExpired(false);
  };

  const openEditDraftForm = (ag: FeeAgreementDTO) => {
    setApprovingAgreementId(null);
    setDateValidityErrors({});
    setFrozenApprovePayload(null);
    setEditingAgreementId(ag.id);
    setEditingAgreementVersion(ag.version);
    setDraftMatterId(ag.matterId);
    setDraftClientId(ag.clientMatterPartyId);
    setDraftClientTouched(false);
    setDraftDescription(ag.description);
    setDraftTotalEgp(formatPiastresToInputEgp(ag.totalAmountPiastres));
    setDraftDate(ag.agreementDate);
    setDraftMethod(ag.chargingMethod);
    setDraftNotes(ag.notes || '');
    setFrozenDraftPayload(null);
    setDraftIdempotencyKey(createClientIdempotencyKey());
    setShowDraftForm(true);
    setFieldErrors({});
    setActionError(null);
    setActionNotice(null);
    requestAnimationFrame(() => {
      const descEl = document.getElementById('draft-description-input');
      descEl?.scrollIntoView?.({ block: 'nearest' });
      descEl?.focus();
    });
  };

  const submitDraftRequest = async (payload: Record<string, unknown>) => {
    if (saveDraftSubmittingRef.current) return;
    saveDraftSubmittingRef.current = true;
    setIsSavingDraft(true);
    setActionError(null);
    setActionNotice(null);
    setFieldErrors({});
    try {
      const res = await fetch('/api/finance/agreements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        setFrozenDraftPayload(payload);
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة. افتح صفحة تسجيل الدخول وأعد المحاولة دون فقدان البيانات.');
        focusFrozenRetry('retry-draft-button', 'fallback-retry-draft-button');
        return;
      }
      if (!res.ok || !json?.success) {
        if (res.status >= 500 || isUncertainMutationOutcome(json?.code)) {
          setFrozenDraftPayload(payload);
          focusFrozenRetry('retry-draft-button', 'fallback-retry-draft-button');
        } else {
          setFrozenDraftPayload(null);
          setDraftIdempotencyKey(createClientIdempotencyKey());
          const mappedErrors: Record<string, string> = {};
          const srvErrors = json?.fieldErrors as Record<string, string> | undefined;
          if (srvErrors) {
            if (srvErrors.matterId) mappedErrors['draft-matter-select'] = srvErrors.matterId;
            if (srvErrors.clientMatterPartyId) mappedErrors['draft-client-select'] = srvErrors.clientMatterPartyId;
            if (srvErrors.description) mappedErrors['draft-description-input'] = srvErrors.description;
            if (srvErrors.totalAmountPiastres) mappedErrors['draft-total-egp-input'] = srvErrors.totalAmountPiastres;
            if (srvErrors.agreementDate) mappedErrors['draft-date-input'] = srvErrors.agreementDate;
            if (srvErrors.chargingMethod) mappedErrors['draft-method-select'] = srvErrors.chargingMethod;
            if (srvErrors.notes) mappedErrors['draft-notes-input'] = srvErrors.notes;
          }
          if (json?.code === 'CONCURRENCY_CONFLICT') {
            const refreshed = await refreshOverview(selectedMatterId);
            if (refreshed && editingAgreementId) {
              const pool = refreshed.selectedMatterSummary?.agreements ?? refreshed.agreements;
              const latestAg = pool.find((a) => a.id === editingAgreementId);
              if (latestAg && latestAg.status === 'DRAFT') {
                setEditingAgreementVersion(latestAg.version);
              }
            }
          }
          setFieldErrors(mappedErrors);
          focusFirstErrorTarget(mappedErrors);
        }
        setActionError(json?.error || 'تعذر حفظ مسودة اتفاق الأتعاب.');
        return;
      }
      setSessionExpired(false);
      setFrozenDraftPayload(null);
      setActionNotice(
        typeof payload.feeAgreementId === 'string'
          ? 'تم تحديث مسودة اتفاق الأتعاب بنجاح (بلا أثر مالي حتى الاعتماد).'
          : 'تم حفظ مسودة اتفاق الأتعاب بنجاح (بلا أثر مالي حتى الاعتماد).'
      );
      resetDraftFormState();
      await refreshOverview(selectedMatterId);
      onDataChanged?.();
    } catch {
      setFrozenDraftPayload(payload);
      setActionError('انقطع الاتصال أثناء حفظ مسودة الاتفاق. أعد المحاولة بنفس البيانات دون تكرار.');
      focusFrozenRetry('retry-draft-button', 'fallback-retry-draft-button');
    } finally {
      saveDraftSubmittingRef.current = false;
      setIsSavingDraft(false);
    }
  };

  const handleSaveDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWriteFinance || effectiveReadOnly || saveDraftSubmittingRef.current || isSavingDraft) return;
    if (frozenDraftPayload) {
      await submitDraftRequest(frozenDraftPayload);
      return;
    }
    setActionError(null);
    setActionNotice(null);
    setFieldErrors({});

    const nextErrors: Record<string, string> = {};
    if (!draftMatterId) {
      nextErrors['draft-matter-select'] = 'يرجى اختيار ملف القضية.';
    }
    if (!effectiveDraftClientId) {
      nextErrors['draft-client-select'] = 'يرجى اختيار الموكل المسؤول.';
    }
    if (!draftDescription.trim()) {
      nextErrors['draft-description-input'] = 'يرجى إدخال بيان أو وصف اتفاق الأتعاب.';
    }
    const parsedTotal = tryParseEgpToPiastres(draftTotalEgp);
    if (!parsedTotal) {
      nextErrors['draft-total-egp-input'] = 'يرجى إدخال مبلغ أتعاب صحيح وموجب بالجنيه المصري.';
    }
    if (!draftDate.trim()) {
      nextErrors['draft-date-input'] = 'يرجى تحديد تاريخ الاتفاق.';
    }
    if (Object.keys(nextErrors).length > 0 || !parsedTotal) {
      setSessionExpired(false);
      setFieldErrors(nextErrors);
      setActionError('يرجى مراجعة الحقول المطلوبة في نموذج اتفاق الأتعاب.');
      focusFirstErrorTarget(nextErrors);
      return;
    }

    const payload: Record<string, unknown> = {
      ...(editingAgreementId !== null && editingAgreementVersion !== null
        ? {
            feeAgreementId: editingAgreementId,
            expectedVersion: editingAgreementVersion,
          }
        : {}),
      matterId: draftMatterId,
      clientMatterPartyId: effectiveDraftClientId,
      description: draftDescription.trim(),
      totalAmountPiastres: parsedTotal.toString(),
      agreementDate: draftDate,
      chargingMethod: draftMethod,
      notes: draftNotes.trim() || null,
      idempotencyKey: draftIdempotencyKey,
    };

    await submitDraftRequest(payload);
  };

  const openApprovePanel = (ag: FeeAgreementDTO) => {
    resetDraftFormState();
    setApprovingAgreementId(ag.id);
    setDateValidityErrors({});
    setApproveDate(getCairoTodayDateString());
    setFrozenApprovePayload(null);
    setApproveIdempotencyKey(createClientIdempotencyKey());
    setApproveInstallments([
      {
        key: createClientIdempotencyKey(),
        description: ag.description,
        dueDate: ag.agreementDate,
        amountEgp: formatPiastresToInputEgp(ag.totalAmountPiastres),
      },
    ]);
    setFieldErrors({});
    setActionError(null);
    setActionNotice(null);
    setSessionExpired(false);
  };

  const approveInstallmentsLive = useMemo(() => {
    let sum = 0n;
    let hasInvalid = false;
    for (const row of approveInstallments) {
      if (!row.amountEgp.trim()) {
        hasInvalid = true;
        continue;
      }
      const parsed = tryParseEgpToPiastres(row.amountEgp);
      if (!parsed) {
        hasInvalid = true;
      } else {
        sum += parsed;
      }
    }
    return { sum, hasInvalid };
  }, [approveInstallments]);

  const submitApproveRequest = async (payload: {
    feeAgreementId: string;
    expectedVersion: number;
    transactionDate: string;
    installments: Array<{ description: string; dueDate: string | null; amountPiastres: string }>;
    idempotencyKey: string;
  }) => {
    if (approveSubmittingRef.current) return;
    approveSubmittingRef.current = true;
    setIsApproving(true);
    setActionError(null);
    setActionNotice(null);
    setFieldErrors({});
    try {
      const res = await fetch(`/api/finance/agreements/${encodeURIComponent(payload.feeAgreementId)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        setFrozenApprovePayload(payload);
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة أثناء اعتماد الاتفاق. سجل الدخول وأعد المحاولة بنفس الطلب.');
        focusFrozenRetry('retry-approve-button', 'fallback-retry-approve-button');
        return;
      }
      if (!res.ok || !json?.success) {
        if (res.status >= 500 || isUncertainMutationOutcome(json?.code)) {
          setFrozenApprovePayload(payload);
          focusFrozenRetry('retry-approve-button', 'fallback-retry-approve-button');
        } else {
          setFrozenApprovePayload(null);
          setApproveIdempotencyKey(createClientIdempotencyKey());
          const mappedErrors: Record<string, string> = {};
          if (json?.fieldErrors?.transactionDate) {
            mappedErrors['approve-tx-date'] = json.fieldErrors.transactionDate;
          }
          if (json?.fieldErrors && typeof json.fieldErrors === 'object') {
            for (const [k, v] of Object.entries(json.fieldErrors as Record<string, string>)) {
              if (!v) continue;
              const match = /^installments\.(\d+)\.(description|amountPiastres|dueDate)$/.exec(k);
              if (match) {
                const row = approveInstallments[Number(match[1])];
                if (row) {
                  const targetKey =
                    match[2] === 'description'
                      ? `inst-desc-${row.key}`
                      : match[2] === 'amountPiastres'
                        ? `inst-amt-${row.key}`
                        : `inst-due-${row.key}`;
                  mappedErrors[targetKey] = v;
                }
              } else if (k === 'installments' && approveInstallments[0]) {
                mappedErrors[`inst-amt-${approveInstallments[0].key}`] = v;
              }
            }
          }
          if (json?.code === 'CONCURRENCY_CONFLICT') {
            await refreshOverview(selectedMatterId);
          }
          setFieldErrors(mappedErrors);
          focusFirstErrorTarget(mappedErrors);
        }
        setActionError(json?.error || 'تعذر اعتماد اتفاق الأتعاب.');
        return;
      }
      const matchedAg = agreements.find((a) => a.id === payload.feeAgreementId);
      setSessionExpired(false);
      setFrozenApprovePayload(null);
      setApproveIdempotencyKey(createClientIdempotencyKey());
      setActionNotice(
        `تم اعتماد اتفاق الأتعاب وترحيل ${payload.installments.length} استحقاق مالي متوازن.`
      );
      setApprovingAgreementId(null);
      setDateValidityErrors({});
      if (matchedAg && !frozenPaymentPayload) {
        setPayMatterId(matchedAg.matterId);
        setPayClientId(matchedAg.clientMatterPartyId);
        setPayClientTouched(false);
      }
      if (!frozenPaymentPayload) {
        setChargeAllocations({});
      }
      await refreshOverview(selectedMatterId);
      onDataChanged?.();
    } catch {
      setFrozenApprovePayload(payload);
      setActionError('انقطع الاتصال أثناء اعتماد الاتفاق. يمكنك إعادة المحاولة بنفس الطلب دون تكرار.');
      focusFrozenRetry('retry-approve-button', 'fallback-retry-approve-button');
    } finally {
      approveSubmittingRef.current = false;
      setIsApproving(false);
    }
  };

  const handleApproveAgreement = async (ag: FeeAgreementDTO) => {
    if (!canWriteFinance || effectiveReadOnly || approveSubmittingRef.current || isApproving) return;
    if (frozenApprovePayload && frozenApprovePayload.feeAgreementId === ag.id) {
      await submitApproveRequest(frozenApprovePayload);
      return;
    }
    setActionError(null);
    setActionNotice(null);
    setFieldErrors({});

    const parsedRows: Array<{ description: string; dueDate: string | null; amountPiastres: string }> = [];
    const nextErrors: Record<string, string> = {};
    let sum = 0n;
    for (const row of approveInstallments) {
      if (!row.description.trim()) {
        nextErrors[`inst-desc-${row.key}`] = 'وصف البند مطلوب';
      }
      const amt = tryParseEgpToPiastres(row.amountEgp);
      if (!amt) {
        nextErrors[`inst-amt-${row.key}`] = 'أدخل مبلغاً صحيحاً وموجباً';
      }
      if (dateValidityErrors[`inst-due-${row.key}`]) {
        nextErrors[`inst-due-${row.key}`] = dateValidityErrors[`inst-due-${row.key}`];
      }
      if (amt && row.description.trim()) {
        sum += amt;
        parsedRows.push({
          description: row.description.trim(),
          dueDate: row.dueDate.trim() || null,
          amountPiastres: amt.toString(),
        });
      }
    }
    if (dateValidityErrors['approve-tx-date']) {
      nextErrors['approve-tx-date'] = dateValidityErrors['approve-tx-date'];
    }

    if (Object.keys(nextErrors).length > 0) {
      const hasDateValidityError = Boolean(
        dateValidityErrors['approve-tx-date'] ||
          approveInstallments.some((row) => dateValidityErrors[`inst-due-${row.key}`])
      );
      if (hasDateValidityError) {
        setApproveDateErrorTrigger((c) => c + 1);
      }
      setSessionExpired(false);
      setFieldErrors(nextErrors);
      setActionError(
        hasDateValidityError
          ? 'تحقق من صحة التواريخ المدخلة قبل اعتماد الاتفاق.'
          : 'يجب أن يحتوي كل قسط على وصف صحيح ومبلغ موجب.'
      );
      focusFirstErrorTarget(nextErrors);
      return;
    }

    if (sum !== BigInt(ag.totalAmountPiastres)) {
      setSessionExpired(false);
      setActionError(
        <>
          مجموع الأقساط (<EgpAmount piastres={sum} />) يجب أن يساوي إجمالي الاتفاق (
          <EgpAmount piastres={ag.totalAmountPiastres} />).
        </>
      );
      const firstInstAmtId = approveInstallments[0] ? `inst-amt-${approveInstallments[0].key}` : null;
      focusFirstErrorTarget(firstInstAmtId ? { [firstInstAmtId]: 'sum' } : {});
      return;
    }

    const payload = {
      feeAgreementId: ag.id,
      expectedVersion: ag.version,
      transactionDate: approveDate,
      installments: parsedRows,
      idempotencyKey: approveIdempotencyKey,
    };

    await submitApproveRequest(payload);
  };

  // Compute current payment & live pre-save preview using BigInt only
  const parsedPaymentAmount = tryParseEgpToPiastres(payAmountEgp);
  const invalidAllocationChargeIds: string[] = [];
  const overAllocatedChargeIds: string[] = [];
  const resolvedAllocations: Array<{
    feeChargeId?: string;
    openingReceivableLineId?: string;
    amountPiastres: bigint;
  }> = [];
  let hasExplicitAllocationInput = false;

  for (const ch of payEligibleCharges) {
    const rawAlloc = chargeAllocations[ch.id];
    if (rawAlloc !== undefined && rawAlloc.trim() !== '') {
      hasExplicitAllocationInput = true;
      const parsedAlloc = tryParseEgpToPiastres(rawAlloc);
      if (!parsedAlloc) {
        invalidAllocationChargeIds.push(ch.id);
      } else {
        resolvedAllocations.push({ feeChargeId: ch.id, amountPiastres: parsedAlloc });
        if (parsedAlloc > BigInt(ch.remainingPiastres)) {
          overAllocatedChargeIds.push(ch.id);
        }
      }
    }
  }

  for (const ol of payEligibleOpeningFeeLines) {
    const allocKey = `opening-${ol.lineId}`;
    const rawAlloc = chargeAllocations[allocKey];
    if (rawAlloc !== undefined && rawAlloc.trim() !== '') {
      hasExplicitAllocationInput = true;
      const parsedAlloc = tryParseEgpToPiastres(rawAlloc);
      if (!parsedAlloc) {
        invalidAllocationChargeIds.push(allocKey);
      } else {
        resolvedAllocations.push({ openingReceivableLineId: ol.lineId, amountPiastres: parsedAlloc });
        if (parsedAlloc > BigInt(ol.remainingPiastres)) {
          overAllocatedChargeIds.push(allocKey);
        }
      }
    }
  }

  if (
    payEligibleCharges.length === 1 &&
    payEligibleOpeningFeeLines.length === 0 &&
    !(payEligibleCharges[0].id in chargeAllocations) &&
    payAmountEgp.trim() !== '' &&
    parsedPaymentAmount !== null
  ) {
    const singleCh = payEligibleCharges[0];
    resolvedAllocations.push({
      feeChargeId: singleCh.id,
      amountPiastres: parsedPaymentAmount,
    });
    if (parsedPaymentAmount > BigInt(singleCh.remainingPiastres)) {
      overAllocatedChargeIds.push(singleCh.id);
    }
  } else if (
    payEligibleCharges.length === 0 &&
    payEligibleOpeningFeeLines.length === 1 &&
    !(`opening-${payEligibleOpeningFeeLines[0].lineId}` in chargeAllocations) &&
    payAmountEgp.trim() !== '' &&
    parsedPaymentAmount !== null
  ) {
    const singleOl = payEligibleOpeningFeeLines[0];
    resolvedAllocations.push({
      openingReceivableLineId: singleOl.lineId,
      amountPiastres: parsedPaymentAmount,
    });
    if (parsedPaymentAmount > BigInt(singleOl.remainingPiastres)) {
      overAllocatedChargeIds.push(`opening-${singleOl.lineId}`);
    }
  }

  const effectiveAllocTotal = resolvedAllocations.reduce((acc, a) => acc + a.amountPiastres, 0n);
  const totalEligibleDue =
    payEligibleCharges.reduce((acc, ch) => acc + BigInt(ch.remainingPiastres), 0n) +
    payEligibleOpeningFeeLines.reduce((acc, ol) => acc + BigInt(ol.remainingPiastres), 0n);
  const previewRemainingAfter =
    parsedPaymentAmount !== null ? totalEligibleDue - parsedPaymentAmount : null;

  const submitPaymentRequest = async (payload: Record<string, unknown>) => {
    if (paymentSubmittingRef.current) return;
    paymentSubmittingRef.current = true;
    setIsPostingPayment(true);
    setActionError(null);
    setActionNotice(null);
    setFieldErrors({});
    try {
      const res = await fetch('/api/finance/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        setFrozenPaymentPayload(payload);
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة بنفس الطلب.');
        focusFrozenRetry('retry-payment-button', 'inline-retry-payment-button');
        return;
      }
      if (!res.ok || !json?.success) {
        if (res.status >= 500 || isUncertainMutationOutcome(json?.code)) {
          setFrozenPaymentPayload(payload);
          focusFrozenRetry('retry-payment-button', 'inline-retry-payment-button');
        } else {
          // Validation / over-allocation error: release frozen payload so user can fix input with a fresh key
          setFrozenPaymentPayload(null);
          setPaymentIdempotencyKey(createClientIdempotencyKey());
          const mappedErrors: Record<string, string> = {};
          const srvErrors = json?.fieldErrors as Record<string, string> | undefined;
          if (srvErrors) {
            if (srvErrors.matterId) mappedErrors['pay-matter-select'] = srvErrors.matterId;
            if (srvErrors.clientMatterPartyId) mappedErrors['pay-client-select'] = srvErrors.clientMatterPartyId;
            if (srvErrors.totalAmountPiastres) mappedErrors['pay-amount-egp-input'] = srvErrors.totalAmountPiastres;
            if (srvErrors.paymentMethod) mappedErrors['pay-method-select'] = srvErrors.paymentMethod;
            if (srvErrors.transactionDate) mappedErrors['pay-date-input'] = srvErrors.transactionDate;
            if (srvErrors.reference) mappedErrors['pay-reference-input'] = srvErrors.reference;
            if (srvErrors.description) mappedErrors['pay-description-input'] = srvErrors.description;
          }
          if (json?.code === 'CONCURRENCY_CONFLICT') {
            await refreshOverview(selectedMatterId);
          }
          setFieldErrors(mappedErrors);
          focusFirstErrorTarget(mappedErrors);
        }
        setActionError(json?.error || 'تعذر تسجيل الدفعة المالية.');
        return;
      }

      const data = json.data as { receipt: ReceiptDTO; matterSummary: { feesDuePiastres: string } };
      setSessionExpired(false);
      setFrozenPaymentPayload(null);
      setPaymentIdempotencyKey(createClientIdempotencyKey());
      setPayAmountEgp('');
      setPayReference('');
      setPayDescription('');
      setPayDate(getCairoTodayDateString());
      setChargeAllocations({});
      setActionNotice(
        <>
          تم تحصيل <EgpAmount piastres={data.receipt.amountPiastres} /> وإصدار الإيصال رقم{' '}
          <bdi dir="ltr">{data.receipt.receiptNumber}</bdi>. باقي الأتعاب:{' '}
          <EgpAmount piastres={data.receipt.headerSnapshot.feesRemainingAfterPiastres} />.
        </>
      );
      receiptGenRef.current += 1;
      setActiveReceipt(data.receipt);
      await refreshOverview(selectedMatterId);
      onDataChanged?.();
    } catch {
      setFrozenPaymentPayload(payload);
      setActionError('انقطع الاتصال قبل تأكيد الحفظ. اضغط "إعادة المحاولة بنفس الطلب" لضمان عدم التكرار.');
      focusFrozenRetry('retry-payment-button', 'inline-retry-payment-button');
    } finally {
      paymentSubmittingRef.current = false;
      setIsPostingPayment(false);
    }
  };

  const handleSubmitPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWriteFinance || effectiveReadOnly || paymentSubmittingRef.current || isPostingPayment) return;

    if (frozenPaymentPayload) {
      await submitPaymentRequest(frozenPaymentPayload);
      return;
    }

    const nextErrors: Record<string, string> = {};
    if (!effectivePayMatterId) {
      nextErrors['pay-matter-select'] = 'يرجى تحديد الملف.';
    }
    if (!effectivePayClientId) {
      nextErrors['pay-client-select'] = 'يرجى تحديد الموكل المسؤول.';
    }
    if (!parsedPaymentAmount) {
      nextErrors['pay-amount-egp-input'] = 'يرجى إدخال مبلغ تحصيل صحيح وموجب بالجنيه المصري.';
    }
    if (!payDate.trim()) {
      nextErrors['pay-date-input'] = 'يرجى تحديد تاريخ التحصيل.';
    }
    for (const chId of invalidAllocationChargeIds) {
      nextErrors[`alloc-${chId}`] = 'قيمة توزيع غير صالحة';
    }
    for (const chId of overAllocatedChargeIds) {
      nextErrors[`alloc-${chId}`] = 'تتجاوز الرصيد المتبقي للبند';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setActionError(
        !parsedPaymentAmount
          ? 'يرجى إدخال مبلغ تحصيل صحيح وموجب بالجنيه المصري.'
          : invalidAllocationChargeIds.length > 0
          ? 'يرجى تصحيح قيم التوزيع غير الصالحة على البنود.'
          : overAllocatedChargeIds.length > 0
          ? 'المبلغ الموزع على أحد البنود يتجاوز الرصيد المتبقي المستحق عليه.'
          : 'يرجى استكمال وتصحيح بيانات الدفعة المالية.'
      );
      focusFirstErrorTarget(nextErrors);
      return;
    }

    if ((payEligibleCharges.length === 0 && payEligibleOpeningFeeLines.length === 0) || resolvedAllocations.length === 0) {
      setSessionExpired(false);
      setActionError('يرجى تحديد البند أو القسط المخصص له هذه الدفعة.');
      const firstAllocId = payEligibleCharges[0]
        ? `alloc-${payEligibleCharges[0].id}`
        : payEligibleOpeningFeeLines[0]
          ? `alloc-opening-${payEligibleOpeningFeeLines[0].lineId}`
          : null;
      focusFirstErrorTarget(
        firstAllocId
          ? { [firstAllocId]: 'alloc', 'pay-amount-egp-input': 'amount' }
          : { 'pay-amount-egp-input': 'amount' }
      );
      return;
    }
    if (!parsedPaymentAmount || effectiveAllocTotal !== parsedPaymentAmount) {
      setSessionExpired(false);
      setFieldErrors({ 'pay-amount-egp-input': 'لا يطابق مجموع التوزيعات' });
      setActionError(
        <>
          مجموع التوزيع على البنود (<EgpAmount piastres={effectiveAllocTotal} />) يجب أن يطابق مبلغ الدفعة (
          <EgpAmount piastres={parsedPaymentAmount ?? 0n} />).
        </>
      );
      focusFirstErrorTarget({ 'pay-amount-egp-input': 'لا يطابق مجموع التوزيعات' });
      return;
    }

    const payload = {
      kind: 'FEE_PAYMENT',
      matterId: effectivePayMatterId,
      clientMatterPartyId: effectivePayClientId,
      transactionDate: payDate,
      paymentMethod: payMethod,
      totalAmountPiastres: parsedPaymentAmount.toString(),
      reference: payReference.trim() || null,
      description: payDescription.trim() || 'تحصيل دفعة أتعاب محاماة',
      allocations: resolvedAllocations.map((a) => ({
        ...(a.feeChargeId
          ? { feeChargeId: a.feeChargeId }
          : { openingReceivableLineId: a.openingReceivableLineId }),
        amountPiastres: a.amountPiastres.toString(),
      })),
      idempotencyKey: paymentIdempotencyKey,
    };

    lastFocusRef.current = submitBtnRef.current ?? (document.activeElement as HTMLElement | null);
    await submitPaymentRequest(payload);
  };

  const handleOpenReceipt = async (receiptId: string, triggerEl: HTMLElement) => {
    receiptAbortRef.current?.abort();
    const controller = new AbortController();
    receiptAbortRef.current = controller;
    const gen = ++receiptGenRef.current;
    lastFocusRef.current = triggerEl;
    setIsLoadingReceipt(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/finance/receipts/${encodeURIComponent(receiptId)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      const json = await res.json().catch(() => null);
      if (controller.signal.aborted || gen !== receiptGenRef.current) return;

      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        setActiveReceipt(null);
        setLoadedStatement(null);
        setStatementClientKey('');
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة.');
        return;
      }
      if (!res.ok || !json?.success) {
        setActionError(json?.error || 'تعذر تحميل بيانات الإيصال.');
        return;
      }
      setSessionExpired(false);
      setActiveReceipt(json.data as ReceiptDTO);
    } catch {
      if (!controller.signal.aborted && gen === receiptGenRef.current) {
        setActionError('تعذر الاتصال لعرض الإيصال.');
      }
    } finally {
      if (gen === receiptGenRef.current) {
        setIsLoadingReceipt(false);
      }
    }
  };

  const handleLoadClientStatement = async (clientMatterPartyId: string) => {
    statementAbortRef.current?.abort();
    const gen = ++statementGenRef.current;
    setStatementClientKey(clientMatterPartyId);
    setActivePartyId('');
    if (!clientMatterPartyId) {
      setLoadedStatement(null);
      setIsLoadingStatement(false);
      return;
    }
    const controller = new AbortController();
    statementAbortRef.current = controller;
    setIsLoadingStatement(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/finance/statement?clientMatterPartyId=${encodeURIComponent(clientMatterPartyId)}`,
        { cache: 'no-store', signal: controller.signal }
      );
      const json = await res.json().catch(() => null);
      if (controller.signal.aborted || gen !== statementGenRef.current) return;

      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        setLoadedStatement(null);
        setStatementClientKey('');
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة.');
        return;
      }
      if (!res.ok || !json?.success) {
        setLoadedStatement(null);
        setStatementClientKey('');
        setActionError(json?.error || 'تعذر تحميل كشف حساب الموكل.');
        return;
      }
      setSessionExpired(false);
      setLoadedStatement(json.data as ClientStatementDTO);
    } catch {
      if (!controller.signal.aborted && gen === statementGenRef.current) {
        setLoadedStatement(null);
        setStatementClientKey('');
        setActionError('تعذر الاتصال لتحميل كشف حساب الموكل.');
      }
    } finally {
      if (gen === statementGenRef.current) {
        setIsLoadingStatement(false);
      }
    }
  };

  const handleLoadPartyStatement = async (partyId: string) => {
    statementAbortRef.current?.abort();
    const gen = ++statementGenRef.current;
    setActivePartyId(partyId);
    setStatementClientKey('');
    if (!partyId) {
      setLoadedStatement(null);
      setIsLoadingStatement(false);
      return;
    }
    const controller = new AbortController();
    statementAbortRef.current = controller;
    setIsLoadingStatement(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/finance/statement?partyId=${encodeURIComponent(partyId)}`,
        { cache: 'no-store', signal: controller.signal }
      );
      const json = await res.json().catch(() => null);
      if (controller.signal.aborted || gen !== statementGenRef.current) return;

      if (isAuthErrorResponse(res.status, json?.code)) {
        setSessionExpired(true);
        setLoadedStatement(null);
        setActivePartyId('');
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        setActionError('انتهت الجلسة. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة المحاولة.');
        return;
      }
      if (!res.ok || !json?.success) {
        setLoadedStatement(null);
        setActivePartyId('');
        setActionError(json?.error || 'تعذر تحميل كشف حساب الموكل الموحد.');
        return;
      }
      setSessionExpired(false);
      setLoadedStatement(json.data as ClientStatementDTO);
    } catch {
      if (!controller.signal.aborted && gen === statementGenRef.current) {
        setLoadedStatement(null);
        setActivePartyId('');
        setActionError('تعذر الاتصال لتحميل كشف حساب الموكل الموحد.');
      }
    } finally {
      if (gen === statementGenRef.current) {
        setIsLoadingStatement(false);
      }
    }
  };

  const applyMatterFilterChange = (
    nextId: string,
    targetMatterOverride?: SelectableFinanceMatterDTO & { archived?: boolean }
  ) => {
    const prevMatterId = selectedMatterId;
    const prevScopedPartyId = scopedPartyId;
    const targetMatter =
      targetMatterOverride ??
      (nextId ? matterOptions.find((item) => item.matterId === nextId) : undefined);
    const shouldClearPartyScope = Boolean(
      scopedPartyId &&
        nextId &&
        targetMatter &&
        !targetMatter.clients.some((c) => c.partyId === scopedPartyId)
    );
    statementAbortRef.current?.abort();
    statementGenRef.current += 1;
    setIsLoadingStatement(false);
    setSessionExpired(false);
    setSelectedMatterId(nextId);
    if (shouldClearPartyScope) {
      setScopedPartyId('');
    }
    setStatementClientKey('');
    setActivePartyId('');
    setLoadedStatement(null);
    setChargeAllocations({});
    setApprovingAgreementId(null);
    setDateValidityErrors({});
    if (hasUnsavedInput) {
      resetDraftFormState();
      setPayAmountEgp('');
      setPayReference('');
      setPayDescription('');
      setFieldErrors({});
      setActionError(null);
      setActionNotice(null);
      setFeeAdjDirty(false);
      setMixedDirty(false);
      setOpeningDirty(false);
      setExpensesDirty(false);
      setMatterResetGen((g) => g + 1);
    }
    if (nextId) {
      setPayMatterId(nextId);
      if (editingAgreementId === null || hasUnsavedInput) {
        setDraftMatterId(nextId);
      }
      const m = matterOptions.find((item) => item.matterId === nextId);
      const firstCid = m?.clients[0]?.clientMatterPartyId || '';
      setPayClientId(firstCid);
      setPayClientTouched(false);
      if (editingAgreementId === null || hasUnsavedInput) {
        setDraftClientId(firstCid);
        setDraftClientTouched(false);
      }
    } else {
      const activeMatters = overview.selectableMatters;
      const fallbackOpening = overview.openingReceivableLines?.find(
        (l) => !l.matterArchived && l.accountType === 'FEE_RECEIVABLE' && BigInt(l.remainingPiastres) > 0n
      );
      const fallbackPayMatterId =
        overview.openCharges[0]?.matterId ||
        fallbackOpening?.matterId ||
        activeMatters[0]?.matterId ||
        '';
      const fallbackPayClientId =
        overview.openCharges[0]?.clientMatterPartyId ||
        fallbackOpening?.clientMatterPartyId ||
        activeMatters.find((item) => item.matterId === fallbackPayMatterId)?.clients[0]?.clientMatterPartyId ||
        '';
      setPayMatterId(fallbackPayMatterId);
      setPayClientId(fallbackPayClientId);
      setPayClientTouched(false);
      if (editingAgreementId === null || hasUnsavedInput) {
        const firstMatter = activeMatters[0];
        setDraftMatterId(firstMatter?.matterId || '');
        setDraftClientId(firstMatter?.clients[0]?.clientMatterPartyId || '');
        setDraftClientTouched(false);
      }
    }
    void refreshOverview(nextId, null, 1, null, shouldClearPartyScope ? '' : undefined, false).then((res) => {
      if (!res) {
        setSelectedMatterId(prevMatterId);
        if (shouldClearPartyScope) {
          setScopedPartyId(prevScopedPartyId);
        }
        return;
      }
      if (shouldClearPartyScope && typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        if (url.searchParams.has('partyId')) {
          url.searchParams.delete('partyId');
          const nextUrl = url.searchParams.toString()
            ? `${url.pathname}?${url.searchParams.toString()}`
            : url.pathname;
          window.history.replaceState(null, '', nextUrl);
        }
      }
    });
  };

  const applyClearPartyScope = () => {
    statementAbortRef.current?.abort();
    statementGenRef.current += 1;
    setIsLoadingStatement(false);
    setSessionExpired(false);
    setScopedPartyId('');
    setActivePartyId('');
    setStatementClientKey('');
    setLoadedStatement(null);
    setChargeAllocations({});
    setApprovingAgreementId(null);
    setDateValidityErrors({});
    if (hasUnsavedInput) {
      resetDraftFormState();
      setPayAmountEgp('');
      setPayReference('');
      setPayDescription('');
      setFieldErrors({});
      setActionError(null);
      setActionNotice(null);
      setFeeAdjDirty(false);
      setMixedDirty(false);
      setOpeningDirty(false);
      setExpensesDirty(false);
      setMatterResetGen((g) => g + 1);
    }
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('partyId')) {
        url.searchParams.delete('partyId');
        const nextUrl = url.searchParams.toString()
          ? `${url.pathname}?${url.searchParams.toString()}`
          : url.pathname;
        window.history.replaceState(null, '', nextUrl);
      }
    }
    void refreshOverview(selectedMatterId, null, 1, null, '', false);
  };

  const { privacyMode } = useDiwanPreferences();
  return (
    <div className="space-y-6" data-testid="finance-workspace">
      {privacyMode && (
        <div
          role="status"
          data-testid="finance-privacy-warning"
          className="rounded-[12px] border border-[#EFCE89] bg-[#FFF1DA]/70 px-4 py-2.5 text-sm font-medium text-[#895613] print:hidden"
        >
          وضع إخفاء المبالغ مفعّل بصرياً على الشاشة فقط. عند طباعة أو تصدير كشف حساب، ستظهر الأرقام الفعلية المصرح لك بها.
        </div>
      )}
      {/* Scope Filter Bar */}
      {!lockedMatterId && (
        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3 print:hidden">
          <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full w-full sm:w-auto sm:flex-1">
            <label htmlFor="finance-matter-filter" className="text-sm font-bold text-[#182E2A]">
              عرض حسابات
            </label>
            <div className="w-full sm:w-auto sm:min-w-[16rem] sm:flex-1 max-w-full min-w-0">
              <SearchableRecordPicker<SelectableFinanceMatterDTO & { archived?: boolean }>
                id="finance-matter-filter"
                testId="finance-matter-filter"
                endpoint="/api/pickers/matters?context=finance_filter"
                label="تصفية عرض الحسابات حسب الملف"
                value={selectedMatterId}
                options={matterOptions}
                initialTotal={initialMattersTotal}
                allowEmpty
                emptyLabel="كل الملفات"
                selectClassName="w-full sm:w-auto max-w-full min-w-0 px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base text-[#182E2A] min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                searchPlaceholder="ابحث برقم الملف أو العنوان أو الموكل..."
                renderOptionLabel={(m) =>
                  `${m.fileCode} — ${m.title}${m.status === 'ARCHIVED' || m.archived ? ' (مؤرشف)' : ''}`
                }
                mapItem={(m) => ({
                  id: m.matterId,
                  code: m.fileCode,
                  label: m.title,
                  secondaryLabel: m.clients[0]?.partyName,
                  archived: m.status === 'ARCHIVED' || m.archived === true,
                })}
                onChangeValue={(nextId) => {
                  if (
                    frozenPaymentPayload !== null ||
                    frozenDraftPayload !== null ||
                    frozenApprovePayload !== null ||
                    expensesPending ||
                    feeAdjPending ||
                    mixedPending ||
                    openingPending ||
                    reversalPending ||
                    refundPending
                  ) {
                    promptReturnFocusRef.current = document.getElementById('finance-matter-filter');
                    setPromptModal({ kind: 'pendingOpAlert' });
                    return;
                  }
                  if (hasUnsavedInput) {
                    promptReturnFocusRef.current = document.getElementById('finance-matter-filter');
                    setPromptModal({ kind: 'confirmMatterChange', nextMatterId: nextId });
                    return;
                  }
                  applyMatterFilterChange(nextId);
                }}
                onSelect={(item) => {
                  if (item) {
                    setExtraMattersById((prev) => ({ ...prev, [item.matterId]: item }));
                  }
                  const nextId = item?.matterId ?? '';
                  if (
                    frozenPaymentPayload !== null ||
                    frozenDraftPayload !== null ||
                    frozenApprovePayload !== null ||
                    expensesPending ||
                    feeAdjPending ||
                    mixedPending ||
                    openingPending ||
                    reversalPending ||
                    refundPending
                  ) {
                    promptReturnFocusRef.current = document.getElementById('finance-matter-filter');
                    setPromptModal({ kind: 'pendingOpAlert' });
                    return false;
                  }
                  if (hasUnsavedInput) {
                    promptReturnFocusRef.current = document.getElementById('finance-matter-filter');
                    setPromptModal({ kind: 'confirmMatterChange', nextMatterId: nextId });
                    return false;
                  }
                  applyMatterFilterChange(nextId, item ?? undefined);
                }}
                onAuthError={() => setSessionExpired(true)}
              />
            </div>
            {scopedPartyId && (
              <div
                data-testid="finance-party-scope-banner"
                className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-[9px] bg-[#E8F2ED] border border-[#15594B]/30 text-xs sm:text-sm text-[#182E2A]"
              >
                <span>
                  نطاق الطرف:{' '}
                  <strong>
                    {partyOptions.find((p) => p.id === scopedPartyId)?.name ??
                      loadedStatement?.scope.partyName ??
                      'طرف محدد'}
                  </strong>
                </span>
                <button
                  type="button"
                  data-testid="clear-party-scope-button"
                  onClick={(e) => {
                    if (
                      frozenPaymentPayload !== null ||
                      frozenDraftPayload !== null ||
                      frozenApprovePayload !== null ||
                      expensesPending ||
                      feeAdjPending ||
                      mixedPending ||
                      openingPending ||
                      reversalPending ||
                      refundPending
                    ) {
                      promptReturnFocusRef.current = e.currentTarget;
                      setPromptModal({ kind: 'pendingOpAlert' });
                      return;
                    }
                    if (hasUnsavedInput) {
                      promptReturnFocusRef.current = e.currentTarget;
                      setPromptModal({ kind: 'confirmClearPartyScope' });
                      return;
                    }
                    applyClearPartyScope();
                  }}
                  className="px-2.5 py-1 min-h-[44px] rounded-[9px] bg-white border border-[#15594B]/30 text-[#15594B] font-semibold hover:bg-[#F2F7F9] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  عرض كل القضايا
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => void refreshOverview(selectedMatterId)}
            disabled={isLoadingOverview}
            aria-busy={isLoadingOverview}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-semibold text-[#15594B] bg-[#F7F8F5] hover:bg-[#E8F2ED] border border-[#E1E5DF] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
          >
            <IconRefresh className="w-4 h-4" />
            <span>{isLoadingOverview ? 'جارٍ التحديث...' : 'تحديث الحسابات'}</span>
          </button>
          {!selectedMatterId && (
            <p className="w-full text-sm text-[#586B65]">الإجمالي يشمل المبالغ المستحقة على الملفات المؤرشفة.</p>
          )}
        </div>
      )}

      {/* Alerts */}
      {actionError && (
        <div
          ref={errorBannerRef}
          tabIndex={-1}
          role="alert"
          data-testid="finance-error-banner"
          className="p-3.5 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2 print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
        >
          <span>{actionError}</span>
          <div className="flex flex-wrap items-center gap-2">
            {sessionExpired && (
              <NextLink
                href="/login"
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-2 bg-[#15594B] text-white rounded-[9px] min-h-[44px] inline-flex items-center text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
              >
                تسجيل الدخول في نافذة جديدة
              </NextLink>
            )}
            {frozenPaymentPayload && (
              <>
                <button
                  type="button"
                  data-testid="retry-payment-button"
                  disabled={isPostingPayment}
                  aria-busy={isPostingPayment}
                  onClick={(e) => {
                    lastFocusRef.current = e.currentTarget;
                    void submitPaymentRequest(frozenPaymentPayload);
                  }}
                  className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  إعادة المحاولة بنفس الطلب (دون تكرار)
                </button>
                <button
                  type="button"
                  data-testid="cancel-frozen-payment-button"
                  disabled={isPostingPayment}
                  onClick={(e) => {
                    promptReturnFocusRef.current = e.currentTarget;
                    setPromptModal({ kind: 'confirmCancelFrozenPayment' });
                  }}
                  className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  إلغاء وتعديل الدفعة
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {actionNotice && (
        <div
          role="status"
          data-testid="finance-success-banner"
          className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-[9px] text-sm font-semibold flex items-center gap-2 diwan-appear print:hidden"
        >
          <DiwanCheckmark animate className="w-4 h-4 shrink-0 text-emerald-700" dataTestId="finance-success-check" />
          <span>{actionNotice}</span>
        </div>
      )}

      {frozenPaymentPayload && !(canWriteFinance && !effectiveReadOnly && hasAnyOpenFeeTarget) && (
        <div
          role="status"
          data-testid="frozen-payment-fallback-banner"
          className="p-3.5 bg-amber-50 border border-amber-200 text-[#805C24] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2 print:hidden"
        >
          <span>
            الحقول مقفلة مؤقتاً لحماية طلب الدفعة المعلق من التكرار. يمكنك إعادة المحاولة أو إلغاء وتعديل الدفعة.
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="fallback-retry-payment-button"
              disabled={isPostingPayment}
              aria-busy={isPostingPayment}
              onClick={(e) => {
                lastFocusRef.current = e.currentTarget;
                void submitPaymentRequest(frozenPaymentPayload);
              }}
              className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
            >
              إعادة المحاولة بنفس الطلب (دون تكرار)
            </button>
            <button
              type="button"
              data-testid="fallback-reset-frozen-payment-button"
              disabled={isPostingPayment}
              onClick={(e) => {
                promptReturnFocusRef.current = e.currentTarget;
                setPromptModal({ kind: 'confirmCancelFrozenPayment' });
              }}
              className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
            >
              إلغاء وتعديل الدفعة
            </button>
          </div>
        </div>
      )}

      {frozenDraftPayload && !(showDraftForm && canWriteFinance && !effectiveReadOnly) && (
        <div
          role="status"
          data-testid="frozen-draft-fallback-banner"
          className="p-3.5 bg-amber-50 border border-amber-200 text-[#805C24] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2 print:hidden"
        >
          <span>
            الحقول مقفلة مؤقتاً لحماية طلب المسودة المعلق من التكرار. يمكنك إعادة المحاولة بنفس الطلب أو بدء طلب جديد.
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="fallback-retry-draft-button"
              disabled={isSavingDraft}
              aria-busy={isSavingDraft}
              onClick={() => void submitDraftRequest(frozenDraftPayload)}
              className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
            >
              إعادة المحاولة بنفس الطلب (دون تكرار)
            </button>
            <button
              type="button"
              data-testid="fallback-reset-frozen-draft-button"
              disabled={isSavingDraft}
              onClick={() => {
                setFrozenDraftPayload(null);
                setDraftIdempotencyKey(createClientIdempotencyKey());
                setActionError(null);
              }}
              className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
            >
              بدء طلب جديد
            </button>
          </div>
        </div>
      )}

      {/* 1. S11 Four Separate Financial Summary Cards */}
      <section aria-label="ملخص الأرصدة المالية" className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <div
          data-testid="finance-card-fees"
          className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 shadow-xs space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <SectionHeading className="text-base font-bold text-[#15594B] flex items-center gap-1.5">
              <IconWallet className="w-4 h-4" />
              <span>الأتعاب</span>
            </SectionHeading>
            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
              مفعّل
            </span>
          </div>
          <dl className="space-y-1.5 text-sm pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">المتفق عليه المعتمد:</dt>
              <dd className="font-bold text-[#182E2A]" data-testid="fees-charged-value">
                <EgpAmount piastres={activeTotals.feesChargedPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">المحصل نقداً:</dt>
              <dd className="font-bold text-emerald-800" data-testid="fees-collected-value">
                <EgpAmount piastres={activeTotals.feesCashCollectedPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">المسوّى من الدفعة المقدمة:</dt>
              <dd className="font-semibold text-[#182E2A]" data-testid="fees-from-advance-value">
                <EgpAmount piastres={activeTotals.feesSettledFromAdvancePiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere] pt-1.5 border-t border-[#E8F2ED]">
              <dt className="font-bold text-[#182E2A]">باقي الأتعاب المستحق:</dt>
              <dd className="text-base font-bold text-[#15594B]" data-testid="fees-due-value">
                <EgpAmount piastres={activeTotals.feesDuePiastres} />
              </dd>
            </div>
          </dl>
        </div>

        <div
          data-testid="finance-card-expenses"
          className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 shadow-xs space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <SectionHeading className="text-base font-bold text-[#15594B]">
              مصاريف القضايا
            </SectionHeading>
            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
              مفعّل
            </span>
          </div>
          <dl className="space-y-1.5 text-sm pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">مصاريف بتمويل المحامي:</dt>
              <dd className="font-bold text-[#182E2A]">
                <EgpAmount piastres={activeTotals.expensesIncurredLawyerPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">المسترد من الموكل:</dt>
              <dd className="font-bold text-emerald-800">
                <EgpAmount piastres={activeTotals.expensesReimbursedPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">مصروف من العهدة:</dt>
              <dd className="font-semibold text-[#182E2A]">
                <EgpAmount piastres={activeTotals.expensesSpentFromAdvancePiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere] pt-1.5 border-t border-[#E8F2ED]">
              <dt className="font-bold text-[#182E2A]">باقي المصاريف المستحقة:</dt>
              <dd className="text-base font-bold text-[#15594B]" data-testid="expenses-due-value">
                <EgpAmount piastres={activeTotals.expensesDuePiastres} />
              </dd>
            </div>
          </dl>
        </div>

        <div
          data-testid="finance-card-advances"
          className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 shadow-xs space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <SectionHeading className="text-base font-bold text-[#15594B]">
              أموال الموكل (العُهد)
            </SectionHeading>
            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
              مفعّل
            </span>
          </div>
          <dl className="space-y-1.5 text-sm pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">العُهد المستلمة:</dt>
              <dd className="font-bold text-[#182E2A]">
                <EgpAmount piastres={activeTotals.advancesReceivedPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">المنصرف على القضية:</dt>
              <dd className="font-semibold text-[#182E2A]">
                <EgpAmount piastres={activeTotals.advancesSpentPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
              <dt className="text-[#586B65]">المحول صراحةً للأتعاب:</dt>
              <dd className="font-semibold text-[#182E2A]">
                <EgpAmount piastres={activeTotals.advancesTransferredToFeesPiastres} />
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere] pt-1.5 border-t border-[#E8F2ED]">
              <dt className="font-bold text-[#182E2A]">الرصيد المتاح بالعُهدة:</dt>
              <dd className="text-base font-bold text-[#15594B]" data-testid="advances-available-value">
                <EgpAmount piastres={activeTotals.advanceAvailablePiastres} />
              </dd>
            </div>
          </dl>
        </div>

        <div
          data-testid="finance-card-cash"
          className="bg-[#F9FBFC] border border-[#E1E5DF] rounded-[9px] p-4 shadow-xs space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <SectionHeading className="text-base font-bold text-[#182E2A]">
              حركة الصندوق المسجلة
            </SectionHeading>
            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
              مفعّل
            </span>
          </div>
          <p className="text-lg font-bold text-[#182E2A] pt-1" data-testid="cash-net-value">
            <EgpAmount piastres={activeTotals.recordedCashNetPiastres} />
          </p>
          <p className="text-xs text-[#586B65] leading-relaxed">
            صافي الحركات النقدية المسجلة بالنظام فقط (تحصيل أتعاب + استرداد مصاريف + دفعات مقدمة مستلمة − مصاريف منصرفة − ردود نقدية فعلية). مصاريف تشغيل المكتب والأرصدة الافتتاحية والتسويات غير النقدية مستبعدة.
          </p>
        </div>
      </section>

      {/* 2. Fee Agreements Section */}
      <section className="bg-white border border-[#E1E5DF] rounded-[9px] p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E8F2ED]">
          <div>
            <SectionHeading className="text-base font-bold text-[#182E2A]">
              اتفاقات الأتعاب والأقساط المعتمدة
            </SectionHeading>
            <p className="text-sm text-[#586B65]">
              حفظ الاتفاق كمسودة لا ينشئ مديونية؛ اعتماد الاتفاق يرحّل استحقاقات متوازنة على حساب الموكل.
            </p>
          </div>
          {canWriteFinance && !effectiveReadOnly && (
            <button
              type="button"
              data-testid="toggle-draft-agreement-button"
              aria-expanded={showDraftForm}
              disabled={
                isSavingDraft ||
                isApproving ||
                Boolean(frozenDraftPayload) ||
                Boolean(frozenApprovePayload)
              }
              onClick={() => {
                if (showDraftForm) {
                  resetDraftFormState();
                } else {
                  setEditingAgreementId(null);
                  setEditingAgreementVersion(null);
                  setDraftClientTouched(false);
                  setDraftDescription('');
                  setDraftTotalEgp('');
                  setDraftNotes('');
                  setDraftDate(getCairoTodayDateString());
                  setFrozenDraftPayload(null);
                  setDraftIdempotencyKey(createClientIdempotencyKey());
                  setFieldErrors({});
                  setShowDraftForm(true);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
            >
              <IconPlus className="w-4 h-4" />
              <span>{showDraftForm ? 'إخفاء نموذج الاتفاق' : 'اتفاق أتعاب جديد (مسودة)'}</span>
            </button>
          )}
        </div>

        {showDraftForm && canWriteFinance && !effectiveReadOnly && (
          <form
            noValidate
            onSubmit={handleSaveDraft}
            data-testid="draft-agreement-form"
            className="p-4 bg-[#F9FBFC] border border-[#E1E5DF] rounded-[9px] space-y-4 print:hidden"
          >
            <SubHeading className="text-sm font-bold text-[#15594B]">
              {editingAgreementId !== null ? 'تعديل مسودة اتفاق الأتعاب' : 'إضافة مسودة اتفاق أتعاب جديدة'}
            </SubHeading>

            {frozenDraftPayload && (
              <div
                role="status"
                data-testid="frozen-draft-banner"
                className="p-3 bg-amber-50 border border-amber-200 text-[#805C24] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  الحقول مقفلة مؤقتاً لحماية طلب المسودة المعلق من التكرار. يمكنك إعادة المحاولة بنفس الطلب أو بدء طلب جديد.
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="retry-draft-button"
                    disabled={isSavingDraft}
                    aria-busy={isSavingDraft}
                    onClick={() => void submitDraftRequest(frozenDraftPayload)}
                    className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                  >
                    إعادة المحاولة بنفس الطلب (دون تكرار)
                  </button>
                  <button
                    type="button"
                    data-testid="reset-frozen-draft-button"
                    disabled={isSavingDraft}
                    onClick={() => {
                      setFrozenDraftPayload(null);
                      setDraftIdempotencyKey(createClientIdempotencyKey());
                      setActionError(null);
                    }}
                    className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                  >
                    بدء طلب جديد
                  </button>
                </div>
              </div>
            )}

            <fieldset disabled={isSavingDraft || Boolean(frozenDraftPayload)} className="space-y-4 min-w-0">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {!lockedMatterId && (
                <div className="space-y-1">
                  <label htmlFor="draft-matter-select" className="block text-sm font-bold text-[#182E2A]">
                    ملف القضية
                  </label>
                  <SearchableRecordPicker<SelectableFinanceMatterDTO & { archived?: boolean }>
                    id="draft-matter-select"
                    testId="draft-matter-select"
                    endpoint="/api/pickers/matters?context=finance_write"
                    label="ملف القضية"
                    value={draftMatterId}
                    options={matterOptions}
                    initialTotal={initialMattersTotal}
                    allowEmpty
                    emptyLabel="-- اختر ملف القضية --"
                    required
                    disabled={editingAgreementId !== null || isSavingDraft || Boolean(frozenDraftPayload)}
                    ariaInvalid={Boolean(fieldErrors['draft-matter-select'])}
                    ariaDescribedBy={fieldErrors['draft-matter-select'] ? 'draft-matter-select-error' : undefined}
                    selectClassName="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white disabled:bg-[#F7F8F5] disabled:text-[#586B65] disabled:cursor-not-allowed text-base text-[#182E2A] min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                    searchPlaceholder="ابحث برقم الملف أو العنوان أو الموكل..."
                    renderOptionLabel={(m) => `${m.fileCode} — ${m.title}`}
                    mapItem={(m) => ({
                      id: m.matterId,
                      code: m.fileCode,
                      label: m.title,
                      secondaryLabel: m.clients[0]?.partyName,
                      archived: m.status === 'ARCHIVED' || m.archived === true,
                    })}
                    onChangeValue={(nextM) => {
                      setDraftMatterId(nextM);
                      const m = matterOptions.find((item) => item.matterId === nextM);
                      setDraftClientId(m?.clients[0]?.clientMatterPartyId || '');
                      setDraftClientTouched(false);
                    }}
                    onSelect={(item) => {
                      if (item) {
                        setExtraMattersById((prev) => ({ ...prev, [item.matterId]: item }));
                        setDraftMatterId(item.matterId);
                        setDraftClientId(item.clients[0]?.clientMatterPartyId || '');
                      } else {
                        setDraftMatterId('');
                        setDraftClientId('');
                      }
                      setDraftClientTouched(false);
                    }}
                    onAuthError={() => setSessionExpired(true)}
                  />
                  {fieldErrors['draft-matter-select'] && (
                    <p id="draft-matter-select-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['draft-matter-select']}
                    </p>
                  )}
                </div>
              )}

              <div className="space-y-1">
                <label htmlFor="draft-client-select" className="block text-sm font-bold text-[#182E2A]">
                  الموكل المسؤول عن السداد
                </label>
                <select
                  id="draft-client-select"
                  data-testid="draft-client-select"
                  required
                  value={effectiveDraftClientId}
                  aria-invalid={Boolean(fieldErrors['draft-client-select'])}
                  aria-describedby={fieldErrors['draft-client-select'] ? 'draft-client-select-error' : undefined}
                  onChange={(e) => {
                    setDraftClientId(e.target.value);
                    setDraftClientTouched(true);
                  }}
                  className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                >
                  <option value="">-- اختر الموكل --</option>
                  {draftMatterClients.map((cl) => (
                    <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>
                      {cl.partyName}
                    </option>
                  ))}
                </select>
                {fieldErrors['draft-client-select'] && (
                  <p id="draft-client-select-error" className="text-xs text-[#A4262C]">
                    {fieldErrors['draft-client-select']}
                  </p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1 sm:col-span-1">
                <label htmlFor="draft-description-input" className="block text-sm font-bold text-[#182E2A]">
                  بيان / وصف الأتعاب
                </label>
                <input
                  id="draft-description-input"
                  data-testid="draft-description-input"
                  type="text"
                  required
                  value={draftDescription}
                  aria-invalid={Boolean(fieldErrors['draft-description-input'])}
                  aria-describedby={
                    fieldErrors['draft-description-input'] ? 'draft-description-input-error' : undefined
                  }
                  onChange={(e) => setDraftDescription(e.target.value)}
                  placeholder="مثال: أتعاب الدعوى الابتدائية والاستئناف"
                  className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                />
                {fieldErrors['draft-description-input'] && (
                  <p id="draft-description-input-error" className="text-xs text-[#A4262C]">
                    {fieldErrors['draft-description-input']}
                  </p>
                )}
              </div>

              <div className="space-y-1">
                <label htmlFor="draft-total-egp-input" className="block text-sm font-bold text-[#182E2A]">
                  إجمالي الأتعاب المتفق عليها (ج.م.)
                </label>
                <input
                  id="draft-total-egp-input"
                  data-testid="draft-total-egp-input"
                  type="text"
                  dir="ltr"
                  inputMode="decimal"
                  required
                  value={draftTotalEgp}
                  aria-invalid={Boolean(fieldErrors['draft-total-egp-input'])}
                  aria-describedby={
                    fieldErrors['draft-total-egp-input'] ? 'draft-total-egp-input-error' : undefined
                  }
                  onChange={(e) => setDraftTotalEgp(e.target.value)}
                  placeholder="15000"
                  className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                />
                {fieldErrors['draft-total-egp-input'] && (
                  <p id="draft-total-egp-input-error" className="text-xs text-[#A4262C]">
                    {fieldErrors['draft-total-egp-input']}
                  </p>
                )}
              </div>

              <div className="space-y-1">
                <label htmlFor="draft-date-input" className="block text-sm font-bold text-[#182E2A]">
                  تاريخ الاتفاق
                </label>
                <ArabicDateField
                  id="draft-date-input"
                  dataTestId="draft-date-input"
                  required
                  value={draftDate}
                  ariaInvalid={Boolean(fieldErrors['draft-date-input'])}
                  ariaDescribedBy={fieldErrors['draft-date-input'] ? 'draft-date-input-error' : undefined}
                  onChange={setDraftDate}
                  inputClassName="border-[#74877E] text-base sm:text-sm text-[#182E2A]"
                />
                {fieldErrors['draft-date-input'] && (
                  <p id="draft-date-input-error" className="text-xs text-[#A4262C]">
                    {fieldErrors['draft-date-input']}
                  </p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="draft-method-select" className="block text-sm font-bold text-[#182E2A]">
                  طريقة احتساب الأتعاب
                </label>
                <select
                  id="draft-method-select"
                  value={draftMethod}
                  aria-invalid={Boolean(fieldErrors['draft-method-select'])}
                  aria-describedby={fieldErrors['draft-method-select'] ? 'draft-method-select-error' : undefined}
                  onChange={(e) => setDraftMethod(e.target.value as FeeChargingMethod)}
                  className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                >
                  {(Object.keys(CHARGING_METHOD_LABELS) as FeeChargingMethod[]).map((m) => (
                    <option key={m} value={m}>
                      {CHARGING_METHOD_LABELS[m]}
                    </option>
                  ))}
                </select>
                {fieldErrors['draft-method-select'] && (
                  <p id="draft-method-select-error" className="text-xs text-[#A4262C]">
                    {fieldErrors['draft-method-select']}
                  </p>
                )}
              </div>
              <div className="space-y-1">
                <label htmlFor="draft-notes-input" className="block text-sm font-bold text-[#182E2A]">
                  ملاحظات (اختياري)
                </label>
                <input
                  id="draft-notes-input"
                  type="text"
                  value={draftNotes}
                  aria-invalid={Boolean(fieldErrors['draft-notes-input'])}
                  aria-describedby={fieldErrors['draft-notes-input'] ? 'draft-notes-input-error' : undefined}
                  onChange={(e) => setDraftNotes(e.target.value)}
                  className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                />
                {fieldErrors['draft-notes-input'] && (
                  <p id="draft-notes-input-error" className="text-xs text-[#A4262C]">
                    {fieldErrors['draft-notes-input']}
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              {editingAgreementId !== null && (
                <button
                  type="button"
                  data-testid="cancel-edit-draft-button"
                  disabled={isSavingDraft}
                  onClick={resetDraftFormState}
                  className="px-4 py-2 bg-white hover:bg-[#F7F8F5] border border-[#E1E5DF] text-[#182E2A] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  إلغاء التعديل
                </button>
              )}
              <button
                type="submit"
                data-testid="save-draft-agreement-button"
                disabled={isSavingDraft}
                aria-busy={isSavingDraft}
                className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
              >
                {isSavingDraft
                  ? 'جارٍ الحفظ...'
                  : editingAgreementId !== null
                  ? 'حفظ تعديلات المسودة'
                  : 'حفظ الاتفاق كمسودة'}
              </button>
            </div>
            </fieldset>
          </form>
        )}

        {frozenApprovePayload &&
          !(
            approvingAgreementId === frozenApprovePayload.feeAgreementId &&
            canWriteFinance &&
            !effectiveReadOnly &&
            agreements.some((a) => a.id === frozenApprovePayload.feeAgreementId)
          ) && (
            <div
              role="status"
              data-testid="frozen-approve-fallback-banner"
              className="p-3 bg-amber-50 border border-amber-200 text-[#805C24] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2 print:hidden"
            >
              <span>
                يوجد طلب معلق لاعتماد اتفاق أتعاب لحمايته من التكرار. أعد المحاولة بنفس الطلب أولاً، وتحقق من كشف الحساب قبل بدء طلب جديد.
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="fallback-retry-approve-button"
                  disabled={isApproving}
                  aria-busy={isApproving}
                  onClick={() => void submitApproveRequest(frozenApprovePayload)}
                  className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  إعادة المحاولة بنفس الطلب (دون تكرار)
                </button>
                <button
                  type="button"
                  data-testid="fallback-reset-frozen-approve-button"
                  disabled={isApproving}
                  onClick={() => {
                    setFrozenApprovePayload(null);
                    setApproveIdempotencyKey(createClientIdempotencyKey());
                    setActionError(null);
                  }}
                  className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  بدء طلب جديد
                </button>
              </div>
            </div>
          )}

        {agreements.length === 0 ? (
          <p className="text-sm text-[#586B65] py-2" data-testid="finance-agreements-empty">
            لا توجد اتفاقات أتعاب مسجلة ضمن النطاق الحالي بعد.
          </p>
        ) : (
          <div className="space-y-3">
            {agreements.map((ag) => (
              <div
                key={ag.id}
                data-testid={`fee-agreement-card-${ag.id}`}
                className="p-4 rounded-[9px] border border-[#E1E5DF] bg-[#F9FBFC] space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-base text-[#182E2A] [overflow-wrap:anywhere]">
                        {ag.description}
                      </span>
                      <span
                        data-testid={`agreement-status-${ag.id}`}
                        className={`text-xs font-bold px-2 py-0.5 rounded border ${
                          ag.status === 'APPROVED'
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : ag.status === 'DRAFT'
                            ? 'bg-amber-50 text-[#805C24] border-amber-200'
                            : 'bg-slate-100 text-[#586B65] border-slate-300'
                        }`}
                      >
                        {AGREEMENT_STATUS_LABELS[ag.status]}
                      </span>
                      {ag.isReversed && (
                        <span
                          data-testid={`agreement-reversed-${ag.id}`}
                          className="text-xs font-bold px-2 py-0.5 rounded border bg-rose-50 text-rose-800 border-rose-200"
                        >
                          معكوس دفترياً
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-[#586B65] [overflow-wrap:anywhere]">
                      <span>الملف: <bdi dir="ltr">{ag.matterFileCode}</bdi></span>
                      <span aria-hidden="true"> • </span>
                      <span>الموكل: {ag.clientName}</span>
                      <span aria-hidden="true"> • </span>
                      <span>التاريخ: {formatCairoDateArabic(ag.agreementDate)}</span>
                      <span aria-hidden="true"> • </span>
                      <span>{CHARGING_METHOD_LABELS[ag.chargingMethod]}</span>
                    </p>
                    {ag.notes && (
                      <p className="text-sm text-[#586B65] [overflow-wrap:anywhere]">
                        ملاحظات: {ag.notes}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-bold text-[#15594B]">
                      <EgpAmount piastres={ag.totalAmountPiastres} />
                    </span>
                    {ag.status === 'DRAFT' && canWriteFinance && !effectiveReadOnly && !ag.matterArchived && (
                      <>
                        <button
                          type="button"
                          data-testid={`edit-draft-agreement-${ag.id}`}
                          disabled={
                            isSavingDraft ||
                            isApproving ||
                            Boolean(frozenDraftPayload) ||
                            Boolean(frozenApprovePayload)
                          }
                          onClick={() => openEditDraftForm(ag)}
                          className="px-3 py-2 bg-white hover:bg-[#E8F2ED] border border-[#15594B]/40 text-[#15594B] text-sm font-bold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                        >
                          تعديل المسودة
                        </button>
                        <button
                          type="button"
                          data-testid={`open-approve-agreement-${ag.id}`}
                          aria-expanded={approvingAgreementId === ag.id}
                          disabled={
                            isSavingDraft ||
                            isApproving ||
                            Boolean(frozenDraftPayload) ||
                            Boolean(frozenApprovePayload)
                          }
                          onClick={() => {
                            if (approvingAgreementId === ag.id) {
                              setApprovingAgreementId(null);
                              setDateValidityErrors({});
                            } else {
                              openApprovePanel(ag);
                            }
                          }}
                          className="px-3 py-2 bg-emerald-800 hover:bg-emerald-900 text-white text-sm font-bold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                        >
                          {approvingAgreementId === ag.id ? 'إلغاء الاعتماد' : 'اعتماد وترحيل'}
                        </button>
                      </>
                    )}
                    {ag.status === 'DRAFT' && ag.matterArchived && (
                      <span className="text-xs font-semibold px-2 py-1 rounded bg-slate-100 text-slate-700 border border-slate-300">
                        ملف مؤرشف
                      </span>
                    )}
                  </div>
                </div>

                {/* Approve Installments Builder */}
                {approvingAgreementId === ag.id && canWriteFinance && !effectiveReadOnly && (
                  <div
                    data-testid={`approve-agreement-panel-${ag.id}`}
                    className="p-3.5 bg-white border border-[#15594B]/30 rounded-[9px] space-y-3 print:hidden"
                  >
                    {frozenApprovePayload && frozenApprovePayload.feeAgreementId === ag.id && (
                      <div
                        role="status"
                        data-testid="frozen-approve-banner"
                        className="p-3 bg-amber-50 border border-amber-200 text-[#805C24] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2"
                      >
                        <span>
                          الحقول مقفلة مؤقتاً لحماية طلب الاعتماد المعلق من التكرار. يمكنك إعادة المحاولة بنفس الطلب أو بدء طلب جديد.
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-testid="retry-approve-button"
                            disabled={isApproving}
                            aria-busy={isApproving}
                            onClick={() => void submitApproveRequest(frozenApprovePayload)}
                            className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                          >
                            إعادة المحاولة بنفس الطلب (دون تكرار)
                          </button>
                          <button
                            type="button"
                            data-testid="reset-frozen-approve-button"
                            disabled={isApproving}
                            onClick={() => {
                              setFrozenApprovePayload(null);
                              setApproveIdempotencyKey(createClientIdempotencyKey());
                              setActionError(null);
                            }}
                            className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                          >
                            بدء طلب جديد
                          </button>
                        </div>
                      </div>
                    )}

                    <fieldset disabled={isApproving || Boolean(frozenApprovePayload)} className="space-y-3 min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <SubHeading className="text-sm font-bold text-[#15594B]">
                        تحديد استحقاقات / أقساط الاتفاق قبل الاعتماد النهائي
                      </SubHeading>
                      {ag.chargingMethod !== 'FIXED' && (
                        <button
                          type="button"
                          data-testid="add-installment-row-button"
                          onClick={() =>
                            setApproveInstallments((rows) => [
                              ...rows,
                              {
                                key: createClientIdempotencyKey(),
                                description: `قسط #${rows.length + 1}`,
                                dueDate: ag.agreementDate,
                                amountEgp: '',
                              },
                            ])
                          }
                          className="px-3 py-1.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] border border-[#E1E5DF] text-[#182E2A] text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                        >
                          <span aria-hidden="true">+</span> إضافة قسط
                        </button>
                      )}
                    </div>

                    <div className="space-y-3">
                      {approveInstallments.map((row, idx) => (
                        <div key={row.key} className="grid grid-cols-1 md:grid-cols-12 gap-2 items-end">
                          <div className="md:col-span-5 space-y-1">
                            <label htmlFor={`inst-desc-${row.key}`} className="block text-sm font-semibold text-[#182E2A]">
                              وصف البند <bdi dir="ltr">#{idx + 1}</bdi>
                            </label>
                            <input
                              id={`inst-desc-${row.key}`}
                              data-testid={`installment-desc-${idx}`}
                              type="text"
                              value={row.description}
                              aria-invalid={Boolean(fieldErrors[`inst-desc-${row.key}`])}
                              aria-describedby={
                                fieldErrors[`inst-desc-${row.key}`] ? `inst-desc-${row.key}-error` : undefined
                              }
                              onChange={(e) =>
                                setApproveInstallments((prev) =>
                                  prev.map((r) => (r.key === row.key ? { ...r, description: e.target.value } : r))
                                )
                              }
                              className="w-full px-2.5 py-2 border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                            />
                            {fieldErrors[`inst-desc-${row.key}`] && (
                              <p id={`inst-desc-${row.key}-error`} className="text-xs text-[#A4262C]">
                                {fieldErrors[`inst-desc-${row.key}`]}
                              </p>
                            )}
                          </div>
                          <div className="md:col-span-3 space-y-1">
                            <label htmlFor={`inst-amt-${row.key}`} className="block text-sm font-semibold text-[#182E2A]">
                              المبلغ (ج.م.)
                            </label>
                            <input
                              id={`inst-amt-${row.key}`}
                              data-testid={`installment-amount-${idx}`}
                              type="text"
                              dir="ltr"
                              inputMode="decimal"
                              value={row.amountEgp}
                              aria-invalid={Boolean(fieldErrors[`inst-amt-${row.key}`])}
                              aria-describedby={
                                fieldErrors[`inst-amt-${row.key}`] ? `inst-amt-${row.key}-error` : undefined
                              }
                              onChange={(e) =>
                                setApproveInstallments((prev) =>
                                  prev.map((r) => (r.key === row.key ? { ...r, amountEgp: e.target.value } : r))
                                )
                              }
                              className="w-full px-2.5 py-2 border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                            />
                            {fieldErrors[`inst-amt-${row.key}`] && (
                              <p id={`inst-amt-${row.key}-error`} className="text-xs text-[#A4262C]">
                                {fieldErrors[`inst-amt-${row.key}`]}
                              </p>
                            )}
                          </div>
                          <div className="md:col-span-3 space-y-1">
                            <label htmlFor={`inst-due-${row.key}`} className="block text-sm font-semibold text-[#182E2A]">
                              تاريخ الاستحقاق
                            </label>
                            <ArabicDateField
                              id={`inst-due-${row.key}`}
                              value={row.dueDate}
                              ariaInvalid={Boolean(fieldErrors[`inst-due-${row.key}`])}
                              ariaDescribedBy={
                                fieldErrors[`inst-due-${row.key}`] &&
                                fieldErrors[`inst-due-${row.key}`] !==
                                  dateValidityErrors[`inst-due-${row.key}`]
                                  ? `inst-due-${row.key}-error`
                                  : undefined
                              }
                              onChange={(nextIso) =>
                                setApproveInstallments((prev) =>
                                  prev.map((r) => (r.key === row.key ? { ...r, dueDate: nextIso } : r))
                                )
                              }
                              onValidityChange={(isValid, err) =>
                                setDateValidityError(`inst-due-${row.key}`, isValid, err)
                              }
                              showErrorTrigger={approveDateErrorTrigger}
                              inputClassName="px-2.5 border-[#74877E] text-base sm:text-sm"
                            />
                            {fieldErrors[`inst-due-${row.key}`] &&
                              fieldErrors[`inst-due-${row.key}`] !==
                                dateValidityErrors[`inst-due-${row.key}`] && (
                              <p id={`inst-due-${row.key}-error`} className="text-[0.875rem] text-[#A4262C]">
                                {fieldErrors[`inst-due-${row.key}`]}
                              </p>
                            )}
                          </div>
                          <div className="md:col-span-1 flex justify-end">
                            {approveInstallments.length > 1 && (
                              <button
                                type="button"
                                aria-label={`حذف القسط رقم ${idx + 1}`}
                                onClick={() => {
                                  setApproveInstallments((prev) => prev.filter((r) => r.key !== row.key));
                                  setDateValidityError(`inst-due-${row.key}`, true, null);
                                }}
                                className="px-2.5 py-2 text-sm text-[#A4262C] border border-red-200 rounded-[9px] min-h-[44px] min-w-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                              >
                                حذف
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div
                      aria-live="polite"
                      className={`p-2.5 rounded-[9px] border text-sm font-semibold ${
                        !approveInstallmentsLive.hasInvalid &&
                        approveInstallmentsLive.sum === BigInt(ag.totalAmountPiastres)
                          ? 'bg-emerald-50 border-emerald-200 text-[#206452]'
                          : 'bg-amber-50 border-amber-200 text-[#805C24]'
                      }`}
                    >
                      مجموع الأقساط المدخل: <EgpAmount piastres={approveInstallmentsLive.sum} /> — المطلوب:{' '}
                      <EgpAmount piastres={ag.totalAmountPiastres} />
                      {approveInstallmentsLive.hasInvalid && ' (أكمل مبالغ الأقساط بقيم موجبة صالحة)'}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E8F2ED]">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <label htmlFor="approve-tx-date" className="font-semibold text-[#182E2A]">
                          تاريخ القيد:
                        </label>
                        <ArabicDateField
                          id="approve-tx-date"
                          required
                          value={approveDate}
                          ariaInvalid={Boolean(fieldErrors['approve-tx-date'])}
                          ariaDescribedBy={
                            fieldErrors['approve-tx-date'] &&
                            fieldErrors['approve-tx-date'] !==
                              dateValidityErrors['approve-tx-date']
                              ? 'approve-tx-date-error'
                              : undefined
                          }
                          onChange={setApproveDate}
                          onValidityChange={(isValid, err) =>
                            setDateValidityError('approve-tx-date', isValid, err)
                          }
                          showErrorTrigger={approveDateErrorTrigger}
                          className="w-full sm:w-56"
                          inputClassName="px-2.5 py-1.5 border-[#74877E] text-base sm:text-sm"
                        />
                        {fieldErrors['approve-tx-date'] &&
                          fieldErrors['approve-tx-date'] !==
                            dateValidityErrors['approve-tx-date'] && (
                          <p id="approve-tx-date-error" className="text-[0.875rem] text-[#A4262C]">
                            {fieldErrors['approve-tx-date']}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        data-testid={`confirm-approve-agreement-${ag.id}`}
                        disabled={isApproving}
                        aria-busy={isApproving}
                        onClick={() => void handleApproveAgreement(ag)}
                        className="px-4 py-2 bg-emerald-800 hover:bg-emerald-900 text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                      >
                        {isApproving ? 'جارٍ الاعتماد...' : 'تأكيد الاعتماد وترحيل الاستحقاق'}
                      </button>
                    </div>
                    </fieldset>
                  </div>
                )}

                {ag.charges.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {ag.charges.map((ch) => (
                      <div
                        key={ch.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-white rounded border border-[#E8F2ED] text-sm"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-[#182E2A]">
                            قسط <bdi dir="ltr">#{ch.installmentNumber}</bdi>: {ch.description}
                          </span>
                          {ch.dueDate && (
                            <span className="text-[#586B65] ms-2">
                              (استحقاق: {formatCairoDateArabic(ch.dueDate)})
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
                          <span>الأصل: <EgpAmount piastres={ch.amountPiastres} /></span>
                          <span>المسوّى (تحصيل/تخفيض): <EgpAmount piastres={ch.allocatedPiastres} /></span>
                          <span className="font-bold text-[#15594B]">
                            المتبقي: <EgpAmount piastres={ch.remainingPiastres} />
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {!summary && overview.totalAgreements > overview.limit && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[#E8F2ED] text-sm">
            <span className="text-[#586B65]">
              صفحة <bdi dir="ltr">{overview.page}</bdi> من{' '}
              <bdi dir="ltr">{Math.max(1, Math.ceil(overview.totalAgreements / overview.limit))}</bdi> (
              <bdi dir="ltr">{overview.totalAgreements}</bdi> اتفاق)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={overview.page <= 1 || isLoadingOverview}
                onClick={() => void refreshOverview(selectedMatterId, loadedStatement?.scope.clientMatterPartyId ?? null, overview.page - 1)}
                className="px-3 py-1.5 border border-[#E1E5DF] rounded-[9px] text-[#182E2A] hover:bg-[#F7F8F5] disabled:opacity-50 min-h-[44px]"
              >
                السابق
              </button>
              <button
                type="button"
                disabled={overview.page >= Math.ceil(overview.totalAgreements / overview.limit) || isLoadingOverview}
                onClick={() => void refreshOverview(selectedMatterId, loadedStatement?.scope.clientMatterPartyId ?? null, overview.page + 1)}
                className="px-3 py-1.5 border border-[#E1E5DF] rounded-[9px] text-[#182E2A] hover:bg-[#F7F8F5] disabled:opacity-50 min-h-[44px]"
              >
                التالي
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 3. Collect Fee Payment Form */}
      {canWriteFinance && !effectiveReadOnly && (
        <section className="bg-white border border-[#E1E5DF] rounded-[9px] p-5 shadow-xs space-y-4 print:hidden">
          <div className="pb-2 border-b border-[#E8F2ED]">
            <SectionHeading className="text-base font-bold text-[#182E2A]">
              تسجيل دفعة أتعاب وإصدار إيصال تحصيل
            </SectionHeading>
            <p className="text-sm text-[#586B65]">
              تُخصص كل دفعة صراحةً لبنود الأتعاب المستحقة للموكل دون تجاوز المديونية.
            </p>
          </div>

          {!hasAnyOpenFeeTarget ? (
            <p className="text-sm text-[#586B65]">
              لا توجد بنود أتعاب مستحقة مفتوحة للتحصيل حالياً. اعتمد اتفاق أتعاب أولاً.
            </p>
          ) : (
            <form noValidate onSubmit={handleSubmitPayment} data-testid="fee-payment-form" className="space-y-4">
              {frozenPaymentPayload && (
                <div
                  role="status"
                  data-testid="frozen-payment-banner"
                  className="p-3 bg-amber-50 border border-amber-200 text-[#805C24] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    الحقول مقفلة مؤقتاً لحماية الطلب المعلق من التكرار. يمكنك إعادة المحاولة أو بدء طلب جديد.
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="inline-retry-payment-button"
                      disabled={isPostingPayment}
                      aria-busy={isPostingPayment}
                      onClick={(e) => {
                        lastFocusRef.current = e.currentTarget;
                        void submitPaymentRequest(frozenPaymentPayload);
                      }}
                      className="px-3 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                    >
                      إعادة المحاولة بنفس الطلب
                    </button>
                    <button
                      type="button"
                      data-testid="inline-reset-frozen-payment-button"
                      disabled={isPostingPayment}
                      onClick={(e) => {
                        promptReturnFocusRef.current = e.currentTarget;
                        setPromptModal({ kind: 'confirmCancelFrozenPayment' });
                      }}
                      className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                    >
                      بدء طلب جديد
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {!lockedMatterId && (
                  <div className="space-y-1">
                    <label htmlFor="pay-matter-select" className="block text-sm font-bold text-[#182E2A]">
                      الملف
                    </label>
                    <SearchableRecordPicker<SelectableFinanceMatterDTO & { archived?: boolean }>
                      id="pay-matter-select"
                      testId="pay-matter-select"
                      endpoint="/api/pickers/matters?context=finance_write"
                      label="ملف القضية للتحصيل"
                      value={effectivePayMatterId}
                      options={
                        selectedMatterId
                          ? matterOptions.filter((m) => m.matterId === selectedMatterId)
                          : matterOptions
                      }
                      initialTotal={selectedMatterId ? undefined : initialMattersTotal}
                      allowEmpty
                      emptyLabel="-- اختر الملف --"
                      disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                      searchDisabled={Boolean(selectedMatterId)}
                      ariaInvalid={Boolean(fieldErrors['pay-matter-select'])}
                      ariaDescribedBy={fieldErrors['pay-matter-select'] ? 'pay-matter-select-error' : undefined}
                      selectClassName="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)] disabled:opacity-60"
                      searchPlaceholder="ابحث برقم الملف أو العنوان أو الموكل..."
                      renderOptionLabel={(m) => `${m.fileCode} — ${m.title}`}
                      mapItem={(m) => ({
                        id: m.matterId,
                        code: m.fileCode,
                        label: m.title,
                        secondaryLabel: m.clients[0]?.partyName,
                        archived: m.status === 'ARCHIVED' || m.archived === true,
                      })}
                      onChangeValue={(nextM) => {
                        setPayMatterId(nextM);
                        const m = matterOptions.find((item) => item.matterId === nextM);
                        setPayClientId(m?.clients[0]?.clientMatterPartyId || '');
                        setPayClientTouched(false);
                        setChargeAllocations({});
                      }}
                      onSelect={(item) => {
                        if (item) {
                          setExtraMattersById((prev) => ({ ...prev, [item.matterId]: item }));
                          setPayMatterId(item.matterId);
                          setPayClientId(item.clients[0]?.clientMatterPartyId || '');
                        } else {
                          setPayMatterId('');
                          setPayClientId('');
                        }
                        setPayClientTouched(false);
                        setChargeAllocations({});
                      }}
                      onAuthError={() => setSessionExpired(true)}
                    />
                    {fieldErrors['pay-matter-select'] && (
                      <p id="pay-matter-select-error" className="text-xs text-[#A4262C]">
                        {fieldErrors['pay-matter-select']}
                      </p>
                    )}
                  </div>
                )}

                <div className="space-y-1">
                  <label htmlFor="pay-client-select" className="block text-sm font-bold text-[#182E2A]">
                    الموكل المدين
                  </label>
                  <select
                    id="pay-client-select"
                    data-testid="pay-client-select"
                    required
                    disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                    value={effectivePayClientId}
                    aria-invalid={Boolean(fieldErrors['pay-client-select'])}
                    aria-describedby={fieldErrors['pay-client-select'] ? 'pay-client-select-error' : undefined}
                    onChange={(e) => {
                      setPayClientId(e.target.value);
                      setPayClientTouched(true);
                      setChargeAllocations({});
                    }}
                    className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                  >
                    <option value="">-- اختر الموكل --</option>
                    {payMatterClients.map((cl) => (
                      <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>
                        {cl.partyName}
                      </option>
                    ))}
                  </select>
                  {fieldErrors['pay-client-select'] && (
                    <p id="pay-client-select-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['pay-client-select']}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor="pay-amount-egp-input" className="block text-sm font-bold text-[#182E2A]">
                    المبلغ المحصل (ج.م.)
                  </label>
                  <input
                    id="pay-amount-egp-input"
                    data-testid="pay-amount-egp-input"
                    type="text"
                    dir="ltr"
                    inputMode="decimal"
                    required
                    disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                    value={payAmountEgp}
                    aria-invalid={Boolean(fieldErrors['pay-amount-egp-input'])}
                    aria-describedby={
                      fieldErrors['pay-amount-egp-input'] ? 'pay-amount-egp-input-error' : undefined
                    }
                    onChange={(e) => {
                      setPayAmountEgp(e.target.value);
                    }}
                    placeholder="5000"
                    className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                  />
                  {fieldErrors['pay-amount-egp-input'] && (
                    <p id="pay-amount-egp-input-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['pay-amount-egp-input']}
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="space-y-1">
                  <label htmlFor="pay-method-select" className="block text-sm font-bold text-[#182E2A]">
                    طريقة السداد
                  </label>
                  <select
                    id="pay-method-select"
                    data-testid="pay-method-select"
                    disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                    value={payMethod}
                    aria-invalid={Boolean(fieldErrors['pay-method-select'])}
                    aria-describedby={fieldErrors['pay-method-select'] ? 'pay-method-select-error' : undefined}
                    onChange={(e) => {
                      setPayMethod(e.target.value as PaymentMethod);
                    }}
                    className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                  >
                    {(Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_METHOD_LABELS[m]}
                      </option>
                    ))}
                  </select>
                  {fieldErrors['pay-method-select'] && (
                    <p id="pay-method-select-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['pay-method-select']}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor="pay-date-input" className="block text-sm font-bold text-[#182E2A]">
                    تاريخ التحصيل
                  </label>
                  <ArabicDateField
                    id="pay-date-input"
                    dataTestId="pay-date-input"
                    required
                    disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                    value={payDate}
                    ariaInvalid={Boolean(fieldErrors['pay-date-input'])}
                    ariaDescribedBy={fieldErrors['pay-date-input'] ? 'pay-date-input-error' : undefined}
                    onChange={setPayDate}
                    inputClassName="border-[#74877E] text-base sm:text-sm disabled:opacity-60"
                  />
                  {fieldErrors['pay-date-input'] && (
                    <p id="pay-date-input-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['pay-date-input']}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor="pay-reference-input" className="block text-sm font-bold text-[#182E2A]">
                    مرجع التحويل / الشيك (اختياري)
                  </label>
                  <input
                    id="pay-reference-input"
                    type="text"
                    disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                    value={payReference}
                    aria-invalid={Boolean(fieldErrors['pay-reference-input'])}
                    aria-describedby={
                      fieldErrors['pay-reference-input'] ? 'pay-reference-input-error' : undefined
                    }
                    onChange={(e) => {
                      setPayReference(e.target.value);
                    }}
                    className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                  />
                  {fieldErrors['pay-reference-input'] && (
                    <p id="pay-reference-input-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['pay-reference-input']}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor="pay-description-input" className="block text-sm font-bold text-[#182E2A]">
                    وصف الدفعة (اختياري)
                  </label>
                  <input
                    id="pay-description-input"
                    data-testid="pay-description-input"
                    type="text"
                    disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                    value={payDescription}
                    aria-invalid={Boolean(fieldErrors['pay-description-input'])}
                    aria-describedby={
                      fieldErrors['pay-description-input'] ? 'pay-description-input-error' : undefined
                    }
                    onChange={(e) => {
                      setPayDescription(e.target.value);
                    }}
                    placeholder="تحصيل دفعة أتعاب محاماة"
                    className="w-full px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                  />
                  {fieldErrors['pay-description-input'] && (
                    <p id="pay-description-input-error" className="text-xs text-[#A4262C]">
                      {fieldErrors['pay-description-input']}
                    </p>
                  )}
                </div>
              </div>

              {/* Explicit Per-Charge Allocation Table */}
              <div className="space-y-2 p-3 bg-[#F9FBFC] border border-[#E1E5DF] rounded-[9px]">
                <span className="block text-sm font-bold text-[#182E2A]">
                  توزيع الدفعة على بنود الأتعاب المستحقة (إجمالي المفتوح للموكل:{' '}
                  <EgpAmount piastres={totalEligibleDue} />):
                </span>
                {needsUnfilteredPayTargetsFetch ? (
                  <p role="status" aria-live="polite" className="text-sm text-[#586B65] py-1" data-testid="pay-eligible-charges-loading">
                    جارٍ تحميل بنود الأتعاب المستحقة للملف المحدد...
                  </p>
                ) : !lockedMatterId && !selectedMatterId && effectivePayMatterId && payTargetsErrorByMatter[effectivePayMatterId] ? (
                  <div
                    role="alert"
                    data-testid="pay-eligible-charges-error"
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-[9px] bg-red-50 border border-red-200 text-xs sm:text-sm text-[#A4262C]"
                  >
                    <span>{payTargetsErrorByMatter[effectivePayMatterId]}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const mId = effectivePayMatterId;
                        setPayTargetsErrorByMatter((prev) => {
                          const next = { ...prev };
                          delete next[mId];
                          return next;
                        });
                        setPayTargetsRetryNonce((n) => n + 1);
                      }}
                      className="px-3 py-1.5 min-h-[44px] rounded-[9px] border border-red-300 bg-white text-[#A4262C] text-xs font-bold hover:bg-red-100"
                    >
                      إعادة المحاولة
                    </button>
                  </div>
                ) : payEligibleCharges.length === 0 && payEligibleOpeningFeeLines.length === 0 ? (
                  <p className="text-sm text-[#586B65] py-1" data-testid="pay-eligible-charges-empty">
                    لا توجد بنود أتعاب مستحقة مفتوحة للملف والموكل المحددين.
                  </p>
                ) : (
                  <>
                    {payEligibleCharges.map((ch, idx) => (
                      <div
                        key={ch.id}
                        className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED] text-sm"
                      >
                        <div className="min-w-0 max-w-full">
                          <span className="font-semibold text-[#182E2A] block [overflow-wrap:anywhere]">
                            قسط <bdi dir="ltr">#{ch.installmentNumber}</bdi>: {ch.description}
                          </span>
                          <span className="text-[#586B65]">
                            المتبقي: <EgpAmount piastres={ch.remainingPiastres} />
                            {ch.dueDate && (
                              <>
                                <span aria-hidden="true"> • </span>
                                <span>استحقاق: {formatCairoDateArabic(ch.dueDate)}</span>
                              </>
                            )}
                          </span>
                        </div>
                        <div className="flex flex-col items-stretch sm:items-end gap-1 w-full sm:w-auto min-w-0 max-w-full">
                          <label htmlFor={`alloc-${ch.id}`} className="sr-only">
                            مبلغ التوزيع للبند {ch.description}
                          </label>
                          <input
                            id={`alloc-${ch.id}`}
                            data-testid={`allocation-amount-${idx}`}
                            type="text"
                            dir="ltr"
                            inputMode="decimal"
                            disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                            value={
                              ch.id in chargeAllocations
                                ? chargeAllocations[ch.id]
                                : payEligibleCharges.length === 1 && payEligibleOpeningFeeLines.length === 0
                                ? payAmountEgp
                                : ''
                            }
                            aria-invalid={Boolean(fieldErrors[`alloc-${ch.id}`])}
                            aria-describedby={fieldErrors[`alloc-${ch.id}`] ? `alloc-${ch.id}-error` : undefined}
                            onChange={(e) => {
                              const val = e.target.value;
                              setChargeAllocations((prev) => ({ ...prev, [ch.id]: val }));
                            }}
                            placeholder="0"
                            className="w-full sm:w-36 max-w-full min-w-0 px-2.5 py-1.5 border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                          />
                          {fieldErrors[`alloc-${ch.id}`] && (
                            <p id={`alloc-${ch.id}-error`} className="text-xs text-[#A4262C]">
                              {fieldErrors[`alloc-${ch.id}`]}
                            </p>
                          )}
                        </div>
                      </div>
                    ))}
                    {payEligibleOpeningFeeLines.map((ol, idx) => {
                      const allocKey = `opening-${ol.lineId}`;
                      return (
                        <div
                          key={ol.lineId}
                          className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED] text-sm"
                        >
                          <div className="min-w-0 max-w-full">
                            <span className="font-semibold text-[#182E2A] block [overflow-wrap:anywhere]">
                              رصيد افتتاحي: {ol.description}
                            </span>
                            <span className="text-[#586B65]">
                              المتبقي: <EgpAmount piastres={ol.remainingPiastres} />
                            </span>
                          </div>
                          <div className="flex flex-col items-stretch sm:items-end gap-1 w-full sm:w-auto min-w-0 max-w-full">
                            <label htmlFor={`alloc-opening-${ol.lineId}`} className="sr-only">
                              مبلغ التوزيع للرصيد الافتتاحي {ol.description}
                            </label>
                            <input
                              id={`alloc-opening-${ol.lineId}`}
                              data-testid={`allocation-opening-amount-${idx}`}
                              type="text"
                              dir="ltr"
                              inputMode="decimal"
                              disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                              value={
                                allocKey in chargeAllocations
                                  ? chargeAllocations[allocKey]
                                  : payEligibleCharges.length === 0 && payEligibleOpeningFeeLines.length === 1
                                  ? payAmountEgp
                                  : ''
                              }
                              aria-invalid={Boolean(fieldErrors[`alloc-${allocKey}`])}
                              aria-describedby={
                                fieldErrors[`alloc-${allocKey}`] ? `alloc-${allocKey}-error` : undefined
                              }
                              onChange={(e) => {
                                const val = e.target.value;
                                setChargeAllocations((prev) => ({ ...prev, [allocKey]: val }));
                              }}
                              placeholder="0"
                              className="w-full sm:w-36 max-w-full min-w-0 px-2.5 py-1.5 border border-[#E1E5DF] rounded-[9px] text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60"
                            />
                            {fieldErrors[`alloc-${allocKey}`] && (
                              <p id={`alloc-${allocKey}-error`} className="text-xs text-[#A4262C]">
                                {fieldErrors[`alloc-${allocKey}`]}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>

              {/* Mandatory Live Arabic Pre-Save Confirmation Preview */}
              {(parsedPaymentAmount !== null ||
                (payEligibleCharges.length === 0 && payEligibleOpeningFeeLines.length === 0) ||
                invalidAllocationChargeIds.length > 0 ||
                overAllocatedChargeIds.length > 0 ||
                hasExplicitAllocationInput) && (
                <div
                  role="region"
                  aria-live="polite"
                  aria-label="معاينة الأثر المالي قبل الحفظ"
                  data-testid="finance-presave-preview"
                  className="p-3.5 bg-teal-50 border border-[#15594B]/30 rounded-[9px] text-sm font-bold text-[#15594B]"
                >
                  {payEligibleCharges.length === 0 && payEligibleOpeningFeeLines.length === 0 ? (
                    <span className="text-[#805C24]">
                      تنبيه: لا توجد بنود أتعاب مفتوحة للتوزيع للملف والموكل المحددين.
                    </span>
                  ) : invalidAllocationChargeIds.length > 0 ? (
                    <span className="text-[#A4262C]">
                      تنبيه: توجد قيمة توزيع غير صالحة في أحد بنود الأتعاب أعلاه.
                    </span>
                  ) : overAllocatedChargeIds.length > 0 ? (
                    <span className="text-[#A4262C]">
                      تنبيه: المبلغ الموزع على أحد البنود يتجاوز الرصيد المتبقي المستحق عليه.
                    </span>
                  ) : parsedPaymentAmount !== null && previewRemainingAfter !== null ? (
                    previewRemainingAfter < 0n ? (
                      <span className="text-[#A4262C]">
                        تنبيه: المبلغ المدخل يتجاوز إجمالي الأتعاب المستحقة على الموكل المحدد (
                        <EgpAmount piastres={totalEligibleDue} />) ولن يتم ترحيله كدفعة مقدمة تلقائياً.
                      </span>
                    ) : resolvedAllocations.length > 0 && effectiveAllocTotal !== parsedPaymentAmount ? (
                      <span className="text-[#805C24]">
                        تنبيه: مجموع التوزيع على البنود (<EgpAmount piastres={effectiveAllocTotal} />) لا يطابق
                        مبلغ الدفعة (<EgpAmount piastres={parsedPaymentAmount} />).
                      </span>
                    ) : resolvedAllocations.length === 0 ? (
                      <span className="text-[#805C24]">
                        يرجى تحديد توزيع المبلغ على بنود الأتعاب المستحقة أعلاه.
                      </span>
                    ) : (
                      <span>
                        معاينة التأكيد: أتعاب <EgpAmount piastres={parsedPaymentAmount} /> — باقي الأتعاب بعد العملية{' '}
                        <EgpAmount piastres={previewRemainingAfter} />
                      </span>
                    )
                  ) : (
                    <span className="text-[#805C24]">
                      أدخل مبلغ التحصيل الإجمالي ليتم مطابقته مع توزيعات البنود.
                    </span>
                  )}
                </div>
              )}

              <div className="flex justify-end">
                <button
                  ref={submitBtnRef}
                  type="submit"
                  data-testid="submit-payment-button"
                  disabled={isPostingPayment || Boolean(frozenPaymentPayload)}
                  aria-busy={isPostingPayment}
                  className="px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                >
                  {isPostingPayment ? 'جارٍ الترحيل...' : 'حفظ وتسجيل الدفعة وإصدار الإيصال'}
                </button>
              </div>
            </form>
          )}
        </section>
      )}

      {/* 3b. Expenses & Advances Section (T14) */}
      <ExpensesAdvancesSection
        key={`expenses-${matterResetGen}`}
        overview={scopedPartyId ? { ...overview, selectedMatterSummary: null } : overview}
        selectedMatterId={selectedMatterId}
        initialTodayDate={defaultDate}
        canWriteFinance={canWriteFinance}
        effectiveReadOnly={effectiveReadOnly}
        headingLevel={headingLevel}
        onDirtyChange={setExpensesDirty}
        onPendingChange={setExpensesPending}
        onRefreshNeeded={() => {
          void refreshOverview(selectedMatterId);
        }}
        onTransactionPosted={(result) => {
          if (result.receipt) {
            receiptGenRef.current += 1;
            setActiveReceipt(result.receipt);
          }
          void refreshOverview(selectedMatterId);
          onDataChanged?.();
        }}
      />

      {/* 3c. Fee Adjustments & Noncash Reclassifications (T15b) */}
      {summary && (
        <FeeAdjustmentSection
          key={`fee-adj-${summary.matterId}-${matterResetGen}`}
          matterSummary={summary}
          canWriteFinance={canWriteFinance && !effectiveReadOnly}
          initialTodayDate={defaultDate}
          headingLevel={headingLevel === 'h2' ? 'h2' : 'h3'}
          onDirtyChange={setFeeAdjDirty}
          onPendingChange={setFeeAdjPending}
          onSuccess={() => {
            setActionError(null);
            void refreshOverview(lockedMatterId || selectedMatterId);
            onDataChanged?.();
          }}
        />
      )}

      {/* 3d. Multi-Client Mixed Receipt & Restricted Opening Balances (T15c) */}
      {!effectiveReadOnly && canWriteFinance && (
        <div className="space-y-6 print:hidden">
          <MixedReceiptSection
            key={`mixed-${lockedMatterId || 'all'}-${matterResetGen}`}
            selectableMatters={matterOptions}
            selectableParties={partyOptions}
            initialMattersTotal={initialMattersTotal}
            initialPayerPartiesTotal={initialPayerPartiesTotal}
            openCharges={overview.openCharges}
            openReimbursableExpenses={overview.openReimbursableExpenses}
            openingReceivableLines={overview.openingReceivableLines}
            canWriteFinance={canWriteFinance}
            isFiltered={Boolean(lockedMatterId || selectedMatterId || scopedPartyId)}
            isPartyScoped={Boolean(scopedPartyId)}
            headingLevel={headingLevel === 'h2' ? 'h2' : 'h3'}
            initialTodayDate={defaultDate}
            defaultMatterId={lockedMatterId || selectedMatterId || undefined}
            lockedMatterId={lockedMatterId}
            onDirtyChange={setMixedDirty}
            onPendingChange={setMixedPending}
            onRefreshNeeded={() => void refreshOverview(lockedMatterId || selectedMatterId)}
            onSuccess={(result) => {
              if (result.receipt) {
                receiptGenRef.current += 1;
                setActiveReceipt(result.receipt);
              }
              void refreshOverview(lockedMatterId || selectedMatterId);
              onDataChanged?.();
            }}
          />

          <OpeningBalanceSection
            key={`opening-${lockedMatterId || selectedMatterId}-${matterResetGen}`}
            selectableMatters={matterOptions}
            initialMattersTotal={initialMattersTotal}
            canWriteFinance={canWriteFinance}
            initialTodayDate={defaultDate}
            defaultMatterId={selectedMatterId || undefined}
            lockedMatterId={lockedMatterId}
            headingLevel={headingLevel === 'h2' ? 'h2' : 'h3'}
            onDirtyChange={setOpeningDirty}
            onPendingChange={setOpeningPending}
            onSuccess={() => {
              setActionError(null);
              void refreshOverview(lockedMatterId || selectedMatterId);
              onDataChanged?.();
            }}
          />
        </div>
      )}

      {/* 4. Single-Client & Consolidated Statement View */}
      <section className="bg-white border border-[#E1E5DF] rounded-[9px] p-5 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E8F2ED]">
          <SectionHeading className="text-base font-bold text-[#182E2A]">
            كشف حساب الموكل
          </SectionHeading>
          <div className="flex flex-wrap items-center gap-3 min-w-0 max-w-full print:hidden">
            {summary && summary.clients.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
                <label htmlFor="statement-client-select" className="text-sm font-semibold text-[#586B65]">
                  اختر الموكل:
                </label>
                <select
                  id="statement-client-select"
                  data-testid="statement-client-select"
                  value={statementClientKey}
                  onChange={(e) => void handleLoadClientStatement(e.target.value)}
                  className="w-full sm:w-auto max-w-full min-w-0 px-2.5 py-1.5 border border-[#E1E5DF] rounded-[9px] bg-white text-base sm:text-sm min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                >
                  <option value="">-- عرض كشف موكل محدد --</option>
                  {summary.clients.map((cl) => (
                    <option key={cl.clientMatterPartyId} value={cl.clientMatterPartyId}>
                      {cl.partyName}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!lockedMatterId && partyOptions.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full w-full sm:w-auto sm:min-w-[16rem]">
                <label htmlFor="statement-party-select" className="text-sm font-semibold text-[#586B65]">
                  كشف موكل موحد:
                </label>
                <div className="w-full sm:w-auto sm:min-w-[16rem] max-w-full min-w-0">
                  <SearchableRecordPicker<FinancePartyOption>
                    id="statement-party-select"
                    testId="statement-party-select"
                    endpoint="/api/pickers/parties?context=finance_statement&includeArchived=true"
                    label="كشف موكل موحد"
                    value={activePartyId}
                    options={partyOptions}
                    initialTotal={initialStatementPartiesTotal}
                    allowEmpty
                    emptyLabel="-- كشف موحد عبر الملفات --"
                    selectClassName="w-full sm:w-auto max-w-full min-w-0 px-2.5 py-1.5 border border-[#E1E5DF] rounded-[9px] bg-white text-base min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                    searchPlaceholder="ابحث باسم الموكل..."
                    renderOptionLabel={(p) => `${p.name}${p.archived === true ? ' (مؤرشف)' : ''}`}
                    mapItem={(p) => ({
                      id: p.id,
                      label: p.name,
                      secondaryLabel: p.primaryMatterFileCode ?? undefined,
                      secondaryDir: 'ltr',
                      archived: p.archived === true,
                    })}
                    onChangeValue={(nextId) => void handleLoadPartyStatement(nextId)}
                    onSelect={(item) => {
                      if (item) {
                        setExtraPartiesById((prev) => ({ ...prev, [item.id]: item }));
                        void handleLoadPartyStatement(item.id);
                      } else {
                        void handleLoadPartyStatement('');
                      }
                    }}
                    onAuthError={() => setSessionExpired(true)}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {isLoadingStatement && (
          <p role="status" className="text-sm text-[#586B65]">
            جارٍ تحميل كشف حساب الموكل...
          </p>
        )}

        {loadedStatement ? (
          <div
            data-testid="client-statement-summary"
            className="p-4 bg-[#F9FBFC] border border-[#E1E5DF] rounded-[9px] space-y-3 text-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-[#182E2A]">
              <div className="flex flex-wrap items-center gap-2">
                <span>الموكل: {loadedStatement.scope.partyName || '—'}</span>
                <span className={loadedStatement.reconciled ? 'text-emerald-800' : 'text-[#A4262C]'}>
                  {loadedStatement.reconciled ? 'مطابق حسابياً مع القيود المرحلة' : 'يحتاج مراجعة مطابقة'}
                </span>
              </div>
              <button
                type="button"
                data-testid="close-client-statement-button"
                onClick={() => {
                  statementAbortRef.current?.abort();
                  statementGenRef.current += 1;
                  setIsLoadingStatement(false);
                  setLoadedStatement(null);
                  setStatementClientKey('');
                  setActivePartyId('');
                }}
                className="px-3 py-1.5 bg-white hover:bg-[#E8F2ED] border border-[#E1E5DF] text-[#15594B] text-sm font-semibold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
              >
                العودة لملخص الموكلين
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
              <div>
                إجمالي الأتعاب: <strong><EgpAmount piastres={loadedStatement.feesChargedPiastres} /></strong>
              </div>
              <div>
                التحصيل النقدي للأتعاب: <strong><EgpAmount piastres={loadedStatement.feesCashCollectedPiastres} /></strong>
                {BigInt(loadedStatement.feesSettledFromAdvancePiastres || '0') > 0n && (
                  <span className="block text-xs text-[#586B65]">
                    محوّل من الدفعة المقدمة: <EgpAmount piastres={loadedStatement.feesSettledFromAdvancePiastres} />
                  </span>
                )}
              </div>
              <div>
                باقي الأتعاب: <strong><EgpAmount piastres={loadedStatement.feesDuePiastres} /></strong>
              </div>
              <div>
                باقي المصاريف: <strong><EgpAmount piastres={loadedStatement.expensesDuePiastres} /></strong>
              </div>
              <div>
                الدفعة المقدمة المتاحة: <strong><EgpAmount piastres={loadedStatement.advanceAvailablePiastres} /></strong>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-2 border-t border-[#E8F2ED] text-xs text-[#586B65]">
              <div>
                أتعاب افتتاحية: <strong className="text-[#182E2A]"><EgpAmount piastres={loadedStatement.openingFeesPiastres} /></strong>
              </div>
              <div>
                مصاريف افتتاحية: <strong className="text-[#182E2A]"><EgpAmount piastres={loadedStatement.openingExpensesPiastres} /></strong>
              </div>
              <div>
                دفعات مقدمة افتتاحية: <strong className="text-[#182E2A]"><EgpAmount piastres={loadedStatement.openingAdvancesPiastres} /></strong>
              </div>
              <div>
                إجمالي المبالغ المستردة فعلياً:{' '}
                <strong className="text-[#182E2A]">
                  <EgpAmount piastres={loadedStatement.refundsTotalPiastres} />
                </strong>
              </div>
              <div>
                إجمالي تخفيضات الأتعاب غير النقدية:{' '}
                <strong className="text-[#182E2A]">
                  <EgpAmount piastres={loadedStatement.feeReductionsPiastres} />
                </strong>
              </div>
              <div>
                صافي النقدية المسجلة للموكل:{' '}
                <strong className="text-[#182E2A]">
                  <EgpAmount piastres={loadedStatement.recordedCashNetPiastres} />
                </strong>
              </div>
            </div>

            {(BigInt(loadedStatement.archivedFeesDuePiastres || '0') > 0n ||
              BigInt(loadedStatement.archivedExpensesDuePiastres || '0') > 0n ||
              BigInt(loadedStatement.archivedAdvanceAvailablePiastres || '0') > 0n) && (
              <div
                data-testid="statement-archived-debt-notice"
                className="p-2.5 rounded-[9px] bg-amber-50 border border-amber-200 text-xs text-[#805C24] font-semibold space-y-1"
              >
                <p>تنبيه: توجد أرصدة على ملفات مؤرشفة وتظل ظاهرة في كشف الحساب حتى تسويتها:</p>
                <div className="flex flex-wrap gap-3">
                  {BigInt(loadedStatement.archivedFeesDuePiastres || '0') > 0n && (
                    <span>
                      أتعاب مستحقة: <EgpAmount piastres={loadedStatement.archivedFeesDuePiastres} />
                    </span>
                  )}
                  {BigInt(loadedStatement.archivedExpensesDuePiastres || '0') > 0n && (
                    <span>
                      مصاريف مستحقة: <EgpAmount piastres={loadedStatement.archivedExpensesDuePiastres} />
                    </span>
                  )}
                  {BigInt(loadedStatement.archivedAdvanceAvailablePiastres || '0') > 0n && (
                    <span>
                      دفعة مقدمة متاحة: <EgpAmount piastres={loadedStatement.archivedAdvanceAvailablePiastres} />
                    </span>
                  )}
                </div>
              </div>
            )}

            {loadedStatement.matters.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-[#E8F2ED]" data-testid="statement-matters-breakdown">
                <SubHeading className="text-sm font-bold text-[#182E2A]">توزيع كشف الحساب حسب الملفات</SubHeading>
                {loadedStatement.matters.map((m) => (
                  <div
                    key={m.matterId}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED] text-xs sm:text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[#182E2A]">
                        <bdi dir="ltr">{m.matterFileCode}</bdi> — {m.matterTitle}
                      </span>
                      {m.matterArchived && (
                        <span
                          data-testid={`statement-matter-archived-${m.matterId}`}
                          className="px-2 py-0.5 rounded bg-amber-100 text-[#805C24] text-xs font-bold"
                        >
                          ملف مؤرشف
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
                      <span>باقي الأتعاب: <strong className="text-[#182E2A]"><EgpAmount piastres={m.feesDuePiastres} /></strong></span>
                      <span>باقي المصاريف: <strong className="text-[#182E2A]"><EgpAmount piastres={m.expensesDuePiastres} /></strong></span>
                      <span>المقدم المتاح: <strong className="text-[#182E2A]"><EgpAmount piastres={m.advanceAvailablePiastres} /></strong></span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {loadedStatement.charges.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-[#E8F2ED]">
                <SubHeading className="text-sm font-bold text-[#182E2A]">بنود الأتعاب المستحقة</SubHeading>
                {loadedStatement.charges.map((ch) => (
                  <div
                    key={ch.id}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED]"
                  >
                    <div className="min-w-0 flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[#182E2A]">
                        قسط <bdi dir="ltr">#{ch.installmentNumber}</bdi>: {ch.description}
                      </span>
                      {ch.isReversed && (
                        <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 text-xs font-bold">
                          معكوس دفترياً
                        </span>
                      )}
                      {(loadedStatement.matters.length > 1 || !loadedStatement.scope.matterId) &&
                        (() => {
                          const fc = loadedStatement.matters.find(
                            (m) => m.matterId === ch.matterId
                          )?.matterFileCode;
                          return fc ? (
                            <bdi dir="ltr" className="ms-2 text-xs font-mono text-[#586B65]">
                              {fc}
                            </bdi>
                          ) : null;
                        })()}
                      {ch.dueDate && (
                        <span className="text-[#586B65] ms-2">
                          (استحقاق: {formatCairoDateArabic(ch.dueDate)})
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
                      <span>الأصل: <EgpAmount piastres={ch.amountPiastres} /></span>
                      <span>المسوّى (تحصيل/تخفيض): <EgpAmount piastres={ch.allocatedPiastres} /></span>
                      <span className="font-bold text-[#15594B]">
                        المتبقي: <EgpAmount piastres={ch.remainingPiastres} />
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {loadedStatement.expenses.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-[#E8F2ED]">
                <SubHeading className="text-sm font-bold text-[#182E2A]">مصاريف القضية المرتبطة</SubHeading>
                {loadedStatement.expenses.map((exp) => (
                  <div
                    key={exp.id}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED]"
                  >
                    <div className="min-w-0 flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[#182E2A]">{exp.description}</span>
                      <span className="text-[#586B65]">
                        ({exp.funding === 'LAWYER' ? 'تمويل المحامي' : 'من العُهدة'})
                      </span>
                      {(loadedStatement.matters.length > 1 || !loadedStatement.scope.matterId) && (
                        <bdi dir="ltr" className="text-xs font-mono text-[#586B65]">
                          {exp.matterFileCode}
                        </bdi>
                      )}
                      {exp.isReversed && (
                        <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 text-xs font-bold">
                          معكوس دفترياً
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
                      <span>المبلغ: <EgpAmount piastres={exp.amountPiastres} /></span>
                      {exp.funding === 'LAWYER' && (
                        <span className="font-bold text-[#15594B]">
                          المتبقي: <EgpAmount piastres={exp.remainingPiastres} />
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {loadedStatement.transactions.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-[#E8F2ED]">
                <SubHeading className="text-sm font-bold text-[#182E2A]">حركات وقيود الموكل</SubHeading>
                {loadedStatement.transactions.map((tx) => (
                  <div
                    key={tx.id}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED]"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[#182E2A]">
                          {TRANSACTION_KIND_LABELS[tx.kind] || tx.kind}
                        </span>
                        {(loadedStatement.matters.length > 1 || !loadedStatement.scope.matterId) &&
                          tx.matterFileCode && (
                            <bdi dir="ltr" className="text-xs font-mono text-[#586B65]">
                              {tx.matterFileCode}
                            </bdi>
                          )}
                        {tx.receiptNumber && (
                          <bdi dir="ltr" className="font-mono text-xs text-[#15594B] bg-[#E8F2ED] px-2 py-0.5 rounded font-bold">
                            {tx.receiptNumber}
                          </bdi>
                        )}
                        {tx.isReversed && (
                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 text-xs font-bold">
                            تم عكسه
                          </span>
                        )}
                        {tx.kind === 'REVERSAL' && tx.reversalOfId && (
                          <span className="px-2 py-0.5 rounded bg-slate-200 text-[#182E2A] text-xs font-bold">
                            قيد عكس دفتري
                          </span>
                        )}
                        {tx.kind === 'REFUND' && (
                          <span className="px-2 py-0.5 rounded bg-sky-100 text-sky-950 text-xs font-bold">
                            صرف نقدي فعلي
                          </span>
                        )}
                        {tx.kind === 'FEE_ADJUSTMENT' && (
                          <span className="px-2 py-0.5 rounded bg-violet-100 text-violet-950 text-xs font-bold">
                            {tx.adjustmentType === 'RECLASSIFY_FEE_TO_ADVANCE'
                              ? 'إعادة تصنيف غير نقدية'
                              : 'تخفيض أتعاب غير نقدي'}
                          </span>
                        )}
                      </div>
                      <p className="text-[#586B65] [overflow-wrap:anywhere]">
                        <span>{tx.description}</span>
                        <span aria-hidden="true"> • </span>
                        <span>التاريخ: {formatCairoDateArabic(tx.transactionDate)}</span>
                        {tx.paymentMethod && (
                          <>
                            <span aria-hidden="true"> • </span>
                            <span>{PAYMENT_METHOD_LABELS[tx.paymentMethod]}</span>
                          </>
                        )}
                        {tx.reference && (
                          <>
                            <span aria-hidden="true"> • </span>
                            <span>مرجع: <bdi dir="ltr">{tx.reference}</bdi></span>
                          </>
                        )}
                        {tx.reason && (
                          <>
                            <span aria-hidden="true"> • </span>
                            <span>السبب: {tx.reason}</span>
                          </>
                        )}
                        {tx.isReversed && tx.reversedByDate && (
                          <>
                            <span aria-hidden="true"> • </span>
                            <span className="text-amber-900 font-semibold">
                              معكوس بتاريخ {formatCairoDateArabic(tx.reversedByDate)}
                              {tx.reversedByReason ? ` (${tx.reversedByReason})` : ''}
                            </span>
                          </>
                        )}
                        {tx.reversalOfReceiptNumber && (
                          <>
                            <span aria-hidden="true"> • </span>
                            <span>
                              عكس للإيصال <bdi dir="ltr">{tx.reversalOfReceiptNumber}</bdi>
                            </span>
                          </>
                        )}
                        {tx.refundOfReceiptNumber && (
                          <>
                            <span aria-hidden="true"> • </span>
                            <span>
                              رد من الإيصال <bdi dir="ltr">{tx.refundOfReceiptNumber}</bdi>
                            </span>
                          </>
                        )}
                      </p>
                    </div>
                    <strong className="text-[#15594B]">
                      <EgpAmount piastres={tx.scopedAmountPiastres ?? tx.totalAmountPiastres} />
                    </strong>
                  </div>
                ))}
              </div>
            )}

            {loadedStatement.openingReceivableLines.length > 0 && (
              <div
                data-testid="statement-opening-lines"
                className="space-y-1.5 pt-2 border-t border-[#E8F2ED]"
              >
                <SubHeading className="text-sm font-bold text-[#182E2A]">الأرصدة الافتتاحية المرحلة</SubHeading>
                {loadedStatement.openingReceivableLines.map((ol) => (
                  <div
                    key={ol.lineId}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white rounded border border-[#E8F2ED] text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-[#182E2A]">
                        {ol.accountType === 'FEE_RECEIVABLE' ? 'أتعاب افتتاحية' : 'مصروف افتتاحي'} —{' '}
                        {ol.description}
                      </span>
                      <span className="text-[#586B65] ms-2">
                        (<bdi dir="ltr">{ol.matterFileCode}</bdi>
                        {ol.sourceReference ? (
                          <>
                            {' • '}
                            <bdi dir="ltr">{ol.sourceReference}</bdi>
                          </>
                        ) : null}
                        )
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
                      <span>الأصلي: <EgpAmount piastres={ol.amountPiastres} /></span>
                      <span className="font-bold text-[#15594B]">
                        المتبقي: <EgpAmount piastres={ol.remainingPiastres} />
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : summary && summary.clients.length > 0 ? (
          <div className="space-y-2">
            {summary.clients.map((cl) => (
              <div
                key={cl.clientMatterPartyId}
                data-testid={`client-balance-row-${cl.clientMatterPartyId}`}
                className="flex flex-wrap items-center justify-between gap-2 p-3 bg-[#F9FBFC] rounded border border-[#E8F2ED] text-sm"
              >
                <span className="font-bold text-[#182E2A]">{cl.partyName}</span>
                <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
                  <span>المعتمد: <EgpAmount piastres={cl.feesChargedPiastres} /></span>
                  <span>المحصل: <EgpAmount piastres={cl.feesCollectedPiastres} /></span>
                  <span className="font-bold text-[#15594B]">
                    المتبقي: <EgpAmount piastres={cl.feesDuePiastres} />
                  </span>
                  <button
                    type="button"
                    aria-label={`عرض الكشف المفصل للموكل ${cl.partyName}`}
                    onClick={() => void handleLoadClientStatement(cl.clientMatterPartyId)}
                    className="px-2.5 py-1 text-[#15594B] border border-[#15594B]/30 rounded-[9px] font-semibold min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                  >
                    عرض الكشف المفصل
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-[#586B65]">
            اختر ملف قضية أعلاه أو اختر موكلاً من القائمة لعرض أرصدة وكشوف الموكلين المشتقة من القيود المرحلة.
          </p>
        )}
      </section>

      {/* 5. Posted Immutable Ledger History */}
      <section className="bg-white border border-[#E1E5DF] rounded-[9px] p-5 shadow-xs space-y-3">
        <SectionHeading className="text-base font-bold text-[#182E2A] pb-2 border-b border-[#E8F2ED]">
          سجل القيود والعمليات المرحلة (غير قابل للتعديل)
        </SectionHeading>

        {transactions.length === 0 ? (
          <p className="text-sm text-[#586B65]">لا توجد قيود مالية مرحلة بعد.</p>
        ) : (
          <div className="space-y-2.5">
            {transactions.map((tx) => (
              <div
                key={tx.id}
                data-testid={`posted-tx-row-${tx.id}`}
                className="p-3.5 rounded-[9px] border border-[#E1E5DF] bg-[#F9FBFC] space-y-2 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-[#182E2A]">
                        {TRANSACTION_KIND_LABELS[tx.kind] || tx.kind}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-200 text-[#182E2A] text-xs font-semibold">
                        مرحّل ومغلق
                      </span>
                      {tx.receiptNumber && (
                        <bdi dir="ltr" className="font-mono text-xs text-[#15594B] bg-[#E8F2ED] px-2 py-0.5 rounded font-bold">
                          {tx.receiptNumber}
                        </bdi>
                      )}
                      {tx.isReversed && (
                        <span
                          data-testid={`tx-reversed-badge-${tx.id}`}
                          className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 text-xs font-bold"
                        >
                          تم عكسه
                        </span>
                      )}
                      {tx.kind === 'REVERSAL' && tx.reversalOfId && (
                        <span
                          data-testid={`tx-is-reversal-badge-${tx.id}`}
                          className="px-2 py-0.5 rounded bg-[#E8F2ED] text-[#15594B] text-xs font-bold"
                        >
                          عكس تسجيل خاطئ
                        </span>
                      )}
                      {tx.kind === 'REFUND' && (
                        <span
                          data-testid={`tx-is-refund-badge-${tx.id}`}
                          className="px-2 py-0.5 rounded bg-sky-100 text-sky-950 text-xs font-bold"
                        >
                          صرف نقدي فعلي (رد)
                        </span>
                      )}
                      {tx.kind === 'FEE_ADJUSTMENT' && (
                        <span
                          data-testid={`tx-is-adjustment-badge-${tx.id}`}
                          className="px-2 py-0.5 rounded bg-violet-100 text-violet-950 text-xs font-bold"
                        >
                          {tx.adjustmentType === 'RECLASSIFY_FEE_TO_ADVANCE'
                            ? 'إعادة تصنيف غير نقدية'
                            : 'تخفيض أتعاب غير نقدي'}
                        </span>
                      )}
                    </div>
                    <p className="text-[#586B65] [overflow-wrap:anywhere]">
                      <span>{tx.description}</span>
                      {tx.matterFileCode && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>الملف: <bdi dir="ltr">{tx.matterFileCode}</bdi></span>
                        </>
                      )}
                      {tx.payerName && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>الدافع: {tx.payerName}</span>
                        </>
                      )}
                      <span aria-hidden="true"> • </span>
                      <span>التاريخ: {formatCairoDateArabic(tx.transactionDate)}</span>
                      {tx.paymentMethod && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>{PAYMENT_METHOD_LABELS[tx.paymentMethod]}</span>
                        </>
                      )}
                      {tx.reference && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>مرجع: <bdi dir="ltr">{tx.reference}</bdi></span>
                        </>
                      )}
                      {tx.reason && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>السبب: {tx.reason}</span>
                        </>
                      )}
                      {tx.isReversed && tx.reversedByDate && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span className="text-amber-900 font-semibold">
                            معكوس بتاريخ {formatCairoDateArabic(tx.reversedByDate)}
                            {tx.reversedByReason ? ` (${tx.reversedByReason})` : ''}
                          </span>
                        </>
                      )}
                      {tx.reversalOfReceiptNumber && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>
                            مرجع الإيصال الأصلي: <bdi dir="ltr">{tx.reversalOfReceiptNumber}</bdi>
                          </span>
                        </>
                      )}
                      {tx.refundOfReceiptNumber && (
                        <>
                          <span aria-hidden="true"> • </span>
                          <span>
                            رد من الإيصال: <bdi dir="ltr">{tx.refundOfReceiptNumber}</bdi>
                          </span>
                        </>
                      )}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-end">
                      <span className="text-base font-bold text-[#15594B] block">
                        <EgpAmount piastres={tx.scopedAmountPiastres ?? tx.totalAmountPiastres} />
                      </span>
                      {tx.scopedAmountPiastres && tx.scopedAmountPiastres !== tx.totalAmountPiastres && (
                        <span className="text-[11px] text-[#586B65] block">
                          من إجمالي إيصال <EgpAmount piastres={tx.totalAmountPiastres} />
                        </span>
                      )}
                    </div>
                    {tx.receiptId && (
                      <>
                        <a
                          href={`/reports?reportType=ADMINISTRATIVE_RECEIPT&receiptId=${encodeURIComponent(tx.receiptId)}`}
                          data-testid={`export-receipt-pdf-link-${tx.receiptId}`}
                          className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-[#F7F8F5] border border-[#E1E5DF] text-[#182E2A] text-sm font-semibold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          <IconPrint className="w-4 h-4 text-[#15594B]" />
                          <span>PDF</span>
                        </a>
                        <button
                          type="button"
                          data-testid={`reprint-receipt-button-${tx.receiptId}`}
                          disabled={isLoadingReceipt}
                          aria-busy={isLoadingReceipt}
                          aria-label={`إعادة طباعة الإيصال رقم ${tx.receiptNumber ?? tx.receiptId}`}
                          onClick={(e) => void handleOpenReceipt(tx.receiptId!, e.currentTarget)}
                          className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-[#E8F2ED] border border-[#15594B]/40 text-[#15594B] text-sm font-bold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 disabled:opacity-50"
                        >
                          <IconPrint className="w-4 h-4" />
                          <span>إعادة طباعة الإيصال</span>
                        </button>
                      </>
                    )}
                    {canWriteFinance &&
                      !effectiveReadOnly &&
                      !tx.matterArchived &&
                      tx.status === 'POSTED' &&
                      !tx.isReversed &&
                      (tx.kind === 'FEE_PAYMENT' ||
                        tx.kind === 'EXPENSE_REIMBURSEMENT' ||
                        tx.kind === 'ADVANCE_RECEIPT' ||
                        tx.kind === 'MIXED_RECEIPT' ||
                        tx.kind === 'OPENING_BALANCE' ||
                        (tx.kind === 'FEE_ADJUSTMENT' &&
                          tx.adjustmentType === 'RECLASSIFY_FEE_TO_ADVANCE')) &&
                      BigInt(tx.refundableRemainingPiastres) > 0n && (
                        <button
                          type="button"
                          data-testid={`open-refund-tx-button-${tx.id}`}
                          aria-label={`رد مبلغ فعلي للقيد ${tx.description}`}
                          onClick={(e) => {
                            refundTriggerRef.current = e.currentTarget;
                            setRefundingTransaction(tx);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-sky-50 border border-sky-700/50 text-sky-900 text-sm font-bold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                        >
                          <span>رد مبلغ فعلي</span>
                        </button>
                      )}
                    {canWriteFinance &&
                      !effectiveReadOnly &&
                      !tx.matterArchived &&
                      tx.status === 'POSTED' &&
                      tx.kind !== 'REVERSAL' &&
                      !tx.isReversed && (
                        <button
                          type="button"
                          data-testid={`open-reverse-tx-button-${tx.id}`}
                          aria-label={`عكس تسجيل خاطئ للقيد ${tx.description}`}
                          onClick={(e) => {
                            reversalTriggerRef.current = e.currentTarget;
                            setReversingTransaction(tx);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-amber-50 border border-amber-600/50 text-amber-900 text-sm font-bold rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                        >
                          <span>عكس تسجيل خاطئ</span>
                        </button>
                      )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Administrative Receipt Modal */}
      {activeReceipt && (
        <AccessibleDialog
          isOpen
          onClose={() => setActiveReceipt(null)}
          printable
          dataTestId="finance-receipt-dialog"
          ariaLabelledBy="finance-receipt-dialog-title"
          initialFocusRef={closeReceiptBtnRef}
          returnFocusRef={lastFocusRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-lg p-6 shadow-xl space-y-4 text-right"
        >
          <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#E8F2ED]">
            <div className="space-y-0.5 min-w-0">
              <AccessibleDialogTitle id="finance-receipt-dialog-title" className="text-base font-bold text-[#182E2A]">
                {activeReceipt.headerSnapshot.officeName}
              </AccessibleDialogTitle>
              <AccessibleDialogDescription className="sr-only">
                إيصال مالي إداري
              </AccessibleDialogDescription>
                  {(activeReceipt.headerSnapshot.lawyerName ||
                    activeReceipt.headerSnapshot.phone ||
                    activeReceipt.headerSnapshot.address) && (
                    <p className="text-sm text-[#586B65] [overflow-wrap:anywhere]">
                      {activeReceipt.headerSnapshot.lawyerName && (
                        <span>{activeReceipt.headerSnapshot.lawyerName}</span>
                      )}
                      {activeReceipt.headerSnapshot.phone && (
                        <>
                          {activeReceipt.headerSnapshot.lawyerName && <span aria-hidden="true"> • </span>}
                          <bdi dir="ltr">{activeReceipt.headerSnapshot.phone}</bdi>
                        </>
                      )}
                      {activeReceipt.headerSnapshot.address && (
                        <>
                          {(activeReceipt.headerSnapshot.lawyerName || activeReceipt.headerSnapshot.phone) && (
                            <span aria-hidden="true"> • </span>
                          )}
                          <span>{activeReceipt.headerSnapshot.address}</span>
                        </>
                      )}
                    </p>
                  )}
                  <p className="text-sm text-[#586B65]">
                    {activeReceipt.headerSnapshot.kind === 'EXPENSE_REIMBURSEMENT'
                      ? 'إيصال سداد مصاريف مستردة رقم:'
                      : activeReceipt.headerSnapshot.kind === 'ADVANCE_RECEIPT'
                        ? 'إيصال استلام عهدة موكل رقم:'
                        : activeReceipt.headerSnapshot.kind === 'MIXED_RECEIPT'
                          ? 'إيصال تحصيل مختلط رقم:'
                          : 'إيصال تحصيل أتعاب رقم:'}{' '}
                    <bdi dir="ltr" data-testid="receipt-number" className="font-mono font-bold text-[#15594B]">
                      {activeReceipt.receiptNumber}
                    </bdi>
                  </p>
                </div>
                <button
                  ref={closeReceiptBtnRef}
                  type="button"
                  data-testid="close-receipt-dialog-button"
                  onClick={() => {
                    setActiveReceipt(null);
                  }}
                  className="px-3 py-2 text-sm text-[#586B65] hover:text-[#182E2A] border border-[#E1E5DF] rounded-[9px] min-h-[44px] print:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                >
                  <span aria-hidden="true">✕</span> إغلاق
                </button>
              </div>

              {activeReceipt.isReversed && (
                <div
                  data-testid="receipt-reversed-notice"
                  className="p-2.5 rounded-[9px] bg-amber-50 border border-amber-200 text-amber-950 text-xs space-y-1"
                >
                  <p className="font-bold">تنبيه: تم عكس القيد المرتبط بهذا الإيصال دفترياً</p>
                  <p>
                    {activeReceipt.reversalTransactionDate
                      ? `تاريخ العكس: ${formatCairoDateArabic(activeReceipt.reversalTransactionDate)}`
                      : 'تم ترحيل قيد عكس كامل'}
                    {activeReceipt.reversalReason ? ` — السبب: ${activeReceipt.reversalReason}` : ''}
                  </p>
                </div>
              )}
              {activeReceipt.refundCount > 0 && (
                <div
                  data-testid="receipt-refunds-notice"
                  className="p-2.5 rounded-[9px] bg-sky-50 border border-sky-200 text-sky-950 text-xs space-y-1"
                >
                  <p className="font-bold">
                    مبالغ مستردة فعلياً مرتبطة بهذا الإيصال (إجمالي المسترد:{' '}
                    <EgpAmount piastres={activeReceipt.refundedTotalPiastres} />):
                  </p>
                  <ul className="space-y-0.5 list-disc ps-4">
                    {activeReceipt.refunds.map((rf) => (
                      <li key={rf.id}>
                        <span>{formatCairoDateArabic(rf.transactionDate)}</span>
                        <span aria-hidden="true"> — </span>
                        <EgpAmount piastres={rf.amountPiastres} />
                        {rf.reason ? ` (${rf.reason})` : ''}
                        {rf.isReversed ? ' [تم عكس الرد]' : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <dl className="space-y-2 text-sm">
                {activeReceipt.headerSnapshot.kind === 'MIXED_RECEIPT' &&
                activeReceipt.headerSnapshot.isMultiScope ? (
                  <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                    <dt className="text-[#586B65]">نطاق الإيصال:</dt>
                    <dd className="font-bold text-[#182E2A]">
                      توزيع مجمع متعدد الملفات / الموكلين (التفصيل أدناه)
                    </dd>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                      <dt className="text-[#586B65]">ملف القضية:</dt>
                      <dd className="font-bold text-[#182E2A]">
                        <bdi dir="ltr">{activeReceipt.headerSnapshot.matterFileCode}</bdi> —{' '}
                        {activeReceipt.headerSnapshot.matterTitle}
                      </dd>
                    </div>
                    <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                      <dt className="text-[#586B65]">الموكل المسؤول:</dt>
                      <dd className="font-semibold text-[#182E2A]">{activeReceipt.headerSnapshot.clientName}</dd>
                    </div>
                  </>
                )}
                <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                  <dt className="text-[#586B65]">الدافع الفعلي:</dt>
                  <dd className="font-semibold text-[#182E2A]">{activeReceipt.payerName}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                  <dt className="text-[#586B65]">طريقة السداد وتاريخ العملية:</dt>
                  <dd className="font-semibold text-[#182E2A]">
                    {PAYMENT_METHOD_LABELS[activeReceipt.paymentMethod]} —{' '}
                    {formatCairoDateArabic(activeReceipt.headerSnapshot.transactionDate)}
                  </dd>
                </div>
                {activeReceipt.headerSnapshot.reference && (
                  <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                    <dt className="text-[#586B65]">مرجع التحويل / الشيك:</dt>
                    <dd className="font-semibold text-[#182E2A]">
                      <bdi dir="ltr">{activeReceipt.headerSnapshot.reference}</bdi>
                    </dd>
                  </div>
                )}
                <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                  <dt className="text-[#586B65]">وقت الإصدار (القاهرة):</dt>
                  <dd className="font-semibold text-[#182E2A]">
                    {formatCairoInstantArabic(activeReceipt.issuedAt)}
                  </dd>
                </div>
                {activeReceipt.headerSnapshot.description && (
                  <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                    <dt className="text-[#586B65]">البيان:</dt>
                    <dd className="font-semibold text-[#182E2A]">
                      {activeReceipt.headerSnapshot.description}
                    </dd>
                  </div>
                )}
                <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere] pt-2 border-t border-[#E8F2ED]">
                  <dt className="font-bold text-[#182E2A]">المبلغ المحصل:</dt>
                  <dd className="text-base font-bold text-emerald-800" data-testid="receipt-amount">
                    <EgpAmount piastres={activeReceipt.amountPiastres} />
                  </dd>
                </div>
                {activeReceipt.headerSnapshot.kind === 'MIXED_RECEIPT' ? (
                  <>
                    {activeReceipt.headerSnapshot.isMultiScope && (
                      <div className="flex flex-wrap justify-between gap-2 text-xs text-[#586B65]">
                        <dt>نطاق الأرصدة بعد العملية:</dt>
                        <dd>
                          أول موكل/ملف في التوزيع المجمع ({activeReceipt.headerSnapshot.clientName})
                        </dd>
                      </div>
                    )}
                    <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                      <dt className="font-bold text-[#182E2A]">باقي الأتعاب بعد العملية:</dt>
                      <dd className="font-bold text-[#15594B]" data-testid="receipt-remaining-after">
                        <EgpAmount piastres={activeReceipt.headerSnapshot.feesRemainingAfterPiastres} />
                      </dd>
                    </div>
                    {activeReceipt.headerSnapshot.expensesRemainingAfterPiastres !== undefined && (
                      <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                        <dt className="font-bold text-[#182E2A]">باقي المصاريف المستردة بعد العملية:</dt>
                        <dd className="font-bold text-[#15594B]">
                          <EgpAmount piastres={activeReceipt.headerSnapshot.expensesRemainingAfterPiastres} />
                        </dd>
                      </div>
                    )}
                    {activeReceipt.headerSnapshot.advanceAvailableAfterPiastres !== undefined && (
                      <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                        <dt className="font-bold text-[#182E2A]">رصيد الدفعة المقدمة بعد العملية:</dt>
                        <dd className="font-bold text-[#15594B]">
                          <EgpAmount piastres={activeReceipt.headerSnapshot.advanceAvailableAfterPiastres} />
                        </dd>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex flex-wrap justify-between gap-2 [overflow-wrap:anywhere]">
                    <dt className="font-bold text-[#182E2A]">
                      {activeReceipt.headerSnapshot.kind === 'EXPENSE_REIMBURSEMENT'
                        ? 'باقي المصاريف المستردة بعد العملية:'
                        : activeReceipt.headerSnapshot.kind === 'ADVANCE_RECEIPT'
                          ? 'رصيد الدفعة المقدمة بعد العملية:'
                          : 'باقي الأتعاب بعد العملية:'}
                    </dt>
                    <dd className="font-bold text-[#15594B]" data-testid="receipt-remaining-after">
                      <EgpAmount
                        piastres={
                          activeReceipt.headerSnapshot.kind === 'EXPENSE_REIMBURSEMENT'
                            ? (activeReceipt.headerSnapshot.expensesRemainingAfterPiastres ?? '0')
                            : activeReceipt.headerSnapshot.kind === 'ADVANCE_RECEIPT'
                              ? (activeReceipt.headerSnapshot.advanceAvailableAfterPiastres ?? '0')
                              : activeReceipt.headerSnapshot.feesRemainingAfterPiastres
                        }
                      />
                    </dd>
                  </div>
                )}
              </dl>

              {activeReceipt.headerSnapshot.distributions &&
                activeReceipt.headerSnapshot.distributions.length > 0 && (
                  <div
                    data-testid="receipt-distributions-list"
                    className="p-2.5 bg-[#F9FBFC] border border-[#E8F2ED] rounded text-sm space-y-1.5"
                  >
                    <span className="font-bold text-[#182E2A] block">تفصيل التوزيع المجمع على الموكلين والملفات:</span>
                    {activeReceipt.headerSnapshot.distributions.map((dist, idx) => (
                      <div
                        key={`${dist.matterId}-${dist.clientMatterPartyId}-${dist.targetKind}-${idx}`}
                        className="flex flex-wrap justify-between gap-2 text-[#586B65] border-b border-[#E8F2ED] last:border-b-0 pb-1 last:pb-0"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-[#182E2A]">{dist.clientName}</span>
                          <span className="mx-1">—</span>
                          <span>
                            <bdi dir="ltr">{dist.matterFileCode}</bdi> ({dist.targetDescription})
                          </span>
                        </div>
                        <strong className="text-[#182E2A]">
                          <EgpAmount piastres={dist.amountPiastres} />
                        </strong>
                      </div>
                    ))}
                  </div>
                )}

              {activeReceipt.headerSnapshot.allocations.length > 0 && (
                <div className="p-2.5 bg-[#F9FBFC] border border-[#E8F2ED] rounded text-sm space-y-1">
                  <span className="font-bold text-[#182E2A] block">تفصيل التوزيع:</span>
                  {activeReceipt.headerSnapshot.allocations.map((al) => (
                    <div key={al.feeChargeId} className="flex flex-wrap justify-between gap-2 text-[#586B65]">
                      <span>
                        {al.installmentNumber === 0 ? (
                          <>رصيد افتتاحي: {al.description}</>
                        ) : (
                          <>قسط <bdi dir="ltr">#{al.installmentNumber}</bdi>: {al.description}</>
                        )}
                      </span>
                      <strong className="text-[#182E2A]">
                        <EgpAmount piastres={al.amountPiastres} />
                      </strong>
                    </div>
                  ))}
                </div>
              )}

              {activeReceipt.headerSnapshot.expenseAllocations &&
                activeReceipt.headerSnapshot.expenseAllocations.length > 0 && (
                  <div className="p-2.5 bg-[#F9FBFC] border border-[#E8F2ED] rounded text-sm space-y-1">
                    <span className="font-bold text-[#182E2A] block">تفصيل سداد المصاريف:</span>
                    {activeReceipt.headerSnapshot.expenseAllocations.map((al) => (
                      <div key={al.expenseId} className="flex flex-wrap justify-between gap-2 text-[#586B65]">
                        <span>{al.description}</span>
                        <strong className="text-[#182E2A]">
                          <EgpAmount piastres={al.amountPiastres} />
                        </strong>
                      </div>
                    ))}
                  </div>
                )}

              <div
                data-testid="receipt-administrative-notice"
                className="p-2.5 bg-amber-50 border border-amber-200 text-[#805C24] rounded text-sm font-semibold flex items-center gap-2"
              >
                <IconWarning className="w-4 h-4 shrink-0" />
                <span>{activeReceipt.administrativeNotice || ADMINISTRATIVE_NOTICE}</span>
              </div>

              <div className="flex justify-end gap-2 print:hidden">
                <button
                  type="button"
                  data-testid="print-receipt-button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                >
                  <IconDocument className="w-4 h-4" />
                  <span>طباعة الإيصال</span>
                </button>
              </div>
        </AccessibleDialog>
      )}

      {/* Accessible Arabic Notice / Confirmation Modal */}
      {promptModal && (
        <AccessibleDialog
          isOpen
          onClose={() => setPromptModal(null)}
          dataTestId="finance-prompt-dialog"
          ariaLabelledBy="finance-prompt-dialog-title"
          ariaDescribedBy="finance-prompt-dialog-desc"
          initialFocusRef={promptDismissBtnRef}
          returnFocusRef={promptReturnFocusRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-md p-5 shadow-xl space-y-4 text-right"
        >
          <AccessibleDialogTitle id="finance-prompt-dialog-title" className="text-base font-bold text-[#182E2A]">
            {promptModal.kind === 'pendingOpAlert'
              ? 'عملية معلقة قيد الانتظار'
              : promptModal.kind === 'confirmMatterChange'
              ? 'تجاهل التعديلات غير المحفوظة'
              : promptModal.kind === 'confirmClearPartyScope'
              ? 'تجاهل التعديلات وإلغاء نطاق الموكل'
              : 'إلغاء إعادة المحاولة وتعديل الدفعة'}
          </AccessibleDialogTitle>
          <AccessibleDialogDescription id="finance-prompt-dialog-desc" className="text-sm text-[#586B65] leading-relaxed">
            {promptModal.kind === 'pendingOpAlert'
              ? 'توجد عملية معلقة لم تتأكد نتيجتها بعد. يرجى إعادة المحاولة أو بدء طلب جديد أولاً.'
              : promptModal.kind === 'confirmMatterChange'
              ? 'توجد تعديلات أو مسودات غير محفوظة. هل تريد متابعة تغيير الملف وتجاهل التعديلات الحالية؟'
              : promptModal.kind === 'confirmClearPartyScope'
              ? 'توجد تعديلات أو مسودات غير محفوظة. هل تريد إزالة نطاق الموكل وعرض كل القضايا مع تجاهل التعديلات الحالية؟'
              : 'قد تكون الدفعة السابقة قيد المعالجة أو تم تسجيلها بالفعل. تحقّق من كشف الحساب أولاً قبل إلغاء إعادة المحاولة وبدء طلب جديد.'}
          </AccessibleDialogDescription>
              <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-[#E8F2ED]">
                {promptModal.kind === 'pendingOpAlert' ? (
                  <button
                    ref={promptDismissBtnRef}
                    type="button"
                    data-testid="finance-prompt-dismiss-button"
                    onClick={() => setPromptModal(null)}
                    className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                  >
                    حسناً
                  </button>
                ) : (
                  <>
                    <button
                      ref={promptDismissBtnRef}
                      type="button"
                      data-testid="finance-prompt-cancel-button"
                      onClick={() => setPromptModal(null)}
                      className="px-4 py-2 bg-white hover:bg-[#F7F8F5] border border-[#E1E5DF] text-[#182E2A] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                    >
                      {promptModal.kind === 'confirmMatterChange'
                        ? 'البقاء في الملف الحالي'
                        : promptModal.kind === 'confirmClearPartyScope'
                        ? 'الإبقاء على نطاق الموكل'
                        : 'العودة والاحتفاظ بالطلب'}
                    </button>
                    <button
                      type="button"
                      data-testid="finance-prompt-confirm-button"
                      onClick={() => {
                        const current = promptModal;
                        setPromptModal(null);
                        if (current.kind === 'confirmMatterChange') {
                          applyMatterFilterChange(current.nextMatterId);
                        } else if (current.kind === 'confirmClearPartyScope') {
                          applyClearPartyScope();
                        } else if (current.kind === 'confirmCancelFrozenPayment') {
                          setFrozenPaymentPayload(null);
                          setPaymentIdempotencyKey(createClientIdempotencyKey());
                          setActionError(null);
                          setSessionExpired(false);
                        }
                      }}
                      className="px-4 py-2 bg-[#A4262C] hover:bg-[#8A1F24] text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                    >
                      {promptModal.kind === 'confirmMatterChange'
                        ? 'متابعة وتجاهل التعديلات'
                        : promptModal.kind === 'confirmClearPartyScope'
                        ? 'عرض كل القضايا وتجاهل التعديلات'
                        : 'إلغاء وتعديل الدفعة'}
                    </button>
                  </>
                )}
              </div>
        </AccessibleDialog>
      )}

      {refundingTransaction && (
        <TransactionRefundDialog
          key={refundingTransaction.id}
          transaction={refundingTransaction}
          transactionKindLabel={TRANSACTION_KIND_LABELS[refundingTransaction.kind] || refundingTransaction.kind}
          selectableParties={partyOptions}
          initialPartiesTotal={initialPayerPartiesTotal}
          scopedMatterId={lockedMatterId || selectedMatterId || undefined}
          scopedPartyId={scopedPartyId || undefined}
          returnFocusRef={refundTriggerRef}
          onClose={() => {
            setRefundingTransaction(null);
            setRefundDirty(false);
            setRefundPending(false);
          }}
          onDirtyChange={setRefundDirty}
          onPendingChange={setRefundPending}
          onSuccess={() => {
            setRefundingTransaction(null);
            setRefundDirty(false);
            setRefundPending(false);
            setActionError(null);
            setActionNotice(
              'تم ترحيل رد المبلغ الفعلي (صرف نقدي حقيقي) بنجاح مع بقاء الإيصال الأصلي ثابتاً.'
            );
            void refreshOverview(lockedMatterId || selectedMatterId);
            onDataChanged?.();
          }}
        />
      )}

      {reversingTransaction && (
        <TransactionReversalDialog
          key={reversingTransaction.id}
          transaction={reversingTransaction}
          transactionKindLabel={TRANSACTION_KIND_LABELS[reversingTransaction.kind] || reversingTransaction.kind}
          returnFocusRef={reversalTriggerRef}
          onClose={() => {
            setReversingTransaction(null);
            setReversalDirty(false);
            setReversalPending(false);
          }}
          onDirtyChange={setReversalDirty}
          onPendingChange={setReversalPending}
          onSuccess={() => {
            setReversingTransaction(null);
            setReversalDirty(false);
            setReversalPending(false);
            setActionError(null);
            setActionNotice(
              'تم عكس التسجيل الخاطئ وترحيل قيد العكس الدفتري بنجاح دون أي صرف نقدي فعلي.'
            );
            void refreshOverview(lockedMatterId || selectedMatterId);
            onDataChanged?.();
          }}
        />
      )}
    </div>
  );
}
