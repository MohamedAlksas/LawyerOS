import { Prisma } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { getEnv, isWorkerDispatchDisabled, redactErrorMessage } from '@/lib/env';
import { recordAuditEvent } from '@/lib/audit';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  resolveConcurrentIdempotency,
  runWithIdempotencyRetry,
} from '@/lib/idempotency';
import {
  computeCairoReminderInstant,
  formatCairoDateArabic,
  formatTimeOrUnspecified,
  formatUtcDateToIsoDate,
  getCairoTodayDateString,
  isCairoDateOverdue,
  parseCalendarDateToUtcDate,
} from '@/lib/cairo-date';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor, Permission } from '@/modules/identity/types';
import { assertWritesAllowed, assertWritesAllowedInTx } from '@/modules/operations/backup-gate';
import {
  enqueueMissingSourceReminderJobsBatch,
  ensureDefaultReminderRules,
  listEnabledRulesForEventType,
  selectNextScheduledReminderRule,
} from './reminder-outbox';
import {
  ConcurrencyConflictError,
  FailedReminderJobDTO,
  INBOX_DELIVERY_LIMITS_NOTICE,
  InboxItemDTO,
  InboxOverviewDTO,
  ListInboxParams,
  MarkReminderReadInput,
  NotFoundError,
  ReminderRuleDTO,
  ReminderValidationError,
  RetryFailedReminderJobInput,
  RetryReminderJobResultDTO,
  UnauthorizedError,
  UnsupportedTransitionError,
  UpdateReminderRuleInput,
  WorkerHealthDTO,
  WorkerHealthState,
  listInboxSchema,
  markReminderReadSchema,
  retryFailedReminderJobSchema,
  updateReminderRuleSchema,
} from './reminder-types';

const prisma = new Proxy({} as ReturnType<typeof getPrismaClient>, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

function getStaleHeartbeatMs(): number {
  const pollMs = getEnv().WORKER_POLL_INTERVAL_MS ?? 60_000;
  return Math.max(5 * 60_000, pollMs * 3);
}
const MISSED_DELIVERY_GRACE_MS = 5 * 60_000;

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
      const key = issue.path.map((segment) => String(segment)).join('.') || 'input';
      fieldErrors[key] = issue.message;
    }
    throw new ReminderValidationError(fallbackMessage, fieldErrors);
  }
  return parsed.data;
}

function normalizeReminderTime(raw: string): string {
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new ReminderValidationError('صيغة وقت التذكير غير صالحة (HH:mm).', {
      reminderTime: 'صيغة الوقت يجب أن تكون HH:mm',
    });
  }
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new ReminderValidationError('قيمة وقت التذكير خارج النطاق المسموح (00:00 إلى 23:59).', {
      reminderTime: 'قيمة الوقت خارج النطاق المسموح',
    });
  }
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function mapRuleToDTO(rule: {
  id: string;
  eventType: ReminderRuleDTO['eventType'];
  dayOffset: number;
  reminderTime: string;
  channel: ReminderRuleDTO['channel'];
  enabled: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}): ReminderRuleDTO {
  return {
    id: rule.id,
    eventType: rule.eventType,
    dayOffset: rule.dayOffset,
    reminderTime: rule.reminderTime,
    channel: rule.channel,
    enabled: rule.enabled,
    version: rule.version,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  };
}

interface SourceSummary {
  matterId: string | null;
  matterFileCode: string | null;
  matterTitle: string | null;
  eventDate: string | null;
  eventTime: string | null;
  status: string | null;
  isActive: boolean;
  label: string;
  targetHref: string | null;
}

async function loadSourceSummaries(
  sources: Array<{ sourceType: string; sourceId: string }>,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<Map<string, SourceSummary>> {
  const hearingIds: string[] = [];
  const deadlineIds: string[] = [];
  const taskIds: string[] = [];

  for (const s of sources) {
    if (s.sourceType === 'Hearing') hearingIds.push(s.sourceId);
    else if (s.sourceType === 'Deadline') deadlineIds.push(s.sourceId);
    else if (s.sourceType === 'Task') taskIds.push(s.sourceId);
  }

  const hearings =
    hearingIds.length > 0
      ? await db.hearing.findMany({
          where: { id: { in: Array.from(new Set(hearingIds)) } },
          select: {
            id: true,
            hearingDate: true,
            hearingTime: true,
            status: true,
            proceeding: {
              select: {
                archivedAt: true,
                court: { select: { name: true } },
                matter: { select: { id: true, fileCode: true, title: true, status: true, archivedAt: true } },
              },
            },
          },
        })
      : [];

  const deadlines =
    deadlineIds.length > 0
      ? await db.deadline.findMany({
          where: { id: { in: Array.from(new Set(deadlineIds)) } },
          select: {
            id: true,
            title: true,
            dueDate: true,
            dueTime: true,
            status: true,
            matter: { select: { id: true, fileCode: true, title: true, status: true, archivedAt: true } },
            proceeding: { select: { archivedAt: true } },
          },
        })
      : [];

  const tasks =
    taskIds.length > 0
      ? await db.task.findMany({
          where: { id: { in: Array.from(new Set(taskIds)) } },
          select: {
            id: true,
            title: true,
            dueDate: true,
            dueTime: true,
            status: true,
            matter: { select: { id: true, fileCode: true, title: true, status: true, archivedAt: true } },
            proceeding: { select: { archivedAt: true } },
            deadline: { select: { proceeding: { select: { archivedAt: true } } } },
            hearing: { select: { proceeding: { select: { archivedAt: true } } } },
          },
        })
      : [];

  const map = new Map<string, SourceSummary>();

  for (const h of hearings) {
    const matter = h.proceeding.matter;
    const isParentArchived =
      h.proceeding.archivedAt !== null ||
      matter.archivedAt !== null ||
      matter.status === 'ARCHIVED';
    map.set(`Hearing:${h.id}`, {
      matterId: matter.id,
      matterFileCode: matter.fileCode,
      matterTitle: matter.title,
      eventDate: formatUtcDateToIsoDate(h.hearingDate),
      eventTime: h.hearingTime ?? null,
      status: h.status,
      isActive: !isParentArchived && h.status === 'SCHEDULED',
      label: `جلسة قضائية — ${h.proceeding.court.name}`,
      targetHref: `/hearings/${h.id}`,
    });
  }

  for (const d of deadlines) {
    const isParentArchived =
      d.matter.archivedAt !== null ||
      d.matter.status === 'ARCHIVED' ||
      (d.proceeding !== null && d.proceeding.archivedAt !== null);
    map.set(`Deadline:${d.id}`, {
      matterId: d.matter.id,
      matterFileCode: d.matter.fileCode,
      matterTitle: d.matter.title,
      eventDate: formatUtcDateToIsoDate(d.dueDate),
      eventTime: d.dueTime ?? null,
      status: d.status,
      isActive: !isParentArchived && d.status === 'CONFIRMED',
      label: `موعد قانوني — ${d.title}`,
      targetHref: d.status === 'DRAFT' ? `/deadlines?review=${d.id}` : '/deadlines',
    });
  }

  for (const t of tasks) {
    const isParentArchived =
      (t.matter !== null && (t.matter.archivedAt !== null || t.matter.status === 'ARCHIVED')) ||
      (t.proceeding !== null && t.proceeding.archivedAt !== null) ||
      (t.deadline?.proceeding !== null && t.deadline?.proceeding !== undefined && t.deadline.proceeding.archivedAt !== null) ||
      (t.hearing?.proceeding !== null && t.hearing?.proceeding !== undefined && t.hearing.proceeding.archivedAt !== null);
    map.set(`Task:${t.id}`, {
      matterId: t.matter?.id ?? null,
      matterFileCode: t.matter?.fileCode ?? null,
      matterTitle: t.matter?.title ?? null,
      eventDate: formatUtcDateToIsoDate(t.dueDate),
      eventTime: t.dueTime ?? null,
      status: t.status,
      isActive: !isParentArchived && (t.status === 'OPEN' || t.status === 'IN_PROGRESS'),
      label: `مهمة إجرائية — ${t.title}`,
      targetHref: '/tasks',
    });
  }

  return map;
}

function enrichDeliveryRow(
  delivery: {
    id: string;
    sourceType: string;
    sourceId: string;
    sourceVersion: number;
    ruleKey: string;
    scheduledAt: Date;
    deliveredAt: Date | null;
    readAt: Date | null;
    status: InboxItemDTO['status'];
    title: string;
    body: string;
    matterId: string | null;
    jobRunId: string | null;
    jobRun?: { createdAt: Date } | null;
    matter?: { fileCode: string; title: string } | null;
  },
  summary: SourceSummary | undefined,
  cairoToday: string
): InboxItemDTO {
  const eventDate = summary?.eventDate ?? null;
  const eventTime = summary?.eventTime ?? null;
  const isOverdue = Boolean(summary?.isActive && isCairoDateOverdue(eventDate, cairoToday));
  const effectiveScheduledMs = Math.max(
    delivery.scheduledAt.getTime(),
    delivery.jobRun?.createdAt?.getTime() ?? 0
  );
  const isMissed =
    isOverdue ||
    Boolean(
      summary?.isActive &&
        delivery.deliveredAt &&
        delivery.deliveredAt.getTime() - effectiveScheduledMs > MISSED_DELIVERY_GRACE_MS
    );

  return {
    id: delivery.id,
    sourceType: delivery.sourceType,
    sourceId: delivery.sourceId,
    sourceVersion: delivery.sourceVersion,
    ruleKey: delivery.ruleKey,
    scheduledAt: delivery.scheduledAt.toISOString(),
    deliveredAt: delivery.deliveredAt ? delivery.deliveredAt.toISOString() : null,
    readAt: delivery.readAt ? delivery.readAt.toISOString() : null,
    isRead: delivery.readAt !== null,
    status: delivery.status,
    title: delivery.title,
    body: delivery.body,
    matterId: delivery.matterId ?? summary?.matterId ?? null,
    matterFileCode: delivery.matter?.fileCode ?? summary?.matterFileCode ?? null,
    matterTitle: delivery.matter?.title ?? summary?.matterTitle ?? null,
    eventDate,
    eventTime,
    timeLabel: formatTimeOrUnspecified(eventTime),
    isOverdue,
    isMissed,
    sourceStatus: summary?.status ?? null,
    targetHref: summary?.targetHref ?? null,
    jobRunId: delivery.jobRunId ?? null,
  };
}

export function computeWorkerHealth(
  heartbeat: {
    workerId: string;
    lastPollAt: Date;
    lastSuccessAt: Date | null;
    lastErrorAt: Date | null;
    lastError: string | null;
    restoreMode: boolean;
  } | null,
  failedCount: number,
  now: Date
): WorkerHealthDTO {
  const isStale = Boolean(
    heartbeat && now.getTime() - heartbeat.lastPollAt.getTime() > getStaleHeartbeatMs()
  );
  const restoreMode =
    isWorkerDispatchDisabled() || (Boolean(heartbeat?.restoreMode) && !isStale);
  const hasNewerError = Boolean(
    heartbeat?.lastErrorAt &&
      (!heartbeat.lastSuccessAt || heartbeat.lastErrorAt.getTime() > heartbeat.lastSuccessAt.getTime())
  );

  let status: WorkerHealthState;
  if (restoreMode) {
    status = 'RESTORE_MODE';
  } else if (failedCount > 0 || hasNewerError) {
    status = 'FAILED';
  } else if (!heartbeat) {
    status = 'NOT_STARTED';
  } else if (isStale) {
    status = 'STALE';
  } else {
    status = 'HEALTHY';
  }

  return {
    status,
    workerId: heartbeat?.workerId ?? null,
    lastPollAt: heartbeat?.lastPollAt ? heartbeat.lastPollAt.toISOString() : null,
    lastSuccessAt: heartbeat?.lastSuccessAt ? heartbeat.lastSuccessAt.toISOString() : null,
    lastErrorAt: heartbeat?.lastErrorAt ? heartbeat.lastErrorAt.toISOString() : null,
    lastError: heartbeat?.lastError ? redactErrorMessage(heartbeat.lastError) : null,
    restoreMode,
    lastRefreshedAt: now.toISOString(),
  };
}

export async function listInbox(
  actor: Actor,
  rawParams: ListInboxParams = {},
  opts?: { now?: Date }
): Promise<InboxOverviewDTO> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  const params = parseOrThrow(listInboxSchema, rawParams, 'معاملات عرض صندوق التنبيهات غير صالحة.');
  const now = opts?.now ?? new Date();
  const cairoToday = getCairoTodayDateString(now);

  const [
    unreadDeliveries,
    overdueCountRows,
    failedJobRows,
    heartbeat,
    initialRules,
    unreadCount,
    failedCount,
  ] = await Promise.all([
      prisma.reminderDelivery.findMany({
        where: {
          recipientUserId: actor.id,
          status: 'SENT',
          readAt: null,
        },
        include: {
          matter: { select: { fileCode: true, title: true } },
          jobRun: { select: { createdAt: true } },
        },
        orderBy: [{ deliveredAt: 'desc' }, { scheduledAt: 'desc' }, { id: 'asc' }],
        take: params.limit,
      }),
      prisma.$queryRaw<Array<{ overdue_count: number }>>`
        SELECT COUNT(*)::int AS overdue_count
        FROM "reminder_delivery" rd
        LEFT JOIN "job_run" jr
          ON jr."id" = rd."job_run_id"
        LEFT JOIN "hearing" h
          ON rd."source_type" = 'Hearing'
          AND h."id" = rd."source_id"
        LEFT JOIN "proceeding" hp
          ON hp."id" = h."proceeding_id"
        LEFT JOIN "matter" hm
          ON hm."id" = hp."matterId"
        LEFT JOIN "deadline" d
          ON rd."source_type" = 'Deadline'
          AND d."id" = rd."source_id"
        LEFT JOIN "matter" dm
          ON dm."id" = d."matter_id"
        LEFT JOIN "proceeding" dp
          ON dp."id" = d."proceeding_id"
        LEFT JOIN "task" t
          ON rd."source_type" = 'Task'
          AND t."id" = rd."source_id"
        LEFT JOIN "matter" tm
          ON tm."id" = t."matter_id"
        LEFT JOIN "proceeding" tp
          ON tp."id" = t."proceeding_id"
        LEFT JOIN "deadline" td
          ON td."id" = t."deadline_id"
        LEFT JOIN "proceeding" tdp
          ON tdp."id" = td."proceeding_id"
        LEFT JOIN "hearing" th
          ON th."id" = t."hearing_id"
        LEFT JOIN "proceeding" thp
          ON thp."id" = th."proceeding_id"
        WHERE rd."recipient_user_id" = ${actor.id}
          AND rd."status" = 'SENT'::"ReminderDeliveryStatus"
          ${params.unreadOnly ? Prisma.sql`AND rd."read_at" IS NULL` : Prisma.empty}
          AND (
            (
              rd."source_type" = 'Hearing'
              AND h."status" = 'SCHEDULED'::"HearingStatus"
              AND hp."archivedAt" IS NULL
              AND hm."archivedAt" IS NULL
              AND hm."status" <> 'ARCHIVED'::"MatterStatus"
              AND (
                h."hearing_date" < ${cairoToday}::date
                OR (
                  rd."delivered_at" IS NOT NULL
                  AND rd."delivered_at" > GREATEST(rd."scheduled_at", COALESCE(jr."created_at", rd."scheduled_at")) + (${MISSED_DELIVERY_GRACE_MS} * INTERVAL '1 millisecond')
                )
              )
            )
            OR (
              rd."source_type" = 'Deadline'
              AND d."status" = 'CONFIRMED'::"DeadlineStatus"
              AND dm."archivedAt" IS NULL
              AND dm."status" <> 'ARCHIVED'::"MatterStatus"
              AND (d."proceeding_id" IS NULL OR (dp."id" IS NOT NULL AND dp."archivedAt" IS NULL))
              AND (
                (d."due_date" IS NOT NULL AND d."due_date" < ${cairoToday}::date)
                OR (
                  rd."delivered_at" IS NOT NULL
                  AND rd."delivered_at" > GREATEST(rd."scheduled_at", COALESCE(jr."created_at", rd."scheduled_at")) + (${MISSED_DELIVERY_GRACE_MS} * INTERVAL '1 millisecond')
                )
              )
            )
            OR (
              rd."source_type" = 'Task'
              AND t."status" IN ('OPEN'::"TaskStatus", 'IN_PROGRESS'::"TaskStatus")
              AND (
                t."matter_id" IS NULL
                OR (tm."id" IS NOT NULL AND tm."archivedAt" IS NULL AND tm."status" <> 'ARCHIVED'::"MatterStatus")
              )
              AND (t."proceeding_id" IS NULL OR (tp."id" IS NOT NULL AND tp."archivedAt" IS NULL))
              AND (
                t."deadline_id" IS NULL
                OR td."proceeding_id" IS NULL
                OR (tdp."id" IS NOT NULL AND tdp."archivedAt" IS NULL)
              )
              AND (
                t."hearing_id" IS NULL
                OR th."proceeding_id" IS NULL
                OR (thp."id" IS NOT NULL AND thp."archivedAt" IS NULL)
              )
              AND (
                (t."due_date" IS NOT NULL AND t."due_date" < ${cairoToday}::date)
                OR (
                  rd."delivered_at" IS NOT NULL
                  AND rd."delivered_at" > GREATEST(rd."scheduled_at", COALESCE(jr."created_at", rd."scheduled_at")) + (${MISSED_DELIVERY_GRACE_MS} * INTERVAL '1 millisecond')
                )
              )
            )
          )
      `,
      prisma.jobRun.findMany({
        where: {
          jobType: 'REMINDER_DELIVERY',
          status: 'FAILED',
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: 50,
      }),
      prisma.workerHeartbeat.findUnique({
        where: { id: 'reminder-worker' },
      }),
      prisma.reminderRule.findMany({
        orderBy: [{ eventType: 'asc' }, { dayOffset: 'desc' }],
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
    ]);

  let rules = initialRules;
  if (new Set(rules.map((r) => r.eventType)).size < 3) {
    await prisma.$transaction((tx) => ensureDefaultReminderRules(tx));
    rules = await prisma.reminderRule.findMany({
      orderBy: [{ eventType: 'asc' }, { dayOffset: 'desc' }],
    });
  }

  const remainingCapacity = Math.max(0, params.limit - unreadDeliveries.length);
  const readDeliveries =
    params.unreadOnly || remainingCapacity === 0
      ? []
      : await prisma.reminderDelivery.findMany({
          where: {
            recipientUserId: actor.id,
            status: 'SENT',
            readAt: { not: null },
          },
          include: {
            matter: { select: { fileCode: true, title: true } },
            jobRun: { select: { createdAt: true } },
          },
          orderBy: [{ deliveredAt: 'desc' }, { scheduledAt: 'desc' }, { id: 'asc' }],
          take: remainingCapacity,
        });
  const deliveries = [...unreadDeliveries, ...readDeliveries];

  const summaries = await loadSourceSummaries([
    ...deliveries.map((d) => ({ sourceType: d.sourceType, sourceId: d.sourceId })),
    ...failedJobRows.map((j) => ({ sourceType: j.sourceType, sourceId: j.sourceId })),
  ]);

  const items = deliveries
    .map((d) => enrichDeliveryRow(d, summaries.get(`${d.sourceType}:${d.sourceId}`), cairoToday))
    .sort((a, b) => {
      if (a.isRead !== b.isRead) return a.isRead ? 1 : -1;
      const aTime = a.deliveredAt ?? a.scheduledAt;
      const bTime = b.deliveredAt ?? b.scheduledAt;
      return bTime.localeCompare(aTime);
    });

  const failedJobs: FailedReminderJobDTO[] = failedJobRows.map((job) => {
    const summary = summaries.get(`${job.sourceType}:${job.sourceId}`);
    const fallbackLabel =
      job.sourceType === 'Hearing'
        ? 'تذكير جلسة قضائية'
        : job.sourceType === 'Deadline'
          ? 'تذكير موعد قانوني'
          : 'تذكير مهمة إجرائية';
    return {
      id: job.id,
      sourceType: job.sourceType,
      sourceId: job.sourceId,
      sourceVersion: job.sourceVersion,
      scheduledAt: job.scheduledAt.toISOString(),
      attemptCount: job.attemptCount,
      maxAttempts: job.maxAttempts,
      lastError: redactErrorMessage(job.lastError ?? 'تعذر تسليم التذكير.'),
      completedAt: job.completedAt ? job.completedAt.toISOString() : null,
      updatedAt: job.updatedAt.toISOString(),
      sourceLabel: summary?.label ?? fallbackLabel,
      matterId: summary?.matterId ?? null,
      matterFileCode: summary?.matterFileCode ?? null,
      targetHref: summary?.targetHref ?? null,
    };
  });

  const overdueCount = overdueCountRows[0]?.overdue_count ?? 0;

  return {
    cairoToday,
    cairoTodayFormatted: formatCairoDateArabic(cairoToday),
    items,
    failedJobs,
    rules: rules.map(mapRuleToDTO),
    unreadCount,
    failedCount,
    overdueCount,
    workerHealth: computeWorkerHealth(heartbeat, failedCount, now),
    deliveryLimitsNotice: INBOX_DELIVERY_LIMITS_NOTICE,
  };
}

export async function markReminderRead(
  actor: Actor,
  rawInput: MarkReminderReadInput,
  opts?: { now?: Date }
): Promise<InboxItemDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');

  const input = parseOrThrow(markReminderReadSchema, rawInput, 'بيانات تأشير التنبيه غير صالحة.');
  const now = opts?.now ?? new Date();
  await assertWritesAllowed(prisma, { now });
  const cairoToday = getCairoTodayDateString(now);

  const performMarkRead = async (tx: Prisma.TransactionClient): Promise<InboxItemDTO> => {
    const [locked] = await tx.$queryRaw<
      Array<{
        id: string;
        recipient_user_id: string;
        status: InboxItemDTO['status'];
        read_at: Date | null;
        source_type: string;
        source_id: string;
      }>
    >`
      SELECT "id", "recipient_user_id", "status", "read_at", "source_type", "source_id"
      FROM "reminder_delivery"
      WHERE "id" = ${input.deliveryId}
      FOR UPDATE
    `;

    if (!locked || locked.recipient_user_id !== actor.id) {
      throw new NotFoundError('التنبيه المطلوب غير موجود.');
    }

    if (locked.status !== 'SENT') {
      throw new UnsupportedTransitionError('لا يمكن تأشير التنبيه كمقروء في حالته الحالية.');
    }

    if (locked.read_at === null) {
      // Only marks readAt on ReminderDelivery; status remains SENT and linked Task/Deadline is untouched.
      await tx.reminderDelivery.update({
        where: { id: locked.id },
        data: { readAt: now },
      });

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'MARK_REMINDER_READ',
        entityType: 'ReminderDelivery',
        entityId: locked.id,
        changedFields: {
          sourceType: locked.source_type,
          sourceId: locked.source_id,
          readAt: now.toISOString(),
        },
      });
    }

    const updated = await tx.reminderDelivery.findUniqueOrThrow({
      where: { id: locked.id },
      include: {
        matter: { select: { fileCode: true, title: true } },
        jobRun: { select: { createdAt: true } },
      },
    });
    const summaries = await loadSourceSummaries(
      [{ sourceType: updated.sourceType, sourceId: updated.sourceId }],
      tx
    );
    return enrichDeliveryRow(
      updated,
      summaries.get(`${updated.sourceType}:${updated.sourceId}`),
      cairoToday
    );
  };

  if (!input.idempotencyKey) {
    return prisma.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      return performMarkRead(tx);
    });
  }

  const params = {
    actorId: actor.id,
    commandType: 'markReminderRead',
    key: input.idempotencyKey,
    payload: { deliveryId: input.deliveryId },
  };

  const execute = () =>
    prisma.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      const claim = await claimIdempotencyKey(tx, params);
      if (claim.isReplay) {
        const updated = await tx.reminderDelivery.findUnique({
          where: { id: input.deliveryId },
          include: {
            matter: { select: { fileCode: true, title: true } },
            jobRun: { select: { createdAt: true } },
          },
        });
        if (!updated) throw new NotFoundError('التنبيه المطلوب غير موجود.');
        const summaries = await loadSourceSummaries(
          [{ sourceType: updated.sourceType, sourceId: updated.sourceId }],
          tx
        );
        return enrichDeliveryRow(
          updated,
          summaries.get(`${updated.sourceType}:${updated.sourceId}`),
          cairoToday
        );
      }
      const dto = await performMarkRead(tx);
      await completeIdempotencyKey(tx, {
        ...params,
        resultType: 'ReminderRead',
        resultId: dto.id,
        // Store only redacted metadata; reconstruct full DTO from live tables on replay.
        resultPayload: { id: dto.id, readAt: dto.readAt } as Prisma.InputJsonValue,
      });
      return dto;
    });

  return runWithIdempotencyRetry(execute, async () => {
    const claim = await resolveConcurrentIdempotency(prisma, params);
    if (!claim?.resultId) return { resolved: false };
    const value = await prisma.$transaction(async (tx) => {
      const updated = await tx.reminderDelivery.findUnique({
        where: { id: claim.resultId! },
        include: {
          matter: { select: { fileCode: true, title: true } },
          jobRun: { select: { createdAt: true } },
        },
      });
      if (!updated) throw new NotFoundError('التنبيه المطلوب غير موجود.');
      const summaries = await loadSourceSummaries(
        [{ sourceType: updated.sourceType, sourceId: updated.sourceId }],
        tx
      );
      return enrichDeliveryRow(
        updated,
        summaries.get(`${updated.sourceType}:${updated.sourceId}`),
        cairoToday
      );
    });
    return { resolved: true, value };
  });
}

export function selectRetryScheduleForFailedJob(
  eventDateYmd: string,
  remainingRules: Array<{ id: string; dayOffset: number; reminderTime: string }>,
  options: {
    now: Date;
    jobScheduledAt: Date;
    jobCreatedAt: Date;
    hasSentDeliveries: boolean;
  }
): { scheduledAt: Date; availableAt: Date } {
  const { now, jobScheduledAt, jobCreatedAt, hasSentDeliveries } = options;
  if (remainingRules.length === 0) {
    return { scheduledAt: jobScheduledAt, availableAt: now };
  }
  const rulesWithInstants = remainingRules
    .map((rule) => ({
      rule,
      instant: computeCairoReminderInstant(eventDateYmd, rule.dayOffset, rule.reminderTime),
    }))
    .sort((a, b) => a.instant.getTime() - b.instant.getTime());

  const rawDue = rulesWithInstants.filter(
    (entry) =>
      entry.instant.getTime() <= now.getTime() &&
      (entry.instant.getTime() >= jobScheduledAt.getTime() ||
        entry.instant.getTime() >= jobCreatedAt.getTime())
  );
  if (rawDue.length > 0) {
    return { scheduledAt: rawDue[0]!.instant, availableAt: now };
  }

  const future = rulesWithInstants.filter((entry) => entry.instant.getTime() > now.getTime());
  if (future.length === 0 && !hasSentDeliveries) {
    return {
      scheduledAt: rulesWithInstants[rulesWithInstants.length - 1]!.instant,
      availableAt: now,
    };
  }
  if (future.length > 0) {
    return { scheduledAt: future[0]!.instant, availableAt: future[0]!.instant };
  }
  return { scheduledAt: jobScheduledAt, availableAt: now };
}

export function selectRescheduledRuleForPendingJob(
  eventDateYmd: string,
  remainingRules: Array<{ id: string; dayOffset: number; reminderTime: string }>,
  options: {
    jobCreatedAt: Date;
    jobScheduledAt: Date;
    hasSentDeliveries: boolean;
    cairoToday?: string;
  }
) {
  const { jobCreatedAt, jobScheduledAt, hasSentDeliveries, cairoToday } = options;
  const next = selectNextScheduledReminderRule(eventDateYmd, remainingRules, jobCreatedAt, {
    allowElapsedFallback: false,
  });
  if (next) return next;
  const effectiveToday = cairoToday ?? getCairoTodayDateString(jobCreatedAt);
  if (
    remainingRules.length > 0 &&
    !hasSentDeliveries &&
    (jobScheduledAt.getTime() < jobCreatedAt.getTime() || eventDateYmd >= effectiveToday)
  ) {
    return selectNextScheduledReminderRule(eventDateYmd, remainingRules, jobCreatedAt, {
      allowElapsedFallback: true,
    });
  }
  return null;
}

export async function retryFailedReminderJob(
  actor: Actor,
  rawInput: RetryFailedReminderJobInput,
  opts?: { now?: Date }
): Promise<RetryReminderJobResultDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');

  const input = parseOrThrow(
    retryFailedReminderJobSchema,
    rawInput,
    'بيانات إعادة تشغيل مهمة التذكير غير صالحة.'
  );
  const now = opts?.now ?? new Date();
  await assertWritesAllowed(prisma, { now });
  const params = {
    actorId: actor.id,
    commandType: 'retryFailedReminderJob',
    key: input.idempotencyKey,
    payload: { jobRunId: input.jobRunId },
  };

  const execute = () =>
    prisma.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      const claim = await claimIdempotencyKey(tx, params);
      if (claim.isReplay && claim.resultPayload) {
        return claim.resultPayload as RetryReminderJobResultDTO;
      }

      // Pre-read sourceType unlocked so we can lock reminder_rule (FOR SHARE) before job_run (FOR UPDATE)
      const preJob = await tx.jobRun.findUnique({
        where: { id: input.jobRunId },
        select: { jobType: true, sourceType: true },
      });
      if (!preJob || preJob.jobType !== 'REMINDER_DELIVERY') {
        throw new NotFoundError('مهمة التذكير المطلوبة غير موجودة.');
      }
      const preEventType: ReminderRuleDTO['eventType'] | null =
        preJob.sourceType === 'Hearing'
          ? 'HEARING'
          : preJob.sourceType === 'Deadline'
            ? 'DEADLINE'
            : preJob.sourceType === 'Task'
              ? 'TASK'
              : null;
      const lockedEnabledRules = preEventType
        ? await listEnabledRulesForEventType(tx, preEventType)
        : [];

      const [locked] = await tx.$queryRaw<
        Array<{
          id: string;
          status: string;
          source_type: string;
          source_id: string;
          source_version: number;
          scheduled_at: Date;
          created_at: Date;
        }>
      >`
        SELECT "id", "status", "source_type", "source_id", "source_version", "scheduled_at", "created_at"
        FROM "job_run"
        WHERE "id" = ${input.jobRunId}
          AND "job_type" = 'REMINDER_DELIVERY'
        FOR UPDATE
      `;

      if (!locked) {
        throw new NotFoundError('مهمة التذكير المطلوبة غير موجودة.');
      }
      if (locked.status !== 'FAILED') {
        throw new UnsupportedTransitionError(
          'لا يمكن إعادة تشغيل إلا مهام التذكير التي وصلت إلى حالة الفشل النهائي.'
        );
      }

      const cancelStaleJob = async (
        reason: 'ACTIVE_SIBLING_EXISTS' | 'NO_REMAINING_RULES'
      ): Promise<RetryReminderJobResultDTO> => {
        const cancelled = await tx.jobRun.update({
          where: { id: locked.id },
          data: {
            status: 'CANCELLED',
            completedAt: now,
            leaseUntil: null,
            lockedBy: null,
          },
          select: { id: true, status: true, attemptCount: true },
        });
        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'CANCEL_STALE_FAILED_REMINDER_JOB',
          entityType: 'JobRun',
          entityId: locked.id,
          changedFields: {
            previousStatus: 'FAILED',
            newStatus: 'CANCELLED',
            reason,
          },
        });
        const result: RetryReminderJobResultDTO = {
          id: cancelled.id,
          status: cancelled.status,
          attemptCount: cancelled.attemptCount,
          availableAt: now.toISOString(),
        };
        await completeIdempotencyKey(tx, {
          ...params,
          resultType: 'ReminderJobRetry',
          resultId: cancelled.id,
          resultPayload: result,
        });
        return result;
      };

      const activeSibling = await tx.jobRun.findFirst({
        where: {
          jobType: 'REMINDER_DELIVERY',
          sourceType: locked.source_type,
          sourceId: locked.source_id,
          sourceVersion: locked.source_version,
          status: { in: ['PENDING', 'RUNNING'] },
          id: { not: locked.id },
        },
        select: { id: true },
      });
      if (activeSibling) {
        return cancelStaleJob('ACTIVE_SIBLING_EXISTS');
      }

      let nextScheduledAt = locked.scheduled_at;
      let nextAvailableAt = now;
      const retryEventType: ReminderRuleDTO['eventType'] | null =
        locked.source_type === 'Hearing'
          ? 'HEARING'
          : locked.source_type === 'Deadline'
            ? 'DEADLINE'
            : locked.source_type === 'Task'
              ? 'TASK'
              : null;
      if (retryEventType) {
        const summaries = await loadSourceSummaries(
          [{ sourceType: locked.source_type, sourceId: locked.source_id }],
          tx
        );
        const summary = summaries.get(`${locked.source_type}:${locked.source_id}`);
        if (!summary?.isActive || !summary.eventDate) {
          throw new UnsupportedTransitionError(
            'لا يمكن إعادة تشغيل التذكير لأن الحدث المرتبط لم يعد نشطاً أو بلا تاريخ.'
          );
        }
        const enabledRules =
          retryEventType === preEventType
            ? lockedEnabledRules
            : await listEnabledRulesForEventType(tx, retryEventType);
        const sentDeliveries = await tx.reminderDelivery.findMany({
          where: {
            sourceType: locked.source_type,
            sourceId: locked.source_id,
            sourceVersion: locked.source_version,
            status: 'SENT',
          },
          select: { ruleKey: true },
        });
        const sentKeys = new Set(sentDeliveries.map((d) => d.ruleKey));
        const remainingRules = enabledRules.filter((r) => !sentKeys.has(`offset_${r.dayOffset}`));
        if (remainingRules.length === 0) {
          return cancelStaleJob('NO_REMAINING_RULES');
        }
        const retrySchedule = selectRetryScheduleForFailedJob(summary.eventDate, remainingRules, {
          now,
          jobScheduledAt: locked.scheduled_at,
          jobCreatedAt: locked.created_at,
          hasSentDeliveries: sentKeys.size > 0,
        });
        nextScheduledAt = retrySchedule.scheduledAt;
        nextAvailableAt = retrySchedule.availableAt;
      }

      const updated = await tx.jobRun.update({
        where: { id: locked.id },
        data: {
          status: 'PENDING',
          attemptCount: 0,
          scheduledAt: nextScheduledAt,
          availableAt: nextAvailableAt,
          nextAttemptAt: nextAvailableAt,
          leaseUntil: null,
          lockedBy: null,
          completedAt: null,
          lastError: null,
        },
        select: {
          id: true,
          status: true,
          attemptCount: true,
          availableAt: true,
        },
      });

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'RETRY_REMINDER_JOB',
        entityType: 'JobRun',
        entityId: locked.id,
        changedFields: {
          previousStatus: 'FAILED',
          newStatus: 'PENDING',
          sourceType: locked.source_type,
          sourceId: locked.source_id,
        },
      });

      const result: RetryReminderJobResultDTO = {
        id: updated.id,
        status: updated.status,
        attemptCount: updated.attemptCount,
        availableAt: updated.availableAt.toISOString(),
      };

      await completeIdempotencyKey(tx, {
        ...params,
        resultType: 'ReminderJobRetry',
        resultId: updated.id,
        resultPayload: result,
      });

      return result;
    });

  return runWithIdempotencyRetry(execute, async () => {
    const claim = await resolveConcurrentIdempotency(prisma, params);
    if (!claim?.resultPayload) return { resolved: false };
    return { resolved: true, value: claim.resultPayload as RetryReminderJobResultDTO };
  });
}

export async function listReminderRules(actor: Actor): Promise<ReminderRuleDTO[]> {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let rules = await prisma.reminderRule.findMany({
    orderBy: [{ eventType: 'asc' }, { dayOffset: 'desc' }],
  });
  if (new Set(rules.map((r) => r.eventType)).size < 3) {
    await prisma.$transaction((tx) => ensureDefaultReminderRules(tx));
    rules = await prisma.reminderRule.findMany({
      orderBy: [{ eventType: 'asc' }, { dayOffset: 'desc' }],
    });
  }
  return rules.map(mapRuleToDTO);
}

const CHAINED_REMINDER_KEY_RE = /^reminder_.+_v\d+_r\d+(?:_(?:resched|chain)_.+)?$/;

function asJobPayload(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

async function loadActiveSourceEventDates(
  tx: Prisma.TransactionClient,
  sourceType: 'Hearing' | 'Deadline' | 'Task',
  sourceIds: string[]
): Promise<{
  byId: Map<string, { eventDateYmd: string; version: number }>;
  maxTaskJobVersionById: Map<string, number>;
}> {
  const byId = new Map<string, { eventDateYmd: string; version: number }>();
  const maxTaskJobVersionById = new Map<string, number>();
  if (sourceIds.length === 0) {
    return { byId, maxTaskJobVersionById };
  }

  if (sourceType === 'Hearing') {
    const hearings = await tx.hearing.findMany({
      where: {
        id: { in: sourceIds },
        status: 'SCHEDULED',
        proceeding: {
          archivedAt: null,
          matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        },
      },
      select: { id: true, hearingDate: true, version: true },
    });
    for (const h of hearings) {
      const ymd = formatUtcDateToIsoDate(h.hearingDate);
      if (ymd) byId.set(h.id, { eventDateYmd: ymd, version: h.version });
    }
    return { byId, maxTaskJobVersionById };
  }

  if (sourceType === 'Deadline') {
    const deadlines = await tx.deadline.findMany({
      where: {
        id: { in: sourceIds },
        status: 'CONFIRMED',
        dueDate: { not: null },
        matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
        OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
      },
      select: { id: true, dueDate: true, version: true },
    });
    for (const d of deadlines) {
      const ymd = formatUtcDateToIsoDate(d.dueDate);
      if (ymd) byId.set(d.id, { eventDateYmd: ymd, version: d.version });
    }
    return { byId, maxTaskJobVersionById };
  }

  const tasks = await tx.task.findMany({
    where: {
      id: { in: sourceIds },
      status: { in: ['OPEN', 'IN_PROGRESS'] },
      dueDate: { not: null },
      AND: [
        {
          OR: [
            { matterId: null },
            { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } },
          ],
        },
        { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
        {
          OR: [
            { hearingId: null },
            { hearing: { proceeding: { archivedAt: null } } },
          ],
        },
        {
          OR: [
            { deadlineId: null },
            { deadline: { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] } },
          ],
        },
      ],
    },
    select: { id: true, dueDate: true, version: true },
  });
  const maxTaskVersions = await tx.jobRun.groupBy({
    by: ['sourceId'],
    where: {
      jobType: 'REMINDER_DELIVERY',
      sourceType: 'Task',
      sourceId: { in: sourceIds },
    },
    _max: { sourceVersion: true },
  });
  for (const t of tasks) {
    const ymd = formatUtcDateToIsoDate(t.dueDate);
    if (ymd) byId.set(t.id, { eventDateYmd: ymd, version: t.version });
  }
  for (const row of maxTaskVersions) {
    if (row._max.sourceVersion !== null) {
      maxTaskJobVersionById.set(row.sourceId, row._max.sourceVersion);
    }
  }
  return { byId, maxTaskJobVersionById };
}

/**
 * Atomically updates a PENDING reminder job's schedule (and optional deduplicationKey),
 * clearing nextAttemptAt only while live attemptCount === 0 so concurrent retry backoffs
 * set by a worker after an unlocked read are never wiped out.
 */
async function updatePendingReminderJobSchedule(
  tx: Prisma.TransactionClient,
  jobId: string,
  scheduledAt: Date,
  deduplicationKey?: string,
  options?: { resetRetries?: boolean }
): Promise<number> {
  const baseData = {
    ...(deduplicationKey !== undefined ? { deduplicationKey } : {}),
    scheduledAt,
    availableAt: scheduledAt,
    ...(options?.resetRetries
      ? { attemptCount: 0, nextAttemptAt: null, lastError: null }
      : {}),
  };
  if (options?.resetRetries) {
    const resetResult = await tx.jobRun.updateMany({
      where: { id: jobId, status: 'PENDING' },
      data: baseData,
    });
    return resetResult.count;
  }
  const zeroAttemptResult = await tx.jobRun.updateMany({
    where: { id: jobId, status: 'PENDING', attemptCount: 0 },
    data: { ...baseData, nextAttemptAt: null },
  });
  if (zeroAttemptResult.count > 0) {
    return zeroAttemptResult.count;
  }
  const retriedResult = await tx.jobRun.updateMany({
    where: { id: jobId, status: 'PENDING', attemptCount: { not: 0 } },
    data: baseData,
  });
  return retriedResult.count;
}

/**
 * Recomputes scheduledAt/availableAt (and chained deduplication keys safely) for active PENDING
 * reminder jobs after a ReminderRule update so schedule shifts take effect without recreating jobs.
 */
async function reschedulePendingReminderJobs(
  tx: Prisma.TransactionClient,
  eventType: ReminderRuleDTO['eventType'],
  now: Date
): Promise<void> {
  const sourceType: 'Hearing' | 'Deadline' | 'Task' =
    eventType === 'HEARING' ? 'Hearing' : eventType === 'DEADLINE' ? 'Deadline' : 'Task';

  const enabledRules = await tx.reminderRule.findMany({
    where: {
      eventType,
      channel: 'IN_APP',
      enabled: true,
    },
    orderBy: [{ dayOffset: 'desc' }, { reminderTime: 'asc' }],
  });
  if (enabledRules.length === 0) {
    let cancelCursor: string | undefined;
    while (true) {
      const pendingRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "job_run"
        WHERE "job_type" = 'REMINDER_DELIVERY'::"JobType"
          AND "source_type" = ${sourceType}
          AND "status" IN ('PENDING'::"JobRunStatus", 'FAILED'::"JobRunStatus")
          ${cancelCursor ? Prisma.sql`AND "id" > ${cancelCursor}` : Prisma.empty}
        ORDER BY "id" ASC
        LIMIT 500
        FOR UPDATE
      `;
      if (pendingRows.length === 0) break;
      cancelCursor = pendingRows[pendingRows.length - 1]!.id;
      await tx.jobRun.updateMany({
        where: {
          id: { in: pendingRows.map((r) => r.id) },
          status: { in: ['PENDING', 'FAILED'] },
        },
        data: {
          status: 'CANCELLED',
          completedAt: now,
          leaseUntil: null,
          lockedBy: null,
        },
      });
      if (pendingRows.length < 500) break;
    }
    return;
  }

  let cursorId: string | undefined;
  while (true) {
    const lockedBatchIds = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "job_run"
      WHERE "job_type" = 'REMINDER_DELIVERY'::"JobType"
        AND "source_type" = ${sourceType}
        AND "status" = 'PENDING'::"JobRunStatus"
        ${cursorId ? Prisma.sql`AND "id" > ${cursorId}` : Prisma.empty}
      ORDER BY "id" ASC
      LIMIT 500
      FOR UPDATE
    `;
    if (lockedBatchIds.length === 0) break;
    const batchIds = lockedBatchIds.map((r) => r.id);
    cursorId = batchIds[batchIds.length - 1]!;
    const batch = await tx.jobRun.findMany({
      where: {
        id: { in: batchIds },
        status: 'PENDING',
      },
      orderBy: { id: 'asc' },
    });
    if (batch.length === 0) {
      if (lockedBatchIds.length < 500) break;
      continue;
    }

    const sourceIds = Array.from(new Set(batch.map((j) => j.sourceId)));
    const { byId: activeSources, maxTaskJobVersionById } = await loadActiveSourceEventDates(
      tx,
      sourceType,
      sourceIds
    );
    const existingDeliveries = await tx.reminderDelivery.findMany({
      where: {
        sourceType,
        sourceId: { in: sourceIds },
        channel: 'IN_APP',
        status: 'SENT',
      },
      select: {
        sourceId: true,
        sourceVersion: true,
        ruleKey: true,
      },
    });

    const deliveredRuleKeysBySourceVer = new Map<string, Set<string>>();
    for (const del of existingDeliveries) {
      const k = `${del.sourceId}:${del.sourceVersion}`;
      let set = deliveredRuleKeysBySourceVer.get(k);
      if (!set) {
        set = new Set<string>();
        deliveredRuleKeysBySourceVer.set(k, set);
      }
      set.add(del.ruleKey);
    }

    for (const job of batch) {
      const source = activeSources.get(job.sourceId);
      if (!source) continue;

      const payload = asJobPayload(job.payload);
      if (sourceType === 'Hearing') {
        if (source.version !== job.sourceVersion) continue;
        if (typeof payload.sourceVersion === 'number' && source.version !== payload.sourceVersion) {
          continue;
        }
        if (typeof payload.hearingDate === 'string' && payload.hearingDate !== source.eventDateYmd) {
          continue;
        }
      } else if (sourceType === 'Deadline') {
        if (source.version !== job.sourceVersion) continue;
        if (typeof payload.version === 'number' && source.version !== payload.version) continue;
        if (typeof payload.dueDate === 'string' && payload.dueDate !== source.eventDateYmd) continue;
      } else {
        const maxVer = maxTaskJobVersionById.get(job.sourceId);
        if (maxVer !== undefined && job.sourceVersion < maxVer) continue;
        if (typeof payload.dueDate === 'string' && payload.dueDate !== source.eventDateYmd) continue;
      }

      const deliveredKeys =
        deliveredRuleKeysBySourceVer.get(`${job.sourceId}:${job.sourceVersion}`) ?? new Set<string>();

      const remainingRules = enabledRules.filter((r) => !deliveredKeys.has(`offset_${r.dayOffset}`));
      const nextCandidate = selectRescheduledRuleForPendingJob(
        source.eventDateYmd,
        remainingRules,
        {
          jobCreatedAt: job.createdAt,
          jobScheduledAt: job.scheduledAt,
          hasSentDeliveries: deliveredKeys.size > 0,
          cairoToday: getCairoTodayDateString(now),
        }
      );
      if (!nextCandidate) {
        await tx.jobRun.updateMany({
          where: { id: job.id, status: 'PENDING' },
          data: {
            status: 'CANCELLED',
            completedAt: now,
            leaseUntil: null,
            lockedBy: null,
          },
        });
        continue;
      }

      const nextInstant = nextCandidate.instant;
      const isChained = CHAINED_REMINDER_KEY_RE.test(job.deduplicationKey);
      const nextChainedKey = isChained
        ? `reminder_${job.sourceType}_${job.sourceId}_v${job.sourceVersion}_r${nextCandidate.rule.dayOffset}`
        : job.deduplicationKey;

      if (isChained && nextChainedKey !== job.deduplicationKey) {
        const shouldResetRetries = nextInstant.getTime() > now.getTime();
        const collision = await tx.jobRun.findUnique({
          where: { deduplicationKey: nextChainedKey },
          select: { id: true, status: true },
        });
        let handled = false;
        if (!collision) {
          await tx.$executeRaw`SAVEPOINT sp_resched_dedup`;
          try {
            await updatePendingReminderJobSchedule(tx, job.id, nextInstant, nextChainedKey, {
              resetRetries: shouldResetRetries,
            });
            await tx.$executeRaw`RELEASE SAVEPOINT sp_resched_dedup`;
            handled = true;
          } catch (err) {
            if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
              throw err;
            }
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_resched_dedup`;
            await tx.$executeRaw`RELEASE SAVEPOINT sp_resched_dedup`;
          }
        } else if (collision.status === 'PENDING') {
          const lockedCollision = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "job_run"
            WHERE "id" = ${collision.id}
              AND "status" = 'PENDING'::"JobRunStatus"
            FOR UPDATE SKIP LOCKED
          `;
          if (lockedCollision.length === 1) {
            const updatedCollisionCount = await updatePendingReminderJobSchedule(
              tx,
              collision.id,
              nextInstant,
              undefined,
              { resetRetries: shouldResetRetries }
            );
            if (updatedCollisionCount === 1) {
              await tx.jobRun.updateMany({
                where: { id: job.id, status: 'PENDING' },
                data: {
                  status: 'CANCELLED',
                  completedAt: now,
                  leaseUntil: null,
                  lockedBy: null,
                },
              });
              handled = true;
            }
          }
        }
        if (!handled) {
          // Never leave a pulled-forward job holding a future rule's canonical deduplicationKey,
          // otherwise ReminderWorker will later see this job as SUCCEEDED on that key and skip the future rule.
          const fallbackKey = `${nextChainedKey}_resched_${job.id}`;
          if (fallbackKey !== job.deduplicationKey) {
            await updatePendingReminderJobSchedule(tx, job.id, nextInstant, fallbackKey, {
              resetRetries: shouldResetRetries,
            });
          } else if (
            job.scheduledAt.getTime() !== nextInstant.getTime() ||
            job.availableAt.getTime() !== nextInstant.getTime()
          ) {
            await updatePendingReminderJobSchedule(tx, job.id, nextInstant, undefined, {
              resetRetries: shouldResetRetries,
            });
          }
        }
        continue;
      }

      if (
        job.scheduledAt.getTime() !== nextInstant.getTime() ||
        job.availableAt.getTime() !== nextInstant.getTime()
      ) {
        await updatePendingReminderJobSchedule(tx, job.id, nextInstant);
      }
    }
  }
}

const LOCK_SHARE_CHUNK_SIZE = 200;

async function lockActiveMatterIdsForShare(
  tx: Prisma.TransactionClient,
  rawMatterIds: Array<string | null | undefined>
): Promise<Set<string>> {
  const ids = Array.from(new Set(rawMatterIds.filter((id): id is string => Boolean(id)))).sort(
    (a, b) => a.localeCompare(b)
  );
  if (ids.length === 0) return new Set<string>();
  const active = new Set<string>();
  for (let i = 0; i < ids.length; i += LOCK_SHARE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + LOCK_SHARE_CHUNK_SIZE);
    const rows = await tx.$queryRaw<
      Array<{ id: string; status: string; archivedAt: Date | null }>
    >`
      SELECT "id", "status", "archivedAt"
      FROM "matter"
      WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(chunk)})
      ORDER BY "id" ASC
      FOR SHARE
    `;
    for (const row of rows) {
      if (row.archivedAt === null && row.status !== 'ARCHIVED') {
        active.add(row.id);
      }
    }
  }
  return active;
}

async function lockActiveProceedingIdsForShare(
  tx: Prisma.TransactionClient,
  rawProceedingIds: Array<string | null | undefined>
): Promise<Map<string, string>> {
  const ids = Array.from(
    new Set(rawProceedingIds.filter((id): id is string => Boolean(id)))
  ).sort((a, b) => a.localeCompare(b));
  if (ids.length === 0) return new Map<string, string>();
  const active = new Map<string, string>();
  for (let i = 0; i < ids.length; i += LOCK_SHARE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + LOCK_SHARE_CHUNK_SIZE);
    const rows = await tx.$queryRaw<
      Array<{ id: string; matterId: string; archivedAt: Date | null }>
    >`
      SELECT "id", "matterId", "archivedAt"
      FROM "proceeding"
      WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(chunk)})
      ORDER BY "id" ASC
      FOR SHARE
    `;
    for (const row of rows) {
      if (row.archivedAt === null) {
        active.set(row.id, row.matterId);
      }
    }
  }
  return active;
}

export async function updateReminderRule(
  actor: Actor,
  rawInput: UpdateReminderRuleInput
): Promise<ReminderRuleDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');

  const input = parseOrThrow(
    updateReminderRuleSchema,
    rawInput,
    'بيانات تحديث سياسة التذكير غير صالحة.'
  );
  const normTime =
    input.reminderTime !== undefined ? normalizeReminderTime(input.reminderTime) : undefined;
  await assertWritesAllowed(prisma);

  const params = {
    actorId: actor.id,
    commandType: 'updateReminderRule',
    key: input.idempotencyKey,
    payload: {
      ruleId: input.ruleId,
      expectedVersion: input.expectedVersion,
      dayOffset: input.dayOffset,
      reminderTime: normTime,
      enabled: input.enabled,
    },
  };

  const execute = () =>
    prisma.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx);
      const claim = await claimIdempotencyKey(tx, params);
      if (claim.isReplay && claim.resultPayload) {
        return claim.resultPayload as ReminderRuleDTO;
      }

      const target = await tx.reminderRule.findUnique({
        where: { id: input.ruleId },
        select: { id: true, eventType: true, enabled: true, dayOffset: true, reminderTime: true },
      });

      if (!target) {
        throw new NotFoundError('سياسة التذكير المطلوبة غير موجودة.');
      }

      const BACKFILL_BATCH_SIZE = 200;
      const sourceType: 'Task' | 'Hearing' | 'Deadline' =
        target.eventType === 'TASK'
          ? 'Task'
          : target.eventType === 'HEARING'
            ? 'Hearing'
            : 'Deadline';

      const willBeEnabled = input.enabled ?? target.enabled;
      const enablingRule = input.enabled === true && !target.enabled;
      const dayOffsetChanged = input.dayOffset !== undefined && input.dayOffset !== target.dayOffset;
      const timeChanged = normTime !== undefined && normTime !== target.reminderTime;
      const shouldGatherBackfill =
        willBeEnabled && (enablingRule || dayOffsetChanged || timeChanged);

      // Gather ALL PENDING job_run sources for target.eventType (when rule is/stays enabled
      // or being toggled) PLUS backfill candidates, and lock matter -> proceeding -> source
      // FOR SHARE in deterministic ORDER BY "id" ASC BEFORE locking reminder_rule.
      const pendingJobSourceRows =
        target.enabled || willBeEnabled
          ? await tx.jobRun.findMany({
              where: {
                jobType: 'REMINDER_DELIVERY',
                sourceType,
                status: 'PENDING',
              },
              select: { sourceId: true },
              distinct: ['sourceId'],
            })
          : [];
      const pendingSourceIds = pendingJobSourceRows.map((r) => r.sourceId);

      const now = new Date();
      const cairoToday = getCairoTodayDateString(now);
      const todayUtc = parseCalendarDateToUtcDate(cairoToday)!;

      let activeMatterIds = new Set<string>();
      let activeProceedings = new Map<string, string>();
      type LockedTaskRow = {
        id: string;
        version: number;
        matter_id: string | null;
        proceeding_id: string | null;
        hearing_id: string | null;
        deadline_id: string | null;
        due_date: Date | null;
        due_time: string | null;
        status: string;
        created_by_id: string;
      };
      type LockedHearingRow = {
        id: string;
        version: number;
        proceeding_id: string;
        hearing_date: Date;
        hearing_time: string | null;
        status: string;
        created_by_id: string;
      };
      type LockedDeadlineRow = {
        id: string;
        version: number;
        matter_id: string;
        proceeding_id: string | null;
        due_date: Date | null;
        due_time: string | null;
        status: string;
        completed_at: Date | null;
        created_by_id: string;
        updated_by_id: string;
        confirmed_by_id: string | null;
      };
      const lockedTasksAll: LockedTaskRow[] = [];
      const lockedHearingsAll: LockedHearingRow[] = [];
      const lockedDeadlinesAll: LockedDeadlineRow[] = [];

      const taskCandidateMap = new Map<
        string,
        {
          id: string;
          matterId: string | null;
          proceedingId: string | null;
          hearingId: string | null;
          deadlineId: string | null;
          hearing: { proceedingId: string } | null;
          deadline: { proceedingId: string | null } | null;
        }
      >();
      if (target.eventType === 'TASK') {
        for (let i = 0; i < pendingSourceIds.length; i += BACKFILL_BATCH_SIZE) {
          const chunkIds = pendingSourceIds.slice(i, i + BACKFILL_BATCH_SIZE);
          const pendingTasks = await tx.task.findMany({
            where: { id: { in: chunkIds } },
            select: {
              id: true,
              matterId: true,
              proceedingId: true,
              hearingId: true,
              deadlineId: true,
              hearing: { select: { proceedingId: true } },
              deadline: { select: { proceedingId: true } },
            },
          });
          for (const t of pendingTasks) taskCandidateMap.set(t.id, t);
        }
        if (shouldGatherBackfill) {
          let cursorId: string | undefined;
          while (true) {
            const tasks = await tx.task.findMany({
              where: {
                ...(cursorId ? { id: { gt: cursorId } } : {}),
                status: { in: ['OPEN', 'IN_PROGRESS'] },
                dueDate: { gte: todayUtc },
                AND: [
                  {
                    OR: [
                      { matterId: null },
                      { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } },
                    ],
                  },
                  { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
                  {
                    OR: [
                      { hearingId: null },
                      { hearing: { proceeding: { archivedAt: null } } },
                    ],
                  },
                  {
                    OR: [
                      { deadlineId: null },
                      { deadline: { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] } },
                    ],
                  },
                ],
              },
              select: {
                id: true,
                matterId: true,
                proceedingId: true,
                hearingId: true,
                deadlineId: true,
                hearing: { select: { proceedingId: true } },
                deadline: { select: { proceedingId: true } },
              },
              orderBy: { id: 'asc' },
              take: BACKFILL_BATCH_SIZE,
            });
            if (tasks.length === 0) break;
            for (const t of tasks) taskCandidateMap.set(t.id, t);
            cursorId = tasks[tasks.length - 1]!.id;
            if (tasks.length < BACKFILL_BATCH_SIZE) break;
          }
        }
        const candidates = Array.from(taskCandidateMap.values()).sort((a, b) =>
          a.id.localeCompare(b.id)
        );
        if (candidates.length > 0) {
          activeMatterIds = await lockActiveMatterIdsForShare(
            tx,
            candidates.map((t) => t.matterId)
          );
          activeProceedings = await lockActiveProceedingIdsForShare(
            tx,
            candidates.flatMap((t) => [
              t.proceedingId,
              t.hearing?.proceedingId ?? null,
              t.deadline?.proceedingId ?? null,
            ])
          );
          for (let i = 0; i < candidates.length; i += BACKFILL_BATCH_SIZE) {
            const chunkIds = candidates.slice(i, i + BACKFILL_BATCH_SIZE).map((t) => t.id);
            const lockedTasks = await tx.$queryRaw<LockedTaskRow[]>`
              SELECT "id", "version", "matter_id", "proceeding_id", "hearing_id", "deadline_id", "due_date", "due_time", "status", "created_by_id"
              FROM "task"
              WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(chunkIds)})
              ORDER BY "id" ASC
              FOR SHARE
            `;
            lockedTasksAll.push(...lockedTasks);
          }
        }
      } else if (target.eventType === 'HEARING') {
        const candidateMap = new Map<
          string,
          { id: string; proceedingId: string; matterId: string }
        >();
        for (let i = 0; i < pendingSourceIds.length; i += BACKFILL_BATCH_SIZE) {
          const chunkIds = pendingSourceIds.slice(i, i + BACKFILL_BATCH_SIZE);
          const pendingHearings = await tx.hearing.findMany({
            where: { id: { in: chunkIds } },
            select: {
              id: true,
              proceedingId: true,
              proceeding: { select: { matterId: true } },
            },
          });
          for (const h of pendingHearings) {
            candidateMap.set(h.id, {
              id: h.id,
              proceedingId: h.proceedingId,
              matterId: h.proceeding.matterId,
            });
          }
        }
        if (shouldGatherBackfill) {
          let cursorId: string | undefined;
          while (true) {
            const hearings = await tx.hearing.findMany({
              where: {
                ...(cursorId ? { id: { gt: cursorId } } : {}),
                status: 'SCHEDULED',
                hearingDate: { gte: todayUtc },
                proceeding: {
                  archivedAt: null,
                  matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
                },
              },
              select: {
                id: true,
                proceedingId: true,
                proceeding: { select: { matterId: true } },
              },
              orderBy: { id: 'asc' },
              take: BACKFILL_BATCH_SIZE,
            });
            if (hearings.length === 0) break;
            for (const h of hearings) {
              candidateMap.set(h.id, {
                id: h.id,
                proceedingId: h.proceedingId,
                matterId: h.proceeding.matterId,
              });
            }
            cursorId = hearings[hearings.length - 1]!.id;
            if (hearings.length < BACKFILL_BATCH_SIZE) break;
          }
        }
        const candidates = Array.from(candidateMap.values()).sort((a, b) =>
          a.id.localeCompare(b.id)
        );
        if (candidates.length > 0) {
          activeMatterIds = await lockActiveMatterIdsForShare(
            tx,
            candidates.map((h) => h.matterId)
          );
          activeProceedings = await lockActiveProceedingIdsForShare(
            tx,
            candidates.map((h) => h.proceedingId)
          );
          for (let i = 0; i < candidates.length; i += BACKFILL_BATCH_SIZE) {
            const chunkIds = candidates.slice(i, i + BACKFILL_BATCH_SIZE).map((h) => h.id);
            const lockedHearings = await tx.$queryRaw<LockedHearingRow[]>`
              SELECT "id", "version", "proceeding_id", "hearing_date", "hearing_time", "status", "created_by_id"
              FROM "hearing"
              WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(chunkIds)})
              ORDER BY "id" ASC
              FOR SHARE
            `;
            lockedHearingsAll.push(...lockedHearings);
          }
        }
      } else {
        const candidateMap = new Map<
          string,
          { id: string; matterId: string; proceedingId: string | null }
        >();
        for (let i = 0; i < pendingSourceIds.length; i += BACKFILL_BATCH_SIZE) {
          const chunkIds = pendingSourceIds.slice(i, i + BACKFILL_BATCH_SIZE);
          const pendingDeadlines = await tx.deadline.findMany({
            where: { id: { in: chunkIds } },
            select: { id: true, matterId: true, proceedingId: true },
          });
          for (const d of pendingDeadlines) candidateMap.set(d.id, d);
        }
        if (shouldGatherBackfill) {
          let cursorId: string | undefined;
          while (true) {
            const deadlines = await tx.deadline.findMany({
              where: {
                ...(cursorId ? { id: { gt: cursorId } } : {}),
                status: 'CONFIRMED',
                completedAt: null,
                dueDate: { gte: todayUtc },
                matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
                OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
              },
              select: { id: true, matterId: true, proceedingId: true },
              orderBy: { id: 'asc' },
              take: BACKFILL_BATCH_SIZE,
            });
            if (deadlines.length === 0) break;
            for (const d of deadlines) candidateMap.set(d.id, d);
            cursorId = deadlines[deadlines.length - 1]!.id;
            if (deadlines.length < BACKFILL_BATCH_SIZE) break;
          }
        }
        const candidates = Array.from(candidateMap.values()).sort((a, b) =>
          a.id.localeCompare(b.id)
        );
        if (candidates.length > 0) {
          activeMatterIds = await lockActiveMatterIdsForShare(
            tx,
            candidates.map((d) => d.matterId)
          );
          activeProceedings = await lockActiveProceedingIdsForShare(
            tx,
            candidates.map((d) => d.proceedingId)
          );
          for (let i = 0; i < candidates.length; i += BACKFILL_BATCH_SIZE) {
            const chunkIds = candidates.slice(i, i + BACKFILL_BATCH_SIZE).map((d) => d.id);
            const lockedDeadlines = await tx.$queryRaw<LockedDeadlineRow[]>`
              SELECT "id", "version", "matter_id", "proceeding_id", "due_date", "due_time", "status", "completed_at", "created_by_id", "updated_by_id", "confirmed_by_id"
              FROM "deadline"
              WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(chunkIds)})
              ORDER BY "id" ASC
              FOR SHARE
            `;
            lockedDeadlinesAll.push(...lockedDeadlines);
          }
        }
      }

      const lockedRules = await tx.$queryRaw<
        Array<{
          id: string;
          event_type: ReminderRuleDTO['eventType'];
          day_offset: number;
          reminder_time: string;
          channel: ReminderRuleDTO['channel'];
          enabled: boolean;
          version: number;
        }>
      >`
        SELECT "id", "event_type", "day_offset", "reminder_time", "channel", "enabled", "version"
        FROM "reminder_rule"
        WHERE "event_type" = ${target.eventType}::"ReminderEventType"
        ORDER BY "id" ASC
        FOR NO KEY UPDATE
      `;

      const locked = lockedRules.find((r) => r.id === input.ruleId);

      if (!locked) {
        throw new NotFoundError('سياسة التذكير المطلوبة غير موجودة.');
      }

      if (shouldGatherBackfill) {
        const scannedSet = new Set(
          target.eventType === 'TASK'
            ? lockedTasksAll.map((r) => r.id)
            : target.eventType === 'HEARING'
              ? lockedHearingsAll.map((r) => r.id)
              : lockedDeadlinesAll.map((r) => r.id)
        );
        let foundMissedCandidate = false;
        let checkCursorId: string | undefined;
        while (!foundMissedCandidate) {
          const rows =
            target.eventType === 'TASK'
              ? await tx.task.findMany({
                  where: {
                    ...(checkCursorId ? { id: { gt: checkCursorId } } : {}),
                    status: { in: ['OPEN', 'IN_PROGRESS'] },
                    dueDate: { gte: todayUtc },
                    AND: [
                      { OR: [{ matterId: null }, { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }] },
                      { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
                      {
                        OR: [
                          { hearingId: null },
                          { hearing: { proceeding: { archivedAt: null } } },
                        ],
                      },
                      {
                        OR: [
                          { deadlineId: null },
                          { deadline: { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] } },
                        ],
                      },
                    ],
                  },
                  select: { id: true },
                  orderBy: { id: 'asc' },
                  take: BACKFILL_BATCH_SIZE,
                })
              : target.eventType === 'HEARING'
                ? await tx.hearing.findMany({
                    where: {
                      ...(checkCursorId ? { id: { gt: checkCursorId } } : {}),
                      status: 'SCHEDULED',
                      hearingDate: { gte: todayUtc },
                      proceeding: {
                        archivedAt: null,
                        matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
                      },
                    },
                    select: { id: true },
                    orderBy: { id: 'asc' },
                    take: BACKFILL_BATCH_SIZE,
                  })
                : await tx.deadline.findMany({
                    where: {
                      ...(checkCursorId ? { id: { gt: checkCursorId } } : {}),
                      status: 'CONFIRMED',
                      completedAt: null,
                      dueDate: { gte: todayUtc },
                      matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
                      OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }],
                    },
                    select: { id: true },
                    orderBy: { id: 'asc' },
                    take: BACKFILL_BATCH_SIZE,
                  });
          if (rows.length === 0) break;
          const missedIds = rows.map((r) => r.id).filter((id) => !scannedSet.has(id));
          if (missedIds.length > 0) {
            const activeJobRows = await tx.jobRun.findMany({
              where: {
                jobType: 'REMINDER_DELIVERY',
                sourceType,
                sourceId: { in: missedIds },
                status: { in: ['PENDING', 'RUNNING'] },
              },
              select: { sourceId: true },
            });
            const activeJobIds = new Set(activeJobRows.map((j) => j.sourceId));
            if (missedIds.some((id) => !activeJobIds.has(id))) {
              foundMissedCandidate = true;
              break;
            }
          }
          checkCursorId = rows[rows.length - 1]!.id;
          if (rows.length < BACKFILL_BATCH_SIZE) break;
        }
        if (foundMissedCandidate) {
          throw new ConcurrencyConflictError(
            'تمت إضافة موعد أو جلسة متزامنة أثناء تحديث سياسة التذكير. يرجى إعادة المحاولة.'
          );
        }
      }

      if (locked.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError(
          'تم تعديل سياسة التذكير بواسطة مستخدم آخر. يرجى التحديث والمحاولة مجدداً.'
        );
      }

      const nextDayOffset = input.dayOffset ?? locked.day_offset;
      const nextTime = normTime ?? locked.reminder_time;
      const nextEnabled = input.enabled ?? locked.enabled;

      if (nextDayOffset !== locked.day_offset) {
        const duplicate = await tx.reminderRule.findFirst({
          where: {
            id: { not: locked.id },
            eventType: locked.event_type,
            dayOffset: nextDayOffset,
            channel: locked.channel,
          },
          select: { id: true },
        });
        if (duplicate) {
          throw new ReminderValidationError(
            'توجد سياسة تذكير أخرى بنفس عدد الأيام المسبق لهذا النوع من المواعيد.',
            { dayOffset: 'عدد الأيام مكرر لهذا النوع' }
          );
        }
      }

      const nextVersion = locked.version + 1;
      const updated = await tx.reminderRule.updateMany({
        where: { id: locked.id, version: input.expectedVersion },
        data: {
          dayOffset: nextDayOffset,
          reminderTime: nextTime,
          enabled: nextEnabled,
          version: nextVersion,
        },
      });
      if (updated.count !== 1) {
        throw new ConcurrencyConflictError();
      }

      const pendingBackfillItems: Array<{
        sourceId: string;
        sourceVersion: number;
        eventDateYmd: string;
        deduplicationKey: string;
        payload: Prisma.InputJsonValue;
      }> = [];

      if (
        nextEnabled &&
        (!locked.enabled || nextDayOffset !== locked.day_offset || nextTime !== locked.reminder_time)
      ) {
        if (locked.event_type === 'TASK') {
          for (const task of lockedTasksAll) {
            if (task.status !== 'OPEN' && task.status !== 'IN_PROGRESS') continue;
            const dueDateStr = formatUtcDateToIsoDate(task.due_date);
            if (!dueDateStr || dueDateStr < cairoToday) continue;
            if (task.matter_id !== null && !activeMatterIds.has(task.matter_id)) continue;
            if (task.proceeding_id !== null && !activeProceedings.has(task.proceeding_id)) continue;
            const candidate = taskCandidateMap.get(task.id);
            if (
              candidate &&
              (candidate.deadlineId !== task.deadline_id ||
                candidate.proceedingId !== task.proceeding_id ||
                candidate.hearingId !== task.hearing_id ||
                candidate.matterId !== task.matter_id)
            ) {
              throw new ConcurrencyConflictError(
                'تم تعديل ارتباط المهمة أثناء تحديث سياسة التذكير. يرجى إعادة المحاولة.'
              );
            }
            const hearingProceedingId = candidate?.hearing?.proceedingId ?? null;
            if (hearingProceedingId !== null && !activeProceedings.has(hearingProceedingId)) continue;
            const deadlineProceedingId = candidate?.deadline?.proceedingId ?? null;
            if (deadlineProceedingId !== null && !activeProceedings.has(deadlineProceedingId)) continue;
            pendingBackfillItems.push({
              sourceId: task.id,
              sourceVersion: task.version,
              eventDateYmd: dueDateStr,
              deduplicationKey: `reminder_reenable_Task_${task.id}_v${task.version}_rule_${locked.id}_v${nextVersion}`,
              payload: {
                taskId: task.id,
                matterId: task.matter_id,
                proceedingId: task.proceeding_id,
                dueDate: dueDateStr,
                dueTime: task.due_time,
                sourceVersion: task.version,
                recipientUserId: task.created_by_id,
              },
            });
          }
        } else if (locked.event_type === 'HEARING') {
          for (const h of lockedHearingsAll) {
            if (h.status !== 'SCHEDULED') continue;
            const hDateStr = formatUtcDateToIsoDate(h.hearing_date);
            if (!hDateStr || hDateStr < cairoToday) continue;
            const matterId = activeProceedings.get(h.proceeding_id);
            if (!matterId || !activeMatterIds.has(matterId)) continue;
            pendingBackfillItems.push({
              sourceId: h.id,
              sourceVersion: h.version,
              eventDateYmd: hDateStr,
              deduplicationKey: `reminder_reenable_Hearing_${h.id}_v${h.version}_rule_${locked.id}_v${nextVersion}`,
              payload: {
                hearingId: h.id,
                proceedingId: h.proceeding_id,
                hearingDate: hDateStr,
                hearingTime: h.hearing_time,
                sourceVersion: h.version,
                recipientUserId: h.created_by_id,
              },
            });
          }
        } else if (locked.event_type === 'DEADLINE') {
          for (const d of lockedDeadlinesAll) {
            if (d.status !== 'CONFIRMED' || d.completed_at !== null) continue;
            const dDateStr = formatUtcDateToIsoDate(d.due_date);
            if (!dDateStr || dDateStr < cairoToday) continue;
            if (!activeMatterIds.has(d.matter_id)) continue;
            if (d.proceeding_id !== null && !activeProceedings.has(d.proceeding_id)) continue;
            pendingBackfillItems.push({
              sourceId: d.id,
              sourceVersion: d.version,
              eventDateYmd: dDateStr,
              deduplicationKey: `reminder_reenable_Deadline_${d.id}_v${d.version}_rule_${locked.id}_v${nextVersion}`,
              payload: {
                deadlineId: d.id,
                matterId: d.matter_id,
                proceedingId: d.proceeding_id,
                dueDate: dDateStr,
                dueTime: d.due_time,
                version: d.version,
                sourceVersion: d.version,
                recipientUserId: d.confirmed_by_id ?? d.updated_by_id ?? d.created_by_id,
              },
            });
          }
        }
      }

      if (
        (locked.enabled || nextEnabled) &&
        (nextDayOffset !== locked.day_offset ||
          nextTime !== locked.reminder_time ||
          nextEnabled !== locked.enabled)
      ) {
        await reschedulePendingReminderJobs(tx, locked.event_type, now);
      }

      for (let i = 0; i < pendingBackfillItems.length; i += BACKFILL_BATCH_SIZE) {
        await enqueueMissingSourceReminderJobsBatch(
          tx,
          sourceType,
          pendingBackfillItems.slice(i, i + BACKFILL_BATCH_SIZE),
          now
        );
      }

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UPDATE_REMINDER_RULE',
        entityType: 'ReminderRule',
        entityId: locked.id,
        changedFields: {
          eventType: locked.event_type,
          previousDayOffset: locked.day_offset,
          newDayOffset: nextDayOffset,
          previousReminderTime: locked.reminder_time,
          newReminderTime: nextTime,
          previousEnabled: locked.enabled,
          newEnabled: nextEnabled,
          version: nextVersion,
        },
      });

      const reloaded = await tx.reminderRule.findUniqueOrThrow({ where: { id: locked.id } });
      const dto = mapRuleToDTO(reloaded);

      await completeIdempotencyKey(tx, {
        ...params,
        resultType: 'ReminderRuleUpdate',
        resultId: dto.id,
        resultPayload: dto as unknown as Prisma.InputJsonValue,
      });

      return dto;
    }, { timeout: 30_000 });

  return runWithIdempotencyRetry(execute, async () => {
    const claim = await resolveConcurrentIdempotency(prisma, params);
    if (!claim?.resultPayload) return { resolved: false };
    return { resolved: true, value: claim.resultPayload as ReminderRuleDTO };
  });
}