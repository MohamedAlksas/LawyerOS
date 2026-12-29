#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
const CONTAINER_NAME = 'lawoffice-t20-scanner-restore-pg';
const REHEARSAL_PORT = 3339;
const SRC_DB_NAME = 'scanner_src_test';
const DST_DB_NAME = 'scanner_restored_test';
const DB_USER = 't20_rehearsal';
const EXPECTED_PAGES = 20;
const EXPECTED_MARKERS = Array.from({ length: EXPECTED_PAGES }, (_, i) => i + 1);
const REHEARSAL_BASE_DIR = path.join(REPO_ROOT, 'work', 't20-scanner', 't19-rehearsal');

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

function runDocker(args, envExtra = {}) {
  const res = spawnSync('docker', args, {
    env: buildOsChildEnv(envExtra),
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`DOCKER_FAILED: docker ${args[0]} exited ${res.status}: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return (res.stdout || '').trim();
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
    throw new Error(`MIGRATE_FAILED: prisma migrate deploy exited ${res.status}: ${(res.stderr || res.stdout || '').trim()}`);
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
    throw new Error(`TSX_STEP_FAILED: exited ${res.status}: ${(res.stderr || res.stdout || '').slice(0, 800).trim()}`);
  }
  const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? '';
  return JSON.parse(lastLine);
}

function seedScannedDocument({ srcDbUrl, srcStorageRoot, betterAuthSecret, keyV1 }) {
  const origin = 'http://127.0.0.1:3000';
  const script = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getPrismaClient } from './src/lib/auth';
import { closeDbPool } from './src/lib/db';
import { addProceeding, openMatter } from './src/modules/matters/matter-service';
import {
  captureScanBatch,
  createScanJob,
  finalizeScanJob,
  pairScannerDevice,
} from './src/modules/documents/scanner-service';
import { inspectAssembledPdfStructure } from './src/modules/scanner/pdf-assembler';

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
  const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
  const origin = process.env.BETTER_AUTH_URL!;
  const keyHex = process.env.PARTY_IDENTITY_ENCRYPTION_KEY!;
  const keyId = process.env.PARTY_IDENTITY_KEY_ID!;

  try {
    const ownerId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const owner = {
      id: ownerId,
      name: 'محامي تجربة استعادة المسح',
      email: \`t20.rehearsal.\${ownerId.slice(0, 8)}@synthetic.local\`,
      role: 'OWNER' as const,
      sessionId,
      twoFactorVerified: true,
    };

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
    await prisma.session.create({
      data: {
        id: sessionId,
        userId: owner.id,
        token: crypto.randomBytes(24).toString('hex'),
        expiresAt: new Date(Date.now() + 3600_000),
        credentialVersion: 1,
      },
    });

    const court = await prisma.court.create({
      data: {
        name: 'محكمة استئناف القاهرة — تجربة استعادة T20',
        code: 'T20R-01',
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'موكل تجريبي لاستعادة المسح T20',
        nameNormalized: 'موكل تجريبي لاستعاده المسح T20',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const enc = encryptSyntheticIdentity('29203041234567', party.id, keyHex, keyId);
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
      title: 'ملف تجربة استعادة مستند 20 ورقة',
      kind: 'LITIGATION',
      initialClientId: party.id,
      idempotencyKey: crypto.randomUUID(),
    });
    const proceeding = await addProceeding(owner, {
      matterId: opened.matter.id,
      courtId: court.id,
      instance: 'FIRST_INSTANCE',
      numberText: '2020',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      idempotencyKey: crypto.randomUUID(),
    });

    const opts = { storageRoot, origin, db: prisma, scanPolicyMode: 'INITIAL_DEFERRED' as const };
    const pairing = await pairScannerDevice(owner, { deviceId: 'sim-ricoh-sp3500sf' }, opts);
    const job = await createScanJob(
      owner,
      {
        pairingId: pairing.pairingId,
        matterId: opened.matter.id,
        proceedingId: proceeding.id,
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
      opts
    );

    const b1 = await captureScanBatch(
      owner,
      job.jobId,
      {
        expectedJobVersion: job.version,
        expectedMatterId: opened.matter.id,
        expectedProceedingId: proceeding.id,
        pageCount: 10,
      },
      opts
    );
    const b2 = await captureScanBatch(
      owner,
      job.jobId,
      {
        expectedJobVersion: b1.version,
        expectedMatterId: opened.matter.id,
        expectedProceedingId: proceeding.id,
        pageCount: 10,
      },
      opts
    );

    const finalized = await finalizeScanJob(
      owner,
      job.jobId,
      {
        expectedJobVersion: b2.version,
        expectedPageCount: 20,
        expectedMatterId: opened.matter.id,
        expectedProceedingId: proceeding.id,
        title: 'حافظة مستندات 20 ورقة — تجربة استعادة T19',
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: \`t20-rehearsal-\${job.jobId}\`,
      },
      opts
    );

    const ver = await prisma.documentVersion.findUniqueOrThrow({
      where: { id: finalized.document.currentVersionId! },
      select: {
        id: true,
        objectKey: true,
        sha256: true,
        sizeBytes: true,
        uploadStatus: true,
        scanStatus: true,
      },
    });
    const srcPdfPath = path.join(storageRoot, 'ready', ...ver.objectKey.split('/'));
    const srcStruct = inspectAssembledPdfStructure(fs.readFileSync(srcPdfPath));

    process.stdout.write(JSON.stringify({
      matterId: opened.matter.id,
      proceedingId: proceeding.id,
      documentId: finalized.document.id,
      versionId: ver.id,
      objectKey: ver.objectKey,
      sha256: ver.sha256,
      sizeBytes: Number(ver.sizeBytes),
      uploadStatus: ver.uploadStatus,
      scanStatus: ver.scanStatus,
      sourcePageCount: srcStruct.pageCount,
      sourcePageMarkers: srcStruct.pageMarkers,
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
    SCANNER_ADAPTER_MODE: 'simulator',
    TEST_DATABASE_URL: srcDbUrl,
    DOCUMENTS_STORAGE_ROOT: srcStorageRoot,
    DOCUMENT_SCAN_POLICY_MODE: 'INITIAL_DEFERRED',
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: betterAuthSecret,
    PARTY_IDENTITY_KEY_ID: 'k-v1',
    PARTY_IDENTITY_ENCRYPTION_KEY: keyV1,
    PARTY_IDEMPOTENCY_SECRET: betterAuthSecret,
  });
}

function inspectRestoredPdf(pdfPath) {
  const script = `
import fs from 'node:fs';
import { inspectAssembledPdfStructure } from './src/modules/scanner/pdf-assembler';

const buf = fs.readFileSync(process.env.TARGET_PDF_PATH!);
const structure = inspectAssembledPdfStructure(buf);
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

async function main() {
  const startedAt = Date.now();
  const runTag = `run-${process.pid}-${startedAt}`;
  const runDir = path.join(REHEARSAL_BASE_DIR, runTag);
  const srcStorageRoot = path.join(runDir, 'src-storage');
  const dstStorageRoot = path.join(runDir, 'dst-storage');
  const resticRepo = path.join(runDir, 'restic-repo');
  const escrowPath = path.join(runDir, 'key-escrow.enc.json');
  const markerPath = path.join(runDir, 'ops', 'backup-status.json');

  fs.mkdirSync(path.join(srcStorageRoot, 'ready'), { recursive: true });
  fs.mkdirSync(dstStorageRoot, { recursive: true });

  const dbPass = crypto.randomBytes(16).toString('hex');
  const resticPassword = crypto.randomBytes(20).toString('hex');
  const escrowPassphrase = `rehearsal-${crypto.randomBytes(12).toString('hex')}`;
  const keyV1 = crypto.randomBytes(32).toString('hex');
  const betterAuthSecret = crypto.randomBytes(32).toString('hex');

  const srcDbUrl = `postgresql://${DB_USER}:${dbPass}@127.0.0.1:${REHEARSAL_PORT}/${SRC_DB_NAME}`;
  const dstDbUrl = `postgresql://${DB_USER}:${dbPass}@127.0.0.1:${REHEARSAL_PORT}/${DST_DB_NAME}`;

  const savedRestoreModeEnv = Object.fromEntries(
    RESTORE_MODE_ENV_KEYS.map((key) => [key, Object.hasOwn(process.env, key) ? process.env[key] : undefined])
  );
  let containerStarted = false;

  try {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      delete process.env[key];
    }

    runDocker(
      [
        'run', '-d',
        '--name', CONTAINER_NAME,
        '--tmpfs', '/var/lib/postgresql/data',
        '-e', `POSTGRES_USER=${DB_USER}`,
        '-e', 'POSTGRES_PASSWORD',
        '-e', `POSTGRES_DB=${SRC_DB_NAME}`,
        '-p', `127.0.0.1:${REHEARSAL_PORT}:5432`,
        PINNED_POSTGRES_IMAGE,
      ],
      { POSTGRES_PASSWORD: dbPass }
    );
    containerStarted = true;
    await waitForPg(srcDbUrl);

    // Create empty destination DB strictly isolated from source DB
    const adminClient = new Client({ connectionString: srcDbUrl });
    await adminClient.connect();
    try {
      await adminClient.query(`CREATE DATABASE "${DST_DB_NAME}" OWNER "${DB_USER}"`);
    } finally {
      await adminClient.end();
    }

    applyAllMigrations(srcDbUrl);

    const seed = seedScannedDocument({
      srcDbUrl,
      srcStorageRoot,
      betterAuthSecret,
      keyV1,
    });
    if (seed.sourcePageCount !== EXPECTED_PAGES || !arraysEqual(seed.sourcePageMarkers, EXPECTED_MARKERS)) {
      throw new Error(`SEED_PDF_INVALID: expected ${EXPECTED_PAGES} ordered pages, got ${seed.sourcePageCount}`);
    }

    const escrowBundle = encryptKeyEscrowBundle({
      passphrase: escrowPassphrase,
      payload: {
        partyIdentityKeys: { 'k-v1': keyV1 },
        betterAuthSecret,
        partyIdempotencySecret: betterAuthSecret,
      },
    });
    writeEscrowBundleFile(escrowPath, escrowBundle);

    const gitRevision = readGitRevision();
    const backupResult = await runCoordinatedBackup({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo,
      resticPassword,
      markerPath,
      repositoryTarget: 'LOCAL',
      verifyReadData: true,
      officeId: 't20rehearsal',
      environment: 'local',
      setName: 'scanner',
      backupHostId: 'lawoffice-t20-rehearsal',
      appReleaseVersion: '0.1.0-t20-rehearsal',
      gitRevision,
    });

    const incidentAt = new Date();
    const hostReadyAt = new Date();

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
      incidentAt: incidentAt.toISOString(),
      hostReadyAt: hostReadyAt.toISOString(),
    });

    const restoredPdfPath = path.join(dstStorageRoot, 'ready', ...seed.objectKey.split('/'));
    if (!fs.existsSync(restoredPdfPath)) {
      throw new Error('RESTORED_FILE_MISSING: scanned PDF file absent in restored storage root');
    }
    const restoredStat = fs.lstatSync(restoredPdfPath);
    const restoredSha = sha256File(restoredPdfPath);
    if (restoredStat.size !== seed.sizeBytes) {
      throw new Error(`RESTORED_SIZE_MISMATCH: expected ${seed.sizeBytes}, got ${restoredStat.size}`);
    }
    if (restoredSha !== seed.sha256) {
      throw new Error('RESTORED_SHA256_MISMATCH: restored PDF bytes differ from original');
    }

    const pdfCheck = inspectRestoredPdf(restoredPdfPath);
    if (pdfCheck.pageCount !== EXPECTED_PAGES || !arraysEqual(pdfCheck.pageMarkers, EXPECTED_MARKERS)) {
      throw new Error(`RESTORED_PDF_STRUCTURE_MISMATCH: expected [1..${EXPECTED_PAGES}], got count=${pdfCheck.pageCount}`);
    }

    const dstClient = new Client({ connectionString: dstDbUrl });
    await dstClient.connect();
    let dbCheck;
    try {
      const rowRes = await dstClient.query(
        `SELECT
           d."id" AS "documentId",
           d."matter_id" AS "matterId",
           d."proceeding_id" AS "proceedingId",
           d."current_version_id" AS "currentVersionId",
           dv."object_key" AS "objectKey",
           dv."sha256" AS "sha256",
           dv."size_bytes" AS "sizeBytes",
           dv."upload_status"::text AS "uploadStatus",
           dv."scan_status"::text AS "scanStatus"
         FROM "document" d
         JOIN "document_version" dv ON dv."id" = d."current_version_id"
         WHERE d."id" = $1`,
        [seed.documentId]
      );
      if (rowRes.rowCount !== 1) {
        throw new Error(`RESTORED_DOC_ROW_MISSING: expected 1 document row for ${seed.documentId}`);
      }
      dbCheck = rowRes.rows[0];
    } finally {
      await dstClient.end();
    }

    if (
      dbCheck.matterId !== seed.matterId ||
      dbCheck.proceedingId !== seed.proceedingId ||
      dbCheck.currentVersionId !== seed.versionId ||
      dbCheck.objectKey !== seed.objectKey ||
      dbCheck.sha256 !== seed.sha256 ||
      Number(dbCheck.sizeBytes) !== seed.sizeBytes ||
      dbCheck.uploadStatus !== 'READY' ||
      dbCheck.scanStatus !== 'NOT_SCANNED_POLICY'
    ) {
      throw new Error('RESTORED_DB_METADATA_MISMATCH: restored document metadata does not match source');
    }

    const summary = {
      ok: true,
      rehearsal: 't20-scanner-t19-backup-restore',
      containerName: CONTAINER_NAME,
      port: REHEARSAL_PORT,
      durationMs: Date.now() - startedAt,
      backupId: backupResult.backupId,
      resticSnapshotId: backupResult.resticSnapshotId,
      restoreStatus: restoreResult.status,
      documentLinked: {
        documentId: dbCheck.documentId,
        matterId: dbCheck.matterId,
        proceedingId: dbCheck.proceedingId,
        matterMatched: dbCheck.matterId === seed.matterId,
        proceedingMatched: dbCheck.proceedingId === seed.proceedingId,
      },
      documentVersion: {
        versionId: dbCheck.currentVersionId,
        uploadStatus: dbCheck.uploadStatus,
        scanStatus: dbCheck.scanStatus,
        sizeBytes: Number(dbCheck.sizeBytes),
        sha256: restoredSha,
        sha256Matched: restoredSha === seed.sha256,
      },
      pdfStructure: {
        pageCount: pdfCheck.pageCount,
        pageMarkersMatched: arraysEqual(pdfCheck.pageMarkers, EXPECTED_MARKERS),
      },
      identitiesVerifiedCount: restoreResult.identitiesVerifiedCount,
      verifiedFileCount: restoreResult.verifiedFileCount,
    };

    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } finally {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      if (savedRestoreModeEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedRestoreModeEnv[key];
    }
    if (containerStarted) {
      try {
        spawnSync('docker', ['rm', '-f', CONTAINER_NAME], {
          env: buildOsChildEnv(),
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
      } catch {
        process.stderr.write(`CLEANUP_WARN: failed to remove container ${CONTAINER_NAME}\n`);
      }
    }
    try {
      fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      process.stderr.write(`CLEANUP_WARN: failed to remove rehearsal dir ${runDir}\n`);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
