// LawOffice OS T20 — Cloud-side OCI Object Storage (me-jeddah-1) -> Private Google Drive copier.
// Pure Web Standard ESM (zero node:* imports). Disabled by default; no public HTTP routes.

const DEFAULT_REGION = 'me-jeddah-1';
const DEFAULT_MAX_SUBREQUESTS = 36;
const HARD_MAX_SUBREQUESTS = 48;
const DEFAULT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const GENERATION_ID_RE = /^gen-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const DRIVE_FOLDER_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

const FORBIDDEN_ENV_SECRETS = [
  'RESTIC_PASSWORD',
  'KEY_ESCROW_PASSPHRASE',
  'PARTY_IDENTITY_ENCRYPTION_KEY',
  'BETTER_AUTH_SECRET',
];

const encoder = new TextEncoder();

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function sha256BytesHex(data) {
  const buf = typeof data === 'string'
    ? encoder.encode(data)
    : data instanceof Uint8Array
      ? data
      : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return toHex(new Uint8Array(digest));
}

async function hmacSha256Bytes(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    typeof keyBytes === 'string' ? encoder.encode(keyBytes) : keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(sig);
}

function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeCanonicalPath(pathname) {
  if (!pathname || pathname === '/') return '/';
  return pathname.split('/').map((s) => rfc3986Encode(s)).join('/');
}

function buildCanonicalQueryString(searchParams) {
  const pairs = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function formatAmzDate(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput ?? Date.now());
  const amzDate = d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

export async function signOciS3V4WebCrypto({
  method,
  url,
  region = DEFAULT_REGION,
  service = 's3',
  accessKeyId,
  secretAccessKey,
  headers = {},
  payloadHash = EMPTY_SHA256,
  amzDate = null,
}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    throw new Error('OCI_WORKER_READ_ONLY_VIOLATION: worker S3 signer only allows GET and HEAD');
  }
  const parsedUrl = url instanceof URL ? new URL(url.toString()) : new URL(String(url));
  const formatted = typeof amzDate === 'string' && /^\d{8}T\d{6}Z$/.test(amzDate)
    ? { amzDate, dateStamp: amzDate.slice(0, 8) }
    : formatAmzDate(amzDate);

  const normHeaders = new Map();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (v === undefined || v === null) continue;
    normHeaders.set(k.toLowerCase().trim(), String(v).trim().replace(/\s+/g, ' '));
  }
  normHeaders.set('host', parsedUrl.host);
  normHeaders.set('x-amz-date', formatted.amzDate);
  normHeaders.set('x-amz-content-sha256', payloadHash);

  const sortedNames = Array.from(normHeaders.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = sortedNames.map((n) => `${n}:${normHeaders.get(n)}\n`).join('');
  const signedHeaders = sortedNames.join(';');
  const canonicalRequest = [
    upperMethod,
    encodeCanonicalPath(parsedUrl.pathname),
    buildCanonicalQueryString(parsedUrl.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${formatted.dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    formatted.amzDate,
    scope,
    await sha256BytesHex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacSha256Bytes(`AWS4${secretAccessKey}`, formatted.dateStamp);
  const kRegion = await hmacSha256Bytes(kDate, region);
  const kService = await hmacSha256Bytes(kRegion, service);
  const kSigning = await hmacSha256Bytes(kService, 'aws4_request');
  const signature = toHex(await hmacSha256Bytes(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  normHeaders.set('authorization', authorization);
  const outHeaders = {};
  for (const [k, v] of normHeaders.entries()) outHeaders[k] = v;
  return { url: parsedUrl.toString(), method: upperMethod, headers: outHeaders, scope };
}

function isTruthyRestoreMode(val) {
  if (val === undefined || val === null) return false;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  return s !== '' && s !== 'false' && s !== '0' && s !== 'no' && s !== 'off';
}

function decodeXmlEntities(raw) {
  return String(raw).replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    return "'";
  });
}

function extractXmlTag(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? decodeXmlEntities(m[1].trim()) : null;
}

function parseListV2Xml(xml) {
  const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken') || null;
  const contents = [];
  const re = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const key = extractXmlTag(m[1], 'Key');
    const size = Number(extractXmlTag(m[1], 'Size') ?? 0);
    if (key) contents.push({ key, sizeBytes: Number.isSafeInteger(size) ? size : 0 });
  }
  return { isTruncated, nextContinuationToken, contents };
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
    objects: (manifest.objects ?? []).map((o) => ({
      path: o.path,
      category: o.category,
      immutable: o.immutable,
      sizeBytes: o.sizeBytes,
      sha256: o.sha256,
    })),
  });
}

async function verifyManifestAndMarker(manifest, marker, { hmacKey, requireHmac }) {
  if (!manifest || manifest.schemaVersion !== 1 || !GENERATION_ID_RE.test(manifest.generationId || '')) {
    throw Object.assign(new Error('INVALID_GENERATION_MANIFEST'), { code: 'INVALID_GENERATION_MANIFEST' });
  }
  const computedSha = await sha256BytesHex(canonicalManifestBody(manifest));
  if (computedSha !== manifest.manifestSha256) {
    throw Object.assign(new Error('MANIFEST_SHA256_MISMATCH'), { code: 'MANIFEST_SHA256_MISMATCH' });
  }
  if (
    !marker ||
    marker.schemaVersion !== 1 ||
    marker.generationId !== manifest.generationId ||
    marker.manifestSha256 !== manifest.manifestSha256 ||
    marker.objectCount !== manifest.objectCount ||
    marker.totalBytes !== manifest.totalBytes
  ) {
    throw Object.assign(new Error('COMPLETION_MARKER_MISMATCH'), { code: 'COMPLETION_MARKER_MISMATCH' });
  }
  const hasHmac = typeof marker.manifestHmacSha256 === 'string' && HEX_64_RE.test(marker.manifestHmacSha256);
  const hasKey = typeof hmacKey === 'string' && hmacKey.trim().length >= 16;
  if (requireHmac && (!hasHmac || !hasKey)) {
    throw Object.assign(new Error('COMPLETION_MARKER_HMAC_REQUIRED'), { code: 'COMPLETION_MARKER_HMAC_REQUIRED' });
  }
  if (hasHmac && hasKey) {
    const expected = await hmacSha256Bytes(hmacKey, `lawoffice-backup-complete:v1:${manifest.generationId}:${manifest.manifestSha256}`);
    const actual = fromHex(marker.manifestHmacSha256);
    if (expected.length !== actual.length) {
      throw Object.assign(new Error('COMPLETION_MARKER_HMAC_INVALID'), { code: 'COMPLETION_MARKER_HMAC_INVALID' });
    }
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) diff |= expected[i] ^ actual[i];
    if (diff !== 0) {
      throw Object.assign(new Error('COMPLETION_MARKER_HMAC_INVALID'), { code: 'COMPLETION_MARKER_HMAC_INVALID' });
    }
  }
}

function parseResumeRangeOffset(rangeHeader) {
  if (!rangeHeader) return 0;
  const m = /^bytes=0-(\d+)$/i.exec(rangeHeader.trim());
  return m ? Number(m[1]) + 1 : 0;
}

function isAllowedEndpoint(urlStr, allowLoopback) {
  let u;
  try { u = new URL(urlStr); } catch { return false; }
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && allowLoopback && LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
}

const DEFAULT_IDLE_RECHECK_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_COOLDOWN_BASE_MS = 15 * 60 * 1000;
const DEFAULT_COOLDOWN_MAX_MS = 60 * 60 * 1000;
const DEFAULT_MAX_RETRY_CYCLES = 3;
const DEFAULT_DRIVE_LIST_PAGE_SIZE = 200;
const MAX_FAILED_GEN_HISTORY = 20;

function escapeDriveQueryValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function generateLeaseToken() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

function cloneJson(val) {
  return val === null || val === undefined ? null : JSON.parse(JSON.stringify(val));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// SQLite-backed Durable Object providing strongly consistent single-writer lease fencing
// and checkpoint persistence (replaces eventually consistent KV coordination).
export class BackupSyncCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx?.storage?.sql;
    if (!this.sql) {
      throw new Error('COORDINATOR_SQLITE_REQUIRED: ctx.storage.sql is required for BackupSyncCoordinator');
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sync_coordinator_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        lease_owner TEXT,
        lease_token TEXT,
        fencing_epoch INTEGER NOT NULL DEFAULT 0,
        lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
        checkpoint_json TEXT
      );
      INSERT OR IGNORE INTO sync_coordinator_state (id, fencing_epoch, lease_expires_at_ms) VALUES (1, 0, 0);
    `);
  }

  _readRow() {
    const rows = this.sql.exec('SELECT lease_owner, lease_token, fencing_epoch, lease_expires_at_ms, checkpoint_json FROM sync_coordinator_state WHERE id = 1').toArray();
    const r = rows[0] ?? { lease_owner: null, lease_token: null, fencing_epoch: 0, lease_expires_at_ms: 0, checkpoint_json: null };
    return {
      leaseOwner: r.lease_owner ?? null,
      leaseToken: r.lease_token ?? null,
      fencingEpoch: Number(r.fencing_epoch ?? 0),
      leaseExpiresAtMs: Number(r.lease_expires_at_ms ?? 0),
      checkpoint: r.checkpoint_json ? JSON.parse(String(r.checkpoint_json)) : null,
    };
  }

  acquire({ ownerId = 'worker', nowMs = Date.now(), ttlMs = DEFAULT_LEASE_TTL_MS } = {}) {
    const row = this._readRow();
    if (row.leaseToken && row.leaseExpiresAtMs > nowMs) {
      return {
        ok: false,
        errorCode: 'SYNC_LEASE_ACTIVE',
        fencingEpoch: row.fencingEpoch,
        leaseExpiresAtMs: row.leaseExpiresAtMs,
        checkpoint: cloneJson(row.checkpoint),
      };
    }
    const nextEpoch = row.fencingEpoch + 1;
    const leaseToken = generateLeaseToken();
    const leaseExpiresAtMs = nowMs + Math.max(1000, Number(ttlMs || DEFAULT_LEASE_TTL_MS));
    this.sql.exec(
      'UPDATE sync_coordinator_state SET lease_owner = ?, lease_token = ?, fencing_epoch = ?, lease_expires_at_ms = ? WHERE id = 1',
      String(ownerId),
      leaseToken,
      nextEpoch,
      leaseExpiresAtMs
    );
    return {
      ok: true,
      leaseToken,
      fencingEpoch: nextEpoch,
      leaseExpiresAtMs,
      checkpoint: cloneJson(row.checkpoint),
    };
  }

  assertLease({ leaseToken, fencingEpoch, nowMs = Date.now() } = {}) {
    const row = this._readRow();
    if (
      !row.leaseToken ||
      row.leaseToken !== leaseToken ||
      row.fencingEpoch !== Number(fencingEpoch) ||
      row.leaseExpiresAtMs <= nowMs
    ) {
      return { ok: false, errorCode: 'STALE_LEASE_OWNER', fencingEpoch: row.fencingEpoch };
    }
    return { ok: true, fencingEpoch: row.fencingEpoch, leaseExpiresAtMs: row.leaseExpiresAtMs };
  }

  saveCheckpoint({ leaseToken, fencingEpoch, nowMs = Date.now(), checkpoint } = {}) {
    const check = this.assertLease({ leaseToken, fencingEpoch, nowMs });
    if (!check.ok) return check;
    this.sql.exec(
      'UPDATE sync_coordinator_state SET checkpoint_json = ? WHERE id = 1',
      JSON.stringify(checkpoint ?? null)
    );
    return { ok: true, fencingEpoch: check.fencingEpoch };
  }

  releaseLease({ leaseToken, fencingEpoch } = {}) {
    const row = this._readRow();
    if (row.leaseToken !== leaseToken || row.fencingEpoch !== Number(fencingEpoch)) {
      return { ok: false, errorCode: 'STALE_LEASE_OWNER', fencingEpoch: row.fencingEpoch };
    }
    this.sql.exec(
      'UPDATE sync_coordinator_state SET lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = 0 WHERE id = 1'
    );
    return { ok: true, fencingEpoch: row.fencingEpoch };
  }

  inspect({ nowMs = Date.now() } = {}) {
    const row = this._readRow();
    return {
      leaseOwner: row.leaseOwner,
      hasActiveLease: Boolean(row.leaseToken && row.leaseExpiresAtMs > nowMs),
      fencingEpoch: row.fencingEpoch,
      leaseExpiresAtMs: row.leaseExpiresAtMs,
      checkpoint: cloneJson(row.checkpoint),
    };
  }

  async fetch(request) {
    const u = new URL(request.url);
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
    if (u.pathname === '/acquire') {
      const res = this.acquire(body);
      return jsonResponse(res, res.ok ? 200 : 409);
    }
    if (u.pathname === '/assert') {
      const res = this.assertLease(body);
      return jsonResponse(res, res.ok ? 200 : 409);
    }
    if (u.pathname === '/checkpoint') {
      const res = this.saveCheckpoint(body);
      return jsonResponse(res, res.ok ? 200 : 409);
    }
    if (u.pathname === '/release') {
      const res = this.releaseLease(body);
      return jsonResponse(res, res.ok ? 200 : 409);
    }
    if (u.pathname === '/inspect') {
      return jsonResponse(this.inspect(body), 200);
    }
    return jsonResponse({ error: 'NOT_FOUND' }, 404);
  }
}

export function createInMemorySyncCoordinator({ initialCheckpoint = null, nowFn = () => Date.now() } = {}) {
  const state = {
    leaseOwner: null,
    leaseToken: null,
    fencingEpoch: 0,
    leaseExpiresAtMs: 0,
    checkpoint: cloneJson(initialCheckpoint),
  };

  const api = {
    async acquire({ ownerId = 'worker', nowMs = nowFn(), ttlMs = DEFAULT_LEASE_TTL_MS } = {}) {
      if (state.leaseToken && state.leaseExpiresAtMs > nowMs) {
        return {
          ok: false,
          errorCode: 'SYNC_LEASE_ACTIVE',
          fencingEpoch: state.fencingEpoch,
          leaseExpiresAtMs: state.leaseExpiresAtMs,
          checkpoint: cloneJson(state.checkpoint),
        };
      }
      state.fencingEpoch += 1;
      state.leaseOwner = String(ownerId);
      state.leaseToken = generateLeaseToken();
      state.leaseExpiresAtMs = nowMs + Math.max(1000, Number(ttlMs || DEFAULT_LEASE_TTL_MS));
      return {
        ok: true,
        leaseToken: state.leaseToken,
        fencingEpoch: state.fencingEpoch,
        leaseExpiresAtMs: state.leaseExpiresAtMs,
        checkpoint: cloneJson(state.checkpoint),
      };
    },
    async assertLease({ leaseToken, fencingEpoch, nowMs = nowFn() } = {}) {
      if (
        !state.leaseToken ||
        state.leaseToken !== leaseToken ||
        state.fencingEpoch !== Number(fencingEpoch) ||
        state.leaseExpiresAtMs <= nowMs
      ) {
        return { ok: false, errorCode: 'STALE_LEASE_OWNER', fencingEpoch: state.fencingEpoch };
      }
      return { ok: true, fencingEpoch: state.fencingEpoch, leaseExpiresAtMs: state.leaseExpiresAtMs };
    },
    async saveCheckpoint({ leaseToken, fencingEpoch, nowMs = nowFn(), checkpoint } = {}) {
      const check = await api.assertLease({ leaseToken, fencingEpoch, nowMs });
      if (!check.ok) return check;
      state.checkpoint = cloneJson(checkpoint);
      return { ok: true, fencingEpoch: state.fencingEpoch };
    },
    async releaseLease({ leaseToken, fencingEpoch } = {}) {
      if (state.leaseToken !== leaseToken || state.fencingEpoch !== Number(fencingEpoch)) {
        return { ok: false, errorCode: 'STALE_LEASE_OWNER', fencingEpoch: state.fencingEpoch };
      }
      state.leaseOwner = null;
      state.leaseToken = null;
      state.leaseExpiresAtMs = 0;
      return { ok: true, fencingEpoch: state.fencingEpoch };
    },
    async inspect({ nowMs = nowFn() } = {}) {
      return {
        leaseOwner: state.leaseOwner,
        hasActiveLease: Boolean(state.leaseToken && state.leaseExpiresAtMs > nowMs),
        fencingEpoch: state.fencingEpoch,
        leaseExpiresAtMs: state.leaseExpiresAtMs,
        checkpoint: cloneJson(state.checkpoint),
      };
    },
    getState() {
      return {
        leaseOwner: state.leaseOwner,
        hasActiveLease: Boolean(state.leaseToken && state.leaseExpiresAtMs > nowFn()),
        fencingEpoch: state.fencingEpoch,
        leaseExpiresAtMs: state.leaseExpiresAtMs,
        checkpoint: cloneJson(state.checkpoint),
      };
    },
    setCheckpointForTest(cp) {
      state.checkpoint = cloneJson(cp);
    },
    async fetch(request) {
      const u = new URL(request.url);
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      if (u.pathname === '/acquire') { const r = await api.acquire(body); return jsonResponse(r, r.ok ? 200 : 409); }
      if (u.pathname === '/assert') { const r = await api.assertLease(body); return jsonResponse(r, r.ok ? 200 : 409); }
      if (u.pathname === '/checkpoint') { const r = await api.saveCheckpoint(body); return jsonResponse(r, r.ok ? 200 : 409); }
      if (u.pathname === '/release') { const r = await api.releaseLease(body); return jsonResponse(r, r.ok ? 200 : 409); }
      if (u.pathname === '/inspect') return jsonResponse(await api.inspect(body), 200);
      return jsonResponse({ error: 'NOT_FOUND' }, 404);
    },
  };
  return api;
}

function wrapDurableObjectNamespace(ns, name = 'global-sync') {
  const stub = ns.get(ns.idFromName(name));
  const post = async (pathname, payload) => {
    const res = await stub.fetch(`https://coordinator${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    });
    return res.json();
  };
  return {
    acquire: (p) => post('/acquire', p),
    assertLease: (p) => post('/assert', p),
    saveCheckpoint: (p) => post('/checkpoint', p),
    releaseLease: (p) => post('/release', p),
    inspect: (p) => post('/inspect', p),
  };
}

function validateDriveObjectStrict(f, { rootFolderId, repoPath, expectedSize, expectedSha256, isMetadata = false }) {
  const conflictCode = isMetadata ? 'DRIVE_METADATA_CONFLICT' : 'DRIVE_IMMUTABLE_CONFLICT';
  if (!f || f.trashed === true) throw Object.assign(new Error(conflictCode), { code: conflictCode });
  if (!Array.isArray(f.parents) || !f.parents.includes(rootFolderId)) throw Object.assign(new Error(conflictCode), { code: conflictCode });
  if (f.appProperties?.diwanRepoPath !== repoPath) throw Object.assign(new Error(conflictCode), { code: conflictCode });
  const actualSize = Number(f.size);
  if (!Number.isFinite(actualSize) || actualSize !== expectedSize) throw Object.assign(new Error(conflictCode), { code: conflictCode });
  const sha = typeof f.sha256Checksum === 'string' ? f.sha256Checksum.trim().toLowerCase() : '';
  if (!HEX_64_RE.test(sha)) throw Object.assign(new Error('DRIVE_CHECKSUM_UNAVAILABLE'), { code: 'DRIVE_CHECKSUM_UNAVAILABLE' });
  if (sha !== expectedSha256) throw Object.assign(new Error(conflictCode), { code: conflictCode });
  if (f.appProperties?.diwanSha256 !== undefined) {
    const propSha = String(f.appProperties.diwanSha256).trim().toLowerCase();
    if (!HEX_64_RE.test(propSha) || propSha !== expectedSha256) throw Object.assign(new Error(conflictCode), { code: conflictCode });
  }
  return f;
}

function defaultCheckpointForNewGen(generationId, nowMs) {
  return {
    status: 'IN_PROGRESS',
    phase: 'COPYING',
    generationId,
    pendingGenerationId: null,
    completedKeys: [],
    verifiedPaths: [],
    verifyPageToken: null,
    verifySeenTokens: [],
    verifyStartedAtMs: null,
    verifyMode: null,
    repairPaths: [],
    activeUpload: null,
    metadataUploaded: false,
    progressTicks: 0,
    consecutiveFailures: 0,
    totalFailures: 0,
    generationAttempts: 0,
    retryCycleCount: 0,
    cooldownUntilMs: null,
    lastAlertAtMs: 0,
    lastOciCheckAtMs: nowMs,
    lastVerifiedAtUtc: null,
    lastVerifiedAtMs: null,
    lastKnownGoodGenerationId: null,
    health: 'DEGRADED',
    failedGenerations: [],
  };
}

function recordFailedGeneration(cp, genId, errorCode, nowMs) {
  const list = Array.isArray(cp.failedGenerations) ? [...cp.failedGenerations] : [];
  list.push({ generationId: genId, errorCode: String(errorCode || 'UNKNOWN'), failedAtUtc: new Date(nowMs).toISOString() });
  return list.slice(-MAX_FAILED_GEN_HISTORY);
}

export async function runOciToDriveSync(env = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const randomFn = deps.randomFn ?? Math.random;
  const alertSender = deps.alertSender ?? null;

  let subrequestsUsed = 0;
  let ociApiRequestsUsed = 0;
  let driveApiRequestsUsed = 0;
  let oauthRequestsUsed = 0;
  let driveCreateRequests = 0;
  let ociBytesRead = 0;
  let driveBytesUploaded = 0;
  let uploadedObjects = 0;
  let uploadedMetadataObjects = 0;
  let repairedObjects = 0;
  let skippedObjects = 0;
  let skippedMetadataObjects = 0;
  let fencingEpoch = 0;
  let checkpoint = null;
  let madeProgress = false;

  const makeResult = (status, extra = {}) => ({
    status,
    generationId: extra.generationId ?? checkpoint?.generationId ?? null,
    errorCode: extra.errorCode ?? null,
    subrequestsUsed,
    ociApiRequestsUsed,
    driveApiRequestsUsed,
    oauthRequestsUsed,
    driveCreateRequests,
    ociBytesRead,
    driveBytesUploaded,
    uploadedObjects,
    uploadedMetadataObjects,
    repairedObjects,
    skippedObjects,
    skippedMetadataObjects,
    replayNoop: uploadedObjects === 0 && uploadedMetadataObjects === 0,
    pendingGenerationId: extra.pendingGenerationId ?? checkpoint?.pendingGenerationId ?? null,
    fencingEpoch,
    driveVerified: extra.driveVerified ?? false,
    independentRestoreVerified: false,
    lastVerifiedAtUtc: extra.lastVerifiedAtUtc ?? checkpoint?.lastVerifiedAtUtc ?? null,
    lastKnownGoodGenerationId: extra.lastKnownGoodGenerationId ?? checkpoint?.lastKnownGoodGenerationId ?? null,
    health: extra.health ?? checkpoint?.health ?? (status === 'COMPLETE' || status === 'NOOP_IDLE' ? 'HEALTHY' : 'DEGRADED'),
    progressTicks: checkpoint?.progressTicks ?? 0,
    consecutiveFailures: checkpoint?.consecutiveFailures ?? 0,
    retryCycleCount: checkpoint?.retryCycleCount ?? 0,
    cooldownUntilMs: checkpoint?.cooldownUntilMs ?? null,
  });

  if (String(env.WORKER_SYNC_ENABLED ?? 'false').trim().toLowerCase() !== 'true') {
    return makeResult('BLOCKED', { errorCode: 'WORKER_SYNC_DISABLED', health: 'DISABLED' });
  }
  for (const key of FORBIDDEN_ENV_SECRETS) {
    if (typeof env[key] === 'string' && env[key].trim().length > 0) {
      return makeResult('BLOCKED', { errorCode: 'FORBIDDEN_DECRYPTION_SECRET_IN_WORKER', health: 'FAILED' });
    }
  }
  if (isTruthyRestoreMode(env.RESTORE_MODE)) {
    return makeResult('BLOCKED', { errorCode: 'RESTORE_MODE_ACTIVE', health: 'DEGRADED' });
  }
  const rootFolderId = String(env.DRIVE_ROOT_FOLDER_ID || '').trim();
  if (!DRIVE_FOLDER_ID_RE.test(rootFolderId)) {
    return makeResult('BLOCKED', { errorCode: 'INVALID_DRIVE_ROOT_FOLDER_ID', health: 'FAILED' });
  }

  const allowLoopback = String(env.ALLOW_LOOPBACK_ENDPOINTS || '').toLowerCase() === 'true';
  const region = String(env.OCI_REGION || DEFAULT_REGION).trim().toLowerCase();
  const namespace = String(env.OCI_NAMESPACE || '').trim();
  const bucket = String(env.OCI_BUCKET_NAME || '').trim();
  const ociAccessKeyId = String(env.OCI_ACCESS_KEY_ID || '').trim();
  const ociSecretKey = String(env.OCI_SECRET_KEY || '').trim();
  const ociBase = env.OCI_ENDPOINT_OVERRIDE
    ? String(env.OCI_ENDPOINT_OVERRIDE).trim().replace(/\/+$/, '')
    : `https://${namespace}.compat.objectstorage.${region}.oraclecloud.com`;

  if (!bucket || !ociAccessKeyId || !ociSecretKey || !isAllowedEndpoint(ociBase, allowLoopback)) {
    return makeResult('BLOCKED', { errorCode: 'INVALID_OCI_WORKER_CONFIG', health: 'FAILED' });
  }

  const googleTokenEndpoint = String(env.GOOGLE_TOKEN_ENDPOINT || 'https://oauth2.googleapis.com/token').trim();
  const driveApiBase = String(env.GOOGLE_DRIVE_API_BASE_URL || 'https://www.googleapis.com/drive/v3').trim().replace(/\/+$/, '');
  const driveUploadBase = String(env.GOOGLE_DRIVE_UPLOAD_BASE_URL || 'https://www.googleapis.com/upload/drive/v3').trim().replace(/\/+$/, '');
  if (
    !isAllowedEndpoint(googleTokenEndpoint, allowLoopback) ||
    !isAllowedEndpoint(driveApiBase, allowLoopback) ||
    !isAllowedEndpoint(driveUploadBase, allowLoopback)
  ) {
    return makeResult('BLOCKED', { errorCode: 'INSECURE_GOOGLE_ENDPOINT', health: 'FAILED' });
  }

  const coordinator = deps.coordinator
    ?? (env.SYNC_COORDINATOR ? wrapDurableObjectNamespace(env.SYNC_COORDINATOR) : null);
  if (!coordinator || typeof coordinator.acquire !== 'function' || typeof coordinator.saveCheckpoint !== 'function') {
    return makeResult('BLOCKED', { errorCode: 'MISSING_SYNC_COORDINATOR', health: 'FAILED' });
  }

  const maxSubrequests = Math.min(HARD_MAX_SUBREQUESTS, Math.max(4, Number(env.MAX_SUBREQUESTS_PER_RUN || DEFAULT_MAX_SUBREQUESTS)));
  const chunkSizeBytes = Math.max(256 * 1024, Number(env.CHUNK_SIZE_BYTES || DEFAULT_CHUNK_SIZE_BYTES));
  const maxRetries = Math.max(0, Math.min(5, Number(env.MAX_RETRIES ?? DEFAULT_MAX_RETRIES)));
  const driftCheckIntervalMs = Math.max(0, Number(env.DRIFT_CHECK_INTERVAL_MS ?? env.IDLE_RECHECK_INTERVAL_MS ?? DEFAULT_IDLE_RECHECK_MS));
  const maxConsecutiveFailures = Math.max(1, Number(env.MAX_CONSECUTIVE_FAILURES ?? DEFAULT_MAX_CONSECUTIVE_FAILURES));
  const cooldownBaseMs = Math.max(1000, Number(env.FAILURE_COOLDOWN_BASE_MS ?? DEFAULT_COOLDOWN_BASE_MS));
  const cooldownMaxMs = Math.max(cooldownBaseMs, Number(env.FAILURE_COOLDOWN_MAX_MS ?? DEFAULT_COOLDOWN_MAX_MS));
  const maxRetryCycles = Math.max(0, Number(env.MAX_RETRY_CYCLES ?? DEFAULT_MAX_RETRY_CYCLES));
  const maxGenerationAttempts = Math.max(1, Number(env.MAX_GENERATION_ATTEMPTS ?? 50));
  const driveListPageSize = Math.min(1000, Math.max(1, Number(env.DRIVE_LIST_PAGE_SIZE ?? DEFAULT_DRIVE_LIST_PAGE_SIZE)));
  const requireHmac = String(env.REQUIRE_MANIFEST_HMAC || '').toLowerCase() === 'true';
  const hmacKey = env.REPLICATION_MANIFEST_HMAC_KEY || null;

  const inspected = await coordinator.inspect({ nowMs: nowFn() });
  checkpoint = inspected?.checkpoint ?? null;
  if (
    checkpoint?.status === 'COMPLETE' &&
    checkpoint?.phase !== 'VERIFYING' &&
    checkpoint?.phase !== 'COPYING' &&
    !checkpoint?.pendingGenerationId &&
    typeof checkpoint?.lastVerifiedAtMs === 'number' &&
    driftCheckIntervalMs > 0 &&
    (nowFn() - checkpoint.lastVerifiedAtMs) < driftCheckIntervalMs
  ) {
    fencingEpoch = inspected.fencingEpoch ?? 0;
    return makeResult('NOOP_IDLE', { generationId: checkpoint.generationId, driveVerified: false });
  }

  const acq = await coordinator.acquire({ ownerId: `worker-${nowFn()}`, nowMs: nowFn(), ttlMs: DEFAULT_LEASE_TTL_MS });
  if (!acq.ok) {
    fencingEpoch = acq.fencingEpoch ?? 0;
    checkpoint = acq.checkpoint ?? checkpoint;
    return makeResult('BLOCKED', { errorCode: acq.errorCode || 'SYNC_LEASE_ACTIVE' });
  }
  const leaseToken = acq.leaseToken;
  fencingEpoch = acq.fencingEpoch;
  checkpoint = acq.checkpoint ?? null;

  const assertLeaseOrAbort = async () => {
    const chk = await coordinator.assertLease({ leaseToken, fencingEpoch, nowMs: nowFn() });
    if (!chk.ok) throw Object.assign(new Error('STALE_LEASE_OWNER'), { code: 'STALE_LEASE_OWNER' });
  };
  const saveCheckpoint = async (cp) => {
    const res = await coordinator.saveCheckpoint({ leaseToken, fencingEpoch, nowMs: nowFn(), checkpoint: cp });
    if (!res.ok) throw Object.assign(new Error('STALE_LEASE_OWNER'), { code: 'STALE_LEASE_OWNER' });
    checkpoint = cp;
  };
  const hasBudget = (needed = 1) => (subrequestsUsed + needed) <= maxSubrequests;

  async function countedFetch(url, init, { kind = 'other' } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (attempt > 0) await sleepFn(Math.min(1000, 50 * (2 ** (attempt - 1)) + Math.floor(randomFn() * 25)));
      if (!hasBudget(1)) throw Object.assign(new Error('SUBREQUEST_BUDGET_REACHED'), { code: 'SUBREQUEST_BUDGET_REACHED' });
      subrequestsUsed += 1;
      if (kind === 'oci') ociApiRequestsUsed += 1;
      else if (kind === 'drive') driveApiRequestsUsed += 1;
      else if (kind === 'oauth') oauthRequestsUsed += 1;
      let res;
      if (kind === 'drive' && ['POST', 'PUT', 'DELETE'].includes(init.method)) await assertLeaseOrAbort();
      try { res = await fetchImpl(url, init); } catch (err) {
        lastErr = Object.assign(new Error('NETWORK_ERROR'), { code: 'NETWORK_ERROR', cause: err });
        if (attempt < maxRetries) continue;
        throw lastErr;
      }
      if ((res.status === 429 || (res.status >= 500 && res.status <= 504)) && attempt < maxRetries) continue;
      return res;
    }
    throw lastErr ?? Object.assign(new Error('RETRY_EXHAUSTED'), { code: 'RETRY_EXHAUSTED' });
  }

  async function ociRequest(method, key = '', query = {}, extraHeaders = {}) {
    const u = new URL(ociBase);
    const keyPart = key ? `/${encodeCanonicalPath(key).replace(/^\/+/, '')}` : '';
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}${keyPart}`;
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    const signed = await signOciS3V4WebCrypto({ method, url: u, region, accessKeyId: ociAccessKeyId, secretAccessKey: ociSecretKey, headers: extraHeaders, amzDate: new Date(nowFn()) });
    return countedFetch(signed.url, { method: signed.method, headers: signed.headers }, { kind: 'oci' });
  }

  async function emitSanitizedAlert(code, errorCode = null, generationId = null, cooldownMs = cooldownBaseMs) {
    const nowMs = nowFn();
    if (checkpoint && typeof checkpoint.lastAlertAtMs === 'number' && checkpoint.lastAlertAtMs > 0 && (nowMs - checkpoint.lastAlertAtMs) < cooldownMs) return;
    if (checkpoint) checkpoint.lastAlertAtMs = nowMs;
    if (alertSender) {
      await alertSender({ code, target: 'google_drive', errorCode, generationId, timestampUtc: new Date(nowMs).toISOString() }).catch(() => {});
      return;
    }
    if (String(env.TELEGRAM_ALERTS_ENABLED || '').toLowerCase() === 'true' && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && hasBudget(1)) {
      const base = String(env.TELEGRAM_API_BASE_URL || 'https://api.telegram.org').replace(/\/+$/, '');
      const text = `LawOffice Backup Alert: ${code} | target=google_drive${generationId ? ` | gen=${generationId}` : ''}${errorCode ? ` | reason=${errorCode}` : ''}`;
      await countedFetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
      }).catch(() => {});
    }
  }

  function checkDriveError(res, text) {
    if (res.status === 401) throw Object.assign(new Error('AUTH_REVOKED'), { code: 'AUTH_REVOKED' });
    if (res.status === 403 && text.includes('storageQuotaExceeded')) throw Object.assign(new Error('QUOTA_EXCEEDED'), { code: 'QUOTA_EXCEEDED' });
  }

  async function listCompletedOciGenerations() {
    const completedIds = [];
    const seenTokens = new Set();
    let continuationToken = null;
    do {
      const listRes = await ociRequest('GET', '', { 'list-type': '2', prefix: 'generations/', 'max-keys': '1000', ...(continuationToken ? { 'continuation-token': continuationToken } : {}) });
      if (!listRes.ok) throw Object.assign(new Error('OCI_LIST_FAILED'), { code: `OCI_LIST_HTTP_${listRes.status}` });
      const xml = await listRes.text();
      ociBytesRead += encoder.encode(xml).length;
      const page = parseListV2Xml(xml);
      for (const item of page.contents) {
        const m = /^generations\/(gen-\d{8}T\d{6}Z-[0-9a-f]{8})\/COMPLETE\.json$/.exec(item.key);
        if (m) completedIds.push(m[1]);
      }
      if (page.isTruncated) {
        if (!page.nextContinuationToken || seenTokens.has(page.nextContinuationToken)) {
          throw Object.assign(new Error('OCI_LIST_PAGINATION_ERROR'), { code: 'OCI_LIST_PAGINATION_ERROR' });
        }
        seenTokens.add(page.nextContinuationToken);
        continuationToken = page.nextContinuationToken;
      } else {
        continuationToken = null;
      }
    } while (continuationToken);
    completedIds.sort();
    return Array.from(new Set(completedIds));
  }

  const switchToGeneration = (newGenId, prevCp) => {
    const next = defaultCheckpointForNewGen(newGenId, nowFn());
    // Retain unacknowledged creates for shared immutable packs across generations.
    next.createIds = prevCp?.createIds ?? {};
    next.lastKnownGoodGenerationId = prevCp?.lastKnownGoodGenerationId ?? null;
    next.lastVerifiedAtUtc = prevCp?.lastVerifiedAtUtc ?? null;
    next.lastVerifiedAtMs = prevCp?.lastVerifiedAtMs ?? null;
    next.failedGenerations = Array.isArray(prevCp?.failedGenerations) ? [...prevCp.failedGenerations] : [];
    next.lastAlertAtMs = prevCp?.lastAlertAtMs ?? 0;
    return next;
  };

  let doneSet = new Set(checkpoint?.completedKeys ?? []);
  let verifiedSet = new Set(checkpoint?.verifiedPaths ?? []);
  let repairSet = new Set(checkpoint?.repairPaths ?? []);
  let activeGenerationId = null;

  try {
    const nowMs = nowFn();

    if (checkpoint && (checkpoint.status === 'COOLDOWN' || checkpoint.status === 'EXHAUSTED_WAIT_NEWER')) {
      const stillCooling = typeof checkpoint.cooldownUntilMs === 'number' && nowMs < checkpoint.cooldownUntilMs;
      const shouldPollOci = hasBudget(2) && (nowMs - Number(checkpoint.lastOciCheckAtMs ?? 0)) >= driftCheckIntervalMs;
      if (stillCooling && !shouldPollOci) {
        return makeResult('COOLDOWN', { errorCode: checkpoint.lastErrorCode || 'GENERATION_RETRY_COOLDOWN', health: 'DEGRADED' });
      }
      if (shouldPollOci || !stillCooling) {
        const ids = await listCompletedOciGenerations();
        checkpoint.lastOciCheckAtMs = nowMs;
        const latest = ids[ids.length - 1] ?? null;
        if (latest && latest > checkpoint.generationId) {
          checkpoint = switchToGeneration(latest, checkpoint);
          doneSet = new Set(); verifiedSet = new Set(); repairSet = new Set();
        } else if (stillCooling) {
          await saveCheckpoint(checkpoint);
          return makeResult('COOLDOWN', { errorCode: checkpoint.lastErrorCode || 'GENERATION_RETRY_COOLDOWN', health: 'DEGRADED' });
        } else if (checkpoint.status === 'EXHAUSTED_WAIT_NEWER') {
          checkpoint.cooldownUntilMs = nowMs + cooldownMaxMs;
          await saveCheckpoint(checkpoint);
          return makeResult('COOLDOWN', { errorCode: 'GENERATION_RETRY_COOLDOWN', health: 'DEGRADED' });
        } else {
          checkpoint.status = 'IN_PROGRESS';
          checkpoint.consecutiveFailures = 0;
          checkpoint.generationAttempts = 0;
          checkpoint.retryCycleCount = Number(checkpoint.retryCycleCount ?? 0) + 1;
          checkpoint.cooldownUntilMs = null;
        }
      }
    }

    if (
      checkpoint?.status === 'IN_PROGRESS' &&
      (Number(checkpoint.consecutiveFailures ?? 0) >= maxConsecutiveFailures || Number(checkpoint.generationAttempts ?? 0) >= maxGenerationAttempts)
    ) {
      let switched = false;
      if (hasBudget(2)) {
        const ids = await listCompletedOciGenerations();
        checkpoint.lastOciCheckAtMs = nowMs;
        const latest = ids[ids.length - 1] ?? null;
        if (latest && latest > checkpoint.generationId) {
          checkpoint.failedGenerations = recordFailedGeneration(checkpoint, checkpoint.generationId, 'GENERATION_ATTEMPTS_EXCEEDED', nowMs);
          checkpoint = switchToGeneration(latest, checkpoint);
          doneSet = new Set(); verifiedSet = new Set(); repairSet = new Set();
          switched = true;
        }
      }
      if (!switched) {
        const retryCycle = Number(checkpoint.retryCycleCount ?? 0);
        const exhausted = retryCycle >= maxRetryCycles;
        const cooldownMs = Math.min(cooldownMaxMs, cooldownBaseMs * (2 ** retryCycle));
        const errCode = Number(checkpoint.generationAttempts ?? 0) >= maxGenerationAttempts ? 'GENERATION_ATTEMPTS_EXCEEDED' : 'GENERATION_RETRY_COOLDOWN';
        checkpoint.status = exhausted ? 'EXHAUSTED_WAIT_NEWER' : 'COOLDOWN';
        checkpoint.lastErrorCode = errCode;
        checkpoint.cooldownUntilMs = nowMs + cooldownMs;
        checkpoint.health = 'DEGRADED';
        await emitSanitizedAlert('REPLICA_DELIVERY_FAILED', errCode, checkpoint.generationId, cooldownMs);
        await saveCheckpoint(checkpoint);
        return makeResult('COOLDOWN', { errorCode: errCode, health: 'DEGRADED' });
      }
    }

    if (!checkpoint || checkpoint.status === 'COMPLETE' || checkpoint.status === 'DEGRADED') {
      const degradedCooling = checkpoint?.status === 'DEGRADED' &&
        typeof checkpoint.cooldownUntilMs === 'number' &&
        nowMs < checkpoint.cooldownUntilMs;
      const shouldPollOciOnDegraded = !degradedCooling ||
        (hasBudget(2) && (nowMs - Number(checkpoint.lastOciCheckAtMs ?? 0)) >= driftCheckIntervalMs);
      if (degradedCooling && !shouldPollOciOnDegraded) {
        return makeResult('DEGRADED', { errorCode: checkpoint.lastErrorCode || 'INTEGRITY_BLOCKED', health: checkpoint.health || 'INTEGRITY_BLOCKED', driveVerified: false });
      }
      const completedIds = await listCompletedOciGenerations();
      if (completedIds.length === 0) return makeResult('BLOCKED', { errorCode: 'NO_COMPLETED_GENERATION' });
      const latestId = completedIds[completedIds.length - 1];
      if (degradedCooling && latestId === checkpoint.generationId) {
        checkpoint.lastOciCheckAtMs = nowMs;
        await saveCheckpoint(checkpoint);
        return makeResult('DEGRADED', { errorCode: checkpoint.lastErrorCode || 'INTEGRITY_BLOCKED', health: checkpoint.health || 'INTEGRITY_BLOCKED', driveVerified: false });
      }
      if (checkpoint && latestId === checkpoint.generationId && (checkpoint.status === 'COMPLETE' || checkpoint.status === 'DEGRADED')) {
        checkpoint.status = 'IN_PROGRESS';
        checkpoint.phase = 'VERIFYING';
        checkpoint.verifyFence = null;
        checkpoint.verifyMode = 'DRIFT_CHECK';
        checkpoint.verifyPageToken = null;
        checkpoint.verifySeenTokens = [];
        checkpoint.verifiedPaths = [];
        checkpoint.verifyStartedAtMs = nowMs;
        checkpoint.lastOciCheckAtMs = nowMs;
        checkpoint.cooldownUntilMs = null;
        verifiedSet = new Set();
      } else {
        checkpoint = switchToGeneration(latestId, checkpoint);
        doneSet = new Set(); verifiedSet = new Set(); repairSet = new Set();
      }
    } else if (checkpoint.status === 'IN_PROGRESS' && hasBudget(6) && (nowMs - Number(checkpoint.lastOciCheckAtMs ?? 0)) >= driftCheckIntervalMs) {
      const ids = await listCompletedOciGenerations();
      checkpoint.lastOciCheckAtMs = nowMs;
      const latest = ids[ids.length - 1] ?? null;
      if (latest && latest > checkpoint.generationId) checkpoint.pendingGenerationId = latest;
    }

    // R2-E fix 1: Count every active IN_PROGRESS invocation once before work begins.
    if (checkpoint.status === 'IN_PROGRESS') {
      checkpoint.generationAttempts = Number(checkpoint.generationAttempts ?? 0) + 1;
    }

    activeGenerationId = checkpoint.generationId;

    const tokenRes = await countedFetch(googleTokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: String(env.GOOGLE_CLIENT_ID || ''),
        client_secret: String(env.GOOGLE_CLIENT_SECRET || ''),
        refresh_token: String(env.GOOGLE_REFRESH_TOKEN || ''),
        grant_type: 'refresh_token',
      }).toString(),
    }, { kind: 'oauth' });
    if (tokenRes.status === 401 || tokenRes.status === 400) {
      const bodyText = await tokenRes.text().catch(() => '');
      if (tokenRes.status === 401 || bodyText.includes('invalid_grant')) {
        checkpoint.consecutiveFailures = Number(checkpoint.consecutiveFailures ?? 0) + 1;
        checkpoint.totalFailures = Number(checkpoint.totalFailures ?? 0) + 1;
        checkpoint.health = 'FAILED';
        checkpoint.lastErrorCode = 'AUTH_REVOKED';
        checkpoint.status = 'COOLDOWN';
        checkpoint.cooldownUntilMs = nowMs + cooldownBaseMs;
        await emitSanitizedAlert('DRIVE_AUTH_REVOKED', 'AUTH_REVOKED', activeGenerationId, cooldownBaseMs);
        await saveCheckpoint(checkpoint).catch(() => {});
        return makeResult('AUTH_REVOKED', { errorCode: 'AUTH_REVOKED', health: 'FAILED' });
      }
      return makeResult('FAILED', { errorCode: 'DRIVE_TOKEN_REFRESH_FAILED', health: 'FAILED' });
    }
    if (!tokenRes.ok) return makeResult('FAILED', { errorCode: `DRIVE_TOKEN_HTTP_${tokenRes.status}`, health: 'FAILED' });
    const tokenJson = await tokenRes.json();
    const accessToken = tokenJson.access_token;
    if (!accessToken) {
      checkpoint.consecutiveFailures = Number(checkpoint.consecutiveFailures ?? 0) + 1;
      checkpoint.totalFailures = Number(checkpoint.totalFailures ?? 0) + 1;
      checkpoint.health = 'FAILED';
      checkpoint.lastErrorCode = 'DRIVE_ACCESS_TOKEN_MISSING';
      checkpoint.status = 'COOLDOWN';
      checkpoint.cooldownUntilMs = nowMs + cooldownBaseMs;
      await emitSanitizedAlert('DRIVE_AUTH_REVOKED', 'DRIVE_ACCESS_TOKEN_MISSING', activeGenerationId, cooldownBaseMs);
      await saveCheckpoint(checkpoint).catch(() => {});
      return makeResult('AUTH_REVOKED', { errorCode: 'DRIVE_ACCESS_TOKEN_MISSING', health: 'FAILED' });
    }

    const completeRes = await ociRequest('GET', `generations/${activeGenerationId}/COMPLETE.json`);
    if (!completeRes.ok) throw Object.assign(new Error('OCI_GET_COMPLETE_FAILED'), { code: 'OCI_GET_COMPLETE_FAILED' });
    const completeText = await completeRes.text();
    ociBytesRead += encoder.encode(completeText).length;

    const manifestRes = await ociRequest('GET', `generations/${activeGenerationId}/manifest.json`);
    if (!manifestRes.ok) throw Object.assign(new Error('OCI_GET_MANIFEST_FAILED'), { code: 'OCI_GET_MANIFEST_FAILED' });
    const manifestText = await manifestRes.text();
    ociBytesRead += encoder.encode(manifestText).length;

    const completeMarker = JSON.parse(completeText);
    const manifest = JSON.parse(manifestText);
    await verifyManifestAndMarker(manifest, completeMarker, { hmacKey, requireHmac });
    if (manifest.generationId !== activeGenerationId) {
      throw Object.assign(new Error('OCI_SOURCE_CORRUPT'), { code: 'OCI_SOURCE_CORRUPT' });
    }

    const manifestBytes = encoder.encode(manifestText);
    const completeBytes = encoder.encode(completeText);
    const manifestSha = await sha256BytesHex(manifestBytes);
    const completeSha = await sha256BytesHex(completeBytes);
    const manifestRepoPath = `generations/${activeGenerationId}/manifest.json`;
    const completeRepoPath = `generations/${activeGenerationId}/COMPLETE.json`;

    const expectedMap = new Map();
    for (const obj of manifest.objects) expectedMap.set(`repo/${obj.path}`, { sizeBytes: obj.sizeBytes, sha256: obj.sha256, isMetadata: false });
    expectedMap.set(manifestRepoPath, { sizeBytes: manifestBytes.length, sha256: manifestSha, isMetadata: true });
    expectedMap.set(completeRepoPath, { sizeBytes: completeBytes.length, sha256: completeSha, isMetadata: true });

    const driveHeaders = { Authorization: `Bearer ${accessToken}` };
    async function driveGet(path) {
      const response = await countedFetch(`${driveApiBase}/${path}`, { method: 'GET', headers: driveHeaders }, { kind: 'drive' });
      if (!response.ok) {
        checkDriveError(response, await response.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_READ_FAILED'), { code: `DRIVE_READ_HTTP_${response.status}` });
      }
      return response.json();
    }

    // A list miss is not proof that a previous create failed. Reserve the Drive
    // ID durably before opening a session, including for the two metadata files.
    // Unused IDs are disposable. The assigned one survives restart and fencing.
    checkpoint.createIds ??= {};
    const createIds = checkpoint.createIds;
    let unusedIds = [];
    async function reserveId(repoPath) {
      if (createIds[repoPath]) return createIds[repoPath];
      if (!unusedIds.length) {
        const response = await driveGet('files/generateIds?count=16&space=drive');
        unusedIds = response.ids;
        if (!Array.isArray(unusedIds) || !unusedIds.length || !unusedIds.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id))) {
          throw Object.assign(new Error('INVALID_DRIVE_IDS'), { code: 'INVALID_DRIVE_IDS' });
        }
      }
      createIds[repoPath] = unusedIds.pop();
      await saveCheckpoint(checkpoint);
      return createIds[repoPath];
    }

    async function findAllDriveObjectsByRepoPath(repoPath, allowReserved = true) {
      const q = `'${escapeDriveQueryValue(rootFolderId)}' in parents and trashed = false and appProperties has { key='diwanRepoPath' and value='${escapeDriveQueryValue(repoPath)}' }`;
      const all = [];
      const seenTokens = new Set();
      let pageToken = null;
      do {
        const url = `${driveApiBase}/files?q=${encodeURIComponent(q)}&pageSize=${driveListPageSize}&fields=incompleteSearch,nextPageToken,files(id,name,size,sha256Checksum,parents,trashed,appProperties)${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const res = await countedFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }, { kind: 'drive' });
        if (!res.ok) {
          checkDriveError(res, await res.text().catch(() => ''));
          throw Object.assign(new Error('DRIVE_LIST_FAILED'), { code: `DRIVE_LIST_HTTP_${res.status}` });
        }
        const data = await res.json();
        if (!Array.isArray(data.files) || data.incompleteSearch) {
          throw Object.assign(new Error('DRIVE_INCOMPLETE_LIST'), { code: 'DRIVE_INCOMPLETE_LIST' });
        }
        for (const f of data.files) all.push(f);
        if (data.nextPageToken) {
          if (seenTokens.has(data.nextPageToken)) throw Object.assign(new Error('DRIVE_LIST_PAGINATION_ERROR'), { code: 'DRIVE_LIST_PAGINATION_ERROR' });
          seenTokens.add(data.nextPageToken);
          pageToken = data.nextPageToken;
        } else {
          pageToken = null;
        }
      } while (pageToken);
      if (allowReserved && !all.length && createIds[repoPath]) {
        const direct = await getReservedFile(repoPath);
        if (direct) all.push(direct);
      }
      return all;
    }

    function validateMatchesStrict(matches, { repoPath, sizeBytes, sha256, isMetadata = false }) {
      if (matches.length === 0) return null;
      for (const f of matches) validateDriveObjectStrict(f, { rootFolderId, repoPath, expectedSize: sizeBytes, expectedSha256: sha256, isMetadata });
      return matches[0];
    }

    async function deleteBadUploadById(fileId) {
      if (!fileId || !hasBudget(1)) return;
      await countedFetch(`${driveApiBase}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } }, { kind: 'drive' }).catch(() => {});
    }

    async function getReservedFile(repoPath) {
      const id = createIds[repoPath];
      if (!id || !hasBudget()) return null;
      const url = `${driveApiBase}/files/${encodeURIComponent(id)}?fields=id,size,sha256Checksum,parents,trashed,appProperties`;
      const response = await countedFetch(url, { method: 'GET', headers: driveHeaders }, { kind: 'drive' });
      if (response.status === 404) return null; // A retry must still use this same ID.
      if (!response.ok) {
        checkDriveError(response, await response.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_RECONCILE_FAILED'), { code: 'DRIVE_RECONCILE_FAILED' });
      }
      const file = await response.json();
      if (file.id !== id) throw Object.assign(new Error('DRIVE_IMMUTABLE_CONFLICT'), { code: 'DRIVE_IMMUTABLE_CONFLICT' });
      return file;
    }

    async function reconcileUncertainCreate(repoPath, sizeBytes, sha256, isMetadata) {
      const file = await getReservedFile(repoPath);
      return file && validateMatchesStrict([file], { repoPath, sizeBytes, sha256, isMetadata });
    }

    async function ensureMetadataFileIdempotent({ repoPath, name, contentBytes, sha256 }) {
      const matches = await findAllDriveObjectsByRepoPath(repoPath);
      const existing = validateMatchesStrict(matches, { repoPath, sizeBytes: contentBytes.length, sha256, isMetadata: true });
      if (existing) { skippedMetadataObjects += 1; return existing; }
      const fileId = await reserveId(repoPath);
      await assertLeaseOrAbort();
      driveCreateRequests += 1;
      const initRes = await countedFetch(`${driveUploadBase}/files?uploadType=resumable&fields=id,name,size,sha256Checksum,md5Checksum,parents,appProperties`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'content-type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/json', 'X-Upload-Content-Length': String(contentBytes.length) },
        body: JSON.stringify({ id: fileId, name, parents: [rootFolderId], appProperties: { diwanRepoPath: repoPath, diwanSha256: sha256, diwanGenerationId: activeGenerationId } }),
      }, { kind: 'drive' });
      if (!initRes.ok) {
        checkDriveError(initRes, await initRes.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_INIT_FAILED'), { code: `DRIVE_INIT_HTTP_${initRes.status}` });
      }
      const sessionUrl = initRes.headers.get('location');
      if (!sessionUrl) throw Object.assign(new Error('DRIVE_MISSING_SESSION'), { code: 'DRIVE_MISSING_SESSION' });
      let putRes;
      try {
        putRes = await countedFetch(sessionUrl, { method: 'PUT', headers: { 'content-type': 'application/json', 'Content-Range': `bytes 0-${contentBytes.length - 1}/${contentBytes.length}` }, body: contentBytes }, { kind: 'drive' });
      } catch (err) {
        const adopted = await reconcileUncertainCreate(repoPath, contentBytes.length, sha256, true);
        if (adopted) { uploadedMetadataObjects += 1; madeProgress = true; return adopted; }
        throw err;
      }
      if ([404, 409, 410].includes(putRes.status) || putRes.status >= 500) {
        const adopted = await reconcileUncertainCreate(repoPath, contentBytes.length, sha256, true);
        if (adopted) { uploadedMetadataObjects += 1; madeProgress = true; return adopted; }
      }
      if (!putRes.ok) {
        checkDriveError(putRes, await putRes.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_PUT_FAILED'), { code: `DRIVE_PUT_HTTP_${putRes.status}` });
      }
      driveBytesUploaded += contentBytes.length;
      const created = await putRes.json();
      try {
        if (!created?.id || created.id !== createIds[repoPath]) {
          throw Object.assign(new Error('DRIVE_METADATA_CONFLICT'), { code: 'DRIVE_METADATA_CONFLICT' });
        }
        validateDriveObjectStrict(created, { rootFolderId, repoPath, expectedSize: contentBytes.length, expectedSha256: sha256, isMetadata: true });
      } catch (verErr) {
        if (created?.id && created.id === createIds[repoPath]) {
          await deleteBadUploadById(created.id);
          delete createIds[repoPath];
        }
        const errCode = verErr?.code === 'DRIVE_CHECKSUM_UNAVAILABLE' ? 'DRIVE_CHECKSUM_UNAVAILABLE' : 'DRIVE_CHECKSUM_MISMATCH';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      if (repairSet.has(repoPath)) { repairedObjects += 1; repairSet.delete(repoPath); }
      uploadedMetadataObjects += 1;
      madeProgress = true;
      return created;
    }

    const syncCheckpointFields = () => {
      checkpoint.completedKeys = Array.from(doneSet);
      checkpoint.verifiedPaths = Array.from(verifiedSet);
      checkpoint.repairPaths = Array.from(repairSet);
      if (madeProgress) {
        checkpoint.progressTicks = Number(checkpoint.progressTicks ?? 0) + 1;
        checkpoint.consecutiveFailures = 0;
      }
    };

    if (checkpoint.phase !== 'VERIFYING') {
      checkpoint.phase = 'COPYING';
      for (const obj of manifest.objects) {
        const repoPath = `repo/${obj.path}`;
        if (doneSet.has(repoPath)) { skippedObjects += 1; continue; }
        if (!hasBudget(3)) {
          syncCheckpointFields();
          await saveCheckpoint(checkpoint);
          return makeResult('IN_PROGRESS', { generationId: activeGenerationId });
        }

        if (checkpoint.activeUpload?.repoPath === repoPath && !checkpoint.activeUpload.fileId) {
          // A pre-upgrade session has no reserved ID. Do not blindly create a replacement.
          const legacy = await findAllDriveObjectsByRepoPath(repoPath);
          if (!validateMatchesStrict(legacy, { repoPath, sizeBytes: obj.sizeBytes, sha256: obj.sha256 })) {
            throw Object.assign(new Error('LEGACY_UPLOAD_UNCERTAIN'), { code: 'LEGACY_UPLOAD_UNCERTAIN' });
          }
          checkpoint.activeUpload = null;
          doneSet.add(repoPath);
          continue;
        }
        if (!(checkpoint.activeUpload && checkpoint.activeUpload.repoPath === repoPath)) {
          const matches = await findAllDriveObjectsByRepoPath(repoPath);
          const existing = validateMatchesStrict(matches, { repoPath, sizeBytes: obj.sizeBytes, sha256: obj.sha256, isMetadata: false });
          if (existing) {
            doneSet.add(repoPath);
            checkpoint.completedKeys = Array.from(doneSet);
            skippedObjects += 1;
            madeProgress = true;
            continue;
          }
          const fileId = await reserveId(repoPath);
          await assertLeaseOrAbort();
          driveCreateRequests += 1;
          const initRes = await countedFetch(`${driveUploadBase}/files?uploadType=resumable&fields=id,name,size,sha256Checksum,md5Checksum,parents,appProperties`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'content-type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(obj.sizeBytes) },
            body: JSON.stringify({ id: fileId, name: repoPath.replace(/\//g, '__'), parents: [rootFolderId], appProperties: { diwanRepoPath: repoPath, diwanSha256: obj.sha256, diwanGenerationId: activeGenerationId } }),
          }, { kind: 'drive' });
          if (!initRes.ok) {
            checkDriveError(initRes, await initRes.text().catch(() => ''));
            throw Object.assign(new Error('DRIVE_INIT_FAILED'), { code: `DRIVE_INIT_HTTP_${initRes.status}` });
          }
          const sessionUrl = initRes.headers.get('location');
          if (!sessionUrl) throw Object.assign(new Error('DRIVE_MISSING_SESSION'), { code: 'DRIVE_MISSING_SESSION' });
          checkpoint.activeUpload = { fileId, repoPath, sha256: obj.sha256, sizeBytes: obj.sizeBytes, offset: 0, sessionUrl };
        }

        while (checkpoint.activeUpload && checkpoint.activeUpload.repoPath === repoPath) {
          if (!hasBudget(2)) {
            syncCheckpointFields();
            await saveCheckpoint(checkpoint);
            return makeResult('IN_PROGRESS', { generationId: activeGenerationId });
          }
          const offset = checkpoint.activeUpload.offset;
          const end = Math.min(obj.sizeBytes - 1, offset + chunkSizeBytes - 1);
          const ociRes = await ociRequest('GET', repoPath, {}, { Range: `bytes=${offset}-${end}` });
          if (!ociRes.ok && ociRes.status !== 206) throw Object.assign(new Error('OCI_RANGE_FAILED'), { code: `OCI_GET_HTTP_${ociRes.status}` });
          const chunkBytes = new Uint8Array(await ociRes.arrayBuffer());
          ociBytesRead += chunkBytes.length;

          if (offset === 0 && chunkBytes.length === obj.sizeBytes) {
            const actualSha = await sha256BytesHex(chunkBytes);
            if (actualSha !== obj.sha256) {
              checkpoint.activeUpload = null;
              throw Object.assign(new Error('OCI_SOURCE_CORRUPT'), { code: 'OCI_SOURCE_CORRUPT' });
            }
          }

          let putRes;
          try {
            putRes = await countedFetch(checkpoint.activeUpload.sessionUrl, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'Content-Range': `bytes ${offset}-${offset + chunkBytes.length - 1}/${obj.sizeBytes}` }, body: chunkBytes }, { kind: 'drive' });
          } catch (err) {
            const adopted = await reconcileUncertainCreate(repoPath, obj.sizeBytes, obj.sha256, false);
            if (adopted) {
              doneSet.add(repoPath);
              checkpoint.activeUpload = null;
              if (repairSet.has(repoPath)) { repairedObjects += 1; repairSet.delete(repoPath); }
              uploadedObjects += 1;
              madeProgress = true;
              break;
            }
            throw err;
          }
          if ([404, 409, 410].includes(putRes.status)) {
            checkpoint.activeUpload = null;
            const adopted = await reconcileUncertainCreate(repoPath, obj.sizeBytes, obj.sha256, false);
            if (adopted) {
              doneSet.add(repoPath);
              if (repairSet.delete(repoPath)) repairedObjects += 1;
              uploadedObjects += 1;
              madeProgress = true;
              break;
            }
            syncCheckpointFields();
            await saveCheckpoint(checkpoint);
            return makeResult('IN_PROGRESS', { generationId: activeGenerationId, errorCode: 'DRIVE_SESSION_EXPIRED_RESET' });
          }
          if (putRes.status === 308) {
            driveBytesUploaded += chunkBytes.length;
            const nextOffset = parseResumeRangeOffset(putRes.headers.get('range'));
            checkpoint.activeUpload.offset = nextOffset > 0 ? nextOffset : offset + chunkBytes.length;
            madeProgress = true;
            continue;
          }
          if (putRes.status >= 500) {
            const adopted = await reconcileUncertainCreate(repoPath, obj.sizeBytes, obj.sha256, false);
            if (adopted) {
              doneSet.add(repoPath);
              checkpoint.activeUpload = null;
              if (repairSet.has(repoPath)) { repairedObjects += 1; repairSet.delete(repoPath); }
              uploadedObjects += 1;
              madeProgress = true;
              break;
            }
          }
          if (!putRes.ok) {
            checkDriveError(putRes, await putRes.text().catch(() => ''));
            throw Object.assign(new Error('DRIVE_CHUNK_FAILED'), { code: `DRIVE_PUT_HTTP_${putRes.status}` });
          }
          driveBytesUploaded += chunkBytes.length;
          const created = await putRes.json();
          try {
            if (!created?.id || created.id !== createIds[repoPath]) {
              throw Object.assign(new Error('DRIVE_IMMUTABLE_CONFLICT'), { code: 'DRIVE_IMMUTABLE_CONFLICT' });
            }
            validateDriveObjectStrict(created, { rootFolderId, repoPath, expectedSize: obj.sizeBytes, expectedSha256: obj.sha256, isMetadata: false });
          } catch (verErr) {
            if (created?.id && created.id === createIds[repoPath]) {
              await deleteBadUploadById(created.id);
              delete createIds[repoPath];
            }
            checkpoint.activeUpload = null;
            const code = verErr?.code === 'DRIVE_CHECKSUM_UNAVAILABLE' ? 'DRIVE_CHECKSUM_UNAVAILABLE' : 'DRIVE_CHECKSUM_MISMATCH';
            throw Object.assign(new Error(code), { code });
          }
          doneSet.add(repoPath);
          checkpoint.completedKeys = Array.from(doneSet);
          checkpoint.activeUpload = null;
          if (repairSet.has(repoPath)) { repairedObjects += 1; repairSet.delete(repoPath); }
          uploadedObjects += 1;
          madeProgress = true;
        }
      }

      if (!hasBudget(4)) {
        syncCheckpointFields();
        await saveCheckpoint(checkpoint);
        return makeResult('IN_PROGRESS', { generationId: activeGenerationId });
      }
      await ensureMetadataFileIdempotent({ repoPath: manifestRepoPath, name: `generations__${activeGenerationId}__manifest.json`, contentBytes: manifestBytes, sha256: manifestSha });
      checkpoint.phase = 'VERIFYING';
      checkpoint.verifyFence = null;
      checkpoint.verifyMode = 'PRE_COMPLETE';
      checkpoint.verifyPageToken = null;
      checkpoint.verifySeenTokens = [];
      checkpoint.verifiedPaths = [];
      checkpoint.verifyStartedAtMs = nowFn();
      verifiedSet = new Set();
    }

    // Inventory pages belong to exactly one sweep. Keep the Drive change cursor
    // from BEFORE its first page until publication, even across worker restarts.
    // A null list cursor alone cannot distinguish a new sweep from a finished one.
    const scope = [rootFolderId, activeGenerationId, manifestSha, completeSha, checkpoint.verifyMode].join(':');
    function resetSweep() {
      checkpoint.verifyFence = null;
      checkpoint.verifyPageToken = null;
      checkpoint.verifySeenTokens = [];
      checkpoint.verifiedPaths = [];
      checkpoint.verifyStartedAtMs = nowFn();
      verifiedSet = new Set();
    }

    async function deferSweep() {
      syncCheckpointFields();
      await saveCheckpoint(checkpoint);
      return makeResult('IN_PROGRESS', { generationId: activeGenerationId });
    }

    if (checkpoint.verifyFence?.scope !== scope || !checkpoint.verifyFence.token) {
      resetSweep();
      if (!hasBudget(1)) return await deferSweep();
      const { startPageToken } = await driveGet('changes/startPageToken');
      if (typeof startPageToken !== 'string' || !startPageToken) {
        throw Object.assign(new Error('DRIVE_CHANGE_TOKEN_MISSING'), { code: 'DRIVE_CHANGE_TOKEN_MISSING' });
      }
      checkpoint.verifyFence = { scope, token: startPageToken, listed: false };
    }
    const seenVerifyTokens = new Set(Array.isArray(checkpoint.verifySeenTokens) ? checkpoint.verifySeenTokens : []);
    while (!checkpoint.verifyFence.listed) {
      if (!hasBudget(2)) {
        checkpoint.verifySeenTokens = Array.from(seenVerifyTokens);
        syncCheckpointFields();
        await saveCheckpoint(checkpoint);
        return makeResult('IN_PROGRESS', { generationId: activeGenerationId });
      }
      const q = `'${escapeDriveQueryValue(rootFolderId)}' in parents and trashed = false`;
      const pt = checkpoint.verifyPageToken;
      const url = `${driveApiBase}/files?q=${encodeURIComponent(q)}&pageSize=${driveListPageSize}&fields=incompleteSearch,nextPageToken,files(id,name,size,sha256Checksum,parents,trashed,appProperties)${pt ? `&pageToken=${encodeURIComponent(pt)}` : ''}`;
      const res = await countedFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }, { kind: 'drive' });
      if (!res.ok) {
        checkDriveError(res, await res.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_LIST_FAILED'), { code: `DRIVE_LIST_HTTP_${res.status}` });
      }
      const data = await res.json();
      if (!Array.isArray(data.files) || data.incompleteSearch) {
        throw Object.assign(new Error('DRIVE_INCOMPLETE_LIST'), { code: 'DRIVE_INCOMPLETE_LIST' });
      }
      for (const f of data.files) {
        const rp = f?.appProperties?.diwanRepoPath;
        if (!rp || !expectedMap.has(rp)) continue;
        const exp = expectedMap.get(rp);
        validateDriveObjectStrict(f, { rootFolderId, repoPath: rp, expectedSize: exp.sizeBytes, expectedSha256: exp.sha256, isMetadata: exp.isMetadata });
        verifiedSet.add(rp);
        if (createIds[rp] === f.id) delete createIds[rp];
      }
      madeProgress = true;
      if (data.nextPageToken) {
        if (seenVerifyTokens.has(data.nextPageToken) || data.nextPageToken === pt || seenVerifyTokens.size >= 500) {
          throw Object.assign(new Error('DRIVE_LIST_PAGINATION_ERROR'), { code: 'DRIVE_LIST_PAGINATION_ERROR' });
        }
        seenVerifyTokens.add(data.nextPageToken);
        checkpoint.verifyPageToken = data.nextPageToken;
        checkpoint.verifySeenTokens = Array.from(seenVerifyTokens);
        checkpoint.verifiedPaths = Array.from(verifiedSet);
      } else {
        checkpoint.verifyPageToken = null;
        checkpoint.verifySeenTokens = [];
        checkpoint.verifyFence.listed = true;
        break;
      }
    }

    const requiredPaths = checkpoint.verifyMode === 'DRIFT_CHECK'
      ? Array.from(expectedMap.keys())
      : Array.from(expectedMap.keys()).filter((p) => p !== completeRepoPath);
    const missingPaths = requiredPaths.filter((p) => !verifiedSet.has(p));

    if (missingPaths.length > 0) {
      for (const mp of missingPaths) {
        doneSet.delete(mp);
        verifiedSet.delete(mp);
        repairSet.add(mp);
      }
      checkpoint.status = 'IN_PROGRESS';
      checkpoint.phase = 'COPYING';
      checkpoint.verifyPageToken = null;
      checkpoint.verifySeenTokens = [];
      checkpoint.verifyMode = null;
      syncCheckpointFields();
      await saveCheckpoint(checkpoint);
      return makeResult('IN_PROGRESS', { generationId: activeGenerationId, errorCode: 'DRIVE_DRIFT_REPAIR_PENDING' });
    }

    // Reserve enough for the change check, lookup, optional ID batch and upload.
    // Defer just the finalization, never repeat the full inventory for budget alone.
    const publishing = checkpoint.verifyMode !== 'DRIFT_CHECK';
    if (!hasBudget(publishing ? 6 : 1)) return await deferSweep();
    const token = encodeURIComponent(checkpoint.verifyFence.token);
    const delta = await driveGet(`changes?pageToken=${token}&pageSize=1&fields=nextPageToken,newStartPageToken,changes(fileId)`);
    if (!Array.isArray(delta.changes) || delta.changes.length || delta.nextPageToken || !delta.newStartPageToken) {
      // Conservative invalidation also covers moves, removals and truncated feeds.
      resetSweep();
      return await deferSweep();
    }

    if (publishing) {
      await ensureMetadataFileIdempotent({ repoPath: completeRepoPath, name: `generations__${activeGenerationId}__COMPLETE.json`, contentBytes: completeBytes, sha256: completeSha });
      // The recovery adapter discovers markers via list, not files.get. Do not
      // declare success while a committed marker is still hidden from listings.
      const visible = await findAllDriveObjectsByRepoPath(completeRepoPath, false);
      if (!validateMatchesStrict(visible, { repoPath: completeRepoPath, sizeBytes: completeBytes.length, sha256: completeSha, isMetadata: true })) {
        return await deferSweep();
      }
      delete createIds[completeRepoPath];
    }

    const verifiedAtMs = nowFn();
    const verifiedAtUtc = new Date(verifiedAtMs).toISOString();
    const completed = {
      status: 'COMPLETE',
      phase: 'IDLE',
      generationId: activeGenerationId,
      pendingGenerationId: checkpoint.pendingGenerationId && checkpoint.pendingGenerationId > activeGenerationId ? checkpoint.pendingGenerationId : null,
      completedKeys: Array.from(doneSet),
      verifiedPaths: Array.from(verifiedSet),
      verifyPageToken: null,
      verifySeenTokens: [],
      verifyStartedAtMs: null,
      verifyMode: null,
      repairPaths: [],
      activeUpload: null,
      createIds,
      metadataUploaded: true,
      progressTicks: Number(checkpoint.progressTicks ?? 0) + (madeProgress ? 1 : 0),
      consecutiveFailures: 0,
      totalFailures: Number(checkpoint.totalFailures ?? 0),
      generationAttempts: 0,
      retryCycleCount: 0,
      cooldownUntilMs: null,
      lastAlertAtMs: checkpoint.lastAlertAtMs ?? 0,
      lastOciCheckAtMs: checkpoint.pendingGenerationId && checkpoint.pendingGenerationId > activeGenerationId ? 0 : verifiedAtMs,
      lastVerifiedAtUtc: verifiedAtUtc,
      lastVerifiedAtMs: verifiedAtMs,
      lastKnownGoodGenerationId: activeGenerationId,
      health: 'HEALTHY',
      failedGenerations: checkpoint.failedGenerations ?? [],
    };
    await saveCheckpoint(completed);
    return makeResult('COMPLETE', { generationId: activeGenerationId, driveVerified: true, lastVerifiedAtUtc: verifiedAtUtc, lastKnownGoodGenerationId: activeGenerationId, health: 'HEALTHY' });
  } catch (err) {
    const code = err?.code || 'WORKER_SYNC_FAILED';
    if (code === 'STALE_LEASE_OWNER') return makeResult('BLOCKED', { errorCode: 'STALE_LEASE_OWNER' });
    if (code === 'SUBREQUEST_BUDGET_REACHED') {
      if (checkpoint) {
        checkpoint.completedKeys = Array.from(doneSet);
        checkpoint.verifiedPaths = Array.from(verifiedSet);
        checkpoint.repairPaths = Array.from(repairSet);
        if (madeProgress) {
          checkpoint.progressTicks = Number(checkpoint.progressTicks ?? 0) + 1;
          checkpoint.consecutiveFailures = 0;
        }
        await saveCheckpoint(checkpoint).catch(() => {});
      }
      return makeResult('IN_PROGRESS', { generationId: checkpoint?.generationId ?? null });
    }
    const isIntegrity = ['DRIVE_IMMUTABLE_CONFLICT', 'DRIVE_METADATA_CONFLICT', 'DRIVE_CHECKSUM_UNAVAILABLE', 'DRIVE_CHECKSUM_MISMATCH', 'OCI_SOURCE_CORRUPT'].includes(code);
    if (isIntegrity) {
      if (checkpoint) {
        checkpoint.consecutiveFailures = Number(checkpoint.consecutiveFailures ?? 0) + 1;
        checkpoint.totalFailures = Number(checkpoint.totalFailures ?? 0) + 1;
        const integCooldownMs = Math.min(cooldownMaxMs, cooldownBaseMs * (2 ** Math.min(4, Math.max(0, checkpoint.consecutiveFailures - 1))));
        checkpoint.status = 'DEGRADED';
        checkpoint.health = 'INTEGRITY_BLOCKED';
        checkpoint.lastErrorCode = code;
        checkpoint.cooldownUntilMs = nowFn() + integCooldownMs;
        checkpoint.completedKeys = Array.from(doneSet);
        checkpoint.verifiedPaths = Array.from(verifiedSet);
        checkpoint.repairPaths = Array.from(repairSet);
        await emitSanitizedAlert('REPLICA_INTEGRITY_BLOCKED', code, checkpoint.generationId, integCooldownMs);
        await saveCheckpoint(checkpoint).catch(() => {});
      }
      return makeResult('DEGRADED', { errorCode: code, health: 'INTEGRITY_BLOCKED', driveVerified: false });
    }
    if (code === 'QUOTA_EXCEEDED') {
      if (checkpoint) {
        checkpoint.consecutiveFailures = Number(checkpoint.consecutiveFailures ?? 0) + 1;
        checkpoint.totalFailures = Number(checkpoint.totalFailures ?? 0) + 1;
        await emitSanitizedAlert('CAPACITY_CEILING_EXCEEDED', 'QUOTA_EXCEEDED', checkpoint.generationId);
        await saveCheckpoint(checkpoint).catch(() => {});
      }
      return makeResult('QUOTA_EXCEEDED', { errorCode: 'QUOTA_EXCEEDED', health: 'DEGRADED' });
    }
    if (code === 'AUTH_REVOKED') {
      if (checkpoint) {
        checkpoint.consecutiveFailures = Number(checkpoint.consecutiveFailures ?? 0) + 1;
        checkpoint.totalFailures = Number(checkpoint.totalFailures ?? 0) + 1;
        checkpoint.health = 'FAILED';
        checkpoint.lastErrorCode = 'AUTH_REVOKED';
        checkpoint.status = 'COOLDOWN';
        checkpoint.cooldownUntilMs = nowFn() + cooldownBaseMs;
        await emitSanitizedAlert('DRIVE_AUTH_REVOKED', 'AUTH_REVOKED', checkpoint.generationId, cooldownBaseMs);
        await saveCheckpoint(checkpoint).catch(() => {});
      }
      return makeResult('AUTH_REVOKED', { errorCode: 'AUTH_REVOKED', health: 'FAILED' });
    }
    if (checkpoint) {
      checkpoint.completedKeys = Array.from(doneSet);
      checkpoint.verifiedPaths = Array.from(verifiedSet);
      checkpoint.repairPaths = Array.from(repairSet);
      checkpoint.consecutiveFailures = Number(checkpoint.consecutiveFailures ?? 0) + 1;
      checkpoint.totalFailures = Number(checkpoint.totalFailures ?? 0) + 1;
      checkpoint.lastErrorCode = code;
      checkpoint.health = 'DEGRADED';
      await saveCheckpoint(checkpoint).catch(() => {});
    }
    return makeResult('FAILED', { errorCode: code, health: 'DEGRADED' });
  } finally {
    await coordinator.releaseLease({ leaseToken, fencingEpoch }).catch(() => {});
  }
}

const worker = {
  async fetch() {
    return new Response(JSON.stringify({ error: 'NOT_FOUND' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  },
  async scheduled(_controller, env, ctx) {
    const promise = runOciToDriveSync(env);
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(promise);
    else await promise;
  },
};

export default worker;
