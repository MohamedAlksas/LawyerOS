import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import {
  AuthenticationError,
  AuthorizationError,
  type Actor,
  type Permission,
} from '@/modules/identity/types';
import { PickerNotFoundError, PickerValidationError } from './picker-types';

export const PICKER_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, no-cache, must-revalidate',
  'Pragma': 'no-cache',
  'Vary': 'Cookie',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);

function isCrossSiteRequest(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite !== null) {
    return !ALLOWED_FETCH_SITES.has(secFetchSite.trim().toLowerCase());
  }
  return false;
}

export function verifyPickerReadOrigin(request: Request): NextResponse | null {
  if (isCrossSiteRequest(request)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من مصدر خارجي.' },
      { status: 403, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  const trustedOrigins = getTrustedOrigins();
  const host = request.headers.get('host');
  if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
      { status: 403, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  const origin = request.headers.get('origin');
  if (origin !== null && !trustedOrigins.has(origin)) {
    return NextResponse.json(
      { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
      { status: 403, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  return null;
}

export function getSinglePickerQueryParam(
  sp: URLSearchParams,
  name: string
): string | undefined {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس معامل الاستعلام أكثر من مرة.',
    });
  }
  return values[0];
}

export function parsePickerIntegerParam(
  sp: URLSearchParams,
  name: 'page' | 'limit'
): number | undefined {
  const raw = getSinglePickerQueryParam(sp, name);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (!/^\d{1,9}$/.test(trimmed)) {
    throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'يجب أن تكون القيمة رقماً صحيحاً.',
    });
  }
  return Number(trimmed);
}

export function parsePickerBooleanParam(
  sp: URLSearchParams,
  name: string
): boolean | undefined {
  const raw = getSinglePickerQueryParam(sp, name);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
    [name]: 'يجب أن تكون القيمة true أو false.',
  });
}

export function pickerHttpErrorResponse(error: unknown): NextResponse {
  if (error instanceof AuthenticationError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 401, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  if (error instanceof AuthorizationError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 403, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  if (error instanceof PickerValidationError) {
    return NextResponse.json(
      {
        success: false,
        code: error.code,
        error: error.message,
        ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
      },
      { status: 400, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  if (error instanceof PickerNotFoundError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 404, headers: PICKER_NO_STORE_HEADERS }
    );
  }
  console.error('[picker-http] Unexpected picker error');
  return NextResponse.json(
    {
      success: false,
      code: 'INTERNAL_ERROR',
      error: 'تعذر إتمام البحث في الخادم. يرجى المحاولة مجدداً.',
    },
    { status: 500, headers: PICKER_NO_STORE_HEADERS }
  );
}

export function pickerJsonOk<T>(data: T): NextResponse {
  return NextResponse.json(
    { success: true, data },
    { status: 200, headers: PICKER_NO_STORE_HEADERS }
  );
}

export async function readPickerFromRequest<R>(
  request: Request,
  requiredPermission: Permission,
  query: (actor: Actor) => Promise<R>
): Promise<NextResponse> {
  try {
    const originRejection = verifyPickerReadOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireActor({
      headers: request.headers,
      requiredPermission,
    });
    const data = await query(actor);
    return pickerJsonOk(data);
  } catch (error) {
    return pickerHttpErrorResponse(error);
  }
}
