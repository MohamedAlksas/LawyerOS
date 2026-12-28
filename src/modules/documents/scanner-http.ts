import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { ScannerAdapterError, type ScannerFaultCode } from '@/modules/scanner';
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
