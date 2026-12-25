import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REMOTE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const SNAPSHOT_ID_RE = /^[0-9a-f]{64}$/;

const ALLOWLISTED_PLATFORM_ENV_KEYS_UPPER = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'DOCKER_API_VERSION',
]);

const FORBIDDEN_ENV_PREFIXES = [
  'RESTIC_',
  'RESTIC_PRUNE_',
  'R2_',
  'AWS_',
  'BACKUP_',
  'LAWOFFICE_',
  'RETENTION_',
  'KEEP_',
  'COMPOSE_',
  'DOTENV_',
];

const FORBIDDEN_ENV_EXACT_UPPER = new Set([
  'RESTORE_MODE',
  'REMINDER_DISPATCH_DISABLED',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'NODE_OPTIONS',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
]);

export const RESTIC_ENV_KEYS_TO_PIN = [
  'RESTIC_REPOSITORY',
  'RESTIC_PRUNE_REPOSITORY',
  'RESTIC_PASSWORD',
  'RESTIC_PRUNE_PASSWORD',
  'RESTIC_PASSWORD_FILE',
  'RESTIC_PRUNE_PASSWORD_FILE',
] as const;

const RESTIC_ENV_KEYS_TO_PIN_UPPER = new Set<string>(RESTIC_ENV_KEYS_TO_PIN);

function normalizeForCompare(p: string): string {
  const normalized = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  if (!rel || rel === '.') return false;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  const normParent = normalizeForCompare(parentDir);
  const normCandidate = normalizeForCompare(candidatePath);
  if (normCandidate === normParent) return false;
  return normCandidate.startsWith(`${normParent}/`);
}

function assertNoSymlinkAlongPath(anchorDir: string, relativePath: string, errorCode: string): void {
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);
  let current = anchorDir;
  for (const part of parts) {
    if (part === '..' || part === '.') {
      throw new Error(`${errorCode}: unsafe relative path segment "${part}"`);
    }
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        break;
      }
      throw new Error(`${errorCode}: cannot lstat path component "${current}": ${code ?? String(err)}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`${errorCode}: symbolic link forbidden in disposable test path "${current}"`);
    }
  }
}

function validateOwnedRoot(ownedRoot: string): string {
  if (typeof ownedRoot !== 'string' || !ownedRoot.trim() || ownedRoot.includes('\0')) {
    throw new Error('NON_DISPOSABLE_TEST_ROOT: ownedRoot must be a non-empty path without null bytes');
  }
  if (REMOTE_SCHEME_RE.test(ownedRoot) && !WINDOWS_DRIVE_RE.test(ownedRoot)) {
    throw new Error(`NON_DISPOSABLE_TEST_ROOT: URL scheme forbidden in ownedRoot "${ownedRoot}"`);
  }
  if (ownedRoot.startsWith('//') || ownedRoot.startsWith('\\\\')) {
    throw new Error(`NON_DISPOSABLE_TEST_ROOT: network/UNC path forbidden in ownedRoot "${ownedRoot}"`);
  }
  const resolvedRoot = path.resolve(ownedRoot);
  const rootStat = fs.lstatSync(resolvedRoot);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`SYMLINK_RESTIC_REPO_FORBIDDEN: ownedRoot is a symbolic link "${resolvedRoot}"`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`NON_DISPOSABLE_TEST_ROOT: ownedRoot is not a directory "${resolvedRoot}"`);
  }
  const canonicalTmp = fs.realpathSync(os.tmpdir());
  const canonicalOwned = fs.realpathSync(resolvedRoot);
  if (!isStrictlyInside(canonicalTmp, canonicalOwned)) {
    throw new Error(
      `NON_DISPOSABLE_TEST_ROOT: ownedRoot "${canonicalOwned}" must be strictly inside temp dir "${canonicalTmp}"`
    );
  }
  const relFromTmp = path.relative(canonicalTmp, canonicalOwned);
  assertNoSymlinkAlongPath(canonicalTmp, relFromTmp, 'SYMLINK_RESTIC_REPO_FORBIDDEN');
  return canonicalOwned;
}

/**
 * Validates that a restic repository path is a genuine, non-symlink, local disposable
 * directory strictly contained within a test-owned temporary root.
 */
export function assertDisposableLocalResticRepo(repoPath: string, ownedRoot: string): string {
  if (typeof repoPath !== 'string' || !repoPath.trim() || repoPath.includes('\0')) {
    throw new Error('NON_DISPOSABLE_RESTIC_REPO: repoPath must be a non-empty path without null bytes');
  }
  const trimmed = repoPath.trim();
  if (REMOTE_SCHEME_RE.test(trimmed) && !WINDOWS_DRIVE_RE.test(trimmed)) {
    throw new Error(`NON_DISPOSABLE_RESTIC_REPO: remote/URL repository scheme is forbidden: "${trimmed}"`);
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    throw new Error(`NON_DISPOSABLE_RESTIC_REPO: network/UNC repository path is forbidden: "${trimmed}"`);
  }

  const canonicalOwned = validateOwnedRoot(ownedRoot);
  const rawOwnedAbs = path.resolve(ownedRoot);
  const candidateAbs = path.resolve(trimmed);

  // Check containment relative to the caller-supplied ownedRoot (handles Windows 8.3 paths / case)
  const relFromRaw = path.relative(rawOwnedAbs, candidateAbs);
  const escapesRaw =
    !relFromRaw ||
    relFromRaw === '.' ||
    relFromRaw === '..' ||
    relFromRaw.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRaw);
  const relFromCanonical = path.relative(canonicalOwned, candidateAbs);
  const escapesCanonical =
    !relFromCanonical ||
    relFromCanonical === '.' ||
    relFromCanonical === '..' ||
    relFromCanonical.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromCanonical);

  if (escapesRaw && escapesCanonical) {
    throw new Error(
      `NON_DISPOSABLE_RESTIC_REPO: repository "${candidateAbs}" is not strictly inside ownedRoot "${canonicalOwned}"`
    );
  }

  const effectiveRel = escapesCanonical ? relFromRaw : relFromCanonical;
  assertNoSymlinkAlongPath(canonicalOwned, effectiveRel, 'SYMLINK_RESTIC_REPO_FORBIDDEN');

  const mappedCandidate = path.join(canonicalOwned, effectiveRel);
  let canonicalRepo: string;
  try {
    const stat = fs.lstatSync(mappedCandidate);
    if (stat.isSymbolicLink()) {
      throw new Error(`SYMLINK_RESTIC_REPO_FORBIDDEN: repository path is a symbolic link "${mappedCandidate}"`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`NON_DIRECTORY_RESTIC_REPO: repository path is not a directory "${mappedCandidate}"`);
    }
    canonicalRepo = fs.realpathSync(mappedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      canonicalRepo = mappedCandidate;
    } else {
      throw err;
    }
  }

  if (!isStrictlyInside(canonicalOwned, canonicalRepo)) {
    throw new Error(
      `NON_DISPOSABLE_RESTIC_REPO: canonical repository "${canonicalRepo}" escaped ownedRoot "${canonicalOwned}"`
    );
  }

  return canonicalRepo;
}

/**
 * Validates that a local secret/password file is a regular non-symlink file strictly inside ownedRoot.
 */
export function assertDisposableLocalFile(filePath: string, ownedRoot: string): string {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    throw new Error('NON_DISPOSABLE_FILE: filePath must be a non-empty path without null bytes');
  }
  const canonicalOwned = validateOwnedRoot(ownedRoot);
  const rawOwnedAbs = path.resolve(ownedRoot);
  const candidateAbs = path.resolve(filePath.trim());

  const relFromRaw = path.relative(rawOwnedAbs, candidateAbs);
  const escapesRaw =
    !relFromRaw ||
    relFromRaw === '.' ||
    relFromRaw === '..' ||
    relFromRaw.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRaw);
  const relFromCanonical = path.relative(canonicalOwned, candidateAbs);
  const escapesCanonical =
    !relFromCanonical ||
    relFromCanonical === '.' ||
    relFromCanonical === '..' ||
    relFromCanonical.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromCanonical);

  if (escapesRaw && escapesCanonical) {
    throw new Error(
      `NON_DISPOSABLE_FILE: file "${candidateAbs}" is not strictly inside ownedRoot "${canonicalOwned}"`
    );
  }

  const effectiveRel = escapesCanonical ? relFromRaw : relFromCanonical;
  assertNoSymlinkAlongPath(canonicalOwned, effectiveRel, 'SYMLINK_FILE_FORBIDDEN');

  const mappedCandidate = path.join(canonicalOwned, effectiveRel);
  const stat = fs.lstatSync(mappedCandidate);
  if (stat.isSymbolicLink()) {
    throw new Error(`SYMLINK_FILE_FORBIDDEN: file is a symbolic link "${mappedCandidate}"`);
  }
  if (!stat.isFile()) {
    throw new Error(`NON_REGULAR_FILE: expected a regular file at "${mappedCandidate}"`);
  }
  const canonicalFile = fs.realpathSync(mappedCandidate);
  if (!isStrictlyInside(canonicalOwned, canonicalFile)) {
    throw new Error(
      `NON_DISPOSABLE_FILE: canonical file "${canonicalFile}" escaped ownedRoot "${canonicalOwned}"`
    );
  }
  return canonicalFile;
}

function isLocalDockerHost(dockerHost: string): boolean {
  const trimmed = dockerHost.trim();
  if (!trimmed) return true;
  if (/^(npipe|unix):\/\//i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'unix:' || proto === 'npipe:') return true;
    if (proto === 'tcp:' || proto === 'http:' || proto === 'https:') {
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Ensures Docker environment settings cannot route container commands to a remote context/daemon.
 */
export function assertLocalDockerContext(env: Record<string, string | undefined> = process.env): void {
  const dockerHost = env.DOCKER_HOST;
  if (typeof dockerHost === 'string' && dockerHost.trim() && !isLocalDockerHost(dockerHost)) {
    throw new Error(`NON_LOCAL_DOCKER_HOST: refusing non-local DOCKER_HOST "${dockerHost.trim()}"`);
  }
  for (const forbidden of ['DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'] as const) {
    const val = env[forbidden];
    if (typeof val === 'string' && val.trim()) {
      throw new Error(`FORBIDDEN_DOCKER_ENV: ${forbidden} must be unset/excluded in isolated tests`);
    }
  }
}

/**
 * Verifies both Docker environment variables and the active Docker CLI context endpoint are local.
 */
export function assertActiveDockerContextIsLocal(env: Record<string, string | undefined> = process.env): string {
  assertLocalDockerContext(env);
  const res = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    env: buildIsolatedTestEnv({ baseEnv: env }),
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`DOCKER_CONTEXT_INSPECT_FAILED: exit ${String(res.status)} ${String(res.stderr ?? '').trim()}`);
  }
  const endpoint = String(res.stdout ?? '').trim();
  if (endpoint && !isLocalDockerHost(endpoint)) {
    throw new Error(`NON_LOCAL_DOCKER_CONTEXT: refusing active Docker context endpoint "${endpoint}"`);
  }
  return endpoint;
}

function isForbiddenInheritedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_ENV_EXACT_UPPER.has(upper)) return true;
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export interface BuildIsolatedTestEnvOptions {
  baseEnv?: Record<string, string | undefined>;
  extra?: Record<string, string | undefined>;
  forCompose?: boolean;
}

/**
 * Builds a narrow, allowlisted child environment starting from `{}` (never `{ ...process.env }`).
 * Excludes all restic, R2, AWS, backup, LawOffice, retention, compose, dotenv, and remote Docker vars.
 */
export function buildIsolatedTestEnv(opts: BuildIsolatedTestEnvOptions = {}): NodeJS.ProcessEnv {
  const baseEnv = opts.baseEnv ?? process.env;
  const out: Record<string, string | undefined> = {};

  for (const key of Object.keys(baseEnv)) {
    if (isForbiddenInheritedEnvKey(key)) continue;
    const upper = key.toUpperCase();
    if (upper === 'DOCKER_HOST') {
      const val = baseEnv[key];
      if (typeof val === 'string' && val.trim()) {
        if (!isLocalDockerHost(val)) {
          throw new Error(`NON_LOCAL_DOCKER_HOST: refusing non-local DOCKER_HOST "${val.trim()}"`);
        }
        out.DOCKER_HOST = val;
      }
      continue;
    }
    if (ALLOWLISTED_PLATFORM_ENV_KEYS_UPPER.has(upper)) {
      const val = baseEnv[key];
      if (val !== undefined) {
        out[key] = val;
      }
    }
  }

  // Always enforce clean defaults for known sensitive keys
  out.NODE_ENV = 'test';
  if (opts.forCompose) {
    out.COMPOSE_DISABLE_ENV_FILE = '1';
  }

  if (opts.extra) {
    for (const [key, val] of Object.entries(opts.extra)) {
      if (val === undefined) {
        delete out[key];
      } else {
        out[key] = val;
      }
    }
  }

  return out as NodeJS.ProcessEnv;
}

export interface BuildIsolatedResticCliEnvOptions {
  baseEnv?: Record<string, string | undefined>;
  repoPath: string;
  ownedRoot: string;
  password?: string;
  passwordFile?: string;
  extra?: Record<string, string | undefined>;
}

/**
 * Builds an isolated environment for restic/retention CLIs that pins BOTH standard and prune-specific
 * repository and credential variables exclusively to a validated disposable local fixture.
 */
export function buildIsolatedResticCliEnv(
  opts: BuildIsolatedResticCliEnvOptions
): { env: NodeJS.ProcessEnv; verifiedRepo: string } {
  const verifiedRepo = assertDisposableLocalResticRepo(opts.repoPath, opts.ownedRoot);
  const hasPasswordFile = typeof opts.passwordFile === 'string' && opts.passwordFile.trim().length > 0;
  const hasPassword = typeof opts.password === 'string' && opts.password.length > 0;

  if (!hasPasswordFile && !hasPassword) {
    throw new Error('MISSING_DISPOSABLE_RESTIC_CREDENTIAL: provide password or passwordFile');
  }
  if (hasPasswordFile && hasPassword) {
    throw new Error('AMBIGUOUS_DISPOSABLE_RESTIC_CREDENTIAL: provide only one of password or passwordFile');
  }

  const env = buildIsolatedTestEnv({ baseEnv: opts.baseEnv });

  // Explicitly clear and pin every repo & credential variable (standard + prune-specific)
  env.RESTIC_REPOSITORY = verifiedRepo;
  env.RESTIC_PRUNE_REPOSITORY = verifiedRepo;

  if (hasPasswordFile) {
    const verifiedPwFile = assertDisposableLocalFile(opts.passwordFile!, opts.ownedRoot);
    env.RESTIC_PASSWORD_FILE = verifiedPwFile;
    env.RESTIC_PRUNE_PASSWORD_FILE = verifiedPwFile;
    delete env.RESTIC_PASSWORD;
    delete env.RESTIC_PRUNE_PASSWORD;
  } else {
    env.RESTIC_PASSWORD = opts.password!;
    env.RESTIC_PRUNE_PASSWORD = opts.password!;
    delete env.RESTIC_PASSWORD_FILE;
    delete env.RESTIC_PRUNE_PASSWORD_FILE;
  }

  if (opts.extra) {
    for (const [key, val] of Object.entries(opts.extra)) {
      if (RESTIC_ENV_KEYS_TO_PIN_UPPER.has(key.toUpperCase())) {
        throw new Error(`RESTIC_PIN_OVERRIDE_FORBIDDEN: extra cannot override pinned key "${key}"`);
      }
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }

  return { env, verifiedRepo };
}

export interface VerifyComposeResticTargetMountOptions {
  configJson: Record<string, unknown>;
  serviceName: string;
  expectedHostRepo?: string;
  ownedRoot?: string;
  expectedContainerPath?: string;
  requireWritable?: boolean;
}

const FORBIDDEN_COMPOSE_ENV_EXACT_UPPER = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'RESTIC_PRUNE_REPOSITORY',
  'RESTIC_PASSWORD',
  'RESTIC_PRUNE_PASSWORD',
  'RESTIC_PRUNE_PASSWORD_FILE',
]);

/**
 * Verifies rendered `docker compose config --format json` output binds the expected disposable
 * local repository path with no ambient AWS/R2/prune credentials.
 * Allows static Compose defaults such as `AWS_DEFAULT_REGION=auto` and mounted `RESTIC_PASSWORD_FILE`.
 */
export function verifyComposeResticTargetMount(
  opts: VerifyComposeResticTargetMountOptions
): { hostRepo: string | null; containerPath: string } {
  const expectedContainerPath = opts.expectedContainerPath ?? '/local-repo';
  const requireWritable = opts.requireWritable ?? true;
  const services = (opts.configJson?.services ?? {}) as Record<
    string,
    {
      environment?: Record<string, string | null | undefined>;
      volumes?: Array<{ type?: string; source?: string; target?: string; read_only?: boolean }>;
    }
  >;
  const service = services[opts.serviceName];
  if (!service) {
    throw new Error(`COMPOSE_SERVICE_MISSING: service "${opts.serviceName}" not found in config JSON`);
  }
  const env = service.environment ?? {};
  if (env.RESTIC_REPOSITORY !== expectedContainerPath) {
    throw new Error(
      `COMPOSE_RESTIC_REPO_MISMATCH: ${opts.serviceName}.environment.RESTIC_REPOSITORY is "${String(env.RESTIC_REPOSITORY)}", expected "${expectedContainerPath}"`
    );
  }
  for (const [envKey, rawVal] of Object.entries(env)) {
    const upper = envKey.toUpperCase();
    const val = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (!val) continue;
    if (FORBIDDEN_COMPOSE_ENV_EXACT_UPPER.has(upper) || upper.startsWith('R2_')) {
      throw new Error(
        `COMPOSE_UNEXPECTED_CLOUD_CREDENTIAL: ${opts.serviceName} unexpectedly contains ${envKey}`
      );
    }
  }

  const volumes = Array.isArray(service.volumes) ? service.volumes : [];
  const repoMount = volumes.find((v) => v.target === expectedContainerPath);
  if (!repoMount) {
    throw new Error(
      `COMPOSE_RESTIC_MOUNT_MISSING: ${opts.serviceName} lacks volume mount targeting "${expectedContainerPath}"`
    );
  }
  if (repoMount.type && repoMount.type !== 'bind') {
    throw new Error(
      `COMPOSE_RESTIC_MOUNT_NOT_BIND: ${opts.serviceName} mount targeting "${expectedContainerPath}" has type "${repoMount.type}"`
    );
  }
  if (requireWritable && repoMount.read_only === true) {
    throw new Error(
      `COMPOSE_RESTIC_MOUNT_READ_ONLY: ${opts.serviceName} mount targeting "${expectedContainerPath}" must be writable`
    );
  }

  let verifiedExpectedHost: string | null = null;
  if (opts.expectedHostRepo !== undefined) {
    verifiedExpectedHost = opts.ownedRoot
      ? assertDisposableLocalResticRepo(opts.expectedHostRepo, opts.ownedRoot)
      : path.resolve(opts.expectedHostRepo);
    const actualSource = typeof repoMount.source === 'string' ? repoMount.source : '';
    if (!actualSource) {
      throw new Error(
        `COMPOSE_RESTIC_MOUNT_SOURCE_MISSING: ${opts.serviceName} mount targeting "${expectedContainerPath}" has no source`
      );
    }
    const actualCanonical = fs.existsSync(actualSource)
      ? fs.realpathSync(actualSource)
      : path.resolve(actualSource);
    const expectedCanonical = fs.existsSync(verifiedExpectedHost)
      ? fs.realpathSync(verifiedExpectedHost)
      : path.resolve(verifiedExpectedHost);
    if (normalizeForCompare(actualCanonical) !== normalizeForCompare(expectedCanonical)) {
      throw new Error(
        `COMPOSE_RESTIC_MOUNT_SOURCE_MISMATCH: mount source "${actualCanonical}" does not match expected disposable repo "${expectedCanonical}"`
      );
    }
  }

  return { hostRepo: verifiedExpectedHost, containerPath: expectedContainerPath };
}

export interface AssertPlannedRemovalsWithinInventoryOptions {
  beforeIds: string[];
  scopedIds: string[];
  plannedRemoveIds: string[];
  expectedRemoveIds?: string[];
  currentIds?: string[];
}

function assertSnapshotIdList(ids: string[], label: string): void {
  for (const id of ids) {
    if (typeof id !== 'string' || !SNAPSHOT_ID_RE.test(id)) {
      throw new Error(`INVALID_SNAPSHOT_ID: ${label} contains non-64-hex snapshot ID "${String(id)}"`);
    }
  }
}

/**
 * Verifies repository inventory stability and ensures every planned removal is an authentic,
 * scoped snapshot ID from the fixture before any live prune command executes.
 */
export function assertPlannedRemovalsWithinInventory(
  opts: AssertPlannedRemovalsWithinInventoryOptions
): { verifiedRemoveIds: string[] } {
  assertSnapshotIdList(opts.beforeIds, 'beforeIds');
  assertSnapshotIdList(opts.scopedIds, 'scopedIds');
  assertSnapshotIdList(opts.plannedRemoveIds, 'plannedRemoveIds');
  if (opts.expectedRemoveIds) assertSnapshotIdList(opts.expectedRemoveIds, 'expectedRemoveIds');
  if (opts.currentIds) assertSnapshotIdList(opts.currentIds, 'currentIds');

  const sortedBefore = [...opts.beforeIds].sort();
  if (opts.currentIds) {
    const sortedCurrent = [...opts.currentIds].sort();
    if (
      sortedCurrent.length !== sortedBefore.length ||
      sortedCurrent.some((id, idx) => id !== sortedBefore[idx])
    ) {
      throw new Error(
        `RESTIC_INVENTORY_CHANGED_BEFORE_PRUNE: expected ${sortedBefore.length} snapshots, found ${sortedCurrent.length}`
      );
    }
  }

  const beforeSet = new Set(opts.beforeIds);
  const scopedSet = new Set(opts.scopedIds);
  const seenPlanned = new Set<string>();
  for (const id of opts.plannedRemoveIds) {
    if (seenPlanned.has(id)) {
      throw new Error(`DUPLICATE_SNAPSHOT_ID_IN_PRUNE_PLAN: duplicate snapshot "${id}" in plannedRemoveIds`);
    }
    seenPlanned.add(id);
    if (!beforeSet.has(id) || !scopedSet.has(id)) {
      throw new Error(
        `FOREIGN_SNAPSHOT_ID_IN_PRUNE_PLAN: snapshot "${id}" is not in both beforeIds and scopedIds`
      );
    }
  }

  const sortedPlanned = [...opts.plannedRemoveIds].sort();
  if (opts.expectedRemoveIds) {
    const sortedExpected = [...opts.expectedRemoveIds].sort();
    if (
      sortedPlanned.length !== sortedExpected.length ||
      sortedPlanned.some((id, idx) => id !== sortedExpected[idx])
    ) {
      throw new Error(
        `PRUNE_PLAN_MISMATCH: planned removals [${sortedPlanned.length}] do not match expected [${sortedExpected.length}]`
      );
    }
  }

  return { verifiedRemoveIds: sortedPlanned };
}