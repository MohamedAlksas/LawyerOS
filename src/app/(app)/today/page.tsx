import React from 'react';
import { addCairoDays, getCairoTodayDateString, validateStrictCalendarDate } from '@/lib/cairo-date';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getTodayOverview, ProductivityValidationError } from '@/modules/productivity';
import type { TodayOverviewDTO } from '@/modules/productivity/productivity-types';
import { TodayView } from '@/components/productivity/today-view';
import { TodayListPage } from '@/components/productivity/today-list';
import { TODAY_LIST_LABELS, type TodayList } from '@/modules/productivity/productivity-types';
import { listTodaySection } from '@/modules/productivity/today-sections';

export const metadata = {
  title: 'أجندة اليوم',
};

export default async function TodayPage({ searchParams }: {
  searchParams?: Promise<{ list?: string | string[]; page?: string | string[]; date?: string | string[] }>;
}) {
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/today');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded-[15px] border border-[#A4262C]/30 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض صفحة اليوم.</p>
        </div>
      );
    }
    throw error;
  }

  let initialOverview: TodayOverviewDTO | null = null;
  let initialError: string | undefined;
  const params = await searchParams;
  if (typeof params?.list === 'string' && Object.hasOwn(TODAY_LIST_LABELS, params.list)) {
    const section = params.list as TodayList;
    const rawPage = Number(params.page);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 && rawPage <= 1_000_000 ? rawPage : 1;
    const now = new Date();
    const today = getCairoTodayDateString(now);
    const date = params.date ?? (section === 'tomorrow' ? addCairoDays(today, 1) : today);
    if (typeof date !== 'string' || !validateStrictCalendarDate(date) || (section === 'court-day' && !params.date)) {
      return <p role="alert">تاريخ القائمة غير صالح. <a className="underline" href="/agenda">فتح الأجندة</a></p>;
    }
    let data;
    try {
      data = await listTodaySection(actor, section, page, now, date);
    } catch (error) {
      if (error instanceof AuthenticationError || error instanceof AuthorizationError) throw error;
      console.error('[Today page] Failed to load daily list');
      return (
        <div dir="rtl" role="alert" className="mx-auto max-w-4xl p-4 rounded-xl bg-white text-[#182E2A]">
          <p>تعذّر تحميل قائمة {TODAY_LIST_LABELS[section]}، صفحة {page.toLocaleString('ar-EG')}.</p>
          <a className="inline-flex items-center min-h-[44px] underline" href={`/today?list=${section}&date=${date}&page=${page}`}>
            إعادة المحاولة
          </a>
        </div>
      );
    }
    return <TodayListPage section={section} page={page} data={data} />;
  }
  try {
    initialOverview = await getTodayOverview(actor);
  } catch (error) {
    if (error instanceof ProductivityValidationError) {
      initialError = error.message;
    } else {
      console.error('[Today page] Failed to load today overview');
      initialError = 'تعذر تحميل ملخص اليوم من الخادم.';
    }
  }

  const initialServerNowIso = initialOverview?.generatedAtIso ?? new Date().toISOString();

  return (
    <TodayView
      key={actor.sessionId}
      initialOverview={initialOverview}
      initialError={initialError}
      initialServerNowIso={initialServerNowIso}
    />
  );
}
