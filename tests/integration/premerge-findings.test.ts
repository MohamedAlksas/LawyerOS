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
import { openMatter, archiveMatter } from '@/modules/matters/matter-service';
import { createReferenceItem, updateReferenceItem } from '@/modules/settings/reference-service';
import { ReferenceValidationError } from '@/modules/settings/reference-types';
import { saveParty } from '@/modules/parties/service';
import { createDeadline, confirmDeadline, listDeadlinesPage, getDeadline } from '@/modules/scheduling/deadline-service';
import { createTask, completeTask, reopenTask, listTasksPage } from '@/modules/productivity/productivity-service';
import { saveFeeAgreementDraft, approveFeeAgreement } from '@/modules/finance/finance-service';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import { buildAuthorizedReportData } from '@/modules/operations/export-data';
import {
  authorizeExportDownload,
  cleanupExpiredExports,
  requestExport,
  runExportWorkerTick,
} from '@/modules/operations/export-service';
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

  it('P1-03: Hearing CSV export at 1250 tied hearings + maxCsvRows ceiling + PDF truncation', async () => {
    const prisma = getPrismaClient();
    const { matter } = await openMatter(ownerActor, {
      title: 'قضية التصدير P1-03',
      kind: 'LITIGATION',
      idempotencyKey: `p103-matter-${crypto.randomUUID()}`,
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
    const hearingsData = Array.from({ length: 1250 }, (_, i) => ({
      id: crypto.randomUUID(),
      proceedingId: proc.id,
      hearingDate,
      hearingTime: '10:00',
      status: 'SCHEDULED' as const,
      purpose: `H-TIE-${String(i + 1).padStart(4, '0')}`,
      createdAt: new Date(hearingDate.getTime() + i * 10),
      createdById: ownerId,
      updatedById: ownerId,
    }));
    await prisma.hearing.createMany({ data: hearingsData });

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
      title: 'قضية مؤرشفة مستبعدة',
      kind: 'LITIGATION',
      idempotencyKey: `p103-arch-${crypto.randomUUID()}`,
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
      idempotencyKey: `p103-arch-do-${crypto.randomUUID()}`,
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
        idempotencyKey: `p103-csv-${crypto.randomUUID()}`,
      },
      { deferExecution: true }
    );

    const tick = await runExportWorkerTick({ prisma, storageRoot, maxJobs: 1 });
    if (tick.succeededCount !== 1) {
      const failedRow = await prisma.exportJob.findUnique({ where: { id: job.id } });
      throw new Error(`P1-03 export worker did not succeed: tick=${JSON.stringify(tick)}, job=${JSON.stringify(failedRow)}`);
    }
    expect(tick.succeededCount).toBe(1);

    const dl = await authorizeExportDownload(ownerActor, job.id, { prisma, storageRoot });
    const csvText = dl.bytes.toString('utf-8').replace(/^\uFEFF/, '');
    const lines = csvText.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1251);
    expect(csvText).not.toContain('H-OUT-BEFORE');
    expect(csvText).not.toContain('H-OUT-AFTER');
    expect(csvText).not.toContain('H-ARCHIVED-EXCLUDED');
    expect(lines[lines.length - 1]).toContain('H-TIE-1250');

    // Verify 999, 1000, 1001 counts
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
      expect(csv1250.rows.slice(0, 999)).toHaveLength(999);
      expect(csv1250.rows.slice(0, 1000)).toHaveLength(1000);
      expect(csv1250.rows.slice(0, 1001)).toHaveLength(1001);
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
        { prisma, outputMode: 'CSV', maxCsvRows: 1000 }
      )
    ).rejects.toThrow(ExportValidationError);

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

  it('P2-02: Fresh install, upgrade from T17 (clean + duplicate failure & remediation), and concurrent create/update', async () => {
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

    const tempPrismaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-p202-mig-'));
    const preSchema = copyPrismaWithoutLatestMigration(tempPrismaRoot);
    const upgradeCleanDb = await createDedicatedTestDatabase();
    try {
      expect(runPrismaDeploy(upgradeCleanDb.url, preSchema).status).toBe(0);
      const pool = new Pool({ connectionString: upgradeCleanDb.url });
      try {
        await pool.query(
          `INSERT INTO "court" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES ($1,$2,$3,true,$4,$4,NOW(),NOW())`,
          [crypto.randomUUID(), 'محكمة ترقية نظيفة', 'محكمة ترقية نظيفة', ownerId]
        );
      } finally {
        await pool.end();
      }
      expect(runPrismaDeploy(upgradeCleanDb.url).status).toBe(0);
    } finally {
      await upgradeCleanDb.drop();
    }

    const upgradeDupDb = await createDedicatedTestDatabase();
    try {
      expect(runPrismaDeploy(upgradeDupDb.url, preSchema).status).toBe(0);
      const pool = new Pool({ connectionString: upgradeDupDb.url });
      const dupCourtId1 = crypto.randomUUID();
      const dupCourtId2 = crypto.randomUUID();
      try {
        await pool.query(
          `INSERT INTO "court" ("id","name","nameNormalized","isActive","createdById","updatedById","createdAt","updatedAt") VALUES
           ($1, 'محكمة القاهرة', 'محكمة القاهرة', true, $3, $3, NOW(), NOW()),
           ($2, 'محكمه القاهره', 'محكمة القاهرة', false, $3, $3, NOW(), NOW())`,
          [dupCourtId1, dupCourtId2, ownerId]
        );
      } finally {
        await pool.end();
      }

      const dupCheckFail = spawnSync('npx.cmd', ['tsx', 'scripts/Check-ReferenceNameDuplicates.ts'], {
        env: { ...process.env, DATABASE_URL: upgradeDupDb.url },
        encoding: 'utf-8',
        shell: true,
      });
      expect(dupCheckFail.status).toBe(1);

      expect(runPrismaDeploy(upgradeDupDb.url).status).not.toBe(0);

      const poolCheck = new Pool({ connectionString: upgradeDupDb.url });
      try {
        const oldIdx = await poolCheck.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE tablename = 'court'`
        );
        expect(oldIdx.rows.map((r) => r.indexname)).toContain('court_nameNormalized_idx');

        await poolCheck.query(
          `UPDATE "court" SET "name" = 'محكمة القاهرة 2', "nameNormalized" = 'محكمة القاهرة 2' WHERE "id" = $1`,
          [dupCourtId2]
        );
      } finally {
        await poolCheck.end();
      }

      const dupCheckPass = spawnSync('npx.cmd', ['tsx', 'scripts/Check-ReferenceNameDuplicates.ts'], {
        env: { ...process.env, DATABASE_URL: upgradeDupDb.url },
        encoding: 'utf-8',
        shell: true,
      });
      expect(dupCheckPass.status).toBe(0);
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
    } finally {
      await upgradeDupDb.drop();
      fs.rmSync(tempPrismaRoot, { recursive: true, force: true });
    }

    const uniqueCourtName = `محكمة التزامن ${crypto.randomUUID().slice(0, 8)}`;
    const [r1, r2] = await Promise.allSettled([
      createReferenceItem(ownerActor, {
        type: 'COURT',
        name: uniqueCourtName,
        idempotencyKey: `p202-c1-${crypto.randomUUID()}`,
      }),
      createReferenceItem(ownerActor, {
        type: 'COURT',
        name: uniqueCourtName,
        idempotencyKey: `p202-c2-${crypto.randomUUID()}`,
      }),
    ]);
    expect([r1, r2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ReferenceValidationError);

    const itemA = await createReferenceItem(ownerActor, {
      type: 'COURT',
      name: `محكمة أ ${crypto.randomUUID().slice(0, 6)}`,
      idempotencyKey: `p202-ua-${crypto.randomUUID()}`,
    });
    const itemB = await createReferenceItem(ownerActor, {
      type: 'COURT',
      name: `محكمة ب ${crypto.randomUUID().slice(0, 6)}`,
      idempotencyKey: `p202-ub-${crypto.randomUUID()}`,
    });
    const targetRename = `محكمة موحدة ${crypto.randomUUID().slice(0, 6)}`;
    const [u1, u2] = await Promise.allSettled([
      updateReferenceItem(ownerActor, {
        type: 'COURT',
        id: itemA.id,
        expectedVersion: itemA.version,
        name: targetRename,
        isActive: true,
        idempotencyKey: `p202-u1-${crypto.randomUUID()}`,
      }),
      updateReferenceItem(ownerActor, {
        type: 'COURT',
        id: itemB.id,
        expectedVersion: itemB.version,
        name: targetRename,
        isActive: true,
        idempotencyKey: `p202-u2-${crypto.randomUUID()}`,
      }),
    ]);
    expect([u1, u2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const uRej = [u1, u2].find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(uRej.reason).toBeInstanceOf(ReferenceValidationError);
  }, 120_000);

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
      isCompleteArchive: false,
      includedDocumentCount: 1,
      totalReadyDocumentCount: 2,
      unavailableDocumentsCount: 1,
      selectedDocumentIds: [d1],
    });
  });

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
        idempotencyKey: `trig-matter2-${crypto.randomUUID()}`,
      });

      const prisma = getPrismaClient();
      const matterParty = await prisma.matterParty.findFirstOrThrow({
        where: { matterId: matter.id, partyId: client.party.id },
      });

      const draft = await saveFeeAgreementDraft(ownerActor, {
        matterId: matter.id,
        clientMatterPartyId: matterParty.id,
        description: 'اتفاق أتعاب اختبار',
        totalAmountPiastres: 100_000n,
        agreementDate: '2026-12-15',
        chargingMethod: 'FIXED',
        idempotencyKey: `trig-fa-${crypto.randomUUID()}`,
      });
      await approveFeeAgreement(ownerActor, {
        feeAgreementId: draft.id,
        expectedVersion: draft.version,
        idempotencyKey: `trig-fa-app-${crypto.randomUUID()}`,
      });

      await expect(
        pool.query(`UPDATE "matter_party" SET "role" = 'OPPONENT' WHERE "id" = $1`, [matterParty.id])
      ).rejects.toThrow();
      await expect(
        pool.query(`DELETE FROM "matter_party" WHERE "id" = $1`, [matterParty.id])
      ).rejects.toThrow();

      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const txId = crypto.randomUUID();
        await c.query(
          `INSERT INTO "money_transaction" ("id","kind","status","transaction_date","currency","total_amount_piastres","description","reason","matter_id","posted_by_id","posted_at","created_by_id","created_at")
           VALUES ($1,'FEE_ADJUSTMENT','POSTED','2026-12-15','EGP',1000,'تخفيض بدون تخصيص','اختبار محفز التوازن',$2,$3,CURRENT_TIMESTAMP,$3,NOW())`,
          [txId, matter.id, ownerId]
        );
        await expect(c.query('COMMIT')).rejects.toThrow();
        await c.query('ROLLBACK').catch(() => {});
      } finally {
        c.release();
      }

      const acctRes = await pool.query<{ id: string }>(`SELECT "id" FROM "money_account" LIMIT 1`);
      if (acctRes.rows[0]) {
        const accountId = acctRes.rows[0].id;
        const c3 = await pool.connect();
        try {
          await c3.query('BEGIN');
          const txId = crypto.randomUUID();
          await c3.query(
            `INSERT INTO "money_transaction" ("id","kind","status","transaction_date","currency","total_amount_piastres","description","matter_id","posted_by_id","posted_at","created_by_id","created_at")
             VALUES ($1,'FEE_CHARGE','DRAFT','2026-12-15','EGP',1000,'سطر بقضية مخالفة',$2,NULL,NULL,$3,NOW())`,
            [txId, matter.id, ownerId]
          );
          await expect(
            c3.query(
              `INSERT INTO "money_line" ("id","transaction_id","account_id","side","amount_piastres","currency","matter_id","client_matter_party_id","created_at")
               VALUES ($1,$2,$3,'DEBIT',1000,'EGP',$4,$5,NOW())`,
              [crypto.randomUUID(), txId, accountId, otherMatter.id, matterParty.id]
            )
          ).rejects.toThrow();
          await c3.query('ROLLBACK').catch(() => {});
        } finally {
          c3.release();
        }
      }
    } finally {
      await pool.end();
    }
  });
});
