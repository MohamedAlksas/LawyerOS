'use client';

import { useEffect, useState } from 'react';
import { validateStrictCalendarDate } from '@/lib/cairo-date';
import { findSameDayScheduledDuplicates, formatDuplicateDatePreWarning, type DuplicateHearingCandidate } from './hearing-ui-types';

export function useHearingDateWarning(
  proceedingId: string, date: string, excludeId?: string, preview?: readonly DuplicateHearingCandidate[]
) {
  const [answer, setAnswer] = useState<{ key: string; warning: string }>();
  const valid = validateStrictCalendarDate(date);
  const key = valid ? new URLSearchParams({
    proceedingId, scheduledOn: date, ...(excludeId ? { excludeId } : {}),
  }).toString() : '';

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/api/scheduling/hearings?' + key, {
          cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Date lookup failed');
        const { summary } = await response.json();
        if (!Number.isInteger(summary?.count)) throw new Error('Invalid date lookup');
        if (!controller.signal.aborted) setAnswer({
          key, warning: summary.count ? formatDuplicateDatePreWarning(date, summary) : '',
        });
      } catch {
        if (!controller.signal.aborted) setAnswer({
          key, warning: 'تعذّر التحقق من التكرار الآن. سيُراجع التاريخ عند الحفظ.',
        });
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, date]);

  if (!valid) return '';
  if (answer?.key === key) return answer.warning;
  const matches = findSameDayScheduledDuplicates(preview ?? [], {
    proceedingId, targetDate: date, excludeHearingId: excludeId,
  });
  return matches.length ? formatDuplicateDatePreWarning(date, matches) : '';
}
