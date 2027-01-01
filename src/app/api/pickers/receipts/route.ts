import { assertAuthorized } from '@/modules/identity/authorize';
import {
  getSinglePickerQueryParam,
  parsePickerIntegerParam,
  readPickerFromRequest,
} from '@/modules/pickers/picker-http';
import { searchPickerReceipts } from '@/modules/pickers/picker-service';
import {
  PickerValidationError,
  type ReceiptPickerQueryInput,
} from '@/modules/pickers/picker-types';

export const runtime = 'nodejs';

const ALLOWED_PARAMS = new Set(['q', 'page', 'limit', 'id']);

export async function GET(request: Request) {
  return readPickerFromRequest(request, 'EXPORT_DATA', async (actor) => {
    assertAuthorized(actor, 'READ_CLIENT_DATA');
    assertAuthorized(actor, 'READ_FINANCE');

    const sp = new URL(request.url).searchParams;
    for (const key of sp.keys()) {
      if (!ALLOWED_PARAMS.has(key)) {
        throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
          [key]: 'معامل استعلام غير مدعوم.',
        });
      }
    }

    const q = getSinglePickerQueryParam(sp, 'q');
    const page = parsePickerIntegerParam(sp, 'page');
    const limit = parsePickerIntegerParam(sp, 'limit');
    const id = getSinglePickerQueryParam(sp, 'id');

    const input: Record<string, unknown> = {};
    if (q !== undefined) input.q = q;
    if (page !== undefined) input.page = page;
    if (limit !== undefined) input.limit = limit;
    if (id !== undefined) input.id = id;

    return searchPickerReceipts(actor, input as ReceiptPickerQueryInput);
  });
}
