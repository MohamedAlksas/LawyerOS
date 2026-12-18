import React from 'react';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError } from '@/modules/identity/types';
import { DashboardStatus } from '@/components/dashboard-status';
import { authorize } from '@/modules/identity/authorize';

export default async function HomePage() {
  let actor;
  try {
    actor = await requireActor();
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error);
    }
    throw error;
  }

  const now = new Date();
  // Format current Cairo time in Egyptian Arabic
  const todayFormatted = new Intl.DateTimeFormat('ar-EG', {
    timeZone: 'Africa/Cairo',
    calendar: 'gregory',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);

  const canReadClientData = authorize(actor, 'READ_CLIENT_DATA');
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const canManageSecurity = authorize(actor, 'MANAGE_SECURITY');
  const canReadOperations = authorize(actor, 'READ_OPERATIONS');

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Dashboard Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#E1E5DF]">
        <div>
          <h1 className="text-2xl font-bold text-[#182E2A] tracking-tight">
            مكتب المحامي — لوحة المتابعة
          </h1>
          <p className="text-sm text-[#586B65] mt-1 break-words">
            أهلاً بك، <span className="font-semibold text-[#182E2A] break-words">{actor.name}</span>
          </p>
        </div>
        <div className="text-xs font-medium text-[#586B65] bg-white border border-[#E1E5DF] px-3 py-1.5 rounded-[9px] self-start sm:self-auto shadow-xs">
          <time dateTime={now.toISOString()}>
            <bdi dir="rtl">{todayFormatted}</bdi>
          </time>
        </div>
      </div>

      <DashboardStatus
        actorEmail={actor.email}
        canReadClientData={canReadClientData}
        canReadDocuments={canReadDocuments}
        canManageSecurity={canManageSecurity}
        canReadOperations={canReadOperations}
      />
    </div>
  );
}
