#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  areDbUrlsSameTarget,
  assertBundleRootEntries,
  assertSafeRestoreDestination,
  computeRecoveryTimings,
  parsePostgresUrl,
  parseStrictBooleanValue,
  parseStrictIsoTimestamp,
  readSecretEnvOrFile,
  redactSecretsInText,
  REQUIRED_MANIFEST_TABLES,
  resolveContainedFile,
  resolveEffectiveRestoreMode,
  runPgTool,
  runRestic,
  sanitizeErrorCode,
  sha256File,
  validateManifestObject,
  validateRegularFileNoSymlink,
  verifyManifestFilesOnDisk,
} from './backup-lib.mjs';
import { decryptKeyEscrowBundle, readEscrowBundleFile } from './key-escrow.mjs';
import {
  computeGitBlobSha1,
  REVIEWED_FORWARD_SAFE_MIGRATIONS,
  verifyAdditiveForwardSafeSql,
} from './release-baseline.mjs';

const { Client } = pg;
const INSPECT_DB_TIMEOUT_MS = 10_000;

async function queryDestinationDbCatalogCounts(client, preBaseline = null) {
  const tblRes = await client.query(
    `SELECT COUNT(*)::bigint AS cnt
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`
  );
  const relRes = await client.query(
    `SELECT COUNT(*)::bigint AS cnt
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm', 'S', 'f')`
  );
  const typeRes = await client.query(
    `SELECT COUNT(*)::bigint AS cnt
     FROM pg_type t
     JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public'
       AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
       AND (
         t.typrelid = 0
         OR EXISTS (
           SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'
         )
       )`
  );
  const procRes = await client.query(
    `SELECT COUNT(*)::bigint AS cnt
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'`
  );
  const schemaRes = await client.query(
    `SELECT COUNT(*)::bigint AS cnt
     FROM pg_namespace
     WHERE nspname NOT LIKE 'pg_%'
       AND nspname NOT IN ('information_schema', 'public')`
  );
  const recordTblRes = await client.query(
    `SELECT (to_regclass('public.restore_verification_record') IS NOT NULL) AS exists`
  );

  const publicTableCount = Number(tblRes.rows[0]?.cnt ?? 0);
  const publicRelationAndTypeCount =
    Number(relRes.rows[0]?.cnt ?? 0) +
    Number(typeRes.rows[0]?.cnt ?? 0) +
    Number(procRes.rows[0]?.cnt ?? 0);
  const nonSystemSchemaCount = Number(schemaRes.rows[0]?.cnt ?? 0);
  const hasRestoreVerificationRecordTable = recordTblRes.rows[0]?.exists === true;

  const residualObjectDelta = preBaseline
    ? Math.max(
        0,
        (publicTableCount - preBaseline.publicTableCount) +
          (publicRelationAndTypeCount - preBaseline.publicRelationAndTypeCount) +
          (nonSystemSchemaCount - preBaseline.nonSystemSchemaCount)
      )
    : publicTableCount + publicRelationAndTypeCount + nonSystemSchemaCount;

  return {
    publicTableCount,
    publicRelationAndTypeCount,
    nonSystemSchemaCount,
    hasRestoreVerificationRecordTable,
    residualObjectDelta,
  };
}

export async function inspectDestinationDbState(connectionString, preBaseline = null) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: INSPECT_DB_TIMEOUT_MS,
  });
  try {
    await client.connect();
    await client.query(`SET statement_timeout = ${INSPECT_DB_TIMEOUT_MS}`);
    const counts = await queryDestinationDbCatalogCounts(client, preBaseline);
    if (counts.publicTableCount > 0 || counts.residualObjectDelta > 0) {
      return {
        status: 'VERIFIED_POPULATED',
        dbState: 'POPULATED',
        publicTableCount: counts.publicTableCount,
        residualObjectDelta: counts.residualObjectDelta,
        hasRestoreVerificationRecordTable: counts.hasRestoreVerificationRecordTable,
      };
    }
    return {
      status: 'VERIFIED_CLEAN',
      dbState: 'CLEAN',
      publicTableCount: 0,
      residualObjectDelta: 0,
      hasRestoreVerificationRecordTable: counts.hasRestoreVerificationRecordTable,
    };
  } catch {
    return {
      status: 'UNAVAILABLE',
      dbState: 'UNKNOWN',
      publicTableCount: null,
      residualObjectDelta: null,
      hasRestoreVerificationRecordTable: false,
    };
  } finally {
    await client.end().catch(() => {});
  }
}
const ACTIVE_BACKUP_STATUSES = ['RUNNING', 'DRAINING', 'SNAPSHOTTING', 'PINNED', 'UPLOADING', 'VERIFYING'];
const NON_NEGATIVE_INT_STRING_RE = /^(?:0|[1-9][0-9]*)$/;
const LEGACY_52_MIGRATION_COUNT = 52;
const LEGACY_52_LATEST_MIGRATION = '20261221010000_t19_restore_drill_evidence';
const STAGE_METRICS_MIGRATION_NAME = '20261222000000_t19_restore_stage_metrics';
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const CANONICAL_PRISMA_DIR = path.join(REPO_ROOT, 'prisma');
const CANONICAL_MIGRATIONS_DIR = path.join(CANONICAL_PRISMA_DIR, 'migrations');
const CANONICAL_SCHEMA_PATH = path.join(CANONICAL_PRISMA_DIR, 'schema.prisma');
const CANONICAL_PRISMA_CONFIG_PATH = path.join(REPO_ROOT, 'prisma.config.ts');
const FORBIDDEN_RESTORE_SECRET_FLAGS = new Set([
  'target-database-url',
  'source-database-url',
  'restic-password',
  'escrow-passphrase',
]);
const ALLOWED_RESTORE_BOOLEAN_FLAGS = new Map([
  ['allow-legacy-missing-release-metadata', 'ALLOW_LEGACY_MISSING_RELEASE_METADATA'],
]);
const ALLOWED_RESTORE_VALUE_FLAGS = new Set([
  'target-storage-root',
  'source-storage-root',
  'restic-repo',
  'snapshot-id',
  'bundle-dir',
  'escrow-bundle',
  'drill-id',
  'incident-at',
  'host-ready-at',
]);

export function parseRestoreCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('INVALID_RESTORE_CLI_OPTION: argv must be an array');
  }
  const seenFlags = new Set();
  const values = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string') {
      throw new Error('INVALID_RESTORE_CLI_OPTION: non-string argument');
    }
    if (!token.startsWith('--')) {
      throw new Error(`INVALID_RESTORE_CLI_OPTION: unexpected argument "${token.slice(0, 64)}"`);
    }
    if (token === '--' || token.startsWith('--=')) {
      throw new Error(`INVALID_RESTORE_CLI_OPTION: malformed option "${token.slice(0, 64)}"`);
    }

    const eq = token.indexOf('=');
    const hasInlineValue = eq > 0;
    const name = hasInlineValue ? token.slice(2, eq) : token.slice(2);
    if (!name) {
      throw new Error(`INVALID_RESTORE_CLI_OPTION: malformed option "${token.slice(0, 64)}"`);
    }

    if (FORBIDDEN_RESTORE_SECRET_FLAGS.has(name)) {
      throw new Error(
        `FORBIDDEN_SECRET_CLI_FLAG: --${name} is forbidden on argv; pass secrets via environment variables or *_FILE secret paths`
      );
    }

    if (seenFlags.has(name)) {
      throw new Error(`DUPLICATE_RESTORE_FLAG: --${name} was supplied more than once`);
    }

    if (ALLOWED_RESTORE_BOOLEAN_FLAGS.has(name)) {
      const label = ALLOWED_RESTORE_BOOLEAN_FLAGS.get(name);
      seenFlags.add(name);
      if (hasInlineValue) {
        values[name] = parseStrictBooleanValue(token.slice(eq + 1), label);
      } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        values[name] = parseStrictBooleanValue(argv[i + 1], label);
        i += 1;
      } else {
        values[name] = true;
      }
      continue;
    }

    if (ALLOWED_RESTORE_VALUE_FLAGS.has(name)) {
      seenFlags.add(name);
      let rawVal;
      if (hasInlineValue) {
        rawVal = token.slice(eq + 1);
      } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        rawVal = argv[i + 1];
        i += 1;
      } else {
        throw new Error(`INVALID_RESTORE_CLI_OPTION: --${name} requires a value`);
      }
      if (typeof rawVal !== 'string' || rawVal.includes('\r') || rawVal.includes('\n')) {
        throw new Error(`INVALID_RESTORE_CLI_OPTION: --${name} value cannot be multiline`);
      }
      const trimmedVal = rawVal.trim();
      if (trimmedVal.length === 0) {
        throw new Error(`INVALID_RESTORE_CLI_OPTION: --${name} requires a non-empty value`);
      }
      values[name] = trimmedVal;
      continue;
    }

    throw new Error(`INVALID_RESTORE_CLI_OPTION: unknown option "--${name.slice(0, 64)}"`);
  }

  return {
    targetStorageRoot: values['target-storage-root'],
    sourceStorageRoot: values['source-storage-root'],
    resticRepo: values['restic-repo'],
    snapshotId: values['snapshot-id'],
    bundleDir: values['bundle-dir'],
    escrowBundlePath: values['escrow-bundle'],
    drillId: values['drill-id'],
    incidentAt: values['incident-at'],
    hostReadyAt: values['host-ready-at'],
    allowLegacyMissingReleaseMetadata: values['allow-legacy-missing-release-metadata'] === true,
  };
}

function assertRegularDirectoryNoSymlink(dirPath, errorPrefix, label) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? ` (${err.code})` : '';
    throw new Error(`${errorPrefix}: ${label} is missing or unreadable${code}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${errorPrefix}: ${label} must be a regular non-symlink directory`);
  }
  return stat;
}

function assertRegularFileNoSymlink(filePath, errorPrefix, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? ` (${err.code})` : '';
    throw new Error(`${errorPrefix}: ${label} is missing or unreadable${code}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${errorPrefix}: ${label} must be a regular non-symlink file`);
  }
  return stat;
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function computeMigrationInventoryDigest({ migrationFiles, migrationLockSha256, schemaSha256 }) {
  const hash = crypto.createHash('sha256');
  hash.update(`schema:${schemaSha256}\n`, 'utf8');
  hash.update(`lock:${migrationLockSha256 ?? 'NONE'}\n`, 'utf8');
  for (const item of migrationFiles) {
    hash.update(`mig:${item.name}:${item.sha256}\n`, 'utf8');
  }
  return hash.digest('hex');
}

function readMigrationDirectoryStrict(migrationsDir, errorPrefix = 'CONTROLLED_UPGRADE_REJECTED') {
  assertRegularDirectoryNoSymlink(migrationsDir, errorPrefix, 'prisma/migrations directory');
  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const names = [];
  let hasMigrationLock = false;
  for (const entry of entries) {
    const entryPath = path.join(migrationsDir, entry.name);
    const stat = fs.lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`${errorPrefix}: symlink rejected in prisma/migrations (${entry.name})`);
    }
    if (stat.isDirectory()) {
      const sqlPath = path.join(entryPath, 'migration.sql');
      let sqlStat;
      try {
        sqlStat = fs.lstatSync(sqlPath);
      } catch (err) {
        const code = err && typeof err === 'object' ? err.code : '';
        if (code === 'ENOENT') {
          throw new Error(`${errorPrefix}: directory "${entry.name}" is missing migration.sql`);
        }
        throw new Error(`${errorPrefix}: unable to inspect "${entry.name}/migration.sql"`);
      }
      if (sqlStat.isSymbolicLink() || !sqlStat.isFile()) {
        throw new Error(
          `${errorPrefix}: migration.sql must be a regular non-symlink file (${entry.name})`
        );
      }
      const subEntries = fs.readdirSync(entryPath, { withFileTypes: true });
      for (const subEntry of subEntries) {
        if (subEntry.name !== 'migration.sql') {
          throw new Error(
            `${errorPrefix}: unexpected entry "${subEntry.name}" in migration directory "${entry.name}"`
          );
        }
      }
      names.push(entry.name);
      continue;
    }
    if (stat.isFile() && entry.name === 'migration_lock.toml') {
      hasMigrationLock = true;
      continue;
    }
    throw new Error(`${errorPrefix}: unexpected entry in prisma/migrations (${entry.name})`);
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { names, hasMigrationLock };
}

function readRepoMigrationNames(migrationsDir, errorPrefix = 'UNSUPPORTED_LEGACY_SCHEMA_HISTORY') {
  return readMigrationDirectoryStrict(migrationsDir, errorPrefix).names;
}

function verifyLegacy52UpgradePlan({
  allowLegacyMissingReleaseMetadata,
  appliedMigrationNames,
  recTbl,
  evTbl,
  migrationsDir = CANONICAL_MIGRATIONS_DIR,
}) {
  if (allowLegacyMissingReleaseMetadata !== true) {
    throw new Error(
      'UNSUPPORTED_LEGACY_SCHEMA_HISTORY: explicit allowLegacyMissingReleaseMetadata=true is required for 52-migration archival upgrade'
    );
  }
  const actualLatestMig =
    appliedMigrationNames.length > 0 ? appliedMigrationNames[appliedMigrationNames.length - 1] : null;
  if (
    appliedMigrationNames.length !== LEGACY_52_MIGRATION_COUNT ||
    actualLatestMig !== LEGACY_52_LATEST_MIGRATION
  ) {
    throw new Error(
      `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: expected ${LEGACY_52_MIGRATION_COUNT} migrations ending at ${LEGACY_52_LATEST_MIGRATION}, got count=${appliedMigrationNames.length} latest=${actualLatestMig}`
    );
  }
  if (!recTbl || !evTbl) {
    throw new Error(
      'UNSUPPORTED_LEGACY_SCHEMA_HISTORY: legacy dump is missing required restore_verification_record or restore_drill_evidence table'
    );
  }
  const repoMigrations = readRepoMigrationNames(migrationsDir, 'UNSUPPORTED_LEGACY_SCHEMA_HISTORY');
  if (repoMigrations.length <= LEGACY_52_MIGRATION_COUNT) {
    throw new Error(
      `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: expected at least ${LEGACY_52_MIGRATION_COUNT + 1} repository migrations, found ${repoMigrations.length}`
    );
  }
  for (let i = 0; i < LEGACY_52_MIGRATION_COUNT; i += 1) {
    if (repoMigrations[i] !== appliedMigrationNames[i]) {
      throw new Error(
        `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: migration history mismatch at index ${i} (db=${appliedMigrationNames[i]}, repo=${repoMigrations[i]})`
      );
    }
  }
  const pendingMigrations = repoMigrations.slice(LEGACY_52_MIGRATION_COUNT);
  if (pendingMigrations.length < 1 || pendingMigrations[0] !== STAGE_METRICS_MIGRATION_NAME) {
    throw new Error(
      `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: unexpected pending migration "${pendingMigrations[0] ?? null}" (expected "${STAGE_METRICS_MIGRATION_NAME}")`
    );
  }
  for (const migName of pendingMigrations) {
    if (!Object.hasOwn(REVIEWED_FORWARD_SAFE_MIGRATIONS, migName)) {
      throw new Error(
        `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: missing reviewed pin for "${migName}"`
      );
    }
    const pin = REVIEWED_FORWARD_SAFE_MIGRATIONS[migName];
    const pendingSqlPath = path.join(migrationsDir, migName, 'migration.sql');
    assertRegularFileNoSymlink(
      pendingSqlPath,
      'UNSUPPORTED_LEGACY_SCHEMA_HISTORY',
      `"${migName}" migration.sql`
    );
    const pendingSqlBytes = fs.readFileSync(pendingSqlPath);
    const actualSha256 = sha256Hex(pendingSqlBytes);
    if (actualSha256 !== pin.sha256) {
      throw new Error(
        `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: "${migName}" SHA-256 mismatch (expected ${pin.sha256}, got ${actualSha256})`
      );
    }
    const actualGitBlobSha = computeGitBlobSha1(pendingSqlBytes);
    if (actualGitBlobSha !== pin.gitBlobSha) {
      throw new Error(
        `UNSUPPORTED_LEGACY_SCHEMA_HISTORY: "${migName}" git blob SHA mismatch (expected ${pin.gitBlobSha}, got ${actualGitBlobSha})`
      );
    }
    verifyAdditiveForwardSafeSql(pendingSqlBytes.toString('utf8'), pin);
  }
  return {
    pendingMigrations,
    expectedUpgradedCount: LEGACY_52_MIGRATION_COUNT + pendingMigrations.length,
    expectedLatestMigrationName: pendingMigrations[pendingMigrations.length - 1],
  };
}

function validatePendingMigrationsCore({
  appliedMigrationNames,
  expectedBaseMigrationCount,
  expectedBaseLatestMigration,
  migrationsDir,
  errorPrefix = 'CONTROLLED_UPGRADE_REJECTED',
}) {
  if (!Array.isArray(appliedMigrationNames)) {
    throw new Error(`${errorPrefix}: appliedMigrationNames must be an array`);
  }
  if (!Number.isInteger(expectedBaseMigrationCount) || expectedBaseMigrationCount < 1) {
    throw new Error(`${errorPrefix}: expectedBaseMigrationCount must be a positive integer`);
  }
  if (typeof expectedBaseLatestMigration !== 'string' || !expectedBaseLatestMigration.trim()) {
    throw new Error(`${errorPrefix}: expectedBaseLatestMigration must be a non-empty string`);
  }
  const actualLatestMig =
    appliedMigrationNames.length > 0 ? appliedMigrationNames[appliedMigrationNames.length - 1] : null;
  if (
    appliedMigrationNames.length !== expectedBaseMigrationCount ||
    actualLatestMig !== expectedBaseLatestMigration
  ) {
    throw new Error(
      `${errorPrefix}: expected ${expectedBaseMigrationCount} migrations ending at ${expectedBaseLatestMigration}, got count=${appliedMigrationNames.length} latest=${actualLatestMig}`
    );
  }
  const { names: repoMigrations, hasMigrationLock } = readMigrationDirectoryStrict(
    migrationsDir,
    errorPrefix
  );
  if (repoMigrations.length <= expectedBaseMigrationCount) {
    throw new Error(
      `${errorPrefix}: expected at least ${expectedBaseMigrationCount + 1} repository migrations, found ${repoMigrations.length}`
    );
  }
  for (let i = 0; i < expectedBaseMigrationCount; i += 1) {
    if (repoMigrations[i] !== appliedMigrationNames[i]) {
      throw new Error(
        `${errorPrefix}: migration history mismatch at index ${i} (db=${appliedMigrationNames[i]}, repo=${repoMigrations[i]})`
      );
    }
  }
  const pendingMigrations = repoMigrations.slice(expectedBaseMigrationCount);
  if (pendingMigrations.length < 1) {
    throw new Error(`${errorPrefix}: no pending migrations found`);
  }
  const verifiedPendingBytes = new Map();
  for (const migName of pendingMigrations) {
    if (!Object.hasOwn(REVIEWED_FORWARD_SAFE_MIGRATIONS, migName)) {
      throw new Error(`${errorPrefix}: missing reviewed forward-safe pin for "${migName}"`);
    }
    const pin = REVIEWED_FORWARD_SAFE_MIGRATIONS[migName];
    const pendingSqlPath = path.join(migrationsDir, migName, 'migration.sql');
    assertRegularFileNoSymlink(pendingSqlPath, errorPrefix, `"${migName}" migration.sql`);
    const pendingSqlBytes = fs.readFileSync(pendingSqlPath);
    const actualSha256 = sha256Hex(pendingSqlBytes);
    if (actualSha256 !== pin.sha256) {
      throw new Error(
        `${errorPrefix}: "${migName}" SHA-256 mismatch (expected ${pin.sha256}, got ${actualSha256})`
      );
    }
    const actualGitBlobSha = computeGitBlobSha1(pendingSqlBytes);
    if (actualGitBlobSha !== pin.gitBlobSha) {
      throw new Error(
        `${errorPrefix}: "${migName}" git blob SHA mismatch (expected ${pin.gitBlobSha}, got ${actualGitBlobSha})`
      );
    }
    verifyAdditiveForwardSafeSql(pendingSqlBytes.toString('utf8'), pin);
    verifiedPendingBytes.set(migName, { bytes: pendingSqlBytes, sha256: actualSha256 });
  }
  return {
    repoMigrations,
    hasMigrationLock,
    pendingMigrations,
    expectedUpgradedCount: expectedBaseMigrationCount + pendingMigrations.length,
    expectedLatestMigrationName: pendingMigrations[pendingMigrations.length - 1],
    verifiedPendingBytes,
  };
}

export function verifyReviewedPendingMigrations({
  appliedMigrationNames,
  expectedBaseMigrationCount,
  expectedBaseLatestMigration,
  migrationsDir = CANONICAL_MIGRATIONS_DIR,
} = {}) {
  const core = validatePendingMigrationsCore({
    appliedMigrationNames,
    expectedBaseMigrationCount,
    expectedBaseLatestMigration,
    migrationsDir,
    errorPrefix: 'CONTROLLED_UPGRADE_REJECTED',
  });
  return {
    pendingMigrations: core.pendingMigrations,
    expectedUpgradedCount: core.expectedUpgradedCount,
    expectedLatestMigrationName: core.expectedLatestMigrationName,
  };
}

export function captureReviewedMigrationPlan({
  appliedMigrationNames,
  expectedBaseMigrationCount,
  expectedBaseLatestMigration,
  migrationsDir = CANONICAL_MIGRATIONS_DIR,
  schemaPath = CANONICAL_SCHEMA_PATH,
  prismaConfigPath = CANONICAL_PRISMA_CONFIG_PATH,
  errorPrefix = 'CONTROLLED_UPGRADE_REJECTED',
} = {}) {
  const resolvedMigrationsDir = path.resolve(migrationsDir);
  const resolvedSchemaPath = path.resolve(schemaPath);
  const resolvedPrismaConfigPath =
    prismaConfigPath === undefined || prismaConfigPath === null
      ? null
      : path.resolve(prismaConfigPath);

  const prismaDir = path.dirname(resolvedMigrationsDir);
  assertRegularDirectoryNoSymlink(prismaDir, errorPrefix, 'prisma directory');
  assertRegularFileNoSymlink(resolvedSchemaPath, errorPrefix, 'prisma/schema.prisma');
  if (resolvedPrismaConfigPath !== null) {
    assertRegularFileNoSymlink(resolvedPrismaConfigPath, errorPrefix, 'prisma.config.ts');
  }

  const core = validatePendingMigrationsCore({
    appliedMigrationNames,
    expectedBaseMigrationCount,
    expectedBaseLatestMigration,
    migrationsDir: resolvedMigrationsDir,
    errorPrefix,
  });

  const schemaBytes = fs.readFileSync(resolvedSchemaPath);
  const schemaSha256 = sha256Hex(schemaBytes);

  let migrationLockBytes = null;
  let migrationLockSha256 = null;
  if (core.hasMigrationLock) {
    const lockPath = path.join(resolvedMigrationsDir, 'migration_lock.toml');
    assertRegularFileNoSymlink(lockPath, errorPrefix, 'prisma/migrations/migration_lock.toml');
    migrationLockBytes = fs.readFileSync(lockPath);
    migrationLockSha256 = sha256Hex(migrationLockBytes);
  }

  const migrationFiles = [];
  for (const name of core.repoMigrations) {
    const verifiedPending = core.verifiedPendingBytes.get(name);
    if (verifiedPending) {
      migrationFiles.push({
        name,
        sha256: verifiedPending.sha256,
        bytes: verifiedPending.bytes,
      });
      continue;
    }
    const sqlPath = path.join(resolvedMigrationsDir, name, 'migration.sql');
    assertRegularFileNoSymlink(sqlPath, errorPrefix, `"${name}" migration.sql`);
    const bytes = fs.readFileSync(sqlPath);
    migrationFiles.push({
      name,
      sha256: sha256Hex(bytes),
      bytes,
    });
  }

  const inventoryDigest = computeMigrationInventoryDigest({
    migrationFiles,
    migrationLockSha256,
    schemaSha256,
  });

  return {
    pendingMigrations: core.pendingMigrations,
    expectedUpgradedCount: core.expectedUpgradedCount,
    expectedLatestMigrationName: core.expectedLatestMigrationName,
    appliedMigrationNames: [...appliedMigrationNames],
    migrationsDir: resolvedMigrationsDir,
    schemaPath: resolvedSchemaPath,
    prismaConfigPath: resolvedPrismaConfigPath,
    inventoryDigest,
    schemaSha256,
    migrationLockSha256,
    migrationFiles,
    migrationLockBytes,
    schemaBytes,
  };
}

export function assertMigrationPlanUnchanged(plan) {
  const errorPrefix = 'MIGRATION_PLAN_DRIFT_DETECTED';
  if (
    !plan ||
    typeof plan !== 'object' ||
    typeof plan.migrationsDir !== 'string' ||
    typeof plan.schemaPath !== 'string' ||
    typeof plan.schemaSha256 !== 'string' ||
    typeof plan.inventoryDigest !== 'string' ||
    !Array.isArray(plan.migrationFiles)
  ) {
    throw new Error(`${errorPrefix}: invalid migration plan object`);
  }

  const prismaDir = path.dirname(plan.migrationsDir);
  assertRegularDirectoryNoSymlink(prismaDir, errorPrefix, 'prisma directory');
  const { names: currentNames, hasMigrationLock } = readMigrationDirectoryStrict(
    plan.migrationsDir,
    errorPrefix
  );

  assertRegularFileNoSymlink(plan.schemaPath, errorPrefix, 'prisma/schema.prisma');
  const currentSchemaSha256 = sha256Hex(fs.readFileSync(plan.schemaPath));
  if (currentSchemaSha256 !== plan.schemaSha256) {
    throw new Error(`${errorPrefix}: prisma/schema.prisma checksum changed after validation`);
  }

  if (plan.prismaConfigPath !== null && plan.prismaConfigPath !== undefined) {
    assertRegularFileNoSymlink(plan.prismaConfigPath, errorPrefix, 'prisma.config.ts');
  }

  const expectedHasLock = plan.migrationLockSha256 !== null && plan.migrationLockSha256 !== undefined;
  if (hasMigrationLock !== expectedHasLock) {
    throw new Error(`${errorPrefix}: migration_lock.toml presence changed after validation`);
  }
  let currentLockSha256 = null;
  if (hasMigrationLock) {
    const lockPath = path.join(plan.migrationsDir, 'migration_lock.toml');
    assertRegularFileNoSymlink(lockPath, errorPrefix, 'prisma/migrations/migration_lock.toml');
    currentLockSha256 = sha256Hex(fs.readFileSync(lockPath));
    if (currentLockSha256 !== plan.migrationLockSha256) {
      throw new Error(`${errorPrefix}: migration_lock.toml checksum changed after validation`);
    }
  }

  if (currentNames.length !== plan.migrationFiles.length) {
    throw new Error(
      `${errorPrefix}: migration count changed (expected ${plan.migrationFiles.length}, found ${currentNames.length})`
    );
  }
  const currentMigrationFiles = [];
  for (let i = 0; i < currentNames.length; i += 1) {
    const name = currentNames[i];
    const expected = plan.migrationFiles[i];
    if (!expected || name !== expected.name) {
      throw new Error(
        `${errorPrefix}: migration inventory changed at index ${i} (expected "${expected?.name ?? null}", found "${name}")`
      );
    }
    const sqlPath = path.join(plan.migrationsDir, name, 'migration.sql');
    assertRegularFileNoSymlink(sqlPath, errorPrefix, `"${name}" migration.sql`);
    const currentSha256 = sha256Hex(fs.readFileSync(sqlPath));
    if (currentSha256 !== expected.sha256) {
      throw new Error(`${errorPrefix}: migration "${name}" SQL checksum changed after validation`);
    }
    currentMigrationFiles.push({ name, sha256: currentSha256 });
  }

  const currentDigest = computeMigrationInventoryDigest({
    migrationFiles: currentMigrationFiles,
    migrationLockSha256: currentLockSha256,
    schemaSha256: currentSchemaSha256,
  });
  if (currentDigest !== plan.inventoryDigest) {
    throw new Error(`${errorPrefix}: migration plan inventory digest mismatch`);
  }
}

export function materializeVerifiedMigrationSnapshot(plan) {
  if (
    !plan ||
    typeof plan !== 'object' ||
    !Array.isArray(plan.migrationFiles) ||
    !Buffer.isBuffer(plan.schemaBytes) ||
    typeof plan.schemaSha256 !== 'string' ||
    typeof plan.inventoryDigest !== 'string'
  ) {
    throw new Error('MIGRATION_PLAN_DRIFT_DETECTED: invalid verified migration plan');
  }
  if (sha256Hex(plan.schemaBytes) !== plan.schemaSha256) {
    throw new Error('MIGRATION_PLAN_DRIFT_DETECTED: in-memory schema bytes do not match schemaSha256');
  }
  const expectedHasLock = plan.migrationLockSha256 !== null && plan.migrationLockSha256 !== undefined;
  if (expectedHasLock) {
    if (
      !Buffer.isBuffer(plan.migrationLockBytes) ||
      sha256Hex(plan.migrationLockBytes) !== plan.migrationLockSha256
    ) {
      throw new Error(
        'MIGRATION_PLAN_DRIFT_DETECTED: in-memory migration_lock.toml bytes do not match migrationLockSha256'
      );
    }
  }

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-mig-exec-'));
  try {
    const prismaDir = path.join(rootDir, 'prisma');
    const migrationsDir = path.join(prismaDir, 'migrations');
    const schemaPath = path.join(prismaDir, 'schema.prisma');
    const prismaConfigPath = path.join(rootDir, 'prisma.config.mjs');

    fs.mkdirSync(migrationsDir, { recursive: true });
    fs.writeFileSync(schemaPath, plan.schemaBytes);
    if (expectedHasLock) {
      fs.writeFileSync(path.join(migrationsDir, 'migration_lock.toml'), plan.migrationLockBytes);
    }
    for (const mig of plan.migrationFiles) {
      if (
        !mig ||
        typeof mig.name !== 'string' ||
        !mig.name ||
        mig.name === '.' ||
        mig.name === '..' ||
        mig.name.includes('/') ||
        mig.name.includes('\\') ||
        !Buffer.isBuffer(mig.bytes) ||
        sha256Hex(mig.bytes) !== mig.sha256
      ) {
        throw new Error('MIGRATION_PLAN_DRIFT_DETECTED: invalid in-memory migration entry');
      }
      const migDir = path.join(migrationsDir, mig.name);
      fs.mkdirSync(migDir, { recursive: true });
      fs.writeFileSync(path.join(migDir, 'migration.sql'), mig.bytes);
    }

    const prismaConfigModulePath = path.join(REPO_ROOT, 'node_modules', 'prisma', 'config.js');
    assertRegularFileNoSymlink(
      prismaConfigModulePath,
      'LEGACY_UPGRADE_FAILED',
      'node_modules/prisma/config.js'
    );
    const prismaConfigModuleUrl = pathToFileURL(prismaConfigModulePath).href;
    const configSource = [
      `import { defineConfig } from ${JSON.stringify(prismaConfigModuleUrl)};`,
      'export default defineConfig({',
      `  schema: ${JSON.stringify(schemaPath)},`,
      `  migrations: { path: ${JSON.stringify(migrationsDir)} },`,
      '  datasource: { url: process.env.DATABASE_URL },',
      '});',
      '',
    ].join('\n');
    fs.writeFileSync(prismaConfigPath, configSource, 'utf8');

    const removeSnapshotDir = () => {
      try {
        fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (cleanupErr) {
        if (
          cleanupErr &&
          typeof cleanupErr === 'object' &&
          (cleanupErr.code === 'EPERM' || cleanupErr.code === 'EBUSY')
        ) {
          // On Windows, a just-exited Prisma engine or AV scanner may briefly hold a directory handle.
          process.stderr.write(
            `MIGRATION_SNAPSHOT_CLEANUP_RETRY_EXHAUSTED: ${path.basename(rootDir)} (${cleanupErr.code})\n`
          );
          return;
        }
        throw cleanupErr;
      }
    };

    return {
      rootDir,
      schemaPath,
      migrationsDir,
      prismaConfigPath,
      inventoryDigest: plan.inventoryDigest,
      cleanup: removeSnapshotDir,
    };
  } catch (err) {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw err;
  }
}

function parseValidatedDbUrl(rawUrl, errorCode, label) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`${errorCode}: ${label} is required`);
  }
  try {
    return parsePostgresUrl(rawUrl);
  } catch (err) {
    const detail = redactSecretsInText(
      err instanceof Error ? err.message : 'invalid database URL',
      [rawUrl]
    ).replace(/^INVALID_DATABASE_URL:\s*/i, '');
    throw new Error(`${errorCode}: ${label} is invalid (${detail})`);
  }
}

export async function runControlledDestinationUpgrade(opts = {}) {
  const {
    targetDbUrl,
    sourceDbUrl,
    expectedBaseMigrationCount,
    expectedBaseLatestMigration,
    allowDbNames = [],
    _beforeExecuteMigrationHook,
  } = opts ?? {};

  if (!resolveEffectiveRestoreMode().effective) {
    throw new Error(
      'RESTORE_MODE_REQUIRED: RESTORE_MODE=true must be explicitly set before controlled destination upgrade'
    );
  }
  if (opts && Object.hasOwn(opts, 'migrationsDir') && opts.migrationsDir !== undefined) {
    throw new Error(
      'UNSUPPORTED_MIGRATION_SOURCE_OVERRIDE: runControlledDestinationUpgrade enforces canonical prisma/migrations and does not accept migrationsDir overrides'
    );
  }

  parseValidatedDbUrl(targetDbUrl, 'INVALID_TARGET_DB_URL', 'targetDbUrl');

  if (typeof sourceDbUrl !== 'string' || !sourceDbUrl.trim()) {
    throw new Error(
      'MISSING_SOURCE_DB_URL: sourceDbUrl is required for controlled destination upgrade to enforce source/destination isolation'
    );
  }
  parseValidatedDbUrl(sourceDbUrl, 'INVALID_SOURCE_DB_URL', 'sourceDbUrl');

  if (areDbUrlsSameTarget(targetDbUrl, sourceDbUrl)) {
    throw new Error(
      'UNSAFE_RESTORE_DESTINATION: refusing to run controlled upgrade against source database target'
    );
  }
  assertSafeRestoreDestination({
    targetDbUrl,
    sourceDbUrl,
    allowDbNames: Array.isArray(allowDbNames) ? allowDbNames : [],
  });

  try {
    let appliedMigrationNames;
    let latestMigrationName;
    let plan;

    const preClient = new Client({ connectionString: targetDbUrl });
    await preClient.connect();
    try {
      const initialMigs = await queryMigrationState(preClient);
      if (initialMigs.incompleteCount > 0) {
        throw new Error(
          `RESTORE_FAILED_MIGRATIONS_PRESENT: destination database has ${initialMigs.incompleteCount} unfinished/failed Prisma migration(s)`
        );
      }
      appliedMigrationNames = initialMigs.appliedMigrationNames;
      latestMigrationName = initialMigs.latestMigrationName;
      plan = captureReviewedMigrationPlan({
        appliedMigrationNames,
        expectedBaseMigrationCount,
        expectedBaseLatestMigration,
        migrationsDir: CANONICAL_MIGRATIONS_DIR,
        schemaPath: CANONICAL_SCHEMA_PATH,
        prismaConfigPath: CANONICAL_PRISMA_CONFIG_PATH,
        errorPrefix: 'CONTROLLED_UPGRADE_REJECTED',
      });
    } finally {
      await preClient.end().catch(() => {});
    }

    if (typeof _beforeExecuteMigrationHook === 'function') {
      await _beforeExecuteMigrationHook({ plan, targetDbUrl, sourceDbUrl });
    }

    runBoundedDestinationMigration({
      targetDbUrl,
      sourceDbUrl,
      requireSourceDbUrl: true,
      plan,
    });

    const postClient = new Client({ connectionString: targetDbUrl });
    await postClient.connect();
    try {
      const postMigs = await queryMigrationState(postClient);
      const expectedAppliedMigrationNames = [
        ...appliedMigrationNames,
        ...plan.pendingMigrations,
      ];
      const exactListMatches =
        postMigs.appliedMigrationNames.length === expectedAppliedMigrationNames.length &&
        postMigs.appliedMigrationNames.every(
          (name, idx) => name === expectedAppliedMigrationNames[idx]
        );
      if (
        postMigs.incompleteCount > 0 ||
        postMigs.appliedMigrationNames.length !== plan.expectedUpgradedCount ||
        postMigs.latestMigrationName !== plan.expectedLatestMigrationName ||
        !exactListMatches
      ) {
        throw new Error(
          `CONTROLLED_UPGRADE_FAILED: post-upgrade verification failed (count=${postMigs.appliedMigrationNames.length}, expectedCount=${plan.expectedUpgradedCount}, latest=${postMigs.latestMigrationName}, expectedLatest=${plan.expectedLatestMigrationName}, exactListMatches=${exactListMatches}, incomplete=${postMigs.incompleteCount})`
        );
      }
      return {
        ok: true,
        originalSchemaMigrationCount: appliedMigrationNames.length,
        originalLatestMigrationName: latestMigrationName,
        destinationSchemaMigrationCount: postMigs.appliedMigrationNames.length,
        destinationLatestMigrationName: postMigs.latestMigrationName,
        appliedMigrations: [...plan.pendingMigrations],
        destinationSchemaUpgraded: true,
        validatedMigrationsDir: CANONICAL_MIGRATIONS_DIR,
        executionSourceBound: true,
        inventoryDigest: plan.inventoryDigest,
      };
    } finally {
      await postClient.end().catch(() => {});
    }
  } catch (err) {
    const secrets = [targetDbUrl, sourceDbUrl];
    const redactedMessage = redactSecretsInText(
      err instanceof Error ? err.message : String(err),
      secrets
    );
    const wrapped = new Error(redactedMessage);
    if (err instanceof Error && err.stack) {
      wrapped.stack = redactSecretsInText(err.stack, secrets);
    }
    if (err && typeof err === 'object' && typeof err.errorCode === 'string') {
      wrapped.errorCode = err.errorCode;
    }
    throw wrapped;
  }
}

function buildPrismaMigrateChildEnv(targetDbUrl) {
  const allowKeys = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'TZ',
    'SystemRoot',
    'WINDIR',
    'LOCALAPPDATA',
    'APPDATA',
    'USERPROFILE',
    'PATHEXT',
    'ComSpec',
    'LD_LIBRARY_PATH',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ];
  const childEnv = { DATABASE_URL: targetDbUrl };
  for (const key of allowKeys) {
    if (process.env[key] !== undefined) {
      childEnv[key] = process.env[key];
    }
  }
  return childEnv;
}

function runBoundedDestinationMigration({
  targetDbUrl,
  sourceDbUrl,
  requireSourceDbUrl = false,
  plan,
} = {}) {
  parseValidatedDbUrl(targetDbUrl, 'INVALID_TARGET_DB_URL', 'targetDbUrl');
  if (requireSourceDbUrl && (typeof sourceDbUrl !== 'string' || !sourceDbUrl.trim())) {
    throw new Error(
      'MISSING_SOURCE_DB_URL: sourceDbUrl is required before executing destination migration'
    );
  }
  if (sourceDbUrl !== undefined && sourceDbUrl !== null) {
    parseValidatedDbUrl(sourceDbUrl, 'INVALID_SOURCE_DB_URL', 'sourceDbUrl');
    if (areDbUrlsSameTarget(targetDbUrl, sourceDbUrl)) {
      throw new Error(
        'UNSAFE_RESTORE_DESTINATION: refusing to run migration against source database target'
      );
    }
  }

  assertMigrationPlanUnchanged(plan);

  const prismaCliPath = path.join(REPO_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  assertRegularFileNoSymlink(prismaCliPath, 'LEGACY_UPGRADE_FAILED', 'Prisma CLI');

  const snapshot = materializeVerifiedMigrationSnapshot(plan);
  try {
    const res = spawnSync(
      process.execPath,
      [prismaCliPath, 'migrate', 'deploy', '--config', snapshot.prismaConfigPath],
      {
        cwd: snapshot.rootDir,
        env: buildPrismaMigrateChildEnv(targetDbUrl),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
      }
    );
    if (res.error) {
      const detail = redactSecretsInText(res.error.message, [targetDbUrl, sourceDbUrl]);
      throw new Error(`LEGACY_UPGRADE_FAILED: prisma migrate deploy failed to spawn (${detail})`);
    }
    if (res.status !== 0) {
      const rawDetail = String(res.stderr || res.stdout || '').replace(/\s+/g, ' ').trim();
      const detail = redactSecretsInText(rawDetail, [targetDbUrl, sourceDbUrl]).slice(0, 300);
      throw new Error(`LEGACY_UPGRADE_FAILED: prisma migrate deploy exited ${res.status} (${detail})`);
    }
  } finally {
    snapshot.cleanup();
  }
}

async function queryMigrationState(client) {
  const migRes = await client.query(
    `SELECT "migration_name"
     FROM "_prisma_migrations"
     WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL
     ORDER BY "migration_name" ASC`
  );
  const incompleteRes = await client.query(
    `SELECT COUNT(*)::bigint AS cnt
     FROM "_prisma_migrations"
     WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL`
  );
  const incompleteCount = Number(incompleteRes.rows[0]?.cnt ?? 0);
  const appliedMigrationNames = migRes.rows.map((r) => r.migration_name);
  const latestMigrationName =
    appliedMigrationNames.length > 0 ? appliedMigrationNames[appliedMigrationNames.length - 1] : null;
  return { appliedMigrationNames, latestMigrationName, incompleteCount };
}

function validateObservedReleaseIdentity(observed, stageTimingRow, allowLegacyReleaseCertification) {
  if (stageTimingRow?.legacy_release_metadata_waived === true) {
    if (allowLegacyReleaseCertification !== true) {
      throw new Error(
        'LEGACY_RELEASE_METADATA_CANNOT_CERTIFY_MATCH: legacy snapshot without release metadata cannot be certified as release-matched'
      );
    }
    return {
      appReleaseVersion: null,
      gitRevision: null,
      nextBuildId: null,
      buildArtifactSha256: null,
      legacyReleaseMetadataWaived: true,
    };
  }
  if (
    !stageTimingRow ||
    !stageTimingRow.manifest_app_release_version ||
    !stageTimingRow.manifest_git_revision
  ) {
    throw new Error(
      'MISSING_RELEASE_IDENTITY: restore drill is missing persisted manifest release identity'
    );
  }
  const rel = observed?.releaseIdentityVerified;
  if (!rel || typeof rel !== 'object' || Array.isArray(rel)) {
    throw new Error(
      'MISSING_RELEASE_IDENTITY: observedVerification.releaseIdentityVerified proof object is required'
    );
  }
  if (rel.buildVerified !== true) {
    throw new Error(
      'STALE_BUILD_ARTIFACT: observedVerification.releaseIdentityVerified.buildVerified must be true'
    );
  }
  if (rel.observedAppReleaseVersion !== stageTimingRow.manifest_app_release_version) {
    throw new Error(
      'RELEASE_IDENTITY_MISMATCH: observedAppReleaseVersion does not match manifest release version'
    );
  }
  if (rel.observedGitRevision !== stageTimingRow.manifest_git_revision) {
    throw new Error(
      'RELEASE_IDENTITY_MISMATCH: observedGitRevision does not match manifest git revision'
    );
  }
  if (
    stageTimingRow.manifest_next_build_id !== null &&
    stageTimingRow.manifest_next_build_id !== undefined &&
    rel.observedNextBuildId !== stageTimingRow.manifest_next_build_id
  ) {
    throw new Error(
      'RELEASE_IDENTITY_MISMATCH: observedNextBuildId does not match manifest nextBuildId'
    );
  }
  if (
    stageTimingRow.manifest_build_artifact_sha256 !== null &&
    stageTimingRow.manifest_build_artifact_sha256 !== undefined &&
    rel.observedBuildArtifactSha256 !== stageTimingRow.manifest_build_artifact_sha256
  ) {
    throw new Error(
      'STALE_BUILD_ARTIFACT: observedBuildArtifactSha256 does not match manifest buildArtifactSha256'
    );
  }
  return {
    appReleaseVersion: stageTimingRow.manifest_app_release_version,
    gitRevision: stageTimingRow.manifest_git_revision,
    nextBuildId: stageTimingRow.manifest_next_build_id ?? null,
    buildArtifactSha256: stageTimingRow.manifest_build_artifact_sha256 ?? null,
    legacyReleaseMetadataWaived: false,
  };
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

function isNonNegativePiastres(value) {
  if (typeof value === 'bigint') return value >= 0n;
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0;
  if (typeof value === 'string') return NON_NEGATIVE_INT_STRING_RE.test(value);
  return false;
}

function validateObservedVerificationProof(observed, expectedIdentityCount, expectedKeyIds) {
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) {
    throw new Error('CERTIFICATION_PROOF_MISSING: observedVerification proof object is required');
  }
  if (observed.preBackupSessionRejected?.status !== 401) {
    throw new Error('CERTIFICATION_SESSION_REVOCATION_UNVERIFIED: preBackupSessionRejected.status must be 401');
  }
  if (
    observed.ownerTotpLogin?.ok !== true ||
    observed.ownerTotpLogin?.protectedStatus !== 200 ||
    observed.ownerTotpLogin?.restoreModeObserved !== true
  ) {
    throw new Error('CERTIFICATION_LOGIN_UNVERIFIED: ownerTotpLogin proof incomplete');
  }
  if (
    observed.recoveryCodeLogin?.ok !== true ||
    ![400, 401].includes(observed.recoveryCodeLogin?.reuseRejectedStatus)
  ) {
    throw new Error('CERTIFICATION_RECOVERY_CODE_UNVERIFIED: recoveryCodeLogin proof incomplete');
  }
  const verifiedIdCount = observed.identitiesVerified?.count;
  if (typeof verifiedIdCount !== 'number' || !Number.isInteger(verifiedIdCount) || verifiedIdCount < expectedIdentityCount) {
    throw new Error(
      `CERTIFICATION_IDENTITY_UNVERIFIED: expected at least ${expectedIdentityCount} verified identities, got ${observed.identitiesVerified?.count}`
    );
  }
  const verifiedKeys = Array.isArray(observed.identitiesVerified?.keyIdsVerified)
    ? new Set(observed.identitiesVerified.keyIdsVerified)
    : new Set();
  for (const keyId of expectedKeyIds) {
    if (!verifiedKeys.has(keyId)) {
      throw new Error(`CERTIFICATION_IDENTITY_KEY_UNVERIFIED: keyId "${keyId}" not verified in observed proof`);
    }
  }
  const expectedDate = observed.hearingDateVerified?.expectedDate;
  const observedDate = observed.hearingDateVerified?.observedDate;
  if (typeof expectedDate !== 'string' || !expectedDate.trim() || observedDate !== expectedDate) {
    throw new Error('CERTIFICATION_HEARING_DATE_UNVERIFIED: hearingDateVerified mismatch');
  }
  if (
    !Number.isInteger(observed.multipagePdfVerified?.pageCount) ||
    observed.multipagePdfVerified.pageCount < 2 ||
    observed.multipagePdfVerified?.sha256Matched !== true ||
    observed.multipagePdfVerified?.historicalVersionVerified !== true
  ) {
    throw new Error('CERTIFICATION_PDF_UNVERIFIED: multipagePdfVerified proof incomplete');
  }
  const fin = observed.financeStatementVerified;
  if (
    !fin ||
    fin.matched !== true ||
    !isNonNegativePiastres(fin.feesTotalPiastres) ||
    !isNonNegativePiastres(fin.feesPaidPiastres) ||
    !isNonNegativePiastres(fin.feesDuePiastres) ||
    !isNonNegativePiastres(fin.expensesDuePiastres) ||
    !isNonNegativePiastres(fin.advanceAvailablePiastres)
  ) {
    throw new Error('CERTIFICATION_FINANCE_UNVERIFIED: financeStatementVerified proof incomplete');
  }
  const wb = observed.workerBlockedVerified;
  if (
    !wb ||
    wb.reminderClaimed !== 0 ||
    wb.reminderDelivered !== 0 ||
    wb.exportClaimed !== 0 ||
    wb.cleanupDeleted !== 0 ||
    wb.backupBlockedRestoreMode !== true ||
    wb.retentionBlockedRestoreMode !== true
  ) {
    throw new Error('CERTIFICATION_WORKER_BLOCK_UNVERIFIED: workerBlockedVerified proof incomplete');
  }
}

export async function runCleanRestore(opts) {
  if (!resolveEffectiveRestoreMode().effective) {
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

  const targetReadyRootExisted = fs.existsSync(targetReadyRoot);
  if (targetReadyRootExisted && fs.readdirSync(targetReadyRoot).length > 0) {
    throw new Error(`UNSAFE_RESTORE_DESTINATION: target storage directory is not empty (${targetReadyRoot})`);
  }

  const restoreStartedAt = new Date();
  // Validate caller-supplied incidentAt/hostReadyAt early so invalid/reversed timestamps fail fast
  const preTimings = computeRecoveryTimings({
    incidentAt: opts.incidentAt,
    hostReadyAt: opts.hostReadyAt,
    restoreStartedAt,
    requireMeasuredTimings: false,
  });

  const drillId =
    opts.drillId ??
    `drill-${restoreStartedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(3).toString('hex')}`;

  // Pre-check destination DB is clean (no existing public tables or empty) and capture catalog baseline
  const atomicImportRequested = opts._pgRestoreSingleTransaction !== false;
  const inspectDbUrl = opts._inspectDestinationDbUrl ?? targetDbUrl;
  let preBaseline = null;
  const preClient = new Client({ connectionString: targetDbUrl });
  await preClient.connect();
  try {
    preBaseline = await queryDestinationDbCatalogCounts(preClient, null);
    if (preBaseline.publicTableCount > 0 && opts.allowExistingEmptyTables !== true) {
      throw new Error(`UNSAFE_RESTORE_DESTINATION: target DB already has ${preBaseline.publicTableCount} tables`);
    }
  } finally {
    await preClient.end().catch(() => {});
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-restore-${drillId}-`));
  let bundleDir = null;
  let manifest = null;
  let failurePhase = 'PRE_IMPORT';
  let importAttempted = false;
  let dbRestored = false;
  let copiedIntoTarget = false;
  let createdTargetRootDir = false;
  const createdTargetFiles = [];
  const createdTargetDirs = [];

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
    const manifestPath = validateRegularFileNoSymlink(bundleDir, 'manifest.json');
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    validateManifestObject(manifest, {
      allowLegacyMissingReleaseMetadata: opts.allowLegacyMissingReleaseMetadata === true,
    });
    const legacyReleaseMetadataWaived =
      manifest.appReleaseVersion === null && manifest.gitRevision === null;
    assertBundleRootEntries(bundleDir, manifest.dump.file);

    // Re-validate timings against manifest.snapshotConsistentAt before restoring anything
    const validatedTimings = computeRecoveryTimings({
      snapshotConsistentAt: manifest.snapshotConsistentAt,
      incidentAt: preTimings.incidentAtDate,
      hostReadyAt: preTimings.hostReadyAtDate,
      restoreStartedAt,
      requireMeasuredTimings: false,
    });

    const dumpRelFile = manifest.dump.file;
    const dumpPath = validateRegularFileNoSymlink(bundleDir, dumpRelFile);
    const dumpStat = fs.lstatSync(dumpPath);
    if (dumpStat.size !== manifest.dump.sizeBytes) {
      throw new Error(`DUMP_SIZE_MISMATCH: expected ${manifest.dump.sizeBytes}, got ${dumpStat.size}`);
    }
    const actualDumpSha = sha256File(dumpPath);
    if (actualDumpSha !== manifest.dump.sha256) {
      throw new Error(`DUMP_CHECKSUM_MISMATCH: expected ${manifest.dump.sha256}, got ${actualDumpSha}`);
    }

    const filesDir = path.join(bundleDir, 'files');
    const fileVerification = verifyManifestFilesOnDisk(manifest, filesDir, {
      allowLegacyMissingReleaseMetadata: opts.allowLegacyMissingReleaseMetadata === true,
    });

    if (!opts.escrowBundlePath || !opts.escrowPassphrase) {
      throw new Error('MISSING_KEY_ESCROW: escrowBundlePath and escrowPassphrase are required');
    }
    const escrowBundle = readEscrowBundleFile(opts.escrowBundlePath);
    const escrowPayload = decryptKeyEscrowBundle({
      bundle: escrowBundle,
      passphrase: opts.escrowPassphrase,
      requiredKeyIds: manifest.requiredKeyIds,
    });

    // 3. Restore PostgreSQL dump to clean destination DB (atomic --single-transaction by default)
    importAttempted = true;
    failurePhase = 'IMPORT_FAILED';
    const pgRestoreBaseArgs = [
      '--no-owner',
      '--no-privileges',
      '--exit-on-error',
      ...(atomicImportRequested ? ['--single-transaction'] : []),
      '-Fc',
    ];
    const restoreDbRes = runPgTool({
      tool: 'pg_restore',
      dbUrl: targetDbUrl,
      args: [...pgRestoreBaseArgs, `/dump/${path.basename(dumpPath)}`],
      hostArgs: [...pgRestoreBaseArgs, dumpPath],
      mounts: [{ hostPath: path.dirname(dumpPath), containerPath: '/dump', mode: 'ro' }],
    });
    if (restoreDbRes.status !== 0) {
      throw new Error(`PG_RESTORE_FAILED: ${restoreDbRes.stderr || restoreDbRes.stdout}`);
    }
    dbRestored = true;
    failurePhase = 'POST_IMPORT';

    // 4. Copy verified immutable files into clean target storage root (tracking created paths for safe rollback)
    if (!fs.existsSync(targetReadyRoot)) {
      fs.mkdirSync(targetReadyRoot, { recursive: true });
      createdTargetRootDir = true;
    }
    copiedIntoTarget = true;
    const ensureDirTracked = (dirPath) => {
      const missing = [];
      let cur = path.resolve(dirPath);
      const rootResolved = path.resolve(targetReadyRoot);
      while (!fs.existsSync(cur) && cur !== rootResolved) {
        missing.unshift(cur);
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      for (const m of missing) {
        fs.mkdirSync(m);
        createdTargetDirs.push(m);
      }
    };
    for (const file of manifest.files) {
      const srcFile = validateRegularFileNoSymlink(filesDir, file.objectKey);
      const dstFile = resolveContainedFile(targetReadyRoot, file.objectKey, 'targetFile');
      ensureDirTracked(path.dirname(dstFile));
      createdTargetFiles.push(dstFile);
      fs.copyFileSync(srcFile, dstFile);
    }
    // Re-verify copied files at destination (missing AND extra files)
    verifyManifestFilesOnDisk(manifest, targetReadyRoot, {
      allowLegacyMissingReleaseMetadata: opts.allowLegacyMissingReleaseMetadata === true,
    });

    // Optional internal test seam (never exposed via CLI flags) for deterministic post-import failure tests
    if (typeof opts._afterDbRestoreHook === 'function') {
      await opts._afterDbRestoreHook({ targetDbUrl, targetReadyRoot, drillId });
    }

    // 5. Post-restore integrity checks BEFORE reconciliation or certification
    const client = new Client({ connectionString: targetDbUrl });
    await client.connect();
    let identitiesVerifiedCount = 0;
    let revokedSessionsCount = 0;
    let revokedRememberedBrowsersCount = 0;
    let verifiedCounts = {};
    let jobsPendingCount = 0;
    let remindersPendingCount = 0;
    let reconciledInheritedBackupId = null;
    let reconciledInheritedGate = false;
    let originalSchemaMigrationCount = 0;
    let originalLatestMigrationName = null;
    let destinationSchemaMigrationCount = 0;
    let destinationLatestMigrationName = null;
    let destinationSchemaUpgraded = false;
    const destinationAppliedMigrations = [];
    let needsLegacyTimingUpgrade = false;
    let legacyUpgradePlan = null;
    try {
      // 5a. Verify restored schema migration provenance & unfinished-migration absence BEFORE any destination DDL
      const initialMigs = await queryMigrationState(client);
      if (initialMigs.incompleteCount > 0) {
        throw new Error(
          `RESTORE_FAILED_MIGRATIONS_PRESENT: restored database has ${initialMigs.incompleteCount} unfinished/failed Prisma migration(s)`
        );
      }
      const appliedMigrationNames = initialMigs.appliedMigrationNames;
      const actualLatestMig = initialMigs.latestMigrationName;
      if (
        appliedMigrationNames.length !== manifest.schemaMigrationCount ||
        actualLatestMig !== manifest.latestMigrationName
      ) {
        throw new Error(
          `RESTORE_MIGRATION_MISMATCH: expected count=${manifest.schemaMigrationCount} latest=${manifest.latestMigrationName}, got count=${appliedMigrationNames.length} latest=${actualLatestMig}`
        );
      }
      originalSchemaMigrationCount = appliedMigrationNames.length;
      originalLatestMigrationName = actualLatestMig;
      destinationSchemaMigrationCount = originalSchemaMigrationCount;
      destinationLatestMigrationName = originalLatestMigrationName;

      const tblExistRes = await client.query(
        `SELECT
           to_regclass('public.restore_verification_record') AS rec_tbl,
           to_regclass('public.restore_drill_evidence') AS ev_tbl,
           to_regclass('public.restore_drill_stage_timing') AS timing_tbl`
      );
      const { rec_tbl: recTbl, ev_tbl: evTbl, timing_tbl: timingTbl } = tblExistRes.rows[0] ?? {};
      if (!legacyReleaseMetadataWaived) {
        if (!timingTbl) {
          throw new Error(
            'RESTORE_SCHEMA_TABLE_MISSING: purported modern snapshot is missing restore_drill_stage_timing'
          );
        }
      } else if (!timingTbl) {
        // Validate recognized 52-migration upgrade plan now, but DO NOT migrate until Steps 5b-5g pass on the untouched dump
        legacyUpgradePlan = verifyLegacy52UpgradePlan({
          allowLegacyMissingReleaseMetadata: opts.allowLegacyMissingReleaseMetadata === true,
          appliedMigrationNames,
          recTbl,
          evTbl,
        });
        needsLegacyTimingUpgrade = true;
      }

      // 5b. Check ALL required tables AND every tableCounts entry match manifest
      const checkedTables = new Set();
      for (const [tbl, expected] of Object.entries(manifest.tableCounts)) {
        if (!/^[a-z0-9_]+$/.test(tbl)) {
          throw new Error(`INVALID_MANIFEST_TABLE_NAME: "${tbl}"`);
        }
        const cntRes = await client.query(`SELECT COUNT(*)::bigint AS cnt FROM "${tbl}"`);
        const actual = Number(cntRes.rows[0]?.cnt ?? 0);
        verifiedCounts[tbl] = actual;
        checkedTables.add(tbl);
        if (actual !== Number(expected)) {
          throw new Error(`TABLE_COUNT_MISMATCH: table "${tbl}" expected ${expected}, got ${actual}`);
        }
      }
      for (const reqTbl of REQUIRED_MANIFEST_TABLES) {
        if (!checkedTables.has(reqTbl)) {
          throw new Error(`TABLE_COUNT_MISMATCH: required table "${reqTbl}" was not verified`);
        }
      }

      // 5c. Bidirectional reconciliation of READY/current document_version rows <-> manifest.files <-> disk
      const dbVersionsRes = await client.query(
        `SELECT dv."id" AS "documentVersionId",
                dv."document_id" AS "documentId",
                dv."version_number" AS "versionNumber",
                dv."object_key" AS "objectKey",
                dv."size_bytes" AS "sizeBytes",
                dv."sha256" AS "sha256",
                dv."upload_status"::text AS "uploadStatus",
                (d."current_version_id" IS NOT NULL) AS "isCurrentVersion"
         FROM "document_version" dv
         LEFT JOIN "document" d ON d."current_version_id" = dv."id"
         WHERE dv."upload_status" = 'READY' OR d."current_version_id" IS NOT NULL`
      );
      const dbVersionMap = new Map();
      for (const row of dbVersionsRes.rows) {
        dbVersionMap.set(row.documentVersionId, {
          documentVersionId: row.documentVersionId,
          documentId: row.documentId,
          versionNumber: Number(row.versionNumber),
          objectKey: row.objectKey,
          sizeBytes: Number(row.sizeBytes),
          sha256: row.sha256,
          uploadStatus: row.uploadStatus,
          isCurrentVersion: Boolean(row.isCurrentVersion),
        });
      }

      const currentRefsRes = await client.query(
        `SELECT "id", "current_version_id" FROM "document" WHERE "current_version_id" IS NOT NULL`
      );
      for (const ref of currentRefsRes.rows) {
        if (!dbVersionMap.has(ref.current_version_id)) {
          throw new Error(
            `RESTORE_BROKEN_CURRENT_VERSION: document "${ref.id}" points to missing or unverified version "${ref.current_version_id}"`
          );
        }
      }

      if (dbVersionMap.size !== manifest.files.length) {
        throw new Error(
          `RESTORE_MANIFEST_DB_MISMATCH: DB has ${dbVersionMap.size} READY/current versions, manifest has ${manifest.files.length}`
        );
      }
      const manifestVersionIds = new Set();
      for (const mf of manifest.files) {
        manifestVersionIds.add(mf.documentVersionId);
        const dbRow = dbVersionMap.get(mf.documentVersionId);
        if (!dbRow) {
          throw new Error(
            `RESTORE_MANIFEST_DB_MISMATCH: manifest version "${mf.documentVersionId}" missing from restored DB`
          );
        }
        if (
          dbRow.documentId !== mf.documentId ||
          dbRow.versionNumber !== mf.versionNumber ||
          dbRow.objectKey !== mf.objectKey ||
          dbRow.sizeBytes !== mf.sizeBytes ||
          dbRow.sha256 !== mf.sha256 ||
          dbRow.isCurrentVersion !== mf.isCurrentVersion ||
          dbRow.uploadStatus !== mf.uploadStatus
        ) {
          throw new Error(
            `RESTORE_MANIFEST_DB_MISMATCH: metadata mismatch for version "${mf.documentVersionId}"`
          );
        }
      }
      for (const dbVerId of dbVersionMap.keys()) {
        if (!manifestVersionIds.has(dbVerId)) {
          throw new Error(
            `RESTORE_MANIFEST_DB_MISMATCH: restored DB version "${dbVerId}" missing from manifest`
          );
        }
      }

      // 5d. Verify every party_identity.keyId is listed in manifest.requiredKeyIds and decrypts cleanly
      const requiredKeyIdSet = new Set(manifest.requiredKeyIds);
      const idsRes = await client.query(
        `SELECT "id", "partyId" AS "party_id", "identificationType"::text AS "identification_type",
                "ciphertext", "iv", "authTag" AS "auth_tag", "keyId" AS "key_id", "encryptionVersion" AS "encryption_version"
         FROM "party_identity"`
      );
      const verifiedKeyIds = new Set();
      for (const row of idsRes.rows) {
        if (!requiredKeyIdSet.has(row.key_id)) {
          throw new Error(
            `RESTORE_MISSING_REQUIRED_KEY_ID: party_identity keyId "${row.key_id}" missing from manifest.requiredKeyIds`
          );
        }
        decryptPartyIdentityRow(row, escrowPayload.partyIdentityKeys ?? {});
        verifiedKeyIds.add(row.key_id);
        identitiesVerifiedCount += 1;
      }

      // 5e. F02: Atomically reconcile inherited snapshot run & gate (fail closed on ambiguity)
      await client.query('BEGIN');
      try {
        const activeRunsRes = await client.query(
          `SELECT "id", "backup_id", "owner_token", "status"::text AS "status"
           FROM "backup_run"
           WHERE "status"::text = ANY($1::text[])
           FOR UPDATE`,
          [ACTIVE_BACKUP_STATUSES]
        );
        const gateRes = await client.query(
          `SELECT "id", "active", "owner_backup_id", "owner_token"
           FROM "system_maintenance_gate"
           WHERE "id" = 'backup-write-gate'
           FOR UPDATE`
        );
        const activeRuns = activeRunsRes.rows;
        const gate = gateRes.rows[0] ?? null;

        if (activeRuns.length > 1) {
          throw new Error(
            `AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP: found ${activeRuns.length} active backup runs in restored DB`
          );
        }
        const inheritedRun = activeRuns[0] ?? null;
        if (
          inheritedRun &&
          (inheritedRun.backup_id !== manifest.backupId || inheritedRun.status !== 'SNAPSHOTTING')
        ) {
          throw new Error(
            `AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP: unexpected active backup run "${inheritedRun.backup_id}" status="${inheritedRun.status}"`
          );
        }
        if (
          gate?.active === true &&
          (!inheritedRun ||
            gate.owner_backup_id !== manifest.backupId ||
            gate.owner_token !== inheritedRun.owner_token)
        ) {
          throw new Error(
            'AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP: active maintenance gate does not match inherited snapshot backup run'
          );
        }

        if (gate?.active === true && inheritedRun) {
          await client.query(
            `UPDATE "system_maintenance_gate"
             SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
                 "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = CURRENT_TIMESTAMP
             WHERE "id" = 'backup-write-gate'
               AND "owner_backup_id" = $1
               AND "owner_token" = $2`,
            [manifest.backupId, inheritedRun.owner_token]
          );
          reconciledInheritedGate = true;
        }
        if (inheritedRun) {
          const fencedToken = `reconciled:${crypto.randomBytes(12).toString('hex')}`;
          const updRun = await client.query(
            `UPDATE "backup_run"
             SET "status" = 'RECONCILED',
                 "owner_token" = $4,
                 "reconciled_at" = CURRENT_TIMESTAMP,
                 "completed_at" = COALESCE("completed_at", CURRENT_TIMESTAMP),
                 "write_gate_closed_at" = COALESCE("write_gate_closed_at", CURRENT_TIMESTAMP),
                 "reconciliation_note" = 'RECONCILED_INHERITED_SNAPSHOT_RUN_ON_RESTORE',
                 "error_code" = NULL,
                 "updated_at" = CURRENT_TIMESTAMP
             WHERE "id" = $1
               AND "backup_id" = $2
               AND "owner_token" = $3
               AND "status" = 'SNAPSHOTTING'`,
            [inheritedRun.id, manifest.backupId, inheritedRun.owner_token, fencedToken]
          );
          if (updRun.rowCount !== 1) {
            throw new Error('AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP: inherited snapshot run state changed during restore');
          }
          reconciledInheritedBackupId = inheritedRun.backup_id;
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }

      // 5f. Verify queued/overdue jobs remain intact for review (never auto-executed)
      const jobCountRes = await client.query(
        `SELECT COUNT(*)::bigint AS cnt FROM "job_run" WHERE "status" IN ('PENDING', 'RUNNING')`
      );
      jobsPendingCount = Number(jobCountRes.rows[0]?.cnt ?? 0);
      const remCountRes = await client.query(
        `SELECT COUNT(*)::bigint AS cnt FROM "reminder_delivery" WHERE "status" IN ('PENDING', 'PROCESSING')`
      );
      remindersPendingCount = Number(remCountRes.rows[0]?.cnt ?? 0);

      // 5g. Revoke ALL pre-restore sessions, remembered browsers (when present), and bump credentialVersion
      const delSess = await client.query(`DELETE FROM "session"`);
      revokedSessionsCount = delSess.rowCount ?? 0;
      const rbTblRes = await client.query(
        `SELECT to_regclass('public.remembered_browser') AS rb_tbl`
      );
      if (rbTblRes.rows[0]?.rb_tbl) {
        const delRb = await client.query(`DELETE FROM "remembered_browser"`);
        revokedRememberedBrowsersCount = delRb.rowCount ?? 0;
      }
      await client.query(`DELETE FROM "verification"`);
      // A backup can contain half-finished enrollment. Never restore a bearer
      // invitation or its pending TOTP setup, even if the link has time left.
      const team = await client.query("SELECT to_regclass('public.team_member') AS table_name");
      if (team.rows[0]?.table_name) {
        await client.query(`UPDATE public.team_member
          SET status='REVOKED', "inviteHash"=NULL, "inviteUntil"=NULL, "pendingFactor"=NULL,
              revision=revision+1, "updatedAt"=NOW()
          WHERE status='INVITED'`);
      }
      await client.query(`UPDATE "user" SET "credentialVersion" = "credentialVersion" + 1`);

      // 5h. Only AFTER all original 52-migration validations pass, run bounded destination-only forward-safe upgrade
      if (needsLegacyTimingUpgrade && legacyUpgradePlan) {
        const executionPlan = captureReviewedMigrationPlan({
          appliedMigrationNames,
          expectedBaseMigrationCount: LEGACY_52_MIGRATION_COUNT,
          expectedBaseLatestMigration: LEGACY_52_LATEST_MIGRATION,
          migrationsDir: CANONICAL_MIGRATIONS_DIR,
          schemaPath: CANONICAL_SCHEMA_PATH,
          prismaConfigPath: CANONICAL_PRISMA_CONFIG_PATH,
          errorPrefix: 'UNSUPPORTED_LEGACY_SCHEMA_HISTORY',
        });
        if (
          executionPlan.pendingMigrations.length !== legacyUpgradePlan.pendingMigrations.length ||
          executionPlan.pendingMigrations.some(
            (name, idx) => name !== legacyUpgradePlan.pendingMigrations[idx]
          )
        ) {
          throw new Error(
            'MIGRATION_PLAN_DRIFT_DETECTED: pending migration list changed between validation and execution'
          );
        }
        runBoundedDestinationMigration({
          targetDbUrl,
          sourceDbUrl: opts.sourceDbUrl,
          requireSourceDbUrl: false,
          plan: executionPlan,
        });
        const postUpgradeMigs = await queryMigrationState(client);
        const postTblRes = await client.query(
          `SELECT to_regclass('public.restore_drill_stage_timing') AS timing_tbl`
        );
        const postTimingTbl = postTblRes.rows[0]?.timing_tbl ?? null;
        const expectedAppliedMigrationNames = [
          ...appliedMigrationNames,
          ...legacyUpgradePlan.pendingMigrations,
        ];
        const exactListMatches =
          postUpgradeMigs.appliedMigrationNames.length === expectedAppliedMigrationNames.length &&
          postUpgradeMigs.appliedMigrationNames.every(
            (name, idx) => name === expectedAppliedMigrationNames[idx]
          );
        if (
          postUpgradeMigs.incompleteCount > 0 ||
          postUpgradeMigs.appliedMigrationNames.length !== legacyUpgradePlan.expectedUpgradedCount ||
          postUpgradeMigs.latestMigrationName !== legacyUpgradePlan.expectedLatestMigrationName ||
          !exactListMatches ||
          !postTimingTbl
        ) {
          throw new Error(
            `LEGACY_UPGRADE_FAILED: post-upgrade verification failed (count=${postUpgradeMigs.appliedMigrationNames.length}, expectedCount=${legacyUpgradePlan.expectedUpgradedCount}, latest=${postUpgradeMigs.latestMigrationName}, expectedLatest=${legacyUpgradePlan.expectedLatestMigrationName}, exactListMatches=${exactListMatches}, incomplete=${postUpgradeMigs.incompleteCount}, timingTable=${Boolean(postTimingTbl)})`
          );
        }
        destinationSchemaMigrationCount = postUpgradeMigs.appliedMigrationNames.length;
        destinationLatestMigrationName = postUpgradeMigs.latestMigrationName;
        destinationSchemaUpgraded = true;
        destinationAppliedMigrations.push(...legacyUpgradePlan.pendingMigrations);
      }

      // 6. Stage 1 record ONLY: status remains 'STARTED' until certifyRestoredEnvironment verifies observed runtime proof!
      const stage1CompletedAt = new Date();
      const scriptDurationMs = Math.max(0, stage1CompletedAt.getTime() - restoreStartedAt.getTime());
      const scriptDurationSeconds = Math.ceil(scriptDurationMs / 1000);

      await client.query('BEGIN');
      try {
        await client.query(
          `INSERT INTO "restore_verification_record" (
             "id", "drill_id", "backup_id", "restic_snapshot_id", "status",
             "verified_at", "snapshot_consistent_at", "incident_at", "host_ready_at",
             "restore_started_at", "recovery_completed_at", "rpo_gap_seconds", "rto_duration_seconds",
             "manifest_file_count", "verified_file_count", "identities_verified_count",
             "old_sessions_revoked", "jobs_blocked_verified", "error_code", "created_at"
           ) VALUES (
             $1, $2, $3, $4, 'STARTED'::"RestoreDrillStatus",
             NULL, $5, $6, $7,
             $8, NULL, NULL, NULL,
             $9, $10, $11,
             false, false, NULL, $12
           )`,
          [
            crypto.randomUUID(),
            drillId,
            manifest.backupId,
            opts.snapshotId ?? null,
            validatedTimings.snapshotConsistentAtDate,
            validatedTimings.incidentAtDate,
            validatedTimings.hostReadyAtDate,
            restoreStartedAt,
            manifest.files.length,
            fileVerification.verifiedCount,
            identitiesVerifiedCount,
            stage1CompletedAt,
          ]
        );
        await client.query(
          `INSERT INTO "restore_drill_evidence" (
             "id", "drill_id", "script_duration_seconds",
             "rpo_target_met", "rto_target_met",
             "app_login_verified", "recovery_code_verified",
             "old_session_rejected_verified", "pdf_and_finance_verified",
             "event_timestamp", "created_at", "updated_at"
           ) VALUES (
             $1, $2, $3,
             NULL, NULL,
             false, false,
             false, false,
             $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
           )`,
          [crypto.randomUUID(), drillId, scriptDurationSeconds, restoreStartedAt]
        );
        await client.query(
          `INSERT INTO "restore_drill_stage_timing" (
             "id", "drill_id", "stage1_completed_at",
             "script_duration_ms", "script_duration_seconds",
             "manifest_app_release_version", "manifest_git_revision",
             "manifest_next_build_id", "manifest_build_artifact_sha256",
             "legacy_release_metadata_waived", "created_at"
           ) VALUES (
             $1, $2, $3,
             $4, $5,
             $6, $7,
             $8, $9,
             $10, CURRENT_TIMESTAMP
           )`,
          [
            crypto.randomUUID(),
            drillId,
            stage1CompletedAt,
            scriptDurationMs,
            scriptDurationSeconds,
            manifest.appReleaseVersion ?? null,
            manifest.gitRevision ?? null,
            manifest.nextBuildId ?? null,
            manifest.buildArtifactSha256 ?? null,
            legacyReleaseMetadataWaived,
          ]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }

      return {
        ok: true,
        status: 'STARTED',
        recoveryMode: legacyReleaseMetadataWaived ? 'ARCHIVAL_LEGACY_INSPECTION' : 'STANDARD_RECOVERY',
        drillId,
        backupId: manifest.backupId,
        resticSnapshotId: opts.snapshotId ?? null,
        snapshotConsistentAt: validatedTimings.snapshotConsistentAt,
        incidentAt: validatedTimings.incidentAt,
        hostReadyAt: validatedTimings.hostReadyAt,
        restoreStartedAt: restoreStartedAt.toISOString(),
        stage1CompletedAt: stage1CompletedAt.toISOString(),
        scriptDurationMs,
        scriptDurationSeconds,
        originalSchemaMigrationCount,
        originalLatestMigrationName,
        destinationSchemaMigrationCount,
        destinationLatestMigrationName,
        destinationSchemaUpgraded,
        destinationAppliedMigrations,
        appReleaseVersion: manifest.appReleaseVersion ?? null,
        gitRevision: manifest.gitRevision ?? null,
        nextBuildId: manifest.nextBuildId ?? null,
        buildArtifactSha256: manifest.buildArtifactSha256 ?? null,
        legacyReleaseMetadataWaived,
        rpoTargetSeconds: validatedTimings.rpoTargetSeconds,
        rtoTargetSeconds: validatedTimings.rtoTargetSeconds,
        verifiedCounts,
        manifestFileCount: manifest.files.length,
        verifiedFileCount: fileVerification.verifiedCount,
        verifiedBytes: fileVerification.verifiedBytes,
        identitiesVerifiedCount,
        verifiedKeyIds: Array.from(verifiedKeyIds).sort(),
        revokedSessionsCount,
        revokedRememberedBrowsersCount,
        jobsPendingForReview: jobsPendingCount,
        remindersPendingForReview: remindersPendingCount,
        reconciledInheritedBackupId,
        reconciledInheritedGate,
        restoreModeEnforced: true,
      };
    } finally {
      await client.end().catch(() => {});
    }
  } catch (err) {
    const errorCode = sanitizeErrorCode(deriveErrorCode(err));
    // Remove ONLY files/dirs created by THIS restore invocation (never delete pre-existing dirs!)
    let fileCleanupFailed = false;
    if (copiedIntoTarget) {
      for (const f of [...createdTargetFiles].reverse()) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          fileCleanupFailed = true;
        }
      }
      for (const d of [...createdTargetDirs].reverse()) {
        try {
          if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
        } catch {
          fileCleanupFailed = true;
        }
      }
      if (createdTargetRootDir && fs.existsSync(targetReadyRoot)) {
        try {
          if (fs.readdirSync(targetReadyRoot).length === 0) fs.rmdirSync(targetReadyRoot);
        } catch {
          fileCleanupFailed = true;
        }
      }
    }

    // Independently verify destination storage state after cleanup
    let targetVerifiedEmpty = true;
    if (copiedIntoTarget) {
      for (const f of createdTargetFiles) {
        try {
          if (fs.existsSync(f)) {
            targetVerifiedEmpty = false;
            break;
          }
        } catch {
          targetVerifiedEmpty = false;
          break;
        }
      }
      if (targetVerifiedEmpty) {
        try {
          if (fs.existsSync(targetReadyRoot) && fs.readdirSync(targetReadyRoot).length > 0) {
            targetVerifiedEmpty = false;
          }
        } catch {
          targetVerifiedEmpty = false;
        }
      }
    }
    const storageState = !copiedIntoTarget
      ? 'CLEAN'
      : !fileCleanupFailed && targetVerifiedEmpty
        ? 'CLEANED_UP'
        : 'RESIDUAL_OR_UNKNOWN';

    // Independently inspect destination DB from a fresh connection whenever import was attempted
    const dbInspection = importAttempted
      ? await inspectDestinationDbState(inspectDbUrl, preBaseline)
      : {
          status: 'NOT_NEEDED',
          dbState: 'CLEAN',
          publicTableCount: 0,
          residualObjectDelta: 0,
          hasRestoreVerificationRecordTable: false,
        };

    // Record FAILED with redacted errorCode only when independent inspection confirms populated evidence table
    if (
      dbInspection.dbState === 'POPULATED' &&
      dbInspection.hasRestoreVerificationRecordTable &&
      manifest?.backupId
    ) {
      const failClient = new Client({
        connectionString: targetDbUrl,
        connectionTimeoutMillis: INSPECT_DB_TIMEOUT_MS,
      });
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
        // Ignore when recording FAILED evidence is not possible
      } finally {
        await failClient.end().catch(() => {});
      }
    }

    const atomicRollbackVerified =
      importAttempted && !dbRestored && atomicImportRequested && dbInspection.status === 'VERIFIED_CLEAN';
    const dbState = dbInspection.dbState;
    const destinationReusableAsEmpty =
      dbState === 'CLEAN' &&
      (storageState === 'CLEAN' || storageState === 'CLEANED_UP') &&
      (failurePhase === 'PRE_IMPORT' || dbInspection.status === 'VERIFIED_CLEAN');
    const residualState = {
      failurePhase,
      atomicImportRequested,
      atomicRollbackVerified,
      dbState,
      dbPopulated: dbState === 'POPULATED' ? true : dbState === 'CLEAN' ? false : null,
      dbStateUncertain: dbState === 'UNKNOWN',
      dbInspectionStatus: dbInspection.status,
      observedPublicTableCount: dbInspection.publicTableCount,
      observedResidualObjectDelta: dbInspection.residualObjectDelta,
      storageState,
      filesCleanedUp: copiedIntoTarget && storageState === 'CLEANED_UP',
      destinationReusableAsEmpty,
      recoveryAction:
        destinationReusableAsEmpty && failurePhase === 'PRE_IMPORT'
          ? 'Destination remains clean (import did not start); fix the reported error and retry restore.'
          : destinationReusableAsEmpty && atomicRollbackVerified
            ? 'Atomic PostgreSQL restore rolled back and independent post-failure inspection verified 0 public tables and clean storage; fix the reported error before retrying restore.'
            : dbState === 'UNKNOWN' || storageState === 'RESIDUAL_OR_UNKNOWN'
              ? 'Destination state could not be verified clean after failure (UNKNOWN/residual); treat as potentially populated and provision a new clean empty database and empty storage directory before retrying restore.'
              : 'Provision a new clean empty database and empty storage directory before retrying restore; do not reuse a populated destination.',
    };
    const redactionSecrets = [
      targetDbUrl,
      opts.sourceDbUrl,
      opts.resticPassword,
      opts.escrowPassphrase,
    ];
    const baseMessage = redactSecretsInText(
      err instanceof Error ? err.message : String(err),
      redactionSecrets
    );
    const enhancedError = new Error(`${baseMessage} | ${residualState.recoveryAction}`);
    if (err instanceof Error && err.stack) {
      enhancedError.stack = redactSecretsInText(err.stack, redactionSecrets);
    }
    throw Object.assign(enhancedError, { errorCode, residualState });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export async function certifyRestoredEnvironment({
  targetDbUrl,
  drillId,
  observedVerification,
  snapshotConsistentAt,
  incidentAt,
  hostReadyAt,
  restoreStartedAt,
  recoveryCompletedAt,
  allowLegacyReleaseCertification = false,
}) {
  if (!resolveEffectiveRestoreMode().effective) {
    throw new Error('RESTORE_MODE_REQUIRED: RESTORE_MODE=true must be enabled during restore certification');
  }
  if (!drillId || typeof drillId !== 'string' || !drillId.trim()) {
    throw new Error('INVALID_DRILL_ID: drillId is required');
  }

  const client = new Client({ connectionString: targetDbUrl });
  await client.connect();
  let row = null;
  try {
    const recRes = await client.query(
      `SELECT "id", "drill_id", "backup_id", "restic_snapshot_id", "status"::text AS "status",
              "snapshot_consistent_at", "incident_at", "host_ready_at", "restore_started_at"
       FROM "restore_verification_record"
       WHERE "drill_id" = $1`,
      [drillId]
    );
    if (recRes.rowCount !== 1) {
      throw new Error(`RESTORE_DRILL_NOT_FOUND: no restore_verification_record for drillId "${drillId}"`);
    }
    row = recRes.rows[0];
    if (row.status !== 'STARTED') {
      throw new Error(`RESTORE_DRILL_INVALID_STATE: expected STARTED, got ${row.status}`);
    }

    const timingTblRes = await client.query(
      `SELECT to_regclass('public.restore_drill_stage_timing') AS timing_tbl`
    );
    if (!timingTblRes.rows[0]?.timing_tbl) {
      throw new Error(
        'MISSING_STAGE_TIMING_TABLE: restore_drill_stage_timing table is missing; cannot certify without stage timing schema'
      );
    }

    const stageTimingRes = await client.query(
      `SELECT "stage1_completed_at", "script_duration_ms", "script_duration_seconds",
              "manifest_app_release_version", "manifest_git_revision",
              "manifest_next_build_id", "manifest_build_artifact_sha256",
              "legacy_release_metadata_waived"
       FROM "restore_drill_stage_timing"
       WHERE "drill_id" = $1`,
      [drillId]
    );
    const stageTimingRow = stageTimingRes.rows[0] ?? null;

    let legacyEvidenceSeconds = null;
    if (!stageTimingRow) {
      const legacyEvRes = await client.query(
        `SELECT "script_duration_seconds" FROM "restore_drill_evidence" WHERE "drill_id" = $1`,
        [drillId]
      );
      if (
        legacyEvRes.rowCount === 1 &&
        legacyEvRes.rows[0]?.script_duration_seconds !== null &&
        legacyEvRes.rows[0]?.script_duration_seconds !== undefined
      ) {
        legacyEvidenceSeconds = Number(legacyEvRes.rows[0].script_duration_seconds);
      }
    } else {
      const persistedMs = Number(stageTimingRow.script_duration_ms);
      const persistedSeconds = Number(stageTimingRow.script_duration_seconds);
      if (
        !Number.isInteger(persistedMs) ||
        persistedMs < 0 ||
        !Number.isInteger(persistedSeconds) ||
        persistedSeconds !== Math.ceil(persistedMs / 1000)
      ) {
        throw new Error(
          `INVALID_STAGE_TIMING_INVARIANT: script_duration_seconds (${persistedSeconds}) !== ceil(script_duration_ms (${persistedMs}) / 1000)`
        );
      }
    }

    const idsRes = await client.query(
      `SELECT COUNT(*)::bigint AS cnt FROM "party_identity"`
    );
    const expectedIdentityCount = Number(idsRes.rows[0]?.cnt ?? 0);
    const keyIdsRes = await client.query(
      `SELECT DISTINCT "keyId" AS "key_id" FROM "party_identity" ORDER BY "keyId" ASC`
    );
    const expectedKeyIds = keyIdsRes.rows.map((r) => r.key_id).filter(Boolean);

    validateObservedVerificationProof(observedVerification, expectedIdentityCount, expectedKeyIds);
    const verifiedRelease = validateObservedReleaseIdentity(
      observedVerification,
      stageTimingRow,
      allowLegacyReleaseCertification
    );

    if (stageTimingRow && restoreStartedAt !== undefined && restoreStartedAt !== null) {
      const overrideRestoreStartedAt = parseStrictIsoTimestamp(restoreStartedAt, 'restoreStartedAt');
      const persistedAnchorMs = new Date(row.restore_started_at).getTime();
      if (overrideRestoreStartedAt.getTime() !== persistedAnchorMs) {
        throw new Error(
          `STAGE_TIMING_ANCHOR_MISMATCH: caller restoreStartedAt (${overrideRestoreStartedAt.toISOString()}) does not match Stage 1 anchor (${new Date(persistedAnchorMs).toISOString()})`
        );
      }
    }

    const timings = computeRecoveryTimings({
      snapshotConsistentAt: snapshotConsistentAt ?? row.snapshot_consistent_at,
      incidentAt: incidentAt ?? row.incident_at,
      hostReadyAt: hostReadyAt ?? row.host_ready_at,
      restoreStartedAt: restoreStartedAt ?? row.restore_started_at,
      stage1CompletedAt: stageTimingRow?.stage1_completed_at ?? null,
      recoveryCompletedAt: recoveryCompletedAt ?? new Date(),
      requireMeasuredTimings: true,
    });

    const evidenceScriptDurationSeconds = stageTimingRow
      ? Number(stageTimingRow.script_duration_seconds)
      : legacyEvidenceSeconds;

    await client.query('BEGIN');
    try {
      const updRes = await client.query(
        `UPDATE "restore_verification_record"
         SET "status" = 'VERIFIED'::"RestoreDrillStatus",
             "verified_at" = $2,
             "snapshot_consistent_at" = $3,
             "incident_at" = $4,
             "host_ready_at" = $5,
             "restore_started_at" = $6,
             "recovery_completed_at" = $2,
             "rpo_gap_seconds" = $7,
             "rto_duration_seconds" = $8,
             "old_sessions_revoked" = true,
             "jobs_blocked_verified" = true,
             "error_code" = NULL
         WHERE "drill_id" = $1 AND "status" = 'STARTED'::"RestoreDrillStatus"
         RETURNING "id"`,
        [
          drillId,
          timings.recoveryCompletedAtDate,
          timings.snapshotConsistentAtDate,
          timings.incidentAtDate,
          timings.hostReadyAtDate,
          timings.restoreStartedAtDate,
          timings.rpoGapSeconds,
          timings.rtoDurationSeconds,
        ]
      );
      if (updRes.rowCount !== 1) {
        throw new Error('RESTORE_DRILL_INVALID_STATE: drill record changed during certification');
      }

      const evidenceUpsertSql = stageTimingRow
        ? `INSERT INTO "restore_drill_evidence" (
             "id", "drill_id", "script_duration_seconds",
             "rpo_target_met", "rto_target_met",
             "app_login_verified", "recovery_code_verified",
             "old_session_rejected_verified", "pdf_and_finance_verified",
             "event_timestamp", "created_at", "updated_at"
           ) VALUES (
             $1, $2, $3,
             $4, $5,
             true, true,
             true, true,
             $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
           )
           ON CONFLICT ("drill_id") DO UPDATE SET
             "script_duration_seconds" = EXCLUDED."script_duration_seconds",
             "rpo_target_met" = EXCLUDED."rpo_target_met",
             "rto_target_met" = EXCLUDED."rto_target_met",
             "app_login_verified" = true,
             "recovery_code_verified" = true,
             "old_session_rejected_verified" = true,
             "pdf_and_finance_verified" = true,
             "event_timestamp" = EXCLUDED."event_timestamp",
             "updated_at" = CURRENT_TIMESTAMP`
        : `INSERT INTO "restore_drill_evidence" (
             "id", "drill_id", "script_duration_seconds",
             "rpo_target_met", "rto_target_met",
             "app_login_verified", "recovery_code_verified",
             "old_session_rejected_verified", "pdf_and_finance_verified",
             "event_timestamp", "created_at", "updated_at"
           ) VALUES (
             $1, $2, $3,
             $4, $5,
             true, true,
             true, true,
             $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
           )
           ON CONFLICT ("drill_id") DO UPDATE SET
             "script_duration_seconds" = COALESCE("restore_drill_evidence"."script_duration_seconds", EXCLUDED."script_duration_seconds"),
             "rpo_target_met" = EXCLUDED."rpo_target_met",
             "rto_target_met" = EXCLUDED."rto_target_met",
             "app_login_verified" = true,
             "recovery_code_verified" = true,
             "old_session_rejected_verified" = true,
             "pdf_and_finance_verified" = true,
             "event_timestamp" = EXCLUDED."event_timestamp",
             "updated_at" = CURRENT_TIMESTAMP`;
      await client.query(evidenceUpsertSql, [
        crypto.randomUUID(),
        drillId,
        evidenceScriptDurationSeconds,
        timings.rpoTargetMet,
        timings.rtoTargetMet,
        timings.recoveryCompletedAtDate,
      ]);
      await client.query('COMMIT');

      const responseStage1CompletedAt = stageTimingRow
        ? new Date(stageTimingRow.stage1_completed_at).toISOString()
        : null;
      const responseScriptDurationMs = stageTimingRow
        ? Number(stageTimingRow.script_duration_ms)
        : null;
      const responseScriptDurationSeconds = stageTimingRow
        ? Number(stageTimingRow.script_duration_seconds)
        : legacyEvidenceSeconds;

      return {
        ok: true,
        status: 'VERIFIED',
        drillId,
        backupId: row.backup_id,
        resticSnapshotId: row.restic_snapshot_id,
        snapshotConsistentAt: timings.snapshotConsistentAt,
        incidentAt: timings.incidentAt,
        hostReadyAt: timings.hostReadyAt,
        restoreStartedAt: timings.restoreStartedAt,
        stage1CompletedAt: responseStage1CompletedAt,
        recoveryCompletedAt: timings.recoveryCompletedAt,
        rpoGapMs: timings.rpoGapMs,
        rpoGapSeconds: timings.rpoGapSeconds,
        rpoTargetSeconds: timings.rpoTargetSeconds,
        rpoTargetMet: timings.rpoTargetMet,
        rtoDurationMs: timings.rtoDurationMs,
        rtoDurationSeconds: timings.rtoDurationSeconds,
        rtoTargetSeconds: timings.rtoTargetSeconds,
        rtoTargetMet: timings.rtoTargetMet,
        scriptDurationMs: responseScriptDurationMs,
        scriptDurationSeconds: responseScriptDurationSeconds,
        totalRecoveryElapsedMs: timings.totalRecoveryElapsedMs,
        totalRecoveryElapsedSeconds: timings.totalRecoveryElapsedSeconds,
        appReleaseVersion: verifiedRelease.appReleaseVersion,
        gitRevision: verifiedRelease.gitRevision,
        nextBuildId: verifiedRelease.nextBuildId,
        buildArtifactSha256: verifiedRelease.buildArtifactSha256,
        legacyReleaseMetadataWaived: verifiedRelease.legacyReleaseMetadataWaived,
        appLoginVerified: true,
        recoveryCodeVerified: true,
        oldSessionRejectedVerified: true,
        pdfAndFinanceVerified: true,
        jobsBlockedVerified: true,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } catch (err) {
    const errorCode = sanitizeErrorCode(deriveErrorCode(err));
    if (row && row.status === 'STARTED') {
      await client
        .query(
          `UPDATE "restore_verification_record"
           SET "status" = 'FAILED'::"RestoreDrillStatus", "error_code" = $2
           WHERE "drill_id" = $1 AND "status" = 'STARTED'::"RestoreDrillStatus"`,
          [drillId, errorCode]
        )
        .catch(() => {});
    }
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { errorCode });
  } finally {
    await client.end().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  let cliTargetDbUrl;
  let cliSourceDbUrl;
  let cliResticPassword;
  let cliEscrowPassphrase;
  (async () => {
    if (!resolveEffectiveRestoreMode().effective) {
      throw new Error('RESTORE_MODE_REQUIRED: RESTORE_MODE=true must be explicitly set before running restore');
    }
    const parsed = parseRestoreCliArgs(process.argv.slice(2));
    cliTargetDbUrl = readSecretEnvOrFile('RESTORE_DATABASE_URL', 'RESTORE_DATABASE_URL_FILE');
    cliSourceDbUrl = readSecretEnvOrFile('SOURCE_DATABASE_URL', 'SOURCE_DATABASE_URL_FILE');
    cliResticPassword = readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE');
    cliEscrowPassphrase = readSecretEnvOrFile('KEY_ESCROW_PASSPHRASE', 'KEY_ESCROW_PASSPHRASE_FILE');
    const res = await runCleanRestore({
      targetDbUrl: cliTargetDbUrl,
      sourceDbUrl: cliSourceDbUrl,
      targetStorageRoot: parsed.targetStorageRoot ?? process.env.RESTORE_STORAGE_ROOT,
      sourceStorageRoot: parsed.sourceStorageRoot ?? process.env.SOURCE_STORAGE_ROOT,
      resticRepo: parsed.resticRepo ?? process.env.RESTIC_REPOSITORY,
      resticPassword: cliResticPassword,
      snapshotId: parsed.snapshotId ?? process.env.RESTIC_SNAPSHOT_ID,
      bundleDir: parsed.bundleDir,
      escrowBundlePath: parsed.escrowBundlePath ?? process.env.KEY_ESCROW_BUNDLE_PATH,
      escrowPassphrase: cliEscrowPassphrase,
      drillId: parsed.drillId,
      incidentAt: parsed.incidentAt,
      hostReadyAt: parsed.hostReadyAt,
      allowLegacyMissingReleaseMetadata: parsed.allowLegacyMissingReleaseMetadata,
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  })().catch((err) => {
    const cliSecrets = [
      cliTargetDbUrl,
      cliSourceDbUrl,
      cliResticPassword,
      cliEscrowPassphrase,
      process.env.RESTORE_DATABASE_URL,
      process.env.SOURCE_DATABASE_URL,
      process.env.RESTIC_PASSWORD,
      process.env.KEY_ESCROW_PASSPHRASE,
    ];
    process.stderr.write(
      `${redactSecretsInText(err instanceof Error ? err.message : String(err), cliSecrets)}\n`
    );
    if (err && typeof err === 'object' && err.residualState) {
      process.stderr.write(`RESTORE_RESIDUAL_STATE: ${JSON.stringify(err.residualState)}\n`);
    }
    process.exitCode = 1;
  });
}
