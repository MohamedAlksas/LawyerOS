'use client';

import React, { useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import type { UserRole } from '@/modules/identity/types';
import { GuardedLink as Link } from './navigation-guard';
import { UserIdentityBadge } from './user-identity-badge';
import { HeaderNotificationsMenu } from './reminders/header-notifications-menu';
import { DiwanMark } from './diwan-artwork';
import { IconCalendar, IconFolder, IconPlus, IconSearch, IconTask } from './stitch-icons';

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
  const isOwner = user?.role === 'OWNER';

  const portalContainer =
    typeof document !== 'undefined'
      ? (document.getElementById('app-shell-modal-root') ?? document.body)
      : undefined;

  return (
    <header
      role="banner"
      data-testid="app-header"
      className="relative z-20 bg-[#102F2B] text-white border-b border-[#1E473F] lg:bg-white lg:text-[#182E2A] lg:border-[#E1E5DF] px-2.5 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-1.5 sm:gap-4 min-h-[64px] lg:min-h-[72px] max-w-full overflow-visible"
    >
      <div className="flex shrink-0 max-w-full items-center gap-2 sm:gap-3 min-w-0">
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
          className="lg:hidden flex min-w-0 min-h-[44px] items-center gap-2 text-white hover:text-[#FFE6B1] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] rounded-[9px] px-1"
        >
          <DiwanMark className="w-7 h-7 shrink-0 text-[#EACA88]" />
          <div className="flex min-w-0 flex-col [overflow-wrap:anywhere]" data-testid="office-wordmark">
            <span className="font-bold text-base text-white leading-tight">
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
          <Popover.Root open={quickAddOpen} onOpenChange={setQuickAddOpen}>
            <Popover.Trigger asChild>
              <button
                type="button"
                data-testid="header-quick-add-button"
                aria-label="إضافة جديدة"
                aria-expanded={quickAddOpen}
                className="inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-2.5 sm:px-3.5 py-1.5 rounded-[9px] bg-[#FFE6B1] text-[#203D34] hover:bg-[#EACA88] lg:bg-[#15594B] lg:hover:bg-[#0E4338] lg:text-white text-xs sm:text-sm font-bold lo-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] lg:focus-visible:ring-[#15594B] lg:focus-visible:ring-offset-2 shrink-0"
              >
                <IconPlus className="w-4 h-4 shrink-0" />
                <span className="hidden sm:inline">إضافة جديدة</span>
              </button>
            </Popover.Trigger>
            <Popover.Portal container={portalContainer}>
              <Popover.Content
                dir="rtl"
                lang="ar-EG"
                side="bottom"
                align="end"
                sideOffset={8}
                collisionPadding={12}
                className="z-50 w-56 bg-white border border-[#E1E5DF] rounded-[15px] shadow-xl p-1.5 text-right focus:outline-none lo-animate-fade-in print:hidden"
              >
                <Link
                  href="/matters/new"
                  onNavigate={() => setQuickAddOpen(false)}
                  className="flex items-center gap-2.5 px-3 py-2.5 rounded-[9px] text-sm font-medium text-[#182E2A] hover:bg-[#E8F2ED] hover:text-[#15594B] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <IconFolder className="w-4 h-4 shrink-0 text-[#15594B]" />
                  <span>إضافة قضية جديدة</span>
                </Link>
                <Link
                  href="/tasks"
                  onNavigate={() => setQuickAddOpen(false)}
                  className="flex items-center gap-2.5 px-3 py-2.5 rounded-[9px] text-sm font-medium text-[#182E2A] hover:bg-[#E8F2ED] hover:text-[#15594B] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <IconTask className="w-4 h-4 shrink-0 text-[#15594B]" />
                  <span>المهام الإجرائية</span>
                </Link>
                <Link
                  href="/agenda"
                  onNavigate={() => setQuickAddOpen(false)}
                  className="flex items-center gap-2.5 px-3 py-2.5 rounded-[9px] text-sm font-medium text-[#182E2A] hover:bg-[#E8F2ED] hover:text-[#15594B] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <IconCalendar className="w-4 h-4 shrink-0 text-[#15594B]" />
                  <span>جدول الجلسات والأجندة</span>
                </Link>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        )}
        <HeaderNotificationsMenu enabled={Boolean(showNotifications)} />
        <UserIdentityBadge user={user} />
      </div>
    </header>
  );
}
