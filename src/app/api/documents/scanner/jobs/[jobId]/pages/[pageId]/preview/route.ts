import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentReadOrigin,
} from '@/modules/documents/scanner-http';
import { getScanJobPagePreview } from '@/modules/documents/scanner-service';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ jobId: string; pageId: string }> }
) {
  let preview: Awaited<ReturnType<typeof getScanJobPagePreview>> | null = null;
  try {
    const originRejection = verifyDocumentReadOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'READ_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: true });
    const { jobId, pageId } = await params;
    preview = await getScanJobPagePreview(actor, jobId, pageId, { origin });

    const nodeStream = await preview.openStream();
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

    return new NextResponse(webStream, {
      status: 200,
      headers: {
        ...DOCUMENT_NO_STORE_HEADERS,
        'Content-Type': preview.mimeType,
        'Content-Length': String(preview.sizeBytes),
        'Content-Disposition': 'inline',
        'Accept-Ranges': 'none',
        'Cache-Control': 'private, no-store, max-age=0',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
      },
    });
  } catch (error) {
    await preview?.close().catch(() => {});
    return scannerHttpErrorResponse(error);
  }
}

function methodNotAllowedResponse() {
  return new NextResponse(null, {
    status: 405,
    headers: { ...DOCUMENT_NO_STORE_HEADERS, Allow: 'GET' },
  });
}

export const HEAD = methodNotAllowedResponse;
export const OPTIONS = methodNotAllowedResponse;
export const POST = methodNotAllowedResponse;
export const PUT = methodNotAllowedResponse;
export const PATCH = methodNotAllowedResponse;
export const DELETE = methodNotAllowedResponse;
