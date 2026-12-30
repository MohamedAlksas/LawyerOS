#!/usr/bin/env node
import crypto from 'node:crypto';
import { createCodedError, redactReplicationSecrets } from './common.mjs';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const TRANSIENT_ERROR_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const HEX_64_RE = /^[0-9a-f]{64}$/;

function rfc3986Encode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeCanonicalPath(pathname) {
  if (!pathname || pathname === '/') return '/';
  return pathname.split('/').map((seg) => rfc3986Encode(seg)).join('/');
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
  if (Number.isNaN(d.getTime())) {
    throw createCodedError('S3_INVALID_DATE', 'amzDate must be a valid Date or timestamp');
  }
  const amzDate = d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function decodeXmlEntities(raw) {
  return String(raw).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x')) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith('#')) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    return `&${ent};`;
  });
}

function extractXmlTag(xml, tagName) {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`);
  const match = re.exec(xml);
  return match ? decodeXmlEntities(match[1].trim()) : null;
}

function normalizeEtag(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^"|"$/g, '').trim().toLowerCase();
  return cleaned || null;
}

function parseListObjectsV2Xml(xml) {
  const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken');
  const keyCountRaw = extractXmlTag(xml, 'KeyCount');
  const contents = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const block = m[1];
    const key = extractXmlTag(block, 'Key');
    if (key === null) continue;
    const sizeRaw = extractXmlTag(block, 'Size');
    const sizeBytes = sizeRaw !== null ? Number(sizeRaw) : 0;
    const etagRaw = extractXmlTag(block, 'ETag');
    contents.push({
      key,
      sizeBytes: Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0,
      etag: normalizeEtag(etagRaw),
      lastModified: extractXmlTag(block, 'LastModified'),
    });
  }
  return {
    isTruncated,
    nextContinuationToken: nextContinuationToken || null,
    keyCount: keyCountRaw !== null ? Number(keyCountRaw) : contents.length,
    contents,
  };
}

function validateObjectKeyStrict(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw createCodedError('S3_INVALID_KEY', 'object key must be a non-empty string');
  }
  if (key.includes('\0') || key.includes('\\')) {
    throw createCodedError('S3_INVALID_KEY', 'object key contains forbidden character');
  }
  if (key.startsWith('/')) {
    throw createCodedError('S3_INVALID_KEY', 'object key must not start with "/"');
  }
  for (const seg of key.split('/')) {
    if (seg === '.' || seg === '..') {
      throw createCodedError('S3_INVALID_KEY', 'object key must not contain path traversal segments');
    }
  }
  return key;
}

function validateEndpointUrl(endpoint, allowLoopbackHttp) {
  let parsed;
  try {
    parsed = new URL(String(endpoint));
  } catch (err) {
    throw createCodedError('S3_INVALID_ENDPOINT', 'endpoint must be a valid URL', err);
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && allowLoopbackHttp === true && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed;
  }
  throw createCodedError(
    'S3_INSECURE_ENDPOINT',
    `endpoint protocol "${parsed.protocol}" is forbidden (https required; http loopback only when allowLoopbackHttp=true)`
  );
}

function toBufferBody(body) {
  if (body === null || body === undefined) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  throw createCodedError('S3_INVALID_BODY', 'body must be a Buffer, Uint8Array, or string');
}

export function signS3V4Request({
  method,
  url,
  region,
  service = 's3',
  accessKeyId,
  secretAccessKey,
  sessionToken = null,
  headers = {},
  payloadHash = null,
  body = null,
  amzDate = null,
} = {}) {
  if (!method || typeof method !== 'string') throw createCodedError('S3_SIGN_INVALID_INPUT', 'method is required');
  if (!url) throw createCodedError('S3_SIGN_INVALID_INPUT', 'url is required');
  if (!region || typeof region !== 'string') throw createCodedError('S3_SIGN_INVALID_INPUT', 'region is required');
  if (!accessKeyId || typeof accessKeyId !== 'string') throw createCodedError('S3_MISSING_CREDENTIALS', 'accessKeyId is required');
  if (!secretAccessKey || typeof secretAccessKey !== 'string') throw createCodedError('S3_MISSING_CREDENTIALS', 'secretAccessKey is required');

  const parsedUrl = url instanceof URL ? new URL(url.toString()) : new URL(String(url));
  const upperMethod = method.toUpperCase();
  const resolvedPayloadHash = payloadHash
    ? String(payloadHash).toLowerCase()
    : body !== null && body !== undefined
      ? sha256Hex(body)
      : EMPTY_SHA256;

  const formatted = typeof amzDate === 'string' && /^\d{8}T\d{6}Z$/.test(amzDate)
    ? { amzDate, dateStamp: amzDate.slice(0, 8) }
    : formatAmzDate(amzDate);

  const normalizedHeaders = new Map();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (v === undefined || v === null) continue;
    normalizedHeaders.set(k.toLowerCase().trim(), String(v).trim().replace(/\s+/g, ' '));
  }
  normalizedHeaders.set('host', parsedUrl.host);
  normalizedHeaders.set('x-amz-date', formatted.amzDate);
  normalizedHeaders.set('x-amz-content-sha256', resolvedPayloadHash);
  if (sessionToken) {
    normalizedHeaders.set('x-amz-security-token', String(sessionToken).trim());
  }

  const sortedHeaderNames = Array.from(normalizedHeaders.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = sortedHeaderNames.map((name) => `${name}:${normalizedHeaders.get(name)}\n`).join('');
  const signedHeaders = sortedHeaderNames.join(';');
  const canonicalUri = encodeCanonicalPath(parsedUrl.pathname);
  const canonicalQueryString = buildCanonicalQueryString(parsedUrl.searchParams);

  const canonicalRequest = [
    upperMethod,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    resolvedPayloadHash,
  ].join('\n');

  const scope = `${formatted.dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    formatted.amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, formatted.dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  normalizedHeaders.set('authorization', authorization);

  const outHeaders = {};
  for (const [k, v] of normalizedHeaders.entries()) outHeaders[k] = v;

  return {
    method: upperMethod,
    url: parsedUrl.toString(),
    headers: outHeaders,
    amzDate: formatted.amzDate,
    dateStamp: formatted.dateStamp,
    scope,
    signedHeaders,
    payloadHash: resolvedPayloadHash,
    authorization,
  };
}

function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const code = err.code || err.cause?.code;
  if (typeof code === 'string' && TRANSIENT_ERROR_CODES.has(code)) return true;
  return err instanceof TypeError;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createS3CompatClient(config = {}) {
  const {
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    sessionToken = null,
    service = 's3',
    allowLoopbackHttp = false,
    maxRetries = 3,
    baseBackoffMs = 150,
    maxBackoffMs = 5000,
    requestTimeoutMs = 30_000,
    beforeRequest = null,
    fetchImpl = globalThis.fetch,
    randomFn = Math.random,
    sleepFn = defaultSleep,
    nowFn = () => new Date(),
  } = config;

  if (!region || typeof region !== 'string' || !region.trim()) throw createCodedError('S3_INVALID_CONFIG', 'region is required');
  if (!bucket || typeof bucket !== 'string' || !/^[a-zA-Z0-9._-]{3,255}$/.test(bucket.trim())) {
    throw createCodedError('S3_INVALID_CONFIG', 'bucket name is required and must be valid');
  }
  if (!accessKeyId || typeof accessKeyId !== 'string' || !accessKeyId.trim()) {
    throw createCodedError('S3_MISSING_CREDENTIALS', 'accessKeyId is required');
  }
  if (!secretAccessKey || typeof secretAccessKey !== 'string' || !secretAccessKey.trim()) {
    throw createCodedError('S3_MISSING_CREDENTIALS', 'secretAccessKey is required');
  }
  if (typeof fetchImpl !== 'function') throw createCodedError('S3_INVALID_CONFIG', 'fetch implementation is required');
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
    throw createCodedError('S3_INVALID_CONFIG', 'maxRetries must be an integer between 0 and 10');
  }

  const baseUrl = validateEndpointUrl(endpoint, allowLoopbackHttp);
  const cleanBucket = bucket.trim();
  const cleanRegion = region.trim();
  const secretList = [secretAccessKey, accessKeyId, sessionToken].filter(Boolean);

  const metrics = {
    uploadBytes: 0,
    downloadBytes: 0,
    apiRequests: { total: 0, put: 0, get: 0, head: 0, list: 0 },
    retryCount: 0,
  };

  function redact(text) {
    return redactReplicationSecrets(String(text ?? ''), secretList);
  }

  function buildPathStyleUrl(key = '', query = {}) {
    const u = new URL(baseUrl.toString());
    const basePath = u.pathname.replace(/\/+$/, '');
    const keyPart = key ? `/${encodeCanonicalPath(key).replace(/^\/+/, '')}` : '';
    u.pathname = `${basePath}/${encodeURIComponent(cleanBucket)}${keyPart}`;
    u.search = '';
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    return u;
  }

  function backoffDelayMs(attempt) {
    const exp = Math.min(maxBackoffMs, baseBackoffMs * (2 ** attempt));
    const jitter = Math.floor(randomFn() * Math.max(1, Math.floor(exp * 0.5)));
    return Math.min(maxBackoffMs, exp + jitter);
  }

  async function executeSignedRequest({ op, method, url, headers = {}, body = null, payloadHash = null, allowStatuses = [] }) {
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (attempt > 0) {
        metrics.retryCount += 1;
        await sleepFn(backoffDelayMs(attempt - 1));
      }

      const signed = signS3V4Request({
        method,
        url,
        region: cleanRegion,
        service,
        accessKeyId,
        secretAccessKey,
        sessionToken,
        headers,
        body,
        payloadHash,
        amzDate: nowFn(),
      });

      const bodyBytes = op === 'put' && body && body.length > 0 ? body.length : 0;
      if (typeof beforeRequest === 'function') {
        // Pre-dispatch hook (e.g., atomic per-request budget gate). Errors MUST NOT be retried.
        await beforeRequest({ op, method, attempt, bodyBytes });
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(new Error('REQUEST_TIMEOUT')), requestTimeoutMs);

      metrics.apiRequests.total += 1;
      metrics.apiRequests[op] += 1;
      if (bodyBytes > 0) {
        metrics.uploadBytes += bodyBytes;
      }

      let response;
      try {
        response = await fetchImpl(signed.url, {
          method: signed.method,
          headers: signed.headers,
          body: signed.method === 'PUT' || signed.method === 'POST' ? body : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timeoutId);
        const safeMsg = redact(err instanceof Error ? err.message : String(err));
        lastError = createCodedError('S3_NETWORK_ERROR', `S3 ${op.toUpperCase()} network error: ${safeMsg}`);
        if (attempt < maxRetries && isTransientNetworkError(err)) continue;
        throw lastError;
      } finally {
        clearTimeout(timeoutId);
      }

      if (response.ok || allowStatuses.includes(response.status)) return response;

      let errText = '';
      try { errText = await response.text(); } catch { errText = ''; }
      const xmlCode = extractXmlTag(errText, 'Code');
      const safeSnippet = redact(xmlCode || errText.slice(0, 200) || response.statusText || 'ERROR');

      if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < maxRetries) {
        lastError = createCodedError('S3_HTTP_RETRYABLE', `S3 ${op.toUpperCase()} HTTP ${response.status}: ${safeSnippet}`);
        continue;
      }
      if (response.status === 409) {
        throw createCodedError('OBJECT_LOCKED_BY_RETENTION_POLICY', `S3 ${op.toUpperCase()} HTTP 409 retention/immutability conflict (${safeSnippet})`);
      }
      if (response.status === 412) {
        throw createCodedError('OBJECT_ALREADY_EXISTS', `S3 ${op.toUpperCase()} HTTP 412 precondition failed (${safeSnippet})`);
      }
      if (response.status === 401 || response.status === 403) {
        throw createCodedError('S3_ACCESS_DENIED', `S3 ${op.toUpperCase()} HTTP ${response.status} access denied (${safeSnippet})`);
      }
      if (response.status === 404) {
        throw createCodedError('S3_OBJECT_NOT_FOUND', `S3 ${op.toUpperCase()} HTTP 404 not found (${safeSnippet})`);
      }
      throw createCodedError('S3_REQUEST_FAILED', `S3 ${op.toUpperCase()} HTTP ${response.status} failed (${safeSnippet})`);
    }
    throw lastError ?? createCodedError('S3_REQUEST_FAILED', `S3 ${op.toUpperCase()} failed after retries`);
  }

  function extractMetadata(headers) {
    const metadata = {};
    headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower.startsWith('x-amz-meta-')) metadata[lower.slice('x-amz-meta-'.length)] = value;
    });
    return metadata;
  }

  return {
    endpoint: baseUrl.toString().replace(/\/+$/, ''),
    region: cleanRegion,
    bucket: cleanBucket,

    async headObject(key) {
      const validKey = validateObjectKeyStrict(key);
      const res = await executeSignedRequest({ op: 'head', method: 'HEAD', url: buildPathStyleUrl(validKey), allowStatuses: [404] });
      if (res.status === 404) return { exists: false, status: 404 };
      const lenRaw = res.headers.get('content-length');
      const sizeBytes = lenRaw !== null ? Number(lenRaw) : null;
      const etagRaw = res.headers.get('etag');
      return {
        exists: true,
        status: res.status,
        sizeBytes: sizeBytes !== null && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? sizeBytes : null,
        etag: normalizeEtag(etagRaw),
        contentType: res.headers.get('content-type') || null,
        lastModified: res.headers.get('last-modified') || null,
        metadata: extractMetadata(res.headers),
      };
    },

    async getObject(key, { range = null } = {}) {
      const validKey = validateObjectKeyStrict(key);
      const reqHeaders = {};
      if (range !== null && range !== undefined) {
        if (typeof range !== 'string' || !/^bytes=\d*-\d*$/.test(range.trim())) {
          throw createCodedError('S3_INVALID_RANGE', `invalid Range header "${String(range)}"`);
        }
        reqHeaders.range = range.trim();
      }
      const res = await executeSignedRequest({ op: 'get', method: 'GET', url: buildPathStyleUrl(validKey), headers: reqHeaders });
      const body = Buffer.from(await res.arrayBuffer());
      metrics.downloadBytes += body.length;
      const etagRaw = res.headers.get('etag');
      return {
        status: res.status,
        body,
        sizeBytes: body.length,
        etag: normalizeEtag(etagRaw),
        contentType: res.headers.get('content-type') || null,
        contentRange: res.headers.get('content-range') || null,
        metadata: extractMetadata(res.headers),
      };
    },

    async putObject(key, body, { contentType = 'application/octet-stream', metadata = {}, sha256Hex: expectedSha = null, ifNoneMatch = null } = {}) {
      const validKey = validateObjectKeyStrict(key);
      const buf = toBufferBody(body);
      const actualSha = sha256Hex(buf);
      if (expectedSha !== null && expectedSha !== undefined) {
        const normExpected = String(expectedSha).toLowerCase();
        if (!HEX_64_RE.test(normExpected)) throw createCodedError('S3_INVALID_CHECKSUM', 'sha256Hex must be a 64-char lowercase hex digest');
        if (normExpected !== actualSha) throw createCodedError('S3_CHECKSUM_MISMATCH', `upload body SHA-256 mismatch for "${validKey}"`);
      }

      const contentMd5Base64 = crypto.createHash('md5').update(buf).digest('base64');
      const reqHeaders = {
        'content-type': String(contentType),
        'content-length': String(buf.length),
        'content-md5': contentMd5Base64,
      };
      if (ifNoneMatch !== null && ifNoneMatch !== undefined) reqHeaders['if-none-match'] = String(ifNoneMatch);
      for (const [mk, mv] of Object.entries(metadata ?? {})) {
        if (mv === undefined || mv === null) continue;
        const cleanMetaKey = mk.toLowerCase().trim();
        if (!/^[a-z0-9_-]{1,64}$/.test(cleanMetaKey)) throw createCodedError('S3_INVALID_METADATA', `invalid metadata key "${mk}"`);
        reqHeaders[`x-amz-meta-${cleanMetaKey}`] = String(mv);
      }

      const res = await executeSignedRequest({
        op: 'put',
        method: 'PUT',
        url: buildPathStyleUrl(validKey),
        headers: reqHeaders,
        body: buf,
        payloadHash: actualSha,
      });
      await res.arrayBuffer().catch(() => {});
      const etagRaw = res.headers.get('etag');
      return {
        status: res.status,
        key: validKey,
        sizeBytes: buf.length,
        sha256: actualSha,
        etag: normalizeEtag(etagRaw),
        xAmzChecksumSha256: res.headers.get('x-amz-checksum-sha256') || null,
      };
    },

    async listObjectsV2({ prefix = '', continuationToken = null, maxKeys = 1000 } = {}) {
      if (typeof prefix !== 'string') throw createCodedError('S3_INVALID_KEY', 'prefix must be a string');
      if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
        throw createCodedError('S3_INVALID_CONFIG', 'maxKeys must be an integer between 1 and 1000');
      }
      const query = { 'list-type': '2', 'max-keys': String(maxKeys) };
      if (prefix) query.prefix = prefix;
      if (continuationToken) query['continuation-token'] = continuationToken;
      const res = await executeSignedRequest({ op: 'list', method: 'GET', url: buildPathStyleUrl('', query) });
      const xml = await res.text();
      metrics.downloadBytes += Buffer.byteLength(xml, 'utf8');
      const parsed = parseListObjectsV2Xml(xml);
      if (parsed.isTruncated && !parsed.nextContinuationToken) {
        throw createCodedError('OCI_LIST_PAGINATION_ERROR', 'truncated ListObjectsV2 response missing NextContinuationToken');
      }
      return parsed;
    },

    getMetrics() {
      return {
        uploadBytes: metrics.uploadBytes,
        downloadBytes: metrics.downloadBytes,
        apiRequests: { ...metrics.apiRequests },
        retryCount: metrics.retryCount,
      };
    },

    resetMetrics() {
      metrics.uploadBytes = 0;
      metrics.downloadBytes = 0;
      metrics.apiRequests.total = 0;
      metrics.apiRequests.put = 0;
      metrics.apiRequests.get = 0;
      metrics.apiRequests.head = 0;
      metrics.apiRequests.list = 0;
      metrics.retryCount = 0;
    },
  };
}
