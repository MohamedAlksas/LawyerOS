import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BackupRepositoryTarget,
  BackupRunStatus,
  PrismaClient,
  RestoreDrillStatus,
} from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  pinDocumentVersionsForBackup,
  releaseBackupFilePins,
} from '@/modules/documents/document-service';
import {
  BACKUP_WRITE_GATE_ID,
  isRestoreModeActive,
  MaintenanceWriteBlockedError,
  releaseBackupWriteGate,
} from './backup-gate';

export const ACTIVE_BACKUP_RUN_STATUSES: BackupRunStatus[] = [
  'RUNNING',
  'DRAINING',
  'SNAPSHOTTING',
  'PINNED',
  'UPLOADING',
  'VERIFYING',
];

const BACKUP_RUN_LOCK_NS = 919002;
const BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ERROR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/;
const MAX_MARKER_BYTES = 16_384;

export class BackupAlreadyRunningError extends Error {
  readonly code = 'BACKUP_ALREADY_RUNNING';
  constructor(message = 'توجد عملية نسخ احتياطي قيد التنفيذ بالفعل.') {
    super(message);
    this.name = 'BackupAlreadyRunningError';
  }
}

export class BackupOwnershipError extends Error {
  readonly code = 'BACKUP_OWNERSHIP_LOST';
  constructor(backupId: string) {
    super(`فُقدت ملكية عملية النسخ الاحتياطي (${backupId}).`);
    this.name = 'BackupOwnershipError';
  }
}

export interface BackupManifestFileEntry {
  documentVersionId: string;
  documentId: string;
  versionNumber: number;
  objectKey: string;
  sizeBytes: number;
  sha256: string | null;
  uploadStatus: string;
  scanStatus: string;
  isCurrentVersion: boolean;
}

export interface GeneratedBackupManifest {
  schemaVersion: 1;
  backupId: string;
  generatedAtUtc: string;
  documentVersionCount: number;
  totalBytes: string;
  requiredKeyIds: string[];
  files: BackupManifestFileEntry[];
}

export interface BackupStatusMarkerPayload {
  schemaVersion: 1;
  lastAttemptStatus: 'SUCCESS' | 'FAILED';
  lastAttemptAt: string;
  lastHealthyBackupAt: string | null;
  backupId?: string;
  repository?: 'r2' | 'usb' | 'local';
  errorCode?: string;
}

function sanitizeBackupId(raw: string): string {
  const trimmed = raw.trim();
  if (!BACKUP_ID_RE.test(trimmed)) {
    throw new Error(`INVALID_BACKUP_ID: ${trimmed}`);
  }
  return trimmed;
}

function sanitizeErrorCode(raw: string | null | undefined): string {
  const cleaned = (raw ?? 'BACKUP_FAILED').trim().toUpperCase();
  if (ERROR_CODE_RE.test(cleaned)) return cleaned;
  return 'BACKUP_FAILED';
}

export function generateBackupId(now: Date = new Date()): string {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const suffix = crypto.randomBytes(4).toString('hex');
  return `bkp-${iso}-${suffix}`;
}

export function generateOwnerToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

export async function createBackupRun(params: {
  prisma?: PrismaClient;
  backupId?: string;
  ownerToken?: string;
  repositoryTarget?: BackupRepositoryTarget;
  appReleaseVersion?: string | null;
  gitRevision?: string | null;
  now?: Date;
}) {
  if (isRestoreModeActive()) {
    throw new MaintenanceWriteBlockedError(
      'لا يمكن بدء نسخة احتياطية جديدة أثناء تفعيل وضع الاستعادة (RESTORE_MODE).',
      { code: 'RESTORE_MODE_ACTIVE', reasonCode: 'RESTORE_MODE' }
    );
  }
  const db = params.prisma ?? getPrismaClient();
  const now = params.now ?? new Date();
  const backupId = sanitizeBackupId(params.backupId ?? generateBackupId(now));
  const ownerToken = (params.ownerToken ?? generateOwnerToken()).trim();
  if (!ownerToken) {
    throw new Error('INVALID_OWNER_TOKEN: ownerToken is required');
  }

  try {
    return await db.backupRun.create({
      data: {
        backupId,
        status: 'RUNNING',
        ownerToken,
        startedAt: now,
        repositoryTarget: params.repositoryTarget ?? 'LOCAL',
        appReleaseVersion: params.appReleaseVersion ?? null,
        gitRevision: params.gitRevision ?? null,
      },
    });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    const message = err instanceof Error ? err.message : '';
    if (
      code === 'P2002' ||
      message.includes('backup_run_single_active_idx') ||
      message.includes('backup_run_backup_id_key')
    ) {
      throw new BackupAlreadyRunningError();
    }
    throw err;
  }
}

export async function transitionBackupRunStatus(params: {
  prisma?: PrismaClient;
  backupId: string;
  ownerToken: string;
  status: BackupRunStatus;
  writeGateOpenedAt?: Date | null;
  writeGateClosedAt?: Date | null;
  measuredDowntimeMs?: number | null;
  snapshotConsistentAt?: Date | null;
  completedAt?: Date | null;
  schemaMigrationCount?: number | null;
  latestMigrationName?: string | null;
  dumpObjectKey?: string | null;
  dumpSizeBytes?: bigint | null;
  dumpSha256?: string | null;
  manifestObjectKey?: string | null;
  manifestSizeBytes?: bigint | null;
  manifestSha256?: string | null;
  documentVersionCount?: number;
  pinnedFileCount?: number;
  pinnedTotalBytes?: bigint;
  resticSnapshotId?: string | null;
  requiredKeyIds?: string[];
  verifiedAt?: Date | null;
  verifiedReadData?: boolean;
  pinsReleasedAt?: Date | null;
  errorCode?: string | null;
}): Promise<boolean> {
  const db = params.prisma ?? getPrismaClient();
  const res = await db.backupRun.updateMany({
    where: {
      backupId: params.backupId,
      ownerToken: params.ownerToken,
      status: { in: ACTIVE_BACKUP_RUN_STATUSES },
    },
    data: {
      status: params.status,
      ...(params.writeGateOpenedAt !== undefined ? { writeGateOpenedAt: params.writeGateOpenedAt } : {}),
      ...(params.writeGateClosedAt !== undefined ? { writeGateClosedAt: params.writeGateClosedAt } : {}),
      ...(params.measuredDowntimeMs !== undefined ? { measuredDowntimeMs: params.measuredDowntimeMs } : {}),
      ...(params.snapshotConsistentAt !== undefined ? { snapshotConsistentAt: params.snapshotConsistentAt } : {}),
      ...(params.completedAt !== undefined ? { completedAt: params.completedAt } : {}),
      ...(params.schemaMigrationCount !== undefined ? { schemaMigrationCount: params.schemaMigrationCount } : {}),
      ...(params.latestMigrationName !== undefined ? { latestMigrationName: params.latestMigrationName } : {}),
      ...(params.dumpObjectKey !== undefined ? { dumpObjectKey: params.dumpObjectKey } : {}),
      ...(params.dumpSizeBytes !== undefined ? { dumpSizeBytes: params.dumpSizeBytes } : {}),
      ...(params.dumpSha256 !== undefined ? { dumpSha256: params.dumpSha256 } : {}),
      ...(params.manifestObjectKey !== undefined ? { manifestObjectKey: params.manifestObjectKey } : {}),
      ...(params.manifestSizeBytes !== undefined ? { manifestSizeBytes: params.manifestSizeBytes } : {}),
      ...(params.manifestSha256 !== undefined ? { manifestSha256: params.manifestSha256 } : {}),
      ...(params.documentVersionCount !== undefined ? { documentVersionCount: params.documentVersionCount } : {}),
      ...(params.pinnedFileCount !== undefined ? { pinnedFileCount: params.pinnedFileCount } : {}),
      ...(params.pinnedTotalBytes !== undefined ? { pinnedTotalBytes: params.pinnedTotalBytes } : {}),
      ...(params.resticSnapshotId !== undefined ? { resticSnapshotId: params.resticSnapshotId } : {}),
      ...(params.requiredKeyIds !== undefined ? { requiredKeyIds: params.requiredKeyIds } : {}),
      ...(params.verifiedAt !== undefined ? { verifiedAt: params.verifiedAt } : {}),
      ...(params.verifiedReadData !== undefined ? { verifiedReadData: params.verifiedReadData } : {}),
      ...(params.pinsReleasedAt !== undefined ? { pinsReleasedAt: params.pinsReleasedAt } : {}),
      ...(params.errorCode !== undefined
        ? { errorCode: params.errorCode ? sanitizeErrorCode(params.errorCode) : null }
        : {}),
    },
  });
  return res.count === 1;
}

export async function generateBackupManifestFromDb(params: {
  prisma?: PrismaClient;
  backupId: string;
  now?: Date;
}): Promise<GeneratedBackupManifest> {
  const db = params.prisma ?? getPrismaClient();
  const backupId = sanitizeBackupId(params.backupId);
  const now = params.now ?? new Date();

  const [versions, keyRows] = await Promise.all([
    db.documentVersion.findMany({
      where: {
        OR: [{ uploadStatus: 'READY' }, { currentForDocument: { isNot: null } }],
      },
      orderBy: [{ documentId: 'asc' }, { versionNumber: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        documentId: true,
        versionNumber: true,
        objectKey: true,
        sizeBytes: true,
        sha256: true,
        uploadStatus: true,
        scanStatus: true,
        currentForDocument: { select: { id: true } },
      },
    }),
    db.partyIdentity.findMany({
      distinct: ['keyId'],
      select: { keyId: true },
      orderBy: { keyId: 'asc' },
    }),
  ]);

  let totalBytes = 0n;
  const files: BackupManifestFileEntry[] = versions.map((v) => {
    totalBytes += BigInt(v.sizeBytes);
    return {
      documentVersionId: v.id,
      documentId: v.documentId,
      versionNumber: v.versionNumber,
      objectKey: v.objectKey,
      sizeBytes: v.sizeBytes,
      sha256: v.sha256,
      uploadStatus: v.uploadStatus,
      scanStatus: v.scanStatus,
      isCurrentVersion: v.currentForDocument !== null,
    };
  });

  const requiredKeyIds = Array.from(new Set(keyRows.map((k) => k.keyId).filter(Boolean))).sort();

  return {
    schemaVersion: 1,
    backupId,
    generatedAtUtc: now.toISOString(),
    documentVersionCount: files.length,
    totalBytes: totalBytes.toString(),
    requiredKeyIds,
    files,
  };
}

export async function pinManifestVersionsForBackup(params: {
  prisma?: PrismaClient;
  backupId: string;
  ownerToken: string;
  documentVersionIds: string[];
  now?: Date;
}) {
  const db = params.prisma ?? getPrismaClient();
  const owned = await db.backupRun.findFirst({
    where: {
      backupId: params.backupId,
      ownerToken: params.ownerToken,
      status: { in: ACTIVE_BACKUP_RUN_STATUSES },
    },
    select: { id: true },
  });
  if (!owned) {
    throw new BackupOwnershipError(params.backupId);
  }
  return pinDocumentVersionsForBackup(
    { backupId: params.backupId, documentVersionIds: params.documentVersionIds },
    { prismaOverride: db, now: params.now }
  );
}

export async function releaseOwnedBackupPins(params: {
  prisma?: PrismaClient;
  backupId: string;
  ownerToken: string;
  releasedAt?: Date;
}) {
  const db = params.prisma ?? getPrismaClient();
  const owned = await db.backupRun.findFirst({
    where: {
      backupId: params.backupId,
      ownerToken: params.ownerToken,
      status: { in: ACTIVE_BACKUP_RUN_STATUSES },
    },
    select: { id: true },
  });
  if (!owned) {
    throw new BackupOwnershipError(params.backupId);
  }
  const now = params.releasedAt ?? new Date();
  const res = await releaseBackupFilePins(
    { backupId: params.backupId, releasedAt: now },
    { prismaOverride: db, now }
  );
  await db.backupRun.updateMany({
    where: {
      backupId: params.backupId,
      ownerToken: params.ownerToken,
      status: { in: ACTIVE_BACKUP_RUN_STATUSES },
    },
    data: { pinsReleasedAt: now },
  });
  return res;
}

export async function reconcileAbandonedBackups(params?: {
  prisma?: PrismaClient;
  staleAfterMs?: number;
  note?: string;
  now?: Date;
}) {
  const db = params?.prisma ?? getPrismaClient();
  const now = params?.now ?? new Date();
  const staleAfterMs = Math.max(60_000, params?.staleAfterMs ?? 15 * 60_000);
  const cutoff = new Date(now.getTime() - staleAfterMs);
  const note = (params?.note ?? 'RECONCILED_STALE_OR_INTERRUPTED_RUN').slice(0, 500);

  const staleRuns = await db.backupRun.findMany({
    where: {
      status: { in: ACTIVE_BACKUP_RUN_STATUSES },
      updatedAt: { lte: cutoff },
    },
    select: {
      id: true,
    },
  });

  const reconciledBackupIds: string[] = [];
  const skippedLiveBackupIds: string[] = [];
  let releasedGatesCount = 0;
  let releasedPinsCount = 0;

  for (const candidate of staleRuns) {
    const outcome = await db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          backup_id: string;
          owner_token: string;
          pins_released_at: Date | null;
          error_code: string | null;
          completed_at: Date | null;
        }>
      >`
        SELECT "id", "backup_id", "owner_token", "pins_released_at", "error_code", "completed_at"
        FROM "backup_run"
        WHERE "id" = ${candidate.id}
          AND "status"::text = ANY(${ACTIVE_BACKUP_RUN_STATUSES}::text[])
          AND "updated_at" <= ${cutoff}
        FOR UPDATE SKIP LOCKED
      `;
      if (locked.length !== 1) {
        return { action: 'none' as const };
      }
      const run = locked[0];
      const lockCheck = await tx.$queryRaw<Array<{ acquired: boolean }>>`
        SELECT pg_try_advisory_xact_lock(${BACKUP_RUN_LOCK_NS}::int, hashtext(${run.backup_id})) AS acquired
      `;
      if (lockCheck[0]?.acquired !== true) {
        return { action: 'skipped_live' as const, backupId: run.backup_id };
      }

      const fencedToken = `reconciled:${crypto.randomBytes(12).toString('hex')}`;
      const gateRes = await releaseBackupWriteGate({
        prisma: tx as unknown as PrismaClient,
        ownerBackupId: run.backup_id,
        ownerToken: run.owner_token,
        now,
      });

      const pinRes = await tx.backupFilePin.updateMany({
        where: { backupId: run.backup_id, releasedAt: null },
        data: { releasedAt: now },
      });

      await tx.backupRun.updateMany({
        where: {
          id: run.id,
          ownerToken: run.owner_token,
          status: { in: ACTIVE_BACKUP_RUN_STATUSES },
        },
        data: {
          status: 'RECONCILED',
          ownerToken: fencedToken,
          reconciledAt: now,
          reconciliationNote: note,
          pinsReleasedAt: run.pins_released_at ?? now,
          errorCode: run.error_code ?? 'RUN_ABANDONED_RECONCILED',
          completedAt: run.completed_at ?? now,
        },
      });

      return {
        action: 'reconciled' as const,
        backupId: run.backup_id,
        gateReleased: gateRes.released,
        pinsReleased: pinRes.count,
      };
    });

    if (outcome.action === 'skipped_live') {
      skippedLiveBackupIds.push(outcome.backupId);
    } else if (outcome.action === 'reconciled') {
      if (outcome.gateReleased) releasedGatesCount += 1;
      releasedPinsCount += outcome.pinsReleased;
      reconciledBackupIds.push(outcome.backupId);
    }
  }

  const expiredGate = await db.systemMaintenanceGate.findUnique({
    where: { id: BACKUP_WRITE_GATE_ID },
  });
  if (
    expiredGate &&
    expiredGate.active &&
    expiredGate.expiresAt &&
    expiredGate.expiresAt.getTime() <= now.getTime()
  ) {
    const ownerActive = expiredGate.ownerBackupId
      ? await db.backupRun.findFirst({
          where: {
            backupId: expiredGate.ownerBackupId,
            status: { in: ACTIVE_BACKUP_RUN_STATUSES },
          },
          select: { id: true },
        })
      : null;
    if (!ownerActive) {
      const updated = await db.$queryRaw<Array<{ id: string }>>`
        UPDATE "system_maintenance_gate" g
        SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
            "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = ${now}
        WHERE g."id" = ${BACKUP_WRITE_GATE_ID}
          AND g."active" = true
          AND g."expires_at" <= ${now}
          AND g."owner_backup_id" IS NOT DISTINCT FROM ${expiredGate.ownerBackupId}
          AND g."owner_token" IS NOT DISTINCT FROM ${expiredGate.ownerToken}
          AND NOT EXISTS (
            SELECT 1 FROM "backup_run" r
            WHERE r."backup_id" = g."owner_backup_id"
              AND r."status"::text = ANY(${ACTIVE_BACKUP_RUN_STATUSES}::text[])
          )
        RETURNING g."id"
      `;
      if (updated.length === 1) releasedGatesCount += 1;
    }
  }

  const orphanedPinBackupIds = await db.backupFilePin.findMany({
    where: { releasedAt: null },
    distinct: ['backupId'],
    select: { backupId: true },
  });
  for (const { backupId } of orphanedPinBackupIds) {
    const activeOwner = await db.backupRun.findFirst({
      where: { backupId, status: { in: ACTIVE_BACKUP_RUN_STATUSES } },
      select: { id: true },
    });
    if (!activeOwner) {
      const res = await db.backupFilePin.updateMany({
        where: { backupId, releasedAt: null },
        data: { releasedAt: now },
      });
      releasedPinsCount += res.count;
    }
  }

  return {
    reconciledAtUtc: now.toISOString(),
    reconciledBackupIds,
    skippedLiveBackupIds,
    releasedGatesCount,
    releasedPinsCount,
  };
}

function readExistingLastHealthyBackupAt(markerPath: string): string | null {
  try {
    const stat = fs.lstatSync(markerPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_MARKER_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    if (typeof raw?.lastHealthyBackupAt === 'string' && !Number.isNaN(Date.parse(raw.lastHealthyBackupAt))) {
      return raw.lastHealthyBackupAt;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeBackupStatusMarkerAtomic(params: {
  markerPath: string;
  lastAttemptStatus: 'SUCCESS' | 'FAILED';
  lastAttemptAt?: Date | string;
  lastHealthyBackupAt?: Date | string | null;
  backupId?: string;
  repository?: 'r2' | 'usb' | 'local';
  errorCode?: string | null;
}): BackupStatusMarkerPayload {
  const markerPath = path.resolve(params.markerPath);
  const dir = path.dirname(markerPath);
  fs.mkdirSync(dir, { recursive: true });

  const lastAttemptAtIso =
    params.lastAttemptAt instanceof Date
      ? params.lastAttemptAt.toISOString()
      : (params.lastAttemptAt ?? new Date().toISOString());

  let lastHealthyBackupAtIso: string | null;
  if (params.lastAttemptStatus === 'SUCCESS') {
    lastHealthyBackupAtIso =
      params.lastHealthyBackupAt instanceof Date
        ? params.lastHealthyBackupAt.toISOString()
        : (params.lastHealthyBackupAt ?? lastAttemptAtIso);
  } else {
    lastHealthyBackupAtIso =
      params.lastHealthyBackupAt !== undefined
        ? params.lastHealthyBackupAt instanceof Date
          ? params.lastHealthyBackupAt.toISOString()
          : params.lastHealthyBackupAt
        : readExistingLastHealthyBackupAt(markerPath);
  }

  const payload: BackupStatusMarkerPayload = {
    schemaVersion: 1,
    lastAttemptStatus: params.lastAttemptStatus,
    lastAttemptAt: lastAttemptAtIso,
    lastHealthyBackupAt: lastHealthyBackupAtIso,
    ...(params.backupId ? { backupId: sanitizeBackupId(params.backupId) } : {}),
    ...(params.repository ? { repository: params.repository } : {}),
    ...(params.lastAttemptStatus === 'FAILED'
      ? { errorCode: sanitizeErrorCode(params.errorCode) }
      : {}),
  };

  const json = JSON.stringify(payload, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > MAX_MARKER_BYTES) {
    throw new Error('BACKUP_MARKER_TOO_LARGE');
  }

  const tmpPath = path.join(dir, `.backup-status.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o644);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o644);
  fs.renameSync(tmpPath, markerPath);
  return payload;
}

export async function recordRestoreVerification(params: {
  prisma?: PrismaClient;
  drillId: string;
  backupId: string;
  resticSnapshotId?: string | null;
  status: RestoreDrillStatus;
  verifiedAt?: Date | null;
  snapshotConsistentAt?: Date | null;
  incidentAt?: Date | null;
  hostReadyAt?: Date | null;
  restoreStartedAt?: Date | null;
  recoveryCompletedAt?: Date | null;
  rpoGapSeconds?: number | null;
  rtoDurationSeconds?: number | null;
  manifestFileCount?: number;
  verifiedFileCount?: number;
  identitiesVerifiedCount?: number;
  oldSessionsRevoked?: boolean;
  jobsBlockedVerified?: boolean;
  errorCode?: string | null;
}) {
  const db = params.prisma ?? getPrismaClient();
  return db.restoreVerificationRecord.upsert({
    where: { drillId: params.drillId },
    create: {
      drillId: params.drillId,
      backupId: params.backupId,
      resticSnapshotId: params.resticSnapshotId ?? null,
      status: params.status,
      verifiedAt: params.verifiedAt ?? null,
      snapshotConsistentAt: params.snapshotConsistentAt ?? null,
      incidentAt: params.incidentAt ?? null,
      hostReadyAt: params.hostReadyAt ?? null,
      restoreStartedAt: params.restoreStartedAt ?? null,
      recoveryCompletedAt: params.recoveryCompletedAt ?? null,
      rpoGapSeconds: params.rpoGapSeconds ?? null,
      rtoDurationSeconds: params.rtoDurationSeconds ?? null,
      manifestFileCount: params.manifestFileCount ?? 0,
      verifiedFileCount: params.verifiedFileCount ?? 0,
      identitiesVerifiedCount: params.identitiesVerifiedCount ?? 0,
      oldSessionsRevoked: params.oldSessionsRevoked ?? false,
      jobsBlockedVerified: params.jobsBlockedVerified ?? false,
      errorCode: params.errorCode ? sanitizeErrorCode(params.errorCode) : null,
    },
    update: {
      status: params.status,
      verifiedAt: params.verifiedAt ?? null,
      recoveryCompletedAt: params.recoveryCompletedAt ?? null,
      rpoGapSeconds: params.rpoGapSeconds ?? null,
      rtoDurationSeconds: params.rtoDurationSeconds ?? null,
      manifestFileCount: params.manifestFileCount ?? 0,
      verifiedFileCount: params.verifiedFileCount ?? 0,
      identitiesVerifiedCount: params.identitiesVerifiedCount ?? 0,
      oldSessionsRevoked: params.oldSessionsRevoked ?? false,
      jobsBlockedVerified: params.jobsBlockedVerified ?? false,
      errorCode: params.errorCode ? sanitizeErrorCode(params.errorCode) : null,
    },
  });
}
