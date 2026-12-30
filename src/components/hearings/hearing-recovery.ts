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
