import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { DocumentScanStatus, DocumentType } from '@/modules/documents/document-types';

export const DEFAULT_PICKER_LIMIT = 25;
export const MAX_PICKER_LIMIT = 50;
export const MAX_PICKER_PAGE = 1000;
export const MAX_PICKER_QUERY_LEN = 120;

export const MATTER_PICKER_CONTEXTS = [
  'productivity',
  'finance_write',
  'finance_filter',
  'reports_active',
  'reports_all',
] as const;
export type MatterPickerContext = (typeof MATTER_PICKER_CONTEXTS)[number];

export const PARTY_PICKER_CONTEXTS = [
  'finance_payer',
  'finance_statement',
  'reports_client',
] as const;
export type PartyPickerContext = (typeof PARTY_PICKER_CONTEXTS)[number];

export const COURT_PICKER_CONTEXTS = ['reports'] as const;
export type CourtPickerContext = (typeof COURT_PICKER_CONTEXTS)[number];

export interface PickerPageDTO<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export interface PickerResolveDTO<T> {
  item: T | null;
}

export interface ProductivityMatterPickerItemDTO {
  id: string;
  fileCode: string;
  title: string;
  status: string;
  primaryClientName?: string | null;
  proceedings: Array<{
    id: string;
    label: string;
    courtId: string;
    courtName: string;
  }>;
}

export interface FinanceMatterPickerItemDTO {
  matterId: string;
  fileCode: string;
  title: string;
  status: string;
  archived?: boolean;
  clients: Array<{
    clientMatterPartyId: string;
    partyId: string;
    partyName: string;
    isPrimaryContact: boolean;
    billingEnabled: boolean;
  }>;
}

export interface ReportMatterPickerItemDTO {
  id: string;
  fileCode: string;
  title: string;
  status: string;
  archived: boolean;
  primaryClientName?: string | null;
}

export interface PartyPickerItemDTO {
  id: string;
  name: string;
  kind: 'PERSON' | 'ORGANIZATION';
  archived: boolean;
  primaryMatterFileCode?: string | null;
  activeClientMatterCount?: number;
}

export interface CourtPickerItemDTO {
  id: string;
  name: string;
  nameAr: string;
  code: string | null;
  isActive: boolean;
}

export interface ReceiptPickerItemDTO {
  id: string;
  receiptNumber: string;
  payerName: string;
  amountPiastres: string;
  issuedAt: string;
}

export interface DeadlineDocumentPickerItemDTO {
  id: string;
  title: string;
  documentType: DocumentType;
  currentVersionId: string | null;
  scanStatus: DocumentScanStatus;
  scanStatusLabel: string;
  proceedingId: string | null;
  hearingId: string | null;
  archived: boolean;
}

export interface PickerQueryOptions {
  prisma?: PrismaClient | Prisma.TransactionClient;
  onQuery?: (label: string) => void;
  includeArchived?: boolean;
}

export class PickerValidationError extends Error {
  public readonly code = 'VALIDATION_ERROR' as const;
  public readonly fieldErrors?: Record<string, string>;

  constructor(message = 'معاملات البحث أو العرض غير صالحة.', fieldErrors?: Record<string, string>) {
    super(message);
    this.name = 'PickerValidationError';
    if (fieldErrors) {
      this.fieldErrors = fieldErrors;
    }
  }
}

export class PickerNotFoundError extends Error {
  public readonly code = 'NOT_FOUND' as const;

  constructor(message = 'السجل المطلوب غير موجود.') {
    super(message);
    this.name = 'PickerNotFoundError';
  }
}

const basePickerFields = {
  q: z
    .string()
    .trim()
    .max(MAX_PICKER_QUERY_LEN, `عبارة البحث لا تتجاوز ${MAX_PICKER_QUERY_LEN} حرفاً.`)
    .optional(),
  page: z
    .number()
    .int('رقم الصفحة يجب أن يكون عدداً صحيحاً.')
    .min(1, 'رقم الصفحة يجب أن يبدأ من 1.')
    .max(MAX_PICKER_PAGE, `رقم الصفحة لا يتجاوز ${MAX_PICKER_PAGE}.`)
    .optional(),
  limit: z
    .number()
    .int('حجم الصفحة يجب أن يكون عدداً صحيحاً.')
    .min(1, 'حجم الصفحة يجب أن يكون 1 على الأقل.')
    .max(MAX_PICKER_LIMIT, `حجم الصفحة لا يتجاوز ${MAX_PICKER_LIMIT}.`)
    .optional(),
  id: z.string().uuid('معرف السجل غير صالح.').optional(),
};

function rejectIdWithSearchOrPage(
  data: { id?: string; q?: string; page?: number },
  ctx: z.RefinementCtx
): void {
  if (data.id === undefined) return;
  if (data.q !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['q'],
      message: 'لا يمكن الجمع بين البحث النصي وتحديد معرف سجل مباشر.',
    });
  }
  if (data.page !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['page'],
      message: 'لا يمكن الجمع بين رقم الصفحة وتحديد معرف سجل مباشر.',
    });
  }
}

export const matterPickerQuerySchema = z
  .object({
    context: z.enum(MATTER_PICKER_CONTEXTS, { message: 'سياق البحث عن الملفات غير صالح.' }),
    includeArchived: z.boolean().optional(),
    ...basePickerFields,
  })
  .strict()
  .superRefine(rejectIdWithSearchOrPage)
  .transform((data) => ({
    ...data,
    includeArchived: data.includeArchived ?? data.context === 'reports_all',
    page: data.page ?? 1,
    limit: data.limit ?? DEFAULT_PICKER_LIMIT,
  }));

export const partyPickerQuerySchema = z
  .object({
    context: z.enum(PARTY_PICKER_CONTEXTS, { message: 'سياق البحث عن الأطراف غير صالح.' }),
    includeArchived: z.boolean().optional(),
    ...basePickerFields,
  })
  .strict()
  .superRefine(rejectIdWithSearchOrPage)
  .transform((data) => ({
    ...data,
    includeArchived: data.includeArchived ?? false,
    page: data.page ?? 1,
    limit: data.limit ?? DEFAULT_PICKER_LIMIT,
  }));

export const courtPickerQuerySchema = z
  .object({
    context: z.enum(COURT_PICKER_CONTEXTS, { message: 'سياق البحث عن المحاكم غير صالح.' }).optional(),
    includeInactive: z.boolean().optional(),
    ...basePickerFields,
  })
  .strict()
  .superRefine(rejectIdWithSearchOrPage)
  .transform((data) => ({
    ...data,
    context: data.context ?? ('reports' as const),
    includeInactive: data.includeInactive ?? false,
    page: data.page ?? 1,
    limit: data.limit ?? DEFAULT_PICKER_LIMIT,
  }));

export const receiptPickerQuerySchema = z
  .object({
    ...basePickerFields,
  })
  .strict()
  .superRefine(rejectIdWithSearchOrPage)
  .transform((data) => ({
    ...data,
    page: data.page ?? 1,
    limit: data.limit ?? DEFAULT_PICKER_LIMIT,
  }));

export const documentPickerQuerySchema = z
  .object({
    matterId: z.string().uuid('معرف ملف القضية غير صالح.'),
    proceedingId: z.string().uuid('معرف القيد القضائي غير صالح.').optional(),
    ...basePickerFields,
  })
  .strict()
  .superRefine(rejectIdWithSearchOrPage)
  .transform((data) => ({
    ...data,
    page: data.page ?? 1,
    limit: data.limit ?? DEFAULT_PICKER_LIMIT,
  }));

export type MatterPickerQueryInput = z.input<typeof matterPickerQuerySchema>;
export type ParsedMatterPickerQuery = z.output<typeof matterPickerQuerySchema>;

export type PartyPickerQueryInput = z.input<typeof partyPickerQuerySchema>;
export type ParsedPartyPickerQuery = z.output<typeof partyPickerQuerySchema>;

export type CourtPickerQueryInput = z.input<typeof courtPickerQuerySchema>;
export type ParsedCourtPickerQuery = z.output<typeof courtPickerQuerySchema>;

export type ReceiptPickerQueryInput = z.input<typeof receiptPickerQuerySchema>;
export type ParsedReceiptPickerQuery = z.output<typeof receiptPickerQuerySchema>;

export type DocumentPickerQueryInput = z.input<typeof documentPickerQuerySchema>;
export type ParsedDocumentPickerQuery = z.output<typeof documentPickerQuerySchema>;
