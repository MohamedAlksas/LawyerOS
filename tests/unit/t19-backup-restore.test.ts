import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateBackupStatus,
  readAndEvaluateBackupMarker,
} from '@/modules/operations/ops-health';
import {
  assertBundleRootEntries,
  assertNoSecretCliFlags as assertNoSecretCliFlagsRaw,
  assertSafeRestoreDestination as assertSafeRestoreDestinationRaw,
  buildAndVerifyManifest as buildAndVerifyManifestRaw,
  computeRecoveryTimings as computeRecoveryTimingsRaw,
  estimateR2StorageProjection,
  R2_FREE_TIER_BYTES,
  REQUIRED_MANIFEST_TABLES,
  resolveBackupSetIdentity as resolveBackupSetIdentityRaw,
  sha256Buffer,
  validateManifestObject,
  validateObjectKey,
  verifyManifestFilesOnDisk,
  writeBackupStatusMarkerAtomic as writeBackupStatusMarkerAtomicRaw,
} from '../../ops/scripts/backup-lib.mjs';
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
  recoveryCompletedAt: string | null;
  rpoGapMs: number | null;
  rpoGapSeconds: number | null;
  rpoTargetSeconds: number;
  rpoTargetMet: boolean | null;
  rtoDurationMs: number | null;
  rtoDurationSeconds: number | null;
  rtoTargetSeconds: number;
  rtoTargetMet: boolean | null;
  scriptDurationMs: number | null;
  scriptDurationSeconds: number | null;
};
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
    schemaMigrationCount: 52,
    latestMigrationName: '20261221010000_t19_restore_drill_evidence',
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
        schemaMigrationCount: 52,
        latestMigrationName: '20261221010000_t19_restore_drill_evidence',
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

  it('pins both T19 forward-safe migrations while preserving default T18 strict compatibility checks', () => {
    const t19Pin1 = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261221000000_t19_backup_runs_and_gate'];
    const t19Pin2 = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261221010000_t19_restore_drill_evidence'];
    expect(t19Pin1).toBeTruthy();
    expect(t19Pin2).toBeTruthy();
    const sqlText1 = fs.readFileSync(path.resolve(process.cwd(), t19Pin1.path), 'utf8');
    const sqlText2 = fs.readFileSync(path.resolve(process.cwd(), t19Pin2.path), 'utf8');
    expect(verifyAdditiveForwardSafeSql(sqlText1, t19Pin1).ok).toBe(true);
    expect(verifyAdditiveForwardSafeSql(sqlText2, t19Pin2).ok).toBe(true);

    // Negative SQL controls
    expect(() => verifyAdditiveForwardSafeSql('DROP TABLE "party";', t19Pin1)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('TRUNCATE TABLE "backup_run";', t19Pin1)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('ALTER TABLE "party" ADD COLUMN "x" TEXT;', t19Pin1)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('CREATE TABLE "rogue" ("id" TEXT);', t19Pin2)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);

    // Verify default verifyMigrationCompatibility still rejects T19 migrations without opt-in
    const targetDir = path.join(makeTempDir('t19-baseline-'), 'rel-a');
    const baselineInfo = resolveAndMaterializeBaseline({ repoRoot: process.cwd(), targetDir });
    expect(baselineInfo.gitRevision).toBe(REVIEWED_BASELINE_PINS['t18-r1-6aa090e'].gitRevision);
    const allApplied = [
      ...baselineInfo.migrations.map((m: { name: string; sha256: string }) => ({ name: m.name, checksum: m.sha256 })),
      { name: t19Pin1.name, checksum: t19Pin1.sha256 },
      { name: t19Pin2.name, checksum: t19Pin2.sha256 },
    ];

    expect(() =>
      verifyMigrationCompatibility({ baselineInfo, appliedMigrations: allApplied })
    ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

    // With explicit allowlist, both T19 migrations pass with allMatched: false & forwardSafeAppliedCount: 2
    const ok = verifyMigrationCompatibility({
      baselineInfo,
      appliedMigrations: allApplied,
      allowedForwardSafeMigrations: REVIEWED_FORWARD_SAFE_MIGRATIONS,
      repoRoot: process.cwd(),
    });
    expect(ok).toEqual({
      ok: true,
      checkedCount: 52,
      baselineMigrationCount: 50,
      forwardSafeAppliedCount: 2,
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
        hostId: 'lawoffice-lawoffice-default-prod',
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
