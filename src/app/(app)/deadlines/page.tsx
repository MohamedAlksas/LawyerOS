import React from 'react';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { authorize } from '@/modules/identity/authorize';
import { listDeadlinesPage } from '@/modules/scheduling';
import { getDeadline } from '@/modules/scheduling/deadline-service';
import type {
  DeadlineDTO,
  DeadlineListPageDTO,
  DeadlineTab,
} from '@/modules/scheduling/deadline-types';
import {
  listPickerDeadlineDocuments,
  listPickerProductivityMatters,
  resolvePickerDeadlineDocument,
  resolvePickerProductivityMatter,
} from '@/modules/pickers/picker-service';
import {
  MAX_PICKER_LIMIT,
  type DeadlineDocumentPickerItemDTO,
  type ProductivityMatterPickerItemDTO,
} from '@/modules/pickers/picker-types';
import { readParam } from '@/lib/search-params';
import { sanitizeContextualReturnTo } from '@/lib/sanitize-return-to';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { DeadlinesView } from '@/components/deadlines/deadlines-view';
import { AgendaNavTabs } from '@/components/productivity/agenda-nav-tabs';

export const metadata = {
  title: 'المواعيد القانونية',
};

interface DeadlinesPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function DeadlinesPage({ searchParams }: DeadlinesPageProps) {
  const params = searchParams ? await searchParams : {};
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/deadlines');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded-[9px] border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض المواعيد القانونية.</p>
        </div>
      );
    }
    throw error;
  }

  const reviewId = readParam(params, 'review') || undefined;
  const rawTab = readParam(params, 'tab')?.toUpperCase();
  const initialTab: DeadlineTab =
    rawTab === 'DRAFT' || rawTab === 'CONFIRMED' || rawTab === 'OVERDUE' || rawTab === 'CLOSED'
      ? rawTab
      : 'ALL';
  const rawPage = Number.parseInt(readParam(params, 'page') ?? '1', 10);
  const initialPage = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const canWriteClientData = authorize(actor, 'WRITE_CLIENT_DATA');
  const wantsCreate = !reviewId && canWriteClientData && readParam(params, 'create') === '1';
  const rawMatterId = readParam(params, 'matterId')?.trim() || '';
  const initialMatterId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawMatterId)
    ? rawMatterId
    : undefined;
  const rawReturnTo = readParam(params, 'returnTo');
  const initialReturnTo = rawReturnTo
    ? sanitizeContextualReturnTo(rawReturnTo, '/deadlines', initialMatterId)
    : undefined;

  let initialDeadlines: DeadlineDTO[] = [];
  let initialDeadlinesMeta: Omit<DeadlineListPageDTO, 'items'> | undefined;
  let initialReviewDeadline: DeadlineDTO | null = null;
  let selectableMatters: ProductivityMatterPickerItemDTO[] = [];
  let initialMattersTotal = 0;
  let initialRequestedMatter: ProductivityMatterPickerItemDTO | null = null;
  let initialDocumentsByMatter: Record<string, DeadlineDocumentPickerItemDTO[]> | undefined;
  let initialDocumentsTotalByMatter: Record<string, number> | undefined;
  let documentsLoadError: string | undefined;
  let initialError: string | undefined;

  try {
    const [deadlinesPage, mattersPage] = await Promise.all([
      listDeadlinesPage(actor, { tab: initialTab, page: initialPage, limit: 50 }),
      listPickerProductivityMatters(actor, { page: 1, limit: MAX_PICKER_LIMIT }),
    ]);
    initialDeadlines = deadlinesPage.items;
    initialDeadlinesMeta = {
      total: deadlinesPage.total,
      page: deadlinesPage.page,
      limit: deadlinesPage.limit,
      totalPages: deadlinesPage.totalPages,
      counts: deadlinesPage.counts,
    };
    selectableMatters = [...mattersPage.items];
    initialMattersTotal = mattersPage.total;

    if (initialMatterId) {
      const fromPage = selectableMatters.find((m) => m.id === initialMatterId) ?? null;
      if (fromPage) {
        initialRequestedMatter = fromPage;
      } else {
        const resolved = await resolvePickerProductivityMatter(actor, initialMatterId);
        if (resolved.item) {
          selectableMatters.unshift(resolved.item);
          initialRequestedMatter = resolved.item;
        }
      }
    }

    if (reviewId) {
      const fromPage = deadlinesPage.items.find((d) => d.id === reviewId) ?? null;
      if (fromPage) {
        initialReviewDeadline = fromPage;
      } else {
        initialReviewDeadline = await getDeadline(actor, reviewId).catch(() => null);
      }
    }

    const reviewTarget =
      initialReviewDeadline && initialReviewDeadline.status === 'DRAFT'
        ? initialReviewDeadline
        : undefined;
    if (reviewTarget && canReadDocuments) {
      try {
        const docsRes = await listPickerDeadlineDocuments(actor, {
          matterId: reviewTarget.matterId,
          page: 1,
          limit: MAX_PICKER_LIMIT,
        });
        const docsItems: DeadlineDocumentPickerItemDTO[] = [...docsRes.items];
        if (
          reviewTarget.sourceDocumentId &&
          !docsItems.some((d) => d.id === reviewTarget.sourceDocumentId)
        ) {
          const resolvedDoc = await resolvePickerDeadlineDocument(
            actor,
            reviewTarget.sourceDocumentId,
            reviewTarget.matterId
          );
          if (resolvedDoc.item) {
            docsItems.unshift(resolvedDoc.item);
          }
        }
        initialDocumentsByMatter = {
          [reviewTarget.matterId]: docsItems,
        };
        initialDocumentsTotalByMatter = {
          [reviewTarget.matterId]: docsRes.total,
        };
      } catch {
        initialDocumentsByMatter = undefined;
        initialDocumentsTotalByMatter = undefined;
        documentsLoadError = 'تعذر تحميل مستندات الملف من الخادم.';
      }
    }
  } catch {
    console.error('[Deadlines page] Failed to load deadlines');
    initialError = 'تعذر تحميل المواعيد القانونية من الخادم.';
  }

  return (
    <div className="max-w-5xl mx-auto">
      <AgendaNavTabs activeTab="deadlines" />
      <DeadlinesView
        key={`${actor.id}:${reviewId ?? ''}`}
        actorId={actor.id}
        initialDeadlines={initialDeadlines}
        initialDeadlinesMeta={initialDeadlinesMeta}
        initialTab={initialTab}
        initialReviewDeadline={initialReviewDeadline}
        initialTodayDate={getCairoTodayDateString()}
        selectableMatters={selectableMatters}
        initialMattersTotal={initialMattersTotal}
        initialRequestedMatter={initialRequestedMatter}
        initialRequestedMatterResolved={Boolean(initialMatterId)}
        canReadDocuments={canReadDocuments}
        isReadOnly={!canWriteClientData}
        initialDocumentsByMatter={initialDocumentsByMatter}
        initialDocumentsTotalByMatter={initialDocumentsTotalByMatter}
        documentsLoadError={documentsLoadError}
        initialError={initialError}
        initialReviewDeadlineId={reviewId}
        initialCreateOpen={wantsCreate}
        initialMatterId={initialMatterId}
        initialReturnTo={initialReturnTo}
      />
    </div>
  );
}
