'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { PROCEEDING_INSTANCE_LABELS } from '@/components/matters/matter-ui-types';
import { completeTaskAction } from '@/modules/productivity/productivity-actions';
import { getPinnedMattersAction } from '@/modules/matters/matter-actions';
import type { MatterListItemDTO } from '@/modules/matters/matter-types';
import type {
  ActionResult,
  AgendaHearingItemDTO,
  HomeActiveMatterDTO,
  HomeOverviewDTO,
  HomePrintTasksPageDTO,
  HomeTaskItemDTO,
} from '@/modules/productivity/productivity-types';
import { formatCairoDateArabic, formatCairoInstantArabic } from '@/lib/cairo-date';
import { formatEgpPiastres } from '@/lib/egp-money';
import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';
import { validateAssembledPrintSnapshot } from '@/lib/home-print-consistency';
import { resolvePinnedMattersInBatches } from '@/lib/pinned-matters-batch';
import { CourtElevationArt } from '@/components/diwan-artwork';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { useNewItemIds, useSlidingIndicator } from '@/components/diwan-motion';
import { ErrorContainer, LoadingIndicator } from '@/components/presentation-state';
import {
  buildConsolidatedTodayAlerts,
  getCairoNowParts,
  selectFeaturedHearing,
} from '@/components/productivity/diwan-today-helpers';
import {
  isUncertainMutationOutcome,
  renderArabicTimeLabel,
} from '@/components/productivity/productivity-ui-types';
import {
  generateClientRequestId,
  isAuthFailureResponse,
  isAuthRecoveryCode,
} from '@/components/matters/matter-ui-types';
import {
  IconBox,
  IconCalendar,
  IconCheck,
  IconChevronLeft,
  IconClock,
  IconCourt,
  IconDeadline,
  IconFolder,
  IconGavel,
  IconPrint,
  IconRefresh,
  IconStar,
  IconTask,
  IconWallet,
  IconWarning,
} from '@/components/stitch-icons';

interface DiwanHomeViewProps {
  actorName: string;
  initialOverview: HomeOverviewDTO | null;
  initialError?: string;
  initialCairoHour: number;
}

function getFirstName(fullName: string): string {
  const cleaned = fullName.trim().replace(/^(أ\.|أ\/|الأستاذ|أستاذ|المستشار)\s+/u, '');
  const parts = cleaned.split(/\s+/).filter(Boolean);
  return parts[0] || 'الأستاذ';
}

function getCairoGreeting(hour: number, fullName: string): string {
  const first = getFirstName(fullName);
  const period = hour >= 5 && hour < 12 ? 'صباح الخير' : 'مساء الخير';
  return `${period}، أستاذ ${first}`;
}

function renderProceedingLabel(label: string): React.ReactNode {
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

function renderMoneyBidi(formatted: string): React.ReactNode {
  const match = /^([+\-\u2022.,0-9]+)\s+(.+)$/.exec(formatted.trim());
  if (!match) return <bdi dir="rtl">{formatted}</bdi>;
  return (
    <span className="whitespace-nowrap">
      <bdi dir="ltr">{match[1]}</bdi> {match[2]}
    </span>
  );
}

function matterKindLabel(kind: string): string {
  switch (kind) {
    case 'CRIMINAL':
      return 'جنائي';
    case 'CIVIL':
      return 'مدني';
    case 'FAMILY':
      return 'أحوال شخصية';
    case 'LABOR':
      return 'عمالي';
    case 'COMMERCIAL':
      return 'تجاري';
    case 'ADMINISTRATIVE':
      return 'قضاء إداري';
    case 'EXECUTION':
      return 'تنفيذ';
    case 'ADVISORY':
      return 'استشارات';
    default:
      return 'ملف قضية';
  }
}

export function DiwanHomeView({
  actorName,
  initialOverview,
  initialError,
  initialCairoHour,
}: DiwanHomeViewProps) {
  const [overview, setOverview] = useState<HomeOverviewDTO | null>(initialOverview);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [matterTab, setMatterTab] = useState<'pinned' | 'recent'>('recent');
  const [completingTaskId, setCompletingTaskId] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [justCheckedTaskIds, setJustCheckedTaskIds] = useState<Set<string>>(() => new Set());
  const taskIdempotencyRef = useRef<Map<string, string>>(new Map());
  const isMountedRef = useRef(true);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const lastRolloverAttemptDateRef = useRef<string | null>(null);

  // R05: Server-anchored live Cairo clock (skew-safe, advances naturally with elapsed time)
  const [timeAnchor, setTimeAnchor] = useState<{ serverMs: number; clientAnchorMs: number }>(() => {
    const parsedServerMs = initialOverview?.generatedAtIso ? Date.parse(initialOverview.generatedAtIso) : NaN;
    const nowMs = Date.now();
    return {
      serverMs: Number.isFinite(parsedServerMs) ? parsedServerMs : nowMs,
      clientAnchorMs: nowMs,
    };
  });
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());

  // R06: Full-day print tasks fetch state (invalidated unconditionally on overview mutation)
  const [overviewRevision, setOverviewRevision] = useState(0);
  const overviewRevisionRef = useRef(0);
  const [printTasksState, setPrintTasksState] = useState<{
    status: 'idle' | 'loading' | 'complete' | 'error';
    cairoDate: string | null;
    snapshotRevision: number;
    items: HomeTaskItemDTO[];
    total: number;
    completedCount: number;
    error: string | null;
  }>({
    status: 'idle',
    cairoDate: null,
    snapshotRevision: -1,
    items: [],
    total: 0,
    completedCount: 0,
    error: null,
  });
  const printAbortRef = useRef<AbortController | null>(null);
  const printSeqRef = useRef(0);

  const invalidatePrintSnapshot = useCallback(() => {
    printAbortRef.current?.abort();
    printSeqRef.current += 1;
    setPrintTasksState({
      status: 'idle',
      cairoDate: null,
      snapshotRevision: -1,
      items: [],
      total: 0,
      completedCount: 0,
      error: null,
    });
  }, []);

  const bumpOverviewRevision = useCallback(() => {
    overviewRevisionRef.current += 1;
    setOverviewRevision(overviewRevisionRef.current);
  }, []);

  // R07: Resolved pinned matters outside recent top-12 slice (actor-scoped in memory only)
  const [resolvedPinnedMap, setResolvedPinnedMap] = useState<Map<string, MatterListItemDTO>>(() => new Map());
  const [settledPinnedIdsState, setSettledPinnedIdsState] = useState<Set<string>>(() => new Set());
  const [pinnedLoadStatus, setPinnedLoadStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [pinnedLoadError, setPinnedLoadError] = useState<string | null>(null);
  const [pinnedRetryNonce, setPinnedRetryNonce] = useState(0);
  const [pinnedRefreshNonce, setPinnedRefreshNonce] = useState(0);
  const pinnedSeqRef = useRef(0);
  const settledPinnedIdsRef = useRef<Set<string>>(new Set());
  const pinnedAuthBlockedRef = useRef(false);
  const matterRecentTabRef = useRef<HTMLButtonElement | null>(null);
  const matterPinnedTabRef = useRef<HTMLButtonElement | null>(null);

  const {
    privacyMode,
    maskMoneyDisplay,
    pinnedMatterIds,
    togglePinMatter,
    recentMatters,
    showToast,
    isReducedMotion,
  } = useDiwanPreferences();
  const mattersTabPillRef = useSlidingIndicator(matterTab, { duration: 220 });
  const [poppedPinId, setPoppedPinId] = useState<string | null>(null);
  const pinPopTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (pinPopTimerRef.current !== null) window.clearTimeout(pinPopTimerRef.current);
    };
  }, []);
  const handleTogglePinWithFeedback = useCallback(
    (id: string) => {
      togglePinMatter(id);
      setPoppedPinId(id);
      if (pinPopTimerRef.current !== null) window.clearTimeout(pinPopTimerRef.current);
      pinPopTimerRef.current = window.setTimeout(() => {
        pinPopTimerRef.current = null;
        setPoppedPinId(null);
      }, 220);
    },
    [togglePinMatter]
  );
  const newActivityIds = useNewItemIds(
    (overview?.recentActivity ?? []).slice(0, 6).map((a) => a.id)
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      refreshAbortRef.current?.abort();
      printAbortRef.current?.abort();
      refreshSeqRef.current += 1;
      printSeqRef.current += 1;
      pinnedSeqRef.current += 1;
    };
  }, []);

  const clearPrivateHomeState = useCallback((options?: { blockPinnedRetries?: boolean }) => {
    pinnedSeqRef.current += 1;
    pinnedAuthBlockedRef.current = Boolean(options?.blockPinnedRetries);
    settledPinnedIdsRef.current.clear();
    setSettledPinnedIdsState((prev) => (prev.size === 0 ? prev : new Set()));
    setResolvedPinnedMap((prev) => (prev.size === 0 ? prev : new Map()));
    setPinnedLoadError(null);
    setPinnedLoadStatus('idle');
    taskIdempotencyRef.current.clear();
    setTaskError(null);
    setJustCheckedTaskIds((prev) => (prev.size === 0 ? prev : new Set()));
    lastRolloverAttemptDateRef.current = null;
    invalidatePrintSnapshot();
    setOverview(null);
    // A successful recheck of the same session does not remount the dashboard.
    // Leave a recovery action behind the session lock, never a stale snapshot.
    setLoadError(options?.blockPinnedRetries
      ? 'تعذر التحقق من صلاحية عرض اللوحة. أعد المحاولة لتحميل البيانات.'
      : null);
  }, [invalidatePrintSnapshot]);

  const refreshHome = useCallback(async (opts?: { silent?: boolean; rolloverForDate?: string }) => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const seq = ++refreshSeqRef.current;
    if (!opts?.silent) setIsRefreshing(true);
    if (opts?.rolloverForDate) {
      lastRolloverAttemptDateRef.current = opts.rolloverForDate;
    }
    try {
      const res = await fetch('/api/home', { cache: 'no-store', signal: controller.signal });
      const body = (await res.json().catch(() => null)) as ActionResult<HomeOverviewDTO> | null;
      if (controller.signal.aborted || !isMountedRef.current || seq !== refreshSeqRef.current) return;
      const errorCode = body && !body.success ? body.code : null;
      if (res.status === 401 || res.status === 403 || isAuthFailureResponse(res, errorCode)) {
        clearPrivateHomeState({ blockPinnedRetries: true });
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        return;
      }
      if (!res.ok || !body || !body.success) {
        throw new LocalizedApiError(
          body && !body.success ? body.error : 'تعذر تحميل بيانات الرئيسية من الخادم.'
        );
      }
      const nextNow = Date.now();
      const parsedServerMs = body.data.generatedAtIso ? Date.parse(body.data.generatedAtIso) : NaN;
      setTimeAnchor({
        serverMs: Number.isFinite(parsedServerMs) ? parsedServerMs : nextNow,
        clientAnchorMs: nextNow,
      });
      setLiveNowMs(nextNow);
      setLoadError(null);
      pinnedAuthBlockedRef.current = false;
      setOverview(body.data);
      if (!opts?.silent || Boolean(opts?.rolloverForDate)) {
        pinnedSeqRef.current += 1;
        settledPinnedIdsRef.current.clear();
        setSettledPinnedIdsState((prev) => (prev.size === 0 ? prev : new Set()));
        setPinnedRefreshNonce((n) => n + 1);
      }
      bumpOverviewRevision();
      invalidatePrintSnapshot();
    } catch (err) {
      if (controller.signal.aborted || !isMountedRef.current || seq !== refreshSeqRef.current) return;
      setLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل بيانات الرئيسية. يرجى المحاولة مجدداً.'));
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
      }
      if (isMountedRef.current && seq === refreshSeqRef.current) {
        setIsRefreshing(false);
      }
    }
  }, [bumpOverviewRevision, clearPrivateHomeState, invalidatePrintSnapshot]);

  // R05: Compute skew-safe authoritative Cairo clock and schedule minute/midnight/focus updates
  const authoritativeNowMs = liveNowMs + (timeAnchor.serverMs - timeAnchor.clientAnchorMs);
  const nowParts = useMemo(() => {
    return getCairoNowParts(new Date(authoritativeNowMs));
  }, [authoritativeNowMs]);
  const liveCairoHour = Math.floor(nowParts.minutes / 60) % 24;
  const isStaleDate = Boolean(overview && nowParts.date !== overview.cairoToday);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const tick = () => setLiveNowMs(Date.now());
    const now = Date.now();
    const msToNextMinute = 60_000 - (now % 60_000) + 120;
    const minuteTimer = window.setTimeout(tick, Math.min(msToNextMinute, 15_000));
    const heartbeat = window.setInterval(tick, 15_000);
    const onFocus = () => tick();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') tick();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) tick();
    };
    const onOnline = () => tick();

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    return () => {
      window.clearTimeout(minuteTimer);
      window.clearInterval(heartbeat);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
    };
  }, [liveNowMs]);

  useEffect(() => {
    if (!overview) return;
    if (nowParts.date === overview.cairoToday) {
      lastRolloverAttemptDateRef.current = null;
      return;
    }
    if (lastRolloverAttemptDateRef.current === nowParts.date) return;
    void refreshHome({ silent: true, rolloverForDate: nowParts.date });
  }, [nowParts.date, overview, refreshHome]);

  // R07: Clear in-memory private dashboard state when session ends
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionEnded = () => {
      if (!isMountedRef.current) return;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      refreshSeqRef.current += 1;
      setIsRefreshing(false);
      clearPrivateHomeState({ blockPinnedRetries: false });
    };
    window.addEventListener('lawoffice:session-ended', handleSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', handleSessionEnded);
  }, [clearPrivateHomeState]);

  // R07: Resolve all pinned matters not present in the top-12 recent slice in bounded batches of 50
  useEffect(() => {
    let removedSettled = false;
    for (const id of Array.from(settledPinnedIdsRef.current)) {
      if (!pinnedMatterIds.has(id)) {
        settledPinnedIdsRef.current.delete(id);
        removedSettled = true;
      }
    }
    const knownFreshIds = new Set<string>();
    if (overview) {
      for (const m of overview.recentActiveMatters) knownFreshIds.add(m.id);
    }
    const missingIds =
      overview && !pinnedAuthBlockedRef.current
        ? Array.from(pinnedMatterIds).filter(
            (id) => !knownFreshIds.has(id) && !settledPinnedIdsRef.current.has(id)
          )
        : [];

    let active = true;
    const seq = ++pinnedSeqRef.current;
    void (async () => {
      await Promise.resolve();
      if (!active || seq !== pinnedSeqRef.current) return;
      if (removedSettled) {
        setSettledPinnedIdsState((prev) => {
          let changed = false;
          for (const id of prev) {
            if (!pinnedMatterIds.has(id)) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Set<string>();
          for (const id of prev) {
            if (pinnedMatterIds.has(id)) next.add(id);
          }
          return next;
        });
      }
      setResolvedPinnedMap((prev) => {
        let changed = false;
        for (const id of prev.keys()) {
          if (!pinnedMatterIds.has(id)) {
            changed = true;
            break;
          }
        }
        if (!changed) return prev;
        const next = new Map(prev);
        for (const id of Array.from(next.keys())) {
          if (!pinnedMatterIds.has(id)) next.delete(id);
        }
        return next;
      });
      if (!overview || pinnedAuthBlockedRef.current) return;
      if (missingIds.length === 0) {
        setPinnedLoadStatus('idle');
        setPinnedLoadError(null);
        return;
      }

      setPinnedLoadStatus('loading');
      setPinnedLoadError(null);
      try {
        const result = await resolvePinnedMattersInBatches(
          missingIds,
          getPinnedMattersAction,
          { isCancelled: () => !active || seq !== pinnedSeqRef.current }
        );
        if (!active || seq !== pinnedSeqRef.current || result.status === 'cancelled') return;
        if (result.status === 'auth_error') {
          pinnedAuthBlockedRef.current = true;
          settledPinnedIdsRef.current.clear();
          setSettledPinnedIdsState((prev) => (prev.size === 0 ? prev : new Set()));
          setResolvedPinnedMap((prev) => (prev.size === 0 ? prev : new Map()));
          setPinnedLoadStatus('idle');
          setPinnedLoadError(null);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          return;
        }
        if (result.status === 'error') {
          setPinnedLoadStatus('error');
          setPinnedLoadError(result.error || 'تعذر تحميل بعض الملفات المثبّتة من الخادم.');
          return;
        }
        for (const id of missingIds) {
          settledPinnedIdsRef.current.add(id);
        }
        setSettledPinnedIdsState((prev) => {
          let changed = false;
          for (const id of missingIds) {
            if (!prev.has(id)) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Set(prev);
          for (const id of missingIds) {
            next.add(id);
          }
          return next;
        });
        const returnedIds = new Set(result.items.map((item) => item.id));
        setResolvedPinnedMap((prev) => {
          let changed = false;
          for (const id of missingIds) {
            if (!returnedIds.has(id) && prev.has(id)) {
              changed = true;
              break;
            }
          }
          if (!changed) {
            for (const item of result.items) {
              if (!pinnedMatterIds.has(item.id)) continue;
              const existing = prev.get(item.id);
              if (
                !existing ||
                existing.title !== item.title ||
                existing.fileCode !== item.fileCode ||
                existing.primaryClientName !== item.primaryClientName ||
                existing.status !== item.status ||
                existing.kind !== item.kind ||
                existing.archivedAt !== item.archivedAt
              ) {
                changed = true;
                break;
              }
            }
          }
          if (!changed) return prev;
          const next = new Map(prev);
          for (const id of missingIds) {
            if (!returnedIds.has(id)) next.delete(id);
          }
          for (const item of result.items) {
            if (pinnedMatterIds.has(item.id)) next.set(item.id, item);
          }
          return next;
        });
        setPinnedLoadStatus('idle');
        setPinnedLoadError(null);
      } catch {
        if (!active || seq !== pinnedSeqRef.current) return;
        setPinnedLoadStatus('error');
        setPinnedLoadError('تعذر تحميل بعض الملفات المثبّتة من الخادم.');
      }
    })();
    return () => {
      active = false;
      pinnedSeqRef.current += 1;
    };
  }, [overview, pinnedMatterIds, pinnedRetryNonce, pinnedRefreshNonce]);

  // R06: Fetch ALL pages of today's tasks before triggering window.print()
  const handlePrintDay = useCallback(async () => {
    if (!overview) return;
    printAbortRef.current?.abort();
    const controller = new AbortController();
    printAbortRef.current = controller;
    const seq = ++printSeqRef.current;
    const targetDate = overview.cairoToday;
    const targetRevision = overviewRevisionRef.current;

    const triggerPrintAfterPaint = (
      targetSeq: number,
      targetController: AbortController,
      expectedRevision: number
    ) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (
            targetSeq === printSeqRef.current &&
            !targetController.signal.aborted &&
            overviewRevisionRef.current === expectedRevision
          ) {
            window.print();
          }
        });
      });
    };

    if (overview.todayTasksTotal <= overview.todayTasks.length) {
      setPrintTasksState({
        status: 'complete',
        cairoDate: targetDate,
        snapshotRevision: targetRevision,
        items: overview.todayTasks,
        total: overview.todayTasksTotal,
        completedCount: overview.todayTasksCompleted,
        error: null,
      });
      triggerPrintAfterPaint(seq, controller, targetRevision);
      return;
    }

    setPrintTasksState({
      status: 'loading',
      cairoDate: targetDate,
      snapshotRevision: -1,
      items: [],
      total: overview.todayTasksTotal,
      completedCount: overview.todayTasksCompleted,
      error: null,
    });

    try {
      const pages: HomePrintTasksPageDTO[] = [];
      const seenIds = new Set<string>();
      let page = 1;
      let expectedTotal = overview.todayTasksTotal;
      let expectedCompleted: number | null = null;
      let expectedTotalPages = 1;
      let expectedFingerprint: string | null = null;

      while (page <= expectedTotalPages && page <= 100) {
        const res = await fetch(
          `/api/home/print-tasks?date=${encodeURIComponent(targetDate)}&page=${page}&limit=100`,
          { cache: 'no-store', signal: controller.signal }
        );
        const body = (await res.json().catch(() => null)) as ActionResult<HomePrintTasksPageDTO> | null;
        if (
          isAuthFailureResponse(res, body && !body.success ? body.code : null) &&
          typeof window !== 'undefined'
        ) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (
          controller.signal.aborted ||
          seq !== printSeqRef.current ||
          overviewRevisionRef.current !== targetRevision
        ) {
          return;
        }
        if (!res.ok || !body || !body.success) {
          throw new LocalizedApiError(
            body && !body.success ? body.error : 'تعذر تحميل كامل مهام اليوم للطباعة.'
          );
        }
        const pageData = body.data;
        if (pageData.cairoDate !== targetDate) {
          throw new LocalizedApiError('تغيّر تاريخ يوم العمل أثناء تجهيز الطباعة. حدّث الصفحة ثم أعد المحاولة.');
        }
        const pageFingerprint =
          typeof pageData.datasetFingerprint === 'string' ? pageData.datasetFingerprint.trim() : '';
        if (!pageFingerprint) {
          throw new LocalizedApiError('تغيّرت قائمة مهام اليوم أثناء تجهيز الطباعة. يرجى إعادة المحاولة لتحميل النسخة المحدّثة المتسقة.');
        }
        if (page === 1) {
          expectedTotal = pageData.total;
          expectedCompleted = pageData.completedCount;
          expectedTotalPages = pageData.totalPages;
          expectedFingerprint = pageFingerprint;
        } else if (
          pageData.total !== expectedTotal ||
          pageData.completedCount !== expectedCompleted ||
          pageData.totalPages !== expectedTotalPages ||
          pageFingerprint !== expectedFingerprint
        ) {
          throw new LocalizedApiError('تغيّرت قائمة مهام اليوم أثناء تجهيز الطباعة. يرجى إعادة المحاولة لتحميل النسخة المحدّثة المتسقة.');
        }
        for (const item of pageData.items) {
          if (seenIds.has(item.id)) {
            throw new LocalizedApiError('تغيّرت قائمة مهام اليوم أثناء تجهيز الطباعة. يرجى إعادة المحاولة لتحميل النسخة المحدّثة المتسقة.');
          }
          seenIds.add(item.id);
        }
        pages.push(pageData);
        if (!pageData.hasMore) break;
        page += 1;
      }

      const validation = validateAssembledPrintSnapshot({ targetDate, pages });
      if (!validation.ok) {
        throw new LocalizedApiError(validation.message);
      }

      if (
        controller.signal.aborted ||
        seq !== printSeqRef.current ||
        overviewRevisionRef.current !== targetRevision
      ) {
        return;
      }

      setPrintTasksState({
        status: 'complete',
        cairoDate: targetDate,
        snapshotRevision: targetRevision,
        items: validation.items,
        total: validation.total,
        completedCount: validation.completedCount,
        error: null,
      });
      triggerPrintAfterPaint(seq, controller, targetRevision);
    } catch (err) {
      if (
        controller.signal.aborted ||
        seq !== printSeqRef.current ||
        overviewRevisionRef.current !== targetRevision
      ) {
        return;
      }
      setPrintTasksState({
        status: 'error',
        cairoDate: targetDate,
        snapshotRevision: -1,
        items: [],
        total: overview.todayTasksTotal,
        completedCount: overview.todayTasksCompleted,
        error: toLocalizedErrorMessage(
          err,
          'تغيّرت قائمة مهام اليوم أثناء تجهيز الطباعة. يرجى إعادة المحاولة لتحميل النسخة المحدّثة المتسقة.'
        ),
      });
    }
  }, [overview]);

  const handleCompleteTask = async (task: HomeTaskItemDTO) => {
    if (task.status === 'DONE' || task.status === 'CANCELLED' || completingTaskId) return;
    setCompletingTaskId(task.id);
    setTaskError(null);

    const existingKey = taskIdempotencyRef.current.get(task.id);
    const idempotencyKey = existingKey ?? generateClientRequestId('home-task-done');
    taskIdempotencyRef.current.set(task.id, idempotencyKey);

    try {
      const res = await completeTaskAction({
        taskId: task.id,
        expectedVersion: task.version,
        idempotencyKey,
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (!isUncertainMutationOutcome(res.code)) {
          taskIdempotencyRef.current.delete(task.id);
        }
        setTaskError(res.error || 'تعذر تسجيل إنجاز المهمة.');
        return;
      }

      taskIdempotencyRef.current.delete(task.id);
      setJustCheckedTaskIds((prev) => {
        const next = new Set(prev);
        next.add(task.id);
        return next;
      });
      setOverview((prev) => {
        if (!prev) return prev;
        const alreadyDone = prev.todayTasks.some((t) => t.id === task.id && t.status === 'DONE');
        const nextTasks = prev.todayTasks.map((t) =>
          t.id === task.id ? { ...t, status: 'DONE' as const, version: res.data.version } : t
        );
        return {
          ...prev,
          todayTasks: nextTasks,
          todayTasksCompleted: alreadyDone
            ? prev.todayTasksCompleted
            : Math.min(prev.todayTasksTotal, prev.todayTasksCompleted + 1),
        };
      });
      bumpOverviewRevision();
      invalidatePrintSnapshot();
      showToast('تم إنجاز المهمة');
      void refreshHome({ silent: true });
    } catch {
      setTaskError('تعذر التحقق من اتصال الخادم. أعد المحاولة للتحقق من حالة المهمة.');
    } finally {
      setCompletingTaskId(null);
    }
  };

  const greeting = getCairoGreeting(overview ? liveCairoHour : initialCairoHour, actorName);

  const featuredInfo = useMemo(() => {
    if (!overview) return { featured: null, remaining: [] as AgendaHearingItemDTO[], isStaleDate: false };
    return selectFeaturedHearing(overview.agenda.timedHearings, {
      loadedCairoDate: overview.cairoToday,
      currentCairoDate: nowParts.date,
      currentCairoMinutes: nowParts.minutes,
    });
  }, [overview, nowParts.date, nowParts.minutes]);

  const consolidatedAlerts = useMemo(() => {
    if (!overview) return { conflictAlerts: [], summaryItems: [], extraNotes: [] };
    return buildConsolidatedTodayAlerts(overview.agenda, overview.operatingAlerts);
  }, [overview]);

  const pinnedMatters = useMemo(() => {
    if (!overview) return [];
    const byId = new Map<string, { id: string; title: string; fileCode: string; clientName: string; kindLabel: string }>();
    for (const m of overview.recentActiveMatters) {
      byId.set(m.id, {
        id: m.id,
        title: m.title,
        fileCode: m.fileCode,
        clientName: m.primaryClientName || 'غير محدد',
        kindLabel: matterKindLabel(m.kind),
      });
    }
    for (const [id, m] of resolvedPinnedMap.entries()) {
      if (!byId.has(id)) {
        byId.set(id, {
          id: m.id,
          title: m.title,
          fileCode: m.fileCode,
          clientName: m.primaryClientName || 'غير محدد',
          kindLabel: matterKindLabel(m.kind),
        });
      }
    }
    for (const r of recentMatters) {
      if (!byId.has(r.id) && !settledPinnedIdsState.has(r.id)) {
        byId.set(r.id, {
          id: r.id,
          title: r.title,
          fileCode: r.fileCode,
          clientName: r.clientName || 'غير محدد',
          kindLabel: 'ملف قضية',
        });
      }
    }
    return Array.from(pinnedMatterIds)
      .map((id) => byId.get(id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [overview, pinnedMatterIds, recentMatters, resolvedPinnedMap, settledPinnedIdsState]);

  const displayRecentMatters = useMemo(() => {
    if (!overview) return [];
    if (recentMatters.length > 0) {
      return recentMatters.map((r) => ({
        id: r.id,
        title: r.title,
        fileCode: r.fileCode,
        clientName: r.clientName || 'غير محدد',
        subtitle: 'تمت زيارته في هذه الجلسة',
      }));
    }
    return overview.recentActiveMatters.slice(0, 5).map((m: HomeActiveMatterDTO) => ({
      id: m.id,
      title: m.title,
      fileCode: m.fileCode,
      clientName: m.primaryClientName || 'بدون موكل رئيسي',
      subtitle: matterKindLabel(m.kind),
    }));
  }, [overview, recentMatters]);

  if (!overview) {
    if (isRefreshing || !loadError) {
      return (
        <div
          className="max-w-4xl mx-auto bg-white rounded-[16px] border border-[#DFE6DF] p-12 text-center"
          data-testid="dashboard-home"
        >
          <LoadingIndicator label="جارٍ تحميل لوحة المكتب..." />
        </div>
      );
    }

    return (
      <div className="max-w-4xl mx-auto" data-testid="dashboard-home">
        <ErrorContainer
          title="تعذر تحميل بيانات لوحة المتابعة"
          message={loadError}
          onRetry={() => {
            if (!isRefreshing) void refreshHome();
          }}
          isRetrying={isRefreshing}
          headingLevel="h1"
        />
      </div>
    );
  }

  const validGeneratedAtIso =
    overview.generatedAtIso && Number.isFinite(Date.parse(overview.generatedAtIso))
      ? overview.generatedAtIso
      : null;
  const lastUpdatedLabel = validGeneratedAtIso ? formatCairoInstantArabic(validGeneratedAtIso) : null;

  const { agenda, operatingAlerts, financeSummary, financeUnavailable, recentActivity } = overview;
  const featuredHearing = featuredInfo.featured;
  const remainingTimed = featuredInfo.remaining;
  const untimedHearings = agenda.untimedHearings;
  const remainingHearingsCount = remainingTimed.length + untimedHearings.length;
  const fallbackTomorrowHearing = !featuredHearing ? overview.tomorrowHearings[0] ?? null : null;

  const taskRatio =
    overview.todayTasksTotal > 0
      ? Math.min(1, Math.max(0, overview.todayTasksCompleted / overview.todayTasksTotal))
      : 0;

  const hasCompleteOverviewTasks = overview.todayTasksTotal <= overview.todayTasks.length;
  const hasValidFetchedPrintSnapshot =
    printTasksState.status === 'complete' &&
    printTasksState.cairoDate === overview.cairoToday &&
    printTasksState.snapshotRevision === overviewRevision;
  const isPrintComplete = hasCompleteOverviewTasks || hasValidFetchedPrintSnapshot;
  const renderedPrintTasks = hasValidFetchedPrintSnapshot
    ? printTasksState.items
    : overview.todayTasks;
  const renderedPrintTasksTotal = hasValidFetchedPrintSnapshot
    ? printTasksState.total
    : overview.todayTasksTotal;
  const renderedPrintTasksCompleted = hasValidFetchedPrintSnapshot
    ? printTasksState.completedCount
    : overview.todayTasksCompleted;
  const isPrintTruncated = !isPrintComplete;

  const urgentCount =
    consolidatedAlerts.conflictAlerts.length +
    consolidatedAlerts.summaryItems.reduce((acc, item) => acc + item.count, 0) +
    consolidatedAlerts.extraNotes.length;

  const financeLines = financeSummary
    ? [
        { label: 'الأتعاب المتفق عليها', value: formatEgpPiastres(financeSummary.feesChargedPiastres), href: '/finance' },
        { label: 'المحصّل من الأتعاب', value: formatEgpPiastres(financeSummary.feesCollectedPiastres), href: '/finance' },
        { label: 'الأتعاب المتبقية', value: formatEgpPiastres(financeSummary.feesDuePiastres), href: '/finance' },
        { label: 'مصروفات القضايا المستردة', value: formatEgpPiastres(financeSummary.expensesDuePiastres), href: '/finance' },
        { label: 'أمانات الموكلين المتاحة', value: formatEgpPiastres(financeSummary.advanceAvailablePiastres), href: '/finance' },
      ]
    : [];
  return (
    <div
      className="space-y-5"
      data-testid="dashboard-home"
      data-snapshot-date={overview.cairoToday}
      data-snapshot-generated-at={overview.generatedAtIso ?? ''}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div className="min-w-0 flex-1 basis-[210px]">
          <h1 className="text-[1.67rem] max-[739px]:text-[1.32rem] font-bold text-[#162E2A] leading-[1.4]">
            {greeting}
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-[0.9rem] max-[739px]:text-[0.84rem] text-[#586E68] mt-1">
            <IconCalendar className="w-[17px] h-[17px] text-[#15594B] shrink-0" />
            <time dateTime={overview.cairoToday}>
              <bdi dir="rtl">{overview.cairoTodayFormatted}</bdi>
            </time>
            <span className="max-[739px]:hidden opacity-40" aria-hidden="true">|</span>
            <span className="max-[739px]:hidden">توقيت القاهرة الرسمي</span>
            {validGeneratedAtIso && lastUpdatedLabel && (
              <>
                <span className="max-[739px]:hidden opacity-40" aria-hidden="true">|</span>
                <span data-testid="home-last-updated" className="text-[0.82rem] text-[#586E68]">
                  آخر تحديث: <time dateTime={validGeneratedAtIso}><bdi dir="rtl">{lastUpdatedLabel}</bdi></time>
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-[9px] shrink-0">
          <Link
            href="/agenda?court=1"
            data-testid="home-court-mode-link"
            className="inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 max-[739px]:px-2.5 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F9FBF7] hover:border-[#75948A] text-[0.92rem] max-[739px]:text-[0.83rem] font-semibold text-[#162E2A] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            <IconCourt className="w-[18px] h-[18px] text-[#15594B] shrink-0" />
            <span>وضع المحكمة</span>
          </Link>

          <button
            type="button"
            data-testid="home-print-day-button"
            disabled={printTasksState.status === 'loading'}
            onClick={() => void handlePrintDay()}
            className="hidden min-[740px]:inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F9FBF7] hover:border-[#75948A] text-[0.92rem] font-semibold text-[#162E2A] disabled:opacity-60 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            <IconPrint className="w-[18px] h-[18px] text-[#15594B] shrink-0" />
            <span>{printTasksState.status === 'loading' ? 'جارٍ تجهيز الطباعة...' : 'طباعة اليوم'}</span>
          </button>
          <span className="sr-only" role="status" aria-live="polite">
            {printTasksState.status === 'loading' ? 'جارٍ تجهيز كشف الطباعة الكامل...' : ''}
          </span>

          <button
            type="button"
            data-testid="home-refresh-button"
            aria-label="تحديث الرئيسية"
            disabled={isRefreshing}
            onClick={() => {
              if (!isRefreshing) void refreshHome();
            }}
            className="inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-[12px] border border-[#D7E0D9] bg-white hover:bg-[#F9FBF7] text-[#36564D] disabled:opacity-50 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            <IconRefresh className={`w-[18px] h-[18px] ${isRefreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} />
          </button>
        </div>
      </div>

      {isStaleDate && (
        <div
          role="alert"
          data-testid="home-stale-date-banner"
          className="print:hidden rounded-[12px] border border-[#EFCE89] bg-[#FFF1DA] text-[#895613] px-4 py-2.5 text-sm font-medium flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            تجاوز الوقت منتصف الليل بتوقيت القاهرة — البيانات المعروضة تخص يوم{' '}
            <bdi dir="ltr">{overview.cairoToday}</bdi>. جارٍ أو يلزم التحديث ليوم{' '}
            <bdi dir="ltr">{nowParts.date}</bdi>.
          </span>
          <button
            type="button"
            disabled={isRefreshing}
            onClick={() => {
              if (isRefreshing) return;
              lastRolloverAttemptDateRef.current = null;
              void refreshHome({ rolloverForDate: nowParts.date });
            }}
            className="min-h-[44px] px-3 rounded-[8px] bg-[#15594B] disabled:opacity-50 text-white text-xs font-bold shrink-0 focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            تحديث الآن
          </button>
        </div>
      )}

      {printTasksState.status === 'error' && (
        <div
          role="alert"
          data-testid="home-print-error"
          className="print:hidden rounded-[12px] border border-[#A83828]/35 bg-[#FCECE8] text-[#A83828] px-4 py-2.5 text-sm font-medium flex flex-wrap items-center justify-between gap-2"
        >
          <span>{printTasksState.error}</span>
          <button
            type="button"
            data-testid="home-print-retry-button"
            onClick={() => void handlePrintDay()}
            className="min-h-[44px] px-3 rounded-[8px] bg-[#A83828] text-white text-xs font-bold shrink-0 focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            إعادة المحاولة
          </button>
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          data-testid="home-refresh-error"
          className="print:hidden rounded-[12px] border border-[#EFCE89] bg-[#FFF1DA] text-[#895613] px-4 py-2.5 text-sm font-medium flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <IconWarning className="w-[18px] h-[18px] text-[#895613] shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <p className="font-semibold [overflow-wrap:anywhere]">{loadError}</p>
              <p className="text-xs font-medium text-[#70460E]">
                {validGeneratedAtIso && lastUpdatedLabel ? (
                  <>
                    البيانات المعروضة تعكس آخر تحديث ناجح بتوقيت القاهرة (
                    <time dateTime={validGeneratedAtIso}>
                      <bdi dir="rtl">{lastUpdatedLabel}</bdi>
                    </time>
                    ).
                  </>
                ) : (
                  'البيانات المعروضة تعكس آخر تحديث ناجح قبل تعذر التحديث.'
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="home-refresh-retry-button"
            disabled={isRefreshing}
            onClick={() => {
              if (!isRefreshing) void refreshHome();
            }}
            className="min-h-[44px] min-w-[44px] px-3.5 rounded-[8px] bg-[#895613] hover:bg-[#70460E] disabled:opacity-50 text-white text-xs font-bold shrink-0 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            {isRefreshing ? 'جارٍ التحديث...' : 'إعادة المحاولة'}
          </button>
        </div>
      )}

      <div className="diwan-home-grid-wrap print:hidden">
        <div className="diwan-home-grid">
          <section data-diwan-section="hero" className="diwan-hero flex items-center min-w-0" aria-label="الجلسة القادمة">
            <CourtElevationArt className="diwan-hero-arch absolute bottom-[-10px] end-0 w-[46%] max-[1030px]:w-[52%] max-[739px]:w-[62%] h-auto text-[#E4C789] opacity-[0.44] max-[1030px]:opacity-[0.23] -z-10" />
            <div className="relative z-10 w-full p-[23px_27px] max-[1030px]:p-5 max-[739px]:p-[19px] max-[360px]:p-[15px]">
              {featuredHearing ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-[0.88rem] font-semibold text-[#FFE2A5]">
                    <span className="w-2 h-2 rounded-full bg-[#FFDB8E] inline-block" aria-hidden="true" />
                    <span>الجلسة القادمة</span>
                    <span aria-hidden="true" className="opacity-45">|</span>
                    <IconClock className="w-4 h-4 text-[#FFE2A5]" />
                    <span className="text-white">{renderArabicTimeLabel(featuredHearing.timeLabel)}</span>
                  </div>

                  <h2 className="text-[clamp(1.3rem,1.69vw,1.8rem)] max-[739px]:text-[1.24rem] font-bold text-white leading-snug mt-2.5 mb-2 max-w-[94%] [overflow-wrap:anywhere]">
                    {featuredHearing.matterTitle}
                  </h2>

                  <div className="flex flex-wrap items-center gap-2 text-[0.92rem] text-[#F2F8F4] max-[1030px]:max-w-full max-w-[82%] my-1">
                    <span>{featuredHearing.courtName}</span>
                    {featuredHearing.circuit && (
                      <>
                        <span aria-hidden="true" className="opacity-45">•</span>
                        <span>{featuredHearing.circuit}</span>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[0.88rem] text-[#DCE9E4] max-[1030px]:max-w-full max-w-[82%] my-1">
                    <span>
                      {featuredHearing.proceedingInstance && <span>{PROCEEDING_INSTANCE_LABELS[featuredHearing.proceedingInstance]} · </span>}
                      قضية <span className="font-semibold text-white">{renderProceedingLabel(featuredHearing.docketLabel ?? featuredHearing.proceedingLabel)}</span>
                    </span>
                    <span aria-hidden="true" className="opacity-45">•</span>
                    <span>
                      ملف <bdi dir="ltr" className="font-mono font-semibold text-white">{featuredHearing.matterFileCode}</bdi>
                    </span>
                    {featuredHearing.clientNames.length > 0 && (
                      <>
                        <span aria-hidden="true" className="opacity-45">•</span>
                        <span>{featuredHearing.clientNames.join('، ')}</span>
                      </>
                    )}
                  </div>

                  {featuredHearing.paperLocationName && (
                    <div className="flex items-center gap-1.5 text-[0.86rem] text-[#DCE9E4] my-1">
                      <IconBox className="w-4 h-4 text-[#BDDACF] shrink-0" />
                      <span>مكان الحفظ: {featuredHearing.paperLocationName}</span>
                    </div>
                  )}

                  {featuredHearing.purpose && (
                    <div className="flex items-center gap-1.5 text-[0.88rem] font-semibold text-[#FFE2A5] mt-2">
                      <span className="inline-flex items-center justify-center w-4 h-4 rounded-full border border-[#FFE2A5] shrink-0" aria-hidden="true">
                        <IconCheck className="w-2.5 h-2.5" />
                      </span>
                      <span>المطلوب: {featuredHearing.purpose}</span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2.5 mt-[18px] max-[739px]:gap-[7px]">
                    <Link
                      href={`/hearings/${featuredHearing.id}/result?returnTo=/`}
                      data-testid="home-featured-result-link"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 max-[739px]:flex-1 max-[739px]:px-2 rounded-[10px] bg-[#F7DDA4] hover:bg-[#FFEAC1] text-[#183D34] text-[0.92rem] font-bold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconGavel className="w-[18px] h-[18px] shrink-0" />
                      <span>تسجيل النتيجة</span>
                    </Link>
                    <Link
                      href={`/matters/${featuredHearing.matterId}`}
                      data-testid="home-featured-matter-link"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 max-[739px]:flex-1 max-[739px]:px-2 rounded-[10px] border border-white/40 bg-[#194D42] hover:bg-[#2C6357] text-white text-[0.92rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconFolder className="w-[18px] h-[18px] shrink-0" />
                      <span>فتح الملف</span>
                    </Link>
                  </div>
                </>
              ) : fallbackTomorrowHearing ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-[0.88rem] font-semibold text-[#FFE2A5]">
                    <span className="w-2 h-2 rounded-full bg-[#FFDB8E] inline-block" aria-hidden="true" />
                    <span>لا توجد جلسات متبقية اليوم — أقرب جلسة غداً</span>
                  </div>
                  <h2 className="text-[clamp(1.26rem,1.6vw,1.65rem)] font-bold text-white leading-snug mt-2.5 mb-2 max-w-[92%]">
                    {fallbackTomorrowHearing.matterTitle}
                  </h2>
                  <div className="text-[0.92rem] text-[#F2F8F4] flex flex-wrap items-center gap-2">
                    <span><bdi dir="rtl">{formatCairoDateArabic(fallbackTomorrowHearing.hearingDate)}</bdi></span>
                    <span aria-hidden="true" className="opacity-45">•</span>
                    <span>
                      {fallbackTomorrowHearing.hearingTime
                        ? renderArabicTimeLabel(fallbackTomorrowHearing.timeLabel)
                        : fallbackTomorrowHearing.timeLabel}
                    </span>
                    <span aria-hidden="true" className="opacity-45">•</span>
                    <span>{fallbackTomorrowHearing.courtName}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5 mt-[18px]">
                    <Link
                      href={`/matters/${fallbackTomorrowHearing.matterId}`}
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] bg-[#F7DDA4] hover:bg-[#FFEAC1] text-[#183D34] text-[0.92rem] font-bold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconFolder className="w-[18px] h-[18px]" />
                      <span>تجهيز الملف</span>
                    </Link>
                    <Link
                      href={`/agenda?view=day&anchorDate=${encodeURIComponent(overview.tomorrowDate)}`}
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] border border-white/40 bg-[#194D42] hover:bg-[#2C6357] text-white text-[0.92rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconCalendar className="w-[18px] h-[18px]" />
                      <span>أجندة الغد</span>
                    </Link>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2 text-[0.88rem] font-semibold text-[#FFE2A5]">
                    <span className="w-2 h-2 rounded-full bg-[#FFDB8E] inline-block" aria-hidden="true" />
                    <span>جدول الجلسات</span>
                  </div>
                  <h2 className="text-[1.45rem] max-[739px]:text-[1.22rem] font-bold text-white mt-2.5 mb-2">
                    لا توجد جلسات قادمة مسجّلة لليوم
                  </h2>
                  <p className="text-[0.92rem] text-[#DCE9E4] max-w-[82%]">
                    يمكنك مراجعة الأجندة الأسبوعية أو فتح ملف قضية لجدولة جلسة جديدة.
                  </p>
                  <div className="flex flex-wrap items-center gap-2.5 mt-[18px]">
                    <Link
                      href="/agenda"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] bg-[#F7DDA4] hover:bg-[#FFEAC1] text-[#183D34] text-[0.92rem] font-bold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconCalendar className="w-[18px] h-[18px]" />
                      <span>عرض الأجندة</span>
                    </Link>
                    <Link
                      href="/matters"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] border border-white/40 bg-[#194D42] hover:bg-[#2C6357] text-white text-[0.92rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconFolder className="w-[18px] h-[18px]" />
                      <span>ملفات القضايا</span>
                    </Link>
                  </div>
                </>
              )}
            </div>
          </section>

          <section
            data-diwan-section="urgent"
            data-testid="home-urgent-panel"
            className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0"
          >
            <div className="min-h-[56px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
              <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A] flex items-center gap-2.5">
                <span>يحتاج انتباهك</span>
                <span
                  className={`min-w-[25px] h-[25px] inline-grid place-content-center px-2 rounded-[8px] text-[0.83rem] font-bold ${
                    urgentCount > 0 ? 'bg-[#FBE9E4] text-[#AB3828]' : 'bg-[#EAF2ED] text-[#15594B]'
                  }`}
                >
                  <bdi dir="ltr">{urgentCount}</bdi>
                </span>
              </h2>
            </div>

            {urgentCount === 0 ? (
              <div className="py-6 text-center text-[0.9rem] text-[#586E68]">
                لا توجد تنبيهات عاجلة تتطلب إجراءً فورياً.
              </div>
            ) : (
              <div className="divide-y divide-[#E8EDE8]">
                {consolidatedAlerts.conflictAlerts.map((c) => (
                  <Link
                    key={c.key}
                    href="/agenda"
                    className="flex items-center gap-3 py-3 min-h-[70px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px]"
                  >
                    <span className="w-[40px] h-[40px] rounded-[12px] bg-[#FCECE8] text-[#A83828] inline-grid place-items-center shrink-0">
                      <IconWarning className="w-[20px] h-[20px]" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div data-testid="home-urgent-alert-message" className="font-semibold text-[0.9rem] text-[#162E2A] leading-snug [overflow-wrap:anywhere]">
                        تعارض جلسات أمام أكثر من محكمة
                      </div>
                      <div className="text-[0.81rem] text-[#586E68] truncate"><bdi dir="rtl">{c.message}</bdi></div>
                    </div>
                    <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
                  </Link>
                ))}

                {consolidatedAlerts.summaryItems.map((item) => {
                  const tone =
                    item.severity === 'danger'
                      ? 'bg-[#FCECE8] text-[#A83828]'
                      : item.severity === 'warning'
                        ? 'bg-[#FFF1DA] text-[#895613]'
                        : 'bg-[#F1EDFA] text-[#694C8C]';
                  const icon =
                    item.kind === 'OVERDUE_DEADLINES' || item.kind === 'DRAFT_DEADLINES' ? (
                      <IconDeadline className="w-5 h-5" />
                    ) : item.kind === 'OVERDUE_TASKS' ? (
                      <IconTask className="w-5 h-5" />
                    ) : (
                      <IconWarning className="w-5 h-5" />
                    );
                  return (
                    <Link
                      key={item.key}
                      href={item.href ?? '/today'}
                      className="flex items-center gap-3 py-3 min-h-[70px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px]"
                    >
                      <span className={`w-[40px] h-[40px] rounded-[12px] inline-grid place-items-center shrink-0 ${tone}`}>
                        {icon}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div data-testid="home-urgent-alert-message" className="font-semibold text-[0.9rem] text-[#162E2A] leading-snug [overflow-wrap:anywhere]">
                          <bdi dir="rtl">{item.message}</bdi>
                        </div>
                        <div className="text-[0.81rem] text-[#586E68]">
                          العدد: <bdi dir="ltr">{item.count}</bdi>
                        </div>
                      </div>
                      <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
                    </Link>
                  );
                })}

                {consolidatedAlerts.extraNotes.map((note, idx) => (
                  <div key={idx} className="py-3 text-[0.88rem] text-[#586E68]">
                    <bdi dir="rtl">{note}</bdi>
                  </div>
                ))}
              </div>
            )}
            <div className="pt-2 border-t border-[#E9EDE7] text-[0.8rem] text-[#586E68]">
              <bdi dir="rtl">{operatingAlerts.workerStatusNote}</bdi>
            </div>
          </section>

          <section data-diwan-section="sessions" className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0 diwan-secondary-arrive">
            <div className="min-h-[56px] flex items-center justify-between gap-2 flex-wrap border-b border-[#E9EDE7]">
              <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A] flex items-center gap-2.5">
                <span>{featuredHearing ? 'باقي جلسات اليوم' : 'جلسات اليوم'}</span>
                <span className="bg-[#EAF2ED] text-[#15594B] min-w-[25px] h-[25px] inline-grid place-content-center px-2 rounded-[8px] text-[0.83rem] font-bold">
                  <bdi dir="ltr">{remainingHearingsCount}</bdi>
                </span>
              </h2>
              <Link
                href="/agenda"
                className="inline-flex items-center gap-1.5 min-h-[44px] px-2 text-[0.875rem] font-semibold text-[#15594B] hover:underline"
              >
                <span>الأجندة الكاملة</span>
                <IconChevronLeft className="w-4 h-4" />
              </Link>
            </div>

            {remainingHearingsCount === 0 ? (
              <div className="py-6 text-center text-[0.9rem] text-[#586E68]">
                {featuredHearing
                  ? 'لا توجد جلسات أخرى مسجّلة اليوم.'
                  : 'لا توجد جلسات مسجّلة في يوم القاهرة الحالي.'}
              </div>
            ) : (
              <div className="divide-y divide-[#E8EDE8]">
                {[...remainingTimed, ...untimedHearings].map((h) => (
                  <div
                    key={h.id}
                    data-testid={`home-hearing-row-${h.id}`}
                    className="flex items-center gap-3 min-[1031px]:gap-[13px] py-3 min-h-[76px] flex-wrap"
                  >
                    <span
                      className={`text-sm font-semibold min-w-[82px] max-[739px]:min-w-[66px] max-w-full text-center px-1.5 py-1.5 rounded-[8px] shrink-0 ${
                        h.hearingTime
                          ? 'bg-[#EDF5F1] text-[#15594B]'
                          : 'bg-[#FFF1DA] text-[#895613]'
                      }`}
                    >
                      {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : 'الساعة غير محددة'}
                    </span>

                    <div className="min-w-0 flex-1 basis-[10rem] [overflow-wrap:anywhere]">
                      <Link
                        href={`/matters/${h.matterId}`}
                        className="font-bold text-base text-[#162E2A] hover:text-[#15594B] hover:underline block"
                      >
                        {h.matterTitle}
                      </Link>
                      <div data-testid="home-hearing-identity" className="text-sm font-semibold text-[#15594B]">
                        {h.proceedingInstance && <span>{PROCEEDING_INSTANCE_LABELS[h.proceedingInstance]} · </span>}
                        {renderProceedingLabel(h.proceedingLabel)}
                        {h.circuit && <span> · {h.circuit}</span>}
                      </div>
                      <div className="text-sm text-[#586E68]">
                        ملف <bdi dir="ltr">{h.matterFileCode}</bdi>
                        {h.clientNames.length > 0 && <span> · {h.clientNames.join('، ')}</span>}
                      </div>
                    </div>

                    <Link
                      href={`/hearings/${h.id}/result?returnTo=/`}
                      className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2.5 rounded-[8px] bg-[#E4F1EA] hover:bg-[#D5EBDF] text-[#145C4A] text-sm font-semibold max-w-full diwan-pressable"
                    >
                      تسجيل النتيجة
                    </Link>
                  </div>
                ))}
              </div>
            )}

            <div className="border-t border-[#DFE6DF] pt-2.5 mt-1 flex items-center justify-between flex-wrap gap-2">
              <Link
                href={`/agenda?view=day&anchorDate=${encodeURIComponent(overview.tomorrowDate)}`}
                className="inline-flex items-center gap-1.5 text-[0.86rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px]"
              >
                <IconCalendar className="w-4 h-4" />
                <span>تجهيز جلسات الغد (<bdi dir="ltr">{overview.tomorrowHearings.length}</bdi>)</span>
              </Link>
              <Link
                href="/agenda?court=1"
                className="inline-flex items-center gap-1.5 text-[0.84rem] text-[#586E68] hover:text-[#15594B] min-h-[44px] min-w-[44px]"
              >
                <span>عرض المحكمة</span>
                <IconChevronLeft className="w-3.5 h-3.5" />
              </Link>
            </div>
          </section>

          <section
            data-diwan-section="todo"
            data-testid="home-tasks-panel"
            className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-3 min-w-0 diwan-secondary-arrive"
          >
            <div className="min-h-[56px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
              <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A]">
                مهام اليوم
              </h2>
              <span className="text-[0.82rem] font-semibold text-[#586E68] tabular-nums">
                <bdi dir="ltr">{overview.todayTasksCompleted}</bdi> من <bdi dir="ltr">{overview.todayTasksTotal}</bdi>
              </span>
            </div>

            {overview.todayTasksTotal > 0 && (
              <div
                className="h-[5px] mt-3 mb-2 bg-[#E8EEEA] rounded-full overflow-hidden"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={overview.todayTasksTotal}
                aria-valuenow={overview.todayTasksCompleted}
                aria-label="تقدم مهام اليوم"
              >
                <div
                  className="h-full bg-[#38806A] rounded-full diwan-progress-fill"
                  data-animate="true"
                  style={
                    {
                      '--diwan-progress-scale': String(taskRatio),
                      transform: `scaleX(${taskRatio})`,
                    } as React.CSSProperties
                  }
                />
              </div>
            )}

            {taskError && (
              <div role="alert" className="my-2 p-2.5 rounded-[9px] bg-[#FCECE8] text-[#A83828] text-xs font-medium">
                {taskError}
              </div>
            )}

            {overview.todayTasks.length === 0 ? (
              <div className="py-6 text-center text-[0.9rem] text-[#586E68]">
                لا توجد مهام مستحقة اليوم.
              </div>
            ) : (
              <div className="divide-y divide-[#E8EDE8]">
                {overview.todayTasks.map((task) => {
                  const isDone = task.status === 'DONE';
                  const isBusy = completingTaskId === task.id;
                  const animateTick = justCheckedTaskIds.has(task.id);
                  return (
                    <div
                      key={task.id}
                      data-testid={`home-task-row-${task.id}`}
                      className={`flex items-center gap-2 py-1.5 min-h-[56px] ${isDone ? 'opacity-80' : ''}`}
                    >
                      <button
                        type="button"
                        disabled={isDone || isBusy}
                        aria-label={isDone ? `مهمة منجزة: ${task.title}` : `تحديد المهمة كمنجزة: ${task.title}`}
                        aria-pressed={isDone}
                        onClick={() => void handleCompleteTask(task)}
                        className="w-11 h-11 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 diwan-pressable shrink-0"
                      >
                        <span
                          className={`w-[22px] h-[22px] rounded-[6px] border-[1.5px] inline-flex items-center justify-center transition-colors ${
                            isDone
                              ? 'bg-[#15594B] border-[#15594B] text-white'
                              : 'border-[#95AAA0] text-transparent hover:border-[#15594B]'
                          }`}
                        >
                          <svg viewBox="0 0 24 24" className="w-4 h-4 fill-none stroke-current" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path
                              d="M20 6L9 17l-5-5"
                              className={isDone && animateTick && !isReducedMotion ? 'diwan-tick-path' : undefined}
                            />
                          </svg>
                        </span>
                      </button>

                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-[0.91rem] font-semibold leading-snug [overflow-wrap:anywhere] ${
                            isDone ? 'line-through text-[#586E68]' : 'text-[#162E2A]'
                          }`}
                        >
                          {task.title}
                        </div>
                        <div className="text-[0.79rem] text-[#586E68] truncate">
                          {task.matterTitle ? task.matterTitle : 'مهمة عامة'}
                          {task.dueTime ? (
                            <>
                              {' • '}
                              {renderArabicTimeLabel(task.timeLabel)}
                            </>
                          ) : (
                            ''
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="pt-2 border-t border-[#E9EDE7] flex items-center justify-between">
              <Link href="/tasks" className="text-[0.85rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px] inline-flex items-center gap-1">
                <span>كل المهام</span>
                <IconChevronLeft className="w-3.5 h-3.5" />
              </Link>
              <Link href="/tasks?create=1" className="text-[0.84rem] text-[#586E68] hover:text-[#15594B] min-h-[44px] min-w-[44px] inline-flex items-center">
                + مهمة جديدة
              </Link>
            </div>
          </section>

          <section data-diwan-section="pins" className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0 diwan-secondary-arrive">
            <div className="min-h-[56px] flex items-center justify-between gap-2 flex-wrap border-b border-[#E9EDE7]">
              <div className="flex items-center gap-3 flex-wrap">
                <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A]">
                  ملفات المكتب
                </h2>
                <div
                  role="tablist"
                  aria-label="تصفية ملفات المكتب"
                  className="inline-flex items-center gap-1 bg-[#F5F6F2] p-0.5 rounded-[9px]"
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                      e.preventDefault();
                      const nextTab = matterTab === 'recent' ? 'pinned' : 'recent';
                      setMatterTab(nextTab);
                      const nextRef = nextTab === 'recent' ? matterRecentTabRef : matterPinnedTabRef;
                      nextRef.current?.focus();
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      setMatterTab('recent');
                      matterRecentTabRef.current?.focus();
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      setMatterTab('pinned');
                      matterPinnedTabRef.current?.focus();
                    }
                  }}
                >
                  <button
                    ref={matterRecentTabRef}
                    id="home-matters-tab-recent"
                    type="button"
                    role="tab"
                    aria-selected={matterTab === 'recent'}
                    aria-controls="home-matters-tabpanel"
                    tabIndex={matterTab === 'recent' ? 0 : -1}
                    data-testid="home-matters-tab-recent"
                    onClick={() => setMatterTab('recent')}
                    className={`relative isolate px-3 min-h-[44px] min-w-[44px] rounded-[7px] text-[0.83rem] font-semibold diwan-pressable ${
                      matterTab === 'recent' ? 'text-[#15594B]' : 'text-[#586E68]'
                    }`}
                  >
                    {matterTab === 'recent' && (
                      <span
                        ref={mattersTabPillRef}
                        aria-hidden="true"
                        className="absolute inset-0 -z-10 rounded-[7px] bg-white shadow-xs pointer-events-none"
                      />
                    )}
                    آخر زيارة
                  </button>
                  <button
                    ref={matterPinnedTabRef}
                    id="home-matters-tab-pinned"
                    type="button"
                    role="tab"
                    aria-selected={matterTab === 'pinned'}
                    aria-controls="home-matters-tabpanel"
                    tabIndex={matterTab === 'pinned' ? 0 : -1}
                    data-testid="home-matters-tab-pinned"
                    onClick={() => setMatterTab('pinned')}
                    className={`relative isolate px-3 min-h-[44px] min-w-[44px] rounded-[7px] text-[0.83rem] font-semibold diwan-pressable ${
                      matterTab === 'pinned' ? 'text-[#15594B]' : 'text-[#586E68]'
                    }`}
                  >
                    {matterTab === 'pinned' && (
                      <span
                        ref={mattersTabPillRef}
                        aria-hidden="true"
                        className="absolute inset-0 -z-10 rounded-[7px] bg-white shadow-xs pointer-events-none"
                      />
                    )}
                    المثبّتة (<bdi dir="ltr">{pinnedLoadStatus === 'loading' || pinnedLoadStatus === 'error' ? pinnedMatterIds.size : pinnedMatters.length}</bdi>)
                  </button>
                </div>
              </div>
              <Link
                href="/matters"
                className="inline-flex items-center gap-1.5 min-h-[44px] px-2 text-[0.875rem] font-semibold text-[#15594B] hover:underline"
              >
                <span>كل القضايا</span>
                <IconChevronLeft className="w-4 h-4" />
              </Link>
            </div>

            <div
              role="tabpanel"
              id="home-matters-tabpanel"
              aria-labelledby={matterTab === 'recent' ? 'home-matters-tab-recent' : 'home-matters-tab-pinned'}
            >
              {matterTab === 'pinned' ? (
                <div className="space-y-2">
                  {pinnedLoadError && (
                    <div
                      role="alert"
                      data-testid="home-pinned-error"
                      className="mt-2 rounded-[10px] border border-[#A83828]/35 bg-[#FCECE8] text-[#A83828] px-3 py-2 text-xs font-medium flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>{pinnedLoadError}</span>
                      <button
                        type="button"
                        data-testid="home-pinned-retry-button"
                        onClick={() => {
                          setPinnedLoadError(null);
                          setPinnedRetryNonce((n) => n + 1);
                        }}
                        className="min-h-[44px] px-3 rounded-[8px] bg-[#A83828] text-white text-xs font-bold shrink-0 focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
                      >
                        إعادة المحاولة
                      </button>
                    </div>
                  )}
                  {pinnedMatters.length === 0 ? (
                    pinnedLoadError ? null : pinnedLoadStatus === 'loading' && pinnedMatterIds.size > 0 ? (
                      <div role="status" aria-live="polite" className="py-7 text-center text-[0.9rem] text-[#586E68]">
                        جارٍ تحميل الملفات المثبّتة...
                      </div>
                    ) : (
                      <div className="py-7 text-center text-[0.9rem] text-[#586E68] space-y-1">
                        <IconStar className="w-6 h-6 mx-auto text-[#A3BFB5]" />
                        <p>ثبّت ملفًا عن طريق النجمة بجانب اسمه للوصول السريع خلال جلستك.</p>
                      </div>
                    )
                  ) : (
                    <div role="region" aria-label="قائمة الملفات المثبّتة" className="divide-y divide-[#E8EDE8] max-h-[420px] overflow-y-auto">
                      {pinnedMatters.map((m, idx) => (
                        <div
                          key={m.id}
                          data-testid={`home-pinned-matter-${m.id}`}
                          className="flex items-center gap-3 py-3 min-h-[64px]"
                        >
                          <button
                            type="button"
                            aria-label={`إلغاء تثبيت ${m.title}`}
                            aria-pressed={true}
                            onClick={() => {
                              const adjacent = pinnedMatters[idx + 1] ?? pinnedMatters[idx - 1];
                              togglePinMatter(m.id);
                              window.requestAnimationFrame(() => {
                                if (adjacent) {
                                  const nextBtn = document.querySelector<HTMLButtonElement>(
                                    `[data-testid="home-pinned-matter-${adjacent.id}"] button`
                                  );
                                  if (nextBtn) {
                                    nextBtn.focus();
                                    return;
                                  }
                                }
                                matterPinnedTabRef.current?.focus();
                              });
                            }}
                            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-[10px] inline-flex items-center justify-center text-[#A67124] hover:bg-[#FFF1DA] diwan-pressable"
                          >
                            <IconStar className="w-5 h-5" filled />
                          </button>
                          <Link href={`/matters/${m.id}`} className="flex-1 min-w-0 min-h-[44px] flex flex-col justify-center">
                            <div className="font-semibold text-[0.94rem] text-[#162E2A] hover:text-[#15594B] truncate">
                              {m.title}
                            </div>
                            <div className="text-[0.82rem] text-[#586E68] truncate">
                              {m.clientName} • <bdi dir="ltr">{m.fileCode}</bdi>
                            </div>
                          </Link>
                          <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : displayRecentMatters.length === 0 ? (
                <div className="py-7 text-center text-[0.9rem] text-[#586E68]">
                  لا توجد ملفات قضايا نشطة حالياً.
                </div>
              ) : (
                <div className="divide-y divide-[#E8EDE8]">
                  {displayRecentMatters.map((m) => {
                    const pinned = pinnedMatterIds.has(m.id);
                    return (
                      <div key={m.id} className="flex items-center gap-2.5 py-3 min-h-[64px]">
                        <button
                          type="button"
                          aria-label={pinned ? `إلغاء تثبيت ${m.title}` : `تثبيت ${m.title}`}
                          aria-pressed={pinned}
                          onClick={() => handleTogglePinWithFeedback(m.id)}
                          className={`w-11 h-11 min-w-[44px] min-h-[44px] rounded-[10px] inline-flex items-center justify-center diwan-pressable ${
                            pinned
                              ? 'text-[#A67124] bg-[#FFF1DA]/60'
                              : 'text-[#8EA39B] hover:bg-[#F5F6F2] hover:text-[#15594B]'
                          }`}
                        >
                          <IconStar
                            className={`w-[18px] h-[18px] ${poppedPinId === m.id && !isReducedMotion ? 'diwan-pin-pop' : ''}`}
                            filled={pinned}
                          />
                        </button>
                        <Link href={`/matters/${m.id}`} className="flex-1 min-w-0 min-h-[44px] flex flex-col justify-center">
                          <div className="font-semibold text-[0.94rem] text-[#162E2A] hover:text-[#15594B] truncate">
                            {m.title}
                          </div>
                          <div className="text-[0.82rem] text-[#586E68] truncate">
                            {m.clientName} • <bdi dir="ltr">{m.fileCode}</bdi>
                          </div>
                        </Link>
                        <span className="hidden sm:inline-block text-[0.79rem] px-2 py-0.5 rounded-[7px] bg-[#EFF2EF] text-[#586E68] shrink-0">
                          {m.subtitle}
                        </span>
                        <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <section
            data-diwan-section="fin"
            data-testid="home-finance-summary"
            className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0 diwan-secondary-arrive"
          >
            <div className="min-h-[56px] flex items-center justify-between gap-2 flex-wrap border-b border-[#E9EDE7]">
              <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A] flex items-center gap-2">
                <IconWallet className="w-[19px] h-[19px] text-[#15594B]" />
                <span>ملخص الحسابات</span>
              </h2>
              <Link
                href="/finance"
                className="inline-flex items-center gap-1.5 min-h-[44px] px-2 text-[0.875rem] font-semibold text-[#15594B] hover:underline"
              >
                <span>فتح الحسابات</span>
                <IconChevronLeft className="w-4 h-4" />
              </Link>
            </div>

            {financeUnavailable || !financeSummary ? (
              <div className="py-6 text-center text-[0.9rem] text-[#586E68]">
                تعذر قراءة ملخص الحسابات حالياً. يمكنك فتح صفحة الحسابات للتحقق المباشر.
              </div>
            ) : (
              <div className="divide-y divide-[#E8EDE8]">
                {financeLines.map((line) => (
                  <Link
                    key={line.label}
                    href={line.href}
                    className="flex items-center justify-between gap-3 py-3 min-h-[44px] text-[0.92rem] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px] transition-colors"
                  >
                    <span className="text-[#586E68]">{line.label}</span>
                    <strong className="font-bold text-[#162E2A] tabular-nums">
                      {privacyMode ? (
                        <span data-privacy-masked="true">
                          <span className="sr-only">المبلغ مخفي</span>
                          <span aria-hidden="true">{maskMoneyDisplay('')}</span>
                        </span>
                      ) : (
                        renderMoneyBidi(line.value)
                      )}
                    </strong>
                  </Link>
                ))}
              </div>
            )}
            <p className="text-[0.78rem] text-[#586E68] pt-2 border-t border-[#E9EDE7]">
              تُعرض الأتعاب والمصروفات المستردة وأمانات الموكلين بشكل منفصل دائماً دون دمج محاسبي.
            </p>
          </section>

          <section data-diwan-section="changes" className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0 diwan-secondary-arrive">
            <div className="min-h-[56px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
              <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A]">
                آخر النشاطات
              </h2>
            </div>

            {recentActivity.length === 0 ? (
              <div className="py-6 text-center text-[0.9rem] text-[#586E68]">
                لا توجد نشاطات حديثة مسجّلة.
              </div>
            ) : (
              <div className="divide-y divide-[#E8EDE8]">
                {recentActivity.slice(0, 6).map((act) => {
                  const content = (
                    <>
                      <div className="w-2 h-2 rounded-full bg-[#3EA585] shrink-0 mt-2" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <div className="text-[0.88rem] font-medium text-[#162E2A] leading-snug">
                          {act.label}
                        </div>
                        <div className="text-[0.78rem] text-[#586E68] truncate">
                          {act.matterTitle ? `${act.matterTitle} • ` : ''}
                          <bdi dir="rtl">{formatCairoInstantArabic(act.createdAtIso)}</bdi>
                        </div>
                      </div>
                    </>
                  );
                  const isNewAct = newActivityIds.has(act.id);
                  return act.matterId ? (
                    <Link
                      key={act.id}
                      href={`/matters/${act.matterId}`}
                      className={`flex items-start gap-2.5 py-2.5 min-h-[44px] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px] ${
                        isNewAct ? 'diwan-list-insert' : ''
                      }`}
                    >
                      {content}
                    </Link>
                  ) : (
                    <div
                      key={act.id}
                      className={`flex items-start gap-2.5 py-2.5 ${isNewAct ? 'diwan-list-insert' : ''}`}
                    >
                      {content}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      <div
        className="hidden print:block text-black bg-white space-y-5"
        id="printDay"
        data-print-ready={isPrintComplete ? 'complete' : 'incomplete'}
      >
        <div className="border-b-2 border-black pb-3 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold">ديوان — كشف عمل اليوم</h1>
            <p className="text-sm"><bdi dir="rtl">{overview.cairoTodayFormatted}</bdi> (<bdi dir="ltr">{overview.cairoToday}</bdi>)</p>
          </div>
          <div className="text-xs text-end">
            <div>الجلسات: <bdi dir="ltr">{agenda.hearings.length}</bdi></div>
            <div>المهام: <bdi dir="ltr">{renderedPrintTasksCompleted} / {renderedPrintTasksTotal}</bdi></div>
          </div>
        </div>

        {privacyMode && (
          <div className="border border-black p-2 text-xs font-bold">
            ملاحظة خصوصية: وضع إخفاء المبالغ مفعّل أثناء الطباعة — المبالغ المالية محجوبة في هذه النسخة.
          </div>
        )}

        <section className="space-y-2">
          <h2 className="text-base font-bold border-b border-black pb-1">جلسات اليوم (<bdi dir="ltr">{agenda.hearings.length}</bdi>)</h2>
          {agenda.hearings.length === 0 ? (
            <p className="text-xs">لا توجد جلسات مسجّلة اليوم.</p>
          ) : (
            <table className="w-full border-collapse border border-black text-xs">
              <thead>
                <tr className="bg-[#EFEFEF]">
                  <th className="border border-black px-2 py-1.5 text-right">الوقت</th>
                  <th className="border border-black px-2 py-1.5 text-right">الملف</th>
                  <th className="border border-black px-2 py-1.5 text-right">المحكمة والدائرة</th>
                  <th className="border border-black px-2 py-1.5 text-right">الموكل</th>
                </tr>
              </thead>
              <tbody>
                {agenda.hearings.map((h) => (
                  <tr key={h.id}>
                    <td className="border border-black px-2 py-1.5">{h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : 'بدون ساعة'}</td>
                    <td className="border border-black px-2 py-1.5">{h.matterTitle} (<bdi dir="ltr">{h.matterFileCode}</bdi>)</td>
                    <td className="border border-black px-2 py-1.5">{h.courtName}{h.circuit ? ` — ${h.circuit}` : ''}</td>
                    <td className="border border-black px-2 py-1.5">{h.clientNames.join('، ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-bold border-b border-black pb-1">
            مهام اليوم (<bdi dir="ltr">{renderedPrintTasks.length}</bdi>)
          </h2>
          {isPrintTruncated && (
            <div
              data-testid="home-print-incomplete-warning"
              className="border border-black p-2 text-xs font-bold"
            >
              تنبيه: القائمة المعروضة جزئية (<bdi dir="ltr">{renderedPrintTasks.length}</bdi> من{' '}
              <bdi dir="ltr">{renderedPrintTasksTotal}</bdi>). استخدم زر «طباعة اليوم» لتحميل جميع المهام قبل الطباعة.
            </div>
          )}
          {renderedPrintTasks.length === 0 ? (
            <p className="text-xs">لا توجد مهام مستحقة اليوم.</p>
          ) : (
            <ul className="list-disc ps-5 text-xs space-y-1">
              {renderedPrintTasks.map((t) => (
                <li key={t.id}>
                  {t.title} — {t.status === 'DONE' ? 'منجزة' : 'مفتوحة'}
                  {t.matterTitle ? ` (${t.matterTitle})` : ''}
                </li>
              ))}
            </ul>
          )}
        </section>

        {financeSummary && !financeUnavailable && (
          <section className="space-y-1">
            <h2 className="text-base font-bold border-b border-black pb-1">ملخص الحسابات</h2>
            <div className="grid grid-cols-2 gap-2 text-xs">
              {financeLines.map((l) => (
                <div key={l.label} className="flex justify-between border-b border-black/30 py-1">
                  <span>{l.label}</span>
                  <strong>
                    {privacyMode ? (
                      <span data-privacy-masked="true">
                        <span className="sr-only">المبلغ مخفي</span>
                        <span aria-hidden="true">{maskMoneyDisplay('')}</span>
                      </span>
                    ) : (
                      renderMoneyBidi(l.value)
                    )}
                  </strong>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}