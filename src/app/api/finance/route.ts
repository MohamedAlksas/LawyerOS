import {
  getSingleFinanceQueryParam,
  parseFinanceIntegerParam,
  readFinanceFromRequest,
} from '@/modules/finance/finance-http';
import { listFinanceOverview } from '@/modules/finance/finance-service';

export async function GET(request: Request) {
  return readFinanceFromRequest(request, (actor) => {
    const sp = new URL(request.url).searchParams;
    const page = parseFinanceIntegerParam(sp, 'page');
    const limit = parseFinanceIntegerParam(sp, 'limit');
    const matterId = getSingleFinanceQueryParam(sp, 'matterId');
    const partyId = getSingleFinanceQueryParam(sp, 'partyId');
    const includeArchivedRaw = getSingleFinanceQueryParam(sp, 'includeArchived');
    const includeArchived =
      includeArchivedRaw === 'false' ? false : includeArchivedRaw === 'true' ? true : undefined;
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
