import type { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';

export interface RestoreReviewQueueSummary {
  observedAtUtc: string;
  jobRuns: {
    pendingCount: number;
    runningCount: number;
    overdueCount: number;
    items: Array<{
      id: string;
      jobType: string;
      status: string;
      sourceType: string;
      sourceId: string;
      scheduledAt: string;
      availableAt: string;
      leaseUntil: string | null;
      attemptCount: number;
      overdue: boolean;
    }>;
  };
  reminderDeliveries: {
    pendingCount: number;
    processingCount: number;
    overdueCount: number;
    items: Array<{
      id: string;
      status: string;
      sourceType: string;
      sourceId: string;
      scheduledAt: string;
      overdue: boolean;
    }>;
  };
  exportJobs: {
    queuedCount: number;
    generatingCount: number;
    items: Array<{
      id: string;
      reportType: string;
      format: string;
      status: string;
      createdAt: string;
    }>;
  };
}

export interface ReconcileRestoredJobsResult {
  reconciledAtUtc: string;
  cancelledJobRunCount: number;
  cancelledReminderCount: number;
  cancelledExportJobCount: number;
  requeuedJobRunCount: number;
}

export interface RevokeAllSessionsResult {
  revokedAtUtc: string;
  deletedSessionsCount: number;
  deletedVerificationsCount: number;
  updatedUsersCount: number;
}

export async function listRestoreReviewQueue(
  actor: Actor,
  options?: { prisma?: PrismaClient; now?: Date; limit?: number }
): Promise<RestoreReviewQueueSummary> {
  assertAuthorized(actor, 'MANAGE_OPERATIONS');
  const db = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();
  const limit = Math.min(200, Math.max(1, options?.limit ?? 100));

  const [jobRows, reminderRows, exportRows] = await Promise.all([
    db.jobRun.findMany({
      where: { status: { in: ['PENDING', 'RUNNING'] } },
      orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
      take: limit,
      select: {
        id: true,
        jobType: true,
        status: true,
        sourceType: true,
        sourceId: true,
        scheduledAt: true,
        availableAt: true,
        leaseUntil: true,
        attemptCount: true,
      },
    }),
    db.reminderDelivery.findMany({
      where: { status: { in: ['PENDING', 'PROCESSING'] } },
      orderBy: { scheduledAt: 'asc' },
      take: limit,
      select: {
        id: true,
        status: true,
        sourceType: true,
        sourceId: true,
        scheduledAt: true,
      },
    }),
    db.exportJob.findMany({
      where: { status: { in: ['QUEUED', 'GENERATING'] } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        reportType: true,
        format: true,
        status: true,
        createdAt: true,
      },
    }),
  ]);

  const jobItems = jobRows.map((j) => {
    const overdue =
      j.scheduledAt.getTime() <= now.getTime() ||
      (j.status === 'RUNNING' && (!j.leaseUntil || j.leaseUntil.getTime() <= now.getTime()));
    return {
      id: j.id,
      jobType: j.jobType,
      status: j.status,
      sourceType: j.sourceType,
      sourceId: j.sourceId,
      scheduledAt: j.scheduledAt.toISOString(),
      availableAt: j.availableAt.toISOString(),
      leaseUntil: j.leaseUntil ? j.leaseUntil.toISOString() : null,
      attemptCount: j.attemptCount,
      overdue,
    };
  });

  const reminderItems = reminderRows.map((r) => ({
    id: r.id,
    status: r.status,
    sourceType: r.sourceType,
    sourceId: r.sourceId,
    scheduledAt: r.scheduledAt.toISOString(),
    overdue: r.scheduledAt.getTime() <= now.getTime() || r.status === 'PROCESSING',
  }));

  return {
    observedAtUtc: now.toISOString(),
    jobRuns: {
      pendingCount: jobItems.filter((j) => j.status === 'PENDING').length,
      runningCount: jobItems.filter((j) => j.status === 'RUNNING').length,
      overdueCount: jobItems.filter((j) => j.overdue).length,
      items: jobItems,
    },
    reminderDeliveries: {
      pendingCount: reminderItems.filter((r) => r.status === 'PENDING').length,
      processingCount: reminderItems.filter((r) => r.status === 'PROCESSING').length,
      overdueCount: reminderItems.filter((r) => r.overdue).length,
      items: reminderItems,
    },
    exportJobs: {
      queuedCount: exportRows.filter((e) => e.status === 'QUEUED').length,
      generatingCount: exportRows.filter((e) => e.status === 'GENERATING').length,
      items: exportRows.map((e) => ({
        id: e.id,
        reportType: e.reportType,
        format: e.format,
        status: e.status,
        createdAt: e.createdAt.toISOString(),
      })),
    },
  };
}

export async function reconcileRestoredJobs(params: {
  actor: Actor;
  reason: string;
  cancelOverdueReminders?: boolean;
  cancelStaleExports?: boolean;
  requeueJobIds?: string[];
  prisma?: PrismaClient;
  now?: Date;
}): Promise<ReconcileRestoredJobsResult> {
  assertAuthorized(params.actor, 'MANAGE_OPERATIONS');
  const reason = params.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new Error('INVALID_RECONCILE_REASON: reason must be between 3 and 500 characters');
  }

  const db = params.prisma ?? getPrismaClient();
  const now = params.now ?? new Date();
  const cancelOverdueReminders = params.cancelOverdueReminders ?? true;
  const cancelStaleExports = params.cancelStaleExports ?? true;
  const requeueIds = Array.from(new Set(params.requeueJobIds ?? []));

  return db.$transaction(async (tx) => {
    let cancelledJobRunCount = 0;
    let cancelledReminderCount = 0;
    let cancelledExportJobCount = 0;
    let requeuedJobRunCount = 0;

    if (cancelOverdueReminders) {
      const jobsRes = await tx.jobRun.updateMany({
        where: {
          jobType: 'REMINDER_DELIVERY',
          status: { in: ['PENDING', 'RUNNING'] },
          OR: [
            { scheduledAt: { lte: now } },
            { status: 'RUNNING' },
          ],
          ...(requeueIds.length > 0 ? { id: { notIn: requeueIds } } : {}),
        },
        data: {
          status: 'CANCELLED',
          completedAt: now,
          leaseUntil: null,
          lockedBy: null,
          lastError: 'CANCELLED_ON_RESTORE_REVIEW',
        },
      });
      cancelledJobRunCount += jobsRes.count;

      const remindersRes = await tx.reminderDelivery.updateMany({
        where: {
          status: { in: ['PENDING', 'PROCESSING'] },
          OR: [
            { scheduledAt: { lte: now } },
            { status: 'PROCESSING' },
          ],
        },
        data: {
          status: 'CANCELLED',
        },
      });
      cancelledReminderCount += remindersRes.count;
    }

    if (cancelStaleExports) {
      const staleExportsRes = await tx.exportJob.updateMany({
        where: {
          status: { in: ['QUEUED', 'GENERATING'] },
        },
        data: {
          status: 'CANCELLED',
          lastError: 'CANCELLED_ON_RESTORE_REVIEW',
        },
      });
      cancelledExportJobCount += staleExportsRes.count;

      const staleExportRunsRes = await tx.jobRun.updateMany({
        where: {
          jobType: 'EXPORT_GENERATE',
          status: { in: ['PENDING', 'RUNNING'] },
          ...(requeueIds.length > 0 ? { id: { notIn: requeueIds } } : {}),
        },
        data: {
          status: 'CANCELLED',
          completedAt: now,
          leaseUntil: null,
          lockedBy: null,
          lastError: 'CANCELLED_ON_RESTORE_REVIEW',
        },
      });
      cancelledJobRunCount += staleExportRunsRes.count;
    }

    if (requeueIds.length > 0) {
      const requeueRes = await tx.jobRun.updateMany({
        where: {
          id: { in: requeueIds },
          status: { in: ['RUNNING', 'CANCELLED', 'FAILED'] },
        },
        data: {
          status: 'PENDING',
          leaseUntil: null,
          lockedBy: null,
          nextAttemptAt: null,
          completedAt: null,
          lastError: null,
        },
      });
      requeuedJobRunCount = requeueRes.count;
    }

    await recordAuditEvent(tx, {
      userId: params.actor.id,
      action: 'RECONCILE_RESTORED_JOBS',
      entityType: 'SystemRestore',
      entityId: 'restore-review-queue',
      reason,
      changedFields: {
        cancelledJobRunCount,
        cancelledReminderCount,
        cancelledExportJobCount,
        requeuedJobRunCount,
        reconciledAtUtc: now.toISOString(),
      },
    });

    return {
      reconciledAtUtc: now.toISOString(),
      cancelledJobRunCount,
      cancelledReminderCount,
      cancelledExportJobCount,
      requeuedJobRunCount,
    };
  });
}

export async function revokeAllSessionsForRestore(params?: {
  prisma?: PrismaClient;
  actor?: Actor;
  now?: Date;
}): Promise<RevokeAllSessionsResult> {
  if (params?.actor) {
    assertAuthorized(params.actor, 'MANAGE_OPERATIONS');
  }
  const db = params?.prisma ?? getPrismaClient();
  const now = params?.now ?? new Date();

  return db.$transaction(async (tx) => {
    const deletedSessions = await tx.session.deleteMany({});
    const deletedVerifications = await tx.verification.deleteMany({});
    const updatedUsers = await tx.user.updateMany({
      data: { credentialVersion: { increment: 1 } },
    });

    if (params?.actor) {
      await recordAuditEvent(tx, {
        userId: params.actor.id,
        action: 'REVOKE_ALL_SESSIONS_ON_RESTORE',
        entityType: 'SystemRestore',
        entityId: 'sessions',
        changedFields: {
          deletedSessionsCount: deletedSessions.count,
          deletedVerificationsCount: deletedVerifications.count,
          updatedUsersCount: updatedUsers.count,
          revokedAtUtc: now.toISOString(),
        },
      });
    }

    return {
      revokedAtUtc: now.toISOString(),
      deletedSessionsCount: deletedSessions.count,
      deletedVerificationsCount: deletedVerifications.count,
      updatedUsersCount: updatedUsers.count,
    };
  });
}
