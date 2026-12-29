import { NextResponse } from 'next/server';
import { DocumentValidationError } from '@/modules/documents/document-types';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  parseJsonMutationBody,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentMutationOrigin,
  verifyDocumentReadOrigin,
} from '@/modules/documents/scanner-http';
import { cancelScanJob, getScanJob } from '@/modules/documents/scanner-service';
import type { CancelScanJobInput } from '@/modules/documents/scanner-types';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const originRejection = verifyDocumentReadOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'READ_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: true });
    const { jobId } = await params;
    const data = await getScanJob(actor, jobId, { origin });
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: false });
    const { jobId } = await params;

    const rawContentType = request.headers.get('content-type');
    let body: Record<string, unknown> = {};
    if (rawContentType !== null) {
      const normalizedContentType = rawContentType.split(';', 1)[0].trim().toLowerCase();
      if (normalizedContentType !== 'application/json') {
        throw new DocumentValidationError('صيغة البيانات غير صحيحة (يجب إرسال JSON).');
      }
      const rawContentLength = request.headers.get('content-length');
      let isZeroLength = false;
      if (rawContentLength !== null) {
        const trimmedLength = rawContentLength.trim();
        if (!/^\d+$/.test(trimmedLength)) {
          throw new DocumentValidationError('ترويسة طول المحتوى (Content-Length) غير صالحة.');
        }
        const parsedLength = Number(trimmedLength);
        if (!Number.isSafeInteger(parsedLength)) {
          throw new DocumentValidationError(
            'ترويسة طول المحتوى (Content-Length) غير صالحة.',
            undefined,
            'PAYLOAD_TOO_LARGE'
          );
        }
        isZeroLength = parsedLength === 0;
      }
      if (!isZeroLength) {
        body = await parseJsonMutationBody(request, { allowEmpty: true });
      }
    } else if (request.body) {
      const reader = request.body.getReader();
      let completed = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            completed = true;
            break;
          }
          if (value && value.byteLength > 0) {
            await reader.cancel().catch(() => {});
            completed = true;
            throw new DocumentValidationError(
              'يجب إرسال ترويسة Content-Type: application/json مع بيانات الإلغاء.'
            );
          }
        }
      } finally {
        if (!completed) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore already released lock
        }
      }
    }

    const data = await cancelScanJob(actor, jobId, body as unknown as CancelScanJobInput, { origin });
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
