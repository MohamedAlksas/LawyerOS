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