import React from 'react';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getAuthorizedOperationalStatus } from '@/modules/operations';
import { OperationsStatusClient } from '@/components/settings/operations-status-client';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'حالة التشغيل والنظام — LawOffice OS',
};

export default async function OperationsStatusPage() {
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_OPERATIONS' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/settings/operations');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div className="p-4 sm:p-6" dir="rtl" lang="ar-EG">
          <div
            role="alert"
            className="max-w-4xl mx-auto bg-white p-6 rounded-[9px] border border-red-200 text-[#A4262C]"
          >
            <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
            <p className="text-sm">لا تمتلك الصلاحيات الكافية لعرض حالة التشغيل والنظام.</p>
          </div>
        </div>
      );
    }
    throw error;
  }

  const initialStatus = await getAuthorizedOperationalStatus(actor);

  return (
    <div className="max-w-5xl mx-auto space-y-6 min-w-0" dir="rtl" lang="ar-EG">
      <div className="min-w-0">
        <nav aria-label="مسار التنقل" className="text-xs text-[#586B65] mb-1 flex items-center gap-1.5 flex-wrap">
          <span>الإعدادات</span>
          <span aria-hidden="true">/</span>
          <span>حالة التشغيل والنظام</span>
        </nav>
        <h1 className="text-2xl font-bold text-[#182E2A] break-words">حالة التشغيل والنظام</h1>
        <p className="text-sm text-[#586B65] mt-1 break-words">
          مراقبة جاهزية قاعدة البيانات، نبضة عامل الخلفية، النسخ الاحتياطي، وسعة التخزين المسموح بها.
        </p>
      </div>

      <OperationsStatusClient initialStatus={initialStatus} />
    </div>
  );
}