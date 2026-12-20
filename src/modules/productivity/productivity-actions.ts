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
import { productivityError } from './productivity-errors';
import {
  createTask,
  updateTask,
  reopenTask,
  completeTask,
  cancelTask,
  getTask,
  listTasks,
  listTasksPage,
  listAgenda,
  getTodayOverview,
  listSelectableMatters,
} from './productivity-service';
import type {
  ActionResult,
  TaskItemDTO,
  TaskListPageDTO,
  AgendaDTO,
  TodayOverviewDTO,
  SelectableMatterOptionDTO,
  CreateTaskInput,
  UpdateTaskInput,
  CompleteTaskInput,
  CancelTaskInput,
  ListTasksParams,
  ListAgendaParams,
} from './productivity-types';

export async function createTaskAction(input: CreateTaskInput): Promise<ActionResult<TaskItemDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await createTask(actor, input);
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return productivityError(error);
  }
}

export async function updateTaskAction(input: UpdateTaskInput): Promise<ActionResult<TaskItemDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await updateTask(actor, input);
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return productivityError(error);
  }
}

export async function reopenTaskAction(
  input: CompleteTaskInput
): Promise<ActionResult<TaskItemDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await reopenTask(actor, input);
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return productivityError(error);
  }
}

export async function completeTaskAction(
  input: CompleteTaskInput
): Promise<ActionResult<TaskItemDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await completeTask(actor, input);
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return productivityError(error);
  }
}

export async function cancelTaskAction(input: CancelTaskInput): Promise<ActionResult<TaskItemDTO>> {
  try {
    const actor = await verifyActionSecurity('WRITE_CLIENT_DATA');
    const data = await cancelTask(actor, input);
    safeRevalidatePath('/tasks');
    safeRevalidatePath('/today');
    safeRevalidatePath('/agenda');
    safeRevalidatePath('/matters');
    if (data.matterId) safeRevalidatePath(`/matters/${data.matterId}`);
    return { success: true, data };
  } catch (error) {
    return productivityError(error);
  }
}

export async function getTaskAction(taskId: string): Promise<ActionResult<TaskItemDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await getTask(actor, taskId) };
  } catch (error) {
    return productivityError(error);
  }
}

export async function listTasksAction(
  params?: ListTasksParams
): Promise<ActionResult<TaskItemDTO[]>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listTasks(actor, params) };
  } catch (error) {
    return productivityError(error);
  }
}

export async function listTasksPageAction(
  params?: ListTasksParams
): Promise<ActionResult<TaskListPageDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listTasksPage(actor, params) };
  } catch (error) {
    return productivityError(error);
  }
}

export async function listAgendaAction(
  params?: ListAgendaParams
): Promise<ActionResult<AgendaDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listAgenda(actor, params) };
  } catch (error) {
    return productivityError(error);
  }
}

export async function getTodayOverviewAction(): Promise<ActionResult<TodayOverviewDTO>> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await getTodayOverview(actor) };
  } catch (error) {
    return productivityError(error);
  }
}

export async function listSelectableMattersAction(): Promise<
  ActionResult<SelectableMatterOptionDTO[]>
> {
  try {
    const actor = await verifyActionSecurity('READ_CLIENT_DATA');
    return { success: true, data: await listSelectableMatters(actor) };
  } catch (error) {
    return productivityError(error);
  }
}
