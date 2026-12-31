import { normalizeArabicDigits, stripBidiMarks } from '@/lib/normalization';
import type { IdentificationType } from '@/modules/parties/types';

/**
 * Mirrors src/modules/parties/validation.ts phone rules:
 * ASCII (0-9), Arabic-Indic (٠-٩), Persian (۰-۹) digits plus standard separators,
 * with 7..20 digits after stripping non-digits.
 */
const PHONE_ALLOWED_CHAR_REGEX = /^[\d\u0660-\u0669\u06F0-\u06F9\s+()\-]{7,25}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidPartyPhoneNumber(val: string): boolean {
  const cleaned = stripBidiMarks(val);
  if (!PHONE_ALLOWED_CHAR_REGEX.test(cleaned)) return false;
  const digitsOnly = normalizeArabicDigits(cleaned).replace(/\D/g, '');
  return digitsOnly.length >= 7 && digitsOnly.length <= 20;
}

export interface PartyFormValidationInput {
  name: string;
  primaryPhone: string;
  additionalPhonesText: string;
  email: string;
  address: string;
  notes: string;
  hasIdentity: boolean;
  identificationType: IdentificationType;
  identityNumber: string;
}

export interface PartyFormValidationResult {
  fieldErrors: Record<string, string>;
  normalizedAdditionalPhones: string[];
}

export function inlinePartyDraftScope(
  formContext: 'matter-new' | 'matter-detail',
  roleContext: 'CLIENT' | 'OPPONENT' | 'OTHER',
  matterId?: string | null
): string {
  const scopeMatter = matterId && matterId.trim() ? matterId.trim() : 'new';
  return `inline-party:${formContext}:${scopeMatter}:${roleContext}`;
}

export function validatePartyFormFields(
  input: PartyFormValidationInput
): PartyFormValidationResult {
  const fieldErrors: Record<string, string> = {};
  const trimmedName = input.name.trim();

  if (!trimmedName) {
    fieldErrors.name = 'اسم الطرف مطلوب ولا يمكن تركه فارغاً.';
  } else if (trimmedName.length > 200) {
    fieldErrors.name = 'اسم الطرف لا يمكن أن يتجاوز 200 حرف.';
  }

  const trimmedPrimaryPhone = input.primaryPhone.trim();
  if (trimmedPrimaryPhone && !isValidPartyPhoneNumber(trimmedPrimaryPhone)) {
    fieldErrors.primaryPhone =
      'رقم الهاتف يجب أن يحتوي على 7 إلى 20 رقماً بصيغة مقبولة (يقبل الأرقام العربية واللاتينية).';
  }

  const normalizedAdditionalPhones = input.additionalPhonesText
    .split(/[,،]/)
    .map((phone) => phone.trim())
    .filter(Boolean);

  if (normalizedAdditionalPhones.length > 20) {
    fieldErrors.additionalPhones = 'الحد الأقصى لأرقام الهواتف الإضافية هو 20 رقماً.';
  } else if (normalizedAdditionalPhones.some((phone) => !isValidPartyPhoneNumber(phone))) {
    fieldErrors.additionalPhones =
      'كل رقم هاتف إضافي يجب أن يحتوي على 7 إلى 20 رقماً بصيغة مقبولة (يقبل الأرقام العربية واللاتينية).';
  }

  const trimmedEmail = input.email.trim();
  if (trimmedEmail) {
    if (!EMAIL_REGEX.test(trimmedEmail) || trimmedEmail.length > 254) {
      fieldErrors.email = 'صيغة البريد الإلكتروني غير صحيحة.';
    }
  }

  if (input.address.trim().length > 500) {
    fieldErrors.address = 'العنوان لا يمكن أن يتجاوز 500 حرف.';
  }

  if (input.notes.trim().length > 2000) {
    fieldErrors.notes = 'الملاحظات لا يمكن أن تتجاوز 2000 حرف.';
  }

  if (input.hasIdentity && input.identityNumber.trim()) {
    const trimmedId = input.identityNumber.trim();
    if (trimmedId.length > 50) {
      fieldErrors.identityNumber = 'رقم إثبات الهوية لا يمكن أن يتجاوز 50 حرفاً.';
    } else if (input.identificationType === 'NATIONAL_ID') {
      const normalizedId = normalizeArabicDigits(stripBidiMarks(trimmedId)).replace(/[\s-]+/g, '');
      if (!/^\d{14}$/.test(normalizedId)) {
        fieldErrors.identityNumber = 'الرقم القومي المصري يجب أن يتكون من 14 رقماً.';
      }
    }
  }

  return { fieldErrors, normalizedAdditionalPhones };
}