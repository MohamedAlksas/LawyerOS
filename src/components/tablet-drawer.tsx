'use client';

import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import type { UserRole } from '@/modules/identity/types';
import { useAppShellViewLocked } from './app-shell';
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

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface TabletDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  userRole?: UserRole;
}

export function TabletDrawer({ isOpen, onClose, triggerRef, userRole }: TabletDrawerProps) {
  const pathname = usePathname();
  const canLeavePage = useCanLeavePage();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const viewLocked = useAppShellViewLocked();
  const isOwner = userRole === 'OWNER';
  const canReadOperations = userRole === 'OWNER' || userRole === 'MAINTAINER';
  const prevPathnameRef = useRef(pathname);
  const shouldRestoreFocusRef = useRef(true);

  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (prevIsOpen !== isOpen) {
    setPrevIsOpen(isOpen);
    if (!isOpen) {
      setShowLogoutConfirm(false);
      setLogoutError(null);
    }
  }

  useIsomorphicLayoutEffect(() => {
    setMountedRoot(document.getElementById('app-shell-modal-root') ?? document.body);
  }, [isOpen]);

  const handleClose = useCallback(() => {
    if (isLoggingOut) return;
    setLogoutError(null);
    setShowLogoutConfirm(false);
    onClose();
  }, [onClose, isLoggingOut]);
  const handleCloseRef = useRef(handleClose);

  const handleNavigateClose = useCallback(() => {
    shouldRestoreFocusRef.current = false;
    handleClose();
  }, [handleClose]);

  useEffect(() => {
    handleCloseRef.current = handleClose;
  }, [handleClose]);

  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname;
      if (isOpen) {
        shouldRestoreFocusRef.current = false;
        handleCloseRef.current();
      }
    }
  }, [pathname, isOpen]);

  useEffect(() => {
    if (isOpen) {
      shouldRestoreFocusRef.current = true;
    }
  }, [isOpen]);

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

  const portalContainer =
    mountedRoot ??
    (typeof document !== 'undefined'
      ? (document.getElementById('app-shell-modal-root') ?? document.body)
      : undefined);

  return (
    <>
      <Dialog.Root
        open={isOpen}
        modal={!viewLocked}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !viewLocked && !isLoggingOut && !showLogoutConfirm) {
            handleClose();
          }
        }}
      >
        <Dialog.Portal container={portalContainer}>
          <Dialog.Overlay
            data-testid="drawer-backdrop"
            aria-hidden="true"
            onClick={() => {
              if (!viewLocked && !isLoggingOut && !showLogoutConfirm) {
                handleClose();
              }
            }}
            className="fixed inset-0 z-50 lg:hidden bg-black/40 backdrop-blur-xs lo-animate-fade-in print:hidden"
          />

          <Dialog.Content
            id="tablet-drawer"
            data-testid="tablet-drawer"
            aria-modal="true"
            aria-label="قائمة التنقل"
            dir="rtl"
            lang="ar-EG"
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              closeButtonRef.current?.focus();
            }}
            onCloseAutoFocus={(e) => {
              if (!shouldRestoreFocusRef.current) {
                e.preventDefault();
                return;
              }
              const target = triggerRef?.current;
              if (
                target &&
                (target.offsetWidth > 0 ||
                  target.offsetHeight > 0 ||
                  target.getClientRects().length > 0)
              ) {
                e.preventDefault();
                target.focus();
                if (document.activeElement === target) {
                  return;
                }
              }
              const mainContent = document.getElementById('main-content');
              if (mainContent && typeof mainContent.focus === 'function') {
                e.preventDefault();
                mainContent.focus();
              }
            }}
            onEscapeKeyDown={(e) => {
              if (viewLocked || isLoggingOut || showLogoutConfirm) e.preventDefault();
            }}
            onPointerDownOutside={(e) => {
              if (viewLocked || isLoggingOut || showLogoutConfirm) e.preventDefault();
            }}
            onInteractOutside={(e) => {
              if (viewLocked || isLoggingOut || showLogoutConfirm) e.preventDefault();
            }}
            className="fixed inset-y-0 start-0 z-[51] lg:hidden w-full max-w-xs sm:w-80 bg-[#102F2B] text-[#D4E3DD] h-full shadow-2xl flex flex-col justify-between p-4 overflow-y-auto focus:outline-none lo-animate-fade-in print:hidden"
          >
            <div>
              <div className="flex items-center justify-between pb-4 border-b border-[#1E473F] mb-4">
                <div className="flex items-center gap-2.5">
                  <DiwanMark className="w-8 h-8 shrink-0 text-[#EACA88]" />
                  <div>
                    <Dialog.Title className="font-bold text-base text-white leading-tight">
                      ديوان
                    </Dialog.Title>
                    <p className="text-[11px] text-[#A2BDB2] leading-tight">قائمة التنقل</p>
                  </div>
                </div>

                <Dialog.Description className="sr-only">
                  روابط التنقل السريع وتسجيل الخروج
                </Dialog.Description>

                <button
                  ref={closeButtonRef}
                  type="button"
                  aria-label="إغلاق القائمة"
                  data-testid="drawer-close-button"
                  onClick={handleClose}
                  className="flex items-center justify-center w-11 h-11 rounded-[9px] border border-[#25554B] bg-[#174C41]/70 text-[#D4E3DD] hover:bg-[#25554B] hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] min-h-[44px] min-w-[44px] transition-colors"
                >
                  <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

          <nav aria-label="التنقل الرئيسي" className="flex flex-col gap-1.5">
            <Link
              href="/"
              data-testid="nav-link-home"
              aria-current={isHomeActive ? 'page' : undefined}
              onNavigate={handleNavigateClose}
              className={navItemClass(isHomeActive)}
            >
              <IconDashboard className="w-5 h-5 shrink-0" />
              <span>الرئيسية</span>
            </Link>

            {isOwner && (
              <>
                <Link
                  href="/today"
                  data-testid="nav-link-today"
                  aria-current={isTodayActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isTodayActive)}
                >
                  <IconToday className="w-5 h-5 shrink-0" />
                  <span>أجندة اليوم</span>
                </Link>

                <Link
                  href="/agenda"
                  data-testid="nav-link-agenda"
                  aria-current={isAgendaActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isAgendaActive)}
                >
                  <IconCalendar className="w-5 h-5 shrink-0" />
                  <span>جدول الجلسات والأجندة</span>
                </Link>

                <Link
                  href="/tasks"
                  data-testid="nav-link-tasks"
                  aria-current={isTasksActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isTasksActive)}
                >
                  <IconTask className="w-5 h-5 shrink-0" />
                  <span>المهام الإجرائية</span>
                </Link>

                <Link
                  href="/deadlines"
                  data-testid="nav-link-deadlines"
                  aria-current={isDeadlinesActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isDeadlinesActive)}
                >
                  <IconDeadline className="w-5 h-5 shrink-0" />
                  <span>المواعيد القانونية</span>
                </Link>

                <Link
                  href="/matters"
                  data-testid="nav-link-matters"
                  aria-current={isMattersActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isMattersActive)}
                >
                  <IconFolder className="w-5 h-5 shrink-0" />
                  <span>ملفات القضايا</span>
                </Link>

                <Link
                  href="/parties"
                  data-testid="nav-link-parties"
                  aria-current={isPartiesActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isPartiesActive)}
                >
                  <IconUsers className="w-5 h-5 shrink-0" />
                  <span>دليل الأطراف</span>
                </Link>

                <Link
                  href="/documents"
                  data-testid="nav-link-documents"
                  aria-current={isDocumentsActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isDocumentsActive)}
                >
                  <IconDocument className="w-5 h-5 shrink-0" />
                  <span>المستندات</span>
                </Link>

                <Link
                  href="/finance"
                  data-testid="nav-link-finance"
                  aria-current={isFinanceActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isFinanceActive)}
                >
                  <IconWallet className="w-5 h-5 shrink-0" />
                  <span>الحسابات</span>
                </Link>

                <Link
                  href="/reports"
                  data-testid="nav-link-reports"
                  aria-current={isReportsActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isReportsActive)}
                >
                  <IconPrint className="w-5 h-5 shrink-0" />
                  <span>التقارير والطباعة</span>
                </Link>

                <Link
                  href="/imports"
                  data-testid="nav-link-imports"
                  aria-current={isImportsActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isImportsActive)}
                >
                  <IconUpload className="w-5 h-5 shrink-0" />
                  <span>استيراد البيانات</span>
                </Link>

                <Link
                  href="/settings/security"
                  data-testid="nav-link-security"
                  aria-current={isSecurityActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isSecurityActive)}
                >
                  <IconShield className="w-5 h-5 shrink-0" />
                  <span>إعدادات الأمان</span>
                </Link>

                <Link
                  href="/search"
                  data-testid="nav-link-search"
                  aria-current={isSearchActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isSearchActive)}
                >
                  <IconSearch className="w-5 h-5 shrink-0" />
                  <span>البحث الموحد</span>
                </Link>

                <Link
                  href="/settings/reference"
                  data-testid="nav-link-reference"
                  aria-current={isReferenceActive ? 'page' : undefined}
                  onNavigate={handleNavigateClose}
                  className={navItemClass(isReferenceActive)}
                >
                  <IconSettings className="w-5 h-5 shrink-0" />
                  <span>إعدادات المراجع</span>
                </Link>
              </>
            )}

            {canReadOperations && (
              <Link
                href="/settings/operations"
                data-testid="nav-link-operations"
                aria-current={isOperationsActive ? 'page' : undefined}
                onNavigate={handleNavigateClose}
                className={navItemClass(isOperationsActive)}
              >
                <IconSettings className="w-5 h-5 shrink-0" />
                <span>حالة التشغيل</span>
              </Link>
            )}
          </nav>
        </div>

        <div className="pt-4 border-t border-[#1E473F] space-y-2">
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
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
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
    </>
  );
}
