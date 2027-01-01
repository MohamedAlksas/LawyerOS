import {
  getSinglePickerQueryParam,
  parsePickerBooleanParam,
  parsePickerIntegerParam,
  readPickerFromRequest,
} from '@/modules/pickers/picker-http';
import { searchPickerMatters } from '@/modules/pickers/picker-service';
import {
  PickerValidationError,
  type MatterPickerQueryInput,
} from '@/modules/pickers/picker-types';

export const runtime = 'nodejs';

const ALLOWED_PARAMS = new Set(['context', 'includeArchived', 'q', 'page', 'limit', 'id']);

export async function GET(request: Request) {
  return readPickerFromRequest(request, 'READ_CLIENT_DATA', async (actor) => {
    const sp = new URL(request.url).searchParams;
    for (const key of sp.keys()) {
      if (!ALLOWED_PARAMS.has(key)) {
        throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
          [key]: 'معامل استعلام غير مدعوم.',
        });
      }
    }

    const context = getSinglePickerQueryParam(sp, 'context');
    const includeArchived = parsePickerBooleanParam(sp, 'includeArchived');
    const q = getSinglePickerQueryParam(sp, 'q');
    const page = parsePickerIntegerParam(sp, 'page');
    const limit = parsePickerIntegerParam(sp, 'limit');
    const id = getSinglePickerQueryParam(sp, 'id');

    const input: Record<string, unknown> = { context };
    if (includeArchived !== undefined) input.includeArchived = includeArchived;
    if (q !== undefined) input.q = q;
    if (page !== undefined) input.page = page;
    if (limit !== undefined) input.limit = limit;
    if (id !== undefined) input.id = id;

    return searchPickerMatters(actor, input as MatterPickerQueryInput);
  });
}
