'use client';

import React from 'react';
import { IconWarning } from '@/components/stitch-icons';

export default function OfflinePage() {
  return (
    <main
      role="main"
      className="min-h-screen bg-[#F7F8F5] flex items-center justify-center p-4 text-[#182E2A]"
      dir="rtl"
      lang="ar-EG"
    >
      <div
        role="alert"
        data-testid="error-container"
        className="w-full max-w-md bg-white rounded-[15px] shadow-xs border border-[#E1E5DF] p-6 sm:p-8 text-center space-y-6"
      >
        <div
          className="w-14 h-14 mx-auto rounded-[9px] bg-[#FBF3DF] border border-[#EACA88] flex items-center justify-center text-[#805C24]"
          aria-hidden="true"
        >
          <IconWarning className="w-7 h-7" />
        </div>

        <div className="space-y-2">
          <h1 className="text-xl font-bold text-[#182E2A]">
            انقطع الاتصال — غير متصل بالشبكة
          </h1>
          <div
            data-testid="connectivity-banner"
            className="bg-[#FBF3DF] border border-[#EACA88] text-[#805C24] p-2.5 rounded-[9px] text-sm font-semibold"
          >
            انقطع الاتصال بالإنترنت. التعديلات غير محفوظة
          </div>
          <p className="text-sm text-[#586B65] leading-relaxed pt-2">
            أنت تعمل حالياً دون اتصال بالشبكة. حفاظاً على سرية وسلامة بيانات القضايا والموكلين، لا يتم حفظ أي تعديلات محلياً أثناء انقطاع الشبكة.
          </p>
        </div>

        <div className="space-y-2.5">
          <button
            type="button"
            data-testid="error-retry-button"
            onClick={() => window.location.reload()}
            className="w-full py-2.5 px-4 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
          >
            إعادة المحاولة
          </button>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a
            href="/"
            className="w-full py-2.5 px-4 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] border border-[#E1E5DF] font-medium rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px] inline-flex items-center justify-center"
          >
            العودة إلى الصفحة الرئيسية
          </a>
        </div>
      </div>
    </main>
  );
}
