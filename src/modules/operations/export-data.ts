import type { Prisma, PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  formatCairoDateArabic,
  formatCairoInstantArabic,
  formatTimeOrUnspecified,
  formatUtcDateToIsoDate,
  parseCalendarDateToUtcDate,
} from '@/lib/cairo-date';
import { formatEgpPiastres, piastresToEgpDecimalString } from '@/lib/egp-money';
import { listDocuments } from '@/modules/documents/document-service';
import type { DocumentDTO } from '@/modules/documents/document-types';
import {
  getClientStatement,
  getMatterFinanceSummary,
  reprintReceipt,
} from '@/modules/finance/finance-service';
import type { MatterFinanceSummaryDTO } from '@/modules/finance/finance-types';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import { getMatter } from '@/modules/matters/matter-service';
import { getOfficeSettings } from '@/modules/settings/reference-service';
import { buildCsvDocument } from './export-csv';
import { MAX_MATTER_ARCHIVE_BYTES } from './export-zip';
import {
  DEADLINE_STATUS_AR,
  HEARING_STATUS_AR,
  PRIORITY_AR,
  TASK_STATUS_AR,
  TX_KIND_AR,
  TX_STATUS_AR,
} from './export-labels';
import {
  type AdministrativeReceiptReportData,
  type AuthorizedReportData,
  type ClientStatementReportData,
  type ExportFormat,
  type ExportReportType,
  ExportValidationError,
  type HearingListReportData,
  type HearingListRowDTO,
  type MatterArchiveZipData,
  type MatterSummaryReportData,
  type PreviewReportInput,
  type ReportMeta,
  type ReportOfficeHeader,
  previewReportSchema,
} from './export-types';

export const REPORT_PRIVACY_NOTICE_AR =
  'هذا الملف يحتوي على بيانات سرية تخص المكتب والموكلين. يحفظ على جهازك الشخصي ولا يُنشر للعامة؛ تنتهي صلاحية رابط التحميل من الخادم بعد 24 ساعة.';

export const SUPPORTED_FORMATS_BY_REPORT: Record<ExportReportType, ExportFormat[]> = {
  HEARING_LIST: ['PDF', 'CSV'],
  MATTER_SUMMARY: ['PDF', 'CSV'],
  ADMINISTRATIVE_RECEIPT: ['PDF'],
  CLIENT_STATEMENT: ['PDF', 'CSV'],
  MATTER_ARCHIVE_ZIP: ['ZIP'],
};

const REPORT_TITLES_AR: Record<ExportReportType, string> = {
  HEARING_LIST: 'كشف الجلسات',
  MATTER_SUMMARY: 'ملخص القضية',
  ADMINISTRATIVE_RECEIPT: 'إيصال سداد إداري',
  CLIENT_STATEMENT: 'كشف حساب موكل',
  MATTER_ARCHIVE_ZIP: 'أرشيف القضية الخاص (ZIP)',
};

function buildOfficeHeader(settings: {
  officeName: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
}): ReportOfficeHeader {
  const contactParts = [settings.phone?.trim(), settings.email?.trim()].filter(
    (p): p is string => Boolean(p && p.length > 0)
  );
  return {
    officeName: settings.officeName,
    contactLine: contactParts.length > 0 ? contactParts.join(' | ') : null,
    address: settings.address?.trim() || null,
  };
}

export function buildReportFilterSummary(input: PreviewReportInput): string {
  const parts: string[] = [];
  if (input.dateFrom && input.dateTo) {
    parts.push(`الفترة: من ${input.dateFrom} إلى ${input.dateTo}`);
  } else if (input.dateFrom) {
    parts.push(`من تاريخ: ${input.dateFrom}`);
  } else if (input.dateTo) {
    parts.push(`حتى تاريخ: ${input.dateTo}`);
  }
  if (input.matterId) parts.push(`القضية: ${input.matterId}`);
  if (input.courtId) parts.push(`المحكمة: ${input.courtId}`);
  if (input.partyId) parts.push(`الطرف: ${input.partyId}`);
  if (input.clientMatterPartyId) parts.push(`ارتباط الموكل: ${input.clientMatterPartyId}`);
  if (input.receiptId) parts.push(`الإيصال: ${input.receiptId}`);
  if (input.reportType === 'MATTER_SUMMARY' || input.reportType === 'MATTER_ARCHIVE_ZIP') {
    parts.push(input.includeFinancialDetails ? 'شامل الملخص المالي' : 'بدون التفاصيل المالية');
  }
  return parts.length > 0 ? parts.join(' • ') : 'بدون فلاتر إضافية';
}

export async function buildAuthorizedReportData(
  actor: Actor,
  rawInput: PreviewReportInput,
  options?: {
    prisma?: PrismaClient;
    now?: Date;
    documentsStorageRoot?: string;
    outputMode?: 'PREVIEW' | 'PDF' | 'CSV' | 'ZIP';
    maxCsvRows?: number;
  }
): Promise<AuthorizedReportData> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const parsed = previewReportSchema.safeParse(rawInput);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.') || 'scope';
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    throw new ExportValidationError(
      parsed.error.issues[0]?.message || 'معايير التقرير غير صالحة.',
      fieldErrors
    );
  }

  const input = parsed.data;
  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();
  const settings = await getOfficeSettings(actor, { prisma });

  const baseMeta: ReportMeta = {
    reportType: input.reportType,
    titleAr: REPORT_TITLES_AR[input.reportType],
    office: buildOfficeHeader(settings),
    generatedById: actor.id,
    generatedByName: actor.name,
    generatedAtIso: now.toISOString(),
    generatedAtArabic: formatCairoInstantArabic(now),
    filterSummary: buildReportFilterSummary(input),
  };

  if (input.reportType === 'HEARING_LIST') {
    const startUtc = parseCalendarDateToUtcDate(input.dateFrom!)!;
    const endUtc = parseCalendarDateToUtcDate(input.dateTo!)!;

    const HEARING_LIST_ROW_LIMIT = 1000;
    const maxCsvRows = options?.maxCsvRows ?? 25_000;
    const hearingWhere: Prisma.HearingWhereInput = {
      hearingDate: {
        gte: startUtc,
        lte: endUtc,
      },
      proceeding: {
        archivedAt: null,
        ...(input.courtId ? { courtId: input.courtId } : {}),
        matter: {
          archivedAt: null,
          status: { not: 'ARCHIVED' },
          ...(input.matterId ? { id: input.matterId } : {}),
        },
      },
    };
    const hearingOrderBy: Prisma.HearingOrderByWithRelationInput[] = [
      { hearingDate: 'asc' },
      { hearingTime: 'asc' },
      { createdAt: 'asc' },
      { id: 'asc' },
    ];
    const hearingInclude = {
      results: {
        orderBy: [{ revision: 'desc' as const }, { createdAt: 'desc' as const }],
        take: 1,
      },
      proceeding: {
        include: {
          court: { select: { id: true, name: true } },
          matter: {
            include: {
              paperLocation: { select: { name: true } },
              parties: {
                where: { role: 'CLIENT' as const },
                include: { party: { select: { name: true } } },
              },
            },
          },
        },
      },
    };

    type HearingRow = Awaited<
      ReturnType<typeof prisma.hearing.findMany<{ include: typeof hearingInclude }>>
    >[number];

    let hearings: HearingRow[] = [];
    let hearingsTruncated = false;
    let totalRowCount = 0;

    if (options?.outputMode === 'CSV') {
      const readAllCsvHearings = async (db: PrismaClient | Prisma.TransactionClient) => {
        const count = await db.hearing.count({ where: hearingWhere });
        if (count > maxCsvRows) {
          throw new ExportValidationError(
            `يتجاوز عدد الجلسات (${count}) الحد الأقصى المسموح لتصدير CSV (${maxCsvRows} جلسة). يرجى تضييق نطاق التاريخ أو المحكمة.`
          );
        }
        const CHUNK_SIZE = 500;
        const collected: HearingRow[] = [];
        for (let offset = 0; offset < count; offset += CHUNK_SIZE) {
          const chunk = await db.hearing.findMany({
            where: hearingWhere,
            orderBy: hearingOrderBy,
            skip: offset,
            take: CHUNK_SIZE,
            include: hearingInclude,
          });
          collected.push(...chunk);
          if (chunk.length < CHUNK_SIZE) break;
        }
        return { collected, count };
      };

      let csvResult: { collected: HearingRow[]; count: number };
      if (typeof prisma.$transaction === 'function') {
        try {
          csvResult = await prisma.$transaction(
            async (tx) => readAllCsvHearings(tx),
            { isolationLevel: 'RepeatableRead' }
          );
        } catch (err) {
          if (err instanceof ExportValidationError) {
            throw err;
          }
          // Fallback for mock Prisma clients that do not support isolationLevel option
          csvResult = await readAllCsvHearings(prisma);
        }
      } else {
        csvResult = await readAllCsvHearings(prisma);
      }

      hearings = csvResult.collected;
      totalRowCount = csvResult.count;
      hearingsTruncated = false;
    } else {
      const [hearingsRaw, count] = await Promise.all([
        prisma.hearing.findMany({
          where: hearingWhere,
          orderBy: hearingOrderBy,
          take: HEARING_LIST_ROW_LIMIT + 1,
          include: hearingInclude,
        }),
        prisma.hearing.count({ where: hearingWhere }),
      ]);
      totalRowCount = count;
      hearingsTruncated = hearingsRaw.length > HEARING_LIST_ROW_LIMIT || count > HEARING_LIST_ROW_LIMIT;
      hearings = hearingsRaw.slice(0, HEARING_LIST_ROW_LIMIT);
    }

    const courtObj = input.courtId
      ? await prisma.court.findUnique({ where: { id: input.courtId }, select: { name: true } })
      : null;
    const matterObj = input.matterId
      ? await prisma.matter.findUnique({ where: { id: input.matterId }, select: { fileCode: true } })
      : null;

    const filterLabels: string[] = [
      `الفترة: من ${formatCairoDateArabic(input.dateFrom)} إلى ${formatCairoDateArabic(input.dateTo)}`,
    ];
    if (courtObj) filterLabels.push(`المحكمة: ${courtObj.name}`);
    if (matterObj) filterLabels.push(`رقم الملف: ${matterObj.fileCode}`);
    if (hearingsTruncated) {
      filterLabels.push(`تم اقتصار النتائج على أول ${HEARING_LIST_ROW_LIMIT} جلسة من أصل ${totalRowCount}`);
    }

    const rows: HearingListRowDTO[] = hearings.map((h) => {
      const ymd = formatUtcDateToIsoDate(h.hearingDate) ?? '';
      const proc = h.proceeding;
      const matter = proc.matter;
      const clients = matter.parties.map((mp) => mp.party.name).filter(Boolean);
      const caseNumParts = [proc.numberText, proc.yearLabel].filter(Boolean);
      const caseNumberLabel =
        caseNumParts.length > 0 ? caseNumParts.join(' / ') : 'بدون رقم قضية';
      const latestResult = h.results[0]?.summary ?? h.results[0]?.decisionText ?? null;

      return {
        hearingId: h.id,
        hearingDate: ymd,
        hearingDateArabic: formatCairoDateArabic(ymd),
        hearingTime: h.hearingTime ?? null,
        hearingTimeDisplay: formatTimeOrUnspecified(h.hearingTime),
        status: HEARING_STATUS_AR[h.status] ?? h.status,
        matterId: matter.id,
        matterFileCode: matter.fileCode,
        matterTitle: matter.title,
        clientNames: clients.length > 0 ? clients.join('، ') : 'غير محدد',
        courtName: proc.court.name,
        circuitName: proc.circuit ?? null,
        caseNumberLabel,
        paperLocationName: matter.paperLocation?.name ?? null,
        purpose: h.purpose ?? null,
        resultSummary: latestResult,
      };
    });

    return {
      kind: 'HEARING_LIST',
      meta: {
        ...baseMeta,
        filterSummary: filterLabels.join(' • '),
      },
      dateFrom: input.dateFrom!,
      dateTo: input.dateTo!,
      courtName: courtObj?.name ?? null,
      matterFileCode: matterObj?.fileCode ?? null,
      rows,
      truncated: hearingsTruncated,
      totalRowCount,
    } satisfies HearingListReportData;
  }

  if (input.reportType === 'MATTER_SUMMARY' || input.reportType === 'MATTER_ARCHIVE_ZIP') {
    const matterId = input.matterId!;
    const matter = await getMatter(matterId, actor, false, { prismaOverride: prisma });

    const MATTER_ROW_LIMIT = 500;
    const MATTER_DOC_LIMIT = 1000;
    const truncationWarnings: string[] = [];

    const [hearingsRaw, deadlinesRaw, tasksRaw] = await Promise.all([
      prisma.hearing.findMany({
        where: { proceeding: { matterId, archivedAt: null } },
        orderBy: [{ hearingDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
        take: MATTER_ROW_LIMIT + 1,
        include: {
          results: { orderBy: [{ revision: 'desc' }, { createdAt: 'desc' }], take: 1 },
          proceeding: { include: { court: { select: { name: true } } } },
        },
      }),
      prisma.deadline.findMany({
        where: { matterId },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
        take: MATTER_ROW_LIMIT + 1,
      }),
      prisma.task.findMany({
        where: { matterId },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
        take: MATTER_ROW_LIMIT + 1,
      }),
    ]);

    if (hearingsRaw.length > MATTER_ROW_LIMIT) {
      truncationWarnings.push(`تم عرض أحدث ${MATTER_ROW_LIMIT} جلسة فقط في التقرير.`);
    }
    if (deadlinesRaw.length > MATTER_ROW_LIMIT) {
      truncationWarnings.push(`تم عرض أول ${MATTER_ROW_LIMIT} موعد قانوني فقط في التقرير.`);
    }
    if (tasksRaw.length > MATTER_ROW_LIMIT) {
      truncationWarnings.push(`تم عرض أول ${MATTER_ROW_LIMIT} مهمة فقط في التقرير.`);
    }

    const hearingsBounded = hearingsRaw.slice(0, MATTER_ROW_LIMIT);
    const deadlinesBounded = deadlinesRaw.slice(0, MATTER_ROW_LIMIT);
    const tasksBounded = tasksRaw.slice(0, MATTER_ROW_LIMIT);

    let financeSummary: MatterFinanceSummaryDTO | null = null;
    if (input.includeFinancialDetails && authorize(actor, 'READ_FINANCE')) {
      financeSummary = await getMatterFinanceSummary(actor, matterId, { prismaOverride: prisma });
    }

    const isMatterArchived = matter.status === 'ARCHIVED' || Boolean(matter.archivedAt);
    const documentsIncluded = Boolean(input.includeDocuments && authorize(actor, 'READ_DOCUMENTS'));
    let documents: DocumentDTO[] = [];
    if (documentsIncluded) {
      for (let page = 1; page <= 10; page++) {
        const listRes = await listDocuments(
          actor,
          { matterId, page, limit: 100, includeArchived: isMatterArchived },
          { prismaOverride: prisma }
        );
        const pageDocs = isMatterArchived
          ? listRes.documents.filter((doc) => !doc.archivedAt)
          : listRes.documents;
        documents.push(...pageDocs);
        if (documents.length >= MATTER_DOC_LIMIT) {
          if (listRes.total > MATTER_DOC_LIMIT) {
            truncationWarnings.push(`تم تضمين أول ${MATTER_DOC_LIMIT} مستند فقط في التقرير.`);
          }
          documents = documents.slice(0, MATTER_DOC_LIMIT);
          break;
        }
        if (page * 100 >= listRes.total || listRes.documents.length < 100) {
          break;
        }
      }
    }

    const summaryData: MatterSummaryReportData = {
      kind: 'MATTER_SUMMARY',
      meta: {
        ...baseMeta,
        reportType: 'MATTER_SUMMARY',
        titleAr: REPORT_TITLES_AR.MATTER_SUMMARY,
        filterSummary: `ملف القضية: ${matter.fileCode} — ${matter.title}`,
      },
      matter,
      hearings: hearingsBounded.map((h) => {
        const ymd = formatUtcDateToIsoDate(h.hearingDate) ?? '';
        const caseParts = [
          h.proceeding.court.name,
          h.proceeding.numberText && h.proceeding.yearLabel
            ? `${h.proceeding.numberText}/${h.proceeding.yearLabel}`
            : h.proceeding.numberText,
        ].filter(Boolean);
        return {
          id: h.id,
          hearingDate: ymd,
          hearingDateArabic: formatCairoDateArabic(ymd),
          hearingTimeDisplay: formatTimeOrUnspecified(h.hearingTime),
          status: HEARING_STATUS_AR[h.status] ?? h.status,
          proceedingLabel: caseParts.join(' — '),
          purpose: h.purpose ?? null,
          resultSummary: h.results[0]?.summary ?? h.results[0]?.decisionText ?? null,
        };
      }),
      deadlines: deadlinesBounded.map((d) => {
        const ymd = formatUtcDateToIsoDate(d.dueDate) ?? '';
        return {
          id: d.id,
          title: d.title,
          dueDate: ymd,
          dueDateArabic: formatCairoDateArabic(ymd),
          status: DEADLINE_STATUS_AR[d.status] ?? d.status,
          priority: PRIORITY_AR.NORMAL,
        };
      }),
      tasks: tasksBounded.map((t) => {
        const ymd = formatUtcDateToIsoDate(t.dueDate);
        return {
          id: t.id,
          title: t.title,
          dueDate: ymd,
          dueDateArabic: ymd ? formatCairoDateArabic(ymd) : 'بدون موعد',
          status: TASK_STATUS_AR[t.status] ?? t.status,
          priority: PRIORITY_AR[t.priority] ?? t.priority,
        };
      }),
      financeSummary,
      documents,
      ...(input.includeDocuments === false ? { documentsIncluded: false } : {}),
      ...(truncationWarnings.length > 0 ? { truncationWarnings } : {}),
    } as MatterSummaryReportData;

    if (input.reportType === 'MATTER_SUMMARY') {
      return summaryData;
    }

    const allReadyDocuments = documents
      .filter(
        (doc) =>
          doc.matterId === matterId &&
          doc.currentVersion &&
          doc.currentVersion.uploadStatus === 'READY' &&
          (doc.currentVersion.scanStatus === 'CLEAN' ||
            doc.currentVersion.scanStatus === 'NOT_SCANNED_POLICY')
      )
      .map((doc) => ({
        documentId: doc.id,
        versionId: doc.currentVersion!.id,
        title: doc.title,
        originalFileName: doc.currentVersion!.originalFilename,
        mimeType: doc.currentVersion!.detectedMime ?? 'application/octet-stream',
        sizeBytes: doc.currentVersion!.sizeBytes,
      }));

    const unavailableDocumentsCount = Math.max(0, documents.length - allReadyDocuments.length);

    let readyDocuments = allReadyDocuments;
    let isPartialSelection = false;
    let selectedDocumentIds: string[] | null = null;

    if (input.selectedDocumentIds !== undefined) {
      const dedupedIds = Array.from(new Set(input.selectedDocumentIds));
      const readyById = new Map(allReadyDocuments.map((d) => [d.documentId, d]));
      const invalidIds = dedupedIds.filter((id) => !readyById.has(id));
      if (invalidIds.length > 0) {
        throw new ExportValidationError(
          'بعض المستندات المحددة غير موجودة في هذه القضية أو غير جاهزة للتصدير.'
        );
      }
      readyDocuments = dedupedIds.map((id) => readyById.get(id)!);
      isPartialSelection = true;
      selectedDocumentIds = dedupedIds;
    }

    const estimatedDocumentsBytes = readyDocuments.reduce((sum, doc) => sum + doc.sizeBytes, 0);
    const exceedsArchiveLimit = estimatedDocumentsBytes > MAX_MATTER_ARCHIVE_BYTES;

    return {
      kind: 'MATTER_ARCHIVE_ZIP',
      meta: {
        ...baseMeta,
        filterSummary: isPartialSelection
          ? `أرشيف القضية: ${matter.fileCode} (${readyDocuments.length} من ${allReadyDocuments.length} مستند جاهز)`
          : `أرشيف القضية: ${matter.fileCode} (${readyDocuments.length} مستند جاهز)`,
      },
      summary: summaryData,
      readyDocuments,
      totalReadyDocumentsCount: allReadyDocuments.length,
      unavailableDocumentsCount,
      estimatedDocumentsBytes,
      maxArchiveBytes: MAX_MATTER_ARCHIVE_BYTES,
      exceedsArchiveLimit,
      isPartialSelection,
      selectedDocumentIds,
    } satisfies MatterArchiveZipData;
  }

  if (input.reportType === 'ADMINISTRATIVE_RECEIPT') {
    assertAuthorized(actor, 'READ_FINANCE');
    const receipt = await reprintReceipt(actor, input.receiptId!, { prismaOverride: prisma });
    return {
      kind: 'ADMINISTRATIVE_RECEIPT',
      meta: {
        ...baseMeta,
        office: buildOfficeHeader({
          officeName: receipt.headerSnapshot.officeName || settings.officeName,
          phone: receipt.headerSnapshot.phone ?? settings.phone,
          email: settings.email,
          address: receipt.headerSnapshot.address ?? settings.address,
        }),
        filterSummary: `إيصال رقم: ${receipt.receiptNumber}`,
      },
      receipt,
    } satisfies AdministrativeReceiptReportData;
  }

  // CLIENT_STATEMENT
  assertAuthorized(actor, 'READ_FINANCE');
  const statement = await getClientStatement(
    actor,
    {
      matterId: input.matterId,
      partyId: input.partyId,
      clientMatterPartyId: input.clientMatterPartyId,
    },
    { prismaOverride: prisma }
  );

  const dateFrom = input.dateFrom ?? null;
  const dateTo = input.dateTo ?? null;
  const filteredTransactions = statement.transactions.filter((tx) => {
    if (dateFrom && tx.transactionDate < dateFrom) return false;
    if (dateTo && tx.transactionDate > dateTo) return false;
    return true;
  });

  const scopeLabelParts: string[] = [];
  if (statement.scope.partyName) scopeLabelParts.push(`الموكل: ${statement.scope.partyName}`);
  if (statement.scope.matterFileCode) {
    scopeLabelParts.push(`الملف: ${statement.scope.matterFileCode}`);
  }
  if (dateFrom || dateTo) {
    scopeLabelParts.push(`حركات الفترة: ${dateFrom ?? 'البداية'} إلى ${dateTo ?? 'الآن'}`);
  }

  return {
    kind: 'CLIENT_STATEMENT',
    meta: {
      ...baseMeta,
      filterSummary: scopeLabelParts.join(' • ') || 'كشف حساب شامل',
    },
    statement,
    dateFrom,
    dateTo,
    filteredTransactions,
    filteredOutCount: Math.max(0, statement.transactions.length - filteredTransactions.length),
  } satisfies ClientStatementReportData;
}

export function buildCsvForReport(data: AuthorizedReportData): Buffer {
  if (data.kind === 'HEARING_LIST') {
    const headers = [
      'تاريخ الجلسة',
      'الوقت',
      'الحالة',
      'كود الملف',
      'عنوان القضية',
      'الموكلون',
      'المحكمة',
      'الدائرة',
      'رقم القضية',
      'موقع الملف الورقي',
      'المطلوب في الجلسة',
      'النتيجة',
    ];
    const rows = data.rows.map((r) => [
      r.hearingDate,
      r.hearingTimeDisplay,
      r.status,
      r.matterFileCode,
      r.matterTitle,
      r.clientNames,
      r.courtName,
      r.circuitName ?? '',
      r.caseNumberLabel,
      r.paperLocationName ?? '',
      r.purpose ?? '',
      r.resultSummary ?? '',
    ]);
    return buildCsvDocument(headers, rows);
  }

  if (data.kind === 'MATTER_SUMMARY') {
    const headers = ['القسم', 'التاريخ', 'العنوان / البيان', 'الحالة / التفاصيل', 'القيمة (ج.م.)'];
    const rows: Array<Array<string>> = [
      ['بيانات القضية', data.matter.openingDate ?? '', data.matter.title, data.matter.fileCode, ''],
    ];
    for (const h of data.hearings) {
      rows.push([
        'جلسة',
        h.hearingDate,
        `${h.proceedingLabel} (${h.hearingTimeDisplay})`,
        h.resultSummary ?? h.purpose ?? h.status,
        '',
      ]);
    }
    for (const d of data.deadlines) {
      rows.push(['موعد قانوني', d.dueDate, d.title, d.status, '']);
    }
    for (const t of data.tasks) {
      rows.push(['مهمة', t.dueDate ?? '', t.title, t.status, '']);
    }
    if (data.financeSummary) {
      rows.push([
        'ملخص مالي',
        '',
        'الأتعاب المستحقة',
        'المتبقي من الأتعاب',
        piastresToEgpDecimalString(data.financeSummary.feesDuePiastres),
      ]);
      rows.push([
        'ملخص مالي',
        '',
        'المصاريف المستحقة',
        'مصاريف قابلة للاسترداد متبقية',
        piastresToEgpDecimalString(data.financeSummary.expensesDuePiastres),
      ]);
      rows.push([
        'ملخص مالي',
        '',
        'رصيد أمانات الموكل المتاح',
        'أموال موكل غير مسواة',
        piastresToEgpDecimalString(data.financeSummary.advanceAvailablePiastres),
      ]);
    }
    return buildCsvDocument(headers, rows);
  }

  if (data.kind === 'CLIENT_STATEMENT') {
    const headers = [
      'التاريخ',
      'نوع العملية',
      'البيان',
      'رقم الإيصال / المرجع',
      'الملف',
      'المبلغ (ج.م.)',
      'العرض المنسق',
      'الحالة',
    ];
    const rows = data.filteredTransactions.map((tx) => {
      const displayAmountPiastres = tx.scopedAmountPiastres ?? tx.totalAmountPiastres;
      return [
        tx.transactionDate,
        TX_KIND_AR[tx.kind] ?? tx.kind,
        tx.description,
        tx.receiptNumber ?? tx.reference ?? '',
        tx.matterFileCode ?? data.statement.scope.matterFileCode ?? '',
        piastresToEgpDecimalString(displayAmountPiastres),
        formatEgpPiastres(displayAmountPiastres, { showZeroDecimals: true }),
        tx.isReversed ? 'معكوس' : (TX_STATUS_AR[tx.status] ?? tx.status),
      ];
    });
    return buildCsvDocument(headers, rows);
  }

  throw new ExportValidationError('لا يمكن تصدير هذا النوع من التقارير بصيغة CSV.');
}