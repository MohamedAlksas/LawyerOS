import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
  R2_FREE_TIER_BYTES,
  readBuildReleaseIdentity as readBuildReleaseIdentityRaw,
  REQUIRED_MANIFEST_TABLES,
  resolveBackupSetIdentity as resolveBackupSetIdentityRaw,
  sha256Buffer,
  validateManifestObject as validateManifestObjectRaw,
  validateObjectKey,
  validateReleaseIdentity as validateReleaseIdentityRaw,
  verifyManifestFilesOnDisk,
  writeBackupStatusMarkerAtomic as writeBackupStatusMarkerAtomicRaw,
} from '../../ops/scripts/backup-lib.mjs';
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
  });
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

    // Retention & identity wiring on restic-prune
    expect(compose).toContain('RESTORE_MODE: ${RESTORE_MODE:-false}');
    expect(compose).toContain('RETENTION_DRY_RUN: ${RETENTION_DRY_RUN:-false}');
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
