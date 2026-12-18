'use client';

import React, { useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';

export function SessionExpiredAlert() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [dismissed, setDismissed] = useState(false);
  const isPublicAuthRoute = pathname.startsWith('/login') || pathname.startsWith('/verify');
  const isExpired = isPublicAuthRoute && searchParams.get('error') === 'session_expired';
  const [prevIsExpired, setPrevIsExpired] = useState(isExpired);

  if (prevIsExpired !== isExpired) {
    setPrevIsExpired(isExpired);
    if (!isExpired) {
      setDismissed(false);
    }
  }

  if (!isExpired || dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.get('error') === 'session_expired') {
        url.searchParams.delete('error');
        const nextUrl = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '') + url.hash;
        window.history.replaceState(window.history.state, '', nextUrl);
      }
      const focusTarget =
        document.querySelector<HTMLElement>('main input, main button, main [tabindex="-1"]') ??
        document.querySelector<HTMLElement>('main');
      focusTarget?.focus();
    }
  };

  return (
    <div
      role="alert"
      data-testid="session-expired-alert"
      style={{ top: 'calc(max(var(--shell-top-height, 0px), var(--connectivity-banner-height, 0px)) + 1rem)' }}
      className="fixed inset-x-4 max-w-md mx-auto z-50 p-3.5 bg-[#FBF3DF] border border-[#EACA88] text-[#805C24] rounded-[9px] shadow-md flex items-center justify-between gap-2 text-sm font-semibold"
    >
      <span>انتهت الجلسة. يرجى تسجيل الدخول مرة أخرى.</span>
      <button
        type="button"
        data-testid="session-expired-dismiss-button"
        onClick={handleDismiss}
        aria-label="إغلاق التنبيه"
        className="text-[#805C24] hover:text-[#182E2A] p-1 rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#805C24] min-h-[44px] min-w-[44px] flex items-center justify-center shrink-0"
      >
        <svg aria-hidden="true" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}
