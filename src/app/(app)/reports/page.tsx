import React from 'react';
import { getPrismaClient } from '@/lib/auth';
import { getCairoTodayDateString, getCairoWeekRange } from '@/lib/cairo-date';
import { readParam } from '@/lib/search-params';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { EXPORT_REPORT_TYPES, type ExportReportType, listExportJobs } from '@/modules/operations';
import { ReportsWorkspace } from '@/components/reports/reports-workspace';

export const metadata = {
  title: 'التقارير والطباعة — LawOffice OS',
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
          className="max-w-4xl mx-auto p-6 bg-white rounded-[6px] border border-red-200 text-[#A4262C]"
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

  const [mattersBase, courtsBase, partiesBase, receiptsBase, initialJobs] = await Promise.all([
    prisma.matter.findMany({
      where: { archivedAt: null, status: { not: 'ARCHIVED' } },
      orderBy: [{ updatedAt: 'desc' }],
      take: 100,
      select: { id: true, fileCode: true, title: true },
    }),
    prisma.court.findMany({
      where: { isActive: true },
      orderBy: [{ name: 'asc' }],
      take: 100,
      select: { id: true, name: true },
    }),
    prisma.party.findMany({
      where: { archivedAt: null },
      orderBy: [{ name: 'asc' }],
      take: 100,
      select: { id: true, name: true },
    }),
    canReadFinance
      ? prisma.receipt.findMany({
          orderBy: [{ issuedAt: 'desc' }],
          take: 50,
          select: {
            id: true,
            receiptNumber: true,
            payerName: true,
            amountPiastres: true,
          },
        })
      : Promise.resolve([]),
    listExportJobs(actor, { limit: 25 }, { prisma }),
  ]);

  const matters = [...mattersBase];
  if (isUuid(initialMatterId) && !matters.some((m) => m.id === initialMatterId)) {
    const extraMatter = await prisma.matter.findUnique({
      where: { id: initialMatterId },
      select: { id: true, fileCode: true, title: true },
    });
    if (extraMatter) matters.unshift(extraMatter);
  }

  const courts = [...courtsBase];
  if (isUuid(initialCourtId) && !courts.some((c) => c.id === initialCourtId)) {
    const extraCourt = await prisma.court.findUnique({
      where: { id: initialCourtId },
      select: { id: true, name: true },
    });
    if (extraCourt) courts.unshift(extraCourt);
  }

  const parties = [...partiesBase];
  if (isUuid(initialPartyId) && !parties.some((p) => p.id === initialPartyId)) {
    const extraParty = await prisma.party.findUnique({
      where: { id: initialPartyId },
      select: { id: true, name: true },
    });
    if (extraParty) parties.unshift(extraParty);
  }

  const receipts = [...receiptsBase];
  if (canReadFinance && isUuid(initialReceiptId) && !receipts.some((r) => r.id === initialReceiptId)) {
    const extraReceipt = await prisma.receipt.findUnique({
      where: { id: initialReceiptId },
      select: {
        id: true,
        receiptNumber: true,
        payerName: true,
        amountPiastres: true,
      },
    });
    if (extraReceipt) receipts.unshift(extraReceipt);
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
      matters={matters}
      courts={courts.map((c) => ({ id: c.id, nameAr: c.name }))}
      parties={parties}
      receipts={receipts.map((r) => ({
        id: r.id,
        receiptNumber: r.receiptNumber,
        payerName: r.payerName,
        amountPiastres: r.amountPiastres.toString(),
      }))}
      initialJobs={initialJobs}
    />
  );
}