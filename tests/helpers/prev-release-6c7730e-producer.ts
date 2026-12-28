import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PREV_RELEASE_6C7730E_COMMIT = '6c7730efc91d7426cde98342d5bc3320be066b2e';
export const PREV_RELEASE_6C7730E_MIGRATION_COUNT = 53;
export const PREV_RELEASE_6C7730E_LATEST_MIGRATION = '20261222000000_t19_restore_stage_metrics';
export const EXCLUDED_POST_6C7730E_MIGRATIONS: readonly string[] = Object.freeze([
  '20261227000000_add_passkey',
]);

export const PREV_RELEASE_6C7730E_PINS = Object.freeze({
  'ops/scripts/run-backup.mjs': '876eda60d85d5e769bd5348a8a270dc533a34360',
  'ops/scripts/backup-lib.mjs': '1a82be0e494f0a2a64003e20458f92b2c47bc6db',
  'prisma/migrations': 'b7611453d74b471c84013f663b07573f072fb390',
  'prisma/schema.prisma': 'cf202b02f0e953d92ec95e497c2c7bffdcb4ad2b',
});

export interface PrevRelease6c7730eFixtureProvenance {
  sourceCommit: string;
  migrationCount: number;
  latestMigrationName: string;
  excludedLaterMigrations: string[];
  gitObjectIds: Record<string, string>;
  fixtureFiles: Record<string, string>;
}

export interface MaterializedPrevReleaseProducer {
  rootDir: string;
  opsScriptsDir: string;
  runBackupPath: string;
  backupLibPath: string;
  prismaDir: string;
  schemaPath: string;
  migrationsDir: string;
  prismaConfigPath: string;
  gitHistoryCrossChecked: boolean;
  verifiedObjectIds: Record<string, string>;
  cleanup: () => void;
}

export function computeGitBlobSha1(bytes: Buffer): string {
  return crypto
    .createHash('sha1')
    .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
    .update(bytes)
    .digest('hex');
}

export function computeGitTreeSha1(dirPath: string, excludeTopLevelNames: Set<string> = new Set()): string {
  function walk(currentDir: string, isRoot: boolean): string {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    const records: Array<{ name: string; sortKey: string; mode: string; sha: Buffer }> = [];

    for (const entry of entries) {
      if (isRoot && excludeTopLevelNames.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`PREV_RELEASE_FIXTURE_SYMLINK_REJECTED: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        const subHex = walk(fullPath, false);
        records.push({
          name: entry.name,
          sortKey: `${entry.name}/`,
          mode: '40000',
          sha: Buffer.from(subHex, 'hex'),
        });
      } else if (stat.isFile()) {
        const blobHex = computeGitBlobSha1(fs.readFileSync(fullPath));
        records.push({
          name: entry.name,
          sortKey: entry.name,
          mode: '100644',
          sha: Buffer.from(blobHex, 'hex'),
        });
      } else {
        throw new Error(`PREV_RELEASE_FIXTURE_UNEXPECTED_ENTRY: ${fullPath}`);
      }
    }

    records.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const body = Buffer.concat(
      records.map((r) => Buffer.concat([Buffer.from(`${r.mode} ${r.name}\0`, 'utf8'), r.sha]))
    );
    return crypto
      .createHash('sha1')
      .update(Buffer.from(`tree ${body.length}\0`, 'utf8'))
      .update(body)
      .digest('hex');
  }

  return walk(dirPath, true);
}

function copyDirRecursiveNoSymlink(srcDir: string, dstDir: string, excludeTopLevel: Set<string>): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (excludeTopLevel.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const stat = fs.lstatSync(srcPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`PREV_RELEASE_FIXTURE_SYMLINK_REJECTED: ${srcPath}`);
    }
    if (stat.isDirectory()) {
      copyDirRecursiveNoSymlink(srcPath, dstPath, new Set());
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    } else {
      throw new Error(`PREV_RELEASE_FIXTURE_UNEXPECTED_ENTRY: ${srcPath}`);
    }
  }
}

function hasPrevReleaseCommitInGit(repoRoot: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${PREV_RELEASE_6C7730E_COMMIT}^{commit}`], {
      cwd: repoRoot,
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function verifyPrevRelease6c7730eProvenance(opts?: {
  repoRoot?: string;
  fixtureDir?: string;
  migrationsSourceDir?: string;
  crossCheckGitHistory?: boolean;
}): {
  provenance: PrevRelease6c7730eFixtureProvenance;
  verifiedObjectIds: Record<string, string>;
  gitHistoryCrossChecked: boolean;
} {
  const repoRoot = path.resolve(opts?.repoRoot ?? process.cwd());
  const fixtureDir = path.resolve(opts?.fixtureDir ?? path.join(repoRoot, 'tests/fixtures/prev-release-6c7730e'));
  const migrationsSourceDir = path.resolve(
    opts?.migrationsSourceDir ?? path.join(repoRoot, 'prisma/migrations')
  );

  const provPath = path.join(fixtureDir, 'provenance.json');
  const provStat = fs.lstatSync(provPath);
  if (provStat.isSymbolicLink() || !provStat.isFile()) {
    throw new Error(`PREV_RELEASE_FIXTURE_INVALID_FILE: ${provPath}`);
  }
  const provenance = JSON.parse(fs.readFileSync(provPath, 'utf8')) as PrevRelease6c7730eFixtureProvenance;
  if (provenance.sourceCommit !== PREV_RELEASE_6C7730E_COMMIT) {
    throw new Error(
      `PREV_RELEASE_FIXTURE_COMMIT_MISMATCH: expected ${PREV_RELEASE_6C7730E_COMMIT}, got ${provenance.sourceCommit}`
    );
  }
  if (provenance.migrationCount !== PREV_RELEASE_6C7730E_MIGRATION_COUNT) {
    throw new Error(
      `PREV_RELEASE_FIXTURE_MIGRATION_COUNT_MISMATCH: expected ${PREV_RELEASE_6C7730E_MIGRATION_COUNT}, got ${provenance.migrationCount}`
    );
  }
  if (provenance.latestMigrationName !== PREV_RELEASE_6C7730E_LATEST_MIGRATION) {
    throw new Error(
      `PREV_RELEASE_FIXTURE_LATEST_MIGRATION_MISMATCH: expected ${PREV_RELEASE_6C7730E_LATEST_MIGRATION}, got ${provenance.latestMigrationName}`
    );
  }
  if (
    !Array.isArray(provenance.excludedLaterMigrations) ||
    provenance.excludedLaterMigrations.length !== EXCLUDED_POST_6C7730E_MIGRATIONS.length ||
    !provenance.excludedLaterMigrations.every((m, i) => m === EXCLUDED_POST_6C7730E_MIGRATIONS[i])
  ) {
    throw new Error('PREV_RELEASE_FIXTURE_EXCLUDED_MIGRATIONS_MISMATCH');
  }

  const fixtureMapping: Array<[string, keyof typeof PREV_RELEASE_6C7730E_PINS]> = [
    ['run-backup.mjs', 'ops/scripts/run-backup.mjs'],
    ['backup-lib.mjs', 'ops/scripts/backup-lib.mjs'],
    ['schema.prisma', 'prisma/schema.prisma'],
  ];

  if (
    !provenance.gitObjectIds ||
    typeof provenance.gitObjectIds !== 'object' ||
    Array.isArray(provenance.gitObjectIds)
  ) {
    throw new Error('PREV_RELEASE_FIXTURE_OBJECT_IDS_MISMATCH: missing gitObjectIds map');
  }
  const expectedPinKeys = Object.keys(PREV_RELEASE_6C7730E_PINS).sort();
  const actualPinKeys = Object.keys(provenance.gitObjectIds).sort();
  if (
    actualPinKeys.length !== expectedPinKeys.length ||
    !actualPinKeys.every((k, i) => k === expectedPinKeys[i])
  ) {
    throw new Error('PREV_RELEASE_FIXTURE_OBJECT_IDS_MISMATCH: gitObjectIds keys mismatch');
  }
  for (const [canonicalPath, expectedId] of Object.entries(PREV_RELEASE_6C7730E_PINS)) {
    if (provenance.gitObjectIds[canonicalPath] !== expectedId) {
      throw new Error(
        `PREV_RELEASE_FIXTURE_OBJECT_IDS_MISMATCH: ${canonicalPath} expected ${expectedId}, got ${String(provenance.gitObjectIds[canonicalPath])}`
      );
    }
  }

  if (
    !provenance.fixtureFiles ||
    typeof provenance.fixtureFiles !== 'object' ||
    Array.isArray(provenance.fixtureFiles)
  ) {
    throw new Error('PREV_RELEASE_FIXTURE_FILES_MISMATCH: missing fixtureFiles map');
  }
  const expectedFixtureKeys = fixtureMapping.map(([f]) => f).sort();
  const actualFixtureKeys = Object.keys(provenance.fixtureFiles).sort();
  if (
    actualFixtureKeys.length !== expectedFixtureKeys.length ||
    !actualFixtureKeys.every((k, i) => k === expectedFixtureKeys[i])
  ) {
    throw new Error('PREV_RELEASE_FIXTURE_FILES_MISMATCH: fixtureFiles keys mismatch');
  }
  for (const [fixtureFile, canonicalPath] of fixtureMapping) {
    const expectedBlob = PREV_RELEASE_6C7730E_PINS[canonicalPath];
    if (provenance.fixtureFiles[fixtureFile] !== expectedBlob) {
      throw new Error(
        `PREV_RELEASE_FIXTURE_FILES_MISMATCH: ${fixtureFile} expected ${expectedBlob}, got ${String(provenance.fixtureFiles[fixtureFile])}`
      );
    }
  }

  const verifiedObjectIds: Record<string, string> = {};

  for (const [fixtureFile, canonicalPath] of fixtureMapping) {
    const filePath = path.join(fixtureDir, fixtureFile);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`PREV_RELEASE_FIXTURE_INVALID_FILE: ${filePath}`);
    }
    const bytes = fs.readFileSync(filePath);
    if (bytes.includes(0x0d)) {
      throw new Error(`PREV_RELEASE_FIXTURE_CRLF_DETECTED: ${fixtureFile} must retain exact LF bytes`);
    }
    const actualBlob = computeGitBlobSha1(bytes);
    const expectedBlob = PREV_RELEASE_6C7730E_PINS[canonicalPath];
    if (actualBlob !== expectedBlob) {
      throw new Error(
        `PREV_RELEASE_FIXTURE_BLOB_MISMATCH: ${fixtureFile} expected ${expectedBlob}, got ${actualBlob}`
      );
    }
    verifiedObjectIds[canonicalPath] = actualBlob;
  }

  const excluded = new Set(EXCLUDED_POST_6C7730E_MIGRATIONS);
  const actualTree = computeGitTreeSha1(migrationsSourceDir, excluded);
  const expectedTree = PREV_RELEASE_6C7730E_PINS['prisma/migrations'];
  if (actualTree !== expectedTree) {
    throw new Error(
      `PREV_RELEASE_MIGRATIONS_TREE_MISMATCH: expected ${expectedTree}, got ${actualTree}`
    );
  }
  verifiedObjectIds['prisma/migrations'] = actualTree;

  let gitHistoryCrossChecked = false;
  if (opts?.crossCheckGitHistory !== false && hasPrevReleaseCommitInGit(repoRoot)) {
    for (const [canonicalPath, expectedId] of Object.entries(PREV_RELEASE_6C7730E_PINS)) {
      const gitId = execFileSync('git', ['rev-parse', `${PREV_RELEASE_6C7730E_COMMIT}:${canonicalPath}`], {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      if (gitId !== expectedId) {
        throw new Error(
          `PREV_RELEASE_GIT_OBJECT_MISMATCH: ${canonicalPath} expected ${expectedId}, git returned ${gitId}`
        );
      }
    }
    gitHistoryCrossChecked = true;
  }

  return { provenance, verifiedObjectIds, gitHistoryCrossChecked };
}

export function materializePrevRelease6c7730eProducer(opts?: {
  repoRoot?: string;
  fixtureDir?: string;
  migrationsSourceDir?: string;
  targetParentDir?: string;
}): MaterializedPrevReleaseProducer {
  const repoRoot = path.resolve(opts?.repoRoot ?? process.cwd());
  const fixtureDir = path.resolve(opts?.fixtureDir ?? path.join(repoRoot, 'tests/fixtures/prev-release-6c7730e'));
  const migrationsSourceDir = path.resolve(
    opts?.migrationsSourceDir ?? path.join(repoRoot, 'prisma/migrations')
  );

  const { verifiedObjectIds, gitHistoryCrossChecked } = verifyPrevRelease6c7730eProvenance({
    repoRoot,
    fixtureDir,
    migrationsSourceDir,
  });

  // Materialize under repo test-results/ so Node ESM resolves repo node_modules (pg, etc.) directly.
  const baseParent = path.resolve(opts?.targetParentDir ?? path.join(repoRoot, 'test-results'));
  fs.mkdirSync(baseParent, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(baseParent, 'r2-01-6c7730e-prod-'));

  const opsScriptsDir = path.join(rootDir, 'ops', 'scripts');
  const prismaDir = path.join(rootDir, 'prisma');
  const migrationsDir = path.join(prismaDir, 'migrations');
  const runBackupPath = path.join(opsScriptsDir, 'run-backup.mjs');
  const backupLibPath = path.join(opsScriptsDir, 'backup-lib.mjs');
  const schemaPath = path.join(prismaDir, 'schema.prisma');
  const prismaConfigPath = path.join(rootDir, 'prisma.config.ts');

  try {
    fs.mkdirSync(opsScriptsDir, { recursive: true });
    fs.mkdirSync(prismaDir, { recursive: true });

    fs.copyFileSync(path.join(fixtureDir, 'run-backup.mjs'), runBackupPath);
    fs.copyFileSync(path.join(fixtureDir, 'backup-lib.mjs'), backupLibPath);
    fs.copyFileSync(path.join(fixtureDir, 'schema.prisma'), schemaPath);

    copyDirRecursiveNoSymlink(migrationsSourceDir, migrationsDir, new Set(EXCLUDED_POST_6C7730E_MIGRATIONS));

    // Re-verify the materialized tree matches the pinned 6c7730e Git object ID byte-for-byte.
    const materializedTree = computeGitTreeSha1(migrationsDir);
    if (materializedTree !== PREV_RELEASE_6C7730E_PINS['prisma/migrations']) {
      throw new Error(
        `PREV_RELEASE_MATERIALIZED_TREE_MISMATCH: expected ${PREV_RELEASE_6C7730E_PINS['prisma/migrations']}, got ${materializedTree}`
      );
    }

    fs.writeFileSync(
      prismaConfigPath,
      [
        "import { defineConfig } from 'prisma/config';",
        'export default defineConfig({',
        '  datasource: {',
        '    url: process.env.DATABASE_URL,',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8'
    );
  } catch (err) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }

  return {
    rootDir,
    opsScriptsDir,
    runBackupPath,
    backupLibPath,
    prismaDir,
    schemaPath,
    migrationsDir,
    prismaConfigPath,
    gitHistoryCrossChecked,
    verifiedObjectIds,
    cleanup: () => {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
