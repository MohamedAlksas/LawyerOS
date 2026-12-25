import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import { assertWritesAllowed, assertWritesAllowedInTx } from './backup-gate';

const RPO_TARGET_MS = 24 * 3600 * 1000;
const RTO_TARGET_MS = 4 * 3600 * 1000;

export class RestoreDrillValidationError extends Error {
  readonly code = 'INVALID_DRILL_REPORT';
  readonly statusCode = 400;

  constructor(message = 'بيانات تقرير تمرين الاستعادة غير صالحة.') {
    super(message);
    this.name = 'RestoreDrillValidationError';
  }
}

export class RestoreDrillConflictError extends Error {
  readonly code = 'DRILL_REPORT_CONFLICT';
  readonly statusCode = 409;

  constructor(message = 'تم تسجيل هذا المعرف مسبقاً ببيانات مختلفة.') {
    super(message);
    this.name = 'RestoreDrillConflictError';
  }
}

const isoDateTimeOffsetSchema = z.string().datetime({ offset: true });

export const reportRestoreDrillSchema = z
  .object({
    drillId: z.string().regex(/^[A-Za-z0-9._-]{4,64}$/),
    backupId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    resticSnapshotId: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,128}$/)
      .nullable()
      .optional(),
    status: z.enum(['VERIFIED', 'FAILED', 'REJECTED']),
    snapshotConsistentAt: isoDateTimeOffsetSchema.nullable().optional(),
    incidentAt: isoDateTimeOffsetSchema.nullable().optional(),
    hostReadyAt: isoDateTimeOffsetSchema.nullable().optional(),
    restoreStartedAt: isoDateTimeOffsetSchema,
    recoveryCompletedAt: isoDateTimeOffsetSchema.nullable().optional(),
    verifiedAt: isoDateTimeOffsetSchema.nullable().optional(),
    rpoGapSeconds: z.number().int().min(0).nullable().optional(),
    rtoDurationSeconds: z.number().int().min(0).nullable().optional(),
    scriptDurationMs: z.number().int().min(0).nullable().optional(),
    scriptDurationSeconds: z.number().int().min(0).nullable().optional(),
    totalRecoveryElapsedMs: z.number().int().min(0).nullable().optional(),
    rpoTargetMet: z.boolean().nullable().optional(),
    rtoTargetMet: z.boolean().nullable().optional(),
    manifestFileCount: z.number().int().min(0),
    verifiedFileCount: z.number().int().min(0),
    identitiesVerifiedCount: z.number().int().min(0),
    oldSessionsRevoked: z.boolean(),
    jobsBlockedVerified: z.boolean(),
    appLoginVerified: z.boolean(),
    recoveryCodeVerified: z.boolean(),
    oldSessionRejectedVerified: z.boolean(),
    pdfAndFinanceVerified: z.boolean(),
    sourceEnvironment: z
      .enum(['DISPOSABLE_RESTORE_DRILL', 'ISOLATED_RECOVERY_HOST'])
      .optional()
      .default('DISPOSABLE_RESTORE_DRILL'),
    errorCode: z
      .string()
      .regex(/^[A-Z0-9_.-]{1,64}$/)
      .nullable()
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const fail = (path: string, message: string) => {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [path],
        message,
      });
    };

    if (data.status === 'VERIFIED') {
      if (data.errorCode !== undefined && data.errorCode !== null) {
        fail('errorCode', 'errorCode must be null when status is VERIFIED');
      }

      const requiredFields: Array<keyof typeof data> = [
        'verifiedAt',
        'recoveryCompletedAt',
        'hostReadyAt',
        'snapshotConsistentAt',
        'incidentAt',
        'rpoGapSeconds',
        'rtoDurationSeconds',
        'scriptDurationSeconds',
        'rpoTargetMet',
        'rtoTargetMet',
      ];
      for (const field of requiredFields) {
        if (data[field] === undefined || data[field] === null) {
          fail(field, `${field} is required when status is VERIFIED`);
        }
      }

      if (
        data.snapshotConsistentAt &&
        data.incidentAt &&
        data.hostReadyAt &&
        data.recoveryCompletedAt &&
        data.rpoGapSeconds !== null &&
        data.rpoGapSeconds !== undefined &&
        data.rtoDurationSeconds !== null &&
        data.rtoDurationSeconds !== undefined &&
        data.scriptDurationSeconds !== null &&
        data.scriptDurationSeconds !== undefined &&
        data.rpoTargetMet !== null &&
        data.rpoTargetMet !== undefined &&
        data.rtoTargetMet !== null &&
        data.rtoTargetMet !== undefined
      ) {
        const snapshotMs = Date.parse(data.snapshotConsistentAt);
        const incidentMs = Date.parse(data.incidentAt);
        const hostReadyMs = Date.parse(data.hostReadyAt);
        const restoreStartedMs = Date.parse(data.restoreStartedAt);
        const recoveryCompletedMs = Date.parse(data.recoveryCompletedAt);

        if (incidentMs < snapshotMs) {
          fail('incidentAt', 'incidentAt must be >= snapshotConsistentAt');
        }
        if (restoreStartedMs < hostReadyMs) {
          fail('restoreStartedAt', 'restoreStartedAt must be >= hostReadyAt');
        }
        if (recoveryCompletedMs < restoreStartedMs) {
          fail('recoveryCompletedAt', 'recoveryCompletedAt must be >= restoreStartedAt');
        }
        if (recoveryCompletedMs < incidentMs) {
          fail('recoveryCompletedAt', 'recoveryCompletedAt must be >= incidentAt');
        }
        if (data.verifiedAt && Date.parse(data.verifiedAt) < recoveryCompletedMs) {
          fail('verifiedAt', 'verifiedAt must be >= recoveryCompletedAt');
        }

        const rpoGapMs = incidentMs - snapshotMs;
        if (rpoGapMs >= 0) {
          const expectedRpoSec = Math.ceil(rpoGapMs / 1000);
          if (data.rpoGapSeconds !== expectedRpoSec) {
            fail('rpoGapSeconds', 'rpoGapSeconds does not match incidentAt - snapshotConsistentAt');
          }
          if (data.rpoTargetMet !== (rpoGapMs <= RPO_TARGET_MS)) {
            fail('rpoTargetMet', 'rpoTargetMet does not match RPO target threshold');
          }
        }

        const rtoDurationMs = recoveryCompletedMs - hostReadyMs;
        if (rtoDurationMs >= 0) {
          const expectedRtoSec = Math.ceil(rtoDurationMs / 1000);
          if (data.rtoDurationSeconds !== expectedRtoSec) {
            fail('rtoDurationSeconds', 'rtoDurationSeconds does not match recoveryCompletedAt - hostReadyAt');
          }
          if (data.rtoTargetMet !== (rtoDurationMs <= RTO_TARGET_MS)) {
            fail('rtoTargetMet', 'rtoTargetMet does not match RTO target threshold');
          }
        }

        const restoreElapsedMs = recoveryCompletedMs - restoreStartedMs;
        if (restoreElapsedMs >= 0) {
          const maxScriptSec = Math.ceil(restoreElapsedMs / 1000);
          if (data.scriptDurationSeconds < 0 || data.scriptDurationSeconds > maxScriptSec) {
            fail(
              'scriptDurationSeconds',
              'scriptDurationSeconds must be between 0 and recoveryCompletedAt - restoreStartedAt'
            );
          }
          if (
            data.scriptDurationMs !== undefined &&
            data.scriptDurationMs !== null &&
            data.scriptDurationMs > restoreElapsedMs
          ) {
            fail(
              'scriptDurationMs',
              'scriptDurationMs must be <= recoveryCompletedAt - restoreStartedAt'
            );
          }
          if (
            data.totalRecoveryElapsedMs !== undefined &&
            data.totalRecoveryElapsedMs !== null &&
            data.totalRecoveryElapsedMs !== restoreElapsedMs
          ) {
            fail(
              'totalRecoveryElapsedMs',
              'totalRecoveryElapsedMs must equal recoveryCompletedAt - restoreStartedAt when VERIFIED'
            );
          }
        }
      }

      if (data.verifiedFileCount !== data.manifestFileCount) {
        fail('verifiedFileCount', 'verifiedFileCount must equal manifestFileCount when VERIFIED');
      }

      const requiredChecks: Array<keyof typeof data> = [
        'oldSessionsRevoked',
        'jobsBlockedVerified',
        'appLoginVerified',
        'recoveryCodeVerified',
        'oldSessionRejectedVerified',
        'pdfAndFinanceVerified',
      ];
      for (const check of requiredChecks) {
        if (data[check] !== true) {
          fail(check, `${check} must be true when status is VERIFIED`);
        }
      }
    } else {
      if (!data.errorCode) {
        fail('errorCode', 'errorCode is required when status is FAILED or REJECTED');
      }
      if (data.verifiedAt !== undefined && data.verifiedAt !== null) {
        fail('verifiedAt', 'verifiedAt must be null when status is not VERIFIED');
      }
    }

    if (data.scriptDurationMs !== undefined && data.scriptDurationMs !== null) {
      const expectedScriptSec = Math.ceil(data.scriptDurationMs / 1000);
      if (
        data.scriptDurationSeconds === undefined ||
        data.scriptDurationSeconds === null ||
        data.scriptDurationSeconds !== expectedScriptSec
      ) {
        fail(
          'scriptDurationSeconds',
          'scriptDurationSeconds must equal Math.ceil(scriptDurationMs / 1000) when scriptDurationMs is provided'
        );
      }
    }

    if (
      data.totalRecoveryElapsedMs !== undefined &&
      data.totalRecoveryElapsedMs !== null &&
      data.scriptDurationMs !== undefined &&
      data.scriptDurationMs !== null &&
      data.totalRecoveryElapsedMs < data.scriptDurationMs
    ) {
      fail(
        'totalRecoveryElapsedMs',
        'totalRecoveryElapsedMs must be >= scriptDurationMs'
      );
    }
  });

export type ReportRestoreDrillInput = z.infer<typeof reportRestoreDrillSchema>;

export interface ReportRestoreDrillResult {
  ok: true;
  idempotentReplay: boolean;
  displacedLatest: boolean;
  drillId: string;
  status: 'VERIFIED' | 'FAILED' | 'REJECTED';
  eventTimestamp: string;
}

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

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toDateOrNull(value: string | null | undefined): Date | null {
  return value ? new Date(value) : null;
}

function canonicalDrillSnapshot(input: {
  drillId: string;
  backupId: string;
  resticSnapshotId: string | null;
  status: string;
  snapshotConsistentAt: string | null;
  incidentAt: string | null;
  hostReadyAt: string | null;
  restoreStartedAt: string | null;
  recoveryCompletedAt: string | null;
  verifiedAt: string | null;
  rpoGapSeconds: number | null;
  rtoDurationSeconds: number | null;
  scriptDurationMs: number | null;
  scriptDurationSeconds: number | null;
  rpoTargetMet: boolean | null;
  rtoTargetMet: boolean | null;
  manifestFileCount: number;
  verifiedFileCount: number;
  identitiesVerifiedCount: number;
  oldSessionsRevoked: boolean;
  jobsBlockedVerified: boolean;
  appLoginVerified: boolean;
  recoveryCodeVerified: boolean;
  oldSessionRejectedVerified: boolean;
  pdfAndFinanceVerified: boolean;
  sourceEnvironment: string | null;
  errorCode: string | null;
}): string {
  return JSON.stringify(input);
}

export async function recordReportedRestoreDrill(
  actor: Actor,
  rawInput: unknown,
  options?: { prisma?: PrismaClient; now?: Date }
): Promise<ReportRestoreDrillResult> {
  assertAuthorized(actor, 'MANAGE_OPERATIONS');

  const parsed = reportRestoreDrillSchema.safeParse(rawInput);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const detail = firstIssue
      ? `${firstIssue.path.join('.') || 'payload'}: ${firstIssue.message}`
      : 'invalid payload';
    throw new RestoreDrillValidationError(`بيانات تقرير تمرين الاستعادة غير صالحة (${detail}).`);
  }

  const data = parsed.data;
  const db = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();
  await assertWritesAllowed(db, { now });

  const snapshotConsistentAt = toDateOrNull(data.snapshotConsistentAt);
  const incidentAt = toDateOrNull(data.incidentAt);
  const hostReadyAt = toDateOrNull(data.hostReadyAt);
  const restoreStartedAt = new Date(data.restoreStartedAt);
  const recoveryCompletedAt = toDateOrNull(data.recoveryCompletedAt);
  const verifiedAt = toDateOrNull(data.verifiedAt);
  const eventTimestamp = verifiedAt ?? recoveryCompletedAt ?? restoreStartedAt;

  const incomingCanonical = canonicalDrillSnapshot({
    drillId: data.drillId,
    backupId: data.backupId,
    resticSnapshotId: data.resticSnapshotId ?? null,
    status: data.status,
    snapshotConsistentAt: toIsoOrNull(snapshotConsistentAt),
    incidentAt: toIsoOrNull(incidentAt),
    hostReadyAt: toIsoOrNull(hostReadyAt),
    restoreStartedAt: toIsoOrNull(restoreStartedAt),
    recoveryCompletedAt: toIsoOrNull(recoveryCompletedAt),
    verifiedAt: toIsoOrNull(verifiedAt),
    rpoGapSeconds: data.rpoGapSeconds ?? null,
    rtoDurationSeconds: data.rtoDurationSeconds ?? null,
    scriptDurationMs: data.scriptDurationMs ?? null,
    scriptDurationSeconds: data.scriptDurationSeconds ?? null,
    rpoTargetMet: data.rpoTargetMet ?? null,
    rtoTargetMet: data.rtoTargetMet ?? null,
    manifestFileCount: data.manifestFileCount,
    verifiedFileCount: data.verifiedFileCount,
    identitiesVerifiedCount: data.identitiesVerifiedCount,
    oldSessionsRevoked: data.oldSessionsRevoked,
    jobsBlockedVerified: data.jobsBlockedVerified,
    appLoginVerified: data.appLoginVerified,
    recoveryCodeVerified: data.recoveryCodeVerified,
    oldSessionRejectedVerified: data.oldSessionRejectedVerified,
    pdfAndFinanceVerified: data.pdfAndFinanceVerified,
    sourceEnvironment: data.sourceEnvironment,
    errorCode: data.errorCode ?? null,
  });

  const checkExisting = async (
    tx: Prisma.TransactionClient | PrismaClient
  ): Promise<ReportRestoreDrillResult | null> => {
    const [existingRecord, existingEvidence, existingStageTiming] = await Promise.all([
      tx.restoreVerificationRecord.findUnique({ where: { drillId: data.drillId } }),
      tx.restoreDrillEvidence.findUnique({ where: { drillId: data.drillId } }),
      tx.restoreDrillStageTiming.findUnique({ where: { drillId: data.drillId } }),
    ]);

    if (!existingRecord && !existingEvidence) {
      return null;
    }

    if (!existingRecord || !existingEvidence) {
      throw new RestoreDrillConflictError();
    }

    const existingCanonical = canonicalDrillSnapshot({
      drillId: existingRecord.drillId,
      backupId: existingRecord.backupId,
      resticSnapshotId: existingRecord.resticSnapshotId,
      status: existingRecord.status,
      snapshotConsistentAt: toIsoOrNull(existingRecord.snapshotConsistentAt),
      incidentAt: toIsoOrNull(existingRecord.incidentAt),
      hostReadyAt: toIsoOrNull(existingRecord.hostReadyAt),
      restoreStartedAt: toIsoOrNull(existingRecord.restoreStartedAt),
      recoveryCompletedAt: toIsoOrNull(existingRecord.recoveryCompletedAt),
      verifiedAt: toIsoOrNull(existingRecord.verifiedAt),
      rpoGapSeconds: existingRecord.rpoGapSeconds,
      rtoDurationSeconds: existingRecord.rtoDurationSeconds,
      scriptDurationMs: existingStageTiming?.scriptDurationMs ?? null,
      scriptDurationSeconds: existingEvidence.scriptDurationSeconds,
      rpoTargetMet: existingEvidence.rpoTargetMet,
      rtoTargetMet: existingEvidence.rtoTargetMet,
      manifestFileCount: existingRecord.manifestFileCount,
      verifiedFileCount: existingRecord.verifiedFileCount,
      identitiesVerifiedCount: existingRecord.identitiesVerifiedCount,
      oldSessionsRevoked: existingRecord.oldSessionsRevoked,
      jobsBlockedVerified: existingRecord.jobsBlockedVerified,
      appLoginVerified: existingEvidence.appLoginVerified,
      recoveryCodeVerified: existingEvidence.recoveryCodeVerified,
      oldSessionRejectedVerified: existingEvidence.oldSessionRejectedVerified,
      pdfAndFinanceVerified: existingEvidence.pdfAndFinanceVerified,
      sourceEnvironment: existingEvidence.sourceEnvironment,
      errorCode: existingRecord.errorCode,
    });

    if (existingCanonical !== incomingCanonical) {
      throw new RestoreDrillConflictError();
    }

    return {
      ok: true,
      idempotentReplay: true,
      displacedLatest: false,
      drillId: data.drillId,
      status: data.status,
      eventTimestamp: eventTimestamp.toISOString(),
    };
  };

  try {
    return await db.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      const replay = await checkExisting(tx);
      if (replay) {
        return replay;
      }

      const maxRows = await tx.$queryRaw<Array<{ max_ts: Date | null }>>`
        SELECT MAX(
          COALESCE(
            e."event_timestamp",
            r."verified_at",
            r."recovery_completed_at",
            r."restore_started_at",
            r."created_at"
          )
        ) AS "max_ts"
        FROM "restore_verification_record" r
        LEFT JOIN "restore_drill_evidence" e ON e."drill_id" = r."drill_id"
        WHERE r."status"::text IN ('VERIFIED', 'FAILED', 'REJECTED')
      `;
      const maxTsRaw = maxRows[0]?.max_ts ?? null;
      const maxTs = maxTsRaw ? new Date(maxTsRaw) : null;
      const displacedLatest = !maxTs || eventTimestamp.getTime() >= maxTs.getTime();

      await tx.restoreVerificationRecord.create({
        data: {
          drillId: data.drillId,
          backupId: data.backupId,
          resticSnapshotId: data.resticSnapshotId ?? null,
          status: data.status,
          verifiedAt,
          snapshotConsistentAt,
          incidentAt,
          hostReadyAt,
          restoreStartedAt,
          recoveryCompletedAt,
          rpoGapSeconds: data.rpoGapSeconds ?? null,
          rtoDurationSeconds: data.rtoDurationSeconds ?? null,
          manifestFileCount: data.manifestFileCount,
          verifiedFileCount: data.verifiedFileCount,
          identitiesVerifiedCount: data.identitiesVerifiedCount,
          oldSessionsRevoked: data.oldSessionsRevoked,
          jobsBlockedVerified: data.jobsBlockedVerified,
          errorCode: data.errorCode ?? null,
        },
      });

      await tx.restoreDrillEvidence.create({
        data: {
          drillId: data.drillId,
          scriptDurationSeconds: data.scriptDurationSeconds ?? null,
          rpoTargetMet: data.rpoTargetMet ?? null,
          rtoTargetMet: data.rtoTargetMet ?? null,
          appLoginVerified: data.appLoginVerified,
          recoveryCodeVerified: data.recoveryCodeVerified,
          oldSessionRejectedVerified: data.oldSessionRejectedVerified,
          pdfAndFinanceVerified: data.pdfAndFinanceVerified,
          sourceEnvironment: data.sourceEnvironment,
          reportedAt: now,
          reportedByActorId: actor.id,
          eventTimestamp,
        },
      });

      if (
        data.scriptDurationMs !== undefined &&
        data.scriptDurationMs !== null &&
        data.scriptDurationSeconds !== undefined &&
        data.scriptDurationSeconds !== null
      ) {
        await tx.restoreDrillStageTiming.create({
          data: {
            drillId: data.drillId,
            stage1CompletedAt: new Date(restoreStartedAt.getTime() + data.scriptDurationMs),
            scriptDurationMs: data.scriptDurationMs,
            scriptDurationSeconds: data.scriptDurationSeconds,
          },
        });
      }

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REPORT_RESTORE_DRILL',
        entityType: 'RestoreVerificationRecord',
        entityId: data.drillId,
        changedFields: {
          drillId: data.drillId,
          backupId: data.backupId,
          status: data.status,
          rpoGapSeconds: data.rpoGapSeconds ?? null,
          rtoDurationSeconds: data.rtoDurationSeconds ?? null,
          scriptDurationMs: data.scriptDurationMs ?? null,
          scriptDurationSeconds: data.scriptDurationSeconds ?? null,
          totalRecoveryElapsedMs: data.totalRecoveryElapsedMs ?? null,
          rpoTargetMet: data.rpoTargetMet ?? null,
          rtoTargetMet: data.rtoTargetMet ?? null,
          manifestFileCount: data.manifestFileCount,
          verifiedFileCount: data.verifiedFileCount,
          identitiesVerifiedCount: data.identitiesVerifiedCount,
          oldSessionsRevoked: data.oldSessionsRevoked,
          jobsBlockedVerified: data.jobsBlockedVerified,
          appLoginVerified: data.appLoginVerified,
          recoveryCodeVerified: data.recoveryCodeVerified,
          oldSessionRejectedVerified: data.oldSessionRejectedVerified,
          pdfAndFinanceVerified: data.pdfAndFinanceVerified,
          sourceEnvironment: data.sourceEnvironment,
          errorCode: data.errorCode ?? null,
          eventTimestamp: eventTimestamp.toISOString(),
          displacedLatest,
        },
      });

      return {
        ok: true,
        idempotentReplay: false,
        displacedLatest,
        drillId: data.drillId,
        status: data.status,
        eventTimestamp: eventTimestamp.toISOString(),
      };
    });
  } catch (err) {
    if (err instanceof RestoreDrillConflictError || err instanceof RestoreDrillValidationError) {
      throw err;
    }
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const replay = await checkExisting(db);
      if (replay) {
        return replay;
      }
      throw new RestoreDrillConflictError();
    }
    throw err;
  }
}
