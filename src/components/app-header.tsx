'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import * as Dialog from '@radix-ui/react-dialog';
import type { UserRole } from '@/modules/identity/types';
import { useAppShellViewLocked } from './app-shell';
import { GuardedLink as Link } from './navigation-guard';
import { AppearanceToggle } from './appearance';
import { HeaderNotificationsMenu } from './reminders/header-notifications-menu';
import { DiwanCompactLockup, DiwanSmallEmblem } from './diwan-artwork';
import { useDiwanPreferences } from './diwan-preferences';
import { useDialogExitGhost } from './diwan-motion';
import { useQuickAddMatterContext } from './quick-add-context';
import {
  IconCalendar,
  IconDeadline,
  IconDocument,
  IconEye,
  IconEyeOff,
  IconFolder,
  IconGavel,
  IconMenu,
  IconPlus,
  IconSearch,
  IconTask,
  IconUsers,
  IconWallet,
} from './stitch-icons';
import {
  isFocusableElement,
  registerModalLayer,
  unregisterModalLayer,
} from './productivity/productivity-ui-types';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface AppHeaderProps {
  onToggleDrawer: () => void;
  isDrawerOpen: boolean;
  drawerTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  user?: { name?: string; email?: string; role?: UserRole } | null;
  showNotifications?: boolean;
  showQuickSearch?: boolean;
  isCommandPaletteOpen?: boolean;
  onOpenCommandPalette?: () => void;
  commandPaletteTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  quickAddOpen?: boolean;
  onQuickAddOpenChange?: (open: boolean) => void;
  quickAddReturnFocusRef?: React.RefObject<HTMLButtonElement | null>;
  onRegisterDesktopQuickAddTrigger?: (el: HTMLButtonElement | null) => void;
}

export function AppHeader({
  onToggleDrawer,
  isDrawerOpen,
  drawerTriggerRef,
  user,
  showNotifications = false,
  showQuickSearch = false,
  isCommandPaletteOpen = false,
  onOpenCommandPalette,
  commandPaletteTriggerRef,
  quickAddOpen: controlledQuickAddOpen,
  onQuickAddOpenChange,
  quickAddReturnFocusRef,
  onRegisterDesktopQuickAddTrigger,
}: AppHeaderProps) {
  const [internalQuickAddOpen, setInternalQuickAddOpen] = useState(false);
  const quickAddOpen = controlledQuickAddOpen ?? internalQuickAddOpen;
  const setQuickAddOpen = (next: boolean) => {
    if (onQuickAddOpenChange) onQuickAddOpenChange(next);
    else setInternalQuickAddOpen(next);
  };

  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const quickAddContentRef = useRef<HTMLDivElement>(null);
  const viewLocked = useAppShellViewLocked();
  const { captureContentNode: captureQuickAddNode } = useDialogExitGhost({
    isOpen: quickAddOpen,
    mountedRoot,
    backdropClassName: 'fixed inset-0 z-50 bg-[#09201D]/45 backdrop-blur-xs print:hidden',
    enterClass: 'diwan-dialog-in',
    exitClass: 'diwan-dialog-exit',
    durationMs: 155,
    disabled: viewLocked,
  });
  const setQuickAddContentRef = useCallback(
    (node: HTMLDivElement | null) => {
      quickAddContentRef.current = node;
      captureQuickAddNode(node);
    },
    [captureQuickAddNode]
  );
  const quickAddTriggerRef = useRef<HTMLButtonElement | null>(null);
  const quickAddCloseRef = useRef<HTMLButtonElement>(null);
  const shouldRestoreFocusRef = useRef(true);
  const prevQuickAddOpenRef = useRef(quickAddOpen);

  useEffect(() => {
    const wasOpen = prevQuickAddOpenRef.current;
    prevQuickAddOpenRef.current = quickAddOpen;
    if (!wasOpen && quickAddOpen) {
      const frameId = requestAnimationFrame(() => {
        quickAddCloseRef.current?.focus();
      });
      return () => cancelAnimationFrame(frameId);
    }
  }, [quickAddOpen]);
  const pathname = usePathname();
  const isOwner = user?.role === 'OWNER';
  const { privacyMode, togglePrivacyMode } = useDiwanPreferences();
  const matterContext = useQuickAddMatterContext();

  const isInsideMatter =
    Boolean(matterContext) &&
    pathname.startsWith(`/matters/${matterContext?.matterId ?? '__none__'}`);
  const activeMatter = isInsideMatter ? matterContext : null;

  const allowedMatterReturnTabs = new Set([
    'parties',
    'proceedings',
    'hearings',
    'documents',
    'tasksDeadlines',
    'finance',
    'activity',
  ]);
  const safeActiveMatterTab =
    activeMatter?.activeTab && allowedMatterReturnTabs.has(activeMatter.activeTab)
      ? activeMatter.activeTab
      : null;
  const activeMatterReturnTo = activeMatter
    ? safeActiveMatterTab
      ? `/matters/${activeMatter.matterId}?tab=${safeActiveMatterTab}`
      : `/matters/${activeMatter.matterId}`
    : null;
  const activeMatterReturnParam = activeMatterReturnTo
    ? `&returnTo=${encodeURIComponent(activeMatterReturnTo)}`
    : '';

  const deadlinesCreateHref = (() => {
    if (activeMatter) {
      return `/deadlines?create=1&matterId=${encodeURIComponent(activeMatter.matterId)}${activeMatterReturnParam}`;
    }
    if (quickAddOpen && pathname === '/deadlines' && typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      sp.delete('review');
      sp.set('create', '1');
      const qs = sp.toString();
      return qs ? `/deadlines?${qs}` : '/deadlines?create=1';
    }
    return '/deadlines?create=1';
  })();

  const quickAddActions = activeMatter
    ? [
        {
          id: 'hearing',
          label: 'جلسة',
          href: `/matters/${activeMatter.matterId}?tab=hearings&create=1`,
          icon: <IconCalendar className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'result',
          label: 'نتيجة جلسة',
          href: `/matters/${activeMatter.matterId}?tab=hearings&recordResult=1`,
          icon: <IconGavel className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'task',
          label: 'مهمة',
          href: `/tasks?create=1&matterId=${encodeURIComponent(activeMatter.matterId)}${activeMatterReturnParam}`,
          icon: <IconTask className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'deadline',
          label: 'موعد قانوني جديد',
          href: deadlinesCreateHref,
          icon: <IconDeadline className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'document',
          label: 'مستند',
          href: `/documents?upload=1&matterId=${encodeURIComponent(activeMatter.matterId)}`,
          icon: <IconDocument className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'finance',
          label: 'حركة مالية',
          href: `/finance?matterId=${encodeURIComponent(activeMatter.matterId)}`,
          icon: <IconWallet className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
      ]
    : [
        {
          id: 'matter',
          label: 'ملف قضية',
          href: '/matters/new',
          icon: <IconFolder className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'party',
          label: 'شخص أو جهة',
          href: '/parties/new',
          icon: <IconUsers className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'hearing',
          label: 'جلسة',
          href: '/matters?intent=hearing',
          icon: <IconCalendar className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'result',
          label: 'نتيجة جلسة',
          href: '/today',
          icon: <IconGavel className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'task',
          label: 'مهمة',
          href: '/tasks?create=1',
          icon: <IconTask className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'deadline',
          label: 'موعد قانوني جديد',
          href: deadlinesCreateHref,
          icon: <IconDeadline className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'document',
          label: 'مستند',
          href: '/documents?upload=1',
          icon: <IconDocument className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
        {
          id: 'finance',
          label: 'حركة مالية',
          href: '/finance',
          icon: <IconWallet className="w-5 h-5 shrink-0 text-[#15594B]" />,
        },
      ];

  useIsomorphicLayoutEffect(() => {
    setMountedRoot(document.getElementById('app-shell-modal-root') ?? document.body);
  }, [quickAddOpen]);

  useIsomorphicLayoutEffect(() => {
    if (!quickAddOpen) return;
    shouldRestoreFocusRef.current = true;
    const layerId = Symbol('quick-add-sheet');
    registerModalLayer(layerId, null);
    return () => unregisterModalLayer(layerId);
  }, [quickAddOpen]);

  return (
    <header
      role="banner"
      data-testid="app-header"
      className="relative z-20 bg-white text-[#162E2A] border-b border-[#DFE6DF] max-[739px]:bg-[#102F2B] max-[739px]:text-white max-[739px]:border-white/10 px-[16px] min-[1031px]:px-[clamp(20px,2.55vw,46px)] max-[739px]:px-[12px] max-[360px]:px-[8px] py-2.5 flex flex-wrap items-center justify-between gap-[8px] min-[740px]:gap-[12px] min-h-[65px] max-[739px]:min-h-[62px] min-[1031px]:min-h-[75px] w-full max-w-full min-w-0 overflow-visible"
    >
      <div className="flex flex-wrap min-[740px]:flex-nowrap items-center gap-[6px] min-[740px]:gap-[12px] min-w-0 min-[740px]:min-w-[min(100%,20rem)] max-w-full flex-1">
        <button
          ref={drawerTriggerRef}
          type="button"
          aria-label="فتح القائمة"
          aria-expanded={isDrawerOpen}
          aria-controls="tablet-drawer"
          data-testid="drawer-toggle-button"
          onClick={onToggleDrawer}
          className="min-[1031px]:hidden flex shrink-0 items-center justify-center w-[44px] h-[44px] min-w-[44px] min-h-[44px] rounded-[12px] text-[#36564D] hover:bg-[#EAF1EB] max-[739px]:text-white max-[739px]:hover:bg-white/10 focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 max-[739px]:focus-visible:outline-[#FFDB91] diwan-pressable"
        >
          <IconMenu className="w-[22px] h-[22px]" />
        </button>

        <Link
          href="/"
          data-diwan-landing=""
          className="min-[1031px]:hidden flex shrink-0 min-h-[44px] max-w-full items-center gap-[8px] min-[740px]:gap-0 max-[360px]:gap-[6px] text-[#15594B] max-[739px]:text-white hover:opacity-90 focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 max-[739px]:focus-visible:outline-[#FFDB91] rounded-[10px] px-[4px]"
        >
          <DiwanCompactLockup
            variant="light"
            className="hidden min-[740px]:block h-[34px] w-auto shrink-0"
          />
          <DiwanSmallEmblem className="hidden max-[739px]:block w-[29px] h-[29px] max-[360px]:w-[25px] max-[360px]:h-[25px] shrink-0 text-[#EFCE89]" />
          <div className="flex shrink-0 flex-col" data-testid="office-wordmark">
            <span className="hidden max-[739px]:inline font-bold text-[1.45rem] max-[360px]:text-[1.25rem] text-white leading-none whitespace-nowrap shrink-0">
              ديوان
            </span>
            <span className="sr-only max-[739px]:hidden">ديوان</span>
          </div>
        </Link>

        {showQuickSearch && onOpenCommandPalette && (
          <button
            ref={commandPaletteTriggerRef}
            type="button"
            data-testid="command-palette-trigger"
            aria-label="بحث سريع وأوامر (Ctrl+K)"
            aria-haspopup="dialog"
            aria-expanded={isCommandPaletteOpen}
            onClick={onOpenCommandPalette}
            className="inline-flex items-center justify-start gap-[10px] min-h-[44px] min-w-[44px] max-w-full min-[740px]:flex-1 min-[1031px]:max-w-[28rem] min-[740px]:px-[14px] py-1.5 rounded-[10px] bg-[#F5F6F2] border border-[#E6EAE5] text-[#586E68] hover:bg-[#EAF1EB] hover:text-[#15594B] max-[739px]:ms-auto max-[739px]:w-[44px] max-[739px]:px-0 max-[739px]:justify-center max-[739px]:bg-transparent max-[739px]:border-0 max-[739px]:text-white max-[739px]:hover:bg-white/10 text-[0.88rem] font-normal diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 focus-visible:ring-2 focus-visible:ring-[#15594B] max-[739px]:focus-visible:outline-[#FFDB91]"
          >
            <IconSearch className="w-[19px] h-[19px] max-[739px]:w-[21px] max-[739px]:h-[21px] shrink-0" />
            <span className="hidden min-[740px]:flex flex-1 items-center justify-between gap-[8px] min-w-0">
              <span data-testid="command-palette-prompt" className="truncate">ابحث باسم الموكل أو رقم القضية...</span>
              <kbd
                dir="ltr"
                className="hidden min-[1031px]:inline-block px-1.5 py-0.5 text-[0.76rem] font-medium rounded-[5px] bg-white border border-[#DFE6DF] text-[#586E68] shrink-0"
              >
                Ctrl K
              </kbd>
            </span>
          </button>
        )}
      </div>

      <div className="flex flex-wrap min-[740px]:flex-nowrap items-center justify-end gap-[4px] min-[740px]:gap-[6px] max-w-full min-w-0 shrink-0 ms-auto">
        <AppearanceToggle />
        {isOwner && (
          <button
            type="button"
            data-testid="privacy-toggle-button"
            aria-label={privacyMode ? 'إظهار المبالغ المالية' : 'إخفاء المبالغ المالية'}
            aria-pressed={privacyMode}
            title={privacyMode ? 'إظهار المبالغ المالية' : 'إخفاء المبالغ المالية'}
            onClick={togglePrivacyMode}
            className="inline-flex items-center justify-center w-[44px] h-[44px] min-w-[44px] min-h-[44px] rounded-[12px] text-[#36564D] hover:bg-[#EAF1EB] hover:text-[#15594B] max-[739px]:text-white max-[739px]:hover:bg-white/10 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 max-[739px]:focus-visible:outline-[#FFDB91]"
          >
            {privacyMode ? (
              <IconEyeOff className="w-[21px] h-[21px]" />
            ) : (
              <IconEye className="w-[21px] h-[21px]" />
            )}
          </button>
        )}

        <HeaderNotificationsMenu enabled={Boolean(showNotifications)} />

        {isOwner && (
          <>
            <button
              ref={(el) => {
                quickAddTriggerRef.current = el;
                onRegisterDesktopQuickAddTrigger?.(el);
              }}
              type="button"
              data-testid="header-quick-add-button"
              aria-label="إضافة جديدة"
              aria-haspopup="dialog"
              aria-expanded={quickAddOpen}
              aria-controls={quickAddOpen ? 'quick-add-sheet' : undefined}
              onClick={() => setQuickAddOpen(true)}
              className="hidden min-[1031px]:inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-1.5 ms-2.5 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-[0.925rem] font-semibold diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 shrink-0"
            >
              <span className="diwan-quick-add-plus">
                <IconPlus className="w-[18px] h-[18px] shrink-0" />
              </span>
              <span>إضافة جديدة</span>
            </button>

            <Dialog.Root
              open={quickAddOpen}
              modal={!viewLocked}
              onOpenChange={(nextOpen) => {
                if (!nextOpen && !viewLocked) {
                  setQuickAddOpen(false);
                }
              }}
            >
              {mountedRoot && (
                <Dialog.Portal container={mountedRoot}>
                  <Dialog.Overlay
                    onClick={() => {
                      if (!viewLocked) {
                        setQuickAddOpen(false);
                      }
                    }}
                    className="fixed inset-0 z-50 bg-[#09201D]/45 backdrop-blur-xs print:hidden diwan-backdrop-in"
                  />
                  <Dialog.Content
                    ref={setQuickAddContentRef}
                    id="quick-add-sheet"
                    data-testid="quick-add-sheet"
                    aria-modal="true"
                    dir="rtl"
                    lang="ar-EG"
                    onOpenAutoFocus={(e) => {
                      e.preventDefault();
                      quickAddCloseRef.current?.focus();
                    }}
                    onCloseAutoFocus={(e) => {
                      if (!shouldRestoreFocusRef.current) {
                        e.preventDefault();
                        return;
                      }
                      const preferred = quickAddReturnFocusRef?.current ?? quickAddTriggerRef.current;
                      if (isFocusableElement(preferred)) {
                        e.preventDefault();
                        preferred.focus();
                        return;
                      }
                      const fallback = quickAddTriggerRef.current;
                      if (isFocusableElement(fallback)) {
                        e.preventDefault();
                        fallback.focus();
                      }
                    }}
                    onEscapeKeyDown={(e) => {
                      if (viewLocked) e.preventDefault();
                    }}
                    className="fixed inset-x-0 bottom-0 min-[740px]:inset-auto min-[740px]:left-1/2 min-[740px]:top-1/2 min-[740px]:-translate-x-1/2 min-[740px]:-translate-y-1/2 z-[51] w-full min-[740px]:w-[min(540px,96vw)] bg-white rounded-t-[21px] min-[740px]:rounded-[19px] shadow-[0_24px_80px_rgba(7,30,37,0.22)] max-h-[90dvh] overflow-y-auto text-right focus:outline-none print:hidden diwan-dialog-in"
                  >
                    <div className="sticky top-0 z-10 bg-white border-b border-[#DFE6DF] px-4 min-[740px]:px-[22px] py-3 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <Dialog.Title className="text-[1.05rem] font-bold text-[#162E2A]">
                          {activeMatter ? 'إضافة للملف' : 'إضافة جديدة'}
                        </Dialog.Title>
                        {activeMatter && (
                          <p className="text-xs text-[#586E68] truncate">
                            {activeMatter.matterTitle} — <bdi dir="ltr">{activeMatter.matterFileCode}</bdi>
                          </p>
                        )}
                      </div>
                      <Dialog.Description className="sr-only">
                        اختصارات الإنشاء المباشر لملفات القضايا والجلسات والمهام والمواعيد والمستندات والحسابات
                      </Dialog.Description>
                      <button
                        ref={quickAddCloseRef}
                        type="button"
                        data-testid="quick-add-close-button"
                        aria-label="إغلاق قائمة الإضافة"
                        onClick={() => setQuickAddOpen(false)}
                        className="flex items-center justify-center w-11 h-11 min-h-[44px] min-w-[44px] rounded-[12px] text-[#36564D] hover:bg-[#EAF1EB] hover:text-[#15594B] focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 diwan-pressable"
                      >
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </div>

                    <div className="p-4 min-[740px]:px-6 min-[740px]:py-5 pb-[max(22px,env(safe-area-inset-bottom))]">
                      <div className="grid grid-cols-2 gap-[9px]">
                        {quickAddActions.map((action) => (
                          <Link
                            key={action.id}
                            href={action.href}
                            onNavigate={() => {
                              shouldRestoreFocusRef.current = false;
                              setQuickAddOpen(false);
                            }}
                            className="flex items-center justify-start gap-2.5 min-h-[64px] px-3.5 max-[739px]:px-2.5 py-2 rounded-[10px] border border-[#DFE6DF] bg-white hover:bg-[#E9F3ED] hover:border-[#75948A] text-[0.92rem] max-[739px]:text-[0.88rem] font-semibold text-[#162E2A] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
                          >
                            {action.icon}
                            <span className="leading-snug [overflow-wrap:anywhere]">{action.label}</span>
                          </Link>
                        ))}
                      </div>
                    </div>
                  </Dialog.Content>
                </Dialog.Portal>
              )}
            </Dialog.Root>
          </>
        )}
      </div>
    </header>
  );
}