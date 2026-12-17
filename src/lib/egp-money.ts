import { normalizeArabicDigits, stripBidiMarks } from '@/lib/normalization';

export const EGP_CURRENCY = 'EGP' as const;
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
    return BigInt(value);
  }

  if (typeof value === 'string') {
    const trimmed = stripBidiMarks(value).trim();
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

  const trimmed = stripBidiMarks(value).trim();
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
function parseExactPiastresBigInt(piastres: bigint | string): bigint {
  if (typeof piastres === 'bigint') return piastres;
  if (!/^-?\d+$/.test(piastres)) {
    throw new Error(`Invalid piastres integer string: "${piastres}"`);
  }
  return BigInt(piastres);
}

export function piastresToEgpDecimalString(piastres: bigint | string): string {
  const val = parseExactPiastresBigInt(piastres);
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
  const val = parseExactPiastresBigInt(piastres);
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
