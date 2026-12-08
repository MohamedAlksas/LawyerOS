import { NextResponse } from 'next/server';
import {
  EXPORT_NO_STORE_HEADERS,
  exportHttpErrorResponse,
  requireExportActor,
  retryExportJob,
  sanitizeExportRequestId,
  verifyExportMutationOrigin,
} from '@/modules/operations';

export const runtime = 'nodejs';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const originErr = verifyExportMutationOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    const { id } = await context.params;
    const requestId = sanitizeExportRequestId(request.headers.get('x-request-id'));
    const job = await retryExportJob(actor, id, { requestId });
    return NextResponse.json({ success: true, job }, { status: 202, headers: EXPORT_NO_STORE_HEADERS });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}