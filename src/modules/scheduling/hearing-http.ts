import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import type { Actor } from '@/modules/identity/types';
import { hearingError } from './hearing-errors';
import {
  PRIVATE_NO_STORE_HEADERS,
  isCrossSiteRequest,
  parseBoundedJsonBody,
  schedulingHttpErrorResponse,
} from './deadline-http';
import { SchedulingValidationError } from './hearing-types';

const headers = PRIVATE_NO_STORE_HEADERS;

export async function writeHearingFromRequest<T extends { hearingId: string }, R>(
  request: Request, id: string, command: (actor: Actor, input: T) => Promise<R>,
) {
  try {
    const trustedOrigins = getTrustedOrigins();
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
      return NextResponse.json({ success: false, code: 'FORBIDDEN', error: 'غير مصرح بالوصول من هذا المضيف.' }, { status: 403, headers });
    }
    const origin = request.headers.get('origin');
    if (!origin || !trustedOrigins.has(origin) || isCrossSiteRequest(request)) {
      return NextResponse.json({ success: false, code: 'FORBIDDEN', error: 'مصدر الطلب غير موثوق.' }, { status: 403, headers });
    }
    const actor = await requireActor({ headers: request.headers, requiredPermission: 'WRITE_CLIENT_DATA' });
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      throw new SchedulingValidationError('صيغة البيانات غير صحيحة.');
    }
    const body = await parseBoundedJsonBody(request, 'بيانات الجلسة لا تطابق الطلب.');
    if ('hearingId' in body && body.hearingId !== id) {
      throw new SchedulingValidationError('بيانات الجلسة لا تطابق الطلب.');
    }
    const data = await command(actor, { ...body, hearingId: id } as T);
    return NextResponse.json({ success: true, data }, { headers });
  } catch (error) {
    return schedulingHttpErrorResponse(error, hearingError);
  }
}
