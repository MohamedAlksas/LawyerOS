import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import { getMatterDetailExtras } from '@/modules/matters/matter-detail-read-service';
import {
  PRIVATE_NO_STORE_HEADERS,
  isCrossSiteRequest,
  schedulingHttpErrorResponse,
} from '@/modules/scheduling/deadline-http';
import { hearingError } from '@/modules/scheduling/hearing-errors';
import { listHearingsForProceeding, scheduledOnDate } from '@/modules/scheduling/hearing-service';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';

const uuidSchema = z.string().uuid('المعرف غير صالح.');

export async function GET(request: Request) {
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

    const url = new URL(request.url);
    const proceedingIds = url.searchParams.getAll('proceedingId');
    const matterIds = url.searchParams.getAll('matterId');
    const dates = url.searchParams.getAll('scheduledOn');
    const excluded = url.searchParams.getAll('excludeId');
    if (dates.length || excluded.length) {
      if (dates.length !== 1 || proceedingIds.length !== 1 || matterIds.length || excluded.length > 1) {
        throw new SchedulingValidationError('معاملات فحص تاريخ الجلسة غير صالحة.');
      }
      const summary = await scheduledOnDate(actor, proceedingIds[0], dates[0], excluded[0]);
      return NextResponse.json({ success: true, summary }, { headers: PRIVATE_NO_STORE_HEADERS });
    }

    if (proceedingIds.length > 1 || matterIds.length > 1) {
      throw new SchedulingValidationError('لا يمكن تكرار نفس المعامل في الطلب.');
    }

    const hasProceedingId = proceedingIds.length === 1 && proceedingIds[0].trim() !== '';
    const hasMatterId = matterIds.length === 1 && matterIds[0].trim() !== '';

    if (hasProceedingId === hasMatterId) {
      throw new SchedulingValidationError('يجب تحديد معرف قيد قضائي واحد أو معرف ملف قضية واحد.');
    }

    if (hasProceedingId) {
      const parsed = uuidSchema.safeParse(proceedingIds[0].trim());
      if (!parsed.success) {
        throw new SchedulingValidationError('معرف القيد القضائي غير صالح.');
      }
      const hearings = await listHearingsForProceeding(actor, parsed.data);
      return NextResponse.json(
        { success: true, hearings },
        { headers: PRIVATE_NO_STORE_HEADERS }
      );
    }

    const parsed = uuidSchema.safeParse(matterIds[0].trim());
    if (!parsed.success) {
      throw new SchedulingValidationError('معرف ملف القضية غير صالح.');
    }
    const extras = await getMatterDetailExtras(actor, parsed.data);
    return NextResponse.json(
      { success: true, hearings: extras.hearings },
      { headers: PRIVATE_NO_STORE_HEADERS }
    );
  } catch (error) {
    return schedulingHttpErrorResponse(error, hearingError);
  }
}
