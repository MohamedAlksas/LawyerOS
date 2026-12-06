import { writeFinanceFromRequest } from '@/modules/finance/finance-http';
import { reverseTransaction } from '@/modules/finance/finance-service';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return writeFinanceFromRequest(request, reverseTransaction, {
    pathIdKey: 'transactionId',
    pathIdValue: id,
  });
}
