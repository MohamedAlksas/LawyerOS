#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import pg from 'pg';
import {
  assertNoSecretCliFlags,
  parseCliFlags,
  PINNED_POSTGRES_IMAGE,
  readBuildReleaseIdentity,
  readSecretEnvOrFile,
  sanitizeErrorCode,
  sha256Buffer,
} from './backup-lib.mjs';
import {
  decryptKeyEscrowBundle,
  encryptKeyEscrowBundle,
  readEscrowBundleFile,
  writeEscrowBundleFile,
} from './key-escrow.mjs';
import { runCoordinatedBackup } from './run-backup.mjs';
import { certifyRestoredEnvironment, runCleanRestore } from './run-restore.mjs';
import { runRetentionPolicy } from './run-retention.mjs';
import {
  buildGenuineMultipagePdf,
  obtainSessionCookieViaHttp,
  startIsolatedAppServer,
  verifyRestoredAppHttp,
} from './verify-restored-app.mjs';

const { Client } = pg;
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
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
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function buildOsChildEnv(extra = {}) {
  const allow = [
    'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'SYSTEMDRIVE', 'SystemDrive',
    'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'TZ',
  ];
  const env = {};
  for (const k of allow) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('DOCKER_') && v !== undefined) env[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function deriveDrillErrorCode(err) {
  const raw = err instanceof Error ? err.message : String(err);
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const candidate = raw.slice(0, colon).trim().toUpperCase();
    if (/^[A-Z0-9_.-]{1,64}$/.test(candidate)) return candidate;
  }
  return 'DRILL_FAILED';
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 16432));
    });
    srv.on('error', reject);
  });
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
    throw new Error(`docker ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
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
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('Timed out waiting for disposable PostgreSQL container');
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
    throw new Error(`prisma migrate deploy failed: ${res.stderr || res.stdout}`);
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
    process.stdout.write(JSON.stringify({
      reminder,
      exporter,
      exportCleanup,
      importCleanup,
      uploadCleanup,
      docCleanup,
    }));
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
      PARTY_IDENTITY_KEY_ID: 'k-v2',
      PARTY_IDENTITY_ENCRYPTION_KEY: keyV2,
      PARTY_IDENTITY_PREVIOUS_KEYS: JSON.stringify({ 'k-v1': keyV1 }),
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
  const lastLine = lines[lines.length - 1] ?? '';
  const observed = JSON.parse(lastLine);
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

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ISO_UTC_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SAFE_ERR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/;

export function validateReportUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('INVALID_REPORT_URL: --report-url must be a valid http(s) URL');
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('INVALID_REPORT_URL: --report-url must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_REPORT_URL: --report-url must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('INVALID_REPORT_URL: credentials are not permitted in --report-url');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('INVALID_REPORT_URL: query strings and fragments are not permitted in --report-url');
  }
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('INVALID_REPORT_URL: plain http:// is permitted only for loopback hosts; use https://');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

async function readBoundedResponseText(res, maxResponseBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxResponseBytes) {
          await reader.cancel().catch(() => {});
          return { tooLarge: true, text: '' };
        }
        chunks.push(buf);
      }
      return { tooLarge: false, text: Buffer.concat(chunks, totalBytes).toString('utf8') };
    } finally {
      reader.releaseLock();
    }
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxResponseBytes) {
    return { tooLarge: true, text: '' };
  }
  return { tooLarge: false, text: buf.toString('utf8') };
}

function isCanonicalUtcIsoEqual(observed, expected) {
  if (typeof observed !== 'string' || typeof expected !== 'string') return false;
  if (!ISO_UTC_TS_RE.test(observed) || !expected.trim()) return false;
  const obsMs = Date.parse(observed);
  const expMs = Date.parse(expected);
  if (!Number.isFinite(obsMs) || !Number.isFinite(expMs) || obsMs !== expMs) return false;
  return new Date(obsMs).toISOString() === new Date(expMs).toISOString();
}

export async function postDrillReport({
  reportUrl,
  reportToken,
  payload,
  timeoutMs = 15_000,
  maxResponseBytes = 16_384,
  fetchImpl = fetch,
}) {
  const normalizedBaseUrl = validateReportUrl(reportUrl);
  if (typeof reportToken !== 'string' || reportToken.trim().length < 32) {
    throw new Error(
      'MISSING_REPORT_TOKEN: OPS_DRILL_REPORT_TOKEN or OPS_DRILL_REPORT_TOKEN_FILE (>= 32 chars) is required'
    );
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('INVALID_REPORT_TIMEOUT: timeoutMs must be a positive integer');
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('INVALID_REPORT_MAX_BYTES: maxResponseBytes must be a positive integer');
  }

  const endpoint = `${normalizedBaseUrl}/api/operations/restore-drills`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reportToken.trim()}`,
      },
      body: JSON.stringify(payload),
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_REDIRECT_REJECTED',
      };
    }

    const rawContentType = res.headers?.get?.('content-type') ?? '';
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      await res.body?.cancel?.().catch(() => {});
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_NON_JSON',
      };
    }

    const bounded = await readBoundedResponseText(res, maxResponseBytes);
    if (bounded.tooLarge) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_RESPONSE_TOO_LARGE',
      };
    }

    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_JSON',
      };
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_JSON',
      };
    }

    if (res.status !== 200 && res.status !== 201) {
      const rawCode = typeof body?.error?.code === 'string' ? body.error.code.trim().toUpperCase() : '';
      const code = SAFE_ERR_CODE_RE.test(rawCode) ? ` (${rawCode})` : '';
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: `REPORT_DELIVERY_FAILED: HTTP ${res.status}${code}`,
      };
    }

    if (res.status === 201 && (body.ok !== true || body.idempotentReplay !== false)) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_ACK: HTTP 201 must return ok=true and idempotentReplay=false',
      };
    }
    if (res.status === 200 && (body.ok !== true || body.idempotentReplay !== true)) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_ACK: HTTP 200 must return ok=true and idempotentReplay=true',
      };
    }
    if (body.drillId !== payload?.drillId) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_ACK: drillId mismatch',
      };
    }
    if (body.status !== payload?.status) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_ACK: status mismatch',
      };
    }
    if (typeof body.displacedLatest !== 'boolean') {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_ACK: displacedLatest must be a boolean',
      };
    }
    const expectedTs = payload?.verifiedAt ?? payload?.recoveryCompletedAt ?? payload?.restoreStartedAt;
    if (!isCanonicalUtcIsoEqual(body.eventTimestamp, expectedTs)) {
      return {
        attempted: true,
        ok: false,
        status: res.status,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_INVALID_ACK: eventTimestamp mismatch',
      };
    }

    return {
      attempted: true,
      ok: true,
      status: res.status,
      idempotentReplay: body.idempotentReplay,
      displacedLatest: body.displacedLatest,
      drillId: body.drillId,
      eventTimestamp: body.eventTimestamp,
    };
  } catch (err) {
    if (controller.signal.aborted || (err && typeof err === 'object' && err.name === 'AbortError')) {
      return {
        attempted: true,
        ok: false,
        status: null,
        idempotentReplay: false,
        displacedLatest: false,
        error: 'REPORT_DELIVERY_TIMEOUT',
      };
    }
    return {
      attempted: true,
      ok: false,
      status: null,
      idempotentReplay: false,
      displacedLatest: false,
      error: `REPORT_DELIVERY_FAILED: ${sanitizeErrorCode(deriveDrillErrorCode(err))}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDrill(opts = {}) {
  const resolvedAppDir = opts.appDir ? path.resolve(opts.appDir) : REPO_ROOT;
  if (!fs.existsSync(path.join(resolvedAppDir, '.next', 'BUILD_ID'))) {
    throw new Error('NEXT_BUILD_MISSING: run npm run build before npm run ops:drill:t19');
  }
  const buildReleaseIdentity = readBuildReleaseIdentity(resolvedAppDir);

  const reportUrl = opts.reportUrl ? validateReportUrl(opts.reportUrl) : null;
  const reportToken = reportUrl ? opts.reportToken : undefined;
  if (reportUrl && (!reportToken || reportToken.trim().length < 32)) {
    throw new Error(
      'MISSING_REPORT_TOKEN: OPS_DRILL_REPORT_TOKEN or OPS_DRILL_REPORT_TOKEN_FILE (>= 32 chars) is required when --report-url is set'
    );
  }

  const drillTag = `t19-drill-${process.pid}-${Date.now()}`;
  const drillId = `drill-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(3).toString('hex')}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-${drillTag}-`));
  const srcContainer = `${drillTag}-src`;
  const dstContainer = `${drillTag}-dst`;
  const srcPass = crypto.randomBytes(16).toString('hex');
  const dstPass = crypto.randomBytes(16).toString('hex');
  const resticPassword = crypto.randomBytes(20).toString('hex');
  const escrowPassphrase = `escrow-${crypto.randomBytes(12).toString('hex')}`;
  const keyV1 = crypto.randomBytes(32).toString('hex');
  const keyV2 = crypto.randomBytes(32).toString('hex');
  const betterAuthSecret = crypto.randomBytes(32).toString('hex');
  const ownerPassword = `DrillOwner!${crypto.randomBytes(8).toString('hex')}`;
  const ownerEmail = `owner-drill-${process.pid}@synthetic.local`;
  const ownerTotpSecret = base32Encode(crypto.randomBytes(20));
  const ownerBackupCodes = [
    `drillrc0-${crypto.randomBytes(3).toString('hex')}`,
    `drillrc1-${crypto.randomBytes(3).toString('hex')}`,
  ];

  const srcStorageRoot = path.join(tmpRoot, 'src-storage');
  const srcReadyRoot = path.join(srcStorageRoot, 'ready');
  const dstStorageRoot = path.join(tmpRoot, 'dst-storage');
  const resticRepo = path.join(tmpRoot, 'restic-repo');
  const escrowPath = path.join(tmpRoot, 'key-escrow.enc.json');
  const markerPath = path.join(tmpRoot, 'ops', 'backup-status.json');
  fs.mkdirSync(srcReadyRoot, { recursive: true });
  fs.mkdirSync(dstStorageRoot, { recursive: true });

  const startedAt = Date.now();
  const drillStartedIso = new Date(startedAt).toISOString();
  let srcStarted = false;
  let dstStarted = false;
  let sourceApp = null;
  let restoredApp = null;
  let backupResult = null;
  let restoreResult = null;
  let certifiedResult = null;
  let incidentAt = null;
  let hostReadyAt = null;
  const restoreModeEnvKeys = [
    'RESTORE_MODE',
    'LAWOFFICE_SHELL_RESTORE_MODE',
    'LAWOFFICE_RESTORE_MODE_FILE',
    'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
    'LAWOFFICE_RESTORE_MODE_HOST_FILE',
    'LAWOFFICE_ENV_FILE',
  ];
  const savedRestoreModeEnv = Object.fromEntries(
    restoreModeEnvKeys.map((key) => [key, Object.hasOwn(process.env, key) ? process.env[key] : undefined])
  );
  for (const key of restoreModeEnvKeys) {
    delete process.env[key];
  }

  try {
    const srcPort = await getFreePort();
    const dstPort = await getFreePort();
    const srcDbUrl = `postgresql://drill_src:${srcPass}@127.0.0.1:${srcPort}/lawoffice_drill_src`;
    const dstDbUrl = `postgresql://drill_dst:${dstPass}@127.0.0.1:${dstPort}/lawoffice_drill_dst`;

    // Start disposable source PG (password passed strictly via inherited env, never argv)
    runDocker(
      [
        'run', '-d', '--name', srcContainer,
        '-e', 'POSTGRES_USER=drill_src',
        '-e', 'POSTGRES_PASSWORD',
        '-e', 'POSTGRES_DB=lawoffice_drill_src',
        '-p', `127.0.0.1:${srcPort}:5432`,
        PINNED_POSTGRES_IMAGE,
      ],
      { POSTGRES_PASSWORD: srcPass }
    );
    srcStarted = true;
    await waitForPg(srcDbUrl);
    applyAllMigrations(srcDbUrl);

    // Seed synthetic source data
    const srcClient = new Client({ connectionString: srcDbUrl });
    await srcClient.connect();
    const ownerId = crypto.randomUUID();
    const party1Id = crypto.randomUUID();
    const party2Id = crypto.randomUUID();
    const matterId = crypto.randomUUID();
    const mpId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const procId = crypto.randomUUID();
    const hearingId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const ver1Id = crypto.randomUUID();
    const ver2Id = crypto.randomUUID();
    const overdueJobId = crypto.randomUUID();
    const postSnapshotPartyId = crypto.randomUUID();
    const pdfV1Bytes = Buffer.from(`%PDF-1.4\n% synthetic historical v1\n${'A'.repeat(2048)}\n%%EOF\n`, 'utf8');
    const pdfV2Page1 = 'T19 Drill Page One';
    const pdfV2Page2 = 'T19 Drill Page Two';
    const pdfV2Bytes = buildGenuineMultipagePdf({
      title: 'LawOffice T19 Drill',
      page1Text: pdfV2Page1,
      page2Text: pdfV2Page2,
    });
    const v1Sha = sha256Buffer(pdfV1Bytes);
    const v2Sha = sha256Buffer(pdfV2Bytes);

    try {
      const hashedPassword = await hashPassword(ownerPassword);
      const encTotpSecret = await symmetricEncrypt({
        key: betterAuthSecret,
        data: `base32:${ownerTotpSecret}`,
      });
      const encBackupCodes = await symmetricEncrypt({
        key: betterAuthSecret,
        data: JSON.stringify(ownerBackupCodes),
      });

      await srcClient.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "role", "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامٍ تجريبي', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [ownerId, ownerEmail]
      );
      await srcClient.query(
        `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt")
         VALUES ($1, $2, 'credential', $2, $3, NOW(), NOW())`,
        [crypto.randomUUID(), ownerId, hashedPassword]
      );
      await srcClient.query(
        `INSERT INTO "twoFactor" ("id", "secret", "backupCodes", "userId", "verified", "failedVerificationCount")
         VALUES ($1, $2, $3, $4, true, 0)`,
        [crypto.randomUUID(), encTotpSecret, encBackupCodes, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "office_bootstrap" ("id", "isClosed", "closedAt", "ownerId")
         VALUES ('singleton', true, NOW(), $1)`,
        [ownerId]
      );

      await srcClient.query(
        `INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, 'PERSON', 'موكل تجريبي أول', 'موكل تجريبي اول', $3, $3, NOW(), NOW()),
                ($2, 'PERSON', 'موكل تجريبي ثانٍ', 'موكل تجريبي ثان', $3, $3, NOW(), NOW())`,
        [party1Id, party2Id, ownerId]
      );
      const id1 = encryptSyntheticIdentity('29001011234567', party1Id, 'NATIONAL_ID', keyV1, 'k-v1');
      const id2 = encryptSyntheticIdentity('29505059876543', party2Id, 'NATIONAL_ID', keyV2, 'k-v2');
      await srcClient.query(
        `INSERT INTO "party_identity" ("id", "partyId", "identificationType", "ciphertext", "iv", "authTag", "keyId", "encryptionVersion", "lastFour", "createdById")
         VALUES ($1, $2, 'NATIONAL_ID', $3, $4, $5, $6, 1, $7, $8)`,
        [crypto.randomUUID(), party1Id, id1.ciphertext, id1.iv, id1.authTag, id1.keyId, id1.lastFour, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "party_identity" ("id", "partyId", "identificationType", "ciphertext", "iv", "authTag", "keyId", "encryptionVersion", "lastFour", "createdById")
         VALUES ($1, $2, 'NATIONAL_ID', $3, $4, $5, $6, 1, $7, $8)`,
        [crypto.randomUUID(), party2Id, id2.ciphertext, id2.iv, id2.authTag, id2.keyId, id2.lastFour, ownerId]
      );

      await srcClient.query(
        `INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, 'DRILL-2026-0001', 'قضية تجربة استعادة', 'LITIGATION', 'ACTIVE', $2, $2, NOW(), NOW())`,
        [matterId, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "matter_party" ("id", "matterId", "partyId", "role", "isPrimaryContact", "billingEnabled", "version", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'CLIENT', true, true, 1, $4, $4, NOW(), NOW())`,
        [mpId, matterId, party1Id, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "court" ("id", "name", "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, 'محكمة تجريبية', 'محكمه تجريبيه', $2, $2, NOW(), NOW())`,
        [courtId, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "proceeding" ("id", "matterId", "courtId", "instance", "status", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'FIRST_INSTANCE', 'ACTIVE', $4, $4, NOW(), NOW())`,
        [procId, matterId, courtId, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "hearing" ("id", "proceeding_id", "hearing_date", "status", "created_by_id", "updated_by_id", "created_at", "updated_at")
         VALUES ($1, $2, '2026-10-30', 'SCHEDULED', $3, $3, NOW(), NOW())`,
        [hearingId, procId, ownerId]
      );

      // Balanced posted double-entry ledger entries satisfying all PostgreSQL triggers
      const feeRecAccId = crypto.randomUUID();
      const feeBasisAccId = crypto.randomUUID();
      const cashAccId = crypto.randomUUID();
      const expRecAccId = crypto.randomUUID();
      const advAccId = crypto.randomUUID();
      const txFeeId = crypto.randomUUID();
      const txPayId = crypto.randomUUID();
      const txExpId = crypto.randomUUID();
      const txAdvId = crypto.randomUUID();
      const feeDebitLineId = crypto.randomUUID();
      const payCreditLineId = crypto.randomUUID();
      const expDebitLineId = crypto.randomUUID();
      const feeAgreementId = crypto.randomUUID();

      await srcClient.query('BEGIN');
      try {
        await srcClient.query(
          `INSERT INTO "money_account" ("id", "type", "matter_id", "client_matter_party_id", "cash_method", "currency", "created_at")
           VALUES ($1, 'FEE_RECEIVABLE', $6, $7, NULL, 'EGP', NOW()),
                  ($2, 'FEE_BASIS', $6, $7, NULL, 'EGP', NOW()),
                  ($3, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP', NOW()),
                  ($4, 'EXPENSE_RECEIVABLE', $6, $7, NULL, 'EGP', NOW()),
                  ($5, 'CLIENT_ADVANCE', $6, $7, NULL, 'EGP', NOW())`,
          [feeRecAccId, feeBasisAccId, cashAccId, expRecAccId, advAccId, matterId, mpId]
        );
        await srcClient.query(
          `INSERT INTO "money_transaction" (
             "id", "kind", "status", "transaction_date", "currency", "total_amount_piastres",
             "payment_method", "description", "matter_id", "payer_party_id", "created_by_id", "created_at"
           ) VALUES
             ($1, 'FEE_CHARGE', 'DRAFT', '2026-10-01', 'EGP', 1500000, NULL, 'أتعاب محاماة متفق عليها', $5, NULL, $7, NOW()),
             ($2, 'FEE_PAYMENT', 'DRAFT', '2026-10-02', 'EGP', 500000, 'CASH', 'دفعة من الأتعاب', $5, $6, $7, NOW()),
             ($3, 'REIMBURSABLE_EXPENSE', 'DRAFT', '2026-10-03', 'EGP', 120000, 'CASH', 'رسوم قضائية مستردة', $5, NULL, $7, NOW()),
             ($4, 'ADVANCE_RECEIPT', 'DRAFT', '2026-10-04', 'EGP', 200000, 'CASH', 'أمانة مصروفات مستقلة', $5, $6, $7, NOW())`,
          [txFeeId, txPayId, txExpId, txAdvId, matterId, party1Id, ownerId]
        );
        await srcClient.query(
          `INSERT INTO "money_line" (
             "id", "transaction_id", "account_id", "side", "amount_piastres", "currency", "matter_id", "client_matter_party_id", "created_at"
           ) VALUES
             ($1, $3, $7, 'DEBIT', 1500000, 'EGP', $12, $13, NOW()),
             ($14, $3, $8, 'CREDIT', 1500000, 'EGP', $12, $13, NOW()),
             ($15, $4, $9, 'DEBIT', 500000, 'EGP', NULL, NULL, NOW()),
             ($2, $4, $7, 'CREDIT', 500000, 'EGP', $12, $13, NOW()),
             ($16, $5, $10, 'DEBIT', 120000, 'EGP', $12, $13, NOW()),
             ($17, $5, $9, 'CREDIT', 120000, 'EGP', NULL, NULL, NOW()),
             ($18, $6, $9, 'DEBIT', 200000, 'EGP', NULL, NULL, NOW()),
             ($19, $6, $11, 'CREDIT', 200000, 'EGP', $12, $13, NOW())`,
          [
            feeDebitLineId, payCreditLineId,
            txFeeId, txPayId, txExpId, txAdvId,
            feeRecAccId, feeBasisAccId, cashAccId, expRecAccId, advAccId,
            matterId, mpId,
            crypto.randomUUID(), crypto.randomUUID(), expDebitLineId,
            crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(),
          ]
        );
        await srcClient.query(
          `UPDATE "money_transaction"
           SET "status" = 'POSTED', "posted_by_id" = $1, "posted_at" = '2026-10-04T12:00:00.000Z'
           WHERE "id" = ANY($2::text[])`,
          [ownerId, [txFeeId, txPayId, txExpId, txAdvId]]
        );
        await srcClient.query(
          `INSERT INTO "money_allocation" (
             "id", "settlement_line_id", "receivable_line_id", "amount_piastres", "currency", "action", "created_by_id", "created_at"
           ) VALUES ($1, $2, $3, 500000, 'EGP', 'APPLY', $4, NOW())`,
          [crypto.randomUUID(), payCreditLineId, feeDebitLineId, ownerId]
        );
        await srcClient.query(
          `INSERT INTO "fee_agreement" (
             "id", "matter_id", "client_matter_party_id", "description", "charging_method", "status",
             "total_amount_piastres", "currency", "agreement_date", "approved_at", "approved_by_id",
             "approved_transaction_id", "version", "created_by_id", "updated_by_id", "created_at", "updated_at"
           ) VALUES (
             $1, $2, $3, 'اتفاقية أتعاب تجربة استعادة', 'FIXED', 'APPROVED',
             1500000, 'EGP', '2026-10-01', '2026-10-01T12:00:00.000Z', $4,
             $5, 1, $4, $4, NOW(), NOW()
           )`,
          [feeAgreementId, matterId, mpId, ownerId, txFeeId]
        );
        await srcClient.query(
          `INSERT INTO "fee_charge" (
             "id", "fee_agreement_id", "matter_id", "client_matter_party_id", "installment_number",
             "description", "amount_piastres", "currency", "receivable_line_id", "created_by_id", "created_at"
           ) VALUES (
             $1, $2, $3, $4, 1,
             'أتعاب محاماة متفق عليها', 1500000, 'EGP', $5, $6, NOW()
           )`,
          [crypto.randomUUID(), feeAgreementId, matterId, mpId, feeDebitLineId, ownerId]
        );
        await srcClient.query(
          `INSERT INTO "expense" (
             "id", "expense_group_id", "matter_id", "client_matter_party_id", "description",
             "category", "expense_date", "amount_piastres", "currency", "funding", "reimbursable",
             "transaction_id", "ledger_line_id", "created_by_id", "created_at"
           ) VALUES (
             $1, $2, $3, $4, 'رسوم قضائية مستردة',
             'COURT_FEES', '2026-10-03', 120000, 'EGP', 'LAWYER', true,
             $5, $6, $7, NOW()
           )`,
          [crypto.randomUUID(), crypto.randomUUID(), matterId, mpId, txExpId, expDebitLineId, ownerId]
        );
        await srcClient.query('COMMIT');
      } catch (err) {
        await srcClient.query('ROLLBACK').catch(() => {});
        throw err;
      }

      // Genuine 2-page PDF as current v2 + historical v1
      const v1Key = `docs/${docId}/v1.pdf`;
      const v2Key = `docs/${docId}/v2.pdf`;
      fs.mkdirSync(path.dirname(path.join(srcReadyRoot, v1Key)), { recursive: true });
      fs.writeFileSync(path.join(srcReadyRoot, v1Key), pdfV1Bytes);
      fs.writeFileSync(path.join(srcReadyRoot, v2Key), pdfV2Bytes);

      await srcClient.query(
        `INSERT INTO "document" ("id", "matter_id", "title", "title_normalized", "document_type", "created_by_id", "updated_by_id")
         VALUES ($1, $2, 'مذكرة تجربة', 'مذكره تجربه', 'MEMORANDUM', $3, $3)`,
        [docId, matterId, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "document_version" ("id", "document_id", "version_number", "object_key", "original_filename", "declared_mime", "detected_mime", "size_bytes", "sha256", "upload_status", "scan_status", "created_by_id")
         VALUES ($1, $3, 1, $4, 'memo-v1.pdf', 'application/pdf', 'application/pdf', $5, $6, 'READY', 'NOT_SCANNED_POLICY', $9),
                ($2, $3, 2, $7, 'memo-v2.pdf', 'application/pdf', 'application/pdf', $8, $10, 'READY', 'NOT_SCANNED_POLICY', $9)`,
        [ver1Id, ver2Id, docId, v1Key, pdfV1Bytes.length, v1Sha, v2Key, pdfV2Bytes.length, ownerId, v2Sha]
      );
      await srcClient.query(`UPDATE "document" SET "current_version_id" = $2 WHERE "id" = $1`, [docId, ver2Id]);

      // Overdue PENDING job_run, PENDING reminder_delivery, QUEUED export_job
      await srcClient.query(
        `INSERT INTO "job_run" ("id", "job_type", "source_type", "source_id", "scheduled_at", "available_at", "status", "deduplication_key", "payload", "created_at", "updated_at")
         VALUES ($1, 'REMINDER_DELIVERY', 'Hearing', $2, NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour', 'PENDING', $3, '{}'::jsonb, NOW(), NOW())`,
        [overdueJobId, hearingId, `drill-job-${hearingId}`]
      );
      await srcClient.query(
        `INSERT INTO "reminder_delivery" (
           "id", "source_type", "source_id", "source_version", "rule_key", "scheduled_at",
           "channel", "recipient_user_id", "status", "title", "body", "matter_id", "job_run_id", "created_at", "updated_at"
         ) VALUES (
           $1, 'Hearing', $2, 1, 'DRILL_OVERDUE', NOW() - INTERVAL '1 hour',
           'IN_APP', $3, 'PENDING', 'تذكير جلسة تجريبية', 'اختبار منع الإرسال التلقائي', $4, $5, NOW(), NOW()
         )`,
        [crypto.randomUUID(), hearingId, ownerId, matterId, overdueJobId]
      );
      await srcClient.query(
        `INSERT INTO "export_job" (
           "id", "report_type", "format", "status", "requested_by_id", "requested_by_name",
           "scope", "filter_summary", "created_at", "updated_at"
         ) VALUES (
           $1, 'CLIENT_STATEMENT', 'PDF', 'QUEUED', $2, 'محامٍ تجريبي',
           '{}'::jsonb, 'drill-queued-export', NOW(), NOW()
         )`,
        [crypto.randomUUID(), ownerId]
      );
    } finally {
      await srcClient.end();
    }

    // Boot isolated source app briefly to capture a REAL pre-backup signed session cookie
    sourceApp = await startIsolatedAppServer({
      appDir: resolvedAppDir,
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      betterAuthSecret,
      partyIdentityKeys: { 'k-v1': keyV1, 'k-v2': keyV2 },
      currentKeyId: 'k-v2',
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
    const preBackupSessionCookie = preBackupLogin.cookieHeader;
    await sourceApp.stop();
    sourceApp = null;

    // Create separate encrypted key escrow bundle
    const escrowBundle = encryptKeyEscrowBundle({
      passphrase: escrowPassphrase,
      payload: {
        partyIdentityKeys: { 'k-v1': keyV1, 'k-v2': keyV2 },
        betterAuthSecret,
        partyIdempotencySecret: betterAuthSecret,
      },
    });
    writeEscrowBundleFile(escrowPath, escrowBundle);

    // Execute coordinated backup
    delete process.env.RESTORE_MODE;
    backupResult = await runCoordinatedBackup({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo,
      resticPassword,
      markerPath,
      repositoryTarget: 'LOCAL',
      verifyReadData: true,
      officeId: 'drill',
      environment: 'local',
      setName: 't19',
      backupHostId: 'lawoffice-drill-local',
      appDir: resolvedAppDir,
      appReleaseVersion: buildReleaseIdentity.appReleaseVersion,
      gitRevision: buildReleaseIdentity.gitRevision,
      nextBuildId: buildReleaseIdentity.nextBuildId,
      buildArtifactSha256: buildReleaseIdentity.buildArtifactSha256,
    });

    // Snapshot exact backup-status.json bytes immediately after backup
    const markerBytesAfterBackup = fs.readFileSync(markerPath);
    const markerShaAfterBackup = sha256Buffer(markerBytesAfterBackup);

    // Write a post-snapshot record (first missing record after simulated lost-host incident)
    const postWriteAt = new Date();
    const postClient = new Client({ connectionString: srcDbUrl });
    await postClient.connect();
    try {
      await postClient.query(
        `INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, 'PERSON', 'سجل بعد اللقطة', 'سجل بعد اللقطه', $2, $2, NOW(), NOW())`,
        [postSnapshotPartyId, ownerId]
      );
    } finally {
      await postClient.end();
    }

    incidentAt = new Date();

    // Provision clean isolated destination host/DB
    runDocker(
      [
        'run', '-d', '--name', dstContainer,
        '-e', 'POSTGRES_USER=drill_dst',
        '-e', 'POSTGRES_PASSWORD',
        '-e', 'POSTGRES_DB=lawoffice_drill_dst',
        '-p', `127.0.0.1:${dstPort}:5432`,
        PINNED_POSTGRES_IMAGE,
      ],
      { POSTGRES_PASSWORD: dstPass }
    );
    dstStarted = true;
    await waitForPg(dstDbUrl);
    hostReadyAt = new Date();

    if (opts.faultInject === 'beforeRestoreSchema') {
      throw new Error('FAULT_INJECTED_BEFORE_RESTORE_SCHEMA: simulated failure before Stage 1 restore');
    }

    // Stage 1: Clean restore in RESTORE_MODE (leaves status='STARTED')
    process.env.RESTORE_MODE = 'true';
    restoreResult = await runCleanRestore({
      targetDbUrl: dstDbUrl,
      sourceDbUrl: srcDbUrl,
      targetStorageRoot: dstStorageRoot,
      sourceStorageRoot: srcStorageRoot,
      resticRepo,
      resticPassword,
      snapshotId: backupResult.resticSnapshotId,
      escrowBundlePath: escrowPath,
      escrowPassphrase,
      drillId,
      incidentAt: incidentAt.toISOString(),
      hostReadyAt: hostReadyAt.toISOString(),
    });
    if (restoreResult.status !== 'STARTED') {
      throw new Error(`RESTORE_STAGE1_UNEXPECTED_STATUS: expected STARTED, got ${restoreResult.status}`);
    }

    // Confirm Stage 1 DB row is STARTED and post-snapshot record is absent
    const verifyClient = new Client({ connectionString: dstDbUrl });
    await verifyClient.connect();
    let postMissingConfirmed = false;
    try {
      const stage1Row = await verifyClient.query(
        `SELECT "status"::text AS "status" FROM "restore_verification_record" WHERE "drill_id" = $1`,
        [drillId]
      );
      if (stage1Row.rows[0]?.status !== 'STARTED') {
        throw new Error(`RESTORE_STAGE1_DB_STATUS_INVALID: got ${stage1Row.rows[0]?.status}`);
      }
      const postRes = await verifyClient.query(`SELECT 1 FROM "party" WHERE "id" = $1`, [postSnapshotPartyId]);
      postMissingConfirmed = postRes.rowCount === 0;
    } finally {
      await verifyClient.end();
    }

    // Independently decrypt escrow bundle to boot the restored app
    const decryptedEscrow = decryptKeyEscrowBundle({
      bundle: readEscrowBundleFile(escrowPath),
      passphrase: escrowPassphrase,
      requiredKeyIds: ['k-v1', 'k-v2'],
    });

    // Boot isolated restored app in RESTORE_MODE=true
    restoredApp = await startIsolatedAppServer({
      appDir: resolvedAppDir,
      databaseUrl: dstDbUrl,
      storageRoot: dstStorageRoot,
      betterAuthSecret: decryptedEscrow.betterAuthSecret,
      partyIdentityKeys: decryptedEscrow.partyIdentityKeys,
      currentKeyId: 'k-v2',
      partyIdempotencySecret: decryptedEscrow.partyIdempotencySecret ?? decryptedEscrow.betterAuthSecret,
      restoreMode: true,
      opsDir: path.dirname(markerPath),
    });

    // Verify real RESTORE_MODE blocks workers, cleanups, backups, and retention
    const workerTicks = runWorkerAndCleanupRestoreModeChecks({
      dstDbUrl,
      dstStorageRoot,
      betterAuthSecret: decryptedEscrow.betterAuthSecret,
      keyV2: decryptedEscrow.partyIdentityKeys['k-v2'],
      keyV1: decryptedEscrow.partyIdentityKeys['k-v1'],
    });

    let backupBlockedRestoreMode = false;
    try {
      await runCoordinatedBackup({
        databaseUrl: dstDbUrl,
        storageRoot: dstStorageRoot,
        resticRepo,
        resticPassword,
      });
    } catch (err) {
      backupBlockedRestoreMode = /RESTORE_MODE_ACTIVE/.test(err instanceof Error ? err.message : String(err));
    }
    if (!backupBlockedRestoreMode) {
      throw new Error('BACKUP_NOT_BLOCKED_IN_RESTORE_MODE');
    }

    let retentionBlockedRestoreMode = false;
    try {
      runRetentionPolicy({
        resticRepo,
        resticPassword,
        dryRun: true,
      });
    } catch (err) {
      retentionBlockedRestoreMode = /RESTORE_MODE_ACTIVE/.test(err instanceof Error ? err.message : String(err));
    }
    if (!retentionBlockedRestoreMode) {
      throw new Error('RETENTION_NOT_BLOCKED_IN_RESTORE_MODE');
    }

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

    // Real HTTP verification against restored app (401 old cookie, TOTP login, PDF v1+v2, finance, agenda, recovery code + replay rejection)
    const observedVerification = await verifyRestoredAppHttp({
      baseUrl: restoredApp.baseUrl,
      ownerEmail,
      ownerPassword,
      totpSecret: ownerTotpSecret,
      recoveryCode: ownerBackupCodes[0],
      preBackupSessionCookie,
      expectedDocument: {
        documentId: docId,
        currentSha256: v2Sha,
        historicalVersionId: ver1Id,
        historicalSha256: v1Sha,
        expectedTextTokens: [pdfV2Page1, pdfV2Page2],
      },
      expectedStatement: {
        matterId,
        partyId: party1Id,
        clientMatterPartyId: mpId,
        feesTotalPiastres: '1500000',
        feesPaidPiastres: '500000',
        feesDuePiastres: '1000000',
        expensesDuePiastres: '120000',
        advanceAvailablePiastres: '200000',
      },
      expectedIdentities: [{ keyId: 'k-v1' }, { keyId: 'k-v2' }],
      expectedHearing: {
        hearingId,
        expectedDate: '2026-10-30',
      },
      expectedReleaseIdentity: {
        appReleaseVersion: buildReleaseIdentity.appReleaseVersion,
        gitRevision: buildReleaseIdentity.gitRevision,
        nextBuildId: buildReleaseIdentity.nextBuildId,
        buildArtifactSha256: buildReleaseIdentity.buildArtifactSha256,
      },
      workerBlockedVerified,
    });

    await restoredApp.stop();
    restoredApp = null;

    // Stage 2: Certify restored environment -> status='VERIFIED'
    const recoveryCompletedAt = new Date();
    certifiedResult = await certifyRestoredEnvironment({
      targetDbUrl: dstDbUrl,
      drillId,
      observedVerification,
      snapshotConsistentAt: restoreResult.snapshotConsistentAt,
      incidentAt: incidentAt.toISOString(),
      hostReadyAt: hostReadyAt.toISOString(),
      restoreStartedAt: restoreResult.restoreStartedAt,
      recoveryCompletedAt: recoveryCompletedAt.toISOString(),
    });
    if (certifiedResult.status !== 'VERIFIED') {
      throw new Error(`RESTORE_STAGE2_UNEXPECTED_STATUS: expected VERIFIED, got ${certifiedResult.status}`);
    }

    // Assert backup-status.json remained byte-for-byte identical after restore
    const markerBytesAfterRestore = fs.readFileSync(markerPath);
    const markerShaAfterRestore = sha256Buffer(markerBytesAfterRestore);
    if (markerShaAfterRestore !== markerShaAfterBackup || !markerBytesAfterRestore.equals(markerBytesAfterBackup)) {
      throw new Error('RESTORE_MUTATED_BACKUP_MARKER: backup-status.json changed during restore');
    }

    // F08: Opt-in redacted report delivery to S14
    let reportDelivery = { attempted: false };
    if (reportUrl) {
      const reportPayload = {
        drillId,
        backupId: backupResult.backupId,
        resticSnapshotId: backupResult.resticSnapshotId,
        status: 'VERIFIED',
        snapshotConsistentAt: certifiedResult.snapshotConsistentAt,
        incidentAt: certifiedResult.incidentAt,
        hostReadyAt: certifiedResult.hostReadyAt,
        restoreStartedAt: certifiedResult.restoreStartedAt,
        recoveryCompletedAt: certifiedResult.recoveryCompletedAt,
        verifiedAt: certifiedResult.recoveryCompletedAt,
        rpoGapSeconds: certifiedResult.rpoGapSeconds,
        rtoDurationSeconds: certifiedResult.rtoDurationSeconds,
        scriptDurationMs: certifiedResult.scriptDurationMs,
        scriptDurationSeconds: certifiedResult.scriptDurationSeconds,
        totalRecoveryElapsedMs: certifiedResult.totalRecoveryElapsedMs,
        rpoTargetMet: certifiedResult.rpoTargetMet,
        rtoTargetMet: certifiedResult.rtoTargetMet,
        manifestFileCount: restoreResult.manifestFileCount,
        verifiedFileCount: restoreResult.verifiedFileCount,
        identitiesVerifiedCount: restoreResult.identitiesVerifiedCount,
        oldSessionsRevoked: true,
        jobsBlockedVerified: true,
        appLoginVerified: true,
        recoveryCodeVerified: true,
        oldSessionRejectedVerified: true,
        pdfAndFinanceVerified: true,
        sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
        errorCode: null,
      };
      reportDelivery = await postDrillReport({ reportUrl, reportToken, payload: reportPayload });
    }

    const report = {
      ok: reportDelivery.attempted ? reportDelivery.ok : true,
      drillIntegrityOk: true,
      drillId,
      drillMode: 'LOCAL_SAME_HOST_DISPOSABLE_CONTAINERS',
      releaseIdentity: {
        appReleaseVersion: buildReleaseIdentity.appReleaseVersion,
        gitRevision: buildReleaseIdentity.gitRevision,
        nextBuildId: buildReleaseIdentity.nextBuildId,
        buildArtifactSha256: buildReleaseIdentity.buildArtifactSha256,
      },
      backupMarkerUnchangedAfterRestore: true,
      backupMarkerSha256: markerShaAfterBackup,
      hardware: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
      },
      lastIncludedBackupId: backupResult.backupId,
      firstMissingPostSnapshotEntityId: postSnapshotPartyId,
      firstMissingConfirmedAbsent: postMissingConfirmed,
      timestampsUtc: {
        snapshotConsistentAt: certifiedResult.snapshotConsistentAt,
        postSnapshotWriteAt: postWriteAt.toISOString(),
        incidentAt: certifiedResult.incidentAt,
        hostReadyAt: certifiedResult.hostReadyAt,
        restoreStartedAt: certifiedResult.restoreStartedAt,
        recoveryCompletedAt: certifiedResult.recoveryCompletedAt,
      },
      measuredDowntimeMs: backupResult.measuredDowntimeMs,
      scriptDurationMs: certifiedResult.scriptDurationMs,
      scriptDurationSeconds: certifiedResult.scriptDurationSeconds,
      totalRecoveryElapsedMs: certifiedResult.totalRecoveryElapsedMs,
      rpoGapSeconds: certifiedResult.rpoGapSeconds,
      rpoTargetSeconds: certifiedResult.rpoTargetSeconds,
      rpoTargetMet: certifiedResult.rpoTargetMet,
      rtoDurationSeconds: certifiedResult.rtoDurationSeconds,
      rtoTargetSeconds: certifiedResult.rtoTargetSeconds,
      rtoTargetMet: certifiedResult.rtoTargetMet,
      totalDrillElapsedMs: Date.now() - startedAt,
      backup: backupResult,
      restoreStage1: restoreResult,
      restoreCertified: certifiedResult,
      reportDelivery,
      limitations: [
        'Same-host disposable Docker containers used; does not substitute for live Cloudflare R2 offsite bucket, rotating disconnected USB media, or external Cloudflare Worker Cron watchdog.',
        'Synthetic minimal dataset measured; re-measure RPO/RTO at production archive volume before real client cutover.',
      ],
    };

    if (opts.suppressStdout !== true) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    }
    if (reportDelivery.attempted && !reportDelivery.ok) {
      throw new Error(reportDelivery.error || 'REPORT_DELIVERY_FAILED');
    }
    return report;
  } catch (err) {
    const errorCode = sanitizeErrorCode(deriveDrillErrorCode(err));
    if (reportUrl && reportToken && !certifiedResult) {
      const failurePayload = {
        drillId,
        backupId: backupResult?.backupId ?? 'unavailable',
        resticSnapshotId: backupResult?.resticSnapshotId ?? null,
        status: 'FAILED',
        snapshotConsistentAt: backupResult?.snapshotConsistentAt ?? null,
        incidentAt: incidentAt ? incidentAt.toISOString() : null,
        hostReadyAt: hostReadyAt ? hostReadyAt.toISOString() : null,
        restoreStartedAt: restoreResult?.restoreStartedAt ?? drillStartedIso,
        recoveryCompletedAt: null,
        verifiedAt: null,
        rpoGapSeconds: null,
        rtoDurationSeconds: null,
        scriptDurationMs: restoreResult?.scriptDurationMs ?? null,
        scriptDurationSeconds: restoreResult?.scriptDurationSeconds ?? null,
        totalRecoveryElapsedMs: null,
        rpoTargetMet: null,
        rtoTargetMet: null,
        manifestFileCount: restoreResult?.manifestFileCount ?? 0,
        verifiedFileCount: restoreResult?.verifiedFileCount ?? 0,
        identitiesVerifiedCount: restoreResult?.identitiesVerifiedCount ?? 0,
        oldSessionsRevoked: Boolean(restoreResult && restoreResult.revokedSessionsCount >= 0),
        jobsBlockedVerified: false,
        appLoginVerified: false,
        recoveryCodeVerified: false,
        oldSessionRejectedVerified: false,
        pdfAndFinanceVerified: false,
        sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
        errorCode,
      };
      const failDelivery = await postDrillReport({ reportUrl, reportToken, payload: failurePayload }).catch((postErr) => ({
        attempted: true,
        ok: false,
        error: postErr instanceof Error ? postErr.message : String(postErr),
      }));
      process.stderr.write(`DRILL_FAILURE_REPORT_DELIVERY: ${JSON.stringify(failDelivery)}\n`);
    }
    throw err;
  } finally {
    if (sourceApp) await sourceApp.stop().catch(() => {});
    if (restoredApp) await restoredApp.stop().catch(() => {});
    for (const key of restoreModeEnvKeys) {
      if (savedRestoreModeEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedRestoreModeEnv[key];
    }
    if (srcStarted) spawnSync('docker', ['rm', '-f', srcContainer], { stdio: 'ignore', windowsHide: true });
    if (dstStarted) spawnSync('docker', ['rm', '-f', dstContainer], { stdio: 'ignore', windowsHide: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  assertNoSecretCliFlags(flags, ['report-token', 'restic-password', 'database-url', 'escrow-passphrase']);
  runDrill({
    reportUrl: flags['report-url'] ?? process.env.OPS_DRILL_REPORT_URL,
    reportToken: readSecretEnvOrFile('OPS_DRILL_REPORT_TOKEN', 'OPS_DRILL_REPORT_TOKEN_FILE'),
    appDir: flags['app-dir'],
  }).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
