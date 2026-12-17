import { z } from 'zod';
import { validateStrictCalendarDate } from '@/lib/cairo-date';
import type { DocumentDTO } from '@/modules/documents/document-types';
import type {
  ClientStatementDTO,
  MatterFinanceSummaryDTO,
  ReceiptDTO,
} from '@/modules/finance/finance-types';
import type { MatterDTO } from '@/modules/matters/matter-types';

export const EXPORT_REPORT_TYPES = [
  'HEARING_LIST',
  'MATTER_SUMMARY',
  'ADMINISTRATIVE_RECEIPT',
  'CLIENT_STATEMENT',
  'MATTER_ARCHIVE_ZIP',
] as const;

export type ExportReportType = (typeof EXPORT_REPORT_TYPES)[number];

export const EXPORT_FORMATS = ['PDF', 'CSV', 'ZIP'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_JOB_STATUSES = [
  'QUEUED',
  'GENERATING',
  'READY',
  'FAILED',
  'EXPIRED',
  'CANCELLED',
] as const;
export type ExportJobStatus = (typeof EXPORT_JOB_STATUSES)[number];

const optionalUuidSchema = z.preprocess(
  (v) => (v === null || v === undefined || (typeof v === 'string' && v.trim() === '') ? undefined : v),
  z.string().uuid('المعرف غير صالح').optional()
);

const optionalCalendarDateSchema = z.preprocess(
  (v) => (v === null || v === undefined || (typeof v === 'string' && v.trim() === '') ? undefined : v),
  z
    .string()
    .refine((val) => validateStrictCalendarDate(val), {
      message: 'صيغة التاريخ غير صالحة (YYYY-MM-DD)',
    })
    .optional()
);

export const MAX_MATTER_ARCHIVE_DOCUMENTS = 1000;

const baseReportScopeSchema = z.object({
  reportType: z.enum(EXPORT_REPORT_TYPES),
  dateFrom: optionalCalendarDateSchema,
  dateTo: optionalCalendarDateSchema,
  matterId: optionalUuidSchema,
  courtId: optionalUuidSchema,
  partyId: optionalUuidSchema,
  clientMatterPartyId: optionalUuidSchema,
  receiptId: optionalUuidSchema,
  includeFinancialDetails: z.boolean().optional().default(true),
  includeDocuments: z.boolean().optional().default(true),
  documentsPage: z.coerce.number().int().min(1).optional(),
  documentsPageSize: z.coerce.number().int().min(1).max(100).optional(),
  selectedDocumentIds: z.preprocess(
    (v) => (v === null || v === undefined ? undefined : v),
    z
      .array(z.string().uuid('معرف المستند غير صالح.'))
      .max(MAX_MATTER_ARCHIVE_DOCUMENTS, 'الحد الأقصى للمستندات المختارة هو 1000 مستند.')
      .optional()
  ),
  excludedDocumentIds: z.preprocess(
    (v) => (v === null || v === undefined ? undefined : v),
    z
      .array(z.string().uuid('معرف المستند غير صالح.'))
      .max(5000, 'تجاوز عدد المستندات المستبعدة الحد المسموح.')
      .optional()
  ),
  expectedInventoryHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/, 'بصمة جرد المستندات غير صالحة.')
    .optional(),
  expectedDocumentVersions: z.record(z.string().uuid(), z.string().uuid()).optional(),
});

function validateReportScopeRefinements(
  data: z.infer<typeof baseReportScopeSchema>,
  ctx: z.RefinementCtx
): void {
  if (data.dateFrom && data.dateTo && data.dateFrom > data.dateTo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['dateTo'],
      message: 'تاريخ النهاية يجب أن يكون مساوياً أو لاحقاً لتاريخ البداية.',
    });
  }

  if (
    data.selectedDocumentIds !== undefined &&
    data.excludedDocumentIds !== undefined &&
    data.excludedDocumentIds.length > 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['excludedDocumentIds'],
      message: 'لا يمكن الجمع بين التحديد الصريح والاستبعاد الجزئي للمستندات.',
    });
  }

  if (
    data.includeDocuments === false &&
    ((data.selectedDocumentIds && data.selectedDocumentIds.length > 0) ||
      (data.excludedDocumentIds && data.excludedDocumentIds.length > 0))
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['includeDocuments'],
      message: 'لا يمكن تحديد أو استبعاد مستندات مع تفعيل خيار استبعاد المستندات.',
    });
  }

  switch (data.reportType) {
    case 'HEARING_LIST': {
      if (!data.dateFrom || !data.dateTo) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dateFrom'],
          message: 'يرجى تحديد تاريخ البداية والنهاية لكشف الجلسات.',
        });
      }
      break;
    }
    case 'MATTER_SUMMARY':
    case 'MATTER_ARCHIVE_ZIP': {
      if (!data.matterId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['matterId'],
          message: 'يرجى تحديد القضية المطلوبة.',
        });
      }
      break;
    }
    case 'ADMINISTRATIVE_RECEIPT': {
      if (!data.receiptId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['receiptId'],
          message: 'يرجى تحديد الإيصال المطلوب.',
        });
      }
      break;
    }
    case 'CLIENT_STATEMENT': {
      if (!data.matterId && !data.partyId && !data.clientMatterPartyId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['matterId'],
          message: 'يرجى تحديد القضية أو الموكل لكشف الحساب.',
        });
      }
      break;
    }
  }
}

export const previewReportSchema = baseReportScopeSchema.superRefine(validateReportScopeRefinements);
export type PreviewReportInput = z.infer<typeof previewReportSchema>;

export const createExportJobSchema = baseReportScopeSchema
  .extend({
    format: z.enum(EXPORT_FORMATS),
    idempotencyKey: z
      .string()
      .trim()
      .min(8, 'مفتاح منع التكرار غير صالح.')
      .max(128, 'مفتاح منع التكرار طويل جداً.'),
  })
  .superRefine((data, ctx) => {
    validateReportScopeRefinements(data, ctx);

    const allowedFormats: Record<ExportReportType, ExportFormat[]> = {
      HEARING_LIST: ['PDF', 'CSV'],
      MATTER_SUMMARY: ['PDF', 'CSV'],
      ADMINISTRATIVE_RECEIPT: ['PDF'],
      CLIENT_STATEMENT: ['PDF', 'CSV'],
      MATTER_ARCHIVE_ZIP: ['ZIP'],
    };

    if (!allowedFormats[data.reportType].includes(data.format)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['format'],
        message: `صيغة التصدير (${data.format}) غير مدعومة لهذا النوع من التقارير.`,
      });
    }
  });

export type CreateExportJobInput = z.infer<typeof createExportJobSchema>;

export const retryExportJobSchema = z.object({
  exportJobId: z.string().uuid('معرف طلب التصدير غير صالح.'),
});

export const listExportJobsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(EXPORT_JOB_STATUSES).optional(),
  reportType: z.enum(EXPORT_REPORT_TYPES).optional(),
});

export type ListExportJobsInput = z.infer<typeof listExportJobsSchema>;

export interface ReportOfficeHeader {
  officeName: string;
  contactLine: string | null;
  address: string | null;
}

export interface ReportMeta {
  reportType: ExportReportType;
  titleAr: string;
  office: ReportOfficeHeader;
  generatedById: string;
  generatedByName: string;
  generatedAtIso: string;
  generatedAtArabic: string;
  filterSummary: string;
}

export interface HearingListRowDTO {
  hearingId: string;
  hearingDate: string;
  hearingDateArabic: string;
  hearingTime: string | null;
  hearingTimeDisplay: string;
  status: string;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  clientNames: string;
  courtName: string;
  circuitName: string | null;
  caseNumberLabel: string;
  paperLocationName: string | null;
  purpose: string | null;
  resultSummary: string | null;
}

export interface HearingListReportData {
  kind: 'HEARING_LIST';
  meta: ReportMeta;
  dateFrom: string;
  dateTo: string;
  courtName: string | null;
  matterFileCode: string | null;
  rows: HearingListRowDTO[];
  truncated?: boolean;
  totalRowCount?: number;
}

export interface MatterSummaryHearingRow {
  id: string;
  hearingDate: string;
  hearingDateArabic: string;
  hearingTimeDisplay: string;
  status: string;
  proceedingLabel: string;
  purpose: string | null;
  resultSummary: string | null;
}

export interface MatterSummaryDeadlineRow {
  id: string;
  title: string;
  dueDate: string;
  dueDateArabic: string;
  status: string;
  priority: string;
}

export interface MatterSummaryTaskRow {
  id: string;
  title: string;
  dueDate: string | null;
  dueDateArabic: string;
  status: string;
  priority: string;
}

export interface MatterSummaryReportData {
  kind: 'MATTER_SUMMARY';
  meta: ReportMeta;
  matter: MatterDTO;
  hearings: MatterSummaryHearingRow[];
  deadlines: MatterSummaryDeadlineRow[];
  tasks: MatterSummaryTaskRow[];
  financeSummary: MatterFinanceSummaryDTO | null;
  documents: DocumentDTO[];
  truncationWarnings?: string[];
}

export interface AdministrativeReceiptReportData {
  kind: 'ADMINISTRATIVE_RECEIPT';
  meta: ReportMeta;
  receipt: ReceiptDTO;
}

export interface ClientStatementReportData {
  kind: 'CLIENT_STATEMENT';
  meta: ReportMeta;
  statement: ClientStatementDTO;
  dateFrom: string | null;
  dateTo: string | null;
  filteredTransactions: ClientStatementDTO['transactions'];
  filteredOutCount: number;
}

export interface MatterArchiveZipData {
  kind: 'MATTER_ARCHIVE_ZIP';
  meta: ReportMeta;
  summary: MatterSummaryReportData;
  readyDocuments: Array<{
    documentId: string;
    versionId: string;
    title: string;
    originalFileName: string;
    mimeType: string;
    sizeBytes: number;
  }>;
  totalReadyDocumentsCount: number;
  totalReadyDocumentsBytes: number;
  unavailableDocumentsCount: number;
  documentsIntentionallyExcluded: boolean;
  documentsAccessRestricted: boolean;
  documentsPage: number;
  documentsPageSize: number;
  documentsTotalPages: number;
  estimatedDocumentsBytes: number;
  maxArchiveDocuments: number;
  maxArchiveBytes: number;
  exceedsDocumentCountLimit: boolean;
  exceedsByteLimit: boolean;
  exceedsArchiveLimit: boolean;
  isPartialSelection: boolean;
  selectedDocumentIds: string[] | null;
  inventorySnapshotHash?: string;
}

export type AuthorizedReportData =
  | HearingListReportData
  | MatterSummaryReportData
  | AdministrativeReceiptReportData
  | ClientStatementReportData
  | MatterArchiveZipData;

export interface ReportPreviewDTO {
  reportType: ExportReportType;
  meta: ReportMeta;
  data: AuthorizedReportData;
  supportedFormats: ExportFormat[];
  privacyNotice: string;
}

export interface ExportJobDTO {
  id: string;
  reportType: ExportReportType;
  format: ExportFormat;
  status: ExportJobStatus;
  requestedById: string;
  requestedByName: string;
  scope: Record<string, unknown>;
  filterSummary: string;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  attemptCount: number;
  lastError: string | null;
  readyAt: string | null;
  expiresAt: string | null;
  cleanedUpAt: string | null;
  createdAt: string;
  updatedAt: string;
  downloadAvailable: boolean;
  privacyNotice: string;
}

export class ExportValidationError extends Error {
  public readonly code = 'VALIDATION_ERROR';
  public readonly fieldErrors?: Record<string, string>;

  constructor(message: string, fieldErrors?: Record<string, string>) {
    super(message);
    this.name = 'ExportValidationError';
    this.fieldErrors = fieldErrors;
  }
}

export class ExportNotFoundError extends Error {
  public readonly code = 'NOT_FOUND';

  constructor(message = 'طلب التصدير المطلوب غير موجود.') {
    super(message);
    this.name = 'ExportNotFoundError';
  }
}

export class ExportNotReadyError extends Error {
  public readonly code = 'EXPORT_NOT_READY';

  constructor(message = 'ملف التصدير غير جاهز للتحميل بعد.') {
    super(message);
    this.name = 'ExportNotReadyError';
  }
}

export class ExportExpiredError extends Error {
  public readonly code = 'EXPORT_EXPIRED';

  constructor(message = 'انتهت صلاحية ملف التصدير (24 ساعة). يرجى إعادة الإنشاء.') {
    super(message);
    this.name = 'ExportExpiredError';
  }
}

export class ExportConflictError extends Error {
  public readonly code = 'CONFLICT';

  constructor(message = 'حالة طلب التصدير لا تسمح بهذه العملية حالياً.') {
    super(message);
    this.name = 'ExportConflictError';
  }
}

export class ExportStorageError extends Error {
  public readonly code = 'STORAGE_ERROR';

  constructor(message = 'تعذر حفظ أو قراءة ملف التصدير من التخزين الخاص.') {
    super(message);
    this.name = 'ExportStorageError';
  }
}

export class ExportRenderError extends Error {
  public readonly code = 'RENDER_ERROR';

  constructor(message = 'تعذر إنشاء ملف التصدير المطلوب.') {
    super(message);
    this.name = 'ExportRenderError';
  }
}