#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCliFlags, readSecretEnvOrFile } from '../backup-lib.mjs';
import {
  assertNotRestoreMode,
  createCodedError,
  DEFAULT_GENERATION_LAYOUT,
  GENERATION_ID_RE,
  readStatusLedger,
  redactReplicationSecrets,
  sha256Buffer,
  updateTargetStatus,
  validateGenerationId,
  validateGenerationManifest,
  verifyCompletionMarker,
  writeStatusLedgerAtomic,
} from './common.mjs';
import { publishLocalGeneration } from './generation-publisher.mjs';
import { createS3CompatClient } from './s3-compat-client.mjs';
import { validateOciConfig } from './oci-object-storage.mjs';
import {
  evaluateCloudBudgetGuard,
  recordActualUsage,
  reserveBudget,
} from './budget-guard.mjs';

const INVENTORY_CACHE_SCHEMA_VERSION = 1;

function writeJsonAtomic(filePath, data) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const json = JSON.stringify(data, null, 2) + '\n';
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

function readInventoryCache(cachePath, { endpoint, bucket }) {
  if (!cachePath) return null;
  const resolved = path.resolve(cachePath);
  if (!fs.existsSync(resolved)) return null;
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCodedError('INVENTORY_CACHE_INVALID', 'inventoryCachePath must be a regular non-symlink file');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw createCodedError('INVENTORY_CACHE_INVALID', 'inventory cache contains invalid JSON', err);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schemaVersion !== INVENTORY_CACHE_SCHEMA_VERSION ||
    parsed.endpoint !== endpoint ||
    parsed.bucket !== bucket ||
    !parsed.objects ||
    typeof parsed.objects !== 'object'
  ) {
    return null;
  }
  return parsed;
}

async function bootstrapRemoteInventory(s3Client, repoPrefix) {
  const objects = {};
  let continuationToken = null;
  do {
    const page = await s3Client.listObjectsV2({ prefix: repoPrefix, continuationToken });
    for (const item of page.contents ?? []) {
      if (!item?.key) continue;
      objects[item.key] = {
        sizeBytes: item.sizeBytes,
        sha256: null,
        etag: item.etag ?? null,
        verifiedAtUtc: new Date().toISOString(),
      };
    }
    continuationToken = page.isTruncated ? page.nextContinuationToken : null;
    if (page.isTruncated && !continuationToken) {
      throw createCodedError('OCI_LIST_PAGINATION_ERROR', 'truncated ListObjectsV2 missing NextContinuationToken');
    }
  } while (continuationToken);
  return objects;
}

function resolveLatestExportedGenerationId(exportDir) {
  const genRoot = path.join(path.resolve(exportDir), 'generations');
  if (!fs.existsSync(genRoot)) {
    throw createCodedError('NO_COMPLETED_GENERATION', 'no generations directory found in exportDir');
  }
  const ids = fs.readdirSync(genRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && GENERATION_ID_RE.test(d.name))
    .map((d) => d.name)
    .filter((id) => fs.existsSync(path.join(genRoot, id, 'COMPLETE.json')))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ids.length === 0) {
    throw createCodedError('NO_COMPLETED_GENERATION', 'no completed generation found in exportDir');
  }
  return ids[ids.length - 1];
}

function loadGenerationFromExportDir(exportDir, generationId, hmacKey, requireHmac) {
  const resolvedExport = path.resolve(exportDir);
  const selectedId = generationId ? validateGenerationId(generationId) : resolveLatestExportedGenerationId(resolvedExport);
  const genDir = path.join(resolvedExport, 'generations', selectedId);
  const manifestPath = path.join(genDir, 'manifest.json');
  const completePath = path.join(genDir, 'COMPLETE.json');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(completePath)) {
    throw createCodedError('GENERATION_NOT_COMPLETE', `generation "${selectedId}" missing manifest.json or COMPLETE.json`);
  }
  const manifestBuf = fs.readFileSync(manifestPath);
  const completeBuf = fs.readFileSync(completePath);
  const manifest = validateGenerationManifest(JSON.parse(manifestBuf.toString('utf8')));
  const completeMarker = JSON.parse(completeBuf.toString('utf8'));
  verifyCompletionMarker({ marker: completeMarker, manifest, hmacKey, requireHmac });
  return {
    exportDir: resolvedExport,
    generationId: selectedId,
    manifest,
    completeMarker,
    manifestBuf,
    completeBuf,
  };
}

function metricsDelta(before, after) {
  return {
    uploadBytes: Math.max(0, after.uploadBytes - before.uploadBytes),
    downloadBytes: Math.max(0, after.downloadBytes - before.downloadBytes),
    apiRequestsTotal: Math.max(0, after.apiRequests.total - before.apiRequests.total),
    retryCount: Math.max(0, after.retryCount - before.retryCount),
  };
}

function updateOciStatusLedger(statusLedgerPath, patch, nowIso) {
  if (!statusLedgerPath) return;
  const cur = readStatusLedger(statusLedgerPath);
  const next = updateTargetStatus(cur, 'oci_object_storage', patch, { now: nowIso });
  writeStatusLedgerAtomic(statusLedgerPath, next);
}

export async function replicateGenerationToOci(opts = {}) {
  const {
    env = process.env,
    ociConfig,
    accessKeyId,
    secretAccessKey,
    sessionToken = null,
    s3Client: injectedS3Client = null,
    repoDir = null,
    exportDir,
    generationId = null,
    publishOptions = null,
    hmacKey = null,
    requireHmac = false,
    inventoryCachePath = null,
    forceRefreshInventory = false,
    statusLedgerPath = null,
    budgetLedgerPath = null,
    budgetConfig = {},
    cloudReplicationEnabled = false,
    tenancyTier = 'UNVERIFIED',
    paygUpgraded = true,
    usageSnapshot = null,
    checkDrive = true,
    now = () => new Date().toISOString(),
  } = opts;

  assertNotRestoreMode('oci_export', { env });
  const nowIso = now();
  const validatedOci = validateOciConfig(ociConfig, { expectedRole: 'backup-writer' });

  const s3Client = injectedS3Client ?? createS3CompatClient({
    endpoint: validatedOci.endpoint,
    region: validatedOci.region,
    bucket: validatedOci.bucketName,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    allowLoopbackHttp: validatedOci.allowLoopbackEndpoint,
  });

  let activeExportDir = exportDir;
  let activeGenerationId = generationId;
  if (!activeGenerationId && repoDir && publishOptions) {
    const pub = await publishLocalGeneration({
      ...publishOptions,
      repoDir,
      exportDir: activeExportDir,
      hmacKey,
      env,
    });
    activeExportDir = pub.exportDir;
    activeGenerationId = pub.generationId;
  }
  if (!activeExportDir) {
    throw createCodedError('OCI_EXPORT_INVALID_INPUT', 'exportDir is required');
  }

  const gen = loadGenerationFromExportDir(activeExportDir, activeGenerationId, hmacKey, requireHmac);
  const { repoPrefix, generationsPrefix } = DEFAULT_GENERATION_LAYOUT;
  const beforeMetrics = s3Client.getMetrics();

  // Bootstrap inventory cache once when absent (or forced)
  let cache = !forceRefreshInventory ? readInventoryCache(inventoryCachePath, {
    endpoint: s3Client.endpoint,
    bucket: s3Client.bucket,
  }) : null;
  let bootstrappedInventory = false;
  if (!cache) {
    const remoteObjects = await bootstrapRemoteInventory(s3Client, repoPrefix);
    cache = {
      schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION,
      endpoint: s3Client.endpoint,
      bucket: s3Client.bucket,
      updatedAtUtc: nowIso,
      objects: remoteObjects,
    };
    bootstrappedInventory = true;
  }

  // Determine missing immutable objects (0 API requests for cached unchanged objects!)
  const toUpload = [];
  let skippedImmutableObjects = 0;
  let plannedUploadBytes = 0;
  for (const obj of gen.manifest.objects) {
    const key = `${repoPrefix}${obj.path}`;
    const cached = cache.objects[key];
    const hashMatches = !cached?.sha256 || cached.sha256 === obj.sha256;
    if (cached && cached.sizeBytes === obj.sizeBytes && hashMatches) {
      skippedImmutableObjects += 1;
    } else {
      toUpload.push({ obj, key });
      plannedUploadBytes += obj.sizeBytes;
    }
  }
  const manifestKey = `${generationsPrefix}${gen.generationId}/manifest.json`;
  const completeKey = `${generationsPrefix}${gen.generationId}/COMPLETE.json`;
  plannedUploadBytes += gen.manifestBuf.length + gen.completeBuf.length;
  const plannedApiRequests = toUpload.length + 2;

  // Budget guard BEFORE uploading any bytes
  const guard = evaluateCloudBudgetGuard({
    cloudReplicationEnabled,
    tenancyTier,
    paygUpgraded,
    usageSnapshot,
    checkDrive,
    ledgerPath: budgetLedgerPath,
    config: budgetConfig,
    plannedUploadBytes,
    plannedApiRequests,
    plannedEgressBytes: 0,
    plannedDriveBytes: plannedUploadBytes,
    now: nowIso,
  });

  if (!guard.allowed) {
    const delta = metricsDelta(beforeMetrics, s3Client.getMetrics());
    updateOciStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastGenerationId: gen.generationId,
      lastBackupId: gen.manifest.sourceBackupId,
      lastStatus: 'BUDGET_BLOCKED',
      errorCode: guard.errorCode,
      budgetGuardStatus: 'BLOCKED',
      stale: true,
      uploadBytes: String(delta.uploadBytes),
      downloadBytes: String(delta.downloadBytes),
      apiRequestsUsed: delta.apiRequestsTotal,
      verifiedReadData: false,
    }, nowIso);
    throw createCodedError(guard.errorCode, guard.reason);
  }

  let reservation = null;
  if (budgetLedgerPath) {
    reservation = reserveBudget(budgetLedgerPath, {
      operation: 'oci_export',
      generationId: gen.generationId,
      storageBytes: guard.computed.reservedStorageBytes,
      apiRequests: guard.computed.reservedApiRequests,
      egressBytes: guard.computed.reservedEgressBytes,
      driveBytes: guard.computed.reservedDriveBytes,
      createdAtUtc: nowIso,
    });
  }

  let uploadedObjects = 0;
  try {
    for (const { obj, key } of toUpload) {
      const localPath = path.join(gen.exportDir, 'repo', ...obj.path.split('/'));
      const buf = fs.readFileSync(localPath);
      const actualSha = sha256Buffer(buf);
      if (buf.length !== obj.sizeBytes || actualSha !== obj.sha256) {
        throw createCodedError('LOCAL_OBJECT_INTEGRITY_FAILED', `local staged object "${obj.path}" failed size/SHA-256 verification`);
      }

      let putRes;
      try {
        putRes = await s3Client.putObject(key, buf, {
          contentType: 'application/octet-stream',
          sha256Hex: obj.sha256,
          ifNoneMatch: '*',
          metadata: { sha256: obj.sha256 },
        });
      } catch (err) {
        if (err?.code === 'OBJECT_ALREADY_EXISTS') {
          const head = await s3Client.headObject(key);
          if (!head.exists || head.sizeBytes !== obj.sizeBytes) {
            throw createCodedError('REMOTE_IMMUTABLE_CONFLICT', `existing remote object "${key}" differs in size`);
          }
          putRes = { etag: head.etag, sizeBytes: head.sizeBytes };
        } else {
          throw err;
        }
      }
      cache.objects[key] = {
        sizeBytes: obj.sizeBytes,
        sha256: obj.sha256,
        etag: putRes.etag ?? null,
        verifiedAtUtc: nowIso,
      };
      uploadedObjects += 1;
    }

    // Write manifest.json, then COMPLETE.json STRICTLY LAST (append-only, zero overwrites)
    try {
      await s3Client.putObject(manifestKey, gen.manifestBuf, {
        contentType: 'application/json',
        sha256Hex: sha256Buffer(gen.manifestBuf),
        ifNoneMatch: '*',
      });
    } catch (err) {
      if (err?.code !== 'OBJECT_ALREADY_EXISTS') throw err;
    }

    try {
      await s3Client.putObject(completeKey, gen.completeBuf, {
        contentType: 'application/json',
        sha256Hex: sha256Buffer(gen.completeBuf),
        ifNoneMatch: '*',
      });
    } catch (err) {
      if (err?.code !== 'OBJECT_ALREADY_EXISTS') throw err;
    }

    cache.updatedAtUtc = nowIso;
    if (inventoryCachePath) {
      writeJsonAtomic(inventoryCachePath, cache);
    }

    const delta = metricsDelta(beforeMetrics, s3Client.getMetrics());
    if (budgetLedgerPath) {
      recordActualUsage(budgetLedgerPath, {
        reservationId: reservation?.reservationId ?? null,
        operation: 'oci_export',
        generationId: gen.generationId,
        outcome: 'COMPLETED',
        actualStorageBytes: delta.uploadBytes,
        actualApiRequests: delta.apiRequestsTotal,
        actualEgressBytes: delta.downloadBytes,
        actualDriveBytes: 0,
        settledAtUtc: nowIso,
      });
    }

    updateOciStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastDeliveredAt: nowIso,
      lastGenerationId: gen.generationId,
      lastBackupId: gen.manifest.sourceBackupId,
      lastStatus: 'HEALTHY',
      errorCode: null,
      budgetGuardStatus: guard.status,
      uploadBytes: String(delta.uploadBytes),
      downloadBytes: String(delta.downloadBytes),
      apiRequestsUsed: delta.apiRequestsTotal,
      // Local check never sets verifiedReadData=true on oci_object_storage!
      verifiedReadData: false,
    }, nowIso);

    return {
      ok: true,
      generationId: gen.generationId,
      manifestSha256: gen.manifest.manifestSha256,
      bootstrappedInventory,
      skippedImmutableObjects,
      uploadedObjects,
      uploadBytes: delta.uploadBytes,
      downloadBytes: delta.downloadBytes,
      apiRequestsUsed: delta.apiRequestsTotal,
      retryCount: delta.retryCount,
      budgetGuardStatus: guard.status,
      verifiedReadData: false,
    };
  } catch (err) {
    const delta = metricsDelta(beforeMetrics, s3Client.getMetrics());
    if (budgetLedgerPath) {
      recordActualUsage(budgetLedgerPath, {
        reservationId: reservation?.reservationId ?? null,
        operation: 'oci_export',
        generationId: gen.generationId,
        outcome: 'FAILED',
        actualStorageBytes: delta.uploadBytes,
        actualApiRequests: delta.apiRequestsTotal,
        actualEgressBytes: delta.downloadBytes,
        actualDriveBytes: 0,
        settledAtUtc: nowIso,
      });
    }
    const errCode = err?.code || 'OCI_EXPORT_FAILED';
    updateOciStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastGenerationId: gen.generationId,
      lastBackupId: gen.manifest.sourceBackupId,
      lastStatus: 'FAILED',
      errorCode: errCode,
      budgetGuardStatus: guard.status,
      uploadBytes: String(delta.uploadBytes),
      downloadBytes: String(delta.downloadBytes),
      apiRequestsUsed: delta.apiRequestsTotal,
      verifiedReadData: false,
    }, nowIso);
    throw err;
  }
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const accessKeyId = readSecretEnvOrFile('OCI_ACCESS_KEY_ID', 'OCI_ACCESS_KEY_ID_FILE');
  const secretAccessKey = readSecretEnvOrFile('OCI_SECRET_KEY', 'OCI_SECRET_KEY_FILE');
  const hmacKey = readSecretEnvOrFile('REPLICATION_MANIFEST_HMAC_KEY', 'REPLICATION_MANIFEST_HMAC_KEY_FILE') ?? null;
  const usageSnapshot = flags['usage-snapshot']
    ? JSON.parse(fs.readFileSync(path.resolve(String(flags['usage-snapshot'])), 'utf8'))
    : null;

  const result = await replicateGenerationToOci({
    ociConfig: {
      namespace: flags.namespace || process.env.OCI_NAMESPACE,
      bucketName: flags.bucket || process.env.OCI_BUCKET_NAME,
      region: flags.region || process.env.OCI_REGION || 'me-jeddah-1',
      identityRole: flags['identity-role'] || process.env.OCI_IDENTITY_ROLE,
      endpointOverride: flags['endpoint-override'] || undefined,
      allowLoopbackEndpoint: flags['allow-loopback'] === 'true',
    },
    accessKeyId,
    secretAccessKey,
    exportDir: flags['export-dir'],
    generationId: flags['generation-id'] ?? null,
    hmacKey,
    requireHmac: flags['require-hmac'] === 'true',
    inventoryCachePath: flags['inventory-cache'] ?? null,
    forceRefreshInventory: flags['refresh-inventory'] === 'true',
    statusLedgerPath: flags['status-ledger'] ?? null,
    budgetLedgerPath: flags['budget-ledger'] ?? null,
    cloudReplicationEnabled: process.env.CLOUD_REPLICATION_ENABLED === 'true',
    tenancyTier: process.env.OCI_TENANCY_TIER || 'UNVERIFIED',
    paygUpgraded: process.env.OCI_PAYG_UPGRADED !== 'false',
    usageSnapshot,
  });
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  });
}
