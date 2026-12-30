'use server';

import { revalidatePath } from 'next/cache';
import { verifyActionSecurity } from '@/modules/identity/action-security';

function safeRevalidatePath(path: string): void {
  try {
    revalidatePath(path);
  } catch {
    // Ignore outside Next.js request context
  }
}
import { hearingError } from './hearing-errors';
import {
  scheduleHearing,
  recordHearingResult,
  rescheduleHearing,
  cancelHearing,
  correctHearingResult,
} from './hearing-service';
import {
  HearingDTO,
  HearingResultDTO,
  RecordHearingResultResult,
  RescheduleHearingResult,
  ScheduleHearingInput,
  RecordHearingResultInput,
  RescheduleHearingInput,
  CancelHearingInput,
  CorrectHearingResultInput,
  ActionResult,
} from './hearing-types';

export async function scheduleHearingAction(
  input: ScheduleHearingInput
): Promise<ActionResult<HearingDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await scheduleHearing(actor, input);
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${data.matterId}`);
    safeRevalidatePath(`/matters/${data.matterId}/proceedings/${data.proceedingId}`);
    safeRevalidatePath('/inbox');
    return { success: true, data };
  } catch (error) {
    return hearingError(error);
  }
}

export async function recordHearingResultAction(
  input: RecordHearingResultInput
): Promise<ActionResult<RecordHearingResultResult>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await recordHearingResult(actor, input);
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/hearings/${input.hearingId}`);
    return { success: true, data };
  } catch (error) {
    return hearingError(error);
  }
}

export async function rescheduleHearingAction(
  input: RescheduleHearingInput
): Promise<ActionResult<RescheduleHearingResult>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await rescheduleHearing(actor, input);
    const matterId = data.newHearing?.matterId ?? data.replacementHearing?.matterId ?? data.originalHearing?.matterId;
    const proceedingId = data.newHearing?.proceedingId ?? data.replacementHearing?.proceedingId ?? data.originalHearing?.proceedingId;
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/matters');
    if (matterId) safeRevalidatePath(`/matters/${matterId}`);
    if (matterId && proceedingId) {
      safeRevalidatePath(`/matters/${matterId}/proceedings/${proceedingId}`);
    }
    safeRevalidatePath(`/hearings/${input.hearingId}`);
    return { success: true, data };
  } catch (error) {
    return hearingError(error);
  }
}

export async function cancelHearingAction(
  input: CancelHearingInput
): Promise<ActionResult<HearingDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await cancelHearing(actor, input);
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/matters/${data.matterId}`);
    safeRevalidatePath(`/matters/${data.matterId}/proceedings/${data.proceedingId}`);
    safeRevalidatePath(`/hearings/${input.hearingId}`);
    return { success: true, data };
  } catch (error) {
    return hearingError(error);
  }
}

export async function correctHearingResultAction(
  input: CorrectHearingResultInput
): Promise<ActionResult<HearingResultDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await correctHearingResult(actor, input);
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    safeRevalidatePath(`/hearings/${input.hearingId}`);
    return { success: true, data };
  } catch (error) {
    return hearingError(error);
  }
}
