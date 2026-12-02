import {
  parseQueryBooleanParam,
  readSchedulingFromRequest,
} from '@/modules/scheduling/deadline-http';
import { listAgenda } from '@/modules/productivity/productivity-service';
import { productivityError } from '@/modules/productivity/productivity-errors';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';
import type { AgendaItemType, AgendaView } from '@/modules/productivity/productivity-types';

function getSingleQueryParam(sp: URLSearchParams, name: string): string | undefined {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new SchedulingValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  const raw = values[0];
  return raw ? raw : undefined;
}

export async function GET(request: Request) {
  return readSchedulingFromRequest(
    request,
    (actor) => {
      const sp = new URL(request.url).searchParams;
      const view = getSingleQueryParam(sp, 'view');
      const anchorDate = getSingleQueryParam(sp, 'anchorDate');
      const courtId = getSingleQueryParam(sp, 'courtId');
      const rawTypes = sp
        .getAll('types')
        .flatMap((v) => v.split(','))
        .map((s) => s.trim())
        .filter(Boolean);
      const includeCompleted = parseQueryBooleanParam(sp, 'includeCompleted');
      return listAgenda(actor, {
        ...(view ? { view: view as AgendaView } : {}),
        ...(anchorDate ? { anchorDate } : {}),
        ...(courtId ? { courtId } : {}),
        ...(rawTypes.length > 0 ? { types: rawTypes as AgendaItemType[] } : {}),
        ...(includeCompleted !== undefined ? { includeCompleted } : {}),
      });
    },
    productivityError
  );
}