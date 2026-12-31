#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertNoSecretCliFlags,
  parseCliFlags,
  readSecretEnvOrFile,
  sanitizeBackupId,
} from '../backup-lib.mjs';
import { runCoordinatedBackup } from '../run-backup.mjs';
import {
  assertNotRestoreMode,
  createCodedError,
  GENERATION_ID_RE,
  parseStrictIsoTimestamp,
  redactReplicationSecrets,
  validateReleaseIdentity,
} from './common.mjs';
import { publishLocalGeneration } from './generation-publisher.mjs';
import { getCairoScheduleSlot } from './schedule-and-alerts.mjs';

const DEFAULT_RUN_LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const HEX_SNAP_RE = /^[0-9a-f]{8,64}$/i;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function acquireLocalRunLock({ lockFilePath, staleMs = DEFAULT_RUN_LOCK_STALE_MS, now = () => Date.now() }) {
  const resolved = path.resolve(lockFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const ownerId = `local-bkp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const acquiredAtUtc = new Date(now()).toISOString();
  const payload = JSON.stringify({
    ownerId,
    pid: process.pid,
    host: os.hostname(),
    acquiredAtUtc,
  }, null, 2) + '\n';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(resolved, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        ownerId,
        lockFilePath: resolved,
        acquiredAtUtc,
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(resolved, 'utf8'));
            if (cur?.ownerId === ownerId) {
              fs.unlinkSync(resolved);
            }
          } catch {
            // best effort cleanup
          }
        },
      };
    } catch (err) {
      if (!err || typeof err !== 'object' || err.code !== 'EEXIST') {
        throw createCodedError('LOCAL_BACKUP_LOCK_FAILED', `cannot create run lockfile (${err?.code ?? 'ERR'})`, err);
      }
      if (attempt === 1) {
        throw createCodedError('LOCAL_BACKUP_ALREADY_RUNNING', 'another local backup/publish run holds the lock');
      }
      let stale = false;
      try {
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw createCodedError('LOCAL_BACKUP_LOCK_FAILED', 'run lockfile must be a regular non-symlink file');
        }
        const existing = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        const existingMs = Date.parse(existing?.acquiredAtUtc ?? '');
        const ageMs = Number.isNaN(existingMs) ? Infinity : (now() - existingMs);
        const sameHost = !existing?.host || existing.host === os.hostname();
        if (ageMs > staleMs && (!sameHost || !isPidAlive(Number(existing?.pid)))) {
          stale = true;
        }
      } catch (readErr) {
        if (readErr?.code === 'LOCAL_BACKUP_LOCK_FAILED') throw readErr;
        const stat = fs.lstatSync(resolved);
        if (now() - stat.mtimeMs > staleMs) {
          stale = true;
        }
      }
      if (!stale) {
        throw createCodedError('LOCAL_BACKUP_ALREADY_RUNNING', 'another local backup/publish run holds the lock');
      }
      try {
        fs.unlinkSync(resolved);
      } catch {
        // retry decides atomically
      }
    }
  }
  throw createCodedError('LOCAL_BACKUP_ALREADY_RUNNING', 'could not acquire local backup lock');
}

function findLatestCompletedGenerationIdInDir(exportDir) {
  const genRoot = path.join(path.resolve(exportDir), 'generations');
  if (!fs.existsSync(genRoot)) return null;
  const stat = fs.lstatSync(genRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw createCodedError('INVALID_EXPORT_DIR', 'exportDir/generations must be a regular directory');
  }
  const ids = [];
  for (const entry of fs.readdirSync(genRoot, { withFileTypes: true })) {
    if (!GENERATION_ID_RE.test(entry.name)) continue;
    const genDir = path.join(genRoot, entry.name);
    const completePath = path.join(genDir, 'COMPLETE.json');
    if (fs.existsSync(completePath)) {
      const cStat = fs.lstatSync(completePath);
      if (!cStat.isSymbolicLink() && cStat.isFile()) {
        ids.push(entry.name);
      }
    }
  }
  if (ids.length === 0) return null;
  ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ids[ids.length - 1];
}

function validateFreshBackupResult(backup) {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    throw createCodedError('INCOMPLETE_BACKUP_METADATA', 'backup result object is missing');
  }
  if (backup.ok !== true) {
    throw createCodedError('INCOMPLETE_BACKUP_METADATA', 'backup did not report ok=true');
  }
  if (backup.verifiedReadData !== true) {
    throw createCodedError('INCOMPLETE_BACKUP_METADATA', 'backup did not complete with verifiedReadData=true');
  }
  for (const field of ['backupSetId', 'backupHostId', 'backupId', 'resticSnapshotId', 'snapshotConsistentAt', 'appReleaseVersion', 'gitRevision']) {
    if (typeof backup[field] !== 'string' || !backup[field].trim()) {
      throw createCodedError('INCOMPLETE_BACKUP_METADATA', `missing required fresh backup metadata field "${field}"`);
    }
  }
  const cleanBackupId = sanitizeBackupId(backup.backupId);
  const cleanSnapshotId = backup.resticSnapshotId.trim().toLowerCase();
  if (!HEX_SNAP_RE.test(cleanSnapshotId)) {
    throw createCodedError('INCOMPLETE_BACKUP_METADATA', 'resticSnapshotId must be an 8-64 character hex string');
  }
  const consistentIso = parseStrictIsoTimestamp(backup.snapshotConsistentAt, 'snapshotConsistentAt').toISOString();
  let release;
  try {
    release = validateReleaseIdentity({
      appReleaseVersion: backup.appReleaseVersion,
      gitRevision: backup.gitRevision,
    });
  } catch (err) {
    throw createCodedError(
      'INCOMPLETE_BACKUP_METADATA',
      err instanceof Error ? err.message : 'invalid release identity on backup result',
      err
    );
  }
  return {
    backupSetId: backup.backupSetId.trim(),
    backupHostId: backup.backupHostId.trim(),
    backupId: cleanBackupId,
    resticSnapshotId: cleanSnapshotId,
    snapshotConsistentAt: consistentIso,
    appReleaseVersion: release.appReleaseVersion,
    gitRevision: release.gitRevision,
  };
}

export async function runLocalBackupAndPublish(opts = {}) {
  const env = opts.env ?? process.env;
  // 1. Fail closed on RESTORE_MODE BEFORE lockfile, DB, or restic access.
  assertNotRestoreMode('local_backup_and_publish', { env });

  if (opts.skipReadData === true) {
    throw createCodedError('SKIP_READ_DATA_NOT_ALLOWED', 'scheduled local backups must enforce verifyReadData=true');
  }

  const repoDir = opts.repoDir;
  const exportDir = opts.exportDir;
  const storageRoot = opts.storageRoot;
  if (!repoDir || typeof repoDir !== 'string' || !repoDir.trim()) {
    throw createCodedError('INVALID_INPUT', 'repoDir is required');
  }
  if (!exportDir || typeof exportDir !== 'string' || !exportDir.trim()) {
    throw createCodedError('INVALID_INPUT', 'exportDir is required');
  }
  if (!storageRoot || typeof storageRoot !== 'string' || !storageRoot.trim()) {
    throw createCodedError('INVALID_INPUT', 'storageRoot is required');
  }
  if (!opts.databaseUrl || typeof opts.databaseUrl !== 'string' || !opts.databaseUrl.trim()) {
    throw createCodedError('INVALID_INPUT', 'databaseUrl is required');
  }
  if (!opts.resticPassword || typeof opts.resticPassword !== 'string' || !opts.resticPassword.trim()) {
    throw createCodedError('INVALID_INPUT', 'resticPassword is required');
  }

  const resolvedRepoDir = path.resolve(repoDir.trim());
  const resolvedExportDir = path.resolve(exportDir.trim());
  const resolvedStorageRoot = path.resolve(storageRoot.trim());
  const statusLedgerDir = opts.statusLedgerPath
    ? path.dirname(path.resolve(opts.statusLedgerPath))
    : null;
  const lockFilePath = opts.lockFilePath
    ? path.resolve(opts.lockFilePath)
    : statusLedgerDir
      ? path.join(statusLedgerDir, '.local-backup-publish.lock')
      : path.join(resolvedExportDir, '.local-backup-publish.lock');
  const leaseFilePath = opts.leaseFilePath
    ? path.resolve(opts.leaseFilePath)
    : statusLedgerDir
      ? path.join(statusLedgerDir, '.replication-lease.lock')
      : path.join(path.dirname(resolvedRepoDir), '.replication-lease.lock');
  if (path.resolve(lockFilePath) === path.resolve(leaseFilePath)) {
    throw createCodedError(
      'INVALID_LOCK_LEASE_CONFIG',
      'lockFilePath and leaseFilePath must be strictly distinct files'
    );
  }

  const lock = acquireLocalRunLock({
    lockFilePath,
    staleMs: opts.staleLockMs ?? DEFAULT_RUN_LOCK_STALE_MS,
  });

  const backupFn = typeof opts.backupFn === 'function' ? opts.backupFn : runCoordinatedBackup;
  const publishFn = typeof opts.publishFn === 'function' ? opts.publishFn : publishLocalGeneration;

  try {
    const backupRaw = await backupFn({
      databaseUrl: opts.databaseUrl,
      storageRoot: resolvedStorageRoot,
      resticRepo: resolvedRepoDir,
      resticPassword: opts.resticPassword,
      markerPath: opts.markerPath,
      repositoryTarget: 'LOCAL',
      verifyReadData: true,
      drainTimeoutMs: opts.drainTimeoutMs,
      gateLockTimeoutMs: opts.gateLockTimeoutMs,
      appDir: opts.appDir,
      officeId: opts.officeId,
      environment: opts.backupEnv,
      setName: opts.setName,
      backupHostId: opts.backupHostId,
      backupSetId: opts.backupSetId,
    });

    const verifiedBackup = validateFreshBackupResult(backupRaw);
    const cairoSlot = getCairoScheduleSlot(verifiedBackup.snapshotConsistentAt, 'local_6h').slotId;
    const previousGenerationId = findLatestCompletedGenerationIdInDir(resolvedExportDir);

    const published = await publishFn({
      repoDir: resolvedRepoDir,
      exportDir: resolvedExportDir,
      databaseUrl: opts.databaseUrl,
      leaseFilePath,
      previousGenerationId,
      backupSetId: verifiedBackup.backupSetId,
      backupHostId: verifiedBackup.backupHostId,
      sourceBackupId: verifiedBackup.backupId,
      resticSnapshotId: verifiedBackup.resticSnapshotId,
      snapshotConsistentAt: verifiedBackup.snapshotConsistentAt,
      cairoScheduleSlot: cairoSlot,
      appReleaseVersion: verifiedBackup.appReleaseVersion,
      gitRevision: verifiedBackup.gitRevision,
      hmacKey: opts.hmacKey ?? null,
      statusLedgerPath: opts.statusLedgerPath ?? null,
      env,
    });

    return {
      ok: true,
      backupId: verifiedBackup.backupId,
      backupSetId: verifiedBackup.backupSetId,
      backupHostId: verifiedBackup.backupHostId,
      resticSnapshotId: verifiedBackup.resticSnapshotId,
      snapshotConsistentAt: verifiedBackup.snapshotConsistentAt,
      cairoScheduleSlot: cairoSlot,
      previousGenerationId,
      generationId: published.generationId,
      manifestSha256: published.manifestSha256,
      objectCount: published.objectCount,
      totalBytes: published.totalBytes,
      hmacSigned: published.hmacSigned,
      verifiedReadData: true,
      stagedWrittenCount: published.stagedWrittenCount ?? 0,
      stagedSkippedCount: published.stagedSkippedCount ?? 0,
    };
  } finally {
    lock.release();
  }
}

export function parseLocalBackupPublishCliArgs(argv) {
  const flags = parseCliFlags(argv);
  assertNoSecretCliFlags(flags, ['database-url', 'restic-password', 'hmac-key']);
  if (Object.hasOwn(flags, 'skip-read-data')) {
    throw createCodedError(
      'SKIP_READ_DATA_NOT_ALLOWED',
      '--skip-read-data is forbidden; scheduled local backups always enforce verifyReadData=true'
    );
  }
  return {
    repoDir: flags['repo-dir'] ?? process.env.RESTIC_REPOSITORY,
    exportDir: flags['export-dir'] ?? process.env.BACKUP_EXPORT_DIR,
    storageRoot: flags['storage-root'] ?? process.env.DOCUMENTS_STORAGE_ROOT,
    statusLedgerPath: flags['status-ledger'] ?? process.env.REPLICATION_STATUS_LEDGER_PATH ?? null,
    markerPath: flags['marker-path'] ?? process.env.BACKUP_STATUS_MARKER_PATH ?? undefined,
    appDir: flags['app-dir'] ?? undefined,
    leaseFilePath: flags['lease-file'] ?? process.env.REPLICATION_LEASE_FILE ?? undefined,
    lockFilePath: flags['lock-file'] ?? process.env.LOCAL_BACKUP_LOCK_FILE ?? undefined,
    officeId: flags['office-id'] ?? undefined,
    backupEnv: flags['backup-env'] ?? undefined,
    setName: flags['set-name'] ?? undefined,
    backupHostId: flags['backup-host-id'] ?? undefined,
    backupSetId: flags['backup-set-id'] ?? undefined,
    drainTimeoutMs: flags['drain-timeout-ms'] !== undefined ? Number(flags['drain-timeout-ms']) : undefined,
    gateLockTimeoutMs: flags['gate-lock-timeout-ms'] !== undefined ? flags['gate-lock-timeout-ms'] : undefined,
  };
}

async function main() {
  assertNotRestoreMode('local_backup_and_publish');
  const cli = parseLocalBackupPublishCliArgs(process.argv.slice(2));
  const databaseUrl = readSecretEnvOrFile('DATABASE_URL', 'DATABASE_URL_FILE');
  const resticPassword = readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE');
  const hmacKey = readSecretEnvOrFile('REPLICATION_MANIFEST_HMAC_KEY', 'REPLICATION_MANIFEST_HMAC_KEY_FILE') ?? null;

  const result = await runLocalBackupAndPublish({
    ...cli,
    databaseUrl,
    resticPassword,
    hmacKey,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cliSecrets = [
    process.env.DATABASE_URL,
    process.env.RESTIC_PASSWORD,
    process.env.REPLICATION_MANIFEST_HMAC_KEY,
  ].filter(Boolean);
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err), cliSecrets)}\n`);
    process.exitCode = 1;
  });
}
