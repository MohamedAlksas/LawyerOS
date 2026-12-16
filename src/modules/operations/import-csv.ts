import { normalizeArabicDigits, normalizeArabicText, stripBidiMarks } from '@/lib/normalization';
import {
  FORBIDDEN_BALANCE_COLUMN_PATTERNS,
  IMPORT_HEADER_ALIASES,
  IMPORT_TEMPLATE_COLUMN_LABELS_AR,
  IMPORT_TEMPLATE_COLUMNS,
  IMPORT_TEMPLATE_TYPE,
  IMPORT_TEMPLATE_VERSION,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_ROWS,
  type ImportTemplateColumn,
  type ImportTemplateSpecDTO,
  ImportValidationError,
} from './import-types';

const STRICT_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MULTI_VALUE_DELIM_RE = /[,،;|&+\r\n]/;

export interface ParsedCsvData {
  headers: string[];
  rows: Array<{ rowNumber: number; values: string[] }>;
}

export function decodeStrictUtf8Csv(bytes: Buffer): string {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new ImportValidationError('ملف CSV فارغ.');
  }
  if (bytes.length > MAX_IMPORT_FILE_BYTES) {
    throw new ImportValidationError(
      `حجم ملف CSV يتجاوز الحد الأقصى المسموح به (${Math.floor(MAX_IMPORT_FILE_BYTES / (1024 * 1024))} ميجابايت).`
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportValidationError('يجب أن يكون ترميز الملف UTF-8 صالحاً.');
  }
  if (text.includes('\u0000')) {
    throw new ImportValidationError('يحتوي الملف على محارف تحكم غير صالحة (NUL).');
  }
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
  }
  if (text.trim().length === 0) {
    throw new ImportValidationError('ملف CSV لا يحتوي على أي بيانات.');
  }
  return text;
}

export function parseStrictRfc4180Csv(text: string): ParsedCsvData {
  const records: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldStarted = false;
  let justClosedQuote = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      if (ch === ',') {
        currentRow.push(currentField);
        currentField = '';
        fieldStarted = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
        currentRow.push(currentField);
        records.push(currentRow);
        currentRow = [];
        currentField = '';
        fieldStarted = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === '\n') {
        currentRow.push(currentField);
        records.push(currentRow);
        currentRow = [];
        currentField = '';
        fieldStarted = false;
        justClosedQuote = false;
        continue;
      }
      throw new ImportValidationError('تنسيق CSV غير صالح: توجد محارف غير متوقعة بعد علامة الاقتباس المغلقة.');
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }
    if (ch === '"' && fieldStarted) {
      throw new ImportValidationError('تنسيق CSV غير صالح: علامة اقتباس غير مغلقة أو في غير موضعها.');
    }
    if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
      fieldStarted = false;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i++;
        currentRow.push(currentField);
        records.push(currentRow);
        currentRow = [];
        currentField = '';
        fieldStarted = false;
        continue;
      }
      throw new ImportValidationError('تنسيق CSV غير صالح: سطر غير مكتمل (CR بدون LF).');
    }
    if (ch === '\n') {
      currentRow.push(currentField);
      records.push(currentRow);
      currentRow = [];
      currentField = '';
      fieldStarted = false;
      continue;
    }
    currentField += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    throw new ImportValidationError('تنسيق CSV غير صالح: علامة اقتباس غير مغلقة في نهاية الملف.');
  }

  if (fieldStarted || currentRow.length > 0) {
    currentRow.push(currentField);
    records.push(currentRow);
  }

  // Drop trailing completely empty line if file ended with newline
  while (
    records.length > 0 &&
    records[records.length - 1]!.length === 1 &&
    records[records.length - 1]![0] === ''
  ) {
    records.pop();
  }

  if (records.length === 0) {
    throw new ImportValidationError('ملف CSV فارغ.');
  }

  const rawHeaders = records[0]!.map((h) => h.trim());
  if (rawHeaders.length === 0 || rawHeaders.some((h) => h.length === 0)) {
    throw new ImportValidationError('صف العناوين في CSV يحتوي على عمود فارغ.');
  }

  const seenHeaders = new Set<string>();
  for (const h of rawHeaders) {
    const key = normalizeArabicText(stripBidiMarks(h)).toLowerCase();
    if (seenHeaders.has(key)) {
      throw new ImportValidationError(`يوجد عمود مكرر في ملف CSV: ${h}`);
    }
    seenHeaders.add(key);
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw new ImportValidationError('ملف CSV يحتوي على العناوين فقط دون أي صفوف بيانات.');
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `عدد الصفوف (${dataRecords.length}) يتجاوز الحد الأقصى لدفعة الاستيراد الواحدة (${MAX_IMPORT_ROWS} صف).`
    );
  }

  const rows: Array<{ rowNumber: number; values: string[] }> = [];
  for (let idx = 0; idx < dataRecords.length; idx++) {
    const row = dataRecords[idx]!;
    const rowNumber = idx + 1;
    if (row.length !== rawHeaders.length) {
      throw new ImportValidationError(
        `الصف رقم ${rowNumber} يحتوي على ${row.length} أعمدة بينما يتوقع الملف ${rawHeaders.length} عموداً.`
      );
    }
    rows.push({ rowNumber, values: row });
  }

  return { headers: rawHeaders, rows };
}

export function assertNoForbiddenBalanceColumns(headers: string[]): void {
  for (const header of headers) {
    const trimmed = header.trim();
    const normalized = normalizeArabicText(stripBidiMarks(trimmed));
    if (
      FORBIDDEN_BALANCE_COLUMN_PATTERNS.some((re) => re.test(trimmed) || re.test(normalized))
    ) {
      throw new ImportValidationError(
        `العمود "${trimmed}" مرفوض: استيراد الأرصدة أو الأتعاب أو الأمانات المالية غير مسموح عبر قالب CSV. استخدم شاشة الحسابات المخصصة للأرصدة الافتتاحية.`
      );
    }
  }
}

export function resolveImportColumnMapping(
  headers: string[],
  explicitMapping?: Partial<Record<ImportTemplateColumn, string>>
): Record<ImportTemplateColumn, string | null> {
  if (explicitMapping !== undefined) {
    if (
      typeof explicitMapping !== 'object' ||
      explicitMapping === null ||
      Array.isArray(explicitMapping)
    ) {
      throw new ImportValidationError('تنسيق تعيين الأعمدة (columnMapping) غير صالح.');
    }
    const validCols = new Set<string>(IMPORT_TEMPLATE_COLUMNS);
    for (const [key, value] of Object.entries(explicitMapping)) {
      if (!validCols.has(key)) {
        throw new ImportValidationError(`حقل التعيين "${key}" غير معروف في قالب الاستيراد.`);
      }
      if (value !== undefined && typeof value !== 'string') {
        throw new ImportValidationError(
          `قيمة تعيين العمود للحقل "${key}" يجب أن تكون نصاً.`
        );
      }
    }
  }

  assertNoForbiddenBalanceColumns(headers);

  const normalizeHeaderKey = (val: string) =>
    normalizeArabicText(stripBidiMarks(val)).toLowerCase();

  const headerLookup = new Map<string, string>();
  for (const h of headers) {
    headerLookup.set(normalizeHeaderKey(h), h);
  }

  const mapping = {} as Record<ImportTemplateColumn, string | null>;
  const usedHeaders = new Set<string>();

  // Pass 1: resolve explicit mappings so auto-aliases never steal an explicitly mapped header
  for (const col of IMPORT_TEMPLATE_COLUMNS) {
    const explicit = explicitMapping?.[col]?.trim();
    if (explicit) {
      const matched = headerLookup.get(normalizeHeaderKey(explicit));
      if (!matched) {
        throw new ImportValidationError(
          `العمود المحدد في التعيين للحقل "${col}" غير موجود في الملف: ${explicit}`
        );
      }
      if (usedHeaders.has(matched)) {
        throw new ImportValidationError(`لا يمكن ربط العمود "${matched}" بأكثر من حقل واحد.`);
      }
      mapping[col] = matched;
      usedHeaders.add(matched);
    } else {
      mapping[col] = null;
    }
  }

  // Pass 2: auto-match remaining unmapped template columns via aliases
  for (const col of IMPORT_TEMPLATE_COLUMNS) {
    if (mapping[col] !== null) continue;
    const aliases = IMPORT_HEADER_ALIASES[col];
    for (const alias of aliases) {
      const candidate = headerLookup.get(normalizeHeaderKey(alias));
      if (candidate && !usedHeaders.has(candidate)) {
        mapping[col] = candidate;
        usedHeaders.add(candidate);
        break;
      }
    }
  }

  if (!mapping.source_row_id) {
    throw new ImportValidationError(
      'القالب يتطلب عمود "source_row_id" لتحديد الهوية المصدرية الثابتة لكل صف.'
    );
  }
  if (!mapping.matter_title) {
    throw new ImportValidationError('القالب يتطلب عمود "matter_title" لعنوان الملف.');
  }

  return mapping;
}

export function findUnmappedImportHeaders(
  headers: string[],
  mapping: Record<ImportTemplateColumn, string | null>
): string[] {
  const mappedHeaders = new Set<string>();
  for (const col of IMPORT_TEMPLATE_COLUMNS) {
    const mapped = mapping[col];
    if (mapped) {
      mappedHeaders.add(mapped);
    }
  }
  return headers.filter((h) => !mappedHeaders.has(h));
}

export function parseStrictImportDate(
  raw: string
):
  | { ok: true; value: string; transformed: boolean; originalValue: string }
  | { ok: false; code: 'AMBIGUOUS_OR_INVALID_DATE'; message: string } {
  const trimmed = raw.trim();
  const cleaned = stripBidiMarks(trimmed).trim();
  const normalizedDigits = normalizeArabicDigits(cleaned);
  const match = STRICT_ISO_DATE_RE.exec(normalizedDigits);
  if (!match) {
    return {
      ok: false,
      code: 'AMBIGUOUS_OR_INVALID_DATE',
      message: `التاريخ "${trimmed}" غير صالح أو غامض؛ يجب استخدام الصيغة الميلادية الصريحة YYYY-MM-DD فقط.`,
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 1900 ||
    year > 2100 ||
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return {
      ok: false,
      code: 'AMBIGUOUS_OR_INVALID_DATE',
      message: `التاريخ "${trimmed}" لا يطابق يوماً تقويمياً صحيحاً (1900–2100).`,
    };
  }

  return {
    ok: true,
    value: normalizedDigits,
    transformed: normalizedDigits !== trimmed,
    originalValue: trimmed,
  };
}

export function parseStrictImportTime(
  raw: string
):
  | { ok: true; value: string; transformed: boolean; originalValue: string }
  | { ok: false; code: 'INVALID_TIME_FORMAT'; message: string } {
  const trimmed = raw.trim();
  const cleaned = stripBidiMarks(trimmed).trim();
  const normalizedDigits = normalizeArabicDigits(cleaned);
  const match = STRICT_TIME_RE.exec(normalizedDigits);
  if (!match) {
    return {
      ok: false,
      code: 'INVALID_TIME_FORMAT',
      message: `الوقت "${trimmed}" غير صالح؛ استخدم الصيغة HH:mm (مثال 09:30) أو اتركه فارغاً.`,
    };
  }
  return {
    ok: true,
    value: normalizedDigits,
    transformed: normalizedDigits !== trimmed,
    originalValue: trimmed,
  };
}

export function hasMultiValueAmbiguity(raw: string, allowSlash = false): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (MULTI_VALUE_DELIM_RE.test(trimmed)) return true;
  if (!allowSlash && trimmed.includes('/')) return true;
  return false;
}

function escapeCsvCell(val: string): string {
  if (/[",\r\n]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function buildImportTemplateCsv(): string {
  const header = IMPORT_TEMPLATE_COLUMNS.join(',');
  return `\uFEFF${header}\r\n`;
}

export function buildSyntheticSampleImportCsv(): string {
  const header = IMPORT_TEMPLATE_COLUMNS.join(',');
  const sampleRows: string[][] = [
    [
      'SYN-2026-001',
      'PF-2026-101',
      'دعوى مطالبة تجارية - شركة النيل التجريبية',
      'شركة النيل للمستلزمات (بيانات تجريبية)',
      '01000000101',
      'LITIGATION',
      'تجاري',
      'محكمة القاهرة الابتدائية',
      'مدني كلي',
      '1450',
      '2026',
      '2026-12-20',
      '09:30',
      'خزانة أ - رف 2',
      'UNREVIEWED',
      'أحمد المراجع',
      '2026-12-10',
    ],
    [
      'SYN-2026-002',
      'PF-2026-102',
      'مراجعة عقد توريد تجريبي بدون رقم قضائي',
      'طارق عبد الله التجريبي',
      '01000000102',
      'CONTRACT',
      'عقود',
      '',
      '',
      '',
      '',
      '',
      '',
      'خزانة ب - رف 1',
      'VERIFIED',
      'أحمد المراجع',
      '2026-12-10',
    ],
  ];
  const body = sampleRows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
  return `\uFEFF${header}\r\n${body}\r\n`;
}

export function getImportTemplateSpec(): ImportTemplateSpecDTO {
  return {
    templateType: IMPORT_TEMPLATE_TYPE,
    templateVersion: IMPORT_TEMPLATE_VERSION,
    maxFileBytes: MAX_IMPORT_FILE_BYTES,
    maxRows: MAX_IMPORT_ROWS,
    columns: IMPORT_TEMPLATE_COLUMNS.map((key) => ({
      key,
      labelAr: IMPORT_TEMPLATE_COLUMN_LABELS_AR[key],
      required: key === 'source_row_id' || key === 'matter_title',
    })),
    limitsAr: [
      'قالب واحد محدود لملفات القضايا الفردية فقط (حتى 500 صف وبحجم أقصى 2 ميجابايت بترميز UTF-8).',
      'يتطلب معرّف مصدر ثابت (sourceNamespace + source_row_id) لمنع التكرار عند إعادة التشغيل.',
      'التواريخ بصيغة YYYY-MM-DD الميلادية الصريحة فقط؛ التواريخ الغامضة تتوقف للمراجعة ولا تُخمَّن.',
      'الحالات متعددة الأطراف أو متعددة القضايا في خلية واحدة تتوقف للمراجعة.',
      'غير مسموح باستيراد الأرصدة أو الأتعاب أو الأمانات المالية عبر CSV؛ تُدخل عبر شاشة الحسابات.',
      'البيانات الناقصة (مثل غياب الموكل أو رقم القضية) تبقى مسودة صريحة تحتاج مراجعة.',
    ],
  };
}