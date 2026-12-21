'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { LoadingIndicator, ErrorContainer } from './presentation-state';
import {
  IconCalendar,
  IconDeadline,
  IconDocument,
  IconFolder,
  IconSettings,
  IconShield,
  IconToday,
} from './stitch-icons';

export interface DashboardStatusProps {
  actorEmail: string;
  canReadClientData?: boolean;
  canReadDocuments?: boolean;
  canManageSecurity?: boolean;
  canReadOperations?: boolean;
}

async function probeHealthReady(signal: AbortSignal) {
  const res = await fetch('/api/health/ready', {
    headers: { 'Cache-Control': 'no-cache' },
    signal,
  });
  if (!res.ok) {
    throw new Error('فشل الاتصال بخدمة جاهزية النظام');
  }
}

function startHealthProbe(
  abortRef: React.MutableRefObject<AbortController | null>,
  onSuccess: () => void,
  onError: (message: string) => void
) {
  abortRef.current?.abort();
  const controller = new AbortController();
  abortRef.current = controller;

  probeHealthReady(controller.signal)
    .then(() => {
      if (!controller.signal.aborted && abortRef.current === controller) {
        onSuccess();
      }
    })
    .catch(() => {
      if (!controller.signal.aborted && abortRef.current === controller) {
        onError('تعذر تحميل بيانات لوحة المتابعة. يرجى التحقق من الاتصال والمحاولة مجدداً.');
      }
    })
    .finally(() => {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    });

  return controller;
}

export function DashboardStatus({
  actorEmail,
  canReadClientData = false,
  canReadDocuments = false,
  canManageSecurity = false,
  canReadOperations = false,
}: DashboardStatusProps) {
  const [status, setStatus] = useState<'loading' | 'error' | 'settled'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const executeStatusCheck = useCallback(() => {
    setStatus('loading');
    setErrorMessage(null);
    startHealthProbe(
      abortRef,
      () => setStatus('settled'),
      (msg) => {
        setStatus('error');
        setErrorMessage(msg);
      }
    );
  }, []);

  useEffect(() => {
    const controller = startHealthProbe(
      abortRef,
      () => setStatus('settled'),
      (msg) => {
        setStatus('error');
        setErrorMessage(msg);
      }
    );
    const refSnapshot = abortRef;
    return () => {
      controller.abort();
      refSnapshot.current?.abort();
    };
  }, []);

  if (status === 'loading') {
    return (
      <div className="bg-white rounded-[15px] border border-[#E1E5DF] p-12 text-center shadow-xs">
        <LoadingIndicator label="جارٍ التحميل..." />
      </div>
    );
  }

  if (status === 'error') {
    return (
      <ErrorContainer
        title="تعذر تحميل بيانات لوحة المتابعة"
        message={errorMessage || 'تعذر تحميل بيانات لوحة المتابعة. يرجى التحقق من الاتصال والمحاولة مجدداً.'}
        onRetry={executeStatusCheck}
        headingLevel="h2"
      />
    );
  }

  return (
    <div
      data-testid="dashboard-empty-state"
      className="bg-white rounded-[15px] border border-[#E1E5DF] p-8 sm:p-12 text-center shadow-xs space-y-6"
    >
      <div
        className="w-16 h-16 mx-auto rounded-[9px] bg-[#E8F2ED] border border-[#206452]/20 flex items-center justify-center text-[#15594B] select-none"
        aria-hidden="true"
      >
        <IconFolder className="w-8 h-8" />
      </div>

      <div className="max-w-md mx-auto space-y-2">
        <h2 className="text-lg font-bold text-[#182E2A]">
          مساحة عمل المكتب
        </h2>
        <p className="text-sm text-[#586B65] leading-relaxed">
          استخدم قائمة التنقل للوصول إلى أقسام النظام المتاحة لحسابك.
        </p>
      </div>

      <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
        {canReadClientData && (
          <>
            <Link
              href="/today"
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
            >
              <IconToday className="w-4 h-4" />
              <span>أجندة اليوم</span>
            </Link>
            <Link
              href="/agenda"
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
            >
              <IconCalendar className="w-4 h-4 text-[#15594B]" />
              <span>جدول الجلسات والأجندة</span>
            </Link>
            <Link
              href="/matters"
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
            >
              <IconFolder className="w-4 h-4 text-[#15594B]" />
              <span>ملفات القضايا</span>
            </Link>
            <Link
              href="/deadlines"
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
            >
              <IconDeadline className="w-4 h-4 text-[#15594B]" />
              <span>المواعيد القانونية</span>
            </Link>
          </>
        )}
        {canReadDocuments && (
          <Link
            href="/documents"
            data-testid="dashboard-documents-link"
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
          >
            <IconDocument className="w-4 h-4 text-[#15594B]" />
            <span>أرشيف المستندات</span>
          </Link>
        )}
        {canManageSecurity && (
          <Link
            href="/settings/security"
            data-testid="empty-state-security-action"
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px] min-w-[44px]"
          >
            <IconShield className="w-4 h-4 text-[#15594B]" />
            <span>مراجعة إعدادات الأمان</span>
          </Link>
        )}
        {canReadOperations && (
          <Link
            href="/settings/operations"
            data-testid="dashboard-operations-link"
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px] min-w-[44px]"
          >
            <IconSettings className="w-4 h-4 text-[#15594B]" />
            <span>حالة التشغيل والنظام</span>
          </Link>
        )}
      </div>

      <div className="pt-4 border-t border-[#E1E5DF] text-xs text-[#586B65] flex flex-wrap items-center justify-center gap-1 sm:gap-2">
        <span>الحساب التشغيلي:</span>
        <bdi dir="ltr" className="font-mono text-[#182E2A] font-medium">
          {actorEmail}
        </bdi>
        <span aria-hidden="true" className="text-[#E1E5DF]">•</span>
        <span className="text-[#206452] font-medium">النظام متصل وجاهز</span>
      </div>
    </div>
  );
}
