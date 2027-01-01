import { assertAuthorized } from '@/modules/identity/authorize';
import {
  getSinglePickerQueryParam,
  parsePickerBooleanParam,
  parsePickerIntegerParam,
  readPickerFromRequest,
} from '@/modules/pickers/picker-http';
import { searchPickerCourts } from '@/modules/pickers/picker-service';
import {
  PickerValidationError,
  type CourtPickerQueryInput,
} from '@/modules/pickers/picker-types';

export const runtime = 'nodejs';

const ALLOWED_PARAMS = new Set(['context', 'includeInactive', 'q', 'page', 'limit', 'id']);

export async function GET(request: Request) {
  return readPickerFromRequest(request, 'EXPORT_DATA', async (actor) => {
    assertAuthorized(actor, 'READ_CLIENT_DATA');

    const sp = new URL(request.url).searchParams;
    for (const key of sp.keys()) {
      if (!ALLOWED_PARAMS.has(key)) {
        throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
          [key]: 'معامل استعلام غير مدعوم.',
        });
      }
    }

    const context = getSinglePickerQueryParam(sp, 'context');
    const includeInactive = parsePickerBooleanParam(sp, 'includeInactive');
    const q = getSinglePickerQueryParam(sp, 'q');
    const page = parsePickerIntegerParam(sp, 'page');
    const limit = parsePickerIntegerParam(sp, 'limit');
    const id = getSinglePickerQueryParam(sp, 'id');

    const input: Record<string, unknown> = {};
    if (context !== undefined) input.context = context;
    if (includeInactive !== undefined) input.includeInactive = includeInactive;
    if (q !== undefined) input.q = q;
    if (page !== undefined) input.page = page;
    if (limit !== undefined) input.limit = limit;
    if (id !== undefined) input.id = id;

    return searchPickerCourts(actor, input as CourtPickerQueryInput);
  });
}
