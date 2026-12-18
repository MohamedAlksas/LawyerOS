import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const DEFAULT_BASELINE_MANIFEST = 'ops/release-baselines/t18-r1-6aa090e/manifest.json';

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

  for (const migration of pinnedMigrations) {
    if (
      !migration ||
      typeof migration.name !== 'string' ||
      typeof migration.path !== 'string' ||
      typeof migration.sha256 !== 'string' ||
      typeof migration.gitBlobSha !== 'string'
    ) {
      throw new Error('INVALID_MANIFEST_MIGRATION_ENTRY');
    }
    const migDiskPath = ensureContainedPath(resolvedTargetDir, migration.path, 'migration.path');
    if (!fs.existsSync(migDiskPath)) {
      throw new Error(`MISSING_BASELINE_MIGRATION: ${migration.path}`);
    }
    const migBytes = fs.readFileSync(migDiskPath);
    const actualMigSha = crypto.createHash('sha256').update(migBytes).digest('hex');
    if (actualMigSha !== migration.sha256) {
      throw new Error(
        `BASELINE_MIGRATION_SHA256_MISMATCH: ${migration.path} expected ${migration.sha256}, got ${actualMigSha}`
      );
    }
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
    sourceTreeHash: actualTreeHash,
    candidateTreeHash,
    manifestPath: resolvedManifestPath,
    archiveSha256: manifest.archive.sha256,
    fileCount: manifest.files.length,
    migrations: pinnedMigrations.map((m) => ({ ...m })),
    targetDir: resolvedTargetDir,
  };
}

export function verifyMigrationCompatibility({ baselineInfo, appliedMigrations } = {}) {
  if (!baselineInfo || !Array.isArray(baselineInfo.migrations) || baselineInfo.migrations.length === 0) {
    throw new Error('INVALID_BASELINE_INFO: baselineInfo.migrations is required');
  }
  if (!baselineInfo.targetDir || typeof baselineInfo.targetDir !== 'string') {
    throw new Error('INVALID_BASELINE_INFO: baselineInfo.targetDir is required');
  }
  if (!Array.isArray(appliedMigrations) || appliedMigrations.length === 0) {
    throw new Error('NO_APPLIED_MIGRATIONS: appliedMigrations must be a non-empty array');
  }

  const pinnedMap = new Map();
  for (const mig of baselineInfo.migrations) {
    const migDiskPath = ensureContainedPath(baselineInfo.targetDir, mig.path, 'baselineMigration');
    if (!fs.existsSync(migDiskPath)) {
      throw new Error(`MISSING_BASELINE_MIGRATION_ON_DISK: ${mig.path}`);
    }
    const diskSha = crypto.createHash('sha256').update(fs.readFileSync(migDiskPath)).digest('hex');
    if (diskSha !== mig.sha256) {
      throw new Error(
        `BASELINE_MIGRATION_TAMPERED: ${mig.path} expected ${mig.sha256}, got ${diskSha}`
      );
    }
    pinnedMap.set(mig.name, mig);
  }

  for (const applied of appliedMigrations) {
    const name = applied?.name ?? applied?.migration_name;
    const sha256 = applied?.sha256 ?? applied?.checksum;
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('INVALID_APPLIED_MIGRATION_ENTRY: name is required');
    }
    const pinned = pinnedMap.get(name);
    if (!pinned) {
      throw new Error(`INCOMPATIBLE_MIGRATION_ABSENT: ${name} is not in pinned baseline A`);
    }
    if (typeof sha256 !== 'string' || sha256 !== pinned.sha256) {
      throw new Error(
        `INCOMPATIBLE_MIGRATION_CHECKSUM: ${name} expected ${pinned.sha256}, got ${String(sha256)}`
      );
    }
  }

  return {
    ok: true,
    checkedCount: appliedMigrations.length,
    baselineMigrationCount: pinnedMap.size,
    allMatched: true,
  };
}