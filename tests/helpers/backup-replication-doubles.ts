import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const GENERATION_ID_RE = /^gen-\d{8}T\d{6}Z-[0-9a-f]{8}$/;

function sha256Hex(buf: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function md5Hex(buf: Buffer): string {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function rfc3986Encode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeCanonicalPath(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname.split('/').map((seg) => rfc3986Encode(seg)).join('/');
}

function buildCanonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function s3ErrorXml(code: string, message: string, resource = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message><Resource>${escapeXml(resource)}</Resource></Error>`;
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function listenLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'));
}

function matchesPattern(target: string, pattern: string | RegExp): boolean {
  return typeof pattern === 'string' ? target.includes(pattern) : pattern.test(target);
}

export interface OciKeyPair {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface OciObjectRecord {
  key: string;
  body: Buffer;
  contentType: string;
  etag: string;
  metadata: Record<string, string>;
  lastModified: string;
  retained: boolean;
}

export interface OciRequestLogEntry {
  method: string;
  path: string;
  query: string;
  identity: string | null;
  status: number;
}

export interface OciDoubleOptions {
  bucket?: string;
  region?: string;
  writerKey: OciKeyPair;
  readerKey: OciKeyPair;
  retentionEnabled?: boolean;
  storageLimitBytes?: number | null;
}

export interface OciDoubleMetrics {
  storageBytes: number;
  objectCount: number;
  uploadBytes: number;
  downloadBytes: number;
  apiRequests: {
    total: number;
    byMethod: Record<string, number>;
    byIdentity: Record<string, number>;
  };
}

export interface OciDoubleHandle {
  url: string;
  port: number;
  bucket: string;
  region: string;
  objects: Map<string, OciObjectRecord>;
  requestLog: OciRequestLogEntry[];
  clearRequestLog: () => void;
  getMetrics: () => OciDoubleMetrics;
  resetMetrics: () => void;
  wipeAllObjects: () => void;
  deleteObject: (key: string) => boolean;
  replaceObjectSameSizeWrongContent: (key: string) => boolean;
  setMaxListKeys: (n: number | null) => void;
  injectTruncatedPaginationOnce: () => void;
  injectMetadataHeaderOverride: (key: string, metaPatch: Record<string, string | null>) => void;
  injectMissingPutEtagOnce: (pathPattern?: string | RegExp) => void;
  injectMalformedPutEtagOnce: (etag: string, pathPattern?: string | RegExp) => void;
  injectDeleteAfterPutOnce: (pathPattern?: string | RegExp) => void;
  setRetentionEnabled: (enabled: boolean) => void;
  setStorageLimitBytes: (limit: number | null) => void;
  injectStatusOnce: (method: string, pathPattern: string | RegExp, status: number, body?: string) => void;
  injectTruncateOnce: (pathPattern: string | RegExp, bytes: number) => void;
  corruptObject: (key: string) => void;
  close: () => Promise<void>;
}

export async function startOciObjectStorageDouble(opts: OciDoubleOptions): Promise<OciDoubleHandle> {
  const bucket = opts.bucket ?? 'diwan-pilot-backups-encrypted';
  const region = opts.region ?? 'me-jeddah-1';
  const objects = new Map<string, OciObjectRecord>();
  const requestLog: OciRequestLogEntry[] = [];
  let retentionEnabled = Boolean(opts.retentionEnabled);
  let storageLimitBytes: number | null = opts.storageLimitBytes ?? null;
  let maxListKeysOverride: number | null = null;
  let injectTruncatedListOnce = false;
  const metaOverrides = new Map<string, Record<string, string | null>>();

  let uploadBytes = 0;
  let downloadBytes = 0;
  let apiTotal = 0;
  const byMethod: Record<string, number> = {};
  const byIdentity: Record<string, number> = {};

  const statusFaults: Array<{ method: string; pattern: string | RegExp; status: number; body?: string }> = [];
  const truncateFaults: Array<{ pattern: string | RegExp; bytes: number }> = [];
  const missingPutEtagFaults: Array<{ pattern: string | RegExp }> = [];
  const malformedPutEtagFaults: Array<{ pattern: string | RegExp; etag: string }> = [];
  const deleteAfterPutFaults: Array<{ pattern: string | RegExp }> = [];

  const getStorageBytes = (): number => {
    let total = 0;
    for (const rec of objects.values()) total += rec.body.length;
    return total;
  };

  function verifySigV4(
    req: http.IncomingMessage,
    parsedUrl: URL,
    bodyBuf: Buffer
  ): { ok: true; identity: 'backup-writer' | 'backup-reader' } | { ok: false; code: string; message: string } {
    const authHeader = String(req.headers.authorization || '');
    const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)$/i.exec(authHeader);
    if (!m) {
      return { ok: false, code: 'InvalidSecurity', message: 'Missing or malformed AWS4-HMAC-SHA256 Authorization header' };
    }
    const [, accessKeyId, dateStamp, reqRegion, reqService, signedHeadersRaw, providedSig] = m;
    if (reqRegion !== region || reqService !== 's3') {
      return { ok: false, code: 'AuthorizationHeaderMalformed', message: `Expected region=${region}, service=s3` };
    }
    let identity: 'backup-writer' | 'backup-reader' | null = null;
    let secretKey = '';
    if (accessKeyId === opts.writerKey.accessKeyId) {
      identity = 'backup-writer';
      secretKey = opts.writerKey.secretAccessKey;
    } else if (accessKeyId === opts.readerKey.accessKeyId) {
      identity = 'backup-reader';
      secretKey = opts.readerKey.secretAccessKey;
    } else {
      return { ok: false, code: 'InvalidAccessKeyId', message: 'Unknown Customer Secret Key' };
    }

    const amzDate = String(req.headers['x-amz-date'] || '');
    if (!amzDate || !amzDate.startsWith(dateStamp)) {
      return { ok: false, code: 'RequestTimeTooSkewed', message: 'Missing or mismatched x-amz-date header' };
    }
    const payloadHash = String(req.headers['x-amz-content-sha256'] || '');
    if (!payloadHash) {
      return { ok: false, code: 'XAmzContentSHA256Mismatch', message: 'Missing x-amz-content-sha256 header' };
    }
    if (payloadHash !== 'UNSIGNED-PAYLOAD') {
      const actualHash = bodyBuf.length === 0 ? EMPTY_SHA256 : sha256Hex(bodyBuf);
      if (actualHash !== payloadHash.toLowerCase()) {
        return { ok: false, code: 'XAmzContentSHA256Mismatch', message: 'Payload SHA-256 mismatch' };
      }
    }

    const headerNames = signedHeadersRaw.split(';').map((h) => h.trim().toLowerCase());
    const canonicalHeaders = headerNames.map((name) => {
      const raw = req.headers[name];
      const val = Array.isArray(raw) ? raw.join(',') : String(raw ?? '');
      return `${name}:${val.trim().replace(/\s+/g, ' ')}\n`;
    }).join('');

    const canonicalRequest = [
      String(req.method || 'GET').toUpperCase(),
      encodeCanonicalPath(parsedUrl.pathname),
      buildCanonicalQueryString(parsedUrl.searchParams),
      canonicalHeaders,
      headerNames.join(';'),
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const expectedSig = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    if (!timingSafeHexEqual(expectedSig, providedSig)) {
      return { ok: false, code: 'SignatureDoesNotMatch', message: 'AWS4-HMAC-SHA256 signature verification failed' };
    }
    return { ok: true, identity };
  }

  const server = http.createServer(async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    let logIdentity: string | null = null;
    const send = (status: number, headers: Record<string, string>, payload?: Buffer | string) => {
      requestLog.push({ method, path: parsedUrl.pathname, query: parsedUrl.search, identity: logIdentity, status });
      res.writeHead(status, headers);
      res.end(payload);
    };

    try {
      const bodyBuf = await readRawBody(req);
      apiTotal += 1;
      byMethod[method] = (byMethod[method] ?? 0) + 1;

      const faultIdx = statusFaults.findIndex(
        (f) => (f.method === '*' || f.method === method) && matchesPattern(parsedUrl.pathname + parsedUrl.search, f.pattern)
      );
      if (faultIdx !== -1) {
        const fault = statusFaults.splice(faultIdx, 1)[0];
        send(fault.status, { 'content-type': 'application/xml' }, fault.body ?? s3ErrorXml('InjectedFault', `Injected HTTP ${fault.status}`, parsedUrl.pathname));
        return;
      }

      const auth = verifySigV4(req, parsedUrl, bodyBuf);
      if (!auth.ok) {
        send(403, { 'content-type': 'application/xml' }, s3ErrorXml(auth.code, auth.message, parsedUrl.pathname));
        return;
      }
      logIdentity = auth.identity;
      byIdentity[auth.identity] = (byIdentity[auth.identity] ?? 0) + 1;

      const bucketPrefix = `/${encodeURIComponent(bucket)}`;
      const decodedPath = decodeURIComponent(parsedUrl.pathname);
      if (decodedPath !== `/${bucket}` && !decodedPath.startsWith(`/${bucket}/`) && !parsedUrl.pathname.startsWith(`${bucketPrefix}/`) && parsedUrl.pathname !== bucketPrefix) {
        send(404, { 'content-type': 'application/xml' }, s3ErrorXml('NoSuchBucket', 'Bucket not found', parsedUrl.pathname));
        return;
      }
      const key = decodedPath.length > bucket.length + 2 ? decodedPath.slice(bucket.length + 2) : '';

      if (method === 'GET' && key === '' && parsedUrl.searchParams.get('list-type') === '2') {
        const prefix = parsedUrl.searchParams.get('prefix') ?? '';
        const reqMaxKeys = Math.max(1, Math.min(1000, Number(parsedUrl.searchParams.get('max-keys') ?? '1000')));
        const maxKeys = maxListKeysOverride !== null ? Math.min(reqMaxKeys, maxListKeysOverride) : reqMaxKeys;
        const token = parsedUrl.searchParams.get('continuation-token');
        const allKeys = Array.from(objects.keys())
          .filter((k) => !prefix || k.startsWith(prefix))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const startIdx = token ? Math.max(0, Number(token)) : 0;
        const slice = allKeys.slice(startIdx, startIdx + maxKeys);
        let isTruncated = startIdx + maxKeys < allKeys.length;
        let nextToken: string | null = isTruncated ? String(startIdx + maxKeys) : null;
        if (injectTruncatedListOnce) {
          injectTruncatedListOnce = false;
          isTruncated = true;
          nextToken = null;
        }
        const itemsXml = slice.map((k) => {
          const rec = objects.get(k)!;
          return `<Contents><Key>${escapeXml(rec.key)}</Key><LastModified>${escapeXml(rec.lastModified)}</LastModified><ETag>"${escapeXml(rec.etag)}"</ETag><Size>${rec.body.length}</Size></Contents>`;
        }).join('');
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${slice.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>${nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : ''}${itemsXml}</ListBucketResult>`;
        const xmlBuf = Buffer.from(xml, 'utf8');
        downloadBytes += xmlBuf.length;
        send(200, { 'content-type': 'application/xml', 'content-length': String(xmlBuf.length) }, xmlBuf);
        return;
      }

      if (!key) {
        send(400, { 'content-type': 'application/xml' }, s3ErrorXml('InvalidRequest', 'Object key required', parsedUrl.pathname));
        return;
      }

      if (method === 'PUT') {
        if (auth.identity !== 'backup-writer') {
          send(403, { 'content-type': 'application/xml' }, s3ErrorXml('AccessDenied', 'backup-reader is read-only', key));
          return;
        }
        const existing = objects.get(key);
        if (existing) {
          if (req.headers['if-none-match'] === '*') {
            send(412, { 'content-type': 'application/xml' }, s3ErrorXml('PreconditionFailed', 'Object already exists', key));
            return;
          }
          if (retentionEnabled || existing.retained) {
            send(409, { 'content-type': 'application/xml' }, s3ErrorXml('ObjectLockedByBucketPolicy', 'Bucket retention rule blocks overwrite', key));
            return;
          }
          send(403, { 'content-type': 'application/xml' }, s3ErrorXml('AccessDenied', 'backup-writer IAM policy forbids OBJECT_OVERWRITE', key));
          return;
        }
        if (storageLimitBytes !== null && getStorageBytes() + bodyBuf.length > storageLimitBytes) {
          send(507, { 'content-type': 'application/xml' }, s3ErrorXml('QuotaExceeded', 'Simulated OCI storage limit exceeded', key));
          return;
        }
        const contentMd5 = req.headers['content-md5'];
        if (contentMd5 !== undefined) {
          const expectedMd5B64 = crypto.createHash('md5').update(bodyBuf).digest('base64');
          if (String(contentMd5).trim() !== expectedMd5B64) {
            send(400, { 'content-type': 'application/xml' }, s3ErrorXml('BadDigest', 'Content-MD5 mismatch', key));
            return;
          }
        }
        const metadata: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(req.headers)) {
          if (hk.startsWith('x-amz-meta-') && hv !== undefined) {
            metadata[hk.slice('x-amz-meta-'.length)] = Array.isArray(hv) ? hv.join(',') : String(hv);
          }
        }
        const etag = md5Hex(bodyBuf).toLowerCase();
        objects.set(key, {
          key,
          body: Buffer.from(bodyBuf),
          contentType: String(req.headers['content-type'] || 'application/octet-stream'),
          etag,
          metadata,
          lastModified: new Date().toISOString(),
          retained: retentionEnabled,
        });
        uploadBytes += bodyBuf.length;

        const delIdx = deleteAfterPutFaults.findIndex((f) => matchesPattern(key, f.pattern));
        if (delIdx !== -1) {
          deleteAfterPutFaults.splice(delIdx, 1);
          objects.delete(key);
        }

        const outPutHeaders: Record<string, string> = { 'content-length': '0' };
        const missIdx = missingPutEtagFaults.findIndex((f) => matchesPattern(key, f.pattern));
        const malIdx = malformedPutEtagFaults.findIndex((f) => matchesPattern(key, f.pattern));
        if (missIdx !== -1) {
          missingPutEtagFaults.splice(missIdx, 1);
        } else if (malIdx !== -1) {
          const mal = malformedPutEtagFaults.splice(malIdx, 1)[0];
          outPutHeaders.ETag = `"${mal.etag}"`;
        } else {
          outPutHeaders.ETag = `"${etag}"`;
        }
        send(200, outPutHeaders);
        return;
      }

      if (method === 'DELETE') {
        const existing = objects.get(key);
        if (existing && (retentionEnabled || existing.retained)) {
          send(409, { 'content-type': 'application/xml' }, s3ErrorXml('ObjectLockedByBucketPolicy', 'Bucket retention rule blocks delete', key));
          return;
        }
        send(403, { 'content-type': 'application/xml' }, s3ErrorXml('AccessDenied', `${auth.identity} IAM policy forbids OBJECT_DELETE`, key));
        return;
      }

      if (method === 'HEAD' || method === 'GET') {
        if (method === 'GET' && auth.identity === 'backup-writer') {
          send(403, { 'content-type': 'application/xml' }, s3ErrorXml('AccessDenied', 'backup-writer IAM policy forbids OBJECT_READ', key));
          return;
        }
        const rec = objects.get(key);
        if (!rec) {
          send(404, { 'content-type': 'application/xml' }, s3ErrorXml('NoSuchKey', 'Object not found', key));
          return;
        }
        const mergedMeta: Record<string, string> = { ...rec.metadata };
        const patch = metaOverrides.get(key);
        if (patch) {
          for (const [pk, pv] of Object.entries(patch)) {
            if (pv === null) delete mergedMeta[pk];
            else mergedMeta[pk] = pv;
          }
        }
        const outHeaders: Record<string, string> = {
          'content-type': rec.contentType,
          etag: `"${rec.etag.toLowerCase()}"`,
          'last-modified': new Date(rec.lastModified).toUTCString(),
        };
        for (const [mk, mv] of Object.entries(mergedMeta)) {
          outHeaders[`x-amz-meta-${mk}`] = mv;
        }
        if (method === 'HEAD') {
          outHeaders['content-length'] = String(rec.body.length);
          send(200, outHeaders);
          return;
        }

        let payload = rec.body;
        let status = 200;
        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === 'string') {
          const rm = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
          if (rm) {
            const start = Number(rm[1]);
            const end = rm[2] ? Math.min(rec.body.length - 1, Number(rm[2])) : rec.body.length - 1;
            if (start >= rec.body.length || end < start) {
              send(416, { 'content-range': `bytes */${rec.body.length}` });
              return;
            }
            payload = rec.body.subarray(start, end + 1);
            outHeaders['content-range'] = `bytes ${start}-${end}/${rec.body.length}`;
            status = 206;
          }
        }
        const truncIdx = truncateFaults.findIndex((f) => matchesPattern(key, f.pattern));
        if (truncIdx !== -1) {
          const trunc = truncateFaults.splice(truncIdx, 1)[0];
          payload = payload.subarray(0, Math.max(0, Math.min(payload.length, trunc.bytes)));
        }
        outHeaders['content-length'] = String(payload.length);
        downloadBytes += payload.length;
        send(status, outHeaders, payload);
        return;
      }

      send(405, { 'content-type': 'application/xml' }, s3ErrorXml('MethodNotAllowed', `Method ${method} not allowed`, key));
    } catch (err) {
      send(500, { 'content-type': 'application/xml' }, s3ErrorXml('InternalError', err instanceof Error ? err.message : 'Internal error'));
    }
  });

  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    bucket,
    region,
    objects,
    requestLog,
    clearRequestLog: () => {
      requestLog.length = 0;
    },
    getMetrics: () => ({
      storageBytes: getStorageBytes(),
      objectCount: objects.size,
      uploadBytes,
      downloadBytes,
      apiRequests: {
        total: apiTotal,
        byMethod: { ...byMethod },
        byIdentity: { ...byIdentity },
      },
    }),
    resetMetrics: () => {
      uploadBytes = 0;
      downloadBytes = 0;
      apiTotal = 0;
      for (const k of Object.keys(byMethod)) delete byMethod[k];
      for (const k of Object.keys(byIdentity)) delete byIdentity[k];
    },
    wipeAllObjects: () => {
      objects.clear();
    },
    deleteObject: (key: string) => objects.delete(key),
    replaceObjectSameSizeWrongContent: (key: string) => {
      const rec = objects.get(key);
      if (!rec) return false;
      const flipped = Buffer.from(rec.body);
      if (flipped.length > 0) flipped[0] ^= 0xff;
      rec.body = flipped;
      rec.etag = md5Hex(flipped).toLowerCase();
      return true;
    },
    setMaxListKeys: (n: number | null) => {
      maxListKeysOverride = n;
    },
    injectTruncatedPaginationOnce: () => {
      injectTruncatedListOnce = true;
    },
    injectMetadataHeaderOverride: (key: string, metaPatch: Record<string, string | null>) => {
      metaOverrides.set(key, { ...metaPatch });
    },
    injectMissingPutEtagOnce: (pathPattern: string | RegExp = '') => {
      missingPutEtagFaults.push({ pattern: pathPattern });
    },
    injectMalformedPutEtagOnce: (etag: string, pathPattern: string | RegExp = '') => {
      malformedPutEtagFaults.push({ pattern: pathPattern, etag });
    },
    injectDeleteAfterPutOnce: (pathPattern: string | RegExp = '') => {
      deleteAfterPutFaults.push({ pattern: pathPattern });
    },
    setRetentionEnabled: (enabled: boolean) => {
      retentionEnabled = Boolean(enabled);
    },
    setStorageLimitBytes: (limit: number | null) => {
      storageLimitBytes = limit;
    },
    injectStatusOnce: (method, pathPattern, status, body) => {
      statusFaults.push({ method: method.toUpperCase(), pattern: pathPattern, status, body });
    },
    injectTruncateOnce: (pathPattern, bytes) => {
      truncateFaults.push({ pattern: pathPattern, bytes });
    },
    corruptObject: (key: string) => {
      const rec = objects.get(key);
      if (!rec) return;
      const corrupted = Buffer.from(rec.body);
      if (corrupted.length === 0) return;
      corrupted[0] ^= 0xff;
      rec.body = corrupted;
    },
    close: () => closeServer(server),
  };
}
export interface DriveFileRecord {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  body: Buffer;
  size: number;
  sha256Checksum: string;
  md5Checksum: string;
  trashed: boolean;
  ownedByMe?: boolean;
}

export interface DriveRequestLogEntry {
  method: string;
  path: string;
  query: string;
  hasAuthHeader: boolean;
  status: number;
}

export interface DriveDoubleOptions {
  driveRootFolderId: string;
  quotaBytes?: number;
}

export interface DriveDoubleHandle {
  url: string;
  port: number;
  tokenEndpoint: string;
  apiBaseUrl: string;
  uploadBaseUrl: string;
  driveRootFolderId: string;
  files: Map<string, DriveFileRecord>;
  deletedFileIds: string[];
  secretLeakViolations: string[];
  requestLog: DriveRequestLogEntry[];
  clearRequestLog: () => void;
  getMetrics: () => {
    subrequests: number;
    createRequestCount: number;
    uploadedBytes: number;
    totalUploadedBytes: number;
    downloadedBytes: number;
    usedBytes: number;
    fileCount: number;
    deletedCount: number;
  };
  resetSubrequests: () => void;
  resetCreateRequestCount: () => void;
  setQuotaBytes: (quota: number) => void;
  setRootFolderFault: (fault: { trashed?: boolean; ownedByMe?: boolean; mimeType?: string; status?: number } | null) => void;
  revokeAuth: (revoked: boolean) => void;
  expireCurrentAccessTokenOnce: () => void;
  expireSessionOnce: () => void;
  injectStatusOnce: (method: string, pathPattern: string | RegExp, status: number, body?: string) => void;
  injectCorruptChecksumOnce: () => void;
  injectMediaRedirectOnce: (fileId: string, targetUrl: string, status?: number) => void;
  injectMediaTruncateOnce: (fileId: string, bytes: number) => void;
  injectMediaTamperOnce: (fileId: string) => void;
  injectDuplicateFile: (entry: {
    name: string;
    content: Buffer;
    parents?: string[];
    appProperties: Record<string, string>;
    sha256ChecksumOverride?: string;
    sizeOverride?: number;
  }) => DriveFileRecord;
  deleteFileByRepoPath: (repoPath: string) => boolean;
  corruptFileSameSizeByRepoPath: (repoPath: string, updateMetadataChecksum?: boolean) => boolean;
  omitSha256ChecksumForRepoPath: (repoPath: string) => void;
  setDelayedListVisibility: (delayPolls: number) => void;
  injectDropResponseAfterCreateOnce: (pathPattern?: string | RegExp) => void;
  setListPageSizeCap: (n: number | null) => void;
  setForbiddenSecrets: (secrets: string[]) => void;
  close: () => Promise<void>;
}

export async function startGoogleDriveDouble(opts: DriveDoubleOptions): Promise<DriveDoubleHandle> {
  const driveRootFolderId = opts.driveRootFolderId;
  let quotaBytes = opts.quotaBytes ?? 15_000_000_000;
  let authRevoked = false;
  let expireNextSession = false;
  let corruptNextChecksum = false;
  let forbiddenSecrets: string[] = [];
  let rootFolderFault: { trashed?: boolean; ownedByMe?: boolean; mimeType?: string; status?: number } | null = null;
  let expireTokensOnce = false;

  const files = new Map<string, DriveFileRecord>();
  const deletedFileIds: string[] = [];
  const secretLeakViolations: string[] = [];
  const requestLog: DriveRequestLogEntry[] = [];
  const validTokens = new Set<string>();
  const expiredTokens = new Set<string>();
  const sessions = new Map<string, {
    id: string;
    fileId?: string;
    name: string;
    parents: string[];
    appProperties: Record<string, string>;
    mimeType: string;
    totalBytes: number;
    chunks: Buffer[];
    receivedBytes: number;
  }>();
  const statusFaults: Array<{ method: string; pattern: string | RegExp; status: number; body?: string }> = [];
  const mediaRedirects = new Map<string, { targetUrl: string; status: number }>();
  const mediaTruncates = new Map<string, number>();
  const mediaTampers = new Set<string>();
  const omitShaPaths = new Set<string>();
  const hiddenUntilPoll = new Map<string, number>();
  const dropAfterCreateFaults: Array<{ pattern: string | RegExp }> = [];
  let delayedListVisibilityPolls = 0;
  let listPollCounter = 0;
  let listPageSizeCap: number | null = null;

  let subrequests = 0;
  let createRequestCount = 0;
  let uploadedBytes = 0;
  let downloadedBytes = 0;
  let idSeq = 1;

  const getUsedBytes = (): number => {
    let sum = 0;
    for (const f of files.values()) {
      if (!f.trashed) sum += f.size;
    }
    return sum;
  };

  const scanForSecrets = (urlStr: string, headers: http.IncomingHttpHeaders, bodyBuf: Buffer) => {
    if (forbiddenSecrets.length === 0) return;
    const headerStr = JSON.stringify(headers);
    const bodyStr = bodyBuf.length > 0 ? bodyBuf.toString('latin1') : '';
    for (const secret of forbiddenSecrets) {
      if (!secret || secret.length < 4) continue;
      if (urlStr.includes(secret) || headerStr.includes(secret) || bodyStr.includes(secret)) {
        secretLeakViolations.push(`SECRET_EXPOSED_LEN_${secret.length}`);
      }
    }
  };

  const checkBearer = (req: http.IncomingMessage): boolean => {
    if (authRevoked) return false;
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return false;
    const tok = auth.slice('Bearer '.length).trim();
    if (expireTokensOnce && validTokens.has(tok)) {
      expireTokensOnce = false;
      expiredTokens.add(tok);
      validTokens.delete(tok);
      return false;
    }
    return validTokens.has(tok) && !expiredTokens.has(tok);
  };

  let baseUrl = '';
  const server = http.createServer(async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const hasAuthHeader = Boolean(req.headers.authorization);
    const send = (status: number, headers: Record<string, string>, payload?: Buffer | string) => {
      requestLog.push({ method, path: parsedUrl.pathname, query: parsedUrl.search, hasAuthHeader, status });
      res.writeHead(status, headers);
      res.end(payload);
    };

    try {
      const bodyBuf = await readRawBody(req);
      subrequests += 1;
      scanForSecrets(parsedUrl.toString(), req.headers, bodyBuf);

      const faultIdx = statusFaults.findIndex(
        (f) => (f.method === '*' || f.method === method) && matchesPattern(parsedUrl.pathname + parsedUrl.search, f.pattern)
      );
      if (faultIdx !== -1) {
        const fault = statusFaults.splice(faultIdx, 1)[0];
        send(fault.status, { 'content-type': 'application/json' }, fault.body ?? JSON.stringify({ error: { code: fault.status, message: 'Injected fault' } }));
        return;
      }

      if (method === 'POST' && (parsedUrl.pathname === '/oauth2/v4/token' || parsedUrl.pathname === '/token')) {
        if (authRevoked) {
          send(401, { 'content-type': 'application/json' }, JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been revoked or expired' }));
          return;
        }
        const params = new URLSearchParams(bodyBuf.toString('utf8'));
        const grantType = params.get('grant_type');
        if (grantType !== 'refresh_token' && grantType !== 'authorization_code') {
          send(400, { 'content-type': 'application/json' }, JSON.stringify({ error: 'unsupported_grant_type' }));
          return;
        }
        const accessToken = `drive-acc-${crypto.randomBytes(12).toString('hex')}`;
        validTokens.add(accessToken);
        send(200, { 'content-type': 'application/json' }, JSON.stringify({
          access_token: accessToken,
          refresh_token: grantType === 'authorization_code' ? `drive-ref-${crypto.randomBytes(12).toString('hex')}` : undefined,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/drive.file',
        }));
        return;
      }

      if (method === 'POST' && parsedUrl.pathname === '/upload/drive/v3/files' && parsedUrl.searchParams.get('uploadType') === 'resumable') {
        if (!checkBearer(req)) {
          send(401, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }));
          return;
        }
        createRequestCount += 1;
        const meta = JSON.parse(bodyBuf.toString('utf8') || '{}') as {
          id?: string;
          name?: string;
          parents?: string[];
          appProperties?: Record<string, string>;
        };
        const parents = Array.isArray(meta.parents) ? meta.parents : [];
        if (parents.length !== 1 || parents[0] !== driveRootFolderId) {
          send(403, { 'content-type': 'application/json' }, JSON.stringify({
            error: { code: 403, message: 'Parent folder restricted to driveRootFolderId', errors: [{ reason: 'forbidden' }] },
          }));
          return;
        }
        const totalBytes = Number(req.headers['x-upload-content-length'] ?? '0');
        if (getUsedBytes() + totalBytes > quotaBytes) {
          send(403, { 'content-type': 'application/json' }, JSON.stringify({
            error: { code: 403, message: 'storageQuotaExceeded', errors: [{ reason: 'storageQuotaExceeded' }] },
          }));
          return;
        }
        const uploadId = `sess-${crypto.randomBytes(8).toString('hex')}`;
        if (meta.id && files.has(meta.id)) {
          send(409, {}, '{}');
          return;
        }
        sessions.set(uploadId, {
          fileId: meta.id,
          id: uploadId,
          name: String(meta.name || 'unnamed'),
          parents,
          appProperties: { ...(meta.appProperties ?? {}) },
          mimeType: String(req.headers['x-upload-content-type'] || 'application/octet-stream'),
          totalBytes,
          chunks: [],
          receivedBytes: 0,
        });
        const location = `${baseUrl}/upload/drive/v3/files?uploadType=resumable&upload_id=${uploadId}`;
        send(200, { Location: location, 'content-length': '0' });
        return;
      }

      if (method === 'PUT' && parsedUrl.pathname === '/upload/drive/v3/files' && parsedUrl.searchParams.get('uploadType') === 'resumable') {
        const uploadId = parsedUrl.searchParams.get('upload_id') || '';
        const sess = sessions.get(uploadId);
        if (!sess || expireNextSession) {
          if (expireNextSession) {
            expireNextSession = false;
            sessions.delete(uploadId);
          }
          send(410, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 410, message: 'Upload session expired' } }));
          return;
        }
        const contentRange = String(req.headers['content-range'] || '');
        const reqRange = String(req.headers.range || '');
        if ((reqRange === 'bytes=0-0' && bodyBuf.length === 0) || /^bytes \*\/\d+$/i.test(contentRange)) {
          const headers: Record<string, string> = {};
          if (sess.receivedBytes > 0) headers.Range = `bytes=0-${sess.receivedBytes - 1}`;
          send(308, headers);
          return;
        }
        const crm = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange);
        const start = crm ? Number(crm[1]) : sess.receivedBytes;
        const total = crm ? Number(crm[3]) : sess.totalBytes;
        if (start === sess.receivedBytes) {
          sess.chunks.push(Buffer.from(bodyBuf));
          sess.receivedBytes += bodyBuf.length;
          uploadedBytes += bodyBuf.length;
        }
        if (sess.receivedBytes < total) {
          send(308, { Range: `bytes=0-${sess.receivedBytes - 1}` });
          return;
        }
        const fullBuf = Buffer.concat(sess.chunks);
        sessions.delete(uploadId);
        if (getUsedBytes() + fullBuf.length > quotaBytes) {
          send(403, { 'content-type': 'application/json' }, JSON.stringify({
            error: { code: 403, message: 'storageQuotaExceeded', errors: [{ reason: 'storageQuotaExceeded' }] },
          }));
          return;
        }
        const fileId = sess.fileId ?? `drv-${idSeq++}-${crypto.randomBytes(4).toString('hex')}`;
        if (files.has(fileId)) {
          send(409, {}, '{}');
          return;
        }
        const realSha = sha256Hex(fullBuf);
        const reportedSha = corruptNextChecksum ? '0'.repeat(64) : realSha;
        if (corruptNextChecksum) corruptNextChecksum = false;
        const record: DriveFileRecord = {
          id: fileId,
          name: sess.name,
          mimeType: sess.mimeType,
          parents: sess.parents,
          appProperties: sess.appProperties,
          body: fullBuf,
          size: fullBuf.length,
          sha256Checksum: realSha,
          md5Checksum: md5Hex(fullBuf),
          trashed: false,
          ownedByMe: true,
        };
        files.set(fileId, record);
        if (delayedListVisibilityPolls > 0) {
          hiddenUntilPoll.set(fileId, listPollCounter + delayedListVisibilityPolls);
        }
        const dropKey = record.appProperties?.diwanRepoPath || record.name;
        const dropIdx = dropAfterCreateFaults.findIndex((f) => matchesPattern(dropKey, f.pattern));
        if (dropIdx !== -1) {
          dropAfterCreateFaults.splice(dropIdx, 1);
          send(503, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 503, message: 'Simulated dropped response after commit' } }));
          return;
        }
        const omitSha = omitShaPaths.has(record.appProperties?.diwanRepoPath || '');
        send(200, { 'content-type': 'application/json' }, JSON.stringify({
          id: record.id,
          name: record.name,
          size: String(record.size),
          ...(omitSha ? {} : { sha256Checksum: reportedSha }),
          md5Checksum: record.md5Checksum,
          parents: record.parents,
          appProperties: record.appProperties,
        }));
        return;
      }

      if (!checkBearer(req)) {
        send(401, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }));
        return;
      }

      if (method === 'POST' && parsedUrl.pathname === '/drive/v3/files') {
        const meta = JSON.parse(bodyBuf.toString('utf8') || '{}') as {
          name?: string;
          mimeType?: string;
          parents?: string[];
          appProperties?: Record<string, string>;
        };
        const fileId = `drv-folder-${idSeq++}`;
        files.set(fileId, {
          id: fileId,
          name: String(meta.name || 'folder'),
          mimeType: String(meta.mimeType || 'application/vnd.google-apps.folder'),
          parents: Array.isArray(meta.parents) ? meta.parents : [],
          appProperties: { ...(meta.appProperties ?? {}) },
          body: Buffer.alloc(0),
          size: 0,
          sha256Checksum: EMPTY_SHA256,
          md5Checksum: md5Hex(Buffer.alloc(0)),
          trashed: false,
          ownedByMe: true,
        });
        send(200, { 'content-type': 'application/json' }, JSON.stringify({ id: fileId, name: meta.name }));
        return;
      }

      if (method === 'GET' && parsedUrl.pathname === '/drive/v3/files/generateIds') {
        const count = Number(parsedUrl.searchParams.get('count') || 10);
        send(200, {}, JSON.stringify({ ids: Array.from({ length: count }, () => 'reserved-' + idSeq++) }));
        return;
      }
      if (method === 'GET' && parsedUrl.pathname.startsWith('/drive/v3/changes')) {
        // Opaque test cursor changes on insertion, removal, content or metadata mutation.
        const digest = crypto.createHash('sha256');
        for (const f of files.values()) digest.update(JSON.stringify([f.id, f.parents, f.trashed, f.sha256Checksum, f.appProperties]));
        const token = digest.digest('hex');
        const changed = parsedUrl.searchParams.get('pageToken') !== token;
        send(200, {}, JSON.stringify(parsedUrl.pathname.endsWith('/startPageToken')
          ? { startPageToken: token }
          : { changes: changed ? [{ fileId: 'changed' }] : [], newStartPageToken: token }));
        return;
      }
      if (method === 'GET' && parsedUrl.pathname === '/drive/v3/files') {
        listPollCounter += 1;
        const q = parsedUrl.searchParams.get('q') || '';
        const parentMatch = /'([^']+)'\s+in\s+parents/i.exec(q);
        const appPropFilters: Array<{ key: string; value: string }> = [];
        const propRe = /key='([^']+)'\s+and\s+value='([^']+)'/gi;
        let pm;
        while ((pm = propRe.exec(q)) !== null) {
          appPropFilters.push({ key: pm[1], value: pm[2] });
        }
        const requireNotTrashed = /trashed\s*=\s*false/i.test(q);
        const matched = Array.from(files.values()).filter((f) => {
          const revealAt = hiddenUntilPoll.get(f.id);
          if (revealAt !== undefined && listPollCounter <= revealAt) return false;
          if (requireNotTrashed && f.trashed) return false;
          if (parentMatch && !f.parents.includes(parentMatch[1])) return false;
          for (const pf of appPropFilters) {
            if (f.appProperties[pf.key] !== pf.value) return false;
          }
          return true;
        });
        const pageSizeRaw = Number(parsedUrl.searchParams.get('pageSize') ?? '1000');
        let pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(1000, Math.floor(pageSizeRaw)) : 1000;
        if (listPageSizeCap !== null && listPageSizeCap > 0) pageSize = Math.min(pageSize, listPageSizeCap);
        const pageToken = parsedUrl.searchParams.get('pageToken');
        const startIdx = pageToken ? Math.max(0, Number(pageToken)) : 0;
        const slice = matched.slice(startIdx, startIdx + pageSize);
        const nextPageToken = startIdx + pageSize < matched.length ? String(startIdx + pageSize) : undefined;
        send(200, { 'content-type': 'application/json' }, JSON.stringify({
          ...(nextPageToken ? { nextPageToken } : {}),
          files: slice.map((f) => {
            const omitSha = omitShaPaths.has(f.appProperties?.diwanRepoPath || '');
            return {
              id: f.id,
              name: f.name,
              size: String(f.size),
              ...(omitSha ? {} : { sha256Checksum: f.sha256Checksum }),
              md5Checksum: f.md5Checksum,
              parents: f.parents,
              trashed: f.trashed,
              appProperties: f.appProperties,
            };
          }),
        }));
        return;
      }

      const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(parsedUrl.pathname);
      if (fileMatch) {
        const fileId = decodeURIComponent(fileMatch[1]);
        // Root folder metadata route
        if (method === 'GET' && fileId === driveRootFolderId && parsedUrl.searchParams.get('alt') !== 'media') {
          if (rootFolderFault?.status && rootFolderFault.status >= 400) {
            send(rootFolderFault.status, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: rootFolderFault.status, message: 'Root folder fault' } }));
            return;
          }
          send(200, { 'content-type': 'application/json' }, JSON.stringify({
            id: driveRootFolderId,
            name: 'Diwan-Encrypted-Backups-Private',
            mimeType: rootFolderFault?.mimeType ?? 'application/vnd.google-apps.folder',
            trashed: rootFolderFault?.trashed ?? false,
            ownedByMe: rootFolderFault?.ownedByMe ?? true,
            parents: [],
          }));
          return;
        }
        const rec = files.get(fileId);
        if (!rec) {
          send(404, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 404, message: 'File not found' } }));
          return;
        }
        if (method === 'DELETE') {
          files.delete(fileId);
          deletedFileIds.push(fileId);
          send(204, {});
          return;
        }
        if (method === 'GET' && parsedUrl.searchParams.get('alt') === 'media') {
          const redir = mediaRedirects.get(fileId);
          if (redir) {
            mediaRedirects.delete(fileId);
            send(redir.status, { Location: redir.targetUrl });
            return;
          }
          let payload = rec.body;
          if (mediaTampers.has(fileId)) {
            mediaTampers.delete(fileId);
            payload = Buffer.from(payload);
            if (payload.length > 0) payload[0] ^= 0xff;
          }
          if (mediaTruncates.has(fileId)) {
            const limit = mediaTruncates.get(fileId)!;
            mediaTruncates.delete(fileId);
            payload = payload.subarray(0, Math.max(0, Math.min(payload.length, limit)));
          }
          downloadedBytes += payload.length;
          send(200, { 'content-type': rec.mimeType, 'content-length': String(payload.length) }, payload);
          return;
        }
        if (method === 'GET') {
          const omitSha = omitShaPaths.has(rec.appProperties?.diwanRepoPath || '');
          send(200, { 'content-type': 'application/json' }, JSON.stringify({
            id: rec.id,
            name: rec.name,
            size: String(rec.size),
            ...(omitSha ? {} : { sha256Checksum: rec.sha256Checksum }),
            md5Checksum: rec.md5Checksum,
            parents: rec.parents,
            trashed: rec.trashed,
            ownedByMe: rec.ownedByMe ?? true,
            appProperties: rec.appProperties,
          }));
          return;
        }
      }

      send(404, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 404, message: 'Not found' } }));
    } catch (err) {
      send(500, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 500, message: err instanceof Error ? err.message : 'Internal error' } }));
    }
  });

  const port = await listenLoopback(server);
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    url: baseUrl,
    port,
    tokenEndpoint: `${baseUrl}/oauth2/v4/token`,
    apiBaseUrl: `${baseUrl}/drive/v3`,
    uploadBaseUrl: `${baseUrl}/upload/drive/v3`,
    driveRootFolderId,
    files,
    deletedFileIds,
    secretLeakViolations,
    requestLog,
    clearRequestLog: () => {
      requestLog.length = 0;
    },
    getMetrics: () => ({
      subrequests,
      createRequestCount,
      uploadedBytes,
      totalUploadedBytes: uploadedBytes,
      downloadedBytes,
      usedBytes: getUsedBytes(),
      fileCount: files.size,
      deletedCount: deletedFileIds.length,
    }),
    resetSubrequests: () => {
      subrequests = 0;
    },
    resetCreateRequestCount: () => {
      createRequestCount = 0;
    },
    setQuotaBytes: (quota: number) => {
      quotaBytes = quota;
    },
    setRootFolderFault: (fault) => {
      rootFolderFault = fault;
    },
    revokeAuth: (revoked: boolean) => {
      authRevoked = revoked;
    },
    expireCurrentAccessTokenOnce: () => {
      expireTokensOnce = true;
    },
    expireSessionOnce: () => {
      expireNextSession = true;
    },
    injectStatusOnce: (method, pathPattern, status, body) => {
      statusFaults.push({ method: method.toUpperCase(), pattern: pathPattern, status, body });
    },
    injectCorruptChecksumOnce: () => {
      corruptNextChecksum = true;
    },
    injectMediaRedirectOnce: (fileId, targetUrl, status = 302) => {
      mediaRedirects.set(fileId, { targetUrl, status });
    },
    injectMediaTruncateOnce: (fileId, bytes) => {
      mediaTruncates.set(fileId, bytes);
    },
    injectMediaTamperOnce: (fileId) => {
      mediaTampers.add(fileId);
    },
    injectDuplicateFile: (entry) => {
      const fileId = `drv-dup-${idSeq++}-${crypto.randomBytes(3).toString('hex')}`;
      const body = Buffer.from(entry.content);
      const record: DriveFileRecord = {
        id: fileId,
        name: entry.name,
        mimeType: 'application/octet-stream',
        parents: entry.parents ?? [driveRootFolderId],
        appProperties: { ...entry.appProperties },
        body,
        size: entry.sizeOverride ?? body.length,
        sha256Checksum: entry.sha256ChecksumOverride ?? sha256Hex(body),
        md5Checksum: md5Hex(body),
        trashed: false,
        ownedByMe: true,
      };
      files.set(fileId, record);
      return record;
    },
    deleteFileByRepoPath: (repoPath: string) => {
      let removed = false;
      for (const [id, rec] of files.entries()) {
        if (rec.appProperties?.diwanRepoPath === repoPath) {
          files.delete(id);
          removed = true;
        }
      }
      return removed;
    },
    corruptFileSameSizeByRepoPath: (repoPath: string, updateMetadataChecksum = true) => {
      let touched = false;
      for (const rec of files.values()) {
        if (rec.appProperties?.diwanRepoPath === repoPath) {
          const copy = Buffer.from(rec.body);
          if (copy.length > 0) copy[0] ^= 0xff;
          rec.body = copy;
          rec.md5Checksum = md5Hex(copy);
          if (updateMetadataChecksum) rec.sha256Checksum = sha256Hex(copy);
          touched = true;
        }
      }
      return touched;
    },
    omitSha256ChecksumForRepoPath: (repoPath: string) => {
      omitShaPaths.add(repoPath);
    },
    setDelayedListVisibility: (delayPolls: number) => {
      delayedListVisibilityPolls = Math.max(0, Math.floor(delayPolls));
    },
    injectDropResponseAfterCreateOnce: (pathPattern: string | RegExp = '') => {
      dropAfterCreateFaults.push({ pattern: pathPattern });
    },
    setListPageSizeCap: (n: number | null) => {
      listPageSizeCap = n;
    },
    setForbiddenSecrets: (secrets: string[]) => {
      forbiddenSecrets = [...secrets];
    },
    close: () => closeServer(server),
  };
}

export interface CapturedTelegramMessage {
  pathRedacted: string;
  chatId: string;
  text: string;
  disableWebPagePreview: boolean;
  timestampUtc: string;
}

export interface TelegramSinkHandle {
  url: string;
  port: number;
  messages: CapturedTelegramMessage[];
  clear: () => void;
  assertNoLeaks: (forbiddenValues: string[]) => { ok: boolean; leaked: string[] };
  close: () => Promise<void>;
}

export async function startTelegramSink(): Promise<TelegramSinkHandle> {
  const messages: CapturedTelegramMessage[] = [];
  const server = http.createServer(async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const bodyBuf = await readRawBody(req);
    const m = /^\/bot([^/]+)\/sendMessage$/.exec(parsedUrl.pathname);
    if (method === 'POST' && m) {
      const payload = JSON.parse(bodyBuf.toString('utf8') || '{}') as {
        chat_id?: string | number;
        text?: string;
        disable_web_page_preview?: boolean;
      };
      messages.push({
        pathRedacted: '/bot[REDACTED]/sendMessage',
        chatId: String(payload.chat_id ?? ''),
        text: String(payload.text ?? ''),
        disableWebPagePreview: Boolean(payload.disable_web_page_preview),
        timestampUtc: new Date().toISOString(),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: messages.length } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });

  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    messages,
    clear: () => {
      messages.length = 0;
    },
    assertNoLeaks: (forbiddenValues: string[]) => {
      const leaked: string[] = [];
      for (const msg of messages) {
        const serialized = JSON.stringify(msg);
        for (const val of forbiddenValues) {
          if (val && val.length >= 3 && serialized.includes(val)) {
            leaked.push(`LEAK_DETECTED_LEN_${val.length}`);
          }
        }
      }
      return { ok: leaked.length === 0, leaked };
    },
    close: () => closeServer(server),
  };
}

export interface LanHttpSourceHandle {
  url: string;
  port: number;
  setOnline: (online: boolean) => void;
  injectTruncateOnce: (relPath: string, bytes: number) => void;
  corruptServedOnce: (relPath: string) => void;
  resetBytes: () => void;
  getMetrics: () => { downloadBytes: number; requests: number; rejectWriteCount: number };
  close: () => Promise<void>;
}

export async function startLanHttpSourceDouble(exportDir: string): Promise<LanHttpSourceHandle> {
  const root = path.resolve(exportDir);
  let online = true;
  let downloadBytes = 0;
  let requests = 0;
  let rejectWriteCount = 0;
  const truncateFaults = new Map<string, number>();
  const corruptOnce = new Set<string>();

  const server = http.createServer((req, res) => {
    requests += 1;
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      rejectWriteCount += 1;
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('READ_ONLY_SOURCE');
      return;
    }
    if (!online) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('SOURCE_OFFLINE');
      return;
    }
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const relPath = decodeURIComponent(parsedUrl.pathname).replace(/^\/+/, '');
    if (relPath === 'generations/index.json') {
      const genRoot = path.join(root, 'generations');
      const ids = fs.existsSync(genRoot)
        ? fs.readdirSync(genRoot, { withFileTypes: true })
            .filter((d) => d.isDirectory() && GENERATION_ID_RE.test(d.name))
            .map((d) => d.name)
            .filter((id) => fs.existsSync(path.join(genRoot, id, 'COMPLETE.json')))
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        : [];
      const buf = Buffer.from(JSON.stringify({ generations: ids }), 'utf8');
      downloadBytes += buf.length;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(buf.length) });
      res.end(buf);
      return;
    }

    if (!relPath || relPath.includes('..') || relPath.includes('\\')) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('INVALID_PATH');
      return;
    }
    const full = path.resolve(root, ...relPath.split('/'));
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.lstatSync(full).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('NOT_FOUND');
      return;
    }

    let buf = fs.readFileSync(full);
    if (corruptOnce.has(relPath)) {
      corruptOnce.delete(relPath);
      buf = Buffer.from(buf);
      if (buf.length > 0) buf[0] ^= 0xff;
    }
    if (truncateFaults.has(relPath)) {
      const limit = truncateFaults.get(relPath)!;
      truncateFaults.delete(relPath);
      buf = buf.subarray(0, Math.max(0, Math.min(buf.length, limit)));
    }

    let status = 200;
    let payload = buf;
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === 'string') {
      const rm = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
      if (rm) {
        const start = Number(rm[1]);
        const end = rm[2] ? Math.min(buf.length - 1, Number(rm[2])) : buf.length - 1;
        if (start <= end && start < buf.length) {
          payload = buf.subarray(start, end + 1);
          status = 206;
          headers['content-range'] = `bytes ${start}-${end}/${buf.length}`;
        }
      }
    }
    headers['content-length'] = String(payload.length);
    downloadBytes += payload.length;
    res.writeHead(status, headers);
    if (method === 'HEAD') {
      res.end();
      return;
    }
    res.end(payload);
  });

  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    setOnline: (state: boolean) => {
      online = state;
    },
    injectTruncateOnce: (relPath: string, bytes: number) => {
      truncateFaults.set(relPath, bytes);
    },
    corruptServedOnce: (relPath: string) => {
      corruptOnce.add(relPath);
    },
    resetBytes: () => {
      downloadBytes = 0;
    },
    getMetrics: () => ({ downloadBytes, requests, rejectWriteCount }),
    close: () => closeServer(server),
  };
}
