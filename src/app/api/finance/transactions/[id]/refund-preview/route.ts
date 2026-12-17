import { getSingleFinanceQueryParam, readFinanceFromRequest } from '@/modules/finance/finance-http';
import { getTransactionRefundPreview } from '@/modules/finance/finance-service';
import { FinanceValidationError } from '@/modules/finance/finance-types';
import { z } from 'zod';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  return readFinanceFromRequest(request, (actor) => {
    const sp = new URL(request.url).searchParams;
    const rawMatterId = getSingleFinanceQueryParam(sp, 'matterId')?.trim() || undefined;
    const rawPartyId = getSingleFinanceQueryParam(sp, 'partyId')?.trim() || undefined;
    if (rawMatterId && !z.string().uuid().safeParse(rawMatterId).success) {
      throw new FinanceValidationError('معرف ملف القضية غير صالح.');
    }
    if (rawPartyId && !z.string().uuid().safeParse(rawPartyId).success) {
      throw new FinanceValidationError('معرف الموكل غير صالح.');
    }
    return getTransactionRefundPreview(actor, id, {
      ...(rawMatterId ? { matterId: rawMatterId } : {}),
      ...(rawPartyId ? { partyId: rawPartyId } : {}),
    });
  });
}
