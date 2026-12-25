import { NextResponse } from 'next/server';
import { isMaintenanceWriteBlockedError } from './backup-gate';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import {
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
} from '@/lib/idempotency';
import { assertAuthorized } from '@/modules/identity/authorize';
import { requireActor } from '@/modules/identity/require-actor';
import {
  type Actor,
  AuthenticationError,
  AuthorizationError,
} from '@/modules/identity/types';
import {
  ImportConflictError,
  ImportExpiredError,
  ImportNotFoundError,
  ImportRollbackBlockedError,
  ImportStorageError,
  ImportValidationError,
} from './import-types';

export const IMPORT_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

function isDisallowedFetchSite(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  return secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none';
}

export function verifyImportReadOrigin(request: Request): NextResponse | null {
  if (isDisallowedFetchSite(request)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من مصدر خارجي.' },
      { status: 403, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (origin !== null && !trustedOrigins.has(origin)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  return null;
}

export function verifyImportMutationOrigin(request: Request): NextResponse | null {
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (!origin || !trustedOrigins.has(origin) || isDisallowedFetchSite(request)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  return null;
}

export const MAX_IMPORT_JSON_BODY_BYTES = 128 * 1024; // 128 KiB
export const MAX_IMPORT_MULTIPART_OVERHEAD_BYTES = 256 * 1024; // 256 KiB

export async function readBoundedImportBodyBytes(
  request: Request,
  maxBytes: number,
  tooLargeMessage: string
): Promise<Buffer> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      throw new ImportValidationError('ترويسة طول المحتوى (Content-Length) غير صالحة.');
    }
    const parsedLength = Number(trimmedLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
      throw new ImportValidationError(tooLargeMessage);
    }
  }

  if (!request.body) {
    return Buffer.alloc(0);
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
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ImportValidationError(tooLargeMessage);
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

  return chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
}

export async function parseBoundedImportJsonBody(
  request: Request,
  options?: {
    maxBytes?: number;
    tooLargeMessage?: string;
    invalidJsonMessage?: string;
  }
): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new ImportValidationError('يجب إرسال الطلب بصيغة application/json.');
  }

  const maxBytes = options?.maxBytes ?? MAX_IMPORT_JSON_BODY_BYTES;
  const tooLargeMessage =
    options?.tooLargeMessage ?? 'حجم بيانات الطلب يتجاوز الحد الأقصى المسموح به (128 كيلوبايت).';
  const invalidJsonMessage = options?.invalidJsonMessage ?? 'تنسيق JSON غير صالح.';

  const rawBytes = await readBoundedImportBodyBytes(request, maxBytes, tooLargeMessage);
  if (rawBytes.byteLength === 0) {
    throw new ImportValidationError(invalidJsonMessage);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    throw new ImportValidationError(invalidJsonMessage);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ImportValidationError(invalidJsonMessage);
  }

  return parsed as Record<string, unknown>;
}

export async function requireImportActor(request: Request): Promise<Actor> {
  const actor = await requireActor({
    headers: request.headers,
    requiredPermission: 'WRITE_CLIENT_DATA',
  });
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  return actor;
}

export function importHttpErrorResponse(error: unknown): NextResponse {
  if (isMaintenanceWriteBlockedError(error)) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 503, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof AuthenticationError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 401, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof AuthorizationError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 403, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ImportValidationError) {
    return NextResponse.json(
      {
        success: false,
        code: error.code,
        error: error.message,
        ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
      },
      { status: 400, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ImportNotFoundError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 404, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ImportExpiredError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 410, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ImportRollbackBlockedError) {
    return NextResponse.json(
      {
        success: false,
        code: error.code,
        error: error.message,
        blockers: error.blockers,
      },
      { status: 409, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (
    error instanceof ImportConflictError ||
    error instanceof IdempotencyPayloadMismatchError ||
    error instanceof IdempotencyConcurrentConflictError
  ) {
    return NextResponse.json(
      {
        success: false,
        code: error instanceof ImportConflictError ? error.code : 'IDEMPOTENCY_CONFLICT',
        error: error.message,
      },
      { status: 409, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ImportStorageError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 500, headers: IMPORT_NO_STORE_HEADERS }
    );
  }
  return NextResponse.json(
    { success: false, code: 'INTERNAL_ERROR', error: 'حدث خطأ غير متوقع أثناء معالجة الاستيراد.' },
    { status: 500, headers: IMPORT_NO_STORE_HEADERS }
  );
}