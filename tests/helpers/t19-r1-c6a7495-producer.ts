import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEGACY_C6A7495_COMMIT = 'c6a7495b24daa9fc3313b0e49abcfca275d15239';
export const LEGACY_C6A7495_MIGRATION_COUNT = 52;
export const LEGACY_C6A7495_LATEST_MIGRATION = '20261221010000_t19_restore_drill_evidence';
export const EXCLUDED_LATER_MIGRATION = '20261222000000_t19_restore_stage_metrics';
export const EXCLUDED_LATER_MIGRATIONS: readonly string[] = Object.freeze([
  EXCLUDED_LATER_MIGRATION,
  '20261227000000_add_passkey',
  '20261229000000_add_remembered_browser',
  '20261230000000_t20_reversible_entries',
  '20270102000000_team_identity',
]);

export const LEGACY_C6A7495_PINS = Object.freeze({
  'ops/scripts/run-backup.mjs': '6aca867c6aef18afb10a29692adb754e37116bdd',
  'ops/scripts/backup-lib.mjs': 'ab5b78120ec51ea82db7ffce9365dd401b3a2d73',
  'prisma/migrations': '9eeda6f52ad42f063226dd2598a425073eb953e5',
  'prisma/schema.prisma': '77b0d0c1bbc65994bdcad0bb199aa425e45f8537',
});

export interface LegacyC6a7495FixtureProvenance {
  sourceCommit: string;
  migrationCount: number;
  latestMigrationName: string;
  excludedLaterMigration: string;
  gitObjectIds: Record<string, string>;
  fixtureFiles: Record<string, string>;
}

export interface MaterializedLegacyProducer {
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
        throw new Error(`LEGACY_FIXTURE_SYMLINK_REJECTED: ${fullPath}`);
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
        throw new Error(`LEGACY_FIXTURE_UNEXPECTED_ENTRY: ${fullPath}`);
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
      throw new Error(`LEGACY_FIXTURE_SYMLINK_REJECTED: ${srcPath}`);
    }
    if (stat.isDirectory()) {
      copyDirRecursiveNoSymlink(srcPath, dstPath, new Set());
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    } else {
      throw new Error(`LEGACY_FIXTURE_UNEXPECTED_ENTRY: ${srcPath}`);
    }
  }
}

function hasLegacyCommitInGit(repoRoot: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${LEGACY_C6A7495_COMMIT}^{commit}`], {
      cwd: repoRoot,
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function verifyLegacyC6a7495Provenance(opts?: {
  repoRoot?: string;
  fixtureDir?: string;
  migrationsSourceDir?: string;
  crossCheckGitHistory?: boolean;
}): {
  provenance: LegacyC6a7495FixtureProvenance;
  verifiedObjectIds: Record<string, string>;
  gitHistoryCrossChecked: boolean;
} {
  const repoRoot = path.resolve(opts?.repoRoot ?? process.cwd());
  const fixtureDir = path.resolve(opts?.fixtureDir ?? path.join(repoRoot, 'tests/fixtures/t19-r1-c6a7495'));
  const migrationsSourceDir = path.resolve(
    opts?.migrationsSourceDir ?? path.join(repoRoot, 'prisma/migrations')
  );

  const provPath = path.join(fixtureDir, 'provenance.json');
  const provenance = JSON.parse(fs.readFileSync(provPath, 'utf8')) as LegacyC6a7495FixtureProvenance;
  if (provenance.sourceCommit !== LEGACY_C6A7495_COMMIT) {
    throw new Error(`LEGACY_FIXTURE_COMMIT_MISMATCH: expected ${LEGACY_C6A7495_COMMIT}, got ${provenance.sourceCommit}`);
  }
  if (provenance.migrationCount !== LEGACY_C6A7495_MIGRATION_COUNT) {
    throw new Error(
      `LEGACY_FIXTURE_MIGRATION_COUNT_MISMATCH: expected ${LEGACY_C6A7495_MIGRATION_COUNT}, got ${provenance.migrationCount}`
    );
  }
  if (provenance.latestMigrationName !== LEGACY_C6A7495_LATEST_MIGRATION) {
    throw new Error(
      `LEGACY_FIXTURE_LATEST_MIGRATION_MISMATCH: expected ${LEGACY_C6A7495_LATEST_MIGRATION}, got ${provenance.latestMigrationName}`
    );
  }

  const fixtureMapping: Array<[string, keyof typeof LEGACY_C6A7495_PINS]> = [
    ['run-backup.mjs', 'ops/scripts/run-backup.mjs'],
    ['backup-lib.mjs', 'ops/scripts/backup-lib.mjs'],
    ['schema.prisma', 'prisma/schema.prisma'],
  ];

  const verifiedObjectIds: Record<string, string> = {};

  for (const [fixtureFile, canonicalPath] of fixtureMapping) {
    const filePath = path.join(fixtureDir, fixtureFile);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`LEGACY_FIXTURE_INVALID_FILE: ${filePath}`);
    }
    const bytes = fs.readFileSync(filePath);
    if (bytes.includes(0x0d)) {
      throw new Error(`LEGACY_FIXTURE_CRLF_DETECTED: ${fixtureFile} must retain exact LF bytes`);
    }
    const actualBlob = computeGitBlobSha1(bytes);
    const expectedBlob = LEGACY_C6A7495_PINS[canonicalPath];
    if (actualBlob !== expectedBlob) {
      throw new Error(
        `LEGACY_FIXTURE_BLOB_MISMATCH: ${fixtureFile} expected ${expectedBlob}, got ${actualBlob}`
      );
    }
    verifiedObjectIds[canonicalPath] = actualBlob;
  }

  const excluded = new Set(EXCLUDED_LATER_MIGRATIONS);
  const actualTree = computeGitTreeSha1(migrationsSourceDir, excluded);
  const expectedTree = LEGACY_C6A7495_PINS['prisma/migrations'];
  if (actualTree !== expectedTree) {
    throw new Error(
      `LEGACY_MIGRATIONS_TREE_MISMATCH: expected ${expectedTree}, got ${actualTree}`
    );
  }
  verifiedObjectIds['prisma/migrations'] = actualTree;

  let gitHistoryCrossChecked = false;
  if (opts?.crossCheckGitHistory !== false && hasLegacyCommitInGit(repoRoot)) {
    for (const [canonicalPath, expectedId] of Object.entries(LEGACY_C6A7495_PINS)) {
      const gitId = execFileSync('git', ['rev-parse', `${LEGACY_C6A7495_COMMIT}:${canonicalPath}`], {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      if (gitId !== expectedId) {
        throw new Error(
          `LEGACY_GIT_OBJECT_MISMATCH: ${canonicalPath} expected ${expectedId}, git returned ${gitId}`
        );
      }
    }
    gitHistoryCrossChecked = true;
  }

  return { provenance, verifiedObjectIds, gitHistoryCrossChecked };
}

export function materializeLegacyC6a7495Producer(opts?: {
  repoRoot?: string;
  fixtureDir?: string;
  migrationsSourceDir?: string;
  targetParentDir?: string;
}): MaterializedLegacyProducer {
  const repoRoot = path.resolve(opts?.repoRoot ?? process.cwd());
  const fixtureDir = path.resolve(opts?.fixtureDir ?? path.join(repoRoot, 'tests/fixtures/t19-r1-c6a7495'));
  const migrationsSourceDir = path.resolve(
    opts?.migrationsSourceDir ?? path.join(repoRoot, 'prisma/migrations')
  );

  const { verifiedObjectIds, gitHistoryCrossChecked } = verifyLegacyC6a7495Provenance({
    repoRoot,
    fixtureDir,
    migrationsSourceDir,
  });

  // Materialize under repo test-results/ so Node ESM resolves repo node_modules (pg, etc.) directly.
  const baseParent = path.resolve(opts?.targetParentDir ?? path.join(repoRoot, 'test-results'));
  fs.mkdirSync(baseParent, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(baseParent, 't19-r3-03-prod-'));

  const opsScriptsDir = path.join(rootDir, 'ops', 'scripts');
  const prismaDir = path.join(rootDir, 'prisma');
  const migrationsDir = path.join(prismaDir, 'migrations');
  fs.mkdirSync(opsScriptsDir, { recursive: true });
  fs.mkdirSync(prismaDir, { recursive: true });

  const runBackupPath = path.join(opsScriptsDir, 'run-backup.mjs');
  const backupLibPath = path.join(opsScriptsDir, 'backup-lib.mjs');
  const schemaPath = path.join(prismaDir, 'schema.prisma');
  const prismaConfigPath = path.join(rootDir, 'prisma.config.ts');

  fs.copyFileSync(path.join(fixtureDir, 'run-backup.mjs'), runBackupPath);
  fs.copyFileSync(path.join(fixtureDir, 'backup-lib.mjs'), backupLibPath);
  fs.copyFileSync(path.join(fixtureDir, 'schema.prisma'), schemaPath);

  copyDirRecursiveNoSymlink(migrationsSourceDir, migrationsDir, new Set(EXCLUDED_LATER_MIGRATIONS));

  // Re-verify the materialized tree matches the pinned c6a7495 Git object ID byte-for-byte.
  const materializedTree = computeGitTreeSha1(migrationsDir);
  if (materializedTree !== LEGACY_C6A7495_PINS['prisma/migrations']) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw new Error(
      `LEGACY_MATERIALIZED_TREE_MISMATCH: expected ${LEGACY_C6A7495_PINS['prisma/migrations']}, got ${materializedTree}`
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
