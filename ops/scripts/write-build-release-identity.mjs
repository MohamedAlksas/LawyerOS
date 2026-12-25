#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  computeBuildArtifactDigest,
  GIT_REVISION_RE,
  parseCliFlags,
  PLACEHOLDER_RELEASE_VALUES,
  RELEASE_VERSION_RE,
  validateReleaseIdentity,
} from './backup-lib.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const MAX_RELEASE_IDENTITY_BYTES = 16_384;

function assertNoSymlinkPath(rootDir, relPosix) {
  const parts = relPosix.split('/');
  let cursor = path.resolve(rootDir);
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') {
        return;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`SYMLINK_REJECTED: refusing to use symlinked path "${relPosix}"`);
    }
  }
}

function resolveGitRevision(appDir, explicitGitRevision) {
  const candidate =
    explicitGitRevision !== undefined
      ? String(explicitGitRevision).trim()
      : process.env.GIT_REVISION !== undefined && process.env.GIT_REVISION.trim() !== ''
        ? process.env.GIT_REVISION.trim()
        : process.env.GITHUB_SHA !== undefined && process.env.GITHUB_SHA.trim() !== ''
          ? process.env.GITHUB_SHA.trim()
          : null;

  if (candidate !== null) {
    const lower = candidate.toLowerCase();
    if (
      PLACEHOLDER_RELEASE_VALUES.has(lower) ||
      !GIT_REVISION_RE.test(candidate) ||
      candidate === '0'.repeat(40)
    ) {
      throw new Error(
        `INVALID_RELEASE_IDENTITY: gitRevision "${candidate}" must be a 40-char lowercase git commit SHA`
      );
    }
    return candidate;
  }

  const res = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(
      `MISSING_RELEASE_IDENTITY: unable to determine gitRevision (${String(res.stderr || res.stdout || 'git rev-parse HEAD failed').trim()})`
    );
  }
  const rev = String(res.stdout || '').trim();
  if (!GIT_REVISION_RE.test(rev) || rev === '0'.repeat(40)) {
    throw new Error(
      `INVALID_RELEASE_IDENTITY: git rev-parse HEAD returned invalid SHA "${rev}"`
    );
  }
  return rev;
}

function resolveAppReleaseVersion(appDir, gitRevision, explicitAppReleaseVersion) {
  const candidate =
    explicitAppReleaseVersion !== undefined
      ? String(explicitAppReleaseVersion).trim()
      : process.env.APP_RELEASE_VERSION !== undefined && process.env.APP_RELEASE_VERSION.trim() !== ''
        ? process.env.APP_RELEASE_VERSION.trim()
        : null;

  if (candidate !== null) {
    const lower = candidate.toLowerCase();
    if (
      PLACEHOLDER_RELEASE_VALUES.has(lower) ||
      !RELEASE_VERSION_RE.test(candidate) ||
      /^[0.+-]+$/.test(candidate)
    ) {
      throw new Error(
        `INVALID_RELEASE_IDENTITY: appReleaseVersion "${candidate}" is malformed or a placeholder`
      );
    }
    return candidate;
  }

  const pkgPath = path.join(appDir, 'package.json');
  assertNoSymlinkPath(appDir, 'package.json');
  const pkgRaw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const pkgVersion = typeof pkgRaw?.version === 'string' ? pkgRaw.version.trim() : '';
  if (!pkgVersion || !RELEASE_VERSION_RE.test(pkgVersion)) {
    throw new Error('MISSING_RELEASE_IDENTITY: package.json version is missing or invalid');
  }
  const synthesized = `rel-${pkgVersion}-${gitRevision.slice(0, 12)}`;
  if (!RELEASE_VERSION_RE.test(synthesized)) {
    throw new Error(`INVALID_RELEASE_IDENTITY: synthesized appReleaseVersion "${synthesized}" is invalid`);
  }
  return synthesized;
}

export function writeBuildReleaseIdentity({
  appDir = REPO_ROOT,
  appReleaseVersion,
  gitRevision,
} = {}) {
  const resolvedAppDir = path.resolve(appDir);
  assertNoSymlinkPath(resolvedAppDir, '.next');
  assertNoSymlinkPath(resolvedAppDir, '.next/release-identity.json');

  const resolvedGitRevision = resolveGitRevision(resolvedAppDir, gitRevision);
  const resolvedAppReleaseVersion = resolveAppReleaseVersion(
    resolvedAppDir,
    resolvedGitRevision,
    appReleaseVersion
  );

  const digest = computeBuildArtifactDigest(resolvedAppDir);
  const validated = validateReleaseIdentity({
    appReleaseVersion: resolvedAppReleaseVersion,
    gitRevision: resolvedGitRevision,
    nextBuildId: digest.nextBuildId,
    buildArtifactSha256: digest.buildArtifactSha256,
  });

  const payload = {
    schemaVersion: 1,
    appReleaseVersion: validated.appReleaseVersion,
    gitRevision: validated.gitRevision,
    nextBuildId: validated.nextBuildId,
    buildArtifactSha256: validated.buildArtifactSha256,
    hashedFiles: digest.hashedFiles,
    builtAtUtc: new Date().toISOString(),
  };

  const json = JSON.stringify(payload, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > MAX_RELEASE_IDENTITY_BYTES) {
    throw new Error('INVALID_RELEASE_IDENTITY: generated release-identity.json exceeds 16384 bytes');
  }

  const nextDir = path.join(resolvedAppDir, '.next');
  const outPath = path.join(nextDir, 'release-identity.json');
  const tmpPath = path.join(nextDir, `.release-identity.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }

  return {
    outPath,
    ...payload,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  try {
    const res = writeBuildReleaseIdentity({
      appDir: flags['app-dir'] ?? REPO_ROOT,
      appReleaseVersion: flags['app-release-version'],
      gitRevision: flags['git-revision'],
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
