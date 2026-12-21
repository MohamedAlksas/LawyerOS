import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const PINNED_POSTGRES_IMAGE =
  'public.ecr.aws/docker/library/postgres:16.8-alpine@sha256:3b057e1c2c6dfee60a30950096f3fab33be141dbb0fdd7af3d477083de94166c';

export const PINNED_RESTIC_IMAGE =
  'docker.io/restic/restic:0.17.3@sha256:8f5a62b422a2cb1277ea0dd6e826fe1acf649e5b9f02d60e5268d5fd1976255a';

export const R2_FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB Standard free tier
export const R2_OVERAGE_USD_PER_GB_MONTH = 0.015;
export const MAX_MARKER_BYTES = 16_384;
export const BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const ERROR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/;

export const FORBIDDEN_RESTORE_DB_NAMES = new Set([
  'postgres',
  'template0',
  'template1',
  'lawoffice_dev',
  'lawoffice_prod',
  'lawoffice_diwan_preview',
  'lawoffice',
]);

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function parsePostgresUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') {
    throw new Error('INVALID_DATABASE_URL: database URL is required');
  }
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('INVALID_DATABASE_URL: must use postgresql:// or postgres://');
  }
  const host = parsed.hostname.replace(/^\[(.+)\]$/, '$1').toLowerCase();
  const port = parsed.port || '5432';
  const database = decodeURI(parsed.pathname.replace(/^\//, '').split('?')[0] || '');
  const user = decodeURIComponent(parsed.username || '');
  const password = decodeURIComponent(parsed.password || '');
  if (!host || !database) {
    throw new Error('INVALID_DATABASE_URL: host and database name are required');
  }
  return { host, port, database, user, password, raw: urlStr };
}

export function areDbUrlsSameTarget(urlA, urlB) {
  const a = parsePostgresUrl(urlA);
  const b = parsePostgresUrl(urlB);
  const loopbacks = new Set(['127.0.0.1', 'localhost', '::1']);
  const sameHost = a.host === b.host || (loopbacks.has(a.host) && loopbacks.has(b.host));
  return sameHost && a.port === b.port && a.database === b.database;
}

export function sanitizeBackupId(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!BACKUP_ID_RE.test(trimmed)) {
    throw new Error(`INVALID_BACKUP_ID: "${trimmed}"`);
  }
  return trimmed;
}

export function sanitizeErrorCode(raw) {
  const cleaned = String(raw ?? 'BACKUP_FAILED').trim().toUpperCase();
  return ERROR_CODE_RE.test(cleaned) ? cleaned : 'BACKUP_FAILED';
}

export function validateObjectKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('MANIFEST_INVALID_KEY: object key must be a non-empty string');
  }
  if (key.includes('\0')) {
    throw new Error(`MANIFEST_INVALID_KEY: NUL byte rejected (${key})`);
  }
  if (key.includes('\\')) {
    throw new Error(`MANIFEST_INVALID_KEY: backslash rejected (${key})`);
  }
  if (key.startsWith('/') || /^[A-Za-z]:/.test(key)) {
    throw new Error(`MANIFEST_INVALID_KEY: absolute path rejected (${key})`);
  }
  const parts = key.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new Error(`MANIFEST_INVALID_KEY: traversal segment rejected (${key})`);
    }
  }
  const lower = parts[0].toLowerCase();
  if (lower === 'quarantine' || lower === 'tmp' || lower === 'temp') {
    throw new Error(`MANIFEST_FORBIDDEN_ZONE: transient zone "${parts[0]}" excluded (${key})`);
  }
  return key;
}

export function resolveContainedFile(rootDir, relKey, label = 'objectKey') {
  validateObjectKey(relKey);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relKey);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`PATH_TRAVERSAL_REJECTED: ${label} escapes root (${relKey})`);
  }
  return resolvedTarget;
}

export function validateRegularFileNoSymlink(rootDir, relKey) {
  const resolvedRoot = path.resolve(rootDir);
  const parts = validateObjectKey(relKey).split('/');
  let cursor = resolvedRoot;
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    if (!fs.existsSync(cursor)) {
      throw new Error(`MISSING_FILE: ${relKey}`);
    }
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new Error(`SYMLINK_REJECTED: ${relKey}`);
    }
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) {
        throw new Error(`INVALID_FILE_TYPE: non-directory parent for ${relKey}`);
      }
    } else if (!stat.isFile()) {
      throw new Error(`INVALID_FILE_TYPE: non-regular file rejected (${relKey})`);
    }
  }
  return cursor;
}

export function buildAndVerifyManifest({ backupId, dbEntries, storageReadyRoot, requiredKeyIds = [], meta = {} }) {
  const cleanBackupId = sanitizeBackupId(backupId);
  if (!Array.isArray(dbEntries)) {
    throw new Error('INVALID_MANIFEST_INPUT: dbEntries must be an array');
  }
  const seenVersionIds = new Set();
  const seenObjectKeys = new Set();
  const verifiedFiles = [];
  let totalBytes = 0n;

  for (const entry of dbEntries) {
    if (!entry || typeof entry.documentVersionId !== 'string' || !entry.documentVersionId.trim()) {
      throw new Error('INVALID_MANIFEST_ENTRY: documentVersionId is required');
    }
    if (seenVersionIds.has(entry.documentVersionId)) {
      throw new Error(`DUPLICATE_MANIFEST_VERSION: ${entry.documentVersionId}`);
    }
    seenVersionIds.add(entry.documentVersionId);

    const key = validateObjectKey(entry.objectKey);
    if (seenObjectKeys.has(key)) {
      throw new Error(`DUPLICATE_MANIFEST_OBJECT_KEY: ${key}`);
    }
    seenObjectKeys.add(key);

    const fullPath = validateRegularFileNoSymlink(storageReadyRoot, key);
    const stat = fs.lstatSync(fullPath);
    if (Number.isInteger(entry.sizeBytes) && stat.size !== entry.sizeBytes) {
      throw new Error(
        `FILE_SIZE_MISMATCH: ${key} db=${entry.sizeBytes} disk=${stat.size}`
      );
    }
    const actualSha256 = sha256File(fullPath);
    if (typeof entry.sha256 === 'string' && entry.sha256.trim() && entry.sha256 !== actualSha256) {
      throw new Error(
        `FILE_CHECKSUM_MISMATCH: ${key} db=${entry.sha256} disk=${actualSha256}`
      );
    }
    totalBytes += BigInt(stat.size);
    verifiedFiles.push({
      documentVersionId: entry.documentVersionId,
      documentId: entry.documentId,
      versionNumber: entry.versionNumber,
      objectKey: key,
      sizeBytes: stat.size,
      sha256: actualSha256,
      uploadStatus: entry.uploadStatus ?? 'READY',
      scanStatus: entry.scanStatus ?? 'NOT_SCANNED_POLICY',
      isCurrentVersion: Boolean(entry.isCurrentVersion),
    });
  }

  verifiedFiles.sort((a, b) =>
    a.objectKey < b.objectKey ? -1 : a.objectKey > b.objectKey ? 1 : 0
  );

  return {
    schemaVersion: 1,
    backupId: cleanBackupId,
    generatedAtUtc: new Date().toISOString(),
    snapshotConsistentAt: meta.snapshotConsistentAt ?? new Date().toISOString(),
    appReleaseVersion: meta.appReleaseVersion ?? null,
    gitRevision: meta.gitRevision ?? null,
    schemaMigrationCount: meta.schemaMigrationCount ?? null,
    latestMigrationName: meta.latestMigrationName ?? null,
    tableCounts: meta.tableCounts ?? {},
    dump: meta.dump ?? null,
    requiredKeyIds: Array.from(new Set(requiredKeyIds.filter(Boolean))).sort(),
    documentVersionCount: verifiedFiles.length,
    totalBytes: totalBytes.toString(),
    files: verifiedFiles,
  };
}

export function validateManifestObject(manifest) {
  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 1) {
    throw new Error('INVALID_MANIFEST: schemaVersion must be 1');
  }
  sanitizeBackupId(manifest.backupId);
  if (!Array.isArray(manifest.files)) {
    throw new Error('INVALID_MANIFEST: files must be an array');
  }
  const seenVersionIds = new Set();
  const seenKeys = new Set();
  for (const file of manifest.files) {
    if (!file || typeof file.documentVersionId !== 'string' || !file.documentVersionId.trim()) {
      throw new Error('INVALID_MANIFEST: file.documentVersionId required');
    }
    if (seenVersionIds.has(file.documentVersionId)) {
      throw new Error(`DUPLICATE_MANIFEST_VERSION: ${file.documentVersionId}`);
    }
    seenVersionIds.add(file.documentVersionId);
    const key = validateObjectKey(file.objectKey);
    if (seenKeys.has(key)) {
      throw new Error(`DUPLICATE_MANIFEST_OBJECT_KEY: ${key}`);
    }
    seenKeys.add(key);
    if (!Number.isInteger(file.sizeBytes) || file.sizeBytes < 0) {
      throw new Error(`INVALID_MANIFEST_FILE_SIZE: ${key}`);
    }
    if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error(`INVALID_MANIFEST_SHA256: ${key}`);
    }
  }
  if (!Array.isArray(manifest.requiredKeyIds)) {
    throw new Error('INVALID_MANIFEST: requiredKeyIds must be an array');
  }
  if (manifest.dump !== undefined && manifest.dump !== null) {
    if (typeof manifest.dump !== 'object' || Array.isArray(manifest.dump)) {
      throw new Error('INVALID_MANIFEST: dump must be an object');
    }
    if (manifest.dump.file !== undefined) {
      validateObjectKey(manifest.dump.file);
    }
  }
  return true;
}

export function verifyManifestFilesOnDisk(manifest, readyRoot) {
  validateManifestObject(manifest);
  let verifiedBytes = 0n;
  for (const file of manifest.files) {
    const fullPath = validateRegularFileNoSymlink(readyRoot, file.objectKey);
    const stat = fs.lstatSync(fullPath);
    if (stat.size !== file.sizeBytes) {
      throw new Error(
        `FILE_SIZE_MISMATCH: ${file.objectKey} manifest=${file.sizeBytes} disk=${stat.size}`
      );
    }
    const actualSha = sha256File(fullPath);
    if (actualSha !== file.sha256) {
      throw new Error(
        `FILE_CHECKSUM_MISMATCH: ${file.objectKey} manifest=${file.sha256} disk=${actualSha}`
      );
    }
    verifiedBytes += BigInt(stat.size);
  }
  return {
    verifiedCount: manifest.files.length,
    verifiedBytes: verifiedBytes.toString(),
  };
}

export function writeBackupStatusMarkerAtomic({
  markerPath,
  lastAttemptStatus,
  lastAttemptAt,
  lastHealthyBackupAt,
  backupId,
  repository,
  errorCode,
}) {
  const resolved = path.resolve(markerPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const attemptIso = lastAttemptAt ?? new Date().toISOString();
  let healthyIso = null;
  if (lastAttemptStatus === 'SUCCESS') {
    healthyIso = lastHealthyBackupAt ?? attemptIso;
  } else if (lastHealthyBackupAt !== undefined) {
    healthyIso = lastHealthyBackupAt;
  } else {
    try {
      const stat = fs.lstatSync(resolved);
      if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= MAX_MARKER_BYTES) {
        const existing = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        if (typeof existing?.lastHealthyBackupAt === 'string' && !Number.isNaN(Date.parse(existing.lastHealthyBackupAt))) {
          healthyIso = existing.lastHealthyBackupAt;
        }
      }
    } catch {
      healthyIso = null;
    }
  }

  const payload = {
    schemaVersion: 1,
    lastAttemptStatus,
    lastAttemptAt: attemptIso,
    lastHealthyBackupAt: healthyIso,
    ...(backupId ? { backupId: sanitizeBackupId(backupId) } : {}),
    ...(repository ? { repository } : {}),
    ...(lastAttemptStatus === 'FAILED' ? { errorCode: sanitizeErrorCode(errorCode) } : {}),
  };

  const json = JSON.stringify(payload, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > MAX_MARKER_BYTES) {
    throw new Error('BACKUP_MARKER_TOO_LARGE');
  }

  const tmpPath = path.join(dir, `.backup-status.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o644);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o644);
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    fs.chownSync(tmpPath, 10001, 10001);
  }
  fs.renameSync(tmpPath, resolved);
  if (process.platform !== 'win32') {
    let dirFd;
    try {
      dirFd = fs.openSync(dir, 'r');
      fs.fsyncSync(dirFd);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : '';
      if (code !== 'EINVAL' && code !== 'EBADF') {
        throw err;
      }
    } finally {
      if (dirFd !== undefined) fs.closeSync(dirFd);
    }
  }
  return payload;
}

function resolveRealpathOrAncestor(targetPath) {
  let cursor = path.resolve(targetPath);
  const missingTail = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let realBase = cursor;
  try {
    if (fs.existsSync(cursor)) {
      realBase = fs.realpathSync(cursor);
    }
  } catch {
    realBase = path.resolve(cursor);
  }
  return path.join(realBase, ...missingTail);
}

export function assertSafeRestoreDestination({
  targetDbUrl,
  sourceDbUrl,
  targetStorageRoot,
  sourceStorageRoot,
  allowDbNames = [],
}) {
  const target = parsePostgresUrl(targetDbUrl);
  if (sourceDbUrl && areDbUrlsSameTarget(targetDbUrl, sourceDbUrl)) {
    throw new Error('UNSAFE_RESTORE_DESTINATION: targetDbUrl matches sourceDbUrl');
  }
  const allowSet = new Set(allowDbNames.map((d) => d.toLowerCase()));
  if (FORBIDDEN_RESTORE_DB_NAMES.has(target.database.toLowerCase()) && !allowSet.has(target.database.toLowerCase())) {
    throw new Error(`UNSAFE_RESTORE_DESTINATION: refusing protected database "${target.database}"`);
  }
  if (sourceStorageRoot && targetStorageRoot) {
    const src = resolveRealpathOrAncestor(sourceStorageRoot);
    const dst = resolveRealpathOrAncestor(targetStorageRoot);
    const srcNorm = process.platform === 'win32' ? src.toLowerCase() : src;
    const dstNorm = process.platform === 'win32' ? dst.toLowerCase() : dst;
    if (
      srcNorm === dstNorm ||
      dstNorm.startsWith(srcNorm + path.sep) ||
      srcNorm.startsWith(dstNorm + path.sep)
    ) {
      throw new Error('UNSAFE_RESTORE_DESTINATION: targetStorageRoot overlaps sourceStorageRoot');
    }
  }
  return target;
}

export function estimateR2StorageProjection({
  currentBytes,
  monthlyGrowthBytes = 50 * 1024 * 1024,
  dailyRetained = 14,
  weeklyRetained = 8,
  monthlyRetained = 12,
  dedupFactor = 1.25,
}) {
  const baseBytes = Math.max(0, Number(currentBytes) || 0);
  const projected12mRaw = baseBytes + monthlyGrowthBytes * 12;
  // Restic deduplicates unchanged immutable document files across snapshots.
  const estimatedRepoBytesNow = Math.round(baseBytes * dedupFactor);
  const estimatedRepoBytes12m = Math.round(projected12mRaw * dedupFactor);
  const overFreeTierNow = estimatedRepoBytesNow > R2_FREE_TIER_BYTES;
  const overFreeTier12m = estimatedRepoBytes12m > R2_FREE_TIER_BYTES;
  const billableGb12m = Math.max(0, (estimatedRepoBytes12m - R2_FREE_TIER_BYTES) / (1024 * 1024 * 1024));
  return {
    freeTierThresholdBytes: R2_FREE_TIER_BYTES,
    retentionPolicy: { daily: dailyRetained, weekly: weeklyRetained, monthly: monthlyRetained },
    dedupFactor,
    estimatedRepoBytesNow,
    estimatedRepoBytes12m,
    overFreeTierNow,
    overFreeTier12m,
    estimatedMonthlyUsdAt12m: Number((billableGb12m * R2_OVERAGE_USD_PER_GB_MONTH).toFixed(4)),
  };
}

function commandVersionOutput(bin) {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  if (res.status !== 0) return null;
  return `${res.stdout || ''}\n${res.stderr || ''}`.trim();
}

function hasMajorVersion16(bin) {
  const out = commandVersionOutput(bin);
  if (!out) return false;
  return /\b16(?:\.\d+)?\b/.test(out);
}

let cachedHasHostPg = null;
let cachedHasHostRestic = null;

export function hasHostPg16() {
  if (cachedHasHostPg === null) {
    cachedHasHostPg =
      hasMajorVersion16('pg_dump') &&
      hasMajorVersion16('pg_restore') &&
      hasMajorVersion16('psql');
  }
  return cachedHasHostPg;
}

export function hasHostRestic() {
  if (cachedHasHostRestic === null) {
    cachedHasHostRestic = commandVersionOutput('restic') !== null;
  }
  return cachedHasHostRestic;
}

function linuxDockerSecurityArgs() {
  const args = [
    '--read-only',
    '--tmpfs', '/tmp',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '-e', 'HOME=/tmp',
  ];
  if (
    process.platform === 'linux' &&
    typeof process.getuid === 'function' &&
    typeof process.getgid === 'function'
  ) {
    args.push('--user', `${process.getuid()}:${process.getgid()}`);
  }
  return args;
}

function dockerHostAddress(host) {
  if (process.platform === 'linux') return host;
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    return 'host.docker.internal';
  }
  return host;
}

function dockerBindMount(hostPath, containerPath, mode = 'rw') {
  const resolved = path.resolve(hostPath);
  return `${resolved}:${containerPath}:${mode}`;
}

export function runPgTool({ tool, dbUrl, args = [], hostArgs, mounts = [], inputBuffer, envExtra = {}, timeoutMs = 120_000 }) {
  if (!['pg_dump', 'pg_restore', 'psql'].includes(tool)) {
    throw new Error(`UNSUPPORTED_PG_TOOL: ${tool}`);
  }
  const useHost = hasHostPg16();
  const parsed = parsePostgresUrl(dbUrl);
  const childEnv = {
    ...process.env,
    ...envExtra,
    PGPASSWORD: parsed.password,
  };

  if (useHost) {
    const selectedArgs = hostArgs ?? args;
    const fullArgs = [
      '-h', parsed.host,
      '-p', parsed.port,
      '-U', parsed.user,
      '-d', parsed.database,
      ...selectedArgs,
    ];
    return spawnSync(tool, fullArgs, {
      env: childEnv,
      input: inputBuffer,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 50 * 1024 * 1024,
    });
  }

  const dockerArgs = ['run', '--rm', '-i', ...linuxDockerSecurityArgs()];
  if (process.platform === 'linux') {
    dockerArgs.push('--network=host');
  }
  dockerArgs.push('-e', 'PGPASSWORD');
  for (const m of mounts) {
    dockerArgs.push('-v', dockerBindMount(m.hostPath, m.containerPath, m.mode ?? 'rw'));
  }
  dockerArgs.push(
    PINNED_POSTGRES_IMAGE,
    tool,
    '-h', dockerHostAddress(parsed.host),
    '-p', parsed.port,
    '-U', parsed.user,
    '-d', parsed.database,
    ...args
  );

  return spawnSync('docker', dockerArgs, {
    env: childEnv,
    input: inputBuffer,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 50 * 1024 * 1024,
  });
}

export function runRestic({ repo, password, args = [], hostArgs, mounts = [], envExtra = {}, timeoutMs = 300_000 }) {
  if (!repo || typeof repo !== 'string') {
    throw new Error('MISSING_RESTIC_REPOSITORY');
  }
  if (!password || typeof password !== 'string') {
    throw new Error('MISSING_RESTIC_PASSWORD');
  }
  const useHost = hasHostRestic();

  const isLocalRepo = !/^(s3|r2|b2|sftp|rest|azure|gs|swift):/i.test(repo);
  const childEnv = {
    ...process.env,
    ...envExtra,
    RESTIC_PASSWORD: password,
    RESTIC_REPOSITORY: isLocalRepo ? path.resolve(repo) : repo,
  };

  if (useHost) {
    return spawnSync('restic', hostArgs ?? args, {
      env: childEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 50 * 1024 * 1024,
    });
  }

  const dockerArgs = [
    'run', '--rm',
    ...linuxDockerSecurityArgs(),
    '-e', 'RESTIC_CACHE_DIR=/tmp/restic-cache',
    '-e', 'RESTIC_PASSWORD',
    '-e', 'RESTIC_REPOSITORY',
  ];
  if (process.platform === 'linux') {
    dockerArgs.push('--network=host');
  }
  for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_DEFAULT_REGION', 'AWS_SESSION_TOKEN']) {
    if (childEnv[key]) {
      dockerArgs.push('-e', key);
    }
  }
  if (isLocalRepo) {
    const resolvedRepo = path.resolve(repo);
    fs.mkdirSync(resolvedRepo, { recursive: true });
    childEnv.RESTIC_REPOSITORY = '/repo';
    dockerArgs.push('-v', dockerBindMount(resolvedRepo, '/repo', 'rw'));
  }
  for (const m of mounts) {
    dockerArgs.push('-v', dockerBindMount(m.hostPath, m.containerPath, m.mode ?? 'rw'));
  }
  dockerArgs.push(PINNED_RESTIC_IMAGE, ...args);

  return spawnSync('docker', dockerArgs, {
    env: childEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 50 * 1024 * 1024,
  });
}

export function assertNoSecretCliFlags(flags, forbiddenFlags = []) {
  for (const name of forbiddenFlags) {
    if (Object.hasOwn(flags, name)) {
      throw new Error(
        `FORBIDDEN_SECRET_CLI_FLAG: --${name} is forbidden on argv; pass secrets via environment variables or *_FILE secret paths`
      );
    }
  }
}

export function readSecretEnvOrFile(envName, fileEnvName) {
  const direct = process.env[envName];
  if (direct && direct.trim()) return direct.trim();
  const filePath = fileEnvName ? process.env[fileEnvName] : undefined;
  if (filePath && filePath.trim()) {
    const resolved = path.resolve(filePath.trim());
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`INVALID_SECRET_FILE: ${fileEnvName} must reference a regular file`);
    }
    return fs.readFileSync(resolved, 'utf8').trim();
  }
  return undefined;
}

export function copyDirectoryRegularFiles(srcRoot, dstRoot) {
  const resolvedSrc = path.resolve(srcRoot);
  const resolvedDst = path.resolve(dstRoot);
  fs.mkdirSync(resolvedDst, { recursive: true });
  let count = 0;
  let bytes = 0n;

  function walk(curSrc, curDst) {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const sPath = path.join(curSrc, entry.name);
      const dPath = path.join(curDst, entry.name);
      const stat = fs.lstatSync(sPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`SYMLINK_REJECTED: ${sPath}`);
      }
      if (stat.isDirectory()) {
        fs.mkdirSync(dPath, { recursive: true });
        walk(sPath, dPath);
      } else if (stat.isFile()) {
        fs.copyFileSync(sPath, dPath);
        count += 1;
        bytes += BigInt(stat.size);
      }
    }
  }
  walk(resolvedSrc, resolvedDst);
  return { count, bytes: bytes.toString() };
}

export function ensureLocalResticRepoInitialized({ repo, password, envExtra = {} }) {
  const isLocalRepo = !/^(s3|r2|b2|sftp|rest|azure|gs|swift):/i.test(repo);
  if (isLocalRepo) {
    fs.mkdirSync(path.resolve(repo), { recursive: true });
    if (fs.existsSync(path.join(path.resolve(repo), 'config'))) {
      return { initialized: false, alreadyExists: true };
    }
  }
  const check = runRestic({ repo, password, args: ['snapshots', '--json'], envExtra });
  if (check.status === 0) {
    return { initialized: false, alreadyExists: true };
  }
  const init = runRestic({ repo, password, args: ['init'], envExtra });
  if (init.status !== 0) {
    throw new Error(`RESTIC_INIT_FAILED: ${init.stderr || init.stdout}`);
  }
  return { initialized: true, alreadyExists: false };
}

export function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  return flags;
}
