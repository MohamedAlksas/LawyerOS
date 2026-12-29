import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import {
  REMOTE_HELPER_PROTOCOL_HEADER,
  REMOTE_HELPER_PROTOCOL_VERSION,
  ScannerAdapterError,
  type ScannerFaultCode,
} from '@/modules/scanner';
import { ScannerRemoteHttpError } from './scanner-remote-service';
import {
  DOCUMENT_NO_STORE_HEADERS,
  documentHttpErrorResponse,
  parseJsonMutationBody,
  requireDocumentActor,
  verifyDocumentMutationOrigin,
  verifyDocumentReadOrigin,
} from './document-http';
import {
  ScannerDeviceError,
  ScannerDisabledError,
  ScannerJobBindingMismatchError,
  ScannerJobNotFoundError,
  ScannerPageMutationError,
  ScannerPairingRequiredError,
  ScannerTransientStorageError,
} from './scanner-types';
import { isMaintenanceWriteBlockedError } from '@/modules/operations/backup-gate';

export {
  DOCUMENT_NO_STORE_HEADERS,
  parseJsonMutationBody,
  requireDocumentActor,
  verifyDocumentMutationOrigin,
  verifyDocumentReadOrigin,
};

function getAuthUrlOriginSafely(): string | null {
  try {
    return new URL(getEnv().BETTER_AUTH_URL).origin;
  } catch {
    const raw = (process.env.BETTER_AUTH_URL ?? '').trim();
    if (!raw) return null;
    try {
      return new URL(raw).origin;
    } catch {
      return null;
    }
  }
}

export function extractTrustedRequestOrigin(
  request: Request,
  options?: { allowFallback?: boolean }
): string | null {
  const trustedOrigins = getTrustedOrigins();
  const originHeader = request.headers.get('origin');
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    return trustedOrigins.has(trimmed) ? trimmed : null;
  }

  if (!options?.allowFallback) {
    return null;
  }

  const authOrigin = getAuthUrlOriginSafely();
  if (!authOrigin) {
    return null;
  }
  const authProtocol = new URL(authOrigin).protocol;
  const hostHeader = request.headers.get('host');
  if (hostHeader !== null) {
    if (!isTrustedHostHeader(hostHeader, trustedOrigins)) {
      return null;
    }
    try {
      const candidate = new URL(`${authProtocol}//${hostHeader}`).origin;
      if (trustedOrigins.has(candidate)) {
        return candidate;
      }
    } catch {
      return null;
    }
    return null;
  }

  return trustedOrigins.has(authOrigin) ? authOrigin : null;
}

function statusAndCodeForFault(faultCode: ScannerFaultCode): {
  status: number;
  code: string;
} {
  switch (faultCode) {
    case 'CANCELLED':
      return { status: 409, code: 'SCANNER_CANCELLED' };
    case 'OVERSIZED_PAGE':
      return { status: 413, code: 'PAYLOAD_TOO_LARGE' };
    case 'CORRUPT_PAGE_BYTES':
    case 'UNSUPPORTED_CAPABILITY':
      return { status: 400, code: faultCode };
    case 'UNPAIRED_DEVICE':
      return { status: 409, code: 'SCANNER_PAIRING_REQUIRED' };
    case 'MISSING_PAGE_DROP':
      return { status: 409, code: 'MISSING_PAGE_DROP' };
    case 'PAPER_JAM':
    case 'DISCONNECT_DURING_TRANSFER':
    case 'DEVICE_OFFLINE':
    case 'MISSING_DRIVER':
    case 'UNSUPPORTED_BROWSER':
      return { status: 503, code: faultCode };
    default:
      return { status: 503, code: 'SCANNER_DEVICE_ERROR' };
  }
}

export function scannerHttpErrorResponse(error: unknown): NextResponse {
  if (error instanceof ScannerRemoteHttpError) {
    const headers: Record<string, string> = { ...DOCUMENT_NO_STORE_HEADERS };
    if (error.retryAfterSeconds !== undefined) {
      headers['Retry-After'] = String(Math.max(1, error.retryAfterSeconds));
    }
    return NextResponse.json(
      {
        success: false,
        code: error.code,
        error: error.message,
        ...(error.faultCode ? { faultCode: error.faultCode } : {}),
        ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      },
      { status: error.statusCode, headers }
    );
  }

  if (isMaintenanceWriteBlockedError(error)) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 503, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerDisabledError) {
    return NextResponse.json(
      {
        success: false,
        code: 'SCANNER_DISABLED',
        reasonCode: error.reasonCode,
        error: error.message,
      },
      { status: 503, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerPairingRequiredError) {
    return NextResponse.json(
      {
        success: false,
        code: 'SCANNER_PAIRING_REQUIRED',
        error: error.message,
      },
      { status: 409, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerJobNotFoundError) {
    return NextResponse.json(
      {
        success: false,
        code: 'NOT_FOUND',
        error: error.message,
      },
      { status: 404, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerTransientStorageError) {
    return NextResponse.json(
      {
        success: false,
        code: error.code,
        error: error.message,
        retryable: error.retryable,
      },
      {
        status: 503,
        headers: {
          ...DOCUMENT_NO_STORE_HEADERS,
          'Retry-After': '1',
        },
      }
    );
  }

  if (error instanceof ScannerJobBindingMismatchError) {
    return NextResponse.json(
      {
        success: false,
        code: error.code,
        error: error.message,
      },
      { status: error.statusCode, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerPageMutationError) {
    return NextResponse.json(
      {
        success: false,
        code: 'VALIDATION_ERROR',
        error: error.message,
      },
      { status: 400, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerDeviceError || error instanceof ScannerAdapterError) {
    const faultCode =
      error instanceof ScannerDeviceError ? error.faultCode : error.code;
    const messageAr =
      error instanceof ScannerDeviceError ? error.message : error.messageAr;
    const retryable = error.retryable;
    const capturedBeforeError = error.capturedBeforeError;
    const mapped = statusAndCodeForFault(faultCode);

    return NextResponse.json(
      {
        success: false,
        code: mapped.code,
        faultCode,
        error: messageAr,
        retryable,
        ...(capturedBeforeError !== undefined ? { capturedBeforeError } : {}),
      },
      { status: mapped.status, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  return documentHttpErrorResponse(error);
}

export function assertRemoteHelperRequest(request: Request): {
  origin: string;
  protocolHeader: string;
  authorizationHeader: string | null;
  clientKey: string;
} {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'غير مصرح بالوصول من مصدر خارجي.');
  }

  const trustedOrigins = getTrustedOrigins();
  const hostHeader = request.headers.get('host');
  if (hostHeader !== null && !isTrustedHostHeader(hostHeader, trustedOrigins)) {
    throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'غير مصرح بالوصول من هذا المضيف.');
  }

  const originHeader = request.headers.get('origin');
  let resolvedOrigin: string | null = null;
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    if (!trustedOrigins.has(trimmed)) {
      throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'مصدر الطلب غير موثوق.');
    }
    resolvedOrigin = trimmed;
  } else {
    const authOrigin = getAuthUrlOriginSafely();
    if (!authOrigin) {
      throw new ScannerRemoteHttpError(503, 'ORIGIN_UNAVAILABLE', 'عنوان الخادم غير مضبوط.');
    }
    const authProtocol = new URL(authOrigin).protocol;
    if (hostHeader !== null) {
      try {
        const candidate = new URL(`${authProtocol}//${hostHeader}`).origin;
        if (trustedOrigins.has(candidate)) {
          resolvedOrigin = candidate;
        }
      } catch {
        resolvedOrigin = null;
      }
    } else if (trustedOrigins.has(authOrigin)) {
      resolvedOrigin = authOrigin;
    }
  }

  if (!resolvedOrigin) {
    throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'تعذر التحقق من مصدر الطلب.');
  }

  const protocolHeader = request.headers.get(REMOTE_HELPER_PROTOCOL_HEADER)?.trim() ?? '';
  if (protocolHeader !== String(REMOTE_HELPER_PROTOCOL_VERSION)) {
    throw new ScannerRemoteHttpError(
      426,
      'INCOMPATIBLE_PROTOCOL',
      'إصدار بروتوكول برنامج كمبيوتر المكتب غير متوافق مع الخادم.'
    );
  }

  const trustProxyHeaders =
    (process.env as Record<string, string | undefined>).SCANNER_TRUST_PROXY_HEADERS === 'true';
  const rawIp = trustProxyHeaders
    ? request.headers.get('x-real-ip')?.trim() ||
      request.headers.get('x-forwarded-for')?.split(',', 1)[0]?.trim() ||
      'direct'
    : 'direct';
  const clientKey = `${resolvedOrigin}:${rawIp.slice(0, 64)}`;

  return {
    origin: resolvedOrigin,
    protocolHeader,
    authorizationHeader: request.headers.get('authorization'),
    clientKey,
  };
}

export function remoteHelperErrorResponse(error: unknown): NextResponse {
  if (error instanceof ScannerRemoteHttpError) {
    const headers: Record<string, string> = { ...DOCUMENT_NO_STORE_HEADERS };
    if (error.retryAfterSeconds !== undefined) {
      headers['Retry-After'] = String(Math.max(1, error.retryAfterSeconds));
    }
    return NextResponse.json(
      {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.faultCode ? { faultCode: error.faultCode } : {}),
        ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      },
      { status: error.statusCode, headers }
    );
  }

  if (isMaintenanceWriteBlockedError(error)) {
    return NextResponse.json(
      { ok: false, code: error.code, error: error.message },
      { status: 503, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerDisabledError) {
    return NextResponse.json(
      { ok: false, code: 'SCANNER_DISABLED', reasonCode: error.reasonCode, error: error.message },
      { status: 503, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  }

  if (error instanceof ScannerTransientStorageError) {
    return NextResponse.json(
      {
        ok: false,
        code: error.code,
        error: error.message,
        retryable: error.retryable,
      },
      { status: 503, headers: { ...DOCUMENT_NO_STORE_HEADERS, 'Retry-After': '1' } }
    );
  }

  const fallback = scannerHttpErrorResponse(error);
  return fallback;
}
