#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  assertNoSecretCliFlags,
  assertSafeRestoreDestination,
  parseCliFlags,
  readSecretEnvOrFile,
  resolveContainedFile,
  runPgTool,
  runRestic,
  sanitizeErrorCode,
  sha256File,
  validateManifestObject,
  verifyManifestFilesOnDisk,
} from './backup-lib.mjs';
import { decryptKeyEscrowBundle, readEscrowBundleFile } from './key-escrow.mjs';

const { Client } = pg;

function isRestoreModeEnv() {
  const raw = process.env.RESTORE_MODE;
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm !== '' && norm !== 'false' && norm !== '0';
}

function parseKeyBuffer(rawKey) {
  const trimmed = String(rawKey ?? '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length === 32 && buf.toString('base64') === trimmed) {
    return buf;
  }
  throw new Error('INVALID_PARTY_IDENTITY_KEY_FORMAT: expected 64-char hex or 44-char base64 32-byte key');
}

function decryptPartyIdentityRow(row, keysMap) {
  if (!Object.hasOwn(keysMap, row.key_id) || !keysMap[row.key_id]) {
    throw new Error(`MISSING_IDENTITY_KEY: keyId "${row.key_id}" absent from escrow bundle`);
  }
  if (Number(row.encryption_version) !== 1) {
    throw new Error(`UNSUPPORTED_ENCRYPTION_VERSION: ${row.encryption_version}`);
  }
  const keyBuf = parseKeyBuffer(keysMap[row.key_id]);
  const ivBuf = Buffer.from(row.iv, 'base64');
  const tagBuf = Buffer.from(row.auth_tag, 'base64');
  const ctBuf = Buffer.from(row.ciphertext, 'base64');
  if (ivBuf.length !== 12 || tagBuf.length !== 16) {
    throw new Error('MALFORMED_IDENTITY_ENVELOPE: invalid iv or auth_tag length');
  }
  const aad = `partyId:${row.party_id}:type:${row.identification_type}`;
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, ivBuf);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tagBuf);
  const out = Buffer.concat([decipher.update(ctBuf), decipher.final()]).toString('utf8');
  if (!out || !out.trim()) {
    throw new Error('EMPTY_DECRYPTED_IDENTITY: decrypted value must be non-empty');
  }
  return out;
}

function deriveErrorCode(err) {
  const raw = err instanceof Error ? err.message : String(err);
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const candidate = raw.slice(0, colon).trim().toUpperCase();
    if (/^[A-Z0-9_.-]{1,64}$/.test(candidate)) return candidate;
  }
  return 'RESTORE_FAILED';
}

export async function runCleanRestore(opts) {
  if (!isRestoreModeEnv()) {
    throw new Error('RESTORE_MODE_REQUIRED: RESTORE_MODE=true must be explicitly set before running restore');
  }
  const targetDbUrl = opts.targetDbUrl;
  const targetStorageRoot = path.resolve(opts.targetStorageRoot);
  const targetReadyRoot = opts.useReadySubdir === false
    ? targetStorageRoot
    : path.join(targetStorageRoot, 'ready');

  assertSafeRestoreDestination({
    targetDbUrl,
    sourceDbUrl: opts.sourceDbUrl,
    targetStorageRoot,
    sourceStorageRoot: opts.sourceStorageRoot,
    allowDbNames: opts.allowDbNames ?? [],
  });

  if (fs.existsSync(targetReadyRoot) && fs.readdirSync(targetReadyRoot).length > 0) {
    throw new Error(`UNSAFE_RESTORE_DESTINATION: target storage directory is not empty (${targetReadyRoot})`);
  }

  const restoreStartedAt = new Date();
  const drillId =
    opts.drillId ??
    `drill-${restoreStartedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(3).toString('hex')}`;

  // Pre-check destination DB is clean (no existing public tables or empty)
  const preClient = new Client({ connectionString: targetDbUrl });
  await preClient.connect();
  try {
    const tblRes = await preClient.query(
      `SELECT COUNT(*)::bigint AS cnt FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    const tableCount = Number(tblRes.rows[0]?.cnt ?? 0);
    if (tableCount > 0 && opts.allowExistingEmptyTables !== true) {
      throw new Error(`UNSAFE_RESTORE_DESTINATION: target DB already has ${tableCount} tables`);
    }
  } finally {
    await preClient.end().catch(() => {});
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-restore-${drillId}-`));
  let bundleDir = null;
  let manifest = null;

  try {
    // 1. Obtain bundle either from restic snapshot or explicit local bundleDir (for negative tampering tests)
    if (opts.bundleDir) {
      bundleDir = path.resolve(opts.bundleDir);
    } else {
      if (!opts.resticRepo || !opts.resticPassword || !opts.snapshotId) {
        throw new Error('MISSING_RESTIC_INPUT: resticRepo, resticPassword, and snapshotId are required');
      }
      const restoreRes = runRestic({
        repo: opts.resticRepo,
        password: opts.resticPassword,
        envExtra: opts.resticEnv,
        mounts: [{ hostPath: stageDir, containerPath: '/restore-stage', mode: 'rw' }],
        args: ['restore', String(opts.snapshotId), '--target', '/restore-stage'],
        hostArgs: ['restore', String(opts.snapshotId), '--target', stageDir],
      });
      if (restoreRes.status !== 0) {
        throw new Error(`RESTIC_RESTORE_FAILED: ${restoreRes.stderr || restoreRes.stdout}`);
      }
      const candidateContainer = path.join(stageDir, 'backup-bundle');
      if (fs.existsSync(path.join(candidateContainer, 'manifest.json'))) {
        bundleDir = candidateContainer;
      } else {
        // Locate manifest.json cleanly inside stageDir
        const findManifest = (dir, depth = 0) => {
          if (depth > 8) return null;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isFile() && entry.name === 'manifest.json') return dir;
            if (entry.isDirectory()) {
              const found = findManifest(p, depth + 1);
              if (found) return found;
            }
          }
          return null;
        };
        bundleDir = findManifest(stageDir);
      }
    }

    if (!bundleDir || !fs.existsSync(path.join(bundleDir, 'manifest.json'))) {
      throw new Error('MISSING_MANIFEST: backup bundle does not contain manifest.json');
    }

    // 2. Validate manifest, dump checksum, EVERY file on disk, and key escrow BEFORE touching target DB/storage
    manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
    validateManifestObject(manifest);

    const dumpRelFile = manifest.dump?.file ?? 'db.dump';
    const dumpPath = resolveContainedFile(bundleDir, dumpRelFile, 'manifest.dump.file');
    if (!fs.existsSync(dumpPath)) {
      throw new Error('MISSING_DB_DUMP: db.dump not found in backup bundle');
    }
    const dumpStat = fs.statSync(dumpPath);
    if (manifest.dump?.sizeBytes && dumpStat.size !== manifest.dump.sizeBytes) {
      throw new Error(`DUMP_SIZE_MISMATCH: expected ${manifest.dump.sizeBytes}, got ${dumpStat.size}`);
    }
    const actualDumpSha = sha256File(dumpPath);
    if (manifest.dump?.sha256 && actualDumpSha !== manifest.dump.sha256) {
      throw new Error(`DUMP_CHECKSUM_MISMATCH: expected ${manifest.dump.sha256}, got ${actualDumpSha}`);
    }

    const filesDir = path.join(bundleDir, 'files');
    const fileVerification = verifyManifestFilesOnDisk(manifest, filesDir);

    if (!opts.escrowBundlePath || !opts.escrowPassphrase) {
      throw new Error('MISSING_KEY_ESCROW: escrowBundlePath and escrowPassphrase are required');
    }
    const escrowBundle = readEscrowBundleFile(opts.escrowBundlePath);
    const escrowPayload = decryptKeyEscrowBundle({
      bundle: escrowBundle,
      passphrase: opts.escrowPassphrase,
      requiredKeyIds: manifest.requiredKeyIds ?? [],
    });

    // 3. Restore PostgreSQL dump to clean destination DB
    const restoreDbRes = runPgTool({
      tool: 'pg_restore',
      dbUrl: targetDbUrl,
      args: ['--no-owner', '--no-privileges', '--exit-on-error', '-Fc', `/dump/${path.basename(dumpPath)}`],
      hostArgs: ['--no-owner', '--no-privileges', '--exit-on-error', '-Fc', dumpPath],
      mounts: [{ hostPath: path.dirname(dumpPath), containerPath: '/dump', mode: 'ro' }],
    });
    if (restoreDbRes.status !== 0) {
      throw new Error(`PG_RESTORE_FAILED: ${restoreDbRes.stderr || restoreDbRes.stdout}`);
    }

    // 4. Copy verified immutable files into clean target storage root
    fs.mkdirSync(targetReadyRoot, { recursive: true });
    for (const file of manifest.files) {
      const srcFile = resolveContainedFile(filesDir, file.objectKey, 'sourceFile');
      const dstFile = resolveContainedFile(targetReadyRoot, file.objectKey, 'targetFile');
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
    }
    // Re-verify copied files at destination
    verifyManifestFilesOnDisk(manifest, targetReadyRoot);

    // 5. Post-restore integrity checks, identity decryption across ALL keyIds, and session revocation
    const client = new Client({ connectionString: targetDbUrl });
    await client.connect();
    let identitiesVerifiedCount = 0;
    let revokedSessionsCount = 0;
    let verifiedCounts = {};
    let jobsPendingCount = 0;
    let remindersPendingCount = 0;
    try {
      // Check table counts match manifest (fail closed on invalid table names)
      if (manifest.tableCounts && typeof manifest.tableCounts === 'object') {
        for (const [tbl, expected] of Object.entries(manifest.tableCounts)) {
          if (!/^[a-z0-9_]+$/.test(tbl)) {
            throw new Error(`INVALID_MANIFEST_TABLE_NAME: "${tbl}"`);
          }
          const cntRes = await client.query(`SELECT COUNT(*)::bigint AS cnt FROM "${tbl}"`);
          const actual = Number(cntRes.rows[0]?.cnt ?? 0);
          verifiedCounts[tbl] = actual;
          if (actual !== Number(expected)) {
            throw new Error(`TABLE_COUNT_MISMATCH: table "${tbl}" expected ${expected}, got ${actual}`);
          }
        }
      }

      // Decrypt every PartyIdentity row in restored DB (never silently accept ciphertext or missing keys)
      const idsRes = await client.query(
        `SELECT "id", "partyId" AS "party_id", "identificationType"::text AS "identification_type",
                "ciphertext", "iv", "authTag" AS "auth_tag", "keyId" AS "key_id", "encryptionVersion" AS "encryption_version"
         FROM "party_identity"`
      );
      const verifiedKeyIds = new Set();
      for (const row of idsRes.rows) {
        decryptPartyIdentityRow(row, escrowPayload.partyIdentityKeys ?? {});
        verifiedKeyIds.add(row.key_id);
        identitiesVerifiedCount += 1;
      }

      // Verify queued/overdue jobs remain intact for review (never auto-executed)
      const jobCountRes = await client.query(
        `SELECT COUNT(*)::bigint AS cnt FROM "job_run" WHERE "status" IN ('PENDING', 'RUNNING')`
      );
      jobsPendingCount = Number(jobCountRes.rows[0]?.cnt ?? 0);
      const remCountRes = await client.query(
        `SELECT COUNT(*)::bigint AS cnt FROM "reminder_delivery" WHERE "status" IN ('PENDING', 'PROCESSING')`
      );
      remindersPendingCount = Number(remCountRes.rows[0]?.cnt ?? 0);

      // Revoke ALL pre-restore sessions and bump credentialVersion
      const delSess = await client.query(`DELETE FROM "session"`);
      revokedSessionsCount = delSess.rowCount ?? 0;
      await client.query(`DELETE FROM "verification"`);
      await client.query(`UPDATE "user" SET "credentialVersion" = "credentialVersion" + 1`);

      const recoveryCompletedAt = new Date();
      const snapshotConsistentAt = manifest.snapshotConsistentAt
        ? new Date(manifest.snapshotConsistentAt)
        : null;
      const incidentAt = opts.incidentAt ? new Date(opts.incidentAt) : recoveryCompletedAt;
      const hostReadyAt = opts.hostReadyAt ? new Date(opts.hostReadyAt) : restoreStartedAt;
      const rpoGapSeconds =
        snapshotConsistentAt && !Number.isNaN(snapshotConsistentAt.getTime())
          ? Math.max(0, Math.round((incidentAt.getTime() - snapshotConsistentAt.getTime()) / 1000))
          : null;
      const rtoDurationSeconds = Math.max(
        0,
        Math.round((recoveryCompletedAt.getTime() - restoreStartedAt.getTime()) / 1000)
      );

      // Record RestoreVerificationRecord (NEVER modifies backup-status.json!)
      await client.query(
        `INSERT INTO "restore_verification_record" (
           "id", "drill_id", "backup_id", "restic_snapshot_id", "status",
           "verified_at", "snapshot_consistent_at", "incident_at", "host_ready_at",
           "restore_started_at", "recovery_completed_at", "rpo_gap_seconds", "rto_duration_seconds",
           "manifest_file_count", "verified_file_count", "identities_verified_count",
           "old_sessions_revoked", "jobs_blocked_verified", "error_code", "created_at"
         ) VALUES (
           $1, $2, $3, $4, 'VERIFIED'::"RestoreDrillStatus",
           $5, $6, $7, $8,
           $9, $5, $10, $11,
           $12, $13, $14,
           true, true, NULL, $5
         )`,
        [
          crypto.randomUUID(),
          drillId,
          manifest.backupId,
          opts.snapshotId ?? null,
          recoveryCompletedAt,
          snapshotConsistentAt,
          incidentAt,
          hostReadyAt,
          restoreStartedAt,
          rpoGapSeconds,
          rtoDurationSeconds,
          manifest.files.length,
          fileVerification.verifiedCount,
          identitiesVerifiedCount,
        ]
      );

      return {
        ok: true,
        drillId,
        backupId: manifest.backupId,
        resticSnapshotId: opts.snapshotId ?? null,
        snapshotConsistentAt: snapshotConsistentAt ? snapshotConsistentAt.toISOString() : null,
        incidentAt: incidentAt.toISOString(),
        hostReadyAt: hostReadyAt.toISOString(),
        restoreStartedAt: restoreStartedAt.toISOString(),
        recoveryCompletedAt: recoveryCompletedAt.toISOString(),
        rpoGapSeconds,
        rtoDurationSeconds,
        rpoTargetSeconds: 24 * 3600,
        rtoTargetSeconds: 4 * 3600,
        verifiedCounts,
        manifestFileCount: manifest.files.length,
        verifiedFileCount: fileVerification.verifiedCount,
        verifiedBytes: fileVerification.verifiedBytes,
        identitiesVerifiedCount,
        verifiedKeyIds: Array.from(verifiedKeyIds).sort(),
        revokedSessionsCount,
        jobsPendingForReview: jobsPendingCount,
        remindersPendingForReview: remindersPendingCount,
        restoreModeEnforced: true,
      };
    } finally {
      await client.end().catch(() => {});
    }
  } catch (err) {
    const errorCode = sanitizeErrorCode(deriveErrorCode(err));
    // Never accept partial restored target files on failure
    if (fs.existsSync(targetReadyRoot)) {
      fs.rmSync(targetReadyRoot, { recursive: true, force: true });
    }
    // Best-effort record of failed post-restore verification if destination DB already has schema
    if (manifest?.backupId) {
      const failClient = new Client({ connectionString: targetDbUrl });
      try {
        await failClient.connect();
        await failClient.query(
          `INSERT INTO "restore_verification_record" (
             "id", "drill_id", "backup_id", "restic_snapshot_id", "status",
             "restore_started_at", "error_code", "created_at"
           ) VALUES ($1, $2, $3, $4, 'FAILED'::"RestoreDrillStatus", $5, $6, CURRENT_TIMESTAMP)
           ON CONFLICT ("drill_id") DO UPDATE SET
             "status" = 'FAILED'::"RestoreDrillStatus",
             "error_code" = EXCLUDED."error_code"`,
          [crypto.randomUUID(), drillId, manifest.backupId, opts.snapshotId ?? null, restoreStartedAt, errorCode]
        );
      } catch {
        // Ignore when restore failed before schema existed
      } finally {
        await failClient.end().catch(() => {});
      }
    }
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { errorCode });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  assertNoSecretCliFlags(flags, ['target-database-url', 'source-database-url', 'restic-password']);
  runCleanRestore({
    targetDbUrl: readSecretEnvOrFile('RESTORE_DATABASE_URL', 'RESTORE_DATABASE_URL_FILE'),
    sourceDbUrl: readSecretEnvOrFile('SOURCE_DATABASE_URL', 'SOURCE_DATABASE_URL_FILE'),
    targetStorageRoot: flags['target-storage-root'] ?? process.env.RESTORE_STORAGE_ROOT,
    sourceStorageRoot: flags['source-storage-root'] ?? process.env.SOURCE_STORAGE_ROOT,
    resticRepo: flags['restic-repo'] ?? process.env.RESTIC_REPOSITORY,
    resticPassword: readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE'),
    snapshotId: flags['snapshot-id'] ?? process.env.RESTIC_SNAPSHOT_ID,
    bundleDir: flags['bundle-dir'],
    escrowBundlePath: flags['escrow-bundle'] ?? process.env.KEY_ESCROW_BUNDLE_PATH,
    escrowPassphrase: readSecretEnvOrFile('KEY_ESCROW_PASSPHRASE', 'KEY_ESCROW_PASSPHRASE_FILE'),
    drillId: flags['drill-id'],
    incidentAt: flags['incident-at'],
    hostReadyAt: flags['host-ready-at'],
  })
    .then((res) => process.stdout.write(JSON.stringify(res, null, 2) + '\n'))
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
