import {
  getSingleFinanceQueryParam,
  readFinanceFromRequest,
} from '@/modules/finance/finance-http';
import { getClientStatement } from '@/modules/finance/finance-service';

export async function GET(request: Request) {
  return readFinanceFromRequest(request, (actor) => {
    const sp = new URL(request.url).searchParams;
    const matterId = getSingleFinanceQueryParam(sp, 'matterId');
    const partyId = getSingleFinanceQueryParam(sp, 'partyId');
    const clientMatterPartyId = getSingleFinanceQueryParam(sp, 'clientMatterPartyId');
    return getClientStatement(actor, {
      ...(matterId ? { matterId } : {}),
      ...(partyId ? { partyId } : {}),
      ...(clientMatterPartyId ? { clientMatterPartyId } : {}),
    });
  });
}
