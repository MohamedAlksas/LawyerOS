import { z } from 'zod';
import { ReferenceItemType } from '@prisma/client';
import { isValidPhoneNumber } from '@/modules/parties/validation';

export { ReferenceItemType };

export interface OfficeSettingsDTO {
  id: string;
  officeName: string;
  lawyerName?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  taxNumber?: string | null;
  currency: string;
  timeZone: string;
  version: number;
  updatedAt: string;
  operationVersion?: number;
}

export interface ReferenceItemDTO {
  id: string;
  type: ReferenceItemType;
  name: string;
  code?: string | null;
  circuitTypes?: string[];
  notes?: string | null;
  isActive: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  operationVersion?: number;
}

export interface UpdateOfficeSettingsInput {
  officeName: string;
  lawyerName?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  taxNumber?: string | null;
  expectedVersion: number;
  idempotencyKey: string;
}

export interface CreateReferenceItemInput {
  type: ReferenceItemType;
  name: string;
  code?: string | null;
  circuitTypes?: string[];
  notes?: string | null;
  idempotencyKey: string;
}

export interface UpdateReferenceItemInput {
  type: ReferenceItemType;
  id: string;
  expectedVersion: number;
  name: string;
  code?: string | null;
  circuitTypes?: string[];
  notes?: string | null;
  isActive: boolean;
  idempotencyKey: string;
}

export interface ListReferenceItemsParams {
  type?: ReferenceItemType;
  includeInactive?: boolean;
}

// ==========================================
// Strict Zod Schemas (.strict())
// ==========================================
export const updateOfficeSettingsSchema = z
  .object({
    officeName: z.string().trim().min(1, 'اسم المكتب مطلوب').max(200, 'اسم المكتب لا يتجاوز 200 حرف'),
    lawyerName: z
      .string()
      .trim()
      .max(200)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    phone: z
      .string()
      .trim()
      .max(50)
      .refine((val) => val === '' || isValidPhoneNumber(val), {
        message: 'رقم الهاتف غير صالح',
      })
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    email: z
      .string()
      .trim()
      .max(200, 'البريد الإلكتروني لا يتجاوز 200 حرف')
      .refine((val) => val === '' || z.string().email().safeParse(val).success, {
        message: 'البريد الإلكتروني غير صالح',
      })
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    address: z
      .string()
      .trim()
      .max(500)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    taxNumber: z
      .string()
      .trim()
      .max(50)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    expectedVersion: z.number().int().positive('رقم النسخة المتوقعة مطلوب لتحديث إعدادات المكتب'),
    idempotencyKey: z.string().trim().min(1, 'مفتاح عدم التكرار مطلوب').max(128),
  })
  .strict();

export const createReferenceItemSchema = z
  .object({
    type: z.nativeEnum(ReferenceItemType, { message: 'نوع الجدول المرجعي غير صالح' }),
    name: z.string().trim().min(1, 'اسم العنصر المرجعي مطلوب').max(200, 'الاسم لا يتجاوز 200 حرف'),
    code: z
      .string()
      .trim()
      .max(50)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    circuitTypes: z
      .array(z.string().trim().min(1, 'نوع الدائرة لا يمكن أن يكون فارغاً').max(100))
      .max(50, 'الحد الأقصى لأنواع الدوائر هو 50 نوعاً')
      .optional(),
    notes: z
      .string()
      .trim()
      .max(1000)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    idempotencyKey: z.string().trim().min(1, 'مفتاح عدم التكرار مطلوب').max(128),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.type !== 'COURT' && data.circuitTypes && data.circuitTypes.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['circuitTypes'],
        message: 'أنواع الدوائر متاحة للمحاكم فقط.',
      });
    }
  });

export const updateReferenceItemSchema = z
  .object({
    type: z.nativeEnum(ReferenceItemType, { message: 'نوع الجدول المرجعي غير صالح' }),
    id: z.string().uuid('معرف العنصر المرجعي غير صالح'),
    expectedVersion: z.number().int().positive('رقم النسخة المتوقعة مطلوب'),
    name: z.string().trim().min(1, 'اسم العنصر المرجعي مطلوب').max(200, 'الاسم لا يتجاوز 200 حرف'),
    code: z
      .string()
      .trim()
      .max(50)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    circuitTypes: z
      .array(z.string().trim().min(1, 'نوع الدائرة لا يمكن أن يكون فارغاً').max(100))
      .max(50, 'الحد الأقصى لأنواع الدوائر هو 50 نوعاً')
      .optional(),
    notes: z
      .string()
      .trim()
      .max(1000)
      .transform((val) => (val === '' ? null : val))
      .nullable()
      .optional(),
    isActive: z.boolean(),
    idempotencyKey: z.string().trim().min(1, 'مفتاح عدم التكرار مطلوب').max(128),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.type !== 'COURT' && data.circuitTypes && data.circuitTypes.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['circuitTypes'],
        message: 'أنواع الدوائر متاحة للمحاكم فقط.',
      });
    }
  });

export const listReferenceItemsSchema = z
  .object({
    type: z.nativeEnum(ReferenceItemType).optional(),
    includeInactive: z.boolean().optional(),
  })
  .strict();

export function formatZodError(err: z.ZodError): { message: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  let firstMessage: string | undefined;
  for (const issue of err.issues) {
    if (issue.code === 'unrecognized_keys') {
      const keys = (issue as { keys?: string[] }).keys ?? [];
      for (const key of keys) {
        const msg = `الحقل '${key}' غير مدعوم أو غير معترف به.`;
        if (!fieldErrors[key]) {
          fieldErrors[key] = msg;
        }
        if (!firstMessage) firstMessage = msg;
      }
      if (keys.length === 0) {
        const msg = 'يوجد حقول غير مدعومة أو غير معترف بها.';
        if (!fieldErrors['root']) fieldErrors['root'] = msg;
        if (!firstMessage) firstMessage = msg;
      }
    } else {
      const path = issue.path.join('.') || 'root';
      if (!fieldErrors[path]) {
        fieldErrors[path] = issue.message;
      }
      if (!firstMessage) firstMessage = issue.message;
    }
  }
  return {
    message: firstMessage ?? 'بيانات غير صالحة',
    fieldErrors,
  };
}

// ==========================================
// Error Classes
// ==========================================
export class ReferenceValidationError extends Error {
  fieldErrors?: Record<string, string>;
  constructor(message: string, fieldErrors?: Record<string, string>) {
    super(message);
    this.name = 'ReferenceValidationError';
    this.fieldErrors = fieldErrors;
  }
}

export class ConcurrencyConflictError extends Error {
  constructor(message = 'تم تعديل هذا السجل بواسطة مستخدم آخر. يرجى تحديث الصفحة والمحاولة مجدداً.') {
    super(message);
    this.name = 'ConcurrencyConflictError';
  }
}

export class NotFoundError extends Error {
  constructor(message = 'السجل المطلوب غير موجود.') {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class UnauthorizedError extends Error {
  constructor(message = 'غير مصرح. يرجى تسجيل الدخول أولاً.') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}