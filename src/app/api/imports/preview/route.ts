import { NextResponse } from 'next/server';
import {
  IMPORT_NO_STORE_HEADERS,
  importHttpErrorResponse,
  ImportValidationError,
  type ImportTemplateColumn,
  MAX_IMPORT_FILE_BYTES,
  previewImport,
  requireImportActor,
  verifyImportMutationOrigin,
} from '@/modules/operations';

function parseAndValidateColumnMapping(
  raw: unknown
): Partial<Record<ImportTemplateColumn, string>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ImportValidationError('تنسيق تعيين الأعمدة (columnMapping) غير صالح.');
  }
  const result: Partial<Record<ImportTemplateColumn, string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new ImportValidationError(
        `قيمة تعيين العمود للحقل "${key}" يجب أن تكون نصاً.`
      );
    }
    result[key as ImportTemplateColumn] = value;
  }
  return result;
}

export async function POST(request: Request) {
  const originErr = verifyImportMutationOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireImportActor(request);
    const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';

    let sourceNamespace = '';
    let filename = 'import.csv';
    let csvBytes: Buffer;
    let columnMapping: Partial<Record<ImportTemplateColumn, string>> | undefined;

    if (contentType.includes('multipart/form-data')) {
      const contentLengthHeader = request.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > MAX_IMPORT_FILE_BYTES + 256 * 1024) {
          throw new ImportValidationError('حجم ملف CSV يتجاوز الحد الأقصى المسموح به (2 ميجابايت).');
        }
      }
      const formData = await request.formData();
      sourceNamespace = String(formData.get('sourceNamespace') ?? '');
      const file = formData.get('file');
      if (!(file instanceof File)) {
        throw new ImportValidationError('يرجى إرفاق ملف CSV صالح.');
      }
      if (file.size > MAX_IMPORT_FILE_BYTES) {
        throw new ImportValidationError('حجم ملف CSV يتجاوز الحد الأقصى المسموح به (2 ميجابايت).');
      }
      filename = file.name || 'import.csv';
      csvBytes = Buffer.from(await file.arrayBuffer());
      const rawMap = formData.get('columnMapping');
      if (typeof rawMap === 'string' && rawMap.trim().length > 0) {
        let parsedMap: unknown;
        try {
          parsedMap = JSON.parse(rawMap);
        } catch {
          throw new ImportValidationError('تنسيق تعيين الأعمدة (columnMapping) غير صالح.');
        }
        columnMapping = parseAndValidateColumnMapping(parsedMap);
      }
    } else if (contentType.includes('application/json')) {
      const contentLengthHeader = request.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > MAX_IMPORT_FILE_BYTES * 2) {
          throw new ImportValidationError('حجم طلب JSON يتجاوز الحد الأقصى المسموح به.');
        }
      }
      const body = (await request.json().catch(() => null)) as {
        sourceNamespace?: unknown;
        filename?: unknown;
        csvText?: unknown;
        columnMapping?: unknown;
      } | null;
      if (!body || typeof body.csvText !== 'string') {
        throw new ImportValidationError('محتوى CSV مطلوب.');
      }
      sourceNamespace = typeof body.sourceNamespace === 'string' ? body.sourceNamespace : '';
      filename = typeof body.filename === 'string' ? body.filename : 'import.csv';
      csvBytes = Buffer.from(body.csvText, 'utf-8');
      if (body.columnMapping !== undefined && body.columnMapping !== null) {
        columnMapping = parseAndValidateColumnMapping(body.columnMapping);
      }
    } else {
      throw new ImportValidationError('نوع المحتوى غير مدعوم؛ استخدم multipart/form-data أو application/json.');
    }

    const batch = await previewImport(actor, {
      sourceNamespace,
      filename,
      csvBytes,
      columnMapping,
    });

    return NextResponse.json(
      { success: true, batch },
      { status: 201, headers: IMPORT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return importHttpErrorResponse(error);
  }
}