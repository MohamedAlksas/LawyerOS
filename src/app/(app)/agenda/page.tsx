import React, { Suspense } from 'react';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { listAgenda, ProductivityValidationError } from '@/modules/productivity';
import type { AgendaDTO, AgendaItemType, AgendaView as AgendaViewMode } from '@/modules/productivity/productivity-types';
import { getCairoTodayDateString, validateStrictCalendarDate } from '@/lib/cairo-date';
import { readParam } from '@/lib/search-params';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { AgendaView } from '@/components/productivity/agenda-view';

export const metadata = {
  title: 'الأجندة — LawOffice OS',
};

interface AgendaPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

const VALID_VIEWS: readonly AgendaViewMode[] = ['list', 'day', 'week', 'month', 'today'];
const VALID_TYPES: readonly AgendaItemType[] = ['HEARING', 'DEADLINE', 'TASK'];

export default async function AgendaPage({ searchParams }: AgendaPageProps) {
  const params = searchParams ? await searchParams : {};
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/agenda');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded-[9px] border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض الأجندة.</p>
        </div>
      );
    }
    throw error;
  }

  const rawCourtMode = readParam(params, 'court');
  const initialCourtMode = rawCourtMode === '1';
  const rawReturnTo = readParam(params, 'returnTo');
  const initialCourtReturnTo =
    initialCourtMode && rawReturnTo ? sanitizeReturnTo(rawReturnTo, '/agenda?view=day') : undefined;
  const rawView = readParam(params, 'view');
  const view: AgendaViewMode =
    rawView && (VALID_VIEWS as readonly string[]).includes(rawView)
      ? (rawView as AgendaViewMode)
      : initialCourtMode
        ? 'day'
        : 'list';
  const rawAnchorDate = readParam(params, 'anchorDate');
  const anchorDate =
    rawAnchorDate && validateStrictCalendarDate(rawAnchorDate)
      ? rawAnchorDate
      : getCairoTodayDateString();
  const rawSelectedDate = readParam(params, 'selectedDate');
  const selectedDate =
    view === 'month' &&
    rawSelectedDate &&
    validateStrictCalendarDate(rawSelectedDate) &&
    rawSelectedDate.slice(0, 7) === anchorDate.slice(0, 7)
      ? rawSelectedDate
      : undefined;
  const rawCourtId = readParam(params, 'courtId')?.trim() || '';
  const courtId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawCourtId)
    ? rawCourtId
    : '';
  const rawType = readParam(params, 'type') || readParam(params, 'types') || '';
  const itemType: 'ALL' | AgendaItemType =
    rawType && (VALID_TYPES as readonly string[]).includes(rawType)
      ? (rawType as AgendaItemType)
      : 'ALL';
  const includeCompleted = readParam(params, 'includeCompleted') === 'true';

  let initialAgenda: AgendaDTO | null = null;
  let initialError: string | undefined;
  try {
    initialAgenda = await listAgenda(actor, {
      view: initialCourtMode ? 'day' : view,
      anchorDate,
      ...(courtId ? { courtId } : {}),
      ...(initialCourtMode
        ? { types: ['HEARING'] }
        : itemType !== 'ALL'
          ? { types: [itemType] }
          : {}),
      includeCompleted,
    });
  } catch (error) {
    if (error instanceof ProductivityValidationError) {
      initialError = error.message;
    } else {
      console.error('[Agenda page] Failed to load agenda');
      initialError = 'تعذر تحميل بيانات الأجندة من الخادم.';
    }
  }

  return (
    <Suspense fallback={<div className="p-6 text-sm text-[#586E68]">جارٍ تحميل الأجندة...</div>}>
      <AgendaView
        key={`${actor.sessionId}:${initialCourtMode ? '1' : '0'}:${view}:${anchorDate}:${selectedDate ?? ''}:${courtId ?? ''}:${itemType ?? ''}:${includeCompleted ? '1' : '0'}:${initialCourtReturnTo ?? ''}`}
        initialAgenda={initialAgenda}
        initialError={initialError}
        initialGeneratedAtIso={new Date().toISOString()}
        initialFilters={{
          view,
          anchorDate,
          selectedDate,
          courtId,
          itemType,
          includeCompleted,
        }}
        initialCourtMode={initialCourtMode}
        initialCourtReturnTo={initialCourtReturnTo}
      />
    </Suspense>
  );
}
