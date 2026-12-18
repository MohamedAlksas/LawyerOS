'use client';

import React from 'react';

export function SkipLink() {
  return (
    <a
      href="#main-content"
      data-testid="skip-to-content"
      onClick={() => {
        const main = document.getElementById('main-content');
        if (main) {
          main.focus({ preventScroll: false });
          requestAnimationFrame(() => main.focus({ preventScroll: false }));
        }
      }}
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:start-2 focus:z-50 focus:px-4 focus:py-2 focus:bg-[#15594B] focus:text-white focus:rounded-[9px] focus:shadow-md focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2 min-h-[44px] inline-flex items-center text-sm font-medium"
    >
      تجاوز إلى المحتوى الرئيسي
    </a>
  );
}
