import { NextResponse } from 'next/server';
import {
  EXPORT_NO_STORE_HEADERS,
  exportHttpErrorResponse,
  getExportJob,
  requireExportActor,
  verifyExportReadOrigin,
} from '@/modules/operations';

export const runtime = 'nodejs';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const originErr = verifyExportReadOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    const { id } = await context.params;
    const job = await getExportJob(actor, id);
    return NextResponse.json({ success: true, job }, { status: 200, headers: EXPORT_NO_STORE_HEADERS });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}