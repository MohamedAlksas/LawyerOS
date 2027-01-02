import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const DEFAULT_BASELINE_MANIFEST = 'ops/release-baselines/t18-r1-6aa090e/manifest.json';

export const REVIEWED_BASELINE_PINS = Object.freeze({
  't18-r1-6aa090e': Object.freeze({
    baselineId: 't18-r1-6aa090e',
    versionLabel: 'rel-a-6aa090e',
    gitRevision: '6aa090e6234fcf4ac8cb7775e8546c27591418ff',
    commitTreeHash: 'f0ea4fb4d60f8224a1e07d3e7085dba56be0a86f',
    canonicalTreeHash: '8510b838e7e1508540164bd8b3bed35dce34744d3db8dae1a77c1ca7f35eb374',
    archiveSha256: 'eb48ab909537d09d71a9621c6ba6f6249cf0d02d278e71894b12c41f5f2fbf23',
    archiveSizeBytes: 1199624,
    fileCount: 324,
    migrationCount: 50,
  }),
});

export const REVIEWED_FORWARD_SAFE_MIGRATIONS = Object.freeze({
  '20270102000000_team_identity': Object.freeze({
    name: '20270102000000_team_identity',
    path: 'prisma/migrations/20270102000000_team_identity/migration.sql',
    sha256: '3ca756387d53422bab5021bca5ee10d3d6bf537983b84791180bd238609fd931',
    gitBlobSha: '5c80ecbef186b779e1bed8ec1e741fa452b5106a',
  }),
  '20261230000000_t20_reversible_entries': Object.freeze({
    name: '20261230000000_t20_reversible_entries',
    path: 'prisma/migrations/20261230000000_t20_reversible_entries/migration.sql',
    sha256: '7af29042a895f0ca00d97b4720a19e5a9315159fffe9718c460d6b398c841e53',
    gitBlobSha: '9e7b7f415ee92827f1ee63320c9af63717aa942b',
  }),
  '20261221000000_t19_backup_runs_and_gate': Object.freeze({
    name: '20261221000000_t19_backup_runs_and_gate',
    path: 'prisma/migrations/20261221000000_t19_backup_runs_and_gate/migration.sql',
    sha256: 'c1b3db12df37f26635162cf5fcba8bb19039402c59481132f0365bcbd0bd132b',
    gitBlobSha: 'dbc0a6e810c0950f140514ee1db0c7683d1c38ec',
    allowedTables: Object.freeze([
      'backup_run',
      'system_maintenance_gate',
      'restore_verification_record',
    ]),
    allowedTypes: Object.freeze([
      'BackupRunStatus',
      'BackupRepositoryTarget',
      'RestoreDrillStatus',
    ]),
  }),
  '20261221010000_t19_restore_drill_evidence': Object.freeze({
    name: '20261221010000_t19_restore_drill_evidence',
    path: 'prisma/migrations/20261221010000_t19_restore_drill_evidence/migration.sql',
    sha256: '11c383a1426127a3a653b5dcd984131a7beefa3db4d11aae481745268b95735c',
    gitBlobSha: '22a02ec3bde4d2d11ad2c3412ac2e904836151ca',
    allowedTables: Object.freeze([
      'restore_drill_evidence',
    ]),
    allowedTypes: Object.freeze([]),
  }),
  '20261222000000_t19_restore_stage_metrics': Object.freeze({
    name: '20261222000000_t19_restore_stage_metrics',
    path: 'prisma/migrations/20261222000000_t19_restore_stage_metrics/migration.sql',
    sha256: '6f941926b28413c984a83417ecd10e739ba63dff3c4be13872b13c4fad4e75b1',
    gitBlobSha: '76ef741b87bf199f8cd2d3d0401f0d104ad22625',
    allowedTables: Object.freeze([
      'restore_drill_stage_timing',
    ]),
    allowedTypes: Object.freeze([]),
  }),
  '20261227000000_add_passkey': Object.freeze({
    name: '20261227000000_add_passkey',
    path: 'prisma/migrations/20261227000000_add_passkey/migration.sql',
    sha256: '6a207a36cfb95932e94b4f3eb580a981dadf66b954dc93388729144e779d9cce',
    gitBlobSha: 'de08a330419cb01a62b45414247554b64e1217dd',
    allowedTables: Object.freeze([
      'passkey',
    ]),
    allowedTypes: Object.freeze([]),
  }),
  '20261229000000_add_remembered_browser': Object.freeze({
    name: '20261229000000_add_remembered_browser',
    path: 'prisma/migrations/20261229000000_add_remembered_browser/migration.sql',
    sha256: '73cd468db545752cf4055eeadce1055141bba04791e6aebd6c06b7b5a9769136',
    gitBlobSha: 'ed86d7e4ea601e16b806287ec272e41b0bbdf1b4',
    allowedTables: Object.freeze([
      'remembered_browser',
      'remembered_browser_session',
    ]),
    allowedTypes: Object.freeze([]),
  }),
});

const HEX_40_RE = /^[0-9a-f]{40}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const SAFE_MIGRATION_NAME_RE = /^[A-Za-z0-9._-]+$/;
const CANONICAL_MIGRATION_PATH_RE = /^prisma\/migrations\/([^/]+)\/migration\.sql$/;

export function validateBaselineIdentity({
  manifest,
  trustedPins = REVIEWED_BASELINE_PINS,
  checkCanonicalTreePin = true,
} = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('INVALID_BASELINE_MANIFEST: manifest object is required');
  }
  if (typeof manifest.gitRevision !== 'string' || !HEX_40_RE.test(manifest.gitRevision)) {
    throw new Error(`INVALID_BASELINE_GIT_REVISION: ${String(manifest.gitRevision)}`);
  }
  if (typeof manifest.canonicalTreeHash !== 'string' || !HEX_64_RE.test(manifest.canonicalTreeHash)) {
    throw new Error(`INVALID_BASELINE_CANONICAL_TREE_HASH: ${String(manifest.canonicalTreeHash)}`);
  }
  if (!manifest.provenance || typeof manifest.provenance !== 'object' || Array.isArray(manifest.provenance)) {
    throw new Error('MISSING_BASELINE_PROVENANCE: manifest.provenance object is required');
  }
  if (
    typeof manifest.provenance.extractedFromCommit !== 'string' ||
    !HEX_40_RE.test(manifest.provenance.extractedFromCommit)
  ) {
    throw new Error(
      `INVALID_BASELINE_PROVENANCE_COMMIT: ${String(manifest.provenance.extractedFromCommit)}`
    );
  }
  if (
    typeof manifest.provenance.commitTreeHash !== 'string' ||
    !HEX_40_RE.test(manifest.provenance.commitTreeHash)
  ) {
    throw new Error(
      `INVALID_BASELINE_PROVENANCE_TREE_HASH: ${String(manifest.provenance.commitTreeHash)}`
    );
  }
  if (manifest.gitRevision !== manifest.provenance.extractedFromCommit) {
    throw new Error(
      `BASELINE_REVISION_MISMATCH: gitRevision (${manifest.gitRevision}) !== provenance.extractedFromCommit (${manifest.provenance.extractedFromCommit})`
    );
  }
  if (!trustedPins || typeof trustedPins !== 'object' || !Object.hasOwn(trustedPins, manifest.baselineId)) {
    throw new Error(`UNTRUSTED_BASELINE_ID: ${String(manifest.baselineId)}`);
  }
  const expectedPin = trustedPins[manifest.baselineId];
  if (expectedPin.baselineId !== manifest.baselineId) {
    throw new Error(
      `BASELINE_PIN_ID_MISMATCH: expected ${expectedPin.baselineId}, got ${manifest.baselineId}`
    );
  }
  if (manifest.versionLabel !== expectedPin.versionLabel) {
    throw new Error(
      `BASELINE_PIN_VERSION_MISMATCH: expected ${expectedPin.versionLabel}, got ${manifest.versionLabel}`
    );
  }
  if (manifest.gitRevision !== expectedPin.gitRevision) {
    throw new Error(
      `BASELINE_PIN_REVISION_MISMATCH: expected ${expectedPin.gitRevision}, got ${manifest.gitRevision}`
    );
  }
  if (manifest.provenance.commitTreeHash !== expectedPin.commitTreeHash) {
    throw new Error(
      `BASELINE_PIN_COMMIT_TREE_MISMATCH: expected ${expectedPin.commitTreeHash}, got ${manifest.provenance.commitTreeHash}`
    );
  }
  if (
    checkCanonicalTreePin &&
    manifest.canonicalTreeHash !== expectedPin.canonicalTreeHash
  ) {
    throw new Error(
      `BASELINE_PIN_CANONICAL_TREE_MISMATCH: expected ${expectedPin.canonicalTreeHash}, got ${manifest.canonicalTreeHash}`
    );
  }
  return expectedPin;
}

function validateDeclaredMigrationsShape(declaredMigrations) {
  if (!Array.isArray(declaredMigrations) || declaredMigrations.length === 0) {
    throw new Error('MISSING_SCHEMA_COMPATIBILITY: declaredMigrations must be a non-empty array');
  }

  const seenNames = new Set();
  const seenPaths = new Set();

  for (const migration of declaredMigrations) {
    if (
      !migration ||
      typeof migration !== 'object' ||
      Array.isArray(migration) ||
      typeof migration.name !== 'string' ||
      typeof migration.path !== 'string' ||
      typeof migration.sha256 !== 'string' ||
      typeof migration.gitBlobSha !== 'string'
    ) {
      throw new Error('INVALID_MANIFEST_MIGRATION_ENTRY');
    }

    if (!SAFE_MIGRATION_NAME_RE.test(migration.name) || migration.name === '.' || migration.name === '..') {
      throw new Error(`INVALID_BASELINE_MIGRATION_NAME: ${migration.name}`);
    }

    const pathMatch = CANONICAL_MIGRATION_PATH_RE.exec(migration.path);
    if (!pathMatch) {
      throw new Error(`INVALID_BASELINE_MIGRATION_PATH: ${migration.path}`);
    }
    if (pathMatch[1] !== migration.name) {
      throw new Error(
        `BASELINE_MIGRATION_NAME_PATH_MISMATCH: ${migration.name} !== ${migration.path}`
      );
    }

    if (seenNames.has(migration.name)) {
      throw new Error(`DUPLICATE_BASELINE_MIGRATION_NAME: ${migration.name}`);
    }
    if (seenPaths.has(migration.path)) {
      throw new Error(`DUPLICATE_BASELINE_MIGRATION_PATH: ${migration.path}`);
    }
    seenNames.add(migration.name);
    seenPaths.add(migration.path);
  }

  return seenNames;
}

function collectDiskMigrations(resolvedTargetDir, currentDir, diskMigrationsMap) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPosix = path.relative(resolvedTargetDir, fullPath).split(path.sep).join('/');
    const stat = fs.lstatSync(fullPath);

    if (stat.isSymbolicLink()) {
      throw new Error(`BASELINE_MIGRATION_INVALID_TYPE: symlink rejected (${relPosix})`);
    }
    if (stat.isDirectory()) {
      collectDiskMigrations(resolvedTargetDir, fullPath, diskMigrationsMap);
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`BASELINE_MIGRATION_INVALID_TYPE: non-regular file rejected (${relPosix})`);
    }

    if (entry.name === 'migration.sql') {
      const match = CANONICAL_MIGRATION_PATH_RE.exec(relPosix);
      if (!match) {
        throw new Error(`BASELINE_MIGRATION_INVALID_TYPE: unexpected migration.sql location (${relPosix})`);
      }
      const dirName = match[1];
      if (!SAFE_MIGRATION_NAME_RE.test(dirName) || dirName === '.' || dirName === '..') {
        throw new Error(`INVALID_BASELINE_MIGRATION_NAME: ${dirName}`);
      }
      const bytes = fs.readFileSync(fullPath);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const gitBlobSha = computeGitBlobSha1(bytes);
      diskMigrationsMap.set(dirName, {
        name: dirName,
        path: relPosix,
        sha256,
        gitBlobSha,
      });
    }
  }
}

export function validateBaselineMigrations({ targetDir, declaredMigrations, verifiedFileMap } = {}) {
  if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
    throw new Error('INVALID_TARGET_DIR: targetDir is required');
  }
  const resolvedTargetDir = path.resolve(targetDir);
  const migrationsRoot = ensureContainedPath(resolvedTargetDir, 'prisma/migrations', 'prisma/migrations');
  if (!fs.existsSync(migrationsRoot)) {
    throw new Error('MISSING_BASELINE_MIGRATION: prisma/migrations directory is missing');
  }
  const rootStat = fs.lstatSync(migrationsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('BASELINE_MIGRATION_INVALID_TYPE: prisma/migrations must be a regular directory');
  }

  const diskMigrationsMap = new Map();
  collectDiskMigrations(resolvedTargetDir, migrationsRoot, diskMigrationsMap);

  if (verifiedFileMap instanceof Map) {
    for (const diskMig of diskMigrationsMap.values()) {
      const fileMeta = verifiedFileMap.get(diskMig.path);
      if (!fileMeta) {
        throw new Error(`BASELINE_MIGRATION_INVENTORY_MISMATCH: ${diskMig.path} absent from manifest.files`);
      }
      if (fileMeta.sha256 !== diskMig.sha256) {
        throw new Error(
          `BASELINE_MIGRATION_SHA256_MISMATCH: BASELINE_MIGRATION_TAMPERED: ${diskMig.path} expected ${fileMeta.sha256}, got ${diskMig.sha256}`
        );
      }
      if (fileMeta.gitBlobSha !== diskMig.gitBlobSha) {
        throw new Error(
          `BASELINE_MIGRATION_GIT_BLOB_MISMATCH: ${diskMig.path} expected ${fileMeta.gitBlobSha}, got ${diskMig.gitBlobSha}`
        );
      }
    }
  }

  const seenNames = validateDeclaredMigrationsShape(declaredMigrations);
  const verifiedMigrations = [];

  for (const migration of declaredMigrations) {
    const migDiskPath = ensureContainedPath(resolvedTargetDir, migration.path, 'migration.path');
    if (fs.existsSync(migDiskPath)) {
      const diskStat = fs.lstatSync(migDiskPath);
      if (diskStat.isSymbolicLink() || !diskStat.isFile()) {
        throw new Error(`BASELINE_MIGRATION_INVALID_TYPE: ${migration.path} is not a regular file`);
      }
    }

    const diskMig = diskMigrationsMap.get(migration.name);
    if (!diskMig) {
      throw new Error(`MISSING_BASELINE_MIGRATION: ${migration.path}`);
    }

    if (diskMig.sha256 !== migration.sha256) {
      throw new Error(
        `BASELINE_MIGRATION_SHA256_MISMATCH: BASELINE_MIGRATION_TAMPERED: ${migration.path} expected ${migration.sha256}, got ${diskMig.sha256}`
      );
    }
    if (diskMig.gitBlobSha !== migration.gitBlobSha) {
      throw new Error(
        `BASELINE_MIGRATION_GIT_BLOB_MISMATCH: ${migration.path} expected ${migration.gitBlobSha}, got ${diskMig.gitBlobSha}`
      );
    }

    verifiedMigrations.push({
      name: diskMig.name,
      path: diskMig.path,
      sha256: diskMig.sha256,
      gitBlobSha: diskMig.gitBlobSha,
    });
  }

  for (const diskName of diskMigrationsMap.keys()) {
    if (!seenNames.has(diskName)) {
      throw new Error(
        `BASELINE_MIGRATION_INVENTORY_MISMATCH: disk migration ${diskName} missing from declared migrations`
      );
    }
  }

  return verifiedMigrations;
}

export const BUILD_INPUT_SCOPE = [
  'Dockerfile',
  '.dockerignore',
  'package.json',
  'package-lock.json',
  'next.config.ts',
  'tsconfig.json',
  'postcss.config.mjs',
  'prisma.config.ts',
  'next-env.d.ts',
  'prisma',
  'public',
  'src',
  'ops/docker/entrypoint.sh',
];

function ensureContainedPath(baseDir, targetPath, label) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`PATH_TRAVERSAL_REJECTED: ${label} escapes base directory (${targetPath})`);
  }
  return resolvedTarget;
}

export function computeGitBlobSha1(input) {
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

function walkScopeFiles(rootDir, currentDir, acc) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPosix = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (entry.isSymbolicLink()) {
      throw new Error(`UNSUPPORTED_SYMLINK: ${relPosix}`);
    }
    if (entry.isDirectory()) {
      walkScopeFiles(rootDir, fullPath, acc);
    } else if (entry.isFile()) {
      acc.push({ fullPath, relPosix });
    }
  }
}

export function computeDirectoryBuildHash(dirPath) {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`INVALID_BUILD_DIRECTORY: ${dirPath}`);
  }

  const files = [];
  for (const scopeItem of BUILD_INPUT_SCOPE) {
    const fullPath = ensureContainedPath(resolved, scopeItem, 'BUILD_INPUT_SCOPE');
    if (!fs.existsSync(fullPath)) {
      if (scopeItem === '.dockerignore') {
        continue;
      }
      throw new Error(`MISSING_BUILD_INPUT: ${scopeItem}`);
    }
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`UNSUPPORTED_SYMLINK: ${scopeItem}`);
    }
    if (stat.isDirectory()) {
      walkScopeFiles(resolved, fullPath, files);
    } else if (stat.isFile()) {
      files.push({ fullPath, relPosix: scopeItem });
    } else {
      throw new Error(`INVALID_BUILD_INPUT_TYPE: ${scopeItem}`);
    }
  }

  files.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file.relPosix, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(fs.readFileSync(file.fullPath));
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

function readAsciiField(buf, start, end) {
  let slice = buf.subarray(start, end);
  const nulIdx = slice.indexOf(0);
  if (nulIdx !== -1) {
    slice = slice.subarray(0, nulIdx);
  }
  return slice.toString('utf8');
}

function parseOctalField(buf, start, end, label) {
  const raw = readAsciiField(buf, start, end).trim();
  if (!raw || !/^[0-7]+$/.test(raw)) {
    throw new Error(`INVALID_TAR_HEADER: invalid octal ${label}`);
  }
  return Number.parseInt(raw, 8);
}

function validateSafeTarRelPath(entryPath) {
  if (!entryPath || typeof entryPath !== 'string') {
    throw new Error('INVALID_TAR_PATH: empty path');
  }
  if (entryPath.includes('\0')) {
    throw new Error(`INVALID_TAR_PATH: NUL byte in ${entryPath}`);
  }
  if (entryPath.startsWith('/')) {
    throw new Error(`UNSAFE_TAR_PATH: absolute path rejected (${entryPath})`);
  }
  if (entryPath.includes('\\')) {
    throw new Error(`UNSAFE_TAR_PATH: backslash rejected (${entryPath})`);
  }
  if (entryPath.endsWith('/')) {
    throw new Error(`UNSAFE_TAR_PATH: directory entry rejected (${entryPath})`);
  }
  const segments = entryPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`UNSAFE_TAR_PATH: traversal or empty segment rejected (${entryPath})`);
    }
  }
}

function parseUstarTarGz(archiveBuffer) {
  let tarBuffer;
  try {
    tarBuffer = zlib.gunzipSync(archiveBuffer);
  } catch (err) {
    throw new Error(
      `INVALID_BASELINE_ARCHIVE: gunzip failed (${err instanceof Error ? err.message : 'unknown error'})`
    );
  }

  if (tarBuffer.length === 0 || tarBuffer.length % 512 !== 0) {
    throw new Error('INVALID_TAR_ARCHIVE: tar stream length is not a positive multiple of 512');
  }

  const entries = new Map();
  let offset = 0;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      // Check remaining blocks are zero trailer
      while (offset + 512 <= tarBuffer.length) {
        const nextBlock = tarBuffer.subarray(offset, offset + 512);
        for (let i = 0; i < 512; i += 1) {
          if (nextBlock[i] !== 0) {
            throw new Error('INVALID_TAR_ARCHIVE: non-zero data after EOF zero block');
          }
        }
        offset += 512;
      }
      break;
    }

    const expectedChecksum = parseOctalField(header, 148, 156, 'checksum');
    let actualChecksum = 0;
    for (let i = 0; i < 512; i += 1) {
      actualChecksum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (actualChecksum !== expectedChecksum) {
      throw new Error(
        `INVALID_TAR_CHECKSUM: expected ${expectedChecksum}, got ${actualChecksum}`
      );
    }

    const magic = header.subarray(257, 263).toString('ascii');
    if (magic !== 'ustar\0' && magic !== 'ustar ') {
      throw new Error(`UNSUPPORTED_TAR_FORMAT: invalid USTAR magic (${JSON.stringify(magic)})`);
    }

    const typeflagByte = header[156];
    const typeflag = typeflagByte === 0 ? '0' : String.fromCharCode(typeflagByte);
    if (typeflag === '2') {
      throw new Error('UNSUPPORTED_TAR_ENTRY: symlinks are rejected');
    }
    if (typeflag === '1') {
      throw new Error('UNSUPPORTED_TAR_ENTRY: hardlinks are rejected');
    }
    if (typeflag === '3' || typeflag === '4' || typeflag === '6') {
      throw new Error(`UNSUPPORTED_TAR_ENTRY: device/FIFO entry (${typeflag}) rejected`);
    }
    if (typeflag !== '0') {
      throw new Error(`UNSUPPORTED_TAR_ENTRY: unsupported typeflag (${typeflag}) rejected`);
    }

    const name = readAsciiField(header, 0, 100);
    const prefix = readAsciiField(header, 345, 500);
    const entryPath = prefix ? `${prefix}/${name}` : name;
    validateSafeTarRelPath(entryPath);

    if (entries.has(entryPath)) {
      throw new Error(`DUPLICATE_TAR_ENTRY: ${entryPath}`);
    }

    const mode = parseOctalField(header, 100, 108, 'mode');
    const sizeBytes = parseOctalField(header, 124, 136, 'size');
    const paddedSize = Math.ceil(sizeBytes / 512) * 512;
    if (offset + paddedSize > tarBuffer.length) {
      throw new Error(`TRUNCATED_TAR_ENTRY: ${entryPath}`);
    }

    const bytes = Buffer.from(tarBuffer.subarray(offset, offset + sizeBytes));
    offset += paddedSize;

    entries.set(entryPath, {
      path: entryPath,
      mode,
      sizeBytes,
      bytes,
    });
  }

  return entries;
}

export function resolveAndMaterializeBaseline({
  repoRoot = process.cwd(),
  manifestPath = DEFAULT_BASELINE_MANIFEST,
  targetDir,
  candidateSha,
} = {}) {
  if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
    throw new Error('MISSING_TARGET_DIR: targetDir is required');
  }

  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedManifestPath = path.isAbsolute(manifestPath)
    ? path.resolve(manifestPath)
    : path.resolve(resolvedRepoRoot, manifestPath);

  if (!fs.existsSync(resolvedManifestPath)) {
    throw new Error(`MISSING_BASELINE_MANIFEST: ${resolvedManifestPath}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(resolvedManifestPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `INVALID_BASELINE_MANIFEST: ${err instanceof Error ? err.message : 'JSON parse failed'}`
    );
  }

  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 2) {
    throw new Error('UNSUPPORTED_BASELINE_SCHEMA: expected schemaVersion 2');
  }
  if (manifest.sourceKind !== 'self-contained-archive') {
    throw new Error(`INVALID_BASELINE_SOURCE_KIND: ${String(manifest.sourceKind)}`);
  }
  for (const field of ['baselineId', 'versionLabel', 'gitRevision', 'canonicalTreeHash']) {
    if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      throw new Error(`MISSING_BASELINE_FIELD: ${field}`);
    }
  }
  if (typeof candidateSha === 'string' && candidateSha.trim() === manifest.gitRevision) {
    throw new Error(`IDENTICAL_CANDIDATE_SHA: candidateSha matches baseline ${manifest.gitRevision}`);
  }
  if (
    !manifest.archive ||
    typeof manifest.archive.file !== 'string' ||
    !manifest.archive.file.trim() ||
    typeof manifest.archive.sha256 !== 'string' ||
    !manifest.archive.sha256.trim() ||
    !Number.isInteger(manifest.archive.sizeBytes) ||
    manifest.archive.sizeBytes <= 0
  ) {
    throw new Error('INVALID_BASELINE_ARCHIVE_META: archive metadata is required');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('MISSING_BASELINE_FILES: manifest.files must be non-empty');
  }
  const pinnedMigrations = manifest.schemaCompatibility?.migrations;
  if (!Array.isArray(pinnedMigrations) || pinnedMigrations.length === 0) {
    throw new Error('MISSING_SCHEMA_COMPATIBILITY: schemaCompatibility.migrations is required');
  }

  const expectedPin = validateBaselineIdentity({ manifest, checkCanonicalTreePin: false });
  validateDeclaredMigrationsShape(pinnedMigrations);

  const resolvedTargetDir = path.resolve(targetDir);
  if (fs.existsSync(resolvedTargetDir)) {
    const stat = fs.lstatSync(resolvedTargetDir);
    if (!stat.isDirectory()) {
      throw new Error(`INVALID_TARGET_DIR: ${resolvedTargetDir} is not a directory`);
    }
    if (fs.readdirSync(resolvedTargetDir).length > 0) {
      throw new Error(`NON_EMPTY_TARGET_DIR: ${resolvedTargetDir} must be empty or non-existent`);
    }
  }

  const baselineDir = path.dirname(resolvedManifestPath);
  const archivePath = ensureContainedPath(baselineDir, manifest.archive.file, 'archive.file');
  if (!fs.existsSync(archivePath)) {
    throw new Error(`MISSING_BASELINE_ARCHIVE: ${manifest.archive.file}`);
  }

  const archiveBuffer = fs.readFileSync(archivePath);
  if (archiveBuffer.length !== manifest.archive.sizeBytes) {
    throw new Error(
      `BASELINE_ARCHIVE_SIZE_MISMATCH: expected ${manifest.archive.sizeBytes}, got ${archiveBuffer.length}`
    );
  }
  const actualArchiveSha256 = crypto.createHash('sha256').update(archiveBuffer).digest('hex');
  if (actualArchiveSha256 !== manifest.archive.sha256) {
    throw new Error(
      `BASELINE_ARCHIVE_SHA256_MISMATCH: expected ${manifest.archive.sha256}, got ${actualArchiveSha256}`
    );
  }

  const parsedEntries = parseUstarTarGz(archiveBuffer);

  const manifestFileMap = new Map();
  for (const fileMeta of manifest.files) {
    if (
      !fileMeta ||
      typeof fileMeta.path !== 'string' ||
      typeof fileMeta.mode !== 'string' ||
      !Number.isInteger(fileMeta.sizeBytes) ||
      fileMeta.sizeBytes < 0 ||
      typeof fileMeta.sha256 !== 'string' ||
      typeof fileMeta.gitBlobSha !== 'string'
    ) {
      throw new Error('INVALID_MANIFEST_FILE_ENTRY: missing required file metadata fields');
    }
    validateSafeTarRelPath(fileMeta.path);
    ensureContainedPath(resolvedTargetDir, fileMeta.path, 'manifest.files.path');
    if (manifestFileMap.has(fileMeta.path)) {
      throw new Error(`DUPLICATE_MANIFEST_FILE_ENTRY: ${fileMeta.path}`);
    }
    manifestFileMap.set(fileMeta.path, fileMeta);
  }

  for (const entryPath of parsedEntries.keys()) {
    if (!manifestFileMap.has(entryPath)) {
      throw new Error(`BASELINE_INVENTORY_MISMATCH: unexpected extra entry in archive (${entryPath})`);
    }
  }
  for (const expectedPath of manifestFileMap.keys()) {
    if (!parsedEntries.has(expectedPath)) {
      throw new Error(`BASELINE_INVENTORY_MISMATCH: missing entry in archive (${expectedPath})`);
    }
  }

  const verifiedToWrite = [];
  for (const [entryPath, fileMeta] of manifestFileMap.entries()) {
    const tarEntry = parsedEntries.get(entryPath);
    if (tarEntry.sizeBytes !== fileMeta.sizeBytes) {
      throw new Error(
        `BASELINE_FILE_SIZE_MISMATCH: ${entryPath} expected ${fileMeta.sizeBytes}, got ${tarEntry.sizeBytes}`
      );
    }
    const actualSha256 = crypto.createHash('sha256').update(tarEntry.bytes).digest('hex');
    if (actualSha256 !== fileMeta.sha256) {
      throw new Error(
        `BASELINE_FILE_SHA256_MISMATCH: ${entryPath} expected ${fileMeta.sha256}, got ${actualSha256}`
      );
    }
    const actualBlobSha = computeGitBlobSha1(tarEntry.bytes);
    if (actualBlobSha !== fileMeta.gitBlobSha) {
      throw new Error(
        `BASELINE_GIT_BLOB_MISMATCH: ${entryPath} expected ${fileMeta.gitBlobSha}, got ${actualBlobSha}`
      );
    }
    const modeOctal = fileMeta.mode === '0755' ? 0o755 : 0o644;
    verifiedToWrite.push({
      path: entryPath,
      mode: modeOctal,
      bytes: tarEntry.bytes,
    });
  }

  if (actualArchiveSha256 !== expectedPin.archiveSha256) {
    throw new Error(
      `BASELINE_PIN_ARCHIVE_SHA256_MISMATCH: expected ${expectedPin.archiveSha256}, got ${actualArchiveSha256}`
    );
  }
  if (archiveBuffer.length !== expectedPin.archiveSizeBytes) {
    throw new Error(
      `BASELINE_PIN_ARCHIVE_SIZE_MISMATCH: expected ${expectedPin.archiveSizeBytes}, got ${archiveBuffer.length}`
    );
  }
  if (manifest.files.length !== expectedPin.fileCount) {
    throw new Error(
      `BASELINE_PIN_FILE_COUNT_MISMATCH: expected ${expectedPin.fileCount}, got ${manifest.files.length}`
    );
  }
  if (manifest.canonicalTreeHash !== expectedPin.canonicalTreeHash) {
    throw new Error(
      `BASELINE_PIN_CANONICAL_TREE_MISMATCH: expected ${expectedPin.canonicalTreeHash}, got ${manifest.canonicalTreeHash}`
    );
  }
  if (pinnedMigrations.length !== expectedPin.migrationCount) {
    throw new Error(
      `BASELINE_PIN_MIGRATION_COUNT_MISMATCH: expected ${expectedPin.migrationCount}, got ${pinnedMigrations.length}`
    );
  }

  fs.mkdirSync(resolvedTargetDir, { recursive: true });
  for (const item of verifiedToWrite) {
    const dest = ensureContainedPath(resolvedTargetDir, item.path, 'extractTarget');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, item.bytes, { mode: item.mode });
    fs.chmodSync(dest, item.mode);
  }

  const actualTreeHash = computeDirectoryBuildHash(resolvedTargetDir);
  if (actualTreeHash !== manifest.canonicalTreeHash) {
    throw new Error(
      `BASELINE_TREE_HASH_MISMATCH: expected ${manifest.canonicalTreeHash}, got ${actualTreeHash}`
    );
  }

  const verifiedMigrations = validateBaselineMigrations({
    targetDir: resolvedTargetDir,
    declaredMigrations: pinnedMigrations,
    verifiedFileMap: manifestFileMap,
  });
  if (verifiedMigrations.length !== expectedPin.migrationCount) {
    throw new Error(
      `BASELINE_PIN_MIGRATION_COUNT_MISMATCH: expected ${expectedPin.migrationCount}, got ${verifiedMigrations.length}`
    );
  }

  const candidateTreeHash = computeDirectoryBuildHash(resolvedRepoRoot);
  if (actualTreeHash === candidateTreeHash) {
    throw new Error(
      `IDENTICAL_BASELINE_TREE: materialized baseline matches candidate tree (${actualTreeHash})`
    );
  }

  return {
    baselineId: manifest.baselineId,
    sourceKind: manifest.sourceKind,
    versionLabel: manifest.versionLabel,
    gitRevision: manifest.gitRevision,
    extractedFromCommit: manifest.provenance.extractedFromCommit,
    commitTreeHash: manifest.provenance.commitTreeHash,
    pinVerified: true,
    sourceTreeHash: actualTreeHash,
    candidateTreeHash,
    manifestPath: resolvedManifestPath,
    archiveSha256: manifest.archive.sha256,
    fileCount: manifest.files.length,
    migrations: verifiedMigrations,
    targetDir: resolvedTargetDir,
  };
}

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ');
}

export function verifyAdditiveForwardSafeSql(sqlText, spec = {}) {
  if (typeof sqlText !== 'string' || !sqlText.trim()) {
    throw new Error('FORWARD_SAFE_SQL_INVALID: migration SQL must be non-empty');
  }
  // This exact migration adds protected team tables, a private document default
  // and removes only the implicit OWNER default. Never relax the general DDL filter.
  const team = REVIEWED_FORWARD_SAFE_MIGRATIONS['20270102000000_team_identity'];
  if (spec.name === team.name) {
    if (crypto.createHash('sha256').update(sqlText).digest('hex') !== team.sha256) {
      throw new Error('FORWARD_SAFE_SQL_REJECTED: unrecognized team DDL');
    }
    return { ok: true, statementCount: (sqlText.match(/;$/gm) ?? []).length };
  }
  // This exact DDL adds nullable fields and write guards to existing tables.
  // Function bodies cannot be parsed by the generic semicolon splitter.
  const recovery = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261230000000_t20_reversible_entries'];
  if (spec.name === recovery.name) {
    if (crypto.createHash('sha256').update(sqlText).digest('hex') !== recovery.sha256) {
      throw new Error('FORWARD_SAFE_SQL_REJECTED: unrecognized recovery DDL');
    }
    return { ok: true, statementCount: (sqlText.match(/^(?:BEGIN;|COMMIT;|ALTER TABLE |CREATE (?:INDEX|TRIGGER|FUNCTION) )/gm) ?? []).length };
  }
  const allowedTables = new Set(Array.isArray(spec.allowedTables) ? spec.allowedTables : []);
  const allowedTypes = new Set(Array.isArray(spec.allowedTypes) ? spec.allowedTypes : []);

  const stripped = stripSqlComments(sqlText);
  const statements = stripped
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  if (statements.length === 0) {
    throw new Error('FORWARD_SAFE_SQL_INVALID: no SQL statements found');
  }

  const createdTables = new Set();

  for (const stmt of statements) {
    const normalized = stmt.replace(/\s+/g, ' ');
    const alterFkMatch =
      /^ALTER\s+TABLE\s+"?([A-Za-z0-9_]+)"?\s+ADD\s+CONSTRAINT\s+"?[A-Za-z0-9_]+"?\s+FOREIGN\s+KEY\s*\(\s*"?[A-Za-z0-9_]+"?(?:\s*,\s*"?[A-Za-z0-9_]+"?)*\s*\)\s+REFERENCES\s+"?[A-Za-z0-9_]+"?\s*\(\s*"?[A-Za-z0-9_]+"?(?:\s*,\s*"?[A-Za-z0-9_]+"?)*\s*\)\s+ON\s+DELETE\s+CASCADE(?:\s+ON\s+UPDATE\s+(?:CASCADE|NO\s+ACTION))?$/i.exec(
        normalized
      );
    if (alterFkMatch) {
      const tableName = alterFkMatch[1];
      if (allowedTables.size > 0 && allowedTables.has(tableName) && createdTables.has(tableName)) {
        continue;
      }
      throw new Error(`FORWARD_SAFE_SQL_REJECTED: ALTER TABLE not allowed in additive-only migration (${normalized.slice(0, 80)})`);
    }
    if (/\b(?:DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i.test(normalized)) {
      throw new Error(`FORWARD_SAFE_SQL_REJECTED: destructive or DML statement not allowed (${normalized.slice(0, 80)})`);
    }
    if (/\bALTER\s+TABLE\b/i.test(normalized)) {
      throw new Error(`FORWARD_SAFE_SQL_REJECTED: ALTER TABLE not allowed in additive-only migration (${normalized.slice(0, 80)})`);
    }
    const createTypeMatch = /^CREATE\s+TYPE\s+"?([A-Za-z0-9_]+)"?\s+AS\s+ENUM\s*\(/i.exec(normalized);
    if (createTypeMatch) {
      const typeName = createTypeMatch[1];
      if (allowedTypes.size > 0 && !allowedTypes.has(typeName)) {
        throw new Error(`FORWARD_SAFE_SQL_REJECTED: unexpected enum type "${typeName}"`);
      }
      continue;
    }
    const createTableMatch = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?\s*\(/i.exec(normalized);
    if (createTableMatch) {
      const tableName = createTableMatch[1];
      if (allowedTables.size > 0 && !allowedTables.has(tableName)) {
        throw new Error(`FORWARD_SAFE_SQL_REJECTED: unexpected table "${tableName}"`);
      }
      if (allowedTables.size > 0 && allowedTables.has(tableName)) {
        createdTables.add(tableName);
      }
      continue;
    }
    const createIndexMatch = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?[A-Za-z0-9_]+"?\s+ON\s+"?([A-Za-z0-9_]+)"?\b/i.exec(normalized);
    if (createIndexMatch) {
      const tableName = createIndexMatch[1];
      if (allowedTables.size > 0 && !allowedTables.has(tableName)) {
        throw new Error(`FORWARD_SAFE_SQL_REJECTED: index targets unexpected table "${tableName}"`);
      }
      continue;
    }
    throw new Error(`FORWARD_SAFE_SQL_REJECTED: unsupported statement (${normalized.slice(0, 80)})`);
  }

  return { ok: true, statementCount: statements.length };
}

export function verifyMigrationCompatibility({
  baselineInfo,
  appliedMigrations,
  allowedForwardSafeMigrations,
  repoRoot = process.cwd(),
} = {}) {
  if (!baselineInfo || !Array.isArray(baselineInfo.migrations) || baselineInfo.migrations.length === 0) {
    throw new Error('INVALID_BASELINE_INFO: baselineInfo.migrations is required');
  }
  if (!baselineInfo.targetDir || typeof baselineInfo.targetDir !== 'string') {
    throw new Error('INVALID_BASELINE_INFO: baselineInfo.targetDir is required');
  }
  if (!Array.isArray(appliedMigrations) || appliedMigrations.length === 0) {
    throw new Error('NO_APPLIED_MIGRATIONS: appliedMigrations must be a non-empty array');
  }

  const verifiedMigrations = validateBaselineMigrations({
    targetDir: baselineInfo.targetDir,
    declaredMigrations: baselineInfo.migrations,
  });
  const pinnedMap = new Map(verifiedMigrations.map((mig) => [mig.name, mig]));
  const seenAppliedNames = new Set();
  const forwardSafeMap =
    allowedForwardSafeMigrations && typeof allowedForwardSafeMigrations === 'object'
      ? allowedForwardSafeMigrations
      : null;
  let forwardSafeAppliedCount = 0;

  for (const applied of appliedMigrations) {
    const name = applied?.name ?? applied?.migration_name;
    const sha256 = applied?.sha256 ?? applied?.checksum;
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('INVALID_APPLIED_MIGRATION_ENTRY: name is required');
    }
    if (seenAppliedNames.has(name)) {
      throw new Error(`DUPLICATE_APPLIED_MIGRATION_NAME: ${name}`);
    }
    seenAppliedNames.add(name);
    const pinned = pinnedMap.get(name);
    if (!pinned) {
      const forwardSafe = forwardSafeMap && Object.hasOwn(forwardSafeMap, name) ? forwardSafeMap[name] : null;
      if (!forwardSafe) {
        throw new Error(`INCOMPATIBLE_MIGRATION_ABSENT: ${name} is not in pinned baseline A`);
      }
      if (typeof sha256 !== 'string' || sha256 !== forwardSafe.sha256) {
        throw new Error(
          `INCOMPATIBLE_MIGRATION_CHECKSUM: ${name} expected ${forwardSafe.sha256}, got ${String(sha256)}`
        );
      }
      const diskPath = ensureContainedPath(repoRoot, forwardSafe.path, 'forwardSafe.path');
      if (!fs.existsSync(diskPath)) {
        throw new Error(`MISSING_FORWARD_SAFE_MIGRATION: ${forwardSafe.path}`);
      }
      const sqlBytes = fs.readFileSync(diskPath);
      const diskSha256 = crypto.createHash('sha256').update(sqlBytes).digest('hex');
      if (diskSha256 !== forwardSafe.sha256) {
        throw new Error(
          `FORWARD_SAFE_MIGRATION_TAMPERED: ${forwardSafe.path} expected ${forwardSafe.sha256}, got ${diskSha256}`
        );
      }
      const diskBlobSha = computeGitBlobSha1(sqlBytes);
      if (diskBlobSha !== forwardSafe.gitBlobSha) {
        throw new Error(
          `FORWARD_SAFE_MIGRATION_BLOB_MISMATCH: ${forwardSafe.path} expected ${forwardSafe.gitBlobSha}, got ${diskBlobSha}`
        );
      }
      verifyAdditiveForwardSafeSql(sqlBytes.toString('utf8'), forwardSafe);
      forwardSafeAppliedCount += 1;
      continue;
    }
    if (typeof sha256 !== 'string' || sha256 !== pinned.sha256) {
      throw new Error(
        `INCOMPATIBLE_MIGRATION_CHECKSUM: ${name} expected ${pinned.sha256}, got ${String(sha256)}`
      );
    }
  }

  if (forwardSafeMap) {
    return {
      ok: true,
      checkedCount: appliedMigrations.length,
      baselineMigrationCount: pinnedMap.size,
      forwardSafeAppliedCount,
      allMatched: forwardSafeAppliedCount === 0,
    };
  }

  return {
    ok: true,
    checkedCount: appliedMigrations.length,
    baselineMigrationCount: pinnedMap.size,
    allMatched: true,
  };
}
