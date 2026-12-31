'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  GuardedLink as Link,
  useCanLeavePage,
} from '@/components/navigation-guard';
import type {
  DocumentDTO,
  DocumentType,
} from '@/modules/documents/document-types';
import type { ScannerUiConfig } from '@/modules/documents/scanner-types';
import { searchDocumentsAction } from '@/modules/documents/actions';
import type { SelectableMatterOptionDTO } from '@/modules/productivity/productivity-types';
import { formatCairoDateArabic } from '@/lib/cairo-date';
import { isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import {
  EmptyStateContainer,
  ErrorContainer,
  LoadingIndicator,
} from '@/components/presentation-state';
import {
  IconCheck,
  IconDocument,
  IconDownload,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconWarning,
  IconClock,
} from '@/components/stitch-icons';
import { bindSearchSession, readSearchHistory, writeSearchHistory } from '@/lib/search-session-store';
import {
  consumeDocumentTransition,
  recordDocumentTransition,
} from '@/lib/document-preview-transition';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { DocumentUploadForm } from './document-upload-form';
import { ScannerCapturePanel } from './scanner-capture-panel';
import {
  DOCUMENT_TYPE_LABELS_AR,
  DOCUMENT_TYPE_OPTIONS,
  SCAN_STATUS_BADGE_CLASSES,
  SENSITIVITY_BADGE_CLASSES,
  SENSITIVITY_LABELS,
  DOWNLOAD_DEVICE_RETENTION_NOTICE_AR,
  formatFileSizeArabic,
  shouldShowEverydayScanAlert,
  type SelectablePartyOption,
} from './document-ui-helpers';

export interface DocumentsViewProps {
  initialDocuments: DocumentDTO[];
  initialTotal: number;
  initialPage: number;
  initialTotalPages: number;
  selectableMatters: SelectableMatterOptionDTO[];
  selectableParties: SelectablePartyOption[];
  canWriteDocuments?: boolean;
  scannerUiConfig?: ScannerUiConfig;
  sessionId?: string;
  initialFilters: {
    matterId?: string;
    partyId?: string;
    documentType?: DocumentType;
    q?: string;
  };
  initialError?: string;
}

interface DocumentFilters {
  q: string;
  documentType: string;
  matterId: string;
  partyId: string;
}

const PAGE_SIZE = 50;

const SELECT_CLASS =
  'w-full max-w-full min-w-0 min-h-[44px] px-3 py-2 text-base bg-white text-[#182E2A] border border-[#6E828C] rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B]';
const LINK_CLASS =
  'text-[#15594B] hover:underline font-medium rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]';

function syncUrl(filters: DocumentFilters, page: number, sessionId?: string) {
  const sp = new URLSearchParams();
  if (filters.documentType) sp.set('documentType', filters.documentType);
  if (filters.matterId) sp.set('matterId', filters.matterId);
  if (filters.partyId) sp.set('partyId', filters.partyId);
  if (page > 1) sp.set('page', String(page));
  if (sessionId) {
    writeSearchHistory(sessionId, { query: filters.q }, sp);
  } else {
    const qs = sp.toString();
    window.history.replaceState(
      window.history.state,
      '',
      qs ? `${window.location.pathname}?${qs}` : window.location.pathname
    );
  }
}

const VALID_DOC_TYPES = new Set<string>(DOCUMENT_TYPE_OPTIONS.map((opt) => opt.value));
const UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function parseDocumentLocation(search: string) {
  const sp = new URLSearchParams(search);
  const rawType = sp.get('documentType')?.trim() ?? '';
  const documentType = VALID_DOC_TYPES.has(rawType) ? rawType : '';
  const rawMatter = sp.get('matterId')?.trim() ?? '';
  const rawParty = sp.get('partyId')?.trim() ?? '';
  const matterId = UUID_RE.test(rawMatter) ? rawMatter : '';
  const partyId = !matterId && UUID_RE.test(rawParty) ? rawParty : '';
  const rawPage = Number(sp.get('page')?.trim());
  const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(rawPage, 1000) : 1;
  return { documentType, matterId, partyId, page, hasQueryParam: sp.has('q') };
}

export function DocumentsView({
  initialDocuments,
  initialTotal,
  initialPage,
  initialTotalPages,
  selectableMatters,
  selectableParties,
  canWriteDocuments = false,
  scannerUiConfig,
  sessionId,
  initialFilters,
  initialError,
}: DocumentsViewProps) {
  const [documents, setDocuments] = useState<DocumentDTO[]>(initialDocuments);
  const [total, setTotal] = useState<number>(initialTotal);
  const [page, setPage] = useState<number>(initialPage);
  const [totalPages, setTotalPages] = useState<number>(initialTotalPages);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const searchParams = useSearchParams();
  const [isUploadOpen, setIsUploadOpen] = useState(
    () => Boolean(canWriteDocuments && searchParams.get('upload') === '1')
  );
  const [scanRequestedParam] = useState(() => searchParams.get('scan') === '1');
  const [isScannerOpen, setIsScannerOpen] = useState(() => {
    if (!canWriteDocuments || !scannerUiConfig?.enabled || searchParams.get('scan') !== '1') {
      return false;
    }
    const targetMatterId = initialFilters.matterId ?? '';
    return selectableMatters.some(
      (m) => m.id === targetMatterId && m.status !== 'ARCHIVED'
    );
  });
  const canLeavePage = useCanLeavePage();
  const { isReducedMotion } = useDiwanPreferences();

  useEffect(() => {
    const pendingReturn = consumeDocumentTransition('return');
    if (!pendingReturn || isReducedMotion) return;
    const card = document.querySelector<HTMLElement>(
      `[data-testid="document-card-${pendingReturn.docId}"]`
    );
    if (!card || typeof card.animate !== 'function') return;
    card.scrollIntoView({ block: 'nearest' });
    const anim = card.animate(
      [
        { boxShadow: '0 0 0 2px rgba(21, 89, 75, 0.45)', transform: 'scale(1.01)' },
        { boxShadow: '0 0 0 0px rgba(21, 89, 75, 0)', transform: 'scale(1)' },
      ],
      { duration: 280, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }
    );
    return () => anim.cancel();
  }, [isReducedMotion]);

  const [query, setQuery] = useState<string>(initialFilters.q ?? '');
  const [selectedType, setSelectedType] = useState<string>(initialFilters.documentType ?? '');
  const [selectedMatterId, setSelectedMatterId] = useState<string>(initialFilters.matterId ?? '');
  const [selectedPartyId, setSelectedPartyId] = useState<string>(initialFilters.partyId ?? '');
  const [appliedFilters, setAppliedFilters] = useState<DocumentFilters>({
    q: (initialFilters.q ?? '').trim(),
    documentType: initialFilters.documentType ?? '',
    matterId: initialFilters.matterId ?? '',
    partyId: initialFilters.partyId ?? '',
  });
  const [prevInitialProps, setPrevInitialProps] = useState({
    initialDocuments,
    initialTotal,
    initialPage,
    initialTotalPages,
    initialError,
    q: initialFilters.q ?? '',
    documentType: initialFilters.documentType ?? '',
    matterId: initialFilters.matterId ?? '',
    partyId: initialFilters.partyId ?? '',
  });
  if (
    prevInitialProps.initialDocuments !== initialDocuments ||
    prevInitialProps.initialTotal !== initialTotal ||
    prevInitialProps.initialPage !== initialPage ||
    prevInitialProps.initialTotalPages !== initialTotalPages ||
    prevInitialProps.initialError !== initialError ||
    prevInitialProps.q !== (initialFilters.q ?? '') ||
    prevInitialProps.documentType !== (initialFilters.documentType ?? '') ||
    prevInitialProps.matterId !== (initialFilters.matterId ?? '') ||
    prevInitialProps.partyId !== (initialFilters.partyId ?? '')
  ) {
    const serverFiltersChanged =
      prevInitialProps.q !== (initialFilters.q ?? '') ||
      prevInitialProps.documentType !== (initialFilters.documentType ?? '') ||
      prevInitialProps.matterId !== (initialFilters.matterId ?? '') ||
      prevInitialProps.partyId !== (initialFilters.partyId ?? '');
    const hasActiveClientFilters =
      appliedFilters.q !== (initialFilters.q ?? '').trim() ||
      appliedFilters.documentType !== (initialFilters.documentType ?? '') ||
      appliedFilters.matterId !== (initialFilters.matterId ?? '') ||
      appliedFilters.partyId !== (initialFilters.partyId ?? '') ||
      page !== initialPage;

    setPrevInitialProps({
      initialDocuments,
      initialTotal,
      initialPage,
      initialTotalPages,
      initialError,
      q: initialFilters.q ?? '',
      documentType: initialFilters.documentType ?? '',
      matterId: initialFilters.matterId ?? '',
      partyId: initialFilters.partyId ?? '',
    });

    if (serverFiltersChanged || !hasActiveClientFilters) {
      setDocuments(initialDocuments);
      setTotal(initialTotal);
      setPage(initialPage);
      setTotalPages(initialTotalPages);
      setLoadError(initialError ?? null);
      if (serverFiltersChanged) {
        setQuery(initialFilters.q ?? '');
        setSelectedType(initialFilters.documentType ?? '');
        setSelectedMatterId(initialFilters.matterId ?? '');
        setSelectedPartyId(initialFilters.partyId ?? '');
        setAppliedFilters({
          q: (initialFilters.q ?? '').trim(),
          documentType: initialFilters.documentType ?? '',
          matterId: initialFilters.matterId ?? '',
          partyId: initialFilters.partyId ?? '',
        });
      }
    }
  }

  const documentsRef = useRef<DocumentDTO[]>(initialDocuments);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const fetchDocuments = useCallback(async (filters: DocumentFilters, targetPage = 1) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    setIsLoading(true);
    setLoadError(null);

    try {
      const trimmedQ = filters.q.trim();
      const body = await searchDocumentsAction({
        ...(trimmedQ ? { q: trimmedQ } : {}),
        ...(filters.documentType ? { documentType: filters.documentType as DocumentType } : {}),
        ...(filters.matterId ? { matterId: filters.matterId } : {}),
        ...(filters.partyId ? { partyId: filters.partyId } : {}),
        page: targetPage,
        limit: PAGE_SIZE,
      });

      if (controller.signal.aborted || seq !== reqSeqRef.current) return;

      if (!body.success && isAuthRecoveryCode(body.code) && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
      }

      if (!body.success) {
        throw new Error(body.error || 'تعذر تحميل قائمة المستندات من الخادم.');
      }

      const applied = { ...filters, q: trimmedQ };
      documentsRef.current = body.data.documents;
      setDocuments(body.data.documents);
      setTotal(body.data.total);
      setPage(body.data.page);
      setTotalPages(Math.max(1, body.data.totalPages));
      setAppliedFilters(applied);
      syncUrl(applied, body.data.page, sessionId);
    } catch (err) {
      if (controller.signal.aborted || seq !== reqSeqRef.current) return;
      setLoadError(
        err instanceof Error ? err.message : 'تعذر الاتصال بالخادم لتحميل المستندات.'
      );
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (seq === reqSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [sessionId]);

  useEffect(() => {
    if (sessionId) {
      bindSearchSession(sessionId);
    }
    const initialFilterState: DocumentFilters = {
      q: (initialFilters.q ?? '').trim(),
      documentType: initialFilters.documentType ?? '',
      matterId: initialFilters.matterId ?? '',
      partyId: initialFilters.partyId ?? '',
    };

    const scrubQueryParam = (parsed: ReturnType<typeof parseDocumentLocation>) => {
      if (!parsed.hasQueryParam) return;
      const clean = new URLSearchParams();
      if (parsed.documentType) clean.set('documentType', parsed.documentType);
      if (parsed.matterId) clean.set('matterId', parsed.matterId);
      if (parsed.partyId) clean.set('partyId', parsed.partyId);
      if (parsed.page > 1) clean.set('page', String(parsed.page));
      const qs = clean.toString();
      window.history.replaceState(
        window.history.state,
        '',
        qs ? `${window.location.pathname}?${qs}` : window.location.pathname
      );
    };

    const restoreFromHistory = () => {
      if (window.location.pathname !== '/documents') return;
      const parsed = parseDocumentLocation(window.location.search);
      scrubQueryParam(parsed);
      const restoredQuery = sessionId ? (readSearchHistory(sessionId)?.query ?? '') : '';
      setQuery(restoredQuery);
      setSelectedType(parsed.documentType);
      setSelectedMatterId(parsed.matterId);
      setSelectedPartyId(parsed.partyId);
      void fetchDocuments(
        {
          q: restoredQuery,
          documentType: parsed.documentType,
          matterId: parsed.matterId,
          partyId: parsed.partyId,
        },
        parsed.page
      );
    };

    const currentParsed = parseDocumentLocation(window.location.search);
    scrubQueryParam(currentParsed);
    const saved = sessionId ? readSearchHistory(sessionId) : undefined;
    const matchesInitial =
      !initialError &&
      saved?.query === initialFilterState.q &&
      currentParsed.documentType === initialFilterState.documentType &&
      currentParsed.matterId === initialFilterState.matterId &&
      currentParsed.partyId === initialFilterState.partyId &&
      currentParsed.page === initialPage;

    const firstRestore = saved && !matchesInitial ? setTimeout(restoreFromHistory, 0) : undefined;
    if (!saved) {
      syncUrl(initialFilterState, initialPage, sessionId);
    }

    window.addEventListener('popstate', restoreFromHistory);
    return () => {
      if (firstRestore !== undefined) clearTimeout(firstRestore);
      window.removeEventListener('popstate', restoreFromHistory);
    };
  }, [
    fetchDocuments,
    initialError,
    initialFilters.documentType,
    initialFilters.matterId,
    initialFilters.partyId,
    initialFilters.q,
    initialPage,
    sessionId,
  ]);

  const currentInputFilters = (): DocumentFilters => ({
    q: query,
    documentType: selectedType,
    matterId: selectedMatterId,
    partyId: selectedPartyId,
  });

  const handleFilterSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void fetchDocuments(currentInputFilters());
  };

  const handleClearFilters = () => {
    if (isScannerOpen && !canLeavePage()) return;
    setIsScannerOpen(false);
    setQuery('');
    setSelectedType('');
    setSelectedMatterId('');
    setSelectedPartyId('');
    void fetchDocuments({ q: '', documentType: '', matterId: '', partyId: '' });
  };

  const hasActiveFilters = Boolean(
    appliedFilters.q ||
      appliedFilters.documentType ||
      appliedFilters.matterId ||
      appliedFilters.partyId
  );

  const hasFilterControlInput = Boolean(
    hasActiveFilters || query.trim() || selectedType || selectedMatterId || selectedPartyId
  );

  const latestViewRef = useRef({ appliedFilters, page });
  useEffect(() => {
    latestViewRef.current = { appliedFilters, page };
  }, [appliedFilters, page]);

  // The upload form keeps the callback captured by an in-flight batch, so read live state via ref.
  const handleDocumentUploaded = useCallback(
    (doc: DocumentDTO) => {
      const { appliedFilters: filters, page: currentPage } = latestViewRef.current;
      setLoadError(null);
      if (filters.q || filters.documentType || filters.matterId || filters.partyId || currentPage > 1) {
        void fetchDocuments(filters, currentPage);
        return;
      }
      const prev = documentsRef.current;
      const alreadyExists = prev.some((existing) => existing.id === doc.id);
      const next = alreadyExists
        ? prev.map((existing) => (existing.id === doc.id ? doc : existing))
        : [doc, ...prev].slice(0, PAGE_SIZE);
      documentsRef.current = next;
      setDocuments(next);
      if (!alreadyExists) {
        setTotal((currentTotal) => currentTotal + 1);
      }
    },
    [fetchDocuments]
  );

  const lastPage = Math.min(Math.max(totalPages, Math.ceil(total / PAGE_SIZE), 1), 1000);

  const handleToggleUpload = () => {
    if (isUploadOpen && !canLeavePage()) return;
    setIsUploadOpen((prev) => !prev);
  };

  const selectedMatter = selectableMatters.find((m) => m.id === selectedMatterId);
  const selectedActiveMatter = selectedMatter && selectedMatter.status !== 'ARCHIVED' ? selectedMatter : null;
  const selectedParty = selectableParties.find((p) => p.id === selectedPartyId);

  const handleToggleScanner = () => {
    if (isScannerOpen && !canLeavePage()) return;
    setIsScannerOpen((prev) => !prev);
  };

  const showScanMatterRequiredNotice = Boolean(
    scanRequestedParam &&
      canWriteDocuments &&
      scannerUiConfig?.enabled &&
      !selectedActiveMatter
  );

  const showScanDisabledNotice = Boolean(
    scanRequestedParam && canWriteDocuments && !scannerUiConfig?.enabled
  );

  return (
    <div className="space-y-6 min-w-0 max-w-full" data-testid="documents-view">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-[#E1E5DF]">
        <div className="space-y-1 min-w-0">
          <h1 className="text-2xl font-bold text-[#182E2A]">المستندات</h1>
          <p className="text-sm text-[#586B65]">
            أرشيف المستندات الخاصة المرتبطة بملفات القضايا والأطراف.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          <button
            type="button"
            data-testid="documents-refresh-button"
            onClick={() => void fetchDocuments(appliedFilters, page)}
            disabled={isLoading}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-sm font-medium rounded-[9px] min-h-[44px] max-w-full disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
          >
            <IconRefresh className="w-4 h-4 text-[#15594B] shrink-0" />
            <span>تحديث</span>
          </button>

          {canWriteDocuments && scannerUiConfig?.enabled && selectedActiveMatter && (
            <button
              type="button"
              data-testid="open-scanner-panel-button"
              aria-expanded={isScannerOpen}
              onClick={handleToggleScanner}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#15594B] border border-[#15594B] text-sm font-semibold rounded-[9px] min-h-[44px] max-w-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
            >
              <IconDocument className="w-4 h-4 shrink-0" />
              <span>{isScannerOpen ? 'إخفاء لوحة المسح' : 'مسح ضوئي من الاسكانر'}</span>
            </button>
          )}

          {canWriteDocuments && (
            <button
              type="button"
              data-testid="open-upload-form-button"
              aria-expanded={isUploadOpen}
              aria-controls={isUploadOpen ? 'document-upload-section' : undefined}
              onClick={handleToggleUpload}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-semibold rounded-[9px] shadow-xs min-h-[44px] max-w-full focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
            >
              <IconPlus className="w-4 h-4 shrink-0" />
              <span>{isUploadOpen ? 'إخفاء نموذج الرفع' : 'رفع مستند جديد'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Expandable Upload Form */}
      {canWriteDocuments && isUploadOpen && (
        <DocumentUploadForm
          selectableMatters={selectableMatters}
          selectableParties={selectableParties}
          defaultMatterId={selectedMatterId || undefined}
          defaultPartyId={selectedPartyId || undefined}
          onDocumentUploaded={handleDocumentUploaded}
          onClose={() => setIsUploadOpen(false)}
        />
      )}

      {showScanDisabledNotice && (
        <div
          data-testid="documents-scan-disabled-notice"
          role="status"
          className="rounded-[9px] bg-[#F7F8F5] border border-[#E1E5DF] px-4 py-3 text-sm text-[#586B65]"
        >
          المسح الضوئي من الاسكانر غير متاح حالياً لحين التحقق الفعلي من الجهاز — يمكنك استخدام رفع المستند العادي.
        </div>
      )}

      {showScanMatterRequiredNotice && (
        <div
          data-testid="documents-scan-matter-required-notice"
          role="status"
          className="rounded-[9px] bg-[#FBF3DF] border border-[#EACA88] px-4 py-3 text-sm text-[#805C24]"
        >
          لا يمكن بدء المسح الضوئي بدون تحديد ملف قضية. اختر ملفاً نشطاً من فلتر «ملف القضية» أو افتح الملف المستهدف أولاً ثم ابدأ المسح.
        </div>
      )}

      {canWriteDocuments && scannerUiConfig?.enabled && isScannerOpen && selectedActiveMatter && (
        <ScannerCapturePanel
          key={selectedActiveMatter.id}
          matterId={selectedActiveMatter.id}
          matterFileCode={selectedActiveMatter.fileCode}
          matterTitle={selectedActiveMatter.title}
          proceedings={selectedActiveMatter.proceedings.map((p) => ({
            id: p.id,
            label: p.label,
          }))}
          scannerUiConfig={scannerUiConfig}
          canWriteDocuments={canWriteDocuments}
          onDocumentFinalized={handleDocumentUploaded}
          onClose={() => setIsScannerOpen(false)}
        />
      )}

      {/* Filter Bar */}
      <form
        onSubmit={handleFilterSubmit}
        data-testid="documents-filter-form"
        className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 shadow-xs space-y-3 min-w-0 max-w-full print:hidden"
      >
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-3 min-w-0">
          <div className="min-w-0">
            <label
              htmlFor="documents-search-input"
              className="block text-xs font-semibold text-[#586B65] mb-1"
            >
              بحث في العنوان أو اسم الملف
            </label>
            <input
              id="documents-search-input"
              data-testid="documents-search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="عنوان المستند أو اسم الملف"
              className="w-full max-w-full min-w-0 min-h-[44px] px-3 py-2 text-base bg-white text-[#182E2A] border border-[#6E828C] rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
            />
          </div>

          <div className="min-w-0">
            <label
              htmlFor="documents-type-filter"
              className="block text-xs font-semibold text-[#586B65] mb-1"
            >
              نوع المستند
            </label>
            <select
              id="documents-type-filter"
              data-testid="documents-type-filter"
              value={selectedType}
              onChange={(e) => {
                const nextType = e.target.value;
                setSelectedType(nextType);
                void fetchDocuments({ ...currentInputFilters(), documentType: nextType });
              }}
              className={SELECT_CLASS}
            >
              <option value="">كل الأنواع</option>
              {DOCUMENT_TYPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="documents-matter-filter"
              className="block text-xs font-semibold text-[#586B65] mb-1"
            >
              ملف القضية
            </label>
            <select
              id="documents-matter-filter"
              data-testid="documents-matter-filter"
              value={selectedMatterId}
              onChange={(e) => {
                const nextMatter = e.target.value;
                if (isScannerOpen && nextMatter !== selectedMatterId && !canLeavePage()) {
                  return;
                }
                if (!nextMatter && isScannerOpen) {
                  setIsScannerOpen(false);
                }
                setSelectedMatterId(nextMatter);
                if (nextMatter) setSelectedPartyId('');
                void fetchDocuments({
                  ...currentInputFilters(),
                  matterId: nextMatter,
                  partyId: nextMatter ? '' : selectedPartyId,
                });
              }}
              className={SELECT_CLASS}
            >
              <option value="">كل القضايا</option>
              {selectableMatters.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.fileCode} — {m.title}
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="documents-party-filter"
              className="block text-xs font-semibold text-[#586B65] mb-1"
            >
              الطرف / الموكل
            </label>
            <select
              id="documents-party-filter"
              data-testid="documents-party-filter"
              value={selectedPartyId}
              onChange={(e) => {
                const nextParty = e.target.value;
                if (nextParty && isScannerOpen && !canLeavePage()) {
                  return;
                }
                if (nextParty && isScannerOpen) {
                  setIsScannerOpen(false);
                }
                setSelectedPartyId(nextParty);
                if (nextParty) setSelectedMatterId('');
                void fetchDocuments({
                  ...currentInputFilters(),
                  partyId: nextParty,
                  matterId: nextParty ? '' : selectedMatterId,
                });
              }}
              className={SELECT_CLASS}
            >
              <option value="">كل الأطراف</option>
              {selectableParties.map((party) => (
                <option key={party.id} value={party.id}>
                  {party.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap min-w-0 items-end gap-2">
            <button
              type="submit"
              data-testid="documents-filter-submit"
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
            >
              <IconSearch className="w-4 h-4" />
              <span>بحث</span>
            </button>
            {hasFilterControlInput && (
              <button
                type="button"
                data-testid="documents-clear-filters"
                onClick={handleClearFilters}
                className="inline-flex items-center justify-center px-3.5 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-sm font-medium rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              >
                مسح الفلاتر
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#586B65] pt-1">
          {selectedMatter && (
            <span className="min-w-0 [overflow-wrap:anywhere]">
              القضية: <bdi dir="ltr">{selectedMatter.fileCode}</bdi> — <bdi>{selectedMatter.title}</bdi>
            </span>
          )}
          {selectedParty && (
            <span className="min-w-0 [overflow-wrap:anywhere]">
              الطرف: <bdi>{selectedParty.name}</bdi>
            </span>
          )}
          <span
            data-testid="documents-total-count"
            role="status"
            aria-live="polite"
          >
            إجمالي النتائج المعروضة: {documents.length} من {total}
          </span>
        </div>
      </form>

      {/* Content */}
      {isLoading && (
        <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-8">
          <LoadingIndicator label="جارٍ تحميل المستندات..." />
        </div>
      )}

      {!isLoading && loadError && (
        <ErrorContainer
          title="تعذر تحميل المستندات"
          message={loadError}
          onRetry={() => void fetchDocuments(appliedFilters, page)}
          headingLevel="h2"
        />
      )}

      {!isLoading && !loadError && documents.length === 0 && (
        <EmptyStateContainer
          testId="documents-empty-state"
          title="لا توجد مستندات مطابقة حالياً"
          description={
            hasActiveFilters
              ? 'لا توجد مستندات تطابق معايير البحث الحالية. يمكنك تغيير الفلاتر أو مسحها.'
              : 'لم يتم رفع أي مستندات بعد. ابدأ برفع أول مستند رقمي وربطه بالقضية أو الطرف المناسب.'
          }
          action={
            hasActiveFilters ? (
              <button
                type="button"
                onClick={handleClearFilters}
                className="inline-flex items-center justify-center px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
              >
                مسح الفلاتر
              </button>
            ) : canWriteDocuments ? (
              <button
                type="button"
                onClick={() => setIsUploadOpen(true)}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
              >
                <IconPlus className="w-4 h-4" />
                <span>رفع مستند جديد</span>
              </button>
            ) : null
          }
        />
      )}

      {!isLoading && !loadError && documents.length > 0 && (
        <div className="space-y-3" data-testid="documents-list">
          <div className="space-y-1.5 px-1">
            <p
              data-testid="documents-safety-note"
              className="text-sm text-[#586E68] leading-relaxed"
            >
              الملفات لا تُفحص ضد الفيروسات تلقائياً؛ تحقّق من مصدر الملف قبل تحميله أو فتحه (تفاصيل الحالة داخل صفحة المستند).
            </p>
            <p
              role="note"
              data-testid="documents-device-retention-note"
              className="text-sm text-[#586E68] leading-relaxed"
            >
              {DOWNLOAD_DEVICE_RETENTION_NOTICE_AR}
            </p>
          </div>
          {documents.map((doc) => {
            const ver = doc.currentVersion;
            const showScanAlert = shouldShowEverydayScanAlert(ver?.scanStatus);
            const scanBadgeClass = ver
              ? SCAN_STATUS_BADGE_CLASSES[ver.scanStatus]
              : SCAN_STATUS_BADGE_CLASSES.PENDING;
            const scanLabel = ver?.scanStatusLabel ?? 'غير جاهز';

            return (
              <article
                key={doc.id}
                data-testid={`document-card-${doc.id}`}
                className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-5 shadow-xs space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <IconDocument className="w-5 h-5 text-[#15594B] shrink-0 mt-1" />
                      <h2 className="text-base font-bold text-[#182E2A] break-words [overflow-wrap:anywhere]">
                        <Link
                          href={`/documents/${doc.id}`}
                          data-testid={`document-link-${doc.id}`}
                          onClick={(e) => {
                            const card = e.currentTarget.closest(`[data-testid="document-card-${doc.id}"]`);
                            recordDocumentTransition('open', doc.id, card);
                          }}
                          className="hover:text-[#15594B] hover:underline focus:outline-none focus:ring-2 focus:ring-[#15594B] rounded-[9px]"
                        >
                          {doc.title}
                        </Link>
                      </h2>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-[9px] border bg-[#E8F2ED] text-[#15594B] border-[#206452]/20 font-semibold">
                        {DOCUMENT_TYPE_LABELS_AR[doc.documentType]}
                      </span>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-[9px] border font-semibold ${SENSITIVITY_BADGE_CLASSES[doc.sensitivity]}`}
                      >
                        {SENSITIVITY_LABELS[doc.sensitivity]}
                      </span>
                      {showScanAlert && (
                        <span
                          data-testid={`document-scan-badge-${doc.id}`}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[9px] border font-semibold ${scanBadgeClass}`}
                        >
                          {ver?.scanStatus === 'CLEAN' ? (
                            <IconCheck className="w-3.5 h-3.5 shrink-0" />
                          ) : ver?.scanStatus === 'PENDING' ? (
                            <IconClock className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <IconWarning className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{scanLabel}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Link
                      href={`/documents/${doc.id}`}
                      data-testid={`document-open-detail-${doc.id}`}
                      onClick={(e) => {
                        const card = e.currentTarget.closest(`[data-testid="document-card-${doc.id}"]`);
                        recordDocumentTransition('open', doc.id, card);
                      }}
                      className="inline-flex items-center justify-center px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-semibold rounded-[9px] min-h-[44px] diwan-pressable focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
                    >
                      معاينة والتفاصيل
                    </Link>

                    {ver?.isReady && (
                      <a
                        href={`/api/documents/${doc.id}/content?disposition=attachment&versionId=${ver.id}`}
                        download
                        data-testid={`document-card-download-${doc.id}`}
                        className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-xs font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                      >
                        <IconDownload className="w-4 h-4 text-[#15594B]" />
                        <span>تحميل</span>
                      </a>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-2 border-t border-[#E1E5DF] text-xs text-[#586B65]">
                  <div className="min-w-0 break-words">
                    <span className="font-semibold text-[#182E2A]">الربط: </span>
                    {doc.matterId ? (
                      <Link href={`/matters/${doc.matterId}`} className={LINK_CLASS}>
                        <bdi dir="ltr">{doc.matterFileCode}</bdi> — {doc.matterTitle}
                      </Link>
                    ) : doc.partyId ? (
                      <Link href={`/parties/${doc.partyId}`} className={LINK_CLASS}>
                        {doc.partyName}
                      </Link>
                    ) : (
                      '—'
                    )}
                    {doc.matterId && doc.proceedingId && doc.proceedingLabel && (
                      <span className="block mt-0.5 text-[#586B65]">
                        القيد:{' '}
                        <Link
                          href={`/matters/${doc.matterId}/proceedings/${doc.proceedingId}`}
                          className={LINK_CLASS}
                        >
                          <bdi>{doc.proceedingLabel}</bdi>
                        </Link>
                      </span>
                    )}
                    {doc.hearingId && (
                      <span className="block mt-0.5 text-[#586B65]">
                        الجلسة:{' '}
                        <Link href={`/hearings/${doc.hearingId}`} className={LINK_CLASS}>
                          <bdi>
                            {doc.hearingDate ? formatCairoDateArabic(doc.hearingDate) : 'عرض الجلسة'}
                          </bdi>
                        </Link>
                      </span>
                    )}
                  </div>

                  {ver && (
                    <div className="min-w-0">
                      <span className="font-semibold text-[#182E2A]">الملف: </span>
                      <bdi dir="ltr" className="[overflow-wrap:anywhere]">{ver.originalFilename}</bdi>
                      <span className="whitespace-nowrap">
                        <span aria-hidden="true" className="mx-1">•</span>
                        <span>{formatFileSizeArabic(ver.sizeBytes)}</span>
                      </span>
                    </div>
                  )}

                  <div>
                    <span className="font-semibold text-[#182E2A]">تاريخ المستند: </span>
                    <span>
                      {doc.documentDate ? formatCairoDateArabic(doc.documentDate) : 'غير محدد'}
                    </span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {!isLoading && !loadError && lastPage > 1 && (
        <nav
          aria-label="التنقل بين صفحات المستندات"
          data-testid="documents-pagination"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <button
            type="button"
            data-testid="documents-prev-page"
            disabled={page <= 1}
            onClick={() => void fetchDocuments(appliedFilters, Math.min(page - 1, lastPage))}
            className="inline-flex items-center justify-center px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-sm font-medium rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#15594B]"
          >
            السابق
          </button>
          <span data-testid="documents-page-indicator" role="status" aria-live="polite" className="text-sm text-[#586B65]">
            صفحة {page} من {lastPage}
          </span>
          <button
            type="button"
            data-testid="documents-next-page"
            disabled={page >= lastPage}
            onClick={() => void fetchDocuments(appliedFilters, page + 1)}
            className="inline-flex items-center justify-center px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-sm font-medium rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#15594B]"
          >
            التالي
          </button>
        </nav>
      )}
    </div>
  );
}
