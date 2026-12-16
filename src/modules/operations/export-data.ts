import crypto from 'node:crypto';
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
  ExportRenderError,
  type ExportReportType,
  ExportValidationError,
  type HearingListReportData,
  type HearingListRowDTO,
  MAX_MATTER_ARCHIVE_DOCUMENTS,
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
    _onCsvChunkRead?: (chunkIndex: number, rowsSoFar: number) => Promise<void> | void;
    _injectCsvTransactionError?: (attempt: number) => Error | null;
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
      if (typeof prisma.$transaction !== 'function') {
        throw new ExportRenderError('تعذر بدء معاملة قراءة متسقة لتصدير كشف الجلسات.');
      }

      const readAllCsvHearings = async (db: Prisma.TransactionClient) => {
        const count = await db.hearing.count({ where: hearingWhere });
        if (count > maxCsvRows) {
          throw new ExportValidationError(
            `يتجاوز عدد الجلسات (${count}) الحد الأقصى المسموح لتصدير CSV (${maxCsvRows} جلسة). يرجى تضييق نطاق التاريخ أو المحكمة.`
          );
        }
        const CHUNK_SIZE = 500;
        const collected: HearingRow[] = [];
        let chunkIndex = 0;
        for (let offset = 0; offset < count; offset += CHUNK_SIZE) {
          const chunk = await db.hearing.findMany({
            where: hearingWhere,
            orderBy: hearingOrderBy,
            skip: offset,
            take: CHUNK_SIZE,
            include: hearingInclude,
          });
          collected.push(...chunk);
          await options?._onCsvChunkRead?.(chunkIndex, collected.length);
          chunkIndex++;
          if (chunk.length < CHUNK_SIZE) break;
        }
        if (collected.length !== count || new Set(collected.map((h) => h.id)).size !== count) {
          throw new ExportRenderError('تعارضت بيانات الجلسات أثناء القراءة المتسقة. يرجى إعادة المحاولة.');
        }
        return { collected, count };
      };

      const isTransientCsvTxError = (err: unknown): boolean => {
        if (!err || typeof err !== 'object') return false;
        const code = (err as { code?: unknown }).code;
        if (code === 'P2034' || code === '40001' || code === '40P01') {
          return true;
        }
        const metaCode = (err as { meta?: { code?: unknown } }).meta?.code;
        return metaCode === '40001' || metaCode === '40P01';
      };

      let csvResult: { collected: HearingRow[]; count: number } | undefined;
      const MAX_CSV_TX_ATTEMPTS = 3;
      for (let attempt = 1; attempt <= MAX_CSV_TX_ATTEMPTS; attempt++) {
        try {
          csvResult = await prisma.$transaction(
            async (tx) => {
              const injected = options?._injectCsvTransactionError?.(attempt);
              if (injected) {
                throw injected;
              }
              return readAllCsvHearings(tx);
            },
            { isolationLevel: 'RepeatableRead', timeout: 60_000 }
          );
          break;
        } catch (err) {
          if (attempt < MAX_CSV_TX_ATTEMPTS && isTransientCsvTxError(err)) {
            continue;
          }
          throw err;
        }
      }

      if (!csvResult) {
        throw new ExportRenderError('تعذر إتمام القراءة المتسقة لكشف الجلسات.');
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

    const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
    const requestedPageSize = input.documentsPageSize ?? 50;
    const requestedPage = input.documentsPage ?? 1;

    if (!canReadDocuments) {
      if (input.includeDocuments !== false) {
        assertAuthorized(actor, 'READ_DOCUMENTS');
      }
      if (input.selectedDocumentIds && input.selectedDocumentIds.length > 0) {
        throw new ExportValidationError('لا يمكن تحديد مستندات مع تفعيل خيار استبعاد المستندات من الأرشيف.');
      }

      return {
        kind: 'MATTER_ARCHIVE_ZIP',
        meta: {
          ...baseMeta,
          filterSummary: `أرشيف القضية: ${matter.fileCode} (بدون المستندات)`,
        },
        summary: summaryData,
        readyDocuments: [],
        totalReadyDocumentsCount: 0,
        totalReadyDocumentsBytes: 0,
        unavailableDocumentsCount: 0,
        documentsIntentionallyExcluded: true,
        documentsAccessRestricted: true,
        documentsPage: 1,
        documentsPageSize: requestedPageSize,
        documentsTotalPages: 1,
        estimatedDocumentsBytes: 0,
        maxArchiveDocuments: MAX_MATTER_ARCHIVE_DOCUMENTS,
        maxArchiveBytes: MAX_MATTER_ARCHIVE_BYTES,
        exceedsDocumentCountLimit: false,
        exceedsByteLimit: false,
        exceedsArchiveLimit: false,
        isPartialSelection: false,
        selectedDocumentIds: null,
        inventorySnapshotHash: crypto.createHash('sha256').update('').digest('hex'),
      } satisfies MatterArchiveZipData;
    }

    const readyDocWhere: Prisma.DocumentWhereInput = {
      matterId,
      archivedAt: null,
      currentVersionId: { not: null },
      currentVersion: {
        uploadStatus: 'READY',
        scanStatus: { in: ['CLEAN', 'NOT_SCANNED_POLICY'] },
      },
    };
    const nonArchivedDocWhere: Prisma.DocumentWhereInput = {
      matterId,
      archivedAt: null,
    };

    const [totalReadyDocumentsCount, totalNonArchivedDocsCount, readyBytesAgg] = await Promise.all([
      prisma.document.count({ where: readyDocWhere }),
      prisma.document.count({ where: nonArchivedDocWhere }),
      prisma.documentVersion.aggregate({
        _sum: { sizeBytes: true },
        where: {
          currentForDocument: {
            matterId,
            archivedAt: null,
          },
          uploadStatus: 'READY',
          scanStatus: { in: ['CLEAN', 'NOT_SCANNED_POLICY'] },
        },
      }),
    ]);

    const totalReadyDocumentsBytes = readyBytesAgg._sum.sizeBytes ?? 0;
    const unavailableDocumentsCount = Math.max(
      0,
      totalNonArchivedDocsCount - totalReadyDocumentsCount
    );
    const documentsTotalPages = Math.max(1, Math.ceil(totalReadyDocumentsCount / requestedPageSize));
    const documentsPage = Math.min(requestedPage, documentsTotalPages);

    if (input.includeDocuments === false) {
      if (input.selectedDocumentIds && input.selectedDocumentIds.length > 0) {
        throw new ExportValidationError('لا يمكن تحديد مستندات مع تفعيل خيار استبعاد المستندات من الأرشيف.');
      }

      return {
        kind: 'MATTER_ARCHIVE_ZIP',
        meta: {
          ...baseMeta,
          filterSummary: `أرشيف القضية: ${matter.fileCode} (بدون المستندات)`,
        },
        summary: summaryData,
        readyDocuments: [],
        totalReadyDocumentsCount,
        totalReadyDocumentsBytes,
        unavailableDocumentsCount,
        documentsIntentionallyExcluded: true,
        documentsAccessRestricted: false,
        documentsPage,
        documentsPageSize: requestedPageSize,
        documentsTotalPages,
        estimatedDocumentsBytes: 0,
        maxArchiveDocuments: MAX_MATTER_ARCHIVE_DOCUMENTS,
        maxArchiveBytes: MAX_MATTER_ARCHIVE_BYTES,
        exceedsDocumentCountLimit: false,
        exceedsByteLimit: false,
        exceedsArchiveLimit: false,
        isPartialSelection: false,
        selectedDocumentIds: null,
        inventorySnapshotHash: crypto.createHash('sha256').update('').digest('hex'),
      } satisfies MatterArchiveZipData;
    }

    const inventoryRows = await prisma.document.findMany({
      where: readyDocWhere,
      orderBy: [{ id: 'asc' }],
      select: { id: true, currentVersionId: true },
    });
    const inventorySnapshotHash = crypto
      .createHash('sha256')
      .update(inventoryRows.map((r) => `${r.id}:${r.currentVersionId ?? ''}`).join('\n'))
      .digest('hex');

    if (input.expectedInventoryHash && input.expectedInventoryHash !== inventorySnapshotHash) {
      throw new ExportValidationError(
        'تغيرت قائمة المستندات الجاهزة أو إصداراتها في هذه القضية منذ آخر معاينة. يرجى تحديث المعاينة ثم إعادة التصدير.',
        { inventory: 'STALE_INVENTORY' }
      );
    }

    const archiveDocSelect = {
      id: true,
      title: true,
      currentVersion: {
        select: {
          id: true,
          originalFilename: true,
          detectedMime: true,
          sizeBytes: true,
        },
      },
    } as const;

    const mapArchiveDoc = (doc: {
      id: string;
      title: string;
      currentVersion: {
        id: string;
        originalFilename: string;
        detectedMime: string | null;
        sizeBytes: number;
      } | null;
    }) => ({
      documentId: doc.id,
      versionId: doc.currentVersion!.id,
      title: doc.title,
      originalFileName: doc.currentVersion!.originalFilename,
      mimeType: doc.currentVersion!.detectedMime ?? 'application/octet-stream',
      sizeBytes: doc.currentVersion!.sizeBytes,
    });

    let readyDocuments: MatterArchiveZipData['readyDocuments'] = [];
    let isPartialSelection = false;
    let selectedDocumentIds: string[] | null = null;
    let estimatedDocumentsBytes = 0;
    let exceedsDocumentCountLimit = false;
    let exceedsByteLimit = false;

    if (input.selectedDocumentIds !== undefined) {
      const dedupedIds = Array.from(new Set(input.selectedDocumentIds));
      if (dedupedIds.length === 0 && totalReadyDocumentsCount > 0) {
        throw new ExportValidationError(
          'لم يتم تحديد أي مستند لتضمينه في الحزمة. حدد مستنداً واحداً على الأقل أو ألغِ خيار «تضمين قائمة المستندات».',
          { selectedDocumentIds: 'EMPTY_SELECTION' }
        );
      }
      if (dedupedIds.length > MAX_MATTER_ARCHIVE_DOCUMENTS) {
        throw new ExportValidationError(
          `الحد الأقصى للمستندات المختارة هو ${MAX_MATTER_ARCHIVE_DOCUMENTS} مستند.`
        );
      }

      const matchedDocsRaw =
        dedupedIds.length > 0
          ? await prisma.document.findMany({
              where: {
                ...readyDocWhere,
                id: { in: dedupedIds },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: archiveDocSelect,
            })
          : [];

      if (matchedDocsRaw.length !== dedupedIds.length) {
        throw new ExportValidationError(
          'بعض المستندات المحددة غير موجودة في هذه القضية أو غير جاهزة للتصدير. يرجى تحديث المعاينة.',
          { inventory: 'STALE_INVENTORY' }
        );
      }

      if (input.expectedDocumentVersions) {
        const expectedKeys = Object.keys(input.expectedDocumentVersions);
        if (
          expectedKeys.length !== dedupedIds.length ||
          matchedDocsRaw.some(
            (doc) => doc.currentVersion?.id !== input.expectedDocumentVersions![doc.id]
          )
        ) {
          throw new ExportValidationError(
            'تغير إصدار أحد المستندات المحددة منذ آخر معاينة. يرجى تحديث المعاينة ثم إعادة التصدير.',
            { inventory: 'STALE_INVENTORY' }
          );
        }
      }

      readyDocuments = matchedDocsRaw.map(mapArchiveDoc);
      selectedDocumentIds = readyDocuments.map((d) => d.documentId);
      isPartialSelection = readyDocuments.length < totalReadyDocumentsCount;
      estimatedDocumentsBytes = readyDocuments.reduce((sum, doc) => sum + doc.sizeBytes, 0);
      exceedsDocumentCountLimit = readyDocuments.length > MAX_MATTER_ARCHIVE_DOCUMENTS;
      exceedsByteLimit = estimatedDocumentsBytes > MAX_MATTER_ARCHIVE_BYTES;
    } else if (input.excludedDocumentIds !== undefined && input.excludedDocumentIds.length > 0) {
      const dedupedExcluded = Array.from(new Set(input.excludedDocumentIds));
      const validExcludedCount = await prisma.document.count({
        where: {
          ...readyDocWhere,
          id: { in: dedupedExcluded },
        },
      });
      if (validExcludedCount !== dedupedExcluded.length) {
        throw new ExportValidationError(
          'تغيرت قائمة المستندات الجاهزة في هذه القضية منذ آخر معاينة. يرجى تحديث المعاينة ثم إعادة التصدير.',
          { inventory: 'STALE_INVENTORY' }
        );
      }

      const remainingCount = totalReadyDocumentsCount - dedupedExcluded.length;
      if (remainingCount <= 0 && totalReadyDocumentsCount > 0) {
        throw new ExportValidationError(
          'لم يتم تحديد أي مستند لتضمينه في الحزمة. حدد مستنداً واحداً على الأقل أو ألغِ خيار «تضمين قائمة المستندات».',
          { selectedDocumentIds: 'EMPTY_SELECTION' }
        );
      }
      if (remainingCount > MAX_MATTER_ARCHIVE_DOCUMENTS) {
        throw new ExportValidationError(
          `تجاوز عدد المستندات الجاهزة المتبقية (${remainingCount}) الحد الأقصى لأرشيف ZIP (${MAX_MATTER_ARCHIVE_DOCUMENTS} مستند). يرجى استبعاد مستندات إضافية أو اختيار مجموعة جزئية ضمن الحد المسموح.`
        );
      }

      const matchedDocsRaw =
        remainingCount > 0
          ? await prisma.document.findMany({
              where: {
                ...readyDocWhere,
                id: { notIn: dedupedExcluded },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: archiveDocSelect,
            })
          : [];

      if (matchedDocsRaw.length !== remainingCount) {
        throw new ExportValidationError(
          'تغيرت قائمة المستندات الجاهزة في هذه القضية منذ آخر معاينة. يرجى تحديث المعاينة ثم إعادة التصدير.',
          { inventory: 'STALE_INVENTORY' }
        );
      }

      if (input.expectedDocumentVersions) {
        const expectedKeys = Object.keys(input.expectedDocumentVersions);
        if (
          expectedKeys.length !== matchedDocsRaw.length ||
          matchedDocsRaw.some(
            (doc) => doc.currentVersion?.id !== input.expectedDocumentVersions![doc.id]
          )
        ) {
          throw new ExportValidationError(
            'تغير إصدار أحد المستندات منذ آخر معاينة. يرجى تحديث المعاينة ثم إعادة التصدير.',
            { inventory: 'STALE_INVENTORY' }
          );
        }
      }

      readyDocuments = matchedDocsRaw.map(mapArchiveDoc);
      selectedDocumentIds = readyDocuments.map((d) => d.documentId);
      isPartialSelection = readyDocuments.length < totalReadyDocumentsCount;
      estimatedDocumentsBytes = readyDocuments.reduce((sum, doc) => sum + doc.sizeBytes, 0);
      exceedsDocumentCountLimit = readyDocuments.length > MAX_MATTER_ARCHIVE_DOCUMENTS;
      exceedsByteLimit = estimatedDocumentsBytes > MAX_MATTER_ARCHIVE_BYTES;
    } else if (options?.outputMode === 'ZIP') {
      if (totalReadyDocumentsCount > MAX_MATTER_ARCHIVE_DOCUMENTS) {
        throw new ExportValidationError(
          `تجاوز عدد المستندات الجاهزة في القضية (${totalReadyDocumentsCount}) الحد الأقصى لأرشيف ZIP (${MAX_MATTER_ARCHIVE_DOCUMENTS} مستند). يرجى تحديد مجموعة جزئية من المستندات أو استبعاد المستندات من الأرشيف.`
        );
      }
      if (totalReadyDocumentsBytes > MAX_MATTER_ARCHIVE_BYTES) {
        throw new ExportValidationError(
          'تجاوز الحجم الإجمالي لمستندات القضية الحد الأقصى لأرشيف ZIP (200 ميجابايت). يرجى تحميل المستندات الكبيرة بشكل فردي أو تحديد مجموعة جزئية من المستندات ضمن الحد المسموح.'
        );
      }

      const allDocsRaw =
        totalReadyDocumentsCount > 0
          ? await prisma.document.findMany({
              where: readyDocWhere,
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: archiveDocSelect,
            })
          : [];
      readyDocuments = allDocsRaw.map(mapArchiveDoc);
      if (input.expectedDocumentVersions) {
        const expectedKeys = Object.keys(input.expectedDocumentVersions);
        if (
          expectedKeys.length !== readyDocuments.length ||
          readyDocuments.some(
            (doc) => doc.versionId !== input.expectedDocumentVersions![doc.documentId]
          )
        ) {
          throw new ExportValidationError(
            'تغير إصدار أحد المستندات منذ آخر معاينة. يرجى تحديث المعاينة ثم إعادة التصدير.',
            { inventory: 'STALE_INVENTORY' }
          );
        }
      }
      estimatedDocumentsBytes = totalReadyDocumentsBytes;
      exceedsDocumentCountLimit = false;
      exceedsByteLimit = false;
    } else {
      const pageDocsRaw =
        totalReadyDocumentsCount > 0
          ? await prisma.document.findMany({
              where: readyDocWhere,
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              skip: (documentsPage - 1) * requestedPageSize,
              take: requestedPageSize,
              select: archiveDocSelect,
            })
          : [];
      readyDocuments = pageDocsRaw.map(mapArchiveDoc);
      estimatedDocumentsBytes = totalReadyDocumentsBytes;
      exceedsDocumentCountLimit = totalReadyDocumentsCount > MAX_MATTER_ARCHIVE_DOCUMENTS;
      exceedsByteLimit = totalReadyDocumentsBytes > MAX_MATTER_ARCHIVE_BYTES;
    }

    const exceedsArchiveLimit = exceedsByteLimit || exceedsDocumentCountLimit;

    return {
      kind: 'MATTER_ARCHIVE_ZIP',
      meta: {
        ...baseMeta,
        filterSummary: isPartialSelection
          ? `أرشيف القضية: ${matter.fileCode} (${readyDocuments.length} من ${totalReadyDocumentsCount} مستند جاهز)`
          : `أرشيف القضية: ${matter.fileCode} (${totalReadyDocumentsCount} مستند جاهز)`,
      },
      summary: summaryData,
      readyDocuments,
      totalReadyDocumentsCount,
      totalReadyDocumentsBytes,
      unavailableDocumentsCount,
      documentsIntentionallyExcluded: false,
      documentsAccessRestricted: false,
      documentsPage,
      documentsPageSize: requestedPageSize,
      documentsTotalPages,
      estimatedDocumentsBytes,
      maxArchiveDocuments: MAX_MATTER_ARCHIVE_DOCUMENTS,
      maxArchiveBytes: MAX_MATTER_ARCHIVE_BYTES,
      exceedsDocumentCountLimit,
      exceedsByteLimit,
      exceedsArchiveLimit,
      isPartialSelection,
      selectedDocumentIds,
      inventorySnapshotHash,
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