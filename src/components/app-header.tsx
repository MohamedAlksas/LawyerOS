'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import * as Dialog from '@radix-ui/react-dialog';
import type { UserRole } from '@/modules/identity/types';
import { useAppShellViewLocked } from './app-shell';
import { GuardedLink as Link } from './navigation-guard';
import { UserIdentityBadge } from './user-identity-badge';
import { HeaderNotificationsMenu } from './reminders/header-notifications-menu';
import { DiwanMark } from './diwan-artwork';
import {
  IconCalendar,
  IconDeadline,
  IconFolder,
  IconGavel,
  IconPlus,
  IconSearch,
  IconTask,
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
}: AppHeaderProps) {
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const quickAddTriggerRef = useRef<HTMLButtonElement>(null);
  const quickAddCloseRef = useRef<HTMLButtonElement>(null);
  const shouldRestoreFocusRef = useRef(true);
  const pathname = usePathname();
  const viewLocked = useAppShellViewLocked();
  const isOwner = user?.role === 'OWNER';

  const deadlinesCreateHref = (() => {
    if (quickAddOpen && pathname === '/deadlines' && typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      sp.delete('review');
      sp.set('create', '1');
      const qs = sp.toString();
      return qs ? `/deadlines?${qs}` : '/deadlines?create=1';
    }
    return '/deadlines?create=1';
  })();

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

  const portalContainer =
    mountedRoot ??
    (typeof document !== 'undefined'
      ? (document.getElementById('app-shell-modal-root') ?? document.body)
      : undefined);

  return (
    <header
      role="banner"
      data-testid="app-header"
      className="relative z-20 bg-[#102F2B] text-white border-b border-[#1E473F] lg:bg-white lg:text-[#182E2A] lg:border-[#E1E5DF] px-2.5 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-1.5 sm:gap-4 min-h-[64px] lg:min-h-[72px] max-w-full overflow-visible"
    >
      <div className="flex flex-wrap items-center gap-1.5 sm:gap-3 min-w-0 max-w-full">
        {/* Mobile / Tablet Drawer Toggle Button */}
        <button
          ref={drawerTriggerRef}
          type="button"
          aria-label="فتح القائمة"
          aria-expanded={isDrawerOpen}
          aria-controls="tablet-drawer"
          data-testid="drawer-toggle-button"
          onClick={onToggleDrawer}
          className="lg:hidden flex shrink-0 items-center justify-center w-[44px] h-[44px] rounded-[9px] border border-[#25554B] bg-[#174C41]/70 text-[#EACA88] hover:bg-[#25554B] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] transition-colors"
        >
          <svg className="w-[22px] h-[22px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>

        {/* Diwan Branding on Mobile / Tablet (Desktop shows full brand in sidebar) */}
        <Link
          href="/"
          className="lg:hidden flex shrink-0 min-w-0 min-h-[44px] items-center gap-2 text-white hover:text-[#FFE6B1] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] rounded-[9px] px-1"
        >
          <DiwanMark className="w-[28px] h-[28px] shrink-0 text-[#EACA88]" />
          <div className="flex min-w-0 flex-col" data-testid="office-wordmark">
            <span className="font-bold text-base text-white leading-tight whitespace-nowrap shrink-0">
              ديوان
            </span>
            <span className="sr-only"> — مكتب المحامي</span>
          </div>
        </Link>

        {/* Desktop Quick Search Trigger */}
        {showQuickSearch && onOpenCommandPalette && (
          <button
            ref={commandPaletteTriggerRef}
            type="button"
            data-testid="command-palette-trigger"
            aria-label="بحث سريع وأوامر (Ctrl+K)"
            aria-haspopup="dialog"
            aria-expanded={isCommandPaletteOpen}
            onClick={onOpenCommandPalette}
            className="inline-flex items-center justify-center lg:justify-between gap-2 min-h-[44px] min-w-[44px] lg:min-w-[260px] px-2.5 sm:px-3.5 py-1.5 rounded-[9px] border border-[#25554B] bg-[#174C41]/70 text-[#D4E3DD] hover:bg-[#25554B] lg:border-[#E1E5DF] lg:bg-[#F7F8F5] lg:hover:bg-[#E8F2ED] lg:text-[#182E2A] text-sm font-medium lo-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] lg:focus-visible:ring-[#15594B] shrink-0"
          >
            <span className="inline-flex items-center gap-2">
              <IconSearch className="w-4 h-4 shrink-0 text-[#EACA88] lg:text-[#15594B]" />
              <span className="hidden sm:inline text-xs lg:text-sm text-[#D4E3DD] lg:text-[#586B65]">
                ابحث باسم الموكل أو رقم القضية...
              </span>
            </span>
            <kbd
              dir="ltr"
              className="hidden md:inline-block px-1.5 py-0.5 text-[11px] font-mono rounded bg-[#102F2B] border border-[#25554B] text-[#A2BDB2] lg:bg-white lg:border-[#E1E5DF] lg:text-[#586B65]"
            >
              Ctrl+K
            </kbd>
          </button>
        )}
      </div>

      <div className="flex min-w-0 max-w-full items-center gap-1.5 sm:gap-2.5 shrink-0 ms-auto">
        {isOwner && (
          <>
            <button
              ref={quickAddTriggerRef}
              type="button"
              data-testid="header-quick-add-button"
              aria-label="إضافة جديدة"
              aria-haspopup="dialog"
              aria-expanded={quickAddOpen}
              aria-controls={quickAddOpen ? 'quick-add-sheet' : undefined}
              onClick={() => setQuickAddOpen(true)}
              className="inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-2.5 sm:px-3.5 py-1.5 rounded-[9px] bg-[#FFE6B1] text-[#203D34] hover:bg-[#EACA88] lg:bg-[#15594B] lg:hover:bg-[#0E4338] lg:text-white text-xs sm:text-sm font-bold lo-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] lg:focus-visible:ring-[#15594B] lg:focus-visible:ring-offset-2 shrink-0"
            >
              <IconPlus className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">إضافة جديدة</span>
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
              <Dialog.Portal container={portalContainer}>
                <Dialog.Overlay
                  className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs lo-animate-fade-in print:hidden"
                />
                <Dialog.Content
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
                    const trigger = quickAddTriggerRef.current;
                    if (isFocusableElement(trigger)) {
                      e.preventDefault();
                      trigger.focus();
                    }
                  }}
                  onEscapeKeyDown={(e) => {
                    if (viewLocked) e.preventDefault();
                  }}
                  className="fixed inset-x-0 bottom-0 sm:inset-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 z-[51] w-full sm:w-[calc(100%-2rem)] sm:max-w-md bg-white rounded-t-[20px] sm:rounded-[15px] border-t sm:border border-[#E1E5DF] shadow-2xl p-4 sm:p-5 pb-[max(1rem,env(safe-area-inset-bottom))] max-h-[85vh] overflow-y-auto text-right focus:outline-none lo-animate-dialog-in print:hidden space-y-4"
                >
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E1E5DF]">
                    <Dialog.Title className="text-base font-bold text-[#182E2A]">
                      إضافة جديدة
                    </Dialog.Title>
                    <Dialog.Description className="sr-only">
                      اختصارات الإنشاء المباشر والتنقل السريع لبدء العمل
                    </Dialog.Description>
                    <button
                      ref={quickAddCloseRef}
                      type="button"
                      data-testid="quick-add-close-button"
                      aria-label="إغلاق قائمة الإضافة"
                      onClick={() => setQuickAddOpen(false)}
                      className="flex items-center justify-center w-11 h-11 min-h-[44px] min-w-[44px] rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>

                  <div className="space-y-4">
                    <div className="space-y-1.5">
                      <div className="px-1 text-xs font-bold text-[#586B65]">إنشاء مباشر</div>
                      <Link
                        href="/matters/new"
                        onNavigate={() => {
                          shouldRestoreFocusRef.current = false;
                          setQuickAddOpen(false);
                        }}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#E8F2ED] hover:border-[#206452]/30 text-sm font-semibold text-[#182E2A] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        <span className="flex items-center gap-2.5">
                          <IconFolder className="w-5 h-5 shrink-0 text-[#15594B]" />
                          <span>ملف قضية جديد</span>
                        </span>
                      </Link>
                      <Link
                        href="/tasks?create=1"
                        onNavigate={() => {
                          shouldRestoreFocusRef.current = false;
                          setQuickAddOpen(false);
                        }}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#E8F2ED] hover:border-[#206452]/30 text-sm font-semibold text-[#182E2A] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        <span className="flex items-center gap-2.5">
                          <IconTask className="w-5 h-5 shrink-0 text-[#15594B]" />
                          <span>مهمة جديدة</span>
                        </span>
                      </Link>
                      <Link
                        href={deadlinesCreateHref}
                        onNavigate={() => {
                          shouldRestoreFocusRef.current = false;
                          setQuickAddOpen(false);
                        }}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[9px] border border-[#E1E5DF] bg-white hover:bg-[#E8F2ED] hover:border-[#206452]/30 text-sm font-semibold text-[#182E2A] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        <span className="flex items-center gap-2.5">
                          <IconDeadline className="w-5 h-5 shrink-0 text-[#15594B]" />
                          <span>موعد قانوني جديد</span>
                        </span>
                      </Link>
                    </div>

                    <div className="space-y-1.5 pt-2 border-t border-[#E1E5DF]">
                      <div className="px-1 text-xs font-bold text-[#586B65]">اختر ملفاً أو جلسة أولاً</div>
                      <Link
                        href="/matters"
                        onNavigate={() => {
                          shouldRestoreFocusRef.current = false;
                          setQuickAddOpen(false);
                        }}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] hover:bg-[#E8F2ED] text-sm font-medium text-[#182E2A] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        <span className="flex items-center gap-2.5">
                          <IconCalendar className="w-5 h-5 shrink-0 text-[#15594B]" />
                          <span>جدولة جلسة جديدة (من ملفات القضايا)</span>
                        </span>
                      </Link>
                      <Link
                        href="/today"
                        onNavigate={() => {
                          shouldRestoreFocusRef.current = false;
                          setQuickAddOpen(false);
                        }}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] hover:bg-[#E8F2ED] text-sm font-medium text-[#182E2A] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        <span className="flex items-center gap-2.5">
                          <IconGavel className="w-5 h-5 shrink-0 text-[#15594B]" />
                          <span>تسجيل نتيجة جلسة (من الأجندة)</span>
                        </span>
                      </Link>
                    </div>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          </>
        )}
        <HeaderNotificationsMenu enabled={Boolean(showNotifications)} />
        <UserIdentityBadge user={user} />
      </div>
    </header>
  );
}
