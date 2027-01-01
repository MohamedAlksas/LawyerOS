import React from 'react';
import { getPrismaClient } from '@/lib/auth';
import { getCairoTodayDateString, getCairoWeekRange } from '@/lib/cairo-date';
import { readParam } from '@/lib/search-params';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { EXPORT_REPORT_TYPES, type ExportReportType, listExportJobs } from '@/modules/operations';
import {
  listPickerCourts,
  listPickerParties,
  listPickerReceipts,
  listPickerReportMatters,
  resolvePickerCourt,
  resolvePickerParty,
  resolvePickerReceipt,
  resolvePickerReportMatter,
} from '@/modules/pickers/picker-service';
import { MAX_PICKER_LIMIT } from '@/modules/pickers/picker-types';
import { ReportsWorkspace } from '@/components/reports/reports-workspace';

export const metadata = {
  title: 'التقارير والطباعة',
};

interface ReportsPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ReportsPage({ searchParams }: ReportsPageProps) {
  const params = searchParams ? await searchParams : {};
  const rawReportType = readParam(params, 'reportType')?.trim();
  const initialReportType: ExportReportType = (EXPORT_REPORT_TYPES as readonly string[]).includes(
    rawReportType ?? ''
  )
    ? (rawReportType as ExportReportType)
    : 'HEARING_LIST';

  const today = getCairoTodayDateString();
  const week = getCairoWeekRange(today);

  const initialDateFrom =
    readParam(params, 'dateFrom')?.trim() ||
    (initialReportType === 'HEARING_LIST' ? week.startDate : '');
  const initialDateTo =
    readParam(params, 'dateTo')?.trim() ||
    (initialReportType === 'HEARING_LIST' ? week.endDate : '');
  const initialMatterId = readParam(params, 'matterId')?.trim() || '';
  const initialCourtId = readParam(params, 'courtId')?.trim() || '';
  const initialPartyId = readParam(params, 'partyId')?.trim() || '';
  const initialReceiptId = readParam(params, 'receiptId')?.trim() || '';

  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'EXPORT_DATA' });
    assertAuthorized(actor, 'READ_CLIENT_DATA');
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/reports');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div
          role="alert"
          data-testid="reports-forbidden"
          className="max-w-4xl mx-auto p-6 bg-white rounded-[9px] border border-red-200 text-[#A4262C]"
        >
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض أو تصدير تقارير المكتب.</p>
        </div>
      );
    }
    throw error;
  }

  const prisma = getPrismaClient();
  const canReadFinance = authorize(actor, 'READ_FINANCE');
  const isUuid = (v: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const matterContext =
    initialReportType === 'HEARING_LIST' ? 'reports_active' : 'reports_all';

  const [mattersPage, courtsPage, partiesPage, receiptsPage, initialJobs] = await Promise.all([
    listPickerReportMatters(actor, {
      context: matterContext,
      includeArchived: initialReportType !== 'HEARING_LIST',
      page: 1,
      limit: MAX_PICKER_LIMIT,
    }),
    listPickerCourts(actor, {
      includeInactive: false,
      page: 1,
      limit: MAX_PICKER_LIMIT,
    }),
    canReadFinance
      ? listPickerParties(actor, {
          context: 'reports_client',
          includeArchived: true,
          page: 1,
          limit: MAX_PICKER_LIMIT,
        })
      : Promise.resolve(null),
    canReadFinance
      ? listPickerReceipts(actor, {
          page: 1,
          limit: MAX_PICKER_LIMIT,
        })
      : Promise.resolve(null),
    listExportJobs(actor, { limit: 25 }, { prisma }),
  ]);

  const matters = [...mattersPage.items];
  if (isUuid(initialMatterId) && !matters.some((m) => m.id === initialMatterId)) {
    const extraMatter = await resolvePickerReportMatter(actor, initialMatterId, matterContext, {
      includeArchived: matterContext === 'reports_all',
    });
    if (extraMatter.item) matters.unshift(extraMatter.item);
  }

  const courts = [...courtsPage.items];
  if (isUuid(initialCourtId) && !courts.some((c) => c.id === initialCourtId)) {
    const extraCourt = await resolvePickerCourt(actor, initialCourtId, { includeInactive: true });
    if (extraCourt.item) courts.unshift(extraCourt.item);
  }

  const parties = [...(partiesPage?.items ?? [])];
  if (canReadFinance && isUuid(initialPartyId) && !parties.some((p) => p.id === initialPartyId)) {
    const extraParty = await resolvePickerParty(actor, initialPartyId, 'reports_client', {
      includeArchived: true,
    });
    if (extraParty.item) parties.unshift(extraParty.item);
  }

  const receipts = [...(receiptsPage?.items ?? [])];
  if (
    canReadFinance &&
    isUuid(initialReceiptId) &&
    !receipts.some((r) => r.id === initialReceiptId)
  ) {
    const extraReceipt = await resolvePickerReceipt(actor, initialReceiptId);
    if (extraReceipt.item) receipts.unshift(extraReceipt.item);
  }

  return (
    <ReportsWorkspace
      actorName={actor.name}
      defaultWeekStart={week.startDate}
      defaultWeekEnd={week.endDate}
      initialReportType={initialReportType}
      initialDateFrom={initialDateFrom}
      initialDateTo={initialDateTo}
      initialMatterId={initialMatterId}
      initialCourtId={initialCourtId}
      initialPartyId={initialPartyId}
      initialReceiptId={initialReceiptId}
      initialTotals={{
        matters: mattersPage.total,
        courts: courtsPage.total,
        parties: partiesPage?.total ?? 0,
        receipts: receiptsPage?.total ?? 0,
      }}
      matters={matters.map((m) => ({
        id: m.id,
        fileCode: m.fileCode,
        title: m.title,
        status: m.status,
        archived: m.archived,
      }))}
      courts={courts.map((c) => ({
        id: c.id,
        nameAr: c.nameAr,
        code: c.code,
        isActive: c.isActive,
      }))}
      parties={parties.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        archived: p.archived,
      }))}
      receipts={receipts.map((r) => ({
        id: r.id,
        receiptNumber: r.receiptNumber,
        payerName: r.payerName,
        amountPiastres: r.amountPiastres,
      }))}
      initialJobs={initialJobs}
    />
  );
}