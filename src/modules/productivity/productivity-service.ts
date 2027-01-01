import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AGENDA_BUCKET_LIMIT, agendaVisibility, conflictDays, countDailyOverflow } from './today-sections';
import { getPrismaClient } from '@/lib/auth';
import type { Actor, Permission } from '@/modules/identity/types';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import { assertWritesAllowed, assertWritesAllowedInTx } from '@/modules/operations/backup-gate';
import { recordAuditEvent } from '@/lib/audit';
import {
  listPickerProductivityMatters,
  resolvePickerProductivityMatter,
} from '@/modules/pickers/picker-service';
import { MAX_PICKER_LIMIT } from '@/modules/pickers/picker-types';
import {
  cancelSourceReminderJobs,
  enqueueSourceReminderJob,
  listEnabledRulesForEventType,
} from '@/modules/reminders/reminder-outbox';
import { computeWorkerHealth } from '@/modules/reminders/reminder-service';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  resolveConcurrentIdempotency,
  runWithIdempotencyRetry,
} from '@/lib/idempotency';
import {
  addCairoDays,
  CAIRO_TIMEZONE,
  formatCairoDateArabic,
  formatTimeOrUnspecified,
  formatUtcDateToIsoDate,
  getCairoMonthRange,
  getCairoTodayDateString,
  getCairoWeekRange,
  isCairoDateOverdue,
  parseCalendarDateToUtcDate,
  validateOptionalCalendarTime,
} from '@/lib/cairo-date';
import {
  formatDraftDeadlinesAlert,
  formatOverdueConfirmedDeadlinesAlert,
  formatOverdueTasksAlert,
} from '@/lib/arabic-alerts';
import {
  AgendaDeadlineItemDTO,
  AgendaDTO,
  AgendaHearingItemDTO,
  AgendaTaskItemDTO,
  AgendaView,
  CancelTaskInput,
  CompleteTaskInput,
  CourtConflictWarningDTO,
  CreateTaskInput,
  ListAgendaParams,
  ListTasksParams,
  ProductivityValidationError,
  CrossMatterLinkForbiddenError,
  ConcurrencyConflictError,
  NotFoundError,
  UnsupportedTransitionError,
  MatterArchivedError,
  ProceedingArchivedError,
  UnauthorizedError,
  SelectableMatterOptionDTO,
  TaskItemDTO,
  TaskListPageDTO,
  TaskStatus,
  TaskTabCountsDTO,
  TodayOperatingAlertItemDTO,
  TodayOverviewDTO,
  UpdateTaskInput,
  cancelTaskSchema,
  completeTaskSchema,
  createTaskSchema,
  listAgendaSchema,
  listTasksSchema,
  updateTaskSchema,
} from './productivity-types';

const prisma = new Proxy({} as ReturnType<typeof getPrismaClient>, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

export interface ProductivityServiceOptions {
  now?: Date;
  _faultInject?: 'audit';
}

function assertActorAuthorized(actor: Actor | undefined | null, permission: Permission): Actor {
  if (!actor || !actor.id || !actor.role) {
    throw new UnauthorizedError('غير مصرح. يرجى تسجيل الدخول أولاً.');
  }
  assertAuthorized(actor, permission);
  return actor;
}

function parseOrThrow<T>(
  schema: {
    safeParse: (v: unknown) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
  },
  raw: unknown,
  fallbackMessage: string
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.map((s) => String(s)).join('.') || 'input';
      fieldErrors[key] = issue.message;
    }
    throw new ProductivityValidationError(fallbackMessage, fieldErrors);
  }
  return parsed.data;
}

function buildDocketLabel(proceeding: { numberText?: string | null; yearLabel?: string | null }) {
  return proceeding.numberText
    ? `${proceeding.numberText}${proceeding.yearLabel ? ` / ${proceeding.yearLabel}` : ''}`
    : 'الرقم غير مستكمل';
}

function buildProceedingLabel(
  proceeding:
    | {
        court?: { name: string } | null;
        numberText?: string | null;
        yearLabel?: string | null;
      }
    | null
    | undefined
): string | null {
  if (!proceeding) return null;
  const court = proceeding.court?.name ?? 'محكمة غير محددة';
  return `${court} — ${buildDocketLabel(proceeding)}`;
}

interface TaskWithRelations {
  id: string;
  matterId: string | null;
  proceedingId: string | null;
  hearingId: string | null;
  deadlineId: string | null;
  title: string;
  details: string | null;
  dueDate: Date | null;
  dueTime: string | null;
  priority: TaskItemDTO['priority'];
  status: TaskStatus;
  completedAt: Date | null;
  completedById: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  matter?: {
    fileCode: string;
    title: string;
    paperLocation?: { name: string } | null;
    parties?: Array<{ party: { name: string } }>;
  } | null;
  proceeding?: {
    id: string;
    courtId: string;
    numberText: string | null;
    yearLabel: string | null;
    court?: { id: string; name: string } | null;
  } | null;
  hearing?: {
    id: string;
    hearingDate: Date;
    proceeding?: {
      courtId: string;
      court?: { id: string; name: string } | null;
    } | null;
  } | null;
  deadline?: {
    id: string;
    title: string;
    proceeding?: {
      courtId: string;
      court?: { id: string; name: string } | null;
    } | null;
  } | null;
}

function mapTaskToItemDTO(row: TaskWithRelations, cairoToday: string): TaskItemDTO {
  const dueDate = formatUtcDateToIsoDate(row.dueDate);
  const isActive = row.status === 'OPEN' || row.status === 'IN_PROGRESS';
  const isOverdue = isActive && isCairoDateOverdue(dueDate, cairoToday);
  const court =
    row.proceeding?.court ??
    row.hearing?.proceeding?.court ??
    row.deadline?.proceeding?.court ??
    null;

  return {
    id: row.id,
    matterId: row.matterId ?? null,
    matterFileCode: row.matter?.fileCode ?? null,
    matterTitle: row.matter?.title ?? null,
    proceedingId: row.proceedingId ?? null,
    proceedingLabel: buildProceedingLabel(row.proceeding),
    courtId: court?.id ?? row.proceeding?.courtId ?? null,
    courtName: court?.name ?? null,
    hearingId: row.hearingId ?? null,
    hearingDate: formatUtcDateToIsoDate(row.hearing?.hearingDate),
    deadlineId: row.deadlineId ?? null,
    deadlineTitle: row.deadline?.title ?? null,
    title: row.title,
    details: row.details ?? null,
    dueDate,
    dueTime: row.dueTime ?? null,
    timeLabel: formatTimeOrUnspecified(row.dueTime),
    priority: row.priority,
    status: row.status,
    isOverdue,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    completedById: row.completedById ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const taskItemIncludeConfig = {
  matter: {
    select: {
      fileCode: true,
      title: true,
    },
  },
  proceeding: {
    select: {
      id: true,
      courtId: true,
      numberText: true,
      yearLabel: true,
      court: { select: { id: true, name: true } },
    },
  },
  hearing: {
    select: {
      id: true,
      hearingDate: true,
      proceeding: {
        select: {
          courtId: true,
          court: { select: { id: true, name: true } },
        },
      },
    },
  },
  deadline: {
    select: {
      id: true,
      title: true,
      proceeding: {
        select: {
          courtId: true,
          court: { select: { id: true, name: true } },
        },
      },
    },
  },
};

const agendaTaskIncludeConfig = {
  ...taskItemIncludeConfig,
  matter: {
    select: {
      fileCode: true,
      title: true,
      paperLocation: { select: { name: true } },
      parties: {
        where: { role: 'CLIENT' as const, party: { archivedAt: null } },
        select: { party: { select: { name: true } } },
        orderBy: [{ isPrimaryContact: 'desc' as const }, { createdAt: 'asc' as const }, { id: 'asc' as const }],
      },
    },
  },
};

interface TaskAcknowledgment {
  id: string;
  version: number;
  status: TaskStatus;
  dueDate: string | null;
  dueTime: string | null;
  completedAt: string | null;
  completedById: string | null;
  updatedAt: string;
}

function buildTaskAck(dto: TaskItemDTO): TaskAcknowledgment {
  return {
    id: dto.id,
    version: dto.version,
    status: dto.status,
    dueDate: dto.dueDate,
    dueTime: dto.dueTime,
    completedAt: dto.completedAt,
    completedById: dto.completedById,
    updatedAt: dto.updatedAt,
  };
}

async function replayTask(
  tx: Prisma.TransactionClient,
  ack: TaskAcknowledgment,
  cairoToday: string
): Promise<TaskItemDTO> {
  const row = await tx.task.findUniqueOrThrow({
    where: { id: ack.id },
    include: taskItemIncludeConfig,
  });
  const base = mapTaskToItemDTO(row, cairoToday);
  const isActive = ack.status === 'OPEN' || ack.status === 'IN_PROGRESS';
  return {
    ...base,
    version: ack.version,
    status: ack.status,
    dueDate: ack.dueDate,
    dueTime: ack.dueTime,
    timeLabel: formatTimeOrUnspecified(ack.dueTime),
    isOverdue: isActive && isCairoDateOverdue(ack.dueDate, cairoToday),
    completedAt: ack.completedAt,
    completedById: ack.completedById,
    updatedAt: ack.updatedAt,
  };
}

async function lockTaskMatterForUpdate(
  tx: Prisma.TransactionClient,
  matterId: string
): Promise<{ id: string; status: string; archivedAt: Date | null }> {
  const [matter] = await tx.$queryRaw<Array<{ id: string; status: string; archivedAt: Date | null }>>`
    SELECT "id", "status", "archivedAt"
    FROM "matter"
    WHERE "trashed_at" IS NULL AND "id" = ${matterId}
    FOR UPDATE
  `;
  if (!matter) {
    throw new NotFoundError('ملف القضية المطلوب غير موجود.');
  }
  return matter;
}

async function lockTaskProceedingAndAssertUnarchived(
  tx: Prisma.TransactionClient,
  matter: { id: string; status: string; archivedAt: Date | null },
  proceedingId: string | null | undefined
): Promise<void> {
  let proceeding: { id: string; matterId: string; archivedAt: Date | null } | undefined;
  if (proceedingId) {
    const rows = await tx.$queryRaw<Array<{ id: string; matterId: string; archivedAt: Date | null }>>`
      SELECT "id", "matterId", "archivedAt"
      FROM "proceeding"
      WHERE "trashed_at" IS NULL AND "id" = ${proceedingId}
      FOR UPDATE
    `;
    proceeding = rows[0];
    if (!proceeding) {
      throw new NotFoundError('القيد القضائي المطلوب غير موجود.');
    }
    if (proceeding.matterId !== matter.id) {
      throw new CrossMatterLinkForbiddenError('لا يمكن ربط المهمة بقيد قضائي تابع لملف آخر.');
    }
  }

  if (matter.archivedAt !== null || matter.status === 'ARCHIVED') {
    throw new MatterArchivedError();
  }
  if (proceeding && proceeding.archivedAt !== null) {
    throw new ProceedingArchivedError();
  }
}

async function lockTaskParents(
  tx: Prisma.TransactionClient,
  matterId: string | null | undefined,
  proceedingId: string | null | undefined
): Promise<void> {
  if (!matterId) return;

  const matter = await lockTaskMatterForUpdate(tx, matterId);
  await lockTaskProceedingAndAssertUnarchived(tx, matter, proceedingId);
}

async function lockTaskForMutation(
  tx: Prisma.TransactionClient,
  taskId: string,
  expectedVersion: number
) {
  const ref = await tx.task.findUnique({
    where: { id: taskId },
    select: { id: true, matterId: true },
  });
  if (!ref) {
    throw new NotFoundError('المهمة المطلوبة غير موجودة.');
  }

  if (ref.matterId) {
    const matter = await lockTaskMatterForUpdate(tx, ref.matterId);

    const [authoritative] = await tx.$queryRaw<
      Array<{
        id: string;
        proceeding_id: string | null;
        deadline_id: string | null;
        hearing_id: string | null;
      }>
    >`
      SELECT "id", "proceeding_id", "deadline_id", "hearing_id"
      FROM "task"
      WHERE "trashed_at" IS NULL AND "id" = ${taskId}
    `;
    if (!authoritative) {
      throw new NotFoundError('المهمة المطلوبة غير موجودة.');
    }

    await lockTaskProceedingAndAssertUnarchived(tx, matter, authoritative.proceeding_id);

    const linkedProceedingIds = new Set<string>();
    if (authoritative.deadline_id) {
      const linkedDeadline = await tx.deadline.findUnique({
        where: { id: authoritative.deadline_id },
        select: { proceedingId: true },
      });
      if (linkedDeadline?.proceedingId && linkedDeadline.proceedingId !== authoritative.proceeding_id) {
        linkedProceedingIds.add(linkedDeadline.proceedingId);
      }
    }
    if (authoritative.hearing_id) {
      const linkedHearing = await tx.hearing.findUnique({
        where: { id: authoritative.hearing_id },
        select: { proceedingId: true },
      });
      if (linkedHearing?.proceedingId && linkedHearing.proceedingId !== authoritative.proceeding_id) {
        linkedProceedingIds.add(linkedHearing.proceedingId);
      }
    }
    for (const linkedProceedingId of Array.from(linkedProceedingIds).sort((a, b) => a.localeCompare(b))) {
      const rows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
        SELECT "id", "archivedAt"
        FROM "proceeding"
        WHERE "trashed_at" IS NULL AND "id" = ${linkedProceedingId}
        FOR UPDATE
      `;
      if (rows[0] && rows[0].archivedAt !== null) {
        throw new ProceedingArchivedError();
      }
    }
  }

  const [locked] = await tx.$queryRaw<
    Array<{
      id: string;
      matter_id: string | null;
      proceeding_id: string | null;
      deadline_id: string | null;
      status: TaskStatus;
      version: number;
      due_date: Date | null;
      due_time: string | null;
    }>
  >`
    SELECT "id", "matter_id", "proceeding_id", "deadline_id", "status", "version", "due_date", "due_time"
    FROM "task"
    WHERE "trashed_at" IS NULL AND "id" = ${taskId}
    FOR UPDATE
  `;
  if (!locked) {
    throw new NotFoundError('المهمة المطلوبة غير موجودة.');
  }
  if (locked.version !== expectedVersion) {
    throw new ConcurrencyConflictError('تم تعديل المهمة بواسطة مستخدم آخر. يرجى التحديث والمحاولة مجدداً.');
  }
  return locked;
}

async function taskCommand<T>(
  actor: Actor,
  commandType: string,
  key: string,
  payload: unknown,
  write: (
    tx: Prisma.TransactionClient
  ) => Promise<{ value: T; resultId: string; acknowledgment: TaskAcknowledgment }>,
  replay: (tx: Prisma.TransactionClient, ack: TaskAcknowledgment) => Promise<T>
): Promise<T> {
  const params = { actorId: actor.id, commandType, key, payload };
  const execute = () =>
    prisma.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx);
      const claim = await claimIdempotencyKey(tx, params);
      if (claim.isReplay && claim.resultId) {
        return replay(tx, claim.resultPayload as TaskAcknowledgment);
      }
      const { value, resultId, acknowledgment } = await write(tx);
      await completeIdempotencyKey(tx, {
        ...params,
        resultType: 'TaskOperation',
        resultId,
        resultPayload: acknowledgment,
      });
      return value;
    });

  return runWithIdempotencyRetry(execute, async () => {
    const claim = await resolveConcurrentIdempotency(prisma, params);
    if (!claim?.resultId) return { resolved: false };
    const value = await prisma.$transaction((tx) =>
      replay(tx, claim.resultPayload as TaskAcknowledgment)
    );
    return { resolved: true, value };
  });
}

function shouldInjectAuditFault(opts: ProductivityServiceOptions | undefined): boolean {
  return process.env.NODE_ENV === 'test' && opts?._faultInject === 'audit';
}

export async function createTask(
  actor: Actor,
  rawInput: CreateTaskInput,
  opts?: ProductivityServiceOptions
): Promise<TaskItemDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(undefined);

  const input = parseOrThrow(createTaskSchema, rawInput, 'بيانات المهمة غير صالحة.');
  const dueDateStr = input.dueDate ? input.dueDate.trim() : null;
  const dueDateUtc = parseCalendarDateToUtcDate(dueDateStr);
  const normTime = validateOptionalCalendarTime(dueDateStr, input.dueTime, 'dueTime');
  const details = input.details?.trim() || null;
  const priority = input.priority ?? 'NORMAL';
  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);

  const intent = {
    title: input.title,
    details,
    matterId: input.matterId ?? null,
    proceedingId: input.proceedingId ?? null,
    hearingId: input.hearingId ?? null,
    deadlineId: input.deadlineId ?? null,
    dueDate: dueDateStr,
    dueTime: normTime,
    priority,
  };

  return taskCommand(
    actor,
    'createTask',
    input.idempotencyKey,
    intent,
    async (tx) => {
      const proceedingRef = input.proceedingId
        ? await tx.proceeding.findUnique({
            where: { id: input.proceedingId },
            select: { id: true, matterId: true },
          })
        : null;
      if (input.proceedingId && !proceedingRef) {
        throw new NotFoundError('القيد القضائي المطلوب غير موجود.');
      }

      const hearingRef = input.hearingId
        ? await tx.hearing.findUnique({
            where: { id: input.hearingId },
            select: { id: true, proceedingId: true, proceeding: { select: { matterId: true } } },
          })
        : null;
      if (input.hearingId && !hearingRef) {
        throw new NotFoundError('الجلسة المطلوبة غير موجودة.');
      }

      const deadlineRef = input.deadlineId
        ? await tx.deadline.findUnique({
            where: { id: input.deadlineId },
            select: { id: true, matterId: true, proceedingId: true },
          })
        : null;
      if (input.deadlineId && !deadlineRef) {
        throw new NotFoundError('الموعد القانوني المطلوب غير موجود.');
      }

      const matterIds = new Set<string>();
      if (input.matterId) matterIds.add(input.matterId);
      if (proceedingRef) matterIds.add(proceedingRef.matterId);
      if (hearingRef) matterIds.add(hearingRef.proceeding.matterId);
      if (deadlineRef) matterIds.add(deadlineRef.matterId);

      if (matterIds.size > 1) {
        throw new CrossMatterLinkForbiddenError('لا يمكن ربط المهمة بعناصر تابعة لأكثر من ملف قضية.');
      }

      const proceedingIds = new Set<string>();
      if (input.proceedingId) proceedingIds.add(input.proceedingId);
      if (hearingRef) proceedingIds.add(hearingRef.proceedingId);
      if (deadlineRef?.proceedingId) proceedingIds.add(deadlineRef.proceedingId);

      if (proceedingIds.size > 1) {
        throw new CrossMatterLinkForbiddenError('العناصر المرتبطة بالمهمة تتبع قيوداً قضائية مختلفة.');
      }

      const effectiveMatterId = matterIds.size === 1 ? Array.from(matterIds)[0] : null;
      const effectiveProceedingId =
        proceedingIds.size === 1 ? Array.from(proceedingIds)[0] : null;

      await lockTaskParents(tx, effectiveMatterId, effectiveProceedingId);

      if (input.deadlineId) {
        const verifiedDeadline = await tx.deadline.findUnique({
          where: { id: input.deadlineId },
          select: { id: true, matterId: true, proceedingId: true },
        });
        if (!verifiedDeadline) {
          throw new NotFoundError('الموعد القانوني المطلوب غير موجود.');
        }
        if (effectiveMatterId && verifiedDeadline.matterId !== effectiveMatterId) {
          throw new CrossMatterLinkForbiddenError('لا يمكن ربط المهمة بعناصر تابعة لأكثر من ملف قضية.');
        }
        if (
          verifiedDeadline.proceedingId &&
          effectiveProceedingId &&
          verifiedDeadline.proceedingId !== effectiveProceedingId
        ) {
          throw new CrossMatterLinkForbiddenError('العناصر المرتبطة بالمهمة تتبع قيوداً قضائية مختلفة.');
        }
        if (verifiedDeadline.proceedingId !== (deadlineRef?.proceedingId ?? null)) {
          throw new ConcurrencyConflictError('تم تعديل الموعد القانوني المرتبط بالمهمة. يرجى المحاولة مجدداً.');
        }
      }

      const created = await tx.task.create({
        data: {
          matterId: effectiveMatterId,
          proceedingId: effectiveProceedingId,
          hearingId: input.hearingId ?? null,
          deadlineId: input.deadlineId ?? null,
          title: input.title,
          details,
          dueDate: dueDateUtc,
          dueTime: normTime,
          priority,
          status: 'OPEN',
          version: 1,
          createdById: actor.id,
          updatedById: actor.id,
        },
        include: taskItemIncludeConfig,
      });

      if (dueDateStr) {
        await enqueueSourceReminderJob(
          tx,
          {
            sourceType: 'Task',
            sourceId: created.id,
            sourceVersion: created.version,
            eventDateYmd: dueDateStr,
            deduplicationKey: `task_reminder_${created.id}_v${created.version}`,
            payload: {
              taskId: created.id,
              matterId: effectiveMatterId,
              proceedingId: effectiveProceedingId,
              dueDate: dueDateStr,
              dueTime: normTime,
              sourceVersion: created.version,
              recipientUserId: actor.id,
            },
          },
          undefined,
          now
        );
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'CREATE_TASK',
          entityType: 'Task',
          entityId: created.id,
          changedFields: {
            matterId: effectiveMatterId,
            proceedingId: effectiveProceedingId,
            hearingId: input.hearingId ?? null,
            deadlineId: input.deadlineId ?? null,
            dueDate: dueDateStr,
            dueTime: normTime,
            priority,
            status: 'OPEN',
          },
        },
        { simulateFailure: shouldInjectAuditFault(opts) }
      );

      const dto = mapTaskToItemDTO(created, cairoToday);
      return { value: dto, resultId: dto.id, acknowledgment: buildTaskAck(dto) };
    },
    (tx, ack) => replayTask(tx, ack, cairoToday)
  );
}

export async function updateTask(
  actor: Actor,
  rawInput: UpdateTaskInput,
  opts?: ProductivityServiceOptions
): Promise<TaskItemDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(undefined);

  const input = parseOrThrow(updateTaskSchema, rawInput, 'بيانات تحديث المهمة غير صالحة.');
  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);

  const intent = {
    taskId: input.taskId,
    expectedVersion: input.expectedVersion,
    title: input.title,
    details: input.details,
    dueDate: input.dueDate,
    dueTime: input.dueTime,
    priority: input.priority,
    status: input.status,
  };

  return taskCommand(
    actor,
    'updateTask',
    input.idempotencyKey,
    intent,
    async (tx) => {
      const locked = await lockTaskForMutation(tx, input.taskId, input.expectedVersion);

      const isReopen =
        locked.status === 'DONE' &&
        (input.status === 'OPEN' || input.status === 'IN_PROGRESS');

      if (locked.status !== 'OPEN' && locked.status !== 'IN_PROGRESS' && !isReopen) {
        throw new UnsupportedTransitionError(
          `لا يمكن تعديل مهمة في الحالة (${locked.status}).`
        );
      }

      const nextDueDateStr =
        input.dueDate !== undefined ? input.dueDate : formatUtcDateToIsoDate(locked.due_date);
      const nextDueDateUtc = parseCalendarDateToUtcDate(nextDueDateStr);
      const nextDueTimeRaw =
        input.dueTime !== undefined
          ? input.dueTime
          : input.dueDate === null
            ? null
            : locked.due_time;
      const normTime = validateOptionalCalendarTime(nextDueDateStr, nextDueTimeRaw, 'dueTime');

      const nextVersion = locked.version + 1;
      const updateData: Prisma.TaskUncheckedUpdateManyInput = {
        version: nextVersion,
        updatedById: actor.id,
      };
      if (input.title !== undefined) updateData.title = input.title;
      if (input.details !== undefined) updateData.details = input.details?.trim() || null;
      if (input.dueDate !== undefined || input.dueTime !== undefined) {
        updateData.dueDate = nextDueDateUtc;
        updateData.dueTime = normTime;
      }
      if (input.priority !== undefined) updateData.priority = input.priority;
      if (input.status !== undefined) updateData.status = input.status;
      if (isReopen) {
        updateData.completedAt = null;
        updateData.completedById = null;
      }

      const updated = await tx.task.updateMany({
        where: { id: locked.id, version: input.expectedVersion, status: locked.status },
        data: updateData,
      });
      if (updated.count !== 1) {
        throw new ConcurrencyConflictError();
      }

      const previousDueDateStr = formatUtcDateToIsoDate(locked.due_date);
      if (isReopen || nextDueDateStr !== previousDueDateStr) {
        const enabledTaskRules = nextDueDateStr
          ? await listEnabledRulesForEventType(tx, 'TASK')
          : undefined;
        await cancelSourceReminderJobs(tx, 'Task', locked.id, now);
        if (nextDueDateStr) {
          await enqueueSourceReminderJob(
            tx,
            {
              sourceType: 'Task',
              sourceId: locked.id,
              sourceVersion: nextVersion,
              eventDateYmd: nextDueDateStr,
              deduplicationKey: `task_reminder_${locked.id}_v${nextVersion}`,
              payload: {
                taskId: locked.id,
                matterId: locked.matter_id,
                proceedingId: locked.proceeding_id,
                dueDate: nextDueDateStr,
                dueTime: normTime,
                sourceVersion: nextVersion,
                recipientUserId: actor.id,
              },
            },
            enabledTaskRules,
            now
          );
        }
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: isReopen ? 'REOPEN_TASK' : 'UPDATE_TASK',
          entityType: 'Task',
          entityId: locked.id,
          changedFields: {
            previousStatus: locked.status,
            newStatus: input.status ?? locked.status,
            dueDate: nextDueDateStr,
            dueTime: normTime,
            version: locked.version + 1,
          },
        },
        { simulateFailure: shouldInjectAuditFault(opts) }
      );

      const reloaded = await tx.task.findUniqueOrThrow({
        where: { id: locked.id },
        include: taskItemIncludeConfig,
      });
      const dto = mapTaskToItemDTO(reloaded, cairoToday);
      return { value: dto, resultId: dto.id, acknowledgment: buildTaskAck(dto) };
    },
    (tx, ack) => replayTask(tx, ack, cairoToday)
  );
}

export async function completeTask(
  actor: Actor,
  rawInput: CompleteTaskInput,
  opts?: ProductivityServiceOptions
): Promise<TaskItemDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(undefined);

  const input = parseOrThrow(completeTaskSchema, rawInput, 'بيانات إتمام المهمة غير صالحة.');
  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);

  const intent = {
    taskId: input.taskId,
    expectedVersion: input.expectedVersion,
  };

  return taskCommand(
    actor,
    'completeTask',
    input.idempotencyKey,
    intent,
    async (tx) => {
      const locked = await lockTaskForMutation(tx, input.taskId, input.expectedVersion);

      if (locked.status !== 'OPEN' && locked.status !== 'IN_PROGRESS') {
        throw new UnsupportedTransitionError(
          `لا يمكن إتمام مهمة في الحالة (${locked.status}).`
        );
      }

      const nextVersion = locked.version + 1;
      const updated = await tx.task.updateMany({
        where: { id: locked.id, version: input.expectedVersion, status: locked.status },
        data: {
          status: 'DONE',
          completedAt: now,
          completedById: actor.id,
          version: nextVersion,
          updatedById: actor.id,
        },
      });
      if (updated.count !== 1) {
        throw new ConcurrencyConflictError();
      }

      await cancelSourceReminderJobs(tx, 'Task', locked.id, now);

      // Note: Completing a task MUST NOT alter any linked Deadline or Hearing state.
      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'COMPLETE_TASK',
          entityType: 'Task',
          entityId: locked.id,
          changedFields: {
            previousStatus: locked.status,
            newStatus: 'DONE',
            completedAt: now.toISOString(),
            deadlineId: locked.deadline_id,
            version: nextVersion,
          },
        },
        { simulateFailure: shouldInjectAuditFault(opts) }
      );

      const reloaded = await tx.task.findUniqueOrThrow({
        where: { id: locked.id },
        include: taskItemIncludeConfig,
      });
      const dto = mapTaskToItemDTO(reloaded, cairoToday);
      return { value: dto, resultId: dto.id, acknowledgment: buildTaskAck(dto) };
    },
    (tx, ack) => replayTask(tx, ack, cairoToday)
  );
}

export async function cancelTask(
  actor: Actor,
  rawInput: CancelTaskInput,
  opts?: ProductivityServiceOptions
): Promise<TaskItemDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(undefined);

  const input = parseOrThrow(cancelTaskSchema, rawInput, 'بيانات إلغاء المهمة غير صالحة.');
  const reason = input.reason?.trim() || null;
  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);

  const intent = {
    taskId: input.taskId,
    expectedVersion: input.expectedVersion,
    reason,
  };

  return taskCommand(
    actor,
    'cancelTask',
    input.idempotencyKey,
    intent,
    async (tx) => {
      const locked = await lockTaskForMutation(tx, input.taskId, input.expectedVersion);

      if (locked.status !== 'OPEN' && locked.status !== 'IN_PROGRESS') {
        throw new UnsupportedTransitionError(
          `لا يمكن إلغاء مهمة في الحالة (${locked.status}).`
        );
      }

      const nextVersion = locked.version + 1;
      const updated = await tx.task.updateMany({
        where: { id: locked.id, version: input.expectedVersion, status: locked.status },
        data: {
          status: 'CANCELLED',
          version: nextVersion,
          updatedById: actor.id,
        },
      });
      if (updated.count !== 1) {
        throw new ConcurrencyConflictError();
      }

      await cancelSourceReminderJobs(tx, 'Task', locked.id, now);

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'CANCEL_TASK',
          entityType: 'Task',
          entityId: locked.id,
          reason,
          changedFields: {
            previousStatus: locked.status,
            newStatus: 'CANCELLED',
            version: nextVersion,
          },
        },
        { simulateFailure: shouldInjectAuditFault(opts) }
      );

      const reloaded = await tx.task.findUniqueOrThrow({
        where: { id: locked.id },
        include: taskItemIncludeConfig,
      });
      const dto = mapTaskToItemDTO(reloaded, cairoToday);
      return { value: dto, resultId: dto.id, acknowledgment: buildTaskAck(dto) };
    },
    (tx, ack) => replayTask(tx, ack, cairoToday)
  );
}

export async function getTask(
  actor: Actor,
  taskId: string,
  opts?: { now?: Date }
): Promise<TaskItemDTO> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');
  const validTaskId = parseOrThrow(
    z.string().uuid('معرف المهمة غير صالح.'),
    taskId,
    'معرف المهمة غير صالح.'
  );

  const row = await prisma.task.findUnique({
    where: { id: validTaskId },
    include: taskItemIncludeConfig,
  });
  if (!row) {
    throw new NotFoundError('المهمة المطلوبة غير موجودة.');
  }
  return mapTaskToItemDTO(row, getCairoTodayDateString(opts?.now));
}

export async function reopenTask(
  actor: Actor,
  rawInput: CompleteTaskInput,
  opts?: ProductivityServiceOptions
): Promise<TaskItemDTO> {
  const input = parseOrThrow(completeTaskSchema, rawInput, 'بيانات إعادة فتح المهمة غير صالحة.');
  return updateTask(
    actor,
    {
      taskId: input.taskId,
      expectedVersion: input.expectedVersion,
      status: 'OPEN',
      idempotencyKey: input.idempotencyKey,
    },
    opts
  );
}

const TASK_LIST_ORDER_BY: Prisma.TaskOrderByWithRelationInput[] = [
  { dueDate: { sort: 'asc', nulls: 'last' } },
  { dueTime: { sort: 'asc', nulls: 'last' } },
  { createdAt: 'desc' },
  { id: 'asc' },
];

function buildTaskBaseWhere(params: ListTasksParams): Prisma.TaskWhereInput {
  const andClauses: Prisma.TaskWhereInput[] = [];
  if (params.matterId) {
    andClauses.push({ matterId: params.matterId });
  } else {
    andClauses.push({
      OR: [
        { matterId: null },
        { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } },
      ],
    });
    andClauses.push({
      OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
    });
    andClauses.push({
      OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }],
    });
    andClauses.push({
      OR: [
        { deadlineId: null },
        { deadline: { proceedingId: null } },
        { deadline: { proceeding: { archivedAt: null } } },
      ],
    });
  }

  if (params.deadlineId) andClauses.push({ deadlineId: params.deadlineId });
  if (params.priority) andClauses.push({ priority: params.priority });

  return andClauses.length === 1 ? andClauses[0] : { AND: andClauses };
}

function buildTaskWhere(
  baseWhere: Prisma.TaskWhereInput,
  params: ListTasksParams,
  todayUtc: Date
): { where: Prisma.TaskWhereInput; impossible: boolean } {
  const andClauses: Prisma.TaskWhereInput[] = [baseWhere];

  if (params.filterMode !== undefined) {
    switch (params.filterMode) {
      case 'ACTIVE':
        andClauses.push({ status: { in: ['OPEN', 'IN_PROGRESS'] } });
        break;
      case 'OVERDUE':
        andClauses.push({ status: { in: ['OPEN', 'IN_PROGRESS'] }, dueDate: { lt: todayUtc } });
        break;
      case 'UNDATED':
        andClauses.push({ status: { in: ['OPEN', 'IN_PROGRESS'] }, dueDate: null });
        break;
      case 'DONE':
        andClauses.push({ status: 'DONE' });
        break;
      case 'ALL':
      default:
        break;
    }
    if (params.status) {
      if (
        (params.filterMode === 'ACTIVE' ||
          params.filterMode === 'OVERDUE' ||
          params.filterMode === 'UNDATED') &&
        params.status !== 'OPEN' &&
        params.status !== 'IN_PROGRESS'
      ) {
        return { where: baseWhere, impossible: true };
      }
      if (params.filterMode === 'DONE' && params.status !== 'DONE') {
        return { where: baseWhere, impossible: true };
      }
      andClauses.push({ status: params.status });
    }
    return {
      where: andClauses.length === 1 ? baseWhere : { AND: andClauses },
      impossible: false,
    };
  }

  if (params.overdueOnly && params.undatedOnly) {
    return { where: baseWhere, impossible: true };
  }

  if (params.overdueOnly) {
    if (params.status) {
      if (params.status !== 'OPEN' && params.status !== 'IN_PROGRESS') {
        return { where: baseWhere, impossible: true };
      }
      andClauses.push({ status: params.status });
    } else {
      andClauses.push({ status: { in: ['OPEN', 'IN_PROGRESS'] } });
    }
    andClauses.push({ dueDate: { lt: todayUtc } });
  } else {
    if (params.undatedOnly) {
      andClauses.push({ dueDate: null });
    }
    if (params.status) {
      andClauses.push({ status: params.status });
    } else if (!params.includeCompleted) {
      andClauses.push({ status: { in: ['OPEN', 'IN_PROGRESS'] } });
    }
  }

  return {
    where: andClauses.length === 1 ? baseWhere : { AND: andClauses },
    impossible: false,
  };
}

export async function listTasks(
  actor: Actor,
  rawParams: ListTasksParams = {},
  opts?: { now?: Date }
): Promise<TaskItemDTO[]> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  const params = parseOrThrow(listTasksSchema, rawParams, 'معاملات تصفية المهام غير صالحة.');
  const cairoToday = getCairoTodayDateString(opts?.now);
  const todayUtc = parseCalendarDateToUtcDate(cairoToday)!;

  const baseWhere = buildTaskBaseWhere(params);
  const { where, impossible } = buildTaskWhere(baseWhere, params, todayUtc);
  if (impossible) return [];

  const limit = params.limit ?? 100;
  const page = params.page ?? 1;

  const rows = await prisma.task.findMany({
    where,
    include: taskItemIncludeConfig,
    orderBy: TASK_LIST_ORDER_BY,
    skip: (page - 1) * limit,
    take: limit,
  });

  return rows.map((row) => mapTaskToItemDTO(row, cairoToday));
}

export async function listTasksPage(
  actor: Actor,
  rawParams: ListTasksParams = {},
  opts?: { now?: Date }
): Promise<TaskListPageDTO> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  const params = parseOrThrow(listTasksSchema, rawParams, 'معاملات تصفية المهام غير صالحة.');
  const cairoToday = getCairoTodayDateString(opts?.now);
  const todayUtc = parseCalendarDateToUtcDate(cairoToday)!;

  const baseWhere = buildTaskBaseWhere(params);
  const { where, impossible } = buildTaskWhere(baseWhere, params, todayUtc);

  const limit = params.limit ?? 50;
  const requestedPage = params.page ?? 1;

  const [all, active, overdue, undated, done, total] = await Promise.all([
    prisma.task.count({ where: baseWhere }),
    prisma.task.count({ where: { AND: [baseWhere, { status: { in: ['OPEN', 'IN_PROGRESS'] } }] } }),
    prisma.task.count({
      where: { AND: [baseWhere, { status: { in: ['OPEN', 'IN_PROGRESS'] }, dueDate: { lt: todayUtc } }] },
    }),
    prisma.task.count({
      where: { AND: [baseWhere, { status: { in: ['OPEN', 'IN_PROGRESS'] }, dueDate: null }] },
    }),
    prisma.task.count({ where: { AND: [baseWhere, { status: 'DONE' }] } }),
    impossible ? Promise.resolve(0) : prisma.task.count({ where }),
  ]);

  const counts: TaskTabCountsDTO = {
    all,
    active,
    overdue,
    undated,
    done,
  };

  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, totalPages);

  if (impossible || total === 0) {
    return {
      items: [],
      total,
      page,
      limit,
      totalPages,
      counts,
    };
  }

  const rows = await prisma.task.findMany({
    where,
    include: taskItemIncludeConfig,
    orderBy: TASK_LIST_ORDER_BY,
    skip: (page - 1) * limit,
    take: limit,
  });

  return {
    items: rows.map((row) => mapTaskToItemDTO(row, cairoToday)),
    total,
    page,
    limit,
    totalPages,
    counts,
  };
}

function getDateWindow(view: AgendaView, anchorDate: string): { rangeStart: string; rangeEnd: string } {
  if (view === 'today' || view === 'day') {
    return { rangeStart: anchorDate, rangeEnd: anchorDate };
  }
  if (view === 'week') {
    const { startDate, endDate } = getCairoWeekRange(anchorDate);
    return { rangeStart: startDate, rangeEnd: endDate };
  }
  if (view === 'month') {
    const { startDate, endDate } = getCairoMonthRange(anchorDate);
    return { rangeStart: startDate, rangeEnd: endDate };
  }
  return { rangeStart: anchorDate, rangeEnd: addCairoDays(anchorDate, 30) };
}

function compareAgendaDatedItems(
  aDate: string | null,
  aTime: string | null,
  aId: string,
  bDate: string | null,
  bTime: string | null,
  bId: string
): number {
  const ad = aDate ?? '';
  const bd = bDate ?? '';
  if (ad !== bd) return ad < bd ? -1 : 1;
  if (aTime !== bTime) {
    if (aTime === null) return 1;
    if (bTime === null) return -1;
    return aTime < bTime ? -1 : 1;
  }
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function buildCourtConflictWarnings(hearings: AgendaHearingItemDTO[]): CourtConflictWarningDTO[] {
  const byDate = new Map<string, AgendaHearingItemDTO[]>();
  for (const h of hearings) {
    if (h.status !== 'SCHEDULED') continue;
    const list = byDate.get(h.hearingDate) ?? [];
    list.push(h);
    byDate.set(h.hearingDate, list);
  }

  const warnings: CourtConflictWarningDTO[] = [];
  for (const [date, items] of byDate.entries()) {
    const courts = new Map<string, string>();
    for (const item of items) {
      courts.set(item.courtId, item.courtName);
    }
    if (courts.size >= 2) {
      const courtIds = Array.from(courts.keys());
      const courtNames = Array.from(courts.values());
      warnings.push({
        date,
        courtIds,
        courtNames,
        hearingIds: items.map((i) => i.id),
        message: `جلسات أمام أكثر من محكمة في نفس اليوم: ${courtNames.join('، ')}.`,
      });
    }
  }
  return warnings.sort((a, b) => a.date.localeCompare(b.date));
}

export async function listAgenda(
  actor: Actor,
  rawParams: ListAgendaParams = {},
  opts?: { now?: Date }
): Promise<AgendaDTO> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  const params = parseOrThrow(listAgendaSchema, rawParams, 'معاملات عرض الأجندة غير صالحة.');
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);
  const view: AgendaView = params.view ?? 'list';
  const anchorDate = view === 'today' ? cairoToday : (params.anchorDate ?? cairoToday);
  const { rangeStart, rangeEnd } = getDateWindow(view, anchorDate);

  const rangeStartUtc = parseCalendarDateToUtcDate(rangeStart)!;
  const rangeEndUtc = parseCalendarDateToUtcDate(rangeEnd)!;
  const cairoTodayUtc = parseCalendarDateToUtcDate(cairoToday)!;

  const includeTypes = new Set(params.types ?? ['HEARING', 'DEADLINE', 'TASK']);
  const includeHearings = includeTypes.has('HEARING');
  const includeDeadlines = includeTypes.has('DEADLINE');
  const includeTasks = includeTypes.has('TASK');
  const includeCompleted = Boolean(params.includeCompleted);
  const courtFilterId = params.courtId;

  const hearingInclude = {
    proceeding: {
      select: {
        id: true,
        courtId: true,
        circuit: true,
        instance: true,
        numberText: true,
        yearLabel: true,
        court: { select: { id: true, name: true } },
        matter: {
          select: {
            id: true,
            fileCode: true,
            title: true,
            paperLocation: { select: { name: true } },
            parties: {
              where: { role: 'CLIENT' as const, party: { archivedAt: null } },
              select: { party: { select: { name: true } } },
              orderBy: [{ isPrimaryContact: 'desc' as const }, { createdAt: 'asc' as const }, { id: 'asc' as const }],
            },
          },
        },
      },
    },
  };

  const { hearingProceedingWhere, deadlineBaseWhere, taskBaseAnd } = agendaVisibility(courtFilterId);

  const deadlineInclude = {
    matter: {
      select: {
        fileCode: true,
        title: true,
        paperLocation: { select: { name: true } },
        parties: {
          where: { role: 'CLIENT' as const, party: { archivedAt: null } },
          select: { party: { select: { name: true } } },
          orderBy: [{ isPrimaryContact: 'desc' as const }, { createdAt: 'asc' as const }, { id: 'asc' as const }],
        },
      },
    },
    proceeding: {
      select: {
        id: true,
        courtId: true,
        numberText: true,
        yearLabel: true,
        court: { select: { id: true, name: true } },
      },
    },
  };

  const bucketTake = AGENDA_BUCKET_LIMIT + 1;

  const [
    availableCourts,
    inWindowHearingsRaw,
    pastUnrecordedHearingsRaw,
    inWindowDeadlinesRaw,
    overdueBucketDeadlinesRaw,
    draftBucketDeadlinesRaw,
    inWindowTasksRaw,
    overdueBucketTasksRaw,
    undatedBucketTasksRaw,
  ] = await Promise.all([
    prisma.court.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: 500,
    }),
    includeHearings
      ? prisma.hearing.findMany({
          where: {
            status: includeCompleted ? { in: ['SCHEDULED', 'COMPLETED'] } : 'SCHEDULED',
            hearingDate:
              view === 'list'
                ? { gte: rangeStartUtc }
                : { gte: rangeStartUtc, lte: rangeEndUtc },
            proceeding: hearingProceedingWhere,
          },
          include: hearingInclude,
          orderBy: [{ hearingDate: 'asc' }, { hearingTime: 'asc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeHearings && view === 'list'
      ? prisma.hearing.findMany({
          where: {
            status: 'SCHEDULED',
            hearingDate: { lt: cairoTodayUtc },
            proceeding: hearingProceedingWhere,
          },
          include: hearingInclude,
          orderBy: [{ hearingDate: 'asc' }, { hearingTime: 'asc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeDeadlines
      ? prisma.deadline.findMany({
          where: {
            ...deadlineBaseWhere,
            status: includeCompleted ? { in: ['CONFIRMED', 'COMPLETED'] } : 'CONFIRMED',
            dueDate:
              view === 'list'
                ? { gte: rangeStartUtc }
                : { gte: rangeStartUtc, lte: rangeEndUtc },
          },
          include: deadlineInclude,
          orderBy: [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeDeadlines
      ? prisma.deadline.findMany({
          where: {
            ...deadlineBaseWhere,
            status: 'CONFIRMED',
            dueDate: { lt: cairoTodayUtc },
          },
          include: deadlineInclude,
          orderBy: [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeDeadlines
      ? prisma.deadline.findMany({
          where: {
            ...deadlineBaseWhere,
            status: 'DRAFT',
            ...(view === 'today' || view === 'list'
              ? {}
              : {
                  OR: [
                    { dueDate: null },
                    { dueDate: { lte: rangeEndUtc } },
                  ],
                }),
          },
          include: deadlineInclude,
          orderBy: [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeTasks
      ? prisma.task.findMany({
          where: {
            status: includeCompleted ? { in: ['OPEN', 'IN_PROGRESS', 'DONE'] } : { in: ['OPEN', 'IN_PROGRESS'] },
            dueDate:
              view === 'list'
                ? { gte: rangeStartUtc }
                : { gte: rangeStartUtc, lte: rangeEndUtc },
            AND: taskBaseAnd,
          },
          include: agendaTaskIncludeConfig,
          orderBy: [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeTasks
      ? prisma.task.findMany({
          where: {
            status: { in: ['OPEN', 'IN_PROGRESS'] },
            dueDate: { lt: cairoTodayUtc },
            AND: taskBaseAnd,
          },
          include: agendaTaskIncludeConfig,
          orderBy: [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
    includeTasks
      ? prisma.task.findMany({
          where: {
            status: { in: ['OPEN', 'IN_PROGRESS'] },
            dueDate: null,
            AND: taskBaseAnd,
          },
          include: agendaTaskIncludeConfig,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          take: bucketTake,
        })
      : Promise.resolve([]),
  ]);

  const truncated =
    inWindowHearingsRaw.length > AGENDA_BUCKET_LIMIT ||
    pastUnrecordedHearingsRaw.length > AGENDA_BUCKET_LIMIT ||
    inWindowDeadlinesRaw.length > AGENDA_BUCKET_LIMIT ||
    overdueBucketDeadlinesRaw.length > AGENDA_BUCKET_LIMIT ||
    draftBucketDeadlinesRaw.length > AGENDA_BUCKET_LIMIT ||
    inWindowTasksRaw.length > AGENDA_BUCKET_LIMIT ||
    overdueBucketTasksRaw.length > AGENDA_BUCKET_LIMIT ||
    undatedBucketTasksRaw.length > AGENDA_BUCKET_LIMIT;

  const inWindowHearings = inWindowHearingsRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const pastUnrecordedHearings = pastUnrecordedHearingsRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const inWindowDeadlines = inWindowDeadlinesRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const overdueBucketDeadlines = overdueBucketDeadlinesRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const draftBucketDeadlines = draftBucketDeadlinesRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const inWindowTasks = inWindowTasksRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const overdueBucketTasks = overdueBucketTasksRaw.slice(0, AGENDA_BUCKET_LIMIT);
  const undatedBucketTasks = undatedBucketTasksRaw.slice(0, AGENDA_BUCKET_LIMIT);

  const rawHearings = Array.from(
    new Map([...pastUnrecordedHearings, ...inWindowHearings].map((h) => [h.id, h])).values()
  );
  const rawDeadlines = Array.from(
    new Map(
      [...overdueBucketDeadlines, ...inWindowDeadlines, ...draftBucketDeadlines].map((d) => [d.id, d])
    ).values()
  );
  const rawTasks = Array.from(
    new Map(
      [...overdueBucketTasks, ...inWindowTasks, ...undatedBucketTasks].map((t) => [t.id, t])
    ).values()
  );

  const mapHearing = (h: (typeof rawHearings)[number]): AgendaHearingItemDTO => {
    const hearingDate = formatUtcDateToIsoDate(h.hearingDate)!;
    return {
      itemType: 'HEARING',
      id: h.id,
      matterId: h.proceeding.matter.id,
      matterFileCode: h.proceeding.matter.fileCode,
      matterTitle: h.proceeding.matter.title,
      clientNames: h.proceeding.matter.parties.map((p) => p.party.name),
      paperLocationName: h.proceeding.matter.paperLocation?.name ?? null,
      proceedingId: h.proceeding.id,
      proceedingLabel: buildProceedingLabel(h.proceeding)!,
      docketLabel: buildDocketLabel(h.proceeding),
      proceedingInstance: h.proceeding.instance,
      courtId: h.proceeding.court.id,
      courtName: h.proceeding.court.name,
      circuit: h.proceeding.circuit ?? null,
      hearingDate,
      hearingTime: h.hearingTime ?? null,
      timeLabel: formatTimeOrUnspecified(h.hearingTime),
      courtHall: h.courtHall ?? null,
      purpose: h.purpose ?? null,
      rollNumber: h.rollNumber ?? null,
      status: h.status,
      isOverdue: h.status === 'SCHEDULED' && isCairoDateOverdue(hearingDate, cairoToday),
      version: h.version,
    };
  };
  const hearings = rawHearings.map(mapHearing);

  hearings.sort((a, b) =>
    compareAgendaDatedItems(a.hearingDate, a.hearingTime, a.id, b.hearingDate, b.hearingTime, b.id)
  );

  const timedHearings = hearings.filter((h) => Boolean(h.hearingTime));
  const untimedHearings = hearings.filter((h) => !h.hearingTime);
  const windowHearings = view === 'list' ? hearings.filter((h) => h.hearingDate >= rangeStart) : hearings;
  const overflow = inWindowHearingsRaw.length > AGENDA_BUCKET_LIMIT;
  let sameDayCourtConflicts = buildCourtConflictWarnings(windowHearings);
  let conflictDaysTotal: number | undefined;
  if (overflow && !courtFilterId) {
    const days = await conflictDays(actor, rangeStartUtc, view === 'list' ? undefined : rangeEndUtc);
    conflictDaysTotal = days[0]?.days ?? 0;
    sameDayCourtConflicts = days.map(({ day, courts, total, times }) => {
      const date = formatUtcDateToIsoDate(day)!;
      const courtNames = Object.values(courts);
      const hearingIds = windowHearings.filter(h => h.hearingDate === date && h.status === 'SCHEDULED').map(h => h.id);
      return {
        date, courtNames, courtIds: Object.keys(courts), hearingIds,
        message: `جلسات أمام أكثر من محكمة في نفس اليوم: ${courtNames.join('، ')}.`,
        fullDay: hearingIds.length < total ? { total, simultaneousTimes: times } : undefined,
      };
    });
  }

  // A past-only preview does not prove that the rest of the day is empty.
  let nextOutsidePreview: AgendaHearingItemDTO | undefined;
  if (overflow && view === 'today') {
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: CAIRO_TIMEZONE, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    }).format(now);
    if (!timedHearings.some(h => h.status === 'SCHEDULED' && h.hearingTime! >= clock)) {
      const next = await prisma.hearing.findFirst({
        where: { proceeding: hearingProceedingWhere, status: 'SCHEDULED', hearingDate: cairoTodayUtc, hearingTime: { gte: clock } },
        orderBy: [{ hearingTime: 'asc' }, { id: 'asc' }],
        include: hearingInclude,
      });
      if (next) nextOutsidePreview = mapHearing(next);
    }
  }

  // Pending reminder counts for deadlines
  const pendingCountMap = new Map<string, number>();
  if (rawDeadlines.length > 0) {
    const counts = await prisma.jobRun.groupBy({
      by: ['sourceId'],
      where: {
        jobType: 'REMINDER_DELIVERY',
        sourceType: 'Deadline',
        sourceId: { in: rawDeadlines.map((d) => d.id) },
        status: 'PENDING',
      },
      _count: { _all: true },
    });
    for (const c of counts) {
      pendingCountMap.set(c.sourceId, c._count._all);
    }
  }

  const confirmedDeadlines: AgendaDeadlineItemDTO[] = [];
  const draftDeadlines: AgendaDeadlineItemDTO[] = [];
  const overdueDeadlines: AgendaDeadlineItemDTO[] = [];

  for (const d of rawDeadlines) {
    const dueDate = formatUtcDateToIsoDate(d.dueDate);
    const completedDate = formatUtcDateToIsoDate(d.completedDate);
    const isOverdue = d.status === 'CONFIRMED' && isCairoDateOverdue(dueDate, cairoToday);
    const item: AgendaDeadlineItemDTO = {
      itemType: 'DEADLINE',
      id: d.id,
      matterId: d.matterId,
      matterFileCode: d.matter.fileCode,
      matterTitle: d.matter.title,
      clientNames: d.matter.parties.map((p) => p.party.name),
      paperLocationName: d.matter.paperLocation?.name ?? null,
      proceedingId: d.proceedingId ?? null,
      proceedingLabel: buildProceedingLabel(d.proceeding),
      courtId: d.proceeding?.court?.id ?? d.proceeding?.courtId ?? null,
      courtName: d.proceeding?.court?.name ?? null,
      title: d.title,
      dueDate,
      dueTime: d.dueTime ?? null,
      timeLabel: formatTimeOrUnspecified(d.dueTime),
      source: d.source ?? null,
      basisNotes: d.basisNotes ?? null,
      sourceDocumentId: canReadDocuments ? (d.sourceDocumentId ?? null) : null,
      status: d.status,
      isOverdue,
      needsReview: d.status === 'DRAFT',
      confirmedAt: d.confirmedAt ? d.confirmedAt.toISOString() : null,
      confirmedById: d.confirmedById ?? null,
      confirmedByName: d.confirmedByName ?? null,
      reviewedByName: d.confirmedByName ?? null,
      dateChangeReason: d.dateChangeReason ?? null,
      completionDescription: d.completionDescription ?? null,
      completedDate,
      completedAt: d.completedAt ? d.completedAt.toISOString() : null,
      completedById: d.completedById ?? null,
      cancellationReason: d.cancellationReason ?? null,
      cancelledAt: d.cancelledAt ? d.cancelledAt.toISOString() : null,
      pendingReminderCount: pendingCountMap.get(d.id) ?? 0,
      version: d.version,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };

    if (d.status === 'DRAFT') {
      if (
        view === 'today' ||
        view === 'list' ||
        dueDate === null ||
        dueDate <= rangeEnd
      ) {
        draftDeadlines.push(item);
      }
      continue;
    }

    if (isOverdue) {
      overdueDeadlines.push(item);
    }

    if (dueDate) {
      const inWindow =
        view === 'list' ? dueDate >= rangeStart : dueDate >= rangeStart && dueDate <= rangeEnd;
      if (inWindow) {
        confirmedDeadlines.push(item);
      }
    }
  }

  const datedTasks: AgendaTaskItemDTO[] = [];
  const overdueTasks: AgendaTaskItemDTO[] = [];
  const undatedTasks: AgendaTaskItemDTO[] = [];

  for (const t of rawTasks) {
    const base = mapTaskToItemDTO(t, cairoToday);
    const item: AgendaTaskItemDTO = {
      ...base,
      itemType: 'TASK',
      clientNames: t.matter?.parties?.map((p) => p.party.name) ?? [],
      paperLocationName: t.matter?.paperLocation?.name ?? null,
    };

    if (item.dueDate === null) {
      if (item.status === 'OPEN' || item.status === 'IN_PROGRESS') {
        undatedTasks.push(item);
      }
      continue;
    }

    if (item.isOverdue) {
      overdueTasks.push(item);
    }

    const inWindow =
      view === 'list'
        ? item.dueDate >= rangeStart
        : item.dueDate >= rangeStart && item.dueDate <= rangeEnd;
    if (inWindow) {
      datedTasks.push(item);
    }
  }

  confirmedDeadlines.sort((a, b) =>
    compareAgendaDatedItems(a.dueDate, a.dueTime, a.id, b.dueDate, b.dueTime, b.id)
  );
  datedTasks.sort((a, b) =>
    compareAgendaDatedItems(a.dueDate, a.dueTime, a.id, b.dueDate, b.dueTime, b.id)
  );

  let effectiveRangeEnd = rangeEnd;
  if (view === 'list') {
    for (const h of hearings) {
      if (h.hearingDate > effectiveRangeEnd) effectiveRangeEnd = h.hearingDate;
    }
    for (const d of confirmedDeadlines) {
      if (d.dueDate && d.dueDate > effectiveRangeEnd) effectiveRangeEnd = d.dueDate;
    }
    for (const t of datedTasks) {
      if (t.dueDate && t.dueDate > effectiveRangeEnd) effectiveRangeEnd = t.dueDate;
    }
  }

  const courtMap = new Map(availableCourts.map((c) => [c.id, c]));
  for (const h of hearings) {
    if (h.courtId && h.courtName && !courtMap.has(h.courtId)) {
      courtMap.set(h.courtId, { id: h.courtId, name: h.courtName });
    }
  }
  const mergedAvailableCourts = Array.from(courtMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name, 'ar')
  );

  const dailyOverflow = truncated && !includeCompleted && !courtFilterId && (view === 'day' || view === 'today')
    ? await countDailyOverflow(rangeStartUtc, {
        hearings: inWindowHearingsRaw.length > AGENDA_BUCKET_LIMIT,
        deadlines: view === 'today' && (overdueBucketDeadlinesRaw.length > AGENDA_BUCKET_LIMIT || inWindowDeadlinesRaw.length > AGENDA_BUCKET_LIMIT),
        tasks: view === 'today' && (overdueBucketTasksRaw.length > AGENDA_BUCKET_LIMIT || inWindowTasksRaw.length > AGENDA_BUCKET_LIMIT),
        undated: view === 'today' && undatedBucketTasksRaw.length > AGENDA_BUCKET_LIMIT,
      })
    : undefined;

  return {
    view,
    anchorDate,
    cairoToday,
    rangeStart,
    rangeEnd: effectiveRangeEnd,
    hearings,
    timedHearings,
    untimedHearings,
    confirmedDeadlines,
    draftDeadlines,
    overdueDeadlines,
    datedTasks,
    overdueTasks,
    undatedTasks,
    sameDayCourtConflicts,
    conflictDaysTotal,
    nextOutsidePreview,
    availableCourts: mergedAvailableCourts,
    truncated,
    dailyOverflow,
  };
}

export async function getTodayOverview(
  actor: Actor,
  opts?: { now?: Date }
): Promise<TodayOverviewDTO> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);
  const cairoTodayUtc = parseCalendarDateToUtcDate(cairoToday)!;
  const weekRange = getCairoWeekRange(cairoToday);
  const weekStartUtc = parseCalendarDateToUtcDate(weekRange.startDate)!;
  const weekEndUtc = parseCalendarDateToUtcDate(weekRange.endDate)!;

  // Batch in 2 waves so concurrent queries stay within the 10-connection pool.
  const agenda = await listAgenda(actor, { view: 'today', anchorDate: cairoToday }, { now });

  const [
    hearingsCount,
    confirmedDeadlinesCount,
    tasksCount,
    draftDeadlinesCount,
    overdueDeadlinesCount,
  ] = await Promise.all([
    prisma.hearing.count({
      where: {
        status: 'SCHEDULED',
        hearingDate: { gte: weekStartUtc, lte: weekEndUtc },
        proceeding: {
          archivedAt: null,
          matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        },
      },
    }),
    prisma.deadline.count({
      where: {
        status: 'CONFIRMED',
        dueDate: { gte: weekStartUtc, lte: weekEndUtc },
        matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
      },
    }),
    prisma.task.count({
      where: {
        status: { in: ['OPEN', 'IN_PROGRESS'] },
        dueDate: { gte: weekStartUtc, lte: weekEndUtc },
        AND: [
          {
            OR: [
              { matterId: null },
              { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } },
            ],
          },
          { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
          { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
          {
            OR: [
              { deadlineId: null },
              { deadline: { proceedingId: null } },
              { deadline: { proceeding: { archivedAt: null } } },
            ],
          },
        ],
      },
    }),
    prisma.deadline.count({
      where: {
        status: 'DRAFT',
        matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
      },
    }),
    prisma.deadline.count({
      where: {
        status: 'CONFIRMED',
        dueDate: { lt: cairoTodayUtc },
        matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
      },
    }),
  ]);

  const [
    overdueTasksCount,
    unrecordedPastHearingsCount,
    unreadRemindersCount,
    failedRemindersCount,
    workerHeartbeat,
  ] = await Promise.all([
    prisma.task.count({
      where: {
        status: { in: ['OPEN', 'IN_PROGRESS'] },
        dueDate: { lt: cairoTodayUtc },
        AND: [
          {
            OR: [
              { matterId: null },
              { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } },
            ],
          },
          { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
          { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
          {
            OR: [
              { deadlineId: null },
              { deadline: { proceedingId: null } },
              { deadline: { proceeding: { archivedAt: null } } },
            ],
          },
        ],
      },
    }),
    prisma.hearing.count({
      where: {
        status: 'SCHEDULED',
        hearingDate: { lt: cairoTodayUtc },
        proceeding: {
          archivedAt: null,
          matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        },
      },
    }),
    prisma.reminderDelivery.count({
      where: {
        recipientUserId: actor.id,
        status: 'SENT',
        readAt: null,
      },
    }),
    prisma.jobRun.count({
      where: {
        jobType: 'REMINDER_DELIVERY',
        status: 'FAILED',
      },
    }),
    prisma.workerHeartbeat.findUnique({
      where: { id: 'reminder-worker' },
    }),
  ]);

  const sameDayCourtConflictsCount = agenda.sameDayCourtConflicts.length;
  const workerHealth = computeWorkerHealth(workerHeartbeat, failedRemindersCount, now);

  const notes: string[] = [];
  const alertItems: TodayOperatingAlertItemDTO[] = [];
  if (unrecordedPastHearingsCount > 0) {
    const message = `يوجد ${unrecordedPastHearingsCount} جلسة قضائية سابقة بحالة مجدولة لم تُسجل نتيجتها بعد.`;
    notes.push(message);
    alertItems.push({
      key: 'past-hearings',
      kind: 'PAST_HEARINGS_UNRECORDED',
      message,
      count: unrecordedPastHearingsCount,
      href: '/agenda',
      severity: 'warning',
    });
  }
  const draftDeadlinesMessage = formatDraftDeadlinesAlert(draftDeadlinesCount);
  if (draftDeadlinesMessage) {
    notes.push(draftDeadlinesMessage);
    alertItems.push({
      key: 'draft-deadlines',
      kind: 'DRAFT_DEADLINES',
      message: draftDeadlinesMessage,
      count: draftDeadlinesCount,
      href: '#today-deadlines-review-section',
      severity: 'warning',
    });
  }
  const overdueDeadlinesMessage = formatOverdueConfirmedDeadlinesAlert(overdueDeadlinesCount);
  if (overdueDeadlinesMessage) {
    notes.push(overdueDeadlinesMessage);
    alertItems.push({
      key: 'overdue-deadlines',
      kind: 'OVERDUE_DEADLINES',
      message: overdueDeadlinesMessage,
      count: overdueDeadlinesCount,
      href: '#today-deadlines-upcoming-section',
      severity: 'danger',
    });
  }
  const overdueTasksMessage = formatOverdueTasksAlert(overdueTasksCount);
  if (overdueTasksMessage) {
    notes.push(overdueTasksMessage);
    alertItems.push({
      key: 'overdue-tasks',
      kind: 'OVERDUE_TASKS',
      message: overdueTasksMessage,
      count: overdueTasksCount,
      href: '#today-overdue-tasks-section',
      severity: 'warning',
    });
  }
  if (sameDayCourtConflictsCount > 0) {
    const message = 'جلسات أمام أكثر من محكمة اليوم.';
    notes.push(message);
    alertItems.push({
      key: 'court-conflicts',
      kind: 'CONFLICT',
      message,
      count: sameDayCourtConflictsCount,
      href: '#today-hearings-section',
      severity: 'warning',
    });
  }
  if (failedRemindersCount > 0) {
    const message = `تنبيه تشغيل: يوجد ${failedRemindersCount} مهمة تذكير متعثرة في صندوق التنبيهات.`;
    notes.push(message);
    alertItems.push({
      key: 'failed-reminders',
      kind: 'FAILED_REMINDERS',
      message,
      count: failedRemindersCount,
      href: '/inbox',
      severity: 'danger',
    });
  }
  if (unreadRemindersCount > 0) {
    const message = `يوجد ${unreadRemindersCount} تنبيه غير مقروء في صندوق التنبيهات.`;
    notes.push(message);
    alertItems.push({
      key: 'unread-reminders',
      kind: 'UNREAD_REMINDERS',
      message,
      count: unreadRemindersCount,
      href: '/inbox',
      severity: 'info',
    });
  }

  let workerStatusNote: string;
  if (workerHealth.status === 'RESTORE_MODE') {
    workerStatusNote = 'وضع الاستعادة مفعّل. التذكيرات متوقفة لحين المراجعة اليدوية.';
  } else if (workerHealth.status === 'FAILED') {
    workerStatusNote = 'تعثّر إرسال التذكيرات. راجع الأجندة وافتح صندوق التنبيهات لمتابعة التفاصيل.';
  } else if (workerHealth.status === 'HEALTHY') {
    workerStatusNote = 'التذكيرات تعمل داخل التطبيق فقط عند فتحه وتوافر الاتصال.';
  } else if (workerHealth.status === 'STALE') {
    workerStatusNote = 'تحديث التذكيرات متأخر. راجع الأجندة وصندوق التنبيهات.';
  } else {
    workerStatusNote = 'التذكيرات لم تبدأ بعد. راجع الأجندة للتأكد من مواعيدك.';
  }

  return {
    cairoToday,
    cairoTodayFormatted: formatCairoDateArabic(cairoToday),
    generatedAtIso: now.toISOString(),
    agenda,
    operatingAlerts: {
      draftDeadlinesCount,
      overdueDeadlinesCount,
      overdueTasksCount,
      sameDayCourtConflictsCount,
      unreadRemindersCount,
      failedRemindersCount,
      workerStatus: workerHealth.status,
      notes,
      alertItems,
      workerStatusNote,
    },
    weeklySummary: {
      startDate: weekRange.startDate,
      endDate: weekRange.endDate,
      hearingsCount,
      confirmedDeadlinesCount,
      tasksCount,
    },
  };
}

export async function listSelectableMatters(
  actor: Actor,
  options?: { matterId?: string; q?: string; page?: number; limit?: number }
): Promise<SelectableMatterOptionDTO[]> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  const usesPagedPicker =
    options?.q !== undefined || options?.page !== undefined || options?.limit !== undefined;

  let items: SelectableMatterOptionDTO[];
  if (usesPagedPicker) {
    const limit = Math.min(options?.limit ?? MAX_PICKER_LIMIT, MAX_PICKER_LIMIT);
    const pageRes = await listPickerProductivityMatters(actor, {
      ...(options?.q !== undefined ? { q: options.q } : {}),
      ...(options?.page !== undefined ? { page: options.page } : {}),
      limit,
    });
    items = [...pageRes.items];
  } else {
    const matters = await prisma.matter.findMany({
      where: {
        trashedAt: null,
        archivedAt: null,
        status: { not: 'ARCHIVED' },
      },
      select: {
        id: true,
        fileCode: true,
        title: true,
        status: true,
        proceedings: {
          where: { trashedAt: null, archivedAt: null },
          select: {
            id: true,
            courtId: true,
            numberText: true,
            yearLabel: true,
            court: { select: { name: true } },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { fileCode: 'asc' }, { id: 'asc' }],
      take: 200,
    });

    items = matters.map((m) => ({
      id: m.id,
      fileCode: m.fileCode,
      title: m.title,
      status: m.status,
      proceedings: m.proceedings.map((p) => ({
        id: p.id,
        label: buildProceedingLabel(p)!,
        courtId: p.courtId,
        courtName: p.court.name,
      })),
    }));
  }

  if (options?.matterId && !items.some((m) => m.id === options.matterId)) {
    const resolved = await resolvePickerProductivityMatter(actor, options.matterId);
    if (resolved.item) {
      items.unshift(resolved.item);
    }
  }
  return items;
}
