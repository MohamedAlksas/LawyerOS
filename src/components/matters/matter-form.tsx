'use client';

import React, { useState, useEffect, useId, useRef } from 'react';
import { useIsomorphicLayoutEffect } from '@/lib/use-isomorphic-layout-effect';
import { GuardedLink as Link, useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import { usePathname, useRouter } from 'next/navigation';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { isFocusableElement } from '@/components/productivity/productivity-ui-types';
import {
  InlinePartyCreateDialog,
  type InlinePartySelectedValue,
} from '@/components/parties/inline-party-create-dialog';
import { openMatterAction, updateMatterAction } from '@/modules/matters/matter-actions';
import { searchPartiesAction } from '@/modules/parties/actions';
import {
  MatterDTO,
  MatterKind,
  MatterStatus,
  OpenMatterInput,
  UpdateMatterInput,
} from '@/modules/matters/matter-types';
import {
  MATTER_KIND_LABELS,
  MATTER_STATUS_LABELS,
  generateClientRequestId,
  getCairoTodayDate,
  isAuthRecoveryCode,
} from './matter-ui-types';

interface OptionItem {
  id: string;
  name: string;
  isActive?: boolean;
}

interface ClientOptionItem {
  id: string;
  name: string;
  primaryPhone?: string | null;
}

const EMPTY_PARTIES: ClientOptionItem[] = [];

interface MatterFormProps {
  ownerId: string;
  initialMatter?: MatterDTO;
  initialTodayDate?: string;
  practiceAreas: OptionItem[];
  storageLocations: OptionItem[];
  parties?: ClientOptionItem[];
  lookupError?: boolean;
}

type MatterOperation = {
  key: string;
  kind: 'create' | 'update';
  payload: OpenMatterInput | UpdateMatterInput;
};

interface MatterDraft {
  title: string;
  kind: MatterKind;
  status: MatterStatus;
  practiceAreaId: string;
  paperLocationId: string;
  openingDate: string;
  closingDate: string;
  summary: string;
  notes: string;
  expectedVersion: number | undefined;
  selectedClientId: string;
  selectedClientObj: ClientOptionItem | null;
  idempotencyKey: string;
  isDirty: boolean;
  operation: MatterOperation | null;
}

export function MatterForm({
  ownerId,
  initialMatter,
  initialTodayDate,
  practiceAreas,
  storageLocations,
  parties = EMPTY_PARTIES,
  lookupError,
}: MatterFormProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { showToast } = useDiwanPreferences();
  const isEdit = Boolean(initialMatter);
  const draft = useFormDraft<MatterDraft>(
    ownerId, initialMatter ? `/matters/${initialMatter.id}/edit` : '/matters/new',
  );
  const restored = draft.restored;

  // Form State
  const [title, setTitle] = useState(restored?.title ?? initialMatter?.title ?? '');
  const [kind, setKind] = useState<MatterKind>(restored?.kind ?? initialMatter?.kind ?? 'LITIGATION');
  const [status, setStatus] = useState<MatterStatus>(restored?.status ?? initialMatter?.status ?? 'ACTIVE');
  const [practiceAreaId, setPracticeAreaId] = useState(restored?.practiceAreaId ?? initialMatter?.practiceAreaId ?? '');
  const [paperLocationId, setPaperLocationId] = useState(restored?.paperLocationId ?? initialMatter?.paperLocationId ?? '');
  const [openingDate, setOpeningDate] = useState<string>(
    restored?.openingDate ?? (initialMatter ? initialMatter.openingDate ?? '' : (initialTodayDate ?? getCairoTodayDate()))
  );
  const [closingDate, setClosingDate] = useState(restored?.closingDate ?? initialMatter?.closingDate ?? '');
  const [summary, setSummary] = useState(restored?.summary ?? initialMatter?.summary ?? '');
  const [notes, setNotes] = useState(restored?.notes ?? initialMatter?.notes ?? '');
  const [expectedVersion, setExpectedVersion] = useState(restored?.expectedVersion ?? initialMatter?.version);

  // UI States
  const [isSaving, setIsSaving] = useState(false);
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [concurrencyConflict, setConcurrencyConflict] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);

  // In-memory Idempotency Key (frozen across transport retries, regenerated only
  // after the original operation has a definitive committed/rolled-back outcome)
  const [idempotencyKey, setIdempotencyKey] = useState(() => restored?.idempotencyKey ?? generateClientRequestId('mform'));
  const pendingOperationRef = useRef<MatterOperation | null>(restored?.operation ?? null);
  const [operationPending, setOperationPending] = useState(Boolean(restored?.operation));
  const [isDirty, setIsDirty] = useState(restored?.isDirty ?? false);

  // C17: Client Selection with Server-Backed Normalized Search + Inline Creation
  const [selectedClientId, setSelectedClientId] = useState(restored?.selectedClientId ?? '');
  const [selectedClientObj, setSelectedClientObj] = useState<ClientOptionItem | null>(restored?.selectedClientObj ?? null);
  const [selectedClientSource, setSelectedClientSource] = useState<'created' | 'existing' | null>(null);
  const [showInlineCreateClient, setShowInlineCreateClient] = useState(false);
  const [inlineClientEpoch, setInlineClientEpoch] = useState(0);
  const [inlineClientFocusSeq, setInlineClientFocusSeq] = useState(0);
  const [clientSearchQuery, setClientSearchQuery] = useState('');
  const [partiesList, setPartiesList] = useState<ClientOptionItem[]>(parties);
  const [isSearchingClient, setIsSearchingClient] = useState(false);
  const [clientSearchError, setClientSearchError] = useState<string | null>(null);
  const [clientSearchPage, setClientSearchPage] = useState(1);
  const [clientSearchTotalCount, setClientSearchTotalCount] = useState(parties.length);
  const [clientSearchTotalPages, setClientSearchTotalPages] = useState(1);
  const searchGenRef = useRef(0);
  const clientSearchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inlineClientTriggerRef = useRef<HTMLButtonElement | null>(null);
  const clientSearchInputRef = useRef<HTMLInputElement | null>(null);
  const removeClientBtnRef = useRef<HTMLButtonElement | null>(null);
  const clientCardRef = useRef<HTMLDivElement | null>(null);
  const shouldRestoreInlineClientFocusRef = useRef(true);
  const prevMatterRef = useRef(initialMatter);
  const submitMutexRef = useRef(false);

  useEffect(() => {
    return () => {
      if (clientSearchTimerRef.current) clearTimeout(clientSearchTimerRef.current);
    };
  }, []);
  const [prevParties, setPrevParties] = useState(parties);

  if (prevParties !== parties) {
    setPrevParties(parties);
    if (!clientSearchQuery.trim()) {
      setPartiesList(parties);
      setClientSearchTotalCount(parties.length);
    }
  }

  const fields = {
    title, kind, status, practiceAreaId, paperLocationId, openingDate, closingDate, summary,
    notes, expectedVersion, selectedClientId, selectedClientObj, idempotencyKey, isDirty,
  };
  useIsomorphicLayoutEffect(() => {
    if (!draft.isCurrent()) return;
    const operation = pendingOperationRef.current;
    if (isDirty || operation) draft.keep({ ...fields, operation });
    else draft.clear();
  });

  // Keep a restored edit on its original version until the user reloads after a conflict.
  useEffect(() => {
    if (initialMatter && prevMatterRef.current !== initialMatter && !isDirty && !isSaving && !operationPending) {
      prevMatterRef.current = initialMatter;
      setExpectedVersion(initialMatter.version);
      setTitle(initialMatter.title || '');
      setKind(initialMatter.kind || 'LITIGATION');
      setStatus(initialMatter.status || 'ACTIVE');
      setPracticeAreaId(initialMatter.practiceAreaId || '');
      setPaperLocationId(initialMatter.paperLocationId || '');
      setOpeningDate(initialMatter.openingDate || '');
      setClosingDate(initialMatter.closingDate || '');
      setSummary(initialMatter.summary || '');
      setNotes(initialMatter.notes || '');
      setConcurrencyConflict(false);
      setGeneralError(null);
    }
  }, [initialMatter, isDirty, isSaving, operationPending]);

  const formId = useId();
  const formDomId = `${formId}-form`;

  const runClientSearch = async (queryText: string, page: number) => {
    if (clientSearchTimerRef.current) clearTimeout(clientSearchTimerRef.current);
    const gen = ++searchGenRef.current;
    if (!queryText.trim()) {
      setPartiesList(parties);
      setClientSearchError(null);
      setIsSearchingClient(false);
      setClientSearchPage(1);
      setClientSearchTotalCount(parties.length);
      setClientSearchTotalPages(1);
      return;
    }
    setIsSearchingClient(true);
    setClientSearchError(null);
    try {
      const res = await searchPartiesAction({ query: queryText.trim(), page, limit: 20 });
      if (gen !== searchGenRef.current) return;
      if (res.success) {
        setPartiesList(
          res.data.parties.map((p) => ({
            id: p.id,
            name: p.name,
            primaryPhone: p.primaryPhone,
          }))
        );
        setClientSearchPage(res.data.page);
        setClientSearchTotalCount(res.data.totalCount);
        setClientSearchTotalPages(res.data.totalPages);
      } else {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setClientSearchError(res.error || 'تعذر البحث في دليل الأطراف.');
      }
    } catch {
      if (gen === searchGenRef.current) {
        setClientSearchError('حدث خطأ أثناء الاتصال بالخادم للبحث عن الأطراف.');
      }
    } finally {
      if (gen === searchGenRef.current) {
        setIsSearchingClient(false);
      }
    }
  };

  const handleClientSearchChange = (queryText: string) => {
    setClientSearchQuery(queryText);
    // Hide old results immediately so a stale row cannot be selected while the
    // next query is still in flight.
    setPartiesList([]);
    setClientSearchPage(1);
    if (clientSearchTimerRef.current) clearTimeout(clientSearchTimerRef.current);
    if (!queryText.trim()) {
      void runClientSearch(queryText, 1);
      return;
    }
    searchGenRef.current++;
    setIsSearchingClient(true);
    setClientSearchError(null);
    clientSearchTimerRef.current = setTimeout(() => {
      void runClientSearch(queryText, 1);
    }, 250);
  };

  const selectedClient = selectedClientObj || partiesList.find((p) => p.id === selectedClientId) || parties.find((p) => p.id === selectedClientId);

  const openInlineClientDialog = (triggerEl: HTMLButtonElement | null) => {
    inlineClientTriggerRef.current = triggerEl;
    shouldRestoreInlineClientFocusRef.current = true;
    setInlineClientEpoch((ep) => ep + 1);
    setShowInlineCreateClient(true);
  };

  useEffect(() => {
    if (inlineClientFocusSeq === 0 || showInlineCreateClient || !selectedClientId) return;
    let rafId: number | null = null;
    const timeoutId = setTimeout(() => {
      rafId = requestAnimationFrame(() => {
        const target = isFocusableElement(removeClientBtnRef.current)
          ? removeClientBtnRef.current
          : clientCardRef.current;
        if (isFocusableElement(target)) {
          target.focus();
        }
      });
    }, 0);
    return () => {
      clearTimeout(timeoutId);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [inlineClientFocusSeq, selectedClientId, showInlineCreateClient]);

  const handleInlineClientSelected = (
    party: InlinePartySelectedValue,
    source: 'created' | 'existing'
  ) => {
    if (clientSearchTimerRef.current) clearTimeout(clientSearchTimerRef.current);
    searchGenRef.current += 1;
    setIsSearchingClient(false);
    setClientSearchError(null);
    setSelectedClientId(party.id);
    setSelectedClientObj(party);
    setSelectedClientSource(source);
    setPartiesList((prev) => [party, ...prev.filter((item) => item.id !== party.id)]);
    setIsDirty(true);
    shouldRestoreInlineClientFocusRef.current = false;
    setShowInlineCreateClient(false);
    setInlineClientFocusSeq((seq) => seq + 1);
    requestAnimationFrame(() => {
      showToast(
        source === 'created'
          ? 'تم حفظ الموكل في دليل الأطراف واختياره للملف'
          : 'تم اختيار الموكل المسجّل مسبقاً'
      );
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitMutexRef.current || isSaving || !draft.isCurrent()) return;
    if (!title.trim()) {
      setFieldErrors({ title: 'عنوان الملف أو موضوعه مطلوب.' });
      setGeneralError('يرجى إدخال عنوان الملف قبل الحفظ.');
      return;
    }
    submitMutexRef.current = true;
    setIsSaving(true);
    setGeneralError(null);
    setFieldErrors({});
    setConcurrencyConflict(false);
    setSessionExpired(false);

    // Freeze the exact semantic payload with its key before the first attempt.
    // Every retry after an uncertain outcome resubmits this snapshot, so a
    // locally edited form cannot become a second operation under the same key.
    let operation = pendingOperationRef.current;
    if (!operation) {
      if (isEdit && initialMatter) {
        const payload: UpdateMatterInput = {
          id: initialMatter.id,
          expectedVersion: expectedVersion ?? initialMatter.version,
          title: title.trim(),
          kind,
          status,
          practiceAreaId: practiceAreaId || null,
          paperLocationId: paperLocationId || null,
          openingDate: openingDate || null,
          closingDate: status === 'CLOSED' ? (closingDate || null) : null,
          summary: summary.trim() || null,
          notes: notes.trim() || null,
          idempotencyKey,
        };
        operation = { key: idempotencyKey, kind: 'update', payload };
      } else {
        const payload: OpenMatterInput = {
          title: title.trim(),
          kind,
          practiceAreaId: practiceAreaId || null,
          paperLocationId: paperLocationId || null,
          openingDate: openingDate || null,
          summary: summary.trim() || null,
          notes: notes.trim() || null,
          initialClientId: selectedClientId || null,
          status: selectedClientId ? 'ACTIVE' : 'DRAFT',
          idempotencyKey,
        };
        operation = { key: idempotencyKey, kind: 'create', payload };
      }
      pendingOperationRef.current = operation;
    }
    draft.keep({ ...fields, operation });

    try {
      const res =
        operation.kind === 'update'
          ? await updateMatterAction(operation.payload as UpdateMatterInput)
          : await openMatterAction(operation.payload as OpenMatterInput);

      const isDefinitiveFailure =
        !res.success &&
        !isAuthRecoveryCode(res.code) &&
        Boolean(res.code) &&
        res.code !== 'INTERNAL_ERROR' &&
        res.code !== 'DATABASE_UNAVAILABLE' &&
        res.code !== 'IDEMPOTENCY_CONCURRENT_CONFLICT';
      if (res.success || isDefinitiveFailure) {
        draft.clear();
      }

      if (!draft.isCurrent()) {
        setIsSaving(false);
        return;
      }

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setSessionExpired(true);
          setOperationPending(true);
          setGeneralError(
            'انتهت صلاحية الجلسة أو يلزم استكمال التحقق أثناء تحرير النموذج. تم تجميد العملية الأصلية والحفاظ على البيانات في الذاكرة؛ سجّل الدخول في نافذة جديدة ثم أعد محاولة الحفظ الأصلية.'
          );
        } else if (res.code === 'CONCURRENCY_CONFLICT') {
          // The server definitively rejected the operation: a newer version exists.
          pendingOperationRef.current = null;
          setOperationPending(false);
          setIdempotencyKey(generateClientRequestId('mform'));
          setConcurrencyConflict(true);
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          // Outcome is uncertain: keep the frozen key/payload and never rotate.
          setOperationPending(true);
          setGeneralError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'العملية قيد المعالجة حالياً على الخادم. أُبقيت العملية مجمّدة؛ أعد المحاولة بنفس المفتاح.'
              : res.error ||
                'لم يتأكد وصول العملية إلى الخادم. أُبقيت العملية الأصلية مجمّدة؛ أعد المحاولة أو ابدأ تعديلاً جديداً بعد التحقق من النتيجة.'
          );
        } else {
          // Definitive validation rejection: the transaction rolled back.
          pendingOperationRef.current = null;
          setOperationPending(false);
          setIdempotencyKey(generateClientRequestId('mform'));
          setGeneralError(res.error || 'تعذر حفظ بيانات الملف.');
          if (res.fieldErrors) setFieldErrors(res.fieldErrors);
        }
        setIsSaving(false);
        return;
      }

      pendingOperationRef.current = null;
      draft.clear();
      setOperationPending(false);
      setIsDirty(false);
      router.replace(`/matters/${res.data.matter.id}`);
      router.refresh();
    } catch {
      // C09: transport failure leaves the committed outcome unknown. Keep the
      // original key AND payload frozen; do not create a new operation.
      setOperationPending(true);
      setGeneralError(
        'حدث خطأ في الاتصال أثناء حفظ البيانات. العملية الأصلية محفوظة ويمكنك إعادة المحاولة بأمان.'
      );
      setIsSaving(false);
    } finally {
      submitMutexRef.current = false;
    }
  };

  const handleStartNewEdit = () => {
    // P1/U1: Block dropping an unconfirmed creation to prevent duplicate row creation
    if (!isEdit && operationPending) {
      setGeneralError('يلزم التحقق من نتيجة إنشاء الملف الأصلي أو إعادة المحاولة لتفادي تكرار الإنشاء قبل بدء عملية جديدة.');
      return;
    }
    pendingOperationRef.current = null;
    setOperationPending(false);
    setSessionExpired(false);
    setGeneralError(null);
    setIdempotencyKey(generateClientRequestId('mform'));
    setIsDirty(true);
  };

  useLeaveGuard(isDirty || operationPending, isSaving);

  useEffect(() => {
    if (Object.keys(fieldErrors).length === 0) return;
    const form = document.getElementById(formDomId);
    (form?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? form?.querySelector<HTMLElement>('[role="alert"]'))?.focus();
  }, [fieldErrors, formDomId]);

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Lookup read failure alert (U8) */}
      {lookupError && (
        <div
          role="alert"
          data-testid="lookup-read-error-banner"
          className="p-4 bg-amber-50 border border-amber-300 rounded-[9px] text-amber-950 space-y-2 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>تعذر تحميل بعض البيانات المرجعية بالكامل</span>
          </div>
          <p className="leading-relaxed">
            حدث خطأ أثناء استرجاع دوائر التخصص أو أماكن الحفظ من الخادم. يمكنك إعادة تحميل الصفحة.
          </p>
          <button
            type="button"
            onClick={() => router.refresh()}
            className="inline-flex items-center justify-center px-3 py-1.5 bg-[#15594B] text-white rounded font-semibold text-xs min-h-[44px]"
          >
            إعادة تحميل الصفحة
          </button>
        </div>
      )}

      {/* Header */}
      <div className="pb-4 border-b border-[#E1E5DF] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <nav aria-label="مسار التنقل" className="text-xs text-[#586B65] mb-1">
            <Link href="/matters" className="hover:text-[#15594B] hover:underline">
              ملفات القضايا
            </Link>
            <span aria-hidden="true" className="mx-1.5">/</span>
            <span>{isEdit ? 'تعديل الملف' : 'فتح ملف جديد'}</span>
          </nav>
          <h1 className="text-2xl font-bold text-[#182E2A] [overflow-wrap:anywhere]">
            {isEdit ? `تعديل الملف: ${initialMatter?.title}` : 'فتح ملف قضية جديد'}
          </h1>
        </div>

        {isEdit && initialMatter && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-[#586B65]">كود الملف:</span>
            <bdi dir="ltr" className="font-mono text-sm font-bold bg-slate-100 text-[#15594B] px-2.5 py-1 rounded border border-slate-300">
              {initialMatter.fileCode}
            </bdi>
          </div>
        )}
      </div>

      {/* Concurrency Conflict Alert */}
      {concurrencyConflict && (
        <div
          role="alert"
          data-testid="concurrency-conflict-alert"
          className="p-4 bg-amber-50 border border-amber-300 rounded-[9px] text-amber-900 space-y-3"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>تعارض في التعديل المتزامن (تحديث أحدث متوفر)</span>
          </div>
          <p className="text-xs leading-relaxed">
            تم تعديل بيانات هذا الملف من نافذة أخرى أو مستخدم آخر أثناء تحريرك للبيانات. للحفاظ على سلامة القيود، يرجى تحديث الصفحة لمراجعة أحدث التعديلات ثم إعادة الحفظ.
          </p>
          <div>
            <button
              type="button"
              onClick={() => {
                pendingOperationRef.current = null;
                setOperationPending(false);
                draft.clear();
                setIsDirty(false);
                router.refresh();
              }}
              className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] min-h-[44px]"
            >
              تحديث الصفحة وتحميل أحدث البيانات
            </button>
          </div>
        </div>
      )}

      {/* Session Expired Recovery Alert */}
      {sessionExpired && (
        <div
          role="alert"
          data-testid="session-expired-recovery-alert"
          className="p-4 bg-amber-50 border border-amber-300 rounded-[9px] text-amber-900 space-y-3"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>انتهت صلاحية الجلسة أو تم إلغاؤها أثناء تحرير النموذج</span>
          </div>
          <p className="text-xs leading-relaxed">
            تم الحفاظ على كافة البيانات والتعديلات المدخلة في ذاكرة الصفحة دون فقدان. يرجى تسجيل الدخول في نافذة جديدة لتجديد الجلسة ثم العودة هنا والضغط على زر &quot;إعادة محاولة الحفظ&quot; لإتمام العملية الأصلية.
          </p>
          <div className="flex items-center gap-3 pt-1">
            <a
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="session-recovery-login-link"
              className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] hover:bg-[#114252] transition-colors inline-flex items-center min-h-[44px]"
            >
              فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
            </a>
            <button
              type="submit"
              form={formDomId}
              disabled={isSaving}
              aria-busy={isSaving}
              data-testid="session-recovery-retry-button"
              className="px-3 py-1.5 border border-[#15594B] text-[#15594B] bg-white text-xs font-semibold rounded-[9px] hover:bg-[#F7F8F5] transition-colors min-h-[44px] disabled:opacity-50"
            >
              {isSaving ? 'جارٍ إعادة المحاولة...' : 'إعادة محاولة الحفظ'}
            </button>
          </div>
        </div>
      )}

      {/* Frozen original operation (uncertain outcome) */}
      {operationPending && !sessionExpired && (
        <div
          role="alert"
          data-testid="operation-pending-banner"
          className="p-4 bg-sky-50 border border-sky-300 rounded-[9px] text-sky-950 space-y-3"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>العملية الأصلية معلّقة بانتظار نتيجة مؤكدة</span>
          </div>
          <p className="text-xs leading-relaxed">
            أُبقيت العملية الأصلية بنفس المفتاح ونفس البيانات المجمّدة. الحقول معطّلة حتى تتأكد النتيجة؛
            إعادة المحاولة لا تنشئ عملية مكررة. إذا كنت تريد اعتماد تعديلات جديدة بدلاً منها، ابدأ تعديلاً جديداً صراحةً.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              form={formDomId}
              disabled={isSaving}
              aria-busy={isSaving}
              data-testid="operation-retry-button"
              className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] min-h-[44px] disabled:opacity-50"
            >
              {isSaving ? 'جارٍ إعادة المحاولة...' : 'إعادة محاولة العملية الأصلية'}
            </button>
            {isEdit && (
              <button
                type="button"
                onClick={handleStartNewEdit}
                data-testid="operation-start-new-button"
                className="px-3 py-1.5 bg-white border border-[#15594B] text-[#15594B] text-xs font-semibold rounded-[9px] min-h-[44px]"
              >
                بدء تعديل جديد (يتخلى عن العملية المعلّقة)
              </button>
            )}
          </div>
        </div>
      )}

      {/* General Error Banner */}
      {generalError && (
        <div
          role="alert"
          data-testid="form-error-banner"
          className="p-4 bg-red-50 border border-red-200 rounded-[9px] text-[#A4262C] space-y-1"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>تعذر إتمام العملية</span>
          </div>
          <p className="text-xs leading-relaxed">{generalError}</p>
        </div>
      )}

      <form
        id={formDomId}
        noValidate
        onSubmit={handleSubmit}
        onChange={() => setIsDirty(true)}
        className="space-y-6"
      >
        <fieldset disabled={operationPending || isSaving} className="space-y-6 border-0 p-0 m-0 min-w-0">
        {/* Section 1: Basic Information */}
        <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-5 sm:p-6 shadow-xs space-y-4">
          <h2 className="text-base font-bold text-[#182E2A] pb-2 border-b border-[#E8F2ED]">
            البيانات الأساسية للملف
          </h2>

          {/* Title */}
          <div className="space-y-1">
            <label htmlFor={`${formId}-title`} className="block text-xs font-bold text-[#182E2A]">
              عنوان الملف أو موضوعه <span className="text-red-600">*</span>
            </label>
            <input
              id={`${formId}-title`}
              type="text"
              required
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="مثال: دعوى تعويض عن حادث سيارة ضد شركة التأمين"
              data-testid="matter-title-input"
              aria-invalid={Boolean(fieldErrors.title)}
              aria-describedby={fieldErrors.title ? `${formId}-title-error` : undefined}
              className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] placeholder-[#586B65] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
            />
            {fieldErrors.title && (
              <p id={`${formId}-title-error`} className="text-xs text-red-600 font-medium">
                {fieldErrors.title}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* Kind */}
            <div className="space-y-1">
              <label htmlFor={`${formId}-kind`} className="block text-xs font-bold text-[#182E2A]">
                طبيعة العمل القانوني <span className="text-red-600">*</span>
              </label>
              <select
                id={`${formId}-kind`}
                value={kind}
                onChange={(e) => setKind(e.target.value as MatterKind)}
                data-testid="matter-kind-select"
                className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                {(['LITIGATION', 'CONSULTATION', 'CONTRACT', 'OTHER'] as MatterKind[]).map((k) => (
                  <option key={k} value={k}>
                    {MATTER_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>

            {/* Practice Area */}
            <div className="space-y-1">
              <label htmlFor={`${formId}-practiceArea`} className="block text-xs font-bold text-[#182E2A]">
                دائرة التخصص القانوني (اختياري)
              </label>
              <select
                id={`${formId}-practiceArea`}
                value={practiceAreaId}
                onChange={(e) => setPracticeAreaId(e.target.value)}
                data-testid="matter-practice-area-select"
                className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                <option value="">— غير محدد —</option>
                {practiceAreas.map((pa) => {
                  const isCurrent = pa.id === practiceAreaId;
                  if (pa.isActive === false && !isCurrent) {
                    return (
                      <option key={pa.id} value={pa.id} disabled>
                        {pa.name} (معطل)
                      </option>
                    );
                  }
                  return (
                    <option key={pa.id} value={pa.id}>
                      {pa.name} {pa.isActive === false ? ' (معطل - تاريخي)' : ''}
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* Opening Date */}
            <div className="space-y-1">
              <label htmlFor={`${formId}-openingDate`} className="block text-xs font-bold text-[#182E2A]">
                تاريخ فتح الملف بالمكتب
              </label>
              <input
                id={`${formId}-openingDate`}
                type="date"
                dir="ltr"
                value={openingDate}
                onChange={(e) => setOpeningDate(e.target.value)}
                data-testid="matter-opening-date-input"
                aria-invalid={Boolean(fieldErrors.openingDate)}
                aria-describedby={fieldErrors.openingDate ? `${formId}-openingDate-error` : undefined}
                className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
              {fieldErrors.openingDate && <p id={`${formId}-openingDate-error`} className="text-xs text-red-700">{fieldErrors.openingDate}</p>}
            </div>

            {/* Status (Edit mode only - C14: excludes ARCHIVED in T06) */}
            {isEdit && (
              <div className="space-y-1">
                <label htmlFor={`${formId}-status`} className="block text-xs font-bold text-[#182E2A]">
                  حالة الملف <span className="text-red-600">*</span>
                </label>
                <select
                  id={`${formId}-status`}
                  value={status}
                  onChange={(e) => {
                    const nextStatus = e.target.value as MatterStatus;
                    setStatus(nextStatus);
                    if (nextStatus !== 'CLOSED') {
                      setClosingDate('');
                      setFieldErrors((prev) => {
                        if (!prev.closingDate) return prev;
                        const { closingDate: _ignored, ...rest } = prev;
                        void _ignored;
                        return rest;
                      });
                    }
                  }}
                  data-testid="matter-status-select"
                  className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                >
                  <option value="ACTIVE">{MATTER_STATUS_LABELS.ACTIVE}</option>
                  <option value="DRAFT">{MATTER_STATUS_LABELS.DRAFT}</option>
                  <option value="ON_HOLD">{MATTER_STATUS_LABELS.ON_HOLD}</option>
                  <option value="CLOSED">{MATTER_STATUS_LABELS.CLOSED}</option>
                </select>
              </div>
            )}
          </div>

          {/* Closing Date if Closed */}
          {isEdit && status === 'CLOSED' && (
            <div className="space-y-1 pt-2">
              <label htmlFor={`${formId}-closingDate`} className="block text-xs font-bold text-[#182E2A]">
                تاريخ إغلاق الملف
              </label>
              <input
                id={`${formId}-closingDate`}
                type="date"
                dir="ltr"
                value={closingDate}
                onChange={(e) => setClosingDate(e.target.value)}
                data-testid="matter-closing-date-input"
                aria-invalid={Boolean(fieldErrors.closingDate)}
                aria-describedby={fieldErrors.closingDate ? `${formId}-closingDate-error` : undefined}
                className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
              {fieldErrors.closingDate && <p id={`${formId}-closingDate-error`} className="text-xs text-red-700">{fieldErrors.closingDate}</p>}
            </div>
          )}
        </div>

        {/* Section 2: Initial Client Selection (Create Mode only - C17 Normalized Bounded Search) */}
        {!isEdit && (
          <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-5 sm:p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
              <h2 className="text-base font-bold text-[#182E2A]">
                الموكل الأساسي (اختياري عند الفتح)
              </h2>
              <span className="text-xs text-[#586B65]">
                {selectedClientId ? 'سيتم فتح الملف كملف نشط' : 'سيتم فتح الملف كمسودة'}
              </span>
            </div>

            <p className="text-xs text-[#586B65] leading-relaxed">
              يمكنك فتح الملف الآن كمسودة بدون موكل، ولكن لتنشيط الملف وبدء ربط التوكيلات والقيود القضائية يجب ربط موكل واحد على الأقل.
            </p>

            {selectedClient ? (
              <div
                ref={clientCardRef}
                tabIndex={-1}
                data-testid="selected-client-card"
                className="flex flex-wrap items-center justify-between gap-2 p-3 bg-emerald-50 border border-emerald-200 rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                  <span className="text-sm font-bold text-emerald-900 block">
                    {selectedClient.name}
                  </span>
                  {selectedClient.primaryPhone && (
                    <bdi dir="ltr" className="text-xs text-emerald-700 font-mono block w-fit">
                      {selectedClient.primaryPhone}
                    </bdi>
                  )}
                  {selectedClientSource === 'created' && (
                    <p
                      data-testid="inline-created-client-note"
                      className="text-xs text-emerald-900"
                    >
                      تم حفظ الموكل في دليل الأطراف واختياره لهذا الملف. لو ألغيت فتح الملف يظل محفوظاً في دليل الأطراف.
                    </p>
                  )}
                </div>

                <button
                  ref={removeClientBtnRef}
                  type="button"
                  data-testid="remove-selected-client-button"
                  onClick={() => {
                    setSelectedClientId('');
                    setSelectedClientObj(null);
                    setSelectedClientSource(null);
                    setIsDirty(true);
                    requestAnimationFrame(() => clientSearchInputRef.current?.focus());
                  }}
                  className="text-xs font-semibold text-red-700 hover:text-red-900 px-3 py-1.5 rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
                >
                  إزالة واختيار موكل آخر
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label htmlFor={`${formId}-clientSearch`} className="block text-xs font-bold text-[#182E2A]">
                    البحث عن موكل في دليل الأطراف
                  </label>
                  <input
                    ref={clientSearchInputRef}
                    id={`${formId}-clientSearch`}
                    type="text"
                    value={clientSearchQuery}
                    onChange={(e) => handleClientSearchChange(e.target.value)}
                    placeholder="ابحث عن موكل بالاسم (يدعم التوحيد اللغوي للألف والهمزة)..."
                    data-testid="client-search-input"
                    className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] placeholder-[#586B65] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                  />
                </div>

                {isSearchingClient ? (
                  <p role="status" aria-live="polite" className="text-xs text-[#586B65] italic">
                    جارٍ البحث في دليل الأطراف...
                  </p>
                ) : clientSearchError ? (
                  <div
                    role="alert"
                    data-testid="client-search-error"
                    className="p-3 bg-red-50 border border-red-200 rounded-[9px] text-xs text-[#A4262C] flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="font-semibold [overflow-wrap:anywhere]">{clientSearchError}</span>
                    <button
                      type="button"
                      data-testid="retry-client-search-button"
                      onClick={() => void runClientSearch(clientSearchQuery, clientSearchPage)}
                      className="px-3 py-1.5 bg-white border border-red-300 text-[#A4262C] font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
                    >
                      إعادة البحث
                    </button>
                  </div>
                ) : partiesList.length === 0 ? (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="client-search-empty-state"
                    className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] text-xs text-[#586B65] flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="[overflow-wrap:anywhere]">
                      {clientSearchQuery.trim()
                        ? 'لم يتم العثور على أطراف مطابقة للبحث. يمكنك حفظ الملف كمسودة أو إضافة موكل جديد مباشرة دون مغادرة الصفحة.'
                        : 'لا يوجد أطراف مسجلون في الدليل بعد. يمكنك حفظ الملف كمسودة أو إضافة موكل جديد مباشرة.'}
                    </span>
                    <button
                      type="button"
                      data-testid="open-inline-create-client-button"
                      onClick={(e) => openInlineClientDialog(e.currentTarget)}
                      className="px-3.5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
                    >
                      إضافة موكل جديد
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="max-h-48 overflow-y-auto divide-y divide-[#E8F2ED] border border-[#E1E5DF] rounded-[9px]">
                      {partiesList.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          data-testid={`select-client-option-${p.id}`}
                          onClick={() => {
                            if (clientSearchTimerRef.current) clearTimeout(clientSearchTimerRef.current);
                            searchGenRef.current++;
                            setSelectedClientId(p.id);
                            setSelectedClientObj(p);
                            setSelectedClientSource('existing');
                            setIsDirty(true);
                          }}
                          className="w-full text-right p-2.5 text-xs hover:bg-[#F7F8F5] flex flex-wrap items-center justify-between gap-2 transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#15594B]"
                        >
                          <span className="font-bold text-[#182E2A] min-w-0 [overflow-wrap:anywhere]">{p.name}</span>
                          {p.primaryPhone ? (
                            <bdi dir="ltr" className="font-mono text-[#586B65] shrink-0">
                              {p.primaryPhone}
                            </bdi>
                          ) : (
                            <span className="text-[#586B65] shrink-0">بدون هاتف</span>
                          )}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-[#586B65]">لم تجد الموكل المطلوب ضمن النتائج؟</span>
                      <button
                        type="button"
                        data-testid="open-inline-create-client-button"
                        onClick={(e) => openInlineClientDialog(e.currentTarget)}
                        className="px-3.5 py-2 bg-white hover:bg-[#E8F2ED] border border-[#15594B] text-[#15594B] font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        إضافة موكل جديد
                      </button>
                    </div>
                  </div>
                )}
                {clientSearchQuery.trim() && clientSearchTotalCount > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-[#586B65]">
                    <span data-testid="client-search-count">
                      عرض {partiesList.length} من {clientSearchTotalCount} — صفحة {clientSearchPage} من{' '}
                      {clientSearchTotalPages}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        disabled={clientSearchPage <= 1 || isSearchingClient}
                        onClick={() => runClientSearch(clientSearchQuery, clientSearchPage - 1)}
                        className="px-3 py-1 rounded border border-[#E1E5DF] bg-white disabled:opacity-40 min-h-[44px]"
                      >
                        السابق
                      </button>
                      <button
                        type="button"
                        disabled={clientSearchPage >= clientSearchTotalPages || isSearchingClient}
                        onClick={() => runClientSearch(clientSearchQuery, clientSearchPage + 1)}
                        className="px-3 py-1 rounded border border-[#E1E5DF] bg-white disabled:opacity-40 min-h-[44px]"
                      >
                        التالي
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Section 3: Paper Location & Summary */}
        <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-5 sm:p-6 shadow-xs space-y-4">
          <h2 className="text-base font-bold text-[#182E2A] pb-2 border-b border-[#E8F2ED]">
            مكان الحفظ الورقي وملاحظات الملف
          </h2>

          {/* Paper Location */}
          <div className="space-y-1">
            <label htmlFor={`${formId}-paperLocation`} className="block text-xs font-bold text-[#182E2A]">
              مكان الحفظ الورقي بالمكتب (اختياري)
            </label>
            <select
              id={`${formId}-paperLocation`}
              value={paperLocationId}
              onChange={(e) => setPaperLocationId(e.target.value)}
              data-testid="matter-paper-location-select"
              className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
            >
              <option value="">— غير محدد —</option>
              {storageLocations.map((loc) => {
                const isCurrent = loc.id === paperLocationId;
                if (loc.isActive === false && !isCurrent) {
                  return (
                    <option key={loc.id} value={loc.id} disabled>
                      {loc.name} (معطل)
                    </option>
                  );
                }
                return (
                  <option key={loc.id} value={loc.id}>
                    {loc.name} {loc.isActive === false ? ' (معطل - تاريخي)' : ''}
                  </option>
                );
              })}
            </select>
            {!paperLocationId && (
              <p className="text-xs text-amber-700 bg-amber-50 p-2 rounded border border-amber-200 mt-1">
                ترك مكان الحفظ فارغاً مسموح به، ولكن يفضل تحديده لتسهيل الرجوع للأوراق والمستندات الورقية في المكتب.
              </p>
            )}
          </div>

          {/* Summary */}
          <div className="space-y-1">
            <label htmlFor={`${formId}-summary`} className="block text-xs font-bold text-[#182E2A]">
              ملخص وقائع وموضوع الملف (اختياري)
            </label>
            <textarea
              id={`${formId}-summary`}
              rows={3}
              maxLength={2000}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="اكتب نبذة مختصرة عن موضوع النزاع أو الاستشارة القانونية..."
              data-testid="matter-summary-textarea"
              className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] placeholder-[#586B65] focus:outline-none focus:ring-2 focus:ring-[#15594B] leading-relaxed"
            />
          </div>

          {/* Notes */}
          <div className="space-y-1">
            <label htmlFor={`${formId}-notes`} className="block text-xs font-bold text-[#182E2A]">
              ملاحظات وتوجيهات داخلية (اختياري)
            </label>
            <textarea
              id={`${formId}-notes`}
              rows={2}
              maxLength={5000}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="ملاحظات خاصة بمكتب المحاماة..."
              data-testid="matter-notes-textarea"
              className="w-full px-3 py-2 text-sm bg-white border border-[#E1E5DF] rounded-[9px] text-[#182E2A] placeholder-[#586B65] focus:outline-none focus:ring-2 focus:ring-[#15594B] leading-relaxed"
            />
          </div>
        </div>

        </fieldset>

        {/* Submit Actions */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2">
          <Link
            href={isEdit && initialMatter ? `/matters/${initialMatter.id}` : '/matters'}
            replace
            onNavigate={() => {
              pendingOperationRef.current = null;
              setOperationPending(false);
              draft.clear();
              setIsDirty(false);
            }}
            className="w-full sm:w-auto px-5 py-2.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] text-center min-h-[44px] flex items-center justify-center transition-colors"
          >
            إلغاء والعودة
          </Link>

          <button
            type="submit"
            disabled={isSaving || operationPending}
            data-testid="matter-submit-button"
            className="w-full sm:w-auto px-8 py-2.5 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white text-sm font-bold rounded-[9px] shadow-xs min-h-[44px] flex items-center justify-center gap-2 transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
          >
            {isSaving ? (
              <span>جارٍ الحفظ...</span>
            ) : isEdit ? (
              <span>حفظ التعديلات</span>
            ) : selectedClientId ? (
              <span>فتح الملف (نشط)</span>
            ) : (
              <span>حفظ كمسودة</span>
            )}
          </button>
        </div>
      </form>

      {!isEdit && showInlineCreateClient && (
        <InlinePartyCreateDialog
          key={`${ownerId}:inline-client:${pathname ?? 'matter-new'}:${inlineClientEpoch}`}
          isOpen={showInlineCreateClient}
          ownerId={ownerId}
          roleContext="CLIENT"
          formContext="matter-new"
          initialName={clientSearchQuery.trim()}
          instanceToken={inlineClientEpoch}
          returnFocusRef={inlineClientTriggerRef}
          shouldRestoreFocusRef={shouldRestoreInlineClientFocusRef}
          onClose={() => {
            setShowInlineCreateClient(false);
            if (shouldRestoreInlineClientFocusRef.current) {
              const trigger = inlineClientTriggerRef.current;
              requestAnimationFrame(() => {
                if (trigger?.isConnected) {
                  trigger.focus();
                } else {
                  clientSearchInputRef.current?.focus();
                }
              });
            }
          }}
          onPartySelected={handleInlineClientSelected}
        />
      )}
    </div>
  );
}
