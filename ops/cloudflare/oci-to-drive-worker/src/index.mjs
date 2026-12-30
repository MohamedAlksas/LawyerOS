// LawOffice OS T20 — Cloud-side OCI Object Storage (me-jeddah-1) -> Private Google Drive copier.
// Pure Web Standard ESM (zero node:* imports). Disabled by default; no public HTTP routes.

const DEFAULT_REGION = 'me-jeddah-1';
const DEFAULT_MAX_SUBREQUESTS = 36;
const HARD_MAX_SUBREQUESTS = 48;
const DEFAULT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_IDLE_RECHECK_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_GENERATION_ATTEMPTS = 50;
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

function createMemoryKv() {
  const map = new Map();
  return {
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
  };
}

function escapeDriveQueryValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function runOciToDriveSync(env = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const randomFn = deps.randomFn ?? Math.random;
  const kv = deps.kv ?? env.STATE_KV ?? createMemoryKv();
  const alertSender = deps.alertSender ?? null;

  let subrequestsUsed = 0;
  let ociApiRequestsUsed = 0;
  let driveApiRequestsUsed = 0;
  let oauthRequestsUsed = 0;
  let driveCreateRequests = 0;
  let kvReadsUsed = 0;
  let kvWritesUsed = 0;
  let ociBytesRead = 0;
  let driveBytesUploaded = 0;
  let uploadedObjects = 0;
  let uploadedMetadataObjects = 0;
  let skippedObjects = 0;
  let skippedMetadataObjects = 0;
  let checkpoint = null;
  let doneSet = null;

  const makeResult = (status, extra = {}) => ({
    status,
    generationId: extra.generationId ?? checkpoint?.generationId ?? null,
    errorCode: extra.errorCode ?? null,
    subrequestsUsed,
    ociApiRequestsUsed,
    driveApiRequestsUsed,
    oauthRequestsUsed,
    driveCreateRequests,
    kvReadsUsed,
    kvWritesUsed,
    ociBytesRead,
    driveBytesUploaded,
    uploadedObjects,
    uploadedMetadataObjects,
    skippedObjects,
    skippedMetadataObjects,
    replayNoop: uploadedObjects === 0 && uploadedMetadataObjects === 0,
    pendingGenerationId: extra.pendingGenerationId ?? checkpoint?.pendingGenerationId ?? null,
  });

  // R1-06: Zero-I/O disabled-by-default guard (before KV, OAuth, OCI, or Drive)
  if (String(env.WORKER_SYNC_ENABLED ?? 'false').trim().toLowerCase() !== 'true') {
    return makeResult('BLOCKED', { errorCode: 'WORKER_SYNC_DISABLED' });
  }
  for (const key of FORBIDDEN_ENV_SECRETS) {
    if (typeof env[key] === 'string' && env[key].trim().length > 0) {
      return makeResult('BLOCKED', { errorCode: 'FORBIDDEN_DECRYPTION_SECRET_IN_WORKER' });
    }
  }
  if (isTruthyRestoreMode(env.RESTORE_MODE)) {
    return makeResult('BLOCKED', { errorCode: 'RESTORE_MODE_ACTIVE' });
  }
  const rootFolderId = String(env.DRIVE_ROOT_FOLDER_ID || '').trim();
  if (!DRIVE_FOLDER_ID_RE.test(rootFolderId)) {
    return makeResult('BLOCKED', { errorCode: 'INVALID_DRIVE_ROOT_FOLDER_ID' });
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
    return makeResult('BLOCKED', { errorCode: 'INVALID_OCI_WORKER_CONFIG' });
  }

  const googleTokenEndpoint = String(env.GOOGLE_TOKEN_ENDPOINT || 'https://oauth2.googleapis.com/token').trim();
  const driveApiBase = String(env.GOOGLE_DRIVE_API_BASE_URL || 'https://www.googleapis.com/drive/v3').trim().replace(/\/+$/, '');
  const driveUploadBase = String(env.GOOGLE_DRIVE_UPLOAD_BASE_URL || 'https://www.googleapis.com/upload/drive/v3').trim().replace(/\/+$/, '');
  if (
    !isAllowedEndpoint(googleTokenEndpoint, allowLoopback) ||
    !isAllowedEndpoint(driveApiBase, allowLoopback) ||
    !isAllowedEndpoint(driveUploadBase, allowLoopback)
  ) {
    return makeResult('BLOCKED', { errorCode: 'INSECURE_GOOGLE_ENDPOINT' });
  }

  const maxSubrequests = Math.min(HARD_MAX_SUBREQUESTS, Math.max(4, Number(env.MAX_SUBREQUESTS_PER_RUN || DEFAULT_MAX_SUBREQUESTS)));
  const chunkSizeBytes = Math.max(256 * 1024, Number(env.CHUNK_SIZE_BYTES || DEFAULT_CHUNK_SIZE_BYTES));
  const maxRetries = Math.max(0, Math.min(5, Number(env.MAX_RETRIES ?? DEFAULT_MAX_RETRIES)));
  const idleRecheckIntervalMs = Math.max(0, Number(env.IDLE_RECHECK_INTERVAL_MS ?? DEFAULT_IDLE_RECHECK_INTERVAL_MS));
  const maxGenerationAttempts = Math.max(1, Number(env.MAX_GENERATION_ATTEMPTS ?? DEFAULT_MAX_GENERATION_ATTEMPTS));
  const requireHmac = String(env.REQUIRE_MANIFEST_HMAC || '').toLowerCase() === 'true';
  const hmacKey = env.REPLICATION_MANIFEST_HMAC_KEY || null;

  const LEASE_KEY = 't20:drive-sync:lease';
  const CHECKPOINT_KEY = 't20:drive-sync:checkpoint';

  // Read checkpoint first so idle ticks do zero outbound requests & zero KV writes!
  kvReadsUsed += 1;
  const rawCp = await kv.get(CHECKPOINT_KEY);
  checkpoint = rawCp ? JSON.parse(rawCp) : null;
  if (
    checkpoint?.status === 'COMPLETE' &&
    !checkpoint.pendingGenerationId &&
    typeof checkpoint.lastOciCheckAtMs === 'number' &&
    idleRecheckIntervalMs > 0 &&
    (nowFn() - checkpoint.lastOciCheckAtMs) < idleRecheckIntervalMs
  ) {
    return makeResult('NOOP_IDLE', { generationId: checkpoint.generationId });
  }

  const runId = `run-${nowFn()}-${Math.floor(randomFn() * 1e9)}`;
  kvReadsUsed += 1;
  const existingLeaseRaw = await kv.get(LEASE_KEY);
  if (existingLeaseRaw) {
    try {
      const lease = JSON.parse(existingLeaseRaw);
      if (lease?.expiresAtMs > nowFn()) {
        return makeResult('BLOCKED', { errorCode: 'SYNC_LEASE_ACTIVE' });
      }
    } catch {
      // ignore corrupt expired lease
    }
  }
  kvWritesUsed += 1;
  await kv.put(LEASE_KEY, JSON.stringify({ runId, expiresAtMs: nowFn() + DEFAULT_LEASE_TTL_MS }));

  let checkpointWritten = false;
  const saveCheckpointOnce = async (cp) => {
    if (checkpointWritten) return;
    checkpointWritten = true;
    kvWritesUsed += 1;
    await kv.put(CHECKPOINT_KEY, JSON.stringify(cp));
  };

  const hasBudget = (needed = 1) => (subrequestsUsed + needed) <= maxSubrequests;

  async function countedFetch(url, init, { kind = 'other' } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (attempt > 0) {
        await sleepFn(Math.min(1000, 50 * (2 ** (attempt - 1)) + Math.floor(randomFn() * 25)));
      }
      if (!hasBudget(1)) throw Object.assign(new Error('SUBREQUEST_BUDGET_REACHED'), { code: 'SUBREQUEST_BUDGET_REACHED' });
      subrequestsUsed += 1;
      if (kind === 'oci') ociApiRequestsUsed += 1;
      else if (kind === 'drive') driveApiRequestsUsed += 1;
      else if (kind === 'oauth') oauthRequestsUsed += 1;
      let res;
      try {
        res = await fetchImpl(url, init);
      } catch (err) {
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
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    const signed = await signOciS3V4WebCrypto({
      method,
      url: u,
      region,
      accessKeyId: ociAccessKeyId,
      secretAccessKey: ociSecretKey,
      headers: extraHeaders,
      amzDate: new Date(nowFn()),
    });
    return countedFetch(signed.url, { method: signed.method, headers: signed.headers }, { kind: 'oci' });
  }

  async function emitSanitizedAlert(code, errorCode = null, generationId = null) {
    if (alertSender) {
      await alertSender({ code, target: 'google_drive', errorCode, generationId, timestampUtc: new Date(nowFn()).toISOString() }).catch(() => {});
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
    if (res.status === 403 && text.includes('storageQuotaExceeded')) {
      throw Object.assign(new Error('QUOTA_EXCEEDED'), { code: 'QUOTA_EXCEEDED' });
    }
  }

  try {
    // 1. Discover latest completed generation on OCI when not actively mid-transfer
    const listCompletedOciGenerations = async () => {
      const completedIds = [];
      let continuationToken = null;
      do {
        const listRes = await ociRequest('GET', '', {
          'list-type': '2',
          prefix: 'generations/',
          'max-keys': '1000',
          ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
        });
        if (!listRes.ok) throw Object.assign(new Error('OCI_LIST_FAILED'), { code: `OCI_LIST_HTTP_${listRes.status}` });
        const xml = await listRes.text();
        ociBytesRead += encoder.encode(xml).length;
        const page = parseListV2Xml(xml);
        for (const item of page.contents) {
          const m = /^generations\/(gen-\d{8}T\d{6}Z-[0-9a-f]{8})\/COMPLETE\.json$/.exec(item.key);
          if (m) completedIds.push(m[1]);
        }
        continuationToken = page.isTruncated ? page.nextContinuationToken : null;
      } while (continuationToken);
      completedIds.sort();
      return completedIds;
    };

    let generationId = checkpoint?.status === 'IN_PROGRESS' ? checkpoint.generationId : null;
    let pendingGenerationId = checkpoint?.pendingGenerationId ?? null;
    let generationAttempts = checkpoint?.status === 'IN_PROGRESS' ? Number(checkpoint.generationAttempts ?? 0) + 1 : 1;
    doneSet = new Set(checkpoint?.completedKeys ?? []);

    if (!generationId) {
      const completedIds = await listCompletedOciGenerations();
      if (completedIds.length === 0) {
        return makeResult('BLOCKED', { errorCode: 'NO_COMPLETED_GENERATION' });
      }
      const latestId = completedIds[completedIds.length - 1];
      if (
        checkpoint?.status === 'COMPLETE' &&
        checkpoint?.metadataUploaded === true &&
        latestId === checkpoint.generationId
      ) {
        checkpoint.lastOciCheckAtMs = nowFn();
        checkpoint.pendingGenerationId = null;
        await saveCheckpointOnce(checkpoint);
        return makeResult('COMPLETE', { generationId: latestId, pendingGenerationId: null });
      }
      if (pendingGenerationId && completedIds.includes(pendingGenerationId) && pendingGenerationId > (checkpoint?.generationId ?? '')) {
        generationId = latestId;
        pendingGenerationId = null;
      } else {
        generationId = latestId;
      }
      doneSet = new Set();
      checkpoint = {
        status: 'IN_PROGRESS',
        generationId,
        pendingGenerationId: null,
        generationAttempts: 1,
        completedKeys: [],
        activeUpload: null,
        metadataUploaded: false,
        lastOciCheckAtMs: nowFn(),
      };
    }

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
        await emitSanitizedAlert('DRIVE_AUTH_REVOKED', 'AUTH_REVOKED', checkpoint?.generationId ?? null);
        return makeResult('AUTH_REVOKED', { errorCode: 'AUTH_REVOKED' });
      }
      return makeResult('FAILED', { errorCode: 'DRIVE_TOKEN_REFRESH_FAILED' });
    }
    if (!tokenRes.ok) return makeResult('FAILED', { errorCode: `DRIVE_TOKEN_HTTP_${tokenRes.status}` });
    const tokenJson = await tokenRes.json();
    const accessToken = tokenJson.access_token;
    if (!accessToken) return makeResult('AUTH_REVOKED', { errorCode: 'DRIVE_ACCESS_TOKEN_MISSING' });

    if (generationAttempts > maxGenerationAttempts) {
      await emitSanitizedAlert('REPLICA_DELIVERY_FAILED', 'GENERATION_ATTEMPTS_EXCEEDED', generationId);
      return makeResult('FAILED', { errorCode: 'GENERATION_ATTEMPTS_EXCEEDED', generationId });
    }
    checkpoint.generationAttempts = generationAttempts;
    if (generationAttempts > 1 && hasBudget(6) && (nowFn() - Number(checkpoint.lastOciCheckAtMs ?? 0)) >= idleRecheckIntervalMs) {
      const completedIds = await listCompletedOciGenerations();
      checkpoint.lastOciCheckAtMs = nowFn();
      const latest = completedIds[completedIds.length - 1] ?? null;
      if (latest && latest > generationId) {
        pendingGenerationId = latest;
        checkpoint.pendingGenerationId = latest;
      }
    }

    const completeRes = await ociRequest('GET', `generations/${generationId}/COMPLETE.json`);
    if (!completeRes.ok) throw Object.assign(new Error('OCI_GET_COMPLETE_FAILED'), { code: 'OCI_GET_COMPLETE_FAILED' });
    const completeText = await completeRes.text();
    ociBytesRead += encoder.encode(completeText).length;

    const manifestRes = await ociRequest('GET', `generations/${generationId}/manifest.json`);
    if (!manifestRes.ok) throw Object.assign(new Error('OCI_GET_MANIFEST_FAILED'), { code: 'OCI_GET_MANIFEST_FAILED' });
    const manifestText = await manifestRes.text();
    ociBytesRead += encoder.encode(manifestText).length;

    const completeMarker = JSON.parse(completeText);
    const manifest = JSON.parse(manifestText);
    await verifyManifestAndMarker(manifest, completeMarker, { hmacKey, requireHmac });

    // R1-05: Query ALL non-trashed Drive objects matching diwanRepoPath inside rootFolderId (paginated)
    async function findAllDriveObjectsByRepoPath(repoPath) {
      const q = `'${escapeDriveQueryValue(rootFolderId)}' in parents and trashed = false and appProperties has { key='diwanRepoPath' and value='${escapeDriveQueryValue(repoPath)}' }`;
      const all = [];
      let pageToken = null;
      do {
        const url = `${driveApiBase}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,size,sha256Checksum,parents,appProperties)${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const res = await countedFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } }, { kind: 'drive' });
        if (!res.ok) {
          checkDriveError(res, await res.text().catch(() => ''));
          throw Object.assign(new Error('DRIVE_LIST_FAILED'), { code: `DRIVE_LIST_HTTP_${res.status}` });
        }
        const data = await res.json();
        for (const f of data.files ?? []) all.push(f);
        pageToken = data.nextPageToken || null;
      } while (pageToken);
      return all;
    }

    function validateExistingDriveMatches(matches, { sizeBytes, sha256, isMetadata = false }) {
      if (matches.length === 0) return null;
      const conflictCode = isMetadata ? 'DRIVE_METADATA_CONFLICT' : 'DRIVE_IMMUTABLE_CONFLICT';
      for (const f of matches) {
        const sizeOk = Number(f.size) === sizeBytes;
        const propSha = f.appProperties?.diwanSha256 ? String(f.appProperties.diwanSha256).toLowerCase() : null;
        const propOk = !propSha || propSha === sha256;
        const checksumOk = !f.sha256Checksum || String(f.sha256Checksum).toLowerCase() === sha256;
        if (!sizeOk || !propOk || !checksumOk) {
          throw Object.assign(new Error(conflictCode), { code: conflictCode });
        }
      }
      return matches[0];
    }

    async function deleteBadUploadById(fileId) {
      if (!fileId || !hasBudget(1)) return;
      await countedFetch(`${driveApiBase}/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      }, { kind: 'drive' }).catch(() => {});
    }

    async function ensureMetadataFileIdempotent({ repoPath, name, contentBytes }) {
      const sha256 = await sha256BytesHex(contentBytes);
      const matches = await findAllDriveObjectsByRepoPath(repoPath);
      const existing = validateExistingDriveMatches(matches, { sizeBytes: contentBytes.length, sha256, isMetadata: true });
      if (existing) {
        skippedMetadataObjects += 1;
        return existing;
      }
      driveCreateRequests += 1;
      const initRes = await countedFetch(`${driveUploadBase}/files?uploadType=resumable&fields=id,name,size,sha256Checksum,md5Checksum,parents,appProperties`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'application/json',
          'X-Upload-Content-Length': String(contentBytes.length),
        },
        body: JSON.stringify({
          name,
          parents: [rootFolderId],
          appProperties: { diwanRepoPath: repoPath, diwanSha256: sha256, diwanGenerationId: generationId },
        }),
      }, { kind: 'drive' });
      if (!initRes.ok) {
        checkDriveError(initRes, await initRes.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_INIT_FAILED'), { code: `DRIVE_INIT_HTTP_${initRes.status}` });
      }
      const sessionUrl = initRes.headers.get('location');
      if (!sessionUrl) throw Object.assign(new Error('DRIVE_MISSING_SESSION'), { code: 'DRIVE_MISSING_SESSION' });
      const putRes = await countedFetch(sessionUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'Content-Range': `bytes 0-${contentBytes.length - 1}/${contentBytes.length}` },
        body: contentBytes,
      }, { kind: 'drive' });
      if (!putRes.ok) {
        checkDriveError(putRes, await putRes.text().catch(() => ''));
        throw Object.assign(new Error('DRIVE_PUT_FAILED'), { code: `DRIVE_PUT_HTTP_${putRes.status}` });
      }
      driveBytesUploaded += contentBytes.length;
      const created = await putRes.json();
      const sizeOk = Number(created.size) === contentBytes.length;
      const shaOk = !created.sha256Checksum || String(created.sha256Checksum).toLowerCase() === sha256;
      if (!sizeOk || !shaOk) {
        await deleteBadUploadById(created.id);
        throw Object.assign(new Error('DRIVE_CHECKSUM_MISMATCH'), { code: 'DRIVE_CHECKSUM_MISMATCH' });
      }
      uploadedMetadataObjects += 1;
      return created;
    }

    for (const obj of manifest.objects) {
      const repoPath = `repo/${obj.path}`;
      if (doneSet.has(repoPath)) { skippedObjects += 1; continue; }
      if (!hasBudget(3)) {
        checkpoint.completedKeys = Array.from(doneSet);
        await saveCheckpointOnce(checkpoint);
        return makeResult('IN_PROGRESS', { generationId, pendingGenerationId });
      }

      if (!(checkpoint.activeUpload && checkpoint.activeUpload.repoPath === repoPath)) {
        const matches = await findAllDriveObjectsByRepoPath(repoPath);
        const existing = validateExistingDriveMatches(matches, { sizeBytes: obj.sizeBytes, sha256: obj.sha256, isMetadata: false });
        if (existing) {
          doneSet.add(repoPath);
          checkpoint.completedKeys = Array.from(doneSet);
          skippedObjects += 1;
          continue;
        }
        driveCreateRequests += 1;
        const initRes = await countedFetch(`${driveUploadBase}/files?uploadType=resumable&fields=id,name,size,sha256Checksum,md5Checksum,parents,appProperties`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': 'application/octet-stream',
            'X-Upload-Content-Length': String(obj.sizeBytes),
          },
          body: JSON.stringify({
            name: repoPath.replace(/\//g, '__'),
            parents: [rootFolderId],
            appProperties: { diwanRepoPath: repoPath, diwanSha256: obj.sha256, diwanGenerationId: generationId },
          }),
        }, { kind: 'drive' });
        if (!initRes.ok) {
          checkDriveError(initRes, await initRes.text().catch(() => ''));
          throw Object.assign(new Error('DRIVE_INIT_FAILED'), { code: `DRIVE_INIT_HTTP_${initRes.status}` });
        }
        const sessionUrl = initRes.headers.get('location');
        if (!sessionUrl) throw Object.assign(new Error('DRIVE_MISSING_SESSION'), { code: 'DRIVE_MISSING_SESSION' });
        checkpoint.activeUpload = { repoPath, sha256: obj.sha256, sizeBytes: obj.sizeBytes, offset: 0, sessionUrl };
      }

      while (checkpoint.activeUpload && checkpoint.activeUpload.repoPath === repoPath) {
        if (!hasBudget(2)) {
          checkpoint.completedKeys = Array.from(doneSet);
          await saveCheckpointOnce(checkpoint);
          return makeResult('IN_PROGRESS', { generationId, pendingGenerationId });
        }
        const offset = checkpoint.activeUpload.offset;
        const end = Math.min(obj.sizeBytes - 1, offset + chunkSizeBytes - 1);
        const ociRes = await ociRequest('GET', repoPath, {}, { Range: `bytes=${offset}-${end}` });
        if (!ociRes.ok && ociRes.status !== 206) throw Object.assign(new Error('OCI_RANGE_FAILED'), { code: `OCI_GET_HTTP_${ociRes.status}` });
        const chunkBytes = new Uint8Array(await ociRes.arrayBuffer());
        ociBytesRead += chunkBytes.length;

        const putRes = await countedFetch(checkpoint.activeUpload.sessionUrl, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream', 'Content-Range': `bytes ${offset}-${offset + chunkBytes.length - 1}/${obj.sizeBytes}` },
          body: chunkBytes,
        }, { kind: 'drive' });
        if (putRes.status === 404 || putRes.status === 410) {
          checkpoint.activeUpload = null;
          checkpoint.completedKeys = Array.from(doneSet);
          await saveCheckpointOnce(checkpoint);
          return makeResult('IN_PROGRESS', { generationId, pendingGenerationId, errorCode: 'DRIVE_SESSION_EXPIRED_RESET' });
        }
        if (putRes.status === 308) {
          driveBytesUploaded += chunkBytes.length;
          const nextOffset = parseResumeRangeOffset(putRes.headers.get('range'));
          checkpoint.activeUpload.offset = nextOffset > 0 ? nextOffset : offset + chunkBytes.length;
          continue;
        }
        if (!putRes.ok) {
          checkDriveError(putRes, await putRes.text().catch(() => ''));
          throw Object.assign(new Error('DRIVE_CHUNK_FAILED'), { code: `DRIVE_PUT_HTTP_${putRes.status}` });
        }
        driveBytesUploaded += chunkBytes.length;
        const created = await putRes.json();
        const sizeOk = Number(created.size) === obj.sizeBytes;
        const shaOk = !created.sha256Checksum || String(created.sha256Checksum).toLowerCase() === obj.sha256;
        if (!sizeOk || !shaOk) {
          await deleteBadUploadById(created.id);
          checkpoint.activeUpload = null;
          throw Object.assign(new Error('DRIVE_CHECKSUM_MISMATCH'), { code: 'DRIVE_CHECKSUM_MISMATCH' });
        }
        doneSet.add(repoPath);
        checkpoint.completedKeys = Array.from(doneSet);
        checkpoint.activeUpload = null;
        uploadedObjects += 1;
      }
    }

    if (!hasBudget(6)) {
      checkpoint.completedKeys = Array.from(doneSet);
      await saveCheckpointOnce(checkpoint);
      return makeResult('IN_PROGRESS', { generationId, pendingGenerationId });
    }

    await ensureMetadataFileIdempotent({
      repoPath: `generations/${generationId}/manifest.json`,
      name: `generations__${generationId}__manifest.json`,
      contentBytes: encoder.encode(manifestText),
    });
    await ensureMetadataFileIdempotent({
      repoPath: `generations/${generationId}/COMPLETE.json`,
      name: `generations__${generationId}__COMPLETE.json`,
      contentBytes: encoder.encode(completeText),
    });

    await saveCheckpointOnce({
      status: 'COMPLETE',
      generationId,
      pendingGenerationId: pendingGenerationId && pendingGenerationId > generationId ? pendingGenerationId : null,
      generationAttempts: 0,
      completedAtUtc: new Date(nowFn()).toISOString(),
      lastOciCheckAtMs: pendingGenerationId && pendingGenerationId > generationId ? 0 : nowFn(),
      completedKeys: Array.from(doneSet),
      activeUpload: null,
      metadataUploaded: true,
    });

    return makeResult('COMPLETE', { generationId, pendingGenerationId });
  } catch (err) {
    const code = err?.code || 'WORKER_SYNC_FAILED';
    if (checkpoint) {
      if (doneSet && checkpoint.status === 'IN_PROGRESS') {
        checkpoint.completedKeys = Array.from(doneSet);
      }
      await saveCheckpointOnce(checkpoint).catch(() => {});
    }
    if (code === 'SUBREQUEST_BUDGET_REACHED') {
      return makeResult('IN_PROGRESS', { generationId: checkpoint?.generationId ?? null });
    }
    if (code === 'QUOTA_EXCEEDED') {
      await emitSanitizedAlert('CAPACITY_CEILING_EXCEEDED', 'QUOTA_EXCEEDED', checkpoint?.generationId ?? null);
      return makeResult('QUOTA_EXCEEDED', { errorCode: 'QUOTA_EXCEEDED' });
    }
    if (code === 'AUTH_REVOKED') {
      await emitSanitizedAlert('DRIVE_AUTH_REVOKED', 'AUTH_REVOKED', checkpoint?.generationId ?? null);
      return makeResult('AUTH_REVOKED', { errorCode: 'AUTH_REVOKED' });
    }
    return makeResult('FAILED', { errorCode: code });
  } finally {
    await kv.delete(LEASE_KEY).catch(() => {});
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
