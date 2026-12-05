'use client';

import React, { useEffect } from 'react';
import './globals.css';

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
    <html lang="ar-EG" dir="rtl">
      <body className="min-h-screen bg-[#F4F6F7] text-[#172A35] antialiased flex items-center justify-center p-4">
        <main
          role="main"
          className="w-full max-w-md bg-white rounded-[6px] border border-[#D5DFE3] shadow-xs p-6 text-center space-y-4"
        >
          <h1 className="text-xl font-bold text-[#172A35]">حدث خطأ غير متوقع في التطبيق</h1>
          <p className="text-sm text-[#4D606A] leading-relaxed">
            تعذر إتمام تحميل واجهة النظام. بياناتك المحفوظة آمنة ويمكنك إعادة المحاولة أو العودة إلى الصفحة الرئيسية.
          </p>
          <div className="flex flex-col sm:flex-row gap-2 justify-center">
            <button
              type="button"
              onClick={() => (retry ?? reset ?? (() => window.location.reload()))()}
              className="px-4 py-2.5 bg-[#14566B] hover:bg-[#0F4354] text-white text-sm font-semibold rounded-[6px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#14566B]"
            >
              إعادة المحاولة
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a
              href="/"
              className="px-4 py-2.5 bg-[#F4F6F7] hover:bg-[#E8EEF1] text-[#172A35] text-sm font-semibold rounded-[6px] border border-[#D5DFE3] min-h-[44px] inline-flex items-center justify-center"
            >
              العودة للرئيسية
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
