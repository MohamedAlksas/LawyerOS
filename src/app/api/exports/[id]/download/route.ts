import { NextResponse } from 'next/server';
import {
  authorizeExportDownload,
  exportHttpErrorResponse,
  exportMethodNotAllowedResponse,
  requireExportActor,
  sanitizeExportRequestId,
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
    const requestId = sanitizeExportRequestId(request.headers.get('x-request-id'));
    const result = await authorizeExportDownload(actor, id, { requestId });

    return new NextResponse(new Uint8Array(result.bytes), {
      status: 200,
      headers: result.headers,
    });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}

// HEAD and non-GET mutations must not run download audit or read export bytes.
function methodNotAllowed() {
  return exportMethodNotAllowedResponse('GET');
}

export const HEAD = methodNotAllowed;
export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;