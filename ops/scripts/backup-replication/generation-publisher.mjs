#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { parseCliFlags, readSecretEnvOrFile } from '../backup-lib.mjs';
import {
  assertNotRestoreMode,
  buildCompletionMarker,
  buildGenerationManifest,
  classifyResticObject,
  createCodedError,
  createOpaqueGenerationId,
  DEFAULT_GENERATION_LAYOUT,
  GENERATION_ID_RE,
  readStatusLedger,
  redactReplicationSecrets,
  sha256File,
  updateTargetStatus,
  writeStatusLedgerAtomic,
} from './common.mjs';

const { Client } = pg;

export const GENERATION_LEASE_LOCK_NS = 919010;
export const GENERATION_LEASE_LOCK_KEY = 1;
export const DEFAULT_LEASE_STALE_MS = 30 * 60 * 1000;
const ACTIVE_BACKUP_RUN_STATUSES = [
  'RUNNING',
  'DRAINING',
  'SNAPSHOTTING',
  'PINNED',
  'UPLOADING',
  'VERIFYING',
];
const ALLOWED_REPO_SUBDIRS = ['keys', 'snapshots', 'index', 'data'];
const COMPLETE_PATH_RE = /^generations\/(gen-\d{8}T\d{6}Z-[0-9a-f]{8})\/COMPLETE\.json$/;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function writeFileAtomicSync(destPath, content, { allowIdenticalExisting = false, expectedSha256 = null, expectedSize = null } = {}) {
  const resolved = path.resolve(destPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

  if (fs.existsSync(resolved)) {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createCodedError('IMMUTABLE_OBJECT_CONFLICT', `existing path "${resolved}" is not a regular file`);
    }
    if (!allowIdenticalExisting) {
      throw createCodedError('IMMUTABLE_OBJECT_CONFLICT', `refusing to overwrite existing immutable object "${path.basename(resolved)}"`);
    }
    const existingSha = sha256File(resolved);
    const targetSha = expectedSha256 ?? crypto.createHash('sha256').update(buf).digest('hex');
    const targetSize = expectedSize ?? buf.length;
    if (stat.size !== targetSize || existingSha !== targetSha) {
      throw createCodedError(
        'IMMUTABLE_OBJECT_CONFLICT',
        `existing object "${path.basename(resolved)}" differs from source (size ${stat.size} vs ${targetSize}, sha ${existingSha} vs ${targetSha})`
      );
    }
    return { written: false, skippedIdentical: true };
  }

  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, resolved);
  if (process.platform !== 'win32') {
    let dirFd;
    try {
      dirFd = fs.openSync(dir, 'r');
      fs.fsyncSync(dirFd);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : '';
      if (code !== 'EINVAL' && code !== 'EBADF') throw err;
    } finally {
      if (dirFd !== undefined) fs.closeSync(dirFd);
    }
  }
  return { written: true, skippedIdentical: false };
}

function copyFileImmutableAtomicSync(srcPath, destPath, { expectedSize, expectedSha256 }) {
  const resolvedDest = path.resolve(destPath);
  const dir = path.dirname(resolvedDest);
  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(resolvedDest)) {
    const stat = fs.lstatSync(resolvedDest);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createCodedError('IMMUTABLE_OBJECT_CONFLICT', `existing export object "${resolvedDest}" is not a regular file`);
    }
    const existingSha = sha256File(resolvedDest);
    if (stat.size !== expectedSize || existingSha !== expectedSha256) {
      throw createCodedError(
        'IMMUTABLE_OBJECT_CONFLICT',
        `existing export object "${path.basename(resolvedDest)}" has conflicting size/hash`
      );
    }
    return { written: false, skippedIdentical: true };
  }

  const tmpPath = path.join(dir, `.${path.basename(resolvedDest)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.copyFileSync(srcPath, tmpPath);
  fs.chmodSync(tmpPath, 0o600);
  const tmpFd = fs.openSync(tmpPath, 'r+');
  try {
    fs.fsyncSync(tmpFd);
  } finally {
    fs.closeSync(tmpFd);
  }
  const copiedSha = sha256File(tmpPath);
  const copiedSize = fs.lstatSync(tmpPath).size;
  if (copiedSize !== expectedSize || copiedSha !== expectedSha256) {
    fs.rmSync(tmpPath, { force: true });
    throw createCodedError('GENERATION_RACE_DETECTED', `source object changed while staging "${path.basename(resolvedDest)}"`);
  }
  fs.renameSync(tmpPath, resolvedDest);
  return { written: true, skippedIdentical: false };
}

export function acquireGenerationFileLeaseSync({
  leaseFilePath,
  staleMs = DEFAULT_LEASE_STALE_MS,
  ownerId = `pub-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  now = () => Date.now(),
} = {}) {
  if (!leaseFilePath || typeof leaseFilePath !== 'string') {
    throw createCodedError('INVALID_LEASE_PATH', 'leaseFilePath is required');
  }
  const resolvedLease = path.resolve(leaseFilePath);
  fs.mkdirSync(path.dirname(resolvedLease), { recursive: true });
  const acquiredAtMs = now();
  const acquiredAtUtc = new Date(acquiredAtMs).toISOString();
  const payload = JSON.stringify({
    ownerId,
    pid: process.pid,
    host: os.hostname(),
    acquiredAtUtc,
  }, null, 2) + '\n';

  let fileCreated = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(resolvedLease, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fileCreated = true;
      break;
    } catch (err) {
      if (!err || typeof err !== 'object' || err.code !== 'EEXIST') {
        throw createCodedError('GENERATION_LEASE_FAILED', `cannot create lease file (${err?.code ?? 'ERR'})`, err);
      }
      if (attempt === 1) {
        throw createCodedError('GENERATION_LEASE_HELD', 'another generation publication lease is active');
      }
      let stale = false;
      try {
        const stat = fs.lstatSync(resolvedLease);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw createCodedError('INVALID_LEASE_PATH', 'lease file path must not be a symlink or directory');
        }
        const existing = JSON.parse(fs.readFileSync(resolvedLease, 'utf8'));
        const existingTime = Date.parse(existing?.acquiredAtUtc ?? '');
        const ageMs = Number.isNaN(existingTime) ? Infinity : (now() - existingTime);
        const sameHost = !existing?.host || existing.host === os.hostname();
        if (ageMs > staleMs && (!sameHost || !isPidAlive(Number(existing?.pid)))) {
          stale = true;
        }
      } catch (readErr) {
        if (readErr?.code === 'INVALID_LEASE_PATH') throw readErr;
        const stat = fs.lstatSync(resolvedLease);
        if (now() - stat.mtimeMs > staleMs) {
          stale = true;
        }
      }
      if (!stale) {
        throw createCodedError('GENERATION_LEASE_HELD', 'another generation publication lease is active');
      }
      try {
        fs.unlinkSync(resolvedLease);
      } catch {
        // another process may have removed or replaced it; retry will decide
      }
    }
  }

  let released = false;
  return {
    ownerId,
    leaseFilePath: resolvedLease,
    acquiredAtUtc,
    release() {
      if (released) return;
      released = true;
      if (fileCreated) {
        try {
          const cur = JSON.parse(fs.readFileSync(resolvedLease, 'utf8'));
          if (cur?.ownerId === ownerId) {
            fs.unlinkSync(resolvedLease);
          }
        } catch {
          // best effort
        }
      }
    },
  };
}

export async function acquireGenerationLease({
  leaseFilePath,
  databaseUrl = null,
  staleMs = DEFAULT_LEASE_STALE_MS,
  ownerId = `pub-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  now = () => Date.now(),
} = {}) {
  const fileLease = acquireGenerationFileLeaseSync({ leaseFilePath, staleMs, ownerId, now });

  let pgClient = null;
  if (databaseUrl) {
    pgClient = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
    try {
      await pgClient.connect();
      const lockRes = await pgClient.query(
        'SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired',
        [GENERATION_LEASE_LOCK_NS, GENERATION_LEASE_LOCK_KEY]
      );
      if (lockRes.rows[0]?.acquired !== true) {
        throw createCodedError('GENERATION_LEASE_HELD', 'PostgreSQL generation lease advisory lock is held by another run');
      }
    } catch (err) {
      await pgClient.end().catch(() => {});
      pgClient = null;
      fileLease.release();
      if (err?.code === 'GENERATION_LEASE_HELD') throw err;
      throw createCodedError(
        'GENERATION_LEASE_DB_ERROR',
        redactReplicationSecrets(err instanceof Error ? err.message : String(err), [databaseUrl]),
        err
      );
    }
  }

  let released = false;
  return {
    ownerId: fileLease.ownerId,
    leaseFilePath: fileLease.leaseFilePath,
    acquiredAtUtc: fileLease.acquiredAtUtc,
    async release() {
      if (released) return;
      released = true;
      if (pgClient) {
        try {
          await pgClient.query(
            'SELECT pg_advisory_unlock($1::int, $2::int)',
            [GENERATION_LEASE_LOCK_NS, GENERATION_LEASE_LOCK_KEY]
          );
        } catch {
          // session end releases advisory lock automatically
        } finally {
          await pgClient.end().catch(() => {});
        }
      }
      fileLease.release();
    },
  };
}

async function assertNoActiveBackupRunInDb(databaseUrl) {
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
    await client.query('SET statement_timeout = 10000');
    const res = await client.query(
      `SELECT "backup_id", "status"::text AS "status"
       FROM "backup_run"
       WHERE "status"::text = ANY($1::text[])
       LIMIT 5`,
      [ACTIVE_BACKUP_RUN_STATUSES]
    );
    if (res.rowCount > 0) {
      throw createCodedError(
        'ACTIVE_BACKUP_RUN_IN_PROGRESS',
        `cannot publish generation while ${res.rowCount} active backup_run row(s) exist`
      );
    }
  } catch (err) {
    if (err?.code === 'ACTIVE_BACKUP_RUN_IN_PROGRESS') throw err;
    throw createCodedError(
      'BACKUP_RUN_CHECK_FAILED',
      redactReplicationSecrets(err instanceof Error ? err.message : String(err), [databaseUrl]),
      err
    );
  } finally {
    await client.end().catch(() => {});
  }
}

export async function verifyLocalResticRepoConsistency({ repoDir, databaseUrl = null } = {}) {
  if (!repoDir || typeof repoDir !== 'string') {
    throw createCodedError('INVALID_RESTIC_REPO', 'repoDir is required');
  }
  const resolvedRepo = path.resolve(repoDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(resolvedRepo);
  } catch (err) {
    throw createCodedError('INVALID_RESTIC_REPO', `repoDir is missing or unreadable (${err?.code ?? 'ERR'})`, err);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw createCodedError('INVALID_RESTIC_REPO', 'repoDir must be a regular non-symlink directory');
  }

  if (databaseUrl) {
    await assertNoActiveBackupRunInDb(databaseUrl);
  }

  // Reject any unexpected top-level entry; locks/ must be empty if present.
  const allowedTop = new Set(['config', 'locks', ...ALLOWED_REPO_SUBDIRS]);
  const topEntries = fs.readdirSync(resolvedRepo, { withFileTypes: true });
  for (const entry of topEntries) {
    const full = path.join(resolvedRepo, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw createCodedError('SYMLINK_REJECTED', `symlink rejected in restic repo root (${entry.name})`);
    }
    if (!allowedTop.has(entry.name)) {
      throw createCodedError('FORBIDDEN_RESTIC_OBJECT_PATH', `unexpected entry in restic repo root (${entry.name})`);
    }
    if (entry.name === 'locks') {
      if (!stat.isDirectory()) {
        throw createCodedError('INVALID_RESTIC_REPO', 'restic locks entry must be a regular directory');
      }
      const lockFiles = fs.readdirSync(full);
      if (lockFiles.length > 0) {
        throw createCodedError(
          'RESTIC_REPO_LOCKED_WRITER_OR_PRUNE_ACTIVE',
          `restic locks/ is not empty (${lockFiles.length} lock file(s) present)`
        );
      }
    }
  }

  // Validate config (real restic config is AES-256-CTR + Poly1305 encrypted binary, not JSON)
  const configPath = path.join(resolvedRepo, 'config');
  if (!fs.existsSync(configPath)) {
    throw createCodedError('INVALID_RESTIC_REPO', 'restic config file is missing');
  }
  const configStat = fs.lstatSync(configPath);
  if (configStat.isSymbolicLink() || !configStat.isFile()) {
    throw createCodedError('INVALID_RESTIC_REPO', 'restic config must be a regular non-symlink file');
  }
  if (configStat.size === 0) {
    throw createCodedError('INVALID_RESTIC_REPO', 'restic config file is empty');
  }
  if (configStat.size > 1_048_576) {
    throw createCodedError('INVALID_RESTIC_REPO', 'restic config file exceeds maximum expected size (1 MiB)');
  }
  const configBytes = fs.readFileSync(configPath);
  const configSha = crypto.createHash('sha256').update(configBytes).digest('hex');

  const objects = [{
    path: 'config',
    category: 'config',
    immutable: true,
    sizeBytes: configStat.size,
    sha256: configSha,
  }];
  let totalBytes = BigInt(configStat.size);

  const walkDir = (dirPath, relPrefix) => {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw createCodedError('SYMLINK_REJECTED', `symlink rejected inside restic repo (${rel})`);
      }
      if (stat.isDirectory()) {
        if (relPrefix === 'data' && /^[0-9a-f]{2}$/.test(entry.name)) {
          walkDir(full, rel);
          continue;
        }
        throw createCodedError('FORBIDDEN_RESTIC_OBJECT_PATH', `unexpected subdirectory inside restic repo (${rel})`);
      }
      if (!stat.isFile()) {
        throw createCodedError('INVALID_RESTIC_REPO', `non-regular file rejected inside restic repo (${rel})`);
      }
      const classified = classifyResticObject(rel);
      const actualSha = sha256File(full);
      if (classified.hashAddressed && actualSha !== classified.expectedSha256) {
        throw createCodedError(
          'RESTIC_OBJECT_HASH_MISMATCH',
          `actual SHA-256 of "${rel}" (${actualSha}) does not match filename`
        );
      }
      objects.push({
        path: classified.path,
        category: classified.category,
        immutable: true,
        sizeBytes: stat.size,
        sha256: actualSha,
      });
      totalBytes += BigInt(stat.size);
    }
  };

  for (const subdir of ALLOWED_REPO_SUBDIRS) {
    const full = path.join(resolvedRepo, subdir);
    if (!fs.existsSync(full)) continue;
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createCodedError('INVALID_RESTIC_REPO', `restic "${subdir}" must be a regular non-symlink directory`);
    }
    walkDir(full, subdir);
  }

  objects.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    repoDir: resolvedRepo,
    objects,
    objectCount: objects.length,
    totalBytes: totalBytes.toString(),
  };
}

function objectInventoriesMatch(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].path !== b[i].path ||
      a[i].sizeBytes !== b[i].sizeBytes ||
      a[i].sha256 !== b[i].sha256
    ) {
      return false;
    }
  }
  return true;
}

export function discoverCompletedGenerationsFromEntries(entries) {
  const seen = new Set();
  const found = [];
  for (const raw of entries ?? []) {
    if (typeof raw !== 'string') continue;
    const norm = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    const match = COMPLETE_PATH_RE.exec(norm);
    if (!match) continue;
    const generationId = match[1];
    if (!GENERATION_ID_RE.test(generationId) || seen.has(generationId)) continue;
    seen.add(generationId);
    found.push({
      generationId,
      completePath: `${DEFAULT_GENERATION_LAYOUT.generationsPrefix}${generationId}/COMPLETE.json`,
      manifestPath: `${DEFAULT_GENERATION_LAYOUT.generationsPrefix}${generationId}/manifest.json`,
    });
  }
  found.sort((a, b) => (a.generationId < b.generationId ? -1 : a.generationId > b.generationId ? 1 : 0));
  return found;
}

export function findLatestCompletedGeneration(entries) {
  const all = discoverCompletedGenerationsFromEntries(entries);
  return all.length > 0 ? all[all.length - 1] : null;
}

export async function publishLocalGeneration({
  repoDir,
  exportDir = null,
  databaseUrl = null,
  leaseFilePath,
  staleLeaseMs = DEFAULT_LEASE_STALE_MS,
  generationId = createOpaqueGenerationId(),
  previousGenerationId = null,
  backupSetId,
  backupHostId,
  sourceBackupId,
  resticSnapshotId,
  snapshotConsistentAt,
  createdAtUtc = new Date().toISOString(),
  cairoScheduleSlot = null,
  appReleaseVersion,
  gitRevision,
  hmacKey = null,
  statusLedgerPath = null,
  env = process.env,
} = {}) {
  assertNotRestoreMode('publishLocalGeneration', { env });
  const resolvedRepo = path.resolve(String(repoDir ?? ''));
  const resolvedLease = leaseFilePath
    ?? (env?.REPLICATION_LEASE_FILE && String(env.REPLICATION_LEASE_FILE).trim()
      ? String(env.REPLICATION_LEASE_FILE).trim()
      : path.join(path.dirname(resolvedRepo), '.replication-lease.lock'));
  const lease = await acquireGenerationLease({
    leaseFilePath: resolvedLease,
    databaseUrl,
    staleMs: staleLeaseMs,
  });

  try {
    const pre = await verifyLocalResticRepoConsistency({ repoDir: resolvedRepo, databaseUrl });
    const manifest = buildGenerationManifest({
      generationId,
      previousGenerationId,
      backupSetId,
      backupHostId,
      sourceBackupId,
      resticSnapshotId,
      snapshotConsistentAt,
      createdAtUtc,
      cairoScheduleSlot,
      appReleaseVersion,
      gitRevision,
      objects: pre.objects,
    });
    const completeMarker = buildCompletionMarker({
      manifest,
      hmacKey,
      completedAtUtc: createdAtUtc,
    });

    let stagedWrittenCount = 0;
    let stagedSkippedCount = 0;
    let resolvedExport = null;

    if (exportDir) {
      resolvedExport = path.resolve(exportDir);
      fs.mkdirSync(resolvedExport, { recursive: true });
      const repoExportRoot = path.join(resolvedExport, 'repo');
      for (const obj of manifest.objects) {
        const src = path.join(resolvedRepo, obj.path);
        const dst = path.join(repoExportRoot, obj.path);
        const res = copyFileImmutableAtomicSync(src, dst, {
          expectedSize: obj.sizeBytes,
          expectedSha256: obj.sha256,
        });
        if (res.written) stagedWrittenCount += 1;
        else stagedSkippedCount += 1;
      }
    }

    // Re-check consistency AFTER capture/staging to detect mid-capture prune, repack, or writes.
    const post = await verifyLocalResticRepoConsistency({ repoDir: resolvedRepo, databaseUrl });
    if (!objectInventoriesMatch(pre.objects, post.objects)) {
      throw createCodedError(
        'GENERATION_RACE_DETECTED',
        'local restic repository changed during generation capture'
      );
    }

    if (resolvedExport) {
      const genDir = path.join(resolvedExport, 'generations', manifest.generationId);
      fs.mkdirSync(genDir, { recursive: true });
      const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
      writeFileAtomicSync(path.join(genDir, 'manifest.json'), manifestJson, {
        allowIdenticalExisting: true,
      });
      // Write COMPLETE.json STRICTLY LAST so readers never observe an incomplete generation.
      const completeJson = JSON.stringify(completeMarker, null, 2) + '\n';
      writeFileAtomicSync(path.join(genDir, 'COMPLETE.json'), completeJson, {
        allowIdenticalExisting: true,
      });
    }

    if (statusLedgerPath) {
      const curLedger = readStatusLedger(statusLedgerPath);
      const nextLedger = updateTargetStatus(curLedger, 'local', {
        lastAttemptedAt: createdAtUtc,
        lastDeliveredAt: createdAtUtc,
        lastDeliveredSnapshotAt: manifest.snapshotConsistentAt,
        lastIntegrityCheckedAt: createdAtUtc,
        lastGenerationId: manifest.generationId,
        lastBackupId: manifest.sourceBackupId,
        lastStatus: 'HEALTHY',
        errorCode: null,
        verifiedReadData: true,
        uploadBytes: manifest.totalBytes,
        budgetGuardStatus: 'OK',
      }, { now: createdAtUtc });
      writeStatusLedgerAtomic(statusLedgerPath, nextLedger);
    }

    return {
      ok: true,
      generationId: manifest.generationId,
      manifestSha256: manifest.manifestSha256,
      objectCount: manifest.objectCount,
      totalBytes: manifest.totalBytes,
      hmacSigned: completeMarker.manifestHmacSha256 !== null,
      exportDir: resolvedExport,
      stagedWrittenCount,
      stagedSkippedCount,
      manifest,
      completeMarker,
    };
  } finally {
    await lease.release();
  }
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const databaseUrl = readSecretEnvOrFile('DATABASE_URL', 'DATABASE_URL_FILE') ?? null;
  const hmacKey = readSecretEnvOrFile('REPLICATION_MANIFEST_HMAC_KEY', 'REPLICATION_MANIFEST_HMAC_KEY_FILE') ?? null;
  const result = await publishLocalGeneration({
    repoDir: flags['repo-dir'],
    exportDir: flags['export-dir'] ?? null,
    databaseUrl,
    leaseFilePath: flags['lease-file'] ?? process.env.REPLICATION_LEASE_FILE,
    previousGenerationId: flags['previous-generation-id'] ?? null,
    backupSetId: flags['backup-set-id'],
    backupHostId: flags['backup-host-id'],
    sourceBackupId: flags['source-backup-id'],
    resticSnapshotId: flags['restic-snapshot-id'],
    snapshotConsistentAt: flags['snapshot-consistent-at'],
    cairoScheduleSlot: flags['cairo-slot'] ?? null,
    appReleaseVersion: flags['app-release-version'],
    gitRevision: flags['git-revision'],
    hmacKey,
    statusLedgerPath: flags['status-ledger'] ?? null,
  });
  process.stdout.write(JSON.stringify({
    ok: result.ok,
    generationId: result.generationId,
    manifestSha256: result.manifestSha256,
    objectCount: result.objectCount,
    totalBytes: result.totalBytes,
    hmacSigned: result.hmacSigned,
    stagedWrittenCount: result.stagedWrittenCount,
    stagedSkippedCount: result.stagedSkippedCount,
  }) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  });
}
