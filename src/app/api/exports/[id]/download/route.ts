import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import {
  authorizeExportDownloadStream,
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

  let closeStream: (() => Promise<void>) | undefined;
  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    const { id } = await context.params;
    const requestId = sanitizeExportRequestId(request.headers.get('x-request-id'));
    const result = await authorizeExportDownloadStream(actor, id, { requestId });
    closeStream = result.close;

    const webStream = Readable.toWeb(result.stream) as ReadableStream<Uint8Array>;
    return new NextResponse(webStream, {
      status: 200,
      headers: result.headers,
    });
  } catch (error) {
    await closeStream?.().catch(() => {});
    return exportHttpErrorResponse(error);
  }
}

// HEAD and non-GET mutations must not run download audit or read export bytes.
function methodNotAllowed() {
  return exportMethodNotAllowedResponse('GET');
}

export const HEAD = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;