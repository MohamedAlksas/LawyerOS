import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_BASELINE_MANIFEST = 'ops/release-baselines/t18-r1-6aa090e/manifest.json';

const IGNORED_TOP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'work',
  'test-results',
  'playwright-report',
  'storage',
  'outputs',
  'docs',
  'tests',
]);

function isIgnoredRelPath(relPosix) {
  const firstSegment = relPosix.split('/')[0];
  if (IGNORED_TOP_DIRS.has(firstSegment)) return true;
  if (relPosix === 'ops/release-baselines' || relPosix.startsWith('ops/release-baselines/')) {
    return true;
  }
  return false;
}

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

function walkBuildFiles(rootDir, currentDir = rootDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPosix = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (isIgnoredRelPath(relPosix)) {
      continue;
    }
    if (entry.isDirectory()) {
      walkBuildFiles(rootDir, fullPath, acc);
    } else if (entry.isFile()) {
      acc.push({ fullPath, relPosix });
    }
  }
  return acc;
}

export function computeDirectoryBuildHash(dirPath) {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`INVALID_BUILD_DIRECTORY: ${dirPath}`);
  }
  const files = walkBuildFiles(resolved);
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file.relPosix, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(fs.readFileSync(file.fullPath));
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

function copyBuildableTree(repoRoot, targetDir) {
  const files = walkBuildFiles(repoRoot);
  for (const file of files) {
    const dest = path.join(targetDir, file.relPosix);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file.fullPath, dest);
  }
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

  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 1) {
    throw new Error(`UNSUPPORTED_BASELINE_SCHEMA: expected schemaVersion 1`);
  }
  if (manifest.sourceKind !== 'reproducible-overlay') {
    throw new Error(`INVALID_BASELINE_SOURCE_KIND: ${String(manifest.sourceKind)}`);
  }
  for (const field of ['baselineId', 'versionLabel', 'gitRevision']) {
    if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      throw new Error(`MISSING_BASELINE_FIELD: ${field}`);
    }
  }
  if (typeof candidateSha === 'string' && candidateSha.trim() === manifest.gitRevision) {
    throw new Error(`IDENTICAL_CANDIDATE_SHA: candidateSha matches baseline ${manifest.gitRevision}`);
  }
  if (!Array.isArray(manifest.requiredBuildInputs) || manifest.requiredBuildInputs.length === 0) {
    throw new Error('MISSING_REQUIRED_BUILD_INPUTS: manifest.requiredBuildInputs must be non-empty');
  }
  if (!Array.isArray(manifest.overlays) || manifest.overlays.length === 0) {
    throw new Error('MISSING_BASELINE_OVERLAYS: manifest.overlays must be non-empty');
  }
  const requiredMigrations = manifest.schemaCompatibility?.requiredMigrations;
  if (!Array.isArray(requiredMigrations) || requiredMigrations.length === 0) {
    throw new Error('MISSING_SCHEMA_COMPATIBILITY: schemaCompatibility.requiredMigrations is required');
  }

  const migrationsDir = path.join(resolvedRepoRoot, 'prisma', 'migrations');
  for (const migrationName of requiredMigrations) {
    const migrationPath = path.join(migrationsDir, migrationName);
    if (!fs.existsSync(migrationPath)) {
      throw new Error(`INCOMPATIBLE_SCHEMA_BASELINE: missing required migration ${migrationName}`);
    }
  }

  for (const inputRel of manifest.requiredBuildInputs) {
    const inputPath = ensureContainedPath(resolvedRepoRoot, inputRel, 'requiredBuildInputs');
    if (!fs.existsSync(inputPath)) {
      throw new Error(`MISSING_BUILD_INPUT: ${inputRel}`);
    }
  }

  const resolvedTargetDir = path.resolve(targetDir);
  fs.mkdirSync(resolvedTargetDir, { recursive: true });
  copyBuildableTree(resolvedRepoRoot, resolvedTargetDir);

  const baselineDir = path.dirname(resolvedManifestPath);
  const appliedOverlays = [];

  for (const overlay of manifest.overlays) {
    if (
      !overlay ||
      typeof overlay.targetPath !== 'string' ||
      typeof overlay.overlayFile !== 'string' ||
      typeof overlay.sha256 !== 'string' ||
      typeof overlay.gitBlobSha !== 'string'
    ) {
      throw new Error('INVALID_OVERLAY_ENTRY: missing required overlay fields');
    }

    const overlaySrc = ensureContainedPath(baselineDir, overlay.overlayFile, 'overlayFile');
    if (!fs.existsSync(overlaySrc)) {
      throw new Error(`MISSING_OVERLAY_FILE: ${overlay.overlayFile}`);
    }
    const overlayDest = ensureContainedPath(resolvedTargetDir, overlay.targetPath, 'targetPath');

    const buf = fs.readFileSync(overlaySrc);
    const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualSha256 !== overlay.sha256) {
      throw new Error(
        `BASELINE_SHA256_MISMATCH: ${overlay.overlayFile} expected ${overlay.sha256}, got ${actualSha256}`
      );
    }

    const actualBlobSha = computeGitBlobSha1(buf);
    if (actualBlobSha !== overlay.gitBlobSha) {
      throw new Error(
        `BASELINE_GIT_BLOB_MISMATCH: ${overlay.overlayFile} expected ${overlay.gitBlobSha}, got ${actualBlobSha}`
      );
    }

    fs.mkdirSync(path.dirname(overlayDest), { recursive: true });
    fs.writeFileSync(overlayDest, buf);
    appliedOverlays.push(overlay.targetPath);
  }

  const sourceTreeHash = computeDirectoryBuildHash(resolvedTargetDir);
  const candidateTreeHash = computeDirectoryBuildHash(resolvedRepoRoot);

  if (sourceTreeHash === candidateTreeHash) {
    throw new Error(
      `IDENTICAL_BASELINE_TREE: materialized baseline matches candidate tree (${sourceTreeHash})`
    );
  }

  return {
    baselineId: manifest.baselineId,
    versionLabel: manifest.versionLabel,
    gitRevision: manifest.gitRevision,
    sourceTreeHash,
    candidateTreeHash,
    manifestPath: resolvedManifestPath,
    targetDir: resolvedTargetDir,
    appliedOverlays,
  };
}