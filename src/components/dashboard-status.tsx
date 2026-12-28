import React from 'react';
import Link from 'next/link';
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

const LINK_FOCUS_CLASS =
  'focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2';

export function DashboardStatus({
  actorEmail,
  canReadClientData = false,
  canReadDocuments = false,
  canManageSecurity = false,
  canReadOperations = false,
}: DashboardStatusProps) {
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
              className={`inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] ${LINK_FOCUS_CLASS}`}
            >
              <IconToday className="w-4 h-4" />
              <span>أجندة اليوم</span>
            </Link>
            <Link
              href="/agenda"
              className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] ${LINK_FOCUS_CLASS}`}
            >
              <IconCalendar className="w-4 h-4 text-[#15594B]" />
              <span>جدول الجلسات والأجندة</span>
            </Link>
            <Link
              href="/matters"
              className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] ${LINK_FOCUS_CLASS}`}
            >
              <IconFolder className="w-4 h-4 text-[#15594B]" />
              <span>ملفات القضايا</span>
            </Link>
            <Link
              href="/deadlines"
              className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] ${LINK_FOCUS_CLASS}`}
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
            className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] ${LINK_FOCUS_CLASS}`}
          >
            <IconDocument className="w-4 h-4 text-[#15594B]" />
            <span>أرشيف المستندات</span>
          </Link>
        )}
        {canManageSecurity && (
          <Link
            href="/settings/security"
            data-testid="empty-state-security-action"
            className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] min-w-[44px] ${LINK_FOCUS_CLASS}`}
          >
            <IconShield className="w-4 h-4 text-[#15594B]" />
            <span>مراجعة إعدادات الأمان</span>
          </Link>
        )}
        {canReadOperations && (
          <Link
            href="/settings/operations"
            data-testid="dashboard-operations-link"
            className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] font-medium text-sm rounded-[9px] shadow-xs transition-colors min-h-[44px] min-w-[44px] ${LINK_FOCUS_CLASS}`}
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
        <span className="text-[#586B65] font-medium">
          {canReadOperations || canManageSecurity ? 'مساحة الصيانة المصرّح بها' : 'بيانات الحساب التشغيلي'}
        </span>
      </div>
    </div>
  );
}
