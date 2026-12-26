'use client';

import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { GuardedLink } from '@/components/navigation-guard';
import { IconBell, IconCheck, IconClock, IconRefresh, IconWarning } from '@/components/stitch-icons';
import { generateClientRequestId, isAuthFailureResponse, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { formatCairoDateArabic } from '@/lib/cairo-date';
import { markReminderReadAction } from '@/modules/reminders/reminder-actions';
import type {
  ActionResult,
  InboxItemDTO,
  InboxOverviewDTO,
  WorkerHealthState,
} from '@/modules/reminders/reminder-types';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface HeaderNotificationsMenuProps {
  enabled: boolean;
}

const SOURCE_SHORT_LABELS: Record<string, string> = {
  Hearing: 'جلسة',
  Deadline: 'موعد',
  Task: 'مهمة',
};

const WORKER_WARNING_COPY: Partial<
  Record<WorkerHealthState, { label: string; className: string }>
> = {
  FAILED: {
    label: 'تنبيه تشغيلي: تعثّر عامل التذكيرات — افتح الإعدادات لمراجعة المهام المتعثرة.',
    className: 'bg-red-50 border-red-200 text-[#A4262C]',
  },
  RESTORE_MODE: {
    label: 'وضع الاستعادة نشط: إرسال التذكيرات متوقف مؤقتاً.',
    className: 'bg-[#FBF3DF] border-[#EACA88] text-[#805C24]',
  },
  STALE: {
    label: 'تأخر نبضة عامل التذكيرات خلال الدقائق الأخيرة.',
    className: 'bg-[#FBF3DF] border-[#EACA88] text-[#805C24]',
  },
};

async function fetchInboxPreview(signal: AbortSignal): Promise<InboxOverviewDTO> {
  const res = await fetch('/api/reminders/inbox?limit=15', {
    cache: 'no-store',
    signal,
  });
  const body = (await res.json().catch(() => null)) as ActionResult<InboxOverviewDTO> | null;
  if (isAuthFailureResponse(res, body && !body.success ? body.code : null) && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('lawoffice:recheck-session'));
  }
  if (!res.ok || !body || !body.success) {
    throw new LocalizedApiError(body && !body.success ? body.error : 'تعذر تحميل التنبيهات من الخادم.');
  }
  return body.data;
}

export function HeaderNotificationsMenu({ enabled }: HeaderNotificationsMenuProps) {
  const [open, setOpen] = useState(false);
  const [overview, setOverview] = useState<InboxOverviewDTO | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [markError, setMarkError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [markingId, setMarkingId] = useState<string | null>(null);
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);

  const buttonRef = useRef<HTMLButtonElement>(null);
  const closingForNavRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const markReadMutexRef = useRef(false);
  const lastVisibilityRefreshAtRef = useRef(0);
  const enabledRef = useRef(enabled);
  const isMountedRef = useRef(true);
  const seenUnreadIdsRef = useRef<Set<string> | null>(null);
  const [bellPulseKey, setBellPulseKey] = useState(0);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const applyInboxOverview = useCallback((data: InboxOverviewDTO) => {
    const unreadIds = data.items.filter((i) => !i.isRead).map((i) => i.id);
    if (seenUnreadIdsRef.current === null) {
      seenUnreadIdsRef.current = new Set(unreadIds);
    } else {
      let hasNewUnread = false;
      for (const id of unreadIds) {
        if (!seenUnreadIdsRef.current.has(id)) {
          hasNewUnread = true;
          seenUnreadIdsRef.current.add(id);
        }
      }
      if (hasNewUnread) {
        setBellPulseKey((k) => k + 1);
      }
    }
    setLoadError(null);
    setOverview(data);
  }, []);

  const runFetch = useCallback((controller: AbortController, seq: number) => {
    fetchInboxPreview(controller.signal)
      .then((data) => {
        if (controller.signal.aborted || seq !== seqRef.current || !isMountedRef.current || !enabledRef.current) return;
        applyInboxOverview(data);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current || !isMountedRef.current || !enabledRef.current) return;
        setLoadError(toLocalizedErrorMessage(err, 'تعذر الاتصال بالخادم.'));
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (seq === seqRef.current && isMountedRef.current) {
          setLoading(false);
        }
      });
  }, [applyInboxOverview]);

  const triggerRefresh = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    runFetch(controller, seq);
  }, [runFetch]);

  const [prevEnabled, setPrevEnabled] = useState(enabled);
  if (prevEnabled !== enabled) {
    setPrevEnabled(enabled);
    if (!enabled) {
      setOverview(null);
      setOpen(false);
      setLoadError(null);
      setMarkError(null);
      setFilter('all');
      setLoading(false);
    } else {
      setLoading(true);
    }
  }

  useEffect(() => {
    if (!enabled) {
      abortRef.current?.abort();
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;

    fetchInboxPreview(controller.signal)
      .then((data) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        applyInboxOverview(data);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setLoadError(toLocalizedErrorMessage(err, 'تعذر الاتصال بالخادم.'));
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (seq === seqRef.current) {
          setLoading(false);
        }
      });

    const handleInboxUpdated = (event: Event) => {
      const source = (event as CustomEvent<{ source?: string }>).detail?.source;
      if (source === 'header') return;
      triggerRefresh();
    };
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        const nowMs = Date.now();
        if (nowMs - lastVisibilityRefreshAtRef.current < 1500) {
          return;
        }
        lastVisibilityRefreshAtRef.current = nowMs;
        triggerRefresh();
      }
    };
    window.addEventListener('lawoffice:inbox-updated', handleInboxUpdated);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      window.removeEventListener('lawoffice:inbox-updated', handleInboxUpdated);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      controller.abort();
      abortRef.current?.abort();
    };
  }, [enabled, triggerRefresh, applyInboxOverview]);

  const isOpen = enabled && open;

  useIsomorphicLayoutEffect(() => {
    setMountedRoot(document.getElementById('app-shell-modal-root') ?? document.body);
  }, [isOpen]);

  if (!enabled) {
    return null;
  }

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    setMarkError(null);
    if (nextOpen) {
      triggerRefresh();
    }
  };

  const handleMarkRead = async (item: InboxItemDTO) => {
    if (markReadMutexRef.current || markingId || item.isRead) return;
    markReadMutexRef.current = true;
    setMarkError(null);
    setMarkingId(item.id);
    try {
      const res = await markReminderReadAction({
        deliveryId: item.id,
        idempotencyKey: generateClientRequestId('header-read'),
      });
      if (!isMountedRef.current || !enabledRef.current) return;
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setMarkError(res.error || 'تعذر تأشير التنبيه كمقروء.');
        return;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      ++seqRef.current;
      setLoading(false);
      setOverview((prev) => {
        if (!prev) return prev;
        const alreadyRead = prev.items.some((it) => it.id === item.id && it.isRead);
        return {
          ...prev,
          unreadCount: alreadyRead ? prev.unreadCount : Math.max(0, prev.unreadCount - 1),
          items: prev.items.map((it) =>
            it.id === item.id
              ? { ...it, isRead: true, readAt: res.data.readAt ?? new Date().toISOString() }
              : it
          ),
        };
      });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('lawoffice:inbox-updated', { detail: { source: 'header' } }));
      }
    } catch {
      if (isMountedRef.current && enabledRef.current) {
        setMarkError('تعذر الاتصال بالخادم لتأشير التنبيه كمقروء.');
      }
    } finally {
      markReadMutexRef.current = false;
      if (isMountedRef.current) {
        setMarkingId(null);
      }
    }
  };

  const unreadCount = overview?.unreadCount ?? 0;
  const workerStatus = overview?.workerHealth.status;
  const hasWorkerAlertDot = workerStatus === 'FAILED' || workerStatus === 'RESTORE_MODE';
  const workerBanner = workerStatus ? WORKER_WARNING_COPY[workerStatus] : undefined;

  const visibleItems = (overview?.items ?? []).filter((item) =>
    filter === 'unread' ? !item.isRead : true
  );

  return (
    <Popover.Root open={isOpen} onOpenChange={handleOpenChange}>
      <div className="sm:relative shrink-0">
        <Popover.Trigger asChild>
          <button
            ref={buttonRef}
            type="button"
            data-testid="header-notifications-button"
            aria-label={
              unreadCount > 0 ? `التنبيهات (${unreadCount} غير مقروءة)` : 'التنبيهات'
            }
            aria-expanded={isOpen}
            aria-controls={isOpen ? 'header-notifications-popover' : undefined}
            className="relative flex items-center justify-center min-h-[44px] min-w-[44px] rounded-[9px] border border-[#25554B] bg-[#174C41]/70 text-[#D4E3DD] hover:bg-[#25554B] lg:border-[#E1E5DF] lg:bg-[#F7F8F5] lg:hover:bg-[#E8F2ED] lg:text-[#182E2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] lg:focus-visible:ring-[#15594B] lg:focus-visible:ring-offset-2"
          >
            <span
              key={bellPulseKey}
              className={bellPulseKey > 0 ? 'inline-flex diwan-bell-nudge' : 'inline-flex'}
              data-bell-pulse-count={bellPulseKey}
            >
              <IconBell className="w-5 h-5" />
            </span>
            {unreadCount > 0 && (
              <span
                data-testid="header-notifications-badge"
                className="absolute -top-1 -end-1 min-w-[18px] h-[18px] px-1 rounded-full bg-[#A4262C] text-white text-[10px] font-bold leading-[18px] text-center shadow-xs"
              >
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
            {hasWorkerAlertDot && (
              <span
                data-testid="header-notifications-worker-dot"
                aria-hidden="true"
                className="absolute bottom-1.5 start-1.5 w-2 h-2 rounded-full bg-[#D97706] ring-1 ring-white"
              />
            )}
          </button>
        </Popover.Trigger>

        {mountedRoot && (
          <Popover.Portal container={mountedRoot}>
          <Popover.Content
            id="header-notifications-popover"
            role="region"
            aria-label="قائمة التنبيهات"
            data-testid="header-notifications-popover"
            dir="rtl"
            lang="ar-EG"
            side="bottom"
            align="end"
            sideOffset={8}
            collisionPadding={12}
            onCloseAutoFocus={(e) => {
              if (closingForNavRef.current) {
                closingForNavRef.current = false;
                e.preventDefault();
              }
            }}
            className="z-50 w-[min(22rem,calc(100vw-1.5rem))] bg-white border border-[#E1E5DF] rounded-[15px] shadow-xl overflow-hidden text-right focus:outline-none diwan-popover-in print:hidden"
          >
          {/* Header */}
          <div className="px-3.5 py-2.5 border-b border-[#E1E5DF] bg-[#F7F8F5] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-sm font-bold text-[#182E2A]">التنبيهات</h2>
              {unreadCount > 0 && (
                <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
                  {unreadCount === 1 ? 'تنبيه واحد غير مقروء' : `${unreadCount} غير مقروء`}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <div role="group" aria-label="تصفية التنبيهات" className="flex rounded-[9px] border border-[#E1E5DF] bg-white overflow-hidden">
                <button
                  type="button"
                  data-testid="header-notifications-filter-all"
                  aria-pressed={filter === 'all'}
                  onClick={() => setFilter('all')}
                  className={`px-2.5 py-1 text-[11px] font-semibold min-h-[44px] transition-colors ${
                    filter === 'all' ? 'bg-[#15594B] text-white' : 'text-[#586B65] hover:bg-[#F7F8F5]'
                  }`}
                >
                  الكل
                </button>
                <button
                  type="button"
                  data-testid="header-notifications-filter-unread"
                  aria-pressed={filter === 'unread'}
                  onClick={() => setFilter('unread')}
                  className={`px-2.5 py-1 text-[11px] font-semibold min-h-[44px] transition-colors ${
                    filter === 'unread' ? 'bg-[#15594B] text-white' : 'text-[#586B65] hover:bg-[#F7F8F5]'
                  }`}
                >
                  غير مقروء
                </button>
              </div>

              <button
                type="button"
                data-testid="header-notifications-refresh"
                aria-label="تحديث التنبيهات"
                disabled={loading}
                onClick={triggerRefresh}
                className="flex items-center justify-center min-h-[44px] min-w-[44px] rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#F7F8F5] disabled:opacity-50 text-[#586B65] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <IconRefresh className={`w-3.5 h-3.5 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
              </button>
            </div>
          </div>

          {/* Worker status strip */}
          {workerBanner && (
            <div
              role="status"
              data-testid="header-notifications-worker-alert"
              className={`px-3.5 py-2 border-b text-xs font-medium flex items-start gap-2 ${workerBanner.className}`}
            >
              <IconWarning className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{workerBanner.label}</span>
            </div>
          )}

          {markError && (
            <div
              role="alert"
              className="px-3.5 py-2 bg-red-50 border-b border-red-200 text-xs text-[#A4262C] font-medium"
            >
              {markError}
            </div>
          )}

          {loadError && overview && (
            <div
              role="alert"
              data-testid="header-notifications-load-error"
              className="px-3.5 py-2 bg-red-50 border-b border-red-200 text-xs text-[#A4262C] font-medium flex items-center justify-between gap-2"
            >
              <span className="[overflow-wrap:anywhere]">{loadError}</span>
              <button
                type="button"
                onClick={triggerRefresh}
                disabled={loading}
                className="px-2.5 py-1 text-[11px] font-semibold rounded-[9px] bg-[#15594B] text-white hover:bg-[#0E4338] disabled:opacity-50 min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                إعادة المحاولة
              </button>
            </div>
          )}

          {/* Body */}
          <div className="max-h-[60vh] overflow-y-auto divide-y divide-[#E1E5DF]">
            {!overview && !loadError ? (
              <div className="p-6 text-center text-xs text-[#586B65]" role="status">
                جارٍ تحميل التنبيهات...
              </div>
            ) : loadError && !overview ? (
              <div className="p-4 text-center space-y-2.5" role="alert">
                <p className="text-xs text-[#A4262C] font-medium">{loadError}</p>
                <button
                  type="button"
                  onClick={triggerRefresh}
                  className="px-3 py-1.5 text-xs font-semibold rounded-[9px] bg-[#15594B] text-white hover:bg-[#0E4338] min-h-[44px]"
                >
                  إعادة المحاولة
                </button>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#586B65]" data-testid="header-notifications-empty">
                {filter === 'unread' ? 'لا توجد تنبيهات غير مقروءة حالياً.' : 'لا توجد تنبيهات حالياً.'}
              </div>
            ) : (
              visibleItems.map((item) => {
                const sourceLabel = SOURCE_SHORT_LABELS[item.sourceType] ?? item.sourceType;
                return (
                  <div
                    key={item.id}
                    data-testid={`header-notification-item-${item.id}`}
                    className={`p-3 space-y-1.5 ${item.isRead ? 'bg-white' : 'bg-[#F8FBFD]'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
                          {sourceLabel}
                        </span>
                        {item.isOverdue && (
                          <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-red-50 text-[#A4262C] border border-red-200">
                            متأخر
                          </span>
                        )}
                        {!item.isRead && (
                          <>
                            <span className="w-2 h-2 rounded-full bg-[#15594B]" aria-hidden="true" />
                            <span className="sr-only">غير مقروء</span>
                          </>
                        )}
                      </div>
                      {item.eventDate && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-[#586B65] shrink-0">
                          <IconClock className="w-3 h-3 text-[#15594B]" />
                          <span>{formatCairoDateArabic(item.eventDate)}</span>
                        </span>
                      )}
                    </div>

                    {item.targetHref ? (
                      <GuardedLink
                        href={item.targetHref}
                        onNavigate={() => {
                          closingForNavRef.current = true;
                          setOpen(false);
                        }}
                        className="flex items-center min-h-[44px] py-1 text-xs font-bold text-[#182E2A] hover:text-[#15594B] underline-offset-2 hover:underline [overflow-wrap:anywhere]"
                      >
                        {item.title}
                      </GuardedLink>
                    ) : (
                      <p className="text-xs font-bold text-[#182E2A] [overflow-wrap:anywhere]">{item.title}</p>
                    )}

                    <p className="text-[11px] text-[#586B65] leading-snug line-clamp-2 [overflow-wrap:anywhere]">
                      {item.body}
                    </p>

                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      {item.matterFileCode ? (
                        <bdi dir="ltr" className="text-[10px] font-mono text-[#586B65]">
                          {item.matterFileCode}
                        </bdi>
                      ) : (
                        <span />
                      )}

                      {!item.isRead && (
                        <button
                          type="button"
                          data-testid={`header-notification-read-${item.id}`}
                          disabled={Boolean(markingId)}
                          onClick={() => void handleMarkRead(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[5px] bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white text-[11px] font-semibold transition-colors min-h-[44px]"
                        >
                          <IconCheck className="w-3 h-3" />
                          <span>{markingId === item.id ? 'جارٍ...' : 'تمت القراءة'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Footer */}
          <div className="px-3.5 py-2.5 border-t border-[#E1E5DF] bg-[#F7F8F5] flex items-center justify-between">
            <GuardedLink
              href="/inbox"
              data-testid="header-notifications-settings-link"
              onNavigate={() => {
                closingForNavRef.current = true;
                setOpen(false);
              }}
              className="text-xs font-bold text-[#15594B] hover:text-[#0E4338] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded-[9px] px-2 py-1 min-h-[44px] inline-flex items-center"
            >
              إعدادات وصندوق التنبيهات
            </GuardedLink>
            <Popover.Close asChild>
              <button
                type="button"
                className="text-xs font-medium text-[#586B65] hover:text-[#182E2A] px-2.5 py-1 min-h-[44px] inline-flex items-center rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                إغلاق
              </button>
            </Popover.Close>
          </div>
          </Popover.Content>
          </Popover.Portal>
        )}
      </div>
    </Popover.Root>
  );
}
