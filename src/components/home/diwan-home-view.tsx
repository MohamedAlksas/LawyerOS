'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { completeTaskAction } from '@/modules/productivity/productivity-actions';
import type {
  ActionResult,
  AgendaHearingItemDTO,
  HomeActiveMatterDTO,
  HomeOverviewDTO,
  HomeTaskItemDTO,
} from '@/modules/productivity/productivity-types';
import { formatCairoDateArabic, formatCairoInstantArabic } from '@/lib/cairo-date';
import { formatEgpPiastres } from '@/lib/egp-money';
import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';
import { CourtElevationArt } from '@/components/diwan-artwork';
import { useDiwanPreferences } from '@/components/diwan-preferences';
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
  const [healthError, setHealthError] = useState(false);

  const [matterTab, setMatterTab] = useState<'pinned' | 'recent'>('recent');
  const [completingTaskId, setCompletingTaskId] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [justCheckedTaskIds, setJustCheckedTaskIds] = useState<Set<string>>(() => new Set());
  const taskIdempotencyRef = useRef<Map<string, string>>(new Map());
  const refreshAbortRef = useRef<AbortController | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);

  const {
    privacyMode,
    maskMoneyDisplay,
    pinnedMatterIds,
    togglePinMatter,
    recentMatters,
    showToast,
  } = useDiwanPreferences();

  const runHealthProbe = useCallback(() => {
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    fetch('/api/health/ready', {
      headers: { 'Cache-Control': 'no-cache' },
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted && healthAbortRef.current === controller) {
          setHealthError(!res.ok);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && healthAbortRef.current === controller) {
          setHealthError(true);
        }
      })
      .finally(() => {
        if (healthAbortRef.current === controller) {
          healthAbortRef.current = null;
        }
      });
  }, []);

  useEffect(() => {
    runHealthProbe();
    return () => {
      healthAbortRef.current?.abort();
      refreshAbortRef.current?.abort();
    };
  }, [runHealthProbe]);

  const refreshHome = useCallback(async (opts?: { silent?: boolean }) => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    if (!opts?.silent) setIsRefreshing(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/home', { cache: 'no-store', signal: controller.signal });
      const body = (await res.json().catch(() => null)) as ActionResult<HomeOverviewDTO> | null;
      if (
        isAuthFailureResponse(res, body && !body.success ? body.code : null) &&
        typeof window !== 'undefined'
      ) {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
      }
      if (controller.signal.aborted) return;
      if (!res.ok || !body || !body.success) {
        throw new LocalizedApiError(
          body && !body.success ? body.error : 'تعذر تحميل بيانات الرئيسية من الخادم.'
        );
      }
      setOverview(body.data);
      setHealthError(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل بيانات الرئيسية. يرجى المحاولة مجدداً.'));
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
        setIsRefreshing(false);
      }
    }
  }, []);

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
      showToast('تم إنجاز المهمة');
      void refreshHome({ silent: true });
    } catch {
      setTaskError('تعذر التحقق من اتصال الخادم. أعد المحاولة للتحقق من حالة المهمة.');
    } finally {
      setCompletingTaskId(null);
    }
  };

  const nowParts = useMemo(() => {
    if (overview?.generatedAtIso) {
      return getCairoNowParts(new Date(overview.generatedAtIso));
    }
    return getCairoNowParts();
  }, [overview]);

  const greeting = getCairoGreeting(initialCairoHour, actorName);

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
    for (const r of recentMatters) {
      if (!byId.has(r.id)) {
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
  }, [overview, pinnedMatterIds, recentMatters]);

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

  if (healthError || (!overview && loadError)) {
    return (
      <div className="max-w-4xl mx-auto" data-testid="dashboard-home">
        <ErrorContainer
          title="تعذر تحميل بيانات لوحة المتابعة"
          message={loadError || 'تعذر تحميل بيانات لوحة المتابعة. يرجى التحقق من الاتصال والمحاولة مجدداً.'}
          onRetry={() => {
            setHealthError(false);
            runHealthProbe();
            void refreshHome();
          }}
          headingLevel="h1"
        />
      </div>
    );
  }

  if (!overview) {
    return (
      <div
        className="max-w-4xl mx-auto bg-white rounded-[16px] border border-[#DFE6DF] p-12 text-center"
        data-testid="dashboard-home"
      >
        <LoadingIndicator label="جارٍ تحميل لوحة المكتب..." />
      </div>
    );
  }

  const { agenda, operatingAlerts, financeSummary, financeUnavailable, recentActivity } = overview;
  const featuredHearing = featuredInfo.featured;
  const remainingTimed = featuredInfo.remaining;
  const untimedHearings = agenda.untimedHearings;
  const remainingHearingsCount = remainingTimed.length + untimedHearings.length;
  const fallbackTomorrowHearing = !featuredHearing ? overview.tomorrowHearings[0] ?? null : null;

  const taskPct =
    overview.todayTasksTotal > 0
      ? Math.round((overview.todayTasksCompleted / overview.todayTasksTotal) * 100)
      : 0;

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
    <div className="space-y-5" data-testid="dashboard-home">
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
          </div>
        </div>

        <div className="flex items-center gap-[9px] shrink-0">
          <Link
            href="/agenda?court=1"
            data-testid="home-court-mode-link"
            className="inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 max-[739px]:px-2.5 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F9FBF7] hover:border-[#75948A] text-[0.92rem] max-[739px]:text-[0.83rem] font-semibold text-[#162E2A] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            <IconCourt className="w-[18px] h-[18px] text-[#15594B] shrink-0" />
            <span>وضع المحكمة</span>
          </Link>

          <button
            type="button"
            data-testid="home-print-day-button"
            onClick={() => window.print()}
            className="hidden min-[740px]:inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F9FBF7] hover:border-[#75948A] text-[0.92rem] font-semibold text-[#162E2A] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            <IconPrint className="w-[18px] h-[18px] text-[#15594B] shrink-0" />
            <span>طباعة اليوم</span>
          </button>

          <button
            type="button"
            data-testid="home-refresh-button"
            aria-label="تحديث الرئيسية"
            disabled={isRefreshing}
            onClick={() => void refreshHome()}
            className="inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-[12px] border border-[#D7E0D9] bg-white hover:bg-[#F9FBF7] text-[#36564D] disabled:opacity-50 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
          >
            <IconRefresh className={`w-[18px] h-[18px] ${isRefreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} />
          </button>
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="print:hidden rounded-[12px] border border-[#A83828]/35 bg-[#FCECE8] text-[#A83828] px-4 py-2.5 text-sm font-medium flex items-center justify-between gap-2"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void refreshHome()}
            className="min-h-[44px] px-3 rounded-[8px] bg-[#A83828] text-white text-xs font-bold shrink-0"
          >
            إعادة المحاولة
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 min-[740px]:grid-cols-[minmax(0,1.45fr)_minmax(290px,1fr)] min-[1031px]:grid-cols-[minmax(0,1.94fr)_minmax(315px,1fr)] gap-[14px] min-[740px]:gap-3 min-[1031px]:gap-5 items-start print:hidden">
        <div className="space-y-[18px] min-w-0">
          <section className="diwan-hero flex items-center" aria-label="الجلسة القادمة">
            <CourtElevationArt className="diwan-hero-arch absolute bottom-[-10px] start-0 w-[46%] max-[1030px]:w-[52%] max-[739px]:w-[62%] h-auto text-[#E4C789] opacity-[0.44] max-[1030px]:opacity-[0.23] -z-10" />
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
                      قضية <span className="font-semibold text-white">{renderProceedingLabel(featuredHearing.proceedingLabel)}</span>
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
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 max-[739px]:flex-1 max-[739px]:px-2 rounded-[10px] bg-[#F7DDA4] hover:bg-[#FFEAC1] text-[#183D34] text-[0.92rem] font-bold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconGavel className="w-[18px] h-[18px] shrink-0" />
                      <span>تسجيل النتيجة</span>
                    </Link>
                    <Link
                      href={`/matters/${featuredHearing.matterId}`}
                      data-testid="home-featured-matter-link"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 max-[739px]:flex-1 max-[739px]:px-2 rounded-[10px] border border-white/40 bg-[#194D42] hover:bg-[#2C6357] text-white text-[0.92rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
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
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] bg-[#F7DDA4] hover:bg-[#FFEAC1] text-[#183D34] text-[0.92rem] font-bold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconFolder className="w-[18px] h-[18px]" />
                      <span>تجهيز الملف</span>
                    </Link>
                    <Link
                      href={`/agenda?view=day&anchorDate=${encodeURIComponent(overview.tomorrowDate)}`}
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] border border-white/40 bg-[#194D42] hover:bg-[#2C6357] text-white text-[0.92rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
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
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] bg-[#F7DDA4] hover:bg-[#FFEAC1] text-[#183D34] text-[0.92rem] font-bold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconCalendar className="w-[18px] h-[18px]" />
                      <span>عرض الأجندة</span>
                    </Link>
                    <Link
                      href="/matters"
                      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-[10px] border border-white/40 bg-[#194D42] hover:bg-[#2C6357] text-white text-[0.92rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#EFCE89] focus-visible:outline-offset-2"
                    >
                      <IconFolder className="w-[18px] h-[18px]" />
                      <span>ملفات القضايا</span>
                    </Link>
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0">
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
                    className="flex items-center gap-3 min-[1031px]:gap-[13px] py-3 min-h-[76px] flex-wrap sm:flex-nowrap"
                  >
                    <span
                      className={`text-[0.86rem] font-semibold min-w-[82px] max-[739px]:min-w-[66px] text-center px-1.5 py-1.5 rounded-[8px] shrink-0 ${
                        h.hearingTime
                          ? 'bg-[#EDF5F1] text-[#15594B]'
                          : 'bg-[#FFF1DA] text-[#895613]'
                      }`}
                    >
                      {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : 'بدون ساعة'}
                    </span>

                    <div className="min-w-0 flex-1">
                      <Link
                        href={`/matters/${h.matterId}`}
                        className="font-semibold text-[0.94rem] text-[#162E2A] hover:text-[#15594B] hover:underline block truncate"
                      >
                        {h.matterTitle}
                      </Link>
                      <div className="text-[0.83rem] text-[#586E68] truncate">
                        {h.courtName}
                        {h.circuit ? ` • ${h.circuit}` : ''}
                      </div>
                    </div>

                    <div className="hidden min-[1231px]:block w-[28%] text-[0.85rem] text-[#586E68] truncate">
                      {h.clientNames.length > 0 ? h.clientNames.join('، ') : renderProceedingLabel(h.proceedingLabel)}
                    </div>

                    <Link
                      href={`/hearings/${h.id}/result?returnTo=/`}
                      className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2.5 rounded-[8px] bg-[#E4F1EA] hover:bg-[#D5EBDF] text-[#145C4A] text-[0.82rem] font-semibold shrink-0 diwan-pressable"
                    >
                      النتيجة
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

          <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0">
            <div className="min-h-[56px] flex items-center justify-between gap-2 flex-wrap border-b border-[#E9EDE7]">
              <div className="flex items-center gap-3 flex-wrap">
                <h2 className="text-[1.125rem] max-[739px]:text-[1.04rem] font-bold text-[#162E2A]">
                  ملفات المكتب
                </h2>
                <div role="tablist" aria-label="تصفية ملفات المكتب" className="inline-flex items-center gap-1 bg-[#F5F6F2] p-0.5 rounded-[9px]">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={matterTab === 'recent'}
                    data-testid="home-matters-tab-recent"
                    onClick={() => setMatterTab('recent')}
                    className={`px-3 min-h-[44px] min-w-[44px] rounded-[7px] text-[0.83rem] font-semibold diwan-pressable ${
                      matterTab === 'recent' ? 'bg-white text-[#15594B] shadow-xs' : 'text-[#586E68]'
                    }`}
                  >
                    آخر زيارة
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={matterTab === 'pinned'}
                    data-testid="home-matters-tab-pinned"
                    onClick={() => setMatterTab('pinned')}
                    className={`px-3 min-h-[44px] min-w-[44px] rounded-[7px] text-[0.83rem] font-semibold diwan-pressable ${
                      matterTab === 'pinned' ? 'bg-white text-[#15594B] shadow-xs' : 'text-[#586E68]'
                    }`}
                  >
                    المثبّتة (<bdi dir="ltr">{pinnedMatters.length}</bdi>)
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

            {matterTab === 'pinned' ? (
              pinnedMatters.length === 0 ? (
                <div className="py-7 text-center text-[0.9rem] text-[#586E68] space-y-1">
                  <IconStar className="w-6 h-6 mx-auto text-[#A3BFB5]" />
                  <p>ثبّت ملفًا عن طريق النجمة بجانب اسمه للوصول السريع خلال جلستك.</p>
                </div>
              ) : (
                <div className="divide-y divide-[#E8EDE8]">
                  {pinnedMatters.map((m) => (
                    <div key={m.id} className="flex items-center gap-3 py-3 min-h-[64px]">
                      <button
                        type="button"
                        aria-label={`إلغاء تثبيت ${m.title}`}
                        onClick={() => togglePinMatter(m.id)}
                        className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-[10px] inline-flex items-center justify-center text-[#A67124] hover:bg-[#FFF1DA] diwan-pressable"
                      >
                        <IconStar className="w-5 h-5" filled />
                      </button>
                      <Link href={`/matters/${m.id}`} className="flex-1 min-w-0">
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
              )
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
                        onClick={() => togglePinMatter(m.id)}
                        className={`w-11 h-11 min-w-[44px] min-h-[44px] rounded-[10px] inline-flex items-center justify-center diwan-pressable ${
                          pinned
                            ? 'text-[#A67124] bg-[#FFF1DA]/60'
                            : 'text-[#8EA39B] hover:bg-[#F5F6F2] hover:text-[#15594B]'
                        }`}
                      >
                        <IconStar className="w-[18px] h-[18px]" filled={pinned} />
                      </button>
                      <Link href={`/matters/${m.id}`} className="flex-1 min-w-0">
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
          </section>

          <section
            data-testid="home-finance-summary"
            className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0"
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
                    className="flex items-center justify-between gap-3 py-3 text-[0.92rem] hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px] transition-colors"
                  >
                    <span className="text-[#586E68]">{line.label}</span>
                    <strong className="font-bold text-[#162E2A] tabular-nums">
                      {renderMoneyBidi(maskMoneyDisplay(line.value))}
                    </strong>
                  </Link>
                ))}
              </div>
            )}
            <p className="text-[0.78rem] text-[#586E68] pt-2 border-t border-[#E9EDE7]">
              تُعرض الأتعاب والمصروفات المستردة وأمانات الموكلين بشكل منفصل دائماً دون دمج محاسبي.
            </p>
          </section>
        </div>        <div className="space-y-[18px] min-w-0">
          <section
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
                    <span className="w-10 h-10 rounded-[12px] bg-[#FCECE8] text-[#A83828] inline-grid place-items-center shrink-0">
                      <IconWarning className="w-5 h-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-[0.9rem] text-[#162E2A] leading-snug">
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
                      <span className={`w-10 h-10 rounded-[12px] inline-grid place-items-center shrink-0 ${tone}`}>
                        {icon}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-[0.9rem] text-[#162E2A] leading-snug">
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

          <section
            data-testid="home-tasks-panel"
            className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-3 min-w-0"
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
                  style={{ transform: `scaleX(${taskPct / 100})` }}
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
                        className="w-11 h-11 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 diwan-pressable shrink-0"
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
                              className={isDone && animateTick ? 'diwan-tick-path' : undefined}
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

          <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 max-[1030px]:px-4 max-[360px]:px-3 pt-1.5 pb-2.5 min-w-0">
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
                  return act.matterId ? (
                    <Link
                      key={act.id}
                      href={`/matters/${act.matterId}`}
                      className="flex items-start gap-2.5 py-2.5 hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px]"
                    >
                      {content}
                    </Link>
                  ) : (
                    <div key={act.id} className="flex items-start gap-2.5 py-2.5">
                      {content}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      <div className="hidden print:block text-black bg-white space-y-5" id="printDay">
        <div className="border-b-2 border-black pb-3 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold">ديوان — كشف عمل اليوم</h1>
            <p className="text-sm"><bdi dir="rtl">{overview.cairoTodayFormatted}</bdi> (<bdi dir="ltr">{overview.cairoToday}</bdi>)</p>
          </div>
          <div className="text-xs text-end">
            <div>الجلسات: <bdi dir="ltr">{agenda.hearings.length}</bdi></div>
            <div>المهام: <bdi dir="ltr">{overview.todayTasksCompleted} / {overview.todayTasksTotal}</bdi></div>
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
          <h2 className="text-base font-bold border-b border-black pb-1">مهام اليوم (<bdi dir="ltr">{overview.todayTasks.length}</bdi>)</h2>
          {overview.todayTasks.length === 0 ? (
            <p className="text-xs">لا توجد مهام مستحقة اليوم.</p>
          ) : (
            <ul className="list-disc ps-5 text-xs space-y-1">
              {overview.todayTasks.map((t) => (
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
                  <strong>{renderMoneyBidi(maskMoneyDisplay(l.value))}</strong>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}