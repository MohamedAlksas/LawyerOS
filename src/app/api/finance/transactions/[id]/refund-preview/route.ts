import { readFinanceFromRequest } from '@/modules/finance/finance-http';
import { getTransactionRefundPreview } from '@/modules/finance/finance-service';
import { FinanceValidationError } from '@/modules/finance/finance-types';
import { z } from 'zod';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const url = new URL(request.url);
  const rawMatterId = url.searchParams.get('matterId')?.trim() || undefined;
  const rawPartyId = url.searchParams.get('partyId')?.trim() || undefined;

  return readFinanceFromRequest(request, (actor) => {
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
