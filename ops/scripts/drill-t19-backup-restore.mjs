#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import {
  PINNED_POSTGRES_IMAGE,
  sha256Buffer,
} from './backup-lib.mjs';
import { encryptKeyEscrowBundle, writeEscrowBundleFile } from './key-escrow.mjs';
import { runCoordinatedBackup } from './run-backup.mjs';
import { runCleanRestore } from './run-restore.mjs';

const { Client } = pg;
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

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
    env: { ...process.env, ...envExtra },
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 20 * 1024 * 1024,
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
      env: { ...process.env, DATABASE_URL: dbUrl },
      encoding: 'utf8',
      timeout: 120_000,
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

async function runDrill() {
  const drillTag = `t19-drill-${process.pid}-${Date.now()}`;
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

  const srcStorageRoot = path.join(tmpRoot, 'src-storage');
  const srcReadyRoot = path.join(srcStorageRoot, 'ready');
  const dstStorageRoot = path.join(tmpRoot, 'dst-storage');
  const resticRepo = path.join(tmpRoot, 'restic-repo');
  const escrowPath = path.join(tmpRoot, 'key-escrow.enc.json');
  const markerPath = path.join(tmpRoot, 'ops', 'backup-status.json');
  fs.mkdirSync(srcReadyRoot, { recursive: true });
  fs.mkdirSync(dstStorageRoot, { recursive: true });

  const startedAt = Date.now();
  let srcStarted = false;
  let dstStarted = false;
  const prevRestoreMode = process.env.RESTORE_MODE;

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

    // Seed synthetic data (Owner, session, 2 parties with v1/v2 encrypted identities, matter, hearing, doc v1+v2, ledger, jobs)
    const srcClient = new Client({ connectionString: srcDbUrl });
    await srcClient.connect();
    const ownerId = crypto.randomUUID();
    const party1Id = crypto.randomUUID();
    const party2Id = crypto.randomUUID();
    const matterId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const procId = crypto.randomUUID();
    const hearingId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const ver1Id = crypto.randomUUID();
    const ver2Id = crypto.randomUUID();
    const postSnapshotPartyId = crypto.randomUUID();
    try {
      await srcClient.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "role", "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامٍ تجريبي', 'owner-drill@synthetic.local', true, 'OWNER', true, 1, NOW(), NOW())`,
        [ownerId]
      );
      await srcClient.query(
        `INSERT INTO "session" ("id", "expiresAt", "token", "userId", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, NOW() + INTERVAL '12 hours', $2, $3, 1, NOW(), NOW())`,
        [crypto.randomUUID(), crypto.randomBytes(24).toString('hex'), ownerId]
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

      // Synthetic multipage-like immutable document versions v1 & v2
      const v1Bytes = Buffer.from(`%PDF-1.4\n% synthetic multipage v1\n${'A'.repeat(2048)}\n%%EOF\n`, 'utf8');
      const v2Bytes = Buffer.from(`%PDF-1.4\n% synthetic multipage v2\n${'B'.repeat(4096)}\n%%EOF\n`, 'utf8');
      const v1Key = `docs/${docId}/v1.pdf`;
      const v2Key = `docs/${docId}/v2.pdf`;
      fs.mkdirSync(path.dirname(path.join(srcReadyRoot, v1Key)), { recursive: true });
      fs.writeFileSync(path.join(srcReadyRoot, v1Key), v1Bytes);
      fs.writeFileSync(path.join(srcReadyRoot, v2Key), v2Bytes);

      await srcClient.query(
        `INSERT INTO "document" ("id", "matter_id", "title", "title_normalized", "document_type", "created_by_id", "updated_by_id")
         VALUES ($1, $2, 'مذكرة تجربة', 'مذكره تجربه', 'MEMORANDUM', $3, $3)`,
        [docId, matterId, ownerId]
      );
      await srcClient.query(
        `INSERT INTO "document_version" ("id", "document_id", "version_number", "object_key", "original_filename", "detected_mime", "size_bytes", "sha256", "upload_status", "scan_status", "created_by_id")
         VALUES ($1, $3, 1, $4, 'memo-v1.pdf', 'application/pdf', $5, $6, 'READY', 'NOT_SCANNED_POLICY', $9),
                ($2, $3, 2, $7, 'memo-v2.pdf', 'application/pdf', $8, $10, 'READY', 'NOT_SCANNED_POLICY', $9)`,
        [ver1Id, ver2Id, docId, v1Key, v1Bytes.length, sha256Buffer(v1Bytes), v2Key, v2Bytes.length, ownerId, sha256Buffer(v2Bytes)]
      );
      await srcClient.query(`UPDATE "document" SET "current_version_id" = $2 WHERE "id" = $1`, [docId, ver2Id]);

      await srcClient.query(
        `INSERT INTO "job_run" ("id", "job_type", "source_type", "source_id", "scheduled_at", "available_at", "status", "deduplication_key", "payload", "created_at", "updated_at")
         VALUES ($1, 'REMINDER_DELIVERY', 'Hearing', $2, NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour', 'PENDING', $3, '{}'::jsonb, NOW(), NOW())`,
        [crypto.randomUUID(), hearingId, `drill-job-${hearingId}`]
      );
    } finally {
      await srcClient.end();
    }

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
    const backupResult = await runCoordinatedBackup({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo,
      resticPassword,
      markerPath,
      repositoryTarget: 'LOCAL',
      verifyReadData: true,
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

    const incidentAt = new Date();

    // Provision clean isolated destination host/DB (password passed strictly via inherited env, never argv)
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
    const hostReadyAt = new Date();

    // Execute clean restore in RESTORE_MODE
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

    // Confirm post-snapshot record is absent from restored DB while pre-snapshot data exists
    const verifyClient = new Client({ connectionString: dstDbUrl });
    await verifyClient.connect();
    let postMissingConfirmed = false;
    try {
      const postRes = await verifyClient.query(`SELECT 1 FROM "party" WHERE "id" = $1`, [postSnapshotPartyId]);
      postMissingConfirmed = postRes.rowCount === 0;
    } finally {
      await verifyClient.end();
    }

    // Assert backup-status.json remained byte-for-byte identical after restore (never mutated by restore!)
    const markerBytesAfterRestore = fs.readFileSync(markerPath);
    const markerShaAfterRestore = sha256Buffer(markerBytesAfterRestore);
    if (markerShaAfterRestore !== markerShaAfterBackup || !markerBytesAfterRestore.equals(markerBytesAfterBackup)) {
      throw new Error('RESTORE_MUTATED_BACKUP_MARKER: backup-status.json changed during restore');
    }

    const report = {
      ok: true,
      drillMode: 'LOCAL_SAME_HOST_DISPOSABLE_CONTAINERS',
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
        snapshotConsistentAt: backupResult.snapshotConsistentAt,
        postSnapshotWriteAt: postWriteAt.toISOString(),
        incidentAt: incidentAt.toISOString(),
        hostReadyAt: hostReadyAt.toISOString(),
        restoreStartedAt: restoreResult.restoreStartedAt,
        recoveryCompletedAt: restoreResult.recoveryCompletedAt,
      },
      measuredDowntimeMs: backupResult.measuredDowntimeMs,
      rpoGapSeconds: restoreResult.rpoGapSeconds,
      rpoTargetSeconds: 24 * 3600,
      rpoTargetMet: restoreResult.rpoGapSeconds <= 24 * 3600,
      rtoDurationSeconds: restoreResult.rtoDurationSeconds,
      rtoTargetSeconds: 4 * 3600,
      rtoTargetMet: restoreResult.rtoDurationSeconds <= 4 * 3600,
      totalDrillElapsedMs: Date.now() - startedAt,
      backup: backupResult,
      restore: restoreResult,
      limitations: [
        'Same-host disposable Docker containers used; does not substitute for live Cloudflare R2 offsite bucket, rotating disconnected USB media, or external Cloudflare Worker Cron watchdog.',
        'Synthetic minimal dataset measured; re-measure RPO/RTO at production archive volume before real client cutover.',
      ],
    };

    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } finally {
    if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
    else process.env.RESTORE_MODE = prevRestoreMode;
    if (srcStarted) spawnSync('docker', ['rm', '-f', srcContainer], { stdio: 'ignore' });
    if (dstStarted) spawnSync('docker', ['rm', '-f', dstContainer], { stdio: 'ignore' });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runDrill().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
