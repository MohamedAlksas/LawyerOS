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
        try {
          columnMapping = JSON.parse(rawMap) as Partial<Record<ImportTemplateColumn, string>>;
        } catch {
          throw new ImportValidationError('تنسيق تعيين الأعمدة (columnMapping) غير صالح.');
        }
      }
    } else if (contentType.includes('application/json')) {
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
      if (body.columnMapping && typeof body.columnMapping === 'object' && !Array.isArray(body.columnMapping)) {
        columnMapping = body.columnMapping as Partial<Record<ImportTemplateColumn, string>>;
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