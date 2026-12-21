#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  buildAndVerifyManifest,
  ensureLocalResticRepoInitialized,
  parseCliFlags,
  runPgTool,
  runRestic,
  sanitizeBackupId,
  sanitizeErrorCode,
  sha256File,
  validateRegularFileNoSymlink,
  verifyManifestFilesOnDisk,
  writeBackupStatusMarkerAtomic,
} from './backup-lib.mjs';

const { Client } = pg;

function isRestoreModeEnv() {
  const raw = process.env.RESTORE_MODE;
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm !== '' && norm !== 'false' && norm !== '0';
}

function deriveErrorCode(err) {
  const raw = err instanceof Error ? err.message : String(err);
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const candidate = raw.slice(0, colon).trim().toUpperCase();
    if (/^[A-Z0-9_.-]{1,64}$/.test(candidate)) return candidate;
  }
  return 'BACKUP_FAILED';
}

async function queryTableCounts(client) {
  const tables = [
    'party',
    'party_identity',
    'matter',
    'proceeding',
    'hearing',
    'deadline',
    'task',
    'document',
    'document_version',
    'money_transaction',
    'money_line',
    'money_allocation',
    'job_run',
    'reminder_delivery',
    'backup_file_pin',
  ];
  const counts = {};
  for (const t of tables) {
    const res = await client.query(`SELECT COUNT(*)::bigint AS cnt FROM "${t}"`);
    counts[t] = Number(res.rows[0]?.cnt ?? 0);
  }
  return counts;
}

async function acquireGate(client, { backupId, ownerToken, ttlMs }) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const res = await client.query(
    `INSERT INTO "system_maintenance_gate" (
       "id", "active", "reason_code", "owner_backup_id", "owner_token", "locked_at", "expires_at", "updated_at"
     ) VALUES ('backup-write-gate', true, 'BACKUP_WINDOW', $1, $2, $3, $4, $3)
     ON CONFLICT ("id") DO UPDATE SET
       "active" = true,
       "reason_code" = EXCLUDED."reason_code",
       "owner_backup_id" = EXCLUDED."owner_backup_id",
       "owner_token" = EXCLUDED."owner_token",
       "locked_at" = EXCLUDED."locked_at",
       "expires_at" = EXCLUDED."expires_at",
       "updated_at" = EXCLUDED."updated_at"
     WHERE "system_maintenance_gate"."active" = false
       OR ("system_maintenance_gate"."expires_at" IS NOT NULL AND "system_maintenance_gate"."expires_at" <= $3)
       OR ("system_maintenance_gate"."owner_backup_id" = $1 AND "system_maintenance_gate"."owner_token" = $2)
     RETURNING "active", "locked_at"`,
    [backupId, ownerToken, now, expiresAt]
  );
  return res.rowCount === 1 ? { acquired: true, openedAt: now } : { acquired: false, openedAt: null };
}

async function releaseGateFenced(client, { backupId, ownerToken }) {
  const now = new Date();
  const res = await client.query(
    `UPDATE "system_maintenance_gate"
     SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
         "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = $3
     WHERE "id" = 'backup-write-gate'
       AND "owner_backup_id" = $1
       AND "owner_token" = $2
     RETURNING "id"`,
    [backupId, ownerToken, now]
  );
  return { released: res.rowCount === 1, closedAt: now };
}

async function drainInFlight(client, { drainTimeoutMs, pollIntervalMs = 100 }) {
  const startMs = Date.now();
  while (true) {
    const now = new Date();
    const txRes = await client.query(
      `SELECT COUNT(*)::bigint AS cnt
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND backend_xid IS NOT NULL
         AND state <> 'idle'`
    );
    const uploadRes = await client.query(
      `SELECT COUNT(*)::bigint AS cnt FROM "upload_attempt" WHERE "status" = 'VALIDATING'`
    );
    const jobRes = await client.query(
      `SELECT COUNT(*)::bigint AS cnt FROM "job_run" WHERE "status" = 'RUNNING' AND "lease_until" > $1`,
      [now]
    );
    const activeTx = Number(txRes.rows[0]?.cnt ?? 0);
    const validating = Number(uploadRes.rows[0]?.cnt ?? 0);
    const runningJobs = Number(jobRes.rows[0]?.cnt ?? 0);
    const elapsedMs = Date.now() - startMs;
    if (activeTx === 0 && validating === 0 && runningJobs === 0) {
      return { drainedAt: now.toISOString(), elapsedMs };
    }
    if (elapsedMs >= drainTimeoutMs) {
      throw new Error(
        `DRAIN_TIMEOUT: activeTx=${activeTx} validatingUploads=${validating} runningJobs=${runningJobs} after ${elapsedMs}ms`
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(10, drainTimeoutMs - elapsedMs))));
  }
}

export async function runCoordinatedBackup(opts) {
  if (isRestoreModeEnv()) {
    throw new Error('RESTORE_MODE_ACTIVE: backups are blocked while RESTORE_MODE is enabled');
  }
  const databaseUrl = opts.databaseUrl;
  const storageRoot = path.resolve(opts.storageRoot);
  const readyRoot = fs.existsSync(path.join(storageRoot, 'ready'))
    ? path.join(storageRoot, 'ready')
    : storageRoot;
  const resticRepo = opts.resticRepo;
  const resticPassword = opts.resticPassword;
  const markerPath = opts.markerPath ? path.resolve(opts.markerPath) : null;
  const repositoryTarget = String(opts.repositoryTarget ?? 'LOCAL').toUpperCase();
  if (!['R2', 'USB', 'LOCAL'].includes(repositoryTarget)) {
    throw new Error(`INVALID_REPOSITORY_TARGET: ${repositoryTarget}`);
  }
  const repoMarkerLabel = repositoryTarget.toLowerCase();
  const drainTimeoutMs = Number(opts.drainTimeoutMs ?? 30_000);
  const gateTtlMs = Number(opts.gateTtlMs ?? 10 * 60_000);
  const verifyReadData = opts.verifyReadData !== false;
  const backupId = sanitizeBackupId(
    opts.backupId ??
      `bkp-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(4).toString('hex')}`
  );
  const ownerToken = crypto.randomBytes(24).toString('hex');
  const appReleaseVersion = opts.appReleaseVersion ?? process.env.APP_RELEASE_VERSION ?? null;
  const gitRevision = opts.gitRevision ?? process.env.GIT_REVISION ?? null;

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  let runCreated = false;
  let gateAcquired = false;
  let gateClosed = false;
  let pinsAcquired = false;
  let succeeded = false;
  const tmpStageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-bkp-${backupId}-`));
  const tmpVerifyRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-bkp-vrf-${backupId}-`));

  try {
    // 1. Exclusive BackupRun record (enforced by partial unique index backup_run_single_active_idx)
    try {
      await client.query(
        `INSERT INTO "backup_run" (
           "id", "backup_id", "status", "owner_token", "repository_target",
           "app_release_version", "git_revision", "started_at", "updated_at"
         ) VALUES ($1, $2, 'RUNNING', $3, $4::"BackupRepositoryTarget", $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [crypto.randomUUID(), backupId, ownerToken, repositoryTarget, appReleaseVersion, gitRevision]
      );
      runCreated = true;
    } catch (err) {
      if (err && err.code === '23505') {
        throw new Error('BACKUP_ALREADY_RUNNING: another coordinated backup run is already active');
      }
      throw err;
    }

    // 2. Acquire cross-process write gate
    const gateRes = await acquireGate(client, { backupId, ownerToken, ttlMs: gateTtlMs });
    if (!gateRes.acquired) {
      throw new Error('BACKUP_GATE_BUSY: maintenance write gate is already held');
    }
    gateAcquired = true;
    const writeGateOpenedAt = gateRes.openedAt;

    await client.query(
      `UPDATE "backup_run"
       SET "status" = 'DRAINING', "write_gate_opened_at" = $3, "updated_at" = CURRENT_TIMESTAMP
       WHERE "backup_id" = $1 AND "owner_token" = $2`,
      [backupId, ownerToken, writeGateOpenedAt]
    );

    // 3. Drain active write transactions, VALIDATING uploads, and RUNNING leased jobs
    await drainInFlight(client, { drainTimeoutMs });

    await client.query(
      `UPDATE "backup_run" SET "status" = 'SNAPSHOTTING', "updated_at" = CURRENT_TIMESTAMP
       WHERE "backup_id" = $1 AND "owner_token" = $2`,
      [backupId, ownerToken]
    );

    const snapshotConsistentAt = new Date();
    const dumpDir = path.join(tmpStageRoot, 'bundle');
    const filesStageDir = path.join(dumpDir, 'files');
    fs.mkdirSync(filesStageDir, { recursive: true });

    // Optional fault injection seam for controlled negative drills
    if (opts.faultInject === 'afterGate') {
      throw new Error('FAULT_INJECTED_AFTER_GATE: simulated failure while write gate held');
    }

    // 4. pg_dump custom format
    const dumpRes = runPgTool({
      tool: 'pg_dump',
      dbUrl: databaseUrl,
      args: ['-Fc', '--no-owner', '--no-privileges', '-f', '/stage/db.dump'],
      mounts: [{ hostPath: dumpDir, containerPath: '/stage', mode: 'rw' }],
    });
    if (dumpRes.status !== 0) {
      // Fallback when host pg_dump runs directly (no /stage mount)
      const hostDumpPath = path.join(dumpDir, 'db.dump');
      const retryHost = runPgTool({
        tool: 'pg_dump',
        dbUrl: databaseUrl,
        args: ['-Fc', '--no-owner', '--no-privileges', '-f', hostDumpPath],
      });
      if (retryHost.status !== 0) {
        throw new Error(`PG_DUMP_FAILED: ${retryHost.stderr || dumpRes.stderr || 'pg_dump exited non-zero'}`);
      }
    }
    const dumpPath = path.join(dumpDir, 'db.dump');
    const dumpStat = fs.statSync(dumpPath);
    if (dumpStat.size <= 0) {
      throw new Error('PG_DUMP_EMPTY: db.dump is empty');
    }
    const dumpSha256 = sha256File(dumpPath);

    // 5. Gather referenced immutable DocumentVersions, required keyIds, migration version, and counts
    const versionsRes = await client.query(
      `SELECT
         dv."id" AS "documentVersionId",
         dv."document_id" AS "documentId",
         dv."version_number" AS "versionNumber",
         dv."object_key" AS "objectKey",
         dv."size_bytes" AS "sizeBytes",
         dv."sha256" AS "sha256",
         dv."upload_status"::text AS "uploadStatus",
         dv."scan_status"::text AS "scanStatus",
         (d."current_version_id" IS NOT NULL) AS "isCurrentVersion"
       FROM "document_version" dv
       LEFT JOIN "document" d ON d."current_version_id" = dv."id"
       WHERE dv."upload_status" = 'READY' OR d."current_version_id" IS NOT NULL
       ORDER BY dv."document_id" ASC, dv."version_number" ASC, dv."id" ASC`
    );
    const keysRes = await client.query(
      `SELECT DISTINCT "keyId" AS "key_id" FROM "party_identity" ORDER BY "keyId" ASC`
    );
    const migrationsRes = await client.query(
      `SELECT "migration_name" FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL ORDER BY "migration_name" ASC`
    );
    const tableCounts = await queryTableCounts(client);

    const migrationNames = migrationsRes.rows.map((r) => r.migration_name);
    const requiredKeyIds = keysRes.rows.map((r) => r.key_id).filter(Boolean);

    const manifest = buildAndVerifyManifest({
      backupId,
      dbEntries: versionsRes.rows.map((r) => ({
        ...r,
        sizeBytes: Number(r.sizeBytes),
      })),
      storageReadyRoot: readyRoot,
      requiredKeyIds,
      meta: {
        snapshotConsistentAt: snapshotConsistentAt.toISOString(),
        appReleaseVersion,
        gitRevision,
        schemaMigrationCount: migrationNames.length,
        latestMigrationName: migrationNames.length > 0 ? migrationNames[migrationNames.length - 1] : null,
        tableCounts,
        dump: {
          file: 'db.dump',
          sizeBytes: dumpStat.size,
          sha256: dumpSha256,
        },
      },
    });

    const manifestPath = path.join(dumpDir, 'manifest.json');
    const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
    fs.writeFileSync(manifestPath, manifestJson, 'utf8');
    const manifestStat = fs.statSync(manifestPath);
    const manifestSha256 = sha256File(manifestPath);

    // 6. Pin required immutable versions BEFORE reopening writes
    if (manifest.files.length > 0) {
      const now = new Date();
      for (const f of manifest.files) {
        await client.query(
          `INSERT INTO "backup_file_pin" ("id", "backup_id", "document_version_id", "pinned_at", "released_at")
           VALUES ($1, $2, $3, $4, NULL)
           ON CONFLICT ("backup_id", "document_version_id") DO UPDATE SET
             "pinned_at" = EXCLUDED."pinned_at",
             "released_at" = NULL`,
          [crypto.randomUUID(), backupId, f.documentVersionId, now]
        );
      }
      pinsAcquired = true;
    }

    await client.query(
      `UPDATE "backup_run"
       SET "status" = 'PINNED',
           "snapshot_consistent_at" = $3,
           "schema_migration_count" = $4,
           "latest_migration_name" = $5,
           "dump_object_key" = 'db.dump',
           "dump_size_bytes" = $6,
           "dump_sha256" = $7,
           "manifest_object_key" = 'manifest.json',
           "manifest_size_bytes" = $8,
           "manifest_sha256" = $9,
           "document_version_count" = $10,
           "pinned_file_count" = $11,
           "pinned_total_bytes" = $12,
           "required_key_ids" = $13,
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "backup_id" = $1 AND "owner_token" = $2`,
      [
        backupId,
        ownerToken,
        snapshotConsistentAt,
        manifest.schemaMigrationCount,
        manifest.latestMigrationName,
        BigInt(dumpStat.size),
        dumpSha256,
        BigInt(manifestStat.size),
        manifestSha256,
        manifest.documentVersionCount,
        manifest.files.length,
        BigInt(manifest.totalBytes),
        manifest.requiredKeyIds,
      ]
    );

    // 7. Release write gate now that the protected set is pinned
    const releaseRes = await releaseGateFenced(client, { backupId, ownerToken });
    gateClosed = releaseRes.released;
    const measuredDowntimeMs = Math.max(0, releaseRes.closedAt.getTime() - writeGateOpenedAt.getTime());

    await client.query(
      `UPDATE "backup_run"
       SET "status" = 'UPLOADING',
           "write_gate_closed_at" = $3,
           "measured_downtime_ms" = $4,
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "backup_id" = $1 AND "owner_token" = $2`,
      [backupId, ownerToken, releaseRes.closedAt, measuredDowntimeMs]
    );

    // 8. Stage immutable files by manifest (no quarantine/tmp/unreferenced files)
    for (const file of manifest.files) {
      const srcPath = validateRegularFileNoSymlink(readyRoot, file.objectKey);
      const dstPath = path.join(filesStageDir, file.objectKey);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }

    if (opts.faultInject === 'duringCopy') {
      throw new Error('FAULT_INJECTED_DURING_COPY: simulated interrupted offsite copy');
    }

    // 9. Client-side encrypt & upload bundle with restic
    ensureLocalResticRepoInitialized({ repo: resticRepo, password: resticPassword, envExtra: opts.resticEnv });
    const bkpRes = runRestic({
      repo: resticRepo,
      password: resticPassword,
      envExtra: opts.resticEnv,
      mounts: [{ hostPath: dumpDir, containerPath: '/backup-bundle', mode: 'ro' }],
      args: [
        'backup',
        '--json',
        '--tag', `backup-id:${backupId}`,
        '--tag', `target:${repoMarkerLabel}`,
        '/backup-bundle',
      ],
    });
    if (bkpRes.status !== 0) {
      // Fallback for host restic (using actual path instead of /backup-bundle)
      const retryRestic = runRestic({
        repo: resticRepo,
        password: resticPassword,
        envExtra: opts.resticEnv,
        args: [
          'backup',
          '--json',
          '--tag', `backup-id:${backupId}`,
          '--tag', `target:${repoMarkerLabel}`,
          dumpDir,
        ],
      });
      if (retryRestic.status !== 0) {
        throw new Error(`RESTIC_BACKUP_FAILED: ${retryRestic.stderr || bkpRes.stderr || 'restic backup failed'}`);
      }
      Object.assign(bkpRes, retryRestic);
    }

    let snapshotId = null;
    for (const line of String(bkpRes.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.message_type === 'summary' && parsed.snapshot_id) {
          snapshotId = String(parsed.snapshot_id);
        }
      } catch {
        // ignore non-json lines
      }
    }
    if (!snapshotId) {
      const snaps = runRestic({ repo: resticRepo, password: resticPassword, envExtra: opts.resticEnv, args: ['snapshots', '--tag', `backup-id:${backupId}`, '--json'] });
      if (snaps.status === 0) {
        const arr = JSON.parse(snaps.stdout || '[]');
        snapshotId = arr[arr.length - 1]?.id ?? arr[arr.length - 1]?.short_id ?? null;
      }
    }
    if (!snapshotId) {
      throw new Error('RESTIC_SNAPSHOT_MISSING: could not determine restic snapshot ID');
    }

    await client.query(
      `UPDATE "backup_run"
       SET "status" = 'VERIFYING', "restic_snapshot_id" = $3, "updated_at" = CURRENT_TIMESTAMP
       WHERE "backup_id" = $1 AND "owner_token" = $2`,
      [backupId, ownerToken, snapshotId]
    );

    // 10. Verify repository integrity (including --read-data) and clean readback of dump/manifest/every file
    const checkArgs = verifyReadData ? ['check', '--read-data'] : ['check'];
    const checkRes = runRestic({ repo: resticRepo, password: resticPassword, envExtra: opts.resticEnv, args: checkArgs });
    if (checkRes.status !== 0) {
      throw new Error(`RESTIC_CHECK_FAILED: ${checkRes.stderr || checkRes.stdout}`);
    }

    const restoreVerifyRes = runRestic({
      repo: resticRepo,
      password: resticPassword,
      envExtra: opts.resticEnv,
      mounts: [{ hostPath: tmpVerifyRoot, containerPath: '/verify', mode: 'rw' }],
      args: ['restore', snapshotId, '--target', '/verify'],
    });
    if (restoreVerifyRes.status !== 0) {
      const retryVerifyRestore = runRestic({
        repo: resticRepo,
        password: resticPassword,
        envExtra: opts.resticEnv,
        args: ['restore', snapshotId, '--target', tmpVerifyRoot],
      });
      if (retryVerifyRestore.status !== 0) {
        throw new Error(`RESTIC_VERIFY_RESTORE_FAILED: ${retryVerifyRestore.stderr || restoreVerifyRes.stderr}`);
      }
    }

    const restoredBundleDir = fs.existsSync(path.join(tmpVerifyRoot, 'backup-bundle', 'manifest.json'))
      ? path.join(tmpVerifyRoot, 'backup-bundle')
      : path.join(tmpVerifyRoot, ...dumpDir.replace(/^[A-Za-z]:/, '').split(path.sep).filter(Boolean));
    if (!fs.existsSync(path.join(restoredBundleDir, 'manifest.json'))) {
      throw new Error('BACKUP_VERIFY_MISSING_MANIFEST: restored snapshot missing manifest.json');
    }
    const readbackManifest = JSON.parse(fs.readFileSync(path.join(restoredBundleDir, 'manifest.json'), 'utf8'));
    const readbackDumpSha = sha256File(path.join(restoredBundleDir, 'db.dump'));
    if (readbackDumpSha !== dumpSha256) {
      throw new Error('BACKUP_VERIFY_DUMP_MISMATCH: db.dump SHA-256 mismatch on readback');
    }
    verifyManifestFilesOnDisk(readbackManifest, path.join(restoredBundleDir, 'files'));

    // 11. Mark SUCCEEDED, release pins, publish healthy marker
    const verifiedAt = new Date();
    if (pinsAcquired) {
      await client.query(
        `UPDATE "backup_file_pin" SET "released_at" = $2 WHERE "backup_id" = $1 AND "released_at" IS NULL`,
        [backupId, verifiedAt]
      );
    }

    await client.query(
      `UPDATE "backup_run"
       SET "status" = 'SUCCEEDED',
           "verified_at" = $3,
           "verified_read_data" = $4,
           "pins_released_at" = $3,
           "completed_at" = $3,
           "error_code" = NULL,
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "backup_id" = $1 AND "owner_token" = $2`,
      [backupId, ownerToken, verifiedAt, verifyReadData]
    );

    if (markerPath) {
      writeBackupStatusMarkerAtomic({
        markerPath,
        lastAttemptStatus: 'SUCCESS',
        lastAttemptAt: verifiedAt.toISOString(),
        lastHealthyBackupAt: snapshotConsistentAt.toISOString(),
        backupId,
        repository: repoMarkerLabel,
      });
    }

    succeeded = true;
    return {
      ok: true,
      backupId,
      resticSnapshotId: snapshotId,
      repositoryTarget,
      snapshotConsistentAt: snapshotConsistentAt.toISOString(),
      verifiedAt: verifiedAt.toISOString(),
      verifiedReadData: verifyReadData,
      measuredDowntimeMs,
      dumpSizeBytes: dumpStat.size,
      dumpSha256,
      manifestSha256,
      documentVersionCount: manifest.documentVersionCount,
      pinnedFileCount: manifest.files.length,
      pinnedTotalBytes: manifest.totalBytes,
      requiredKeyIds: manifest.requiredKeyIds,
      schemaMigrationCount: manifest.schemaMigrationCount,
      latestMigrationName: manifest.latestMigrationName,
      tableCounts,
    };
  } catch (err) {
    const errorCode = sanitizeErrorCode(deriveErrorCode(err));
    if (gateAcquired && !gateClosed) {
      try {
        await releaseGateFenced(client, { backupId, ownerToken });
        gateClosed = true;
      } catch {
        // TTL expiry + reconcile-backups remain the safety net
      }
    }
    if (runCreated && !succeeded) {
      try {
        await client.query(
          `UPDATE "backup_run"
           SET "status" = 'FAILED',
               "error_code" = $3,
               "completed_at" = CURRENT_TIMESTAMP,
               "write_gate_closed_at" = COALESCE("write_gate_closed_at", CURRENT_TIMESTAMP),
               "updated_at" = CURRENT_TIMESTAMP
           WHERE "backup_id" = $1 AND "owner_token" = $2`,
          [backupId, ownerToken, errorCode]
        );
      } catch {
        // preserve original error
      }
    }
    if (markerPath && !succeeded) {
      try {
        writeBackupStatusMarkerAtomic({
          markerPath,
          lastAttemptStatus: 'FAILED',
          lastAttemptAt: new Date().toISOString(),
          backupId,
          repository: repoMarkerLabel,
          errorCode,
        });
      } catch {
        // preserve original error
      }
    }
    throw err;
  } finally {
    await client.end().catch(() => {});
    fs.rmSync(tmpStageRoot, { recursive: true, force: true });
    fs.rmSync(tmpVerifyRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  runCoordinatedBackup({
    databaseUrl: flags['database-url'] ?? process.env.DATABASE_URL,
    storageRoot: flags['storage-root'] ?? process.env.DOCUMENTS_STORAGE_ROOT,
    resticRepo: flags['restic-repo'] ?? process.env.RESTIC_REPOSITORY,
    resticPassword: flags['restic-password'] ?? process.env.RESTIC_PASSWORD,
    markerPath: flags['marker-path'] ?? process.env.BACKUP_STATUS_MARKER_PATH,
    repositoryTarget: flags.target ?? process.env.BACKUP_REPOSITORY_TARGET ?? 'LOCAL',
    drainTimeoutMs: flags['drain-timeout-ms'] ? Number(flags['drain-timeout-ms']) : undefined,
    verifyReadData: flags['skip-read-data'] !== true,
  })
    .then((result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
