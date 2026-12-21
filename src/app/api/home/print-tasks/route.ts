import { readSchedulingFromRequest } from '@/modules/scheduling/deadline-http';
import { listHomePrintTasksPage } from '@/modules/productivity/home-overview-service';
import { productivityError } from '@/modules/productivity/productivity-errors';
import { ProductivityValidationError } from '@/modules/productivity/productivity-types';

export const dynamic = 'force-dynamic';

function parseOptionalPositiveInt(sp: URLSearchParams, name: string): number | undefined {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new ProductivityValidationError('معاملات الطلب غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  const raw = values[0];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (!/^\d{1,9}$/.test(trimmed)) {
    throw new ProductivityValidationError('معاملات الطلب غير صالحة.', {
      [name]: 'يجب أن تكون القيمة رقماً صحيحاً موجباً.',
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ProductivityValidationError('معاملات الطلب غير صالحة.', {
      [name]: 'يجب أن تكون القيمة أكبر من أو تساوي 1.',
    });
  }
  return parsed;
}

export async function GET(request: Request) {
  return readSchedulingFromRequest(
    request,
    (actor) => {
      const sp = new URL(request.url).searchParams;
      const dateValues = sp.getAll('date');
      if (dateValues.length > 1) {
        throw new ProductivityValidationError('معاملات الطلب غير صالحة.', {
          date: 'لا يمكن تكرار معامل التاريخ في الطلب.',
        });
      }
      const date = dateValues[0]?.trim() || undefined;
      const page = parseOptionalPositiveInt(sp, 'page');
      const limit = parseOptionalPositiveInt(sp, 'limit');
      return listHomePrintTasksPage(actor, { date, page, limit });
    },
    productivityError
  );
}