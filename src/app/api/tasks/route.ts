import {
  parseQueryBooleanParam,
  parseQueryIntegerParam,
  readSchedulingFromRequest,
  writeSchedulingFromRequest,
} from '@/modules/scheduling/deadline-http';
import { createTask, listTasks, listTasksPage } from '@/modules/productivity/productivity-service';
import { productivityError } from '@/modules/productivity/productivity-errors';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';
import type {
  TaskFilterMode,
  TaskItemDTO,
  TaskListPageDTO,
  TaskPriority,
  TaskStatus,
} from '@/modules/productivity/productivity-types';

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
  return readSchedulingFromRequest<TaskItemDTO[] | TaskListPageDTO>(
    request,
    (actor) => {
      const url = new URL(request.url);
      const sp = url.searchParams;
      const status = getSingleQueryParam(sp, 'status');
      const filterMode = getSingleQueryParam(sp, 'filterMode');
      const matterId = getSingleQueryParam(sp, 'matterId');
      const deadlineId = getSingleQueryParam(sp, 'deadlineId');
      const priority = getSingleQueryParam(sp, 'priority');
      const overdueOnly = parseQueryBooleanParam(sp, 'overdueOnly');
      const undatedOnly = parseQueryBooleanParam(sp, 'undatedOnly');
      const includeCompleted = parseQueryBooleanParam(sp, 'includeCompleted');
      const page = parseQueryIntegerParam(sp, 'page');
      const limit = parseQueryIntegerParam(sp, 'limit');
      const withMeta = parseQueryBooleanParam(sp, 'withMeta');

      const params = {
        ...(status ? { status: status as TaskStatus } : {}),
        ...(filterMode ? { filterMode: filterMode as TaskFilterMode } : {}),
        ...(matterId ? { matterId } : {}),
        ...(deadlineId ? { deadlineId } : {}),
        ...(priority ? { priority: priority as TaskPriority } : {}),
        ...(overdueOnly !== undefined ? { overdueOnly } : {}),
        ...(undatedOnly !== undefined ? { undatedOnly } : {}),
        ...(includeCompleted !== undefined ? { includeCompleted } : {}),
        ...(page !== undefined ? { page } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };

      if (withMeta === true) {
        return listTasksPage(actor, params);
      }

      return listTasks(actor, params);
    },
    productivityError
  );
}

export async function POST(request: Request) {
  return writeSchedulingFromRequest(request, createTask, { mapper: productivityError });
}