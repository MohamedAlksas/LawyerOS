'use client';

import React, { useState } from 'react';
import type { UserRole } from '@/modules/identity/types';
import { GuardedLink as Link, useCanLeavePage } from './navigation-guard';
import { usePathname } from 'next/navigation';
import { signOutAndReset } from '@/lib/auth-client';
import { ConfirmModal } from './confirm-modal';
import { DiwanMark } from './diwan-artwork';
import {
  IconCalendar,
  IconDashboard,
  IconDeadline,
  IconDocument,
  IconFolder,
  IconLogout,
  IconPrint,
  IconSearch,
  IconSettings,
  IconShield,
  IconTask,
  IconToday,
  IconUpload,
  IconUsers,
  IconWallet,
} from './stitch-icons';

export function DesktopSidebar({ userRole }: { userRole?: UserRole }) {
  const pathname = usePathname();
  const canLeavePage = useCanLeavePage();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const isOwner = userRole === 'OWNER';
  const canReadOperations = userRole === 'OWNER' || userRole === 'MAINTAINER';

  const executeLogout = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    setLogoutError(null);

    try {
      const res = await signOutAndReset();
      if (res?.error) {
        setLogoutError('فشل تسجيل الخروج من الخادم. جلستك الحالية ما زالت نشطة، يرجى التحقق من الاتصال والمحاولة مجدداً.');
        setIsLoggingOut(false);
        return;
      }
    } catch {
      setLogoutError('فشل تسجيل الخروج من الخادم. جلستك الحالية ما زالت نشطة، يرجى المحاولة مجدداً.');
      setIsLoggingOut(false);
    }
  };

  const handleLogout = () => {
    if (isLoggingOut || !canLeavePage()) return;
    setShowLogoutConfirm(true);
  };

  const isHomeActive = pathname === '/';
  const isTodayActive = pathname === '/today' || pathname.startsWith('/today/');
  const isAgendaActive = pathname === '/agenda' || pathname.startsWith('/agenda/');
  const isTasksActive = pathname === '/tasks' || pathname.startsWith('/tasks/');
  const isDeadlinesActive = pathname === '/deadlines' || pathname.startsWith('/deadlines/');
  const isSearchActive = pathname === '/search' || pathname.startsWith('/search/');
  const isMattersActive = pathname === '/matters' || pathname.startsWith('/matters/');
  const isPartiesActive = pathname === '/parties' || pathname.startsWith('/parties/');
  const isDocumentsActive = pathname === '/documents' || pathname.startsWith('/documents/');
  const isFinanceActive = pathname === '/finance' || pathname.startsWith('/finance/');
  const isReportsActive = pathname === '/reports' || pathname.startsWith('/reports/');
  const isImportsActive = pathname === '/imports' || pathname.startsWith('/imports/');
  const isSecurityActive = pathname === '/settings/security';
  const isReferenceActive = pathname === '/settings/reference';
  const isOperationsActive = pathname === '/settings/operations';

  const navItemClass = (active: boolean) =>
    `flex items-center gap-2.5 px-3 py-2 text-sm transition-colors min-h-[44px] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] focus-visible:ring-offset-1 focus-visible:ring-offset-[#102F2B] ${
      active
        ? 'bg-[#25554B] text-white font-bold shadow-xs'
        : 'text-[#D4E3DD] hover:bg-[#174C41]/70 hover:text-white font-medium'
    }`;

  const iconClass = (active: boolean) =>
    `w-5 h-5 shrink-0 ${active ? 'text-[#EACA88]' : 'text-[#A2BDB2]'}`;

  return (
    <aside
      data-testid="desktop-sidebar"
      className="hidden lg:flex flex-col justify-between w-[232px] shrink-0 fixed top-0 start-0 bottom-0 overflow-y-auto bg-[#102F2B] text-[#D4E3DD] border-e border-[#1E473F] select-none z-30"
    >
      <div className="p-3.5 space-y-4">
        {/* Diwan Brand Header */}
        <Link
          href="/"
          className="flex items-center gap-2.5 px-2 py-2 rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1]"
        >
          <DiwanMark className="w-8 h-8 shrink-0 text-[#EACA88]" />
          <div className="min-w-0">
            <div className="text-lg font-bold text-white leading-tight">ديوان</div>
            <div className="text-[11px] text-[#A2BDB2] leading-tight mt-0.5">لإدارة مكتب المحاماة</div>
          </div>
        </Link>

        <nav aria-label="التنقل الرئيسي" data-testid="desktop-nav" className="flex flex-col gap-1">
          <div className="px-3 pt-1 pb-1 text-xs font-semibold text-[#A2BDB2]">المكتب</div>
          <Link
            href="/"
            data-testid="nav-link-home"
            aria-current={isHomeActive ? 'page' : undefined}
            className={navItemClass(isHomeActive)}
          >
            <IconDashboard className={iconClass(isHomeActive)} />
            <span>الرئيسية</span>
          </Link>

          {isOwner && (
            <>
              <Link
                href="/today"
                data-testid="nav-link-today"
                aria-current={isTodayActive ? 'page' : undefined}
                className={navItemClass(isTodayActive)}
              >
                <IconToday className={iconClass(isTodayActive)} />
                <span>أجندة اليوم</span>
              </Link>

              <Link
                href="/agenda"
                data-testid="nav-link-agenda"
                aria-current={isAgendaActive ? 'page' : undefined}
                className={navItemClass(isAgendaActive)}
              >
                <IconCalendar className={iconClass(isAgendaActive)} />
                <span>جدول الجلسات والأجندة</span>
              </Link>

              <Link
                href="/matters"
                data-testid="nav-link-matters"
                aria-current={isMattersActive ? 'page' : undefined}
                className={navItemClass(isMattersActive)}
              >
                <IconFolder className={iconClass(isMattersActive)} />
                <span>ملفات القضايا</span>
              </Link>

              <Link
                href="/parties"
                data-testid="nav-link-parties"
                aria-current={isPartiesActive ? 'page' : undefined}
                className={navItemClass(isPartiesActive)}
              >
                <IconUsers className={iconClass(isPartiesActive)} />
                <span>دليل الأطراف</span>
              </Link>

              <Link
                href="/tasks"
                data-testid="nav-link-tasks"
                aria-current={isTasksActive ? 'page' : undefined}
                className={navItemClass(isTasksActive)}
              >
                <IconTask className={iconClass(isTasksActive)} />
                <span>المهام الإجرائية</span>
              </Link>

              <Link
                href="/deadlines"
                data-testid="nav-link-deadlines"
                aria-current={isDeadlinesActive ? 'page' : undefined}
                className={navItemClass(isDeadlinesActive)}
              >
                <IconDeadline className={iconClass(isDeadlinesActive)} />
                <span>المواعيد القانونية</span>
              </Link>

              <Link
                href="/documents"
                data-testid="nav-link-documents"
                aria-current={isDocumentsActive ? 'page' : undefined}
                className={navItemClass(isDocumentsActive)}
              >
                <IconDocument className={iconClass(isDocumentsActive)} />
                <span>المستندات</span>
              </Link>

              <Link
                href="/search"
                data-testid="nav-link-search"
                aria-current={isSearchActive ? 'page' : undefined}
                className={navItemClass(isSearchActive)}
              >
                <IconSearch className={iconClass(isSearchActive)} />
                <span>البحث الموحد</span>
              </Link>

              <div className="px-3 pt-3 pb-1 text-xs font-semibold text-[#A2BDB2]">الماليات والمتابعة</div>

              <Link
                href="/finance"
                data-testid="nav-link-finance"
                aria-current={isFinanceActive ? 'page' : undefined}
                className={navItemClass(isFinanceActive)}
              >
                <IconWallet className={iconClass(isFinanceActive)} />
                <span>الحسابات</span>
              </Link>

              <Link
                href="/reports"
                data-testid="nav-link-reports"
                aria-current={isReportsActive ? 'page' : undefined}
                className={navItemClass(isReportsActive)}
              >
                <IconPrint className={iconClass(isReportsActive)} />
                <span>التقارير والطباعة</span>
              </Link>

              <Link
                href="/imports"
                data-testid="nav-link-imports"
                aria-current={isImportsActive ? 'page' : undefined}
                className={navItemClass(isImportsActive)}
              >
                <IconUpload className={iconClass(isImportsActive)} />
                <span>استيراد البيانات</span>
              </Link>
            </>
          )}

          {(isOwner || canReadOperations) && (
            <div className="px-3 pt-3 pb-1 text-xs font-semibold text-[#A2BDB2]">الإعدادات</div>
          )}

          {isOwner && (
            <>
              <Link
                href="/settings/security"
                data-testid="nav-link-security"
                aria-current={isSecurityActive ? 'page' : undefined}
                className={navItemClass(isSecurityActive)}
              >
                <IconShield className={iconClass(isSecurityActive)} />
                <span>إعدادات الأمان</span>
              </Link>

              <Link
                href="/settings/reference"
                data-testid="nav-link-reference"
                aria-current={isReferenceActive ? 'page' : undefined}
                className={navItemClass(isReferenceActive)}
              >
                <IconSettings className={iconClass(isReferenceActive)} />
                <span>إعدادات المراجع</span>
              </Link>
            </>
          )}

          {canReadOperations && (
            <Link
              href="/settings/operations"
              data-testid="nav-link-operations"
              aria-current={isOperationsActive ? 'page' : undefined}
              className={navItemClass(isOperationsActive)}
            >
              <IconSettings className={iconClass(isOperationsActive)} />
              <span>حالة التشغيل</span>
            </Link>
          )}
        </nav>
      </div>

      {/* Diwan Sidebar Footer / Practitioner Indicator & Logout */}
      <div className="p-3 border-t border-[#1E473F] bg-[#0D2723] space-y-2">
        <div className="flex items-center justify-between text-xs text-[#A2BDB2] px-1">
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-[#EACA88]" aria-hidden="true" />
            <span>يتطلب الاتصال بالنظام</span>
          </span>
        </div>
        {logoutError && (
          <div
            role="alert"
            data-testid="logout-error-alert"
            className="p-2 text-xs text-[#FCA5A5] bg-[#3B1518] border border-[#A4262C] rounded-[9px] leading-snug"
          >
            {logoutError}
          </div>
        )}
        <button
          type="button"
          data-testid="nav-button-logout"
          onClick={handleLogout}
          disabled={isLoggingOut}
          aria-busy={isLoggingOut}
          className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-[9px] text-sm font-medium text-[#FCA5A5] hover:bg-[#A4262C]/25 hover:text-white disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] transition-colors min-h-[44px]"
        >
          <IconLogout className="w-5 h-5 shrink-0" />
          <span>{isLoggingOut ? 'جارٍ تسجيل الخروج...' : 'تسجيل الخروج'}</span>
        </button>
      </div>
      <ConfirmModal
        isOpen={showLogoutConfirm}
        title="تأكيد تسجيل الخروج"
        message="هل ترغب في تسجيل الخروج من هذا الجهاز؟"
        confirmLabel="تسجيل الخروج"
        onCancel={() => setShowLogoutConfirm(false)}
        onConfirm={() => {
          setShowLogoutConfirm(false);
          void executeLogout();
        }}
      />
    </aside>
  );
}
