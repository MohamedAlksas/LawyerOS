import { readFinanceFromRequest } from '@/modules/finance/finance-http';
import { getTransactionRefundPreview } from '@/modules/finance/finance-service';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return readFinanceFromRequest(request, (actor) =>
    getTransactionRefundPreview(actor, id)
  );
}
