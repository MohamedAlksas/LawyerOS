import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import { isRestoreModeEnvActive } from '@/lib/env';
import { isBackupWriteGateActive, isBackupWriteGateActiveInTx } from '@/modules/operations/backup-gate';
import { resolveSafeKeyPath, resolveSafeStorageRoot } from './document-storage';
import {
  DocumentNotFoundError,
  DocumentStoragePathError,
  DocumentValidationError,
  MAX_DOCUMENT_BYTES,
} from './document-types';
import {
  ScannerTransientStorageError,
  type ScannerColorMode,
  type ScannerDeviceCapabilities,
  type ScannerJobErrorDTO,
  type ScannerJobSettingsDTO,
  type ScannerJobState,
  type ScannerJobWarningDTO,
  type ScannerPaperSize,
  type ScannerRotation,
  type ScannerSource,
} from './scanner-types';

const SCANNER_STAGING_DIR_NAME = 'scanner-staging';
const MAX_JSON_RECORD_BYTES = 2 * 1024 * 1024; // 2 MiB
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_RETRY_MAX_ATTEMPTS = 6;
const READ_RETRY_BACKOFF_MS = [10, 20, 35, 50, 75] as const;
const RENAME_RETRY_MAX_ATTEMPTS = 5;
const RENAME_RETRY_BACKOFF_MS = [15, 30, 50, 80] as const;
const TRANSIENT_FS_ERROR_CODES =
  process.platform === 'win32'
    ? new Set(['ESTALE', 'EBUSY', 'EPERM', 'EACCES', 'EAGAIN'])
    : new Set(['ESTALE', 'EBUSY', 'EAGAIN']);
const TRANSIENT_RENAME_ERROR_CODES =
  process.platform === 'win32'
    ? new Set(['EPERM', 'EACCES', 'EBUSY', 'ESTALE'])
    : new Set(['EBUSY', 'ESTALE']);

type SafeReadHandleResult =
  | { kind: 'ok'; handle: fs.promises.FileHandle }
  | { kind: 'missing' }
  | { kind: 'symlink_or_nonfile' }
  | { kind: 'replaced' }
  | { kind: 'transient_fs'; code: string };

function getErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : undefined;
}

function isTransientFsCode(code: string | undefined): code is string {
  return code !== undefined && TRANSIENT_FS_ERROR_CODES.has(code);
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface Win32PathGate {
  activeReaders: number;
  activeWriter: boolean;
  waitingWriters: Array<() => void>;
  waitingReaders: Array<() => void>;
}

// On Windows NTFS, MoveFileExW (fs.promises.rename) fails with EPERM while any handle
// to the target file is open. Coordinate same-process readers and the atomic rename step
// on win32 only; Linux/POSIX rename(2) remains fully lock-free.
const win32PathGates = new Map<string, Win32PathGate>();

function getWin32PathGate(key: string): Win32PathGate {
  let gate = win32PathGates.get(key);
  if (!gate) {
    gate = { activeReaders: 0, activeWriter: false, waitingWriters: [], waitingReaders: [] };
    win32PathGates.set(key, gate);
  }
  return gate;
}

function maybeCleanupWin32Gate(key: string, gate: Win32PathGate): void {
  if (
    gate.activeReaders === 0 &&
    !gate.activeWriter &&
    gate.waitingWriters.length === 0 &&
    gate.waitingReaders.length === 0
  ) {
    win32PathGates.delete(key);
  }
}

async function withWin32PathReadSlot<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  if (process.platform !== 'win32') {
    return await fn();
  }
  const key = normalizeForComparison(targetPath);
  const gate = getWin32PathGate(key);
  if (gate.activeWriter || gate.waitingWriters.length > 0) {
    await new Promise<void>((resolve) => gate.waitingReaders.push(resolve));
  } else {
    gate.activeReaders += 1;
  }
  try {
    return await fn();
  } finally {
    gate.activeReaders -= 1;
    if (gate.activeReaders === 0 && gate.waitingWriters.length > 0) {
      gate.activeWriter = true;
      const nextWriter = gate.waitingWriters.shift()!;
      nextWriter();
    } else {
      maybeCleanupWin32Gate(key, gate);
    }
  }
}

async function withWin32PathWriteSlot<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  if (process.platform !== 'win32') {
    return await fn();
  }
  const key = normalizeForComparison(targetPath);
  const gate = getWin32PathGate(key);
  if (gate.activeWriter || gate.activeReaders > 0) {
    await new Promise<void>((resolve) => gate.waitingWriters.push(resolve));
  } else {
    gate.activeWriter = true;
  }
  try {
    return await fn();
  } finally {
    gate.activeWriter = false;
    if (gate.waitingWriters.length > 0) {
      gate.activeWriter = true;
      const nextWriter = gate.waitingWriters.shift()!;
      nextWriter();
    } else if (gate.waitingReaders.length > 0) {
      const readers = gate.waitingReaders.splice(0, gate.waitingReaders.length);
      gate.activeReaders += readers.length;
      for (const wakeReader of readers) {
        wakeReader();
      }
    } else {
      maybeCleanupWin32Gate(key, gate);
    }
  }
}

const READ_OPEN_FLAGS =
  process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

export interface StoredScannerPairingRecord {
  pairingId: string;
  deviceId: string;
  actorId: string;
  sessionId: string;
  origin: string;
  displayName: string;
  model: string;
  transport: ScannerDeviceCapabilities['transport'];
  isSynthetic: boolean;
  status: 'PAIRED' | 'REVOKED';
  secretSaltHex: string;
  secretHashHex: string;
  pairedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface StoredScannerPageRecord {
  id: string;
  pageNumber: number;
  orderIndex: number;
  mimeType: 'image/png' | 'image/jpeg';
  extension: 'png' | 'jpg';
  widthPx: number;
  heightPx: number;
  dpi: number;
  colorMode: ScannerColorMode;
  source: ScannerSource;
  rotation: ScannerRotation;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export type RemotePairingChallengeStatus =
  | 'OPEN'
  | 'PENDING_OWNER_CONFIRMATION'
  | 'CONFIRMED'
  | 'REJECTED'
  | 'CONSUMED'
  | 'EXPIRED';

export interface StoredRemotePairingChallengeRecord {
  challengeId: string;
  actorId: string;
  origin: string;
  pairingSaltHex: string;
  pairingHashHex: string;
  pairingLookupHex?: string;
  status: RemotePairingChallengeStatus;
  attempts: number;
  maxAttempts: number;
  claimedByLabel: string | null;
  claimedHelperVersion: string | null;
  claimedProtocolVersion: number | null;
  claimedWorkerSha256: string | null;
  claimSecretSaltHex: string | null;
  claimSecretHashHex: string | null;
  confirmationCode: string | null;
  confirmedDeviceId: string | null;
  pendingTokenCiphertext: string | null;
  pendingTokenIv: string | null;
  pendingTokenTag: string | null;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
  consumedAt: string | null;
}

export interface StoredRemoteDeviceRecord {
  deviceId: string;
  pairingId: string;
  actorId: string;
  origin: string;
  displayName: string;
  model: string;
  helperVersion: string | null;
  protocolVersion: number | null;
  workerSha256: string | null;
  status: 'ACTIVE' | 'REVOKED';
  tokenSaltHex: string;
  tokenVerifierHex: string;
  dbRestoreEpoch: string;
  scannerOnline: boolean;
  driverAvailable: boolean;
  supportsDuplex: false;
  maxAdfSheets: number;
  lastHeartbeatAt: string | null;
  rotateAfter: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface StoredRemoteRateLimitRecord {
  windowStartedAtMs: number;
  count: number;
}

export interface StoredRemoteSubmittedPage {
  pageId: string;
  pageSeq: number;
  idempotencyKey: string;
  sha256: string;
  mimeType: 'image/png' | 'image/jpeg';
  extension: 'png' | 'jpg';
  widthPx: number;
  heightPx: number;
  sizeBytes: number;
  createdAt: string;
}

export interface StoredRemoteScanBatch {
  batchId: string;
  batchSeq: number;
  leaseId: string | null;
  leaseExpiresAt: string | null;
  queuedAt: string;
  claimedAt: string | null;
  requestedBySessionId: string;
  captureStartedAt: string | null;
  maxPages: number;
  source: ScannerSource;
  colorMode: ScannerColorMode;
  dpi: number;
  paperSize: ScannerPaperSize;
  duplex: false;
  capturedCount: number;
  expectedCount: number;
  submittedPages: Record<string, StoredRemoteSubmittedPage>;
  targetPageId?: string | null;
}

export interface StoredScannerJobRecord {
  jobId: string;
  state: ScannerJobState;
  version: number;
  actorId: string;
  sessionId: string;
  origin: string;
  matterId: string;
  proceedingId: string | null;
  deviceId: string;
  pairingId: string;
  transport?: ScannerDeviceCapabilities['transport'];
  isSynthetic: boolean;
  ephemeralGrantId: string;
  ephemeralGrantExpiresAt: string;
  settings: ScannerJobSettingsDTO;
  pages: StoredScannerPageRecord[];
  totalPageBytes: number;
  maxTotalBytes: number;
  maxPages: number;
  warnings: ScannerJobWarningDTO[];
  lastError: ScannerJobErrorDTO | null;
  finalizedDocumentId: string | null;
  finalizeAttemptId: string | null;
  finalizeIdempotencyKey: string | null;
  finalizeRequestHash: string | null;
  finalizeStartedAt: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  remoteBatch?: StoredRemoteScanBatch | null;
}

export interface ScannerStorageOptions {
  storageRoot?: string;
}

export interface ScannerFileLockOptions extends ScannerStorageOptions {
  waitTimeoutMs?: number;
  staleMs?: number;
}

export interface SweepScannerStagingOptions extends ScannerStorageOptions {
  db?: PrismaClient;
  now?: Date;
  /** Periodic worker only. Leave device, pairing and lock housekeeping to recovery. */
  periodic?: { db: PrismaClient; shouldStop: () => boolean; cursor?: string };
}

export interface SweepScannerStagingResult {
  skipped: boolean;
  reason?: string;
  deletedJobCount: number;
  deletedPairingCount: number;
  deletedChallengeCount?: number;
  deletedLockCount?: number;
}

export interface OpenedScannerPagePreview {
  readonly sizeBytes: number;
  createStream(): Readable;
  close(): Promise<void>;
}

function assertValidUuid(value: string, label: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new DocumentValidationError(`معرف ${label} غير صالح.`);
  }
  return value.toLowerCase();
}

function normalizeForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(candidate: string, boundary: string): boolean {
  const rel = path.relative(
    normalizeForComparison(boundary),
    normalizeForComparison(candidate)
  );
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function resolveScannerStagingDirs(options?: ScannerStorageOptions): {
  storageRoot: string;
  stagingBase: string;
  pairingsDir: string;
  jobsDir: string;
  locksDir: string;
  remoteChallengesDir: string;
  remoteDevicesDir: string;
  remoteRateLimitsDir: string;
} {
  const storageRoot = resolveSafeStorageRoot(options?.storageRoot);
  const stagingBase = path.join(storageRoot, SCANNER_STAGING_DIR_NAME);
  return {
    storageRoot,
    stagingBase,
    pairingsDir: path.join(stagingBase, 'pairings'),
    jobsDir: path.join(stagingBase, 'jobs'),
    locksDir: path.join(stagingBase, 'locks'),
    remoteChallengesDir: path.join(stagingBase, 'remote-challenges'),
    remoteDevicesDir: path.join(stagingBase, 'remote-devices'),
    remoteRateLimitsDir: path.join(stagingBase, 'remote-rate-limits'),
  };
}

function hashScopeKey(scopeKey: string): string {
  return crypto.createHash('sha256').update(scopeKey, 'utf8').digest('hex');
}

function resolveLockFilePath(scopeKey: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  filePath: string;
} {
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    filePath: resolveSafeKeyPath(stagingBase, `locks/${hashScopeKey(scopeKey)}.lock`, storageRoot),
  };
}

function resolveRemoteChallengePath(challengeId: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  filePath: string;
} {
  const validId = assertValidUuid(challengeId, 'طلب الاقتران');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    filePath: resolveSafeKeyPath(stagingBase, `remote-challenges/${validId}.json`, storageRoot),
  };
}

function resolveRemoteDevicePath(deviceId: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  filePath: string;
} {
  const validId = assertValidUuid(deviceId, 'الجهاز المقترن');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    filePath: resolveSafeKeyPath(stagingBase, `remote-devices/${validId}.json`, storageRoot),
  };
}

function resolveRemoteRateLimitPath(scopeKey: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  filePath: string;
} {
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    filePath: resolveSafeKeyPath(
      stagingBase,
      `remote-rate-limits/${hashScopeKey(scopeKey)}.json`,
      storageRoot
    ),
  };
}

function resolvePairingPath(pairingId: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  filePath: string;
} {
  const validId = assertValidUuid(pairingId, 'الاقتران');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    filePath: resolveSafeKeyPath(stagingBase, `pairings/${validId}.json`, storageRoot),
  };
}

function resolveJobDirPath(jobId: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  stagingBase: string;
  jobDir: string;
} {
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    stagingBase,
    jobDir: resolveSafeKeyPath(stagingBase, `jobs/${validJobId}`, storageRoot),
  };
}

function resolveJobJsonPath(jobId: string, options?: ScannerStorageOptions): {
  storageRoot: string;
  filePath: string;
} {
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return {
    storageRoot,
    filePath: resolveSafeKeyPath(stagingBase, `jobs/${validJobId}/job.json`, storageRoot),
  };
}

export function resolveScannerPageFilePath(
  jobId: string,
  pageId: string,
  extension: 'png' | 'jpg',
  options?: ScannerStorageOptions
): string {
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const validPageId = assertValidUuid(pageId, 'الصفحة');
  if (extension !== 'png' && extension !== 'jpg') {
    throw new DocumentStoragePathError('امتداد صفحة المسح المؤقتة غير صالح.');
  }
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return resolveSafeKeyPath(
    stagingBase,
    `jobs/${validJobId}/pages/${validPageId}.${extension}`,
    storageRoot
  );
}

export function resolveScannerAssembledPdfPath(
  jobId: string,
  options?: ScannerStorageOptions
): string {
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  return resolveSafeKeyPath(stagingBase, `jobs/${validJobId}/assembled.pdf`, storageRoot);
}

async function ensurePrivateDir(dirPath: string, stopAtDir: string): Promise<void> {
  const resolvedDir = path.resolve(dirPath);
  const boundary = path.resolve(stopAtDir);
  if (!isSameOrInside(resolvedDir, boundary)) {
    throw new DocumentStoragePathError('مسار مجلد المسح المؤقت خارج حدود التخزين المسموح بها.');
  }
  await fs.promises.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  let current = resolvedDir;
  while (true) {
    await fs.promises.chmod(current, 0o700).catch(() => {});
    if (current === boundary) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function writeAll(handle: fs.promises.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new DocumentStoragePathError('تعذر إكمال كتابة بيانات المسح المؤقتة.');
    }
    offset += bytesWritten;
  }
}

async function unlinkIfExists(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.unlink(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function writeAtomicFile(
  targetPath: string,
  data: Buffer,
  storageRoot: string
): Promise<void> {
  const parentDir = path.dirname(targetPath);
  const parentExistedBefore = fs.existsSync(parentDir);
  await ensurePrivateDir(parentDir, storageRoot);
  const tempPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tempPath, 'wx', 0o600);
    if (process.platform !== 'win32') {
      await handle.chmod(0o600).catch(() => {});
    }
    await writeAll(handle, data);
    await handle.sync();
    await handle.close();
    handle = null;
    await withWin32PathWriteSlot(targetPath, async () => {
      for (let attempt = 0; attempt < RENAME_RETRY_MAX_ATTEMPTS; attempt++) {
        try {
          await fs.promises.rename(tempPath, targetPath);
          return;
        } catch (err) {
          const code = getErrnoCode(err);
          const isTransientRename =
            code !== undefined && TRANSIENT_RENAME_ERROR_CODES.has(code);
          if (!isTransientRename || attempt + 1 >= RENAME_RETRY_MAX_ATTEMPTS) {
            throw err;
          }
          const delayMs =
            RENAME_RETRY_BACKOFF_MS[attempt] ??
            RENAME_RETRY_BACKOFF_MS[RENAME_RETRY_BACKOFF_MS.length - 1];
          await sleepMs(delayMs);
        }
      }
    });
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlinkIfExists(tempPath).catch(() => {});
    if (!parentExistedBefore) {
      await fs.promises.rmdir(parentDir).catch(() => {});
    }
    throw err;
  }
}

async function openSafeReadHandle(targetPath: string): Promise<SafeReadHandleResult> {
  let preStat: fs.BigIntStats;
  try {
    preStat = await fs.promises.lstat(targetPath, { bigint: true });
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return { kind: 'missing' };
    }
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') {
      return { kind: 'symlink_or_nonfile' };
    }
    if (isTransientFsCode(code)) {
      return { kind: 'transient_fs', code };
    }
    throw err;
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    return { kind: 'symlink_or_nonfile' };
  }

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(targetPath, READ_OPEN_FLAGS);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      // lstat just saw a regular file; ENOENT during open indicates mid-rename replacement.
      return { kind: 'replaced' };
    }
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') {
      return { kind: 'symlink_or_nonfile' };
    }
    if (isTransientFsCode(code)) {
      return { kind: 'transient_fs', code };
    }
    throw err;
  }

  try {
    const postStat = await handle.stat({ bigint: true });
    if (!postStat.isFile()) {
      await handle.close().catch(() => {});
      return { kind: 'symlink_or_nonfile' };
    }
    if (postStat.dev !== preStat.dev || postStat.ino !== preStat.ino) {
      await handle.close().catch(() => {});
      return { kind: 'replaced' };
    }
    return { kind: 'ok', handle };
  } catch (err) {
    await handle.close().catch(() => {});
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return { kind: 'replaced' };
    }
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') {
      return { kind: 'symlink_or_nonfile' };
    }
    if (isTransientFsCode(code)) {
      return { kind: 'transient_fs', code };
    }
    throw err;
  }
}

async function classifyMissingWithParentCheck(
  filePath: string
): Promise<'missing' | 'symlink_or_nonfile' | 'replaced' | 'transient_fs'> {
  const parentDir = path.dirname(filePath);
  let parentStat: fs.Stats;
  try {
    parentStat = await fs.promises.lstat(parentDir);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return 'missing';
    }
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') {
      return 'symlink_or_nonfile';
    }
    if (isTransientFsCode(code)) {
      return 'transient_fs';
    }
    throw err;
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return 'symlink_or_nonfile';
  }
  return 'replaced';
}

async function readHandleBounded(handle: fs.promises.FileHandle, maxBytes: number): Promise<Buffer> {
  const st = await handle.stat();
  if (!st.isFile() || st.size < 0) {
    throw new DocumentStoragePathError('حجم ملف المسح المؤقت غير صالح.');
  }
  if (st.size > maxBytes) {
    throw new DocumentStoragePathError('حجم ملف المسح المؤقت يتجاوز الحد المسموح به.');
  }
  const buf = Buffer.allocUnsafe(st.size);
  let offset = 0;
  while (offset < st.size) {
    const { bytesRead } = await handle.read(buf, offset, st.size - offset, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === st.size ? buf : buf.subarray(0, offset);
}

async function readJsonFileSafe<T>(
  filePath: string,
  options?: { retryIfParentDirExists?: boolean }
): Promise<T | null> {
  const retryIfParentDirExists = options?.retryIfParentDirExists === true;
  let parseFailureCount = 0;

  for (let attempt = 0; attempt < READ_RETRY_MAX_ATTEMPTS; attempt++) {
    const backoffMs =
      READ_RETRY_BACKOFF_MS[attempt] ??
      READ_RETRY_BACKOFF_MS[READ_RETRY_BACKOFF_MS.length - 1];

    const stepResult = await withWin32PathReadSlot<
      | { outcome: 'return'; value: T | null }
      | { outcome: 'retry_transient' }
      | { outcome: 'retry_parse' }
    >(filePath, async () => {
      const opened = await openSafeReadHandle(filePath);

      if (opened.kind === 'symlink_or_nonfile') {
        return { outcome: 'return', value: null };
      }

      if (opened.kind === 'missing') {
        if (!retryIfParentDirExists) {
          return { outcome: 'return', value: null };
        }
        const missingClass = await classifyMissingWithParentCheck(filePath);
        if (missingClass === 'missing' || missingClass === 'symlink_or_nonfile') {
          return { outcome: 'return', value: null };
        }
        return { outcome: 'retry_transient' };
      }

      if (opened.kind === 'replaced' || opened.kind === 'transient_fs') {
        return { outcome: 'retry_transient' };
      }

      const { handle } = opened;
      let raw: Buffer;
      let readFailedTransiently = false;
      try {
        raw = await readHandleBounded(handle, MAX_JSON_RECORD_BYTES);
      } catch (err) {
        const code = getErrnoCode(err);
        if (isTransientFsCode(code)) {
          readFailedTransiently = true;
          raw = Buffer.alloc(0);
        } else {
          return { outcome: 'return', value: null };
        }
      } finally {
        await handle.close().catch(() => {});
      }

      if (readFailedTransiently) {
        return { outcome: 'retry_transient' };
      }

      if (raw.byteLength === 0) {
        return { outcome: 'retry_parse' };
      }

      try {
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { outcome: 'retry_parse' };
        }
        return { outcome: 'return', value: parsed as T };
      } catch {
        return { outcome: 'retry_parse' };
      }
    });

    if (stepResult.outcome === 'return') {
      return stepResult.value;
    }

    if (stepResult.outcome === 'retry_parse') {
      parseFailureCount += 1;
      if (parseFailureCount <= 1 && attempt + 1 < READ_RETRY_MAX_ATTEMPTS) {
        await sleepMs(backoffMs);
        continue;
      }
      return null;
    }

    if (attempt + 1 >= READ_RETRY_MAX_ATTEMPTS) {
      throw new ScannerTransientStorageError();
    }
    await sleepMs(backoffMs);
  }

  throw new ScannerTransientStorageError();
}

export async function writeScannerPairingRecord(
  record: StoredScannerPairingRecord,
  options?: ScannerStorageOptions
): Promise<void> {
  const { storageRoot, filePath } = resolvePairingPath(record.pairingId, options);
  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  await writeAtomicFile(filePath, payload, storageRoot);
}

export async function readScannerPairingRecord(
  pairingId: string,
  options?: ScannerStorageOptions
): Promise<StoredScannerPairingRecord | null> {
  const { filePath } = resolvePairingPath(pairingId, options);
  return await readJsonFileSafe<StoredScannerPairingRecord>(filePath);
}

export async function listScannerPairingIds(options?: ScannerStorageOptions): Promise<string[]> {
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const pairingsDir = resolveSafeKeyPath(stagingBase, 'pairings', storageRoot);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(pairingsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue;
    const base = entry.name.slice(0, -'.json'.length);
    if (UUID_RE.test(base)) {
      ids.push(base.toLowerCase());
    }
  }
  ids.sort();
  return ids;
}

export async function deleteScannerPairingRecord(
  pairingId: string,
  options?: ScannerStorageOptions
): Promise<boolean> {
  const { filePath } = resolvePairingPath(pairingId, options);
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new DocumentStoragePathError('تم رفض حذف رابط رمزي داخل مجلد الاقتران.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return await unlinkIfExists(filePath);
}

export async function writeScannerJobRecord(
  record: StoredScannerJobRecord,
  options?: ScannerStorageOptions
): Promise<void> {
  const { storageRoot, filePath } = resolveJobJsonPath(record.jobId, options);
  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  await writeAtomicFile(filePath, payload, storageRoot);
}

export async function readScannerJobRecord(
  jobId: string,
  options?: ScannerStorageOptions
): Promise<StoredScannerJobRecord | null> {
  const { filePath } = resolveJobJsonPath(jobId, options);
  return await readJsonFileSafe<StoredScannerJobRecord>(filePath, {
    retryIfParentDirExists: true,
  });
}

export async function listScannerJobIds(options?: ScannerStorageOptions): Promise<string[]> {
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const jobsDir = resolveSafeKeyPath(stagingBase, 'jobs', storageRoot);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(jobsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (UUID_RE.test(entry.name)) {
      ids.push(entry.name.toLowerCase());
    }
  }
  ids.sort();
  return ids;
}

export async function writeScannerPageBytes(
  jobId: string,
  pageId: string,
  extension: 'png' | 'jpg',
  bytes: Buffer,
  options?: ScannerStorageOptions
): Promise<string> {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
    throw new DocumentValidationError('بيانات الصفحة الممسوحة فارغة.');
  }
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new DocumentValidationError(
      'حجم الصفحة الممسوحة يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
      { file: 'حجم الصفحة يتجاوز 25 ميجابايت' },
      'PAYLOAD_TOO_LARGE'
    );
  }
  const { storageRoot } = resolveScannerStagingDirs(options);
  const filePath = resolveScannerPageFilePath(jobId, pageId, extension, options);
  await writeAtomicFile(filePath, bytes, storageRoot);
  return filePath;
}

export async function deleteScannerPageFile(
  jobId: string,
  pageId: string,
  extension: 'png' | 'jpg',
  options?: ScannerStorageOptions
): Promise<boolean> {
  const filePath = resolveScannerPageFilePath(jobId, pageId, extension, options);
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new DocumentStoragePathError('تم رفض حذف رابط رمزي داخل مجلد الصفحات المؤقتة.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return await unlinkIfExists(filePath);
}

export async function openScannerPagePreview(
  jobId: string,
  pageId: string,
  extension: 'png' | 'jpg',
  options?: ScannerStorageOptions
): Promise<OpenedScannerPagePreview> {
  const filePath = resolveScannerPageFilePath(jobId, pageId, extension, options);

  let handle: fs.promises.FileHandle | null = null;
  let st: fs.Stats | null = null;
  for (let attempt = 0; attempt < READ_RETRY_MAX_ATTEMPTS; attempt++) {
    const backoffMs =
      READ_RETRY_BACKOFF_MS[attempt] ??
      READ_RETRY_BACKOFF_MS[READ_RETRY_BACKOFF_MS.length - 1];
    const opened = await openSafeReadHandle(filePath);
    if (opened.kind === 'symlink_or_nonfile' || opened.kind === 'missing') {
      throw new DocumentNotFoundError('ملف معاينة الصفحة الممسوحة غير متاح.');
    }
    if (opened.kind === 'replaced' || opened.kind === 'transient_fs') {
      if (attempt + 1 >= READ_RETRY_MAX_ATTEMPTS) {
        throw new ScannerTransientStorageError();
      }
      await sleepMs(backoffMs);
      continue;
    }

    try {
      const stat = await opened.handle.stat();
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DOCUMENT_BYTES) {
        await opened.handle.close().catch(() => {});
        throw new DocumentNotFoundError('ملف معاينة الصفحة الممسوحة غير صالح.');
      }
      handle = opened.handle;
      st = stat;
      break;
    } catch (err) {
      await opened.handle.close().catch(() => {});
      if (err instanceof DocumentNotFoundError) {
        throw err;
      }
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || isTransientFsCode(code)) {
        if (attempt + 1 >= READ_RETRY_MAX_ATTEMPTS) {
          throw new ScannerTransientStorageError();
        }
        await sleepMs(backoffMs);
        continue;
      }
      throw err;
    }
  }

  if (!handle || !st) {
    throw new ScannerTransientStorageError();
  }
  const openedHandle = handle;
  const openedStat = st;

  let closed = false;
  let consumed = false;
  return {
    sizeBytes: openedStat.size,
    createStream(): Readable {
      if (closed || consumed) {
        throw new DocumentNotFoundError('ملف معاينة الصفحة الممسوحة غير متاح.');
      }
      consumed = true;
      const stream = openedHandle.createReadStream({ start: 0, autoClose: true });
      stream.once('close', () => {
        closed = true;
      });
      return stream;
    },
    async close(): Promise<void> {
      if (!closed) {
        closed = true;
        await openedHandle.close().catch(() => {});
      }
    },
  };
}

export async function deleteScannerAssembledPdfFiles(
  jobId: string,
  options?: ScannerStorageOptions
): Promise<void> {
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const pdfPath = resolveSafeKeyPath(stagingBase, `jobs/${validJobId}/assembled.pdf`, storageRoot);
  const tmpPath = resolveSafeKeyPath(
    stagingBase,
    `jobs/${validJobId}/assembled.pdf.tmp`,
    storageRoot
  );
  await unlinkIfExists(pdfPath).catch(() => {});
  await unlinkIfExists(tmpPath).catch(() => {});
}

export async function deleteScannerJobPayloadFiles(
  jobId: string,
  options?: ScannerStorageOptions
): Promise<void> {
  const validJobId = assertValidUuid(jobId, 'جلسة المسح');
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const pagesDir = resolveSafeKeyPath(stagingBase, `jobs/${validJobId}/pages`, storageRoot);
  try {
    const st = await fs.promises.lstat(pagesDir);
    if (st.isSymbolicLink()) {
      throw new DocumentStoragePathError('تم رفض حذف رابط رمزي داخل مجلد جلسة المسح.');
    }
    await fs.promises.rm(pagesDir, { recursive: true, force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  await deleteScannerAssembledPdfFiles(validJobId, options);
}

export async function deleteScannerJobOwnedFiles(
  jobId: string,
  options?: ScannerStorageOptions
): Promise<boolean> {
  const { jobDir } = resolveJobDirPath(jobId, options);
  try {
    const st = await fs.promises.lstat(jobDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DocumentStoragePathError('تم رفض حذف مسار غير صالح داخل مجلد المسح المؤقت.');
    }
    await fs.promises.rm(jobDir, { recursive: true, force: true });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

// Never turn a worker restart into a scanner restart. A helper can still own
// a live capture while the worker is down. Only reclaim abandoned capture
// states after both the job and the last activity have aged out.
function expiredWorkerJob(job: StoredScannerJobRecord, id: string, nowMs: number): boolean {
  if (job.jobId !== id || !(Date.parse(job.expiresAt) <= nowMs)) return false;
  const batch = job.remoteBatch;
  if (batch?.leaseExpiresAt != null && !(Date.parse(batch.leaseExpiresAt) <= nowMs)) return false;
  if (batch?.leaseId && !batch.leaseExpiresAt) return false;
  switch (job.state) {
    case 'CAPTURING':
    case 'QUEUED_FOR_HELPER':
    case 'AWAITING_CAPTURE_START':
      return Date.parse(job.updatedAt) <= nowMs - 60 * 60_000;
    case 'OPEN':
    case 'INTERRUPTED':
    case 'READY_FOR_REVIEW':
    case 'EXPIRED':
    case 'CANCELLED':
    case 'FINALIZED':
      return true;
    default:
      // FINALIZING requires reconciliation with the upload attempt in PG.
      return false;
  }
}

export async function sweepExpiredScannerStaging(
  options?: SweepScannerStagingOptions
): Promise<SweepScannerStagingResult> {
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();

  if (isRestoreModeEnvActive()) {
    return {
      skipped: true,
      reason: 'RESTORE_MODE_ACTIVE',
      deletedJobCount: 0,
      deletedPairingCount: 0,
    };
  }

  let gateActive = true;
  try {
    gateActive = await isBackupWriteGateActive(options?.periodic?.db ?? options?.db, now);
  } catch {
    return {
      skipped: true,
      reason: 'BACKUP_GATE_CHECK_FAILED',
      deletedJobCount: 0,
      deletedPairingCount: 0,
    };
  }
  if (gateActive) {
    return {
      skipped: true,
      reason: 'BACKUP_MAINTENANCE_ACTIVE',
      deletedJobCount: 0,
      deletedPairingCount: 0,
    };
  }

  let deletedJobCount = 0;
  let deletedPairingCount = 0;

  const periodic = options?.periodic;
  const jobIds = await listScannerJobIds(options);
  // Rotate past busy or unreadable prefixes when a pass reaches its time budget.
  if (periodic) {
    jobIds.sort();
    const cursor = periodic.cursor;
    if (cursor) {
      const start = jobIds.findIndex((id) => id > cursor);
      if (start > 0) jobIds.push(...jobIds.splice(0, start));
    }
  }
  const stopAt = Date.now() + 5_000;
  for (const jobId of jobIds) {
    if (periodic && (isRestoreModeEnvActive() || periodic.shouldStop() || Date.now() >= stopAt || deletedJobCount >= 32)) break;
    if (periodic) periodic.cursor = jobId;
    let record: StoredScannerJobRecord | null;
    try {
      record = await readScannerJobRecord(jobId, options);
      if (periodic) {
        if (!record || !expiredWorkerJob(record, jobId, nowMs)) continue;
        // Same cross-process exclusion as helper uploads and finalization.
        // Hold the shared maintenance gate through the filesystem operation.
        const removed = await withScannerFileLock(`job:${jobId}`, async () => {
          const current = await readScannerJobRecord(jobId, options);
          if (!current || current.version !== record?.version ||
              !expiredWorkerJob(current, jobId, nowMs)) return false;
          return periodic.db.$transaction(async (tx) => {
            if (await isBackupWriteGateActiveInTx(tx, { lockWaitMs: 250 })) return false;
            if (periodic.shouldStop() || isRestoreModeEnvActive()) return false;
            return deleteScannerJobOwnedFiles(jobId, options);
          });
        }, { storageRoot: options?.storageRoot, waitTimeoutMs: 200 });
        if (removed) deletedJobCount++;
        continue;
      }
    } catch (err) {
      if (err instanceof ScannerTransientStorageError || (periodic && err instanceof ScannerLockBusyError)) {
        continue;
      }
      throw err;
    }
    if (!record) {
      continue;
    }
    const expiresMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      if (record.state === 'FINALIZING') {
        // Never wipe an in-flight finalizing job blindly before restart recovery checks PG.
        continue;
      }
      const deleted = await deleteScannerJobOwnedFiles(jobId, options);
      if (deleted) deletedJobCount += 1;
    }
  }

  if (periodic) return { skipped: false, deletedJobCount, deletedPairingCount };

  const pairingIds = await listScannerPairingIds(options);
  for (const pairingId of pairingIds) {
    let record: StoredScannerPairingRecord | null;
    try {
      record = await readScannerPairingRecord(pairingId, options);
    } catch (err) {
      if (err instanceof ScannerTransientStorageError) {
        continue;
      }
      throw err;
    }
    if (!record) {
      continue;
    }
    const expiresMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs || record.status === 'REVOKED') {
      const deleted = await deleteScannerPairingRecord(pairingId, options);
      if (deleted) deletedPairingCount += 1;
    }
  }

  let deletedChallengeCount = 0;
  const challengeIds = await listRemoteChallengeIds(options);
  for (const challengeId of challengeIds) {
    let record: StoredRemotePairingChallengeRecord | null;
    try {
      record = await readRemoteChallengeRecord(challengeId, options);
    } catch (err) {
      if (err instanceof ScannerTransientStorageError) {
        continue;
      }
      throw err;
    }
    if (!record) {
      continue;
    }
    const expiresMs = Date.parse(record.expiresAt);
    if (
      !Number.isFinite(expiresMs) ||
      expiresMs <= nowMs ||
      record.status === 'CONSUMED' ||
      record.status === 'REJECTED' ||
      record.status === 'EXPIRED'
    ) {
      const deleted = await deleteRemoteChallengeRecord(challengeId, options);
      if (deleted) deletedChallengeCount += 1;
    }
  }

  let deletedLockCount = 0;
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const locksDir = resolveSafeKeyPath(stagingBase, 'locks', storageRoot);
  let lockEntries: fs.Dirent[] = [];
  try {
    lockEntries = await fs.promises.readdir(locksDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  for (const entry of lockEntries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.lock')) continue;
    const lockPath = resolveSafeKeyPath(stagingBase, `locks/${entry.name}`, storageRoot);
    let lockPayload: { expiresAtMs?: unknown } | null;
    try {
      lockPayload = await readJsonFileSafe<{ expiresAtMs?: unknown }>(lockPath);
    } catch (err) {
      if (err instanceof ScannerTransientStorageError) {
        continue;
      }
      throw err;
    }
    if (
      lockPayload &&
      typeof lockPayload.expiresAtMs === 'number' &&
      Number.isFinite(lockPayload.expiresAtMs) &&
      lockPayload.expiresAtMs <= Date.now()
    ) {
      const deleted = await unlinkIfExists(lockPath).catch(() => false);
      if (deleted) deletedLockCount += 1;
    }
  }

  const rateLimitsDir = resolveSafeKeyPath(stagingBase, 'remote-rate-limits', storageRoot);
  let rateEntries: fs.Dirent[] = [];
  try {
    rateEntries = await fs.promises.readdir(rateLimitsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  for (const entry of rateEntries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue;
    const ratePath = resolveSafeKeyPath(stagingBase, `remote-rate-limits/${entry.name}`, storageRoot);
    let ratePayload: StoredRemoteRateLimitRecord | null;
    try {
      ratePayload = await readJsonFileSafe<StoredRemoteRateLimitRecord>(ratePath);
    } catch (err) {
      if (err instanceof ScannerTransientStorageError) {
        continue;
      }
      throw err;
    }
    if (
      ratePayload &&
      typeof ratePayload.windowStartedAtMs === 'number' &&
      Number.isFinite(ratePayload.windowStartedAtMs) &&
      nowMs - ratePayload.windowStartedAtMs >= 60 * 60 * 1000
    ) {
      await unlinkIfExists(ratePath).catch(() => false);
    }
  }

  return {
    skipped: false,
    deletedJobCount,
    deletedPairingCount,
    deletedChallengeCount,
    deletedLockCount,
  };
}

class ScannerLockBusyError extends DocumentStoragePathError {}

interface StoredFileLockPayload {
  lockId: string;
  pid: number;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export async function withScannerFileLock<T>(
  scopeKey: string,
  fn: () => Promise<T>,
  options?: ScannerFileLockOptions
): Promise<T> {
  const waitTimeoutMs = Math.max(200, options?.waitTimeoutMs ?? 5_000);
  const staleMs = Math.max(1_000, options?.staleMs ?? 15_000);
  const { storageRoot, filePath: lockPath } = resolveLockFilePath(scopeKey, options);
  await ensurePrivateDir(path.dirname(lockPath), storageRoot);

  const lockId = crypto.randomUUID();
  const deadlineMs = Date.now() + waitTimeoutMs;
  let acquired = false;

  while (!acquired) {
    const acquiredAtMs = Date.now();
    const payload: StoredFileLockPayload = {
      lockId,
      pid: process.pid,
      acquiredAtMs,
      expiresAtMs: acquiredAtMs + staleMs,
    };

    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(lockPath, 'wx', 0o600);
      if (process.platform !== 'win32') {
        await handle.chmod(0o600).catch(() => {});
      }
      await writeAll(handle, Buffer.from(JSON.stringify(payload), 'utf8'));
      await handle.sync();
      await handle.close();
      handle = null;
      acquired = true;
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
        handle = null;
        await unlinkIfExists(lockPath).catch(() => {});
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      const existing = await readJsonFileSafe<StoredFileLockPayload>(lockPath);
      const nowMs = Date.now();
      if (
        existing &&
        typeof existing.expiresAtMs === 'number' &&
        Number.isFinite(existing.expiresAtMs) &&
        existing.expiresAtMs <= nowMs
      ) {
        await unlinkIfExists(lockPath).catch(() => {});
        continue;
      }

      if (nowMs >= deadlineMs) {
        throw new ScannerLockBusyError(
          'تعذر الحصول على قفل عملية المسح الضوئي بسبب عملية متزامنة. يرجى المحاولة مجدداً.'
        );
      }

      const jitterMs = 20 + crypto.randomInt(41);
      await new Promise((resolve) => setTimeout(resolve, jitterMs));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = await readJsonFileSafe<StoredFileLockPayload>(lockPath);
      if (current && current.lockId === lockId) {
        await unlinkIfExists(lockPath).catch(() => {});
      }
    } catch (err) {
      if (!(err instanceof ScannerTransientStorageError)) {
        throw err;
      }
    }
  }
}

export async function writeRemoteChallengeRecord(
  record: StoredRemotePairingChallengeRecord,
  options?: ScannerStorageOptions
): Promise<void> {
  const { storageRoot, filePath } = resolveRemoteChallengePath(record.challengeId, options);
  await writeAtomicFile(filePath, Buffer.from(JSON.stringify(record), 'utf8'), storageRoot);
}

export async function readRemoteChallengeRecord(
  challengeId: string,
  options?: ScannerStorageOptions
): Promise<StoredRemotePairingChallengeRecord | null> {
  const { filePath } = resolveRemoteChallengePath(challengeId, options);
  return await readJsonFileSafe<StoredRemotePairingChallengeRecord>(filePath);
}

export async function listRemoteChallengeIds(
  options?: ScannerStorageOptions
): Promise<string[]> {
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const dir = resolveSafeKeyPath(stagingBase, 'remote-challenges', storageRoot);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue;
    const base = entry.name.slice(0, -'.json'.length);
    if (UUID_RE.test(base)) {
      ids.push(base.toLowerCase());
    }
  }
  ids.sort();
  return ids;
}

export async function deleteRemoteChallengeRecord(
  challengeId: string,
  options?: ScannerStorageOptions
): Promise<boolean> {
  const { filePath } = resolveRemoteChallengePath(challengeId, options);
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new DocumentStoragePathError('تم رفض حذف رابط رمزي داخل مجلد تحديات الاقتران.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return await unlinkIfExists(filePath);
}

export async function writeRemoteDeviceRecord(
  record: StoredRemoteDeviceRecord,
  options?: ScannerStorageOptions
): Promise<void> {
  const { storageRoot, filePath } = resolveRemoteDevicePath(record.deviceId, options);
  await writeAtomicFile(filePath, Buffer.from(JSON.stringify(record), 'utf8'), storageRoot);
}

export async function readRemoteDeviceRecord(
  deviceId: string,
  options?: ScannerStorageOptions
): Promise<StoredRemoteDeviceRecord | null> {
  const { filePath } = resolveRemoteDevicePath(deviceId, options);
  return await readJsonFileSafe<StoredRemoteDeviceRecord>(filePath);
}

export async function listRemoteDeviceIds(options?: ScannerStorageOptions): Promise<string[]> {
  const { storageRoot, stagingBase } = resolveScannerStagingDirs(options);
  const dir = resolveSafeKeyPath(stagingBase, 'remote-devices', storageRoot);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue;
    const base = entry.name.slice(0, -'.json'.length);
    if (UUID_RE.test(base)) {
      ids.push(base.toLowerCase());
    }
  }
  ids.sort();
  return ids;
}

export async function deleteRemoteDeviceRecord(
  deviceId: string,
  options?: ScannerStorageOptions
): Promise<boolean> {
  const { filePath } = resolveRemoteDevicePath(deviceId, options);
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new DocumentStoragePathError('تم رفض حذف رابط رمزي داخل مجلد الأجهزة البعيدة.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return await unlinkIfExists(filePath);
}

export async function checkAndConsumeRemoteRateLimit(
  scopeKey: string,
  maxCount: number,
  windowMs: number,
  nowMs: number,
  options?: ScannerStorageOptions
): Promise<{ allowed: boolean; count: number; retryAfterSeconds: number }> {
  return await withScannerFileLock(
    `rate-limit:${scopeKey}`,
    async () => {
      const { storageRoot, filePath } = resolveRemoteRateLimitPath(scopeKey, options);
      const existing = await readJsonFileSafe<StoredRemoteRateLimitRecord>(filePath);
      if (
        !existing ||
        typeof existing.windowStartedAtMs !== 'number' ||
        !Number.isFinite(existing.windowStartedAtMs) ||
        nowMs - existing.windowStartedAtMs >= windowMs ||
        nowMs < existing.windowStartedAtMs
      ) {
        const next: StoredRemoteRateLimitRecord = { windowStartedAtMs: nowMs, count: 1 };
        await writeAtomicFile(filePath, Buffer.from(JSON.stringify(next), 'utf8'), storageRoot);
        return { allowed: true, count: 1, retryAfterSeconds: 0 };
      }

      if (existing.count >= maxCount) {
        const retryAfterMs = Math.max(1_000, existing.windowStartedAtMs + windowMs - nowMs);
        return {
          allowed: false,
          count: existing.count,
          retryAfterSeconds: Math.ceil(retryAfterMs / 1_000),
        };
      }

      const next: StoredRemoteRateLimitRecord = {
        windowStartedAtMs: existing.windowStartedAtMs,
        count: existing.count + 1,
      };
      await writeAtomicFile(filePath, Buffer.from(JSON.stringify(next), 'utf8'), storageRoot);
      return { allowed: true, count: next.count, retryAfterSeconds: 0 };
    },
    options
  );
}
