import {
  parseQueryBooleanParam,
  parseQueryIntegerParam,
  readSchedulingFromRequest,
  writeSchedulingFromRequest,
} from '@/modules/scheduling/deadline-http';
import { createDeadline, listDeadlines, listDeadlinesPage } from '@/modules/scheduling/deadline-service';
import {
  SchedulingValidationError,
  type DeadlineDTO,
  type DeadlineListPageDTO,
  type DeadlineStatus,
  type DeadlineTab,
} from '@/modules/scheduling/deadline-types';

function getSingleQueryParam(sp: URLSearchParams, name: string): string | undefined {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new SchedulingValidationError('معاملات البحث أو العرض غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  const raw = values[0];
  return raw ? raw : undefined;
}

export async function GET(request: Request) {
  return readSchedulingFromRequest<DeadlineDTO[] | DeadlineListPageDTO>(request, (actor) => {
    const sp = new URL(request.url).searchParams;
    const matterId = getSingleQueryParam(sp, 'matterId');
    const proceedingId = getSingleQueryParam(sp, 'proceedingId');
    const status = getSingleQueryParam(sp, 'status');
    const tab = getSingleQueryParam(sp, 'tab');
    const needsReviewOnly = parseQueryBooleanParam(sp, 'needsReviewOnly');
    const overdueOnly = parseQueryBooleanParam(sp, 'overdueOnly');
    const includeClosed = parseQueryBooleanParam(sp, 'includeClosed');
    const page = parseQueryIntegerParam(sp, 'page');
    const limit = parseQueryIntegerParam(sp, 'limit');
    const withMeta = parseQueryBooleanParam(sp, 'withMeta');

    const params = {
      ...(matterId ? { matterId } : {}),
      ...(proceedingId ? { proceedingId } : {}),
      ...(status ? { status: status as DeadlineStatus } : {}),
      ...(tab ? { tab: tab as DeadlineTab } : {}),
      ...(needsReviewOnly !== undefined ? { needsReviewOnly } : {}),
      ...(overdueOnly !== undefined ? { overdueOnly } : {}),
      ...(includeClosed !== undefined ? { includeClosed } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };

    if (withMeta === true) {
      return listDeadlinesPage(actor, params);
    }

    return listDeadlines(actor, params);
  });
}

export async function POST(request: Request) {
  return writeSchedulingFromRequest(request, createDeadline);
}