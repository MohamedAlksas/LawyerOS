import { z } from 'zod';
import { validateStrictCalendarDate } from '@/lib/cairo-date';
import {
  MAX_SCAN_PAGES_PER_JOB,
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  type ScannerColorMode,
  type ScannerDeviceCapabilities,
  type ScannerFaultCode,
  type ScannerPaperSize,
  type ScannerRotation,
  type ScannerRuntimePolicy,
  type ScannerRuntimeReasonCode,
  type ScannerSource,
} from '@/modules/scanner/types';
import {
  DocumentOriginalPresence,
  DocumentSensitivity,
  DocumentType,
  MAX_DOCUMENT_BYTES,
  type DocumentDTO,
} from './document-types';

export {
  MAX_SCAN_PAGES_PER_JOB,
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  type ScannerColorMode,
  type ScannerDeviceCapabilities,
  type ScannerFaultCode,
  type ScannerPaperSize,
  type ScannerRotation,
  type ScannerRuntimePolicy,
  type ScannerRuntimeReasonCode,
  type ScannerSource,
};

export const SCANNER_JOB_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const SCANNER_PAIRING_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours (bounded by session lifetime)
export const SCANNER_MAX_PAGES_PER_JOB = MAX_SCAN_PAGES_PER_JOB; // 50
export const SCANNER_MAX_TOTAL_BYTES = MAX_DOCUMENT_BYTES; // 25 MiB
export const SCANNER_DEFAULT_STALE_MS = 60 * 1000; // 60 seconds

export type ScannerJobState =
  | 'OPEN'
  | 'QUEUED_FOR_HELPER'
  | 'AWAITING_CAPTURE_START'
  | 'CAPTURING'
  | 'READY_FOR_REVIEW'
  | 'INTERRUPTED'
  | 'FINALIZING'
  | 'FINALIZED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface ScannerJobErrorDTO {
  code: string;
  messageAr: string;
  retryable: boolean;
}

export interface ScannerJobWarningDTO {
  code: ScannerFaultCode;
  messageAr: string;
  missingPageNumbers?: number[];
}

export interface ScannerJobSettingsDTO {
  source: ScannerSource;
  colorMode: ScannerColorMode;
  dpi: number;
  paperSize: ScannerPaperSize;
  duplex: boolean;
}

export interface ScannerPageDTO {
  id: string;
  pageNumber: number;
  orderIndex: number;
  mimeType: 'image/png' | 'image/jpeg';
  widthPx: number;
  heightPx: number;
  dpi: number;
  colorMode: ScannerColorMode;
  source: ScannerSource;
  rotation: ScannerRotation;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  previewUrl: string;
}

export interface ScannerPairingDTO {
  pairingId: string;
  deviceId: string;
  displayName: string;
  model: string;
  transport: ScannerDeviceCapabilities['transport'];
  isSynthetic: boolean;
  status: 'PAIRED' | 'REVOKED';
  pairedAt: string;
  expiresAt: string;
}

export interface ScannerRemoteBatchDTO {
  batchId: string;
  maxPages: number;
  capturedCount: number;
  expectedCount: number;
  leaseExpiresAt: string | null;
}

export interface ScannerPendingRemoteChallengeDTO {
  challengeId: string;
  status: 'OPEN' | 'PENDING_OWNER_CONFIRMATION';
  confirmationCode: string | null;
  claimedByLabel: string | null;
  claimedHelperVersion: string | null;
  expiresAt: string;
}

export interface ScannerRemoteDeviceSummaryDTO {
  deviceId: string;
  displayName: string;
  helperOnline: boolean;
  scannerOnline: boolean;
  driverAvailable: boolean;
  lastHeartbeatAt: string | null;
  helperVersion: string | null;
  protocolVersion: number | null;
  requiresWindowsPcOnline: true;
}

export interface ScannerStatusDTO {
  policy: ScannerRuntimePolicy;
  device: ScannerDeviceCapabilities;
  activePairing: ScannerPairingDTO | null;
  pairingRequired: boolean;
  pendingRemoteChallenge?: ScannerPendingRemoteChallengeDTO | null;
  remoteDevice?: ScannerRemoteDeviceSummaryDTO | null;
}

export interface ScannerJobDTO {
  jobId: string;
  state: ScannerJobState;
  version: number;
  actorId: string;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  proceedingId: string | null;
  proceedingLabel: string | null;
  deviceId: string;
  pairingId: string;
  isSynthetic: boolean;
  settings: ScannerJobSettingsDTO;
  pages: ScannerPageDTO[];
  totalPageBytes: number;
  maxTotalBytes: number;
  maxPages: number;
  warnings: ScannerJobWarningDTO[];
  lastError: ScannerJobErrorDTO | null;
  finalizedDocument: DocumentDTO | null;
  finalizedDocumentId: string | null;
  finalizeIdempotencyKey: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  remoteBatch?: ScannerRemoteBatchDTO | null;
}

export interface FinalizeScanJobResultDTO {
  job: ScannerJobDTO;
  document: DocumentDTO;
}

export interface ScannerUiConfig {
  enabled: boolean;
  mode: 'disabled' | 'simulator' | 'ricoh_twain_helper' | 'remote_windows_helper';
  isSyntheticSimulator: boolean;
  reasonCode: ScannerRuntimeReasonCode;
  messageAr: string;
}

export function toScannerUiConfig(policy: ScannerRuntimePolicy): ScannerUiConfig {
  return {
    enabled: policy.enabled,
    mode: policy.mode,
    isSyntheticSimulator: policy.isSyntheticSimulator,
    reasonCode: policy.reasonCode,
    messageAr: policy.messageAr,
  };
}

export class ScannerDisabledError extends Error {
  public readonly reasonCode: ScannerRuntimeReasonCode;

  constructor(
    message = 'ميزة المسح الضوئي المباشر معطّلة حالياً وفق سياسة التشغيل.',
    reasonCode: ScannerRuntimeReasonCode = 'ADAPTER_DISABLED'
  ) {
    super(message);
    this.name = 'ScannerDisabledError';
    this.reasonCode = reasonCode;
  }
}

export class ScannerDeviceError extends Error {
  public readonly faultCode: ScannerFaultCode;
  public readonly retryable: boolean;
  public readonly capturedBeforeError?: number;

  constructor(
    faultCode: ScannerFaultCode,
    message: string,
    retryable = false,
    capturedBeforeError?: number
  ) {
    super(message);
    this.name = 'ScannerDeviceError';
    this.faultCode = faultCode;
    this.retryable = retryable;
    this.capturedBeforeError = capturedBeforeError;
  }
}

export class ScannerPairingRequiredError extends Error {
  constructor(message = 'يجب إقران الماسح الضوئي بهذه الجلسة قبل بدء عملية المسح.') {
    super(message);
    this.name = 'ScannerPairingRequiredError';
  }
}

export class ScannerJobNotFoundError extends Error {
  constructor(message = 'جلسة المسح الضوئي المطلوبة غير موجودة.') {
    super(message);
    this.name = 'ScannerJobNotFoundError';
  }
}

export class ScannerTransientStorageError extends Error {
  public readonly code = 'SCANNER_STORAGE_BUSY' as const;
  public readonly retryable = true as const;

  constructor(
    message = 'بيانات جلسة المسح الضوئي قيد التحديث حالياً. يرجى إعادة المحاولة بعد لحظة.'
  ) {
    super(message);
    this.name = 'ScannerTransientStorageError';
  }
}

export class ScannerJobBindingMismatchError extends Error {
  public readonly code: 'FORBIDDEN' | 'SCANNER_JOB_BINDING_MISMATCH';
  public readonly statusCode: 403 | 409;

  constructor(
    message = 'ارتباط جلسة المسح الضوئي لا يطابق الملف أو الجلسة الحالية.',
    code: 'FORBIDDEN' | 'SCANNER_JOB_BINDING_MISMATCH' = 'SCANNER_JOB_BINDING_MISMATCH',
    statusCode: 403 | 409 = 409
  ) {
    super(message);
    this.name = 'ScannerJobBindingMismatchError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ScannerPageMutationError extends Error {
  constructor(message = 'تعذر تنفيذ التعديل المطلوب على صفحات المسح الضوئي.') {
    super(message);
    this.name = 'ScannerPageMutationError';
  }
}

const scannerSourceSchema = z.enum(['FLATBED', 'ADF'], {
  message: 'مصدر المسح غير صالح (المسموح: FLATBED أو ADF).',
});

const scannerColorModeSchema = z.enum(['COLOR', 'GRAYSCALE', 'MONOCHROME'], {
  message: 'وضع الألوان غير صالح.',
});

const scannerPaperSizeSchema = z.enum(['A4', 'LETTER', 'LEGAL'], {
  message: 'مقاس الورق غير صالح.',
});

const scannerDpiSchema = z
  .number({ message: 'دقة المسح (DPI) مطلوبة كعدد صحيح.' })
  .int('دقة المسح (DPI) يجب أن تكون عدداً صحيحاً.')
  .refine((v) => v === 150 || v === 200 || v === 300 || v === 600, {
    message: 'دقة المسح (DPI) غير مدعومة (المسموح: 150، 200، 300، 600).',
  });

const scannerFaultCodeSchema = z.enum([
  'DEVICE_OFFLINE',
  'MISSING_DRIVER',
  'UNPAIRED_DEVICE',
  'PAPER_JAM',
  'DISCONNECT_DURING_TRANSFER',
  'MISSING_PAGE_DROP',
  'OVERSIZED_PAGE',
  'CORRUPT_PAGE_BYTES',
  'UNSUPPORTED_CAPABILITY',
  'CANCELLED',
  'UNSUPPORTED_BROWSER',
]);

const strictCalendarDateSchema = z.string().refine((val) => validateStrictCalendarDate(val), {
  message: 'تاريخ غير صالح في التقويم (يجب أن يكون بصيغة YYYY-MM-DD وتاريخ حقيقي).',
});

export const pairScannerSchema = z
  .object({
    deviceId: z
      .string()
      .trim()
      .min(1, 'معرف الماسح الضوئي مطلوب.')
      .max(120, 'معرف الماسح الضوئي طويل جداً.'),
    pairingCode: z
      .string()
      .trim()
      .min(6, 'رمز الاقتران يجب ألا يقل عن 6 أحرف.')
      .max(64, 'رمز الاقتران لا يتجاوز 64 حرفاً.')
      .optional(),
  })
  .strict();

export const createScanJobSchema = z
  .object({
    pairingId: z.string().uuid('معرف اقتران الماسح الضوئي غير صالح.'),
    matterId: z.string().uuid('معرف ملف القضية غير صالح.'),
    proceedingId: z.string().uuid('معرف القيد القضائي غير صالح.').nullable().optional(),
    source: scannerSourceSchema,
    colorMode: scannerColorModeSchema,
    dpi: scannerDpiSchema,
    paperSize: scannerPaperSizeSchema,
    duplex: z.boolean().optional().default(false),
  })
  .strict();

export const captureScanBatchSchema = z
  .object({
    expectedJobVersion: z
      .number({ message: 'رقم إصدار جلسة المسح المتوقع مطلوب.' })
      .int('رقم إصدار جلسة المسح المتوقع يجب أن يكون عدداً صحيحاً.')
      .positive('رقم إصدار جلسة المسح المتوقع يجب أن يكون موجباً.'),
    expectedMatterId: z.string().uuid('معرف ملف القضية المتوقع غير صالح.'),
    expectedProceedingId: z.string().uuid('معرف القيد القضائي المتوقع غير صالح.').nullable().optional(),
    source: scannerSourceSchema.optional(),
    colorMode: scannerColorModeSchema.optional(),
    dpi: scannerDpiSchema.optional(),
    paperSize: scannerPaperSizeSchema.optional(),
    duplex: z.boolean().optional(),
    pageCount: z
      .number({ message: 'عدد الصفحات المطلوب سحبها مطلوب.' })
      .int('عدد الصفحات يجب أن يكون عدداً صحيحاً.')
      .min(1, 'يجب سحب صفحة واحدة على الأقل.')
      .max(
        RICOH_SP3500SF_MAX_ADF_SHEETS,
        `سعة المُغذّي التلقائي (ADF) لا تتجاوز ${RICOH_SP3500SF_MAX_ADF_SHEETS} ورقة لكل عملية سحب.`
      ),
    simulatedFault: scannerFaultCodeSchema.optional(),
  })
  .strict();

const mutateBaseFields = {
  expectedJobVersion: z
    .number({ message: 'رقم إصدار جلسة المسح المتوقع مطلوب.' })
    .int('رقم إصدار جلسة المسح المتوقع يجب أن يكون عدداً صحيحاً.')
    .positive('رقم إصدار جلسة المسح المتوقع يجب أن يكون موجباً.'),
  expectedPageCount: z
    .number({ message: 'عدد الصفحات المتوقع مطلوب.' })
    .int('عدد الصفحات المتوقع يجب أن يكون عدداً صحيحاً.')
    .min(0, 'عدد الصفحات المتوقع لا يمكن أن يكون سالباً.')
    .max(SCANNER_MAX_PAGES_PER_JOB, `عدد الصفحات لا يتجاوز ${SCANNER_MAX_PAGES_PER_JOB}.`),
  expectedMatterId: z.string().uuid('معرف ملف القضية المتوقع غير صالح.'),
  expectedProceedingId: z.string().uuid('معرف القيد القضائي المتوقع غير صالح.').nullable().optional(),
};

export const mutateScanPagesSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('REORDER'),
      ...mutateBaseFields,
      pageIds: z
        .array(z.string().uuid('معرف الصفحة غير صالح.'))
        .min(1, 'قائمة ترتيب الصفحات لا يمكن أن تكون فارغة.')
        .max(SCANNER_MAX_PAGES_PER_JOB, `عدد الصفحات لا يتجاوز ${SCANNER_MAX_PAGES_PER_JOB}.`),
    })
    .strict(),
  z
    .object({
      action: z.literal('ROTATE'),
      ...mutateBaseFields,
      pageId: z.string().uuid('معرف الصفحة غير صالح.'),
      deltaDegrees: z.union([z.literal(90), z.literal(180), z.literal(270)], {
        message: 'زاوية التدوير غير صالحة (المسموح: 90 أو 180 أو 270 درجة).',
      }),
    })
    .strict(),
  z
    .object({
      action: z.literal('DELETE'),
      ...mutateBaseFields,
      pageId: z.string().uuid('معرف الصفحة غير صالح.'),
    })
    .strict(),
  z
    .object({
      action: z.literal('RESCAN'),
      ...mutateBaseFields,
      pageId: z.string().uuid('معرف الصفحة غير صالح.'),
      source: scannerSourceSchema.optional(),
      colorMode: scannerColorModeSchema.optional(),
      dpi: scannerDpiSchema.optional(),
      paperSize: scannerPaperSizeSchema.optional(),
      simulatedFault: scannerFaultCodeSchema.optional(),
    })
    .strict(),
]);

export const finalizeScanJobSchema = z
  .object({
    expectedJobVersion: z
      .number({ message: 'رقم إصدار جلسة المسح المتوقع مطلوب.' })
      .int('رقم إصدار جلسة المسح المتوقع يجب أن يكون عدداً صحيحاً.')
      .positive('رقم إصدار جلسة المسح المتوقع يجب أن يكون موجباً.'),
    expectedPageCount: z
      .number({ message: 'عدد الصفحات المتوقع مطلوب.' })
      .int('عدد الصفحات المتوقع يجب أن يكون عدداً صحيحاً.')
      .min(1, 'يجب تضمين صفحة واحدة على الأقل قبل الاعتماد.')
      .max(SCANNER_MAX_PAGES_PER_JOB, `عدد الصفحات لا يتجاوز ${SCANNER_MAX_PAGES_PER_JOB}.`),
    expectedMatterId: z.string().uuid('معرف ملف القضية المتوقع غير صالح.'),
    expectedProceedingId: z.string().uuid('معرف القيد القضائي المتوقع غير صالح.').nullable().optional(),
    title: z
      .string()
      .trim()
      .min(1, 'عنوان المستند مطلوب.')
      .max(200, 'عنوان المستند لا يتجاوز 200 حرف.'),
    documentType: z.nativeEnum(DocumentType, { message: 'نوع المستند غير صالح.' }),
    documentDate: strictCalendarDateSchema.nullable().optional(),
    description: z.string().trim().max(2000, 'الوصف لا يتجاوز 2000 حرف.').nullable().optional(),
    tags: z
      .array(z.string().trim().min(1, 'الوسم لا يمكن أن يكون فارغاً.').max(50, 'الوسم لا يتجاوز 50 حرفاً.'))
      .max(20, 'الحد الأقصى للوسوم هو 20 وسماً.')
      .optional()
      .default([]),
    originalLocation: z
      .string()
      .trim()
      .max(300, 'مكان الأصل الورقي لا يتجاوز 300 حرف.')
      .nullable()
      .optional(),
    originalPresent: z
      .nativeEnum(DocumentOriginalPresence, { message: 'حالة وجود الأصل غير صالحة.' })
      .optional()
      .default('UNKNOWN'),
    sensitivity: z
      .nativeEnum(DocumentSensitivity, { message: 'درجة حساسية المستند غير صالحة.' })
      .optional()
      .default('CONFIDENTIAL'),
    confirmed: z.literal(true, {
      message: 'يجب تأكيد مراجعة الصفحات والملف المرتبط قبل اعتماد المستند.',
    }),
    confirmDuplicate: z.boolean().optional().default(false),
    idempotencyKey: z
      .string()
      .trim()
      .min(1, 'مفتاح منع التكرار مطلوب.')
      .max(128, 'مفتاح منع التكرار طويل جداً.'),
  })
  .strict();

export const cancelScanJobSchema = z
  .object({
    expectedJobVersion: z
      .number()
      .int('رقم إصدار جلسة المسح المتوقع يجب أن يكون عدداً صحيحاً.')
      .positive('رقم إصدار جلسة المسح المتوقع يجب أن يكون موجباً.')
      .optional(),
    expectedMatterId: z.string().uuid('معرف ملف القضية المتوقع غير صالح.').optional(),
  })
  .strict();

export const createRemotePairingChallengeSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1, 'اسم الجهاز لا يمكن أن يكون فارغاً.')
      .max(120, 'اسم الجهاز طويل جداً.')
      .optional(),
  })
  .strict();

export const confirmRemotePairingChallengeSchema = z
  .object({
    challengeId: z.string().uuid('معرف طلب الاقتران غير صالح.'),
    action: z.enum(['CONFIRM', 'REJECT'], {
      message: 'إجراء التأكيد غير صالح (المسموح: CONFIRM أو REJECT).',
    }),
    displayName: z
      .string()
      .trim()
      .min(1, 'اسم الجهاز لا يمكن أن يكون فارغاً.')
      .max(120, 'اسم الجهاز طويل جداً.')
      .optional(),
  })
  .strict();

export type PairScannerInput = z.infer<typeof pairScannerSchema>;
export type CreateScanJobInput = z.infer<typeof createScanJobSchema>;
export type CaptureScanBatchInput = z.infer<typeof captureScanBatchSchema>;
export type MutateScanPagesInput = z.infer<typeof mutateScanPagesSchema>;
export type FinalizeScanJobInput = z.infer<typeof finalizeScanJobSchema>;
export type CancelScanJobInput = z.infer<typeof cancelScanJobSchema>;
export type CreateRemotePairingChallengeInput = z.infer<typeof createRemotePairingChallengeSchema>;
export type ConfirmRemotePairingChallengeInput = z.infer<typeof confirmRemotePairingChallengeSchema>;
