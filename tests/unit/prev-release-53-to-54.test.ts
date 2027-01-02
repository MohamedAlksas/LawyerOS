import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXCLUDED_POST_6C7730E_MIGRATIONS,
  FIXTURE_6C7730E_EXCLUDED_MIGRATIONS,
  PREV_RELEASE_6C7730E_COMMIT,
  PREV_RELEASE_6C7730E_LATEST_MIGRATION,
  PREV_RELEASE_6C7730E_MIGRATION_COUNT,
  PREV_RELEASE_6C7730E_PINS,
  computeGitBlobSha1,
  verifyPrevRelease6c7730eProvenance,
} from '../helpers/prev-release-6c7730e-producer';
import {
  REVIEWED_FORWARD_SAFE_MIGRATIONS,
  verifyAdditiveForwardSafeSql,
} from '../../ops/scripts/release-baseline.mjs';
import {
  assertMigrationPlanUnchanged as assertMigrationPlanUnchangedRaw,
  captureReviewedMigrationPlan as captureReviewedMigrationPlanRaw,
  materializeVerifiedMigrationSnapshot as materializeVerifiedMigrationSnapshotRaw,
  runControlledDestinationUpgrade as runControlledDestinationUpgradeRaw,
  verifyReviewedPendingMigrations as verifyReviewedPendingMigrationsRaw,
} from '../../ops/scripts/run-restore.mjs';

const REPO_ROOT = process.cwd();
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'prev-release-6c7730e');
const PRISMA_DIR = path.join(REPO_ROOT, 'prisma');
const MIGRATIONS_DIR = path.join(PRISMA_DIR, 'migrations');
const SCHEMA_PATH = path.join(PRISMA_DIR, 'schema.prisma');
const PRISMA_CONFIG_PATH = path.join(REPO_ROOT, 'prisma.config.ts');
const PASSKEY_MIGRATION = '20261227000000_add_passkey';
const RECOVERY_MIGRATION = '20261230000000_t20_reversible_entries';
const TEAM_MIGRATION = '20270102000000_team_identity';
const REMEMBERED_BROWSER_MIGRATION = '20261229000000_add_remembered_browser';
const UNREACHABLE_DB_URL = 'postgresql://invalid:invalid@127.0.0.1:1/nonexistent_test';

interface ReviewedMigrationPlan {
  pendingMigrations: string[];
  expectedUpgradedCount: number;
  expectedLatestMigrationName: string;
  appliedMigrationNames: string[];
  migrationsDir: string;
  schemaPath: string;
  prismaConfigPath: string | null;
  inventoryDigest: string;
  schemaSha256: string;
  migrationLockSha256: string | null;
  migrationFiles: Array<{ name: string; sha256: string; bytes: Buffer }>;
  migrationLockBytes: Buffer | null;
  schemaBytes: Buffer;
}

interface MaterializedMigrationSnapshot {
  rootDir: string;
  schemaPath: string;
  migrationsDir: string;
  prismaConfigPath: string;
  inventoryDigest: string;
  cleanup: () => void;
}

const verifyReviewedPendingMigrations = verifyReviewedPendingMigrationsRaw as unknown as (opts: {
  appliedMigrationNames: string[];
  expectedBaseMigrationCount: number;
  expectedBaseLatestMigration: string;
  migrationsDir?: string;
}) => {
  pendingMigrations: string[];
  expectedUpgradedCount: number;
  expectedLatestMigrationName: string;
};

const captureReviewedMigrationPlan = captureReviewedMigrationPlanRaw as unknown as (opts: {
  appliedMigrationNames: string[];
  expectedBaseMigrationCount: number;
  expectedBaseLatestMigration: string;
  migrationsDir?: string;
  schemaPath?: string;
  prismaConfigPath?: string | null;
  errorPrefix?: string;
}) => ReviewedMigrationPlan;

const assertMigrationPlanUnchanged = assertMigrationPlanUnchangedRaw as unknown as (
  plan: ReviewedMigrationPlan
) => void;

const materializeVerifiedMigrationSnapshot = materializeVerifiedMigrationSnapshotRaw as unknown as (
  plan: ReviewedMigrationPlan
) => MaterializedMigrationSnapshot;

const runControlledDestinationUpgrade = runControlledDestinationUpgradeRaw as unknown as (opts: {
  targetDbUrl: string;
  sourceDbUrl?: string | null;
  expectedBaseMigrationCount: number;
  expectedBaseLatestMigration: string;
  migrationsDir?: string;
  allowDbNames?: string[];
  _beforeExecuteMigrationHook?: (ctx: {
    plan: ReviewedMigrationPlan;
    targetDbUrl: string;
    sourceDbUrl: string;
  }) => Promise<void> | void;
}) => Promise<{
  ok: boolean;
  originalSchemaMigrationCount: number;
  originalLatestMigrationName: string;
  destinationSchemaMigrationCount: number;
  destinationLatestMigrationName: string;
  appliedMigrations: string[];
  destinationSchemaUpgraded: boolean;
  validatedMigrationsDir: string;
  executionSourceBound: boolean;
  inventoryDigest: string;
}>;

const RESTORE_MODE_ENV_KEYS = [
  'RESTORE_MODE',
  'LAWOFFICE_SHELL_RESTORE_MODE',
  'LAWOFFICE_RESTORE_MODE_FILE',
  'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
  'LAWOFFICE_RESTORE_MODE_HOST_FILE',
  'LAWOFFICE_ENV_FILE',
] as const;

const createdTempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

function copyFixtureToTemp(): string {
  const tempFixtureDir = makeTempDir('lawoffice-r201-fixture-');
  fs.cpSync(FIXTURE_DIR, tempFixtureDir, { recursive: true });
  return tempFixtureDir;
}

function copyMigrationsToTemp(excludeNames: string[] = []): string {
  const excluded = new Set(excludeNames);
  const tempMigDir = makeTempDir('lawoffice-r201-migs-');
  for (const entry of fs.readdirSync(MIGRATIONS_DIR, { withFileTypes: true })) {
    if (excluded.has(entry.name)) continue;
    fs.cpSync(path.join(MIGRATIONS_DIR, entry.name), path.join(tempMigDir, entry.name), {
      recursive: true,
    });
  }
  return tempMigDir;
}

function copyPrismaWorkspaceToTemp(): {
  rootDir: string;
  prismaDir: string;
  migrationsDir: string;
  schemaPath: string;
  prismaConfigPath: string;
} {
  const rootDir = makeTempDir('lawoffice-r303-prisma-');
  const prismaDir = path.join(rootDir, 'prisma');
  const migrationsDir = path.join(prismaDir, 'migrations');
  const schemaPath = path.join(prismaDir, 'schema.prisma');
  const prismaConfigPath = path.join(rootDir, 'prisma.config.ts');
  fs.mkdirSync(migrationsDir, { recursive: true });
  fs.copyFileSync(SCHEMA_PATH, schemaPath);
  fs.copyFileSync(PRISMA_CONFIG_PATH, prismaConfigPath);
  for (const entry of fs.readdirSync(MIGRATIONS_DIR, { withFileTypes: true })) {
    fs.cpSync(path.join(MIGRATIONS_DIR, entry.name), path.join(migrationsDir, entry.name), {
      recursive: true,
    });
  }
  return { rootDir, prismaDir, migrationsDir, schemaPath, prismaConfigPath };
}

function readOrderedMigrations(migrationsDir: string): string[] {
  return fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(migrationsDir, entry.name, 'migration.sql')))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function globToRegExp(glob: string): RegExp {
  let pattern = '^';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        pattern += '(?:.*/)?';
        i += 3;
      } else {
        pattern += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      pattern += '[^/]*';
      i += 1;
    } else if (ch === '{') {
      const closeIdx = glob.indexOf('}', i);
      if (closeIdx === -1) {
        pattern += '\\{';
        i += 1;
      } else {
        const alts = glob
          .slice(i + 1, closeIdx)
          .split(',')
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        pattern += `(?:${alts.join('|')})`;
        i = closeIdx + 1;
      }
    } else {
      pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  pattern += '$';
  return new RegExp(pattern);
}

afterEach(() => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('R2-01 unit: verifyPrevRelease6c7730eProvenance', () => {
  it('accepts the real repo 6c7730e fixture deterministically with crossCheckGitHistory: false', () => {
    const result = verifyPrevRelease6c7730eProvenance({
      repoRoot: REPO_ROOT,
      crossCheckGitHistory: false,
    });

    expect(result.provenance.sourceCommit).toBe(PREV_RELEASE_6C7730E_COMMIT);
    expect(result.provenance.migrationCount).toBe(PREV_RELEASE_6C7730E_MIGRATION_COUNT);
    expect(result.provenance.migrationCount).toBe(53);
    expect(result.provenance.latestMigrationName).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
    expect(result.provenance.excludedLaterMigrations).toEqual([...FIXTURE_6C7730E_EXCLUDED_MIGRATIONS]);
    expect(EXCLUDED_POST_6C7730E_MIGRATIONS).toEqual([PASSKEY_MIGRATION, REMEMBERED_BROWSER_MIGRATION, RECOVERY_MIGRATION, TEAM_MIGRATION]);
    expect(result.verifiedObjectIds).toEqual(PREV_RELEASE_6C7730E_PINS);
    expect(result.gitHistoryCrossChecked).toBe(false);
  });

  it('accepts the real repo 6c7730e fixture with default options', () => {
    const result = verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT });

    expect(result.provenance.sourceCommit).toBe(PREV_RELEASE_6C7730E_COMMIT);
    expect(result.provenance.migrationCount).toBe(53);
    expect(result.provenance.latestMigrationName).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
    expect(result.verifiedObjectIds).toEqual(PREV_RELEASE_6C7730E_PINS);
    expect(typeof result.gitHistoryCrossChecked).toBe('boolean');
  });

  it('rejects wrong sourceCommit, migrationCount, latestMigrationName, and excludedLaterMigrations', () => {
    const fixtureDir = copyFixtureToTemp();
    const provPath = path.join(fixtureDir, 'provenance.json');
    const baseProv = JSON.parse(fs.readFileSync(provPath, 'utf8')) as Record<string, unknown>;

    fs.writeFileSync(
      provPath,
      JSON.stringify({ ...baseProv, sourceCommit: '0000000000000000000000000000000000000000' })
    );
    expect(() =>
      verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
    ).toThrow(/PREV_RELEASE_FIXTURE_COMMIT_MISMATCH/);

    fs.writeFileSync(provPath, JSON.stringify({ ...baseProv, migrationCount: 52 }));
    expect(() =>
      verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
    ).toThrow(/PREV_RELEASE_FIXTURE_MIGRATION_COUNT_MISMATCH/);

    fs.writeFileSync(
      provPath,
      JSON.stringify({ ...baseProv, latestMigrationName: '20261221010000_t19_restore_drill_evidence' })
    );
    expect(() =>
      verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
    ).toThrow(/PREV_RELEASE_FIXTURE_LATEST_MIGRATION_MISMATCH/);

    fs.writeFileSync(provPath, JSON.stringify({ ...baseProv, excludedLaterMigrations: [] }));
    expect(() =>
      verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
    ).toThrow(/PREV_RELEASE_FIXTURE_EXCLUDED_MIGRATIONS_MISMATCH/);
  });

  it.each(['run-backup.mjs', 'backup-lib.mjs', 'schema.prisma'])(
    'rejects modified fixture file %s',
    (filename) => {
      const fixtureDir = copyFixtureToTemp();
      const targetPath = path.join(fixtureDir, filename);
      const original = fs.readFileSync(targetPath);
      fs.writeFileSync(targetPath, Buffer.concat([original, Buffer.from('\n// tamper\n', 'utf8')]));

      expect(() =>
        verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
      ).toThrow(new RegExp(`PREV_RELEASE_FIXTURE_BLOB_MISMATCH: ${filename.replace('.', '\\.')}`));
    }
  );

  it('rejects CRLF line endings injected into a fixture file', () => {
    const fixtureDir = copyFixtureToTemp();
    const targetPath = path.join(fixtureDir, 'run-backup.mjs');
    const lfText = fs.readFileSync(targetPath, 'utf8');
    expect(lfText).not.toContain('\r');
    fs.writeFileSync(targetPath, lfText.replace(/\n/g, '\r\n'), 'utf8');

    expect(() =>
      verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
    ).toThrow(/PREV_RELEASE_FIXTURE_CRLF_DETECTED: run-backup\.mjs/);
  });

  it('rejects modified SQL inside a copied migrationsSourceDir', () => {
    const migDir = copyMigrationsToTemp();
    const sqlPath = path.join(migDir, PREV_RELEASE_6C7730E_LATEST_MIGRATION, 'migration.sql');
    fs.appendFileSync(sqlPath, '\n-- tampered sql\n', 'utf8');

    expect(() =>
      verifyPrevRelease6c7730eProvenance({
        repoRoot: REPO_ROOT,
        migrationsSourceDir: migDir,
        crossCheckGitHistory: false,
      })
    ).toThrow(/PREV_RELEASE_MIGRATIONS_TREE_MISMATCH/);
  });

  it('rejects an extra unexpected migration inside a copied migrationsSourceDir', () => {
    const migDir = copyMigrationsToTemp();
    const extraDir = path.join(migDir, '20990101000000_unexpected');
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(path.join(extraDir, 'migration.sql'), 'SELECT 1;\n', 'utf8');

    expect(() =>
      verifyPrevRelease6c7730eProvenance({
        repoRoot: REPO_ROOT,
        migrationsSourceDir: migDir,
        crossCheckGitHistory: false,
      })
    ).toThrow(/PREV_RELEASE_MIGRATIONS_TREE_MISMATCH/);
  });

  it('rejects a symlink inside the fixture directory', (ctx) => {
    const fixtureDir = copyFixtureToTemp();
    const realTarget = makeTempDir('lawoffice-r201-symlink-target-');
    const externalFile = path.join(realTarget, 'run-backup.mjs');
    fs.copyFileSync(path.join(fixtureDir, 'run-backup.mjs'), externalFile);
    const linkPath = path.join(fixtureDir, 'run-backup.mjs');
    fs.rmSync(linkPath);

    try {
      fs.symlinkSync(externalFile, linkPath, 'file');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        ctx.skip();
        return;
      }
      throw err;
    }

    expect(() =>
      verifyPrevRelease6c7730eProvenance({ repoRoot: REPO_ROOT, fixtureDir, crossCheckGitHistory: false })
    ).toThrow(/PREV_RELEASE_FIXTURE_INVALID_FILE/);
  });
});

describe('R2-01 unit: verifyReviewedPendingMigrations & runControlledDestinationUpgrade', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      savedEnv[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('validates the real repo 53 -> 57 upgrade plan ending at team identity', () => {
    const repoMigrations = readOrderedMigrations(MIGRATIONS_DIR);
    expect(repoMigrations).toHaveLength(57);
    const base53 = repoMigrations.slice(0, 53);
    expect(base53[52]).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);

    const plan = verifyReviewedPendingMigrations({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
    });

    expect(plan).toEqual({
      pendingMigrations: [PASSKEY_MIGRATION, REMEMBERED_BROWSER_MIGRATION, RECOVERY_MIGRATION, TEAM_MIGRATION],
      expectedUpgradedCount: 57,
      expectedLatestMigrationName: TEAM_MIGRATION,
    });
  });

  it('confirms frozen passkey pin matches repo SQL SHA-256 and Git blob SHA-1, and rejects destructive SQL', () => {
    const pin = REVIEWED_FORWARD_SAFE_MIGRATIONS[PASSKEY_MIGRATION];
    expect(Object.isFrozen(REVIEWED_FORWARD_SAFE_MIGRATIONS)).toBe(true);
    expect(Object.isFrozen(pin)).toBe(true);

    const sqlBytes = fs.readFileSync(path.join(MIGRATIONS_DIR, PASSKEY_MIGRATION, 'migration.sql'));
    const actualSha256 = crypto.createHash('sha256').update(sqlBytes).digest('hex');
    const actualBlobSha = computeGitBlobSha1(sqlBytes);
    expect(actualSha256).toBe(pin.sha256);
    expect(actualBlobSha).toBe(pin.gitBlobSha);

    expect(() =>
      verifyAdditiveForwardSafeSql('DROP TABLE "passkey";', pin)
    ).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
  });

  it('rejects wrong base migration count, wrong latest migration, and out-of-order history', () => {
    const repoMigrations = readOrderedMigrations(MIGRATIONS_DIR);
    const base53 = repoMigrations.slice(0, 53);

    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: base53.slice(0, 52),
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).toThrow(/CONTROLLED_UPGRADE_REJECTED/);

    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: repoMigrations,
        expectedBaseMigrationCount: 54,
        expectedBaseLatestMigration: PASSKEY_MIGRATION,
      })
    ).toThrow(/CONTROLLED_UPGRADE_REJECTED/);

    const wrongLatest = [...base53.slice(0, 52), '20261222000001_wrong_latest'];
    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: wrongLatest,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).toThrow(/CONTROLLED_UPGRADE_REJECTED/);

    const swapped = [...base53];
    const tmp = swapped[0];
    swapped[0] = swapped[1];
    swapped[1] = tmp;
    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: swapped,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).toThrow(/migration history mismatch at index 0/);
  });

  it('rejects an unexpected unreviewed pending migration in a temp copy of prisma/migrations', () => {
    const base53 = readOrderedMigrations(MIGRATIONS_DIR).slice(0, 53);
    const tempMigDir = copyMigrationsToTemp();
    const unreviewedDir = path.join(tempMigDir, '20990101000000_unreviewed');
    fs.mkdirSync(unreviewedDir, { recursive: true });
    fs.writeFileSync(path.join(unreviewedDir, 'migration.sql'), 'CREATE TABLE "nope" ("id" TEXT);\n', 'utf8');

    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: base53,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        migrationsDir: tempMigDir,
      })
    ).toThrow(/missing reviewed forward-safe pin for "20990101000000_unreviewed"/);
  });

  it('rejects modified migration SQL checksum and CRLF tampering in a temp copy of prisma/migrations', () => {
    const base53 = readOrderedMigrations(MIGRATIONS_DIR).slice(0, 53);

    const tempCommentDir = copyMigrationsToTemp();
    const commentSqlPath = path.join(tempCommentDir, PASSKEY_MIGRATION, 'migration.sql');
    fs.appendFileSync(commentSqlPath, '\n-- modified\n', 'utf8');
    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: base53,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        migrationsDir: tempCommentDir,
      })
    ).toThrow(/SHA-256 mismatch/);

    const tempCrlfDir = copyMigrationsToTemp();
    const crlfSqlPath = path.join(tempCrlfDir, PASSKEY_MIGRATION, 'migration.sql');
    const lfSql = fs.readFileSync(crlfSqlPath, 'utf8');
    fs.writeFileSync(crlfSqlPath, lfSql.replace(/\r?\n/g, '\r\n'), 'utf8');
    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: base53,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        migrationsDir: tempCrlfDir,
      })
    ).toThrow(/SHA-256 mismatch/);
  });

  it('rejects a symlinked migration.sql inside a temp copy of prisma/migrations', (ctx) => {
    const base53 = readOrderedMigrations(MIGRATIONS_DIR).slice(0, 53);
    const tempMigDir = copyMigrationsToTemp();
    const extDir = makeTempDir('lawoffice-r201-mig-ext-');
    const extSql = path.join(extDir, 'migration.sql');
    const targetSql = path.join(tempMigDir, PASSKEY_MIGRATION, 'migration.sql');
    fs.copyFileSync(targetSql, extSql);
    fs.rmSync(targetSql);

    try {
      fs.symlinkSync(extSql, targetSql, 'file');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        ctx.skip();
        return;
      }
      throw err;
    }

    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: base53,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        migrationsDir: tempMigDir,
      })
    ).toThrow(/migration\.sql must be a regular non-symlink file/);
  });

  it('runControlledDestinationUpgrade rejects missing RESTORE_MODE before opening any DB connection', async () => {
    await expect(
      runControlledDestinationUpgrade({
        targetDbUrl: UNREACHABLE_DB_URL,
        sourceDbUrl: 'postgresql://invalid:invalid@127.0.0.1:2/other_test',
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).rejects.toThrow(/RESTORE_MODE_REQUIRED/);
  });

  it('runControlledDestinationUpgrade rejects conflicting RESTORE_MODE before opening any DB connection', async () => {
    process.env.RESTORE_MODE = 'true';
    process.env.LAWOFFICE_SHELL_RESTORE_MODE = 'false';

    await expect(
      runControlledDestinationUpgrade({
        targetDbUrl: UNREACHABLE_DB_URL,
        sourceDbUrl: 'postgresql://invalid:invalid@127.0.0.1:2/other_test',
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);
  });

  it('runControlledDestinationUpgrade rejects identical or equivalent source & destination DB URLs before connecting', async () => {
    process.env.RESTORE_MODE = 'true';

    await expect(
      runControlledDestinationUpgrade({
        targetDbUrl: UNREACHABLE_DB_URL,
        sourceDbUrl: UNREACHABLE_DB_URL,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).rejects.toThrow(/UNSAFE_RESTORE_DESTINATION/);

    await expect(
      runControlledDestinationUpgrade({
        targetDbUrl: 'postgresql://invalid:invalid@127.0.0.1:5432/same_test',
        sourceDbUrl: 'postgres://invalid:invalid@127.0.0.1/same_test',
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      })
    ).rejects.toThrow(/UNSAFE_RESTORE_DESTINATION/);
  });
});

describe('R3-02 unit: mandatory sourceDbUrl, URL validation & credential redaction', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      savedEnv[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
      delete process.env[key];
    }
    process.env.RESTORE_MODE = 'true';
  });

  afterEach(() => {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('rejects omitted, undefined, null, empty, and whitespace-only sourceDbUrl with MISSING_SOURCE_DB_URL before connecting', async () => {
    const baseOpts = {
      targetDbUrl: UNREACHABLE_DB_URL,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
    };

    await expect(runControlledDestinationUpgrade(baseOpts)).rejects.toThrow(/MISSING_SOURCE_DB_URL/);
    await expect(
      runControlledDestinationUpgrade({ ...baseOpts, sourceDbUrl: undefined })
    ).rejects.toThrow(/MISSING_SOURCE_DB_URL/);
    await expect(
      runControlledDestinationUpgrade({ ...baseOpts, sourceDbUrl: null })
    ).rejects.toThrow(/MISSING_SOURCE_DB_URL/);
    await expect(
      runControlledDestinationUpgrade({ ...baseOpts, sourceDbUrl: '' })
    ).rejects.toThrow(/MISSING_SOURCE_DB_URL/);
    await expect(
      runControlledDestinationUpgrade({ ...baseOpts, sourceDbUrl: '   \t  ' })
    ).rejects.toThrow(/MISSING_SOURCE_DB_URL/);
  });

  it('rejects malformed sourceDbUrl and targetDbUrl with secret redaction', async () => {
    const secretPw = 'TopSecretSynthPass_R302_9f8e7d6c';
    const malformedCases = [
      { label: 'raw spaces', url: `postgresql://user:${secretPw}@127.0.0.1:5432/db name_test` },
      { label: 'control char', url: `postgresql://user:${secretPw}@127.0.0.1:5432/db\nname_test` },
      { label: 'malformed percent-encoding', url: `postgresql://user:${secretPw}@127.0.0.1:5432/db%ZZ_test` },
      { label: 'bad protocol', url: `mysql://user:${secretPw}@127.0.0.1:3306/db_test` },
      {
        label: 'percent-encoded non-IPv6 host',
        url: `postgresql://user:${secretPw}@local%68ost:5432/db_test`,
      },
      { label: 'query override host', url: `postgresql://user:${secretPw}@127.0.0.1:5432/db_test?host=other` },
      { label: 'query override HOST', url: `postgresql://user:${secretPw}@127.0.0.1:5432/db_test?HOST=other` },
      { label: 'query override port', url: `postgresql://user:${secretPw}@127.0.0.1:5432/db_test?port=5433` },
      {
        label: 'query override hostaddr',
        url: `postgresql://user:${secretPw}@127.0.0.1:5432/db_test?hostaddr=127.0.0.1`,
      },
      { label: 'port 0', url: `postgresql://user:${secretPw}@127.0.0.1:0/db_test` },
      { label: 'port 65536', url: `postgresql://user:${secretPw}@127.0.0.1:65536/db_test` },
      { label: 'port abc', url: `postgresql://user:${secretPw}@127.0.0.1:abc/db_test` },
      { label: 'missing db name slash', url: `postgresql://user:${secretPw}@127.0.0.1:5432/` },
      { label: 'missing db name bare', url: `postgresql://user:${secretPw}@127.0.0.1:5432` },
    ];

    const validOther = 'postgresql://other:other@127.0.0.1:2/other_test';
    for (const tc of malformedCases) {
      let srcErr: unknown = null;
      try {
        await runControlledDestinationUpgrade({
          targetDbUrl: validOther,
          sourceDbUrl: tc.url,
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        });
      } catch (err) {
        srcErr = err;
      }
      const srcMsg = srcErr instanceof Error ? srcErr.message : String(srcErr);
      expect(srcMsg, `sourceDbUrl case "${tc.label}" must fail with INVALID_SOURCE_DB_URL`).toMatch(
        /INVALID_SOURCE_DB_URL/
      );
      expect(srcMsg, `sourceDbUrl case "${tc.label}" must redact secret password`).not.toContain(secretPw);

      let dstErr: unknown = null;
      try {
        await runControlledDestinationUpgrade({
          targetDbUrl: tc.url,
          sourceDbUrl: validOther,
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        });
      } catch (err) {
        dstErr = err;
      }
      const dstMsg = dstErr instanceof Error ? dstErr.message : String(dstErr);
      expect(dstMsg, `targetDbUrl case "${tc.label}" must fail with INVALID_TARGET_DB_URL`).toMatch(
        /INVALID_TARGET_DB_URL/
      );
      expect(dstMsg, `targetDbUrl case "${tc.label}" must redact secret password`).not.toContain(secretPw);
    }
  });

  it('rejects loopback aliases, default/explicit port, scheme aliases, and different credentials targeting same DB', async () => {
    const aliasPairs: Array<[string, string, string]> = [
      [
        'identical URLs',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
      ],
      [
        'localhost vs 127.0.0.1',
        'postgresql://userA:passA@localhost:5432/same_test',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
      ],
      [
        '127.0.0.1 vs [::1]',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
        'postgresql://userA:passA@[::1]:5432/same_test',
      ],
      [
        'default vs explicit port 5432',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
        'postgresql://userA:passA@127.0.0.1/same_test',
      ],
      [
        'postgres:// vs postgresql://',
        'postgres://userA:passA@127.0.0.1:5432/same_test',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
      ],
      [
        'different credentials same target DB',
        'postgresql://userA:passA@127.0.0.1:5432/same_test',
        'postgresql://userB:passB@127.0.0.1:5432/same_test',
      ],
    ];

    for (const [label, targetDbUrl, sourceDbUrl] of aliasPairs) {
      await expect(
        runControlledDestinationUpgrade({
          targetDbUrl,
          sourceDbUrl,
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        }),
        label
      ).rejects.toThrow(/UNSAFE_RESTORE_DESTINATION/);
    }
  });

  it.each(['lawoffice_prod', 'lawoffice_dev', 'postgres'])(
    'rejects protected destination DB name %s with UNSAFE_RESTORE_DESTINATION',
    async (dbName) => {
      await expect(
        runControlledDestinationUpgrade({
          targetDbUrl: `postgresql://invalid:invalid@127.0.0.1:1/${dbName}`,
          sourceDbUrl: 'postgresql://invalid:invalid@127.0.0.1:2/other_source_test',
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        })
      ).rejects.toThrow(/UNSAFE_RESTORE_DESTINATION/);
    }
  );
});

describe('R3-03 unit: migrationsDir override rejection, drift detection & snapshot binding', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      savedEnv[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
      delete process.env[key];
    }
    process.env.RESTORE_MODE = 'true';
  });

  afterEach(() => {
    for (const key of RESTORE_MODE_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('rejects caller-supplied migrationsDir override on runControlledDestinationUpgrade before connecting', async () => {
    const tempMigDir = copyMigrationsToTemp();
    for (const overrideDir of [MIGRATIONS_DIR, tempMigDir]) {
      await expect(
        runControlledDestinationUpgrade({
          targetDbUrl: UNREACHABLE_DB_URL,
          sourceDbUrl: 'postgresql://invalid:invalid@127.0.0.1:2/other_test',
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
          migrationsDir: overrideDir,
        })
      ).rejects.toThrow(/UNSUPPORTED_MIGRATION_SOURCE_OVERRIDE/);
    }
  });

  it('detects every form of post-planning drift via captureReviewedMigrationPlan + assertMigrationPlanUnchanged', () => {
    const base53 = readOrderedMigrations(MIGRATIONS_DIR).slice(0, 53);
    const copy = copyPrismaWorkspaceToTemp();

    const plan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: copy.migrationsDir,
      schemaPath: copy.schemaPath,
      prismaConfigPath: copy.prismaConfigPath,
    });
    expect(plan.inventoryDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(() => assertMigrationPlanUnchanged(plan)).not.toThrow();

    // 1. Post-planning SQL edit
    const sqlEditCopy = copyPrismaWorkspaceToTemp();
    const sqlEditPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: sqlEditCopy.migrationsDir,
      schemaPath: sqlEditCopy.schemaPath,
      prismaConfigPath: sqlEditCopy.prismaConfigPath,
    });
    fs.appendFileSync(path.join(sqlEditCopy.migrationsDir, PASSKEY_MIGRATION, 'migration.sql'), '\n-- drift\n');
    expect(() => assertMigrationPlanUnchanged(sqlEditPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);

    // 2. Added unreviewed migration dir
    const addCopy = copyPrismaWorkspaceToTemp();
    const addPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: addCopy.migrationsDir,
      schemaPath: addCopy.schemaPath,
      prismaConfigPath: addCopy.prismaConfigPath,
    });
    const addedMig = path.join(addCopy.migrationsDir, '20990101000000_added');
    fs.mkdirSync(addedMig, { recursive: true });
    fs.writeFileSync(path.join(addedMig, 'migration.sql'), 'SELECT 1;\n', 'utf8');
    expect(() => assertMigrationPlanUnchanged(addPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);

    // 3. Removed migration dir
    const remCopy = copyPrismaWorkspaceToTemp();
    const remPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: remCopy.migrationsDir,
      schemaPath: remCopy.schemaPath,
      prismaConfigPath: remCopy.prismaConfigPath,
    });
    fs.rmSync(path.join(remCopy.migrationsDir, PASSKEY_MIGRATION), { recursive: true, force: true });
    expect(() => assertMigrationPlanUnchanged(remPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);

    // 4. Empty directory missing migration.sql
    const emptyDirCopy = copyPrismaWorkspaceToTemp();
    const emptyDirPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: emptyDirCopy.migrationsDir,
      schemaPath: emptyDirCopy.schemaPath,
      prismaConfigPath: emptyDirCopy.prismaConfigPath,
    });
    fs.mkdirSync(path.join(emptyDirCopy.migrationsDir, '20990202000000_empty'), { recursive: true });
    expect(() => assertMigrationPlanUnchanged(emptyDirPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);

    // 5. Modified schema.prisma
    const schemaCopy = copyPrismaWorkspaceToTemp();
    const schemaPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: schemaCopy.migrationsDir,
      schemaPath: schemaCopy.schemaPath,
      prismaConfigPath: schemaCopy.prismaConfigPath,
    });
    fs.appendFileSync(schemaCopy.schemaPath, '\n// schema drift\n', 'utf8');
    expect(() => assertMigrationPlanUnchanged(schemaPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);

    // 6. Modified migration_lock.toml
    const lockCopy = copyPrismaWorkspaceToTemp();
    const lockPath = path.join(lockCopy.migrationsDir, 'migration_lock.toml');
    expect(fs.existsSync(lockPath)).toBe(true);
    const lockPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: lockCopy.migrationsDir,
      schemaPath: lockCopy.schemaPath,
      prismaConfigPath: lockCopy.prismaConfigPath,
    });
    fs.appendFileSync(lockPath, '\n# lock drift\n', 'utf8');
    expect(() => assertMigrationPlanUnchanged(lockPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);

    // 7. Unexpected stray file in migrations root
    const strayCopy = copyPrismaWorkspaceToTemp();
    const strayPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: strayCopy.migrationsDir,
      schemaPath: strayCopy.schemaPath,
      prismaConfigPath: strayCopy.prismaConfigPath,
    });
    fs.writeFileSync(path.join(strayCopy.migrationsDir, 'stray.txt'), 'unexpected', 'utf8');
    expect(() => assertMigrationPlanUnchanged(strayPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);
  }, 60_000);

  it('detects symlink replacement after planning via assertMigrationPlanUnchanged', (ctx) => {
    const base53 = readOrderedMigrations(MIGRATIONS_DIR).slice(0, 53);
    const symCopy = copyPrismaWorkspaceToTemp();
    const symPlan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: symCopy.migrationsDir,
      schemaPath: symCopy.schemaPath,
      prismaConfigPath: symCopy.prismaConfigPath,
    });
    const extDir = makeTempDir('lawoffice-r303-symlink-ext-');
    const extSql = path.join(extDir, 'migration.sql');
    const targetSql = path.join(symCopy.migrationsDir, PASSKEY_MIGRATION, 'migration.sql');
    fs.copyFileSync(targetSql, extSql);
    fs.rmSync(targetSql);
    try {
      fs.symlinkSync(extSql, targetSql, 'file');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        ctx.skip();
        return;
      }
      throw err;
    }
    expect(() => assertMigrationPlanUnchanged(symPlan)).toThrow(/MIGRATION_PLAN_DRIFT_DETECTED/);
  });

  it('materializeVerifiedMigrationSnapshot isolates all 57 migrations and binds prisma.config.mjs inside snapshot.rootDir', async () => {
    const repoMigrations = readOrderedMigrations(MIGRATIONS_DIR);
    expect(repoMigrations).toHaveLength(57);
    const base53 = repoMigrations.slice(0, 53);

    const plan = captureReviewedMigrationPlan({
      appliedMigrationNames: base53,
      expectedBaseMigrationCount: 53,
      expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      migrationsDir: MIGRATIONS_DIR,
      schemaPath: SCHEMA_PATH,
      prismaConfigPath: PRISMA_CONFIG_PATH,
    });

    const snapshot = materializeVerifiedMigrationSnapshot(plan);
    const prevDatabaseUrl = process.env.DATABASE_URL;
    try {
      expect(path.basename(snapshot.rootDir)).toMatch(/^lawoffice-mig-exec-/);
      expect(fs.existsSync(snapshot.schemaPath)).toBe(true);
      expect(fs.existsSync(path.join(snapshot.migrationsDir, 'migration_lock.toml'))).toBe(true);
      const snapMigrations = readOrderedMigrations(snapshot.migrationsDir);
      expect(snapMigrations).toEqual(repoMigrations);

      const sentinelDbUrl = 'postgresql://snap:snap@127.0.0.1:54399/snapshot_sentinel_test';
      process.env.DATABASE_URL = sentinelDbUrl;
      const cfgMod = (await import(pathToFileURL(snapshot.prismaConfigPath).href)) as {
        default: {
          schema?: string;
          migrations?: { path?: string };
          datasource?: { url?: string };
        };
      };
      const cfg = cfgMod.default;
      const normSnapRoot = path.resolve(snapshot.rootDir);
      const normRepoRoot = path.resolve(REPO_ROOT);
      expect(cfg.schema).toBe(snapshot.schemaPath);
      expect(cfg.migrations?.path).toBe(snapshot.migrationsDir);
      expect(path.resolve(cfg.schema ?? '').startsWith(normSnapRoot + path.sep)).toBe(true);
      expect(path.resolve(cfg.migrations?.path ?? '').startsWith(normSnapRoot + path.sep)).toBe(true);
      expect(path.resolve(cfg.schema ?? '').startsWith(normRepoRoot + path.sep)).toBe(false);
      expect(path.resolve(cfg.migrations?.path ?? '').startsWith(normRepoRoot + path.sep)).toBe(false);
      expect(cfg.datasource?.url).toBe(sentinelDbUrl);
    } finally {
      if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDatabaseUrl;
      snapshot.cleanup();
    }
    expect(fs.existsSync(snapshot.rootDir)).toBe(false);
  });

  it('verifyReviewedPendingMigrations rejects a migration directory missing migration.sql', () => {
    const base53 = readOrderedMigrations(MIGRATIONS_DIR).slice(0, 53);
    const tempMigDir = copyMigrationsToTemp();
    fs.mkdirSync(path.join(tempMigDir, '20990303000000_no_sql'), { recursive: true });

    expect(() =>
      verifyReviewedPendingMigrations({
        appliedMigrationNames: base53,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        migrationsDir: tempMigDir,
      })
    ).toThrow(/missing migration\.sql/);
  });
});

describe('R2-01 unit: portability, cleanup & CI discovery audit', () => {
  it('ensures producer helper and integration test avoid Windows-only commands, personal paths, and leak-free cleanup', () => {
    const producerPath = path.join(REPO_ROOT, 'tests', 'helpers', 'prev-release-6c7730e-producer.ts');
    const integrationPath = path.join(
      REPO_ROOT,
      'tests',
      'integration',
      'prev-release-53-to-54-recovery.test.ts'
    );

    for (const filePath of [producerPath, integrationPath]) {
      const content = fs.readFileSync(filePath, 'utf8');
      expect(content, `${path.basename(filePath)} must not call npx.cmd`).not.toMatch(/\bnpx\.cmd\b/i);
      expect(content, `${path.basename(filePath)} must not call npm.cmd`).not.toMatch(/\bnpm\.cmd\b/i);
      expect(content, `${path.basename(filePath)} must not invoke powershell`).not.toMatch(/\bpowershell\b/i);
      expect(content, `${path.basename(filePath)} must not embed personal drive paths`).not.toMatch(
        /(?:^|['"\s])[A-Za-z]:[\\/]/m
      );
    }

    const producerSrc = fs.readFileSync(producerPath, 'utf8');
    expect(producerSrc).toContain('cleanup: () =>');
    expect(producerSrc).toContain('fs.rmSync(rootDir, { recursive: true, force: true })');

    const integrationSrc = fs.readFileSync(integrationPath, 'utf8');
    expect(integrationSrc).toContain('afterAll(');
    expect(integrationSrc).toContain('histApp?.cleanup()');
    expect(integrationSrc).toContain('histServer.stop()');
    expect(integrationSrc).toContain('currentServer.stop()');
    expect(integrationSrc).toContain('fs.rmSync(workRoot, { recursive: true, force: true })');
  });

  it('confirms both unit and integration tests match vitest.config.mjs include and are not excluded', () => {
    const vitestConfigSrc = fs.readFileSync(path.join(REPO_ROOT, 'vitest.config.mjs'), 'utf8');
    const includeMatch = /include:\s*\[([^\]]+)\]/.exec(vitestConfigSrc);
    const excludeMatch = /exclude:\s*\[([^\]]+)\]/.exec(vitestConfigSrc);
    expect(includeMatch, 'vitest.config.mjs must define include patterns').not.toBeNull();
    expect(excludeMatch, 'vitest.config.mjs must define exclude patterns').not.toBeNull();

    const extractStrings = (raw: string) =>
      Array.from(raw.matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]);

    const includePatterns = extractStrings(includeMatch![1]);
    const excludePatterns = extractStrings(excludeMatch![1]);
    expect(includePatterns).toContain('tests/**/*.{test,spec}.ts');

    const targetPaths = [
      'tests/unit/prev-release-53-to-54.test.ts',
      'tests/integration/prev-release-53-to-54-recovery.test.ts',
    ];
    for (const relPath of targetPaths) {
      expect(
        includePatterns.some((glob) => globToRegExp(glob).test(relPath)),
        `${relPath} must match vitest include`
      ).toBe(true);
      expect(
        excludePatterns.some((glob) => globToRegExp(glob).test(relPath)),
        `${relPath} must not match vitest exclude`
      ).toBe(false);
    }
  });
});

describe('R2-01 unit: non-brittle runbook guard', () => {
  it('verifies backup-and-recovery.md documents Scenarios A/B/C and removes stale phrases', () => {
    const runbook = fs.readFileSync(
      path.join(REPO_ROOT, 'ops', 'runbooks', 'backup-and-recovery.md'),
      'utf8'
    );

    expect(runbook).toMatch(/Scenario A[^\n]*52\s*[→-]+\s*55/);
    expect(runbook).toMatch(/Scenario B[^\n]*53\s*[→-]+\s*53\s*[→-]+\s*54\s*\/\s*55/);
    expect(runbook).toMatch(/Scenario C[^\n]*54\s*[→-]+\s*54[^\n]*55\s*[→-]+\s*55/);

    expect(runbook).toContain('20261221010000_t19_restore_drill_evidence');
    expect(runbook).toContain('20261222000000_t19_restore_stage_metrics');
    expect(runbook).toContain('20261227000000_add_passkey');
    expect(runbook).toContain('20261229000000_add_remembered_browser');
    expect(runbook).toContain('runControlledDestinationUpgrade');

    expect(runbook).not.toContain('sole pending 53rd migration');
    expect(runbook).not.toContain('re-verify 53 completed migrations');
    expect(runbook).not.toContain('no 54th migration');
  });

  it('verifies operations-upgrade-rollback.md references all 7 pinned forward-safe migrations', () => {
    const runbook = fs.readFileSync(
      path.join(REPO_ROOT, 'ops', 'runbooks', 'operations-upgrade-rollback.md'),
      'utf8'
    );

    expect(runbook).toContain('REVIEWED_FORWARD_SAFE_MIGRATIONS');
    const pinnedNames = Object.keys(REVIEWED_FORWARD_SAFE_MIGRATIONS);
    expect(pinnedNames).toHaveLength(7);
    for (const name of pinnedNames) {
      expect(runbook, `operations-upgrade-rollback.md must reference ${name}`).toContain(name);
    }
  });
});
