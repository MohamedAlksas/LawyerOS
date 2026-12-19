'use client';

import React from 'react';
import type { UserRole } from '@/modules/identity/types';
import { GuardedLink as Link } from './navigation-guard';
import { usePathname } from 'next/navigation';
import { IconDashboard, IconFolder, IconSearch, IconSettings, IconShield, IconUsers } from './stitch-icons';

interface MobileBottomNavProps {
  navRef: React.Ref<HTMLElement>;
  isDrawerOpen: boolean;
  onOpenDrawer: (opener: HTMLButtonElement) => void;
  userRole?: UserRole;
}

export function MobileBottomNav({ navRef, isDrawerOpen, onOpenDrawer, userRole }: MobileBottomNavProps) {
  const pathname = usePathname();
  const isOwner = userRole === 'OWNER';
  const isMaintainer = userRole === 'MAINTAINER';

  const isHomeActive = pathname === '/';
  const isSearchActive = pathname === '/search' || pathname.startsWith('/search/');
  const isMattersActive = pathname === '/matters' || pathname.startsWith('/matters/');
  const isPartiesActive = pathname === '/parties' || pathname.startsWith('/parties/');
  const isSecurityActive = pathname === '/settings/security';
  const isOperationsActive = pathname === '/settings/operations';

  return (
    <nav
      ref={navRef}
      role="navigation"
      aria-label="التنقل السفلي"
      data-testid="mobile-bottom-nav"
      className="sm:hidden fixed bottom-0 inset-x-0 min-h-16 bg-white border-t border-[#E1E5DF] z-30 flex flex-nowrap items-stretch px-[2px] pb-[env(safe-area-inset-bottom)] shadow-lg"
    >
      <Link
        href="/"
        data-testid="nav-link-home"
        aria-label="الرئيسية"
        aria-current={isHomeActive ? 'page' : undefined}
        className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
          isHomeActive ? 'text-[#15594B] font-bold bg-[#E8F2ED]' : 'text-[#586B65] hover:text-[#182E2A]'
        }`}
      >
        <IconDashboard className="w-5 h-5 shrink-0" />
        <span className="text-sm leading-tight mt-0.5 truncate max-w-full">الرئيسية</span>
      </Link>

      {isOwner && (
        <>
          <Link
            href="/search"
            data-testid="nav-link-search-mobile"
            aria-label="البحث"
            aria-current={isSearchActive ? 'page' : undefined}
            className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
              isSearchActive ? 'text-[#15594B] font-bold bg-[#E8F2ED]' : 'text-[#586B65] hover:text-[#182E2A]'
            }`}
          >
            <IconSearch className="w-5 h-5 shrink-0" />
            <span className="text-sm leading-tight mt-0.5 truncate max-w-full">البحث</span>
          </Link>

          <Link
            href="/matters"
            data-testid="nav-link-matters"
            aria-label="الملفات القضائية"
            aria-current={isMattersActive ? 'page' : undefined}
            className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
              isMattersActive ? 'text-[#15594B] font-bold bg-[#E8F2ED]' : 'text-[#586B65] hover:text-[#182E2A]'
            }`}
          >
            <IconFolder className="w-5 h-5 shrink-0" />
            <span className="text-sm leading-tight mt-0.5 truncate max-w-full">الملفات</span>
          </Link>

          <Link
            href="/parties"
            data-testid="nav-link-parties"
            aria-label="الأطراف"
            aria-current={isPartiesActive ? 'page' : undefined}
            className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
              isPartiesActive ? 'text-[#15594B] font-bold bg-[#E8F2ED]' : 'text-[#586B65] hover:text-[#182E2A]'
            }`}
          >
            <IconUsers className="w-5 h-5 shrink-0" />
            <span className="text-sm leading-tight mt-0.5 truncate max-w-full">الأطراف</span>
          </Link>

          <Link
            href="/settings/security"
            data-testid="nav-link-security"
            aria-label="إعدادات الأمان"
            aria-current={isSecurityActive ? 'page' : undefined}
            className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
              isSecurityActive ? 'text-[#15594B] font-bold bg-[#E8F2ED]' : 'text-[#586B65] hover:text-[#182E2A]'
            }`}
          >
            <IconShield className="w-5 h-5 shrink-0" />
            <span className="text-sm leading-tight mt-0.5 truncate max-w-full">الأمان</span>
          </Link>
        </>
      )}

      {isMaintainer && (
        <Link
          href="/settings/operations"
          data-testid="nav-link-operations-mobile"
          aria-label="حالة التشغيل"
          aria-current={isOperationsActive ? 'page' : undefined}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
            isOperationsActive ? 'text-[#15594B] font-bold bg-[#E8F2ED]' : 'text-[#586B65] hover:text-[#182E2A]'
          }`}
        >
          <IconSettings className="w-5 h-5 shrink-0" />
          <span className="text-sm leading-tight mt-0.5 truncate max-w-full">التشغيل</span>
        </Link>
      )}

      <button
        type="button"
        aria-label={isDrawerOpen ? 'المزيد: إغلاق القائمة الكاملة' : 'المزيد: فتح القائمة الكاملة'}
        aria-expanded={isDrawerOpen}
        aria-controls="tablet-drawer"
        data-testid="mobile-nav-menu"
        onClick={(event) => onOpenDrawer(event.currentTarget)}
        className="flex flex-col items-center justify-center flex-1 min-w-0 py-1 px-[2px] min-h-[44px] rounded-[9px] text-[#586B65] hover:text-[#182E2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
      >
        <svg className="w-5 h-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
        </svg>
        <span className="text-sm leading-tight mt-0.5 truncate max-w-full">المزيد</span>
      </button>
    </nav>
  );
}
