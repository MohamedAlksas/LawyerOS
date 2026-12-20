export const PINNED_MATTERS_BATCH_SIZE = 50;

const AUTH_ERROR_CODES = new Set([
  'UNAUTHENTICATED',
  'MFA_REQUIRED',
  'SESSION_EXPIRED',
  'SESSION_REVOKED',
  'FORBIDDEN',
]);

export type PinnedMattersBatchFetchResult<T> =
  | { success: true; data: T[] }
  | { success: false; error?: string; code?: string };

export type PinnedMattersBatchOutcome<T> =
  | { status: 'complete'; items: T[] }
  | { status: 'cancelled' }
  | { status: 'auth_error'; code?: string; error?: string }
  | { status: 'error'; code?: string; error?: string };

/**
 * Trims, removes empties, deduplicates case-insensitively while preserving
 * first-occurrence order, and chunks IDs into arrays of at most `batchSize`.
 */
export function chunkUniqueIds(
  rawIds: Iterable<string>,
  batchSize = PINNED_MATTERS_BATCH_SIZE
): string[][] {
  const effectiveBatchSize =
    Number.isFinite(batchSize) && batchSize > 0 ? Math.trunc(batchSize) : PINNED_MATTERS_BATCH_SIZE;

  const seen = new Set<string>();
  const unique: string[] = [];

  for (const raw of rawIds) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }

  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += effectiveBatchSize) {
    chunks.push(unique.slice(i, i + effectiveBatchSize));
  }
  return chunks;
}

/**
 * Resolves pinned matters sequentially across bounded batches (<= 50 IDs per request).
 * Fails closed on any batch error or cancellation instead of returning partial results as complete.
 */
export async function resolvePinnedMattersInBatches<T extends { id: string }>(
  rawIds: Iterable<string>,
  fetchBatch: (ids: string[]) => Promise<PinnedMattersBatchFetchResult<T>>,
  options?: {
    batchSize?: number;
    isCancelled?: () => boolean;
  }
): Promise<PinnedMattersBatchOutcome<T>> {
  const isCancelled = options?.isCancelled;
  if (isCancelled?.()) {
    return { status: 'cancelled' };
  }

  const chunks = chunkUniqueIds(rawIds, options?.batchSize ?? PINNED_MATTERS_BATCH_SIZE);
  if (chunks.length === 0) {
    return { status: 'complete', items: [] };
  }

  const byId = new Map<string, T>();

  for (const chunk of chunks) {
    if (isCancelled?.()) {
      return { status: 'cancelled' };
    }

    const res = await fetchBatch(chunk);
    if (isCancelled?.()) {
      return { status: 'cancelled' };
    }

    if (!res.success) {
      if (AUTH_ERROR_CODES.has(res.code ?? '')) {
        return { status: 'auth_error', code: res.code, error: res.error };
      }
      return { status: 'error', code: res.code, error: res.error };
    }

    for (const item of res.data) {
      const key = item.id.toLowerCase();
      if (!byId.has(key)) {
        byId.set(key, item);
      }
    }
  }

  const ordered: T[] = [];
  for (const chunk of chunks) {
    for (const id of chunk) {
      const item = byId.get(id.toLowerCase());
      if (item) {
        ordered.push(item);
      }
    }
  }

  return { status: 'complete', items: ordered };
}