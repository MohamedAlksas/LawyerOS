import crypto from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  assertWritesAllowed,
  assertWritesAllowedInTx,
  isBackupWriteGateActive,
  isBackupWriteGateActiveInTx,
  isMaintenanceWriteBlockedError,
  MaintenanceWriteBlockedError,
} from './backup-gate';
import { recordAuditEvent } from '@/lib/audit';
import { getEnv, isWorkerDispatchDisabled, redactErrorMessage } from '@/lib/env';
import {
  canonicalizeJson,
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
  isIdempotencyUniqueConflict,
} from '@/lib/idempotency';
import { assertAuthorized } from '@/modules/identity/authorize';
import { isRememberedBrowserWithinCap } from '@/modules/identity/remembered-browsers';
import { INACTIVITY_TIMEOUT_MS, MAX_SESSION_LIFETIME_MS } from '@/modules/identity/session-limits';
import { type Actor, AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import {
  buildAuthorizedReportData,
  buildCsvForReport,
  REPORT_PRIVACY_NOTICE_AR,
  SUPPORTED_FORMATS_BY_REPORT,
} from './export-data';
import {
  deleteExportArtifactIfExists,
  listReadyExportArtifacts,
  openExportArtifactStream,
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

function toSafeExportErrorMessage(err: unknown): string {
  if (
    err instanceof ExportValidationError ||
    err instanceof ExportRenderError ||
    err instanceof ExportStorageError ||
    err instanceof ExportConflictError ||
    err instanceof ExportExpiredError ||
    err instanceof ExportNotFoundError ||
    err instanceof ExportNotReadyError
  ) {
    return redactErrorMessage(err);
  }
  const name = (err as { name?: unknown } | null)?.name;
  if (
    name === 'AuthenticationError' ||
    name === 'AuthorizationError' ||
    name === 'NotFoundError' ||
    name === 'ScopeMismatchError' ||
    name === 'DocumentNotFoundError' ||
    name === 'DocumentNotReadyError'
  ) {
    return redactErrorMessage(err);
  }
  return 'تعذر توليد ملف التصدير بسبب خطأ داخلي مؤقت. يرجى إعادة المحاولة.';
}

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

export function shouldUseInProcessExportDispatch(
  serviceRole: string | undefined = process.env.LAWOFFICE_SERVICE_ROLE
): boolean {
  return serviceRole?.trim() !== 'app';
}

function scheduleAsyncExportDispatch(): void {
  if (!shouldUseInProcessExportDispatch()) {
    return;
  }
  const timer = setTimeout(() => {
    void runExportWorkerTick({ maxJobs: 1 })
      .then(async (res) => {
        if (!res.restoreMode && res.claimedCount > 0) {
          const more = await getPrismaClient().exportJob.count({ where: { status: 'QUEUED' } }).catch(() => 0);
          if (more > 0) {
            scheduleAsyncExportDispatch();
          }
        }
      })
      .catch(() => {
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
  await assertWritesAllowed(options?.prisma, { now: options?.now });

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
  assertExportScopePermissions(actor, input.reportType, input);
  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const normalizedExpectedDocVersions = input.expectedDocumentVersions
    ? Object.fromEntries(
        Object.entries(input.expectedDocumentVersions).sort(([a], [b]) => a.localeCompare(b))
      )
    : undefined;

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
    ...(input.selectedDocumentIds !== undefined
      ? { selectedDocumentIds: Array.from(new Set(input.selectedDocumentIds)).sort() }
      : {}),
    ...(input.excludedDocumentIds && input.excludedDocumentIds.length > 0
      ? { excludedDocumentIds: Array.from(new Set(input.excludedDocumentIds)).sort() }
      : {}),
    ...(input.expectedInventoryHash
      ? { expectedInventoryHash: input.expectedInventoryHash }
      : {}),
    ...(normalizedExpectedDocVersions
      ? { expectedDocumentVersions: normalizedExpectedDocVersions }
      : {}),
  };
  const payloadHash = hashExportPayload(scopePayload);

  const existingReplay = await prisma.idempotencyRecord.findUnique({
    where: {
      actorId_commandType_key: {
        actorId: actor.id,
        commandType: 'requestExport',
        key: input.idempotencyKey,
      },
    },
    include: { exportJob: true },
  });
  if (existingReplay) {
    if (existingReplay.payloadHash !== payloadHash) {
      throw new IdempotencyPayloadMismatchError();
    }
    if (existingReplay.status === 'IN_PROGRESS') {
      throw new IdempotencyConcurrentConflictError();
    }
    if (existingReplay.exportJob) {
      return mapExportJobToDTO(existingReplay.exportJob, now);
    }
  }

  const previewData = await buildAuthorizedReportData(actor, input, {
    prisma,
    now,
    documentsStorageRoot: options?.documentsStorageRoot,
    outputMode: input.format,
  });

  if (previewData.kind === 'MATTER_ARCHIVE_ZIP' && previewData.exceedsArchiveLimit) {
    throw new ExportValidationError(
      previewData.exceedsDocumentCountLimit && !previewData.exceedsByteLimit
        ? `تجاوز عدد المستندات المختارة الحد الأقصى لأرشيف ZIP (${previewData.maxArchiveDocuments} مستند). يرجى تحديد مجموعة جزئية من المستندات ضمن الحد المسموح أو استبعاد المستندات.`
        : 'تجاوز الحجم الإجمالي للمستندات المختارة الحد الأقصى لأرشيف ZIP (200 ميجابايت). يرجى تحميل المستندات الكبيرة بشكل فردي أو تحديد مجموعة جزئية من المستندات ضمن الحد المسموح.'
    );
  }

  const persistedScope =
    previewData.kind === 'MATTER_ARCHIVE_ZIP' && input.includeDocuments !== false
      ? {
          ...scopePayload,
          expectedDocumentVersions: Object.fromEntries(
            previewData.readyDocuments.map((d) => [d.documentId, d.versionId])
          ),
          ...((input.selectedDocumentIds === undefined || input.expectedInventoryHash !== undefined) &&
          previewData.inventorySnapshotHash
            ? { expectedInventoryHash: previewData.inventorySnapshotHash }
            : {}),
        }
      : scopePayload;

  let createdJob: ExportJobDTO;
  try {
    createdJob = await prisma.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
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
          scope: persistedScope as Prisma.InputJsonValue,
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

  return rows
    .filter((r) => {
      try {
        assertExportScopePermissions(actor, r.reportType, r.scope);
        return true;
      } catch {
        return false;
      }
    })
    .map((r) => mapExportJobToDTO(r, now));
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
  await assertWritesAllowed(options?.prisma, { now: options?.now });

  const parsed = retryExportJobSchema.safeParse({ exportJobId });
  if (!parsed.success) {
    throw new ExportValidationError('معرف طلب التصدير غير صالح.');
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();

  const { dto, previousStorageKey } = await prisma.$transaction(async (tx) => {
    await assertWritesAllowedInTx(tx, { now });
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
  if (!requestedSessionId || requestedSessionId.startsWith('rb:')) {
    throw new AuthenticationError('UNAUTHENTICATED', 'لا توجد جلسة نشطة مرتبطة بطلب التصدير.');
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
    throw new AuthorizationError('لم يعد الحساب مصرحاً له بتنفيذ التصدير.');
  }

  const twoFactorRecord = user.twoFactors?.[0];
  if (!twoFactorRecord || twoFactorRecord.verified === false) {
    throw new AuthenticationError('MFA_REQUIRED', 'يلزم استكمال التحقق الثنائي (TOTP) قبل تنفيذ التصدير.');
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
      rememberedBrowserSession: {
        select: {
          freshUntil: true,
          rememberedBrowser: {
            select: {
              id: true,
              userId: true,
              credentialVersion: true,
              createdAt: true,
              expiresAt: true,
              revokedAt: true,
            },
          },
        },
      },
    },
  });
  const nowMs = now.getTime();
  if (
    !session ||
    session.userId !== user.id ||
    session.expiresAt <= now ||
    session.credentialVersion !== user.credentialVersion
  ) {
    throw new AuthenticationError('SESSION_EXPIRED', 'انتهت صلاحية الجلسة أو تم إلغاؤها قبل تنفيذ التصدير.');
  }

  const linkedRb = session.rememberedBrowserSession?.rememberedBrowser;
  if (session.rememberedBrowserSession) {
    if (
      !linkedRb ||
      linkedRb.userId !== user.id ||
      linkedRb.credentialVersion !== user.credentialVersion ||
      !isRememberedBrowserWithinCap(linkedRb, nowMs)
    ) {
      throw new AuthenticationError(
        'SESSION_EXPIRED',
        'انتهت صلاحية المتصفح المتذكّر أو تم إلغاؤه قبل تنفيذ التصدير.'
      );
    }
  } else if (
    nowMs - session.createdAt.getTime() > MAX_SESSION_LIFETIME_MS ||
    nowMs - session.updatedAt.getTime() > INACTIVITY_TIMEOUT_MS
  ) {
    throw new AuthenticationError('SESSION_EXPIRED', 'انتهت صلاحية الجلسة أو تم إلغاؤها قبل تنفيذ التصدير.');
  }

  const credentialAccount = user.accounts?.[0];
  if (credentialAccount && session.createdAt.getTime() < credentialAccount.updatedAt.getTime()) {
    throw new AuthenticationError('SESSION_EXPIRED', 'تم تغيير كلمة المرور الخاصة بالحساب قبل تنفيذ التصدير.');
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
  shouldStop?: () => boolean;
  _faultInject?:
    | 'renderFailure'
    | 'beforeCommit'
    | 'afterCommitLostAck'
    | 'afterCommitLostAckAndVerifyFail';
  _onCsvChunkRead?: (chunkIndex: number, rowsSoFar: number) => Promise<void> | void;
  _injectCsvTransactionError?: (attempt: number) => Error | null;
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
  if (await isBackupWriteGateActive(prisma, options?.now)) {
    return {
      restoreMode: false,
      claimedCount: 0,
      succeededCount: 0,
      failedCount: 0,
      recoveredStaleCount: 0,
    };
  }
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

  let claimedCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let recoveredStaleCount = 0;

  for (let i = 0; i < maxJobs; i++) {
    if (options?.shouldStop?.()) {
      break;
    }
    const now = options?.now ?? new Date();
    const staleCutoff = new Date(now.getTime() - leaseDurationMs);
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
      if (await isBackupWriteGateActiveInTx(tx, { now })) {
        return { job: null, recoveredHere: 0 };
      }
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
            outputMode: claimedJob.format,
            _onCsvChunkRead: options?._onCsvChunkRead,
            _injectCsvTransactionError: options?._injectCsvTransactionError,
          }
        );

        if (reportData.kind === 'MATTER_ARCHIVE_ZIP' && reportData.exceedsArchiveLimit) {
          throw new ExportValidationError(
            reportData.exceedsDocumentCountLimit && !reportData.exceedsByteLimit
              ? `تجاوز عدد المستندات المختارة الحد الأقصى لأرشيف ZIP (${reportData.maxArchiveDocuments} مستند) عند إعادة التحقق.`
              : 'تجاوز الحجم الإجمالي لأرشيف القضية الحد الأقصى المسموح به (200 ميجابايت) عند إعادة التحقق.'
          );
        }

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

        const preWriteNow = options?.now ?? new Date();
        if (await isBackupWriteGateActive(prisma, preWriteNow)) {
          throw new MaintenanceWriteBlockedError();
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
          if (await isBackupWriteGateActiveInTx(tx, { now: readyAt })) {
            throw new MaintenanceWriteBlockedError();
          }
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
              where: {
                id: claimedJob!.jobRunId,
                lockedBy: workerId,
                status: 'RUNNING',
                leaseUntil: { gt: readyAt },
              },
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

        if (
          options?._faultInject === 'afterCommitLostAck' ||
          options?._faultInject === 'afterCommitLostAckAndVerifyFail'
        ) {
          throw new ExportRenderError('فقدان استجابة الشبكة بعد اعتماد حالة الجاهزية.');
        }

        succeededCount++;
      } catch (err) {
        if (writtenStorageKey) {
          let verifyState: 'CONFIRMED_COMMITTED' | 'CONFIRMED_UNREFERENCED' | 'UNKNOWN' = 'UNKNOWN';
          if (options?._faultInject === 'afterCommitLostAckAndVerifyFail') {
            verifyState = 'UNKNOWN';
          } else {
            try {
              const row = await prisma.exportJob.findUnique({
                where: { id: claimedJob!.id },
                select: { id: true, status: true, storageKey: true },
              });
              verifyState =
                row?.storageKey === writtenStorageKey
                  ? 'CONFIRMED_COMMITTED'
                  : 'CONFIRMED_UNREFERENCED';
            } catch {
              verifyState = 'UNKNOWN';
            }
          }

          if (verifyState === 'CONFIRMED_COMMITTED') {
            succeededCount++;
            continue;
          }
          if (verifyState === 'CONFIRMED_UNREFERENCED') {
            const gateActive = await isBackupWriteGateActive(prisma, options?.now ?? new Date()).catch(
              () => true
            );
            if (!gateActive) {
              await deleteExportArtifactIfExists({
                storageKey: writtenStorageKey,
                overrideRoot: options?.storageRoot,
              }).catch(() => {});
            }
          }
        }
        if (isMaintenanceWriteBlockedError(err)) {
          break;
        }
        const safeErr = toSafeExportErrorMessage(err);
        const failureAt = options?.now ?? new Date();
        try {
          await prisma.$transaction(async (tx) => {
            if (await isBackupWriteGateActiveInTx(tx, { now: failureAt })) {
              return;
            }
            let ownsLease = !claimedJob!.jobRunId;
            if (claimedJob!.jobRunId) {
              const updatedRun = await tx.jobRun.updateMany({
                where: {
                  id: claimedJob!.jobRunId,
                  lockedBy: workerId,
                  status: 'RUNNING',
                  leaseUntil: { gt: failureAt },
                },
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
        } catch {
          // Database unavailable during failure-status recording; stale recovery will handle if needed
        }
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

async function authorizeExportDownloadCommon(
  actor: Actor,
  exportJobId: string,
  options?: {
    prisma?: PrismaClient;
    now?: Date;
    storageRoot?: string;
    requestId?: string | null;
  }
) {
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
      where: {
        id: row.id,
        status: 'READY',
        storageKey: row.storageKey,
        expiresAt: { lte: now },
      },
      data: { status: 'EXPIRED' },
    });
    throw new ExportExpiredError();
  }

  return { prisma, now, row };
}

function buildExportDownloadHeaders(
  row: { id: string; reportType: ExportReportType; format: ExportFormat; fileName: string | null; mimeType: string | null },
  sizeBytes: number
): Record<string, string> {
  const fileName = row.fileName ?? buildDownloadFileName(row.reportType, row.format, row.id);
  const encodedFileName = encodeURIComponent(fileName);
  return {
    'Content-Type': row.mimeType ?? mimeTypeForFormat(row.format),
    'Content-Length': String(sizeBytes),
    'Content-Disposition': `attachment; filename="${fileName}"; filename*=UTF-8''${encodedFileName}`,
    'Accept-Ranges': 'none',
    'Cache-Control': 'private, no-store, max-age=0',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
  };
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
  const { prisma, now, row } = await authorizeExportDownloadCommon(actor, exportJobId, options);

  let bytes: Buffer;
  try {
    bytes = await readExportArtifactBytes({
      storageKey: row.storageKey!,
      expectedSizeBytes: row.sizeBytes,
      overrideRoot: options?.storageRoot,
    });
  } catch (err) {
    const fresh = await prisma.exportJob.findUnique({ where: { id: row.id }, select: { status: true } }).catch(() => null);
    if (fresh?.status === 'EXPIRED') {
      throw new ExportExpiredError();
    }
    throw err;
  }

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

  const headers = buildExportDownloadHeaders(row, bytes.byteLength);

  return {
    job: mapExportJobToDTO(row, now),
    bytes,
    headers,
  };
}

export async function authorizeExportDownloadStream(
  actor: Actor,
  exportJobId: string,
  options?: {
    prisma?: PrismaClient;
    now?: Date;
    storageRoot?: string;
    requestId?: string | null;
  }
) {
  const { prisma, now, row } = await authorizeExportDownloadCommon(actor, exportJobId, options);

  let opened: Awaited<ReturnType<typeof openExportArtifactStream>>;
  try {
    opened = await openExportArtifactStream({
      storageKey: row.storageKey!,
      expectedSizeBytes: row.sizeBytes,
      overrideRoot: options?.storageRoot,
    });
  } catch (err) {
    const fresh = await prisma.exportJob.findUnique({ where: { id: row.id }, select: { status: true } }).catch(() => null);
    if (fresh?.status === 'EXPIRED') {
      throw new ExportExpiredError();
    }
    throw err;
  }

  try {
    await recordAuditEvent(prisma, {
      userId: actor.id,
      action: 'DOWNLOAD_EXPORT',
      entityType: 'ExportJob',
      entityId: row.id,
      changedFields: {
        reportType: row.reportType,
        format: row.format,
        sizeBytes: opened.sizeBytes,
      },
      requestId: options?.requestId ?? null,
    });
  } catch (auditErr) {
    await opened.close().catch(() => {});
    throw auditErr;
  }

  return {
    job: mapExportJobToDTO(row, now),
    stream: opened.stream,
    close: opened.close,
    headers: buildExportDownloadHeaders(row, opened.sizeBytes),
  };
}

export interface CleanupExpiredExportsResult {
  restoreMode: boolean;
  expiredCount: number;
  deletedFilesCount: number;
  sweptTempCount: number;
  sweptOrphanCount: number;
}

export async function cleanupExpiredExports(options?: {
  prisma?: PrismaClient;
  now?: Date;
  storageRoot?: string;
  orphanGraceMs?: number;
}): Promise<CleanupExpiredExportsResult> {
  if (isWorkerDispatchDisabled()) {
    return {
      restoreMode: true,
      expiredCount: 0,
      deletedFilesCount: 0,
      sweptTempCount: 0,
      sweptOrphanCount: 0,
    };
  }

  const prisma = options?.prisma ?? getPrismaClient();
  const now = options?.now ?? new Date();
  if (await isBackupWriteGateActive(prisma, now)) {
    return {
      restoreMode: false,
      expiredCount: 0,
      deletedFilesCount: 0,
      sweptTempCount: 0,
      sweptOrphanCount: 0,
    };
  }
  const orphanGraceMs = options?.orphanGraceMs ?? 60 * 60 * 1000;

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
    if (await isBackupWriteGateActiveInTx(prisma, { now })) {
      return {
        restoreMode: false,
        expiredCount,
        deletedFilesCount,
        sweptTempCount: 0,
        sweptOrphanCount: 0,
      };
    }
    try {
      if (target.storageKey) {
        const removed = await deleteExportArtifactIfExists({
          storageKey: target.storageKey,
          overrideRoot: options?.storageRoot,
        });
        if (removed) {
          deletedFilesCount++;
        }
      }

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
      if (claimed.count > 0) {
        expiredCount++;
      }
    } catch {
      // Keep storageKey & cleanedUpAt untouched so next tick retries cleanup
    }
  }

  if (await isBackupWriteGateActiveInTx(prisma, { now })) {
    return {
      restoreMode: false,
      expiredCount,
      deletedFilesCount,
      sweptTempCount: 0,
      sweptOrphanCount: 0,
    };
  }
  const sweptTempCount = await sweepStaleExportTempFiles({
    overrideRoot: options?.storageRoot,
    now,
  });

  let sweptOrphanCount = 0;
  try {
    const readyArtifacts = await listReadyExportArtifacts(options?.storageRoot);
    const oldArtifacts = readyArtifacts.filter(
      (a) => now.getTime() - a.mtimeMs >= orphanGraceMs
    );
    if (oldArtifacts.length > 0) {
      const candidateKeys = oldArtifacts.map((a) => a.storageKey);
      const dbJobs = await prisma.exportJob.findMany({
        where: {
          OR: [
            { storageKey: { in: candidateKeys } },
            { status: 'GENERATING' },
          ],
        },
        select: { storageKey: true, status: true },
      });
      const hasGeneratingJob = dbJobs.some((j) => j.status === 'GENERATING');
      if (!hasGeneratingJob) {
        const referencedKeys = new Set(
          dbJobs.map((j) => j.storageKey).filter((k): k is string => Boolean(k))
        );
        for (const artifact of oldArtifacts) {
          if (await isBackupWriteGateActiveInTx(prisma, { now })) {
            break;
          }
          if (!referencedKeys.has(artifact.storageKey)) {
            const removed = await deleteExportArtifactIfExists({
              storageKey: artifact.storageKey,
              overrideRoot: options?.storageRoot,
            }).catch(() => false);
            if (removed) {
              sweptOrphanCount++;
            }
          }
        }
      }
    }
  } catch {
    // DB query or filesystem check failed; fail closed and preserve artifacts
  }

  return {
    restoreMode: false,
    expiredCount,
    deletedFilesCount,
    sweptTempCount,
    sweptOrphanCount,
  };
}