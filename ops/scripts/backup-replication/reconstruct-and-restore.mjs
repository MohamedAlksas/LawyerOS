#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEffectiveRestoreMode, runRestic } from '../backup-lib.mjs';
import { runCleanRestore } from '../run-restore.mjs';
import {
  classifyResticObject,
  createCodedError,
  DEFAULT_GENERATION_LAYOUT,
  GENERATION_ID_RE,
  readStatusLedger,
  redactReplicationSecrets,
  REPLICATION_TARGETS,
  updateTargetStatus,
  validateGenerationId,
  validateGenerationManifest,
  verifyCompletionMarker,
  writeStatusLedgerAtomic,
} from './common.mjs';

function assertRegularContainedPath(rootDir, relPosix) {
  if (typeof relPosix !== 'string' || !relPosix.length || relPosix.includes('\0') || relPosix.includes('\\')) {
    throw createCodedError('INVALID_REPLICA_PATH', `invalid relative path "${String(relPosix)}"`);
  }
  if (relPosix.startsWith('/') || /^[A-Za-z]:/.test(relPosix)) {
    throw createCodedError('INVALID_REPLICA_PATH', `absolute path rejected "${relPosix}"`);
  }
  const parts = relPosix.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw createCodedError('INVALID_REPLICA_PATH', `path traversal rejected "${relPosix}"`);
    }
  }
  const resolvedRoot = path.resolve(rootDir);
  let cursor = resolvedRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') {
        throw createCodedError('REPLICA_OBJECT_MISSING', `missing replica object "${relPosix}"`);
      }
      throw createCodedError('REPLICA_READ_FAILED', `cannot stat replica object "${relPosix}"`, err);
    }
    if (stat.isSymbolicLink()) {
      throw createCodedError('SYMLINK_REJECTED', `symlink rejected in replica "${relPosix}"`);
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      throw createCodedError('INVALID_REPLICA_PATH', `non-directory parent for "${relPosix}"`);
    }
    if (i === parts.length - 1 && !stat.isFile()) {
      throw createCodedError('INVALID_REPLICA_PATH', `non-regular file rejected "${relPosix}"`);
    }
  }
  return cursor;
}

export function createLocalReplicaAdapter(replicaRoot) {
  if (!replicaRoot || typeof replicaRoot !== 'string') {
    throw createCodedError('INVALID_REPLICA_ROOT', 'replicaRoot is required');
  }
  const resolvedRoot = path.resolve(replicaRoot);

  return {
    targetHint: 'windows_lan',
    async listCompletedGenerations() {
      const genRoot = path.join(resolvedRoot, 'generations');
      if (!fs.existsSync(genRoot)) return [];
      const genRootStat = fs.lstatSync(genRoot);
      if (genRootStat.isSymbolicLink() || !genRootStat.isDirectory()) {
        throw createCodedError('INVALID_REPLICA_ROOT', 'generations directory must be a regular directory');
      }
      const ids = [];
      for (const entry of fs.readdirSync(genRoot, { withFileTypes: true })) {
        if (!GENERATION_ID_RE.test(entry.name)) continue;
        const genDir = path.join(genRoot, entry.name);
        const dirStat = fs.lstatSync(genDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw createCodedError('SYMLINK_REJECTED', `symlink rejected in generations/${entry.name}`);
        }
        const completePath = path.join(genDir, 'COMPLETE.json');
        if (!fs.existsSync(completePath)) continue;
        const completeStat = fs.lstatSync(completePath);
        if (completeStat.isSymbolicLink() || !completeStat.isFile()) {
          throw createCodedError('SYMLINK_REJECTED', `COMPLETE.json must be a regular file (${entry.name})`);
        }
        ids.push(entry.name);
      }
      ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return ids;
    },
    async listGenerationEntries(generationId) {
      validateGenerationId(generationId);
      const genDir = path.join(resolvedRoot, 'generations', generationId);
      if (!fs.existsSync(genDir)) return [];
      const dirStat = fs.lstatSync(genDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw createCodedError('SYMLINK_REJECTED', `generation dir must be a regular directory (${generationId})`);
      }
      return fs.readdirSync(genDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async fetchObject(relPath) {
      const fullPath = assertRegularContainedPath(resolvedRoot, relPath);
      return fs.readFileSync(fullPath);
    },
  };
}

function toBuffer(value, label) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw createCodedError('REPLICA_READ_FAILED', `adapter.fetchObject returned invalid payload for "${label}"`);
}

function parseJsonObject(buf, errorCode, label) {
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw createCodedError(errorCode, `${label} is not valid JSON`, err);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createCodedError(errorCode, `${label} must be a JSON object`);
  }
  return parsed;
}

export async function reconstructRepositoryFromTarget({
  target,
  adapter,
  generationId = null,
  hmacKey = null,
  requireHmac = false,
  targetRepoDir = null,
  verifyWithRestic = false,
  resticPassword = null,
  resticEnv = {},
} = {}) {
  if (!REPLICATION_TARGETS.includes(target)) {
    throw createCodedError('INVALID_REPLICATION_TARGET', `unknown target "${String(target)}"`);
  }
  if (!adapter || typeof adapter.listCompletedGenerations !== 'function' || typeof adapter.fetchObject !== 'function') {
    throw createCodedError('INVALID_REPLICA_ADAPTER', 'adapter must implement listCompletedGenerations() and fetchObject(relPath)');
  }

  const completedRaw = await adapter.listCompletedGenerations();
  const completed = Array.from(new Set(
    (completedRaw ?? []).map((item) => (typeof item === 'string' ? item : item?.generationId)).filter(Boolean)
  )).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const id of completed) {
    validateGenerationId(id);
  }

  let selectedGenId = generationId;
  if (selectedGenId !== null) {
    validateGenerationId(selectedGenId);
    if (!completed.includes(selectedGenId)) {
      throw createCodedError(
        'GENERATION_NOT_COMPLETE',
        `generation "${selectedGenId}" is not present in completed generations on target "${target}"`
      );
    }
  } else {
    if (completed.length === 0) {
      throw createCodedError('NO_COMPLETED_GENERATION', `no completed generation found on target "${target}"`);
    }
    selectedGenId = completed[completed.length - 1];
  }

  // Reject unexpected extra entries inside generations/<genId>/ when adapter supports listing.
  if (typeof adapter.listGenerationEntries === 'function') {
    const entries = await adapter.listGenerationEntries(selectedGenId);
    const allowed = new Set(['manifest.json', 'COMPLETE.json']);
    for (const entry of entries ?? []) {
      const base = path.posix.basename(String(entry).replace(/\\/g, '/'));
      if (!allowed.has(base)) {
        throw createCodedError(
          'EXTRA_GENERATION_ENTRY',
          `unexpected file "${base}" in generations/${selectedGenId}/ on target "${target}"`
        );
      }
    }
  }

  let bytesDownloaded = 0n;
  const completeRel = `${DEFAULT_GENERATION_LAYOUT.generationsPrefix}${selectedGenId}/COMPLETE.json`;
  const manifestRel = `${DEFAULT_GENERATION_LAYOUT.generationsPrefix}${selectedGenId}/manifest.json`;

  const completeBuf = toBuffer(await adapter.fetchObject(completeRel), completeRel);
  bytesDownloaded += BigInt(completeBuf.length);
  const completeMarker = parseJsonObject(completeBuf, 'INVALID_COMPLETION_MARKER', completeRel);

  const manifestBuf = toBuffer(await adapter.fetchObject(manifestRel), manifestRel);
  bytesDownloaded += BigInt(manifestBuf.length);
  const rawManifest = parseJsonObject(manifestBuf, 'INVALID_GENERATION_MANIFEST', manifestRel);

  const manifest = validateGenerationManifest(rawManifest);
  const markerResult = verifyCompletionMarker({
    marker: completeMarker,
    manifest,
    hmacKey,
    requireHmac,
  });

  if (manifest.generationId !== selectedGenId) {
    throw createCodedError('GENERATION_ID_MISMATCH', `manifest generationId "${manifest.generationId}" !== "${selectedGenId}"`);
  }

  const ownedTemp = targetRepoDir === null;
  const repoDir = ownedTemp
    ? fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-reconstruct-${target}-`))
    : path.resolve(targetRepoDir);

  const cleanup = () => {
    if (ownedTemp && fs.existsSync(repoDir)) {
      fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };

  try {
    if (!ownedTemp) {
      if (fs.existsSync(repoDir)) {
        const stat = fs.lstatSync(repoDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw createCodedError('INVALID_RESTIC_REPO', 'targetRepoDir must be a regular empty directory');
        }
        if (fs.readdirSync(repoDir).length > 0) {
          throw createCodedError('INVALID_RESTIC_REPO', 'targetRepoDir must be empty before reconstruction');
        }
      } else {
        fs.mkdirSync(repoDir, { recursive: true });
      }
    }

    for (const obj of manifest.objects) {
      const classified = classifyResticObject(obj.path);
      const remoteRel = `${DEFAULT_GENERATION_LAYOUT.repoPrefix}${classified.path}`;
      const raw = await adapter.fetchObject(remoteRel);
      if (raw === null || raw === undefined) {
        throw createCodedError('REPLICA_OBJECT_MISSING', `missing object "${remoteRel}" on target "${target}"`);
      }
      const buf = toBuffer(raw, remoteRel);
      bytesDownloaded += BigInt(buf.length);
      if (buf.length !== obj.sizeBytes) {
        throw createCodedError(
          'REPLICA_OBJECT_SIZE_MISMATCH',
          `size mismatch for "${remoteRel}" (expected ${obj.sizeBytes}, got ${buf.length})`
        );
      }
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha !== obj.sha256) {
        throw createCodedError(
          'REPLICA_OBJECT_HASH_MISMATCH',
          `SHA-256 mismatch for "${remoteRel}" (expected ${obj.sha256}, got ${actualSha})`
        );
      }
      if (classified.hashAddressed && actualSha !== classified.expectedSha256) {
        throw createCodedError(
          'RESTIC_OBJECT_HASH_MISMATCH',
          `filename hash mismatch for "${classified.path}"`
        );
      }
      const destPath = path.join(repoDir, ...classified.path.split('/'));
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, buf, { mode: 0o600 });
    }

    // Ensure restic locks/ directory exists in reconstructed repo for clean read operations.
    fs.mkdirSync(path.join(repoDir, 'locks'), { recursive: true });

    let resticCheckPassed = false;
    if (verifyWithRestic) {
      if (!resticPassword || typeof resticPassword !== 'string') {
        throw createCodedError('MISSING_RESTIC_PASSWORD', 'resticPassword is required when verifyWithRestic=true');
      }
      const checkRes = runRestic({
        repo: repoDir,
        password: resticPassword,
        envExtra: resticEnv,
        args: ['check', '--read-data'],
        hostArgs: ['check', '--read-data'],
      });
      if (checkRes.status !== 0) {
        throw createCodedError(
          'RESTIC_CHECK_READ_DATA_FAILED',
          redactReplicationSecrets(checkRes.stderr || checkRes.stdout || 'restic check --read-data failed', [resticPassword])
        );
      }
      resticCheckPassed = true;
    }

    return {
      ok: true,
      target,
      generationId: selectedGenId,
      repoDir,
      manifest,
      completeMarker,
      hmacVerified: markerResult.hmacVerified,
      objectCount: manifest.objectCount,
      totalBytes: manifest.totalBytes,
      bytesDownloaded: bytesDownloaded.toString(),
      resticCheckPassed,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function restoreFromReplicatedTarget({
  target,
  adapter,
  generationId = null,
  hmacKey = null,
  requireHmac = false,
  resticPassword,
  resticEnv = {},
  snapshotId = null,
  targetDbUrl,
  sourceDbUrl,
  targetStorageRoot,
  sourceStorageRoot,
  escrowBundlePath,
  escrowPassphrase,
  drillId,
  incidentAt,
  hostReadyAt,
  allowDbNames = [],
  allowLegacyMissingReleaseMetadata = false,
  statusLedgerPath = null,
  env = process.env,
} = {}) {
  const restoreMode = resolveEffectiveRestoreMode({ env });
  if (!restoreMode.effective) {
    throw createCodedError(
      'RESTORE_MODE_REQUIRED',
      'RESTORE_MODE=true must be explicitly set before restoring from a replicated target'
    );
  }
  const reconstructed = await reconstructRepositoryFromTarget({
    target,
    adapter,
    generationId,
    hmacKey,
    requireHmac,
    verifyWithRestic: true,
    resticPassword,
    resticEnv,
  });

  try {
    const restoreResult = await runCleanRestore({
      targetDbUrl,
      sourceDbUrl,
      targetStorageRoot,
      sourceStorageRoot,
      resticRepo: reconstructed.repoDir,
      resticPassword,
      resticEnv,
      snapshotId: snapshotId ?? reconstructed.manifest.resticSnapshotId,
      escrowBundlePath,
      escrowPassphrase,
      drillId,
      incidentAt,
      hostReadyAt,
      allowDbNames,
      allowLegacyMissingReleaseMetadata,
    });

    if (statusLedgerPath) {
      const nowIso = new Date().toISOString();
      const curLedger = readStatusLedger(statusLedgerPath);
      const nextLedger = updateTargetStatus(curLedger, target, {
        lastIntegrityCheckedAt: nowIso,
        lastIndependentlyRestoredAt: nowIso,
        lastGenerationId: reconstructed.generationId,
        lastKnownGoodGenerationId: reconstructed.generationId,
        lastBackupId: restoreResult.backupId,
        lastStatus: 'HEALTHY',
        currentHealth: 'HEALTHY',
        errorCode: null,
        verifiedReadData: true,
        downloadBytes: reconstructed.bytesDownloaded,
      }, { now: nowIso });
      writeStatusLedgerAtomic(statusLedgerPath, nextLedger);
    }

    return {
      ok: true,
      target,
      generationId: reconstructed.generationId,
      hmacVerified: reconstructed.hmacVerified,
      bytesDownloaded: reconstructed.bytesDownloaded,
      resticCheckPassed: reconstructed.resticCheckPassed,
      restoreResult,
    };
  } finally {
    reconstructed.cleanup();
  }
}
