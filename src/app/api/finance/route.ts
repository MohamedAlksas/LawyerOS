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
    const q = getSingleFinanceQueryParam(sp, 'q');

    return listFinanceOverview(actor, {
      ...(matterId ? { matterId } : {}),
      ...(q ? { q } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  });
}
