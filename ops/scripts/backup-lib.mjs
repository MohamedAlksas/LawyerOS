import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// Accept a registry choice from GitHub's disposable verification jobs only.
// Neither image names nor versions/digests are taken from the environment.
export function verificationImage(pinned, env = process.env) {
  const upstream = 'public.ecr.aws/docker/library/';
  if (env.GITHUB_ACTIONS !== 'true' || !pinned.startsWith(upstream)) return pinned;
  const suffix = pinned.slice(upstream.length);
  const match = /^(postgres|node):[\w.-]+@sha256:[0-9a-f]{64}$/.exec(suffix);
  if (!match) return pinned;
  switch (env[`DIWAN_CI_${match[1].toUpperCase()}_SOURCE`]) {
    case 'ghcr': return 'ghcr.io/mohamedalksas/lawyeros-ci-' + suffix;
    case 'hub': return 'docker.io/library/' + suffix;
    case 'ecr':
    case undefined: return pinned;
    default: throw new Error('Unknown CI container source');
  }
}

export const PINNED_POSTGRES_IMAGE = verificationImage(
  'public.ecr.aws/docker/library/postgres:16.8-alpine@sha256:3b057e1c2c6dfee60a30950096f3fab33be141dbb0fdd7af3d477083de94166c'
);

export const PINNED_RESTIC_IMAGE =
  'docker.io/restic/restic:0.17.3@sha256:8f5a62b422a2cb1277ea0dd6e826fe1acf649e5b9f02d60e5268d5fd1976255a';

export const R2_FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB Standard free tier
export const R2_OVERAGE_USD_PER_GB_MONTH = 0.015;
export const MAX_MARKER_BYTES = 16_384;
export const BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const BACKUP_SET_COMPONENT_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
export const BACKUP_SET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}:[a-z0-9][a-z0-9._-]{0,47}:[a-z0-9][a-z0-9._-]{0,47}$/i;
export const BACKUP_HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const ERROR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/;
export const HEX_64_RE = /^[0-9a-f]{64}$/;
export const LEGACY_DOUBLE_PREFIX_HOST_PREFIX = 'lawoffice-lawoffice-';
export const RELEASE_BUILD_MANIFEST_FILES = Object.freeze([
  '.next/BUILD_ID',
  '.next/build-manifest.json',
  '.next/prerender-manifest.json',
  '.next/routes-manifest.json',
  '.next/server/server-reference-manifest.json',
  'package.json',
]);
export const MANDATORY_RELEASE_BUILD_FILES = Object.freeze([
  '.next/BUILD_ID',
  'package.json',
]);
export const RELEASE_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
export const GIT_REVISION_RE = /^[0-9a-f]{40}$/;
export const PLACEHOLDER_RELEASE_VALUES = new Set([
  'dev',
  'development',
  'unknown',
  'unset',
  'none',
  'null',
  'undefined',
  'local',
  'latest',
  'placeholder',
  'tbd',
  'n/a',
  'na',
  'dirty',
  'test',
]);
const MAX_RELEASE_IDENTITY_BYTES = 16_384;
const NEXT_BUILD_ID_RE = /^[^\s\x00-\x1f\x7f]{1,128}$/;

export const RESTORE_MODE_UNSET_SENTINEL = '__UNSET__';
export const DEFAULT_PRODUCTION_CONFIG_DIR = '/etc/lawoffice';
export const DEFAULT_PRODUCTION_ENV_FILE = '/etc/lawoffice/prod.env';

const PRODUCTION_CONFIG_PATH_HINT_ENV_KEYS = Object.freeze([
  'LAWOFFICE_SECRETS_DIR',
  'DATABASE_URL_FILE',
  'RESTORE_DATABASE_URL_FILE',
  'SOURCE_DATABASE_URL_FILE',
  'RESTIC_PASSWORD_FILE',
  'RESTIC_PRUNE_PASSWORD_FILE',
  'KEY_ESCROW_PASSPHRASE_FILE',
]);

export function isRestoreModeValue(raw) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw;
  const norm = String(raw).trim().toLowerCase();
  return norm !== '' && norm !== 'false' && norm !== '0' && norm !== 'no' && norm !== 'off';
}

export function isRestoreModeExplicitlyEnabled(raw) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw;
  const norm = String(raw).trim().toLowerCase();
  return norm === 'true' || norm === '1' || norm === 'yes';
}

export function parseStrictBooleanValue(raw, label = 'BOOLEAN') {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') {
    throw new Error(`INVALID_${label}: expected boolean or string value`);
  }
  if (raw.includes('\r') || raw.includes('\n')) {
    throw new Error(`INVALID_${label}: multiline value is not permitted`);
  }
  const norm = raw.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  throw new Error(`INVALID_${label}: unrecognized boolean value`);
}

function resolvePhysicalRestoreModeFile(filePath, label = 'env file') {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error(`UNREADABLE_RESTORE_MODE_FILE: ${label} path is empty or invalid`);
  }
  const resolved = path.resolve(filePath.trim());
  let stat;
  try {
    stat = fs.lstatSync(resolved, { bigint: true });
  } catch (err) {
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? ` (${err.code})` : '';
    throw new Error(`UNREADABLE_RESTORE_MODE_FILE: cannot stat ${resolved}${code}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`UNREADABLE_RESTORE_MODE_FILE: ${resolved} must be a regular non-symlink file`);
  }
  let realPath;
  try {
    realPath = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch (err) {
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? ` (${err.code})` : '';
    throw new Error(`UNREADABLE_RESTORE_MODE_FILE: cannot resolve ${resolved}${code}`);
  }
  const physicalKey =
    stat.ino !== 0n
      ? `inode:${stat.dev.toString()}:${stat.ino.toString()}`
      : `path:${process.platform === 'win32' ? realPath.toLowerCase() : realPath}`;
  return { resolved, realPath, physicalKey };
}

function parseRestoreModeFromValidatedFile(resolved) {
  let content;
  try {
    content = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? ` (${err.code})` : '';
    throw new Error(`UNREADABLE_RESTORE_MODE_FILE: cannot read ${resolved}${code}`);
  }

  if (content.startsWith('\uFEFF')) {
    content = content.slice(1);
  }
  const normalizedLf = content.replace(/\r\n/g, '\n');
  if (normalizedLf.includes('\r')) {
    throw new Error('INVALID_RESTORE_MODE: multiline or CR value is not permitted');
  }
  const lines = normalizedLf.split('\n');
  let count = 0;
  let parsedValue = null;

  for (const line of lines) {
    const trimmedStart = line.replace(/^[ \t]+/, '');
    if (trimmedStart.length === 0 || trimmedStart.startsWith('#')) {
      continue;
    }
    const body = trimmedStart.replace(/^export[ \t]+/, '');
    if (!/^RESTORE_MODE(?:$|[^A-Za-z0-9_])/.test(body)) {
      continue;
    }
    const match = body.match(/^RESTORE_MODE[ \t]*[:=]([\s\S]*)$/);
    if (!match) {
      throw new Error('INVALID_RESTORE_MODE: malformed RESTORE_MODE declaration in env file');
    }
    count += 1;
    if (count > 1) {
      throw new Error('CONTRADICTORY_RESTORE_MODE: multiple RESTORE_MODE entries found in env file');
    }
    const rhsRaw = match[1] ?? '';
    if (rhsRaw.includes('\r') || rhsRaw.includes('\n')) {
      throw new Error('INVALID_RESTORE_MODE: multiline or CR value is not permitted');
    }
    const rhs = rhsRaw.replace(/^[ \t]+|[ \t]+$/g, '');
    let valueText = rhs;
    if (rhs.startsWith('"') || rhs.startsWith("'")) {
      const quote = rhs[0];
      if (rhs.length < 2 || !rhs.endsWith(quote)) {
        throw new Error('INVALID_RESTORE_MODE: multiline or unclosed quoted value is not permitted');
      }
      const inner = rhs.slice(1, -1);
      if (inner.includes(quote)) {
        throw new Error('INVALID_RESTORE_MODE: unexpected quote or trailing content in env file');
      }
      valueText = inner;
    } else if (rhs.endsWith('"') || rhs.endsWith("'")) {
      throw new Error('INVALID_RESTORE_MODE: mismatched quote in env file');
    }
    parsedValue = parseStrictBooleanValue(valueText, 'RESTORE_MODE');
  }

  if (count === 0) {
    return { present: false, value: null };
  }
  return { present: true, value: parsedValue };
}

export function parseRestoreModeFromEnvFile(filePath) {
  const { resolved } = resolvePhysicalRestoreModeFile(filePath, 'env file');
  return parseRestoreModeFromValidatedFile(resolved);
}

const RESTORE_MODE_FILE_ENV_KEYS = Object.freeze([
  'LAWOFFICE_RESTORE_MODE_FILE',
  'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
  'LAWOFFICE_RESTORE_MODE_HOST_FILE',
  'LAWOFFICE_ENV_FILE',
]);

function referencesDefaultConfigDir(env, defaultConfigDir) {
  if (!env || typeof env !== 'object') return null;
  const normalizedConfigDir = path.posix.resolve(defaultConfigDir.replace(/\\/g, '/'));
  const prefix = normalizedConfigDir.endsWith('/')
    ? normalizedConfigDir
    : `${normalizedConfigDir}/`;
  for (const key of PRODUCTION_CONFIG_PATH_HINT_ENV_KEYS) {
    if (!Object.hasOwn(env, key) || typeof env[key] !== 'string') continue;
    const raw = env[key].trim();
    if (!raw) continue;
    const normalizedHint = raw.replace(/\\/g, '/');
    if (!path.posix.isAbsolute(normalizedHint) && !path.win32.isAbsolute(raw)) continue;
    const resolvedHint = path.posix.resolve(normalizedHint);
    if (resolvedHint === normalizedConfigDir || resolvedHint.startsWith(prefix)) {
      return key;
    }
  }
  return null;
}

function inspectDefaultProductionEnvFile(env, defaultEnvFilePath, platform) {
  if (platform === 'win32') {
    return null;
  }
  if (typeof defaultEnvFilePath !== 'string' || defaultEnvFilePath.trim().length === 0) {
    throw new Error('UNREADABLE_RESTORE_MODE_FILE: default production runtime env file path is empty or invalid');
  }
  const resolvedDefaultFile = path.resolve(defaultEnvFilePath.trim());
  const defaultConfigDir = path.dirname(resolvedDefaultFile);
  let dirStat;
  try {
    dirStat = fs.lstatSync(defaultConfigDir);
  } catch (err) {
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : '';
    if (code === 'ENOENT') {
      const hintKey = referencesDefaultConfigDir(env, defaultConfigDir);
      if (hintKey) {
        throw new Error(
          `UNREADABLE_RESTORE_MODE_FILE: ${hintKey} references ${defaultConfigDir}, but default production runtime file ${resolvedDefaultFile} is missing (set LAWOFFICE_ENV_FILE explicitly to override)`
        );
      }
      return null;
    }
    const suffix = code ? ` (${code})` : '';
    throw new Error(
      `UNREADABLE_RESTORE_MODE_FILE: cannot inspect default production config directory ${defaultConfigDir}${suffix}`
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(
      `UNREADABLE_RESTORE_MODE_FILE: default production config path ${defaultConfigDir} must be a regular non-symlink directory`
    );
  }
  return { label: `default:${resolvedDefaultFile}`, filePath: resolvedDefaultFile };
}

export function resolveEffectiveRestoreMode({
  env = process.env,
  envFilePath,
  defaultEnvFilePath = DEFAULT_PRODUCTION_ENV_FILE,
  platform = process.platform,
} = {}) {
  const hasDirectShell = Object.hasOwn(env, 'RESTORE_MODE') && env.RESTORE_MODE !== undefined;
  const hasForwardedShell =
    Object.hasOwn(env, 'LAWOFFICE_SHELL_RESTORE_MODE') &&
    env.LAWOFFICE_SHELL_RESTORE_MODE !== undefined &&
    env.LAWOFFICE_SHELL_RESTORE_MODE !== RESTORE_MODE_UNSET_SENTINEL;

  const directVal = hasDirectShell ? parseStrictBooleanValue(env.RESTORE_MODE, 'RESTORE_MODE') : null;
  const forwardedVal = hasForwardedShell
    ? parseStrictBooleanValue(env.LAWOFFICE_SHELL_RESTORE_MODE, 'RESTORE_MODE')
    : null;

  const candidateFiles = [];
  if (envFilePath !== undefined) {
    candidateFiles.push({ label: 'envFilePath', filePath: envFilePath });
  }
  for (const key of RESTORE_MODE_FILE_ENV_KEYS) {
    if (Object.hasOwn(env, key) && env[key] !== undefined) {
      candidateFiles.push({ label: key, filePath: env[key] });
    }
  }
  const hasExplicitEnvFile =
    Object.hasOwn(env, 'LAWOFFICE_ENV_FILE') && env.LAWOFFICE_ENV_FILE !== undefined;
  if (!hasExplicitEnvFile) {
    const defaultCandidate = inspectDefaultProductionEnvFile(env, defaultEnvFilePath, platform);
    if (defaultCandidate) {
      candidateFiles.push(defaultCandidate);
    }
  }

  const seenPhysicalFiles = new Set();
  const parsedFiles = [];
  for (const candidate of candidateFiles) {
    const { resolved, physicalKey } = resolvePhysicalRestoreModeFile(
      candidate.filePath,
      candidate.label
    );
    if (seenPhysicalFiles.has(physicalKey)) {
      continue;
    }
    seenPhysicalFiles.add(physicalKey);
    const parsed = parseRestoreModeFromValidatedFile(resolved);
    parsedFiles.push({
      label: candidate.label,
      resolved,
      present: parsed.present,
      value: parsed.value,
    });
  }

  let fileResult = { present: false, value: null };
  const presentFiles = parsedFiles.filter((entry) => entry.present);
  if (presentFiles.length > 0) {
    const firstPresent = presentFiles[0];
    for (let i = 1; i < presentFiles.length; i += 1) {
      const entry = presentFiles[i];
      if (entry.value !== firstPresent.value) {
        throw new Error(
          `RESTORE_MODE_CONFLICT: ${firstPresent.label} RESTORE_MODE (${firstPresent.value}) disagrees with ${entry.label} RESTORE_MODE (${entry.value})`
        );
      }
    }
    fileResult = { present: true, value: firstPresent.value };
  }

  // Pairwise conflict checks after all supplied inputs have been independently validated.
  if (fileResult.present && hasForwardedShell && forwardedVal !== fileResult.value) {
    throw new Error(
      `RESTORE_MODE_CONFLICT: env file RESTORE_MODE (${fileResult.value}) disagrees with shell RESTORE_MODE (${forwardedVal})`
    );
  }
  if (fileResult.present && hasDirectShell && directVal !== fileResult.value) {
    throw new Error(
      `RESTORE_MODE_CONFLICT: env file RESTORE_MODE (${fileResult.value}) disagrees with RESTORE_MODE (${directVal})`
    );
  }
  if (hasForwardedShell && hasDirectShell && forwardedVal !== directVal) {
    throw new Error(
      `RESTORE_MODE_CONFLICT: shell RESTORE_MODE (${forwardedVal}) disagrees with RESTORE_MODE (${directVal})`
    );
  }

  const shellPresent = hasForwardedShell || hasDirectShell;
  const shellValue = hasForwardedShell ? forwardedVal : hasDirectShell ? directVal : null;

  if (fileResult.present && shellPresent) {
    return {
      effective: fileResult.value,
      source: 'both',
      filePresent: true,
      fileValue: fileResult.value,
      shellPresent: true,
      shellValue,
    };
  }
  if (fileResult.present) {
    return {
      effective: fileResult.value,
      source: 'file',
      filePresent: true,
      fileValue: fileResult.value,
      shellPresent: false,
      shellValue: null,
    };
  }
  if (shellPresent) {
    return {
      effective: shellValue,
      source: 'shell',
      filePresent: false,
      fileValue: null,
      shellPresent: true,
      shellValue,
    };
  }
  return {
    effective: false,
    source: 'default',
    filePresent: false,
    fileValue: null,
    shellPresent: false,
    shellValue: null,
  };
}

export function computeLegacyDoublePrefixHostId({
  officeId = 'lawoffice-default',
  environment = 'prod',
} = {}) {
  return `lawoffice-${String(officeId).trim()}-${String(environment).trim()}`;
}

function validateOptionalBuildFields({ nextBuildId, buildArtifactSha256 } = {}) {
  if (nextBuildId !== undefined && nextBuildId !== null) {
    if (typeof nextBuildId !== 'string' || !NEXT_BUILD_ID_RE.test(nextBuildId)) {
      throw new Error(
        'INVALID_RELEASE_IDENTITY: nextBuildId must be a non-empty string up to 128 chars with no whitespace or control characters'
      );
    }
  }
  if (buildArtifactSha256 !== undefined && buildArtifactSha256 !== null) {
    if (typeof buildArtifactSha256 !== 'string' || !HEX_64_RE.test(buildArtifactSha256)) {
      throw new Error(
        'INVALID_RELEASE_IDENTITY: buildArtifactSha256 must be a 64-char lowercase hex SHA-256'
      );
    }
  }
  return {
    nextBuildId: nextBuildId ?? null,
    buildArtifactSha256: buildArtifactSha256 ?? null,
  };
}

export function validateReleaseIdentity({
  appReleaseVersion,
  gitRevision,
  nextBuildId,
  buildArtifactSha256,
} = {}) {
  if (
    appReleaseVersion === undefined ||
    appReleaseVersion === null ||
    typeof appReleaseVersion !== 'string' ||
    !appReleaseVersion.trim()
  ) {
    throw new Error('MISSING_RELEASE_IDENTITY: appReleaseVersion is required');
  }
  if (
    gitRevision === undefined ||
    gitRevision === null ||
    typeof gitRevision !== 'string' ||
    !gitRevision.trim()
  ) {
    throw new Error('MISSING_RELEASE_IDENTITY: gitRevision is required');
  }
  const lowerVersion = appReleaseVersion.trim().toLowerCase();
  if (
    PLACEHOLDER_RELEASE_VALUES.has(lowerVersion) ||
    !RELEASE_VERSION_RE.test(appReleaseVersion) ||
    /^[0.+-]+$/.test(appReleaseVersion)
  ) {
    throw new Error(`INVALID_RELEASE_IDENTITY: appReleaseVersion "${appReleaseVersion}" is malformed or a placeholder`);
  }
  const lowerRev = gitRevision.trim().toLowerCase();
  if (
    PLACEHOLDER_RELEASE_VALUES.has(lowerRev) ||
    !GIT_REVISION_RE.test(gitRevision) ||
    gitRevision === '0'.repeat(40)
  ) {
    throw new Error(`INVALID_RELEASE_IDENTITY: gitRevision "${gitRevision}" must be a 40-char lowercase git commit SHA`);
  }
  const optionalBuild = validateOptionalBuildFields({ nextBuildId, buildArtifactSha256 });
  return {
    appReleaseVersion,
    gitRevision,
    nextBuildId: optionalBuild.nextBuildId,
    buildArtifactSha256: optionalBuild.buildArtifactSha256,
  };
}

function lstatContainedPathNoSymlink(rootDir, relPosix) {
  const resolvedRoot = path.resolve(rootDir);
  const parts = relPosix.split('/');
  let cursor = resolvedRoot;
  let lastStat = null;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`INVALID_BUILD_ARTIFACT: unsafe path segment in "${relPosix}"`);
    }
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') {
        return { exists: false, fullPath: cursor, stat: null };
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`SYMLINK_REJECTED: build artifact path "${relPosix}" contains a symlink`);
    }
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) {
        throw new Error(`INVALID_BUILD_ARTIFACT: non-directory parent for "${relPosix}"`);
      }
    } else if (!stat.isFile()) {
      throw new Error(`INVALID_BUILD_ARTIFACT: "${relPosix}" must be a regular file`);
    }
    lastStat = stat;
  }
  return { exists: true, fullPath: cursor, stat: lastStat };
}

export function computeBuildArtifactDigest(appDir = path.resolve(import.meta.dirname, '../..')) {
  const resolvedAppDir = path.resolve(appDir);
  const sortedCandidates = [...RELEASE_BUILD_MANIFEST_FILES].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const mandatorySet = new Set(MANDATORY_RELEASE_BUILD_FILES);
  const hashedFiles = [];
  const hash = crypto.createHash('sha256');
  let nextBuildId = null;

  for (const relPosix of sortedCandidates) {
    const info = lstatContainedPathNoSymlink(resolvedAppDir, relPosix);
    if (!info.exists) {
      if (mandatorySet.has(relPosix)) {
        throw new Error(`MISSING_BUILD_ARTIFACT: required file "${relPosix}" is missing`);
      }
      continue;
    }
    if (info.stat.size <= 0) {
      throw new Error(`INVALID_BUILD_ARTIFACT: "${relPosix}" is empty`);
    }
    const bytes = fs.readFileSync(info.fullPath);
    if (relPosix === '.next/BUILD_ID') {
      const candidateId = bytes.toString('utf8').trim();
      if (!NEXT_BUILD_ID_RE.test(candidateId)) {
        throw new Error('INVALID_BUILD_ARTIFACT: .next/BUILD_ID is empty or malformed');
      }
      nextBuildId = candidateId;
    }
    hash.update(relPosix, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(bytes);
    hash.update('\0', 'utf8');
    hashedFiles.push(relPosix);
  }

  if (!nextBuildId) {
    throw new Error('MISSING_BUILD_ARTIFACT: .next/BUILD_ID is missing');
  }
  return {
    nextBuildId,
    buildArtifactSha256: hash.digest('hex'),
    hashedFiles,
  };
}

export function readBuildReleaseIdentity(appDir = path.resolve(import.meta.dirname, '../..')) {
  const resolvedAppDir = path.resolve(appDir);
  const info = lstatContainedPathNoSymlink(resolvedAppDir, '.next/release-identity.json');
  if (!info.exists) {
    throw new Error('MISSING_RELEASE_IDENTITY: .next/release-identity.json not found');
  }
  if (info.stat.size <= 0 || info.stat.size > MAX_RELEASE_IDENTITY_BYTES) {
    throw new Error('INVALID_RELEASE_IDENTITY: .next/release-identity.json size out of bounds');
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(info.fullPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `INVALID_RELEASE_IDENTITY: failed to parse .next/release-identity.json (${err instanceof Error ? err.message : 'invalid JSON'})`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1) {
    throw new Error('INVALID_RELEASE_IDENTITY: release-identity.json schemaVersion must be 1');
  }
  const validated = validateReleaseIdentity({
    appReleaseVersion: parsed.appReleaseVersion,
    gitRevision: parsed.gitRevision,
    nextBuildId: parsed.nextBuildId,
    buildArtifactSha256: parsed.buildArtifactSha256,
  });
  if (!validated.nextBuildId || !validated.buildArtifactSha256) {
    throw new Error('INVALID_RELEASE_IDENTITY: release-identity.json requires nextBuildId and buildArtifactSha256');
  }

  if (!Array.isArray(parsed.hashedFiles) || parsed.hashedFiles.length === 0) {
    throw new Error('INVALID_RELEASE_IDENTITY: release-identity.json hashedFiles must be a non-empty array');
  }
  const allowedFilesSet = new Set(RELEASE_BUILD_MANIFEST_FILES);
  const seenFiles = new Set();
  for (const rel of parsed.hashedFiles) {
    if (typeof rel !== 'string' || !allowedFilesSet.has(rel)) {
      throw new Error(`INVALID_RELEASE_IDENTITY: unexpected hashedFiles entry "${String(rel)}"`);
    }
    if (seenFiles.has(rel)) {
      throw new Error(`INVALID_RELEASE_IDENTITY: duplicate hashedFiles entry "${rel}"`);
    }
    seenFiles.add(rel);
  }
  for (const mandatory of MANDATORY_RELEASE_BUILD_FILES) {
    if (!seenFiles.has(mandatory)) {
      throw new Error(`INVALID_RELEASE_IDENTITY: hashedFiles missing mandatory entry "${mandatory}"`);
    }
  }

  const currentDigest = computeBuildArtifactDigest(resolvedAppDir);
  if (currentDigest.nextBuildId !== validated.nextBuildId) {
    throw new Error('STALE_BUILD_ARTIFACT: .next/BUILD_ID does not match release-identity.json');
  }
  const declaredSorted = [...parsed.hashedFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    declaredSorted.length !== currentDigest.hashedFiles.length ||
    declaredSorted.some((rel, idx) => rel !== currentDigest.hashedFiles[idx])
  ) {
    throw new Error('STALE_BUILD_ARTIFACT: hashedFiles list does not match current build artifacts');
  }
  if (currentDigest.buildArtifactSha256 !== validated.buildArtifactSha256) {
    throw new Error('STALE_BUILD_ARTIFACT: build artifact digest mismatch');
  }

  return {
    schemaVersion: 1,
    appReleaseVersion: validated.appReleaseVersion,
    gitRevision: validated.gitRevision,
    nextBuildId: validated.nextBuildId,
    buildArtifactSha256: validated.buildArtifactSha256,
    hashedFiles: currentDigest.hashedFiles,
    builtAtUtc: typeof parsed.builtAtUtc === 'string' ? parsed.builtAtUtc : null,
  };
}
export const BACKUP_GATE_LOCK_NS = 919001;
export const BACKUP_GATE_LOCK_KEY = 1;
export const BACKUP_RUN_LOCK_NS = 919002;
export const RPO_TARGET_MS = 24 * 3600 * 1000;
export const RTO_TARGET_MS = 4 * 3600 * 1000;
const MAX_TOOL_BUFFER_BYTES = 50 * 1024 * 1024;
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):?(\d{2}))$/;

const ALLOWED_CHILD_ENV_EXACT = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'RESTIC_CACHE_DIR',
  'XDG_CACHE_HOME',
]);
const ALLOWED_CHILD_ENV_PREFIXES = ['DOCKER_', 'AWS_', 'PGSSL', 'PGCONNECT_TIMEOUT'];

function buildAllowlistedChildEnv(envExtra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      ALLOWED_CHILD_ENV_EXACT.has(k) ||
      ALLOWED_CHILD_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))
    ) {
      env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(envExtra)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

export const REQUIRED_MANIFEST_TABLES = Object.freeze([
  'party',
  'party_identity',
  'matter',
  'proceeding',
  'hearing',
  'deadline',
  'task',
  'document',
  'document_version',
  'money_transaction',
  'money_line',
  'money_allocation',
  'job_run',
  'reminder_delivery',
  'backup_file_pin',
]);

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

export function sha256FileAsync(filePath, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('OPERATION_ABORTED: checksum aborted'));
      return;
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      stream.destroy();
      cleanup();
      reject(signal.reason instanceof Error ? signal.reason : new Error('OPERATION_ABORTED: checksum aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(hash.digest('hex'));
    });
  });
}

export function parseStrictIsoTimestamp(raw, label = 'timestamp') {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} is an invalid Date`);
    }
    return new Date(raw.getTime());
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} must be a non-empty ISO-8601 timestamp string`);
  }
  const trimmed = raw.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} is not a valid ISO-8601 timestamp with timezone`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tz = match[7];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} has out-of-range calendar components`);
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} failed to parse`);
  }
  let offsetMs = 0;
  if (tz !== 'Z') {
    const sign = match[8] === '-' ? -1 : 1;
    const offH = Number(match[9]);
    const offM = Number(match[10]);
    if (offH > 23 || offM > 59) {
      throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} has invalid timezone offset`);
    }
    offsetMs = sign * (offH * 60 + offM) * 60_000;
  }
  const localView = new Date(ms + offsetMs);
  if (
    localView.getUTCFullYear() !== year ||
    localView.getUTCMonth() !== month - 1 ||
    localView.getUTCDate() !== day ||
    localView.getUTCHours() !== hour ||
    localView.getUTCMinutes() !== minute ||
    localView.getUTCSeconds() !== second
  ) {
    throw new Error(`INVALID_RECOVERY_TIMESTAMP: ${label} is not a valid calendar date`);
  }
  return new Date(ms);
}

export function computeRecoveryTimings({
  snapshotConsistentAt,
  incidentAt,
  hostReadyAt,
  restoreStartedAt,
  stage1CompletedAt,
  recoveryCompletedAt,
  requireMeasuredTimings = false,
} = {}) {
  const parseOpt = (val, label, { optionalEvenWhenRequired = false } = {}) => {
    if (val === undefined || val === null || val === '') {
      if (requireMeasuredTimings && !optionalEvenWhenRequired) {
        throw new Error(`MISSING_RECOVERY_TIMESTAMP: ${label} is required`);
      }
      return null;
    }
    return parseStrictIsoTimestamp(val, label);
  };

  const snapshot = parseOpt(snapshotConsistentAt, 'snapshotConsistentAt');
  const incident = parseOpt(incidentAt, 'incidentAt');
  const hostReady = parseOpt(hostReadyAt, 'hostReadyAt');
  const restoreStart = parseOpt(restoreStartedAt, 'restoreStartedAt');
  const stage1Done = parseOpt(stage1CompletedAt, 'stage1CompletedAt', { optionalEvenWhenRequired: true });
  const recoveryDone = parseOpt(recoveryCompletedAt, 'recoveryCompletedAt');

  if (incident && snapshot && incident.getTime() < snapshot.getTime()) {
    throw new Error('REVERSED_RECOVERY_TIMESTAMP: incidentAt precedes snapshotConsistentAt');
  }
  if (restoreStart && hostReady && restoreStart.getTime() < hostReady.getTime()) {
    throw new Error('REVERSED_RECOVERY_TIMESTAMP: restoreStartedAt precedes hostReadyAt');
  }
  if (stage1Done && restoreStart && stage1Done.getTime() < restoreStart.getTime()) {
    throw new Error('REVERSED_RECOVERY_TIMESTAMP: stage1CompletedAt precedes restoreStartedAt');
  }
  if (recoveryDone && stage1Done && recoveryDone.getTime() < stage1Done.getTime()) {
    throw new Error('REVERSED_RECOVERY_TIMESTAMP: recoveryCompletedAt precedes stage1CompletedAt');
  }
  if (recoveryDone && restoreStart && recoveryDone.getTime() < restoreStart.getTime()) {
    throw new Error('REVERSED_RECOVERY_TIMESTAMP: recoveryCompletedAt precedes restoreStartedAt');
  }
  if (recoveryDone && incident && recoveryDone.getTime() < incident.getTime()) {
    throw new Error('REVERSED_RECOVERY_TIMESTAMP: recoveryCompletedAt precedes incidentAt');
  }

  const rpoGapMs = incident && snapshot ? incident.getTime() - snapshot.getTime() : null;
  const rpoGapSeconds = rpoGapMs !== null ? Math.ceil(rpoGapMs / 1000) : null;
  const rpoTargetMet = rpoGapMs !== null ? rpoGapMs <= RPO_TARGET_MS : null;

  const rtoDurationMs = recoveryDone && hostReady ? recoveryDone.getTime() - hostReady.getTime() : null;
  const rtoDurationSeconds = rtoDurationMs !== null ? Math.ceil(rtoDurationMs / 1000) : null;
  const rtoTargetMet = rtoDurationMs !== null ? rtoDurationMs <= RTO_TARGET_MS : null;

  const totalRecoveryElapsedMs =
    recoveryDone && restoreStart ? recoveryDone.getTime() - restoreStart.getTime() : null;
  const totalRecoveryElapsedSeconds =
    totalRecoveryElapsedMs !== null ? Math.ceil(totalRecoveryElapsedMs / 1000) : null;

  const scriptDurationMs =
    stage1Done && restoreStart ? stage1Done.getTime() - restoreStart.getTime() : totalRecoveryElapsedMs;
  const scriptDurationSeconds = scriptDurationMs !== null ? Math.ceil(scriptDurationMs / 1000) : null;

  return {
    snapshotConsistentAt: snapshot ? snapshot.toISOString() : null,
    incidentAt: incident ? incident.toISOString() : null,
    hostReadyAt: hostReady ? hostReady.toISOString() : null,
    restoreStartedAt: restoreStart ? restoreStart.toISOString() : null,
    stage1CompletedAt: stage1Done ? stage1Done.toISOString() : null,
    recoveryCompletedAt: recoveryDone ? recoveryDone.toISOString() : null,
    snapshotConsistentAtDate: snapshot,
    incidentAtDate: incident,
    hostReadyAtDate: hostReady,
    restoreStartedAtDate: restoreStart,
    stage1CompletedAtDate: stage1Done,
    recoveryCompletedAtDate: recoveryDone,
    rpoGapMs,
    rpoGapSeconds,
    rpoTargetSeconds: Math.floor(RPO_TARGET_MS / 1000),
    rpoTargetMet,
    rtoDurationMs,
    rtoDurationSeconds,
    rtoTargetSeconds: Math.floor(RTO_TARGET_MS / 1000),
    rtoTargetMet,
    totalRecoveryElapsedMs,
    totalRecoveryElapsedSeconds,
    scriptDurationMs,
    scriptDurationSeconds,
  };
}

export function parsePostgresUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) {
    throw new Error('INVALID_DATABASE_URL: database URL is required');
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(urlStr)) {
    throw new Error('INVALID_DATABASE_URL: whitespace and control characters are not permitted');
  }
  if (/%(?![0-9A-Fa-f]{2})/u.test(urlStr)) {
    throw new Error('INVALID_DATABASE_URL: malformed percent-encoding');
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('INVALID_DATABASE_URL: malformed URL syntax');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('INVALID_DATABASE_URL: must use postgresql:// or postgres://');
  }
  const rawHostname = parsed.hostname;
  if (!rawHostname) {
    throw new Error('INVALID_DATABASE_URL: hostname is required');
  }
  if (rawHostname.includes(',')) {
    throw new Error('INVALID_DATABASE_URL: multi-host connection strings are not permitted');
  }
  if (rawHostname.includes('%') && !rawHostname.startsWith('[')) {
    throw new Error('INVALID_DATABASE_URL: percent-encoded non-IPv6 hostname is not permitted');
  }
  const host = rawHostname.replace(/^\[(.+)\]$/, '$1').toLowerCase();
  if (!host || host.includes(',')) {
    throw new Error('INVALID_DATABASE_URL: hostname is required');
  }
  for (const key of parsed.searchParams.keys()) {
    const keyLower = key.toLowerCase();
    if (
      keyLower === 'host' ||
      keyLower === 'port' ||
      keyLower === 'hostaddr' ||
      keyLower === 'dbname' ||
      keyLower === 'service'
    ) {
      throw new Error(`INVALID_DATABASE_URL: query routing override "${keyLower}" is not permitted`);
    }
  }
  let port = '5432';
  if (parsed.port !== '') {
    if (!/^[0-9]+$/.test(parsed.port)) {
      throw new Error('INVALID_DATABASE_URL: port must be a valid integer between 1 and 65535');
    }
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error('INVALID_DATABASE_URL: port must be between 1 and 65535');
    }
    port = String(portNum);
  }
  let database;
  try {
    database = decodeURI(parsed.pathname.replace(/^\//, '').split('?')[0] || '');
  } catch {
    throw new Error('INVALID_DATABASE_URL: malformed percent-encoding in database path');
  }
  if (!database || !database.trim() || database.includes('\0')) {
    throw new Error('INVALID_DATABASE_URL: host and database name are required');
  }
  let user;
  let password;
  try {
    user = decodeURIComponent(parsed.username || '');
    password = decodeURIComponent(parsed.password || '');
  } catch {
    throw new Error('INVALID_DATABASE_URL: malformed percent-encoding in credentials');
  }
  return { host, port, database, user, password, raw: urlStr };
}

function isLoopbackOrLocalAlias(host) {
  const normalized = host.replace(/\.+$/, '');
  if (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0.0.0.0' ||
    normalized === '::'
  ) {
    return true;
  }
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    normalized
  );
}

export function areDbUrlsSameTarget(urlA, urlB) {
  const a = parsePostgresUrl(urlA);
  const b = parsePostgresUrl(urlB);
  const hostA = a.host.replace(/\.+$/, '');
  const hostB = b.host.replace(/\.+$/, '');
  const sameHost = hostA === hostB || (isLoopbackOrLocalAlias(hostA) && isLoopbackOrLocalAlias(hostB));
  return sameHost && a.port === b.port && a.database === b.database;
}

export function sanitizeBackupId(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!BACKUP_ID_RE.test(trimmed)) {
    throw new Error(`INVALID_BACKUP_ID: "${trimmed}"`);
  }
  return trimmed;
}

export function resolveBackupSetIdentity({
  officeId,
  environment,
  setName,
  hostId,
  backupSetId,
} = {}) {
  const hasExplicitSetIdArg = backupSetId !== undefined;
  const hasExplicitOfficeArg = officeId !== undefined;
  const hasExplicitEnvArg = environment !== undefined;
  const hasExplicitSetNameArg = setName !== undefined;
  const hasExplicitComponents = hasExplicitOfficeArg || hasExplicitEnvArg || hasExplicitSetNameArg;

  if (hasExplicitOfficeArg && !BACKUP_SET_COMPONENT_RE.test(String(officeId ?? '').trim())) {
    throw new Error(`INVALID_BACKUP_OFFICE_ID: "${String(officeId ?? '').trim()}"`);
  }
  if (hasExplicitEnvArg && !BACKUP_SET_COMPONENT_RE.test(String(environment ?? '').trim())) {
    throw new Error(`INVALID_BACKUP_ENV: "${String(environment ?? '').trim()}"`);
  }
  if (hasExplicitSetNameArg && !BACKUP_SET_COMPONENT_RE.test(String(setName ?? '').trim())) {
    throw new Error(`INVALID_BACKUP_SET_NAME: "${String(setName ?? '').trim()}"`);
  }

  const envOfficeId = process.env.BACKUP_OFFICE_ID !== undefined ? String(process.env.BACKUP_OFFICE_ID).trim() : '';
  const envEnvironment = process.env.BACKUP_ENV !== undefined ? String(process.env.BACKUP_ENV).trim() : '';
  const envSetName = process.env.BACKUP_SET_NAME !== undefined ? String(process.env.BACKUP_SET_NAME).trim() : '';
  const envSetId = process.env.BACKUP_SET_ID !== undefined ? String(process.env.BACKUP_SET_ID).trim() : '';
  const usingEnvSetId = !hasExplicitSetIdArg && !hasExplicitComponents && envSetId !== '';
  const rawExplicitSetId = hasExplicitSetIdArg
    ? String(backupSetId ?? '').trim()
    : usingEnvSetId
      ? envSetId
      : undefined;

  let resolvedOfficeId;
  let resolvedEnvironment;
  let resolvedSetName;
  let resolvedBackupSetId;

  if (rawExplicitSetId !== undefined) {
    if (!BACKUP_SET_ID_RE.test(rawExplicitSetId)) {
      throw new Error(`INVALID_BACKUP_SET_ID: "${rawExplicitSetId}"`);
    }
    const parts = rawExplicitSetId.split(':');
    resolvedOfficeId = parts[0];
    resolvedEnvironment = parts[1];
    resolvedSetName = parts[2];
    resolvedBackupSetId = rawExplicitSetId;

    if (hasExplicitOfficeArg && String(officeId).trim() !== resolvedOfficeId) {
      throw new Error(
        `CONFLICTING_BACKUP_SET_IDENTITY: officeId "${String(officeId).trim()}" disagrees with backupSetId "${resolvedBackupSetId}"`
      );
    }
    if (hasExplicitEnvArg && String(environment).trim() !== resolvedEnvironment) {
      throw new Error(
        `CONFLICTING_BACKUP_SET_IDENTITY: environment "${String(environment).trim()}" disagrees with backupSetId "${resolvedBackupSetId}"`
      );
    }
    if (hasExplicitSetNameArg && String(setName).trim() !== resolvedSetName) {
      throw new Error(
        `CONFLICTING_BACKUP_SET_IDENTITY: setName "${String(setName).trim()}" disagrees with backupSetId "${resolvedBackupSetId}"`
      );
    }
    if (usingEnvSetId) {
      if (envOfficeId !== '') {
        if (!BACKUP_SET_COMPONENT_RE.test(envOfficeId)) {
          throw new Error(`INVALID_BACKUP_OFFICE_ID: "${envOfficeId}"`);
        }
        if (envOfficeId !== resolvedOfficeId) {
          throw new Error(
            `CONFLICTING_BACKUP_SET_IDENTITY: BACKUP_OFFICE_ID "${envOfficeId}" disagrees with BACKUP_SET_ID "${resolvedBackupSetId}"`
          );
        }
      }
      if (envEnvironment !== '') {
        if (!BACKUP_SET_COMPONENT_RE.test(envEnvironment)) {
          throw new Error(`INVALID_BACKUP_ENV: "${envEnvironment}"`);
        }
        if (envEnvironment !== resolvedEnvironment) {
          throw new Error(
            `CONFLICTING_BACKUP_SET_IDENTITY: BACKUP_ENV "${envEnvironment}" disagrees with BACKUP_SET_ID "${resolvedBackupSetId}"`
          );
        }
      }
      if (envSetName !== '') {
        if (!BACKUP_SET_COMPONENT_RE.test(envSetName)) {
          throw new Error(`INVALID_BACKUP_SET_NAME: "${envSetName}"`);
        }
        if (envSetName !== resolvedSetName) {
          throw new Error(
            `CONFLICTING_BACKUP_SET_IDENTITY: BACKUP_SET_NAME "${envSetName}" disagrees with BACKUP_SET_ID "${resolvedBackupSetId}"`
          );
        }
      }
    }
  } else {
    resolvedOfficeId = hasExplicitOfficeArg
      ? String(officeId).trim()
      : envOfficeId !== ''
        ? envOfficeId
        : 'lawoffice-default';
    resolvedEnvironment = hasExplicitEnvArg
      ? String(environment).trim()
      : envEnvironment !== ''
        ? envEnvironment
        : 'prod';
    resolvedSetName = hasExplicitSetNameArg
      ? String(setName).trim()
      : envSetName !== ''
        ? envSetName
        : 'primary';
    if (!BACKUP_SET_COMPONENT_RE.test(resolvedOfficeId)) {
      throw new Error(`INVALID_BACKUP_OFFICE_ID: "${resolvedOfficeId}"`);
    }
    if (!BACKUP_SET_COMPONENT_RE.test(resolvedEnvironment)) {
      throw new Error(`INVALID_BACKUP_ENV: "${resolvedEnvironment}"`);
    }
    if (!BACKUP_SET_COMPONENT_RE.test(resolvedSetName)) {
      throw new Error(`INVALID_BACKUP_SET_NAME: "${resolvedSetName}"`);
    }
    resolvedBackupSetId = `${resolvedOfficeId}:${resolvedEnvironment}:${resolvedSetName}`;
  }

  const defaultHostId = resolvedOfficeId.toLowerCase().startsWith('lawoffice-')
    ? `${resolvedOfficeId}-${resolvedEnvironment}`
    : `lawoffice-${resolvedOfficeId}-${resolvedEnvironment}`;

  const envHostId = process.env.BACKUP_HOST_ID !== undefined ? String(process.env.BACKUP_HOST_ID).trim() : '';
  const rawHostId =
    hostId !== undefined
      ? String(hostId ?? '').trim()
      : envHostId !== ''
        ? envHostId
        : defaultHostId;
  if (!BACKUP_HOST_ID_RE.test(rawHostId)) {
    throw new Error(`INVALID_BACKUP_HOST_ID: "${rawHostId}"`);
  }

  return {
    officeId: resolvedOfficeId,
    environment: resolvedEnvironment,
    setName: resolvedSetName,
    hostId: rawHostId,
    backupSetId: resolvedBackupSetId,
    backupSetTag: `backup-set:${resolvedBackupSetId}`,
  };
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
  const releaseIdentity = validateReleaseIdentity(meta);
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

    if (!Number.isInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw new Error(`INVALID_MANIFEST_ENTRY: sizeBytes must be a non-negative integer for ${key}`);
    }
    if (typeof entry.sha256 !== 'string' || !HEX_64_RE.test(entry.sha256)) {
      throw new Error(`INVALID_MANIFEST_ENTRY: sha256 must be a 64-char lowercase hex string for ${key}`);
    }
    const fullPath = validateRegularFileNoSymlink(storageReadyRoot, key);
    const stat = fs.lstatSync(fullPath);
    if (stat.size !== entry.sizeBytes) {
      throw new Error(
        `FILE_SIZE_MISMATCH: ${key} db=${entry.sizeBytes} disk=${stat.size}`
      );
    }
    const actualSha256 = sha256File(fullPath);
    if (entry.sha256 !== actualSha256) {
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
    ...(meta.backupSetId ? { backupSetId: meta.backupSetId } : {}),
    ...(meta.backupHostId ? { backupHostId: meta.backupHostId } : {}),
    generatedAtUtc: new Date().toISOString(),
    snapshotConsistentAt: meta.snapshotConsistentAt ?? new Date().toISOString(),
    appReleaseVersion: releaseIdentity.appReleaseVersion,
    gitRevision: releaseIdentity.gitRevision,
    ...(releaseIdentity.nextBuildId !== null ? { nextBuildId: releaseIdentity.nextBuildId } : {}),
    ...(releaseIdentity.buildArtifactSha256 !== null
      ? { buildArtifactSha256: releaseIdentity.buildArtifactSha256 }
      : {}),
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

export function validateManifestObject(manifest, { allowLegacyMissingReleaseMetadata = false } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.schemaVersion !== 1) {
    throw new Error('INVALID_MANIFEST: schemaVersion must be 1');
  }
  sanitizeBackupId(manifest.backupId);

  if (
    allowLegacyMissingReleaseMetadata === true &&
    manifest.appReleaseVersion === null &&
    manifest.gitRevision === null
  ) {
    validateOptionalBuildFields({
      nextBuildId: manifest.nextBuildId,
      buildArtifactSha256: manifest.buildArtifactSha256,
    });
  } else {
    validateReleaseIdentity({
      appReleaseVersion: manifest.appReleaseVersion,
      gitRevision: manifest.gitRevision,
      nextBuildId: manifest.nextBuildId,
      buildArtifactSha256: manifest.buildArtifactSha256,
    });
  }

  if (!manifest.dump || typeof manifest.dump !== 'object' || Array.isArray(manifest.dump)) {
    throw new Error('INVALID_MANIFEST: dump metadata object is required');
  }
  validateObjectKey(manifest.dump.file);
  if (!Number.isInteger(manifest.dump.sizeBytes) || manifest.dump.sizeBytes <= 0) {
    throw new Error('INVALID_MANIFEST: dump.sizeBytes must be a positive integer');
  }
  if (typeof manifest.dump.sha256 !== 'string' || !HEX_64_RE.test(manifest.dump.sha256)) {
    throw new Error('INVALID_MANIFEST: dump.sha256 must be a 64-char lowercase hex string');
  }

  if (!Array.isArray(manifest.files)) {
    throw new Error('INVALID_MANIFEST: files must be an array');
  }
  const seenVersionIds = new Set();
  const seenKeys = new Set();
  const seenDocVersions = new Set();
  let sumBytes = 0n;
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

    if (typeof file.documentId !== 'string' || !file.documentId.trim()) {
      throw new Error(`INVALID_MANIFEST: file.documentId required for ${key}`);
    }
    if (!Number.isInteger(file.versionNumber) || file.versionNumber <= 0) {
      throw new Error(`INVALID_MANIFEST: file.versionNumber must be a positive integer for ${key}`);
    }
    const docVerKey = `${file.documentId}\0${file.versionNumber}`;
    if (seenDocVersions.has(docVerKey)) {
      throw new Error(`DUPLICATE_MANIFEST_DOCUMENT_VERSION_NUMBER: ${file.documentId}@${file.versionNumber}`);
    }
    seenDocVersions.add(docVerKey);

    if (!Number.isInteger(file.sizeBytes) || file.sizeBytes < 0) {
      throw new Error(`INVALID_MANIFEST_FILE_SIZE: ${key}`);
    }
    if (typeof file.sha256 !== 'string' || !HEX_64_RE.test(file.sha256)) {
      throw new Error(`INVALID_MANIFEST_SHA256: ${key}`);
    }
    if (typeof file.isCurrentVersion !== 'boolean') {
      throw new Error(`INVALID_MANIFEST: file.isCurrentVersion must be boolean for ${key}`);
    }
    if (typeof file.uploadStatus !== 'string' || !file.uploadStatus.trim()) {
      throw new Error(`INVALID_MANIFEST: file.uploadStatus required for ${key}`);
    }
    sumBytes += BigInt(file.sizeBytes);
  }

  if (!Array.isArray(manifest.requiredKeyIds)) {
    throw new Error('INVALID_MANIFEST: requiredKeyIds must be an array');
  }
  const seenKeyIds = new Set();
  for (const keyId of manifest.requiredKeyIds) {
    if (typeof keyId !== 'string' || !keyId.trim()) {
      throw new Error('INVALID_MANIFEST: requiredKeyIds entries must be non-empty strings');
    }
    if (seenKeyIds.has(keyId)) {
      throw new Error(`DUPLICATE_MANIFEST_REQUIRED_KEY_ID: ${keyId}`);
    }
    seenKeyIds.add(keyId);
  }

  parseStrictIsoTimestamp(manifest.generatedAtUtc, 'generatedAtUtc');
  parseStrictIsoTimestamp(manifest.snapshotConsistentAt, 'snapshotConsistentAt');

  if (!Number.isInteger(manifest.schemaMigrationCount) || manifest.schemaMigrationCount <= 0) {
    throw new Error('INVALID_MANIFEST: schemaMigrationCount must be a positive integer');
  }
  if (typeof manifest.latestMigrationName !== 'string' || !manifest.latestMigrationName.trim()) {
    throw new Error('INVALID_MANIFEST: latestMigrationName must be a non-empty string');
  }

  if (!manifest.tableCounts || typeof manifest.tableCounts !== 'object' || Array.isArray(manifest.tableCounts)) {
    throw new Error('INVALID_MANIFEST: tableCounts object is required');
  }
  for (const tbl of REQUIRED_MANIFEST_TABLES) {
    if (!Object.hasOwn(manifest.tableCounts, tbl)) {
      throw new Error(`INVALID_MANIFEST: tableCounts missing required table "${tbl}"`);
    }
    const cnt = manifest.tableCounts[tbl];
    if (!Number.isInteger(cnt) || cnt < 0) {
      throw new Error(`INVALID_MANIFEST: tableCounts.${tbl} must be a non-negative integer`);
    }
  }

  if (manifest.documentVersionCount !== manifest.files.length) {
    throw new Error(
      `INVALID_MANIFEST: documentVersionCount (${manifest.documentVersionCount}) !== files.length (${manifest.files.length})`
    );
  }
  if (typeof manifest.totalBytes !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(manifest.totalBytes)) {
    throw new Error('INVALID_MANIFEST: totalBytes must be a canonical non-negative integer string');
  }
  if (manifest.totalBytes !== sumBytes.toString()) {
    throw new Error(
      `INVALID_MANIFEST: totalBytes (${manifest.totalBytes}) !== sum of file sizes (${sumBytes.toString()})`
    );
  }
  return true;
}

export function assertBundleRootEntries(bundleDir, dumpFile) {
  const resolvedBundle = path.resolve(bundleDir);
  const rootStat = fs.lstatSync(resolvedBundle);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('INVALID_FILE_TYPE: bundleDir must be a regular directory');
  }
  const dumpTopSegment = validateObjectKey(dumpFile).split('/')[0];
  const allowed = new Set(['manifest.json', dumpTopSegment, 'files']);
  for (const entry of fs.readdirSync(resolvedBundle, { withFileTypes: true })) {
    const full = path.join(resolvedBundle, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`SYMLINK_REJECTED: bundle root entry (${entry.name})`);
    }
    if (!allowed.has(entry.name)) {
      throw new Error(`EXTRA_UNLISTED_FILE: unexpected bundle root entry (${entry.name})`);
    }
    if (entry.name === 'manifest.json' && !stat.isFile()) {
      throw new Error('INVALID_FILE_TYPE: manifest.json must be a regular file');
    }
    if (entry.name === 'files' && !stat.isDirectory()) {
      throw new Error('INVALID_FILE_TYPE: files must be a regular directory');
    }
  }
}

export function verifyManifestFilesOnDisk(manifest, readyRoot, options = {}) {
  validateManifestObject(manifest, options);
  const resolvedRoot = path.resolve(readyRoot);
  const expectedKeys = new Set();
  let verifiedBytes = 0n;
  for (const file of manifest.files) {
    expectedKeys.add(file.objectKey);
    const fullPath = validateRegularFileNoSymlink(resolvedRoot, file.objectKey);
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

  if (fs.existsSync(resolvedRoot)) {
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`INVALID_FILE_TYPE: readyRoot must be a regular directory`);
    }
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const relPosix = path.relative(resolvedRoot, full).split(path.sep).join('/');
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) {
          throw new Error(`SYMLINK_REJECTED: ${relPosix}`);
        }
        if (stat.isDirectory()) {
          walk(full);
        } else if (!stat.isFile()) {
          throw new Error(`INVALID_FILE_TYPE: non-regular file rejected (${relPosix})`);
        } else if (!expectedKeys.has(relPosix)) {
          throw new Error(`EXTRA_UNLISTED_FILE: unexpected file on disk not in manifest (${relPosix})`);
        }
      }
    };
    walk(resolvedRoot);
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
  const res = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    env: buildAllowlistedChildEnv(),
  });
  if (res.status !== 0) return null;
  return `${res.stdout || ''}\n${res.stderr || ''}`.trim();
}

function hasMajorVersion16(bin) {
  const out = commandVersionOutput(bin);
  if (!out) return false;
  return /\(PostgreSQL\)\s+16(?:\.\d+)?\b/.test(out);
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

function spawnAsyncBuffered(command, cmdArgs, { env, inputBuffer, timeoutMs, signal, containerName = null }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        status: null,
        signal: 'ABORTED',
        stdout: '',
        stderr: signal.reason instanceof Error ? signal.reason.message : 'OPERATION_ABORTED',
        error: signal.reason instanceof Error ? signal.reason : new Error('OPERATION_ABORTED'),
      });
      return;
    }

    const child = spawn(command, cmdArgs, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let killedReason = null;
    let forceKillTimer = null;
    let containerRemoved = false;
    let settled = false;

    const removeDockerContainer = () => {
      if (!containerName || containerRemoved) return;
      containerRemoved = true;
      try {
        spawnSync('docker', ['rm', '-f', containerName], {
          env,
          windowsHide: true,
          timeout: 10_000,
          stdio: 'ignore',
        });
      } catch {
        // best effort
      }
    };

    const killChild = (reason) => {
      if (killedReason) return;
      killedReason = reason;
      removeDockerContainer();
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2_000);
      if (typeof forceKillTimer.unref === 'function') forceKillTimer.unref();
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => killChild(`TIMEOUT: exceeded ${timeoutMs}ms`), timeoutMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    const onAbort = () => {
      killChild(signal?.reason instanceof Error ? signal.reason.message : 'OPERATION_ABORTED');
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.stdout.on('data', (chunk) => {
      stdoutLen += chunk.length;
      if (stdoutLen > MAX_TOOL_BUFFER_BYTES) {
        killChild('MAX_BUFFER_EXCEEDED: stdout exceeded 50MB');
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrLen += chunk.length;
      if (stderrLen > MAX_TOOL_BUFFER_BYTES) {
        killChild('MAX_BUFFER_EXCEEDED: stderr exceeded 50MB');
        return;
      }
      stderrChunks.push(chunk);
    });
    child.on('error', (err) => {
      finish({
        status: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}${err.message}`,
        error: err,
      });
    });
    child.on('close', (code, exitSignal) => {
      if (killedReason) removeDockerContainer();
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish({
        status: killedReason ? null : code,
        signal: exitSignal ?? (killedReason ? 'ABORTED' : null),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: killedReason ? `${stderr}\n${killedReason}`.trim() : stderr,
        error: killedReason ? new Error(killedReason) : undefined,
      });
    });

    if (inputBuffer !== undefined) {
      child.stdin.end(inputBuffer);
    } else {
      child.stdin.end();
    }
  });
}

function buildPgToolInvocation({ tool, dbUrl, args = [], hostArgs, mounts = [], envExtra = {} }) {
  if (!['pg_dump', 'pg_restore', 'psql'].includes(tool)) {
    throw new Error(`UNSUPPORTED_PG_TOOL: ${tool}`);
  }
  const useHost = hasHostPg16();
  const parsed = parsePostgresUrl(dbUrl);
  const childEnv = buildAllowlistedChildEnv({
    ...envExtra,
    PGPASSWORD: parsed.password,
  });

  if (useHost) {
    const selectedArgs = hostArgs ?? args;
    return {
      command: tool,
      cmdArgs: ['-h', parsed.host, '-p', parsed.port, '-U', parsed.user, '-d', parsed.database, ...selectedArgs],
      env: childEnv,
      containerName: null,
    };
  }

  const containerName = `lawoffice-${tool}-${crypto.randomBytes(6).toString('hex')}`;
  const dockerArgs = ['run', '--rm', '--name', containerName, '-i', ...linuxDockerSecurityArgs()];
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
  return { command: 'docker', cmdArgs: dockerArgs, env: childEnv, containerName };
}

export function runPgTool({ tool, dbUrl, args = [], hostArgs, mounts = [], inputBuffer, envExtra = {}, timeoutMs = 120_000 }) {
  const { command, cmdArgs, env } = buildPgToolInvocation({ tool, dbUrl, args, hostArgs, mounts, envExtra });
  return spawnSync(command, cmdArgs, {
    env,
    input: inputBuffer,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_TOOL_BUFFER_BYTES,
    windowsHide: true,
  });
}

export async function runPgToolAsync({ tool, dbUrl, args = [], hostArgs, mounts = [], inputBuffer, envExtra = {}, timeoutMs = 120_000, signal }) {
  const { command, cmdArgs, env, containerName } = buildPgToolInvocation({ tool, dbUrl, args, hostArgs, mounts, envExtra });
  return spawnAsyncBuffered(command, cmdArgs, { env, inputBuffer, timeoutMs, signal, containerName });
}

function buildResticInvocation({ repo, password, args = [], hostArgs, mounts = [], envExtra = {} }) {
  if (!repo || typeof repo !== 'string') {
    throw new Error('MISSING_RESTIC_REPOSITORY');
  }
  if (!password || typeof password !== 'string') {
    throw new Error('MISSING_RESTIC_PASSWORD');
  }
  const useHost = hasHostRestic();
  const isLocalRepo = !/^(s3|r2|b2|sftp|rest|azure|gs|swift):/i.test(repo);
  const childEnv = buildAllowlistedChildEnv({
    ...envExtra,
    RESTIC_PASSWORD: password,
    RESTIC_REPOSITORY: isLocalRepo ? path.resolve(repo) : repo,
  });

  if (useHost) {
    return { command: 'restic', cmdArgs: hostArgs ?? args, env: childEnv, containerName: null };
  }

  const containerName = `lawoffice-restic-${crypto.randomBytes(6).toString('hex')}`;
  const dockerArgs = [
    'run', '--rm',
    '--name', containerName,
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
  return { command: 'docker', cmdArgs: dockerArgs, env: childEnv, containerName };
}

export function runRestic({ repo, password, args = [], hostArgs, mounts = [], envExtra = {}, timeoutMs = 300_000 }) {
  const { command, cmdArgs, env } = buildResticInvocation({ repo, password, args, hostArgs, mounts, envExtra });
  return spawnSync(command, cmdArgs, {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_TOOL_BUFFER_BYTES,
    windowsHide: true,
  });
}

export async function runResticAsync({ repo, password, args = [], hostArgs, mounts = [], envExtra = {}, timeoutMs = 300_000, signal }) {
  const { command, cmdArgs, env, containerName } = buildResticInvocation({ repo, password, args, hostArgs, mounts, envExtra });
  return spawnAsyncBuffered(command, cmdArgs, { env, timeoutMs, signal, containerName });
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

const CREDENTIAL_URL_RE = /\b((?:(?:s3|rest):)?(?:postgres(?:ql)?|https?|sftp)):\/\/([^:@/\s]+):([^@/\s]+)@/gi;
const SECRET_ENV_ASSIGN_RE =
  /\b(PGPASSWORD|RESTIC_PASSWORD|RESTIC_PRUNE_PASSWORD|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|KEY_ESCROW_PASSPHRASE|BETTER_AUTH_SECRET|PARTY_IDENTITY_ENCRYPTION_KEY)\s*=\s*([^\s'"]+)/gi;

export function collectCredentialSecrets(values = []) {
  const out = new Set();
  const addSecret = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (trimmed.length >= 6) out.add(trimmed);
  };
  for (const val of values) {
    if (typeof val !== 'string' || !val.trim()) continue;
    const trimmed = val.trim();
    let parsedUrl = null;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      parsedUrl = null;
    }
    if (parsedUrl && parsedUrl.protocol && parsedUrl.host && parsedUrl.password) {
      addSecret(parsedUrl.password);
      try {
        addSecret(decodeURIComponent(parsedUrl.password));
      } catch {
        // ignore malformed percent encoding
      }
      continue;
    }
    if (/^[a-z0-9+.-]+:\/\//i.test(trimmed)) {
      continue;
    }
    addSecret(trimmed);
  }
  return Array.from(out).sort((a, b) => b.length - a.length);
}

export function redactSecretsInText(text, extraSecrets = []) {
  let out = String(text ?? '');
  out = out.replace(CREDENTIAL_URL_RE, '$1://[REDACTED]:[REDACTED]@');
  out = out.replace(SECRET_ENV_ASSIGN_RE, '$1=[REDACTED]');
  const secrets = collectCredentialSecrets(extraSecrets);
  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 6 && out.includes(encoded)) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}

export function redactErrorForOutput(err, extraSecrets = []) {
  const message = err instanceof Error ? err.message : String(err);
  return redactSecretsInText(message, extraSecrets);
}

export function createRedactedError(err, extraSecrets = []) {
  const redactedMessage = redactErrorForOutput(err, extraSecrets);
  const nextErr = new Error(redactedMessage);
  if (err && typeof err === 'object') {
    if (typeof err.code === 'string') nextErr.code = err.code;
    if (err.residualState !== undefined) nextErr.residualState = err.residualState;
  }
  return nextErr;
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
    const secrets = [password, envExtra?.AWS_SECRET_ACCESS_KEY, envExtra?.AWS_SESSION_TOKEN];
    throw new Error(`RESTIC_INIT_FAILED: ${redactSecretsInText(init.stderr || init.stdout, secrets)}`);
  }
  return { initialized: true, alreadyExists: false };
}

export async function ensureLocalResticRepoInitializedAsync({ repo, password, envExtra = {}, signal }) {
  const isLocalRepo = !/^(s3|r2|b2|sftp|rest|azure|gs|swift):/i.test(repo);
  if (isLocalRepo) {
    fs.mkdirSync(path.resolve(repo), { recursive: true });
    if (fs.existsSync(path.join(path.resolve(repo), 'config'))) {
      return { initialized: false, alreadyExists: true };
    }
  }
  const check = await runResticAsync({ repo, password, args: ['snapshots', '--json'], envExtra, signal });
  if (check.status === 0) {
    return { initialized: false, alreadyExists: true };
  }
  const init = await runResticAsync({ repo, password, args: ['init'], envExtra, signal });
  if (init.status !== 0) {
    const secrets = [password, envExtra?.AWS_SECRET_ACCESS_KEY, envExtra?.AWS_SESSION_TOKEN];
    throw new Error(`RESTIC_INIT_FAILED: ${redactSecretsInText(init.stderr || init.stdout, secrets)}`);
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
