import { readFinanceFromRequest } from '@/modules/finance/finance-http';
import { getTransactionReversalPreview } from '@/modules/finance/finance-service';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return readFinanceFromRequest(request, (actor) =>
    getTransactionReversalPreview(actor, id)
  );
}
