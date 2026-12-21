import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import type { Actor, Permission } from '@/modules/identity/types';
import { isMaintenanceWriteBlockedError } from '@/modules/operations/backup-gate';
import { documentError, documentStatusFromErrorCode } from './document-errors';
import { DocumentValidationError, MAX_DOCUMENT_BYTES } from './document-types';

export const DOCUMENT_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export function documentHttpErrorResponse(error: unknown) {
  if (isMaintenanceWriteBlockedError(error)) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 503, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }
  const problem = documentError(error);
  const code = !problem.success ? problem.code : 'INTERNAL_ERROR';
  return NextResponse.json(problem, {
    status: documentStatusFromErrorCode(code),
    headers: DOCUMENT_NO_STORE_HEADERS,
  });
}

const MAX_JSON_MUTATION_BYTES = 128 * 1024; // 128 KiB

function isDisallowedFetchSite(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  return secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none';
}

export function verifyDocumentReadOrigin(request: Request): NextResponse | null {
  if (isDisallowedFetchSite(request)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من مصدر خارجي.' },
      { status: 403, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (origin !== null && !trustedOrigins.has(origin)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }
  return null;
}

export function verifyDocumentMutationOrigin(request: Request): NextResponse | null {
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (
    !origin ||
    !trustedOrigins.has(origin) ||
    isDisallowedFetchSite(request)
  ) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }
  return null;
}

export async function requireDocumentActor(
  request: Request,
  requiredPermission: Permission
): Promise<Actor> {
  return await requireActor({
    headers: request.headers,
    requiredPermission,
  });
}

export async function parseJsonMutationBody(
  request: Request,
  options?: { allowEmpty?: boolean }
): Promise<Record<string, unknown>> {
  const allowEmpty = options?.allowEmpty ?? false;
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new DocumentValidationError('صيغة البيانات غير صحيحة (يجب إرسال JSON).');
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      throw new DocumentValidationError('ترويسة طول المحتوى (Content-Length) غير صالحة.');
    }
    const parsedLength = Number(trimmedLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_JSON_MUTATION_BYTES) {
      throw new DocumentValidationError(
        'حجم بيانات الطلب يتجاوز الحد الأقصى المسموح به (128 كيلوبايت).',
        undefined,
        'PAYLOAD_TOO_LARGE'
      );
    }
  }

  if (!request.body) {
    if (allowEmpty) {
      return {};
    }
    throw new DocumentValidationError('بيانات الطلب غير صالحة.');
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_JSON_MUTATION_BYTES) {
        await reader.cancel().catch(() => {});
        throw new DocumentValidationError(
          'حجم بيانات الطلب يتجاوز الحد الأقصى المسموح به (128 كيلوبايت).',
          undefined,
          'PAYLOAD_TOO_LARGE'
        );
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released lock
    }
  }

  let body: unknown = null;
  try {
    const rawText = Buffer.concat(chunks).toString('utf8');
    if (allowEmpty && rawText.trim().length === 0) {
      return {};
    }
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DocumentValidationError('بيانات الطلب غير صالحة.');
  }
  return body as Record<string, unknown>;
}

export async function* readBoundedRequestBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number = MAX_DOCUMENT_BYTES
): AsyncGenerator<Uint8Array> {
  if (!body) {
    throw new DocumentValidationError('محتوى الملف فارغ (0 بايت).');
  }

  const reader = body.getReader();
  let totalBytes = 0;
  let receivedAnyBytes = false;
  let completed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;

      receivedAnyBytes = true;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new DocumentValidationError(
          'حجم الملف يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
          { file: 'حجم الملف يتجاوز 25 ميجابايت' },
          'PAYLOAD_TOO_LARGE'
        );
      }

      yield value;
    }

    if (!receivedAnyBytes || totalBytes === 0) {
      throw new DocumentValidationError('محتوى الملف فارغ (0 بايت).');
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
