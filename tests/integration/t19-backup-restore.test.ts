import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
  createBackupRun,
  drainInFlightTransactions,
  DrainTimeoutError,
  getBackupWriteGateStatus,
  listRestoreReviewQueue,
  MaintenanceWriteBlockedError,
  reconcileAbandonedBackups,
  reconcileRestoredJobs,
  releaseBackupWriteGate,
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
  ensureLocalResticRepoInitialized,
  runPgTool as runPgToolRaw,
  runRestic as runResticRaw,
  sha256Buffer,
} from '../../ops/scripts/backup-lib.mjs';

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
  scriptDurationSeconds: number;
}>;
const startIsolatedAppServer = startIsolatedAppServerRaw as unknown as (opts: {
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

  const keepIds = snapshots.map((s) => s.id).filter((id) => keepSet.has(id)).sort();
  const removeIds = snapshots.map((s) => s.id).filter((id) => !keepSet.has(id)).sort();
  return { keepIds, removeIds };
}

function runPrismaMigrateDeploy(dbUrl: string) {
  const res = spawnSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf8',
    timeout: 120_000,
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
        env: { ...process.env, ...envVars },
        stdio: ['ignore', 'pipe', 'pipe'],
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

  it('Migration upgrade: upgrades populated T18 (50 migrations) to T19 (52 migrations) preserving existing rows & pins, and verifies fresh 52 schema', async () => {
    const upgUrl = await createEmptySiblingDb(baseTestDbUrl, upgradeDbName);
    const migRoot = path.resolve(REPO_ROOT, 'prisma/migrations');
    const allMigDirs = fs.readdirSync(migRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(allMigDirs.length).toBe(52);
    const preT19 = allMigDirs.filter((n) => n !== T19_MIG_1 && n !== T19_MIG_2);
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
      expect(migCountRes.rows[0].cnt).toBe(52);

      const pinRes = await client.query(`SELECT "backup_id" FROM "backup_file_pin" WHERE "backup_id" = 'bkp-legacy-01'`);
      expect(pinRes.rowCount).toBe(1);

      const idxRes = await client.query(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('backup_run_single_active_idx', 'restore_drill_evidence_drill_id_key', 'restore_drill_evidence_event_timestamp_idx')`
      );
      expect(idxRes.rowCount).toBe(3);

      // Verify fresh DB also has all 52 migrations and restore_drill_evidence constraints
      const freshClient = new Client({ connectionString: srcDbUrl });
      await freshClient.connect();
      try {
        const fMig = await freshClient.query(`SELECT COUNT(*)::int AS cnt FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL`);
        expect(fMig.rows[0].cnt).toBe(52);
        const fIdx = await freshClient.query(
          `SELECT indexname FROM pg_indexes WHERE indexname IN ('restore_drill_evidence_drill_id_key', 'restore_drill_evidence_event_timestamp_idx')`
        );
        expect(fIdx.rowCount).toBe(2);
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

    const commonEnv = {
      DATABASE_URL: srcDbUrl,
      DOCUMENTS_STORAGE_ROOT: srcStorageRoot,
      RESTIC_REPOSITORY: resticRepo,
      RESTIC_PASSWORD: resticPassword,
      BACKUP_STATUS_MARKER_PATH: markerPath,
      BACKUP_REPOSITORY_TARGET: 'LOCAL',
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
    await expect(
      runCoordinatedBackup({
        backupId: failBackupId,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo,
        resticPassword,
        markerPath,
        repositoryTarget: 'LOCAL',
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
      const emptyBkp = await runCoordinatedBackup({
        databaseUrl: emptySrcUrl,
        storageRoot: emptySrcStorage,
        resticRepo: emptyRepo,
        resticPassword,
        repositoryTarget: 'LOCAL',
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

    const retention = runRetentionPolicy({
      resticRepo,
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
      const bkpAfter = await runCoordinatedBackup({
        databaseUrl: tgt1Url,
        storageRoot: tgt1Storage,
        resticRepo: snapRepo,
        resticPassword,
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
    await expect(
      runCoordinatedBackup({
        backupId: ttlBackupId,
        databaseUrl: srcDbUrl,
        storageRoot: srcStorageRoot,
        resticRepo: f03Repo,
        resticPassword,
        markerPath: f03Marker,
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
      const recDone1 = new Date(Date.now());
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
        hostReadyAt: new Date(recDone1.getTime() - 10 * 60_000).toISOString(),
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
      await f04Prisma.restoreVerificationRecord.create({
        data: {
          drillId: drill2,
          backupId: verifiedBackupResult.backupId,
          status: 'STARTED',
          snapshotConsistentAt: new Date(overIncident.getTime() - 60_000),
          incidentAt: overIncident,
          hostReadyAt: overHostReady,
          restoreStartedAt: new Date(recDone2.getTime() - 15_000),
          manifestFileCount: 2,
          verifiedFileCount: 2,
          identitiesVerifiedCount: 2,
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
      const ev2 = await f04Prisma.restoreDrillEvidence.findUnique({ where: { drillId: drill2 } });
      expect(ev2?.rtoTargetMet).toBe(false);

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

  it('F05: enforces backup-set scoped retention across >14 daily, >8 weekly, >12 monthly snapshots preserving unrelated, unclassified & oldest retained key', async () => {
    const f05Dir = path.join(workRoot, 'f05');
    const f05Repo = path.join(f05Dir, 'repo');
    const f05Data = path.join(f05Dir, 'data');
    fs.mkdirSync(f05Data, { recursive: true });
    ensureLocalResticRepoInitialized({ repo: f05Repo, password: resticPassword });

    const targetIdentity = {
      officeId: 'firm-f05',
      environment: 'prod',
      setName: 'primary',
      backupHostId: 'srv-f05-stable',
    };
    const targetTag = 'backup-set:firm-f05:prod:primary';

    // Helper to create dated synthetic snapshot in restic (restic 0.17.3 --time expects "YYYY-MM-DD HH:MM:SS" in UTC)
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

    // Real oldest-retained backup bundle encrypted with historical key k-oldest
    const kOldestId = 'k-oldest-f05';
    const kOldestHex = crypto.randomBytes(32).toString('hex');
    const oldSrcName = `lawoffice_t19_f05_old_${process.pid}_${Date.now()}`;
    const oldDstName = `lawoffice_t19_f05_rst_${process.pid}_${Date.now()}`;
    createdExtraDbNames.push(oldSrcName, oldDstName);
    const oldSrcUrl = await createEmptySiblingDb(baseTestDbUrl, oldSrcName);
    const oldDstUrl = await createEmptySiblingDb(baseTestDbUrl, oldDstName);
    runPrismaMigrateDeploy(oldSrcUrl);
    const oldSrcStorage = path.join(f05Dir, 'old-src-storage');
    fs.mkdirSync(path.join(oldSrcStorage, 'ready'), { recursive: true });
    const oldPrisma = makePrisma(oldSrcUrl);
    try {
      const oid = crypto.randomUUID();
      const pid = crypto.randomUUID();
      await oldPrisma.user.create({
        data: { id: oid, name: 'Old', email: `old.${Date.now()}@synth.local`, emailVerified: true, role: 'OWNER', twoFactorEnabled: false },
      });
      await oldPrisma.party.create({
        data: { id: pid, kind: 'PERSON', name: 'طرف قديم', nameNormalized: 'طرف قديم', createdById: oid, updatedById: oid },
      });
      const enc = encryptPartyIdentity({ plaintext: '27701010101010', partyId: pid, identificationType: 'NATIONAL_ID', keyId: kOldestId, overrideKey: kOldestHex });
      await oldPrisma.partyIdentity.create({
        data: { id: crypto.randomUUID(), partyId: pid, identificationType: 'NATIONAL_ID', ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag, keyId: enc.keyId, encryptionVersion: enc.encryptionVersion, lastFour: enc.lastFour, createdById: oid },
      });
    } finally {
      await oldPrisma.$disconnect().catch(() => {});
    }

    // Create 15 monthly (2025-09..2026-11) + 10 weekly + 16 daily snapshots (all on target backup-set with varied extra run tags).
    // Combined with the current wall-clock 2026-12 realOldBkp snapshot, keepMonthly: 12 keeps 2026-01 through 2026-12.
    const scopedSnaps: ExpectedRetentionInput[] = [];
    const anchor = new Date('2026-11-30T12:00:00.000Z');
    const oldestRetainedDate = '2026-01-15T12:00:00.000Z';

    const timesToSeed = new Set<string>();
    // 15 monthly (2025-09 .. 2026-11)
    for (let m = 0; m < 15; m++) {
      const d = new Date(Date.UTC(2026, 10 - m, 15, 12, 0, 0));
      timesToSeed.add(d.toISOString());
    }
    // Extra same-month redundant snapshot in 2026-10
    timesToSeed.add('2026-10-14T12:00:00.000Z');
    // 10 weekly backwards from anchor
    for (let w = 0; w < 10; w++) {
      timesToSeed.add(new Date(anchor.getTime() - w * 7 * 86_400_000).toISOString());
    }
    // 16 daily backwards from anchor
    for (let day = 0; day < 16; day++) {
      timesToSeed.add(new Date(anchor.getTime() - day * 86_400_000).toISOString());
    }

    fs.writeFileSync(path.join(f05Data, 'payload.txt'), 'synthetic-retention-payload', 'utf8');
    let oldestRetainedSnapId = '';
    for (const timeIso of Array.from(timesToSeed).sort()) {
      const id = createSnap(f05Data, timeIso, targetIdentity.backupHostId, [
        targetTag,
        `run:${timeIso.slice(0, 10)}`,
      ]);
      scopedSnaps.push({ id, time: timeIso });
      if (timeIso === oldestRetainedDate) {
        oldestRetainedSnapId = id;
      }
    }
    // Add a real coordinated backup encrypted with historical key k-oldest at current wall-clock time
    // (restic cannot backdate runCoordinatedBackup timestamps; this verifies a real dual-key backup survives pruning alongside dated buckets).
    const realOldBkp = await runCoordinatedBackup({
      databaseUrl: oldSrcUrl,
      storageRoot: oldSrcStorage,
      resticRepo: f05Repo,
      resticPassword,
      verifyReadData: true,
      ...targetIdentity,
    });
    // Record realOldBkp in scopedSnaps with its actual snapshot time
    const snapsListRes = runRestic({ repo: f05Repo, password: resticPassword, args: ['snapshots', '--json'] });
    expect(snapsListRes.status).toBe(0);
    const allSnaps = JSON.parse(snapsListRes.stdout) as Array<{ id: string; time: string }>;
    const realSnapMeta = allSnaps.find((s) => s.id === realOldBkp.resticSnapshotId);
    expect(realSnapMeta).toBeTruthy();
    scopedSnaps.push({ id: realSnapMeta!.id, time: realSnapMeta!.time });

    // Add both cross-host AND same-host unrelated backup-set snapshots + legacy unclassified snapshots (no backup-set:* tag)
    // to prove retention scopes by backup-set:* tag even when hostname matches targetIdentity.backupHostId.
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

    const policy = { keepDaily: 14, keepWeekly: 8, keepMonthly: 12 };
    const expected = computeExpectedRetentionSets(scopedSnaps, policy);
    expect(expected.removeIds.length).toBeGreaterThanOrEqual(4);
    expect(expected.keepIds).toContain(oldestRetainedSnapId);
    expect(expected.keepIds).toContain(realOldBkp.resticSnapshotId);

    const dry = runRetentionPolicy({
      resticRepo: f05Repo,
      resticPassword,
      ...policy,
      dryRun: true,
      ...targetIdentity,
    });
    expect(dry.plannedKeepIds).toEqual(expected.keepIds);
    expect(dry.plannedRemoveIds).toEqual(expected.removeIds);
    expect(dry.unrelatedSnapshotIds).toEqual([sameHostUnrelatedSnapId, unrelatedSnapId].sort());
    expect(dry.unclassifiedSnapshotIds).toEqual([legacySnapId, sameHostLegacySnapId].sort());

    const live = runRetentionPolicy({
      resticRepo: f05Repo,
      resticPassword,
      ...policy,
      dryRun: false,
      checkReadData: true,
      ...targetIdentity,
    });
    expect(live.checkAfterPruneOk).toBe(true);
    expect(live.removedSnapshotIds).toEqual(expected.removeIds);
    expect(live.preservedSnapshotIds).toEqual(expected.keepIds);
    expect(live.otherSnapshotsPreservedCount).toBe(4);

    // Restore real backup encrypted with k-oldest after prune
    const oldEscrowPath = path.join(f05Dir, 'old-escrow.enc.json');
    writeEscrowBundleFile(
      oldEscrowPath,
      encryptKeyEscrowBundle({
        passphrase: escrowPassphrase,
        payload: { partyIdentityKeys: { [kOldestId]: kOldestHex }, betterAuthSecret },
      })
    );
    const prevRestoreMode = process.env.RESTORE_MODE;
    try {
      process.env.RESTORE_MODE = 'true';
      const rstOld = await runCleanRestore({
        targetDbUrl: oldDstUrl,
        sourceDbUrl: oldSrcUrl,
        targetStorageRoot: path.join(f05Dir, 'old-dst-storage'),
        resticRepo: f05Repo,
        resticPassword,
        snapshotId: realOldBkp.resticSnapshotId,
        escrowBundlePath: oldEscrowPath,
        escrowPassphrase,
      });
      expect(rstOld.ok).toBe(true);
      expect(rstOld.identitiesVerifiedCount).toBe(1);
    } finally {
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 300_000);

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
        scriptDurationSeconds: 12,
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

      // Unauthorized (401)
      expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(verifiedPayload) })).status).toBe(401);
      expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' }, body: JSON.stringify(verifiedPayload) })).status).toBe(401);

      // Malformed / unverified (400)
      expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportToken}` }, body: JSON.stringify({ ...verifiedPayload, appLoginVerified: false }) })).status).toBe(400);

      // Valid VERIFIED (201) + idempotent replay (200) + conflict (409)
      const rCreate = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportToken}` }, body: JSON.stringify(verifiedPayload) });
      expect(rCreate.status).toBe(201);
      const rReplay = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportToken}` }, body: JSON.stringify(verifiedPayload) });
      expect(rReplay.status).toBe(200);
      expect(((await rReplay.json()) as { idempotentReplay: boolean }).idempotentReplay).toBe(true);
      const rConflict = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportToken}` }, body: JSON.stringify({ ...verifiedPayload, identitiesVerifiedCount: 9 }) });
      expect(rConflict.status).toBe(409);

      // Stale older drill does NOT displace newer drill
      const rStale = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportToken}` },
        body: JSON.stringify({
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
          scriptDurationSeconds: 15,
        }),
      });
      expect(rStale.status).toBe(201);
      expect(((await rStale.json()) as { displacedLatest: boolean }).displacedLatest).toBe(false);

      // Check GET /api/operations/status on monitored server
      const monLogin = await obtainSessionCookieViaHttp({ baseUrl: monApp.baseUrl, email: monEmail, password: monPass, totpSecret: monTotp });
      expect(monLogin.ok).toBe(true);
      const s1 = await fetch(`${monApp.baseUrl}/api/operations/status`, { headers: { Cookie: monLogin.cookieHeader } });
      expect(s1.status).toBe(200);
      const j1 = (await s1.json()) as { lastRestoreDrill?: { drillId: string; scriptDurationSeconds: number; rpoGapSeconds: number; rtoDurationSeconds: number; status: string } };
      expect(j1.lastRestoreDrill?.drillId).toBe(verifiedId);
      expect(j1.lastRestoreDrill?.status).toBe('VERIFIED');
      expect(j1.lastRestoreDrill?.scriptDurationSeconds).toBe(12);
      expect(j1.lastRestoreDrill?.rpoGapSeconds).toBe(30);
      expect(j1.lastRestoreDrill?.rtoDurationSeconds).toBe(55);

      // Pre-schema FAILED report (backupId: 'unavailable')
      const rFail = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportToken}` },
        body: JSON.stringify({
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
        }),
      });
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
});
