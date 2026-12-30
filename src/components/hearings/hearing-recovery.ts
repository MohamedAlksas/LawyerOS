import { isUncertainMutationOutcome } from '@/components/productivity/productivity-ui-types';

export type HearingFormContext = 'matter' | 'proceeding';

export function hearingDraftOwner(actorId: string, command: 'cancel' | 'reschedule', hearingId: string) {
  return `${actorId}:${command}-hearing${hearingId}`;
}

export function hearingScheduleDraftScope(
  matterId: string,
  proceedingId: string,
  formContext: HearingFormContext
): string {
  return `hearing-schedule:${matterId}:${proceedingId}:${formContext}`;
}

export function hearingActionDraftScope(
  command: 'cancel' | 'reschedule',
  matterId: string,
  proceedingId: string,
  hearingId: string,
  formContext: HearingFormContext = 'proceeding'
): string {
  return `hearing-${command}:${matterId}:${proceedingId}:${hearingId}:${formContext}`;
}

export function isUncertainHearingOutcome(code?: string): boolean {
  return isUncertainMutationOutcome(code);
}

export interface VersionedHearingLike {
  id: string;
  hearingDate: string;
  hearingTime?: string | null;
  status: string;
  version: number;
}

export interface LocalHearingMutation<T extends VersionedHearingLike> {
  row: T;
  seq: number;
}

/**
 * Merges incoming server hearings with locally committed mutations so a stale
 * RSC prop or earlier refresh cannot erase or downgrade a fresher write.
 */
export function reconcileHearingsWithMutations<T extends VersionedHearingLike>(
  serverList: T[],
  mutations: Map<string, LocalHearingMutation<T>>,
  sortFn: (a: T, b: T) => number,
  authoritativeSeq = -1
): T[] {
  const byId = new Map<string, T>(serverList.map((row) => [row.id, row]));
  for (const [id, mut] of Array.from(mutations.entries())) {
    const serverRow = byId.get(id);
    if (mut.seq <= authoritativeSeq) {
      if (!serverRow || serverRow.version >= mut.row.version) {
        mutations.delete(id);
        continue;
      }
    }
    if (!serverRow) {
      byId.set(id, mut.row);
    } else if (
      serverRow.version < mut.row.version ||
      (serverRow.version === mut.row.version && serverRow.status !== mut.row.status)
    ) {
      byId.set(id, mut.row);
    } else {
      mutations.delete(id);
    }
  }
  const merged = Array.from(byId.values());
  merged.sort(sortFn);
  return merged;
}
