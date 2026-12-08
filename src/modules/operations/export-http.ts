import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import {
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
} from '@/lib/idempotency';
import { requireActor } from '@/modules/identity/require-actor';
import {
  type Actor,
  AuthenticationError,
  AuthorizationError,
  type Permission,
} from '@/modules/identity/types';
import {
  DocumentNotFoundError,
  DocumentNotReadyError,
} from '@/modules/documents/document-types';
import {
  ConcurrencyConflictError as FinanceConflictError,
  NotFoundError as FinanceNotFoundError,
  ScopeMismatchError as FinanceScopeMismatchError,
} from '@/modules/finance/finance-types';
import { FinanceValidationError } from '@/lib/egp-money';
import {
  ExportConflictError,
  ExportExpiredError,
  ExportNotFoundError,
  ExportNotReadyError,
  ExportRenderError,
  ExportStorageError,
  ExportValidationError,
} from './export-types';

export const EXPORT_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function sanitizeExportRequestId(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return REQUEST_ID_RE.test(trimmed) ? trimmed : null;
}

export function exportMethodNotAllowedResponse(allow = 'GET'): NextResponse {
  return new NextResponse(null, {
    status: 405,
    headers: { ...EXPORT_NO_STORE_HEADERS, Allow: allow },
  });
}

function isDisallowedFetchSite(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  return secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none';
}

export function verifyExportReadOrigin(request: Request): NextResponse | null {
  if (isDisallowedFetchSite(request)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من مصدر خارجي.' },
      { status: 403, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (origin !== null && !trustedOrigins.has(origin)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  return null;
}

export function verifyExportMutationOrigin(request: Request): NextResponse | null {
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (!origin || !trustedOrigins.has(origin) || isDisallowedFetchSite(request)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  return null;
}

export async function requireExportActor(
  request: Request,
  requiredPermission: Permission = 'EXPORT_DATA'
): Promise<Actor> {
  return await requireActor({
    headers: request.headers,
    requiredPermission,
  });
}

export function exportHttpErrorResponse(error: unknown): NextResponse {
  if (error instanceof AuthenticationError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 401, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof AuthorizationError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 403, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  if (
    error instanceof ExportValidationError ||
    error instanceof FinanceValidationError ||
    error instanceof FinanceScopeMismatchError
  ) {
    return NextResponse.json(
      {
        success: false,
        code: 'VALIDATION_ERROR',
        error: error.message,
        ...(error instanceof ExportValidationError && error.fieldErrors
          ? { fieldErrors: error.fieldErrors }
          : {}),
      },
      { status: 400, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  if (
    error instanceof ExportNotFoundError ||
    error instanceof FinanceNotFoundError ||
    error instanceof DocumentNotFoundError
  ) {
    return NextResponse.json(
      { success: false, code: 'NOT_FOUND', error: error.message },
      { status: 404, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ExportExpiredError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 410, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  if (
    error instanceof ExportNotReadyError ||
    error instanceof ExportConflictError ||
    error instanceof DocumentNotReadyError ||
    error instanceof FinanceConflictError ||
    error instanceof IdempotencyPayloadMismatchError ||
    error instanceof IdempotencyConcurrentConflictError
  ) {
    return NextResponse.json(
      {
        success: false,
        code: 'CONFLICT',
        error: error.message,
      },
      { status: 409, headers: EXPORT_NO_STORE_HEADERS }
    );
  }
  if (error instanceof ExportStorageError || error instanceof ExportRenderError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 500, headers: EXPORT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof Error && (error as Error).name.includes('NotFound')) {
    return NextResponse.json(
      { success: false, code: 'NOT_FOUND', error: (error as Error).message },
      { status: 404, headers: EXPORT_NO_STORE_HEADERS }
    );
  }

  return NextResponse.json(
    { success: false, code: 'INTERNAL_ERROR', error: 'حدث خطأ غير متوقع أثناء معالجة طلب التصدير.' },
    { status: 500, headers: EXPORT_NO_STORE_HEADERS }
  );
}