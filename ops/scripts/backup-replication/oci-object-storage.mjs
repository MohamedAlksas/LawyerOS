#!/usr/bin/env node
import {
  createCodedError,
  DEFAULT_GENERATION_LAYOUT,
  GENERATION_ID_RE,
  validateGenerationId,
} from './common.mjs';

export const OCI_DEFAULT_REGION = 'me-jeddah-1';
export const OCI_ALWAYS_FREE_STORAGE_BYTES = 20_000_000_000;
export const OCI_ALWAYS_FREE_API_REQUESTS_PER_MONTH = 50_000;
export const OCI_ALWAYS_FREE_EGRESS_BYTES_PER_MONTH = 10_000_000_000_000;
export const OCI_LOCK_DELAY_DAYS = 14;

const OCI_NAMESPACE_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const OCI_REGION_RE = /^[a-z]{2}-[a-z0-9-]+-\d+$/;
const OCI_BUCKET_RE = /^[a-zA-Z0-9._-]{1,256}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const FORBIDDEN_IDENTITY_ROLES = new Set([
  'admin',
  'administrator',
  'tenancy-admin',
  'instance-reservation',
  'reservation-automation',
  'root',
  'owner',
]);
const ALLOWED_IDENTITY_ROLES = new Set(['backup-writer', 'backup-reader']);

export function buildOciS3Endpoint({ namespace, region = OCI_DEFAULT_REGION } = {}) {
  if (typeof namespace !== 'string' || !OCI_NAMESPACE_RE.test(namespace.trim())) {
    throw createCodedError('OCI_INVALID_NAMESPACE', 'OCI Object Storage namespace is required and must be valid');
  }
  const cleanRegion = typeof region === 'string' && region.trim() ? region.trim().toLowerCase() : OCI_DEFAULT_REGION;
  if (!OCI_REGION_RE.test(cleanRegion)) {
    throw createCodedError('OCI_INVALID_REGION', `invalid OCI region identifier "${cleanRegion}"`);
  }
  return `https://${namespace.trim()}.compat.objectstorage.${cleanRegion}.oraclecloud.com`;
}

export function validateOciIdentityRole(role, expectedRole = null) {
  if (typeof role !== 'string' || !role.trim()) {
    throw createCodedError(
      'OCI_IDENTITY_SEPARATION_VIOLATION',
      'explicit OCI identityRole ("backup-writer" or "backup-reader") is required'
    );
  }
  const norm = role.trim().toLowerCase();
  if (FORBIDDEN_IDENTITY_ROLES.has(norm)) {
    throw createCodedError(
      'OCI_IDENTITY_SEPARATION_VIOLATION',
      `OCI identity role "${norm}" is forbidden for backup replication; never reuse admin or instance-reservation identities`
    );
  }
  if (!ALLOWED_IDENTITY_ROLES.has(norm)) {
    throw createCodedError(
      'OCI_IDENTITY_SEPARATION_VIOLATION',
      `OCI identity role "${norm}" is not allowed (must be "backup-writer" or "backup-reader")`
    );
  }
  if (expectedRole !== null && expectedRole !== undefined) {
    const exp = String(expectedRole).trim().toLowerCase();
    if (norm !== exp) {
      throw createCodedError(
        'OCI_IDENTITY_ROLE_MISMATCH',
        `expected OCI identityRole "${exp}", received "${norm}"`
      );
    }
  }
  return norm;
}

export function validateOciConfig(config = {}, { expectedRole = null } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw createCodedError('OCI_INVALID_CONFIG', 'OCI config must be a plain object');
  }
  const namespace = typeof config.namespace === 'string' ? config.namespace.trim() : '';
  if (!namespace || !OCI_NAMESPACE_RE.test(namespace)) {
    throw createCodedError('OCI_INVALID_NAMESPACE', 'OCI namespace is required');
  }
  const bucketName = typeof config.bucketName === 'string' ? config.bucketName.trim() : '';
  if (!bucketName || !OCI_BUCKET_RE.test(bucketName)) {
    throw createCodedError('OCI_INVALID_BUCKET', 'OCI bucketName is required and must be valid');
  }
  const region = typeof config.region === 'string' && config.region.trim()
    ? config.region.trim().toLowerCase()
    : OCI_DEFAULT_REGION;
  if (!OCI_REGION_RE.test(region)) {
    throw createCodedError('OCI_INVALID_REGION', `invalid OCI region "${region}"`);
  }

  const allowLoopbackEndpoint = config.allowLoopbackEndpoint === true;
  let endpoint;
  if (config.endpointOverride !== undefined && config.endpointOverride !== null && String(config.endpointOverride).trim() !== '') {
    let parsed;
    try {
      parsed = new URL(String(config.endpointOverride).trim());
    } catch (err) {
      throw createCodedError('OCI_INVALID_ENDPOINT', 'endpointOverride must be a valid URL', err);
    }
    if (
      !allowLoopbackEndpoint ||
      parsed.protocol !== 'http:' ||
      !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      throw createCodedError(
        'OCI_INVALID_ENDPOINT',
        'endpointOverride is only permitted for http loopback (127.0.0.1/localhost) when allowLoopbackEndpoint=true'
      );
    }
    endpoint = parsed.toString().replace(/\/+$/, '');
  } else {
    endpoint = buildOciS3Endpoint({ namespace, region });
  }

  let identityRole = null;
  if (expectedRole !== null || (config.identityRole !== undefined && config.identityRole !== null)) {
    identityRole = validateOciIdentityRole(config.identityRole, expectedRole);
  }

  return {
    namespace,
    bucketName,
    region,
    endpoint,
    allowLoopbackEndpoint,
    identityRole,
  };
}

export function validateOciRetentionStrategy(policy = {}) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw createCodedError('OCI_INVALID_RETENTION_POLICY', 'retention policy must be a plain object');
  }
  const rawPrefix = policy.prefix ?? policy.rulePrefix ?? null;
  if (
    policy.scope === 'prefix' ||
    (typeof rawPrefix === 'string' && rawPrefix.trim().length > 0)
  ) {
    throw createCodedError(
      'OCI_RETENTION_PREFIX_UNSUPPORTED',
      'OCI Object Storage Retention Rules are bucket-level ONLY and do not support prefix-scoped rules. Apply a bucket-level time-bound rule to the dedicated backup bucket.'
    );
  }

  const locked = Boolean(policy.locked);
  const ownerApproved = policy.ownerExplicitIrreversibleLockApproval === true;
  if (locked && !ownerApproved) {
    throw createCodedError(
      'OCI_IRREVERSIBLE_LOCK_REQUIRES_APPROVAL',
      'Locked OCI Retention Rules become irreversible after a 14-day delay and require ownerExplicitIrreversibleLockApproval=true. Keep locked=false during pilot testing.'
    );
  }

  const mode = policy.mode === 'indefinite' ? 'indefinite' : 'time-bound';
  const durationDays = mode === 'indefinite' ? null : Number(policy.durationDays ?? 14);
  if (mode === 'time-bound' && (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 36500)) {
    throw createCodedError('OCI_INVALID_RETENTION_POLICY', 'durationDays must be an integer between 1 and 36500 for time-bound rules');
  }

  const shortestPruneWindowDays = Number(policy.shortestPruneWindowDays ?? 14);
  const warnings = [
    `OCI Retention Rules enforce a mandatory ${OCI_LOCK_DELAY_DAYS}-day delay before a locked rule becomes irreversible; once locked, duration cannot be shortened and objects cannot be deleted early.`,
    'Bucket-level retention requires append-only replication (zero object overwrites) so writer jobs do not trigger HTTP 409 conflicts.',
  ];
  if (mode === 'indefinite' || (durationDays !== null && durationDays > shortestPruneWindowDays)) {
    warnings.push(
      `Bucket-level retention (${mode === 'indefinite' ? 'indefinite' : `${durationDays}d`}) exceeds the shortest restic prune window (${shortestPruneWindowDays}d). Pruned pack files remain retained until rule expiry and count against the 20 GB OCI Always Free storage ceiling.`
    );
  }

  return {
    ok: true,
    scope: 'bucket',
    mode,
    locked,
    durationDays,
    lockDelayDays: OCI_LOCK_DELAY_DAYS,
    appendOnlyCompatible: true,
    warnings,
  };
}

function validateSafeReplicaRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.length || relPath.includes('\0') || relPath.includes('\\')) {
    throw createCodedError('INVALID_REPLICA_PATH', `invalid relative path "${String(relPath)}"`);
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    throw createCodedError('INVALID_REPLICA_PATH', `absolute path rejected "${relPath}"`);
  }
  for (const part of relPath.split('/')) {
    if (!part || part === '.' || part === '..') {
      throw createCodedError('INVALID_REPLICA_PATH', `path traversal rejected "${relPath}"`);
    }
  }
  return relPath;
}

export function createOciReplicaAdapter(s3Client, {
  repoPrefix = DEFAULT_GENERATION_LAYOUT.repoPrefix,
  generationsPrefix = DEFAULT_GENERATION_LAYOUT.generationsPrefix,
} = {}) {
  if (!s3Client || typeof s3Client.listObjectsV2 !== 'function' || typeof s3Client.getObject !== 'function') {
    throw createCodedError('INVALID_S3_CLIENT', 's3Client must implement listObjectsV2() and getObject()');
  }
  const cleanGenPrefix = generationsPrefix.endsWith('/') ? generationsPrefix : `${generationsPrefix}/`;
  const cleanRepoPrefix = repoPrefix.endsWith('/') ? repoPrefix : `${repoPrefix}/`;
  const escapedGenPrefix = cleanGenPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const completeKeyRe = new RegExp(`^${escapedGenPrefix}(gen-\\d{8}T\\d{6}Z-[0-9a-f]{8})/COMPLETE\\.json$`);

  async function listAllKeys(prefix) {
    const keys = [];
    let continuationToken = null;
    do {
      const page = await s3Client.listObjectsV2({ prefix, continuationToken });
      for (const item of page.contents ?? []) {
        if (item?.key) keys.push(item.key);
      }
      continuationToken = page.isTruncated ? page.nextContinuationToken : null;
      if (page.isTruncated && !continuationToken) {
        throw createCodedError('OCI_LIST_PAGINATION_ERROR', 'truncated ListObjectsV2 response missing NextContinuationToken');
      }
    } while (continuationToken);
    return keys;
  }

  return {
    targetHint: 'oci_object_storage',
    repoPrefix: cleanRepoPrefix,
    generationsPrefix: cleanGenPrefix,

    async listCompletedGenerations() {
      const keys = await listAllKeys(cleanGenPrefix);
      const found = new Set();
      for (const key of keys) {
        const match = completeKeyRe.exec(key);
        if (match && GENERATION_ID_RE.test(match[1])) found.add(match[1]);
      }
      return Array.from(found).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },

    async listGenerationEntries(generationId) {
      validateGenerationId(generationId);
      const prefix = `${cleanGenPrefix}${generationId}/`;
      const keys = await listAllKeys(prefix);
      return keys
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
        .filter((name) => name.length > 0 && !name.includes('/'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },

    async fetchObject(relPath) {
      const safePath = validateSafeReplicaRelPath(relPath);
      const res = await s3Client.getObject(safePath);
      return res.body;
    },
  };
}
