'use client';

import React from 'react';
import { formatEgpPiastres, parseEgpToPiastres } from '@/lib/egp-money';
import { generateClientRequestId } from '@/components/matters/matter-ui-types';

export function createClientIdempotencyKey(prefix = 'fin'): string {
  return generateClientRequestId(prefix);
}

export function tryParseEgpToPiastres(raw: string): bigint | null {
  if (!raw.trim()) return null;
  try {
    return parseEgpToPiastres(raw);
  } catch {
    return null;
  }
}

export function EgpAmount({
  piastres,
  showZeroDecimals = false,
}: {
  piastres: string | bigint;
  showZeroDecimals?: boolean;
}) {
  return (
    <span className="whitespace-nowrap tabular-nums font-semibold">
      <bdi dir="ltr">{formatEgpPiastres(piastres, { showZeroDecimals, includeCurrency: false })}</bdi>{' '}
      <span>ج.م.</span>
    </span>
  );
}
