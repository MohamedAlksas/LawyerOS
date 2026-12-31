#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import pg from 'pg';
import {
  parseCliFlags,
  PINNED_POSTGRES_IMAGE,
  readBuildReleaseIdentity,
  sha256Buffer,
} from './backup-lib.mjs';
import {
  encryptKeyEscrowBundle,
  writeEscrowBundleFile,
} from './key-escrow.mjs';
import { runCoordinatedBackup } from './run-backup.mjs';
import { certifyRestoredEnvironment } from './run-restore.mjs';
import { runRetentionPolicy } from './run-retention.mjs';
import {
  buildGenuineMultipagePdf,
  obtainSessionCookieViaHttp,
  startIsolatedAppServer,
  verifyRestoredAppHttp,
} from './verify-restored-app.mjs';
import {
  createEmptyStatusLedger,
  redactReplicationSecrets,
} from './backup-replication/common.mjs';
import {
  acquireGenerationLease,
  publishLocalGeneration,
} from './backup-replication/generation-publisher.mjs';
import { createGoogleDriveRecoveryAdapter } from './backup-replication/drive-recovery-adapter.mjs';
import { runLocalBackupAndPublish } from './backup-replication/run-local-backup-and-publish.mjs';
import { pullEncryptedBackupLan } from './backup-replication/lan-pull.mjs';
import { replicateGenerationToOci } from './backup-replication/oci-exporter.mjs';
import { createOciReplicaAdapter } from './backup-replication/oci-object-storage.mjs';
import { createS3CompatClient } from './backup-replication/s3-compat-client.mjs';
import {
  createLocalReplicaAdapter,
  restoreFromReplicatedTarget,
} from './backup-replication/reconstruct-and-restore.mjs';
import {
  createInMemorySyncCoordinator,
  runOciToDriveSync,
} from '../cloudflare/oci-to-drive-worker/src/index.mjs';

const { Client } = pg;
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const GENERATION_ID_RE = /^gen-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function md5Hex(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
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
  for (const [k, v] of searchParams.entries()) pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function escapeXml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function s3ErrorXml(code, message, resource = '') {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message><Resource>${escapeXml(resource)}</Resource></Error>`;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 16532));
    });
    srv.on('error', reject);
  });
}

function buildOsChildEnv(extra = {}) {
  const allow = [
    'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'SYSTEMDRIVE', 'SystemDrive',
    'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'TZ',
  ];
  const env = {};
  for (const k of allow) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('DOCKER_') && v !== undefined) env[k] = v;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

function runDocker(args, envExtra = {}) {
  const res = spawnSync('docker', args, {
    env: buildOsChildEnv(envExtra),
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`DOCKER_FAILED: docker ${args.join(' ')} exited ${res.status}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function waitForPg(connectionString, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const c = new Client({ connectionString });
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      return;
    } catch {
      await c.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error('PG_WAIT_TIMEOUT: disposable PostgreSQL did not become ready');
}

function applyAllMigrations(dbUrl) {
  const res = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
    {
      cwd: REPO_ROOT,
      env: buildOsChildEnv({ DATABASE_URL: dbUrl }),
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    }
  );
  if (res.status !== 0) {
    throw new Error(`MIGRATE_FAILED: ${res.stderr || res.stdout}`);
  }
}

function encryptSyntheticIdentity(plaintext, partyId, identificationType, keyHex, keyId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  cipher.setAAD(Buffer.from(`partyId:${partyId}:type:${identificationType}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: ct.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    keyId,
    encryptionVersion: 1,
    lastFour: plaintext.slice(-4),
  };
}

function decryptSyntheticIdentity(row, keyHex) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(row.iv, 'base64'));
  decipher.setAAD(Buffer.from(`partyId:${row.partyId}:type:${row.identificationType}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(row.authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

function runWorkerAndCleanupRestoreModeChecks({ dstDbUrl, dstStorageRoot, betterAuthSecret, keyV2, keyV1 }) {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script = `
import { getPrismaClient } from './src/lib/auth';
import { runReminderWorkerTick } from './src/worker/reminder-worker';
import { runExportWorkerTick, cleanupExpiredExports } from './src/modules/operations/export-service';
import { cleanupExpiredImportStaging } from './src/modules/operations/import-service';
import { cleanupExpiredUploadAttempts, reconcileAndCleanupDocumentStorage } from './src/modules/documents/document-service';
import { createLocalDocumentStorage } from './src/modules/documents/document-storage';

async function main() {
  const prisma = getPrismaClient();
  const storage = createLocalDocumentStorage(process.env.DOCUMENTS_STORAGE_ROOT);
  try {
    const reminder = await runReminderWorkerTick({ prismaClient: prisma, restoreMode: true });
    const exporter = await runExportWorkerTick({ prisma, storageRoot: process.env.DOCUMENTS_STORAGE_ROOT });
    const exportCleanup = await cleanupExpiredExports({ prisma, storageRoot: process.env.DOCUMENTS_STORAGE_ROOT });
    const importCleanup = await cleanupExpiredImportStaging({ prismaOverride: prisma });
    const uploadCleanup = await cleanupExpiredUploadAttempts(storage, { prismaOverride: prisma });
    const docCleanup = await reconcileAndCleanupDocumentStorage(storage, { prismaOverride: prisma });
    process.stdout.write(JSON.stringify({ reminder, exporter, exportCleanup, importCleanup, uploadCleanup, docCleanup }));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  process.stderr.write(String(err instanceof Error ? err.message : err) + '\\n');
  process.exitCode = 1;
});
`;
  const res = spawnSync(process.execPath, [tsxCli, '-e', script], {
    cwd: REPO_ROOT,
    env: buildOsChildEnv({
      NODE_ENV: 'production',
      DATABASE_URL: dstDbUrl,
      DOCUMENTS_STORAGE_ROOT: path.resolve(dstStorageRoot),
      BETTER_AUTH_URL: 'http://127.0.0.1:3000',
      BETTER_AUTH_SECRET: betterAuthSecret,
      PARTY_IDENTITY_KEY_ID: 'k2026_02',
      PARTY_IDENTITY_ENCRYPTION_KEY: keyV2,
      PARTY_IDENTITY_PREVIOUS_KEYS: JSON.stringify({ k2026_01: keyV1 }),
      PARTY_IDEMPOTENCY_SECRET: betterAuthSecret,
      RESTORE_MODE: 'true',
      REMINDER_DISPATCH_DISABLED: 'true',
    }),
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`WORKER_RESTORE_MODE_CHECK_FAILED: ${res.stderr || res.stdout}`);
  }
  const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const observed = JSON.parse(lines[lines.length - 1] ?? '{}');
  if (observed.reminder?.restoreMode !== true || observed.reminder?.claimedCount !== 0 || observed.reminder?.deliveredCount !== 0) {
    throw new Error('WORKER_RESTORE_MODE_NOT_ENFORCED: reminder worker did not block dispatch');
  }
  if (observed.exporter?.restoreMode !== true || observed.exporter?.claimedCount !== 0) {
    throw new Error('WORKER_RESTORE_MODE_NOT_ENFORCED: export worker did not block dispatch');
  }
  if (observed.exportCleanup?.restoreMode !== true || observed.exportCleanup?.deletedFilesCount !== 0) {
    throw new Error('WORKER_RESTORE_MODE_NOT_ENFORCED: export cleanup did not skip');
  }
  if (observed.importCleanup?.restoreMode !== true || observed.importCleanup?.deletedFilesCount !== 0) {
    throw new Error('WORKER_RESTORE_MODE_NOT_ENFORCED: import cleanup did not skip');
  }
  if (observed.uploadCleanup?.skipped !== true || observed.uploadCleanup?.deletedQuarantineCount !== 0) {
    throw new Error('WORKER_RESTORE_MODE_NOT_ENFORCED: upload cleanup did not skip');
  }
  if (observed.docCleanup?.skipped !== true || (observed.docCleanup?.deletedKeys?.length ?? 0) !== 0) {
    throw new Error('WORKER_RESTORE_MODE_NOT_ENFORCED: document storage cleanup did not skip');
  }
  return observed;
}

async function startOciDouble({ bucket, region, writerKey, readerKey, retentionEnabled = true }) {
  const objects = new Map();
  const requestLog = [];
  let uploadBytes = 0;
  let writerGetObjectCount = 0;
  let downloadBytes = 0;
  let apiTotal = 0;
  const byMethod = {};
  const byIdentity = {};
  const statusFaults = [];

  const verify = (req, parsedUrl, bodyBuf) => {
    const auth = String(req.headers.authorization || '');
    const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)$/i.exec(auth);
    if (!m) return null;
    const [, keyId, dateStamp, r, s, sh, sig] = m;
    if (r !== region || s !== 's3') return null;
    const role = keyId === writerKey.accessKeyId ? 'backup-writer' : keyId === readerKey.accessKeyId ? 'backup-reader' : null;
    const secret = role === 'backup-writer' ? writerKey.secretAccessKey : readerKey.secretAccessKey;
    if (!role) return null;
    const amzDate = String(req.headers['x-amz-date'] || '');
    const payloadHash = String(req.headers['x-amz-content-sha256'] || '');
    if (payloadHash !== 'UNSIGNED-PAYLOAD' && (bodyBuf.length === 0 ? EMPTY_SHA256 : sha256Hex(bodyBuf)) !== payloadHash.toLowerCase()) return null;
    const names = sh.split(';').map((h) => h.trim().toLowerCase());
    const canonHeaders = names.map((n) => `${n}:${String(req.headers[n] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
    const canonReq = [req.method.toUpperCase(), encodeCanonicalPath(parsedUrl.pathname), buildCanonicalQueryString(parsedUrl.searchParams), canonHeaders, names.join(';'), payloadHash].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amzDate, `${dateStamp}/${region}/s3/aws4_request`, sha256Hex(canonReq)].join('\n');
    const kSign = hmacSha256(hmacSha256(hmacSha256(hmacSha256(`AWS4${secret}`, dateStamp), region), 's3'), 'aws4_request');
    const expected = crypto.createHmac('sha256', kSign).update(sts, 'utf8').digest('hex');
    if (expected.length !== sig.length) return null;
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig.toLowerCase(), 'hex')) ? role : null;
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method.toUpperCase();
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const bodyBuf = await readRawBody(req);
    apiTotal += 1;
    byMethod[method] = (byMethod[method] ?? 0) + 1;
    requestLog.push({ method, path: parsedUrl.pathname });

    const fi = statusFaults.findIndex((f) => (f.method === '*' || f.method === method) && (parsedUrl.pathname + parsedUrl.search).includes(f.pattern));
    if (fi !== -1) {
      const f = statusFaults.splice(fi, 1)[0];
      res.writeHead(f.status, { 'content-type': 'application/xml' });
      res.end(s3ErrorXml('InjectedFault', `HTTP ${f.status}`, parsedUrl.pathname));
      return;
    }

    const role = verify(req, parsedUrl, bodyBuf);
    if (!role) {
      res.writeHead(403, { 'content-type': 'application/xml' });
      res.end(s3ErrorXml('SignatureDoesNotMatch', 'Invalid SigV4', parsedUrl.pathname));
      return;
    }
    byIdentity[role] = (byIdentity[role] ?? 0) + 1;
    const decoded = decodeURIComponent(parsedUrl.pathname);
    const key = decoded.length > bucket.length + 2 ? decoded.slice(bucket.length + 2) : '';

    if (method === 'GET' && key === '' && parsedUrl.searchParams.get('list-type') === '2') {
      const prefix = parsedUrl.searchParams.get('prefix') ?? '';
      const keys = Array.from(objects.keys()).filter((k) => !prefix || k.startsWith(prefix)).sort();
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucket)}</Name><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${keys.map((k) => {
        const rec = objects.get(k);
        return `<Contents><Key>${escapeXml(k)}</Key><ETag>"${rec.etag}"</ETag><Size>${rec.body.length}</Size></Contents>`;
      }).join('')}</ListBucketResult>`;
      const b = Buffer.from(xml, 'utf8');
      downloadBytes += b.length;
      res.writeHead(200, { 'content-type': 'application/xml', 'content-length': String(b.length) });
      res.end(b);
      return;
    }
    if (method === 'PUT') {
      if (role !== 'backup-writer') {
        res.writeHead(403, { 'content-type': 'application/xml' });
        res.end(s3ErrorXml('AccessDenied', 'reader is read-only', key));
        return;
      }
      if (objects.has(key)) {
        if (req.headers['if-none-match'] === '*') {
          res.writeHead(412, { 'content-type': 'application/xml' });
          res.end(s3ErrorXml('PreconditionFailed', 'Object already exists', key));
          return;
        }
        res.writeHead(retentionEnabled ? 409 : 403, { 'content-type': 'application/xml' });
        res.end(s3ErrorXml(retentionEnabled ? 'ObjectLockedByBucketPolicy' : 'AccessDenied', 'no overwrite', key));
        return;
      }
      const contentMd5 = req.headers['content-md5'];
      if (contentMd5 !== undefined) {
        const expectedMd5B64 = crypto.createHash('md5').update(bodyBuf).digest('base64');
        if (String(contentMd5).trim() !== expectedMd5B64) {
          res.writeHead(400, { 'content-type': 'application/xml' });
          res.end(s3ErrorXml('BadDigest', 'Content-MD5 mismatch', key));
          return;
        }
      }
      const metadata = {};
      for (const [hk, hv] of Object.entries(req.headers)) {
        if (hk.startsWith('x-amz-meta-') && hv !== undefined) {
          metadata[hk.slice('x-amz-meta-'.length)] = Array.isArray(hv) ? hv.join(',') : String(hv);
        }
      }
      const etag = md5Hex(bodyBuf).toLowerCase();
      objects.set(key, { key, body: Buffer.from(bodyBuf), etag, metadata, contentType: String(req.headers['content-type'] || 'application/octet-stream') });
      uploadBytes += bodyBuf.length;
      res.writeHead(200, { ETag: `"${etag}"`, 'content-length': '0' });
      res.end();
      return;
    }
    if (method === 'DELETE') {
      res.writeHead(retentionEnabled ? 409 : 403, { 'content-type': 'application/xml' });
      res.end(s3ErrorXml(retentionEnabled ? 'ObjectLockedByBucketPolicy' : 'AccessDenied', 'no delete', key));
      return;
    }
    if (method === 'GET' && role === 'backup-writer') {
      writerGetObjectCount += 1;
      res.writeHead(403, { 'content-type': 'application/xml' });
      res.end(s3ErrorXml('AccessDenied', 'backup-writer IAM policy forbids OBJECT_READ', key));
      return;
    }
    const rec = objects.get(key);
    if (!rec) {
      res.writeHead(404, { 'content-type': 'application/xml' });
      res.end(s3ErrorXml('NoSuchKey', 'missing', key));
      return;
    }
    if (method === 'HEAD') {
      const hdrs = { 'content-length': String(rec.body.length), etag: `"${rec.etag.toLowerCase()}"` };
      for (const [mk, mv] of Object.entries(rec.metadata ?? {})) hdrs[`x-amz-meta-${mk}`] = mv;
      res.writeHead(200, hdrs);
      res.end();
      return;
    }
    let payload = rec.body;
    let status = 200;
    const hdrs = { 'content-type': rec.contentType, etag: `"${rec.etag}"` };
    if (typeof req.headers.range === 'string') {
      const rm = /^bytes=(\d+)-(\d*)$/i.exec(req.headers.range.trim());
      if (rm) {
        const s = Number(rm[1]);
        const e = rm[2] ? Math.min(rec.body.length - 1, Number(rm[2])) : rec.body.length - 1;
        payload = rec.body.subarray(s, e + 1);
        hdrs['content-range'] = `bytes ${s}-${e}/${rec.body.length}`;
        status = 206;
      }
    }
    hdrs['content-length'] = String(payload.length);
    downloadBytes += payload.length;
    res.writeHead(status, hdrs);
    res.end(payload);
  });

  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    objects,
    requestLog,
    clearRequestLog: () => { requestLog.length = 0; },
    getMetrics: () => {
      let storageBytes = 0;
      for (const rec of objects.values()) storageBytes += rec.body.length;
      return { storageBytes, objectCount: objects.size, uploadBytes, downloadBytes, apiTotal, writerGetObjectCount, byMethod: { ...byMethod }, byIdentity: { ...byIdentity } };
    },
    wipeAllObjects: () => objects.clear(),
    injectStatusOnce: (method, pattern, status) => statusFaults.push({ method: method.toUpperCase(), pattern, status }),
    close: () => closeServer(server),
  };
}

async function startDriveDouble({ driveRootFolderId, quotaBytes = 500_000_000, forbiddenSecrets = [] }) {
  const files = new Map();
  const sessions = new Map();
  const validTokens = new Set();
  const deletedFileIds = [];
  const secretLeakViolations = [];
  const statusFaults = [];
  let authRevoked = false;
  let currentQuota = quotaBytes;
  let uploadedBytes = 0;
  let downloadedBytes = 0;
  let subrequests = 0;
  let createRequestCount = 0;
  let seq = 1;
  let baseUrl = '';

  const usedBytes = () => {
    let total = 0;
    for (const f of files.values()) total += f.size;
    return total;
  };
  const scan = (urlStr, headers, bodyBuf) => {
    const hs = JSON.stringify(headers);
    const bs = bodyBuf.length > 0 ? bodyBuf.toString('latin1') : '';
    for (const s of forbiddenSecrets) {
      if (s && s.length >= 4 && (urlStr.includes(s) || hs.includes(s) || bs.includes(s))) {
        secretLeakViolations.push(`SECRET_LEN_${s.length}`);
      }
    }
  };
  const okBearer = (req) => !authRevoked && validTokens.has(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim());

  const server = http.createServer(async (req, res) => {
    const method = req.method.toUpperCase();
    const u = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const bodyBuf = await readRawBody(req);
    subrequests += 1;
    scan(u.toString(), req.headers, bodyBuf);

    const fi = statusFaults.findIndex((f) => (f.method === '*' || f.method === method) && u.pathname.includes(f.pattern));
    if (fi !== -1) {
      const f = statusFaults.splice(fi, 1)[0];
      res.writeHead(f.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: f.status, message: 'Injected fault' } }));
      return;
    }

    if (method === 'POST' && u.pathname === '/oauth2/v4/token') {
      if (authRevoked) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      const tok = `drv-tok-${crypto.randomBytes(8).toString('hex')}`;
      validTokens.add(tok);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: tok, token_type: 'Bearer', expires_in: 3600 }));
      return;
    }
    if (method === 'POST' && u.pathname === '/upload/drive/v3/files' && u.searchParams.get('uploadType') === 'resumable') {
      if (!okBearer(req)) { res.writeHead(401); res.end(); return; }
      const meta = JSON.parse(bodyBuf.toString('utf8') || '{}');
      const total = Number(req.headers['x-upload-content-length'] ?? '0');
      if (!Array.isArray(meta.parents) || meta.parents.length !== 1 || meta.parents[0] !== driveRootFolderId) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, message: 'forbidden' } }));
        return;
      }
      if (usedBytes() + total > currentQuota) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, message: 'storageQuotaExceeded' } }));
        return;
      }
      const id = `sess-${crypto.randomBytes(6).toString('hex')}`;
      if (meta.id && files.has(meta.id)) { res.writeHead(409); res.end(); return; }
      sessions.set(id, { fileId: meta.id, name: meta.name, parents: meta.parents, appProperties: meta.appProperties ?? {}, total, chunks: [], received: 0 });
      createRequestCount += 1;
      res.writeHead(200, { Location: `${baseUrl}/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` });
      res.end();
      return;
    }
    if (method === 'PUT' && u.pathname === '/upload/drive/v3/files') {
      const id = u.searchParams.get('upload_id');
      const sess = sessions.get(id);
      if (!sess) { res.writeHead(410); res.end(); return; }
      const cr = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(String(req.headers['content-range'] || ''));
      const start = cr ? Number(cr[1]) : sess.received;
      const total = cr ? Number(cr[3]) : sess.total;
      if (start === sess.received) { sess.chunks.push(Buffer.from(bodyBuf)); sess.received += bodyBuf.length; uploadedBytes += bodyBuf.length; }
      if (sess.received < total) { res.writeHead(308, { Range: `bytes=0-${sess.received - 1}` }); res.end(); return; }
      const full = Buffer.concat(sess.chunks);
      sessions.delete(id);
      const fid = sess.fileId ?? `drv-${seq++}`;
      if (files.has(fid)) { res.writeHead(409); res.end(); return; }
      const rec = { id: fid, name: sess.name, parents: sess.parents, appProperties: sess.appProperties, body: full, size: full.length, sha256Checksum: sha256Hex(full), md5Checksum: md5Hex(full) };
      files.set(fid, rec);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: rec.id, name: rec.name, size: String(rec.size), sha256Checksum: rec.sha256Checksum, md5Checksum: rec.md5Checksum, parents: rec.parents, appProperties: rec.appProperties }));
      return;
    }
    if (!okBearer(req)) { res.writeHead(401); res.end(); return; }
    if (method === 'GET' && u.pathname === '/drive/v3/files/generateIds') {
      const count = Number(u.searchParams.get('count') || 10);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ids: Array.from({ length: count }, () => 'reserved-' + seq++) }));
      return;
    }
    if (method === 'GET' && u.pathname.startsWith('/drive/v3/changes')) {
      const token = sha256Hex(Buffer.from(JSON.stringify(Array.from(files.values(), f => [f.id, f.sha256Checksum, f.parents, f.appProperties]))));
      const changed = u.searchParams.get('pageToken') !== token;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(u.pathname.endsWith('/startPageToken')
        ? { startPageToken: token }
        : { changes: changed ? [{ fileId: 'changed' }] : [], newStartPageToken: token }));
      return;
    }
    if (method === 'GET' && u.pathname === '/drive/v3/files') {
      const q = u.searchParams.get('q') || '';
      const pm = /'([^']+)'\s+in\s+parents/i.exec(q);
      const props = [];
      const re = /key='([^']+)'\s+and\s+value='([^']+)'/gi;
      let m;
      while ((m = re.exec(q)) !== null) props.push([m[1], m[2]]);
      const matched = Array.from(files.values()).filter((f) => (!pm || f.parents.includes(pm[1])) && props.every(([k, v]) => f.appProperties[k] === v));
      const pageSizeRaw = Number(u.searchParams.get('pageSize') ?? '1000');
      const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(1000, Math.floor(pageSizeRaw)) : 1000;
      const pageToken = u.searchParams.get('pageToken');
      const startIdx = pageToken ? Math.max(0, Number(pageToken)) : 0;
      const slice = matched.slice(startIdx, startIdx + pageSize);
      const nextPageToken = startIdx + pageSize < matched.length ? String(startIdx + pageSize) : undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ...(nextPageToken ? { nextPageToken } : {}),
        files: slice.map((f) => ({ id: f.id, name: f.name, size: String(f.size), sha256Checksum: f.sha256Checksum, md5Checksum: f.md5Checksum, parents: f.parents, trashed: false, appProperties: f.appProperties })),
      }));
      return;
    }
    const fm = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (fm && method === 'GET' && decodeURIComponent(fm[1]) === driveRootFolderId && u.searchParams.get('alt') !== 'media') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: driveRootFolderId, name: 'Diwan-Encrypted-Backups-Private', mimeType: 'application/vnd.google-apps.folder', trashed: false, ownedByMe: true, parents: [] }));
      return;
    }
    if (fm && method === 'GET' && u.searchParams.get('alt') === 'media') {
      const rec = files.get(decodeURIComponent(fm[1]));
      if (!rec) { res.writeHead(404); res.end(); return; }
      downloadedBytes += rec.body.length;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(rec.body.length) });
      res.end(rec.body);
      return;
    }
    if (fm && method === 'GET') {
      const rec = files.get(decodeURIComponent(fm[1]));
      if (!rec) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...rec, body: undefined, trashed: false }));
      return;
    }
    if (fm && method === 'DELETE') {
      if (files.delete(decodeURIComponent(fm[1]))) deletedFileIds.push(decodeURIComponent(fm[1]));
      res.writeHead(204); res.end(); return;
    }
    res.writeHead(404); res.end();
  });

  const port = await listenLoopback(server);
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    url: baseUrl,
    tokenEndpoint: `${baseUrl}/oauth2/v4/token`,
    apiBaseUrl: `${baseUrl}/drive/v3`,
    uploadBaseUrl: `${baseUrl}/upload/drive/v3`,
    files,
    deletedFileIds,
    secretLeakViolations,
    revokeAuth: (v) => { authRevoked = v; },
    setQuotaBytes: (q) => { currentQuota = q; },
    injectStatusOnce: (method, pattern, status) => statusFaults.push({ method: method.toUpperCase(), pattern, status }),
    resetCreateRequestCount: () => { createRequestCount = 0; },
    getMetrics: () => ({ subrequests, createRequestCount, uploadedBytes, downloadedBytes, usedBytes: usedBytes(), fileCount: files.size, deletedCount: deletedFileIds.length }),
    close: () => closeServer(server),
  };
}

async function startLanHttpDouble(exportDir) {
  const root = path.resolve(exportDir);
  let online = true;
  let downloadBytes = 0;
  let requests = 0;
  const corruptOnce = new Set();
  const server = http.createServer((req, res) => {
    requests += 1;
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    if (!online) { res.writeHead(503); res.end(); return; }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    if (rel === 'generations/index.json') {
      const genRoot = path.join(root, 'generations');
      const ids = fs.existsSync(genRoot)
        ? fs.readdirSync(genRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && GENERATION_ID_RE.test(d.name) && fs.existsSync(path.join(genRoot, d.name, 'COMPLETE.json'))).map((d) => d.name).sort()
        : [];
      const b = Buffer.from(JSON.stringify({ generations: ids }), 'utf8');
      downloadBytes += b.length;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(b.length) });
      res.end(b);
      return;
    }
    const full = path.resolve(root, ...rel.split('/'));
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.lstatSync(full).isFile()) { res.writeHead(404); res.end(); return; }
    let buf = fs.readFileSync(full);
    if (corruptOnce.has(rel)) { corruptOnce.delete(rel); buf = Buffer.from(buf); if (buf.length > 0) buf[0] ^= 0xff; }
    let status = 200;
    let payload = buf;
    const hdrs = { 'content-type': 'application/octet-stream' };
    if (typeof req.headers.range === 'string') {
      const rm = /^bytes=(\d+)-(\d*)$/i.exec(req.headers.range.trim());
      if (rm) {
        const s = Number(rm[1]);
        const e = rm[2] ? Math.min(buf.length - 1, Number(rm[2])) : buf.length - 1;
        payload = buf.subarray(s, e + 1);
        status = 206;
        hdrs['content-range'] = `bytes ${s}-${e}/${buf.length}`;
      }
    }
    hdrs['content-length'] = String(payload.length);
    downloadBytes += payload.length;
    res.writeHead(status, hdrs);
    res.end(payload);
  });
  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    setOnline: (v) => { online = v; },
    corruptServedOnce: (rel) => corruptOnce.add(rel),
    getMetrics: () => ({ downloadBytes, requests }),
    close: () => closeServer(server),
  };
}

async function startTelegramSink() {
  const messages = [];
  const server = http.createServer(async (req, res) => {
    const body = await readRawBody(req);
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && /^\/bot[^/]+\/sendMessage$/.test(u.pathname)) {
      const p = JSON.parse(body.toString('utf8') || '{}');
      messages.push({ pathRedacted: '/bot[REDACTED]/sendMessage', text: String(p.text ?? '') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    messages,
    close: () => closeServer(server),
  };
}
async function verifyRestoredDatabaseAndFiles({
  dbUrl,
  storageRoot,
  expectedDocs,
  expectedHearings,
  expectedPaymentsTotal,
  expectedFeeTotal = 1500000n,
  expectedExpenseTotal = 120000n,
  expectedAdvanceTotal = 300000n,
  keyV1,
  keyV2,
  expectedIdentity1,
  expectedIdentity2,
}) {
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  try {
    const hearingRes = await c.query(`SELECT "hearing_date"::text AS d FROM "hearing" ORDER BY "hearing_date" ASC`);
    if (hearingRes.rowCount !== expectedHearings.length) {
      throw new Error(`VERIFY_HEARING_COUNT: expected ${expectedHearings.length}, got ${hearingRes.rowCount}`);
    }
    for (let i = 0; i < expectedHearings.length; i += 1) {
      if (hearingRes.rows[i].d !== expectedHearings[i]) {
        throw new Error(`VERIFY_CAIRO_DATE: expected ${expectedHearings[i]}, got ${hearingRes.rows[i].d}`);
      }
    }

    const finRes = await c.query(`
      SELECT "kind"::text AS kind, SUM("total_amount_piastres")::text AS total
      FROM "money_transaction"
      WHERE "status" = 'POSTED'
      GROUP BY "kind"
    `);
    const sums = Object.fromEntries(finRes.rows.map((r) => [r.kind, BigInt(r.total)]));
    if ((sums.FEE_CHARGE ?? 0n) !== expectedFeeTotal) throw new Error(`VERIFY_FIN_FEE: ${sums.FEE_CHARGE}`);
    if ((sums.FEE_PAYMENT ?? 0n) !== expectedPaymentsTotal) throw new Error(`VERIFY_FIN_PAY: ${sums.FEE_PAYMENT}`);
    if ((sums.REIMBURSABLE_EXPENSE ?? 0n) !== expectedExpenseTotal) throw new Error(`VERIFY_FIN_EXP: ${sums.REIMBURSABLE_EXPENSE}`);
    if ((sums.ADVANCE_RECEIPT ?? 0n) !== expectedAdvanceTotal) throw new Error(`VERIFY_FIN_ADV: ${sums.ADVANCE_RECEIPT}`);

    const idRes = await c.query(`SELECT "partyId", "identificationType", "ciphertext", "iv", "authTag", "keyId" FROM "party_identity" ORDER BY "keyId" ASC`);
    if (idRes.rowCount !== 2) throw new Error(`VERIFY_IDENTITY_COUNT: ${idRes.rowCount}`);
    const dec1 = decryptSyntheticIdentity(idRes.rows[0], idRes.rows[0].keyId === 'k2026_01' ? keyV1 : keyV2);
    const dec2 = decryptSyntheticIdentity(idRes.rows[1], idRes.rows[1].keyId === 'k2026_01' ? keyV1 : keyV2);
    if (dec1 !== expectedIdentity1 || dec2 !== expectedIdentity2) {
      throw new Error('VERIFY_IDENTITY_DECRYPT_MISMATCH');
    }

    const sessRes = await c.query(`SELECT COUNT(*)::int AS cnt FROM "session"`);
    if (sessRes.rows[0].cnt !== 0) {
      throw new Error(`VERIFY_OLD_SESSIONS_NOT_REVOKED: ${sessRes.rows[0].cnt} active session(s) remain`);
    }

    const docRes = await c.query(`SELECT "object_key", "sha256", "size_bytes" FROM "document_version" ORDER BY "version_number" ASC`);
    if (docRes.rowCount !== expectedDocs.length) {
      throw new Error(`VERIFY_DOC_COUNT: expected ${expectedDocs.length}, got ${docRes.rowCount}`);
    }
    const readyRoot = path.join(storageRoot, 'ready');
    for (let i = 0; i < expectedDocs.length; i += 1) {
      const row = docRes.rows[i];
      const fullPath = path.join(readyRoot, ...row.object_key.split('/'));
      if (!fs.existsSync(fullPath)) throw new Error(`VERIFY_DOC_MISSING: ${row.object_key}`);
      const buf = fs.readFileSync(fullPath);
      if (buf.length !== Number(row.size_bytes) || sha256Buffer(buf) !== expectedDocs[i].sha256 || row.sha256 !== expectedDocs[i].sha256) {
        throw new Error(`VERIFY_DOC_SHA_MISMATCH: ${row.object_key}`);
      }
    }
    return {
      hearingsVerified: expectedHearings.length,
      documentsVerified: expectedDocs.length,
      identitiesDecrypted: 2,
      oldSessionsRemaining: sessRes.rows[0].cnt,
      totalsPiastres: {
        feeCharge: (sums.FEE_CHARGE ?? 0n).toString(),
        feePayment: (sums.FEE_PAYMENT ?? 0n).toString(),
        reimbursableExpense: (sums.REIMBURSABLE_EXPENSE ?? 0n).toString(),
        advanceReceipt: (sums.ADVANCE_RECEIPT ?? 0n).toString(),
      },
    };
  } finally {
    await c.end();
  }
}

async function runDriveWorkerUntilDone(env, coordinator, maxTicks = 30, nowFn = () => Date.now()) {
  let ticks = 0;
  let ociApiRequests = 0;
  let ociBytesRead = 0;
  let driveBytesUploaded = 0;
  let uploadedObjects = 0;
  let skippedObjects = 0;
  let repairedObjects = 0;
  let maxSubrequestsPerTick = 0;
  let last = null;
  while (ticks < maxTicks) {
    ticks += 1;
    last = await runOciToDriveSync(env, { coordinator, nowFn, sleepFn: async () => {} });
    maxSubrequestsPerTick = Math.max(maxSubrequestsPerTick, last.subrequestsUsed ?? 0);
    ociApiRequests += last.ociApiRequestsUsed ?? 0;
    ociBytesRead += last.ociBytesRead ?? 0;
    driveBytesUploaded += last.driveBytesUploaded ?? 0;
    uploadedObjects += last.uploadedObjects ?? 0;
    skippedObjects += last.skippedObjects ?? 0;
    repairedObjects += last.repairedObjects ?? 0;
    if (last.status === 'COMPLETE') break;
    if (last.status !== 'IN_PROGRESS') {
      throw new Error(`WORKER_SYNC_FAILED: status=${last.status} code=${last.errorCode}`);
    }
  }
  if (!last || last.status !== 'COMPLETE') {
    throw new Error(`WORKER_SYNC_INCOMPLETE: exceeded ${maxTicks} ticks`);
  }
  return {
    ticks,
    generationId: last.generationId,
    maxSubrequestsPerTick,
    ociApiRequests,
    ociBytesRead,
    driveBytesUploaded,
    uploadedObjects,
    skippedObjects,
    repairedObjects,
  };
}

export async function runT20ReplicationDrill(opts = {}) {
  const appDir = opts.appDir ? path.resolve(opts.appDir) : REPO_ROOT;
  const hasBuildId = fs.existsSync(path.join(appDir, '.next', 'BUILD_ID'));
  const withAppVerify = opts.withAppVerify === true || (opts.withAppVerify !== false && hasBuildId);
  const rel = hasBuildId
    ? readBuildReleaseIdentity(appDir)
    : {
        appReleaseVersion: 'rel-t20-drill-001',
        gitRevision: '1234567890abcdef1234567890abcdef12345678',
        nextBuildId: undefined,
        buildArtifactSha256: undefined,
      };

  const drillTag = `t20-drill-${process.pid}-${Date.now()}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-${drillTag}-`));
  const createdContainers = [];
  const createdDbs = [];
  const adminUrlRaw = opts.adminDatabaseUrl ?? null;

  const resticPassword = crypto.randomBytes(20).toString('hex');
  const escrowPassphrase = `escrow-${crypto.randomBytes(12).toString('hex')}`;
  const hmacKey = crypto.randomBytes(24).toString('hex');
  const keyV1 = crypto.randomBytes(32).toString('hex');
  const keyV2 = crypto.randomBytes(32).toString('hex');
  const betterAuthSecret = crypto.randomBytes(32).toString('hex');
  const ownerPassword = `DrillOwner!${crypto.randomBytes(8).toString('hex')}`;
  const ownerEmail = `owner-t20-${process.pid}@synthetic.local`;
  const ownerTotpSecret = base32Encode(crypto.randomBytes(20));
  const ownerBackupCodes = [`t20rc0-${crypto.randomBytes(3).toString('hex')}`];
  const writerKey = { accessKeyId: `ociw-${crypto.randomBytes(6).toString('hex')}`, secretAccessKey: crypto.randomBytes(20).toString('hex') };
  const readerKey = { accessKeyId: `ocir-${crypto.randomBytes(6).toString('hex')}`, secretAccessKey: crypto.randomBytes(20).toString('hex') };
  const telegramToken = `123456789:${crypto.randomBytes(16).toString('base64url')}`;
  const telegramChatId = '-100777888999';

  const secretList = [
    resticPassword, escrowPassphrase, hmacKey, keyV1, keyV2, betterAuthSecret,
    ownerPassword, ownerTotpSecret, writerKey.secretAccessKey, readerKey.secretAccessKey,
    telegramToken, telegramChatId,
  ];

  const srcStorageRoot = path.join(tmpRoot, 'src-storage');
  const srcReadyRoot = path.join(srcStorageRoot, 'ready');
  const resticRepo = path.join(tmpRoot, 'restic-repo');
  const exportDir = path.join(tmpRoot, 'export');
  const lanReplicaDir = path.join(tmpRoot, 'lan-replica');
  const escrowPath = path.join(tmpRoot, 'key-escrow.enc.json');
  const inventoryCachePath = path.join(tmpRoot, 'oci-inventory-cache.json');
  const budgetLedgerPath = path.join(tmpRoot, 'oci-budget-ledger.json');
  const statusLedgerPath = path.join(tmpRoot, 'replication-status.json');
  const markerPath = path.join(tmpRoot, 'ops', 'backup-status.json');
  fs.mkdirSync(srcReadyRoot, { recursive: true });
  fs.mkdirSync(lanReplicaDir, { recursive: true });

  const savedRestoreMode = process.env.RESTORE_MODE;
  delete process.env.RESTORE_MODE;

  let oci = null;
  let drive = null;
  let lanHttp = null;
  let telegram = null;
  let adminClient = null;
  let sourceApp = null;
  let restoredApp = null;
  let preBackupSessionCookie = null;
  const startedAtMs = Date.now();

  const provisionEmptyDb = async (label) => {
    if (adminUrlRaw) {
      const dbName = `t20_${label}_${process.pid}_${crypto.randomBytes(3).toString('hex')}`.toLowerCase();
      await adminClient.query(`CREATE DATABASE "${dbName}"`);
      createdDbs.push(dbName);
      const u = new URL(adminUrlRaw);
      u.pathname = `/${dbName}`;
      return u.toString();
    }
    const port = await getFreePort();
    const pass = crypto.randomBytes(12).toString('hex');
    const cName = `${drillTag}-${label}`;
    runDocker(
      [
        'run', '-d', '--name', cName,
        '-e', `POSTGRES_USER=drill_${label}`,
        '-e', 'POSTGRES_PASSWORD',
        '-e', `POSTGRES_DB=diwan_${label}`,
        '-p', `127.0.0.1:${port}:5432`,
        PINNED_POSTGRES_IMAGE,
      ],
      { POSTGRES_PASSWORD: pass }
    );
    createdContainers.push(cName);
    const url = `postgresql://drill_${label}:${pass}@127.0.0.1:${port}/diwan_${label}`;
    await waitForPg(url);
    return url;
  };

  try {
    if (adminUrlRaw) {
      adminClient = new Client({ connectionString: adminUrlRaw });
      await adminClient.connect();
    }

    const srcDbUrl = await provisionEmptyDb('src');
    applyAllMigrations(srcDbUrl);

    const ownerId = crypto.randomUUID();
    const party1Id = crypto.randomUUID();
    const party2Id = crypto.randomUUID();
    const matterId = crypto.randomUUID();
    const mpId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const procId = crypto.randomUUID();
    const hearing1Id = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const ver1Id = crypto.randomUUID();
    const feeRecAccId = crypto.randomUUID();
    const cashAccId = crypto.randomUUID();
    const feeDebitLineId = crypto.randomUUID();
    const identity1Plain = '29001011234567';
    const identity2Plain = '29505059876543';

    const pdf1 = buildGenuineMultipagePdf({
      title: 'LawOffice T20 Gen1 PDF',
      page1Text: 'T20 Replication Drill PDF One Page One',
      page2Text: 'T20 Replication Drill PDF One Page Two',
    });
    const pdf1Sha = sha256Buffer(pdf1);
    const pdf1Key = `docs/${docId}/v1.pdf`;
    fs.mkdirSync(path.dirname(path.join(srcReadyRoot, pdf1Key)), { recursive: true });
    fs.writeFileSync(path.join(srcReadyRoot, pdf1Key), pdf1);

    const srcClient = new Client({ connectionString: srcDbUrl });
    await srcClient.connect();
    try {
      const hashedPassword = await hashPassword(ownerPassword);
      const encTotpSecret = await symmetricEncrypt({ key: betterAuthSecret, data: `base32:${ownerTotpSecret}` });
      const encBackupCodes = await symmetricEncrypt({ key: betterAuthSecret, data: JSON.stringify(ownerBackupCodes) });

      await srcClient.query(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "role", "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt") VALUES ($1, 'محامي تجريبي', $2, true, 'OWNER', true, 1, NOW(), NOW())`, [ownerId, ownerEmail]);
      await srcClient.query(`INSERT INTO "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt") VALUES ($1, $2, 'credential', $2, $3, NOW(), NOW())`, [crypto.randomUUID(), ownerId, hashedPassword]);
      await srcClient.query(`INSERT INTO "twoFactor" ("id", "secret", "backupCodes", "userId", "verified", "failedVerificationCount") VALUES ($1, $2, $3, $4, true, 0)`, [crypto.randomUUID(), encTotpSecret, encBackupCodes, ownerId]);
      await srcClient.query(`INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId") VALUES ($1, NOW() + INTERVAL '1 day', $2, NOW(), NOW(), $3)`, [crypto.randomUUID(), `synth-prebackup-sess-${crypto.randomBytes(8).toString('hex')}`, ownerId]);
      await srcClient.query(`INSERT INTO "office_bootstrap" ("id", "isClosed", "closedAt", "ownerId") VALUES ('singleton', true, NOW(), $1)`, [ownerId]);
      await srcClient.query(`INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt") VALUES ($1, 'PERSON', 'أحمد موكل تجريبي', 'احمد موكل تجريبي', $3, $3, NOW(), NOW()), ($2, 'PERSON', 'سارة موكلة تجريبية', 'ساره موكله تجريبيه', $3, $3, NOW(), NOW())`, [party1Id, party2Id, ownerId]);
      const id1 = encryptSyntheticIdentity(identity1Plain, party1Id, 'NATIONAL_ID', keyV1, 'k2026_01');
      const id2 = encryptSyntheticIdentity(identity2Plain, party2Id, 'NATIONAL_ID', keyV2, 'k2026_02');
      await srcClient.query(`INSERT INTO "party_identity" ("id", "partyId", "identificationType", "ciphertext", "iv", "authTag", "keyId", "encryptionVersion", "lastFour", "createdById") VALUES ($1, $2, 'NATIONAL_ID', $3, $4, $5, $6, 1, $7, $8), ($9, $10, 'NATIONAL_ID', $11, $12, $13, $14, 1, $15, $8)`, [crypto.randomUUID(), party1Id, id1.ciphertext, id1.iv, id1.authTag, id1.keyId, id1.lastFour, ownerId, crypto.randomUUID(), party2Id, id2.ciphertext, id2.iv, id2.authTag, id2.keyId, id2.lastFour]);
      await srcClient.query(`INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "createdById", "updatedById", "createdAt", "updatedAt") VALUES ($1, 'T20-2026-0001', 'قضية تجربة النسخ الاحتياطي', 'LITIGATION', 'ACTIVE', $2, $2, NOW(), NOW())`, [matterId, ownerId]);
      await srcClient.query(`INSERT INTO "matter_party" ("id", "matterId", "partyId", "role", "isPrimaryContact", "billingEnabled", "version", "createdById", "updatedById", "createdAt", "updatedAt") VALUES ($1, $2, $3, 'CLIENT', true, true, 1, $4, $4, NOW(), NOW())`, [mpId, matterId, party1Id, ownerId]);
      await srcClient.query(`INSERT INTO "court" ("id", "name", "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt") VALUES ($1, 'محكمة جنوب القاهرة التجريبية', 'محكمه جنوب القاهره التجريبيه', $2, $2, NOW(), NOW())`, [courtId, ownerId]);
      await srcClient.query(`INSERT INTO "proceeding" ("id", "matterId", "courtId", "instance", "status", "createdById", "updatedById", "createdAt", "updatedAt") VALUES ($1, $2, $3, 'FIRST_INSTANCE', 'ACTIVE', $4, $4, NOW(), NOW())`, [procId, matterId, courtId, ownerId]);
      await srcClient.query(`INSERT INTO "hearing" ("id", "proceeding_id", "hearing_date", "status", "created_by_id", "updated_by_id", "created_at", "updated_at") VALUES ($1, $2, '2026-10-30', 'SCHEDULED', $3, $3, NOW(), NOW())`, [hearing1Id, procId, ownerId]);

      const feeBasisAccId = crypto.randomUUID();
      const expRecAccId = crypto.randomUUID();
      const advAccId = crypto.randomUUID();
      const txFeeId = crypto.randomUUID();
      const txPayId = crypto.randomUUID();
      const txExpId = crypto.randomUUID();
      const txAdvId = crypto.randomUUID();
      const payCreditLineId = crypto.randomUUID();
      const expDebitLineId = crypto.randomUUID();
      const feeAgreementId = crypto.randomUUID();

      await srcClient.query('BEGIN');
      await srcClient.query(`INSERT INTO "money_account" ("id", "type", "matter_id", "client_matter_party_id", "cash_method", "currency", "created_at") VALUES ($1, 'FEE_RECEIVABLE', $6, $7, NULL, 'EGP', NOW()), ($2, 'FEE_BASIS', $6, $7, NULL, 'EGP', NOW()), ($3, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP', NOW()), ($4, 'EXPENSE_RECEIVABLE', $6, $7, NULL, 'EGP', NOW()), ($5, 'CLIENT_ADVANCE', $6, $7, NULL, 'EGP', NOW())`, [feeRecAccId, feeBasisAccId, cashAccId, expRecAccId, advAccId, matterId, mpId]);
      await srcClient.query(`INSERT INTO "money_transaction" ("id", "kind", "status", "transaction_date", "currency", "total_amount_piastres", "payment_method", "description", "matter_id", "payer_party_id", "created_by_id", "created_at") VALUES ($1, 'FEE_CHARGE', 'DRAFT', '2026-10-01', 'EGP', 1500000, NULL, 'أتعاب محاماة', $5, NULL, $7, NOW()), ($2, 'FEE_PAYMENT', 'DRAFT', '2026-10-02', 'EGP', 500000, 'CASH', 'دفعة أتعاب', $5, $6, $7, NOW()), ($3, 'REIMBURSABLE_EXPENSE', 'DRAFT', '2026-10-03', 'EGP', 120000, 'CASH', 'رسوم قضائية', $5, NULL, $7, NOW()), ($4, 'ADVANCE_RECEIPT', 'DRAFT', '2026-10-04', 'EGP', 300000, 'CASH', 'أمانة عميل', $5, $6, $7, NOW())`, [txFeeId, txPayId, txExpId, txAdvId, matterId, party1Id, ownerId]);
      await srcClient.query(`INSERT INTO "money_line" ("id", "transaction_id", "account_id", "side", "amount_piastres", "currency", "matter_id", "client_matter_party_id", "created_at") VALUES ($1, $3, $7, 'DEBIT', 1500000, 'EGP', $12, $13, NOW()), ($14, $3, $8, 'CREDIT', 1500000, 'EGP', $12, $13, NOW()), ($15, $4, $9, 'DEBIT', 500000, 'EGP', NULL, NULL, NOW()), ($2, $4, $7, 'CREDIT', 500000, 'EGP', $12, $13, NOW()), ($16, $5, $10, 'DEBIT', 120000, 'EGP', $12, $13, NOW()), ($17, $5, $9, 'CREDIT', 120000, 'EGP', NULL, NULL, NOW()), ($18, $6, $9, 'DEBIT', 300000, 'EGP', NULL, NULL, NOW()), ($19, $6, $11, 'CREDIT', 300000, 'EGP', $12, $13, NOW())`, [feeDebitLineId, payCreditLineId, txFeeId, txPayId, txExpId, txAdvId, feeRecAccId, feeBasisAccId, cashAccId, expRecAccId, advAccId, matterId, mpId, crypto.randomUUID(), crypto.randomUUID(), expDebitLineId, crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]);
      await srcClient.query(`UPDATE "money_transaction" SET "status" = 'POSTED', "posted_by_id" = $1, "posted_at" = '2026-10-04T12:00:00.000Z' WHERE "id" = ANY($2::text[])`, [ownerId, [txFeeId, txPayId, txExpId, txAdvId]]);
      await srcClient.query(`INSERT INTO "money_allocation" ("id", "settlement_line_id", "receivable_line_id", "amount_piastres", "currency", "action", "created_by_id", "created_at") VALUES ($1, $2, $3, 500000, 'EGP', 'APPLY', $4, NOW())`, [crypto.randomUUID(), payCreditLineId, feeDebitLineId, ownerId]);
      await srcClient.query(`INSERT INTO "fee_agreement" ("id", "matter_id", "client_matter_party_id", "description", "charging_method", "status", "total_amount_piastres", "currency", "agreement_date", "approved_at", "approved_by_id", "approved_transaction_id", "version", "created_by_id", "updated_by_id", "created_at", "updated_at") VALUES ($1, $2, $3, 'اتفاقية أتعاب', 'FIXED', 'APPROVED', 1500000, 'EGP', '2026-10-01', '2026-10-01T12:00:00.000Z', $4, $5, 1, $4, $4, NOW(), NOW())`, [feeAgreementId, matterId, mpId, ownerId, txFeeId]);
      await srcClient.query(`INSERT INTO "fee_charge" ("id", "fee_agreement_id", "matter_id", "client_matter_party_id", "installment_number", "description", "amount_piastres", "currency", "receivable_line_id", "created_by_id", "created_at") VALUES ($1, $2, $3, $4, 1, 'أتعاب محاماة', 1500000, 'EGP', $5, $6, NOW())`, [crypto.randomUUID(), feeAgreementId, matterId, mpId, feeDebitLineId, ownerId]);
      await srcClient.query(`INSERT INTO "expense" ("id", "expense_group_id", "matter_id", "client_matter_party_id", "description", "category", "expense_date", "amount_piastres", "currency", "funding", "reimbursable", "transaction_id", "ledger_line_id", "created_by_id", "created_at") VALUES ($1, $2, $3, $4, 'رسوم قضائية', 'COURT_FEES', '2026-10-03', 120000, 'EGP', 'LAWYER', true, $5, $6, $7, NOW())`, [crypto.randomUUID(), crypto.randomUUID(), matterId, mpId, txExpId, expDebitLineId, ownerId]);
      await srcClient.query('COMMIT');

      await srcClient.query(`INSERT INTO "document" ("id", "matter_id", "title", "title_normalized", "document_type", "created_by_id", "updated_by_id") VALUES ($1, $2, 'مذكرة أولى', 'مذكره اولي', 'MEMORANDUM', $3, $3)`, [docId, matterId, ownerId]);
      await srcClient.query(`INSERT INTO "document_version" ("id", "document_id", "version_number", "object_key", "original_filename", "declared_mime", "detected_mime", "size_bytes", "sha256", "upload_status", "scan_status", "created_by_id") VALUES ($1, $2, 1, $3, 'gen1.pdf', 'application/pdf', 'application/pdf', $4, $5, 'READY', 'NOT_SCANNED_POLICY', $6)`, [ver1Id, docId, pdf1Key, pdf1.length, pdf1Sha, ownerId]);
      await srcClient.query(`UPDATE "document" SET "current_version_id" = $2 WHERE "id" = $1`, [docId, ver1Id]);
    } finally {
      await srcClient.end();
    }
    writeEscrowBundleFile(escrowPath, encryptKeyEscrowBundle({
      passphrase: escrowPassphrase,
      payload: { partyIdentityKeys: { k2026_01: keyV1, k2026_02: keyV2 }, betterAuthSecret, partyIdempotencySecret: betterAuthSecret },
    }));

    const bucket = 'diwan-pilot-backups-encrypted';
    const region = 'me-jeddah-1';
    oci = await startOciDouble({ bucket, region, writerKey, readerKey, retentionEnabled: true });
    const allForbiddenSecrets = [
      resticPassword,
      escrowPassphrase,
      keyV1,
      keyV2,
      betterAuthSecret,
      hmacKey,
      writerKey.secretAccessKey,
      readerKey.secretAccessKey,
      telegramToken,
      telegramChatId,
      ownerPassword,
      ownerTotpSecret,
      ...ownerBackupCodes,
    ].filter((v) => typeof v === 'string' && v.length >= 4);
    drive = await startDriveDouble({ driveRootFolderId: 'diwanDrillRoot01', quotaBytes: 500_000_000, forbiddenSecrets: allForbiddenSecrets });
    lanHttp = await startLanHttpDouble(exportDir);
    telegram = await startTelegramSink();

    const ociCfg = { namespace: 'nsdrill', bucketName: bucket, region, identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    let drillClockMs = Date.now();
    const nowClockFn = () => drillClockMs;
    const workerEnv = {
      WORKER_SYNC_ENABLED: 'true',
      ALLOW_LOOPBACK_ENDPOINTS: 'true',
      OCI_REGION: region,
      OCI_NAMESPACE: 'nsdrill',
      OCI_BUCKET_NAME: bucket,
      OCI_ENDPOINT_OVERRIDE: oci.url,
      OCI_ACCESS_KEY_ID: readerKey.accessKeyId,
      OCI_SECRET_KEY: readerKey.secretAccessKey,
      GOOGLE_TOKEN_ENDPOINT: drive.tokenEndpoint,
      GOOGLE_DRIVE_API_BASE_URL: drive.apiBaseUrl,
      GOOGLE_DRIVE_UPLOAD_BASE_URL: drive.uploadBaseUrl,
      GOOGLE_CLIENT_ID: 'synth-cid',
      GOOGLE_CLIENT_SECRET: 'synth-csec',
      GOOGLE_REFRESH_TOKEN: 'synth-rtok',
      DRIVE_ROOT_FOLDER_ID: 'diwanDrillRoot01',
      MAX_SUBREQUESTS_PER_RUN: '36',
      CHUNK_SIZE_BYTES: String(256 * 1024),
      IDLE_RECHECK_INTERVAL_MS: String(30 * 60 * 1000),
      DRIFT_CHECK_INTERVAL_MS: String(30 * 60 * 1000),
      REQUIRE_MANIFEST_HMAC: 'true',
      REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      TELEGRAM_ALERTS_ENABLED: 'true',
      TELEGRAM_BOT_TOKEN: telegramToken,
      TELEGRAM_CHAT_ID: telegramChatId,
      TELEGRAM_API_BASE_URL: telegram.url,
    };
    const usageSnap = () => ({
      capturedAtUtc: new Date().toISOString(),
      ociStorageUsedBytes: oci.getMetrics().storageBytes,
      ociApiRequestsUsed: oci.getMetrics().apiTotal,
      ociEgressBytesUsed: oci.getMetrics().downloadBytes,
      driveTotalBytes: 15_000_000_000,
      driveUsedBytes: drive.getMetrics().usedBytes,
    });
    let coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const runBackupAndPublish = async (prevGenId = null, tag = 'gen') => {
      const bkp = await runCoordinatedBackup({
        databaseUrl: srcDbUrl, storageRoot: srcStorageRoot, resticRepo, resticPassword, markerPath,
        repositoryTarget: 'LOCAL', verifyReadData: true, officeId: 'drill', environment: 'local', setName: 't20',
        backupHostId: 'drill-host-1', appDir, appReleaseVersion: rel.appReleaseVersion, gitRevision: rel.gitRevision,
        nextBuildId: rel.nextBuildId, buildArtifactSha256: rel.buildArtifactSha256,
      });
      const pub = await publishLocalGeneration({
        repoDir: resticRepo, exportDir, databaseUrl: srcDbUrl,
        leaseFilePath: path.join(tmpRoot, 'gen.lease'),
        generationId: `gen-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(4).toString('hex')}`,
        previousGenerationId: prevGenId, backupSetId: bkp.backupSetId, backupHostId: 'drill-host-1',
        sourceBackupId: bkp.backupId, resticSnapshotId: bkp.resticSnapshotId,
        snapshotConsistentAt: bkp.snapshotConsistentAt, appReleaseVersion: rel.appReleaseVersion,
        gitRevision: rel.gitRevision, hmacKey, statusLedgerPath,
      });
      return { bkp, pub, tag };
    };

    // Ensure status ledger initialized
    createEmptyStatusLedger({ now: new Date().toISOString() });

    // Capture a REAL pre-backup signed session cookie when Stage 2 app verification is enabled
    if (withAppVerify && hasBuildId) {
      sourceApp = await startIsolatedAppServer({
        appDir,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        betterAuthSecret,
        partyIdentityKeys: { k2026_01: keyV1, k2026_02: keyV2 },
        currentKeyId: 'k2026_02',
        partyIdempotencySecret: betterAuthSecret,
        restoreMode: false,
        opsDir: path.dirname(markerPath),
      });
      const preBackupLogin = await obtainSessionCookieViaHttp({
        baseUrl: sourceApp.baseUrl,
        email: ownerEmail,
        password: ownerPassword,
        totpSecret: ownerTotpSecret,
      });
      if (!preBackupLogin.ok || !preBackupLogin.cookieHeader) {
        throw new Error(`PRE_BACKUP_LOGIN_FAILED: status=${preBackupLogin.status}`);
      }
      preBackupSessionCookie = preBackupLogin.cookieHeader;
      await sourceApp.stop();
      sourceApp = null;
    }

    // --- GEN 1 (Initial Seed) ---
    const g1 = await runBackupAndPublish(null, 'gen1');

    // R1-06 proof: zero outbound HTTP requests on cold-cache disabled OCI export!
    oci.clearRequestLog();
    let disabledOciCode = null;
    try {
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: writerKey.accessKeyId, secretAccessKey: writerKey.secretAccessKey, exportDir, generationId: g1.pub.generationId, hmacKey, requireHmac: true, inventoryCachePath, cloudReplicationEnabled: false, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: usageSnap() });
    } catch (e) {
      disabledOciCode = e?.code ?? null;
    }
    const disabledOciPreflightRequests = oci.requestLog.length;
    if (disabledOciCode !== 'CLOUD_REPLICATION_DISABLED' || disabledOciPreflightRequests !== 0) {
      throw new Error(`R1_06_FAILED: code=${disabledOciCode} requests=${disabledOciPreflightRequests}`);
    }

    const lan1 = await pullEncryptedBackupLan({ destinationDir: lanReplicaDir, allowTestPathOutsideSyncCheck: true, httpSourceUrl: lanHttp.url, hmacKey, requireHmac: true, statusLedgerPath });
    const oci1 = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: writerKey.accessKeyId, secretAccessKey: writerKey.secretAccessKey, exportDir, generationId: g1.pub.generationId, hmacKey, requireHmac: true, inventoryCachePath, budgetLedgerPath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: usageSnap() });
    const ociWritesBeforeWorker1 = oci.getMetrics().byMethod.PUT ?? 0;
    coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const drv1 = await runDriveWorkerUntilDone(workerEnv, coordinator, 30, nowClockFn);
    const homeRelayWritesDuringWorker1 = (oci.getMetrics().byMethod.PUT ?? 0) - ociWritesBeforeWorker1;

    // --- GEN 2 (Identical Repeat via REAL scheduled entrypoint runLocalBackupAndPublish!) ---
    const g2Run = await runLocalBackupAndPublish({
      repoDir: resticRepo,
      exportDir,
      storageRoot: srcStorageRoot,
      databaseUrl: srcDbUrl,
      resticPassword,
      markerPath,
      leaseFilePath: path.join(tmpRoot, 'gen.lease'),
      lockFilePath: path.join(tmpRoot, 'local-run.lock'),
      officeId: 'drill',
      backupEnv: 'local',
      setName: 't20',
      backupHostId: 'drill-host-1',
      appDir,
      hmacKey,
      statusLedgerPath,
    });
    const g2 = { bkp: g2Run, pub: g2Run };
    const lan2 = await pullEncryptedBackupLan({ destinationDir: lanReplicaDir, allowTestPathOutsideSyncCheck: true, httpSourceUrl: lanHttp.url, hmacKey, requireHmac: true, statusLedgerPath });
    const oci2 = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: writerKey.accessKeyId, secretAccessKey: writerKey.secretAccessKey, exportDir, generationId: g2.pub.generationId, hmacKey, requireHmac: true, inventoryCachePath, budgetLedgerPath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: usageSnap() });
    coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const drv2 = await runDriveWorkerUntilDone(workerEnv, coordinator, 30, nowClockFn);

    // --- GEN 3 (Incremental Delta: +PDF2, +Hearing2, +2500 EGP payment) ---
    const pdf2 = buildGenuineMultipagePdf({
      title: 'LawOffice T20 Gen3 PDF',
      page1Text: 'T20 Replication Drill PDF Two Page One',
      page2Text: 'T20 Replication Drill PDF Two Page Two',
    });
    const pdf2Sha = sha256Buffer(pdf2);
    const pdf2Key = `docs/${docId}/v2.pdf`;
    fs.writeFileSync(path.join(srcReadyRoot, pdf2Key), pdf2);
    const c3 = new Client({ connectionString: srcDbUrl });
    await c3.connect();
    try {
      const ver2Id = crypto.randomUUID();
      const txPay2Id = crypto.randomUUID();
      await c3.query(`INSERT INTO "hearing" ("id", "proceeding_id", "hearing_date", "status", "created_by_id", "updated_by_id", "created_at", "updated_at") VALUES ($1, $2, '2026-11-15', 'SCHEDULED', $3, $3, NOW(), NOW())`, [crypto.randomUUID(), procId, ownerId]);
      await c3.query('BEGIN');
      await c3.query(`INSERT INTO "money_transaction" ("id", "kind", "status", "transaction_date", "currency", "total_amount_piastres", "payment_method", "description", "matter_id", "payer_party_id", "created_by_id", "created_at") VALUES ($1, 'FEE_PAYMENT', 'DRAFT', '2026-11-01', 'EGP', 250000, 'CASH', 'دفعة إضافية', $2, $3, $4, NOW())`, [txPay2Id, matterId, party1Id, ownerId]);
      const p2Cr = crypto.randomUUID();
      await c3.query(`INSERT INTO "money_line" ("id", "transaction_id", "account_id", "side", "amount_piastres", "currency", "matter_id", "client_matter_party_id", "created_at") VALUES ($1, $3, $4, 'DEBIT', 250000, 'EGP', NULL, NULL, NOW()), ($2, $3, $5, 'CREDIT', 250000, 'EGP', $6, $7, NOW())`, [crypto.randomUUID(), p2Cr, txPay2Id, cashAccId, feeRecAccId, matterId, mpId]);
      await c3.query(`UPDATE "money_transaction" SET "status" = 'POSTED', "posted_by_id" = $1, "posted_at" = '2026-11-01T12:00:00.000Z' WHERE "id" = $2`, [ownerId, txPay2Id]);
      await c3.query(`INSERT INTO "money_allocation" ("id", "settlement_line_id", "receivable_line_id", "amount_piastres", "currency", "action", "created_by_id", "created_at") VALUES ($1, $2, $3, 250000, 'EGP', 'APPLY', $4, NOW())`, [crypto.randomUUID(), p2Cr, feeDebitLineId, ownerId]);
      await c3.query('COMMIT');
      await c3.query(`INSERT INTO "document_version" ("id", "document_id", "version_number", "object_key", "original_filename", "declared_mime", "detected_mime", "size_bytes", "sha256", "upload_status", "scan_status", "created_by_id") VALUES ($1, $2, 2, $3, 'gen3.pdf', 'application/pdf', 'application/pdf', $4, $5, 'READY', 'NOT_SCANNED_POLICY', $6)`, [ver2Id, docId, pdf2Key, pdf2.length, pdf2Sha, ownerId]);
      await c3.query(`UPDATE "document" SET "current_version_id" = $2 WHERE "id" = $1`, [docId, ver2Id]);
    } finally {
      await c3.end();
    }

    const g3 = await runBackupAndPublish(g2.pub.generationId, 'gen3');

    const leaseHold = await acquireGenerationLease({ leaseFilePath: path.join(tmpRoot, 'gen.lease') });
    let competingLeaseBlocked = false;
    try {
      await acquireGenerationLease({ leaseFilePath: path.join(tmpRoot, 'gen.lease') });
    } catch (e) {
      competingLeaseBlocked = e?.code === 'GENERATION_LEASE_HELD';
    } finally {
      await leaseHold.release();
    }

    lanHttp.setOnline(false);
    let offlineFailed = false;
    try {
      await pullEncryptedBackupLan({ destinationDir: lanReplicaDir, allowTestPathOutsideSyncCheck: true, httpSourceUrl: lanHttp.url, hmacKey, requireHmac: true });
    } catch {
      offlineFailed = true;
    }
    lanHttp.setOnline(true);
    const lan3 = await pullEncryptedBackupLan({ destinationDir: lanReplicaDir, allowTestPathOutsideSyncCheck: true, httpSourceUrl: lanHttp.url, hmacKey, requireHmac: true, statusLedgerPath });

    let budgetBlockedOci = false;
    try {
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: writerKey.accessKeyId, secretAccessKey: writerKey.secretAccessKey, exportDir, generationId: g3.pub.generationId, hmacKey, requireHmac: true, inventoryCachePath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: { ...usageSnap(), ociStorageUsedBytes: 19_000_000_000 } });
    } catch (e) {
      budgetBlockedOci = e?.code === 'BUDGET_OCI_STORAGE_EXCEEDED';
    }

    const oci3 = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: writerKey.accessKeyId, secretAccessKey: writerKey.secretAccessKey, exportDir, generationId: g3.pub.generationId, hmacKey, requireHmac: true, inventoryCachePath, budgetLedgerPath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: usageSnap() });

    // Fault drill: Drive 403 storageQuotaExceeded BEFORE Gen 3 uploads new packs -> ZERO deletions + alert
    const driveFilesBeforeQuota = drive.files.size;
    drive.setQuotaBytes(drive.getMetrics().usedBytes + 10);
    coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const quotaFault = await runOciToDriveSync(workerEnv, { coordinator, nowFn: nowClockFn, sleepFn: async () => {} });
    drive.setQuotaBytes(500_000_000);

    // R2-02 overlap fencing check during Gen 3 sync
    oci.injectStatusOnce('GET', '/repo/', 429);
    drive.injectStatusOnce('POST', '/upload/drive/v3/files', 503);
    coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const [ov1, ov2] = await Promise.all([
      runOciToDriveSync(workerEnv, { coordinator, nowFn: nowClockFn, sleepFn: async () => {} }),
      runOciToDriveSync(workerEnv, { coordinator, nowFn: nowClockFn, sleepFn: async () => {} }),
    ]);
    const workerOverlap = {
      blockedCount: [ov1, ov2].filter((r) => r.status === 'BLOCKED' && r.errorCode === 'SYNC_LEASE_ACTIVE').length,
      statuses: [ov1.status, ov2.status],
    };
    const drv3 = await runDriveWorkerUntilDone(workerEnv, coordinator, 30, nowClockFn);
    const drv3SkippedTotal = (ov1.skippedObjects ?? 0) + (ov2.skippedObjects ?? 0) + drv3.skippedObjects;
    const drv3BytesTotal = (ov1.driveBytesUploaded ?? 0) + (ov2.driveBytesUploaded ?? 0) + drv3.driveBytesUploaded;
    const drv3MaxSubrequests = Math.max(
      drv1.maxSubrequestsPerTick,
      drv2.maxSubrequestsPerTick,
      ov1.subrequestsUsed ?? 0,
      ov2.subrequestsUsed ?? 0,
      drv3.maxSubrequestsPerTick
    );

    // R1-05 proof: idempotent replay of Gen 3 with fresh coordinator -> +0 files, 0 creates, 0 bytes
    const filesBeforeReplay = drive.files.size;
    drive.resetCreateRequestCount();
    coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const replayRes = await runOciToDriveSync(workerEnv, { coordinator, nowFn: nowClockFn, sleepFn: async () => {} });
    const workerReplay = {
      status: replayRes.status,
      replayNoop: replayRes.replayNoop,
      driveCreateRequests: replayRes.driveCreateRequests,
      driveBytesUploaded: replayRes.driveBytesUploaded,
      filesAdded: drive.files.size - filesBeforeReplay,
    };
    if (workerReplay.status !== 'COMPLETE' || !workerReplay.replayNoop || workerReplay.filesAdded !== 0 || workerReplay.driveCreateRequests !== 0) {
      throw new Error(`R1_05_FAILED: ${JSON.stringify(workerReplay)}`);
    }

    // R2-01 drift repair proof: delete 1 pack from Drive after COMPLETE, advance +31m, Worker detects & repairs it!
    const filesBeforeDrift = drive.files.size;
    const victimPack = Array.from(drive.files.values()).find((f) => String(f.appProperties?.diwanRepoPath || '').startsWith('repo/data/'));
    if (!victimPack) throw new Error('R2_01_DRILL_NO_PACK_FOUND');
    drive.files.delete(victimPack.id);
    drillClockMs += 31 * 60 * 1000;
    const driftDone = await runDriveWorkerUntilDone(workerEnv, coordinator, 30, nowClockFn);
    const driveDriftRepair = {
      repairedObjects: driftDone.repairedObjects,
      restoredFileCount: drive.files.size,
      matchesBeforeCount: drive.files.size === filesBeforeDrift,
    };

    // Fault drill: Drive 401 auth revoked -> AUTH_REVOKED + ZERO deletions + alert
    const driveFilesBeforeAuthFault = drive.files.size;
    drive.revokeAuth(true);
    coordinator = createInMemorySyncCoordinator({ nowFn: nowClockFn });
    const authFault = await runOciToDriveSync(workerEnv, { coordinator, nowFn: nowClockFn, sleepFn: async () => {} });
    drive.revokeAuth(false);
    const driveFilesPreservedAfterFaults =
      drive.files.size === driveFilesBeforeAuthFault &&
      driveFilesBeforeQuota <= driveFilesBeforeAuthFault &&
      drive.deletedFileIds.length === 0;

    // --- DESTRUCTIVE INDEPENDENCE: DELETE original local restic repo AND exportDir ---
    fs.rmSync(resticRepo, { recursive: true, force: true });
    fs.rmSync(exportDir, { recursive: true, force: true });

    const incidentAt = new Date();
    process.env.RESTORE_MODE = 'true';

    // 1. Restore from Windows LAN: older Gen 1 + current Gen 3
    const lanDst1 = await provisionEmptyDb('lan_g1');
    const lanStg1 = path.join(tmpRoot, 'rst-lan-g1');
    await restoreFromReplicatedTarget({ target: 'windows_lan', adapter: createLocalReplicaAdapter(lanReplicaDir), generationId: g1.pub.generationId, hmacKey, requireHmac: true, resticPassword, targetDbUrl: lanDst1, sourceDbUrl: srcDbUrl, targetStorageRoot: lanStg1, sourceStorageRoot: srcStorageRoot, escrowBundlePath: escrowPath, escrowPassphrase, drillId: `t20-lan-g1-${Date.now()}`, incidentAt, hostReadyAt: new Date(), allowLegacyMissingReleaseMetadata: !hasBuildId });
    const lanG1Verify = await verifyRestoredDatabaseAndFiles({ dbUrl: lanDst1, storageRoot: lanStg1, expectedDocs: [{ sha256: pdf1Sha }], expectedHearings: ['2026-10-30'], expectedPaymentsTotal: 500000n, keyV1, keyV2, expectedIdentity1: identity1Plain, expectedIdentity2: identity2Plain });

    const lanDst3 = await provisionEmptyDb('lan_g3');
    const lanStg3 = path.join(tmpRoot, 'rst-lan-g3');
    await restoreFromReplicatedTarget({ target: 'windows_lan', adapter: createLocalReplicaAdapter(lanReplicaDir), generationId: g3.pub.generationId, hmacKey, requireHmac: true, resticPassword, targetDbUrl: lanDst3, sourceDbUrl: srcDbUrl, targetStorageRoot: lanStg3, sourceStorageRoot: srcStorageRoot, escrowBundlePath: escrowPath, escrowPassphrase, drillId: `t20-lan-g3-${Date.now()}`, incidentAt, hostReadyAt: new Date(), allowLegacyMissingReleaseMetadata: !hasBuildId, statusLedgerPath });
    const lanG3Verify = await verifyRestoredDatabaseAndFiles({ dbUrl: lanDst3, storageRoot: lanStg3, expectedDocs: [{ sha256: pdf1Sha }, { sha256: pdf2Sha }], expectedHearings: ['2026-10-30', '2026-11-15'], expectedPaymentsTotal: 750000n, keyV1, keyV2, expectedIdentity1: identity1Plain, expectedIdentity2: identity2Plain });

    // 2. Restore from OCI Object Storage double: current Gen 3
    const ociReaderClient = createS3CompatClient({ endpoint: oci.url, region, bucket, accessKeyId: readerKey.accessKeyId, secretAccessKey: readerKey.secretAccessKey, allowLoopbackHttp: true });
    const ociDst3 = await provisionEmptyDb('oci_g3');
    const ociStg3 = path.join(tmpRoot, 'rst-oci-g3');
    await restoreFromReplicatedTarget({ target: 'oci_object_storage', adapter: createOciReplicaAdapter(ociReaderClient), generationId: g3.pub.generationId, hmacKey, requireHmac: true, resticPassword, targetDbUrl: ociDst3, sourceDbUrl: srcDbUrl, targetStorageRoot: ociStg3, sourceStorageRoot: srcStorageRoot, escrowBundlePath: escrowPath, escrowPassphrase, drillId: `t20-oci-g3-${Date.now()}`, incidentAt, hostReadyAt: new Date(), allowLegacyMissingReleaseMetadata: !hasBuildId, statusLedgerPath });
    const ociG3Verify = await verifyRestoredDatabaseAndFiles({ dbUrl: ociDst3, storageRoot: ociStg3, expectedDocs: [{ sha256: pdf1Sha }, { sha256: pdf2Sha }], expectedHearings: ['2026-10-30', '2026-11-15'], expectedPaymentsTotal: 750000n, keyV1, keyV2, expectedIdentity1: identity1Plain, expectedIdentity2: identity2Plain });

    // --- STOP & CLOSE ENTIRE OCI DOUBLE SERVER BEFORE GOOGLE DRIVE RESTORES ---
    const ociWriterNoObjectRead = oci.getMetrics().writerGetObjectCount === 0;
    oci.wipeAllObjects();
    const ociClosedBeforeDriveRestore = true;
    await oci.close();
    oci = null;

    // 3. Restore from Google Drive double via PRODUCTION HTTP ADAPTER (zero OCI, zero source repo!)
    const driveRecoveryAdapter = createGoogleDriveRecoveryAdapter({
      allowLoopbackEndpoints: true,
      tokenEndpoint: drive.tokenEndpoint,
      driveApiBaseUrl: drive.apiBaseUrl,
      clientId: 'synth-cid',
      clientSecret: 'synth-csec',
      refreshToken: 'synth-rtok',
      driveRootFolderId: 'diwanDrillRoot01',
      pageSize: 3,
    });
    const drvDst1 = await provisionEmptyDb('drv_g1');
    const drvStg1 = path.join(tmpRoot, 'rst-drv-g1');
    await restoreFromReplicatedTarget({ target: 'google_drive', adapter: driveRecoveryAdapter, generationId: g1.pub.generationId, hmacKey, requireHmac: true, resticPassword, targetDbUrl: drvDst1, sourceDbUrl: srcDbUrl, targetStorageRoot: drvStg1, sourceStorageRoot: srcStorageRoot, escrowBundlePath: escrowPath, escrowPassphrase, drillId: `t20-drv-g1-${Date.now()}`, incidentAt, hostReadyAt: new Date(), allowLegacyMissingReleaseMetadata: !hasBuildId });
    const drvG1Verify = await verifyRestoredDatabaseAndFiles({ dbUrl: drvDst1, storageRoot: drvStg1, expectedDocs: [{ sha256: pdf1Sha }], expectedHearings: ['2026-10-30'], expectedPaymentsTotal: 500000n, keyV1, keyV2, expectedIdentity1: identity1Plain, expectedIdentity2: identity2Plain });

    const drvDst3 = await provisionEmptyDb('drv_g3');
    const drvStg3 = path.join(tmpRoot, 'rst-drv-g3');
    const drvHostReadyAt = new Date();
    const drvRestore3 = await restoreFromReplicatedTarget({ target: 'google_drive', adapter: driveRecoveryAdapter, generationId: g3.pub.generationId, hmacKey, requireHmac: true, resticPassword, targetDbUrl: drvDst3, sourceDbUrl: srcDbUrl, targetStorageRoot: drvStg3, sourceStorageRoot: srcStorageRoot, escrowBundlePath: escrowPath, escrowPassphrase, drillId: `t20-drv-g3-${Date.now()}`, incidentAt, hostReadyAt: drvHostReadyAt, allowLegacyMissingReleaseMetadata: !hasBuildId, statusLedgerPath });
    const drvG3Verify = await verifyRestoredDatabaseAndFiles({ dbUrl: drvDst3, storageRoot: drvStg3, expectedDocs: [{ sha256: pdf1Sha }, { sha256: pdf2Sha }], expectedHearings: ['2026-10-30', '2026-11-15'], expectedPaymentsTotal: 750000n, keyV1, keyV2, expectedIdentity1: identity1Plain, expectedIdentity2: identity2Plain });

    let stage2AppVerify = { executed: false, reason: withAppVerify ? 'SKIPPED' : 'NEXT_BUILD_MISSING' };
    if (withAppVerify && hasBuildId) {
      const workerTicks = runWorkerAndCleanupRestoreModeChecks({
        dstDbUrl: drvDst3,
        dstStorageRoot: drvStg3,
        betterAuthSecret,
        keyV2,
        keyV1,
      });
      let backupBlockedRestoreMode = false;
      try {
        await runCoordinatedBackup({ databaseUrl: drvDst3, storageRoot: drvStg3, resticRepo, resticPassword });
      } catch (err) {
        backupBlockedRestoreMode = /RESTORE_MODE_ACTIVE/.test(err instanceof Error ? err.message : String(err));
      }
      if (!backupBlockedRestoreMode) throw new Error('BACKUP_NOT_BLOCKED_IN_RESTORE_MODE');

      let retentionBlockedRestoreMode = false;
      try {
        runRetentionPolicy({ resticRepo, resticPassword, dryRun: true });
      } catch (err) {
        retentionBlockedRestoreMode = /RESTORE_MODE_ACTIVE/.test(err instanceof Error ? err.message : String(err));
      }
      if (!retentionBlockedRestoreMode) throw new Error('RETENTION_NOT_BLOCKED_IN_RESTORE_MODE');

      const workerBlockedVerified = {
        reminderClaimed: workerTicks.reminder.claimedCount,
        reminderDelivered: workerTicks.reminder.deliveredCount,
        exportClaimed: workerTicks.exporter.claimedCount,
        cleanupDeleted:
          (workerTicks.exportCleanup.deletedFilesCount ?? 0) +
          (workerTicks.importCleanup.deletedFilesCount ?? 0) +
          (workerTicks.uploadCleanup.deletedQuarantineCount ?? 0) +
          (workerTicks.docCleanup.deletedKeys?.length ?? 0),
        backupBlockedRestoreMode,
        retentionBlockedRestoreMode,
      };

      restoredApp = await startIsolatedAppServer({
        appDir,
        databaseUrl: drvDst3,
        storageRoot: drvStg3,
        betterAuthSecret,
        partyIdentityKeys: { k2026_01: keyV1, k2026_02: keyV2 },
        currentKeyId: 'k2026_02',
        partyIdempotencySecret: betterAuthSecret,
        restoreMode: true,
        opsDir: path.dirname(markerPath),
      });
      const observedVerification = await verifyRestoredAppHttp({
        baseUrl: restoredApp.baseUrl,
        ownerEmail,
        ownerPassword,
        totpSecret: ownerTotpSecret,
        recoveryCode: ownerBackupCodes[0],
        preBackupSessionCookie,
        expectedDocument: {
          documentId: docId,
          currentSha256: pdf2Sha,
          historicalVersionId: ver1Id,
          historicalSha256: pdf1Sha,
          expectedTextTokens: [
            'T20 Replication Drill PDF Two Page One',
            'T20 Replication Drill PDF Two Page Two',
          ],
        },
        expectedStatement: {
          matterId,
          partyId: party1Id,
          clientMatterPartyId: mpId,
          feesTotalPiastres: '1500000',
          feesPaidPiastres: '750000',
          feesDuePiastres: '750000',
          expensesDuePiastres: '120000',
          advanceAvailablePiastres: '300000',
        },
        expectedIdentities: [{ keyId: 'k2026_01' }, { keyId: 'k2026_02' }],
        expectedHearing: {
          hearingId: hearing1Id,
          expectedDate: '2026-10-30',
        },
        expectedReleaseIdentity: {
          appReleaseVersion: rel.appReleaseVersion,
          gitRevision: rel.gitRevision,
          nextBuildId: rel.nextBuildId,
          buildArtifactSha256: rel.buildArtifactSha256,
        },
        workerBlockedVerified,
      });
      await restoredApp.stop();
      restoredApp = null;

      const recoveryCompletedAt = new Date();
      const cert = await certifyRestoredEnvironment({
        targetDbUrl: drvDst3,
        drillId: drvRestore3.restoreResult.drillId,
        observedVerification,
        snapshotConsistentAt: drvRestore3.restoreResult.snapshotConsistentAt,
        incidentAt: incidentAt.toISOString(),
        hostReadyAt: drvHostReadyAt.toISOString(),
        restoreStartedAt: drvRestore3.restoreResult.restoreStartedAt,
        recoveryCompletedAt: recoveryCompletedAt.toISOString(),
      });
      if (cert.status !== 'VERIFIED') {
        throw new Error(`RESTORE_STAGE2_UNEXPECTED_STATUS: expected VERIFIED, got ${cert.status}`);
      }
      stage2AppVerify = {
        executed: true,
        ok: true,
        certifiedStatus: cert.status,
        preBackupSessionRejected: observedVerification.preBackupSessionRejected,
        workerBlockedVerified,
        rpoGapSeconds: cert.rpoGapSeconds,
        rtoDurationSeconds: cert.rtoDurationSeconds,
      };
    }

    const telegramForbiddenValues = [
      'أحمد موكل تجريبي',
      'سارة موكلة تجريبية',
      'قضية تجربة النسخ الاحتياطي',
      identity1Plain,
      identity2Plain,
      ownerEmail,
      ...allForbiddenSecrets,
    ];
    for (const msg of telegram.messages) {
      const serializedMsg = JSON.stringify(msg);
      for (const forbidden of telegramForbiddenValues) {
        if (forbidden && forbidden.length >= 3 && serializedMsg.includes(forbidden)) {
          throw new Error('TELEGRAM_SECRET_OR_PII_LEAK_DETECTED');
        }
      }
    }

    const rpoSeconds = Math.max(0, Math.round((incidentAt.getTime() - Date.parse(g3.bkp.snapshotConsistentAt)) / 1000));
    const rtoSeconds = Math.max(0, Math.round((Date.now() - incidentAt.getTime()) / 1000));
    const report = {
      ok: true,
      drillTag,
      totalElapsedSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(2)),
      rpoSeconds,
      rtoSeconds,
      rpoTargetMet: rpoSeconds <= 86400,
      rtoTargetMet: rtoSeconds <= 14400,
      generations: {
        gen1: { id: g1.pub.generationId, lanBytes: lan1.downloadedBytes, ociUploadBytes: oci1.uploadBytes, ociApiRequests: oci1.apiRequestsUsed, driveTicks: drv1.ticks, driveBytes: drv1.driveBytesUploaded, homeRelayWritesDuringWorker: homeRelayWritesDuringWorker1 },
        gen2: { id: g2.pub.generationId, lanSkipped: lan2.skippedVerifiedObjects, ociHeadVerified: oci2.headVerifiedObjects, ociSkippedImmutable: oci2.skippedImmutableObjects, ociUploadBytes: oci2.uploadBytes, ociApiRequests: oci2.apiRequestsUsed, driveSkipped: drv2.skippedObjects, driveTicks: drv2.ticks, driveBytes: drv2.driveBytesUploaded },
        gen3: { id: g3.pub.generationId, lanBytes: lan3.downloadedBytes, ociSkippedImmutable: oci3.skippedImmutableObjects, ociUploadBytes: oci3.uploadBytes, ociApiRequests: oci3.apiRequestsUsed, driveSkipped: drv3SkippedTotal, driveTicks: drv3.ticks + 1, driveBytes: drv3BytesTotal, maxSubrequestsPerTick: drv3MaxSubrequests },
      },
      faults: {
        competingLeaseBlocked,
        offlineCatchupRecovered: offlineFailed && lan3.ok,
        budgetBlockedOci,
        quotaFaultStatus: quotaFault.status,
        authFaultStatus: authFault.status,
        driveFilesPreservedAfterFaults,
      },
      independentRestores: {
        sourceRepoDeletedBeforeRestore: !fs.existsSync(resticRepo),
        ociBucketWipedBeforeDriveRestore: true,
        ociClosedBeforeDriveRestore,
        driveAdapterType: 'http_production_adapter',
        windowsLanGen1: lanG1Verify,
        windowsLanGen3: lanG3Verify,
        ociGen3: ociG3Verify,
        googleDriveGen1: drvG1Verify,
        googleDriveGen3: drvG3Verify,
      },
      scheduledRunGen2: {
        ok: g2Run.ok,
        cairoScheduleSlot: g2Run.cairoScheduleSlot,
        previousGenerationId: g2Run.previousGenerationId,
        verifiedReadData: g2Run.verifiedReadData,
      },
      workerReplay,
      workerOverlap,
      driveDriftRepair,
      ociWriterNoObjectRead,
      disabledOciPreflightRequests,
      stage2AppVerify,
      securityChecks: {
        driveSecretLeakViolations: drive.secretLeakViolations.length,
        telegramAlertsCaptured: telegram.messages.length,
        telegramLeaksChecked: true,
        inboundPortsOpened: 0,
      },
    };
    const serialized = redactReplicationSecrets(JSON.stringify(report, null, 2), secretList);
    return JSON.parse(serialized);
  } finally {
    if (savedRestoreMode === undefined) delete process.env.RESTORE_MODE;
    else process.env.RESTORE_MODE = savedRestoreMode;
    if (sourceApp) await sourceApp.stop().catch(() => {});
    if (restoredApp) await restoredApp.stop().catch(() => {});
    if (lanHttp) await lanHttp.close().catch(() => {});
    if (telegram) await telegram.close().catch(() => {});
    if (drive) await drive.close().catch(() => {});
    if (oci) await oci.close().catch(() => {});
    if (adminClient) {
      for (const dbName of createdDbs) {
        await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]).catch(() => {});
        await adminClient.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => {});
      }
      await adminClient.end().catch(() => {});
    }
    for (const cName of createdContainers) {
      try { runDocker(['rm', '-f', '-v', cName]); } catch { /* ignore */ }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const report = await runT20ReplicationDrill({
    adminDatabaseUrl: process.env.TEST_DATABASE_URL || null,
    withAppVerify: flags['no-app-verify'] === 'true' ? false : flags['with-app-verify'] === 'true' ? true : undefined,
  });
  const json = JSON.stringify(report, null, 2) + '\n';
  if (flags.out) {
    const outPath = path.resolve(String(flags.out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, 'utf8');
  }
  process.stdout.write(json);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  });
}
