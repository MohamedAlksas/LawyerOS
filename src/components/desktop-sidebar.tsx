'use client';

import React, { useState } from 'react';
import type { UserRole } from '@/modules/identity/types';
import { GuardedLink as Link, useCanLeavePage } from './navigation-guard';
import { usePathname } from 'next/navigation';
import { signOutAndReset } from '@/lib/auth-client';
import {
  getRoleDisplayLabel,
  getSidebarDestinations,
  isDestinationActive,
  type DiwanNavIconKey,
} from '@/lib/diwan-navigation';
import { ConfirmModal } from './confirm-modal';
import { DiwanMark } from './diwan-artwork';
import { useSlidingIndicator } from './diwan-motion';
import {
  IconCalendar,
  IconChart,
  IconDashboard,
  IconDocument,
  IconFolder,
  IconLogout,
  IconSettings,
  IconUsers,
  IconWallet,
} from './stitch-icons';

function renderNavIcon(icon: DiwanNavIconKey, className: string) {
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

export interface DesktopSidebarUser {
  name?: string;
  email?: string;
  role?: UserRole;
}

export function DesktopSidebar({
  userRole,
  user,
}: {
  userRole?: UserRole;
  user?: DesktopSidebarUser | null;
}) {
  const pathname = usePathname();
  const canLeavePage = useCanLeavePage();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);

  const resolvedRole = user?.role ?? userRole;
  const destinations = getSidebarDestinations(resolvedRole);
  const activeDest = destinations.find((d) => isDestinationActive(pathname, d)) ?? null;
  const slidingRef = useSlidingIndicator(activeDest?.id ?? null);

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

  const displayName = user?.name?.trim() || (resolvedRole === 'MAINTAINER' ? 'مسؤول التشغيل' : 'الأستاذ المحامي');
  const displayInitial = displayName.charAt(0) || 'م';
  const roleLabel = getRoleDisplayLabel(resolvedRole);

  return (
    <aside
      data-testid="desktop-sidebar"
      className="hidden min-[1031px]:flex flex-col justify-between w-[var(--diwan-rail-w)] shrink-0 fixed top-0 start-0 bottom-0 overflow-y-auto overflow-x-hidden bg-[#102F2B] text-[#DCE9E4] px-[11px] min-[1231px]:px-4 pb-3.5 select-none z-30"
    >
      <div className="min-w-0">
        <Link
          href="/"
          className="flex items-center gap-3 mt-[26px] mb-8 mx-2 min-[1231px]:mx-3 min-w-0 rounded-[10px] text-white focus-visible:outline-[3px] focus-visible:outline-[#FFDB91] focus-visible:outline-offset-2"
        >
          <DiwanMark className="w-[38px] h-[42px] min-[1231px]:w-[42px] min-[1231px]:h-[46px] shrink-0 text-[#EFCE89]" />
          <div className="min-w-0 flex-1">
            <div className="text-[1.6rem] min-[1231px]:text-[1.76rem] font-bold text-white leading-[1.2] whitespace-normal break-words">
              ديوان
            </div>
            <div className="text-[11.5px] text-[#BFD3CA] leading-snug mt-0.5 whitespace-normal break-words">
              لإدارة مكتب المحاماة
            </div>
          </div>
        </Link>

        <nav aria-label="التنقل الرئيسي" data-testid="desktop-nav" className="grid gap-[7px] min-w-0">
          {destinations.map((dest) => {
            const active = activeDest?.id === dest.id;
            return (
              <React.Fragment key={dest.id}>
                {dest.dividerBefore && (
                  <hr className="border-0 border-b border-white/15 w-[90%] mx-auto my-2.5" aria-hidden="true" />
                )}
                <Link
                  href={dest.href}
                  data-testid={dest.testId}
                  aria-current={active ? 'page' : undefined}
                  className={`relative isolate flex items-center justify-start gap-3 min-[1231px]:gap-[15px] px-3 py-2 min-h-[49px] min-w-0 rounded-[10px] text-[0.94rem] min-[1231px]:text-[0.97rem] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#FFDB91] focus-visible:outline-offset-2 ${
                    active
                      ? 'text-white font-bold'
                      : 'text-[#DCE9E4] hover:bg-[#21493F] hover:text-white font-medium'
                  }`}
                >
                  {active && (
                    <span
                      ref={slidingRef}
                      aria-hidden="true"
                      className="absolute inset-0 -z-10 rounded-[10px] bg-[#28564C] pointer-events-none"
                    />
                  )}
                  {renderNavIcon(
                    dest.icon,
                    `w-[21px] h-[21px] shrink-0 ${active ? 'text-[#FFDB91]' : 'text-[#A3BFB5]'}`
                  )}
                  <span className="min-w-0 whitespace-normal leading-snug break-words">{dest.label}</span>
                </Link>
              </React.Fragment>
            );
          })}
        </nav>
      </div>

      <div className="mt-auto pt-6 space-y-2.5 min-w-0">
        {logoutError && (
          <div
            role="alert"
            data-testid="logout-error-alert"
            className="p-2 text-xs text-[#FCA5A5] bg-[#3B1518] border border-[#A83828] rounded-[10px] leading-snug break-words"
          >
            {logoutError}
          </div>
        )}

        <div className="border-t border-white/15 pt-3.5 flex items-center gap-2.5 px-1 min-w-0 text-white">
          <span
            aria-hidden="true"
            className="w-10 h-10 rounded-full bg-[#E9D3A6] text-[#163C32] font-bold text-sm inline-grid place-items-center shrink-0"
          >
            {displayInitial}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[0.9rem] font-semibold text-white whitespace-normal break-words leading-snug">
              {displayName}
            </div>
            <div className="text-[11.5px] text-[#B6CAC2] whitespace-normal break-words leading-snug">
              {roleLabel}
            </div>
          </div>
        </div>

        <button
          type="button"
          data-testid="nav-button-logout"
          onClick={handleLogout}
          disabled={isLoggingOut}
          aria-busy={isLoggingOut}
          className="w-full flex items-center justify-start gap-3 px-3 py-2 min-h-[44px] min-w-0 rounded-[10px] text-[0.86rem] font-medium text-[#BCD1C9] hover:bg-[#A83828]/30 hover:text-white disabled:opacity-50 diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#FFDB91] focus-visible:outline-offset-2"
        >
          <IconLogout className="w-[19px] h-[19px] shrink-0" />
          <span className="min-w-0 whitespace-normal leading-snug break-words text-start">{isLoggingOut ? 'جارٍ تسجيل الخروج...' : 'تسجيل الخروج'}</span>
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