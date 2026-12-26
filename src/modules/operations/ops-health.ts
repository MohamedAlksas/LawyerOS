import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { CAIRO_TIMEZONE, formatCairoInstantArabic } from '@/lib/cairo-date';
import { checkDatabaseReadiness } from '@/lib/db';
import {
  getEnv,
  isWorkerDispatchDisabled,
  resolveBackupMarkerPath,
} from '@/lib/env';
import {
  readVerifiedBuildReleaseIdentity,
  type VerifiedBuildReleaseIdentity,
} from '@/lib/release-identity';
import { resolveSafeStorageRoot } from '@/modules/documents/document-storage';
import { evaluateDocumentScanPolicy } from '@/modules/documents/scan-policy';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';

export type WorkerHeartbeatStatus =
  | 'healthy'
  | 'degraded'
  | 'stale'
  | 'restore_mode'
  | 'unknown';

export interface WorkerHeartbeatRecord {
  workerId?: string | null;
  lastPollAt: Date | string;
  lastSuccessAt?: Date | string | null;
  lastErrorAt?: Date | string | null;
  lastError?: string | null;
  restoreMode?: boolean | null;
}

export type WorkerErrorCode =
  | 'DATABASE_UNAVAILABLE'
  | 'DATABASE_TIMEOUT'
  | 'STORAGE_IO_ERROR'
  | 'EXPORT_RENDER_ERROR'
  | 'PDF_ENGINE_ERROR'
  | 'REMINDER_TICK_ERROR'
  | 'CONFIGURATION_ERROR'
  | 'WORKER_TICK_FAILED';

const KNOWN_WORKER_ERROR_CODES = new Set<WorkerErrorCode>([
  'DATABASE_UNAVAILABLE',
  'DATABASE_TIMEOUT',
  'STORAGE_IO_ERROR',
  'EXPORT_RENDER_ERROR',
  'PDF_ENGINE_ERROR',
  'REMINDER_TICK_ERROR',
  'CONFIGURATION_ERROR',
  'WORKER_TICK_FAILED',
]);

export function classifyWorkerErrorCode(
  rawError: string | null | undefined
): WorkerErrorCode {
  if (!rawError) return 'WORKER_TICK_FAILED';
  const trimmed = rawError.trim();
  if (!trimmed) return 'WORKER_TICK_FAILED';

  if (KNOWN_WORKER_ERROR_CODES.has(trimmed as WorkerErrorCode)) {
    return trimmed as WorkerErrorCode;
  }

  if (/\b(?:ETIMEDOUT|P1008)\b|timeout/i.test(trimmed)) {
    return 'DATABASE_TIMEOUT';
  }
  if (/\b(?:ECONNREFUSED|ENOTFOUND|P1001|P1002)\b|database/i.test(trimmed)) {
    return 'DATABASE_UNAVAILABLE';
  }
  if (/\b(?:ENOSPC|EACCES|ENOENT|EISDIR)\b|storage/i.test(trimmed)) {
    return 'STORAGE_IO_ERROR';
  }
  if (/playwright|chromium|pdf/i.test(trimmed)) {
    return 'PDF_ENGINE_ERROR';
  }
  if (/export/i.test(trimmed)) {
    return 'EXPORT_RENDER_ERROR';
  }
  if (/EnvironmentValidationError|config/i.test(trimmed)) {
    return 'CONFIGURATION_ERROR';
  }

  return 'WORKER_TICK_FAILED';
}

export interface WorkerHeartbeatEvaluation {
  status: WorkerHeartbeatStatus;
  restoreMode: boolean;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  ageSeconds: number | null;
  staleThresholdSeconds: number;
  lastErrorCode: WorkerErrorCode | null;
}

export type BackupHealthStatus = 'healthy' | 'stale' | 'failed' | 'invalid' | 'unknown';

export type BackupReasonCode =
  | 'OK'
  | 'NOT_CONFIGURED'
  | 'MARKER_MISSING'
  | 'MARKER_UNREADABLE'
  | 'MARKER_INVALID'
  | 'FUTURE_TIMESTAMP'
  | 'LAST_ATTEMPT_FAILED'
  | 'NO_HEALTHY_BACKUP'
  | 'BACKUP_OVERDUE_24H';

export interface BackupStatusEvaluation {
  status: BackupHealthStatus;
  reasonCode: BackupReasonCode;
  lastAttemptStatus: 'SUCCESS' | 'FAILED' | null;
  lastAttemptAt: string | null;
  lastHealthyBackupAt: string | null;
  ageHours: number | null;
  maxAgeHours: number;
  backupId: string | null;
  repository: 'r2' | 'usb' | 'local' | null;
  errorCode: string | null;
}

export type DiskVolumeLabel = 'private-storage' | 'backup-state';
export type DiskHealthStatus = 'ok' | 'warning' | 'urgent' | 'unknown';

export interface DiskUsageSample {
  label: DiskVolumeLabel | string;
  usedBytes: number;
  availableBytes: number;
  totalBytes: number;
}

export interface DiskVolumeEvaluation {
  label: string;
  status: DiskHealthStatus;
  usedPercent: number | null;
  usedBytes: number | null;
  availableBytes: number | null;
  totalBytes: number | null;
}

export interface DiskSummary {
  status: DiskHealthStatus;
  maxUsedPercent: number | null;
  warnPercent: number;
  urgentPercent: number;
  volumes: DiskVolumeEvaluation[];
}

export type OperationalOverallStatus = 'ok' | 'degraded' | 'critical';

export interface SanitizedReadinessSummary {
  operationalStatus: OperationalOverallStatus;
  worker: WorkerHeartbeatEvaluation;
  backup: BackupStatusEvaluation;
  disk: DiskSummary;
}

export interface MaintenanceGateSummary {
  active: boolean;
  reasonCode: string | null;
  lockedAt: string | null;
  expiresAt: string | null;
}

export interface LastVerifiedBackupSummary {
  backupId: string;
  repositoryTarget: 'R2' | 'USB' | 'LOCAL';
  snapshotConsistentAt: string | null;
  verifiedAt: string;
  verifiedReadData: boolean;
  documentVersionCount: number;
  pinnedFileCount: number;
  measuredDowntimeMs: number | null;
  resticSnapshotId: string | null;
  requiredKeyIdCount: number;
  schemaMigrationCount: number | null;
  appReleaseVersion: string | null;
}

export interface LastRestoreDrillSummary {
  drillId: string;
  backupId: string;
  status: 'VERIFIED' | 'FAILED' | 'REJECTED';
  verifiedAt: string | null;
  recoveryCompletedAt: string | null;
  restoreStartedAt: string | null;
  hostReadyAt: string | null;
  rpoGapSeconds: number | null;
  rtoDurationSeconds: number | null;
  scriptDurationMs: number | null;
  scriptDurationSeconds: number | null;
  rpoTargetMet: boolean | null;
  rtoTargetMet: boolean | null;
  rpoTargetSeconds: number;
  rtoTargetSeconds: number;
  manifestFileCount: number;
  verifiedFileCount: number;
  identitiesVerifiedCount: number;
  oldSessionsRevoked: boolean;
  jobsBlockedVerified: boolean;
  appLoginVerified: boolean;
  recoveryCodeVerified: boolean;
  oldSessionRejectedVerified: boolean;
  pdfAndFinanceVerified: boolean;
  reportedAt: string | null;
  sourceEnvironment: string | null;
  errorCode: string | null;
}

export interface AuthorizedOperationalStatus {
  observedAtUtc: string;
  cairoFormatted: string;
  timezone: typeof CAIRO_TIMEZONE;
  releaseVersion: string | null;
  releaseIdentity: VerifiedBuildReleaseIdentity;
  restoreMode: boolean;
  reminderDispatchDisabled: boolean;
  operationalStatus: OperationalOverallStatus;
  scanPolicy: {
    mode: string;
    status: 'deferred' | 'required' | 'unavailable';
    policyCode: string | null;
    policyVersion: string | null;
  };
  database: {
    status: 'connected' | 'disconnected';
    latencyMs: number | null;
  };
  worker: WorkerHeartbeatEvaluation;
  backup: BackupStatusEvaluation;
  disk: DiskSummary;
  maintenanceGate?: MaintenanceGateSummary;
  lastVerifiedBackup?: LastVerifiedBackupSummary | null;
  lastRestoreDrill?: LastRestoreDrillSummary | null;
  runtime: {
    uptimeSeconds: number;
  };
}

const DEFAULT_STALE_THRESHOLD_MS = 180_000;
const DEFAULT_MAX_BACKUP_AGE_HOURS = 24;
const DEFAULT_DISK_WARN_PERCENT = 75;
const DEFAULT_DISK_URGENT_PERCENT = 85;
const FUTURE_CLOCK_SKEW_MS = 60_000;
const BACKUP_FUTURE_SKEW_MS = 300_000;
const MAX_MARKER_BYTES = 16_384;
const HEARTBEAT_QUERY_TIMEOUT_MS = 1_500;

const READ_OPEN_FLAGS =
  process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

const backupMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  lastAttemptStatus: z.enum(['SUCCESS', 'FAILED']),
  lastAttemptAt: z.string().datetime({ offset: true }),
  lastHealthyBackupAt: z.string().datetime({ offset: true }).nullable(),
  backupId: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .optional(),
  repository: z.enum(['r2', 'usb', 'local']).optional(),
  errorCode: z
    .string()
    .regex(/^[A-Z0-9_.-]{1,64}$/)
    .optional(),
});

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function evaluateWorkerHeartbeat(
  record: WorkerHeartbeatRecord | null | undefined,
  options: { now?: Date; staleThresholdMs?: number } = {}
): WorkerHeartbeatEvaluation {
  const now = options.now ?? new Date();
  const staleThresholdMs = Math.max(
    1_000,
    options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS
  );
  const staleThresholdSeconds = Math.round(staleThresholdMs / 1000);

  if (!record) {
    return {
      status: 'unknown',
      restoreMode: false,
      lastPollAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      ageSeconds: null,
      staleThresholdSeconds,
      lastErrorCode: null,
    };
  }

  const lastPollAtDate = toValidDate(record.lastPollAt);
  if (!lastPollAtDate) {
    return {
      status: 'unknown',
      restoreMode: Boolean(record.restoreMode),
      lastPollAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      ageSeconds: null,
      staleThresholdSeconds,
      lastErrorCode: null,
    };
  }

  const lastSuccessAtDate = toValidDate(record.lastSuccessAt);
  const lastErrorAtDate = toValidDate(record.lastErrorAt);
  const ageMs = now.getTime() - lastPollAtDate.getTime();
  const ageSeconds = Math.max(0, Math.floor(ageMs / 1000));
  const isStale =
    lastPollAtDate.getTime() > now.getTime() + FUTURE_CLOCK_SKEW_MS ||
    ageMs > staleThresholdMs;
  const restoreMode = Boolean(record.restoreMode);
  const hasUnresolvedError = Boolean(
    lastErrorAtDate &&
      (!lastSuccessAtDate || lastErrorAtDate.getTime() > lastSuccessAtDate.getTime())
  );

  let status: WorkerHeartbeatStatus;
  if (isStale) {
    status = 'stale';
  } else if (restoreMode) {
    status = 'restore_mode';
  } else if (hasUnresolvedError) {
    status = 'degraded';
  } else {
    status = 'healthy';
  }

  return {
    status,
    restoreMode,
    lastPollAt: lastPollAtDate.toISOString(),
    lastSuccessAt: lastSuccessAtDate ? lastSuccessAtDate.toISOString() : null,
    lastErrorAt: lastErrorAtDate ? lastErrorAtDate.toISOString() : null,
    ageSeconds,
    staleThresholdSeconds,
    lastErrorCode: hasUnresolvedError
      ? classifyWorkerErrorCode(record.lastError)
      : null,
  };
}

function emptyBackupEvaluation(
  status: BackupHealthStatus,
  reasonCode: BackupReasonCode,
  maxAgeHours: number = DEFAULT_MAX_BACKUP_AGE_HOURS
): BackupStatusEvaluation {
  return {
    status,
    reasonCode,
    lastAttemptStatus: null,
    lastAttemptAt: null,
    lastHealthyBackupAt: null,
    ageHours: null,
    maxAgeHours: Math.max(1, maxAgeHours),
    backupId: null,
    repository: null,
    errorCode: null,
  };
}

export function evaluateBackupStatus(
  input: unknown,
  options: { now?: Date; maxAgeHours?: number } = {}
): BackupStatusEvaluation {
  const maxAgeHours = Math.max(1, options.maxAgeHours ?? DEFAULT_MAX_BACKUP_AGE_HOURS);
  const parsed = backupMarkerSchema.safeParse(input);
  if (!parsed.success) {
    return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
  }

  const data = parsed.data;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const maxAgeMs = maxAgeHours * 3_600_000;

  const lastAttemptMs = Date.parse(data.lastAttemptAt);
  const lastHealthyMs =
    data.lastHealthyBackupAt !== null ? Date.parse(data.lastHealthyBackupAt) : null;

  if (
    Number.isNaN(lastAttemptMs) ||
    (lastHealthyMs !== null && Number.isNaN(lastHealthyMs))
  ) {
    return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
  }

  if (
    lastAttemptMs > nowMs + BACKUP_FUTURE_SKEW_MS ||
    (lastHealthyMs !== null && lastHealthyMs > nowMs + BACKUP_FUTURE_SKEW_MS)
  ) {
    return {
      status: 'invalid',
      reasonCode: 'FUTURE_TIMESTAMP',
      lastAttemptStatus: data.lastAttemptStatus,
      lastAttemptAt: data.lastAttemptAt,
      lastHealthyBackupAt: data.lastHealthyBackupAt,
      ageHours: null,
      maxAgeHours,
      backupId: data.backupId ?? null,
      repository: data.repository ?? null,
      errorCode: data.errorCode ?? null,
    };
  }

  const ageHours =
    lastHealthyMs !== null
      ? Math.max(0, Math.round(((nowMs - lastHealthyMs) / 3_600_000) * 100) / 100)
      : null;

  let status: BackupHealthStatus;
  let reasonCode: BackupReasonCode;

  if (data.lastAttemptStatus === 'FAILED') {
    status = 'failed';
    reasonCode = 'LAST_ATTEMPT_FAILED';
  } else if (lastHealthyMs === null) {
    status = 'failed';
    reasonCode = 'NO_HEALTHY_BACKUP';
  } else if (nowMs - lastHealthyMs <= maxAgeMs) {
    status = 'healthy';
    reasonCode = 'OK';
  } else {
    status = 'stale';
    reasonCode = 'BACKUP_OVERDUE_24H';
  }

  return {
    status,
    reasonCode,
    lastAttemptStatus: data.lastAttemptStatus,
    lastAttemptAt: data.lastAttemptAt,
    lastHealthyBackupAt: data.lastHealthyBackupAt,
    ageHours,
    maxAgeHours,
    backupId: data.backupId ?? null,
    repository: data.repository ?? null,
    errorCode: data.errorCode ?? null,
  };
}

export async function readAndEvaluateBackupMarker(
  markerPath?: string | null,
  options: { now?: Date; maxAgeHours?: number } = {}
): Promise<BackupStatusEvaluation> {
  const maxAgeHours = Math.max(1, options.maxAgeHours ?? DEFAULT_MAX_BACKUP_AGE_HOURS);
  if (!markerPath || markerPath.trim().length === 0) {
    return emptyBackupEvaluation('unknown', 'NOT_CONFIGURED', maxAgeHours);
  }

  const trimmed = markerPath.trim();
  if (trimmed.includes('\0')) {
    return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
  }

  let lstatResult: fs.Stats;
  try {
    lstatResult = await fs.promises.lstat(trimmed);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return emptyBackupEvaluation('unknown', 'MARKER_MISSING', maxAgeHours);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return emptyBackupEvaluation('invalid', 'MARKER_UNREADABLE', maxAgeHours);
    }
    return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
  }

  if (
    lstatResult.isSymbolicLink() ||
    !lstatResult.isFile() ||
    lstatResult.size > MAX_MARKER_BYTES
  ) {
    return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
  }

  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(trimmed, READ_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) {
      return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
    }
    const raw = await handle.readFile({ encoding: 'utf8' });
    if (Buffer.byteLength(raw, 'utf8') > MAX_MARKER_BYTES) {
      return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
    }
    const parsed: unknown = JSON.parse(raw);
    return evaluateBackupStatus(parsed, { ...options, maxAgeHours });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return emptyBackupEvaluation('unknown', 'MARKER_MISSING', maxAgeHours);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return emptyBackupEvaluation('invalid', 'MARKER_UNREADABLE', maxAgeHours);
    }
    return emptyBackupEvaluation('invalid', 'MARKER_INVALID', maxAgeHours);
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function evaluateDiskUsage(
  sample: DiskUsageSample | null | undefined,
  options: { warnPercent?: number; urgentPercent?: number } = {}
): DiskVolumeEvaluation {
  const warnPercent = options.warnPercent ?? DEFAULT_DISK_WARN_PERCENT;
  const urgentPercent = options.urgentPercent ?? DEFAULT_DISK_URGENT_PERCENT;

  if (
    !sample ||
    !Number.isFinite(sample.usedBytes) ||
    !Number.isFinite(sample.availableBytes) ||
    !Number.isFinite(sample.totalBytes) ||
    sample.totalBytes <= 0 ||
    sample.usedBytes < 0 ||
    sample.availableBytes < 0 ||
    sample.usedBytes + sample.availableBytes <= 0
  ) {
    return {
      label: sample?.label ?? 'unknown',
      status: 'unknown',
      usedPercent: null,
      usedBytes: null,
      availableBytes: null,
      totalBytes: null,
    };
  }

  const denom = sample.usedBytes + sample.availableBytes;
  const usedPercent = Math.round((sample.usedBytes / denom) * 100 * 100) / 100;
  let status: DiskHealthStatus;
  if (usedPercent >= urgentPercent) {
    status = 'urgent';
  } else if (usedPercent >= warnPercent) {
    status = 'warning';
  } else {
    status = 'ok';
  }

  return {
    label: sample.label,
    status,
    usedPercent,
    usedBytes: sample.usedBytes,
    availableBytes: sample.availableBytes,
    totalBytes: sample.totalBytes,
  };
}

export async function measureDiskVolumes(
  targets: Array<{ label: DiskVolumeLabel | string; path: string }>,
  options: {
    warnPercent?: number;
    urgentPercent?: number;
    statfsImpl?: typeof fs.promises.statfs;
  } = {}
): Promise<DiskSummary> {
  const warnPercent = options.warnPercent ?? DEFAULT_DISK_WARN_PERCENT;
  const urgentPercent = options.urgentPercent ?? DEFAULT_DISK_URGENT_PERCENT;
  const statfsFn = options.statfsImpl ?? fs.promises.statfs;

  const volumes: DiskVolumeEvaluation[] = [];
  for (const target of targets) {
    try {
      const stats = await statfsFn(target.path);
      const bsize = Number(stats.bsize);
      const blocks = Number(stats.blocks);
      const bfree = Number(stats.bfree);
      const bavail = Number(stats.bavail);
      const totalBytes = blocks * bsize;
      const availableBytes = bavail * bsize;
      const usedBytes = Math.max(0, (blocks - bfree) * bsize);
      volumes.push(
        evaluateDiskUsage(
          { label: target.label, usedBytes, availableBytes, totalBytes },
          { warnPercent, urgentPercent }
        )
      );
    } catch {
      volumes.push(
        evaluateDiskUsage(
          { label: target.label, usedBytes: 0, availableBytes: 0, totalBytes: 0 },
          { warnPercent, urgentPercent }
        )
      );
    }
  }

  let status: DiskHealthStatus = 'ok';
  if (volumes.some((v) => v.status === 'urgent')) {
    status = 'urgent';
  } else if (volumes.some((v) => v.status === 'warning')) {
    status = 'warning';
  } else if (volumes.length === 0 || volumes.some((v) => v.status === 'unknown')) {
    status = 'unknown';
  }

  const knownPercents = volumes
    .map((v) => v.usedPercent)
    .filter((p): p is number => p !== null);
  const maxUsedPercent = knownPercents.length > 0 ? Math.max(...knownPercents) : null;

  return {
    status,
    maxUsedPercent,
    warnPercent,
    urgentPercent,
    volumes,
  };
}

function readOpsConfigSafely() {
  try {
    const env = getEnv();
    return {
      staleThresholdMs: env.WORKER_HEARTBEAT_STALE_MS,
      backupMarkerPath: resolveBackupMarkerPath(env),
      backupMaxAgeHours: DEFAULT_MAX_BACKUP_AGE_HOURS,
      warnPercent: env.DISK_WARN_PERCENT,
      urgentPercent: env.DISK_URGENT_PERCENT,
      releaseVersion: env.APP_RELEASE_VERSION ?? null,
    };
  } catch {
    const parseIntBounded = (raw: string | undefined, min: number, max: number, fallback: number) => {
      if (!raw || !raw.trim()) return fallback;
      const n = Number(raw.trim());
      return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
    };
    const warnPercent = parseIntBounded(
      process.env.DISK_WARN_PERCENT,
      1,
      98,
      DEFAULT_DISK_WARN_PERCENT
    );
    const urgentCandidate = parseIntBounded(
      process.env.DISK_URGENT_PERCENT,
      2,
      99,
      DEFAULT_DISK_URGENT_PERCENT
    );
    const urgentPercent =
      urgentCandidate > warnPercent ? urgentCandidate : Math.min(99, warnPercent + 10);
    return {
      staleThresholdMs: parseIntBounded(
        process.env.WORKER_HEARTBEAT_STALE_MS,
        2_000,
        86_400_000,
        DEFAULT_STALE_THRESHOLD_MS
      ),
      backupMarkerPath: resolveBackupMarkerPath(process.env),
      backupMaxAgeHours: DEFAULT_MAX_BACKUP_AGE_HOURS,
      warnPercent,
      urgentPercent,
      releaseVersion: process.env.APP_RELEASE_VERSION?.trim() || null,
    };
  }
}

async function fetchWorkerHeartbeatBounded(): Promise<WorkerHeartbeatRecord | null> {
  try {
    const prisma = getPrismaClient();
    const queryPromise = prisma.workerHeartbeat.findUnique({
      where: { id: 'reminder-worker' },
      select: {
        workerId: true,
        lastPollAt: true,
        lastSuccessAt: true,
        lastErrorAt: true,
        lastError: true,
        restoreMode: true,
      },
    });
    const timeoutPromise = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), HEARTBEAT_QUERY_TIMEOUT_MS);
      timer.unref?.();
    });
    return await Promise.race([queryPromise, timeoutPromise]);
  } catch {
    return null;
  }
}

function buildDiskTargets(backupMarkerPath?: string): Array<{ label: DiskVolumeLabel; path: string }> {
  const targets: Array<{ label: DiskVolumeLabel; path: string }> = [];
  try {
    targets.push({ label: 'private-storage', path: resolveSafeStorageRoot() });
  } catch {
    targets.push({ label: 'private-storage', path: path.resolve(process['cwd'](), 'storage') });
  }
  if (backupMarkerPath && backupMarkerPath.trim().length > 0 && !backupMarkerPath.includes('\0')) {
    targets.push({ label: 'backup-state', path: path.dirname(path.resolve(backupMarkerPath.trim())) });
  }
  return targets;
}

function computeOverallOperationalStatus(
  worker: WorkerHeartbeatEvaluation,
  backup: BackupStatusEvaluation,
  disk: DiskSummary
): OperationalOverallStatus {
  if (
    disk.status === 'urgent' ||
    backup.status === 'failed' ||
    backup.status === 'invalid'
  ) {
    return 'critical';
  }
  if (
    worker.status === 'stale' ||
    worker.status === 'degraded' ||
    worker.status === 'unknown' ||
    disk.status === 'warning' ||
    disk.status === 'unknown' ||
    backup.status === 'stale' ||
    backup.status === 'unknown'
  ) {
    return 'degraded';
  }
  return 'ok';
}

const READINESS_SUMMARY_CACHE_TTL_MS = 2_000;
let cachedReadinessSummary: {
  cacheKey: string;
  expiresAt: number;
  value: SanitizedReadinessSummary;
} | null = null;
let inFlightReadinessSummary: {
  cacheKey: string;
  promise: Promise<SanitizedReadinessSummary>;
} | null = null;

export function resetReadinessSummaryCache(): void {
  cachedReadinessSummary = null;
  inFlightReadinessSummary = null;
}

function getBackupMarkerStatFingerprint(markerPath: string | null | undefined): string {
  if (!markerPath) return 'none';
  try {
    const stat = fs.lstatSync(markerPath, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.isSymbolicLink() ? 'L' : 'F'}`;
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : 'ERR';
    return `err:${code}`;
  }
}

export async function getSanitizedReadinessSummary(options?: {
  cacheTtlMs?: number;
}): Promise<SanitizedReadinessSummary> {
  const config = readOpsConfigSafely();
  const cacheKey = JSON.stringify([
    config.backupMarkerPath ?? '',
    getBackupMarkerStatFingerprint(config.backupMarkerPath),
    config.staleThresholdMs,
    config.backupMaxAgeHours,
    config.warnPercent,
    config.urgentPercent,
    process.env.RESTORE_MODE ?? '',
    process.env.LAWOFFICE_SHELL_RESTORE_MODE ?? '',
    process.env.REMINDER_DISPATCH_DISABLED ?? '',
  ]);
  const ttlMs =
    options?.cacheTtlMs ??
    (process.env.NODE_ENV === 'test' ? 0 : READINESS_SUMMARY_CACHE_TTL_MS);

  if (
    ttlMs > 0 &&
    cachedReadinessSummary &&
    cachedReadinessSummary.cacheKey === cacheKey &&
    cachedReadinessSummary.expiresAt > Date.now()
  ) {
    return cachedReadinessSummary.value;
  }

  if (inFlightReadinessSummary && inFlightReadinessSummary.cacheKey === cacheKey) {
    return inFlightReadinessSummary.promise;
  }

  const runPromise = (async (): Promise<SanitizedReadinessSummary> => {
    const now = new Date();
    const [heartbeatRecord, backup, disk] = await Promise.all([
      fetchWorkerHeartbeatBounded(),
      readAndEvaluateBackupMarker(config.backupMarkerPath, {
        now,
        maxAgeHours: config.backupMaxAgeHours,
      }),
      measureDiskVolumes(buildDiskTargets(config.backupMarkerPath), {
        warnPercent: config.warnPercent,
        urgentPercent: config.urgentPercent,
      }),
    ]);

    const worker = evaluateWorkerHeartbeat(heartbeatRecord, {
      now,
      staleThresholdMs: config.staleThresholdMs,
    });

    const value: SanitizedReadinessSummary = {
      operationalStatus: computeOverallOperationalStatus(worker, backup, disk),
      worker,
      backup,
      disk,
    };

    if (ttlMs > 0) {
      cachedReadinessSummary = {
        cacheKey,
        expiresAt: Date.now() + ttlMs,
        value,
      };
    }

    return value;
  })().finally(() => {
    if (inFlightReadinessSummary?.promise === runPromise) {
      inFlightReadinessSummary = null;
    }
  });

  inFlightReadinessSummary = {
    cacheKey,
    promise: runPromise,
  };

  return runPromise;
}

function readScanPolicySafely() {
  const rawMode = (process.env.DOCUMENT_SCAN_POLICY_MODE ?? 'INITIAL_DEFERRED').trim();
  try {
    const evalResult = evaluateDocumentScanPolicy(rawMode);
    return {
      mode: rawMode,
      status: 'deferred' as const,
      policyCode: evalResult.policyCode,
      policyVersion: evalResult.policyVersion,
    };
  } catch {
    return {
      mode: rawMode,
      status: rawMode === 'REQUIRED' ? ('required' as const) : ('unavailable' as const),
      policyCode: null,
      policyVersion: null,
    };
  }
}

function isRestoreModeValueActive(raw: string | undefined): boolean {
  if (!raw) return false;
  if (raw.includes('\r') || raw.includes('\n')) return true;
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  return true;
}

function isRestoreModeEnvActive(): boolean {
  const shellRaw = process.env.LAWOFFICE_SHELL_RESTORE_MODE;
  const shellActive =
    shellRaw !== undefined &&
    shellRaw !== '__UNSET__' &&
    isRestoreModeValueActive(shellRaw);
  return isRestoreModeValueActive(process.env.RESTORE_MODE) || shellActive;
}

const RPO_TARGET_SECONDS = 24 * 3600;
const RTO_TARGET_SECONDS = 4 * 3600;

async function fetchBackupOpsDetailsBounded(now: Date): Promise<{
  maintenanceGate: MaintenanceGateSummary;
  lastVerifiedBackup: LastVerifiedBackupSummary | null;
  lastRestoreDrill: LastRestoreDrillSummary | null;
}> {
  const emptyGate: MaintenanceGateSummary = {
    active: false,
    reasonCode: null,
    lockedAt: null,
    expiresAt: null,
  };
  try {
    const prisma = getPrismaClient();
    const queryPromise = Promise.all([
      prisma.systemMaintenanceGate.findUnique({
        where: { id: 'backup-write-gate' },
        select: { active: true, reasonCode: true, lockedAt: true, expiresAt: true },
      }),
      prisma.backupRun.findFirst({
        where: { status: 'SUCCEEDED', verifiedAt: { not: null } },
        orderBy: [{ verifiedAt: 'desc' }, { completedAt: 'desc' }],
        select: {
          backupId: true,
          repositoryTarget: true,
          snapshotConsistentAt: true,
          verifiedAt: true,
          verifiedReadData: true,
          documentVersionCount: true,
          pinnedFileCount: true,
          measuredDowntimeMs: true,
          resticSnapshotId: true,
          requiredKeyIds: true,
          schemaMigrationCount: true,
          appReleaseVersion: true,
        },
      }),
      prisma.$queryRaw<
        Array<{
          drill_id: string;
          backup_id: string;
          status: string;
          verified_at: Date | null;
          recovery_completed_at: Date | null;
          restore_started_at: Date | null;
          host_ready_at: Date | null;
          rpo_gap_seconds: number | null;
          rto_duration_seconds: number | null;
          manifest_file_count: number;
          verified_file_count: number;
          identities_verified_count: number;
          old_sessions_revoked: boolean;
          jobs_blocked_verified: boolean;
          error_code: string | null;
          script_duration_seconds: number | null;
          script_duration_ms: number | null;
          stage_script_duration_seconds: number | null;
          rpo_target_met: boolean | null;
          rto_target_met: boolean | null;
          app_login_verified: boolean | null;
          recovery_code_verified: boolean | null;
          old_session_rejected_verified: boolean | null;
          pdf_and_finance_verified: boolean | null;
          reported_at: Date | null;
          source_environment: string | null;
        }>
      >`
        SELECT
          r."drill_id",
          r."backup_id",
          r."status"::text AS "status",
          r."verified_at",
          r."recovery_completed_at",
          r."restore_started_at",
          r."host_ready_at",
          r."rpo_gap_seconds",
          r."rto_duration_seconds",
          r."manifest_file_count",
          r."verified_file_count",
          r."identities_verified_count",
          r."old_sessions_revoked",
          r."jobs_blocked_verified",
          r."error_code",
          e."script_duration_seconds",
          t."script_duration_ms",
          t."script_duration_seconds" AS "stage_script_duration_seconds",
          e."rpo_target_met",
          e."rto_target_met",
          e."app_login_verified",
          e."recovery_code_verified",
          e."old_session_rejected_verified",
          e."pdf_and_finance_verified",
          e."reported_at",
          e."source_environment"
        FROM "restore_verification_record" r
        LEFT JOIN "restore_drill_evidence" e ON e."drill_id" = r."drill_id"
        LEFT JOIN "restore_drill_stage_timing" t ON t."drill_id" = r."drill_id"
        WHERE r."status"::text IN ('VERIFIED', 'FAILED', 'REJECTED')
        ORDER BY
          COALESCE(e."event_timestamp", r."verified_at", r."recovery_completed_at", r."restore_started_at", r."created_at") DESC,
          r."created_at" DESC
        LIMIT 1
      `,
    ]);

    const timeoutPromise = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), HEARTBEAT_QUERY_TIMEOUT_MS);
      timer.unref?.();
    });
    const result = await Promise.race([queryPromise, timeoutPromise]);
    if (!result) {
      return {
        maintenanceGate: emptyGate,
        lastVerifiedBackup: null,
        lastRestoreDrill: null,
      };
    }
    const [gateRow, backupRow, drillRows] = result;
    const drillRow = drillRows[0] ?? null;
    const gateExpired = Boolean(
      gateRow?.active && gateRow.expiresAt && gateRow.expiresAt.getTime() <= now.getTime()
    );
    const maintenanceGate: MaintenanceGateSummary = gateRow
      ? {
          active: gateRow.active && !gateExpired,
          reasonCode: gateRow.active && !gateExpired ? gateRow.reasonCode : null,
          lockedAt: gateRow.active && !gateExpired && gateRow.lockedAt ? gateRow.lockedAt.toISOString() : null,
          expiresAt: gateRow.active && !gateExpired && gateRow.expiresAt ? gateRow.expiresAt.toISOString() : null,
        }
      : emptyGate;

    const lastVerifiedBackup: LastVerifiedBackupSummary | null =
      backupRow && backupRow.verifiedAt
        ? {
            backupId: backupRow.backupId,
            repositoryTarget: backupRow.repositoryTarget,
            snapshotConsistentAt: backupRow.snapshotConsistentAt
              ? backupRow.snapshotConsistentAt.toISOString()
              : null,
            verifiedAt: backupRow.verifiedAt.toISOString(),
            verifiedReadData: backupRow.verifiedReadData,
            documentVersionCount: backupRow.documentVersionCount,
            pinnedFileCount: backupRow.pinnedFileCount,
            measuredDowntimeMs: backupRow.measuredDowntimeMs,
            resticSnapshotId: backupRow.resticSnapshotId,
            requiredKeyIdCount: backupRow.requiredKeyIds.length,
            schemaMigrationCount: backupRow.schemaMigrationCount,
            appReleaseVersion: backupRow.appReleaseVersion,
          }
        : null;

    const hasExactStageTiming =
      drillRow !== null &&
      drillRow.script_duration_ms !== null &&
      drillRow.script_duration_ms !== undefined;

    const lastRestoreDrill: LastRestoreDrillSummary | null = drillRow
      ? {
          drillId: drillRow.drill_id,
          backupId: drillRow.backup_id,
          status: drillRow.status as 'VERIFIED' | 'FAILED' | 'REJECTED',
          verifiedAt: drillRow.verified_at ? new Date(drillRow.verified_at).toISOString() : null,
          recoveryCompletedAt: drillRow.recovery_completed_at
            ? new Date(drillRow.recovery_completed_at).toISOString()
            : null,
          restoreStartedAt: drillRow.restore_started_at
            ? new Date(drillRow.restore_started_at).toISOString()
            : null,
          hostReadyAt: drillRow.host_ready_at ? new Date(drillRow.host_ready_at).toISOString() : null,
          rpoGapSeconds: drillRow.rpo_gap_seconds,
          rtoDurationSeconds: drillRow.rto_duration_seconds,
          scriptDurationMs: hasExactStageTiming ? Number(drillRow.script_duration_ms) : null,
          scriptDurationSeconds: hasExactStageTiming
            ? drillRow.stage_script_duration_seconds !== null &&
              drillRow.stage_script_duration_seconds !== undefined
              ? Number(drillRow.stage_script_duration_seconds)
              : Math.ceil(Number(drillRow.script_duration_ms) / 1000)
            : drillRow.script_duration_seconds,
          rpoTargetMet: drillRow.rpo_target_met,
          rtoTargetMet: drillRow.rto_target_met,
          rpoTargetSeconds: RPO_TARGET_SECONDS,
          rtoTargetSeconds: RTO_TARGET_SECONDS,
          manifestFileCount: drillRow.manifest_file_count,
          verifiedFileCount: drillRow.verified_file_count,
          identitiesVerifiedCount: drillRow.identities_verified_count,
          oldSessionsRevoked: drillRow.old_sessions_revoked,
          jobsBlockedVerified: drillRow.jobs_blocked_verified,
          appLoginVerified: Boolean(drillRow.app_login_verified),
          recoveryCodeVerified: Boolean(drillRow.recovery_code_verified),
          oldSessionRejectedVerified: Boolean(drillRow.old_session_rejected_verified),
          pdfAndFinanceVerified: Boolean(drillRow.pdf_and_finance_verified),
          reportedAt: drillRow.reported_at ? new Date(drillRow.reported_at).toISOString() : null,
          sourceEnvironment: drillRow.source_environment,
          errorCode: drillRow.error_code,
        }
      : null;

    return { maintenanceGate, lastVerifiedBackup, lastRestoreDrill };
  } catch {
    return {
      maintenanceGate: emptyGate,
      lastVerifiedBackup: null,
      lastRestoreDrill: null,
    };
  }
}

export async function getAuthorizedOperationalStatus(
  actor: Actor
): Promise<AuthorizedOperationalStatus> {
  assertAuthorized(actor, 'READ_OPERATIONS');

  const config = readOpsConfigSafely();
  const releaseIdentity = readVerifiedBuildReleaseIdentity();
  const now = new Date();

  const [dbReadiness, summary, backupOps] = await Promise.all([
    checkDatabaseReadiness(1500),
    getSanitizedReadinessSummary({ cacheTtlMs: 0 }),
    fetchBackupOpsDetailsBounded(now),
  ]);

  return {
    observedAtUtc: now.toISOString(),
    cairoFormatted: formatCairoInstantArabic(now),
    timezone: CAIRO_TIMEZONE,
    releaseVersion:
      config.releaseVersion ??
      (releaseIdentity.buildVerified ? releaseIdentity.appReleaseVersion : null),
    releaseIdentity,
    restoreMode: isRestoreModeEnvActive(),
    reminderDispatchDisabled: isWorkerDispatchDisabled(),
    operationalStatus: summary.operationalStatus,
    scanPolicy: readScanPolicySafely(),
    database: {
      status: dbReadiness.ok ? 'connected' : 'disconnected',
      latencyMs: dbReadiness.latencyMs ?? null,
    },
    worker: summary.worker,
    backup: summary.backup,
    disk: summary.disk,
    maintenanceGate: backupOps.maintenanceGate,
    lastVerifiedBackup: backupOps.lastVerifiedBackup,
    lastRestoreDrill: backupOps.lastRestoreDrill,
    runtime: {
      uptimeSeconds: Math.floor(process.uptime()),
    },
  };
}