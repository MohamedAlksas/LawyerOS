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
import {
  EGP_CURRENCY,
  FinanceValidationError,
  formatEgpPiastres,
  MAX_PIASTRE_AMOUNT,
  parseEgpToPiastres,
  parsePositivePiastres,
  piastresToEgpDecimalString,
} from '@/lib/egp-money';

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

export {
  EGP_CURRENCY,
  FinanceValidationError,
  formatEgpPiastres,
  MAX_PIASTRE_AMOUNT,
  parseEgpToPiastres,
  parsePositivePiastres,
  piastresToEgpDecimalString,
};
export const ADMINISTRATIVE_RECEIPT_NOTICE_AR =
  'إيصال تحصيل إداري — للاستخدام الداخلي بالمكتب وليس مستنداً ضريبياً.';

export const SUPPORTED_FINANCE_TRANSACTION_KINDS = [
  'FEE_PAYMENT',
  'REIMBURSABLE_EXPENSE',
  'EXPENSE_REIMBURSEMENT',
  'ADVANCE_RECEIPT',
  'ADVANCE_SPEND',
  'ADVANCE_TO_FEE',
  'MIXED_RECEIPT',
  'REFUND',
  'OPENING_BALANCE',
  'FEE_ADJUSTMENT',
] as const;
export const DOCUMENTED_FUTURE_TRANSACTION_KINDS = [
  'FEE_CHARGE',
  'REVERSAL',
] as const;

export const MAX_FINANCE_PAGE = 100;
export const MAX_FINANCE_LIMIT = 100;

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

export class AlreadyReversedError extends Error {
  readonly code = 'ALREADY_REVERSED' as const;
  constructor(message = 'تم عكس هذا السجل المالي بالكامل مسبقاً ولا يمكن عكسه مرة أخرى.') {
    super(message);
    this.name = 'AlreadyReversedError';
  }
}

export type ReversalBlockerCode =
  | 'DRAFT_TRANSACTION'
  | 'CANNOT_REVERSE_REVERSAL'
  | 'ALREADY_REVERSED'
  | 'MATTER_ARCHIVED'
  | 'HAS_LATER_REFUND'
  | 'HAS_LATER_ADJUSTMENT'
  | 'HAS_UNRESOLVED_SETTLEMENTS'
  | 'ADVANCE_CONSUMED'
  | 'RESTORED_ALLOCATION_EXCEEDS_BOUNDS';

export interface ReversalBlockerDTO {
  code: ReversalBlockerCode;
  message: string;
}

export class ReversalBlockedError extends Error {
  readonly code = 'REVERSAL_BLOCKED' as const;
  readonly blockers?: ReversalBlockerDTO[];
  constructor(
    message = 'لا يمكن عكس هذا السجل المالي لوجود عمليات لاحقة أو تسويات مرتبطة به يجب معالجتها أولاً.',
    blockers?: ReversalBlockerDTO[]
  ) {
    super(message);
    this.name = 'ReversalBlockedError';
    this.blockers = blockers;
  }
}

export class UnauthorizedError extends Error {
  readonly code = 'UNAUTHENTICATED' as const;
  constructor(message = 'غير مصرح. يرجى تسجيل الدخول أولاً.') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class RefundCapacityExceededError extends Error {
  readonly code = 'REFUND_EXCEEDS_AVAILABLE' as const;
  constructor(
    message = 'مبلغ الاسترداد المطلوب يتجاوز الرصيد المتاح القابل للاسترداد في هذه المعاملة.'
  ) {
    super(message);
    this.name = 'RefundCapacityExceededError';
  }
}

export class OpeningBalanceConflictError extends Error {
  readonly code = 'OPENING_BALANCE_CONFLICT' as const;
  constructor(
    message = 'يوجد رصيد افتتاحي نشط أو حركات تاريخية مسجلة مسبقاً لنفس الموكل والملف.'
  ) {
    super(message);
    this.name = 'OpeningBalanceConflictError';
  }
}

export type FinanceActionResult<T> =
  | { success: true; data: T }
  | {
      success: false;
      error: string;
      code: string;
      fieldErrors?: Record<string, string>;
      blockers?: ReversalBlockerDTO[];
    };

export interface FinanceExecutionOptions {
  simulateFailure?: boolean;
  simulateAllocationFailure?: boolean;
  prismaOverride?: PrismaClient;
}

export const positivePiastresSchema = z
  .union([z.string(), z.number(), z.bigint()], {
    error: 'المبلغ بالقروش يجب أن يكون رقماً صحيحاً موجباً أكبر من صفر بدون كسور.',
  })
  .transform((val, ctx) => {
    try {
      return parsePositivePiastres(val).toString();
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          err instanceof FinanceValidationError
            ? err.message
            : 'المبلغ بالقروش يجب أن يكون رقماً صحيحاً موجباً أكبر من صفر بدون كسور.',
      });
      return z.NEVER;
    }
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
      .uuid('معرف القسط أو البند المستحق غير صالح.')
      .optional(),
    openingReceivableLineId: z
      .string({ error: 'معرف سطر الرصيد الافتتاحي للأتعاب غير صالح.' })
      .uuid('معرف سطر الرصيد الافتتاحي للأتعاب غير صالح.')
      .optional(),
    amountPiastres: positivePiastresSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasCharge = data.feeChargeId !== undefined;
    const hasOpening = data.openingReceivableLineId !== undefined;
    if (hasCharge === hasOpening) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'يجب تحديد إما معرف قسط الأتعاب أو معرف سطر الرصيد الافتتاحي للأتعاب (وليس كليهما).',
      });
    }
  });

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
      .uuid('معرف بند المصروف غير صالح.')
      .optional(),
    openingReceivableLineId: z
      .string({ error: 'معرف سطر الرصيد الافتتاحي للمصروفات غير صالح.' })
      .uuid('معرف سطر الرصيد الافتتاحي للمصروفات غير صالح.')
      .optional(),
    amountPiastres: positivePiastresSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasExpense = data.expenseId !== undefined;
    const hasOpening = data.openingReceivableLineId !== undefined;
    if (hasExpense === hasOpening) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'يجب تحديد إما معرف بند المصروف أو معرف سطر الرصيد الافتتاحي للمصروفات (وليس كليهما).',
      });
    }
  });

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
  .optional()
  .nullable()
  .transform((v) => (v === '' || v === null || v === undefined ? undefined : v));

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
      const targetKey = alloc.feeChargeId
        ? `charge:${alloc.feeChargeId}`
        : `opening:${alloc.openingReceivableLineId ?? ''}`;
      if (seenCharges.has(targetKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocations', idx, alloc.feeChargeId ? 'feeChargeId' : 'openingReceivableLineId'],
          message: 'لا يمكن تكرار نفس بند الأتعاب في الدفعة الواحدة.',
        });
      }
      seenCharges.add(targetKey);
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
    reimbursable: z.literal(true, { error: 'مصروف المحامي القابل للاسترداد يجب أن يكون مسترداً.' }).optional(),
    advancePartPiastres: positivePiastresSchema
      .nullable()
      .optional()
      .transform((v) => (v === null ? undefined : v)),
    lawyerPartPiastres: positivePiastresSchema
      .nullable()
      .optional()
      .transform((v) => (v === null ? undefined : v)),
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

export const FORBIDDEN_PARTIAL_REVERSAL_KEYS = [
  'amountPiastres',
  'partialAmountPiastres',
  'amount',
  'partial',
  'partialAmount',
  'lines',
] as const;

export function assertNoPartialReversalFields(rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return;
  }
  const obj = rawInput as Record<string, unknown>;
  for (const key of FORBIDDEN_PARTIAL_REVERSAL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new FinanceValidationError(
        'العكس المحاسبي يكون لكامل السجل المالي فقط ولا يدعم العكس الجزئي أو تعديل المبلغ.',
        { [key]: 'العكس الجزئي غير مدعوم؛ يتم عكس كامل مبلغ القيد الأصلي فقط.' }
      );
    }
  }
}

export const reverseTransactionSchema = z
  .object({
    transactionId: z
      .string({ error: 'معرف السجل المالي مطلوب.' })
      .trim()
      .uuid('معرف السجل المالي غير صالح.'),
    transactionDate: optionalDateSchema,
    reason: z
      .string({ error: 'سبب العكس مطلوب.' })
      .trim()
      .min(1, 'يجب إدخال سبب واضح لعكس السجل المالي.')
      .max(500, 'سبب العكس لا يجب أن يتجاوز 500 حرف.'),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict();

export type ReverseTransactionInput = z.input<typeof reverseTransactionSchema>;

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
      const targetKey = alloc.expenseId
        ? `expense:${alloc.expenseId}`
        : `opening:${alloc.openingReceivableLineId ?? ''}`;
      if (seen.has(targetKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocations', idx, alloc.expenseId ? 'expenseId' : 'openingReceivableLineId'],
          message: 'لا يمكن تكرار نفس المصروف في السداد الواحد.',
        });
      }
      seen.add(targetKey);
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
      const targetKey = alloc.feeChargeId
        ? `charge:${alloc.feeChargeId}`
        : `opening:${alloc.openingReceivableLineId ?? ''}`;
      if (seenCharges.has(targetKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocations', idx, alloc.feeChargeId ? 'feeChargeId' : 'openingReceivableLineId'],
          message: 'لا يمكن تكرار نفس بند الأتعاب في التحويل الواحد.',
        });
      }
      seenCharges.add(targetKey);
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

export const refundAllocationReleaseInputSchema = z
  .object({
    allocationId: z
      .string({ error: 'معرف التوزيع مطلوب.' })
      .uuid('معرف التوزيع غير صالح.'),
    amountPiastres: positivePiastresSchema,
  })
  .strict();

export const postRefundSchema = z
  .object({
    kind: z.literal('REFUND'),
    refundOfId: z
      .string({ error: 'معرف المعاملة الأصلية مطلوب.' })
      .uuid('معرف المعاملة الأصلية غير صالح.'),
    transactionDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة الصرف غير صالحة.',
    }),
    payeePartyId: z
      .string({ error: 'معرف المستلم غير صالح.' })
      .uuid('معرف المستلم غير صالح.')
      .optional()
      .nullable(),
    totalAmountPiastres: positivePiastresSchema,
    reason: z
      .string({ error: 'سبب الاسترداد مطلوب.' })
      .trim()
      .min(1, 'يجب إدخال سبب واضح للاسترداد.')
      .max(500, 'سبب الاسترداد لا يجب أن يتجاوز 500 حرف.'),
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    sourceLineId: z
      .string({ error: 'معرف السطر المالي الأصلي غير صالح.' })
      .uuid('معرف السطر المالي الأصلي غير صالح.')
      .optional(),
    allocationReleases: z
      .array(refundAllocationReleaseInputSchema, {
        error: 'قائمة فك التوزيعات غير صالحة.',
      })
      .min(1, 'قائمة فك التوزيعات لا يمكن أن تكون فارغة عند تحديدها.')
      .max(100, 'عدد بنود فك التوزيع كبير جداً.')
      .optional(),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.allocationReleases) return;
    const seen = new Set<string>();
    let sum = 0n;
    for (const [idx, rel] of data.allocationReleases.entries()) {
      if (seen.has(rel.allocationId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allocationReleases', idx, 'allocationId'],
          message: 'لا يمكن تكرار نفس معرف التوزيع في طلب الاسترداد.',
        });
      }
      seen.add(rel.allocationId);
      sum += BigInt(rel.amountPiastres);
    }
    if (sum !== BigInt(data.totalAmountPiastres)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allocationReleases'],
        message: 'مجموع مبالغ فك التوزيعات يجب أن يساوي إجمالي مبلغ الاسترداد تماماً.',
      });
    }
  });

export const postFeeReductionSchema = z
  .object({
    kind: z.literal('FEE_ADJUSTMENT'),
    adjustmentType: z.literal('FEE_REDUCTION'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    feeChargeId: z
      .string({ error: 'معرف بند الأتعاب المستحق غير صالح.' })
      .uuid('معرف بند الأتعاب المستحق غير صالح.')
      .optional(),
    openingReceivableLineId: z
      .string({ error: 'معرف سطر الرصيد الافتتاحي غير صالح.' })
      .uuid('معرف سطر الرصيد الافتتاحي غير صالح.')
      .optional(),
    transactionDate: strictDateSchema,
    totalAmountPiastres: positivePiastresSchema,
    reason: z
      .string({ error: 'سبب تعديل الأتعاب مطلوب.' })
      .trim()
      .min(1, 'يجب إدخال سبب واضح لتعديل الأتعاب.')
      .max(500, 'سبب التعديل لا يجب أن يتجاوز 500 حرف.'),
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasFeeCharge = Boolean(data.feeChargeId);
    const hasOpeningLine = Boolean(data.openingReceivableLineId);
    if (hasFeeCharge === hasOpeningLine) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasFeeCharge ? 'openingReceivableLineId' : 'feeChargeId'],
        message: 'يجب تحديد إما قسط أتعاب أو سطر رصيد افتتاحي للأتعاب فقط.',
      });
    }
  });

export const postReclassifyFeeToAdvanceSchema = z
  .object({
    kind: z.literal('FEE_ADJUSTMENT'),
    adjustmentType: z.literal('RECLASSIFY_FEE_TO_ADVANCE'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    sourceTransactionId: z
      .string({ error: 'معرف معاملة التحصيل الأصلية مطلوب.' })
      .uuid('معرف معاملة التحصيل الأصلية غير صالح.'),
    allocationId: z
      .string({ error: 'معرف التوزيع غير صالح.' })
      .uuid('معرف التوزيع غير صالح.')
      .optional(),
    transactionDate: strictDateSchema,
    totalAmountPiastres: positivePiastresSchema,
    reason: z
      .string({ error: 'سبب إعادة التصنيف مطلوب.' })
      .trim()
      .min(1, 'يجب إدخال سبب واضح لإعادة التصنيف.')
      .max(500, 'سبب إعادة التصنيف لا يجب أن يتجاوز 500 حرف.'),
    explicitReviewConfirmed: z.literal(true, {
      error: 'يجب تأكيد المراجعة الصريحة لإعادة التصنيف غير النقدية.',
    }),
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict();

export const postFeeAdjustmentSchema = z.discriminatedUnion(
  'adjustmentType',
  [postFeeReductionSchema, postReclassifyFeeToAdvanceSchema],
  { error: 'نوع تعديل الأتعاب غير صالح.' }
);

export const mixedDistributionItemSchema = z
  .object({
    targetKind: z.enum(
      ['FEE_CHARGE', 'OPENING_FEE_LINE', 'EXPENSE', 'OPENING_EXPENSE_LINE', 'CLIENT_ADVANCE'],
      { error: 'نوع بند التوزيع غير صالح.' }
    ),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    amountPiastres: positivePiastresSchema,
    feeChargeId: z
      .string({ error: 'معرف القسط غير صالح.' })
      .uuid('معرف القسط غير صالح.')
      .optional(),
    expenseId: z
      .string({ error: 'معرف المصروف غير صالح.' })
      .uuid('معرف المصروف غير صالح.')
      .optional(),
    receivableLineId: z
      .string({ error: 'معرف سطر الرصيد الافتتاحي غير صالح.' })
      .uuid('معرف سطر الرصيد الافتتاحي غير صالح.')
      .optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.targetKind === 'FEE_CHARGE') {
      if (!item.feeChargeId || item.expenseId || item.receivableLineId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['feeChargeId'],
          message: 'توزيع قسط الأتعاب يتطلب معرف القسط فقط.',
        });
      }
    } else if (item.targetKind === 'EXPENSE') {
      if (!item.expenseId || item.feeChargeId || item.receivableLineId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expenseId'],
          message: 'توزيع المصروف يتطلب معرف المصروف فقط.',
        });
      }
    } else if (item.targetKind === 'OPENING_FEE_LINE' || item.targetKind === 'OPENING_EXPENSE_LINE') {
      if (!item.receivableLineId || item.feeChargeId || item.expenseId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['receivableLineId'],
          message: 'توزيع الرصيد الافتتاحي يتطلب معرف سطر الرصيد الافتتاحي فقط.',
        });
      }
    } else if (item.targetKind === 'CLIENT_ADVANCE') {
      if (item.feeChargeId || item.expenseId || item.receivableLineId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'توزيع الدفعة المقدمة لا يرتبط ببند قسط أو مصروف.',
        });
      }
    }
  });

export const postMixedReceiptSchema = z
  .object({
    kind: z.literal('MIXED_RECEIPT'),
    payerPartyId: z
      .string({ error: 'معرف الدافع الفعلي مطلوب.' })
      .uuid('معرف الدافع الفعلي غير صالح.'),
    transactionDate: strictDateSchema,
    paymentMethod: z.nativeEnum(PaymentMethod, {
      error: 'طريقة السداد غير صالحة.',
    }),
    totalAmountPiastres: positivePiastresSchema,
    reference: optionalReferenceSchema,
    description: optionalDescriptionSchema,
    distributions: z
      .array(mixedDistributionItemSchema, { error: 'قائمة التوزيعات غير صالحة.' })
      .min(1, 'يجب تحديد بند توزيع واحد على الأقل.')
      .max(100, 'عدد بنود التوزيع في الإيصال المجمع كبير جداً.'),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    let sum = 0n;
    for (const [idx, dist] of data.distributions.entries()) {
      let targetKey: string;
      if (dist.targetKind === 'FEE_CHARGE') {
        targetKey = `FEE_CHARGE:${dist.feeChargeId ?? ''}`;
      } else if (dist.targetKind === 'EXPENSE') {
        targetKey = `EXPENSE:${dist.expenseId ?? ''}`;
      } else if (dist.targetKind === 'OPENING_FEE_LINE' || dist.targetKind === 'OPENING_EXPENSE_LINE') {
        targetKey = `${dist.targetKind}:${dist.receivableLineId ?? ''}`;
      } else {
        targetKey = `CLIENT_ADVANCE:${dist.matterId}:${dist.clientMatterPartyId}`;
      }
      if (seen.has(targetKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['distributions', idx],
          message: 'لا يمكن تكرار نفس البند المستهدف في التوزيع المجمع.',
        });
      }
      seen.add(targetKey);
      sum += BigInt(dist.amountPiastres);
    }
    if (sum !== BigInt(data.totalAmountPiastres)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['distributions'],
        message: 'مجموع التوزيعات يجب أن يساوي إجمالي المبلغ المدفوع تماماً.',
      });
    }
  });

export const postOpeningBalanceSchema = z
  .object({
    kind: z.literal('OPENING_BALANCE'),
    matterId: z
      .string({ error: 'معرف ملف القضية مطلوب.' })
      .uuid('معرف ملف القضية غير صالح.'),
    clientMatterPartyId: z
      .string({ error: 'معرف الموكل المسؤول مطلوب.' })
      .uuid('معرف الموكل المسؤول غير صالح.'),
    cutoverDate: strictDateSchema,
    sourceReference: z
      .string({ error: 'مرجع المصدر الافتتاحي مطلوب.' })
      .trim()
      .min(1, 'مرجع المصدر الافتتاحي مطلوب.')
      .max(120, 'مرجع المصدر الافتتاحي لا يجب أن يتجاوز 120 حرفاً.'),
    description: optionalDescriptionSchema,
    ownerReviewConfirmed: z.literal(true, {
      error: 'يجب تأكيد مراجعة المالك للرصيد الافتتاحي قبل الترحيل.',
    }),
    openingFeesPiastres: positivePiastresSchema
      .nullable()
      .optional()
      .transform((v) => (v === null ? undefined : v)),
    openingExpensesPiastres: positivePiastresSchema
      .nullable()
      .optional()
      .transform((v) => (v === null ? undefined : v)),
    openingAdvancePiastres: positivePiastresSchema
      .nullable()
      .optional()
      .transform((v) => (v === null ? undefined : v)),
    idempotencyKey: nonEmptyIdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.openingFeesPiastres === undefined &&
      data.openingExpensesPiastres === undefined &&
      data.openingAdvancePiastres === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'يجب إدخال مبلغ افتتاحي موجب واحد على الأقل (أتعاب أو مصاريف أو دفعة مقدمة).',
      });
      return;
    }

    const total =
      (data.openingFeesPiastres ? BigInt(data.openingFeesPiastres) : 0n) +
      (data.openingExpensesPiastres ? BigInt(data.openingExpensesPiastres) : 0n) +
      (data.openingAdvancePiastres ? BigInt(data.openingAdvancePiastres) : 0n);

    if (total > MAX_PIASTRE_AMOUNT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'مجموع الأرصدة الافتتاحية يتجاوز الحد الأقصى المسموح به.',
      });
    }
  });

const postDirectTransactionSchema = z.discriminatedUnion(
  'kind',
  [
    postFeePaymentSchema,
    postReimbursableExpenseSchema,
    postAdvanceSpendSchema,
    postAdvanceReceiptSchema,
    postExpenseReimbursementSchema,
    postAdvanceToFeeSchema,
    postMixedReceiptSchema,
    postRefundSchema,
    postOpeningBalanceSchema,
  ],
  { error: 'نوع الحركة المالية غير صالح أو غير مدعوم.' }
);

export const postTransactionSchema = z.union(
  [postDirectTransactionSchema, postFeeAdjustmentSchema],
  { error: 'نوع الحركة المالية غير صالح أو غير مدعوم.' }
);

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
    partyId: z
      .string({ error: 'معرف الموكل غير صالح.' })
      .uuid('معرف الموكل غير صالح.')
      .optional(),
    includeArchived: z.boolean().optional().default(true),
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
export type PostMixedReceiptInput = z.input<typeof postMixedReceiptSchema>;
export type PostOpeningBalanceInput = z.input<typeof postOpeningBalanceSchema>;
export type PostRefundInput = z.input<typeof postRefundSchema>;
export type PostFeeAdjustmentInput = z.input<typeof postFeeAdjustmentSchema>;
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
  isReversed?: boolean;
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
  isReversed?: boolean;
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
  isReversed?: boolean;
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
  reversalOfId: string | null;
  reversalTransactionId: string | null;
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
  originalLineId: string | null;
  reclassifiableRemainingPiastres?: string;
  refundedPiastres?: string;
  refundableRemainingPiastres?: string;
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
  releasesAllocationId: string | null;
  adjustmentTransactionId: string | null;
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
  matterArchived?: boolean;
  payerPartyId: string | null;
  payerName: string | null;
  payeePartyId: string | null;
  payeeName: string | null;
  postedById: string | null;
  postedAt: string | null;
  createdAt: string;
  lines: MoneyLineDTO[];
  allocations: MoneyAllocationDTO[];
  expenses: ExpenseDTO[];
  advanceApplications: AdvanceApplicationDTO[];
  receiptId: string | null;
  receiptNumber: string | null;
  reversalOfId: string | null;
  reversalOfKind: MoneyTransactionKind | null;
  reversalOfDescription: string | null;
  reversalOfReceiptNumber: string | null;
  refundOfId: string | null;
  refundOfKind: MoneyTransactionKind | null;
  refundOfReceiptNumber: string | null;
  refundedTotalPiastres: string;
  refundableRemainingPiastres: string;
  scopedAmountPiastres?: string;
  adjustmentType: 'FEE_REDUCTION' | 'RECLASSIFY_FEE_TO_ADVANCE' | null;
  isReversed: boolean;
  reversedById: string | null;
  reversedByDate: string | null;
  reversedByReason: string | null;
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
    targetKind?: 'FEE_CHARGE' | 'OPENING_RECEIVABLE';
    openingReceivableLineId?: string;
  }>;
  expenseAllocations?: Array<{
    expenseId: string;
    description: string;
    amountPiastres: string;
    targetKind?: 'EXPENSE' | 'OPENING_RECEIVABLE';
    openingReceivableLineId?: string;
  }>;
  distributions?: Array<{
    targetKind: 'FEE_CHARGE' | 'OPENING_FEE_LINE' | 'EXPENSE' | 'OPENING_EXPENSE_LINE' | 'CLIENT_ADVANCE';
    matterId: string;
    matterFileCode: string;
    matterTitle: string;
    clientMatterPartyId: string;
    clientName: string;
    targetDescription: string;
    amountPiastres: string;
  }>;
  isMultiScope?: boolean;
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
  isReversed: boolean;
  reversalTransactionId: string | null;
  reversalTransactionDate: string | null;
  reversalReason: string | null;
  refundedTotalPiastres: string;
  refundCount: number;
  refunds: Array<{
    id: string;
    transactionDate: string;
    amountPiastres: string;
    paymentMethod: PaymentMethod | null;
    reason: string | null;
    isReversed: boolean;
  }>;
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

export interface OpeningReceivableLineDTO {
  lineId: string;
  transactionId: string;
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  matterArchived: boolean;
  clientMatterPartyId: string;
  clientPartyId: string;
  clientName: string;
  accountType: 'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE';
  cutoverDate: string;
  sourceReference: string;
  description: string;
  amountPiastres: string;
  allocatedPiastres: string;
  remainingPiastres: string;
}

export interface ClientMatterBalanceDTO extends FinanceBalanceBreakdown {
  clientMatterPartyId: string;
  partyId: string;
  partyName: string;
  partyArchived?: boolean;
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
  openingReceivableLines: OpeningReceivableLineDTO[];
  proceedings: Array<{ id: string; label: string }>;
  linkableDocuments: Array<{ id: string; title: string }>;
  transactions: TransactionDTO[];
  selectableParties?: Array<{ id: string; name: string }>;
}

export interface ClientStatementMatterBreakdownDTO extends FinanceBalanceBreakdown {
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  matterStatus: string;
  matterArchived: boolean;
  clientMatterPartyId: string;
  openingFeesPiastres: string;
  openingExpensesPiastres: string;
  openingAdvancesPiastres: string;
  refundsTotalPiastres: string;
  feeReductionsPiastres: string;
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
  openingFeesPiastres: string;
  openingExpensesPiastres: string;
  openingAdvancesPiastres: string;
  refundsTotalPiastres: string;
  feeReductionsPiastres: string;
  archivedFeesDuePiastres: string;
  archivedExpensesDuePiastres: string;
  archivedAdvanceAvailablePiastres: string;
  matters: ClientStatementMatterBreakdownDTO[];
  openingReceivableLines: OpeningReceivableLineDTO[];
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
  selectableParties?: Array<{ id: string; name: string }>;
  agreements: FeeAgreementDTO[];
  openCharges: FeeChargeDTO[];
  expenses: ExpenseDTO[];
  openReimbursableExpenses: ExpenseDTO[];
  openingReceivableLines: OpeningReceivableLineDTO[];
  recentTransactions: TransactionDTO[];
  selectedMatterSummary: MatterFinanceSummaryDTO | null;
  selectedMatterArchived?: boolean;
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

export interface ReversalPreviewDTO {
  transactionId: string;
  canReverse: boolean;
  isLedgerCorrectionOnly: true;
  blockers: ReversalBlockerDTO[];
  originalKind: MoneyTransactionKind;
  originalDate: string;
  originalDescription: string;
  totalAmountPiastres: string;
  currency: 'EGP';
  receiptNumber: string | null;
  matterId: string | null;
  matterFileCode: string | null;
  matterTitle: string | null;
  releasedAllocationCount: number;
  releasedAllocationTotalPiastres: string;
  reversedAdvanceApplicationCount: number;
  effectSummaryAr: string;
  beforeBalances: FinanceBalanceBreakdown | null;
  afterBalances: FinanceBalanceBreakdown | null;
  affectedMatters?: Array<{
    matterId: string;
    fileCode: string;
    title: string;
    amountPiastres: string;
  }>;
}

export interface ReverseTransactionResult {
  reversalTransaction: TransactionDTO;
  originalTransaction: TransactionDTO;
  matterSummary: MatterFinanceSummaryDTO | null;
}

export interface RefundPreviewDTO {
  transactionId: string;
  canRefund: boolean;
  isCashDisbursement: true;
  blockerMessage: string | null;
  originalKind: MoneyTransactionKind;
  originalDate: string;
  originalDescription: string;
  originalAmountPiastres: string;
  alreadyRefundedPiastres: string;
  refundableRemainingPiastres: string;
  maxSingleRefundPiastres?: string;
  currency: 'EGP';
  receiptNumber: string | null;
  matterId: string | null;
  matterFileCode: string | null;
  matterTitle: string | null;
  clientMatterPartyId: string | null;
  clientName: string | null;
  defaultPayeePartyId: string | null;
  defaultPayeeName: string | null;
  allocations: Array<{
    allocationId: string;
    sourceLineId?: string;
    targetType: 'FEE_CHARGE' | 'EXPENSE';
    targetId: string;
    targetDescription: string;
    appliedAmountPiastres: string;
    alreadyReleasedPiastres: string;
    remainingReleasablePiastres: string;
  }>;
  effectSummaryAr: string;
  beforeBalances: MatterFinanceSummaryDTO | null;
  refundableLines?: Array<{
    lineId: string;
    accountType: 'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE' | 'CLIENT_ADVANCE';
    matterId: string | null;
    matterFileCode: string | null;
    matterTitle?: string | null;
    clientPartyId?: string | null;
    clientMatterPartyId?: string | null;
    clientName: string | null;
    amountPiastres: string;
    alreadyRefundedPiastres: string;
    refundableRemainingPiastres: string;
  }>;
}
