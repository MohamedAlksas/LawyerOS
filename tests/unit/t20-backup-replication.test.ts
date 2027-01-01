import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGenerationManifest as buildGenerationManifestRaw,
  createEmptyStatusLedger,
  createOpaqueGenerationId,
  evaluateTargetFreshness,
  readStatusLedger as readStatusLedgerRaw,
  redactReplicationSecrets,
  sha256Buffer,
  updateTargetStatus,
  validateGenerationManifest as validateGenerationManifestRaw,
  validateResticRepoRelPath,
  verifyCompletionMarker,
} from '../../ops/scripts/backup-replication/common.mjs';
import {
  evaluateCloudBudgetGuard as evaluateCloudBudgetGuardRaw,
  readBudgetLedger as readBudgetLedgerRaw,
  recordActualUsage,
  reserveBudget,
} from '../../ops/scripts/backup-replication/budget-guard.mjs';
import { createGoogleDriveRecoveryAdapter as createGoogleDriveRecoveryAdapterRaw } from '../../ops/scripts/backup-replication/drive-recovery-adapter.mjs';
import { runLocalBackupAndPublish as runLocalBackupAndPublishRaw } from '../../ops/scripts/backup-replication/run-local-backup-and-publish.mjs';
import { reconstructRepositoryFromTarget as reconstructRepositoryFromTargetRaw } from '../../ops/scripts/backup-replication/reconstruct-and-restore.mjs';
import { estimateBackupReplicationUsage } from '../../ops/scripts/backup-replication/usage-estimator.mjs';
import {
  buildOciS3Endpoint as buildOciS3EndpointRaw,
  validateOciConfig,
  validateOciIdentityRole as validateOciIdentityRoleRaw,
  validateOciRetentionStrategy,
} from '../../ops/scripts/backup-replication/oci-object-storage.mjs';
import {
  createS3CompatClient as createS3CompatClientRaw,
  signS3V4Request as signS3V4RequestRaw,
} from '../../ops/scripts/backup-replication/s3-compat-client.mjs';
import {
  publishLocalGeneration as publishLocalGenerationRaw,
  verifyLocalResticRepoConsistency as verifyLocalResticRepoConsistencyRaw,
} from '../../ops/scripts/backup-replication/generation-publisher.mjs';
import {
  assertNotSyncedDestinationPath as assertNotSyncedDestinationPathRaw,
  buildRestrictedSftpArgs as buildRestrictedSftpArgsRaw,
  pullEncryptedBackupLan as pullEncryptedBackupLanRaw,
  verifyPinnedSshHostKey as verifyPinnedSshHostKeyRaw,
} from '../../ops/scripts/backup-replication/lan-pull.mjs';
import {
  buildGoogleOAuthAuthorizeUrl as buildGoogleOAuthAuthorizeUrlRaw,
  createPkcePair,
  decryptOAuthTokenBundle,
  DRIVE_FILE_SCOPE,
  encryptOAuthTokenBundle,
  runGoogleOAuthLoopbackBootstrap as runGoogleOAuthLoopbackBootstrapRaw,
} from '../../ops/scripts/backup-replication/google-oauth-bootstrap.mjs';
import {
  evaluateReplicationAlerts,
  evaluateScheduleDue as evaluateScheduleDueRaw,
  getCairoScheduleSlot,
  sendTelegramAlert as sendTelegramAlertRaw,
} from '../../ops/scripts/backup-replication/schedule-and-alerts.mjs';
import { replicateGenerationToOci as replicateGenerationToOciRaw } from '../../ops/scripts/backup-replication/oci-exporter.mjs';
import workerDefault, {
  createInMemorySyncCoordinator as createInMemorySyncCoordinatorRaw,
  runOciToDriveSync,
  signOciS3V4WebCrypto as signOciS3V4WebCryptoRaw,
} from '../../ops/cloudflare/oci-to-drive-worker/src/index.mjs';
import { runRetentionPolicy as runRetentionPolicyRaw } from '../../ops/scripts/run-retention.mjs';

/* eslint-disable @typescript-eslint/no-explicit-any */
const createInMemorySyncCoordinator = createInMemorySyncCoordinatorRaw as any;
const runRetentionPolicy = runRetentionPolicyRaw as any;
const readStatusLedger = readStatusLedgerRaw as any;
const readBudgetLedger = readBudgetLedgerRaw as any;
const createGoogleDriveRecoveryAdapter = createGoogleDriveRecoveryAdapterRaw as any;
const runLocalBackupAndPublish = runLocalBackupAndPublishRaw as any;
const reconstructRepositoryFromTarget = reconstructRepositoryFromTargetRaw as any;
const buildGenerationManifest = buildGenerationManifestRaw as any;
const validateGenerationManifest = validateGenerationManifestRaw as any;
const evaluateCloudBudgetGuard = evaluateCloudBudgetGuardRaw as any;
const buildOciS3Endpoint = buildOciS3EndpointRaw as any;
const validateOciIdentityRole = validateOciIdentityRoleRaw as any;
const createS3CompatClient = createS3CompatClientRaw as any;
const signS3V4Request = signS3V4RequestRaw as any;
const publishLocalGeneration = publishLocalGenerationRaw as any;
const verifyLocalResticRepoConsistency = verifyLocalResticRepoConsistencyRaw as any;
const assertNotSyncedDestinationPath = assertNotSyncedDestinationPathRaw as any;
const buildRestrictedSftpArgs = buildRestrictedSftpArgsRaw as any;
const pullEncryptedBackupLan = pullEncryptedBackupLanRaw as any;
const verifyPinnedSshHostKey = verifyPinnedSshHostKeyRaw as any;
const buildGoogleOAuthAuthorizeUrl = buildGoogleOAuthAuthorizeUrlRaw as any;
const runGoogleOAuthLoopbackBootstrap = runGoogleOAuthLoopbackBootstrapRaw as any;
const evaluateScheduleDue = evaluateScheduleDueRaw as any;
const sendTelegramAlert = sendTelegramAlertRaw as any;
const replicateGenerationToOci = replicateGenerationToOciRaw as any;
const signOciS3V4WebCrypto = signOciS3V4WebCryptoRaw as any;
/* eslint-enable @typescript-eslint/no-explicit-any */
import {
  startGoogleDriveDouble,
  startLanHttpSourceDouble,
  startOciObjectStorageDouble,
  startTelegramSink,
} from '../helpers/backup-replication-doubles';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const tempDirs: string[] = [];

function makeTempDir(prefix = 'diwan-t20-unit-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeResticRepo(rootDir: string, extraPacks: Array<{ name: string; content: Buffer }> = []): {
  repoDir: string;
  packDigests: string[];
} {
  const repoDir = path.join(rootDir, 'restic-repo');
  fs.mkdirSync(path.join(repoDir, 'keys'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'snapshots'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'index'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'locks'), { recursive: true });

  fs.writeFileSync(path.join(repoDir, 'config'), JSON.stringify({ version: 2, id: 'synth-repo-01' }));

  const keyBuf = Buffer.from('synthetic-restic-key-object');
  fs.writeFileSync(path.join(repoDir, 'keys', sha256Buffer(keyBuf)), keyBuf);

  const snapBuf = Buffer.from('synthetic-restic-snapshot-object');
  fs.writeFileSync(path.join(repoDir, 'snapshots', sha256Buffer(snapBuf)), snapBuf);

  const idxBuf = Buffer.from('synthetic-restic-index-object');
  fs.writeFileSync(path.join(repoDir, 'index', sha256Buffer(idxBuf)), idxBuf);

  const packDigests: string[] = [];
  const packs = extraPacks.length > 0
    ? extraPacks
    : [{ name: 'pack-a', content: Buffer.alloc(1024, 0x42) }];

  for (const p of packs) {
    const digest = sha256Buffer(p.content);
    const shard = digest.slice(0, 2);
    fs.mkdirSync(path.join(repoDir, 'data', shard), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'data', shard, digest), p.content);
    packDigests.push(digest);
  }
  return { repoDir, packDigests };
}

function makeFreshUsageSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    capturedAtUtc: '2026-11-01T00:00:00.000Z',
    ociStorageUsedBytes: 1_000_000_000,
    ociApiRequestsUsed: 500,
    ociEgressBytesUsed: 1_000_000_000,
    driveTotalBytes: 15_000_000_000,
    driveUsedBytes: 2_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('T20 budget guard', () => {
  const now = '2026-11-01T01:00:00.000Z';

  it('blocks by default when cloud replication disabled, unverified tenancy, or PAYG', () => {
    const disabled = evaluateCloudBudgetGuard({ now, usageSnapshot: makeFreshUsageSnapshot() });
    expect(disabled.allowed).toBe(false);
    expect(disabled.errorCode).toBe('CLOUD_REPLICATION_DISABLED');

    const unverified = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'UNVERIFIED',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot(),
    });
    expect(unverified.errorCode).toBe('OCI_TENANCY_STATUS_UNVERIFIED');

    const payg = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: true,
      usageSnapshot: makeFreshUsageSnapshot(),
    });
    expect(payg.errorCode).toBe('OCI_PAYG_NOT_AUTHORIZED');
  });

  it('enforces OCI 20 GB (16 GB 80%), 50k API (40k 80%), 10 TB egress, and tighter Google Drive quota', () => {
    const ok = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot(),
      plannedUploadBytes: 100_000_000,
      plannedApiRequests: 100,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.ceilings.storageCeiling).toBe(16_000_000_000);
    expect(ok.ceilings.apiCeiling).toBe(40_000);
    expect(ok.ceilings.egressCeiling).toBe(8_000_000_000_000);
    expect(ok.computed.reservedApiRequests).toBe(Math.ceil(100 * 1.25));

    const storageOver = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({
        ociStorageUsedBytes: 15_900_000_000,
        otherOciWorkloadsStorageBytes: 100_000_000,
        driveUsedBytes: 0,
      }),
      plannedUploadBytes: 10_000_000,
    });
    expect(storageOver.errorCode).toBe('BUDGET_OCI_STORAGE_EXCEEDED');

    const apiOver = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({
        ociApiRequestsUsed: 39_500,
        otherOciWorkloadsApiRequests: 490,
      }),
      plannedApiRequests: 20,
    });
    expect(apiOver.errorCode).toBe('BUDGET_OCI_API_EXCEEDED');

    const egressOver = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({ ociEgressBytesUsed: 7_999_999_000_000 }),
      plannedEgressBytes: 5_000_000,
    });
    expect(egressOver.errorCode).toBe('BUDGET_OCI_EGRESS_EXCEEDED');

    const driveOver = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({ driveTotalBytes: 15_000_000_000, driveUsedBytes: 11_950_000_000 }),
      plannedUploadBytes: 100_000_000,
    });
    expect(driveOver.errorCode).toBe('BUDGET_DRIVE_QUOTA_EXCEEDED');

    const driveUnknown = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({ driveTotalBytes: undefined, driveUsedBytes: undefined }),
    });
    expect(driveUnknown.errorCode).toBe('BUDGET_DRIVE_USAGE_UNKNOWN');
  });

  it('fails closed on missing, stale, or invalid telemetry', () => {
    expect(evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: null,
    }).errorCode).toBe('BUDGET_USAGE_UNKNOWN');

    expect(evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: '2026-10-29T00:00:00.000Z' }),
    }).errorCode).toBe('BUDGET_USAGE_STALE');

    expect(evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      usageSnapshot: makeFreshUsageSnapshot({ ociStorageUsedBytes: -10 }),
    }).errorCode).toBe('BUDGET_USAGE_INVALID');
  });

  it('prevents concurrent over-commit via persistent reservation ledger and settles actuals', () => {
    const dir = makeTempDir();
    const ledgerPath = path.join(dir, 'budget-ledger.json');
    const r1 = reserveBudget(ledgerPath, {
      storageBytes: 10_000_000_000,
      apiRequests: 100,
      egressBytes: 0,
      driveBytes: 10_000_000_000,
      createdAtUtc: now,
    });
    const blocked = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      ledgerPath,
      usageSnapshot: makeFreshUsageSnapshot({ ociStorageUsedBytes: 1_000_000_000, driveUsedBytes: 0 }),
      plannedUploadBytes: 6_000_000_000,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.errorCode).toBe('BUDGET_DRIVE_QUOTA_EXCEEDED');

    recordActualUsage(ledgerPath, {
      reservationId: r1.reservationId,
      actualStorageBytes: 500_000_000,
      actualApiRequests: 10,
      outcome: 'COMPLETED',
      settledAtUtc: now,
    });
    const afterSettle = evaluateCloudBudgetGuard({
      now,
      cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY',
      paygUpgraded: false,
      ledgerPath,
      usageSnapshot: makeFreshUsageSnapshot({ ociStorageUsedBytes: 1_500_000_000, driveUsedBytes: 500_000_000 }),
      plannedUploadBytes: 6_000_000_000,
    });
    expect(afterSettle.allowed).toBe(true);
  });
});

describe('T20 usage estimator', () => {
  it('models initial seed + 30d PDFs, cached-inventory API savings, Drive bottleneck, restore drill, and KV warning', () => {
    const normal = estimateBackupReplicationUsage();
    expect(normal.ociObjectStorage.region).toBe('me-jeddah-1');
    expect(normal.googleDrive.driveIsTighterBottleneck).toBe(true);
    expect(normal.ociObjectStorage.apiRequestsCachedInventory.used).toBeLessThan(
      normal.ociObjectStorage.apiRequestsNaiveHeadAll.used
    );
    expect(normal.periodicFullRestoreDrill.drillsPerMonth).toBe(1);
    expect(normal.periodicFullRestoreDrill.ociEgressBytesPerDrill).toBeGreaterThan(0);

    const largeSeed = estimateBackupReplicationUsage({
      initialScannedPdfCount: 3000,
      avgPdfPages: 10,
      bytesPerScannedPage: 400_000,
      workerChunkBytes: 4_000_000,
    });
    expect(largeSeed.warnings.some((w: string) => w.includes('KV Free daily write limit'))).toBe(true);
  });
});

describe('T20 OCI IAM, retention, and S3v4 HTTP double', () => {
  it('enforces least-privilege IAM roles, bucket-only retention, and explicit lock approval', () => {
    expect(buildOciS3Endpoint({ namespace: 'myns' })).toBe('https://myns.compat.objectstorage.me-jeddah-1.oraclecloud.com');
    for (const badRole of ['admin', 'tenancy-admin', 'instance-reservation', 'reservation-automation', '']) {
      expect(() => validateOciIdentityRole(badRole)).toThrow(/OCI_IDENTITY_SEPARATION_VIOLATION/);
    }
    expect(validateOciIdentityRole('backup-writer', 'backup-writer')).toBe('backup-writer');
    expect(validateOciIdentityRole('backup-reader', 'backup-reader')).toBe('backup-reader');
    expect(() => validateOciConfig({
      namespace: 'ns1',
      bucketName: 'bkt-1',
      identityRole: 'backup-writer',
      endpointOverride: 'http://evil.example.com',
      allowLoopbackEndpoint: true,
    })).toThrow(/OCI_INVALID_ENDPOINT/);

    expect(() => validateOciRetentionStrategy({ scope: 'prefix', prefix: 'repo/' })).toThrow(/OCI_RETENTION_PREFIX_UNSUPPORTED/);
    expect(() => validateOciRetentionStrategy({ scope: 'bucket', locked: true, ownerExplicitIrreversibleLockApproval: false }))
      .toThrow(/OCI_IRREVERSIBLE_LOCK_REQUIRES_APPROVAL/);
    const okRet = validateOciRetentionStrategy({ scope: 'bucket', mode: 'time-bound', durationDays: 30, locked: false, shortestPruneWindowDays: 14 });
    expect(okRet.ok).toBe(true);
    expect(okRet.warnings.some((w: string) => w.includes('14-day'))).toBe(true);
    expect(okRet.warnings.some((w: string) => w.includes('20 GB'))).toBe(true);
  });

  it('enforces writer append-only, reader read-only, retention 409 conflict, and SigV4 parity with Worker WebCrypto', async () => {
    const writerKey = { accessKeyId: 'ocid-writer-key', secretAccessKey: crypto.randomBytes(24).toString('hex') };
    const readerKey = { accessKeyId: 'ocid-reader-key', secretAccessKey: crypto.randomBytes(24).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey, readerKey, retentionEnabled: false });
    try {
      const writer = createS3CompatClient({
        endpoint: oci.url,
        region: 'me-jeddah-1',
        bucket: oci.bucket,
        accessKeyId: writerKey.accessKeyId,
        secretAccessKey: writerKey.secretAccessKey,
        allowLoopbackHttp: true,
      });
      const reader = createS3CompatClient({
        endpoint: oci.url,
        region: 'me-jeddah-1',
        bucket: oci.bucket,
        accessKeyId: readerKey.accessKeyId,
        secretAccessKey: readerKey.secretAccessKey,
        allowLoopbackHttp: true,
      });

      const payload = Buffer.from('encrypted-restic-pack-bytes-0123456789');
      await writer.putObject('repo/config', payload, { sha256Hex: sha256Buffer(payload) });

      // Writer overwrite forbidden (403 AccessDenied)
      await expect(writer.putObject('repo/config', Buffer.from('overwrite'))).rejects.toThrow(/S3_ACCESS_DENIED/);

      // Reader write forbidden (403 AccessDenied)
      await expect(reader.putObject('repo/other', payload)).rejects.toThrow(/S3_ACCESS_DENIED/);

      // Reader DELETE forbidden (403 AccessDenied)
      const delSigned = signS3V4Request({
        method: 'DELETE',
        url: `${oci.url}/${oci.bucket}/repo/config`,
        region: 'me-jeddah-1',
        accessKeyId: writerKey.accessKeyId,
        secretAccessKey: writerKey.secretAccessKey,
      });
      const delRes = await fetch(delSigned.url, { method: 'DELETE', headers: delSigned.headers });
      expect(delRes.status).toBe(403);

      // Bucket retention enabled -> 409 ObjectLockedByBucketPolicy on overwrite & delete
      oci.setRetentionEnabled(true);
      await expect(writer.putObject('repo/config', Buffer.from('overwrite2'))).rejects.toThrow(/OBJECT_LOCKED_BY_RETENTION_POLICY/);
      const delRes2 = await fetch(delSigned.url, { method: 'DELETE', headers: delSigned.headers });
      expect(delRes2.status).toBe(409);

      // Exact Range read works for reader
      const ranged = await reader.getObject('repo/config', { range: 'bytes=0-9' });
      expect(ranged.status).toBe(206);
      expect(ranged.body.toString('utf8')).toBe('encrypted-');

      // WebCrypto vs Node crypto SigV4 exact parity
      const fixedDate = '20261101T020000Z';
      const testUrl = `${oci.url}/${oci.bucket}/repo/config?list-type=2`;
      const nodeSig = signS3V4Request({
        method: 'GET',
        url: testUrl,
        region: 'me-jeddah-1',
        accessKeyId: readerKey.accessKeyId,
        secretAccessKey: readerKey.secretAccessKey,
        amzDate: fixedDate,
      });
      const webSig = await signOciS3V4WebCrypto({
        method: 'GET',
        url: testUrl,
        region: 'me-jeddah-1',
        accessKeyId: readerKey.accessKeyId,
        secretAccessKey: readerKey.secretAccessKey,
        amzDate: fixedDate,
      });
      expect(webSig.headers.authorization).toBe(nodeSig.authorization);
      await expect(signOciS3V4WebCrypto({
        method: 'PUT',
        url: testUrl,
        accessKeyId: readerKey.accessKeyId,
        secretAccessKey: readerKey.secretAccessKey,
      })).rejects.toThrow(/OCI_WORKER_READ_ONLY_VIOLATION/);
    } finally {
      await oci.close();
    }
  });
});

describe('T20 generation protocol, manifest, consistency, and secret redaction', () => {
  it('validates opaque IDs, rejects transient/traversal paths, verifies HMAC, and isolates target ledger', async () => {
    const id1 = createOpaqueGenerationId(new Date('2026-11-01T00:00:00Z'), 'aaaaaaaa');
    const id2 = createOpaqueGenerationId(new Date('2026-11-02T00:00:00Z'), 'bbbbbbbb');
    expect(id1 < id2).toBe(true);

    expect(() => validateResticRepoRelPath('locks/abc')).toThrow(/FORBIDDEN_RESTIC_OBJECT_PATH/);
    expect(() => validateResticRepoRelPath('cache/xyz')).toThrow(/FORBIDDEN_RESTIC_OBJECT_PATH/);
    expect(() => validateResticRepoRelPath('tmp/123')).toThrow(/FORBIDDEN_RESTIC_OBJECT_PATH/);
    expect(() => validateResticRepoRelPath('../etc/passwd')).toThrow(/INVALID_RESTIC_OBJECT_PATH/);

    const dir = makeTempDir();
    const { repoDir, packDigests } = makeFakeResticRepo(dir);
    const exportDir = path.join(dir, 'export');
    const ledgerPath = path.join(dir, 'status.json');
    const hmacKey = 'synthetic-hmac-key-0123456789abcdef';

    const pub = await publishLocalGeneration({
      repoDir,
      exportDir,
      backupSetId: 'set-t20-unit',
      backupHostId: 'host-unit-1',
      sourceBackupId: 'bkp-0001',
      resticSnapshotId: 'abcdef12',
      snapshotConsistentAt: '2026-11-01T00:00:00.000Z',
      createdAtUtc: '2026-11-01T00:01:00.000Z',
      appReleaseVersion: 'v0.1.0-test',
      gitRevision: '1234567890abcdef1234567890abcdef12345678',
      hmacKey,
      statusLedgerPath: ledgerPath,
    });
    expect(pub.ok).toBe(true);
    expect(pub.hmacSigned).toBe(true);

    // Tamper detection
    expect(() => verifyCompletionMarker({
      marker: { ...pub.completeMarker, manifestHmacSha256: '0'.repeat(64) },
      manifest: pub.manifest,
      hmacKey,
      requireHmac: true,
    })).toThrow(/COMPLETION_MARKER_HMAC_INVALID/);

    // Target isolation: updating local NEVER sets verifiedReadData on remotes
    const empty = createEmptyStatusLedger({ now: '2026-11-01T00:00:00.000Z' });
    const afterLocal = updateTargetStatus(empty, 'local', {
      lastDeliveredAt: '2026-11-01T00:01:00.000Z',
      lastIntegrityCheckedAt: '2026-11-01T00:01:00.000Z',
      verifiedReadData: true,
    }, { now: '2026-11-01T00:02:00.000Z' });
    expect(afterLocal.targets.local.verifiedReadData).toBe(true);
    expect(afterLocal.targets.windows_lan.verifiedReadData).toBe(false);
    expect(afterLocal.targets.oci_object_storage.verifiedReadData).toBe(false);
    expect(afterLocal.targets.google_drive.verifiedReadData).toBe(false);

    // Active lock file rejected
    fs.writeFileSync(path.join(repoDir, 'locks', 'active.lock'), 'locked');
    await expect(verifyLocalResticRepoConsistency({ repoDir })).rejects.toThrow(/RESTIC_REPO_LOCKED_WRITER_OR_PRUNE_ACTIVE/);
    fs.unlinkSync(path.join(repoDir, 'locks', 'active.lock'));

    // Corrupted pack rejected
    const d0 = packDigests[0];
    fs.writeFileSync(path.join(repoDir, 'data', d0.slice(0, 2), d0), Buffer.from('corrupted-data'));
    await expect(verifyLocalResticRepoConsistency({ repoDir })).rejects.toThrow(/RESTIC_OBJECT_HASH_MISMATCH/);

    // RESTORE_MODE=true blocks publication
    await expect(publishLocalGeneration({
      repoDir,
      exportDir,
      backupSetId: 'set-t20-unit',
      backupHostId: 'host-unit-1',
      sourceBackupId: 'bkp-0002',
      resticSnapshotId: 'abcdef12',
      snapshotConsistentAt: '2026-11-01T00:00:00.000Z',
      appReleaseVersion: 'v0.1.0-test',
      gitRevision: '1234567890abcdef1234567890abcdef12345678',
      env: { RESTORE_MODE: 'true' },
    })).rejects.toThrow(/RESTORE_MODE_ACTIVE/);

    // Redaction covers OCI, OAuth, Drive session URLs, Telegram tokens/chat IDs, HMAC keys
    const leaked = [
      'OCI_SECRET_KEY=super-secret-oci-12345',
      'REPLICATION_MANIFEST_HMAC_KEY=hmac-secret-99999',
      'https://api.telegram.org/bot123456789:ABCDEFGHijklmnopqrstuvwx12345/sendMessage',
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret-sess-id',
      'refresh_token=1//secret-refresh-token&code=4/secret-auth-code&chat_id=-100999888',
    ].join(' ');
    const redacted = redactReplicationSecrets(leaked);
    expect(redacted).not.toContain('super-secret-oci-12345');
    expect(redacted).not.toContain('hmac-secret-99999');
    expect(redacted).not.toContain('ABCDEFGHijklmnopqrstuvwx12345');
    expect(redacted).not.toContain('secret-sess-id');
    expect(redacted).not.toContain('secret-refresh-token');
    expect(redacted).not.toContain('secret-auth-code');
    expect(redacted).not.toContain('-100999888');
  });

  it('accepts opaque encrypted binary restic config and rejects 0-byte or oversized (>1 MiB) config', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir);
    const configPath = path.join(repoDir, 'config');

    // Real restic v2 config is opaque encrypted binary (non-JSON, ~155 bytes)
    const binaryConfig = crypto.randomBytes(155);
    fs.writeFileSync(configPath, binaryConfig);
    const ok = await verifyLocalResticRepoConsistency({ repoDir });
    const cfgObj = ok.objects.find((o: { path: string }) => o.path === 'config');
    expect(cfgObj).toBeDefined();
    expect(cfgObj.sizeBytes).toBe(155);
    expect(cfgObj.sha256).toBe(sha256Buffer(binaryConfig));

    // 0-byte config rejected
    fs.writeFileSync(configPath, Buffer.alloc(0));
    await expect(verifyLocalResticRepoConsistency({ repoDir })).rejects.toThrow(/INVALID_RESTIC_REPO/);

    // Oversized (> 1 MiB) config rejected
    fs.writeFileSync(configPath, Buffer.alloc(1024 * 1024 + 1, 0xaa));
    await expect(verifyLocalResticRepoConsistency({ repoDir })).rejects.toThrow(/INVALID_RESTIC_REPO/);
  });
});
describe('T20 Windows LAN pull and PowerShell task templates', () => {
  it('rejects cloud-synced paths, validates pinned SSH host keys, and builds hardened sftp args', () => {
    for (const bad of [
      'C:\\Users\\Alice\\OneDrive\\Backups',
      'C:\\Users\\Alice\\Google Drive\\Backups',
      'C:\\Users\\Alice\\Dropbox\\Backups',
      'C:\\Users\\Alice\\iCloudDrive\\Backups',
    ]) {
      expect(() => assertNotSyncedDestinationPath(bad, {})).toThrow(/SYNCED_DESTINATION_FORBIDDEN/);
    }
    expect(() => assertNotSyncedDestinationPath('D:\\CustomSync\\Backups', { OneDrive: 'D:\\CustomSync' }))
      .toThrow(/SYNCED_DESTINATION_FORBIDDEN/);

    const dir = makeTempDir();
    const kh = path.join(dir, 'known_hosts');
    const idFile = path.join(dir, 'id_ed25519');
    const batchFile = path.join(dir, 'batch');
    fs.writeFileSync(kh, '192.168.1.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISyntheticKey\n');
    fs.writeFileSync(idFile, 'synthetic-key');
    fs.writeFileSync(batchFile, 'ls\n');

    expect(verifyPinnedSshHostKey({ knownHostsPath: kh, host: '192.168.1.50' }).ok).toBe(true);
    expect(() => verifyPinnedSshHostKey({ knownHostsPath: kh, host: '192.168.1.99' })).toThrow(/SSH_HOST_KEY_NOT_PINNED/);

    const args = buildRestrictedSftpArgs({
      knownHostsPath: kh,
      identityFile: idFile,
      host: '192.168.1.50',
      batchFile,
    });
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('PasswordAuthentication=no');
    expect(args).toContain('ForwardAgent=no');
    expect(args).toContain('IdentitiesOnly=yes');
  });

  it('supports lockfile dedup, .part byte-range resume, offline catch-up, corruption rejection, and read-only HTTP', async () => {
    const dir = makeTempDir();
    const { repoDir, packDigests } = makeFakeResticRepo(dir, [
      { name: 'pack-big', content: Buffer.alloc(16_384, 0x5a) },
    ]);
    const exportDir = path.join(dir, 'export');
    const destDir = path.join(dir, 'lan-dest');
    const ledgerPath = path.join(dir, 'status.json');
    const hmacKey = 'synthetic-lan-hmac-key-0123456789';

    const pub = await publishLocalGeneration({
      repoDir,
      exportDir,
      backupSetId: 'set-lan-1',
      backupHostId: 'host-lan-1',
      sourceBackupId: 'bkp-lan-1',
      resticSnapshotId: '11223344',
      snapshotConsistentAt: '2026-11-01T00:00:00.000Z',
      appReleaseVersion: 'v0.1.0-test',
      gitRevision: '1234567890abcdef1234567890abcdef12345678',
      hmacKey,
    });

    const lanHttp = await startLanHttpSourceDouble(exportDir);
    try {
      // Read-only enforcement
      const putAttempt = await fetch(`${lanHttp.url}/repo/config`, { method: 'PUT', body: 'bad' });
      expect(putAttempt.status).toBe(405);
      expect(lanHttp.getMetrics().rejectWriteCount).toBe(1);

      // Lockfile prevents duplicate concurrent pull
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'pull.lock'), JSON.stringify({
        ownerId: 'other-run',
        pid: process.pid,
        host: os.hostname(),
        acquiredAtUtc: new Date().toISOString(),
      }));
      await expect(pullEncryptedBackupLan({
        destinationDir: destDir,
        allowTestPathOutsideSyncCheck: true,
        httpSourceUrl: lanHttp.url,
        hmacKey,
        requireHmac: true,
      })).rejects.toThrow(/LAN_PULL_ALREADY_RUNNING/);
      fs.unlinkSync(path.join(destDir, 'pull.lock'));

      // Offline simulation
      lanHttp.setOnline(false);
      await expect(pullEncryptedBackupLan({
        destinationDir: destDir,
        allowTestPathOutsideSyncCheck: true,
        httpSourceUrl: lanHttp.url,
        hmacKey,
        requireHmac: true,
      })).rejects.toThrow(/LAN_HTTP_FETCH_FAILED/);
      lanHttp.setOnline(true);

      // Corruption rejected before atomic rename
      const packRel = `repo/data/${packDigests[0].slice(0, 2)}/${packDigests[0]}`;
      lanHttp.corruptServedOnce(packRel);
      await expect(pullEncryptedBackupLan({
        destinationDir: destDir,
        allowTestPathOutsideSyncCheck: true,
        httpSourceUrl: lanHttp.url,
        hmacKey,
        requireHmac: true,
      })).rejects.toThrow(/LAN_OBJECT_INTEGRITY_FAILED/);
      expect(fs.existsSync(path.join(destDir, 'repo', 'data', packDigests[0].slice(0, 2), packDigests[0]))).toBe(false);

      // .part byte-range resume after interrupted transfer
      const fullPack = fs.readFileSync(path.join(exportDir, 'repo', 'data', packDigests[0].slice(0, 2), packDigests[0]));
      const partPath = path.join(destDir, 'repo', 'data', packDigests[0].slice(0, 2), `${packDigests[0]}.part`);
      fs.mkdirSync(path.dirname(partPath), { recursive: true });
      fs.writeFileSync(partPath, fullPack.subarray(0, 4096));

      const pullRes = await pullEncryptedBackupLan({
        destinationDir: destDir,
        allowTestPathOutsideSyncCheck: true,
        httpSourceUrl: lanHttp.url,
        hmacKey,
        requireHmac: true,
        statusLedgerPath: ledgerPath,
      });
      expect(pullRes.ok).toBe(true);
      expect(pullRes.generationId).toBe(pub.generationId);
      expect(pullRes.resumedObjects).toBe(1);
      expect(pullRes.verifiedReadData).toBe(false);

      // Second pull skips verified immutable objects
      const pullRes2 = await pullEncryptedBackupLan({
        destinationDir: destDir,
        allowTestPathOutsideSyncCheck: true,
        httpSourceUrl: lanHttp.url,
        hmacKey,
        requireHmac: true,
      });
      expect(pullRes2.skippedVerifiedObjects).toBe(pub.objectCount);
      expect(pullRes2.downloadedObjects).toBe(0);
    } finally {
      await lanHttp.close();
    }
  });

  it('validates Windows Task Scheduler XML (-DryRun, disabled by default) and NTFS ACL helper on win32', () => {
    if (process.platform !== 'win32') return;
    const dir = makeTempDir();
    const xmlPath = path.join(dir, 'task.xml');
    const regScript = path.join(REPO_ROOT, 'ops/windows/register-backup-pull-task.ps1');

    const dry = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', regScript, '-DryRun', '-OutputXmlPath', xmlPath,
    ], { encoding: 'utf8', windowsHide: true });
    expect(dry.status).toBe(0);
    const xml = fs.readFileSync(xmlPath, 'utf16le');
    expect(xml).toContain('<Enabled>false</Enabled>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>');
    expect(xml).toContain('<RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>');
    expect(xml).toContain('<Interval>PT6H</Interval>');

    // Real disposable NTFS ACL test invoking Set-BackupDestinationAcl from register-backup-pull-task.ps1
    const aclDir = path.join(dir, 'acl-target');
    const currentUser = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    const psCmd = `
      $ErrorActionPreference = 'Stop'
      $ast = [System.Management.Automation.Language.Parser]::ParseFile('${regScript.replace(/'/g, "''")}', [ref]$null, [ref]$null)
      $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Set-BackupDestinationAcl' }, $true)
      Invoke-Expression $fn.Extent.Text
      Set-BackupDestinationAcl -Path '${aclDir.replace(/'/g, "''")}' -AuthorizedUser '${currentUser.replace(/'/g, "''")}' | Out-Null
      icacls '${aclDir.replace(/'/g, "''")}'
    `;
    const aclRes = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(aclRes.status).toBe(0);
    expect(aclRes.stdout).not.toMatch(/\bEveryone:/i);
    expect(aclRes.stdout).not.toMatch(/\bBUILTIN\\Users:/i);
    expect(aclRes.stdout).toMatch(/SYSTEM:/i);
  });
});

describe('T20 Cloudflare Worker OCI -> Drive copier', () => {
  it('exposes zero public HTTP route, rejects forbidden secrets, and respects RESTORE_MODE', async () => {
    const res = await workerDefault.fetch();
    expect(res.status).toBe(404);

    const disabledWorker = await runOciToDriveSync({});
    expect(disabledWorker.status).toBe('BLOCKED');
    expect(disabledWorker.errorCode).toBe('WORKER_SYNC_DISABLED');

    const blockedSecret = await runOciToDriveSync({ WORKER_SYNC_ENABLED: 'true', RESTIC_PASSWORD: 'never-allow-this-in-worker' });
    expect(blockedSecret.status).toBe('BLOCKED');
    expect(blockedSecret.errorCode).toBe('FORBIDDEN_DECRYPTION_SECRET_IN_WORKER');

    const blockedRestore = await runOciToDriveSync({
      WORKER_SYNC_ENABLED: 'true',
      RESTORE_MODE: 'true',
      DRIVE_ROOT_FOLDER_ID: 'folder_1234',
    });
    expect(blockedRestore.status).toBe('BLOCKED');
    expect(blockedRestore.errorCode).toBe('RESTORE_MODE_ACTIVE');
  });

  it('copies across bounded multi-tick subrequest budget, handles 410/429/5xx/401/403/checksum mismatch, and preserves prior gen after OCI wipe', async () => {
    const dir = makeTempDir();
    const pack1 = Buffer.alloc(600 * 1024, 0x31);
    const { repoDir } = makeFakeResticRepo(dir, [{ name: 'p1', content: pack1 }]);
    const exportDir = path.join(dir, 'export');
    const hmacKey = 'synthetic-worker-hmac-0123456789abcdef';

    const gen1 = await publishLocalGeneration({
      repoDir,
      exportDir,
      generationId: 'gen-20261101T000000Z-00000001',
      backupSetId: 'set-w-1',
      backupHostId: 'host-w-1',
      sourceBackupId: 'bkp-w-1',
      resticSnapshotId: 'aaaabbbb',
      snapshotConsistentAt: '2026-11-01T00:00:00.000Z',
      createdAtUtc: '2026-11-01T00:01:00.000Z',
      appReleaseVersion: 'v0.1.0-test',
      gitRevision: '1234567890abcdef1234567890abcdef12345678',
      hmacKey,
    });

    const writerKey = { accessKeyId: 'w-key', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const readerKey = { accessKeyId: 'r-key', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey, readerKey });
    const drive = await startGoogleDriveDouble({ driveRootFolderId: 'diwanRootFolder01', quotaBytes: 50_000_000 });
    const telegram = await startTelegramSink();
    drive.setForbiddenSecrets(['super-secret-restic-pw', 'super-secret-escrow-pw', 'super-secret-identity-key']);

    try {
      await replicateGenerationToOci({
        ociConfig: {
          namespace: 'ns1',
          bucketName: oci.bucket,
          region: 'me-jeddah-1',
          identityRole: 'backup-writer',
          endpointOverride: oci.url,
          allowLoopbackEndpoint: true,
        },
        accessKeyId: writerKey.accessKeyId,
        secretAccessKey: writerKey.secretAccessKey,
        exportDir,
        generationId: gen1.generationId,
        hmacKey,
        requireHmac: true,
        cloudReplicationEnabled: true,
        tenancyTier: 'ALWAYS_FREE_ONLY',
        paygUpgraded: false,
        usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }),
      });

      // Enforce arbitrary parent folder rejection directly on Drive double
      const tokRes = await fetch(drive.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'r' }).toString(),
      });
      const tok = ((await tokRes.json()) as { access_token: string }).access_token;
      const badParent = await fetch(`${drive.uploadBaseUrl}/files?uploadType=resumable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'X-Upload-Content-Length': '10' },
        body: JSON.stringify({ name: 'bad', parents: ['otherFolder999'] }),
      });
      expect(badParent.status).toBe(403);

      // Strongly consistent Durable Object coordinator (in-memory test double)
      let coordinator = createInMemorySyncCoordinator();
      const baseEnv = {
        WORKER_SYNC_ENABLED: 'true',
        ALLOW_LOOPBACK_ENDPOINTS: 'true',
        OCI_REGION: 'me-jeddah-1',
        OCI_NAMESPACE: 'ns1',
        OCI_BUCKET_NAME: oci.bucket,
        OCI_ENDPOINT_OVERRIDE: oci.url,
        OCI_ACCESS_KEY_ID: readerKey.accessKeyId,
        OCI_SECRET_KEY: readerKey.secretAccessKey,
        GOOGLE_TOKEN_ENDPOINT: drive.tokenEndpoint,
        GOOGLE_DRIVE_API_BASE_URL: drive.apiBaseUrl,
        GOOGLE_DRIVE_UPLOAD_BASE_URL: drive.uploadBaseUrl,
        GOOGLE_CLIENT_ID: 'synth-client-id',
        GOOGLE_CLIENT_SECRET: 'synth-client-secret',
        GOOGLE_REFRESH_TOKEN: 'synth-refresh-token',
        DRIVE_ROOT_FOLDER_ID: drive.driveRootFolderId,
        MAX_SUBREQUESTS_PER_RUN: '12',
        CHUNK_SIZE_BYTES: String(256 * 1024),
        REQUIRE_MANIFEST_HMAC: 'true',
        REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
        TELEGRAM_ALERTS_ENABLED: 'true',
        TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHijklmnopqrstuvwx12345',
        TELEGRAM_CHAT_ID: '-100555666',
        TELEGRAM_API_BASE_URL: telegram.url,
      };

      // Inject one transient 429 on OCI GET & one 503 on Drive upload init -> retries succeed
      oci.injectStatusOnce('GET', '/repo/', 429);
      drive.injectStatusOnce('POST', '/upload/drive/v3/files', 503);

      // Run bounded ticks until COMPLETE
      let lastRes;
      let ticks = 0;
      while (ticks < 20) {
        ticks += 1;
        lastRes = await runOciToDriveSync(baseEnv, { coordinator, sleepFn: async () => {} });
        expect(lastRes.subrequestsUsed).toBeLessThanOrEqual(12);
        if (lastRes.status === 'COMPLETE') break;
        expect(lastRes.status).toBe('IN_PROGRESS');
      }
      expect(lastRes?.status).toBe('COMPLETE');
      expect(ticks).toBeGreaterThan(1); // multi-tick resumable proof

      // Re-run with fresh coordinator -> verifies all existing files via Drive listing, 0 creates
      coordinator = createInMemorySyncCoordinator();
      const dupRes = await runOciToDriveSync({ ...baseEnv, MAX_SUBREQUESTS_PER_RUN: '36' }, { coordinator, sleepFn: async () => {} });
      expect(dupRes.status).toBe('COMPLETE');
      expect(dupRes.uploadedObjects).toBe(0);
      expect(dupRes.driveCreateRequests).toBe(0);

      // Prepare Gen 2 with a new pack so we can test 410 expired session, checksum mismatch, 403 quota, and 401 auth revoked
      const priorFileCount = drive.files.size;
      const pack2 = Buffer.alloc(300 * 1024, 0x32);
      const d2 = sha256Buffer(pack2);
      fs.mkdirSync(path.join(repoDir, 'data', d2.slice(0, 2)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'data', d2.slice(0, 2), d2), pack2);
      const gen2 = await publishLocalGeneration({
        repoDir,
        exportDir,
        generationId: 'gen-20261102T000000Z-00000002',
        previousGenerationId: gen1.generationId,
        backupSetId: 'set-w-1',
        backupHostId: 'host-w-1',
        sourceBackupId: 'bkp-w-2',
        resticSnapshotId: 'ccccdddd',
        snapshotConsistentAt: '2026-11-02T00:00:00.000Z',
        createdAtUtc: '2026-11-02T00:01:00.000Z',
        appReleaseVersion: 'v0.1.0-test',
        gitRevision: '1234567890abcdef1234567890abcdef12345678',
        hmacKey,
      });
      await replicateGenerationToOci({
        ociConfig: {
          namespace: 'ns1',
          bucketName: oci.bucket,
          region: 'me-jeddah-1',
          identityRole: 'backup-writer',
          endpointOverride: oci.url,
          allowLoopbackEndpoint: true,
        },
        accessKeyId: writerKey.accessKeyId,
        secretAccessKey: writerKey.secretAccessKey,
        exportDir,
        generationId: gen2.generationId,
        hmacKey,
        requireHmac: true,
        cloudReplicationEnabled: true,
        tenancyTier: 'ALWAYS_FREE_ONLY',
        paygUpgraded: false,
        usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }),
      });

      // Expired resumable upload session (410) on new pack cleanly resets checkpoint
      coordinator = createInMemorySyncCoordinator();
      drive.expireSessionOnce();
      const expRes = await runOciToDriveSync({ ...baseEnv, MAX_SUBREQUESTS_PER_RUN: '36' }, { coordinator, sleepFn: async () => {} });
      expect(expRes.status).toBe('IN_PROGRESS');
      expect(expRes.errorCode).toBe('DRIVE_SESSION_EXPIRED_RESET');

      // Drive checksum mismatch cleans up ONLY the single bad file ID
      coordinator = createInMemorySyncCoordinator();
      drive.injectCorruptChecksumOnce();
      const badShaRes = await runOciToDriveSync({ ...baseEnv, MAX_SUBREQUESTS_PER_RUN: '36' }, { coordinator, sleepFn: async () => {} });
      expect(['FAILED', 'DEGRADED']).toContain(badShaRes.status);
      expect(badShaRes.errorCode).toBe('DRIVE_CHECKSUM_MISMATCH');
      expect(drive.deletedFileIds.length).toBe(1);
      expect(drive.files.size).toBe(priorFileCount);

      // 403 storageQuotaExceeded -> ZERO deletions + alert
      drive.setQuotaBytes(drive.getMetrics().usedBytes + 10);
      coordinator = createInMemorySyncCoordinator();
      const quotaRes = await runOciToDriveSync({ ...baseEnv, MAX_SUBREQUESTS_PER_RUN: '36' }, { coordinator, sleepFn: async () => {} });
      expect(quotaRes.status).toBe('QUOTA_EXCEEDED');
      expect(drive.deletedFileIds.length).toBe(1);

      // 401 invalid_grant -> AUTH_REVOKED + ZERO deletions + alert
      drive.revokeAuth(true);
      coordinator = createInMemorySyncCoordinator();
      const authRes = await runOciToDriveSync({ ...baseEnv, MAX_SUBREQUESTS_PER_RUN: '36' }, { coordinator, sleepFn: async () => {} });
      expect(authRes.status).toBe('AUTH_REVOKED');
      expect(drive.deletedFileIds.length).toBe(1);

      // Wipe OCI completely -> prior Gen 1 remains intact on Google Drive via production HTTP adapter!
      oci.wipeAllObjects();
      drive.revokeAuth(false);
      const driveAdapter = createGoogleDriveRecoveryAdapter({
        allowLoopbackEndpoints: true,
        tokenEndpoint: drive.tokenEndpoint,
        driveApiBaseUrl: drive.apiBaseUrl,
        clientId: 'synth-client-id',
        clientSecret: 'synth-client-secret',
        refreshToken: 'synth-refresh-token',
        driveRootFolderId: drive.driveRootFolderId,
      });
      const gensOnDrive = await driveAdapter.listCompletedGenerations();
      expect(gensOnDrive).toContain(gen1.generationId);
      expect(drive.secretLeakViolations).toEqual([]);
      expect(telegram.messages.length).toBeGreaterThanOrEqual(1);
      expect(telegram.assertNoLeaks(['synth-refresh-token', 'ABCDEFGHijklmnopqrstuvwx12345']).ok).toBe(true);
    } finally {
      await oci.close();
      await drive.close();
      await telegram.close();
    }
  });
});

describe('T20 Google OAuth bootstrap, Africa/Cairo scheduler, Telegram alerts, and templates', () => {
  it('enforces PKCE S256, drive.file scope, encrypted bundle round-trip, tamper rejection, and 7-day warning', async () => {
    const pkce = createPkcePair();
    expect(pkce.codeChallengeMethod).toBe('S256');
    expect(() => buildGoogleOAuthAuthorizeUrl({
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:43210/callback',
      state: 'st1',
      codeChallenge: pkce.codeChallenge,
      scope: 'https://www.googleapis.com/auth/drive',
    })).toThrow(/OAUTH_SCOPE_VIOLATION/);

    const bundle = encryptOAuthTokenBundle({
      passphrase: 'strong-synth-passphrase-1234',
      payload: {
        clientId: 'cid-1',
        clientSecret: 'csec-1',
        refreshToken: 'ref-1',
        driveRootFolderId: 'folder-abc',
        consentMode: 'testing',
      },
    });
    const decoded = decryptOAuthTokenBundle({ bundle, passphrase: 'strong-synth-passphrase-1234' });
    expect(decoded.refreshToken).toBe('ref-1');
    expect(decoded.scope).toBe(DRIVE_FILE_SCOPE);
    expect(() => decryptOAuthTokenBundle({ bundle, passphrase: 'wrong-synth-passphrase-9999' }))
      .toThrow(/OAUTH_BUNDLE_DECRYPTION_FAILED/);

    const drive = await startGoogleDriveDouble({ driveRootFolderId: 'unused-root' });
    try {
      const res = await runGoogleOAuthLoopbackBootstrap({
        clientId: 'cid-1',
        clientSecret: 'csec-1',
        passphrase: 'strong-synth-passphrase-1234',
        consentMode: 'testing',
        tokenEndpoint: drive.tokenEndpoint,
        driveApiBaseUrl: drive.apiBaseUrl,
        authorizeHandler: async ({ state }: { state: string }) => ({ state, code: 'synth-code' }),
      });
      expect(res.ok).toBe(true);
      expect(res.warnings.some((w: string) => w.includes('7 days'))).toBe(true);
    } finally {
      await drive.close();
    }
  });

  it('handles Africa/Cairo DST transitions, alert cooldown/recovery, and sanitized Telegram delivery', async () => {
    // Spring-forward gap in Africa/Cairo (2026-04-24 00:00 EET -> 01:00 EEST)
    const beforeSpring = getCairoScheduleSlot('2026-04-23T21:59:00.000Z', 'local_6h');
    const afterSpring = getCairoScheduleSlot('2026-04-23T22:01:00.000Z', 'local_6h');
    expect(beforeSpring.cairoHour).toBe(23);
    expect(afterSpring.cairoHour).toBe(1);

    // Fall-back repeated hour in Africa/Cairo (2026-10-29 23:00-23:59 EEST/EET)
    const fall1 = getCairoScheduleSlot('2026-10-29T20:15:00.000Z', 'local_6h');
    const fall2 = getCairoScheduleSlot('2026-10-29T21:15:00.000Z', 'local_6h');
    expect(fall1.slotId).toBe(fall2.slotId);
    expect(evaluateScheduleDue({ utcNow: '2026-10-29T21:15:00.000Z', completedSlotIds: [fall1.slotId] }).due).toBe(false);

    // Cross-module compatibility: every schedule kind's slotId must be accepted by buildGenerationManifest & validateGenerationManifest
    for (const kind of ['local_6h', 'windows_lan_6h', 'oci_daily', 'drive_worker_daily'] as const) {
      const slot = getCairoScheduleSlot('2026-11-01T01:00:00.000Z', kind);
      const manifest = buildGenerationManifest({
        generationId: 'gen-20261101T010000Z-abcdef01',
        backupSetId: 'drill:local:t20',
        backupHostId: 'host-slot-check',
        sourceBackupId: 'bkp-slot-01',
        resticSnapshotId: '12345678',
        snapshotConsistentAt: '2026-11-01T01:00:00.000Z',
        createdAtUtc: '2026-11-01T01:01:00.000Z',
        cairoScheduleSlot: slot.slotId,
        appReleaseVersion: 'v0.1.0-test',
        gitRevision: '1234567890abcdef1234567890abcdef12345678',
        objects: [{
          path: 'config',
          category: 'config',
          immutable: true,
          sizeBytes: 155,
          sha256: sha256Buffer(Buffer.alloc(155, 0x11)),
        }],
      });
      const validated = validateGenerationManifest(manifest);
      expect(validated.cairoScheduleSlot).toBe(slot.slotId);
    }

    const ledger = createEmptyStatusLedger({ now: '2026-11-01T00:00:00.000Z' });
    const failing = updateTargetStatus(ledger, 'oci_object_storage', {
      lastStatus: 'FAILED',
      errorCode: 'S3_ACCESS_DENIED',
    }, { now: '2026-11-01T00:00:00.000Z' });
    const firstEval = evaluateReplicationAlerts({ ledger: failing, now: '2026-11-01T00:00:00.000Z', cooldownSeconds: 1800 });
    expect(firstEval.toSend.some((a: { code: string }) => a.code === 'REPLICA_DELIVERY_FAILED')).toBe(true);

    const dedupEval = evaluateReplicationAlerts({
      ledger: failing,
      now: '2026-11-01T00:05:00.000Z',
      cooldownSeconds: 1800,
      alertState: firstEval.nextAlertState,
    });
    expect(dedupEval.toSend.length).toBe(0);

    const healthy = updateTargetStatus(
      updateTargetStatus(ledger, 'local', { lastDeliveredAt: '2026-11-01T00:00:00.000Z', lastDeliveredSnapshotAt: '2026-11-01T00:00:00.000Z', lastStatus: 'HEALTHY' }, { now: '2026-11-01T00:00:00.000Z' }),
      'oci_object_storage',
      { lastDeliveredAt: '2026-11-01T00:00:00.000Z', lastDeliveredSnapshotAt: '2026-11-01T00:00:00.000Z', lastStatus: 'HEALTHY' },
      { now: '2026-11-01T00:00:00.000Z' }
    );
    const recEval = evaluateReplicationAlerts({
      ledger: healthy,
      now: '2026-11-01T00:10:00.000Z',
      alertState: firstEval.nextAlertState,
    });
    expect(recEval.toSend.some((a: { code: string }) => a.code === 'REPLICATION_RECOVERED')).toBe(true);

    // Telegram disabled by default and blocked under RESTORE_MODE
    expect((await sendTelegramAlert({ alert: { code: 'REPLICA_STALE', target: 'oci_object_storage' }, env: {} })).sent).toBe(false);
    await expect(sendTelegramAlert({
      alert: { code: 'REPLICA_STALE', target: 'oci_object_storage' },
      env: { RESTORE_MODE: 'true', TELEGRAM_ALERTS_ENABLED: 'true' },
    })).rejects.toThrow(/RESTORE_MODE_ACTIVE/);

    const sink = await startTelegramSink();
    try {
      const sent = await sendTelegramAlert({
        alert: {
          code: 'CAPACITY_CEILING_EXCEEDED',
          target: 'oci_object_storage',
          errorCode: 'BUDGET_OCI_STORAGE_EXCEEDED',
          timestampUtc: '2026-11-01T00:00:00.000Z',
          // Inject forbidden fields to confirm sanitizer drops them
          clientName: 'موكل سري جداً',
          matterTitle: 'قضية خاصة',
        },
        env: {
          TELEGRAM_ALERTS_ENABLED: 'true',
          TELEGRAM_BOT_TOKEN: '987654321:ZYXWVUTSRQPONMLKJIHGFEDCBA123',
          TELEGRAM_CHAT_ID: '-100123456',
        },
        telegramApiBaseUrl: sink.url,
      });
      expect(sent.sent).toBe(true);
      expect(sink.assertNoLeaks(['موكل سري جداً', 'قضية خاصة', 'ZYXWVUTSRQPONMLKJIHGFEDCBA123']).ok).toBe(true);
    } finally {
      await sink.close();
    }
  });

  it('verifies OCI, Worker, and Linux example templates enforce safe disabled defaults', () => {
    const iam = fs.readFileSync(path.join(REPO_ROOT, 'ops/oci/iam-policies.example.txt'), 'utf8');
    const allowLines = iam.split(/\r?\n/).filter((l) => l.trim().startsWith('Allow '));
    const writerLines = allowLines.filter((l) => l.includes('diwan-backup-writers'));
    expect(writerLines.length).toBeGreaterThan(0);
    expect(writerLines.some((l) => l.includes('OBJECT_READ'))).toBe(false);
    expect(writerLines.some((l) => l.includes('OBJECT_DELETE'))).toBe(false);
    expect(writerLines.some((l) => l.includes('OBJECT_OVERWRITE'))).toBe(false);
    expect(allowLines.some((l) => l.includes('OBJECT_DELETE'))).toBe(false);
    expect(allowLines.some((l) => l.includes('OBJECT_OVERWRITE'))).toBe(false);

    const retention = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/oci/retention-strategy.example.json'), 'utf8'));
    expect(retention.scope).toBe('bucket');
    expect(retention.locked).toBe(false);
    expect(retention.ownerExplicitIrreversibleLockApproval).toBe(false);

    const wrangler = fs.readFileSync(path.join(REPO_ROOT, 'ops/cloudflare/oci-to-drive-worker/wrangler.toml.example'), 'utf8');
    expect(wrangler).toContain('workers_dev = false');
    expect(wrangler).toContain('OCI_REGION = "me-jeddah-1"');
    expect(wrangler).toContain('TELEGRAM_ALERTS_ENABLED = "false"');
    expect(wrangler).toContain('SYNC_COORDINATOR');
    expect(wrangler).toContain('BackupSyncCoordinator');
    expect(wrangler).not.toContain('[[kv_namespaces]]');
    expect(wrangler).not.toMatch(/^\s*crons\s*=/m);
    expect(wrangler).not.toMatch(/^\s*\[\[r2_buckets\]\]/m);

    const sftpConf = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-backup-sftp.conf.example'), 'utf8');
    expect(sftpConf).toContain('ForceCommand internal-sftp -R');
    expect(sftpConf).toContain('PasswordAuthentication no');

    const localTimer = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-local-backup.timer.example'), 'utf8');
    expect(localTimer).toContain('Africa/Cairo');
    const ociTimer = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-oci-export.timer.example'), 'utf8');
    expect(ociTimer).toContain('Africa/Cairo');
  });
});
describe('R1-01 OCI live integrity verification, repair, and budget reconciliation', () => {
  const hmacKey = 'r1-01-hmac-key-0123456789abcdef';
  const relVer = 'v0.1.0-r1';
  const gitRev = 'abcdef1234567890abcdef1234567890abcdef12';

  function makePackRepo(root: string, packCount: number) {
    const packs = Array.from({ length: packCount }, (_, i) => ({
      name: `pack-${i}`,
      content: Buffer.alloc(32 * 1024, (i + 1) & 0xff),
    }));
    return makeFakeResticRepo(root, packs);
  }

  it('keeps a 48h recovery point overdue after repeated successful OCI deliveries and a failed publisher', async () => {
    const dir = makeTempDir();
    const { repoDir } = makePackRepo(dir, 1);
    const exportDir = path.join(dir, 'export');
    const statusLedgerPath = path.join(dir, 'status.json');
    const snapshot = '2026-11-01T00:00:00.000Z';
    const wk = { accessKeyId: 'synthetic-w', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'synthetic-r', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    try {
      const gen = await publishLocalGeneration({
        repoDir, exportDir, backupSetId: 'drill:local:t20', backupHostId: 'h1',
        sourceBackupId: 'bkp-a1', resticSnapshotId: '11111111', snapshotConsistentAt: snapshot,
        appReleaseVersion: relVer, gitRevision: gitRev, hmacKey, statusLedgerPath,
      });
      for (const hour of [0, 1]) {
        const now = new Date(Date.parse(snapshot) + (48 + hour) * 3600000).toISOString();
        const result = await replicateGenerationToOci({
          ociConfig: { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1',
            identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true },
          ...wk, exportDir, generationId: gen.generationId, hmacKey, requireHmac: true,
          statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY',
          paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: now }), now: () => now,
        });
        expect(result.ok).toBe(true);
        const ledger = readStatusLedger(statusLedgerPath);
        expect(ledger.targets.local.lastDeliveredSnapshotAt).toBe(snapshot);
        const failed = updateTargetStatus(ledger, 'local', { lastStatus: 'FAILED' }, { now });
        expect(failed.targets.oci_object_storage).toMatchObject({
          lastDeliveredAt: now, lastDeliveredSnapshotAt: snapshot, ageHours: 48 + hour,
          deliveryAgeHours: 0, stale: true, currentHealth: 'DEGRADED', verifiedReadData: false,
        });
        expect(evaluateReplicationAlerts({ ledger: failed, now }).toSend).toContainEqual(
          expect.objectContaining({ code: 'REPLICA_STALE', target: 'oci_object_storage' })
        );
      }
    } finally {
      await oci.close();
    }
  });

  it('treats legacy delivery-only records as unknown and preserves the last snapshot on blocks', () => {
    const now = '2026-11-03T00:00:00.000Z';
    const target = 'oci_object_storage';
    const old = createEmptyStatusLedger({ now });
    const entry = (old.targets as Record<string, Record<string, unknown>>)[target]!;
    Object.assign(entry, { lastDeliveredAt: now, stale: false });
    Reflect.deleteProperty(entry, 'lastDeliveredSnapshotAt');
    const file = path.join(makeTempDir(), 'legacy.json');
    fs.writeFileSync(file, JSON.stringify(old));
    const legacy = readStatusLedger(file);
    expect(evaluateTargetFreshness(legacy, target, { now: new Date(now) })).toMatchObject({
      ageHours: null, deliveryAgeHours: 0, stale: true,
    });
    const snapshot = '2026-11-02T00:00:00.000Z';
    const good = updateTargetStatus(legacy, target, {
      lastStatus: 'HEALTHY', lastDeliveredAt: now, lastDeliveredSnapshotAt: snapshot,
    }, { now });
    expect(evaluateTargetFreshness(good, target, { now: new Date(now) }).stale).toBe(false);
    for (const lastStatus of ['FAILED', 'INTEGRITY_BLOCKED', 'BUDGET_BLOCKED', 'DISABLED']) {
      const failed = updateTargetStatus(good, target, {
        lastStatus, lastDeliveredAt: null, lastDeliveredSnapshotAt: now, stale: false, ageHours: 0,
      }, { now: '2026-11-03T00:00:00.001Z' });
      expect(failed.targets[target]).toMatchObject({ lastDeliveredAt: now, lastDeliveredSnapshotAt: snapshot, stale: true });
    }
    const skew = updateTargetStatus(good, target, {
      lastStatus: 'HEALTHY', lastDeliveredAt: now, lastDeliveredSnapshotAt: '2026-11-03T01:00:00.000Z',
    }, { now });
    expect(evaluateTargetFreshness(skew, target, { now: new Date(now) })).toMatchObject({ stale: true, clockSkewDetected: true });
  });

  it('bounds inventory memory for 64 MiB of unchanged packs and rechecks the selected upload after LIST', async () => {
    const dir = makeTempDir();
    const { repoDir } = makePackRepo(dir, 1);
    const exportDir = path.join(dir, 'export');
    const remote = new Map<string, { key: string; etag: string; sizeBytes: number; metadata: { sha256: string } }>();
    const pack = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < 32; ++i) {
      pack.writeInt32LE(i);
      const sha256 = sha256Buffer(pack);
      const subdir = sha256.slice(0, 2);
      fs.mkdirSync(path.join(repoDir, 'data', subdir), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'data', subdir, sha256), pack);
      const key = 'repo/data/' + subdir + '/' + sha256;
      remote.set(key, { key, etag: crypto.createHash('md5').update(pack).digest('hex'),
        sizeBytes: pack.length, metadata: { sha256 } });
    }
    const gen = await publishLocalGeneration({
      repoDir, exportDir, backupSetId: 'drill:local:t20', backupHostId: 'h1',
      sourceBackupId: 'bkp-a1', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z',
      appReleaseVersion: relVer, gitRevision: gitRev,
    });
    let mutate = false;
    let atList = 0;
    const puts: string[] = [];
    const client = {
      getMetrics: () => ({ apiRequests: { total: 0 }, uploadBytes: 0, downloadBytes: 0, retryCount: 0 }),
      listObjectsV2: async () => {
        atList = process.memoryUsage().arrayBuffers;
        if (mutate) {
          const config = path.join(exportDir, 'repo', 'config');
          fs.writeFileSync(config, Buffer.alloc(fs.statSync(config).size, 1));
        }
        return { contents: Array.from(remote.values()), isTruncated: false };
      },
      headObject: async (key: string) => ({ exists: true, ...remote.get(key) }),
      putObject: async (key: string, bytes: Buffer) => {
        puts.push(key);
        return { etag: crypto.createHash('md5').update(bytes).digest('hex') };
      },
    };
    const run = () => replicateGenerationToOci({
      ociConfig: { namespace: 'ns1', bucketName: 'synthetic-test', region: 'me-jeddah-1', identityRole: 'backup-writer' },
      exportDir, generationId: gen.generationId, s3Client: client, cloudReplicationEnabled: true,
      tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot(),
      now: () => '2026-11-01T00:00:00.000Z',
    });
    const initial = process.memoryUsage().arrayBuffers;
    const result = await run();
    expect(result.ok).toBe(true);
    expect(atList - initial).toBeLessThan(16 * 1024 * 1024);
    expect(result.headVerifiedObjects).toBe(32);
    expect(puts.some(key => remote.has(key))).toBe(false);
    expect(puts.at(-1)).toMatch(/COMPLETE\.json$/);
    puts.length = 0;
    mutate = true;
    await expect(run()).rejects.toThrow(/LOCAL_OBJECT_INTEGRITY_FAILED/);
    expect(puts.some(key => key.endsWith('/config') || key.endsWith('/COMPLETE.json'))).toBe(false);
  }, 30_000);

  for (const packCount of [1, 12]) {
    it(`repairs a deleted immutable pack on warm cache (${packCount}-pack) and publishes Gen B`, async () => {
      const dir = makeTempDir();
      const { repoDir, packDigests } = makePackRepo(dir, packCount);
      const exportDir = path.join(dir, 'export');
      const cachePath = path.join(dir, 'cache.json');
      const budgetLedgerPath = path.join(dir, 'budget.json');
      const statusLedgerPath = path.join(dir, 'status.json');
      const wk = { accessKeyId: 'w-r1', secretAccessKey: crypto.randomBytes(16).toString('hex') };
      const rk = { accessKeyId: 'r-r1', secretAccessKey: crypto.randomBytes(16).toString('hex') };
      const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
      const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
      const snap = () => makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() });

      try {
        const genA = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000000a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'bkp-a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
        const expA = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genA.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, budgetLedgerPath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });
        expect(expA.ok).toBe(true);

        // Simulate external deletion of 1 referenced pack while keeping warm cache
        const missingKey = `repo/data/${packDigests[0].slice(0, 2)}/${packDigests[0]}`;
        expect(oci.deleteObject(missingKey)).toBe(true);
        expect(oci.objects.has(missingKey)).toBe(false);

        const snap2 = Buffer.from(`snap-genB-${packCount}`);
        fs.writeFileSync(path.join(repoDir, 'snapshots', sha256Buffer(snap2)), snap2);
        const genB = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261102T000000Z-0000000b', previousGenerationId: genA.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'bkp-b', resticSnapshotId: '22222222', snapshotConsistentAt: '2026-11-02T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });

        const expB = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, budgetLedgerPath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });
        expect(expB.ok).toBe(true);
        expect(expB.repairedObjects).toBe(1);
        expect(oci.objects.has(missingKey)).toBe(true);
        expect(oci.objects.has(`generations/${genB.generationId}/COMPLETE.json`)).toBe(true);

        // Reconcile budget ledger actuals against measured LIST+HEAD+GET+PUT
        const bLedger = readBudgetLedger(budgetLedgerPath);
        const lastActual = bLedger.actuals[bLedger.actuals.length - 1];
        expect(lastActual.actualApiRequests).toBe(expB.apiRequestsUsed);
        expect(lastActual.breakdown.list + lastActual.breakdown.head + lastActual.breakdown.get + lastActual.breakdown.put).toBe(expB.apiRequestsUsed);
      } finally {
        await oci.close();
      }
    });
  }

  it('fails closed on same-size wrong content, truncated list, bad HEAD metadata, metadata 412 conflict, and 403/409 errors', async () => {
    const dir = makeTempDir();
    const { repoDir, packDigests } = makePackRepo(dir, 2);
    const exportDir = path.join(dir, 'export');
    const cachePath = path.join(dir, 'cache.json');
    const statusLedgerPath = path.join(dir, 'status.json');
    const wk = { accessKeyId: 'w-r1f', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r1f', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    const snap = () => makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() });

    try {
      const genA = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-000000a1', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'bkp-a1', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genA.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });
      const goodLedger = readStatusLedger(statusLedgerPath);
      const goodDeliveredAt = goodLedger.targets.oci_object_storage.lastDeliveredAt;

      // 1. Same-size wrong content -> INTEGRITY_BLOCKED, NO Gen B COMPLETE.json, preserves lastKnownGoodGenerationId & lastDeliveredAt
      const targetKey = `repo/data/${packDigests[0].slice(0, 2)}/${packDigests[0]}`;
      oci.replaceObjectSameSizeWrongContent(targetKey);
      const snapB = Buffer.from('snap-genB-bad');
      fs.writeFileSync(path.join(repoDir, 'snapshots', sha256Buffer(snapB)), snapB);
      const genB = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261102T000000Z-000000b1', previousGenerationId: genA.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'bkp-b1', resticSnapshotId: '22222222', snapshotConsistentAt: '2026-11-02T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/REMOTE_OBJECT_INTEGRITY_CONFLICT/);
      expect(oci.objects.has(`generations/${genB.generationId}/COMPLETE.json`)).toBe(false);
      const blockedLedger = readStatusLedger(statusLedgerPath);
      expect(blockedLedger.targets.oci_object_storage.currentHealth).toBe('INTEGRITY_BLOCKED');
      expect(blockedLedger.targets.oci_object_storage.lastKnownGoodGenerationId).toBe(genA.generationId);
      expect(blockedLedger.targets.oci_object_storage.lastDeliveredAt).toBe(goodDeliveredAt);
      expect(blockedLedger.targets.oci_object_storage.verifiedReadData).toBe(false);

      // Restore valid object via delete + next healthy run
      oci.deleteObject(targetKey);
      // 2. Truncated pagination fails closed
      oci.injectTruncatedPaginationOnce();
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/OCI_LIST_PAGINATION_ERROR/);

      // 3. Bad x-amz-meta-sha256 / integrity-sig on uncached object (cold cache) fails closed on HeadObject
      const secondKey = `repo/data/${packDigests[1].slice(0, 2)}/${packDigests[1]}`;
      oci.injectMetadataHeaderOverride(secondKey, { sha256: '0'.repeat(64) });
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: path.join(dir, 'cold-cache.json'), statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/REMOTE_OBJECT_INTEGRITY_CONFLICT/);
      oci.injectMetadataHeaderOverride(secondKey, {});

      // 4. Conflicting 412 on manifest.json fails closed with REMOTE_METADATA_CONFLICT
      const badManKey = `generations/${genB.generationId}/manifest.json`;
      oci.objects.set(badManKey, { key: badManKey, body: Buffer.from('{"corrupt":true}'), contentType: 'application/json', etag: '0'.repeat(32), metadata: {}, lastModified: new Date().toISOString(), retained: false });
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/REMOTE_METADATA_CONFLICT/);
      oci.deleteObject(badManKey);

      // 5. 403 / 409 responses on PUT fail closed cleanly (delete targetKey again since step 4 repaired it before manifest 412!)
      oci.deleteObject(targetKey);
      oci.injectStatusOnce('PUT', '/repo/data/', 403);
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/S3_ACCESS_DENIED/);
      oci.injectStatusOnce('PUT', '/repo/data/', 409);
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/OBJECT_LOCKED_BY_RETENTION_POLICY/);

      // 6. Next healthy run re-uploads the missing pack (cache was pruned on failure by R2-05) and updates lastKnownGoodGenerationId
      const recovered = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });
      expect(recovered.ok).toBe(true);
      expect(recovered.uploadedObjects).toBe(1);
      expect(oci.objects.has(targetKey)).toBe(true);
      expect(readStatusLedger(statusLedgerPath).targets.oci_object_storage.lastKnownGoodGenerationId).toBe(genB.generationId);
    } finally {
      await oci.close();
    }
  });
});

describe('R1-02 scheduled Linux backup entrypoint and systemd unit contract', () => {
  it('points systemd ExecStart to run-local-backup-and-publish.mjs with strict sandbox and ReadWritePaths', () => {
    const localUnit = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-local-backup.service.example'), 'utf8');
    expect(localUnit).toContain('run-local-backup-and-publish.mjs');
    expect(localUnit).not.toContain('/generation-publisher.mjs');
    expect(localUnit).toContain('ProtectSystem=strict');
    expect(localUnit).toContain('ProtectHome=true');
    expect(localUnit).toMatch(/^ReadWritePaths=/m);
    expect(localUnit).toMatch(/^ReadOnlyPaths=/m);
    expect(localUnit).toMatch(/^TimeoutStartSec=\d+/m);

    const ociUnit = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-oci-export.service.example'), 'utf8');
    expect(ociUnit).toContain('ProtectSystem=strict');
    expect(ociUnit).toContain('ProtectHome=true');
    expect(ociUnit).toMatch(/^ReadWritePaths=/m);
    expect(ociUnit).toMatch(/^ReadOnlyPaths=/m);
    expect(ociUnit).toMatch(/^TimeoutStartSec=\d+/m);

    const localTimer = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-local-backup.timer.example'), 'utf8');
    const ociTimer = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-oci-export.timer.example'), 'utf8');
    expect(localTimer).toContain('00,06,12,18:00:00 Africa/Cairo');
    expect(ociTimer).toContain('02:00:00 Africa/Cairo');
  });

  it('enforces fresh verified metadata handoff, failure isolation, lockfile, RESTORE_MODE, and --skip-read-data rejection', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir);
    const exportDir = path.join(dir, 'export');
    const storageRoot = path.join(dir, 'storage');
    fs.mkdirSync(storageRoot, { recursive: true });
    const lockFilePath = path.join(dir, 'run.lock');
    const baseOpts = {
      repoDir,
      exportDir,
      storageRoot,
      lockFilePath,
      databaseUrl: 'postgresql://synth:synth@127.0.0.1:5432/synth',
      resticPassword: 'synth-password',
      env: { NODE_ENV: 'test' },
      publishFn: (p: Record<string, unknown>) => publishLocalGeneration({ ...p, databaseUrl: null }),
    };

    // Happy path with chained previousGenerationId & Cairo schedule slot
    const r1 = await runLocalBackupAndPublish({
      ...baseOpts,
      backupFn: async () => ({
        ok: true,
        verifiedReadData: true,
        backupSetId: 'drill:local:t20',
        backupHostId: 'host-1',
        backupId: 'bkp-001',
        resticSnapshotId: '11223344',
        snapshotConsistentAt: '2026-11-01T00:00:00.000Z',
        appReleaseVersion: 'v0.1.0-r1',
        gitRevision: 'abcdef1234567890abcdef1234567890abcdef12',
      }),
    });
    expect(r1.ok).toBe(true);
    expect(r1.previousGenerationId).toBeNull();
    expect(r1.cairoScheduleSlot).toMatch(/#local_6h#slot-/);

    const r2 = await runLocalBackupAndPublish({
      ...baseOpts,
      backupFn: async () => ({
        ok: true,
        verifiedReadData: true,
        backupSetId: 'drill:local:t20',
        backupHostId: 'host-1',
        backupId: 'bkp-002',
        resticSnapshotId: '55667788',
        snapshotConsistentAt: '2026-11-01T06:00:00.000Z',
        appReleaseVersion: 'v0.1.0-r1',
        gitRevision: 'abcdef1234567890abcdef1234567890abcdef12',
      }),
    });
    expect(r2.previousGenerationId).toBe(r1.generationId);

    // Failed backup publishes nothing
    let publishCalled = false;
    await expect(runLocalBackupAndPublish({
      ...baseOpts,
      backupFn: async () => { throw new Error('SYNTH_BACKUP_BOOM'); },
      publishFn: async () => { publishCalled = true; },
    })).rejects.toThrow(/SYNTH_BACKUP_BOOM/);
    expect(publishCalled).toBe(false);

    // Incomplete backup metadata rejected
    await expect(runLocalBackupAndPublish({
      ...baseOpts,
      backupFn: async () => ({ ok: true, verifiedReadData: false, backupSetId: 's' }),
    })).rejects.toThrow(/INCOMPLETE_BACKUP_METADATA/);

    // Busy lockfile rejected
    fs.writeFileSync(lockFilePath, JSON.stringify({ ownerId: 'other', pid: process.pid, host: os.hostname(), acquiredAtUtc: new Date().toISOString() }));
    await expect(runLocalBackupAndPublish({ ...baseOpts, backupFn: async () => ({}) })).rejects.toThrow(/LOCAL_BACKUP_ALREADY_RUNNING/);
    fs.unlinkSync(lockFilePath);

    // RESTORE_MODE=true rejected
    await expect(runLocalBackupAndPublish({ ...baseOpts, env: { NODE_ENV: 'test', RESTORE_MODE: 'true' } })).rejects.toThrow(/RESTORE_MODE_ACTIVE/);

    // CLI --skip-read-data rejected
    const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'ops/scripts/backup-replication/run-local-backup-and-publish.mjs'), '--skip-read-data'], { encoding: 'utf8', windowsHide: true });
    expect(cli.status).not.toBe(0);
    expect(cli.stderr).toContain('SKIP_READ_DATA_NOT_ALLOWED');
  });
});

describe('R1-03 Worker continuation cron simulation and DST window coverage', () => {
  it('parses wrangler cron lines, completes 12-pack & multi-chunk syncs via KV-only restarts, handles NOOP_IDLE & pendingGenerationId', async () => {
    const wrangler = fs.readFileSync(path.join(REPO_ROOT, 'ops/cloudflare/oci-to-drive-worker/wrangler.toml.example'), 'utf8');
    expect(wrangler).toContain('WORKER_SYNC_ENABLED = "false"');
    expect(wrangler).toContain('*/5 0-3 * * *');
    expect(wrangler).toContain('15 4-23 * * *');

    // Verify 00:00-03:59 UTC covers 03:00-05:59 Africa/Cairo in BOTH winter (UTC+2) and summer (UTC+3)
    const winterStart = getCairoScheduleSlot('2026-01-15T01:00:00.000Z', 'drive_worker_daily');
    const winterEnd = getCairoScheduleSlot('2026-01-15T03:55:00.000Z', 'drive_worker_daily');
    expect(winterStart.cairoHour).toBe(3);
    expect(winterEnd.cairoHour).toBe(5);
    const summerStart = getCairoScheduleSlot('2026-07-15T00:00:00.000Z', 'drive_worker_daily');
    const summerEnd = getCairoScheduleSlot('2026-07-15T02:55:00.000Z', 'drive_worker_daily');
    expect(summerStart.cairoHour).toBe(3);
    expect(summerEnd.cairoHour).toBe(5);

    // 12-pack (32 KiB) + 1 MiB multi-chunk pack simulation across fresh invocations with ONLY KV persistence
    const dir = makeTempDir();
    const packs = Array.from({ length: 12 }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(32 * 1024, (i + 1) & 0xff) }));
    packs.push({ name: 'big', content: Buffer.alloc(1024 * 1024, 0x77) });
    const { repoDir } = makeFakeResticRepo(dir, packs);
    const exportDir = path.join(dir, 'export');
    const hmacKey = 'r1-03-hmac-key-0123456789abcdef';
    const genA = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000003a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b3a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: 'v0.1.0', gitRevision: '1234567890abcdef1234567890abcdef12345678', hmacKey });

    const wk = { accessKeyId: 'w-r3', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r3', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r103Folder01', quotaBytes: 500_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genA.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const coordinator = createInMemorySyncCoordinator();
      let clockMs = Date.parse('2026-11-01T01:00:00.000Z');
      const wEnv = {
        WORKER_SYNC_ENABLED: 'true',
        ALLOW_LOOPBACK_ENDPOINTS: 'true',
        OCI_REGION: 'me-jeddah-1',
        OCI_NAMESPACE: 'ns1',
        OCI_BUCKET_NAME: oci.bucket,
        OCI_ENDPOINT_OVERRIDE: oci.url,
        OCI_ACCESS_KEY_ID: rk.accessKeyId,
        OCI_SECRET_KEY: rk.secretAccessKey,
        GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
        GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
        GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
        GOOGLE_CLIENT_ID: 'c',
        GOOGLE_CLIENT_SECRET: 's',
        GOOGLE_REFRESH_TOKEN: 'r',
        DRIVE_ROOT_FOLDER_ID: 'r103Folder01',
        MAX_SUBREQUESTS_PER_RUN: '36',
        CHUNK_SIZE_BYTES: String(256 * 1024),
        IDLE_RECHECK_INTERVAL_MS: String(30 * 60 * 1000),
        REQUIRE_MANIFEST_HMAC: 'true',
        REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      };

      let ticks = 0;
      let status = '';
      let genBPublished = false;
      let genBId = '';
      while (ticks < 15) {
        ticks += 1;
        const res = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        expect(res.subrequestsUsed).toBeLessThanOrEqual(36);
        status = res.status;
        // Mid-transfer arrival of newer Gen B — Worker must finish Gen A first!
        if (ticks === 1 && !genBPublished) {
          genBPublished = true;
          const snap2 = Buffer.from('snap-genB-r103');
          fs.writeFileSync(path.join(repoDir, 'snapshots', sha256Buffer(snap2)), snap2);
          const genB = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T010500Z-0000003b', previousGenerationId: genA.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b3b', resticSnapshotId: '22222222', snapshotConsistentAt: '2026-11-01T01:05:00.000Z', appReleaseVersion: 'v0.1.0', gitRevision: '1234567890abcdef1234567890abcdef12345678', hmacKey });
          genBId = genB.generationId;
          await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: genB.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });
          expect(res.generationId).toBe(genA.generationId);
        }
        clockMs += 5 * 60 * 1000;
        if (status === 'COMPLETE') break;
      }
      expect(status).toBe('COMPLETE');
      expect(ticks).toBeGreaterThanOrEqual(2);
      expect(ticks).toBeLessThanOrEqual(8);

      // Immediately after completion with no pending gen, next tick is NOOP_IDLE (0 subrequests, driveVerified=false)
      const idleRes = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
      expect(idleRes.status).toBe('NOOP_IDLE');
      expect(idleRes.driveVerified).toBe(false);
      expect(idleRes.subrequestsUsed).toBe(0);

      // Advance past IDLE_RECHECK_INTERVAL_MS -> picks up newer Gen B and completes cleanly
      clockMs += 31 * 60 * 1000;
      let bRes = null;
      for (let bt = 0; bt < 10; bt += 1) {
        bRes = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        if (bRes.status === 'COMPLETE') break;
      }
      expect(bRes?.status).toBe('COMPLETE');
      expect(bRes?.generationId).toBe(genBId);

      // Window-exceeding estimator warning
      const huge = estimateBackupReplicationUsage({ initialScannedPdfCount: 3000, avgPdfPages: 10, bytesPerScannedPage: 400_000 });
      expect(huge.warnings.length).toBeGreaterThan(0);
    } finally {
      await oci.close();
      await drv.close();
    }
  });
});
describe('R1-04 production HTTP Google Drive recovery adapter', () => {
  it('supports multi-page listing, token refresh, RESTORE_MODE reads, and rejects bad root, truncation, tamper, duplicates, unsafe redirect, and revoked auth', async () => {
    const dir = makeTempDir();
    const packs = Array.from({ length: 4 }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(16 * 1024, (i + 1) & 0xff) }));
    const { repoDir } = makeFakeResticRepo(dir, packs);
    const exportDir = path.join(dir, 'export');
    const hmacKey = 'r1-04-hmac-key-0123456789abcdef';
    const gen1 = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000004a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b4a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: 'v0.1.0', gitRevision: '1234567890abcdef1234567890abcdef12345678', hmacKey });

    const wk = { accessKeyId: 'w-r4', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r4', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r104RootFolder', quotaBytes: 50_000_000 });
    let evilServer: http.Server | null = null;
    try {
      await replicateGenerationToOci({
        ociConfig: { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true },
        accessKeyId: wk.accessKeyId,
        secretAccessKey: wk.secretAccessKey,
        exportDir,
        generationId: gen1.generationId,
        hmacKey,
        requireHmac: true,
        cloudReplicationEnabled: true,
        tenancyTier: 'ALWAYS_FREE_ONLY',
        paygUpgraded: false,
        usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }),
      });

      const coordinator = createInMemorySyncCoordinator();
      const wEnv = {
        WORKER_SYNC_ENABLED: 'true',
        ALLOW_LOOPBACK_ENDPOINTS: 'true',
        OCI_REGION: 'me-jeddah-1',
        OCI_NAMESPACE: 'ns1',
        OCI_BUCKET_NAME: oci.bucket,
        OCI_ENDPOINT_OVERRIDE: oci.url,
        OCI_ACCESS_KEY_ID: rk.accessKeyId,
        OCI_SECRET_KEY: rk.secretAccessKey,
        GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
        GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
        GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
        GOOGLE_CLIENT_ID: 'cid',
        GOOGLE_CLIENT_SECRET: 'csec',
        GOOGLE_REFRESH_TOKEN: 'rtok',
        DRIVE_ROOT_FOLDER_ID: 'r104RootFolder',
        MAX_SUBREQUESTS_PER_RUN: '36',
        REQUIRE_MANIFEST_HMAC: 'true',
        REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      };
      for (let t = 0; t < 10; t += 1) {
        const res = await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
        if (res.status === 'COMPLETE') break;
      }

      // Close OCI to confirm Drive recovery never touches OCI
      await oci.close();

      // RESTORE_MODE=true allows read-only Drive recovery adapter!
      const adapterOpts = {
        allowLoopbackEndpoints: true,
        tokenEndpoint: drv.tokenEndpoint,
        driveApiBaseUrl: drv.apiBaseUrl,
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'rtok',
        driveRootFolderId: 'r104RootFolder',
        pageSize: 2,
      };
      const adapter = createGoogleDriveRecoveryAdapter(adapterOpts);
      const gens = await adapter.listCompletedGenerations();
      expect(gens).toEqual([gen1.generationId]);
      expect(adapter.getMetrics().listPages).toBeGreaterThan(2);

      // Single 401 token expiry triggers automatic refresh and succeeds
      drv.expireCurrentAccessTokenOnce();
      const recon = await reconstructRepositoryFromTarget({
        target: 'google_drive',
        adapter,
        generationId: gen1.generationId,
        hmacKey,
        requireHmac: true,
      });
      expect(recon.ok).toBe(true);
      expect(adapter.getMetrics().tokenRefreshes).toBeGreaterThanOrEqual(2);
      recon.cleanup();

      // Root folder faults -> DRIVE_ROOT_FOLDER_UNAUTHORIZED
      drv.setRootFolderFault({ trashed: true });
      await expect(createGoogleDriveRecoveryAdapter(adapterOpts).verifyRootFolder()).rejects.toThrow(/DRIVE_ROOT_FOLDER_UNAUTHORIZED/);
      drv.setRootFolderFault({ ownedByMe: false });
      await expect(createGoogleDriveRecoveryAdapter(adapterOpts).verifyRootFolder()).rejects.toThrow(/DRIVE_ROOT_FOLDER_UNAUTHORIZED/);
      drv.setRootFolderFault({ mimeType: 'text/plain' });
      await expect(createGoogleDriveRecoveryAdapter(adapterOpts).verifyRootFolder()).rejects.toThrow(/DRIVE_ROOT_FOLDER_UNAUTHORIZED/);
      drv.setRootFolderFault(null);

      // Missing object, truncation, tamper
      const anyFile = Array.from(drv.files.values()).find((f) => f.appProperties.diwanRepoPath === 'repo/config')!;
      await expect(adapter.fetchObject('repo/data/00/' + '0'.repeat(64))).rejects.toThrow(/REPLICA_OBJECT_MISSING/);
      drv.injectMediaTruncateOnce(anyFile.id, 10);
      await expect(adapter.fetchObject('repo/config')).rejects.toThrow(/DRIVE_DOWNLOAD_TRUNCATED/);
      drv.injectMediaTamperOnce(anyFile.id);
      await expect(adapter.fetchObject('repo/config')).rejects.toThrow(/DRIVE_DOWNLOAD_CHECKSUM_MISMATCH/);

      // Unsafe cross-origin redirect MUST NOT leak Authorization: Bearer header!
      let evilSawAuth = false;
      evilServer = http.createServer((req, res) => {
        if (req.headers.authorization) evilSawAuth = true;
        res.writeHead(200);
        res.end('nope');
      });
      await new Promise<void>((resolve) => evilServer!.listen(0, '127.0.0.1', resolve));
      const evilAddr = evilServer.address() as { port: number };
      drv.injectMediaRedirectOnce(anyFile.id, `http://evil.example.invalid:${evilAddr.port}/steal`, 302);
      await expect(adapter.fetchObject('repo/config')).rejects.toThrow(/DRIVE_UNSAFE_REDIRECT/);
      expect(evilSawAuth).toBe(false);

      // Conflicting duplicate -> DRIVE_DUPLICATE_CONFLICT
      drv.injectDuplicateFile({
        name: 'dup-conflict',
        content: Buffer.from('wrong-bytes'),
        appProperties: { diwanRepoPath: 'repo/config', diwanSha256: '1'.repeat(64) },
      });
      await expect(createGoogleDriveRecoveryAdapter(adapterOpts).listCompletedGenerations()).rejects.toThrow(/DRIVE_DUPLICATE_CONFLICT/);

      // Ambiguous duplicate under strictNoDuplicates -> DRIVE_DUPLICATE_AMBIGUOUS
      await expect(createGoogleDriveRecoveryAdapter({ ...adapterOpts, strictNoDuplicates: true }).listCompletedGenerations()).rejects.toThrow(/DRIVE_DUPLICATE_AMBIGUOUS/);

      // Revoked refresh token -> DRIVE_AUTH_REVOKED
      drv.revokeAuth(true);
      await expect(createGoogleDriveRecoveryAdapter(adapterOpts).listCompletedGenerations()).rejects.toThrow(/DRIVE_AUTH_REVOKED/);
    } finally {
      if (evilServer) {
        await new Promise<void>((resolve) => evilServer!.close(() => resolve()));
      }
      await drv.close();
    }
  });
});

describe('R1-05 idempotent Drive replay (1-pack and 12-pack)', () => {
  for (const packCount of [1, 12]) {
    it(`replays unchanged ${packCount}-pack generation with +0 files, 0 create requests, 0 bytes, replayNoop=true`, async () => {
      const dir = makeTempDir();
      const packs = Array.from({ length: packCount }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(32 * 1024, (i + 1) & 0xff) }));
      const { repoDir } = makeFakeResticRepo(dir, packs);
      const exportDir = path.join(dir, 'export');
      const hmacKey = 'r1-05-hmac-key-0123456789abcdef';
      const gen = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000005a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b5a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: 'v0.1.0', gitRevision: '1234567890abcdef1234567890abcdef12345678', hmacKey });

      const wk = { accessKeyId: 'w-r5', secretAccessKey: crypto.randomBytes(16).toString('hex') };
      const rk = { accessKeyId: 'r-r5', secretAccessKey: crypto.randomBytes(16).toString('hex') };
      const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
      const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r105RootFolder', quotaBytes: 50_000_000 });
      try {
        await replicateGenerationToOci({
          ociConfig: { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true },
          accessKeyId: wk.accessKeyId,
          secretAccessKey: wk.secretAccessKey,
          exportDir,
          generationId: gen.generationId,
          hmacKey,
          requireHmac: true,
          cloudReplicationEnabled: true,
          tenancyTier: 'ALWAYS_FREE_ONLY',
          paygUpgraded: false,
          usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }),
        });

        let coordinator = createInMemorySyncCoordinator();
        let clockMs = Date.parse('2026-11-01T01:00:00.000Z');
        const wEnv = {
          WORKER_SYNC_ENABLED: 'true',
          ALLOW_LOOPBACK_ENDPOINTS: 'true',
          OCI_REGION: 'me-jeddah-1',
          OCI_NAMESPACE: 'ns1',
          OCI_BUCKET_NAME: oci.bucket,
          OCI_ENDPOINT_OVERRIDE: oci.url,
          OCI_ACCESS_KEY_ID: rk.accessKeyId,
          OCI_SECRET_KEY: rk.secretAccessKey,
          GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
          GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
          GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
          GOOGLE_CLIENT_ID: 'c',
          GOOGLE_CLIENT_SECRET: 's',
          GOOGLE_REFRESH_TOKEN: 'r',
          DRIVE_ROOT_FOLDER_ID: 'r105RootFolder',
          MAX_SUBREQUESTS_PER_RUN: '36',
          IDLE_RECHECK_INTERVAL_MS: String(30 * 60 * 1000),
          DRIFT_CHECK_INTERVAL_MS: String(30 * 60 * 1000),
          REQUIRE_MANIFEST_HMAC: 'true',
          REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
        };

        for (let t = 0; t < 10; t += 1) {
          const r = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
          if (r.status === 'COMPLETE') break;
        }
        const idsBefore = Array.from(drv.files.keys()).sort();

        // 1. Normal replay after idle/drift interval elapsed (completes verification across ticks if needed)
        clockMs += 31 * 60 * 1000;
        drv.resetCreateRequestCount();
        let rNormal = null;
        for (let t = 0; t < 6; t += 1) {
          rNormal = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
          if (rNormal.status === 'COMPLETE') break;
        }
        expect(rNormal?.status).toBe('COMPLETE');
        expect(rNormal?.replayNoop).toBe(true);
        expect(rNormal?.driveCreateRequests).toBe(0);
        expect(rNormal?.driveBytesUploaded).toBe(0);
        expect(Array.from(drv.files.keys()).sort()).toEqual(idsBefore);

        // 2. Fresh empty coordinator replay
        coordinator = createInMemorySyncCoordinator();
        drv.resetCreateRequestCount();
        let rCleared = null;
        for (let t = 0; t < 6; t += 1) {
          rCleared = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
          if (rCleared.status === 'COMPLETE') break;
        }
        expect(rCleared?.status).toBe('COMPLETE');
        expect(rCleared?.replayNoop).toBe(true);
        expect(rCleared?.driveCreateRequests).toBe(0);
        expect(rCleared?.driveBytesUploaded).toBe(0);
        expect(Array.from(drv.files.keys()).sort()).toEqual(idsBefore);

        // 3. Conflicting duplicate metadata fails closed without deleting existing files
        drv.injectDuplicateFile({
          name: 'bad-manifest',
          content: Buffer.from('{"bad":true}'),
          appProperties: { diwanRepoPath: `generations/${gen.generationId}/manifest.json`, diwanSha256: '2'.repeat(64) },
        });
        coordinator = createInMemorySyncCoordinator();
        const filesWithConflict = drv.files.size;
        const rConflict = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        expect(['FAILED', 'DEGRADED']).toContain(rConflict.status);
        expect(rConflict.errorCode).toBe('DRIVE_METADATA_CONFLICT');
        expect(drv.files.size).toBe(filesWithConflict);
      } finally {
        await oci.close();
        await drv.close();
      }
    });
  }
});

describe('R1-06 zero-I/O local preflight gates before cloud calls', () => {
  it('makes 0 outbound HTTP requests on disabled, unverified, PAYG, missing/stale usage, corrupt ledger, RESTORE_MODE, and disabled Worker', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir);
    const exportDir = path.join(dir, 'export');
    const cachePath = path.join(dir, 'cache.json');
    const statusLedgerPath = path.join(dir, 'status.json');
    const hmacKey = 'r1-06-hmac-key-0123456789abcdef';
    const gen = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000006a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b6a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: 'v0.1.0', gitRevision: '1234567890abcdef1234567890abcdef12345678', hmacKey });

    const wk = { accessKeyId: 'w-r6', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r6', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    const base = { ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gen.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath };
    const snap = makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() });
    const corruptLedger = path.join(dir, 'corrupt-budget.json');
    fs.writeFileSync(corruptLedger, '{not-json');

    try {
      const cases = [
        { name: 'disabled-cold', opts: { ...base, cloudReplicationEnabled: false, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap }, err: /CLOUD_REPLICATION_DISABLED/ },
        { name: 'unverified', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'UNVERIFIED', paygUpgraded: false, usageSnapshot: snap }, err: /OCI_TENANCY_STATUS_UNVERIFIED/ },
        { name: 'payg', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: true, usageSnapshot: snap }, err: /OCI_PAYG_NOT_AUTHORIZED/ },
        { name: 'missing-usage', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: null }, err: /BUDGET_USAGE_UNKNOWN/ },
        { name: 'stale-usage', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: { ...snap, capturedAtUtc: '2020-01-01T00:00:00.000Z' } }, err: /BUDGET_USAGE_STALE/ },
        { name: 'corrupt-ledger', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap, budgetLedgerPath: corruptLedger }, err: /BUDGET_LEDGER_INVALID/ },
        { name: 'restore-mode', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap, env: { NODE_ENV: 'test', RESTORE_MODE: 'true' } }, err: /RESTORE_MODE_ACTIVE/ },
        { name: 'discovery-budget-exhausted', opts: { ...base, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: { ...snap, ociApiRequestsUsed: 40_000 } }, err: /BUDGET_OCI_API_EXCEEDED/ },
      ];
      for (const tc of cases) {
        oci.clearRequestLog();
        await expect(replicateGenerationToOci(tc.opts)).rejects.toThrow(tc.err);
        expect(oci.requestLog.length).toBe(0);
      }

      // Disabled Worker makes 0 HTTP requests
      let fetchCalls = 0;
      const wRes = await runOciToDriveSync({ WORKER_SYNC_ENABLED: 'false' }, { fetchImpl: async () => { fetchCalls += 1; throw new Error('MUST_NOT_FETCH'); } });
      expect(wRes.status).toBe('BLOCKED');
      expect(wRes.errorCode).toBe('WORKER_SYNC_DISABLED');
      expect(fetchCalls).toBe(0);

      // LAN pull remains completely healthy while cloud export is blocked!
      const lanDest = path.join(dir, 'lan-dest');
      const lanRes = await pullEncryptedBackupLan({ destinationDir: lanDest, allowTestPathOutsideSyncCheck: true, localSourceDir: exportDir, hmacKey, requireHmac: true });
      expect(lanRes.ok).toBe(true);
    } finally {
      await oci.close();
    }
  });
});
describe('R2-01 Worker authoritative Drive completeness verification & drift repair', () => {
  const hmacKey = 'r2-01-hmac-key-0123456789abcdef';
  const relVer = 'v0.1.0-r2';
  const gitRev = 'abcdef1234567890abcdef1234567890abcdef12';

  function makeWorkerEnv(
    oci: { bucket: string; url: string },
    drv: { tokenEndpoint: string; apiBaseUrl: string; uploadBaseUrl: string },
    rk: { accessKeyId: string; secretAccessKey: string },
    rootId: string,
    extra: Record<string, string> = {}
  ) {
    return {
      WORKER_SYNC_ENABLED: 'true',
      ALLOW_LOOPBACK_ENDPOINTS: 'true',
      OCI_REGION: 'me-jeddah-1',
      OCI_NAMESPACE: 'ns1',
      OCI_BUCKET_NAME: oci.bucket,
      OCI_ENDPOINT_OVERRIDE: oci.url,
      OCI_ACCESS_KEY_ID: rk.accessKeyId,
      OCI_SECRET_KEY: rk.secretAccessKey,
      GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
      GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
      GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
      GOOGLE_CLIENT_ID: 'c',
      GOOGLE_CLIENT_SECRET: 's',
      GOOGLE_REFRESH_TOKEN: 'r',
      DRIVE_ROOT_FOLDER_ID: rootId,
      MAX_SUBREQUESTS_PER_RUN: '36',
      CHUNK_SIZE_BYTES: String(4 * 1024 * 1024),
      IDLE_RECHECK_INTERVAL_MS: String(30 * 60 * 1000),
      DRIFT_CHECK_INTERVAL_MS: String(30 * 60 * 1000),
      REQUIRE_MANIFEST_HMAC: 'true',
      REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      ...extra,
    };
  }

  function makePackRepo(root: string, packCount: number) {
    return makeFakeResticRepo(
      root,
      Array.from({ length: packCount }, (_, i) => ({
        name: `p${i}`,
        content: Buffer.alloc(32 * 1024, (i + 1) & 0xff),
      }))
    );
  }

  // Round 3: keep the production request/page caps. Only the synthetic clock advances.
  it.each([
    { history: 5769, fault: 'none' }, // 30 pages
    { history: 5969, fault: 'none' }, // 31 pages
    { history: 6169, fault: 'none' }, // 32 pages
    { history: 5969, fault: 'delete' },
    { history: 5969, fault: 'combined' },
    { history: 0, fault: 'legacy' },
    { history: 0, fault: 'manifest.json' },
    { history: 0, fault: 'COMPLETE.json' },
    { history: 0, fault: 'repo/data/' },
  ])('R3 bounded publication, drift and ambiguous creation ($history, $fault)', async ({ history, fault }) => {
    const dir = makeTempDir();
    const { repoDir } = makePackRepo(dir, history ? 27 : 1);
    const exportDir = path.join(dir, 'export');
    const wk = { accessKeyId: 'w-r21a', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r21a', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r201aRoot', quotaBytes: 50_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000210a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b21a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });
      const env = makeWorkerEnv(oci, drv, rk, 'r201aRoot');
      for (let i = 0; i < history; i++) {
        drv.injectDuplicateFile({ name: 'old-' + i, content: Buffer.from('x'), appProperties: { diwanRepoPath: 'old/' + i } });
      }
      const deletePack = fault === 'delete' || fault === 'combined';
      if (!['none', 'delete', 'legacy'].includes(fault)) {
        drv.injectDropResponseAfterCreateOnce(fault === 'combined' ? 'manifest.json' : fault);
        drv.setDelayedListVisibility(fault === 'repo/data/' ? 12 : 6);
      }
      let clock = Date.parse('2026-11-01T20:15:00Z');
      let coordinator = createInMemorySyncCoordinator();
      if (fault === 'legacy') {
        // Previous versions could save a complete set with a null cursor.
        coordinator = createInMemorySyncCoordinator({ initialCheckpoint: {
          status: 'IN_PROGRESS', generationId: g.generationId, phase: 'VERIFYING', verifyMode: 'PRE_COMPLETE',
          lastKnownGoodGenerationId: null, verifyPageToken: null, completedKeys: [],
          verifiedPaths: ['repo/config', 'generations/' + g.generationId + '/manifest.json'],
        } });
      }
      let removed = false;
      const expected = history ? 33 : 7;
      const current = () => Array.from(drv.files.values()).map(f => f.appProperties.diwanRepoPath).filter(p => !p.startsWith('old/'));
      let result;
      for (let tick = 1; tick <= 18; tick++) {
        result = await runOciToDriveSync(env, {
          coordinator, nowFn: () => clock, sleepFn: async () => {},
          // Allocation changes the exact tick at which the budget runs out. Interrupt
          // the first finalization check so deletion still lands BETWEEN executions.
          fetchImpl: async (url: string, init: RequestInit) => {
            if (deletePack && !removed && url.includes('/changes?')) throw new Error('synthetic interruption');
            return fetch(url, init);
          },
        });
        expect(result.subrequestsUsed).toBeLessThanOrEqual(36);
        const cp = (await coordinator.inspect()).checkpoint;
        const paths = current();
        expect(new Set(paths).size).toBe(paths.length);
        if (paths.length < expected) {
          expect(paths.some(p => p.endsWith('/COMPLETE.json'))).toBe(false);
          expect(result.driveVerified).toBe(false);
          expect(cp.lastKnownGoodGenerationId).toBeNull();
        }
        if (result.status === 'COMPLETE') break;
        if (deletePack && !removed && cp.phase === 'VERIFYING' && !cp.verifyPageToken && cp.verifiedPaths.length === 32) {
          const pack = cp.verifiedPaths.find((p: string) => p.startsWith('repo/data/'));
          expect(drv.deleteFileByRepoPath(pack)).toBe(true);
          removed = true;
        }
        // Simulate a fresh worker and coordinator process with only persisted JSON.
        coordinator = createInMemorySyncCoordinator({ initialCheckpoint: JSON.parse(JSON.stringify(cp)) });
        clock += tick < 4 ? 3600000 : tick === 4 ? 2700000 : 300000;
      }
      expect(removed).toBe(deletePack);
      expect(result?.status).toBe('COMPLETE');
      expect(result?.driveVerified).toBe(true);
      expect(current()).toHaveLength(expected);
      expect(drv.deletedFileIds).toHaveLength(0);
      await oci.close();
      const adapter = createGoogleDriveRecoveryAdapter({ allowLoopbackEndpoints: true, tokenEndpoint: drv.tokenEndpoint, driveApiBaseUrl: drv.apiBaseUrl, clientId: 'c', clientSecret: 's', refreshToken: 'r', driveRootFolderId: 'r201aRoot', strictNoDuplicates: true });
      const recon = await reconstructRepositoryFromTarget({ target: 'google_drive', adapter, generationId: g.generationId, hmacKey, requireHmac: true });
      try { expect(recon.ok).toBe(true); } finally { recon.cleanup(); }
    } finally {
      await oci.close().catch(() => {});
      await drv.close();
    }
  }, 60000);

  it('Case A: detects and repairs deleted already-copied pack on resume (12-pack -> 18/18) and restores after oci.close()', async () => {
    const dir = makeTempDir();
    const { repoDir } = makePackRepo(dir, 12);
    const exportDir = path.join(dir, 'export');
    const wk = { accessKeyId: 'w-r21a', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r21a', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r201aRoot', quotaBytes: 50_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000210a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b21a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const coordinator = createInMemorySyncCoordinator();
      const wEnv = makeWorkerEnv(oci, drv, rk, 'r201aRoot');
      const t1 = await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
      expect(t1.status).toBe('IN_PROGRESS');

      const copiedPack = Array.from(drv.files.values()).find((f) => (f.appProperties.diwanRepoPath || '').startsWith('repo/data/'))!;
      expect(copiedPack).toBeDefined();
      expect(drv.deleteFileByRepoPath(copiedPack.appProperties.diwanRepoPath)).toBe(true);

      let last = null;
      let totalRepaired = 0;
      for (let i = 0; i < 12; i += 1) {
        last = await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
        totalRepaired += last.repairedObjects ?? 0;
        if (last.status === 'COMPLETE') break;
      }
      expect(last?.status).toBe('COMPLETE');
      expect(drv.files.size).toBe(18);
      expect(totalRepaired).toBeGreaterThanOrEqual(1);

      await oci.close();
      const adapter = createGoogleDriveRecoveryAdapter({ allowLoopbackEndpoints: true, tokenEndpoint: drv.tokenEndpoint, driveApiBaseUrl: drv.apiBaseUrl, clientId: 'c', clientSecret: 's', refreshToken: 'r', driveRootFolderId: 'r201aRoot' });
      const recon = await reconstructRepositoryFromTarget({ target: 'google_drive', adapter, generationId: g.generationId, hmacKey, requireHmac: true });
      expect(recon.ok).toBe(true);
      recon.cleanup();
    } finally {
      await oci.close().catch(() => {});
      await drv.close();
    }
  });

  it('Case B: post-COMPLETE drift check detects deleted pack, repairs to 7/7, and handles missing manifest/COMPLETE & multi-page verify', async () => {
    const dir = makeTempDir();
    const { repoDir } = makePackRepo(dir, 1);
    const exportDir = path.join(dir, 'export');
    const wk = { accessKeyId: 'w-r21b', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r21b', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r201bRoot', quotaBytes: 50_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000210b', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b21b', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const coordinator = createInMemorySyncCoordinator();
      let clockMs = Date.parse('2026-11-01T01:00:00.000Z');
      const wEnv = makeWorkerEnv(oci, drv, rk, 'r201bRoot');
      let initRes = null;
      for (let i = 0; i < 6; i += 1) {
        initRes = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        if (initRes.status === 'COMPLETE') break;
      }
      expect(initRes?.status).toBe('COMPLETE');
      expect(drv.files.size).toBe(7);
      const firstVerifiedAt = initRes?.lastVerifiedAtUtc;

      // Idle tick inside drift window -> NOOP_IDLE, 0 calls, driveVerified=false, does NOT refresh lastVerifiedAtUtc
      drv.clearRequestLog();
      oci.clearRequestLog();
      const idle = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs + 60_000, sleepFn: async () => {} });
      expect(idle.status).toBe('NOOP_IDLE');
      expect(idle.driveVerified).toBe(false);
      expect(drv.requestLog.length).toBe(0);
      expect(oci.requestLog.length).toBe(0);
      expect((await coordinator.inspect()).checkpoint.lastVerifiedAtUtc).toBe(firstVerifiedAt);

      // Delete 1 pack + advance +31 min -> detects drift & repairs to 7/7
      const packPath = Array.from(drv.files.values()).find((f) => (f.appProperties.diwanRepoPath || '').startsWith('repo/data/'))!.appProperties.diwanRepoPath;
      expect(drv.deleteFileByRepoPath(packPath)).toBe(true);
      clockMs += 31 * 60 * 1000;
      let driftRes = null;
      let driftRepaired = 0;
      for (let i = 0; i < 8; i += 1) {
        driftRes = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        driftRepaired += driftRes.repairedObjects ?? 0;
        if (driftRes.status === 'COMPLETE') break;
      }
      expect(driftRes?.status).toBe('COMPLETE');
      expect(drv.files.size).toBe(7);
      expect(driftRepaired).toBeGreaterThanOrEqual(1);

      // Delete manifest.json & COMPLETE.json -> detected & repaired cleanly with multi-page listing cap
      drv.deleteFileByRepoPath(`generations/${g.generationId}/manifest.json`);
      drv.deleteFileByRepoPath(`generations/${g.generationId}/COMPLETE.json`);
      drv.setListPageSizeCap(2);
      clockMs += 31 * 60 * 1000;
      let metaRes = null;
      for (let i = 0; i < 12; i += 1) {
        metaRes = await runOciToDriveSync(makeWorkerEnv(oci, drv, rk, 'r201bRoot', { MAX_SUBREQUESTS_PER_RUN: '12', DRIVE_LIST_PAGE_SIZE: '2' }), { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        if (metaRes.status === 'COMPLETE') break;
      }
      expect(metaRes?.status).toBe('COMPLETE');
      expect(drv.files.size).toBe(7);
      drv.setListPageSizeCap(null);
      const goodVerifiedAt = (await coordinator.inspect()).checkpoint.lastVerifiedAtUtc;

      // Same-size corruption -> DEGRADED / INTEGRITY_BLOCKED, preserves lastKnownGoodGenerationId & lastVerifiedAtUtc, NO deletions
      const alerts: Record<string, unknown>[] = [];
      drv.corruptFileSameSizeByRepoPath(packPath, true);
      clockMs += 31 * 60 * 1000;
      const corruptRes = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {}, alertSender: async (a: Record<string, unknown>) => { alerts.push(a); } });
      expect(corruptRes.status).toBe('DEGRADED');
      expect(corruptRes.health).toBe('INTEGRITY_BLOCKED');
      expect(drv.files.size).toBe(7);
      expect((await coordinator.inspect()).checkpoint.lastKnownGoodGenerationId).toBe(g.generationId);
      expect((await coordinator.inspect()).checkpoint.lastVerifiedAtUtc).toBe(goodVerifiedAt);
      expect(alerts.length).toBeGreaterThanOrEqual(1);

      // Absent sha256Checksum -> DEGRADED / DRIVE_CHECKSUM_UNAVAILABLE
      drv.omitSha256ChecksumForRepoPath(packPath);
      clockMs += 31 * 60 * 1000;
      const noShaRes = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
      expect(noShaRes.status).toBe('DEGRADED');
      expect(noShaRes.errorCode).toBe('DRIVE_CHECKSUM_UNAVAILABLE');
    } finally {
      await oci.close();
      await drv.close();
    }
  });
});

describe('R2-02 strongly consistent Durable Object coordinator & overlap fencing', () => {
  const hmacKey = 'r2-02-hmac-key-0123456789abcdef';
  const relVer = 'v0.1.0-r2';
  const gitRev = 'abcdef1234567890abcdef1234567890abcdef12';

  it('fails closed when SYNC_COORDINATOR is missing and rejects stale fenced lease owners', async () => {
    const res = await runOciToDriveSync({
      WORKER_SYNC_ENABLED: 'true',
      DRIVE_ROOT_FOLDER_ID: 'folder_1234',
      OCI_BUCKET_NAME: 'bkt',
      OCI_NAMESPACE: 'ns',
      OCI_ACCESS_KEY_ID: 'ak',
      OCI_SECRET_KEY: 'sk',
    }, { fetchImpl: async () => { throw new Error('MUST_NOT_FETCH'); } });
    expect(res.status).toBe('BLOCKED');
    expect(res.errorCode).toBe('MISSING_SYNC_COORDINATOR');

    // Expired lease handoff rejects old owner saveCheckpoint & releaseLease
    const coord = createInMemorySyncCoordinator();
    const a1 = await coord.acquire({ ownerId: 'old', nowMs: 1000, ttlMs: 5000 });
    expect(a1.ok).toBe(true);
    expect(a1.fencingEpoch).toBe(1);
    const a2 = await coord.acquire({ ownerId: 'new', nowMs: 7000, ttlMs: 5000 });
    expect(a2.ok).toBe(true);
    expect(a2.fencingEpoch).toBe(2);

    const staleSave = await coord.saveCheckpoint({ leaseToken: a1.leaseToken, fencingEpoch: a1.fencingEpoch, nowMs: 7500, checkpoint: { stale: true } });
    expect(staleSave.ok).toBe(false);
    expect(staleSave.errorCode).toBe('STALE_LEASE_OWNER');

    const staleRel = await coord.releaseLease({ leaseToken: a1.leaseToken, fencingEpoch: a1.fencingEpoch });
    expect(staleRel.ok).toBe(false);
    expect(staleRel.errorCode).toBe('STALE_LEASE_OWNER');
    expect((await coord.inspect({ nowMs: 7500 })).hasActiveLease).toBe(true);
  });

  for (const packCount of [1, 12]) {
    it(`serializes simultaneous overlapping Worker calls (${packCount}-pack) with ZERO duplicate Drive files`, async () => {
      const dir = makeTempDir();
      const { repoDir } = makeFakeResticRepo(dir, Array.from({ length: packCount }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(32 * 1024, (i + 1) & 0xff) })));
      const exportDir = path.join(dir, 'export');
      const wk = { accessKeyId: 'w-r22', secretAccessKey: crypto.randomBytes(16).toString('hex') };
      const rk = { accessKeyId: 'r-r22', secretAccessKey: crypto.randomBytes(16).toString('hex') };
      const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
      const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r202Root', quotaBytes: 50_000_000 });
      const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
      try {
        const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000220a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b22', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
        await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

        const coordinator = createInMemorySyncCoordinator();
        const wEnv = {
          WORKER_SYNC_ENABLED: 'true',
          ALLOW_LOOPBACK_ENDPOINTS: 'true',
          OCI_REGION: 'me-jeddah-1',
          OCI_NAMESPACE: 'ns1',
          OCI_BUCKET_NAME: oci.bucket,
          OCI_ENDPOINT_OVERRIDE: oci.url,
          OCI_ACCESS_KEY_ID: rk.accessKeyId,
          OCI_SECRET_KEY: rk.secretAccessKey,
          GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
          GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
          GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
          GOOGLE_CLIENT_ID: 'c',
          GOOGLE_CLIENT_SECRET: 's',
          GOOGLE_REFRESH_TOKEN: 'r',
          DRIVE_ROOT_FOLDER_ID: 'r202Root',
          MAX_SUBREQUESTS_PER_RUN: '36',
          REQUIRE_MANIFEST_HMAC: 'true',
          REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
        };

        const [r1, r2] = await Promise.all([
          runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} }),
          runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} }),
        ]);
        const blocked = [r1, r2].filter((r) => r.status === 'BLOCKED' && r.errorCode === 'SYNC_LEASE_ACTIVE');
        expect(blocked.length).toBe(1);

        // Drain remaining ticks cleanly if 12-pack
        for (let i = 0; i < 8; i += 1) {
          const cur = (await coordinator.inspect()).checkpoint;
          if (cur?.status === 'COMPLETE') break;
          await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
        }
        expect(drv.files.size).toBe(packCount + 6);
      } finally {
        await oci.close();
        await drv.close();
      }
    });
  }

  it('reconciles dropped upload response with delayed Drive list visibility without duplicating files', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir, [{ name: 'p0', content: Buffer.alloc(32 * 1024, 0x22) }]);
    const exportDir = path.join(dir, 'export');
    const wk = { accessKeyId: 'w-r22d', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r22d', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r202dRoot', quotaBytes: 50_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000220d', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b22d', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const coordinator = createInMemorySyncCoordinator();
      const wEnv = {
        WORKER_SYNC_ENABLED: 'true',
        ALLOW_LOOPBACK_ENDPOINTS: 'true',
        OCI_REGION: 'me-jeddah-1',
        OCI_NAMESPACE: 'ns1',
        OCI_BUCKET_NAME: oci.bucket,
        OCI_ENDPOINT_OVERRIDE: oci.url,
        OCI_ACCESS_KEY_ID: rk.accessKeyId,
        OCI_SECRET_KEY: rk.secretAccessKey,
        GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
        GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
        GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
        GOOGLE_CLIENT_ID: 'c',
        GOOGLE_CLIENT_SECRET: 's',
        GOOGLE_REFRESH_TOKEN: 'r',
        DRIVE_ROOT_FOLDER_ID: 'r202dRoot',
        MAX_SUBREQUESTS_PER_RUN: '36',
        MAX_RETRIES: '0',
        REQUIRE_MANIFEST_HMAC: 'true',
        REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      };
      drv.setDelayedListVisibility(1);
      drv.injectDropResponseAfterCreateOnce('repo/data/');
      const first = await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
      expect(['FAILED', 'IN_PROGRESS']).toContain(first.status);

      drv.setDelayedListVisibility(0);
      let finalRes = null;
      for (let i = 0; i < 6; i += 1) {
        finalRes = await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
        if (finalRes.status === 'COMPLETE') break;
      }
      expect(finalRes?.status).toBe('COMPLETE');
      expect(drv.files.size).toBe(7);
    } finally {
      await oci.close();
      await drv.close();
    }
  });
});

describe('R2-03 Worker progress vs failure separation, cooldown, and newer generation recovery', () => {
  const hmacKey = 'r2-03-hmac-key-0123456789abcdef';
  const relVer = 'v0.1.0-r2';
  const gitRev = 'abcdef1234567890abcdef1234567890abcdef12';

  it('recovers from injected generationAttempts=50 to discover Gen B, handles transient outage cooldown & recovers partial progress', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir, Array.from({ length: 12 }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(32 * 1024, (i + 1) & 0xff) })));
    const exportDir = path.join(dir, 'export');
    const wk = { accessKeyId: 'w-r23', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r23', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r203Root', quotaBytes: 50_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      const gA = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000230a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b23a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gA.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const coordinator = createInMemorySyncCoordinator();
      let clockMs = Date.parse('2026-11-01T01:00:00.000Z');
      const wEnv = {
        WORKER_SYNC_ENABLED: 'true',
        ALLOW_LOOPBACK_ENDPOINTS: 'true',
        OCI_REGION: 'me-jeddah-1',
        OCI_NAMESPACE: 'ns1',
        OCI_BUCKET_NAME: oci.bucket,
        OCI_ENDPOINT_OVERRIDE: oci.url,
        OCI_ACCESS_KEY_ID: rk.accessKeyId,
        OCI_SECRET_KEY: rk.secretAccessKey,
        GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
        GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
        GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
        GOOGLE_CLIENT_ID: 'c',
        GOOGLE_CLIENT_SECRET: 's',
        GOOGLE_REFRESH_TOKEN: 'r',
        DRIVE_ROOT_FOLDER_ID: 'r203Root',
        MAX_SUBREQUESTS_PER_RUN: '36',
        MAX_RETRIES: '0',
        MAX_CONSECUTIVE_FAILURES: '2',
        FAILURE_COOLDOWN_BASE_MS: String(10 * 60 * 1000),
        FAILURE_COOLDOWN_MAX_MS: String(30 * 60 * 1000),
        MAX_RETRY_CYCLES: '2',
        REQUIRE_MANIFEST_HMAC: 'true',
        REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      };

      // First tick makes progress; inject legacy generationAttempts=50 (healthy progress ticks must NOT brick Worker!)
      await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
      const lease = await coordinator.acquire({ ownerId: 'inject', nowMs: clockMs + 20 * 60 * 1000 });
      const cp = lease.checkpoint;
      cp.generationAttempts = 50;
      await coordinator.saveCheckpoint({ leaseToken: lease.leaseToken, fencingEpoch: lease.fencingEpoch, nowMs: clockMs + 20 * 60 * 1000, checkpoint: cp });
      await coordinator.releaseLease({ leaseToken: lease.leaseToken, fencingEpoch: lease.fencingEpoch });

      // Publish newer Gen B on OCI
      const snap2 = Buffer.from('snap-genB-r203');
      fs.writeFileSync(path.join(repoDir, 'snapshots', sha256Buffer(snap2)), snap2);
      const gB = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261102T000000Z-0000230b', previousGenerationId: gA.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b23b', resticSnapshotId: '22222222', snapshotConsistentAt: '2026-11-02T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gB.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      clockMs += 31 * 60 * 1000;
      let switchedToGenB = false;
      for (let i = 0; i < 12; i += 1) {
        const res = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        if (res.generationId === gB.generationId && res.status === 'COMPLETE') { switchedToGenB = true; break; }
        clockMs += 5 * 60 * 1000;
      }
      expect(switchedToGenB).toBe(true);

      // Transient outage triggers COOLDOWN with bounded alert, then recovers after cooldown
      const snap3 = Buffer.from('snap-genC-r203');
      fs.writeFileSync(path.join(repoDir, 'snapshots', sha256Buffer(snap3)), snap3);
      const gC = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261103T000000Z-0000230c', previousGenerationId: gB.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b23c', resticSnapshotId: '33333333', snapshotConsistentAt: '2026-11-03T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gC.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const alerts: Record<string, unknown>[] = [];
      clockMs += 31 * 60 * 1000;
      drv.injectStatusOnce('GET', '/drive/v3/files', 503);
      drv.injectStatusOnce('GET', '/drive/v3/files', 503);
      const f1 = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {}, alertSender: async (a: Record<string, unknown>) => { alerts.push(a); } });
      expect(f1.status).toBe('FAILED');
      const f2 = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs + 60_000, sleepFn: async () => {}, alertSender: async (a: Record<string, unknown>) => { alerts.push(a); } });
      expect(['FAILED', 'COOLDOWN']).toContain(f2.status);
      // Wait past cooldown -> recovers Gen C cleanly
      clockMs += 60 * 60 * 1000;
      let cDone = false;
      for (let i = 0; i < 10; i += 1) {
        const res = await runOciToDriveSync(wEnv, { coordinator, nowFn: () => clockMs, sleepFn: async () => {} });
        if (res.status === 'COMPLETE' && res.generationId === gC.generationId) { cDone = true; break; }
        clockMs += 5 * 60 * 1000;
      }
      expect(cDone).toBe(true);
      expect(alerts.length).toBeLessThanOrEqual(2);
    } finally {
      await oci.close();
      await drv.close();
    }
  });
});
describe('R2-04 systemd lease/lock containment and retention lease coordination', () => {
  it('validates systemd unit writable paths contain lease/lock/cache/tmp and rejects old default parent path', () => {
    const localUnit = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-local-backup.service.example'), 'utf8');
    const rwLine = localUnit.split(/\r?\n/).find((l) => l.startsWith('ReadWritePaths=')) || '';
    const rwPaths = rwLine.replace('ReadWritePaths=', '').trim().split(/\s+/);
    const isInside = (target: string, roots: string[]) => roots.some((r) => target === r || target.startsWith(`${r}/`));

    // Old default outside ReadWritePaths
    expect(isInside('/var/backups/lawoffice/.replication-lease.lock', rwPaths)).toBe(false);

    // Explicit --lease-file and --lock-file inside ReadWritePaths
    const leaseMatch = /--lease-file\s+(\S+)/.exec(localUnit);
    const lockMatch = /--lock-file\s+(\S+)/.exec(localUnit);
    expect(leaseMatch).not.toBeNull();
    expect(lockMatch).not.toBeNull();
    expect(isInside(leaseMatch![1], rwPaths)).toBe(true);
    expect(isInside(lockMatch![1], rwPaths)).toBe(true);
    expect(leaseMatch![1]).not.toBe(lockMatch![1]);

    // Hardening flags intact
    expect(localUnit).toContain('ProtectSystem=strict');
    expect(localUnit).toContain('ProtectHome=true');
    expect(localUnit).toContain('PrivateTmp=true');
    expect(localUnit).toContain('NoNewPrivileges=true');
    expect(localUnit).toContain('CacheDirectory=lawoffice-backup');
    expect(localUnit).toContain('User=lawoffice-backup');

    const ociUnit = fs.readFileSync(path.join(REPO_ROOT, 'ops/linux/backup-replication/lawoffice-oci-export.service.example'), 'utf8');
    expect(ociUnit).toContain('ProtectSystem=strict');
    expect(ociUnit).toContain('ProtectHome=true');
    expect(ociUnit).toContain('TMPDIR=/tmp');
  });

  it('rejects identical lockFilePath === leaseFilePath and blocks retention when generation lease is held', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir);
    const exportDir = path.join(dir, 'export');
    const storageRoot = path.join(dir, 'storage');
    fs.mkdirSync(storageRoot, { recursive: true });
    const sameFile = path.join(dir, 'same.lock');

    await expect(runLocalBackupAndPublish({
      repoDir,
      exportDir,
      storageRoot,
      lockFilePath: sameFile,
      leaseFilePath: sameFile,
      databaseUrl: 'postgresql://synth:synth@127.0.0.1:5432/synth',
      resticPassword: 'synth-password',
      env: { NODE_ENV: 'test' },
    })).rejects.toThrow(/INVALID_LOCK_LEASE_CONFIG/);

    // Active generation lease blocks runRetentionPolicy with GENERATION_LEASE_HELD
    const leaseFile = path.join(dir, 'gen.lease');
    fs.writeFileSync(leaseFile, JSON.stringify({ ownerId: 'pub-active', pid: process.pid, host: os.hostname(), acquiredAtUtc: new Date().toISOString() }));
    expect(() => runRetentionPolicy({ resticRepo: repoDir, resticPassword: 'synth-password', leaseFilePath: leaseFile, dryRun: true })).toThrow(/GENERATION_LEASE_HELD/);
    fs.unlinkSync(leaseFile);
  });
});

describe('R2-05 writer-only OCI upload verification without OBJECT_READ', () => {
  const hmacKey = 'r2-05-hmac-key-0123456789abcdef';
  const relVer = 'v0.1.0-r2';
  const gitRev = 'abcdef1234567890abcdef1234567890abcdef12';

  it('enforces 0 writer GET calls on happy path, verifies missing/malformed ETag via HEAD, and fails closed on lost pack or HEAD 403', async () => {
    const dir = makeTempDir();
    const { repoDir, packDigests } = makeFakeResticRepo(dir, [{ name: 'p0', content: Buffer.alloc(32 * 1024, 0x55) }]);
    const exportDir = path.join(dir, 'export');
    const cachePath = path.join(dir, 'cache.json');
    const statusLedgerPath = path.join(dir, 'status.json');
    const wk = { accessKeyId: 'w-r25', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r25', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    const snap = () => makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() });
    try {
      // Confirm writer GET object is forbidden (403) on the test double
      const writer = createS3CompatClient({ endpoint: oci.url, region: 'me-jeddah-1', bucket: oci.bucket, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, allowLoopbackHttp: true });
      await writer.putObject('probe/obj', Buffer.from('abc'));
      await expect(writer.getObject('probe/obj')).rejects.toThrow(/S3_ACCESS_DENIED/);
      oci.deleteObject('probe/obj');

      // 1. Happy path -> ZERO non-list GET calls by backup-writer
      const gA = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000250a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b25a', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      oci.clearRequestLog();
      const resA = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gA.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });
      expect(resA.ok).toBe(true);
      const writerGets = oci.requestLog.filter((e) => e.identity === 'backup-writer' && e.method === 'GET' && !e.query.includes('list-type=2'));
      expect(writerGets.length).toBe(0);

      // 2. Missing ETag + lost pack -> REMOTE_UPLOAD_UNVERIFIED, NO COMPLETE.json, preserves lastKnownGoodGenerationId
      const p1Buf = Buffer.alloc(32 * 1024, 0x56);
      const d1 = sha256Buffer(p1Buf);
      fs.mkdirSync(path.join(repoDir, 'data', d1.slice(0, 2)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'data', d1.slice(0, 2), d1), p1Buf);
      const gB = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261102T000000Z-0000250b', previousGenerationId: gA.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b25b', resticSnapshotId: '22222222', snapshotConsistentAt: '2026-11-02T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      oci.injectDeleteAfterPutOnce(d1);
      oci.injectMissingPutEtagOnce(d1);
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/REMOTE_UPLOAD_UNVERIFIED/);
      expect(oci.objects.has(`generations/${gB.generationId}/COMPLETE.json`)).toBe(false);
      expect(readStatusLedger(statusLedgerPath).targets.oci_object_storage.lastKnownGoodGenerationId).toBe(gA.generationId);

      // 3. Missing ETag with intact pack -> verified via HEAD (OBJECT_INSPECT), 0 GET calls, succeeds!
      oci.clearRequestLog();
      oci.injectMissingPutEtagOnce(d1);
      const resB = await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gB.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });
      expect(resB.ok).toBe(true);
      expect(oci.requestLog.some((e) => e.method === 'HEAD' && e.path.includes(d1))).toBe(true);
      expect(oci.requestLog.filter((e) => e.method === 'GET' && !e.query.includes('list-type=2')).length).toBe(0);

      // 4. Malformed multipart ETag + HEAD 403 -> REMOTE_VERIFICATION_FORBIDDEN
      const p2Buf = Buffer.alloc(32 * 1024, 0x57);
      const d2 = sha256Buffer(p2Buf);
      fs.mkdirSync(path.join(repoDir, 'data', d2.slice(0, 2)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'data', d2.slice(0, 2), d2), p2Buf);
      const gC = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261103T000000Z-0000250c', previousGenerationId: gB.generationId, backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b25c', resticSnapshotId: '33333333', snapshotConsistentAt: '2026-11-03T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      oci.injectMalformedPutEtagOnce('deadbeef-2', d2);
      oci.injectStatusOnce('HEAD', d2, 403);
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: gC.generationId, hmacKey, requireHmac: true, inventoryCachePath: cachePath, statusLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() }))
        .rejects.toThrow(/REMOTE_VERIFICATION_FORBIDDEN/);
      expect(packDigests.length).toBe(1);
    } finally {
      await oci.close();
    }
  });
});

describe('R2-06 hard pre-request OCI API budget ceiling & locked budget ledger', () => {
  const hmacKey = 'r2-06-hmac-key-0123456789abcdef';
  const relVer = 'v0.1.0-r2';
  const gitRev = 'abcdef1234567890abcdef1234567890abcdef12';

  it('stops multi-page ListObjectsV2 strictly at ceiling (13/13, ZERO request #14) and blocks 0 remaining capacity with 0 calls', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir, Array.from({ length: 12 }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(32 * 1024, (i + 1) & 0xff) })));
    const exportDir = path.join(dir, 'export');
    const budgetLedgerPath = path.join(dir, 'budget.json');
    const wk = { accessKeyId: 'w-r26', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-r26', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    const snap = () => makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() });
    try {
      const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000260a', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'b26', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: relVer, gitRevision: gitRev, hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: snap() });

      // 0 remaining capacity -> 0 wire requests
      oci.clearRequestLog();
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: { ...snap(), ociApiRequestsUsed: 40_000 } }))
        .rejects.toThrow(/BUDGET_OCI_API_EXCEEDED/);
      expect(oci.requestLog.length).toBe(0);

      // 13 remaining capacity with maxKeys=1 -> stops strictly at <= 13 requests (ZERO #14!)
      oci.setMaxListKeys(1);
      oci.clearRequestLog();
      await expect(replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, budgetLedgerPath, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: { ...snap(), ociApiRequestsUsed: 39_987 } }))
        .rejects.toThrow(/BUDGET_OCI_API_EXCEEDED/);
      expect(oci.requestLog.length).toBeLessThanOrEqual(13);
      expect(oci.requestLog.length).toBe(13);

      const ledger = readBudgetLedger(budgetLedgerPath);
      expect(ledger.actuals[ledger.actuals.length - 1].actualApiRequests).toBe(13);

      // Concurrent reserveBudget calls on shared locked ledger never lose updates
      await Promise.all([
        Promise.resolve().then(() => reserveBudget(budgetLedgerPath, { reservationId: 'c-1', apiRequests: 10, storageBytes: 0, egressBytes: 0, driveBytes: 0, createdAtUtc: new Date().toISOString() })),
        Promise.resolve().then(() => reserveBudget(budgetLedgerPath, { reservationId: 'c-2', apiRequests: 20, storageBytes: 0, egressBytes: 0, driveBytes: 0, createdAtUtc: new Date().toISOString() })),
      ]);
      const finalLedger = readBudgetLedger(budgetLedgerPath) as { reservations: Array<{ reservationId: string }> };
      expect(finalLedger.reservations.some((r) => r.reservationId === 'c-1')).toBe(true);
      expect(finalLedger.reservations.some((r) => r.reservationId === 'c-2')).toBe(true);
    } finally {
      await oci.close();
    }
  });
});

describe('R2 combined resilience test', () => {
  it('survives overlapping Workers, dropped response, transient outage, missing Drive pack, and restores via HTTP adapter after oci.close()', async () => {
    const dir = makeTempDir();
    const { repoDir } = makeFakeResticRepo(dir, Array.from({ length: 6 }, (_, i) => ({ name: `p${i}`, content: Buffer.alloc(32 * 1024, (i + 1) & 0xff) })));
    const exportDir = path.join(dir, 'export');
    const hmacKey = 'r2-combined-hmac-0123456789abcdef';
    const wk = { accessKeyId: 'w-rcmb', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const rk = { accessKeyId: 'r-rcmb', secretAccessKey: crypto.randomBytes(16).toString('hex') };
    const oci = await startOciObjectStorageDouble({ writerKey: wk, readerKey: rk });
    const drv = await startGoogleDriveDouble({ driveRootFolderId: 'r2CmbRoot', quotaBytes: 50_000_000 });
    const ociCfg = { namespace: 'ns1', bucketName: oci.bucket, region: 'me-jeddah-1', identityRole: 'backup-writer', endpointOverride: oci.url, allowLoopbackEndpoint: true };
    try {
      const g = await publishLocalGeneration({ repoDir, exportDir, generationId: 'gen-20261101T000000Z-0000c001', backupSetId: 'drill:local:t20', backupHostId: 'h1', sourceBackupId: 'bcmb', resticSnapshotId: '11111111', snapshotConsistentAt: '2026-11-01T00:00:00.000Z', appReleaseVersion: 'v0.1.0-r2', gitRevision: 'abcdef1234567890abcdef1234567890abcdef12', hmacKey });
      await replicateGenerationToOci({ ociConfig: ociCfg, accessKeyId: wk.accessKeyId, secretAccessKey: wk.secretAccessKey, exportDir, generationId: g.generationId, hmacKey, requireHmac: true, cloudReplicationEnabled: true, tenancyTier: 'ALWAYS_FREE_ONLY', paygUpgraded: false, usageSnapshot: makeFreshUsageSnapshot({ capturedAtUtc: new Date().toISOString() }) });

      const coordinator = createInMemorySyncCoordinator();
      const wEnv = {
        WORKER_SYNC_ENABLED: 'true',
        ALLOW_LOOPBACK_ENDPOINTS: 'true',
        OCI_REGION: 'me-jeddah-1',
        OCI_NAMESPACE: 'ns1',
        OCI_BUCKET_NAME: oci.bucket,
        OCI_ENDPOINT_OVERRIDE: oci.url,
        OCI_ACCESS_KEY_ID: rk.accessKeyId,
        OCI_SECRET_KEY: rk.secretAccessKey,
        GOOGLE_TOKEN_ENDPOINT: drv.tokenEndpoint,
        GOOGLE_DRIVE_API_BASE_URL: drv.apiBaseUrl,
        GOOGLE_DRIVE_UPLOAD_BASE_URL: drv.uploadBaseUrl,
        GOOGLE_CLIENT_ID: 'c',
        GOOGLE_CLIENT_SECRET: 's',
        GOOGLE_REFRESH_TOKEN: 'r',
        DRIVE_ROOT_FOLDER_ID: 'r2CmbRoot',
        MAX_SUBREQUESTS_PER_RUN: '36',
        MAX_RETRIES: '0',
        REQUIRE_MANIFEST_HMAC: 'true',
        REPLICATION_MANIFEST_HMAC_KEY: hmacKey,
      };

      // Overlapping call + dropped create response + transient 503
      drv.injectDropResponseAfterCreateOnce('repo/data/');
      const [o1, o2] = await Promise.all([
        runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} }),
        runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} }),
      ]);
      expect([o1, o2].some((r) => r.errorCode === 'SYNC_LEASE_ACTIVE')).toBe(true);

      // Delete one copied pack mid-flight & recover
      const somePack = Array.from(drv.files.values()).find((f) => (f.appProperties.diwanRepoPath || '').startsWith('repo/data/'));
      if (somePack) drv.deleteFileByRepoPath(somePack.appProperties.diwanRepoPath);
      drv.injectStatusOnce('GET', '/drive/v3/files', 503);

      let finalRes = null;
      for (let i = 0; i < 12; i += 1) {
        finalRes = await runOciToDriveSync(wEnv, { coordinator, sleepFn: async () => {} });
        if (finalRes.status === 'COMPLETE') break;
      }
      expect(finalRes?.status).toBe('COMPLETE');
      expect(drv.files.size).toBe(12); // 6 packs + 4 meta + manifest + COMPLETE (0 duplicates!)

      await oci.close();
      const adapter = createGoogleDriveRecoveryAdapter({ allowLoopbackEndpoints: true, tokenEndpoint: drv.tokenEndpoint, driveApiBaseUrl: drv.apiBaseUrl, clientId: 'c', clientSecret: 's', refreshToken: 'r', driveRootFolderId: 'r2CmbRoot' });
      const recon = await reconstructRepositoryFromTarget({ target: 'google_drive', adapter, generationId: g.generationId, hmacKey, requireHmac: true });
      expect(recon.ok).toBe(true);
      recon.cleanup();
    } finally {
      await oci.close().catch(() => {});
      await drv.close();
    }
  });
});
