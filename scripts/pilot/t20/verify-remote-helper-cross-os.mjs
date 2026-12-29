#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';
import {
  PINNED_POSTGRES_IMAGE,
  sha256File,
} from '../../../ops/scripts/backup-lib.mjs';
import {
  encryptKeyEscrowBundle,
  writeEscrowBundleFile,
} from '../../../ops/scripts/key-escrow.mjs';
import { runCoordinatedBackup } from '../../../ops/scripts/run-backup.mjs';
import { runCleanRestore } from '../../../ops/scripts/run-restore.mjs';

const { Client } = pg;
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const DEFAULT_LINUX_NODE_IMAGE =
  'public.ecr.aws/docker/library/node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68';
const LINUX_NODE_IMAGE = process.env.DIWAN_LINUX_APP_IMAGE || DEFAULT_LINUX_NODE_IMAGE;
const HELPER_EXE_PATH =
  process.env.DIWAN_HELPER_EXE_PATH ||
  path.join(REPO_ROOT, 'work', 't20-scanner', 'bin', 'DiwanScannerHelper.exe');

const DOCKER_NETWORK = 'lawoffice-t20-remote-net';
const APP_VOLUME = 'lawoffice-t20-remote-app-vol';
const SRC_PG_CONTAINER = 'lawoffice-t20-remote-pg';
const DST_PG_CONTAINER = 'lawoffice-t20-remote-restore-pg';
const SRC_APP_CONTAINER = 'lawoffice-t20-remote-linux-app';
const DST_APP_CONTAINER = 'lawoffice-t20-remote-linux-restored';

const SRC_PG_PORT = 55563;
const DST_PG_PORT = 55564;
const APP_PORT = 3333;
const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const DB_USER = 't20_remote';
const SRC_DB_NAME = 'diwan_remote_src_test';
const DST_DB_NAME = 'diwan_remote_restored_test';
const HELPER_PROTOCOL_HEADER = 'x-diwan-helper-protocol';
const HELPER_PROTOCOL_VERSION = '1';
const CROSS_OS_BASE_DIR = path.join(REPO_ROOT, 'work', 't20-scanner', 'cross-os');

const RESTORE_MODE_ENV_KEYS = [
  'RESTORE_MODE',
  'LAWOFFICE_SHELL_RESTORE_MODE',
  'LAWOFFICE_RESTORE_MODE_FILE',
  'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
  'LAWOFFICE_RESTORE_MODE_HOST_FILE',
  'LAWOFFICE_ENV_FILE',
];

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

function runDocker(args, envExtra = {}, timeoutMs = 180_000) {
  const res = spawnSync('docker', args, {
    env: buildOsChildEnv(envExtra),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(
      `DOCKER_FAILED: docker ${args[0]} exited ${res.status}: ${(res.stderr || res.stdout || '').slice(0, 800).trim()}`
    );
  }
  return (res.stdout || '').trim();
}

function runDockerQuietCleanup(args) {
  try {
    spawnSync('docker', args, {
      env: buildOsChildEnv(),
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
  } catch {
    // Best-effort cleanup
  }
}

function readGitRevision() {
  const res = spawnSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  const sha = (res.stdout || '').trim();
  if (res.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('GIT_REVISION_UNAVAILABLE: could not resolve 40-char git HEAD SHA');
  }
  return sha;
}

function runTsxJson(script, envExtra) {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const res = spawnSync(process.execPath, [tsxCli, '-e', script], {
    cwd: REPO_ROOT,
    env: buildOsChildEnv(envExtra),
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(
      `TSX_STEP_FAILED: exited ${res.status}: ${(res.stderr || res.stdout || '').slice(0, 800).trim()}`
    );
  }
  const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1] ?? '{}');
}

function applyAllMigrations(dbUrl) {
  const prismaCli = path.join(REPO_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  const res = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: REPO_ROOT,
    env: buildOsChildEnv({ DATABASE_URL: dbUrl }),
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(
      `MIGRATE_FAILED: prisma migrate deploy exited ${res.status}: ${(res.stderr || res.stdout || '').slice(0, 800).trim()}`
    );
  }
}

async function waitForPg(connectionString, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const client = new Client({ connectionString });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch {
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error('PG_START_TIMEOUT: timed out waiting for disposable PostgreSQL container');
}

async function waitForHttpReady(url, containerName, timeoutMs = 420_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        headers: { Connection: 'close' },
      });
      await res.text().catch(() => {});
      if (res.status >= 200 && res.status < 400) {
        return;
      }
    } catch {
      // Container may still be building or starting
    }
    const inspect = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', containerName], {
      env: buildOsChildEnv(),
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    if (inspect.status === 0 && inspect.stdout.trim() === 'false') {
      const logs = spawnSync('docker', ['logs', '--tail', '60', containerName], {
        env: buildOsChildEnv(),
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
      throw new Error(
        `APP_CONTAINER_EXITED: ${containerName} stopped early:\n${(logs.stderr || logs.stdout || '').slice(-1500)}`
      );
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  const logs = spawnSync('docker', ['logs', '--tail', '60', containerName], {
    env: buildOsChildEnv(),
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  throw new Error(
    `APP_START_TIMEOUT: timed out waiting for ${url}:\n${(logs.stderr || logs.stdout || '').slice(-1500)}`
  );
}

function signSessionCookie(token, secret) {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

async function apiJson(urlPath, { method = 'GET', cookie, body, headers = {} } = {}) {
  const res = await fetch(`${APP_ORIGIN}${urlPath}`, {
    method,
    headers: {
      Connection: 'close',
      Origin: APP_ORIGIN,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json };
}

function parseJsonEventLines(stdout) {
  const events = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && typeof obj.event === 'string') {
        events.push(obj);
      }
    } catch {
      // Ignore non-JSON output
    }
  }
  return events;
}

function runHelperSync(args, timeoutMs = 60_000) {
  const res = spawnSync(HELPER_EXE_PATH, args, {
    env: buildOsChildEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    events: parseJsonEventLines(res.stdout),
    error: res.error,
  };
}

function startHelperPairProcess(args) {
  const child = spawn(HELPER_EXE_PATH, args, {
    env: buildOsChildEnv(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdoutChunks = [];
  const stderrChunks = [];
  let lineBuffer = '';
  let resolveClaimed;
  let rejectClaimed;
  const claimedPromise = new Promise((res, rej) => {
    resolveClaimed = res;
    rejectClaimed = rej;
  });
  let settled = false;

  const exitPromise = new Promise((resolve) => {
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdoutChunks.push(text);
      lineBuffer += text;
      let nlIdx;
      while ((nlIdx = lineBuffer.indexOf('\n')) !== -1) {
        const line = lineBuffer.slice(0, nlIdx).trim();
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        if (line.startsWith('{') && line.endsWith('}')) {
          try {
            const parsed = JSON.parse(line);
            if (parsed.event === 'PAIRING_CLAIMED' && !settled) {
              settled = true;
              resolveClaimed(parsed);
            }
          } catch {
            // Ignore
          }
        }
      }
    });
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        rejectClaimed(err);
      }
      resolve({ status: null, stdout: stdoutChunks.join(''), stderr: stderrChunks.join(''), events: [] });
    });
    child.on('close', (code) => {
      const stdout = stdoutChunks.join('');
      const events = parseJsonEventLines(stdout);
      if (!settled) {
        settled = true;
        rejectClaimed(new Error(`HELPER_PAIR_EXITED_BEFORE_CLAIM: code=${code} events=${JSON.stringify(events)}`));
      }
      resolve({ status: code, stdout, stderr: stderrChunks.join(''), events });
    });
  });

  return { child, claimedPromise, exitPromise };
}

function buildAppStartScript() {
  return [
    'set -eu',
    'if [ ! -f /app/.next/BUILD_ID ]; then',
    '  mkdir -p /app',
    '  cp -R /repo/package.json /repo/package-lock.json /repo/next.config.ts /repo/tsconfig.json /repo/postcss.config.mjs /repo/prisma.config.ts /repo/next-env.d.ts /repo/prisma /repo/public /repo/src /repo/ops /app/',
    '  cd /app',
    '  npm ci --ignore-scripts',
    '  npx prisma generate',
    '  NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS="--max-old-space-size=2560" npm run build',
    'fi',
    'cd /app',
    'exec env NODE_ENV=test ./node_modules/.bin/next start -H 0.0.0.0 -p 3333',
  ].join('\n');
}

function startLinuxAppContainer({ name, dbHost, dbName, dbPass, storageHostDir, betterAuthSecret, keyV1 }) {
  const testDbUrl = `postgresql://${DB_USER}:${dbPass}@${dbHost}:5432/${dbName}`;
  runDocker(
    [
      'run', '-d',
      '--name', name,
      '--network', DOCKER_NETWORK,
      '-p', `127.0.0.1:${APP_PORT}:3333`,
      '-v', `${REPO_ROOT}:/repo:ro`,
      '-v', `${APP_VOLUME}:/app`,
      '-v', `${storageHostDir}:/storage`,
      '-e', 'NODE_ENV=test',
      '-e', 'PORT=3333',
      '-e', 'HOSTNAME=0.0.0.0',
      '-e', 'NEXT_TELEMETRY_DISABLED=1',
      '-e', `GIT_REVISION=${readGitRevision()}`,
      '-e', `TEST_DATABASE_URL=${testDbUrl}`,
      '-e', `BETTER_AUTH_URL=${APP_ORIGIN}`,
      '-e', 'BETTER_AUTH_SECRET',
      '-e', 'PARTY_IDENTITY_KEY_ID=k-v1',
      '-e', 'PARTY_IDENTITY_ENCRYPTION_KEY',
      '-e', 'PARTY_IDEMPOTENCY_SECRET',
      '-e', 'DOCUMENTS_STORAGE_ROOT=/storage',
      '-e', 'DOCUMENT_SCAN_POLICY_MODE=INITIAL_DEFERRED',
      '-e', 'SCANNER_ADAPTER_MODE=remote_windows_helper',
      '-e', 'SCANNER_REMOTE_HELPER_ENABLED=true',
      LINUX_NODE_IMAGE,
      'sh', '-lc', buildAppStartScript(),
    ],
    {
      BETTER_AUTH_SECRET: betterAuthSecret,
      PARTY_IDENTITY_ENCRYPTION_KEY: keyV1,
      PARTY_IDEMPOTENCY_SECRET: betterAuthSecret,
    }
  );
}
function seedCrossOsFixtures({ dbUrl, betterAuthSecret, keyV1 }) {
  const script = `
import crypto from 'node:crypto';
import { getPrismaClient } from './src/lib/auth';
import { closeDbPool } from './src/lib/db';
import { addProceeding, openMatter } from './src/modules/matters/matter-service';

function encryptSyntheticIdentity(plaintext: string, partyId: string, keyHex: string, keyId: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  cipher.setAAD(Buffer.from(\`partyId:\${partyId}:type:NATIONAL_ID\`, 'utf8'));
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

async function main() {
  const prisma = getPrismaClient();
  const keyHex = process.env.PARTY_IDENTITY_ENCRYPTION_KEY!;
  const keyId = process.env.PARTY_IDENTITY_KEY_ID!;
  try {
    const ownerId = crypto.randomUUID();
    const ownerSessionId = crypto.randomUUID();
    const ownerToken = crypto.randomBytes(24).toString('hex');
    const owner = {
      id: ownerId,
      name: 'محامي تجربة الجسر عبر الأنظمة',
      email: \`t20.crossos.owner.\${ownerId.slice(0, 8)}@synthetic.local\`,
      role: 'OWNER' as const,
      sessionId: ownerSessionId,
      twoFactorVerified: true,
    };
    const otherOwnerId = crypto.randomUUID();
    const otherToken = crypto.randomBytes(24).toString('hex');

    await prisma.user.create({
      data: {
        id: owner.id,
        name: owner.name,
        email: owner.email,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
        credentialVersion: 1,
      },
    });
    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: owner.id,
        secret: 'SYNTH_T20X_TOTP_OWNER',
        backupCodes: '[]',
        verified: true,
      },
    });
    await prisma.session.create({
      data: {
        id: ownerSessionId,
        userId: owner.id,
        token: ownerToken,
        expiresAt: new Date(Date.now() + 3600_000),
        credentialVersion: 1,
      },
    });

    await prisma.user.create({
      data: {
        id: otherOwnerId,
        name: 'مستخدم صيانة معزول اختبار',
        email: \`t20.crossos.maint.\${otherOwnerId.slice(0, 8)}@synthetic.local\`,
        emailVerified: true,
        role: 'MAINTAINER',
        twoFactorEnabled: false,
        credentialVersion: 1,
      },
    });
    await prisma.session.create({
      data: {
        id: crypto.randomUUID(),
        userId: otherOwnerId,
        token: otherToken,
        expiresAt: new Date(Date.now() + 3600_000),
        credentialVersion: 1,
      },
    });

    const court = await prisma.court.create({
      data: {
        name: 'محكمة استئناف القاهرة — تجربة جسر عبر الأنظمة',
        code: 'T20X-01',
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'موكل تجريبي للجسر البعيد',
        nameNormalized: 'موكل تجريبي للجسر البعيد',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const enc = encryptSyntheticIdentity('29304051234567', party.id, keyHex, keyId);
    await prisma.partyIdentity.create({
      data: {
        id: crypto.randomUUID(),
        partyId: party.id,
        identificationType: 'NATIONAL_ID',
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        keyId: enc.keyId,
        encryptionVersion: enc.encryptionVersion,
        lastFour: enc.lastFour,
        createdById: owner.id,
      },
    });

    const opened = await openMatter(owner, {
      title: 'ملف تجربة جسر Windows-Linux',
      kind: 'LITIGATION',
      initialClientId: party.id,
      idempotencyKey: crypto.randomUUID(),
    });
    const proc1 = await addProceeding(owner, {
      matterId: opened.matter.id,
      courtId: court.id,
      instance: 'FIRST_INSTANCE',
      numberText: '101',
      yearLabel: '2027',
      registerType: 'مدني كلي',
      idempotencyKey: crypto.randomUUID(),
    });
    const proc2 = await addProceeding(owner, {
      matterId: opened.matter.id,
      courtId: court.id,
      instance: 'APPEAL',
      numberText: '202',
      yearLabel: '2027',
      registerType: 'استئناف مدني',
      idempotencyKey: crypto.randomUUID(),
    });

    process.stdout.write(JSON.stringify({
      ownerId: owner.id,
      ownerToken,
      otherOwnerId,
      otherToken,
      matterId: opened.matter.id,
      proceeding1Id: proc1.id,
      proceeding2Id: proc2.id,
    }) + '\\n');
  } finally {
    await prisma.$disconnect();
    await closeDbPool();
  }
}
main().catch((err) => {
  process.stderr.write(String(err instanceof Error ? err.message : err) + '\\n');
  process.exitCode = 1;
});
`;
  return runTsxJson(script, {
    NODE_ENV: 'test',
    TEST_DATABASE_URL: dbUrl,
    BETTER_AUTH_URL: APP_ORIGIN,
    BETTER_AUTH_SECRET: betterAuthSecret,
    PARTY_IDENTITY_KEY_ID: 'k-v1',
    PARTY_IDENTITY_ENCRYPTION_KEY: keyV1,
    PARTY_IDEMPOTENCY_SECRET: betterAuthSecret,
  });
}

function mintFreshSession({ dbUrl, userId, betterAuthSecret, keyV1 }) {
  const script = `
import crypto from 'node:crypto';
import { getPrismaClient } from './src/lib/auth';
import { closeDbPool } from './src/lib/db';

async function main() {
  const prisma = getPrismaClient();
  try {
    const token = crypto.randomBytes(24).toString('hex');
    await prisma.session.create({
      data: {
        id: crypto.randomUUID(),
        userId: process.env.TARGET_USER_ID!,
        token,
        expiresAt: new Date(Date.now() + 3600_000),
        credentialVersion: 1,
      },
    });
    process.stdout.write(JSON.stringify({ token }) + '\\n');
  } finally {
    await prisma.$disconnect();
    await closeDbPool();
  }
}
main().catch((err) => {
  process.stderr.write(String(err instanceof Error ? err.message : err) + '\\n');
  process.exitCode = 1;
});
`;
  return runTsxJson(script, {
    NODE_ENV: 'test',
    TEST_DATABASE_URL: dbUrl,
    TARGET_USER_ID: userId,
    BETTER_AUTH_URL: APP_ORIGIN,
    BETTER_AUTH_SECRET: betterAuthSecret,
    PARTY_IDENTITY_KEY_ID: 'k-v1',
    PARTY_IDENTITY_ENCRYPTION_KEY: keyV1,
    PARTY_IDEMPOTENCY_SECRET: betterAuthSecret,
  });
}

function writeSyntheticSheets(dirPath, { count, source, batchLabel }) {
  fs.mkdirSync(dirPath, { recursive: true });
  const script = `
import fs from 'node:fs';
import path from 'node:path';
import { renderSyntheticSheetPng } from './src/modules/scanner/synthetic-sheet-renderer';

const outDir = process.env.OUT_DIR!;
const total = Number(process.env.SHEET_COUNT!);
const src = process.env.SHEET_SOURCE as 'FLATBED' | 'ADF';
const label = process.env.BATCH_LABEL!;
for (let i = 1; i <= total; i++) {
  const png = renderSyntheticSheetPng({
    pageNumber: i,
    totalPages: total,
    source: src,
    paperSize: 'A4',
    dpi: 300,
    colorMode: 'GRAYSCALE',
    batchLabel: label,
  });
  const fileName = \`page-\${String(i).padStart(2, '0')}.png\`;
  fs.writeFileSync(path.join(outDir, fileName), png);
}
process.stdout.write(JSON.stringify({ written: total }) + '\\n');
`;
  return runTsxJson(script, {
    OUT_DIR: dirPath,
    SHEET_COUNT: String(count),
    SHEET_SOURCE: source,
    BATCH_LABEL: batchLabel,
  });
}

function inspectPdfFile(pdfPath) {
  const script = `
import fs from 'node:fs';
import { inspectAssembledPdfStructure } from './src/modules/scanner/pdf-assembler';

const structure = inspectAssembledPdfStructure(fs.readFileSync(process.env.TARGET_PDF_PATH!));
process.stdout.write(JSON.stringify({
  pageCount: structure.pageCount,
  pageMarkers: structure.pageMarkers,
  rotations: structure.rotations,
}) + '\\n');
`;
  return runTsxJson(script, { TARGET_PDF_PATH: pdfPath });
}

function arraysEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertOk(cond, message) {
  if (!cond) throw new Error(message);
}

function findDeviceRecordsOnDisk(storageRoot) {
  const devicesDir = path.join(storageRoot, 'scanner-staging', 'remote', 'devices');
  if (!fs.existsSync(devicesDir)) return [];
  return fs.readdirSync(devicesDir).filter((f) => f.endsWith('.json'));
}

function countQueuedOrCapturingJobsOnDisk(storageRoot) {
  const jobsDir = path.join(storageRoot, 'scanner-staging', 'jobs');
  if (!fs.existsSync(jobsDir)) return 0;
  let active = 0;
  for (const entry of fs.readdirSync(jobsDir)) {
    const metaPath = path.join(jobsDir, entry, 'job.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (
        data.state === 'QUEUED_FOR_HELPER' ||
        data.state === 'AWAITING_LOCAL_CONSENT' ||
        data.state === 'CAPTURING'
      ) {
        active += 1;
      }
    } catch {
      // Ignore unreadable job metadata
    }
  }
  return active;
}
async function main() {
  const startedAt = Date.now();
  assertOk(
    fs.existsSync(HELPER_EXE_PATH),
    `HELPER_EXE_MISSING: build DiwanScannerHelper.exe first at ${HELPER_EXE_PATH}`
  );

  const runDir = path.join(CROSS_OS_BASE_DIR, `run-${process.pid}-${startedAt}`);
  const srcStorageRoot = path.join(runDir, 'src-storage');
  const dstStorageRoot = path.join(runDir, 'dst-storage');
  const resticRepo = path.join(runDir, 'restic-repo');
  const escrowPath = path.join(runDir, 'key-escrow.enc.json');
  const markerPath = path.join(runDir, 'ops', 'backup-status.json');
  const dpapiDir = path.join(runDir, 'dpapi-state');
  const synthFbDir = path.join(runDir, 'synth-fb');
  const synthAdfDir = path.join(runDir, 'synth-adf');

  fs.mkdirSync(path.join(srcStorageRoot, 'ready'), { recursive: true });
  fs.mkdirSync(dstStorageRoot, { recursive: true });
  fs.mkdirSync(dpapiDir, { recursive: true });

  const dbPass = crypto.randomBytes(16).toString('hex');
  const resticPassword = crypto.randomBytes(20).toString('hex');
  const escrowPassphrase = `crossos-${crypto.randomBytes(12).toString('hex')}`;
  const keyV1 = crypto.randomBytes(32).toString('hex');
  const betterAuthSecret = crypto.randomBytes(32).toString('hex');

  const srcDbUrl = `postgresql://${DB_USER}:${dbPass}@127.0.0.1:${SRC_PG_PORT}/${SRC_DB_NAME}`;
  const dstDbUrl = `postgresql://${DB_USER}:${dbPass}@127.0.0.1:${DST_PG_PORT}/${DST_DB_NAME}`;

  const savedRestoreModeEnv = Object.fromEntries(
    RESTORE_MODE_ENV_KEYS.map((key) => [key, Object.hasOwn(process.env, key) ? process.env[key] : undefined])
  );
  let pairProc = null;

  try {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      delete process.env[key];
    }

    // Defensive cleanup of stale names from any previously killed run
    runDockerQuietCleanup(['rm', '-f', SRC_APP_CONTAINER, DST_APP_CONTAINER, SRC_PG_CONTAINER, DST_PG_CONTAINER]);
    runDockerQuietCleanup(['volume', 'rm', '-f', APP_VOLUME]);
    runDockerQuietCleanup(['network', 'rm', DOCKER_NETWORK]);

    runDocker(['network', 'create', DOCKER_NETWORK]);
    runDocker(['volume', 'create', APP_VOLUME]);

    runDocker(
      [
        'run', '-d',
        '--name', SRC_PG_CONTAINER,
        '--network', DOCKER_NETWORK,
        '--tmpfs', '/var/lib/postgresql/data',
        '-e', `POSTGRES_USER=${DB_USER}`,
        '-e', 'POSTGRES_PASSWORD',
        '-e', `POSTGRES_DB=${SRC_DB_NAME}`,
        '-p', `127.0.0.1:${SRC_PG_PORT}:5432`,
        PINNED_POSTGRES_IMAGE,
      ],
      { POSTGRES_PASSWORD: dbPass }
    );
    runDocker(
      [
        'run', '-d',
        '--name', DST_PG_CONTAINER,
        '--network', DOCKER_NETWORK,
        '--tmpfs', '/var/lib/postgresql/data',
        '-e', `POSTGRES_USER=${DB_USER}`,
        '-e', 'POSTGRES_PASSWORD',
        '-e', `POSTGRES_DB=${DST_DB_NAME}`,
        '-p', `127.0.0.1:${DST_PG_PORT}:5432`,
        PINNED_POSTGRES_IMAGE,
      ],
      { POSTGRES_PASSWORD: dbPass }
    );

    await Promise.all([waitForPg(srcDbUrl), waitForPg(dstDbUrl)]);
    applyAllMigrations(srcDbUrl);

    const seed = seedCrossOsFixtures({ dbUrl: srcDbUrl, betterAuthSecret, keyV1 });
    const ownerCookie = signSessionCookie(seed.ownerToken, betterAuthSecret);
    const otherCookie = signSessionCookie(seed.otherToken, betterAuthSecret);

    writeSyntheticSheets(synthFbDir, { count: 1, source: 'FLATBED', batchLabel: 'CROSS-FB' });
    writeSyntheticSheets(synthAdfDir, { count: 3, source: 'ADF', batchLabel: 'CROSS-ADF' });

    process.stderr.write('[CROSS-OS] phase 0: building and booting source Linux container\n');
    startLinuxAppContainer({
      name: SRC_APP_CONTAINER,
      dbHost: SRC_PG_CONTAINER,
      dbName: SRC_DB_NAME,
      dbPass,
      storageHostDir: srcStorageRoot,
      betterAuthSecret,
      keyV1,
    });
    await waitForHttpReady(`${APP_ORIGIN}/login`, SRC_APP_CONTAINER, 480_000);

    process.stderr.write('[CROSS-OS] phase 1: verifying Linux platform and remote mode policy\n');
    // 1) Prove Linux runtime & remote mode with zero local .exe files inside /app
    const linuxPlatform = runDocker(['exec', SRC_APP_CONTAINER, 'node', '-p', 'process.platform']);
    assertOk(linuxPlatform === 'linux', `EXPECTED_LINUX_CONTAINER: got ${linuxPlatform}`);
    const exeCheck = runDocker([
      'exec', SRC_APP_CONTAINER, 'sh', '-lc',
      'find /app/src /app/public -iname "*.exe" 2>/dev/null | wc -l',
    ]);
    assertOk(Number(exeCheck) === 0, `UNEXPECTED_EXE_IN_LINUX_APP: count=${exeCheck}`);

    const status0 = await apiJson('/api/documents/scanner/status', { cookie: ownerCookie });
    assertOk(status0.status === 200, `STATUS_FAILED: ${status0.status}`);
    assertOk(
      status0.json?.data?.policy?.mode === 'remote_windows_helper' &&
        status0.json?.data?.policy?.enabled === true &&
        status0.json?.data?.policy?.isSyntheticSimulator === false,
      'LINUX_REMOTE_POLICY_INVALID'
    );

    process.stderr.write('[CROSS-OS] phase 2: two-step pairing with real Windows DiwanScannerHelper.exe\n');
    // 2) Two-step pairing with REAL Windows DiwanScannerHelper.exe
    const challengeRes = await apiJson('/api/documents/scanner/remote/pairing/challenge', {
      method: 'POST',
      cookie: ownerCookie,
      body: { displayName: 'Diwan-CrossOS-PC' },
    });
    assertOk(challengeRes.status === 201, `CHALLENGE_FAILED: ${challengeRes.status}`);
    const { challengeId, pairingCode } = challengeRes.json.data;

    pairProc = startHelperPairProcess([
      '--mode', 'pair',
      '--origin', APP_ORIGIN,
      '--allow-loopback-http',
      '--state-dir', dpapiDir,
      '--device-label', 'Diwan-CrossOS-PC',
      '--code', pairingCode,
    ]);
    const claimedEvent = await pairProc.claimedPromise;
    assertOk(typeof claimedEvent.confirmationCode === 'string', 'PAIR_CLAIM_MISSING_CONFIRMATION_CODE');

    // Unconfirmed helper must not be paired or able to call heartbeat/claim
    const pendingStatus = await apiJson('/api/documents/scanner/status', { cookie: ownerCookie });
    assertOk(pendingStatus.status === 200, `PENDING_STATUS_FAILED: ${pendingStatus.status}`);
    assertOk(pendingStatus.json?.data?.activePairing === null, 'UNCONFIRMED_DEVICE_ACTIVE');
    assertOk(
      pendingStatus.json?.data?.pendingRemoteChallenge?.status === 'PENDING_OWNER_CONFIRMATION' &&
        pendingStatus.json?.data?.pendingRemoteChallenge?.confirmationCode === claimedEvent.confirmationCode,
      'CONFIRMATION_CODE_MISMATCH'
    );
    const unauthClaim = await apiJson('/api/documents/scanner/helper/jobs/claim', {
      method: 'POST',
      headers: { [HELPER_PROTOCOL_HEADER]: HELPER_PROTOCOL_VERSION },
      body: { protocolVersion: 1 },
    });
    assertOk(unauthClaim.status === 401, `UNAUTH_CLAIM_STATUS: expected 401, got ${unauthClaim.status}`);

    const confirmRes = await apiJson('/api/documents/scanner/remote/pairing/confirm', {
      method: 'POST',
      cookie: ownerCookie,
      body: { challengeId, action: 'CONFIRM', displayName: 'Diwan-CrossOS-PC' },
    });
    assertOk(confirmRes.status === 200, `CONFIRM_FAILED: ${confirmRes.status}`);

    const pairResult = await pairProc.exitPromise;
    pairProc = null;
    assertOk(pairResult.status === 0, `HELPER_PAIR_EXIT_NONZERO: ${pairResult.status}`);
    const pairedEvent = pairResult.events.find((e) => e.event === 'PAIRED');
    assertOk(Boolean(pairedEvent?.deviceId), 'HELPER_PAIRED_EVENT_MISSING');

    const pairedStatus = await apiJson('/api/documents/scanner/status', { cookie: ownerCookie });
    assertOk(pairedStatus.status === 200 && pairedStatus.json?.data?.activePairing, 'ACTIVE_PAIRING_MISSING');
    const pairingId = pairedStatus.json.data.activePairing.pairingId;

    process.stderr.write('[CROSS-OS] phase 3: verifying local consent deny flow\n');
    // 3) CONSENT_DENIED -> INTERRUPTED, 0 documents created
    const denyJobRes = await apiJson('/api/documents/scanner/jobs', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        pairingId,
        matterId: seed.matterId,
        proceedingId: seed.proceeding1Id,
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
    });
    assertOk(denyJobRes.status === 201, `DENY_JOB_CREATE_FAILED: ${denyJobRes.status}`);
    const denyJobId = denyJobRes.json.data.jobId;
    const denyCapRes = await apiJson(`/api/documents/scanner/jobs/${denyJobId}/capture`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: denyJobRes.json.data.version,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
        pageCount: 1,
      },
    });
    assertOk(denyCapRes.status === 200 && denyCapRes.json.data.state === 'QUEUED_FOR_HELPER', 'DENY_CAPTURE_NOT_QUEUED');

    const denyRun = runHelperSync([
      '--mode', 'run',
      '--once',
      '--max-idle-polls', '2',
      '--poll-interval-ms', '300',
      '--origin', APP_ORIGIN,
      '--allow-loopback-http',
      '--state-dir', dpapiDir,
      '--test-synthetic-dir', synthFbDir,
      '--test-consent', 'deny',
    ]);
    assertOk(denyRun.status === 0, `HELPER_DENY_EXIT: ${denyRun.status}`);
    assertOk(denyRun.events.some((e) => e.event === 'CONSENT_DENIED'), 'MISSING_CONSENT_DENIED_EVENT');

    const afterDenyJob = await apiJson(`/api/documents/scanner/jobs/${denyJobId}`, { cookie: ownerCookie });
    assertOk(afterDenyJob.status === 200 && afterDenyJob.json.data.state === 'INTERRUPTED', 'DENY_JOB_NOT_INTERRUPTED');
    await apiJson(`/api/documents/scanner/jobs/${denyJobId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { expectedMatterId: seed.matterId },
    });

    process.stderr.write('[CROSS-OS] phase 4: verifying 1-page flatbed capture and private download\n');
    // 4) Flatbed 1-page approved capture -> finalize -> download -> SHA-256 & 403 cross-actor
    const fbJobRes = await apiJson('/api/documents/scanner/jobs', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        pairingId,
        matterId: seed.matterId,
        proceedingId: seed.proceeding1Id,
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
    });
    assertOk(fbJobRes.status === 201, `FB_JOB_CREATE_FAILED: ${fbJobRes.status}`);
    const fbJobId = fbJobRes.json.data.jobId;
    const fbCapRes = await apiJson(`/api/documents/scanner/jobs/${fbJobId}/capture`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: fbJobRes.json.data.version,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
        pageCount: 1,
      },
    });
    assertOk(fbCapRes.status === 200 && fbCapRes.json.data.state === 'QUEUED_FOR_HELPER', 'FB_CAPTURE_NOT_QUEUED');

    const fbRun = runHelperSync([
      '--mode', 'run',
      '--once',
      '--max-idle-polls', '2',
      '--poll-interval-ms', '300',
      '--origin', APP_ORIGIN,
      '--allow-loopback-http',
      '--state-dir', dpapiDir,
      '--test-synthetic-dir', synthFbDir,
      '--test-consent', 'approve',
    ]);
    assertOk(fbRun.status === 0, `HELPER_FB_EXIT: ${fbRun.status}`);

    const fbReady = await apiJson(`/api/documents/scanner/jobs/${fbJobId}`, { cookie: ownerCookie });
    assertOk(
      fbReady.status === 200 &&
        fbReady.json.data.state === 'READY_FOR_REVIEW' &&
        fbReady.json.data.pages.length === 1,
      'FB_JOB_NOT_READY'
    );

    const fbFinRes = await apiJson(`/api/documents/scanner/jobs/${fbJobId}/finalize`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: fbReady.json.data.version,
        expectedPageCount: 1,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        title: 'مسح مسطح عبر الأنظمة remote-cross-fb',
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `crossos-fb-${fbJobId}`,
      },
    });
    assertOk(fbFinRes.status === 200, `FB_FINALIZE_FAILED: ${fbFinRes.status}`);
    const fbDoc = fbFinRes.json.data.document;
    assertOk(fbDoc.proceedingId === seed.proceeding1Id, 'FB_PROCEEDING_MISMATCH');

    const fbDlRes = await fetch(`${APP_ORIGIN}/api/documents/${fbDoc.id}/content?disposition=attachment`, {
      headers: { Connection: 'close', Cookie: ownerCookie, Origin: APP_ORIGIN },
    });
    assertOk(fbDlRes.status === 200, `FB_DOWNLOAD_FAILED: ${fbDlRes.status}`);
    const fbPdfBytes = Buffer.from(await fbDlRes.arrayBuffer());
    const fbSha256 = sha256Buffer(fbPdfBytes);
    assertOk(fbSha256 === fbDoc.currentVersion.sha256, 'FB_SHA256_MISMATCH');
    const fbOtherRes = await fetch(`${APP_ORIGIN}/api/documents/${fbDoc.id}/content?disposition=attachment`, {
      headers: { Connection: 'close', Cookie: otherCookie, Origin: APP_ORIGIN },
    });
    assertOk(fbOtherRes.status === 403, `FB_CROSS_ACTOR_STATUS: expected 403, got ${fbOtherRes.status}`);

    process.stderr.write('[CROSS-OS] phase 5: verifying 3-page ADF capture, rotate/reorder/delete, and PDF order\n');
    // 5) ADF 3-page approved capture -> rotate page 1 (90), reorder [2,1,3], delete page 3 -> finalize
    const adfJobRes = await apiJson('/api/documents/scanner/jobs', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        pairingId,
        matterId: seed.matterId,
        proceedingId: seed.proceeding1Id,
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
    });
    assertOk(adfJobRes.status === 201, `ADF_JOB_CREATE_FAILED: ${adfJobRes.status}`);
    const adfJobId = adfJobRes.json.data.jobId;
    const adfCapRes = await apiJson(`/api/documents/scanner/jobs/${adfJobId}/capture`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: adfJobRes.json.data.version,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
        pageCount: 3,
      },
    });
    assertOk(adfCapRes.status === 200 && adfCapRes.json.data.state === 'QUEUED_FOR_HELPER', 'ADF_CAPTURE_NOT_QUEUED');

    const adfRun = runHelperSync([
      '--mode', 'run',
      '--once',
      '--max-idle-polls', '2',
      '--poll-interval-ms', '300',
      '--origin', APP_ORIGIN,
      '--allow-loopback-http',
      '--state-dir', dpapiDir,
      '--test-synthetic-dir', synthAdfDir,
      '--test-consent', 'approve',
    ]);
    assertOk(adfRun.status === 0, `HELPER_ADF_EXIT: ${adfRun.status}`);

    let adfState = (await apiJson(`/api/documents/scanner/jobs/${adfJobId}`, { cookie: ownerCookie })).json.data;
    assertOk(adfState.state === 'READY_FOR_REVIEW' && adfState.pages.length === 3, 'ADF_JOB_NOT_READY');
    const [p1, p2, p3] = adfState.pages;

    const rotRes = await apiJson(`/api/documents/scanner/jobs/${adfJobId}/pages`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: adfState.version,
        expectedPageCount: 3,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        action: 'ROTATE',
        pageId: p1.id,
        deltaDegrees: 90,
      },
    });
    assertOk(rotRes.status === 200, `ADF_ROTATE_FAILED: ${rotRes.status}`);
    adfState = rotRes.json.data;

    const reordRes = await apiJson(`/api/documents/scanner/jobs/${adfJobId}/pages`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: adfState.version,
        expectedPageCount: 3,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        action: 'REORDER',
        pageIds: [p2.id, p1.id, p3.id],
      },
    });
    assertOk(reordRes.status === 200, `ADF_REORDER_FAILED: ${reordRes.status}`);
    adfState = reordRes.json.data;

    const delRes = await apiJson(`/api/documents/scanner/jobs/${adfJobId}/pages`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: adfState.version,
        expectedPageCount: 3,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        action: 'DELETE',
        pageId: p3.id,
      },
    });
    assertOk(delRes.status === 200, `ADF_DELETE_FAILED: ${delRes.status}`);
    adfState = delRes.json.data;

    const adfFinRes = await apiJson(`/api/documents/scanner/jobs/${adfJobId}/finalize`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: adfState.version,
        expectedPageCount: 2,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        title: 'حافظة 3 أوراق عبر الأنظمة remote-cross-adf',
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `crossos-adf-${adfJobId}`,
      },
    });
    assertOk(adfFinRes.status === 200, `ADF_FINALIZE_FAILED: ${adfFinRes.status}`);
    const adfDoc = adfFinRes.json.data.document;

    const adfDlRes = await fetch(`${APP_ORIGIN}/api/documents/${adfDoc.id}/content?disposition=attachment`, {
      headers: { Connection: 'close', Cookie: ownerCookie, Origin: APP_ORIGIN },
    });
    assertOk(adfDlRes.status === 200, `ADF_DOWNLOAD_FAILED: ${adfDlRes.status}`);
    const adfPdfBytes = Buffer.from(await adfDlRes.arrayBuffer());
    const adfSha256 = sha256Buffer(adfPdfBytes);
    assertOk(adfSha256 === adfDoc.currentVersion.sha256, 'ADF_SHA256_MISMATCH');
    const adfOtherRes = await fetch(`${APP_ORIGIN}/api/documents/${adfDoc.id}/content?disposition=attachment`, {
      headers: { Connection: 'close', Cookie: otherCookie, Origin: APP_ORIGIN },
    });
    assertOk(adfOtherRes.status === 403, `ADF_CROSS_ACTOR_STATUS: expected 403, got ${adfOtherRes.status}`);

    const adfTmpPdf = path.join(runDir, 'adf-downloaded.pdf');
    fs.writeFileSync(adfTmpPdf, adfPdfBytes);
    const adfStruct = inspectPdfFile(adfTmpPdf);
    assertOk(
      adfStruct.pageCount === 2 &&
        arraysEqual(adfStruct.pageMarkers, [2, 1]) &&
        adfStruct.rotations[1] === 90,
      `ADF_PDF_STRUCTURE_MISMATCH: ${JSON.stringify(adfStruct)}`
    );

    process.stderr.write('[CROSS-OS] phase 6: restarting Linux container and checking pairing persistence\n');
    // 6) Helper status + Linux container restart (pairing survives; queued batch not auto-pulled)
    const helperStatus = runHelperSync(['--mode', 'status', '--state-dir', dpapiDir]);
    assertOk(helperStatus.status === 0, `HELPER_STATUS_EXIT: ${helperStatus.status}`);

    const queuedJobRes = await apiJson('/api/documents/scanner/jobs', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        pairingId,
        matterId: seed.matterId,
        proceedingId: seed.proceeding1Id,
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
    });
    assertOk(queuedJobRes.status === 201, `QUEUED_JOB_CREATE_FAILED: ${queuedJobRes.status}`);
    const queuedJobId = queuedJobRes.json.data.jobId;
    const queuedCapRes = await apiJson(`/api/documents/scanner/jobs/${queuedJobId}/capture`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        expectedJobVersion: queuedJobRes.json.data.version,
        expectedMatterId: seed.matterId,
        expectedProceedingId: seed.proceeding1Id,
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
        pageCount: 1,
      },
    });
    assertOk(queuedCapRes.status === 200 && queuedCapRes.json.data.state === 'QUEUED_FOR_HELPER', 'QUEUED_NOT_QUEUED');

    runDocker(['restart', SRC_APP_CONTAINER]);
    await waitForHttpReady(`${APP_ORIGIN}/login`, SRC_APP_CONTAINER, 120_000);

    const postRestartStatus = await apiJson('/api/documents/scanner/status', { cookie: ownerCookie });
    assertOk(
      postRestartStatus.status === 200 &&
        postRestartStatus.json?.data?.activePairing?.pairingId === pairingId,
      'PAIRING_LOST_AFTER_RESTART'
    );
    const postRestartJob = await apiJson(`/api/documents/scanner/jobs/${queuedJobId}`, { cookie: ownerCookie });
    assertOk(
      postRestartJob.status === 200 && postRestartJob.json?.data?.state === 'QUEUED_FOR_HELPER',
      'QUEUED_JOB_STATE_CHANGED_UNEXPECTEDLY'
    );
    await apiJson(`/api/documents/scanner/jobs/${queuedJobId}`, {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { expectedMatterId: seed.matterId },
    });

    // Stop source Linux app cleanly before taking coordinated backup and freeing port 3333
    runDocker(['stop', SRC_APP_CONTAINER]);

    process.stderr.write('[CROSS-OS] phase 7: running T19 coordinated backup and clean restore\n');
    // 7) T19 coordinated backup & clean restore
    const escrowBundle = encryptKeyEscrowBundle({
      passphrase: escrowPassphrase,
      payload: {
        partyIdentityKeys: { 'k-v1': keyV1 },
        betterAuthSecret,
        partyIdempotencySecret: betterAuthSecret,
      },
    });
    writeEscrowBundleFile(escrowPath, escrowBundle);

    const backupResult = await runCoordinatedBackup({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo,
      resticPassword,
      markerPath,
      repositoryTarget: 'LOCAL',
      verifyReadData: true,
      officeId: 't20crossos',
      environment: 'local',
      setName: 'remote',
      backupHostId: 'lawoffice-t20-crossos',
      appReleaseVersion: '0.1.0-t20-crossos',
      gitRevision: readGitRevision(),
    });

    process.env.RESTORE_MODE = 'true';
    const restoreResult = await runCleanRestore({
      targetDbUrl: dstDbUrl,
      sourceDbUrl: srcDbUrl,
      targetStorageRoot: dstStorageRoot,
      sourceStorageRoot: srcStorageRoot,
      resticRepo,
      resticPassword,
      snapshotId: backupResult.resticSnapshotId,
      escrowBundlePath: escrowPath,
      escrowPassphrase,
      incidentAt: new Date().toISOString(),
      hostReadyAt: new Date().toISOString(),
    });
    delete process.env.RESTORE_MODE;

    const dstClient = new Client({ connectionString: dstDbUrl });
    await dstClient.connect();
    let sessionCountAfterRestore = -1;
    let restoreRecordCount = 0;
    try {
      for (const expectedDoc of [
        { id: fbDoc.id, versionId: fbDoc.currentVersion.id, sha256: fbSha256, pages: 1 },
        { id: adfDoc.id, versionId: adfDoc.currentVersion.id, sha256: adfSha256, pages: 2 },
      ]) {
        const verRes = await dstClient.query(
          'SELECT "object_key", "sha256" FROM "document_version" WHERE "id" = $1 AND "document_id" = $2',
          [expectedDoc.versionId, expectedDoc.id]
        );
        assertOk(verRes.rows.length === 1, `RESTORED_VERSION_ROW_MISSING: ${expectedDoc.id}`);
        const objectKey = String(verRes.rows[0].object_key);
        assertOk(String(verRes.rows[0].sha256) === expectedDoc.sha256, `RESTORED_DB_SHA256_MISMATCH: ${expectedDoc.id}`);
        const restoredPath = path.join(dstStorageRoot, 'ready', ...objectKey.split('/'));
        assertOk(fs.existsSync(restoredPath), `RESTORED_PDF_MISSING: ${expectedDoc.id}`);
        assertOk(sha256File(restoredPath) === expectedDoc.sha256, `RESTORED_SHA256_MISMATCH: ${expectedDoc.id}`);
        const struct = inspectPdfFile(restoredPath);
        assertOk(struct.pageCount === expectedDoc.pages, `RESTORED_PAGE_COUNT_MISMATCH: ${expectedDoc.id}`);
      }
      sessionCountAfterRestore = Number((await dstClient.query('SELECT COUNT(*)::bigint AS cnt FROM "session"')).rows[0].cnt);
      restoreRecordCount = Number(
        (await dstClient.query('SELECT COUNT(*)::bigint AS cnt FROM "restore_verification_record"')).rows[0].cnt
      );
    } finally {
      await dstClient.end();
    }
    assertOk(sessionCountAfterRestore === 0, `RESTORED_SESSIONS_NOT_CLEARED: ${sessionCountAfterRestore}`);
    assertOk(restoreRecordCount >= 1, 'RESTORE_VERIFICATION_RECORD_MISSING');
    const queuedJobsAfterRestore = countQueuedOrCapturingJobsOnDisk(dstStorageRoot);
    assertOk(queuedJobsAfterRestore === 0, `QUEUED_JOBS_AFTER_RESTORE: ${queuedJobsAfterRestore}`);

    process.stderr.write('[CROSS-OS] phase 8: booting restored Linux container and verifying invalidation\n');
    // Boot restored Linux app on 127.0.0.1:3333 reusing built /app volume
    startLinuxAppContainer({
      name: DST_APP_CONTAINER,
      dbHost: DST_PG_CONTAINER,
      dbName: DST_DB_NAME,
      dbPass,
      storageHostDir: dstStorageRoot,
      betterAuthSecret,
      keyV1,
    });
    await waitForHttpReady(`${APP_ORIGIN}/login`, DST_APP_CONTAINER, 120_000);

    // Pre-restore Windows DPAPI credential must stop immediately with exit code 4 (UNAUTHORIZED_STOP)
    const postRestoreHelper = runHelperSync([
      '--mode', 'run',
      '--once',
      '--max-idle-polls', '2',
      '--poll-interval-ms', '300',
      '--origin', APP_ORIGIN,
      '--allow-loopback-http',
      '--state-dir', dpapiDir,
    ]);
    assertOk(
      postRestoreHelper.status === 4 &&
        postRestoreHelper.events.some((e) => e.event === 'UNAUTHORIZED_STOP'),
      `HELPER_NOT_INVALIDATED_AFTER_RESTORE: status=${postRestoreHelper.status} events=${JSON.stringify(postRestoreHelper.events)}`
    );

    // Pre-restore owner session cookie must return 401; fresh sessions verify restored PDF access & isolation
    const oldSessionStatus = await apiJson('/api/documents/scanner/status', { cookie: ownerCookie });
    assertOk(oldSessionStatus.status === 401, `OLD_SESSION_NOT_REVOKED: ${oldSessionStatus.status}`);

    const freshOwner = mintFreshSession({ dbUrl: dstDbUrl, userId: seed.ownerId, betterAuthSecret, keyV1 });
    const freshOther = mintFreshSession({ dbUrl: dstDbUrl, userId: seed.otherOwnerId, betterAuthSecret, keyV1 });
    const freshOwnerCookie = signSessionCookie(freshOwner.token, betterAuthSecret);
    const freshOtherCookie = signSessionCookie(freshOther.token, betterAuthSecret);

    const restoredScannerStatus = await apiJson('/api/documents/scanner/status', { cookie: freshOwnerCookie });
    assertOk(
      restoredScannerStatus.status === 200 && restoredScannerStatus.json?.data?.activePairing === null,
      'RESTORED_PAIRING_NOT_INVALIDATED'
    );

    const restoredAdfDl = await fetch(`${APP_ORIGIN}/api/documents/${adfDoc.id}/content?disposition=attachment`, {
      headers: { Connection: 'close', Cookie: freshOwnerCookie, Origin: APP_ORIGIN },
    });
    assertOk(
      restoredAdfDl.status === 200 && sha256Buffer(Buffer.from(await restoredAdfDl.arrayBuffer())) === adfSha256,
      'RESTORED_HTTP_DOWNLOAD_MISMATCH'
    );
    const restoredOtherDl = await fetch(`${APP_ORIGIN}/api/documents/${adfDoc.id}/content?disposition=attachment`, {
      headers: { Connection: 'close', Cookie: freshOtherCookie, Origin: APP_ORIGIN },
    });
    assertOk(restoredOtherDl.status === 403, `RESTORED_CROSS_ACTOR_STATUS: ${restoredOtherDl.status}`);

    const summary = {
      ok: true,
      rehearsal: 't20-remote-helper-cross-os',
      linuxPlatform,
      helperBinaryUsed: HELPER_EXE_PATH,
      durationMs: Date.now() - startedAt,
      pairingVerified: true,
      consentDeniedInterrupted: true,
      flatbedVerified: { documentId: fbDoc.id, sha256: fbSha256, pageCount: 1, crossActorStatus: fbOtherRes.status },
      adfVerified: {
        documentId: adfDoc.id,
        sha256: adfSha256,
        pageCount: adfStruct.pageCount,
        pageMarkers: adfStruct.pageMarkers,
        rotations: adfStruct.rotations,
        crossActorStatus: adfOtherRes.status,
      },
      containerRestartPairingSurvived: true,
      backupId: backupResult.backupId,
      resticSnapshotId: backupResult.resticSnapshotId,
      restoreStatus: restoreResult.status,
      sessionCountAfterRestore,
      restoreRecordCount,
      queuedJobsAfterRestore,
      deviceRecordsRestoredCount: findDeviceRecordsOnDisk(dstStorageRoot).length,
      helperPostRestoreExitCode: postRestoreHelper.status,
      helperPostRestoreEvent: 'UNAUTHORIZED_STOP',
      restoredPairingInvalidated: true,
    };

    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`[CROSS-OS] ERROR: ${err instanceof Error ? (err.stack || err.message) : String(err)}\n`);
    if (err && typeof err === 'object' && 'cause' in err && err.cause) {
      const cause = err.cause;
      process.stderr.write(`[CROSS-OS] CAUSE: ${cause instanceof Error ? (cause.stack || cause.message) : JSON.stringify(cause)}\n`);
    }
    for (const cName of [SRC_APP_CONTAINER, DST_APP_CONTAINER]) {
      try {
        const logs = spawnSync('docker', ['logs', '--tail', '60', cName], {
          env: buildOsChildEnv(),
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
        });
        if (logs.status === 0 || (logs.stdout || logs.stderr)) {
          process.stderr.write(`[CROSS-OS] LOGS(${cName}):\n${((logs.stdout || '') + (logs.stderr || '')).slice(-2500)}\n`);
        }
      } catch {
        // Best-effort diagnostics
      }
    }
    throw err;
  } finally {
    if (pairProc?.child && !pairProc.child.killed) {
      try {
        pairProc.child.kill();
      } catch {
        // Ignore
      }
    }
    for (const key of RESTORE_MODE_ENV_KEYS) {
      if (savedRestoreModeEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedRestoreModeEnv[key];
    }
    runDockerQuietCleanup(['rm', '-f', SRC_APP_CONTAINER, DST_APP_CONTAINER, SRC_PG_CONTAINER, DST_PG_CONTAINER]);
    runDockerQuietCleanup(['volume', 'rm', '-f', APP_VOLUME]);
    runDockerQuietCleanup(['network', 'rm', DOCKER_NETWORK]);
    try {
      fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      process.stderr.write(`CLEANUP_WARN: failed to remove cross-os dir ${runDir}\n`);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});