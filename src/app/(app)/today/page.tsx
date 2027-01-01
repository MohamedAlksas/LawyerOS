import React from 'react';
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
  searchParams?: Promise<{ list?: string | string[]; page?: string | string[] }>;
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
  let list: React.ComponentProps<typeof TodayListPage> | undefined;
  try {
    const params = await searchParams;
    const section = params?.list;
    if (typeof section === 'string' && Object.hasOwn(TODAY_LIST_LABELS, section)) {
      const rawPage = Number(params?.page);
      const page = Number.isSafeInteger(rawPage) && rawPage >= 1 && rawPage <= 1_000_000 ? rawPage : 1;
      const data = await listTodaySection(actor, section as TodayList, page);
      list = { section: section as TodayList, page, data };
    } else {
      initialOverview = await getTodayOverview(actor);
    }
  } catch (error) {
    if (error instanceof ProductivityValidationError) {
      initialError = error.message;
    } else {
      console.error('[Today page] Failed to load today overview');
      initialError = 'تعذر تحميل ملخص اليوم من الخادم.';
    }
  }

  if (list) return <TodayListPage {...list} />;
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
