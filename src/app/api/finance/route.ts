import {
  getSingleFinanceQueryParam,
  parseFinanceIntegerParam,
  readFinanceFromRequest,
} from '@/modules/finance/finance-http';
import { listFinanceOverview } from '@/modules/finance/finance-service';
import { FinanceValidationError } from '@/modules/finance/finance-types';

export async function GET(request: Request) {
  return readFinanceFromRequest(request, (actor) => {
    const sp = new URL(request.url).searchParams;
    const page = parseFinanceIntegerParam(sp, 'page');
    const limit = parseFinanceIntegerParam(sp, 'limit');
    const matterId = getSingleFinanceQueryParam(sp, 'matterId');
    const partyId = getSingleFinanceQueryParam(sp, 'partyId');
    const includeArchivedRaw = getSingleFinanceQueryParam(sp, 'includeArchived');
    let includeArchived: boolean | undefined;
    if (includeArchivedRaw !== undefined && includeArchivedRaw.trim() !== '') {
      const normalized = includeArchivedRaw.trim().toLowerCase();
      if (normalized === 'false') {
        includeArchived = false;
      } else if (normalized === 'true') {
        includeArchived = true;
      } else {
        throw new FinanceValidationError('قيمة معامل includeArchived غير صالحة.', {
          includeArchived: 'يجب أن تكون القيمة true أو false.',
        });
      }
    }
    const q = getSingleFinanceQueryParam(sp, 'q');

    return listFinanceOverview(actor, {
      ...(matterId ? { matterId } : {}),
      ...(partyId ? { partyId } : {}),
      ...(includeArchived !== undefined ? { includeArchived } : {}),
      ...(q ? { q } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  });
}
