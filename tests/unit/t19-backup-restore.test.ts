import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EnvironmentValidationError,
  isWorkerDispatchDisabled,
  validateEnv,
} from '@/lib/env';
import {
  evaluateBackupStatus,
  readAndEvaluateBackupMarker,
} from '@/modules/operations/ops-health';
import { readVerifiedBuildReleaseIdentity } from '@/lib/release-identity';
import {
  assertBundleRootEntries,
  assertNoSecretCliFlags as assertNoSecretCliFlagsRaw,
  assertSafeRestoreDestination as assertSafeRestoreDestinationRaw,
  buildAndVerifyManifest as buildAndVerifyManifestRaw,
  computeBuildArtifactDigest as computeBuildArtifactDigestRaw,
  computeRecoveryTimings as computeRecoveryTimingsRaw,
  estimateR2StorageProjection,
  isRestoreModeExplicitlyEnabled,
  isRestoreModeValue,
  parseRestoreModeFromEnvFile as parseRestoreModeFromEnvFileRaw,
  parseStrictBooleanValue as parseStrictBooleanValueRaw,
  R2_FREE_TIER_BYTES,
  readBuildReleaseIdentity as readBuildReleaseIdentityRaw,
  REQUIRED_MANIFEST_TABLES,
  resolveBackupSetIdentity as resolveBackupSetIdentityRaw,
  resolveEffectiveRestoreMode as resolveEffectiveRestoreModeRaw,
  RESTORE_MODE_UNSET_SENTINEL,
  sha256Buffer,
  validateManifestObject as validateManifestObjectRaw,
  validateObjectKey,
  validateReleaseIdentity as validateReleaseIdentityRaw,
  verifyManifestFilesOnDisk,
  writeBackupStatusMarkerAtomic as writeBackupStatusMarkerAtomicRaw,
} from '../../ops/scripts/backup-lib.mjs';
import { runCoordinatedBackup } from '../../ops/scripts/run-backup.mjs';
import {
  parseRetentionCliArgs as parseRetentionCliArgsRaw,
  runRetentionPolicy as runRetentionPolicyRaw,
} from '../../ops/scripts/run-retention.mjs';
import {
  certifyRestoredEnvironment as certifyRestoredEnvironmentRaw,
  parseRestoreCliArgs as parseRestoreCliArgsRaw,
  runCleanRestore,
} from '../../ops/scripts/run-restore.mjs';

const runRetentionPolicy = runRetentionPolicyRaw as unknown as (opts: Record<string, unknown>) => unknown;
const certifyRestoredEnvironment = certifyRestoredEnvironmentRaw as unknown as (
  opts: Record<string, unknown>
) => Promise<unknown>;
import {
  LEGACY_C6A7495_COMMIT,
  LEGACY_C6A7495_PINS,
  verifyLegacyC6a7495Provenance,
} from '../helpers/t19-r1-c6a7495-producer';
import {
  assertDisposableLocalResticRepo,
  assertLocalDockerContext,
  assertPlannedRemovalsWithinInventory,
  buildIsolatedResticCliEnv,
  buildIsolatedTestEnv,
  RESTIC_ENV_KEYS_TO_PIN,
  verifyComposeResticTargetMount,
} from '../helpers/t19-test-isolation';
import {
  postDrillReport as postDrillReportRaw,
  validateReportUrl,
} from '../../ops/scripts/drill-t19-backup-restore.mjs';
import { writeBuildReleaseIdentity as writeBuildReleaseIdentityRaw } from '../../ops/scripts/write-build-release-identity.mjs';
import { reportRestoreDrillSchema } from '@/modules/operations/restore-control-service';
import {
  decryptKeyEscrowBundle as decryptKeyEscrowBundleRaw,
  encryptKeyEscrowBundle,
  readEscrowBundleFile,
  writeEscrowBundleFile,
} from '../../ops/scripts/key-escrow.mjs';
import {
  resolveAndMaterializeBaseline as resolveAndMaterializeBaselineRaw,
  REVIEWED_BASELINE_PINS,
  REVIEWED_FORWARD_SAFE_MIGRATIONS,
  verifyAdditiveForwardSafeSql,
  verifyMigrationCompatibility as verifyMigrationCompatibilityRaw,
} from '../../ops/scripts/release-baseline.mjs';

const assertNoSecretCliFlags = assertNoSecretCliFlagsRaw as unknown as (flags: Record<string, unknown>, forbidden: string[]) => void;
const buildAndVerifyManifest = buildAndVerifyManifestRaw as unknown as (opts: Record<string, unknown>) => {
  schemaVersion: number;
  backupId: string;
  generatedAtUtc: string;
  snapshotConsistentAt: string;
  schemaMigrationCount: number;
  latestMigrationName: string;
  tableCounts: Record<string, number>;
  dump: { file: string; sizeBytes: number; sha256: string };
  documentVersionCount: number;
  totalBytes: string;
  requiredKeyIds: string[];
  files: Array<{
    documentVersionId: string;
    documentId: string;
    versionNumber: number;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    uploadStatus: string;
    scanStatus: string;
    isCurrentVersion: boolean;
  }>;
};
const computeRecoveryTimings = computeRecoveryTimingsRaw as unknown as (opts?: Record<string, unknown>) => {
  snapshotConsistentAt: string | null;
  incidentAt: string | null;
  hostReadyAt: string | null;
  restoreStartedAt: string | null;
  stage1CompletedAt: string | null;
  recoveryCompletedAt: string | null;
  rpoGapMs: number | null;
  rpoGapSeconds: number | null;
  rpoTargetSeconds: number;
  rpoTargetMet: boolean | null;
  rtoDurationMs: number | null;
  rtoDurationSeconds: number | null;
  rtoTargetSeconds: number;
  rtoTargetMet: boolean | null;
  totalRecoveryElapsedMs: number | null;
  totalRecoveryElapsedSeconds: number | null;
  scriptDurationMs: number | null;
  scriptDurationSeconds: number | null;
};
const validateManifestObject = validateManifestObjectRaw as unknown as (
  manifest: Record<string, unknown>,
  options?: { allowLegacyMissingReleaseMetadata?: boolean }
) => boolean;
const validateReleaseIdentity = validateReleaseIdentityRaw as unknown as (input?: Record<string, unknown>) => {
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId: string | null;
  buildArtifactSha256: string | null;
};
const computeBuildArtifactDigest = computeBuildArtifactDigestRaw as unknown as (appDir?: string) => {
  nextBuildId: string;
  buildArtifactSha256: string;
  hashedFiles: string[];
};
const readBuildReleaseIdentity = readBuildReleaseIdentityRaw as unknown as (appDir?: string) => {
  schemaVersion: number;
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId: string;
  buildArtifactSha256: string;
  hashedFiles: string[];
  builtAtUtc: string | null;
};
const writeBuildReleaseIdentity = writeBuildReleaseIdentityRaw as unknown as (opts?: Record<string, unknown>) => {
  schemaVersion: number;
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId: string;
  buildArtifactSha256: string;
  hashedFiles: string[];
  builtAtUtc: string;
};
const postDrillReport = postDrillReportRaw as unknown as (opts: {
  reportUrl: string;
  reportToken: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}) => Promise<{
  attempted: boolean;
  ok: boolean;
  status: number | null;
  idempotentReplay: boolean;
  displacedLatest: boolean;
  drillId?: string;
  eventTimestamp?: string;
  error?: string;
}>;
const TEST_APP_RELEASE_VERSION = 'rel-test-1234567890ab';
const TEST_GIT_REVISION = '1234567890abcdef1234567890abcdef12345678';
const resolveBackupSetIdentity = resolveBackupSetIdentityRaw as unknown as (opts?: Record<string, unknown>) => {
  officeId: string;
  environment: string;
  setName: string;
  hostId: string;
  backupSetId: string;
  backupSetTag: string;
};

function makeCompleteTableCounts(overrides: Record<string, number> = {}): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const tbl of REQUIRED_MANIFEST_TABLES) {
    counts[tbl] = 0;
  }
  return { ...counts, ...overrides };
}

function makeValidManifestMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshotConsistentAt: '2026-12-21T12:00:00.000Z',
    appReleaseVersion: TEST_APP_RELEASE_VERSION,
    gitRevision: TEST_GIT_REVISION,
    schemaMigrationCount: 53,
    latestMigrationName: '20261222000000_t19_restore_stage_metrics',
    tableCounts: makeCompleteTableCounts({ document: 1, document_version: 2 }),
    dump: { file: 'db.dump', sizeBytes: 123, sha256: 'a'.repeat(64) },
    ...overrides,
  };
}
const writeBackupStatusMarkerAtomic = writeBackupStatusMarkerAtomicRaw as unknown as (opts: Record<string, unknown>) => Record<string, unknown>;
const assertSafeRestoreDestination = assertSafeRestoreDestinationRaw as unknown as (opts: Record<string, unknown>) => unknown;
const decryptKeyEscrowBundle = decryptKeyEscrowBundleRaw as unknown as (opts: Record<string, unknown>) => {
  partyIdentityKeys: Record<string, string>;
  betterAuthSecret: string;
};
const resolveAndMaterializeBaseline = resolveAndMaterializeBaselineRaw as unknown as (opts: Record<string, unknown>) => {
  gitRevision: string;
  targetDir: string;
  migrations: Array<{ name: string; sha256: string }>;
};
const verifyMigrationCompatibility = verifyMigrationCompatibilityRaw as unknown as (opts: Record<string, unknown>) => Record<string, unknown>;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T19 unit: Manifest validation & safety guards', () => {
  it('accepts valid immutable files and computes deterministic manifest checksums', () => {
    const readyRoot = makeTempDir('t19-manifest-ok-');
    const bytesA = Buffer.from('%PDF-1.4\nhello world\n%%EOF\n', 'utf8');
    const bytesB = Buffer.from('synthetic-image-bytes-1234', 'utf8');
    const keyA = 'docs/doc-1/v1.pdf';
    const keyB = 'docs/doc-1/v2.png';
    fs.mkdirSync(path.join(readyRoot, 'docs/doc-1'), { recursive: true });
    fs.writeFileSync(path.join(readyRoot, keyA), bytesA);
    fs.writeFileSync(path.join(readyRoot, keyB), bytesB);

    const manifest = buildAndVerifyManifest({
      backupId: 'bkp-20261221T120000Z-abcd1234',
      storageReadyRoot: readyRoot,
      requiredKeyIds: ['k-v2', 'k-v1', 'k-v1'],
      meta: makeValidManifestMeta(),
      dbEntries: [
        {
          documentVersionId: 'ver-2',
          documentId: 'doc-1',
          versionNumber: 2,
          objectKey: keyB,
          sizeBytes: bytesB.length,
          sha256: sha256Buffer(bytesB),
          uploadStatus: 'READY',
          scanStatus: 'NOT_SCANNED_POLICY',
          isCurrentVersion: true,
        },
        {
          documentVersionId: 'ver-1',
          documentId: 'doc-1',
          versionNumber: 1,
          objectKey: keyA,
          sizeBytes: bytesA.length,
          sha256: sha256Buffer(bytesA),
          uploadStatus: 'READY',
          scanStatus: 'NOT_SCANNED_POLICY',
          isCurrentVersion: false,
        },
      ],
    });

    expect(manifest.documentVersionCount).toBe(2);
    expect(manifest.totalBytes).toBe(String(bytesA.length + bytesB.length));
    expect(manifest.requiredKeyIds).toEqual(['k-v1', 'k-v2']);
    expect(manifest.files.map((f: { objectKey: string }) => f.objectKey)).toEqual([keyA, keyB]);
    expect(verifyManifestFilesOnDisk(manifest, readyRoot)).toEqual({
      verifiedCount: 2,
      verifiedBytes: String(bytesA.length + bytesB.length),
    });
  });

  it('F01: validates strict v1 manifest fields, rejects null DB metadata, extra files, and accepts empty document sets', () => {
    const readyRoot = makeTempDir('t19-f01-');
    const bytes = Buffer.from('%PDF-1.4\nvalid-content\n%%EOF\n', 'utf8');
    const sha = sha256Buffer(bytes);
    const key = 'docs/doc-1/v1.pdf';
    fs.mkdirSync(path.join(readyRoot, 'docs/doc-1'), { recursive: true });
    fs.writeFileSync(path.join(readyRoot, key), bytes);

    const validManifest = buildAndVerifyManifest({
      backupId: 'bkp-f01-valid',
      storageReadyRoot: readyRoot,
      requiredKeyIds: ['k-v1'],
      meta: makeValidManifestMeta({ tableCounts: makeCompleteTableCounts({ document: 1, document_version: 1 }) }),
      dbEntries: [
        {
          documentVersionId: 'ver-1',
          documentId: 'doc-1',
          versionNumber: 1,
          objectKey: key,
          sizeBytes: bytes.length,
          sha256: sha,
          uploadStatus: 'READY',
          scanStatus: 'NOT_SCANNED_POLICY',
          isCurrentVersion: true,
        },
      ],
    });
    expect(validateManifestObject(validManifest)).toBe(true);

    // Reject missing dump, missing dump.sha256, missing dump.sizeBytes
    expect(() => validateManifestObject({ ...validManifest, dump: undefined })).toThrow(/INVALID_MANIFEST/);
    expect(() => validateManifestObject({ ...validManifest, dump: { file: 'db.dump', sizeBytes: 123 } })).toThrow(/dump\.sha256/);
    expect(() => validateManifestObject({ ...validManifest, dump: { file: 'db.dump', sha256: 'a'.repeat(64) } })).toThrow(/dump\.sizeBytes/);

    // Reject missing required tableCounts key
    const missingTable = { ...validManifest.tableCounts };
    delete missingTable.money_transaction;
    expect(() => validateManifestObject({ ...validManifest, tableCounts: missingTable })).toThrow(/money_transaction/);

    // Reject wrong documentVersionCount / totalBytes
    expect(() => validateManifestObject({ ...validManifest, documentVersionCount: 2 })).toThrow(/documentVersionCount/);
    expect(() => validateManifestObject({ ...validManifest, totalBytes: String(bytes.length + 1) })).toThrow(/totalBytes/);

    // Reject missing documentId / versionNumber / isCurrentVersion
    const baseFile = validManifest.files[0]!;
    expect(() =>
      validateManifestObject({ ...validManifest, files: [{ ...baseFile, documentId: '' }] })
    ).toThrow(/documentId/);
    expect(() =>
      validateManifestObject({ ...validManifest, files: [{ ...baseFile, versionNumber: 0 }] })
    ).toThrow(/versionNumber/);
    expect(() =>
      validateManifestObject({ ...validManifest, files: [{ ...baseFile, isCurrentVersion: 'yes' }] })
    ).toThrow(/isCurrentVersion/);

    // Reject duplicate (documentId, versionNumber)
    expect(() =>
      validateManifestObject({
        ...validManifest,
        documentVersionCount: 2,
        totalBytes: String(bytes.length * 2),
        files: [
          baseFile,
          { ...baseFile, documentVersionId: 'ver-2', objectKey: 'docs/doc-1/v1-copy.pdf' },
        ],
      })
    ).toThrow(/DUPLICATE_MANIFEST_DOCUMENT_VERSION_NUMBER/);

    // buildAndVerifyManifest rejects null/missing DB sha256 & sizeBytes (fail closed)
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-f01-null-sha',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          {
            documentVersionId: 'ver-1',
            documentId: 'doc-1',
            versionNumber: 1,
            objectKey: key,
            sizeBytes: bytes.length,
            sha256: null,
          },
        ],
      })
    ).toThrow(/INVALID_MANIFEST_ENTRY/);
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-f01-missing-size',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          {
            documentVersionId: 'ver-1',
            documentId: 'doc-1',
            versionNumber: 1,
            objectKey: key,
            sha256: sha,
          },
        ],
      })
    ).toThrow(/INVALID_MANIFEST_ENTRY/);

    // verifyManifestFilesOnDisk rejects extra unlisted file in readyRoot
    fs.writeFileSync(path.join(readyRoot, 'docs/doc-1/unlisted.pdf'), bytes);
    expect(() => verifyManifestFilesOnDisk(validManifest, readyRoot)).toThrow(/EXTRA_UNLISTED_FILE/);

    // Empty document set succeeds cleanly
    const emptyRoot = makeTempDir('t19-f01-empty-');
    const emptyManifest = buildAndVerifyManifest({
      backupId: 'bkp-f01-empty',
      storageReadyRoot: emptyRoot,
      requiredKeyIds: [],
      meta: makeValidManifestMeta({ tableCounts: makeCompleteTableCounts() }),
      dbEntries: [],
    });
    expect(verifyManifestFilesOnDisk(emptyManifest, emptyRoot)).toEqual({
      verifiedCount: 0,
      verifiedBytes: '0',
    });

    // assertBundleRootEntries rejects extra unlisted file at bundle root
    const bundleDir = makeTempDir('t19-f01-bundle-');
    fs.writeFileSync(path.join(bundleDir, 'manifest.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'db.dump'), 'dump', 'utf8');
    fs.mkdirSync(path.join(bundleDir, 'files'), { recursive: true });
    expect(() => assertBundleRootEntries(bundleDir, 'db.dump')).not.toThrow();
    fs.writeFileSync(path.join(bundleDir, 'extra-rogue.txt'), 'nope', 'utf8');
    expect(() => assertBundleRootEntries(bundleDir, 'db.dump')).toThrow(/EXTRA_UNLISTED_FILE/);
  });

  it('rejects traversal, absolute paths, backslashes, NUL bytes, and quarantine/tmp zones', () => {
    expect(() => validateObjectKey('../etc/passwd')).toThrow(/traversal/i);
    expect(() => validateObjectKey('docs/../../secret')).toThrow(/traversal/i);
    expect(() => validateObjectKey('/etc/passwd')).toThrow(/absolute/i);
    expect(() => validateObjectKey('C:/Windows/win.ini')).toThrow(/absolute/i);
    expect(() => validateObjectKey('docs\\a.pdf')).toThrow(/backslash/i);
    expect(() => validateObjectKey('docs/a\0.pdf')).toThrow(/NUL/i);
    expect(() => validateObjectKey('quarantine/abc.pdf')).toThrow(/transient zone/i);
    expect(() => validateObjectKey('tmp/abc.pdf')).toThrow(/transient zone/i);
    expect(() => validateObjectKey('temp/abc.pdf')).toThrow(/transient zone/i);
  });

  it('rejects duplicate version IDs, duplicate object keys, missing files, size/checksum mismatches, and symlinks', () => {
    const readyRoot = makeTempDir('t19-manifest-neg-');
    const bytes = Buffer.from('immutable-bytes-1', 'utf8');
    const sha = sha256Buffer(bytes);
    fs.mkdirSync(path.join(readyRoot, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(readyRoot, 'docs/ok.pdf'), bytes);

    // Duplicate objectKey
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-dup-key',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/ok.pdf', sizeBytes: bytes.length, sha256: sha },
          { documentVersionId: 'v2', documentId: 'd1', versionNumber: 2, objectKey: 'docs/ok.pdf', sizeBytes: bytes.length, sha256: sha },
        ],
      })
    ).toThrow(/DUPLICATE_MANIFEST_OBJECT_KEY/);

    // Duplicate documentVersionId
    expect(() =>
      validateManifestObject({
        schemaVersion: 1,
        backupId: 'bkp-dup-ver',
        generatedAtUtc: '2026-12-21T12:00:00.000Z',
        snapshotConsistentAt: '2026-12-21T12:00:00.000Z',
        appReleaseVersion: TEST_APP_RELEASE_VERSION,
        gitRevision: TEST_GIT_REVISION,
        schemaMigrationCount: 53,
        latestMigrationName: '20261222000000_t19_restore_stage_metrics',
        tableCounts: makeCompleteTableCounts(),
        dump: { file: 'db.dump', sizeBytes: 123, sha256: 'a'.repeat(64) },
        requiredKeyIds: [],
        documentVersionCount: 2,
        totalBytes: '2',
        files: [
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/a.pdf', sizeBytes: 1, sha256: 'a'.repeat(64), uploadStatus: 'READY', isCurrentVersion: true },
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 2, objectKey: 'docs/b.pdf', sizeBytes: 1, sha256: 'b'.repeat(64), uploadStatus: 'READY', isCurrentVersion: false },
        ],
      })
    ).toThrow(/DUPLICATE_MANIFEST_VERSION/);

    // Missing file
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-missing',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/absent.pdf', sizeBytes: 10, sha256: 'a'.repeat(64) },
        ],
      })
    ).toThrow(/MISSING_FILE/);

    // Size mismatch
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-size',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/ok.pdf', sizeBytes: bytes.length + 5, sha256: sha },
        ],
      })
    ).toThrow(/FILE_SIZE_MISMATCH/);

    // SHA-256 mismatch
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-sha',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/ok.pdf', sizeBytes: bytes.length, sha256: '0'.repeat(64) },
        ],
      })
    ).toThrow(/FILE_CHECKSUM_MISMATCH/);

    // Symlink (when OS allows unprivileged symlink creation)
    const outsideFile = path.join(makeTempDir('t19-outside-'), 'secret.pdf');
    fs.writeFileSync(outsideFile, bytes);
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, path.join(readyRoot, 'docs/link.pdf'));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / symlink privilege
    }
    if (symlinkCreated) {
      expect(() =>
        buildAndVerifyManifest({
          backupId: 'bkp-symlink',
          storageReadyRoot: readyRoot,
          meta: makeValidManifestMeta(),
          dbEntries: [
            { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/link.pdf', sizeBytes: bytes.length, sha256: sha },
          ],
        })
      ).toThrow(/SYMLINK_REJECTED/);
    }

    // Non-regular file (directory where file expected)
    fs.mkdirSync(path.join(readyRoot, 'docs/a-dir.pdf'), { recursive: true });
    expect(() =>
      buildAndVerifyManifest({
        backupId: 'bkp-dir',
        storageReadyRoot: readyRoot,
        meta: makeValidManifestMeta(),
        dbEntries: [
          { documentVersionId: 'v1', documentId: 'd1', versionNumber: 1, objectKey: 'docs/a-dir.pdf', sizeBytes: 0, sha256: sha },
        ],
      })
    ).toThrow(/INVALID_FILE_TYPE/);
  });
});

describe('T19 unit: backup-status.json marker semantics & edge cases', () => {
  it('handles missing, invalid JSON, oversized, symlink, future skew, failure preservation, 24h boundary, and recovery', async () => {
    const dir = makeTempDir('t19-marker-');
    const markerPath = path.join(dir, 'backup-status.json');
    const now = new Date('2026-12-21T12:00:00.000Z');

    // Missing
    expect(await readAndEvaluateBackupMarker(markerPath, { now })).toMatchObject({
      status: 'unknown',
      reasonCode: 'MARKER_MISSING',
    });

    // Invalid JSON
    fs.writeFileSync(markerPath, '{bad json', 'utf8');
    expect(await readAndEvaluateBackupMarker(markerPath, { now })).toMatchObject({
      status: 'invalid',
      reasonCode: 'MARKER_INVALID',
    });

    // Oversized (>16 KiB)
    fs.writeFileSync(markerPath, JSON.stringify({ pad: 'x'.repeat(17_000) }), 'utf8');
    expect(await readAndEvaluateBackupMarker(markerPath, { now })).toMatchObject({
      status: 'invalid',
      reasonCode: 'MARKER_INVALID',
    });

    // Symlink (when OS allows)
    const targetFile = path.join(dir, 'real-marker.json');
    const linkPath = path.join(dir, 'link-marker.json');
    fs.writeFileSync(targetFile, JSON.stringify({
      schemaVersion: 1,
      lastAttemptStatus: 'SUCCESS',
      lastAttemptAt: now.toISOString(),
      lastHealthyBackupAt: now.toISOString(),
    }));
    let linked = false;
    try {
      fs.symlinkSync(targetFile, linkPath);
      linked = true;
    } catch {
      // unprivileged Windows environment
    }
    if (linked) {
      expect(await readAndEvaluateBackupMarker(linkPath, { now })).toMatchObject({
        status: 'invalid',
        reasonCode: 'MARKER_INVALID',
      });
    }

    // Future skew (+6m > 5m skew allowance)
    const futureIso = new Date(now.getTime() + 6 * 60_000).toISOString();
    expect(
      evaluateBackupStatus(
        {
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: futureIso,
          lastHealthyBackupAt: futureIso,
        },
        { now }
      )
    ).toMatchObject({ status: 'invalid', reasonCode: 'FUTURE_TIMESTAMP' });

    // Failed without prior healthy
    expect(
      evaluateBackupStatus(
        {
          schemaVersion: 1,
          lastAttemptStatus: 'FAILED',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: null,
          errorCode: 'PG_DUMP_FAILED',
        },
        { now }
      )
    ).toMatchObject({ status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', lastHealthyBackupAt: null });

    // Atomic SUCCESS -> FAILED preserves prior healthy timestamp while surfacing failed immediately
    const healthyIso = new Date(now.getTime() - 2 * 3600_000).toISOString();
    writeBackupStatusMarkerAtomic({
      markerPath,
      lastAttemptStatus: 'SUCCESS',
      lastAttemptAt: healthyIso,
      lastHealthyBackupAt: healthyIso,
      backupId: 'bkp-1',
      repository: 'r2',
    });
    expect(await readAndEvaluateBackupMarker(markerPath, { now })).toMatchObject({
      status: 'healthy',
      reasonCode: 'OK',
      backupId: 'bkp-1',
      lastHealthyBackupAt: healthyIso,
    });

    writeBackupStatusMarkerAtomic({
      markerPath,
      lastAttemptStatus: 'FAILED',
      lastAttemptAt: now.toISOString(),
      backupId: 'bkp-2',
      repository: 'r2',
      errorCode: 'DRAIN_TIMEOUT',
    });
    expect(await readAndEvaluateBackupMarker(markerPath, { now })).toMatchObject({
      status: 'failed',
      reasonCode: 'LAST_ATTEMPT_FAILED',
      lastHealthyBackupAt: healthyIso,
      errorCode: 'DRAIN_TIMEOUT',
    });

    // Exact 24h boundary is healthy; 24h + 1ms is stale
    const exact24hIso = new Date(now.getTime() - 24 * 3600_000).toISOString();
    expect(
      evaluateBackupStatus(
        { schemaVersion: 1, lastAttemptStatus: 'SUCCESS', lastAttemptAt: exact24hIso, lastHealthyBackupAt: exact24hIso },
        { now }
      )
    ).toMatchObject({ status: 'healthy', reasonCode: 'OK' });

    const over24hIso = new Date(now.getTime() - 24 * 3600_000 - 1000).toISOString();
    expect(
      evaluateBackupStatus(
        { schemaVersion: 1, lastAttemptStatus: 'SUCCESS', lastAttemptAt: over24hIso, lastHealthyBackupAt: over24hIso },
        { now }
      )
    ).toMatchObject({ status: 'stale', reasonCode: 'BACKUP_OVERDUE_24H' });

    // Recovery after failure
    writeBackupStatusMarkerAtomic({
      markerPath,
      lastAttemptStatus: 'SUCCESS',
      lastAttemptAt: now.toISOString(),
      lastHealthyBackupAt: now.toISOString(),
      backupId: 'bkp-3',
      repository: 'r2',
    });
    expect(await readAndEvaluateBackupMarker(markerPath, { now })).toMatchObject({
      status: 'healthy',
      reasonCode: 'OK',
      backupId: 'bkp-3',
    });
  });
});

describe('T19 unit: Encrypted key escrow bundle', () => {
  it('round-trips create/verify/extract and fails closed on wrong passphrase, tamper, and missing keyId', () => {
    const dir = makeTempDir('t19-escrow-');
    const outFile = path.join(dir, 'escrow.enc.json');
    const passphrase = 'owner-emergency-passphrase-2026';
    const k1 = crypto.randomBytes(32).toString('hex');
    const k2 = crypto.randomBytes(32).toString('hex');
    const authSecret = crypto.randomBytes(32).toString('hex');

    const bundle = encryptKeyEscrowBundle({
      passphrase,
      payload: {
        partyIdentityKeys: { 'k-old': k1, 'k-cur': k2 },
        betterAuthSecret: authSecret,
        partyIdempotencySecret: authSecret,
      },
    });
    writeEscrowBundleFile(outFile, bundle);

    // Ensure raw plaintext secrets never appear in serialized bundle
    const rawFile = fs.readFileSync(outFile, 'utf8');
    expect(rawFile).not.toContain(k1);
    expect(rawFile).not.toContain(k2);
    expect(rawFile).not.toContain(authSecret);

    const loaded = readEscrowBundleFile(outFile);
    const decrypted = decryptKeyEscrowBundle({
      bundle: loaded,
      passphrase,
      requiredKeyIds: ['k-old', 'k-cur'],
    });
    expect(decrypted.partyIdentityKeys).toEqual({ 'k-old': k1, 'k-cur': k2 });
    expect(decrypted.betterAuthSecret).toBe(authSecret);

    // Wrong passphrase fails closed
    expect(() =>
      decryptKeyEscrowBundle({ bundle: loaded, passphrase: 'wrong-passphrase-value' })
    ).toThrow(/ESCROW_DECRYPTION_FAILED/);

    // Tampered ciphertext fails closed
    const ctBuf = Buffer.from(loaded.ciphertextBase64, 'base64');
    ctBuf[0] ^= 0xff;
    expect(() =>
      decryptKeyEscrowBundle({
        bundle: { ...loaded, ciphertextBase64: ctBuf.toString('base64') },
        passphrase,
      })
    ).toThrow(/ESCROW_DECRYPTION_FAILED/);

    // Missing required keyId fails closed
    expect(() =>
      decryptKeyEscrowBundle({
        bundle: loaded,
        passphrase,
        requiredKeyIds: ['k-old', 'k-missing-key'],
      })
    ).toThrow(/ESCROW_MISSING_REQUIRED_KEY_IDS/);

    // Extreme scrypt KDF params fail closed before invoking crypto.scryptSync
    expect(() =>
      decryptKeyEscrowBundle({
        bundle: {
          ...(loaded as Record<string, unknown>),
          kdf: { ...((loaded as { kdf: Record<string, unknown> }).kdf), N: 1 << 22 },
        },
        passphrase,
      })
    ).toThrow(/INVALID_ESCROW_KDF/);
  });
});

describe('T19 unit: Restore destination isolation, R2 estimator & forward-safe migration pin', () => {
  it('rejects protected DB names, identical source/target DBs, empty URLs, and overlapping storage roots', () => {
    for (const dbName of ['lawoffice_dev', 'lawoffice_prod', 'lawoffice_diwan_preview', 'postgres']) {
      expect(() =>
        assertSafeRestoreDestination({
          targetDbUrl: `postgresql://u:p@127.0.0.1:5432/${dbName}`,
          targetStorageRoot: path.join(os.tmpdir(), 't19-isolated-dst'),
        })
      ).toThrow(/UNSAFE_RESTORE_DESTINATION/);
    }
    expect(() =>
      assertSafeRestoreDestination({
        targetDbUrl: 'postgresql://u:p@localhost:5544/lawoffice_restore_tmp',
        sourceDbUrl: 'postgresql://u:p@127.0.0.1:5544/lawoffice_restore_tmp',
        targetStorageRoot: path.join(os.tmpdir(), 't19-dst-a'),
      })
    ).toThrow(/matches sourceDbUrl/);
    expect(() =>
      assertSafeRestoreDestination({
        targetDbUrl: '',
        targetStorageRoot: path.join(os.tmpdir(), 't19-dst-a'),
      })
    ).toThrow(/INVALID_DATABASE_URL/);

    const base = makeTempDir('t19-overlap-');
    expect(() =>
      assertSafeRestoreDestination({
        targetDbUrl: 'postgresql://u:p@127.0.0.1:5544/lawoffice_restore_tmp',
        targetStorageRoot: path.join(base, 'sub'),
        sourceStorageRoot: base,
      })
    ).toThrow(/overlaps/);

    // manifest.dump.file traversal rejected
    expect(() =>
      validateManifestObject({
        schemaVersion: 1,
        backupId: 'bkp-dump-trav',
        appReleaseVersion: TEST_APP_RELEASE_VERSION,
        gitRevision: TEST_GIT_REVISION,
        requiredKeyIds: [],
        dump: { file: '../escape.dump', sizeBytes: 10, sha256: 'a'.repeat(64) },
        files: [],
      })
    ).toThrow(/traversal/i);

    // Forbidden secret CLI flags fail closed
    expect(() => assertNoSecretCliFlags({ 'restic-password': 'abc' }, ['restic-password'])).toThrow(
      /FORBIDDEN_SECRET_CLI_FLAG/
    );
    expect(() => assertNoSecretCliFlags({ 'database-url': 'postgres://x' }, ['database-url'])).toThrow(
      /FORBIDDEN_SECRET_CLI_FLAG/
    );
  });

  it('estimates R2 10 GB free-tier threshold accurately', () => {
    const small = estimateR2StorageProjection({ currentBytes: 100 * 1024 * 1024, monthlyGrowthBytes: 20 * 1024 * 1024 });
    expect(small.freeTierThresholdBytes).toBe(R2_FREE_TIER_BYTES);
    expect(small.overFreeTierNow).toBe(false);
    expect(small.overFreeTier12m).toBe(false);
    expect(small.estimatedMonthlyUsdAt12m).toBe(0);

    const large = estimateR2StorageProjection({ currentBytes: 9 * 1024 * 1024 * 1024, monthlyGrowthBytes: 500 * 1024 * 1024 });
    expect(large.overFreeTierNow).toBe(true);
    expect(large.overFreeTier12m).toBe(true);
    expect(large.estimatedMonthlyUsdAt12m).toBeGreaterThan(0);
  });

  it('pins all three T19 forward-safe migrations while preserving default T18 strict compatibility checks', () => {
    const t19Pin1 = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261221000000_t19_backup_runs_and_gate'];
    const t19Pin2 = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261221010000_t19_restore_drill_evidence'];
    const t19Pin3 = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261222000000_t19_restore_stage_metrics'];
    expect(t19Pin1).toBeTruthy();
    expect(t19Pin2).toBeTruthy();
    expect(t19Pin3).toBeTruthy();
    const sqlText1 = fs.readFileSync(path.resolve(process.cwd(), t19Pin1.path), 'utf8');
    const sqlText2 = fs.readFileSync(path.resolve(process.cwd(), t19Pin2.path), 'utf8');
    const sqlText3 = fs.readFileSync(path.resolve(process.cwd(), t19Pin3.path), 'utf8');
    expect(verifyAdditiveForwardSafeSql(sqlText1, t19Pin1).ok).toBe(true);
    expect(verifyAdditiveForwardSafeSql(sqlText2, t19Pin2).ok).toBe(true);
    expect(verifyAdditiveForwardSafeSql(sqlText3, t19Pin3).ok).toBe(true);

    // Negative SQL controls
    expect(() => verifyAdditiveForwardSafeSql('DROP TABLE "party";', t19Pin1)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('TRUNCATE TABLE "backup_run";', t19Pin1)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('ALTER TABLE "party" ADD COLUMN "x" TEXT;', t19Pin1)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('CREATE TABLE "rogue" ("id" TEXT);', t19Pin2)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('CREATE TABLE "rogue" ("id" TEXT);', t19Pin3)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);

    // Verify default verifyMigrationCompatibility still rejects T19 migrations without opt-in
    const targetDir = path.join(makeTempDir('t19-baseline-'), 'rel-a');
    const baselineInfo = resolveAndMaterializeBaseline({ repoRoot: process.cwd(), targetDir });
    expect(baselineInfo.gitRevision).toBe(REVIEWED_BASELINE_PINS['t18-r1-6aa090e'].gitRevision);
    const allApplied = [
      ...baselineInfo.migrations.map((m: { name: string; sha256: string }) => ({ name: m.name, checksum: m.sha256 })),
      { name: t19Pin1.name, checksum: t19Pin1.sha256 },
      { name: t19Pin2.name, checksum: t19Pin2.sha256 },
      { name: t19Pin3.name, checksum: t19Pin3.sha256 },
    ];

    expect(() =>
      verifyMigrationCompatibility({ baselineInfo, appliedMigrations: allApplied })
    ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

    // With explicit allowlist, all three T19 migrations pass with allMatched: false & forwardSafeAppliedCount: 3
    const ok = verifyMigrationCompatibility({
      baselineInfo,
      appliedMigrations: allApplied,
      allowedForwardSafeMigrations: REVIEWED_FORWARD_SAFE_MIGRATIONS,
      repoRoot: process.cwd(),
    });
    expect(ok).toEqual({
      ok: true,
      checkedCount: 53,
      baselineMigrationCount: 50,
      forwardSafeAppliedCount: 3,
      allMatched: false,
    });

    // Passkey migration (50 + 4 = 54) is pinned with exact hash/blob and narrow same-migration FK support
    const passkeyPin = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261227000000_add_passkey'];
    expect(passkeyPin).toBeTruthy();
    expect(passkeyPin.sha256).toBe('6a207a36cfb95932e94b4f3eb580a981dadf66b954dc93388729144e779d9cce');
    expect(passkeyPin.gitBlobSha).toBe('de08a330419cb01a62b45414247554b64e1217dd');
    const passkeySql = fs.readFileSync(path.resolve(process.cwd(), passkeyPin.path), 'utf8');
    expect(verifyAdditiveForwardSafeSql(passkeySql, passkeyPin).ok).toBe(true);

    // Negative SQL controls for narrow ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY allowance
    expect(() =>
      verifyAdditiveForwardSafeSql('ALTER TABLE "party" ADD COLUMN "x" TEXT;', passkeyPin)
    ).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() =>
      verifyAdditiveForwardSafeSql(
        'CREATE TABLE "passkey" ("id" TEXT NOT NULL); ALTER TABLE "passkey" ADD CONSTRAINT "passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;',
        passkeyPin
      )
    ).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() =>
      verifyAdditiveForwardSafeSql(
        'CREATE TABLE "passkey" ("id" TEXT NOT NULL); ALTER TABLE "passkey" ADD CONSTRAINT "passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL;',
        passkeyPin
      )
    ).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() =>
      verifyAdditiveForwardSafeSql(
        'ALTER TABLE "passkey" ADD CONSTRAINT "passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;',
        passkeyPin
      )
    ).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() =>
      verifyAdditiveForwardSafeSql(
        'CREATE TABLE "passkey" ("id" TEXT NOT NULL); ALTER TABLE "passkey" ADD COLUMN "extra" TEXT;',
        passkeyPin
      )
    ).toThrow(/FORWARD_SAFE_SQL_REJECTED/);

    const allApplied54 = [
      ...allApplied,
      { name: passkeyPin.name, checksum: passkeyPin.sha256 },
    ];
    expect(() =>
      verifyMigrationCompatibility({ baselineInfo, appliedMigrations: allApplied54 })
    ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

    const ok54 = verifyMigrationCompatibility({
      baselineInfo,
      appliedMigrations: allApplied54,
      allowedForwardSafeMigrations: REVIEWED_FORWARD_SAFE_MIGRATIONS,
      repoRoot: process.cwd(),
    });
    expect(ok54).toEqual({
      ok: true,
      checkedCount: 54,
      baselineMigrationCount: 50,
      forwardSafeAppliedCount: 4,
      allMatched: false,
    });

    // Remembered-browser migration (50 + 5 = 55) is pinned with exact hash/blob and same-migration FKs
    const rbPin = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261229000000_add_remembered_browser'];
    expect(rbPin).toBeTruthy();
    expect(rbPin.sha256).toBe('73cd468db545752cf4055eeadce1055141bba04791e6aebd6c06b7b5a9769136');
    expect(rbPin.gitBlobSha).toBe('ed86d7e4ea601e16b806287ec272e41b0bbdf1b4');
    const rbSql = fs.readFileSync(path.resolve(process.cwd(), rbPin.path), 'utf8');
    expect(verifyAdditiveForwardSafeSql(rbSql, rbPin).ok).toBe(true);

    const allApplied55 = [
      ...allApplied54,
      { name: rbPin.name, checksum: rbPin.sha256 },
    ];
    expect(() =>
      verifyMigrationCompatibility({ baselineInfo, appliedMigrations: allApplied55 })
    ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

    const ok55 = verifyMigrationCompatibility({
      baselineInfo,
      appliedMigrations: allApplied55,
      allowedForwardSafeMigrations: REVIEWED_FORWARD_SAFE_MIGRATIONS,
      repoRoot: process.cwd(),
    });
    expect(ok55).toEqual({
      ok: true,
      checkedCount: 55,
      baselineMigrationCount: 50,
      forwardSafeAppliedCount: 5,
      allMatched: false,
    });
  }, 60_000);
});

describe('T19 unit: F04 recovery timing math, F05 backup-set identity & F08 drill report schema', () => {
  it('F04: computes RPO/RTO accurately with strict millisecond boundaries, hostReadyAt semantics, and timestamp validation', () => {
    const t0 = new Date('2026-12-20T00:00:00.000Z');

    // 10-minute delayed hostReadyAt -> rto >= 600s, scriptDuration kept separate
    const delayed = computeRecoveryTimings({
      snapshotConsistentAt: t0.toISOString(),
      incidentAt: new Date(t0.getTime() + 30 * 60_000).toISOString(),
      hostReadyAt: new Date(t0.getTime() + 35 * 60_000).toISOString(),
      restoreStartedAt: new Date(t0.getTime() + 45 * 60_000).toISOString(),
      recoveryCompletedAt: new Date(t0.getTime() + 46 * 60_000).toISOString(),
      requireMeasuredTimings: true,
    });
    expect(delayed.rtoDurationSeconds).toBe(660);
    expect(delayed.rtoDurationSeconds).toBeGreaterThanOrEqual(600);
    expect(delayed.scriptDurationSeconds).toBe(60);
    expect(delayed.rpoTargetMet).toBe(true);
    expect(delayed.rtoTargetMet).toBe(true);

    // Exact 24h boundary -> true; 24h + 1ms -> false (never rounded down to pass)
    const exact24h = computeRecoveryTimings({
      snapshotConsistentAt: t0.toISOString(),
      incidentAt: new Date(t0.getTime() + 86_400_000).toISOString(),
      hostReadyAt: new Date(t0.getTime() + 86_400_000).toISOString(),
      restoreStartedAt: new Date(t0.getTime() + 86_400_000).toISOString(),
      recoveryCompletedAt: new Date(t0.getTime() + 86_400_000 + 14_400_000).toISOString(),
      requireMeasuredTimings: true,
    });
    expect(exact24h.rpoGapMs).toBe(86_400_000);
    expect(exact24h.rpoGapSeconds).toBe(86_400);
    expect(exact24h.rpoTargetMet).toBe(true);
    expect(exact24h.rtoDurationMs).toBe(14_400_000);
    expect(exact24h.rtoDurationSeconds).toBe(14_400);
    expect(exact24h.rtoTargetMet).toBe(true);

    const over1ms = computeRecoveryTimings({
      snapshotConsistentAt: t0.toISOString(),
      incidentAt: new Date(t0.getTime() + 86_400_001).toISOString(),
      hostReadyAt: new Date(t0.getTime() + 86_400_001).toISOString(),
      restoreStartedAt: new Date(t0.getTime() + 86_400_001).toISOString(),
      recoveryCompletedAt: new Date(t0.getTime() + 86_400_001 + 14_400_001).toISOString(),
      requireMeasuredTimings: true,
    });
    expect(over1ms.rpoGapMs).toBe(86_400_001);
    expect(over1ms.rpoGapSeconds).toBe(86_401);
    expect(over1ms.rpoTargetMet).toBe(false);
    expect(over1ms.rtoDurationMs).toBe(14_400_001);
    expect(over1ms.rtoDurationSeconds).toBe(14_401);
    expect(over1ms.rtoTargetMet).toBe(false);

    // Missing required timestamps
    expect(() =>
      computeRecoveryTimings({
        snapshotConsistentAt: t0.toISOString(),
        incidentAt: null,
        hostReadyAt: t0.toISOString(),
        restoreStartedAt: t0.toISOString(),
        recoveryCompletedAt: t0.toISOString(),
        requireMeasuredTimings: true,
      })
    ).toThrow(/MISSING_RECOVERY_TIMESTAMP/);

    // Invalid string & non-Z calendar rollover
    expect(() =>
      computeRecoveryTimings({ snapshotConsistentAt: 'not-a-date' })
    ).toThrow(/INVALID_RECOVERY_TIMESTAMP/);
    expect(() =>
      computeRecoveryTimings({ snapshotConsistentAt: '2026-02-30T10:00:00+02:00' })
    ).toThrow(/INVALID_RECOVERY_TIMESTAMP/);

    // Reversed timestamps
    expect(() =>
      computeRecoveryTimings({
        snapshotConsistentAt: '2026-12-21T12:00:00.000Z',
        incidentAt: '2026-12-21T11:59:59.000Z',
      })
    ).toThrow(/REVERSED_RECOVERY_TIMESTAMP/);
    expect(() =>
      computeRecoveryTimings({
        hostReadyAt: '2026-12-21T12:10:00.000Z',
        restoreStartedAt: '2026-12-21T12:09:59.000Z',
      })
    ).toThrow(/REVERSED_RECOVERY_TIMESTAMP/);
    expect(() =>
      computeRecoveryTimings({
        restoreStartedAt: '2026-12-21T12:10:00.000Z',
        recoveryCompletedAt: '2026-12-21T12:09:59.000Z',
      })
    ).toThrow(/REVERSED_RECOVERY_TIMESTAMP/);
  });

  it('F05: resolves stable backup-set identities and rejects unsafe identifiers', () => {
    const prevOffice = process.env.BACKUP_OFFICE_ID;
    const prevEnv = process.env.BACKUP_ENV;
    const prevSet = process.env.BACKUP_SET_NAME;
    const prevSetId = process.env.BACKUP_SET_ID;
    const prevHost = process.env.BACKUP_HOST_ID;
    try {
      delete process.env.BACKUP_OFFICE_ID;
      delete process.env.BACKUP_ENV;
      delete process.env.BACKUP_SET_NAME;
      delete process.env.BACKUP_SET_ID;
      delete process.env.BACKUP_HOST_ID;

      expect(resolveBackupSetIdentity()).toEqual({
        officeId: 'lawoffice-default',
        environment: 'prod',
        setName: 'primary',
        hostId: 'lawoffice-default-prod',
        backupSetId: 'lawoffice-default:prod:primary',
        backupSetTag: 'backup-set:lawoffice-default:prod:primary',
      });

      expect(
        resolveBackupSetIdentity({
          officeId: 'cairo',
          environment: 'staging',
          setName: 'daily-1',
          hostId: 'host-cairo-01',
        })
      ).toEqual({
        officeId: 'cairo',
        environment: 'staging',
        setName: 'daily-1',
        hostId: 'host-cairo-01',
        backupSetId: 'cairo:staging:daily-1',
        backupSetTag: 'backup-set:cairo:staging:daily-1',
      });

      process.env.BACKUP_SET_ID = 'firm-a:prod:archive';
      process.env.BACKUP_HOST_ID = 'srv-firm-a';
      expect(resolveBackupSetIdentity()).toEqual({
        officeId: 'firm-a',
        environment: 'prod',
        setName: 'archive',
        hostId: 'srv-firm-a',
        backupSetId: 'firm-a:prod:archive',
        backupSetTag: 'backup-set:firm-a:prod:archive',
      });

      // Invalid components rejected
      expect(() => resolveBackupSetIdentity({ officeId: 'bad:colon' })).toThrow(/INVALID_BACKUP_OFFICE_ID/);
      expect(() => resolveBackupSetIdentity({ environment: '../prod' })).toThrow(/INVALID_BACKUP_ENV/);
      expect(() => resolveBackupSetIdentity({ setName: 'has space' })).toThrow(/INVALID_BACKUP_SET_NAME/);
      expect(() => resolveBackupSetIdentity({ hostId: 'h'.repeat(65) })).toThrow(/INVALID_BACKUP_HOST_ID/);
      expect(() => resolveBackupSetIdentity({ backupSetId: 'only:two' })).toThrow(/INVALID_BACKUP_SET_ID/);
    } finally {
      if (prevOffice === undefined) delete process.env.BACKUP_OFFICE_ID;
      else process.env.BACKUP_OFFICE_ID = prevOffice;
      if (prevEnv === undefined) delete process.env.BACKUP_ENV;
      else process.env.BACKUP_ENV = prevEnv;
      if (prevSet === undefined) delete process.env.BACKUP_SET_NAME;
      else process.env.BACKUP_SET_NAME = prevSet;
      if (prevSetId === undefined) delete process.env.BACKUP_SET_ID;
      else process.env.BACKUP_SET_ID = prevSetId;
      if (prevHost === undefined) delete process.env.BACKUP_HOST_ID;
      else process.env.BACKUP_HOST_ID = prevHost;
    }
  });

  it('F08: validates strict redacted restore drill reports and rejects PII, inconsistencies, and invalid states', () => {
    const validVerified = {
      drillId: 'drill-20261221T120000Z-abc123',
      backupId: 'bkp-20261221T110000Z-xyz789',
      resticSnapshotId: 'snap1234567890',
      status: 'VERIFIED' as const,
      snapshotConsistentAt: '2026-12-21T11:00:00.000Z',
      incidentAt: '2026-12-21T11:30:00.000Z',
      hostReadyAt: '2026-12-21T11:35:00.000Z',
      restoreStartedAt: '2026-12-21T11:45:00.000Z',
      recoveryCompletedAt: '2026-12-21T11:50:00.000Z',
      verifiedAt: '2026-12-21T11:50:05.000Z',
      rpoGapSeconds: 1800,
      rtoDurationSeconds: 900,
      // Stage 1 scriptDurationSeconds (< total recoveryCompletedAt - restoreStartedAt = 300s) MUST pass
      scriptDurationSeconds: 120,
      rpoTargetMet: true,
      rtoTargetMet: true,
      manifestFileCount: 2,
      verifiedFileCount: 2,
      identitiesVerifiedCount: 2,
      oldSessionsRevoked: true,
      jobsBlockedVerified: true,
      appLoginVerified: true,
      recoveryCodeVerified: true,
      oldSessionRejectedVerified: true,
      pdfAndFinanceVerified: true,
      sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL' as const,
      errorCode: null,
    };
    expect(reportRestoreDrillSchema.safeParse(validVerified).success).toBe(true);

    // Pre-schema FAILED report with backupId: 'unavailable'
    expect(
      reportRestoreDrillSchema.safeParse({
        drillId: 'drill-fail-20261221',
        backupId: 'unavailable',
        resticSnapshotId: null,
        status: 'FAILED',
        restoreStartedAt: '2026-12-21T12:00:00.000Z',
        manifestFileCount: 0,
        verifiedFileCount: 0,
        identitiesVerifiedCount: 0,
        oldSessionsRevoked: false,
        jobsBlockedVerified: false,
        appLoginVerified: false,
        recoveryCodeVerified: false,
        oldSessionRejectedVerified: false,
        pdfAndFinanceVerified: false,
        errorCode: 'PG_DUMP_FAILED',
      }).success
    ).toBe(true);

    // Extra / PII field rejected (.strict())
    expect(
      reportRestoreDrillSchema.safeParse({ ...validVerified, clientName: 'محمد أحمد' }).success
    ).toBe(false);

    // Any false proof boolean on VERIFIED rejected
    expect(
      reportRestoreDrillSchema.safeParse({ ...validVerified, appLoginVerified: false }).success
    ).toBe(false);
    expect(
      reportRestoreDrillSchema.safeParse({ ...validVerified, pdfAndFinanceVerified: false }).success
    ).toBe(false);

    // Mismatched file counts rejected
    expect(
      reportRestoreDrillSchema.safeParse({ ...validVerified, verifiedFileCount: 1 }).success
    ).toBe(false);

    // rpoTargetMet mismatch rejected
    expect(
      reportRestoreDrillSchema.safeParse({ ...validVerified, rpoTargetMet: false }).success
    ).toBe(false);

    // errorCode present on VERIFIED rejected
    expect(
      reportRestoreDrillSchema.safeParse({ ...validVerified, errorCode: 'SOME_ERR' }).success
    ).toBe(false);

    // verifiedAt < recoveryCompletedAt rejected
    expect(
      reportRestoreDrillSchema.safeParse({
        ...validVerified,
        verifiedAt: '2026-12-21T11:49:00.000Z',
      }).success
    ).toBe(false);

    // Missing errorCode on FAILED rejected
    expect(
      reportRestoreDrillSchema.safeParse({
        ...validVerified,
        status: 'FAILED',
        verifiedAt: null,
        errorCode: null,
      }).success
    ).toBe(false);

    // Non-closed errorCode (spaces/lowercase/secrets) rejected
    expect(
      reportRestoreDrillSchema.safeParse({
        ...validVerified,
        status: 'FAILED',
        verifiedAt: null,
        errorCode: 'raw secret leak',
      }).success
    ).toBe(false);
  });
});

describe('T19 Round 2 unit: B identity/restore-mode/compose, C sender, D release identity, E Stage 1 duration', () => {
  function withBackupEnv(overrides: Record<string, string | undefined>, fn: () => void) {
    const keys = [
      'BACKUP_OFFICE_ID',
      'BACKUP_ENV',
      'BACKUP_SET_NAME',
      'BACKUP_SET_ID',
      'BACKUP_HOST_ID',
      'APP_RELEASE_VERSION',
      'GIT_REVISION',
    ];
    const prev: Record<string, string | undefined> = {};
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fn();
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  }

  it('B: enforces backup-set identity precedence, conflicts, whitespace handling, and default hostId without double prefix', () => {
    withBackupEnv({}, () => {
      // Custom components without lawoffice- prefix add lawoffice- prefix to default hostId
      expect(
        resolveBackupSetIdentity({ officeId: 'cairo', environment: 'staging', setName: 'daily-1' })
      ).toEqual({
        officeId: 'cairo',
        environment: 'staging',
        setName: 'daily-1',
        hostId: 'lawoffice-cairo-staging',
        backupSetId: 'cairo:staging:daily-1',
        backupSetTag: 'backup-set:cairo:staging:daily-1',
      });

      // Explicit backupSetId agrees with matching trimmed components
      expect(
        resolveBackupSetIdentity({
          backupSetId: 'firm-a:prod:archive',
          officeId: ' firm-a ',
          environment: 'prod',
          setName: 'archive',
        })
      ).toMatchObject({
        officeId: 'firm-a',
        environment: 'prod',
        setName: 'archive',
        backupSetId: 'firm-a:prod:archive',
        hostId: 'lawoffice-firm-a-prod',
      });

      // Conflicting explicit args throw CONFLICTING_BACKUP_SET_IDENTITY
      expect(() =>
        resolveBackupSetIdentity({ backupSetId: 'firm-a:prod:archive', officeId: 'firm-b' })
      ).toThrow(/CONFLICTING_BACKUP_SET_IDENTITY/);
      expect(() =>
        resolveBackupSetIdentity({ backupSetId: 'firm-a:prod:archive', environment: 'staging' })
      ).toThrow(/CONFLICTING_BACKUP_SET_IDENTITY/);
      expect(() =>
        resolveBackupSetIdentity({ backupSetId: 'firm-a:prod:archive', setName: 'daily' })
      ).toThrow(/CONFLICTING_BACKUP_SET_IDENTITY/);

      // Whitespace-only explicit args throw INVALID_BACKUP_*
      expect(() => resolveBackupSetIdentity({ backupSetId: '   ' })).toThrow(/INVALID_BACKUP_SET_ID/);
      expect(() => resolveBackupSetIdentity({ officeId: '   ' })).toThrow(/INVALID_BACKUP_OFFICE_ID/);
      expect(() => resolveBackupSetIdentity({ environment: '   ' })).toThrow(/INVALID_BACKUP_ENV/);
      expect(() => resolveBackupSetIdentity({ setName: '   ' })).toThrow(/INVALID_BACKUP_SET_NAME/);
      expect(() => resolveBackupSetIdentity({ hostId: '   ' })).toThrow(/INVALID_BACKUP_HOST_ID/);
    });

    // Conflicting env vars (BACKUP_SET_ID + BACKUP_OFFICE_ID / BACKUP_ENV / BACKUP_SET_NAME) throw
    withBackupEnv({ BACKUP_SET_ID: 'firm-a:prod:archive', BACKUP_OFFICE_ID: 'firm-b' }, () => {
      expect(() => resolveBackupSetIdentity()).toThrow(/CONFLICTING_BACKUP_SET_IDENTITY/);
    });
    withBackupEnv({ BACKUP_SET_ID: 'firm-a:prod:archive', BACKUP_ENV: 'staging' }, () => {
      expect(() => resolveBackupSetIdentity()).toThrow(/CONFLICTING_BACKUP_SET_IDENTITY/);
    });
    withBackupEnv({ BACKUP_SET_ID: 'firm-a:prod:archive', BACKUP_SET_NAME: 'secondary' }, () => {
      expect(() => resolveBackupSetIdentity()).toThrow(/CONFLICTING_BACKUP_SET_IDENTITY/);
    });

    // Matching env vars succeed
    withBackupEnv({ BACKUP_SET_ID: 'firm-a:prod:archive', BACKUP_OFFICE_ID: 'firm-a' }, () => {
      expect(resolveBackupSetIdentity().backupSetId).toBe('firm-a:prod:archive');
    });

    // Whitespace-only env vars fall back to defaults cleanly
    withBackupEnv(
      {
        BACKUP_OFFICE_ID: '   ',
        BACKUP_ENV: '  ',
        BACKUP_SET_NAME: '   ',
        BACKUP_SET_ID: '   ',
        BACKUP_HOST_ID: '   ',
      },
      () => {
        expect(resolveBackupSetIdentity()).toEqual({
          officeId: 'lawoffice-default',
          environment: 'prod',
          setName: 'primary',
          hostId: 'lawoffice-default-prod',
          backupSetId: 'lawoffice-default:prod:primary',
          backupSetTag: 'backup-set:lawoffice-default:prod:primary',
        });
      }
    );
  });

  it('B: differentiates fail-closed isRestoreModeValue from strict isRestoreModeExplicitlyEnabled', () => {
    for (const val of ['1', 'true', 'TRUE', 'yes', 'YES', 'typo']) {
      expect(isRestoreModeValue(val)).toBe(true);
    }
    for (const val of ['', '   ', 'false', 'FALSE', '0', 'no', 'NO', 'off', 'OFF', undefined, null]) {
      expect(isRestoreModeValue(val)).toBe(false);
    }
    expect(isRestoreModeValue(true)).toBe(true);
    expect(isRestoreModeValue(false)).toBe(false);

    for (const val of ['1', 'true', 'TRUE', 'yes', 'YES', true]) {
      expect(isRestoreModeExplicitlyEnabled(val)).toBe(true);
    }
    for (const val of ['', '   ', 'false', '0', 'no', 'off', 'typo', false, undefined, null]) {
      expect(isRestoreModeExplicitlyEnabled(val)).toBe(false);
    }
  });

  it('B: verifies ops/docker-compose.backup.yml wires RESTORE_MODE, BACKUP_*, RETENTION_DRY_RUN, KEEP_*, and distinct R2_* credentials', () => {
    const composePath = path.resolve(process.cwd(), 'ops/docker-compose.backup.yml');
    const compose = fs.readFileSync(composePath, 'utf8');

    // Separate R2 credentials for write, read, and prune
    expect(compose).toContain('R2_WRITE_ACCESS_KEY_ID');
    expect(compose).toContain('R2_WRITE_SECRET_ACCESS_KEY');
    expect(compose).toContain('R2_READ_ACCESS_KEY_ID');
    expect(compose).toContain('R2_READ_SECRET_ACCESS_KEY');
    expect(compose).toContain('R2_PRUNE_ACCESS_KEY_ID');
    expect(compose).toContain('R2_PRUNE_SECRET_ACCESS_KEY');

    // Retention & unified RESTORE_MODE wiring across maintenance services (no env_file or app secrets copied)
    const prodCompose = fs.readFileSync(path.resolve(process.cwd(), 'ops/docker-compose.prod.yml'), 'utf8');
    const entrypointSh = fs.readFileSync(path.resolve(process.cwd(), 'ops/docker/entrypoint.sh'), 'utf8');
    const guardSh = fs.readFileSync(path.resolve(process.cwd(), 'ops/docker/restore-mode-guard.sh'), 'utf8');
    expect(prodCompose).toContain('LAWOFFICE_SHELL_RESTORE_MODE: ${RESTORE_MODE-__UNSET__}');
    expect(prodCompose).toContain('LAWOFFICE_RESTORE_MODE_FILE: /run/lawoffice/restore-mode.env');
    expect(prodCompose).toContain(
      '${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}:/run/lawoffice/restore-mode.env:ro'
    );

    // R5-02: Both app and worker in prod compose MUST declare secondary mode file and mount raw LAWOFFICE_ENV_FILE (never falling back to HOST_FILE)
    const extractServiceBlock = (yaml: string, serviceName: string): string => {
      const startRe = new RegExp(`^  ${serviceName}:\\r?\\n`, 'm');
      const m = startRe.exec(yaml);
      if (!m) throw new Error(`Service block "${serviceName}" not found`);
      const rest = yaml.slice(m.index + m[0].length);
      const nextService = rest.search(/^  [a-z][a-z0-9_-]*:\r?\n/m);
      return nextService === -1 ? rest : rest.slice(0, nextService);
    };
    for (const role of ['app', 'worker'] as const) {
      const block = extractServiceBlock(prodCompose, role);
      expect(block, `${role} LAWOFFICE_RESTORE_MODE_FILE`).toContain(
        'LAWOFFICE_RESTORE_MODE_FILE: /run/lawoffice/restore-mode.env'
      );
      expect(block, `${role} LAWOFFICE_RESTORE_MODE_SECONDARY_FILE`).toContain(
        'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: /run/lawoffice/env-restore-mode.env'
      );
      expect(block, `${role} secondary mount`).toContain(
        '${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}:/run/lawoffice/env-restore-mode.env:ro'
      );
      expect(block, `${role} secondary mount must not fall back to HOST_FILE`).not.toContain(
        '${LAWOFFICE_ENV_FILE:-${LAWOFFICE_RESTORE_MODE_HOST_FILE:-/etc/lawoffice/prod.env}}:/run/lawoffice/env-restore-mode.env:ro'
      );
    }
    expect(entrypointSh).toContain('${LAWOFFICE_RESTORE_MODE_SECONDARY_FILE+set}');

    // R6-01: Merged maintenance services in backup.yml MUST match app/worker secondary mount
    // (${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}) with NO fallback to LAWOFFICE_RESTORE_MODE_HOST_FILE.
    for (const role of ['pg-tools', 'restic-backup', 'restic-prune'] as const) {
      const block = extractServiceBlock(compose, role);
      expect(block, `${role} LAWOFFICE_RESTORE_MODE_FILE`).toContain(
        'LAWOFFICE_RESTORE_MODE_FILE: /run/lawoffice/restore-mode.env'
      );
      expect(block, `${role} LAWOFFICE_RESTORE_MODE_SECONDARY_FILE`).toContain(
        'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: /run/lawoffice/env-restore-mode.env'
      );
      expect(block, `${role} primary mount`).toContain(
        '${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}:/run/lawoffice/restore-mode.env:ro'
      );
      expect(block, `${role} secondary mount`).toContain(
        '${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}:/run/lawoffice/env-restore-mode.env:ro'
      );
      expect(block, `${role} secondary mount must not fall back to HOST_FILE`).not.toContain(
        '${LAWOFFICE_ENV_FILE:-${LAWOFFICE_RESTORE_MODE_HOST_FILE:-/etc/lawoffice/prod.env}}:/run/lawoffice/env-restore-mode.env:ro'
      );
    }
    expect(compose).toContain('LAWOFFICE_SHELL_RESTORE_MODE: ${RESTORE_MODE-__UNSET__}');
    expect(compose).toContain('RETENTION_DRY_RUN: ${RETENTION_DRY_RUN-__UNSET__}');
    expect(compose).not.toContain(
      '${LAWOFFICE_ENV_FILE:-${LAWOFFICE_RESTORE_MODE_HOST_FILE:-/etc/lawoffice/prod.env}}:/run/lawoffice/env-restore-mode.env:ro'
    );
    expect(compose).toContain('./docker/restore-mode-guard.sh:/run/lawoffice/restore-mode-guard.sh:ro');
    expect(compose).not.toMatch(/^\s+env_file:/m);
    expect(compose).not.toContain('BETTER_AUTH_SECRET');
    expect(compose).not.toContain('PARTY_IDENTITY_ENCRYPTION_KEY');

    // R6-01: Explicit standalone overlay MUST exist, bind dedicated mode file at both targets, and never reference prod.env or app secrets
    const standalonePath = path.resolve(process.cwd(), 'ops/docker-compose.backup.standalone.yml');
    expect(fs.existsSync(standalonePath), 'ops/docker-compose.backup.standalone.yml must exist').toBe(true);
    const standaloneCompose = fs.readFileSync(standalonePath, 'utf8');
    expect(standaloneCompose).toContain('lawoffice_internal:');
    expect(standaloneCompose).toContain('lawoffice_egress:');
    expect(standaloneCompose).toContain('postgres_password:');
    expect(standaloneCompose).toContain('restic_password:');
    const standaloneNoComments = standaloneCompose
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(standaloneNoComments).not.toContain('prod.env');
    expect(standaloneNoComments).not.toMatch(/^\s+env_file:/m);
    expect(standaloneNoComments).not.toContain('BETTER_AUTH_SECRET');
    expect(standaloneNoComments).not.toContain('PARTY_IDENTITY_ENCRYPTION_KEY');
    for (const role of ['pg-tools', 'restic-backup', 'restic-prune'] as const) {
      const sBlock = extractServiceBlock(standaloneCompose, role);
      expect(sBlock, `standalone ${role} primary mount`).toMatch(
        /\$\{LAWOFFICE_RESTORE_MODE_HOST_FILE:\?[^}]+\}:\/run\/lawoffice\/restore-mode\.env:ro/
      );
      expect(sBlock, `standalone ${role} secondary mount`).toMatch(
        /\$\{LAWOFFICE_RESTORE_MODE_HOST_FILE:\?[^}]+\}:\/run\/lawoffice\/env-restore-mode\.env:ro/
      );
    }

    // R6-01: Verify both operator runbooks align with the five-service default and explicit standalone overlay
    const backupRunbook = fs.readFileSync(path.resolve(process.cwd(), 'ops/runbooks/backup-and-recovery.md'), 'utf8');
    const deployRunbook = fs.readFileSync(path.resolve(process.cwd(), 'ops/runbooks/deployment-and-access.md'), 'utf8');
    expect(backupRunbook).not.toContain(
      '${LAWOFFICE_ENV_FILE:-${LAWOFFICE_RESTORE_MODE_HOST_FILE:-/etc/lawoffice/prod.env}}'
    );
    expect(backupRunbook).toContain('ops/docker-compose.backup.standalone.yml');
    expect(backupRunbook).toContain('unset or explicitly empty');
    expect(deployRunbook).toContain('ops/docker-compose.backup.standalone.yml');
    expect(deployRunbook).toContain('all five merged services');
    expect(guardSh).toContain('RESTORE_MODE_CONFLICT');
    expect(guardSh).toContain('UNREADABLE_RESTORE_MODE_FILE');
    expect(guardSh).toContain('CONTRADICTORY_RESTORE_MODE');
    expect(guardSh).toContain('INVALID_RESTORE_MODE');
    expect(compose).toContain('INVALID_RETENTION_DRY_RUN');
    expect(compose).toContain('KEEP_DAILY: ${KEEP_DAILY:-14}');
    expect(compose).toContain('KEEP_WEEKLY: ${KEEP_WEEKLY:-8}');
    expect(compose).toContain('KEEP_MONTHLY: ${KEEP_MONTHLY:-12}');
    expect(compose).toContain('BACKUP_OFFICE_ID: ${BACKUP_OFFICE_ID:-}');
    expect(compose).toContain('BACKUP_ENV: ${BACKUP_ENV:-}');
    expect(compose).toContain('BACKUP_SET_NAME: ${BACKUP_SET_NAME:-}');
    expect(compose).toContain('BACKUP_HOST_ID: ${BACKUP_HOST_ID:-}');
    expect(compose).toContain('BACKUP_SET_ID: ${BACKUP_SET_ID:-}');
    expect(compose).toContain('CONFLICTING_BACKUP_SET_IDENTITY');
    expect(compose).toContain('RESTORE_MODE_ACTIVE');
    expect(compose).toContain('lawoffice-default');
    expect(compose).toContain('--group-by host');
    expect(compose).toContain('reject_multiline');
  });

  it('C: validateReportUrl enforces https for remote hosts, allows loopback http, and rejects credentials/query/hash', () => {
    expect(validateReportUrl('https://monitor.office.example/')).toBe('https://monitor.office.example');
    expect(validateReportUrl('http://127.0.0.1:3000///')).toBe('http://127.0.0.1:3000');
    expect(validateReportUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(validateReportUrl('http://[::1]:3000')).toBe('http://[::1]:3000');

    expect(() => validateReportUrl('http://example.com')).toThrow(/INVALID_REPORT_URL/);
    expect(() => validateReportUrl('ftp://127.0.0.1:3000')).toThrow(/INVALID_REPORT_URL/);
    expect(() => validateReportUrl('https://user:pass@monitor.example')).toThrow(/credentials/i);
    expect(() => validateReportUrl('https://monitor.example?foo=bar')).toThrow(/query/i);
    expect(() => validateReportUrl('https://monitor.example#frag')).toThrow(/fragment/i);
    expect(() => validateReportUrl('')).toThrow(/INVALID_REPORT_URL/);
  });

  it('C: postDrillReport verifies strict ACKs, blocks redirects without forwarding Bearer token, rejects oversize/HTML/bad JSON/mismatches/timeouts', async () => {
    const token = 't19-sender-test-token-0123456789abcdef';
    const basePayload = {
      drillId: 'drill-c-001',
      status: 'VERIFIED',
      verifiedAt: '2026-12-22T12:00:00.000Z',
    };

    type MockMode =
      | 'ok-201-displaced'
      | 'ok-201-stale'
      | 'ok-200-replay'
      | 'html-200'
      | 'ok-false-201'
      | 'redirect-302'
      | 'bad-replay-200'
      | 'bad-replay-201'
      | 'bad-drill-id'
      | 'bad-status'
      | 'bad-ts'
      | 'bad-json'
      | 'no-ct'
      | 'oversize'
      | 'slow-header'
      | 'slow-body';
    let mode: MockMode = 'ok-201-displaced';
    let redirectTargetAuthHeader: string | undefined;
    let redirectTargetHits = 0;

    const redirectTarget = http.createServer((req, res) => {
      redirectTargetHits += 1;
      redirectTargetAuthHeader = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', () => resolve()));
    const targetPort = (redirectTarget.address() as { port: number }).port;

    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'ok-201-displaced') {
          res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              displacedLatest: true,
              drillId: basePayload.drillId,
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'ok-201-stale') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              displacedLatest: false,
              drillId: basePayload.drillId,
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'ok-200-replay') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: true,
              displacedLatest: false,
              drillId: basePayload.drillId,
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'html-200') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body>Login</body></html>');
          return;
        }
        if (mode === 'ok-false-201') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, idempotentReplay: false, displacedLatest: false }));
          return;
        }
        if (mode === 'redirect-302') {
          res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/stolen` });
          res.end();
          return;
        }
        if (mode === 'bad-replay-200') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              displacedLatest: false,
              drillId: basePayload.drillId,
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'bad-replay-201') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: true,
              displacedLatest: false,
              drillId: basePayload.drillId,
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'bad-drill-id') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              displacedLatest: true,
              drillId: 'other-drill',
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'bad-status') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              displacedLatest: true,
              drillId: basePayload.drillId,
              status: 'FAILED',
              eventTimestamp: '2026-12-22T12:00:00.000Z',
            })
          );
          return;
        }
        if (mode === 'bad-ts') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              displacedLatest: true,
              drillId: basePayload.drillId,
              status: 'VERIFIED',
              eventTimestamp: '2026-12-22T12:05:00.000Z',
            })
          );
          return;
        }
        if (mode === 'bad-json') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end('{not-json');
          return;
        }
        if (mode === 'no-ct') {
          res.writeHead(201);
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (mode === 'oversize') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, pad: 'x'.repeat(20_000) }));
          return;
        }
        if (mode === 'slow-header') {
          setTimeout(() => {
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(201, { 'Content-Type': 'application/json' });
              res.end('{}');
            }
          }, 500).unref();
          return;
        }
        if (mode === 'slow-body') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.write('{"ok":');
          setTimeout(() => {
            if (!res.destroyed) res.end('true}');
          }, 500).unref();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const reportUrl = `http://127.0.0.1:${port}`;

    try {
      // Valid cases
      mode = 'ok-201-displaced';
      expect(await postDrillReport({ reportUrl, reportToken: token, payload: basePayload })).toMatchObject({
        ok: true,
        status: 201,
        idempotentReplay: false,
        displacedLatest: true,
      });

      // Non-Z offset expected matches canonical UTC observed
      expect(
        await postDrillReport({
          reportUrl,
          reportToken: token,
          payload: { ...basePayload, verifiedAt: '2026-12-22T14:00:00.000+02:00' },
        })
      ).toMatchObject({ ok: true, status: 201 });

      mode = 'ok-201-stale';
      expect(await postDrillReport({ reportUrl, reportToken: token, payload: basePayload })).toMatchObject({
        ok: true,
        status: 201,
        displacedLatest: false,
      });

      mode = 'ok-200-replay';
      expect(await postDrillReport({ reportUrl, reportToken: token, payload: basePayload })).toMatchObject({
        ok: true,
        status: 200,
        idempotentReplay: true,
      });

      // Negative cases
      const negatives: Array<{ nextMode: MockMode; errPattern: RegExp }> = [
        { nextMode: 'html-200', errPattern: /NON_JSON/ },
        { nextMode: 'no-ct', errPattern: /NON_JSON/ },
        { nextMode: 'ok-false-201', errPattern: /INVALID_ACK/ },
        { nextMode: 'redirect-302', errPattern: /REDIRECT_REJECTED/ },
        { nextMode: 'bad-replay-200', errPattern: /INVALID_ACK/ },
        { nextMode: 'bad-replay-201', errPattern: /INVALID_ACK/ },
        { nextMode: 'bad-drill-id', errPattern: /drillId mismatch/ },
        { nextMode: 'bad-status', errPattern: /status mismatch/ },
        { nextMode: 'bad-ts', errPattern: /eventTimestamp mismatch/ },
        { nextMode: 'bad-json', errPattern: /INVALID_JSON/ },
        { nextMode: 'oversize', errPattern: /RESPONSE_TOO_LARGE/ },
      ];
      for (const neg of negatives) {
        mode = neg.nextMode;
        const r = await postDrillReport({ reportUrl, reportToken: token, payload: basePayload });
        expect(r.ok, `Expected failure for mode=${neg.nextMode}`).toBe(false);
        expect(r.error).toMatch(neg.errPattern);
      }

      // Redirect target was NEVER contacted and NEVER received Bearer token
      expect(redirectTargetHits).toBe(0);
      expect(redirectTargetAuthHeader).toBeUndefined();

      // Slow-header and slow-body timeouts
      mode = 'slow-header';
      const sh = await postDrillReport({ reportUrl, reportToken: token, payload: basePayload, timeoutMs: 120 });
      expect(sh.ok).toBe(false);
      expect(sh.error).toBe('REPORT_DELIVERY_TIMEOUT');

      mode = 'slow-body';
      const sb = await postDrillReport({ reportUrl, reportToken: token, payload: basePayload, timeoutMs: 120 });
      expect(sb.ok).toBe(false);
      expect(sb.error).toBe('REPORT_DELIVERY_TIMEOUT');
    } finally {
      server.closeAllConnections?.();
      redirectTarget.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => redirectTarget.close(() => resolve()));
    }
  });

  it('D: enforces strict release identity validation, legacy waiver bounds, and env-independent build verification', () => {
    // Reject placeholders, malformed versions, invalid SHAs
    for (const badVer of ['', '   ', 'dev', 'development', 'unknown', 'latest', 'local', 'null', '0.0.0', ' 1.0.0']) {
      expect(() =>
        validateReleaseIdentity({ appReleaseVersion: badVer, gitRevision: TEST_GIT_REVISION })
      ).toThrow(/RELEASE_IDENTITY/);
    }
    for (const badSha of ['', '   ', 'unknown', '1234', 'A'.repeat(40), '0'.repeat(40), ` ${TEST_GIT_REVISION}`]) {
      expect(() =>
        validateReleaseIdentity({ appReleaseVersion: TEST_APP_RELEASE_VERSION, gitRevision: badSha })
      ).toThrow(/RELEASE_IDENTITY/);
    }

    // Legacy waiver requires BOTH appReleaseVersion === null && gitRevision === null
    const baseManifest = {
      schemaVersion: 1,
      backupId: 'bkp-legacy-waiver',
      generatedAtUtc: '2026-12-21T12:00:00.000Z',
      snapshotConsistentAt: '2026-12-21T12:00:00.000Z',
      schemaMigrationCount: 52,
      latestMigrationName: '20261221010000_t19_restore_drill_evidence',
      tableCounts: makeCompleteTableCounts(),
      dump: { file: 'db.dump', sizeBytes: 123, sha256: 'a'.repeat(64) },
      requiredKeyIds: [],
      documentVersionCount: 0,
      totalBytes: '0',
      files: [],
    };
    expect(() =>
      validateManifestObject({ ...baseManifest, appReleaseVersion: null, gitRevision: null })
    ).toThrow(/MISSING_RELEASE_IDENTITY/);
    expect(
      validateManifestObject(
        { ...baseManifest, appReleaseVersion: null, gitRevision: null },
        { allowLegacyMissingReleaseMetadata: true }
      )
    ).toBe(true);
    // One null / one set rejected even with waiver
    expect(() =>
      validateManifestObject(
        { ...baseManifest, appReleaseVersion: TEST_APP_RELEASE_VERSION, gitRevision: null },
        { allowLegacyMissingReleaseMetadata: true }
      )
    ).toThrow(/MISSING_RELEASE_IDENTITY/);
    expect(() =>
      validateManifestObject(
        { ...baseManifest, appReleaseVersion: null, gitRevision: TEST_GIT_REVISION },
        { allowLegacyMissingReleaseMetadata: true }
      )
    ).toThrow(/MISSING_RELEASE_IDENTITY/);
    // Placeholder non-null rejected even with waiver
    expect(() =>
      validateManifestObject(
        { ...baseManifest, appReleaseVersion: 'dev', gitRevision: TEST_GIT_REVISION },
        { allowLegacyMissingReleaseMetadata: true }
      )
    ).toThrow(/INVALID_RELEASE_IDENTITY/);

    // Synthetic build dir verification + tamper/stale/missing/symlink + env-var independence
    const appDir = makeTempDir('t19-rel-app-');
    expect(readVerifiedBuildReleaseIdentity(appDir)).toMatchObject({
      available: false,
      buildVerified: false,
      errorCode: 'MISSING_RELEASE_IDENTITY',
    });

    fs.mkdirSync(path.join(appDir, '.next'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'synth', version: '1.2.3' }), 'utf8');
    fs.writeFileSync(path.join(appDir, '.next/BUILD_ID'), 'build-synth-001\n', 'utf8');
    fs.writeFileSync(path.join(appDir, '.next/build-manifest.json'), JSON.stringify({ pages: {} }), 'utf8');

    const written = writeBuildReleaseIdentity({
      appDir,
      appReleaseVersion: TEST_APP_RELEASE_VERSION,
      gitRevision: TEST_GIT_REVISION,
    });
    expect(written.nextBuildId).toBe('build-synth-001');
    expect(computeBuildArtifactDigest(appDir).buildArtifactSha256).toBe(written.buildArtifactSha256);
    expect(readBuildReleaseIdentity(appDir).buildArtifactSha256).toBe(written.buildArtifactSha256);

    // Env-var independence: bogus APP_RELEASE_VERSION / GIT_REVISION are completely ignored
    withBackupEnv({ APP_RELEASE_VERSION: 'bogus-env-ver', GIT_REVISION: 'f'.repeat(40) }, () => {
      const verified = readVerifiedBuildReleaseIdentity(appDir);
      expect(verified).toEqual({
        available: true,
        buildVerified: true,
        appReleaseVersion: TEST_APP_RELEASE_VERSION,
        gitRevision: TEST_GIT_REVISION,
        nextBuildId: 'build-synth-001',
        buildArtifactSha256: written.buildArtifactSha256,
        errorCode: null,
      });
    });

    // Tampered manifest file -> STALE_BUILD_ARTIFACT
    fs.writeFileSync(path.join(appDir, '.next/build-manifest.json'), JSON.stringify({ pages: { '/tampered': [] } }), 'utf8');
    expect(() => readBuildReleaseIdentity(appDir)).toThrow(/STALE_BUILD_ARTIFACT/);
    expect(readVerifiedBuildReleaseIdentity(appDir)).toMatchObject({
      available: true,
      buildVerified: false,
      errorCode: 'STALE_BUILD_ARTIFACT',
    });

    // Restore manifest, tamper BUILD_ID -> STALE_BUILD_ARTIFACT
    fs.writeFileSync(path.join(appDir, '.next/build-manifest.json'), JSON.stringify({ pages: {} }), 'utf8');
    fs.writeFileSync(path.join(appDir, '.next/BUILD_ID'), 'build-synth-002\n', 'utf8');
    expect(() => readBuildReleaseIdentity(appDir)).toThrow(/STALE_BUILD_ARTIFACT/);
    expect(readVerifiedBuildReleaseIdentity(appDir)).toMatchObject({
      available: true,
      buildVerified: false,
      errorCode: 'STALE_BUILD_ARTIFACT',
    });

    // Symlink check (skipped gracefully when OS denies unprivileged symlinks)
    const symDir = makeTempDir('t19-rel-sym-');
    const outsideId = path.join(makeTempDir('t19-rel-out-'), 'release-identity.json');
    fs.writeFileSync(outsideId, JSON.stringify(written), 'utf8');
    fs.mkdirSync(path.join(symDir, '.next'), { recursive: true });
    let symCreated = false;
    try {
      fs.symlinkSync(outsideId, path.join(symDir, '.next/release-identity.json'));
      symCreated = true;
    } catch {
      // Windows without symlink privilege
    }
    if (symCreated) {
      expect(readVerifiedBuildReleaseIdentity(symDir)).toMatchObject({
        buildVerified: false,
        errorCode: 'SYMLINK_REJECTED',
      });
    }
  });

  it('E: enforces Stage 1 millisecond rounding boundaries (0,1,999,1000,1001,4491), delayed Stage 2 separation, and schema invariants', () => {
    const startMs = Date.parse('2026-12-22T10:00:00.000Z');
    const cases: Array<[number, number]> = [
      [0, 0],
      [1, 1],
      [999, 1],
      [1000, 1],
      [1001, 2],
      [4491, 5],
    ];
    for (const [ms, expectedSec] of cases) {
      const stage1At = new Date(startMs + ms).toISOString();
      const recoveryDoneAt = new Date(startMs + ms + 60_000).toISOString();
      const timing = computeRecoveryTimings({
        snapshotConsistentAt: new Date(startMs - 60_000).toISOString(),
        incidentAt: new Date(startMs - 30_000).toISOString(),
        hostReadyAt: new Date(startMs - 10_000).toISOString(),
        restoreStartedAt: new Date(startMs).toISOString(),
        stage1CompletedAt: stage1At,
        recoveryCompletedAt: recoveryDoneAt,
        requireMeasuredTimings: true,
      });
      expect(timing.scriptDurationMs).toBe(ms);
      expect(timing.scriptDurationSeconds).toBe(expectedSec);
      expect(timing.totalRecoveryElapsedMs).toBe(ms + 60_000);
      expect(timing.totalRecoveryElapsedSeconds).toBe(Math.ceil((ms + 60_000) / 1000));
    }

    // requireMeasuredTimings: true WITHOUT stage1CompletedAt falls back cleanly without throwing
    const noStage1 = computeRecoveryTimings({
      snapshotConsistentAt: new Date(startMs - 60_000).toISOString(),
      incidentAt: new Date(startMs - 30_000).toISOString(),
      hostReadyAt: new Date(startMs - 10_000).toISOString(),
      restoreStartedAt: new Date(startMs).toISOString(),
      recoveryCompletedAt: new Date(startMs + 5_000).toISOString(),
      requireMeasuredTimings: true,
    });
    expect(noStage1.stage1CompletedAt).toBeNull();
    expect(noStage1.scriptDurationMs).toBe(5_000);
    expect(noStage1.scriptDurationSeconds).toBe(5);

    // Reversed stage1CompletedAt rejected
    expect(() =>
      computeRecoveryTimings({
        restoreStartedAt: new Date(startMs).toISOString(),
        stage1CompletedAt: new Date(startMs - 1).toISOString(),
      })
    ).toThrow(/REVERSED_RECOVERY_TIMESTAMP/);
    expect(() =>
      computeRecoveryTimings({
        restoreStartedAt: new Date(startMs).toISOString(),
        stage1CompletedAt: new Date(startMs + 5_000).toISOString(),
        recoveryCompletedAt: new Date(startMs + 4_999).toISOString(),
      })
    ).toThrow(/REVERSED_RECOVERY_TIMESTAMP/);

    // Schema ms invariants
    const baseVerified = {
      drillId: 'drill-e-ms-001',
      backupId: 'bkp-e-ms-001',
      resticSnapshotId: 'snap12345678',
      status: 'VERIFIED' as const,
      snapshotConsistentAt: new Date(startMs - 60_000).toISOString(),
      incidentAt: new Date(startMs - 30_000).toISOString(),
      hostReadyAt: new Date(startMs - 10_000).toISOString(),
      restoreStartedAt: new Date(startMs).toISOString(),
      recoveryCompletedAt: new Date(startMs + 10_000).toISOString(),
      verifiedAt: new Date(startMs + 10_000).toISOString(),
      rpoGapSeconds: 30,
      rtoDurationSeconds: 20,
      scriptDurationMs: 4491,
      scriptDurationSeconds: 5,
      totalRecoveryElapsedMs: 10_000,
      rpoTargetMet: true,
      rtoTargetMet: true,
      manifestFileCount: 1,
      verifiedFileCount: 1,
      identitiesVerifiedCount: 1,
      oldSessionsRevoked: true,
      jobsBlockedVerified: true,
      appLoginVerified: true,
      recoveryCodeVerified: true,
      oldSessionRejectedVerified: true,
      pdfAndFinanceVerified: true,
      sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL' as const,
      errorCode: null,
    };
    expect(reportRestoreDrillSchema.safeParse(baseVerified).success).toBe(true);
    expect(reportRestoreDrillSchema.safeParse({ ...baseVerified, scriptDurationMs: null }).success).toBe(true);
    expect(reportRestoreDrillSchema.safeParse({ ...baseVerified, scriptDurationSeconds: 4 }).success).toBe(false);
    expect(
      reportRestoreDrillSchema.safeParse({
        ...baseVerified,
        scriptDurationMs: 10_001,
        scriptDurationSeconds: 11,
      }).success
    ).toBe(false);
    expect(
      reportRestoreDrillSchema.safeParse({ ...baseVerified, totalRecoveryElapsedMs: 9_999 }).success
    ).toBe(false);
  });
});

const parseRestoreModeFromEnvFile = parseRestoreModeFromEnvFileRaw as unknown as (filePath: string) => {
  present: boolean;
  value: boolean | null;
};
const parseStrictBooleanValue = parseStrictBooleanValueRaw as unknown as (raw: unknown, label?: string) => boolean;
const resolveEffectiveRestoreMode = resolveEffectiveRestoreModeRaw as unknown as (opts?: {
  env?: Record<string, string | undefined>;
  envFilePath?: string;
  defaultEnvFilePath?: string;
  platform?: NodeJS.Platform;
}) => {
  effective: boolean;
  source: 'both' | 'file' | 'shell' | 'default';
  filePresent: boolean;
  fileValue: boolean | null;
  shellPresent: boolean;
  shellValue: boolean | null;
};
const parseRetentionCliArgs = parseRetentionCliArgsRaw as unknown as (
  argv: string[],
  env?: Record<string, string | undefined>
) => {
  dryRun: boolean;
  resticRepo?: string;
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
};
const parseRestoreCliArgs = parseRestoreCliArgsRaw as unknown as (argv: string[]) => {
  allowLegacyMissingReleaseMetadata: boolean;
  resticRepo?: string;
  snapshotId?: string;
};

describe('T19 Round 3 — R3-01, R3-02, and R3-03 unit regressions', () => {
  const r3TempDirs: string[] = [];

  afterEach(() => {
    for (const dir of r3TempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTmp = (prefix: string): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    r3TempDirs.push(d);
    return d;
  };

  it('R3-01: resolveEffectiveRestoreMode enforces the full matrix, __UNSET__ fallback, and strict file/shell parsing', () => {
    const dir = makeTmp('t19-r3-01-unit-');
    const writeEnv = (name: string, content: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, content, 'utf8');
      return p;
    };

    const fTrue = writeEnv('true.env', 'RESTORE_MODE=true\n');
    const fFalse = writeEnv('false.env', 'RESTORE_MODE=false\n');
    const fAbsent = writeEnv('absent.env', 'OTHER_VAR=hello\n');

    // Full 8-row matrix (file x shell)
    expect(resolveEffectiveRestoreMode({ envFilePath: fTrue, env: {} })).toMatchObject({
      effective: true,
      source: 'file',
      filePresent: true,
      fileValue: true,
      shellPresent: false,
    });
    expect(() =>
      resolveEffectiveRestoreMode({ envFilePath: fFalse, env: { LAWOFFICE_SHELL_RESTORE_MODE: 'true' } })
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(() =>
      resolveEffectiveRestoreMode({ envFilePath: fTrue, env: { LAWOFFICE_SHELL_RESTORE_MODE: 'false' } })
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(
      resolveEffectiveRestoreMode({ envFilePath: fTrue, env: { LAWOFFICE_SHELL_RESTORE_MODE: 'YES' } })
    ).toMatchObject({ effective: true, source: 'both', fileValue: true, shellValue: true });
    expect(resolveEffectiveRestoreMode({ envFilePath: fFalse, env: {} })).toMatchObject({
      effective: false,
      source: 'file',
      fileValue: false,
      shellPresent: false,
    });
    expect(
      resolveEffectiveRestoreMode({ envFilePath: fFalse, env: { LAWOFFICE_SHELL_RESTORE_MODE: 'off' } })
    ).toMatchObject({ effective: false, source: 'both', fileValue: false, shellValue: false });
    expect(
      resolveEffectiveRestoreMode({ envFilePath: fAbsent, env: { LAWOFFICE_SHELL_RESTORE_MODE: '1' } })
    ).toMatchObject({ effective: true, source: 'shell', filePresent: false, shellValue: true });
    expect(
      resolveEffectiveRestoreMode({ envFilePath: fAbsent, env: { LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL } })
    ).toMatchObject({ effective: false, source: 'default', filePresent: false, shellPresent: false });

    // CP1b P1 regression: __UNSET__ sentinel must NEVER silently drop direct RESTORE_MODE=true
    expect(
      resolveEffectiveRestoreMode({
        envFilePath: fAbsent,
        env: { LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL, RESTORE_MODE: 'true' },
      })
    ).toMatchObject({ effective: true, source: 'shell', shellPresent: true, shellValue: true });
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL, RESTORE_MODE: 'true' },
      })
    ).toMatchObject({ effective: true, source: 'shell', shellPresent: true, shellValue: true });

    // Valid formatting variations: CRLF, export, spaces, quotes, colon syntax, no trailing newline, single leading UTF-8 BOM
    expect(parseRestoreModeFromEnvFile(writeEnv('bom.env', '\uFEFFRESTORE_MODE=true\n'))).toEqual({
      present: true,
      value: true,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('crlf-export.env', '  export   RESTORE_MODE = "YES"  \r\n'))).toEqual({
      present: true,
      value: true,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('sq-off.env', "RESTORE_MODE='  OFF  '"))).toEqual({
      present: true,
      value: false,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('colon-true.env', 'RESTORE_MODE: true\n'))).toEqual({
      present: true,
      value: true,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('colon-false.env', 'RESTORE_MODE: false\n'))).toEqual({
      present: true,
      value: false,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('colon-quoted.env', 'RESTORE_MODE: "YES"\n'))).toEqual({
      present: true,
      value: true,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('colon-export.env', 'export RESTORE_MODE: true\n'))).toEqual({
      present: true,
      value: true,
    });
    expect(parseRestoreModeFromEnvFile(writeEnv('similar-prefix.env', 'RESTORE_MODE_FOO=1\n'))).toEqual({
      present: false,
      value: null,
    });

    // R4-01 pairwise conflict matrix across file, forwarded shell, and direct RESTORE_MODE
    expect(() =>
      resolveEffectiveRestoreMode({ envFilePath: fFalse, env: { RESTORE_MODE: 'true' } })
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(() =>
      resolveEffectiveRestoreMode({ envFilePath: fTrue, env: { RESTORE_MODE: 'false' } })
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(() =>
      resolveEffectiveRestoreMode({
        envFilePath: fAbsent,
        env: { LAWOFFICE_SHELL_RESTORE_MODE: 'true', RESTORE_MODE: 'false' },
      })
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(() =>
      resolveEffectiveRestoreMode({
        envFilePath: fAbsent,
        env: { RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL },
      })
    ).toThrow(/INVALID_RESTORE_MODE/);

    // R4-01 dual-file LAWOFFICE_RESTORE_MODE_HOST_FILE vs LAWOFFICE_ENV_FILE
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fTrue, LAWOFFICE_ENV_FILE: fTrue },
      })
    ).toMatchObject({ effective: true, source: 'file', fileValue: true });
    expect(() =>
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
      })
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fAbsent, LAWOFFICE_ENV_FILE: fTrue },
      })
    ).toMatchObject({ effective: true, source: 'file', fileValue: true });
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fTrue },
      })
    ).toMatchObject({ effective: true, source: 'file', fileValue: true });

    // Strict rejections
    for (const [label, body, re] of [
      ['empty.env', 'RESTORE_MODE=\n', /INVALID_RESTORE_MODE/],
      ['colon-empty.env', 'RESTORE_MODE:\n', /INVALID_RESTORE_MODE/],
      ['colon-maybe.env', 'RESTORE_MODE: maybe\n', /INVALID_RESTORE_MODE/],
      ['bare.env', 'RESTORE_MODE\n', /INVALID_RESTORE_MODE/],
      ['bare-export.env', 'export RESTORE_MODE\n', /INVALID_RESTORE_MODE/],
      ['space-sep.env', 'RESTORE_MODE true\n', /INVALID_RESTORE_MODE/],
      ['sentinel.env', 'RESTORE_MODE=__UNSET__\n', /INVALID_RESTORE_MODE/],
      ['quoted-empty.env', 'RESTORE_MODE=""\n', /INVALID_RESTORE_MODE/],
      ['typo.env', 'RESTORE_MODE=maybe\n', /INVALID_RESTORE_MODE/],
      ['inline-comment.env', 'RESTORE_MODE=true # comment\n', /INVALID_RESTORE_MODE/],
      ['unclosed-quote.env', 'RESTORE_MODE="true\n', /INVALID_RESTORE_MODE/],
      ['mismatched-quote.env', "RESTORE_MODE=\"true'\n", /INVALID_RESTORE_MODE/],
      ['trailing-after-quote.env', 'RESTORE_MODE="true" # trailing\n', /INVALID_RESTORE_MODE/],
      ['embedded-cr.env', 'RESTORE_MODE=tr\rue\n', /INVALID_RESTORE_MODE/],
      ['double-cr.env', 'RESTORE_MODE=true\r\r\n', /INVALID_RESTORE_MODE/],
      ['cr-only-delim.env', 'RESTORE_MODE=true\rFOO=bar\n', /INVALID_RESTORE_MODE/],
      ['dup-same.env', 'RESTORE_MODE=true\nRESTORE_MODE=true\n', /CONTRADICTORY_RESTORE_MODE/],
      ['dup-diff.env', 'RESTORE_MODE=true\nexport RESTORE_MODE=false\n', /CONTRADICTORY_RESTORE_MODE/],
      ['dup-mixed-sep.env', 'RESTORE_MODE=false\nRESTORE_MODE: true\n', /CONTRADICTORY_RESTORE_MODE/],
    ] as const) {
      expect(() => parseRestoreModeFromEnvFile(writeEnv(label, body)), label).toThrow(re);
    }

    // Directory, missing file, and symlink rejections
    const subDir = path.join(dir, 'dir-as-env');
    fs.mkdirSync(subDir);
    expect(() => parseRestoreModeFromEnvFile(subDir)).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
    expect(() => parseRestoreModeFromEnvFile(path.join(dir, 'missing.env'))).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);

    const linkPath = path.join(dir, 'symlink.env');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(fTrue, linkPath);
      symlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) {
        throw err;
      }
    }
    if (symlinkCreated) {
      expect(() => parseRestoreModeFromEnvFile(linkPath)).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
    }

    // Multiline and empty explicit shell values
    expect(() => parseStrictBooleanValue('', 'RESTORE_MODE')).toThrow(/INVALID_RESTORE_MODE/);
    expect(() => parseStrictBooleanValue('true\nfalse', 'RESTORE_MODE')).toThrow(/INVALID_RESTORE_MODE/);

    // src/lib/env.ts integration: preserves RESTORE_MODE='yes' rejection while validating LAWOFFICE_SHELL_RESTORE_MODE
    const baseAppEnv = {
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/law_dev',
      BETTER_AUTH_SECRET: 'synthetic_development_secret_32_bytes_minimum_length_required',
    };
    expect(() => validateEnv({ ...baseAppEnv, RESTORE_MODE: 'yes' })).toThrowError(EnvironmentValidationError);
    expect(() =>
      validateEnv({ ...baseAppEnv, RESTORE_MODE: 'false', LAWOFFICE_SHELL_RESTORE_MODE: 'true' })
    ).toThrowError(EnvironmentValidationError);
    expect(
      validateEnv({ ...baseAppEnv, RESTORE_MODE: 'false', LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL })
    ).toBeDefined();
    expect(isWorkerDispatchDisabled({ RESTORE_MODE: 'false', LAWOFFICE_SHELL_RESTORE_MODE: 'true' })).toBe(true);
    expect(
      isWorkerDispatchDisabled({ RESTORE_MODE: 'false', LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL })
    ).toBe(false);
  });

  it('R3-02: run-retention.mjs subprocess strictly parses dry-run flags, rejects invalid/conflicting inputs with zero restic calls, and preserves npm forwarding', () => {
    const dir = makeTmp('t19-r3-02-unit-');
    const preloadPath = path.join(dir, 'intercept-restic.mjs');
    const logPath = path.join(dir, 'restic-calls.json');

    // Intercept child_process.spawnSync before importing run-retention.mjs; fail exit 99 if unexpected --prune runs.
    fs.writeFileSync(
      preloadPath,
      [
        "import childProcess from 'node:child_process';",
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        '',
        'const logFile = process.env.T19_PROBE_LOG;',
        "const allowPrune = process.env.T19_ALLOW_PRUNE === '1';",
        'const calls = [];',
        'const persist = () => { if (logFile) fs.writeFileSync(logFile, JSON.stringify(calls)); };',
        'childProcess.spawnSync = (cmd, args = [], opts = {}) => {',
        '  const argv = Array.isArray(args) ? args.map(String) : [];',
        '  calls.push({ cmd: String(cmd), args: argv });',
        '  persist();',
        "  if (argv.includes('forget') && argv.includes('--prune') && !allowPrune) {",
        '    process.exit(99);',
        '  }',
        "  if (argv.includes('snapshots')) {",
        "    return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };",
        '  }',
        "  return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };",
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
      'utf8'
    );

    const preloadUrl = pathToFileURL(preloadPath).href;
    const runRetentionSubprocess = (
      cliArgs: string[],
      extraEnv: Record<string, string | undefined>,
      allowPrune = false
    ) => {
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
      const fakeRepoDir = path.join(dir, 'synthetic-repo');
      fs.mkdirSync(fakeRepoDir, { recursive: true });
      const pinnedUpper = new Set<string>(RESTIC_ENV_KEYS_TO_PIN);
      const { env: childEnv, verifiedRepo } = buildIsolatedResticCliEnv({
        repoPath: fakeRepoDir,
        ownedRoot: dir,
        password: 'synthetic-probe-password-000',
        extra: {
          T19_PROBE_LOG: logPath,
          T19_ALLOW_PRUNE: allowPrune ? '1' : '0',
          ...Object.fromEntries(
            Object.entries(extraEnv).filter(([k]) => !pinnedUpper.has(k.toUpperCase()))
          ),
        },
      });
      const res = spawnSync(
        process.execPath,
        [
          '--import',
          preloadUrl,
          path.resolve(process.cwd(), 'ops/scripts/run-retention.mjs'),
          '--restic-repo',
          verifiedRepo,
          ...cliArgs,
        ],
        { cwd: process.cwd(), env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000 }
      );
      const calls = fs.existsSync(logPath)
        ? (JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{ cmd: string; args: string[] }>)
        : [];
      const forgetCalls = calls.filter((c) => c.args.includes('forget'));
      return { status: res.status, stderr: res.stderr, stdout: res.stdout, calls, forgetCalls };
    };

    // Every true/dry-run form MUST select --dry-run and NEVER --prune
    const dryCases: Array<{ label: string; args: string[]; env: Record<string, string> }> = [
      { label: 'bare', args: ['--dry-run'], env: {} },
      { label: 'eq-true', args: ['--dry-run=true'], env: {} },
      { label: 'space-true', args: ['--dry-run', 'true'], env: {} },
      { label: 'env-only-true', args: [], env: { RETENTION_DRY_RUN: 'true' } },
      { label: 'upper-true', args: ['--dry-run=TRUE'], env: {} },
      { label: 'padded-true', args: ['--dry-run', '  true  '], env: {} },
      { label: 'eq-1', args: ['--dry-run=1'], env: {} },
      { label: 'eq-yes', args: ['--dry-run=yes'], env: {} },
      { label: 'match-true', args: ['--dry-run=true'], env: { RETENTION_DRY_RUN: '1' } },
    ];
    for (const tc of dryCases) {
      const out = runRetentionSubprocess(tc.args, tc.env, false);
      expect(out.status, `${tc.label}: ${out.stderr}`).toBe(0);
      expect(out.forgetCalls.length, tc.label).toBe(1);
      expect(out.forgetCalls[0].args, tc.label).toContain('--dry-run');
      expect(out.forgetCalls[0].args, tc.label).not.toContain('--prune');
      const parsed = JSON.parse(out.stdout) as { dryRun: boolean };
      expect(parsed.dryRun, tc.label).toBe(true);
    }

    // With a non-empty snapshot stub, prove the exact argv passed to `restic forget`
    fs.writeFileSync(
      preloadPath,
      fs.readFileSync(preloadPath, 'utf8').replace(
        "return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };\n  }",
        `const snap = JSON.stringify([{ id: 'a'.repeat(64), time: '2026-12-01T00:00:00Z', hostname: 'lawoffice-default-prod', tags: ['backup-set:lawoffice-default:prod:primary'] }]);\n    return { status: 0, stdout: snap, stderr: '', pid: 1, output: [null, snap, ''], signal: null };\n  }`
      ),
      'utf8'
    );

    for (const tc of dryCases) {
      const out = runRetentionSubprocess(tc.args, tc.env, false);
      expect(out.status, `non-empty ${tc.label}: ${out.stderr}`).toBe(0);
      expect(out.forgetCalls.length, `forget call expected for ${tc.label}`).toBe(1);
      expect(out.forgetCalls[0].args, tc.label).toContain('--dry-run');
      expect(out.forgetCalls[0].args, tc.label).not.toContain('--prune');
    }

    // Intentional false / default cases MUST select --prune when allowPrune=true
    const pruneCases: Array<{ label: string; args: string[]; env: Record<string, string> }> = [
      { label: 'eq-false', args: ['--dry-run=false'], env: {} },
      { label: 'space-false', args: ['--dry-run', 'false'], env: {} },
      { label: 'eq-0', args: ['--dry-run=0'], env: {} },
      { label: 'eq-no', args: ['--dry-run=no'], env: {} },
      { label: 'eq-off', args: ['--dry-run=off'], env: {} },
      { label: 'default-unset', args: [], env: {} },
      { label: 'match-false', args: ['--dry-run=false'], env: { RETENTION_DRY_RUN: 'off' } },
    ];
    for (const tc of pruneCases) {
      const out = runRetentionSubprocess(tc.args, tc.env, true);
      expect(out.status, `${tc.label}: ${out.stderr}`).toBe(0);
      expect(out.forgetCalls.length, tc.label).toBe(1);
      expect(out.forgetCalls[0].args, tc.label).toContain('--prune');
      expect(out.forgetCalls[0].args, tc.label).not.toContain('--dry-run');
    }

    // Invalid, empty, misleading, duplicate, conflicting, secret, and RESTORE_MODE=true cases -> ZERO restic calls
    const rejectCases: Array<{ label: string; args: string[]; env: Record<string, string>; errRe: RegExp }> = [
      { label: 'eq-typo', args: ['--dry-run=typo'], env: {}, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'space-typo', args: ['--dry-run', 'typo'], env: {}, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'eq-empty', args: ['--dry-run='], env: {}, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'space-empty', args: ['--dry-run', ''], env: {}, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'dryrun', args: ['--dryrun'], env: {}, errRe: /INVALID_RETENTION_CLI_OPTION/ },
      { label: 'dry_run', args: ['--dry_run'], env: {}, errRe: /INVALID_RETENTION_CLI_OPTION/ },
      { label: 'single-dash', args: ['-dry-run'], env: {}, errRe: /INVALID_RETENTION_CLI_OPTION/ },
      { label: 'no-dry-run', args: ['--no-dry-run'], env: {}, errRe: /INVALID_RETENTION_CLI_OPTION/ },
      { label: 'prune-flag', args: ['--prune'], env: {}, errRe: /INVALID_RETENTION_CLI_OPTION/ },
      { label: 'dup-bare', args: ['--dry-run', '--dry-run'], env: {}, errRe: /DUPLICATE_RETENTION_FLAG/ },
      { label: 'dup-tf', args: ['--dry-run=true', '--dry-run=false'], env: {}, errRe: /DUPLICATE_RETENTION_FLAG/ },
      { label: 'dup-ft', args: ['--dry-run=false', '--dry-run=true'], env: {}, errRe: /DUPLICATE_RETENTION_FLAG/ },
      { label: 'env-typo', args: [], env: { RETENTION_DRY_RUN: 'typo' }, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'env-empty', args: [], env: { RETENTION_DRY_RUN: '' }, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'env-multiline', args: [], env: { RETENTION_DRY_RUN: 'true\nfalse' }, errRe: /INVALID_RETENTION_DRY_RUN/ },
      { label: 'conflict-tf', args: ['--dry-run=true'], env: { RETENTION_DRY_RUN: 'false' }, errRe: /CONFLICTING_RETENTION_DRY_RUN/ },
      { label: 'conflict-ft', args: ['--dry-run=false'], env: { RETENTION_DRY_RUN: 'true' }, errRe: /CONFLICTING_RETENTION_DRY_RUN/ },
      { label: 'restore-mode-dominant', args: ['--dry-run=true'], env: { RESTORE_MODE: 'true' }, errRe: /RESTORE_MODE_ACTIVE/ },
      {
        label: 'restore-mode-sentinel-direct',
        args: ['--dry-run=true'],
        env: { LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL, RESTORE_MODE: 'true' },
        errRe: /RESTORE_MODE_ACTIVE/,
      },
      { label: 'secret-flag', args: ['--restic-password=leak'], env: {}, errRe: /FORBIDDEN_SECRET_CLI_FLAG/ },
    ];
    for (const tc of rejectCases) {
      const out = runRetentionSubprocess(tc.args, tc.env, false);
      expect(out.status, `${tc.label} should fail`).not.toBe(0);
      expect(out.stderr, tc.label).toMatch(tc.errRe);
      expect(out.calls.length, `${tc.label} must make zero restic calls`).toBe(0);
    }

    // Direct parser sanity
    expect(parseRetentionCliArgs(['--dry-run=true'], { RETENTION_DRY_RUN: 'yes' }).dryRun).toBe(true);

    // Verify `npm run ops:backup:retention -- --dry-run=true --restic-repo <verified>` forwards cleanly with isolated env
    if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
    const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const npmCmd = process.platform === 'win32' && !fs.existsSync(npmCliJs) ? 'npm.cmd' : 'npm';
    const npmFakeRepo = path.join(dir, 'npm-synthetic-repo');
    fs.mkdirSync(npmFakeRepo, { recursive: true });
    const { env: npmEnv, verifiedRepo: npmVerifiedRepo } = buildIsolatedResticCliEnv({
      repoPath: npmFakeRepo,
      ownedRoot: dir,
      password: 'synthetic-probe-password-000',
      extra: {
        NODE_OPTIONS: `--import=${preloadUrl}`,
        T19_PROBE_LOG: logPath,
        T19_ALLOW_PRUNE: '0',
      },
    });
    const npmRes = fs.existsSync(npmCliJs)
      ? spawnSync(
          process.execPath,
          [npmCliJs, 'run', 'ops:backup:retention', '--', '--dry-run=true', '--restic-repo', npmVerifiedRepo],
          {
            cwd: process.cwd(),
            env: npmEnv,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30_000,
          }
        )
      : spawnSync(
          npmCmd,
          ['run', 'ops:backup:retention', '--', '--dry-run=true', '--restic-repo', npmVerifiedRepo],
          {
            cwd: process.cwd(),
            env: npmEnv,
            encoding: 'utf8',
            windowsHide: true,
            shell: process.platform === 'win32',
            timeout: 30_000,
          }
        );
    expect(npmRes.status, `npm forwarding failed: ${npmRes.error?.message ?? npmRes.stderr}`).toBe(0);
    const npmCalls = JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{ args: string[] }>;
    const npmForget = npmCalls.filter((c) => c.args.includes('forget'));
    expect(npmForget.length).toBe(1);
    expect(npmForget[0].args).toContain('--dry-run');
    expect(npmForget[0].args).not.toContain('--prune');
  }, 60_000);

  it('R3-03: verifies pinned c6a7495 fixture provenance, detects tampering, and enforces strict parseRestoreCliArgs', () => {
    const dir = makeTmp('t19-r3-03-unit-');
    const verified = verifyLegacyC6a7495Provenance({ repoRoot: process.cwd() });
    expect(verified.provenance.sourceCommit).toBe(LEGACY_C6A7495_COMMIT);
    expect(verified.verifiedObjectIds).toEqual(LEGACY_C6A7495_PINS);

    // Tamper detection on a copied fixture file
    const tamperedFixture = path.join(dir, 'fixture-bad');
    fs.cpSync(path.resolve(process.cwd(), 'tests/fixtures/t19-r1-c6a7495'), tamperedFixture, { recursive: true });
    const rbPath = path.join(tamperedFixture, 'run-backup.mjs');
    fs.appendFileSync(rbPath, '\n// tampered\n');
    expect(() =>
      verifyLegacyC6a7495Provenance({
        repoRoot: process.cwd(),
        fixtureDir: tamperedFixture,
        crossCheckGitHistory: false,
      })
    ).toThrow(/LEGACY_FIXTURE_BLOB_MISMATCH/);

    // Tamper detection on a copied migrations tree
    const tamperedMigs = path.join(dir, 'migs-bad');
    fs.cpSync(path.resolve(process.cwd(), 'prisma/migrations'), tamperedMigs, { recursive: true });
    fs.writeFileSync(path.join(tamperedMigs, 'migration_lock.toml'), '# tampered\n');
    expect(() =>
      verifyLegacyC6a7495Provenance({
        repoRoot: process.cwd(),
        migrationsSourceDir: tamperedMigs,
        crossCheckGitHistory: false,
      })
    ).toThrow(/LEGACY_MIGRATIONS_TREE_MISMATCH/);

    // Strict parseRestoreCliArgs checks
    for (const argv of [
      ['--allow-legacy-missing-release-metadata'],
      ['--allow-legacy-missing-release-metadata=true'],
      ['--allow-legacy-missing-release-metadata', 'true'],
      ['--allow-legacy-missing-release-metadata=1'],
      ['--allow-legacy-missing-release-metadata=yes'],
    ]) {
      expect(parseRestoreCliArgs(argv).allowLegacyMissingReleaseMetadata).toBe(true);
    }
    for (const argv of [
      ['--allow-legacy-missing-release-metadata=false'],
      ['--allow-legacy-missing-release-metadata=0'],
      ['--allow-legacy-missing-release-metadata=no'],
      ['--allow-legacy-missing-release-metadata=off'],
    ]) {
      expect(parseRestoreCliArgs(argv).allowLegacyMissingReleaseMetadata).toBe(false);
    }
    for (const [argv, re] of [
      [['--allow-legacy-missing-release-metadata=typo'], /INVALID_ALLOW_LEGACY_MISSING_RELEASE_METADATA/],
      [['--allow-legacy-missing-release-metadata='], /INVALID_ALLOW_LEGACY_MISSING_RELEASE_METADATA/],
      [['--allow-legacy-missing-release-metadata=true', '--allow-legacy-missing-release-metadata=false'], /DUPLICATE_RESTORE_FLAG/],
      [['--_afterDbRestoreHook=foo'], /INVALID_RESTORE_CLI_OPTION/],
      [['--_pgRestoreSingleTransaction=false'], /INVALID_RESTORE_CLI_OPTION/],
      [['--_inspectDestinationDbUrl=postgres://invalid'], /INVALID_RESTORE_CLI_OPTION/],
      [['positional'], /INVALID_RESTORE_CLI_OPTION/],
      [['--restic-password=secret'], /FORBIDDEN_SECRET_CLI_FLAG/],
    ] as const) {
      expect(() => parseRestoreCliArgs([...argv])).toThrow(re);
    }
  });

  it('R4-02: isolates disposable restic test envs, rejects unsafe targets/foreign IDs, and preserves production prune precedence', () => {
    const root = makeTmp('t19-r4-02-unit-');
    const validRepo = path.join(root, 'fixture-repo');
    const decoyRepo = path.join(root, 'decoy-repo');
    fs.mkdirSync(validRepo, { recursive: true });
    fs.mkdirSync(decoyRepo, { recursive: true });
    const pwFile = path.join(root, 'fixture-pw.txt');
    fs.writeFileSync(pwFile, 'synthetic-fixture-pw\n', 'utf8');
    const decoyPwFile = path.join(root, 'decoy-pw.txt');
    fs.writeFileSync(decoyPwFile, 'synthetic-decoy-pw\n', 'utf8');

    // 1. assertDisposableLocalResticRepo accepts valid disposable path and rejects remote/outside/non-temp/symlink
    expect(assertDisposableLocalResticRepo(validRepo, root)).toBe(fs.realpathSync(validRepo));
    for (const bad of [
      's3:s3.amazonaws.com/bucket/prefix',
      'r2:https://acct.r2.cloudflarestorage.com/bucket',
      'rest:http://127.0.0.1:8000/repo',
      'sftp:user@host:/srv/repo',
      'b2:my-bucket:path',
      '//server/share/repo',
      '\\\\server\\share\\repo',
      root,
      path.join(root, '..', 'escaped-repo'),
      path.resolve(process.cwd(), 'ops'),
    ]) {
      expect(() => assertDisposableLocalResticRepo(bad, root), `should reject ${bad}`).toThrow(
        /NON_DISPOSABLE_RESTIC_REPO/
      );
    }
    expect(() => assertDisposableLocalResticRepo(path.join(process.cwd(), 'tmp-repo'), process.cwd())).toThrow(
      /NON_DISPOSABLE_TEST_ROOT/
    );

    const symlinkPath = path.join(root, 'repo-symlink');
    try {
      fs.symlinkSync(decoyRepo, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => assertDisposableLocalResticRepo(symlinkPath, root)).toThrow(/SYMLINK_RESTIC_REPO_FORBIDDEN/);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM' && code !== 'EACCES') {
        throw err;
      }
    }

    // 2. assertLocalDockerContext
    assertLocalDockerContext({});
    assertLocalDockerContext({ DOCKER_HOST: 'npipe:////./pipe/docker_engine' });
    assertLocalDockerContext({ DOCKER_HOST: 'unix:///var/run/docker.sock' });
    assertLocalDockerContext({ DOCKER_HOST: 'tcp://127.0.0.1:2375' });
    assertLocalDockerContext({ DOCKER_HOST: 'tcp://localhost:2375' });
    assertLocalDockerContext({ DOCKER_HOST: 'tcp://[::1]:2375' });
    expect(() => assertLocalDockerContext({ DOCKER_HOST: 'tcp://remote.example:2376' })).toThrow(
      /NON_LOCAL_DOCKER_HOST/
    );
    expect(() => assertLocalDockerContext({ DOCKER_CONTEXT: 'remote-prod' })).toThrow(/FORBIDDEN_DOCKER_ENV/);
    expect(() => assertLocalDockerContext({ DOCKER_TLS_VERIFY: '1' })).toThrow(/FORBIDDEN_DOCKER_ENV/);
    expect(() => assertLocalDockerContext({ DOCKER_CERT_PATH: '/tmp/certs' })).toThrow(/FORBIDDEN_DOCKER_ENV/);

    // 3. Poisoned parent env is completely neutralized by buildIsolatedTestEnv & buildIsolatedResticCliEnv
    const poisonedEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      RESTIC_REPOSITORY: decoyRepo,
      RESTIC_PRUNE_REPOSITORY: decoyRepo,
      RESTIC_PASSWORD: 'decoy-direct-password',
      RESTIC_PRUNE_PASSWORD: 'decoy-prune-password',
      RESTIC_PASSWORD_FILE: decoyPwFile,
      RESTIC_PRUNE_PASSWORD_FILE: decoyPwFile,
      R2_ENDPOINT: 'https://decoy.r2.example',
      R2_BUCKET: 'decoy-bucket',
      AWS_ACCESS_KEY_ID: 'DECOYKEY',
      AWS_SECRET_ACCESS_KEY: 'DECOYSECRET',
      BACKUP_OFFICE_ID: 'prod-office',
      BACKUP_SET_ID: 'prod:prod:primary',
      LAWOFFICE_RESTORE_MODE_FILE: '/tmp/poison.env',
      LAWOFFICE_SHELL_RESTORE_MODE: 'false',
      RETENTION_DRY_RUN: 'false',
      KEEP_DAILY: '1',
      RESTORE_MODE: 'true',
      REMINDER_DISPATCH_DISABLED: 'true',
      DATABASE_URL: 'postgresql://decoy:decoy@127.0.0.1:5432/decoy',
      TEST_DATABASE_URL: 'postgresql://decoy:decoy@127.0.0.1:5432/decoy',
      NODE_OPTIONS: '--max-old-space-size=64',
      COMPOSE_ENV_FILES: '/tmp/poison.env',
      COMPOSE_PROJECT_NAME: 'poison-proj',
      DOTENV_CONFIG_PATH: '/tmp/poison.env',
      DOCKER_CONTEXT: 'remote-prod',
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH: '/tmp/certs',
    };

    const isolatedBase = buildIsolatedTestEnv({ baseEnv: poisonedEnv, forCompose: true });
    for (const forbidden of [
      'RESTIC_REPOSITORY',
      'RESTIC_PRUNE_REPOSITORY',
      'RESTIC_PASSWORD',
      'RESTIC_PRUNE_PASSWORD',
      'RESTIC_PASSWORD_FILE',
      'RESTIC_PRUNE_PASSWORD_FILE',
      'R2_ENDPOINT',
      'R2_BUCKET',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'BACKUP_OFFICE_ID',
      'BACKUP_SET_ID',
      'LAWOFFICE_RESTORE_MODE_FILE',
      'LAWOFFICE_SHELL_RESTORE_MODE',
      'RETENTION_DRY_RUN',
      'KEEP_DAILY',
      'RESTORE_MODE',
      'REMINDER_DISPATCH_DISABLED',
      'DATABASE_URL',
      'TEST_DATABASE_URL',
      'NODE_OPTIONS',
      'COMPOSE_ENV_FILES',
      'COMPOSE_PROJECT_NAME',
      'DOTENV_CONFIG_PATH',
      'DOCKER_CONTEXT',
      'DOCKER_TLS_VERIFY',
      'DOCKER_CERT_PATH',
    ]) {
      expect(isolatedBase[forbidden], `must strip ${forbidden}`).toBeUndefined();
    }
    expect(isolatedBase.COMPOSE_DISABLE_ENV_FILE).toBe('1');
    expect(isolatedBase.NODE_ENV).toBe('test');

    const { env: pinnedEnv, verifiedRepo } = buildIsolatedResticCliEnv({
      baseEnv: poisonedEnv,
      repoPath: validRepo,
      ownedRoot: root,
      password: 'fixture-only-password',
    });
    expect(pinnedEnv.RESTIC_REPOSITORY).toBe(verifiedRepo);
    expect(pinnedEnv.RESTIC_PRUNE_REPOSITORY).toBe(verifiedRepo);
    expect(pinnedEnv.RESTIC_PASSWORD).toBe('fixture-only-password');
    expect(pinnedEnv.RESTIC_PRUNE_PASSWORD).toBe('fixture-only-password');
    expect(pinnedEnv.RESTIC_PASSWORD_FILE).toBeUndefined();
    expect(pinnedEnv.RESTIC_PRUNE_PASSWORD_FILE).toBeUndefined();

    const { env: pinnedFileEnv } = buildIsolatedResticCliEnv({
      baseEnv: poisonedEnv,
      repoPath: validRepo,
      ownedRoot: root,
      passwordFile: pwFile,
    });
    expect(pinnedFileEnv.RESTIC_PASSWORD_FILE).toBe(fs.realpathSync(pwFile));
    expect(pinnedFileEnv.RESTIC_PRUNE_PASSWORD_FILE).toBe(fs.realpathSync(pwFile));
    expect(pinnedFileEnv.RESTIC_PASSWORD).toBeUndefined();
    expect(pinnedFileEnv.RESTIC_PRUNE_PASSWORD).toBeUndefined();

    expect(() =>
      buildIsolatedResticCliEnv({
        baseEnv: poisonedEnv,
        repoPath: validRepo,
        ownedRoot: root,
        password: 'fixture-only-password',
        extra: { RESTIC_PRUNE_REPOSITORY: decoyRepo },
      })
    ).toThrow(/RESTIC_PIN_OVERRIDE_FORBIDDEN/);
    expect(() =>
      buildIsolatedResticCliEnv({
        baseEnv: poisonedEnv,
        repoPath: validRepo,
        ownedRoot: root,
        password: 'fixture-only-password',
        extra: { restic_prune_repository: decoyRepo },
      })
    ).toThrow(/RESTIC_PIN_OVERRIDE_FORBIDDEN/);
    expect(() =>
      buildIsolatedResticCliEnv({
        baseEnv: poisonedEnv,
        repoPath: validRepo,
        ownedRoot: root,
        password: 'fixture-only-password',
        extra: { restic_password_file: decoyPwFile },
      })
    ).toThrow(/RESTIC_PIN_OVERRIDE_FORBIDDEN/);

    // 4. verifyComposeResticTargetMount
    const okCfg = {
      services: {
        'restic-prune': {
          environment: {
            RESTIC_REPOSITORY: '/local-repo',
            RESTIC_PASSWORD_FILE: '/run/secrets/restic_password',
            AWS_DEFAULT_REGION: 'auto',
          },
          volumes: [{ type: 'bind', source: validRepo, target: '/local-repo' }],
        },
      },
    };
    expect(
      verifyComposeResticTargetMount({
        configJson: okCfg,
        serviceName: 'restic-prune',
        expectedHostRepo: validRepo,
        ownedRoot: root,
      }).containerPath
    ).toBe('/local-repo');
    expect(() =>
      verifyComposeResticTargetMount({
        configJson: okCfg,
        serviceName: 'restic-prune',
        expectedHostRepo: decoyRepo,
        ownedRoot: root,
      })
    ).toThrow(/COMPOSE_RESTIC_MOUNT_SOURCE_MISMATCH/);
    for (const [badKey, badVal] of [
      ['AWS_ACCESS_KEY_ID', 'LEAK'],
      ['AWS_SESSION_TOKEN', 'LEAKTOKEN'],
      ['RESTIC_PRUNE_REPOSITORY', decoyRepo],
      ['R2_PRUNE_ACCESS_KEY_ID', 'LEAKR2'],
      ['RESTIC_PASSWORD', 'LEAKPW'],
      ['RESTIC_PRUNE_PASSWORD_FILE', decoyPwFile],
    ] as const) {
      expect(
        () =>
          verifyComposeResticTargetMount({
            configJson: {
              services: {
                'restic-prune': {
                  environment: { RESTIC_REPOSITORY: '/local-repo', [badKey]: badVal },
                  volumes: [{ type: 'bind', source: validRepo, target: '/local-repo' }],
                },
              },
            },
            serviceName: 'restic-prune',
          }),
        `should reject ${badKey}`
      ).toThrow(/COMPOSE_UNEXPECTED_CLOUD_CREDENTIAL/);
    }
    expect(() =>
      verifyComposeResticTargetMount({
        configJson: {
          services: {
            'restic-prune': {
              environment: { RESTIC_REPOSITORY: '/local-repo' },
              volumes: [{ type: 'bind', source: validRepo, target: '/local-repo', read_only: true }],
            },
          },
        },
        serviceName: 'restic-prune',
      })
    ).toThrow(/COMPOSE_RESTIC_MOUNT_READ_ONLY/);

    // 5. assertPlannedRemovalsWithinInventory blocks foreign/duplicate IDs BEFORE live prune callback runs
    const idA = '1'.repeat(64);
    const idB = '2'.repeat(64);
    const idUnrel = '3'.repeat(64);
    const idForeign = 'f'.repeat(64);
    let livePruneCalls = 0;
    const runGuarded = (planned: string[], current: string[]) => {
      assertPlannedRemovalsWithinInventory({
        beforeIds: [idA, idB, idUnrel],
        scopedIds: [idA, idB],
        plannedRemoveIds: planned,
        expectedRemoveIds: [idA],
        currentIds: current,
      });
      livePruneCalls += 1;
    };
    expect(() => runGuarded([idForeign], [idA, idB, idUnrel])).toThrow(/FOREIGN_SNAPSHOT_ID_IN_PRUNE_PLAN/);
    expect(() => runGuarded([idUnrel], [idA, idB, idUnrel])).toThrow(/FOREIGN_SNAPSHOT_ID_IN_PRUNE_PLAN/);
    expect(() => runGuarded([idA, idA], [idA, idB, idUnrel])).toThrow(/DUPLICATE_SNAPSHOT_ID_IN_PRUNE_PLAN/);
    expect(() => runGuarded([idA], [idA, idB])).toThrow(/RESTIC_INVENTORY_CHANGED_BEFORE_PRUNE/);
    expect(() => runGuarded([idA, idB], [idA, idB, idUnrel])).toThrow(/PRUNE_PLAN_MISMATCH/);
    expect(livePruneCalls).toBe(0);
    runGuarded([idA], [idA, idB, idUnrel]);
    expect(livePruneCalls).toBe(1);

    // 6. Subprocess --import interception proofs:
    //    (a) isolated child neutralizes poisoned parent env -> sees ONLY fixtureRepo & fixture credential
    //    (b) direct unisolated CLI STILL preserves production RESTIC_PRUNE_* precedence
    const preloadPath = path.join(root, 'intercept-target.mjs');
    const logPath = path.join(root, 'target-observations.json');
    fs.writeFileSync(
      preloadPath,
      [
        "import childProcess from 'node:child_process';",
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        '',
        'const logFile = process.env.T19_TARGET_LOG;',
        'const expectedRepo = process.env.T19_EXPECTED_REPO;',
        'const otherRepo = process.env.T19_OTHER_REPO;',
        'const otherSecret = process.env.T19_OTHER_SECRET;',
        'const normPath = (p) => { const n = String(p || "").replace(/\\\\/g, "/").replace(/\\/+$/, ""); return process.platform === "win32" ? n.toLowerCase() : n; };',
        'const extractRepo = (cmd, argv, e) => {',
        '  if (String(cmd) === "docker") {',
        '    for (let i = 0; i < argv.length - 1; i += 1) {',
        '      if (argv[i] === "-v") {',
        '        const m = /^(.*):\\/repo(?::[a-z,]+)?$/i.exec(argv[i + 1]);',
        '        if (m) return m[1];',
        '      }',
        '    }',
        '  }',
        '  return String(e.RESTIC_REPOSITORY || "");',
        '};',
        'const obs = [];',
        'childProcess.spawnSync = (cmd, args = [], opts = {}) => {',
        '  const argv = Array.isArray(args) ? args.map(String) : [];',
        "  if (String(cmd) === \"restic\" && argv.length === 1 && (argv[0] === \"--version\" || argv[0] === \"version\")) {",
        '    return { status: 0, stdout: "restic 0.17.3 synthetic", stderr: "", pid: 1, output: [null, "", ""], signal: null };',
        '  }',
        '  const childEnv = (opts && opts.env) || {};',
        '  const repoVal = extractRepo(cmd, argv, childEnv);',
        '  const pwVal = String(childEnv.RESTIC_PASSWORD || "");',
        '  const record = {',
        '    cmd: String(cmd),',
        '    isForget: argv.includes("forget"),',
        '    isPrune: argv.includes("--prune"),',
        '    testRepo: Boolean(expectedRepo && normPath(repoVal) === normPath(expectedRepo)),',
        '    otherRepo: Boolean(otherRepo && normPath(repoVal) === normPath(otherRepo)),',
        '    otherCredential: Boolean(otherSecret && pwVal === otherSecret),',
        '  };',
        '  obs.push(record);',
        '  if (logFile) fs.writeFileSync(logFile, JSON.stringify(obs));',
        "  if (argv.includes('snapshots')) {",
        "    return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };",
        '  }',
        "  return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };",
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
      'utf8'
    );
    const preloadUrl = pathToFileURL(preloadPath).href;
    const cliPath = path.resolve(process.cwd(), 'ops/scripts/run-retention.mjs');

    // (a) Isolated test call against poisoned parent env
    const isolatedRunEnv = buildIsolatedResticCliEnv({
      baseEnv: poisonedEnv,
      repoPath: validRepo,
      ownedRoot: root,
      password: 'fixture-only-password',
      extra: {
        T19_TARGET_LOG: logPath,
        T19_EXPECTED_REPO: verifiedRepo,
        T19_OTHER_REPO: decoyRepo,
        T19_OTHER_SECRET: 'decoy-prune-password',
      },
    });
    const isoRes = spawnSync(
      process.execPath,
      ['--import', preloadUrl, cliPath, '--dry-run=true', '--restic-repo', isolatedRunEnv.verifiedRepo],
      { cwd: process.cwd(), env: isolatedRunEnv.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 }
    );
    expect(isoRes.status, isoRes.stderr).toBe(0);
    const isoObs = JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{
      isForget: boolean;
      isPrune: boolean;
      testRepo: boolean;
      otherRepo: boolean;
      otherCredential: boolean;
    }>;
    expect(isoObs.length).toBeGreaterThan(0);
    expect(isoObs.every((o) => o.testRepo && !o.otherRepo && !o.otherCredential && !o.isPrune)).toBe(true);

    // (b) Direct unisolated CLI still honors RESTIC_PRUNE_REPOSITORY & RESTIC_PRUNE_PASSWORD precedence
    if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
    const prodEnv = buildIsolatedTestEnv({
      extra: {
        RESTIC_REPOSITORY: validRepo,
        RESTIC_PASSWORD: 'fixture-only-password',
        RESTIC_PRUNE_REPOSITORY: decoyRepo,
        RESTIC_PRUNE_PASSWORD: 'decoy-prune-password',
        T19_TARGET_LOG: logPath,
        T19_EXPECTED_REPO: validRepo,
        T19_OTHER_REPO: decoyRepo,
        T19_OTHER_SECRET: 'decoy-prune-password',
      },
    });
    const prodRes = spawnSync(process.execPath, ['--import', preloadUrl, cliPath, '--dry-run=true'], {
      cwd: process.cwd(),
      env: prodEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    expect(prodRes.status, prodRes.stderr).toBe(0);
    const prodObs = JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{
      testRepo: boolean;
      otherRepo: boolean;
      otherCredential: boolean;
      isPrune: boolean;
    }>;
    expect(prodObs.length).toBeGreaterThan(0);
    expect(prodObs.every((o) => !o.testRepo && o.otherRepo && o.otherCredential && !o.isPrune)).toBe(true);

    // (c) Direct unisolated CLI also honors RESTIC_PRUNE_PASSWORD_FILE precedence
    if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
    const prodFileEnv = buildIsolatedTestEnv({
      extra: {
        RESTIC_REPOSITORY: validRepo,
        RESTIC_PASSWORD: 'fixture-only-password',
        RESTIC_PRUNE_REPOSITORY: decoyRepo,
        RESTIC_PRUNE_PASSWORD_FILE: decoyPwFile,
        T19_TARGET_LOG: logPath,
        T19_EXPECTED_REPO: validRepo,
        T19_OTHER_REPO: decoyRepo,
        T19_OTHER_SECRET: 'synthetic-decoy-pw',
      },
    });
    const prodFileRes = spawnSync(process.execPath, ['--import', preloadUrl, cliPath, '--dry-run=true'], {
      cwd: process.cwd(),
      env: prodFileEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    expect(prodFileRes.status, prodFileRes.stderr).toBe(0);
    const prodFileObs = JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{
      testRepo: boolean;
      otherRepo: boolean;
      otherCredential: boolean;
      isPrune: boolean;
    }>;
    expect(prodFileObs.length).toBeGreaterThan(0);
    expect(prodFileObs.every((o) => !o.testRepo && o.otherRepo && o.otherCredential && !o.isPrune)).toBe(true);
  });

  it('R5-01: reconciles every Node restore-mode file input across table matrix, CLIs (intercepted zero-call), and exported functions', async () => {
    const dir = makeTmp('t19-r5-01-unit-');
    const writeEnv = (name: string, content: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, content, 'utf8');
      return p;
    };

    const fTrue = writeEnv('true.env', 'RESTORE_MODE=true\n');
    const fFalse = writeEnv('false.env', 'RESTORE_MODE=false\n');
    const fCommentOnly = writeEnv('comment.env', '# no restore mode setting here\nOTHER_KEY=val\n');
    const fDupMixed = writeEnv('dup-mixed.env', 'RESTORE_MODE=false\nRESTORE_MODE: true\n');
    const fMaybe = writeEnv('maybe.env', 'RESTORE_MODE=maybe\n');
    const fSentinel = writeEnv('sentinel.env', 'RESTORE_MODE=__UNSET__\n');
    const fMissing = path.join(dir, 'does-not-exist.env');
    const fDir = path.join(dir, 'dir-as-secondary');
    fs.mkdirSync(fDir);

    // Hard link alias (regular file sharing dev:ino) and symlink alias (must be rejected)
    const fHardLink = path.join(dir, 'true-hardlink.env');
    let hardLinkCreated = false;
    try {
      fs.linkSync(fTrue, fHardLink);
      hardLinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EXDEV')) {
        throw err;
      }
    }
    const fSymlink = path.join(dir, 'true-symlink.env');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(fTrue, fSymlink);
      symlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) {
        throw err;
      }
    }
    const fRelTrue = path.relative(process.cwd(), fTrue);

    type MatrixCase = {
      name: string;
      envFilePath?: string;
      env: Record<string, string | undefined>;
      expectedEffective?: boolean;
      expectedSource?: 'file' | 'shell' | 'both' | 'default';
      expectedError?: RegExp;
    };

    const matrix: MatrixCase[] = [
      // Both conflict directions across mounted, both, host, and envFilePath combinations
      {
        name: 'mounted false vs true',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'mounted true vs false',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'both (FILE vs ENV_FILE) false vs true',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'both (FILE vs ENV_FILE) true vs false',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_ENV_FILE: fFalse },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'host (HOST_FILE vs ENV_FILE) false vs true',
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'host (HOST_FILE vs ENV_FILE) true vs false',
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fTrue, LAWOFFICE_ENV_FILE: fFalse },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'envFilePath false vs LAWOFFICE_RESTORE_MODE_FILE true',
        envFilePath: fFalse,
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'envFilePath true vs LAWOFFICE_RESTORE_MODE_SECONDARY_FILE false',
        envFilePath: fTrue,
        env: { LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'envFilePath false vs LAWOFFICE_ENV_FILE true',
        envFilePath: fFalse,
        env: { LAWOFFICE_ENV_FILE: fTrue },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      // Secondary-only and comment-only primary
      {
        name: 'secondary-only true',
        env: { LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedEffective: true,
        expectedSource: 'file',
      },
      {
        name: 'primary comment-only + secondary true',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedEffective: true,
        expectedSource: 'file',
      },
      {
        name: 'primary comment-only + ENV_FILE true',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, LAWOFFICE_ENV_FILE: fTrue },
        expectedEffective: true,
        expectedSource: 'file',
      },
      // Matching controls
      {
        name: 'matching true+true',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedEffective: true,
        expectedSource: 'file',
      },
      {
        name: 'matching false+false',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        expectedEffective: false,
        expectedSource: 'file',
      },
      // Same-file aliases (identical path, relative vs absolute)
      {
        name: 'identical path alias',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue, LAWOFFICE_ENV_FILE: fTrue },
        expectedEffective: true,
        expectedSource: 'file',
      },
      {
        name: 'relative vs absolute path alias',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fRelTrue },
        expectedEffective: true,
        expectedSource: 'file',
      },
      // 3+ distinct files with a later disagreement
      {
        name: '4 files with last disagreeing',
        envFilePath: fFalse,
        env: {
          LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly,
          LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse,
          LAWOFFICE_ENV_FILE: fTrue,
        },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: '3 files all agreeing true',
        env: {
          LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly,
          LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue,
          LAWOFFICE_ENV_FILE: fTrue,
        },
        expectedEffective: true,
        expectedSource: 'file',
      },
      // Mixed-separator duplicates in primary and secondary
      {
        name: 'mixed-separator duplicate in primary',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fDupMixed },
        expectedError: /CONTRADICTORY_RESTORE_MODE/,
      },
      {
        name: 'mixed-separator duplicate in secondary alongside valid primary',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fDupMixed },
        expectedError: /CONTRADICTORY_RESTORE_MODE/,
      },
      // Invalid & unreadable secondary sources
      {
        name: 'secondary invalid maybe',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fMaybe },
        expectedError: /INVALID_RESTORE_MODE/,
      },
      {
        name: 'secondary literal __UNSET__',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fSentinel },
        expectedError: /INVALID_RESTORE_MODE/,
      },
      {
        name: 'secondary missing file',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fMissing },
        expectedError: /UNREADABLE_RESTORE_MODE_FILE/,
      },
      {
        name: 'secondary empty path',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: '' },
        expectedError: /UNREADABLE_RESTORE_MODE_FILE/,
      },
      {
        name: 'secondary whitespace path',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: '   ' },
        expectedError: /UNREADABLE_RESTORE_MODE_FILE/,
      },
      {
        name: 'secondary directory path',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fDir },
        expectedError: /UNREADABLE_RESTORE_MODE_FILE/,
      },
      // Direct and forwarded overrides + __UNSET__ sentinel rules
      {
        name: 'secondary true vs direct RESTORE_MODE=false',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue, RESTORE_MODE: 'false' },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'secondary true vs forwarded LAWOFFICE_SHELL_RESTORE_MODE=false',
        env: {
          LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly,
          LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue,
          LAWOFFICE_SHELL_RESTORE_MODE: 'false',
        },
        expectedError: /RESTORE_MODE_CONFLICT/,
      },
      {
        name: 'secondary true + matching direct + forwarded __UNSET__',
        env: {
          LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly,
          LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue,
          LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL,
          RESTORE_MODE: 'true',
        },
        expectedEffective: true,
        expectedSource: 'both',
      },
      {
        name: 'literal direct RESTORE_MODE=__UNSET__ rejected',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL },
        expectedError: /INVALID_RESTORE_MODE/,
      },
      {
        name: 'all absent defaults false',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, LAWOFFICE_SHELL_RESTORE_MODE: RESTORE_MODE_UNSET_SENTINEL },
        expectedEffective: false,
        expectedSource: 'default',
      },
    ];

    if (hardLinkCreated) {
      matrix.push({
        name: 'hard link alias deduplicated without error',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fHardLink },
        expectedEffective: true,
        expectedSource: 'file',
      });
    }
    if (symlinkCreated) {
      matrix.push({
        name: 'symlink alias to primary rejected before dedup',
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fSymlink },
        expectedError: /UNREADABLE_RESTORE_MODE_FILE/,
      });
    }

    for (const tc of matrix) {
      if (tc.expectedError) {
        expect(
          () => resolveEffectiveRestoreMode({ envFilePath: tc.envFilePath, env: tc.env }),
          tc.name
        ).toThrow(tc.expectedError);
      } else {
        expect(
          resolveEffectiveRestoreMode({ envFilePath: tc.envFilePath, env: tc.env }),
          tc.name
        ).toMatchObject({
          effective: tc.expectedEffective,
          source: tc.expectedSource,
        });
      }
    }

    // Inherited prototype property must NOT be treated as supplied
    const protoEnv = Object.create({ LAWOFFICE_ENV_FILE: fTrue, RESTORE_MODE: 'true' }) as Record<string, string | undefined>;
    expect(resolveEffectiveRestoreMode({ env: protoEnv })).toMatchObject({
      effective: false,
      source: 'default',
    });

    // Real subprocess CLI tests with --import spawnSync interception and nonexistent sentinel secret files
    const preloadPath = path.join(dir, 'r5-01-intercept.mjs');
    const logPath = path.join(dir, 'r5-01-calls.json');
    fs.writeFileSync(
      preloadPath,
      [
        "import childProcess from 'node:child_process';",
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const logFile = process.env.T19_R5_CALL_LOG;',
        "const expectedRepo = process.env.T19_R5_EXPECTED_REPO ?? '';",
        "const expectedPw = process.env.T19_R5_EXPECTED_PW ?? '';",
        "const decoyRepo = process.env.T19_R5_DECOY_REPO ?? '';",
        "const decoySecret = process.env.T19_R5_DECOY_SECRET ?? '';",
        'const normPath = (p) => { const n = String(p || "").replace(/\\\\/g, "/").replace(/\\/+$/, ""); return process.platform === "win32" ? n.toLowerCase() : n; };',
        'const extractRepo = (cmd, argv, e) => {',
        '  if (String(cmd) === "docker") {',
        '    for (let i = 0; i < argv.length - 1; i += 1) {',
        '      if (argv[i] === "-v") {',
        '        const m = /^(.*):\\/repo(?::[a-z,]+)?$/i.exec(argv[i + 1]);',
        '        if (m) return m[1];',
        '      }',
        '    }',
        '  }',
        '  return String(e.RESTIC_REPOSITORY || "");',
        '};',
        'const calls = [];',
        'childProcess.spawnSync = (cmd, args = [], opts = {}) => {',
        '  const argv = Array.isArray(args) ? args.map(String) : [];',
        '  const childEnv = opts && opts.env ? opts.env : {};',
        '  const isVersionProbe = String(cmd) === "restic" && argv.length === 1 && (argv[0] === "--version" || argv[0] === "version");',
        '  const repoVal = extractRepo(cmd, argv, childEnv);',
        '  const pwVal = String(childEnv.RESTIC_PASSWORD || "");',
        '  calls.push({',
        '    cmd: String(cmd),',
        '    args: argv,',
        '    isVersionProbe,',
        '    isForget: argv.includes("forget"),',
        '    isPrune: argv.includes("--prune"),',
        '    usedExpectedRepo: Boolean(expectedRepo) && normPath(repoVal) === normPath(expectedRepo),',
        '    usedExpectedPw: Boolean(expectedPw) && pwVal === expectedPw,',
        '    usedDecoyRepo: Boolean(decoyRepo) && normPath(repoVal) === normPath(decoyRepo),',
        '    usedDecoySecret: Boolean(decoySecret) && pwVal === decoySecret,',
        '  });',
        '  if (logFile) fs.writeFileSync(logFile, JSON.stringify(calls));',
        '  if (isVersionProbe) {',
        '    return { status: 0, stdout: "restic 0.17.3 synthetic", stderr: "", pid: 1, output: [null, "", ""], signal: null };',
        '  }',
        '  if (argv.includes("snapshots")) {',
        '    return { status: 0, stdout: "[]", stderr: "", pid: 1, output: [null, "[]", ""], signal: null };',
        '  }',
        '  return { status: 0, stdout: "[]", stderr: "", pid: 1, output: [null, "[]", ""], signal: null };',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
      'utf8'
    );
    const preloadUrl = pathToFileURL(preloadPath).href;
    const nonexistentSecret = path.join(dir, 'sentinel-missing-secret.txt');
    const fixtureRepo = path.join(dir, 'fixture-repo');
    const decoyRepo = path.join(dir, 'decoy-repo');
    fs.mkdirSync(fixtureRepo, { recursive: true });
    fs.mkdirSync(decoyRepo, { recursive: true });

    const runCli = (
      scriptRel: string,
      args: string[],
      extraEnv: Record<string, string | undefined>,
      usePinnedFixture = false
    ) => {
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
      let env: NodeJS.ProcessEnv;
      if (usePinnedFixture) {
        const pinned = buildIsolatedResticCliEnv({
          repoPath: fixtureRepo,
          ownedRoot: dir,
          password: 'fixture-only-password-r5',
          extra: {
            RESTIC_PRUNE_REPOSITORY_SENTINEL: 'ignored',
            T19_R5_CALL_LOG: logPath,
            T19_R5_EXPECTED_REPO: fixtureRepo,
            T19_R5_EXPECTED_PW: 'fixture-only-password-r5',
            T19_R5_DECOY_REPO: decoyRepo,
            T19_R5_DECOY_SECRET: 'decoy-secret-r5',
            ...extraEnv,
          },
        });
        env = pinned.env;
      } else {
        env = buildIsolatedTestEnv({
          extra: {
            DATABASE_URL_FILE: nonexistentSecret,
            RESTORE_DATABASE_URL_FILE: nonexistentSecret,
            SOURCE_DATABASE_URL_FILE: nonexistentSecret,
            RESTIC_PASSWORD_FILE: nonexistentSecret,
            RESTIC_PRUNE_PASSWORD_FILE: nonexistentSecret,
            KEY_ESCROW_PASSPHRASE_FILE: nonexistentSecret,
            T19_R5_CALL_LOG: logPath,
            ...extraEnv,
          },
        });
      }
      const res = spawnSync(
        process.execPath,
        ['--import', preloadUrl, path.resolve(process.cwd(), scriptRel), ...args],
        { cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true, timeout: 30_000 }
      );
      const calls = fs.existsSync(logPath)
        ? (JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{
            cmd: string;
            args: string[];
            isVersionProbe: boolean;
            isForget: boolean;
            isPrune: boolean;
            usedExpectedRepo: boolean;
            usedExpectedPw: boolean;
            usedDecoyRepo: boolean;
            usedDecoySecret: boolean;
          }>)
        : [];
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls };
    };

    const blockedCliCases: Array<{
      name: string;
      script: string;
      args: string[];
      env: Record<string, string | undefined>;
      expectedMsg: string;
    }> = [
      {
        name: 'backup mounted conflict',
        script: 'ops/scripts/run-backup.mjs',
        args: [],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'backup both conflict',
        script: 'ops/scripts/run-backup.mjs',
        args: [],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'backup secondary-only active',
        script: 'ops/scripts/run-backup.mjs',
        args: [],
        env: { LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_ACTIVE',
      },
      {
        name: 'retention live mounted conflict',
        script: 'ops/scripts/run-retention.mjs',
        args: ['--dry-run=false'],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'retention live both conflict',
        script: 'ops/scripts/run-retention.mjs',
        args: ['--dry-run=false'],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'retention live host conflict',
        script: 'ops/scripts/run-retention.mjs',
        args: ['--dry-run=false'],
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'retention dry-run mounted conflict',
        script: 'ops/scripts/run-retention.mjs',
        args: ['--dry-run=true'],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'retention dry-run active',
        script: 'ops/scripts/run-retention.mjs',
        args: ['--dry-run=true'],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
        expectedMsg: 'RESTORE_MODE_ACTIVE',
      },
      {
        name: 'restore mounted conflict',
        script: 'ops/scripts/run-restore.mjs',
        args: [],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        expectedMsg: 'RESTORE_MODE_CONFLICT',
      },
      {
        name: 'restore inactive',
        script: 'ops/scripts/run-restore.mjs',
        args: [],
        env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        expectedMsg: 'RESTORE_MODE_REQUIRED',
      },
    ];

    for (const tc of blockedCliCases) {
      const out = runCli(tc.script, tc.args, tc.env, false);
      expect(out.status, tc.name).not.toBe(0);
      expect(`${out.stdout}\n${out.stderr}`, tc.name).toContain(tc.expectedMsg);
      expect(out.calls.length, `${tc.name} must make zero tool calls`).toBe(0);
    }

    // Intercepted positive control: competing inherited RESTIC_PRUNE_* vars stripped by buildIsolatedResticCliEnv
    const prevPruneRepo = process.env.RESTIC_PRUNE_REPOSITORY;
    const prevPrunePw = process.env.RESTIC_PRUNE_PASSWORD;
    try {
      process.env.RESTIC_PRUNE_REPOSITORY = decoyRepo;
      process.env.RESTIC_PRUNE_PASSWORD = 'decoy-secret-r5';
      const pos = runCli(
        'ops/scripts/run-retention.mjs',
        ['--dry-run=false'],
        {},
        true
      );
      expect(pos.status, `fixture positive control: ${pos.stderr}`).toBe(0);
      const forgetCalls = pos.calls.filter((c) => c.isForget);
      expect(forgetCalls.length).toBe(1);
      expect(forgetCalls[0].isPrune).toBe(true);
      const repoCalls = pos.calls.filter((c) => !c.isVersionProbe);
      expect(repoCalls.length).toBeGreaterThan(0);
      expect(
        repoCalls.every((c) => c.usedExpectedRepo && c.usedExpectedPw && !c.usedDecoyRepo && !c.usedDecoySecret)
      ).toBe(true);
    } finally {
      if (prevPruneRepo === undefined) delete process.env.RESTIC_PRUNE_REPOSITORY;
      else process.env.RESTIC_PRUNE_REPOSITORY = prevPruneRepo;
      if (prevPrunePw === undefined) delete process.env.RESTIC_PRUNE_PASSWORD;
      else process.env.RESTIC_PRUNE_PASSWORD = prevPrunePw;
    }

    // Direct exported function checks (save, clear, and restore all 6 restore-mode env vars)
    const rmKeys = [
      'RESTORE_MODE',
      'LAWOFFICE_SHELL_RESTORE_MODE',
      'LAWOFFICE_RESTORE_MODE_FILE',
      'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
      'LAWOFFICE_RESTORE_MODE_HOST_FILE',
      'LAWOFFICE_ENV_FILE',
    ] as const;
    const saved = Object.fromEntries(
      rmKeys.map((k) => [k, Object.hasOwn(process.env, k) ? process.env[k] : undefined])
    );
    const resetRm = (next: Record<string, string | undefined>) => {
      for (const k of rmKeys) delete process.env[k];
      for (const [k, v] of Object.entries(next)) {
        if (v !== undefined) process.env[k] = v;
      }
    };
    try {
      // Conflict before side effects
      resetRm({ LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue });
      await expect(
        runCoordinatedBackup({ databaseUrl: 'postgresql://invalid', storageRoot: dir, resticRepo: fixtureRepo, resticPassword: 'x' })
      ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);
      expect(() =>
        runRetentionPolicy({ resticRepo: fixtureRepo, resticPassword: 'x', dryRun: true })
      ).toThrow(/RESTORE_MODE_CONFLICT/);
      await expect(
        runCleanRestore({
          targetDbUrl: 'postgresql://invalid',
          sourceDbUrl: 'postgresql://invalid',
          targetStorageRoot: path.join(dir, 'unused-restore'),
          resticRepo: fixtureRepo,
          resticPassword: 'x',
        })
      ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);
      await expect(
        certifyRestoredEnvironment({ targetDbUrl: 'postgresql://invalid', drillId: 'unused-drill', observedVerification: {} })
      ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);

      // Active blocks backup & retention
      resetRm({ LAWOFFICE_RESTORE_MODE_FILE: fCommentOnly, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue });
      await expect(
        runCoordinatedBackup({ databaseUrl: 'postgresql://invalid', storageRoot: dir, resticRepo: fixtureRepo, resticPassword: 'x' })
      ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);
      expect(() =>
        runRetentionPolicy({ resticRepo: fixtureRepo, resticPassword: 'x', dryRun: true })
      ).toThrow(/RESTORE_MODE_ACTIVE/);

      // Inactive blocks restore & certification
      resetRm({ LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse });
      await expect(
        runCleanRestore({
          targetDbUrl: 'postgresql://invalid',
          sourceDbUrl: 'postgresql://invalid',
          targetStorageRoot: path.join(dir, 'unused-restore'),
          resticRepo: fixtureRepo,
          resticPassword: 'x',
        })
      ).rejects.toThrow(/RESTORE_MODE_REQUIRED/);
      await expect(
        certifyRestoredEnvironment({ targetDbUrl: 'postgresql://invalid', drillId: 'unused-drill', observedVerification: {} })
      ).rejects.toThrow(/RESTORE_MODE_REQUIRED/);
    } finally {
      resetRm(saved);
    }
  });

  it('R7-01: inspects default production runtime file on Linux hosts when LAWOFFICE_ENV_FILE is omitted, validates all sources, and preserves standalone/local isolation', () => {
    const dir = makeTmp('t19-r7-01-unit-');
    const prodDir = path.join(dir, 'etc-lawoffice');
    fs.mkdirSync(prodDir, { recursive: true });
    const defaultProdEnv = path.join(prodDir, 'prod.env');
    const writeFile = (filePath: string, content: string): string => {
      fs.writeFileSync(filePath, content, 'utf8');
      return filePath;
    };

    const dedicatedComment = writeFile(path.join(dir, 'dedicated-comment.env'), '# comment only\n');
    const dedicatedFalse = writeFile(path.join(dir, 'dedicated-false.env'), 'RESTORE_MODE=false\n');
    const dedicatedTrue = writeFile(path.join(dir, 'dedicated-true.env'), 'RESTORE_MODE=true\n');
    const customFalse = writeFile(path.join(dir, 'custom-false.env'), 'RESTORE_MODE=false\n');
    const customTrue = writeFile(path.join(dir, 'custom-true.env'), 'RESTORE_MODE=true\n');
    const mountedFalse = writeFile(path.join(dir, 'mounted-false.env'), 'RESTORE_MODE=false\n');

    // A. Default active file with omitted LAWOFFICE_ENV_FILE
    writeFile(defaultProdEnv, 'RESTORE_MODE=true\n');
    expect(
      resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
      'default active prod.env with no exports'
    ).toMatchObject({ effective: true, source: 'file', filePresent: true, fileValue: true });

    // B. Comment-only dedicated file must NOT hide active default
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedComment },
        defaultEnvFilePath: defaultProdEnv,
        platform: 'linux',
      }),
      'comment-only dedicated + active default'
    ).toMatchObject({ effective: true, source: 'file', filePresent: true, fileValue: true });

    // B. Conflicts against active default in all input channels
    for (const [label, env] of [
      ['dedicated false vs default true', { LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedFalse }],
      ['mounted false vs default true', { LAWOFFICE_RESTORE_MODE_FILE: mountedFalse }],
      ['secondary false vs default true', { LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: mountedFalse }],
      ['direct RESTORE_MODE=false vs default true', { RESTORE_MODE: 'false' }],
      ['forwarded shell false vs default true', { LAWOFFICE_SHELL_RESTORE_MODE: 'false' }],
    ] as const) {
      expect(
        () => resolveEffectiveRestoreMode({ env, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
        label
      ).toThrow(/RESTORE_MODE_CONFLICT/);
    }
    expect(
      () =>
        resolveEffectiveRestoreMode({
          envFilePath: dedicatedFalse,
          env: {},
          defaultEnvFilePath: defaultProdEnv,
          platform: 'linux',
        }),
      'envFilePath false vs default true'
    ).toThrow(/RESTORE_MODE_CONFLICT/);

    // B. Matching true succeeds
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedTrue, RESTORE_MODE: 'true' },
        defaultEnvFilePath: defaultProdEnv,
        platform: 'linux',
      }),
      'matching true across dedicated, default, and direct'
    ).toMatchObject({ effective: true, source: 'both', fileValue: true, shellValue: true });

    // B. Reverse conflict (default=false vs dedicated/direct=true)
    writeFile(defaultProdEnv, 'RESTORE_MODE=false\n');
    expect(
      () =>
        resolveEffectiveRestoreMode({
          env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedTrue },
          defaultEnvFilePath: defaultProdEnv,
          platform: 'linux',
        }),
      'dedicated true vs default false'
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(
      () =>
        resolveEffectiveRestoreMode({
          env: { RESTORE_MODE: 'true' },
          defaultEnvFilePath: defaultProdEnv,
          platform: 'linux',
        }),
      'direct true vs default false'
    ).toThrow(/RESTORE_MODE_CONFLICT/);
    expect(
      resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
      'default inactive prod.env'
    ).toMatchObject({ effective: false, source: 'file', filePresent: true, fileValue: false });

    // C. Explicit LAWOFFICE_ENV_FILE replaces the default in both opposite-value directions
    writeFile(defaultProdEnv, 'RESTORE_MODE=true\n');
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_ENV_FILE: customFalse },
        defaultEnvFilePath: defaultProdEnv,
        platform: 'linux',
      }),
      'explicit custom false replaces default true'
    ).toMatchObject({ effective: false, source: 'file', filePresent: true, fileValue: false });
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_ENV_FILE: defaultProdEnv, LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedTrue },
        defaultEnvFilePath: defaultProdEnv,
        platform: 'linux',
      }),
      'explicit same path as default deduplicated'
    ).toMatchObject({ effective: true, source: 'file', filePresent: true, fileValue: true });

    writeFile(defaultProdEnv, 'RESTORE_MODE=false\n');
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_ENV_FILE: customTrue },
        defaultEnvFilePath: defaultProdEnv,
        platform: 'linux',
      }),
      'explicit custom true replaces default false'
    ).toMatchObject({ effective: true, source: 'file', filePresent: true, fileValue: true });

    // C. Hard-link physical alias to default prod.env
    const hardLinkAlias = path.join(dir, 'prod-hardlink.env');
    let hardLinkOk = false;
    try {
      fs.linkSync(defaultProdEnv, hardLinkAlias);
      hardLinkOk = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EXDEV')) {
        throw err;
      }
    }
    if (hardLinkOk) {
      writeFile(defaultProdEnv, 'RESTORE_MODE=true\n');
      expect(
        resolveEffectiveRestoreMode({
          env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: hardLinkAlias },
          defaultEnvFilePath: defaultProdEnv,
          platform: 'linux',
        }),
        'hard-link alias to default deduplicated'
      ).toMatchObject({ effective: true, source: 'file', fileValue: true });
    }

    // D. Invalid explicit overrides and default file errors
    for (const [label, env] of [
      ['empty LAWOFFICE_ENV_FILE', { LAWOFFICE_ENV_FILE: '' }],
      ['whitespace LAWOFFICE_ENV_FILE', { LAWOFFICE_ENV_FILE: '   ' }],
    ] as const) {
      expect(
        () => resolveEffectiveRestoreMode({ env, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
        label
      ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
    }

    for (const [label, content, errRe] of [
      ['invalid boolean', 'RESTORE_MODE=maybe\n', /INVALID_RESTORE_MODE/],
      ['duplicate same value', 'RESTORE_MODE=true\nRESTORE_MODE=true\n', /CONTRADICTORY_RESTORE_MODE/],
      ['duplicate opposite value', 'RESTORE_MODE=true\nRESTORE_MODE=false\n', /CONTRADICTORY_RESTORE_MODE/],
      ['mixed = and :', 'RESTORE_MODE=false\nRESTORE_MODE: true\n', /CONTRADICTORY_RESTORE_MODE/],
      ['multiline bare CR', 'RESTORE_MODE=true\rEXTRA=1\n', /INVALID_RESTORE_MODE/],
      ['unclosed quote', 'RESTORE_MODE="true\n', /INVALID_RESTORE_MODE/],
      ['reserved sentinel', 'RESTORE_MODE=__UNSET__\n', /INVALID_RESTORE_MODE/],
    ] as const) {
      writeFile(defaultProdEnv, content);
      expect(
        () => resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
        label
      ).toThrow(errRe);
    }

    // D. Directory as prod.env
    fs.unlinkSync(defaultProdEnv);
    fs.mkdirSync(defaultProdEnv);
    expect(
      () => resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
      'directory as default prod.env'
    ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);

    // D. Missing prod.env when config dir exists
    fs.rmSync(defaultProdEnv, { recursive: true, force: true });
    expect(
      () => resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
      'missing default prod.env inside existing config dir'
    ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);

    // D. Symlink and dangling symlink as prod.env (when platform permits creating symlinks)
    const symlinkTarget = writeFile(path.join(dir, 'sym-target.env'), 'RESTORE_MODE=true\n');
    let symlinksOk = false;
    try {
      fs.symlinkSync(symlinkTarget, defaultProdEnv);
      symlinksOk = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) {
        throw err;
      }
    }
    if (symlinksOk) {
      expect(
        () => resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
        'symlink default prod.env rejected'
      ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
      fs.unlinkSync(defaultProdEnv);
      fs.symlinkSync(path.join(dir, 'does-not-exist.env'), defaultProdEnv);
      expect(
        () => resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'linux' }),
        'dangling symlink default prod.env rejected'
      ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
      fs.unlinkSync(defaultProdEnv);

      // Symlinked config directory rejected
      const symConfigDir = path.join(dir, 'sym-etc-lawoffice');
      fs.symlinkSync(prodDir, symConfigDir);
      expect(
        () =>
          resolveEffectiveRestoreMode({
            env: {},
            defaultEnvFilePath: path.join(symConfigDir, 'prod.env'),
            platform: 'linux',
          }),
        'symlinked config dir rejected'
      ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
      fs.unlinkSync(symConfigDir);
    }

    // D. Non-directory config path rejected
    const fileConfigPath = writeFile(path.join(dir, 'not-a-dir'), 'x\n');
    expect(
      () =>
        resolveEffectiveRestoreMode({
          env: {},
          defaultEnvFilePath: path.join(fileConfigPath, 'prod.env'),
          platform: 'linux',
        }),
      'regular file as config dir rejected'
    ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);

    // F. Missing config dir: clean host defaults false, but production secret hint fails closed
    const absentDir = path.join(dir, 'absent-lawoffice');
    const absentDefaultEnv = path.join(absentDir, 'prod.env');
    expect(
      resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: absentDefaultEnv, platform: 'linux' }),
      'clean host without config dir defaults false'
    ).toMatchObject({ effective: false, source: 'default', filePresent: false, shellPresent: false });
    expect(
      resolveEffectiveRestoreMode({
        env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedTrue },
        defaultEnvFilePath: absentDefaultEnv,
        platform: 'linux',
      }),
      'standalone dedicated file without config dir'
    ).toMatchObject({ effective: true, source: 'file', filePresent: true, fileValue: true });
    expect(
      () =>
        resolveEffectiveRestoreMode({
          env: { LAWOFFICE_SECRETS_DIR: path.join(absentDir, 'secrets') },
          defaultEnvFilePath: absentDefaultEnv,
          platform: 'linux',
        }),
      'missing config dir with LAWOFFICE_SECRETS_DIR hint fails closed'
    ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);
    expect(
      () =>
        resolveEffectiveRestoreMode({
          env: { DATABASE_URL_FILE: path.join(absentDir, 'secrets', 'db_url') },
          defaultEnvFilePath: absentDefaultEnv,
          platform: 'linux',
        }),
      'missing config dir with DATABASE_URL_FILE hint fails closed'
    ).toThrow(/UNREADABLE_RESTORE_MODE_FILE/);

    // F. Windows platform skips implicit POSIX /etc/lawoffice lookup
    writeFile(defaultProdEnv, 'RESTORE_MODE=true\n');
    expect(
      resolveEffectiveRestoreMode({ env: {}, defaultEnvFilePath: defaultProdEnv, platform: 'win32' }),
      'win32 skips implicit default prod.env'
    ).toMatchObject({ effective: false, source: 'default', filePresent: false });

    // Package script entry points & runbook source-selection parity
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['ops:backup']).toBe('node ops/scripts/run-backup.mjs');
    expect(pkg.scripts['ops:backup:retention']).toBe('node ops/scripts/run-retention.mjs');
    expect(pkg.scripts['ops:restore']).toBe('node ops/scripts/run-restore.mjs');

    const backupRunbook = fs.readFileSync(path.resolve(process.cwd(), 'ops/runbooks/backup-and-recovery.md'), 'utf8');
    const deployRunbook = fs.readFileSync(path.resolve(process.cwd(), 'ops/runbooks/deployment-and-access.md'), 'utf8');
    for (const [name, content] of [
      ['backup-and-recovery.md', backupRunbook],
      ['deployment-and-access.md', deployRunbook],
    ] as const) {
      expect(content, `${name} documents default /etc/lawoffice/prod.env for direct Node`).toContain('/etc/lawoffice/prod.env');
      expect(content, `${name} documents LAWOFFICE_ENV_FILE empty difference`).toContain('UNREADABLE_RESTORE_MODE_FILE');
      expect(content, `${name} documents standalone overlay`).toContain('docker-compose.backup.standalone.yml');
    }
  });
});
