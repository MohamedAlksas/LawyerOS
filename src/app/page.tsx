import React from 'react';
import { headers } from 'next/headers';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError } from '@/modules/identity/types';
import { authorize } from '@/modules/identity/authorize';
import { getHomeOverview } from '@/modules/productivity/home-overview-service';
import type { HomeOverviewDTO } from '@/modules/productivity/productivity-types';
import {
  HOME_SSR_FAULT_HEADER,
  isHomeOverviewSsrFaultSeamEnabled,
  shouldSimulateHomeOverviewSsrFailure,
} from '@/lib/home-ssr-fault-seam';
import { DashboardStatus } from '@/components/dashboard-status';
import { DiwanHomeView } from '@/components/home/diwan-home-view';

function getCairoHour(now: Date): number {
  const raw = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    hour12: false,
    numberingSystem: 'latn',
    hour: '2-digit',
  }).format(now);
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed % 24 : 9;
}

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
  const canReadClientData = authorize(actor, 'READ_CLIENT_DATA');
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const canManageSecurity = authorize(actor, 'MANAGE_SECURITY');
  const canReadOperations = authorize(actor, 'READ_OPERATIONS');

  if (canReadClientData) {
    let initialOverview: HomeOverviewDTO | null = null;
    let initialError: string | undefined;
    try {
      if (isHomeOverviewSsrFaultSeamEnabled(process.env)) {
        const faultHeader = (await headers()).get(HOME_SSR_FAULT_HEADER);
        if (shouldSimulateHomeOverviewSsrFailure(process.env, faultHeader)) {
          throw new Error('Simulated home overview SSR failure');
        }
      }
      initialOverview = await getHomeOverview(actor);
    } catch {
      console.error('[Home page] Failed to load home overview');
      initialError = 'تعذر تحميل بيانات لوحة المكتب من الخادم.';
    }

    return (
      <DiwanHomeView
        key={actor.sessionId}
        actorName={actor.name}
        initialOverview={initialOverview}
        initialError={initialError}
        initialCairoHour={getCairoHour(now)}
      />
    );
  }

  const todayFormatted = new Intl.DateTimeFormat('ar-EG', {
    timeZone: 'Africa/Cairo',
    calendar: 'gregory',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#DFE6DF]">
        <div>
          <h1 className="text-2xl font-bold text-[#162E2A] tracking-tight">
            ديوان — لوحة التشغيل
          </h1>
          <p className="text-sm text-[#586E68] mt-1 break-words">
            أهلاً بك، <span className="font-semibold text-[#162E2A] break-words">{actor.name}</span>
          </p>
        </div>
        <div className="text-xs font-medium text-[#586E68] bg-white border border-[#DFE6DF] px-3 py-1.5 rounded-[10px] self-start sm:self-auto">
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