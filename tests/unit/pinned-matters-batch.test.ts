import { describe, expect, it, vi } from 'vitest';
import {
  chunkUniqueIds,
  PINNED_MATTERS_BATCH_SIZE,
  resolvePinnedMattersInBatches,
} from '@/lib/pinned-matters-batch';

function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `id-${String(i + 1).padStart(3, '0')}`);
}

describe('pinned-matters-batch', () => {
  it('chunks unique IDs for 0, 49, 50, 51, and 105 items while preserving order and deduplicating case-insensitively', () => {
    expect(PINNED_MATTERS_BATCH_SIZE).toBe(50);
    expect(chunkUniqueIds([])).toEqual([]);
    expect(chunkUniqueIds(['', '   '])).toEqual([]);

    const chunks49 = chunkUniqueIds(makeIds(49));
    expect(chunks49.map((c) => c.length)).toEqual([49]);

    const chunks50 = chunkUniqueIds(makeIds(50));
    expect(chunks50.map((c) => c.length)).toEqual([50]);

    const chunks51 = chunkUniqueIds(makeIds(51));
    expect(chunks51.map((c) => c.length)).toEqual([50, 1]);

    const chunks105 = chunkUniqueIds(makeIds(105));
    expect(chunks105.map((c) => c.length)).toEqual([50, 50, 5]);

    const deduped = chunkUniqueIds([' AbC ', 'def', 'abc', 'DEF', '  ', 'xyz']);
    expect(deduped).toEqual([['AbC', 'def', 'xyz']]);
  });

  it('resolves 49, 50, 51, and 105 items across sequential bounded batches and preserves input order', async () => {
    for (const [count, expectedSizes] of [
      [49, [49]],
      [50, [50]],
      [51, [50, 1]],
      [105, [50, 50, 5]],
    ] as const) {
      const ids = makeIds(count);
      const calls: string[][] = [];
      const fetchBatch = vi.fn(async (batch: string[]) => {
        calls.push(batch);
        // Return reversed order and include one duplicate to verify ordering & dedup
        const items = [...batch].reverse().map((id) => ({ id }));
        if (batch[0]) items.push({ id: batch[0].toUpperCase() });
        return { success: true as const, data: items };
      });

      const outcome = await resolvePinnedMattersInBatches(ids, fetchBatch);
      expect(calls.map((c) => c.length)).toEqual(expectedSizes);
      expect(outcome.status).toBe('complete');
      if (outcome.status === 'complete') {
        expect(outcome.items.map((item) => item.id)).toEqual(ids);
      }
    }
  });

  it('fails closed without partial complete results when a later batch fails', async () => {
    const ids = makeIds(105);
    let callCount = 0;
    const fetchBatch = vi.fn(async (batch: string[]) => {
      callCount += 1;
      if (callCount === 2) {
        return { success: false as const, code: 'INTERNAL_ERROR', error: 'batch failed' };
      }
      return { success: true as const, data: batch.map((id) => ({ id })) };
    });

    const outcome = await resolvePinnedMattersInBatches(ids, fetchBatch);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({
      status: 'error',
      code: 'INTERNAL_ERROR',
      error: 'batch failed',
    });
  });

  it('maps auth error codes to auth_error status and stops fetching remaining batches', async () => {
    for (const code of [
      'UNAUTHENTICATED',
      'MFA_REQUIRED',
      'SESSION_EXPIRED',
      'SESSION_REVOKED',
      'FORBIDDEN',
    ]) {
      const ids = makeIds(105);
      let callCount = 0;
      const fetchBatch = vi.fn(async (batch: string[]) => {
        callCount += 1;
        if (callCount === 1) {
          return { success: false as const, code, error: `denied:${code}` };
        }
        return { success: true as const, data: batch.map((id) => ({ id })) };
      });

      const outcome = await resolvePinnedMattersInBatches(ids, fetchBatch);
      expect(fetchBatch).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({
        status: 'auth_error',
        code,
        error: `denied:${code}`,
      });
    }
  });

  it('returns cancelled when cancelled before start or mid-batch and stops subsequent calls', async () => {
    const ids = makeIds(105);

    const beforeStartFetch = vi.fn(async (batch: string[]) => ({
      success: true as const,
      data: batch.map((id) => ({ id })),
    }));
    const cancelledBefore = await resolvePinnedMattersInBatches(ids, beforeStartFetch, {
      isCancelled: () => true,
    });
    expect(cancelledBefore).toEqual({ status: 'cancelled' });
    expect(beforeStartFetch).not.toHaveBeenCalled();

    let cancelled = false;
    const midBatchFetch = vi.fn(async (batch: string[]) => {
      cancelled = true;
      return { success: true as const, data: batch.map((id) => ({ id })) };
    });
    const cancelledMid = await resolvePinnedMattersInBatches(ids, midBatchFetch, {
      isCancelled: () => cancelled,
    });
    expect(cancelledMid).toEqual({ status: 'cancelled' });
    expect(midBatchFetch).toHaveBeenCalledTimes(1);
  });
});