'use client';

import React from 'react';
import type { UserRole } from '@/modules/identity/types';
import { GuardedLink as Link } from './navigation-guard';
import { usePathname } from 'next/navigation';
import { OWNER_NAV_DESTINATIONS, isDestinationActive } from '@/lib/diwan-navigation';
import {
  IconCalendar,
  IconDashboard,
  IconFolder,
  IconMenu,
  IconPlus,
  IconSettings,
} from './stitch-icons';

interface MobileBottomNavProps {
  navRef: React.Ref<HTMLElement>;
  isDrawerOpen: boolean;
  onOpenDrawer: (opener: HTMLButtonElement) => void;
  onOpenQuickAdd?: (opener: HTMLButtonElement) => void;
  userRole?: UserRole;
}

export function MobileBottomNav({
  navRef,
  isDrawerOpen,
  onOpenDrawer,
  onOpenQuickAdd,
  userRole,
}: MobileBottomNavProps) {
  const pathname = usePathname();
  const isOwner = userRole === 'OWNER';
  const isMaintainer = userRole === 'MAINTAINER';

  const isHomeActive = isDestinationActive(pathname, OWNER_NAV_DESTINATIONS[0]);
  const isAgendaActive = isDestinationActive(pathname, OWNER_NAV_DESTINATIONS[1]);
  const isMattersActive = isDestinationActive(pathname, OWNER_NAV_DESTINATIONS[2]);
  const isOperationsActive =
    pathname === '/settings/operations' || pathname.startsWith('/settings/operations/');

  const tabClass = (active: boolean) =>
    `flex flex-col items-center justify-center flex-1 min-w-[44px] max-w-[130px] min-h-[48px] py-1 px-0.5 rounded-[10px] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
      active
        ? 'bg-[#E9F3ED] text-[#15594B] font-bold'
        : 'text-[#586E68] hover:text-[#162E2A] font-medium'
    }`;

  return (
    <nav
      ref={navRef}
      role="navigation"
      aria-label="التنقل السفلي"
      data-testid="mobile-bottom-nav"
      className="min-[1031px]:hidden fixed [@media(max-height:500px)]:static bottom-0 inset-x-0 bg-white border-t border-[#DFE6DF] z-30 flex items-center justify-evenly gap-[3px] px-2 max-[360px]:px-[3px] max-[360px]:gap-0 py-1.5 pb-[max(6px,env(safe-area-inset-bottom))] shadow-[0_-2px_12px_rgba(16,47,43,0.06)]"
    >
      <Link
        href="/"
        data-testid="nav-link-home"
        aria-label="الرئيسية"
        aria-current={isHomeActive ? 'page' : undefined}
        className={tabClass(isHomeActive)}
      >
        <IconDashboard className="w-[21px] h-[21px] shrink-0" />
        <span className="text-[13px] max-[360px]:text-[12px] leading-tight mt-0.5 whitespace-nowrap">
          الرئيسية
        </span>
      </Link>

      {isOwner && (
        <>
          <Link
            href="/agenda"
            data-testid="nav-link-agenda"
            aria-label="الأجندة"
            aria-current={isAgendaActive ? 'page' : undefined}
            className={tabClass(isAgendaActive)}
          >
            <IconCalendar className="w-[21px] h-[21px] shrink-0" />
            <span className="text-[13px] max-[360px]:text-[12px] leading-tight mt-0.5 whitespace-nowrap">
              الأجندة
            </span>
          </Link>

          <button
            type="button"
            data-testid="mobile-quick-add-button"
            aria-label="إضافة جديدة"
            aria-haspopup="dialog"
            onClick={(e) => onOpenQuickAdd?.(e.currentTarget)}
            className="flex flex-col items-center justify-center flex-1 min-w-[44px] max-w-[130px] min-h-[48px] px-0.5 rounded-[10px] text-[#15594B] font-semibold diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <span
              aria-hidden="true"
              className="w-[39px] h-[35px] rounded-[11px] bg-[#15594B] hover:bg-[#0D473B] text-white inline-flex items-center justify-center shadow-xs"
            >
              <IconPlus className="w-[20px] h-[20px]" />
            </span>
            <span className="text-[12.5px] max-[360px]:text-[11.5px] leading-tight mt-0.5 whitespace-nowrap">
              إضافة
            </span>
          </button>

          <Link
            href="/matters"
            data-testid="nav-link-matters"
            aria-label="القضايا"
            aria-current={isMattersActive ? 'page' : undefined}
            className={tabClass(isMattersActive)}
          >
            <IconFolder className="w-[21px] h-[21px] shrink-0" />
            <span className="text-[13px] max-[360px]:text-[12px] leading-tight mt-0.5 whitespace-nowrap">
              القضايا
            </span>
          </Link>
        </>
      )}

      {isMaintainer && (
        <Link
          href="/settings/operations"
          data-testid="nav-link-operations-mobile"
          aria-label="حالة التشغيل"
          aria-current={isOperationsActive ? 'page' : undefined}
          className={tabClass(isOperationsActive)}
        >
          <IconSettings className="w-[21px] h-[21px] shrink-0" />
          <span className="text-[13px] max-[360px]:text-[12px] leading-tight mt-0.5 whitespace-nowrap">
            التشغيل
          </span>
        </Link>
      )}

      <button
        type="button"
        aria-label={isDrawerOpen ? 'المزيد: إغلاق القائمة الكاملة' : 'المزيد: فتح القائمة الكاملة'}
        aria-expanded={isDrawerOpen}
        aria-controls="tablet-drawer"
        data-testid="mobile-nav-menu"
        onClick={(event) => onOpenDrawer(event.currentTarget)}
        className="flex flex-col items-center justify-center flex-1 min-w-[44px] max-w-[130px] min-h-[48px] py-1 px-0.5 rounded-[10px] text-[#586E68] hover:text-[#162E2A] font-medium diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
      >
        <IconMenu className="w-[21px] h-[21px] shrink-0" />
        <span className="text-[13px] max-[360px]:text-[12px] leading-tight mt-0.5 whitespace-nowrap">
          المزيد
        </span>
      </button>
    </nav>
  );
}