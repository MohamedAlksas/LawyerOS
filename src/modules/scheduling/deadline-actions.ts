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
  createDeadline,
  updateDeadlineDraft,
  confirmDeadline,
  changeDeadlineDate,
  completeDeadline,
  cancelDeadline,
  getDeadline,
  listDeadlines,
  listDeadlinesPage,
} from './deadline-service';
import type {
  ActionResult,
  DeadlineDTO,
  DeadlineListPageDTO,
  CreateDeadlineInput,
  UpdateDeadlineDraftInput,
  ConfirmDeadlineInput,
  ChangeDeadlineDateInput,
  CompleteDeadlineInput,
  CancelDeadlineInput,
  ListDeadlinesParams,
} from './deadline-types';

function deadlineError(error: unknown): ActionResult<never> {
  const mapped = hearingError(error);
  if (!mapped.success && mapped.code === 'INTERNAL_ERROR') {
    return { ...mapped, error: 'حدث خطأ غير متوقع أثناء معالجة الموعد القانوني.' };
  }
  return mapped;
}

export async function createDeadlineAction(
  input: CreateDeadlineInput
): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await createDeadline(actor, input);
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function updateDeadlineDraftAction(
  input: UpdateDeadlineDraftInput
): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await updateDeadlineDraft(actor, input);
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function confirmDeadlineAction(
  input: ConfirmDeadlineInput
): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await confirmDeadline(actor, input);
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function changeDeadlineDateAction(
  input: ChangeDeadlineDateInput
): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await changeDeadlineDate(actor, input);
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function completeDeadlineAction(
  input: CompleteDeadlineInput
): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await completeDeadline(actor, input);
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function cancelDeadlineAction(
  input: CancelDeadlineInput
): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await cancelDeadline(actor, input);
    safeRevalidatePath('/deadlines');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function getDeadlineAction(deadlineId: string): Promise<ActionResult<DeadlineDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await getDeadline(actor, deadlineId) };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function listDeadlinesAction(
  params?: ListDeadlinesParams
): Promise<ActionResult<DeadlineDTO[]>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listDeadlines(actor, params) };
  } catch (error) {
    return deadlineError(error);
  }
}

export async function listDeadlinesPageAction(
  params?: ListDeadlinesParams
): Promise<ActionResult<DeadlineListPageDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listDeadlinesPage(actor, params) };
  } catch (error) {
    return deadlineError(error);
  }
}
