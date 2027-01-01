'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isAuthFailureResponse } from '@/components/matters/matter-ui-types';
import { formatCairoInstantArabic } from '@/lib/cairo-date';
import { EgpAmount, useMaskedMoney } from '@/components/finance/finance-ui-helpers';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { ArabicDateRangeField } from '@/components/ui/arabic-date-range-picker';
import { SearchableRecordPicker } from '@/components/ui/searchable-record-picker';
import type {
  CourtPickerItemDTO,
  PartyPickerItemDTO,
  ReceiptPickerItemDTO,
  ReportMatterPickerItemDTO,
} from '@/modules/pickers/picker-types';
import type {
  ExportFormat,
  ExportJobDTO,
  ExportJobStatus,
  ExportReportType,
  ReportPreviewDTO,
} from '@/modules/operations/export-types';
import {
  buildArchiveExportSelectionPayload,
  clearArchiveSelection,
  computeArchiveSelectionStats,
  createInitialArchiveSelectionState,
  evaluateArchiveExportEligibility,
  hasRestrictedArchiveSelection,
  isArchiveDocumentChecked,
  isValidReviewableArchivePreview,
  selectAllArchiveDocuments,
  selectArchivePage,
  toggleArchiveDocument,
  type ArchivePreviewGuardStatus,
  type ArchiveSelectionState,
} from './archive-selection-state';
import {
  IconCheck,
  IconClock,
  IconDocument,
  IconPrint,
  IconRefresh,
  IconWarning,
} from '@/components/stitch-icons';

interface MatterOption {
  id: string;
  fileCode: string;
  title: string;
  status?: string;
  archived?: boolean;
  primaryClientName?: string | null;
}

interface CourtOption {
  id: string;
  nameAr: string;
  code?: string | null;
  isActive?: boolean;
}

interface PartyOption {
  id: string;
  name: string;
  archived?: boolean;
  primaryMatterFileCode?: string | null;
}

interface ReceiptOption {
  id: string;
  receiptNumber: string;
  payerName: string;
  amountPiastres: string;
  issuedAt?: string;
}

export interface ReportsWorkspaceProps {
  actorName: string;
  defaultWeekStart: string;
  defaultWeekEnd: string;
  initialReportType: ExportReportType;
  initialDateFrom: string;
  initialDateTo: string;
  initialMatterId: string;
  initialCourtId: string;
  initialPartyId: string;
  initialReceiptId: string;
  matters: MatterOption[];
  courts: CourtOption[];
  parties: PartyOption[];
  receipts: ReceiptOption[];
  initialTotals?: {
    matters: number;
    courts: number;
    parties: number;
    receipts: number;
  };
  initialJobs: ExportJobDTO[];
}

const REPORT_TYPE_OPTIONS: Array<{
  value: ExportReportType;
  label: string;
  description: string;
  formats: ExportFormat[];
}> = [
  {
    value: 'HEARING_LIST',
    label: 'كشف الجلسات',
    description: 'قائمة الجلسات خلال فترة محددة مع المحاكم والموكلين ومواقع الملفات الورقية.',
    formats: ['PDF', 'CSV'],
  },
  {
    value: 'MATTER_SUMMARY',
    label: 'ملخص القضية',
    description: 'بيانات الملف والأطراف والجلسات والمواعيد والملخص المالي والمستندات.',
    formats: ['PDF', 'CSV'],
  },
  {
    value: 'ADMINISTRATIVE_RECEIPT',
    label: 'إيصال سداد إداري',
    description: 'نسخة طباعة للإيصال الإداري المتسلسل (ليس فاتورة ضريبية معتمدة).',
    formats: ['PDF'],
  },
  {
    value: 'CLIENT_STATEMENT',
    label: 'كشف حساب موكل',
    description: 'أرصدة الأتعاب والمصاريف وأمانات الموكل منفصلة مع سجل الحركات.',
    formats: ['PDF', 'CSV'],
  },
  {
    value: 'MATTER_ARCHIVE_ZIP',
    label: 'أرشيف القضية الخاص (ZIP)',
    description: 'حزمة مضغوطة تضم ملخص القضية PDF وملفات CSV والمستندات المعتمدة الجاهزة فقط.',
    formats: ['ZIP'],
  },
];

const STATUS_BADGE: Record<
  ExportJobStatus,
  { label: string; className: string; icon: 'clock' | 'check' | 'warn' }
> = {
  QUEUED: {
    label: 'في الانتظار',
    className: 'bg-slate-100 text-slate-800 border-slate-300',
    icon: 'clock',
  },
  GENERATING: {
    label: 'جاري التجهيز',
    className: 'bg-amber-50 text-amber-900 border-amber-300',
    icon: 'clock',
  },
  READY: {
    label: 'جاهز للتحميل',
    className: 'bg-emerald-50 text-emerald-900 border-emerald-300',
    icon: 'check',
  },
  FAILED: {
    label: 'فشل التجهيز',
    className: 'bg-red-50 text-[#A4262C] border-red-300',
    icon: 'warn',
  },
  EXPIRED: {
    label: 'منتهي الصلاحية',
    className: 'bg-slate-100 text-slate-700 border-slate-300',
    icon: 'warn',
  },
  CANCELLED: {
    label: 'ملغى',
    className: 'bg-slate-100 text-slate-700 border-slate-300',
    icon: 'warn',
  },
};

function generateClientIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `exp-${crypto.randomUUID()}`;
  }
  return `exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const ARCHIVE_DOCS_PAGE_SIZE = 50;

export function ReportsWorkspace({
  actorName,
  defaultWeekStart,
  defaultWeekEnd,
  initialReportType,
  initialDateFrom,
  initialDateTo,
  initialMatterId,
  initialCourtId,
  initialPartyId,
  initialReceiptId,
  matters,
  courts,
  parties,
  receipts,
  initialTotals,
  initialJobs,
}: ReportsWorkspaceProps) {
  const isActiveMatter = (matter: MatterOption) => !matter.archived && matter.status !== 'ARCHIVED';
  const [extraMattersById, setExtraMattersById] = useState<Record<string, MatterOption>>({});
  const [extraCourtsById, setExtraCourtsById] = useState<Record<string, CourtOption>>({});
  const [extraPartiesById, setExtraPartiesById] = useState<Record<string, PartyOption>>({});
  const [extraReceiptsById, setExtraReceiptsById] = useState<Record<string, ReceiptOption>>({});

  const knownMatters = useMemo(() => {
    const map = new Map<string, MatterOption>();
    for (const m of matters) map.set(m.id, m);
    for (const [id, m] of Object.entries(extraMattersById)) {
      if (!map.has(id)) map.set(id, m);
    }
    return Array.from(map.values());
  }, [matters, extraMattersById]);

  const knownCourts = useMemo(() => {
    const map = new Map<string, CourtOption>();
    for (const c of courts) map.set(c.id, c);
    for (const [id, c] of Object.entries(extraCourtsById)) {
      if (!map.has(id)) map.set(id, c);
    }
    return Array.from(map.values());
  }, [courts, extraCourtsById]);

  const knownParties = useMemo(() => {
    const map = new Map<string, PartyOption>();
    for (const p of parties) map.set(p.id, p);
    for (const [id, p] of Object.entries(extraPartiesById)) {
      if (!map.has(id)) map.set(id, p);
    }
    return Array.from(map.values());
  }, [parties, extraPartiesById]);

  const knownReceipts = useMemo(() => {
    const map = new Map<string, ReceiptOption>();
    for (const r of receipts) map.set(r.id, r);
    for (const [id, r] of Object.entries(extraReceiptsById)) {
      if (!map.has(id)) map.set(id, r);
    }
    return Array.from(map.values());
  }, [receipts, extraReceiptsById]);
  const [reportType, setReportType] = useState<ExportReportType>(initialReportType);
  const [hearingDateFrom, setHearingDateFrom] = useState<string>(
    initialReportType === 'HEARING_LIST' ? initialDateFrom || defaultWeekStart : defaultWeekStart
  );
  const [hearingDateTo, setHearingDateTo] = useState<string>(
    initialReportType === 'HEARING_LIST' ? initialDateTo || defaultWeekEnd : defaultWeekEnd
  );
  const [statementDateFrom, setStatementDateFrom] = useState<string>(
    initialReportType === 'CLIENT_STATEMENT' ? initialDateFrom : ''
  );
  const [statementDateTo, setStatementDateTo] = useState<string>(
    initialReportType === 'CLIENT_STATEMENT' ? initialDateTo : ''
  );
  const [matterId, setMatterId] = useState<string>(() =>
    initialReportType === 'HEARING_LIST' && !matters.some((m) => m.id === initialMatterId && isActiveMatter(m))
      ? '' : initialMatterId
  );
  const [courtId, setCourtId] = useState<string>(initialCourtId);
  const [partyId, setPartyId] = useState<string>(initialPartyId);
  const [receiptId, setReceiptId] = useState<string>(initialReceiptId);
  const [includeFinancialDetails, setIncludeFinancialDetails] = useState<boolean>(true);
  const [includeDocuments, setIncludeDocuments] = useState<boolean>(true);

  const dateFrom = reportType === 'HEARING_LIST' ? hearingDateFrom : statementDateFrom;
  const dateTo = reportType === 'HEARING_LIST' ? hearingDateTo : statementDateTo;
  const setDateFrom = (val: string) => {
    if (reportType === 'HEARING_LIST') setHearingDateFrom(val);
    else setStatementDateFrom(val);
  };
  const setDateTo = (val: string) => {
    if (reportType === 'HEARING_LIST') setHearingDateTo(val);
    else setStatementDateTo(val);
  };

  const [preview, setPreview] = useState<ReportPreviewDTO | null>(null);
  const [previewedScopeSignature, setPreviewedScopeSignature] = useState<string | null>(null);
  const [boundInventoryHash, setBoundInventoryHash] = useState<string | null>(null);
  const [archiveGuardStatus, setArchiveGuardStatusState] =
    useState<ArchivePreviewGuardStatus>('FRESH');
  const archiveGuardStatusRef = useRef<ArchivePreviewGuardStatus>('FRESH');
  const setArchiveGuardStatus = useCallback((next: ArchivePreviewGuardStatus) => {
    archiveGuardStatusRef.current = next;
    setArchiveGuardStatusState(next);
  }, []);
  const isInventoryStale = archiveGuardStatus === 'STALE_RECOVERY';
  const [archiveDocPage, setArchiveDocPage] = useState<number>(1);
  const [archiveSelection, setArchiveSelection] = useState<ArchiveSelectionState>(() =>
    createInitialArchiveSelectionState()
  );
  const [isPreviewLoading, setIsPreviewLoading] = useState<boolean>(false);
  const [scopeSessionGen, setScopeSessionGen] = useState<number>(0);
  const scopeSessionGenRef = useRef<number>(0);
  const [selectionGen, setSelectionGen] = useState<number>(0);
  const selectionGenRef = useRef<number>(0);
  const exportReqIdRef = useRef<number>(0);
  const [submittingExport, setSubmittingExport] = useState<{
    reqId: number;
    scopeSessionGen: number;
    selectionGen: number;
  } | null>(null);
  const isCurrentViewSubmittingExport =
    submittingExport !== null &&
    submittingExport.scopeSessionGen === scopeSessionGen &&
    submittingExport.selectionGen === selectionGen;
  const [retryingJobIds, setRetryingJobIds] = useState<Set<string>>(() => new Set());
  const retryingJobIdsRef = useRef<Set<string>>(new Set());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [jobs, setJobs] = useState<ExportJobDTO[]>(initialJobs);

  const pendingKeysRef = useRef<Map<string, string>>(new Map());

  const activeReportConfig = useMemo(
    () => REPORT_TYPE_OPTIONS.find((opt) => opt.value === reportType) ?? REPORT_TYPE_OPTIONS[0]!,
    [reportType]
  );

  const bumpSelectionGen = useCallback(() => {
    selectionGenRef.current += 1;
    setSelectionGen(selectionGenRef.current);
  }, []);

  const updateArchiveSelection = useCallback(
    (
      updater:
        | ArchiveSelectionState
        | ((prev: ArchiveSelectionState) => ArchiveSelectionState)
    ) => {
      bumpSelectionGen();
      setArchiveSelection(updater);
    },
    [bumpSelectionGen]
  );

  const resetArchiveSelection = useCallback(() => {
    bumpSelectionGen();
    setArchiveDocPage(1);
    setArchiveSelection(createInitialArchiveSelectionState());
  }, [bumpSelectionGen]);

  const previewBaseScopePayload = useMemo(() => {
    switch (reportType) {
      case 'HEARING_LIST':
        return {
          reportType,
          ...(hearingDateFrom ? { dateFrom: hearingDateFrom } : {}),
          ...(hearingDateTo ? { dateTo: hearingDateTo } : {}),
          ...(matterId ? { matterId } : {}),
          ...(courtId ? { courtId } : {}),
        };
      case 'MATTER_SUMMARY':
        return {
          reportType,
          ...(matterId ? { matterId } : {}),
          includeFinancialDetails,
          includeDocuments,
        };
      case 'MATTER_ARCHIVE_ZIP':
        return {
          reportType,
          ...(matterId ? { matterId } : {}),
          includeFinancialDetails,
          includeDocuments,
        };
      case 'ADMINISTRATIVE_RECEIPT':
        return {
          reportType,
          ...(receiptId ? { receiptId } : {}),
        };
      case 'CLIENT_STATEMENT':
        return {
          reportType,
          ...(statementDateFrom ? { dateFrom: statementDateFrom } : {}),
          ...(statementDateTo ? { dateTo: statementDateTo } : {}),
          ...(matterId ? { matterId } : {}),
          ...(partyId ? { partyId } : {}),
        };
    }
  }, [
    reportType,
    hearingDateFrom,
    hearingDateTo,
    statementDateFrom,
    statementDateTo,
    matterId,
    courtId,
    partyId,
    receiptId,
    includeFinancialDetails,
    includeDocuments,
  ]);

  const baseScopeSignature = useMemo(
    () => JSON.stringify(previewBaseScopePayload),
    [previewBaseScopePayload]
  );

  const activePreview = useMemo(
    () => (preview && previewedScopeSignature === baseScopeSignature ? preview : null),
    [preview, previewedScopeSignature, baseScopeSignature]
  );

  const archiveSelectionStats = useMemo(() => {
    if (reportType !== 'MATTER_ARCHIVE_ZIP' || activePreview?.data.kind !== 'MATTER_ARCHIVE_ZIP') {
      return null;
    }
    return computeArchiveSelectionStats(archiveSelection, activePreview.data, includeDocuments);
  }, [reportType, activePreview, archiveSelection, includeDocuments]);

  const scopePayload = useMemo(() => {
    if (reportType !== 'MATTER_ARCHIVE_ZIP') {
      return previewBaseScopePayload;
    }
    const archivePreviewData =
      activePreview?.data.kind === 'MATTER_ARCHIVE_ZIP' ? activePreview.data : null;
    return {
      ...previewBaseScopePayload,
      ...buildArchiveExportSelectionPayload(
        archiveSelection,
        archivePreviewData,
        boundInventoryHash
      ),
    };
  }, [reportType, previewBaseScopePayload, archiveSelection, activePreview, boundInventoryHash]);

  const scopeSignature = useMemo(() => JSON.stringify(scopePayload), [scopePayload]);

  const baseScopeSignatureRef = useRef<string>(baseScopeSignature);
  const scopeSignatureRef = useRef<string>(scopeSignature);
  useEffect(() => {
    baseScopeSignatureRef.current = baseScopeSignature;
    scopeSignatureRef.current = scopeSignature;
  }, [baseScopeSignature, scopeSignature]);

  const hasActiveArchivePreview =
    reportType === 'MATTER_ARCHIVE_ZIP' && activePreview?.data.kind === 'MATTER_ARCHIVE_ZIP';

  const zipEligibility = useMemo(
    () =>
      evaluateArchiveExportEligibility({
        reportType,
        isPreviewLoading,
        guardStatus: archiveGuardStatus,
        includeDocuments,
        hasActiveArchivePreview,
        boundInventoryHash,
        selectionState: archiveSelection,
        selectionStats: archiveSelectionStats,
      }),
    [
      reportType,
      isPreviewLoading,
      archiveGuardStatus,
      includeDocuments,
      hasActiveArchivePreview,
      boundInventoryHash,
      archiveSelection,
      archiveSelectionStats,
    ]
  );

  const previewAbortRef = useRef<AbortController | null>(null);
  const previewRequestGenRef = useRef<number>(0);
  const refreshGenRef = useRef<number>(0);
  const [pollStoppedAuth, setPollStoppedAuth] = useState(false);

  const invalidatePreviewScope = useCallback(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    previewRequestGenRef.current += 1;
    scopeSessionGenRef.current += 1;
    setScopeSessionGen(scopeSessionGenRef.current);
    setPreview(null);
    setPreviewedScopeSignature(null);
    setBoundInventoryHash(null);
    setArchiveGuardStatus('FRESH');
    setIsPreviewLoading(false);
    setErrorMessage(null);
    setStatusMessage(null);
    resetArchiveSelection();
  }, [resetArchiveSelection, setArchiveGuardStatus]);

  const refreshJobs = useCallback(async () => {
    const gen = ++refreshGenRef.current;
    try {
      const res = await fetch('/api/exports?limit=25', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (gen !== refreshGenRef.current) return;
      if (isAuthFailureResponse(res, data?.code)) {
        setPollStoppedAuth(true);
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        return;
      }
      if (res.ok && data?.success && Array.isArray(data.jobs)) {
        setPollStoppedAuth(false);
        setJobs(data.jobs);
      }
    } catch {
      // Keep current list on transient polling error
    }
  }, []);

  const hasActiveJobs = useMemo(
    () => !pollStoppedAuth && jobs.some((j) => j.status === 'QUEUED' || j.status === 'GENERATING'),
    [jobs, pollStoppedAuth]
  );

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => {
      void refreshJobs();
    }, 2000);
    return () => clearInterval(timer);
  }, [hasActiveJobs, refreshJobs]);

  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
    };
  }, []);

  const handlePreview = async (
    e?: React.FormEvent,
    options?: { preserveError?: boolean; keepSelection?: boolean }
  ) => {
    if (e) e.preventDefault();
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const reqGen = ++previewRequestGenRef.current;
    scopeSessionGenRef.current += 1;
    setScopeSessionGen(scopeSessionGenRef.current);
    const reqReportType = reportType;
    const reqMatterId = matterId;
    const reqIncludeDocuments = includeDocuments;
    const reqScopePayload = previewBaseScopePayload;
    const reqScopeSig = baseScopeSignature;
    const prevGuardStatus = archiveGuardStatusRef.current;
    const wasStale = prevGuardStatus === 'STALE_RECOVERY';
    const wasBlockedOrRestricted =
      reqReportType === 'MATTER_ARCHIVE_ZIP' &&
      (prevGuardStatus === 'STALE_RECOVERY' ||
        prevGuardStatus === 'REFRESH_REQUIRED' ||
        hasRestrictedArchiveSelection(archiveSelection, archiveSelectionStats));

    if (!options?.preserveError) {
      setErrorMessage(null);
      setStatusMessage(null);
    }
    setBoundInventoryHash(null);
    if (wasStale) {
      setArchiveGuardStatus('STALE_RECOVERY');
    } else if (wasBlockedOrRestricted) {
      setArchiveGuardStatus('REFRESH_REQUIRED');
    }
    setIsPreviewLoading(true);
    try {
      const requestBody =
        reqReportType === 'MATTER_ARCHIVE_ZIP'
          ? {
              ...reqScopePayload,
              documentsPage: 1,
              documentsPageSize: ARCHIVE_DOCS_PAGE_SIZE,
            }
          : reqScopePayload;
      const res = await fetch('/api/reports/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => null);
      if (
        reqGen !== previewRequestGenRef.current ||
        controller.signal.aborted ||
        reqScopeSig !== baseScopeSignatureRef.current
      ) {
        return;
      }
      if (isAuthFailureResponse(res, json?.code)) {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        return;
      }
      if (!res.ok || !json?.success) {
        setPreview(null);
        setPreviewedScopeSignature(null);
        setBoundInventoryHash(null);
        if (wasBlockedOrRestricted) {
          setArchiveGuardStatus(wasStale ? 'STALE_RECOVERY' : 'REFRESH_REQUIRED');
        }
        setErrorMessage(json?.error || 'تعذر تحميل معاينة التقرير.');
        return;
      }
      if (
        reqReportType === 'MATTER_ARCHIVE_ZIP' &&
        !isValidReviewableArchivePreview(json.preview, reqMatterId, reqIncludeDocuments)
      ) {
        setPreview(null);
        setPreviewedScopeSignature(null);
        setBoundInventoryHash(null);
        setArchiveGuardStatus(wasStale ? 'STALE_RECOVERY' : 'REFRESH_REQUIRED');
        setErrorMessage(
          'استجابة معاينة الأرشيف غير صالحة أو ناقصة. أعد تحديث المعاينة قبل التصدير.'
        );
        return;
      }
      if (!options?.keepSelection) {
        resetArchiveSelection();
      }
      setPreview(json.preview);
      setPreviewedScopeSignature(reqScopeSig);
      if (json.preview?.data?.kind === 'MATTER_ARCHIVE_ZIP') {
        setArchiveDocPage(json.preview.data.documentsPage);
        setBoundInventoryHash(json.preview.data.inventorySnapshotHash ?? null);
        setArchiveGuardStatus('READY');
      } else {
        setBoundInventoryHash(null);
        setArchiveGuardStatus('READY');
      }
      if (!options?.preserveError) {
        setStatusMessage('تم تحديث المعاينة بنجاح.');
      }
    } catch (err) {
      if (
        reqGen !== previewRequestGenRef.current ||
        controller.signal.aborted ||
        reqScopeSig !== baseScopeSignatureRef.current
      ) {
        return;
      }
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        return;
      }
      setPreview(null);
      setPreviewedScopeSignature(null);
      setBoundInventoryHash(null);
      if (wasBlockedOrRestricted) {
        setArchiveGuardStatus(wasStale ? 'STALE_RECOVERY' : 'REFRESH_REQUIRED');
      }
      setErrorMessage('تعذر الاتصال بالخادم أثناء تحميل المعاينة.');
    } finally {
      if (reqGen === previewRequestGenRef.current && !controller.signal.aborted) {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
        }
        setIsPreviewLoading(false);
      }
    }
  };

  const handleArchivePageChange = async (nextPage: number) => {
    if (reportType !== 'MATTER_ARCHIVE_ZIP' || isPreviewLoading) return;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const reqGen = ++previewRequestGenRef.current;
    const reqMatterId = matterId;
    const reqIncludeDocuments = includeDocuments;
    const reqScopeSig = baseScopeSignature;
    const pinnedHash = boundInventoryHash;
    setErrorMessage(null);
    setIsPreviewLoading(true);
    try {
      const res = await fetch('/api/reports/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...previewBaseScopePayload,
          documentsPage: nextPage,
          documentsPageSize: ARCHIVE_DOCS_PAGE_SIZE,
          ...(pinnedHash ? { expectedInventoryHash: pinnedHash } : {}),
        }),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => null);
      if (
        reqGen !== previewRequestGenRef.current ||
        controller.signal.aborted ||
        reqScopeSig !== baseScopeSignatureRef.current
      ) {
        return;
      }
      if (isAuthFailureResponse(res, json?.code)) {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        return;
      }
      if (!res.ok || !json?.success) {
        if (res.status === 400 && json?.fieldErrors?.inventory === 'STALE_INVENTORY') {
          setPreview(null);
          setPreviewedScopeSignature(null);
          setBoundInventoryHash(null);
          resetArchiveSelection();
          setArchiveGuardStatus('STALE_RECOVERY');
          setErrorMessage(
            json?.error ||
              'اتغيّرت مستندات الملف أثناء الاختيار. حدّث المعاينة وراجع اختيارك قبل التصدير.'
          );
          return;
        }
        setErrorMessage(json?.error || 'تعذر تحميل صفحة المستندات.');
        return;
      }
      if (
        !isValidReviewableArchivePreview(json.preview, reqMatterId, reqIncludeDocuments) ||
        (pinnedHash &&
          json.preview.data.inventorySnapshotHash &&
          json.preview.data.inventorySnapshotHash !== pinnedHash)
      ) {
        setPreview(null);
        setPreviewedScopeSignature(null);
        setBoundInventoryHash(null);
        resetArchiveSelection();
        setArchiveGuardStatus('STALE_RECOVERY');
        setErrorMessage(
          'اتغيّرت مستندات الملف أثناء الاختيار. حدّث المعاينة وراجع اختيارك قبل التصدير.'
        );
        return;
      }
      setPreview(json.preview);
      setPreviewedScopeSignature(reqScopeSig);
      setArchiveDocPage(json.preview.data.documentsPage);
    } catch (err) {
      if (
        reqGen !== previewRequestGenRef.current ||
        controller.signal.aborted ||
        reqScopeSig !== baseScopeSignatureRef.current
      ) {
        return;
      }
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        return;
      }
      setErrorMessage('تعذر الاتصال بالخادم أثناء تحميل صفحة المستندات.');
    } finally {
      if (reqGen === previewRequestGenRef.current && !controller.signal.aborted) {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
        }
        setIsPreviewLoading(false);
      }
    }
  };

  const handleRequestExport = async (format: ExportFormat) => {
    if (format === 'ZIP') {
      const eligibility = evaluateArchiveExportEligibility({
        reportType,
        isPreviewLoading,
        guardStatus: archiveGuardStatusRef.current,
        includeDocuments,
        hasActiveArchivePreview:
          reportType === 'MATTER_ARCHIVE_ZIP' && activePreview?.data.kind === 'MATTER_ARCHIVE_ZIP',
        boundInventoryHash,
        selectionState: archiveSelection,
        selectionStats: archiveSelectionStats,
      });
      if (!eligibility.allowed) {
        setErrorMessage(eligibility.arabicMessage);
        return;
      }
    }

    const reqScopePayload = scopePayload;
    const reqScopeSignature = scopeSignature;
    const reqBaseScopeSignature = baseScopeSignature;
    const reqScopeSessionGen = scopeSessionGenRef.current;
    const reqSelectionGen = selectionGenRef.current;
    const reqId = ++exportReqIdRef.current;

    const isCurrentSubmissionView = () =>
      scopeSessionGenRef.current === reqScopeSessionGen &&
      selectionGenRef.current === reqSelectionGen &&
      baseScopeSignatureRef.current === reqBaseScopeSignature &&
      scopeSignatureRef.current === reqScopeSignature;

    setErrorMessage(null);
    setStatusMessage(null);
    setSubmittingExport({
      reqId,
      scopeSessionGen: reqScopeSessionGen,
      selectionGen: reqSelectionGen,
    });

    const cacheKey = `${format}:${reqScopeSignature}`;
    let idempotencyKey = pendingKeysRef.current.get(cacheKey);
    if (!idempotencyKey) {
      idempotencyKey = generateClientIdempotencyKey();
      pendingKeysRef.current.set(cacheKey, idempotencyKey);
    }

    try {
      const res = await fetch('/api/exports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...reqScopePayload,
          format,
          idempotencyKey,
        }),
      });
      const json = await res.json().catch(() => null);
      if (isAuthFailureResponse(res, json?.code)) {
        setPollStoppedAuth(true);
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        return;
      }
      if (!res.ok || !json?.success || !json.job) {
        if (res.status === 400 || (res.status === 409 && json?.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH')) {
          pendingKeysRef.current.delete(cacheKey);
        }
        if (isCurrentSubmissionView()) {
          if (res.status === 400 && json?.fieldErrors?.inventory === 'STALE_INVENTORY') {
            setPreview(null);
            setPreviewedScopeSignature(null);
            setBoundInventoryHash(null);
            resetArchiveSelection();
            setArchiveGuardStatus('STALE_RECOVERY');
            setErrorMessage(
              json?.error ||
                'اتغيّرت مستندات الملف أثناء الاختيار. حدّث المعاينة وراجع اختيارك قبل التصدير.'
            );
            return;
          }
          setErrorMessage(json?.error || 'تعذر إنشاء طلب التصدير.');
        }
        return;
      }

      pendingKeysRef.current.delete(cacheKey);
      setPollStoppedAuth(false);
      refreshGenRef.current++;
      setJobs((prev) => {
        const incoming = json.job as ExportJobDTO;
        const filtered = prev.filter((j) => j.id !== incoming.id);
        return [incoming, ...filtered].slice(0, 25);
      });
      if (isCurrentSubmissionView()) {
        setStatusMessage(`تم إرسال طلب التصدير (${format}) وجاري التجهيز.`);
      }
      await refreshJobs();
    } catch {
      if (isCurrentSubmissionView()) {
        setErrorMessage('فشل الاتصال أثناء إرسال طلب التصدير. يمكنك إعادة المحاولة بأمان.');
      }
    } finally {
      setSubmittingExport((prev) => (prev?.reqId === reqId ? null : prev));
    }
  };

  const handleRetryJob = async (jobId: string) => {
    if (retryingJobIdsRef.current.has(jobId)) {
      return;
    }
    retryingJobIdsRef.current.add(jobId);
    setRetryingJobIds((prev) => {
      const next = new Set(prev);
      next.add(jobId);
      return next;
    });
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/exports/${encodeURIComponent(jobId)}/retry`, {
        method: 'POST',
      });
      const json = await res.json().catch(() => null);
      if (isAuthFailureResponse(res, json?.code)) {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
        return;
      }
      if (!res.ok || !json?.success) {
        setErrorMessage(json?.error || 'تعذر إعادة محاولة التصدير.');
        return;
      }
      setPollStoppedAuth(false);
      if (json?.job) {
        refreshGenRef.current++;
        setJobs((prev) => {
          const incoming = json.job as ExportJobDTO;
          return prev.some((j) => j.id === incoming.id)
            ? prev.map((j) => (j.id === incoming.id ? incoming : j))
            : [incoming, ...prev].slice(0, 25);
        });
      }
      setStatusMessage('تمت إعادة جدولة طلب التصدير.');
      await refreshJobs();
    } catch {
      setErrorMessage('تعذر الاتصال بالخادم لإعادة المحاولة.');
    } finally {
      retryingJobIdsRef.current.delete(jobId);
      setRetryingJobIds((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  const showDateRange = reportType === 'HEARING_LIST' || reportType === 'CLIENT_STATEMENT';
  const reportMatters = reportType === 'HEARING_LIST' ? knownMatters.filter(isActiveMatter) : knownMatters;
  const showMatterPicker =
    reportType === 'MATTER_SUMMARY' ||
    reportType === 'MATTER_ARCHIVE_ZIP' ||
    reportType === 'CLIENT_STATEMENT' ||
    reportType === 'HEARING_LIST';
  const showCourtPicker = reportType === 'HEARING_LIST';
  const showPartyPicker = reportType === 'CLIENT_STATEMENT';
  const showReceiptPicker = reportType === 'ADMINISTRATIVE_RECEIPT';
  const showOptionalToggles =
    reportType === 'MATTER_SUMMARY' || reportType === 'MATTER_ARCHIVE_ZIP';
  const { privacyMode } = useDiwanPreferences();
  const { formatMoney } = useMaskedMoney();
  return (
    <div className="space-y-6 max-w-6xl mx-auto" data-testid="reports-workspace">
      {privacyMode && (
        <div
          role="status"
          data-testid="reports-privacy-warning"
          className="rounded-[12px] border border-[#EFCE89] bg-[#FFF1DA]/70 px-4 py-2.5 text-sm font-medium text-[#895613] print:hidden"
        >
          تنبيه خصوصية: وضع إخفاء المبالغ مفعّل على الشاشة، لكن التقارير المطبوعة وملفات التصدير PDF / CSV تتضمن الأرقام الفعلية المصرح لك بها.
        </div>
      )}
      <header className="bg-white border border-[#DFE6DF] rounded-[16px] p-4 sm:p-6 flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-2 text-xs font-bold text-[#15594B] bg-[#E9F3ED] px-2.5 py-1 rounded-[9px]">
            <IconPrint className="w-4 h-4" />
            <span>التقارير والطباعة والتصدير الخاص</span>
          </div>
          <h1 className="text-[1.5rem] sm:text-[1.67rem] font-bold text-[#162E2A]">
            التقارير
          </h1>
          <p className="text-sm text-[#586E68]">
            معاينة وتوليد ملفات PDF العربية وتصديرات CSV وملفات أرشيف القضايا الخاصة (تنتهي صلاحية
            التنزيل بعد 24 ساعة).
          </p>
        </div>
        <div className="text-xs text-[#586E68] bg-[#F5F6F2] border border-[#DFE6DF] rounded-[10px] px-3 py-2">
          <div>المستخدم الحالي: {actorName}</div>
          <div>حفظ الملفات على الجهاز الشخصي فقط — لا تخزين محلي سري</div>
        </div>
      </header>

      {errorMessage && (
        <div
          role="alert"
          data-testid="reports-error-banner"
          className="p-3.5 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-sm font-semibold flex items-start gap-2 max-w-full whitespace-normal break-words"
        >
          <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
          <span className="min-w-0 max-w-full whitespace-normal break-words">{errorMessage}</span>
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          aria-live="polite"
          data-testid="reports-status-banner"
          className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-[9px] text-sm font-semibold flex items-start gap-2 max-w-full whitespace-normal break-words"
        >
          <IconCheck className="w-5 h-5 shrink-0 mt-0.5" />
          <span className="min-w-0 max-w-full whitespace-normal break-words">{statusMessage}</span>
        </div>
      )}

      <section
        aria-label="إعدادات التقرير والفلاتر"
        className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 sm:p-6 space-y-5"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          {REPORT_TYPE_OPTIONS.map((opt) => {
            const active = reportType === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                data-testid={`report-type-${opt.value}`}
                aria-pressed={active}
                onClick={() => {
                  if (opt.value === reportType) return;
                  invalidatePreviewScope();
                  if (opt.value === 'HEARING_LIST' && !knownMatters.some((m) => m.id === matterId && isActiveMatter(m))) {
                    setMatterId('');
                  }
                  setReportType(opt.value);
                }}
                className={`text-right p-3 rounded-[9px] border transition-colors min-h-[44px] max-w-full whitespace-normal break-words focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                  active
                    ? 'bg-[#E8F2ED] border-[#15594B] text-[#15594B]'
                    : 'bg-white border-[#E1E5DF] text-[#182E2A] hover:bg-[#F7F8F5]'
                }`}
              >
                <div className="font-bold text-sm max-w-full whitespace-normal break-words">{opt.label}</div>
                <div className="text-xs text-[#586B65] mt-1 line-clamp-2 max-w-full whitespace-normal break-words">{opt.description}</div>
              </button>
            );
          })}
        </div>

        <form onSubmit={handlePreview} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {showDateRange && (
              <ArabicDateRangeField
                fromTestId="filter-date-from"
                toTestId="filter-date-to"
                fromValue={dateFrom}
                toValue={dateTo}
                clearable={true}
                onChangeFrom={(nextIso) => {
                  if (nextIso === dateFrom) return;
                  invalidatePreviewScope();
                  setDateFrom(nextIso);
                }}
                onChangeTo={(nextIso) => {
                  if (nextIso === dateTo) return;
                  invalidatePreviewScope();
                  setDateTo(nextIso);
                }}
                onChangeRange={(nextFrom, nextTo) => {
                  if (nextFrom === dateFrom && nextTo === dateTo) return;
                  invalidatePreviewScope();
                  setDateFrom(nextFrom);
                  setDateTo(nextTo);
                }}
                labelClassName="block text-sm font-semibold text-[#182E2A] mb-1"
                inputClassName="border-[#74877E] text-[#182E2A]"
                className="sm:col-span-2"
              />
            )}

            {showMatterPicker && (
              <div className="block space-y-1 text-sm min-w-0">
                <label htmlFor="reports-filter-matter-id" className="block font-semibold text-[#182E2A]">
                  القضية{' '}
                  {reportType === 'MATTER_SUMMARY' || reportType === 'MATTER_ARCHIVE_ZIP'
                    ? '(مطلوب)'
                    : '(اختياري)'}
                </label>
                <SearchableRecordPicker<MatterOption | ReportMatterPickerItemDTO>
                  key={reportType === 'HEARING_LIST' ? 'active' : 'all'}
                  id="reports-filter-matter-id"
                  testId="filter-matter-id"
                  endpoint={
                    reportType === 'HEARING_LIST'
                      ? '/api/pickers/matters?context=reports_active'
                      : '/api/pickers/matters?context=reports_all'
                  }
                  label="تصفية التقرير حسب القضية"
                  value={matterId}
                  options={reportMatters}
                  initialTotal={(reportType === 'HEARING_LIST') === (initialReportType === 'HEARING_LIST') ? initialTotals?.matters : undefined}
                  required={
                    reportType === 'MATTER_SUMMARY' || reportType === 'MATTER_ARCHIVE_ZIP'
                  }
                  allowEmpty
                  emptyLabel="— اختر القضية —"
                  selectClassName="w-full min-h-[44px] px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base text-[#182E2A] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                  searchPlaceholder="ابحث برقم الملف أو العنوان أو الموكل..."
                  renderOptionLabel={(m) =>
                    `${m.fileCode} — ${m.title}${m.archived === true || m.status === 'ARCHIVED' ? ' (مؤرشف)' : ''}`
                  }
                  mapItem={(m) => ({
                    id: m.id,
                    code: m.fileCode,
                    label: m.title,
                    secondaryLabel: m.primaryClientName ?? undefined,
                    archived: m.archived === true || m.status === 'ARCHIVED',
                  })}
                  onChangeValue={(nextId) => {
                    if (nextId === matterId) return;
                    invalidatePreviewScope();
                    setMatterId(nextId);
                  }}
                  onSelect={(item) => {
                    const nextId = item?.id ?? '';
                    if (item) {
                      setExtraMattersById((prev) => ({ ...prev, [item.id]: item }));
                    }
                    if (nextId !== matterId) {
                      invalidatePreviewScope();
                      setMatterId(nextId);
                    }
                  }}
                  onAuthError={() => {
                    setPollStoppedAuth(true);
                    setErrorMessage('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مرة أخرى ثم إعادة المحاولة.');
                  }}
                />
              </div>
            )}

            {showCourtPicker && (
              <div className="block space-y-1 text-sm min-w-0">
                <label htmlFor="reports-filter-court-id" className="block font-semibold text-[#182E2A]">
                  المحكمة (اختياري)
                </label>
                <SearchableRecordPicker<CourtOption | CourtPickerItemDTO>
                  id="reports-filter-court-id"
                  testId="filter-court-id"
                  endpoint="/api/pickers/courts?context=reports&includeInactive=false"
                  label="تصفية التقرير حسب المحكمة"
                  value={courtId}
                  options={knownCourts}
                  initialTotal={initialTotals?.courts}
                  allowEmpty
                  emptyLabel="كل المحاكم"
                  selectClassName="w-full min-h-[44px] px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base text-[#182E2A] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                  searchPlaceholder="ابحث باسم المحكمة أو الكود..."
                  renderOptionLabel={(c) =>
                    `${c.nameAr}${c.isActive === false ? ' (غير نشطة)' : ''}`
                  }
                  mapItem={(c) => ({
                    id: c.id,
                    code: c.code ?? undefined,
                    label: c.nameAr,
                    inactive: c.isActive === false,
                  })}
                  onChangeValue={(nextId) => {
                    if (nextId === courtId) return;
                    invalidatePreviewScope();
                    setCourtId(nextId);
                  }}
                  onSelect={(item) => {
                    const nextId = item?.id ?? '';
                    if (item) {
                      setExtraCourtsById((prev) => ({ ...prev, [item.id]: item }));
                    }
                    if (nextId !== courtId) {
                      invalidatePreviewScope();
                      setCourtId(nextId);
                    }
                  }}
                  onAuthError={() => {
                    setPollStoppedAuth(true);
                    setErrorMessage('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مرة أخرى ثم إعادة المحاولة.');
                  }}
                />
              </div>
            )}

            {showPartyPicker && (
              <div className="block space-y-1 text-sm min-w-0">
                <label htmlFor="reports-filter-party-id" className="block font-semibold text-[#182E2A]">
                  الموكل (اختياري)
                </label>
                <SearchableRecordPicker<PartyOption | PartyPickerItemDTO>
                  id="reports-filter-party-id"
                  testId="filter-party-id"
                  endpoint="/api/pickers/parties?context=reports_client&includeArchived=true"
                  label="تصفية التقرير حسب الموكل"
                  value={partyId}
                  options={knownParties}
                  initialTotal={initialTotals?.parties}
                  allowEmpty
                  emptyLabel="— اختر الموكل —"
                  selectClassName="w-full min-h-[44px] px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base text-[#182E2A] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                  searchPlaceholder="ابحث باسم الموكل..."
                  renderOptionLabel={(p) =>
                    `${p.name}${p.archived === true ? ' (مؤرشف)' : ''}`
                  }
                  mapItem={(p) => ({
                    id: p.id,
                    label: p.name,
                    secondaryLabel: p.primaryMatterFileCode ?? undefined,
                    secondaryDir: 'ltr',
                    archived: p.archived === true,
                  })}
                  onChangeValue={(nextId) => {
                    if (nextId === partyId) return;
                    invalidatePreviewScope();
                    setPartyId(nextId);
                  }}
                  onSelect={(item) => {
                    const nextId = item?.id ?? '';
                    if (item) {
                      setExtraPartiesById((prev) => ({ ...prev, [item.id]: item }));
                    }
                    if (nextId !== partyId) {
                      invalidatePreviewScope();
                      setPartyId(nextId);
                    }
                  }}
                  onAuthError={() => {
                    setPollStoppedAuth(true);
                    setErrorMessage('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مرة أخرى ثم إعادة المحاولة.');
                  }}
                />
              </div>
            )}

            {showReceiptPicker && (
              <div className="block space-y-1 text-sm sm:col-span-2 min-w-0">
                <label htmlFor="reports-filter-receipt-id" className="block font-semibold text-[#182E2A]">
                  الإيصال الإداري (مطلوب)
                </label>
                <SearchableRecordPicker<ReceiptOption | ReceiptPickerItemDTO>
                  id="reports-filter-receipt-id"
                  testId="filter-receipt-id"
                  endpoint="/api/pickers/receipts"
                  label="الإيصال الإداري"
                  value={receiptId}
                  options={knownReceipts}
                  initialTotal={initialTotals?.receipts}
                  required
                  allowEmpty
                  emptyLabel="— اختر الإيصال —"
                  selectClassName="w-full min-h-[44px] px-3 py-2 border border-[#E1E5DF] rounded-[9px] bg-white text-base text-[#182E2A] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                  searchPlaceholder="ابحث برقم الإيصال أو اسم الدافع..."
                  renderOptionLabel={(r) =>
                    `${r.receiptNumber} — ${r.payerName} (${formatMoney(r.amountPiastres, { showZeroDecimals: true })})`
                  }
                  mapItem={(r) => ({
                    id: r.id,
                    code: r.receiptNumber,
                    label: r.payerName,
                    secondaryLabel: formatMoney(r.amountPiastres, { showZeroDecimals: true }),
                    secondaryDir: 'ltr',
                  })}
                  onChangeValue={(nextId) => {
                    if (nextId === receiptId) return;
                    invalidatePreviewScope();
                    setReceiptId(nextId);
                  }}
                  onSelect={(item) => {
                    const nextId = item?.id ?? '';
                    if (item) {
                      setExtraReceiptsById((prev) => ({ ...prev, [item.id]: item }));
                    }
                    if (nextId !== receiptId) {
                      invalidatePreviewScope();
                      setReceiptId(nextId);
                    }
                  }}
                  onAuthError={() => {
                    setPollStoppedAuth(true);
                    setErrorMessage('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مرة أخرى ثم إعادة المحاولة.');
                  }}
                />
              </div>
            )}
          </div>

          {showOptionalToggles && (
            <div className="flex flex-wrap gap-4 pt-1">
              <label className="inline-flex items-center gap-2 text-sm text-[#182E2A] min-h-[44px]">
                <input
                  type="checkbox"
                  checked={includeFinancialDetails}
                  onChange={(e) => {
                    if (e.target.checked === includeFinancialDetails) return;
                    invalidatePreviewScope();
                    setIncludeFinancialDetails(e.target.checked);
                  }}
                  className="w-4 h-4 accent-[#15594B]"
                />
                <span>تضمين الملخص المالي</span>
              </label>
              <label className="inline-flex items-center gap-2 text-sm text-[#182E2A] min-h-[44px]">
                <input
                  type="checkbox"
                  checked={includeDocuments}
                  onChange={(e) => {
                    if (e.target.checked === includeDocuments) return;
                    invalidatePreviewScope();
                    setIncludeDocuments(e.target.checked);
                  }}
                  className="w-4 h-4 accent-[#15594B]"
                />
                <span>تضمين قائمة المستندات</span>
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5 pt-2">
            <button
              type="submit"
              data-testid="preview-report-button"
              disabled={isPreviewLoading}
              className="px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-bold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center justify-center gap-2 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              <IconDocument className="w-4 h-4 text-[#15594B] shrink-0" />
              <span>{isPreviewLoading ? 'جاري المعاينة...' : 'معاينة التقرير'}</span>
            </button>

            {activeReportConfig.formats.map((fmt) => {
              const zipBlocked = fmt === 'ZIP' && !zipEligibility.allowed;
              return (
                <button
                  key={fmt}
                  type="button"
                  data-testid={`export-request-${fmt}`}
                  disabled={isCurrentViewSubmittingExport || zipBlocked}
                  onClick={() => void handleRequestExport(fmt)}
                  className="px-4 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center justify-center gap-2 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                >
                  <IconPrint className="w-4 h-4 shrink-0" />
                  <span>تصدير {fmt}</span>
                </button>
              );
            })}
          </div>
        </form>
      </section>

      {reportType === 'MATTER_ARCHIVE_ZIP' && isInventoryStale && (
        <div
          role="alert"
          data-testid="archive-stale-inventory-alert"
          className="p-4 bg-amber-50 border border-amber-300 text-amber-950 rounded-[9px] flex flex-wrap items-center justify-between gap-3 max-w-full whitespace-normal break-words"
        >
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <IconWarning className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
            <p className="text-sm font-semibold min-w-0 max-w-full whitespace-normal break-words">
              اتغيّرت مستندات الملف أثناء الاختيار. حدّث المعاينة وراجع اختيارك قبل التصدير.
            </p>
          </div>
          <button
            type="button"
            data-testid="archive-refresh-stale-preview-button"
            disabled={isPreviewLoading}
            onClick={() => void handlePreview()}
            className="px-4 py-2 bg-white hover:bg-amber-100 text-amber-950 text-sm font-bold rounded-[9px] border border-amber-400 min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center justify-center gap-2 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <IconRefresh className="w-4 h-4 shrink-0" />
            <span>تحديث المعاينة ومراجعة المستندات</span>
          </button>
        </div>
      )}

      {reportType === 'MATTER_ARCHIVE_ZIP' && archiveGuardStatus === 'REFRESH_REQUIRED' && (
        <div
          role="alert"
          data-testid="archive-recovery-required-alert"
          className="p-4 bg-amber-50 border border-amber-300 text-amber-950 rounded-[9px] flex flex-wrap items-center justify-between gap-3 max-w-full whitespace-normal break-words"
        >
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <IconWarning className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
            <p className="text-sm font-semibold min-w-0 max-w-full whitespace-normal break-words">
              تعذر تحديث المعاينة السابقة للمستندات المختارة. أعد تحديث المعاينة ومراجعة المستندات
              قبل التصدير.
            </p>
          </div>
          <button
            type="button"
            data-testid="archive-retry-preview-button"
            disabled={isPreviewLoading}
            onClick={() => void handlePreview()}
            className="px-4 py-2 bg-white hover:bg-amber-100 text-amber-950 text-sm font-bold rounded-[9px] border border-amber-400 min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center justify-center gap-2 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <IconRefresh className="w-4 h-4 shrink-0" />
            <span>إعادة تحديث المعاينة</span>
          </button>
        </div>
      )}
      {activePreview && (
        <section
          aria-label="معاينة التقرير"
          data-testid="report-preview-panel"
          className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 sm:p-6 space-y-4"
        >
          <div className="border-b border-[#E1E5DF] pb-3 flex flex-wrap justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-[#182E2A]">{activePreview.meta.titleAr}</h2>
              <p className="text-xs text-[#586B65]">{activePreview.meta.office.officeName}</p>
            </div>
            <div className="text-xs text-[#586B65] space-y-0.5">
              <div>مُعد التقرير: {activePreview.meta.generatedByName}</div>
              <div>وقت الإنشاء: {activePreview.meta.generatedAtArabic}</div>
              <div>النطاق: {activePreview.meta.filterSummary}</div>
            </div>
          </div>

          <div className="p-3 bg-amber-50 border border-amber-200 text-amber-900 rounded-[9px] text-xs font-semibold">
            {activePreview.privacyNotice}
          </div>

          {activePreview.data.kind === 'HEARING_LIST' && (
            <div className="space-y-3">
              {activePreview.data.truncated && (
                <div
                  role="status"
                  data-testid="hearing-list-truncated-notice"
                  className="p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-[9px] text-xs font-semibold"
                >
                  تنبيه: تعرض المعاينة وتصدير PDF أول 1,000 جلسة فقط من أصل{' '}
                  {(activePreview.data.totalRowCount ?? activePreview.data.rows.length).toLocaleString('ar-EG')} جلسة مطابقة،
                  بينما يشمل تصدير CSV كامل الجلسات المصفاة دون اقتطاع.
                </div>
              )}
              <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-[#F7F8F5] text-[#182E2A]">
                    <th className="p-2 border border-[#E1E5DF] text-right">التاريخ</th>
                    <th className="p-2 border border-[#E1E5DF] text-right">الوقت</th>
                    <th className="p-2 border border-[#E1E5DF] text-right">الملف</th>
                    <th className="p-2 border border-[#E1E5DF] text-right">الموكل</th>
                    <th className="p-2 border border-[#E1E5DF] text-right">المحكمة / الرقم</th>
                    <th className="p-2 border border-[#E1E5DF] text-right">الملف الورقي</th>
                  </tr>
                </thead>
                <tbody>
                  {activePreview.data.rows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-4 text-center text-[#586B65] border border-[#E1E5DF]">
                        لا توجد جلسات مطابقة للفلاتر المحددة.
                      </td>
                    </tr>
                  ) : (
                    activePreview.data.rows.map((r) => (
                      <tr key={r.hearingId}>
                        <td className="p-2 border border-[#E1E5DF]">{r.hearingDateArabic}</td>
                        <td className="p-2 border border-[#E1E5DF]">{r.hearingTimeDisplay}</td>
                        <td className="p-2 border border-[#E1E5DF]">
                          <bdi dir="ltr">{r.matterFileCode}</bdi> — {r.matterTitle}
                        </td>
                        <td className="p-2 border border-[#E1E5DF]">{r.clientNames}</td>
                        <td className="p-2 border border-[#E1E5DF]">
                          {r.courtName} (<bdi dir="ltr">{r.caseNumberLabel}</bdi>)
                        </td>
                        <td className="p-2 border border-[#E1E5DF]">
                          {r.paperLocationName ?? 'غير محدد'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
              </div>
            </div>
          )}

          {activePreview.data.kind === 'ADMINISTRATIVE_RECEIPT' && (
            <div className="space-y-3">
              <div className="p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-[9px] text-sm font-bold">
                {activePreview.data.receipt.administrativeNotice}
              </div>
              {activePreview.data.receipt.isReversed && (
                <div className="p-3 bg-red-50 border border-red-300 text-red-900 rounded-[9px] text-sm font-bold">
                  تنبيه: تم عكس هذا القيد محاسبياً بتاريخ {activePreview.data.receipt.reversalTransactionDate ?? '—'} — السبب:{' '}
                  {activePreview.data.receipt.reversalReason ?? '—'}
                </div>
              )}
              {activePreview.data.receipt.refundCount > 0 &&
                BigInt(activePreview.data.receipt.refundedTotalPiastres || '0') > 0n && (
                <div className="p-3 bg-amber-50 border border-amber-300 text-amber-950 rounded-[9px] text-sm font-bold">
                  تنبيه استرداد: تم رد مبلغ{' '}
                  <EgpAmount piastres={activePreview.data.receipt.refundedTotalPiastres} showZeroDecimals />{' '}
                  من هذا الإيصال ({activePreview.data.receipt.refundCount} حركة رد).
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
                <div className="p-3 bg-[#F7F8F5] rounded-[9px]">
                  <div className="text-xs text-[#586B65]">رقم الإيصال</div>
                  <div className="font-bold">
                    <bdi dir="ltr">{activePreview.data.receipt.receiptNumber}</bdi>
                  </div>
                </div>
                <div className="p-3 bg-[#F7F8F5] rounded-[9px]">
                  <div className="text-xs text-[#586B65]">الدافع</div>
                  <div className="font-bold">{activePreview.data.receipt.payerName}</div>
                </div>
                <div className="p-3 bg-[#F7F8F5] rounded-[9px]">
                  <div className="text-xs text-[#586B65]">المبلغ</div>
                  <div className="font-bold">
                    <EgpAmount piastres={activePreview.data.receipt.amountPiastres} showZeroDecimals />
                  </div>
                </div>
              </div>
            </div>
          )}

          {activePreview.data.kind === 'CLIENT_STATEMENT' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
              <div className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px]">
                <div className="text-xs text-[#586B65]">الأتعاب المستحقة</div>
                <div className="font-bold text-base">
                  <EgpAmount piastres={activePreview.data.statement.feesDuePiastres} showZeroDecimals />
                </div>
              </div>
              <div className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px]">
                <div className="text-xs text-[#586B65]">مصاريف القضايا المستحقة</div>
                <div className="font-bold text-base">
                  <EgpAmount piastres={activePreview.data.statement.expensesDuePiastres} showZeroDecimals />
                </div>
              </div>
              <div className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px]">
                <div className="text-xs text-[#586B65]">رصيد أمانات الموكل المتاح</div>
                <div className="font-bold text-base">
                  <EgpAmount piastres={activePreview.data.statement.advanceAvailablePiastres} showZeroDecimals />
                </div>
              </div>
            </div>
          )}

          {activePreview.data.kind === 'MATTER_SUMMARY' && (
            <div className="text-sm space-y-2">
              <div className="font-bold">
                <bdi dir="ltr">{activePreview.data.matter.fileCode}</bdi> — {activePreview.data.matter.title}
              </div>
              <div className="text-xs text-[#586B65]">
                الجلسات: {activePreview.data.hearings.length} | المواعيد: {activePreview.data.deadlines.length} |
                المهام: {activePreview.data.tasks.length} | المستندات: {activePreview.data.documents.length}
              </div>
            </div>
          )}

          {activePreview.data.kind === 'MATTER_ARCHIVE_ZIP' && (
            <div className="text-sm space-y-4">
              {(() => {
                const archiveData = activePreview.data;
                const formatMb = (bytes: number) =>
                  `${(bytes / (1024 * 1024)).toFixed(2)} ميجابايت`;
                const selectedCount =
                  archiveSelectionStats?.selectedCount ?? archiveData.totalReadyDocumentsCount;
                const selectedBytes =
                  archiveSelectionStats?.selectedBytes ?? archiveData.totalReadyDocumentsBytes;
                const isOversized = archiveSelectionStats?.isOversized ?? archiveData.exceedsArchiveLimit;
                const isPartial = archiveSelectionStats?.isPartialSubset ?? false;
                const canSelectAllFullMode =
                  archiveData.totalReadyDocumentsCount <= archiveData.maxArchiveDocuments;

                return (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-[#182E2A]">
                        أرشيف القضية <bdi dir="ltr">{archiveData.summary.matter.fileCode}</bdi>
                      </div>
                      <div className="text-xs text-[#586B65] flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>
                          إجمالي المستندات الجاهزة: {archiveData.totalReadyDocumentsCount} (
                          {formatMb(archiveData.totalReadyDocumentsBytes)})
                        </span>
                        {archiveData.unavailableDocumentsCount > 0 && (
                          <span className="text-[#805C24] font-semibold">
                            • مستندات غير جاهزة أو مستبعدة: {archiveData.unavailableDocumentsCount}
                          </span>
                        )}
                        {archiveData.documentsTotalPages > 1 && (
                          <span>
                            • صفحة {archiveData.documentsPage} من {archiveData.documentsTotalPages}
                          </span>
                        )}
                      </div>
                    </div>

                    {archiveData.documentsIntentionallyExcluded &&
                      archiveData.totalReadyDocumentsCount > 0 && (
                        <div
                          role="status"
                          data-testid="archive-documents-excluded-notice"
                          className="p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-[9px] text-xs font-semibold max-w-full whitespace-normal break-words"
                        >
                          تم استبعاد قائمة المستندات عمداً (0 من أصل{' '}
                          {archiveData.totalReadyDocumentsCount} مستندات جاهزة). حزمة ZIP الناتجة
                          ليست أرشيفاً كاملاً للمستندات.
                        </div>
                      )}

                    <div className="space-y-3">
                      <div className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="space-y-1">
                          <div>
                            <span className="font-semibold text-[#182E2A]">
                              المحدد للتصدير:{' '}
                            </span>
                            <strong className={isOversized ? 'text-[#A4262C]' : 'text-[#15594B]'}>
                              {selectedCount} من {archiveData.totalReadyDocumentsCount} مستند —{' '}
                              {formatMb(selectedBytes)}
                            </strong>
                          </div>
                          <div className="text-[#586B65]">
                            الحد الأقصى لحزمة ZIP: 200 ميجابايت و{archiveData.maxArchiveDocuments}{' '}
                            مستند
                          </div>
                        </div>

                        {archiveData.readyDocuments.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2 max-w-full">
                            <button
                              type="button"
                              data-testid="archive-select-all-button"
                              disabled={!canSelectAllFullMode}
                              onClick={() => updateArchiveSelection(selectAllArchiveDocuments())}
                              className="px-3 py-1.5 bg-white hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words text-center disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                            >
                              تحديد الكل ({archiveData.totalReadyDocumentsCount})
                            </button>
                            <button
                              type="button"
                              data-testid="archive-select-page-button"
                              onClick={() =>
                                updateArchiveSelection((prev) =>
                                  selectArchivePage(prev, archiveData.readyDocuments, isOversized)
                                )
                              }
                              className="px-3 py-1.5 bg-white hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                            >
                              {archiveSelection.mode === 'ALL_MINUS_EXCLUDED' && isOversized
                                ? `تحديد هذه الصفحة فقط (${archiveData.readyDocuments.length})`
                                : `تحديد مستندات هذه الصفحة (${archiveData.readyDocuments.length})`}
                            </button>
                            <button
                              type="button"
                              data-testid="archive-deselect-all-button"
                              onClick={() => updateArchiveSelection(clearArchiveSelection())}
                              className="px-3 py-1.5 bg-white hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                            >
                              إلغاء التحديد — اختيار يدوي
                            </button>
                          </div>
                        )}
                      </div>

                      {isOversized && (
                        <div
                          role="alert"
                          data-testid="archive-size-limit-alert"
                          className="p-3 bg-red-50 border border-red-300 text-[#A4262C] rounded-[9px] text-xs font-semibold space-y-1 max-w-full whitespace-normal break-words"
                        >
                          <p>
                            يتجاوز النطاق المحدد ({selectedCount} مستنداً —{' '}
                            {formatMb(selectedBytes)}) الحد الأقصى المسموح به لحزمة ZIP (200
                            ميجابايت أو {archiveData.maxArchiveDocuments} مستند).
                          </p>
                          <p>
                            للمتابعة، استخدم «إلغاء التحديد — اختيار يدوي» أو «تحديد مستندات هذه
                            الصفحة» لاختيار مجموعة فرعية عبر الصفحات ضمن الحدود، أو حمّل الملفات
                            الكبيرة بشكل فردي من الروابط أدناه.
                          </p>
                        </div>
                      )}

                      {isPartial && !isOversized && (
                        <div
                          role="status"
                          data-testid="archive-partial-coverage-notice"
                          className="p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-[9px] text-xs font-semibold max-w-full whitespace-normal break-words"
                        >
                          تغطية جزئية: سيتم تضمين {selectedCount} مستنداً فقط من أصل{' '}
                          {archiveData.totalReadyDocumentsCount} مستندات جاهزة داخل حزمة ZIP.
                        </div>
                      )}

                      {archiveSelectionStats?.isEmptySubset && (
                        <div
                          role="alert"
                          data-testid="archive-empty-selection-alert"
                          className="p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-[9px] text-xs font-semibold max-w-full whitespace-normal break-words"
                        >
                          لم يتم تحديد أي مستند لتضمينه في الحزمة. حدد مستنداً واحداً على الأقل أو
                          ألغِ خيار «تضمين قائمة المستندات».
                        </div>
                      )}

                      {archiveData.readyDocuments.length === 0 ? (
                        <p className="text-xs text-[#586B65]">
                          {archiveData.documentsIntentionallyExcluded
                            ? 'تم استبعاد المستندات من المعاينة.'
                            : 'لا توجد مستندات جاهزة للتضمين في الحزمة.'}
                        </p>
                      ) : (
                        <>
                          <ul
                            className="space-y-2"
                            aria-label="قائمة المستندات الجاهزة في الأرشيف"
                          >
                            {archiveData.readyDocuments.map((doc) => {
                              const isChecked = isArchiveDocumentChecked(
                                archiveSelection,
                                doc.documentId
                              );
                              const downloadHref = `/api/documents/${encodeURIComponent(
                                doc.documentId
                              )}/content?versionId=${encodeURIComponent(doc.versionId)}&disposition=attachment`;
                              return (
                                <li
                                  key={doc.documentId}
                                  data-testid={`archive-doc-row-${doc.documentId}`}
                                  className="p-3 border border-[#E1E5DF] rounded-[9px] flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-3 bg-[#FAFBFB]"
                                >
                                  <label className="flex items-start gap-3 min-h-[44px] w-full sm:w-auto sm:min-w-[min(100%,16rem)] flex-1 cursor-pointer min-w-0">
                                    <input
                                      type="checkbox"
                                      data-testid={`archive-doc-checkbox-${doc.documentId}`}
                                      checked={isChecked}
                                      onChange={(e) => {
                                        const checked = e.target.checked;
                                        updateArchiveSelection((prev) =>
                                          toggleArchiveDocument(prev, doc, checked)
                                        );
                                      }}
                                      className="w-4 h-4 mt-1 accent-[#15594B] shrink-0"
                                    />
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div
                                        data-testid={`archive-doc-title-${doc.documentId}`}
                                        className="font-semibold text-[#182E2A] text-sm leading-snug max-w-full whitespace-normal [overflow-wrap:anywhere]"
                                      >
                                        {doc.title}
                                      </div>
                                      <div
                                        data-testid={`archive-doc-meta-${doc.documentId}`}
                                        className="text-xs text-[#586B65] leading-relaxed max-w-full whitespace-normal [overflow-wrap:anywhere]"
                                      >
                                        <bdi
                                          dir="ltr"
                                          className="inline-block max-w-full [overflow-wrap:anywhere]"
                                        >
                                          {doc.originalFileName}
                                        </bdi>{' '}
                                        • {formatMb(doc.sizeBytes)}
                                      </div>
                                    </div>
                                  </label>

                                  <a
                                    href={downloadHref}
                                    data-testid={`archive-doc-download-${doc.documentId}`}
                                    className="px-3 py-2 bg-white hover:bg-[#F7F8F5] text-[#15594B] text-xs font-bold rounded-[9px] border border-[#15594B] min-h-[44px] w-full sm:w-auto shrink-0 max-w-full whitespace-normal break-words inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                                  >
                                    تحميل فردي
                                  </a>
                                </li>
                              );
                            })}
                          </ul>

                          {archiveData.documentsTotalPages > 1 && (
                            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E1E5DF] text-xs">
                              <span className="text-[#586B65]">
                                صفحة {archiveDocPage} من {archiveData.documentsTotalPages}
                              </span>
                              <div className="flex flex-wrap items-center gap-2 max-w-full">
                                <button
                                  type="button"
                                  data-testid="archive-docs-prev-page"
                                  disabled={archiveData.documentsPage <= 1 || isPreviewLoading}
                                  onClick={() =>
                                    void handleArchivePageChange(archiveData.documentsPage - 1)
                                  }
                                  className="px-3 py-1.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                                >
                                  السابق
                                </button>
                                <button
                                  type="button"
                                  data-testid="archive-docs-next-page"
                                  disabled={
                                    archiveData.documentsPage >= archiveData.documentsTotalPages ||
                                    isPreviewLoading
                                  }
                                  onClick={() =>
                                    void handleArchivePageChange(archiveData.documentsPage + 1)
                                  }
                                  className="px-3 py-1.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                                >
                                  التالي
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </>
                );
              })()}
            </div>
          )}
        </section>
      )}

      <section
        aria-label="سجل طلبات التصدير"
        data-testid="export-jobs-section"
        className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 sm:p-6 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold text-[#182E2A]">سجل وطابور التصدير الخاص</h2>
                          <button
            type="button"
            data-testid="refresh-export-jobs-button"
            onClick={() => void refreshJobs()}
            className="px-3 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-xs font-bold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <IconRefresh className="w-4 h-4 text-[#15594B] shrink-0" />
            <span>تحديث الحالة</span>
          </button>
        </div>

        {jobs.length === 0 ? (
          <div className="p-6 text-center text-sm text-[#586B65] border border-dashed border-[#E1E5DF] rounded-[9px]">
            لا توجد طلبات تصدير مسجلة حتى الآن.
          </div>
        ) : (
          <div className="space-y-3">
            {jobs.map((job) => {
              const effectiveStatus: ExportJobStatus =
                job.status === 'READY' && !job.downloadAvailable ? 'EXPIRED' : job.status;
              const badge = STATUS_BADGE[effectiveStatus];
              return (
                <article
                  key={job.id}
                  data-testid={`export-job-card-${job.id}`}
                  className="border border-[#E1E5DF] rounded-[9px] p-3.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        data-testid={`export-job-status-${job.id}`}
                        className={`inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-bold border rounded-[9px] ${badge.className}`}
                      >
                        {badge.icon === 'check' && <IconCheck className="w-3.5 h-3.5" />}
                        {badge.icon === 'clock' && <IconClock className="w-3.5 h-3.5" />}
                        {badge.icon === 'warn' && <IconWarning className="w-3.5 h-3.5" />}
                        <span>{badge.label}</span>
                      </span>
                      <span className="font-bold text-sm text-[#182E2A]">
                        {REPORT_TYPE_OPTIONS.find((o) => o.value === job.reportType)?.label ??
                          job.reportType}{' '}
                        (<bdi dir="ltr">{job.format}</bdi>)
                      </span>
                    </div>
                    <div className="text-xs text-[#586B65] break-words">{job.filterSummary}</div>
                    {job.lastError && (
                      <div className="text-xs text-[#A4262C] font-semibold" role="alert">
                        سبب الفشل: {job.lastError}
                      </div>
                    )}
                    {job.expiresAt && effectiveStatus === 'READY' && (
                      <div className="text-xs text-[#586B65]">
                        متاح للتحميل لمدة 24 ساعة — ينتهي في:{' '}
                        <span>{formatCairoInstantArabic(job.expiresAt)}</span>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 max-w-full">
                    {effectiveStatus === 'READY' && job.downloadAvailable && (
                      <a
                        href={`/api/exports/${encodeURIComponent(job.id)}/download`}
                        data-testid={`export-download-link-${job.id}`}
                        className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                      >
                        <IconDocument className="w-4 h-4 shrink-0" />
                        <span>تحميل الملف ({job.format})</span>
                      </a>
                    )}
                    {(effectiveStatus === 'FAILED' || effectiveStatus === 'EXPIRED') && (
                      <button
                        type="button"
                        data-testid={`export-retry-button-${job.id}`}
                        disabled={retryingJobIds.has(job.id)}
                        onClick={() => void handleRetryJob(job.id)}
                        className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-xs font-bold rounded-[9px] border border-[#E1E5DF] min-h-[44px] max-w-full whitespace-normal break-words inline-flex items-center gap-1.5 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        <IconRefresh className="w-4 h-4 text-[#15594B] shrink-0" />
                        <span>
                          {retryingJobIds.has(job.id) ? 'جاري الإعادة...' : 'إعادة المحاولة'}
                        </span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
