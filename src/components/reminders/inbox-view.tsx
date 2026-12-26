'use client';

import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GuardedLink as Link, useLeaveGuard } from '@/components/navigation-guard';
import { useRouter } from 'next/navigation';
import {
  markReminderReadAction,
  retryFailedReminderJobAction,
  updateReminderRuleAction,
} from '@/modules/reminders/reminder-actions';
import type {
  ActionResult,
  FailedReminderJobDTO,
  InboxItemDTO,
  InboxOverviewDTO,
  ReminderRuleDTO,
  WorkerHealthState,
} from '@/modules/reminders/reminder-types';
import { formatCairoDateArabic } from '@/lib/cairo-date';
import { normalizeArabicDigits } from '@/lib/normalization';
import { EmptyStateContainer, ErrorContainer, LoadingIndicator } from '@/components/presentation-state';
import { useNewItemIds } from '@/components/diwan-motion';
import { generateClientRequestId, isAuthFailureResponse, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import {
  formatCairoInstantArabic,
  isUncertainMutationOutcome,
  renderArabicTimeLabel,
} from '@/components/productivity/productivity-ui-types';
import {
  IconBell,
  IconCheck,
  IconClock,
  IconFolder,
  IconRefresh,
  IconSettings,
  IconWarning,
} from '@/components/stitch-icons';

interface InboxViewProps {
  initialOverview: InboxOverviewDTO | null;
  initialError?: string;
}

type InboxFilter = 'all' | 'unread' | 'overdue';

const WORKER_STATUS_META: Record<
  WorkerHealthState,
  { label: string; badgeClass: string; summary: string }
> = {
  HEALTHY: {
    label: 'يعمل بصورة طبيعية',
    badgeClass: 'bg-emerald-50 text-[#206452] border-emerald-300',
    summary: 'التذكيرات تعمل وصندوق التنبيهات يتحدّث بانتظام.',
  },
  FAILED: {
    label: 'متعطل — توجد مهام متعثرة',
    badgeClass: 'bg-red-50 text-[#A4262C] border-red-300',
    summary: 'فشلت إحدى مهام التذكير بعد استنفاد المحاولات أو رُصد خطأ تشغيلي.',
  },
  RESTORE_MODE: {
    label: 'وضع الاستعادة (الإرسال معطّل)',
    badgeClass: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
    summary: 'نظام التذكيرات متوقف مؤقتاً في وضع الاستعادة لحين المراجعة اليدوية.',
  },
  STALE: {
    label: 'تأخر التحديث',
    badgeClass: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
    summary: 'تأخر تحديث التذكيرات. راجع الأجندة مباشرة.',
  },
  NOT_STARTED: {
    label: 'لم يبدأ التشغيل بعد',
    badgeClass: 'bg-[#F7F8F5] text-[#586B65] border-[#E1E5DF]',
    summary: 'لم يبدأ تشغيل التذكيرات. راجع الأجندة لحين بدء التشغيل.',
  },
};

const SOURCE_TYPE_LABELS: Record<string, string> = {
  Hearing: 'جلسة قضائية',
  Deadline: 'موعد قانوني',
  Task: 'مهمة إجرائية',
};

const RULE_EVENT_LABELS: Record<ReminderRuleDTO['eventType'], string> = {
  HEARING: 'الجلسات القضائية',
  DEADLINE: 'المواعيد القانونية المؤكدة',
  TASK: 'المهام الإجرائية المؤرخة',
};

export function InboxView({ initialOverview, initialError }: InboxViewProps) {
  const router = useRouter();
  const [overview, setOverview] = useState<InboxOverviewDTO | null>(initialOverview);
  const newInboxItemIds = useNewItemIds(overview ? overview.items.map((item) => item.id) : []);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [markingId, setMarkingId] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [savingRuleId, setSavingRuleId] = useState<string | null>(null);
  const [ruleDrafts, setRuleDrafts] = useState<
    Record<string, { dayOffset: string; reminderTime: string; enabled: boolean }>
  >(() => {
    const initial: Record<string, { dayOffset: string; reminderTime: string; enabled: boolean }> = {};
    for (const r of initialOverview?.rules ?? []) {
      initial[r.id] = { dayOffset: String(r.dayOffset), reminderTime: r.reminderTime, enabled: r.enabled };
    }
    return initial;
  });
  const [prevInitialProps, setPrevInitialProps] = useState({ initialOverview, initialError });
  if (
    prevInitialProps.initialOverview !== initialOverview ||
    prevInitialProps.initialError !== initialError
  ) {
    const prevRules = overview?.rules ?? prevInitialProps.initialOverview?.rules ?? [];
    const prevRuleMap = new Map(prevRules.map((r) => [r.id, r]));
    setPrevInitialProps({ initialOverview, initialError });
    setOverview(initialOverview);
    setLoadError(initialError ?? null);
    if (initialOverview?.rules) {
      const next: Record<string, { dayOffset: string; reminderTime: string; enabled: boolean }> = {};
      for (const r of initialOverview.rules) {
        const prevDraft = ruleDrafts[r.id];
        const prevRule = prevRuleMap.get(r.id);
        const isDirty = Boolean(
          prevDraft &&
            prevRule &&
            (prevDraft.dayOffset !== String(prevRule.dayOffset) ||
              prevDraft.reminderTime !== prevRule.reminderTime ||
              prevDraft.enabled !== prevRule.enabled)
        );
        next[r.id] = isDirty
          ? prevDraft
          : { dayOffset: String(r.dayOffset), reminderTime: r.reminderTime, enabled: r.enabled };
      }
      setRuleDrafts(next);
    }
  }

  const overviewRef = useRef<InboxOverviewDTO | null>(initialOverview);
  useEffect(() => {
    overviewRef.current = overview;
  }, [overview]);
  const retryJobKeysRef = useRef<Map<string, string>>(new Map());
  const ruleKeysRef = useRef<Map<string, string>>(new Map());
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const actionErrorRef = useRef<HTMLDivElement | null>(null);
  const [actionErrorSeq, setActionErrorSeq] = useState(0);
  const triggerActionError = (msg: string) => {
    setActionError(msg);
    setActionErrorSeq((s) => s + 1);
  };
  useEffect(() => {
    if (actionError && actionErrorSeq > 0) {
      actionErrorRef.current?.focus();
    }
  }, [actionError, actionErrorSeq]);
  const markReadMutexRef = useRef(false);
  const retryJobMutexRef = useRef(false);
  const saveRuleMutexRef = useRef(false);

  const hasUnsavedRuleDrafts = Boolean(
    overview?.rules.some((rule) => {
      const draft = ruleDrafts[rule.id];
      if (!draft) return false;
      return (
        draft.dayOffset !== String(rule.dayOffset) ||
        draft.reminderTime !== rule.reminderTime ||
        draft.enabled !== rule.enabled
      );
    })
  );
  useLeaveGuard(hasUnsavedRuleDrafts, Boolean(markingId || retryingJobId || savingRuleId));

  const syncRuleDrafts = useCallback(
    (nextRules: ReminderRuleDTO[], prevRules: ReminderRuleDTO[] = [], resetRuleId?: string) => {
      const prevRuleMap = new Map(prevRules.map((r) => [r.id, r]));
      setRuleDrafts((prev) => {
        const next: Record<string, { dayOffset: string; reminderTime: string; enabled: boolean }> = {};
        for (const r of nextRules) {
          const prevDraft = prev[r.id];
          const prevRule = prevRuleMap.get(r.id);
          const isDirty =
            r.id !== resetRuleId &&
            Boolean(
              prevDraft &&
                prevRule &&
                (prevDraft.dayOffset !== String(prevRule.dayOffset) ||
                  prevDraft.reminderTime !== prevRule.reminderTime ||
                  prevDraft.enabled !== prevRule.enabled)
            );
          next[r.id] = isDirty
            ? prevDraft
            : { dayOffset: String(r.dayOffset), reminderTime: r.reminderTime, enabled: r.enabled };
        }
        return next;
      });
    },
    []
  );

  useEffect(() => {
    return () => {
      refreshAbortRef.current?.abort();
    };
  }, []);

  const refreshInbox = useCallback(async (resetRuleId?: string) => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const seq = ++refreshSeqRef.current;

    setIsRefreshing(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/reminders/inbox', {
        cache: 'no-store',
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => null)) as ActionResult<InboxOverviewDTO> | null;
      if (isAuthFailureResponse(res, body && !body.success ? body.code : null) && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
      }
      if (seq !== refreshSeqRef.current) return;
      if (!res.ok || !body || !body.success) {
        throw new LocalizedApiError(
          body && !body.success
            ? body.error
            : 'تعذر تحديث صندوق التنبيهات من الخادم. تحقق من الاتصال وأعد المحاولة.'
        );
      }
      const prevRules = overviewRef.current?.rules ?? [];
      overviewRef.current = body.data;
      setOverview(body.data);
      syncRuleDrafts(body.data.rules, prevRules, resetRuleId);
    } catch (err) {
      if (controller.signal.aborted || seq !== refreshSeqRef.current) return;
      setLoadError(
        toLocalizedErrorMessage(err, 'تعذر الاتصال بالخادم لتحديث صندوق التنبيهات.')
      );
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
      }
      if (seq === refreshSeqRef.current) {
        setIsRefreshing(false);
      }
    }
  }, [syncRuleDrafts]);

  useEffect(() => {
    const handleInboxUpdated = (event: Event) => {
      const source = (event as CustomEvent<{ source?: string }>).detail?.source;
      if (source === 'inbox') return;
      void refreshInbox();
    };
    window.addEventListener('lawoffice:inbox-updated', handleInboxUpdated);
    return () => {
      window.removeEventListener('lawoffice:inbox-updated', handleInboxUpdated);
    };
  }, [refreshInbox]);

  const handleMarkRead = async (item: InboxItemDTO) => {
    if (markReadMutexRef.current || markingId || item.isRead) return;
    markReadMutexRef.current = true;
    setActionError(null);
    setActionNotice(null);
    setMarkingId(item.id);
    try {
      const res = await markReminderReadAction({
        deliveryId: item.id,
        idempotencyKey: generateClientRequestId('inbox-read'),
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setActionError(res.error || 'تعذر تأشير التنبيه كمقروء.');
        return;
      }
      setActionNotice(
        'تم تأشير التنبيه كمقروء في الصندوق (ولم تتغير حالة المهمة أو الموعد القانوني المرتبط).'
      );
      await refreshInbox();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('lawoffice:inbox-updated', { detail: { source: 'inbox' } }));
      }
      router.refresh();
    } catch {
      setActionError('تعذر الاتصال بالخادم لتأشير التنبيه. يمكنك إعادة المحاولة.');
    } finally {
      markReadMutexRef.current = false;
      setMarkingId(null);
    }
  };

  const handleRetryFailedJob = async (job: FailedReminderJobDTO) => {
    if (retryJobMutexRef.current || retryingJobId) return;
    retryJobMutexRef.current = true;
    setActionError(null);
    setActionNotice(null);

    const opKey = `retry:${job.id}:${job.updatedAt}`;
    const idempotencyKey =
      retryJobKeysRef.current.get(opKey) ?? generateClientRequestId('inbox-retry-job');
    retryJobKeysRef.current.set(opKey, idempotencyKey);

    setRetryingJobId(job.id);
    try {
      const res = await retryFailedReminderJobAction({
        jobRunId: job.id,
        idempotencyKey,
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (!isUncertainMutationOutcome(res.code)) {
          retryJobKeysRef.current.delete(opKey);
        }
        setActionError(res.error || 'تعذر جدولة إعادة تشغيل مهمة التذكير.');
        return;
      }

      retryJobKeysRef.current.delete(opKey);
      setActionNotice('تمت إعادة جدولة مهمة التذكير للتنفيذ عند الفحص التالي للعامل.');
      await refreshInbox();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('lawoffice:inbox-updated', { detail: { source: 'inbox' } }));
      }
      router.refresh();
    } catch {
      setActionError('تعذر الاتصال بالخادم لإعادة تشغيل مهمة التذكير. يمكنك إعادة المحاولة.');
    } finally {
      retryJobMutexRef.current = false;
      setRetryingJobId(null);
    }
  };

  const handleSaveRule = async (rule: ReminderRuleDTO) => {
    if (saveRuleMutexRef.current || savingRuleId) return;
    const draft = ruleDrafts[rule.id];
    if (!draft) return;

    const trimmedOffset = normalizeArabicDigits(draft.dayOffset).trim();
    if (!/^\d+$/.test(trimmedOffset)) {
      triggerActionError('عدد الأيام يجب أن يكون رقماً صحيحاً بين 0 و 365.');
      return;
    }
    const parsedDayOffset = Number.parseInt(trimmedOffset, 10);
    if (parsedDayOffset < 0 || parsedDayOffset > 365) {
      triggerActionError('عدد الأيام يجب أن يكون رقماً صحيحاً بين 0 و 365.');
      return;
    }

    saveRuleMutexRef.current = true;

    setActionError(null);
    setActionNotice(null);

    const opKey = `rule:${rule.id}:${rule.version}:${parsedDayOffset}:${draft.reminderTime}:${draft.enabled}`;
    const idempotencyKey =
      ruleKeysRef.current.get(opKey) ?? generateClientRequestId('inbox-rule');
    ruleKeysRef.current.set(opKey, idempotencyKey);

    setSavingRuleId(rule.id);
    try {
      const res = await updateReminderRuleAction({
        ruleId: rule.id,
        expectedVersion: rule.version,
        dayOffset: parsedDayOffset,
        reminderTime: draft.reminderTime,
        enabled: draft.enabled,
        idempotencyKey,
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (!isUncertainMutationOutcome(res.code)) {
          ruleKeysRef.current.delete(opKey);
        }
        setActionError(res.error || 'تعذر حفظ سياسة التذكير.');
        return;
      }

      ruleKeysRef.current.delete(opKey);
      const savedRule = res.data;
      const nextOverview = overviewRef.current
        ? {
            ...overviewRef.current,
            rules: overviewRef.current.rules.map((r) => (r.id === savedRule.id ? savedRule : r)),
          }
        : null;
      if (nextOverview) {
        overviewRef.current = nextOverview;
        setOverview(nextOverview);
      }
      setRuleDrafts((prev) => ({
        ...prev,
        [savedRule.id]: {
          dayOffset: String(savedRule.dayOffset),
          reminderTime: savedRule.reminderTime,
          enabled: savedRule.enabled,
        },
      }));
      setActionNotice('تم تحديث سياسة التذكير بنجاح.');
      await refreshInbox(rule.id);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('lawoffice:inbox-updated', { detail: { source: 'inbox' } }));
      }
      router.refresh();
    } catch {
      setActionError('تعذر الاتصال بالخادم لحفظ سياسة التذكير.');
    } finally {
      saveRuleMutexRef.current = false;
      setSavingRuleId(null);
    }
  };

  if (!overview && isRefreshing) {
    return (
      <div className="space-y-6" data-testid="inbox-view">
        <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-8">
          <LoadingIndicator label="جارٍ تحميل صندوق التنبيهات..." />
        </div>
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="space-y-6" data-testid="inbox-view">
        <ErrorContainer
          title="تعذر تحميل صندوق التنبيهات"
          message={loadError || 'حدث خطأ أثناء الاتصال بالخادم.'}
          onRetry={() => void refreshInbox()}
          isRetrying={isRefreshing}
          headingLevel="h1"
        />
      </div>
    );
  }

  const workerMeta = WORKER_STATUS_META[overview.workerHealth.status];
  const filteredItems = overview.items.filter((item) => {
    if (filter === 'unread') return !item.isRead;
    if (filter === 'overdue') return item.isOverdue || item.isMissed;
    return true;
  });

  return (
    <div className="space-y-3 sm:space-y-5 max-w-[1200px] mx-auto min-w-0 w-full" data-testid="inbox-view">
      {/* Operational Header */}
      <section className="bg-white border border-[#E1E5DF] rounded-[9px] p-3.5 sm:p-5 space-y-2.5 shadow-xs min-w-0">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-2">
          <div className="space-y-1.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-2xl font-bold text-[#182E2A] [overflow-wrap:anywhere]">
                صندوق التنبيهات
              </h1>
              <span
                data-testid="worker-health-badge"
                className={`inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-[9px] border max-w-full [overflow-wrap:anywhere] ${workerMeta.badgeClass}`}
              >
                <IconBell className="w-3.5 h-3.5 shrink-0" />
                <span>حالة التذكيرات: {workerMeta.label}</span>
              </span>
            </div>
            <p
              className="text-xs text-[#586B65] [overflow-wrap:anywhere]"
              data-testid="inbox-last-refresh"
              data-refreshed-at={overview.workerHealth.lastRefreshedAt}
            >
              آخر تحديث للقائمة:{' '}
              <strong className="text-[#182E2A]">
                {formatCairoInstantArabic(overview.workerHealth.lastRefreshedAt)}
              </strong>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="inbox-refresh-button"
              onClick={() => void refreshInbox()}
              disabled={isRefreshing}
              className="min-h-[44px] min-w-[44px] px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white rounded-[9px] text-sm font-semibold inline-flex items-center gap-2 transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
            >
              <IconRefresh className={`w-4 h-4 shrink-0 ${isRefreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} />
              <span>{isRefreshing ? 'جارٍ التحديث...' : 'تحديث الصندوق'}</span>
            </button>
            <Link
              href="/today"
              className="min-h-[44px] px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] rounded-[9px] text-sm font-medium inline-flex items-center gap-1.5 transition-colors"
            >
              <span>العودة إلى اليوم</span>
            </Link>
          </div>
        </div>

        {/* Refresh / Connectivity Error Banner while keeping existing view visible */}
        {loadError && (
          <div
            role="alert"
            data-testid="inbox-refresh-error"
            className="p-3.5 bg-red-50 border border-red-300 text-[#A4262C] rounded-[9px] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          >
            <div className="flex items-start gap-2 text-sm font-medium min-w-0">
              <IconWarning className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="[overflow-wrap:anywhere]">{loadError}</span>
            </div>
            <button
              type="button"
              data-testid="inbox-error-retry-button"
              onClick={() => void refreshInbox()}
              disabled={isRefreshing}
              className="min-h-[44px] px-4 py-2 bg-[#A4262C] hover:bg-[#861F24] text-white text-xs font-bold rounded-[9px] shrink-0 transition-colors"
            >
              إعادة المحاولة
            </button>
          </div>
        )}

        <p data-testid="inbox-delivery-limit-notice" className="text-sm leading-relaxed text-[#435E56]">
          التنبيهات متاحة داخل التطبيق فقط مع تشغيل التذكيرات. قد لا تصلك عند إغلاق التطبيق أو انقطاع الاتصال. قراءة التنبيه لا تُنهي المهمة ولا تغيّر الموعد.
        </p>
        {overview.failedJobs.length > 0 && (
          <a href="#failed-reminders" className="flex flex-wrap items-center gap-2 min-h-[44px] rounded-lg bg-[#FFF1DA] text-[#75430D] px-3 py-2 text-sm font-bold [overflow-wrap:anywhere]">
            <IconWarning className="w-4 h-4 shrink-0" />
            راجع الأجندة · تذكيرات متعثرة ({overview.failedJobs.length})
            <span className="underline">عرض التفاصيل</span>
          </a>
        )}
      </section>


      {actionNotice && (
        <div
          role="status"
          data-testid="inbox-action-notice"
          className="p-3 bg-emerald-50 border border-emerald-200 text-[#206452] rounded-[9px] text-sm font-medium"
        >
          {actionNotice}
        </div>
      )}
      {actionError && (
        <div
          ref={actionErrorRef}
          tabIndex={-1}
          role="alert"
          data-testid="inbox-action-error"
          className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#A4262C]"
        >
          {actionError}
        </div>
      )}

      {/* Reminder Inbox List */}
      <section
        data-testid="inbox-items-section"
        aria-labelledby="inbox-items-heading"
        className="bg-white border border-[#E1E5DF] rounded-[9px] overflow-hidden shadow-xs"
      >
        <div className="p-4 border-b border-[#E1E5DF] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <IconBell className="w-5 h-5 text-[#15594B]" />
            <h2
              id="inbox-items-heading"
              data-testid="inbox-items-heading"
              className="text-lg font-bold text-[#182E2A]"
            >
              التنبيهات الواردة ({filteredItems.length})
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="تصفية التنبيهات">
            <button
              type="button"
              data-testid="inbox-filter-all"
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
              className={`min-h-[44px] px-3 py-1.5 rounded-[9px] text-xs font-bold border transition-colors ${
                filter === 'all'
                  ? 'bg-[#15594B] text-white border-[#15594B]'
                  : 'bg-white text-[#586B65] border-[#E1E5DF] hover:bg-[#F7F8F5]'
              }`}
            >
              الكل ({overview.items.length})
            </button>
            <button
              type="button"
              data-testid="inbox-filter-unread"
              aria-pressed={filter === 'unread'}
              onClick={() => setFilter('unread')}
              className={`min-h-[44px] px-3 py-1.5 rounded-[9px] text-xs font-bold border transition-colors ${
                filter === 'unread'
                  ? 'bg-[#15594B] text-white border-[#15594B]'
                  : 'bg-white text-[#586B65] border-[#E1E5DF] hover:bg-[#F7F8F5]'
              }`}
            >
              غير مقروءة ({overview.unreadCount})
            </button>
            <button
              type="button"
              data-testid="inbox-filter-overdue"
              aria-pressed={filter === 'overdue'}
              onClick={() => setFilter('overdue')}
              className={`min-h-[44px] px-3 py-1.5 rounded-[9px] text-xs font-bold border transition-colors ${
                filter === 'overdue'
                  ? 'bg-[#15594B] text-white border-[#15594B]'
                  : 'bg-white text-[#586B65] border-[#E1E5DF] hover:bg-[#F7F8F5]'
              }`}
            >
              متأخرة / فائتة ({overview.overdueCount})
            </button>
          </div>
        </div>

        {filteredItems.length === 0 ? (
          <div className="p-6">
            <EmptyStateContainer
              testId="inbox-empty-state"
              title="لا توجد تنبيهات مطابقة حالياً"
              description="ستظهر هنا تنبيهات الجلسات القضائية والمواعيد القانونية المؤكدة والمهام فور استحقاقها ومعالجتها عبر عامل التذكيرات."
            />
          </div>
        ) : (
          <div className="divide-y divide-[#E1E5DF]">
            {filteredItems.map((item) => (
              <article
                key={item.id}
                data-testid={`inbox-item-${item.id}`}
                className={`p-5 transition-colors flex flex-col lg:flex-row lg:items-start justify-between gap-4 min-w-0 ${
                  item.isRead ? 'bg-white' : 'bg-[#F7F8F5]'
                } ${newInboxItemIds.has(item.id) ? 'diwan-list-insert' : ''}`}
              >
                <div className="space-y-2 flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid={`inbox-read-badge-${item.id}`}
                      className={`text-xs font-bold px-2.5 py-0.5 rounded-[9px] border ${
                        item.isRead
                          ? 'bg-[#F7F8F5] text-[#586B65] border-[#E1E5DF]'
                          : 'bg-[#E8F2ED] text-[#15594B] border-[#206452/20]'
                      }`}
                    >
                      {item.isRead ? 'مقروء' : 'غير مقروء • متاح بالصندوق'}
                    </span>

                    <span className="text-xs font-medium px-2 py-0.5 rounded-[9px] bg-[#F7F8F5] text-[#586B65] border border-[#E1E5DF]">
                      {SOURCE_TYPE_LABELS[item.sourceType] ?? item.sourceType}
                    </span>

                    {item.isOverdue && (
                      <span
                        data-testid={`inbox-overdue-badge-${item.id}`}
                        className="text-xs font-bold px-2 py-0.5 rounded-[9px] border bg-red-50 text-[#A4262C] border-red-300"
                      >
                        متأخر عن الموعد
                      </span>
                    )}

                    {item.isMissed && !item.isOverdue && (
                      <span
                        data-testid={`inbox-missed-badge-${item.id}`}
                        className="text-xs font-bold px-2 py-0.5 rounded-[9px] border bg-[#FBF3DF] text-[#805C24] border-[#EACA88]"
                      >
                        تنبيه فائت أثناء التوقف
                      </span>
                    )}

                    {item.matterFileCode && (
                      <bdi
                        dir="ltr"
                        className="text-xs font-mono font-semibold text-[#15594B] bg-[#E8F2ED] px-2 py-0.5 rounded-[9px] border border-[#206452/20]"
                      >
                        {item.matterFileCode}
                      </bdi>
                    )}
                  </div>

                  <h3 className="text-base font-bold text-[#182E2A] [overflow-wrap:anywhere]">
                    {item.title}
                  </h3>
                  <p className="text-sm text-[#586B65] leading-relaxed [overflow-wrap:anywhere]">
                    {item.body}
                  </p>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#586B65] pt-1">
                    {item.eventDate && (
                      <span className="inline-flex items-center gap-1">
                        <IconClock className="w-3.5 h-3.5 text-[#15594B]" />
                        <span>
                          تاريخ الواقعة: {formatCairoDateArabic(item.eventDate)} ({item.eventTime ? renderArabicTimeLabel(item.timeLabel) : item.timeLabel})
                        </span>
                      </span>
                    )}
                    <span>
                      {item.deliveredAt ? 'وقت التسليم بالصندوق:' : 'الموعد المجدول للتنبيه:'}{' '}
                      <strong className="text-[#182E2A]">
                        {formatCairoInstantArabic(item.deliveredAt ?? item.scheduledAt)}
                      </strong>
                    </span>
                    {item.readAt && (
                      <span>
                        تاريخ القراءة:{' '}
                        <strong className="text-[#182E2A]">
                          {formatCairoInstantArabic(item.readAt)}
                        </strong>
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!item.isRead && (
                    <button
                      type="button"
                      data-testid={`mark-reminder-read-${item.id}`}
                      disabled={Boolean(markingId)}
                      onClick={() => handleMarkRead(item)}
                      className="min-h-[44px] px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white text-xs font-bold rounded-[9px] inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                    >
                      <IconCheck className="w-4 h-4" />
                      <span>
                        {markingId === item.id ? 'جارٍ التأشير...' : 'تأشير كمقروء'}
                      </span>
                    </button>
                  )}
                  {item.targetHref && (
                    <Link
                      href={item.targetHref}
                      className="min-h-[44px] px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-xs font-medium rounded-[9px] inline-flex items-center gap-1.5 transition-colors"
                    >
                      <IconFolder className="w-4 h-4 text-[#586B65]" />
                      <span>فتح المصدر</span>
                    </Link>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Terminal Failed Reminder Jobs */}
      {overview.failedJobs.length > 0 && (
        <section
          id="failed-reminders" tabIndex={-1} data-testid="inbox-failed-jobs-section"
          aria-labelledby="failed-jobs-heading"
          className="bg-white border border-red-300 rounded-[9px] overflow-hidden shadow-xs"
        >
          <div className="p-4 bg-red-50 border-b border-red-200 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <IconWarning className="w-5 h-5 text-[#A4262C] shrink-0" />
              <h2 id="failed-jobs-heading" className="text-base font-bold text-[#A4262C]">
                مهام تذكير متعثرة ({overview.failedJobs.length})
              </h2>
            </div>
            <span className="text-xs font-semibold text-[#A4262C]">
              توقفت بعد استنفاد المحاولات — أعد التشغيل يدوياً بعد فحص السبب
              {overview.failedJobs.length < overview.failedCount
                ? ` (يُعرض أحدث ${overview.failedJobs.length} من أصل ${overview.failedCount})`
                : ''}
            </span>
          </div>

          <div className="divide-y divide-[#E1E5DF]">
            {overview.failedJobs.map((job) => (
              <article
                key={job.id}
                data-testid={`failed-job-card-${job.id}`}
                className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 min-w-0"
              >
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold px-2 py-0.5 rounded border bg-red-50 text-[#A4262C] border-red-300">
                      فشل نهائي ({job.attemptCount}/{job.maxAttempts})
                    </span>
                    <span className="text-sm font-bold text-[#182E2A] [overflow-wrap:anywhere]">
                      {job.sourceLabel}
                    </span>
                    {job.matterFileCode && (
                      <bdi
                        dir="ltr"
                        className="text-xs font-mono text-[#15594B] bg-[#E8F2ED] px-2 py-0.5 rounded border border-[#206452/20] [overflow-wrap:anywhere]"
                      >
                        {job.matterFileCode}
                      </bdi>
                    )}
                  </div>
                  <p
                    data-testid={`failed-job-error-${job.id}`}
                    className="text-xs text-[#A4262C] bg-red-50/70 border border-red-200 rounded p-2 [overflow-wrap:anywhere]"
                  >
                    السبب: {job.lastError}
                  </p>
                  <p className="text-xs text-[#586B65] [overflow-wrap:anywhere]">
                    موعد التنبيه المجدول: {formatCairoInstantArabic(job.scheduledAt)}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid={`retry-failed-job-${job.id}`}
                    disabled={Boolean(retryingJobId)}
                    onClick={() => handleRetryFailedJob(job)}
                    className="min-h-[44px] px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white text-xs font-bold rounded-[9px] inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                  >
                    <IconRefresh className="w-4 h-4" />
                    <span>
                      {retryingJobId === job.id ? 'جارٍ إعادة التشغيل...' : 'إعادة المحاولة الآن'}
                    </span>
                  </button>
                  {job.targetHref && (
                    <Link
                      href={job.targetHref}
                      className="min-h-[44px] px-3.5 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-xs font-medium rounded-[9px] inline-flex items-center gap-1.5 transition-colors"
                    >
                      <IconFolder className="w-4 h-4 text-[#586B65]" />
                      <span>فتح المصدر</span>
                    </Link>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {/* Worker Health & Counters */}
      <section
        data-testid="worker-health-card"
        aria-label="حالة التذكيرات والإحصاءات"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 min-w-0"
      >
        <div className="sm:col-span-2 lg:col-span-2 bg-white border border-[#E1E5DF] rounded-[9px] p-4 space-y-2 shadow-xs min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-[#182E2A]">تفاصيل تشغيل التذكيرات</h2>
            <span className={`text-xs font-bold px-2 py-0.5 rounded border max-w-full [overflow-wrap:anywhere] ${workerMeta.badgeClass}`}>
              {workerMeta.label}
            </span>
          </div>
          <p className="text-xs text-[#586B65] leading-relaxed [overflow-wrap:anywhere]">
            {workerMeta.summary}
          </p>
          <div className="text-xs text-[#586B65] space-y-1 pt-1 border-t border-[#E1E5DF]">
            <div data-testid="worker-last-poll" className="[overflow-wrap:anywhere]">
              آخر فحص: <strong className="text-[#182E2A]">{formatCairoInstantArabic(overview.workerHealth.lastPollAt)}</strong>
            </div>
            <div data-testid="worker-last-success" className="[overflow-wrap:anywhere]">
              آخر تشغيل ناجح:{' '}
              <strong className="text-[#182E2A]">
                {formatCairoInstantArabic(overview.workerHealth.lastSuccessAt)}
              </strong>
            </div>
            {overview.workerHealth.lastError && (
              <div data-testid="worker-last-error" className="text-[#A4262C] [overflow-wrap:anywhere]">
                آخر خطأ مسجل: {overview.workerHealth.lastError}
              </div>
            )}
          </div>
        </div>

        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex flex-col justify-between shadow-xs min-w-0">
          <span className="text-xs font-semibold text-[#586B65]">تنبيهات غير مقروءة</span>
          <strong className="text-2xl font-bold text-[#15594B] mt-2" data-testid="inbox-unread-count">
            {overview.unreadCount}
          </strong>
          <span className="text-xs text-[#586B65] mt-1">متاحة داخل الصندوق</span>
        </div>

        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex flex-col justify-between shadow-xs min-w-0">
          <span className="text-xs font-semibold text-[#586B65]">فائتة / متعثرة</span>
          <div className="flex flex-wrap items-baseline gap-2 sm:gap-3 mt-2">
            <strong className="text-2xl font-bold text-[#805C24]" data-testid="inbox-overdue-count">
              {overview.overdueCount}
            </strong>
            <span className="text-xs text-[#586B65]">متأخرة</span>
            <span aria-hidden="true" className="text-[#E1E5DF]">•</span>
            <strong className="text-2xl font-bold text-[#A4262C]" data-testid="inbox-failed-count">
              {overview.failedCount}
            </strong>
            <span className="text-xs text-[#586B65]">فشل نهائي</span>
          </div>
          <span className="text-xs text-[#586B65] mt-1">تحتاج متابعة أو إعادة تشغيل</span>
        </div>
      </section>

      {/* Reminder Policy Settings */}
      <section
        data-testid="inbox-rules-section"
        aria-labelledby="reminder-rules-heading"
        className="bg-white border border-[#E1E5DF] rounded-[9px] overflow-hidden shadow-xs"
      >
        <div className="p-4 border-b border-[#E1E5DF] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <IconSettings className="w-5 h-5 text-[#15594B]" />
            <h2 id="reminder-rules-heading" className="text-base font-bold text-[#182E2A]">
              سياسات مواعيد التذكير (توقيت القاهرة)
            </h2>
          </div>
          <span className="text-xs text-[#586B65]">
            التذكير يحدد وقت التنبيه فقط ولا يغير وقت الجلسة المجدول
          </span>
        </div>

        <div className="divide-y divide-[#E1E5DF]">
          {overview.rules.map((rule) => {
            const draft = ruleDrafts[rule.id] ?? {
              dayOffset: String(rule.dayOffset),
              reminderTime: rule.reminderTime,
              enabled: rule.enabled,
            };
            return (
              <div
                key={rule.id}
                data-testid={`reminder-rule-row-${rule.id}`}
                className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="text-sm font-bold text-[#182E2A]">
                    {RULE_EVENT_LABELS[rule.eventType]}
                  </div>
                  <div className="text-xs text-[#586B65]">
                    القناة: إشعار داخل التطبيق • الإصدار {rule.version}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 text-xs font-medium text-[#182E2A]">
                    <span>قبل الموعد بـ</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      dir="ltr"
                      value={draft.dayOffset}
                      onChange={(e) =>
                        setRuleDrafts((prev) => ({
                          ...prev,
                          [rule.id]: {
                            ...(prev[rule.id] ?? draft),
                            dayOffset: e.target.value,
                          },
                        }))
                      }
                      className="w-20 min-h-[44px] px-2 py-1 border border-[#E1E5DF] rounded-[9px] text-sm text-[#182E2A] bg-white"
                      aria-label={`عدد الأيام قبل الموعد (${RULE_EVENT_LABELS[rule.eventType]})`}
                    />
                    <span>يوم</span>
                  </label>

                  <label className="flex items-center gap-1.5 text-xs font-medium text-[#182E2A]">
                    <span>الساعة</span>
                    <input
                      type="time"
                      dir="ltr"
                      value={draft.reminderTime}
                      onChange={(e) =>
                        setRuleDrafts((prev) => ({
                          ...prev,
                          [rule.id]: {
                            ...(prev[rule.id] ?? draft),
                            reminderTime: e.target.value,
                          },
                        }))
                      }
                      className="min-h-[44px] px-2 py-1 border border-[#E1E5DF] rounded-[9px] text-sm text-[#182E2A] bg-white"
                      aria-label={`ساعة التذكير (${RULE_EVENT_LABELS[rule.eventType]})`}
                    />
                  </label>

                  <label className="inline-flex items-center gap-2 min-h-[44px] px-1 text-xs font-semibold text-[#182E2A] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(e) =>
                        setRuleDrafts((prev) => ({
                          ...prev,
                          [rule.id]: {
                            ...(prev[rule.id] ?? draft),
                            enabled: e.target.checked,
                          },
                        }))
                      }
                      className="w-4 h-4 accent-[#15594B]"
                    />
                    <span>مفعّلة</span>
                  </label>

                  <button
                    type="button"
                    data-testid={`save-rule-${rule.id}`}
                    disabled={
                      Boolean(savingRuleId) ||
                      (draft.dayOffset === String(rule.dayOffset) &&
                        draft.reminderTime === rule.reminderTime &&
                        draft.enabled === rule.enabled)
                    }
                    onClick={() => handleSaveRule(rule)}
                    className="min-h-[44px] px-3.5 py-2 bg-white hover:bg-[#E8F2ED] text-[#15594B] border border-[#15594B] rounded-[9px] text-xs font-bold transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                  >
                    {savingRuleId === rule.id ? 'جارٍ الحفظ...' : 'حفظ السياسة'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
