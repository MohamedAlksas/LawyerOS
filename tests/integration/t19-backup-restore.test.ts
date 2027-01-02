import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { Pool, Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { base32 } from '@better-auth/utils/base32';
import { createPrismaPgAdapter } from '@/lib/prisma-pg-adapter';
import { encryptPartyIdentity, decryptPartyIdentity } from '@/lib/crypto/party-identity';
import {
  acquireBackupWriteGate,
  assertWritesAllowed,
  assertWritesAllowedInTx,
  createBackupRun,
  drainInFlightTransactions,
  DrainTimeoutError,
  getBackupWriteGateStatus,
  listRestoreReviewQueue,
  MaintenanceWriteBlockedError,
  reconcileAbandonedBackups,
  reconcileRestoredJobs,
  releaseBackupWriteGate,
  renewBackupWriteGate,
  revokeAllSessionsForRestore,
} from '@/modules/operations';
import {
  beginUpload,
  cleanupExpiredUploadAttempts,
  createLocalDocumentStorage,
  finalizeUpload,
  reconcileAndCleanupDocumentStorage,
  uploadAttemptBytes,
} from '@/modules/documents';
import {
  cleanupExpiredExports,
  runExportWorkerTick,
} from '@/modules/operations/export-service';
import { cleanupExpiredImportStaging } from '@/modules/operations/import-service';
import { claimNextReminderJob, runReminderWorkerTick } from '@/worker/reminder-worker';
import {
  createDedicatedTestDatabase,
  validateTestEnvironment,
} from '../helpers/test-db';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import {
  LEGACY_C6A7495_COMMIT,
  LEGACY_C6A7495_LATEST_MIGRATION,
  LEGACY_C6A7495_MIGRATION_COUNT,
  LEGACY_C6A7495_PINS,
  materializeLegacyC6a7495Producer,
} from '../helpers/t19-r1-c6a7495-producer';
import {
  assertActiveDockerContextIsLocal,
  assertDisposableLocalResticRepo,
  assertPlannedRemovalsWithinInventory,
  buildIsolatedResticCliEnv,
  buildIsolatedTestEnv,
  verifyComposeResticTargetMount,
} from '../helpers/t19-test-isolation';
import { runCoordinatedBackup } from '../../ops/scripts/run-backup.mjs';
import {
  certifyRestoredEnvironment as certifyRestoredEnvironmentRaw,
  runCleanRestore,
} from '../../ops/scripts/run-restore.mjs';
import { runRetentionPolicy as runRetentionPolicyRaw } from '../../ops/scripts/run-retention.mjs';
import { reconcileBackupRuns } from '../../ops/scripts/reconcile-backups.mjs';
import {
  buildGenuineMultipagePdf,
  obtainSessionCookieViaHttp,
  startIsolatedAppServer as startIsolatedAppServerRaw,
  verifyRestoredAppHttp,
} from '../../ops/scripts/verify-restored-app.mjs';
import {
  encryptKeyEscrowBundle,
  writeEscrowBundleFile,
} from '../../ops/scripts/key-escrow.mjs';
import {
  BACKUP_GATE_LOCK_KEY,
  BACKUP_GATE_LOCK_NS,
  ensureLocalResticRepoInitialized,
  verificationImage,
  PINNED_POSTGRES_IMAGE,
  readBuildReleaseIdentity as readBuildReleaseIdentityRaw,
  runPgTool as runPgToolRaw,
  runRestic as runResticRaw,
  sha256Buffer,
} from '../../ops/scripts/backup-lib.mjs';
import { postDrillReport as postDrillReportRaw } from '../../ops/scripts/drill-t19-backup-restore.mjs';
import { writeBuildReleaseIdentity as writeBuildReleaseIdentityRaw } from '../../ops/scripts/write-build-release-identity.mjs';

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
const FALLBACK_APP_RELEASE_VERSION = 'rel-t19-int-test-001';
const FALLBACK_GIT_REVISION = '1234567890abcdef1234567890abcdef12345678';

function getTestReleaseIdentity(): {
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId?: string;
  buildArtifactSha256?: string;
  fromBuild: boolean;
} {
  try {
    const id = readBuildReleaseIdentity(process.cwd());
    return {
      appReleaseVersion: id.appReleaseVersion,
      gitRevision: id.gitRevision,
      nextBuildId: id.nextBuildId,
      buildArtifactSha256: id.buildArtifactSha256,
      fromBuild: true,
    };
  } catch {
    return {
      appReleaseVersion: FALLBACK_APP_RELEASE_VERSION,
      gitRevision: FALLBACK_GIT_REVISION,
      fromBuild: false,
    };
  }
}

function makeReleaseIdentityProof(rel: {
  appReleaseVersion: string;
  gitRevision: string;
  nextBuildId?: string | null;
  buildArtifactSha256?: string | null;
}) {
  return {
    buildVerified: true,
    observedAppReleaseVersion: rel.appReleaseVersion,
    observedGitRevision: rel.gitRevision,
    observedNextBuildId: rel.nextBuildId ?? null,
    observedBuildArtifactSha256: rel.buildArtifactSha256 ?? null,
  };
}

const runRestic = runResticRaw as unknown as (opts: Record<string, unknown>) => {
  status: number | null;
  stdout: string;
  stderr: string;
};
const runPgTool = runPgToolRaw as unknown as (opts: Record<string, unknown>) => {
  status: number | null;
  stdout: string;
  stderr: string;
};
const runRetentionPolicy = runRetentionPolicyRaw as unknown as (opts: Record<string, unknown>) => {
  ok: boolean;
  dryRun: boolean;
  backupSetId: string;
  backupHostId: string;
  policy: { keepDaily: number; keepWeekly: number; keepMonthly: number };
  plannedKeepIds: string[];
  plannedRemoveIds: string[];
  removedSnapshotIds: string[];
  preservedSnapshotIds: string[];
  preservedSnapshotCount: number;
  unclassifiedSnapshotIds: string[];
  unrelatedSnapshotIds: string[];
  otherSnapshotsPreservedCount: number;
  checkAfterPruneOk: boolean;
  r2StorageProjection: { overFreeTierNow: boolean; overFreeTier12m: boolean; estimatedMonthlyUsdAt12m: number };
};
const certifyRestoredEnvironment = certifyRestoredEnvironmentRaw as unknown as (opts: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: string;
  drillId: string;
  rpoGapSeconds: number;
  rtoDurationSeconds: number;
  rpoTargetMet: boolean;
  rtoTargetMet: boolean;
  stage1CompletedAt: string | null;
  scriptDurationMs: number | null;
  scriptDurationSeconds: number | null;
  totalRecoveryElapsedMs: number | null;
  totalRecoveryElapsedSeconds: number | null;
  appReleaseVersion: string | null;
  gitRevision: string | null;
  legacyReleaseMetadataWaived: boolean;
}>;
const startIsolatedAppServer = startIsolatedAppServerRaw as unknown as (opts: {
  appDir?: string;
  databaseUrl: string;
  storageRoot: string;
  betterAuthSecret: string;
  partyIdentityKeys: Record<string, string>;
  currentKeyId: string;
  partyIdempotencySecret?: string;
  restoreMode?: boolean;
  opsDir?: string;
  drillReportToken?: string;
  extraEnv?: Record<string, string>;
  readyTimeoutMs?: number;
}) => Promise<{ baseUrl: string; port: number; stop: () => Promise<void> }>;
import { runHealthCheck } from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';

const REPO_ROOT = process.cwd();
const PRISMA_CLI = path.resolve(REPO_ROOT, 'node_modules/prisma/build/index.js');
const T19_MIG_1 = '20261221000000_t19_backup_runs_and_gate';
const T19_MIG_2 = '20261221010000_t19_restore_drill_evidence';
const T19_MIG_3 = '20261222000000_t19_restore_stage_metrics';
const PASSKEY_MIG = '20261227000000_add_passkey';
const TEAM_MIG = '20270102000000_team_identity';
const RECOVERY_MIG = '20261230000000_t20_reversible_entries';
const REMEMBERED_BROWSER_MIG = '20261229000000_add_remembered_browser';

interface ExpectedRetentionInput {
  id: string;
  time: string;
}

function getIsoWeekKeyUtc(d: Date): string {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((date.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function computeExpectedRetentionSets(
  snapshots: ExpectedRetentionInput[],
  policy: { keepDaily: number; keepWeekly: number; keepMonthly: number }
): { keepIds: string[]; removeIds: string[] } {
  const sorted = [...snapshots].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const keepSet = new Set<string>();

  const dailySeen = new Set<string>();
  const weeklySeen = new Set<string>();
  const monthlySeen = new Set<string>();

  for (const snap of sorted) {
    const d = new Date(snap.time);
    const dayKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const weekKey = getIsoWeekKeyUtc(d);
    const monthKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

    if (dailySeen.size < policy.keepDaily && !dailySeen.has(dayKey)) {
      dailySeen.add(dayKey);
      keepSet.add(snap.id);
    }
    if (weeklySeen.size < policy.keepWeekly && !weeklySeen.has(weekKey)) {
      weeklySeen.add(weekKey);
      keepSet.add(snap.id);
    }
    if (monthlySeen.size < policy.keepMonthly && !monthlySeen.has(monthKey)) {
      monthlySeen.add(monthKey);
      keepSet.add(snap.id);
    }
  }

  // Match restic 0.17.3 bucket behavior: when any active keep-* bucket is still unfilled
  // (seen < limit), restic retains the oldest snapshot in the scoped list as well.
  if (sorted.length > 0) {
    const oldest = sorted[sorted.length - 1]!;
    if (
      (policy.keepDaily > 0 && dailySeen.size < policy.keepDaily) ||
      (policy.keepWeekly > 0 && weeklySeen.size < policy.keepWeekly) ||
      (policy.keepMonthly > 0 && monthlySeen.size < policy.keepMonthly)
    ) {
      keepSet.add(oldest.id);
    }
  }

  const keepIds = snapshots.map((s) => s.id).filter((id) => keepSet.has(id)).sort();
  const removeIds = snapshots.map((s) => s.id).filter((id) => !keepSet.has(id)).sort();
  return { keepIds, removeIds };
}

function runPrismaMigrateDeploy(dbUrl: string) {
  const res = spawnSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy'], {
    cwd: REPO_ROOT,
    env: buildIsolatedTestEnv({ extra: { DATABASE_URL: dbUrl, NODE_ENV: 'test' } }),
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`prisma migrate deploy failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

function makePrisma(dbUrl: string): PrismaClient {
  return new PrismaClient({ adapter: createPrismaPgAdapter(dbUrl) });
}

function makeSiblingDbUrl(baseUrl: string, dbName: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function createEmptySiblingDb(adminUrl: string, dbName: string): Promise<string> {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }
  return makeSiblingDbUrl(adminUrl, dbName);
}

async function dropSiblingDb(adminUrl: string, dbName: string): Promise<void> {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } catch {
    // best-effort cleanup
  } finally {
    await admin.end().catch(() => {});
  }
}

function spawnBackupSubprocess(envVars: Record<string, string>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      [path.resolve(REPO_ROOT, 'ops/scripts/run-backup.mjs')],
      {
        cwd: REPO_ROOT,
        env: buildIsolatedTestEnv({ extra: envVars }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('T19 Integration: Consistent backup, key escrow, clean RESTORE_MODE recovery & retention', () => {
  let baseTestDbUrl: string;
  let srcDbUrl: string;
  let srcPool: Pool;
  let srcDrop: () => Promise<void>;
  let srcPrisma: PrismaClient;

  let upgradeDbName: string;
  let restoreDbName: string;
  let restoreDbUrl: string;
  let sentinelDbName: string;

  let workRoot: string;
  let srcStorageRoot: string;
  let srcReadyRoot: string;
  let resticRepo: string;
  let markerPath: string;
  let escrowPath: string;

  const resticPassword = `t19-restic-${crypto.randomBytes(12).toString('hex')}`;
  const escrowPassphrase = `t19-escrow-${crypto.randomBytes(12).toString('hex')}`;
  const oldKeyId = 't19-key-old';
  const curKeyId = 't19-key-cur';
  const oldKeyHex = crypto.randomBytes(32).toString('hex');
  const curKeyHex = crypto.randomBytes(32).toString('hex');
  const betterAuthSecret = crypto.randomBytes(32).toString('hex');

  let ownerId: string;
  let ownerEmail: string;
  let ownerPassword: string;
  let ownerTotpSecret: string;
  let ownerBackupCodes: string[];
  let preBackupSessionCookie: string;
  let party1Id: string;
  let party2Id: string;
  let matterId: string;
  let mpId: string;
  let hearingId: string;
  let docId: string;
  let ver1Id: string;
  let ver2Id: string;
  let ver1Key: string;
  let ver2Key: string;
  let ver1Bytes: Buffer;
  let ver2Bytes: Buffer;
  const pdfV2Page1 = 'T19 Integration Page One';
  const pdfV2Page2 = 'T19 Integration Page Two';
  let overdueJobId: string;
  let overdueDeliveryId: string;
  let overdueExportJobId: string;
  let verifiedBackupResult: Awaited<ReturnType<typeof runCoordinatedBackup>>;

  const createdTempDirs: string[] = [];
  const createdExtraDbNames: string[] = [];

  beforeAll(async () => {
    const env = validateTestEnvironment();
    baseTestDbUrl = env.TEST_DATABASE_URL!;
    const suffix = `${process.pid}_${Date.now()}`;
    upgradeDbName = `lawoffice_t19_upg_${suffix}`;
    restoreDbName = `lawoffice_t19_rst_${suffix}`;
    sentinelDbName = `lawoffice_t19_snt_${suffix}`;

    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-int-${suffix}-`));
    createdTempDirs.push(workRoot);
    srcStorageRoot = path.join(workRoot, 'src-storage');
    srcReadyRoot = path.join(srcStorageRoot, 'ready');
    resticRepo = path.join(workRoot, 'restic-repo');
    markerPath = path.join(workRoot, 'ops', 'backup-status.json');
    escrowPath = path.join(workRoot, 'escrow', 'keys.enc.json');
    fs.mkdirSync(srcReadyRoot, { recursive: true });
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });

    const bundle = encryptKeyEscrowBundle({
      passphrase: escrowPassphrase,
      payload: {
        partyIdentityKeys: {
          [oldKeyId]: oldKeyHex,
          [curKeyId]: curKeyHex,
        },
        betterAuthSecret,
        partyIdempotencySecret: betterAuthSecret,
      },
    });
    writeEscrowBundleFile(escrowPath, bundle);

    const dedicated = await createDedicatedTestDatabase();
    srcDbUrl = dedicated.url;
    srcPool = dedicated.pool;
    srcDrop = dedicated.drop;
    runPrismaMigrateDeploy(srcDbUrl);
    srcPrisma = makePrisma(srcDbUrl);

    ownerId = crypto.randomUUID();
    ownerEmail = `owner.t19.${suffix}@synthetic.local`;
    ownerPassword = `T19Owner!${suffix}`;
    party1Id = crypto.randomUUID();
    party2Id = crypto.randomUUID();
    matterId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const procId = crypto.randomUUID();
    hearingId = crypto.randomUUID();
    mpId = crypto.randomUUID();
    docId = crypto.randomUUID();
    ver1Id = crypto.randomUUID();
    ver2Id = crypto.randomUUID();
    overdueJobId = crypto.randomUUID();
    overdueDeliveryId = crypto.randomUUID();
    overdueExportJobId = crypto.randomUUID();

    const hashed = await hashPassword(ownerPassword);
    ownerTotpSecret = base32.encode(crypto.randomBytes(20)).replace(/=+$/, '');
    ownerBackupCodes = [`t19rc0-${suffix.slice(-5)}`, `t19rc1-${suffix.slice(-5)}`];
    const encTotpSecret = await symmetricEncrypt({
      key: betterAuthSecret,
      data: 'base32:' + ownerTotpSecret,
    });
    const encBackupCodes = await symmetricEncrypt({
      key: betterAuthSecret,
      data: JSON.stringify(ownerBackupCodes),
    });
    await srcPrisma.user.create({
      data: {
        id: ownerId,
        name: 'محامي تجربة T19',
        email: ownerEmail,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
        credentialVersion: 1,
      },
    });
    await srcPrisma.account.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        providerId: 'credential',
        accountId: ownerId,
        password: hashed,
      },
    });
    await srcPrisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        secret: encTotpSecret,
        backupCodes: encBackupCodes,
        verified: true,
      },
    });
    await srcPrisma.officeBootstrap.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        isClosed: true,
        closedAt: new Date(),
        ownerId,
      },
      update: {
        isClosed: true,
        closedAt: new Date(),
        ownerId,
      },
    });

    await srcPrisma.party.createMany({
      data: [
        {
          id: party1Id,
          kind: 'PERSON',
          name: 'موكل أول T19',
          nameNormalized: 'موكل اول t19',
          createdById: ownerId,
          updatedById: ownerId,
        },
        {
          id: party2Id,
          kind: 'PERSON',
          name: 'موكل ثان T19',
          nameNormalized: 'موكل ثان t19',
          createdById: ownerId,
          updatedById: ownerId,
        },
      ],
    });

    const encOld = encryptPartyIdentity({
      plaintext: '28801010101010',
      partyId: party1Id,
      identificationType: 'NATIONAL_ID',
      keyId: oldKeyId,
      overrideKey: oldKeyHex,
    });
    const encCur = encryptPartyIdentity({
      plaintext: '29505050505050',
      partyId: party2Id,
      identificationType: 'NATIONAL_ID',
      keyId: curKeyId,
      overrideKey: curKeyHex,
    });
    await srcPrisma.partyIdentity.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          partyId: party1Id,
          identificationType: 'NATIONAL_ID',
          ciphertext: encOld.ciphertext,
          iv: encOld.iv,
          authTag: encOld.authTag,
          keyId: encOld.keyId,
          encryptionVersion: encOld.encryptionVersion,
          lastFour: encOld.lastFour,
          createdById: ownerId,
        },
        {
          id: crypto.randomUUID(),
          partyId: party2Id,
          identificationType: 'NATIONAL_ID',
          ciphertext: encCur.ciphertext,
          iv: encCur.iv,
          authTag: encCur.authTag,
          keyId: encCur.keyId,
          encryptionVersion: encCur.encryptionVersion,
          lastFour: encCur.lastFour,
          createdById: ownerId,
        },
      ],
    });

    await srcPrisma.matter.create({
      data: {
        id: matterId,
        fileCode: `T19-${suffix.slice(-6)}`,
        title: 'قضية تحقق النسخ الاحتياطي',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await srcPrisma.matterParty.create({
      data: {
        id: mpId,
        matterId,
        partyId: party1Id,
        role: 'CLIENT',
        billingEnabled: true,
        isPrimaryContact: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await srcPrisma.court.create({
      data: {
        id: courtId,
        name: 'محكمة القاهرة الابتدائية',
        nameNormalized: 'محكمه القاهره الابتدائيه',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await srcPrisma.proceeding.create({
      data: {
        id: procId,
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await srcPrisma.hearing.create({
      data: {
        id: hearingId,
        proceedingId: procId,
        hearingDate: new Date('2026-10-30T00:00:00.000Z'),
        status: 'SCHEDULED',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const feeRecAccId = crypto.randomUUID();
    const feeBasisAccId = crypto.randomUUID();
    const cashAccId = crypto.randomUUID();
    const expRecAccId = crypto.randomUUID();
    const advAccId = crypto.randomUUID();
    await srcPrisma.moneyAccount.createMany({
      data: [
        { id: feeRecAccId, type: 'FEE_RECEIVABLE', matterId, clientMatterPartyId: mpId },
        { id: feeBasisAccId, type: 'FEE_BASIS', matterId, clientMatterPartyId: mpId },
        { id: cashAccId, type: 'CASH_CLEARING', cashMethod: 'CASH' },
        { id: expRecAccId, type: 'EXPENSE_RECEIVABLE', matterId, clientMatterPartyId: mpId },
        { id: advAccId, type: 'CLIENT_ADVANCE', matterId, clientMatterPartyId: mpId },
      ],
    });
    const txFeeId = crypto.randomUUID();
    const txPayId = crypto.randomUUID();
    const txExpId = crypto.randomUUID();
    const txAdvId = crypto.randomUUID();
    const feeDebitLineId = crypto.randomUUID();
    const payCreditLineId = crypto.randomUUID();
    const expDebitLineId = crypto.randomUUID();
    const feeAgreementId = crypto.randomUUID();
    await srcPrisma.$transaction(async (tx) => {
      await tx.moneyTransaction.createMany({
        data: [
          {
            id: txFeeId,
            kind: 'FEE_CHARGE',
            status: 'DRAFT',
            transactionDate: new Date('2026-10-01T00:00:00.000Z'),
            totalAmountPiastres: 1_500_000n,
            description: 'أتعاب محاماة متفق عليها',
            matterId,
            createdById: ownerId,
          },
          {
            id: txPayId,
            kind: 'FEE_PAYMENT',
            status: 'DRAFT',
            transactionDate: new Date('2026-10-02T00:00:00.000Z'),
            totalAmountPiastres: 500_000n,
            paymentMethod: 'CASH',
            description: 'دفعة من الأتعاب',
            matterId,
            payerPartyId: party1Id,
            createdById: ownerId,
          },
          {
            id: txExpId,
            kind: 'REIMBURSABLE_EXPENSE',
            status: 'DRAFT',
            transactionDate: new Date('2026-10-03T00:00:00.000Z'),
            totalAmountPiastres: 120_000n,
            paymentMethod: 'CASH',
            description: 'رسوم قضائية مستردة',
            matterId,
            createdById: ownerId,
          },
          {
            id: txAdvId,
            kind: 'ADVANCE_RECEIPT',
            status: 'DRAFT',
            transactionDate: new Date('2026-10-04T00:00:00.000Z'),
            totalAmountPiastres: 200_000n,
            paymentMethod: 'CASH',
            description: 'أمانة مصروفات مستقلة',
            matterId,
            payerPartyId: party1Id,
            createdById: ownerId,
          },
        ],
      });
      await tx.moneyLine.createMany({
        data: [
          { id: feeDebitLineId, transactionId: txFeeId, accountId: feeRecAccId, side: 'DEBIT', amountPiastres: 1_500_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txFeeId, accountId: feeBasisAccId, side: 'CREDIT', amountPiastres: 1_500_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txPayId, accountId: cashAccId, side: 'DEBIT', amountPiastres: 500_000n },
          { id: payCreditLineId, transactionId: txPayId, accountId: feeRecAccId, side: 'CREDIT', amountPiastres: 500_000n, matterId, clientMatterPartyId: mpId },
          { id: expDebitLineId, transactionId: txExpId, accountId: expRecAccId, side: 'DEBIT', amountPiastres: 120_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txExpId, accountId: cashAccId, side: 'CREDIT', amountPiastres: 120_000n },
          { id: crypto.randomUUID(), transactionId: txAdvId, accountId: cashAccId, side: 'DEBIT', amountPiastres: 200_000n },
          { id: crypto.randomUUID(), transactionId: txAdvId, accountId: advAccId, side: 'CREDIT', amountPiastres: 200_000n, matterId, clientMatterPartyId: mpId },
        ],
      });
      await tx.moneyTransaction.updateMany({
        where: { id: { in: [txFeeId, txPayId, txExpId, txAdvId] } },
        data: { status: 'POSTED', postedById: ownerId, postedAt: new Date('2026-10-04T12:00:00.000Z') },
      });
      await tx.moneyAllocation.create({
        data: {
          id: crypto.randomUUID(),
          settlementLineId: payCreditLineId,
          receivableLineId: feeDebitLineId,
          amountPiastres: 500_000n,
          action: 'APPLY',
          createdById: ownerId,
        },
      });
      await tx.feeAgreement.create({
        data: {
          id: feeAgreementId,
          matterId,
          clientMatterPartyId: mpId,
          description: 'اتفاق أتعاب محاماة T19',
          chargingMethod: 'FIXED',
          status: 'APPROVED',
          totalAmountPiastres: 1_500_000n,
          currency: 'EGP',
          agreementDate: new Date('2026-10-01T00:00:00.000Z'),
          approvedAt: new Date('2026-10-01T12:00:00.000Z'),
          approvedById: ownerId,
          approvedTransactionId: txFeeId,
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await tx.feeCharge.create({
        data: {
          id: crypto.randomUUID(),
          feeAgreementId,
          matterId,
          clientMatterPartyId: mpId,
          installmentNumber: 1,
          description: 'قسط أتعاب T19',
          amountPiastres: 1_500_000n,
          currency: 'EGP',
          receivableLineId: feeDebitLineId,
          createdById: ownerId,
        },
      });
      await tx.expense.create({
        data: {
          id: crypto.randomUUID(),
          expenseGroupId: crypto.randomUUID(),
          matterId,
          clientMatterPartyId: mpId,
          description: 'رسوم قضائية مستردة T19',
          category: 'COURT_FEES',
          expenseDate: new Date('2026-10-03T00:00:00.000Z'),
          amountPiastres: 120_000n,
          currency: 'EGP',
          funding: 'LAWYER',
          reimbursable: true,
          transactionId: txExpId,
          ledgerLineId: expDebitLineId,
          createdById: ownerId,
        },
      });
    });

    ver1Bytes = buildSyntheticPdf('T19 v1', 4096);
    ver2Bytes = buildGenuineMultipagePdf({
      title: 'LawOffice T19 Integration',
      page1Text: pdfV2Page1,
      page2Text: pdfV2Page2,
    });
    ver1Key = `docs/${docId}/v1.pdf`;
    ver2Key = `docs/${docId}/v2.pdf`;
    fs.mkdirSync(path.join(srcReadyRoot, 'docs', docId), { recursive: true });
    fs.writeFileSync(path.join(srcReadyRoot, ver1Key), ver1Bytes);
    fs.writeFileSync(path.join(srcReadyRoot, ver2Key), ver2Bytes);

    await srcPrisma.document.create({
      data: {
        id: docId,
        matterId,
        title: 'ملف متعدد الصفحات T19',
        titleNormalized: 'ملف متعدد الصفحات t19',
        documentType: 'MEMORANDUM',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await srcPrisma.documentVersion.createMany({
      data: [
        {
          id: ver1Id,
          documentId: docId,
          versionNumber: 1,
          objectKey: ver1Key,
          originalFilename: 'memo-v1.pdf',
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: ver1Bytes.length,
          sha256: sha256Buffer(ver1Bytes),
          uploadStatus: 'READY',
          scanStatus: 'NOT_SCANNED_POLICY',
          createdById: ownerId,
        },
        {
          id: ver2Id,
          documentId: docId,
          versionNumber: 2,
          objectKey: ver2Key,
          originalFilename: 'memo-v2.pdf',
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: ver2Bytes.length,
          sha256: sha256Buffer(ver2Bytes),
          uploadStatus: 'READY',
          scanStatus: 'NOT_SCANNED_POLICY',
          createdById: ownerId,
        },
      ],
    });
    await srcPrisma.document.update({
      where: { id: docId },
      data: { currentVersionId: ver2Id },
    });

    await srcPrisma.jobRun.create({
      data: {
        id: overdueJobId,
        jobType: 'REMINDER_DELIVERY',
        sourceType: 'Hearing',
        sourceId: hearingId,
        scheduledAt: new Date(Date.now() - 2 * 3600_000),
        availableAt: new Date(Date.now() - 2 * 3600_000),
        status: 'PENDING',
        deduplicationKey: `t19-overdue-${hearingId}`,
        payload: { sourceVersion: 1 },
      },
    });
    await srcPrisma.reminderDelivery.create({
      data: {
        id: overdueDeliveryId,
        sourceType: 'Hearing',
        sourceId: hearingId,
        ruleKey: 'offset_1',
        scheduledAt: new Date(Date.now() - 2 * 3600_000),
        recipientUserId: ownerId,
        status: 'PENDING',
        title: 'تذكير متأخر',
        body: 'محتوى تجريبي',
        matterId,
        jobRunId: overdueJobId,
      },
    });
    await srcPrisma.exportJob.create({
      data: {
        id: overdueExportJobId,
        reportType: 'CLIENT_STATEMENT',
        format: 'PDF',
        status: 'QUEUED',
        requestedById: ownerId,
        requestedByName: 'محامي تجربة T19',
        scope: {},
        filterSummary: 't19-integration-queued-export',
      },
    });

    // Capture a REAL pre-backup signed session cookie from an isolated source Next.js server
    const srcApp = await startIsolatedAppServer({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      betterAuthSecret,
      partyIdentityKeys: { [oldKeyId]: oldKeyHex, [curKeyId]: curKeyHex },
      currentKeyId: curKeyId,
      partyIdempotencySecret: betterAuthSecret,
      restoreMode: false,
      opsDir: path.dirname(markerPath),
    });
    try {
      const login = await obtainSessionCookieViaHttp({
        baseUrl: srcApp.baseUrl,
        email: ownerEmail,
        password: ownerPassword,
        totpSecret: ownerTotpSecret,
      });
      expect(login.ok).toBe(true);
      expect(login.cookieHeader.length).toBeGreaterThan(0);
      preBackupSessionCookie = login.cookieHeader;
    } finally {
      await srcApp.stop().catch(() => {});
    }
  }, 180_000);

  afterAll(async () => {
    delete process.env.RESTORE_MODE;
    await srcPrisma?.$disconnect().catch(() => {});
    await srcPool?.end().catch(() => {});
    await srcDrop?.().catch(() => {});
    if (baseTestDbUrl) {
      await dropSiblingDb(baseTestDbUrl, upgradeDbName);
      await dropSiblingDb(baseTestDbUrl, restoreDbName);
      await dropSiblingDb(baseTestDbUrl, sentinelDbName);
      for (const extraName of createdExtraDbNames) {
        await dropSiblingDb(baseTestDbUrl, extraName);
      }
    }
    for (const d of createdTempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);

  it('Migration upgrade: upgrades T18 (50->57) & T19 R1 (52->57) preserving rows & pins, and verifies fresh 57 schema', async () => {
    const upgUrl = await createEmptySiblingDb(baseTestDbUrl, upgradeDbName);
    const migRoot = path.resolve(REPO_ROOT, 'prisma/migrations');
    const allMigDirs = fs.readdirSync(migRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(allMigDirs.length).toBe(57);
    const preT19 = allMigDirs.filter(
      (n) =>
        n !== T19_MIG_1 &&
        n !== T19_MIG_2 &&
        n !== T19_MIG_3 &&
        n !== PASSKEY_MIG &&
        n !== REMEMBERED_BROWSER_MIG && n !== RECOVERY_MIG && n !== TEAM_MIG
    );
    expect(preT19.length).toBe(50);

    const client = new Client({ connectionString: upgUrl });
    await client.connect();
    try {
      await client.query(`
        CREATE TABLE "_prisma_migrations" (
          "id" VARCHAR(36) PRIMARY KEY,
          "checksum" VARCHAR(64) NOT NULL,
          "finished_at" TIMESTAMPTZ,
          "migration_name" VARCHAR(255) NOT NULL,
          "logs" TEXT,
          "rolled_back_at" TIMESTAMPTZ,
          "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
          "applied_steps_count" INTEGER NOT NULL DEFAULT 0
        )
      `);
      for (const name of preT19) {
        const sqlPath = path.join(migRoot, name, 'migration.sql');
        const sql = fs.readFileSync(sqlPath);
        await client.query(sql.toString('utf8'));
        await client.query(
          `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
           VALUES ($1, $2, NOW(), $3, 1)`,
          [crypto.randomUUID(), sha256Buffer(sql), name]
        );
      }

      const uId = crypto.randomUUID();
      const pId = crypto.randomUUID();
      const dId = crypto.randomUUID();
      const vId = crypto.randomUUID();
      await client.query(
        `INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, 'PERSON', 'طرف سابق', 'طرف سابق', $2, $2, NOW(), NOW())`,
        [pId, uId]
      );
      await client.query(
        `INSERT INTO "document" ("id", "party_id", "title", "title_normalized", "document_type", "created_by_id", "updated_by_id")
         VALUES ($1, $2, 'مستند سابق', 'مستند سابق', 'OTHER', $3, $3)`,
        [dId, pId, uId]
      );
      await client.query(
        `INSERT INTO "document_version" ("id", "document_id", "version_number", "object_key", "original_filename", "size_bytes", "upload_status", "scan_status", "created_by_id")
         VALUES ($1, $2, 1, 'docs/legacy/v1.pdf', 'v1.pdf', 123, 'READY', 'NOT_SCANNED_POLICY', $3)`,
        [vId, dId, uId]
      );
      await client.query(
        `INSERT INTO "backup_file_pin" ("id", "backup_id", "document_version_id", "pinned_at")
         VALUES ($1, 'bkp-legacy-01', $2, NOW())`,
        [crypto.randomUUID(), vId]
      );

      runPrismaMigrateDeploy(upgUrl);

      const migCountRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL`);
      expect(migCountRes.rows[0].cnt).toBe(57);

      const upgPasskeyTblRes = await client.query(`SELECT to_regclass('public.passkey') AS passkey_tbl`);
      expect(upgPasskeyTblRes.rows[0].passkey_tbl).toBeTruthy();
      const upgRbTblRes = await client.query(
        `SELECT to_regclass('public.remembered_browser') AS rb_tbl, to_regclass('public.remembered_browser_session') AS rbs_tbl`
      );
      expect(upgRbTblRes.rows[0].rb_tbl).toBeTruthy();
      expect(upgRbTblRes.rows[0].rbs_tbl).toBeTruthy();

      const pinRes = await client.query(`SELECT "backup_id" FROM "backup_file_pin" WHERE "backup_id" = 'bkp-legacy-01'`);
      expect(pinRes.rowCount).toBe(1);

      const idxRes = await client.query(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('backup_run_single_active_idx', 'restore_drill_evidence_drill_id_key', 'restore_drill_evidence_event_timestamp_idx', 'restore_drill_stage_timing_drill_id_key')`
      );
      expect(idxRes.rowCount).toBe(4);

      // Verify upgrade from T19 R1 (52 -> 57) preserving existing restore_verification_record & restore_drill_evidence
      const r1DbName = `lawoffice_t19_r1upg_${process.pid}_${Date.now()}`;
      createdExtraDbNames.push(r1DbName);
      const r1Url = await createEmptySiblingDb(baseTestDbUrl, r1DbName);
      const r1Client = new Client({ connectionString: r1Url });
      await r1Client.connect();
      try {
        await r1Client.query(`
          CREATE TABLE "_prisma_migrations" (
            "id" VARCHAR(36) PRIMARY KEY,
            "checksum" VARCHAR(64) NOT NULL,
            "finished_at" TIMESTAMPTZ,
            "migration_name" VARCHAR(255) NOT NULL,
            "logs" TEXT,
            "rolled_back_at" TIMESTAMPTZ,
            "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "applied_steps_count" INTEGER NOT NULL DEFAULT 0
          )
        `);
        const preR2 = allMigDirs.filter(
          (n) => n !== T19_MIG_3 && n !== PASSKEY_MIG && n !== REMEMBERED_BROWSER_MIG && n !== RECOVERY_MIG && n !== TEAM_MIG
        );
        expect(preR2.length).toBe(52);
        for (const name of preR2) {
          const sql = fs.readFileSync(path.join(migRoot, name, 'migration.sql'));
          await r1Client.query(sql.toString('utf8'));
          await r1Client.query(
            `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
             VALUES ($1, $2, NOW(), $3, 1)`,
            [crypto.randomUUID(), sha256Buffer(sql), name]
          );
        }
        await r1Client.query(
          `INSERT INTO "restore_verification_record" (
             "id", "drill_id", "backup_id", "status", "restore_started_at",
             "manifest_file_count", "verified_file_count", "identities_verified_count",
             "old_sessions_revoked", "jobs_blocked_verified", "created_at"
           ) VALUES ($1, 'drill-r1-existing', 'bkp-r1-existing', 'VERIFIED', NOW(), 2, 2, 1, true, true, NOW())`,
          [crypto.randomUUID()]
        );
        await r1Client.query(
          `INSERT INTO "restore_drill_evidence" (
             "id", "drill_id", "script_duration_seconds", "rpo_target_met", "rto_target_met",
             "app_login_verified", "recovery_code_verified", "old_session_rejected_verified", "pdf_and_finance_verified",
             "event_timestamp", "created_at", "updated_at"
           ) VALUES ($1, 'drill-r1-existing', 14, true, true, true, true, true, true, NOW(), NOW(), NOW())`,
          [crypto.randomUUID()]
        );
        runPrismaMigrateDeploy(r1Url);
        expect(
          (await r1Client.query(`SELECT COUNT(*)::int AS cnt FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL`)).rows[0].cnt
        ).toBe(57);
        expect(
          (await r1Client.query(`SELECT to_regclass('public.passkey') AS passkey_tbl`)).rows[0].passkey_tbl
        ).toBeTruthy();
        expect(
          (await r1Client.query(`SELECT "script_duration_seconds" FROM "restore_drill_evidence" WHERE "drill_id" = 'drill-r1-existing'`)).rows[0].script_duration_seconds
        ).toBe(14);
        expect(
          (await r1Client.query(`SELECT COUNT(*)::int AS cnt FROM "restore_drill_stage_timing" WHERE "drill_id" = 'drill-r1-existing'`)).rows[0].cnt
        ).toBe(0);
        // Verify LEFT JOIN read matching ops-health.ts preserves scriptDurationSeconds=14 and keeps scriptDurationMs=null (never fabricated)
        const r1JoinRes = await r1Client.query(
          `SELECT e."script_duration_seconds", t."script_duration_ms", t."script_duration_seconds" AS "stage_script_duration_seconds"
           FROM "restore_verification_record" r
           LEFT JOIN "restore_drill_evidence" e ON e."drill_id" = r."drill_id"
           LEFT JOIN "restore_drill_stage_timing" t ON t."drill_id" = r."drill_id"
           WHERE r."drill_id" = 'drill-r1-existing'`
        );
        expect(r1JoinRes.rowCount).toBe(1);
        expect(r1JoinRes.rows[0].script_duration_ms).toBeNull();
        expect(r1JoinRes.rows[0].stage_script_duration_seconds).toBeNull();
        expect(Number(r1JoinRes.rows[0].script_duration_seconds)).toBe(14);
      } finally {
        await r1Client.end().catch(() => {});
      }

      // Verify fresh DB also has all 57 migrations, passkey & remembered_browser tables, and restore_drill_stage_timing constraints
      const freshClient = new Client({ connectionString: srcDbUrl });
      await freshClient.connect();
      try {
        const fMig = await freshClient.query(`SELECT COUNT(*)::int AS cnt FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL`);
        expect(fMig.rows[0].cnt).toBe(57);
        const fPasskey = await freshClient.query(`SELECT to_regclass('public.passkey') AS passkey_tbl`);
        expect(fPasskey.rows[0].passkey_tbl).toBeTruthy();
        const fIdx = await freshClient.query(
          `SELECT indexname FROM pg_indexes WHERE indexname IN ('restore_drill_evidence_drill_id_key', 'restore_drill_evidence_event_timestamp_idx', 'restore_drill_stage_timing_drill_id_key')`
        );
        expect(fIdx.rowCount).toBe(3);
      } finally {
        await freshClient.end();
      }
    } finally {
      await client.end();
    }
  }, 120_000);

  it('T19-TC-01: enforces single active backup across 2 real subprocesses, write gate blocks writes, fenced release & verified restic backup', async () => {
    const acq = await acquireBackupWriteGate({
      prisma: srcPrisma,
      ownerBackupId: 'bkp-gate-test-1',
      ownerToken: 'tok-owner-1',
      ttlMs: 60_000,
    });
    expect(acq.acquired).toBe(true);
    await expect(assertWritesAllowed(srcPrisma)).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);

    const wrongRel = await releaseBackupWriteGate({
      prisma: srcPrisma,
      ownerBackupId: 'bkp-gate-test-1',
      ownerToken: 'tok-impostor',
    });
    expect(wrongRel.released).toBe(false);
    expect((await getBackupWriteGateStatus({ prisma: srcPrisma })).active).toBe(true);

    const okRel = await releaseBackupWriteGate({
      prisma: srcPrisma,
      ownerBackupId: 'bkp-gate-test-1',
      ownerToken: 'tok-owner-1',
    });
    expect(okRel.released).toBe(true);
    await expect(assertWritesAllowed(srcPrisma)).resolves.toBeUndefined();

    const relId = getTestReleaseIdentity();
    const commonEnv: Record<string, string> = {
      DATABASE_URL: srcDbUrl,
      DOCUMENTS_STORAGE_ROOT: srcStorageRoot,
      RESTIC_REPOSITORY: resticRepo,
      RESTIC_PASSWORD: resticPassword,
      BACKUP_STATUS_MARKER_PATH: markerPath,
      BACKUP_REPOSITORY_TARGET: 'LOCAL',
      APP_RELEASE_VERSION: relId.appReleaseVersion,
      GIT_REVISION: relId.gitRevision,
      ...(relId.nextBuildId ? { NEXT_BUILD_ID: relId.nextBuildId } : {}),
      ...(relId.buildArtifactSha256 ? { BUILD_ARTIFACT_SHA256: relId.buildArtifactSha256 } : {}),
    };
    const [r1, r2] = await Promise.all([
      spawnBackupSubprocess(commonEnv),
      spawnBackupSubprocess(commonEnv),
    ]);
    const codes = [r1.code, r2.code].sort();
    expect(codes).toEqual([0, 1]);
    const winnerStdout = r1.code === 0 ? r1.stdout : r2.stdout;
    const loserStderr = r1.code === 0 ? r2.stderr : r1.stderr;
    expect(loserStderr).toMatch(/BACKUP_ALREADY_RUNNING|BACKUP_GATE_BUSY/);
    verifiedBackupResult = JSON.parse(winnerStdout);
    expect(verifiedBackupResult.ok).toBe(true);
    expect(verifiedBackupResult.verifiedReadData).toBe(true);
    expect(verifiedBackupResult.pinnedFileCount).toBe(2);
    expect(verifiedBackupResult.requiredKeyIds).toEqual([curKeyId, oldKeyId]);

    expect((await getBackupWriteGateStatus({ prisma: srcPrisma })).active).toBe(false);
    const activePins = await srcPrisma.backupFilePin.count({ where: { releasedAt: null } });
    expect(activePins).toBe(0);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(marker.lastAttemptStatus).toBe('SUCCESS');
    expect(marker.backupId).toBe(verifiedBackupResult.backupId);
  }, 180_000);

  it('T19-TC-02: handles drain timeout, failed copy preserving prior healthy marker, and abandoned run reconciliation', async () => {
    const priorMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    const priorHealthyAt = priorMarker.lastHealthyBackupAt;

    const blocker = new Client({ connectionString: srcDbUrl });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT txid_current()`);
      await expect(
        drainInFlightTransactions({ prisma: srcPrisma, drainTimeoutMs: 300, pollIntervalMs: 50 })
      ).rejects.toBeInstanceOf(DrainTimeoutError);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end().catch(() => {});
    }

    const failBackupId = `bkp-fail-copy-${Date.now()}`;
    const relId = getTestReleaseIdentity();
    await expect(
      runCoordinatedBackup({
        backupId: failBackupId,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo,
        resticPassword,
        markerPath,
        repositoryTarget: 'LOCAL',
        appReleaseVersion: relId.appReleaseVersion,
        gitRevision: relId.gitRevision,
        faultInject: 'duringCopy',
      })
    ).rejects.toThrow(/FAULT_INJECTED_DURING_COPY/);

    expect((await getBackupWriteGateStatus({ prisma: srcPrisma })).active).toBe(false);
    const failedRunRow = await srcPrisma.backupRun.findUnique({ where: { backupId: failBackupId } });
    expect(failedRunRow?.status).toBe('FAILED');
    // Post-pin failure intentionally retains active pins until reconciliation confirms cleanup
    const retainedPinsBeforeReconcile = await srcPrisma.backupFilePin.count({
      where: { backupId: failBackupId, releasedAt: null },
    });
    expect(retainedPinsBeforeReconcile).toBe(2);
    const failedMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(failedMarker.lastAttemptStatus).toBe('FAILED');
    expect(failedMarker.lastHealthyBackupAt).toBe(priorHealthyAt);

    const staleBackupId = 'bkp-abandoned-t19';
    const staleStart = new Date(Date.now() - 30 * 60_000);
    await createBackupRun({
      prisma: srcPrisma,
      backupId: staleBackupId,
      ownerToken: 'tok-stale',
      now: staleStart,
    });
    // Backdate updated_at so reconcileAbandonedBackups (F07 heartbeat liveness check) treats it as abandoned
    await srcPrisma.$executeRaw`UPDATE "backup_run" SET "updated_at" = ${staleStart} WHERE "backup_id" = ${staleBackupId}`;
    await srcPrisma.systemMaintenanceGate.upsert({
      where: { id: 'backup-write-gate' },
      create: {
        id: 'backup-write-gate',
        active: true,
        reasonCode: 'BACKUP_WINDOW',
        ownerBackupId: staleBackupId,
        ownerToken: 'tok-stale',
        lockedAt: staleStart,
        expiresAt: new Date(Date.now() - 60_000),
      },
      update: {
        active: true,
        reasonCode: 'BACKUP_WINDOW',
        ownerBackupId: staleBackupId,
        ownerToken: 'tok-stale',
        lockedAt: staleStart,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    await srcPrisma.backupFilePin.create({
      data: {
        backupId: staleBackupId,
        documentVersionId: ver1Id,
        pinnedAt: staleStart,
      },
    });

    try {
      const rec = await reconcileAbandonedBackups({ prisma: srcPrisma, staleAfterMs: 15 * 60_000 });
      expect(rec.reconciledBackupIds).toContain(staleBackupId);
      expect(rec.releasedGatesCount).toBeGreaterThanOrEqual(1);
      expect(rec.releasedPinsCount).toBeGreaterThanOrEqual(1);
      expect((await getBackupWriteGateStatus({ prisma: srcPrisma })).active).toBe(false);
      const runAfter = await srcPrisma.backupRun.findUnique({ where: { backupId: staleBackupId } });
      expect(runAfter?.status).toBe('RECONCILED');
    } finally {
      // Ensure a failed assertion cannot leave an active backup run blocking downstream F03/F07 tests
      await reconcileAbandonedBackups({ prisma: srcPrisma, staleAfterMs: 15 * 60_000 }).catch(() => {});
    }
  }, 120_000);

  it('T19-TC-03 / TC-04 / F06 / AC-17: Split-stage clean restore in RESTORE_MODE, real Next.js HTTP verification, negative auth/key/proof checks, job review & follow-up backup', async () => {
    restoreDbUrl = await createEmptySiblingDb(baseTestDbUrl, restoreDbName);
    const dstStorageRoot = path.join(workRoot, 'dst-storage');
    fs.mkdirSync(dstStorageRoot, { recursive: true });
    const markerBeforeRestore = fs.readFileSync(markerPath);
    const drillId = `drill-f06-${Date.now()}`;
    const hostReadyAt = new Date(Date.now() - 1000);
    const incidentAt = new Date(hostReadyAt.getTime() - 1000);

    const prevRestoreMode = process.env.RESTORE_MODE;
    let restorePrisma: PrismaClient | null = null;
    let restoredApp: Awaited<ReturnType<typeof startIsolatedAppServer>> | null = null;
    let badSecretApp: Awaited<ReturnType<typeof startIsolatedAppServer>> | null = null;
    try {
      process.env.RESTORE_MODE = 'true';
      const res = await runCleanRestore({
        targetDbUrl: restoreDbUrl,
        sourceDbUrl: srcDbUrl,
        targetStorageRoot: dstStorageRoot,
        sourceStorageRoot: srcStorageRoot,
        resticRepo,
        resticPassword,
        snapshotId: verifiedBackupResult.resticSnapshotId,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
        drillId,
        incidentAt: incidentAt.toISOString(),
        hostReadyAt: hostReadyAt.toISOString(),
      });

      // Stage 1 MUST leave status='STARTED' (never 'VERIFIED')
      expect(res.ok).toBe(true);
      expect(res.status).toBe('STARTED');
      expect(res.manifestFileCount).toBe(2);
      expect(res.verifiedFileCount).toBe(2);
      expect(res.identitiesVerifiedCount).toBe(2);
      expect(res.verifiedKeyIds).toEqual([curKeyId, oldKeyId]);
      expect(res.revokedSessionsCount).toBeGreaterThanOrEqual(1);

      restorePrisma = makePrisma(restoreDbUrl);
      const stage1Rec = await restorePrisma.restoreVerificationRecord.findUnique({ where: { drillId } });
      expect(stage1Rec?.status).toBe('STARTED');
      expect(stage1Rec?.verifiedAt).toBeNull();
      expect(stage1Rec?.oldSessionsRevoked).toBe(false);
      expect(stage1Rec?.jobsBlockedVerified).toBe(false);

      // Backups & retention are strictly blocked while RESTORE_MODE=true
      await expect(
        runCoordinatedBackup({
          databaseUrl: restoreDbUrl,
          storageRoot: dstStorageRoot,
          resticRepo,
          resticPassword,
          repositoryTarget: 'LOCAL',
        })
      ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);
      expect(() =>
        runRetentionPolicy({
          resticRepo,
          resticPassword,
          dryRun: true,
        })
      ).toThrow(/RESTORE_MODE_ACTIVE/);

      // Files, Cairo date-only hearing, ledger totals, dual-key decryption, session revocation
      const restoredV1 = fs.readFileSync(path.join(dstStorageRoot, 'ready', ver1Key));
      const restoredV2 = fs.readFileSync(path.join(dstStorageRoot, 'ready', ver2Key));
      const v1Sha = sha256Buffer(ver1Bytes);
      const v2Sha = sha256Buffer(ver2Bytes);
      expect(sha256Buffer(restoredV1)).toBe(v1Sha);
      expect(sha256Buffer(restoredV2)).toBe(v2Sha);

      const hearing = await restorePrisma.hearing.findUnique({ where: { id: hearingId } });
      expect(hearing?.hearingDate.toISOString().slice(0, 10)).toBe('2026-10-30');

      const txns = await restorePrisma.moneyTransaction.findMany();
      const feeTotal = txns.filter((t) => t.kind === 'FEE_CHARGE').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const payTotal = txns.filter((t) => t.kind === 'FEE_PAYMENT').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const expTotal = txns.filter((t) => t.kind === 'REIMBURSABLE_EXPENSE').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const advTotal = txns.filter((t) => t.kind === 'ADVANCE_RECEIPT').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      expect(feeTotal).toBe(1_500_000n);
      expect(payTotal).toBe(500_000n);
      expect(expTotal).toBe(120_000n);
      expect(advTotal).toBe(200_000n);
      expect(feeTotal - payTotal).toBe(1_000_000n);

      const identities = await restorePrisma.partyIdentity.findMany();
      expect(identities.length).toBe(2);
      const expectedPlaintextByKey: Record<string, string> = {
        [oldKeyId]: '28801010101010',
        [curKeyId]: '29505050505050',
      };
      for (const row of identities) {
        const plain = decryptPartyIdentity({
          ciphertext: row.ciphertext,
          iv: row.iv,
          authTag: row.authTag,
          partyId: row.partyId,
          identificationType: row.identificationType,
          keyId: row.keyId,
          encryptionVersion: row.encryptionVersion,
          overrideKeys: { [oldKeyId]: oldKeyHex, [curKeyId]: curKeyHex },
        });
        expect(plain).toBe(expectedPlaintextByKey[row.keyId]);
      }

      expect(await restorePrisma.session.count()).toBe(0);
      const restoredOwner = await restorePrisma.user.findUnique({ where: { id: ownerId } });
      expect(restoredOwner?.credentialVersion).toBe(2);

      // Verify worker & cleanup ticks skip/block cleanly in RESTORE_MODE=true
      const localStorage = createLocalDocumentStorage(dstStorageRoot);
      const remTick = await runReminderWorkerTick({ prismaClient: restorePrisma, workerId: 't19-rst' });
      expect(remTick.restoreMode).toBe(true);
      expect(remTick.claimedCount).toBe(0);
      expect(remTick.deliveredCount).toBe(0);

      const expTick = await runExportWorkerTick({ prisma: restorePrisma, workerId: 't19-rst' });
      expect(expTick.restoreMode).toBe(true);
      expect(expTick.claimedCount).toBe(0);

      const expCleanup = await cleanupExpiredExports({ prisma: restorePrisma, storageRoot: dstStorageRoot });
      expect(expCleanup.restoreMode).toBe(true);
      expect(expCleanup.deletedFilesCount).toBe(0);

      const impCleanup = await cleanupExpiredImportStaging({ prismaOverride: restorePrisma });
      expect(impCleanup.restoreMode).toBe(true);
      expect(impCleanup.deletedFilesCount).toBe(0);

      const upCleanup = await cleanupExpiredUploadAttempts(localStorage, { prismaOverride: restorePrisma });
      expect(upCleanup.skipped).toBe(true);
      expect(upCleanup.reason).toBe('RESTORE_MODE');

      const docReconcile = await reconcileAndCleanupDocumentStorage(localStorage, { prismaOverride: restorePrisma });
      expect(docReconcile.skipped).toBe(true);
      expect(docReconcile.reason).toBe('RESTORE_MODE');

      // Negative F06: wrong BETTER_AUTH_SECRET -> TOTP login fails closed
      badSecretApp = await startIsolatedAppServer({
        databaseUrl: restoreDbUrl,
        storageRoot: dstStorageRoot,
        betterAuthSecret: crypto.randomBytes(32).toString('hex'),
        partyIdentityKeys: { [oldKeyId]: oldKeyHex, [curKeyId]: curKeyHex },
        currentKeyId: curKeyId,
        partyIdempotencySecret: betterAuthSecret,
        restoreMode: true,
        opsDir: path.dirname(markerPath),
      });
      const badLogin = await obtainSessionCookieViaHttp({
        baseUrl: badSecretApp.baseUrl,
        email: ownerEmail,
        password: ownerPassword,
        totpSecret: ownerTotpSecret,
      });
      expect(badLogin.ok).toBe(false);
      await badSecretApp.stop();
      badSecretApp = null;

      // Negative F06: bare { verified: true } passed to certifyRestoredEnvironment -> rejected (use separate drill row so main drillId stays STARTED)
      const bareDrillId = `drill-bare-${Date.now()}`;
      await restorePrisma.restoreVerificationRecord.create({
        data: {
          drillId: bareDrillId,
          backupId: verifiedBackupResult.backupId,
          status: 'STARTED',
          restoreStartedAt: new Date(),
        },
      });
      await expect(
        certifyRestoredEnvironment({
          targetDbUrl: restoreDbUrl,
          drillId: bareDrillId,
          observedVerification: { verified: true },
        })
      ).rejects.toThrow(/CERTIFICATION_/);
      const bareAfter = await restorePrisma.restoreVerificationRecord.findUnique({ where: { drillId: bareDrillId } });
      expect(bareAfter?.status).toBe('FAILED');
      await restorePrisma.restoreVerificationRecord.deleteMany({ where: { drillId: bareDrillId } });

      // Real HTTP verification against isolated restored Next.js server in RESTORE_MODE=true
      restoredApp = await startIsolatedAppServer({
        databaseUrl: restoreDbUrl,
        storageRoot: dstStorageRoot,
        betterAuthSecret,
        partyIdentityKeys: { [oldKeyId]: oldKeyHex, [curKeyId]: curKeyHex },
        currentKeyId: curKeyId,
        partyIdempotencySecret: betterAuthSecret,
        restoreMode: true,
        opsDir: path.dirname(markerPath),
      });

      const relId = getTestReleaseIdentity();
      const observed = await verifyRestoredAppHttp({
        baseUrl: restoredApp.baseUrl,
        ownerEmail,
        ownerPassword,
        totpSecret: ownerTotpSecret,
        recoveryCode: ownerBackupCodes[0],
        preBackupSessionCookie,
        expectedDocument: {
          documentId: docId,
          currentSha256: v2Sha,
          historicalVersionId: ver1Id,
          historicalSha256: v1Sha,
          expectedTextTokens: [pdfV2Page1, pdfV2Page2],
        },
        expectedStatement: {
          matterId,
          partyId: party1Id,
          clientMatterPartyId: mpId,
          feesTotalPiastres: '1500000',
          feesPaidPiastres: '500000',
          feesDuePiastres: '1000000',
          expensesDuePiastres: '120000',
          advanceAvailablePiastres: '200000',
        },
        expectedIdentities: [{ keyId: oldKeyId }, { keyId: curKeyId }],
        expectedHearing: {
          hearingId,
          expectedDate: '2026-10-30',
        },
        expectedReleaseIdentity: {
          appReleaseVersion: relId.appReleaseVersion,
          gitRevision: relId.gitRevision,
          nextBuildId: relId.nextBuildId ?? null,
          buildArtifactSha256: relId.buildArtifactSha256 ?? null,
        },
        workerBlockedVerified: {
          reminderClaimed: remTick.claimedCount,
          reminderDelivered: remTick.deliveredCount,
          exportClaimed: expTick.claimedCount,
          cleanupDeleted:
            expCleanup.deletedFilesCount +
            impCleanup.deletedFilesCount +
            upCleanup.deletedQuarantineCount +
            docReconcile.deletedKeys.length,
          backupBlockedRestoreMode: true,
          retentionBlockedRestoreMode: true,
        },
      });
      await restoredApp.stop();
      restoredApp = null;

      // Stage 2: Certify restored environment -> VERIFIED
      const certified = await certifyRestoredEnvironment({
        targetDbUrl: restoreDbUrl,
        drillId,
        observedVerification: observed,
        snapshotConsistentAt: res.snapshotConsistentAt,
        incidentAt: incidentAt.toISOString(),
        hostReadyAt: hostReadyAt.toISOString(),
        restoreStartedAt: res.restoreStartedAt,
        recoveryCompletedAt: new Date().toISOString(),
      });
      expect(certified.status).toBe('VERIFIED');
      expect(certified.rpoTargetMet).toBe(true);
      expect(certified.rtoTargetMet).toBe(true);

      // Verify backup-status.json remained byte-for-byte identical after restore & certification
      expect(fs.readFileSync(markerPath).equals(markerBeforeRestore)).toBe(true);

      // Review & reconcile queued/overdue jobs
      const ownerActor = {
        id: ownerId,
        email: ownerEmail,
        name: 'محامي تجربة T19',
        role: 'OWNER' as const,
        twoFactorEnabled: true,
        twoFactorVerified: true,
        sessionId: 't19-review-session',
        sessionCreatedAt: new Date(),
        lastActiveAt: new Date(),
        credentialVersion: 2,
      };
      const queue = await listRestoreReviewQueue(ownerActor, { prisma: restorePrisma });
      expect(queue.jobRuns.overdueCount).toBeGreaterThanOrEqual(1);
      expect(queue.reminderDeliveries.overdueCount).toBeGreaterThanOrEqual(1);

      const reconciled = await reconcileRestoredJobs({
        actor: ownerActor,
        reason: 'مراجعة وإلغاء التنبيهات القديمة بعد الاستعادة',
        prisma: restorePrisma,
      });
      expect(reconciled.cancelledJobRunCount).toBeGreaterThanOrEqual(1);
      expect(reconciled.cancelledReminderCount).toBeGreaterThanOrEqual(1);

      const audit = await restorePrisma.auditEvent.findFirst({
        where: { action: 'RECONCILE_RESTORED_JOBS' },
      });
      expect(audit).toBeTruthy();

      const rev = await revokeAllSessionsForRestore({ prisma: restorePrisma, actor: ownerActor });
      expect(rev.updatedUsersCount).toBeGreaterThanOrEqual(1);

      // Lift RESTORE_MODE -> stale reminders MUST NOT replay, and follow-up backup succeeds
      delete process.env.RESTORE_MODE;
      const postLiftRem = await runReminderWorkerTick({ prismaClient: restorePrisma, workerId: 't19-postlift' });
      expect(postLiftRem.deliveredCount).toBe(0);

      const followUpBackup = await runCoordinatedBackup({
        databaseUrl: restoreDbUrl,
        storageRoot: dstStorageRoot,
        resticRepo,
        resticPassword,
        repositoryTarget: 'LOCAL',
        appReleaseVersion: relId.appReleaseVersion,
        gitRevision: relId.gitRevision,
        nextBuildId: relId.nextBuildId,
        buildArtifactSha256: relId.buildArtifactSha256,
        verifyReadData: true,
      });
      expect(followUpBackup.ok).toBe(true);
      expect(followUpBackup.pinnedFileCount).toBe(2);
    } finally {
      await badSecretApp?.stop().catch(() => {});
      await restoredApp?.stop().catch(() => {});
      await restorePrisma?.$disconnect().catch(() => {});
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 300_000);

  it('T19-TC-05 / F01: rejects omitted/extra/corrupt manifest or files, bundle-root extra files, missing key, sentinel DB, and supports empty doc set', async () => {
    const prevRestoreMode = process.env.RESTORE_MODE;
    const extraDbs: string[] = [];
    try {
      process.env.RESTORE_MODE = 'true';
      const markerBefore = fs.readFileSync(markerPath);
      const tamBase = path.join(workRoot, 'tamper-base');
      fs.mkdirSync(tamBase, { recursive: true });
      const bundleSrc = path.join(tamBase, 'orig');
      fs.mkdirSync(bundleSrc, { recursive: true });
      const rstRes = runRestic({
        repo: resticRepo,
        password: resticPassword,
        mounts: [{ hostPath: bundleSrc, containerPath: '/out', mode: 'rw' }],
        args: ['restore', verifiedBackupResult.resticSnapshotId, '--target', '/out'],
        hostArgs: ['restore', verifiedBackupResult.resticSnapshotId, '--target', bundleSrc],
      });
      expect(rstRes.status).toBe(0);
      const origBundle = path.join(bundleSrc, 'backup-bundle');
      const resolvedBundle = fs.existsSync(path.join(origBundle, 'manifest.json'))
        ? origBundle
        : bundleSrc;
      expect(fs.existsSync(path.join(resolvedBundle, 'manifest.json'))).toBe(true);

      const copyBundle = (name: string) => {
        const dest = path.join(tamBase, name);
        fs.cpSync(resolvedBundle, dest, { recursive: true });
        return dest;
      };

      const unusedDbUrl = await createEmptySiblingDb(baseTestDbUrl, sentinelDbName);
      const sentinelClient = new Client({ connectionString: unusedDbUrl });
      await sentinelClient.connect();
      await sentinelClient.query(`CREATE TABLE "sentinel_table" ("id" TEXT PRIMARY KEY)`);
      await sentinelClient.query(`INSERT INTO "sentinel_table" ("id") VALUES ('must-survive')`);
      await sentinelClient.end();

      // Missing file
      const missingDir = copyBundle('missing-file');
      fs.rmSync(path.join(missingDir, 'files', ver1Key));
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-missing'),
          bundleDir: missingDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/MISSING_FILE/);

      // 1-byte flipped corrupt file
      const corruptDir = copyBundle('corrupt-file');
      const corruptFile = path.join(corruptDir, 'files', ver1Key);
      const buf = fs.readFileSync(corruptFile);
      buf[Math.floor(buf.length / 2)] ^= 0x01;
      fs.writeFileSync(corruptFile, buf);
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-corrupt'),
          bundleDir: corruptDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/FILE_CHECKSUM_MISMATCH/);

      // Corrupt dump
      const badDumpDir = copyBundle('bad-dump');
      const dumpFile = path.join(badDumpDir, 'db.dump');
      const dumpBuf = fs.readFileSync(dumpFile);
      dumpBuf[0] ^= 0xff;
      fs.writeFileSync(dumpFile, dumpBuf);
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-baddump'),
          bundleDir: badDumpDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/DUMP_CHECKSUM_MISMATCH/);

      // Missing required key in escrow
      const incompleteEscrow = path.join(tamBase, 'incomplete-escrow.enc.json');
      writeEscrowBundleFile(
        incompleteEscrow,
        encryptKeyEscrowBundle({
          passphrase: escrowPassphrase,
          payload: {
            partyIdentityKeys: { [curKeyId]: curKeyHex },
            betterAuthSecret,
          },
        })
      );
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-nokey'),
          bundleDir: resolvedBundle,
          escrowBundlePath: incompleteEscrow,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/ESCROW_MISSING_REQUIRED_KEY_IDS/);

      // Traversal dump.file
      const badManifestDir = copyBundle('bad-manifest');
      const manifestObj = JSON.parse(fs.readFileSync(path.join(badManifestDir, 'manifest.json'), 'utf8'));
      manifestObj.dump.file = '../escape.dump';
      fs.writeFileSync(path.join(badManifestDir, 'manifest.json'), JSON.stringify(manifestObj), 'utf8');
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-badmanifest'),
          bundleDir: badManifestDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/traversal/i);

      // F01: Omit ONLY current ver2Id from manifest.files (bytes & dump intact)
      const omitManifestOnlyDir = copyBundle('omit-manifest-only');
      const mOmit1 = JSON.parse(fs.readFileSync(path.join(omitManifestOnlyDir, 'manifest.json'), 'utf8'));
      mOmit1.files = mOmit1.files.filter((f: { documentVersionId: string }) => f.documentVersionId !== ver2Id);
      mOmit1.documentVersionCount = mOmit1.files.length;
      mOmit1.totalBytes = String(
        mOmit1.files.reduce((s: bigint, f: { sizeBytes: number }) => s + BigInt(f.sizeBytes), 0n)
      );
      fs.writeFileSync(path.join(omitManifestOnlyDir, 'manifest.json'), JSON.stringify(mOmit1), 'utf8');
      const omitOnlyDst = path.join(tamBase, 'dst-omit-only');
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: omitOnlyDst,
          bundleDir: omitManifestOnlyDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/EXTRA_UNLISTED_FILE/);
      expect(fs.existsSync(path.join(omitOnlyDst, 'ready'))).toBe(false);

      // F01: Omit ver2Id from BOTH manifest.files AND files/ with recalculated counts & totalBytes -> rejected by DB reconciliation
      const omitBothDbName = `lawoffice_t19_f01_ob_${process.pid}_${Date.now()}`;
      createdExtraDbNames.push(omitBothDbName);
      extraDbs.push(omitBothDbName);
      const omitBothDbUrl = await createEmptySiblingDb(baseTestDbUrl, omitBothDbName);
      const omitBothDir = copyBundle('omit-both');
      const mOmit2 = JSON.parse(fs.readFileSync(path.join(omitBothDir, 'manifest.json'), 'utf8'));
      mOmit2.files = mOmit2.files.filter((f: { documentVersionId: string }) => f.documentVersionId !== ver2Id);
      mOmit2.documentVersionCount = mOmit2.files.length;
      mOmit2.totalBytes = String(
        mOmit2.files.reduce((s: bigint, f: { sizeBytes: number }) => s + BigInt(f.sizeBytes), 0n)
      );
      fs.writeFileSync(path.join(omitBothDir, 'manifest.json'), JSON.stringify(mOmit2), 'utf8');
      fs.rmSync(path.join(omitBothDir, 'files', ver2Key));
      await expect(
        runCleanRestore({
          targetDbUrl: omitBothDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-omit-both'),
          bundleDir: omitBothDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
        })
      ).rejects.toThrow(/RESTORE_MANIFEST_DB_MISMATCH|RESTORE_BROKEN_CURRENT_VERSION/);
      const obPrisma = makePrisma(omitBothDbUrl);
      try {
        expect(await obPrisma.restoreVerificationRecord.count({ where: { status: 'VERIFIED' } })).toBe(0);
      } finally {
        await obPrisma.$disconnect().catch(() => {});
      }

      // F01: Extra unlisted file in files/ AND at bundle root
      const extraFilesDir = copyBundle('extra-in-files');
      fs.writeFileSync(path.join(extraFilesDir, 'files', 'sneaky-extra.bin'), 'rogue');
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-extra-files'),
          bundleDir: extraFilesDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/EXTRA_UNLISTED_FILE/);

      const extraRootDir = copyBundle('extra-at-root');
      fs.writeFileSync(path.join(extraRootDir, 'sneaky-root.txt'), 'rogue');
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-extra-root'),
          bundleDir: extraRootDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/EXTRA_UNLISTED_FILE/);

      // Populated sentinel DB preserved
      await expect(
        runCleanRestore({
          targetDbUrl: unusedDbUrl,
          targetStorageRoot: path.join(tamBase, 'dst-sentinel'),
          bundleDir: resolvedBundle,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
        })
      ).rejects.toThrow(/already has 1 tables/);

      const checkClient = new Client({ connectionString: unusedDbUrl });
      await checkClient.connect();
      const sRes = await checkClient.query(`SELECT "id" FROM "sentinel_table"`);
      await checkClient.end();
      expect(sRes.rows).toEqual([{ id: 'must-survive' }]);

      // F01: Valid empty document set (0 docs) backup & clean restore
      delete process.env.RESTORE_MODE;
      const emptySrcName = `lawoffice_t19_empty_s_${process.pid}_${Date.now()}`;
      const emptyDstName = `lawoffice_t19_empty_d_${process.pid}_${Date.now()}`;
      createdExtraDbNames.push(emptySrcName, emptyDstName);
      const emptySrcUrl = await createEmptySiblingDb(baseTestDbUrl, emptySrcName);
      const emptyDstUrl = await createEmptySiblingDb(baseTestDbUrl, emptyDstName);
      runPrismaMigrateDeploy(emptySrcUrl);
      const emptySrcStorage = path.join(tamBase, 'empty-src-storage');
      const emptyDstStorage = path.join(tamBase, 'empty-dst-storage');
      fs.mkdirSync(path.join(emptySrcStorage, 'ready'), { recursive: true });
      const emptyRepo = path.join(tamBase, 'empty-restic-repo');
      const emptyRel = getTestReleaseIdentity();
      const emptyBkp = await runCoordinatedBackup({
        databaseUrl: emptySrcUrl,
        storageRoot: emptySrcStorage,
        resticRepo: emptyRepo,
        resticPassword,
        repositoryTarget: 'LOCAL',
        appReleaseVersion: emptyRel.appReleaseVersion,
        gitRevision: emptyRel.gitRevision,
        nextBuildId: emptyRel.nextBuildId,
        buildArtifactSha256: emptyRel.buildArtifactSha256,
        verifyReadData: true,
      });
      expect(emptyBkp.documentVersionCount).toBe(0);
      expect(emptyBkp.pinnedFileCount).toBe(0);
      process.env.RESTORE_MODE = 'true';
      const emptyRst = await runCleanRestore({
        targetDbUrl: emptyDstUrl,
        sourceDbUrl: emptySrcUrl,
        targetStorageRoot: emptyDstStorage,
        sourceStorageRoot: emptySrcStorage,
        resticRepo: emptyRepo,
        resticPassword,
        snapshotId: emptyBkp.resticSnapshotId,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
      });
      expect(emptyRst.ok).toBe(true);
      expect(emptyRst.manifestFileCount).toBe(0);
      expect(emptyRst.verifiedFileCount).toBe(0);

      // Backup marker unchanged across all failed/tampered attempts
      expect(fs.readFileSync(markerPath).equals(markerBefore)).toBe(true);
    } finally {
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 240_000);

  it('T19-TC-07: protects pinned versions from cleanup, runs real restic retention policy & verifies Cloudflare Worker Cron watchdog alert contract', async () => {
    // Prove pinned old & current DocumentVersion files survive cleanup reconciliation
    const pinBackupId = `bkp-pin-guard-${Date.now()}`;
    await srcPrisma.backupFilePin.createMany({
      data: [
        { backupId: pinBackupId, documentVersionId: ver1Id, pinnedAt: new Date() },
        { backupId: pinBackupId, documentVersionId: ver2Id, pinnedAt: new Date() },
      ],
    });
    const srcStorage = createLocalDocumentStorage(srcStorageRoot);
    const reconcileRes = await reconcileAndCleanupDocumentStorage(srcStorage, {
      prismaOverride: srcPrisma,
      now: new Date(Date.now() + 30 * 24 * 3600_000),
      gracePeriodMs: 0,
    });
    expect(reconcileRes.deletedKeys).not.toContain(ver1Key);
    expect(reconcileRes.deletedKeys).not.toContain(ver2Key);
    expect(fs.existsSync(path.join(srcReadyRoot, ver1Key))).toBe(true);
    expect(fs.existsSync(path.join(srcReadyRoot, ver2Key))).toBe(true);
    await srcPrisma.backupFilePin.updateMany({
      where: { backupId: pinBackupId },
      data: { releasedAt: new Date() },
    });

    const verifiedTc07Repo = assertDisposableLocalResticRepo(resticRepo, workRoot);
    const tc07BeforeRes = runRestic({ repo: verifiedTc07Repo, password: resticPassword, args: ['snapshots', '--json'] });
    expect(tc07BeforeRes.status).toBe(0);
    const tc07BeforeSnaps = JSON.parse(tc07BeforeRes.stdout) as Array<{
      id: string;
      time: string;
      hostname: string;
      tags?: string[];
    }>;
    const tc07BeforeIds = tc07BeforeSnaps.map((s) => s.id).sort();
    const tc07DefaultScoped = tc07BeforeSnaps.filter(
      (s) =>
        s.hostname === 'lawoffice-default-prod' &&
        (s.tags ?? []).includes('backup-set:lawoffice-default:prod:primary')
    );
    const tc07Expected = computeExpectedRetentionSets(tc07DefaultScoped, {
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
    });
    const tc07Dry = runRetentionPolicy({
      resticRepo: verifiedTc07Repo,
      resticPassword,
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
      dryRun: true,
      checkReadData: false,
      currentBytes: ver1Bytes.length + ver2Bytes.length,
    });
    const tc07CurrentRes = runRestic({ repo: verifiedTc07Repo, password: resticPassword, args: ['snapshots', '--json'] });
    expect(tc07CurrentRes.status).toBe(0);
    const tc07CurrentIds = (JSON.parse(tc07CurrentRes.stdout) as Array<{ id: string }>).map((s) => s.id).sort();
    assertPlannedRemovalsWithinInventory({
      beforeIds: tc07BeforeIds,
      scopedIds: tc07DefaultScoped.map((s) => s.id),
      plannedRemoveIds: tc07Dry.plannedRemoveIds,
      expectedRemoveIds: tc07Expected.removeIds,
      currentIds: tc07CurrentIds,
    });

    const retention = runRetentionPolicy({
      resticRepo: verifiedTc07Repo,
      resticPassword,
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
      dryRun: false,
      checkReadData: true,
      currentBytes: ver1Bytes.length + ver2Bytes.length,
    });
    expect(retention.ok).toBe(true);
    expect(retention.checkAfterPruneOk).toBe(true);
    expect(retention.preservedSnapshotCount).toBeGreaterThanOrEqual(1);
    expect(retention.r2StorageProjection.overFreeTierNow).toBe(false);

    let currentPayload: Record<string, unknown> = {};
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(currentPayload));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const kvData = new Map<string, string>();
    const kv = {
      get: async (k: string) => kvData.get(k) ?? null,
      put: async (k: string, v: string) => { kvData.set(k, v); },
    };
    const webhooks: Array<Record<string, unknown>> = [];
    const customFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/webhook') && init?.body) {
        webhooks.push(JSON.parse(String(init.body)));
        return new Response('ok', { status: 200 });
      }
      return fetch(input, init);
    };
    const env = {
      READINESS_URL: `http://127.0.0.1:${port}/api/health/ready`,
      ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`,
      ALLOW_INSECURE_LOCAL_TEST_URL: 'true',
      ACCESS_CLIENT_ID: 'synth-id',
      ACCESS_CLIENT_SECRET: 'synth-secret',
      STATE_KV: kv,
    };

    try {
      currentPayload = {
        status: 'pass',
        check: 'readiness',
        timestamp: new Date().toISOString(),
        database: { status: 'connected', latencyMs: 5 },
        operationalStatus: 'ok',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 10, staleThresholdSeconds: 180, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 35, warnPercent: 75, urgentPercent: 85 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1, maxAgeHours: 24 },
        },
      };
      await runHealthCheck(env, customFetch);
      expect(webhooks.length).toBe(0);

      // Backup failed -> immediate critical webhook
      currentPayload = {
        ...currentPayload,
        timestamp: new Date().toISOString(),
        operationalStatus: 'critical',
        checks: {
          ...(currentPayload.checks as object),
          backup: { status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', ageHours: 2, maxAgeHours: 24 },
        },
      };
      await runHealthCheck(env, customFetch);
      expect(webhooks.length).toBe(1);

      // Backup >24h overdue -> degraded webhook
      currentPayload = {
        ...currentPayload,
        timestamp: new Date().toISOString(),
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 10, staleThresholdSeconds: 180, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 35, warnPercent: 75, urgentPercent: 85 },
          backup: { status: 'stale', reasonCode: 'BACKUP_OVERDUE_24H', ageHours: 25, maxAgeHours: 24 },
        },
      };
      await runHealthCheck(env, customFetch);
      expect(webhooks.length).toBe(2);

      // Worker stale -> degraded webhook
      currentPayload = {
        ...currentPayload,
        timestamp: new Date().toISOString(),
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'stale', restoreMode: false, ageSeconds: 300, staleThresholdSeconds: 180, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 35, warnPercent: 75, urgentPercent: 85 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1, maxAgeHours: 24 },
        },
      };
      await runHealthCheck(env, customFetch);
      expect(webhooks.length).toBe(3);

      // Disk urgent -> critical webhook
      currentPayload = {
        ...currentPayload,
        timestamp: new Date().toISOString(),
        operationalStatus: 'critical',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 10, staleThresholdSeconds: 180, lastErrorCode: null },
          disk: { status: 'urgent', maxUsedPercent: 88, warnPercent: 75, urgentPercent: 85 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1, maxAgeHours: 24 },
        },
      };
      await runHealthCheck(env, customFetch);
      expect(webhooks.length).toBe(4);

      // Recovery
      currentPayload = {
        ...currentPayload,
        timestamp: new Date().toISOString(),
        operationalStatus: 'ok',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 5, staleThresholdSeconds: 180, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 35, warnPercent: 75, urgentPercent: 85 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 0.1, maxAgeHours: 24 },
        },
      };
      const recovered = await runHealthCheck(env, customFetch);
      expect(recovered.ok).toBe(true);
    } finally {
      server.close();
    }
  }, 120_000);

  it('F02: reconciles inherited SNAPSHOTTING run + gate on restore (unexpired & expired), preserves historical runs/pins, and fails closed on ambiguity', async () => {
    const f02Dir = path.join(workRoot, 'f02');
    fs.mkdirSync(f02Dir, { recursive: true });
    const prevRestoreMode = process.env.RESTORE_MODE;

    const restoreBundle = (bundleDir: string, dbSuffix: string) => {
      const dbName = `lawoffice_t19_f02_${dbSuffix}_${process.pid}_${Date.now()}`;
      createdExtraDbNames.push(dbName);
      return dbName;
    };

    try {
      // Seed historical SUCCEEDED run and unrelated active pin in source DB before taking a valid bundle
      const histBackupId = `bkp-f02-hist-${Date.now()}`;
      await srcPrisma.backupRun.create({
        data: {
          backupId: histBackupId,
          status: 'SUCCEEDED',
          ownerToken: `tok-hist-${crypto.randomBytes(6).toString('hex')}`,
          startedAt: new Date(Date.now() - 2 * 3600_000),
          completedAt: new Date(Date.now() - 110 * 60_000),
          repositoryTarget: 'LOCAL',
        },
      });
      await srcPrisma.backupFilePin.create({
        data: {
          backupId: histBackupId,
          documentVersionId: ver1Id,
          pinnedAt: new Date(Date.now() - 2 * 3600_000),
        },
      });

      // Extract clean bundle from verifiedBackupResult and inject inherited SNAPSHOTTING run + gate into a disposable copy of the dump
      const snapDbName = restoreBundle(f02Dir, 'snap');
      const snapDbUrl = await createEmptySiblingDb(baseTestDbUrl, snapDbName);
      const snapStorage = path.join(f02Dir, 'snap-storage');
      const snapRepo = path.join(f02Dir, 'snap-repo');
      fs.mkdirSync(path.join(snapStorage, 'ready'), { recursive: true });
      fs.cpSync(srcReadyRoot, path.join(snapStorage, 'ready'), { recursive: true });
      const tmpRestoreBase = path.join(f02Dir, 'tmp-base');
      fs.mkdirSync(tmpRestoreBase, { recursive: true });
      const origRes = runRestic({
        repo: resticRepo,
        password: resticPassword,
        mounts: [{ hostPath: tmpRestoreBase, containerPath: '/out', mode: 'rw' }],
        args: ['restore', verifiedBackupResult.resticSnapshotId, '--target', '/out'],
        hostArgs: ['restore', verifiedBackupResult.resticSnapshotId, '--target', tmpRestoreBase],
      });
      expect(origRes.status).toBe(0);
      const baseBundle = fs.existsSync(path.join(tmpRestoreBase, 'backup-bundle', 'manifest.json'))
        ? path.join(tmpRestoreBase, 'backup-bundle')
        : tmpRestoreBase;

      const buildInheritedBundle = async (label: string, opts: {
        expired: boolean;
        extraActiveRun?: boolean;
        mismatchGateToken?: boolean;
      }) => {
        const dumpDbName = restoreBundle(f02Dir, `src_${label}`);
        const dumpDbUrl = await createEmptySiblingDb(baseTestDbUrl, dumpDbName);
        process.env.RESTORE_MODE = 'true';
        await runCleanRestore({
          targetDbUrl: dumpDbUrl,
          targetStorageRoot: path.join(f02Dir, `seed_dst_${label}`),
          bundleDir: baseBundle,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
        });
        delete process.env.RESTORE_MODE;

        const baseManifest = JSON.parse(fs.readFileSync(path.join(baseBundle, 'manifest.json'), 'utf8'));
        const dumpPrisma = makePrisma(dumpDbUrl);
        const origTok = `tok-inh-${crypto.randomBytes(8).toString('hex')}`;
        const now = new Date();
        try {
          await dumpPrisma.backupRun.upsert({
            where: { backupId: baseManifest.backupId },
            update: {
              status: 'SNAPSHOTTING',
              ownerToken: origTok,
              startedAt: new Date(now.getTime() - 10_000),
              updatedAt: new Date(now.getTime() - 10_000),
              completedAt: null,
              pinsReleasedAt: null,
              repositoryTarget: 'LOCAL',
            },
            create: {
              backupId: baseManifest.backupId,
              status: 'SNAPSHOTTING',
              ownerToken: origTok,
              startedAt: new Date(now.getTime() - 10_000),
              repositoryTarget: 'LOCAL',
            },
          });
          await dumpPrisma.backupRun.create({
            data: {
              backupId: histBackupId,
              status: 'SUCCEEDED',
              ownerToken: `tok-hist-${crypto.randomBytes(6).toString('hex')}`,
              startedAt: new Date(now.getTime() - 2 * 3600_000),
              completedAt: new Date(now.getTime() - 110 * 60_000),
              repositoryTarget: 'LOCAL',
            },
          });
          await dumpPrisma.backupFilePin.create({
            data: {
              backupId: histBackupId,
              documentVersionId: ver1Id,
              pinnedAt: new Date(now.getTime() - 2 * 3600_000),
            },
          });
          await dumpPrisma.systemMaintenanceGate.upsert({
            where: { id: 'backup-write-gate' },
            create: {
              id: 'backup-write-gate',
              active: true,
              reasonCode: 'BACKUP_WINDOW',
              ownerBackupId: baseManifest.backupId,
              ownerToken: opts.mismatchGateToken ? 'tok-wrong-owner' : origTok,
              lockedAt: new Date(now.getTime() - 10_000),
              expiresAt: opts.expired
                ? new Date(now.getTime() - 60_000)
                : new Date(now.getTime() + 10 * 60_000),
            },
            update: {
              active: true,
              reasonCode: 'BACKUP_WINDOW',
              ownerBackupId: baseManifest.backupId,
              ownerToken: opts.mismatchGateToken ? 'tok-wrong-owner' : origTok,
              lockedAt: new Date(now.getTime() - 10_000),
              expiresAt: opts.expired
                ? new Date(now.getTime() - 60_000)
                : new Date(now.getTime() + 10 * 60_000),
            },
          });
          if (opts.extraActiveRun) {
            await dumpPrisma.$executeRawUnsafe(
              `DROP INDEX IF EXISTS "backup_run_single_active_idx"`
            );
            await dumpPrisma.backupRun.create({
              data: {
                backupId: `bkp-extra-amb-${Date.now()}`,
                status: 'RUNNING',
                ownerToken: 'tok-extra',
                startedAt: now,
                repositoryTarget: 'LOCAL',
              },
            });
          }

          // Re-dump & update manifest tableCounts + dump checksum
          const outBundle = path.join(f02Dir, `bundle-${label}`);
          fs.cpSync(baseBundle, outBundle, { recursive: true });
          const outDumpPath = path.join(outBundle, 'db.dump');
          const pgDumpRes = runPgTool({
            tool: 'pg_dump',
            dbUrl: dumpDbUrl,
            args: ['-Fc', '--no-owner', '--no-privileges', '-f', '/stage/db.dump'],
            hostArgs: ['-Fc', '--no-owner', '--no-privileges', '-f', outDumpPath],
            mounts: [{ hostPath: outBundle, containerPath: '/stage', mode: 'rw' }],
          });
          expect(pgDumpRes.status).toBe(0);
          const dc = new Client({ connectionString: dumpDbUrl });
          await dc.connect();
          try {
            const newCounts: Record<string, number> = {};
            for (const tbl of Object.keys(baseManifest.tableCounts)) {
              const r = await dc.query(`SELECT COUNT(*)::bigint AS cnt FROM "${tbl}"`);
              newCounts[tbl] = Number(r.rows[0]?.cnt ?? 0);
            }
            baseManifest.tableCounts = newCounts;
          } finally {
            await dc.end();
          }
          const newDumpBytes = fs.readFileSync(outDumpPath);
          baseManifest.dump = {
            file: 'db.dump',
            sizeBytes: newDumpBytes.length,
            sha256: sha256Buffer(newDumpBytes),
          };
          fs.writeFileSync(path.join(outBundle, 'manifest.json'), JSON.stringify(baseManifest, null, 2), 'utf8');
          return { outBundle, backupId: baseManifest.backupId as string, origTok };
        } finally {
          await dumpPrisma.$disconnect().catch(() => {});
        }
      };

      // 1. Unexpired inherited SNAPSHOTTING run + gate -> cleanly reconciled, follow-up backup succeeds
      const unexpired = await buildInheritedBundle('unexpired', { expired: false });
      const tgt1Name = restoreBundle(f02Dir, 'tgt_unexp');
      const tgt1Url = await createEmptySiblingDb(baseTestDbUrl, tgt1Name);
      const tgt1Storage = path.join(f02Dir, 'tgt-unexp-storage');
      process.env.RESTORE_MODE = 'true';
      const r1 = await runCleanRestore({
        targetDbUrl: tgt1Url,
        sourceDbUrl: srcDbUrl,
        targetStorageRoot: tgt1Storage,
        bundleDir: unexpired.outBundle,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
      });
      expect(r1.reconciledInheritedBackupId).toBe(unexpired.backupId);
      expect(r1.reconciledInheritedGate).toBe(true);
      const p1 = makePrisma(tgt1Url);
      try {
        const inh = await p1.backupRun.findUnique({ where: { backupId: unexpired.backupId } });
        expect(inh?.status).toBe('RECONCILED');
        expect(inh?.ownerToken).not.toBe(unexpired.origTok);
        expect(inh?.ownerToken?.startsWith('reconciled:')).toBe(true);
        expect((await getBackupWriteGateStatus({ prisma: p1 })).active).toBe(false);
        expect((await p1.backupRun.findUnique({ where: { backupId: histBackupId } }))?.status).toBe('SUCCEEDED');
        expect(await p1.backupFilePin.count({ where: { backupId: histBackupId, releasedAt: null } })).toBe(1);
        // RESTORE_MODE still blocks backups
        await expect(
          runCoordinatedBackup({ databaseUrl: tgt1Url, storageRoot: tgt1Storage, resticRepo: snapRepo, resticPassword })
        ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);
      } finally {
        await p1.$disconnect().catch(() => {});
      }
      // Lift RESTORE_MODE -> immediate follow-up backup succeeds & releases its own pins
      delete process.env.RESTORE_MODE;
      const f02Rel = getTestReleaseIdentity();
      const bkpAfter = await runCoordinatedBackup({
        databaseUrl: tgt1Url,
        storageRoot: tgt1Storage,
        resticRepo: snapRepo,
        resticPassword,
        appReleaseVersion: f02Rel.appReleaseVersion,
        gitRevision: f02Rel.gitRevision,
        nextBuildId: f02Rel.nextBuildId,
        buildArtifactSha256: f02Rel.buildArtifactSha256,
        verifyReadData: true,
      });
      expect(bkpAfter.ok).toBe(true);
      const p1Check = makePrisma(tgt1Url);
      try {
        expect(await p1Check.backupFilePin.count({ where: { backupId: bkpAfter.backupId, releasedAt: null } })).toBe(0);
        // Unrelated historical pin untouched
        expect(await p1Check.backupFilePin.count({ where: { backupId: histBackupId, releasedAt: null } })).toBe(1);
      } finally {
        await p1Check.$disconnect().catch(() => {});
      }

      // 2. Expired inherited gate -> same clean reconciliation
      const expired = await buildInheritedBundle('expired', { expired: true });
      const tgt2Url = await createEmptySiblingDb(baseTestDbUrl, restoreBundle(f02Dir, 'tgt_exp'));
      process.env.RESTORE_MODE = 'true';
      const r2 = await runCleanRestore({
        targetDbUrl: tgt2Url,
        targetStorageRoot: path.join(f02Dir, 'tgt-exp-storage'),
        bundleDir: expired.outBundle,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
      });
      expect(r2.reconciledInheritedBackupId).toBe(expired.backupId);
      expect(r2.reconciledInheritedGate).toBe(true);

      // 3. Ambiguous ownership (mismatched gate token AND extra active run) -> fails closed
      const mismatch = await buildInheritedBundle('mismatch', { expired: false, mismatchGateToken: true });
      const tgt3Url = await createEmptySiblingDb(baseTestDbUrl, restoreBundle(f02Dir, 'tgt_mis'));
      process.env.RESTORE_MODE = 'true';
      await expect(
        runCleanRestore({
          targetDbUrl: tgt3Url,
          targetStorageRoot: path.join(f02Dir, 'tgt-mis-storage'),
          bundleDir: mismatch.outBundle,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
        })
      ).rejects.toThrow(/AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP/);

      const multi = await buildInheritedBundle('multi', { expired: false, extraActiveRun: true });
      const tgt4Url = await createEmptySiblingDb(baseTestDbUrl, restoreBundle(f02Dir, 'tgt_mul'));
      process.env.RESTORE_MODE = 'true';
      await expect(
        runCleanRestore({
          targetDbUrl: tgt4Url,
          targetStorageRoot: path.join(f02Dir, 'tgt-mul-storage'),
          bundleDir: multi.outBundle,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
        })
      ).rejects.toThrow(/AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP/);

      // Source DB still untouched (historical run cleaned up after test)
      expect(await srcPrisma.backupRun.findUnique({ where: { backupId: histBackupId } })).toBeTruthy();
      await srcPrisma.backupFilePin.deleteMany({ where: { backupId: histBackupId } });
      await srcPrisma.backupRun.deleteMany({ where: { backupId: histBackupId } });
      void snapDbUrl;
    } finally {
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 300_000);

  it('F03: enforces gateTtlMs expiry abort, transactional finalizeUpload admission, pg_export_snapshot isolation, HTTP 503 gate block, and worker skips', async () => {
    const f03Dir = path.join(workRoot, 'f03');
    fs.mkdirSync(f03Dir, { recursive: true });
    const f03Repo = path.join(f03Dir, 'repo');
    const f03Marker = path.join(f03Dir, 'backup-status.json');
    const priorHealthyAt = '2026-12-21T10:00:00.000Z';
    fs.writeFileSync(
      f03Marker,
      JSON.stringify({
        schemaVersion: 1,
        lastAttemptStatus: 'SUCCESS',
        lastAttemptAt: priorHealthyAt,
        lastHealthyBackupAt: priorHealthyAt,
        backupId: 'bkp-prior-f03',
        repository: 'local',
      }),
      'utf8'
    );

    // 1. gateTtlMs: 1 with disableGateRenewal -> aborts safely, never SUCCEEDED, never refreshes healthy marker
    const ttlBackupId = `bkp-f03-ttl-${Date.now()}`;
    const f03Rel = getTestReleaseIdentity();
    await expect(
      runCoordinatedBackup({
        backupId: ttlBackupId,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo: f03Repo,
        resticPassword,
        markerPath: f03Marker,
        appReleaseVersion: f03Rel.appReleaseVersion,
        gitRevision: f03Rel.gitRevision,
        nextBuildId: f03Rel.nextBuildId,
        buildArtifactSha256: f03Rel.buildArtifactSha256,
        gateTtlMs: 1,
        disableGateRenewal: true,
        verifyReadData: true,
      })
    ).rejects.toThrow(/BACKUP_GATE_OWNERSHIP_LOST|BACKUP_GATE_EXPIRED/);
    const ttlRow = await srcPrisma.backupRun.findUnique({ where: { backupId: ttlBackupId } });
    expect(ttlRow?.status).toBe('FAILED');
    const ttlMarker = JSON.parse(fs.readFileSync(f03Marker, 'utf8'));
    expect(ttlMarker.lastHealthyBackupAt).toBe(priorHealthyAt);
    expect(ttlMarker.lastAttemptStatus).toBe('FAILED');

    // 2. Real intervening DB write committed during onStage('afterDumpBeforeManifest') is excluded from BOTH dump & manifest
    const snapPartyId = crypto.randomUUID();
    const isoBkp = await runCoordinatedBackup({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo: f03Repo,
      resticPassword,
      markerPath: f03Marker,
      appReleaseVersion: f03Rel.appReleaseVersion,
      gitRevision: f03Rel.gitRevision,
      nextBuildId: f03Rel.nextBuildId,
      buildArtifactSha256: f03Rel.buildArtifactSha256,
      verifyReadData: true,
      onStage: async (stage: string) => {
        if (stage === 'afterDumpBeforeManifest') {
          await srcPrisma.party.create({
            data: {
              id: snapPartyId,
              kind: 'PERSON',
              name: 'طرف بعد اللقطة',
              nameNormalized: 'طرف بعد اللقطه',
              createdById: ownerId,
              updatedById: ownerId,
            },
          });
        }
      },
    });
    expect(isoBkp.ok).toBe(true);
    const isoDstName = `lawoffice_t19_f03_iso_${process.pid}_${Date.now()}`;
    createdExtraDbNames.push(isoDstName);
    const isoDstUrl = await createEmptySiblingDb(baseTestDbUrl, isoDstName);
    const prevRestoreMode = process.env.RESTORE_MODE;
    try {
      process.env.RESTORE_MODE = 'true';
      const isoRst = await runCleanRestore({
        targetDbUrl: isoDstUrl,
        sourceDbUrl: srcDbUrl,
        targetStorageRoot: path.join(f03Dir, 'iso-dst-storage'),
        resticRepo: f03Repo,
        resticPassword,
        snapshotId: isoBkp.resticSnapshotId,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
      });
      expect(isoRst.ok).toBe(true);
      const isoCheck = makePrisma(isoDstUrl);
      try {
        expect(await isoCheck.party.findUnique({ where: { id: snapPartyId } })).toBeNull();
      } finally {
        await isoCheck.$disconnect().catch(() => {});
      }
    } finally {
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
    await srcPrisma.party.deleteMany({ where: { id: snapPartyId } });

    // 3. Delayed finalizeUpload paused at _beforeClaimValidating while gate opens -> 503 MaintenanceWriteBlockedError, stays UPLOADED
    const f03Storage = createLocalDocumentStorage(srcStorageRoot);
    const ownerActor = {
      id: ownerId,
      email: ownerEmail,
      name: 'محامي تجربة T19',
      role: 'OWNER' as const,
      twoFactorEnabled: true,
      twoFactorVerified: true,
      sessionId: 't19-f03-session',
      sessionCreatedAt: new Date(),
      lastActiveAt: new Date(),
      credentialVersion: 1,
    };
    const pdfBuf = buildSyntheticPdf('F03 gate upload test', 2048);
    const attempt = await beginUpload(
      ownerActor,
      {
        matterId,
        title: 'اختبار حجز البوابة',
        documentType: 'MEMORANDUM',
        originalFilename: 'f03-gate.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: pdfBuf.length,
        idempotencyKey: crypto.randomUUID(),
      },
      { prismaOverride: srcPrisma, storage: f03Storage }
    );
    await uploadAttemptBytes(ownerActor, attempt.id, pdfBuf, {
      prismaOverride: srcPrisma,
      storage: f03Storage,
    });

    const gateTok = `tok-f03-gate-${crypto.randomBytes(8).toString('hex')}`;
    const gateBackupId = `bkp-f03-hold-${Date.now()}`;
    await expect(
      finalizeUpload(
        ownerActor,
        { attemptId: attempt.id },
        {
          prismaOverride: srcPrisma,
          storage: f03Storage,
          _beforeClaimValidating: async () => {
            const acq = await acquireBackupWriteGate({
              prisma: srcPrisma,
              ownerBackupId: gateBackupId,
              ownerToken: gateTok,
              ttlMs: 60_000,
            });
            expect(acq.acquired).toBe(true);
          },
        }
      )
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);

    const attemptAfter = await srcPrisma.uploadAttempt.findUnique({ where: { id: attempt.id } });
    expect(attemptAfter?.status).toBe('UPLOADED');

    // 4. While gate is held: worker claims return empty/0 AND real mutating HTTP request returns 503 BACKUP_MAINTENANCE_ACTIVE
    const remClaim = await claimNextReminderJob(srcPrisma, { workerId: 'f03-probe' });
    expect(remClaim).toBeNull();
    const expTick = await runExportWorkerTick({ prisma: srcPrisma, workerId: 'f03-probe' });
    expect(expTick.claimedCount).toBe(0);

    const gatedApp = await startIsolatedAppServer({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      betterAuthSecret,
      partyIdentityKeys: { [oldKeyId]: oldKeyHex, [curKeyId]: curKeyHex },
      currentKeyId: curKeyId,
      partyIdempotencySecret: betterAuthSecret,
      restoreMode: false,
      opsDir: f03Dir,
    });
    try {
      const httpRes = await fetch(`${gatedApp.baseUrl}/api/documents/uploads`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: preBackupSessionCookie,
          Origin: gatedApp.baseUrl,
        },
        body: JSON.stringify({
          title: 'ممنوع أثناء النسخ',
          documentType: 'MEMORANDUM',
          matterId,
          originalFilename: 'blocked.pdf',
          declaredMime: 'application/pdf',
          expectedSizeBytes: 1024,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      expect(httpRes.status).toBe(503);
      const httpJson = (await httpRes.json()) as { success?: boolean; code?: string };
      expect(httpJson.success).toBe(false);
      expect(httpJson.code).toBe('BACKUP_MAINTENANCE_ACTIVE');
    } finally {
      await gatedApp.stop().catch(() => {});
      await releaseBackupWriteGate({ prisma: srcPrisma, ownerBackupId: gateBackupId, ownerToken: gateTok });
      await srcPrisma.uploadAttempt.deleteMany({ where: { id: attempt.id } }).catch(() => {});
    }
  }, 240_000);

  it('F04: measures RTO from delayed hostReadyAt, separates scriptDurationSeconds, and marks VERIFIED + rto_target_met=false when >4h', async () => {
    const f04DbName = `lawoffice_t19_f04_${process.pid}_${Date.now()}`;
    createdExtraDbNames.push(f04DbName);
    const f04DbUrl = await createEmptySiblingDb(baseTestDbUrl, f04DbName);
    const f04Storage = path.join(workRoot, 'f04-storage');
    const prevRestoreMode = process.env.RESTORE_MODE;
    let f04Prisma: PrismaClient | null = null;
    try {
      process.env.RESTORE_MODE = 'true';
      f04Prisma = makePrisma(f04DbUrl);
      // 1. 10-minute delayed hostReadyAt
      const snapAt = new Date(verifiedBackupResult.snapshotConsistentAt);
      const incident1 = new Date(snapAt.getTime() + 60_000);
      const hostReady1 = new Date(incident1.getTime() + 10 * 60_000);
      const restoreStart1 = new Date(hostReady1.getTime() + 10 * 60_000);
      const drill1 = `drill-f04-delay-${Date.now()}`;
      const res1 = await runCleanRestore({
        targetDbUrl: f04DbUrl,
        sourceDbUrl: srcDbUrl,
        targetStorageRoot: f04Storage,
        resticRepo,
        resticPassword,
        snapshotId: verifiedBackupResult.resticSnapshotId,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
        drillId: drill1,
        incidentAt: incident1.toISOString(),
        hostReadyAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      });
      const recDone1 = new Date(Math.max(Date.now(), incident1.getTime() + 1_000));
      const certHostReady1 = new Date(
        Math.min(new Date(res1.restoreStartedAt).getTime(), recDone1.getTime() - 10 * 60_000)
      );
      const f04Rel = getTestReleaseIdentity();
      const validProof = {
        preBackupSessionRejected: { status: 401 },
        ownerTotpLogin: { ok: true, protectedStatus: 200, restoreModeObserved: true },
        recoveryCodeLogin: { ok: true, reuseRejectedStatus: 400 },
        identitiesVerified: { count: 2, keyIdsVerified: [oldKeyId, curKeyId] },
        hearingDateVerified: { expectedDate: '2026-10-30', observedDate: '2026-10-30' },
        multipagePdfVerified: { pageCount: 2, sha256Matched: true, historicalVersionVerified: true },
        financeStatementVerified: {
          matched: true,
          feesTotalPiastres: '1500000',
          feesPaidPiastres: '500000',
          feesDuePiastres: '1000000',
          expensesDuePiastres: '120000',
          advanceAvailablePiastres: '200000',
        },
        releaseIdentityVerified: makeReleaseIdentityProof(f04Rel),
        workerBlockedVerified: {
          reminderClaimed: 0,
          reminderDelivered: 0,
          exportClaimed: 0,
          cleanupDeleted: 0,
          backupBlockedRestoreMode: true,
          retentionBlockedRestoreMode: true,
        },
      };
      const cert1 = await certifyRestoredEnvironment({
        targetDbUrl: f04DbUrl,
        drillId: drill1,
        observedVerification: validProof,
        snapshotConsistentAt: res1.snapshotConsistentAt,
        incidentAt: incident1.toISOString(),
        hostReadyAt: certHostReady1.toISOString(),
        restoreStartedAt: res1.restoreStartedAt,
        recoveryCompletedAt: recDone1.toISOString(),
      });
      expect(cert1.rtoDurationSeconds).toBeGreaterThanOrEqual(600);
      const ev1 = await f04Prisma.restoreDrillEvidence.findUnique({ where: { drillId: drill1 } });
      expect(ev1?.scriptDurationSeconds).toBe(res1.scriptDurationSeconds);
      expect(ev1?.rtoTargetMet).toBe(true);
      void restoreStart1;

      // 2. hostReadyAt 4h + 5s before completion -> VERIFIED + rto_target_met=false
      const drill2 = `drill-f04-over-${Date.now()}`;
      const recDone2 = new Date();
      const overHostReady = new Date(recDone2.getTime() - (4 * 3600_000 + 5_000));
      const overIncident = new Date(overHostReady.getTime() - 10_000);
      const overRestoreStart = new Date(recDone2.getTime() - 15_000);
      await f04Prisma.restoreVerificationRecord.create({
        data: {
          drillId: drill2,
          backupId: verifiedBackupResult.backupId,
          status: 'STARTED',
          snapshotConsistentAt: new Date(overIncident.getTime() - 60_000),
          incidentAt: overIncident,
          hostReadyAt: overHostReady,
          restoreStartedAt: overRestoreStart,
          manifestFileCount: 2,
          verifiedFileCount: 2,
          identitiesVerifiedCount: 2,
        },
      });
      await f04Prisma.restoreDrillStageTiming.create({
        data: {
          drillId: drill2,
          stage1CompletedAt: new Date(overRestoreStart.getTime() + 4_491),
          scriptDurationMs: 4_491,
          scriptDurationSeconds: 5,
          manifestAppReleaseVersion: f04Rel.appReleaseVersion,
          manifestGitRevision: f04Rel.gitRevision,
          manifestNextBuildId: f04Rel.nextBuildId ?? null,
          manifestBuildArtifactSha256: f04Rel.buildArtifactSha256 ?? null,
          legacyReleaseMetadataWaived: false,
        },
      });
      const cert2 = await certifyRestoredEnvironment({
        targetDbUrl: f04DbUrl,
        drillId: drill2,
        observedVerification: validProof,
        recoveryCompletedAt: recDone2.toISOString(),
      });
      expect(cert2.status).toBe('VERIFIED');
      expect(cert2.rtoTargetMet).toBe(false);
      expect(cert2.rtoDurationSeconds).toBeGreaterThan(14_400);
      expect(cert2.scriptDurationMs).toBe(4_491);
      expect(cert2.scriptDurationSeconds).toBe(5);
      const ev2 = await f04Prisma.restoreDrillEvidence.findUnique({ where: { drillId: drill2 } });
      expect(ev2?.rtoTargetMet).toBe(false);
      expect(ev2?.scriptDurationSeconds).toBe(5);

      // 3. Reversed timestamps rejected (hostReadyAt in the future precedes restoreStartedAt=now)
      await expect(
        runCleanRestore({
          targetDbUrl: f04DbUrl,
          targetStorageRoot: path.join(workRoot, 'f04-rev-storage'),
          bundleDir: path.join(workRoot, 'nonexistent'),
          escrowBundlePath: escrowPath,
          escrowPassphrase,
          incidentAt: new Date(Date.now() - 10_000).toISOString(),
          hostReadyAt: new Date(Date.now() + 3_600_000).toISOString(),
          allowExistingEmptyTables: true,
        })
      ).rejects.toThrow(/REVERSED_RECOVERY_TIMESTAMP/);
    } finally {
      await f04Prisma?.$disconnect().catch(() => {});
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 180_000);

  it('F05: enforces backup-set scoped retention across >14 daily, >8 weekly, >12 monthly snapshots and restores ACTUAL oldest retained snapshot after real pruning', async () => {
    const f05Dir = path.join(workRoot, 'f05');
    const f05Repo = path.join(f05Dir, 'repo');
    const f05StageRepo = path.join(f05Dir, 'stage-repo');
    const f05Data = path.join(f05Dir, 'data');
    fs.mkdirSync(f05Data, { recursive: true });
    ensureLocalResticRepoInitialized({ repo: f05Repo, password: resticPassword });
    ensureLocalResticRepoInitialized({ repo: f05StageRepo, password: resticPassword });

    const targetIdentity = {
      officeId: 'firm-f05',
      environment: 'prod',
      setName: 'primary',
      backupHostId: 'srv-f05-stable',
    };
    const targetTag = 'backup-set:firm-f05:prod:primary';
    const relId = getTestReleaseIdentity();

    // Helper to create dated snapshot in restic (restic 0.17.3 --time expects "YYYY-MM-DD HH:MM:SS" in UTC)
    const createSnap = (dir: string, timeIso: string, host: string, tags: string[]) => {
      const resticTime = timeIso.replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
      const args = ['backup', '--json', '--host', host, '--time', resticTime];
      for (const t of tags) {
        args.push('--tag', t);
      }
      const res = runRestic({
        repo: f05Repo,
        password: resticPassword,
        mounts: [{ hostPath: dir, containerPath: '/src', mode: 'ro' }],
        args: [...args, '/src'],
        hostArgs: [...args, dir],
      });
      expect(res.status, `restic backup failed: ${res.stderr || res.stdout}`).toBe(0);
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as { message_type?: string; snapshot_id?: string };
          if (obj.message_type === 'summary' && obj.snapshot_id) return obj.snapshot_id;
        } catch {
          // ignore
        }
      }
      throw new Error(`Missing snapshot_id in restic output: ${res.stdout}`);
    };

    const seedCoordinatedBundleDb = async (
      dbUrl: string,
      storageRoot: string,
      opts: { sentinelPartyName: string; keyId: string; keyHex: string; identityPlaintext: string }
    ) => {
      runPrismaMigrateDeploy(dbUrl);
      const readyRoot = path.join(storageRoot, 'ready');
      fs.mkdirSync(readyRoot, { recursive: true });
      const p = makePrisma(dbUrl);
      try {
        const oid = crypto.randomUUID();
        const pid = crypto.randomUUID();
        const mid = crypto.randomUUID();
        const mpLocalId = crypto.randomUUID();
        const did = crypto.randomUUID();
        const v1id = crypto.randomUUID();
        const v2id = crypto.randomUUID();
        const hid = crypto.randomUUID();
        const cid = crypto.randomUUID();
        const procId = crypto.randomUUID();
        const v1BytesLocal = Buffer.from(`%PDF-1.4\noldest-v1-${opts.sentinelPartyName}\n%%EOF\n`, 'utf8');
        const p1Text = `F05 P1 ${opts.sentinelPartyName}`;
        const p2Text = `F05 P2 ${opts.sentinelPartyName}`;
        const v2BytesLocal = buildGenuineMultipagePdf({
          title: 'F05 Survivor Brief',
          page1Text: p1Text,
          page2Text: p2Text,
        });
        const v1KeyLocal = `docs/${did}/v1.pdf`;
        const v2KeyLocal = `docs/${did}/v2.pdf`;
        fs.mkdirSync(path.join(readyRoot, `docs/${did}`), { recursive: true });
        fs.writeFileSync(path.join(readyRoot, v1KeyLocal), v1BytesLocal);
        fs.writeFileSync(path.join(readyRoot, v2KeyLocal), v2BytesLocal);

        const email = `owner.${opts.sentinelPartyName.toLowerCase().replace(/[^a-z0-9]/g, '')}@synth.local`;
        const pass = `F05Owner!${crypto.randomBytes(6).toString('hex')}`;
        const totp = base32.encode(crypto.randomBytes(20)).replace(/=+$/, '');
        const rc = [`f05rc0-${crypto.randomBytes(3).toString('hex')}`];
        await p.user.create({
          data: { id: oid, name: 'F05 Owner', email, emailVerified: true, role: 'OWNER', twoFactorEnabled: true, credentialVersion: 1 },
        });
        await p.account.create({
          data: { id: crypto.randomUUID(), userId: oid, providerId: 'credential', accountId: oid, password: await hashPassword(pass) },
        });
        await p.twoFactor.create({
          data: {
            id: crypto.randomUUID(),
            userId: oid,
            secret: await symmetricEncrypt({ key: betterAuthSecret, data: 'base32:' + totp }),
            backupCodes: await symmetricEncrypt({ key: betterAuthSecret, data: JSON.stringify(rc) }),
            verified: true,
          },
        });
        await p.officeBootstrap.upsert({
          where: { id: 'singleton' },
          create: { id: 'singleton', isClosed: true, closedAt: new Date(), ownerId: oid },
          update: { isClosed: true, closedAt: new Date(), ownerId: oid },
        });
        await p.party.create({
          data: { id: pid, kind: 'PERSON', name: opts.sentinelPartyName, nameNormalized: opts.sentinelPartyName.toLowerCase(), createdById: oid, updatedById: oid },
        });
        const enc = encryptPartyIdentity({
          plaintext: opts.identityPlaintext,
          partyId: pid,
          identificationType: 'NATIONAL_ID',
          keyId: opts.keyId,
          overrideKey: opts.keyHex,
        });
        await p.partyIdentity.create({
          data: {
            id: crypto.randomUUID(),
            partyId: pid,
            identificationType: 'NATIONAL_ID',
            ciphertext: enc.ciphertext,
            iv: enc.iv,
            authTag: enc.authTag,
            keyId: enc.keyId,
            encryptionVersion: enc.encryptionVersion,
            lastFour: enc.lastFour,
            createdById: oid,
          },
        });
        await p.matter.create({
          data: {
            id: mid,
            fileCode: `F05-${crypto.randomBytes(3).toString('hex')}`,
            title: opts.sentinelPartyName,
            kind: 'LITIGATION',
            status: 'ACTIVE',
            createdById: oid,
            updatedById: oid,
          },
        });
        await p.matterParty.create({
          data: {
            id: mpLocalId,
            matterId: mid,
            partyId: pid,
            role: 'CLIENT',
            billingEnabled: true,
            isPrimaryContact: true,
            createdById: oid,
            updatedById: oid,
          },
        });
        await p.court.create({
          data: {
            id: cid,
            name: 'محكمة القاهرة الابتدائية',
            nameNormalized: 'محكمه القاهره الابتدائيه',
            createdById: oid,
            updatedById: oid,
          },
        });
        await p.proceeding.create({
          data: {
            id: procId,
            matterId: mid,
            courtId: cid,
            instance: 'FIRST_INSTANCE',
            status: 'ACTIVE',
            createdById: oid,
            updatedById: oid,
          },
        });
        await p.hearing.create({
          data: {
            id: hid,
            proceedingId: procId,
            hearingDate: new Date('2026-10-30T00:00:00.000Z'),
            status: 'SCHEDULED',
            createdById: oid,
            updatedById: oid,
          },
        });
        await p.document.create({
          data: {
            id: did,
            matterId: mid,
            title: 'مستند F05',
            titleNormalized: 'مستند f05',
            documentType: 'MEMORANDUM',
            createdById: oid,
            updatedById: oid,
          },
        });
        await p.documentVersion.create({
          data: {
            id: v1id,
            documentId: did,
            versionNumber: 1,
            objectKey: v1KeyLocal,
            originalFilename: 'v1.pdf',
            declaredMime: 'application/pdf',
            detectedMime: 'application/pdf',
            sizeBytes: v1BytesLocal.length,
            sha256: sha256Buffer(v1BytesLocal),
            uploadStatus: 'READY',
            scanStatus: 'NOT_SCANNED_POLICY',
            createdById: oid,
          },
        });
        await p.documentVersion.create({
          data: {
            id: v2id,
            documentId: did,
            versionNumber: 2,
            objectKey: v2KeyLocal,
            originalFilename: 'v2.pdf',
            declaredMime: 'application/pdf',
            detectedMime: 'application/pdf',
            sizeBytes: v2BytesLocal.length,
            sha256: sha256Buffer(v2BytesLocal),
            uploadStatus: 'READY',
            scanStatus: 'NOT_SCANNED_POLICY',
            createdById: oid,
          },
        });
        await p.document.update({ where: { id: did }, data: { currentVersionId: v2id } });
        await p.jobRun.create({
          data: {
            id: crypto.randomUUID(),
            jobType: 'REMINDER_DELIVERY',
            sourceType: 'Hearing',
            sourceId: hid,
            scheduledAt: new Date(Date.now() - 3600_000),
            availableAt: new Date(Date.now() - 3600_000),
            status: 'PENDING',
            deduplicationKey: `f05-job-${crypto.randomUUID()}`,
            payload: { sourceVersion: 1 },
          },
        });

        // Obtain a real signed pre-backup session cookie so Stage 2 verifies pre-backup session revocation over HTTP
        const seedOpsDir = path.join(storageRoot, 'ops');
        fs.mkdirSync(seedOpsDir, { recursive: true });
        let preSessionCookie = '';
        const srcSeedApp = await startIsolatedAppServer({
          databaseUrl: dbUrl,
          storageRoot,
          betterAuthSecret,
          partyIdentityKeys: { [opts.keyId]: opts.keyHex },
          currentKeyId: opts.keyId,
          partyIdempotencySecret: betterAuthSecret,
          restoreMode: false,
          opsDir: seedOpsDir,
        });
        try {
          const loginRes = await obtainSessionCookieViaHttp({
            baseUrl: srcSeedApp.baseUrl,
            email,
            password: pass,
            totpSecret: totp,
          });
          expect(loginRes.ok, `seed login failed for ${opts.sentinelPartyName}`).toBe(true);
          preSessionCookie = loginRes.cookieHeader;
        } finally {
          await srcSeedApp.stop().catch(() => {});
        }

        return {
          ownerEmail: email,
          ownerPassword: pass,
          ownerTotpSecret: totp,
          ownerRecoveryCode: rc[0]!,
          preBackupSessionCookie: preSessionCookie,
          partyId: pid,
          matterId: mid,
          matterPartyId: mpLocalId,
          docId: did,
          v1Id: v1id,
          v2Id: v2id,
          v1Key: v1KeyLocal,
          v2Key: v2KeyLocal,
          v1Sha: sha256Buffer(v1BytesLocal),
          v2Sha: sha256Buffer(v2BytesLocal),
          p1Text,
          p2Text,
          hearingId: hid,
        };
      } finally {
        await p.$disconnect().catch(() => {});
      }
    };

    const kOldestId = 'k-hist-oldest-f05';
    const kOldestHex = crypto.randomBytes(32).toString('hex');
    const oldestSentinelName = 'F05_OLDEST_RETAINED_SENTINEL';
    const laterSentinelName = 'F05_LATER_ONLY_SENTINEL';
    const oldestPlaintext = '27701010101010';
    const oldSrcName = `lawoffice_t19_f05_old_${process.pid}_${Date.now()}`;
    const newSrcName = `lawoffice_t19_f05_new_${process.pid}_${Date.now()}`;
    const oldDstName = `lawoffice_t19_f05_rst_${process.pid}_${Date.now()}`;
    createdExtraDbNames.push(oldSrcName, newSrcName, oldDstName);
    const oldSrcUrl = await createEmptySiblingDb(baseTestDbUrl, oldSrcName);
    const newSrcUrl = await createEmptySiblingDb(baseTestDbUrl, newSrcName);
    const oldDstUrl = await createEmptySiblingDb(baseTestDbUrl, oldDstName);
    const oldSrcStorage = path.join(f05Dir, 'old-src-storage');
    const newSrcStorage = path.join(f05Dir, 'new-src-storage');

    const oldMeta = await seedCoordinatedBundleDb(oldSrcUrl, oldSrcStorage, {
      sentinelPartyName: oldestSentinelName,
      keyId: kOldestId,
      keyHex: kOldestHex,
      identityPlaintext: oldestPlaintext,
    });
    await seedCoordinatedBundleDb(newSrcUrl, newSrcStorage, {
      sentinelPartyName: laterSentinelName,
      keyId: curKeyId,
      keyHex: curKeyHex,
      identityPlaintext: '29901010101010',
    });

    // Build genuine coordinated backup bundles in staging repo, extract them, and commit at exact deterministic UTC dates
    const stageAndExtractBundle = async (dbUrl: string, storageRoot: string, label: string) => {
      const stagedBkp = await runCoordinatedBackup({
        databaseUrl: dbUrl,
        storageRoot,
        resticRepo: f05StageRepo,
        resticPassword,
        appReleaseVersion: relId.appReleaseVersion,
        gitRevision: relId.gitRevision,
        nextBuildId: relId.nextBuildId,
        buildArtifactSha256: relId.buildArtifactSha256,
        verifyReadData: true,
        ...targetIdentity,
      });
      const extractDir = path.join(f05Dir, `extracted-${label}`);
      fs.mkdirSync(extractDir, { recursive: true });
      const rstRes = runRestic({
        repo: f05StageRepo,
        password: resticPassword,
        mounts: [{ hostPath: extractDir, containerPath: '/restore', mode: 'rw' }],
        args: ['restore', stagedBkp.resticSnapshotId, '--target', '/restore'],
        hostArgs: ['restore', stagedBkp.resticSnapshotId, '--target', extractDir],
      });
      expect(rstRes.status, `restic extract failed: ${rstRes.stderr || rstRes.stdout}`).toBe(0);
      const bundleDir = fs.existsSync(path.join(extractDir, 'backup-bundle', 'manifest.json'))
        ? path.join(extractDir, 'backup-bundle')
        : extractDir;
      return { backupId: stagedBkp.backupId, bundleDir };
    };

    const oldBundle = await stageAndExtractBundle(oldSrcUrl, oldSrcStorage, 'oldest');
    const newBundle = await stageAndExtractBundle(newSrcUrl, newSrcStorage, 'newest');

    // Deterministic UTC schedule ending at 2026-11-30T12:00:00.000Z (NO wall-clock 2026-12 snapshot in scoped set!)
    // Under keepDaily: 14, keepWeekly: 8, keepMonthly: 12 -> 12 monthly slots are 2025-12 .. 2026-11, so oldest retained is 2025-12-15T12:00:00.000Z!
    const scopedSnaps: ExpectedRetentionInput[] = [];
    const anchor = new Date('2026-11-30T12:00:00.000Z');
    const oldestRetainedDate = '2025-12-15T12:00:00.000Z';
    const newestRetainedDate = '2026-11-30T12:00:00.000Z';

    const timesToSeed = new Set<string>();
    for (let m = 0; m < 15; m++) {
      timesToSeed.add(new Date(Date.UTC(2026, 10 - m, 15, 12, 0, 0)).toISOString());
    }
    timesToSeed.add('2026-10-14T12:00:00.000Z');
    for (let w = 0; w < 10; w++) {
      timesToSeed.add(new Date(anchor.getTime() - w * 7 * 86_400_000).toISOString());
    }
    for (let day = 0; day < 16; day++) {
      timesToSeed.add(new Date(anchor.getTime() - day * 86_400_000).toISOString());
    }

    fs.writeFileSync(path.join(f05Data, 'payload.txt'), 'synthetic-retention-payload', 'utf8');
    let expectedOldestRetainedId = '';
    for (const timeIso of Array.from(timesToSeed).sort()) {
      const sourceDir =
        timeIso === oldestRetainedDate
          ? oldBundle.bundleDir
          : timeIso === newestRetainedDate
            ? newBundle.bundleDir
            : f05Data;
      const extraTag =
        timeIso === oldestRetainedDate
          ? 'run:oldest-retained'
          : timeIso === newestRetainedDate
            ? 'run:newest-sentinel'
            : `run:${timeIso.slice(0, 10)}`;
      const id = createSnap(sourceDir, timeIso, targetIdentity.backupHostId, [targetTag, extraTag]);
      scopedSnaps.push({ id, time: timeIso });
      if (timeIso === oldestRetainedDate) {
        expectedOldestRetainedId = id;
      }
    }
    expect(expectedOldestRetainedId).toBeTruthy();

    // Unrelated, same-host-unrelated, legacy unclassified, and legacy double-prefix snapshots
    const unrelatedSnapId = createSnap(f05Data, '2024-01-01T12:00:00.000Z', 'other-host', [
      'backup-set:other-office:prod:primary',
    ]);
    const sameHostUnrelatedSnapId = createSnap(f05Data, '2024-02-01T12:00:00.000Z', targetIdentity.backupHostId, [
      'backup-set:other-office:prod:primary',
    ]);
    const legacySnapId = createSnap(f05Data, '2023-06-01T12:00:00.000Z', 'legacy-host', [
      'legacy-manual-tag',
    ]);
    const sameHostLegacySnapId = createSnap(f05Data, '2023-07-01T12:00:00.000Z', targetIdentity.backupHostId, [
      'legacy-manual-tag',
    ]);
    const legacyDoublePrefixSnapId = createSnap(f05Data, '2023-08-01T12:00:00.000Z', 'lawoffice-firm-f05-prod', [
      targetTag,
    ]);

    const policy = { keepDaily: 14, keepWeekly: 8, keepMonthly: 12 };
    const expected = computeExpectedRetentionSets(scopedSnaps, policy);
    expect(expected.removeIds.length).toBeGreaterThanOrEqual(4);
    expect(expected.keepIds).toContain(expectedOldestRetainedId);

    const verifiedF05Repo = assertDisposableLocalResticRepo(f05Repo, workRoot);
    const f05BeforeRes = runRestic({ repo: verifiedF05Repo, password: resticPassword, args: ['snapshots', '--json'] });
    expect(f05BeforeRes.status).toBe(0);
    const f05BeforeIds = (JSON.parse(f05BeforeRes.stdout) as Array<{ id: string }>).map((s) => s.id).sort();

    const dry = runRetentionPolicy({
      resticRepo: verifiedF05Repo,
      resticPassword,
      ...policy,
      dryRun: true,
      ...targetIdentity,
    });
    expect(dry.plannedKeepIds).toEqual(expected.keepIds);
    expect(dry.plannedRemoveIds).toEqual(expected.removeIds);
    expect(dry.unrelatedSnapshotIds).toEqual(
      [sameHostUnrelatedSnapId, unrelatedSnapId, legacyDoublePrefixSnapId].sort()
    );
    expect(dry.unclassifiedSnapshotIds).toEqual([legacySnapId, sameHostLegacySnapId].sort());

    const f05CurrentRes = runRestic({ repo: verifiedF05Repo, password: resticPassword, args: ['snapshots', '--json'] });
    expect(f05CurrentRes.status).toBe(0);
    const f05CurrentIds = (JSON.parse(f05CurrentRes.stdout) as Array<{ id: string }>).map((s) => s.id).sort();
    assertPlannedRemovalsWithinInventory({
      beforeIds: f05BeforeIds,
      scopedIds: scopedSnaps.map((s) => s.id),
      plannedRemoveIds: dry.plannedRemoveIds,
      expectedRemoveIds: expected.removeIds,
      currentIds: f05CurrentIds,
    });

    const live = runRetentionPolicy({
      resticRepo: verifiedF05Repo,
      resticPassword,
      ...policy,
      dryRun: false,
      checkReadData: true,
      ...targetIdentity,
    });
    expect(live.checkAfterPruneOk).toBe(true);
    expect(live.removedSnapshotIds).toEqual(expected.removeIds);
    expect(live.preservedSnapshotIds).toEqual(expected.keepIds);
    expect(live.otherSnapshotsPreservedCount).toBe(5);

    // Enumerate actual surviving snapshots directly from restic and find oldest retained
    const postPruneRes = runRestic({ repo: f05Repo, password: resticPassword, args: ['snapshots', '--json'] });
    expect(postPruneRes.status).toBe(0);
    const postPruneSnaps = JSON.parse(postPruneRes.stdout) as Array<{
      id: string;
      time: string;
      hostname: string;
      tags?: string[];
    }>;
    const survivingScoped = postPruneSnaps
      .filter((s) => s.hostname === targetIdentity.backupHostId && (s.tags ?? []).includes(targetTag))
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(survivingScoped.length).toBeGreaterThan(0);
    const actualOldestSurvivingId = survivingScoped[0]!.id;
    expect(actualOldestSurvivingId).toBe(expectedOldestRetainedId);
    console.info(
      'F05_OLDEST_SURVIVOR_PROOF',
      JSON.stringify({
        expectedOldestRetainedId,
        actualOldestSurvivingId,
        oldestTimestamp: survivingScoped[0]!.time,
        oldestBundleBackupId: oldBundle.backupId,
        survivingCount: survivingScoped.length,
        removedCount: live.removedSnapshotIds.length,
      })
    );

    // Negative check: restoring actualOldestSurvivingId with escrow missing k-hist-oldest-f05 MUST fail closed
    const missingKeyEscrow = path.join(f05Dir, 'missing-oldest-key-escrow.enc.json');
    writeEscrowBundleFile(
      missingKeyEscrow,
      encryptKeyEscrowBundle({
        passphrase: escrowPassphrase,
        payload: { partyIdentityKeys: { [curKeyId]: curKeyHex }, betterAuthSecret },
      })
    );
    const oldEscrowPath = path.join(f05Dir, 'old-escrow.enc.json');
    writeEscrowBundleFile(
      oldEscrowPath,
      encryptKeyEscrowBundle({
        passphrase: escrowPassphrase,
        payload: { partyIdentityKeys: { [kOldestId]: kOldestHex }, betterAuthSecret },
      })
    );

    const prevRestoreMode = process.env.RESTORE_MODE;
    let rstPrisma: PrismaClient | null = null;
    try {
      process.env.RESTORE_MODE = 'true';
      const negDstName = `lawoffice_t19_f05_neg_${process.pid}_${Date.now()}`;
      createdExtraDbNames.push(negDstName);
      const negDstUrl = await createEmptySiblingDb(baseTestDbUrl, negDstName);
      await expect(
        runCleanRestore({
          targetDbUrl: negDstUrl,
          sourceDbUrl: oldSrcUrl,
          targetStorageRoot: path.join(f05Dir, 'neg-dst-storage'),
          resticRepo: f05Repo,
          resticPassword,
          snapshotId: actualOldestSurvivingId,
          escrowBundlePath: missingKeyEscrow,
          escrowPassphrase,
        })
      ).rejects.toThrow(/ESCROW_MISSING_REQUIRED_KEY_IDS/);

      // Restore ACTUAL oldest surviving snapshot directly (zero fallback to staging/latest)
      const oldDstStorage = path.join(f05Dir, 'old-dst-storage');
      const f05DrillId = `drill-f05-oldest-${Date.now()}`;
      const rstOld = await runCleanRestore({
        targetDbUrl: oldDstUrl,
        sourceDbUrl: oldSrcUrl,
        targetStorageRoot: oldDstStorage,
        resticRepo: f05Repo,
        resticPassword,
        snapshotId: actualOldestSurvivingId,
        escrowBundlePath: oldEscrowPath,
        escrowPassphrase,
        drillId: f05DrillId,
      });
      expect(rstOld.ok).toBe(true);
      expect(rstOld.resticSnapshotId).toBe(actualOldestSurvivingId);
      expect(rstOld.backupId).toBe(oldBundle.backupId);
      expect(rstOld.identitiesVerifiedCount).toBe(1);
      expect(rstOld.verifiedKeyIds).toEqual([kOldestId]);

      rstPrisma = makePrisma(oldDstUrl);
      const oldestRow = await rstPrisma.party.findFirst({ where: { name: oldestSentinelName } });
      const laterRow = await rstPrisma.party.findFirst({ where: { name: laterSentinelName } });
      expect(oldestRow).toBeTruthy();
      expect(laterRow).toBeNull();

      const idRow = await rstPrisma.partyIdentity.findFirst({ where: { partyId: oldMeta.partyId } });
      expect(idRow?.keyId).toBe(kOldestId);
      const decrypted = decryptPartyIdentity({
        ciphertext: idRow!.ciphertext,
        iv: idRow!.iv,
        authTag: idRow!.authTag,
        partyId: idRow!.partyId,
        identificationType: idRow!.identificationType,
        keyId: idRow!.keyId,
        overrideKeys: { [kOldestId]: kOldestHex },
      });
      expect(decrypted).toBe(oldestPlaintext);

      // Verify current & historical PDF SHA-256 hashes match
      expect(sha256Buffer(fs.readFileSync(path.join(oldDstStorage, 'ready', oldMeta.v1Key)))).toBe(oldMeta.v1Sha);
      expect(sha256Buffer(fs.readFileSync(path.join(oldDstStorage, 'ready', oldMeta.v2Key)))).toBe(oldMeta.v2Sha);

      // REAL Stage 2 verification against restored oldest snapshot (isolated Next.js server + verifyRestoredAppHttp + RESTORE_MODE checks)
      const f05OpsDir = path.join(f05Dir, 'old-ops');
      fs.mkdirSync(f05OpsDir, { recursive: true });
      const f05MarkerPath = path.join(f05OpsDir, 'backup-status.json');
      const f05MarkerBytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: '2026-12-22T08:00:00.000Z',
          lastHealthyBackupAt: '2026-12-22T08:00:00.000Z',
          backupId: oldBundle.backupId,
          repository: 'local',
        }),
        'utf8'
      );
      fs.writeFileSync(f05MarkerPath, f05MarkerBytes);

      const f05Storage = createLocalDocumentStorage(oldDstStorage);
      const f05Rem = await runReminderWorkerTick({ prismaClient: rstPrisma, workerId: 'f05-oldest' });
      const f05Exp = await runExportWorkerTick({ prisma: rstPrisma, workerId: 'f05-oldest' });
      const f05ExpClean = await cleanupExpiredExports({ prisma: rstPrisma, storageRoot: oldDstStorage });
      const f05ImpClean = await cleanupExpiredImportStaging({ prismaOverride: rstPrisma });
      const f05UpClean = await cleanupExpiredUploadAttempts(f05Storage, { prismaOverride: rstPrisma });
      const f05DocClean = await reconcileAndCleanupDocumentStorage(f05Storage, { prismaOverride: rstPrisma });
      expect(f05Rem.restoreMode).toBe(true);
      expect(f05Exp.restoreMode).toBe(true);
      await expect(
        runCoordinatedBackup({
          databaseUrl: oldDstUrl,
          storageRoot: oldDstStorage,
          resticRepo: f05Repo,
          resticPassword,
          appReleaseVersion: relId.appReleaseVersion,
          gitRevision: relId.gitRevision,
        })
      ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);
      expect(() =>
        runRetentionPolicy({ resticRepo: f05Repo, resticPassword, dryRun: true, ...targetIdentity })
      ).toThrow(/RESTORE_MODE_ACTIVE/);

      let oldestApp: Awaited<ReturnType<typeof startIsolatedAppServer>> | null = null;
      let observedOldest: Record<string, unknown>;
      try {
        oldestApp = await startIsolatedAppServer({
          databaseUrl: oldDstUrl,
          storageRoot: oldDstStorage,
          betterAuthSecret,
          partyIdentityKeys: { [kOldestId]: kOldestHex },
          currentKeyId: kOldestId,
          partyIdempotencySecret: betterAuthSecret,
          restoreMode: true,
          opsDir: f05OpsDir,
        });
        observedOldest = await verifyRestoredAppHttp({
          baseUrl: oldestApp.baseUrl,
          ownerEmail: oldMeta.ownerEmail,
          ownerPassword: oldMeta.ownerPassword,
          totpSecret: oldMeta.ownerTotpSecret,
          recoveryCode: oldMeta.ownerRecoveryCode,
          preBackupSessionCookie: oldMeta.preBackupSessionCookie,
          expectedDocument: {
            documentId: oldMeta.docId,
            currentSha256: oldMeta.v2Sha,
            historicalVersionId: oldMeta.v1Id,
            historicalSha256: oldMeta.v1Sha,
            expectedTextTokens: [oldMeta.p1Text, oldMeta.p2Text],
          },
          expectedStatement: {
            matterId: oldMeta.matterId,
            partyId: oldMeta.partyId,
            clientMatterPartyId: oldMeta.matterPartyId,
            feesTotalPiastres: '0',
            feesPaidPiastres: '0',
            feesDuePiastres: '0',
            expensesDuePiastres: '0',
            advanceAvailablePiastres: '0',
          },
          expectedIdentities: [{ keyId: kOldestId }],
          expectedHearing: {
            hearingId: oldMeta.hearingId,
            expectedDate: '2026-10-30',
          },
          expectedReleaseIdentity: {
            appReleaseVersion: relId.appReleaseVersion,
            gitRevision: relId.gitRevision,
            nextBuildId: relId.nextBuildId ?? null,
            buildArtifactSha256: relId.buildArtifactSha256 ?? null,
          },
          workerBlockedVerified: {
            reminderClaimed: f05Rem.claimedCount,
            reminderDelivered: f05Rem.deliveredCount,
            exportClaimed: f05Exp.claimedCount,
            cleanupDeleted:
              f05ExpClean.deletedFilesCount +
              f05ImpClean.deletedFilesCount +
              f05UpClean.deletedQuarantineCount +
              f05DocClean.deletedKeys.length,
            backupBlockedRestoreMode: true,
            retentionBlockedRestoreMode: true,
          },
        });
      } finally {
        await oldestApp?.stop().catch(() => {});
      }

      // Stage 2 certification against restored oldest snapshot (confirm STARTED -> VERIFIED)
      expect((await rstPrisma.restoreVerificationRecord.findUnique({ where: { drillId: f05DrillId } }))?.status).toBe('STARTED');
      const certOldest = await certifyRestoredEnvironment({
        targetDbUrl: oldDstUrl,
        drillId: f05DrillId,
        incidentAt: rstOld.snapshotConsistentAt,
        hostReadyAt: rstOld.snapshotConsistentAt,
        recoveryCompletedAt: new Date().toISOString(),
        observedVerification: observedOldest,
      });
      expect(certOldest.status).toBe('VERIFIED');
      expect((await rstPrisma.restoreVerificationRecord.findUnique({ where: { drillId: f05DrillId } }))?.status).toBe('VERIFIED');
      expect(fs.readFileSync(f05MarkerPath).equals(f05MarkerBytes)).toBe(true);
      console.info(
        'F05_OLDEST_SURVIVOR_PROOF',
        JSON.stringify({
          expectedOldestRetainedId,
          actualOldestSurvivingId,
          restoredSnapshotId: rstOld.resticSnapshotId,
          oldestTimestamp: survivingScoped[0]!.time,
          oldestBundleBackupId: oldBundle.backupId,
          stage2Verified: true,
        })
      );
    } finally {
      await rstPrisma?.$disconnect().catch(() => {});
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 360_000);

  it('F07: skips live slow runs via advisory lock + updated_at, reconciles interrupted run idempotently, fences stale owner from overwriting RECONCILED or marker, and allows clean retry', async () => {
    const f07Dir = path.join(workRoot, 'f07');
    fs.mkdirSync(f07Dir, { recursive: true });
    const f07Repo = path.join(f07Dir, 'repo');
    const f07Marker = path.join(f07Dir, 'backup-status.json');
    const priorHealthyAt = '2026-12-21T09:00:00.000Z';
    fs.writeFileSync(
      f07Marker,
      JSON.stringify({
        schemaVersion: 1,
        lastAttemptStatus: 'SUCCESS',
        lastAttemptAt: priorHealthyAt,
        lastHealthyBackupAt: priorHealthyAt,
        backupId: 'bkp-f07-prior',
        repository: 'local',
      }),
      'utf8'
    );

    // 1. Live slow backup paused in duringUpload AND duringVerify with aged started_at + updated_at -> MUST be skipped
    const f07Rel = getTestReleaseIdentity();
    const liveSlowId = `bkp-f07-live-${Date.now()}`;
    let skippedDuringUpload = false;
    let skippedDuringVerify = false;
    const liveSlowRes = await runCoordinatedBackup({
      backupId: liveSlowId,
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo: f07Repo,
      resticPassword,
      markerPath: f07Marker,
      appReleaseVersion: f07Rel.appReleaseVersion,
      gitRevision: f07Rel.gitRevision,
      nextBuildId: f07Rel.nextBuildId,
      buildArtifactSha256: f07Rel.buildArtifactSha256,
      heartbeatIntervalMs: 60_000,
      verifyReadData: true,
      onStage: async (stage: string) => {
        if (stage === 'duringUpload' || stage === 'duringVerify') {
          await srcPrisma.$executeRaw`
            UPDATE "backup_run"
            SET "started_at" = NOW() - INTERVAL '30 minutes',
                "updated_at" = NOW() - INTERVAL '30 minutes'
            WHERE "backup_id" = ${liveSlowId}
          `;
          const rec = await reconcileBackupRuns({ databaseUrl: srcDbUrl, staleAfterMs: 15 * 60_000 });
          expect(rec.skippedLiveBackupIds).toContain(liveSlowId);
          expect(rec.reconciledBackupIds).not.toContain(liveSlowId);
          expect(await srcPrisma.backupFilePin.count({ where: { backupId: liveSlowId, releasedAt: null } })).toBe(2);
          if (stage === 'duringUpload') skippedDuringUpload = true;
          if (stage === 'duringVerify') skippedDuringVerify = true;
        }
      },
    });
    expect(liveSlowRes.ok).toBe(true);
    expect(skippedDuringUpload).toBe(true);
    expect(skippedDuringVerify).toBe(true);
    const liveHealthyAt = JSON.parse(fs.readFileSync(f07Marker, 'utf8')).lastHealthyBackupAt;

    // 2. Interrupted backup (no advisory lock held) reconciled ONCE; repeat call is idempotent no-op
    const deadId = `bkp-f07-dead-${Date.now()}`;
    const aged = new Date(Date.now() - 30 * 60_000);
    await srcPrisma.backupRun.create({
      data: {
        backupId: deadId,
        status: 'UPLOADING',
        ownerToken: 'tok-dead-orig',
        startedAt: aged,
        repositoryTarget: 'LOCAL',
      },
    });
    await srcPrisma.$executeRaw`UPDATE "backup_run" SET "updated_at" = ${aged} WHERE "backup_id" = ${deadId}`;
    await srcPrisma.backupFilePin.create({
      data: { backupId: deadId, documentVersionId: ver1Id, pinnedAt: aged },
    });
    const recOnce = await reconcileBackupRuns({ databaseUrl: srcDbUrl, staleAfterMs: 15 * 60_000 });
    expect(recOnce.reconciledBackupIds).toContain(deadId);
    expect(await srcPrisma.backupFilePin.count({ where: { backupId: deadId, releasedAt: null } })).toBe(0);
    const recTwice = await reconcileBackupRuns({ databaseUrl: srcDbUrl, staleAfterMs: 15 * 60_000 });
    expect(recTwice.reconciledBackupIds).toEqual([]);

    // 3. Stale owner paused at beforeComplete whose row is fenced (RECONCILED + rotated owner_token) -> cannot overwrite or publish marker
    const staleOwnerId = `bkp-f07-stale-${Date.now()}`;
    await expect(
      runCoordinatedBackup({
        backupId: staleOwnerId,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo: f07Repo,
        resticPassword,
        markerPath: f07Marker,
        appReleaseVersion: f07Rel.appReleaseVersion,
        gitRevision: f07Rel.gitRevision,
        nextBuildId: f07Rel.nextBuildId,
        buildArtifactSha256: f07Rel.buildArtifactSha256,
        verifyReadData: true,
        onStage: async (stage: string) => {
          if (stage === 'beforeComplete') {
            await srcPrisma.backupRun.update({
              where: { backupId: staleOwnerId },
              data: {
                status: 'RECONCILED',
                ownerToken: `reconciled:${crypto.randomBytes(8).toString('hex')}`,
                reconciledAt: new Date(),
                reconciliationNote: 'SIMULATED_FENCE_FOR_STALE_OWNER_TEST',
              },
            });
          }
        },
      })
    ).rejects.toThrow(/BACKUP_OWNERSHIP_LOST/);

    const staleRow = await srcPrisma.backupRun.findUnique({ where: { backupId: staleOwnerId } });
    expect(staleRow?.status).toBe('RECONCILED');
    const markerAfterStale = JSON.parse(fs.readFileSync(f07Marker, 'utf8'));
    expect(markerAfterStale.lastHealthyBackupAt).toBe(liveHealthyAt);
    expect(markerAfterStale.backupId).toBe(liveSlowId);

    // 4. Clean retry backup succeeds afterward
    const retryRes = await runCoordinatedBackup({
      databaseUrl: srcDbUrl,
      storageRoot: srcStorageRoot,
      resticRepo: f07Repo,
      resticPassword,
      markerPath: f07Marker,
      appReleaseVersion: f07Rel.appReleaseVersion,
      gitRevision: f07Rel.gitRevision,
      nextBuildId: f07Rel.nextBuildId,
      buildArtifactSha256: f07Rel.buildArtifactSha256,
      verifyReadData: true,
    });
    expect(retryRes.ok).toBe(true);
  }, 240_000);

  it('F08: posts redacted VERIFIED & FAILED drill reports to a separate monitored target, enforces auth/idempotency/conflict/ordering after restored DB teardown', async () => {
    const monDbName = `lawoffice_t19_mon_${process.pid}_${Date.now()}`;
    createdExtraDbNames.push(monDbName);
    const monDbUrl = await createEmptySiblingDb(baseTestDbUrl, monDbName);
    runPrismaMigrateDeploy(monDbUrl);
    const monDir = path.join(workRoot, 'f08-mon');
    const monStorage = path.join(monDir, 'storage');
    const monOps = path.join(monDir, 'ops');
    fs.mkdirSync(monStorage, { recursive: true });
    fs.mkdirSync(monOps, { recursive: true });
    const monMarkerPath = path.join(monOps, 'backup-status.json');
    const monMarkerBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        lastAttemptStatus: 'SUCCESS',
        lastAttemptAt: '2026-12-21T10:00:00.000Z',
        lastHealthyBackupAt: '2026-12-21T10:00:00.000Z',
        backupId: 'bkp-mon-orig',
        repository: 'r2',
      }),
      'utf8'
    );
    fs.writeFileSync(monMarkerPath, monMarkerBytes);

    const monEmail = `mon.owner.${Date.now()}@synth.local`;
    const monPass = `MonOwner!${crypto.randomBytes(6).toString('hex')}`;
    const monTotp = base32.encode(crypto.randomBytes(20)).replace(/=+$/, '');
    const monSecret = crypto.randomBytes(32).toString('hex');
    const reportToken = crypto.randomBytes(24).toString('hex');
    const monPrisma = makePrisma(monDbUrl);
    let monApp: Awaited<ReturnType<typeof startIsolatedAppServer>> | null = null;
    try {
      const uid = crypto.randomUUID();
      await monPrisma.user.create({
        data: { id: uid, name: 'مالك المراقبة', email: monEmail, emailVerified: true, role: 'OWNER', twoFactorEnabled: true, credentialVersion: 1 },
      });
      await monPrisma.account.create({
        data: { id: crypto.randomUUID(), userId: uid, providerId: 'credential', accountId: uid, password: await hashPassword(monPass) },
      });
      await monPrisma.twoFactor.create({
        data: {
          id: crypto.randomUUID(),
          userId: uid,
          secret: await symmetricEncrypt({ key: monSecret, data: 'base32:' + monTotp }),
          backupCodes: await symmetricEncrypt({ key: monSecret, data: JSON.stringify(['rc1-mon']) }),
          verified: true,
        },
      });
      await monPrisma.officeBootstrap.upsert({
        where: { id: 'singleton' },
        create: { id: 'singleton', isClosed: true, closedAt: new Date(), ownerId: uid },
        update: { isClosed: true, closedAt: new Date(), ownerId: uid },
      });

      monApp = await startIsolatedAppServer({
        databaseUrl: monDbUrl,
        storageRoot: monStorage,
        betterAuthSecret: monSecret,
        partyIdentityKeys: { [curKeyId]: curKeyHex },
        currentKeyId: curKeyId,
        partyIdempotencySecret: monSecret,
        restoreMode: false,
        opsDir: monOps,
        drillReportToken: reportToken,
      });

      const endpoint = `${monApp.baseUrl}/api/operations/restore-drills`;
      const now = new Date();
      const verifiedId = `drill-f08-v-${Date.now()}`;
      const staleId = `drill-f08-s-${Date.now()}`;
      const failId = `drill-f08-f-${Date.now()}`;

      const verifiedPayload = {
        drillId: verifiedId,
        backupId: verifiedBackupResult.backupId,
        resticSnapshotId: verifiedBackupResult.resticSnapshotId,
        status: 'VERIFIED',
        snapshotConsistentAt: new Date(now.getTime() - 120_000).toISOString(),
        incidentAt: new Date(now.getTime() - 90_000).toISOString(),
        hostReadyAt: new Date(now.getTime() - 60_000).toISOString(),
        restoreStartedAt: new Date(now.getTime() - 30_000).toISOString(),
        recoveryCompletedAt: new Date(now.getTime() - 5_000).toISOString(),
        verifiedAt: new Date(now.getTime() - 5_000).toISOString(),
        rpoGapSeconds: 30,
        rtoDurationSeconds: 55,
        scriptDurationMs: 11_491,
        scriptDurationSeconds: 12,
        totalRecoveryElapsedMs: 25_000,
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
        sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
        errorCode: null,
      };

      // Unauthorized (401) via REAL postDrillReport sender + raw fetch
      const unauthSend = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken: 'wrong-token-0123456789abcdef0123456789',
        payload: verifiedPayload,
      });
      expect(unauthSend.ok).toBe(false);
      expect(unauthSend.status).toBe(401);
      expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(verifiedPayload) })).status).toBe(401);

      // Malformed / unverified (400)
      const badSend = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken,
        payload: { ...verifiedPayload, appLoginVerified: false },
      });
      expect(badSend.ok).toBe(false);
      expect(badSend.status).toBe(400);

      // Valid VERIFIED (201) + idempotent replay (200) + conflict on scriptDurationMs (409) via REAL postDrillReport sender
      const rCreate = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken,
        payload: verifiedPayload,
      });
      expect(rCreate.ok, `postDrillReport VERIFIED failed: ${rCreate.error}`).toBe(true);
      expect(rCreate.status).toBe(201);
      expect(rCreate.idempotentReplay).toBe(false);
      expect(rCreate.displacedLatest).toBe(true);

      const rReplay = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken,
        payload: verifiedPayload,
      });
      expect(rReplay.ok).toBe(true);
      expect(rReplay.status).toBe(200);
      expect(rReplay.idempotentReplay).toBe(true);

      const rConflictMs = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken,
        payload: { ...verifiedPayload, scriptDurationMs: 11_490 },
      });
      expect(rConflictMs.ok).toBe(false);
      expect(rConflictMs.status).toBe(409);

      // Stale older drill does NOT displace newer drill via REAL postDrillReport sender
      const rStale = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken,
        payload: {
          ...verifiedPayload,
          drillId: staleId,
          snapshotConsistentAt: new Date(now.getTime() - 2 * 3600_000).toISOString(),
          incidentAt: new Date(now.getTime() - 7100_000).toISOString(),
          hostReadyAt: new Date(now.getTime() - 7000_000).toISOString(),
          restoreStartedAt: new Date(now.getTime() - 6900_000).toISOString(),
          recoveryCompletedAt: new Date(now.getTime() - 6800_000).toISOString(),
          verifiedAt: new Date(now.getTime() - 6800_000).toISOString(),
          rpoGapSeconds: 100,
          rtoDurationSeconds: 200,
          scriptDurationMs: 14_200,
          scriptDurationSeconds: 15,
          totalRecoveryElapsedMs: 100_000,
        },
      });
      expect(rStale.ok).toBe(true);
      expect(rStale.status).toBe(201);
      expect(rStale.displacedLatest).toBe(false);

      // Check GET /api/operations/status on monitored server
      const monLogin = await obtainSessionCookieViaHttp({ baseUrl: monApp.baseUrl, email: monEmail, password: monPass, totpSecret: monTotp });
      expect(monLogin.ok).toBe(true);
      const s1 = await fetch(`${monApp.baseUrl}/api/operations/status`, { headers: { Cookie: monLogin.cookieHeader } });
      expect(s1.status).toBe(200);
      const j1 = (await s1.json()) as {
        lastRestoreDrill?: {
          drillId: string;
          scriptDurationMs: number | null;
          scriptDurationSeconds: number;
          rpoGapSeconds: number;
          rtoDurationSeconds: number;
          status: string;
        };
      };
      expect(j1.lastRestoreDrill?.drillId).toBe(verifiedId);
      expect(j1.lastRestoreDrill?.status).toBe('VERIFIED');
      expect(j1.lastRestoreDrill?.scriptDurationMs).toBe(11_491);
      expect(j1.lastRestoreDrill?.scriptDurationSeconds).toBe(12);
      expect(j1.lastRestoreDrill?.rpoGapSeconds).toBe(30);
      expect(j1.lastRestoreDrill?.rtoDurationSeconds).toBe(55);

      // Pre-schema FAILED report (backupId: 'unavailable') via REAL postDrillReport sender
      const rFail = await postDrillReport({
        reportUrl: monApp.baseUrl,
        reportToken,
        payload: {
          drillId: failId,
          backupId: 'unavailable',
          resticSnapshotId: null,
          status: 'FAILED',
          restoreStartedAt: now.toISOString(),
          verifiedAt: null,
          manifestFileCount: 0,
          verifiedFileCount: 0,
          identitiesVerifiedCount: 0,
          oldSessionsRevoked: false,
          jobsBlockedVerified: false,
          appLoginVerified: false,
          recoveryCodeVerified: false,
          oldSessionRejectedVerified: false,
          pdfAndFinanceVerified: false,
          sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
          errorCode: 'PG_DUMP_FAILED',
        },
      });
      expect(rFail.ok).toBe(true);
      expect(rFail.status).toBe(201);
      const s2 = await fetch(`${monApp.baseUrl}/api/operations/status`, { headers: { Cookie: monLogin.cookieHeader } });
      const j2 = (await s2.json()) as { lastRestoreDrill?: { drillId: string; status: string; errorCode: string } };
      expect(j2.lastRestoreDrill?.drillId).toBe(failId);
      expect(j2.lastRestoreDrill?.status).toBe('FAILED');
      expect(j2.lastRestoreDrill?.errorCode).toBe('PG_DUMP_FAILED');

      // Monitored backup-status.json remains byte-for-byte unchanged
      expect(fs.readFileSync(monMarkerPath).equals(monMarkerBytes)).toBe(true);
    } finally {
      await monApp?.stop().catch(() => {});
      await monPrisma.$disconnect().catch(() => {});
    }
  }, 180_000);

  it('T19 R2-A: slow-pin concurrency (3 consecutive iterations), expired renewal refusal, and bounded gate lock timeout', async () => {
    const slowDir = path.join(workRoot, 'r2-a');
    fs.mkdirSync(slowDir, { recursive: true });
    const slowRepo = path.join(slowDir, 'repo');
    const slowMarker = path.join(slowDir, 'backup-status.json');
    const priorHealthyAt = '2026-12-22T09:00:00.000Z';
    const relId = getTestReleaseIdentity();

    fs.writeFileSync(
      slowMarker,
      JSON.stringify({
        schemaVersion: 1,
        lastAttemptStatus: 'SUCCESS',
        lastAttemptAt: priorHealthyAt,
        lastHealthyBackupAt: priorHealthyAt,
        backupId: 'bkp-r2a-prior',
        repository: 'local',
      }),
      'utf8'
    );

    // 1. renewBackupWriteGate returns false on an expired gate (never revives expired owner)
    const expBackupId = `bkp-r2a-exp-${Date.now()}`;
    const expToken = `tok-r2a-exp-${crypto.randomBytes(6).toString('hex')}`;
    const acqExp = await acquireBackupWriteGate({
      prisma: srcPrisma,
      ownerBackupId: expBackupId,
      ownerToken: expToken,
      ttlMs: 1_000,
      now: new Date(Date.now() - 60_000),
    });
    expect(acqExp.acquired).toBe(true);
    expect(
      await renewBackupWriteGate({
        prisma: srcPrisma,
        ownerBackupId: expBackupId,
        ownerToken: expToken,
        ttlMs: 60_000,
      })
    ).toBe(false);
    await releaseBackupWriteGate({ prisma: srcPrisma, ownerBackupId: expBackupId, ownerToken: expToken });

    // 2. Bounded gateLockTimeoutMs throws BACKUP_GATE_LOCK_TIMEOUT when exclusive advisory lock is held
    const lockHolder = new Client({ connectionString: srcDbUrl });
    await lockHolder.connect();
    try {
      await lockHolder.query('SELECT pg_advisory_lock($1, $2)', [BACKUP_GATE_LOCK_NS, BACKUP_GATE_LOCK_KEY]);
      await expect(
        runCoordinatedBackup({
          backupId: `bkp-r2a-lockto-${Date.now()}`,
          databaseUrl: srcDbUrl,
          storageRoot: srcStorageRoot,
          resticRepo: slowRepo,
          resticPassword,
          appReleaseVersion: relId.appReleaseVersion,
          gitRevision: relId.gitRevision,
          gateLockTimeoutMs: 400,
        })
      ).rejects.toThrow(/BACKUP_GATE_LOCK_TIMEOUT/);
    } finally {
      await lockHolder.query('SELECT pg_advisory_unlock($1, $2)', [BACKUP_GATE_LOCK_NS, BACKUP_GATE_LOCK_KEY]).catch(() => {});
      await lockHolder.end().catch(() => {});
    }

    // 3. Three consecutive slow-pin concurrency iterations with real writer race
    const unrelatedPinBackupId = `bkp-r2a-unrelated-${Date.now()}`;
    await srcPrisma.backupFilePin.create({
      data: { backupId: unrelatedPinBackupId, documentVersionId: ver1Id, pinnedAt: new Date() },
    });

    const ddlClient = new Client({ connectionString: srcDbUrl });
    await ddlClient.connect();
    try {
      for (let iter = 1; iter <= 3; iter += 1) {
        await ddlClient.query(`
          CREATE OR REPLACE FUNCTION t19_r2a_delay_pin() RETURNS trigger AS $$
          BEGIN
            IF NEW.backup_id LIKE 'bkp-r2a-slow-%' THEN
              PERFORM pg_sleep(2.2);
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await ddlClient.query(`DROP TRIGGER IF EXISTS t19_r2a_delay_pin_trg ON "backup_file_pin"`);
        await ddlClient.query(`
          CREATE TRIGGER t19_r2a_delay_pin_trg
          BEFORE INSERT ON "backup_file_pin"
          FOR EACH ROW EXECUTE FUNCTION t19_r2a_delay_pin();
        `);

        const slowBackupId = `bkp-r2a-slow-${iter}-${Date.now()}`;
        const origPartyBefore = await srcPrisma.party.findUnique({ where: { id: party1Id } });
        const origPartyName = origPartyBefore!.name;

        const pollClient = new Client({ connectionString: srcDbUrl });
        await pollClient.connect();
        let backupErr: unknown = null;
        const backupPromise = runCoordinatedBackup({
          backupId: slowBackupId,
          databaseUrl: srcDbUrl,
          storageRoot: srcStorageRoot,
          resticRepo: slowRepo,
          resticPassword,
          markerPath: slowMarker,
          appReleaseVersion: relId.appReleaseVersion,
          gitRevision: relId.gitRevision,
          gateTtlMs: 1_200,
          heartbeatIntervalMs: 180,
          verifyReadData: true,
        }).catch((err) => {
          backupErr = err;
          return null;
        });

        let writerOutcome: 'BLOCKED' | 'COMMITTED' | 'NOT_TRIGGERED' = 'NOT_TRIGGERED';
        try {
          // Deterministic barrier: wait until BOTH (a) backup_file_pin INSERT is actively sleeping
          // AND (b) system_maintenance_gate has passed expires_at while still active.
          const pollDeadline = Date.now() + 30_000;
          let barrierMet = false;
          while (Date.now() < pollDeadline) {
            const stateRes = await pollClient.query(
              `SELECT
                 EXISTS (
                   SELECT 1 FROM pg_stat_activity
                   WHERE datname = current_database()
                     AND pid <> pg_backend_pid()
                     AND state = 'active'
                     AND (wait_event = 'PgSleep' OR query ILIKE '%backup_file_pin%')
                 ) AS pin_sleeping,
                 EXISTS (
                   SELECT 1 FROM "system_maintenance_gate"
                   WHERE "id" = 'backup-write-gate'
                     AND "active" = true
                     AND "owner_backup_id" = $1
                     AND "expires_at" <= clock_timestamp()
                 ) AS gate_expired`,
              [slowBackupId]
            );
            if (stateRes.rows[0]?.pin_sleeping === true && stateRes.rows[0]?.gate_expired === true) {
              barrierMet = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          expect(barrierMet, `iteration ${iter}: deterministic slow-pin expired-gate barrier not reached`).toBe(true);

          try {
            await srcPrisma.$transaction(async (tx) => {
              await assertWritesAllowedInTx(tx, { lockWaitMs: 300 });
              await tx.party.update({
                where: { id: party1Id },
                data: { name: `${origPartyName}-race-${iter}` },
              });
            });
            writerOutcome = 'COMMITTED';
          } catch (err) {
            if (
              err instanceof MaintenanceWriteBlockedError ||
              /55P03|lock timeout|BACKUP_MAINTENANCE_ACTIVE/i.test(String(err))
            ) {
              writerOutcome = 'BLOCKED';
            } else {
              throw err;
            }
          }

          // Party row MUST NOT have been mutated prematurely during the pause
          expect((await srcPrisma.party.findUnique({ where: { id: party1Id } }))?.name).toBe(origPartyName);
        } finally {
          await pollClient.end().catch(() => {});
          await backupPromise;
        }

        expect(backupErr, `iteration ${iter} should have aborted`).toBeTruthy();
        expect(String(backupErr)).toMatch(/BACKUP_GATE_OWNERSHIP_LOST|BACKUP_GATE_EXPIRED/);
        expect(writerOutcome).toBe('BLOCKED');

        // After abort/rollback, a fresh writer commits cleanly
        const postAbortName = `${origPartyName}-post-abort-${iter}`;
        await srcPrisma.$transaction(async (tx) => {
          await assertWritesAllowedInTx(tx, { lockWaitMs: 500 });
          await tx.party.update({ where: { id: party1Id }, data: { name: postAbortName } });
        });
        expect((await srcPrisma.party.findUnique({ where: { id: party1Id } }))?.name).toBe(postAbortName);
        await srcPrisma.party.update({ where: { id: party1Id }, data: { name: origPartyName } });

        // Partial pins from aborted run rolled back; unrelated pin intact; prior healthy marker preserved
        expect(await srcPrisma.backupFilePin.count({ where: { backupId: slowBackupId } })).toBe(0);
        expect(
          await srcPrisma.backupFilePin.count({ where: { backupId: unrelatedPinBackupId, releasedAt: null } })
        ).toBe(1);
        expect((await srcPrisma.backupRun.findUnique({ where: { backupId: slowBackupId } }))?.status).toBe('FAILED');
        const m = JSON.parse(fs.readFileSync(slowMarker, 'utf8'));
        expect(m.lastHealthyBackupAt).toBe(priorHealthyAt);
        expect(m.lastAttemptStatus).toBe('FAILED');

        // Drop trigger -> immediate clean retry succeeds and measures actual gate hold duration
        await ddlClient.query(`DROP TRIGGER IF EXISTS t19_r2a_delay_pin_trg ON "backup_file_pin"`);
        const retryOk = await runCoordinatedBackup({
          backupId: `bkp-r2a-ok-${iter}-${Date.now()}`,
          databaseUrl: srcDbUrl,
          storageRoot: srcStorageRoot,
          resticRepo: slowRepo,
          resticPassword,
          markerPath: slowMarker,
          appReleaseVersion: relId.appReleaseVersion,
          gitRevision: relId.gitRevision,
          verifyReadData: true,
        });
        expect(retryOk.ok).toBe(true);
        expect(retryOk.measuredDowntimeMs).toBeGreaterThan(0);
        // Reset healthy marker for next iteration
        fs.writeFileSync(
          slowMarker,
          JSON.stringify({
            schemaVersion: 1,
            lastAttemptStatus: 'SUCCESS',
            lastAttemptAt: priorHealthyAt,
            lastHealthyBackupAt: priorHealthyAt,
            backupId: 'bkp-r2a-prior',
            repository: 'local',
          }),
          'utf8'
        );
      }
    } finally {
      await ddlClient.query(`DROP TRIGGER IF EXISTS t19_r2a_delay_pin_trg ON "backup_file_pin"`).catch(() => {});
      await ddlClient.query(`DROP FUNCTION IF EXISTS t19_r2a_delay_pin()`).catch(() => {});
      await ddlClient.end().catch(() => {});
      await srcPrisma.backupFilePin.deleteMany({ where: { backupId: unrelatedPinBackupId } }).catch(() => {});
    }
  }, 300_000);

  it('T19 R2-B: executes rendered ops/docker-compose.backup.yml restic-prune service (RESTORE_MODE block, dry-run parity, scoped live prune)', async () => {
    const dockerCheck = spawnSync('docker', ['version'], {
      env: buildIsolatedTestEnv({ forCompose: true }),
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    expect(dockerCheck.status, 'Docker must be available to verify rendered compose restic-prune').toBe(0);
    assertActiveDockerContextIsLocal();

    const bDir = path.join(workRoot, 'r2-b-compose');
    const bRepo = path.join(bDir, 'repo');
    const bData = path.join(bDir, 'data');
    const bSecrets = path.join(bDir, 'secrets');
    fs.mkdirSync(bData, { recursive: true });
    fs.mkdirSync(bSecrets, { recursive: true });
    fs.writeFileSync(path.join(bData, 'sample.txt'), 'compose-prune-test', 'utf8');
    fs.writeFileSync(path.join(bSecrets, 'restic_password.txt'), resticPassword, 'utf8');
    ensureLocalResticRepoInitialized({ repo: bRepo, password: resticPassword });

    const createDated = (timeIso: string, host: string, tags: string[]) => {
      const resticTime = timeIso.replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
      const args = ['backup', '--json', '--host', host, '--time', resticTime, ...tags.flatMap((t) => ['--tag', t])];
      const res = runRestic({
        repo: bRepo,
        password: resticPassword,
        mounts: [{ hostPath: bData, containerPath: '/src', mode: 'ro' }],
        args: [...args, '/src'],
        hostArgs: [...args, bData],
      });
      expect(res.status, `restic seed failed: ${res.stderr || res.stdout}`).toBe(0);
      for (const line of res.stdout.split(/\r?\n/)) {
        try {
          const parsed = JSON.parse(line) as { message_type?: string; snapshot_id?: string };
          if (parsed.message_type === 'summary' && parsed.snapshot_id) return parsed.snapshot_id;
        } catch {
          // ignore
        }
      }
      throw new Error('Missing snapshot_id');
    };

    // Seed default-identity (lawoffice-default-prod), custom-identity, legacy double-prefix, same-host-unrelated, unclassified
    const defaultTag = 'backup-set:lawoffice-default:prod:primary';
    const defaultScopedSnaps: ExpectedRetentionInput[] = [];
    for (let m = 0; m < 15; m++) {
      const timeIso = new Date(Date.UTC(2026, 10 - m, 15, 12, 0, 0)).toISOString();
      defaultScopedSnaps.push({
        id: createDated(timeIso, 'lawoffice-default-prod', [defaultTag]),
        time: timeIso,
      });
    }
    const expectedDef = computeExpectedRetentionSets(defaultScopedSnaps, {
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
    });
    const legacyDoubleId = createDated('2024-05-01T12:00:00.000Z', 'lawoffice-lawoffice-default-prod', [defaultTag]);
    const sameHostUnrelId = createDated('2024-06-01T12:00:00.000Z', 'lawoffice-default-prod', ['backup-set:other:prod:primary']);
    const unclassifiedId = createDated('2024-07-01T12:00:00.000Z', 'lawoffice-default-prod', ['legacy-no-set']);

    const customTag = 'backup-set:cairo:staging:daily-1';
    const customSnapshotIds: string[] = [];
    for (let m = 0; m < 14; m++) {
      customSnapshotIds.push(
        createDated(new Date(Date.UTC(2026, 10 - m, 10, 12, 0, 0)).toISOString(), 'lawoffice-cairo-staging', [customTag])
      );
    }

    const overridePath = path.join(bDir, 'override.yml');
    const normRepo = bRepo.replace(/\\/g, '/');
    const normSec = bSecrets.replace(/\\/g, '/');
    const composeProject = `t19-r2b-${process.pid}-${Date.now()}`;
    const linuxUserLine =
      process.platform === 'linux' &&
      typeof process.getuid === 'function' &&
      typeof process.getgid === 'function'
        ? [`    user: "${process.getuid()}:${process.getgid()}"`]
        : [];
    fs.writeFileSync(
      overridePath,
      [
        'services:',
        '  restic-prune:',
        ...linuxUserLine,
        '    environment:',
        '      RESTIC_REPOSITORY: /local-repo',
        '    volumes:',
        `      - "${normRepo}:/local-repo"`,
        'secrets:',
        '  restic_password:',
        `    file: "${normSec}/restic_password.txt"`,
        '',
      ].join('\n'),
      'utf8'
    );

    const verifiedBRepo = assertDisposableLocalResticRepo(bRepo, workRoot);
    const runComposePrune = (extraEnv: Record<string, string | undefined>) => {
      const envObj = buildIsolatedTestEnv({
        forCompose: true,
        extra: {
          LAWOFFICE_ENV_FILE: path.resolve(REPO_ROOT, 'ops/env/prod.env.example'),
          LAWOFFICE_SECRETS_DIR: bSecrets,
          LAWOFFICE_RUNTIME_IMAGE: 'lawoffice-dummy:test',
          LAWOFFICE_MIGRATOR_IMAGE: 'lawoffice-dummy:test',
          APP_IMAGE: 'lawoffice-dummy:test',
          WORKER_IMAGE: 'lawoffice-dummy:test',
          CLAMAV_IMAGE: 'clamav/clamav:test',
          POSTGRES_IMAGE: 'postgres:16.8-alpine',
          RESTIC_REPOSITORY: '/local-repo',
          RESTORE_MODE: 'false',
          RETENTION_DRY_RUN: 'true',
          KEEP_DAILY: '14',
          KEEP_WEEKLY: '8',
          KEEP_MONTHLY: '12',
          BACKUP_OFFICE_ID: '',
          BACKUP_ENV: '',
          BACKUP_SET_NAME: '',
          BACKUP_SET_ID: '',
          BACKUP_HOST_ID: '',
          ...extraEnv,
        },
      });
      return spawnSync(
        'docker',
        [
          'compose',
          '-p', composeProject,
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
          '-f', overridePath,
          '--profile', 'backup-prune',
          'run', '--rm', '--no-deps', 'restic-prune',
        ],
        {
          cwd: REPO_ROOT,
          env: envObj,
          encoding: 'utf8',
          timeout: 120_000,
          windowsHide: true,
        }
      );
    };

    const verifyR2BComposeMount = () => {
      const cfgRes = spawnSync(
        'docker',
        [
          'compose',
          '-p', composeProject,
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
          '-f', overridePath,
          '--profile', 'backup-prune',
          'config', '--format', 'json',
        ],
        {
          cwd: REPO_ROOT,
          env: buildIsolatedTestEnv({
            forCompose: true,
            extra: {
              LAWOFFICE_ENV_FILE: path.resolve(REPO_ROOT, 'ops/env/prod.env.example'),
              LAWOFFICE_SECRETS_DIR: bSecrets,
              LAWOFFICE_RUNTIME_IMAGE: 'lawoffice-dummy:test',
              LAWOFFICE_MIGRATOR_IMAGE: 'lawoffice-dummy:test',
              APP_IMAGE: 'lawoffice-dummy:test',
              WORKER_IMAGE: 'lawoffice-dummy:test',
              CLAMAV_IMAGE: 'clamav/clamav:test',
              POSTGRES_IMAGE: 'postgres:16.8-alpine',
              RESTIC_REPOSITORY: '/local-repo',
              RESTORE_MODE: 'false',
            },
          }),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );
      expect(cfgRes.status, `compose config failed: ${cfgRes.stderr}`).toBe(0);
      verifyComposeResticTargetMount({
        configJson: JSON.parse(cfgRes.stdout) as Record<string, unknown>,
        serviceName: 'restic-prune',
        expectedHostRepo: verifiedBRepo,
        ownedRoot: workRoot,
      });
    };

    const listIds = () => {
      const r = runRestic({ repo: bRepo, password: resticPassword, args: ['snapshots', '--json'] });
      expect(r.status).toBe(0);
      return (JSON.parse(r.stdout) as Array<{ id: string }>).map((s) => s.id).sort();
    };

    try {
      verifyR2BComposeMount();
      const beforeIds = listIds();
      const restoreTrueEnvFile = path.join(bDir, 'restore-true.env');
      fs.writeFileSync(restoreTrueEnvFile, 'RESTORE_MODE=true\n', 'utf8');

      // 1a. Conflict: prod.env.example has RESTORE_MODE=false while shell sets RESTORE_MODE=true -> RESTORE_MODE_CONFLICT
      const rmConflict = runComposePrune({ RESTORE_MODE: 'true' });
      expect(rmConflict.status).not.toBe(0);
      expect(`${rmConflict.stdout}\n${rmConflict.stderr}`).toContain('RESTORE_MODE_CONFLICT');
      expect(listIds()).toEqual(beforeIds);

      // 1b. Active (file=true, shell absent) -> RESTORE_MODE_ACTIVE and repository untouched
      const rmBlockedFileOnly = runComposePrune({
        LAWOFFICE_ENV_FILE: restoreTrueEnvFile,
        RESTORE_MODE: undefined,
      });
      expect(rmBlockedFileOnly.status).not.toBe(0);
      expect(`${rmBlockedFileOnly.stdout}\n${rmBlockedFileOnly.stderr}`).toContain('RESTORE_MODE_ACTIVE');
      expect(listIds()).toEqual(beforeIds);

      // 1c. Active (file=true, shell=true) -> RESTORE_MODE_ACTIVE and repository untouched
      const rmBlockedBoth = runComposePrune({
        LAWOFFICE_ENV_FILE: restoreTrueEnvFile,
        RESTORE_MODE: 'true',
      });
      expect(rmBlockedBoth.status).not.toBe(0);
      expect(`${rmBlockedBoth.stdout}\n${rmBlockedBoth.stderr}`).toContain('RESTORE_MODE_ACTIVE');
      expect(listIds()).toEqual(beforeIds);

      // 2. Default identity dry-run parity vs runRetentionPolicy.
      // Note: restic forget --dry-run (without --json) emits 8-char short IDs in human table output;
      // full 64-char ID parity is verified via runRetentionPolicy({ dryRun: true }) and post-prune restic snapshots --json below.
      const defPolicy = runRetentionPolicy({ resticRepo: verifiedBRepo, resticPassword, dryRun: true });
      const defComposeDry = runComposePrune({ RETENTION_DRY_RUN: 'true' });
      expect(defComposeDry.status, `default dry-run failed: ${defComposeDry.stderr}`).toBe(0);
      const defRemoveSection = defComposeDry.stdout.split(/remove\s+\d+\s+snapshots?:/i)[1] ?? '';
      expect(defRemoveSection.length, 'expected remove section in default restic forget --dry-run output').toBeGreaterThan(0);
      for (const id of defPolicy.plannedRemoveIds) {
        expect(defRemoveSection).toContain(id.slice(0, 8));
      }
      for (const untouchedId of [legacyDoubleId, sameHostUnrelId, unclassifiedId, ...customSnapshotIds]) {
        expect(defRemoveSection).not.toContain(untouchedId.slice(0, 8));
      }

      // 3. Custom identity dry-run parity vs runRetentionPolicy
      const custPolicy = runRetentionPolicy({
        resticRepo: bRepo,
        resticPassword,
        dryRun: true,
        officeId: 'cairo',
        environment: 'staging',
        setName: 'daily-1',
      });
      const custComposeDry = runComposePrune({
        RETENTION_DRY_RUN: 'true',
        BACKUP_OFFICE_ID: 'cairo',
        BACKUP_ENV: 'staging',
        BACKUP_SET_NAME: 'daily-1',
      });
      expect(custComposeDry.status, `custom dry-run failed: ${custComposeDry.stderr}`).toBe(0);
      if (custPolicy.plannedRemoveIds.length > 0) {
        const custRemoveSection = custComposeDry.stdout.split(/remove\s+\d+\s+snapshots?:/i)[1] ?? '';
        expect(custRemoveSection.length, 'expected remove section in custom restic forget --dry-run output').toBeGreaterThan(0);
        for (const id of custPolicy.plannedRemoveIds) {
          expect(custRemoveSection).toContain(id.slice(0, 8));
        }
        for (const defId of defPolicy.plannedKeepIds) {
          expect(custRemoveSection).not.toContain(defId.slice(0, 8));
        }
      } else {
        expect(custComposeDry.stdout).not.toMatch(/remove\s+\d+\s+snapshots?:/i);
        const custKeepSection = custComposeDry.stdout.split(/keep\s+\d+\s+snapshots?:/i)[1] ?? '';
        expect(custKeepSection.length, 'expected keep section in custom restic forget --dry-run output').toBeGreaterThan(0);
        for (const id of custPolicy.plannedKeepIds) {
          expect(custKeepSection).toContain(id.slice(0, 8));
        }
        for (const defId of defPolicy.plannedKeepIds) {
          expect(custKeepSection).not.toContain(defId.slice(0, 8));
        }
      }

      // 4. Live scoped prune asserts EXACT FULL 64-char survivor set equality (verify inventory & scope first)
      assertPlannedRemovalsWithinInventory({
        beforeIds,
        scopedIds: defaultScopedSnaps.map((s) => s.id),
        plannedRemoveIds: defPolicy.plannedRemoveIds,
        expectedRemoveIds: expectedDef.removeIds,
        currentIds: listIds(),
      });
      const liveCompose = runComposePrune({ RETENTION_DRY_RUN: 'false' });
      expect(liveCompose.status, `live compose prune failed: ${liveCompose.stderr}`).toBe(0);
      const afterIds = listIds();
      const expectedSurvivors = beforeIds.filter((id) => !defPolicy.plannedRemoveIds.includes(id)).sort();
      expect(afterIds).toEqual(expectedSurvivors);
      expect(afterIds).toContain(legacyDoubleId);
      expect(afterIds).toContain(sameHostUnrelId);
      expect(afterIds).toContain(unclassifiedId);
      for (const keepId of defPolicy.plannedKeepIds) {
        expect(afterIds).toContain(keepId);
      }
      for (const customId of customSnapshotIds) {
        expect(afterIds).toContain(customId);
      }
      const checkRes = runRestic({ repo: bRepo, password: resticPassword, args: ['check', '--read-data'] });
      expect(checkRes.status).toBe(0);
    } finally {
      spawnSync(
        'docker',
        [
          'compose',
          '-p', composeProject,
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
          '-f', overridePath,
          '--profile', 'backup-prune',
          'down', '--remove-orphans',
        ],
        {
          cwd: REPO_ROOT,
          env: buildIsolatedTestEnv({
            forCompose: true,
            extra: {
              LAWOFFICE_ENV_FILE: path.resolve(REPO_ROOT, 'ops/env/prod.env.example'),
              LAWOFFICE_SECRETS_DIR: bSecrets,
              LAWOFFICE_RUNTIME_IMAGE: 'lawoffice-dummy:test',
              LAWOFFICE_MIGRATOR_IMAGE: 'lawoffice-dummy:test',
              APP_IMAGE: 'lawoffice-dummy:test',
              WORKER_IMAGE: 'lawoffice-dummy:test',
              CLAMAV_IMAGE: 'clamav/clamav:test',
              POSTGRES_IMAGE: 'postgres:16.8-alpine',
            },
          }),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );
    }
  }, 240_000);

  it('T19 R2-D & E: rejects placeholder/missing release identity, blocks legacy waiver certification, detects mismatch/stale build, and keeps Stage 1 ms immutable across delayed Stage 2', async () => {
    const r2Dir = path.join(workRoot, 'r2-de');
    fs.mkdirSync(r2Dir, { recursive: true });
    const r2Repo = path.join(r2Dir, 'repo');
    const relId = getTestReleaseIdentity();

    // 1. Placeholder / missing release identity rejected before lock/DB write
    await expect(
      runCoordinatedBackup({
        backupId: `bkp-r2d-ph-${Date.now()}`,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo: r2Repo,
        resticPassword,
        appReleaseVersion: 'dev',
        gitRevision: relId.gitRevision,
      })
    ).rejects.toThrow(/INVALID_RELEASE_IDENTITY/);
    await expect(
      runCoordinatedBackup({
        backupId: `bkp-r2d-miss-${Date.now()}`,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo: r2Repo,
        resticPassword,
        appReleaseVersion: null,
        gitRevision: null,
      })
    ).rejects.toThrow(/MISSING_RELEASE_IDENTITY/);

    // 2. Build a synthetic legacy bundle (appReleaseVersion: null, gitRevision: null) from verifiedBackupResult
    const legacyBundle = path.join(r2Dir, 'legacy-bundle');
    fs.mkdirSync(legacyBundle, { recursive: true });
    const extRes = runRestic({
      repo: resticRepo,
      password: resticPassword,
      mounts: [{ hostPath: legacyBundle, containerPath: '/restore', mode: 'rw' }],
      args: ['restore', verifiedBackupResult.resticSnapshotId, '--target', '/restore'],
      hostArgs: ['restore', verifiedBackupResult.resticSnapshotId, '--target', legacyBundle],
    });
    expect(extRes.status).toBe(0);
    const actualLegacyDir = fs.existsSync(path.join(legacyBundle, 'backup-bundle', 'manifest.json'))
      ? path.join(legacyBundle, 'backup-bundle')
      : legacyBundle;
    const mPath = path.join(actualLegacyDir, 'manifest.json');
    const mObj = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    mObj.appReleaseVersion = null;
    mObj.gitRevision = null;
    delete mObj.nextBuildId;
    delete mObj.buildArtifactSha256;
    fs.writeFileSync(mPath, JSON.stringify(mObj, null, 2) + '\n', 'utf8');

    const prevRestoreMode = process.env.RESTORE_MODE;
    const legDbName = `lawoffice_t19_r2d_leg_${process.pid}_${Date.now()}`;
    const eDbName = `lawoffice_t19_r2e_delay_${process.pid}_${Date.now()}`;
    createdExtraDbNames.push(legDbName, eDbName);
    const legDbUrl = await createEmptySiblingDb(baseTestDbUrl, legDbName);
    const eDbUrl = await createEmptySiblingDb(baseTestDbUrl, eDbName);
    let ePrisma: PrismaClient | null = null;
    try {
      process.env.RESTORE_MODE = 'true';
      // Default rejects legacy snapshot
      await expect(
        runCleanRestore({
          targetDbUrl: legDbUrl,
          sourceDbUrl: srcDbUrl,
          targetStorageRoot: path.join(r2Dir, 'leg-storage-rej'),
          bundleDir: actualLegacyDir,
          escrowBundlePath: escrowPath,
          escrowPassphrase,
        })
      ).rejects.toThrow(/MISSING_RELEASE_IDENTITY/);

      // Explicit waiver permits Stage 1 ONLY, preserves null release fields + legacyReleaseMetadataWaived: true
      const legDrillId = `drill-r2d-leg-${Date.now()}`;
      const legStage1 = await runCleanRestore({
        targetDbUrl: legDbUrl,
        sourceDbUrl: srcDbUrl,
        targetStorageRoot: path.join(r2Dir, 'leg-storage-ok'),
        bundleDir: actualLegacyDir,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
        drillId: legDrillId,
        allowLegacyMissingReleaseMetadata: true,
      });
      expect(legStage1.ok).toBe(true);
      expect(legStage1.appReleaseVersion).toBeNull();
      expect(legStage1.gitRevision).toBeNull();
      expect(legStage1.legacyReleaseMetadataWaived).toBe(true);

      // Stage 2 normal certification MUST refuse legacy waived drill
      await expect(
        certifyRestoredEnvironment({
          targetDbUrl: legDbUrl,
          drillId: legDrillId,
          recoveryCompletedAt: new Date().toISOString(),
          observedVerification: {
            preBackupSessionRejected: { status: 401 },
            ownerTotpLogin: { ok: true, protectedStatus: 200, restoreModeObserved: true },
            recoveryCodeLogin: { ok: true, reuseRejectedStatus: 400 },
            identitiesVerified: { count: 2, keyIdsVerified: [oldKeyId, curKeyId] },
            hearingDateVerified: { expectedDate: '2026-10-30', observedDate: '2026-10-30' },
            multipagePdfVerified: { pageCount: 2, sha256Matched: true, historicalVersionVerified: true },
            financeStatementVerified: {
              matched: true,
              feesTotalPiastres: '1500000',
              feesPaidPiastres: '500000',
              feesDuePiastres: '1000000',
              expensesDuePiastres: '120000',
              advanceAvailablePiastres: '200000',
            },
            workerBlockedVerified: {
              reminderClaimed: 0,
              reminderDelivered: 0,
              exportClaimed: 0,
              cleanupDeleted: 0,
              backupBlockedRestoreMode: true,
              retentionBlockedRestoreMode: true,
            },
          },
        })
      ).rejects.toThrow(/LEGACY_RELEASE_METADATA_CANNOT_CERTIFY_MATCH/);

      // 3. Item E: Delayed Stage 2 preserves exact Stage 1 scriptDurationMs & scriptDurationSeconds
      const eDrillId = `drill-r2e-delay-${Date.now()}`;
      const eStage1 = await runCleanRestore({
        targetDbUrl: eDbUrl,
        sourceDbUrl: srcDbUrl,
        targetStorageRoot: path.join(r2Dir, 'e-storage'),
        resticRepo,
        resticPassword,
        snapshotId: verifiedBackupResult.resticSnapshotId,
        escrowBundlePath: escrowPath,
        escrowPassphrase,
        drillId: eDrillId,
        incidentAt: verifiedBackupResult.snapshotConsistentAt,
        hostReadyAt: verifiedBackupResult.snapshotConsistentAt,
      });
      await new Promise((r) => setTimeout(r, 1_500));
      const eCert = await certifyRestoredEnvironment({
        targetDbUrl: eDbUrl,
        drillId: eDrillId,
        recoveryCompletedAt: new Date().toISOString(),
        observedVerification: {
          preBackupSessionRejected: { status: 401 },
          ownerTotpLogin: { ok: true, protectedStatus: 200, restoreModeObserved: true },
          recoveryCodeLogin: { ok: true, reuseRejectedStatus: 400 },
          identitiesVerified: { count: 2, keyIdsVerified: [oldKeyId, curKeyId] },
          hearingDateVerified: { expectedDate: '2026-10-30', observedDate: '2026-10-30' },
          multipagePdfVerified: { pageCount: 2, sha256Matched: true, historicalVersionVerified: true },
          financeStatementVerified: {
            matched: true,
            feesTotalPiastres: '1500000',
            feesPaidPiastres: '500000',
            feesDuePiastres: '1000000',
            expensesDuePiastres: '120000',
            advanceAvailablePiastres: '200000',
          },
          releaseIdentityVerified: makeReleaseIdentityProof(relId),
          workerBlockedVerified: {
            reminderClaimed: 0,
            reminderDelivered: 0,
            exportClaimed: 0,
            cleanupDeleted: 0,
            backupBlockedRestoreMode: true,
            retentionBlockedRestoreMode: true,
          },
        },
      });
      expect(eCert.status).toBe('VERIFIED');
      expect(eCert.scriptDurationMs).toBe(eStage1.scriptDurationMs);
      expect(eCert.scriptDurationSeconds).toBe(Math.ceil(eCert.scriptDurationMs! / 1000));
      expect(eCert.totalRecoveryElapsedMs!).toBeGreaterThanOrEqual(eStage1.scriptDurationMs! + 1_400);

      ePrisma = makePrisma(eDbUrl);
      const timingRow = await ePrisma.restoreDrillStageTiming.findUnique({ where: { drillId: eDrillId } });
      const evRow = await ePrisma.restoreDrillEvidence.findUnique({ where: { drillId: eDrillId } });
      expect(timingRow?.scriptDurationMs).toBe(eStage1.scriptDurationMs);
      expect(timingRow?.scriptDurationSeconds).toBe(eStage1.scriptDurationSeconds);
      expect(evRow?.scriptDurationSeconds).toBe(eStage1.scriptDurationSeconds);

      // Mismatched release identity proof fails Stage 2
      const mismatchDrillId = `drill-r2d-mis-${Date.now()}`;
      await ePrisma.restoreVerificationRecord.create({
        data: {
          drillId: mismatchDrillId,
          backupId: verifiedBackupResult.backupId,
          status: 'STARTED',
          snapshotConsistentAt: new Date(eStage1.snapshotConsistentAt!),
          incidentAt: new Date(eStage1.snapshotConsistentAt!),
          hostReadyAt: new Date(eStage1.snapshotConsistentAt!),
          restoreStartedAt: new Date(eStage1.restoreStartedAt),
          manifestFileCount: 2,
          verifiedFileCount: 2,
          identitiesVerifiedCount: 2,
        },
      });
      await ePrisma.restoreDrillStageTiming.create({
        data: {
          drillId: mismatchDrillId,
          stage1CompletedAt: new Date(eStage1.stage1CompletedAt),
          scriptDurationMs: eStage1.scriptDurationMs,
          scriptDurationSeconds: eStage1.scriptDurationSeconds,
          manifestAppReleaseVersion: relId.appReleaseVersion,
          manifestGitRevision: relId.gitRevision,
          manifestNextBuildId: relId.nextBuildId ?? null,
          manifestBuildArtifactSha256: relId.buildArtifactSha256 ?? null,
          legacyReleaseMetadataWaived: false,
        },
      });
      await expect(
        certifyRestoredEnvironment({
          targetDbUrl: eDbUrl,
          drillId: mismatchDrillId,
          recoveryCompletedAt: new Date().toISOString(),
          observedVerification: {
            preBackupSessionRejected: { status: 401 },
            ownerTotpLogin: { ok: true, protectedStatus: 200, restoreModeObserved: true },
            recoveryCodeLogin: { ok: true, reuseRejectedStatus: 400 },
            identitiesVerified: { count: 2, keyIdsVerified: [oldKeyId, curKeyId] },
            hearingDateVerified: { expectedDate: '2026-10-30', observedDate: '2026-10-30' },
            multipagePdfVerified: { pageCount: 2, sha256Matched: true, historicalVersionVerified: true },
            financeStatementVerified: {
              matched: true,
              feesTotalPiastres: '1500000',
              feesPaidPiastres: '500000',
              feesDuePiastres: '1000000',
              expensesDuePiastres: '120000',
              advanceAvailablePiastres: '200000',
            },
            releaseIdentityVerified: {
              buildVerified: true,
              observedAppReleaseVersion: 'rel-different-build-999',
              observedGitRevision: 'abcdef1234567890abcdef1234567890abcdef12',
              observedNextBuildId: null,
              observedBuildArtifactSha256: null,
            },
            workerBlockedVerified: {
              reminderClaimed: 0,
              reminderDelivered: 0,
              exportClaimed: 0,
              cleanupDeleted: 0,
              backupBlockedRestoreMode: true,
              retentionBlockedRestoreMode: true,
            },
          },
        })
      ).rejects.toThrow(/RELEASE_IDENTITY_MISMATCH/);

      // Stale/tampered artifact test on copied synthetic .next dir
      const staleAppDir = path.join(r2Dir, 'stale-app');
      fs.mkdirSync(path.join(staleAppDir, '.next'), { recursive: true });
      fs.writeFileSync(path.join(staleAppDir, 'package.json'), JSON.stringify({ name: 'stale', version: '1.0.0' }), 'utf8');
      fs.writeFileSync(path.join(staleAppDir, '.next/BUILD_ID'), 'build-stale-1', 'utf8');
      writeBuildReleaseIdentity({
        appDir: staleAppDir,
        appReleaseVersion: relId.appReleaseVersion,
        gitRevision: relId.gitRevision,
      });
      fs.writeFileSync(path.join(staleAppDir, '.next/BUILD_ID'), 'build-stale-tampered', 'utf8');
      expect(() => readBuildReleaseIdentity(staleAppDir)).toThrow(/STALE_BUILD_ARTIFACT/);
    } finally {
      await ePrisma?.$disconnect().catch(() => {});
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 240_000);

  it('T19 R3-01: unifies RESTORE_MODE across merged Compose, guarded maintenance containers, entrypoint.sh, and Node CLIs', async () => {
    assertActiveDockerContextIsLocal();
    const r3Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r3-01-${process.pid}-${Date.now()}-`));
    createdTempDirs.push(r3Dir);
    const r3Repo = path.join(r3Dir, 'repo');
    const r3Secrets = path.join(r3Dir, 'secrets');
    const r3Stage = path.join(r3Dir, 'stage');
    const r3Storage = path.join(r3Dir, 'storage');
    const canaryBin = path.join(r3Dir, 'canary-bin');
    const canaryHits = path.join(r3Dir, 'canary-hits');
    const envDir = path.join(r3Dir, 'envs');
    fs.mkdirSync(r3Secrets, { recursive: true });
    fs.mkdirSync(r3Stage, { recursive: true });
    fs.mkdirSync(r3Storage, { recursive: true });
    fs.mkdirSync(canaryBin, { recursive: true });
    fs.mkdirSync(canaryHits, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });

    fs.writeFileSync(path.join(r3Secrets, 'restic_password.txt'), `${resticPassword}\n`, 'utf8');
    fs.writeFileSync(path.join(r3Secrets, 'postgres_password.txt'), 'synthetic-dummy-pg-pw\n', 'utf8');

    // Initialize disposable restic repo with 1 synthetic snapshot for ordinary non-restore dry-run
    ensureLocalResticRepoInitialized({ repo: r3Repo, password: resticPassword });
    const payloadDir = path.join(r3Dir, 'payload');
    fs.mkdirSync(payloadDir, { recursive: true });
    fs.writeFileSync(path.join(payloadDir, 'ok.txt'), 'r3-01-synthetic', 'utf8');
    const seedSnap = runRestic({
      repo: r3Repo,
      password: resticPassword,
      mounts: [{ hostPath: payloadDir, containerPath: '/src', mode: 'ro' }],
      args: ['backup', '/src', '--host', 'lawoffice-default-prod', '--tag', 'backup-set:lawoffice-default:prod:primary'],
      hostArgs: ['backup', payloadDir, '--host', 'lawoffice-default-prod', '--tag', 'backup-set:lawoffice-default:prod:primary'],
    });
    expect(seedSnap.status, seedSnap.stderr).toBe(0);

    // Canary executables: if ANY blocked/conflicting guard ever lets pg_dump or restic run, they write a hit marker!
    for (const binName of ['pg_dump', 'restic']) {
      const binPath = path.join(canaryBin, binName);
      fs.writeFileSync(
        binPath,
        `#!/bin/sh\nprintf 'CANARY:%s\\n' "${binName}"\nprintf '%s\\n' "${binName}" > "/canary-hits/${binName}.hit"\nexit 97\n`,
        { encoding: 'utf8', mode: 0o755 }
      );
    }

    const writeEnvFile = (name: string, content: string): string => {
      const p = path.join(envDir, name);
      fs.writeFileSync(p, content, 'utf8');
      return p;
    };
    const fTrue = writeEnvFile('true.env', 'RESTORE_MODE=true\n');
    const fFalse = writeEnvFile('false.env', 'RESTORE_MODE=false\n');
    const fAbsent = writeEnvFile('absent.env', 'SYNTHETIC_KEY=value\n');
    const fColonTrue = writeEnvFile('colon-true.env', 'RESTORE_MODE: true\n');
    const fColonEmpty = writeEnvFile('colon-empty.env', 'RESTORE_MODE:\n');
    const fColonMaybe = writeEnvFile('colon-maybe.env', 'RESTORE_MODE: maybe\n');
    const fBare = writeEnvFile('bare.env', 'RESTORE_MODE\n');
    const fBomTrue = writeEnvFile('bom-true.env', '\uFEFFRESTORE_MODE=true\n');
    const fDup = writeEnvFile('dup.env', 'RESTORE_MODE=true\nRESTORE_MODE=false\n');
    const fDupMixed = writeEnvFile('dup-mixed.env', 'RESTORE_MODE=false\nRESTORE_MODE: true\n');
    const fMalformed = writeEnvFile('malformed.env', 'RESTORE_MODE=maybe\n');
    const fDir = path.join(envDir, 'dir-as-env');
    fs.mkdirSync(fDir);

    // Dummy secret files for verifying actual app/worker exported RESTORE_MODE from entrypoint.sh
    const dummyAppSecrets = path.join(r3Dir, 'app-dummy-secrets');
    fs.mkdirSync(dummyAppSecrets, { recursive: true });
    for (const sName of [
      'database_url',
      'better_auth_secret',
      'party_identity_encryption_key',
      'party_idempotency_secret',
    ]) {
      fs.writeFileSync(path.join(dummyAppSecrets, sName), `synthetic-${sName}-value\n`, 'utf8');
    }

    const linuxUserLine =
      process.platform === 'linux' &&
      typeof process.getuid === 'function' &&
      typeof process.getgid === 'function'
        ? [`    user: "${process.getuid()}:${process.getgid()}"`]
        : [];

    const normCanaryBin = canaryBin.replace(/\\/g, '/');
    const normCanaryHits = canaryHits.replace(/\\/g, '/');
    const normRepo = r3Repo.replace(/\\/g, '/');
    const normSec = r3Secrets.replace(/\\/g, '/');
    const canaryOverride = path.join(r3Dir, 'canary-override.yml');
    const realOverride = path.join(r3Dir, 'real-override.yml');
    const standaloneComposePath = path.resolve(REPO_ROOT, 'ops/docker-compose.backup.standalone.yml');
    fs.writeFileSync(
      canaryOverride,
      [
        'services:',
        '  pg-tools:',
        `    image: ${PINNED_POSTGRES_IMAGE}`,
        ...linuxUserLine,
        '    environment:',
        '      PATH: /canary-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '    volumes:',
        `      - "${normCanaryBin}:/canary-bin:ro"`,
        `      - "${normCanaryHits}:/canary-hits:rw"`,
        '  restic-backup:',
        ...linuxUserLine,
        '    environment:',
        '      PATH: /canary-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '      RESTIC_REPOSITORY: /local-repo',
        '    volumes:',
        `      - "${normCanaryBin}:/canary-bin:ro"`,
        `      - "${normCanaryHits}:/canary-hits:rw"`,
        `      - "${normRepo}:/local-repo"`,
        '  restic-prune:',
        ...linuxUserLine,
        '    environment:',
        '      PATH: /canary-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '      RESTIC_REPOSITORY: /local-repo',
        '    volumes:',
        `      - "${normCanaryBin}:/canary-bin:ro"`,
        `      - "${normCanaryHits}:/canary-hits:rw"`,
        `      - "${normRepo}:/local-repo"`,
        'secrets:',
        '  postgres_password:',
        `    file: "${normSec}/postgres_password.txt"`,
        '  restic_password:',
        `    file: "${normSec}/restic_password.txt"`,
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      realOverride,
      [
        'services:',
        '  restic-prune:',
        ...linuxUserLine,
        '    environment:',
        '      RESTIC_REPOSITORY: /local-repo',
        '    volumes:',
        `      - "${normRepo}:/local-repo"`,
        'secrets:',
        '  restic_password:',
        `    file: "${normSec}/restic_password.txt"`,
        '',
      ].join('\n'),
      'utf8'
    );

    const composeProject = `t19-r301-${process.pid}-${Date.now()}`;
    const baseComposeEnv = (envFile: string, shellRestore: string | undefined, extra: Record<string, string | undefined> = {}) => {
      return buildIsolatedTestEnv({
        forCompose: true,
        extra: {
          LAWOFFICE_ENV_FILE: envFile,
          LAWOFFICE_SECRETS_DIR: r3Secrets,
          BACKUP_STAGE_DIR: r3Stage,
          DOCUMENTS_STORAGE_DIR: r3Storage,
          LAWOFFICE_RUNTIME_IMAGE: 'lawoffice-dummy:test',
          LAWOFFICE_MIGRATOR_IMAGE: 'lawoffice-dummy:test',
          APP_IMAGE: 'lawoffice-dummy:test',
          WORKER_IMAGE: 'lawoffice-dummy:test',
          CLAMAV_IMAGE: 'clamav/clamav:test',
          POSTGRES_IMAGE: 'postgres:16.8-alpine',
          RESTIC_REPOSITORY: '/local-repo',
          RETENTION_DRY_RUN: 'true',
          ...(shellRestore === undefined ? { RESTORE_MODE: undefined } : { RESTORE_MODE: shellRestore }),
          ...extra,
        },
      });
    };

    const matrixResults: Array<{ caseName: string; service: string; exitCode: number | null; code: string }> = [];

    try {
      // 1. Merged Compose config across all 7 matrix rows (dummy images; never prints full env values)
      const configRows: Array<[string, string, string | undefined, string]> = [
        ['file=true,shell=absent', fTrue, undefined, '__UNSET__'],
        ['file=false,shell=true', fFalse, 'true', 'true'],
        ['file=true,shell=false', fTrue, 'false', 'false'],
        ['file=true,shell=true', fTrue, 'true', 'true'],
        ['file=false,shell=absent', fFalse, undefined, '__UNSET__'],
        ['file=false,shell=false', fFalse, 'false', 'false'],
        ['file=absent,shell=true', fAbsent, 'true', 'true'],
      ];
      for (const [rowName, envFile, shellVal, expectedShellFwd] of configRows) {
        const cfgRes = spawnSync(
          'docker',
          [
            'compose', '-p', composeProject,
            '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
            '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
            '--profile', 'backup', '--profile', 'backup-prune',
            'config', '--format', 'json',
          ],
          { cwd: REPO_ROOT, env: baseComposeEnv(envFile, shellVal), encoding: 'utf8', timeout: 60_000, windowsHide: true }
        );
        expect(cfgRes.status, `compose config failed for ${rowName}: ${cfgRes.stderr}`).toBe(0);
        const cfg = JSON.parse(cfgRes.stdout) as {
          services: Record<string, { environment?: Record<string, string>; volumes?: Array<{ target: string; read_only?: boolean }> }>;
        };
        for (const svc of ['app', 'worker', 'pg-tools', 'restic-backup', 'restic-prune']) {
          const svcEnv = cfg.services[svc]?.environment ?? {};
          expect(svcEnv.LAWOFFICE_SHELL_RESTORE_MODE, `${rowName} ${svc}`).toBe(expectedShellFwd);
          expect(svcEnv.LAWOFFICE_RESTORE_MODE_FILE, `${rowName} ${svc}`).toBe('/run/lawoffice/restore-mode.env');
          const rmVol = (cfg.services[svc]?.volumes ?? []).find((v) => v.target === '/run/lawoffice/restore-mode.env');
          expect(rmVol?.read_only, `${rowName} ${svc} mount ro`).toBe(true);
          if (svc === 'pg-tools' || svc === 'restic-backup' || svc === 'restic-prune') {
            expect(svcEnv.SYNTHETIC_KEY, `${rowName} ${svc} must not copy env_file`).toBeUndefined();
            expect(svcEnv.BETTER_AUTH_SECRET, `${rowName} ${svc} must not leak app secret`).toBeUndefined();
            expect(svcEnv.PARTY_IDENTITY_ENCRYPTION_KEY, `${rowName} ${svc} must not leak enc key`).toBeUndefined();
          }
        }
      }

      // 2. Real guarded entry points for ALL 3 maintenance services with canary binaries (ZERO hits on blocked!)
      const blockedCases: Array<{
        name: string;
        envFile: string | undefined;
        shellVal: string | undefined;
        directVal: string | undefined;
        expectedCode: string;
        extraEnv?: Record<string, string | undefined>;
      }> = [
        // Core 7-row R4-01 matrix (blocked rows)
        { name: 'colon-file=true,shell=absent', envFile: fColonTrue, shellVal: undefined, directVal: undefined, expectedCode: 'RESTORE_MODE_ACTIVE' },
        { name: 'file=absent,shell=absent,direct=true', envFile: fAbsent, shellVal: undefined, directVal: 'true', expectedCode: 'RESTORE_MODE_ACTIVE' },
        { name: 'file=absent,shell=__UNSET__,direct=true', envFile: fAbsent, shellVal: '__UNSET__', directVal: 'true', expectedCode: 'RESTORE_MODE_ACTIVE' },
        { name: 'file=false,shell=absent,direct=true', envFile: fFalse, shellVal: undefined, directVal: 'true', expectedCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'file=true,shell=absent,direct=false', envFile: fTrue, shellVal: undefined, directVal: 'false', expectedCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'file=absent,shell=true,direct=false', envFile: fAbsent, shellVal: 'true', directVal: 'false', expectedCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'file=true,shell=absent', envFile: fTrue, shellVal: undefined, directVal: undefined, expectedCode: 'RESTORE_MODE_ACTIVE' },
        { name: 'file=true,shell=true', envFile: fTrue, shellVal: 'true', directVal: undefined, expectedCode: 'RESTORE_MODE_ACTIVE' },
        { name: 'file=false,shell=true', envFile: fFalse, shellVal: 'true', directVal: undefined, expectedCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'file=true,shell=false', envFile: fTrue, shellVal: 'false', directVal: undefined, expectedCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'file=absent,shell=true', envFile: fAbsent, shellVal: 'true', directVal: undefined, expectedCode: 'RESTORE_MODE_ACTIVE' },
        // Malformed / duplicate / edge cases
        { name: 'bom-file=true,shell=absent', envFile: fBomTrue, shellVal: undefined, directVal: undefined, expectedCode: 'RESTORE_MODE_ACTIVE' },
        { name: 'dup-entries', envFile: fDup, shellVal: undefined, directVal: undefined, expectedCode: 'CONTRADICTORY_RESTORE_MODE' },
        { name: 'dup-mixed-sep', envFile: fDupMixed, shellVal: undefined, directVal: undefined, expectedCode: 'CONTRADICTORY_RESTORE_MODE' },
        { name: 'malformed-file', envFile: fMalformed, shellVal: undefined, directVal: undefined, expectedCode: 'INVALID_RESTORE_MODE' },
        { name: 'colon-maybe', envFile: fColonMaybe, shellVal: undefined, directVal: undefined, expectedCode: 'INVALID_RESTORE_MODE' },
        { name: 'colon-empty', envFile: fColonEmpty, shellVal: undefined, directVal: undefined, expectedCode: 'INVALID_RESTORE_MODE' },
        { name: 'bare-key', envFile: fBare, shellVal: undefined, directVal: undefined, expectedCode: 'INVALID_RESTORE_MODE' },
        { name: 'direct-sentinel', envFile: fAbsent, shellVal: undefined, directVal: '__UNSET__', expectedCode: 'INVALID_RESTORE_MODE' },
        { name: 'dir-as-env-file', envFile: fDir, shellVal: undefined, directVal: undefined, expectedCode: 'UNREADABLE_RESTORE_MODE_FILE' },
        // Dual-file LAWOFFICE_RESTORE_MODE_HOST_FILE vs LAWOFFICE_ENV_FILE cases
        {
          name: 'dual-conflict',
          envFile: fTrue,
          shellVal: undefined,
          directVal: undefined,
          expectedCode: 'RESTORE_MODE_CONFLICT',
          extraEnv: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fFalse },
        },
        {
          name: 'dual-secondary-only-active',
          envFile: fTrue,
          shellVal: undefined,
          directVal: undefined,
          expectedCode: 'RESTORE_MODE_ACTIVE',
          extraEnv: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fAbsent },
        },
        {
          name: 'host-only-active',
          envFile: undefined,
          shellVal: undefined,
          directVal: undefined,
          expectedCode: 'RESTORE_MODE_ACTIVE',
          extraEnv: { LAWOFFICE_ENV_FILE: undefined, LAWOFFICE_RESTORE_MODE_HOST_FILE: fTrue },
        },
      ];

      // Verify host-only Compose config mounts narrow host file at BOTH targets and NOT prod.env
      // Uses the committed explicit standalone overlay ops/docker-compose.backup.standalone.yml
      const hostOnlyCfgRes = spawnSync(
        'docker',
        [
          'compose', '-p', composeProject,
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
          '-f', standaloneComposePath,
          '--profile', 'backup', '--profile', 'backup-prune',
          'config', '--format', 'json',
        ],
        {
          cwd: REPO_ROOT,
          env: baseComposeEnv(fFalse, undefined, { LAWOFFICE_ENV_FILE: undefined, LAWOFFICE_RESTORE_MODE_HOST_FILE: fTrue }),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );
      expect(hostOnlyCfgRes.status, `host-only compose config failed: ${hostOnlyCfgRes.stderr}`).toBe(0);
      const hostOnlyCfg = JSON.parse(hostOnlyCfgRes.stdout) as {
        services: Record<string, { volumes?: Array<{ source?: string; target?: string; read_only?: boolean }> }>;
      };
      const normForCmp = (p: string) => {
        const n = p.replace(/\\/g, '/');
        return process.platform === 'win32' ? n.toLowerCase() : n;
      };
      const normHostTrue = normForCmp(fs.realpathSync(fTrue));
      for (const svc of ['pg-tools', 'restic-backup', 'restic-prune']) {
        const vols = hostOnlyCfg.services[svc]?.volumes ?? [];
        for (const tgt of ['/run/lawoffice/restore-mode.env', '/run/lawoffice/env-restore-mode.env']) {
          const m = vols.find((v) => v.target === tgt);
          expect(m?.read_only, `host-only ${svc} ${tgt} ro`).toBe(true);
          const normSrc = normForCmp(m?.source ?? '');
          expect(normSrc, `host-only ${svc} ${tgt} source`).toBe(normHostTrue);
          expect(normSrc).not.toContain('prod.env');
        }
      }

      for (const svc of ['pg-tools', 'restic-backup', 'restic-prune'] as const) {
        const profile = svc === 'restic-prune' ? 'backup-prune' : 'backup';
        for (const tc of blockedCases) {
          for (const f of fs.readdirSync(canaryHits)) fs.unlinkSync(path.join(canaryHits, f));
          const isHostOnly = tc.name === 'host-only-active';
          const composeFiles = isHostOnly
            ? [
                '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
                '-f', standaloneComposePath,
                '-f', canaryOverride,
              ]
            : [
                '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
                '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
                '-f', canaryOverride,
              ];
          const runArgs = [
            'compose', '-p', composeProject,
            ...composeFiles,
            '--profile', profile,
            'run', '--rm', '--no-deps',
          ];
          if (tc.directVal !== undefined) {
            runArgs.push('-e', `RESTORE_MODE=${tc.directVal}`);
          }
          runArgs.push(svc);
          const r = spawnSync('docker', runArgs, {
            cwd: REPO_ROOT,
            env: baseComposeEnv(tc.envFile ?? fAbsent, tc.shellVal, tc.extraEnv),
            encoding: 'utf8',
            timeout: 60_000,
            windowsHide: true,
          });
          expect(r.status, `${svc} ${tc.name} must exit non-zero`).not.toBe(0);
          expect(`${r.stdout}\n${r.stderr}`, `${svc} ${tc.name}`).toContain(tc.expectedCode);
          expect(fs.readdirSync(canaryHits), `${svc} ${tc.name} canary must not execute`).toEqual([]);
          matrixResults.push({ caseName: tc.name, service: svc, exitCode: r.status, code: tc.expectedCode });
        }
      }

      // 2b. Positive canary controls: allowed non-restore runs MUST reach canary (exit 97 + hit marker!)
      let canaryControlHits = 0;
      for (const [svc, caseName, envFile, shellVal, directVal, extraEnv] of [
        ['pg-tools', 'control-file=false,shell=absent', fFalse, undefined, undefined, undefined],
        ['restic-backup', 'control-file=false,shell=absent', fFalse, undefined, undefined, undefined],
        ['restic-prune', 'control-file=false,shell=absent', fFalse, undefined, undefined, undefined],
        ['restic-prune', 'control-file=false,shell=false', fFalse, 'false', 'false', undefined],
        ['restic-prune', 'host-only-control', fFalse, undefined, undefined, { LAWOFFICE_ENV_FILE: undefined, LAWOFFICE_RESTORE_MODE_HOST_FILE: fFalse }],
      ] as const) {
        const profile = svc === 'restic-prune' ? 'backup-prune' : 'backup';
        for (const f of fs.readdirSync(canaryHits)) fs.unlinkSync(path.join(canaryHits, f));
        const isHostOnly = caseName === 'host-only-control';
        const composeFiles = isHostOnly
          ? [
              '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
              '-f', standaloneComposePath,
              '-f', canaryOverride,
            ]
          : [
              '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
              '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
              '-f', canaryOverride,
            ];
        const runArgs = [
          'compose', '-p', composeProject,
          ...composeFiles,
          '--profile', profile,
          'run', '--rm', '--no-deps',
        ];
        if (directVal !== undefined) runArgs.push('-e', `RESTORE_MODE=${directVal}`);
        runArgs.push(svc);
        const cr = spawnSync('docker', runArgs, {
          cwd: REPO_ROOT,
          env: baseComposeEnv(envFile, shellVal, extraEnv),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        });
        expect(cr.status, `canary control ${svc} ${caseName}: ${cr.stderr}`).toBe(97);
        const hits = fs.readdirSync(canaryHits);
        expect(hits.length, `canary control ${svc} ${caseName} must hit`).toBe(1);
        canaryControlHits += 1;
      }

      // 3. Ordinary non-restore runs on real restic-prune against disposable repo
      for (const [caseName, shellVal] of [
        ['file=false,shell=absent', undefined],
        ['file=false,shell=false', 'false'],
      ] as const) {
        const okRes = spawnSync(
          'docker',
          [
            'compose', '-p', composeProject,
            '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
            '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
            '-f', realOverride,
            '--profile', 'backup-prune',
            'run', '--rm', '--no-deps', 'restic-prune',
          ],
          { cwd: REPO_ROOT, env: baseComposeEnv(fFalse, shellVal), encoding: 'utf8', timeout: 60_000, windowsHide: true }
        );
        expect(okRes.status, `normal restic-prune ${caseName}: ${okRes.stderr}`).toBe(0);
        matrixResults.push({ caseName, service: 'restic-prune', exitCode: 0, code: 'OK_DRY_RUN' });
      }

      // 4. ops/docker/entrypoint.sh for app and worker roles (with restore-mode-guard.sh mounted)
      const entrypointPath = path.resolve(REPO_ROOT, 'ops/docker/entrypoint.sh').replace(/\\/g, '/');
      const guardPath = path.resolve(REPO_ROOT, 'ops/docker/restore-mode-guard.sh').replace(/\\/g, '/');
      for (const role of ['app', 'worker'] as const) {
        for (const [caseName, envFile, shellVal, directVal, expectedMsg] of [
          ['file=false,shell=true', fFalse, 'true', undefined, 'RESTORE_MODE_CONFLICT'],
          ['file=true,shell=false', fTrue, 'false', undefined, 'RESTORE_MODE_CONFLICT'],
          ['file=true,direct=false', fTrue, '__UNSET__', 'false', 'RESTORE_MODE_CONFLICT'],
          ['file=false,direct=true', fFalse, '__UNSET__', 'true', 'RESTORE_MODE_CONFLICT'],
          ['dup-entries', fDup, '__UNSET__', undefined, 'CONTRADICTORY_RESTORE_MODE'],
          ['dup-mixed-sep', fDupMixed, '__UNSET__', undefined, 'CONTRADICTORY_RESTORE_MODE'],
          ['malformed-file', fMalformed, '__UNSET__', undefined, 'INVALID_RESTORE_MODE'],
          ['colon-empty', fColonEmpty, '__UNSET__', undefined, 'INVALID_RESTORE_MODE'],
          ['bare-key', fBare, '__UNSET__', undefined, 'INVALID_RESTORE_MODE'],
          ['direct-sentinel', fAbsent, '__UNSET__', '__UNSET__', 'INVALID_RESTORE_MODE'],
          ['dir-as-env-file', fDir, '__UNSET__', undefined, 'UNREADABLE_RESTORE_MODE_FILE'],
          // Valid cases reach require_secret AFTER resolve_lawoffice_restore_mode() passes
          ['file=true,shell=absent', fTrue, '__UNSET__', undefined, "Required secret 'database_url' is missing"],
          ['colon-file=true,shell=absent', fColonTrue, '__UNSET__', undefined, "Required secret 'database_url' is missing"],
          ['bom-file=true,shell=absent', fBomTrue, '__UNSET__', undefined, "Required secret 'database_url' is missing"],
        ] as const) {
          const dockerArgs = [
            'run', '--rm',
            '-v', `${entrypointPath}:/entrypoint.sh:ro`,
            '-v', `${guardPath}:/restore-mode-guard.sh:ro`,
            '-v', `${envFile.replace(/\\/g, '/')}:/run/lawoffice/restore-mode.env:ro`,
            '-e', `LAWOFFICE_SERVICE_ROLE=${role}`,
            '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
            '-e', `LAWOFFICE_SHELL_RESTORE_MODE=${shellVal}`,
          ];
          if (directVal !== undefined) dockerArgs.push('-e', `RESTORE_MODE=${directVal}`);
          dockerArgs.push('--entrypoint', 'sh', PINNED_POSTGRES_IMAGE, '/entrypoint.sh');
          const er = spawnSync('docker', dockerArgs, {
            env: buildIsolatedTestEnv({ forCompose: true }),
            encoding: 'utf8',
            timeout: 60_000,
            windowsHide: true,
          });
          expect(er.status, `entrypoint ${role} ${caseName}`).not.toBe(0);
          expect(`${er.stdout}\n${er.stderr}`, `entrypoint ${role} ${caseName}`).toContain(expectedMsg);
        }

        // Verify actual exported RESTORE_MODE for app/worker with synthetic dummy secrets mounted
        for (const [caseName, envFile, shellVal, directVal, expectedEffective] of [
          ['effective-colon-true', fColonTrue, '__UNSET__', undefined, 'EFFECTIVE=true'],
          ['effective-direct-true', fAbsent, '__UNSET__', 'true', 'EFFECTIVE=true'],
          ['effective-eq-false', fFalse, '__UNSET__', undefined, 'EFFECTIVE=false'],
        ] as const) {
          const dockerArgs = [
            'run', '--rm',
            '-v', `${entrypointPath}:/entrypoint.sh:ro`,
            '-v', `${guardPath}:/restore-mode-guard.sh:ro`,
            '-v', `${envFile.replace(/\\/g, '/')}:/run/lawoffice/restore-mode.env:ro`,
            '-v', `${dummyAppSecrets.replace(/\\/g, '/')}:/run/secrets:ro`,
            '-e', `LAWOFFICE_SERVICE_ROLE=${role}`,
            '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
            '-e', `LAWOFFICE_SHELL_RESTORE_MODE=${shellVal}`,
          ];
          if (directVal !== undefined) dockerArgs.push('-e', `RESTORE_MODE=${directVal}`);
          dockerArgs.push(
            '--entrypoint', 'sh',
            PINNED_POSTGRES_IMAGE,
            '/entrypoint.sh',
            'sh', '-c', 'printf "EFFECTIVE=%s\\n" "$RESTORE_MODE"'
          );
          const effRes = spawnSync('docker', dockerArgs, {
            env: buildIsolatedTestEnv({ forCompose: true }),
            encoding: 'utf8',
            timeout: 60_000,
            windowsHide: true,
          });
          expect(effRes.status, `entrypoint effective ${role} ${caseName}: ${effRes.stderr}`).toBe(0);
          expect(effRes.stdout, `entrypoint effective ${role} ${caseName}`).toContain(expectedEffective);
        }
      }

      // 5. Real Node CLI subprocesses (run-backup.mjs, run-retention.mjs, run-restore.mjs)
      for (const [scriptRel, extraArgs, envFile, shellVal, directVal, expectedMsg] of [
        ['ops/scripts/run-backup.mjs', [], fTrue, undefined, undefined, 'RESTORE_MODE_ACTIVE'],
        ['ops/scripts/run-backup.mjs', [], fColonTrue, undefined, undefined, 'RESTORE_MODE_ACTIVE'],
        ['ops/scripts/run-backup.mjs', [], fFalse, 'true', undefined, 'RESTORE_MODE_CONFLICT'],
        ['ops/scripts/run-backup.mjs', [], fTrue, undefined, 'false', 'RESTORE_MODE_CONFLICT'],
        ['ops/scripts/run-retention.mjs', ['--dry-run=true'], fTrue, undefined, undefined, 'RESTORE_MODE_ACTIVE'],
        ['ops/scripts/run-retention.mjs', ['--dry-run=true'], fColonTrue, undefined, undefined, 'RESTORE_MODE_ACTIVE'],
        ['ops/scripts/run-retention.mjs', ['--dry-run=true'], fFalse, 'true', undefined, 'RESTORE_MODE_CONFLICT'],
        ['ops/scripts/run-retention.mjs', ['--dry-run=true'], fTrue, undefined, 'false', 'RESTORE_MODE_CONFLICT'],
        ['ops/scripts/run-restore.mjs', [], fFalse, undefined, undefined, 'RESTORE_MODE_REQUIRED'],
        ['ops/scripts/run-restore.mjs', [], fFalse, 'true', undefined, 'RESTORE_MODE_CONFLICT'],
        ['ops/scripts/run-restore.mjs', ['--target-storage-root', path.join(r3Dir, 'cli-restore-missing-db')], fColonTrue, undefined, undefined, 'INVALID_DATABASE_URL'],
      ] as const) {
        const childEnv = buildIsolatedTestEnv({
          extra: {
            LAWOFFICE_RESTORE_MODE_FILE: envFile,
            RESTORE_MODE: directVal,
            LAWOFFICE_SHELL_RESTORE_MODE: shellVal,
          },
        });
        const nr = spawnSync(process.execPath, [path.resolve(REPO_ROOT, scriptRel), ...extraArgs], {
          cwd: REPO_ROOT,
          env: childEnv,
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(nr.status, `CLI ${scriptRel}`).not.toBe(0);
        expect(`${nr.stdout}\n${nr.stderr}`, `CLI ${scriptRel}`).toContain(expectedMsg);
      }

      console.info(
        'R4_01_RESTORE_MODE_MATRIX_PROOF',
        JSON.stringify({
          configRowsVerified: configRows.length,
          hostOnlyMountVerified: true,
          blockedMaintenanceChecksPassed: matrixResults.filter((m) => m.code !== 'OK_DRY_RUN').length,
          blockedCanaryHitsObserved: 0,
          allowedCanaryControlsHit: canaryControlHits,
          appWorkerEffectiveModesVerified: true,
          nodeCliSubprocessesVerified: 11,
          normalNonRestorePruneDryRunPassed: true,
        })
      );
      console.info(
        'R3_01_RESTORE_MODE_MATRIX_PROOF',
        JSON.stringify({
          configRowsVerified: configRows.length,
          maintenanceChecksPassed: matrixResults.length,
          canaryHitsObserved: 0,
          appWorkerEntrypointsVerified: true,
          nodeCliSubprocessesVerified: 6,
          normalNonRestorePruneDryRunPassed: true,
        })
      );
    } finally {
      spawnSync(
        'docker',
        [
          'compose', '-p', composeProject,
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
          '-f', path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
          '-f', canaryOverride,
          '--profile', 'backup', '--profile', 'backup-prune',
          'down', '--remove-orphans',
        ],
        { cwd: REPO_ROOT, env: baseComposeEnv(fFalse, 'false'), encoding: 'utf8', timeout: 60_000, windowsHide: true }
      );
    }
  }, 480_000);

  it('T19 R3-02 / R4-02: isolates retention CLI from poisoned parent env, protects decoy repo, blocks foreign IDs, verifies dry-runs & scoped live prune', async () => {
    const r2Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r3-02-${process.pid}-${Date.now()}-`));
    createdTempDirs.push(r2Dir);
    const r2Repo = path.join(r2Dir, 'repo');
    const decoyRepo = path.join(r2Dir, 'decoy-repo');
    const r2Data = path.join(r2Dir, 'data');
    const decoyPwFile = path.join(r2Dir, 'decoy-pw.txt');
    const decoyPassword = `decoy-restic-${crypto.randomBytes(8).toString('hex')}`;
    fs.mkdirSync(r2Data, { recursive: true });
    fs.writeFileSync(path.join(r2Data, 'payload.txt'), 'r3-02-retention-synthetic', 'utf8');
    fs.writeFileSync(decoyPwFile, `${decoyPassword}\n`, 'utf8');
    ensureLocalResticRepoInitialized({ repo: r2Repo, password: resticPassword });
    ensureLocalResticRepoInitialized({ repo: decoyRepo, password: decoyPassword });
    const verifiedFixtureRepo = assertDisposableLocalResticRepo(r2Repo, r2Dir);
    const verifiedDecoyRepo = assertDisposableLocalResticRepo(decoyRepo, r2Dir);

    const defHost = 'lawoffice-default-prod';
    const defTag = 'backup-set:lawoffice-default:prod:primary';
    const createSnapIn = (targetRepo: string, targetPw: string, timeIso: string, hostname: string, tags: string[]): string => {
      const resticTime = timeIso.replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
      const baseArgs = ['backup', '--host', hostname, '--time', resticTime, ...tags.flatMap((t) => ['--tag', t]), '--json'];
      const r = runRestic({
        repo: targetRepo,
        password: targetPw,
        mounts: [{ hostPath: r2Data, containerPath: '/src', mode: 'ro' }],
        args: [...baseArgs, '/src'],
        hostArgs: [...baseArgs, r2Data],
      });
      expect(r.status, r.stderr).toBe(0);
      const summary = r.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { message_type?: string; snapshot_id?: string })
        .find((m) => m.message_type === 'summary');
      expect(summary?.snapshot_id).toMatch(/^[0-9a-f]{64}$/);
      return summary!.snapshot_id!;
    };

    // 20 daily snapshots in fixtureRepo default scope -> default 14d/8w/12m policy plans removals
    const scopedSnaps: ExpectedRetentionInput[] = [];
    for (let d = 0; d < 20; d += 1) {
      const timeIso = new Date(Date.UTC(2026, 11, 20 - d, 12, 0, 0)).toISOString();
      scopedSnaps.push({ id: createSnapIn(verifiedFixtureRepo, resticPassword, timeIso, defHost, [defTag]), time: timeIso });
    }
    const unrelatedId = createSnapIn(verifiedFixtureRepo, resticPassword, '2024-01-05T12:00:00.000Z', 'other-host', ['backup-set:other:prod:primary']);
    const unclassifiedId = createSnapIn(verifiedFixtureRepo, resticPassword, '2024-01-06T12:00:00.000Z', defHost, ['legacy-manual']);
    const legacyDoubleId = createSnapIn(verifiedFixtureRepo, resticPassword, '2024-01-07T12:00:00.000Z', 'lawoffice-lawoffice-default-prod', [defTag]);

    // Decoy repo ALSO has eligible removals (>14 daily in same default scope) to prove isolation protects it!
    for (let d = 0; d < 18; d += 1) {
      const timeIso = new Date(Date.UTC(2026, 11, 20 - d, 12, 0, 0)).toISOString();
      createSnapIn(verifiedDecoyRepo, decoyPassword, timeIso, defHost, [defTag]);
    }

    const listRepoIds = (targetRepo: string, targetPw: string) => {
      const r = runRestic({ repo: targetRepo, password: targetPw, args: ['snapshots', '--json'] });
      expect(r.status).toBe(0);
      return (JSON.parse(r.stdout) as Array<{ id: string }>).map((s) => s.id).sort();
    };
    const listAllIds = () => listRepoIds(verifiedFixtureRepo, resticPassword);
    const listDecoyIds = () => listRepoIds(verifiedDecoyRepo, decoyPassword);
    const beforeIds = listAllIds();
    const decoyBeforeIds = listDecoyIds();
    const expected = computeExpectedRetentionSets(scopedSnaps, { keepDaily: 14, keepWeekly: 8, keepMonthly: 12 });
    expect(expected.removeIds.length).toBeGreaterThanOrEqual(4);

    // Synthetic poisoned parent env attempting to hijack CLI toward decoyRepo
    const poisonedParentEnv: NodeJS.ProcessEnv = {
      ...process.env,
      RESTIC_REPOSITORY: verifiedDecoyRepo,
      RESTIC_PRUNE_REPOSITORY: verifiedDecoyRepo,
      RESTIC_PASSWORD: decoyPassword,
      RESTIC_PRUNE_PASSWORD: decoyPassword,
      RESTIC_PASSWORD_FILE: decoyPwFile,
      RESTIC_PRUNE_PASSWORD_FILE: decoyPwFile,
      BACKUP_OFFICE_ID: 'decoy-office',
      BACKUP_SET_ID: 'decoy:prod:primary',
      RETENTION_DRY_RUN: 'false',
      RESTORE_MODE: 'true',
      LAWOFFICE_SHELL_RESTORE_MODE: 'true',
      LAWOFFICE_RESTORE_MODE_FILE: path.join(r2Dir, 'nonexistent-poison.env'),
      AWS_ACCESS_KEY_ID: 'SYNTHETICDECOYKEY',
      AWS_SECRET_ACCESS_KEY: 'SYNTHETICDECOYSECRET',
      R2_ENDPOINT: 'https://decoy.invalid.example',
      DOCKER_CONTEXT: 'nonexistent-remote-context',
      DOTENV_CONFIG_PATH: path.join(r2Dir, 'nonexistent-dotenv.env'),
    };

    const makeCliEnv = (extra: Record<string, string | undefined> = {}) =>
      buildIsolatedResticCliEnv({
        baseEnv: poisonedParentEnv,
        repoPath: verifiedFixtureRepo,
        ownedRoot: r2Dir,
        password: resticPassword,
        extra,
      }).env;

    // 1. Pre-live --import interception check: verify isolated env NEVER routes to decoyRepo or decoy creds
    const preloadPath = path.join(r2Dir, 'r4-02-intercept.mjs');
    const interceptLog = path.join(r2Dir, 'r4-02-intercept.json');
    fs.writeFileSync(
      preloadPath,
      [
        "import childProcess from 'node:child_process';",
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const logFile = process.env.T19_INTERCEPT_LOG;',
        'const expectedRepo = process.env.T19_EXPECTED_REPO;',
        'const decoyRepo = process.env.T19_DECOY_REPO;',
        'const decoyPw = process.env.T19_DECOY_PW;',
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
        'const records = [];',
        'childProcess.spawnSync = (cmd, args = [], opts = {}) => {',
        '  const argv = Array.isArray(args) ? args.map(String) : [];',
        '  if (String(cmd) === "restic" && argv.length === 1 && (argv[0] === "--version" || argv[0] === "version")) {',
        '    return { status: 0, stdout: "restic 0.17.3 synthetic", stderr: "", pid: 1, output: [null, "", ""], signal: null };',
        '  }',
        '  const e = (opts && opts.env) || {};',
        '  const repo = extractRepo(cmd, argv, e);',
        '  const pw = String(e.RESTIC_PASSWORD || "");',
        '  const rec = {',
        '    isPrune: argv.includes("--prune"),',
        '    testRepo: normPath(repo) === normPath(expectedRepo),',
        '    otherRepo: normPath(repo) === normPath(decoyRepo),',
        '    otherCredential: Boolean(decoyPw && pw === decoyPw),',
        '    hasRemoteScheme: /^[a-z][a-z0-9+.-]*:/i.test(repo) && !/^[A-Za-z]:[\\\\/]/.test(repo),',
        '  };',
        '  records.push(rec);',
        '  if (logFile) fs.writeFileSync(logFile, JSON.stringify(records));',
        '  if (!rec.testRepo || rec.otherRepo || rec.otherCredential || rec.hasRemoteScheme || rec.isPrune) {',
        '    process.exit(98);',
        '  }',
        "  if (argv.includes('snapshots')) return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };",
        "  return { status: 0, stdout: '[]', stderr: '', pid: 1, output: [null, '[]', ''], signal: null };",
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
      'utf8'
    );
    const interceptRes = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        path.resolve(REPO_ROOT, 'ops/scripts/run-retention.mjs'),
        '--dry-run=true',
        '--restic-repo',
        verifiedFixtureRepo,
      ],
      {
        cwd: REPO_ROOT,
        env: makeCliEnv({
          T19_INTERCEPT_LOG: interceptLog,
          T19_EXPECTED_REPO: verifiedFixtureRepo,
          T19_DECOY_REPO: verifiedDecoyRepo,
          T19_DECOY_PW: decoyPassword,
        }),
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
      }
    );
    expect(interceptRes.status, `pre-live interception failed: ${interceptRes.stderr}`).toBe(0);
    const interceptObs = JSON.parse(fs.readFileSync(interceptLog, 'utf8')) as Array<{
      isPrune: boolean;
      testRepo: boolean;
      otherRepo: boolean;
      otherCredential: boolean;
      hasRemoteScheme: boolean;
    }>;
    expect(interceptObs.length).toBeGreaterThan(0);
    expect(
      interceptObs.every((o) => o.testRepo && !o.otherRepo && !o.otherCredential && !o.hasRemoteScheme && !o.isPrune)
    ).toBe(true);

    // 2. Negative foreign-ID pre-prune guard test: MUST abort before live prune runs
    const foreignId = 'f'.repeat(64);
    let foreignLiveCalls = 0;
    expect(() => {
      assertPlannedRemovalsWithinInventory({
        beforeIds,
        scopedIds: scopedSnaps.map((s) => s.id),
        plannedRemoveIds: [foreignId],
        expectedRemoveIds: expected.removeIds,
        currentIds: beforeIds,
      });
      foreignLiveCalls += 1;
    }).toThrow(/FOREIGN_SNAPSHOT_ID_IN_PRUNE_PLAN/);
    expect(foreignLiveCalls).toBe(0);

    const runCli = (args: string[], extraEnv: Record<string, string | undefined> = {}) =>
      spawnSync(
        process.execPath,
        [path.resolve(REPO_ROOT, 'ops/scripts/run-retention.mjs'), '--restic-repo', verifiedFixtureRepo, ...args],
        {
          cwd: REPO_ROOT,
          env: makeCliEnv(extraEnv),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );

    // 3. Real uninstrumented subprocesses for every dry-run syntax + npm script forwarding
    const dryForms: Array<{ label: string; args: string[]; env: Record<string, string> }> = [
      { label: 'bare', args: ['--dry-run'], env: {} },
      { label: 'eq-true', args: ['--dry-run=true'], env: {} },
      { label: 'space-true', args: ['--dry-run', 'true'], env: {} },
      { label: 'env-only-true', args: [], env: { RETENTION_DRY_RUN: 'true' } },
    ];
    let expectedPlannedRemoveIds: string[] = [];
    for (const df of dryForms) {
      const res = runCli(df.args, df.env);
      expect(res.status, `${df.label}: ${res.stderr}`).toBe(0);
      const out = JSON.parse(res.stdout) as { dryRun: boolean; plannedRemoveIds: string[]; removedSnapshotIds: string[] };
      expect(out.dryRun, df.label).toBe(true);
      expect(out.plannedRemoveIds.length, df.label).toBeGreaterThan(0);
      expect(out.removedSnapshotIds, df.label).toEqual([]);
      expect(listAllIds(), `${df.label} must not delete fixture snapshots`).toEqual(beforeIds);
      expect(listDecoyIds(), `${df.label} must never touch decoy repo`).toEqual(decoyBeforeIds);
      if (expectedPlannedRemoveIds.length === 0) expectedPlannedRemoveIds = out.plannedRemoveIds;
      else expect(out.plannedRemoveIds).toEqual(expectedPlannedRemoveIds);
    }
    expect([...expectedPlannedRemoveIds].sort()).toEqual(expected.removeIds);

    // Real uninstrumented npm forwarding with explicit --restic-repo
    const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const npmFallbackQuote = (arg: string) => (process.platform === 'win32' && /\s/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg);
    const npmRes = fs.existsSync(npmCliJs)
      ? spawnSync(
          process.execPath,
          [npmCliJs, 'run', 'ops:backup:retention', '--silent', '--', '--dry-run=true', '--restic-repo', verifiedFixtureRepo],
          {
            cwd: REPO_ROOT,
            env: makeCliEnv(),
            encoding: 'utf8',
            timeout: 60_000,
            windowsHide: true,
          }
        )
      : spawnSync(
          'npm',
          ['run', 'ops:backup:retention', '--silent', '--', '--dry-run=true', '--restic-repo', npmFallbackQuote(verifiedFixtureRepo)],
          {
            cwd: REPO_ROOT,
            env: makeCliEnv(),
            encoding: 'utf8',
            timeout: 60_000,
            shell: process.platform === 'win32',
            windowsHide: true,
          }
        );
    expect(npmRes.status, `npm forwarding failed: ${npmRes.stderr}`).toBe(0);
    const npmOut = JSON.parse(npmRes.stdout) as { dryRun: boolean; plannedRemoveIds: string[] };
    expect(npmOut.dryRun).toBe(true);
    expect(npmOut.plannedRemoveIds).toEqual(expectedPlannedRemoveIds);
    expect(listAllIds()).toEqual(beforeIds);
    expect(listDecoyIds()).toEqual(decoyBeforeIds);

    // 4. Pre-prune inventory & ID verification BEFORE intentional live prune on THIS disposable fixture ONLY
    assertPlannedRemovalsWithinInventory({
      beforeIds,
      scopedIds: scopedSnaps.map((s) => s.id),
      plannedRemoveIds: expectedPlannedRemoveIds,
      expectedRemoveIds: expected.removeIds,
      currentIds: listAllIds(),
    });
    const liveRes = runCli(['--dry-run=false']);
    expect(liveRes.status, liveRes.stderr).toBe(0);
    const liveOut = JSON.parse(liveRes.stdout) as {
      dryRun: boolean;
      removedSnapshotIds: string[];
      checkAfterPruneOk: boolean;
    };
    expect(liveOut.dryRun).toBe(false);
    expect(liveOut.checkAfterPruneOk).toBe(true);
    expect(liveOut.removedSnapshotIds).toEqual(expectedPlannedRemoveIds);
    const afterIds = listAllIds();
    expect(afterIds).toEqual(beforeIds.filter((id) => !expectedPlannedRemoveIds.includes(id)).sort());
    expect(afterIds).toContain(unrelatedId);
    expect(afterIds).toContain(unclassifiedId);
    expect(afterIds).toContain(legacyDoubleId);
    // Decoy repo MUST remain 100% untouched
    expect(listDecoyIds()).toEqual(decoyBeforeIds);

    // No-removal follow-up dry-run & live run
    const noOpRes = runCli(['--dry-run=true']);
    expect(noOpRes.status, noOpRes.stderr).toBe(0);
    const noOpOut = JSON.parse(noOpRes.stdout) as { plannedRemoveIds: string[]; removedSnapshotIds: string[] };
    expect(noOpOut.plannedRemoveIds).toEqual([]);
    expect(noOpOut.removedSnapshotIds).toEqual([]);
    const noOpLiveRes = runCli(['--dry-run=false']);
    expect(noOpLiveRes.status, noOpLiveRes.stderr).toBe(0);
    expect((JSON.parse(noOpLiveRes.stdout) as { removedSnapshotIds: string[] }).removedSnapshotIds).toEqual([]);
    expect(listAllIds()).toEqual(afterIds);
    expect(listDecoyIds()).toEqual(decoyBeforeIds);

    const checkRes = runRestic({ repo: verifiedFixtureRepo, password: resticPassword, args: ['check', '--read-data'] });
    expect(checkRes.status).toBe(0);

    console.info(
      'R4_02_RETENTION_ISOLATION_PROOF',
      JSON.stringify({
        poisonedParentNeutralized: true,
        preLiveInterceptionCalls: interceptObs.length,
        testRepoSelected: true,
        otherRepoSelected: false,
        otherCredentialSelected: false,
        foreignIdGuardBlocked: true,
        decoyBeforeCount: decoyBeforeIds.length,
        decoyAfterCount: decoyBeforeIds.length,
        decoyUntouched: true,
        dryRunFormsVerified: dryForms.length + 1,
        beforeCount: beforeIds.length,
        plannedRemoveCount: expectedPlannedRemoveIds.length,
        actualRemovedCount: liveOut.removedSnapshotIds.length,
        afterCount: afterIds.length,
        checkReadDataOk: true,
      })
    );
    console.info(
      'R3_02_RETENTION_DRY_RUN_PROOF',
      JSON.stringify({
        dryRunFormsVerified: dryForms.length + 1,
        beforeCount: beforeIds.length,
        plannedRemoveCount: expectedPlannedRemoveIds.length,
        actualRemovedCount: liveOut.removedSnapshotIds.length,
        afterCount: afterIds.length,
        unrelatedPreserved: true,
        unclassifiedPreserved: true,
        legacyDoublePrefixPreserved: true,
        checkReadDataOk: true,
      })
    );
  }, 180_000);

  it('T19 R3-03: authentic c6a7495 52-migration backup restores via archival inspection, blocks unverified cert, and handles every failure mode cleanly', async () => {
    const suffix = `${process.pid}_${Date.now()}`;
    const r3Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r3-03-${suffix}-`));
    createdTempDirs.push(r3Dir);

    const legacyProducer = materializeLegacyC6a7495Producer({ repoRoot: REPO_ROOT });
    const src52Name = `lawoffice_t19_r3_src52_${suffix}`;
    const dstANa = `lawoffice_t19_r3_dsta_${suffix}`;
    const dstACliName = `lawoffice_t19_r3_dstacli_${suffix}`;
    const dstBName = `lawoffice_t19_r3_dstb_${suffix}`;
    const dstNoWaiverName = `lawoffice_t19_r3_nw_${suffix}`;
    const dstNoKeyName = `lawoffice_t19_r3_nk_${suffix}`;
    const dstCorruptName = `lawoffice_t19_r3_cr_${suffix}`;
    const dst51Name = `lawoffice_t19_r3_51_${suffix}`;
    const dstModernName = `lawoffice_t19_r3_mod_${suffix}`;
    const dstHookName = `lawoffice_t19_r3_hk_${suffix}`;
    const dstCert52Name = `lawoffice_t19_r3_c52_${suffix}`;
    const dstAtomicName = `lawoffice_t19_r403_atm_${suffix}`;
    const dstAtomicCliName = `lawoffice_t19_r403_acli_${suffix}`;
    const dstPartialName = `lawoffice_t19_r403_prt_${suffix}`;
    const dstUnknownName = `lawoffice_t19_r403_unk_${suffix}`;
    const dstFreshName = `lawoffice_t19_r403_fr_${suffix}`;
    const allDbs = [
      src52Name, dstANa, dstACliName, dstBName, dstNoWaiverName, dstNoKeyName,
      dstCorruptName, dst51Name, dstModernName, dstHookName, dstCert52Name,
      dstAtomicName, dstAtomicCliName, dstPartialName, dstUnknownName, dstFreshName,
    ];
    for (const db of allDbs) createdExtraDbNames.push(db);

    const kOldId = 'k-r3-old';
    const kCurId = 'k-r3-cur';
    const kOldHex = crypto.randomBytes(32).toString('hex');
    const kCurHex = crypto.randomBytes(32).toString('hex');
    const r3ResticPw = `t19-r3-restic-${crypto.randomBytes(10).toString('hex')}`;
    const r3EscrowPw = `t19-r3-escrow-${crypto.randomBytes(10).toString('hex')}`;
    const r3Repo = path.join(r3Dir, 'repo');
    const r3SrcStorage = path.join(r3Dir, 'src-storage');
    const r3SrcReady = path.join(r3SrcStorage, 'ready');
    const r3Marker = path.join(r3Dir, 'ops', 'backup-status.json');
    const r3EscrowFull = path.join(r3Dir, 'escrow-full.json');
    const r3EscrowNoOld = path.join(r3Dir, 'escrow-missing-old.json');
    fs.mkdirSync(r3SrcReady, { recursive: true });
    fs.mkdirSync(path.dirname(r3Marker), { recursive: true });
    ensureLocalResticRepoInitialized({ repo: r3Repo, password: r3ResticPw });

    let src52Prisma: PrismaClient | null = null;
    const r303RestoreModeKeys = [
      'RESTORE_MODE',
      'LAWOFFICE_SHELL_RESTORE_MODE',
      'LAWOFFICE_RESTORE_MODE_FILE',
      'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
      'LAWOFFICE_RESTORE_MODE_HOST_FILE',
      'LAWOFFICE_ENV_FILE',
    ] as const;
    const savedR303RestoreModeEnv = Object.fromEntries(
      r303RestoreModeKeys.map((k) => [k, Object.hasOwn(process.env, k) ? process.env[k] : undefined])
    );

    const countPublicTables = async (dbUrl: string): Promise<number> => {
      const c = new Client({ connectionString: dbUrl });
      await c.connect();
      try {
        const res = await c.query(
          `SELECT COUNT(*)::int AS cnt FROM pg_tables WHERE schemaname = 'public'`
        );
        return Number(res.rows[0]?.cnt ?? 0);
      } finally {
        await c.end().catch(() => {});
      }
    };

    try {
      const src52Url = await createEmptySiblingDb(baseTestDbUrl, src52Name);
      const dstAUrl = await createEmptySiblingDb(baseTestDbUrl, dstANa);
      const dstACliUrl = await createEmptySiblingDb(baseTestDbUrl, dstACliName);
      const dstBUrl = await createEmptySiblingDb(baseTestDbUrl, dstBName);
      const dstNoWaiverUrl = await createEmptySiblingDb(baseTestDbUrl, dstNoWaiverName);
      const dstNoKeyUrl = await createEmptySiblingDb(baseTestDbUrl, dstNoKeyName);
      const dstCorruptUrl = await createEmptySiblingDb(baseTestDbUrl, dstCorruptName);
      const dst51Url = await createEmptySiblingDb(baseTestDbUrl, dst51Name);
      const dstModernUrl = await createEmptySiblingDb(baseTestDbUrl, dstModernName);
      const dstHookUrl = await createEmptySiblingDb(baseTestDbUrl, dstHookName);
      const dstCert52Url = await createEmptySiblingDb(baseTestDbUrl, dstCert52Name);
      const dstAtomicUrl = await createEmptySiblingDb(baseTestDbUrl, dstAtomicName);
      const dstAtomicCliUrl = await createEmptySiblingDb(baseTestDbUrl, dstAtomicCliName);
      const dstPartialUrl = await createEmptySiblingDb(baseTestDbUrl, dstPartialName);
      const dstUnknownUrl = await createEmptySiblingDb(baseTestDbUrl, dstUnknownName);
      const dstFreshUrl = await createEmptySiblingDb(baseTestDbUrl, dstFreshName);

      // Deploy ONLY the 52 historical c6a7495 migrations (never HEAD's 53rd migration!)
      const mig52Res = spawnSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy'], {
        cwd: legacyProducer.rootDir,
        env: buildIsolatedTestEnv({ extra: { DATABASE_URL: src52Url, NODE_ENV: 'test' } }),
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      });
      expect(mig52Res.status, `52-mig deploy failed: ${mig52Res.stderr}`).toBe(0);

      // Prove source DB is genuinely 52 migrations and lacks restore_drill_stage_timing
      const srcCheck = new Client({ connectionString: src52Url });
      await srcCheck.connect();
      try {
        const mRes = await srcCheck.query(
          `SELECT "migration_name" FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL ORDER BY "migration_name" ASC`
        );
        expect(mRes.rowCount).toBe(LEGACY_C6A7495_MIGRATION_COUNT);
        expect(mRes.rows[mRes.rows.length - 1]?.migration_name).toBe(LEGACY_C6A7495_LATEST_MIGRATION);
        const incRes = await srcCheck.query(
          `SELECT COUNT(*)::int AS cnt FROM "_prisma_migrations" WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL`
        );
        expect(incRes.rows[0]?.cnt).toBe(0);
        const tblRes = await srcCheck.query(`SELECT to_regclass('public.restore_drill_stage_timing') AS t`);
        expect(tblRes.rows[0]?.t).toBeNull();
      } finally {
        await srcCheck.end().catch(() => {});
      }

      // Seed synthetic data on the 52-migration source DB
      src52Prisma = makePrisma(src52Url);
      const uId = crypto.randomUUID();
      const p1Id = crypto.randomUUID();
      const p2Id = crypto.randomUUID();
      const pPreSentinelId = crypto.randomUUID();
      const pPostSentinelId = crypto.randomUUID();
      const mId = crypto.randomUUID();
      const mpLocalId = crypto.randomUUID();
      const cId = crypto.randomUUID();
      const prId = crypto.randomUUID();
      const hId = crypto.randomUUID();
      const dId = crypto.randomUUID();
      const v1Id = crypto.randomUUID();
      const v2Id = crypto.randomUUID();
      const jId = crypto.randomUUID();
      const remId = crypto.randomUUID();
      const sessId = crypto.randomUUID();

      await src52Prisma.user.create({
        data: {
          id: uId,
          name: 'محامي تجربة R3-03',
          email: `owner.r303.${suffix}@synthetic.local`,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: false,
          credentialVersion: 1,
        },
      });
      await src52Prisma.party.createMany({
        data: [
          { id: p1Id, kind: 'PERSON', name: 'موكل أول R3', nameNormalized: 'موكل اول r3', createdById: uId, updatedById: uId },
          { id: p2Id, kind: 'PERSON', name: 'موكل ثان R3', nameNormalized: 'موكل ثان r3', createdById: uId, updatedById: uId },
          { id: pPreSentinelId, kind: 'PERSON', name: 'PRE_SNAPSHOT_SENTINEL_R303', nameNormalized: 'pre_snapshot_sentinel_r303', createdById: uId, updatedById: uId },
        ],
      });
      const ptOld = '28701010101011';
      const ptCur = '29602020202022';
      const encOld = encryptPartyIdentity({ plaintext: ptOld, partyId: p1Id, identificationType: 'NATIONAL_ID', keyId: kOldId, overrideKey: kOldHex });
      const encCur = encryptPartyIdentity({ plaintext: ptCur, partyId: p2Id, identificationType: 'NATIONAL_ID', keyId: kCurId, overrideKey: kCurHex });
      await src52Prisma.partyIdentity.createMany({
        data: [
          { id: crypto.randomUUID(), partyId: p1Id, identificationType: 'NATIONAL_ID', ciphertext: encOld.ciphertext, iv: encOld.iv, authTag: encOld.authTag, keyId: encOld.keyId, encryptionVersion: encOld.encryptionVersion, lastFour: encOld.lastFour, createdById: uId },
          { id: crypto.randomUUID(), partyId: p2Id, identificationType: 'NATIONAL_ID', ciphertext: encCur.ciphertext, iv: encCur.iv, authTag: encCur.authTag, keyId: encCur.keyId, encryptionVersion: encCur.encryptionVersion, lastFour: encCur.lastFour, createdById: uId },
        ],
      });
      // Legacy source schemas predate recovery columns. Return only the stable primary key.
      await src52Prisma.matter.create({
        select: { id: true },
        data: { id: mId, fileCode: `R303-${suffix.slice(-5)}`, title: 'قضية أرشيفية R3-03', kind: 'LITIGATION', status: 'ACTIVE', createdById: uId, updatedById: uId },
      });
      await src52Prisma.matterParty.create({
        data: { id: mpLocalId, matterId: mId, partyId: p1Id, role: 'CLIENT', billingEnabled: true, isPrimaryContact: true, createdById: uId, updatedById: uId },
      });
      await src52Prisma.court.create({
        data: { id: cId, name: 'محكمة الجيزة الابتدائية', nameNormalized: 'محكمه الجيزه الابتدائيه', createdById: uId, updatedById: uId },
      });
      await src52Prisma.proceeding.create({
        select: { id: true },
        data: { id: prId, matterId: mId, courtId: cId, instance: 'FIRST_INSTANCE', status: 'ACTIVE', createdById: uId, updatedById: uId },
      });
      await src52Prisma.hearing.create({
        select: { id: true },
        data: { id: hId, proceedingId: prId, hearingDate: new Date('2026-11-15T00:00:00.000Z'), status: 'SCHEDULED', createdById: uId, updatedById: uId },
      });

      const v1Bytes = buildSyntheticPdf('R3-03 Legacy v1', 2048);
      const v2Bytes = buildGenuineMultipagePdf({ title: 'R3-03 Legacy v2', page1Text: 'Legacy Page 1', page2Text: 'Legacy Page 2' });
      const v1Sha = sha256Buffer(v1Bytes);
      const v2Sha = sha256Buffer(v2Bytes);
      const v1ObjKey = `docs/${dId}/v1.pdf`;
      const v2ObjKey = `docs/${dId}/v2.pdf`;
      fs.mkdirSync(path.join(r3SrcReady, 'docs', dId), { recursive: true });
      fs.writeFileSync(path.join(r3SrcReady, v1ObjKey), v1Bytes);
      fs.writeFileSync(path.join(r3SrcReady, v2ObjKey), v2Bytes);

      // Keep the archival source free of the newer team_visibility column.
      await src52Prisma.$executeRaw`
        INSERT INTO document (id, matter_id, title, title_normalized, document_type, created_by_id, updated_by_id)
        VALUES (${dId}, ${mId}, 'مذكرة أرشيفية R3-03', 'مذكره ارشيفيه r3-03',
                'MEMORANDUM', ${uId}, ${uId})`;
      await src52Prisma.documentVersion.createMany({
        data: [
          { id: v1Id, documentId: dId, versionNumber: 1, objectKey: v1ObjKey, originalFilename: 'r3-v1.pdf', declaredMime: 'application/pdf', detectedMime: 'application/pdf', sizeBytes: v1Bytes.length, sha256: v1Sha, uploadStatus: 'READY', scanStatus: 'NOT_SCANNED_POLICY', createdById: uId },
          { id: v2Id, documentId: dId, versionNumber: 2, objectKey: v2ObjKey, originalFilename: 'r3-v2.pdf', declaredMime: 'application/pdf', detectedMime: 'application/pdf', sizeBytes: v2Bytes.length, sha256: v2Sha, uploadStatus: 'READY', scanStatus: 'NOT_SCANNED_POLICY', createdById: uId },
        ],
      });
      await src52Prisma.document.update({ where: { id: dId }, data: { currentVersionId: v2Id }, select: { id: true } });

      await src52Prisma.jobRun.create({
        data: { id: jId, jobType: 'REMINDER_DELIVERY', sourceType: 'Hearing', sourceId: hId, scheduledAt: new Date(Date.now() - 3600_000), availableAt: new Date(Date.now() - 3600_000), status: 'PENDING', deduplicationKey: `r303-${hId}`, payload: { sourceVersion: 1 } },
      });
      await src52Prisma.reminderDelivery.create({
        data: { id: remId, sourceType: 'Hearing', sourceId: hId, ruleKey: 'offset_1', scheduledAt: new Date(Date.now() - 3600_000), recipientUserId: uId, status: 'PENDING', title: 'تذكير أرشيفي', body: 'تجريبي', matterId: mId, jobRunId: jId },
      });
      await src52Prisma.session.create({
        data: { id: sessId, userId: uId, token: `r303-tok-${crypto.randomBytes(8).toString('hex')}`, expiresAt: new Date(Date.now() + 86_400_000) },
      });

      // Separate encrypted key escrow bundles (full vs missing historical key)
      writeEscrowBundleFile(
        r3EscrowFull,
        encryptKeyEscrowBundle({
          payload: {
            betterAuthSecret: crypto.randomBytes(32).toString('hex'),
            partyIdentityKeys: { [kOldId]: kOldHex, [kCurId]: kCurHex },
            currentKeyId: kCurId,
          },
          passphrase: r3EscrowPw,
        })
      );
      writeEscrowBundleFile(
        r3EscrowNoOld,
        encryptKeyEscrowBundle({
          payload: {
            betterAuthSecret: crypto.randomBytes(32).toString('hex'),
            partyIdentityKeys: { [kCurId]: kCurHex },
            currentKeyId: kCurId,
          },
          passphrase: r3EscrowPw,
        })
      );

      // Run authentic unchanged c6a7495 run-backup.mjs coordinator with ALL release env vars stripped
      const verifiedR3Repo = assertDisposableLocalResticRepo(r3Repo, r3Dir);
      const backupEnv = buildIsolatedResticCliEnv({
        repoPath: verifiedR3Repo,
        ownedRoot: r3Dir,
        password: r3ResticPw,
        extra: {
          DATABASE_URL: src52Url,
          DOCUMENTS_STORAGE_ROOT: r3SrcStorage,
          BACKUP_STATUS_MARKER_PATH: r3Marker,
          BACKUP_REPOSITORY_TARGET: 'LOCAL',
        },
      }).env;
      const bkpRun = spawnSync(process.execPath, [legacyProducer.runBackupPath], {
        cwd: legacyProducer.rootDir,
        env: backupEnv,
        encoding: 'utf8',
        timeout: 180_000,
        windowsHide: true,
      });
      expect(bkpRun.status, `c6a7495 backup failed: ${bkpRun.stderr}`).toBe(0);
      const bkpOut = JSON.parse(bkpRun.stdout) as {
        ok: boolean;
        backupId: string;
        resticSnapshotId: string;
        dumpSha256: string;
        manifestSha256: string;
        schemaMigrationCount: number;
        latestMigrationName: string;
        requiredKeyIds: string[];
      };
      expect(bkpOut.ok).toBe(true);
      expect(bkpOut.resticSnapshotId).toMatch(/^[0-9a-f]{64}$/);
      expect(bkpOut.schemaMigrationCount).toBe(LEGACY_C6A7495_MIGRATION_COUNT);
      expect(bkpOut.latestMigrationName).toBe(LEGACY_C6A7495_LATEST_MIGRATION);
      expect([...bkpOut.requiredKeyIds].sort()).toEqual([kCurId, kOldId]);

      const markerBytesBefore = fs.readFileSync(r3Marker);
      const repoCheck = runRestic({ repo: r3Repo, password: r3ResticPw, args: ['check', '--read-data'] });
      expect(repoCheck.status).toBe(0);

      // Extract a copy of the authentic c6a7495 snapshot bundle for negative manifest/tamper checks
      const extractedRoot = path.join(r3Dir, 'extracted');
      fs.mkdirSync(extractedRoot, { recursive: true });
      const extRes = runRestic({
        repo: r3Repo,
        password: r3ResticPw,
        mounts: [{ hostPath: extractedRoot, containerPath: '/dst', mode: 'rw' }],
        args: ['restore', bkpOut.resticSnapshotId, '--target', '/dst'],
        hostArgs: ['restore', bkpOut.resticSnapshotId, '--target', extractedRoot],
      });
      expect(extRes.status, extRes.stderr).toBe(0);
      const findBundleDir = (dir: string): string => {
        if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) {
            const hit = findBundleDir(path.join(dir, e.name));
            if (hit) return hit;
          }
        }
        return '';
      };
      const baseBundleDir = findBundleDir(extractedRoot);
      expect(baseBundleDir).toBeTruthy();
      const baseManifest = JSON.parse(fs.readFileSync(path.join(baseBundleDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      expect(baseManifest.appReleaseVersion ?? null).toBeNull();
      expect(baseManifest.gitRevision ?? null).toBeNull();

      // Add a post-snapshot sentinel to source DB to prove restore comes strictly from the snapshot
      await src52Prisma.party.create({
        select: { id: true },
        data: { id: pPostSentinelId, kind: 'PERSON', name: 'POST_SNAPSHOT_SENTINEL_R303', nameNormalized: 'post_snapshot_sentinel_r303', createdById: uId, updatedById: uId },
      });

      // Enable RESTORE_MODE=true cleanly for current restore calls
      for (const k of r303RestoreModeKeys) delete process.env[k];
      process.env.RESTORE_MODE = 'true';

      // NEGATIVE 1: No waiver -> MISSING_RELEASE_IDENTITY, target DB & storage stay completely empty
      const nwStorage = path.join(r3Dir, 'nw-storage');
      await expect(
        runCleanRestore({
          targetDbUrl: dstNoWaiverUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: nwStorage,
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          drillId: `drill-r303-nw-${suffix}`,
        })
      ).rejects.toThrow(/MISSING_RELEASE_IDENTITY/);
      expect(await countPublicTables(dstNoWaiverUrl)).toBe(0);
      expect(fs.existsSync(nwStorage) ? fs.readdirSync(nwStorage) : []).toEqual([]);

      // Also verify CLI without waiver
      const nwCli = spawnSync(
        process.execPath,
        [
          path.resolve(REPO_ROOT, 'ops/scripts/run-restore.mjs'),
          '--target-storage-root', nwStorage,
          '--restic-repo', r3Repo,
          '--snapshot-id', bkpOut.resticSnapshotId,
          '--escrow-bundle', r3EscrowFull,
        ],
        {
          cwd: REPO_ROOT,
          env: buildIsolatedResticCliEnv({
            repoPath: verifiedR3Repo,
            ownedRoot: r3Dir,
            password: r3ResticPw,
            extra: {
              RESTORE_MODE: 'true',
              RESTORE_DATABASE_URL: dstNoWaiverUrl,
              SOURCE_DATABASE_URL: src52Url,
              KEY_ESCROW_PASSPHRASE: r3EscrowPw,
            },
          }).env,
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );
      expect(nwCli.status).not.toBe(0);
      expect(nwCli.stderr).toContain('MISSING_RELEASE_IDENTITY');
      expect(await countPublicTables(dstNoWaiverUrl)).toBe(0);

      // POSITIVE 1A: Archival Stage 1 via runCleanRestore on Target A
      const dstAStorage = path.join(r3Dir, 'dsta-storage');
      const drillAId = `drill-r303-a-${suffix}`;
      const resA = (await runCleanRestore({
        targetDbUrl: dstAUrl,
        sourceDbUrl: src52Url,
        targetStorageRoot: dstAStorage,
        resticRepo: r3Repo,
        resticPassword: r3ResticPw,
        snapshotId: bkpOut.resticSnapshotId,
        escrowBundlePath: r3EscrowFull,
        escrowPassphrase: r3EscrowPw,
        drillId: drillAId,
        allowLegacyMissingReleaseMetadata: true,
      })) as Record<string, unknown>;
      expect(resA.ok).toBe(true);
      expect(resA.status).toBe('STARTED');
      expect(resA.recoveryMode).toBe('ARCHIVAL_LEGACY_INSPECTION');
      expect(resA.resticSnapshotId).toBe(bkpOut.resticSnapshotId);
      expect(resA.originalSchemaMigrationCount).toBe(52);
      expect(resA.originalLatestMigrationName).toBe(LEGACY_C6A7495_LATEST_MIGRATION);
      expect(resA.destinationSchemaMigrationCount).toBe(57);
      expect(resA.destinationLatestMigrationName).toBe(TEAM_MIG);
      expect(resA.destinationSchemaUpgraded).toBe(true);
      expect(resA.destinationAppliedMigrations).toEqual([
        T19_MIG_3,
        '20261227000000_add_passkey',
        '20261229000000_add_remembered_browser',
        '20261230000000_t20_reversible_entries',
        TEAM_MIG,
      ]);
      expect(resA.appReleaseVersion).toBeNull();
      expect(resA.gitRevision).toBeNull();
      expect(resA.legacyReleaseMetadataWaived).toBe(true);
      expect(resA.identitiesVerifiedCount).toBe(2);
      expect(resA.verifiedKeyIds).toEqual([kCurId, kOldId]);
      expect(resA.revokedSessionsCount).toBe(1);
      expect(resA.jobsPendingForReview).toBe(1);
      expect(resA.remindersPendingForReview).toBe(1);
      expect(resA.reconciledInheritedBackupId).toBe(bkpOut.backupId);
      expect(resA.reconciledInheritedGate).toBe(true);

      // Verify Target A DB contents, sentinels, decryption, PDF hashes, sessions, timing persistence, marker unchanged
      const dstAClient = new Client({ connectionString: dstAUrl });
      await dstAClient.connect();
      try {
        const rec = await dstAClient.query(`SELECT "status"::text AS status, "restic_snapshot_id" FROM "restore_verification_record" WHERE "drill_id" = $1`, [drillAId]);
        expect(rec.rows[0]?.status).toBe('STARTED');
        expect(rec.rows[0]?.restic_snapshot_id).toBe(bkpOut.resticSnapshotId);

        const st = await dstAClient.query(
          `SELECT "manifest_app_release_version", "manifest_git_revision", "legacy_release_metadata_waived", "script_duration_ms", "script_duration_seconds" FROM "restore_drill_stage_timing" WHERE "drill_id" = $1`,
          [drillAId]
        );
        expect(st.rows[0]?.manifest_app_release_version).toBeNull();
        expect(st.rows[0]?.manifest_git_revision).toBeNull();
        expect(st.rows[0]?.legacy_release_metadata_waived).toBe(true);
        expect(Number(st.rows[0]?.script_duration_ms)).toBeGreaterThanOrEqual(0);
        expect(Number(st.rows[0]?.script_duration_seconds)).toBe(Math.ceil(Number(st.rows[0]?.script_duration_ms) / 1000));

        const preSent = await dstAClient.query(`SELECT COUNT(*)::int AS cnt FROM "party" WHERE "id" = $1`, [pPreSentinelId]);
        const postSent = await dstAClient.query(`SELECT COUNT(*)::int AS cnt FROM "party" WHERE "id" = $1`, [pPostSentinelId]);
        expect(preSent.rows[0]?.cnt).toBe(1);
        expect(postSent.rows[0]?.cnt).toBe(0);

        const sessLeft = await dstAClient.query(`SELECT COUNT(*)::int AS cnt FROM "session"`);
        expect(sessLeft.rows[0]?.cnt).toBe(0);
        const cvRow = await dstAClient.query(`SELECT "credentialVersion" FROM "user" WHERE "id" = $1`, [uId]);
        expect(Number(cvRow.rows[0]?.credentialVersion)).toBe(2);

        const idRows = await dstAClient.query(`SELECT "partyId", "identificationType"::text AS "identificationType", "ciphertext", "iv", "authTag", "keyId", "encryptionVersion" FROM "party_identity"`);
        const decrypted = idRows.rows.map((row) =>
          decryptPartyIdentity({
            ciphertext: row.ciphertext,
            iv: row.iv,
            authTag: row.authTag,
            keyId: row.keyId,
            encryptionVersion: Number(row.encryptionVersion),
            partyId: row.partyId,
            identificationType: row.identificationType,
            overrideKeys: { [kOldId]: kOldHex, [kCurId]: kCurHex },
          })
        );
        expect(decrypted.sort()).toEqual([ptOld, ptCur].sort());
      } finally {
        await dstAClient.end().catch(() => {});
      }
      expect(sha256Buffer(fs.readFileSync(path.join(dstAStorage, 'ready', v1ObjKey)))).toBe(v1Sha);
      expect(sha256Buffer(fs.readFileSync(path.join(dstAStorage, 'ready', v2ObjKey)))).toBe(v2Sha);
      expect(fs.readFileSync(r3Marker)).toEqual(markerBytesBefore);

      // POSITIVE 1B: Archival Stage 1 via CLI subprocess with --allow-legacy-missing-release-metadata
      const dstACliStorage = path.join(r3Dir, 'dstacli-storage');
      const drillACliId = `drill-r303-cli-${suffix}`;
      const cliOk = spawnSync(
        process.execPath,
        [
          path.resolve(REPO_ROOT, 'ops/scripts/run-restore.mjs'),
          '--target-storage-root', dstACliStorage,
          '--restic-repo', r3Repo,
          '--snapshot-id', bkpOut.resticSnapshotId,
          '--escrow-bundle', r3EscrowFull,
          '--drill-id', drillACliId,
          '--allow-legacy-missing-release-metadata',
        ],
        {
          cwd: REPO_ROOT,
          env: buildIsolatedResticCliEnv({
            repoPath: verifiedR3Repo,
            ownedRoot: r3Dir,
            password: r3ResticPw,
            extra: {
              RESTORE_MODE: 'true',
              RESTORE_DATABASE_URL: dstACliUrl,
              SOURCE_DATABASE_URL: src52Url,
              KEY_ESCROW_PASSPHRASE: r3EscrowPw,
            },
          }).env,
          encoding: 'utf8',
          timeout: 120_000,
          windowsHide: true,
        }
      );
      expect(cliOk.status, `CLI archival restore failed: ${cliOk.stderr}`).toBe(0);
      const cliOut = JSON.parse(cliOk.stdout) as Record<string, unknown>;
      expect(cliOut.recoveryMode).toBe('ARCHIVAL_LEGACY_INSPECTION');
      expect(cliOut.originalSchemaMigrationCount).toBe(52);
      expect(cliOut.destinationSchemaMigrationCount).toBe(57);
      expect(cliOut.legacyReleaseMetadataWaived).toBe(true);

      // NEGATIVE 2 (Target B): Ordinary Stage 2 certification MUST refuse waived snapshot (NOT ReferenceError!)
      const dstBStorage = path.join(r3Dir, 'dstb-storage');
      const drillBId = `drill-r303-b-${suffix}`;
      await runCleanRestore({
        targetDbUrl: dstBUrl,
        sourceDbUrl: src52Url,
        targetStorageRoot: dstBStorage,
        resticRepo: r3Repo,
        resticPassword: r3ResticPw,
        snapshotId: bkpOut.resticSnapshotId,
        escrowBundlePath: r3EscrowFull,
        escrowPassphrase: r3EscrowPw,
        drillId: drillBId,
        allowLegacyMissingReleaseMetadata: true,
      });
      let certErrMsg = '';
      try {
        await certifyRestoredEnvironment({
          targetDbUrl: dstBUrl,
          drillId: drillBId,
          recoveryCompletedAt: new Date().toISOString(),
          observedVerification: {
            preBackupSessionRejected: { status: 401 },
            ownerTotpLogin: { ok: true, protectedStatus: 200, restoreModeObserved: true },
            recoveryCodeLogin: { ok: true, reuseRejectedStatus: 400 },
            identitiesVerified: { count: 2, keyIdsVerified: [kOldId, kCurId] },
            hearingDateVerified: { expectedDate: '2026-11-15', observedDate: '2026-11-15' },
            multipagePdfVerified: { pageCount: 2, sha256Matched: true, historicalVersionVerified: true },
            financeStatementVerified: {
              matched: true,
              feesTotalPiastres: '0',
              feesPaidPiastres: '0',
              feesDuePiastres: '0',
              expensesDuePiastres: '0',
              advanceAvailablePiastres: '0',
            },
            workerBlockedVerified: {
              reminderClaimed: 0,
              reminderDelivered: 0,
              exportClaimed: 0,
              cleanupDeleted: 0,
              backupBlockedRestoreMode: true,
              retentionBlockedRestoreMode: true,
            },
          },
        });
      } catch (err) {
        certErrMsg = err instanceof Error ? err.message : String(err);
      }
      expect(certErrMsg).toContain('LEGACY_RELEASE_METADATA_CANNOT_CERTIFY_MATCH');
      expect(certErrMsg).not.toContain('ReferenceError');
      expect(certErrMsg).not.toContain('dbRestored');
      const bRec = new Client({ connectionString: dstBUrl });
      await bRec.connect();
      try {
        const sr = await bRec.query(`SELECT "status"::text AS status FROM "restore_verification_record" WHERE "drill_id" = $1`, [drillBId]);
        expect(sr.rows[0]?.status).not.toBe('VERIFIED');
      } finally {
        await bRec.end().catch(() => {});
      }

      // NEGATIVE 3: Missing historical key rejected before DB restore
      await expect(
        runCleanRestore({
          targetDbUrl: dstNoKeyUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'nk-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowNoOld,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        })
      ).rejects.toThrow(/ESCROW_MISSING_REQUIRED_KEY_IDS/);
      expect(await countPublicTables(dstNoKeyUrl)).toBe(0);

      // NEGATIVE 4: Corrupt PDF checksum rejected before DB restore
      const corruptBundle = path.join(r3Dir, 'bundle-corrupt');
      fs.cpSync(baseBundleDir, corruptBundle, { recursive: true });
      fs.appendFileSync(path.join(corruptBundle, 'files', v1ObjKey), 'CORRUPTED');
      await expect(
        runCleanRestore({
          targetDbUrl: dstCorruptUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'cr-storage'),
          bundleDir: corruptBundle,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        })
      ).rejects.toThrow(/FILE_CHECKSUM_MISMATCH|FILE_SIZE_MISMATCH/);
      expect(await countPublicTables(dstCorruptUrl)).toBe(0);

      // NEGATIVE 5A: Tampered 51-migration history rejected -> UNSUPPORTED_LEGACY_SCHEMA_HISTORY
      const bundle51 = path.join(r3Dir, 'bundle-51');
      fs.cpSync(baseBundleDir, bundle51, { recursive: true });
      const dump51DbName = `lawoffice_t19_r3_mk51_${suffix}`;
      createdExtraDbNames.push(dump51DbName);
      const mk51Url = await createEmptySiblingDb(baseTestDbUrl, dump51DbName);
      const r51Imp = runPgTool({
        tool: 'pg_restore',
        dbUrl: mk51Url,
        args: ['--no-owner', '--no-privileges', '--exit-on-error', '-Fc', '/dump/db.dump'],
        hostArgs: ['--no-owner', '--no-privileges', '--exit-on-error', '-Fc', path.join(bundle51, 'db.dump')],
        mounts: [{ hostPath: bundle51, containerPath: '/dump', mode: 'ro' }],
      });
      expect(r51Imp.status, r51Imp.stderr).toBe(0);
      const c51 = new Client({ connectionString: mk51Url });
      await c51.connect();
      try {
        await c51.query(`DELETE FROM "_prisma_migrations" WHERE "migration_name" = $1`, [LEGACY_C6A7495_LATEST_MIGRATION]);
        const prevRow = await c51.query(`SELECT "migration_name" FROM "_prisma_migrations" ORDER BY "migration_name" DESC LIMIT 1`);
        const r51Dump = runPgTool({
          tool: 'pg_dump',
          dbUrl: mk51Url,
          args: ['-Fc', '--no-owner', '--no-privileges', '-f', '/stage/db.dump'],
          hostArgs: ['-Fc', '--no-owner', '--no-privileges', '-f', path.join(bundle51, 'db.dump')],
          mounts: [{ hostPath: bundle51, containerPath: '/stage', mode: 'rw' }],
        });
        expect(r51Dump.status, r51Dump.stderr).toBe(0);
        const newDumpBytes = fs.readFileSync(path.join(bundle51, 'db.dump'));
        const m51 = JSON.parse(fs.readFileSync(path.join(bundle51, 'manifest.json'), 'utf8')) as {
          schemaMigrationCount: number;
          latestMigrationName: string;
          dump: { sizeBytes: number; sha256: string };
        };
        m51.schemaMigrationCount = 51;
        m51.latestMigrationName = prevRow.rows[0].migration_name;
        m51.dump.sizeBytes = newDumpBytes.length;
        m51.dump.sha256 = sha256Buffer(newDumpBytes);
        fs.writeFileSync(path.join(bundle51, 'manifest.json'), JSON.stringify(m51, null, 2));
      } finally {
        await c51.end().catch(() => {});
      }
      await expect(
        runCleanRestore({
          targetDbUrl: dst51Url,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'd51-storage'),
          bundleDir: bundle51,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        })
      ).rejects.toThrow(/UNSUPPORTED_LEGACY_SCHEMA_HISTORY/);

      // NEGATIVE 5B: Purported modern manifest (non-null release metadata) on 52-migration dump -> RESTORE_SCHEMA_TABLE_MISSING
      const bundleModernFake = path.join(r3Dir, 'bundle-modern-fake');
      fs.cpSync(baseBundleDir, bundleModernFake, { recursive: true });
      const mMod = JSON.parse(fs.readFileSync(path.join(bundleModernFake, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      mMod.appReleaseVersion = 'rel-purported-modern-1';
      mMod.gitRevision = 'abcdef1234567890abcdef1234567890abcdef12';
      fs.writeFileSync(path.join(bundleModernFake, 'manifest.json'), JSON.stringify(mMod, null, 2));
      await expect(
        runCleanRestore({
          targetDbUrl: dstModernUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'mod-storage'),
          bundleDir: bundleModernFake,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: false,
        })
      ).rejects.toThrow(/RESTORE_SCHEMA_TABLE_MISSING/);

      // NEGATIVE 6: Induced post-import failure cleans copied files, keeps sibling untouched, records FAILED + residualState, rejects dirty retry
      const hookStorageParent = path.join(r3Dir, 'hook-parent');
      fs.mkdirSync(hookStorageParent, { recursive: true });
      const siblingFile = path.join(hookStorageParent, 'unrelated-sibling.txt');
      fs.writeFileSync(siblingFile, 'do-not-delete', 'utf8');
      const hookStorage = path.join(hookStorageParent, 'target-storage');
      const hookDrillId = `drill-r303-hook-${suffix}`;
      let hookErr: (Error & { residualState?: Record<string, unknown> }) | null = null;
      try {
        await runCleanRestore({
          targetDbUrl: dstHookUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: hookStorage,
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          drillId: hookDrillId,
          allowLegacyMissingReleaseMetadata: true,
          _afterDbRestoreHook: async () => {
            throw new Error('INDUCED_POST_IMPORT_ERROR: synthetic hook failure');
          },
        });
      } catch (err) {
        hookErr = err as Error & { residualState?: Record<string, unknown> };
      }
      expect(hookErr?.message).toContain('INDUCED_POST_IMPORT_ERROR');
      expect(hookErr?.residualState).toMatchObject({
        failurePhase: 'POST_IMPORT',
        dbState: 'POPULATED',
        dbPopulated: true,
        dbStateUncertain: false,
        storageState: 'CLEANED_UP',
        filesCleanedUp: true,
        destinationReusableAsEmpty: false,
      });
      expect(fs.existsSync(siblingFile)).toBe(true);
      expect(fs.existsSync(path.join(hookStorage, 'ready', v1ObjKey))).toBe(false);
      expect(fs.readFileSync(r3Marker)).toEqual(markerBytesBefore);
      const hc = new Client({ connectionString: dstHookUrl });
      await hc.connect();
      try {
        const hr = await hc.query(`SELECT "status"::text AS status FROM "restore_verification_record" WHERE "drill_id" = $1`, [hookDrillId]);
        expect(hr.rows[0]?.status).toBe('FAILED');
      } finally {
        await hc.end().catch(() => {});
      }
      // Reusing the populated DB must fail closed
      await expect(
        runCleanRestore({
          targetDbUrl: dstHookUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'hook-retry-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        })
      ).rejects.toThrow(/UNSAFE_RESTORE_DESTINATION/);

      // R4-03 REGRESSIONS: pre-import, atomic rollback (fn + CLI), non-atomic partial import, unavailable inspection, fresh target recovery
      const installFailIndexTrigger = async (dbUrl: string) => {
        const c = new Client({ connectionString: dbUrl });
        await c.connect();
        try {
          await c.query(`
            CREATE OR REPLACE FUNCTION t19_r403_fail_create_index()
            RETURNS event_trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
              IF tg_tag = 'CREATE INDEX' THEN
                RAISE EXCEPTION 'TEST_INDEX_CREATION_FAILURE: deterministic R4-03 mid-import fault';
              END IF;
            END;
            $$;
            CREATE EVENT TRIGGER review_fail_index
              ON ddl_command_start
              WHEN TAG IN ('CREATE INDEX')
              EXECUTE FUNCTION t19_r403_fail_create_index();
          `);
        } finally {
          await c.end().catch(() => {});
        }
      };
      const dropFailIndexTrigger = async (dbUrl: string) => {
        const c = new Client({ connectionString: dbUrl });
        await c.connect();
        try {
          await c.query(`DROP EVENT TRIGGER IF EXISTS review_fail_index`);
          await c.query(`DROP FUNCTION IF EXISTS t19_r403_fail_create_index()`);
        } finally {
          await c.end().catch(() => {});
        }
      };

      // R4-03 (1) PRE_IMPORT failure (missing escrow key before pg_restore)
      let preImportErr: (Error & { residualState?: Record<string, unknown> }) | null = null;
      try {
        await runCleanRestore({
          targetDbUrl: dstNoKeyUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'r403-pre-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowNoOld,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        });
      } catch (err) {
        preImportErr = err as Error & { residualState?: Record<string, unknown> };
      }
      expect(preImportErr?.residualState).toMatchObject({
        failurePhase: 'PRE_IMPORT',
        dbState: 'CLEAN',
        dbPopulated: false,
        dbStateUncertain: false,
        dbInspectionStatus: 'NOT_NEEDED',
        destinationReusableAsEmpty: true,
      });

      // R4-03 (2a) Default atomic --single-transaction rollback on CREATE INDEX fault (function)
      await installFailIndexTrigger(dstAtomicUrl);
      let atomicErr: (Error & { errorCode?: string; residualState?: Record<string, unknown> }) | null = null;
      try {
        await runCleanRestore({
          targetDbUrl: dstAtomicUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'r403-atomic-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        });
      } catch (err) {
        atomicErr = err as Error & { errorCode?: string; residualState?: Record<string, unknown> };
      } finally {
        await dropFailIndexTrigger(dstAtomicUrl).catch(() => {});
      }
      expect(atomicErr?.errorCode).toBe('PG_RESTORE_FAILED');
      expect(atomicErr?.message).toContain('TEST_INDEX_CREATION_FAILURE');
      const atomicActualTables = await countPublicTables(dstAtomicUrl);
      expect(atomicActualTables).toBe(0);
      expect(atomicErr?.residualState).toMatchObject({
        failurePhase: 'IMPORT_FAILED',
        atomicImportRequested: true,
        atomicRollbackVerified: true,
        dbState: 'CLEAN',
        dbPopulated: false,
        dbStateUncertain: false,
        dbInspectionStatus: 'VERIFIED_CLEAN',
        observedPublicTableCount: 0,
        observedResidualObjectDelta: 0,
        destinationReusableAsEmpty: true,
      });

      // R4-03 (2b) Default atomic --single-transaction rollback through REAL CLI
      await installFailIndexTrigger(dstAtomicCliUrl);
      let atomicCliRes: ReturnType<typeof spawnSync>;
      try {
        atomicCliRes = spawnSync(
          process.execPath,
          [
            path.resolve(REPO_ROOT, 'ops/scripts/run-restore.mjs'),
            '--target-storage-root', path.join(r3Dir, 'r403-atomic-cli-storage'),
            '--restic-repo', verifiedR3Repo,
            '--snapshot-id', bkpOut.resticSnapshotId,
            '--escrow-bundle', r3EscrowFull,
            '--allow-legacy-missing-release-metadata',
          ],
          {
            cwd: REPO_ROOT,
            env: buildIsolatedResticCliEnv({
              repoPath: verifiedR3Repo,
              ownedRoot: r3Dir,
              password: r3ResticPw,
              extra: {
                RESTORE_MODE: 'true',
                RESTORE_DATABASE_URL: dstAtomicCliUrl,
                SOURCE_DATABASE_URL: src52Url,
                KEY_ESCROW_PASSPHRASE: r3EscrowPw,
              },
            }).env,
            encoding: 'utf8',
            timeout: 120_000,
            windowsHide: true,
          }
        );
      } finally {
        await dropFailIndexTrigger(dstAtomicCliUrl).catch(() => {});
      }
      expect(atomicCliRes.status).toBe(1);
      expect(String(atomicCliRes.stderr)).toContain('TEST_INDEX_CREATION_FAILURE');
      const cliResidualLine = String(atomicCliRes.stderr)
        .split(/\r?\n/)
        .find((l) => l.startsWith('RESTORE_RESIDUAL_STATE: '));
      expect(cliResidualLine, 'CLI must emit RESTORE_RESIDUAL_STATE JSON').toBeTruthy();
      const cliResidual = JSON.parse(cliResidualLine!.slice('RESTORE_RESIDUAL_STATE: '.length)) as Record<string, unknown>;
      expect(cliResidual).toMatchObject({
        failurePhase: 'IMPORT_FAILED',
        atomicImportRequested: true,
        atomicRollbackVerified: true,
        dbState: 'CLEAN',
        dbPopulated: false,
        dbInspectionStatus: 'VERIFIED_CLEAN',
        observedPublicTableCount: 0,
        destinationReusableAsEmpty: true,
      });
      expect(await countPublicTables(dstAtomicCliUrl)).toBe(0);

      // R4-03 (3) Non-atomic mid-import partial failure -> POPULATED, non-reusable, dirty retry rejected, fresh DB succeeds
      await installFailIndexTrigger(dstPartialUrl);
      let partialErr: (Error & { errorCode?: string; residualState?: Record<string, unknown> }) | null = null;
      try {
        await runCleanRestore({
          targetDbUrl: dstPartialUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'r403-partial-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
          _pgRestoreSingleTransaction: false,
        });
      } catch (err) {
        partialErr = err as Error & { errorCode?: string; residualState?: Record<string, unknown> };
      } finally {
        await dropFailIndexTrigger(dstPartialUrl).catch(() => {});
      }
      expect(partialErr?.errorCode).toBe('PG_RESTORE_FAILED');
      expect(partialErr?.message).toContain('TEST_INDEX_CREATION_FAILURE');
      const partialActualTables = await countPublicTables(dstPartialUrl);
      expect(partialActualTables).toBeGreaterThanOrEqual(50);
      expect(partialErr?.residualState).toMatchObject({
        failurePhase: 'IMPORT_FAILED',
        atomicImportRequested: false,
        atomicRollbackVerified: false,
        dbState: 'POPULATED',
        dbPopulated: true,
        dbStateUncertain: false,
        dbInspectionStatus: 'VERIFIED_POPULATED',
        observedPublicTableCount: partialActualTables,
        destinationReusableAsEmpty: false,
      });
      // Dirty retry must be rejected
      await expect(
        runCleanRestore({
          targetDbUrl: dstPartialUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'r403-partial-retry-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
        })
      ).rejects.toThrow(/UNSAFE_RESTORE_DESTINATION/);
      // Fresh empty DB succeeds
      const freshRes = (await runCleanRestore({
        targetDbUrl: dstFreshUrl,
        sourceDbUrl: src52Url,
        targetStorageRoot: path.join(r3Dir, 'r403-fresh-storage'),
        resticRepo: r3Repo,
        resticPassword: r3ResticPw,
        snapshotId: bkpOut.resticSnapshotId,
        escrowBundlePath: r3EscrowFull,
        escrowPassphrase: r3EscrowPw,
        drillId: `drill-r403-fresh-${suffix}`,
        allowLegacyMissingReleaseMetadata: true,
      })) as Record<string, unknown>;
      expect(freshRes.ok).toBe(true);
      expect(fs.readFileSync(r3Marker)).toEqual(markerBytesBefore);

      // R4-03 (4) Unavailable post-failure inspection -> UNKNOWN, credential redacted, non-reusable
      await installFailIndexTrigger(dstUnknownUrl);
      const closedPort = await new Promise<number>((resolve, reject) => {
        const srv = http.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const p = typeof addr === 'object' && addr ? addr.port : 0;
          srv.close(() => resolve(p));
        });
      });
      const inspectSecret = 'synth-inspect-secret-99';
      let unknownErr: (Error & { errorCode?: string; residualState?: Record<string, unknown> }) | null = null;
      try {
        await runCleanRestore({
          targetDbUrl: dstUnknownUrl,
          sourceDbUrl: src52Url,
          targetStorageRoot: path.join(r3Dir, 'r403-unknown-storage'),
          resticRepo: r3Repo,
          resticPassword: r3ResticPw,
          snapshotId: bkpOut.resticSnapshotId,
          escrowBundlePath: r3EscrowFull,
          escrowPassphrase: r3EscrowPw,
          allowLegacyMissingReleaseMetadata: true,
          _inspectDestinationDbUrl: `postgresql://inspectuser:${inspectSecret}@127.0.0.1:${closedPort}/unreachable_db`,
        });
      } catch (err) {
        unknownErr = err as Error & { errorCode?: string; residualState?: Record<string, unknown> };
      } finally {
        await dropFailIndexTrigger(dstUnknownUrl).catch(() => {});
      }
      expect(unknownErr?.errorCode).toBe('PG_RESTORE_FAILED');
      expect(unknownErr?.residualState).toMatchObject({
        failurePhase: 'IMPORT_FAILED',
        dbState: 'UNKNOWN',
        dbPopulated: null,
        dbStateUncertain: true,
        dbInspectionStatus: 'UNAVAILABLE',
        destinationReusableAsEmpty: false,
      });
      expect(String(unknownErr?.message ?? '')).not.toContain(inspectSecret);
      expect(String(unknownErr?.stack ?? '')).not.toContain(inspectSecret);
      expect(JSON.stringify(unknownErr?.residualState ?? {})).not.toContain(inspectSecret);

      console.info(
        'R4_03_PARTIAL_IMPORT_STATE_PROOF',
        JSON.stringify({
          preImportCleanVerified: true,
          atomicRollbackActualTables: atomicActualTables,
          atomicRollbackReusable: true,
          atomicCliResidualVerified: true,
          nonAtomicPartialActualTables: partialActualTables,
          nonAtomicPartialReusable: false,
          dirtyDestinationRejected: true,
          freshDestinationSucceeded: true,
          unavailableInspectionState: unknownErr?.residualState?.dbState,
          unavailableInspectionReusable: false,
          credentialsRedacted: true,
          postImportHookResidualVerified: true,
          markerUnchanged: true,
        })
      );

      // NEGATIVE 7: certifyRestoredEnvironment on a raw 52-migration DB missing timing table -> MISSING_STAGE_TIMING_TABLE (not 42P01, not ReferenceError!)
      const r52CertImp = runPgTool({
        tool: 'pg_restore',
        dbUrl: dstCert52Url,
        args: ['--no-owner', '--no-privileges', '--exit-on-error', '-Fc', '/dump/db.dump'],
        hostArgs: ['--no-owner', '--no-privileges', '--exit-on-error', '-Fc', path.join(baseBundleDir, 'db.dump')],
        mounts: [{ hostPath: baseBundleDir, containerPath: '/dump', mode: 'ro' }],
      });
      expect(r52CertImp.status, r52CertImp.stderr).toBe(0);
      const c52Cert = new Client({ connectionString: dstCert52Url });
      const c52DrillId = `drill-r303-c52-${suffix}`;
      await c52Cert.connect();
      try {
        await c52Cert.query(
          `INSERT INTO "restore_verification_record" ("id", "drill_id", "backup_id", "status", "restore_started_at", "created_at") VALUES ($1, $2, $3, 'STARTED'::"RestoreDrillStatus", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          [crypto.randomUUID(), c52DrillId, bkpOut.backupId]
        );
      } finally {
        await c52Cert.end().catch(() => {});
      }
      let c52ErrMsg = '';
      try {
        await certifyRestoredEnvironment({
          targetDbUrl: dstCert52Url,
          drillId: c52DrillId,
          recoveryCompletedAt: new Date().toISOString(),
          observedVerification: {},
        });
      } catch (err) {
        c52ErrMsg = err instanceof Error ? err.message : String(err);
      }
      expect(c52ErrMsg).toContain('MISSING_STAGE_TIMING_TABLE');
      expect(c52ErrMsg).not.toContain('42P01');
      expect(c52ErrMsg).not.toContain('ReferenceError');

      console.info(
        'R3_03_LEGACY_52_MIGRATION_PROOF',
        JSON.stringify({
          sourceCommit: LEGACY_C6A7495_COMMIT,
          gitHistoryCrossChecked: legacyProducer.gitHistoryCrossChecked,
          pinnedObjectIds: LEGACY_C6A7495_PINS,
          snapshotId: bkpOut.resticSnapshotId,
          backupId: bkpOut.backupId,
          originalSchemaMigrationCount: resA.originalSchemaMigrationCount,
          destinationSchemaMigrationCount: resA.destinationSchemaMigrationCount,
          recoveryMode: resA.recoveryMode,
          legacyReleaseMetadataWaived: resA.legacyReleaseMetadataWaived,
          reconciledInheritedBackupId: resA.reconciledInheritedBackupId,
          reconciledInheritedGate: resA.reconciledInheritedGate,
          ordinaryCertifyRefused: true,
          missingTimingTableRefused: true,
          postImportHookResidualVerified: true,
        })
      );
    } finally {
      await src52Prisma?.$disconnect().catch(() => {});
      legacyProducer.cleanup();
      for (const db of allDbs) {
        await dropSiblingDb(baseTestDbUrl, db);
      }
      for (const k of r303RestoreModeKeys) {
        if (savedR303RestoreModeEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedR303RestoreModeEnv[k];
      }
    }
  }, 300_000);

  it('T19 R5-01: enforces multi-file Node restore-mode reconciliation across real CLIs and exported functions with zero unintended tool calls', async () => {
    const r5Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r5-01-${process.pid}-${Date.now()}-`));
    const writeEnv = (name: string, content: string): string => {
      const p = path.join(r5Dir, name);
      fs.writeFileSync(p, content, 'utf8');
      return p;
    };

    const rmKeys = [
      'RESTORE_MODE',
      'LAWOFFICE_SHELL_RESTORE_MODE',
      'LAWOFFICE_RESTORE_MODE_FILE',
      'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
      'LAWOFFICE_RESTORE_MODE_HOST_FILE',
      'LAWOFFICE_ENV_FILE',
    ] as const;
    const savedRm = Object.fromEntries(
      rmKeys.map((k) => [k, Object.hasOwn(process.env, k) ? process.env[k] : undefined])
    );
    const savedPruneRepo = process.env.RESTIC_PRUNE_REPOSITORY;
    const savedPrunePw = process.env.RESTIC_PRUNE_PASSWORD;

    const resetRm = (next: Record<string, string | undefined>) => {
      for (const k of rmKeys) delete process.env[k];
      for (const [k, v] of Object.entries(next)) {
        if (v !== undefined) process.env[k] = v;
      }
    };

    try {
      const fTrue = writeEnv('true.env', 'RESTORE_MODE=true\n');
      const fFalse = writeEnv('false.env', 'RESTORE_MODE=false\n');
      const fComment = writeEnv('comment.env', '# no restore mode\nOTHER=1\n');
      const fMalformed = writeEnv('malformed.env', 'RESTORE_MODE=maybe\n');
      const fMissing = path.join(r5Dir, 'missing-secondary.env');
      const nonexistentSecret = path.join(r5Dir, 'nonexistent-secret.txt');

      const fixtureRepo = path.join(r5Dir, 'fixture-repo');
      const decoyRepo = path.join(r5Dir, 'decoy-repo');
      fs.mkdirSync(fixtureRepo, { recursive: true });
      fs.mkdirSync(decoyRepo, { recursive: true });

      const preloadPath = path.join(r5Dir, 'intercept-spawn.mjs');
      const logPath = path.join(r5Dir, 'spawn-log.json');
      fs.writeFileSync(
        preloadPath,
        [
          "import childProcess from 'node:child_process';",
          "import fs from 'node:fs';",
          "import { syncBuiltinESMExports } from 'node:module';",
          'const logFile = process.env.T19_R5_INT_LOG;',
          "const expectedRepo = process.env.T19_R5_INT_EXPECTED_REPO ?? '';",
          "const expectedPw = process.env.T19_R5_INT_EXPECTED_PW ?? '';",
          "const decoyRepo = process.env.T19_R5_INT_DECOY_REPO ?? '';",
          "const decoyPw = process.env.T19_R5_INT_DECOY_PW ?? '';",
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
          '  const e = opts && opts.env ? opts.env : {};',
          '  const isVersionProbe = String(cmd) === "restic" && argv.length === 1 && (argv[0] === "--version" || argv[0] === "version");',
          '  const repoVal = extractRepo(cmd, argv, e);',
          '  const pwVal = String(e.RESTIC_PASSWORD || "");',
          '  calls.push({',
          '    cmd: String(cmd),',
          '    args: argv,',
          '    isVersionProbe,',
          '    isForget: argv.includes("forget"),',
          '    isPrune: argv.includes("--prune"),',
          '    isDryRun: argv.includes("--dry-run"),',
          '    expectedRepoHit: Boolean(expectedRepo) && normPath(repoVal) === normPath(expectedRepo),',
          '    expectedPwHit: Boolean(expectedPw) && pwVal === expectedPw,',
          '    decoyRepoHit: Boolean(decoyRepo) && normPath(repoVal) === normPath(decoyRepo),',
          '    decoyPwHit: Boolean(decoyPw) && pwVal === decoyPw,',
          '  });',
          '  if (logFile) fs.writeFileSync(logFile, JSON.stringify(calls));',
          '  if (isVersionProbe) {',
          '    return { status: 0, stdout: "restic 0.17.3 synthetic", stderr: "", pid: 1, output: [null, "", ""], signal: null };',
          '  }',
          '  return { status: 0, stdout: "[]", stderr: "", pid: 1, output: [null, "[]", ""], signal: null };',
          '};',
          'syncBuiltinESMExports();',
          '',
        ].join('\n'),
        'utf8'
      );
      const preloadUrl = pathToFileURL(preloadPath).href;

      const runInterceptedCli = (
        scriptRel: string,
        args: string[],
        envOverrides: Record<string, string | undefined>,
        usePinnedFixture = false
      ) => {
        if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
        const env = usePinnedFixture
          ? buildIsolatedResticCliEnv({
              repoPath: fixtureRepo,
              ownedRoot: r5Dir,
              password: 'fixture-int-password-r5',
              extra: {
                T19_R5_INT_LOG: logPath,
                T19_R5_INT_EXPECTED_REPO: fixtureRepo,
                T19_R5_INT_EXPECTED_PW: 'fixture-int-password-r5',
                T19_R5_INT_DECOY_REPO: decoyRepo,
                T19_R5_INT_DECOY_PW: 'decoy-int-pw-r5',
                ...envOverrides,
              },
            }).env
          : buildIsolatedTestEnv({
              extra: {
                DATABASE_URL_FILE: nonexistentSecret,
                RESTORE_DATABASE_URL_FILE: nonexistentSecret,
                SOURCE_DATABASE_URL_FILE: nonexistentSecret,
                RESTIC_PASSWORD_FILE: nonexistentSecret,
                RESTIC_PRUNE_PASSWORD_FILE: nonexistentSecret,
                KEY_ESCROW_PASSPHRASE_FILE: nonexistentSecret,
                T19_R5_INT_LOG: logPath,
                ...envOverrides,
              },
            });
        const res = spawnSync(
          process.execPath,
          ['--import', preloadUrl, path.resolve(REPO_ROOT, scriptRel), ...args],
          { cwd: REPO_ROOT, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 }
        );
        const calls = fs.existsSync(logPath)
          ? (JSON.parse(fs.readFileSync(logPath, 'utf8')) as Array<{
              isVersionProbe: boolean;
              isForget: boolean;
              isPrune: boolean;
              isDryRun: boolean;
              expectedRepoHit: boolean;
              expectedPwHit: boolean;
              decoyRepoHit: boolean;
              decoyPwHit: boolean;
            }>)
          : [];
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls };
      };

      const cliCases: Array<{
        name: string;
        script: string;
        args: string[];
        env: Record<string, string | undefined>;
        expectCode: string;
        kind: 'conflict' | 'active' | 'inactive' | 'invalid';
      }> = [
        // mounted (both orders) across backup, retention (live & dry-run), and restore
        {
          name: 'mounted-false-true retention live',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=false'],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        {
          name: 'mounted-true-false retention live',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=false'],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        {
          name: 'mounted-false-true retention dry-run',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=true'],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        {
          name: 'mounted-false-true backup',
          script: 'ops/scripts/run-backup.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        {
          name: 'mounted-true-false restore',
          script: 'ops/scripts/run-restore.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        // both (FILE vs ENV_FILE, both orders)
        {
          name: 'both-false-true retention live',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=false'],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        {
          name: 'both-true-false backup',
          script: 'ops/scripts/run-backup.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fTrue, LAWOFFICE_ENV_FILE: fFalse },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        {
          name: 'both-false-true restore',
          script: 'ops/scripts/run-restore.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        // host pair
        {
          name: 'host-false-true retention live',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=false'],
          env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: fFalse, LAWOFFICE_ENV_FILE: fTrue },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        // 3-file conflict (last file disagrees)
        {
          name: '3-file-conflict retention live',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=false'],
          env: {
            LAWOFFICE_RESTORE_MODE_FILE: fFalse,
            LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse,
            LAWOFFICE_ENV_FILE: fTrue,
          },
          expectCode: 'RESTORE_MODE_CONFLICT',
          kind: 'conflict',
        },
        // secondary-only active and primary-absent + secondary-active
        {
          name: 'secondary-only-active backup',
          script: 'ops/scripts/run-backup.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
          expectCode: 'RESTORE_MODE_ACTIVE',
          kind: 'active',
        },
        {
          name: 'primary-absent-secondary-active retention dry-run',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=true'],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fComment, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue },
          expectCode: 'RESTORE_MODE_ACTIVE',
          kind: 'active',
        },
        // malformed & unreadable secondary
        {
          name: 'malformed-secondary retention live',
          script: 'ops/scripts/run-retention.mjs',
          args: ['--dry-run=false'],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fMalformed },
          expectCode: 'INVALID_RESTORE_MODE',
          kind: 'invalid',
        },
        {
          name: 'unreadable-secondary backup',
          script: 'ops/scripts/run-backup.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fMissing },
          expectCode: 'UNREADABLE_RESTORE_MODE_FILE',
          kind: 'invalid',
        },
        // inactive restore
        {
          name: 'matching-false restore',
          script: 'ops/scripts/run-restore.mjs',
          args: [],
          env: { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
          expectCode: 'RESTORE_MODE_REQUIRED',
          kind: 'inactive',
        },
      ];

      let conflictBlockedCalls = 0;
      let activeBlockedCalls = 0;
      let inactiveBlockedCalls = 0;
      for (const tc of cliCases) {
        const out = runInterceptedCli(tc.script, tc.args, tc.env, false);
        expect(out.status, tc.name).not.toBe(0);
        expect(`${out.stdout}\n${out.stderr}`, tc.name).toContain(tc.expectCode);
        expect(out.calls.length, `${tc.name} must invoke zero external commands`).toBe(0);
        if (tc.kind === 'conflict') conflictBlockedCalls += out.calls.length;
        if (tc.kind === 'active') activeBlockedCalls += out.calls.length;
        if (tc.kind === 'inactive') inactiveBlockedCalls += out.calls.length;
      }

      // Matching false/false dry-run control + intercepted live-prune fixture control with competing inherited RESTIC_PRUNE_*
      const dryControl = runInterceptedCli(
        'ops/scripts/run-retention.mjs',
        ['--dry-run=true'],
        { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        true
      );
      expect(dryControl.status, `matching false dry-run: ${dryControl.stderr}`).toBe(0);
      expect(dryControl.calls.filter((c) => c.isForget && c.isDryRun && !c.isPrune).length).toBe(1);

      process.env.RESTIC_PRUNE_REPOSITORY = decoyRepo;
      process.env.RESTIC_PRUNE_PASSWORD = 'decoy-int-pw-r5';
      const liveControl = runInterceptedCli(
        'ops/scripts/run-retention.mjs',
        ['--dry-run=false'],
        { LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse },
        true
      );
      expect(liveControl.status, `fixture positive control: ${liveControl.stderr}`).toBe(0);
      const liveForget = liveControl.calls.filter((c) => c.isForget);
      expect(liveForget.length).toBe(1);
      expect(liveForget[0].isPrune).toBe(true);
      const liveRepoCalls = liveControl.calls.filter((c) => !c.isVersionProbe);
      expect(liveRepoCalls.length).toBeGreaterThan(0);
      expect(
        liveRepoCalls.every((c) => c.expectedRepoHit && c.expectedPwHit && !c.decoyRepoHit && !c.decoyPwHit)
      ).toBe(true);

      // Exported function checks (all 4)
      resetRm({ LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue });
      await expect(
        runCoordinatedBackup({ databaseUrl: 'postgresql://invalid', storageRoot: r5Dir, resticRepo: fixtureRepo, resticPassword: 'x' })
      ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);
      expect(() =>
        runRetentionPolicy({ resticRepo: fixtureRepo, resticPassword: 'x', dryRun: true })
      ).toThrow(/RESTORE_MODE_CONFLICT/);
      await expect(
        runCleanRestore({
          targetDbUrl: 'postgresql://invalid',
          sourceDbUrl: 'postgresql://invalid',
          targetStorageRoot: path.join(r5Dir, 'unused'),
          resticRepo: fixtureRepo,
          resticPassword: 'x',
        })
      ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);
      await expect(
        certifyRestoredEnvironment({ targetDbUrl: 'postgresql://invalid', drillId: 'unused', observedVerification: {} })
      ).rejects.toThrow(/RESTORE_MODE_CONFLICT/);

      resetRm({ LAWOFFICE_RESTORE_MODE_FILE: fComment, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fTrue });
      await expect(
        runCoordinatedBackup({ databaseUrl: 'postgresql://invalid', storageRoot: r5Dir, resticRepo: fixtureRepo, resticPassword: 'x' })
      ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);
      expect(() =>
        runRetentionPolicy({ resticRepo: fixtureRepo, resticPassword: 'x', dryRun: true })
      ).toThrow(/RESTORE_MODE_ACTIVE/);

      resetRm({ LAWOFFICE_RESTORE_MODE_FILE: fFalse, LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: fFalse });
      await expect(
        runCleanRestore({
          targetDbUrl: 'postgresql://invalid',
          sourceDbUrl: 'postgresql://invalid',
          targetStorageRoot: path.join(r5Dir, 'unused'),
          resticRepo: fixtureRepo,
          resticPassword: 'x',
        })
      ).rejects.toThrow(/RESTORE_MODE_REQUIRED/);
      await expect(
        certifyRestoredEnvironment({ targetDbUrl: 'postgresql://invalid', drillId: 'unused', observedVerification: {} })
      ).rejects.toThrow(/RESTORE_MODE_REQUIRED/);

      console.info(
        'R5_01_NODE_MODE_PROOF',
        JSON.stringify({
          casesVerified: cliCases.length + 2,
          conflictBlockedCalls,
          activeBlockedCalls,
          inactiveBlockedCalls,
          positiveControlHits: liveForget.length,
          exportedFunctionsVerified: 4,
          cliScriptsVerified: 3,
        })
      );
    } finally {
      resetRm(savedRm);
      if (savedPruneRepo === undefined) delete process.env.RESTIC_PRUNE_REPOSITORY;
      else process.env.RESTIC_PRUNE_REPOSITORY = savedPruneRepo;
      if (savedPrunePw === undefined) delete process.env.RESTIC_PRUNE_PASSWORD;
      else process.env.RESTIC_PRUNE_PASSWORD = savedPrunePw;
      fs.rmSync(r5Dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('T19 R5-02: preserves original runtime declarations on app and worker across merged Compose, mounts, UID 10001 readability, and child-marker matrix', () => {
    assertActiveDockerContextIsLocal();
    const r5Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r5-02-${process.pid}-${Date.now()}-`));
    const secretsDir = path.join(r5Dir, 'secrets');
    const markerDir = path.join(r5Dir, 'markers');
    const envDir = path.join(r5Dir, 'envs');
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });
    if (process.platform !== 'win32') {
      fs.chmodSync(markerDir, 0o777);
    }

    const secretNames = [
      'postgres_password.txt',
      'postgres_app_password.txt',
      'migrate_database_url.txt',
      'app_database_url.txt',
      'better_auth_secret.txt',
      'party_identity_encryption_key.txt',
      'party_identity_previous_keys.txt',
      'party_idempotency_secret.txt',
      'tunnel_token.txt',
      'restic_password.txt',
    ];
    for (const sName of secretNames) {
      const p = path.join(secretsDir, sName);
      fs.writeFileSync(p, `synthetic-${sName}\n`, 'utf8');
      if (process.platform !== 'win32') fs.chmodSync(p, 0o644);
    }

    const writeEnv = (name: string, content: string): string => {
      const p = path.join(envDir, name);
      fs.writeFileSync(p, content, 'utf8');
      if (process.platform !== 'win32') fs.chmodSync(p, 0o644);
      return p;
    };

    const dedicatedFile = writeEnv('dedicated.env', '# dedicated\n');
    const runtimeFile = writeEnv('runtime.env', 'RESTORE_MODE=false\n');
    const dockerOpsDir = path.resolve(REPO_ROOT, 'ops/docker').replace(/\\/g, '/');
    const normMarkerDir = markerDir.replace(/\\/g, '/');
    const overridePath = path.join(r5Dir, 'app-worker-override.yml');
    fs.writeFileSync(
      overridePath,
      [
        'services:',
        '  app:',
        '    user: "10001:10001"',
        '    entrypoint: ["/bin/sh", "/probe/entrypoint.sh"]',
        '    volumes:',
        `      - "${dockerOpsDir}:/probe:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  worker:',
        '    user: "10001:10001"',
        '    entrypoint: ["/bin/sh", "/probe/entrypoint.sh"]',
        '    volumes:',
        `      - "${dockerOpsDir}:/probe:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '',
      ].join('\n'),
      'utf8'
    );

    const project = `t19-r502-${process.pid}-${Date.now()}`;
    const composeEnv = (
      runtimeEnvFile: string,
      dedicatedModeFile: string | undefined,
      shellRestoreMode: string | undefined
    ) =>
      buildIsolatedTestEnv({
        forCompose: true,
        extra: {
          LAWOFFICE_RUNTIME_IMAGE: PINNED_POSTGRES_IMAGE,
          LAWOFFICE_MIGRATOR_IMAGE: 'lawoffice-dummy:test',
          LAWOFFICE_SECRETS_DIR: secretsDir,
          LAWOFFICE_ENV_FILE: runtimeEnvFile,
          ...(dedicatedModeFile === undefined
            ? { LAWOFFICE_RESTORE_MODE_HOST_FILE: undefined }
            : { LAWOFFICE_RESTORE_MODE_HOST_FILE: dedicatedModeFile }),
          ...(shellRestoreMode === undefined
            ? { RESTORE_MODE: undefined }
            : { RESTORE_MODE: shellRestoreMode }),
          RESTIC_REPOSITORY: '/nonexistent',
          BACKUP_STAGE_DIR: r5Dir,
          DOCUMENTS_STORAGE_DIR: r5Dir,
        },
      });

    const composeExec = (
      files: string[],
      args: string[],
      runtimeEnvFile: string,
      dedicatedModeFile: string | undefined,
      shellRestoreMode: string | undefined
    ) => {
      const fileArgs = files.flatMap((f) => ['-f', f]);
      return spawnSync('docker', ['compose', '-p', project, ...fileArgs, ...args], {
        cwd: REPO_ROOT,
        env: composeEnv(runtimeEnvFile, dedicatedModeFile, shellRestoreMode),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      });
    };

    const prodOnlyFiles = [path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml')];
    const mergedFiles = [
      path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml'),
      path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml'),
      overridePath,
    ];
    const normForCmp = (p: string) => {
      const n = p.replace(/\\/g, '/');
      return process.platform === 'win32' ? n.toLowerCase() : n;
    };

    const clearMarkers = () => {
      for (const f of fs.readdirSync(markerDir)) {
        fs.unlinkSync(path.join(markerDir, f));
      }
    };

    try {
      // 1. Rendered config assertions for prod-only AND merged prod+backup (dual-file AND single-file default)
      for (const [cfgLabel, files, dedFile] of [
        ['prod-only-dual', prodOnlyFiles, dedicatedFile],
        ['prod-only-single-default', prodOnlyFiles, undefined],
        ['merged-dual', mergedFiles, dedicatedFile],
        ['merged-single-default', mergedFiles, undefined],
      ] as const) {
        const cfgRes = composeExec(
          files,
          ['--profile', 'backup', '--profile', 'backup-prune', 'config', '--format', 'json'],
          runtimeFile,
          dedFile,
          undefined
        );
        expect(cfgRes.status, `${cfgLabel}: ${cfgRes.stderr}`).toBe(0);
        const cfg = JSON.parse(cfgRes.stdout) as {
          services: Record<
            string,
            {
              environment?: Record<string, string>;
              volumes?: Array<{ source?: string; target?: string; read_only?: boolean }>;
            }
          >;
        };
        const expectedPrimary = normForCmp(fs.realpathSync(dedFile ?? runtimeFile));
        const expectedSecondary = normForCmp(fs.realpathSync(runtimeFile));
        for (const role of ['app', 'worker'] as const) {
          const svc = cfg.services[role];
          expect(svc?.environment?.LAWOFFICE_RESTORE_MODE_FILE, `${cfgLabel} ${role}`).toBe(
            '/run/lawoffice/restore-mode.env'
          );
          expect(svc?.environment?.LAWOFFICE_RESTORE_MODE_SECONDARY_FILE, `${cfgLabel} ${role}`).toBe(
            '/run/lawoffice/env-restore-mode.env'
          );
          const m1 = (svc?.volumes ?? []).find((v) => v.target === '/run/lawoffice/restore-mode.env');
          const m2 = (svc?.volumes ?? []).find((v) => v.target === '/run/lawoffice/env-restore-mode.env');
          expect(m1?.read_only, `${cfgLabel} ${role} primary ro`).toBe(true);
          expect(m2?.read_only, `${cfgLabel} ${role} secondary ro`).toBe(true);
          expect(normForCmp(m1?.source ?? ''), `${cfgLabel} ${role} primary src`).toBe(expectedPrimary);
          expect(normForCmp(m2?.source ?? ''), `${cfgLabel} ${role} secondary src`).toBe(expectedSecondary);
        }
      }

      // 2. Full Section 5 matrix + extra edge cases for BOTH app and worker under merged Compose as UID 10001
      type RoleCase = {
        name: string;
        dedicated: string | undefined; // undefined -> single-file default (HOST_FILE unset)
        runtime: string;
        direct?: string;
        shell?: string;
        expectExitZero: boolean;
        expectEffective?: 'true' | 'false';
        expectCode?: string;
        allowComposeRejectMixedSep?: boolean;
      };
      const cases: RoleCase[] = [
        // Section 5 core 9 rows
        { name: 'comment | true | absent', dedicated: '# no setting\n', runtime: 'RESTORE_MODE=true\n', expectExitZero: true, expectEffective: 'true' },
        { name: 'comment | true | direct=false', dedicated: '# no setting\n', runtime: 'RESTORE_MODE=true\n', direct: 'false', expectExitZero: false, expectCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'true | true | direct=false', dedicated: 'RESTORE_MODE=true\n', runtime: 'RESTORE_MODE=true\n', direct: 'false', expectExitZero: false, expectCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'false | dup(true,false) | absent', dedicated: 'RESTORE_MODE=false\n', runtime: 'RESTORE_MODE=true\nRESTORE_MODE=false\n', expectExitZero: false, expectCode: 'CONTRADICTORY_RESTORE_MODE' },
        { name: 'comment | false | direct=true', dedicated: '# no setting\n', runtime: 'RESTORE_MODE=false\n', direct: 'true', expectExitZero: false, expectCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'true | false | absent', dedicated: 'RESTORE_MODE=true\n', runtime: 'RESTORE_MODE=false\n', expectExitZero: false, expectCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'true | false | direct=true', dedicated: 'RESTORE_MODE=true\n', runtime: 'RESTORE_MODE=false\n', direct: 'true', expectExitZero: false, expectCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'false | false | absent', dedicated: 'RESTORE_MODE=false\n', runtime: 'RESTORE_MODE=false\n', expectExitZero: true, expectEffective: 'false' },
        { name: 'true | true | direct=true', dedicated: 'RESTORE_MODE=true\n', runtime: 'RESTORE_MODE=true\n', direct: 'true', expectExitZero: true, expectEffective: 'true' },
        // Additional required cases
        { name: 'false | mixed-sep-dup(false,colon-true) | absent', dedicated: 'RESTORE_MODE=false\n', runtime: 'RESTORE_MODE=false\nRESTORE_MODE: true\n', expectExitZero: false, expectCode: 'CONTRADICTORY_RESTORE_MODE', allowComposeRejectMixedSep: true },
        { name: 'false | same-value-dup(true,true) | absent', dedicated: 'RESTORE_MODE=false\n', runtime: 'RESTORE_MODE=true\nRESTORE_MODE=true\n', expectExitZero: false, expectCode: 'CONTRADICTORY_RESTORE_MODE' },
        { name: 'false | malformed(maybe) | absent', dedicated: 'RESTORE_MODE=false\n', runtime: 'RESTORE_MODE=maybe\n', expectExitZero: false, expectCode: 'INVALID_RESTORE_MODE' },
        { name: 'comment | false | shell=true', dedicated: '# no setting\n', runtime: 'RESTORE_MODE=false\n', shell: 'true', expectExitZero: false, expectCode: 'RESTORE_MODE_CONFLICT' },
        { name: 'single-file-default false', dedicated: undefined, runtime: 'RESTORE_MODE=false\n', expectExitZero: true, expectEffective: 'false' },
        { name: 'single-file-default true', dedicated: undefined, runtime: 'RESTORE_MODE=true\n', expectExitZero: true, expectEffective: 'true' },
      ];

      let blockedRuns = 0;
      let blockedChildMarkerHits = 0;
      let allowedControlHits = 0;
      const appEffectiveModes: string[] = [];
      const workerEffectiveModes: string[] = [];
      let mixedSepComposeDiagnostic: string | null = null;

      for (const tc of cases) {
        fs.writeFileSync(runtimeFile, tc.runtime, 'utf8');
        if (tc.dedicated !== undefined) {
          fs.writeFileSync(dedicatedFile, tc.dedicated, 'utf8');
        }
        for (const role of ['app', 'worker'] as const) {
          clearMarkers();
          const markerFile = `/marker-out/${role}.hit`;
          const runArgs = ['run', '--rm', '--no-deps', '--pull', 'never'];
          if (tc.direct !== undefined) {
            runArgs.push('-e', `RESTORE_MODE=${tc.direct}`);
          }
          runArgs.push(
            role,
            'sh',
            '-c',
            `printf '%s' "$RESTORE_MODE" > "${markerFile}" && printf 'EFFECTIVE=%s\\n' "$RESTORE_MODE"`
          );
          const res = composeExec(
            mergedFiles,
            runArgs,
            runtimeFile,
            tc.dedicated === undefined ? undefined : dedicatedFile,
            tc.shell
          );
          const markerCount = fs.readdirSync(markerDir).length;

          if (tc.expectExitZero) {
            expect(res.status, `${role} [${tc.name}]: ${res.stderr}`).toBe(0);
            expect(markerCount, `${role} [${tc.name}] marker count`).toBe(1);
            expect(res.stdout, `${role} [${tc.name}] effective`).toContain(`EFFECTIVE=${tc.expectEffective}`);
            const markerVal = fs.readFileSync(path.join(markerDir, `${role}.hit`), 'utf8');
            expect(markerVal, `${role} [${tc.name}] marker value`).toBe(tc.expectEffective);
            allowedControlHits += 1;
            if (role === 'app') appEffectiveModes.push(markerVal);
            else workerEffectiveModes.push(markerVal);
          } else {
            expect(res.status, `${role} [${tc.name}] must fail`).not.toBe(0);
            expect(markerCount, `${role} [${tc.name}] child must not run`).toBe(0);
            const combined = `${res.stdout}\n${res.stderr}`;
            if (tc.allowComposeRejectMixedSep && !combined.includes(tc.expectCode!)) {
              // Compose rejected the raw colon line before starting the container; record diagnostic and verify guard directly
              mixedSepComposeDiagnostic = combined.trim().slice(0, 240);
              expect(mixedSepComposeDiagnostic, `${role} [${tc.name}] expected Compose env-file parse diagnostic`).toMatch(
                /env|parse|syntax|invalid|variable|RESTORE_MODE/i
              );
              const directGuard = spawnSync(
                'docker',
                [
                  'run', '--rm', '--user', '10001:10001',
                  '-v', `${dockerOpsDir}:/probe:ro`,
                  '-v', `${dedicatedFile.replace(/\\/g, '/')}:/run/lawoffice/restore-mode.env:ro`,
                  '-v', `${runtimeFile.replace(/\\/g, '/')}:/run/lawoffice/env-restore-mode.env:ro`,
                  '-e', 'LAWOFFICE_SERVICE_ROLE=app',
                  '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
                  '-e', 'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/run/lawoffice/env-restore-mode.env',
                  '--entrypoint', 'sh',
                  PINNED_POSTGRES_IMAGE,
                  '-c',
                  '. /probe/restore-mode-guard.sh && resolve_lawoffice_restore_mode',
                ],
                { env: buildIsolatedTestEnv({ forCompose: true }), encoding: 'utf8', timeout: 30_000, windowsHide: true }
              );
              expect(directGuard.status).not.toBe(0);
              expect(`${directGuard.stdout}\n${directGuard.stderr}`).toContain('CONTRADICTORY_RESTORE_MODE');
            } else {
              expect(combined, `${role} [${tc.name}]`).toContain(tc.expectCode!);
            }
            blockedRuns += 1;
            blockedChildMarkerHits += markerCount;
          }
        }
      }

      // 3. Direct guard checks for empty secondary path and symlink-to-primary secondary
      fs.writeFileSync(dedicatedFile, 'RESTORE_MODE=false\n', 'utf8');
      const emptySecRes = spawnSync(
        'docker',
        [
          'run', '--rm', '--user', '10001:10001',
          '-v', `${dockerOpsDir}:/probe:ro`,
          '-v', `${dedicatedFile.replace(/\\/g, '/')}:/run/lawoffice/restore-mode.env:ro`,
          '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
          '-e', 'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=',
          '--entrypoint', 'sh',
          PINNED_POSTGRES_IMAGE,
          '-c',
          '. /probe/restore-mode-guard.sh && resolve_lawoffice_restore_mode',
        ],
        { env: buildIsolatedTestEnv({ forCompose: true }), encoding: 'utf8', timeout: 30_000, windowsHide: true }
      );
      expect(emptySecRes.status).not.toBe(0);
      expect(`${emptySecRes.stdout}\n${emptySecRes.stderr}`).toContain('UNREADABLE_RESTORE_MODE_FILE');

      const symlinkSecRes = spawnSync(
        'docker',
        [
          'run', '--rm', '--user', '10001:10001',
          '-v', `${dockerOpsDir}:/probe:ro`,
          '-v', `${dedicatedFile.replace(/\\/g, '/')}:/run/lawoffice/restore-mode.env:ro`,
          '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
          '-e', 'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/tmp/sec-link.env',
          '--entrypoint', 'sh',
          PINNED_POSTGRES_IMAGE,
          '-c',
          'ln -sf /run/lawoffice/restore-mode.env /tmp/sec-link.env && . /probe/restore-mode-guard.sh && resolve_lawoffice_restore_mode',
        ],
        { env: buildIsolatedTestEnv({ forCompose: true }), encoding: 'utf8', timeout: 30_000, windowsHide: true }
      );
      expect(symlinkSecRes.status).not.toBe(0);
      expect(`${symlinkSecRes.stdout}\n${symlinkSecRes.stderr}`).toContain('UNREADABLE_RESTORE_MODE_FILE');

      expect(blockedChildMarkerHits).toBe(0);
      console.info(
        'R5_02_COMPOSE_MODE_PROOF',
        JSON.stringify({
          matrixCasesPerRole: cases.length,
          rolesVerified: ['app', 'worker'],
          blockedRuns,
          blockedChildMarkerHits,
          allowedControlHits,
          appEffectiveModes,
          workerEffectiveModes,
          prodOnlyConfigVerified: true,
          mergedConfigVerified: true,
          uid10001ReadabilityVerified: true,
          emptySecondaryRejected: true,
          symlinkSecondaryRejected: true,
          mixedSepComposeRejectedBeforeEntry: mixedSepComposeDiagnostic !== null,
        })
      );
    } finally {
      composeExec(
        mergedFiles,
        ['--profile', 'backup', '--profile', 'backup-prune', 'down', '--volumes', '--remove-orphans'],
        runtimeFile,
        dedicatedFile,
        undefined
      );
      fs.rmSync(r5Dir, { recursive: true, force: true });
    }
  }, 300_000);

  it('T19 R6-01: enforces identical default and explicit runtime RESTORE_MODE resolution across all five merged services and explicit standalone maintenance (Cases A-J)', () => {
    assertActiveDockerContextIsLocal();
    const r6Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r6-01-${process.pid}-${Date.now()}-`));
    const secretsDir = path.join(r6Dir, 'secrets');
    const envDir = path.join(r6Dir, 'envs');
    const binDir = path.join(r6Dir, 'bin');
    const markerDir = path.join(r6Dir, 'markers');
    const stageDir = path.join(r6Dir, 'stage');
    const storageDir = path.join(r6Dir, 'storage');
    for (const d of [secretsDir, envDir, binDir, markerDir, stageDir, storageDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    if (process.platform !== 'win32') {
      fs.chmodSync(markerDir, 0o777);
    }

    const secretNames = [
      'postgres_password.txt',
      'postgres_app_password.txt',
      'migrate_database_url.txt',
      'app_database_url.txt',
      'better_auth_secret.txt',
      'party_identity_encryption_key.txt',
      'party_identity_previous_keys.txt',
      'party_idempotency_secret.txt',
      'tunnel_token.txt',
      'restic_password.txt',
    ];
    for (const sName of secretNames) {
      const p = path.join(secretsDir, sName);
      fs.writeFileSync(p, `synthetic-${sName}\n`, 'utf8');
      if (process.platform !== 'win32') fs.chmodSync(p, 0o644);
    }

    const dedicatedFile = path.join(envDir, 'dedicated.env');
    const defaultRuntimeFile = path.join(envDir, 'default-prod.env');
    const normDefaultRuntime = defaultRuntimeFile.replace(/\\/g, '/');
    const normDedicated = dedicatedFile.replace(/\\/g, '/');
    const normBinDir = binDir.replace(/\\/g, '/');
    const normMarkerDir = markerDir.replace(/\\/g, '/');
    const dockerOpsDir = path.resolve(REPO_ROOT, 'ops/docker').replace(/\\/g, '/');
    const opsDir = path.resolve(REPO_ROOT, 'ops').replace(/\\/g, '/');
    const prodPath = path.resolve(REPO_ROOT, 'ops/docker-compose.prod.yml');
    const backupPath = path.resolve(REPO_ROOT, 'ops/docker-compose.backup.yml');
    const standalonePath = path.resolve(REPO_ROOT, 'ops/docker-compose.backup.standalone.yml');

    const writeEnv = (filePath: string, content: string) => {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        fs.rmSync(filePath, { recursive: true, force: true });
      }
      fs.writeFileSync(filePath, content, 'utf8');
      if (process.platform !== 'win32') fs.chmodSync(filePath, 0o644);
    };
    writeEnv(dedicatedFile, '# comment only\n');
    writeEnv(defaultRuntimeFile, 'RESTORE_MODE=true\n');

    // Harmless exit-97 canary executables (LF-only) recording tool, mode, and attempted arguments
    fs.writeFileSync(
      path.join(binDir, 'pg_dump'),
      '#!/bin/sh\n' +
        'printf "FAKE_PG_DUMP mode=%s args=%s\\n" "$RESTORE_MODE" "$*"\n' +
        'printf "tool=pg_dump\\nmode=%s\\nargs=%s\\n" "$RESTORE_MODE" "$*" > "/marker-out/pg-tools.hit"\n' +
        'exit 97\n',
      { encoding: 'utf8', mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binDir, 'restic'),
      '#!/bin/sh\n' +
        'printf "FAKE_RESTIC mode=%s args=%s\\n" "$RESTORE_MODE" "$*"\n' +
        'printf "tool=restic\\nmode=%s\\nargs=%s\\n" "$RESTORE_MODE" "$*" > "/marker-out/${MARKER_ROLE:-restic}.hit"\n' +
        'exit 97\n',
      { encoding: 'utf8', mode: 0o755 }
    );

    // Relocated copies of prod.yml and backup.yml replacing ONLY literal /etc/lawoffice/prod.env
    const relocatedProd = path.join(r6Dir, 'docker-compose.prod.yml');
    const relocatedBackup = path.join(r6Dir, 'docker-compose.backup.yml');
    fs.writeFileSync(relocatedProd, fs.readFileSync(prodPath, 'utf8').replaceAll('/etc/lawoffice/prod.env', normDefaultRuntime), 'utf8');
    fs.writeFileSync(relocatedBackup, fs.readFileSync(backupPath, 'utf8').replaceAll('/etc/lawoffice/prod.env', normDefaultRuntime), 'utf8');

    const mergedOverride = path.join(r6Dir, 'merged-override.yml');
    fs.writeFileSync(
      mergedOverride,
      [
        'services:',
        '  app:',
        '    user: "10001:10001"',
        '    entrypoint: ["/bin/sh", "/probe/entrypoint.sh"]',
        '    volumes:',
        `      - "${dockerOpsDir}:/probe:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  worker:',
        '    user: "10001:10001"',
        '    entrypoint: ["/bin/sh", "/probe/entrypoint.sh"]',
        '    volumes:',
        `      - "${dockerOpsDir}:/probe:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  pg-tools:',
        `    image: ${PINNED_POSTGRES_IMAGE}`,
        '    environment:',
        '      PATH: /probe-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '    volumes:',
        `      - "${normBinDir}:/probe-bin:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  restic-backup:',
        '    environment:',
        '      PATH: /probe-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '      MARKER_ROLE: restic-backup',
        '    volumes:',
        `      - "${normBinDir}:/probe-bin:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  restic-prune:',
        '    environment:',
        '      PATH: /probe-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '      MARKER_ROLE: restic-prune',
        '    volumes:',
        `      - "${normBinDir}:/probe-bin:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '',
      ].join('\n'),
      'utf8'
    );

    const standaloneCanaryOverride = path.join(r6Dir, 'standalone-canary-override.yml');
    fs.writeFileSync(
      standaloneCanaryOverride,
      [
        'services:',
        '  pg-tools:',
        `    image: ${PINNED_POSTGRES_IMAGE}`,
        '    environment:',
        '      PATH: /probe-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '    volumes:',
        `      - "${normBinDir}:/probe-bin:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  restic-backup:',
        '    environment:',
        '      PATH: /probe-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '      MARKER_ROLE: restic-backup',
        '    volumes:',
        `      - "${normBinDir}:/probe-bin:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '  restic-prune:',
        '    environment:',
        '      PATH: /probe-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '      MARKER_ROLE: restic-prune',
        '    volumes:',
        `      - "${normBinDir}:/probe-bin:ro"`,
        `      - "${normMarkerDir}:/marker-out:rw"`,
        '',
      ].join('\n'),
      'utf8'
    );

    const project = `t19-r601-${process.pid}-${Date.now()}`;
    const allRoles = ['app', 'worker', 'pg-tools', 'restic-backup', 'restic-prune'] as const;
    const appRoles = ['app', 'worker'] as const;
    const maintRoles = ['pg-tools', 'restic-backup', 'restic-prune'] as const;
    const normPath = (p: string) => {
      const n = p.replace(/\\/g, '/');
      return process.platform === 'win32' ? n.toLowerCase() : n;
    };

    const makeEnv = (opts: {
      dedicated?: string;
      runtimeEnv?: string; // undefined = unset, '' = explicitly empty
      shellRestore?: string;
    }) =>
      buildIsolatedTestEnv({
        forCompose: true,
        extra: {
          LAWOFFICE_RUNTIME_IMAGE: PINNED_POSTGRES_IMAGE,
          LAWOFFICE_MIGRATOR_IMAGE: 'lawoffice-dummy:test',
          LAWOFFICE_SECRETS_DIR: secretsDir,
          DOCUMENTS_STORAGE_DIR: storageDir,
          BACKUP_STAGE_DIR: stageDir,
          RESTIC_REPOSITORY: '/nonexistent',
          ...(opts.dedicated === undefined
            ? { LAWOFFICE_RESTORE_MODE_HOST_FILE: undefined }
            : { LAWOFFICE_RESTORE_MODE_HOST_FILE: opts.dedicated }),
          ...(opts.runtimeEnv === undefined
            ? { LAWOFFICE_ENV_FILE: undefined }
            : { LAWOFFICE_ENV_FILE: opts.runtimeEnv }),
          ...(opts.shellRestore === undefined
            ? { RESTORE_MODE: undefined }
            : { RESTORE_MODE: opts.shellRestore }),
        },
      });

    const runCompose = (
      files: string[],
      args: string[],
      envOpts: { dedicated?: string; runtimeEnv?: string; shellRestore?: string }
    ) => {
      const r = spawnSync(
        'docker',
        [
          'compose', '-p', project,
          '--project-directory', opsDir,
          ...files.flatMap((f) => ['-f', f]),
          '--profile', 'backup', '--profile', 'backup-prune',
          ...args,
        ],
        {
          cwd: REPO_ROOT,
          env: makeEnv(envOpts),
          encoding: 'utf8',
          timeout: 60_000,
          windowsHide: true,
        }
      );
      if (r.error) throw r.error;
      return r;
    };

    type RenderedCfg = {
      services: Record<
        string,
        {
          env_file?: Array<{ path?: string } | string>;
          environment?: Record<string, string>;
          volumes?: Array<{ source?: string; target?: string; read_only?: boolean }>;
        }
      >;
    };

    const getEnvMounts = (cfg: RenderedCfg, role: string) => {
      const vols = cfg.services[role]?.volumes ?? [];
      const primary = vols.find((v) => v.target === '/run/lawoffice/restore-mode.env');
      const secondary = vols.find((v) => v.target === '/run/lawoffice/env-restore-mode.env');
      return {
        primarySrc: primary?.source ?? '',
        primaryRo: primary?.read_only === true,
        secondarySrc: secondary?.source ?? '',
        secondaryRo: secondary?.read_only === true,
      };
    };

    const clearMarkers = () => {
      for (const f of fs.readdirSync(markerDir)) {
        fs.unlinkSync(path.join(markerDir, f));
      }
    };

    const sanitizeDiag = (text: string): string =>
      text
        .replace(/postgresql?:\/\/[^\s'"]+/gi, '[REDACTED_URL]')
        .replace(/\r?\n/g, ' | ')
        .trim()
        .slice(0, 260);

    const mergedExecFiles = [relocatedProd, relocatedBackup, mergedOverride];
    try {
      // 1. Render UNCHANGED production files with config --no-env-resolution --format json
      const rawMountSnapshots: Record<string, Record<string, { primary: string; secondary: string }>> = {};
      for (const [label, opts, expectPrimary, expectSecondary] of [
        ['A-unset', { dedicated: normDedicated, runtimeEnv: undefined }, normDedicated, '/etc/lawoffice/prod.env'],
        ['B-empty', { dedicated: normDedicated, runtimeEnv: '' }, normDedicated, '/etc/lawoffice/prod.env'],
        ['C-explicit', { dedicated: normDedicated, runtimeEnv: normDefaultRuntime }, normDedicated, normDefaultRuntime],
        ['I-default', { dedicated: undefined, runtimeEnv: undefined }, '/etc/lawoffice/prod.env', '/etc/lawoffice/prod.env'],
        ['I-explicit', { dedicated: undefined, runtimeEnv: normDefaultRuntime }, normDefaultRuntime, normDefaultRuntime],
      ] as const) {
        // Production alone
        const prodCfgRes = runCompose([prodPath], ['config', '--no-env-resolution', '--format', 'json'], opts);
        expect(prodCfgRes.status, `prod-only config ${label}: ${sanitizeDiag(prodCfgRes.stderr)}`).toBe(0);
        const prodCfg = JSON.parse(prodCfgRes.stdout) as RenderedCfg;
        for (const role of appRoles) {
          const m = getEnvMounts(prodCfg, role);
          expect(m.primaryRo, `prod-only ${label} ${role} primary ro`).toBe(true);
          expect(m.secondaryRo, `prod-only ${label} ${role} secondary ro`).toBe(true);
          expect(normPath(m.primarySrc), `prod-only ${label} ${role} primary`).toBe(normPath(expectPrimary));
          expect(normPath(m.secondarySrc), `prod-only ${label} ${role} secondary`).toBe(normPath(expectSecondary));
          expect((prodCfg.services[role]?.env_file ?? []).length, `prod-only ${label} ${role} env_file`).toBe(1);
        }

        // Merged production + backup (ALL FIVE services must agree!)
        const mergedCfgRes = runCompose([prodPath, backupPath], ['config', '--no-env-resolution', '--format', 'json'], opts);
        expect(mergedCfgRes.status, `merged config ${label}: ${sanitizeDiag(mergedCfgRes.stderr)}`).toBe(0);
        const mergedCfg = JSON.parse(mergedCfgRes.stdout) as RenderedCfg;
        rawMountSnapshots[label] = {};
        for (const role of allRoles) {
          const m = getEnvMounts(mergedCfg, role);
          expect(m.primaryRo, `merged ${label} ${role} primary ro`).toBe(true);
          expect(m.secondaryRo, `merged ${label} ${role} secondary ro`).toBe(true);
          expect(normPath(m.primarySrc), `merged ${label} ${role} primary`).toBe(normPath(expectPrimary));
          expect(normPath(m.secondarySrc), `merged ${label} ${role} secondary`).toBe(normPath(expectSecondary));
          if (role === 'pg-tools' || role === 'restic-backup' || role === 'restic-prune') {
            expect(mergedCfg.services[role]?.env_file, `merged ${label} ${role} must not set env_file`).toBeUndefined();
            expect(mergedCfg.services[role]?.environment?.BETTER_AUTH_SECRET, `${role} no auth secret`).toBeUndefined();
            expect(mergedCfg.services[role]?.environment?.PARTY_IDENTITY_ENCRYPTION_KEY, `${role} no enc key`).toBeUndefined();
          }
          rawMountSnapshots[label][role] = { primary: m.primarySrc, secondary: m.secondarySrc };
        }
      }

      // 2. Relocated execution equivalence check against unchanged raw config
      for (const [label, opts] of [
        ['A-unset', { dedicated: normDedicated, runtimeEnv: undefined }],
        ['B-empty', { dedicated: normDedicated, runtimeEnv: '' }],
        ['C-explicit', { dedicated: normDedicated, runtimeEnv: normDefaultRuntime }],
        ['I-default', { dedicated: undefined, runtimeEnv: undefined }],
        ['I-explicit', { dedicated: undefined, runtimeEnv: normDefaultRuntime }],
      ] as const) {
        const relocCfgRes = runCompose(mergedExecFiles, ['config', '--format', 'json'], opts);
        expect(relocCfgRes.status, `relocated config ${label}: ${sanitizeDiag(relocCfgRes.stderr)}`).toBe(0);
        const relocCfg = JSON.parse(relocCfgRes.stdout) as RenderedCfg;
        for (const role of allRoles) {
          const m = getEnvMounts(relocCfg, role);
          expect(m.primaryRo, `reloc ${label} ${role} primary ro`).toBe(true);
          expect(m.secondaryRo, `reloc ${label} ${role} secondary ro`).toBe(true);
          const expectedPrimary = rawMountSnapshots[label][role].primary.replaceAll('/etc/lawoffice/prod.env', normDefaultRuntime);
          const expectedSecondary = rawMountSnapshots[label][role].secondary.replaceAll('/etc/lawoffice/prod.env', normDefaultRuntime);
          expect(normPath(m.primarySrc), `reloc ${label} ${role} primary equiv`).toBe(normPath(expectedPrimary));
          expect(normPath(m.secondarySrc), `reloc ${label} ${role} secondary equiv`).toBe(normPath(expectedSecondary));
        }
      }

      // 3. Explicit standalone config checks (missing/empty HOST_FILE must fail closed; valid binds dedicated at both targets, zero prod.env)
      expect(fs.existsSync(standalonePath), 'ops/docker-compose.backup.standalone.yml must exist').toBe(true);
      const standaloneMissingRes = runCompose(
        [backupPath, standalonePath],
        ['config', '--no-env-resolution', '--format', 'json'],
        { dedicated: undefined, runtimeEnv: undefined }
      );
      expect(standaloneMissingRes.status, 'standalone missing HOST_FILE must fail').not.toBe(0);
      expect(standaloneMissingRes.stderr).toMatch(/LAWOFFICE_RESTORE_MODE_HOST_FILE/);

      const standaloneEmptyRes = runCompose(
        [backupPath, standalonePath],
        ['config', '--no-env-resolution', '--format', 'json'],
        { dedicated: '', runtimeEnv: undefined }
      );
      expect(standaloneEmptyRes.status, 'standalone empty HOST_FILE must fail').not.toBe(0);
      expect(standaloneEmptyRes.stderr).toMatch(/LAWOFFICE_RESTORE_MODE_HOST_FILE/);

      const standaloneOkCfgRes = runCompose(
        [backupPath, standalonePath],
        ['config', '--no-env-resolution', '--format', 'json'],
        { dedicated: normDedicated, runtimeEnv: undefined }
      );
      expect(standaloneOkCfgRes.status, `standalone valid config: ${sanitizeDiag(standaloneOkCfgRes.stderr)}`).toBe(0);
      const standaloneCfg = JSON.parse(standaloneOkCfgRes.stdout) as RenderedCfg;
      for (const role of maintRoles) {
        const m = getEnvMounts(standaloneCfg, role);
        expect(m.primaryRo, `standalone ${role} primary ro`).toBe(true);
        expect(m.secondaryRo, `standalone ${role} secondary ro`).toBe(true);
        expect(normPath(m.primarySrc), `standalone ${role} primary`).toBe(normPath(normDedicated));
        expect(normPath(m.secondarySrc), `standalone ${role} secondary`).toBe(normPath(normDedicated));
        expect(standaloneCfg.services[role]?.env_file, `standalone ${role} no env_file`).toBeUndefined();
      }
      expect(standaloneOkCfgRes.stdout).not.toContain('prod.env');

      // 4. Execution matrix Cases A-J across all applicable roles
      let appAllowedMarkerCount = 0;
      let workerAllowedMarkerCount = 0;
      let maintenanceAllowedHitCount = 0;
      let blockedRuns = 0;
      let blockedChildMarkerHits = 0;
      let blockedMaintenanceToolHits = 0;
      const perCaseSummary: Array<{
        caseId: string;
        role: string;
        status: number | null;
        outcome: string;
        markerCount: number;
      }> = [];

      const verifyAllowedArgs = (role: (typeof maintRoles)[number], markerText: string) => {
        expect(markerText, `${role} mode=false`).toContain('mode=false');
        if (role === 'pg-tools') {
          expect(markerText).toContain('tool=pg_dump');
          expect(markerText).toContain('args=-Fc --no-owner --no-privileges -f /stage/db.dump');
        } else if (role === 'restic-backup') {
          expect(markerText).toContain('tool=restic');
          expect(markerText).toContain('args=backup /backup-bundle');
        } else {
          expect(markerText).toContain('tool=restic');
          expect(markerText).toContain('args=forget --host lawoffice-default-prod --tag backup-set:lawoffice-default:prod:primary --group-by host --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune');
        }
      };

      const runRole = (
        files: string[],
        role: (typeof allRoles)[number],
        envOpts: { dedicated?: string; runtimeEnv?: string; shellRestore?: string },
        directRestore?: string
      ) => {
        clearMarkers();
        const args = ['run', '--rm', '--no-deps', '--pull', 'never'];
        if (directRestore !== undefined) {
          args.push('-e', `RESTORE_MODE=${directRestore}`);
        }
        if (role === 'app' || role === 'worker') {
          args.push(
            role,
            'sh',
            '-c',
            `printf '%s' "$RESTORE_MODE" > "/marker-out/${role}.hit" && printf 'EFFECTIVE=%s\\n' "$RESTORE_MODE"`
          );
        } else if (role === 'restic-backup') {
          args.push(role, 'backup', '/backup-bundle');
        } else {
          args.push(role);
        }
        const r = runCompose(files, args, envOpts);
        const markers = fs.readdirSync(markerDir);
        const markerText = markers.length === 1 ? fs.readFileSync(path.join(markerDir, markers[0]), 'utf8') : '';
        return { res: r, markers, markerText };
      };

      type CaseSpec = {
        caseId: string;
        files?: string[];
        roles?: ReadonlyArray<(typeof allRoles)[number]>;
        dedicatedContent?: string; // undefined => omit LAWOFFICE_RESTORE_MODE_HOST_FILE
        runtimeContent?: string; // ignored when runtimeKind !== 'file'
        runtimeKind?: 'file' | 'missing' | 'dir';
        runtimeEnvOpt: 'unset' | 'empty' | 'explicit';
        shellRestore?: string;
        directRestore?: string;
        expectApp?: { allow: true; mode: 'true' | 'false' } | { allow: false; codeRe: RegExp; directGuardCode?: string };
        expectMaint: { allow: true } | { allow: false; codeRe: RegExp; directGuardCode?: string };
      };

      const matrix: CaseSpec[] = [
        // A — original R6-01 failure
        {
          caseId: 'A-unset-default-true',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: true, mode: 'true' },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_ACTIVE/ },
        },
        // B — explicitly empty LAWOFFICE_ENV_FILE
        {
          caseId: 'B-empty-default-true',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'empty',
          expectApp: { allow: true, mode: 'true' },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_ACTIVE/ },
        },
        // C — explicit control
        {
          caseId: 'C-explicit-true',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'explicit',
          expectApp: { allow: true, mode: 'true' },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_ACTIVE/ },
        },
        // D — inactive controls (default false + explicit false)
        {
          caseId: 'D1-unset-default-false',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=false\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: true, mode: 'false' },
          expectMaint: { allow: true },
        },
        {
          caseId: 'D2-explicit-false',
          dedicatedContent: 'RESTORE_MODE=false\n',
          runtimeContent: 'RESTORE_MODE=false\n',
          runtimeEnvOpt: 'explicit',
          expectApp: { allow: true, mode: 'false' },
          expectMaint: { allow: true },
        },
        // E — disagreement both directions
        {
          caseId: 'E1-dedicated-false-default-true',
          dedicatedContent: 'RESTORE_MODE=false\n',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
        },
        {
          caseId: 'E2-dedicated-true-default-false',
          dedicatedContent: 'RESTORE_MODE=true\n',
          runtimeContent: 'RESTORE_MODE=false\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
        },
        // F — duplicates (contradictory, same-value, mixed colon/equal)
        {
          caseId: 'F1-dup-true-false',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\nRESTORE_MODE=false\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /CONTRADICTORY_RESTORE_MODE/ },
          expectMaint: { allow: false, codeRe: /CONTRADICTORY_RESTORE_MODE/ },
        },
        {
          caseId: 'F2-dup-same-true-true',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\nRESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /CONTRADICTORY_RESTORE_MODE/ },
          expectMaint: { allow: false, codeRe: /CONTRADICTORY_RESTORE_MODE/ },
        },
        {
          caseId: 'F3-dup-mixed-eq-colon',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=false\nRESTORE_MODE: true\n',
          runtimeEnvOpt: 'unset',
          expectApp: {
            allow: false,
            codeRe: /CONTRADICTORY_RESTORE_MODE|env|parse|syntax|invalid|variable|RESTORE_MODE/i,
            directGuardCode: 'CONTRADICTORY_RESTORE_MODE',
          },
          expectMaint: { allow: false, codeRe: /CONTRADICTORY_RESTORE_MODE/ },
        },
        // G — invalid, missing, non-regular (directory)
        {
          caseId: 'G1-malformed',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=maybe\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /INVALID_RESTORE_MODE/ },
          expectMaint: { allow: false, codeRe: /INVALID_RESTORE_MODE/ },
        },
        {
          caseId: 'G2-missing-runtime',
          dedicatedContent: '# no setting\n',
          runtimeKind: 'missing',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /UNREADABLE_RESTORE_MODE_FILE|not found|no such file|couldn't find env file|does not exist/i },
          expectMaint: { allow: false, codeRe: /UNREADABLE_RESTORE_MODE_FILE|not found|no such file|bind source/i },
        },
        {
          caseId: 'G3-directory-runtime',
          dedicatedContent: '# no setting\n',
          runtimeKind: 'dir',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: false, codeRe: /UNREADABLE_RESTORE_MODE_FILE|is a directory|not a regular|env file|read/i },
          expectMaint: { allow: false, codeRe: /UNREADABLE_RESTORE_MODE_FILE/ },
        },
        // H — masked inputs (direct override & forwarded shell override)
        {
          caseId: 'H1-default-true-direct-false',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          directRestore: 'false',
          expectApp: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
        },
        {
          caseId: 'H2-default-true-shell-false',
          dedicatedContent: '# no setting\n',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          shellRestore: 'false',
          expectApp: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_CONFLICT/ },
        },
        // I — no dedicated path (HOST_FILE unset)
        {
          caseId: 'I1-no-dedicated-default-true',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: true, mode: 'true' },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_ACTIVE/ },
        },
        {
          caseId: 'I2-no-dedicated-default-false',
          runtimeContent: 'RESTORE_MODE=false\n',
          runtimeEnvOpt: 'unset',
          expectApp: { allow: true, mode: 'false' },
          expectMaint: { allow: true },
        },
        {
          caseId: 'I3-no-dedicated-explicit-true',
          runtimeContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'explicit',
          expectApp: { allow: true, mode: 'true' },
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_ACTIVE/ },
        },
        {
          caseId: 'I4-no-dedicated-explicit-false',
          runtimeContent: 'RESTORE_MODE=false\n',
          runtimeEnvOpt: 'explicit',
          expectApp: { allow: true, mode: 'false' },
          expectMaint: { allow: true },
        },
        // J — explicit standalone overlay (no prod.yml, no production runtime file)
        {
          caseId: 'J1-standalone-true',
          files: [backupPath, standalonePath, standaloneCanaryOverride],
          roles: maintRoles,
          dedicatedContent: 'RESTORE_MODE=true\n',
          runtimeEnvOpt: 'unset',
          expectMaint: { allow: false, codeRe: /RESTORE_MODE_ACTIVE/ },
        },
        {
          caseId: 'J2-standalone-false',
          files: [backupPath, standalonePath, standaloneCanaryOverride],
          roles: maintRoles,
          dedicatedContent: 'RESTORE_MODE=false\n',
          runtimeEnvOpt: 'unset',
          expectMaint: { allow: true },
        },
        {
          caseId: 'J3-standalone-invalid',
          files: [backupPath, standalonePath, standaloneCanaryOverride],
          roles: maintRoles,
          dedicatedContent: 'RESTORE_MODE=maybe\n',
          runtimeEnvOpt: 'unset',
          expectMaint: { allow: false, codeRe: /INVALID_RESTORE_MODE/ },
        },
      ];

      for (const tc of matrix) {
        const files = tc.files ?? mergedExecFiles;
        const roles = tc.roles ?? allRoles;
        const dedicatedOpt = tc.dedicatedContent === undefined ? undefined : normDedicated;
        if (tc.dedicatedContent !== undefined) {
          writeEnv(dedicatedFile, tc.dedicatedContent);
        }
        const runtimeKind = tc.runtimeKind ?? 'file';
        if (tc.files === undefined) {
          if (runtimeKind === 'file') {
            writeEnv(defaultRuntimeFile, tc.runtimeContent ?? 'RESTORE_MODE=false\n');
          } else if (runtimeKind === 'missing') {
            if (fs.existsSync(defaultRuntimeFile)) {
              fs.rmSync(defaultRuntimeFile, { recursive: true, force: true });
            }
          } else if (runtimeKind === 'dir') {
            if (fs.existsSync(defaultRuntimeFile)) {
              fs.rmSync(defaultRuntimeFile, { recursive: true, force: true });
            }
            fs.mkdirSync(defaultRuntimeFile, { recursive: true });
          }
        }
        const runtimeEnv =
          tc.runtimeEnvOpt === 'unset' ? undefined : tc.runtimeEnvOpt === 'empty' ? '' : normDefaultRuntime;

        for (const role of roles) {
          // For G2 (missing), Docker Desktop may auto-create an empty directory on bind-mount; remove before each run
          if (runtimeKind === 'missing' && fs.existsSync(defaultRuntimeFile)) {
            fs.rmSync(defaultRuntimeFile, { recursive: true, force: true });
          }
          const { res, markers, markerText } = runRole(
            files,
            role,
            { dedicated: dedicatedOpt, runtimeEnv, shellRestore: tc.shellRestore },
            tc.directRestore
          );
          const combined = `${res.stdout}\n${res.stderr}`;
          const isApp = role === 'app' || role === 'worker';
          if (isApp) {
            const spec = tc.expectApp!;
            if (spec.allow) {
              expect(res.status, `${tc.caseId} ${role}: ${sanitizeDiag(combined)}`).toBe(0);
              expect(markers.length, `${tc.caseId} ${role} marker count`).toBe(1);
              expect(markerText, `${tc.caseId} ${role} mode`).toBe(spec.mode);
              expect(res.stdout, `${tc.caseId} ${role} stdout`).toContain(`EFFECTIVE=${spec.mode}`);
              if (role === 'app') appAllowedMarkerCount += 1;
              else workerAllowedMarkerCount += 1;
              perCaseSummary.push({ caseId: tc.caseId, role, status: res.status, outcome: `ALLOWED:${spec.mode}`, markerCount: markers.length });
            } else {
              expect(res.status, `${tc.caseId} ${role} must fail`).not.toBe(0);
              expect(markers.length, `${tc.caseId} ${role} child must not run`).toBe(0);
              expect(combined, `${tc.caseId} ${role} diagnostic`).toMatch(spec.codeRe);
              blockedRuns += 1;
              blockedChildMarkerHits += markers.length;
              perCaseSummary.push({ caseId: tc.caseId, role, status: res.status, outcome: 'BLOCKED', markerCount: markers.length });
            }
          } else {
            const spec = tc.expectMaint;
            if (spec.allow) {
              expect(res.status, `${tc.caseId} ${role} canary exit 97: ${sanitizeDiag(combined)}`).toBe(97);
              expect(markers.length, `${tc.caseId} ${role} hit count`).toBe(1);
              verifyAllowedArgs(role, markerText);
              maintenanceAllowedHitCount += 1;
              perCaseSummary.push({ caseId: tc.caseId, role, status: res.status, outcome: 'ALLOWED_CANARY_97', markerCount: markers.length });
            } else {
              expect(res.status, `${tc.caseId} ${role} must fail`).not.toBe(0);
              expect(markers.length, `${tc.caseId} ${role} fake tool must not execute`).toBe(0);
              expect(combined, `${tc.caseId} ${role} diagnostic`).toMatch(spec.codeRe);
              blockedRuns += 1;
              blockedMaintenanceToolHits += markers.length;
              perCaseSummary.push({ caseId: tc.caseId, role, status: res.status, outcome: 'BLOCKED', markerCount: markers.length });
            }
          }
          // Cleanup any directory Docker auto-created for missing-file probe
          if (runtimeKind === 'missing' && fs.existsSync(defaultRuntimeFile)) {
            fs.rmSync(defaultRuntimeFile, { recursive: true, force: true });
          }
        }
      }

      // Direct guard checks for F3 (mixed colon/eq), G3 (symlink), and G4 (unreadable mode 0000 as UID 10001)
      writeEnv(dedicatedFile, '# no setting\n');
      writeEnv(defaultRuntimeFile, 'RESTORE_MODE=false\nRESTORE_MODE: true\n');
      const f3Guard = spawnSync(
        'docker',
        [
          'run', '--rm', '--user', '10001:10001',
          '-v', `${dockerOpsDir}:/probe:ro`,
          '-v', `${normDedicated}:/run/lawoffice/restore-mode.env:ro`,
          '-v', `${normDefaultRuntime}:/run/lawoffice/env-restore-mode.env:ro`,
          '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
          '-e', 'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/run/lawoffice/env-restore-mode.env',
          '--entrypoint', 'sh', PINNED_POSTGRES_IMAGE,
          '-c', '. /probe/restore-mode-guard.sh && resolve_lawoffice_restore_mode',
        ],
        { env: buildIsolatedTestEnv({ forCompose: true }), encoding: 'utf8', timeout: 30_000, windowsHide: true }
      );
      expect(f3Guard.status).not.toBe(0);
      expect(`${f3Guard.stdout}\n${f3Guard.stderr}`).toContain('CONTRADICTORY_RESTORE_MODE');

      const g4Unreadable = spawnSync(
        'docker',
        [
          'run', '--rm', '--user', '10001:10001',
          '-v', `${dockerOpsDir}:/probe:ro`,
          '-v', `${normDedicated}:/run/lawoffice/restore-mode.env:ro`,
          '-e', 'LAWOFFICE_SERVICE_ROLE=app',
          '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
          '-e', 'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/tmp/unreadable-runtime.env',
          '--entrypoint', 'sh', PINNED_POSTGRES_IMAGE,
          '-c', 'printf "RESTORE_MODE=true\\n" > /tmp/unreadable-runtime.env && chmod 0000 /tmp/unreadable-runtime.env && /bin/sh /probe/entrypoint.sh sh -c "echo CHILD_RAN"',
        ],
        { env: buildIsolatedTestEnv({ forCompose: true }), encoding: 'utf8', timeout: 30_000, windowsHide: true }
      );
      expect(g4Unreadable.status).not.toBe(0);
      expect(`${g4Unreadable.stdout}\n${g4Unreadable.stderr}`).toContain('UNREADABLE_RESTORE_MODE_FILE');
      expect(g4Unreadable.stdout).not.toContain('CHILD_RAN');

      const g4MaintUnreadable = spawnSync(
        'docker',
        [
          'run', '--rm', '--user', '10001:10001',
          '-v', `${dockerOpsDir}:/probe:ro`,
          '-v', `${normDedicated}:/run/lawoffice/restore-mode.env:ro`,
          '-e', 'LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env',
          '-e', 'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/tmp/unreadable-runtime.env',
          '--entrypoint', 'sh', PINNED_POSTGRES_IMAGE,
          '-c', 'printf "RESTORE_MODE=true\\n" > /tmp/unreadable-runtime.env && chmod 0000 /tmp/unreadable-runtime.env && . /probe/restore-mode-guard.sh && resolve_lawoffice_restore_mode --require-file --block-if-active "RESTORE_MODE_ACTIVE" && echo TOOL_RAN',
        ],
        { env: buildIsolatedTestEnv({ forCompose: true }), encoding: 'utf8', timeout: 30_000, windowsHide: true }
      );
      expect(g4MaintUnreadable.status).not.toBe(0);
      expect(`${g4MaintUnreadable.stdout}\n${g4MaintUnreadable.stderr}`).toContain('UNREADABLE_RESTORE_MODE_FILE');
      expect(g4MaintUnreadable.stdout).not.toContain('TOOL_RAN');

      expect(blockedChildMarkerHits).toBe(0);
      expect(blockedMaintenanceToolHits).toBe(0);

      console.info(
        'R6_01_COMPOSE_DEFAULTS_PROOF',
        JSON.stringify({
          configVariantsVerified: ['prod-only', 'merged-prod-backup', 'standalone'],
          casesVerified: matrix.length,
          caseIds: matrix.map((m) => m.caseId),
          appAllowedMarkerCount,
          workerAllowedMarkerCount,
          maintenanceAllowedHitCount,
          blockedRuns,
          blockedChildMarkerHits,
          blockedMaintenanceToolHits,
          standaloneMissingHostFileRejected: true,
          standaloneEmptyHostFileRejected: true,
          standaloneVerified: true,
          directF3GuardRejected: true,
          directG4UnreadableAppRejected: true,
          directG4UnreadableMaintRejected: true,
          totalRoleExecutions: perCaseSummary.length,
        })
      );
    } finally {
      runCompose(mergedExecFiles, ['down', '--volumes', '--remove-orphans'], {
        dedicated: normDedicated,
        runtimeEnv: normDefaultRuntime,
      });
      fs.rmSync(r6Dir, { recursive: true, force: true });
    }
  }, 360_000);

  it('T19 R7-01: direct Node host commands inspect literal /etc/lawoffice/prod.env in isolated Linux container across Cases A-G', async () => {
    assertActiveDockerContextIsLocal();
    const PINNED_NODE_IMAGE = verificationImage(
      'public.ecr.aws/docker/library/node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68'
    );

    // Ensure pinned digest Node image is available locally (pull explicitly if absent on fresh CI runner; never use --pull always)
    const imgCheck = spawnSync('docker', ['image', 'inspect', PINNED_NODE_IMAGE], {
      env: buildIsolatedTestEnv(),
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    if (imgCheck.status !== 0) {
      const pullRes = spawnSync('docker', ['pull', PINNED_NODE_IMAGE], {
        env: buildIsolatedTestEnv(),
        encoding: 'utf8',
        timeout: 180_000,
        windowsHide: true,
      });
      expect(pullRes.status, `failed to pull pinned Node image: ${pullRes.stderr}`).toBe(0);
    }

    // Verify package.json entry points match the scripts tested below
    const pkg = JSON.parse(fs.readFileSync(path.resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['ops:backup']).toBe('node ops/scripts/run-backup.mjs');
    expect(pkg.scripts['ops:backup:retention']).toBe('node ops/scripts/run-retention.mjs');
    expect(pkg.scripts['ops:restore']).toBe('node ops/scripts/run-restore.mjs');

    const r7Dir = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t19-r7-01-${process.pid}-${Date.now()}-`));
    createdTempDirs.push(r7Dir);

    const scriptsHostDir = path.resolve(REPO_ROOT, 'ops/scripts').replace(/\\/g, '/');
    const nodeModulesHostDir = path.resolve(REPO_ROOT, 'node_modules').replace(/\\/g, '/');
    const preloadHostPath = path.join(r7Dir, 'r7-preload.mjs');
    const runnerHostPath = path.join(r7Dir, 'r7-fn-runner.mjs');
    const extraDir = path.join(r7Dir, 'extra-env');
    fs.mkdirSync(extraDir, { recursive: true });

    const writeFixture = (dirPath: string, name: string, content: string): string => {
      const p = path.join(dirPath, name);
      fs.writeFileSync(p, content, 'utf8');
      if (process.platform !== 'win32') fs.chmodSync(p, 0o644);
      return p;
    };

    writeFixture(extraDir, 'comment.env', '# comment only\n');
    writeFixture(extraDir, 'false.env', 'RESTORE_MODE=false\n');
    writeFixture(extraDir, 'true.env', 'RESTORE_MODE=true\n');
    writeFixture(extraDir, 'custom-false.env', 'RESTORE_MODE=false\n');
    writeFixture(extraDir, 'custom-true.env', 'RESTORE_MODE=true\n');

    // --import preload installed BEFORE any CLI module loads; intercepts every child_process.spawnSync call
    fs.writeFileSync(
      preloadHostPath,
      [
        "import cp from 'node:child_process';",
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const logPath = process.env.R7_CALL_LOG;',
        "if (!logPath) { process.stderr.write('R7_PRELOAD_MISSING_LOG\\n'); process.exit(96); }",
        'const calls = [];',
        'const flush = () => fs.writeFileSync(logPath, JSON.stringify(calls), "utf8");',
        'flush();',
        'cp.spawnSync = (cmd, args = []) => {',
        '  const argv = Array.isArray(args) ? args.map(String) : [];',
        '  const isVersion = String(cmd) === "restic" && argv.length === 1 && (argv[0] === "--version" || argv[0] === "version");',
        '  const getArgVal = (flag) => { const idx = argv.indexOf(flag); return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null; };',
        '  calls.push({',
        '    cmd: String(cmd),',
        '    args: argv,',
        '    isVersion,',
        '    isSnapshots: argv.includes("snapshots"),',
        '    isForget: argv.includes("forget"),',
        '    isPrune: argv.includes("forget") && argv.includes("--prune"),',
        '    isDryRun: argv.includes("forget") && argv.includes("--dry-run"),',
        '    host: getArgVal("--host"),',
        '    tag: getArgVal("--tag"),',
        '    keepDaily: getArgVal("--keep-daily"),',
        '    keepWeekly: getArgVal("--keep-weekly"),',
        '    keepMonthly: getArgVal("--keep-monthly"),',
        '  });',
        '  flush();',
        '  if (isVersion) return { status: 0, stdout: "restic 0.17.3 synthetic", stderr: "", pid: 1, output: [null, "", ""], signal: null };',
        '  return { status: 0, stdout: "[]", stderr: "", pid: 1, output: [null, "[]", ""], signal: null };',
        '};',
        'syncBuiltinESMExports();',
        '',
      ].join('\n'),
      'utf8'
    );

    // Helper script to exercise the 4 exported operations directly inside a fresh Node process
    fs.writeFileSync(
      runnerHostPath,
      [
        "import { runCoordinatedBackup } from '/scripts/run-backup.mjs';",
        "import { runRetentionPolicy } from '/scripts/run-retention.mjs';",
        "import { runCleanRestore, certifyRestoredEnvironment } from '/scripts/run-restore.mjs';",
        'const op = process.argv[2];',
        'try {',
        '  if (op === "backup") {',
        '    await runCoordinatedBackup({ databaseUrl: "postgresql://invalid", storageRoot: "/tmp/nonexistent-storage", resticRepo: "/nonexistent", resticPassword: "synthetic" });',
        '  } else if (op === "retention") {',
        '    runRetentionPolicy({ resticRepo: "/nonexistent", resticPassword: "synthetic", dryRun: true });',
        '  } else if (op === "restore") {',
        '    await runCleanRestore({ targetDbUrl: "postgresql://invalid", sourceDbUrl: "postgresql://invalid", targetStorageRoot: "/tmp/nonexistent-restore", resticRepo: "/nonexistent", resticPassword: "synthetic" });',
        '  } else if (op === "certify") {',
        '    await certifyRestoredEnvironment({ targetDbUrl: "postgresql://invalid", drillId: "unused-r7", observedVerification: {} });',
        '  } else {',
        '    throw new Error("UNKNOWN_OP");',
        '  }',
        '  process.exit(0);',
        '} catch (err) {',
        '  process.stderr.write((err instanceof Error ? err.message : String(err)) + "\\n");',
        '  process.exit(1);',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    // Create isolated read-only fixture dirs for active, inactive, and comment-only prod.env
    const etcActive = path.join(r7Dir, 'etc-active');
    const etcInactive = path.join(r7Dir, 'etc-inactive');
    const etcComment = path.join(r7Dir, 'etc-comment');
    for (const d of [etcActive, etcInactive, etcComment]) fs.mkdirSync(d, { recursive: true });
    writeFixture(etcActive, 'prod.env', 'RESTORE_MODE=true\n');
    writeFixture(etcInactive, 'prod.env', 'RESTORE_MODE=false\n');
    writeFixture(etcComment, 'prod.env', '# comment only\n');

    type InterceptedCall = {
      cmd: string;
      args: string[];
      isVersion: boolean;
      isSnapshots: boolean;
      isForget: boolean;
      isPrune: boolean;
      isDryRun: boolean;
      host: string | null;
      tag: string | null;
      keepDaily: string | null;
      keepWeekly: string | null;
      keepMonthly: string | null;
    };

    type ProbeResult = {
      exitStatus: number | null;
      stdout: string;
      stderr: string;
      calls: InterceptedCall[];
      preloadInitialized: boolean;
    };

    const runLinuxProbe = (opts: {
      etcMode: 'active' | 'inactive' | 'comment' | 'none' | 'tmpfs';
      shellSetup?: string;
      nodeArgs: string[];
      env?: Record<string, string>;
      mountNodeModules?: boolean;
      cwd?: string;
    }): ProbeResult => {
      const dockerArgs = [
        'run', '--pull', 'never', '--network', 'none', '--read-only', '--rm',
        '--user', '10001:10001',
        '--cap-drop', 'ALL',
        '--tmpfs', '/tmp:rw,uid=10001,gid=10001,mode=0755',
        '-v', `${scriptsHostDir}:/scripts:ro`,
        '-v', `${extraDir.replace(/\\/g, '/')}:/extra:ro`,
        '-v', `${preloadHostPath.replace(/\\/g, '/')}:/preload.mjs:ro`,
        '-v', `${runnerHostPath.replace(/\\/g, '/')}:/fn-runner.mjs:ro`,
      ];
      if (opts.mountNodeModules !== false) {
        dockerArgs.push('-v', `${nodeModulesHostDir}:/node_modules:ro`);
      }
      if (opts.etcMode === 'active') {
        dockerArgs.push('-v', `${etcActive.replace(/\\/g, '/')}:/etc/lawoffice:ro`);
      } else if (opts.etcMode === 'inactive') {
        dockerArgs.push('-v', `${etcInactive.replace(/\\/g, '/')}:/etc/lawoffice:ro`);
      } else if (opts.etcMode === 'comment') {
        dockerArgs.push('-v', `${etcComment.replace(/\\/g, '/')}:/etc/lawoffice:ro`);
      } else if (opts.etcMode === 'tmpfs') {
        dockerArgs.push('--tmpfs', '/etc/lawoffice:rw,uid=10001,gid=10001,mode=0755');
      }

      // Narrow container env; NODE_ENV intentionally omitted to prove no NODE_ENV assumption
      dockerArgs.push(
        '-e', 'R7_CALL_LOG=/tmp/r7-calls.json',
        '-e', 'RESTIC_REPOSITORY=/nonexistent',
        '-e', 'RESTIC_PASSWORD=synthetic',
        '-e', 'DATABASE_URL_FILE=/no/sentinel',
        '-e', 'RESTORE_DATABASE_URL_FILE=/no/sentinel',
        '-e', 'SOURCE_DATABASE_URL_FILE=/no/sentinel',
        '-e', 'KEY_ESCROW_PASSPHRASE_FILE=/no/sentinel'
      );
      if (opts.env) {
        for (const [k, v] of Object.entries(opts.env)) {
          dockerArgs.push('-e', `${k}=${v}`);
        }
      }
      const workdir = opts.cwd ?? '/tmp';
      const innerCmd = [
        opts.shellSetup ? `(${opts.shellSetup}) || exit 95` : '',
        `cd ${workdir}`,
        'node --import /preload.mjs ' + opts.nodeArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' '),
        'rc=$?',
        'if [ -f /tmp/r7-calls.json ]; then printf "\\n__R7_CALLS__=%s\\n" "$(cat /tmp/r7-calls.json)"; else printf "\\n__R7_CALLS__=MISSING\\n"; fi',
        'exit $rc',
      ]
        .filter(Boolean)
        .join('; ');

      dockerArgs.push('--entrypoint', '/bin/sh', PINNED_NODE_IMAGE, '-c', innerCmd);

      // Poison ambient parent env in test process; buildIsolatedTestEnv must exclude all ambient vars
      const r = spawnSync('docker', dockerArgs, {
        env: buildIsolatedTestEnv({
          baseEnv: {
            ...process.env,
            RESTIC_REPOSITORY: 's3:https://ambient-poison.invalid/bucket',
            RESTIC_PRUNE_REPOSITORY: 's3:https://ambient-poison.invalid/prune',
            AWS_ACCESS_KEY_ID: 'AMBIENTPOISON',
            LAWOFFICE_ENV_FILE: '/ambient/poison.env',
            RESTORE_MODE: 'false',
          },
        }),
        encoding: 'utf8',
        timeout: 45_000,
        windowsHide: true,
      });
      if (r.error) throw r.error;
      const combinedOut = r.stdout ?? '';
      expect(r.status, `container setup failed (rc=95): ${r.stderr}`).not.toBe(95);
      const markerIdx = combinedOut.lastIndexOf('\n__R7_CALLS__=');
      expect(markerIdx, `probe missing call-log marker: ${r.stderr}`).toBeGreaterThanOrEqual(0);
      const rawCalls = combinedOut.slice(markerIdx + '\n__R7_CALLS__='.length).trim();
      const stdout = combinedOut.slice(0, markerIdx);
      const preloadInitialized = rawCalls !== 'MISSING';
      expect(preloadInitialized, `preload failed to initialize: ${r.stderr}`).toBe(true);
      const calls = JSON.parse(rawCalls) as InterceptedCall[];
      return {
        exitStatus: r.status,
        stdout,
        stderr: r.stderr ?? '',
        calls,
        preloadInitialized,
      };
    };

    const caseOutcomes: Array<{ caseId: string; op: string; effective: string; exit: number | null; calls: number; prunes: number; dryRuns: number }> = [];
    let blockedToolCalls = 0;
    let totalInterceptedPrunes = 0;
    let totalInterceptedDryRuns = 0;
    const assertAndRecord = (
      caseId: string,
      op: string,
      effective: string,
      res: ProbeResult,
      expectation: {
        exitNonZero: boolean;
        diagContains: string;
        exactCalls: number;
        exactPrunes?: number;
        exactDryRuns?: number;
      }
    ) => {
      const combined = `${res.stdout}\n${res.stderr}`;
      if (expectation.exitNonZero) {
        expect(res.exitStatus, `${caseId}: expected non-zero exit (${combined})`).not.toBe(0);
      } else {
        expect(res.exitStatus, `${caseId}: expected exit 0 (${combined})`).toBe(0);
      }
      if (expectation.diagContains) {
        expect(combined, `${caseId}: diagnostic`).toContain(expectation.diagContains);
      }
      expect(res.calls.length, `${caseId}: intercepted tool calls`).toBe(expectation.exactCalls);
      const prunes = res.calls.filter((c) => c.isPrune).length;
      const dryRuns = res.calls.filter((c) => c.isDryRun).length;
      if (expectation.exactPrunes !== undefined) {
        expect(prunes, `${caseId}: prune count`).toBe(expectation.exactPrunes);
      }
      if (expectation.exactDryRuns !== undefined) {
        expect(dryRuns, `${caseId}: dry-run count`).toBe(expectation.exactDryRuns);
      }
      if (expectation.exactCalls === 0) blockedToolCalls += res.calls.length;
      totalInterceptedPrunes += prunes;
      totalInterceptedDryRuns += dryRuns;
      caseOutcomes.push({
        caseId,
        op,
        effective,
        exit: res.exitStatus,
        calls: res.calls.length,
        prunes,
        dryRuns,
      });
    };

    // --- Case A: Default active (/etc/lawoffice/prod.env = true, no LAWOFFICE_ENV_FILE) ---
    assertAndRecord('A1-retention-no-args', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0, exactPrunes: 0, exactDryRuns: 0 });
    assertAndRecord('A2-retention-live-flag', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/scripts/run-retention.mjs', '--dry-run=false'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0, exactPrunes: 0, exactDryRuns: 0 });
    assertAndRecord('A3-retention-dry-run', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/scripts/run-retention.mjs', '--dry-run'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0, exactPrunes: 0, exactDryRuns: 0 });
    assertAndRecord('A4-backup-no-exports', 'backup-cli', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/scripts/run-backup.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('A5-restore-no-exports', 'restore-cli', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/scripts/run-restore.mjs'] }), { exitNonZero: true, diagContains: '/no/sentinel', exactCalls: 0 });
    assertAndRecord('A6-retention-explicit-default', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_ENV_FILE: '/etc/lawoffice/prod.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('A7-retention-direct-true', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', env: { RESTORE_MODE: 'true' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });

    // --- Case B: Additional sources & conflicts ---
    assertAndRecord('B1-dedicated-comment-plus-default-true', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: '/extra/comment.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('B2-dedicated-false-vs-default-true', 'retention-cli', 'conflict', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: '/extra/false.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_CONFLICT', exactCalls: 0 });
    assertAndRecord('B3-mounted-false-vs-default-true', 'retention-cli', 'conflict', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_RESTORE_MODE_FILE: '/extra/false.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_CONFLICT', exactCalls: 0 });
    assertAndRecord('B4-direct-false-vs-default-true', 'retention-cli', 'conflict', runLinuxProbe({ etcMode: 'active', env: { RESTORE_MODE: 'false' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_CONFLICT', exactCalls: 0 });
    assertAndRecord('B5-forwarded-false-vs-default-true', 'retention-cli', 'conflict', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_SHELL_RESTORE_MODE: 'false' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_CONFLICT', exactCalls: 0 });
    assertAndRecord('B6-reverse-dedicated-true-vs-default-false', 'retention-cli', 'conflict', runLinuxProbe({ etcMode: 'inactive', env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: '/extra/true.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_CONFLICT', exactCalls: 0 });
    assertAndRecord('B7-matching-true', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: '/extra/true.env', RESTORE_MODE: 'true' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });

    // --- Case C: Explicit selection, physical alias & late conflict ---
    const c1 = runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_ENV_FILE: '/extra/custom-false.env' }, nodeArgs: ['/scripts/run-retention.mjs', '--dry-run'] });
    assertAndRecord('C1-custom-false-replaces-default-true', 'retention-cli', 'inactive', c1, { exitNonZero: false, diagContains: '"dryRun": true', exactCalls: 3, exactPrunes: 0, exactDryRuns: 1 });
    assertAndRecord('C2-custom-true-replaces-default-false', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'inactive', env: { LAWOFFICE_ENV_FILE: '/extra/custom-true.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('C3-repeated-same-path', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_ENV_FILE: '/etc/lawoffice/prod.env', LAWOFFICE_RESTORE_MODE_FILE: '/etc/lawoffice/prod.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('C4-hardlink-alias', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=true\\n" > /etc/lawoffice/prod.env && ln /etc/lawoffice/prod.env /etc/lawoffice/prod-link.env', env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: '/etc/lawoffice/prod-link.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('C5-late-conflicting-input', 'retention-cli', 'conflict', runLinuxProbe({ etcMode: 'comment', env: { LAWOFFICE_RESTORE_MODE_FILE: '/extra/false.env', LAWOFFICE_RESTORE_MODE_SECONDARY_FILE: '/extra/true.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_CONFLICT', exactCalls: 0 });

    // --- Case D: Invalid inputs, symlinks, missing file & unreadable UID 10001 ---
    assertAndRecord('D1-empty-override', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'active', env: { LAWOFFICE_ENV_FILE: '' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('D2-invalid-boolean', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=maybe\\n" > /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'INVALID_RESTORE_MODE', exactCalls: 0 });
    assertAndRecord('D3-dup-same', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=true\\nRESTORE_MODE=true\\n" > /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'CONTRADICTORY_RESTORE_MODE', exactCalls: 0 });
    assertAndRecord('D4-dup-opposite', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=true\\nRESTORE_MODE=false\\n" > /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'CONTRADICTORY_RESTORE_MODE', exactCalls: 0 });
    assertAndRecord('D5-dup-mixed-eq-colon', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=false\\nRESTORE_MODE: true\\n" > /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'CONTRADICTORY_RESTORE_MODE', exactCalls: 0 });
    assertAndRecord('D6-multiline-cr', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=true\\rEXTRA=1\\n" > /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'INVALID_RESTORE_MODE', exactCalls: 0 });
    assertAndRecord('D7-directory-as-prod-env', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'mkdir /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('D8-symlink-prod-env', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'ln -s /extra/true.env /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('D9-dangling-symlink', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'ln -s /extra/does-not-exist.env /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('D10-missing-prod-env-in-dir', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('D11-unreadable-mode-0000-uid10001', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=true\\n" > /etc/lawoffice/prod.env && chmod 0000 /etc/lawoffice/prod.env', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('D12-untraversable-dir-uid10001', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'tmpfs', shellSetup: 'printf "RESTORE_MODE=true\\n" > /etc/lawoffice/prod.env && chmod 0000 /etc/lawoffice', nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });

    // --- Case E: Inactive controls (verify interception is live and args match policy) ---
    const e1 = runLinuxProbe({ etcMode: 'inactive', nodeArgs: ['/scripts/run-retention.mjs'] });
    assertAndRecord('E1-inactive-live-retention', 'retention-cli', 'inactive', e1, { exitNonZero: false, diagContains: '"dryRun": false', exactCalls: 5, exactPrunes: 1, exactDryRuns: 0 });
    const e1Forget = e1.calls.find((c) => c.isForget);
    expect(e1Forget?.isPrune).toBe(true);
    expect(e1Forget?.host).toBe('lawoffice-default-prod');
    expect(e1Forget?.tag).toBe('backup-set:lawoffice-default:prod:primary');
    expect(e1Forget?.keepDaily).toBe('14');
    expect(e1Forget?.keepWeekly).toBe('8');
    expect(e1Forget?.keepMonthly).toBe('12');

    const e2 = runLinuxProbe({ etcMode: 'inactive', nodeArgs: ['/scripts/run-retention.mjs', '--dry-run'] });
    assertAndRecord('E2-inactive-dry-run-retention', 'retention-cli', 'inactive', e2, { exitNonZero: false, diagContains: '"dryRun": true', exactCalls: 3, exactPrunes: 0, exactDryRuns: 1 });
    assertAndRecord('E3-inactive-backup-reaches-sentinel', 'backup-cli', 'inactive', runLinuxProbe({ etcMode: 'inactive', nodeArgs: ['/scripts/run-backup.mjs'] }), { exitNonZero: true, diagContains: '/no/sentinel', exactCalls: 0 });
    assertAndRecord('E4-inactive-restore-required', 'restore-cli', 'inactive', runLinuxProbe({ etcMode: 'inactive', nodeArgs: ['/scripts/run-restore.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_REQUIRED', exactCalls: 0 });

    // --- Case F: Isolation (clean host without /etc/lawoffice vs secret-path hint) ---
    const f1 = runLinuxProbe({ etcMode: 'none', nodeArgs: ['/scripts/run-retention.mjs', '--dry-run'] });
    assertAndRecord('F1-clean-host-no-etc-dry-run', 'retention-cli', 'default-false', f1, { exitNonZero: false, diagContains: '"dryRun": true', exactCalls: 3, exactPrunes: 0, exactDryRuns: 1 });
    assertAndRecord('F2-clean-host-restore-required', 'restore-cli', 'default-false', runLinuxProbe({ etcMode: 'none', nodeArgs: ['/scripts/run-restore.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_REQUIRED', exactCalls: 0 });
    assertAndRecord('F3-missing-etc-with-secret-hint', 'retention-cli', 'error', runLinuxProbe({ etcMode: 'none', env: { DATABASE_URL_FILE: '/etc/lawoffice/secrets/db_url' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'UNREADABLE_RESTORE_MODE_FILE', exactCalls: 0 });
    assertAndRecord('F4-standalone-dedicated-no-etc', 'retention-cli', 'active', runLinuxProbe({ etcMode: 'none', env: { LAWOFFICE_RESTORE_MODE_HOST_FILE: '/extra/true.env' }, nodeArgs: ['/scripts/run-retention.mjs'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });

    // --- Case G: All 4 exported operations under default active and inactive ---
    assertAndRecord('G1-fn-backup-active', 'runCoordinatedBackup', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/fn-runner.mjs', 'backup'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('G2-fn-retention-active', 'runRetentionPolicy', 'active', runLinuxProbe({ etcMode: 'active', nodeArgs: ['/fn-runner.mjs', 'retention'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_ACTIVE', exactCalls: 0 });
    assertAndRecord('G3-fn-restore-inactive', 'runCleanRestore', 'inactive', runLinuxProbe({ etcMode: 'inactive', nodeArgs: ['/fn-runner.mjs', 'restore'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_REQUIRED', exactCalls: 0 });
    assertAndRecord('G4-fn-certify-inactive', 'certifyRestoredEnvironment', 'inactive', runLinuxProbe({ etcMode: 'inactive', nodeArgs: ['/fn-runner.mjs', 'certify'] }), { exitNonZero: true, diagContains: 'RESTORE_MODE_REQUIRED', exactCalls: 0 });

    expect(blockedToolCalls).toBe(0);
    expect(totalInterceptedPrunes).toBe(1);
    expect(totalInterceptedDryRuns).toBe(3);

    const gitRev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).stdout.trim();
    console.info(
      'R7_01_NODE_DEFAULT_MODE_PROOF',
      JSON.stringify({
        revision: gitRev,
        casesVerified: caseOutcomes.length,
        caseIds: caseOutcomes.map((c) => c.caseId),
        blockedCases: caseOutcomes.filter((c) => c.calls === 0).length,
        blockedToolCalls,
        interceptedPruneCount: totalInterceptedPrunes,
        interceptedDryRunCount: totalInterceptedDryRuns,
        cliScriptsVerified: ['run-backup.mjs', 'run-retention.mjs', 'run-restore.mjs'],
        exportedFunctionsVerified: [
          'runCoordinatedBackup',
          'runRetentionPolicy',
          'runCleanRestore',
          'certifyRestoredEnvironment',
        ],
        inactivePolicyVerified: {
          host: e1Forget?.host,
          tag: e1Forget?.tag,
          keepDaily: e1Forget?.keepDaily,
          keepWeekly: e1Forget?.keepWeekly,
          keepMonthly: e1Forget?.keepMonthly,
        },
        cleanHostIsolationVerified: true,
        secretHintFailClosedVerified: true,
        poisonedAmbientEnvNeutralized: true,
      })
    );
  }, 360_000);
});
