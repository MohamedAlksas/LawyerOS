#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCliFlags, readSecretEnvOrFile } from '../backup-lib.mjs';
import {
  assertNotRestoreMode,
  computeObjectIntegritySignature,
  createCodedError,
  DEFAULT_GENERATION_LAYOUT,
  GENERATION_ID_RE,
  md5BufferHex,
  readStatusLedger,
  redactReplicationSecrets,
  sha256Buffer,
  updateTargetStatus,
  validateGenerationId,
  validateGenerationManifest,
  verifyCompletionMarker,
  verifyObjectIntegritySignature,
  writeStatusLedgerAtomic,
} from './common.mjs';
import { publishLocalGeneration } from './generation-publisher.mjs';
import { createS3CompatClient } from './s3-compat-client.mjs';
import { validateOciConfig } from './oci-object-storage.mjs';
import {
  consumeBudgetIncrement,
  createInMemoryRunBudgetGuard,
  evaluateCloudBudgetGuard,
  evaluateCloudPreflightGuard,
  recordActualUsage,
  reserveBudget,
  updateBudgetReservation,
} from './budget-guard.mjs';

const INVENTORY_CACHE_SCHEMA_VERSION = 2;
const INTEGRITY_ERROR_CODES = new Set([
  'REMOTE_OBJECT_INTEGRITY_CONFLICT',
  'REMOTE_METADATA_CONFLICT',
  'REMOTE_UPLOAD_UNVERIFIED',
  'REMOTE_MARKER_UNVERIFIED',
  'REMOTE_VERIFICATION_FORBIDDEN',
]);
const BUDGET_ERROR_CODES = new Set([
  'BUDGET_OCI_API_EXCEEDED',
  'BUDGET_OCI_STORAGE_EXCEEDED',
  'BUDGET_OCI_EGRESS_EXCEEDED',
  'BUDGET_DRIVE_QUOTA_EXCEEDED',
]);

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

function normalizeEndpoint(endpoint) {
  return String(endpoint ?? '').trim().replace(/\/+$/, '');
}

function readInventoryCache(cachePath, { endpoint, bucket, region, namespace }) {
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
    normalizeEndpoint(parsed.endpoint) !== normalizeEndpoint(endpoint) ||
    parsed.bucket !== bucket ||
    parsed.region !== region ||
    parsed.namespace !== namespace ||
    !parsed.objects ||
    typeof parsed.objects !== 'object'
  ) {
    return null;
  }
  return parsed;
}

async function listAllRemoteObjectsLive(s3Client, repoPrefix) {
  const map = new Map();
  const seenTokens = new Set();
  let continuationToken = null;
  do {
    const page = await s3Client.listObjectsV2({ prefix: repoPrefix, continuationToken });
    for (const item of page.contents ?? []) {
      if (!item?.key) continue;
      map.set(item.key, {
        key: item.key,
        sizeBytes: item.sizeBytes,
        etag: item.etag ? String(item.etag).replace(/^"|"$/g, '').trim().toLowerCase() : null,
      });
    }
    if (page.isTruncated) {
      if (!page.nextContinuationToken) {
        throw createCodedError('OCI_LIST_PAGINATION_ERROR', 'truncated ListObjectsV2 missing NextContinuationToken');
      }
      if (seenTokens.has(page.nextContinuationToken)) {
        throw createCodedError('OCI_LIST_PAGINATION_LOOP', 'duplicate NextContinuationToken returned by ListObjectsV2');
      }
      seenTokens.add(page.nextContinuationToken);
      continuationToken = page.nextContinuationToken;
    } else {
      continuationToken = null;
    }
  } while (continuationToken);
  return map;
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
    list: Math.max(0, (after.apiRequests.list ?? 0) - (before.apiRequests.list ?? 0)),
    head: Math.max(0, (after.apiRequests.head ?? 0) - (before.apiRequests.head ?? 0)),
    get: Math.max(0, (after.apiRequests.get ?? 0) - (before.apiRequests.get ?? 0)),
    put: Math.max(0, (after.apiRequests.put ?? 0) - (before.apiRequests.put ?? 0)),
    retryCount: Math.max(0, after.retryCount - before.retryCount),
  };
}

function updateOciStatusLedger(statusLedgerPath, patch, nowIso) {
  if (!statusLedgerPath) return;
  const cur = readStatusLedger(statusLedgerPath);
  const next = updateTargetStatus(cur, 'oci_object_storage', patch, { now: nowIso });
  writeStatusLedgerAtomic(statusLedgerPath, next);
}

function isValidSinglePartMd5Etag(etag) {
  return typeof etag === 'string' && /^[0-9a-f]{32}$/.test(etag) && !etag.includes('-');
}

function pruneInventoryCacheKey(cachePath, { endpoint, bucket, region, namespace }, badKey) {
  if (!cachePath || !badKey) return;
  try {
    const cache = readInventoryCache(cachePath, { endpoint, bucket, region, namespace });
    if (cache && cache.objects && Object.hasOwn(cache.objects, badKey)) {
      delete cache.objects[badKey];
      writeJsonAtomic(cachePath, cache);
    }
  } catch {
    // preserve original integrity error
  }
}

// Note: injected createS3CompatClient instances should supply beforeRequest at construction
// if internal retry interception is required; this wrapper intercepts top-level client calls once.
function wrapInjectedS3Client(client, beforeRequest) {
  const wrap = (op, fn) => {
    if (typeof fn !== 'function') return fn;
    return async (...args) => {
      const key = op === 'put' || op === 'head' || op === 'get' ? args[0] : null;
      const bodyBytes = op === 'put' && args[1] !== undefined && args[1] !== null
        ? (ArrayBuffer.isView(args[1]) ? args[1].byteLength : Buffer.byteLength(String(args[1])))
        : 0;
      await beforeRequest({ op, key, method: op.toUpperCase(), attempt: 0, bodyBytes });
      return fn.apply(client, args);
    };
  };
  return {
    endpoint: client.endpoint,
    region: client.region,
    bucket: client.bucket,
    headObject: wrap('head', client.headObject),
    putObject: wrap('put', client.putObject),
    getObject: wrap('get', client.getObject),
    listObjectsV2: wrap('list', client.listObjectsV2),
    getMetrics: () => client.getMetrics(),
    resetMetrics: typeof client.resetMetrics === 'function' ? () => client.resetMetrics() : undefined,
  };
}

function verifyHeadMatchesLocal({ head, key, obj, localMd5Hex, endpoint, bucket, hmacKey, requireHmac, isMetadata = false }) {
  const conflictCode = isMetadata ? 'REMOTE_METADATA_CONFLICT' : 'REMOTE_OBJECT_INTEGRITY_CONFLICT';
  if (!head || !head.exists) {
    const unverifiedCode = key.endsWith('/COMPLETE.json') ? 'REMOTE_MARKER_UNVERIFIED' : 'REMOTE_UPLOAD_UNVERIFIED';
    throw createCodedError(unverifiedCode, `remote object "${key}" does not exist during HEAD verification`);
  }
  if (head.sizeBytes !== obj.sizeBytes) {
    throw createCodedError(conflictCode, `remote size mismatch for "${key}" (${head.sizeBytes} vs ${obj.sizeBytes})`);
  }
  const etag = head.etag ? String(head.etag).replace(/^"|"$/g, '').trim().toLowerCase() : null;
  if (!isValidSinglePartMd5Etag(etag) || etag !== localMd5Hex) {
    throw createCodedError(conflictCode, `remote ETag mismatch for "${key}"`);
  }
  const metaSha = head.metadata?.sha256 ? String(head.metadata.sha256).trim().toLowerCase() : null;
  if (!metaSha || metaSha !== obj.sha256) {
    throw createCodedError(conflictCode, `remote metadata sha256 mismatch for "${key}"`);
  }
  let hmacVerified = false;
  if (hmacKey) {
    const sig = head.metadata?.['integrity-sig'] ?? null;
    if (sig || requireHmac) {
      if (!sig || !verifyObjectIntegritySignature({ hmacKey, endpoint, bucket, key, sizeBytes: obj.sizeBytes, sha256: obj.sha256, signature: sig })) {
        throw createCodedError(conflictCode, `remote integrity-sig verification failed for "${key}"`);
      }
      hmacVerified = true;
    }
  }
  return { etag, metaSha256Verified: true, hmacVerified };
}

async function verifyUploadedObjectReceipt({
  s3Client,
  putRes = null,
  putErr = null,
  key,
  expectedSize,
  expectedSha256,
  localMd5Hex,
  isMetadata = false,
  endpoint,
  bucket,
  hmacKey = null,
  requireHmac = false,
}) {
  const conflictCode = isMetadata ? 'REMOTE_METADATA_CONFLICT' : 'REMOTE_OBJECT_INTEGRITY_CONFLICT';
  const unverifiedCode = key.endsWith('/COMPLETE.json') ? 'REMOTE_MARKER_UNVERIFIED' : 'REMOTE_UPLOAD_UNVERIFIED';
  const objDesc = { sizeBytes: expectedSize, sha256: expectedSha256 };

  const runHeadVerification = async () => {
    let head;
    try {
      head = await s3Client.headObject(key);
    } catch (headErr) {
      if (headErr?.code === 'S3_ACCESS_DENIED') {
        throw createCodedError(
          'REMOTE_VERIFICATION_FORBIDDEN',
          `HEAD verification forbidden for "${key}"; writer policy requires OBJECT_INSPECT (never fall back to GET)`,
          headErr
        );
      }
      throw headErr;
    }
    if (!head || !head.exists) {
      throw createCodedError(unverifiedCode, `uploaded object "${key}" could not be confirmed by HEAD (404)`);
    }
    return verifyHeadMatchesLocal({ head, key, obj: objDesc, localMd5Hex, endpoint, bucket, hmacKey, requireHmac, isMetadata });
  };

  if (putErr) {
    if (
      putErr.code === 'OBJECT_ALREADY_EXISTS' ||
      putErr.code === 'S3_NETWORK_ERROR' ||
      putErr.code === 'S3_HTTP_RETRYABLE'
    ) {
      return runHeadVerification();
    }
    throw putErr;
  }

  // If provider returned x-amz-checksum-sha256, validate it strictly against local SHA-256 base64.
  if (putRes?.xAmzChecksumSha256) {
    const expectedBase64Sha = Buffer.from(expectedSha256, 'hex').toString('base64');
    if (String(putRes.xAmzChecksumSha256).trim() !== expectedBase64Sha) {
      throw createCodedError(conflictCode, `provider x-amz-checksum-sha256 mismatch for "${key}"`);
    }
  }

  // Never substitute localMd5Hex when provider omits/malforms ETag! Verify via HEAD (OBJECT_INSPECT).
  // PUT-only receipt does not echo x-amz-meta-sha256 or x-amz-meta-integrity-sig, so mark both false
  // here; the next run will perform a budgeted HEAD check before trusting the cache to skip.
  const rawEtag = putRes?.etag ? String(putRes.etag).replace(/^"|"$/g, '').trim().toLowerCase() : null;
  if (isValidSinglePartMd5Etag(rawEtag)) {
    if (rawEtag !== localMd5Hex) {
      throw createCodedError(conflictCode, `uploaded object ETag mismatch for "${key}"`);
    }
    return { etag: rawEtag, metaSha256Verified: false, hmacVerified: false };
  }

  return runHeadVerification();
}

// Inventory is O(object count) metadata plus one fixed scratch buffer. Only
// a selected PUT materializes one object, rechecked against the signed manifest.
function verifyStagedObject(repoRoot, obj, scratch, forUpload = false) {
  const file = path.join(repoRoot, ...obj.path.split('/'));
  const fail = () => createCodedError('LOCAL_OBJECT_INTEGRITY_FAILED', 'staged object failed local verification');
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size !== obj.sizeBytes ||
        fs.realpathSync(file) !== path.join(fs.realpathSync(repoRoot), ...obj.path.split('/'))) throw fail();
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size !== obj.sizeBytes || opened.dev !== st.dev || opened.ino !== st.ino) throw fail();
    const body = forUpload ? Buffer.allocUnsafe(obj.sizeBytes) : null;
    const sha = crypto.createHash('sha256');
    const md5 = crypto.createHash('md5');
    let offset = 0;
    while (offset < obj.sizeBytes) {
      const count = fs.readSync(fd, scratch, 0, Math.min(obj.sizeBytes - offset, scratch.length), null);
      if (!count) throw fail();
      const chunk = scratch.subarray(0, count);
      sha.update(chunk);
      md5.update(chunk);
      if (body) chunk.copy(body, offset);
      offset += count;
    }
    if (fs.fstatSync(fd).size !== offset || sha.digest('hex') !== obj.sha256) throw fail();
    return { body, localMd5Hex: md5.digest('hex') };
  } catch {
    throw fail();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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

  // R1-06 ZERO-I/O LOCAL PREFLIGHT FIRST (before creating s3Client or ANY network request)
  assertNotRestoreMode('oci_export', { env });
  const nowIso = now();
  const validatedOci = validateOciConfig(ociConfig, { expectedRole: 'backup-writer' });

  if (!injectedS3Client && (!accessKeyId || !secretAccessKey)) {
    throw createCodedError('S3_MISSING_CREDENTIALS', 'accessKeyId and secretAccessKey are required');
  }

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

  const preflight = evaluateCloudPreflightGuard({
    cloudReplicationEnabled,
    tenancyTier,
    paygUpgraded,
    usageSnapshot,
    checkDrive,
    ledgerPath: budgetLedgerPath,
    config: budgetConfig,
    now: nowIso,
  });
  if (!preflight.allowed) {
    const status = preflight.errorCode === 'CLOUD_REPLICATION_DISABLED' ? 'DISABLED' : 'BUDGET_BLOCKED';
    updateOciStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastGenerationId: gen.generationId,
      lastBackupId: gen.manifest.sourceBackupId,
      lastStatus: status,
      currentHealth: status,
      errorCode: preflight.errorCode,
      budgetGuardStatus: 'BLOCKED',
      stale: true,
      uploadBytes: '0',
      downloadBytes: '0',
      apiRequestsUsed: 0,
      verifiedReadData: false,
    }, nowIso);
    throw createCodedError(preflight.errorCode, preflight.reason);
  }

  let reservation = null;
  if (budgetLedgerPath) {
    reservation = reserveBudget(budgetLedgerPath, {
      operation: 'oci_export',
      generationId: gen.generationId,
      phase: 'discovery',
      storageBytes: 0,
      apiRequests: preflight.reservedDiscoveryApiRequests,
      egressBytes: 0,
      driveBytes: 0,
      createdAtUtc: nowIso,
    });
  }

  const inMemoryGuard = !budgetLedgerPath
    ? createInMemoryRunBudgetGuard({ usageSnapshot, config: budgetConfig, checkDrive })
    : null;

  let lastActiveObjectKey = null;
  const chargedPutKeys = new Set();

  const beforeRequest = async ({ op, key = null, bodyBytes = 0 }) => {
    let addStorageBytes = 0;
    let addDriveBytes = 0;
    if (op === 'put' && bodyBytes > 0) {
      const dedupKey = key ?? lastActiveObjectKey;
      if (!dedupKey || !chargedPutKeys.has(dedupKey)) {
        addStorageBytes = bodyBytes;
        addDriveBytes = bodyBytes;
        if (dedupKey) chargedPutKeys.add(dedupKey);
      }
    }
    if (budgetLedgerPath && reservation) {
      consumeBudgetIncrement(budgetLedgerPath, reservation.reservationId, {
        usageSnapshot,
        config: budgetConfig,
        now: now(),
        addApiRequests: 1,
        addStorageBytes,
        addEgressBytes: 0,
        addDriveBytes,
        checkDrive,
      });
    } else if (inMemoryGuard) {
      inMemoryGuard.consume({ addApiRequests: 1, addStorageBytes, addEgressBytes: 0, addDriveBytes });
    }
  };

  const s3Client = injectedS3Client
    ? wrapInjectedS3Client(injectedS3Client, beforeRequest)
    : createS3CompatClient({
        endpoint: validatedOci.endpoint,
        region: validatedOci.region,
        bucket: validatedOci.bucketName,
        accessKeyId,
        secretAccessKey,
        sessionToken,
        allowLoopbackHttp: validatedOci.allowLoopbackEndpoint,
        beforeRequest,
      });

  const { repoPrefix, generationsPrefix } = DEFAULT_GENERATION_LAYOUT;
  const manifestKey = `${generationsPrefix}${gen.generationId}/manifest.json`;
  const completeKey = `${generationsPrefix}${gen.generationId}/COMPLETE.json`;
  const scopeEndpoint = normalizeEndpoint(s3Client.endpoint ?? validatedOci.endpoint);
  const scopeBucket = s3Client.bucket ?? validatedOci.bucketName;
  const beforeMetrics = s3Client.getMetrics();
  let lastGuardStatus = 'OK';
  let discoveryApiRequests = 0;
  let budgetBlockedStatusWritten = false;

  try {
    // Verify local staged objects & compute MD5 + SHA-256 up front
    const repoRoot = path.join(gen.exportDir, 'repo');
    const scratch = Buffer.allocUnsafe(256 * 1024);
    const localEntries = gen.manifest.objects.map((obj) => {
      const { localMd5Hex } = verifyStagedObject(repoRoot, obj, scratch);
      return { obj, key: `${repoPrefix}${obj.path}`, localMd5Hex };
    });

    // R1-01: ALWAYS perform live paginated ListObjectsV2 against OCI
    const liveObjects = await listAllRemoteObjectsLive(s3Client, repoPrefix);
    const afterDiscovery = s3Client.getMetrics();
    discoveryApiRequests = Math.max(0, afterDiscovery.apiRequests.total - beforeMetrics.apiRequests.total);

    const priorCache = readInventoryCache(inventoryCachePath, {
      endpoint: scopeEndpoint,
      bucket: scopeBucket,
      region: validatedOci.region,
      namespace: validatedOci.namespace,
    });
    const nextCacheObjects = {};

    const toUpload = [];
    const toHeadVerify = [];
    let skippedImmutableObjects = 0;
    let repairedObjects = 0;
    let plannedUploadBytes = 0;

    for (const entry of localEntries) {
      const { obj, key, localMd5Hex } = entry;
      const live = liveObjects.get(key);
      const cached = priorCache?.objects?.[key] ?? null;

      if (!live) {
        if (cached) repairedObjects += 1;
        toUpload.push(entry);
        plannedUploadBytes += obj.sizeBytes;
        continue;
      }

      if (live.sizeBytes !== obj.sizeBytes) {
        lastActiveObjectKey = key;
        throw createCodedError(
          'REMOTE_OBJECT_INTEGRITY_CONFLICT',
          `live OCI size mismatch for "${key}" (remote=${live.sizeBytes}, expected=${obj.sizeBytes})`
        );
      }
      if (!isValidSinglePartMd5Etag(live.etag) || live.etag !== localMd5Hex) {
        lastActiveObjectKey = key;
        throw createCodedError(
          'REMOTE_OBJECT_INTEGRITY_CONFLICT',
          `live OCI ETag mismatch or multipart/missing ETag for "${key}"`
        );
      }

      const cacheValid = Boolean(
        cached &&
        cached.sizeBytes === obj.sizeBytes &&
        cached.sha256 === obj.sha256 &&
        cached.md5Hex === localMd5Hex &&
        cached.etag === live.etag &&
        cached.metaSha256Verified === true &&
        (!hmacKey || cached.hmacVerified === true)
      );
      if (cacheValid) {
        nextCacheObjects[key] = { ...cached };
        skippedImmutableObjects += 1;
      } else {
        toHeadVerify.push({ ...entry, liveEtag: live.etag });
      }
    }

    plannedUploadBytes += gen.manifestBuf.length + gen.completeBuf.length;
    const plannedApiRequests = toHeadVerify.length + toUpload.length + 2;

    // Phase 2 Budget Check BEFORE any HEAD or PUT
    const guard = evaluateCloudBudgetGuard({
      cloudReplicationEnabled,
      tenancyTier,
      paygUpgraded,
      usageSnapshot,
      checkDrive,
      ledgerPath: budgetLedgerPath,
      ignoreReservationId: reservation?.reservationId ?? null,
      alreadyUsedApiRequests: discoveryApiRequests,
      config: budgetConfig,
      plannedUploadBytes,
      plannedApiRequests,
      plannedEgressBytes: 0,
      plannedDriveBytes: plannedUploadBytes,
      now: nowIso,
    });
    if (!guard.allowed) {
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
          breakdown: { list: delta.list, head: delta.head, get: delta.get, put: delta.put, retryCount: delta.retryCount },
          settledAtUtc: nowIso,
        });
        reservation = null;
      }
      updateOciStatusLedger(statusLedgerPath, {
        lastAttemptedAt: nowIso,
        lastGenerationId: gen.generationId,
        lastBackupId: gen.manifest.sourceBackupId,
        lastStatus: 'BUDGET_BLOCKED',
        currentHealth: 'BUDGET_BLOCKED',
        errorCode: guard.errorCode,
        budgetGuardStatus: 'BLOCKED',
        stale: true,
        uploadBytes: String(delta.uploadBytes),
        downloadBytes: String(delta.downloadBytes),
        apiRequestsUsed: delta.apiRequestsTotal,
        verifiedReadData: false,
      }, nowIso);
      budgetBlockedStatusWritten = true;
      throw createCodedError(guard.errorCode, guard.reason);
    }

    lastGuardStatus = guard.status;
    if (budgetLedgerPath && reservation) {
      updateBudgetReservation(budgetLedgerPath, reservation.reservationId, {
        phase: 'transfer',
        storageBytes: guard.computed.reservedStorageBytes,
        apiRequests: discoveryApiRequests + guard.computed.reservedApiRequests,
        egressBytes: guard.computed.reservedEgressBytes,
        driveBytes: guard.computed.reservedDriveBytes,
        updatedAtUtc: nowIso,
      });
    }

    // Step 4: Execute budgeted HEAD verifications for uncached live objects
    let headVerifiedObjects = 0;
    for (const { obj, key, localMd5Hex } of toHeadVerify) {
      lastActiveObjectKey = key;
      const head = await s3Client.headObject(key);
      const checked = verifyHeadMatchesLocal({
        head,
        key,
        obj,
        localMd5Hex,
        endpoint: scopeEndpoint,
        bucket: scopeBucket,
        hmacKey,
        requireHmac,
      });
      nextCacheObjects[key] = {
        sizeBytes: obj.sizeBytes,
        sha256: obj.sha256,
        md5Hex: localMd5Hex,
        etag: checked.etag,
        metaSha256Verified: true,
        hmacVerified: checked.hmacVerified,
        verifiedAtUtc: nowIso,
      };
      headVerifiedObjects += 1;
    }

    // Step 5: Upload missing / repaired immutable objects (never substitute local checksum!)
    let uploadedObjects = 0;
    for (const { obj, key, localMd5Hex } of toUpload) {
      const { body: buf } = verifyStagedObject(repoRoot, obj, scratch, true);
      lastActiveObjectKey = key;
      const metadata = {
        sha256: obj.sha256,
        size: String(obj.sizeBytes),
      };
      if (hmacKey) {
        metadata['integrity-sig'] = computeObjectIntegritySignature({
          hmacKey,
          endpoint: scopeEndpoint,
          bucket: scopeBucket,
          key,
          sizeBytes: obj.sizeBytes,
          sha256: obj.sha256,
        });
      }

      let putRes = null;
      let putErr = null;
      try {
        putRes = await s3Client.putObject(key, buf, {
          contentType: 'application/octet-stream',
          sha256Hex: obj.sha256,
          ifNoneMatch: '*',
          metadata,
        });
      } catch (err) {
        putErr = err;
      }

      const verified = await verifyUploadedObjectReceipt({
        s3Client,
        putRes,
        putErr,
        key,
        expectedSize: obj.sizeBytes,
        expectedSha256: obj.sha256,
        localMd5Hex,
        isMetadata: false,
        endpoint: scopeEndpoint,
        bucket: scopeBucket,
        hmacKey,
        requireHmac,
      });

      nextCacheObjects[key] = {
        sizeBytes: obj.sizeBytes,
        sha256: obj.sha256,
        md5Hex: localMd5Hex,
        etag: verified.etag,
        metaSha256Verified: verified.metaSha256Verified === true,
        hmacVerified: verified.hmacVerified === true,
        verifiedAtUtc: nowIso,
      };
      uploadedObjects += 1;
    }

    // Step 6: Write manifest.json then COMPLETE.json STRICTLY LAST (OBJECT_CREATE + OBJECT_INSPECT only; NEVER getObject!)
    const putMetadataVerified = async (metaKey, buf) => {
      lastActiveObjectKey = metaKey;
      const expectedSha = sha256Buffer(buf);
      const localMd5Hex = md5BufferHex(buf);
      const metadata = {
        sha256: expectedSha,
        size: String(buf.length),
      };
      if (hmacKey) {
        metadata['integrity-sig'] = computeObjectIntegritySignature({
          hmacKey,
          endpoint: scopeEndpoint,
          bucket: scopeBucket,
          key: metaKey,
          sizeBytes: buf.length,
          sha256: expectedSha,
        });
      }

      let putRes = null;
      let putErr = null;
      try {
        putRes = await s3Client.putObject(metaKey, buf, {
          contentType: 'application/json',
          sha256Hex: expectedSha,
          ifNoneMatch: '*',
          metadata,
        });
      } catch (err) {
        putErr = err;
      }

      await verifyUploadedObjectReceipt({
        s3Client,
        putRes,
        putErr,
        key: metaKey,
        expectedSize: buf.length,
        expectedSha256: expectedSha,
        localMd5Hex,
        isMetadata: true,
        endpoint: scopeEndpoint,
        bucket: scopeBucket,
        hmacKey,
        requireHmac,
      });
    };

    await putMetadataVerified(manifestKey, gen.manifestBuf);
    await putMetadataVerified(completeKey, gen.completeBuf);
    lastActiveObjectKey = null;

    // Step 7: Persist cache v2, settle exact actual telemetry, update status ledger
    if (inventoryCachePath) {
      writeJsonAtomic(inventoryCachePath, {
        schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION,
        endpoint: scopeEndpoint,
        bucket: scopeBucket,
        region: validatedOci.region,
        namespace: validatedOci.namespace,
        updatedAtUtc: nowIso,
        objects: nextCacheObjects,
      });
    }

    const delta = metricsDelta(beforeMetrics, s3Client.getMetrics());
    const transferApiRequests = Math.max(0, delta.apiRequestsTotal - discoveryApiRequests);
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
        breakdown: { list: delta.list, head: delta.head, get: delta.get, put: delta.put, retryCount: delta.retryCount },
        settledAtUtc: nowIso,
      });
    }

    updateOciStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastDeliveredAt: nowIso,
      lastDeliveredSnapshotAt: gen.manifest.snapshotConsistentAt,
      lastGenerationId: gen.generationId,
      lastKnownGoodGenerationId: gen.generationId,
      lastBackupId: gen.manifest.sourceBackupId,
      lastStatus: 'HEALTHY',
      currentHealth: 'HEALTHY',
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
      bootstrappedInventory: !priorCache,
      verifiedRemoteDependencies: true,
      skippedImmutableObjects,
      headVerifiedObjects,
      uploadedObjects,
      repairedObjects,
      uploadBytes: delta.uploadBytes,
      downloadBytes: delta.downloadBytes,
      apiRequestsUsed: delta.apiRequestsTotal,
      discoveryApiRequests,
      transferApiRequests,
      retryCount: delta.retryCount,
      budgetGuardStatus: guard.status,
      verifiedReadData: false,
    };
  } catch (err) {
    const delta = metricsDelta(beforeMetrics, s3Client.getMetrics());
    const errCode = err?.code || 'OCI_EXPORT_FAILED';
    const isIntegrity = INTEGRITY_ERROR_CODES.has(errCode);
    const isBudget = BUDGET_ERROR_CODES.has(errCode);
    if (isIntegrity && lastActiveObjectKey) {
      pruneInventoryCacheKey(inventoryCachePath, {
        endpoint: scopeEndpoint,
        bucket: scopeBucket,
        region: validatedOci.region,
        namespace: validatedOci.namespace,
      }, lastActiveObjectKey);
    }
    if (budgetLedgerPath && reservation) {
      recordActualUsage(budgetLedgerPath, {
        reservationId: reservation.reservationId,
        operation: 'oci_export',
        generationId: gen.generationId,
        outcome: 'FAILED',
        actualStorageBytes: delta.uploadBytes,
        actualApiRequests: delta.apiRequestsTotal,
        actualEgressBytes: delta.downloadBytes,
        actualDriveBytes: 0,
        breakdown: { list: delta.list, head: delta.head, get: delta.get, put: delta.put, retryCount: delta.retryCount },
        settledAtUtc: nowIso,
      });
    }
    if (!budgetBlockedStatusWritten) {
      const status = isBudget ? 'BUDGET_BLOCKED' : isIntegrity ? 'INTEGRITY_BLOCKED' : 'FAILED';
      updateOciStatusLedger(statusLedgerPath, {
        lastAttemptedAt: nowIso,
        lastGenerationId: gen.generationId,
        lastBackupId: gen.manifest.sourceBackupId,
        lastStatus: status,
        currentHealth: status,
        errorCode: errCode,
        budgetGuardStatus: isBudget ? 'BLOCKED' : lastGuardStatus,
        uploadBytes: String(delta.uploadBytes),
        downloadBytes: String(delta.downloadBytes),
        apiRequestsUsed: delta.apiRequestsTotal,
        verifiedReadData: false,
        ...(isIntegrity ? { lastIntegrityCheckedAt: null } : {}),
      }, nowIso);
    }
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
