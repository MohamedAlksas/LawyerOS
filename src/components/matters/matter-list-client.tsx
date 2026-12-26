'use client';

import React, { useState, useCallback, useRef, useEffect } from 'react';
import Link from 'next/link';
import {
  getPinnedMattersAction,
  searchMattersAction,
  searchMatterClientsAction,
} from '@/modules/matters/matter-actions';
import {
  bindSearchSession,
  clearSearchSessionStore,
  readSearchHistory,
  writeSearchHistory,
} from '@/lib/search-session-store';
import { DEFAULT_SEARCH_LIMIT, matterSearchFilters, readParam } from '@/lib/search-params';
import { resolvePinnedMattersInBatches } from '@/lib/pinned-matters-batch';
import { MatterListItemDTO, MatterKind, MatterStatus } from '@/modules/matters/matter-types';
import {
  MATTER_KIND_LABELS,
  MATTER_STATUS_LABELS,
  MATTER_STATUS_CLASSES,
  formatCairoDateOnly,
  isAuthRecoveryCode,
} from './matter-ui-types';
import {
  LoadingIndicator,
  ErrorContainer,
  EmptyStateContainer,
} from '@/components/presentation-state';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { DiwanDisclosure, useSlidingIndicator } from '@/components/diwan-motion';
import { IconStar } from '@/components/stitch-icons';

interface MatterListClientProps {
  initialMatters?: MatterListItemDTO[];
  initialTotal?: number;
  initialPage?: number;
  initialTotalPages?: number;
  initialLimit?: number;
  initialKind?: MatterKind;
  initialStatus?: MatterStatus;
  initialCourtId?: string;
  initialIncompleteData?: boolean;
  initialIncludeArchived?: boolean;
  initialIntent?: 'hearing';
  initialError?: string;
  courts?: { id: string; name: string }[];
  clients?: { id: string; name: string }[];
  sessionId: string;
}

type MatterView = ReturnType<typeof matterSearchFilters>;
type ClientOption = { id: string; name: string };

function includesArchivedClients(view: MatterView) {
  return view.includeArchived || view.status === 'ARCHIVED';
}

export function MatterListClient({
  initialMatters = [],
  initialTotal = 0,
  initialPage = 1,
  initialTotalPages = 1,
  initialLimit = DEFAULT_SEARCH_LIMIT,
  initialKind,
  initialStatus,
  initialCourtId,
  initialIncompleteData = false,
  initialIncludeArchived = false,
  initialIntent,
  initialError,
  courts = [],
  clients = [],
  sessionId,
}: MatterListClientProps) {
  const [query, setQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const appliedQueryRef = useRef('');
  const [selectedClient, setSelectedClient] = useState<ClientOption>();
  const selectedClientId = selectedClient?.id;
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [quickTab, setQuickTab] = useState<'all' | 'pinned' | 'consultations' | 'archived' | 'recent'>(() => {
    if (initialStatus === 'ARCHIVED' || initialIncludeArchived) return 'archived';
    if (initialKind === 'CONSULTATION') return 'consultations';
    return 'all';
  });
  const { pinnedMatterIds, togglePinMatter, recentMatters, showToast, isReducedMotion } = useDiwanPreferences();
  const quickTabUnderlineRef = useSlidingIndicator(quickTab, { duration: 220 });
  const [poppedPinId, setPoppedPinId] = useState<string | null>(null);
  const pinPopTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (pinPopTimerRef.current !== null) window.clearTimeout(pinPopTimerRef.current);
    };
  }, []);
  const handleTogglePin = (id: string, currentlyPinned: boolean) => {
    togglePinMatter(id);
    showToast(currentlyPinned ? 'تم إلغاء تثبيت الملف' : 'تم تثبيت الملف');
    setPoppedPinId(id);
    if (pinPopTimerRef.current !== null) window.clearTimeout(pinPopTimerRef.current);
    pinPopTimerRef.current = window.setTimeout(() => {
      pinPopTimerRef.current = null;
      setPoppedPinId(null);
    }, 220);
  };
  const [view, setView] = useState<MatterView>({
    kind: initialKind,
    status: initialStatus,
    courtId: initialCourtId,
    incompleteData: initialIncompleteData,
    includeArchived: initialIncludeArchived,
    page: initialPage,
    limit: initialLimit,
  });
  const { kind: selectedKind, status: selectedStatus, courtId: selectedCourtId, incompleteData, includeArchived, page } = view;
  const [totalPages, setTotalPages] = useState(initialTotalPages);
  const [matters, setMatters] = useState(initialMatters);
  const [totalCount, setTotalCount] = useState(initialTotal);
  const [pinnedResolved, setPinnedResolved] = useState<MatterListItemDTO[]>([]);
  const [pinnedLoading, setPinnedLoading] = useState(false);
  const [pinnedError, setPinnedError] = useState<string | null>(null);
  const [pinnedPage, setPinnedPage] = useState(1);
  const pinnedSeqRef = useRef(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [prevInitialProps, setPrevInitialProps] = useState({
    initialMatters,
    initialTotal,
    initialPage,
    initialTotalPages,
    initialLimit,
    initialKind,
    initialStatus,
    initialCourtId,
    initialIncompleteData,
    initialIncludeArchived,
    initialError,
  });
  if (
    prevInitialProps.initialMatters !== initialMatters ||
    prevInitialProps.initialTotal !== initialTotal ||
    prevInitialProps.initialPage !== initialPage ||
    prevInitialProps.initialTotalPages !== initialTotalPages ||
    prevInitialProps.initialLimit !== initialLimit ||
    prevInitialProps.initialKind !== initialKind ||
    prevInitialProps.initialStatus !== initialStatus ||
    prevInitialProps.initialCourtId !== initialCourtId ||
    prevInitialProps.initialIncompleteData !== initialIncompleteData ||
    prevInitialProps.initialIncludeArchived !== initialIncludeArchived ||
    prevInitialProps.initialError !== initialError
  ) {
    const serverFilterChanged =
      prevInitialProps.initialKind !== initialKind ||
      prevInitialProps.initialStatus !== initialStatus ||
      prevInitialProps.initialCourtId !== initialCourtId ||
      prevInitialProps.initialIncompleteData !== initialIncompleteData ||
      prevInitialProps.initialIncludeArchived !== initialIncludeArchived ||
      prevInitialProps.initialPage !== initialPage ||
      prevInitialProps.initialLimit !== initialLimit;
    const hasActiveClientFilters = Boolean(
      appliedQuery.trim() ||
        query.trim() ||
        selectedClientId ||
        view.kind !== initialKind ||
        view.status !== initialStatus ||
        view.courtId !== initialCourtId ||
        view.incompleteData !== initialIncompleteData ||
        view.includeArchived !== initialIncludeArchived ||
        view.page !== initialPage ||
        view.limit !== initialLimit
    );

    setPrevInitialProps({
      initialMatters,
      initialTotal,
      initialPage,
      initialTotalPages,
      initialLimit,
      initialKind,
      initialStatus,
      initialCourtId,
      initialIncompleteData,
      initialIncludeArchived,
      initialError,
    });
    if (serverFilterChanged || !hasActiveClientFilters) {
      if (serverFilterChanged) {
        setView({
          kind: initialKind,
          status: initialStatus,
          courtId: initialCourtId,
          incompleteData: initialIncompleteData,
          includeArchived: initialIncludeArchived,
          page: initialPage,
          limit: initialLimit,
        });
      }
      setMatters(initialMatters);
      setTotalCount(initialTotal);
      setTotalPages(initialTotalPages);
      setError(initialError ?? null);
    }
  }
  const requestGenRef = useRef(0);
  const cancelMatterSearch = useCallback(() => {
    requestGenRef.current++;
  }, []);

  const [clientsList, setClientsList] = useState(clients);
  const [isClientPickerOpen, setIsClientPickerOpen] = useState(false);
  const [clientPickerQuery, setClientPickerQuery] = useState('');
  const [isSearchingClients, setIsSearchingClients] = useState(false);
  const [clientSearchError, setClientSearchError] = useState<string | null>(null);
  const [clientPickerPage, setClientPickerPage] = useState(1);
  const [clientPickerTotalPages, setClientPickerTotalPages] = useState(1);
  const [clientPickerTotalCount, setClientPickerTotalCount] = useState(clients.length);
  const clientPickerRef = useRef<HTMLDivElement>(null);
  const clientPickerTrigger = useRef<HTMLButtonElement>(null);
  const clientPickerSearchInputRef = useRef<HTMLInputElement>(null);
  const searchClientsTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clientSearchGenRef = useRef(0);

  const clientSelectOptions = selectedClient && !clientsList.some(({ id }) => id === selectedClient.id)
    ? [selectedClient, ...clientsList]
    : clientsList;

  const cancelClientSearch = useCallback(() => {
    clearTimeout(searchClientsTimeoutRef.current);
    clientSearchGenRef.current++;
  }, []);

  const closeClientPicker = useCallback(() => {
    cancelClientSearch();
    setIsClientPickerOpen(false);
    setIsSearchingClients(false);
  }, [cancelClientSearch]);

  const dismissClientPicker = () => {
    closeClientPicker();
    clientPickerTrigger.current?.focus();
  };

  const hidePrivateResults = useCallback(() => {
    clearSearchSessionStore();
    cancelMatterSearch();
    appliedQueryRef.current = '';
    setAppliedQuery('');
    setQuery('');
    setSelectedClient(undefined);
    setClientsList([]);
    setClientPickerQuery('');
    setMatters([]);
    pinnedSeqRef.current += 1;
    setPinnedResolved([]);
    setPinnedError(null);
    setPinnedLoading(false);
    setPinnedPage(1);
    setTotalCount(0);
    setTotalPages(1);
    setIsLoading(false);
    closeClientPicker();
    window.dispatchEvent(new Event('lawoffice:recheck-session'));
  }, [cancelMatterSearch, closeClientPicker]);

  const fetchClientOptions = useCallback(async (text: string, page: number, includeArchived: boolean) => {
    const request = ++clientSearchGenRef.current;
    setIsSearchingClients(true);
    setClientSearchError(null);
    try {
      const res = await searchMatterClientsAction({
        query: text.trim() || undefined,
        includeArchived,
        page,
        limit: 10,
      });
      if (request !== clientSearchGenRef.current) return;
      if (res.success) {
        setClientsList(res.data.clients);
        setClientPickerPage(res.data.page);
        setClientPickerTotalPages(res.data.totalPages);
        setClientPickerTotalCount(res.data.total);
      } else {
        if (isAuthRecoveryCode(res.code) || res.code === 'FORBIDDEN') hidePrivateResults();
        setClientSearchError(res.error || 'تعذر البحث في الموكلين.');
      }
    } catch {
      if (request === clientSearchGenRef.current) setClientSearchError('حدث خطأ أثناء البحث في الموكلين.');
    } finally {
      if (request === clientSearchGenRef.current) setIsSearchingClients(false);
    }
  }, [hidePrivateResults]);

  const handleClientPickerQueryChange = (text: string) => {
    setClientPickerQuery(text);
    cancelClientSearch();
    setClientsList([]);
    setClientPickerTotalPages(1);
    setIsSearchingClients(true);
    searchClientsTimeoutRef.current = setTimeout(
      () => fetchClientOptions(text, 1, includesArchivedClients(view)),
      300,
    );
  };

  useEffect(() => {
    if (!isClientPickerOpen) return;
    const frameId = requestAnimationFrame(() => {
      clientPickerSearchInputRef.current?.focus();
    });
    const handleClickOutside = (event: MouseEvent) => {
      if (clientPickerRef.current && !clientPickerRef.current.contains(event.target as Node)) {
        closeClientPicker();
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      cancelAnimationFrame(frameId);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [closeClientPicker, isClientPickerOpen]);

  const syncHistory = useCallback((text: string, filters: MatterView, client?: ClientOption) => {
    const params = new URLSearchParams();
    if (filters.kind) params.set('kind', filters.kind);
    if (filters.status) params.set('status', filters.status);
    if (filters.courtId) params.set('courtId', filters.courtId);
    if (filters.incompleteData) params.set('incompleteData', 'true');
    if (filters.includeArchived) params.set('includeArchived', 'true');
    if (filters.page > 1) params.set('page', String(filters.page));
    if (filters.limit !== DEFAULT_SEARCH_LIMIT) params.set('limit', String(filters.limit));
    writeSearchHistory(sessionId, { query: text, client }, params);
  }, [sessionId]);

  const fetchMatters = useCallback(async (text: string, filters: MatterView, client?: ClientOption) => {
    const request = ++requestGenRef.current;
    setView(filters);
    setIsLoading(true);
    setError(null);
    try {
      const res = await searchMattersAction({ ...filters, query: text.trim() || undefined, clientId: client?.id });
      if (request !== requestGenRef.current) return;
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) || res.code === 'FORBIDDEN') hidePrivateResults();
        setError(res.error || 'تعذر تحميل ملفات القضايا.');
        return;
      }
      const resolved = { ...filters, page: res.data.page ?? filters.page };
      setView(resolved);
      setMatters(res.data.matters);
      setTotalCount(res.data.total);
      setTotalPages(res.data.totalPages ?? 1);
      syncHistory(text, resolved, client);
    } catch {
      if (request === requestGenRef.current) setError('حدث خطأ في الاتصال أثناء تحميل ملفات القضايا.');
    } finally {
      if (request === requestGenRef.current) setIsLoading(false);
    }
  }, [hidePrivateResults, syncHistory]);

  useEffect(() => {
    bindSearchSession(sessionId);
    const restore = (filters: MatterView) => {
      const saved = readSearchHistory(sessionId);
      const nextQuery = saved?.query ?? '';
      appliedQueryRef.current = nextQuery;
      setAppliedQuery(nextQuery);
      setQuery(nextQuery);
      setSelectedClient(saved?.client);
      void fetchMatters(nextQuery, filters, saved?.client);
    };
    const initial = {
      kind: initialKind,
      status: initialStatus,
      courtId: initialCourtId,
      incompleteData: initialIncompleteData,
      includeArchived: initialIncludeArchived,
      page: initialPage,
      limit: initialLimit,
    };
    const onHistory = () => {
      if (window.location.pathname !== '/matters') return;
      const params = new URLSearchParams(window.location.search);
      const filters = matterSearchFilters((name) => readParam(params, name));
      closeClientPicker();
      setClientsList([]);
      void fetchClientOptions('', 1, includesArchivedClients(filters));
      restore(filters);
    };
    // Back navigation can reuse an earlier render's server props.
    const saved = readSearchHistory(sessionId);
    const currentParams = new URLSearchParams(window.location.search);
    const urlFilters = matterSearchFilters((name) => readParam(currentParams, name));
    const matchesInitial =
      saved?.query === '' &&
      !saved?.client &&
      urlFilters.kind === initial.kind &&
      urlFilters.status === initial.status &&
      urlFilters.courtId === initial.courtId &&
      urlFilters.incompleteData === initial.incompleteData &&
      urlFilters.includeArchived === initial.includeArchived &&
      urlFilters.page === initial.page &&
      urlFilters.limit === initial.limit;
    const hasSavedHistory = Boolean(saved?.query?.trim() || saved?.client);
    const firstRestore =
      (saved && !matchesInitial) || hasSavedHistory
        ? setTimeout(onHistory, 0)
        : undefined;
    if (!saved) syncHistory('', initial);
    window.addEventListener('popstate', onHistory);
    return () => {
      clearTimeout(firstRestore);
      cancelClientSearch();
      cancelMatterSearch();
      window.removeEventListener('popstate', onHistory);
    };
  }, [cancelClientSearch, cancelMatterSearch, closeClientPicker, fetchClientOptions, fetchMatters, initialCourtId, initialIncludeArchived,
    initialIncompleteData, initialKind, initialLimit, initialPage, initialStatus, sessionId, syncHistory]);

  const handleSearchSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    appliedQueryRef.current = query;
    setAppliedQuery(query);
    void fetchMatters(query, { ...view, page: 1 }, selectedClient);
  };

  const applyFilters = (filters: MatterView) => {
    const previousScope = includesArchivedClients(view);
    const nextScope = includesArchivedClients(filters);
    let client = selectedClient;
    if (previousScope !== nextScope) {
      closeClientPicker();
      setClientsList([]);
      if (!nextScope) {
        client = undefined;
        setSelectedClient(undefined);
      }
      void fetchClientOptions('', 1, nextScope);
    }
    void fetchMatters(appliedQueryRef.current, { ...filters, page: 1 }, client);
  };

  const handleKindChange = (kind?: MatterKind) => applyFilters({ ...view, kind });
  const handleStatusChange = (status?: MatterStatus) => applyFilters({ ...view, status });
  const handleCourtChange = (courtId?: string) => applyFilters({ ...view, courtId });
  const handleIncompleteDataChange = (incompleteData: boolean) => applyFilters({ ...view, incompleteData });
  const handleIncludeArchivedChange = (includeArchived: boolean) => applyFilters({ ...view, includeArchived });

  const handleClientChange = (client?: ClientOption) => {
    setSelectedClient(client);
    void fetchMatters(appliedQueryRef.current, { ...view, page: 1 }, client);
  };

  const handleClearFilters = () => {
    appliedQueryRef.current = '';
    setAppliedQuery('');
    setQuery('');
    setSelectedClient(undefined);
    closeClientPicker();
    setClientsList(clients);
    void fetchClientOptions('', 1, false);
    void fetchMatters('', { ...matterSearchFilters(() => undefined), limit: view.limit });
  };

  const fetchPinnedMatters = useCallback(async (isActive?: () => boolean) => {
    const ids = Array.from(pinnedMatterIds);
    const seq = ++pinnedSeqRef.current;
    const isCancelled = () => (isActive ? !isActive() : false) || seq !== pinnedSeqRef.current;
    if (ids.length === 0) {
      if (isCancelled()) return;
      setPinnedResolved([]);
      setPinnedError(null);
      setPinnedLoading(false);
      return;
    }
    setPinnedLoading(true);
    setPinnedError(null);
    try {
      const outcome = await resolvePinnedMattersInBatches(ids, getPinnedMattersAction, {
        isCancelled,
      });
      if (isCancelled() || outcome.status === 'cancelled') return;
      if (outcome.status === 'auth_error') {
        hidePrivateResults();
        return;
      }
      if (outcome.status === 'error') {
        setPinnedResolved([]);
        setPinnedError(outcome.error || 'تعذر تحميل الملفات المثبّتة من الخادم.');
        return;
      }
      setPinnedResolved(outcome.items);
    } catch {
      if (isCancelled()) return;
      setPinnedResolved([]);
      setPinnedError('حدث خطأ في الاتصال أثناء تحميل الملفات المثبّتة.');
    } finally {
      if (!isCancelled()) {
        setPinnedLoading(false);
      }
    }
  }, [pinnedMatterIds, hidePrivateResults]);

  useEffect(() => {
    if (quickTab !== 'pinned') return;
    let active = true;
    queueMicrotask(() => {
      if (active) void fetchPinnedMatters(() => active);
    });
    return () => {
      active = false;
      pinnedSeqRef.current += 1;
    };
  }, [quickTab, fetchPinnedMatters]);

  const handlePageChange = (nextPage: number) => {
    if (quickTab === 'pinned') {
      setPinnedPage(nextPage);
      return;
    }
    void fetchMatters(appliedQueryRef.current, { ...view, page: nextPage }, selectedClient);
  };

  const filteredPinnedMatters = pinnedResolved.filter((m) => {
    if (!pinnedMatterIds.has(m.id)) return false;
    const isArchived = m.status === 'ARCHIVED' || Boolean(m.archivedAt);
    if (!includeArchived && selectedStatus !== 'ARCHIVED' && isArchived) return false;
    if (selectedKind && m.kind !== selectedKind) return false;
    if (selectedStatus && m.status !== selectedStatus) return false;
    if (incompleteData && m.paperLocationName) return false;
    const q = appliedQuery.trim().toLowerCase();
    if (q) {
      const match =
        m.title.toLowerCase().includes(q) ||
        m.fileCode.toLowerCase().includes(q) ||
        (m.primaryClientName ?? '').toLowerCase().includes(q);
      if (!match) return false;
    }
    return true;
  });
  const pinnedTotalPages = Math.max(1, Math.ceil(filteredPinnedMatters.length / view.limit));
  const safePinnedPage = Math.min(pinnedPage, pinnedTotalPages);
  const displayedMatters =
    quickTab === 'pinned'
      ? filteredPinnedMatters.slice((safePinnedPage - 1) * view.limit, safePinnedPage * view.limit)
      : matters;
  const effectiveIsLoading = quickTab === 'pinned' ? pinnedLoading : isLoading;
  const effectiveError = quickTab === 'pinned' ? pinnedError : error;
  const effectivePage = quickTab === 'pinned' ? safePinnedPage : page;
  const effectiveTotalPages = quickTab === 'pinned' ? pinnedTotalPages : totalPages;

  const hasActiveFilters = Boolean(
    query.trim() ||
      selectedKind ||
      selectedStatus ||
      selectedCourtId ||
      selectedClientId ||
      incompleteData ||
      includeArchived
  );

  return (
    <div className="space-y-3 sm:space-y-5">
      {/* Header & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-4 pb-2 sm:pb-3 border-b border-[#DFE6DF]">
        <div className="space-y-0.5 sm:space-y-1">
          <h1 className="text-[1.67rem] max-[739px]:text-[1.32rem] font-bold text-[#162E2A] tracking-tight">
            ملفات القضايا
          </h1>
          <p className="hidden sm:block text-[0.88rem] text-[#586E68] leading-relaxed">
            تنظيم ومتابعة ملفات القضايا الداخلية، القيود بالمحاكم، الأطراف، وسندات الوكالة.
          </p>
        </div>

        <Link
          href="/matters/new"
          data-testid="new-matter-button"
          className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-[#15594B] hover:bg-[#0D473B] text-white text-sm font-semibold rounded-[10px] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] focus-visible:ring-offset-2 min-h-[44px]"
        >
          <span>فتح ملف جديد</span>
        </Link>
      </div>

      {/* Hearing Scheduling Intent Banner (R04) */}
      {initialIntent === 'hearing' && (
        <div
          role="status"
          data-testid="matters-hearing-intent-banner"
          className="rounded-[12px] border border-[#15594B]/30 bg-[#E9F3ED] px-4 py-3 text-sm text-[#162E2A] flex flex-wrap items-center justify-between gap-2"
        >
          <p className="font-semibold">
            اختر ملف القضية المطلوب ثم اضغط «جدولة جلسة» لفتح نافذة جدولة الجلسة مباشرة داخل الملف.
          </p>
          <Link
            href="/matters"
            className="text-xs font-bold text-[#15594B] hover:underline min-h-[44px] inline-flex items-center"
          >
            إخفاء التوجيه
          </Link>
        </div>
      )}

      {/* Diwan 2.0 Quick View Tabs */}
      <div className="flex items-center gap-1 min-[1031px]:gap-2.5 border-b border-[#D6DFD8] overflow-x-auto print:hidden" role="tablist" aria-label="عرض سريع لملفات القضايا">
        {(
          [
            { id: 'all', label: 'النشطة', testId: 'matters-quick-tab-active' },
            { id: 'pinned', label: `المثبّتة (${pinnedMatterIds.size})`, testId: 'matters-quick-tab-pinned' },
            { id: 'consultations', label: 'استشارات', testId: 'matters-quick-tab-consultations' },
            { id: 'archived', label: 'الأرشيف', testId: 'matters-quick-tab-archived' },
            { id: 'recent', label: `آخر زيارة (${recentMatters.length})`, testId: 'matters-quick-tab-recent' },
          ] as const
        ).map((tab) => {
          const isSelected = quickTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              data-testid={tab.testId}
              onClick={() => {
                setQuickTab(tab.id);
                if (tab.id === 'all') {
                  handleStatusChange(undefined);
                  if (selectedKind === 'CONSULTATION') handleKindChange(undefined);
                } else if (tab.id === 'consultations') {
                  handleKindChange('CONSULTATION');
                } else if (tab.id === 'archived') {
                  handleStatusChange('ARCHIVED');
                }
              }}
              className={`relative flex-none whitespace-nowrap px-3 pt-1.5 pb-2.5 min-h-[44px] text-[0.9rem] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] ${
                isSelected ? 'text-[#15594B] font-bold' : 'text-[#586E68] hover:text-[#15594B] font-medium'
              }`}
            >
              {tab.label}
              {isSelected && (
                <span
                  ref={quickTabUnderlineRef}
                  aria-hidden="true"
                  className="absolute bottom-0 inset-x-0 h-[3px] rounded-[2px] bg-[#15594B]"
                />
              )}
            </button>
          );
        })}
      </div>

      {quickTab === 'recent' ? (
        <section className="bg-white border border-[#DFE6DF] rounded-[16px] p-5 diwan-appear" data-testid="matters-recent-panel">
          {recentMatters.length === 0 ? (
            <div className="py-8 text-center text-sm text-[#586E68]">
              لا توجد ملفات تمت زيارتها خلال جلستك الحالية بعد.
            </div>
          ) : (
            <div className="divide-y divide-[#E8EDE8]">
              {recentMatters.map((rm) => {
                const pinned = pinnedMatterIds.has(rm.id);
                return (
                  <div key={rm.id} className="flex items-center gap-3 py-3 min-h-[60px]">
                    <button
                      type="button"
                      aria-label={pinned ? `إلغاء تثبيت ${rm.title}` : `تثبيت ${rm.title}`}
                      aria-pressed={pinned}
                      onClick={() => handleTogglePin(rm.id, pinned)}
                      className={`w-11 h-11 min-w-[44px] min-h-[44px] rounded-[10px] inline-flex items-center justify-center diwan-pressable ${
                        pinned ? 'text-[#A67124] bg-[#FFF1DA]/60' : 'text-[#8EA39B] hover:bg-[#F5F6F2]'
                      }`}
                    >
                      <IconStar
                        className={`w-[18px] h-[18px] ${poppedPinId === rm.id && !isReducedMotion ? 'diwan-pin-pop' : ''}`}
                        filled={pinned}
                      />
                    </button>
                    <Link href={`/matters/${rm.id}`} className="flex-1 min-w-0">
                      <div className="font-semibold text-[0.94rem] text-[#162E2A] hover:text-[#15594B] truncate">
                        {rm.title}
                      </div>
                      <div className="text-[0.82rem] text-[#586E68] truncate">
                        {rm.clientName} • <bdi dir="ltr">{rm.fileCode}</bdi>
                      </div>
                    </Link>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {quickTab === 'pinned' && pinnedMatterIds.size === 0 ? (
        <section className="bg-white border border-[#DFE6DF] rounded-[16px] p-8 text-center text-sm text-[#586E68] space-y-2 diwan-appear" data-testid="matters-pinned-empty">
          <IconStar className="w-7 h-7 mx-auto text-[#A3BFB5]" />
          <p className="font-semibold text-[#162E2A]">لا توجد ملفات مثبّتة في جلستك الحالية</p>
          <p>ثبّت ملفًا عن طريق النجمة بجانب اسمه للوصول السريع.</p>
        </section>
      ) : null}

      {/* Search and Filters Bar */}
      <div className="bg-white rounded-[16px] border border-[#DFE6DF] p-3.5 sm:p-4 space-y-3 print:hidden min-w-0 max-w-full">
        <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row gap-2.5 sm:gap-3 min-w-0">
          <div className="relative flex-1 min-w-0">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="ابحث بالعنوان أو كود الملف (مثال: 2026/0001)..."
              aria-label="البحث في ملفات القضايا"
              data-testid="matters-search-input"
              className="w-full px-3 py-2 text-base sm:text-sm bg-white border border-[#74877E] rounded-[9px] text-[#182E2A] placeholder-[#586B65] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-transparent min-h-[44px]"
            />
          </div>

          <div className="flex flex-wrap gap-2 shrink-0">
            <button
              type="submit"
              data-testid="matters-search-submit"
              className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-medium rounded-[9px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2 min-h-[45px]"
            >
              بحث
            </button>
            {hasActiveFilters && (
              <button
                type="button"
                data-testid="matters-clear-filters"
                onClick={handleClearFilters}
                className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-medium rounded-[9px] border border-[#E1E5DF] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                مسح
              </button>
            )}
          </div>
        </form>

        {/* Always-visible count + mobile filter disclosure toggle (V03) */}
        {(() => {
          const activeFilterLabels: string[] = [];
          if (selectedKind) activeFilterLabels.push(`النوع: ${MATTER_KIND_LABELS[selectedKind]}`);
          if (selectedStatus) activeFilterLabels.push(`الحالة: ${MATTER_STATUS_LABELS[selectedStatus]}`);
          if (includeArchived) activeFilterLabels.push('تضمين المؤرشفة');
          if (selectedCourtId) {
            const courtName = courts.find((c) => c.id === selectedCourtId)?.name ?? selectedCourtId;
            activeFilterLabels.push(`المحكمة: ${courtName}`);
          }
          if (selectedClientId) {
            activeFilterLabels.push(`الموكل: ${selectedClient?.name ?? selectedClientId}`);
          }
          if (incompleteData) activeFilterLabels.push('بيانات غير مكتملة');

          return (
            <div className="space-y-2 pt-2 border-t border-[#E8F2ED] min-w-0 max-w-full">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <button
                  type="button"
                  data-testid="toggle-advanced-filters"
                  aria-expanded={mobileFiltersOpen}
                  aria-controls="matters-advanced-filters"
                  onClick={() => setMobileFiltersOpen((prev) => !prev)}
                  className="sm:hidden inline-flex items-center gap-2 px-3 py-2 rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span>{mobileFiltersOpen ? 'إخفاء الفلاتر' : 'الفلاتر المتقدمة'}</span>
                  {activeFilterLabels.length > 0 && (
                    <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-[#15594B] text-white">
                      <bdi dir="ltr">{activeFilterLabels.length}</bdi>
                    </span>
                  )}
                </button>

                <div role="status" aria-live="polite" className="text-xs sm:text-sm font-medium text-[#586B65]" data-testid="matters-total-count">
                  {quickTab === 'pinned' ? (
                    pinnedLoading ? (
                      'جارٍ حساب الملفات المثبّتة...'
                    ) : pinnedError ? (
                      'تعذر تحميل إجمالي الملفات المثبّتة'
                    ) : (
                      <>
                        إجمالي الملفات: <span className="font-bold text-[#182E2A]">{filteredPinnedMatters.length}</span>
                      </>
                    )
                  ) : (
                    <>
                      إجمالي الملفات: <span className="font-bold text-[#182E2A]">{totalCount}</span>
                    </>
                  )}
                </div>
              </div>

              {activeFilterLabels.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full" data-testid="matters-active-filters-summary">
                  {activeFilterLabels.map((lbl, idx) => (
                    <span
                      key={idx}
                      className="px-2.5 py-1 rounded-[9px] bg-[#E8F2ED] border border-[#206452]/20 text-[#15594B] text-xs font-semibold max-w-full [overflow-wrap:anywhere]"
                    >
                      {lbl}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* Advanced Filters (collapsed on < 640px by default, always visible on >= 640px) */}
        <DiwanDisclosure
          open={mobileFiltersOpen}
          id="matters-advanced-filters"
          alwaysVisibleQuery="(min-width: 640px)"
          alwaysVisibleClass="sm:block"
          className="space-y-3 pt-2 border-t border-[#E8F2ED] min-w-0 max-w-full"
        >
        {/* Filter Pills */}
        <div className="flex flex-wrap items-center justify-between gap-3 min-w-0 max-w-full">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0" role="group" aria-label="تصفية حسب طبيعة الملف">
            <span className="text-xs font-semibold text-[#586B65] me-1">النوع:</span>
            <button
              type="button"
              data-testid="filter-kind-all"
              onClick={() => handleKindChange(undefined)}
              aria-pressed={selectedKind === undefined}
              className={`px-3 py-1.5 text-xs font-medium rounded-[9px] min-h-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                selectedKind === undefined
                  ? 'bg-[#15594B] text-white shadow-xs'
                  : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
              }`}
            >
              الكل
            </button>
            {(['LITIGATION', 'CONSULTATION', 'CONTRACT', 'OTHER'] as MatterKind[]).map((kind) => (
              <button
                key={kind}
                type="button"
                data-testid={`filter-kind-${kind.toLowerCase()}`}
                onClick={() => handleKindChange(kind)}
                aria-pressed={selectedKind === kind}
                className={`px-3 py-1.5 text-xs font-medium rounded-[9px] min-h-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                  selectedKind === kind
                    ? 'bg-[#15594B] text-white shadow-xs'
                    : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
                }`}
              >
                {MATTER_KIND_LABELS[kind]}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 min-w-0" role="group" aria-label="تصفية حسب الحالة">
            <span className="text-xs font-semibold text-[#586B65] me-1">الحالة:</span>
            <button
              type="button"
              data-testid="filter-status-all"
              onClick={() => handleStatusChange(undefined)}
              aria-pressed={selectedStatus === undefined}
              className={`px-2.5 py-1 text-xs font-medium rounded-[9px] min-h-[44px] min-w-[44px] transition-colors focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 ${
                selectedStatus === undefined
                  ? 'bg-[#15594B] text-white'
                  : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
              }`}
            >
              الكل
            </button>
            {(['ACTIVE', 'DRAFT', 'ON_HOLD', 'CLOSED', 'ARCHIVED'] as MatterStatus[]).map((st) => (
              <button
                key={st}
                type="button"
                data-testid={`filter-status-${st.toLowerCase()}`}
                onClick={() => handleStatusChange(st)}
                aria-pressed={selectedStatus === st}
                className={`px-2.5 py-1 text-xs font-medium rounded-[9px] min-h-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                  selectedStatus === st
                    ? 'bg-[#15594B] text-white'
                    : 'bg-[#F7F8F5] text-[#182E2A] hover:bg-[#E8F2ED]'
                }`}
              >
                {MATTER_STATUS_LABELS[st]}
              </button>
            ))}
          </div>

          {/* Include Archived Toggle */}
          <div className="flex items-center gap-2 min-w-0">
            <label className="inline-flex flex-wrap items-center gap-2 cursor-pointer select-none text-xs font-medium text-[#182E2A] py-1 px-2 rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px]">
              <input
                type="checkbox"
                data-testid="include-archived-checkbox"
                checked={includeArchived}
                onChange={(e) => handleIncludeArchivedChange(e.target.checked)}
                className="w-4 h-4 rounded text-[#15594B] focus:ring-[#15594B] border-[#74877E]"
              />
              <span>تضمين الملفات المؤرشفة</span>
            </label>
          </div>
        </div>

        {/* Extended Filters: Court, Client, Incomplete Data */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E8F2ED] min-w-0 max-w-full">
          <div className="flex flex-wrap items-center gap-3 min-w-0 max-w-full w-full sm:w-auto">
            {/* Court Filter */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 min-w-0 max-w-full w-full sm:w-auto">
              <label htmlFor="filter-court" className="text-xs font-semibold text-[#586B65] shrink-0">المحكمة:</label>
              <select
                id="filter-court"
                data-testid="filter-court-select"
                value={selectedCourtId || ''}
                onChange={(e) => handleCourtChange(e.target.value || undefined)}
                className="w-full min-w-0 max-w-full sm:max-w-[260px] text-base sm:text-xs py-1.5 px-2.5 border border-[#74877E] rounded-[9px] bg-white text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              >
                <option value="">كل المحاكم</option>
                {courts.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>

            {/* Client Filter */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 relative min-w-0 max-w-full w-full sm:w-auto" ref={clientPickerRef}>
              <label htmlFor="filter-client" className="text-xs font-semibold text-[#586B65] shrink-0">الموكل:</label>
              <div className="flex items-center gap-1.5 min-w-0 max-w-full w-full sm:w-auto">
                <select
                  id="filter-client"
                  data-testid="filter-client-select"
                  value={selectedClientId || ''}
                  onChange={(e) => handleClientChange(clientSelectOptions.find(({ id }) => id === e.target.value))}
                  className="flex-1 w-full min-w-0 max-w-full sm:max-w-[260px] text-base sm:text-xs py-1.5 px-2.5 border border-[#74877E] rounded-[9px] bg-white text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                >
                  <option value="">كل الموكلين</option>
                  {clientSelectOptions.map((cl) => (
                    <option key={cl.id} value={cl.id}>{cl.name}</option>
                  ))}
                </select>

                <button
                  type="button"
                  data-testid="open-client-picker-button"
                  ref={clientPickerTrigger}
                  aria-expanded={isClientPickerOpen}
                  aria-controls={isClientPickerOpen ? 'matter-client-picker' : undefined}
                  onClick={() => {
                    if (isClientPickerOpen) {
                      closeClientPicker();
                    } else {
                      setIsClientPickerOpen(true);
                      void fetchClientOptions(clientPickerQuery, 1, includesArchivedClients(view));
                    }
                  }}
                  className="shrink-0 px-3 py-1.5 text-xs bg-[#F7F8F5] hover:bg-[#E8F2ED] border border-[#E1E5DF] rounded-[9px] text-[#15594B] font-medium min-h-[44px] min-w-[44px] transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                  title="بحث موسع في الموكلين"
                >
                  بحث
                </button>
              </div>

              {isClientPickerOpen && (
                <div
                  id="matter-client-picker"
                  role="region"
                  aria-label="اختيار موكل"
                  data-testid="client-picker-popover"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      dismissClientPicker();
                    }
                  }}
                  className="absolute top-full mt-1.5 start-0 z-30 w-72 max-w-[calc(100vw-2rem)] bg-white border border-[#E1E5DF] rounded-[9px] shadow-lg p-3 space-y-2 text-xs diwan-popover-in"
                >
                  <div className="flex items-center justify-between pb-1 border-b border-[#E8F2ED]">
                    <span className="font-semibold text-[#182E2A]">اختيار موكل</span>
                    <button
                      type="button"
                      data-testid="close-client-picker-button"
                      aria-label="إغلاق اختيار الموكل"
                      onClick={dismissClientPicker}
                      className="text-[#586B65] hover:text-[#182E2A] text-sm p-1 min-h-[44px] min-w-[44px] flex items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      ✕
                    </button>
                  </div>

                  <input
                    ref={clientPickerSearchInputRef}
                    type="search"
                    data-testid="filter-client-search-input"
                    aria-label="ابحث عن موكل بالاسم أو الهاتف"
                    value={clientPickerQuery}
                    onChange={(e) => handleClientPickerQueryChange(e.target.value)}
                    placeholder="ابحث بالاسم أو الهاتف..."
                    className="w-full px-2.5 py-1.5 border border-[#E1E5DF] rounded-[9px] text-base sm:text-xs text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-1 focus:ring-[#15594B]"
                  />

                  {isSearchingClients ? (
                    <div role="status" className="py-3 text-center text-[#586B65]" data-testid="client-picker-loading">
                      جارٍ البحث في الموكلين...
                    </div>
                  ) : clientSearchError ? (
                    <div role="alert" className="py-2 text-center text-[#B3261E]" data-testid="client-picker-error">
                      {clientSearchError}
                    </div>
                  ) : clientsList.length === 0 ? (
                    <div role="status" className="py-3 text-center text-[#586B65]">لا يوجد موكلين مطابقين</div>
                  ) : (
                    <div className="max-h-48 overflow-y-auto divide-y divide-[#E8F2ED] border border-[#E8F2ED] rounded-[9px]">
                      <button
                        type="button"
                        data-testid="filter-client-option-all"
                        onClick={() => {
                          handleClientChange(undefined);
                          dismissClientPicker();
                        }}
                        className="w-full text-right px-2.5 py-1.5 hover:bg-[#F7F8F5] text-[#182E2A] font-medium flex items-center min-h-[44px]"
                      >
                        كل الموكلين
                      </button>
                      {clientsList.map((cl) => (
                        <button
                          key={cl.id}
                          type="button"
                          data-testid={`filter-client-option-${cl.id}`}
                          onClick={() => {
                            handleClientChange(cl);
                            dismissClientPicker();
                          }}
                          className={`w-full text-right px-2.5 py-1.5 hover:bg-[#F7F8F5] flex items-center min-h-[44px] transition-colors ${
                            selectedClientId === cl.id ? 'bg-[#E8F2ED] font-bold text-[#15594B]' : 'text-[#182E2A]'
                          }`}
                        >
                          {cl.name}
                        </button>
                      ))}
                    </div>
                  )}

                  {clientPickerTotalPages > 1 && (
                    <div className="flex items-center justify-between pt-1 border-t border-[#E8F2ED] text-[11px] text-[#586B65]">
                      <span data-testid="filter-client-picker-page-info">
                        صفحة {clientPickerPage} من {clientPickerTotalPages} ({clientPickerTotalCount} موكل)
                      </span>
                      <div className="flex gap-1">
                        <button
                          type="button"
                          data-testid="filter-client-picker-prev"
                          disabled={clientPickerPage <= 1}
                          onClick={() => {
                            const p = clientPickerPage - 1;
                            void fetchClientOptions(clientPickerQuery, p, includesArchivedClients(view));
                          }}
                          className="px-2.5 py-1 border border-[#E1E5DF] rounded disabled:opacity-40 min-h-[44px] min-w-[44px]"
                        >
                          السابق
                        </button>
                        <button
                          type="button"
                          data-testid="filter-client-picker-next"
                          disabled={clientPickerPage >= clientPickerTotalPages}
                          onClick={() => {
                            const p = clientPickerPage + 1;
                            void fetchClientOptions(clientPickerQuery, p, includesArchivedClients(view));
                          }}
                          className="px-2.5 py-1 border border-[#E1E5DF] rounded disabled:opacity-40 min-h-[44px] min-w-[44px]"
                        >
                          التالي
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Incomplete Data Toggle */}
            <label className="inline-flex flex-wrap items-center gap-2 cursor-pointer select-none text-xs font-medium text-[#182E2A] py-1 px-2 rounded-[9px] hover:bg-[#F7F8F5] min-h-[44px] min-w-0 max-w-full">
              <input
                type="checkbox"
                data-testid="incomplete-data-checkbox"
                checked={incompleteData}
                onChange={(e) => handleIncompleteDataChange(e.target.checked)}
                className="w-4 h-4 rounded text-[#15594B] focus:ring-[#15594B] border-[#74877E]"
              />
              <span>بيانات غير مكتملة</span>
            </label>
          </div>
        </div>
        </DiwanDisclosure>
      </div>

      {/* Content Area */}
      {quickTab === 'recent' ? null : effectiveIsLoading ? (
        <LoadingIndicator label={quickTab === 'pinned' ? 'جارٍ تحميل الملفات المثبّتة...' : 'جارٍ تحميل ملفات القضايا...'} />
      ) : effectiveError ? (
        <ErrorContainer
          title="تعذر تحميل ملفات القضايا"
          message={effectiveError}
          onRetry={() => {
            if (quickTab === 'pinned') {
              void fetchPinnedMatters();
              return;
            }
            appliedQueryRef.current = query;
            setAppliedQuery(query);
            return fetchMatters(query, view, selectedClient);
          }}
          headingLevel="h2"
        />
      ) : displayedMatters.length === 0 ? (
        quickTab === 'pinned' && pinnedMatterIds.size === 0 ? null : hasActiveFilters ? (
          <EmptyStateContainer
            testId="empty-search-container"
            icon=""
            title="لم يتم العثور على نتائج"
            description="لا توجد ملفات مطابقة لمعايير البحث الحالية."
            action={
              <button
                type="button"
                onClick={handleClearFilters}
                className="px-4 py-2 bg-[#15594B] text-white text-sm font-medium rounded-[9px] min-h-[44px]"
              >
                مسح الفلاتر وعرض الكل
              </button>
            }
          />
        ) : (
          <EmptyStateContainer
            testId="empty-state-container"
            title="لا توجد ملفات قضايا مسجلة حتى الآن"
            description="ابدأ بفتح أول ملف قضية أو استشارة في المكتب لتنظيم الجلسات والمستندات."
            action={
              <Link
                href="/matters/new"
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#15594B] text-white text-sm font-medium rounded-[9px] min-h-[44px]"
              >
                <span>فتح ملف قضية جديد</span>
              </Link>
            }
          />
        )
      ) : (
        <div className="space-y-4">
          {/* Desktop Table View */}
          <div className="hidden md:block bg-white rounded-[16px] border border-[#DFE6DF] overflow-hidden">
            <div className="overflow-x-auto">
              <table
                data-testid="matters-table"
                className="w-full text-right text-sm text-[#162E2A] border-collapse"
              >
                <thead className="bg-[#F5F6F2] text-xs font-semibold text-[#586E68] border-b border-[#DFE6DF]">
                  <tr>
                    <th scope="col" className="px-2 py-3 w-12 text-center"><span className="sr-only">تثبيت</span></th>
                    <th scope="col" className="px-4 py-3">كود الملف</th>
                    <th scope="col" className="px-4 py-3">عنوان الملف</th>
                    <th scope="col" className="px-4 py-3">النوع والتخصص</th>
                    <th scope="col" className="px-4 py-3">الموكل الأساسي</th>
                    <th scope="col" className="px-4 py-3">الحالة</th>
                    <th scope="col" className="px-4 py-3">الحفظ الورقي</th>
                    <th scope="col" className="px-4 py-3">تاريخ الفتح</th>
                    <th scope="col" className="px-4 py-3 text-center">الإجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E8EDE8]">
                  {displayedMatters.map((matter) => {
                    const primaryClient = matter.primaryClientName;
                    const otherClientCount = Math.max(0, matter.clientCount - 1);
                    const isPinned = pinnedMatterIds.has(matter.id);

                    return (
                      <tr
                        key={matter.id}
                        data-testid={`matter-row-${matter.id}`}
                        className="hover:bg-[#F5F9F6] transition-colors"
                      >
                        <td className="px-2 py-3 text-center">
                          <button
                            type="button"
                            data-testid={`matter-pin-${matter.id}`}
                            aria-label={isPinned ? `إلغاء تثبيت ${matter.title}` : `تثبيت ${matter.title}`}
                            aria-pressed={isPinned}
                            onClick={() => handleTogglePin(matter.id, isPinned)}
                            className={`w-11 h-11 min-w-[44px] min-h-[44px] rounded-[9px] inline-flex items-center justify-center diwan-pressable ${
                              isPinned
                                ? 'text-[#A67124] bg-[#FFF1DA]/70'
                                : 'text-[#8EA39B] hover:bg-[#F5F6F2] hover:text-[#15594B]'
                            }`}
                          >
                            <IconStar
                              className={`w-4 h-4 ${poppedPinId === matter.id && !isReducedMotion ? 'diwan-pin-pop' : ''}`}
                              filled={isPinned}
                            />
                          </button>
                        </td>
                        <td className="px-4 py-3 font-semibold">
                          <bdi dir="ltr" className="font-mono text-xs text-[#15594B] bg-slate-50 px-2 py-0.5 rounded border border-slate-200 inline-block">
                            {matter.fileCode}
                          </bdi>
                        </td>
                        <td className="px-4 py-3 font-semibold text-[#182E2A] max-w-xs">
                          <div className="flex flex-col items-start gap-1">
                            <Link
                              href={`/matters/${matter.id}`}
                              title={matter.title}
                              className="truncate max-w-full block hover:text-[#15594B] hover:underline focus:outline-none focus:ring-1 focus:ring-[#15594B] rounded"
                            >
                              {matter.title}
                            </Link>
                            {(matter.verificationStatus === 'UNREVIEWED' ||
                              matter.verificationStatus === 'DISPUTED') && (
                              <span
                                data-testid="matter-verification-badge"
                                className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-semibold border ${
                                  matter.verificationStatus === 'DISPUTED'
                                    ? 'bg-red-50 text-red-800 border-red-200'
                                    : 'bg-amber-50 text-amber-800 border-amber-200'
                                }`}
                              >
                                {matter.verificationStatus === 'DISPUTED'
                                  ? 'بيانات محل خلاف'
                                  : 'البيانات لسه محتاجة مراجعة'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <div className="flex flex-col gap-0.5">
                            <span className="font-medium text-[#182E2A]">
                              {MATTER_KIND_LABELS[matter.kind]}
                            </span>
                            {matter.practiceAreaName && (
                              <span className="text-[#586B65]">
                                {matter.practiceAreaName}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {primaryClient ? (
                            <div className="flex items-center gap-1.5">
                              <span className="font-semibold text-[#182E2A]">
                                {primaryClient}
                              </span>
                              {otherClientCount > 0 && (
                                <span className="text-[10px] bg-slate-100 text-[#586B65] px-1.5 py-0.5 rounded border border-slate-200">
                                  +{otherClientCount}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-[#586B65] italic">بدون موكل (مسودة)</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {matter.status === 'ARCHIVED' || matter.archivedAt ? (
                            <span
                              data-testid="matter-archived-badge"
                              className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold border bg-stone-100 text-stone-700 border-stone-300"
                            >
                              مؤرشف
                            </span>
                          ) : (
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold border ${
                                MATTER_STATUS_CLASSES[matter.status]
                              }`}
                            >
                              {MATTER_STATUS_LABELS[matter.status]}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {matter.paperLocationName ? (
                            <span className="text-[#182E2A]">{matter.paperLocationName}</span>
                          ) : (
                            <span className="text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200 inline-flex items-center gap-1">
                              <span>غير محدد</span>
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-[#586B65]">
                          {formatCairoDateOnly(matter.openingDate)}
                        </td>
                        <td className="px-4 py-3 text-center">
                          <div className="inline-flex flex-wrap items-center justify-center gap-1.5">
                            {matter.status !== 'ARCHIVED' && !matter.archivedAt && (
                              <Link
                                href={`/matters/${matter.id}?tab=hearings&create=1`}
                                data-testid={`schedule-hearing-matter-${matter.id}`}
                                className="inline-flex items-center justify-center px-3 py-1.5 text-xs font-semibold text-white bg-[#15594B] hover:bg-[#0D473B] rounded-[9px] transition-colors min-h-[44px] whitespace-nowrap"
                              >
                                جدولة جلسة
                              </Link>
                            )}
                            <Link
                              href={`/matters/${matter.id}`}
                              data-testid={`view-matter-${matter.id}`}
                              className="inline-flex items-center justify-center px-3 py-1.5 text-xs font-semibold text-[#15594B] hover:bg-[#E8F2ED] rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] whitespace-nowrap"
                            >
                              عرض الملف
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile Card View */}
          <div className="md:hidden space-y-3">
            {displayedMatters.map((matter) => {
              const primaryClient = matter.primaryClientName;
              const isPinned = pinnedMatterIds.has(matter.id);

              return (
                <div
                  key={matter.id}
                  data-testid={`matter-card-${matter.id}`}
                  className="bg-white rounded-[16px] border border-[#DFE6DF] p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          aria-label={isPinned ? `إلغاء تثبيت ${matter.title}` : `تثبيت ${matter.title}`}
                          aria-pressed={isPinned}
                          onClick={() => handleTogglePin(matter.id, isPinned)}
                          className={`w-11 h-11 min-w-[44px] min-h-[44px] rounded-[9px] inline-flex items-center justify-center diwan-pressable shrink-0 ${
                            isPinned ? 'text-[#A67124] bg-[#FFF1DA]/70' : 'text-[#8EA39B] hover:bg-[#F5F6F2]'
                          }`}
                        >
                          <IconStar
                            className={`w-4 h-4 ${poppedPinId === matter.id && !isReducedMotion ? 'diwan-pin-pop' : ''}`}
                            filled={isPinned}
                          />
                        </button>
                        <bdi dir="ltr" className="font-mono text-xs text-[#15594B] bg-[#F5F6F2] px-2 py-0.5 rounded border border-[#DFE6DF] inline-block font-bold">
                          {matter.fileCode}
                        </bdi>
                      </div>
                      <h2 className="text-base font-bold text-[#182E2A] leading-snug break-words">
                        <Link
                          href={`/matters/${matter.id}`}
                          className="hover:text-[#15594B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#15594B]"
                        >
                          {matter.title}
                        </Link>
                      </h2>
                      {(matter.verificationStatus === 'UNREVIEWED' ||
                        matter.verificationStatus === 'DISPUTED') && (
                        <span
                          data-testid="matter-verification-badge"
                          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-semibold border ${
                            matter.verificationStatus === 'DISPUTED'
                              ? 'bg-red-50 text-red-800 border-red-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          {matter.verificationStatus === 'DISPUTED'
                            ? 'بيانات محل خلاف'
                            : 'البيانات لسه محتاجة مراجعة'}
                        </span>
                      )}
                    </div>
                    {matter.status === 'ARCHIVED' || matter.archivedAt ? (
                      <span
                        data-testid="matter-archived-badge"
                        className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold border shrink-0 bg-stone-100 text-stone-700 border-stone-300"
                      >
                        مؤرشف
                      </span>
                    ) : (
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold border shrink-0 ${
                          MATTER_STATUS_CLASSES[matter.status]
                        }`}
                      >
                        {MATTER_STATUS_LABELS[matter.status]}
                      </span>
                    )}
                  </div>

                  <div className="text-xs text-[#586B65] space-y-1.5 pt-2 border-t border-[#E8F2ED]">
                    <div className="flex justify-between items-center">
                      <span className="font-medium">الموكل:</span>
                      <span className="font-semibold text-[#182E2A]">
                        {primaryClient ? primaryClient : '— (مسودة)'}
                      </span>
                    </div>

                    <div className="flex justify-between items-center">
                      <span className="font-medium">النوع:</span>
                      <span className="text-[#182E2A]">
                        {MATTER_KIND_LABELS[matter.kind]}
                        {matter.practiceAreaName ? ` — ${matter.practiceAreaName}` : ''}
                      </span>
                    </div>

                    <div className="flex justify-between items-center">
                      <span className="font-medium">الحفظ الورقي:</span>
                      <span>
                        {matter.paperLocationName ? (
                          matter.paperLocationName
                        ) : (
                          <span className="text-amber-700 font-medium">غير محدد</span>
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="pt-2 flex flex-wrap gap-2">
                    {matter.status !== 'ARCHIVED' && !matter.archivedAt && (
                      <Link
                        href={`/matters/${matter.id}?tab=hearings&create=1`}
                        data-testid={`mobile-schedule-hearing-matter-${matter.id}`}
                        className="flex-1 min-w-[120px] flex items-center justify-center px-4 py-2 bg-[#15594B] hover:bg-[#0D473B] text-white text-xs font-bold rounded-[9px] min-h-[44px]"
                      >
                        جدولة جلسة
                      </Link>
                    )}
                    <Link
                      href={`/matters/${matter.id}`}
                      className="flex-1 min-w-[120px] flex items-center justify-center px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#15594B] text-xs font-bold rounded-[9px] border border-[#E1E5DF] min-h-[44px]"
                    >
                      عرض ملف القضية الكامل
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Pagination Controls */}
          {effectiveTotalPages > 1 && (
            <div
              data-testid="pagination-controls"
              className="flex items-center justify-between bg-white px-4 py-3 rounded-[9px] border border-[#E1E5DF] text-sm"
            >
              <button
                type="button"
                data-testid="prev-page-button"
                onClick={() => handlePageChange(effectivePage - 1)}
                disabled={effectivePage <= 1}
                className="px-3 py-1.5 text-xs font-medium rounded-[9px] border border-[#E1E5DF] text-[#182E2A] hover:bg-[#E8F2ED] disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px]"
              >
                السابق
              </button>

              <span className="text-xs text-[#586B65]">
                صفحة <span className="font-bold text-[#182E2A]">{effectivePage}</span> من{' '}
                <span className="font-bold text-[#182E2A]">{effectiveTotalPages}</span>
              </span>

              <button
                type="button"
                data-testid="next-page-button"
                onClick={() => handlePageChange(effectivePage + 1)}
                disabled={effectivePage >= effectiveTotalPages}
                className="px-3 py-1.5 text-xs font-medium rounded-[9px] border border-[#E1E5DF] text-[#182E2A] hover:bg-[#E8F2ED] disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px]"
              >
                التالي
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
