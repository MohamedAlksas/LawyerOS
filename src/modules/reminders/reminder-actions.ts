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
import { reminderError } from './reminder-errors';
import {
  listInbox,
  listReminderRules,
  markReminderRead,
  retryFailedReminderJob,
  updateReminderRule,
} from './reminder-service';
import type {
  ActionResult,
  InboxItemDTO,
  InboxOverviewDTO,
  ListInboxParams,
  MarkReminderReadInput,
  ReminderRuleDTO,
  RetryFailedReminderJobInput,
  RetryReminderJobResultDTO,
  UpdateReminderRuleInput,
} from './reminder-types';

export async function getInboxAction(
  params?: ListInboxParams
): Promise<ActionResult<InboxOverviewDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listInbox(actor, params) };
  } catch (error) {
    return reminderError(error);
  }
}

export async function markReminderReadAction(
  input: MarkReminderReadInput
): Promise<ActionResult<InboxItemDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await markReminderRead(actor, input);
    safeRevalidatePath('/inbox');
    safeRevalidatePath('/today');
    return { success: true, data };
  } catch (error) {
    return reminderError(error);
  }
}

export async function retryFailedReminderJobAction(
  input: RetryFailedReminderJobInput
): Promise<ActionResult<RetryReminderJobResultDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await retryFailedReminderJob(actor, input);
    safeRevalidatePath('/inbox');
    safeRevalidatePath('/today');
    return { success: true, data };
  } catch (error) {
    return reminderError(error);
  }
}

export async function listReminderRulesAction(): Promise<ActionResult<ReminderRuleDTO[]>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listReminderRules(actor) };
  } catch (error) {
    return reminderError(error);
  }
}

export async function updateReminderRuleAction(
  input: UpdateReminderRuleInput
): Promise<ActionResult<ReminderRuleDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await updateReminderRule(actor, input);
    safeRevalidatePath('/inbox');
    safeRevalidatePath('/today');
    safeRevalidatePath('/settings/reference');
    return { success: true, data };
  } catch (error) {
    return reminderError(error);
  }
}