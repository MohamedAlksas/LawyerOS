import React from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { authorize } from '@/modules/identity/authorize';
import { getMatter } from '@/modules/matters/matter-service';
import { getMatterDetailExtras, type MatterDetailExtrasDTO } from '@/modules/matters';
import { MatterValidationError, NotFoundError } from '@/modules/matters/matter-types';
import { readParam } from '@/lib/search-params';
import { MatterDetailClient } from '@/components/matters/matter-detail-client';
import { EmptyStateContainer } from '@/components/presentation-state';
import { listDocuments } from '@/modules/documents/document-service';
import { toScannerUiConfig } from '@/modules/documents/scanner-types';
import { resolveScannerRuntimePolicy } from '@/modules/scanner/release-guard';
import { listTasksPage, ProductivityValidationError } from '@/modules/productivity';
import type { TaskItemDTO, TaskListPageDTO } from '@/modules/productivity/productivity-types';
import { listDeadlinesPage } from '@/modules/scheduling';
import type { DeadlineDTO, DeadlineListPageDTO, LinkableDocumentSummary } from '@/modules/scheduling/deadline-types';
import { getMatterFinanceSummary } from '@/modules/finance/finance-service';
import type { MatterFinanceSummaryDTO } from '@/modules/finance/finance-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';

interface MatterDetailPageProps {
  params: Promise<{
    id: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export const metadata = { title: 'ملف القضية' };

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const VALID_MATTER_TABS = new Set([
  'overview',
  'parties',
  'proceedings',
  'hearings',
  'documents',
  'authorizations',
  'tasksDeadlines',
  'finance',
  'activity',
  'summary',
]);

export default async function MatterDetailPage({ params, searchParams }: MatterDetailPageProps) {
  const { id } = await params;
  const sp = searchParams ? await searchParams : {};
  const rawTab = readParam(sp, 'tab');
  const initialTab = rawTab && VALID_MATTER_TABS.has(rawTab) ? rawTab : undefined;
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, UUID_REGEX.test(id) ? `/matters/${id}` : undefined);
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض هذا الملف.</p>
        </div>
      );
    }
    throw error;
  }

  if (!UUID_REGEX.test(id)) {
    notFound();
  }

  let matter;
  try {
    matter = await getMatter(id, actor, true);
  } catch (error) {
    if (error instanceof MatterValidationError) {
      notFound();
    }
    if (error instanceof NotFoundError) {
      return (
        <div className="max-w-3xl mx-auto py-12">
          <EmptyStateContainer
            icon=""
            headingLevel="h1"
            title="ملف القضية غير موجود"
            description="لم يتم العثور على الملف المطلوب. قد يكون المعرف غير صحيح أو تم نقله."
            action={
              <Link
                href="/matters"
                className="px-4 py-2 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] min-h-[44px] flex items-center justify-center"
              >
                العودة لدليل ملفات القضايا
              </Link>
            }
          />
        </div>
      );
    }
    throw error;
  }

  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const canWriteDocuments = authorize(actor, 'WRITE_DOCUMENTS');
  const scannerUiConfig = toScannerUiConfig(resolveScannerRuntimePolicy());
  const canReadFinance = authorize(actor, 'READ_FINANCE');
  const canWriteFinance = authorize(actor, 'WRITE_FINANCE');
  const canWriteClientData = authorize(actor, 'WRITE_CLIENT_DATA');
  const [tasksResult, deadlinesResult, docsResult, financeResult, extrasResult] = await Promise.allSettled([
    listTasksPage(actor, { matterId: id, filterMode: 'ALL', page: 1, limit: 50 }),
    listDeadlinesPage(actor, { matterId: id, tab: 'ALL', page: 1, limit: 50 }),
    canReadDocuments
      ? listDocuments(actor, { matterId: id, limit: 100 })
      : Promise.resolve(null),
    canReadFinance ? getMatterFinanceSummary(actor, id) : Promise.resolve(null),
    getMatterDetailExtras(actor, id),
  ]);

  const initialTasks = tasksResult.status === 'fulfilled' ? tasksResult.value.items : ([] as TaskItemDTO[]);
  const initialTasksMeta: Omit<TaskListPageDTO, 'items'> | undefined =
    tasksResult.status === 'fulfilled'
      ? {
          total: tasksResult.value.total,
          page: tasksResult.value.page,
          limit: tasksResult.value.limit,
          totalPages: tasksResult.value.totalPages,
          counts: tasksResult.value.counts,
        }
      : undefined;
  const initialDeadlines = deadlinesResult.status === 'fulfilled' ? deadlinesResult.value.items : ([] as DeadlineDTO[]);
  const initialDeadlinesMeta: Omit<DeadlineListPageDTO, 'items'> | undefined =
    deadlinesResult.status === 'fulfilled'
      ? {
          total: deadlinesResult.value.total,
          page: deadlinesResult.value.page,
          limit: deadlinesResult.value.limit,
          totalPages: deadlinesResult.value.totalPages,
          counts: deadlinesResult.value.counts,
        }
      : undefined;
  const initialDocuments: LinkableDocumentSummary[] | undefined =
    canReadDocuments && docsResult.status === 'fulfilled' && docsResult.value
      ? docsResult.value.documents
          .filter((d) => !d.archivedAt && d.currentVersionId && d.currentVersion?.isReady)
          .map((d) => ({
            id: d.id,
            title: d.title,
            documentType: d.documentType,
            currentVersionId: d.currentVersionId,
            scanStatus: d.currentVersion!.scanStatus,
            scanStatusLabel: d.currentVersion!.scanStatusLabel,
            proceedingId: d.proceedingId,
            hearingId: d.hearingId,
          }))
      : undefined;
  const documentsError =
    canReadDocuments && docsResult.status === 'rejected'
      ? 'تعذر تحميل مستندات القضية من الخادم.'
      : undefined;
  const tasksError =
    tasksResult.status === 'rejected'
      ? tasksResult.reason instanceof ProductivityValidationError
        ? tasksResult.reason.message
        : 'تعذر تحميل قائمة المهام من الخادم.'
      : undefined;
  const deadlinesError =
    deadlinesResult.status === 'rejected'
      ? 'تعذر تحميل المواعيد القانونية من الخادم.'
      : undefined;
  const initialFinanceSummary: MatterFinanceSummaryDTO | undefined =
    canReadFinance && financeResult.status === 'fulfilled' && financeResult.value
      ? financeResult.value
      : undefined;
  const financeError =
    canReadFinance && financeResult.status === 'rejected'
      ? 'تعذر تحميل البيانات المالية للملف من الخادم.'
      : undefined;
  const initialExtras: MatterDetailExtrasDTO | undefined =
    extrasResult.status === 'fulfilled' ? extrasResult.value : undefined;
  const extrasError =
    extrasResult.status === 'rejected'
      ? 'تعذر تحميل ملخص الجلسات وسجل النشاط من الخادم.'
      : undefined;

  return (
    <div className="py-2">
      <MatterDetailClient
        key={`${actor.id}:${matter.id}`}
        ownerId={actor.id}
        initialMatter={matter}
        initialTodayDate={getCairoTodayDateString()}
        initialTasks={initialTasks}
        initialTasksMeta={initialTasksMeta}
        initialDeadlines={initialDeadlines}
        initialDeadlinesMeta={initialDeadlinesMeta}
        initialDocuments={initialDocuments}
        canReadDocuments={canReadDocuments}
        canWriteDocuments={canWriteDocuments}
        scannerUiConfig={scannerUiConfig}
        canReadFinance={canReadFinance}
        canWriteFinance={canWriteFinance}
        canWriteClientData={canWriteClientData}
        initialFinanceSummary={initialFinanceSummary}
        financeError={financeError}
        documentsError={documentsError}
        tasksError={tasksError}
        deadlinesError={deadlinesError}
        initialExtras={initialExtras}
        extrasError={extrasError}
        initialTab={initialTab}
      />
    </div>
  );
}

