'use client';

import React from 'react';
import type { UserRole } from '@/modules/identity/types';
import { GuardedLink as Link } from './navigation-guard';

interface UserInfo {
  name?: string;
  email?: string;
  role?: UserRole;
}

export function UserIdentityBadge({ user }: { user?: UserInfo | null }) {
  const name = user?.name || 'الأستاذ المحامي';
  const email = user?.email || '';
  const initial = name.trim().charAt(0) || 'م';
  const isOwner = user?.role === 'OWNER';
  const isMaintainer = user?.role === 'MAINTAINER';

  const content = (
    <>
      <span
        className="w-7 h-7 rounded-[9px] bg-[#EACA88] text-[#203D34] lg:bg-[#15594B] lg:text-white flex items-center justify-center font-bold text-xs shrink-0 select-none"
        aria-hidden="true"
      >
        {initial}
      </span>
      <div className="hidden sm:flex flex-col text-right justify-center min-w-0 flex-1">
        <span className="text-xs font-semibold text-white lg:text-[#182E2A] leading-tight truncate block">
          {name}
        </span>
        {email ? (
          <bdi dir="ltr" className="text-[11px] text-[#A2BDB2] lg:text-[#586B65] font-mono leading-tight truncate block">
            {email}
          </bdi>
        ) : (
          <span className="text-[11px] text-[#A2BDB2] lg:text-[#586B65] leading-tight truncate block">
            {isOwner ? 'إدارة الحساب' : isMaintainer ? 'صيانة النظام' : 'جارٍ التحقق...'}
          </span>
        )}
      </div>
    </>
  );

  if (!isOwner) {
    return (
      <div
        data-testid="user-identity-badge"
        className="flex items-center gap-2 sm:gap-2.5 px-2 sm:px-3 py-1.5 rounded-[9px] border border-[#25554B] bg-[#174C41]/70 text-white lg:border-[#E1E5DF] lg:bg-[#F7F8F5] lg:text-[#182E2A] min-h-[44px] max-w-[130px] sm:max-w-[210px] md:max-w-[270px] shrink"
      >
        {content}
      </div>
    );
  }

  return (
    <Link
      href="/settings/security"
      data-testid="user-identity-badge"
      aria-label="حساب المستخدم"
      className="flex items-center gap-2 sm:gap-2.5 px-2 sm:px-3 py-1.5 rounded-[9px] border border-[#25554B] bg-[#174C41]/70 hover:bg-[#25554B] text-white lg:border-[#E1E5DF] lg:bg-[#F7F8F5] lg:hover:bg-[#E8F2ED] lg:text-[#182E2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE6B1] lg:focus-visible:ring-[#15594B] min-h-[44px] max-w-[130px] sm:max-w-[210px] md:max-w-[270px] shrink"
    >
      {content}
    </Link>
  );
}
