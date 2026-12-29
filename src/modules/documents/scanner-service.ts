import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { getEnv, isRestoreModeEnvActive, redactErrorMessage } from '@/lib/env';
import {
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
} from '@/lib/idempotency';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor, Permission } from '@/modules/identity/types';
import {
  assertWritesAllowed,
  assertWritesAllowedInTx,
  isBackupWriteGateActive,
} from '@/modules/operations/backup-gate';
import {
  DEFAULT_EPHEMERAL_GRANT_TTL_MS,
  ScannerAdapterError,
  assertSimulatorAllowed,
  assembleScannedPagesToPdfFile,
  createConfiguredScannerAdapter,
  estimatePdfAssemblyOverheadBytes,
  generatePairingSecretHash,
  resolveScannerRuntimePolicy,
  type ScannerDeviceAdapter,
  type ScannerDeviceCapabilities,
  type ScannerFaultCode,
  type ScannerRotation,
  type ScannerRuntimePolicy,
} from '@/modules/scanner';
import { getRuntimeNodeEnv } from '@/modules/scanner/release-guard';
import { detectDocumentMimeFromBytes, sanitizeDisplayFilename } from './content-validator';
import {
  beginUpload,
  getDocumentDetail,
  getUploadAttempt,
  finalizeUpload,
  uploadAttemptBytes,
  type DocumentServiceOptions,
} from './document-service';
import { createLocalDocumentStorage } from './document-storage';
import {
  ConcurrencyConflictError,
  CrossMatterLinkForbiddenError,
  DocumentNotFoundError,
  DocumentScanPolicyUnavailableError,
  DocumentValidationError,
  DuplicateChecksumWarningError,
  MAX_DOCUMENT_BYTES,
  UnauthorizedError,
  type DocumentDTO,
} from './document-types';
import type { ScanPolicyMode } from './scan-policy';
import {
  deleteScannerAssembledPdfFiles,
  deleteScannerJobOwnedFiles,
  deleteScannerJobPayloadFiles,
  deleteScannerPageFile,
  listRemoteDeviceIds,
  listScannerJobIds,
  listScannerPairingIds,
  openScannerPagePreview,
  readRemoteDeviceRecord,
  readScannerJobRecord,
  readScannerPairingRecord,
  resolveScannerAssembledPdfPath,
  resolveScannerPageFilePath,
  sweepExpiredScannerStaging,
  withScannerFileLock,
  writeScannerJobRecord,
  writeScannerPageBytes,
  writeScannerPairingRecord,
  type OpenedScannerPagePreview,
  type StoredRemoteDeviceRecord,
  type StoredScannerJobRecord,
  type StoredScannerPageRecord,
  type StoredScannerPairingRecord,
} from './scanner-storage';
import {
  findActiveRemoteDeviceForActor,
  findPendingRemoteChallengeForActor,
  isRemoteHelperOnline,
  mapRemoteDeviceSummary,
  mapRemoteDeviceToPairingDTO,
  reconcileRemoteHelperJobs,
  revokeRemoteDevice,
} from './scanner-remote-service';
import {
  SCANNER_DEFAULT_STALE_MS,
  SCANNER_JOB_TTL_MS,
  SCANNER_MAX_PAGES_PER_JOB,
  SCANNER_MAX_TOTAL_BYTES,
  SCANNER_PAIRING_TTL_MS,
  ScannerDeviceError,
  ScannerDisabledError,
  ScannerJobBindingMismatchError,
  ScannerJobNotFoundError,
  ScannerPageMutationError,
  ScannerPairingRequiredError,
  ScannerTransientStorageError,
  cancelScanJobSchema,
  captureScanBatchSchema,
  createScanJobSchema,
  finalizeScanJobSchema,
  mutateScanPagesSchema,
  pairScannerSchema,
  type CancelScanJobInput,
  type CaptureScanBatchInput,
  type CreateScanJobInput,
  type FinalizeScanJobInput,
  type FinalizeScanJobResultDTO,
  type MutateScanPagesInput,
  type PairScannerInput,
  type ScannerJobDTO,
  type ScannerJobSettingsDTO,
  type ScannerJobState,
  type ScannerPageDTO,
  type ScannerPairingDTO,
  type ScannerStatusDTO,
} from './scanner-types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare global {
  var __diwan_scanner_job_locks: Set<string> | undefined;
}

function getJobLockSet(): Set<string> {
  if (!globalThis.__diwan_scanner_job_locks) {
    globalThis.__diwan_scanner_job_locks = new Set<string>();
  }
  return globalThis.__diwan_scanner_job_locks;
}

async function withJobLock<T>(
  jobId: string,
  fn: () => Promise<T>,
  storageOpts?: { storageRoot?: string }
): Promise<T> {
  const locks = getJobLockSet();
  if (locks.has(jobId)) {
    throw new IdempotencyConcurrentConflictError(
      'توجد عملية جارية حالياً على جلسة المسح الضوئي نفسها. يرجى الانتظار قليلاً.'
    );
  }
  locks.add(jobId);
  try {
    return await withScannerFileLock(`job:${jobId}`, fn, storageOpts);
  } finally {
    locks.delete(jobId);
  }
}

export interface ScannerServiceOptions {
  adapter?: ScannerDeviceAdapter;
  storageRoot?: string;
  db?: PrismaClient;
  scanPolicyMode?: ScanPolicyMode | string;
  now?: Date;
  origin?: string | null;
  nodeEnvOverride?: string;
  adapterModeOverride?: string;
  signal?: AbortSignal;
}

export interface RecoverScannerJobsOptions {
  storageRoot?: string;
  db?: PrismaClient;
  now?: Date;
  staleMs?: number;
}

export interface RecoverScannerJobsResult {
  skipped: boolean;
  reason?: string;
  interruptedCount: number;
  finalizedRecoveredCount: number;
  revertedFinalizingCount: number;
  expiredSweepDeletedJobs: number;
  expiredSweepDeletedPairings: number;
}

export interface ScannerPagePreviewResult {
  page: ScannerPageDTO;
  mimeType: 'image/png' | 'image/jpeg';
  sizeBytes: number;
  sha256: string;
  openStream: () => Promise<Readable>;
  close: () => Promise<void>;
}

function getDb(options?: { db?: PrismaClient }): PrismaClient {
  return options?.db ?? getPrismaClient();
}

function getNow(options?: { now?: Date }): Date {
  return options?.now ?? new Date();
}

function buildDocServiceOptions(options?: ScannerServiceOptions): DocumentServiceOptions {
  return {
    now: options?.now,
    prismaOverride: options?.db,
    storage: options?.storageRoot ? createLocalDocumentStorage(options.storageRoot) : undefined,
  };
}

function assertActorAuthorized(actor: Actor | null | undefined, permission: Permission): Actor {
  if (!actor || !actor.id || !actor.role || !actor.sessionId) {
    throw new UnauthorizedError('يجب تسجيل الدخول للوصول إلى المسح الضوئي.');
  }
  assertAuthorized(actor, permission);
  return actor;
}

function assertValidUuid(value: string, label: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new DocumentValidationError(`معرف ${label} غير صالح.`);
  }
  return value.toLowerCase();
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
    throw new DocumentValidationError(fallbackMessage, fieldErrors);
  }
  return parsed.data;
}

function resolveRequestOriginForService(
  options: ScannerServiceOptions | undefined,
  requireOrigin: boolean
): string {
  if (options?.origin !== undefined) {
    if (!options.origin || typeof options.origin !== 'string') {
      throw new ScannerJobBindingMismatchError(
        'مصدر الطلب غير موثوق أو مفقود.',
        'FORBIDDEN',
        403
      );
    }
    try {
      const parsed = new URL(options.origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('invalid protocol');
      }
      if (options.origin !== parsed.origin) {
        throw new Error('non-canonical origin');
      }
      return parsed.origin;
    } catch {
      throw new ScannerJobBindingMismatchError('مصدر الطلب غير صالح.', 'FORBIDDEN', 403);
    }
  }

  if (requireOrigin) {
    try {
      return new URL(getEnv().BETTER_AUTH_URL).origin;
    } catch {
      const fallback = (process.env.BETTER_AUTH_URL ?? '').trim();
      if (fallback) {
        try {
          return new URL(fallback).origin;
        } catch {
          // fall through
        }
      }
      if ((options?.nodeEnvOverride ?? getRuntimeNodeEnv()) === 'test') {
        return 'http://127.0.0.1:3000';
      }
      throw new ScannerJobBindingMismatchError('مصدر الطلب غير متاح للتحقق.', 'FORBIDDEN', 403);
    }
  }

  return '';
}

function isPolicyModeEnabled(policy: ScannerRuntimePolicy): boolean {
  if (!policy.enabled) {
    return false;
  }
  if (policy.mode === 'simulator') {
    return policy.isSyntheticSimulator;
  }
  if (policy.mode === 'ricoh_twain_helper' || policy.mode === 'remote_windows_helper') {
    return !policy.isSyntheticSimulator;
  }
  return false;
}

async function resolvePolicyAndAdapter(options?: ScannerServiceOptions): Promise<{
  policy: ScannerRuntimePolicy;
  adapter: ScannerDeviceAdapter;
  device: ScannerDeviceCapabilities;
}> {
  const policy = resolveScannerRuntimePolicy({
    nodeEnvOverride: options?.nodeEnvOverride,
    adapterModeOverride: options?.adapterModeOverride,
  });

  if (options?.adapter) {
    const device = await options.adapter.getCapabilities();
    if (device.isSynthetic) {
      try {
        assertSimulatorAllowed({ nodeEnvOverride: options.nodeEnvOverride });
      } catch (err) {
        const msg =
          err instanceof ScannerAdapterError ? err.messageAr : policy.messageAr;
        throw new ScannerDisabledError(msg, 'SIMULATOR_FORBIDDEN_IN_RELEASE');
      }
      if (!policy.enabled || policy.mode !== 'simulator' || !policy.isSyntheticSimulator) {
        throw new ScannerDisabledError(policy.messageAr, policy.reasonCode);
      }
    } else if (
      policy.enabled &&
      (policy.mode === 'ricoh_twain_helper' || policy.mode === 'remote_windows_helper') &&
      policy.isSyntheticSimulator
    ) {
      throw new ScannerDisabledError(policy.messageAr, policy.reasonCode);
    }
    return { policy, adapter: options.adapter, device };
  }

  const adapter = createConfiguredScannerAdapter(policy, {
    nodeEnvOverride: options?.nodeEnvOverride,
  });
  const device = await adapter.getCapabilities();
  if (device.isSynthetic) {
    try {
      assertSimulatorAllowed({ nodeEnvOverride: options?.nodeEnvOverride });
    } catch (err) {
      const msg =
        err instanceof ScannerAdapterError ? err.messageAr : policy.messageAr;
      throw new ScannerDisabledError(msg, 'SIMULATOR_FORBIDDEN_IN_RELEASE');
    }
    if (!policy.enabled || policy.mode !== 'simulator' || !policy.isSyntheticSimulator) {
      throw new ScannerDisabledError(policy.messageAr, policy.reasonCode);
    }
  }
  return { policy, adapter, device };
}

function assertPolicyEnabled(policy: ScannerRuntimePolicy): void {
  if (!isPolicyModeEnabled(policy)) {
    throw new ScannerDisabledError(policy.messageAr, policy.reasonCode);
  }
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
  const docket = proceeding.numberText
    ? `${proceeding.numberText}${proceeding.yearLabel ? ` / ${proceeding.yearLabel}` : ''}`
    : 'الرقم غير مستكمل';
  return `${court} — ${docket}`;
}

async function assertLiveMatterAndProceeding(
  db: PrismaClient,
  matterId: string,
  proceedingId: string | null
): Promise<{
  matterFileCode: string;
  matterTitle: string;
  proceedingLabel: string | null;
}> {
  const matter = await db.matter.findUnique({
    where: { id: matterId },
    select: { id: true, fileCode: true, title: true, status: true, archivedAt: true },
  });
  if (!matter) {
    throw new DocumentNotFoundError('ملف القضية المحدد غير موجود.');
  }
  if (matter.archivedAt !== null || matter.status === 'ARCHIVED') {
    throw new DocumentValidationError('لا يمكن تنفيذ المسح الضوئي على ملف قضية مؤرشف.');
  }

  let proceedingLabel: string | null = null;
  if (proceedingId) {
    const proceeding = await db.proceeding.findUnique({
      where: { id: proceedingId },
      select: {
        id: true,
        matterId: true,
        numberText: true,
        yearLabel: true,
        archivedAt: true,
        court: { select: { name: true } },
      },
    });
    if (!proceeding) {
      throw new DocumentNotFoundError('القيد القضائي المحدد غير موجود.');
    }
    if (proceeding.matterId !== matterId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط جلسة المسح الضوئي بقيد قضائي يتبع ملف قضية آخر.'
      );
    }
    if (proceeding.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن تنفيذ المسح الضوئي على قيد قضائي مؤرشف.');
    }
    proceedingLabel = buildProceedingLabel(proceeding);
  }

  return {
    matterFileCode: matter.fileCode,
    matterTitle: matter.title,
    proceedingLabel,
  };
}

async function lookupMatterDisplay(
  db: PrismaClient,
  matterId: string,
  proceedingId: string | null
): Promise<{
  matterFileCode: string;
  matterTitle: string;
  proceedingLabel: string | null;
}> {
  const [matter, proceeding] = await Promise.all([
    db.matter.findUnique({
      where: { id: matterId },
      select: { fileCode: true, title: true },
    }),
    proceedingId
      ? db.proceeding.findUnique({
          where: { id: proceedingId },
          select: {
            numberText: true,
            yearLabel: true,
            court: { select: { name: true } },
          },
        })
      : Promise.resolve(null),
  ]);
  return {
    matterFileCode: matter?.fileCode ?? '',
    matterTitle: matter?.title ?? '',
    proceedingLabel: buildProceedingLabel(proceeding),
  };
}

function mapPairingToDTO(record: StoredScannerPairingRecord): ScannerPairingDTO {
  return {
    pairingId: record.pairingId,
    deviceId: record.deviceId,
    displayName: record.displayName,
    model: record.model,
    transport: record.transport,
    isSynthetic: record.isSynthetic,
    status: record.status,
    pairedAt: record.pairedAt,
    expiresAt: record.expiresAt,
  };
}

function mapPageToDTO(jobId: string, page: StoredScannerPageRecord): ScannerPageDTO {
  return {
    id: page.id,
    pageNumber: page.pageNumber,
    orderIndex: page.orderIndex,
    mimeType: page.mimeType,
    widthPx: page.widthPx,
    heightPx: page.heightPx,
    dpi: page.dpi,
    colorMode: page.colorMode,
    source: page.source,
    rotation: page.rotation,
    sizeBytes: page.sizeBytes,
    sha256: page.sha256,
    createdAt: page.createdAt,
    previewUrl: `/api/documents/scanner/jobs/${jobId}/pages/${page.id}/preview`,
  };
}

async function mapJobToDTO(
  db: PrismaClient,
  record: StoredScannerJobRecord,
  finalizedDocument: DocumentDTO | null,
  stateOverride?: ScannerJobState
): Promise<ScannerJobDTO> {
  const display = await lookupMatterDisplay(db, record.matterId, record.proceedingId);
  const sortedPages = [...record.pages].sort((a, b) => a.orderIndex - b.orderIndex);
  return {
    jobId: record.jobId,
    state: stateOverride ?? record.state,
    version: record.version,
    actorId: record.actorId,
    matterId: record.matterId,
    matterFileCode: display.matterFileCode,
    matterTitle: display.matterTitle,
    proceedingId: record.proceedingId,
    proceedingLabel: display.proceedingLabel,
    deviceId: record.deviceId,
    pairingId: record.pairingId,
    isSynthetic: record.isSynthetic,
    settings: record.settings,
    pages: sortedPages.map((p) => mapPageToDTO(record.jobId, p)),
    totalPageBytes: record.totalPageBytes,
    maxTotalBytes: record.maxTotalBytes,
    maxPages: record.maxPages,
    warnings: record.warnings,
    lastError: record.lastError,
    finalizedDocument,
    finalizedDocumentId: record.finalizedDocumentId,
    finalizeIdempotencyKey: record.finalizeIdempotencyKey,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    remoteBatch: record.remoteBatch
      ? {
          batchId: record.remoteBatch.batchId,
          maxPages: record.remoteBatch.maxPages,
          capturedCount: record.remoteBatch.capturedCount,
          expectedCount: record.remoteBatch.expectedCount,
          leaseExpiresAt: record.remoteBatch.leaseExpiresAt,
        }
      : null,
  };
}

function assertPairingOwned(
  record: StoredScannerPairingRecord,
  actor: Actor,
  origin: string | null | undefined
): void {
  if (record.actorId !== actor.id || record.sessionId !== actor.sessionId) {
    throw new ScannerJobBindingMismatchError(
      'اقتران الماسح الضوئي خاص بجلسة أو مستخدم آخر.',
      'FORBIDDEN',
      403
    );
  }
  if (origin === null || (origin !== undefined && record.origin !== origin)) {
    throw new ScannerJobBindingMismatchError(
      'مصدر الطلب لا يطابق مصدر اقتران الماسح الضوئي.',
      'FORBIDDEN',
      403
    );
  }
}

function assertJobOwned(
  job: StoredScannerJobRecord,
  actor: Actor,
  origin: string | null | undefined
): void {
  if (job.actorId !== actor.id) {
    throw new ScannerJobBindingMismatchError(
      'غير مصرح بالوصول إلى جلسة مسح ضوئي تخص مستخدماً آخر.',
      'FORBIDDEN',
      403
    );
  }
  if (job.transport === 'REMOTE_WINDOWS_HELPER') {
    if (actor.role !== 'OWNER') {
      throw new ScannerJobBindingMismatchError(
        'غير مصرح بالوصول إلى جلسة المسح البعيد.',
        'FORBIDDEN',
        403
      );
    }
  } else if (job.sessionId !== actor.sessionId) {
    throw new ScannerJobBindingMismatchError(
      'جلسة المسح الضوئي مرتبطة بجلسة دخول أخرى. يرجى بدء جلسة مسح جديدة.',
      'FORBIDDEN',
      403
    );
  }
  if (origin === null || (origin !== undefined && job.origin !== origin)) {
    throw new ScannerJobBindingMismatchError(
      'مصدر الطلب لا يطابق مصدر جلسة المسح الضوئي.',
      'FORBIDDEN',
      403
    );
  }
}

function assertExpectedJobBindings(
  job: StoredScannerJobRecord,
  expected: {
    expectedMatterId: string;
    expectedProceedingId?: string | null;
    expectedJobVersion?: number;
    expectedPageCount?: number;
  }
): void {
  if (expected.expectedMatterId !== job.matterId) {
    throw new ScannerJobBindingMismatchError(
      'ملف القضية المرسل لا يطابق الملف المرتبط بجلسة المسح الضوئي.',
      'SCANNER_JOB_BINDING_MISMATCH',
      409
    );
  }
  if ((expected.expectedProceedingId ?? null) !== job.proceedingId) {
    throw new ScannerJobBindingMismatchError(
      'القيد القضائي المرسل لا يطابق القيد المرتبط بجلسة المسح الضوئي.',
      'SCANNER_JOB_BINDING_MISMATCH',
      409
    );
  }
  if (
    expected.expectedJobVersion !== undefined &&
    expected.expectedJobVersion !== job.version
  ) {
    throw new ConcurrencyConflictError(
      'تم تعديل حالة جلسة المسح الضوئي من طلب آخر. يرجى تحديث الحالة وإعادة المحاولة.'
    );
  }
  if (
    expected.expectedPageCount !== undefined &&
    expected.expectedPageCount !== job.pages.length
  ) {
    throw new ConcurrencyConflictError(
      'تغير عدد صفحات جلسة المسح الضوئي. يرجى مراجعة الصفحات الحالية وإعادة المحاولة.'
    );
  }
}

function isPairingActive(record: StoredScannerPairingRecord, nowMs: number): boolean {
  if (record.status !== 'PAIRED') return false;
  const expiresMs = Date.parse(record.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

async function findActivePairingForActor(
  actor: Actor,
  origin: string | null | undefined,
  deviceId: string | null,
  nowMs: number,
  storageOpts: { storageRoot?: string }
): Promise<StoredScannerPairingRecord | null> {
  if (origin === null) {
    return null;
  }
  const pairingIds = await listScannerPairingIds(storageOpts);
  let best: StoredScannerPairingRecord | null = null;
  for (const id of pairingIds) {
    const record = await readScannerPairingRecord(id, storageOpts);
    if (!record || !isPairingActive(record, nowMs)) continue;
    if (record.actorId !== actor.id || record.sessionId !== actor.sessionId) continue;
    if (origin !== undefined && record.origin !== origin) continue;
    if (deviceId && record.deviceId !== deviceId) continue;
    if (!best || Date.parse(record.pairedAt) > Date.parse(best.pairedAt)) {
      best = record;
    }
  }
  return best;
}

async function requireActivePairing(
  pairingId: string,
  actor: Actor,
  origin: string,
  deviceId: string,
  nowMs: number,
  storageOpts: { storageRoot?: string }
): Promise<StoredScannerPairingRecord> {
  const record = await readScannerPairingRecord(pairingId, storageOpts);
  if (!record) {
    throw new ScannerPairingRequiredError(
      'الماسح الضوئي غير مقترن بهذه الجلسة أو انتهى الاقتران.'
    );
  }
  assertPairingOwned(record, actor, origin);
  if (!isPairingActive(record, nowMs)) {
    throw new ScannerPairingRequiredError(
      'تم إلغاء اقتران الماسح الضوئي أو انتهت صلاحيته. يرجى إعادة الإقران.'
    );
  }
  if (record.deviceId !== deviceId) {
    throw new ScannerPairingRequiredError(
      'الاقتران الحالي لا يطابق الماسح الضوئي المتاح حالياً.'
    );
  }
  return record;
}

function validateSettingsAgainstDevice(
  settings: ScannerJobSettingsDTO,
  device: ScannerDeviceCapabilities,
  pageCount?: number
): void {
  if (settings.duplex && !device.supportsDuplex) {
    throw new ScannerDeviceError(
      'UNSUPPORTED_CAPABILITY',
      'جهاز Ricoh Aficio SP 3500SF لا يدعم المسح على الوجهين تلقائياً (مُغذّي أحادي الوجه فقط).',
      false
    );
  }
  if (!device.supportedSources.includes(settings.source)) {
    throw new ScannerDeviceError('UNSUPPORTED_CAPABILITY', 'مصدر المسح المطلوب غير مدعوم.', false);
  }
  if (!device.supportedColorModes.includes(settings.colorMode)) {
    throw new ScannerDeviceError('UNSUPPORTED_CAPABILITY', 'وضع الألوان المطلوب غير مدعوم.', false);
  }
  if (!device.supportedDpis.includes(settings.dpi)) {
    throw new ScannerDeviceError('UNSUPPORTED_CAPABILITY', 'دقة المسح (DPI) المطلوبة غير مدعومة.', false);
  }
  if (!device.supportedPaperSizes.includes(settings.paperSize)) {
    throw new ScannerDeviceError('UNSUPPORTED_CAPABILITY', 'مقاس الورق المطلوب غير مدعوم.', false);
  }
  if (settings.source === 'FLATBED' && settings.paperSize === 'LEGAL') {
    throw new ScannerDeviceError(
      'UNSUPPORTED_CAPABILITY',
      'الزجاج المسطح لجهاز SP 3500SF يدعم حتى مقاس A4/Letter فقط ولا يدعم مقاس Legal.',
      false
    );
  }
  if (pageCount !== undefined) {
    if (settings.source === 'FLATBED' && pageCount !== 1) {
      throw new ScannerDeviceError(
        'UNSUPPORTED_CAPABILITY',
        'الزجاج المسطح يمسح ورقة واحدة فقط في كل عملية.',
        false
      );
    }
    if (
      settings.source === 'ADF' &&
      (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > device.maxAdfSheets)
    ) {
      throw new ScannerDeviceError(
        'UNSUPPORTED_CAPABILITY',
        `سعة المُغذّي التلقائي (ADF) هي من 1 إلى ${device.maxAdfSheets} ورقة أحادية الوجه لكل عملية سحب.`,
        false
      );
    }
  }
}

function buildSafeScanFilename(title: string, jobId: string): string {
  const asciiSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  const base = asciiSlug || 'scan';
  const candidate = `${base}-${jobId.slice(0, 8)}.pdf`;
  return sanitizeDisplayFilename(candidate).displayFilename;
}

function computeFinalizeMetadataPayload(
  matterId: string,
  proceedingId: string | null,
  input: {
    title: string;
    documentType: string;
    documentDate?: string | null;
    description?: string | null;
    tags: string[];
    originalLocation?: string | null;
    originalPresent: string;
    sensitivity: string;
  }
) {
  const normalizedTags = Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)));
  return {
    matterId,
    proceedingId,
    title: input.title,
    documentType: input.documentType,
    documentDate: input.documentDate ?? null,
    description: input.description || null,
    tags: normalizedTags,
    originalLocation: input.originalLocation || null,
    originalPresent: input.originalPresent,
    sensitivity: input.sensitivity,
  };
}

function computeFinalizeRequestHash(
  matterId: string,
  proceedingId: string | null,
  input: {
    title: string;
    documentType: string;
    documentDate?: string | null;
    description?: string | null;
    tags: string[];
    originalLocation?: string | null;
    originalPresent: string;
    sensitivity: string;
  },
  orderedPages: StoredScannerPageRecord[]
): string {
  const canonical = JSON.stringify({
    ...computeFinalizeMetadataPayload(matterId, proceedingId, input),
    pages: orderedPages.map((p) => ({
      id: p.id,
      pageNumber: p.pageNumber,
      orderIndex: p.orderIndex,
      rotation: p.rotation,
      sha256: p.sha256,
    })),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function computePageSnapshotHash(orderedPages: StoredScannerPageRecord[]): string {
  const canonical = JSON.stringify(
    orderedPages.map((p) => ({
      id: p.id,
      pageNumber: p.pageNumber,
      orderIndex: p.orderIndex,
      rotation: p.rotation,
      sha256: p.sha256,
    }))
  );
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function buildDeterministicUploadKeys(
  jobId: string,
  clientIdempotencyKey: string,
  pageSnapshotHash: string
): { beginIdemKey: string; finalizeIdemKey: string } {
  const digest = crypto
    .createHash('sha256')
    .update(`${jobId}:${clientIdempotencyKey}:${pageSnapshotHash}`, 'utf8')
    .digest('hex');
  return {
    beginIdemKey: `scan-b:${digest}`,
    finalizeIdemKey: `scan-f:${digest}`,
  };
}

async function canMutateStagingFiles(
  db: PrismaClient,
  now: Date
): Promise<boolean> {
  if (isRestoreModeEnvActive()) {
    return false;
  }
  try {
    return !(await isBackupWriteGateActive(db, now));
  } catch {
    return false;
  }
}

async function recordScannerAudit(
  db: PrismaClient,
  now: Date,
  params: {
    userId: string;
    action: string;
    entityType: string;
    entityId: string;
    changedFields: Record<string, unknown>;
  }
): Promise<void> {
  await db.$transaction(async (tx) => {
    await assertWritesAllowedInTx(tx, { now, blockInRestoreMode: true });
    await recordAuditEvent(tx, {
      userId: params.userId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      changedFields: params.changedFields,
    });
  });
}

async function reconcileSingleJobIfStale(
  db: PrismaClient,
  job: StoredScannerJobRecord,
  now: Date,
  staleMs: number,
  storageOpts: { storageRoot?: string }
): Promise<{
  record: StoredScannerJobRecord;
  outcome: 'UNCHANGED' | 'INTERRUPTED' | 'FINALIZED' | 'REVERTED_FINALIZING';
}> {
  if (getJobLockSet().has(job.jobId)) {
    return { record: job, outcome: 'UNCHANGED' };
  }
  const updatedMs = Date.parse(job.updatedAt);
  const ageMs = Number.isFinite(updatedMs) ? now.getTime() - updatedMs : staleMs;
  if (ageMs < staleMs) {
    return { record: job, outcome: 'UNCHANGED' };
  }

  if (job.state === 'CAPTURING') {
    const next: StoredScannerJobRecord = {
      ...job,
      state: 'INTERRUPTED',
      version: job.version + 1,
      lastError: {
        code: 'DISCONNECT_DURING_TRANSFER',
        messageAr:
          'توقفت عملية المسح بشكل غير متوقع قبل اكتمالها. تم حفظ الصفحات السابقة ويمكنك إعادة المحاولة.',
        retryable: true,
      },
      updatedAt: now.toISOString(),
    };
    await writeScannerJobRecord(next, storageOpts);
    return { record: next, outcome: 'INTERRUPTED' };
  }

  if (job.state === 'FINALIZING') {
    if (job.finalizeAttemptId) {
      const attempt = await db.uploadAttempt.findUnique({
        where: { id: job.finalizeAttemptId },
        select: { id: true, status: true, documentId: true },
      });
      if (attempt?.status === 'FINALIZED' && attempt.documentId) {
        const nextExpiresAt = new Date(
          Math.max(Date.parse(job.expiresAt) || 0, now.getTime() + SCANNER_JOB_TTL_MS)
        ).toISOString();
        const finalized: StoredScannerJobRecord = {
          ...job,
          state: 'FINALIZED',
          version: job.version + 1,
          pages: [],
          totalPageBytes: 0,
          finalizedDocumentId: attempt.documentId,
          lastError: null,
          expiresAt: nextExpiresAt,
          updatedAt: now.toISOString(),
        };
        await writeScannerJobRecord(finalized, storageOpts);
        await deleteScannerJobPayloadFiles(job.jobId, storageOpts);
        return { record: finalized, outcome: 'FINALIZED' };
      }
    }

    await deleteScannerAssembledPdfFiles(job.jobId, storageOpts);
    const reverted: StoredScannerJobRecord = {
      ...job,
      state: job.pages.length > 0 ? 'READY_FOR_REVIEW' : 'OPEN',
      version: job.version + 1,
      lastError: {
        code: 'DISCONNECT_DURING_TRANSFER',
        messageAr:
          'توقفت عملية اعتماد المستند قبل اكتمالها. يمكنك إعادة المحاولة بأمان دون إنشاء نسخة مكررة.',
        retryable: true,
      },
      updatedAt: now.toISOString(),
    };
    await writeScannerJobRecord(reverted, storageOpts);
    return { record: reverted, outcome: 'REVERTED_FINALIZING' };
  }

  return { record: job, outcome: 'UNCHANGED' };
}

function validateAndComputeBatchTotal(
  pages: Array<{
    pageNumber: number;
    mimeType: 'image/png' | 'image/jpeg';
    bytes: Buffer;
    widthPx: number;
    heightPx: number;
    dpi: number;
    colorMode: ScannerJobSettingsDTO['colorMode'];
    source: ScannerJobSettingsDTO['source'];
    sha256: string;
  }>,
  existingCount: number,
  existingTotalBytes: number,
  replacedPageSizeBytes = 0
): {
  validated: Array<{
    pageNumber: number;
    mimeType: 'image/png' | 'image/jpeg';
    extension: 'png' | 'jpg';
    bytes: Buffer;
    widthPx: number;
    heightPx: number;
    dpi: number;
    colorMode: ScannerJobSettingsDTO['colorMode'];
    source: ScannerJobSettingsDTO['source'];
    sha256: string;
  }>;
  batchBytes: number;
} {
  if (existingCount + pages.length > SCANNER_MAX_PAGES_PER_JOB) {
    throw new DocumentValidationError(
      `إجمالي صفحات الجلسة يتجاوز الحد الأقصى المسموح به (${SCANNER_MAX_PAGES_PER_JOB} صفحة).`
    );
  }

  let batchBytes = 0;
  const validated: Array<{
    pageNumber: number;
    mimeType: 'image/png' | 'image/jpeg';
    extension: 'png' | 'jpg';
    bytes: Buffer;
    widthPx: number;
    heightPx: number;
    dpi: number;
    colorMode: ScannerJobSettingsDTO['colorMode'];
    source: ScannerJobSettingsDTO['source'];
    sha256: string;
  }> = [];

  for (const page of pages) {
    if (!Buffer.isBuffer(page.bytes) || page.bytes.byteLength === 0) {
      throw new ScannerDeviceError(
        'CORRUPT_PAGE_BYTES',
        'تم استلام صفحة فارغة أو تالفة من الماسح الضوئي وتم رفضها.',
        false
      );
    }
    const detectedMime = detectDocumentMimeFromBytes(page.bytes);
    if (
      (detectedMime !== 'image/png' && detectedMime !== 'image/jpeg') ||
      detectedMime !== page.mimeType
    ) {
      throw new ScannerDeviceError(
        'CORRUPT_PAGE_BYTES',
        'بيانات الصفحة المستلمة من الماسح الضوئي تالفة أو لا تطابق صيغة صورة صالحة (PNG/JPEG).',
        false
      );
    }
    batchBytes += page.bytes.byteLength;
    const computedSha = crypto.createHash('sha256').update(page.bytes).digest('hex');
    validated.push({
      pageNumber: page.pageNumber,
      mimeType: detectedMime,
      extension: detectedMime === 'image/png' ? 'png' : 'jpg',
      bytes: page.bytes,
      widthPx: page.widthPx,
      heightPx: page.heightPx,
      dpi: page.dpi,
      colorMode: page.colorMode,
      source: page.source,
      sha256: computedSha,
    });
  }

  const nextPageCount = existingCount + pages.length;
  const reservedOverhead = estimatePdfAssemblyOverheadBytes(nextPageCount);
  const nextTotalBytes = existingTotalBytes - replacedPageSizeBytes + batchBytes;
  if (nextTotalBytes + reservedOverhead > SCANNER_MAX_TOTAL_BYTES) {
    throw new ScannerDeviceError(
      'OVERSIZED_PAGE',
      'حجم الصفحات مع مساحة تجميع ملف PDF يتجاوز الحد الأقصى المسموح به (25 ميجابايت). يرجى تقسيم المستند إلى دفعات أصغر (من 5 إلى 10 صفحات لكل مستند PDF) أو خفض الدقة.',
      false
    );
  }

  return { validated, batchBytes };
}

function toSafeDeviceError(err: unknown): {
  code: ScannerFaultCode;
  messageAr: string;
  retryable: boolean;
  capturedBeforeError?: number;
} {
  if (err instanceof ScannerAdapterError) {
    return {
      code: err.code,
      messageAr: redactErrorMessage(err.messageAr, 300),
      retryable: err.retryable,
      capturedBeforeError: err.capturedBeforeError,
    };
  }
  if (err instanceof ScannerDeviceError) {
    return {
      code: err.faultCode,
      messageAr: redactErrorMessage(err.message, 300),
      retryable: err.retryable,
      capturedBeforeError: err.capturedBeforeError,
    };
  }
  return {
    code: 'DISCONNECT_DURING_TRANSFER',
    messageAr: 'حدث خطأ غير متوقع أثناء التواصل مع الماسح الضوئي.',
    retryable: true,
  };
}

export async function getScannerStatus(
  actor: Actor,
  options?: ScannerServiceOptions
): Promise<ScannerStatusDTO> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const now = getNow(options);
  const db = getDb(options);
  const { policy, device } = await resolvePolicyAndAdapter(options);
  const origin = options?.origin;
  const storageOpts = { storageRoot: options?.storageRoot };

  if (policy.enabled && policy.mode === 'remote_windows_helper' && !policy.isSyntheticSimulator) {
    const remoteDev = await findActiveRemoteDeviceForActor(actor, origin, db, storageOpts);
    const pendingRemoteChallenge = await findPendingRemoteChallengeForActor(
      actor,
      origin,
      now.getTime(),
      storageOpts
    );
    const helperOnline = remoteDev ? isRemoteHelperOnline(remoteDev, now.getTime()) : false;
    const enrichedDevice: ScannerDeviceCapabilities = remoteDev
      ? {
          ...device,
          deviceId: remoteDev.deviceId,
          displayName: remoteDev.displayName,
          online: helperOnline && remoteDev.scannerOnline,
          driverAvailable: helperOnline && remoteDev.driverAvailable,
          helperOnline,
          helperLabel: remoteDev.displayName,
          helperLastHeartbeatAt: remoteDev.lastHeartbeatAt,
          helperVersion: remoteDev.helperVersion,
          protocolVersion: remoteDev.protocolVersion,
          requiresWindowsPcOnline: true,
        }
      : {
          ...device,
          helperOnline: false,
          requiresWindowsPcOnline: true,
        };
    const activePairing = remoteDev ? mapRemoteDeviceToPairingDTO(remoteDev) : null;
    return {
      policy,
      device: enrichedDevice,
      activePairing,
      pairingRequired: activePairing === null,
      pendingRemoteChallenge,
      remoteDevice: remoteDev ? mapRemoteDeviceSummary(remoteDev, now.getTime()) : null,
    };
  }

  let activePairing: ScannerPairingDTO | null = null;
  if (isPolicyModeEnabled(policy)) {
    const found = await findActivePairingForActor(
      actor,
      origin,
      device.deviceId,
      now.getTime(),
      storageOpts
    );
    activePairing = found ? mapPairingToDTO(found) : null;
  }

  return {
    policy,
    device,
    activePairing,
    pairingRequired: activePairing === null,
  };
}

export async function pairScannerDevice(
  actor: Actor,
  input: PairScannerInput,
  options?: ScannerServiceOptions
): Promise<ScannerPairingDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const parsed = parseOrThrow(pairScannerSchema, input, 'بيانات إقران الماسح الضوئي غير صالحة.');
  const { policy, device } = await resolvePolicyAndAdapter(options);
  assertPolicyEnabled(policy);

  if (policy.mode === 'remote_windows_helper') {
    throw new ScannerDeviceError(
      'UNSUPPORTED_CAPABILITY',
      'يجب إقران برنامج كمبيوتر المكتب عبر رمز الاقتران من خطوتين داخل لوحة التحكم.',
      false
    );
  }

  if (parsed.deviceId !== device.deviceId) {
    throw new ScannerDeviceError(
      'UNSUPPORTED_CAPABILITY',
      'معرف الماسح الضوئي المطلوب غير متاح أو لا يطابق الجهاز المعرّف حالياً.',
      false
    );
  }

  const storageOpts = { storageRoot: options?.storageRoot };
  const existingIds = await listScannerPairingIds(storageOpts);
  for (const existingId of existingIds) {
    const existing = await readScannerPairingRecord(existingId, storageOpts);
    if (
      existing &&
      existing.status === 'PAIRED' &&
      existing.actorId === actor.id &&
      existing.sessionId === actor.sessionId &&
      existing.origin === origin
    ) {
      await writeScannerPairingRecord(
        { ...existing, status: 'REVOKED', revokedAt: now.toISOString() },
        storageOpts
      );
    }
  }

  const pairingCode = parsed.pairingCode ?? crypto.randomBytes(9).toString('base64url');
  const { saltHex, hashHex } = generatePairingSecretHash(pairingCode);
  const pairingId = crypto.randomUUID();
  const record: StoredScannerPairingRecord = {
    pairingId,
    deviceId: device.deviceId,
    actorId: actor.id,
    sessionId: actor.sessionId,
    origin,
    displayName: device.displayName,
    model: device.model,
    transport: device.transport,
    isSynthetic: device.isSynthetic,
    status: 'PAIRED',
    secretSaltHex: saltHex,
    secretHashHex: hashHex,
    pairedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SCANNER_PAIRING_TTL_MS).toISOString(),
    revokedAt: null,
  };

  await writeScannerPairingRecord(record, storageOpts);
  await recordScannerAudit(db, now, {
    userId: actor.id,
    action: 'SCANNER_DEVICE_PAIRED',
    entityType: 'ScannerPairing',
    entityId: pairingId,
    changedFields: {
      deviceId: device.deviceId,
      model: device.model,
      transport: device.transport,
      isSynthetic: device.isSynthetic,
      expiresAt: record.expiresAt,
    },
  });

  return mapPairingToDTO(record);
}

export async function unpairScannerDevice(
  actor: Actor,
  pairingId: string,
  options?: ScannerServiceOptions
): Promise<ScannerPairingDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const validPairingId = assertValidUuid(pairingId, 'الاقتران');
  const storageOpts = { storageRoot: options?.storageRoot };

  const existing = await readScannerPairingRecord(validPairingId, storageOpts);
  if (!existing) {
    const remoteIds = await listRemoteDeviceIds(storageOpts);
    for (const devId of remoteIds) {
      const dev: StoredRemoteDeviceRecord | null = await readRemoteDeviceRecord(devId, storageOpts);
      if (dev && (dev.pairingId === validPairingId || dev.deviceId === validPairingId)) {
        const revoked = await revokeRemoteDevice(actor, dev.deviceId, {
          storageRoot: options?.storageRoot,
          db,
          now,
          origin,
        });
        return mapRemoteDeviceToPairingDTO({
          ...dev,
          status: 'REVOKED',
          scannerOnline: revoked.scannerOnline,
          driverAvailable: revoked.driverAvailable,
          revokedAt: now.toISOString(),
        });
      }
    }
    throw new DocumentNotFoundError('سجل اقتران الماسح الضوئي غير موجود.');
  }
  assertPairingOwned(existing, actor, origin);

  const updated: StoredScannerPairingRecord =
    existing.status === 'REVOKED'
      ? existing
      : {
          ...existing,
          status: 'REVOKED',
          revokedAt: now.toISOString(),
        };

  if (existing.status !== 'REVOKED') {
    await writeScannerPairingRecord(updated, storageOpts);
    await recordScannerAudit(db, now, {
      userId: actor.id,
      action: 'SCANNER_DEVICE_UNPAIRED',
      entityType: 'ScannerPairing',
      entityId: updated.pairingId,
      changedFields: {
        deviceId: updated.deviceId,
        isSynthetic: updated.isSynthetic,
        status: 'REVOKED',
      },
    });
  }

  return mapPairingToDTO(updated);
}

export async function createScanJob(
  actor: Actor,
  input: CreateScanJobInput,
  options?: ScannerServiceOptions
): Promise<ScannerJobDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const parsed = parseOrThrow(createScanJobSchema, input, 'بيانات بدء جلسة المسح غير صالحة.');
  const { policy, device } = await resolvePolicyAndAdapter(options);
  assertPolicyEnabled(policy);

  const storageOpts = { storageRoot: options?.storageRoot };
  let jobDeviceId = device.deviceId;
  let jobTransport: ScannerDeviceCapabilities['transport'] = device.transport;
  let jobIsSynthetic = device.isSynthetic;
  if (policy.mode === 'remote_windows_helper') {
    const remoteDev = await findActiveRemoteDeviceForActor(actor, origin, db, storageOpts);
    if (
      !remoteDev ||
      (remoteDev.pairingId !== parsed.pairingId && remoteDev.deviceId !== parsed.pairingId)
    ) {
      throw new ScannerPairingRequiredError(
        'برنامج كمبيوتر المكتب غير مقترن أو تم إلغاء اقترانه. يرجى إقران الجهاز أولاً.'
      );
    }
    jobDeviceId = remoteDev.deviceId;
    jobTransport = 'REMOTE_WINDOWS_HELPER';
    jobIsSynthetic = false;
  } else {
    await requireActivePairing(parsed.pairingId, actor, origin, device.deviceId, now.getTime(), storageOpts);
  }

  const proceedingId = parsed.proceedingId ?? null;
  await assertLiveMatterAndProceeding(db, parsed.matterId, proceedingId);

  const settings: ScannerJobSettingsDTO = {
    source: parsed.source,
    colorMode: parsed.colorMode,
    dpi: parsed.dpi,
    paperSize: parsed.paperSize,
    duplex: parsed.duplex,
  };
  validateSettingsAgainstDevice(settings, device);

  const jobId = crypto.randomUUID();
  const expiresAtMs = now.getTime() + SCANNER_JOB_TTL_MS;
  const grantExpiresAtMs = Math.min(expiresAtMs, now.getTime() + DEFAULT_EPHEMERAL_GRANT_TTL_MS);

  const record: StoredScannerJobRecord = {
    jobId,
    state: 'OPEN',
    version: 1,
    actorId: actor.id,
    sessionId: actor.sessionId,
    origin,
    matterId: parsed.matterId,
    proceedingId,
    deviceId: jobDeviceId,
    pairingId: parsed.pairingId,
    transport: jobTransport,
    isSynthetic: jobIsSynthetic,
    ephemeralGrantId: crypto.randomUUID(),
    ephemeralGrantExpiresAt: new Date(grantExpiresAtMs).toISOString(),
    settings,
    pages: [],
    totalPageBytes: 0,
    maxTotalBytes: SCANNER_MAX_TOTAL_BYTES,
    maxPages: SCANNER_MAX_PAGES_PER_JOB,
    warnings: [],
    lastError: null,
    finalizedDocumentId: null,
    finalizeAttemptId: null,
    finalizeIdempotencyKey: null,
    finalizeRequestHash: null,
    finalizeStartedAt: null,
    expiresAt: new Date(expiresAtMs).toISOString(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    remoteBatch: null,
  };

  await writeScannerJobRecord(record, storageOpts);
  return await mapJobToDTO(db, record, null);
}

export async function getScanJob(
  actor: Actor,
  jobId: string,
  options?: ScannerServiceOptions
): Promise<ScannerJobDTO> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const db = getDb(options);
  const now = getNow(options);
  const storageOpts = { storageRoot: options?.storageRoot };
  let record = await readScannerJobRecord(validJobId, storageOpts);
  if (!record) {
    throw new ScannerJobNotFoundError();
  }
  assertJobOwned(record, actor, options?.origin);

  const canMutate = await canMutateStagingFiles(db, now);
  if (
    canMutate &&
    record.transport === 'REMOTE_WINDOWS_HELPER' &&
    (record.state === 'QUEUED_FOR_HELPER' ||
      record.state === 'AWAITING_CAPTURE_START' ||
      record.state === 'CAPTURING')
  ) {
    await reconcileRemoteHelperJobs({
      storageRoot: options?.storageRoot,
      db,
      now,
      onlyJobId: record.jobId,
    });
    const refreshed = await readScannerJobRecord(validJobId, storageOpts);
    if (refreshed) {
      record = refreshed;
    }
  } else if (canMutate && (record.state === 'CAPTURING' || record.state === 'FINALIZING')) {
    const rec = await reconcileSingleJobIfStale(
      db,
      record,
      now,
      SCANNER_DEFAULT_STALE_MS,
      storageOpts
    );
    record = rec.record;
  }

  let stateOverride: ScannerJobState | undefined;
  const expiresMs = Date.parse(record.expiresAt);
  if (
    record.state !== 'FINALIZED' &&
    record.state !== 'CANCELLED' &&
    record.state !== 'EXPIRED' &&
    (!Number.isFinite(expiresMs) || expiresMs <= now.getTime())
  ) {
    if (canMutate && record.state !== 'FINALIZING') {
      const expired: StoredScannerJobRecord = {
        ...record,
        state: 'EXPIRED',
        version: record.version + 1,
        pages: [],
        totalPageBytes: 0,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(expired, storageOpts);
      await deleteScannerJobPayloadFiles(record.jobId, storageOpts);
      record = expired;
    } else {
      stateOverride = 'EXPIRED';
    }
  }

  let finalizedDocument: DocumentDTO | null = null;
  if (record.finalizedDocumentId) {
    try {
      finalizedDocument = await getDocumentDetail(
        actor,
        record.finalizedDocumentId,
        buildDocServiceOptions(options)
      );
    } catch (err) {
      if (!(err instanceof DocumentNotFoundError)) {
        throw err;
      }
    }
  }

  return await mapJobToDTO(db, record, finalizedDocument, stateOverride);
}

export async function captureScanBatch(
  actor: Actor,
  jobId: string,
  input: CaptureScanBatchInput,
  options?: ScannerServiceOptions
): Promise<ScannerJobDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const parsed = parseOrThrow(captureScanBatchSchema, input, 'بيانات سحب الصفحات غير صالحة.');
  const { policy, adapter, device } = await resolvePolicyAndAdapter(options);
  assertPolicyEnabled(policy);

  const storageOpts = { storageRoot: options?.storageRoot };

  return await withJobLock(validJobId, async () => {
    const job = await readScannerJobRecord(validJobId, storageOpts);
    if (!job) {
      throw new ScannerJobNotFoundError();
    }
    assertJobOwned(job, actor, origin);
    assertExpectedJobBindings(job, {
      expectedMatterId: parsed.expectedMatterId,
      expectedProceedingId: parsed.expectedProceedingId,
      expectedJobVersion: parsed.expectedJobVersion,
    });

    const expiresMs = Date.parse(job.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      const expired: StoredScannerJobRecord = {
        ...job,
        state: 'EXPIRED',
        version: job.version + 1,
        pages: [],
        totalPageBytes: 0,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(expired, storageOpts);
      await deleteScannerJobPayloadFiles(validJobId, storageOpts);
      throw new ConcurrencyConflictError('انتهت صلاحية جلسة المسح المؤقتة. يرجى بدء جلسة جديدة.');
    }

    if (job.state === 'FINALIZED' || job.state === 'CANCELLED' || job.state === 'EXPIRED') {
      throw new ConcurrencyConflictError('لا يمكن سحب صفحات جديدة بعد إنهاء أو إلغاء جلسة المسح.');
    }
    if (job.state === 'FINALIZING') {
      throw new IdempotencyConcurrentConflictError('جلسة المسح قيد الاعتماد حالياً.');
    }
    if (
      job.state === 'CAPTURING' ||
      job.state === 'QUEUED_FOR_HELPER' ||
      job.state === 'AWAITING_CAPTURE_START'
    ) {
      throw new IdempotencyConcurrentConflictError('توجد عملية سحب صفحات جارية أو في انتظار جهاز المكتب بالفعل.');
    }

    if (policy.mode === 'remote_windows_helper') {
      const remoteDev = await findActiveRemoteDeviceForActor(actor, origin, db, storageOpts);
      if (
        !remoteDev ||
        remoteDev.deviceId !== job.deviceId ||
        (remoteDev.pairingId !== job.pairingId && remoteDev.deviceId !== job.pairingId)
      ) {
        throw new ScannerPairingRequiredError(
          'تم إلغاء اقتران برنامج كمبيوتر المكتب أو تغيّر بعد إعادة الاستعادة.'
        );
      }
      await assertLiveMatterAndProceeding(db, job.matterId, job.proceedingId);

      const effectiveSettings: ScannerJobSettingsDTO = {
        source: parsed.source ?? job.settings.source,
        colorMode: parsed.colorMode ?? job.settings.colorMode,
        dpi: parsed.dpi ?? job.settings.dpi,
        paperSize: parsed.paperSize ?? job.settings.paperSize,
        duplex: parsed.duplex ?? job.settings.duplex,
      };
      validateSettingsAgainstDevice(effectiveSettings, device, parsed.pageCount);
      if (job.pages.length + parsed.pageCount > SCANNER_MAX_PAGES_PER_JOB) {
        throw new DocumentValidationError(
          `إجمالي صفحات الجلسة يتجاوز الحد الأقصى المسموح به (${SCANNER_MAX_PAGES_PER_JOB} صفحة).`
        );
      }

      const batchSeq = (job.remoteBatch?.batchSeq ?? 0) + 1;
      const queuedJob: StoredScannerJobRecord = {
        ...job,
        state: 'QUEUED_FOR_HELPER',
        version: job.version + 1,
        settings: effectiveSettings,
        lastError: null,
        remoteBatch: {
          batchId: crypto.randomUUID(),
          batchSeq,
          leaseId: null,
          leaseExpiresAt: null,
          queuedAt: now.toISOString(),
          claimedAt: null,
          requestedBySessionId: actor.sessionId,
          captureStartedAt: null,
          maxPages: parsed.pageCount,
          source: effectiveSettings.source,
          colorMode: effectiveSettings.colorMode,
          dpi: effectiveSettings.dpi,
          paperSize: effectiveSettings.paperSize,
          duplex: false,
          capturedCount: 0,
          expectedCount: parsed.pageCount,
          submittedPages: {},
          targetPageId: null,
        },
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(queuedJob, storageOpts);
      return await mapJobToDTO(db, queuedJob, null);
    }

    await requireActivePairing(job.pairingId, actor, origin, device.deviceId, now.getTime(), storageOpts);
    await assertLiveMatterAndProceeding(db, job.matterId, job.proceedingId);

    const effectiveSettings: ScannerJobSettingsDTO = {
      source: parsed.source ?? job.settings.source,
      colorMode: parsed.colorMode ?? job.settings.colorMode,
      dpi: parsed.dpi ?? job.settings.dpi,
      paperSize: parsed.paperSize ?? job.settings.paperSize,
      duplex: parsed.duplex ?? job.settings.duplex,
    };

    const effectiveFault =
      policy.enabled && policy.mode === 'simulator' && policy.isSyntheticSimulator
        ? parsed.simulatedFault
        : undefined;

    if (!effectiveFault) {
      validateSettingsAgainstDevice(effectiveSettings, device, parsed.pageCount);
    }

    if (job.pages.length + parsed.pageCount > SCANNER_MAX_PAGES_PER_JOB) {
      throw new DocumentValidationError(
        `إجمالي صفحات الجلسة يتجاوز الحد الأقصى المسموح به (${SCANNER_MAX_PAGES_PER_JOB} صفحة).`
      );
    }

    const previousState: ScannerJobState = job.pages.length > 0 ? 'READY_FOR_REVIEW' : 'OPEN';
    const capturingJob: StoredScannerJobRecord = {
      ...job,
      state: 'CAPTURING',
      settings: effectiveSettings,
      lastError: null,
      updatedAt: now.toISOString(),
    };
    await writeScannerJobRecord(capturingJob, storageOpts);

    const remainingByteBudget = Math.max(
      0,
      MAX_DOCUMENT_BYTES -
        job.totalPageBytes -
        estimatePdfAssemblyOverheadBytes(job.pages.length + parsed.pageCount)
    );

    let captureResult;
    try {
      captureResult = await adapter.capture({
        source: effectiveSettings.source,
        colorMode: effectiveSettings.colorMode,
        dpi: effectiveSettings.dpi,
        paperSize: effectiveSettings.paperSize,
        duplex: effectiveSettings.duplex,
        pageCount: parsed.pageCount,
        startPageNumber: job.pages.length + 1,
        totalExpectedPages: job.pages.length + parsed.pageCount,
        maxTotalBytes: remainingByteBudget,
        ...(effectiveFault ? { simulatedFault: effectiveFault } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      const safeErr = toSafeDeviceError(err);
      const recoveredState: ScannerJobState =
        safeErr.code === 'OVERSIZED_PAGE' ? previousState : 'INTERRUPTED';
      const interrupted: StoredScannerJobRecord = {
        ...job,
        state: recoveredState,
        version: job.version + 1,
        settings: effectiveSettings,
        lastError: {
          code: safeErr.code,
          messageAr: safeErr.messageAr,
          retryable: safeErr.retryable,
        },
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(interrupted, storageOpts);
      throw new ScannerDeviceError(
        safeErr.code,
        safeErr.messageAr,
        safeErr.retryable,
        safeErr.capturedBeforeError
      );
    }

    let validatedBatch;
    try {
      validatedBatch = validateAndComputeBatchTotal(
        captureResult.pages,
        job.pages.length,
        job.totalPageBytes
      );
    } catch (err) {
      const isOversized =
        err instanceof ScannerDeviceError && err.faultCode === 'OVERSIZED_PAGE';
      const safeErr = toSafeDeviceError(err);
      const recoveredState: ScannerJobState = isOversized ? previousState : 'INTERRUPTED';
      const updated: StoredScannerJobRecord = {
        ...job,
        state: recoveredState,
        version: job.version + 1,
        settings: effectiveSettings,
        lastError: {
          code: safeErr.code,
          messageAr: safeErr.messageAr,
          retryable: safeErr.retryable,
        },
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(updated, storageOpts);
      if (err instanceof ScannerDeviceError) {
        throw err;
      }
      throw new ScannerDeviceError(safeErr.code, safeErr.messageAr, safeErr.retryable);
    }

    const writtenPages: Array<{ id: string; extension: 'png' | 'jpg' }> = [];
    const newPageRecords: StoredScannerPageRecord[] = [];
    try {
      for (let i = 0; i < validatedBatch.validated.length; i++) {
        const artifact = validatedBatch.validated[i]!;
        const pageId = crypto.randomUUID();
        await writeScannerPageBytes(validJobId, pageId, artifact.extension, artifact.bytes, storageOpts);
        writtenPages.push({ id: pageId, extension: artifact.extension });
        newPageRecords.push({
          id: pageId,
          pageNumber: artifact.pageNumber,
          orderIndex: job.pages.length + i,
          mimeType: artifact.mimeType,
          extension: artifact.extension,
          widthPx: artifact.widthPx,
          heightPx: artifact.heightPx,
          dpi: artifact.dpi,
          colorMode: artifact.colorMode,
          source: artifact.source,
          rotation: 0,
          sizeBytes: artifact.bytes.byteLength,
          sha256: artifact.sha256,
          createdAt: now.toISOString(),
        });
      }

      const nextPages = [...job.pages, ...newPageRecords];
      const nextWarnings = [...job.warnings, ...captureResult.warnings].slice(-50);
      const readyJob: StoredScannerJobRecord = {
        ...job,
        state: nextPages.length > 0 ? 'READY_FOR_REVIEW' : 'OPEN',
        version: job.version + 1,
        settings: effectiveSettings,
        pages: nextPages,
        totalPageBytes: job.totalPageBytes + validatedBatch.batchBytes,
        warnings: nextWarnings,
        lastError: null,
        finalizeAttemptId: null,
        finalizeIdempotencyKey: null,
        finalizeRequestHash: null,
        finalizeStartedAt: null,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(readyJob, storageOpts);
      return await mapJobToDTO(db, readyJob, null);
    } catch (err) {
      for (const wp of writtenPages) {
        await deleteScannerPageFile(validJobId, wp.id, wp.extension, storageOpts).catch(() => {});
      }
      await writeScannerJobRecord(
        {
          ...job,
          state: 'INTERRUPTED',
          version: job.version + 1,
          lastError: {
            code: 'DISCONNECT_DURING_TRANSFER',
            messageAr: 'تعذر حفظ الصفحات الممسوحة مؤقتاً. تم الاحتفاظ بالصفحات السابقة فقط.',
            retryable: true,
          },
          updatedAt: now.toISOString(),
        },
        storageOpts
      ).catch(() => {});
      throw err;
    }
  }, storageOpts);
}

function normalizePageOrder(pages: StoredScannerPageRecord[]): StoredScannerPageRecord[] {
  return pages.map((page, index) => ({
    ...page,
    orderIndex: index,
  }));
}

export async function mutateScanJobPages(
  actor: Actor,
  jobId: string,
  input: MutateScanPagesInput,
  options?: ScannerServiceOptions
): Promise<ScannerJobDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const parsed = parseOrThrow(mutateScanPagesSchema, input, 'بيانات تعديل صفحات المسح غير صالحة.');
  const storageOpts = { storageRoot: options?.storageRoot };

  return await withJobLock(validJobId, async () => {
    const job = await readScannerJobRecord(validJobId, storageOpts);
    if (!job) {
      throw new ScannerJobNotFoundError();
    }
    assertJobOwned(job, actor, origin);
    assertExpectedJobBindings(job, {
      expectedMatterId: parsed.expectedMatterId,
      expectedProceedingId: parsed.expectedProceedingId,
      expectedJobVersion: parsed.expectedJobVersion,
      expectedPageCount: parsed.expectedPageCount,
    });

    const expiresMs = Date.parse(job.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      if (job.state !== 'EXPIRED' && job.state !== 'FINALIZING') {
        const expired: StoredScannerJobRecord = {
          ...job,
          state: 'EXPIRED',
          version: job.version + 1,
          pages: [],
          totalPageBytes: 0,
          finalizeAttemptId: null,
          finalizeIdempotencyKey: null,
          finalizeRequestHash: null,
          finalizeStartedAt: null,
          updatedAt: now.toISOString(),
        };
        await writeScannerJobRecord(expired, storageOpts);
        await deleteScannerJobPayloadFiles(validJobId, storageOpts);
      }
      throw new ConcurrencyConflictError('انتهت صلاحية جلسة المسح المؤقتة.');
    }

    if (
      job.state === 'FINALIZED' ||
      job.state === 'CANCELLED' ||
      job.state === 'EXPIRED' ||
      job.state === 'FINALIZING' ||
      job.state === 'CAPTURING' ||
      job.state === 'QUEUED_FOR_HELPER' ||
      job.state === 'AWAITING_CAPTURE_START'
    ) {
      throw new ConcurrencyConflictError('لا يمكن تعديل الصفحات في الحالة الحالية لجلسة المسح.');
    }

    await assertLiveMatterAndProceeding(db, job.matterId, job.proceedingId);

    const ordered = [...job.pages].sort((a, b) => a.orderIndex - b.orderIndex);

    if (parsed.action === 'REORDER') {
      if (parsed.pageIds.length !== ordered.length) {
        throw new ScannerPageMutationError(
          'قائمة إعادة الترتيب يجب أن تحتوي على نفس عدد الصفحات الحالية بالضبط.'
        );
      }
      const uniqueIds = new Set(parsed.pageIds);
      if (uniqueIds.size !== ordered.length) {
        throw new ScannerPageMutationError('قائمة إعادة الترتيب تحتوي على معرفات صفحات مكررة.');
      }
      const byId = new Map(ordered.map((p) => [p.id, p]));
      const reordered: StoredScannerPageRecord[] = [];
      for (const pid of parsed.pageIds) {
        const found = byId.get(pid);
        if (!found) {
          throw new ScannerPageMutationError('قائمة إعادة الترتيب تتضمن صفحة لا تنتمي لهذه الجلسة.');
        }
        reordered.push(found);
      }

      const next: StoredScannerJobRecord = {
        ...job,
        pages: normalizePageOrder(reordered),
        version: job.version + 1,
        finalizeAttemptId: null,
        finalizeIdempotencyKey: null,
        finalizeRequestHash: null,
        finalizeStartedAt: null,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(next, storageOpts);
      return await mapJobToDTO(db, next, null);
    }

    if (parsed.action === 'ROTATE') {
      const idx = ordered.findIndex((p) => p.id === parsed.pageId);
      if (idx === -1) {
        throw new ScannerPageMutationError('الصفحة المطلوب تدويرها غير موجودة في هذه الجلسة.');
      }
      const target = ordered[idx]!;
      const nextRot = ((target.rotation + parsed.deltaDegrees) % 360) as ScannerRotation;
      ordered[idx] = { ...target, rotation: nextRot };

      const next: StoredScannerJobRecord = {
        ...job,
        pages: ordered,
        version: job.version + 1,
        finalizeAttemptId: null,
        finalizeIdempotencyKey: null,
        finalizeRequestHash: null,
        finalizeStartedAt: null,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(next, storageOpts);
      return await mapJobToDTO(db, next, null);
    }

    if (parsed.action === 'DELETE') {
      const idx = ordered.findIndex((p) => p.id === parsed.pageId);
      if (idx === -1) {
        throw new ScannerPageMutationError('الصفحة المطلوب حذفها غير موجودة في هذه الجلسة.');
      }
      const target = ordered[idx]!;
      const remaining = normalizePageOrder(ordered.filter((p) => p.id !== parsed.pageId));
      const nextTotalBytes = remaining.reduce((sum, p) => sum + p.sizeBytes, 0);
      const nextState: ScannerJobState =
        remaining.length === 0 ? 'OPEN' : job.state === 'INTERRUPTED' ? 'INTERRUPTED' : 'READY_FOR_REVIEW';

      const next: StoredScannerJobRecord = {
        ...job,
        state: nextState,
        pages: remaining,
        totalPageBytes: nextTotalBytes,
        version: job.version + 1,
        finalizeAttemptId: null,
        finalizeIdempotencyKey: null,
        finalizeRequestHash: null,
        finalizeStartedAt: null,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(next, storageOpts);
      await deleteScannerPageFile(validJobId, target.id, target.extension, storageOpts).catch(() => {});
      return await mapJobToDTO(db, next, null);
    }

    // RESCAN single page
    const idx = ordered.findIndex((p) => p.id === parsed.pageId);
    if (idx === -1) {
      throw new ScannerPageMutationError('الصفحة المطلوب إعادة مسحها غير موجودة في هذه الجلسة.');
    }
    const oldPage = ordered[idx]!;
    const { policy, adapter, device } = await resolvePolicyAndAdapter(options);
    assertPolicyEnabled(policy);

    if (policy.mode === 'remote_windows_helper') {
      const remoteDev = await findActiveRemoteDeviceForActor(actor, origin, db, storageOpts);
      if (
        !remoteDev ||
        remoteDev.deviceId !== job.deviceId ||
        (remoteDev.pairingId !== job.pairingId && remoteDev.deviceId !== job.pairingId)
      ) {
        throw new ScannerPairingRequiredError(
          'تم إلغاء اقتران برنامج كمبيوتر المكتب أو تغيّر بعد إعادة الاستعادة.'
        );
      }
      const effectiveSettings: ScannerJobSettingsDTO = {
        source: parsed.source ?? oldPage.source,
        colorMode: parsed.colorMode ?? oldPage.colorMode,
        dpi: parsed.dpi ?? oldPage.dpi,
        paperSize: parsed.paperSize ?? job.settings.paperSize,
        duplex: false,
      };
      validateSettingsAgainstDevice(effectiveSettings, device, 1);

      const batchSeq = (job.remoteBatch?.batchSeq ?? 0) + 1;
      const queuedJob: StoredScannerJobRecord = {
        ...job,
        state: 'QUEUED_FOR_HELPER',
        version: job.version + 1,
        lastError: null,
        remoteBatch: {
          batchId: crypto.randomUUID(),
          batchSeq,
          leaseId: null,
          leaseExpiresAt: null,
          queuedAt: now.toISOString(),
          claimedAt: null,
          requestedBySessionId: actor.sessionId,
          captureStartedAt: null,
          maxPages: 1,
          source: effectiveSettings.source,
          colorMode: effectiveSettings.colorMode,
          dpi: effectiveSettings.dpi,
          paperSize: effectiveSettings.paperSize,
          duplex: false,
          capturedCount: 0,
          expectedCount: 1,
          submittedPages: {},
          targetPageId: oldPage.id,
        },
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(queuedJob, storageOpts);
      return await mapJobToDTO(db, queuedJob, null);
    }

    await requireActivePairing(job.pairingId, actor, origin, device.deviceId, now.getTime(), storageOpts);

    const effectiveSettings: ScannerJobSettingsDTO = {
      source: parsed.source ?? oldPage.source,
      colorMode: parsed.colorMode ?? oldPage.colorMode,
      dpi: parsed.dpi ?? oldPage.dpi,
      paperSize: parsed.paperSize ?? job.settings.paperSize,
      duplex: false,
    };

    const effectiveFault =
      policy.enabled && policy.mode === 'simulator' && policy.isSyntheticSimulator
        ? parsed.simulatedFault
        : undefined;

    if (!effectiveFault) {
      validateSettingsAgainstDevice(effectiveSettings, device, 1);
    }

    const remainingByteBudget = Math.max(
      0,
      MAX_DOCUMENT_BYTES -
        (job.totalPageBytes - oldPage.sizeBytes) -
        estimatePdfAssemblyOverheadBytes(ordered.length)
    );

    let captureResult;
    try {
      captureResult = await adapter.capture({
        source: effectiveSettings.source,
        colorMode: effectiveSettings.colorMode,
        dpi: effectiveSettings.dpi,
        paperSize: effectiveSettings.paperSize,
        duplex: false,
        pageCount: 1,
        startPageNumber: oldPage.pageNumber,
        totalExpectedPages: Math.max(ordered.length, oldPage.pageNumber),
        maxTotalBytes: remainingByteBudget,
        ...(effectiveFault ? { simulatedFault: effectiveFault } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      const safeErr = toSafeDeviceError(err);
      await writeScannerJobRecord(
        {
          ...job,
          version: job.version + 1,
          lastError: {
            code: safeErr.code,
            messageAr: safeErr.messageAr,
            retryable: safeErr.retryable,
          },
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      throw new ScannerDeviceError(
        safeErr.code,
        safeErr.messageAr,
        safeErr.retryable,
        safeErr.capturedBeforeError
      );
    }

    if (captureResult.pages.length !== 1) {
      const safeMsg = 'لم يتم استلام الصفحة البديلة أثناء إعادة المسح. تم الاحتفاظ بالصفحة السابقة.';
      await writeScannerJobRecord(
        {
          ...job,
          version: job.version + 1,
          lastError: {
            code: 'MISSING_PAGE_DROP',
            messageAr: safeMsg,
            retryable: true,
          },
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      throw new ScannerDeviceError('MISSING_PAGE_DROP', safeMsg, true);
    }

    let validatedBatch;
    try {
      validatedBatch = validateAndComputeBatchTotal(
        captureResult.pages,
        ordered.length - 1,
        job.totalPageBytes,
        oldPage.sizeBytes
      );
    } catch (err) {
      const safeErr = toSafeDeviceError(err);
      await writeScannerJobRecord(
        {
          ...job,
          version: job.version + 1,
          lastError: {
            code: safeErr.code,
            messageAr: safeErr.messageAr,
            retryable: safeErr.retryable,
          },
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      if (err instanceof ScannerDeviceError) {
        throw err;
      }
      throw new ScannerDeviceError(safeErr.code, safeErr.messageAr, safeErr.retryable);
    }

    const newArtifact = validatedBatch.validated[0]!;
    const newPageId = crypto.randomUUID();
    await writeScannerPageBytes(validJobId, newPageId, newArtifact.extension, newArtifact.bytes, storageOpts);

    try {
      const updatedPages = [...ordered];
      updatedPages[idx] = {
        id: newPageId,
        pageNumber: oldPage.pageNumber,
        orderIndex: oldPage.orderIndex,
        mimeType: newArtifact.mimeType,
        extension: newArtifact.extension,
        widthPx: newArtifact.widthPx,
        heightPx: newArtifact.heightPx,
        dpi: newArtifact.dpi,
        colorMode: newArtifact.colorMode,
        source: newArtifact.source,
        rotation: 0,
        sizeBytes: newArtifact.bytes.byteLength,
        sha256: newArtifact.sha256,
        createdAt: now.toISOString(),
      };
      const nextTotalBytes = updatedPages.reduce((sum, p) => sum + p.sizeBytes, 0);
      const next: StoredScannerJobRecord = {
        ...job,
        state: 'READY_FOR_REVIEW',
        pages: updatedPages,
        totalPageBytes: nextTotalBytes,
        lastError: null,
        version: job.version + 1,
        finalizeAttemptId: null,
        finalizeIdempotencyKey: null,
        finalizeRequestHash: null,
        finalizeStartedAt: null,
        updatedAt: now.toISOString(),
      };
      await writeScannerJobRecord(next, storageOpts);
      await deleteScannerPageFile(validJobId, oldPage.id, oldPage.extension, storageOpts).catch(() => {});
      return await mapJobToDTO(db, next, null);
    } catch (err) {
      await deleteScannerPageFile(validJobId, newPageId, newArtifact.extension, storageOpts).catch(() => {});
      throw err;
    }
  }, storageOpts);
}

export async function getScanJobPagePreview(
  actor: Actor,
  jobId: string,
  pageId: string,
  options?: ScannerServiceOptions
): Promise<ScannerPagePreviewResult> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const validPageId = assertValidUuid(pageId, 'الصفحة');
  const now = getNow(options);
  const storageOpts = { storageRoot: options?.storageRoot };
  const job = await readScannerJobRecord(validJobId, storageOpts);
  if (!job) {
    throw new ScannerJobNotFoundError();
  }
  assertJobOwned(job, actor, options?.origin);

  const expiresMs = Date.parse(job.expiresAt);
  if (
    job.state === 'FINALIZED' ||
    job.state === 'CANCELLED' ||
    job.state === 'EXPIRED' ||
    !Number.isFinite(expiresMs) ||
    expiresMs <= now.getTime()
  ) {
    throw new DocumentNotFoundError('معاينة الصفحة غير متاحة لأن جلسة المسح منتهية أو مغلقة.');
  }

  const page = job.pages.find((p) => p.id === validPageId);
  if (!page) {
    throw new DocumentNotFoundError('الصفحة المطلوبة غير موجودة ضمن جلسة المسح.');
  }

  const opened: OpenedScannerPagePreview = await openScannerPagePreview(
    validJobId,
    page.id,
    page.extension,
    storageOpts
  );

  return {
    page: mapPageToDTO(validJobId, page),
    mimeType: page.mimeType,
    sizeBytes: opened.sizeBytes,
    sha256: page.sha256,
    openStream: async () => opened.createStream(),
    close: () => opened.close(),
  };
}

export async function cancelScanJob(
  actor: Actor,
  jobId: string,
  input?: CancelScanJobInput,
  options?: ScannerServiceOptions
): Promise<{ jobId: string; cancelled: true; discardedPageCount: number }> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const parsed = parseOrThrow(cancelScanJobSchema, input ?? {}, 'بيانات إلغاء جلسة المسح غير صالحة.');
  const storageOpts = { storageRoot: options?.storageRoot };

  return await withJobLock(validJobId, async () => {
    const job = await readScannerJobRecord(validJobId, storageOpts);
    if (!job) {
      throw new ScannerJobNotFoundError();
    }
    assertJobOwned(job, actor, origin);

    if (parsed.expectedMatterId !== undefined && parsed.expectedMatterId !== job.matterId) {
      throw new ScannerJobBindingMismatchError(
        'ملف القضية المرسل لا يطابق الملف المرتبط بجلسة المسح الضوئي.',
        'SCANNER_JOB_BINDING_MISMATCH',
        409
      );
    }
    if (
      parsed.expectedJobVersion !== undefined &&
      parsed.expectedJobVersion !== job.version
    ) {
      throw new ConcurrencyConflictError(
        'تم تعديل حالة جلسة المسح الضوئي من طلب آخر. يرجى التحديث.'
      );
    }

    if (job.state === 'FINALIZED') {
      throw new ConcurrencyConflictError('لا يمكن إلغاء جلسة مسح تم اعتماد مستندها بالفعل.');
    }
    if (job.state === 'FINALIZING') {
      throw new IdempotencyConcurrentConflictError(
        'لا يمكن إلغاء جلسة المسح أثناء اعتماد المستند.'
      );
    }

    const discardedPageCount = job.pages.length;

    await recordScannerAudit(db, now, {
      userId: actor.id,
      action: 'SCAN_JOB_CANCELLED',
      entityType: 'ScannerJob',
      entityId: validJobId,
      changedFields: {
        matterId: job.matterId,
        proceedingId: job.proceedingId,
        deviceId: job.deviceId,
        isSynthetic: job.isSynthetic,
        previousState: job.state,
        discardedPageCount,
      },
    });

    if (job.transport === 'REMOTE_WINDOWS_HELPER') {
      await deleteScannerJobPayloadFiles(validJobId, storageOpts);
      await writeScannerJobRecord(
        {
          ...job,
          state: 'CANCELLED',
          version: job.version + 1,
          pages: [],
          totalPageBytes: 0,
          remoteBatch: null,
          finalizeAttemptId: null,
          finalizeIdempotencyKey: null,
          finalizeRequestHash: null,
          finalizeStartedAt: null,
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
    } else {
      await deleteScannerJobOwnedFiles(validJobId, storageOpts);
    }

    return {
      jobId: validJobId,
      cancelled: true,
      discardedPageCount,
    };
  }, storageOpts);
}

async function finishFinalizedJobReceipt(
  db: PrismaClient,
  actor: Actor,
  job: StoredScannerJobRecord,
  attemptId: string,
  doc: DocumentDTO,
  pageCount: number,
  sizeBytes: number,
  now: Date,
  storageOpts: { storageRoot?: string }
): Promise<FinalizeScanJobResultDTO> {
  const nextExpiresAt = new Date(
    Math.max(Date.parse(job.expiresAt) || 0, now.getTime() + SCANNER_JOB_TTL_MS)
  ).toISOString();

  await recordScannerAudit(db, now, {
    userId: actor.id,
    action: 'SCAN_JOB_FINALIZED',
    entityType: 'ScannerJob',
    entityId: job.jobId,
    changedFields: {
      documentId: doc.id,
      matterId: job.matterId,
      proceedingId: job.proceedingId,
      deviceId: job.deviceId,
      isSynthetic: job.isSynthetic,
      pageCount,
      sizeBytes,
      scanStatus: doc.currentVersion?.scanStatus ?? null,
    },
  });

  const finalizedJob: StoredScannerJobRecord = {
    ...job,
    state: 'FINALIZED',
    version: job.version + 1,
    pages: [],
    totalPageBytes: 0,
    lastError: null,
    finalizedDocumentId: doc.id,
    finalizeAttemptId: attemptId,
    expiresAt: nextExpiresAt,
    updatedAt: now.toISOString(),
  };

  await writeScannerJobRecord(finalizedJob, storageOpts);
  await deleteScannerJobPayloadFiles(job.jobId, storageOpts);
  return {
    job: await mapJobToDTO(db, finalizedJob, doc),
    document: doc,
  };
}

export async function finalizeScanJob(
  actor: Actor,
  jobId: string,
  input: FinalizeScanJobInput,
  options?: ScannerServiceOptions
): Promise<FinalizeScanJobResultDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });

  const origin = resolveRequestOriginForService(options, true);
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const parsed = parseOrThrow(finalizeScanJobSchema, input, 'بيانات اعتماد المستند الممسوح غير صالحة.');
  const storageOpts = { storageRoot: options?.storageRoot };
  const docOpts = buildDocServiceOptions(options);

  return await withJobLock(validJobId, async () => {
    const job = await readScannerJobRecord(validJobId, storageOpts);
    if (!job) {
      throw new ScannerJobNotFoundError();
    }
    assertJobOwned(job, actor, origin);
    assertExpectedJobBindings(job, {
      expectedMatterId: parsed.expectedMatterId,
      expectedProceedingId: parsed.expectedProceedingId,
    });

    const normalizedTags = Array.from(new Set(parsed.tags.map((t) => t.trim()).filter(Boolean)));
    const orderedPages = [...job.pages].sort((a, b) => a.orderIndex - b.orderIndex);
    const metadataPayload = computeFinalizeMetadataPayload(job.matterId, job.proceedingId, {
      title: parsed.title,
      documentType: parsed.documentType,
      documentDate: parsed.documentDate ?? null,
      description: parsed.description || null,
      tags: normalizedTags,
      originalLocation: parsed.originalLocation || null,
      originalPresent: parsed.originalPresent,
      sensitivity: parsed.sensitivity,
    });
    const requestHash = computeFinalizeRequestHash(
      job.matterId,
      job.proceedingId,
      metadataPayload,
      orderedPages
    );

    // Idempotent replay when already finalized (job.pages is cleared post-finalize, so verify immutable upload metadata)
    if (job.state === 'FINALIZED') {
      if (job.finalizeIdempotencyKey === parsed.idempotencyKey && job.finalizedDocumentId) {
        const existingDoc = await getDocumentDetail(actor, job.finalizedDocumentId, docOpts);
        let originalMetadata: ReturnType<typeof computeFinalizeMetadataPayload> | null = null;
        if (job.finalizeAttemptId) {
          try {
            const committedAttempt = await getUploadAttempt(actor, job.finalizeAttemptId, docOpts);
            originalMetadata = computeFinalizeMetadataPayload(
              committedAttempt.matterId ?? '',
              committedAttempt.proceedingId,
              {
                title: committedAttempt.title,
                documentType: committedAttempt.documentType,
                documentDate: committedAttempt.documentDate,
                description: committedAttempt.description,
                tags: committedAttempt.tags,
                originalLocation: committedAttempt.originalLocation,
                originalPresent: committedAttempt.originalPresent,
                sensitivity: committedAttempt.sensitivity,
              }
            );
          } catch (err) {
            if (!(err instanceof DocumentNotFoundError)) {
              throw err;
            }
          }
        }
        if (!originalMetadata) {
          originalMetadata = computeFinalizeMetadataPayload(
            existingDoc.matterId ?? '',
            existingDoc.proceedingId,
            {
              title: existingDoc.title,
              documentType: existingDoc.documentType,
              documentDate: existingDoc.documentDate,
              description: existingDoc.description,
              tags: existingDoc.tags,
              originalLocation: existingDoc.originalLocation,
              originalPresent: existingDoc.originalPresent,
              sensitivity: existingDoc.sensitivity,
            }
          );
        }
        if (JSON.stringify(originalMetadata) !== JSON.stringify(metadataPayload)) {
          throw new IdempotencyPayloadMismatchError();
        }
        return {
          job: await mapJobToDTO(db, job, existingDoc),
          document: existingDoc,
        };
      }
      throw new ConcurrencyConflictError('تم اعتماد جلسة المسح هذه مسبقاً ولا يمكن إعادة اعتمادها.');
    }

    if (job.state === 'CANCELLED') {
      throw new ConcurrencyConflictError('تم إلغاء جلسة المسح الضوئي ولا يمكن اعتمادها.');
    }

    const expiresMs = Date.parse(job.expiresAt);
    if (job.state === 'EXPIRED' || !Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
      if (job.state !== 'EXPIRED') {
        const expired: StoredScannerJobRecord = {
          ...job,
          state: 'EXPIRED',
          version: job.version + 1,
          pages: [],
          totalPageBytes: 0,
          updatedAt: now.toISOString(),
        };
        await writeScannerJobRecord(expired, storageOpts);
        await deleteScannerJobPayloadFiles(validJobId, storageOpts);
      }
      throw new ConcurrencyConflictError('انتهت صلاحية جلسة المسح المؤقتة. يرجى بدء جلسة جديدة.');
    }

    if (job.state === 'FINALIZING') {
      throw new IdempotencyConcurrentConflictError(
        'جلسة المسح قيد الاعتماد حالياً. يرجى الانتظار أو إعادة المحاولة بعد لحظات.'
      );
    }
    if (
      job.state === 'CAPTURING' ||
      job.state === 'QUEUED_FOR_HELPER' ||
      job.state === 'AWAITING_CAPTURE_START'
    ) {
      throw new IdempotencyConcurrentConflictError(
        'توجد عملية سحب صفحات جارية أو منتظرة حالياً. يرجى انتظار اكتمالها.'
      );
    }

    assertExpectedJobBindings(job, {
      expectedMatterId: parsed.expectedMatterId,
      expectedProceedingId: parsed.expectedProceedingId,
      expectedJobVersion: parsed.expectedJobVersion,
      expectedPageCount: parsed.expectedPageCount,
    });

    if (orderedPages.length === 0) {
      throw new DocumentValidationError('يجب تضمين صفحة واحدة على الأقل قبل اعتماد المستند.');
    }

    await assertLiveMatterAndProceeding(db, job.matterId, job.proceedingId);

    const pageSnapshotHash = computePageSnapshotHash(orderedPages);
    const { beginIdemKey, finalizeIdemKey } = buildDeterministicUploadKeys(
      validJobId,
      parsed.idempotencyKey,
      pageSnapshotHash
    );

    // Check prior T11 upload attempt if a previous run crashed or hit a retryable warning
    let reusableAttemptId: string | null = null;
    let reusableAttemptSizeBytes = 0;
    if (job.finalizeAttemptId) {
      let existingAttempt = null;
      try {
        existingAttempt = await getUploadAttempt(actor, job.finalizeAttemptId, docOpts);
      } catch (err) {
        if (!(err instanceof DocumentNotFoundError)) {
          throw err;
        }
      }

      if (existingAttempt?.status === 'FINALIZED' && existingAttempt.documentId) {
        if (
          job.finalizeIdempotencyKey === parsed.idempotencyKey &&
          job.finalizeRequestHash !== requestHash
        ) {
          throw new IdempotencyPayloadMismatchError();
        }
        if (job.finalizeIdempotencyKey !== parsed.idempotencyKey) {
          throw new ConcurrencyConflictError('تم اعتماد جلسة المسح هذه مسبقاً ولا يمكن إعادة اعتمادها.');
        }
        const committedDoc = await getDocumentDetail(actor, existingAttempt.documentId, docOpts);
        return await finishFinalizedJobReceipt(
          db,
          actor,
          job,
          existingAttempt.id,
          committedDoc,
          orderedPages.length,
          existingAttempt.bytesWritten || existingAttempt.expectedSizeBytes,
          now,
          storageOpts
        );
      }

      if (existingAttempt?.status === 'VALIDATING') {
        throw new IdempotencyConcurrentConflictError(
          'عملية اعتماد المستند جارية حالياً في الخادم. يرجى الانتظار.'
        );
      }

      if (
        existingAttempt &&
        (existingAttempt.status === 'UPLOADED' ||
          (existingAttempt.status === 'FAILED' && existingAttempt.bytesWritten > 0)) &&
        job.finalizeIdempotencyKey === parsed.idempotencyKey
      ) {
        if (job.finalizeRequestHash !== requestHash) {
          throw new IdempotencyPayloadMismatchError();
        }
        reusableAttemptId = existingAttempt.id;
        reusableAttemptSizeBytes = existingAttempt.bytesWritten || existingAttempt.expectedSizeBytes;
      }
    }

    const finalizingJob: StoredScannerJobRecord = {
      ...job,
      state: 'FINALIZING',
      finalizeAttemptId: reusableAttemptId,
      finalizeIdempotencyKey: parsed.idempotencyKey,
      finalizeRequestHash: requestHash,
      finalizeStartedAt: now.toISOString(),
      lastError: null,
      updatedAt: now.toISOString(),
    };
    await writeScannerJobRecord(finalizingJob, storageOpts);

    const assembledPath = resolveScannerAssembledPdfPath(validJobId, storageOpts);
    let activeAttemptId: string | null = reusableAttemptId;
    let activeSizeBytes = reusableAttemptSizeBytes;
    let readStream: fs.ReadStream | null = null;

    try {
      if (!activeAttemptId) {
        const assembled = await assembleScannedPagesToPdfFile({
          pages: orderedPages.map((page) => ({
            filePath: resolveScannerPageFilePath(validJobId, page.id, page.extension, storageOpts),
            mimeType: page.mimeType,
            rotation: page.rotation,
            pageNumber: page.pageNumber,
          })),
          outputPath: assembledPath,
          maxBytes: MAX_DOCUMENT_BYTES,
          title: parsed.title,
        });
        activeSizeBytes = assembled.sizeBytes;

        const safeFilename = buildSafeScanFilename(parsed.title, validJobId);
        const attempt = await beginUpload(
          actor,
          {
            matterId: job.matterId,
            proceedingId: job.proceedingId,
            title: parsed.title,
            documentType: parsed.documentType,
            documentDate: parsed.documentDate ?? null,
            description: parsed.description || null,
            tags: normalizedTags,
            originalLocation: parsed.originalLocation || null,
            originalPresent: parsed.originalPresent,
            sensitivity: parsed.sensitivity,
            originalFilename: safeFilename,
            declaredMime: 'application/pdf',
            expectedSizeBytes: assembled.sizeBytes,
            idempotencyKey: beginIdemKey,
          },
          docOpts
        );
        activeAttemptId = attempt.id;

        await writeScannerJobRecord(
          {
            ...finalizingJob,
            finalizeAttemptId: activeAttemptId,
            updatedAt: now.toISOString(),
          },
          storageOpts
        );

        if (attempt.status === 'FINALIZED' && attempt.documentId) {
          const committedDoc = await getDocumentDetail(actor, attempt.documentId, docOpts);
          return await finishFinalizedJobReceipt(
            db,
            actor,
            { ...finalizingJob, finalizeAttemptId: activeAttemptId },
            activeAttemptId,
            committedDoc,
            orderedPages.length,
            activeSizeBytes,
            now,
            storageOpts
          );
        }

        if (attempt.status === 'INITIATED' || attempt.status === 'FAILED') {
          readStream = fs.createReadStream(assembledPath);
          await uploadAttemptBytes(actor, activeAttemptId, readStream, docOpts);
          readStream.destroy();
          readStream = null;
        }
      }

      const committedDoc = await finalizeUpload(
        actor,
        {
          attemptId: activeAttemptId,
          confirmDuplicate: parsed.confirmDuplicate,
          idempotencyKey: finalizeIdemKey,
        },
        {
          ...docOpts,
          scanPolicyMode: options?.scanPolicyMode,
        }
      );

      return await finishFinalizedJobReceipt(
        db,
        actor,
        { ...finalizingJob, finalizeAttemptId: activeAttemptId },
        activeAttemptId,
        committedDoc,
        orderedPages.length,
        activeSizeBytes,
        now,
        storageOpts
      );
    } catch (err) {
      if (readStream) {
        readStream.destroy();
        readStream = null;
      }

      const isDuplicateWarning = err instanceof DuplicateChecksumWarningError;
      const isPolicyUnavailable = err instanceof DocumentScanPolicyUnavailableError;
      const isPayloadTooLarge =
        err instanceof DocumentValidationError && err.reasonCode === 'PAYLOAD_TOO_LARGE';
      const nextLastError = isDuplicateWarning
        ? null
        : isPolicyUnavailable
          ? {
              code: 'SCAN_POLICY_UNAVAILABLE',
              messageAr: redactErrorMessage(err.message, 300),
              retryable: false,
            }
          : isPayloadTooLarge
            ? {
                code: 'PAYLOAD_TOO_LARGE',
                messageAr:
                  'حجم ملف PDF النهائي يتجاوز الحد الأقصى المسموح به (25 ميجابايت). تم الاحتفاظ بالصفحات للمراجعة — احذف بعض الصفحات لتقسيم المستند إلى ملفين أصغر ثم احفظ كل جزء بشكل منفصل دون إعادة المسح.',
                retryable: false,
              }
            : {
                code: err instanceof DocumentValidationError ? 'VALIDATION_ERROR' : 'FINALIZE_FAILED',
                messageAr: redactErrorMessage(
                  err instanceof Error ? err.message : 'تعذر اعتماد المستند الممسوح.',
                  300
                ),
                retryable: true,
              };

      // Keep job.version unchanged on revert so duplicate confirmation or retry with the same expectedJobVersion succeeds cleanly.
      await writeScannerJobRecord(
        {
          ...job,
          state: job.pages.length > 0 ? 'READY_FOR_REVIEW' : 'OPEN',
          finalizeAttemptId: activeAttemptId ?? job.finalizeAttemptId,
          finalizeIdempotencyKey: activeAttemptId ? parsed.idempotencyKey : job.finalizeIdempotencyKey,
          finalizeRequestHash: activeAttemptId ? requestHash : job.finalizeRequestHash,
          finalizeStartedAt: null,
          lastError: nextLastError,
          updatedAt: now.toISOString(),
        },
        storageOpts
      ).catch(() => {});

      throw err;
    } finally {
      if (readStream) {
        readStream.destroy();
      }
      await deleteScannerAssembledPdfFiles(validJobId, storageOpts);
    }
  }, storageOpts);
}

export async function recoverScannerJobsAfterRestart(
  options?: RecoverScannerJobsOptions
): Promise<RecoverScannerJobsResult> {
  const db = getDb(options);
  const now = getNow(options);
  const staleMs = options?.staleMs ?? 0;
  const storageOpts = { storageRoot: options?.storageRoot };

  if (isRestoreModeEnvActive()) {
    return {
      skipped: true,
      reason: 'RESTORE_MODE_ACTIVE',
      interruptedCount: 0,
      finalizedRecoveredCount: 0,
      revertedFinalizingCount: 0,
      expiredSweepDeletedJobs: 0,
      expiredSweepDeletedPairings: 0,
    };
  }

  let gateActive = true;
  try {
    gateActive = await isBackupWriteGateActive(db, now);
  } catch {
    return {
      skipped: true,
      reason: 'BACKUP_GATE_CHECK_FAILED',
      interruptedCount: 0,
      finalizedRecoveredCount: 0,
      revertedFinalizingCount: 0,
      expiredSweepDeletedJobs: 0,
      expiredSweepDeletedPairings: 0,
    };
  }
  if (gateActive) {
    return {
      skipped: true,
      reason: 'BACKUP_MAINTENANCE_ACTIVE',
      interruptedCount: 0,
      finalizedRecoveredCount: 0,
      revertedFinalizingCount: 0,
      expiredSweepDeletedJobs: 0,
      expiredSweepDeletedPairings: 0,
    };
  }

  let interruptedCount = 0;
  let finalizedRecoveredCount = 0;
  let revertedFinalizingCount = 0;

  const remoteRec = await reconcileRemoteHelperJobs({
    storageRoot: options?.storageRoot,
    db,
    now,
  });
  interruptedCount += remoteRec.interruptedCount;

  const jobIds = await listScannerJobIds(storageOpts);
  for (const jobId of jobIds) {
    let job: StoredScannerJobRecord | null;
    try {
      job = await readScannerJobRecord(jobId, storageOpts);
    } catch (err) {
      if (err instanceof ScannerTransientStorageError) {
        continue;
      }
      throw err;
    }
    if (!job) continue;
    if (
      job.transport === 'REMOTE_WINDOWS_HELPER' &&
      job.state !== 'FINALIZING'
    ) {
      continue;
    }
    if (job.state === 'CAPTURING' || job.state === 'FINALIZING') {
      const rec = await reconcileSingleJobIfStale(db, job, now, staleMs, storageOpts);
      if (rec.outcome === 'INTERRUPTED') interruptedCount += 1;
      if (rec.outcome === 'FINALIZED') finalizedRecoveredCount += 1;
      if (rec.outcome === 'REVERTED_FINALIZING') revertedFinalizingCount += 1;
    }
  }

  const sweep = await sweepExpiredScannerStaging({
    storageRoot: options?.storageRoot,
    db,
    now,
  });

  return {
    skipped: false,
    interruptedCount,
    finalizedRecoveredCount,
    revertedFinalizingCount,
    expiredSweepDeletedJobs: sweep.deletedJobCount,
    expiredSweepDeletedPairings: sweep.deletedPairingCount,
  };
}
