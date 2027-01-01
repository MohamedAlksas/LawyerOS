'use client';

import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';
import { PROCEEDING_INSTANCE_LABELS } from '@/components/matters/matter-ui-types';
import React, { useState, useRef, useCallback, useEffect } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useAppShellViewLocked } from '@/components/app-shell';
import type {
  ActionResult,
  AgendaDTO,
  AgendaDeadlineItemDTO,
  AgendaHearingItemDTO,
  AgendaItemType,
  AgendaTaskItemDTO,
  AgendaView as AgendaViewMode,
} from '@/modules/productivity/productivity-types';
import {
  addCairoDays,
  formatCairoDateArabic,
  getCairoTodayDateString,
  validateStrictCalendarDate,
} from '@/lib/cairo-date';
import { LoadingIndicator, EmptyStateContainer } from '@/components/presentation-state';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import {
  IconBack,
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconCourt,
  IconDeadline,
  IconFolder,
  IconGavel,
  IconPrint,
  IconRefresh,
  IconTask,
  IconWarning,
} from '@/components/stitch-icons';
import { AgendaNavTabs } from './agenda-nav-tabs';
import { DiwanDisclosure, useSlidingIndicator } from '@/components/diwan-motion';
import { buildSaturdayMonthGrid } from './diwan-today-helpers';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import {
  DEADLINE_STATUS_CLASSES,
  DEADLINE_STATUS_LABELS,
  TASK_PRIORITY_LABELS,
  TASK_STATUS_LABELS,
  formatCairoInstantArabic,
  listCairoDateRange,
  renderArabicTimeLabel,
  shiftCairoMonth,
} from './productivity-ui-types';
import {
  HEARING_STATUS_CLASSES,
  HEARING_STATUS_LABELS,
} from '@/components/hearings/hearing-ui-types';
import { isAuthFailureResponse } from '@/components/matters/matter-ui-types';

interface AgendaViewProps {
  initialAgenda: AgendaDTO | null;
  initialError?: string;
  initialGeneratedAtIso: string;
  initialFilters: {
    view: AgendaViewMode;
    anchorDate: string;
    selectedDate?: string;
    courtId: string;
    itemType: 'ALL' | AgendaItemType;
    includeCompleted: boolean;
  };
  initialCourtMode?: boolean;
  initialCourtReturnTo?: string;
}

interface CourtReturnContext {
  view: AgendaViewMode;
  anchorDate: string;
  selectedMonthDate: string;
  courtId: string;
  itemType: 'ALL' | AgendaItemType;
  includeCompleted: boolean;
  scrollY: number;
}

const AGENDA_SCROLL_MEMORY_MAX = 50;
const agendaScrollMemory = new Map<string, number>();

function rememberAgendaScroll(url: string, scrollY: number): void {
  if (!url || !Number.isFinite(scrollY)) return;
  if (agendaScrollMemory.has(url)) {
    agendaScrollMemory.delete(url);
  } else if (agendaScrollMemory.size >= AGENDA_SCROLL_MEMORY_MAX) {
    const oldestKey = agendaScrollMemory.keys().next().value;
    if (oldestKey !== undefined) {
      agendaScrollMemory.delete(oldestKey);
    }
  }
  agendaScrollMemory.set(url, Math.max(0, scrollY));
}

function makeAgendaQueryKey(params: {
  view: AgendaViewMode;
  anchorDate: string;
  courtId: string;
  itemType: 'ALL' | AgendaItemType;
  includeCompleted: boolean;
}): string {
  return `${params.view}|${params.anchorDate}|${params.courtId}|${params.itemType}|${params.includeCompleted ? '1' : '0'}`;
}

function makeCourtQueryKey(params: {
  courtDate: string;
  courtId: string;
  includeCompleted: boolean;
}): string {
  return `${params.courtDate}|${params.courtId}|${params.includeCompleted ? '1' : '0'}`;
}

function parseLiveAgendaSearch(search: string, fallbackDate: string): {
  isCourt: boolean;
  courtDate: string;
  courtReturnTo: string | null;
  view: AgendaViewMode;
  anchorDate: string;
  selectedMonthDate: string;
  courtId: string;
  itemType: 'ALL' | AgendaItemType;
  includeCompleted: boolean;
} {
  const sp = new URLSearchParams(search);
  const isCourt = sp.get('court') === '1';
  const rawReturn = sp.get('returnTo');
  const courtReturnTo =
    isCourt && rawReturn ? sanitizeReturnTo(rawReturn, '/agenda?view=day') : null;
  const rawView = sp.get('view');
  const view: AgendaViewMode =
    rawView === 'list' || rawView === 'day' || rawView === 'week' || rawView === 'month' || rawView === 'today'
      ? rawView
      : isCourt
        ? 'day'
        : 'list';
  const rawAnchor = sp.get('anchorDate');
  const safeFallback = validateStrictCalendarDate(fallbackDate) ? fallbackDate : getCairoTodayDateString();
  const anchorDate = rawAnchor && validateStrictCalendarDate(rawAnchor) ? rawAnchor : safeFallback;
  const courtDate = isCourt ? anchorDate : safeFallback;
  const rawSelectedDate = sp.get('selectedDate');
  const selectedMonthDate =
    view === 'month' &&
    rawSelectedDate &&
    validateStrictCalendarDate(rawSelectedDate) &&
    rawSelectedDate.slice(0, 7) === anchorDate.slice(0, 7)
      ? rawSelectedDate
      : anchorDate;
  const rawCourtId = sp.get('courtId')?.trim() || '';
  const courtId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawCourtId)
    ? rawCourtId
    : '';
  const rawType = sp.get('type') || sp.get('types') || '';
  const itemType: 'ALL' | AgendaItemType =
    rawType === 'HEARING' || rawType === 'DEADLINE' || rawType === 'TASK' ? rawType : 'ALL';
  const includeCompleted = sp.get('includeCompleted') === 'true';
  return {
    isCourt,
    courtDate,
    courtReturnTo,
    view,
    anchorDate,
    selectedMonthDate,
    courtId,
    itemType,
    includeCompleted,
  };
}

function buildAgendaUrl(params: {
  view: AgendaViewMode;
  anchorDate: string;
  selectedMonthDate?: string;
  courtId: string;
  itemType: 'ALL' | AgendaItemType;
  includeCompleted: boolean;
}): string {
  const sp = new URLSearchParams();
  if (params.view !== 'list') sp.set('view', params.view);
  if (params.anchorDate) sp.set('anchorDate', params.anchorDate);
  if (
    params.view === 'month' &&
    params.selectedMonthDate &&
    validateStrictCalendarDate(params.selectedMonthDate) &&
    params.selectedMonthDate.slice(0, 7) === params.anchorDate.slice(0, 7) &&
    params.selectedMonthDate !== params.anchorDate
  ) {
    sp.set('selectedDate', params.selectedMonthDate);
  }
  if (params.courtId) sp.set('courtId', params.courtId);
  if (params.itemType !== 'ALL') sp.set('types', params.itemType);
  if (params.includeCompleted) sp.set('includeCompleted', 'true');
  const qs = sp.toString();
  return qs ? `/agenda?${qs}` : '/agenda';
}

function parseAgendaContextFromUrl(url: string, fallbackDate: string): CourtReturnContext {
  const safe = sanitizeReturnTo(url, '/agenda?view=day');
  const parsed = new URL(safe, 'http://127.0.0.1');
  const sp = parsed.searchParams;
  const rawView = sp.get('view');
  const view: AgendaViewMode =
    rawView === 'list' || rawView === 'day' || rawView === 'week' || rawView === 'month' || rawView === 'today'
      ? rawView
      : 'day';
  const rawAnchor = sp.get('anchorDate');
  const anchorDate = rawAnchor && validateStrictCalendarDate(rawAnchor) ? rawAnchor : fallbackDate;
  const rawSelectedDate = sp.get('selectedDate');
  const selectedMonthDate =
    view === 'month' &&
    rawSelectedDate &&
    validateStrictCalendarDate(rawSelectedDate) &&
    rawSelectedDate.slice(0, 7) === anchorDate.slice(0, 7)
      ? rawSelectedDate
      : anchorDate;
  const rawCourtId = sp.get('courtId')?.trim() || '';
  const courtId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawCourtId)
    ? rawCourtId
    : '';
  const rawType = sp.get('type') || sp.get('types') || '';
  const itemType: 'ALL' | AgendaItemType =
    rawType === 'HEARING' || rawType === 'DEADLINE' || rawType === 'TASK' ? rawType : 'ALL';
  const includeCompleted = sp.get('includeCompleted') === 'true';
  return {
    view,
    anchorDate,
    selectedMonthDate,
    courtId,
    itemType,
    includeCompleted,
    scrollY: 0,
  };
}

function buildCourtModeUrl(params: {
  courtDate: string;
  courtId: string;
  includeCompleted: boolean;
  returnToUrl: string | null;
}): string {
  const sp = new URLSearchParams();
  sp.set('court', '1');
  if (params.courtDate) sp.set('anchorDate', params.courtDate);
  if (params.courtId) sp.set('courtId', params.courtId);
  if (params.includeCompleted) sp.set('includeCompleted', 'true');
  if (params.returnToUrl) {
    const safeReturn = sanitizeReturnTo(params.returnToUrl, '');
    if (safeReturn && safeReturn.startsWith('/agenda')) {
      const parsed = new URL(safeReturn, 'http://127.0.0.1');
      parsed.searchParams.delete('court');
      parsed.searchParams.delete('returnTo');
      const cleanedQs = parsed.searchParams.toString();
      const cleanedReturn = cleanedQs ? `${parsed.pathname}?${cleanedQs}` : parsed.pathname;
      sp.set('returnTo', cleanedReturn);
    }
  }
  return `/agenda?${sp.toString()}`;
}

function buildCourtRollHref(params: {
  view: AgendaViewMode;
  anchorDate: string;
  selectedMonthDate: string;
  courtId: string;
  itemType: 'ALL' | AgendaItemType;
  includeCompleted: boolean;
  agenda: AgendaDTO | null;
}): string {
  const sp = new URLSearchParams();
  const isTodayDayView =
    (params.view === 'day' || params.view === 'today') &&
    params.agenda !== null &&
    params.anchorDate === params.agenda.cairoToday;

  if (isTodayDayView) {
    sp.set('preset', 'TODAY');
  } else if (params.agenda) {
    sp.set('preset', 'CUSTOM');
    sp.set('dateFrom', params.agenda.rangeStart);
    sp.set('dateTo', params.agenda.rangeEnd);
  } else if (
    (params.view === 'day' || params.view === 'today') &&
    validateStrictCalendarDate(params.anchorDate)
  ) {
    sp.set('preset', 'CUSTOM');
    sp.set('dateFrom', params.anchorDate);
    sp.set('dateTo', params.anchorDate);
  } else {
    sp.set('preset', 'TODAY');
  }

  if (params.courtId) {
    sp.set('courtId', params.courtId);
  }
  const returnTo = buildAgendaUrl({
    view: params.view,
    anchorDate: params.anchorDate,
    selectedMonthDate: params.selectedMonthDate,
    courtId: params.courtId,
    itemType: params.itemType,
    includeCompleted: params.includeCompleted,
  });
  sp.set('returnTo', returnTo);
  return `/agenda/court-roll?${sp.toString()}`;
}

type RenderableAgendaItem =
  | { kind: 'HEARING'; sortTime: string | null; data: AgendaHearingItemDTO }
  | { kind: 'DEADLINE'; sortTime: string | null; data: AgendaDeadlineItemDTO }
  | { kind: 'TASK'; sortTime: string | null; data: AgendaTaskItemDTO };

const WEEKDAY_NAMES_SAT_FIRST = ['سبت', 'أحد', 'اثن', 'ثلاث', 'أرب', 'خميس', 'جمعة'];

function renderIsolatedProceedingLabel(label: string): React.ReactNode {
  const parts = label.split(/(\d+(?:\s*\/\s*\d+)?)/g);
  return parts.map((part, idx) =>
    /^\d+(?:\s*\/\s*\d+)?$/.test(part) ? (
      <bdi key={idx} dir="ltr" className="font-mono">
        {part}
      </bdi>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

export function AgendaView({
  initialAgenda,
  initialError,
  initialGeneratedAtIso,
  initialFilters,
  initialCourtMode = false,
  initialCourtReturnTo,
}: AgendaViewProps) {
  const searchParams = useSearchParams();
  const searchParamsString = searchParams.toString();
  const viewLocked = useAppShellViewLocked();
  const [agenda, setAgenda] = useState<AgendaDTO | null>(initialCourtMode ? null : initialAgenda);
  const [view, setView] = useState<AgendaViewMode>(initialFilters.view);
  const [courtMode, setCourtMode] = useState<boolean>(initialCourtMode);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [monthSlide, setMonthSlide] = useState<{ dir: 'next' | 'prev' | null; seq: number }>({
    dir: null,
    seq: 0,
  });
  const normalizedRangeView = view === 'today' ? 'day' : view;
  const rangeIndicatorRef = useSlidingIndicator(normalizedRangeView, { duration: 220 });
  const [courtDate, setCourtDate] = useState<string>(
    initialCourtMode
      ? initialAgenda?.anchorDate ?? initialFilters.anchorDate
      : initialAgenda?.cairoToday ?? initialFilters.anchorDate
  );
  const [courtAgenda, setCourtAgenda] = useState<AgendaDTO | null>(initialCourtMode ? initialAgenda : null);
  const [courtIsLoading, setCourtIsLoading] = useState<boolean>(false);
  const [courtLoadError, setCourtLoadError] = useState<string | null>(
    initialCourtMode ? (initialError ?? null) : null
  );
  const [courtReturnToUrl, setCourtReturnToUrl] = useState<string | null>(initialCourtReturnTo ?? null);

  const [anchorDate, setAnchorDate] = useState<string>(
    initialAgenda?.anchorDate ?? initialFilters.anchorDate
  );
  const [selectedMonthDate, setSelectedMonthDate] = useState<string>(
    initialFilters.selectedDate ?? initialAgenda?.anchorDate ?? initialFilters.anchorDate
  );
  const [courtId, setCourtId] = useState<string>(initialFilters.courtId);
  const [itemType, setItemType] = useState<'ALL' | AgendaItemType>(initialFilters.itemType);
  const [includeCompleted, setIncludeCompleted] = useState<boolean>(initialFilters.includeCompleted);
  const [generatedAtIso, setGeneratedAtIso] = useState<string>(initialGeneratedAtIso);

  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialCourtMode ? null : (initialError ?? null));
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const courtSeqRef = useRef(0);
  const courtAbortRef = useRef<AbortController | null>(null);
  const courtTriggerRef = useRef<HTMLButtonElement | null>(null);
  const courtReturnContextRef = useRef<CourtReturnContext | null>(
    initialCourtMode && initialCourtReturnTo
      ? parseAgendaContextFromUrl(initialCourtReturnTo, initialFilters.anchorDate)
      : null
  );
  const pendingRestoreFocusRef = useRef(false);
  const pendingRestoreScrollYRef = useRef<number | null>(null);
  const courtModeRef = useRef<boolean>(initialCourtMode);
  const agendaRef = useRef<AgendaDTO | null>(initialCourtMode ? null : initialAgenda);
  const courtAgendaRef = useRef<AgendaDTO | null>(initialCourtMode ? initialAgenda : null);
  const loadedAgendaKeyRef = useRef<string | null>(
    !initialCourtMode && initialAgenda
      ? makeAgendaQueryKey({
          view: initialFilters.view,
          anchorDate: initialAgenda.anchorDate,
          courtId: initialFilters.courtId,
          itemType: initialFilters.itemType,
          includeCompleted: initialFilters.includeCompleted,
        })
      : null
  );
  const inFlightAgendaKeyRef = useRef<string | null>(null);
  const loadedCourtKeyRef = useRef<string | null>(
    initialCourtMode && initialAgenda
      ? makeCourtQueryKey({
          courtDate: initialAgenda.anchorDate,
          courtId: initialFilters.courtId,
          includeCompleted: initialFilters.includeCompleted,
        })
      : null
  );
  const inFlightCourtKeyRef = useRef<string | null>(null);

  useEffect(() => {
    courtModeRef.current = courtMode;
  }, [courtMode]);
  useEffect(() => {
    agendaRef.current = agenda;
  }, [agenda]);
  useEffect(() => {
    courtAgendaRef.current = courtAgenda;
  }, [courtAgenda]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionEnded = () => {
      agendaScrollMemory.clear();
    };
    window.addEventListener('lawoffice:session-ended', handleSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', handleSessionEnded);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      courtAbortRef.current?.abort();
    };
  }, []);

  const fetchCourtAgenda = useCallback(
    async (params: { nextDate: string; nextCourtId: string; nextIncludeCompleted: boolean }) => {
      courtAbortRef.current?.abort();
      const controller = new AbortController();
      courtAbortRef.current = controller;
      const seq = ++courtSeqRef.current;
      const requestKey = makeCourtQueryKey({
        courtDate: params.nextDate,
        courtId: params.nextCourtId,
        includeCompleted: params.nextIncludeCompleted,
      });
      inFlightCourtKeyRef.current = requestKey;

      setCourtIsLoading(true);
      setCourtLoadError(null);

      try {
        const sp = new URLSearchParams();
        sp.set('view', 'day');
        if (params.nextDate) sp.set('anchorDate', params.nextDate);
        sp.set('types', 'HEARING');
        if (params.nextCourtId) sp.set('courtId', params.nextCourtId);
        if (params.nextIncludeCompleted) sp.set('includeCompleted', 'true');

        const res = await fetch(`/api/agenda?${sp.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => null)) as ActionResult<AgendaDTO> | null;
        if (isAuthFailureResponse(res, body && !body.success ? body.code : null) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (seq !== courtSeqRef.current) return;

        if (!res.ok || !body || !body.success) {
          throw new LocalizedApiError(
            body && !body.success ? body.error : 'تعذر تحميل جلسات المحكمة من الخادم.'
          );
        }

        courtAgendaRef.current = body.data;
        loadedCourtKeyRef.current = makeCourtQueryKey({
          courtDate: body.data.anchorDate,
          courtId: params.nextCourtId,
          includeCompleted: params.nextIncludeCompleted,
        });
        setCourtAgenda(body.data);
        setCourtDate(body.data.anchorDate);
        setGeneratedAtIso(new Date().toISOString());
      } catch (err) {
        if (controller.signal.aborted || seq !== courtSeqRef.current) return;
        setCourtLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل جلسات المحكمة من الخادم.'));
      } finally {
        if (courtAbortRef.current === controller) {
          courtAbortRef.current = null;
        }
        if (seq === courtSeqRef.current) {
          inFlightCourtKeyRef.current = null;
          setCourtIsLoading(false);
        }
      }
    },
    []
  );

  const fetchAgenda = useCallback(
    async (params: {
      nextView: AgendaViewMode;
      nextAnchorDate: string;
      nextCourtId: string;
      nextItemType: 'ALL' | AgendaItemType;
      nextIncludeCompleted: boolean;
    }) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;
      const requestKey = makeAgendaQueryKey({
        view: params.nextView,
        anchorDate: params.nextAnchorDate,
        courtId: params.nextCourtId,
        itemType: params.nextItemType,
        includeCompleted: params.nextIncludeCompleted,
      });
      inFlightAgendaKeyRef.current = requestKey;

      setIsLoading(true);
      setLoadError(null);

      try {
        const sp = new URLSearchParams();
        sp.set('view', params.nextView);
        if (params.nextAnchorDate) sp.set('anchorDate', params.nextAnchorDate);
        if (params.nextCourtId) sp.set('courtId', params.nextCourtId);
        if (params.nextItemType !== 'ALL') sp.set('types', params.nextItemType);
        if (params.nextIncludeCompleted) sp.set('includeCompleted', 'true');

        const res = await fetch(`/api/agenda?${sp.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => null)) as ActionResult<AgendaDTO> | null;
        if (isAuthFailureResponse(res, body && !body.success ? body.code : null) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (seq !== requestSeqRef.current) return;

        if (!res.ok || !body || !body.success) {
          throw new LocalizedApiError(body && !body.success ? body.error : 'تعذر تحميل الأجندة من الخادم.');
        }

        agendaRef.current = body.data;
        loadedAgendaKeyRef.current = makeAgendaQueryKey({
          view: params.nextView,
          anchorDate: body.data.anchorDate,
          courtId: params.nextCourtId,
          itemType: params.nextItemType,
          includeCompleted: params.nextIncludeCompleted,
        });
        setAgenda(body.data);
        setAnchorDate(body.data.anchorDate);
        if (params.nextView === 'month') {
          setSelectedMonthDate((prev) =>
            prev >= body.data.rangeStart && prev <= body.data.rangeEnd
              ? prev
              : body.data.anchorDate
          );
        }
        setGeneratedAtIso(new Date().toISOString());
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل الأجندة من الخادم.'));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (seq === requestSeqRef.current) {
          inFlightAgendaKeyRef.current = null;
          setIsLoading(false);
        }
      }
    },
    []
  );

  const restoreAgendaFromCourt = useCallback(
    (options?: { updateHistory?: boolean; replaceHistory?: boolean }) => {
      courtAbortRef.current?.abort();
      courtSeqRef.current += 1;
      inFlightCourtKeyRef.current = null;
      const fallbackDate = courtAgenda?.cairoToday ?? agenda?.cairoToday ?? initialFilters.anchorDate;
      const safeFallback = validateStrictCalendarDate(fallbackDate) ? fallbackDate : getCairoTodayDateString();
      const ctx = courtReturnContextRef.current ?? {
        view: 'day' as AgendaViewMode,
        anchorDate: safeFallback,
        selectedMonthDate: safeFallback,
        courtId: courtId,
        itemType: 'ALL' as const,
        includeCompleted,
        scrollY: 0,
      };
      const targetUrl = buildAgendaUrl({
        view: ctx.view,
        anchorDate: ctx.anchorDate,
        selectedMonthDate: ctx.selectedMonthDate,
        courtId: ctx.courtId,
        itemType: ctx.itemType,
        includeCompleted: ctx.includeCompleted,
      });
      const hadSavedContext = Boolean(courtReturnContextRef.current);
      const savedScrollFromMemory = agendaScrollMemory.get(targetUrl);
      if (savedScrollFromMemory !== undefined) {
        agendaScrollMemory.delete(targetUrl);
      }
      courtReturnContextRef.current = null;
      courtModeRef.current = false;
      setCourtReturnToUrl(null);
      setCourtMode(false);
      setView(ctx.view);
      setAnchorDate(ctx.anchorDate);
      setSelectedMonthDate(ctx.selectedMonthDate);
      setCourtId(ctx.courtId);
      setItemType(ctx.itemType);
      setIncludeCompleted(ctx.includeCompleted);
      pendingRestoreFocusRef.current = true;
      pendingRestoreScrollYRef.current =
        savedScrollFromMemory !== undefined
          ? savedScrollFromMemory
          : hadSavedContext
            ? ctx.scrollY
            : null;

      if (options?.updateHistory !== false && typeof window !== 'undefined' && window.location.pathname === '/agenda') {
        if (options?.replaceHistory) {
          window.history.replaceState({ ...(window.history.state ?? {}), diwanCourtMode: false }, '', targetUrl);
        } else {
          window.history.replaceState({ ...(window.history.state ?? {}), diwanCourtMode: false }, '', targetUrl);
        }
      }

      const nextAgendaKey = makeAgendaQueryKey({
        view: ctx.view,
        anchorDate: ctx.anchorDate,
        courtId: ctx.courtId,
        itemType: ctx.itemType,
        includeCompleted: ctx.includeCompleted,
      });
      if (
        (!agendaRef.current || loadedAgendaKeyRef.current !== nextAgendaKey) &&
        inFlightAgendaKeyRef.current !== nextAgendaKey
      ) {
        void fetchAgenda({
          nextView: ctx.view,
          nextAnchorDate: ctx.anchorDate,
          nextCourtId: ctx.courtId,
          nextItemType: ctx.itemType,
          nextIncludeCompleted: ctx.includeCompleted,
        });
      }
    },
    [agenda, courtAgenda, courtId, fetchAgenda, includeCompleted, initialFilters.anchorDate]
  );

  const exitCourtMode = useCallback(() => {
    restoreAgendaFromCourt({ updateHistory: true, replaceHistory: true });
  }, [restoreAgendaFromCourt]);

  useEffect(() => {
    if (courtMode || viewLocked || isLoading || !agenda || !pendingRestoreFocusRef.current) return;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (cancelled || !pendingRestoreFocusRef.current) return;
        pendingRestoreFocusRef.current = false;
        const savedScrollY = pendingRestoreScrollYRef.current;
        pendingRestoreScrollYRef.current = null;
        if (savedScrollY !== null) {
          window.scrollTo({ top: savedScrollY, behavior: 'auto' });
        }
        courtTriggerRef.current?.focus({ preventScroll: true });
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [courtMode, viewLocked, isLoading, agenda]);

  useEffect(() => {
    if (!courtMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        exitCourtMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [courtMode, exitCourtMode]);

  const reconcileFromLocation = useCallback(
    (rawSearch: string) => {
      const fallbackDate =
        courtAgendaRef.current?.cairoToday ?? agendaRef.current?.cairoToday ?? initialFilters.anchorDate;
      const parsed = parseLiveAgendaSearch(rawSearch, fallbackDate);

      if (parsed.isCourt) {
        const wasCourt = courtModeRef.current;
        if (parsed.courtReturnTo && parsed.courtReturnTo.startsWith('/agenda')) {
          const ctx = parseAgendaContextFromUrl(parsed.courtReturnTo, parsed.courtDate);
          const rememberedScroll = agendaScrollMemory.get(parsed.courtReturnTo);
          if (rememberedScroll !== undefined) {
            ctx.scrollY = rememberedScroll;
          }
          courtReturnContextRef.current = ctx;
          setCourtReturnToUrl(parsed.courtReturnTo);
        } else if (!wasCourt) {
          courtReturnContextRef.current = null;
          setCourtReturnToUrl(null);
        }
        courtModeRef.current = true;
        setCourtMode(true);
        setCourtDate(parsed.courtDate);
        setCourtId(parsed.courtId);
        setIncludeCompleted(parsed.includeCompleted);
        const nextCourtKey = makeCourtQueryKey({
          courtDate: parsed.courtDate,
          courtId: parsed.courtId,
          includeCompleted: parsed.includeCompleted,
        });
        if (
          (!courtAgendaRef.current || loadedCourtKeyRef.current !== nextCourtKey) &&
          inFlightCourtKeyRef.current !== nextCourtKey
        ) {
          void fetchCourtAgenda({
            nextDate: parsed.courtDate,
            nextCourtId: parsed.courtId,
            nextIncludeCompleted: parsed.includeCompleted,
          });
        }
      } else {
        const wasCourt = courtModeRef.current;
        const targetUrl = buildAgendaUrl({
          view: parsed.view,
          anchorDate: parsed.anchorDate,
          selectedMonthDate: parsed.selectedMonthDate,
          courtId: parsed.courtId,
          itemType: parsed.itemType,
          includeCompleted: parsed.includeCompleted,
        });
        const rememberedScroll = agendaScrollMemory.get(targetUrl);
        if (rememberedScroll !== undefined) {
          agendaScrollMemory.delete(targetUrl);
        }
        if (wasCourt || rememberedScroll !== undefined) {
          pendingRestoreFocusRef.current = true;
          pendingRestoreScrollYRef.current =
            rememberedScroll !== undefined
              ? rememberedScroll
              : (courtReturnContextRef.current?.scrollY ?? null);
        }
        courtReturnContextRef.current = null;
        courtAbortRef.current?.abort();
        courtSeqRef.current += 1;
        inFlightCourtKeyRef.current = null;
        courtModeRef.current = false;
        setCourtMode(false);
        setCourtReturnToUrl(null);
        setView(parsed.view);
        setAnchorDate(parsed.anchorDate);
        setSelectedMonthDate(parsed.selectedMonthDate);
        setCourtId(parsed.courtId);
        setItemType(parsed.itemType);
        setIncludeCompleted(parsed.includeCompleted);
        const nextAgendaKey = makeAgendaQueryKey({
          view: parsed.view,
          anchorDate: parsed.anchorDate,
          courtId: parsed.courtId,
          itemType: parsed.itemType,
          includeCompleted: parsed.includeCompleted,
        });
        if (
          (!agendaRef.current || loadedAgendaKeyRef.current !== nextAgendaKey) &&
          inFlightAgendaKeyRef.current !== nextAgendaKey
        ) {
          void fetchAgenda({
            nextView: parsed.view,
            nextAnchorDate: parsed.anchorDate,
            nextCourtId: parsed.courtId,
            nextItemType: parsed.itemType,
            nextIncludeCompleted: parsed.includeCompleted,
          });
        }
      }
    },
    [fetchAgenda, fetchCourtAgenda, initialFilters.anchorDate]
  );

  useEffect(() => {
    const liveSearch =
      typeof window !== 'undefined' && window.location.pathname === '/agenda'
        ? window.location.search
        : searchParamsString;
    reconcileFromLocation(liveSearch);
  }, [searchParamsString, reconcileFromLocation]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      if (window.location.pathname !== '/agenda') return;
      reconcileFromLocation(window.location.search);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [reconcileFromLocation]);

  const applyFilterChange = (patch: Partial<{
    view: AgendaViewMode;
    anchorDate: string;
    selectedMonthDate: string;
    courtId: string;
    itemType: 'ALL' | AgendaItemType;
    includeCompleted: boolean;
  }>) => {
    const nextView = patch.view ?? view;
    const nextAnchorDate = patch.anchorDate ?? anchorDate;
    const nextSelectedMonthDate = patch.selectedMonthDate ?? selectedMonthDate;
    const nextCourtId = patch.courtId ?? courtId;
    const nextItemType = patch.itemType ?? itemType;
    const nextIncludeCompleted = patch.includeCompleted ?? includeCompleted;

    setView(nextView);
    setAnchorDate(nextAnchorDate);
    if (patch.selectedMonthDate !== undefined) setSelectedMonthDate(patch.selectedMonthDate);
    setCourtId(nextCourtId);
    setItemType(nextItemType);
    setIncludeCompleted(nextIncludeCompleted);

    if (typeof window !== 'undefined' && window.location.pathname === '/agenda') {
      const targetUrl = buildAgendaUrl({
        view: nextView,
        anchorDate: nextAnchorDate,
        selectedMonthDate: nextView === 'month' ? nextSelectedMonthDate : undefined,
        courtId: nextCourtId,
        itemType: nextItemType,
        includeCompleted: nextIncludeCompleted,
      });
      if (`${window.location.pathname}${window.location.search}` !== targetUrl) {
        window.history.replaceState(window.history.state, '', targetUrl);
      }
    }

    void fetchAgenda({
      nextView,
      nextAnchorDate,
      nextCourtId,
      nextItemType,
      nextIncludeCompleted,
    });
  };

  const stepPeriod = (direction: -1 | 1) => {
    const safeAnchor = validateStrictCalendarDate(anchorDate) ? anchorDate : getCairoTodayDateString();
    let nextDate = safeAnchor;
    if (view === 'day' || view === 'today') {
      nextDate = addCairoDays(safeAnchor, direction);
    } else if (view === 'week') {
      nextDate = addCairoDays(safeAnchor, direction * 7);
    } else if (view === 'month') {
      nextDate = shiftCairoMonth(safeAnchor, direction);
      setMonthSlide((prev) => ({ dir: direction > 0 ? 'next' : 'prev', seq: prev.seq + 1 }));
    } else {
      nextDate = addCairoDays(safeAnchor, direction * 7);
    }
    applyFilterChange({ anchorDate: nextDate });
  };

  const handleRetry = () => {
    void fetchAgenda({
      nextView: view,
      nextAnchorDate: anchorDate,
      nextCourtId: courtId,
      nextItemType: itemType,
      nextIncludeCompleted: includeCompleted,
    });
  };

  const renderAgendaItemCard = (item: RenderableAgendaItem) => {
    if (item.kind === 'HEARING') {
      const h = item.data;
      return (
        <article
          key={`hearing-${h.id}`}
          data-testid={`agenda-item-hearing-${h.id}`}
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 shadow-xs space-y-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-0.5 rounded bg-[#E8F2ED] text-[#15594B] border border-[#206452/20]">
              <IconGavel className="w-3.5 h-3.5" />
              <span>جلسة قضائية</span>
            </span>
            <span
              className={`text-xs font-semibold px-2 py-0.5 rounded ${HEARING_STATUS_CLASSES[h.status]}`}
            >
              {HEARING_STATUS_LABELS[h.status]}
            </span>
            {h.hearingTime ? (
              <span className="text-sm tabular-nums font-bold px-2.5 py-1 rounded bg-[#E8F2ED] text-[#15594B] border border-[#206452/20]">
                {renderArabicTimeLabel(h.timeLabel)}
              </span>
            ) : (
              <span
                data-testid={`hearing-unknown-time-${h.id}`}
                className="text-xs font-semibold px-2.5 py-1 rounded bg-[#FBF3DF] text-[#805C24] border border-[#EACA88]"
              >
                {h.timeLabel}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Link
              href={`/matters/${h.matterId}`}
              className="inline-flex flex-wrap items-center min-h-[44px] min-w-[44px] max-w-full gap-x-1 focus-visible:ring-2 text-base font-bold text-[#182E2A] hover:text-[#15594B] hover:underline [overflow-wrap:anywhere]"
            >
              {h.matterTitle}
            </Link>
            <bdi dir="ltr" className="text-xs font-mono text-[#15594B] bg-[#F7F8F5] px-2 py-0.5 rounded border border-[#E1E5DF]">
              {h.matterFileCode}
            </bdi>
          </div>

          <div className="text-sm text-[#586B65] flex flex-wrap items-center gap-2">
            <span>{h.courtName}</span>
            {h.circuit && <span>• {h.circuit}</span>}
            <span className="font-medium text-[#15594B] [overflow-wrap:anywhere]">
              {h.proceedingInstance && <>{PROCEEDING_INSTANCE_LABELS[h.proceedingInstance]} · </>}
              {renderIsolatedProceedingLabel(h.docketLabel ?? h.proceedingLabel)}
            </span>
            {h.purpose && <span>• المطلوب: {h.purpose}</span>}
          </div>

          <div className="flex flex-wrap gap-2 print:hidden">
            <Link
              href={`/hearings/${h.id}/result`}
              className="text-sm font-bold text-[#15594B] hover:underline min-h-[44px] inline-flex items-center"
            >
              تسجيل النتيجة ←
            </Link>
          </div>
        </article>
      );
    }

    if (item.kind === 'DEADLINE') {
      const d = item.data;
      return (
        <article
          key={`deadline-${d.id}`}
          data-testid={`agenda-item-deadline-${d.id}`}
          className={`bg-white rounded-[9px] border p-4 shadow-xs space-y-2 ${
            d.isOverdue ? 'border-[#A4262C]' : d.status === 'DRAFT' ? 'border-[#EACA88]' : 'border-[#E1E5DF]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className={`inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-0.5 rounded border ${DEADLINE_STATUS_CLASSES[d.status]}`}>
                <IconDeadline className="w-3.5 h-3.5" />
                <span>موعد قانوني — {DEADLINE_STATUS_LABELS[d.status]}</span>
              </span>
              {d.isOverdue && (
                <span
                  data-testid={`deadline-overdue-badge-${d.id}`}
                  className="text-xs font-bold px-2 py-0.5 rounded border bg-red-50 text-[#A4262C] border-red-300"
                >
                  متأخر
                </span>
              )}
              <span className="text-base font-bold text-[#182E2A] [overflow-wrap:anywhere]">{d.title}</span>
            </div>
            <span className="text-xs font-medium text-[#586B65]">
              {d.dueTime ? renderArabicTimeLabel(d.timeLabel) : d.timeLabel}
            </span>
          </div>

          <div className="text-sm text-[#586B65] flex flex-wrap items-center gap-2">
            <Link href={`/matters/${d.matterId}`} className="inline-flex flex-wrap items-center min-h-[44px] min-w-[44px] max-w-full gap-x-1 focus-visible:ring-2 text-[#15594B] font-semibold hover:underline">
              ملف <bdi dir="ltr">{d.matterFileCode}</bdi> — {d.matterTitle}
            </Link>
            {d.dueDate && (
              <span>
                • {formatCairoDateArabic(d.dueDate)}
              </span>
            )}
            {d.source && <span>• المصدر: {d.source}</span>}
          </div>

          <div className="print:hidden">
            <Link href={`/deadlines?review=${d.id}`} className="text-sm font-bold text-[#15594B] hover:underline min-h-[44px] inline-flex items-center">
              فتح شاشة المواعيد القانونية ←
            </Link>
          </div>
        </article>
      );
    }

    const t = item.data;
    return (
      <article
        key={`task-${t.id}`}
        data-testid={`agenda-item-task-${t.id}`}
        className={`bg-white rounded-[9px] border p-4 shadow-xs space-y-2 ${
          t.isOverdue ? 'border-[#A4262C]/60' : 'border-[#E1E5DF]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-0.5 rounded border bg-[#F7F8F5] text-[#182E2A] border-[#E1E5DF]">
              <IconTask className="w-3.5 h-3.5 text-[#15594B]" />
              <span>مهمة إجرائية • {TASK_STATUS_LABELS[t.status]}</span>
            </span>
            {t.isOverdue && (
              <span className="text-xs font-bold px-2 py-0.5 rounded border bg-red-50 text-[#A4262C] border-red-300">
                متأخرة
              </span>
            )}
            <span className="text-base font-bold text-[#182E2A] [overflow-wrap:anywhere]">{t.title}</span>
          </div>
          <span className="text-xs text-[#586B65]">
            {t.dueDate ? (t.dueTime ? renderArabicTimeLabel(t.timeLabel) : t.timeLabel) : 'بدون تاريخ'} • {TASK_PRIORITY_LABELS[t.priority]}
          </span>
        </div>

        <div className="text-sm text-[#586B65] flex flex-wrap items-center gap-2">
          {t.matterId && t.matterTitle ? (
            <Link href={`/matters/${t.matterId}`} className="inline-flex flex-wrap items-center min-h-[44px] min-w-[44px] max-w-full gap-x-1 focus-visible:ring-2 text-[#15594B] font-semibold hover:underline">
              ملف <bdi dir="ltr">{t.matterFileCode}</bdi> — {t.matterTitle}
            </Link>
          ) : (
            <span>مهمة عامة</span>
          )}
          {t.dueDate && (
            <span>
              • {formatCairoDateArabic(t.dueDate)}
            </span>
          )}
        </div>
      </article>
    );
  };

  const buildGroupedByDate = (dto: AgendaDTO) => {
    const byDate = new Map<string, { timed: RenderableAgendaItem[]; untimed: RenderableAgendaItem[] }>();
    const renderedIds = {
      hearings: new Set<string>(),
      deadlines: new Set<string>(),
      tasks: new Set<string>(),
    };

    const ensureDay = (dateStr: string) => {
      let bucket = byDate.get(dateStr);
      if (!bucket) {
        bucket = { timed: [], untimed: [] };
        byDate.set(dateStr, bucket);
      }
      return bucket;
    };

    for (const h of dto.hearings) {
      renderedIds.hearings.add(h.id);
      const bucket = ensureDay(h.hearingDate);
      const item: RenderableAgendaItem = { kind: 'HEARING', sortTime: h.hearingTime, data: h };
      if (h.hearingTime) bucket.timed.push(item);
      else bucket.untimed.push(item);
    }

    for (const d of dto.confirmedDeadlines) {
      if (!d.dueDate) continue;
      renderedIds.deadlines.add(d.id);
      const bucket = ensureDay(d.dueDate);
      const item: RenderableAgendaItem = { kind: 'DEADLINE', sortTime: d.dueTime, data: d };
      if (d.dueTime) bucket.timed.push(item);
      else bucket.untimed.push(item);
    }

    for (const t of dto.datedTasks) {
      if (!t.dueDate) continue;
      renderedIds.tasks.add(t.id);
      const bucket = ensureDay(t.dueDate);
      const item: RenderableAgendaItem = { kind: 'TASK', sortTime: t.dueTime, data: t };
      if (t.dueTime) bucket.timed.push(item);
      else bucket.untimed.push(item);
    }

    for (const bucket of byDate.values()) {
      bucket.timed.sort((a, b) => (a.sortTime ?? '').localeCompare(b.sortTime ?? ''));
    }

    return { byDate, renderedIds };
  };

  const renderDayBucketContent = (
    dateStr: string,
    bucket: { timed: RenderableAgendaItem[]; untimed: RenderableAgendaItem[] },
    useUnknownGroupTestId: boolean
  ) => (
    <div className="space-y-3">
      {bucket.timed.length > 0 && (
        <div className="space-y-2.5">{bucket.timed.map(renderAgendaItemCard)}</div>
      )}
      {bucket.untimed.length > 0 && (
        <div
          data-testid={useUnknownGroupTestId ? 'agenda-unknown-time-group' : undefined}
          className="space-y-2.5 bg-[#F7F8F5] p-3.5 rounded-[9px] border border-[#E1E5DF]"
        >
          <h3 className="text-sm font-bold text-[#182E2A] flex items-center gap-2">
            <IconClock className="w-4 h-4 text-[#805C24]" />
            <span>مواعيد وجلسات بدون ساعة محددة — {formatCairoDateArabic(dateStr)} ({bucket.untimed.length})</span>
          </h3>
          <div className="space-y-2.5">{bucket.untimed.map(renderAgendaItemCard)}</div>
        </div>
      )}
    </div>
  );

  const hasAnyAgendaData = (dto: AgendaDTO) =>
    dto.hearings.length > 0 ||
    dto.confirmedDeadlines.length > 0 ||
    dto.draftDeadlines.length > 0 ||
    dto.overdueDeadlines.length > 0 ||
    dto.datedTasks.length > 0 ||
    dto.overdueTasks.length > 0 ||
    dto.undatedTasks.length > 0;

  // Deduplicated lists for the formal Word-style print roll
  const getPrintDeadlines = (dto: AgendaDTO) => {
    const map = new Map<string, AgendaDeadlineItemDTO>();
    for (const d of dto.overdueDeadlines) map.set(d.id, d);
    for (const d of dto.confirmedDeadlines) if (!map.has(d.id)) map.set(d.id, d);
    for (const d of dto.draftDeadlines) if (!map.has(d.id)) map.set(d.id, d);
    return Array.from(map.values());
  };

  const getPrintTasks = (dto: AgendaDTO) => {
    const map = new Map<string, AgendaTaskItemDTO>();
    for (const t of dto.overdueTasks) map.set(t.id, t);
    for (const t of dto.datedTasks) if (!map.has(t.id)) map.set(t.id, t);
    for (const t of dto.undatedTasks) if (!map.has(t.id)) map.set(t.id, t);
    return Array.from(map.values());
  };

  const activeFilters = [
    courtId && (agenda?.availableCourts.find((c) => c.id === courtId)?.name ?? 'محكمة محددة'),
    itemType !== 'ALL' && { HEARING: 'الجلسات', DEADLINE: 'المواعيد القانونية', TASK: 'المهام' }[itemType],
    includeCompleted && 'شامل المنتهي',
  ].filter(Boolean).join(' • ');

  return (
    <div className="space-y-3 lg:space-y-5 max-w-6xl mx-auto min-w-0" data-testid="agenda-view">
      {/* Print-only A4 Word-document styling */}
      <style>{`
        @media print {
          @page {
            size: A4;
            margin: 14mm;
          }
          thead {
            display: table-header-group;
          }
          tr {
            break-inside: avoid;
          }
        }
      `}</style>

      {/* Formal Word-Style Black & White Print Document */}
      {agenda && !loadError && (
        <div className="hidden print:block text-black bg-white space-y-6">
          {/* Formal Letterhead Header */}
          <div className="border-b-2 border-black pb-3 flex items-start justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-bold text-black">
                {view === 'day' || view === 'today'
                  ? 'مكتب المحامي — أجندة العمل اليومية'
                  : view === 'week'
                  ? 'مكتب المحامي — أجندة العمل الأسبوعية'
                  : view === 'month'
                  ? 'مكتب المحامي — أجندة العمل الشهرية'
                  : 'مكتب المحامي — كشف الأجندة التفصيلي'}
              </h1>
              <p className="text-sm font-semibold text-black">
                كشف رسمي برول الجلسات القضائية والمواعيد القانونية والمهام الإجرائية
              </p>
              <p className="text-xs text-black">
                الفترة (بتوقيت القاهرة): من {formatCairoDateArabic(agenda.rangeStart)} (
                <bdi dir="ltr">{agenda.rangeStart}</bdi>) إلى {formatCairoDateArabic(agenda.rangeEnd)} (
                <bdi dir="ltr">{agenda.rangeEnd}</bdi>)
              </p>
            </div>
            <div className="text-start text-xs text-black space-y-1 border border-black px-3 py-2">
              <div>
                <strong>تاريخ الإصدار:</strong> {formatCairoInstantArabic(generatedAtIso)}
              </div>
              <div>
                <strong>إجمالي الجلسات:</strong> {agenda.hearings.length} |{' '}
                <strong>المواعيد:</strong> {getPrintDeadlines(agenda).length} |{' '}
                <strong>المهام:</strong> {getPrintTasks(agenda).length}
              </div>
            </div>
          </div>

          {agenda.truncated && (
            <div className="p-2.5 border border-black text-xs font-bold text-black">
              تنبيه: يحتوي أحد الأقسام على أكثر من 200 بند؛ تم عرض أول 200 بند فقط. يُنصح بتضييق نطاق التاريخ أو الفلاتر لطباعة القائمة كاملة.
            </div>
          )}

          {/* Table 1: Judicial Hearings Roll */}
          <section className="space-y-2">
            <h2 className="text-base font-bold text-black border-b border-black pb-1">
              أولاً: كشف رول الجلسات القضائية ({agenda.hearings.length})
            </h2>
            {agenda.hearings.length === 0 ? (
              <p className="text-xs text-black border border-black p-2.5">
                لا توجد جلسات قضائية مدرجة خلال هذه الفترة.
              </p>
            ) : (
              <table className="w-full border-collapse border border-black text-xs text-black">
                <thead>
                  <tr className="bg-[#EFEFEF]">
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold w-8">م</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">التاريخ والوقت</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">المحكمة والدائرة</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">رقم القيد</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">ملف القضية والموكل</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">الحفظ الورقي</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">المطلوب / القرار</th>
                  </tr>
                </thead>
                <tbody>
                  {agenda.hearings.map((h, idx) => (
                    <tr key={`print-h-${h.id}`} className="break-inside-avoid">
                      <td className="border border-black px-2 py-1.5 text-center font-mono">{idx + 1}</td>
                      <td className="border border-black px-2 py-1.5">
                        <div>{formatCairoDateArabic(h.hearingDate)}</div>
                        <div className="font-semibold">
                          {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : h.timeLabel}
                        </div>
                      </td>
                      <td className="border border-black px-2 py-1.5">
                        <div className="font-semibold">{h.courtName}</div>
                        {h.circuit && <div>{h.circuit}</div>}
                      </td>
                      <td className="border border-black px-2 py-1.5">{h.docketLabel ?? h.proceedingLabel}</td>
                      <td className="border border-black px-2 py-1.5">
                        <div className="font-semibold">
                          <bdi dir="ltr">{h.matterFileCode}</bdi> — {h.matterTitle}
                        </div>
                        {h.clientNames.length > 0 && <div>الموكل: {h.clientNames.join('، ')}</div>}
                      </td>
                      <td className="border border-black px-2 py-1.5">{h.paperLocationName || '—'}</td>
                      <td className="border border-black px-2 py-1.5">{h.purpose || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* Table 2: Legal Deadlines */}
          <section className="space-y-2">
            <h2 className="text-base font-bold text-black border-b border-black pb-1">
              ثانياً: كشف المواعيد القانونية ({getPrintDeadlines(agenda).length})
            </h2>
            {getPrintDeadlines(agenda).length === 0 ? (
              <p className="text-xs text-black border border-black p-2.5">
                لا توجد مواعيد قانونية مدرجة خلال هذه الفترة.
              </p>
            ) : (
              <table className="w-full border-collapse border border-black text-xs text-black">
                <thead>
                  <tr className="bg-[#EFEFEF]">
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold w-8">م</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">تاريخ الاستحقاق</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">الحالة</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">البيان والإجراء القانوني</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">ملف القضية</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">المصدر وسند الاحتساب</th>
                  </tr>
                </thead>
                <tbody>
                  {getPrintDeadlines(agenda).map((d, idx) => (
                    <tr key={`print-d-${d.id}`} className="break-inside-avoid">
                      <td className="border border-black px-2 py-1.5 text-center font-mono">{idx + 1}</td>
                      <td className="border border-black px-2 py-1.5">
                        {d.dueDate ? (
                          <>
                            <div>{formatCairoDateArabic(d.dueDate)}</div>
                            <div>
                              {d.dueTime ? renderArabicTimeLabel(d.timeLabel) : d.timeLabel}
                            </div>
                          </>
                        ) : (
                          'غير محدد'
                        )}
                      </td>
                      <td className="border border-black px-2 py-1.5 font-semibold">
                        {DEADLINE_STATUS_LABELS[d.status]}
                        {d.isOverdue ? ' (متأخر)' : ''}
                      </td>
                      <td className="border border-black px-2 py-1.5 font-semibold">{d.title}</td>
                      <td className="border border-black px-2 py-1.5">
                        <bdi dir="ltr">{d.matterFileCode}</bdi> — {d.matterTitle}
                      </td>
                      <td className="border border-black px-2 py-1.5">
                        <div>{d.source || '—'}</div>
                        {d.basisNotes && <div>{d.basisNotes}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* Table 3: Procedural Tasks */}
          <section className="space-y-2">
            <h2 className="text-base font-bold text-black border-b border-black pb-1">
              ثالثاً: كشف المهام الإجرائية ({getPrintTasks(agenda).length})
            </h2>
            {getPrintTasks(agenda).length === 0 ? (
              <p className="text-xs text-black border border-black p-2.5">
                لا توجد مهام إجرائية مدرجة خلال هذه الفترة.
              </p>
            ) : (
              <table className="w-full border-collapse border border-black text-xs text-black">
                <thead>
                  <tr className="bg-[#EFEFEF]">
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold w-8">م</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">تاريخ الاستحقاق</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">الأولوية والحالة</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">بيان المهمة</th>
                    <th scope="col" className="border border-black px-2 py-1.5 text-right font-bold">ملف القضية</th>
                  </tr>
                </thead>
                <tbody>
                  {getPrintTasks(agenda).map((t, idx) => (
                    <tr key={`print-t-${t.id}`} className="break-inside-avoid">
                      <td className="border border-black px-2 py-1.5 text-center font-mono">{idx + 1}</td>
                      <td className="border border-black px-2 py-1.5">
                        {t.dueDate ? (
                          <>
                            {formatCairoDateArabic(t.dueDate)} ({t.dueTime ? renderArabicTimeLabel(t.timeLabel) : t.timeLabel})
                          </>
                        ) : (
                          'بدون تاريخ محدد'
                        )}
                      </td>
                      <td className="border border-black px-2 py-1.5">
                        {TASK_PRIORITY_LABELS[t.priority]} — {TASK_STATUS_LABELS[t.status]}
                        {t.isOverdue ? ' (متأخرة)' : ''}
                      </td>
                      <td className="border border-black px-2 py-1.5 font-semibold">{t.title}</td>
                      <td className="border border-black px-2 py-1.5">
                        {t.matterTitle ? (
                          <>
                            <bdi dir="ltr">{t.matterFileCode}</bdi> — {t.matterTitle}
                          </>
                        ) : (
                          'مهمة عامة للمكتب'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* Formal Document Footer */}
          <div className="pt-6 border-t border-black flex items-center justify-between text-xs text-black">
            <span>مراجعة واعتماد المحامي المسؤول: ........................................</span>
            <span>التوقيع: ........................................</span>
          </div>
        </div>
      )}

      {courtMode ? (
        <CourtModeSection
          agenda={courtAgenda}
          courtDate={courtDate}
          courtReturnUrl={buildCourtModeUrl({
            courtDate,
            courtId,
            includeCompleted,
            returnToUrl: courtReturnToUrl,
          })}
          isLoading={courtIsLoading}
          loadError={courtLoadError}
          onRetry={() => {
            void fetchCourtAgenda({
              nextDate: courtDate,
              nextCourtId: courtId,
              nextIncludeCompleted: includeCompleted,
            });
          }}
          onExit={exitCourtMode}
          viewLocked={viewLocked}
        />
      ) : (
        <>
          <AgendaNavTabs
            activeTab={view === 'month' ? 'calendar' : 'hearings'}
            onSelectTab={(tabId) => {
              if (tabId === 'calendar') {
                applyFilterChange({ view: 'month', selectedMonthDate: anchorDate });
              } else if (tabId === 'hearings') {
                applyFilterChange({ view: 'list' });
              }
            }}
          />

      <section aria-label="أدوات الأجندة" className="diwan-agenda-tools print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-lg lg:text-xl font-bold text-[#162E2A]">
              {view === 'month' ? 'التقويم الشهري' : 'جدول الجلسات والمواعيد'}
            </h1>
            <p className="text-sm text-[#586E68]">بتوقيت القاهرة</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
              <button
                ref={courtTriggerRef}
                type="button"
                data-testid="agenda-court-mode-button"
                onClick={() => {
                  const priorUrl = buildAgendaUrl({
                    view,
                    anchorDate,
                    selectedMonthDate,
                    courtId,
                    itemType,
                    includeCompleted,
                  });
                  const savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
                  rememberAgendaScroll(priorUrl, savedScrollY);
                  courtReturnContextRef.current = {
                    view,
                    anchorDate,
                    selectedMonthDate,
                    courtId,
                    itemType,
                    includeCompleted,
                    scrollY: savedScrollY,
                  };
                  setCourtReturnToUrl(priorUrl);
                  const targetDate = agenda?.cairoToday ?? anchorDate;
                  setCourtDate(targetDate);
                  courtModeRef.current = true;
                  setCourtMode(true);
                  const courtUrl = buildCourtModeUrl({
                    courtDate: targetDate,
                    courtId,
                    includeCompleted,
                    returnToUrl: priorUrl,
                  });
                  if (typeof window !== 'undefined' && window.location.pathname === '/agenda') {
                    window.history.pushState({ diwanCourtMode: true }, '', courtUrl);
                  }
                  void fetchCourtAgenda({
                    nextDate: targetDate,
                    nextCourtId: courtId,
                    nextIncludeCompleted: includeCompleted,
                  });
                }}
                className="px-3 py-2 bg-white hover:bg-[#F5F9F6] text-[#162E2A] text-sm font-semibold rounded-[10px] border border-[#D7E0D9] min-h-[44px] max-w-full inline-flex flex-wrap items-center justify-center gap-1.5 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
              >
                <IconCourt className="w-4 h-4 text-[#15594B] shrink-0" />
                <span className="break-words">وضع المحكمة</span>
              </button>
              <button
                type="button"
                data-testid="agenda-refresh-button"
                title="تحديث"
                onClick={handleRetry}
                disabled={isLoading}
                className="px-2.5 py-2 bg-white hover:bg-[#F5F9F6] text-[#162E2A] text-sm font-semibold rounded-[10px] border border-[#D7E0D9] min-h-[44px] max-w-full inline-flex flex-wrap items-center justify-center gap-1.5 disabled:opacity-50 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
              >
                <IconRefresh className="w-4 h-4 text-[#15594B] shrink-0" />
                <span className="max-lg:sr-only">تحديث</span>
              </button>
          </div>
        </div>
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full" role="group" aria-label="طريقة عرض الأجندة">
            {(
              [
                { id: 'list', label: 'قائمة', testId: 'agenda-view-list' },
                { id: 'day', label: 'يوم', testId: 'agenda-view-day' },
                { id: 'week', label: 'أسبوع', testId: 'agenda-view-week' },
                { id: 'month', label: 'شهر', testId: 'agenda-view-month' },
              ] as const
            ).map((opt) => {
              const isSelected = normalizedRangeView === opt.id;
              return (
              <button
                key={opt.id}
                type="button"
                data-testid={opt.testId}
                aria-pressed={isSelected}
                onClick={() => applyFilterChange({ view: opt.id })}
                className={`relative isolate px-2.5 lg:px-4 py-2 min-w-[44px] rounded-[9px] text-sm font-bold border transition-colors min-h-[44px] diwan-pressable focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                  isSelected
                    ? 'text-white border-[#15594B]'
                    : 'bg-white text-[#182E2A] border-[#E1E5DF] hover:bg-[#F7F8F5]'
                }`}
              >
                {isSelected && (
                  <span
                    ref={rangeIndicatorRef}
                    aria-hidden="true"
                    className="absolute inset-0 -z-10 rounded-[8px] bg-[#15594B] pointer-events-none"
                  />
                )}
                {opt.label}
              </button>
              );
            })}
          </div>
          <button
            type="button"
            aria-expanded={toolsOpen}
            aria-controls="agenda-extra-tools"
            data-testid="agenda-tools-toggle"
            onClick={() => setToolsOpen((open) => !open)}
            className="diwan-tool-toggle lg:hidden"
          >
            التاريخ والفلاتر والطباعة
            <span aria-hidden="true">{toolsOpen ? '−' : '+'}</span>
          </button>
          {activeFilters && (
            <p data-testid="agenda-active-filters" className="lg:hidden text-sm font-semibold text-[#15594B] [overflow-wrap:anywhere]">
              التصفية الحالية · {activeFilters}
            </p>
          )}
        </div>
        <DiwanDisclosure
          open={toolsOpen}
          id="agenda-extra-tools"
          alwaysVisibleQuery="(min-width: 1024px)"
          alwaysVisibleClass="lg:block"
          className="space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
              <button
                type="button"
                data-testid="agenda-prev-period"
                onClick={() => stepPeriod(-1)}
                className="px-3.5 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                → السابق
              </button>
              <label htmlFor="agenda-date-input" className="sr-only">
                تاريخ الأجندة المرجعي
              </label>
              <ArabicDateField
                id="agenda-date-input"
                dataTestId="agenda-date-input"
                value={anchorDate}
                compact
                clearable={false}
                onChange={(nextIso) => {
                  if (nextIso) applyFilterChange({ anchorDate: nextIso });
                }}
                className="w-full sm:w-[12.5rem]"
                inputClassName="border-[#74877E]"
              />
              <button
                type="button"
                data-testid="agenda-next-period"
                onClick={() => stepPeriod(1)}
                className="px-3.5 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                التالي ←
              </button>
              {agenda && (
                <button
                  type="button"
                  onClick={() => applyFilterChange({ anchorDate: agenda.cairoToday })}
                  className="px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#15594B] text-sm font-bold rounded-[9px] border border-[#15594B]/40 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  اليوم
                </button>
              )}
            </div>
            <Link
              href={buildCourtRollHref({
                view,
                anchorDate,
                selectedMonthDate,
                courtId,
                itemType,
                includeCompleted,
                agenda,
              })}
              data-testid="agenda-court-roll-button"
              className="inline-flex w-full sm:w-auto min-h-[44px] max-w-full items-center justify-center gap-1.5 px-4 py-2 bg-[#15594B] hover:bg-[#0D473B] text-white text-sm font-bold rounded-[10px] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
            >
              <IconPrint className="w-4 h-4 shrink-0" />
              <span className="min-w-0 break-words">طباعة رول الجلسات</span>
            </Link>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3 border-t border-[#E8F2ED] min-w-0 max-w-full">
            <div className="space-y-1 min-w-0">
              <label htmlFor="agenda-filter-court" className="block text-sm font-bold text-[#182E2A]">
                المحكمة
              </label>
              <select
                id="agenda-filter-court"
                data-testid="agenda-filter-court"
                value={courtId}
                onChange={(e) => applyFilterChange({ courtId: e.target.value })}
                className="w-full min-w-0 max-w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px]"
              >
                <option value="">كل المحاكم</option>
                {(agenda?.availableCourts ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1 min-w-0">
              <label htmlFor="agenda-filter-type" className="block text-sm font-bold text-[#182E2A]">
                النوع
              </label>
              <select
                id="agenda-filter-type"
                data-testid="agenda-filter-type"
                value={itemType}
                onChange={(e) =>
                  applyFilterChange({ itemType: e.target.value as 'ALL' | AgendaItemType })
                }
                className="w-full min-w-0 max-w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px]"
              >
                <option value="ALL">الكل (جلسات ومواعيد ومهام)</option>
                <option value="HEARING">الجلسات فقط</option>
                <option value="DEADLINE">المواعيد القانونية فقط</option>
                <option value="TASK">المهام فقط</option>
              </select>
            </div>

            <div className="flex items-end">
              <label className="flex items-center gap-2.5 cursor-pointer min-h-[44px] px-2">
                <input
                  type="checkbox"
                  checked={includeCompleted}
                  onChange={(e) => applyFilterChange({ includeCompleted: e.target.checked })}
                  className="w-5 h-5 text-[#15594B] rounded border-[#7B909B]"
                />
                <span className="text-sm font-semibold text-[#182E2A]">إظهار العناصر المنتهية</span>
              </label>
            </div>
          </div>
        </DiwanDisclosure>
      </section>

      {/* Body States (Screen-only; print uses the dedicated Word-style roll above) */}
      <div className="print:hidden">
        {isLoading ? (
          <div data-testid="agenda-loading-state" className="bg-white rounded-[9px] border border-[#E1E5DF] p-8">
            <LoadingIndicator label="جارٍ تحميل الأجندة..." />
          </div>
        ) : loadError || !agenda ? (
          <div data-testid="agenda-error-state">
            <div
              role="alert"
              data-testid="error-container"
              className="bg-white rounded-[9px] border border-red-200 p-6 sm:p-8 text-center space-y-4 shadow-xs"
            >
              <div
                className="w-12 h-12 mx-auto rounded-[9px] bg-red-50 border border-red-200 flex items-center justify-center text-[#A4262C] select-none"
                aria-hidden="true"
              >
                <IconWarning className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-bold text-[#182E2A]">تعذر تحميل الأجندة</h2>
                <p className="text-sm text-[#586B65] max-w-md mx-auto leading-relaxed">
                  {loadError || 'حدث خطأ أثناء الاتصال بالخادم. يرجى المحاولة مجدداً.'}
                </p>
              </div>
              <div className="pt-2">
                <button
                  type="button"
                  data-testid="agenda-error-retry-button"
                  onClick={handleRetry}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2 min-h-[44px] min-w-[44px]"
                >
                  إعادة المحاولة
                </button>
              </div>
            </div>
          </div>
        ) : !hasAnyAgendaData(agenda) ? (
          <div data-testid="agenda-empty-state">
            <EmptyStateContainer
              title="لا توجد بنود في هذه الفترة"
              description="لا توجد جلسات أو مواعيد قانونية أو مهام مطابقة للفترة أو الفلاتر المحددة."
              action={
                courtId || itemType !== 'ALL' || includeCompleted || view !== 'list' || anchorDate !== agenda.cairoToday ? (
                  <button
                    type="button"
                    onClick={() =>
                      applyFilterChange({
                        view: 'list',
                        anchorDate: agenda.cairoToday,
                        courtId: '',
                        itemType: 'ALL',
                        includeCompleted: false,
                      })
                    }
                    className="px-4 py-2 bg-[#15594B] text-white text-sm font-bold rounded-[9px] min-h-[44px]"
                  >
                    غيّر الفلاتر
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <AgendaResultsSection
            agenda={agenda}
            view={view}
            selectedMonthDate={selectedMonthDate}
            onSelectMonthDate={(dateStr) => {
              setSelectedMonthDate(dateStr);
              if (typeof window !== 'undefined' && window.location.pathname === '/agenda') {
                window.history.replaceState(
                  window.history.state,
                  '',
                  buildAgendaUrl({
                    view,
                    anchorDate,
                    selectedMonthDate: dateStr,
                    courtId,
                    itemType,
                    includeCompleted,
                  })
                );
              }
            }}
            onSelectDay={(dateStr) => applyFilterChange({ view: 'day', anchorDate: dateStr })}
            onStepMonth={(dir) => {
              const nextDate = shiftCairoMonth(anchorDate, dir);
              setMonthSlide((prev) => ({ dir: dir > 0 ? 'next' : 'prev', seq: prev.seq + 1 }));
              applyFilterChange({ view: 'month', anchorDate: nextDate, selectedMonthDate: nextDate });
            }}
            monthSlide={monthSlide}
            onJumpToday={() => {
              const today = agenda.cairoToday;
              setMonthSlide({ dir: null, seq: 0 });
              applyFilterChange({ view: 'month', anchorDate: today, selectedMonthDate: today });
            }}
            buildGroupedByDate={buildGroupedByDate}
            renderDayBucketContent={renderDayBucketContent}
            renderAgendaItemCard={renderAgendaItemCard}
          />
        )}
      </div>
      </>
      )}
    </div>
  );
}

function CourtModeSection({
  agenda,
  courtDate,
  courtReturnUrl,
  isLoading,
  loadError,
  onRetry,
  onExit,
  viewLocked,
}: {
  agenda: AgendaDTO | null;
  courtDate: string;
  courtReturnUrl: string;
  isLoading: boolean;
  loadError: string | null;
  onRetry: () => void;
  onExit: () => void;
  viewLocked: boolean;
}) {
  const hearingMap = new Map<string, AgendaHearingItemDTO>();
  if (agenda) {
    for (const h of agenda.timedHearings) hearingMap.set(h.id, h);
    for (const h of agenda.untimedHearings) if (!hearingMap.has(h.id)) hearingMap.set(h.id, h);
    for (const h of agenda.hearings) if (!hearingMap.has(h.id)) hearingMap.set(h.id, h);
  }
  const hearings = Array.from(hearingMap.values());
  const displayDate = agenda?.anchorDate ?? courtDate;
  const sectionRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (viewLocked) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && sectionRef.current?.contains(active)) return;
    headingRef.current?.focus({ preventScroll: true });
  }, [viewLocked]);

  return (
    <section
      ref={sectionRef}
      data-testid="court-mode-view"
      aria-label="وضع المحكمة"
      className="max-w-[800px] mx-auto space-y-[18px] print:hidden diwan-arrive"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <IconCourt className="w-6 h-6 text-[#15594B]" />
            <h1
              ref={headingRef}
              tabIndex={-1}
              className="text-[1.5rem] max-[739px]:text-[1.28rem] font-bold text-[#162E2A] focus:outline-none focus-visible:outline-[3px] focus-visible:outline-[#B67A21]"
            >
              وضع المحكمة
            </h1>
          </div>
          {displayDate && (
            <p className="text-[0.9rem] text-[#586E68]">
              {formatCairoDateArabic(displayDate)} (<bdi dir="ltr">{displayDate}</bdi>) — عرض مركّز لجلسات اليوم
            </p>
          )}
        </div>

        <button
          type="button"
          data-testid="court-mode-exit-button"
          onClick={onExit}
          className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F5F9F6] text-[0.92rem] font-semibold text-[#162E2A] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21]"
        >
          <IconBack className="w-4 h-4 text-[#15594B]" />
          <span>العودة للمكتب</span>
        </button>
      </div>

      {isLoading ? (
        <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-10">
          <LoadingIndicator label="جارٍ تحميل جلسات اليوم..." />
        </div>
      ) : loadError || !agenda ? (
        <div role="alert" className="bg-white border border-[#A83828]/35 rounded-[16px] p-6 text-center space-y-3">
          <p className="text-sm font-semibold text-[#A83828]">{loadError || 'تعذر تحميل جلسات المحكمة.'}</p>
          <button
            type="button"
            onClick={onRetry}
            className="min-h-[44px] px-4 rounded-[10px] bg-[#15594B] text-white text-sm font-bold"
          >
            إعادة المحاولة
          </button>
        </div>
      ) : hearings.length === 0 ? (
        <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-10 text-center space-y-2">
          <IconCourt className="w-10 h-10 mx-auto text-[#A3BFB5]" />
          <h2 className="text-base font-bold text-[#162E2A]">لا توجد جلسات مسجّلة في هذا اليوم</h2>
          <p className="text-sm text-[#586E68]">اضغط «العودة للمكتب» لعرض باقي الأجندة أو أيام أخرى.</p>
        </div>
      ) : (
        <div className="grid gap-[18px]">
          {hearings.map((h) => (
            <article
              key={h.id}
              data-testid={`court-hearing-card-${h.id}`}
              className="bg-white border border-[#DFE6DF] rounded-[16px] p-5 max-[739px]:p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#E9EDE7]">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`text-[0.88rem] font-bold px-2.5 py-1 rounded-[8px] ${
                      h.hearingTime
                        ? 'bg-[#E9F3ED] text-[#15594B]'
                        : 'bg-[#FFF1DA] text-[#895613]'
                    }`}
                  >
                    {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : 'بدون ساعة محددة'}
                  </span>
                  <span className="text-xs font-semibold px-2 py-0.5 rounded-[7px] bg-[#EFF2EF] text-[#586E68]">
                    {HEARING_STATUS_LABELS[h.status]}
                  </span>
                </div>
                <bdi dir="ltr" className="text-sm font-mono font-semibold text-[#15594B]">
                  {h.matterFileCode}
                </bdi>
              </div>

              <div className="space-y-1.5">
                <h2 className="text-[1.15rem] font-bold text-[#162E2A] [overflow-wrap:anywhere]">
                  {h.matterTitle}
                </h2>
                <div className="text-[0.95rem] text-[#162E2A]">
                  <strong>{h.courtName}</strong>
                  {h.circuit ? ` • ${h.circuit}` : ''}
                </div>
                <div className="text-[0.9rem] text-[#586E68] flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>
                    رقم القيد:{' '}
                    <span dir="rtl" className="text-[#162E2A] font-medium">
                      {h.proceedingInstance && <>{PROCEEDING_INSTANCE_LABELS[h.proceedingInstance]} · </>}
                      {renderIsolatedProceedingLabel(h.docketLabel ?? h.proceedingLabel)}
                    </span>
                  </span>
                  {h.clientNames.length > 0 && (
                    <span>الموكل: <strong className="text-[#162E2A]">{h.clientNames.join('، ')}</strong></span>
                  )}
                  {h.paperLocationName && (
                    <span>الحفظ الورقي: <strong className="text-[#162E2A]">{h.paperLocationName}</strong></span>
                  )}
                </div>
                {h.purpose && (
                  <p className="text-[0.9rem] font-semibold text-[#895613] bg-[#FFF1DA]/60 border border-[#EFCE89] rounded-[10px] px-3 py-2">
                    المطلوب قبل الجلسة: {h.purpose}
                  </p>
                )}
              </div>

              <div className="pt-2 flex flex-wrap items-center gap-2.5">
                <Link
                  href={`/hearings/${h.id}/result?returnTo=${encodeURIComponent(courtReturnUrl)}`}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-sm font-bold diwan-pressable flex-1 sm:flex-none"
                >
                  <IconGavel className="w-4 h-4" />
                  <span>تسجيل النتيجة</span>
                </Link>
                <Link
                  href={`/matters/${h.matterId}`}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F5F9F6] text-[#162E2A] text-sm font-semibold diwan-pressable flex-1 sm:flex-none"
                >
                  <IconFolder className="w-4 h-4 text-[#15594B]" />
                  <span>فتح الملف</span>
                </Link>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function AgendaResultsSection({
  agenda,
  view,
  selectedMonthDate,
  onSelectMonthDate,
  onSelectDay,
  onStepMonth,
  monthSlide,
  onJumpToday,
  buildGroupedByDate,
  renderDayBucketContent,
  renderAgendaItemCard,
}: {
  agenda: AgendaDTO;
  view: AgendaViewMode;
  selectedMonthDate: string;
  onSelectMonthDate: (dateStr: string) => void;
  onSelectDay: (dateStr: string) => void;
  onStepMonth: (dir: -1 | 1) => void;
  monthSlide?: { dir: 'next' | 'prev' | null; seq: number };
  onJumpToday: () => void;
  buildGroupedByDate: (dto: AgendaDTO) => {
    byDate: Map<string, { timed: RenderableAgendaItem[]; untimed: RenderableAgendaItem[] }>;
    renderedIds: { hearings: Set<string>; deadlines: Set<string>; tasks: Set<string> };
  };
  renderDayBucketContent: (
    dateStr: string,
    bucket: { timed: RenderableAgendaItem[]; untimed: RenderableAgendaItem[] },
    useUnknownGroupTestId: boolean
  ) => React.ReactNode;
  renderAgendaItemCard: (item: RenderableAgendaItem) => React.ReactNode;
}) {
  const { byDate, renderedIds } = buildGroupedByDate(agenda);

  const outsideOverdueDeadlines = agenda.overdueDeadlines.filter(
    (d) => !renderedIds.deadlines.has(d.id)
  );
  const outsideOverdueTasks = agenda.overdueTasks.filter(
    (t) => !renderedIds.tasks.has(t.id)
  );

  const sortedListDates = Array.from(byDate.keys()).sort();
  const weekDates = listCairoDateRange(agenda.rangeStart, agenda.rangeEnd);
  const monthGrid = buildSaturdayMonthGrid(agenda.anchorDate);
  const effectiveSelectedDate =
    selectedMonthDate >= monthGrid.monthStart && selectedMonthDate <= monthGrid.monthEnd
      ? selectedMonthDate
      : agenda.anchorDate;
  const selectedDayBucket = byDate.get(effectiveSelectedDate) ?? { timed: [], untimed: [] };
  const selectedDayHearings = [
    ...selectedDayBucket.timed.filter((i) => i.kind === 'HEARING'),
    ...selectedDayBucket.untimed.filter((i) => i.kind === 'HEARING'),
  ];
  const selectedDayDeadlines = [
    ...selectedDayBucket.timed.filter((i) => i.kind === 'DEADLINE'),
    ...selectedDayBucket.untimed.filter((i) => i.kind === 'DEADLINE'),
  ];
  const selectedDayTasks = [
    ...selectedDayBucket.timed.filter((i) => i.kind === 'TASK'),
    ...selectedDayBucket.untimed.filter((i) => i.kind === 'TASK'),
  ];
  const dayBucket = byDate.get(agenda.anchorDate);

  return (
    <div className="space-y-6">
      {agenda.sameDayCourtConflicts.length > 0 && (
        <details
          key={agenda.view + agenda.anchorDate}
          className="rounded-xl border border-[#EACA88] bg-[#FBF3DF] text-[#805C24] text-sm"
          data-testid="multi-court-days"
        >
          <summary className="cursor-pointer min-h-[44px] px-4 py-3 font-bold focus-visible:ring-2 rounded-xl">
            جلسات في أكثر من محكمة · عدد الأيام {(agenda.conflictDaysTotal ?? agenda.sameDayCourtConflicts.length).toLocaleString('ar-EG')}
          </summary>
          {(agenda.conflictDaysTotal ?? 0) > agenda.sameDayCourtConflicts.length && (
            <p className="px-4">معروض أول {agenda.sameDayCourtConflicts.length.toLocaleString('ar-EG')} يوم. حدّد فترة أقصر لبقية الأيام.</p>
          )}
          <ul className="divide-y divide-[#EACA88] px-4">
            {agenda.sameDayCourtConflicts.map(day => {
              const ids = new Set(day.hearingIds);
              const hearings = agenda.hearings.filter(h => ids.has(h.id));
              const byTime = new Map<string, Set<string>>();
              for (const h of hearings) {
                if (!h.hearingTime) continue;
                const courts = byTime.get(h.hearingTime) ?? new Set<string>();
                courts.add(h.courtId);
                byTime.set(h.hearingTime, courts);
              }
              return (
                <li key={day.date} className="py-2">
                  <h3 className="font-bold">{formatCairoDateArabic(day.date)}</h3>
                  {day.fullDay && (
                    <div className="flex flex-wrap items-center gap-x-3">
                      <span>{day.courtNames.join('، ')}</span>
                      {day.fullDay.simultaneousTimes.length > 0 && (
                        <strong>جلسات في نفس الوقت بمحاكم مختلفة ({day.fullDay.simultaneousTimes.length.toLocaleString('ar-EG')})</strong>
                      )}
                      <Link className="inline-flex min-h-[44px] items-center underline" prefetch={false}
                        href={`/today?list=court-day&date=${day.date}`}>
                        كل جلسات هذا اليوم ({day.fullDay.total.toLocaleString('ar-EG')})
                      </Link>
                    </div>
                  )}
                  <ul className="flex flex-wrap gap-x-4">
                    {hearings.map(h => (
                      <li key={h.id} className="min-w-0">
                        <Link href={`/hearings/${h.id}`} prefetch={false}
                          className="inline-flex min-h-[44px] max-w-full items-center gap-1 flex-wrap underline focus-visible:ring-2 [overflow-wrap:anywhere]">
                          {h.courtName} · <bdi dir="ltr">{h.matterFileCode}</bdi> · {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : h.timeLabel}
                          {h.hearingTime && (day.fullDay?.simultaneousTimes.includes(h.hearingTime) || (byTime.get(h.hearingTime)?.size ?? 0) > 1) && (
                            <strong>نفس وقت جلسة في محكمة أخرى</strong>
                          )}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        </details>
      )}

      {agenda.truncated && (
        <div
          role="alert"
          data-testid="agenda-truncated-warning"
          className="p-3.5 bg-[#FBF3DF] border border-[#EACA88] text-[#805C24] rounded-[9px] text-sm font-semibold flex items-center gap-2"
        >
          <IconWarning className="w-4 h-4 shrink-0" />
          <span>
            تنبيه: يحتوي أحد الأقسام على أكثر من 200 بند؛ تم عرض أول 200 بند فقط. يُنصح بتضييق نطاق التاريخ أو الفلاتر لعرض جميع البنود.
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold text-[#435E56]" data-testid="agenda-range-summary">
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <IconCalendar className="w-4 h-4 text-[#15594B]" />
          <span>{formatCairoDateArabic(agenda.rangeStart)}<bdi className="sr-only" dir="ltr">{agenda.rangeStart}</bdi></span>
          {agenda.rangeEnd !== agenda.rangeStart && (
            <span>حتى {formatCairoDateArabic(agenda.rangeEnd)}<bdi className="sr-only" dir="ltr">{agenda.rangeEnd}</bdi></span>
          )}
        </div>
        {agenda.hearings.some((h) => !h.hearingTime) && (
          <span className="bg-[#FFF1DA] text-[#80500F] rounded-lg px-2 py-1">
            جلسات دون ساعة محددة ضمن المعروض · {agenda.hearings.filter((h) => !h.hearingTime).length}
          </span>
        )}
      </div>

      {(outsideOverdueDeadlines.length > 0 || outsideOverdueTasks.length > 0) && (
        <section
          aria-label="أعمال متأخرة عن تاريخها"
          className="bg-red-50/60 border border-[#A4262C]/40 rounded-[9px] p-4 space-y-3"
        >
          <h2 className="text-lg font-bold text-[#A4262C] flex items-center gap-2">
            <IconWarning className="w-5 h-5" />
            <span>مواعيد ومهام متأخرة مفتوحة ({outsideOverdueDeadlines.length + outsideOverdueTasks.length})</span>
          </h2>
          <div className="space-y-2.5">
            {outsideOverdueDeadlines.map((d) =>
              renderAgendaItemCard({ kind: 'DEADLINE', sortTime: d.dueTime, data: d })
            )}
            {outsideOverdueTasks.map((t) =>
              renderAgendaItemCard({ kind: 'TASK', sortTime: t.dueTime, data: t })
            )}
          </div>
        </section>
      )}

      {(view === 'day' || view === 'today') && (
        <section className="space-y-4" aria-label="عرض اليوم">
          <h2 className="text-lg font-bold text-[#182E2A] pb-2 border-b border-[#E1E5DF]">
            {formatCairoDateArabic(agenda.anchorDate)} (<bdi dir="ltr">{agenda.anchorDate}</bdi>)
          </h2>
          {!dayBucket || (dayBucket.timed.length === 0 && dayBucket.untimed.length === 0) ? (
            <p className="text-sm text-[#586B65] bg-white p-5 rounded-[9px] border border-[#E1E5DF]">
              لا توجد جلسات أو بنود مؤرخة في هذا اليوم.
            </p>
          ) : (
            renderDayBucketContent(agenda.anchorDate, dayBucket, true)
          )}
        </section>
      )}

      {view === 'list' && (
        <section className="space-y-6" aria-label="عرض القائمة">
          {sortedListDates.length === 0 ? (
            <p className="text-sm text-[#586B65] bg-white p-5 rounded-[9px] border border-[#E1E5DF]">
              لا توجد بنود مؤرخة في القائمة القادمة.
            </p>
          ) : (
            sortedListDates.map((dateStr) => {
              const bucket = byDate.get(dateStr)!;
              const isToday = dateStr === agenda.cairoToday;
              return (
                <section
                  key={dateStr}
                  data-testid={`agenda-day-group-${dateStr}`}
                  className="space-y-3"
                >
                  <h2 className="text-lg font-bold text-[#182E2A] pb-1.5 border-b border-[#E1E5DF] flex flex-wrap items-center gap-2">
                    <span>{formatCairoDateArabic(dateStr)}</span>
                    <bdi dir="ltr" className="text-sm font-mono text-[#586B65]">
                      ({dateStr})
                    </bdi>
                    {isToday && (
                      <span className="text-xs font-bold px-2.5 py-0.5 rounded bg-[#15594B] text-white">
                        اليوم
                      </span>
                    )}
                  </h2>
                  {renderDayBucketContent(dateStr, bucket, true)}
                </section>
              );
            })
          )}
        </section>
      )}

      {view === 'week' && (
        <section className="space-y-4" aria-label="عرض الأسبوع">
          <div className="grid grid-cols-1 gap-4">
            {weekDates.map((dateStr) => {
              const bucket = byDate.get(dateStr) ?? { timed: [], untimed: [] };
              const isToday = dateStr === agenda.cairoToday;
              return (
                <section
                  key={dateStr}
                  data-testid={`agenda-week-day-${dateStr}`}
                  className={`bg-white rounded-[9px] border p-4 space-y-3 ${
                    isToday ? 'border-[#15594B] ring-1 ring-[#15594B]/30' : 'border-[#E1E5DF]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E8F2ED]">
                    <h2 className="text-base font-bold text-[#182E2A] flex items-center gap-2">
                      <span>{formatCairoDateArabic(dateStr)}</span>
                      <bdi dir="ltr" className="text-sm font-mono text-[#586B65]">
                        ({dateStr})
                      </bdi>
                    </h2>
                    {isToday && (
                      <span className="text-xs font-bold px-2.5 py-0.5 rounded bg-[#15594B] text-white">
                        اليوم
                      </span>
                    )}
                  </div>
                  {bucket.timed.length === 0 && bucket.untimed.length === 0 ? (
                    <p className="text-sm text-[#586B65]">لا توجد بنود مجدولة في هذا اليوم.</p>
                  ) : (
                    renderDayBucketContent(dateStr, bucket, true)
                  )}
                </section>
              );
            })}
          </div>
        </section>
      )}

      {view === 'month' && (
        <section
          aria-label="التقويم الشهري"
          className="grid grid-cols-1 min-[740px]:grid-cols-[minmax(330px,1fr)_minmax(0,1.8fr)] gap-4 min-[1031px]:gap-5 items-start"
        >
          {/* Side Calendar Grid (Saturday-first, truthful event dots from returned range only) */}
          <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-4 space-y-3 min-w-0 max-w-full overflow-hidden">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-label="الشهر السابق"
                onClick={() => onStepMonth(-1)}
                className="w-10 h-10 min-w-[44px] min-h-[44px] rounded-[10px] hover:bg-[#EAF1EB] inline-flex items-center justify-center text-[#162E2A] diwan-pressable"
              >
                <IconChevronRight className="w-5 h-5" />
              </button>
              <h2 className="text-[1rem] font-bold text-[#162E2A]">{monthGrid.monthLabel}</h2>
              <button
                type="button"
                aria-label="الشهر التالي"
                onClick={() => onStepMonth(1)}
                className="w-10 h-10 min-w-[44px] min-h-[44px] rounded-[10px] hover:bg-[#EAF1EB] inline-flex items-center justify-center text-[#162E2A] diwan-pressable"
              >
                <IconChevronLeft className="w-5 h-5" />
              </button>
            </div>

            <div
              role="region"
              tabIndex={0}
              aria-label="أيام الشهر"
              className="overflow-x-auto max-w-full focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 rounded-[10px]"
            >
              <div
                key={`${monthGrid.monthStart}-${monthSlide?.seq ?? 0}`}
                className={`grid grid-cols-[repeat(7,minmax(max(44px,3rem),1fr))] w-max min-w-full gap-y-1 text-center ${
                  monthSlide?.dir === 'next'
                    ? 'diwan-month-slide-next'
                    : monthSlide?.dir === 'prev'
                      ? 'diwan-month-slide-prev'
                      : ''
                }`}
              >
                {WEEKDAY_NAMES_SAT_FIRST.map((dayName) => (
                  <div key={dayName} className="py-1 text-[0.78rem] font-semibold text-[#586E68]">
                    {dayName}
                  </div>
                ))}

                {monthGrid.days.map((day) => {
                  const isToday = day.date === agenda.cairoToday;
                  const isSelected = day.date === effectiveSelectedDate;
                  // Show event dots strictly for returned open items inside the active month range.
                  const dayItems = day.inMonth ? byDate.get(day.date) : undefined;
                  const hasHearing =
                    Boolean(dayItems?.timed.some((i) => i.kind === 'HEARING')) ||
                    Boolean(dayItems?.untimed.some((i) => i.kind === 'HEARING'));
                  const hasDeadline =
                    Boolean(dayItems?.timed.some((i) => i.kind === 'DEADLINE')) ||
                    Boolean(dayItems?.untimed.some((i) => i.kind === 'DEADLINE'));
                  const hasTask =
                    Boolean(dayItems?.timed.some((i) => i.kind === 'TASK')) ||
                    Boolean(dayItems?.untimed.some((i) => i.kind === 'TASK'));

                  return (
                    <button
                      key={day.date}
                      type="button"
                      data-testid={`agenda-month-day-${day.date}`}
                      aria-label={formatCairoDateArabic(day.date)}
                      aria-pressed={isSelected}
                      onClick={() => {
                        if (!day.inMonth) {
                          onSelectDay(day.date);
                          return;
                        }
                        onSelectMonthDate(day.date);
                      }}
                      className={`relative min-h-[45px] min-w-[44px] rounded-[10px] inline-flex items-center justify-center text-[0.9rem] font-medium diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-1 ${
                        isSelected
                          ? 'bg-[#102F2B] text-white font-bold opacity-100'
                          : isToday
                            ? 'outline outline-1 outline-[#76978C] text-[#15594B] font-bold hover:bg-[#E9F3ED]'
                            : day.inMonth
                              ? 'text-[#162E2A] hover:bg-[#F5F9F6]'
                              : 'text-[#586E68] opacity-50 hover:bg-[#F5F9F6]'
                      }`}
                    >
                      <span><bdi dir="ltr">{day.dayNumber}</bdi></span>
                      {(hasHearing || hasDeadline || hasTask) && (
                        <span className="absolute bottom-1 flex items-center gap-[2px]" aria-hidden="true">
                          {hasHearing && <i className="w-1.5 h-1.5 rounded-full bg-[#3EA585]" />}
                          {hasDeadline && <i className="w-1.5 h-1.5 rounded-full bg-[#D98441]" />}
                          {hasTask && <i className="w-1.5 h-1.5 rounded-full bg-[#9876CF]" />}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 pt-2 border-t border-[#E9EDE7] text-[0.8rem] text-[#586E68]">
              <span className="inline-flex items-center gap-1.5">
                <i className="w-2 h-2 rounded-full bg-[#3EA585]" aria-hidden="true" />
                <span>جلسة</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i className="w-2 h-2 rounded-full bg-[#D98441]" aria-hidden="true" />
                <span>ميعاد</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i className="w-2 h-2 rounded-full bg-[#9876CF]" aria-hidden="true" />
                <span>مهمة</span>
              </span>
            </div>

            <button
              type="button"
              data-testid="calendar-jump-today"
              onClick={onJumpToday}
              className="w-full min-h-[44px] rounded-[10px] border border-[#D7E0D9] bg-[#F5F6F2] hover:bg-[#E9F3ED] text-[#15594B] text-[0.88rem] font-semibold diwan-pressable"
            >
              الرجوع لليوم
            </button>
          </div>

          {/* Selected Day Details Panel (existing secondary detail surface) */}
          <div
            data-testid="agenda-selected-day-panel"
            className="space-y-4 min-w-0 diwan-side-panel-update"
            key={effectiveSelectedDate}
          >
            <div className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 py-3.5 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[1.1rem] font-bold text-[#162E2A]">
                {formatCairoDateArabic(effectiveSelectedDate)}
              </h2>
              <bdi dir="ltr" className="text-xs font-mono text-[#586E68]">
                {effectiveSelectedDate}
              </bdi>
            </div>

            {selectedDayHearings.length === 0 &&
            selectedDayDeadlines.length === 0 &&
            selectedDayTasks.length === 0 ? (
              <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-8 text-center text-[0.9rem] text-[#586E68]">
                لا توجد جلسات أو مواعيد قانونية أو مهام في هذا اليوم.
              </div>
            ) : (
              <div className="space-y-4">
                {selectedDayHearings.length > 0 && (
                  <div className="space-y-2.5">
                    <h3 className="text-sm font-bold text-[#15594B] flex items-center gap-1.5">
                      <IconGavel className="w-4 h-4" />
                      <span>الجلسات ({selectedDayHearings.length})</span>
                    </h3>
                    {selectedDayHearings.map(renderAgendaItemCard)}
                  </div>
                )}
                {selectedDayDeadlines.length > 0 && (
                  <div className="space-y-2.5">
                    <h3 className="text-sm font-bold text-[#895613] flex items-center gap-1.5">
                      <IconDeadline className="w-4 h-4" />
                      <span>المواعيد القانونية ({selectedDayDeadlines.length})</span>
                    </h3>
                    {selectedDayDeadlines.map(renderAgendaItemCard)}
                  </div>
                )}
                {selectedDayTasks.length > 0 && (
                  <div className="space-y-2.5">
                    <h3 className="text-sm font-bold text-[#162E2A] flex items-center gap-1.5">
                      <IconTask className="w-4 h-4 text-[#15594B]" />
                      <span>المهام ({selectedDayTasks.length})</span>
                    </h3>
                    {selectedDayTasks.map(renderAgendaItemCard)}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {agenda.draftDeadlines.length > 0 && (
        <section
          aria-label="مواعيد قانونية مسودة تحتاج مراجعة"
          className="bg-[#FFFDF9] border border-[#EACA88] rounded-[9px] p-4 space-y-3"
        >
          <h2 className="text-lg font-bold text-[#805C24] flex items-center gap-2">
            <IconWarning className="w-5 h-5" />
            <span>مواعيد قانونية مسودة تحتاج مراجعة واعتماد ({agenda.draftDeadlines.length})</span>
          </h2>
          <div className="space-y-2.5">
            {agenda.draftDeadlines.map((d) =>
              renderAgendaItemCard({ kind: 'DEADLINE', sortTime: d.dueTime, data: d })
            )}
          </div>
        </section>
      )}

      {agenda.undatedTasks.length > 0 && (
        <section
          data-testid="agenda-undated-tasks-group"
          aria-label="مهام بدون تاريخ محدد"
          className="bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] p-4 space-y-3"
        >
          <h2 className="text-lg font-bold text-[#182E2A] flex items-center gap-2">
            <IconTask className="w-5 h-5 text-[#15594B]" />
            <span>مهام بدون تاريخ محدد ({agenda.undatedTasks.length})</span>
          </h2>
          <div className="space-y-2.5">
            {agenda.undatedTasks.map((t) =>
              renderAgendaItemCard({ kind: 'TASK', sortTime: null, data: t })
            )}
          </div>
        </section>
      )}
    </div>
  );
}
