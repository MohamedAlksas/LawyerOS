import React from 'react';
import Link from 'next/link';
import { getPrismaClient } from '@/lib/auth';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { readParam } from '@/lib/search-params';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { assertAuthorized } from '@/modules/identity/authorize';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { buildCourtRollData } from '@/modules/operations/court-roll-data';
import {
  COURT_ROLL_DATE_PRESETS,
  type CourtRollDataDTO,
  type CourtRollDatePreset,
} from '@/modules/operations/court-roll-types';
import {
  ExportNotFoundError,
  ExportRenderError,
  ExportValidationError,
} from '@/modules/operations/export-types';
import { CourtRollWorkspace } from '@/components/productivity/court-roll-workspace';

export const metadata = {
  title: 'طباعة رول الجلسات',
};

interface CourtRollPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function CourtRollPage({ searchParams }: CourtRollPageProps) {
  const params = searchParams ? await searchParams : {};

  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'EXPORT_DATA' });
    assertAuthorized(actor, 'READ_CLIENT_DATA');
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/agenda');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div
          role="alert"
          className="max-w-3xl mx-auto p-6 bg-white rounded-[12px] border border-[#A83828]/40 text-[#6B1910] space-y-3"
        >
          <h1 className="text-xl font-bold">وصول مرفوض</h1>
          <p className="text-sm">لا تمتلك الصلاحيات الكافية لطباعة رول الجلسات.</p>
          <Link
            href="/agenda"
            className="inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-[10px] border border-[#B6C7BF] bg-white text-sm font-semibold text-[#162E2A]"
          >
            العودة إلى الأجندة
          </Link>
        </div>
      );
    }
    throw error;
  }

  const returnTo = sanitizeReturnTo(readParam(params, 'returnTo'), '/agenda');
  const rawPreset = readParam(params, 'preset')?.trim().toUpperCase();
  const preset: CourtRollDatePreset =
    rawPreset && (COURT_ROLL_DATE_PRESETS as readonly string[]).includes(rawPreset)
      ? (rawPreset as CourtRollDatePreset)
      : 'TODAY';
  const rawDateFrom = readParam(params, 'dateFrom')?.trim() || '';
  const rawDateTo = readParam(params, 'dateTo')?.trim() || '';
  const rawCourtId = readParam(params, 'courtId')?.trim() || '';
  const invalidCourtId = Boolean(rawCourtId && !UUID_RE.test(rawCourtId));
  const courtId = rawCourtId && !invalidCourtId ? rawCourtId : '';
  const cairoToday = getCairoTodayDateString();

  const prisma = getPrismaClient();
  let availableCourts: Array<{ id: string; name: string }> = [];
  try {
    availableCourts = await prisma.court.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: 500,
    });
  } catch {
    console.error('[CourtRoll page] Failed to load active courts');
  }

  let initialRoll: CourtRollDataDTO | null = null;
  let initialError: string | undefined;
  let initialErrorCode: string | undefined;

  if (invalidCourtId) {
    initialError = 'معرف المحكمة المحدد في الرابط غير صالح.';
    initialErrorCode = 'VALIDATION_ERROR';
  } else {
    try {
      initialRoll = await buildCourtRollData(
        actor,
        {
          preset,
          ...(preset === 'CUSTOM' ? { dateFrom: rawDateFrom, dateTo: rawDateTo } : {}),
          ...(courtId ? { courtId } : {}),
        },
        { prisma }
      );
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return (
          <div
            role="alert"
            className="max-w-3xl mx-auto p-6 bg-white rounded-[12px] border border-[#A83828]/40 text-[#6B1910] space-y-3"
          >
            <h1 className="text-xl font-bold">وصول مرفوض</h1>
            <p className="text-sm">لا تمتلك الصلاحيات الكافية لطباعة رول الجلسات.</p>
            <Link
              href={returnTo}
              className="inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-[10px] border border-[#B6C7BF] bg-white text-sm font-semibold text-[#162E2A]"
            >
              العودة إلى الأجندة
            </Link>
          </div>
        );
      }
      if (error instanceof ExportValidationError) {
        initialError = error.message;
        initialErrorCode = error.code;
      } else if (error instanceof ExportNotFoundError) {
        initialError = error.message;
        initialErrorCode = error.code;
      } else if (error instanceof ExportRenderError) {
        initialError = error.message;
        initialErrorCode = error.code;
      } else {
        console.error('[CourtRoll page] Failed to load court roll');
        initialError = 'تعذر تحميل بيانات رول الجلسات من الخادم.';
        initialErrorCode = 'INTERNAL_ERROR';
      }
    }
  }

  return (
    <CourtRollWorkspace
      key={`${actor.sessionId}:${preset}:${rawDateFrom}:${rawDateTo}:${courtId}:${returnTo}`}
      initialRoll={initialRoll}
      initialError={initialError}
      initialErrorCode={initialErrorCode}
      initialFilters={{
        preset,
        dateFrom: rawDateFrom || initialRoll?.filters.dateFrom || cairoToday,
        dateTo: rawDateTo || initialRoll?.filters.dateTo || cairoToday,
        courtId,
      }}
      initialCourts={availableCourts}
      returnTo={returnTo}
      cairoToday={cairoToday}
    />
  );
}