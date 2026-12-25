import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RELEASE_BUILD_MANIFEST_FILES = Object.freeze([
  '.next/BUILD_ID',
  '.next/build-manifest.json',
  '.next/prerender-manifest.json',
  '.next/routes-manifest.json',
  '.next/server/server-reference-manifest.json',
  'package.json',
] as const);

export const MANDATORY_RELEASE_BUILD_FILES = Object.freeze([
  '.next/BUILD_ID',
  'package.json',
] as const);

export const RELEASE_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
export const GIT_REVISION_RE = /^[0-9a-f]{40}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const NEXT_BUILD_ID_RE = /^[^\s\x00-\x1f\x7f]{1,128}$/;
const MAX_RELEASE_IDENTITY_BYTES = 16_384;

export const PLACEHOLDER_RELEASE_VALUES = new Set<string>([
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

const READ_OPEN_FLAGS =
  process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

export interface VerifiedBuildReleaseIdentity {
  available: boolean;
  buildVerified: boolean;
  appReleaseVersion: string | null;
  gitRevision: string | null;
  nextBuildId: string | null;
  buildArtifactSha256: string | null;
  errorCode: string | null;
}

class ReleaseIdentityReadError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ReleaseIdentityReadError';
    this.code = code;
  }
}

function unverified(available: boolean, errorCode: string): VerifiedBuildReleaseIdentity {
  return {
    available,
    buildVerified: false,
    appReleaseVersion: null,
    gitRevision: null,
    nextBuildId: null,
    buildArtifactSha256: null,
    errorCode,
  };
}

function lstatContainedPathNoSymlink(
  rootDir: string,
  relPosix: string
): { exists: boolean; fullPath: string; stat: fs.Stats | null } {
  const resolvedRoot = path.resolve(/*turbopackIgnore: true*/ rootDir);
  const parts = relPosix.split('/');
  let cursor = resolvedRoot;
  let lastStat: fs.Stats | null = null;

  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (!seg || seg === '.' || seg === '..') {
      throw new ReleaseIdentityReadError(
        'INVALID_BUILD_ARTIFACT',
        `Unsafe path segment in "${relPosix}"`
      );
    }
    cursor = path.join(/*turbopackIgnore: true*/ cursor, seg);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return { exists: false, fullPath: cursor, stat: null };
      }
      throw new ReleaseIdentityReadError(
        'INVALID_BUILD_ARTIFACT',
        `Failed to inspect "${relPosix}"`
      );
    }
    if (stat.isSymbolicLink()) {
      throw new ReleaseIdentityReadError(
        'SYMLINK_REJECTED',
        `Build artifact path "${relPosix}" contains a symlink`
      );
    }
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) {
        throw new ReleaseIdentityReadError(
          'INVALID_BUILD_ARTIFACT',
          `Non-directory parent for "${relPosix}"`
        );
      }
    } else if (!stat.isFile()) {
      throw new ReleaseIdentityReadError(
        'INVALID_BUILD_ARTIFACT',
        `Build artifact "${relPosix}" must be a regular file`
      );
    }
    lastStat = stat;
  }

  return { exists: true, fullPath: cursor, stat: lastStat };
}

function readRegularFileBounded(fullPath: string, maxBytes?: number): Buffer {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fullPath, READ_OPEN_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new ReleaseIdentityReadError(
        'INVALID_BUILD_ARTIFACT',
        'Build artifact is not a regular file'
      );
    }
    if (stat.size <= 0) {
      throw new ReleaseIdentityReadError('INVALID_BUILD_ARTIFACT', 'Build artifact is empty');
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new ReleaseIdentityReadError(
        'INVALID_RELEASE_IDENTITY',
        'Release identity file exceeds size bound'
      );
    }
    const buf = fs.readFileSync(fd);
    if (maxBytes !== undefined && buf.byteLength > maxBytes) {
      throw new ReleaseIdentityReadError(
        'INVALID_RELEASE_IDENTITY',
        'Release identity file exceeds size bound'
      );
    }
    return buf;
  } catch (err) {
    if (err instanceof ReleaseIdentityReadError) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new ReleaseIdentityReadError('SYMLINK_REJECTED', 'Symlink rejected during read');
    }
    throw new ReleaseIdentityReadError('INVALID_BUILD_ARTIFACT', 'Failed to read build artifact');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during read cleanup.
      }
    }
  }
}

function validateReleaseIdentityFields(input: {
  appReleaseVersion: unknown;
  gitRevision: unknown;
  nextBuildId: unknown;
  buildArtifactSha256: unknown;
}): {
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId: string;
  buildArtifactSha256: string;
} {
  const { appReleaseVersion, gitRevision, nextBuildId, buildArtifactSha256 } = input;
  if (typeof appReleaseVersion !== 'string' || !appReleaseVersion.trim()) {
    throw new ReleaseIdentityReadError(
      'INVALID_RELEASE_IDENTITY',
      'appReleaseVersion is required'
    );
  }
  const lowerVersion = appReleaseVersion.trim().toLowerCase();
  if (
    PLACEHOLDER_RELEASE_VALUES.has(lowerVersion) ||
    !RELEASE_VERSION_RE.test(appReleaseVersion) ||
    /^[0.+-]+$/.test(appReleaseVersion)
  ) {
    throw new ReleaseIdentityReadError(
      'INVALID_RELEASE_IDENTITY',
      'appReleaseVersion is malformed or a placeholder'
    );
  }

  if (typeof gitRevision !== 'string' || !gitRevision.trim()) {
    throw new ReleaseIdentityReadError('INVALID_RELEASE_IDENTITY', 'gitRevision is required');
  }
  const lowerRev = gitRevision.trim().toLowerCase();
  if (
    PLACEHOLDER_RELEASE_VALUES.has(lowerRev) ||
    !GIT_REVISION_RE.test(gitRevision) ||
    gitRevision === '0'.repeat(40)
  ) {
    throw new ReleaseIdentityReadError(
      'INVALID_RELEASE_IDENTITY',
      'gitRevision must be a 40-char lowercase git commit SHA'
    );
  }

  if (typeof nextBuildId !== 'string' || !NEXT_BUILD_ID_RE.test(nextBuildId)) {
    throw new ReleaseIdentityReadError('INVALID_RELEASE_IDENTITY', 'nextBuildId is invalid');
  }

  if (typeof buildArtifactSha256 !== 'string' || !HEX_64_RE.test(buildArtifactSha256)) {
    throw new ReleaseIdentityReadError(
      'INVALID_RELEASE_IDENTITY',
      'buildArtifactSha256 must be a 64-char lowercase hex SHA-256'
    );
  }

  return {
    appReleaseVersion,
    gitRevision,
    nextBuildId,
    buildArtifactSha256,
  };
}

function computeBuildArtifactDigest(resolvedAppDir: string): {
  nextBuildId: string;
  buildArtifactSha256: string;
  hashedFiles: string[];
} {
  const sortedCandidates = [...RELEASE_BUILD_MANIFEST_FILES].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const mandatorySet = new Set<string>(MANDATORY_RELEASE_BUILD_FILES);
  const hashedFiles: string[] = [];
  const hash = crypto.createHash('sha256');
  let nextBuildId: string | null = null;

  for (const relPosix of sortedCandidates) {
    const info = lstatContainedPathNoSymlink(resolvedAppDir, relPosix);
    if (!info.exists) {
      if (mandatorySet.has(relPosix)) {
        throw new ReleaseIdentityReadError(
          'MISSING_BUILD_ARTIFACT',
          `Required build artifact "${relPosix}" is missing`
        );
      }
      continue;
    }
    if (!info.stat || info.stat.size <= 0) {
      throw new ReleaseIdentityReadError(
        'INVALID_BUILD_ARTIFACT',
        `Build artifact "${relPosix}" is empty`
      );
    }
    const bytes = readRegularFileBounded(info.fullPath);
    if (relPosix === '.next/BUILD_ID') {
      const candidateId = bytes.toString('utf8').trim();
      if (!NEXT_BUILD_ID_RE.test(candidateId)) {
        throw new ReleaseIdentityReadError(
          'INVALID_BUILD_ARTIFACT',
          '.next/BUILD_ID is empty or malformed'
        );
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
    throw new ReleaseIdentityReadError('MISSING_BUILD_ARTIFACT', '.next/BUILD_ID is missing');
  }

  return {
    nextBuildId,
    buildArtifactSha256: hash.digest('hex'),
    hashedFiles,
  };
}

export function readVerifiedBuildReleaseIdentity(
  appDir: string = process['cwd']()
): VerifiedBuildReleaseIdentity {
  let identityFilePresent = false;
  try {
    const resolvedAppDir = path.resolve(/*turbopackIgnore: true*/ appDir);
    const info = lstatContainedPathNoSymlink(resolvedAppDir, '.next/release-identity.json');
    if (!info.exists) {
      return unverified(false, 'MISSING_RELEASE_IDENTITY');
    }
    identityFilePresent = true;
    if (!info.stat || info.stat.size <= 0 || info.stat.size > MAX_RELEASE_IDENTITY_BYTES) {
      return unverified(true, 'INVALID_RELEASE_IDENTITY');
    }

    const rawBytes = readRegularFileBounded(info.fullPath, MAX_RELEASE_IDENTITY_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      return unverified(true, 'INVALID_RELEASE_IDENTITY');
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).schemaVersion !== 1
    ) {
      return unverified(true, 'INVALID_RELEASE_IDENTITY');
    }

    const record = parsed as Record<string, unknown>;
    const validated = validateReleaseIdentityFields({
      appReleaseVersion: record.appReleaseVersion,
      gitRevision: record.gitRevision,
      nextBuildId: record.nextBuildId,
      buildArtifactSha256: record.buildArtifactSha256,
    });

    if (!Array.isArray(record.hashedFiles) || record.hashedFiles.length === 0) {
      return unverified(true, 'INVALID_RELEASE_IDENTITY');
    }
    const allowedFilesSet = new Set<string>(RELEASE_BUILD_MANIFEST_FILES);
    const seenFiles = new Set<string>();
    for (const rel of record.hashedFiles) {
      if (typeof rel !== 'string' || !allowedFilesSet.has(rel) || seenFiles.has(rel)) {
        return unverified(true, 'INVALID_RELEASE_IDENTITY');
      }
      seenFiles.add(rel);
    }
    for (const mandatory of MANDATORY_RELEASE_BUILD_FILES) {
      if (!seenFiles.has(mandatory)) {
        return unverified(true, 'INVALID_RELEASE_IDENTITY');
      }
    }

    const currentDigest = computeBuildArtifactDigest(resolvedAppDir);
    if (currentDigest.nextBuildId !== validated.nextBuildId) {
      return unverified(true, 'STALE_BUILD_ARTIFACT');
    }

    const declaredSorted = [...(record.hashedFiles as string[])].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    if (
      declaredSorted.length !== currentDigest.hashedFiles.length ||
      declaredSorted.some((rel, idx) => rel !== currentDigest.hashedFiles[idx])
    ) {
      return unverified(true, 'STALE_BUILD_ARTIFACT');
    }

    if (currentDigest.buildArtifactSha256 !== validated.buildArtifactSha256) {
      return unverified(true, 'STALE_BUILD_ARTIFACT');
    }

    return {
      available: true,
      buildVerified: true,
      appReleaseVersion: validated.appReleaseVersion,
      gitRevision: validated.gitRevision,
      nextBuildId: validated.nextBuildId,
      buildArtifactSha256: validated.buildArtifactSha256,
      errorCode: null,
    };
  } catch (err) {
    if (err instanceof ReleaseIdentityReadError) {
      return unverified(identityFilePresent, err.code);
    }
    return unverified(identityFilePresent, 'RELEASE_IDENTITY_READ_ERROR');
  }
}
