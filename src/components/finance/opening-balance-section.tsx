'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import NextLink from 'next/link';
import type {
  PostNonReceiptTransactionResult,
  PostOpeningBalanceInput,
  SelectableFinanceMatterDTO,
} from '@/modules/finance/finance-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { parseEgpToPiastres } from '@/lib/egp-money';
import { EgpAmount, useMaskedMoney } from './finance-ui-helpers';
import {
  isAuthErrorResponse,
  isUncertainMutationOutcome,
} from '@/components/productivity/productivity-ui-types';
import { IconCheck, IconRefresh, IconWarning } from '@/components/stitch-icons';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import { SearchableRecordPicker } from '@/components/ui/searchable-record-picker';

function createClientIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `open-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface OpeningBalanceSectionProps {
  selectableMatters: SelectableFinanceMatterDTO[];
  initialMattersTotal?: number;
  canWriteFinance: boolean;
  initialTodayDate?: string;
  defaultMatterId?: string;
  lockedMatterId?: string;
  headingLevel?: 'h2' | 'h3';
  onSuccess: (result: PostNonReceiptTransactionResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}

export function OpeningBalanceSection({
  selectableMatters,
  initialMattersTotal,
  canWriteFinance,
  initialTodayDate,
  defaultMatterId,
  lockedMatterId,
  headingLevel = 'h3',
  onSuccess,
  onDirtyChange,
  onPendingChange,
}: OpeningBalanceSectionProps) {
  const SectionHeading = headingLevel;
  const { formatMoney } = useMaskedMoney();
  const effectiveDefaultMatterId = lockedMatterId ?? defaultMatterId;
  const [extraMattersById, setExtraMattersById] = useState<
    Record<string, SelectableFinanceMatterDTO & { archived?: boolean }>
  >({});

  const knownMatters = useMemo(() => {
    const map = new Map<string, SelectableFinanceMatterDTO & { archived?: boolean }>();
    for (const m of selectableMatters) {
      map.set(m.matterId, { ...m, archived: m.status === 'ARCHIVED' });
    }
    for (const [id, m] of Object.entries(extraMattersById)) {
      if (!map.has(id)) {
        map.set(id, m);
      }
    }
    return Array.from(map.values());
  }, [selectableMatters, extraMattersById]);

  const initialMatter = useMemo(
    () =>
      knownMatters.find((m) => m.matterId === effectiveDefaultMatterId) ??
      knownMatters[0] ??
      null,
    [knownMatters, effectiveDefaultMatterId]
  );

  const [matterId, setMatterId] = useState(initialMatter?.matterId ?? '');
  const [clientMatterPartyId, setClientMatterPartyId] = useState(
    initialMatter?.clients[0]?.clientMatterPartyId ?? ''
  );
  const [cutoverDate, setCutoverDate] = useState(
    () => initialTodayDate || getCairoTodayDateString()
  );
  const [sourceReference, setSourceReference] = useState('');
  const [openingFeesEgp, setOpeningFeesEgp] = useState('');
  const [openingExpensesEgp, setOpeningExpensesEgp] = useState('');
  const [openingAdvanceEgp, setOpeningAdvanceEgp] = useState('');
  const [description, setDescription] = useState('');
  const [ownerReviewConfirmed, setOwnerReviewConfirmed] = useState(false);

  const [errorMessage, setErrorMessageRaw] = useState<string | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const setErrorMessage = (msg: string | null) => {
    setErrorMessageRaw(msg);
    if (msg) setErrorSeq((s) => s + 1);
  };
  const [sessionExpired, setSessionExpired] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [frozenPayload, setFrozenPayload] = useState<PostOpeningBalanceInput | null>(null);
  const [confirmDiscardFrozen, setConfirmDiscardFrozen] = useState(false);
  const submittingRef = useRef(false);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);

  const selectedMatter = useMemo(
    () => knownMatters.find((m) => m.matterId === matterId) ?? null,
    [knownMatters, matterId]
  );

  useEffect(() => {
    const dirty = Boolean(
      sourceReference.trim() ||
        openingFeesEgp.trim() ||
        openingExpensesEgp.trim() ||
        openingAdvanceEgp.trim() ||
        description.trim() ||
        ownerReviewConfirmed ||
        frozenPayload !== null
    );
    onDirtyChange?.(dirty);
  }, [
    sourceReference,
    openingFeesEgp,
    openingExpensesEgp,
    openingAdvanceEgp,
    description,
    ownerReviewConfirmed,
    frozenPayload,
    onDirtyChange,
  ]);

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

  const [prevDefaultMatterId, setPrevDefaultMatterId] = useState(effectiveDefaultMatterId);
  if (effectiveDefaultMatterId !== prevDefaultMatterId) {
    setPrevDefaultMatterId(effectiveDefaultMatterId);
    const isClean =
      !sourceReference.trim() &&
      !openingFeesEgp.trim() &&
      !openingExpensesEgp.trim() &&
      !openingAdvanceEgp.trim() &&
      !description.trim() &&
      !ownerReviewConfirmed &&
      frozenPayload === null;
    if (isClean && initialMatter) {
      setMatterId(initialMatter.matterId);
      setClientMatterPartyId(initialMatter.clients[0]?.clientMatterPartyId ?? '');
    }
  }

  const effectiveMatterId =
    matterId && selectedMatter ? matterId : (initialMatter?.matterId ?? '');
  const effectiveMatter = useMemo(
    () => knownMatters.find((m) => m.matterId === effectiveMatterId) ?? null,
    [knownMatters, effectiveMatterId]
  );
  const effectiveClientMatterPartyId =
    clientMatterPartyId &&
    effectiveMatter?.clients.some((c) => c.clientMatterPartyId === clientMatterPartyId)
      ? clientMatterPartyId
      : (effectiveMatter?.clients[0]?.clientMatterPartyId ?? '');

  const submitPayload = async (payload: PostOpeningBalanceInput) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);
    setSessionExpired(false);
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
        }
        setErrorMessage(json?.error || 'تعذر ترحيل الرصيد الافتتاحي.');
        return;
      }
      const result = json.data as PostNonReceiptTransactionResult;
      setFrozenPayload(null);
      setSourceReference('');
      setOpeningFeesEgp('');
      setOpeningExpensesEgp('');
      setOpeningAdvanceEgp('');
      setDescription('');
      setOwnerReviewConfirmed(false);
      setSuccessMessage(
        `تم تسجيل الرصيد الافتتاحي المراجع (${formatMoney(result.transaction.totalAmountPiastres)}) بدون أي تحصيل نقدي جديد.`
      );
      onDirtyChange?.(false);
      onPendingChange?.(false);
      onSuccess(result);
    } catch {
      setFrozenPayload(payload);
      setErrorMessage(
        'انقطع الاتصال أثناء تسجيل الرصيد الافتتاحي. اضغط "إعادة المحاولة بنفس الطلب" لتجنب التكرار.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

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

    if (!effectiveMatterId || !effectiveClientMatterPartyId) {
      setErrorMessage('يرجى اختيار ملف القضية والموكل المسؤول.');
      return;
    }
    if (!cutoverDate.trim()) {
      setErrorMessage('يرجى تحديد تاريخ القطع الافتتاحي.');
      return;
    }
    if (!sourceReference.trim()) {
      setErrorMessage('يرجى إدخال مرجع الدفتر أو المستند المراجَع للرصيد الافتتاحي.');
      return;
    }
    if (!ownerReviewConfirmed) {
      setErrorMessage('يجب تأكيد مراجعة المالك للرصيد الافتتاحي قبل الترحيل.');
      return;
    }

    const parseOptionalPositive = (raw: string, label: string): string | undefined => {
      if (!raw.trim()) return undefined;
      const val = parseEgpToPiastres(raw);
      if (val <= 0n) {
        throw new Error(`قيمة ${label} يجب أن تكون أكبر من صفر.`);
      }
      return val.toString();
    };

    let fees: string | undefined;
    let expenses: string | undefined;
    let advance: string | undefined;
    try {
      fees = parseOptionalPositive(openingFeesEgp, 'الأتعاب الافتتاحية');
      expenses = parseOptionalPositive(openingExpensesEgp, 'المصاريف الافتتاحية');
      advance = parseOptionalPositive(openingAdvanceEgp, 'الدفعة المقدمة الافتتاحية');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'قيمة المبلغ غير صالحة.');
      return;
    }

    if (!fees && !expenses && !advance) {
      setErrorMessage('يرجى إدخال مبلغ افتتاحي موجب واحد على الأقل.');
      return;
    }

    const payload: PostOpeningBalanceInput = {
      kind: 'OPENING_BALANCE',
      matterId: effectiveMatterId,
      clientMatterPartyId: effectiveClientMatterPartyId,
      cutoverDate,
      sourceReference: sourceReference.trim(),
      description: description.trim() || undefined,
      ownerReviewConfirmed: true,
      ...(fees ? { openingFeesPiastres: fees } : {}),
      ...(expenses ? { openingExpensesPiastres: expenses } : {}),
      ...(advance ? { openingAdvancePiastres: advance } : {}),
      idempotencyKey: createClientIdempotencyKey(),
    };

    void submitPayload(payload);
  };

  if (!canWriteFinance) {
    return null;
  }

  return (
    <section
      data-testid="opening-balance-section"
      className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-5 space-y-4"
      dir="rtl"
      lang="ar-EG"
    >
      <div className="pb-3 border-b border-[#E8F2ED]">
        <SectionHeading className="text-base sm:text-lg font-bold text-[#182E2A]">
          تسجيل رصيد افتتاحي مراجَع للانتقال
        </SectionHeading>
        <p className="text-xs text-[#586B65] mt-1">
          مخصص لنقل أرصدة الدفتر الورقي بعد المراجعة: تُفصل ذمم الأتعاب والمصاريف المستردة وأموال الموكلين المقدمة، ولا يُسجّل أي تحصيل نقدي جديد.
        </p>
      </div>

      {errorMessage && (
        <div
          ref={errorAlertRef}
          tabIndex={-1}
          role="alert"
          data-testid="opening-balance-error"
          className="flex flex-col gap-2 p-3 rounded-[9px] bg-red-50 border border-red-200 text-xs sm:text-sm text-[#A4262C] focus:outline-none"
        >
          <div className="flex items-start gap-2">
            <IconWarning className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          {sessionExpired && (
            <NextLink
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              className="self-start inline-flex items-center px-3 py-2 rounded-[9px] bg-[#15594B] text-white text-xs font-bold hover:bg-[#0E4338] min-h-[44px]"
            >
              تسجيل الدخول في نافذة جديدة
            </NextLink>
          )}
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          data-testid="opening-balance-success"
          className="flex items-start gap-2 p-3 rounded-[9px] bg-emerald-50 border border-emerald-200 text-xs sm:text-sm text-[#1F5E3B]"
        >
          <IconCheck className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label htmlFor="open-matter" className="block text-sm font-semibold text-[#182E2A] mb-1">
              ملف القضية
            </label>
            <SearchableRecordPicker<SelectableFinanceMatterDTO & { archived?: boolean }>
              id="open-matter"
              testId="opening-matter-select"
              endpoint="/api/pickers/matters?context=finance_write"
              label="ملف القضية للرصيد الافتتاحي"
              value={effectiveMatterId}
              options={
                lockedMatterId
                  ? knownMatters.filter((m) => m.matterId === lockedMatterId)
                  : knownMatters
              }
              initialTotal={lockedMatterId ? undefined : initialMattersTotal}
              allowEmpty={knownMatters.length === 0}
              emptyLabel="اختر الملف..."
              disabled={Boolean(lockedMatterId) || isSubmitting || frozenPayload !== null}
              selectClassName="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base text-[#182E2A] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)] disabled:bg-[#F3F6F8]"
              searchPlaceholder="ابحث برقم الملف أو العنوان أو الموكل..."
              renderOptionLabel={(m) => `${m.fileCode} — ${m.title}`}
              mapItem={(m) => ({
                id: m.matterId,
                code: m.fileCode,
                label: m.title,
                secondaryLabel: m.clients[0]?.partyName,
                archived: m.status === 'ARCHIVED' || m.archived === true,
              })}
              onChangeValue={(nextId) => {
                const next = knownMatters.find((m) => m.matterId === nextId);
                setMatterId(nextId);
                setClientMatterPartyId(next?.clients[0]?.clientMatterPartyId ?? '');
                setFrozenPayload(null);
              }}
              onSelect={(item) => {
                if (item) {
                  setExtraMattersById((prev) => ({ ...prev, [item.matterId]: item }));
                  setMatterId(item.matterId);
                  setClientMatterPartyId(item.clients[0]?.clientMatterPartyId ?? '');
                } else {
                  setMatterId('');
                  setClientMatterPartyId('');
                }
                setFrozenPayload(null);
              }}
              onAuthError={() => setSessionExpired(true)}
            />
          </div>

          <div>
            <label htmlFor="open-client" className="block text-sm font-semibold text-[#182E2A] mb-1">
              الموكل المسؤول
            </label>
            <select
              id="open-client"
              data-testid="opening-client-select"
              disabled={isSubmitting || frozenPayload !== null}
              value={effectiveClientMatterPartyId}
              onChange={(e) => {
                setClientMatterPartyId(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            >
              {(effectiveMatter?.clients.length ?? 0) === 0 && <option value="">اختر الموكل...</option>}
              {(effectiveMatter?.clients ?? []).map((c) => (
                <option key={c.clientMatterPartyId} value={c.clientMatterPartyId}>
                  {c.partyName}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="open-cutover" className="block text-sm font-semibold text-[#182E2A] mb-1">
              تاريخ القطع الافتتاحي
            </label>
            <ArabicDateField
              id="open-cutover"
              dataTestId="opening-cutover-input"
              required
              disabled={isSubmitting || frozenPayload !== null}
              value={cutoverDate}
              onChange={(nextIso) => {
                setCutoverDate(nextIso);
                setFrozenPayload(null);
              }}
              inputClassName="border-[#74877E] text-base sm:text-sm text-[#182E2A] disabled:bg-[#F3F6F8]"
            />
          </div>

          <div>
            <label htmlFor="open-source" className="block text-sm font-semibold text-[#182E2A] mb-1">
              مرجع المصدر / الدفتر الورقي
            </label>
            <input
              id="open-source"
              data-testid="opening-source-input"
              type="text"
              dir="auto"
              maxLength={120}
              disabled={isSubmitting || frozenPayload !== null}
              placeholder="PAPER-REG-2026-01"
              value={sourceReference}
              onChange={(e) => {
                setSourceReference(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="open-fees" className="block text-sm font-semibold text-[#182E2A] mb-1">
              أتعاب افتتاحية مستحقة (ج.م)
            </label>
            <input
              id="open-fees"
              data-testid="opening-fees-input"
              type="text"
              inputMode="decimal"
              dir="ltr"
              disabled={isSubmitting || frozenPayload !== null}
              placeholder="اختياري"
              value={openingFeesEgp}
              onChange={(e) => {
                setOpeningFeesEgp(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>

          <div>
            <label
              htmlFor="open-expenses"
              className="block text-sm font-semibold text-[#182E2A] mb-1"
            >
              مصاريف افتتاحية مستردة (ج.م)
            </label>
            <input
              id="open-expenses"
              data-testid="opening-expenses-input"
              type="text"
              inputMode="decimal"
              dir="ltr"
              disabled={isSubmitting || frozenPayload !== null}
              placeholder="اختياري"
              value={openingExpensesEgp}
              onChange={(e) => {
                setOpeningExpensesEgp(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>

          <div>
            <label
              htmlFor="open-advance"
              className="block text-sm font-semibold text-[#182E2A] mb-1"
            >
              دفعة مقدمة افتتاحية للموكل (ج.م)
            </label>
            <input
              id="open-advance"
              data-testid="opening-advance-input"
              type="text"
              inputMode="decimal"
              dir="ltr"
              disabled={isSubmitting || frozenPayload !== null}
              placeholder="اختياري"
              value={openingAdvanceEgp}
              onChange={(e) => {
                setOpeningAdvanceEgp(e.target.value);
                setFrozenPayload(null);
              }}
              className="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
            />
          </div>
        </div>

        <div>
          <label htmlFor="open-desc" className="block text-sm font-semibold text-[#182E2A] mb-1">
            ملاحظة المراجعة (اختياري)
          </label>
          <input
            id="open-desc"
            data-testid="opening-desc-input"
            type="text"
            maxLength={500}
            disabled={isSubmitting || frozenPayload !== null}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setFrozenPayload(null);
            }}
            placeholder="رصيد افتتاحي منقول من السجل الورقي بعد مراجعة المكتب"
            className="w-full min-h-[44px] rounded-[9px] border border-[#C3D1D7] bg-white px-3 py-2 text-base sm:text-sm text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#1E566E] disabled:bg-[#F3F6F8]"
          />
        </div>

        <label className="flex items-center gap-2 min-h-[44px] text-xs sm:text-sm text-[#182E2A] cursor-pointer">
          <input
            type="checkbox"
            data-testid="opening-confirm-checkbox"
            disabled={isSubmitting || frozenPayload !== null}
            checked={ownerReviewConfirmed}
            onChange={(e) => {
              setOwnerReviewConfirmed(e.target.checked);
              setFrozenPayload(null);
            }}
            className="w-4 h-4 rounded border-[#C3D1D7] text-[#1E566E] focus:ring-[#1E566E]"
          />
          <span>
            أؤكد أن المالك راجع هذه الأرصدة الافتتاحية مع الدفتر الورقي وأنها لا تمثل تحصيلاً نقدياً جديداً.
          </span>
        </label>

        {(() => {
          const previewVal = (raw: string): { valid: true; piastres: bigint } | { valid: false } | null => {
            if (!raw.trim()) return null;
            try {
              const p = parseEgpToPiastres(raw);
              return p > 0n ? { valid: true, piastres: p } : { valid: false };
            } catch {
              return { valid: false };
            }
          };
          const feesPreview = previewVal(openingFeesEgp);
          const expensesPreview = previewVal(openingExpensesEgp);
          const advancePreview = previewVal(openingAdvanceEgp);
          if (!feesPreview && !expensesPreview && !advancePreview) return null;
          const renderPreviewAmount = (pv: { valid: true; piastres: bigint } | { valid: false }) =>
            pv.valid ? (
              <strong className="text-[#182E2A]">
                <EgpAmount piastres={pv.piastres} />
              </strong>
            ) : (
              <strong className="text-[#A4262C]">قيمة غير صالحة</strong>
            );
          return (
            <div
              data-testid="opening-effect-preview"
              className="p-3 rounded-[9px] bg-[#F9FBFC] border border-[#E1E5DF] text-xs text-[#586B65] space-y-1.5"
            >
              <p className="font-bold text-[#182E2A]">معاينة الأثر قبل الترحيل</p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {feesPreview && (
                  <span>
                    أتعاب افتتاحية مستحقة: {renderPreviewAmount(feesPreview)}
                  </span>
                )}
                {expensesPreview && (
                  <span>
                    مصاريف افتتاحية مستردة: {renderPreviewAmount(expensesPreview)}
                  </span>
                )}
                {advancePreview && (
                  <span>
                    دفعة مقدمة افتتاحية: {renderPreviewAmount(advancePreview)}
                  </span>
                )}
              </div>
              <p>
                النقدية الجديدة المحصّلة:{' '}
                <strong className="text-[#182E2A]">
                  <EgpAmount piastres="0" />
                </strong>{' '}
                (قيد انتقال مراجَع فقط بدون تحصيل نقدي).
              </p>
            </div>
          );
        })()}

        {confirmDiscardFrozen && frozenPayload && (
          <div
            role="alert"
            className="p-3 rounded-[9px] bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2"
          >
            <p className="font-bold">
              تنبيه: قد يكون هذا الرصيد الافتتاحي قد سُجّل أثناء انقطاع الاتصال. أعد المحاولة بنفس الطلب أولاً، وتحقق من السجل المالي قبل إلغاء المحاولة وبدء طلب جديد.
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
                  setErrorMessage(null);
                  setSessionExpired(false);
                }}
                className="px-3 py-1.5 bg-amber-800 text-white rounded-[9px] font-bold min-h-[44px]"
              >
                تأكيد إلغاء المحاولة
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {frozenPayload && !confirmDiscardFrozen && (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setConfirmDiscardFrozen(true)}
              className="px-3 py-2 min-h-[44px] rounded-[9px] border border-[#E1E5DF] text-[#586B65] hover:text-[#182E2A] text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1E566E] disabled:opacity-50"
            >
              إلغاء المحاولة وتعديل البيانات
            </button>
          )}
          <button
            type="submit"
            data-testid="opening-submit-btn"
            disabled={isSubmitting}
            className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[44px] rounded-[9px] bg-[#1E566E] text-white text-xs sm:text-sm font-semibold hover:bg-[#174356] disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-[#1E566E]"
          >
            {frozenPayload ? (
              <>
                <IconRefresh className="w-4 h-4" />
                <span>{isSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة بنفس الطلب'}</span>
              </>
            ) : (
              <span>{isSubmitting ? 'جارٍ ترحيل الرصيد الافتتاحي...' : 'ترحيل الرصيد الافتتاحي المراجع'}</span>
            )}
          </button>
        </div>
      </form>
    </section>
  );
}
