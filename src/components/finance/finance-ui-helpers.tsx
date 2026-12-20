'use client';

import React, { useCallback } from 'react';
import { formatEgpPiastres, parseEgpToPiastres } from '@/lib/egp-money';
import { useDiwanPreferences } from '@/components/diwan-preferences';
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

export function useMaskedMoney() {
  const { privacyMode, maskMoneyDisplay } = useDiwanPreferences();

  const formatMoney = useCallback(
    (
      piastres: string | bigint,
      opts?: { showZeroDecimals?: boolean; includeCurrency?: boolean }
    ) => {
      if (privacyMode) {
        return maskMoneyDisplay('');
      }
      return formatEgpPiastres(piastres, opts);
    },
    [privacyMode, maskMoneyDisplay]
  );

  return { privacyMode, maskMoneyDisplay, formatMoney };
}

export function EgpAmount({
  piastres,
  showZeroDecimals = false,
  className = '',
}: {
  piastres: string | bigint;
  showZeroDecimals?: boolean;
  className?: string;
}) {
  const { privacyMode, maskMoneyDisplay } = useDiwanPreferences();
  if (privacyMode) {
    return (
      <span
        className={`whitespace-nowrap ${className}`}
        data-privacy-masked="true"
      >
        <span className="sr-only">المبلغ مخفي</span>
        <span aria-hidden="true">{maskMoneyDisplay('')}</span>
      </span>
    );
  }
  return (
    <span className={`whitespace-nowrap tabular-nums font-semibold ${className}`}>
      <bdi dir="ltr">{formatEgpPiastres(piastres, { showZeroDecimals, includeCurrency: false })}</bdi>{' '}
      <span>ج.م.</span>
    </span>
  );
}
