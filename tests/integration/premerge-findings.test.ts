import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { IdempotencyPayloadMismatchError } from '@/lib/idempotency';
import { openMatter, archiveMatter } from '@/modules/matters/matter-service';
import { createReferenceItem, updateReferenceItem } from '@/modules/settings/reference-service';
import { ReferenceValidationError } from '@/modules/settings/reference-types';
import { saveParty } from '@/modules/parties/service';
import { createDeadline, confirmDeadline, listDeadlinesPage, getDeadline } from '@/modules/scheduling/deadline-service';
import { createTask, completeTask, reopenTask, listTasksPage } from '@/modules/productivity/productivity-service';
import { saveFeeAgreementDraft, approveFeeAgreement, postTransaction, postMixedReceipt, recordMatterExpense, reimburseMatterExpense, receiveClientAdvance, transferAdvanceToFee, postRefund, reverseTransaction, postFeeAdjustment, getMatterFinanceSummary } from '@/modules/finance/finance-service';
import { normalizeArabicText } from '@/lib/normalization';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import { parseCsv } from '@/modules/operations/export-csv';
import { buildAuthorizedReportData } from '@/modules/operations/export-data';
import {
  authorizeExportDownload,
  cleanupExpiredExports,
  previewReport,
  requestExport,
  runExportWorkerTick,
} from '@/modules/operations/export-service';
import { MAX_MATTER_ARCHIVE_BYTES } from '@/modules/operations/export-zip';
import { ExportValidationError } from '@/modules/operations/export-types';
import {
  cleanupExpiredImportStaging,
  commitImport,
  getImportBatch,
  IMPORT_TEMPLATE_COLUMNS,
  ImportRollbackBlockedError,
  ImportStorageError,
  ImportValidationError,
  previewImport,
  rollbackImportBatch,
  verifyImportStagingExists,
} from '@/modules/operations';
import { deleteImportStagingIfExists } from '@/modules/operations/import-storage';
import { createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { runTsxScript } from '../helpers/run-tsx-script';
import { createDedicatedTestDatabase } from '../helpers/test-db';
import { verifyExtractedArchiveZip, type FixtureDocDigest } from '../helpers/zip-integrity';
import { assertOrderedHearingCsv, type HearingFixtureRecord } from '../helpers/csv-ordering-oracle';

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

function runPrismaDeploy(dbUrl: string, schemaPath?: string) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const args = ['migrate', 'deploy'];
  if (schemaPath) {
    args.push('--schema', schemaPath);
  }
  return spawnSync(process.execPath, [prismaJs, ...args], {
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf-8',
  });
}

function copyPrismaWithoutLatestMigration(targetDir: string): string {
  const srcPrisma = path.resolve(process.cwd(), 'prisma');
  const destPrisma = path.join(targetDir, 'prisma');
  fs.cpSync(srcPrisma, destPrisma, { recursive: true });
  const migrationsDir = path.join(destPrisma, 'migrations');
  for (const entry of fs.readdirSync(migrationsDir)) {
    if (entry.startsWith('20261211')) {
      fs.rmSync(path.join(migrationsDir, entry), { recursive: true, force: true });
    }
  }
  return path.join(destPrisma, 'schema.prisma');
}

function buildCsv(rows: Array<Partial<Record<(typeof IMPORT_TEMPLATE_COLUMNS)[number], string>>>): Buffer {
  const header = IMPORT_TEMPLATE_COLUMNS.join(',');
  const lines = rows.map((row) =>
    IMPORT_TEMPLATE_COLUMNS.map((col) => {
      const val = row[col] ?? '';
      return /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
    }).join(',')
  );
  return Buffer.from(`\uFEFF${header}\r\n${lines.join('\r\n')}\r\n`, 'utf-8');
}

describe('Pre-merge Real PostgreSQL Integration Suite (P1-01..P1-04, P2-01..P2-05, SQL Triggers)', () => {
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;
  let storageRoot: string;
  let ownerId: string;
  let ownerActor: ReturnType<typeof createSyntheticActor>;
  let seedCourtId: string;

  beforeAll(async () => {
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;
    db = await createDedicatedTestDatabase();
    process.env.TEST_DATABASE_URL = db.url;
    await clearGlobalSingletons();

    const deployRes = runPrismaDeploy(db.url);
    if (deployRes.status !== 0) {
      throw new Error(`prisma migrate deploy failed: ${deployRes.stderr || deployRes.stdout}`);
    }

    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-premerge-int-'));
    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;

    const prisma = getPrismaClient();
    ownerId = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: ownerId,
        name: 'أستاذ الاختبار الموحد',
        email: `owner.${ownerId}@office.eg`,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
      },
    });
    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        secret: 'JBSWY3DPEHPK3PXP',
        backupCodes: '[]',
        verified: true,
      },
    });
    const sessionId = crypto.randomUUID();
    await prisma.session.create({
      data: {
        id: sessionId,
        token: `tok-${sessionId}`,
        userId: ownerId,
        expiresAt: new Date(Date.now() + 24 * 3600_000),
      },
    });
    ownerActor = createSyntheticActor({ id: ownerId, name: 'أستاذ الاختبار الموحد', role: 'OWNER', sessionId });

    const court = await prisma.court.create({
      data: {
        name: 'محكمة استئناف القاهرة',
        nameNormalized: 'محكمة استئناف القاهرة',
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    seedCourtId = court.id;
  }, 120_000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (previousTestDbUrl === undefined) {
      delete process.env.TEST_DATABASE_URL;
    } else {
      process.env.TEST_DATABASE_URL = previousTestDbUrl;
    }
    if (storageRoot) {
      fs.rmSync(storageRoot, { recursive: true, force: true });
    }
    if (db) {
      await db.drop();
    }
  });

  it('P1-01: Deadline pagination, truthful tab counts, >200 records reachability, direct lookup, and empty last page clamp', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية المواعيد P1-01',
      kind: 'LITIGATION',
      idempotencyKey: `p101-matter-${crypto.randomUUID()}`,
    });

    const now = new Date('2026-12-15T10:00:00.000Z');
    const dueToday = await createDeadline(ownerActor, {
      matterId: matter.id,
      title: 'موعد مؤكد اليوم',
      dueDate: '2026-12-15',
      idempotencyKey: `p101-today-${crypto.randomUUID()}`,
    });
    await confirmDeadline(ownerActor, {
      deadlineId: dueToday.id,
      expectedVersion: dueToday.version,
      dueDate: '2026-12-15',
      source: 'MANUAL',
      basisNotes: 'تأكيد الاختبار',
      lawyerReviewed: true,
      idempotencyKey: `p101-conf-today-${crypto.randomUUID()}`,
    });

    const overdue = await createDeadline(ownerActor, {
      matterId: matter.id,
      title: 'موعد متأخر',
      dueDate: '2026-12-10',
      idempotencyKey: `p101-overdue-${crypto.randomUUID()}`,
    });
    await confirmDeadline(ownerActor, {
      deadlineId: overdue.id,
      expectedVersion: overdue.version,
      dueDate: '2026-12-10',
      source: 'MANUAL',
      basisNotes: 'تأكيد الاختبار',
      lawyerReviewed: true,
      idempotencyKey: `p101-conf-overdue-${crypto.randomUUID()}`,
    });

    const draftRows = Array.from({ length: 205 }, (_, i) => ({
      id: crypto.randomUUID(),
      matterId: matter.id,
      title: `مسودة مستقبلية ${String(i + 1).padStart(3, '0')}`,
      status: 'DRAFT' as const,
      dueDate: new Date('2026-12-30T00:00:00.000Z'),
      createdById: ownerId,
      updatedById: ownerId,
      version: 1,
    }));
    await prisma.deadline.createMany({ data: draftRows });

    await prisma.deadline.create({
      data: {
        id: crypto.randomUUID(),
        matterId: matter.id,
        title: 'موعد مغلق',
        status: 'COMPLETED',
        dueDate: new Date('2026-12-12T00:00:00.000Z'),
        completedAt: now,
        completedDate: now,
        completedById: ownerId,
        completionDescription: 'تم التنفيذ',
        createdById: ownerId,
        updatedById: ownerId,
        version: 2,
      },
    });

    const page1All = await listDeadlinesPage(ownerActor, { tab: 'ALL', page: 1, limit: 50 }, { now });
    expect(page1All.counts).toEqual({
      all: 208,
      draft: 205,
      confirmed: 2,
      overdue: 1,
      closed: 1,
    });
    expect(page1All.items.slice(0, 3).map((d) => d.id)).toEqual(
      expect.arrayContaining([overdue.id, dueToday.id])
    );
    const page1Confirmed = await listDeadlinesPage(ownerActor, { tab: 'CONFIRMED', page: 1, limit: 50 }, { now });
    expect(page1Confirmed.items.map((d) => d.id)).toEqual([overdue.id, dueToday.id]);

    const lastDraftId = draftRows[204]!.id;
    const direct = await getDeadline(ownerActor, lastDraftId);
    expect(direct.id).toBe(lastDraftId);

    const seenDraftIds = new Set<string>();
    for (let p = 1; p <= 5; p++) {
      const res = await listDeadlinesPage(ownerActor, { tab: 'DRAFT', page: p, limit: 50 }, { now });
      for (const item of res.items) {
        expect(seenDraftIds.has(item.id)).toBe(false);
        seenDraftIds.add(item.id);
      }
    }
    expect(seenDraftIds.size).toBe(205);

    const clamped = await listDeadlinesPage(ownerActor, { tab: 'DRAFT', page: 99, limit: 50 }, { now });
    expect(clamped.page).toBe(5);
    expect(clamped.items).toHaveLength(5);
  });

  it('P1-02: Failed unlink preserves stagingStorageKey for retry, handles ENOENT, concurrent SKIP LOCKED, and batch-ID mismatch guard', async () => {
    const prisma = getPrismaClient();
    const baseTime = new Date('2026-12-10T10:00:00.000Z');
    const csv = buildCsv([
      { source_row_id: 'P102-1', matter_title: 'ملف تنظيف 1', client_name: 'عميل تنظيف 1' },
    ]);

    const prev = await previewImport(
      ownerActor,
      { sourceNamespace: 'p102-ns', filename: 'p102.csv', csvBytes: csv },
      { storageRoot, now: () => baseTime }
    );

    const afterExpiry = new Date(baseTime.getTime() + 8 * 24 * 3600_000);
    const failCleanup = await cleanupExpiredImportStaging({
      storageRoot,
      now: () => afterExpiry,
      _faultInjectUnlink: async () => {
        throw Object.assign(new Error('EACCES: injected'), { code: 'EACCES' });
      },
    });
    expect(failCleanup.expiredBatchesCount).toBeGreaterThanOrEqual(1);

    const afterFailRow = await prisma.importBatch.findUnique({ where: { id: prev.id } });
    expect(afterFailRow?.status).toBe('EXPIRED');
    expect(afterFailRow?.stagingCleanedUpAt).toBeNull();
    expect(afterFailRow?.stagingStorageKey).toBeTruthy();

    await expect(
      deleteImportStagingIfExists(afterFailRow!.stagingStorageKey!, storageRoot, 'wrong-batch-id')
    ).rejects.toThrow(ImportStorageError);

    const okCleanup = await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    expect(okCleanup.deletedFilesCount).toBeGreaterThanOrEqual(1);
    const afterOkRow = await prisma.importBatch.findUnique({ where: { id: prev.id } });
    expect(afterOkRow?.stagingCleanedUpAt).not.toBeNull();
    expect(await verifyImportStagingExists(afterFailRow!.stagingStorageKey!, storageRoot)).toBe(false);

    // 2. Concurrent cleanup (ENOENT / SKIP LOCKED) is safe
    const [c1, c2] = await Promise.all([
      cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry }),
      cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry }),
    ]);
    expect(c1.deletedFilesCount + c2.deletedFilesCount).toBe(0);

    // 3. Rollback with failed unlink -> DB redacted & stagingStorageKey preserved -> rerun cleanup removes file
    const prevRb = await previewImport(
      ownerActor,
      {
        sourceNamespace: 'p102-rb-ns',
        filename: 'p102-rb.csv',
        csvBytes: buildCsv([{ source_row_id: 'P102-RB-1', matter_title: 'ملف تراجع 1', client_name: 'عميل تراجع 1' }]),
      },
      { storageRoot, now: () => baseTime }
    );
    await commitImport(
      ownerActor,
      { batchId: prevRb.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p102-rb-c-${crypto.randomUUID()}` },
      { storageRoot, now: () => baseTime }
    );
    const rbRes = await rollbackImportBatch(
      ownerActor,
      { batchId: prevRb.id, reason: 'اختبار فشل الحذف' },
      {
        storageRoot,
        now: () => baseTime,
        _faultInjectUnlink: async () => {
          throw Object.assign(new Error('EIO: disk busy'), { code: 'EIO' });
        },
      }
    );
    expect(rbRes.batch.rolledBackAt).not.toBeNull();
    const rbRow = await prisma.importBatch.findUnique({ where: { id: prevRb.id } });
    expect(rbRow?.stagingCleanedUpAt).toBeNull();
    expect(rbRow?.stagingStorageKey).toBeTruthy();

    const rbRetry = await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    expect(rbRetry.deletedFilesCount).toBeGreaterThanOrEqual(1);
    const rbAfter = await prisma.importBatch.findUnique({ where: { id: prevRb.id } });
    expect(rbAfter?.stagingCleanedUpAt).not.toBeNull();

    // 4. Crash after deletion before DB ack (ENOENT on retry) -> converges with deletedFilesCount = 0 & stagingCleanedUpAt set
    const prevCrash = await previewImport(
      ownerActor,
      {
        sourceNamespace: 'p102-enoent-ns',
        filename: 'p102-enoent.csv',
        csvBytes: buildCsv([{ source_row_id: 'P102-ENOENT-1', matter_title: 'ملف مفقود', client_name: 'عميل مفقود' }]),
      },
      { storageRoot, now: () => baseTime }
    );
    const crashRow = await prisma.importBatch.findUnique({ where: { id: prevCrash.id } });
    await deleteImportStagingIfExists(crashRow!.stagingStorageKey!, storageRoot, prevCrash.id);
    const enoentCleanup = await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    expect(enoentCleanup.deletedFilesCount).toBe(0);
    const crashAfter = await prisma.importBatch.findUnique({ where: { id: prevCrash.id } });
    expect(crashAfter?.stagingCleanedUpAt).not.toBeNull();
  });

  it('P1-03a: Hearing CSV export at 1250 tied hearings + maxCsvRows ceiling + special chars + PDF 1000 cap', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية التصدير P1-03a',
      kind: 'LITIGATION',
      idempotencyKey: `p103a-matter-${crypto.randomUUID()}`,
    });
    const proc = await prisma.proceeding.create({
      data: {
        id: crypto.randomUUID(),
        matterId: matter.id,
        courtId: seedCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: '900',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const hearingDate = new Date('2026-12-20T00:00:00.000Z');
    const fixtures1250: HearingFixtureRecord[] = Array.from({ length: 1250 }, (_, i) => ({
      id: `00000000-0000-4000-8000-1250${String(i).padStart(8, '0')}`,
      hearingDateIso: '2026-12-20',
      hearingTime: i < 400 ? '09:00' : i < 900 ? '10:00' : null,
      createdAtMs: hearingDate.getTime() + Math.floor(i / 5) * 1000,
      purposeMarker: `H-TIE-${String(i + 1).padStart(4, '0')}`,
    }));
    const scrambled1250 = [...fixtures1250].reverse();
    await prisma.hearing.createMany({
      data: scrambled1250.map((f) => ({
        id: f.id,
        proceedingId: proc.id,
        hearingDate,
        hearingTime: f.hearingTime,
        status: 'SCHEDULED' as const,
        purpose: f.purposeMarker,
        createdAt: new Date(f.createdAtMs),
        createdById: ownerId,
        updatedById: ownerId,
      })),
    });

    // Out-of-range hearings (dateFrom - 1 and dateTo + 1) must be excluded
    await prisma.hearing.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          proceedingId: proc.id,
          hearingDate: new Date('2026-12-19T00:00:00.000Z'),
          hearingTime: '10:00',
          status: 'SCHEDULED',
          purpose: 'H-OUT-BEFORE',
          createdById: ownerId,
          updatedById: ownerId,
        },
        {
          id: crypto.randomUUID(),
          proceedingId: proc.id,
          hearingDate: new Date('2026-12-21T00:00:00.000Z'),
          hearingTime: '10:00',
          status: 'SCHEDULED',
          purpose: 'H-OUT-AFTER',
          createdById: ownerId,
          updatedById: ownerId,
        },
      ],
    });

    const { matter: archMatter } = await openMatter(ownerActor, {
      title: 'قضية مؤرشفة مستبعدة P1-03a',
      kind: 'LITIGATION',
      idempotencyKey: `p103a-arch-${crypto.randomUUID()}`,
    });
    const archProc = await prisma.proceeding.create({
      data: {
        id: crypto.randomUUID(),
        matterId: archMatter.id,
        courtId: seedCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: '901',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.hearing.create({
      data: {
        id: crypto.randomUUID(),
        proceedingId: archProc.id,
        hearingDate,
        hearingTime: '10:00',
        status: 'COMPLETED',
        purpose: 'H-ARCHIVED-EXCLUDED',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await archiveMatter(ownerActor, {
      matterId: archMatter.id,
      expectedVersion: archMatter.version,
      reason: 'أرشفة اختبار',
      idempotencyKey: `p103a-arch-do-${crypto.randomUUID()}`,
    });

    const job = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p103a-csv-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );

    const tick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    if (tick.succeededCount !== 1) {
      const failedRow = await prisma.exportJob.findUnique({ where: { id: job.id } });
      throw new Error(`P1-03a export worker did not succeed: tick=${JSON.stringify(tick)}, job=${JSON.stringify(failedRow)}`);
    }
    expect(tick.succeededCount).toBe(1);

    const dl = await authorizeExportDownload(ownerActor, job.id, { prisma, storageRoot });
    const parsedRows = parseCsv(dl.bytes);
    assertOrderedHearingCsv({
      parsedRows,
      expectedFixtures: fixtures1250,
      excludedMarkers: ['H-OUT-BEFORE', 'H-OUT-AFTER', 'H-ARCHIVED-EXCLUDED'],
    });

    // Verify default 25_000 ceiling and maxCsvRows boundaries (1250 passes, 1249 rejects)
    const csvDefaultCeiling = await buildAuthorizedReportData(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
      },
      { prisma, outputMode: 'CSV' }
    );
    expect(csvDefaultCeiling.kind).toBe('HEARING_LIST');
    if (csvDefaultCeiling.kind === 'HEARING_LIST') {
      expect(csvDefaultCeiling.rows).toHaveLength(1250);
      expect(csvDefaultCeiling.truncated).toBe(false);
    }

    const csv1250 = await buildAuthorizedReportData(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
      },
      { prisma, outputMode: 'CSV', maxCsvRows: 1250 }
    );
    if (csv1250.kind === 'HEARING_LIST') {
      expect(csv1250.rows).toHaveLength(1250);
    }

    await expect(
      buildAuthorizedReportData(
        ownerActor,
        {
          reportType: 'HEARING_LIST',
          dateFrom: '2026-12-20',
          dateTo: '2026-12-20',
          matterId: matter.id,
          includeFinancialDetails: false,
          includeDocuments: false,
        },
        { prisma, outputMode: 'CSV', maxCsvRows: 1249 }
      )
    ).rejects.toThrow(ExportValidationError);

    // Special-character CSV parsing test (Arabic, "quotes", commas, =SUM(A1), multiline \n)
    const specialDate = new Date(Date.UTC(2026, 11, 23));
    await prisma.hearing.create({
      data: {
        id: crypto.randomUUID(),
        proceedingId: proc.id,
        hearingDate: specialDate,
        hearingTime: '09:30',
        status: 'SCHEDULED',
        purpose: '=SUM(A1), "جلسة خاصة"\nسطر ثاني بالعربية',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const specialJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-23',
        dateTo: '2026-12-23',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p103a-special-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    const specialTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(specialTick.succeededCount).toBe(1);
    const specialDl = await authorizeExportDownload(ownerActor, specialJob.id, { prisma, storageRoot });
    const specialParsed = parseCsv(specialDl.bytes);
    expect(specialParsed).toHaveLength(2);
    const specialPurposeCell = specialParsed[1]![specialParsed[1]!.length - 2] ?? specialParsed[1]!.join(' ');
    expect(specialPurposeCell).toContain('=SUM(A1)');
    expect(specialPurposeCell).toContain('"جلسة خاصة"');
    expect(specialPurposeCell).toContain('\nسطر ثاني بالعربية');

    const pdfData = await buildAuthorizedReportData(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
      },
      { prisma, outputMode: 'PDF' }
    );
    expect(pdfData.kind).toBe('HEARING_LIST');
    if (pdfData.kind === 'HEARING_LIST') {
      expect(pdfData.truncated).toBe(true);
      expect(pdfData.totalRowCount).toBe(1250);
      expect(pdfData.rows).toHaveLength(1000);
    }
  });

  it.each([
    { n: 999, idxCase: 0, proceedingNumber: '902' },
    { n: 1000, idxCase: 1, proceedingNumber: '903' },
    { n: 1001, idxCase: 2, proceedingNumber: '904' },
  ])(
    'P1-03b ($n rows): Independently scoped $n tied hearings CSV + PDF truncation',
    async ({ n, idxCase, proceedingNumber }) => {
      const prisma = getPrismaClient();
      const { matter } = await openMatter(ownerActor, {
        title: `قضية التصدير P1-03b-${n}`,
        kind: 'LITIGATION',
        idempotencyKey: `p103b-matter-${n}-${crypto.randomUUID()}`,
      });
      const proc = await prisma.proceeding.create({
        data: {
          id: crypto.randomUUID(),
          matterId: matter.id,
          courtId: seedCourtId,
          instance: 'FIRST_INSTANCE',
          numberText: proceedingNumber,
          yearLabel: '2027',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });

      const isoDay = `2027-02-${String(10 + idxCase).padStart(2, '0')}`;
      const scopeDate = new Date(`${isoDay}T00:00:00.000Z`);
      const outIsoDay = `2027-02-${String(20 + idxCase).padStart(2, '0')}`;
      const outScopeDate = new Date(`${outIsoDay}T00:00:00.000Z`);
      const caseHex = String(n).padStart(4, '0');
      const scopedFixtures: HearingFixtureRecord[] = Array.from({ length: n }, (_, i) => ({
        id: `00000000-0000-4000-8000-${caseHex}${String(i).padStart(8, '0')}`,
        hearingDateIso: isoDay,
        hearingTime: i % 3 === 0 ? null : i % 2 === 0 ? '09:00' : '10:00',
        createdAtMs: scopeDate.getTime() + Math.floor(i / 4) * 1000,
        purposeMarker: `R09-${n}-${String(i + 1).padStart(4, '0')}`,
      }));
      const scrambledScoped = [...scopedFixtures].reverse();
      await prisma.hearing.createMany({
        data: scrambledScoped.map((f) => ({
          id: f.id,
          proceedingId: proc.id,
          hearingDate: scopeDate,
          hearingTime: f.hearingTime,
          status: 'SCHEDULED' as const,
          purpose: `${f.purposeMarker} "اقتباس", فاصلة\nسطر`,
          createdAt: new Date(f.createdAtMs),
          createdById: ownerId,
          updatedById: ownerId,
        })),
      });
      await prisma.hearing.create({
        data: {
          id: crypto.randomUUID(),
          proceedingId: proc.id,
          hearingDate: outScopeDate,
          hearingTime: '10:00',
          status: 'SCHEDULED',
          purpose: `R09-OUT-${n}`,
          createdById: ownerId,
          updatedById: ownerId,
        },
      });

      const independentCount = await prisma.hearing.count({
        where: { proceedingId: proc.id, hearingDate: scopeDate },
      });
      expect(independentCount).toBe(n);

      const nJob = await requestExport(
        ownerActor,
        {
          reportType: 'HEARING_LIST',
          format: 'CSV',
          dateFrom: isoDay,
          dateTo: isoDay,
          matterId: matter.id,
          includeFinancialDetails: false,
          includeDocuments: false,
          idempotencyKey: `r09-n-${n}-${crypto.randomUUID()}`,
        },
        { deferExecution: true }
      );
      expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 })).succeededCount).toBe(1);
      const nDl = await authorizeExportDownload(ownerActor, nJob.id, { prisma, storageRoot });
      const nParsed = parseCsv(nDl.bytes);
      assertOrderedHearingCsv({
        parsedRows: nParsed,
        expectedFixtures: scopedFixtures,
        excludedMarkers: [`R09-OUT-${n}`],
      });

      const pdfCapData = await buildAuthorizedReportData(
        ownerActor,
        {
          reportType: 'HEARING_LIST',
          dateFrom: isoDay,
          dateTo: isoDay,
          matterId: matter.id,
          includeFinancialDetails: false,
          includeDocuments: false,
        },
        { prisma, outputMode: 'PDF' }
      );
      expect(pdfCapData.kind).toBe('HEARING_LIST');
      if (pdfCapData.kind === 'HEARING_LIST') {
        expect(pdfCapData.totalRowCount).toBe(n);
        expect(pdfCapData.truncated).toBe(n > 1000);
        expect(pdfCapData.rows).toHaveLength(Math.min(n, 1000));
      }
    }
  );

  it('P1-03c: Second deterministic coprime-stride permutation at 1001 tied hearings', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية التصدير P1-03c',
      kind: 'LITIGATION',
      idempotencyKey: `p103c-matter-${crypto.randomUUID()}`,
    });
    const proc = await prisma.proceeding.create({
      data: {
        id: crypto.randomUUID(),
        matterId: matter.id,
        courtId: seedCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: '905',
        yearLabel: '2027',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const perm2Iso = '2027-02-15';
    const perm2Date = new Date(`${perm2Iso}T00:00:00.000Z`);
    const perm2Fixtures: HearingFixtureRecord[] = Array.from({ length: 1001 }, (_, i) => ({
      id: `00000000-0000-4000-8000-2001${String(i).padStart(8, '0')}`,
      hearingDateIso: perm2Iso,
      hearingTime: i % 4 === 0 ? null : i % 2 === 0 ? '08:30' : '11:15',
      createdAtMs: perm2Date.getTime() + Math.floor(i / 6) * 1000,
      purposeMarker: `R11-PERM2-${String(i + 1).padStart(4, '0')}`,
    }));
    const perm2Order: HearingFixtureRecord[] = [];
    for (let k = 1; k <= 1001; k++) {
      perm2Order.push(perm2Fixtures[(k * 37) % 1001]!);
    }
    await prisma.hearing.createMany({
      data: perm2Order.map((f) => ({
        id: f.id,
        proceedingId: proc.id,
        hearingDate: perm2Date,
        hearingTime: f.hearingTime,
        status: 'SCHEDULED' as const,
        purpose: f.purposeMarker,
        createdAt: new Date(f.createdAtMs),
        createdById: ownerId,
        updatedById: ownerId,
      })),
    });
    const perm2Job = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: perm2Iso,
        dateTo: perm2Iso,
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `r11-perm2-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 })).succeededCount).toBe(1);
    const perm2Dl = await authorizeExportDownload(ownerActor, perm2Job.id, { prisma, storageRoot });
    assertOrderedHearingCsv({
      parsedRows: parseCsv(perm2Dl.bytes),
      expectedFixtures: perm2Fixtures,
    });
  });

  it('P1-03d: RepeatableRead concurrent writer isolation + non-retryable error + transient 40001 retry + exhausted 40001 failure', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية التصدير P1-03d',
      kind: 'LITIGATION',
      idempotencyKey: `p103d-matter-${crypto.randomUUID()}`,
    });
    const proc = await prisma.proceeding.create({
      data: {
        id: crypto.randomUUID(),
        matterId: matter.id,
        courtId: seedCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: '906',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const hearingDate = new Date('2026-12-20T00:00:00.000Z');
    const fixtures1250 = Array.from({ length: 1250 }, (_, i) => ({
      id: `00000000-0000-4000-8000-3250${String(i).padStart(8, '0')}`,
      hearingTime: i < 400 ? '09:00' : i < 900 ? '10:00' : null,
      createdAt: new Date(hearingDate.getTime() + Math.floor(i / 5) * 1000),
      purpose: `H-TIE-${String(i + 1).padStart(4, '0')}`,
    }));
    await prisma.hearing.createMany({
      data: fixtures1250.map((f) => ({
        id: f.id,
        proceedingId: proc.id,
        hearingDate,
        hearingTime: f.hearingTime,
        status: 'SCHEDULED' as const,
        purpose: f.purpose,
        createdAt: f.createdAt,
        createdById: ownerId,
        updatedById: ownerId,
      })),
    });

    // Concurrent real PostgreSQL writer test: mutate a hearing in chunk 1/2 after chunk 0 is read inside RepeatableRead
    const targetToMutate = await prisma.hearing.findFirstOrThrow({
      where: { proceedingId: proc.id, purpose: 'H-TIE-0701' },
    });
    const targetToMutateId = targetToMutate.id;
    const concurrentJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p103d-conc-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    let mutatedOnSecondConn = false;
    const concTick = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      _onCsvChunkRead: async (chunkIndex) => {
        if (chunkIndex === 0 && !mutatedOnSecondConn) {
          mutatedOnSecondConn = true;
          const pool2 = new Pool({ connectionString: db.url });
          try {
            await pool2.query(
              `UPDATE "hearing" SET "hearing_date" = '2026-12-25', "purpose" = 'H-MUTATED-OUT' WHERE "id" = $1`,
              [targetToMutateId]
            );
          } finally {
            await pool2.end();
          }
        }
      },
    });
    expect(mutatedOnSecondConn).toBe(true);
    expect(concTick.succeededCount).toBe(1);
    const concDl = await authorizeExportDownload(ownerActor, concurrentJob.id, { prisma, storageRoot });
    const concParsed = parseCsv(concDl.bytes);
    expect(concParsed).toHaveLength(1251);
    expect(concDl.bytes.toString('utf-8')).toContain('H-TIE-0701');
    expect(concDl.bytes.toString('utf-8')).not.toContain('H-MUTATED-OUT');

    // 1) Non-retryable DB error inside RepeatableRead fails cleanly (no fallback outside RepeatableRead, storageKey = null)
    const nonRetryJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p103d-nonretry-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    const nonRetryTick = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      _injectCsvTransactionError: () => new Error('Simulated non-retryable DB error'),
    });
    expect(nonRetryTick.failedCount).toBe(1);
    const nonRetryRow = await prisma.exportJob.findUnique({ where: { id: nonRetryJob.id } });
    expect(nonRetryRow?.status).toBe('FAILED');
    expect(nonRetryRow?.storageKey).toBeNull();
    await expect(authorizeExportDownload(ownerActor, nonRetryJob.id, { prisma, storageRoot })).rejects.toThrow();

    // 2) Transient 40001 on attempt 1 retries entire RepeatableRead transaction and succeeds on attempt 2
    const retryOkJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p103d-retryok-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    const retryOkTick = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      _injectCsvTransactionError: (attempt) =>
        attempt === 1 ? Object.assign(new Error('could not serialize access'), { code: '40001' }) : null,
    });
    expect(retryOkTick.succeededCount).toBe(1);
    const retryOkDl = await authorizeExportDownload(ownerActor, retryOkJob.id, { prisma, storageRoot });
    expect(parseCsv(retryOkDl.bytes)).toHaveLength(1250); // 1249 remaining after targetToMutateId moved + 1 header

    // 3) Persistent 40001 exhausting bounded retries fails cleanly with no downloadable artifact
    const retryExhaustJob = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-20',
        dateTo: '2026-12-20',
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p103d-retryexhaust-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    const retryExhaustTick = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      _injectCsvTransactionError: () => Object.assign(new Error('could not serialize access'), { code: '40001' }),
    });
    expect(retryExhaustTick.failedCount).toBe(1);
    const retryExhaustRow = await prisma.exportJob.findUnique({ where: { id: retryExhaustJob.id } });
    expect(retryExhaustRow?.status).toBe('FAILED');
    expect(retryExhaustRow?.storageKey).toBeNull();
    await expect(authorizeExportDownload(ownerActor, retryExhaustJob.id, { prisma, storageRoot })).rejects.toThrow();
  });

  it('P1-04: Hard stop at 40/100, 100/100 before finalization, 0/100, PARTIALLY_COMMITTED expiry, live lease, and eligible rollback', async () => {
    const prisma = getPrismaClient();
    const baseTime = new Date('2026-12-10T10:00:00.000Z');
    const make100Csv = (ns: string) =>
      buildCsv(
        Array.from({ length: 100 }, (_, i) => ({
          source_row_id: `${ns}-ROW-${String(i + 1).padStart(3, '0')}`,
          matter_title: `ملف ${ns} ${i + 1}`,
          client_name: `موكل ${ns} ${i + 1}`,
        }))
      );

    const prev40 = await previewImport(
      ownerActor,
      { sourceNamespace: 'p104-a', filename: 'p104-a.csv', csvBytes: make100Csv('P104A') },
      { storageRoot, now: () => baseTime }
    );

    await expect(
      commitImport(
        ownerActor,
        { batchId: prev40.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p104-a1-${crypto.randomUUID()}` },
        { storageRoot, now: () => baseTime, _simulateHardStopAfterUnits: 40 }
      )
    ).rejects.toThrow();

    const midBatch = await getImportBatch(ownerActor, prev40.id);
    expect(midBatch.committedRows).toBe(40);

    const resumed = await commitImport(
      ownerActor,
      { batchId: prev40.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p104-a2-${crypto.randomUUID()}` },
      { storageRoot, now: () => new Date(baseTime.getTime() + 60_000) }
    );
    expect(resumed.status).toBe('COMMITTED');
    expect(resumed.committedRows).toBe(100);
    expect(new Set(resumed.rows.map((r) => r.resultMatterId)).size).toBe(100);

    // Eligible rollback succeeds when no later activity
    const rbOk = await rollbackImportBatch(
      ownerActor,
      { batchId: prev40.id, reason: 'تراجع مسموح' },
      { storageRoot }
    );
    expect(rbOk.batch.rolledBackAt).not.toBeNull();

    // Hard stop after 100/100 before parent finalization -> reconciles to COMMITTED
    const prev100 = await previewImport(
      ownerActor,
      { sourceNamespace: 'p104-b', filename: 'p104-b.csv', csvBytes: make100Csv('P104B') },
      { storageRoot, now: () => baseTime }
    );
    await expect(
      commitImport(
        ownerActor,
        { batchId: prev100.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p104-b1-${crypto.randomUUID()}` },
        { storageRoot, now: () => baseTime, _simulateHardStopAfterUnits: 100 }
      )
    ).rejects.toThrow();
    const rec100 = await commitImport(
      ownerActor,
      { batchId: prev100.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p104-b2-${crypto.randomUUID()}` },
      { storageRoot, now: () => new Date(baseTime.getTime() + 60_000) }
    );
    expect(rec100.status).toBe('COMMITTED');
    expect(rec100.committedRows).toBe(100);

    // Linked task blocks rollback
    await createTask(ownerActor, {
      matterId: rec100.rows[0]!.resultMatterId!,
      title: 'مهمة مانعة للتراجع',
      idempotencyKey: `p104-task-${crypto.randomUUID()}`,
    });
    await expect(
      rollbackImportBatch(
        ownerActor,
        { batchId: prev100.id, reason: 'اختبار المنع' },
        { storageRoot }
      )
    ).rejects.toThrow(ImportRollbackBlockedError);

    // Hard stop at 0/100 -> EXPIRED; 40/100 -> PARTIALLY_COMMITTED; live lease skipped
    const prev0 = await previewImport(
      ownerActor,
      { sourceNamespace: 'p104-c0', filename: 'p104-c0.csv', csvBytes: make100Csv('P104C0') },
      { storageRoot, now: () => baseTime }
    );
    await expect(
      commitImport(
        ownerActor,
        { batchId: prev0.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p104-c0-${crypto.randomUUID()}` },
        { storageRoot, now: () => baseTime, _simulateHardStopAfterUnits: 0 }
      )
    ).rejects.toThrow();

    const prevPart = await previewImport(
      ownerActor,
      { sourceNamespace: 'p104-part', filename: 'p104-part.csv', csvBytes: make100Csv('P104PART') },
      { storageRoot, now: () => baseTime }
    );
    await expect(
      commitImport(
        ownerActor,
        { batchId: prevPart.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p104-part-${crypto.randomUUID()}` },
        { storageRoot, now: () => baseTime, _simulateHardStopAfterUnits: 40 }
      )
    ).rejects.toThrow();

    const afterExpiry = new Date(baseTime.getTime() + 8 * 24 * 3600_000);
    await prisma.importBatch.update({
      where: { id: prevPart.id },
      data: { commitLeaseUntil: new Date(afterExpiry.getTime() + 60_000) },
    });
    await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    const skippedLive = await prisma.importBatch.findUnique({ where: { id: prevPart.id } });
    expect(skippedLive?.stagingCleanedUpAt).toBeNull();

    await prisma.importBatch.update({
      where: { id: prevPart.id },
      data: { commitLeaseUntil: new Date(afterExpiry.getTime() - 1000) },
    });
    await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    const expired0 = await prisma.importBatch.findUnique({ where: { id: prev0.id } });
    const expiredPart = await prisma.importBatch.findUnique({ where: { id: prevPart.id } });
    expect(expired0?.status).toBe('EXPIRED');
    expect(expiredPart?.status).toBe('PARTIALLY_COMMITTED');
  }, 60_000);

  it('P2-01: Multi-matter linking, CREATE_NEW for same-name people, unresolved choices, archived target, duplicate source_row_id', async () => {
    const prisma = getPrismaClient();
    const existing = await saveParty(ownerActor, {
      kind: 'PERSON',
      name: 'شركة الموكل الموحد',
      primaryPhone: '01011223344',
      idempotencyKey: `p201-party-${crypto.randomUUID()}`,
    });
    const archivedTarget = await saveParty(ownerActor, {
      kind: 'PERSON',
      name: 'عميل مؤرشف مرفوض',
      primaryPhone: '01099001122',
      idempotencyKey: `p201-arch-${crypto.randomUUID()}`,
    });
    await prisma.party.update({
      where: { id: archivedTarget.party.id },
      data: { archivedAt: new Date() },
    });

    const dupSourcePrev = await previewImport(
      ownerActor,
      {
        sourceNamespace: 'p201-dup-src',
        filename: 'dup-src.csv',
        csvBytes: buildCsv([
          { source_row_id: 'SAME-1', matter_title: 'قضية أ', client_name: 'عميل أ' },
          { source_row_id: 'SAME-1', matter_title: 'قضية ب', client_name: 'عميل ب' },
        ]),
      },
      { storageRoot }
    );
    expect(dupSourcePrev.invalidRows).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(dupSourcePrev.rows)).toContain('DUPLICATE_SOURCE_ROW_IN_BATCH');

    const csv = buildCsv([
      { source_row_id: 'P201-M1', matter_title: 'قضية موحدة 1', client_name: 'شركة الموكل الموحد', client_phone: '01011223344' },
      { source_row_id: 'P201-M2', matter_title: 'قضية موحدة 2', client_name: 'شركة الموكل الموحد', client_phone: '01011223344' },
      { source_row_id: 'P201-M3', matter_title: 'قضية موحدة 3', client_name: 'شركة الموكل الموحد', client_phone: '01011223344' },
    ]);

    const prev = await previewImport(
      ownerActor,
      { sourceNamespace: 'p201-ns', filename: 'p201.csv', csvBytes: csv },
      { storageRoot }
    );
    expect(prev.invalidRows).toBe(0);
    expect(prev.validRows).toBe(3);

    await expect(
      commitImport(
        ownerActor,
        { batchId: prev.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: `p201-unres-${crypto.randomUUID()}` },
        { storageRoot }
      )
    ).rejects.toThrow(ImportValidationError);

    await expect(
      commitImport(
        ownerActor,
        {
          batchId: prev.id,
          approvalMode: 'ALL_OR_NOTHING',
          idempotencyKey: `p201-arch-rej-${crypto.randomUUID()}`,
          partyResolutions: {
            [prev.rows[0]!.id]: { action: 'LINK_EXISTING', partyId: archivedTarget.party.id },
            [prev.rows[1]!.id]: { action: 'LINK_EXISTING', partyId: existing.party.id },
            [prev.rows[2]!.id]: { action: 'LINK_EXISTING', partyId: existing.party.id },
          },
        },
        { storageRoot }
      )
    ).rejects.toThrow();

    const resolutions: Record<string, { action: 'LINK_EXISTING'; partyId: string }> = {};
    for (const r of prev.rows) {
      resolutions[r.id] = { action: 'LINK_EXISTING', partyId: existing.party.id };
    }
    const commitKey = `p201-commit-${crypto.randomUUID()}`;
    const committed = await commitImport(
      ownerActor,
      { batchId: prev.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: commitKey, partyResolutions: resolutions },
      { storageRoot }
    );
    expect(committed.committedRows).toBe(3);
    expect(new Set(committed.rows.map((r) => r.resultMatterId)).size).toBe(3);
    expect(committed.rows.every((r) => r.resultPartyId === existing.party.id)).toBe(true);

    const replayed = await commitImport(
      ownerActor,
      { batchId: prev.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: commitKey, partyResolutions: resolutions },
      { storageRoot }
    );
    expect(replayed.id).toBe(committed.id);

    await rollbackImportBatch(
      ownerActor,
      { batchId: prev.id, reason: 'اختبار الحفاظ على الطرف الموجود' },
      { storageRoot }
    );
    const partyStillExists = await prisma.party.findUnique({ where: { id: existing.party.id } });
    expect(partyStillExists).not.toBeNull();

    const sameNamePrev = await previewImport(
      ownerActor,
      {
        sourceNamespace: 'p201-same-name',
        filename: 'same-name.csv',
        csvBytes: buildCsv([
          { source_row_id: 'SN-1', matter_title: 'قضية تشابه 1', client_name: 'شركة الموكل الموحد' },
          { source_row_id: 'SN-2', matter_title: 'قضية تشابه 2', client_name: 'شركة الموكل الموحد' },
        ]),
      },
      { storageRoot }
    );
    const createNewRes = await commitImport(
      ownerActor,
      {
        batchId: sameNamePrev.id,
        approvalMode: 'ALL_OR_NOTHING',
        idempotencyKey: `p201-cn-${crypto.randomUUID()}`,
        partyResolutions: {
          [sameNamePrev.rows[0]!.id]: { action: 'CREATE_NEW' },
          [sameNamePrev.rows[1]!.id]: { action: 'CREATE_NEW' },
        },
      },
      { storageRoot }
    );
    expect(new Set(createNewRes.rows.map((r) => r.resultPartyId)).size).toBe(2);
    expect(new Set(createNewRes.rows.map((r) => r.resultMatterId)).size).toBe(2);
  });

  it('P2-02: Fresh install, upgrade from T17 (clean + duplicate/blank/Arabic collision failure & remediation), and concurrent create/update', async () => {
    // 0. Prove portable tsx runner actually executes and fails loudly with ERROR: on invalid DB target (not conflict markers)
    const invalidDbCheck = runTsxScript('scripts/Check-ReferenceNameDuplicates.ts', {
      databaseUrl: 'postgresql://bad_user:bad_secret_pass@127.0.0.1:1/nonexistent_db?connect_timeout=1',
      timeoutMs: 15_000,
    });
    expect(invalidDbCheck.error).toBeUndefined();
    expect(invalidDbCheck.signal).toBeNull();
    expect(invalidDbCheck.status).toBe(1);
    expect(invalidDbCheck.stderr).toContain('ERROR:');
    expect(invalidDbCheck.redactedDiagnostics).not.toContain('bad_secret_pass');
    expect(invalidDbCheck.stdout + invalidDbCheck.stderr).not.toContain('DUPLICATE_NAME_NORMALIZED');
    expect(invalidDbCheck.stdout + invalidDbCheck.stderr).not.toContain('NULL_OR_BLANK_NAME_NORMALIZED');
    expect(invalidDbCheck.stdout + invalidDbCheck.stderr).not.toContain('ARABIC_NORMALIZATION_COLLISION');
    expect(invalidDbCheck.stdout + invalidDbCheck.stderr).not.toContain('FAILED: Reference table conflicts');

    // 1. Fresh install verification
    const freshDb = await createDedicatedTestDatabase();
    try {
      expect(runPrismaDeploy(freshDb.url).status).toBe(0);
      const pool = new Pool({ connectionString: freshDb.url });
      try {
        const idxRes = await pool.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE tablename IN ('court', 'practice_area', 'storage_location')`
        );
        const names = idxRes.rows.map((r) => r.indexname);
        expect(names).toContain('court_nameNormalized_key');
        expect(names).toContain('practice_area_nameNormalized_key');
        expect(names).toContain('storage_location_nameNormalized_key');
      } finally {
        await pool.end();
      }
    } finally {
      await freshDb.drop();
    }

    // 2. Clean upgrade from T17 (20261210010000_t17_csv_import) with active + inactive rows + linked matters/proceedings
    const tempPrismaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-p202-mig-'));
    const preSchema = copyPrismaWithoutLatestMigration(tempPrismaRoot);
    const upgradeCleanDb = await createDedicatedTestDatabase();
    try {
      expect(runPrismaDeploy(upgradeCleanDb.url, preSchema).status).toBe(0);
      const pool = new Pool({ connectionString: upgradeCleanDb.url });
      const cleanCourtActiveId = crypto.randomUUID();
      const cleanCourtInactiveId = crypto.randomUUID();
      const cleanPaActiveId = crypto.randomUUID();
      const cleanPaInactiveId = crypto.randomUUID();
      const cleanSlActiveId = crypto.randomUUID();
      const cleanSlInactiveId = crypto.randomUUID();
      const cleanMatterId = crypto.randomUUID();
      const cleanProceedingId = crypto.randomUUID();
      try {
        await pool.query(
          `INSERT INTO "court" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'محكمة ترقية نظيفة', 'محكمه ترقيه نظيفه', true, $3, $3, NOW(), NOW()),
           ($2, 'محكمة ترقية معطلة', 'محكمه ترقيه معطله', false, $3, $3, NOW(), NOW())`,
          [cleanCourtActiveId, cleanCourtInactiveId, ownerId]
        );
        await pool.query(
          `INSERT INTO "practice_area" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'تجاري ترقية', 'تجاري ترقيه', true, $3, $3, NOW(), NOW()),
           ($2, 'مدني معطل', 'مدني معطل', false, $3, $3, NOW(), NOW())`,
          [cleanPaActiveId, cleanPaInactiveId, ownerId]
        );
        await pool.query(
          `INSERT INTO "storage_location" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'خزانة أ1', 'خزانه ا1', true, $3, $3, NOW(), NOW()),
           ($2, 'خزانة قديمة', 'خزانه قديمه', false, $3, $3, NOW(), NOW())`,
          [cleanSlActiveId, cleanSlInactiveId, ownerId]
        );
        await pool.query(
          `INSERT INTO "matter" ("id","fileCode","title","kind","practiceAreaId","paperLocationId","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, '2026-CLN-001', 'قضية ترقية نظيفة', 'LITIGATION', $2, $3, $4, $4, NOW(), NOW())`,
          [cleanMatterId, cleanPaActiveId, cleanSlActiveId, ownerId]
        );
        await pool.query(
          `INSERT INTO "proceeding" ("id","matterId","courtId","instance","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, $2, $3, 'FIRST_INSTANCE', $4, $4, NOW(), NOW())`,
          [cleanProceedingId, cleanMatterId, cleanCourtActiveId, ownerId]
        );
      } finally {
        await pool.end();
      }

      const cleanCheck = runTsxScript('scripts/Check-ReferenceNameDuplicates.ts', {
        databaseUrl: upgradeCleanDb.url,
      });
      expect(cleanCheck.error).toBeUndefined();
      expect(cleanCheck.signal).toBeNull();
      expect(cleanCheck.status).toBe(0);
      expect(cleanCheck.stdout).toContain('PASS: All reference tables are clean');
      expect(runPrismaDeploy(upgradeCleanDb.url).status).toBe(0);

      const poolAfter = new Pool({ connectionString: upgradeCleanDb.url });
      try {
        const idxRes = await poolAfter.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE tablename IN ('court', 'practice_area', 'storage_location')`
        );
        const names = idxRes.rows.map((r) => r.indexname);
        expect(names).toContain('court_nameNormalized_key');
        expect(names).toContain('practice_area_nameNormalized_key');
        expect(names).toContain('storage_location_nameNormalized_key');
      } finally {
        await poolAfter.end();
      }
    } finally {
      await upgradeCleanDb.drop();
    }

    // 3. Upgrade failure with active/inactive duplicates in EACH of court, practice_area, storage_location + linked matters/proceedings + blank/whitespace nameNormalized + documented recovery
    const upgradeDupDb = await createDedicatedTestDatabase();
    try {
      expect(runPrismaDeploy(upgradeDupDb.url, preSchema).status).toBe(0);
      const pool = new Pool({ connectionString: upgradeDupDb.url });
      const dupCourtId1 = crypto.randomUUID();
      const dupCourtId2 = crypto.randomUUID();
      const blankCourtId = crypto.randomUUID();
      const dupPaId1 = crypto.randomUUID();
      const dupPaId2 = crypto.randomUUID();
      const emptyPaId = crypto.randomUUID();
      const dupSlId1 = crypto.randomUUID();
      const dupSlId2 = crypto.randomUUID();
      const linkedMatterId = crypto.randomUUID();
      const linkedProceedingId = crypto.randomUUID();
      try {
        await pool.query(
          `INSERT INTO "court" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'محكمة القاهرة', 'محكمه القاهره', true, $4, $4, NOW(), NOW()),
           ($2, 'محكمه القاهره', 'محكمه القاهره', false, $4, $4, NOW(), NOW()),
           ($3, 'محكمة بدون تطبيع', '   ', true, $4, $4, NOW(), NOW())`,
          [dupCourtId1, dupCourtId2, blankCourtId, ownerId]
        );
        await pool.query(
          `INSERT INTO "practice_area" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'قانون العمل', 'قانون العمل', true, $4, $4, NOW(), NOW()),
           ($2, 'قانون العمل مكرر', 'قانون العمل', false, $4, $4, NOW(), NOW()),
           ($3, 'تخصص فارغ', '', true, $4, $4, NOW(), NOW())`,
          [dupPaId1, dupPaId2, emptyPaId, ownerId]
        );
        await pool.query(
          `INSERT INTO "storage_location" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'دولاب ١', 'دولاب ١', true, $3, $3, NOW(), NOW()),
           ($2, 'دولاب 1', 'دولاب ١', false, $3, $3, NOW(), NOW())`,
          [dupSlId1, dupSlId2, ownerId]
        );
        await pool.query(
          `INSERT INTO "matter" ("id","fileCode","title","kind","practiceAreaId","paperLocationId","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, '2026-DUP-001', 'قضية مرتبطة بتكرار', 'LITIGATION', $2, $3, $4, $4, NOW(), NOW())`,
          [linkedMatterId, dupPaId2, dupSlId2, ownerId]
        );
        await pool.query(
          `INSERT INTO "proceeding" ("id","matterId","courtId","instance","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, $2, $3, 'FIRST_INSTANCE', $4, $4, NOW(), NOW())`,
          [linkedProceedingId, linkedMatterId, dupCourtId2, ownerId]
        );
      } finally {
        await pool.end();
      }

      const dupCheckFail = runTsxScript('scripts/Check-ReferenceNameDuplicates.ts', {
        databaseUrl: upgradeDupDb.url,
      });
      expect(dupCheckFail.error).toBeUndefined();
      expect(dupCheckFail.signal).toBeNull();
      expect(dupCheckFail.status).toBe(1);
      expect(dupCheckFail.stderr).toContain('FAILED: Reference table conflicts');
      expect(dupCheckFail.stderr).not.toContain('ERROR:');
      expect(dupCheckFail.stdout).toContain('DUPLICATE_NAME_NORMALIZED');
      expect(dupCheckFail.stdout).toContain('NULL_OR_BLANK_NAME_NORMALIZED');
      expect(dupCheckFail.stdout).toContain('proceedings=1');
      expect(dupCheckFail.stdout).toContain('matters=1');

      const deployFail = runPrismaDeploy(upgradeDupDb.url);
      expect(deployFail.status).not.toBe(0);
      const deployOutput = `${deployFail.stdout ?? ''}\n${deployFail.stderr ?? ''}`;
      expect(deployOutput).toContain('kind=NULL_OR_BLANK');
      expect(deployOutput).toContain('kind=DUPLICATE');
      expect(deployOutput).toContain('table=court');
      expect(deployOutput).toContain('table=practice_area');
      expect(deployOutput).toContain('table=storage_location');

      const poolCheck = new Pool({ connectionString: upgradeDupDb.url });
      try {
        const oldIdx = await poolCheck.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE tablename IN ('court', 'practice_area', 'storage_location')`
        );
        const oldIdxNames = oldIdx.rows.map((r) => r.indexname);
        expect(oldIdxNames).toContain('court_nameNormalized_idx');
        expect(oldIdxNames).toContain('practice_area_nameNormalized_idx');
        expect(oldIdxNames).toContain('storage_location_nameNormalized_idx');

        // Verify all rows and FK links remain intact after failed migration
        const counts = await poolCheck.query<{ c: number; pa: number; sl: number; m_pa: string | null; m_sl: string | null; p_c: string }>(
          `SELECT
             (SELECT COUNT(*)::INT FROM "court") AS c,
             (SELECT COUNT(*)::INT FROM "practice_area") AS pa,
             (SELECT COUNT(*)::INT FROM "storage_location") AS sl,
             (SELECT "practiceAreaId" FROM "matter" WHERE "id" = $1) AS m_pa,
             (SELECT "paperLocationId" FROM "matter" WHERE "id" = $1) AS m_sl,
             (SELECT "courtId" FROM "proceeding" WHERE "id" = $2) AS p_c`,
          [linkedMatterId, linkedProceedingId]
        );
        expect(counts.rows[0]).toEqual({
          c: 3,
          pa: 3,
          sl: 2,
          m_pa: dupPaId2,
          m_sl: dupSlId2,
          p_c: dupCourtId2,
        });

        // Documented recovery: disambiguate conflicting rows and backfill blank nameNormalized
        await poolCheck.query(
          `UPDATE "court" SET "name" = 'محكمة القاهرة ٢', "nameNormalized" = $2 WHERE "id" = $1`,
          [dupCourtId2, normalizeArabicText('محكمة القاهرة ٢')]
        );
        await poolCheck.query(
          `UPDATE "court" SET "nameNormalized" = $2 WHERE "id" = $1`,
          [blankCourtId, normalizeArabicText('محكمة بدون تطبيع')]
        );
        await poolCheck.query(
          `UPDATE "practice_area" SET "name" = 'قانون العمل التجاري', "nameNormalized" = $2 WHERE "id" = $1`,
          [dupPaId2, normalizeArabicText('قانون العمل التجاري')]
        );
        await poolCheck.query(
          `UPDATE "practice_area" SET "nameNormalized" = $2 WHERE "id" = $1`,
          [emptyPaId, normalizeArabicText('تخصص فارغ')]
        );
        await poolCheck.query(
          `UPDATE "storage_location" SET "name" = 'دولاب ٢', "nameNormalized" = $2 WHERE "id" = $1`,
          [dupSlId2, normalizeArabicText('دولاب ٢')]
        );
      } finally {
        await poolCheck.end();
      }

      const dupCheckPass = runTsxScript('scripts/Check-ReferenceNameDuplicates.ts', {
        databaseUrl: upgradeDupDb.url,
      });
      expect(dupCheckPass.error).toBeUndefined();
      expect(dupCheckPass.signal).toBeNull();
      expect(dupCheckPass.status).toBe(0);
      expect(dupCheckPass.stdout).toContain('PASS: All reference tables are clean');

      const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
      const resolveRes = spawnSync(
        process.execPath,
        [prismaJs, 'migrate', 'resolve', '--rolled-back', '20261211000000_audit_review_hardening'],
        {
          env: { ...process.env, DATABASE_URL: upgradeDupDb.url, NODE_ENV: 'test' },
          encoding: 'utf-8',
        }
      );
      expect(resolveRes.status).toBe(0);
      expect(runPrismaDeploy(upgradeDupDb.url).status).toBe(0);

      const poolPostRecovery = new Pool({ connectionString: upgradeDupDb.url });
      try {
        const newIdx = await poolPostRecovery.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE tablename IN ('court', 'practice_area', 'storage_location')`
        );
        const newIdxNames = newIdx.rows.map((r) => r.indexname);
        expect(newIdxNames).toContain('court_nameNormalized_key');
        expect(newIdxNames).toContain('practice_area_nameNormalized_key');
        expect(newIdxNames).toContain('storage_location_nameNormalized_key');

        const fkAfter = await poolPostRecovery.query<{ m_pa: string | null; m_sl: string | null; p_c: string }>(
          `SELECT
             (SELECT "practiceAreaId" FROM "matter" WHERE "id" = $1) AS m_pa,
             (SELECT "paperLocationId" FROM "matter" WHERE "id" = $1) AS m_sl,
             (SELECT "courtId" FROM "proceeding" WHERE "id" = $2) AS p_c`,
          [linkedMatterId, linkedProceedingId]
        );
        expect(fkAfter.rows[0]).toEqual({
          m_pa: dupPaId2,
          m_sl: dupSlId2,
          p_c: dupCourtId2,
        });
      } finally {
        await poolPostRecovery.end();
      }
    } finally {
      await upgradeDupDb.drop();
    }

    // 4. Arabic normalization collision (distinct stored nameNormalized strings whose normalizeArabicText(name) matches)
    const upgradeArabicDb = await createDedicatedTestDatabase();
    try {
      expect(runPrismaDeploy(upgradeArabicDb.url, preSchema).status).toBe(0);
      const pool = new Pool({ connectionString: upgradeArabicDb.url });
      try {
        await pool.query(
          `INSERT INTO "court" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'محكمة الإسكندرية', 'distinct_key_1', true, $3, $3, NOW(), NOW()),
           ($2, 'محكمه الاسكندريه', 'distinct_key_2', true, $3, $3, NOW(), NOW())`,
          [crypto.randomUUID(), crypto.randomUUID(), ownerId]
        );
      } finally {
        await pool.end();
      }

      const arabicCheck = runTsxScript('scripts/Check-ReferenceNameDuplicates.ts', {
        databaseUrl: upgradeArabicDb.url,
      });
      expect(arabicCheck.error).toBeUndefined();
      expect(arabicCheck.signal).toBeNull();
      expect(arabicCheck.status).toBe(1);
      expect(arabicCheck.stderr).toContain('FAILED: Reference table conflicts');
      expect(arabicCheck.stderr).not.toContain('ERROR:');
      expect(arabicCheck.stdout).toContain('ARABIC_NORMALIZATION_COLLISION');
      expect(arabicCheck.stdout).not.toContain('DUPLICATE_NAME_NORMALIZED');
    } finally {
      await upgradeArabicDb.drop();
      fs.rmSync(tempPrismaRoot, { recursive: true, force: true });
    }

    // 5. Concurrent createReferenceItem and updateReferenceItem uniqueness across COURT, PRACTICE_AREA, STORAGE_LOCATION
    for (const refType of ['COURT', 'PRACTICE_AREA', 'STORAGE_LOCATION'] as const) {
      const uniqueName = `مرجع تزامن ${refType} ${crypto.randomUUID().slice(0, 8)}`;
      const [r1, r2] = await Promise.allSettled([
        createReferenceItem(ownerActor, {
          type: refType,
          name: uniqueName,
          idempotencyKey: `p202-${refType}-c1-${crypto.randomUUID()}`,
        }),
        createReferenceItem(ownerActor, {
          type: refType,
          name: uniqueName,
          idempotencyKey: `p202-${refType}-c2-${crypto.randomUUID()}`,
        }),
      ]);
      expect([r1, r2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(ReferenceValidationError);

      const itemA = await createReferenceItem(ownerActor, {
        type: refType,
        name: `مرجع أ ${refType} ${crypto.randomUUID().slice(0, 6)}`,
        idempotencyKey: `p202-${refType}-ua-${crypto.randomUUID()}`,
      });
      const itemB = await createReferenceItem(ownerActor, {
        type: refType,
        name: `مرجع ب ${refType} ${crypto.randomUUID().slice(0, 6)}`,
        idempotencyKey: `p202-${refType}-ub-${crypto.randomUUID()}`,
      });
      const targetRename = `مرجع موحد ${refType} ${crypto.randomUUID().slice(0, 6)}`;
      const [u1, u2] = await Promise.allSettled([
        updateReferenceItem(ownerActor, {
          type: refType,
          id: itemA.id,
          expectedVersion: itemA.version,
          name: targetRename,
          isActive: true,
          idempotencyKey: `p202-${refType}-u1-${crypto.randomUUID()}`,
        }),
        updateReferenceItem(ownerActor, {
          type: refType,
          id: itemB.id,
          expectedVersion: itemB.version,
          name: targetRename,
          isActive: true,
          idempotencyKey: `p202-${refType}-u2-${crypto.randomUUID()}`,
        }),
      ]);
      expect([u1, u2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const uRej = [u1, u2].find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(uRej.reason).toBeInstanceOf(ReferenceValidationError);
    }
  }, 180_000);

  it('P2-03 & P2-04: Export 3-way commit verification, orphan cleanup, and MATTER_ARCHIVE_ZIP coverage/limits', async () => {
    const prisma = getPrismaClient();

    const jobVerifyFail = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-02',
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p203-vf-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    const tickVerifyFail = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      _faultInject: 'afterCommitLostAckAndVerifyFail',
    });
    if (tickVerifyFail.succeededCount !== 1 && tickVerifyFail.claimedCount === 0) {
      const jobRow = await prisma.exportJob.findUnique({ where: { id: jobVerifyFail.id } });
      throw new Error(`P2-03 export worker did not claim/succeed: tick=${JSON.stringify(tickVerifyFail)}, job=${JSON.stringify(jobRow)}`);
    }
    const dl = await authorizeExportDownload(ownerActor, jobVerifyFail.id, { prisma, storageRoot });
    const sha = crypto.createHash('sha256').update(dl.bytes).digest('hex');
    expect(dl.bytes.byteLength).toBe(dl.job.sizeBytes);
    expect(sha).toBe(dl.job.sha256);

    const jobBefore = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-02',
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p203-bc-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    const tickBefore = await runExportWorkerTick({
      prisma,
      storageRoot,
      maxJobs: 1,
      _faultInject: 'beforeCommit',
    });
    expect(tickBefore.failedCount).toBe(1);
    const failedRow = await prisma.exportJob.findUnique({ where: { id: jobBefore.id } });
    expect(failedRow?.storageKey).toBeNull();

    const readyOrphanDir = path.join(storageRoot, 'exports', 'ready', 'e', '2026', '12');
    fs.mkdirSync(readyOrphanDir, { recursive: true });
    const orphanFile = path.join(readyOrphanDir, 'genuine-orphan.csv');
    fs.writeFileSync(orphanFile, 'orphan,data\n', 'utf-8');
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(orphanFile, oldTime, oldTime);
    const cleaned = await cleanupExpiredExports({
      prisma,
      storageRoot,
      now: new Date(),
      orphanGraceMs: 0,
    });
    expect(cleaned.sweptOrphanCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(orphanFile)).toBe(false);

    const { matter: zipMatter } = await openMatter(ownerActor, {
      title: 'قضية أرشيف P2-04',
      kind: 'LITIGATION',
      idempotencyKey: `p204-m1-${crypto.randomUUID()}`,
    });
    const { matter: otherMatter } = await openMatter(ownerActor, {
      title: 'قضية أخرى P2-04',
      kind: 'LITIGATION',
      idempotencyKey: `p204-m2-${crypto.randomUUID()}`,
    });

    const docStorage = createLocalDocumentStorage(storageRoot);
    const writeDocFile = async (docId: string, verId: string, content: string, ready: boolean, mId: string) => {
      const objKey = docStorage.generateReadyKey(docId, 1, '.pdf');
      const buf = Buffer.from(content, 'utf-8');
      if (ready) {
        await docStorage.writeReadyBytes(objKey, buf);
      }
      await prisma.document.create({
        data: {
          id: docId,
          matterId: mId,
          title: `مستند ${docId.slice(0, 4)}`,
          titleNormalized: `مستند ${docId.slice(0, 4)}`,
          documentType: 'CONTRACT',
          createdById: ownerId,
          updatedById: ownerId,
          currentVersionId: null,
        },
      });
      await prisma.documentVersion.create({
        data: {
          id: verId,
          documentId: docId,
          versionNumber: 1,
          originalFilename: 'duplicate-name.pdf',
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: buf.byteLength,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          objectKey: objKey,
          uploadStatus: ready ? 'READY' : 'UPLOADING',
          scanStatus: ready ? 'CLEAN' : 'PENDING',
          createdById: ownerId,
        },
      });
      await prisma.document.update({
        where: { id: docId },
        data: { currentVersionId: verId },
      });
    };

    const d1 = crypto.randomUUID();
    const d2 = crypto.randomUUID();
    const dUnavail = crypto.randomUUID();
    const dOther = crypto.randomUUID();
    await writeDocFile(d1, crypto.randomUUID(), '%PDF-1.4 doc1', true, zipMatter.id);
    await writeDocFile(d2, crypto.randomUUID(), '%PDF-1.4 doc2', true, zipMatter.id);
    await writeDocFile(dUnavail, crypto.randomUUID(), '%PDF-1.4 pending', false, zipMatter.id);
    await writeDocFile(dOther, crypto.randomUUID(), '%PDF-1.4 other', true, otherMatter.id);

    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: zipMatter.id,
        selectedDocumentIds: [dOther],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `p204-cross-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow();

    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: zipMatter.id,
        selectedDocumentIds: [dUnavail],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `p204-unavail-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow();

    const zipJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: zipMatter.id,
        selectedDocumentIds: [d1],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `p204-subset-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    const zipTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    if (zipTick.succeededCount !== 1) {
      const failedZipRow = await prisma.exportJob.findUnique({ where: { id: zipJob.id } });
      throw new Error(
        `P2-04 export worker did not succeed: tick=${JSON.stringify(zipTick)}, job=${JSON.stringify(failedZipRow)}`
      );
    }
    const zipDl = await authorizeExportDownload(ownerActor, zipJob.id, { prisma, storageRoot });
    const entries = unzipSync(new Uint8Array(zipDl.bytes));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']!));
    expect(manifest.coverage).toMatchObject({
      coverageStatus: 'PARTIAL_SELECTION',
      isCompleteArchive: false,
      includedDocumentCount: 1,
      totalReadyDocumentCount: 2,
      omittedReadyDocumentCount: 1,
      unavailableDocumentsCount: 1,
      documentsIntentionallyExcluded: false,
      documentsAccessRestricted: false,
      isPartialSelection: true,
      selectedDocumentIds: [d1],
    });

    // R02: Archived doc is excluded from preview & rejected if explicitly selected
    const dArchived = crypto.randomUUID();
    await writeDocFile(dArchived, crypto.randomUUID(), '%PDF-1.4 archived', true, zipMatter.id);
    await prisma.document.update({ where: { id: dArchived }, data: { archivedAt: new Date() } });
    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: zipMatter.id,
        selectedDocumentIds: [dArchived],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `p204-arch-sel-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);

    // R02: includeDocuments: false on a matter WITH ready docs -> DOCUMENTS_EXCLUDED
    const exclJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: zipMatter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `p204-excl-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    const exclTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(exclTick.succeededCount).toBe(1);
    const exclDl = await authorizeExportDownload(ownerActor, exclJob.id, { prisma, storageRoot });
    const exclEntries = unzipSync(new Uint8Array(exclDl.bytes));
    const exclManifest = JSON.parse(strFromU8(exclEntries['manifest.json']!));
    expect(exclManifest.coverage).toMatchObject({
      coverageStatus: 'DOCUMENTS_EXCLUDED',
      isCompleteArchive: false,
      documentsIntentionallyExcluded: true,
      totalReadyDocumentCount: 2,
      includedDocumentCount: 0,
      omittedReadyDocumentCount: 2,
    });

    // R02: 0 ready docs -> isCompleteArchive: true, coverageStatus: COMPLETE
    const { matter: emptyMatter } = await openMatter(ownerActor, {
      title: 'قضية بدون مستندات R02',
      kind: 'LITIGATION',
      idempotencyKey: `r02-empty-${crypto.randomUUID()}`,
    });
    const emptyPreview = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: emptyMatter.id,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    expect(emptyPreview.data.kind).toBe('MATTER_ARCHIVE_ZIP');
    if (emptyPreview.data.kind === 'MATTER_ARCHIVE_ZIP') {
      expect(emptyPreview.data.totalReadyDocumentsCount).toBe(0);
      expect(emptyPreview.data.exceedsArchiveLimit).toBe(false);
    }
    const emptyJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: emptyMatter.id,
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-empty-job-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 })).succeededCount).toBe(1);
    const emptyDl = await authorizeExportDownload(ownerActor, emptyJob.id, { prisma, storageRoot });
    const emptyManifest = JSON.parse(strFromU8(unzipSync(new Uint8Array(emptyDl.bytes))['manifest.json']!));
    expect(emptyManifest.coverage).toMatchObject({
      coverageStatus: 'COMPLETE',
      isCompleteArchive: true,
      includedDocumentCount: 0,
      totalReadyDocumentCount: 0,
      omittedReadyDocumentCount: 0,
    });

    // R02: Multi-batch coverage (4 docs across 2 batches of 2) + duplicate filenames
    const { matter: multiBatchMatter } = await openMatter(ownerActor, {
      title: 'قضية دفعات متعددة R02',
      kind: 'LITIGATION',
      idempotencyKey: `r02-multi-${crypto.randomUUID()}`,
    });
    const mbDocs: Array<{ id: string; sha256: string }> = [];
    for (let i = 0; i < 4; i++) {
      const id = crypto.randomUUID();
      const content = `%PDF-1.4 multibatch-${i}-${crypto.randomUUID()}`;
      await writeDocFile(id, crypto.randomUUID(), content, true, multiBatchMatter.id);
      mbDocs.push({ id, sha256: crypto.createHash('sha256').update(Buffer.from(content, 'utf-8')).digest('hex') });
    }
    const b1Job = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: multiBatchMatter.id,
        selectedDocumentIds: [mbDocs[0]!.id, mbDocs[1]!.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-mb1-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    const b2Job = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: multiBatchMatter.id,
        selectedDocumentIds: [mbDocs[2]!.id, mbDocs[3]!.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-mb2-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 2 })).succeededCount).toBe(2);
    const b1Manifest = JSON.parse(strFromU8(unzipSync(new Uint8Array((await authorizeExportDownload(ownerActor, b1Job.id, { prisma, storageRoot })).bytes))['manifest.json']!));
    const b2Manifest = JSON.parse(strFromU8(unzipSync(new Uint8Array((await authorizeExportDownload(ownerActor, b2Job.id, { prisma, storageRoot })).bytes))['manifest.json']!));
    const combinedDocEntries = [...b1Manifest.entries, ...b2Manifest.entries].filter((e: { documentId?: string }) => Boolean(e.documentId));
    expect(combinedDocEntries).toHaveLength(4);
    expect(new Set(combinedDocEntries.map((e: { documentId: string }) => e.documentId))).toEqual(new Set(mbDocs.map((d) => d.id)));
    for (const expectedDoc of mbDocs) {
      const found = combinedDocEntries.find((e: { documentId: string; sha256: string }) => e.documentId === expectedDoc.id);
      expect(found?.sha256).toBe(expectedDoc.sha256);
    }

    // R02: Inventory mutation between requestExport and worker execution -> worker marks job FAILED, storageKey = null
    const mutJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: multiBatchMatter.id,
        selectedDocumentIds: [mbDocs[0]!.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-mut-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    await prisma.document.update({ where: { id: mbDocs[0]!.id }, data: { archivedAt: new Date() } });
    const mutTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(mutTick.failedCount).toBe(1);
    const mutRow = await prisma.exportJob.findUnique({ where: { id: mutJob.id } });
    expect(mutRow?.status).toBe('FAILED');
    expect(mutRow?.storageKey).toBeNull();

    // R02: 999, 1000, and 1001 ready documents via fast bulk seeding
    const { matter: scaleMatter } = await openMatter(ownerActor, {
      title: 'قضية 1001 مستند R02',
      kind: 'LITIGATION',
      idempotencyKey: `r02-1001-${crypto.randomUUID()}`,
    });
    const seedBulkDocs = async (count: number, startIdx: number) => {
      const docs: Array<{ id: string; verId: string; objKey: string; sha256: string; sizeBytes: number; idx: number }> = [];
      const docRows = [];
      const verRows = [];
      for (let i = 0; i < count; i++) {
        const idx = startIdx + i;
        const docId = crypto.randomUUID();
        const verId = crypto.randomUUID();
        const objKey = docStorage.generateReadyKey(docId, 1, '.pdf');
        const contentBuf = Buffer.from(`%PDF-1.4 bulk-${idx}`, 'utf-8');
        // Write physical file for doc #1 and doc #1001 (and sample) so real worker download succeeds
        if (idx === 1 || idx === 1001) {
          await docStorage.writeReadyBytes(objKey, contentBuf);
        }
        const sha256 = crypto.createHash('sha256').update(contentBuf).digest('hex');
        docs.push({ id: docId, verId, objKey, sha256, sizeBytes: contentBuf.byteLength, idx });
        docRows.push({
          id: docId,
          matterId: scaleMatter.id,
          title: `مستند ضخم ${String(idx).padStart(4, '0')}`,
          titleNormalized: `مستند ضخم ${String(idx).padStart(4, '0')}`,
          documentType: 'CONTRACT' as const,
          createdById: ownerId,
          updatedById: ownerId,
          currentVersionId: null,
        });
        verRows.push({
          id: verId,
          documentId: docId,
          versionNumber: 1,
          originalFilename: `doc-${String(idx).padStart(4, '0')}.pdf`,
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: contentBuf.byteLength,
          sha256,
          objectKey: objKey,
          uploadStatus: 'READY' as const,
          scanStatus: 'CLEAN' as const,
          createdById: ownerId,
        });
      }
      await prisma.document.createMany({ data: docRows });
      await prisma.documentVersion.createMany({ data: verRows });
      await prisma.$executeRawUnsafe(
        `UPDATE "document" d SET "current_version_id" = dv."id" FROM "document_version" dv WHERE dv."document_id" = d."id" AND d."matter_id" = $1 AND d."current_version_id" IS NULL`,
        scaleMatter.id
      );
      return docs;
    };

    const batch999 = await seedBulkDocs(999, 1);
    const prev999 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: scaleMatter.id,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    expect(prev999.data.kind).toBe('MATTER_ARCHIVE_ZIP');
    if (prev999.data.kind === 'MATTER_ARCHIVE_ZIP') {
      expect(prev999.data.totalReadyDocumentsCount).toBe(999);
      expect(prev999.data.exceedsDocumentCountLimit).toBe(false);
      expect(prev999.data.exceedsArchiveLimit).toBe(false);
    }

    const batch1000 = await seedBulkDocs(1, 1000);
    const prev1000 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: scaleMatter.id,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    if (prev1000.data.kind === 'MATTER_ARCHIVE_ZIP') {
      expect(prev1000.data.totalReadyDocumentsCount).toBe(1000);
      expect(prev1000.data.exceedsDocumentCountLimit).toBe(false);
      expect(prev1000.data.exceedsArchiveLimit).toBe(false);
    }

    const batch1001 = await seedBulkDocs(1, 1001);
    const doc1 = batch999[0]!;
    const doc1001 = batch1001[0]!;

    const prev1001P1 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: scaleMatter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    if (prev1001P1.data.kind === 'MATTER_ARCHIVE_ZIP') {
      expect(prev1001P1.data.totalReadyDocumentsCount).toBe(1001);
      expect(prev1001P1.data.exceedsDocumentCountLimit).toBe(true);
      expect(prev1001P1.data.exceedsArchiveLimit).toBe(true);
      expect(prev1001P1.data.readyDocuments).toHaveLength(50);
      expect(prev1001P1.data.documentsTotalPages).toBe(21);
    }

    const prev1001Last = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: scaleMatter.id,
      documentsPage: 21,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    if (prev1001Last.data.kind === 'MATTER_ARCHIVE_ZIP') {
      expect(prev1001Last.data.readyDocuments.some((d) => d.documentId === doc1001.id)).toBe(true);
    }

    // Full requestExport rejected with ExportValidationError on 1001 docs
    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: scaleMatter.id,
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-1001-full-rej-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);

    // Selecting doc #1001 + doc #1 succeeds through real worker tick & verifies manifest + SHA-256
    const sel1001Job = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: scaleMatter.id,
        selectedDocumentIds: [doc1.id, doc1001.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-1001-sel-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 })).succeededCount).toBe(1);
    const sel1001Dl = await authorizeExportDownload(ownerActor, sel1001Job.id, { prisma, storageRoot });
    const sel1001Manifest = JSON.parse(strFromU8(unzipSync(new Uint8Array(sel1001Dl.bytes))['manifest.json']!));
    expect(sel1001Manifest.coverage).toMatchObject({
      coverageStatus: 'PARTIAL_SELECTION',
      isCompleteArchive: false,
      totalReadyDocumentCount: 1001,
      includedDocumentCount: 2,
      omittedReadyDocumentCount: 999,
    });
    const selDocEntries = sel1001Manifest.entries.filter((e: { documentId?: string }) => Boolean(e.documentId));
    expect(selDocEntries).toHaveLength(2);
    expect(selDocEntries.find((e: { documentId: string }) => e.documentId === doc1.id)?.sha256).toBe(doc1.sha256);
    expect(selDocEntries.find((e: { documentId: string }) => e.documentId === doc1001.id)?.sha256).toBe(doc1001.sha256);
    expect(batch1000).toHaveLength(1);

    // R02: Below/above 200 MiB byte budget
    const { matter: byteMatter } = await openMatter(ownerActor, {
      title: 'قضية حد 200 ميجا R02',
      kind: 'LITIGATION',
      idempotencyKey: `r02-bytes-${crypto.randomUUID()}`,
    });
    const byteDocIds: string[] = [];
    for (let i = 0; i < 9; i++) {
      const id = crypto.randomUUID();
      const verId = crypto.randomUUID();
      byteDocIds.push(id);
      await prisma.document.create({
        data: {
          id,
          matterId: byteMatter.id,
          title: `ملف كبير ${i + 1}`,
          titleNormalized: `ملف كبير ${i + 1}`,
          documentType: 'CONTRACT',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await prisma.documentVersion.create({
        data: {
          id: verId,
          documentId: id,
          versionNumber: 1,
          originalFilename: `big-${i + 1}.pdf`,
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: 24 * 1024 * 1024, // 24 MiB each -> 9 * 24 = 216 MiB > 200 MiB
          sha256: crypto.createHash('sha256').update(`big-${i}`).digest('hex'),
          objectKey: docStorage.generateReadyKey(id, 1, '.pdf'),
          uploadStatus: 'READY',
          scanStatus: 'CLEAN',
          createdById: ownerId,
        },
      });
      await prisma.document.update({ where: { id }, data: { currentVersionId: verId } });
    }
    const bytePreview = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: byteMatter.id,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    if (bytePreview.data.kind === 'MATTER_ARCHIVE_ZIP') {
      expect(bytePreview.data.exceedsByteLimit).toBe(true);
      expect(bytePreview.data.exceedsArchiveLimit).toBe(true);
      expect(bytePreview.data.maxArchiveBytes).toBe(MAX_MATTER_ARCHIVE_BYTES);
    }
    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: byteMatter.id,
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r02-bytes-over-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);
  }, 180_000);

  it('P2-05: 205 earlier-dated completed tasks + open/overdue/undated, 5 tab counts, 0 duplicates, and empty last page clamp', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية المهام P2-05',
      kind: 'LITIGATION',
      idempotencyKey: `p205-matter-${crypto.randomUUID()}`,
    });

    const completedRows = Array.from({ length: 205 }, (_, i) => ({
      id: crypto.randomUUID(),
      matterId: matter.id,
      title: `مهمة منجزة سابقة ${String(i + 1).padStart(3, '0')}`,
      status: 'DONE' as const,
      priority: 'NORMAL' as const,
      dueDate: new Date(Date.UTC(2025, 0, 1 + i)),
      completedAt: new Date('2025-08-01T10:00:00.000Z'),
      completedById: ownerId,
      createdById: ownerId,
      updatedById: ownerId,
      version: 2,
    }));
    await prisma.task.createMany({ data: completedRows });

    const openTask = await createTask(ownerActor, {
      matterId: matter.id,
      title: 'مهمة مفتوحة P2-05',
      dueDate: '2026-12-25',
      idempotencyKey: `p205-open-${crypto.randomUUID()}`,
    });
    await createTask(ownerActor, {
      matterId: matter.id,
      title: 'مهمة متأخرة P2-05',
      dueDate: '2026-12-01',
      idempotencyKey: `p205-overdue-${crypto.randomUUID()}`,
    });
    await createTask(ownerActor, {
      matterId: matter.id,
      title: 'مهمة بدون تاريخ P2-05',
      idempotencyKey: `p205-undated-${crypto.randomUUID()}`,
    });

    const now = new Date('2026-12-15T10:00:00.000Z');
    const page1 = await listTasksPage(ownerActor, { filterMode: 'ALL', page: 1, limit: 50 }, { now });
    expect(page1.counts.done).toBeGreaterThanOrEqual(205);
    expect(page1.counts.active).toBeGreaterThanOrEqual(3);
    expect(page1.counts.overdue).toBeGreaterThanOrEqual(1);
    expect(page1.counts.undated).toBeGreaterThanOrEqual(1);

    const seenDone = new Set<string>();
    for (let p = 1; p <= 5; p++) {
      const res = await listTasksPage(ownerActor, { filterMode: 'DONE', matterId: matter.id, page: p, limit: 50 }, { now });
      for (const item of res.items) {
        expect(seenDone.has(item.id)).toBe(false);
        seenDone.add(item.id);
      }
    }
    expect(seenDone.size).toBe(205);

    const completed = await completeTask(ownerActor, {
      taskId: openTask.id,
      expectedVersion: openTask.version,
      idempotencyKey: `p205-comp-${crypto.randomUUID()}`,
    });
    expect(completed.status).toBe('DONE');

    const reopened = await reopenTask(ownerActor, {
      taskId: completed.id,
      expectedVersion: completed.version,
      idempotencyKey: `p205-reopen-${crypto.randomUUID()}`,
    });
    expect(reopened.status).toBe('OPEN');

    const clamped = await listTasksPage(ownerActor, { filterMode: 'DONE', matterId: matter.id, page: 99, limit: 50 }, { now });
    expect(clamped.page).toBe(5);
  });

  it('Section 4.4 SQL Triggers: valid workflows + deliberately invalid SQL transactions on Real PostgreSQL', async () => {
    async function expectPgError(
      promise: Promise<unknown>,
      expectedCode: string,
      expectedMessageSubstring: string
    ): Promise<void> {
      let caught: unknown;
      try {
        await promise;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const pgErr = caught as { code?: string; message?: string };
      expect(pgErr.code).toBe(expectedCode);
      expect(pgErr.message ?? '').toContain(expectedMessageSubstring);
    }

    const pool = new Pool({ connectionString: db.url });
    try {
      const trigRes = await pool.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal`
      );
      const names = trigRes.rows.map((r) => r.tgname);
      expect(names).toEqual(
        expect.arrayContaining([
          'trg_fee_agreement_integrity',
          'trg_money_line_integrity',
          'trg_money_transaction_matter_parity',
          'trg_money_transaction_balanced',
          'trg_matter_party_finance_immutable',
        ])
      );
      const procRes = await pool.query<{ proname: string }>(
        `SELECT proname FROM pg_proc WHERE proname = 'trg_assert_posted_transaction_balanced'`
      );
      expect(procRes.rows.map((r) => r.proname)).toContain('trg_assert_posted_transaction_balanced');

      const client = await saveParty(ownerActor, {
        kind: 'PERSON',
        name: 'موكل تريجرز المالية',
        primaryPhone: '01055443322',
        idempotencyKey: `trig-party-${crypto.randomUUID()}`,
      });
      const { matter } = await openMatter(ownerActor, {
        title: 'قضية التريجرز 4.4',
        kind: 'LITIGATION',
        initialClientId: client.party.id,
        idempotencyKey: `trig-matter-${crypto.randomUUID()}`,
      });
      const { matter: otherMatter } = await openMatter(ownerActor, {
        title: 'قضية أخرى للتريجرز',
        kind: 'LITIGATION',
        initialClientId: client.party.id,
        idempotencyKey: `trig-matter2-${crypto.randomUUID()}`,
      });

      const prisma = getPrismaClient();
      const matterParty = await prisma.matterParty.findFirstOrThrow({
        where: { matterId: matter.id, partyId: client.party.id },
      });

      // Valid control: Fee agreement + approve (FEE_CHARGE = 100,000 piastres)
      const draft = await saveFeeAgreementDraft(ownerActor, {
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        description: 'اتفاق أتعاب اختبار',
        totalAmountPiastres: 100_000n,
        agreementDate: '2026-12-15',
        chargingMethod: 'FIXED',
        idempotencyKey: `trig-fa-${crypto.randomUUID()}`,
      });
      const approvedAgreement = await approveFeeAgreement(ownerActor, {
        feeAgreementId: draft.id,
        expectedVersion: draft.version,
        transactionDate: '2026-12-15',
        idempotencyKey: `trig-fa-app-${crypto.randomUUID()}`,
      });
      const chargeId = approvedAgreement.charges[0]!.id;
      let summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.feesDuePiastres)).toBe(100_000n);
      expect(BigInt(summary.feesCashCollectedPiastres)).toBe(0n);

      // 1. trg_fee_agreement_integrity: agreement/document matter parity on UPDATE
      const readyDocId = crypto.randomUUID();
      const readyDocVerId = crypto.randomUUID();
      const otherMatterDocId = crypto.randomUUID();
      const otherMatterDocVerId = crypto.randomUUID();
      const archivedDocId = crypto.randomUUID();
      const archivedDocVerId = crypto.randomUUID();
      const nonReadyDocId = crypto.randomUUID();
      const nonReadyDocVerId = crypto.randomUUID();

      await pool.query(
        `INSERT INTO "document" ("id","matter_id","title","title_normalized","document_type","created_by_id","updated_by_id","created_at","updated_at") VALUES
         ($1,$2,'عقد أتعاب سليم','عقد اتعاب سليم','CONTRACT',$5,$5,NOW(),NOW()),
         ($3,$4,'مستند قضية أخرى','مستند قضيه اخري','CONTRACT',$5,$5,NOW(),NOW()),
         ($6,$2,'مستند مؤرشف','مستند مؤرشف','CONTRACT',$5,$5,NOW(),NOW()),
         ($7,$2,'مستند غير جاهز','مستند غير جاهز','CONTRACT',$5,$5,NOW(),NOW())`,
        [readyDocId, matter.id, otherMatterDocId, otherMatter.id, ownerId, archivedDocId, nonReadyDocId]
      );
      await pool.query(
        `INSERT INTO "document_version" ("id","document_id","version_number","object_key","original_filename","size_bytes","upload_status","scan_status","created_by_id","created_at") VALUES
         ($1,$2,1,$3,'ready.pdf',100,'READY','CLEAN',$9,NOW()),
         ($4,$5,1,$6,'other.pdf',100,'READY','CLEAN',$9,NOW()),
         ($7,$8,1,$10,'archived.pdf',100,'READY','CLEAN',$9,NOW()),
         ($11,$12,1,$13,'pending.pdf',100,'UPLOADING','PENDING',$9,NOW())`,
        [
          readyDocVerId, readyDocId, `test/${readyDocVerId}.pdf`,
          otherMatterDocVerId, otherMatterDocId, `test/${otherMatterDocVerId}.pdf`,
          archivedDocVerId, archivedDocId, ownerId, `test/${archivedDocVerId}.pdf`,
          nonReadyDocVerId, nonReadyDocId, `test/${nonReadyDocVerId}.pdf`,
        ]
      );
      await pool.query(`UPDATE "document" SET "current_version_id" = $1 WHERE "id" = $2`, [readyDocVerId, readyDocId]);
      await pool.query(`UPDATE "document" SET "current_version_id" = $1 WHERE "id" = $2`, [otherMatterDocVerId, otherMatterDocId]);
      await pool.query(`UPDATE "document" SET "current_version_id" = $1, "archived_at" = NOW() WHERE "id" = $2`, [archivedDocVerId, archivedDocId]);
      await pool.query(`UPDATE "document" SET "current_version_id" = $1 WHERE "id" = $2`, [nonReadyDocVerId, nonReadyDocId]);

      const draftForDoc = await saveFeeAgreementDraft(ownerActor, {
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        description: 'اتفاق لاختبار مستند الأتعاب',
        totalAmountPiastres: 10_000n,
        agreementDate: '2026-12-15',
        chargingMethod: 'FIXED',
        idempotencyKey: `trig-fa-doc-${crypto.randomUUID()}`,
      });
      // Valid control: attach READY+CLEAN same-matter document on UPDATE
      await pool.query(`UPDATE "fee_agreement" SET "agreement_document_id" = $1 WHERE "id" = $2`, [readyDocId, draftForDoc.id]);

      // Cross-matter document violation on UPDATE
      await expectPgError(
        pool.query(`UPDATE "fee_agreement" SET "agreement_document_id" = $1 WHERE "id" = $2`, [otherMatterDocId, draftForDoc.id]),
        'P0001',
        'must belong to matter'
      );
      // Archived document violation on UPDATE
      await expectPgError(
        pool.query(`UPDATE "fee_agreement" SET "agreement_document_id" = $1 WHERE "id" = $2`, [archivedDocId, draftForDoc.id]),
        'P0001',
        'cannot be archived'
      );
      // Non-READY document violation on UPDATE
      await expectPgError(
        pool.query(`UPDATE "fee_agreement" SET "agreement_document_id" = $1 WHERE "id" = $2`, [nonReadyDocId, draftForDoc.id]),
        'P0001',
        'current version must be READY and clean'
      );

      // 2. Valid controls for FEE_PAYMENT, REIMBURSABLE_EXPENSE, EXPENSE_REIMBURSEMENT, ADVANCE_RECEIPT, ADVANCE_SPEND, ADVANCE_TO_FEE, MIXED_RECEIPT, FEE_REDUCTION
      // 2a. FEE_PAYMENT: 30,000 piastres
      const feePay1 = await postTransaction(ownerActor, {
        kind: 'FEE_PAYMENT',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        transactionDate: '2026-12-15',
        paymentMethod: 'CASH',
        totalAmountPiastres: '30000',
        allocations: [{ feeChargeId: chargeId, amountPiastres: '30000' }],
        idempotencyKey: `trig-feepay-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.feesDuePiastres)).toBe(70_000n);
      expect(BigInt(summary.feesCashCollectedPiastres)).toBe(30_000n);

      // 2b. REIMBURSABLE_EXPENSE: 12,000 piastres (LAWYER funded)
      const expRes = await recordMatterExpense(ownerActor, {
        kind: 'REIMBURSABLE_EXPENSE',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        expenseDate: '2026-12-15',
        paymentMethod: 'CASH',
        category: 'COURT_FEES',
        description: 'رسوم دعوى تريجرز',
        totalAmountPiastres: '12000',
        fundingMode: 'LAWYER',
        idempotencyKey: `trig-exp-${crypto.randomUUID()}`,
      });
      const expenseId1 = expRes.matterSummary.openReimbursableExpenses[0]!.id;
      expect(BigInt(expRes.matterSummary.expensesDuePiastres)).toBe(12_000n);

      // 2c. EXPENSE_REIMBURSEMENT: 5,000 piastres (partial)
      await reimburseMatterExpense(ownerActor, {
        kind: 'EXPENSE_REIMBURSEMENT',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        transactionDate: '2026-12-15',
        paymentMethod: 'CASH',
        totalAmountPiastres: '5000',
        allocations: [{ expenseId: expenseId1, amountPiastres: '5000' }],
        idempotencyKey: `trig-reimb-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.expensesDuePiastres)).toBe(7_000n);
      expect(BigInt(summary.expensesReimbursedPiastres)).toBe(5_000n);

      // 2d. ADVANCE_RECEIPT: 50,000 piastres, then ADVANCE_SPEND: 10,000 piastres, then ADVANCE_TO_FEE: 15,000 piastres
      const advRec = await receiveClientAdvance(ownerActor, {
        kind: 'ADVANCE_RECEIPT',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        transactionDate: '2026-12-15',
        paymentMethod: 'CASH',
        totalAmountPiastres: '50000',
        idempotencyKey: `trig-advrec-${crypto.randomUUID()}`,
      });
      await recordMatterExpense(ownerActor, {
        kind: 'ADVANCE_SPEND',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        expenseDate: '2026-12-15',
        paymentMethod: 'CASH',
        category: 'EXPERT_FEES',
        description: 'صرف من الدفعة',
        totalAmountPiastres: '10000',
        idempotencyKey: `trig-advspend-${crypto.randomUUID()}`,
      });
      await transferAdvanceToFee(ownerActor, {
        kind: 'ADVANCE_TO_FEE',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        transactionDate: '2026-12-15',
        totalAmountPiastres: '15000',
        reason: 'تسوية أتعاب بموافقة الموكل',
        explicitClientApprovalConfirmed: true,
        allocations: [{ feeChargeId: chargeId, amountPiastres: '15000' }],
        idempotencyKey: `trig-adv2fee-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.advanceAvailablePiastres)).toBe(25_000n);
      expect(BigInt(summary.feesDuePiastres)).toBe(55_000n);

      // 2e. MIXED_RECEIPT: 10,000 fees + 7,000 expense reimbursement = 17,000 piastres
      await postMixedReceipt(ownerActor, {
        kind: 'MIXED_RECEIPT',
        payerPartyId: client.party.id,
        transactionDate: '2026-12-15',
        paymentMethod: 'CASH',
        totalAmountPiastres: '17000',
        distributions: [
          {
            targetKind: 'FEE_CHARGE',
            matterId: matter.id,
            clientMatterPartyId: matterParty.id,
            feeChargeId: chargeId,
            amountPiastres: '10000',
          },
          {
            targetKind: 'EXPENSE',
            matterId: matter.id,
            clientMatterPartyId: matterParty.id,
            expenseId: expenseId1,
            amountPiastres: '7000',
          },
        ],
        idempotencyKey: `trig-mixed-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.feesDuePiastres)).toBe(45_000n);
      expect(BigInt(summary.expensesDuePiastres)).toBe(0n);

      // 2f. FEE_REDUCTION: 5,000 piastres
      await postFeeAdjustment(ownerActor, {
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        feeChargeId: chargeId,
        transactionDate: '2026-12-15',
        totalAmountPiastres: '5000',
        reason: 'تخفيض أتعاب سليم',
        idempotencyKey: `trig-red-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.feesDuePiastres)).toBe(40_000n);

      // Look up account IDs created for this matter + cash clearing
      const acctsRes = await pool.query<{ id: string; type: string }>(
        `SELECT "id", "type" FROM "money_account"
         WHERE ("matter_id" = $1 AND "client_matter_party_id" = $2) OR "type" = 'CASH_CLEARING'`,
        [matter.id, matterParty.id]
      );
      const acctByType = new Map(acctsRes.rows.map((r) => [r.type, r.id]));
      const cashAcct = acctByType.get('CASH_CLEARING')!;
      const feeRecAcct = acctByType.get('FEE_RECEIVABLE')!;
      const feeBasisAcct = acctByType.get('FEE_BASIS')!;
      const expRecAcct = acctByType.get('EXPENSE_RECEIVABLE')!;
      const advAcct = acctByType.get('CLIENT_ADVANCE')!;

      // 2g. trg_money_line_integrity: invalid account_type / side for FEE_CHARGE, FEE_PAYMENT, REIMBURSABLE_EXPENSE, ADVANCE_SPEND + matter parity
      const invalidLineCases: Array<{
        kind: string;
        accountId: string;
        side: 'DEBIT' | 'CREDIT';
        expectedMsg: string;
      }> = [
        { kind: 'FEE_CHARGE', accountId: cashAcct, side: 'DEBIT', expectedMsg: 'FEE_CHARGE money_line has invalid account type' },
        { kind: 'FEE_PAYMENT', accountId: feeBasisAcct, side: 'CREDIT', expectedMsg: 'FEE_PAYMENT money_line has invalid account type' },
        { kind: 'REIMBURSABLE_EXPENSE', accountId: feeRecAcct, side: 'DEBIT', expectedMsg: 'REIMBURSABLE_EXPENSE money_line has invalid account type' },
        { kind: 'ADVANCE_SPEND', accountId: expRecAcct, side: 'DEBIT', expectedMsg: 'ADVANCE_SPEND money_line has invalid account type' },
      ];
      for (const tc of invalidLineCases) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const txId = crypto.randomUUID();
          await c.query(
            `INSERT INTO "money_transaction" ("id","kind","status","transaction_date","currency","total_amount_piastres","description","matter_id","posted_by_id","posted_at","created_by_id","created_at")
             VALUES ($1,$2::"MoneyTransactionKind",'DRAFT','2026-12-15','EGP',1000,'اختبار نوع الحساب',$3,NULL,NULL,$4,NOW())`,
            [txId, tc.kind, matter.id, ownerId]
          );
          await expectPgError(
            c.query(
              `INSERT INTO "money_line" ("id","transaction_id","account_id","side","amount_piastres","currency","matter_id","client_matter_party_id","created_at")
               VALUES ($1,$2,$3,$4::"MoneyLineSide",1000,'EGP',$5,$6,NOW())`,
              [
                crypto.randomUUID(),
                txId,
                tc.accountId,
                tc.side,
                tc.accountId === cashAcct ? null : matter.id,
                tc.accountId === cashAcct ? null : matterParty.id,
              ]
            ),
            'P0001',
            tc.expectedMsg
          );
          await c.query('ROLLBACK').catch(() => {});
        } finally {
          c.release();
        }
      }

      // Matter parity violation
      const cParity = await pool.connect();
      try {
        await cParity.query('BEGIN');
        const txId = crypto.randomUUID();
        await cParity.query(
          `INSERT INTO "money_transaction" ("id","kind","status","transaction_date","currency","total_amount_piastres","description","matter_id","posted_by_id","posted_at","created_by_id","created_at")
           VALUES ($1,'FEE_CHARGE','DRAFT','2026-12-15','EGP',1000,'سطر بقضية مخالفة',$2,NULL,NULL,$3,NOW())`,
          [txId, otherMatter.id, ownerId]
        );
        await expectPgError(
          cParity.query(
            `INSERT INTO "money_line" ("id","transaction_id","account_id","side","amount_piastres","currency","matter_id","client_matter_party_id","created_at")
             VALUES ($1,$2,$3,'DEBIT',1000,'EGP',$4,$5,NOW())`,
            [crypto.randomUUID(), txId, feeRecAcct, matter.id, matterParty.id]
          ),
          'P0001',
          'does not match money_transaction matter_id'
        );
        await cParity.query('ROLLBACK').catch(() => {});
      } finally {
        cParity.release();
      }

      // 3. trg_assert_posted_transaction_balanced: deferred COMMIT failures for FEE_REDUCTION, FEE_PAYMENT, EXPENSE_REIMBURSEMENT, ADVANCE_TO_FEE, MIXED_RECEIPT
      const deferredCases: Array<{
        kind: string;
        matterIdForTx: string | null;
        debitAcct: string;
        creditAcct: string;
        expectedMsg: string;
      }> = [
        {
          kind: 'FEE_ADJUSTMENT',
          matterIdForTx: matter.id,
          debitAcct: feeBasisAcct,
          creditAcct: feeRecAcct,
          expectedMsg: 'must apply allocations equal to total_amount_piastres',
        },
        {
          kind: 'FEE_PAYMENT',
          matterIdForTx: matter.id,
          debitAcct: cashAcct,
          creditAcct: feeRecAcct,
          expectedMsg: 'must be fully matched by APPLY money_allocation rows',
        },
        {
          kind: 'EXPENSE_REIMBURSEMENT',
          matterIdForTx: matter.id,
          debitAcct: cashAcct,
          creditAcct: expRecAcct,
          expectedMsg: 'must be fully matched by APPLY money_allocation rows',
        },
        {
          kind: 'ADVANCE_TO_FEE',
          matterIdForTx: matter.id,
          debitAcct: advAcct,
          creditAcct: feeRecAcct,
          expectedMsg: 'must be fully matched by APPLY money_allocation rows',
        },
        {
          kind: 'MIXED_RECEIPT',
          matterIdForTx: null,
          debitAcct: cashAcct,
          creditAcct: feeRecAcct,
          expectedMsg: 'must be fully matched by APPLY money_allocation rows',
        },
      ];

      for (const dc of deferredCases) {
        const txId = crypto.randomUUID();
        const debitLineId = crypto.randomUUID();
        const creditLineId = crypto.randomUUID();
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query(
            `INSERT INTO "money_transaction" ("id","kind","status","transaction_date","currency","total_amount_piastres","description","reason","matter_id","posted_by_id","posted_at","created_by_id","created_at")
             VALUES ($1,$2::"MoneyTransactionKind",'POSTED','2026-12-15','EGP',1000,'اختبار التخصيص المؤجل','سبب اختباري',$3,$4,CURRENT_TIMESTAMP,$4,NOW())`,
            [txId, dc.kind, dc.matterIdForTx, ownerId]
          );
          await c.query(
            `INSERT INTO "money_line" ("id","transaction_id","account_id","side","amount_piastres","currency","matter_id","client_matter_party_id","created_at")
             VALUES ($1,$2,$3,'DEBIT',1000,'EGP',$4,$5,NOW())`,
            [
              debitLineId,
              txId,
              dc.debitAcct,
              dc.debitAcct === cashAcct ? null : matter.id,
              dc.debitAcct === cashAcct ? null : matterParty.id,
            ]
          );
          await c.query(
            `INSERT INTO "money_line" ("id","transaction_id","account_id","side","amount_piastres","currency","matter_id","client_matter_party_id","created_at")
             VALUES ($1,$2,$3,'CREDIT',1000,'EGP',$4,$5,NOW())`,
            [creditLineId, txId, dc.creditAcct, matter.id, matterParty.id]
          );

          // Failure must occur at COMMIT (deferred constraint trigger)
          await expectPgError(c.query('COMMIT'), 'P0001', dc.expectedMsg);
          await c.query('ROLLBACK').catch(() => {});
        } finally {
          c.release();
        }

        // Verify zero partial writes from a separate connection
        const persistedTx = await pool.query<{ cnt: number }>(
          `SELECT COUNT(*)::INT AS cnt FROM "money_transaction" WHERE "id" = $1`,
          [txId]
        );
        expect(persistedTx.rows[0]!.cnt).toBe(0);
        const persistedLines = await pool.query<{ cnt: number }>(
          `SELECT COUNT(*)::INT AS cnt FROM "money_line" WHERE "transaction_id" = $1`,
          [txId]
        );
        expect(persistedLines.rows[0]!.cnt).toBe(0);
      }

      const summaryAfterRollbacks = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summaryAfterRollbacks.feesDuePiastres)).toBe(40_000n);
      expect(BigInt(summaryAfterRollbacks.expensesDuePiastres)).toBe(0n);
      expect(BigInt(summaryAfterRollbacks.advanceAvailablePiastres)).toBe(25_000n);

      // 4. trg_matter_party_finance_immutable: valid control + UPDATE/DELETE (finance) + DELETE (matter_authorization)
      const opponent = await saveParty(ownerActor, {
        kind: 'PERSON',
        name: 'خصم قابل للحذف',
        primaryPhone: '01099887766',
        idempotencyKey: `trig-opp-${crypto.randomUUID()}`,
      });
      const unreferencedMpId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO "matter_party" ("id","matterId","partyId","role","createdById","updatedById","createdAt","updatedAt")
         VALUES ($1,$2,$3,'OPPONENT',$4,$4,NOW(),NOW())`,
        [unreferencedMpId, matter.id, opponent.party.id, ownerId]
      );
      await pool.query(`DELETE FROM "matter_party" WHERE "id" = $1`, [unreferencedMpId]);

      await expectPgError(
        pool.query(`UPDATE "matter_party" SET "role" = 'OPPONENT' WHERE "id" = $1`, [matterParty.id]),
        'P0001',
        'while referenced by financial records'
      );
      await expectPgError(
        pool.query(`DELETE FROM "matter_party" WHERE "id" = $1`, [matterParty.id]),
        'P0001',
        'while referenced by financial records'
      );

      // matter_authorization DELETE guard (without financial records)
      const { matter: authMatter } = await openMatter(ownerActor, {
        title: 'قضية توكيل بدون مالية',
        kind: 'LITIGATION',
        initialClientId: client.party.id,
        idempotencyKey: `trig-auth-matter-${crypto.randomUUID()}`,
      });
      const authMp = await prisma.matterParty.findFirstOrThrow({
        where: { matterId: authMatter.id, partyId: client.party.id },
      });
      const poaId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO "power_of_attorney" ("id","partyId","poaNumberText","poaYearLabel","notarizationOffice","poaType","createdById","updatedById","createdAt","updatedAt")
         VALUES ($1,$2,'00123','2026','مكتب توثيق القاهرة','GENERAL',$3,$3,NOW(),NOW())`,
        [poaId, client.party.id, ownerId]
      );
      await pool.query(
        `INSERT INTO "matter_authorization" ("id","matterId","powerOfAttorneyId","createdById","createdAt")
         VALUES ($1,$2,$3,$4,NOW())`,
        [crypto.randomUUID(), authMatter.id, poaId, ownerId]
      );
      await expectPgError(
        pool.query(`DELETE FROM "matter_party" WHERE "id" = $1`, [authMp.id]),
        'P0001',
        'while referenced by matter_authorization'
      );

      // 5. Posted immutability (UPDATE/DELETE on POSTED money_transaction and money_line) + valid refund & reversal with exact bigint balances
      await expectPgError(
        pool.query(`UPDATE "money_transaction" SET "description" = 'تعديل مرفوض' WHERE "id" = $1`, [feePay1.transaction.id]),
        'P0001',
        'Posted money_transaction records are immutable'
      );
      await expectPgError(
        pool.query(`DELETE FROM "money_transaction" WHERE "id" = $1`, [feePay1.transaction.id]),
        'P0001',
        'Posted money_transaction records are immutable'
      );

      const feePayLine = await pool.query<{ id: string }>(
        `SELECT "id" FROM "money_line" WHERE "transaction_id" = $1 LIMIT 1`,
        [feePay1.transaction.id]
      );
      await expectPgError(
        pool.query(`UPDATE "money_line" SET "amount_piastres" = 999 WHERE "id" = $1`, [feePayLine.rows[0]!.id]),
        'P0001',
        'money_line rows for POSTED money_transaction are immutable'
      );
      await expectPgError(
        pool.query(`DELETE FROM "money_line" WHERE "id" = $1`, [feePayLine.rows[0]!.id]),
        'P0001',
        'money_line rows for POSTED money_transaction are immutable'
      );

      // Valid partial refund on ADVANCE_RECEIPT (5,000 of 25,000 available)
      await postRefund(ownerActor, {
        kind: 'REFUND',
        refundOfId: advRec.transaction.id,
        transactionDate: '2026-12-15',
        paymentMethod: 'CASH',
        totalAmountPiastres: '5000',
        reason: 'رد جزء من الدفعة المقدمة',
        idempotencyKey: `trig-refund-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.advanceAvailablePiastres)).toBe(20_000n);

      // Valid reversal on unallocated ADVANCE_RECEIPT (10,000 piastres)
      const extraAdv = await receiveClientAdvance(ownerActor, {
        kind: 'ADVANCE_RECEIPT',
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        transactionDate: '2026-12-15',
        paymentMethod: 'CASH',
        totalAmountPiastres: '10000',
        idempotencyKey: `trig-adv-rev-src-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.advanceAvailablePiastres)).toBe(30_000n);

      await reverseTransaction(ownerActor, {
        transactionId: extraAdv.transaction.id,
        transactionDate: '2026-12-15',
        reason: 'عكس دفعة مقدمة مكررة',
        idempotencyKey: `trig-adv-rev-${crypto.randomUUID()}`,
      });
      summary = await getMatterFinanceSummary(ownerActor, matter.id);
      expect(BigInt(summary.advanceAvailablePiastres)).toBe(20_000n);
      expect(BigInt(summary.feesDuePiastres)).toBe(40_000n);
      expect(BigInt(summary.expensesDuePiastres)).toBe(0n);
    } finally {
      await pool.end();
    }
  }, 120_000);

  it('R07: Cross-page excludedDocumentIds (50, 51, 80, 100), stale inventory revalidation & idempotency on Real PostgreSQL', async () => {
    const prisma = getPrismaClient();
    const docStorage = createLocalDocumentStorage(storageRoot);

    const seedArchiveInventory = async (count: number) => {
      const { matter } = await openMatter(ownerActor, {
        title: `قضية جرد R07 (${count})`,
        kind: 'LITIGATION',
        idempotencyKey: `r07-m-${count}-${crypto.randomUUID()}`,
      });
      const baseTime = Date.now() - 200_000;
      const digests: FixtureDocDigest[] = [];
      for (let i = 0; i < count; i++) {
        const docId = crypto.randomUUID();
        const verId = crypto.randomUUID();
        const objKey = docStorage.generateReadyKey(docId, 1, '.pdf');
        const contentBuf = Buffer.from(`%PDF-1.4 R07-${count}-${String(i + 1).padStart(3, '0')}-${docId}`, 'utf-8');
        await docStorage.writeReadyBytes(objKey, contentBuf);
        const sha256 = crypto.createHash('sha256').update(contentBuf).digest('hex');
        const createdAt = new Date(baseTime + i * 1000);
        await prisma.document.create({
          data: {
            id: docId,
            matterId: matter.id,
            title: `مستند R07 ${String(i + 1).padStart(3, '0')}`,
            titleNormalized: `مستند R07 ${String(i + 1).padStart(3, '0')}`,
            documentType: 'CONTRACT',
            createdAt,
            createdById: ownerId,
            updatedById: ownerId,
          },
        });
        await prisma.documentVersion.create({
          data: {
            id: verId,
            documentId: docId,
            versionNumber: 1,
            originalFilename: 'contract.pdf',
            declaredMime: 'application/pdf',
            detectedMime: 'application/pdf',
            sizeBytes: contentBuf.byteLength,
            sha256,
            objectKey: objKey,
            uploadStatus: 'READY',
            scanStatus: 'CLEAN',
            createdById: ownerId,
          },
        });
        await prisma.document.update({ where: { id: docId }, data: { currentVersionId: verId } });
        digests.push({ id: docId, originalFilename: 'contract.pdf', sha256, sizeBytes: contentBuf.byteLength });
      }
      return { matter, digests };
    };

    for (const n of [50, 51, 80, 100] as const) {
      const { matter, digests } = await seedArchiveInventory(n);
      const preview = await previewReport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        matterId: matter.id,
        documentsPage: 1,
        documentsPageSize: 50,
        includeFinancialDetails: false,
        includeDocuments: true,
      });
      expect(preview.data.kind).toBe('MATTER_ARCHIVE_ZIP');
      const zipPreview = preview.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview.data : null;
      expect(zipPreview?.totalReadyDocumentsCount).toBe(n);
      const inventoryHash = zipPreview?.inventorySnapshotHash;
      expect(inventoryHash).toMatch(/^[a-f0-9]{64}$/);

      // Exclude 1 doc on page 1
      const page1Excluded = digests[0]!;
      const p1Job = await requestExport(
        ownerActor,
        {
          reportType: 'MATTER_ARCHIVE_ZIP',
          format: 'ZIP',
          matterId: matter.id,
          excludedDocumentIds: [page1Excluded.id],
          expectedInventoryHash: inventoryHash,
          includeFinancialDetails: false,
          includeDocuments: true,
          idempotencyKey: `r07-p1-${n}-${crypto.randomUUID()}`,
        },
        { deferExecution: true, documentsStorageRoot: storageRoot }
      );
      expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 })).succeededCount).toBe(1);
      const p1Dl = await authorizeExportDownload(ownerActor, p1Job.id, { prisma, storageRoot });
      verifyExtractedArchiveZip({
        zipBytes: p1Dl.bytes,
        expectedDocs: digests.slice(1),
        expectedMatterId: matter.id,
        expectedCoverage: {
          coverageStatus: 'PARTIAL_SELECTION',
          isCompleteArchive: false,
          includedDocumentCount: n - 1,
          totalReadyDocumentCount: n,
          omittedReadyDocumentCount: 1,
        },
      });

      if (n > 50) {
        // Also exclude 1 doc on page 2 directly
        const page2Excluded = digests[50]!;
        const p2Job = await requestExport(
          ownerActor,
          {
            reportType: 'MATTER_ARCHIVE_ZIP',
            format: 'ZIP',
            matterId: matter.id,
            excludedDocumentIds: [page2Excluded.id],
            expectedInventoryHash: inventoryHash,
            includeFinancialDetails: false,
            includeDocuments: true,
            idempotencyKey: `r07-p2-${n}-${crypto.randomUUID()}`,
          },
          { deferExecution: true, documentsStorageRoot: storageRoot }
        );
        expect((await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 })).succeededCount).toBe(1);
        const p2Dl = await authorizeExportDownload(ownerActor, p2Job.id, { prisma, storageRoot });
        verifyExtractedArchiveZip({
          zipBytes: p2Dl.bytes,
          expectedDocs: digests.filter((d) => d.id !== page2Excluded.id),
          expectedMatterId: matter.id,
          expectedCoverage: {
            coverageStatus: 'PARTIAL_SELECTION',
            isCompleteArchive: false,
            includedDocumentCount: n - 1,
            totalReadyDocumentCount: n,
            omittedReadyDocumentCount: 1,
          },
        });
      }
    }

    // Deliberate empty subset (selectedDocumentIds: [], includeDocuments: true) rejects
    const { matter: mutMatter, digests: mutDigests } = await seedArchiveInventory(3);
    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: mutMatter.id,
        selectedDocumentIds: [],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r07-empty-sub-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);

    // Idempotency: permuted selectedDocumentIds / excludedDocumentIds with same key return same job; different selection throws mismatch
    const idemKeySel = `r07-idem-sel-${crypto.randomUUID()}`;
    const jobSelA = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: mutMatter.id,
        selectedDocumentIds: [mutDigests[0]!.id, mutDigests[1]!.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: idemKeySel,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    const jobSelB = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: mutMatter.id,
        selectedDocumentIds: [mutDigests[1]!.id, mutDigests[0]!.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: idemKeySel,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    expect(jobSelB.id).toBe(jobSelA.id);
    await expect(
      requestExport(
        ownerActor,
        {
          reportType: 'MATTER_ARCHIVE_ZIP',
          format: 'ZIP',
          matterId: mutMatter.id,
          selectedDocumentIds: [mutDigests[2]!.id],
          includeFinancialDetails: false,
          includeDocuments: true,
          idempotencyKey: idemKeySel,
        },
        { deferExecution: true, documentsStorageRoot: storageRoot }
      )
    ).rejects.toThrow(IdempotencyPayloadMismatchError);
    await prisma.exportJob.updateMany({ where: { id: jobSelA.id, status: 'QUEUED' }, data: { status: 'CANCELLED' } });

    // Stale inventory revalidation:
    const mutPreview = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: mutMatter.id,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    const staleHash = mutPreview.data.kind === 'MATTER_ARCHIVE_ZIP' ? mutPreview.data.inventorySnapshotHash! : '';
    const verBefore = mutPreview.data.kind === 'MATTER_ARCHIVE_ZIP' ? mutPreview.data.readyDocuments[0]!.versionId : '';

    // (a) Substituting currentVersionId rejects expectedDocumentVersions mismatch
    const newVerId = crypto.randomUUID();
    const newVerBuf = Buffer.from('%PDF-1.4 v2', 'utf-8');
    const newVerKey = docStorage.generateReadyKey(mutDigests[0]!.id, 2, '.pdf');
    await docStorage.writeReadyBytes(newVerKey, newVerBuf);
    await prisma.documentVersion.create({
      data: {
        id: newVerId,
        documentId: mutDigests[0]!.id,
        versionNumber: 2,
        originalFilename: 'contract-v2.pdf',
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: newVerBuf.byteLength,
        sha256: crypto.createHash('sha256').update(newVerBuf).digest('hex'),
        objectKey: newVerKey,
        uploadStatus: 'READY',
        scanStatus: 'CLEAN',
        createdById: ownerId,
      },
    });
    await prisma.document.update({ where: { id: mutDigests[0]!.id }, data: { currentVersionId: newVerId } });
    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: mutMatter.id,
        selectedDocumentIds: [mutDigests[0]!.id],
        expectedDocumentVersions: { [mutDigests[0]!.id]: verBefore },
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r07-stale-ver-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);

    // (b) Adding/updating doc rejects expectedInventoryHash mismatch
    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: mutMatter.id,
        excludedDocumentIds: [mutDigests[2]!.id],
        expectedInventoryHash: staleHash,
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r07-stale-hash-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);

    // (c) Archiving a selected doc between requestExport and runExportWorkerTick -> worker FAILED, authorizeExportDownload rejects
    const archJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: mutMatter.id,
        selectedDocumentIds: [mutDigests[1]!.id],
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r07-arch-race-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    await prisma.document.update({ where: { id: mutDigests[1]!.id }, data: { archivedAt: new Date() } });
    const archTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(archTick.failedCount).toBe(1);
    const archJobRow = await prisma.exportJob.findUnique({ where: { id: archJob.id } });
    expect(archJobRow?.status).toBe('FAILED');
    await expect(authorizeExportDownload(ownerActor, archJob.id, { prisma, storageRoot })).rejects.toThrow();
  }, 180_000);

  it('R09: Real PostgreSQL 25,000 / 25,001 CSV ceiling (no maxCsvRows override)', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية سقف 25000 R09',
      kind: 'LITIGATION',
      idempotencyKey: `r09-25k-m-${crypto.randomUUID()}`,
    });
    const proc = await prisma.proceeding.create({
      data: {
        id: crypto.randomUUID(),
        matterId: matter.id,
        courtId: seedCourtId,
        instance: 'FIRST_INSTANCE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const targetIso = '2027-01-15';
    const targetDate = new Date(`${targetIso}T00:00:00.000Z`);

    await prisma.$executeRaw`
      INSERT INTO "hearing" ("id", "proceeding_id", "hearing_date", "hearing_time", "status", "purpose", "created_by_id", "updated_by_id", "created_at", "updated_at")
      SELECT
        gen_random_uuid(),
        ${proc.id},
        ${targetDate}::date,
        '10:00',
        'SCHEDULED'::"HearingStatus",
        'R09-25K-' || LPAD(gs::text, 5, '0'),
        ${ownerId},
        ${ownerId},
        NOW(),
        NOW()
      FROM generate_series(1, 25000) AS gs
    `;

    const count25k = await prisma.hearing.count({
      where: { proceedingId: proc.id, hearingDate: targetDate },
    });
    expect(count25k).toBe(25_000);

    // NO maxCsvRows override — tests real default 25,000 ceiling
    const report25k = await buildAuthorizedReportData(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        dateFrom: targetIso,
        dateTo: targetIso,
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
      },
      { prisma, outputMode: 'CSV' }
    );
    expect(report25k.kind).toBe('HEARING_LIST');
    if (report25k.kind === 'HEARING_LIST') {
      expect(report25k.rows).toHaveLength(25_000);
      expect(report25k.truncated).toBe(false);
      expect(new Set(report25k.rows.map((r) => r.hearingId)).size).toBe(25_000);
    }

    // Insert row 25,001 -> requestExport rejects with ExportValidationError and creates no job
    const row25001Id = crypto.randomUUID();
    await prisma.hearing.create({
      data: {
        id: row25001Id,
        proceedingId: proc.id,
        hearingDate: targetDate,
        hearingTime: '10:00',
        status: 'SCHEDULED',
        purpose: 'R09-25K-25001',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await expect(
      requestExport(ownerActor, {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: targetIso,
        dateTo: targetIso,
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `r09-25001-req-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ExportValidationError);

    // Worker rejection when row 25,001 is inserted after enqueue
    await prisma.hearing.delete({ where: { id: row25001Id } });
    const queued25k = await requestExport(
      ownerActor,
      {
        reportType: 'HEARING_LIST',
        format: 'CSV',
        dateFrom: targetIso,
        dateTo: targetIso,
        matterId: matter.id,
        includeFinancialDetails: false,
        includeDocuments: false,
        idempotencyKey: `r09-25001-worker-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );
    await prisma.hearing.create({
      data: {
        id: row25001Id,
        proceedingId: proc.id,
        hearingDate: targetDate,
        hearingTime: '10:00',
        status: 'SCHEDULED',
        purpose: 'R09-25K-25001-AFTER',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const tick25001 = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(tick25001.failedCount).toBe(1);
    const failed25001 = await prisma.exportJob.findUnique({ where: { id: queued25k.id } });
    expect(failed25001?.status).toBe('FAILED');
    await expect(authorizeExportDownload(ownerActor, queued25k.id, { prisma, storageRoot })).rejects.toThrow();
  }, 120_000);

  it('R12: Archive inventory hash pinning, version replacement, and same-count substitution in real PostgreSQL', async () => {
    const prisma = getPrismaClient();
    const docStorage = createLocalDocumentStorage(storageRoot);
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية جرد المستندات R12',
      kind: 'LITIGATION',
      idempotencyKey: `r12-matter-${crypto.randomUUID()}`,
    });

    const seededDocs: Array<{ id: string; verId: string }> = [];
    const docRows = [];
    const verRows = [];
    for (let i = 1; i <= 100; i++) {
      const id = crypto.randomUUID();
      const verId = crypto.randomUUID();
      const objKey = docStorage.generateReadyKey(id, 1, '.pdf');
      const content = Buffer.from(`%PDF-1.4 r12-doc-${i}`, 'utf-8');
      await docStorage.writeReadyBytes(objKey, content);
      seededDocs.push({ id, verId });
      docRows.push({
        id,
        matterId: matter.id,
        title: `مستند R12 ${String(i).padStart(3, '0')}`,
        titleNormalized: `مستند R12 ${String(i).padStart(3, '0')}`,
        documentType: 'CONTRACT' as const,
        createdById: ownerId,
        updatedById: ownerId,
        currentVersionId: null,
      });
      verRows.push({
        id: verId,
        documentId: id,
        versionNumber: 1,
        originalFilename: `r12-${String(i).padStart(3, '0')}.pdf`,
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: content.byteLength,
        sha256: crypto.createHash('sha256').update(content).digest('hex'),
        objectKey: objKey,
        uploadStatus: 'READY' as const,
        scanStatus: 'CLEAN' as const,
        createdById: ownerId,
      });
    }
    await prisma.document.createMany({ data: docRows });
    await prisma.documentVersion.createMany({ data: verRows });
    await prisma.$executeRawUnsafe(
      `UPDATE "document" d SET "current_version_id" = dv."id" FROM "document_version" dv WHERE dv."document_id" = d."id" AND d."matter_id" = $1 AND d."current_version_id" IS NULL`,
      matter.id
    );

    const preview1 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: matter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    expect(preview1.data.kind).toBe('MATTER_ARCHIVE_ZIP');
    const H1 = preview1.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview1.data.inventorySnapshotHash : undefined;
    expect(H1).toMatch(/^[a-f0-9]{64}$/);

    // 1. Add doc #101 -> page 2 preview with expectedInventoryHash: H1 rejects with STALE_INVENTORY
    const addReadyDoc = async (label: string) => {
      const id = crypto.randomUUID();
      const verId = crypto.randomUUID();
      const objKey = docStorage.generateReadyKey(id, 1, '.pdf');
      const content = Buffer.from(`%PDF-1.4 ${label}`, 'utf-8');
      await docStorage.writeReadyBytes(objKey, content);
      await prisma.document.create({
        data: {
          id,
          matterId: matter.id,
          title: label,
          titleNormalized: label,
          documentType: 'CONTRACT',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await prisma.documentVersion.create({
        data: {
          id: verId,
          documentId: id,
          versionNumber: 1,
          originalFilename: `${label}.pdf`,
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: content.byteLength,
          sha256: crypto.createHash('sha256').update(content).digest('hex'),
          objectKey: objKey,
          uploadStatus: 'READY',
          scanStatus: 'CLEAN',
          createdById: ownerId,
        },
      });
      await prisma.document.update({ where: { id }, data: { currentVersionId: verId } });
      return { id, verId };
    };

    const doc101 = await addReadyDoc('r12-doc-101');
    await expect(
      previewReport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        matterId: matter.id,
        documentsPage: 2,
        documentsPageSize: 50,
        expectedInventoryHash: H1,
        includeFinancialDetails: false,
        includeDocuments: true,
      })
    ).rejects.toMatchObject({
      name: 'ExportValidationError',
      fieldErrors: { inventory: 'STALE_INVENTORY' },
    });

    // 2. Refresh hash, then archive doc #50 -> page 2 preview with stale hash rejects with STALE_INVENTORY
    const preview2 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: matter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    const H2 = preview2.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview2.data.inventorySnapshotHash : undefined;
    expect(H2).toMatch(/^[a-f0-9]{64}$/);
    expect(H2).not.toBe(H1);

    await prisma.document.update({ where: { id: seededDocs[49]!.id }, data: { archivedAt: new Date() } });
    await expect(
      previewReport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        matterId: matter.id,
        documentsPage: 2,
        documentsPageSize: 50,
        expectedInventoryHash: H2,
        includeFinancialDetails: false,
        includeDocuments: true,
      })
    ).rejects.toMatchObject({
      name: 'ExportValidationError',
      fieldErrors: { inventory: 'STALE_INVENTORY' },
    });

    // Now count is back to 100 (101 added - 1 archived). Capture H3.
    const preview3 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: matter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    const H3 = preview3.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview3.data.inventorySnapshotHash : undefined;
    expect(H3).toMatch(/^[a-f0-9]{64}$/);

    // 3. Version replacement (v1 -> v2 on selected doc #2, keeping count 100)
    const targetDoc = seededDocs[1]!;
    const v2Id = crypto.randomUUID();
    const v2Key = docStorage.generateReadyKey(targetDoc.id, 2, '.pdf');
    const v2Content = Buffer.from('%PDF-1.4 r12-doc-2-v2', 'utf-8');
    await docStorage.writeReadyBytes(v2Key, v2Content);
    await prisma.documentVersion.create({
      data: {
        id: v2Id,
        documentId: targetDoc.id,
        versionNumber: 2,
        originalFilename: 'r12-002-v2.pdf',
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: v2Content.byteLength,
        sha256: crypto.createHash('sha256').update(v2Content).digest('hex'),
        objectKey: v2Key,
        uploadStatus: 'READY',
        scanStatus: 'CLEAN',
        createdById: ownerId,
      },
    });
    await prisma.document.update({ where: { id: targetDoc.id }, data: { currentVersionId: v2Id } });

    await expect(
      previewReport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        matterId: matter.id,
        documentsPage: 2,
        documentsPageSize: 50,
        expectedInventoryHash: H3,
        includeFinancialDetails: false,
        includeDocuments: true,
      })
    ).rejects.toMatchObject({
      name: 'ExportValidationError',
      fieldErrors: { inventory: 'STALE_INVENTORY' },
    });

    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: matter.id,
        selectedDocumentIds: [targetDoc.id],
        expectedInventoryHash: H3,
        expectedDocumentVersions: { [targetDoc.id]: targetDoc.verId },
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r12-ver-stale-${crypto.randomUUID()}`,
      })
    ).rejects.toMatchObject({
      name: 'ExportValidationError',
      fieldErrors: { inventory: 'STALE_INVENTORY' },
    });

    // Enqueue with current H4 + v2Id, then replace v2 -> v3 after enqueue -> worker fails job
    const preview4 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: matter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    const H4 = preview4.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview4.data.inventorySnapshotHash : undefined;
    const queuedVerJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: matter.id,
        selectedDocumentIds: [targetDoc.id],
        expectedInventoryHash: H4,
        expectedDocumentVersions: { [targetDoc.id]: v2Id },
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r12-ver-worker-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    const v3Id = crypto.randomUUID();
    const v3Key = docStorage.generateReadyKey(targetDoc.id, 3, '.pdf');
    const v3Content = Buffer.from('%PDF-1.4 r12-doc-2-v3', 'utf-8');
    await docStorage.writeReadyBytes(v3Key, v3Content);
    await prisma.documentVersion.create({
      data: {
        id: v3Id,
        documentId: targetDoc.id,
        versionNumber: 3,
        originalFilename: 'r12-002-v3.pdf',
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: v3Content.byteLength,
        sha256: crypto.createHash('sha256').update(v3Content).digest('hex'),
        objectKey: v3Key,
        uploadStatus: 'READY',
        scanStatus: 'CLEAN',
        createdById: ownerId,
      },
    });
    await prisma.document.update({ where: { id: targetDoc.id }, data: { currentVersionId: v3Id } });
    const verTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(verTick.failedCount).toBe(1);
    const failedVerRow = await prisma.exportJob.findUnique({ where: { id: queuedVerJob.id } });
    expect(failedVerRow?.status).toBe('FAILED');
    expect(failedVerRow?.storageKey).toBeNull();
    await expect(authorizeExportDownload(ownerActor, queuedVerJob.id, { prisma, storageRoot })).rejects.toThrow();

    // 4. Same-count inventory substitution (archive doc #3 + add doc #102, keeping count 100)
    const preview5 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: matter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    const H5 = preview5.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview5.data.inventorySnapshotHash : undefined;
    await prisma.document.update({ where: { id: seededDocs[2]!.id }, data: { archivedAt: new Date() } });
    const doc102 = await addReadyDoc('r12-doc-102');

    await expect(
      previewReport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        matterId: matter.id,
        documentsPage: 2,
        documentsPageSize: 50,
        expectedInventoryHash: H5,
        includeFinancialDetails: false,
        includeDocuments: true,
      })
    ).rejects.toMatchObject({
      name: 'ExportValidationError',
      fieldErrors: { inventory: 'STALE_INVENTORY' },
    });

    await expect(
      requestExport(ownerActor, {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: matter.id,
        excludedDocumentIds: [seededDocs[0]!.id],
        expectedInventoryHash: H5,
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r12-sub-stale-${crypto.randomUUID()}`,
      })
    ).rejects.toMatchObject({
      name: 'ExportValidationError',
      fieldErrors: { inventory: 'STALE_INVENTORY' },
    });

    // Enqueue valid full-minus-excluded job with H6, then do same-count substitution after enqueue -> worker fails
    const preview6 = await previewReport(ownerActor, {
      reportType: 'MATTER_ARCHIVE_ZIP',
      matterId: matter.id,
      documentsPage: 1,
      documentsPageSize: 50,
      includeFinancialDetails: false,
      includeDocuments: true,
    });
    const H6 = preview6.data.kind === 'MATTER_ARCHIVE_ZIP' ? preview6.data.inventorySnapshotHash : undefined;
    const queuedSubJob = await requestExport(
      ownerActor,
      {
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: matter.id,
        excludedDocumentIds: [seededDocs[0]!.id],
        expectedInventoryHash: H6,
        includeFinancialDetails: false,
        includeDocuments: true,
        idempotencyKey: `r12-sub-worker-${crypto.randomUUID()}`,
      },
      { deferExecution: true, documentsStorageRoot: storageRoot }
    );
    await prisma.document.update({ where: { id: doc102.id }, data: { archivedAt: new Date() } });
    await addReadyDoc('r12-doc-103');
    expect(doc101.id).toBeTruthy();

    const subTick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    expect(subTick.failedCount).toBe(1);
    const failedSubRow = await prisma.exportJob.findUnique({ where: { id: queuedSubJob.id } });
    expect(failedSubRow?.status).toBe('FAILED');
    expect(failedSubRow?.storageKey).toBeNull();
    await expect(authorizeExportDownload(ownerActor, queuedSubJob.id, { prisma, storageRoot })).rejects.toThrow();
  }, 120_000);
});
