import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  documentHttpErrorResponse,
  requireDocumentActor,
  verifyDocumentReadOrigin,
} from '@/modules/documents/document-http';
import { authorizeDownload } from '@/modules/documents/document-service';
import { DocumentValidationError } from '@/modules/documents/document-types';

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function sanitizeRequestId(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return REQUEST_ID_RE.test(trimmed) ? trimmed : null;
}

function getSingleQueryParam(sp: URLSearchParams, name: string): string | null {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new DocumentValidationError('معاملات الطلب غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  return values[0] ?? null;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let authorized: Awaited<ReturnType<typeof authorizeDownload>> | null = null;
  try {
    const originRejection = verifyDocumentReadOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'READ_DOCUMENTS');
    const { id } = await params;
    const sp = new URL(request.url).searchParams;

    const rawDisposition = getSingleQueryParam(sp, 'disposition');
    let disposition: 'inline' | 'attachment' = 'attachment';
    if (rawDisposition !== null) {
      if (rawDisposition !== 'inline' && rawDisposition !== 'attachment') {
        throw new DocumentValidationError('معامل طريقة العرض (disposition) غير صالح.');
      }
      disposition = rawDisposition;
    }

    const rawVersionId = getSingleQueryParam(sp, 'versionId');
    let versionId: string | undefined;
    if (rawVersionId !== null) {
      const trimmedVersionId = rawVersionId.trim();
      if (!trimmedVersionId) {
        throw new DocumentValidationError('معرف نسخة المستند غير صالح.');
      }
      versionId = trimmedVersionId;
    }
    authorized = await authorizeDownload(actor, id, versionId, {
      disposition,
      requestId: sanitizeRequestId(request.headers.get('x-request-id')),
    });

    const nodeStream = await authorized.openStream();
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

    return new NextResponse(webStream, {
      status: 200,
      headers: authorized.headers,
    });
  } catch (error) {
    await authorized?.close?.().catch(() => {});
    return documentHttpErrorResponse(error);
  }
}

// HEAD and non-GET mutations must not run the download audit or open a file stream.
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
