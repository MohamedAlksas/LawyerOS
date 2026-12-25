import { NextResponse } from 'next/server';
import { isMaintenanceWriteBlockedError } from '@/modules/operations/backup-gate';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import type { Actor } from '@/modules/identity/types';
import { hearingError } from './hearing-errors';
import { SchedulingValidationError, type ActionResult } from './deadline-types';

export const PRIVATE_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export const MAX_SCHEDULING_JSON_BYTES = 128 * 1024; // 128 KiB
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);

export class PayloadTooLargeError extends Error {
  constructor(message = 'حجم بيانات الطلب يتجاوز الحد الأقصى المسموح به (128 كيلوبايت).') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export function statusFromErrorCode(code: string | undefined): number {
  if (code === 'FORBIDDEN' || code === 'CROSS_MATTER_LINK_FORBIDDEN') return 403;
  if (['UNAUTHENTICATED', 'MFA_REQUIRED', 'SESSION_EXPIRED', 'SESSION_INACTIVE'].includes(code ?? '')) {
    return 401;
  }
  if (
    [
      'CONCURRENCY_CONFLICT',
      'IDEMPOTENCY_PAYLOAD_MISMATCH',
      'IDEMPOTENCY_CONCURRENT_CONFLICT',
      'DOCUMENT_NOT_READY',
      'UNSUPPORTED_TRANSITION',
      'MATTER_ARCHIVED',
      'PROCEEDING_ARCHIVED',
      'ACTIVE_OBLIGATION',
    ].includes(code ?? '')
  ) {
    return 409;
  }
  if (code === 'NOT_FOUND') return 404;
  if (code === 'PAYLOAD_TOO_LARGE') return 413;
  if (code === 'INTERNAL_ERROR') return 500;
  return 400;
}

export function schedulingHttpErrorResponse(error: unknown, mapper: (err: unknown) => ActionResult<never> = hearingError) {
  if (isMaintenanceWriteBlockedError(error)) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: 503, headers: PRIVATE_NO_STORE_HEADERS }
    );
  }
  if (error instanceof PayloadTooLargeError) {
    return NextResponse.json(
      { success: false, code: 'PAYLOAD_TOO_LARGE', error: error.message },
      { status: 413, headers: PRIVATE_NO_STORE_HEADERS }
    );
  }
  const problem = mapper(error);
  const code = !problem.success ? problem.code : 'INTERNAL_ERROR';
  return NextResponse.json(problem, {
    status: statusFromErrorCode(code),
    headers: PRIVATE_NO_STORE_HEADERS,
  });
}

export function isCrossSiteRequest(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite === null) return false;
  return !ALLOWED_FETCH_SITES.has(secFetchSite.trim().toLowerCase());
}

export async function parseBoundedJsonBody(
  request: Request,
  invalidBodyMessage = 'بيانات الطلب غير صالحة.',
  options: { allowEmpty?: boolean; requireJsonContentTypeWhenNonEmpty?: boolean } = {}
): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      throw new SchedulingValidationError(invalidBodyMessage);
    }
    const parsedLength = Number(trimmedLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_SCHEDULING_JSON_BYTES) {
      throw new PayloadTooLargeError();
    }
  }

  if (!request.body) {
    if (options.allowEmpty) return {};
    throw new SchedulingValidationError(invalidBodyMessage);
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let totalBytes = 0;
  let text = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_SCHEDULING_JSON_BYTES) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError();
      }

      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released lock
    }
  }

  if (totalBytes === 0) {
    if (options.allowEmpty) return {};
    throw new SchedulingValidationError(invalidBodyMessage);
  }
  if (options.requireJsonContentTypeWhenNonEmpty) {
    const ct = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (ct !== 'application/json') {
      throw new SchedulingValidationError('صيغة البيانات غير صحيحة (يجب إرسال JSON).');
    }
  }

  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new SchedulingValidationError(invalidBodyMessage);
  }

  return body as Record<string, unknown>;
}

export function parseQueryIntegerParam(sp: URLSearchParams, name: string): number | undefined {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new SchedulingValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  const raw = values[0] ?? null;
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (!/^\d{1,9}$/.test(trimmed)) {
    throw new SchedulingValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'يجب أن تكون القيمة رقماً صحيحاً.',
    });
  }
  return Number(trimmed);
}

export function parseQueryBooleanParam(sp: URLSearchParams, name: string): boolean | undefined {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new SchedulingValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  const raw = values[0] ?? null;
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new SchedulingValidationError('معاملات البحث أو العرض غير صالحة.', {
    [name]: 'القيمة يجب أن تكون true أو false.',
  });
}

export async function readSchedulingFromRequest<R>(
  request: Request,
  query: (actor: Actor) => Promise<R>,
  mapper: (err: unknown) => ActionResult<never> = hearingError
) {
  try {
    if (isCrossSiteRequest(request)) {
      return NextResponse.json(
        { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من مصدر خارجي.' },
        { status: 403, headers: PRIVATE_NO_STORE_HEADERS }
      );
    }
    const trustedOrigins = getTrustedOrigins();
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
      return NextResponse.json(
        { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
        { status: 403, headers: PRIVATE_NO_STORE_HEADERS }
      );
    }
    const origin = request.headers.get('origin');
    if (origin !== null && !trustedOrigins.has(origin)) {
      return NextResponse.json(
        { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
        { status: 403, headers: PRIVATE_NO_STORE_HEADERS }
      );
    }
    const actor = await requireActor({
      headers: request.headers,
      requiredPermission: 'READ_CLIENT_DATA',
    });
    const data = await query(actor);
    return NextResponse.json({ success: true, data }, { headers: PRIVATE_NO_STORE_HEADERS });
  } catch (error) {
    return schedulingHttpErrorResponse(error, mapper);
  }
}

export async function writeSchedulingFromRequest<T, R>(
  request: Request,
  command: (actor: Actor, input: T) => Promise<R>,
  options: {
    pathIdKey?: string;
    pathIdValue?: string;
    mapper?: (err: unknown) => ActionResult<never>;
    allowEmptyBody?: boolean;
  } = {}
) {
  const mapper = options.mapper ?? hearingError;
  try {
    const trustedOrigins = getTrustedOrigins();
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
      return NextResponse.json(
        { success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' },
        { status: 403, headers: PRIVATE_NO_STORE_HEADERS }
      );
    }
    const origin = request.headers.get('origin');
    if (
      !origin ||
      !trustedOrigins.has(origin) ||
      isCrossSiteRequest(request)
    ) {
      return NextResponse.json(
        { success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' },
        { status: 403, headers: PRIVATE_NO_STORE_HEADERS }
      );
    }

    const actor = await requireActor({
      headers: request.headers,
      requiredPermission: 'WRITE_CLIENT_DATA',
    });

    const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' && !(options.allowEmptyBody && contentType === undefined)) {
      throw new SchedulingValidationError('صيغة البيانات غير صحيحة (يجب إرسال JSON).');
    }

    const body = await parseBoundedJsonBody(request, 'بيانات الطلب غير صالحة.', {
      allowEmpty: options.allowEmptyBody,
      requireJsonContentTypeWhenNonEmpty: Boolean(options.allowEmptyBody),
    });
    const payload: Record<string, unknown> = { ...body };
    if (options.pathIdKey && options.pathIdValue) {
      if (options.pathIdKey in payload && payload[options.pathIdKey] !== options.pathIdValue) {
        throw new SchedulingValidationError('معرف السجل في الطلب لا يطابق المسار.');
      }
      payload[options.pathIdKey] = options.pathIdValue;
    }

    const data = await command(actor, payload as T);
    return NextResponse.json({ success: true, data }, { headers: PRIVATE_NO_STORE_HEADERS });
  } catch (error) {
    return schedulingHttpErrorResponse(error, mapper);
  }
}
