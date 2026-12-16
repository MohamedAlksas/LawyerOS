import { NextResponse } from 'next/server';
import {
  EXPORT_NO_STORE_HEADERS,
  exportHttpErrorResponse,
  parseExportJsonBody,
  previewReport,
  requireExportActor,
  verifyExportMutationOrigin,
} from '@/modules/operations';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  const originErr = verifyExportMutationOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    const body = await parseExportJsonBody(request);
    const preview = await previewReport(actor, body as never);
    return NextResponse.json({ success: true, preview }, { status: 200, headers: EXPORT_NO_STORE_HEADERS });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}