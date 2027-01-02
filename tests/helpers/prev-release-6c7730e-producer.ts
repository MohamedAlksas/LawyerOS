import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PREV_RELEASE_6C7730E_COMMIT = '6c7730efc91d7426cde98342d5bc3320be066b2e';
export const PREV_RELEASE_6C7730E_TREE_HASH = '5c92b12eb840801bbc3ba0e62e24790cf9c49aae';
export const PREV_RELEASE_6C7730E_APP_RELEASE_VERSION = 'rel-0.1.0-6c7730efc91d';
export const PREV_RELEASE_6C7730E_MIGRATION_COUNT = 53;
export const PREV_RELEASE_6C7730E_LATEST_MIGRATION = '20261222000000_t19_restore_stage_metrics';
export const FIXTURE_6C7730E_EXCLUDED_MIGRATIONS: readonly string[] = Object.freeze([
  '20261227000000_add_passkey',
]);
export const EXCLUDED_POST_6C7730E_MIGRATIONS: readonly string[] = Object.freeze([
  '20261227000000_add_passkey',
  '20261229000000_add_remembered_browser',
  '20261230000000_t20_reversible_entries',
  '20270102000000_team_identity',
]);

export const PREV_RELEASE_6C7730E_PINS = Object.freeze({
  'ops/scripts/run-backup.mjs': '876eda60d85d5e769bd5348a8a270dc533a34360',
  'ops/scripts/backup-lib.mjs': '1a82be0e494f0a2a64003e20458f92b2c47bc6db',
  'prisma/migrations': 'b7611453d74b471c84013f663b07573f072fb390',
  'prisma/schema.prisma': 'cf202b02f0e953d92ec95e497c2c7bffdcb4ad2b',
});

export const PREV_RELEASE_6C7730E_APP_PINS = Object.freeze({
  'prisma/migrations': 'b7611453d74b471c84013f663b07573f072fb390',
  'prisma/schema.prisma': 'cf202b02f0e953d92ec95e497c2c7bffdcb4ad2b',
  'ops/scripts/run-backup.mjs': '876eda60d85d5e769bd5348a8a270dc533a34360',
  'ops/scripts/backup-lib.mjs': '1a82be0e494f0a2a64003e20458f92b2c47bc6db',
  'ops/scripts/write-build-release-identity.mjs': 'd23640de10400d993739cc16eff9a34cdece83e6',
  'src/lib/release-identity.ts': '9ea0efd70df1218c6681949bf78434a04c9fda33',
  'src/app/api/operations/status/route.ts': 'ae7d089ca9a113aee0824821fe66cc0518bae7f5',
  'package.json': 'd306fda04dc702ef1d87ad8ea036d8d5627c0013',
  'package-lock.json': 'c00039643243a142385f182937ba6a2671ba35f0',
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
    provenance.excludedLaterMigrations.length !== FIXTURE_6C7730E_EXCLUDED_MIGRATIONS.length ||
    !provenance.excludedLaterMigrations.every((m, i) => m === FIXTURE_6C7730E_EXCLUDED_MIGRATIONS[i])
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

export interface PrevReleaseBuildIdentity {
  schemaVersion: number;
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId: string;
  buildArtifactSha256: string;
  hashedFiles: string[];
  builtAtUtc: string | null;
}

export interface MaterializedPrevReleaseApp {
  rootDir: string;
  runBackupPath: string;
  backupLibPath: string;
  prismaConfigPath: string;
  schemaPath: string;
  migrationsDir: string;
  releaseIdentity: PrevReleaseBuildIdentity;
  sourceTreeHash: string;
  candidateTreeHash: string;
  verifiedAppPins: Record<string, string>;
  cleanup: () => void;
}

const GIT_OS_ALLOWLISTED_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'LANG',
  'LC_ALL',
];

const NPM_ALLOWLISTED_ENV_KEYS: readonly string[] = [
  ...GIT_OS_ALLOWLISTED_ENV_KEYS,
  'npm_config_cache',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'CI',
];

function pickAllowlistedEnv(keys: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const key of keys) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      const lower = key.toLowerCase();
      if (process.platform === 'win32' && seenLower.has(lower)) {
        continue;
      }
      seenLower.add(lower);
      env[key] = val;
    }
  }
  return env;
}

function buildAllowlistedBuildEnv(): NodeJS.ProcessEnv {
  return pickAllowlistedEnv(NPM_ALLOWLISTED_ENV_KEYS) as NodeJS.ProcessEnv;
}

function locatePortableNpmCli(): string {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `PREV_RELEASE_NPM_CLI_NOT_FOUND: unable to locate npm-cli.js next to Node binary (checked ${candidates.join(', ')})`
  );
}

function ensurePrevReleaseCommitAvailable(repoRoot: string, allowGitFetch: boolean): void {
  if (hasPrevReleaseCommitInGit(repoRoot)) {
    return;
  }
  if (!allowGitFetch) {
    throw new Error(
      `PREV_RELEASE_COMMIT_MISSING: commit ${PREV_RELEASE_6C7730E_COMMIT} is absent and allowGitFetch is false`
    );
  }
  execFileSync(
    'git',
    ['fetch', '--no-tags', '--depth=1', 'origin', PREV_RELEASE_6C7730E_COMMIT],
    {
      cwd: repoRoot,
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    }
  );
  if (!hasPrevReleaseCommitInGit(repoRoot)) {
    throw new Error(
      `PREV_RELEASE_COMMIT_FETCH_FAILED: commit ${PREV_RELEASE_6C7730E_COMMIT} still absent after fetch`
    );
  }
}

function verifyPrevReleaseGitObjects(repoRoot: string): Record<string, string> {
  const resolvedCommit = execFileSync(
    'git',
    ['rev-parse', '--verify', `${PREV_RELEASE_6C7730E_COMMIT}^{commit}`],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    }
  ).trim();
  if (resolvedCommit !== PREV_RELEASE_6C7730E_COMMIT) {
    throw new Error(
      `PREV_RELEASE_COMMIT_MISMATCH: expected ${PREV_RELEASE_6C7730E_COMMIT}, got ${resolvedCommit}`
    );
  }

  const resolvedTree = execFileSync(
    'git',
    ['rev-parse', `${PREV_RELEASE_6C7730E_COMMIT}^{tree}`],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    }
  ).trim();
  if (resolvedTree !== PREV_RELEASE_6C7730E_TREE_HASH) {
    throw new Error(
      `PREV_RELEASE_TREE_MISMATCH: expected ${PREV_RELEASE_6C7730E_TREE_HASH}, got ${resolvedTree}`
    );
  }

  const verified: Record<string, string> = {};
  for (const [relPath, expectedId] of Object.entries(PREV_RELEASE_6C7730E_APP_PINS)) {
    const gitId = execFileSync('git', ['rev-parse', `${PREV_RELEASE_6C7730E_COMMIT}:${relPath}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    if (gitId !== expectedId) {
      throw new Error(
        `PREV_RELEASE_APP_GIT_OBJECT_MISMATCH: ${relPath} expected ${expectedId}, git returned ${gitId}`
      );
    }
    verified[relPath] = gitId;
  }

  return verified;
}

function checkoutCommitToIsolatedDir(repoRoot: string, commitSha: string, targetDir: string): void {
  const tempIndexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r301-index-'));
  const tempIndexPath = path.join(tempIndexDir, 'index');
  const gitEnv: NodeJS.ProcessEnv = {
    ...pickAllowlistedEnv(GIT_OS_ALLOWLISTED_ENV_KEYS),
    GIT_INDEX_FILE: tempIndexPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  } as unknown as NodeJS.ProcessEnv;
  const prefixPosix = `${path.resolve(targetDir).replace(/\\/g, '/').replace(/\/+$/, '')}/`;

  try {
    execFileSync('git', ['read-tree', commitSha], {
      cwd: repoRoot,
      env: gitEnv,
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    });
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout-index', '-a', `--prefix=${prefixPosix}`],
      {
        cwd: repoRoot,
        env: gitEnv,
        stdio: 'pipe',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
      }
    );
  } finally {
    fs.rmSync(tempIndexDir, { recursive: true, force: true });
  }
}

export async function materializeAndBuildPrevRelease6c7730eApp(opts?: {
  repoRoot?: string;
  allowGitFetch?: boolean;
  targetParentDir?: string;
}): Promise<MaterializedPrevReleaseApp> {
  const repoRoot = path.resolve(opts?.repoRoot ?? process.cwd());
  const allowGitFetch = opts?.allowGitFetch !== false;

  ensurePrevReleaseCommitAvailable(repoRoot, allowGitFetch);
  const verifiedAppPins = verifyPrevReleaseGitObjects(repoRoot);

  const baseParent = path.resolve(opts?.targetParentDir ?? os.tmpdir());
  fs.mkdirSync(baseParent, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(baseParent, 'lawoffice-r301-6c7730e-app-'));

  const runBackupPath = path.join(rootDir, 'ops', 'scripts', 'run-backup.mjs');
  const backupLibPath = path.join(rootDir, 'ops', 'scripts', 'backup-lib.mjs');
  const prismaConfigPath = path.join(rootDir, 'prisma.config.ts');
  const schemaPath = path.join(rootDir, 'prisma', 'schema.prisma');
  const migrationsDir = path.join(rootDir, 'prisma', 'migrations');
  const writeIdentityScriptPath = path.join(
    rootDir,
    'ops',
    'scripts',
    'write-build-release-identity.mjs'
  );

  try {
    checkoutCommitToIsolatedDir(repoRoot, PREV_RELEASE_6C7730E_COMMIT, rootDir);

    // Verify extracted files on disk BEFORE installing dependencies or building.
    const migrationNames = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          fs.existsSync(path.join(migrationsDir, entry.name, 'migration.sql'))
      )
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    if (migrationNames.length !== PREV_RELEASE_6C7730E_MIGRATION_COUNT) {
      throw new Error(
        `PREV_RELEASE_APP_MIGRATION_COUNT_MISMATCH: expected ${PREV_RELEASE_6C7730E_MIGRATION_COUNT}, got ${migrationNames.length}`
      );
    }
    const latestMigration = migrationNames[migrationNames.length - 1];
    if (latestMigration !== PREV_RELEASE_6C7730E_LATEST_MIGRATION) {
      throw new Error(
        `PREV_RELEASE_APP_LATEST_MIGRATION_MISMATCH: expected ${PREV_RELEASE_6C7730E_LATEST_MIGRATION}, got ${latestMigration}`
      );
    }
    for (const excludedMig of EXCLUDED_POST_6C7730E_MIGRATIONS) {
      if (migrationNames.includes(excludedMig) || fs.existsSync(path.join(migrationsDir, excludedMig))) {
        throw new Error(`PREV_RELEASE_APP_EXCLUDED_MIGRATION_PRESENT: ${excludedMig}`);
      }
    }

    const actualMigrationsTree = computeGitTreeSha1(migrationsDir);
    if (actualMigrationsTree !== PREV_RELEASE_6C7730E_APP_PINS['prisma/migrations']) {
      throw new Error(
        `PREV_RELEASE_APP_MIGRATIONS_TREE_MISMATCH: expected ${PREV_RELEASE_6C7730E_APP_PINS['prisma/migrations']}, got ${actualMigrationsTree}`
      );
    }

    const pkgPath = path.join(rootDir, 'package.json');
    const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    if (
      (pkgJson.dependencies && Object.hasOwn(pkgJson.dependencies, '@better-auth/passkey')) ||
      (pkgJson.devDependencies && Object.hasOwn(pkgJson.devDependencies, '@better-auth/passkey'))
    ) {
      throw new Error('PREV_RELEASE_APP_UNEXPECTED_PASSKEY_DEP: package.json must not depend on @better-auth/passkey');
    }

    const schemaText = fs.readFileSync(schemaPath, 'utf8');
    if (/\bmodel\s+Passkey\b/.test(schemaText)) {
      throw new Error('PREV_RELEASE_APP_UNEXPECTED_PASSKEY_MODEL: prisma/schema.prisma must not define model Passkey');
    }

    for (const [relPath, expectedId] of Object.entries(PREV_RELEASE_6C7730E_APP_PINS)) {
      if (relPath === 'prisma/migrations') continue;
      const fullPath = path.join(rootDir, relPath);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`PREV_RELEASE_APP_INVALID_FILE: ${relPath}`);
      }
      const actualBlob = computeGitBlobSha1(fs.readFileSync(fullPath));
      if (actualBlob !== expectedId) {
        throw new Error(
          `PREV_RELEASE_APP_BLOB_MISMATCH: ${relPath} expected ${expectedId}, got ${actualBlob}`
        );
      }
    }

    const releaseBaselineMod = (await import(
      pathToFileURL(path.join(repoRoot, 'ops', 'scripts', 'release-baseline.mjs')).href
    )) as { computeDirectoryBuildHash: (dirPath: string) => string };

    const sourceTreeHash = releaseBaselineMod.computeDirectoryBuildHash(rootDir);
    const candidateTreeHash = releaseBaselineMod.computeDirectoryBuildHash(repoRoot);
    if (sourceTreeHash === candidateTreeHash) {
      throw new Error(
        `PREV_RELEASE_APP_IDENTICAL_TREE_HASH: historical sourceTreeHash matches candidateTreeHash (${sourceTreeHash})`
      );
    }

    // Install historical dependencies strictly from 6c7730e's package-lock.json.
    const npmCliPath = locatePortableNpmCli();
    const baseBuildEnv = buildAllowlistedBuildEnv();
    execFileSync(
      process.execPath,
      [npmCliPath, 'ci', '--prefer-offline', '--no-audit', '--no-fund'],
      {
        cwd: rootDir,
        env: baseBuildEnv,
        stdio: 'pipe',
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
        timeout: 240_000,
      }
    );

    // Run genuine historical Next.js production build.
    const nextBinPath = path.join(rootDir, 'node_modules', 'next', 'dist', 'bin', 'next');
    if (!fs.existsSync(nextBinPath)) {
      throw new Error(`PREV_RELEASE_APP_NEXT_BIN_MISSING: ${nextBinPath}`);
    }
    execFileSync(process.execPath, [nextBinPath, 'build'], {
      cwd: rootDir,
      env: {
        ...baseBuildEnv,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        NEXT_PHASE: 'phase-production-build',
      },
      stdio: 'pipe',
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
      timeout: 300_000,
    });

    // Generate genuine historical release identity using 6c7730e's own script.
    execFileSync(
      process.execPath,
      [writeIdentityScriptPath, '--app-dir', rootDir, '--git-revision', PREV_RELEASE_6C7730E_COMMIT],
      {
        cwd: rootDir,
        env: {
          ...baseBuildEnv,
          NODE_ENV: 'production',
        },
        stdio: 'pipe',
        encoding: 'utf8',
        maxBuffer: 5 * 1024 * 1024,
        windowsHide: true,
        timeout: 30_000,
      }
    );

    const backupLibMod = (await import(pathToFileURL(backupLibPath).href)) as {
      readBuildReleaseIdentity: (appDir: string) => PrevReleaseBuildIdentity;
    };
    const releaseIdentity = backupLibMod.readBuildReleaseIdentity(rootDir);

    if (releaseIdentity.gitRevision !== PREV_RELEASE_6C7730E_COMMIT) {
      throw new Error(
        `PREV_RELEASE_APP_GIT_REVISION_MISMATCH: expected ${PREV_RELEASE_6C7730E_COMMIT}, got ${releaseIdentity.gitRevision}`
      );
    }
    if (releaseIdentity.appReleaseVersion !== PREV_RELEASE_6C7730E_APP_RELEASE_VERSION) {
      throw new Error(
        `PREV_RELEASE_APP_VERSION_MISMATCH: expected ${PREV_RELEASE_6C7730E_APP_RELEASE_VERSION}, got ${releaseIdentity.appReleaseVersion}`
      );
    }
    if (typeof releaseIdentity.nextBuildId !== 'string' || !releaseIdentity.nextBuildId.trim()) {
      throw new Error('PREV_RELEASE_APP_BUILD_ID_EMPTY');
    }
    if (!/^[0-9a-f]{64}$/.test(releaseIdentity.buildArtifactSha256)) {
      throw new Error(
        `PREV_RELEASE_APP_ARTIFACT_SHA256_INVALID: ${releaseIdentity.buildArtifactSha256}`
      );
    }

    return {
      rootDir,
      runBackupPath,
      backupLibPath,
      prismaConfigPath,
      schemaPath,
      migrationsDir,
      releaseIdentity,
      sourceTreeHash,
      candidateTreeHash,
      verifiedAppPins,
      cleanup: () => {
        fs.rmSync(rootDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }
}
