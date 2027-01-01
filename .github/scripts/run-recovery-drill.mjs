#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  ERROR_CODE_RE,
  GIT_REVISION_RE,
  HEX_64_RE,
  PINNED_POSTGRES_IMAGE,
  PINNED_RESTIC_IMAGE,
  hasHostRestic,
  readBuildReleaseIdentity,
  redactSecretsInText,
} from '../../ops/scripts/backup-lib.mjs';

export const RPO_TARGET_SECONDS = 86_400;
export const RTO_TARGET_SECONDS = 14_400;
export const T20_MAX_SUBREQUESTS_PER_TICK = 48;
export const MEASUREMENT_SCOPE = 'SYNTHETIC_GITHUB_RUNNER_ONLY';

const GENERATION_ID_RE = /^gen-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const PINNED_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const SAFE_DERIVED_CODE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:[.-][A-Z0-9]+)*$/;
const KNOWN_SINGLE_WORD_CODES = new Set([
  'ABORTED',
  'EACCES',
  'ECONNREFUSED',
  'ENOENT',
  'EPERM',
  'ETIMEDOUT',
  'TIMEOUT',
]);

export const SCOPED_CONTAINER_NAME_RE =
  /^(?:t19-drill-|t20-drill-|lawoffice-(?:pg_dump|pg_restore|psql|restic)-)/;

export const SCRUB_EXACT_ENV_KEYS = Object.freeze([
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'RESTORE_DATABASE_URL',
  'SOURCE_DATABASE_URL',
  'ADMIN_DATABASE_URL',
  'DATABASE_URL_FILE',
  'RESTORE_DATABASE_URL_FILE',
  'SOURCE_DATABASE_URL_FILE',
  'OPS_DRILL_REPORT_URL',
  'OPS_DRILL_REPORT_TOKEN',
  'OPS_DRILL_REPORT_TOKEN_FILE',
  'RESTIC_REPOSITORY',
  'RESTIC_PASSWORD',
  'RESTIC_PASSWORD_FILE',
  'RESTIC_PRUNE_PASSWORD',
  'RESTIC_PRUNE_PASSWORD_FILE',
  'KEY_ESCROW_PASSPHRASE',
  'KEY_ESCROW_PASSPHRASE_FILE',
  'RESTORE_MODE',
  'LAWOFFICE_SHELL_RESTORE_MODE',
  'LAWOFFICE_RESTORE_MODE_FILE',
  'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
  'LAWOFFICE_RESTORE_MODE_HOST_FILE',
  'LAWOFFICE_ENV_FILE',
  'LAWOFFICE_SECRETS_DIR',
  'LAWOFFICE_OPS_DIR',
  'BACKUP_OFFICE_ID',
  'BACKUP_ENV',
  'BACKUP_SET_NAME',
  'BACKUP_SET_ID',
  'BACKUP_HOST_ID',
  'REMINDER_DISPATCH_DISABLED',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'PARTY_IDENTITY_ENCRYPTION_KEY',
  'PARTY_IDENTITY_KEY_ID',
  'PARTY_IDENTITY_PREVIOUS_KEYS',
  'PARTY_IDEMPOTENCY_SECRET',
  'DOCUMENTS_STORAGE_ROOT',
  'T11_E2E_STORAGE_ROOT',
  'LAWOFFICE_E2E_STORAGE_ROOT',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGDATABASE',
  'PGSSLMODE',
  'PGSSLCERT',
  'PGSSLKEY',
  'PGSSLROOTCERT',
  'PGCONNECT_TIMEOUT',
]);

const SCRUB_EXACT_ENV_KEYS_UPPER = new Set(SCRUB_EXACT_ENV_KEYS.map((k) => k.toUpperCase()));

export const UNSAFE_ENV_PREFIX_RE = /^(?:AWS_|OCI_|GOOGLE_|DRIVE_|TELEGRAM_|CLOUDFLARE_|R2_|PGSSL)/i;

const UNSAFE_CLI_FLAGS = new Set([
  'report-url',
  'report-token',
  'database-url',
  'admin-database-url',
  'target-database-url',
  'source-database-url',
  'restic-password',
  'restic-repo',
  'escrow-passphrase',
  'no-app-verify',
  'with-app-verify',
  'skip-app-verify',
  'skip-verify',
  'allow-legacy-missing-release-metadata',
]);

const ALLOWED_VALUE_CLI_FLAGS = new Set(['drill', 'app-dir', 'summary-out', 'work-root']);

const REQUIRED_BUILD_FILES = Object.freeze([
  '.next/BUILD_ID',
  '.next/server/server-reference-manifest.json',
  '.next/release-identity.json',
]);

const EXPECTED_OLD_TOTALS_PIASTRES = Object.freeze({
  feeCharge: '1500000',
  feePayment: '500000',
  reimbursableExpense: '120000',
  advanceReceipt: '300000',
});

const EXPECTED_LATEST_TOTALS_PIASTRES = Object.freeze({
  feeCharge: '1500000',
  feePayment: '750000',
  reimbursableExpense: '120000',
  advanceReceipt: '300000',
});

const SENSITIVE_OUTPUT_PATTERNS = Object.freeze([
  { label: 'postgres_url', re: /postgres(?:ql)?:\/\//i },
  { label: 'bearer_token', re: /\bbearer\s+/i },
  { label: 'cookie_header', re: /\b(?:set-cookie|cookie)\b/i },
  { label: 'unix_tmp_path', re: /\/tmp\// },
  { label: 'unix_home_path', re: /\/home\// },
  { label: 'unix_var_path', re: /\/var\// },
  { label: 'windows_drive_path', re: /[A-Za-z]:\\/ },
  { label: 't19_recovery_code', re: /drillrc/i },
  { label: 't20_recovery_code', re: /t20rc/i },
  { label: 'restic_password_field', re: /resticPassword/i },
  { label: 'escrow_passphrase_field', re: /escrowPassphrase/i },
  { label: 'better_auth_secret_field', re: /betterAuthSecret/i },
  { label: 'totp_secret_field', re: /totpSecret/i },
  { label: 'party_identity_field', re: /partyIdentity/i },
  { label: 'storage_root_field', re: /storageRoot/i },
]);

const SUMMARY_LIMITATIONS = Object.freeze([
  'Synthetic data only measured on an ephemeral GitHub-hosted runner; does not reflect live office Windows hardware or real archive volume.',
  'Does not replace offsite Cloudflare R2 or OCI Object Storage credentials, disconnected USB rotation, live Google Drive OAuth, or external watchdog checks.',
  'Runner RPO/RTO timings apply only to this disposable synthetic run and must be re-measured at production volume before real client cutover.',
]);

const GIT_ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'HOME',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TZ',
];

function codedError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.errorCode = code;
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFinitePosNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNumberAtLeast(value, min) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min;
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function buildMinimalOsEnv(sourceEnv = process.env) {
  const env = {};
  for (const key of GIT_ENV_ALLOWLIST) {
    if (typeof sourceEnv[key] === 'string' && sourceEnv[key].length > 0) {
      env[key] = sourceEnv[key];
    }
  }
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (key.startsWith('DOCKER_') && typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  return env;
}

function defaultGitExec(args, cwd) {
  return spawnSync('git', args, {
    cwd,
    env: buildMinimalOsEnv(),
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
}

function defaultDockerExec(args) {
  return spawnSync('docker', args, {
    env: buildMinimalOsEnv(),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
}

function sanitizeDerivedErrorCode(err, scrubbedValues = [], fallbackCode = 'DRILL_EXECUTION_FAILED') {
  const scrubbedLower = new Set(
    scrubbedValues
      .filter((v) => typeof v === 'string' && v.trim().length >= 4)
      .map((v) => v.trim().toLowerCase())
  );
  const accept = (candidate) => {
    if (typeof candidate !== 'string') return false;
    if (!ERROR_CODE_RE.test(candidate)) return false;
    if (scrubbedLower.has(candidate.toLowerCase())) return false;
    return true;
  };

  if (err && typeof err === 'object' && typeof err.errorCode === 'string') {
    const explicit = err.errorCode.trim().toUpperCase();
    if (accept(explicit)) return explicit;
  }

  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const redacted = redactSecretsInText(rawMessage, scrubbedValues);
  const colonIdx = redacted.indexOf(':');
  if (colonIdx > 0) {
    const prefix = redacted.slice(0, colonIdx).trim().toUpperCase();
    if (
      (SAFE_DERIVED_CODE_RE.test(prefix) || KNOWN_SINGLE_WORD_CODES.has(prefix)) &&
      accept(prefix)
    ) {
      return prefix;
    }
  }
  return fallbackCode;
}

export function parseWrapperCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw codedError('INVALID_CLI_FLAG', 'argv must be an array');
  }
  const seen = new Set();
  const values = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string' || !token.startsWith('--') || token === '--' || token.startsWith('--=')) {
      throw codedError('INVALID_CLI_FLAG', 'unexpected or malformed CLI argument');
    }

    const eqIdx = token.indexOf('=');
    const hasInlineValue = eqIdx > 0;
    const rawName = hasInlineValue ? token.slice(2, eqIdx) : token.slice(2);
    const name = rawName.trim().toLowerCase();
    if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw codedError('INVALID_CLI_FLAG', 'malformed CLI flag name');
    }

    if (UNSAFE_CLI_FLAGS.has(name)) {
      throw codedError('UNSAFE_DRILL_TARGET', `disallowed flag --${name}`);
    }

    if (seen.has(name)) {
      throw codedError('INVALID_CLI_FLAG', `duplicate flag --${name}`);
    }

    if (name === 'skip-preflight') {
      if (hasInlineValue) {
        throw codedError('INVALID_CLI_FLAG', '--skip-preflight does not accept a value');
      }
      seen.add(name);
      values.skipPreflight = true;
      continue;
    }

    if (!ALLOWED_VALUE_CLI_FLAGS.has(name)) {
      throw codedError('INVALID_CLI_FLAG', `unknown flag --${name}`);
    }

    seen.add(name);
    let rawValue;
    if (hasInlineValue) {
      rawValue = token.slice(eqIdx + 1);
    } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
      rawValue = argv[i + 1];
      i += 1;
    } else {
      throw codedError('INVALID_CLI_FLAG', `--${name} requires a value`);
    }

    if (typeof rawValue !== 'string' || rawValue.includes('\0') || rawValue.includes('\r') || rawValue.includes('\n')) {
      throw codedError('INVALID_CLI_FLAG', `--${name} contains invalid control characters`);
    }
    const trimmed = rawValue.trim();
    if (!trimmed) {
      throw codedError('INVALID_CLI_FLAG', `--${name} must not be empty`);
    }
    values[name] = trimmed;
  }

  if (values.drill !== 't19' && values.drill !== 't20') {
    throw codedError('INVALID_CLI_FLAG', '--drill must be strictly t19 or t20');
  }

  return {
    drill: values.drill,
    appDir: values['app-dir'] ?? null,
    summaryOut: values['summary-out'] ?? null,
    workRoot: values['work-root'] ?? null,
    skipPreflight: values.skipPreflight === true,
  };
}

export function resolvePostgresImageSource(env = process.env) {
  if (env?.GITHUB_ACTIONS !== 'true') return 'default';
  const raw = env.DIWAN_CI_POSTGRES_SOURCE;
  if (raw === undefined || raw === '') return 'default';
  if (raw === 'ghcr' || raw === 'ecr' || raw === 'hub') return raw;
  throw codedError('INVALID_CI_IMAGE_SOURCE', 'unsupported CI postgres image source');
}

export function assertNoUnsafeTargetEnv(env) {
  if (!isPlainObject(env)) {
    throw codedError('UNSAFE_DRILL_TARGET', 'environment map must be an object');
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SCRUB_EXACT_ENV_KEYS_UPPER.has(key.toUpperCase())) {
      throw codedError('UNSAFE_DRILL_TARGET', `forbidden env key ${key} remains present`);
    }
    if (UNSAFE_ENV_PREFIX_RE.test(key)) {
      throw codedError('UNSAFE_DRILL_TARGET', `forbidden env prefix on key ${key}`);
    }
  }
}

export function sanitizeDrillEnvironment(env = process.env) {
  const saved = [];
  const scrubbedValues = [];
  const keys = Object.keys(env);
  for (const key of keys) {
    if (env[key] === undefined) continue;
    if (SCRUB_EXACT_ENV_KEYS_UPPER.has(key.toUpperCase()) || UNSAFE_ENV_PREFIX_RE.test(key)) {
      saved.push([key, env[key]]);
      if (typeof env[key] === 'string' && env[key].trim().length > 0) {
        scrubbedValues.push(env[key]);
      }
      delete env[key];
    }
  }
  assertNoUnsafeTargetEnv(env);
  return {
    scrubbedCount: saved.length,
    scrubbedValues,
    restore() {
      for (const [key, value] of saved) {
        env[key] = value;
      }
    },
  };
}

function assertRegularNonSymlinkBuildFile(appDir, relPosix) {
  const parts = relPosix.split('/');
  let cursor = appDir;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      throw codedError('MISSING_NEXT_BUILD', `required build artifact missing: ${relPosix}`);
    }
    if (stat.isSymbolicLink()) {
      throw codedError('MISSING_NEXT_BUILD', `build artifact path must not be a symlink: ${relPosix}`);
    }
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) {
        throw codedError('MISSING_NEXT_BUILD', `build artifact parent is not a directory: ${relPosix}`);
      }
    } else if (!stat.isFile() || stat.size <= 0) {
      throw codedError('MISSING_NEXT_BUILD', `build artifact must be a non-empty regular file: ${relPosix}`);
    }
  }
}

function validateBuildIdentityShape(identity) {
  if (!isPlainObject(identity)) {
    throw codedError('INVALID_RELEASE_IDENTITY', 'build release identity must be an object');
  }
  if (typeof identity.appReleaseVersion !== 'string' || !identity.appReleaseVersion.trim()) {
    throw codedError('INVALID_RELEASE_IDENTITY', 'appReleaseVersion is missing');
  }
  if (typeof identity.gitRevision !== 'string' || !GIT_REVISION_RE.test(identity.gitRevision)) {
    throw codedError('INVALID_RELEASE_IDENTITY', 'gitRevision must be a 40-char lowercase hex SHA');
  }
  if (typeof identity.nextBuildId !== 'string' || !identity.nextBuildId.trim()) {
    throw codedError('INVALID_RELEASE_IDENTITY', 'nextBuildId is missing');
  }
  if (
    typeof identity.buildArtifactSha256 !== 'string' ||
    !HEX_64_RE.test(identity.buildArtifactSha256)
  ) {
    throw codedError(
      'INVALID_RELEASE_IDENTITY',
      'buildArtifactSha256 must be a 64-char lowercase hex SHA-256'
    );
  }
}

export function verifyBuildArtifactIdentity(appDir, options = {}) {
  const resolvedAppDir = path.resolve(appDir);
  const env = options.env ?? process.env;
  const readBuildIdentityFn = options.readBuildIdentityFn ?? readBuildReleaseIdentity;
  const gitExecFn = options.gitExecFn ?? defaultGitExec;
  const expectedEventSha = options.expectedEventSha !== undefined
    ? options.expectedEventSha
    : (env.EXPECTED_EVENT_SHA || env.GITHUB_SHA || null);
  const eventName = options.eventName !== undefined
    ? options.eventName
    : (env.GITHUB_EVENT_NAME || null);
  const prHeadSha = options.prHeadSha !== undefined
    ? options.prHeadSha
    : (env.PR_HEAD_SHA || null);

  for (const relPosix of REQUIRED_BUILD_FILES) {
    assertRegularNonSymlinkBuildFile(resolvedAppDir, relPosix);
  }

  let identity;
  try {
    identity = readBuildIdentityFn(resolvedAppDir);
  } catch (err) {
    const code = sanitizeDerivedErrorCode(err, [], 'INVALID_RELEASE_IDENTITY');
    throw codedError(code, 'build release identity verification failed');
  }
  validateBuildIdentityShape(identity);

  const headRes = gitExecFn(['rev-parse', 'HEAD'], resolvedAppDir);
  if (!headRes || headRes.status !== 0) {
    throw codedError('BUILD_SHA_MISMATCH', 'unable to read git HEAD revision');
  }
  const actualHeadSha = String(headRes.stdout ?? '').trim();
  if (!GIT_REVISION_RE.test(actualHeadSha) || actualHeadSha !== identity.gitRevision) {
    throw codedError('BUILD_SHA_MISMATCH', 'git HEAD does not match build release identity');
  }

  if (expectedEventSha !== undefined && expectedEventSha !== null && String(expectedEventSha) !== '') {
    const cleanExpected = String(expectedEventSha).trim();
    if (
      !GIT_REVISION_RE.test(cleanExpected) ||
      cleanExpected !== actualHeadSha ||
      cleanExpected !== identity.gitRevision
    ) {
      throw codedError(
        'BUILD_EVENT_SHA_MISMATCH',
        'expected event SHA does not match checkout HEAD and build release identity'
      );
    }
  }

  let verifiedPrHeadSha = null;
  if (
    eventName === 'pull_request' &&
    prHeadSha !== undefined &&
    prHeadSha !== null &&
    String(prHeadSha) !== ''
  ) {
    const cleanPrHead = String(prHeadSha).trim();
    if (!GIT_REVISION_RE.test(cleanPrHead)) {
      throw codedError('PR_HEAD_MISMATCH', 'PR head SHA must be a 40-char lowercase hex SHA');
    }
    const parentsRes = gitExecFn(['show', '-s', '--format=%P', 'HEAD'], resolvedAppDir);
    if (!parentsRes || parentsRes.status !== 0) {
      throw codedError('PR_HEAD_MISMATCH', 'unable to inspect HEAD parent commits');
    }
    const parents = String(parentsRes.stdout ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parents.some((p) => !GIT_REVISION_RE.test(p))) {
      throw codedError('PR_HEAD_MISMATCH', 'malformed parent commit SHA');
    }
    if (parents.length === 2) {
      if (!parents.includes(cleanPrHead)) {
        throw codedError('PR_HEAD_MISMATCH', 'PR merge commit does not contain expected PR head SHA');
      }
    } else if (parents.length === 1 || parents.length === 0) {
      if (actualHeadSha !== cleanPrHead) {
        throw codedError('PR_HEAD_MISMATCH', 'checkout HEAD does not match expected PR head SHA');
      }
    } else {
      throw codedError('PR_HEAD_MISMATCH', 'unexpected merge parent topology');
    }
    verifiedPrHeadSha = cleanPrHead;
  }

  return {
    identity,
    testedCheckoutSha: actualHeadSha,
    prHeadSha: verifiedPrHeadSha,
  };
}

export function verifyRecoveryDependencies(options = {}) {
  const pinnedPostgresImage = options.pinnedPostgresImage ?? PINNED_POSTGRES_IMAGE;
  const pinnedResticImage = options.pinnedResticImage ?? PINNED_RESTIC_IMAGE;
  const skipPreflight = options.skipPreflight === true;
  const dockerExecFn = options.dockerExecFn ?? defaultDockerExec;
  const hasHostResticFn = options.hasHostResticFn ?? hasHostRestic;

  if (typeof pinnedPostgresImage !== 'string' || !PINNED_DIGEST_RE.test(pinnedPostgresImage)) {
    throw codedError('UNPINNED_CONTAINER_IMAGE', 'PostgreSQL image must be pinned by sha256 digest');
  }
  if (typeof pinnedResticImage !== 'string' || !PINNED_DIGEST_RE.test(pinnedResticImage)) {
    throw codedError('UNPINNED_CONTAINER_IMAGE', 'Restic image must be pinned by sha256 digest');
  }

  if (skipPreflight) {
    return {
      resticSource: 'unknown',
      preflightExecuted: false,
    };
  }

  const infoRes = dockerExecFn(['info']);
  if (!infoRes || infoRes.status !== 0) {
    throw codedError('DOCKER_UNAVAILABLE', 'docker daemon is not reachable');
  }

  const pgImgRes = dockerExecFn(['image', 'inspect', pinnedPostgresImage]);
  if (!pgImgRes || pgImgRes.status !== 0) {
    throw codedError('PINNED_POSTGRES_IMAGE_MISSING', 'pinned PostgreSQL image is not present locally');
  }

  const resticSource = hasHostResticFn() ? 'host' : 'pinned_image';
  return {
    resticSource,
    preflightExecuted: true,
  };
}

export function listScopedDockerContainers(
  dockerExecFn = defaultDockerExec,
  { failClosed = false } = {}
) {
  const res = dockerExecFn(['ps', '-a', '--no-trunc', '--format', '{{.ID}}\t{{.Names}}']);
  if (!res || res.status !== 0) {
    if (failClosed) {
      throw codedError('DOCKER_UNAVAILABLE', 'unable to snapshot docker containers');
    }
    return [];
  }
  const rows = [];
  for (const rawLine of String(res.stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const id = line.slice(0, tabIdx).trim();
    const name = line.slice(tabIdx + 1).trim().replace(/^\/+/, '');
    if (id && name) {
      rows.push({ id, name });
    }
  }
  return rows;
}

export function snapshotDockerContainerIds(dockerExecFn = defaultDockerExec) {
  return new Set(listScopedDockerContainers(dockerExecFn, { failClosed: true }).map((row) => row.id));
}

export function cleanupNewScopedContainers(beforeIds, dockerExecFn = defaultDockerExec) {
  const seenBefore = beforeIds instanceof Set ? beforeIds : new Set();
  const current = listScopedDockerContainers(dockerExecFn);
  let removed = 0;
  for (const row of current) {
    if (seenBefore.has(row.id)) continue;
    if (!SCOPED_CONTAINER_NAME_RE.test(row.name)) continue;
    const rmRes = dockerExecFn(['rm', '-f', '-v', row.id]);
    if (rmRes && rmRes.status === 0) {
      removed += 1;
    }
  }
  return removed;
}

function assertIdentityFieldsMatch(obj, buildIdentity, label) {
  if (!isPlainObject(obj)) {
    throw codedError('INVALID_DRILL_PROOF', `${label} must be an object`);
  }
  if (
    obj.gitRevision !== buildIdentity.gitRevision ||
    obj.nextBuildId !== buildIdentity.nextBuildId ||
    obj.buildArtifactSha256 !== buildIdentity.buildArtifactSha256
  ) {
    throw codedError('INVALID_DRILL_PROOF', `${label} release identity mismatch`);
  }
}

export function validateT19Report(report, buildIdentity) {
  validateBuildIdentityShape(buildIdentity);
  if (!isPlainObject(report)) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 report must be a plain object');
  }
  if (report.ok !== true || report.drillIntegrityOk !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 ok/drillIntegrityOk must be true');
  }
  if (report.firstMissingConfirmedAbsent !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 firstMissingConfirmedAbsent must be true');
  }
  if (report.backupMarkerUnchangedAfterRestore !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 backupMarkerUnchangedAfterRestore must be true');
  }
  if (!isPlainObject(report.reportDelivery) || report.reportDelivery.attempted !== false) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 reportDelivery.attempted must be false');
  }

  assertIdentityFieldsMatch(report.releaseIdentity, buildIdentity, 'report.releaseIdentity');

  const cert = report.restoreCertified;
  if (!isPlainObject(cert) || cert.ok !== true || cert.status !== 'VERIFIED') {
    throw codedError('INVALID_DRILL_PROOF', 'T19 restoreCertified must be ok=true and VERIFIED');
  }
  if (cert.legacyReleaseMetadataWaived !== false) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 legacyReleaseMetadataWaived must be false');
  }
  assertIdentityFieldsMatch(cert, buildIdentity, 'report.restoreCertified');

  const stage2Flags = [
    'appLoginVerified',
    'recoveryCodeVerified',
    'oldSessionRejectedVerified',
    'pdfAndFinanceVerified',
    'jobsBlockedVerified',
  ];
  for (const flag of stage2Flags) {
    if (cert[flag] !== true) {
      throw codedError('INVALID_DRILL_PROOF', `T19 restoreCertified.${flag} must be true`);
    }
  }

  const stage1 = report.restoreStage1;
  if (
    !isPlainObject(stage1) ||
    stage1.status !== 'STARTED' ||
    stage1.restoreModeEnforced !== true
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 restoreStage1 must be STARTED with restoreModeEnforced=true');
  }
  if (!isNonNegInt(stage1.manifestFileCount) || stage1.manifestFileCount < 2) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 manifestFileCount must be >= 2');
  }
  if (!isNonNegInt(stage1.verifiedFileCount) || stage1.verifiedFileCount !== stage1.manifestFileCount) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 verifiedFileCount must equal manifestFileCount');
  }
  if (!isNonNegInt(stage1.identitiesVerifiedCount) || stage1.identitiesVerifiedCount < 2) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 identitiesVerifiedCount must be >= 2');
  }
  if (!isNonNegInt(stage1.revokedSessionsCount) || stage1.revokedSessionsCount < 1) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 revokedSessionsCount must be >= 1');
  }

  if (report.rpoTargetMet !== true || cert.rpoTargetMet !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 RPO target not met');
  }
  if (report.rtoTargetMet !== true || cert.rtoTargetMet !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 RTO target not met');
  }
  if (
    report.rpoTargetSeconds !== RPO_TARGET_SECONDS ||
    cert.rpoTargetSeconds !== RPO_TARGET_SECONDS ||
    report.rtoTargetSeconds !== RTO_TARGET_SECONDS ||
    cert.rtoTargetSeconds !== RTO_TARGET_SECONDS
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 RPO/RTO target seconds mismatch');
  }
  if (
    !isFiniteNonNegNumber(report.rpoGapSeconds) ||
    !isFiniteNonNegNumber(cert.rpoGapSeconds) ||
    report.rpoGapSeconds > RPO_TARGET_SECONDS ||
    cert.rpoGapSeconds > RPO_TARGET_SECONDS ||
    report.rpoGapSeconds !== cert.rpoGapSeconds
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 rpoGapSeconds invalid or exceeds target');
  }
  if (
    !isFiniteNonNegNumber(report.rtoDurationSeconds) ||
    !isFiniteNonNegNumber(cert.rtoDurationSeconds) ||
    report.rtoDurationSeconds > RTO_TARGET_SECONDS ||
    cert.rtoDurationSeconds > RTO_TARGET_SECONDS ||
    report.rtoDurationSeconds !== cert.rtoDurationSeconds
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T19 rtoDurationSeconds invalid or exceeds target');
  }

  const scriptDurationSeconds = isFiniteNonNegNumber(report.scriptDurationSeconds)
    ? report.scriptDurationSeconds
    : isFiniteNonNegNumber(cert.scriptDurationSeconds)
      ? cert.scriptDurationSeconds
      : null;

  return {
    checks: {
      buildIdentityMatched: true,
      restoreCertified: true,
      legacyMetadataWaivedFalse: true,
      firstMissingAbsent: true,
      backupMarkerUnchanged: true,
      externalReportDisabled: true,
      appLoginVerified: true,
      recoveryCodeVerified: true,
      oldSessionRejectedVerified: true,
      pdfAndFinanceVerified: true,
      jobsBlockedVerified: true,
      restoreModeEnforced: true,
      rpoTargetMet: true,
      rtoTargetMet: true,
    },
    counts: {
      manifestFileCount: stage1.manifestFileCount,
      verifiedFileCount: stage1.verifiedFileCount,
      identitiesVerifiedCount: stage1.identitiesVerifiedCount,
      revokedSessionsCount: stage1.revokedSessionsCount,
    },
    timingsSeconds: {
      rpoGapSeconds: report.rpoGapSeconds,
      rpoTargetSeconds: RPO_TARGET_SECONDS,
      rtoDurationSeconds: report.rtoDurationSeconds,
      rtoTargetSeconds: RTO_TARGET_SECONDS,
      scriptDurationSeconds,
    },
  };
}

function assertRestoreVerificationEntry(entry, label, expected) {
  if (!isPlainObject(entry)) {
    throw codedError('INVALID_DRILL_PROOF', `T20 ${label} must be an object`);
  }
  if (
    entry.hearingsVerified !== expected.hearings ||
    entry.documentsVerified !== expected.docs ||
    entry.identitiesDecrypted !== 2 ||
    entry.oldSessionsRemaining !== 0
  ) {
    throw codedError('INVALID_DRILL_PROOF', `T20 ${label} verification counts invalid`);
  }
  const totals = entry.totalsPiastres;
  if (
    !isPlainObject(totals) ||
    totals.feeCharge !== expected.totals.feeCharge ||
    totals.feePayment !== expected.totals.feePayment ||
    totals.reimbursableExpense !== expected.totals.reimbursableExpense ||
    totals.advanceReceipt !== expected.totals.advanceReceipt
  ) {
    throw codedError('INVALID_DRILL_PROOF', `T20 ${label} piastres totals mismatch`);
  }
}

export function validateT20Report(report, buildIdentity) {
  validateBuildIdentityShape(buildIdentity);
  if (!isPlainObject(report)) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 report must be a plain object');
  }
  if (report.ok !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 report.ok must be true');
  }
  if (report.releaseIdentity !== undefined) {
    assertIdentityFieldsMatch(report.releaseIdentity, buildIdentity, 'report.releaseIdentity');
  }

  if (report.rpoTargetMet !== true || report.rtoTargetMet !== true) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 RPO/RTO target not met');
  }
  if (!isFiniteNonNegNumber(report.rpoSeconds) || report.rpoSeconds > RPO_TARGET_SECONDS) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 rpoSeconds invalid or exceeds target');
  }
  if (!isFiniteNonNegNumber(report.rtoSeconds) || report.rtoSeconds > RTO_TARGET_SECONDS) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 rtoSeconds invalid or exceeds target');
  }

  const stage2 = report.stage2AppVerify;
  if (
    !isPlainObject(stage2) ||
    stage2.executed !== true ||
    stage2.ok !== true ||
    stage2.certifiedStatus !== 'VERIFIED' ||
    stage2.reason !== undefined
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 stage2AppVerify must be executed, ok=true, and VERIFIED');
  }
  const preBackupOk =
    isPlainObject(stage2.preBackupSessionRejected) &&
    stage2.preBackupSessionRejected.status === 401;
  if (!preBackupOk) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 preBackupSessionRejected proof invalid');
  }
  const workerBlockedOk =
    isPlainObject(stage2.workerBlockedVerified) &&
    stage2.workerBlockedVerified.reminderClaimed === 0 &&
    stage2.workerBlockedVerified.reminderDelivered === 0 &&
    stage2.workerBlockedVerified.exportClaimed === 0 &&
    stage2.workerBlockedVerified.cleanupDeleted === 0 &&
    stage2.workerBlockedVerified.backupBlockedRestoreMode === true &&
    stage2.workerBlockedVerified.retentionBlockedRestoreMode === true;
  if (!workerBlockedOk) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 workerBlockedVerified proof invalid');
  }
  if (!isFiniteNonNegNumber(stage2.rpoGapSeconds) || stage2.rpoGapSeconds > RPO_TARGET_SECONDS) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 stage2 rpoGapSeconds invalid or exceeds target');
  }
  if (!isFiniteNonNegNumber(stage2.rtoDurationSeconds) || stage2.rtoDurationSeconds > RTO_TARGET_SECONDS) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 stage2 rtoDurationSeconds invalid or exceeds target');
  }

  const gens = report.generations;
  if (!isPlainObject(gens) || !isPlainObject(gens.gen1) || !isPlainObject(gens.gen2) || !isPlainObject(gens.gen3)) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 generations gen1/gen2/gen3 are required');
  }
  const genIds = [gens.gen1.id, gens.gen2.id, gens.gen3.id];
  if (genIds.some((id) => typeof id !== 'string' || !GENERATION_ID_RE.test(id))) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 generation IDs malformed');
  }
  if (new Set(genIds).size !== 3) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 generation IDs must be distinct');
  }
  if (gens.gen1.homeRelayWritesDuringWorker !== 0) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 gen1.homeRelayWritesDuringWorker must be 0');
  }
  if (
    !isFiniteNonNegNumber(gens.gen3.maxSubrequestsPerTick) ||
    gens.gen3.maxSubrequestsPerTick > T20_MAX_SUBREQUESTS_PER_TICK
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 gen3.maxSubrequestsPerTick exceeds limit');
  }
  if (
    !isFinitePosNumber(gens.gen2.lanSkipped) ||
    !isFinitePosNumber(gens.gen2.ociHeadVerified) ||
    gens.gen2.ociSkippedImmutable !== 0 ||
    !isFinitePosNumber(gens.gen2.driveSkipped) ||
    !isFinitePosNumber(gens.gen3.ociSkippedImmutable) ||
    !isFinitePosNumber(gens.gen3.driveSkipped)
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 incremental dedup/HEAD counters invalid');
  }

  const faults = report.faults;
  if (
    !isPlainObject(faults) ||
    faults.competingLeaseBlocked !== true ||
    faults.offlineCatchupRecovered !== true ||
    faults.budgetBlockedOci !== true ||
    faults.quotaFaultStatus !== 'QUOTA_EXCEEDED' ||
    faults.authFaultStatus !== 'AUTH_REVOKED' ||
    faults.driveFilesPreservedAfterFaults !== true
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 fault drill assertions incomplete');
  }

  const restores = report.independentRestores;
  if (
    !isPlainObject(restores) ||
    restores.sourceRepoDeletedBeforeRestore !== true ||
    restores.ociBucketWipedBeforeDriveRestore !== true ||
    restores.ociClosedBeforeDriveRestore !== true ||
    restores.driveAdapterType !== 'http_production_adapter'
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 independent restore isolation assertions failed');
  }
  assertRestoreVerificationEntry(restores.windowsLanGen1, 'windowsLanGen1', {
    hearings: 1,
    docs: 1,
    totals: EXPECTED_OLD_TOTALS_PIASTRES,
  });
  assertRestoreVerificationEntry(restores.googleDriveGen1, 'googleDriveGen1', {
    hearings: 1,
    docs: 1,
    totals: EXPECTED_OLD_TOTALS_PIASTRES,
  });
  assertRestoreVerificationEntry(restores.windowsLanGen3, 'windowsLanGen3', {
    hearings: 2,
    docs: 2,
    totals: EXPECTED_LATEST_TOTALS_PIASTRES,
  });
  assertRestoreVerificationEntry(restores.ociGen3, 'ociGen3', {
    hearings: 2,
    docs: 2,
    totals: EXPECTED_LATEST_TOTALS_PIASTRES,
  });
  assertRestoreVerificationEntry(restores.googleDriveGen3, 'googleDriveGen3', {
    hearings: 2,
    docs: 2,
    totals: EXPECTED_LATEST_TOTALS_PIASTRES,
  });

  const sched = report.scheduledRunGen2;
  if (
    !isPlainObject(sched) ||
    sched.ok !== true ||
    sched.verifiedReadData !== true ||
    sched.previousGenerationId !== gens.gen1.id ||
    typeof sched.cairoScheduleSlot !== 'string' ||
    !/#local_6h#slot-/.test(sched.cairoScheduleSlot)
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 scheduledRunGen2 chain verification failed');
  }

  const replay = report.workerReplay;
  if (
    !isPlainObject(replay) ||
    replay.status !== 'COMPLETE' ||
    replay.replayNoop !== true ||
    replay.driveCreateRequests !== 0 ||
    replay.driveBytesUploaded !== 0 ||
    replay.filesAdded !== 0
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 workerReplay idempotency proof failed');
  }

  if (!isPlainObject(report.workerOverlap) || report.workerOverlap.blockedCount !== 1) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 workerOverlap lease fencing proof failed');
  }

  const drift = report.driveDriftRepair;
  if (
    !isPlainObject(drift) ||
    !isFiniteNumberAtLeast(drift.repairedObjects, 1) ||
    drift.matchesBeforeCount !== true
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 driveDriftRepair proof failed');
  }

  if (report.ociWriterNoObjectRead !== true || report.disabledOciPreflightRequests !== 0) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 OCI least-privilege/disabled-export proof failed');
  }

  const sec = report.securityChecks;
  if (
    !isPlainObject(sec) ||
    sec.driveSecretLeakViolations !== 0 ||
    !isFiniteNumberAtLeast(sec.telegramAlertsCaptured, 2) ||
    sec.telegramLeaksChecked !== true ||
    sec.inboundPortsOpened !== 0
  ) {
    throw codedError('INVALID_DRILL_PROOF', 'T20 securityChecks failed');
  }

  return {
    checks: {
      stage2AppVerifyExecuted: true,
      stage2AppVerifyCertified: true,
      preBackupSessionRejected: true,
      workerBlockedVerified: true,
      scheduledRunChainVerified: true,
      workerReplayNoopVerified: true,
      workerOverlapBlocked: true,
      driveDriftRepairVerified: true,
      faultsRecoveredAndPreserved: true,
      sourceRepoDeletedBeforeRestore: true,
      ociClosedBeforeDriveRestore: true,
      driveProductionHttpAdapter: true,
      independentRestoresVerified: true,
      ociWriterNoObjectRead: true,
      disabledOciZeroRequests: true,
      securityChecksPassed: true,
      rpoTargetMet: true,
      rtoTargetMet: true,
    },
    counts: {
      generationsVerified: 3,
      independentRestoreTargetsVerified: 5,
      gen3MaxSubrequestsPerTick: gens.gen3.maxSubrequestsPerTick,
      gen2LanSkipped: gens.gen2.lanSkipped,
      gen2OciHeadVerified: gens.gen2.ociHeadVerified,
      gen2DriveSkipped: gens.gen2.driveSkipped,
      gen3OciSkippedImmutable: gens.gen3.ociSkippedImmutable,
      gen3DriveSkipped: gens.gen3.driveSkipped,
      driveDriftRepairedObjects: drift.repairedObjects,
      telegramAlertsCaptured: sec.telegramAlertsCaptured,
    },
    timingsSeconds: {
      rpoGapSeconds: report.rpoSeconds,
      rpoTargetSeconds: RPO_TARGET_SECONDS,
      rtoDurationSeconds: report.rtoSeconds,
      rtoTargetSeconds: RTO_TARGET_SECONDS,
    },
  };
}

export function assertNoSensitiveOutput(jsonText) {
  if (typeof jsonText !== 'string') {
    throw codedError('SENSITIVE_OUTPUT_BLOCKED', 'summary output must be a string');
  }
  for (const rule of SENSITIVE_OUTPUT_PATTERNS) {
    if (rule.re.test(jsonText)) {
      throw codedError('SENSITIVE_OUTPUT_BLOCKED', `forbidden output pattern matched (${rule.label})`);
    }
  }
  return true;
}

function parseAttemptNumber(env = process.env) {
  const raw = env?.GITHUB_RUN_ATTEMPT;
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw.trim())) {
    return null;
  }
  const num = Number(raw.trim());
  return Number.isSafeInteger(num) ? num : null;
}

export function buildSafeDrillSummary({
  drill,
  ok,
  errorCode = null,
  durationMs = 0,
  attempt = null,
  testedCheckoutSha = null,
  prHeadSha = null,
  nextBuildId = null,
  buildArtifactSha256 = null,
  scrubbedEnvCount = 0,
  cleanupRemovedContainers = 0,
  postgresImageSource = 'default',
  resticSource = 'unknown',
  checks = {},
  counts = {},
  timingsSeconds = null,
}) {
  const cleanChecks = {};
  if (isPlainObject(checks)) {
    for (const [k, v] of Object.entries(checks)) {
      if (typeof v === 'boolean') cleanChecks[k] = v;
    }
  }
  const cleanCounts = {};
  if (isPlainObject(counts)) {
    for (const [k, v] of Object.entries(counts)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) cleanCounts[k] = v;
    }
  }
  const cleanTimings = {
    rpoGapSeconds: isFiniteNonNegNumber(timingsSeconds?.rpoGapSeconds) ? timingsSeconds.rpoGapSeconds : null,
    rpoTargetSeconds: isFiniteNonNegNumber(timingsSeconds?.rpoTargetSeconds) ? timingsSeconds.rpoTargetSeconds : null,
    rtoDurationSeconds: isFiniteNonNegNumber(timingsSeconds?.rtoDurationSeconds) ? timingsSeconds.rtoDurationSeconds : null,
    rtoTargetSeconds: isFiniteNonNegNumber(timingsSeconds?.rtoTargetSeconds) ? timingsSeconds.rtoTargetSeconds : null,
  };
  if (timingsSeconds && Object.hasOwn(timingsSeconds, 'scriptDurationSeconds')) {
    cleanTimings.scriptDurationSeconds = isFiniteNonNegNumber(timingsSeconds.scriptDurationSeconds)
      ? timingsSeconds.scriptDurationSeconds
      : null;
  }

  return {
    schemaVersion: 1,
    drill: drill === 't19' || drill === 't20' ? drill : 'unknown',
    ok: ok === true,
    measurementScope: MEASUREMENT_SCOPE,
    errorCode: errorCode && ERROR_CODE_RE.test(errorCode) ? errorCode : null,
    durationMs: isFiniteNonNegNumber(durationMs) ? Math.round(durationMs) : 0,
    attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : null,
    testedCheckoutSha: typeof testedCheckoutSha === 'string' && GIT_REVISION_RE.test(testedCheckoutSha)
      ? testedCheckoutSha
      : null,
    prHeadSha: typeof prHeadSha === 'string' && GIT_REVISION_RE.test(prHeadSha)
      ? prHeadSha
      : null,
    nextBuildId: typeof nextBuildId === 'string' && nextBuildId.trim().length > 0
      ? nextBuildId.trim()
      : null,
    buildArtifactSha256: typeof buildArtifactSha256 === 'string' && HEX_64_RE.test(buildArtifactSha256)
      ? buildArtifactSha256
      : null,
    scrubbedEnvCount: isNonNegInt(scrubbedEnvCount) ? scrubbedEnvCount : 0,
    cleanupRemovedContainers: isNonNegInt(cleanupRemovedContainers) ? cleanupRemovedContainers : 0,
    postgresImageSource:
      postgresImageSource === 'ghcr' ||
      postgresImageSource === 'ecr' ||
      postgresImageSource === 'hub' ||
      postgresImageSource === 'default'
        ? postgresImageSource
        : 'default',
    resticSource:
      resticSource === 'host' || resticSource === 'pinned_image' || resticSource === 'unknown'
        ? resticSource
        : 'unknown',
    checks: cleanChecks,
    counts: cleanCounts,
    timingsSeconds: cleanTimings,
    limitations: [...SUMMARY_LIMITATIONS],
  };
}

function writeSummaryFileAtomic(summaryOut, jsonText) {
  if (
    typeof summaryOut !== 'string' ||
    !summaryOut.trim() ||
    summaryOut.includes('\0') ||
    summaryOut.includes('\r') ||
    summaryOut.includes('\n')
  ) {
    throw codedError('INVALID_SUMMARY_PATH', 'summary output path is invalid');
  }
  const resolved = path.resolve(summaryOut.trim());
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw codedError('INVALID_SUMMARY_PATH', 'summary output path must not be a symlink or directory');
    }
  } catch (err) {
    if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
      throw err;
    }
  }
  const tmpFile = path.join(dir, `.drill-summary-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpFile, jsonText + '\n', { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpFile, resolved);
  } catch (err) {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

async function loadRealDrillFn(drill) {
  if (drill === 't19') {
    const mod = await import('../../ops/scripts/drill-t19-backup-restore.mjs');
    return mod.runDrill;
  }
  if (drill === 't20') {
    const mod = await import('../../ops/scripts/drill-t20-backup-replication.mjs');
    return mod.runT20ReplicationDrill;
  }
  throw codedError('INVALID_CLI_FLAG', '--drill must be strictly t19 or t20');
}

export async function runRecoveryDrill(options = {}) {
  const drill = options.drill;
  const resolvedAppDir = path.resolve(options.appDir ?? process.cwd());
  const env = options.env ?? process.env;
  const nowFn = options.nowFn ?? (() => Date.now());
  const dockerExecFn = options.dockerExecFn ?? defaultDockerExec;
  const skipPreflight = options.skipPreflight === true;
  const startedAt = nowFn();

  let scrubbedEnvCount = 0;
  let scrubbedValues = [];
  let restoreEnv = () => {};
  let savedTmpEnv = null;
  let privateTempDir = null;
  let beforeContainerIds = null;
  let cleanupRemovedContainers = 0;
  let cleanedUp = false;
  let testedCheckoutSha = null;
  let prHeadSha = null;
  let nextBuildId = null;
  let buildArtifactSha256 = null;
  let postgresImageSource = 'default';
  let resticSource = 'unknown';

  const runCleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (beforeContainerIds !== null) {
      try {
        cleanupRemovedContainers = cleanupNewScopedContainers(beforeContainerIds, dockerExecFn);
      } catch {
        // leave count as observed
      }
    }
    if (savedTmpEnv !== null) {
      for (const [k, v] of Object.entries(savedTmpEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      savedTmpEnv = null;
    }
    if (privateTempDir !== null) {
      try {
        fs.rmSync(privateTempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // best effort on ephemeral dir
      }
      privateTempDir = null;
    }
    restoreEnv();
  };

  let onSigInt = null;
  let onSigTerm = null;
  if (options.registerSignalHandlers === true) {
    onSigInt = () => {
      runCleanup();
      process.exit(130);
    };
    onSigTerm = () => {
      runCleanup();
      process.exit(143);
    };
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }

  let summary;
  let exitCode = 1;

  try {
    if (drill !== 't19' && drill !== 't20') {
      throw codedError('INVALID_CLI_FLAG', '--drill must be strictly t19 or t20');
    }

    postgresImageSource = resolvePostgresImageSource(env);

    const buildInfo = verifyBuildArtifactIdentity(resolvedAppDir, {
      env,
      readBuildIdentityFn: options.readBuildIdentityFn,
      gitExecFn: options.gitExecFn,
      expectedEventSha: options.expectedEventSha,
      eventName: options.eventName,
      prHeadSha: options.prHeadSha,
    });
    testedCheckoutSha = buildInfo.testedCheckoutSha;
    prHeadSha = buildInfo.prHeadSha;
    nextBuildId = buildInfo.identity.nextBuildId;
    buildArtifactSha256 = buildInfo.identity.buildArtifactSha256;

    const depInfo = verifyRecoveryDependencies({
      pinnedPostgresImage: options.pinnedPostgresImage,
      pinnedResticImage: options.pinnedResticImage,
      skipPreflight,
      dockerExecFn,
      hasHostResticFn: options.hasHostResticFn,
    });
    resticSource = depInfo.resticSource;

    const envGuard = sanitizeDrillEnvironment(env);
    scrubbedEnvCount = envGuard.scrubbedCount;
    scrubbedValues = envGuard.scrubbedValues;
    restoreEnv = envGuard.restore;

    const baseWorkRoot = path.resolve(
      options.workRoot || env.DRILL_WORK_ROOT || env.RUNNER_TEMP || os.tmpdir()
    );
    fs.mkdirSync(baseWorkRoot, { recursive: true, mode: 0o700 });
    privateTempDir = fs.mkdtempSync(path.join(baseWorkRoot, 'diwan-drill-'));
    try {
      fs.chmodSync(privateTempDir, 0o700);
    } catch {
      // platform may ignore POSIX mode bits
    }

    savedTmpEnv = {
      TMPDIR: Object.hasOwn(env, 'TMPDIR') ? env.TMPDIR : undefined,
      TEMP: Object.hasOwn(env, 'TEMP') ? env.TEMP : undefined,
      TMP: Object.hasOwn(env, 'TMP') ? env.TMP : undefined,
    };
    env.TMPDIR = privateTempDir;
    env.TEMP = privateTempDir;
    env.TMP = privateTempDir;

    if (!skipPreflight) {
      beforeContainerIds = snapshotDockerContainerIds(dockerExecFn);
    }

    const drillFn = options.drillFn ?? (await loadRealDrillFn(drill));
    const report =
      drill === 't19'
        ? await drillFn({
            appDir: resolvedAppDir,
            reportUrl: null,
            reportToken: undefined,
            suppressStdout: true,
          })
        : await drillFn({
            appDir: resolvedAppDir,
            adminDatabaseUrl: null,
            withAppVerify: true,
          });

    const proof =
      drill === 't19'
        ? validateT19Report(report, buildInfo.identity)
        : validateT20Report(report, buildInfo.identity);

    runCleanup();

    summary = buildSafeDrillSummary({
      drill,
      ok: true,
      errorCode: null,
      durationMs: Math.max(0, nowFn() - startedAt),
      attempt: parseAttemptNumber(env),
      testedCheckoutSha,
      prHeadSha,
      nextBuildId,
      buildArtifactSha256,
      scrubbedEnvCount,
      cleanupRemovedContainers,
      postgresImageSource,
      resticSource,
      checks: proof.checks,
      counts: proof.counts,
      timingsSeconds: proof.timingsSeconds,
    });
    exitCode = 0;
  } catch (err) {
    const safeErrorCode = sanitizeDerivedErrorCode(err, scrubbedValues, 'DRILL_EXECUTION_FAILED');
    runCleanup();
    summary = buildSafeDrillSummary({
      drill,
      ok: false,
      errorCode: safeErrorCode,
      durationMs: Math.max(0, nowFn() - startedAt),
      attempt: parseAttemptNumber(env),
      testedCheckoutSha,
      prHeadSha,
      nextBuildId,
      buildArtifactSha256,
      scrubbedEnvCount,
      cleanupRemovedContainers,
      postgresImageSource,
      resticSource,
      checks: {},
      counts: {},
      timingsSeconds: {},
    });
    exitCode = 1;
  } finally {
    runCleanup();
    if (onSigInt) process.removeListener('SIGINT', onSigInt);
    if (onSigTerm) process.removeListener('SIGTERM', onSigTerm);
  }

  let summaryJson = JSON.stringify(summary, null, 2);
  try {
    assertNoSensitiveOutput(summaryJson);
  } catch {
    summary = buildSafeDrillSummary({
      drill,
      ok: false,
      errorCode: 'SENSITIVE_OUTPUT_BLOCKED',
      durationMs: Math.max(0, nowFn() - startedAt),
      attempt: null,
      testedCheckoutSha: null,
      prHeadSha: null,
      nextBuildId: null,
      buildArtifactSha256: null,
      scrubbedEnvCount,
      cleanupRemovedContainers,
      postgresImageSource,
      resticSource,
      checks: {},
      counts: {},
      timingsSeconds: {},
    });
    summaryJson = JSON.stringify(summary, null, 2);
    exitCode = 1;
  }

  if (options.summaryOut) {
    writeSummaryFileAtomic(options.summaryOut, summaryJson);
  }

  return { ok: exitCode === 0, exitCode, summary, summaryJson };
}

async function main() {
  let cli;
  try {
    cli = parseWrapperCliArgs(process.argv.slice(2));
  } catch (err) {
    const safeCode = sanitizeDerivedErrorCode(err, [], 'INVALID_CLI_FLAG');
    const summary = buildSafeDrillSummary({
      drill: 'unknown',
      ok: false,
      errorCode: safeCode,
      durationMs: 0,
      attempt: parseAttemptNumber(process.env),
    });
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    process.stderr.write(`DRILL_ERROR: ${safeCode}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    const result = await runRecoveryDrill({
      ...cli,
      appDir: cli.appDir ?? process.cwd(),
      registerSignalHandlers: true,
    });
    process.stdout.write(result.summaryJson + '\n');
    if (!result.ok) {
      process.stderr.write(`DRILL_ERROR: ${result.summary.errorCode ?? 'DRILL_EXECUTION_FAILED'}\n`);
    }
    process.exitCode = result.exitCode;
  } catch (err) {
    const safeCode = sanitizeDerivedErrorCode(err, [], 'DRILL_EXECUTION_FAILED');
    process.stderr.write(`DRILL_ERROR: ${safeCode}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await main();
}
