import { Prisma, type ReminderEventType, type ReminderRule } from '@prisma/client';
import { computeCairoReminderInstant } from '@/lib/cairo-date';

export const DEFAULT_REMINDER_RULE_SPECS: Record<
  ReminderEventType,
  Array<{ id: string; dayOffset: number; reminderTime: string }>
> = {
  HEARING: [
    { id: '00000000-0000-4000-8000-000000000101', dayOffset: 7, reminderTime: '09:00' },
    { id: '00000000-0000-4000-8000-000000000102', dayOffset: 3, reminderTime: '09:00' },
    { id: '00000000-0000-4000-8000-000000000103', dayOffset: 1, reminderTime: '09:00' },
  ],
  DEADLINE: [
    { id: '00000000-0000-4000-8000-000000000201', dayOffset: 7, reminderTime: '09:00' },
    { id: '00000000-0000-4000-8000-000000000202', dayOffset: 3, reminderTime: '09:00' },
    { id: '00000000-0000-4000-8000-000000000203', dayOffset: 1, reminderTime: '09:00' },
  ],
  TASK: [
    { id: '00000000-0000-4000-8000-000000000301', dayOffset: 1, reminderTime: '09:00' },
  ],
};

export function reminderEventTypeFromSourceType(sourceType: string): ReminderEventType | null {
  if (sourceType === 'Hearing') return 'HEARING';
  if (sourceType === 'Deadline') return 'DEADLINE';
  if (sourceType === 'Task') return 'TASK';
  return null;
}

/**
 * Seeds default IN_APP reminder rules idempotently only for event types that have
 * zero configured rules yet, preserving explicit user disable/enable preferences.
 */
export async function ensureDefaultReminderRules(
  tx: Prisma.TransactionClient,
  eventTypes: ReminderEventType[] = ['HEARING', 'DEADLINE', 'TASK']
): Promise<void> {
  const existingCounts = await tx.reminderRule.groupBy({
    by: ['eventType'],
    where: { eventType: { in: eventTypes } },
    _count: { _all: true },
  });
  const present = new Set(existingCounts.map((c) => c.eventType));

  const missingData: Prisma.ReminderRuleCreateManyInput[] = [];
  for (const eventType of eventTypes) {
    if (present.has(eventType)) continue;
    for (const spec of DEFAULT_REMINDER_RULE_SPECS[eventType]) {
      missingData.push({
        id: spec.id,
        eventType,
        dayOffset: spec.dayOffset,
        reminderTime: spec.reminderTime,
        channel: 'IN_APP',
        enabled: true,
        version: 1,
      });
    }
  }

  if (missingData.length > 0) {
    await tx.reminderRule.createMany({
      data: missingData,
      skipDuplicates: true,
    });
  }
}

export async function listEnabledRulesForEventType(
  tx: Prisma.TransactionClient,
  eventType: ReminderEventType
): Promise<ReminderRule[]> {
  await ensureDefaultReminderRules(tx, [eventType]);
  await tx.$queryRaw`
    SELECT "id"
    FROM "reminder_rule"
    WHERE "event_type" = ${eventType}::"ReminderEventType"
    ORDER BY "id" ASC
    FOR SHARE
  `;
  return tx.reminderRule.findMany({
    where: {
      eventType,
      channel: 'IN_APP',
      enabled: true,
    },
    orderBy: [{ dayOffset: 'desc' }, { reminderTime: 'asc' }],
  });
}

export interface EnqueueSourceReminderParams {
  sourceType: 'Hearing' | 'Deadline' | 'Task';
  sourceId: string;
  sourceVersion: number;
  eventDateYmd: string;
  deduplicationKey: string;
  payload: Prisma.InputJsonValue;
  maxAttempts?: number;
}

export function selectNextScheduledReminderRule<
  T extends Pick<ReminderRule, 'id' | 'dayOffset' | 'reminderTime'>,
>(
  eventDateYmd: string,
  rules: T[],
  referenceDate: Date = new Date(),
  options: { allowElapsedFallback?: boolean } = {}
): { rule: T; instant: Date } | null {
  if (rules.length === 0) return null;
  const withInstants = rules
    .map((rule) => ({
      rule,
      instant: computeCairoReminderInstant(eventDateYmd, rule.dayOffset, rule.reminderTime),
    }))
    .sort(
      (a, b) => a.instant.getTime() - b.instant.getTime() || b.rule.dayOffset - a.rule.dayOffset
    );
  const future = withInstants.find((entry) => entry.instant.getTime() > referenceDate.getTime());
  if (future) return future;
  return options.allowElapsedFallback !== false ? withInstants[withInstants.length - 1]! : null;
}

/**
 * Enqueues the primary durable JobRun inside the business transaction, anchored at
 * the earliest future enabled ReminderRule Africa/Cairo instant (or closest fallback
 * if all rules have already elapsed for a short-notice event). Returns null if all
 * rules for that event type are disabled.
 */
export async function enqueueSourceReminderJob(
  tx: Prisma.TransactionClient,
  params: EnqueueSourceReminderParams,
  preloadedRules?: ReminderRule[],
  referenceDate: Date = new Date()
): Promise<{ id: string; scheduledAt: Date } | null> {
  const eventType = reminderEventTypeFromSourceType(params.sourceType);
  if (!eventType) return null;

  const rules = preloadedRules ?? (await listEnabledRulesForEventType(tx, eventType));
  const selected = selectNextScheduledReminderRule(params.eventDateYmd, rules, referenceDate);
  if (!selected) {
    return null;
  }

  const earliestInstant = selected.instant;

  const job = await tx.jobRun.create({
    data: {
      jobType: 'REMINDER_DELIVERY',
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      sourceVersion: params.sourceVersion,
      payloadVersion: 1,
      scheduledAt: earliestInstant,
      availableAt: earliestInstant,
      maxAttempts: params.maxAttempts ?? 5,
      status: 'PENDING',
      deduplicationKey: params.deduplicationKey,
      payload: params.payload,
    },
    select: {
      id: true,
      scheduledAt: true,
    },
  });

  return job;
}

export interface EnqueueSourceReminderBatchItem {
  sourceId: string;
  sourceVersion: number;
  eventDateYmd: string;
  deduplicationKey: string;
  payload: Prisma.InputJsonValue;
  maxAttempts?: number;
}

/**
 * Batch-enqueues missing reminder jobs for active sources without active PENDING/RUNNING
 * jobs, skipping rules already delivered (IN_APP SENT) for each source version.
 */
export async function enqueueMissingSourceReminderJobsBatch(
  tx: Prisma.TransactionClient,
  sourceType: 'Hearing' | 'Deadline' | 'Task',
  items: EnqueueSourceReminderBatchItem[],
  referenceDate: Date = new Date()
): Promise<void> {
  if (items.length === 0) return;

  const eventType = reminderEventTypeFromSourceType(sourceType);
  if (!eventType) return;

  const rules = await listEnabledRulesForEventType(tx, eventType);
  if (rules.length === 0) return;

  const sourceIds = Array.from(new Set(items.map((item) => item.sourceId)));
  const activeJobs = await tx.jobRun.findMany({
    where: {
      jobType: 'REMINDER_DELIVERY',
      sourceType,
      sourceId: { in: sourceIds },
      status: { in: ['PENDING', 'RUNNING'] },
    },
    select: { sourceId: true },
  });
  const activeSourceIds = new Set(activeJobs.map((j) => j.sourceId));

  const eligibleItems = items.filter((item) => !activeSourceIds.has(item.sourceId));
  if (eligibleItems.length === 0) return;

  const eligibleSourceIds = Array.from(new Set(eligibleItems.map((item) => item.sourceId)));
  const sentDeliveries = await tx.reminderDelivery.findMany({
    where: {
      sourceType,
      sourceId: { in: eligibleSourceIds },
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
  for (const delivery of sentDeliveries) {
    const key = `${delivery.sourceId}:${delivery.sourceVersion}`;
    let set = deliveredRuleKeysBySourceVer.get(key);
    if (!set) {
      set = new Set<string>();
      deliveredRuleKeysBySourceVer.set(key, set);
    }
    set.add(delivery.ruleKey);
  }

  const existingTaskJobsBySource = new Map<
    string,
    Array<{ sourceVersion: number; dueDate: string | null }>
  >();
  const taskAuditsBySource = new Map<
    string,
    Array<{ version: number; dueDate: string | null }>
  >();
  if (sourceType === 'Task' && eligibleSourceIds.length > 0) {
    // Sequentially fetch existing Task JobRun + UPDATE_TASK audit rows on tx so non-date edits align with the active version
    const existingTaskJobs = await tx.jobRun.findMany({
      where: {
        jobType: 'REMINDER_DELIVERY',
        sourceType: 'Task',
        sourceId: { in: eligibleSourceIds },
      },
      select: {
        sourceId: true,
        sourceVersion: true,
        payload: true,
      },
    });
    for (const job of existingTaskJobs) {
      const payloadDueDate =
        job.payload !== null &&
        typeof job.payload === 'object' &&
        !Array.isArray(job.payload) &&
        typeof (job.payload as { dueDate?: unknown }).dueDate === 'string'
          ? (job.payload as { dueDate: string }).dueDate
          : null;
      let list = existingTaskJobsBySource.get(job.sourceId);
      if (!list) {
        list = [];
        existingTaskJobsBySource.set(job.sourceId, list);
      }
      list.push({ sourceVersion: job.sourceVersion, dueDate: payloadDueDate });
    }

    const taskUpdateAudits = await tx.auditEvent.findMany({
      where: {
        entityType: 'Task',
        entityId: { in: eligibleSourceIds },
        action: 'UPDATE_TASK',
      },
      select: {
        entityId: true,
        changedFields: true,
      },
    });
    for (const audit of taskUpdateAudits) {
      if (
        audit.changedFields !== null &&
        typeof audit.changedFields === 'object' &&
        !Array.isArray(audit.changedFields)
      ) {
        const cf = audit.changedFields as { version?: unknown; dueDate?: unknown };
        if (typeof cf.version === 'number') {
          const auditDueDate =
            typeof cf.dueDate === 'string'
              ? cf.dueDate
              : cf.dueDate === null
                ? null
                : undefined;
          if (auditDueDate !== undefined) {
            let list = taskAuditsBySource.get(audit.entityId);
            if (!list) {
              list = [];
              taskAuditsBySource.set(audit.entityId, list);
            }
            list.push({ version: cf.version, dueDate: auditDueDate });
          }
        }
      }
    }
  }

  const jobsToCreate: Prisma.JobRunCreateManyInput[] = [];
  for (const item of eligibleItems) {
    if (activeSourceIds.has(item.sourceId)) continue;

    let effectiveSourceVersion = item.sourceVersion;
    if (sourceType === 'Task') {
      const taskJobs = existingTaskJobsBySource.get(item.sourceId);
      if (taskJobs && taskJobs.length > 0) {
        let overallMaxSourceVersion: number | undefined;
        let matchingMaxSourceVersion: number | undefined;
        for (const job of taskJobs) {
          if (
            overallMaxSourceVersion === undefined ||
            job.sourceVersion > overallMaxSourceVersion
          ) {
            overallMaxSourceVersion = job.sourceVersion;
          }
          if (
            job.dueDate === item.eventDateYmd &&
            (matchingMaxSourceVersion === undefined ||
              job.sourceVersion > matchingMaxSourceVersion)
          ) {
            matchingMaxSourceVersion = job.sourceVersion;
          }
        }
        if (
          matchingMaxSourceVersion !== undefined &&
          matchingMaxSourceVersion === overallMaxSourceVersion
        ) {
          const audits = taskAuditsBySource.get(item.sourceId);
          const hasInterveningDateChange = Boolean(
            audits?.some(
              (a) =>
                a.version > matchingMaxSourceVersion! &&
                a.version <= item.sourceVersion &&
                a.dueDate !== item.eventDateYmd
            )
          );
          if (!hasInterveningDateChange) {
            effectiveSourceVersion = matchingMaxSourceVersion;
          }
        }
      }
    }

    const deliveredKeys = deliveredRuleKeysBySourceVer.get(
      `${item.sourceId}:${effectiveSourceVersion}`
    );
    const pendingRules = deliveredKeys
      ? rules.filter((rule) => !deliveredKeys.has(`offset_${rule.dayOffset}`))
      : rules;
    const selected = selectNextScheduledReminderRule(
      item.eventDateYmd,
      pendingRules,
      referenceDate,
      { allowElapsedFallback: false }
    );
    if (!selected) continue;

    const earliestInstant = selected.instant;

    const jobPayload: Prisma.InputJsonValue =
      sourceType === 'Task' &&
      item.payload !== null &&
      typeof item.payload === 'object' &&
      !Array.isArray(item.payload)
        ? {
            ...(item.payload as Prisma.InputJsonObject),
            sourceVersion: effectiveSourceVersion,
          }
        : item.payload;

    jobsToCreate.push({
      jobType: 'REMINDER_DELIVERY',
      sourceType,
      sourceId: item.sourceId,
      sourceVersion: effectiveSourceVersion,
      payloadVersion: 1,
      scheduledAt: earliestInstant,
      availableAt: earliestInstant,
      maxAttempts: item.maxAttempts ?? 5,
      status: 'PENDING',
      deduplicationKey: item.deduplicationKey,
      payload: jobPayload,
    });
    activeSourceIds.add(item.sourceId);
  }

  if (jobsToCreate.length > 0) {
    const backfillSourceIds = Array.from(new Set(jobsToCreate.map((j) => j.sourceId))).sort();
    const supersededFailedJobs = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "job_run"
      WHERE "job_type" = 'REMINDER_DELIVERY'::"JobType"
        AND "source_type" = ${sourceType}
        AND "source_id" = ANY(${backfillSourceIds}::text[])
        AND "status" = 'FAILED'::"JobRunStatus"
      ORDER BY "id" ASC
      FOR UPDATE
    `;
    if (supersededFailedJobs.length > 0) {
      await tx.jobRun.updateMany({
        where: {
          id: { in: supersededFailedJobs.map((j) => j.id) },
          status: 'FAILED',
        },
        data: {
          status: 'CANCELLED',
          completedAt: referenceDate,
          leaseUntil: null,
          lockedBy: null,
        },
      });
    }

    await tx.jobRun.createMany({
      data: jobsToCreate,
      skipDuplicates: true,
    });
  }
}

/**
 * Cancels all pending/running/failed outbox jobs and pending/processing deliveries
 * for one or more source records inside the business mutation transaction.
 */
export async function cancelSourceReminderJobsBatch(
  tx: Prisma.TransactionClient,
  sourceType: 'Hearing' | 'Deadline' | 'Task',
  sourceIds: string[],
  now: Date = new Date()
): Promise<void> {
  if (sourceIds.length === 0) return;

  const lockedJobs = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "job_run"
    WHERE "job_type" = 'REMINDER_DELIVERY'::"JobType"
      AND "source_type" = ${sourceType}
      AND "source_id" IN (${Prisma.join(sourceIds)})
      AND "status" IN ('PENDING'::"JobRunStatus", 'RUNNING'::"JobRunStatus", 'FAILED'::"JobRunStatus")
    ORDER BY "id" ASC
    FOR UPDATE
  `;

  if (lockedJobs.length > 0) {
    await tx.jobRun.updateMany({
      where: {
        id: { in: lockedJobs.map((j) => j.id) },
      },
      data: {
        status: 'CANCELLED',
        completedAt: now,
        leaseUntil: null,
        lockedBy: null,
      },
    });
  }

  await tx.reminderDelivery.updateMany({
    where: {
      sourceType,
      sourceId: { in: sourceIds },
      status: { in: ['PENDING', 'PROCESSING'] },
    },
    data: {
      status: 'CANCELLED',
    },
  });
}

/**
 * Cancels all pending/running outbox jobs and pending/processing deliveries
 * for a source record inside the business mutation transaction.
 */
export async function cancelSourceReminderJobs(
  tx: Prisma.TransactionClient,
  sourceType: 'Hearing' | 'Deadline' | 'Task',
  sourceId: string,
  now: Date = new Date()
): Promise<void> {
  await cancelSourceReminderJobsBatch(tx, sourceType, [sourceId], now);
}