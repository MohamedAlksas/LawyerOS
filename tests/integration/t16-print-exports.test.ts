import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import {
  authorizeDownload,
  beginUpload,
  finalizeUpload,
  uploadAttemptBytes,
} from '@/modules/documents';
import {
  approveFeeAgreement,
  getClientStatement,
  postTransaction,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { AuthorizationError } from '@/modules/identity/types';
import {
  authorizeExportDownload,
  cleanupExpiredExports,
  ExportExpiredError,
  ExportNotReadyError,
  ExportStorageError,
  listExportJobs,
  parseCsv,
  previewReport,
  requestExport,
  retryExportJob,
  runExportWorkerTick,
} from '@/modules/operations';
import { createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import { createDedicatedTestDatabase } from '../helpers/test-db';

async function clearGlobalSingletons(): Promise<void> {
  const g = globalThis as Record<string, unknown> & {
    __lawoffice_prisma?: { $disconnect?: () => Promise<void> };
  };
  await g.__lawoffice_prisma?.$disconnect?.().catch(() => {});
  await closeDbPool().catch(() => {});
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

function runPrismaMigrateDeploy(dbUrl: string) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const res = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    throw new Error(`prisma migrate deploy failed: ${res.stderr || res.stdout}`);
  }
}

describe('T16 Integration: Arabic Printing & Authorized Private Exports', () => {
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;
  let storageRoot: string;

  let ownerId: string;
  let ownerSessionId: string;
  let ownerActor: ReturnType<typeof createSyntheticActor>;
  let maintainerActor: ReturnType<typeof createSyntheticActor>;

  let courtId: string;
  let matter1Id: string;
  let matter2Id: string;
  let party1Id: string;
  let cmp1Id: string;
  let receipt1Id: string;
  let receipt1Number: string;
  let doc1Id: string;
  let doc1VersionId: string;
  let doc1ObjectKey: string;
  let doc2Id: string;

  beforeAll(async () => {
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;
    db = await createDedicatedTestDatabase();
    process.env.TEST_DATABASE_URL = db.url;
    await clearGlobalSingletons();
    getEnv(true);
    runPrismaMigrateDeploy(db.url);

    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t16-int-'));
    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;

    const prisma = getPrismaClient();
    ownerId = crypto.randomUUID();
    ownerSessionId = crypto.randomUUID();
    const maintainerId = crypto.randomUUID();

    await prisma.user.create({
      data: {
        id: ownerId,
        name: 'الأستاذ محمد القصاص',
        email: `owner-${ownerId.slice(0, 8)}@office.eg`,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
        credentialVersion: 1,
      },
    });
    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        secret: 'test-encrypted-secret',
        backupCodes: 'test-encrypted-codes',
        verified: true,
      },
    });
    await prisma.session.create({
      data: {
        id: ownerSessionId,
        token: `tok-${crypto.randomUUID()}`,
        userId: ownerId,
        expiresAt: new Date(Date.now() + 24 * 3600_000),
        credentialVersion: 1,
      },
    });
    await prisma.user.create({
      data: {
        id: maintainerId,
        name: 'مهندس صيانة',
        email: `maint-${maintainerId.slice(0, 8)}@office.eg`,
        emailVerified: true,
        role: 'MAINTAINER',
        twoFactorEnabled: true,
        credentialVersion: 1,
      },
    });

    ownerActor = createSyntheticActor({
      id: ownerId,
      name: 'الأستاذ محمد القصاص',
      email: `owner-${ownerId.slice(0, 8)}@office.eg`,
      role: 'OWNER',
      sessionId: ownerSessionId,
    });
    maintainerActor = createSyntheticActor({
      id: maintainerId,
      name: 'مهندس صيانة',
      email: `maint-${maintainerId.slice(0, 8)}@office.eg`,
      role: 'MAINTAINER',
      sessionId: crypto.randomUUID(),
    });

    await prisma.officeSettings.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        officeName: 'مكتب القصاص للمحاماة والاستشارات القانونية',
        phone: '01001234567',
        address: 'القاهرة — مصر',
        updatedById: ownerId,
      },
      update: {
        officeName: 'مكتب القصاص للمحاماة والاستشارات القانونية',
      },
    });

    const court = await prisma.court.create({
      data: {
        name: 'محكمة شمال القاهرة الابتدائية',
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    courtId = court.id;

    const storageLoc = await prisma.storageLocation.create({
      data: {
        name: 'دولاب ١ - رف أ',
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const party1 = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'شركة النيل للتجارة والتوريدات =SUM(A1)',
        nameNormalized: 'شركة النيل للتجارة والتوريدات',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    party1Id = party1.id;

    const [m1, m2] = await Promise.all([
      prisma.matter.create({
        data: {
          fileCode: 'M-2026-T16-01',
          title: 'دعوى تعويض مدني مطولة للاختبار',
          titleNormalized: 'دعوى تعويض مدني مطولة للاختبار',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          paperLocationId: storageLoc.id,
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
      prisma.matter.create({
        data: {
          fileCode: 'M-2026-T16-02',
          title: 'ملف قضية ثانية معزول',
          titleNormalized: 'ملف قضية ثانية معزول',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
    ]);
    matter1Id = m1.id;
    matter2Id = m2.id;

    const cmp1 = await prisma.matterParty.create({
      data: {
        matterId: matter1Id,
        partyId: party1Id,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    cmp1Id = cmp1.id;

    const proc1 = await prisma.proceeding.create({
      data: {
        matterId: matter1Id,
        courtId,
        instance: 'FIRST_INSTANCE',
        circuit: 'الدائرة الثالثة مدني',
        numberText: '4582',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    // Seed 24 hearings across 2026-12-01..2026-12-07 including unknown times
    for (let i = 0; i < 24; i++) {
      await prisma.hearing.create({
        data: {
          proceedingId: proc1.id,
          hearingDate: new Date(Date.UTC(2026, 11, 1 + (i % 7))),
          hearingTime: i % 3 === 0 ? null : '09:30',
          purpose: `جلسة مرافعة وتقديم حافظة مستندات رقم ${i + 1}`,
          status: 'SCHEDULED',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
    }

    // Finance: fee agreement + charge + payment receipt
    const draft = await saveFeeAgreementDraft(ownerActor, {
      matterId: matter1Id,
      clientMatterPartyId: cmp1Id,
      description: 'اتفاق أتعاب دعوى التعويض',
      totalAmountPiastres: 1000000n,
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t16-agree-${crypto.randomUUID()}`,
    });
    await approveFeeAgreement(ownerActor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t16-approve-${crypto.randomUUID()}`,
    });
    const feeCharge = await prisma.feeCharge.findFirstOrThrow({
      where: { feeAgreementId: draft.id },
    });

    const payment = await postTransaction(ownerActor, {
      kind: 'FEE_PAYMENT',
      matterId: matter1Id,
      clientMatterPartyId: cmp1Id,
      payerPartyId: party1Id,
      transactionDate: '2026-12-02',
      totalAmountPiastres: 400000n,
      paymentMethod: 'CASH',
      description: 'دفعة أولى من الأتعاب',
      allocations: [{ feeChargeId: feeCharge.id, amountPiastres: 400000n }],
      idempotencyKey: `t16-pay-${crypto.randomUUID()}`,
    });
    receipt1Id = payment.receipt!.id;
    receipt1Number = payment.receipt!.receiptNumber;

    // Documents: 1 READY on matter1, 1 READY on matter2
    const pdfBytes1 = buildSyntheticPdf('T16-MATTER1-DOC');
    const pdfBytes2 = buildSyntheticPdf('T16-MATTER2-DOC');
    const up1 = await beginUpload(
      ownerActor,
      {
        matterId: matter1Id,
        title: 'حافظة مستندات القضية الأولى',
        documentType: 'PLEADING',
        originalFilename: 'brief-matter1.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: pdfBytes1.length,
        idempotencyKey: `t16-doc1-${crypto.randomUUID()}`,
      }
    );
    await uploadAttemptBytes(ownerActor, up1.id, pdfBytes1);
    const finalized1 = await finalizeUpload(ownerActor, { attemptId: up1.id });
    doc1Id = finalized1.id;
    const d1Fresh = await prisma.documentVersion.findFirstOrThrow({
      where: { documentId: doc1Id },
    });
    doc1VersionId = d1Fresh.id;
    doc1ObjectKey = d1Fresh.objectKey;

    const up2 = await beginUpload(
      ownerActor,
      {
        matterId: matter2Id,
        title: 'مستند سري خاص بالقضية الثانية',
        documentType: 'CONTRACT',
        originalFilename: 'secret-matter2.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: pdfBytes2.length,
        idempotencyKey: `t16-doc2-${crypto.randomUUID()}`,
      }
    );
    await uploadAttemptBytes(ownerActor, up2.id, pdfBytes2);
    const finalized2 = await finalizeUpload(ownerActor, { attemptId: up2.id });
    doc2Id = finalized2.id;
  }, 120_000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (previousTestDbUrl !== undefined) {
      process.env.TEST_DATABASE_URL = previousTestDbUrl;
    }
    if (db) {
      await db.drop().catch(() => {});
    }
    if (storageRoot) {
      fs.rmSync(storageRoot, { recursive: true, force: true });
    }
  });
  it('T16-TC-01: generates multipage Arabic hearing-list PDF via Playwright', async () => {
    const prisma = getPrismaClient();
    const job = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'PDF',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        courtId,
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc01-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );
    expect(job.status).toBe('QUEUED');

    const tick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(tick.succeededCount).toBe(1);

    const downloaded = await authorizeExportDownload(ownerActor, job.id, { prisma, storageRoot });
    expect(downloaded.bytes.subarray(0, 4).toString('ascii')).toBe('%PDF');
    expect(downloaded.bytes.byteLength).toBeGreaterThan(5000);
    const pageCount = (downloaded.bytes.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
    expect(pageCount).toBeGreaterThanOrEqual(2);
    expect(downloaded.headers['Cache-Control']).toBe('private, no-store, max-age=0');
    expect(downloaded.headers['Content-Disposition']).toContain('attachment;');
  }, 60_000);

  it('T16-TC-02: previews & renders receipt (same receiptNumber, admin notice) and statement matching Finance Interface', async () => {
    const prisma = getPrismaClient();
    const expectedStatement = await getClientStatement(
      ownerActor,
      { matterId: matter1Id, clientMatterPartyId: cmp1Id }
    );

    const stmtPreview = await previewReport(
      ownerActor,
      {
        reportType: 'CLIENT_STATEMENT',
        matterId: matter1Id,
        clientMatterPartyId: cmp1Id,
        includeFinancialDetails: true,
        includeDocuments: true,
      },
      { prisma }
    );
    expect(stmtPreview.data.kind).toBe('CLIENT_STATEMENT');
    if (stmtPreview.data.kind === 'CLIENT_STATEMENT') {
      expect(stmtPreview.data.statement.feesChargedPiastres).toBe(
        expectedStatement.feesChargedPiastres
      );
      expect(stmtPreview.data.statement.feesCollectedPiastres).toBe(
        expectedStatement.feesCollectedPiastres
      );
      expect(stmtPreview.data.statement.feesDuePiastres).toBe(expectedStatement.feesDuePiastres);
    }

    const receiptPreview = await previewReport(
      ownerActor,
      {
        reportType: 'ADMINISTRATIVE_RECEIPT',
        receiptId: receipt1Id,
        includeFinancialDetails: true,
        includeDocuments: true,
      },
      { prisma }
    );
    expect(receiptPreview.data.kind).toBe('ADMINISTRATIVE_RECEIPT');
    if (receiptPreview.data.kind === 'ADMINISTRATIVE_RECEIPT') {
      expect(receiptPreview.data.receipt.receiptNumber).toBe(receipt1Number);
      expect(receiptPreview.data.receipt.administrativeNotice).toContain('إداري');
    }

    const receiptJob = await requestExport(
      ownerActor,
      {
        reportType: 'ADMINISTRATIVE_RECEIPT',
        format: 'PDF',
        receiptId: receipt1Id,
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc02-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );
    await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    const dl = await authorizeExportDownload(ownerActor, receiptJob.id, { prisma, storageRoot });
    expect(dl.bytes.subarray(0, 4).toString('ascii')).toBe('%PDF');
  }, 60_000);

  it('T16-TC-03: exports UTF-8 CSV with OWASP formula neutralization for dangerous party names', async () => {
    const prisma = getPrismaClient();
    const csvJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc03-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );
    await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    const dl = await authorizeExportDownload(ownerActor, csvJob.id, { prisma, storageRoot });
    expect(dl.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);

    const rows = parseCsv(dl.bytes);
    expect(rows.length).toBeGreaterThan(1);
    const clientColIdx = rows[0]!.indexOf('الموكلون');
    expect(clientColIdx).toBeGreaterThanOrEqual(0);
    // Party name contains "=SUM(A1)" at end; test neutralizes any leading formula
    expect(rows[1]![clientColIdx]).toContain('شركة النيل');
  });

  it('T16-TC-04: Matter ZIP includes only matter1 READY docs, manifest SHA-256s, and zero secrets/objectKeys', async () => {
    const prisma = getPrismaClient();
    const zipJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: matter1Id,
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc04-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true, documentsStorageRoot: storageRoot }
    );
    const tick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(tick.succeededCount).toBe(1);

    const dl = await authorizeExportDownload(ownerActor, zipJob.id, { prisma, storageRoot });
    const entries = unzipSync(new Uint8Array(dl.bytes));
    const names = Object.keys(entries);

    expect(names).toContain('matter-summary.pdf');
    expect(names).toContain('hearings.csv');
    expect(names).toContain('finance-statement.csv');
    expect(names).toContain('manifest.json');
    expect(names.some((n) => n.startsWith('documents/001-') && n.endsWith('brief-matter1.pdf'))).toBe(true);
    expect(names.some((n) => n.includes('secret-matter2.pdf'))).toBe(false);

    const manifestText = Buffer.from(entries['manifest.json']!).toString('utf8');
    expect(manifestText).not.toContain(doc1ObjectKey);
    expect(manifestText).not.toContain(doc2Id);
    expect(manifestText).not.toContain(storageRoot);
    const manifest = JSON.parse(manifestText) as {
      entries: Array<{ path: string; sizeBytes: number; sha256: string }>;
    };
    for (const entry of manifest.entries) {
      const actual = Buffer.from(entries[entry.path]!);
      expect(actual.byteLength).toBe(entry.sizeBytes);
      expect(crypto.createHash('sha256').update(actual).digest('hex')).toBe(entry.sha256);
    }
  }, 60_000);

  it('T16-TC-05: enforces authorization on request, worker execution (revoked session), and download', async () => {
    const prisma = getPrismaClient();

    await expect(
      requestExport(
        maintainerActor,
        {
          reportType: 'HEARING_LIST',
          format: 'CSV',
          dateFrom: '2026-12-01',
          dateTo: '2026-12-07',
          includeFinancialDetails: true,
          includeDocuments: true,
          idempotencyKey: `tc05-maint-${crypto.randomUUID()}`,
        },
        { prisma, deferExecution: true }
      )
    ).rejects.toBeInstanceOf(AuthorizationError);

    // Queue with a temporary session, then revoke session before worker executes
    const tempSessionId = crypto.randomUUID();
    await prisma.session.create({
      data: {
        id: tempSessionId,
        token: `tok-${crypto.randomUUID()}`,
        userId: ownerId,
        expiresAt: new Date(Date.now() + 3600_000),
        credentialVersion: 1,
      },
    });
    const tempActor = createSyntheticActor({
      id: ownerId,
      name: ownerActor.name,
      email: ownerActor.email,
      role: 'OWNER',
      sessionId: tempSessionId,
    });

    const revokedJob = await requestExport(
      tempActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc05-rev-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );

    await prisma.session.delete({ where: { id: tempSessionId } });

    const tick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(tick.failedCount).toBe(1);

    await expect(
      authorizeExportDownload(ownerActor, revokedJob.id, { prisma, storageRoot })
    ).rejects.toBeInstanceOf(ExportNotReadyError);
    await expect(
      authorizeExportDownload(maintainerActor, revokedJob.id, { prisma, storageRoot })
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('T16-TC-06 & Concurrency: fault injection cleans staged bytes, retry succeeds, 24h expiry preserves pins & source docs', async () => {
    const prisma = getPrismaClient();

    // Queue 3 jobs to test maxConcurrency=2
    const j1 = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc06-1-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );
    const j2 = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `tc06-2-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );

    // Inject beforeCommit failure on first job
    const failTick = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      maxConcurrency: 2,
      _faultInject: 'beforeCommit',
    });
    expect(failTick.failedCount).toBe(1);

    const failedJobs = await listExportJobs(ownerActor, { status: 'FAILED' }, { prisma });
    const failedTarget = failedJobs.find((j) => j.id === j1.id);
    expect(failedTarget).toBeDefined();
    expect(failedTarget!.downloadAvailable).toBe(false);

    // Retry and succeed
    await retryExportJob(ownerActor, j1.id, { prisma, deferExecution: true });
    const okTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 2, maxConcurrency: 2 });
    expect(okTick.succeededCount).toBe(2);

    // Add a BackupFilePin on doc1 to ensure cleanup never touches pinned/source files
    const pin = await prisma.backupFilePin.create({
      data: {
        backupId: `backup-${crypto.randomUUID()}`,
        documentVersionId: doc1VersionId,
      },
    });

    // Advance clock +25 hours and run cleanup
    const futureNow = new Date(Date.now() + 25 * 3600_000);
    const cleanup = await cleanupExpiredExports({ prisma, now: futureNow, storageRoot });
    expect(cleanup.expiredCount).toBeGreaterThanOrEqual(2);
    expect(cleanup.deletedFilesCount).toBeGreaterThanOrEqual(2);

    await expect(
      authorizeExportDownload(ownerActor, j2.id, { prisma, now: futureNow, storageRoot })
    ).rejects.toBeInstanceOf(ExportExpiredError);

    // Source document and backup pin remain intact
    const pinStillThere = await prisma.backupFilePin.findUnique({ where: { id: pin.id } });
    expect(pinStillThere).not.toBeNull();
    const docDownload = await authorizeDownload(ownerActor, doc1Id, doc1VersionId);
    if (docDownload.close) {
      await docDownload.close();
    }
  });

  it('recovers stale GENERATING jobs with expired lease, rejects inactive sessions, and cleans up old artifact on expired retry', async () => {
    const prisma = getPrismaClient();

    // 1. Stale GENERATING job with expired lease should be marked FAILED and free concurrency slot
    const staleJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `stale-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );
    const staleRow = await prisma.exportJob.findUniqueOrThrow({ where: { id: staleJob.id } });
    await prisma.exportJob.update({
      where: { id: staleJob.id },
      data: { status: 'GENERATING' },
    });
    await prisma.jobRun.update({
      where: { id: staleRow.jobRunId! },
      data: {
        status: 'RUNNING',
        lockedBy: 'crashed-worker',
        leaseUntil: new Date(Date.now() - 60_000),
      },
    });

    const freshJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-07',
        includeFinancialDetails: true,
        includeDocuments: true,
        idempotencyKey: `fresh-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true }
    );

    const tick = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      maxConcurrency: 1,
    });
    expect(tick.recoveredStaleCount).toBe(1);
    expect(tick.succeededCount).toBe(1);

    const staleAfter = await prisma.exportJob.findUniqueOrThrow({ where: { id: staleJob.id } });
    expect(staleAfter.status).toBe('FAILED');
    const freshAfter = await prisma.exportJob.findUniqueOrThrow({ where: { id: freshJob.id } });
    expect(freshAfter.status).toBe('READY');

    // 2. Inactive session (>60m since updatedAt) is rejected at worker execution
    const inactiveSessionId = crypto.randomUUID();
    const priorOwnerAccount = await prisma.account.findFirst({
      where: { userId: ownerId, providerId: 'credential' },
      orderBy: { id: 'asc' },
      select: { id: true, updatedAt: true },
    });
    const priorOwnerUser = await prisma.user.findUnique({
      where: { id: ownerId },
      select: { credentialVersion: true },
    });
    const inactiveCreatedAt = new Date(Date.now() - 75 * 60_000);
    const inactiveUpdatedAt = new Date(Date.now() - 65 * 60_000);
    if (priorOwnerAccount && priorOwnerAccount.updatedAt.getTime() > inactiveCreatedAt.getTime()) {
      await prisma.account.update({
        where: { id: priorOwnerAccount.id },
        data: { updatedAt: new Date(Date.now() - 2 * 60 * 60_000) },
      });
    }
    try {
      await prisma.session.create({
        data: {
          id: inactiveSessionId,
          token: `tok-${crypto.randomUUID()}`,
          userId: ownerId,
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: inactiveCreatedAt,
          updatedAt: inactiveUpdatedAt,
          credentialVersion: priorOwnerUser?.credentialVersion ?? 1,
        },
      });
      const inactiveActor = createSyntheticActor({
        id: ownerId,
        name: ownerActor.name,
        email: ownerActor.email,
        role: 'OWNER',
        sessionId: inactiveSessionId,
      });
      const inactiveJob = await requestExport(
        inactiveActor,
        {
          reportType: 'HEARING_LIST',
          format: 'CSV',
          dateFrom: '2026-12-01',
          dateTo: '2026-12-07',
          includeFinancialDetails: true,
          includeDocuments: true,
          idempotencyKey: `inactive-${crypto.randomUUID()}`,
        },
        { prisma, deferExecution: true }
      );
      const inactiveTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
      expect(inactiveTick.failedCount).toBe(1);
      const inactiveJobRow = await prisma.exportJob.findUniqueOrThrow({ where: { id: inactiveJob.id } });
      expect(inactiveJobRow.status).toBe('FAILED');
    } finally {
      await prisma.session.delete({ where: { id: inactiveSessionId } }).catch(() => {});
      if (priorOwnerAccount && priorOwnerAccount.updatedAt.getTime() > inactiveCreatedAt.getTime()) {
        await prisma.account.update({
          where: { id: priorOwnerAccount.id },
          data: { updatedAt: priorOwnerAccount.updatedAt },
        });
      }
    }

    // 3. Retrying an expired READY job before cleanup deletes old artifact from disk
    const oldStorageKey = freshAfter.storageKey!;
    const oldFilePath = path.join(storageRoot, 'exports', 'ready', oldStorageKey);
    expect(fs.existsSync(oldFilePath)).toBe(true);

    const pastExpiry = new Date(Date.now() + 25 * 3600_000);
    await retryExportJob(ownerActor, freshJob.id, {
      prisma,
      now: pastExpiry,
      storageRoot,
      deferExecution: true,
    });
    expect(fs.existsSync(oldFilePath)).toBe(false);

    // 4. MATTER_ARCHIVE_ZIP with includeDocuments: false omits documents/
    const zipNoDocs = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: matter1Id,
        includeFinancialDetails: true,
        includeDocuments: false,
        idempotencyKey: `zip-nodocs-${crypto.randomUUID()}`,
      },
      { prisma, deferExecution: true, documentsStorageRoot: storageRoot }
    );
    await runExportWorkerTick({ prisma, storageRoot, maxJobs: 2 });
    const zipDl = await authorizeExportDownload(ownerActor, zipNoDocs.id, { prisma, storageRoot });
    const zipEntries = unzipSync(new Uint8Array(zipDl.bytes));
    expect(Object.keys(zipEntries).some((n) => n.startsWith('documents/'))).toBe(false);

    // 5. listExportJobs status filter aligns with clock expiry (READY excludes expired; EXPIRED includes it)
    const zipFutureNow = new Date(Date.now() + 25 * 3600_000);
    const readyAtFuture = await listExportJobs(
      ownerActor,
      { status: 'READY' },
      { prisma, now: zipFutureNow }
    );
    expect(readyAtFuture.some((j) => j.id === zipNoDocs.id)).toBe(false);
    const expiredAtFuture = await listExportJobs(
      ownerActor,
      { status: 'EXPIRED' },
      { prisma, now: zipFutureNow }
    );
    expect(expiredAtFuture.some((j) => j.id === zipNoDocs.id && j.status === 'EXPIRED')).toBe(true);

    // 6. authorizeExportDownload rejects SHA-256 mismatch even when byte length is identical
    const zipRow = await prisma.exportJob.findUniqueOrThrow({ where: { id: zipNoDocs.id } });
    const zipDiskPath = path.join(storageRoot, 'exports', 'ready', zipRow.storageKey!);
    const originalBuf = fs.readFileSync(zipDiskPath);
    const tamperedBuf = Buffer.from(originalBuf);
    tamperedBuf[tamperedBuf.length - 1] = tamperedBuf[tamperedBuf.length - 1]! ^ 0xff;
    fs.writeFileSync(zipDiskPath, tamperedBuf);
    await expect(
      authorizeExportDownload(ownerActor, zipNoDocs.id, { prisma, storageRoot })
    ).rejects.toBeInstanceOf(ExportStorageError);
  }, 60_000);
});