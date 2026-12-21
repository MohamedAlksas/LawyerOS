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
  assertNoSecretCliFlags as assertNoSecretCliFlagsRaw,
  assertSafeRestoreDestination as assertSafeRestoreDestinationRaw,
  buildAndVerifyManifest as buildAndVerifyManifestRaw,
  estimateR2StorageProjection,
  R2_FREE_TIER_BYTES,
  sha256Buffer,
  validateManifestObject,
  validateObjectKey,
  verifyManifestFilesOnDisk,
  writeBackupStatusMarkerAtomic as writeBackupStatusMarkerAtomicRaw,
} from '../../ops/scripts/backup-lib.mjs';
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
  documentVersionCount: number;
  totalBytes: string;
  requiredKeyIds: string[];
  files: Array<{ objectKey: string }>;
};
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
        requiredKeyIds: [],
        files: [
          { documentVersionId: 'v1', objectKey: 'docs/a.pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
          { documentVersionId: 'v1', objectKey: 'docs/b.pdf', sizeBytes: 1, sha256: 'b'.repeat(64) },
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

  it('pins T19 forward-safe migration while preserving default T18 strict compatibility checks', () => {
    const t19Pin = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261221000000_t19_backup_runs_and_gate'];
    expect(t19Pin).toBeTruthy();
    const sqlText = fs.readFileSync(path.resolve(process.cwd(), t19Pin.path), 'utf8');
    expect(verifyAdditiveForwardSafeSql(sqlText, t19Pin).ok).toBe(true);

    // Negative SQL controls
    expect(() => verifyAdditiveForwardSafeSql('DROP TABLE "party";', t19Pin)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('TRUNCATE TABLE "backup_run";', t19Pin)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('ALTER TABLE "party" ADD COLUMN "x" TEXT;', t19Pin)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);
    expect(() => verifyAdditiveForwardSafeSql('CREATE TABLE "rogue" ("id" TEXT);', t19Pin)).toThrow(/FORWARD_SAFE_SQL_REJECTED/);

    // Verify default verifyMigrationCompatibility still rejects T19 migration without opt-in
    const targetDir = path.join(makeTempDir('t19-baseline-'), 'rel-a');
    const baselineInfo = resolveAndMaterializeBaseline({ repoRoot: process.cwd(), targetDir });
    expect(baselineInfo.gitRevision).toBe(REVIEWED_BASELINE_PINS['t18-r1-6aa090e'].gitRevision);
    const allApplied = [
      ...baselineInfo.migrations.map((m: { name: string; sha256: string }) => ({ name: m.name, checksum: m.sha256 })),
      { name: t19Pin.name, checksum: t19Pin.sha256 },
    ];

    expect(() =>
      verifyMigrationCompatibility({ baselineInfo, appliedMigrations: allApplied })
    ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

    // With explicit allowlist, T19 migration passes with allMatched: false & forwardSafeAppliedCount: 1
    const ok = verifyMigrationCompatibility({
      baselineInfo,
      appliedMigrations: allApplied,
      allowedForwardSafeMigrations: REVIEWED_FORWARD_SAFE_MIGRATIONS,
      repoRoot: process.cwd(),
    });
    expect(ok).toEqual({
      ok: true,
      checkedCount: 51,
      baselineMigrationCount: 50,
      forwardSafeAppliedCount: 1,
      allMatched: false,
    });
  });
});
