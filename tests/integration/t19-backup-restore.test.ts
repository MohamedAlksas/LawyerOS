import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { Pool, Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword, symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { createOTP } from '@better-auth/utils/otp';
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
  cleanupExpiredUploadAttempts,
  createLocalDocumentStorage,
  reconcileAndCleanupDocumentStorage,
} from '@/modules/documents';
import {
  cleanupExpiredExports,
  runExportWorkerTick,
} from '@/modules/operations/export-service';
import { cleanupExpiredImportStaging } from '@/modules/operations/import-service';
import { runReminderWorkerTick } from '@/worker/reminder-worker';
import {
  createDedicatedTestDatabase,
  validateTestEnvironment,
} from '../helpers/test-db';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import { runCoordinatedBackup } from '../../ops/scripts/run-backup.mjs';
import { runCleanRestore } from '../../ops/scripts/run-restore.mjs';
import { runRetentionPolicy } from '../../ops/scripts/run-retention.mjs';
import {
  encryptKeyEscrowBundle,
  writeEscrowBundleFile,
} from '../../ops/scripts/key-escrow.mjs';
import {
  runRestic as runResticRaw,
  sha256Buffer,
} from '../../ops/scripts/backup-lib.mjs';

const runRestic = runResticRaw as unknown as (opts: Record<string, unknown>) => {
  status: number | null;
  stdout: string;
  stderr: string;
};
import { runHealthCheck } from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';

const REPO_ROOT = process.cwd();
const PRISMA_CLI = path.resolve(REPO_ROOT, 'node_modules/prisma/build/index.js');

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
  let ownerTotpSecret: string;
  let ownerBackupCodes: string[];
  let party1Id: string;
  let party2Id: string;
  let matterId: string;
  let docId: string;
  let ver1Id: string;
  let ver2Id: string;
  let ver1Key: string;
  let ver2Key: string;
  let ver1Bytes: Buffer;
  let ver2Bytes: Buffer;
  let overdueJobId: string;
  let overdueDeliveryId: string;
  let verifiedBackupResult: Awaited<ReturnType<typeof runCoordinatedBackup>>;

  const createdTempDirs: string[] = [];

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
    party1Id = crypto.randomUUID();
    party2Id = crypto.randomUUID();
    matterId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const procId = crypto.randomUUID();
    const hearingId = crypto.randomUUID();
    const mpId = crypto.randomUUID();
    docId = crypto.randomUUID();
    ver1Id = crypto.randomUUID();
    ver2Id = crypto.randomUUID();
    overdueJobId = crypto.randomUUID();
    overdueDeliveryId = crypto.randomUUID();

    const hashed = await hashPassword(`T19Owner!${suffix}`);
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
    await srcPrisma.session.create({
      data: {
        id: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 12 * 3600_000),
        token: crypto.randomBytes(24).toString('hex'),
        userId: ownerId,
        credentialVersion: 1,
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
    await srcPrisma.moneyAccount.createMany({
      data: [
        { id: feeRecAccId, type: 'FEE_RECEIVABLE', matterId, clientMatterPartyId: mpId },
        { id: feeBasisAccId, type: 'FEE_BASIS', matterId, clientMatterPartyId: mpId },
        { id: cashAccId, type: 'CASH_CLEARING', cashMethod: 'CASH' },
        { id: expRecAccId, type: 'EXPENSE_RECEIVABLE', matterId, clientMatterPartyId: mpId },
      ],
    });
    const txFeeId = crypto.randomUUID();
    const txPayId = crypto.randomUUID();
    const txExpId = crypto.randomUUID();
    const feeDebitLineId = crypto.randomUUID();
    const payCreditLineId = crypto.randomUUID();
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
        ],
      });
      await tx.moneyLine.createMany({
        data: [
          { id: feeDebitLineId, transactionId: txFeeId, accountId: feeRecAccId, side: 'DEBIT', amountPiastres: 1_500_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txFeeId, accountId: feeBasisAccId, side: 'CREDIT', amountPiastres: 1_500_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txPayId, accountId: cashAccId, side: 'DEBIT', amountPiastres: 500_000n },
          { id: payCreditLineId, transactionId: txPayId, accountId: feeRecAccId, side: 'CREDIT', amountPiastres: 500_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txExpId, accountId: expRecAccId, side: 'DEBIT', amountPiastres: 120_000n, matterId, clientMatterPartyId: mpId },
          { id: crypto.randomUUID(), transactionId: txExpId, accountId: cashAccId, side: 'CREDIT', amountPiastres: 120_000n },
        ],
      });
      await tx.moneyTransaction.updateMany({
        where: { id: { in: [txFeeId, txPayId, txExpId] } },
        data: { status: 'POSTED', postedById: ownerId, postedAt: new Date('2026-10-03T12:00:00.000Z') },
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
    });

    ver1Bytes = buildSyntheticPdf('T19 v1', 4096);
    ver2Bytes = buildSyntheticPdf('T19 v2', 8192);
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
  }, 120_000);

  afterAll(async () => {
    delete process.env.RESTORE_MODE;
    await srcPrisma?.$disconnect().catch(() => {});
    await srcPool?.end().catch(() => {});
    await srcDrop?.().catch(() => {});
    if (baseTestDbUrl) {
      await dropSiblingDb(baseTestDbUrl, upgradeDbName);
      await dropSiblingDb(baseTestDbUrl, restoreDbName);
      await dropSiblingDb(baseTestDbUrl, sentinelDbName);
    }
    for (const d of createdTempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);

  it('Migration upgrade: upgrades populated T18 (50 migrations) to T19 (51 migrations) preserving existing rows & pins', async () => {
    const upgUrl = await createEmptySiblingDb(baseTestDbUrl, upgradeDbName);
    const migRoot = path.resolve(REPO_ROOT, 'prisma/migrations');
    const allMigDirs = fs.readdirSync(migRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    const preT19 = allMigDirs.filter((n) => n !== '20261221000000_t19_backup_runs_and_gate');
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
      expect(migCountRes.rows[0].cnt).toBe(51);

      const pinRes = await client.query(`SELECT "backup_id" FROM "backup_file_pin" WHERE "backup_id" = 'bkp-legacy-01'`);
      expect(pinRes.rowCount).toBe(1);

      const idxRes = await client.query(`SELECT indexname FROM pg_indexes WHERE indexname = 'backup_run_single_active_idx'`);
      expect(idxRes.rowCount).toBe(1);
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

    const rec = await reconcileAbandonedBackups({ prisma: srcPrisma, staleAfterMs: 15 * 60_000 });
    expect(rec.reconciledBackupIds).toContain(staleBackupId);
    expect(rec.releasedGatesCount).toBeGreaterThanOrEqual(1);
    expect(rec.releasedPinsCount).toBeGreaterThanOrEqual(1);
    expect((await getBackupWriteGateStatus({ prisma: srcPrisma })).active).toBe(false);
    const runAfter = await srcPrisma.backupRun.findUnique({ where: { backupId: staleBackupId } });
    expect(runAfter?.status).toBe('RECONCILED');
  }, 120_000);

  it('T19-TC-03 / TC-04 / AC-17: clean restore in RESTORE_MODE verifies counts, piastres, Cairo date, dual-key decryption, session revocation, blocked jobs & reconciliation', async () => {
    restoreDbUrl = await createEmptySiblingDb(baseTestDbUrl, restoreDbName);
    const dstStorageRoot = path.join(workRoot, 'dst-storage');
    fs.mkdirSync(dstStorageRoot, { recursive: true });

    const prevRestoreMode = process.env.RESTORE_MODE;
    process.env.RESTORE_MODE = 'true';
    let restorePrisma: PrismaClient | null = null;
    try {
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
      });

      // Backups are strictly blocked while RESTORE_MODE=true
      await expect(
        runCoordinatedBackup({
          databaseUrl: restoreDbUrl,
          storageRoot: dstStorageRoot,
          resticRepo,
          resticPassword,
          repositoryTarget: 'LOCAL',
        })
      ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);

      expect(res.ok).toBe(true);
      expect(res.manifestFileCount).toBe(2);
      expect(res.verifiedFileCount).toBe(2);
      expect(res.identitiesVerifiedCount).toBe(2);
      expect(res.verifiedKeyIds).toEqual([curKeyId, oldKeyId]);
      expect(res.revokedSessionsCount).toBe(1);

      restorePrisma = makePrisma(restoreDbUrl);

      const restoredV1 = fs.readFileSync(path.join(dstStorageRoot, 'ready', ver1Key));
      const restoredV2 = fs.readFileSync(path.join(dstStorageRoot, 'ready', ver2Key));
      expect(sha256Buffer(restoredV1)).toBe(sha256Buffer(ver1Bytes));
      expect(sha256Buffer(restoredV2)).toBe(sha256Buffer(ver2Bytes));

      const hearing = await restorePrisma.hearing.findFirst({ where: { id: { not: '' } } });
      expect(hearing?.hearingDate.toISOString().slice(0, 10)).toBe('2026-10-30');

      const txns = await restorePrisma.moneyTransaction.findMany();
      const feeTotal = txns.filter((t) => t.kind === 'FEE_CHARGE').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const payTotal = txns.filter((t) => t.kind === 'FEE_PAYMENT').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const expTotal = txns.filter((t) => t.kind === 'REIMBURSABLE_EXPENSE').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      expect(feeTotal).toBe(1_500_000n);
      expect(payTotal).toBe(500_000n);
      expect(expTotal).toBe(120_000n);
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

      // Verify pre-restore sessions revoked AND credentialVersion incremented
      expect(await restorePrisma.session.count()).toBe(0);
      const restoredOwner = await restorePrisma.user.findUnique({ where: { id: ownerId } });
      expect(restoredOwner?.credentialVersion).toBe(2);

      // Verify Better Auth TOTP secret & single-use recovery codes decrypt cleanly with escrowed betterAuthSecret
      const restoredTwoFactor = await restorePrisma.twoFactor.findFirst({ where: { userId: ownerId } });
      expect(restoredTwoFactor).toBeTruthy();
      const decSecret = await symmetricDecrypt({ key: betterAuthSecret, data: restoredTwoFactor!.secret });
      expect(decSecret).toBe('base32:' + ownerTotpSecret);
      const otpCode = await createOTP(ownerTotpSecret).totp();
      expect(await createOTP(ownerTotpSecret).verify(otpCode)).toBe(true);
      const decCodesJson = await symmetricDecrypt({ key: betterAuthSecret, data: restoredTwoFactor!.backupCodes });
      const decCodes = JSON.parse(decCodesJson) as string[];
      expect(decCodes).toEqual(ownerBackupCodes);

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
    } finally {
      await restorePrisma?.$disconnect().catch(() => {});
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 180_000);

  it('T19-TC-05: rejects missing file, 1-byte flipped corrupt file, tampered dump, missing keyId, and populated sentinel DB', async () => {
    const prevRestoreMode = process.env.RESTORE_MODE;
    process.env.RESTORE_MODE = 'true';
    try {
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

      // (e) Tampered manifest.json (invalid JSON / traversal dump.file)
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
    } finally {
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }
  }, 180_000);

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
});
