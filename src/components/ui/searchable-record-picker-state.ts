export interface PickerOptionRecord {
  id: string;
  label: string;
  secondaryLabel?: string;
  secondaryDir?: 'ltr' | 'auto';
  code?: string;
  archived?: boolean;
  inactive?: boolean;
}

export interface PickerFetchState<T> {
  requestSeq: number;
  isLoading: boolean;
  error: string | null;
  items: T[];
  page: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
  query: string;
}

export interface PickerPagePayload<T> {
  items: T[];
  page: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export function createInitialPickerState<T>(
  initialItems: T[],
  initialTotal?: number,
  pageSize = 25
): PickerFetchState<T> {
  const safePageSize = pageSize > 0 ? pageSize : 25;
  const total =
    typeof initialTotal === 'number' && Number.isFinite(initialTotal) && initialTotal >= initialItems.length
      ? initialTotal
      : initialItems.length;
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  return {
    requestSeq: 0,
    isLoading: false,
    error: null,
    items: initialItems,
    page: 1,
    total,
    totalPages,
    hasMore: total > initialItems.length,
    query: '',
  };
}

export function startPickerRequest<T>(
  state: PickerFetchState<T>,
  query: string,
  page: number
): { nextState: PickerFetchState<T>; requestSeq: number } {
  const requestSeq = state.requestSeq + 1;
  return {
    requestSeq,
    nextState: {
      ...state,
      requestSeq,
      isLoading: true,
      error: null,
      query,
      page: page >= 1 ? Math.floor(page) : 1,
    },
  };
}

export function applyPickerSuccess<T>(
  state: PickerFetchState<T>,
  requestSeq: number,
  payload: PickerPagePayload<T>
): PickerFetchState<T> {
  if (requestSeq !== state.requestSeq) {
    return state;
  }
  return {
    ...state,
    isLoading: false,
    error: null,
    items: payload.items,
    page: payload.page,
    total: payload.total,
    totalPages: Math.max(1, payload.totalPages),
    hasMore: payload.hasMore,
  };
}

export function applyPickerError<T>(
  state: PickerFetchState<T>,
  requestSeq: number,
  errorMessage: string
): PickerFetchState<T> {
  if (requestSeq !== state.requestSeq) {
    return state;
  }
  return {
    ...state,
    isLoading: false,
    error: errorMessage,
  };
}

function lookupRecord<T>(
  resolvedById: ReadonlyMap<string, T> | Record<string, T>,
  id: string
): T | undefined {
  if (resolvedById instanceof Map) {
    return resolvedById.get(id);
  }
  if (Object.prototype.hasOwnProperty.call(resolvedById, id)) {
    return (resolvedById as Record<string, T>)[id];
  }
  return undefined;
}

export function mergePinnedOptions<T>(params: {
  visibleOptions: T[];
  selectedId: string;
  resolvedById: ReadonlyMap<string, T> | Record<string, T>;
  getId: (item: T) => string;
}): T[] {
  const { visibleOptions, selectedId, resolvedById, getId } = params;
  const result: T[] = [];
  const seen = new Set<string>();

  if (selectedId) {
    const visibleSelected = visibleOptions.find((item) => getId(item) === selectedId);
    const pinned = visibleSelected ?? lookupRecord(resolvedById, selectedId);
    if (pinned !== undefined) {
      const pinnedId = getId(pinned);
      result.push(pinned);
      seen.add(pinnedId);
    }
  }

  for (const item of visibleOptions) {
    const id = getId(item);
    if (!seen.has(id)) {
      seen.add(id);
      result.push(item);
    }
  }

  return result;
}

export function moveActiveOptionIndex(
  currentIndex: number,
  key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End',
  total: number
): number {
  if (!Number.isFinite(total) || total <= 0) {
    return -1;
  }
  if (key === 'Home') {
    return 0;
  }
  if (key === 'End') {
    return total - 1;
  }
  if (key === 'ArrowDown') {
    if (currentIndex < 0 || currentIndex >= total - 1) {
      return 0;
    }
    return currentIndex + 1;
  }
  if (currentIndex <= 0 || currentIndex >= total) {
    return total - 1;
  }
  return currentIndex - 1;
}