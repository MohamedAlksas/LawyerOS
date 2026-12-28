#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  assertBundleRootEntries,
  assertNoSecretCliFlags,
  BACKUP_GATE_LOCK_KEY,
  BACKUP_GATE_LOCK_NS,
  BACKUP_RUN_LOCK_NS,
  buildAndVerifyManifest,
  collectCredentialSecrets,
  createRedactedError,
  ensureLocalResticRepoInitializedAsync,
  parseCliFlags,
  readBuildReleaseIdentity,
  readSecretEnvOrFile,
  redactErrorForOutput,
  redactSecretsInText,
  REQUIRED_MANIFEST_TABLES,
  resolveBackupSetIdentity,
  resolveContainedFile,
  resolveEffectiveRestoreMode,
  runPgToolAsync,
  runResticAsync,
  sanitizeBackupId,
  sanitizeErrorCode,
  sha256FileAsync,
  validateManifestObject,
  validateRegularFileNoSymlink,
  validateReleaseIdentity,
  verifyManifestFilesOnDisk,
  writeBackupStatusMarkerAtomic,
} from './backup-lib.mjs';

const { Client } = pg;
const ACTIVE_STATUSES = ['RUNNING', 'DRAINING', 'SNAPSHOTTING', 'PINNED', 'UPLOADING', 'VERIFYING'];
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function resolveGateLockTimeoutMs(rawOption, gateTtlMs) {
  if (rawOption !== undefined) {
    if (typeof rawOption === 'boolean' || rawOption === null) {
      throw new Error(
        'INVALID_GATE_LOCK_TIMEOUT_MS: gateLockTimeoutMs must be a finite integer between 100 and 60000'
      );
    }
    if (typeof rawOption === 'string' && !/^\s*[0-9]+\s*$/.test(rawOption)) {
      throw new Error(
        'INVALID_GATE_LOCK_TIMEOUT_MS: gateLockTimeoutMs must be a finite integer between 100 and 60000'
      );
    }
    const num = Number(rawOption);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 100 || num > 60_000) {
      throw new Error(
        'INVALID_GATE_LOCK_TIMEOUT_MS: gateLockTimeoutMs must be a finite integer between 100 and 60000'
      );
    }
    return num;
  }
  return Math.min(10_000, Math.max(1_000, Math.floor(gateTtlMs)));
}

function mapGateLockError(err, lockTimeoutMs) {
  if (err && typeof err === 'object' && err.code === '55P03') {
    return new Error(
      `BACKUP_GATE_LOCK_TIMEOUT: timed out acquiring exclusive gate advisory lock after ${lockTimeoutMs}ms`
    );
  }
  return err;
}

function resolveBackupReleaseIdentity(opts) {
  if (opts.appReleaseVersion !== undefined || opts.gitRevision !== undefined) {
    return validateReleaseIdentity({
      appReleaseVersion: opts.appReleaseVersion,
      gitRevision: opts.gitRevision,
      nextBuildId: opts.nextBuildId,
      buildArtifactSha256: opts.buildArtifactSha256,
    });
  }
  const appDir = opts.appDir ? path.resolve(opts.appDir) : REPO_ROOT;
  const identityJsonPath = path.join(appDir, '.next', 'release-identity.json');
  let identityFileExists = false;
  try {
    fs.lstatSync(identityJsonPath);
    identityFileExists = true;
  } catch (err) {
    if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
      throw err;
    }
  }
  if (identityFileExists) {
    return readBuildReleaseIdentity(appDir);
  }
  return validateReleaseIdentity({
    appReleaseVersion: process.env.APP_RELEASE_VERSION,
    gitRevision: process.env.GIT_REVISION,
    nextBuildId: opts.nextBuildId ?? process.env.NEXT_BUILD_ID,
    buildArtifactSha256: opts.buildArtifactSha256 ?? process.env.BUILD_ARTIFACT_SHA256,
  });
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
  const counts = {};
  for (const t of REQUIRED_MANIFEST_TABLES) {
    const res = await client.query(`SELECT COUNT(*)::bigint AS cnt FROM "${t}"`);
    counts[t] = Number(res.rows[0]?.cnt ?? 0);
  }
  return counts;
}

async function acquireGate(client, { backupId, ownerToken, ttlMs, lockTimeoutMs = 5_000 }) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [BACKUP_GATE_LOCK_NS, BACKUP_GATE_LOCK_KEY]);
    const res = await client.query(
      `INSERT INTO "system_maintenance_gate" (
         "id", "active", "reason_code", "owner_backup_id", "owner_token", "locked_at", "expires_at", "updated_at"
       ) VALUES (
         'backup-write-gate',
         true,
         'BACKUP_WINDOW',
         $1,
         $2,
         clock_timestamp(),
         clock_timestamp() + ($3::double precision * interval '1 millisecond'),
         clock_timestamp()
       )
       ON CONFLICT ("id") DO UPDATE SET
         "active" = true,
         "reason_code" = EXCLUDED."reason_code",
         "owner_backup_id" = EXCLUDED."owner_backup_id",
         "owner_token" = EXCLUDED."owner_token",
         "locked_at" = clock_timestamp(),
         "expires_at" = clock_timestamp() + ($3::double precision * interval '1 millisecond'),
         "updated_at" = clock_timestamp()
       WHERE "system_maintenance_gate"."active" = false
         OR ("system_maintenance_gate"."expires_at" IS NOT NULL AND "system_maintenance_gate"."expires_at" <= clock_timestamp())
         OR ("system_maintenance_gate"."owner_backup_id" = $1 AND "system_maintenance_gate"."owner_token" = $2)
       RETURNING "active", "locked_at"`,
      [backupId, ownerToken, ttlMs]
    );
    await client.query('COMMIT');
    if (res.rowCount === 1) {
      const openedAt = res.rows[0]?.locked_at instanceof Date ? res.rows[0].locked_at : new Date();
      return { acquired: true, openedAt };
    }
    return { acquired: false, openedAt: null };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw mapGateLockError(err, lockTimeoutMs);
  }
}

async function releaseGateFenced(client, { backupId, ownerToken, lockTimeoutMs = 5_000 }) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [BACKUP_GATE_LOCK_NS, BACKUP_GATE_LOCK_KEY]);
    const res = await client.query(
      `UPDATE "system_maintenance_gate"
       SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
           "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = clock_timestamp()
       WHERE "id" = 'backup-write-gate'
         AND "owner_backup_id" = $1
         AND "owner_token" = $2
       RETURNING "updated_at"`,
      [backupId, ownerToken]
    );
    await client.query('COMMIT');
    const closedAt = res.rows[0]?.updated_at instanceof Date ? res.rows[0].updated_at : new Date();
    return { released: res.rowCount === 1, closedAt };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw mapGateLockError(err, lockTimeoutMs);
  }
}

async function assertGateStillOwned(client, { backupId, ownerToken, ownershipLostError }) {
  if (ownershipLostError) throw ownershipLostError;
  const res = await client.query(
    `SELECT "id" FROM "system_maintenance_gate"
     WHERE "id" = 'backup-write-gate'
       AND "active" = true
       AND "owner_backup_id" = $1
       AND "owner_token" = $2
       AND "expires_at" > clock_timestamp()`,
    [backupId, ownerToken]
  );
  if (res.rowCount !== 1) {
    throw new Error('BACKUP_GATE_OWNERSHIP_LOST: maintenance write gate expired or ownership changed');
  }
}

function assertRowUpdated(res, message = 'BACKUP_OWNERSHIP_LOST: backup run is no longer owned or active') {
  if (res.rowCount !== 1) {
    throw new Error(message);
  }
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
  if (resolveEffectiveRestoreMode().effective) {
    throw new Error('RESTORE_MODE_ACTIVE: backups are blocked while RESTORE_MODE is enabled');
  }
  const databaseUrl = opts.databaseUrl;
  const storageRoot = path.resolve(opts.storageRoot);
  const readyRoot = fs.existsSync(path.join(storageRoot, 'ready'))
    ? path.join(storageRoot, 'ready')
    : storageRoot;
  const resticRepo = opts.resticRepo;
  const resticPassword = opts.resticPassword;
  const secretValues = collectCredentialSecrets([
    databaseUrl,
    resticPassword,
    opts.resticEnv?.AWS_SECRET_ACCESS_KEY,
    opts.resticEnv?.AWS_SESSION_TOKEN,
    process.env.AWS_SECRET_ACCESS_KEY,
    process.env.AWS_SESSION_TOKEN,
  ]);
  const markerPath = opts.markerPath ? path.resolve(opts.markerPath) : null;
  const repositoryTarget = String(opts.repositoryTarget ?? 'LOCAL').toUpperCase();
  if (!['R2', 'USB', 'LOCAL'].includes(repositoryTarget)) {
    throw new Error(`INVALID_REPOSITORY_TARGET: ${repositoryTarget}`);
  }
  const repoMarkerLabel = repositoryTarget.toLowerCase();
  const drainTimeoutMs = Number(opts.drainTimeoutMs ?? 30_000);
  const rawGateTtlMs = Number(opts.gateTtlMs ?? 10 * 60_000);
  if (!Number.isFinite(rawGateTtlMs) || rawGateTtlMs <= 0) {
    throw new Error('INVALID_GATE_TTL_MS: gateTtlMs must be a positive finite number');
  }
  const gateTtlMs = Math.max(1, rawGateTtlMs);
  const gateLockTimeoutMs = resolveGateLockTimeoutMs(opts.gateLockTimeoutMs, gateTtlMs);
  const verifyReadData = opts.verifyReadData !== false;
  const identity = resolveBackupSetIdentity({
    officeId: opts.officeId,
    environment: opts.environment,
    setName: opts.setName,
    hostId: opts.backupHostId,
    backupSetId: opts.backupSetId,
  });
  const backupId = sanitizeBackupId(
    opts.backupId ??
      `bkp-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(4).toString('hex')}`
  );
  const ownerToken = crypto.randomBytes(24).toString('hex');
  // Resolve & strictly validate release identity BEFORE acquiring locks or touching DB
  const releaseIdentity = resolveBackupReleaseIdentity(opts);
  const { appReleaseVersion, gitRevision, nextBuildId, buildArtifactSha256 } = releaseIdentity;
  const canRenewGate = opts.disableGateRenewal !== true && gateTtlMs >= 500;
  const heartbeatIntervalMs = Math.max(
    50,
    Number(
      opts.heartbeatIntervalMs ??
        (canRenewGate ? Math.min(5_000, Math.max(100, Math.floor(gateTtlMs / 3))) : 5_000)
    )
  );

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  let heartbeatClient = null;
  let snapshotClient = null;
  const abortController = new AbortController();

  let advisoryLockAcquired = false;
  let runCreated = false;
  let gateAcquired = false;
  let gateRenewalEnabled = false;
  let gateReleasing = false;
  let gateClosed = false;
  let pinsAcquired = false;
  let succeeded = false;
  let ownershipLostError = null;
  let heartbeatStopped = false;
  let heartbeatTimer = null;
  let inFlightHeartbeat = null;
  let consecutiveHeartbeatErrors = 0;
  const MAX_CONSECUTIVE_HEARTBEAT_ERRORS = 3;
  const tmpStageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-bkp-${backupId}-`));
  const tmpVerifyRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-bkp-vrf-${backupId}-`));

  const triggerOwnershipLoss = (err) => {
    if (!ownershipLostError) {
      ownershipLostError = err;
      abortController.abort(err);
    }
  };

  const runHeartbeatTick = async () => {
    if (heartbeatStopped || ownershipLostError) return;
    try {
      if (!heartbeatClient) {
        throw new Error('HEARTBEAT_CLIENT_DISCONNECTED');
      }
      if (!gateClosed && gateRenewalEnabled && !gateReleasing && canRenewGate) {
        const renewRes = await heartbeatClient.query(
          `UPDATE "system_maintenance_gate"
           SET "expires_at" = clock_timestamp() + ($3::double precision * interval '1 millisecond'),
               "updated_at" = clock_timestamp()
           WHERE "id" = 'backup-write-gate'
             AND "active" = true
             AND "owner_backup_id" = $1
             AND "owner_token" = $2
             AND "expires_at" IS NOT NULL
             AND "expires_at" > clock_timestamp()
           RETURNING "id"`,
          [backupId, ownerToken, gateTtlMs]
        );
        if (gateClosed || !gateRenewalEnabled || gateReleasing) return;
        if (renewRes.rowCount !== 1) {
          triggerOwnershipLoss(
            new Error('BACKUP_GATE_OWNERSHIP_LOST: maintenance write gate expired or ownership changed during renewal')
          );
          return;
        }
      }
      if (runCreated && !succeeded) {
        const hbRes = await heartbeatClient.query(
          `UPDATE "backup_run"
           SET "updated_at" = clock_timestamp()
           WHERE "backup_id" = $1
             AND "owner_token" = $2
             AND "status"::text = ANY($3::text[])
           RETURNING "id"`,
          [backupId, ownerToken, ACTIVE_STATUSES]
        );
        if (hbRes.rowCount !== 1) {
          triggerOwnershipLoss(
            new Error('BACKUP_OWNERSHIP_LOST: backup run is no longer owned or active during heartbeat')
          );
          return;
        }
      }
      consecutiveHeartbeatErrors = 0;
    } catch {
      consecutiveHeartbeatErrors += 1;
      if (consecutiveHeartbeatErrors >= MAX_CONSECUTIVE_HEARTBEAT_ERRORS) {
        triggerOwnershipLoss(
          new Error(
            `BACKUP_HEARTBEAT_FAILED: heartbeat lost connectivity to PostgreSQL after ${consecutiveHeartbeatErrors} consecutive failures`
          )
        );
        return;
      }
      if (!heartbeatStopped) {
        const oldClient = heartbeatClient;
        heartbeatClient = null;
        await oldClient?.end().catch(() => {});
        try {
          const replacement = new Client({ connectionString: databaseUrl });
          await replacement.connect();
          if (heartbeatStopped) {
            await replacement.end().catch(() => {});
          } else {
            heartbeatClient = replacement;
          }
        } catch {
          // Next tick will increment failure count again and trigger loss at threshold
        }
      }
    }
  };

  const startHeartbeat = async () => {
    heartbeatClient = new Client({ connectionString: databaseUrl });
    await heartbeatClient.connect();
    heartbeatTimer = setInterval(() => {
      if (inFlightHeartbeat || heartbeatStopped || ownershipLostError) return;
      inFlightHeartbeat = runHeartbeatTick().finally(() => {
        inFlightHeartbeat = null;
      });
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  };

  const stopHeartbeat = async () => {
    heartbeatStopped = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (inFlightHeartbeat) {
      await inFlightHeartbeat.catch(() => {});
      inFlightHeartbeat = null;
    }
    if (heartbeatClient) {
      const hc = heartbeatClient;
      heartbeatClient = null;
      await hc.end().catch(() => {});
    }
  };

  const checkOwned = () => {
    if (ownershipLostError) throw ownershipLostError;
  };

  try {
    // 0. Acquire session-level PostgreSQL advisory lock proving live coordinator ownership
    const lockRes = await client.query(
      `SELECT pg_try_advisory_lock($1, hashtext($2)) AS acquired`,
      [BACKUP_RUN_LOCK_NS, backupId]
    );
    if (lockRes.rows[0]?.acquired !== true) {
      throw new Error('BACKUP_ALREADY_RUNNING: advisory lock for backup run is already held');
    }
    advisoryLockAcquired = true;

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

    await startHeartbeat();

    // 2. Acquire cross-process write gate (serialized by advisory xact lock)
    const gateRes = await acquireGate(client, {
      backupId,
      ownerToken,
      ttlMs: gateTtlMs,
      lockTimeoutMs: gateLockTimeoutMs,
    });
    if (!gateRes.acquired) {
      throw new Error('BACKUP_GATE_BUSY: maintenance write gate is already held');
    }
    gateAcquired = true;
    gateRenewalEnabled = true;
    const writeGateOpenedAt = gateRes.openedAt;

    assertRowUpdated(
      await client.query(
        `UPDATE "backup_run"
         SET "status" = 'DRAINING', "write_gate_opened_at" = $3, "updated_at" = CURRENT_TIMESTAMP
         WHERE "backup_id" = $1 AND "owner_token" = $2 AND "status" = 'RUNNING'
         RETURNING "id"`,
        [backupId, ownerToken, writeGateOpenedAt]
      )
    );

    // 3. Drain active write transactions, VALIDATING uploads, and RUNNING leased jobs
    await drainInFlight(client, { drainTimeoutMs });
    await assertGateStillOwned(client, { backupId, ownerToken, ownershipLostError });

    assertRowUpdated(
      await client.query(
        `UPDATE "backup_run" SET "status" = 'SNAPSHOTTING', "updated_at" = CURRENT_TIMESTAMP
         WHERE "backup_id" = $1 AND "owner_token" = $2 AND "status" = 'DRAINING'
         RETURNING "id"`,
        [backupId, ownerToken]
      )
    );

    const dumpDir = path.join(tmpStageRoot, 'bundle');
    const filesStageDir = path.join(dumpDir, 'files');
    fs.mkdirSync(filesStageDir, { recursive: true });

    // Optional fault injection seam for controlled negative drills
    if (opts.faultInject === 'afterGate') {
      throw new Error('FAULT_INJECTED_AFTER_GATE: simulated failure while write gate held');
    }

    // 4. Shared consistent MVCC snapshot (pg_export_snapshot + pg_dump --snapshot=<id> + metadata queries)
    let snapshotConsistentAt;
    let dumpStat;
    let dumpSha256;
    let versionsRes;
    let keysRes;
    let migrationsRes;
    let tableCounts;
    const hostDumpPath = path.join(dumpDir, 'db.dump');

    snapshotClient = new Client({ connectionString: databaseUrl });
    await snapshotClient.connect();
    try {
      await snapshotClient.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snapRes = await snapshotClient.query(
        `SELECT pg_export_snapshot() AS snap_id, CURRENT_TIMESTAMP AS snap_ts`
      );
      const snapId = snapRes.rows[0]?.snap_id;
      if (!snapId || typeof snapId !== 'string') {
        throw new Error('PG_SNAPSHOT_EXPORT_FAILED: failed to export PostgreSQL snapshot');
      }
      snapshotConsistentAt = snapRes.rows[0]?.snap_ts instanceof Date ? snapRes.rows[0].snap_ts : new Date();

      const dumpRes = await runPgToolAsync({
        tool: 'pg_dump',
        dbUrl: databaseUrl,
        args: [`--snapshot=${snapId}`, '-Fc', '--no-owner', '--no-privileges', '-f', '/stage/db.dump'],
        hostArgs: [`--snapshot=${snapId}`, '-Fc', '--no-owner', '--no-privileges', '-f', hostDumpPath],
        mounts: [{ hostPath: dumpDir, containerPath: '/stage', mode: 'rw' }],
        signal: abortController.signal,
      });
      checkOwned();
      if (dumpRes.status !== 0) {
        throw new Error(
          `PG_DUMP_FAILED: ${redactSecretsInText(dumpRes.stderr || dumpRes.stdout || 'pg_dump exited non-zero', secretValues)}`
        );
      }

      if (typeof opts.onStage === 'function') {
        await opts.onStage('afterDumpBeforeManifest', { backupId, ownerToken, snapId, client });
      }
      checkOwned();

      // 5. Gather referenced immutable DocumentVersions, required keyIds, migration version, and counts from the SAME snapshot
      versionsRes = await snapshotClient.query(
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
      keysRes = await snapshotClient.query(
        `SELECT DISTINCT "keyId" AS "key_id" FROM "party_identity" ORDER BY "keyId" ASC`
      );
      migrationsRes = await snapshotClient.query(
        `SELECT "migration_name" FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL ORDER BY "migration_name" ASC`
      );
      tableCounts = await queryTableCounts(snapshotClient);
      await snapshotClient.query('COMMIT');
    } catch (err) {
      await snapshotClient.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      const sc = snapshotClient;
      snapshotClient = null;
      await sc.end().catch(() => {});
    }

    await assertGateStillOwned(client, { backupId, ownerToken, ownershipLostError });
    dumpStat = fs.statSync(hostDumpPath);
    if (dumpStat.size <= 0) {
      throw new Error('PG_DUMP_EMPTY: db.dump is empty');
    }
    dumpSha256 = await sha256FileAsync(hostDumpPath, abortController.signal);
    checkOwned();
    await assertGateStillOwned(client, { backupId, ownerToken, ownershipLostError });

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
        backupSetId: identity.backupSetId,
        backupHostId: identity.hostId,
        snapshotConsistentAt: snapshotConsistentAt.toISOString(),
        appReleaseVersion,
        gitRevision,
        ...(nextBuildId ? { nextBuildId } : {}),
        ...(buildArtifactSha256 ? { buildArtifactSha256 } : {}),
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
    validateManifestObject(manifest);

    const manifestPath = path.join(dumpDir, 'manifest.json');
    const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
    fs.writeFileSync(manifestPath, manifestJson, 'utf8');
    const manifestStat = fs.statSync(manifestPath);
    const manifestSha256 = await sha256FileAsync(manifestPath, abortController.signal);
    checkOwned();

    // 6 & 7. Atomically serialize with gate advisory lock, verify live unexpired gate, pin ALL required versions, transition -> PINNED, and release gate
    let releaseClosedAt;
    gateReleasing = true;
    if (inFlightHeartbeat) {
      await inFlightHeartbeat.catch(() => {});
    }
    checkOwned();
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL lock_timeout = '${gateLockTimeoutMs}ms'`);
      // Strict lock order: advisory lock -> system_maintenance_gate -> backup_file_pin -> backup_run
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [BACKUP_GATE_LOCK_NS, BACKUP_GATE_LOCK_KEY]);

      const gateLockRes = await client.query(
        `SELECT "id" FROM "system_maintenance_gate"
         WHERE "id" = 'backup-write-gate'
           AND "active" = true
           AND "owner_backup_id" = $1
           AND "owner_token" = $2
           AND "expires_at" > clock_timestamp()
         FOR UPDATE`,
        [backupId, ownerToken]
      );
      if (gateLockRes.rowCount !== 1) {
        throw new Error('BACKUP_GATE_OWNERSHIP_LOST: maintenance write gate expired or ownership lost before pin commit');
      }

      if (manifest.files.length > 0) {
        for (const f of manifest.files) {
          await client.query(
            `INSERT INTO "backup_file_pin" ("id", "backup_id", "document_version_id", "pinned_at", "released_at")
             VALUES ($1, $2, $3, clock_timestamp(), NULL)
             ON CONFLICT ("backup_id", "document_version_id") DO UPDATE SET
               "pinned_at" = EXCLUDED."pinned_at",
               "released_at" = NULL`,
            [crypto.randomUUID(), backupId, f.documentVersionId]
          );
        }
      }

      const pinCountRes = await client.query(
        `SELECT COUNT(*)::bigint AS cnt FROM "backup_file_pin" WHERE "backup_id" = $1 AND "released_at" IS NULL`,
        [backupId]
      );
      if (Number(pinCountRes.rows[0]?.cnt ?? 0) !== manifest.files.length) {
        throw new Error('PIN_VERIFICATION_FAILED: active backup_file_pin count does not match manifest files');
      }

      assertRowUpdated(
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
               "updated_at" = clock_timestamp()
           WHERE "backup_id" = $1 AND "owner_token" = $2 AND "status" = 'SNAPSHOTTING'
           RETURNING "id"`,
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
        )
      );

      const relRes = await client.query(
        `UPDATE "system_maintenance_gate"
         SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
             "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = clock_timestamp()
         WHERE "id" = 'backup-write-gate'
           AND "active" = true
           AND "owner_backup_id" = $1
           AND "owner_token" = $2
           AND "expires_at" > clock_timestamp()
         RETURNING "updated_at"`,
        [backupId, ownerToken]
      );
      if (relRes.rowCount !== 1) {
        throw new Error('BACKUP_GATE_OWNERSHIP_LOST: gate could not be conditionally released during pin commit');
      }
      releaseClosedAt = relRes.rows[0]?.updated_at instanceof Date ? relRes.rows[0].updated_at : new Date();
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      gateRenewalEnabled = false;
      throw mapGateLockError(err, gateLockTimeoutMs);
    }

    pinsAcquired = manifest.files.length > 0;
    gateRenewalEnabled = false;
    gateClosed = true;
    const postCommitRes = await client.query(`SELECT clock_timestamp() AS closed_at`);
    const postCommitAt =
      postCommitRes.rows[0]?.closed_at instanceof Date ? postCommitRes.rows[0].closed_at : releaseClosedAt;
    const effectiveClosedAt =
      postCommitAt.getTime() > releaseClosedAt.getTime() ? postCommitAt : releaseClosedAt;
    const measuredDowntimeMs = Math.max(0, effectiveClosedAt.getTime() - writeGateOpenedAt.getTime());

    assertRowUpdated(
      await client.query(
        `UPDATE "backup_run"
         SET "status" = 'UPLOADING',
             "write_gate_closed_at" = $3,
             "measured_downtime_ms" = $4,
             "updated_at" = clock_timestamp()
         WHERE "backup_id" = $1 AND "owner_token" = $2 AND "status" = 'PINNED'
         RETURNING "id"`,
        [backupId, ownerToken, effectiveClosedAt, measuredDowntimeMs]
      )
    );

    // 8. Stage immutable files by manifest (no quarantine/tmp/unreferenced files)
    for (const file of manifest.files) {
      const srcPath = validateRegularFileNoSymlink(readyRoot, file.objectKey);
      const dstPath = resolveContainedFile(filesStageDir, file.objectKey, 'stageFile');
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }

    if (opts.faultInject === 'duringCopy') {
      throw new Error('FAULT_INJECTED_DURING_COPY: simulated interrupted offsite copy');
    }

    if (typeof opts.onStage === 'function') {
      await opts.onStage('duringUpload', { backupId, ownerToken, abortSignal: abortController.signal });
    }
    checkOwned();

    // 9. Client-side encrypt & upload bundle with restic
    await ensureLocalResticRepoInitializedAsync({
      repo: resticRepo,
      password: resticPassword,
      envExtra: opts.resticEnv,
      signal: abortController.signal,
    });
    checkOwned();
    const bkpRes = await runResticAsync({
      repo: resticRepo,
      password: resticPassword,
      envExtra: opts.resticEnv,
      mounts: [{ hostPath: dumpDir, containerPath: '/backup-bundle', mode: 'ro' }],
      args: [
        'backup',
        '--json',
        '--host', identity.hostId,
        '--tag', identity.backupSetTag,
        '--tag', `backup-id:${backupId}`,
        '--tag', `target:${repoMarkerLabel}`,
        '/backup-bundle',
      ],
      hostArgs: [
        'backup',
        '--json',
        '--host', identity.hostId,
        '--tag', identity.backupSetTag,
        '--tag', `backup-id:${backupId}`,
        '--tag', `target:${repoMarkerLabel}`,
        dumpDir,
      ],
      signal: abortController.signal,
    });
    checkOwned();
    if (bkpRes.status !== 0) {
      throw new Error(
        `RESTIC_BACKUP_FAILED: ${redactSecretsInText(bkpRes.stderr || bkpRes.stdout || 'restic backup failed', secretValues)}`
      );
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
      const snaps = await runResticAsync({
        repo: resticRepo,
        password: resticPassword,
        envExtra: opts.resticEnv,
        args: [
          'snapshots',
          '--host', identity.hostId,
          '--tag', `${identity.backupSetTag},backup-id:${backupId}`,
          '--json',
        ],
        signal: abortController.signal,
      });
      checkOwned();
      if (snaps.status === 0) {
        const arr = JSON.parse(snaps.stdout || '[]');
        snapshotId = arr[arr.length - 1]?.id ?? arr[arr.length - 1]?.short_id ?? null;
      }
    }
    if (!snapshotId) {
      throw new Error('RESTIC_SNAPSHOT_MISSING: could not determine restic snapshot ID');
    }

    assertRowUpdated(
      await client.query(
        `UPDATE "backup_run"
         SET "status" = 'VERIFYING', "restic_snapshot_id" = $3, "updated_at" = CURRENT_TIMESTAMP
         WHERE "backup_id" = $1 AND "owner_token" = $2 AND "status" = 'UPLOADING'
         RETURNING "id"`,
        [backupId, ownerToken, snapshotId]
      )
    );

    if (typeof opts.onStage === 'function') {
      await opts.onStage('duringVerify', { backupId, ownerToken, abortSignal: abortController.signal });
    }
    checkOwned();

    // 10. Verify repository integrity (including --read-data) and clean readback of dump/manifest/every file
    const checkArgs = verifyReadData ? ['check', '--read-data'] : ['check'];
    const checkRes = await runResticAsync({
      repo: resticRepo,
      password: resticPassword,
      envExtra: opts.resticEnv,
      args: checkArgs,
      signal: abortController.signal,
    });
    checkOwned();
    if (checkRes.status !== 0) {
      throw new Error(`RESTIC_CHECK_FAILED: ${redactSecretsInText(checkRes.stderr || checkRes.stdout, secretValues)}`);
    }

    const restoreVerifyRes = await runResticAsync({
      repo: resticRepo,
      password: resticPassword,
      envExtra: opts.resticEnv,
      mounts: [{ hostPath: tmpVerifyRoot, containerPath: '/verify', mode: 'rw' }],
      args: ['restore', snapshotId, '--target', '/verify'],
      hostArgs: ['restore', snapshotId, '--target', tmpVerifyRoot],
      signal: abortController.signal,
    });
    checkOwned();
    if (restoreVerifyRes.status !== 0) {
      throw new Error(
        `RESTIC_VERIFY_RESTORE_FAILED: ${redactSecretsInText(restoreVerifyRes.stderr || restoreVerifyRes.stdout, secretValues)}`
      );
    }

    const restoredBundleDir = fs.existsSync(path.join(tmpVerifyRoot, 'backup-bundle', 'manifest.json'))
      ? path.join(tmpVerifyRoot, 'backup-bundle')
      : path.join(tmpVerifyRoot, ...dumpDir.replace(/^[A-Za-z]:/, '').split(path.sep).filter(Boolean));
    if (!fs.existsSync(path.join(restoredBundleDir, 'manifest.json'))) {
      throw new Error('BACKUP_VERIFY_MISSING_MANIFEST: restored snapshot missing manifest.json');
    }
    const readbackManifestPath = validateRegularFileNoSymlink(restoredBundleDir, 'manifest.json');
    const readbackManifestSha = await sha256FileAsync(readbackManifestPath, abortController.signal);
    checkOwned();
    if (readbackManifestSha !== manifestSha256) {
      throw new Error(
        `BACKUP_VERIFY_MANIFEST_MISMATCH: manifest.json SHA-256 mismatch on readback (expected ${manifestSha256}, got ${readbackManifestSha})`
      );
    }
    const readbackManifest = JSON.parse(fs.readFileSync(readbackManifestPath, 'utf8'));
    validateManifestObject(readbackManifest);
    if (
      readbackManifest.appReleaseVersion !== manifest.appReleaseVersion ||
      readbackManifest.gitRevision !== manifest.gitRevision ||
      (readbackManifest.nextBuildId ?? null) !== (manifest.nextBuildId ?? null) ||
      (readbackManifest.buildArtifactSha256 ?? null) !== (manifest.buildArtifactSha256 ?? null)
    ) {
      throw new Error(
        'BACKUP_VERIFY_RELEASE_IDENTITY_MISMATCH: readback manifest release identity does not match original manifest'
      );
    }
    assertBundleRootEntries(restoredBundleDir, readbackManifest.dump.file);

    const readbackDumpPath = validateRegularFileNoSymlink(restoredBundleDir, 'db.dump');
    const readbackDumpStat = fs.lstatSync(readbackDumpPath);
    if (readbackDumpStat.size !== dumpStat.size) {
      throw new Error(
        `BACKUP_VERIFY_DUMP_MISMATCH: db.dump size mismatch on readback (expected ${dumpStat.size}, got ${readbackDumpStat.size})`
      );
    }
    const readbackDumpSha = await sha256FileAsync(readbackDumpPath, abortController.signal);
    checkOwned();
    if (readbackDumpSha !== dumpSha256) {
      throw new Error('BACKUP_VERIFY_DUMP_MISMATCH: db.dump SHA-256 mismatch on readback');
    }
    verifyManifestFilesOnDisk(readbackManifest, path.join(restoredBundleDir, 'files'));

    if (typeof opts.onStage === 'function') {
      await opts.onStage('beforeComplete', { backupId, ownerToken });
    }
    checkOwned();

    // 11. Atomically mark SUCCEEDED (fenced by ownerToken + status=VERIFYING) and release pins
    const verifiedAt = new Date();
    await client.query('BEGIN');
    try {
      assertRowUpdated(
        await client.query(
          `UPDATE "backup_run"
           SET "status" = 'SUCCEEDED',
               "verified_at" = $3,
               "verified_read_data" = $4,
               "pins_released_at" = $3,
               "completed_at" = $3,
               "error_code" = NULL,
               "updated_at" = CURRENT_TIMESTAMP
           WHERE "backup_id" = $1 AND "owner_token" = $2 AND "status" = 'VERIFYING'
           RETURNING "id"`,
          [backupId, ownerToken, verifiedAt, verifyReadData]
        )
      );

      if (pinsAcquired) {
        await client.query(
          `UPDATE "backup_file_pin" SET "released_at" = $2 WHERE "backup_id" = $1 AND "released_at" IS NULL`,
          [backupId, verifiedAt]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }

    succeeded = true;
    await stopHeartbeat();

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

    return {
      ok: true,
      backupId,
      backupSetId: identity.backupSetId,
      backupHostId: identity.hostId,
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
      appReleaseVersion: manifest.appReleaseVersion,
      gitRevision: manifest.gitRevision,
      nextBuildId: manifest.nextBuildId ?? null,
      buildArtifactSha256: manifest.buildArtifactSha256 ?? null,
      schemaMigrationCount: manifest.schemaMigrationCount,
      latestMigrationName: manifest.latestMigrationName,
      tableCounts,
    };
  } catch (err) {
    gateRenewalEnabled = false;
    await stopHeartbeat();
    const effectiveErr = ownershipLostError ?? err;
    const errorCode = sanitizeErrorCode(deriveErrorCode(effectiveErr));
    let releaseClosedAtOnFail = null;
    if (gateAcquired && !gateClosed) {
      try {
        const relFailRes = await releaseGateFenced(client, {
          backupId,
          ownerToken,
          lockTimeoutMs: gateLockTimeoutMs,
        });
        if (relFailRes.released) {
          releaseClosedAtOnFail = relFailRes.closedAt;
        }
        gateClosed = true;
      } catch {
        // TTL expiry + reconcile-backups remain the safety net
      }
    }
    let runMarkedFailed = false;
    if (runCreated && !succeeded) {
      try {
        const failRes = await client.query(
          `UPDATE "backup_run"
           SET "status" = 'FAILED',
               "error_code" = $3,
               "completed_at" = clock_timestamp(),
               "write_gate_closed_at" = COALESCE("write_gate_closed_at", $5, clock_timestamp()),
               "updated_at" = clock_timestamp()
           WHERE "backup_id" = $1
             AND "owner_token" = $2
             AND "status"::text = ANY($4::text[])
           RETURNING "id"`,
          [backupId, ownerToken, errorCode, ACTIVE_STATUSES, releaseClosedAtOnFail]
        );
        runMarkedFailed = failRes.rowCount === 1;
      } catch {
        // preserve original error
      }
    }
    if (markerPath && !succeeded && runMarkedFailed) {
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
    throw createRedactedError(effectiveErr, secretValues);
  } finally {
    await stopHeartbeat();
    if (snapshotClient) {
      await snapshotClient.end().catch(() => {});
    }
    if (advisoryLockAcquired) {
      await client
        .query(`SELECT pg_advisory_unlock($1, hashtext($2))`, [BACKUP_RUN_LOCK_NS, backupId])
        .catch(() => {});
    }
    await client.end().catch(() => {});
    fs.rmSync(tmpStageRoot, { recursive: true, force: true });
    fs.rmSync(tmpVerifyRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cliSecrets = [];
  (async () => {
    if (resolveEffectiveRestoreMode().effective) {
      throw new Error('RESTORE_MODE_ACTIVE: backups are blocked while RESTORE_MODE is enabled');
    }
    const flags = parseCliFlags(process.argv.slice(2));
    assertNoSecretCliFlags(flags, ['database-url', 'restic-password']);
    const databaseUrl = readSecretEnvOrFile('DATABASE_URL', 'DATABASE_URL_FILE');
    const resticPassword = readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE');
    cliSecrets.push(
      databaseUrl,
      resticPassword,
      process.env.AWS_SECRET_ACCESS_KEY,
      process.env.AWS_SESSION_TOKEN
    );
    const result = await runCoordinatedBackup({
      databaseUrl,
      storageRoot: flags['storage-root'] ?? process.env.DOCUMENTS_STORAGE_ROOT,
      resticRepo: flags['restic-repo'] ?? process.env.RESTIC_REPOSITORY,
      resticPassword,
      markerPath: flags['marker-path'] ?? process.env.BACKUP_STATUS_MARKER_PATH,
      repositoryTarget: flags.target ?? process.env.BACKUP_REPOSITORY_TARGET ?? 'LOCAL',
      drainTimeoutMs: flags['drain-timeout-ms'] ? Number(flags['drain-timeout-ms']) : undefined,
      gateLockTimeoutMs:
        flags['gate-lock-timeout-ms'] !== undefined ? flags['gate-lock-timeout-ms'] : undefined,
      appDir: flags['app-dir'],
      verifyReadData: flags['skip-read-data'] !== true,
      officeId: flags['office-id'],
      environment: flags['backup-env'],
      setName: flags['set-name'],
      backupHostId: flags['backup-host-id'],
      backupSetId: flags['backup-set-id'],
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  })().catch((err) => {
    process.stderr.write(`${redactErrorForOutput(err, cliSecrets)}\n`);
    process.exitCode = 1;
  });
}
