import { assertAuthorized } from '@/modules/identity/authorize';
import {
  getSinglePickerQueryParam,
  parsePickerIntegerParam,
  readPickerFromRequest,
} from '@/modules/pickers/picker-http';
import { searchPickerDeadlineDocuments } from '@/modules/pickers/picker-service';
import {
  PickerValidationError,
  type DocumentPickerQueryInput,
} from '@/modules/pickers/picker-types';

export const runtime = 'nodejs';

const ALLOWED_PARAMS = new Set(['matterId', 'proceedingId', 'q', 'page', 'limit', 'id']);

export async function GET(request: Request) {
  return readPickerFromRequest(request, 'READ_DOCUMENTS', async (actor) => {
    assertAuthorized(actor, 'READ_CLIENT_DATA');

    const sp = new URL(request.url).searchParams;
    for (const key of sp.keys()) {
      if (!ALLOWED_PARAMS.has(key)) {
        throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
          [key]: 'معامل استعلام غير مدعوم.',
        });
      }
    }

    const matterId = getSinglePickerQueryParam(sp, 'matterId');
    const proceedingId = getSinglePickerQueryParam(sp, 'proceedingId');
    const q = getSinglePickerQueryParam(sp, 'q');
    const page = parsePickerIntegerParam(sp, 'page');
    const limit = parsePickerIntegerParam(sp, 'limit');
    const id = getSinglePickerQueryParam(sp, 'id');

    const input: Record<string, unknown> = { matterId };
    if (proceedingId !== undefined) input.proceedingId = proceedingId;
    if (q !== undefined) input.q = q;
    if (page !== undefined) input.page = page;
    if (limit !== undefined) input.limit = limit;
    if (id !== undefined) input.id = id;

    return searchPickerDeadlineDocuments(actor, input as DocumentPickerQueryInput);
  });
}
