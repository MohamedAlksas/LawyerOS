'use client';

import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import type { UserRole } from '@/modules/identity/types';
import { useAppShellViewLocked } from './app-shell';
import { GuardedLink as Link, useCanLeavePage } from './navigation-guard';
import { usePathname } from 'next/navigation';
import { signOutAndReset } from '@/lib/auth-client';
import {
  OWNER_DRAWER_SUB_LINKS,
  getDrawerDestinations,
  isDestinationActive,
  type DiwanNavIconKey,
} from '@/lib/diwan-navigation';
import { useDiwanPreferences } from './diwan-preferences';
import { DiwanSwitchVisual, useAnimatedPresence } from './diwan-motion';
import { ConfirmModal } from './confirm-modal';
import { DiwanMark } from './diwan-artwork';
import {
  IconCalendar,
  IconChart,
  IconDashboard,
  IconDocument,
  IconEye,
  IconEyeOff,
  IconFolder,
  IconLogout,
  IconSettings,
  IconUsers,
  IconWallet,
} from './stitch-icons';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function renderDrawerIcon(icon: DiwanNavIconKey, className: string) {
  switch (icon) {
    case 'home':
      return <IconDashboard className={className} />;
    case 'agenda':
      return <IconCalendar className={className} />;
    case 'matters':
      return <IconFolder className={className} />;
    case 'parties':
      return <IconUsers className={className} />;
    case 'documents':
      return <IconDocument className={className} />;
    case 'finance':
      return <IconWallet className={className} />;
    case 'reports':
      return <IconChart className={className} />;
    case 'settings':
    case 'operations':
    default:
      return <IconSettings className={className} />;
  }
}

interface TabletDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  userRole?: UserRole;
}

export function TabletDrawer({ isOpen, onClose, triggerRef, userRole }: TabletDrawerProps) {
  const pathname = usePathname();
  const canLeavePage = useCanLeavePage();
  const {
    privacyMode,
    togglePrivacyMode,
    reducedMotionPref,
    toggleReducedMotion,
    prefersReducedMotion,
  } = useDiwanPreferences();

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [mountedRoot, setMountedRoot] = useState<HTMLElement | null>(null);
  const { shouldRender: shouldRenderDrawer, isClosing: isDrawerClosing } =
    useAnimatedPresence(isOpen, 160);
  const viewLocked = useAppShellViewLocked();
  const isOwner = userRole === 'OWNER';
  const destinations = getDrawerDestinations(userRole);
  const prevPathnameRef = useRef(pathname);
  const shouldRestoreFocusRef = useRef(true);
  const prevOpenForFocusRef = useRef(isOpen);

  useEffect(() => {
    const wasOpen = prevOpenForFocusRef.current;
    prevOpenForFocusRef.current = isOpen;
    if (!wasOpen && isOpen && shouldRenderDrawer) {
      const frameId = requestAnimationFrame(() => {
        closeButtonRef.current?.focus();
      });
      return () => cancelAnimationFrame(frameId);
    }
  }, [isOpen, shouldRenderDrawer]);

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
  }, [shouldRenderDrawer]);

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
        {mountedRoot && shouldRenderDrawer && (
          <Dialog.Portal container={mountedRoot} forceMount>
            {!isDrawerClosing && (
              <Dialog.Overlay
                data-testid="drawer-backdrop"
                aria-hidden="true"
                onClick={() => {
                  if (!viewLocked && !isLoggingOut && !showLogoutConfirm) {
                    handleClose();
                  }
                }}
                className="fixed inset-0 z-50 min-[1031px]:hidden bg-[#09201D]/50 backdrop-blur-xs print:hidden diwan-backdrop-in"
              />
            )}
            {isDrawerClosing && (
              <div
                aria-hidden="true"
                style={{ pointerEvents: 'none' }}
                className="fixed inset-0 z-50 min-[1031px]:hidden bg-[#09201D]/50 backdrop-blur-xs print:hidden diwan-backdrop-exit pointer-events-none"
              />
            )}

            <Dialog.Content
              forceMount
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
              className={`fixed inset-y-0 start-0 z-[51] min-[1031px]:hidden w-full max-w-xs sm:w-80 bg-[#102F2B] text-[#DCE9E4] h-full shadow-2xl flex flex-col justify-between p-4 overflow-y-auto focus:outline-none print:hidden ${
                isDrawerClosing ? 'diwan-drawer-exit pointer-events-none' : 'diwan-slide-next'
              }`}
            >
              <div>
                <div className="flex items-center justify-between pb-4 border-b border-white/15 mb-4">
                  <div className="flex items-center gap-2.5">
                    <DiwanMark className="w-8 h-8 shrink-0 text-[#EFCE89]" />
                    <div>
                      <Dialog.Title className="font-bold text-lg text-white leading-tight">
                        ديوان
                      </Dialog.Title>
                      <p className="text-[11px] text-[#BFD3CA] leading-tight">قائمة التنقل</p>
                    </div>
                  </div>

                  <Dialog.Description className="sr-only">
                    روابط التنقل السريع وتفضيلات العرض وتسجيل الخروج
                  </Dialog.Description>

                  <button
                    ref={closeButtonRef}
                    type="button"
                    aria-label="إغلاق القائمة"
                    data-testid="drawer-close-button"
                    onClick={handleClose}
                    className="flex items-center justify-center w-11 h-11 rounded-[10px] border border-[#28564C] bg-[#154D43]/70 text-[#DCE9E4] hover:bg-[#28564C] hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFDB91] min-h-[44px] min-w-[44px] diwan-pressable"
                  >
                    <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>

                <nav aria-label="التنقل الرئيسي" className="grid gap-1.5">
                  {destinations.map((dest) => {
                    const active = isDestinationActive(pathname, dest);
                    return (
                      <React.Fragment key={dest.id}>
                        {dest.dividerBefore && (
                          <hr className="border-0 border-b border-white/15 w-[92%] mx-auto my-2" aria-hidden="true" />
                        )}
                        <Link
                          href={dest.href}
                          data-testid={dest.testId}
                          aria-current={active ? 'page' : undefined}
                          onNavigate={handleNavigateClose}
                          className={`flex items-center gap-3 px-3 min-h-[46px] rounded-[10px] text-[0.95rem] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFDB91] ${
                            active
                              ? 'bg-[#28564C] text-white font-bold'
                              : 'text-[#DCE9E4] hover:bg-[#21493F] hover:text-white font-medium'
                          }`}
                        >
                          {renderDrawerIcon(
                            dest.icon,
                            `w-5 h-5 shrink-0 ${active ? 'text-[#FFDB91]' : 'text-[#A3BFB5]'}`
                          )}
                          <span>{dest.label}</span>
                        </Link>
                      </React.Fragment>
                    );
                  })}
                </nav>

                {isOwner && (
                  <div className="mt-4 pt-3 border-t border-white/15 space-y-2">
                    <div className="px-2 text-xs font-semibold text-[#A3BFB5]">اختصارات سريعة</div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {OWNER_DRAWER_SUB_LINKS.map((sub) => {
                        const active = pathname === sub.href || pathname.startsWith(`${sub.href}/`);
                        return (
                          <Link
                            key={sub.id}
                            href={sub.href}
                            data-testid={`drawer-sub-${sub.testId}`}
                            aria-current={active ? 'page' : undefined}
                            onNavigate={handleNavigateClose}
                            className={`flex items-center px-2.5 min-h-[44px] rounded-[10px] text-xs font-medium diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFDB91] ${
                              active
                                ? 'bg-[#28564C] text-[#FFDB91] font-bold'
                                : 'bg-white/5 text-[#DCE9E4] hover:bg-[#21493F]'
                            }`}
                          >
                            <span className="truncate">{sub.label}</span>
                          </Link>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="mt-4 pt-3 border-t border-white/15 space-y-1.5">
                  <div className="px-2 text-xs font-semibold text-[#A3BFB5]">تفضيلات العرض</div>
                  {isOwner && (
                    <button
                      type="button"
                      data-testid="drawer-privacy-toggle"
                      aria-pressed={privacyMode}
                      onClick={togglePrivacyMode}
                      className="w-full flex items-center justify-between gap-2 px-3 min-h-[44px] rounded-[10px] text-sm font-medium text-[#DCE9E4] hover:bg-[#21493F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFDB91] diwan-pressable"
                    >
                      <span className="flex items-center gap-2.5">
                        {privacyMode ? (
                          <IconEyeOff className="w-4 h-4 text-[#FFDB91]" />
                        ) : (
                          <IconEye className="w-4 h-4 text-[#A3BFB5]" />
                        )}
                        <span>إخفاء المبالغ</span>
                      </span>
                      <span className="inline-flex items-center gap-2 text-xs font-bold text-[#EFCE89]">
                        <span>{privacyMode ? 'مفعّل' : 'متوقف'}</span>
                        <DiwanSwitchVisual checked={privacyMode} onDark />
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid="drawer-motion-toggle"
                    aria-pressed={reducedMotionPref}
                    onClick={toggleReducedMotion}
                    disabled={prefersReducedMotion}
                    className="w-full flex items-center justify-between gap-2 px-3 min-h-[44px] rounded-[10px] text-sm font-medium text-[#DCE9E4] hover:bg-[#21493F] disabled:opacity-65 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFDB91] diwan-pressable"
                  >
                    <span>الحركة والانتقالات</span>
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-[#EFCE89]">
                      <span>{prefersReducedMotion || reducedMotionPref ? 'مخفّضة' : 'ناعمة'}</span>
                      <DiwanSwitchVisual checked={prefersReducedMotion || reducedMotionPref} onDark />
                    </span>
                  </button>
                </div>
              </div>

              <div className="pt-4 mt-4 border-t border-white/15 space-y-2">
                {logoutError && (
                  <div
                    role="alert"
                    data-testid="logout-error-alert"
                    className="p-2 text-xs text-[#FCA5A5] bg-[#3B1518] border border-[#A83828] rounded-[10px] leading-snug"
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
                  className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-[10px] text-sm font-medium text-[#FCA5A5] hover:bg-[#A83828]/30 hover:text-white disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFDB91] diwan-pressable min-h-[44px]"
                >
                  <IconLogout className="w-5 h-5 shrink-0" />
                  <span>{isLoggingOut ? 'جارٍ تسجيل الخروج...' : 'تسجيل الخروج'}</span>
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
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