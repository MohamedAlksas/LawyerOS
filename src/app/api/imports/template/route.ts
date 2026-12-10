import { NextResponse } from 'next/server';
import {
  buildImportTemplateCsv,
  buildSyntheticSampleImportCsv,
  getImportTemplateSpec,
  IMPORT_NO_STORE_HEADERS,
  importHttpErrorResponse,
  requireImportActor,
  verifyImportReadOrigin,
} from '@/modules/operations';

export async function GET(request: Request) {
  const originErr = verifyImportReadOrigin(request);
  if (originErr) return originErr;

  try {
    await requireImportActor(request);
    const url = new URL(request.url);
    if (url.searchParams.get('format') === 'spec') {
      return NextResponse.json(
        { success: true, spec: getImportTemplateSpec() },
        { status: 200, headers: IMPORT_NO_STORE_HEADERS }
      );
    }
    const isSample = url.searchParams.get('sample') === '1';
    const csv = isSample ? buildSyntheticSampleImportCsv() : buildImportTemplateCsv();
    const filename = isSample ? 'lawoffice-import-v1-sample.csv' : 'lawoffice-import-v1-template.csv';

    return new NextResponse(Buffer.from(csv, 'utf-8'), {
      status: 200,
      headers: {
        ...IMPORT_NO_STORE_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    return importHttpErrorResponse(error);
  }
}