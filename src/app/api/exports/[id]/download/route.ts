import { NextResponse } from 'next/server';
import {
  authorizeExportDownload,
  exportHttpErrorResponse,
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
    const requestId = request.headers.get('x-request-id');
    const result = await authorizeExportDownload(actor, id, { requestId });

    return new NextResponse(new Uint8Array(result.bytes), {
      status: 200,
      headers: result.headers,
    });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}