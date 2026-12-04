import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import {
  ExpenseCategory,
  ExpenseFunding,
  FeeAgreementStatus,
  FeeChargingMethod,
  MoneyAccountType,
  MoneyAllocationAction,
  MoneyLineSide,
  MoneyTransactionKind,
  MoneyTransactionStatus,
  PaymentMethod,
} from '@prisma/client';
import { validateStrictCalendarDate } from '@/lib/cairo-date';
import { normalizeArabicDigits } from '@/lib/normalization';

export {
  ExpenseCategory,
  ExpenseFunding,
  FeeAgreementStatus,
  FeeChargingMethod,
  MoneyAccountType,
  MoneyAllocationAction,
  MoneyLineSide,
  MoneyTransactionKind,
  MoneyTransactionStatus,
  PaymentMethod,
};

export const EGP_CURRENCY = 'EGP' as const;
export const ADMINISTRATIVE_RECEIPT_NOTICE_AR =
  'إيصال تحصيل إداري — للاستخدام الداخلي بالمكتب وليس مستنداً ضريبياً.';

export const SUPPORTED_T13_TRANSACTION_KINDS = ['FEE_PAYMENT'] as const;
export const SUPPORTED_FINANCE_TRANSACTION_KINDS = [
  'FEE_PAYMENT',
  'REIMBURSABLE_EXPENSE',
  'EXPENSE_REIMBURSEMENT',
  'ADVANCE_RECEIPT',
  'ADVANCE_SPEND',
  'ADVANCE_TO_FEE',
] as const;
export const DOCUMENTED_FUTURE_TRANSACTION_KINDS = [
  'FEE_CHARGE',
  'MIXED_RECEIPT',
  'REFUND',
  'REVERSAL',
  'OPENING_BALANCE',
  'FEE_ADJUSTMENT',
] as const;

export const MAX_FINANCE_PAGE = 100;
export const MAX_FINANCE_LIMIT = 100;
export const MAX_PIASTRE_AMOUNT = 10_000_000_000_000_000n;
const MAX_AMOUNT_INPUT_LENGTH = 32;

export class FinanceValidationError extends Error {
  fieldErrors?: Record<string, string>;
  code?: string;

  constructor(message: string, fieldErrors?: Record<string, string>, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'FinanceValidationError';
    this.fieldErrors = fieldErrors;
    this.code = code;
  }
}

export class UnsupportedTransactionKindError extends Error {
  readonly code = 'UNSUPPORTED_TRANSACTION_KIND' as const;
  constructor(message = 'نوع الحركة المالية غير مدعوم في هذه المرحلة.') {
    super(message);
    this.name = 'UnsupportedTransactionKindError';
  }
}

export class ExcessAllocationError extends Error {
  readonly code = 'EXCESS_OVERPAYMENT' as const;
  constructor(
    message = 'المبلغ المطلوب يتجاوز الرصيد المستحق على القسط. لا يتم تحويل الفائض تلقائياً إلى دفعة مقدمة.'
  ) {
    super(message);
    this.name = 'ExcessAllocationError';
  }
}

export class InsufficientAdvanceError extends Error {
  readonly code = 'INSUFFICIENT_ADVANCE' as const;
  constructor(
    message = 'رصيد الدفعة المقدمة المتاح للموكل في هذا الملف غير كافٍ لتغطية المبلغ المطلوب.'
  ) {
    super(message);
    this.name = 'InsufficientAdvanceError';
  }
}

export class ImmutablePostedRecordError extends Error {
  readonly code = 'IMMUTABLE_POSTED_RECORD' as const;
  constructor(
    message = 'السجلات المالية المرحلة غير قابلة للتعديل أو الحذف. استخدم مسار التصحيح المعتمد عند توفره.'
  ) {
    super(message);
    this.name = 'ImmutablePostedRecordError';
  }
}

export class ScopeMismatchError extends Error {
  readonly code = 'CROSS_MATTER_LINK_FORBIDDEN' as const;
  constructor(message = 'البند أو الموكل المحدد لا يتبع نفس ملف القضية أو الموكل المسؤول.') {
    super(message);
    this.name = 'ScopeMismatchError';
  }
}

export class ConcurrencyConflictError extends Error {
  readonly code = 'CONCURRENCY_CONFLICT' as const;
  constructor(message = 'تم تعديل السجل بواسطة مستخدم آخر. يرجى إعادة التحميل والمحاولة مرة أخرى.') {
    super(message);
    this.name = 'ConcurrencyConflictError';
  }
}

export class NotFoundError extends Error {
  readonly code = 'NOT_FOUND' as const;
  constructor(message = 'السجل المالي المطلوب غير موجود.') {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class MatterArchivedError extends Error {
  readonly code = 'MATTER_ARCHIVED' as const;
  constructor(message = 'ملف القضية مؤرشف ولا يمكن تسجيل عمليات مالية جديدة عليه.') {
    super(message);
    this.name = 'MatterArchivedError';
  }
}

export class AlreadyPostedError extends Error {
  readonly code = 'ALREADY_POSTED' as const;
  constructor(message = 'تم ترحيل هذا الاتفاق بالفعل ولا يمكن تعديله أو اعتماده مرة أخرى.') {
    super(message);
    this.name = 'AlreadyPostedError';
  }
}

export class UnsupportedTransitionError extends Error {
  readonly code = 'UNSUPPORTED_TRANSITION' as const;
  constructor(message = 'الانتقال المطلوب لحالة الاتفاق المالي غير مسموح به.') {
    super(message);
    this.name = 'UnsupportedTransitionError';
  }
}

export class UnauthorizedError extends Error {
  readonly code = 'UNAUTHENTICATED' as const;
  constructor(message = 'غير مصرح. يرجى تسجيل الدخول أولاً.') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export type FinanceActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: string; code: string; fieldErrors?: Record<string, string> };

export interface FinanceExecutionOptions {
  simulateFailure?: boolean;
  prismaOverride?: PrismaClient;
}

/**
 * Parses a positive integer amount in EGP piastres (BigInt > 0n).
 * Accepts Arabic-Indic / Persian / Latin digit strings, BigInt, or safe positive integers.
 * Explicitly rejects floats, decimals, zero, negative numbers, and invalid text.
 */
export function parsePositivePiastres(value: unknown, fieldName = 'amountPiastres'): bigint {
  if (typeof value === 'bigint') {
    if (value <= 0n) {
      throw new FinanceValidationError('المبلغ يجب أن يكون أكبر من صفر.', {
        [fieldName]: 'المبلغ يجب أن يكون أكبر من صفر',
      });
    }
    if (value > MAX_PIASTRE_AMOUNT) {
      throw new FinanceValidationError('المبلغ يتجاوز الحد الأقصى المسموح به.', {
        [fieldName]: 'المبلغ يتجاوز الحد الأقصى المسموح به',
      });
    }
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
      throw new FinanceValidationError('قيمة المبلغ بالقروش يجب أن تكون رقماً صحيحاً بدون كسور.', {
        [fieldName]: 'ممنوع استخدام الأرقام العشرية (Floats) لقيمة القروش',
      });
    }
    if (value <= 0) {
      throw new FinanceValidationError('المبلغ يجب أن يكون أكبر من صفر.', {
        [fieldName]: 'المبلغ يجب أن يكون أكبر من صفر',
      });
    }
    const parsed = BigInt(value);
    if (parsed > MAX_PIASTRE_AMOUNT) {
      throw new FinanceValidationError('المبلغ يتجاوز الحد الأقصى المسموح به.', {
        [fieldName]: 'المبلغ يتجاوز الحد الأقصى المسموح به',
      });
    }
    return parsed;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > MAX_AMOUNT_INPUT_LENGTH) {
      throw new FinanceValidationError('المبلغ يتجاوز الحد الأقصى المسموح به.', {
        [fieldName]: 'طول المبلغ النصي يتجاوز الحد الأقصى المسموح به',
      });
    }
    const normalized = normalizeArabicDigits(trimmed);
    if (!/^\d+$/.test(normalized)) {
      throw new FinanceValidationError('صيغة المبلغ بالقروش غير صالحة (يجب أن تكون أرقاماً صحيحة موجبة).', {
        [fieldName]: 'أدخل مبلغاً صحيحاً موجباً بالقروش بدون علامات عشرية أو سالبة',
      });
    }
    const parsed = BigInt(normalized);
    if (parsed <= 0n) {
      throw new FinanceValidationError('المبلغ يجب أن يكون أكبر من صفر.', {
        [fieldName]: 'المبلغ يجب أن يكون أكبر من صفر',
      });
    }
    if (parsed > MAX_PIASTRE_AMOUNT) {
      throw new FinanceValidationError('المبلغ يتجاوز الحد الأقصى المسموح به.', {
        [fieldName]: 'المبلغ يتجاوز الحد الأقصى المسموح به',
      });
    }
    return parsed;
  }

  throw new FinanceValidationError('صيغة المبلغ غير صالحة.', {
    [fieldName]: 'المبلغ مطلوب بصيغة نصية أو رقمية صحيحة',
  });
}

/**
 * Parses a human-entered EGP string (e.g. "15000", "١٥٠٠٠", "5000.25", "٥٠٠٠٫٢٥", "15,000")
 * into exact BigInt piastres without using floating-point arithmetic.
 */
export function parseEgpToPiastres(value: unknown, fieldName = 'amountEgp'): bigint {
  if (typeof value !== 'string') {
    throw new FinanceValidationError('مبلغ الجنيه المصري يجب أن يُرسل كنص لتجنب أخطاء الكسور العائمة.', {
      [fieldName]: 'أدخل المبلغ كنص صالح',
    });
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new FinanceValidationError('المبلغ مطلوب.', {
      [fieldName]: 'المبلغ مطلوب',
    });
  }
  if (trimmed.length > MAX_AMOUNT_INPUT_LENGTH) {
    throw new FinanceValidationError('المبلغ يتجاوز الحد الأقصى المسموح به.', {
      [fieldName]: 'طول المبلغ النصي يتجاوز الحد الأقصى المسموح به',
    });
  }

  // Normalize Arabic-Indic/Persian digits, Arabic decimal separator (٫), and Arabic thousands separator (٬)
  let normalized = normalizeArabicDigits(trimmed)
    .replace(/\u066B/g, '.')
    .replace(/\u066C/g, ',');

  // Strip valid comma thousands grouping only when unambiguous (e.g., 15,000 or 1,250,000.50)
  if (/^[1-9]\d{0,2}(,\d{3})+(\.\d{1,2})?$/.test(normalized)) {
    normalized = normalized.replace(/,/g, '');
  }

  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    throw new FinanceValidationError(
      'صيغة المبلغ بالجنيه غير صالحة (أدخل رقماً موجباً بحد أقصى منزلتين عشريتين للقروش).',
      {
        [fieldName]: 'صيغة غير صالحة؛ يسمح برقم موجب مع قرشين كحد أقصى',
      }
    );
  }

  const [wholePart, fracPart = ''] = normalized.split('.');
  const paddedFrac = fracPart.padEnd(2, '0');
  const piastres = BigInt(wholePart) * 100n + BigInt(paddedFrac);

  if (piastres <= 0n) {
    throw new FinanceValidationError('المبلغ يجب أن يكون أكبر من صفر.', {
      [fieldName]: 'المبلغ يجب أن يكون أكبر من صفر',
    });
  }
  if (piastres > MAX_PIASTRE_AMOUNT) {
    throw new FinanceValidationError('المبلغ يتجاوز الحد الأقصى المسموح به.', {
      [fieldName]: 'المبلغ يتجاوز الحد الأقصى المسموح به',
    });
  }

  return piastres;
}

/**
 * Converts exact BigInt or string piastres to a machine-safe decimal EGP string (e.g. "15000.00")
 * using pure BigInt division/modulo.
 */
export function piastresToEgpDecimalString(piastres: bigint | string): string {
  const val = typeof piastres === 'bigint' ? piastres : BigInt(piastres);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 100n;
  const frac = abs % 100n;
  return `${neg ? '-' : ''}${whole.toString()}.${frac.toString().padStart(2, '0')}`;
}

/**
 * Formats exact BigInt or string piastres for Arabic operational display (e.g. "15,000 ج.م." or "15,000.50 ج.م.")
 * using pure BigInt math and string grouping.
 */
export function formatEgpPiastres(
  piastres: bigint | string,
  options: { showZeroDecimals?: boolean; includeCurrency?: boolean } = {}
): string {
  const { showZeroDecimals = false, includeCurrency = true } = options;
  const val = typeof piastres === 'bigint' ? piastres : BigInt(piastres);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 100n;
  const frac = abs % 100n;

  const wholeGrouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fracStr =
    frac > 0n || showZeroDecimals ? `.${frac.toString().padStart(2, '0')}` : '';
  const sign = neg ? '-' : '';
  return `${sign}${wholeGrouped}${fracStr}${includeCurrency ? ' ج.م.' : ''}`;
}

function tryParsePositivePiastresToString(value: unknown): string | null {
  try {
    return parsePositivePiastres(value).toString();
  } catch {
    return null;
  }
}

export const positivePiastresSchema = z
  .union([z.string(), z.number(), z.bigint()], {
    error: 'المبلغ بالقروش يجب أن يكون رقماً صحيحاً موجباً أكبر من صفر بدون كسور.',
  })
  .transform((val, ctx) => {
    const parsed = tryParsePositivePiastresToString(val);
    if (!parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'المبلغ بالقروش يجب أن يكون رقماً صحيحاً موجباً أكبر من صفر بدون كسور.',
      });
      return z.NEVER;
    }
    return parsed;
  });

const strictDateSchema = z
  .string({ error: 'التاريخ مطلوب بصيغة YYYY-MM-DD.' })
  .trim()
  .refine((val) => validateStrictCalendarDate(val), {
    message: 'التاريخ غير صالح (يجب أن يكون بصيغة YYYY-MM-DD وتاريخ تقويمي صحيح).',
  });

const optionalDateSchema = z
  .string({ error: 'التاريخ يجب أن يكون نصاً بصيغة YYYY-MM-DD.' })
  .trim()
  .optional()
  .nullable()
  .transform((val) => (val === '' || val === undefined || val === null ? null : val))
  .refine((val) => val === null || validateStrictCalendarDate(val), {
    message: 'التاريخ غير صالح (يجب أن يكون بصيغة YYYY-MM-DD وتاريخ تقويمي صحيح).',
  });

const nonEmptyIdempotencyKeySchema = z
  .string({ error: 'مفتاح منع التكرار مطلوب.' })
  .trim()
  .min(1, 'مفتاح منع التكرار لا يمكن أن يكون فارغاً.')
  .max(200, 'مفتاح منع التكرار طويل جداً.');

export const saveFeeAgreementDraftSchema = z
  .object({
    feeAgreementId: z
      .string({ error: 'معرف اتفاق الأتعاب غير صالح.' })
      .uuid('معرف اتفاق الأتعاب غير صالح.')
      .optional(),
    expectedVersion: z
      .number({ error: 'رقم الإصدار المتوقع غير صالح.' })
      .int('رقم الإصدار المتوقع يجب أن يكون رقماً صحيحاً.')
      .min(1, 'رقم الإصدار غير صالح.')
      .optional(),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل بالملف مطلوب.' })
      .uuid('معرف الموكل بالملف غير صالح.'),
    description: z
      .string({ error: 'وصف اتفاق الأتعاب مطلوب.' })
      .trim()
      .min(1, 'وصف اتفاق الأتعاب مطلوب.')
      .max(500, 'وصف اتفاق الأتعاب لا يجب أن يتجاوز 500 حرف.'),
    totalAmountPiastres: positivePiastresSchema,
    agreementDate: strictDateSchema,
    chargingMethod: z.nativeEnum(FeeChargingMethod, {
      error: 'طريقة احتساب الأتعاب غير صالحة.',
    }),
    agreementDocumentId: z
      .string({ error: 'معرف المستند غير صالح.' })
      .uuid('معرف المستند غير صالح.')
      .optional()
      .nullable(),
    notes: z
      .string({ error: 'الملاحظات غير صالحة.' })
      .trim()
      .max(2000, 'الملاحظات لا يجب أن تتجاوز 2000 حرف.')
      .optional()
      .nullable()
      .transform((v) => (v === '' || v === null || v === undefined ? null : v)),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.feeAgreementId && data.expectedVersion === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expectedVersion'],
        message: 'رقم الإصدار المتوقع مطلوب عند تحديث مسودة اتفاق الأتعاب.',
      });
    }
  });

export const feeInstallmentInputSchema = z
  .object({
    description: z
      .string({ error: 'وصف القسط مطلوب.' })
      .trim()
      .min(1, 'وصف القسط مطلوب.')
      .max(300, 'وصف القسط لا يجب أن يتجاوز 300 حرف.'),
    dueDate: optionalDateSchema,
    amountPiastres: positivePiastresSchema,
  })
  .strict();

export const approveFeeAgreementSchema = z
  .object({
    feeAgreementId: z
      .string({ error: 'معرف اتفاق الأتعاب مطلوب.' })
      .uuid('معرف اتفاق الأتعاب غير صالح.'),
    expectedVersion: z
      .number({ error: 'رقم الإصدار المتوقع غير صالح.' })
      .int('رقم الإصدار المتوقع يجب أن يكون رقماً صحيحاً.')
      .min(1, 'رقم الإصدار المتوقع غير صالح.'),
    transactionDate: optionalDateSchema,
    installments: z
      .array(feeInstallmentInputSchema, { error: 'قائمة الأقساط غير صالحة.' })
      .max(100, 'عدد الأقساط كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict();

export const feeAllocationInputSchema = z
  .object({
    feeChargeId: z
      .string({ error: 'معرف القسط أو البند المستحق مطلوب.' })
      .uuid('معرف القسط أو البند المستحق غير صالح.'),
    amountPiastres: positivePiastresSchema,
  })
  .strict();

export const explicitLedgerLineInputSchema = z
  .object({
    accountType: z
      .string({ error: 'نوع الحساب غير صالح.' })
      .trim()
      .min(1, 'نوع الحساب لا يمكن أن يكون فارغاً.')
      .optional(),
    side: z.nativeEnum(MoneyLineSide, {
      error: 'اتجاه القيد المالي غير صالح.',
    }),
    amountPiastres: positivePiastresSchema,
  })
  .strict();

export const expenseAllocationInputSchema = z
  .object({
    expenseId: z
      .string({ error: 'معرف بند المصروف مطلوب.' })
      .uuid('معرف بند المصروف غير صالح.'),
    amountPiastres: positivePiastresSchema,
  })
  .strict();

function validateBalancedLines(
  lines: Array<{ side: MoneyLineSide; amountPiastres: string }> | undefined,
  total: bigint,
  ctx: z.RefinementCtx
) {
  if (lines === undefined) return;
  if (lines.length < 2) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['lines'],
      message: 'القيد المالي يجب أن يحتوي على سطرين متوازنين على الأقل (مدين ودائن).',
    });
    return;
  }
  let debitSum = 0n;
  let creditSum = 0n;
  for (const line of lines) {
    const amt = BigInt(line.amountPiastres);
    if (line.side === 'DEBIT') debitSum += amt;
    else creditSum += amt;
  }
  if (debitSum <= 0n || debitSum !== creditSum || debitSum !== total) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['lines'],
      message: 'السطور المالية غير متوازنة (يجب أن يتساوى إجمالي المدين مع الدائن ومع إجمالي الحركة).',
    });
  }
}

const optionalReferenceSchema = z
  .string({ error: 'المرجع غير صالح.' })
  .trim()
  .max(120, 'المرجع لا يجب أن يتجاوز 120 حرفاً.')
  .optional()
  .nullable()
  .transform((v) => (v === '' || v === null || v === undefined ? null : v));

const optionalDescriptionSchema = z
  .string({ error: 'الوصف غير صالح.' })
  .trim()
  .max(500, 'الوصف لا يجب أن يتجاوز 500 حرف.')
  .optional();

export const postFeePaymentSchema = z
  .object({
    kind: z.literal('FEE_PAYMENT', {
      error: 'نوع الحركة المالية غير مدعوم في هذه المرحلة.',
    }),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    payerPartyId: z
      .string({ error: 'معرف الدافع غير صالح.' })
      .uuid('معرف الدافع غير صالح.')
      .optional()
      .nullable(),
    transactionDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة السداد غير صالحة.',
    }),
    totalAmountPiastres: positivePiastresSchema,
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    allocations: z
      .array(feeAllocationInputSchema, { error: 'قائمة التوزيعات غير صالحة.' })
      .min(1, 'يجب تحديد توزيع واحد على الأقل على بنود الأتعاب المستحقة.')
      .max(100, 'عدد بنود التوزيع في الدفعة الواحدة كبير جداً.'),
    lines: z
      .array(explicitLedgerLineInputSchema, { error: 'قائمة السطور المالية غير صالحة.' })
      .max(20, 'عدد سطور القيد المالي كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const seenCharges = new Set<string>();
    let allocSum = 0n;
    for (const [idx, alloc] of data.allocations.entries()) {
      if (seenCharges.has(alloc.feeChargeId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocations', idx, 'feeChargeId'],
          message: 'لا يمكن تكرار نفس بند الأتعاب في الدفعة الواحدة.',
        });
      }
      seenCharges.add(alloc.feeChargeId);
      allocSum += BigInt(alloc.amountPiastres);
    }

    const total = BigInt(data.totalAmountPiastres);
    if (allocSum !== total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocations'],
        message: 'مجموع التوزيعات يجب أن يساوي إجمالي مبلغ الدفعة تماماً.',
      });
    }

    validateBalancedLines(data.lines, total, ctx);
  });

export const postReimbursableExpenseSchema = z
  .object({
    kind: z.literal('REIMBURSABLE_EXPENSE'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    proceedingId: z
      .string({ error: 'معرف الإجراء القضائي غير صالح.' })
      .uuid('معرف الإجراء القضائي غير صالح.')
      .optional()
      .nullable(),
    expenseDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة الصرف غير صالحة.',
    }),
    category: z.nativeEnum(ExpenseCategory, {
      error: 'تصنيف المصروف غير صالح أو غير مدعوم.',
    }),
    description: z
      .string({ error: 'بيان المصروف مطلوب.' })
      .trim()
      .min(1, 'بيان المصروف مطلوب.')
      .max(500, 'بيان المصروف لا يجب أن يتجاوز 500 حرف.'),
    totalAmountPiastres: positivePiastresSchema,
    fundingMode: z
      .enum(['LAWYER', 'MIXED'], { error: 'مصدر تمويل المصروف غير صالح.' })
      .default('LAWYER'),
    reimbursable: z.literal(true, { error: 'مصروف المكتب القابل للاسترداد يجب أن يكون مسترداً.' }).optional(),
    advancePartPiastres: positivePiastresSchema.optional(),
    lawyerPartPiastres: positivePiastresSchema.optional(),
    evidenceDocumentId: z
      .string({ error: 'معرف مستند الإثبات غير صالح.' })
      .uuid('معرف مستند الإثبات غير صالح.')
      .optional()
      .nullable(),
    reference: optionalReferenceSchema,
    lines: z
      .array(explicitLedgerLineInputSchema, { error: 'قائمة السطور المالية غير صالحة.' })
      .max(20, 'عدد سطور القيد المالي كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const total = BigInt(data.totalAmountPiastres);
    if (data.fundingMode === 'MIXED') {
      if (!data.advancePartPiastres) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['advancePartPiastres'],
          message: 'حصة الدفعة المقدمة مطلوبة في التمويل المختلط.',
        });
      }
      if (!data.lawyerPartPiastres) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lawyerPartPiastres'],
          message: 'حصة المحامي المستردة مطلوبة في التمويل المختلط.',
        });
      }
      if (data.advancePartPiastres && data.lawyerPartPiastres) {
        const sum = BigInt(data.advancePartPiastres) + BigInt(data.lawyerPartPiastres);
        if (sum !== total) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['totalAmountPiastres'],
            message: 'مجموع حصة الدفعة المقدمة وحصة المحامي يجب أن يساوي إجمالي المصروف تماماً.',
          });
        }
      }
    } else {
      if (data.advancePartPiastres !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['advancePartPiastres'],
          message: 'لا يجوز تحديد حصة من الدفعة المقدمة عند اختيار التمويل الكامل من المحامي.',
        });
      }
      if (data.lawyerPartPiastres !== undefined && BigInt(data.lawyerPartPiastres) !== total) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lawyerPartPiastres'],
          message: 'حصة المحامي يجب أن تطابق إجمالي المصروف.',
        });
      }
    }
    validateBalancedLines(data.lines, total, ctx);
  });

export const postAdvanceSpendSchema = z
  .object({
    kind: z.literal('ADVANCE_SPEND'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    proceedingId: z
      .string({ error: 'معرف الإجراء القضائي غير صالح.' })
      .uuid('معرف الإجراء القضائي غير صالح.')
      .optional()
      .nullable(),
    expenseDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة الصرف غير صالحة.',
    }),
    category: z.nativeEnum(ExpenseCategory, {
      error: 'تصنيف المصروف غير صالح أو غير مدعوم.',
    }),
    description: z
      .string({ error: 'بيان المصروف مطلوب.' })
      .trim()
      .min(1, 'بيان المصروف مطلوب.')
      .max(500, 'بيان المصروف لا يجب أن يتجاوز 500 حرف.'),
    totalAmountPiastres: positivePiastresSchema,
    evidenceDocumentId: z
      .string({ error: 'معرف مستند الإثبات غير صالح.' })
      .uuid('معرف مستند الإثبات غير صالح.')
      .optional()
      .nullable(),
    reference: optionalReferenceSchema,
    lines: z
      .array(explicitLedgerLineInputSchema, { error: 'قائمة السطور المالية غير صالحة.' })
      .max(20, 'عدد سطور القيد المالي كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    validateBalancedLines(data.lines, BigInt(data.totalAmountPiastres), ctx);
  });

export const postAdvanceReceiptSchema = z
  .object({
    kind: z.literal('ADVANCE_RECEIPT'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    payerPartyId: z
      .string({ error: 'معرف الدافع غير صالح.' })
      .uuid('معرف الدافع غير صالح.')
      .optional()
      .nullable(),
    transactionDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة الاستلام غير صالحة.',
    }),
    totalAmountPiastres: positivePiastresSchema,
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    lines: z
      .array(explicitLedgerLineInputSchema, { error: 'قائمة السطور المالية غير صالحة.' })
      .max(20, 'عدد سطور القيد المالي كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    validateBalancedLines(data.lines, BigInt(data.totalAmountPiastres), ctx);
  });

export const postExpenseReimbursementSchema = z
  .object({
    kind: z.literal('EXPENSE_REIMBURSEMENT'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    payerPartyId: z
      .string({ error: 'معرف الدافع غير صالح.' })
      .uuid('معرف الدافع غير صالح.')
      .optional()
      .nullable(),
    transactionDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة السداد غير صالحة.',
    }),
    totalAmountPiastres: positivePiastresSchema,
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    allocations: z
      .array(expenseAllocationInputSchema, { error: 'قائمة توزيع المصاريف غير صالحة.' })
      .min(1, 'يجب تحديد مصروف واحد على الأقل لتسويته.')
      .max(100, 'عدد بنود المصاريف في السداد الواحد كبير جداً.'),
    lines: z
      .array(explicitLedgerLineInputSchema, { error: 'قائمة السطور المالية غير صالحة.' })
      .max(20, 'عدد سطور القيد المالي كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    let allocSum = 0n;
    for (const [idx, alloc] of data.allocations.entries()) {
      if (seen.has(alloc.expenseId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocations', idx, 'expenseId'],
          message: 'لا يمكن تكرار نفس المصروف في السداد الواحد.',
        });
      }
      seen.add(alloc.expenseId);
      allocSum += BigInt(alloc.amountPiastres);
    }
    const total = BigInt(data.totalAmountPiastres);
    if (allocSum !== total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocations'],
        message: 'مجموع توزيعات المصاريف يجب أن يساوي إجمالي مبلغ الاسترداد تماماً.',
      });
    }
    validateBalancedLines(data.lines, total, ctx);
  });

export const postAdvanceToFeeSchema = z
  .object({
    kind: z.literal('ADVANCE_TO_FEE'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    transactionDate: strictDateSchema,
    totalAmountPiastres: positivePiastresSchema,
    reason: z
      .string({ error: 'سبب التحويل الصريح مطلوب.' })
      .trim()
      .min(1, 'سبب التحويل الصريح مطلوب.')
      .max(500, 'سبب التحويل لا يجب أن يتجاوز 500 حرف.'),
    explicitClientApprovalConfirmed: z.literal(true, {
      error: 'يجب تأكيد موافقة الموكل الصريحة على تحويل الرصيد إلى الأتعاب.',
    }),
    description: optionalDescriptionSchema,
    allocations: z
      .array(feeAllocationInputSchema, { error: 'قائمة توزيع الأتعاب غير صالحة.' })
      .min(1, 'يجب تحديد بند أتعاب واحد على الأقل للتحويل إليه.')
      .max(100, 'عدد بنود التوزيع في التحويل الواحد كبير جداً.'),
    lines: z
      .array(explicitLedgerLineInputSchema, { error: 'قائمة السطور المالية غير صالحة.' })
      .max(20, 'عدد سطور القيد المالي كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const seenCharges = new Set<string>();
    let allocSum = 0n;
    for (const [idx, alloc] of data.allocations.entries()) {
      if (seenCharges.has(alloc.feeChargeId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocations', idx, 'feeChargeId'],
          message: 'لا يمكن تكرار نفس بند الأتعاب في التحويل الواحد.',
        });
      }
      seenCharges.add(alloc.feeChargeId);
      allocSum += BigInt(alloc.amountPiastres);
    }
    const total = BigInt(data.totalAmountPiastres);
    if (allocSum !== total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocations'],
        message: 'مجموع التوزيعات يجب أن يساوي إجمالي المبلغ المحول تماماً.',
      });
    }
    validateBalancedLines(data.lines, total, ctx);
  });

export const postTransactionSchema = z.discriminatedUnion('kind', [
  postFeePaymentSchema,
  postReimbursableExpenseSchema,
  postAdvanceSpendSchema,
  postAdvanceReceiptSchema,
  postExpenseReimbursementSchema,
  postAdvanceToFeeSchema,
]);

export const listExpensesSchema = z
  .object({
    matterId: z
      .string({ error: 'معرف ملف القضية غير صالح.' })
      .uuid('معرف ملف القضية غير صالح.')
      .optional(),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل بالملف غير صالح.' })
      .uuid('معرف الموكل بالملف غير صالح.')
      .optional(),
    funding: z.nativeEnum(ExpenseFunding, { error: 'مصدر التمويل غير صالح.' }).optional(),
    page: z
      .number({ error: 'رقم الصفحة غير صالح.' })
      .int('رقم الصفحة يجب أن يكون رقماً صحيحاً.')
      .min(1, 'رقم الصفحة يجب أن لا يقل عن 1.')
      .max(MAX_FINANCE_PAGE, `رقم الصفحة لا يجب أن يتجاوز ${MAX_FINANCE_PAGE}.`)
      .default(1),
    limit: z
      .number({ error: 'حد النتائج غير صالح.' })
      .int('حد النتائج يجب أن يكون رقماً صحيحاً.')
      .min(1, 'حد النتائج يجب أن لا يقل عن 1.')
      .max(MAX_FINANCE_LIMIT, `حد النتائج لا يجب أن يتجاوز ${MAX_FINANCE_LIMIT}.`)
      .default(20),
  })
  .strict();

export const getClientStatementSchema = z
  .object({
    matterId: z
      .string({ error: 'معرف ملف القضية غير صالح.' })
      .uuid('معرف ملف القضية غير صالح.')
      .optional(),
    partyId: z
      .string({ error: 'معرف الموكل غير صالح.' })
      .uuid('معرف الموكل غير صالح.')
      .optional(),
    clientMatterPartyId: z
      .string({ error: 'معرف ارتباط الموكل بالملف غير صالح.' })
      .uuid('معرف ارتباط الموكل بالملف غير صالح.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.matterId && !data.partyId && !data.clientMatterPartyId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'يجب تحديد ملف القضية أو الموكل لعرض كشف الحساب.',
      });
    }
  });

export const listFinanceOverviewSchema = z
  .object({
    matterId: z
      .string({ error: 'معرف ملف القضية غير صالح.' })
      .uuid('معرف ملف القضية غير صالح.')
      .optional(),
    q: z
      .string({ error: 'نص البحث غير صالح.' })
      .trim()
      .max(120, 'نص البحث لا يجب أن يتجاوز 120 حرفاً.')
      .optional(),
    page: z
      .number({ error: 'رقم الصفحة غير صالح.' })
      .int('رقم الصفحة يجب أن يكون رقماً صحيحاً.')
      .min(1, 'رقم الصفحة يجب أن لا يقل عن 1.')
      .max(MAX_FINANCE_PAGE, `رقم الصفحة لا يجب أن يتجاوز ${MAX_FINANCE_PAGE}.`)
      .default(1),
    limit: z
      .number({ error: 'حد النتائج غير صالح.' })
      .int('حد النتائج يجب أن يكون رقماً صحيحاً.')
      .min(1, 'حد النتائج يجب أن لا يقل عن 1.')
      .max(MAX_FINANCE_LIMIT, `حد النتائج لا يجب أن يتجاوز ${MAX_FINANCE_LIMIT}.`)
      .default(20),
  })
  .strict();

export type SaveFeeAgreementDraftInput = z.input<typeof saveFeeAgreementDraftSchema>;
export type ApproveFeeAgreementInput = z.input<typeof approveFeeAgreementSchema>;
export type PostFeePaymentInput = z.input<typeof postFeePaymentSchema>;
export type PostReimbursableExpenseInput = z.input<typeof postReimbursableExpenseSchema>;
export type PostAdvanceSpendInput = z.input<typeof postAdvanceSpendSchema>;
export type PostAdvanceReceiptInput = z.input<typeof postAdvanceReceiptSchema>;
export type PostExpenseReimbursementInput = z.input<typeof postExpenseReimbursementSchema>;
export type PostAdvanceToFeeInput = z.input<typeof postAdvanceToFeeSchema>;
export type PostTransactionInput =
  | z.input<typeof postTransactionSchema>
  | (Record<string, unknown> & { kind: MoneyTransactionKind | 'OFFICE_EXPENSE' | string });
export type ListExpensesParams = z.input<typeof listExpensesSchema>;
export type GetClientStatementParams = z.input<typeof getClientStatementSchema>;
export type ListFinanceOverviewParams = z.input<typeof listFinanceOverviewSchema>;

export interface FeeChargeDTO {
  id: string;
  feeAgreementId: string;
  matterId: string;
  clientMatterPartyId: string;
  clientPartyId: string;
  clientName: string;
  installmentNumber: number;
  description: string;
  dueDate: string | null;
  amountPiastres: string;
  allocatedPiastres: string;
  remainingPiastres: string;
  currency: 'EGP';
  receivableLineId: string;
  createdAt: string;
}

export interface FeeAgreementDTO {
  id: string;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  matterArchived?: boolean;
  clientMatterPartyId: string;
  clientPartyId: string;
  clientName: string;
  description: string;
  totalAmountPiastres: string;
  currency: 'EGP';
  agreementDate: string;
  chargingMethod: FeeChargingMethod;
  agreementDocumentId: string | null;
  status: FeeAgreementStatus;
  approvedTransactionId: string | null;
  approvedAt: string | null;
  approvedById: string | null;
  notes: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  charges: FeeChargeDTO[];
}

export interface ExpenseDTO {
  id: string;
  expenseGroupId: string;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  proceedingId: string | null;
  proceedingLabel: string | null;
  clientMatterPartyId: string;
  clientPartyId: string;
  clientName: string;
  description: string;
  category: ExpenseCategory;
  expenseDate: string;
  amountPiastres: string;
  allocatedPiastres: string;
  remainingPiastres: string;
  currency: 'EGP';
  funding: ExpenseFunding;
  reimbursable: boolean;
  evidenceDocumentId: string | null;
  evidenceDocumentTitle: string | null;
  transactionId: string;
  ledgerLineId: string;
  createdAt: string;
  createdById: string;
}

export interface AdvanceApplicationDTO {
  id: string;
  advanceSourceCreditLineId: string;
  advanceDebitLineId: string;
  targetLineId: string;
  amountPiastres: string;
  currency: 'EGP';
  createdAt: string;
}

export interface MoneyLineDTO {
  id: string;
  transactionId: string;
  accountId: string;
  accountType: MoneyAccountType;
  side: MoneyLineSide;
  amountPiastres: string;
  currency: 'EGP';
  matterId: string | null;
  clientMatterPartyId: string | null;
  description: string | null;
}

export interface MoneyAllocationDTO {
  id: string;
  settlementLineId: string;
  receivableLineId: string;
  feeChargeId: string | null;
  feeChargeDescription: string | null;
  expenseId: string | null;
  expenseDescription: string | null;
  amountPiastres: string;
  currency: 'EGP';
  action: MoneyAllocationAction;
  createdAt: string;
}

export interface TransactionDTO {
  id: string;
  kind: MoneyTransactionKind;
  status: MoneyTransactionStatus;
  transactionDate: string;
  currency: 'EGP';
  totalAmountPiastres: string;
  paymentMethod: PaymentMethod | null;
  reference: string | null;
  description: string;
  reason: string | null;
  matterId: string | null;
  matterFileCode: string | null;
  matterTitle: string | null;
  payerPartyId: string | null;
  payerName: string | null;
  postedById: string | null;
  postedAt: string | null;
  createdAt: string;
  lines: MoneyLineDTO[];
  allocations: MoneyAllocationDTO[];
  expenses: ExpenseDTO[];
  advanceApplications: AdvanceApplicationDTO[];
  receiptId: string | null;
  receiptNumber: string | null;
}

export interface ReceiptHeaderSnapshot {
  kind?: MoneyTransactionKind;
  officeName: string;
  lawyerName: string | null;
  phone: string | null;
  address: string | null;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  matterArchived?: boolean;
  clientMatterPartyId: string;
  clientName: string;
  payerPartyId: string;
  payerName: string;
  paymentMethod: PaymentMethod;
  transactionDate: string;
  reference: string | null;
  description: string;
  allocations: Array<{
    feeChargeId: string;
    installmentNumber: number;
    description: string;
    amountPiastres: string;
  }>;
  expenseAllocations?: Array<{
    expenseId: string;
    description: string;
    amountPiastres: string;
  }>;
  feesRemainingAfterPiastres: string;
  expensesRemainingAfterPiastres?: string;
  advanceAvailableAfterPiastres?: string;
  administrativeNotice: string;
}

export interface ReceiptDTO {
  id: string;
  transactionId: string;
  receiptNumber: string;
  year: number;
  paymentMethod: PaymentMethod;
  payerName: string;
  amountPiastres: string;
  currency: 'EGP';
  issuedAt: string;
  issuedById: string;
  headerSnapshot: ReceiptHeaderSnapshot;
  administrativeNotice: string;
}

export interface FinanceBalanceBreakdown {
  feesChargedPiastres: string;
  feesCollectedPiastres: string;
  feesDuePiastres: string;
  feesCashCollectedPiastres: string;
  feesSettledFromAdvancePiastres: string;
  expensesDuePiastres: string;
  expensesIncurredLawyerPiastres: string;
  expensesReimbursedPiastres: string;
  expensesSpentFromAdvancePiastres: string;
  advanceAvailablePiastres: string;
  advancesReceivedPiastres: string;
  advancesSpentPiastres: string;
  advancesTransferredToFeesPiastres: string;
  recordedCashNetPiastres: string;
}

export interface ClientMatterBalanceDTO extends FinanceBalanceBreakdown {
  clientMatterPartyId: string;
  partyId: string;
  partyName: string;
  isPrimaryContact: boolean;
  billingEnabled: boolean;
}

export interface MatterFinanceSummaryDTO extends FinanceBalanceBreakdown {
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  matterArchived?: boolean;
  matterStatus: string;
  currency: 'EGP';
  clients: ClientMatterBalanceDTO[];
  agreements: FeeAgreementDTO[];
  charges: FeeChargeDTO[];
  expenses: ExpenseDTO[];
  openReimbursableExpenses: ExpenseDTO[];
  proceedings: Array<{ id: string; label: string }>;
  linkableDocuments: Array<{ id: string; title: string }>;
  transactions: TransactionDTO[];
}

export interface ClientStatementDTO extends FinanceBalanceBreakdown {
  scope: {
    matterId: string | null;
    matterFileCode: string | null;
    matterTitle: string | null;
    partyId: string | null;
    partyName: string | null;
    clientMatterPartyId: string | null;
  };
  currency: 'EGP';
  charges: FeeChargeDTO[];
  expenses: ExpenseDTO[];
  transactions: TransactionDTO[];
  reconciled: boolean;
}

export interface SelectableMatterClientDTO {
  clientMatterPartyId: string;
  partyId: string;
  partyName: string;
  isPrimaryContact: boolean;
  billingEnabled: boolean;
}

export interface SelectableFinanceMatterDTO {
  matterId: string;
  fileCode: string;
  title: string;
  status: string;
  clients: SelectableMatterClientDTO[];
}

export interface FinanceOverviewDTO {
  currency: 'EGP';
  totals: FinanceBalanceBreakdown;
  selectableMatters: SelectableFinanceMatterDTO[];
  agreements: FeeAgreementDTO[];
  openCharges: FeeChargeDTO[];
  expenses: ExpenseDTO[];
  openReimbursableExpenses: ExpenseDTO[];
  recentTransactions: TransactionDTO[];
  selectedMatterSummary: MatterFinanceSummaryDTO | null;
  page: number;
  limit: number;
  totalAgreements: number;
}

export interface ApproveFeeAgreementResult {
  feeAgreement: FeeAgreementDTO;
  transaction: TransactionDTO;
  charges: FeeChargeDTO[];
}

export interface PostReceiptTransactionResult {
  transaction: TransactionDTO;
  receipt: ReceiptDTO;
  matterSummary: MatterFinanceSummaryDTO;
}

export interface PostNonReceiptTransactionResult {
  transaction: TransactionDTO;
  receipt: null;
  matterSummary: MatterFinanceSummaryDTO;
}

export interface PostTransactionResult {
  transaction: TransactionDTO;
  receipt: ReceiptDTO | null;
  matterSummary: MatterFinanceSummaryDTO;
}
