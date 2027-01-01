import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  HEX_64_RE,
  parseStrictIsoTimestamp,
  redactSecretsInText,
  resolveEffectiveRestoreMode,
  sanitizeBackupId,
  sanitizeErrorCode,
  sha256Buffer,
  sha256File,
  sha256FileAsync,
  validateReleaseIdentity,
} from '../backup-lib.mjs';

export {
  HEX_64_RE,
  parseStrictIsoTimestamp,
  redactSecretsInText,
  resolveEffectiveRestoreMode,
  sanitizeBackupId,
  sanitizeErrorCode,
  sha256Buffer,
  sha256File,
  sha256FileAsync,
  validateReleaseIdentity,
};

export const GENERATION_ID_RE = /^gen-(\d{8}T\d{6}Z)-([0-9a-f]{8})$/;
export const GENERATION_MANIFEST_SCHEMA_VERSION = 1;
export const COMPLETION_MARKER_SCHEMA_VERSION = 1;
export const STATUS_LEDGER_SCHEMA_VERSION = 1;

export const DEFAULT_GENERATION_LAYOUT = Object.freeze({
  repoPrefix: 'repo/',
  generationsPrefix: 'generations/',
});

export const REPLICATION_TARGETS = Object.freeze([
  'local',
  'windows_lan',
  'oci_object_storage',
  'google_drive',
]);

export const REPLICATION_STATUS_VALUES = Object.freeze([
  'UNKNOWN',
  'IN_PROGRESS',
  'HEALTHY',
  'FAILED',
  'STALE',
  'BUDGET_BLOCKED',
  'INTEGRITY_BLOCKED',
  'DISABLED',
]);

export const REPLICATION_HEALTH_VALUES = Object.freeze([
  'HEALTHY',
  'DEGRADED',
  'INTEGRITY_BLOCKED',
  'BUDGET_BLOCKED',
  'FAILED',
  'DISABLED',
  'NEVER_RUN',
]);

export const BUDGET_GUARD_VALUES = Object.freeze([
  'OK',
  'WARNING',
  'BLOCKED',
  'UNKNOWN',
]);

const RESTIC_CONFIG_PATH = 'config';
const RESTIC_KEY_RE = /^keys\/([0-9a-f]{64})$/;
const RESTIC_SNAPSHOT_RE = /^snapshots\/([0-9a-f]{64})$/;
const RESTIC_INDEX_RE = /^index\/([0-9a-f]{64})$/;
const RESTIC_DATA_RE = /^data\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const NON_NEGATIVE_INT_STRING_RE = /^(?:0|[1-9][0-9]*)$/;
const CAIRO_SLOT_RE = /^\d{4}-\d{2}-\d{2}(?:(?:[T ]\d{2}:\d{2}(?::\d{2})?)?(?:\s*Africa\/Cairo)?|#[a-z][a-z0-9_]{1,31}#slot-(?:[01]\d|2[0-3]))$/;
const MAX_LEDGER_BYTES = 256 * 1024;
const MAX_MARKER_BYTES = 64 * 1024;

export function createCodedError(code, message, cause) {
  const cleanCode = sanitizeErrorCode(code);
  const fullMessage = message && message.startsWith(`${cleanCode}:`)
    ? message
    : `${cleanCode}: ${message ?? cleanCode}`;
  const err = new Error(fullMessage, cause ? { cause } : undefined);
  err.code = cleanCode;
  return err;
}

export function createOpaqueGenerationId(date = new Date(), randomHex) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw createCodedError('INVALID_GENERATION_TIMESTAMP', 'date must be a valid Date or timestamp');
  }
  const stamp = d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const suffix = randomHex !== undefined
    ? String(randomHex).toLowerCase()
    : crypto.randomBytes(4).toString('hex');
  const id = `gen-${stamp}-${suffix}`;
  validateGenerationId(id);
  return id;
}

export function validateGenerationId(generationId) {
  if (typeof generationId !== 'string' || !GENERATION_ID_RE.test(generationId)) {
    throw createCodedError(
      'INVALID_GENERATION_ID',
      `generationId must match ${GENERATION_ID_RE} (opaque gen-YYYYMMDDTHHMMSSZ-<8hex>)`
    );
  }
  return generationId;
}

export function validateResticRepoRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw createCodedError('INVALID_RESTIC_OBJECT_PATH', 'object path must be a non-empty string');
  }
  if (relPath.includes('\0')) {
    throw createCodedError('INVALID_RESTIC_OBJECT_PATH', 'NUL byte rejected in restic object path');
  }
  if (relPath.includes('\\')) {
    throw createCodedError('INVALID_RESTIC_OBJECT_PATH', 'backslash rejected in restic object path');
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    throw createCodedError('INVALID_RESTIC_OBJECT_PATH', 'absolute path rejected in restic object path');
  }
  const parts = relPath.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw createCodedError('INVALID_RESTIC_OBJECT_PATH', `unsafe path segment rejected (${relPath})`);
    }
  }
  const top = parts[0];
  if (top === 'locks' || top === 'cache' || top === 'tmp' || top === 'temp' || top === 'quarantine') {
    throw createCodedError(
      'FORBIDDEN_RESTIC_OBJECT_PATH',
      `transient/excluded restic directory "${top}/" is not allowed in immutable generations`
    );
  }
  if (relPath === RESTIC_CONFIG_PATH) {
    return {
      path: RESTIC_CONFIG_PATH,
      category: 'config',
      immutable: true,
      hashAddressed: false,
      expectedSha256: null,
    };
  }
  let match = RESTIC_KEY_RE.exec(relPath);
  if (match) {
    return { path: relPath, category: 'key', immutable: true, hashAddressed: true, expectedSha256: match[1] };
  }
  match = RESTIC_SNAPSHOT_RE.exec(relPath);
  if (match) {
    return { path: relPath, category: 'snapshot', immutable: true, hashAddressed: true, expectedSha256: match[1] };
  }
  match = RESTIC_INDEX_RE.exec(relPath);
  if (match) {
    return { path: relPath, category: 'index', immutable: true, hashAddressed: true, expectedSha256: match[1] };
  }
  match = RESTIC_DATA_RE.exec(relPath);
  if (match) {
    const [, prefix, digest] = match;
    if (!digest.startsWith(prefix)) {
      throw createCodedError(
        'INVALID_RESTIC_OBJECT_PATH',
        `data shard prefix "${prefix}" does not match object digest prefix (${relPath})`
      );
    }
    return { path: relPath, category: 'data', immutable: true, hashAddressed: true, expectedSha256: digest };
  }
  throw createCodedError(
    'FORBIDDEN_RESTIC_OBJECT_PATH',
    `path "${relPath}" is not an allowed immutable restic repository object`
  );
}

export function classifyResticObject(relPath) {
  return validateResticRepoRelPath(relPath);
}

function compareStringsAsc(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeGenerationObjectEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'manifest object entry must be an object');
  }
  const classified = classifyResticObject(entry.path);
  if (entry.category !== undefined && entry.category !== classified.category) {
    throw createCodedError(
      'INVALID_GENERATION_MANIFEST',
      `object category mismatch for ${classified.path}: expected ${classified.category}, got ${entry.category}`
    );
  }
  if (entry.immutable !== undefined && entry.immutable !== true) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', `non-immutable object rejected for ${classified.path}`);
  }
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', `sizeBytes must be a non-negative safe integer for ${classified.path}`);
  }
  if (typeof entry.sha256 !== 'string' || !HEX_64_RE.test(entry.sha256)) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', `sha256 must be a 64-char lowercase hex string for ${classified.path}`);
  }
  if (classified.hashAddressed && entry.sha256 !== classified.expectedSha256) {
    throw createCodedError('RESTIC_OBJECT_HASH_MISMATCH', `sha256 for ${classified.path} does not match content-addressed filename`);
  }
  return {
    path: classified.path,
    category: classified.category,
    immutable: true,
    sizeBytes: entry.sizeBytes,
    sha256: entry.sha256,
  };
}

function canonicalManifestBody(manifest) {
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    generationId: manifest.generationId,
    previousGenerationId: manifest.previousGenerationId ?? null,
    backupSetId: manifest.backupSetId,
    backupHostId: manifest.backupHostId,
    sourceBackupId: manifest.sourceBackupId,
    resticSnapshotId: manifest.resticSnapshotId,
    snapshotConsistentAt: manifest.snapshotConsistentAt,
    createdAtUtc: manifest.createdAtUtc,
    cairoScheduleSlot: manifest.cairoScheduleSlot ?? null,
    appReleaseVersion: manifest.appReleaseVersion,
    gitRevision: manifest.gitRevision,
    objectCount: manifest.objectCount,
    totalBytes: manifest.totalBytes,
    objects: manifest.objects.map((o) => ({
      path: o.path,
      category: o.category,
      immutable: o.immutable,
      sizeBytes: o.sizeBytes,
      sha256: o.sha256,
    })),
  });
}

export function computeManifestSha256(manifest) {
  return sha256Buffer(Buffer.from(canonicalManifestBody(manifest), 'utf8'));
}
export function buildGenerationManifest({
  generationId,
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
  objects,
}) {
  validateGenerationId(generationId);
  if (previousGenerationId !== null) {
    validateGenerationId(previousGenerationId);
    if (previousGenerationId === generationId) {
      throw createCodedError('INVALID_GENERATION_MANIFEST', 'previousGenerationId cannot equal generationId');
    }
  }
  if (typeof backupSetId !== 'string' || !backupSetId.trim()) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'backupSetId is required');
  }
  if (typeof backupHostId !== 'string' || !backupHostId.trim()) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'backupHostId is required');
  }
  const cleanSourceBackupId = sanitizeBackupId(sourceBackupId);
  if (typeof resticSnapshotId !== 'string' || !/^[0-9a-f]{8,64}$/i.test(resticSnapshotId.trim())) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'resticSnapshotId must be an 8-64 hex string');
  }
  const consistentIso = parseStrictIsoTimestamp(snapshotConsistentAt, 'snapshotConsistentAt').toISOString();
  const createdIso = parseStrictIsoTimestamp(createdAtUtc, 'createdAtUtc').toISOString();
  if (cairoScheduleSlot !== null && (typeof cairoScheduleSlot !== 'string' || !CAIRO_SLOT_RE.test(cairoScheduleSlot.trim()))) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'cairoScheduleSlot is malformed');
  }
  const rel = validateReleaseIdentity({ appReleaseVersion, gitRevision });
  if (!Array.isArray(objects) || objects.length === 0) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'objects must be a non-empty array');
  }

  const seenPaths = new Set();
  const normalizedObjects = [];
  let totalBytes = 0n;
  for (const raw of objects) {
    const obj = normalizeGenerationObjectEntry(raw);
    if (seenPaths.has(obj.path)) {
      throw createCodedError('DUPLICATE_GENERATION_OBJECT', `duplicate object path "${obj.path}"`);
    }
    seenPaths.add(obj.path);
    normalizedObjects.push(obj);
    totalBytes += BigInt(obj.sizeBytes);
  }
  if (!seenPaths.has(RESTIC_CONFIG_PATH)) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'restic config object is required in every generation');
  }

  normalizedObjects.sort((a, b) => compareStringsAsc(a.path, b.path));

  const manifest = {
    schemaVersion: GENERATION_MANIFEST_SCHEMA_VERSION,
    generationId,
    previousGenerationId: previousGenerationId ?? null,
    backupSetId: backupSetId.trim(),
    backupHostId: backupHostId.trim(),
    sourceBackupId: cleanSourceBackupId,
    resticSnapshotId: resticSnapshotId.trim().toLowerCase(),
    snapshotConsistentAt: consistentIso,
    createdAtUtc: createdIso,
    cairoScheduleSlot: cairoScheduleSlot === null ? null : cairoScheduleSlot.trim(),
    appReleaseVersion: rel.appReleaseVersion,
    gitRevision: rel.gitRevision,
    objectCount: normalizedObjects.length,
    totalBytes: totalBytes.toString(),
    objects: normalizedObjects,
  };
  manifest.manifestSha256 = computeManifestSha256(manifest);
  return manifest;
}

export function validateGenerationManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'manifest must be a plain object');
  }
  if (manifest.schemaVersion !== GENERATION_MANIFEST_SCHEMA_VERSION) {
    throw createCodedError(
      'INVALID_GENERATION_MANIFEST',
      `schemaVersion must be ${GENERATION_MANIFEST_SCHEMA_VERSION}`
    );
  }
  if (typeof manifest.manifestSha256 !== 'string' || !HEX_64_RE.test(manifest.manifestSha256)) {
    throw createCodedError('INVALID_GENERATION_MANIFEST', 'manifestSha256 must be a 64-char lowercase hex string');
  }
  const rebuilt = buildGenerationManifest({
    generationId: manifest.generationId,
    previousGenerationId: manifest.previousGenerationId ?? null,
    backupSetId: manifest.backupSetId,
    backupHostId: manifest.backupHostId,
    sourceBackupId: manifest.sourceBackupId,
    resticSnapshotId: manifest.resticSnapshotId,
    snapshotConsistentAt: manifest.snapshotConsistentAt,
    createdAtUtc: manifest.createdAtUtc,
    cairoScheduleSlot: manifest.cairoScheduleSlot ?? null,
    appReleaseVersion: manifest.appReleaseVersion,
    gitRevision: manifest.gitRevision,
    objects: manifest.objects,
  });
  if (manifest.objectCount !== rebuilt.objectCount) {
    throw createCodedError(
      'INVALID_GENERATION_MANIFEST',
      `objectCount (${manifest.objectCount}) !== objects.length (${rebuilt.objectCount})`
    );
  }
  if (
    typeof manifest.totalBytes !== 'string' ||
    !NON_NEGATIVE_INT_STRING_RE.test(manifest.totalBytes) ||
    manifest.totalBytes !== rebuilt.totalBytes
  ) {
    throw createCodedError(
      'INVALID_GENERATION_MANIFEST',
      `totalBytes (${manifest.totalBytes}) !== sum of object sizes (${rebuilt.totalBytes})`
    );
  }
  if (manifest.manifestSha256 !== rebuilt.manifestSha256) {
    throw createCodedError(
      'MANIFEST_SHA256_MISMATCH',
      `manifestSha256 mismatch (declared=${manifest.manifestSha256}, computed=${rebuilt.manifestSha256})`
    );
  }
  return rebuilt;
}

export function computeManifestHmac({ manifestSha256, generationId, hmacKey }) {
  validateGenerationId(generationId);
  if (typeof manifestSha256 !== 'string' || !HEX_64_RE.test(manifestSha256)) {
    throw createCodedError('INVALID_MANIFEST_HMAC_INPUT', 'manifestSha256 must be a 64-char lowercase hex string');
  }
  if (typeof hmacKey !== 'string' || hmacKey.trim().length < 16) {
    throw createCodedError(
      'INVALID_MANIFEST_HMAC_KEY',
      'REPLICATION_MANIFEST_HMAC_KEY must be a non-empty secret string of at least 16 characters'
    );
  }
  return crypto
    .createHmac('sha256', hmacKey)
    .update(`lawoffice-backup-complete:v1:${generationId}:${manifestSha256}`, 'utf8')
    .digest('hex');
}

export function verifyManifestHmac({ manifestSha256, generationId, hmacKey, signatureHex }) {
  if (typeof signatureHex !== 'string' || !HEX_64_RE.test(signatureHex)) {
    return false;
  }
  const expected = computeManifestHmac({ manifestSha256, generationId, hmacKey });
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signatureHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function buildCompletionMarker({ manifest, hmacKey, completedAtUtc = new Date().toISOString() }) {
  const valid = validateGenerationManifest(manifest);
  const completedIso = parseStrictIsoTimestamp(completedAtUtc, 'completedAtUtc').toISOString();
  const useHmac = hmacKey !== undefined && hmacKey !== null && String(hmacKey).trim().length > 0;
  const manifestHmacSha256 = useHmac
    ? computeManifestHmac({
        manifestSha256: valid.manifestSha256,
        generationId: valid.generationId,
        hmacKey: String(hmacKey),
      })
    : null;
  const marker = {
    schemaVersion: COMPLETION_MARKER_SCHEMA_VERSION,
    generationId: valid.generationId,
    backupSetId: valid.backupSetId,
    backupHostId: valid.backupHostId,
    sourceBackupId: valid.sourceBackupId,
    manifestSha256: valid.manifestSha256,
    objectCount: valid.objectCount,
    totalBytes: valid.totalBytes,
    completedAtUtc: completedIso,
    hmacAlgorithm: useHmac ? 'HMAC-SHA256' : null,
    manifestHmacSha256,
  };
  if (Buffer.byteLength(JSON.stringify(marker), 'utf8') > MAX_MARKER_BYTES) {
    throw createCodedError('COMPLETION_MARKER_TOO_LARGE', 'COMPLETE.json exceeds maximum allowed size');
  }
  return marker;
}

export function verifyCompletionMarker({ marker, manifest, hmacKey, requireHmac = false }) {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw createCodedError('INVALID_COMPLETION_MARKER', 'COMPLETE.json must be a plain object');
  }
  if (marker.schemaVersion !== COMPLETION_MARKER_SCHEMA_VERSION) {
    throw createCodedError(
      'INVALID_COMPLETION_MARKER',
      `COMPLETE.json schemaVersion must be ${COMPLETION_MARKER_SCHEMA_VERSION}`
    );
  }
  const validManifest = validateGenerationManifest(manifest);
  validateGenerationId(marker.generationId);
  parseStrictIsoTimestamp(marker.completedAtUtc, 'completedAtUtc');

  const pairs = [
    ['generationId', marker.generationId, validManifest.generationId],
    ['backupSetId', marker.backupSetId, validManifest.backupSetId],
    ['backupHostId', marker.backupHostId, validManifest.backupHostId],
    ['sourceBackupId', marker.sourceBackupId, validManifest.sourceBackupId],
    ['manifestSha256', marker.manifestSha256, validManifest.manifestSha256],
    ['objectCount', marker.objectCount, validManifest.objectCount],
    ['totalBytes', marker.totalBytes, validManifest.totalBytes],
  ];
  for (const [name, actual, expected] of pairs) {
    if (actual !== expected) {
      throw createCodedError('COMPLETION_MARKER_MISMATCH', `${name} does not match manifest`);
    }
  }

  const hasHmac = marker.manifestHmacSha256 !== null && marker.manifestHmacSha256 !== undefined;
  const hasKey = hmacKey !== undefined && hmacKey !== null && String(hmacKey).trim().length > 0;
  if (requireHmac && (!hasHmac || !hasKey)) {
    throw createCodedError(
      'COMPLETION_MARKER_HMAC_REQUIRED',
      'HMAC verification is required for COMPLETE.json, but signature or REPLICATION_MANIFEST_HMAC_KEY is missing'
    );
  }
  if (hasHmac) {
    if (marker.hmacAlgorithm !== 'HMAC-SHA256') {
      throw createCodedError('COMPLETION_MARKER_HMAC_INVALID', 'unsupported hmacAlgorithm');
    }
    if (hasKey) {
      const ok = verifyManifestHmac({
        manifestSha256: validManifest.manifestSha256,
        generationId: validManifest.generationId,
        hmacKey: String(hmacKey),
        signatureHex: marker.manifestHmacSha256,
      });
      if (!ok) {
        throw createCodedError('COMPLETION_MARKER_HMAC_INVALID', 'COMPLETE.json HMAC verification failed');
      }
    }
  }

  return {
    ok: true,
    generationId: validManifest.generationId,
    manifestSha256: validManifest.manifestSha256,
    hmacVerified: hasHmac && hasKey,
  };
}
export function md5BufferHex(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

export function computeObjectIntegritySignature({ hmacKey, endpoint, bucket, key, sizeBytes, sha256 }) {
  if (typeof hmacKey !== 'string' || hmacKey.trim().length < 16) {
    throw createCodedError(
      'INVALID_MANIFEST_HMAC_KEY',
      'REPLICATION_MANIFEST_HMAC_KEY must be a non-empty secret string of at least 16 characters'
    );
  }
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw createCodedError('INVALID_OBJECT_SIGNATURE_INPUT', 'endpoint is required');
  }
  if (typeof bucket !== 'string' || !bucket.trim()) {
    throw createCodedError('INVALID_OBJECT_SIGNATURE_INPUT', 'bucket is required');
  }
  if (typeof key !== 'string' || !key.trim()) {
    throw createCodedError('INVALID_OBJECT_SIGNATURE_INPUT', 'key is required');
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw createCodedError('INVALID_OBJECT_SIGNATURE_INPUT', 'sizeBytes must be a non-negative safe integer');
  }
  if (typeof sha256 !== 'string' || !HEX_64_RE.test(sha256)) {
    throw createCodedError('INVALID_OBJECT_SIGNATURE_INPUT', 'sha256 must be a 64-char lowercase hex string');
  }
  const normalizedEndpoint = endpoint.trim().replace(/\/+$/, '');
  const message = `lawoffice-oci-object:v1:${normalizedEndpoint}|${bucket.trim()}|${key.trim()}|${sizeBytes}|${sha256}`;
  return crypto.createHmac('sha256', hmacKey).update(message, 'utf8').digest('hex');
}

export function verifyObjectIntegritySignature({ hmacKey, endpoint, bucket, key, sizeBytes, sha256, signature }) {
  if (typeof signature !== 'string' || !HEX_64_RE.test(signature)) {
    return false;
  }
  const expected = computeObjectIntegritySignature({ hmacKey, endpoint, bucket, key, sizeBytes, sha256 });
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createEmptyTargetRecord() {
  return {
    lastAttemptedAt: null,
    lastDeliveredAt: null,
    lastDeliveredSnapshotAt: null,
    deliveryAgeHours: null,
    lastIntegrityCheckedAt: null,
    lastIndependentlyRestoredAt: null,
    lastGenerationId: null,
    lastKnownGoodGenerationId: null,
    lastBackupId: null,
    lastStatus: 'UNKNOWN',
    currentHealth: 'NEVER_RUN',
    errorCode: null,
    verifiedReadData: false,
    uploadBytes: '0',
    downloadBytes: '0',
    apiRequestsUsed: 0,
    ageHours: null,
    stale: true,
    budgetGuardStatus: 'UNKNOWN',
  };
}

function assertValidTargetName(target) {
  if (!REPLICATION_TARGETS.includes(target)) {
    throw createCodedError(
      'INVALID_REPLICATION_TARGET',
      `unknown target "${String(target)}"; allowed: ${REPLICATION_TARGETS.join(', ')}`
    );
  }
  return target;
}

export function createEmptyStatusLedger({ now = new Date().toISOString() } = {}) {
  const updatedAtUtc = parseStrictIsoTimestamp(now, 'now').toISOString();
  const targets = {};
  for (const target of REPLICATION_TARGETS) {
    targets[target] = createEmptyTargetRecord();
  }
  return {
    schemaVersion: STATUS_LEDGER_SCHEMA_VERSION,
    updatedAtUtc,
    targets,
  };
}

function validateByteString(val, label) {
  if (typeof val === 'bigint') {
    if (val < 0n) throw createCodedError('INVALID_STATUS_LEDGER', `${label} must be non-negative`);
    return val.toString();
  }
  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val) || val < 0) {
      throw createCodedError('INVALID_STATUS_LEDGER', `${label} must be a non-negative integer`);
    }
    return String(val);
  }
  if (typeof val === 'string' && NON_NEGATIVE_INT_STRING_RE.test(val)) {
    return val;
  }
  throw createCodedError('INVALID_STATUS_LEDGER', `${label} must be a canonical non-negative integer string`);
}

function validateStatusLedgerObject(ledger) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    throw createCodedError('INVALID_STATUS_LEDGER', 'status ledger must be a plain object');
  }
  if (ledger.schemaVersion !== STATUS_LEDGER_SCHEMA_VERSION) {
    throw createCodedError('INVALID_STATUS_LEDGER', `schemaVersion must be ${STATUS_LEDGER_SCHEMA_VERSION}`);
  }
  parseStrictIsoTimestamp(ledger.updatedAtUtc, 'updatedAtUtc');
  if (!ledger.targets || typeof ledger.targets !== 'object' || Array.isArray(ledger.targets)) {
    throw createCodedError('INVALID_STATUS_LEDGER', 'ledger.targets object is required');
  }
  for (const target of REPLICATION_TARGETS) {
    const rec = ledger.targets[target];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `missing target record "${target}"`);
    }
    if (rec.lastDeliveredSnapshotAt != null) {
      parseStrictIsoTimestamp(rec.lastDeliveredSnapshotAt, `${target}.lastDeliveredSnapshotAt`);
    }
    if (!REPLICATION_STATUS_VALUES.includes(rec.lastStatus)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid lastStatus for "${target}"`);
    }
    if (!BUDGET_GUARD_VALUES.includes(rec.budgetGuardStatus)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid budgetGuardStatus for "${target}"`);
    }
    if (typeof rec.verifiedReadData !== 'boolean') {
      throw createCodedError('INVALID_STATUS_LEDGER', `verifiedReadData must be boolean for "${target}"`);
    }
    if (rec.verifiedReadData && !rec.lastIntegrityCheckedAt && !rec.lastIndependentlyRestoredAt) {
      throw createCodedError(
        'INVALID_STATUS_LEDGER',
        `target "${target}" cannot set verifiedReadData=true without lastIntegrityCheckedAt or lastIndependentlyRestoredAt`
      );
    }
    if (rec.lastKnownGoodGenerationId !== undefined && rec.lastKnownGoodGenerationId !== null) {
      validateGenerationId(rec.lastKnownGoodGenerationId);
    }
    if (rec.currentHealth !== undefined && !REPLICATION_HEALTH_VALUES.includes(rec.currentHealth)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid currentHealth for "${target}"`);
    }
    validateByteString(rec.uploadBytes, `${target}.uploadBytes`);
    validateByteString(rec.downloadBytes, `${target}.downloadBytes`);
    if (!Number.isSafeInteger(rec.apiRequestsUsed) || rec.apiRequestsUsed < 0) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid apiRequestsUsed for "${target}"`);
    }
  }
  return ledger;
}

export function readStatusLedger(filePath) {
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return createEmptyStatusLedger();
    }
    throw createCodedError('UNREADABLE_STATUS_LEDGER', `cannot stat status ledger (${err?.code ?? 'ERR'})`, err);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCodedError('INVALID_STATUS_LEDGER', 'status ledger must be a regular non-symlink file');
  }
  if (stat.size > MAX_LEDGER_BYTES) {
    throw createCodedError('INVALID_STATUS_LEDGER', 'status ledger exceeds maximum allowed size');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw createCodedError('INVALID_STATUS_LEDGER', 'status ledger contains invalid JSON', err);
  }
  validateStatusLedgerObject(parsed);
  // Older ledgers only prove transport. Never synthesize a recovery point.
  for (const rec of Object.values(parsed.targets)) {
    if (rec.lastDeliveredSnapshotAt == null) {
      rec.lastDeliveredSnapshotAt = null;
      rec.ageHours = null;
      rec.stale = true;
      if (rec.currentHealth === 'HEALTHY') rec.currentHealth = 'DEGRADED';
    }
  }
  return parsed;
}

export function writeStatusLedgerAtomic(filePath, ledger) {
  validateStatusLedgerObject(ledger);
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const json = JSON.stringify(ledger, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > MAX_LEDGER_BYTES) {
    throw createCodedError('INVALID_STATUS_LEDGER', 'status ledger exceeds maximum allowed size');
  }
  const tmpPath = path.join(dir, `.replication-ledger.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, json, 'utf8');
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
  return resolved;
}

export function updateTargetStatus(ledger, target, patch = {}, { now = new Date().toISOString() } = {}) {
  assertValidTargetName(target);
  validateStatusLedgerObject(ledger);
  const nowIso = parseStrictIsoTimestamp(now, 'now').toISOString();

  // Clone every target strictly so updating one target (e.g., 'local') can NEVER mutate another.
  const nextTargets = {};
  for (const name of REPLICATION_TARGETS) {
    nextTargets[name] = { ...ledger.targets[name] };
  }
  const prev = nextTargets[target];
  const next = {
    lastKnownGoodGenerationId: null,
    currentHealth: 'NEVER_RUN',
    ...prev,
  };

  const timestampFields = [
    'lastAttemptedAt',
    'lastDeliveredAt',
    'lastDeliveredSnapshotAt',
    'lastIntegrityCheckedAt',
    'lastIndependentlyRestoredAt',
  ];
  for (const field of timestampFields) {
    if (Object.hasOwn(patch, field)) {
      next[field] = patch[field] === null
        ? null
        : parseStrictIsoTimestamp(patch[field], `${target}.${field}`).toISOString();
    }
  }
  if (Object.hasOwn(patch, 'lastGenerationId')) {
    next.lastGenerationId = patch.lastGenerationId === null
      ? null
      : validateGenerationId(patch.lastGenerationId);
  }
  if (Object.hasOwn(patch, 'lastKnownGoodGenerationId')) {
    next.lastKnownGoodGenerationId = patch.lastKnownGoodGenerationId === null
      ? null
      : validateGenerationId(patch.lastKnownGoodGenerationId);
  }
  if (Object.hasOwn(patch, 'lastBackupId')) {
    next.lastBackupId = patch.lastBackupId === null ? null : sanitizeBackupId(patch.lastBackupId);
  }
  if (Object.hasOwn(patch, 'lastStatus')) {
    if (!REPLICATION_STATUS_VALUES.includes(patch.lastStatus)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid lastStatus "${String(patch.lastStatus)}"`);
    }
    next.lastStatus = patch.lastStatus;
  }
  if (Object.hasOwn(patch, 'currentHealth')) {
    if (!REPLICATION_HEALTH_VALUES.includes(patch.currentHealth)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid currentHealth "${String(patch.currentHealth)}"`);
    }
    next.currentHealth = patch.currentHealth;
  }
  if (Object.hasOwn(patch, 'errorCode')) {
    next.errorCode = patch.errorCode === null ? null : sanitizeErrorCode(patch.errorCode);
  }
  if (Object.hasOwn(patch, 'verifiedReadData')) {
    if (typeof patch.verifiedReadData !== 'boolean') {
      throw createCodedError('INVALID_STATUS_LEDGER', 'verifiedReadData must be boolean');
    }
    next.verifiedReadData = patch.verifiedReadData;
  }
  if (Object.hasOwn(patch, 'uploadBytes')) {
    next.uploadBytes = validateByteString(patch.uploadBytes, `${target}.uploadBytes`);
  }
  if (Object.hasOwn(patch, 'downloadBytes')) {
    next.downloadBytes = validateByteString(patch.downloadBytes, `${target}.downloadBytes`);
  }
  if (Object.hasOwn(patch, 'apiRequestsUsed')) {
    if (!Number.isSafeInteger(patch.apiRequestsUsed) || patch.apiRequestsUsed < 0) {
      throw createCodedError('INVALID_STATUS_LEDGER', 'apiRequestsUsed must be a non-negative integer');
    }
    next.apiRequestsUsed = patch.apiRequestsUsed;
  }
  if (Object.hasOwn(patch, 'budgetGuardStatus')) {
    if (!BUDGET_GUARD_VALUES.includes(patch.budgetGuardStatus)) {
      throw createCodedError('INVALID_STATUS_LEDGER', `invalid budgetGuardStatus "${String(patch.budgetGuardStatus)}"`);
    }
    next.budgetGuardStatus = patch.budgetGuardStatus;
  }
  // R1-05 invariants:
  const isFailureOrBlockStatus = ['FAILED', 'BUDGET_BLOCKED', 'INTEGRITY_BLOCKED', 'DISABLED'].includes(next.lastStatus);
  const isIntegrityBlocked = next.lastStatus === 'INTEGRITY_BLOCKED' || next.currentHealth === 'INTEGRITY_BLOCKED';
  const prevKnownGood = prev.lastKnownGoodGenerationId ?? null;
  const isNewGeneration =
    Object.hasOwn(patch, 'lastGenerationId') &&
    patch.lastGenerationId !== null &&
    patch.lastGenerationId !== prev.lastGenerationId;
  const explicitlyReverifiedInPatch =
    patch.verifiedReadData === true &&
    Boolean(patch.lastIntegrityCheckedAt || patch.lastIndependentlyRestoredAt);

  // Preserve lastDeliveredAt and lastKnownGoodGenerationId across failures/blocks.
  if (isFailureOrBlockStatus || isIntegrityBlocked) {
    next.lastDeliveredAt = prev.lastDeliveredAt;
    next.lastDeliveredSnapshotAt = prev.lastDeliveredSnapshotAt ?? null;
    if (!Object.hasOwn(patch, 'lastKnownGoodGenerationId') || next.lastKnownGoodGenerationId === null) {
      next.lastKnownGoodGenerationId = prevKnownGood;
    }
  }

  // Prevent stale verification metadata from bleeding onto a new or damaged generation.
  if (isNewGeneration && !explicitlyReverifiedInPatch) {
    next.verifiedReadData = false;
    next.lastIntegrityCheckedAt = null;
  }

  // INTEGRITY_BLOCKED always forces verifiedReadData=false & lastIntegrityCheckedAt=null
  // while preserving lastKnownGoodGenerationId, lastDeliveredAt, and lastIndependentlyRestoredAt.
  if (isIntegrityBlocked) {
    next.verifiedReadData = false;
    next.lastIntegrityCheckedAt = null;
    next.currentHealth = 'INTEGRITY_BLOCKED';
    if (prevKnownGood !== null) {
      next.lastKnownGoodGenerationId = prevKnownGood;
    }
    if (prev.lastDeliveredAt !== null) {
      next.lastDeliveredAt = prev.lastDeliveredAt;
    }
    if (prev.lastIndependentlyRestoredAt !== null) {
      next.lastIndependentlyRestoredAt = prev.lastIndependentlyRestoredAt;
    }
  } else if (
    next.lastStatus === 'HEALTHY' &&
    Object.hasOwn(patch, 'lastDeliveredAt') &&
    patch.lastDeliveredAt !== null
  ) {
    next.lastKnownGoodGenerationId =
      patch.lastKnownGoodGenerationId ?? patch.lastGenerationId ?? prevKnownGood;
    if (!Object.hasOwn(patch, 'currentHealth')) {
      next.currentHealth = 'HEALTHY';
    }
  } else if (!Object.hasOwn(patch, 'currentHealth')) {
    if (Object.hasOwn(patch, 'lastStatus')) {
      if (patch.lastStatus === 'FAILED') next.currentHealth = 'FAILED';
      else if (patch.lastStatus === 'BUDGET_BLOCKED') next.currentHealth = 'BUDGET_BLOCKED';
      else if (patch.lastStatus === 'DISABLED') next.currentHealth = 'DISABLED';
      else if (patch.lastStatus === 'STALE') next.currentHealth = 'DEGRADED';
      else if (patch.lastStatus === 'HEALTHY') next.currentHealth = 'HEALTHY';
    }
  }

  // Keep both timestamps tied to the same successful delivery. Verification,
  // failed publications and retries without delivery evidence cannot refresh it.
  if (!Object.hasOwn(patch, 'lastDeliveredAt')) {
    next.lastDeliveredSnapshotAt = prev.lastDeliveredSnapshotAt ?? null;
  } else if (!isFailureOrBlockStatus && !isIntegrityBlocked &&
             (!next.lastDeliveredAt || !Object.hasOwn(patch, 'lastDeliveredSnapshotAt'))) {
    next.lastDeliveredSnapshotAt = null;
  }

  nextTargets[target] = next;
  const freshness = evaluateTargetFreshness({ ...ledger, targets: nextTargets }, target, { now: nowIso });
  next.ageHours = freshness.ageHours;
  next.deliveryAgeHours = freshness.deliveryAgeHours;
  next.stale = freshness.stale;
  if (next.stale && next.currentHealth === 'HEALTHY') next.currentHealth = 'DEGRADED';
  return validateStatusLedgerObject({
    schemaVersion: STATUS_LEDGER_SCHEMA_VERSION,
    updatedAtUtc: nowIso,
    targets: nextTargets,
  });
}

export function evaluateTargetFreshness(ledger, target, { now = new Date(), maxAgeHours = 24 } = {}) {
  assertValidTargetName(target);
  validateStatusLedgerObject(ledger);
  if (typeof maxAgeHours !== 'number' || !Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw createCodedError('INVALID_FRESHNESS_WINDOW', 'maxAgeHours must be a positive finite number');
  }
  const nowDate = parseStrictIsoTimestamp(now, 'now');
  const rec = ledger.targets[target];
  const delivered = rec.lastDeliveredAt
    ? parseStrictIsoTimestamp(rec.lastDeliveredAt, `${target}.lastDeliveredAt`) : null;
  const snapshot = delivered && rec.lastDeliveredSnapshotAt != null
    ? parseStrictIsoTimestamp(rec.lastDeliveredSnapshotAt, `${target}.lastDeliveredSnapshotAt`) : null;
  const age = (date) => date
    ? Number((Math.max(0, nowDate.getTime() - date.getTime()) / 3_600_000).toFixed(3)) : null;
  const skewLimit = 5 * 60_000;
  const clockSkewDetected = Boolean(
    (delivered && delivered.getTime() > nowDate.getTime() + skewLimit) ||
    (snapshot && snapshot.getTime() > Math.min(nowDate.getTime(), delivered.getTime()) + skewLimit)
  );
  const stale = !snapshot || clockSkewDetected || nowDate.getTime() - snapshot.getTime() > maxAgeHours * 3_600_000;
  return {
    target,
    lastDeliveredAt: delivered?.toISOString() ?? null,
    lastDeliveredSnapshotAt: snapshot?.toISOString() ?? null,
    deliveryAgeHours: age(delivered),
    ageHours: age(snapshot),
    maxAgeHours,
    stale,
    clockSkewDetected,
    verifiedReadData: rec.verifiedReadData,
    lastIndependentlyRestoredAt: rec.lastIndependentlyRestoredAt,
  };
}

export function assertNotRestoreMode(operation = 'replication', opts = {}) {
  let state;
  try {
    state = resolveEffectiveRestoreMode(opts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = /^([A-Z0-9_.-]+):/.exec(msg)?.[1] ?? 'RESTORE_MODE_CHECK_FAILED';
    throw createCodedError(code, msg, err);
  }
  if (state.effective) {
    throw createCodedError(
      'RESTORE_MODE_ACTIVE',
      `operation "${operation}" is blocked while RESTORE_MODE=true (source=${state.source})`
    );
  }
  return state;
}

const REPLICATION_SECRET_ENV_RE =
  /\b(OCI_SECRET_KEY|OCI_CUSTOMER_SECRET_KEY|OCI_ACCESS_KEY_ID|REPLICATION_MANIFEST_HMAC_KEY|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|GOOGLE_CLIENT_SECRET|GOOGLE_REFRESH_TOKEN|GOOGLE_ACCESS_TOKEN|CF_API_TOKEN|CLIENT_SECRET|REFRESH_TOKEN|ACCESS_TOKEN)\s*=\s*([^\s'"]+)/gi;
const OAUTH_QUERY_SECRET_RE =
  /([?&](?:code|access_token|refresh_token|client_secret|id_token|upload_id|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)([^&\s'"]+)/gi;
const FORM_SECRET_RE =
  /(\b(?:code|access_token|refresh_token|client_secret|id_token|chat_id)=)([^&\s'"]+)/gi;
const TELEGRAM_BOT_TOKEN_RE = /\bbot\d{6,15}:[A-Za-z0-9_-]{20,}/g;
const AUTH_SIG_HEADER_RE = /(Authorization\s*:\s*AWS4-HMAC-SHA256\s+)[^\r\n]+/gi;
const AUTH_BEARER_HEADER_RE = /(Authorization\s*:\s*Bearer\s+)[^\s\r\n'"]+/gi;
const GOOGLE_UPLOAD_SESSION_RE =
  /(https?:\/\/[^\s'"]*\/upload\/drive\/v3\/files\?)([^\s'"]+)/gi;
const JSON_SECRET_FIELD_RE =
  /("(?:access_token|refresh_token|client_secret|id_token|bot_token|telegram_bot_token|chat_id|telegram_chat_id|secretAccessKey|ociSecretKey|REPLICATION_MANIFEST_HMAC_KEY|code)"\s*:\s*)(?:"[^"]*"|-?\d+)/gi;

export function redactReplicationSecrets(text, extraSecrets = []) {
  let out = redactSecretsInText(text, extraSecrets);
  out = out.replace(AUTH_SIG_HEADER_RE, '$1[REDACTED]');
  out = out.replace(AUTH_BEARER_HEADER_RE, '$1[REDACTED]');
  out = out.replace(REPLICATION_SECRET_ENV_RE, '$1=[REDACTED]');
  out = out.replace(GOOGLE_UPLOAD_SESSION_RE, '$1[REDACTED_UPLOAD_SESSION]');
  out = out.replace(OAUTH_QUERY_SECRET_RE, '$1[REDACTED]');
  out = out.replace(FORM_SECRET_RE, '$1[REDACTED]');
  out = out.replace(TELEGRAM_BOT_TOKEN_RE, 'bot[REDACTED]');
  out = out.replace(JSON_SECRET_FIELD_RE, '$1"[REDACTED]"');
  for (const raw of extraSecrets) {
    if (typeof raw !== 'string') continue;
    const secret = raw.trim();
    if (secret.length < 4) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 4 && out.includes(encoded)) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}
