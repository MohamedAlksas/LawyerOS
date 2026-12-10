import crypto from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { getEnv, isWorkerDispatchDisabled, redactErrorMessage } from '@/lib/env';
import {
  canonicalizeJson,
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
  isIdempotencyUniqueConflict,
} from '@/lib/idempotency';
import { assertAuthorized } from '@/modules/identity/authorize';
import { INACTIVITY_TIMEOUT_MS, MAX_SESSION_LIFETIME_MS } from '@/modules/identity/session-limits';
import type { Actor } from '@/modules/identity/types';
import {
  buildAuthorizedReportData,
  buildCsvForReport,
  REPORT_PRIVACY_NOTICE_AR,
  SUPPORTED_FORMATS_BY_REPORT,
} from './export-data';
import {
  deleteExportArtifactIfExists,
  readExportArtifactBytes,
  sweepStaleExportTempFiles,
  writeExportArtifactAtomically,
} from './export-storage';
import {
  type CreateExportJobInput,
  createExportJobSchema,
  ExportConflictError,
  ExportExpiredError,
  type ExportFormat,
  type ExportJobDTO,
  ExportNotFoundError,
  ExportNotReadyError,
  ExportRenderError,
  type ExportReportType,
  ExportStorageError,
  ExportValidationError,
  type ListExportJobsInput,
  listExportJobsSchema,
  type PreviewReportInput,
  type ReportPreviewDTO,
  retryExportJobSchema,
} from './export-types';
import { buildMatterArchiveZipBuffer } from './export-zip';
import { renderHtmlToPdfBuffer } from './pdf-renderer';
import { renderPrintHtmlDocument } from './print-templates';

const EXPORT_ADVISORY_LOCK_BASE = 916000;
const DEFAULT_EXPORT_LEASE_MS = 5 * 60 * 1000;
const STALE_EXPORT_ERROR_AR =
  'انتهت مهلة تنفيذ طلب التصدير أو توقف العامل أثناء التوليد. يرجى إعادة المحاولة.';

function assertExportScopePermissions(
  actor: Actor,
  reportType: ExportReportType,
  rawScope?: Prisma.JsonValue | Record<string, unknown> | null
): void {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const scope =
    rawScope && typeof rawScope === 'object' && !Array.isArray(rawScope)
      ? (rawScope as Record<string, unknown>)
      : {};

  if (reportType === 'ADMINISTRATIVE_RECEIPT' || reportType === 'CLIENT_STATEMENT') {
    assertAuthorized(actor, 'READ_FINANCE');
  } else if (reportType === 'MATTER_SUMMARY' || reportType === 'MATTER_ARCHIVE_ZIP') {
    if (scope.includeFinancialDetails !== false) {
      assertAuthorized(actor, 'READ_FINANCE');
    }
    if (scope.includeDocuments !== false) {
      assertAuthorized(actor, 'READ_DOCUMENTS');
    }
  }
}

function hashExportPayload(payload: unknown): string {
  const canonical = canonicalizeJson(payload);
  return 'v1:' + crypto.createHash('sha256').update(canonical).digest('hex');
}

function buildDownloadFileName(
  reportType: ExportReportType,
  format: ExportFormat,
  exportJobId: string
): string {
  const ext = format.toLowerCase();
  const shortId = exportJobId.slice(0, 8);
  const prefixMap: Record<ExportReportType, string> = {
    HEARING_LIST: 'hearings-report',
    MATTER_SUMMARY: 'matter-summary',
    ADMINISTRATIVE_RECEIPT: 'administrative-receipt',
    CLIENT_STATEMENT: 'client-statement',
    MATTER_ARCHIVE_ZIP: 'matter-archive',
  };
  return `${prefixMap[reportType]}-${shortId}.${ext}`;
}

function mimeTypeForFormat(format: ExportFormat): string {
  switch (format) {
    case 'PDF':
      return 'application/pdf';
    case 'CSV':
      return 'text/csv; charset=utf-8';
    case 'ZIP':
      return 'application/zip';
  }
}

function mapExportJobToDTO(row: {
  id: string;
  reportType: ExportReportType;
  format: ExportFormat;
  status: ExportJobDTO['status'];
  requestedById: string;
  requestedByName: string;
  scope: Prisma.JsonValue;
  filterSummary: string;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  attemptCount: number;
  lastError: string | null;
  readyAt: Date | null;
  expiresAt: Date | null;
  cleanedUpAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}, now: Date = new Date()): ExportJobDTO {
  const isExpiredByClock = row.status === 'READY' && Boolean(row.expiresAt && row.expiresAt <= now);
  const effectiveStatus: ExportJobDTO['status'] = isExpiredByClock ? 'EXPIRED' : row.status;
  const downloadAvailable = effectiveStatus === 'READY';

  return {
    id: row.id,
    reportType: row.reportType,
    format: row.format,
    status: effectiveStatus,
    requestedById: row.requestedById,
    requestedByName: row.requestedByName,
    scope:
      row.scope && typeof row.scope === 'object' && !Array.isArray(row.scope)
        ? (row.scope as Record<string, unknown>)
        : {},
    filterSummary: row.filterSummary,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
    readyAt: row.readyAt ? row.readyAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    cleanedUpAt: row.cleanedUpAt ? row.cleanedUpAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    downloadAvailable,
    privacyNotice: REPORT_PRIVACY_NOTICE_AR,
  };
}

function scheduleAsyncExportDispatch(): void {
  const timer = setTimeout(() => {
    void runExportWorkerTick({ maxJobs: 1 }).catch(() => {
      // Background dispatch failure is captured on ExportJob/JobRun
    });
  }, 15);
  timer.unref();
}

export async function previewReport(
  actor: Actor,
  rawInput: PreviewReportInput,
  options?: { prisma?: PrismaClient; now?: Date; documentsStorageRoot?: string }
): Promise<ReportPreviewDTO> {
  const data = await buildAuthorizedReportData(actor, rawInput, options);
  return {
    reportType: rawInput.reportType,
    meta: data.meta,
    data,
    supportedFormats: SUPPORTED_FORMATS_BY_REPORT[rawInput.reportType],
    privacyNotice: REPORT_PRIVACY_NOTICE_AR,
  };
}

export async function requestExport(
  actor: Actor,
  rawInput: CreateExportJobInput,
  options?: {
    prisma?: PrismaClient;
    now?: Date;
    documentsStorageRoot?: string;
    requestId?: string | null;
    deferExecution?: boolean;
  }
): Promise<ExportJobDTO> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const parsed = createExportJobSchema.safeParse(rawInput);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.') || 'scope';
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    throw new ExportValidationError(
      parsed.error.issues[0]?.message || 'بيانات طلب التصدير غير صالحة.',
      fieldErrors
    );
  }

  const input = parsed.data;
  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const previewData = await buildAuthorizedReportData(actor, input, {
    prisma,
    now,
    documentsStorageRoot: options?.documentsStorageRoot,
  });

  const scopePayload = {
    reportType: input.reportType,
    format: input.format,
    dateFrom: input.dateFrom ?? null,
    dateTo: input.dateTo ?? null,
    matterId: input.matterId ?? null,
    courtId: input.courtId ?? null,
    partyId: input.partyId ?? null,
    clientMatterPartyId: input.clientMatterPartyId ?? null,
    receiptId: input.receiptId ?? null,
    includeFinancialDetails: input.includeFinancialDetails,
    includeDocuments: input.includeDocuments,
  };
  const payloadHash = hashExportPayload(scopePayload);

  let createdJob: ExportJobDTO;
  try {
    createdJob = await prisma.$transaction(async (tx) => {
      const existingIdemp = await tx.idempotencyRecord.findUnique({
        where: {
          actorId_commandType_key: {
            actorId: actor.id,
            commandType: 'requestExport',
            key: input.idempotencyKey,
          },
        },
        include: { exportJob: true },
      });

      if (existingIdemp) {
        if (existingIdemp.payloadHash !== payloadHash) {
          throw new IdempotencyPayloadMismatchError();
        }
        if (existingIdemp.status === 'IN_PROGRESS') {
          throw new IdempotencyConcurrentConflictError();
        }
        if (existingIdemp.exportJob) {
          return mapExportJobToDTO(existingIdemp.exportJob, now);
        }
      }

      const idempRecord = await tx.idempotencyRecord.create({
        data: {
          actorId: actor.id,
          commandType: 'requestExport',
          key: input.idempotencyKey,
          payloadHash,
          status: 'IN_PROGRESS',
        },
      });

      const exportJobId = crypto.randomUUID();
      const jobRun = await tx.jobRun.create({
        data: {
          jobType: 'EXPORT_GENERATE',
          sourceType: 'ExportJob',
          sourceId: exportJobId,
          scheduledAt: now,
          availableAt: now,
          status: 'PENDING',
          deduplicationKey: `export:${exportJobId}`,
          payload: { exportJobId },
        },
      });

      const exportJob = await tx.exportJob.create({
        data: {
          id: exportJobId,
          reportType: input.reportType,
          format: input.format,
          status: 'QUEUED',
          requestedById: actor.id,
          requestedByName: actor.name,
          requestedSessionId: actor.sessionId || null,
          scope: scopePayload as Prisma.InputJsonValue,
          filterSummary: previewData.meta.filterSummary,
          idempotencyRecordId: idempRecord.id,
          jobRunId: jobRun.id,
        },
      });

      await tx.idempotencyRecord.update({
        where: { id: idempRecord.id },
        data: {
          status: 'COMPLETED',
          resultType: 'ExportJob',
          resultId: exportJob.id,
          completedAt: now,
        },
      });

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REQUEST_EXPORT',
        entityType: 'ExportJob',
        entityId: exportJob.id,
        changedFields: {
          reportType: input.reportType,
          format: input.format,
          filterSummary: previewData.meta.filterSummary,
        },
        requestId: options?.requestId ?? null,
      });

      return mapExportJobToDTO(exportJob, now);
    });
  } catch (err) {
    if (isIdempotencyUniqueConflict(err)) {
      const replay = await prisma.idempotencyRecord.findUnique({
        where: {
          actorId_commandType_key: {
            actorId: actor.id,
            commandType: 'requestExport',
            key: input.idempotencyKey,
          },
        },
        include: { exportJob: true },
      });
      if (replay) {
        if (replay.payloadHash !== payloadHash) {
          throw new IdempotencyPayloadMismatchError();
        }
        if (replay.exportJob) {
          return mapExportJobToDTO(replay.exportJob, now);
        }
      }
      throw new IdempotencyConcurrentConflictError();
    }
    throw err;
  }

  if (!options?.deferExecution && createdJob.status === 'QUEUED') {
    scheduleAsyncExportDispatch();
  }

  return createdJob;
}

export async function listExportJobs(
  actor: Actor,
  rawInput?: Partial<ListExportJobsInput>,
  options?: { prisma?: PrismaClient; now?: Date }
): Promise<ExportJobDTO[]> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const parsed = listExportJobsSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new ExportValidationError('معايير عرض طلبات التصدير غير صالحة.');
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const whereClauses: Prisma.ExportJobWhereInput[] = [];
  if (parsed.data.reportType) {
    whereClauses.push({ reportType: parsed.data.reportType });
  }
  if (parsed.data.status === 'READY') {
    whereClauses.push({
      status: 'READY',
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    });
  } else if (parsed.data.status === 'EXPIRED') {
    whereClauses.push({
      OR: [{ status: 'EXPIRED' }, { status: 'READY', expiresAt: { lte: now } }],
    });
  } else if (parsed.data.status) {
    whereClauses.push({ status: parsed.data.status });
  }

  const rows = await prisma.exportJob.findMany({
    where: whereClauses.length > 0 ? { AND: whereClauses } : {},
    orderBy: [{ createdAt: 'desc' }],
    take: parsed.data.limit,
  });

  return rows.map((r) => mapExportJobToDTO(r, now));
}

export async function getExportJob(
  actor: Actor,
  exportJobId: string,
  options?: { prisma?: PrismaClient; now?: Date }
): Promise<ExportJobDTO> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(exportJobId)) {
    throw new ExportValidationError('معرف طلب التصدير غير صالح.');
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const row = await prisma.exportJob.findUnique({
    where: { id: exportJobId },
  });
  if (!row) {
    throw new ExportNotFoundError();
  }
  assertExportScopePermissions(actor, row.reportType, row.scope);
  return mapExportJobToDTO(row, now);
}

export async function retryExportJob(
  actor: Actor,
  exportJobId: string,
  options?: {
    prisma?: PrismaClient;
    now?: Date;
    storageRoot?: string;
    requestId?: string | null;
    deferExecution?: boolean;
  }
): Promise<ExportJobDTO> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const parsed = retryExportJobSchema.safeParse({ exportJobId });
  if (!parsed.success) {
    throw new ExportValidationError('معرف طلب التصدير غير صالح.');
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const { dto, previousStorageKey } = await prisma.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<
      Array<{
        id: string;
        status: ExportJobDTO['status'];
        report_type: ExportReportType;
        scope: Prisma.JsonValue;
        storage_key: string | null;
        job_run_id: string | null;
        expires_at: Date | null;
      }>
    >`
      SELECT "id", "status", "report_type", "scope", "storage_key", "job_run_id", "expires_at"
      FROM "export_job"
      WHERE "id" = ${parsed.data.exportJobId}
      FOR UPDATE
    `;
    const existing = lockedRows[0];
    if (!existing) {
      throw new ExportNotFoundError();
    }

    assertExportScopePermissions(actor, existing.report_type, existing.scope);

    const isRetryableExpiredReady =
      existing.status === 'READY' && existing.expires_at !== null && existing.expires_at <= now;
    if (existing.status !== 'FAILED' && existing.status !== 'EXPIRED' && !isRetryableExpiredReady) {
      throw new ExportConflictError('يمكن إعادة المحاولة فقط للطلبات الفاشلة أو المنتهية الصلاحية.');
    }

    const nextJob = await tx.exportJob.update({
      where: { id: existing.id },
      data: {
        status: 'QUEUED',
        storageKey: null,
        fileName: null,
        mimeType: null,
        sizeBytes: null,
        sha256: null,
        readyAt: null,
        expiresAt: null,
        cleanedUpAt: null,
        lastError: null,
        requestedById: actor.id,
        requestedByName: actor.name,
        requestedSessionId: actor.sessionId || null,
      },
    });

    if (existing.job_run_id) {
      await tx.jobRun.update({
        where: { id: existing.job_run_id },
        data: {
          status: 'PENDING',
          availableAt: now,
          lockedBy: null,
          leaseUntil: null,
          lastError: null,
          completedAt: null,
        },
      });
    }

    await recordAuditEvent(tx, {
      userId: actor.id,
      action: 'RETRY_EXPORT',
      entityType: 'ExportJob',
      entityId: existing.id,
      changedFields: {
        previousStatus: existing.status,
      },
      requestId: options?.requestId ?? null,
    });

    return {
      dto: mapExportJobToDTO(nextJob, now),
      previousStorageKey: existing.storage_key,
    };
  });

  if (previousStorageKey) {
    await deleteExportArtifactIfExists({
      storageKey: previousStorageKey,
      overrideRoot: options?.storageRoot,
    }).catch(() => {});
  }

  if (!options?.deferExecution) {
    scheduleAsyncExportDispatch();
  }

  return dto;
}

async function verifyJobActorAndSession(
  prisma: PrismaClient,
  requestedById: string,
  requestedSessionId: string | null,
  now: Date
): Promise<Actor> {
  if (!requestedSessionId) {
    throw new Error('لا توجد جلسة نشطة مرتبطة بطلب التصدير.');
  }

  const user = await prisma.user.findUnique({
    where: { id: requestedById },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      twoFactorEnabled: true,
      credentialVersion: true,
      twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
      accounts: {
        where: { providerId: 'credential' },
        orderBy: { id: 'asc' },
        select: { updatedAt: true },
      },
    },
  });

  if (!user || user.role !== 'OWNER' || user.twoFactorEnabled !== true) {
    throw new Error('لم يعد الحساب مصرحاً له بتنفيذ التصدير.');
  }

  const twoFactorRecord = user.twoFactors?.[0];
  if (!twoFactorRecord || twoFactorRecord.verified === false) {
    throw new Error('يلزم استكمال التحقق الثنائي (TOTP) قبل تنفيذ التصدير.');
  }

  const session = await prisma.session.findUnique({
    where: { id: requestedSessionId },
    select: {
      id: true,
      userId: true,
      expiresAt: true,
      createdAt: true,
      updatedAt: true,
      credentialVersion: true,
    },
  });
  const nowMs = now.getTime();
  if (
    !session ||
    session.userId !== user.id ||
    session.expiresAt <= now ||
    session.credentialVersion !== user.credentialVersion ||
    nowMs - session.createdAt.getTime() > MAX_SESSION_LIFETIME_MS ||
    nowMs - session.updatedAt.getTime() > INACTIVITY_TIMEOUT_MS
  ) {
    throw new Error('انتهت صلاحية الجلسة أو تم إلغاؤها قبل تنفيذ التصدير.');
  }

  const credentialAccount = user.accounts?.[0];
  if (credentialAccount && session.createdAt.getTime() < credentialAccount.updatedAt.getTime()) {
    throw new Error('تم تغيير كلمة المرور الخاصة بالحساب قبل تنفيذ التصدير.');
  }

  const actor: Actor = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    sessionId: requestedSessionId,
    twoFactorVerified: true,
  };
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  return actor;
}

export interface ExportWorkerTickResult {
  restoreMode: boolean;
  claimedCount: number;
  succeededCount: number;
  failedCount: number;
  recoveredStaleCount: number;
}

export async function runExportWorkerTick(options?: {
  prisma?: PrismaClient;
  now?: Date;
  workerId?: string;
  leaseDurationMs?: number;
  maxJobs?: number;
  maxConcurrency?: number;
  retentionHours?: number;
  storageRoot?: string;
  _faultInject?: 'renderFailure' | 'beforeCommit';
}): Promise<ExportWorkerTickResult> {
  if (isWorkerDispatchDisabled()) {
    return {
      restoreMode: true,
      claimedCount: 0,
      succeededCount: 0,
      failedCount: 0,
      recoveredStaleCount: 0,
    };
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const env = getEnv();
  const maxConcurrency = Math.min(
    4,
    Math.max(1, options?.maxConcurrency ?? env.EXPORT_MAX_CONCURRENCY)
  );
  const retentionHours = Math.min(
    168,
    Math.max(1, options?.retentionHours ?? env.EXPORT_RETENTION_HOURS)
  );
  const maxJobs = Math.max(1, options?.maxJobs ?? maxConcurrency);
  const leaseDurationMs = Math.max(1_000, options?.leaseDurationMs ?? DEFAULT_EXPORT_LEASE_MS);
  const workerId = options?.workerId ?? `export-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const now = options?.now ?? new Date();
  const staleCutoff = new Date(now.getTime() - leaseDurationMs);

  let claimedCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let recoveredStaleCount = 0;

  for (let i = 0; i < maxJobs; i++) {
    let claimedJob: {
      id: string;
      reportType: ExportReportType;
      format: ExportFormat;
      requestedById: string;
      requestedSessionId: string | null;
      scope: Prisma.JsonValue;
      jobRunId: string | null;
    } | null = null;

    const claimResult = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EXPORT_ADVISORY_LOCK_BASE})`;

      // Recover stale GENERATING jobs whose worker lease expired or died mid-flight
      const staleRows = await tx.$queryRaw<Array<{ id: string; job_run_id: string | null }>>`
        SELECT ej."id", ej."job_run_id"
        FROM "export_job" ej
        LEFT JOIN "job_run" jr ON jr."id" = ej."job_run_id"
        WHERE ej."status" = 'GENERATING'
          AND (
            (jr."id" IS NOT NULL AND (jr."lease_until" IS NULL OR jr."lease_until" <= ${now}))
            OR (jr."id" IS NULL AND ej."updated_at" <= ${staleCutoff})
          )
        FOR UPDATE OF ej SKIP LOCKED
      `;

      let recoveredHere = 0;
      if (staleRows.length > 0) {
        const staleIds = staleRows.map((r) => r.id);
        const staleJobRunIds = staleRows
          .map((r) => r.job_run_id)
          .filter((id): id is string => Boolean(id));

        await tx.exportJob.updateMany({
          where: { id: { in: staleIds }, status: 'GENERATING' },
          data: {
            status: 'FAILED',
            storageKey: null,
            readyAt: null,
            lastError: STALE_EXPORT_ERROR_AR,
          },
        });
        if (staleJobRunIds.length > 0) {
          await tx.jobRun.updateMany({
            where: { id: { in: staleJobRunIds } },
            data: {
              status: 'FAILED',
              lockedBy: null,
              leaseUntil: null,
              completedAt: now,
              lastError: STALE_EXPORT_ERROR_AR,
            },
          });
        }
        recoveredHere = staleRows.length;
      }

      const generatingRows = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS cnt FROM "export_job" WHERE "status" = 'GENERATING'
      `;
      if ((generatingRows[0]?.cnt ?? 0) >= maxConcurrency) {
        return { job: null, recoveredHere };
      }

      const candidates = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "export_job"
        WHERE "status" = 'QUEUED'
        ORDER BY "created_at" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `;
      const candidateId = candidates[0]?.id;
      if (!candidateId) {
        return { job: null, recoveredHere };
      }

      const updated = await tx.exportJob.update({
        where: { id: candidateId },
        data: {
          status: 'GENERATING',
          attemptCount: { increment: 1 },
        },
        select: {
          id: true,
          reportType: true,
          format: true,
          requestedById: true,
          requestedSessionId: true,
          scope: true,
          jobRunId: true,
        },
      });

      if (updated.jobRunId) {
        await tx.jobRun.update({
          where: { id: updated.jobRunId },
          data: {
            status: 'RUNNING',
            lockedBy: workerId,
            leaseUntil: new Date(now.getTime() + leaseDurationMs),
            attemptCount: { increment: 1 },
          },
        });
      }

      return { job: updated, recoveredHere };
    });

    recoveredStaleCount += claimResult.recoveredHere;
    claimedJob = claimResult.job;

    if (!claimedJob) {
      break;
    }

    claimedCount++;
    let writtenStorageKey: string | null = null;

    try {
        const actor = await verifyJobActorAndSession(
          prisma,
          claimedJob.requestedById,
          claimedJob.requestedSessionId,
          now
        );

        if (options?._faultInject === 'renderFailure') {
          throw new ExportRenderError('فشل محقون أثناء توليد ملف التصدير.');
        }

        const scopeObj = (claimedJob.scope ?? {}) as PreviewReportInput;
        const reportData = await buildAuthorizedReportData(
          actor,
          { ...scopeObj, reportType: claimedJob.reportType },
          {
            prisma,
            now,
            documentsStorageRoot: options?.storageRoot,
          }
        );

        let bytes: Buffer;
        if (claimedJob.format === 'PDF') {
          const html = renderPrintHtmlDocument(reportData);
          bytes = await renderHtmlToPdfBuffer(html, {
            footerTitle: reportData.meta.titleAr,
          });
        } else if (claimedJob.format === 'CSV') {
          bytes = buildCsvForReport(reportData);
        } else if (claimedJob.format === 'ZIP' && reportData.kind === 'MATTER_ARCHIVE_ZIP') {
          bytes = await buildMatterArchiveZipBuffer({
            actor,
            data: reportData,
            prisma,
            documentsStorageRoot: options?.storageRoot,
          });
        } else {
          throw new ExportRenderError('تركيبة التقرير والصيغة غير مدعومة.');
        }

        const ext = claimedJob.format.toLowerCase() as 'pdf' | 'csv' | 'zip';
        const stored = await writeExportArtifactAtomically({
          exportJobId: claimedJob.id,
          ext,
          bytes,
          overrideRoot: options?.storageRoot,
          now,
        });
        writtenStorageKey = stored.storageKey;

        if (options?._faultInject === 'beforeCommit') {
          throw new ExportRenderError('فشل محقون قبل اعتماد حالة الجاهزية.');
        }

        const readyAt = options?.now ?? new Date();
        const expiresAt = new Date(readyAt.getTime() + retentionHours * 3_600_000);
        const fileName = buildDownloadFileName(
          claimedJob.reportType,
          claimedJob.format,
          claimedJob.id
        );
        const mimeType = mimeTypeForFormat(claimedJob.format);

        await prisma.$transaction(async (tx) => {
          const updatedReady = await tx.exportJob.updateMany({
            where: { id: claimedJob!.id, status: 'GENERATING' },
            data: {
              status: 'READY',
              storageKey: stored.storageKey,
              fileName,
              mimeType,
              sizeBytes: stored.sizeBytes,
              sha256: stored.sha256,
              readyAt,
              expiresAt,
              lastError: null,
            },
          });
          if (updatedReady.count === 0) {
            throw new ExportRenderError('فقد العامل ملكية طلب التصدير قبل الاعتماد.');
          }

          if (claimedJob!.jobRunId) {
            const updatedRun = await tx.jobRun.updateMany({
              where: { id: claimedJob!.jobRunId, lockedBy: workerId },
              data: {
                status: 'SUCCEEDED',
                lockedBy: null,
                leaseUntil: null,
                completedAt: readyAt,
                lastError: null,
              },
            });
            if (updatedRun.count === 0) {
              throw new ExportRenderError('انتهت مهلة قفل العامل قبل اعتماد ملف التصدير.');
            }
          }

          await recordAuditEvent(tx, {
            userId: actor.id,
            action: 'COMPLETE_EXPORT',
            entityType: 'ExportJob',
            entityId: claimedJob!.id,
            changedFields: {
              reportType: claimedJob!.reportType,
              format: claimedJob!.format,
              sizeBytes: stored.sizeBytes,
            },
          });
        });

        succeededCount++;
      } catch (err) {
        if (writtenStorageKey) {
          await deleteExportArtifactIfExists({
            storageKey: writtenStorageKey,
            overrideRoot: options?.storageRoot,
          }).catch(() => {});
        }
        const safeErr = redactErrorMessage(err);
        const failureAt = options?.now ?? new Date();
        await prisma.$transaction(async (tx) => {
          let ownsLease = !claimedJob!.jobRunId;
          if (claimedJob!.jobRunId) {
            const updatedRun = await tx.jobRun.updateMany({
              where: { id: claimedJob!.jobRunId, lockedBy: workerId },
              data: {
                status: 'FAILED',
                lockedBy: null,
                leaseUntil: null,
                lastError: safeErr,
                completedAt: failureAt,
              },
            });
            ownsLease = updatedRun.count > 0;
          }
          if (ownsLease) {
            await tx.exportJob.updateMany({
              where: { id: claimedJob!.id, status: 'GENERATING' },
              data: {
                status: 'FAILED',
                storageKey: null,
                readyAt: null,
                lastError: safeErr,
              },
            });
          }
        });
        failedCount++;
      }
  }

  return {
    restoreMode: false,
    claimedCount,
    succeededCount,
    failedCount,
    recoveredStaleCount,
  };
}

export interface AuthorizedExportDownloadResult {
  job: ExportJobDTO;
  bytes: Buffer;
  headers: Record<string, string>;
}

export async function authorizeExportDownload(
  actor: Actor,
  exportJobId: string,
  options?: {
    prisma?: PrismaClient;
    now?: Date;
    storageRoot?: string;
    requestId?: string | null;
  }
): Promise<AuthorizedExportDownloadResult> {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(exportJobId)) {
    throw new ExportValidationError('معرف طلب التصدير غير صالح.');
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const row = await prisma.exportJob.findUnique({
    where: { id: exportJobId },
  });
  if (!row) {
    throw new ExportNotFoundError();
  }

  assertExportScopePermissions(actor, row.reportType, row.scope);

  if (row.status === 'EXPIRED') {
    throw new ExportExpiredError();
  }
  if (row.status !== 'READY' || !row.storageKey) {
    throw new ExportNotReadyError();
  }
  if (row.expiresAt && row.expiresAt <= now) {
    await prisma.exportJob.updateMany({
      where: { id: row.id, status: 'READY' },
      data: { status: 'EXPIRED' },
    });
    throw new ExportExpiredError();
  }

  const bytes = await readExportArtifactBytes({
    storageKey: row.storageKey,
    expectedSizeBytes: row.sizeBytes,
    overrideRoot: options?.storageRoot,
  });

  if (row.sha256) {
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== row.sha256) {
      throw new ExportStorageError('بصمة ملف التصدير (SHA-256) لا تطابق القيمة المسجلة.');
    }
  }

  await recordAuditEvent(prisma, {
    userId: actor.id,
    action: 'DOWNLOAD_EXPORT',
    entityType: 'ExportJob',
    entityId: row.id,
    changedFields: {
      reportType: row.reportType,
      format: row.format,
      sizeBytes: bytes.byteLength,
    },
    requestId: options?.requestId ?? null,
  });

  const fileName = row.fileName ?? buildDownloadFileName(row.reportType, row.format, row.id);
  const encodedFileName = encodeURIComponent(fileName);
  const headers: Record<string, string> = {
    'Content-Type': row.mimeType ?? mimeTypeForFormat(row.format),
    'Content-Length': String(bytes.byteLength),
    'Content-Disposition': `attachment; filename="${fileName}"; filename*=UTF-8''${encodedFileName}`,
    'Cache-Control': 'private, no-store, max-age=0',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
  };

  return {
    job: mapExportJobToDTO(row, now),
    bytes,
    headers,
  };
}

export interface CleanupExpiredExportsResult {
  restoreMode: boolean;
  expiredCount: number;
  deletedFilesCount: number;
  sweptTempCount: number;
}

export async function cleanupExpiredExports(options?: {
  prisma?: PrismaClient;
  now?: Date;
  storageRoot?: string;
}): Promise<CleanupExpiredExportsResult> {
  if (isWorkerDispatchDisabled()) {
    return {
      restoreMode: true,
      expiredCount: 0,
      deletedFilesCount: 0,
      sweptTempCount: 0,
    };
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const targets = await prisma.exportJob.findMany({
    where: {
      OR: [
        { status: 'READY', expiresAt: { lte: now } },
        { status: 'EXPIRED', cleanedUpAt: null },
      ],
    },
    select: {
      id: true,
      storageKey: true,
    },
    take: 200,
  });

  let expiredCount = 0;
  let deletedFilesCount = 0;

  for (const target of targets) {
    const claimed = await prisma.exportJob.updateMany({
      where: {
        id: target.id,
        storageKey: target.storageKey,
        OR: [
          { status: 'READY', expiresAt: { lte: now } },
          { status: 'EXPIRED', cleanedUpAt: null },
        ],
      },
      data: {
        status: 'EXPIRED',
        storageKey: null,
        cleanedUpAt: now,
      },
    });
    if (claimed.count === 0) {
      continue;
    }

    if (target.storageKey) {
      const removed = await deleteExportArtifactIfExists({
        storageKey: target.storageKey,
        overrideRoot: options?.storageRoot,
      });
      if (removed) {
        deletedFilesCount++;
      }
    }
    expiredCount++;
  }

  const sweptTempCount = await sweepStaleExportTempFiles({
    overrideRoot: options?.storageRoot,
    now,
  });

  return {
    restoreMode: false,
    expiredCount,
    deletedFilesCount,
    sweptTempCount,
  };
}