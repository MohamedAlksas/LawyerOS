import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  documentHttpErrorResponse,
  parseJsonMutationBody,
  requireDocumentActor,
  verifyDocumentMutationOrigin,
} from '@/modules/documents/document-http';
import { finalizeUpload } from '@/modules/documents/document-service';
import { DocumentValidationError, type FinalizeUploadInput } from '@/modules/documents/document-types';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ attemptId: string }> }
) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const { attemptId } = await params;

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
            'PAYLOAD_TOO_LARGE',
          );
        }
        isZeroLength = parsedLength === 0;
      }
      if (!isZeroLength) {
        body = await parseJsonMutationBody(request, { allowEmpty: true });
        if ('attemptId' in body && body.attemptId !== attemptId) {
          throw new DocumentValidationError('معرف محاولة الرفع لا يطابق المسار.');
        }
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
              'يجب إرسال ترويسة Content-Type: application/json مع بيانات الإنهاء.'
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

    const input: FinalizeUploadInput = {
      ...(body as Omit<FinalizeUploadInput, 'attemptId'>),
      attemptId,
    };

    const data = await finalizeUpload(actor, input);
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return documentHttpErrorResponse(error);
  }
}
