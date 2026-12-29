import React from 'react';
import SecurityClient from './security-client';
import { requireActor } from '@/modules/identity/require-actor';
import { listActiveSessions } from '@/modules/identity/sessions';
import {
  getSessionFreshnessInfo,
  listUserPasskeys,
  serializePasskeySummary,
} from '@/modules/identity/passkeys';
import {
  listRememberedBrowsers,
  serializeRememberedBrowserSummary,
} from '@/modules/identity/remembered-browsers';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';

export const metadata = {
  title: 'الأمان وإدارة الجلسات',
};

export default async function SecuritySettingsPage() {
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'MANAGE_SECURITY' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/settings/security');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div className="p-4 sm:p-6" dir="rtl" lang="ar-EG">
          <div role="alert" className="max-w-4xl mx-auto bg-white p-6 rounded border border-red-200 text-[#A4262C]">
            <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
            <p>لا تمتلك الصلاحيات الكافية لإدارة إعدادات الأمان والجلسات.</p>
          </div>
        </div>
      );
    }
    throw error;
  }

  const [activeSessions, userPasskeys, freshness, activeRememberedBrowsers] = await Promise.all([
    listActiveSessions(actor.id, actor.sessionId),
    listUserPasskeys(actor.id),
    getSessionFreshnessInfo(actor.sessionId, actor.id),
    listRememberedBrowsers(actor.id, actor.rememberedBrowserId ?? undefined),
  ]);
  const sessions = activeSessions.map((s) => ({
    id: s.id,
    ipAddress: s.ipAddress || 'غير معروف',
    userAgent: s.userAgent || 'متصفح غير معروف',
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    isCurrent: s.isCurrent,
  }));
  const passkeys = userPasskeys.map(serializePasskeySummary);
  const rememberedBrowsers = activeRememberedBrowsers.map(serializeRememberedBrowserSummary);

  return (
    <div className="max-w-4xl mx-auto space-y-6" dir="rtl" lang="ar-EG">
      <div>
        <nav aria-label="مسار التنقل" className="text-xs text-[#586B65] mb-1 flex items-center gap-1.5">
          <span>الإعدادات</span>
          <span aria-hidden="true">/</span>
          <span>الأمان</span>
        </nav>
        <h1 className="text-2xl font-bold text-[#182E2A]">الأمان وإدارة الجلسات</h1>
        <p className="text-sm text-[#586B65] mt-1">
          إدارة مفاتيح التحقق الثنائي ومراجعة وإنهاء الجلسات والأجهزة النشطة لمكتب المحاماة.
        </p>
      </div>

      {/* Key by actor.id only so same-user sessionId rotation during step-up preserves one-time recovery codes modal state; prop updates are synced inside SecurityClient. */}
      <SecurityClient
        key={actor.id}
        initialSessions={sessions}
        initialPasskeys={passkeys}
        initialRememberedBrowsers={rememberedBrowsers}
        initialSessionFreshUntil={freshness?.freshUntil?.toISOString() ?? null}
        actor={{
          name: actor.name,
          email: actor.email,
          role: actor.role,
          twoFactorVerified: actor.twoFactorVerified,
        }}
      />
    </div>
  );
}
