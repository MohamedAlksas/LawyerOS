'use client';

import React, { useEffect } from 'react';
import './globals.css';
import './appearance.css';
import { appearanceBootstrap } from '@/lib/appearance';

export default function GlobalError({
  error,
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      const digest =
        error instanceof Error && 'digest' in error && typeof error.digest === 'string'
          ? error.digest
          : 'no-digest';
      console.error('Unhandled global error caught by boundary', digest);
    }
  }, [error]);

  return (
    <html lang="ar-EG" dir="rtl" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: appearanceBootstrap }} />
      </head>
      <body className="min-h-screen bg-[#F7F8F5] text-[#182E2A] antialiased flex items-center justify-center p-4">
        <main
          role="main"
          className="w-full max-w-md bg-white rounded-[15px] border border-[#E1E5DF] shadow-xs p-6 text-center space-y-4"
        >
          <h1 className="text-xl font-bold text-[#182E2A]">حدث خطأ غير متوقع في التطبيق</h1>
          <p className="text-sm text-[#586B65] leading-relaxed">
            تعذر إتمام تحميل واجهة النظام. بياناتك المحفوظة آمنة ويمكنك إعادة المحاولة أو العودة إلى الصفحة الرئيسية.
          </p>
          <div className="flex flex-col sm:flex-row gap-2 justify-center">
            <button
              type="button"
              onClick={() => (retry ?? reset ?? (() => window.location.reload()))()}
              className="px-4 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إعادة المحاولة
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a
              href="/"
              className="px-4 py-2.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] inline-flex items-center justify-center"
            >
              العودة للرئيسية
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
