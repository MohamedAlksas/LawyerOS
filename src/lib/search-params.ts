import { z } from 'zod';

export const MAX_SEARCH_PAGE = 1000;
export const DEFAULT_SEARCH_LIMIT = 20;

type ReadParam = (name: string) => string | undefined;

export function readParam(
  params: URLSearchParams | Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = params instanceof URLSearchParams
    ? params.getAll(name)
    : Object.hasOwn(params, name)
      ? params[name]
      : undefined;
  if (typeof value === 'string') return value;
  return value?.length === 1 ? value[0] : undefined;
}

function boundedNumber(value: string | undefined, fallback: number, max: number): number {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return parsed >= 1 ? Math.min(max, parsed) : fallback;
}

export function unifiedSearchFilters(read: ReadParam) {
  const type = read('type');
  return {
    type: (['ALL', 'PARTY', 'MATTER', 'PROCEEDING', 'DOCUMENT'] as const).find((value) => type === value) ?? 'ALL',
    includeArchived: read('includeArchived') === 'true',
    page: boundedNumber(read('page'), 1, MAX_SEARCH_PAGE),
    limit: boundedNumber(read('limit'), DEFAULT_SEARCH_LIMIT, 50),
  };
}

export function matterSearchFilters(read: ReadParam) {
  const kind = read('kind');
  const rawStatus = read('status');
  const statusValue = rawStatus === 'SUSPENDED' ? 'ON_HOLD' : rawStatus;
  const status = (['ACTIVE', 'DRAFT', 'ON_HOLD', 'CLOSED', 'ARCHIVED'] as const)
    .find((value) => value === statusValue);
  const court = read('courtId');
  const isCourtId = Boolean(court && z.string().uuid().safeParse(court).success);
  return {
    kind: (['LITIGATION', 'CONSULTATION', 'CONTRACT', 'OTHER'] as const).find((value) => kind === value),
    status,
    courtId: isCourtId ? court : undefined,
    incompleteData: read('incompleteData') === 'true',
    includeArchived: read('includeArchived') === 'true',
    page: boundedNumber(read('page'), 1, MAX_SEARCH_PAGE),
    limit: boundedNumber(read('limit'), DEFAULT_SEARCH_LIMIT, 100),
  };
}
