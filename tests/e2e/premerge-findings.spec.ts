import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
import { closeDbPool } from '@/lib/db';
import { parseCsv } from '@/modules/operations/export-csv';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import { IMPORT_TEMPLATE_COLUMNS } from '@/modules/operations/import-types';
import {
  deleteT04Owner,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { expectTouchTarget, expectVisibleFocus } from '../helpers/t04-layout';
import { expectNoSensitiveValues, snapshotStorage } from '../helpers/t04-storage';
import {
  verifyExtractedArchiveZip,
  verifyMultiBatchArchiveUnions,
  type FixtureDocDigest,
} from '../helpers/zip-integrity';

const EVIDENCE_DIR = path.resolve(process.cwd(), 'test-results/t17/evidence');

function trackRequestSettled(page: Page, req: import('@playwright/test').Request): Promise<'finished' | 'failed'> {
  return new Promise<'finished' | 'failed'>((resolve) => {
    const cleanup = () => {
      page.off('requestfinished', onFinished);
      page.off('requestfailed', onFailed);
    };
    const onFinished = (r: import('@playwright/test').Request) => {
      if (r === req) {
        cleanup();
        resolve('finished');
      }
    };
    const onFailed = (r: import('@playwright/test').Request) => {
      if (r === req) {
        cleanup();
        resolve('failed');
      }
    };
    page.on('requestfinished', onFinished);
    page.on('requestfailed', onFailed);
  });
}

function makeCsv(rows: Array<Partial<Record<(typeof IMPORT_TEMPLATE_COLUMNS)[number], string>>>): Buffer {
  const header = IMPORT_TEMPLATE_COLUMNS.join(',');
  const lines = rows.map((row) =>
    IMPORT_TEMPLATE_COLUMNS.map((col) => {
      const val = row[col] ?? '';
      return /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
    }).join(',')
  );
  return Buffer.from(`\uFEFF${header}\r\n${lines.join('\r\n')}\r\n`, 'utf-8');
}

async function readDownloadBytes(page: Page, downloadLink: ReturnType<Page['getByTestId']>): Promise<Buffer> {
  const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
  const filePath = await download.path();
  expect(filePath).toBeTruthy();
  return fs.readFileSync(filePath!);
}

async function seedReadyDocs(params: {
  matterId: string;
  ownerId: string;
  storageRoot: string;
  count: number;
  originalFilename: string;
  titlePrefix: string;
  sizeBytes?: number;
  baseTimeMs?: number;
}): Promise<FixtureDocDigest[]> {
  const prisma = getPrismaClient();
  const docStorage = createLocalDocumentStorage(params.storageRoot);
  const digests: FixtureDocDigest[] = [];
  const baseTime = params.baseTimeMs ?? Date.now() - 300_000;
  const fixedFill = params.sizeBytes ? Buffer.alloc(params.sizeBytes, 0x25) : null;

  for (let i = 0; i < params.count; i++) {
    const docId = crypto.randomUUID();
    const verId = crypto.randomUUID();
    const objKey = docStorage.generateReadyKey(docId, 1, '.pdf');
    let buf: Buffer;
    if (fixedFill) {
      buf = Buffer.from(fixedFill);
      buf.write(`%PDF-1.4 ${params.titlePrefix}-${i + 1}`, 0, 'utf-8');
    } else {
      buf = Buffer.from(`%PDF-1.4 ${params.titlePrefix}-${String(i + 1).padStart(3, '0')}-${docId}`, 'utf-8');
    }
    await docStorage.writeReadyBytes(objKey, buf);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const createdAt = new Date(baseTime + i * 1000);

    await prisma.document.create({
      data: {
        id: docId,
        matterId: params.matterId,
        title: `${params.titlePrefix} ${String(i + 1).padStart(3, '0')}`,
        titleNormalized: `${params.titlePrefix} ${String(i + 1).padStart(3, '0')}`,
        documentType: 'CONTRACT',
        createdAt,
        createdById: params.ownerId,
        updatedById: params.ownerId,
      },
    });
    await prisma.documentVersion.create({
      data: {
        id: verId,
        documentId: docId,
        versionNumber: 1,
        originalFilename: params.originalFilename,
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: buf.byteLength,
        sha256,
        objectKey: objKey,
        uploadStatus: 'READY',
        scanStatus: 'CLEAN',
        createdById: params.ownerId,
      },
    });
    await prisma.document.update({ where: { id: docId }, data: { currentVersionId: verId } });
    digests.push({
      id: docId,
      originalFilename: params.originalFilename,
      sha256,
      sizeBytes: buf.byteLength,
    });
  }
  return digests;
}

async function pollExportReady(page: Page, jobId: string): Promise<ReturnType<Page['getByTestId']>> {
  const downloadLink = page.getByTestId(`export-download-link-${jobId}`);
  await expect
    .poll(
      async () => {
        if (await downloadLink.isVisible()) return true;
        await page.getByTestId('refresh-export-jobs-button').click();
        return downloadLink.isVisible();
      },
      { timeout: 60_000, intervals: [750, 1250] }
    )
    .toBe(true);
  return downloadLink;
}

test.describe('Pre-merge E2E (R02–R10)', () => {
  let owner: T04Owner;
  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdBatchIds: string[] = [];
  const createdExportJobIds: string[] = [];
  const createdCourtIds: string[] = [];

  test.beforeEach(async () => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `premerge-${suffix}` });
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    if (createdExportJobIds.length > 0) {
      await prisma.exportJob.deleteMany({ where: { id: { in: createdExportJobIds } } });
      createdExportJobIds.length = 0;
    }
    if (owner) {
      const ownerBatches = await prisma.importBatch.findMany({
        where: { ownerId: owner.id },
        select: { id: true },
      });
      for (const b of ownerBatches) {
        if (!createdBatchIds.includes(b.id)) createdBatchIds.push(b.id);
      }
    }
    if (createdBatchIds.length > 0) {
      await prisma.importSourceLink.deleteMany({ where: { importBatchId: { in: createdBatchIds } } });
      await prisma.importRow.deleteMany({ where: { batchId: { in: createdBatchIds } } });
      await prisma.importBatch.deleteMany({ where: { id: { in: createdBatchIds } } });
      createdBatchIds.length = 0;
    }
    if (createdMatterIds.length > 0) {
      await prisma.hearing.deleteMany({ where: { proceeding: { matterId: { in: createdMatterIds } } } });
      await prisma.proceeding.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.deadline.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.task.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.documentVersion.deleteMany({ where: { document: { matterId: { in: createdMatterIds } } } });
      await prisma.document.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.matterParty.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.matter.deleteMany({ where: { id: { in: createdMatterIds } } });
      createdMatterIds.length = 0;
    }
    if (createdCourtIds.length > 0) {
      await prisma.court.deleteMany({ where: { id: { in: createdCourtIds } } });
      createdCourtIds.length = 0;
    }
    if (createdPartyIds.length > 0) {
      await prisma.party.deleteMany({ where: { id: { in: createdPartyIds } } });
      createdPartyIds.length = 0;
    }
    if (owner) {
      await deleteT04Owner(owner.id);
    }
    await closeDbPool();
  });

  test('Imports (P2-01 & P1-04): CSV upload, preview warnings, 3-row LINK_EXISTING resolution, replay, rollback preservation, partial recovery, and blocked rollback', async ({ page }) => {
    const prisma = getPrismaClient();
    const existingPartyId = crypto.randomUUID();
    createdPartyIds.push(existingPartyId);
    const sharedClientName = `موكل استيراد قائم ${crypto.randomUUID().slice(0, 6)}`;
    const sharedPhone = `010${Math.floor(10000000 + Math.random() * 89999999)}`;
    await prisma.party.create({
      data: {
        id: existingPartyId,
        kind: 'PERSON',
        name: sharedClientName,
        nameNormalized: sharedClientName,
        primaryPhone: sharedPhone,
        primaryPhoneNormalized: sharedPhone,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    await signInWithTotp(page, owner);
    await page.goto('/imports', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('import-file-input')).toBeVisible();

    const ns = `e2e-imp-${crypto.randomUUID().slice(0, 6)}`;
    const csvBuf = makeCsv([
      { source_row_id: `${ns}-1`, matter_title: `ملف استيراد 1 ${ns}`, client_name: sharedClientName, client_phone: sharedPhone },
      { source_row_id: `${ns}-2`, matter_title: `ملف استيراد 2 ${ns}`, client_name: sharedClientName, client_phone: sharedPhone },
      { source_row_id: `${ns}-3`, matter_title: `ملف استيراد 3 ${ns}`, client_name: sharedClientName, client_phone: sharedPhone },
    ]);

    await page.getByTestId('import-source-namespace').fill(ns);
    await page.getByTestId('import-file-input').setInputFiles({
      name: 'three-linked.csv',
      mimeType: 'text/csv',
      buffer: csvBuf,
    });
    await page.getByTestId('import-preview-submit').click();
    await expect(page.getByTestId('import-batch-detail')).toBeVisible();

    // Inspect warnings and resolve all 3 rows to LINK_EXISTING
    for (const rowNum of [1, 2, 3]) {
      const box = page.getByTestId(`similar-party-box-${rowNum}`);
      await expect(box).toBeVisible();
      await box.getByText('ربط بالطرف القائم').click();
    }

    await page.getByTestId('import-commit-submit').click();
    await expect(page.getByTestId('import-batch-status')).toContainText(/معتمد|COMMITTED/);
    await expect(page.getByTestId('import-committed-count')).toHaveText('3');

    const batchRow = await prisma.importBatch.findFirstOrThrow({
      where: { sourceNamespace: ns },
      include: { rows: true },
    });
    createdBatchIds.push(batchRow.id);
    const linkedMatters = await prisma.matterParty.findMany({
      where: { partyId: existingPartyId, role: 'CLIENT' },
    });
    expect(linkedMatters).toHaveLength(3);
    for (const r of batchRow.rows) {
      if (r.resultMatterId) createdMatterIds.push(r.resultMatterId);
    }

    // Replay check: re-upload exact same CSV under same namespace -> ALREADY_LINKED_IDENTICAL without duplicate matters
    await page.getByTestId('import-source-namespace').fill(ns);
    await page.getByTestId('import-file-input').setInputFiles({
      name: 'three-linked.csv',
      mimeType: 'text/csv',
      buffer: csvBuf,
    });
    await page.getByTestId('import-preview-submit').click();
    await expect(page.getByText('مرتبط مسبقاً (متخطى)').first()).toBeVisible();
    const linkedMattersAfterReplay = await prisma.matterParty.findMany({
      where: { partyId: existingPartyId, role: 'CLIENT' },
    });
    expect(linkedMattersAfterReplay).toHaveLength(3);

    // Select the original committed batch in import-batches-list for eligible rollback
    const originalBatchEntry = page
      .getByTestId('import-batches-list')
      .locator('> div')
      .filter({ hasText: ns })
      .filter({ hasText: /معتمد|COMMITTED/ })
      .first();
    await originalBatchEntry.getByRole('button', { name: 'عرض التفاصيل' }).click();
    await expect(page.getByTestId('import-rollback-section')).toBeVisible();

    // Eligible rollback preserves pre-existing client
    await page.getByTestId('import-rollback-reason').fill('تراجع اختباري يحفظ الموكل القائم');
    await page.getByTestId('import-rollback-submit').click();
    await expect(page.getByTestId('import-success-alert')).toBeVisible();
    const preservedParty = await prisma.party.findUnique({ where: { id: existingPartyId } });
    expect(preservedParty).not.toBeNull();

    // Second batch: VALID_ROWS_ONLY partial recovery (1 valid + 1 invalid) + blocked rollback after linked task
    const ns2 = `e2e-imp2-${crypto.randomUUID().slice(0, 6)}`;
    const partialCsv = makeCsv([
      { source_row_id: `${ns2}-1`, matter_title: `ملف صالح ${ns2}`, client_name: `موكل جديد ${ns2}` },
      { source_row_id: `${ns2}-2`, matter_title: '', client_name: `موكل ناقص ${ns2}` },
    ]);
    await page.getByTestId('import-source-namespace').fill(ns2);
    await page.getByTestId('import-file-input').setInputFiles({
      name: 'partial.csv',
      mimeType: 'text/csv',
      buffer: partialCsv,
    });
    await page.getByTestId('import-preview-submit').click();
    await page.getByTestId('approval-mode-valid').check();
    await page.getByTestId('import-commit-submit').click();
    await expect(page.getByTestId('import-committed-count')).toHaveText('1');

    const batch2 = await prisma.importBatch.findFirstOrThrow({
      where: { sourceNamespace: ns2 },
      include: { rows: true },
    });
    createdBatchIds.push(batch2.id);
    const validMatterId = batch2.rows.find((r) => r.resultMatterId)?.resultMatterId;
    expect(validMatterId).toBeTruthy();
    createdMatterIds.push(validMatterId!);

    // Link a task to block rollback
    await prisma.task.create({
      data: {
        id: crypto.randomUUID(),
        matterId: validMatterId!,
        title: 'مهمة مانعة للتراجع E2E',
        status: 'OPEN',
        priority: 'NORMAL',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await page.getByTestId('import-rollback-reason').fill('محاولة تراجع ممنوعة');
    await page.getByTestId('import-rollback-submit').click();
    await expect(page.getByTestId('import-error-alert')).toBeVisible();
  });

  test('Reports CSV (P1-03 & R03): filter hearings, request CSV, observe READY, download and parse Arabic/quoted/multiline CSV', async ({ page }) => {
    const prisma = getPrismaClient();
    const matterId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const procId = crypto.randomUUID();
    createdMatterIds.push(matterId);
    createdCourtIds.push(courtId);

    await prisma.court.create({
      data: {
        id: courtId,
        name: 'محكمة الجلسات الخاصة',
        nameNormalized: `محكمه الجلسات الخاصه ${courtId.slice(0, 6)}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R03-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية تصدير جلسات عربية',
        titleNormalized: 'قضيه تصدير جلسات عربيه',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await prisma.proceeding.create({
      data: {
        id: procId,
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const specialPurpose = 'مرافعة "أصلية", وتقديم مستندات\nالسطر الثاني بالعربية';
    await prisma.hearing.create({
      data: {
        id: crypto.randomUUID(),
        proceedingId: procId,
        hearingDate: new Date(Date.UTC(2026, 11, 28)),
        hearingTime: '11:00',
        status: 'SCHEDULED',
        purpose: specialPurpose,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });

    await page.getByTestId('report-type-HEARING_LIST').click();
    await page.getByTestId('filter-date-from').fill('2026-12-28');
    await page.getByTestId('filter-date-to').fill('2026-12-28');
    await page.getByTestId('filter-matter-id').selectOption(matterId);

    const reqPromise = page.waitForResponse(
      (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
    );
    await page.getByTestId('export-request-CSV').click();
    const reqRes = await reqPromise;
    expect(reqRes.status()).toBe(202);
    const reqJson = (await reqRes.json()) as { job: { id: string } };
    const jobId = reqJson.job.id;
    createdExportJobIds.push(jobId);

    const downloadLink = page.getByTestId(`export-download-link-${jobId}`);
    await expect
      .poll(
        async () => {
          if (await downloadLink.isVisible()) return true;
          await page.getByTestId('refresh-export-jobs-button').click();
          return downloadLink.isVisible();
        },
        { timeout: 30_000, intervals: [500, 1000, 1500] }
      )
      .toBe(true);

    const csvBytes = await readDownloadBytes(page, downloadLink);
    const rows = parseCsv(csvBytes);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const matchingRow = rows.find((r) => r.some((cell) => cell.includes('مرافعة "أصلية"')));
    expect(matchingRow).toBeDefined();
    expect(matchingRow!.some((cell) => cell.includes('السطر الثاني بالعربية'))).toBe(true);

    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-csv-1440.png'), fullPage: true });
  });

  test('Reports ZIP 100-Document Cross-Page Selection, Extracted Hash Integrity & Stale Inventory (R07 & R10)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);

    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R07-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية أرشيف 100 مستند R07',
        titleNormalized: 'قضيه ارشيف 100 مستند R07',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const docs = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 100,
      originalFilename: 'evidence.pdf',
      titlePrefix: 'مستند دليل',
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
    await page.getByTestId('filter-matter-id').selectOption(matterId);
    await page.getByTestId('preview-report-button').click();

    await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 100');

    // Uncheck doc #1 on page 1 -> 99 من 100
    await page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 100');

    // Go to page 2 -> page 2 docs are all checked and counter stays 99 من 100
    await page.getByTestId('archive-docs-next-page').click();
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[50]!.id}`)).toBeChecked();
    await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 100');

    // Uncheck doc #51 on page 2 -> 98 من 100
    await page.getByTestId(`archive-doc-checkbox-${docs[50]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('98 من 100');

    // Return to page 1 -> doc #1 still unchecked, 98 من 100; recheck doc #1 -> 99 من 100
    await page.getByTestId('archive-docs-prev-page').click();
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`)).not.toBeChecked();
    await expect(page.getByTestId('report-preview-panel')).toContainText('98 من 100');
    await page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`).check();
    await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 100');

    const exportReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/exports') && req.method() === 'POST'
    );
    const exportResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
    );
    await page.getByTestId('export-request-ZIP').click();
    const exportReq = await exportReqPromise;
    const reqBody = exportReq.postDataJSON() as {
      excludedDocumentIds?: string[];
      expectedInventoryHash?: string;
    };
    expect(reqBody.excludedDocumentIds).toEqual([docs[50]!.id]);
    expect(reqBody.expectedInventoryHash).toMatch(/^[a-f0-9]{64}$/);

    const exportRes = await exportResPromise;
    expect(exportRes.status()).toBe(202);
    const jobId = ((await exportRes.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(jobId);

    const dlLink = await pollExportReady(page, jobId);
    const zipBytes = await readDownloadBytes(page, dlLink);
    const expected99 = docs.filter((d) => d.id !== docs[50]!.id);
    verifyExtractedArchiveZip({
      zipBytes,
      expectedDocs: expected99,
      expectedMatterId: matterId,
      expectedCoverage: {
        coverageStatus: 'PARTIAL_SELECTION',
        isCompleteArchive: false,
        includedDocumentCount: 99,
        totalReadyDocumentCount: 100,
        omittedReadyDocumentCount: 1,
      },
    });

    // Mutate inventory in DB (add 101st doc) -> stale inventory rejection & preview refresh to 101
    await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'evidence-101.pdf',
      titlePrefix: 'مستند مستجد',
      baseTimeMs: Date.now() + 10_000,
    });
    await page.getByTestId('export-request-ZIP').click();
    await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
    await page.getByTestId('archive-refresh-stale-preview-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('101');
  });

  test('Reports ZIP R12 Stale Inventory Detection on Pagination & Same-Count Version Substitution (R12)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);

    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R12-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية جرد الأرشيف R12',
        titleNormalized: 'قضيه جرد الارشيف R12',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const docs = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 100,
      originalFilename: 'r12-doc.pdf',
      titlePrefix: 'مستند جرد',
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
    await page.getByTestId('filter-matter-id').selectOption(matterId);

    const preview1ResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
    );
    await page.getByTestId('preview-report-button').click();
    const preview1Json = (await (await preview1ResPromise).json()) as {
      preview?: { data?: { inventorySnapshotHash?: string } };
    };
    const h1 = preview1Json.preview?.data?.inventorySnapshotHash;
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 100');

    // Uncheck doc #1 -> 99 من 100
    await page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 100');

    // Add doc #101 in DB before clicking next page
    const added101 = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'r12-doc-101.pdf',
      titlePrefix: 'مستند جرد مستجد',
      baseTimeMs: Date.now() + 20_000,
    });

    const page2ReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/reports/preview') && req.method() === 'POST'
    );
    await page.getByTestId('archive-docs-next-page').click();
    const page2ReqBody = (await page2ReqPromise).postDataJSON() as { expectedInventoryHash?: string };
    expect(page2ReqBody.expectedInventoryHash).toBe(h1);

    // Stale pagination response is discarded, stale alert visible, preview panel & stale doc links gone, export disabled
    await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
    await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`)).toHaveCount(0);
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

    // Refresh stale preview -> 101 من 101, uncheck doc #1 -> 100 من 101, download real worker ZIP & verify all 100 docs
    await page.getByTestId('archive-refresh-stale-preview-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('101 من 101');
    await page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 101');

    const exportPostPromise = page.waitForResponse(
      (r) => r.url().includes('/api/exports') && r.request().method() === 'POST'
    );
    await page.getByTestId('export-request-ZIP').click();
    const exportPostRes = await exportPostPromise;
    expect(exportPostRes.status()).toBe(202);
    const jobId = ((await exportPostRes.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(jobId);

    const dlLink = await pollExportReady(page, jobId);
    const zipBytes = await readDownloadBytes(page, dlLink);
    const expected100 = [...docs.slice(1), ...added101];
    verifyExtractedArchiveZip({
      zipBytes,
      expectedDocs: expected100,
      expectedMatterId: matterId,
      expectedCoverage: {
        coverageStatus: 'PARTIAL_SELECTION',
        isCompleteArchive: false,
        includedDocumentCount: 100,
        totalReadyDocumentCount: 101,
        omittedReadyDocumentCount: 1,
      },
    });

    // Same-count version substitution (v1 -> v2 on docs[1]) before submit -> stale alert + disabled export until refresh
    const docToReplace = docs[1]!;
    const v2Id = crypto.randomUUID();
    const v2ObjKey = `d/${docToReplace.id}/v2.pdf`;
    const v2Buf = Buffer.from(`%PDF-1.4 r12-v2-${crypto.randomUUID()}`, 'utf-8');
    fs.mkdirSync(path.dirname(path.join(storageRoot, v2ObjKey)), { recursive: true });
    fs.writeFileSync(path.join(storageRoot, v2ObjKey), v2Buf);
    await prisma.documentVersion.create({
      data: {
        id: v2Id,
        documentId: docToReplace.id,
        versionNumber: 2,
        originalFilename: 'r12-doc-v2.pdf',
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: v2Buf.byteLength,
        sha256: crypto.createHash('sha256').update(v2Buf).digest('hex'),
        objectKey: v2ObjKey,
        uploadStatus: 'READY',
        scanStatus: 'CLEAN',
        createdById: owner.id,
      },
    });
    await prisma.document.update({ where: { id: docToReplace.id }, data: { currentVersionId: v2Id } });

    await page.getByTestId('export-request-ZIP').click();
    await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
    await page.getByTestId('archive-refresh-stale-preview-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('101 من 101');
    await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
  });

  test('Reports ZIP R13 Stale Recovery Blocks Silent Expansion on 503/Network Failure/Cancel/Ordinary Re-Preview (R13)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterAId = crypto.randomUUID();
    const matterBId = crypto.randomUUID();
    createdMatterIds.push(matterAId, matterBId);

    await prisma.matter.createMany({
      data: [
        {
          id: matterAId,
          fileCode: `R13A-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية تعافي الأرشيف R13 ألف',
          titleNormalized: 'قضيه تعافي الارشيف R13 الف',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          id: matterBId,
          fileCode: `R13B-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية تعافي الأرشيف R13 باء',
          titleNormalized: 'قضيه تعافي الارشيف R13 باء',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });

    const baseTime = Date.now() - 300_000;
    const docsA = await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 100,
      originalFilename: 'r13-doc.pdf',
      titlePrefix: 'مستند R13',
      baseTimeMs: baseTime,
    });
    const docsB = await seedReadyDocs({
      matterId: matterBId,
      ownerId: owner.id,
      storageRoot,
      count: 2,
      originalFilename: 'r13-b-doc.pdf',
      titlePrefix: 'مستند باء R13',
      baseTimeMs: baseTime,
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
    await page.getByTestId('filter-matter-id').selectOption(matterAId);

    // 1. Preview 100 docs -> exclude doc #1 (99 من 100) -> add doc #101 -> click page 2 -> stale alert + disabled export
    const preview1ResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
    );
    await page.getByTestId('preview-report-button').click();
    const preview1Json = (await (await preview1ResPromise).json()) as {
      preview?: { data?: { inventorySnapshotHash?: string } };
    };
    const h1 = preview1Json.preview?.data?.inventorySnapshotHash;
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 100');

    await page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 100');

    const added101 = await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'r13-doc-101.pdf',
      titlePrefix: 'مستند R13 مستجد',
      baseTimeMs: baseTime + 200_000,
    });

    const page2ReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/reports/preview') && req.method() === 'POST'
    );
    await page.getByTestId('archive-docs-next-page').click();
    const page2ReqBody = (await page2ReqPromise).postDataJSON() as { expectedInventoryHash?: string };
    expect(page2ReqBody.expectedInventoryHash).toBe(h1);

    await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
    await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

    // 2. Install POST /api/exports observer & DB job count baseline BEFORE recovery interaction
    const exportPostRequests: import('@playwright/test').Request[] = [];
    const onExportReq = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/api/exports') && req.method() === 'POST') {
        exportPostRequests.push(req);
      }
    };
    page.on('request', onExportReq);
    const baselineJobCount = await prisma.exportJob.count({ where: { requestedById: owner.id } });

    try {
      // Hold recovery POST /api/reports/preview before returning 503
      let releaseRecovery503!: () => void;
      const recovery503Gate = new Promise<void>((r) => {
        releaseRecovery503 = r;
      });
      let resolveRecovery503Req!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
      const recovery503Intercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
        resolveRecovery503Req = r;
      });
      await page.route('**/api/reports/preview', async (route) => {
        const settled = trackRequestSettled(page, route.request());
        resolveRecovery503Req({ settled });
        await recovery503Gate;
        await route
          .fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'تعذر تحديث المعاينة مؤقتاً' }),
          })
          .catch(() => {});
      });

      try {
        await page.getByTestId('archive-refresh-stale-preview-button').click();
        const { settled: settled503 } = await recovery503Intercepted;
        // While loading: export stays disabled
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

        releaseRecovery503();
        await settled503;

        // After 503 failure: export stays disabled, error banner shown, refresh button still available, zero export POSTs/jobs
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
        await expect(page.getByTestId('reports-error-banner')).toBeVisible();
        await expect(page.getByTestId('archive-refresh-stale-preview-button')).toBeVisible();
        expect(exportPostRequests).toHaveLength(0);
        expect(await prisma.exportJob.count({ where: { requestedById: owner.id } })).toBe(baselineJobCount);
      } finally {
        releaseRecovery503();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // 3. Network interruption (route.abort('failed')) during stale recovery -> stays disabled, zero POSTs
      await page.route('**/api/reports/preview', async (route) => {
        await route.abort('failed').catch(() => {});
      });
      try {
        await page.getByTestId('archive-refresh-stale-preview-button').click();
        await expect(page.getByTestId('reports-error-banner')).toBeVisible();
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
        await expect(page.getByTestId('archive-refresh-stale-preview-button')).toBeVisible();
        expect(exportPostRequests).toHaveLength(0);
      } finally {
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // 4. Retry successfully against real server -> 101 من 101 & h2 !== h1 -> exclude doc #1 & doc #101 -> 99 من 101 -> real ZIP
      const recoveryOkPromise = page.waitForResponse(
        (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
      );
      await page.getByTestId('archive-refresh-stale-preview-button').click();
      const recoveryOkRes = await recoveryOkPromise;
      expect(recoveryOkRes.status()).toBe(200);
      const recoveryOkJson = (await recoveryOkRes.json()) as {
        preview?: { data?: { inventorySnapshotHash?: string } };
      };
      const h2 = recoveryOkJson.preview?.data?.inventorySnapshotHash;
      expect(h2).toMatch(/^[a-f0-9]{64}$/);
      expect(h2).not.toBe(h1);
      await expect(page.getByTestId('report-preview-panel')).toContainText('101 من 101');

      await page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 101');
      // Navigate to page 3 to uncheck doc #101
      await page.getByTestId('archive-docs-next-page').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 2 من 3');
      await page.getByTestId('archive-docs-next-page').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 3 من 3');
      await page.getByTestId(`archive-doc-checkbox-${added101[0]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 101');

      const exportReqPromise = page.waitForRequest(
        (req) => req.url().includes('/api/exports') && req.method() === 'POST'
      );
      const exportResPromise = page.waitForResponse(
        (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
      );
      await page.getByTestId('export-request-ZIP').click();
      const exportPayload = (await exportReqPromise).postDataJSON() as {
        excludedDocumentIds?: string[];
        expectedInventoryHash?: string;
      };
      expect(exportPayload.expectedInventoryHash).toBe(h2);
      expect(exportPayload.excludedDocumentIds).toEqual(expect.arrayContaining([docsA[0]!.id, added101[0]!.id]));
      expect(exportPayload.excludedDocumentIds).toHaveLength(2);

      const exportRes = await exportResPromise;
      expect(exportRes.status()).toBe(202);
      const jobId = ((await exportRes.json()) as { job: { id: string } }).job.id;
      createdExportJobIds.push(jobId);

      const zipBytes = await readDownloadBytes(page, await pollExportReady(page, jobId));
      verifyExtractedArchiveZip({
        zipBytes,
        expectedDocs: docsA.slice(1),
        expectedMatterId: matterAId,
        expectedCoverage: {
          coverageStatus: 'PARTIAL_SELECTION',
          isCompleteArchive: false,
          includedDocumentCount: 99,
          totalReadyDocumentCount: 101,
          omittedReadyDocumentCount: 2,
        },
      });

      // 5. Ordinary re-preview of partial selection failing with 503 -> archive-recovery-required-alert visible, export disabled, zero new POSTs
      const countBeforeStep5 = exportPostRequests.length;
      await page.route('**/api/reports/preview', async (route) => {
        await route
          .fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'تعذر تحديث المعاينة' }),
          })
          .catch(() => {});
      });
      try {
        await page.getByTestId('preview-report-button').click();
        await expect(page.getByTestId('archive-recovery-required-alert')).toBeVisible();
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
        expect(exportPostRequests).toHaveLength(countBeforeStep5);
      } finally {
        await page.unroute('**/api/reports/preview').catch(() => {});
      }
      // Retry succeeds and unlocks
      await page.getByTestId('archive-retry-preview-button').click();
      await expect(page.getByTestId('archive-recovery-required-alert')).toHaveCount(0);
      await expect(page.getByTestId('report-preview-panel')).toContainText('101 من 101');
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

      // 6. Stale 400 STALE_INVENTORY from export submission triggers R13 block + failed recovery stays blocked
      await seedReadyDocs({
        matterId: matterAId,
        ownerId: owner.id,
        storageRoot,
        count: 1,
        originalFilename: 'r13-doc-102.pdf',
        titlePrefix: 'مستند R13 102',
        baseTimeMs: baseTime + 210_000,
      });
      await page.getByTestId('export-request-ZIP').click();
      await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

      await page.route('**/api/reports/preview', async (route) => {
        await route
          .fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'فشل الاسترداد' }),
          })
          .catch(() => {});
      });
      try {
        await page.getByTestId('archive-refresh-stale-preview-button').click();
        await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
      } finally {
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // 7. Refresh cancellation (switch to Matter B mid-recovery) & outdated recovery success after switching scope
      // -> current scope alone determines eligibility (fresh-scope direct export works on Matter B)
      let releaseLateRecovery!: () => void;
      const lateRecoveryGate = new Promise<void>((r) => {
        releaseLateRecovery = r;
      });
      let resolveLateRecoveryReq!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
      const lateRecoveryIntercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
        resolveLateRecoveryReq = r;
      });
      let holdLateA = true;
      await page.route('**/api/reports/preview', async (route) => {
        const body = route.request().postDataJSON() as { matterId?: string };
        if (holdLateA && body.matterId === matterAId) {
          holdLateA = false;
          const settled = trackRequestSettled(page, route.request());
          resolveLateRecoveryReq({ settled });
          await lateRecoveryGate;
          // Fulfill with synthetic 200 payload even if aborted/switched to test stale success guard
          await route
            .fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ success: true, preview: { data: { kind: 'MATTER_ARCHIVE_ZIP' } } }),
            })
            .catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });
      try {
        await page.getByTestId('archive-refresh-stale-preview-button').click();
        const { settled: settledLate } = await lateRecoveryIntercepted;

        // Switch to Matter B mid-recovery -> Matter B is fresh-scope and export-request-ZIP is enabled
        await page.getByTestId('filter-matter-id').selectOption(matterBId);
        await expect(page.getByTestId('archive-stale-inventory-alert')).toHaveCount(0);
        await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

        releaseLateRecovery();
        await settledLate;
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

        await expect(page.getByTestId('archive-stale-inventory-alert')).toHaveCount(0);
        await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

        const freshBReqPromise = page.waitForRequest(
          (req) => req.url().includes('/api/exports') && req.method() === 'POST'
        );
        const freshBResPromise = page.waitForResponse(
          (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
        );
        await page.getByTestId('export-request-ZIP').click();
        const freshBPayload = (await freshBReqPromise).postDataJSON() as { matterId?: string };
        expect(freshBPayload.matterId).toBe(matterBId);
        const freshBRes = await freshBResPromise;
        expect(freshBRes.status()).toBe(202);
        const jobBId = ((await freshBRes.json()) as { job: { id: string } }).job.id;
        createdExportJobIds.push(jobBId);

        const zipBBytes = await readDownloadBytes(page, await pollExportReady(page, jobBId));
        verifyExtractedArchiveZip({
          zipBytes: zipBBytes,
          expectedDocs: docsB,
          expectedMatterId: matterBId,
          expectedCoverage: {
            coverageStatus: 'COMPLETE',
            isCompleteArchive: true,
            includedDocumentCount: 2,
            totalReadyDocumentCount: 2,
            omittedReadyDocumentCount: 0,
          },
        });
      } finally {
        releaseLateRecovery();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }
    } finally {
      page.off('request', onExportReq);
    }
  });

  test('Reports R14 Isolate Delayed Export Responses Across Matters & Sessions (R14)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterAId = crypto.randomUUID();
    const matterBId = crypto.randomUUID();
    createdMatterIds.push(matterAId, matterBId);

    await prisma.matter.createMany({
      data: [
        {
          id: matterAId,
          fileCode: `R14A-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية عزل التصدير R14 ألف',
          titleNormalized: 'قضيه عزل التصدير R14 الف',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          id: matterBId,
          fileCode: `R14B-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية عزل التصدير R14 باء',
          titleNormalized: 'قضيه عزل التصدير R14 باء',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });

    const baseTime = Date.now() - 200_000;
    const docsA = await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 3,
      originalFilename: 'r14-a.pdf',
      titlePrefix: 'مستند R14 ألف',
      baseTimeMs: baseTime,
    });
    const docsB = await seedReadyDocs({
      matterId: matterBId,
      ownerId: owner.id,
      storageRoot,
      count: 3,
      originalFilename: 'r14-b.pdf',
      titlePrefix: 'مستند R14 باء',
      baseTimeMs: baseTime,
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();

    // 1. Delayed 400 STALE_INVENTORY across matters (A -> B)
    await page.getByTestId('filter-matter-id').selectOption(matterAId);
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('3 من 3');

    // Archive 1 doc in Matter A in DB so A's export returns real 400 STALE_INVENTORY
    await prisma.document.update({
      where: { id: docsA[2]!.id },
      data: { archivedAt: new Date() },
    });

    let releaseStaleAExport!: () => void;
    const staleAExportGate = new Promise<void>((r) => {
      releaseStaleAExport = r;
    });
    let resolveStaleAExport!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
    const staleAExportIntercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
      resolveStaleAExport = r;
    });
    let holdFirstAExport = true;
    await page.route('**/api/exports', async (route) => {
      if (route.request().method() === 'POST' && holdFirstAExport) {
        const body = route.request().postDataJSON() as { matterId?: string };
        if (body.matterId === matterAId) {
          holdFirstAExport = false;
          const settled = trackRequestSettled(page, route.request());
          const response = await route.fetch();
          expect(response.status()).toBe(400);
          const json = (await response.json()) as { fieldErrors?: { inventory?: string } };
          expect(json.fieldErrors?.inventory).toBe('STALE_INVENTORY');
          resolveStaleAExport({ settled });
          await staleAExportGate;
          await route.fulfill({ response }).catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });

    let hashB = '';
    try {
      await page.getByTestId('export-request-ZIP').click();
      const { settled: settledStaleAExport } = await staleAExportIntercepted;

      // Switch to B, preview B (capture hashB), uncheck 1 doc in B (2 من 3)
      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      const previewBResPromise = page.waitForResponse(
        (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
      );
      await page.getByTestId('preview-report-button').click();
      const previewBJson = (await (await previewBResPromise).json()) as {
        preview?: { data?: { inventorySnapshotHash?: string } };
      };
      hashB = previewBJson.preview?.data?.inventorySnapshotHash ?? '';
      expect(hashB).toMatch(/^[a-f0-9]{64}$/);
      await page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');

      // Release A's delayed 400 STALE_INVENTORY and wait for completion
      releaseStaleAExport();
      await settledStaleAExport;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      // B's preview, checkboxes, 2 من 3, zero alerts, enabled export survive
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).not.toBeChecked();
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[1]!.id}`)).toBeChecked();
      await expect(page.getByTestId('archive-stale-inventory-alert')).toHaveCount(0);
      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      releaseStaleAExport();
      await page.unroute('**/api/exports').catch(() => {});
    }

    // Submit B and verify payload & extracted ZIP (exact 2 B docs, PARTIAL_SELECTION)
    const exportBReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/exports') && req.method() === 'POST'
    );
    const exportBResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
    );
    await page.getByTestId('export-request-ZIP').click();
    const exportBPayload = (await exportBReqPromise).postDataJSON() as {
      matterId?: string;
      expectedInventoryHash?: string;
      excludedDocumentIds?: string[];
    };
    expect(exportBPayload.matterId).toBe(matterBId);
    expect(exportBPayload.expectedInventoryHash).toBe(hashB);
    expect(exportBPayload.excludedDocumentIds).toEqual([docsB[0]!.id]);
    const exportBRes = await exportBResPromise;
    expect(exportBRes.status()).toBe(202);
    const jobBId = ((await exportBRes.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(jobBId);

    const zipBBytes = await readDownloadBytes(page, await pollExportReady(page, jobBId));
    verifyExtractedArchiveZip({
      zipBytes: zipBBytes,
      expectedDocs: docsB.slice(1),
      expectedMatterId: matterBId,
      expectedCoverage: {
        coverageStatus: 'PARTIAL_SELECTION',
        isCompleteArchive: false,
        includedDocumentCount: 2,
        totalReadyDocumentCount: 3,
        omittedReadyDocumentCount: 1,
      },
    });

    // 2. Delayed 202 success (A -> B): A's job appears in export-jobs-section while B's preview/selection/alerts/controls are untouched
    await page.getByTestId('filter-matter-id').selectOption(matterAId);
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 2');

    let release202A!: () => void;
    const gate202A = new Promise<void>((r) => {
      release202A = r;
    });
    let resolve202A!: (entry: { settled: Promise<'finished' | 'failed'>; jobId: string }) => void;
    const intercepted202A = new Promise<{ settled: Promise<'finished' | 'failed'>; jobId: string }>((r) => {
      resolve202A = r;
    });
    let hold202A = true;
    await page.route('**/api/exports', async (route) => {
      if (route.request().method() === 'POST' && hold202A) {
        const body = route.request().postDataJSON() as { matterId?: string };
        if (body.matterId === matterAId) {
          hold202A = false;
          const settled = trackRequestSettled(page, route.request());
          const response = await route.fetch();
          expect(response.status()).toBe(202);
          const json = (await response.json()) as { job: { id: string } };
          createdExportJobIds.push(json.job.id);
          resolve202A({ settled, jobId: json.job.id });
          await gate202A;
          await route.fulfill({ response }).catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });

    try {
      await page.getByTestId('export-request-ZIP').click();
      const { settled: settled202A, jobId: delayedJobAId } = await intercepted202A;

      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      await page.getByTestId('preview-report-button').click();
      await page.getByTestId(`archive-doc-checkbox-${docsB[1]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');

      release202A();
      await settled202A;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      await expect(page.getByTestId('export-jobs-section')).toBeVisible();
      await expect(page.getByTestId(`export-job-card-${delayedJobAId}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[1]!.id}`)).not.toBeChecked();
      await expect(page.getByTestId('archive-stale-inventory-alert')).toHaveCount(0);
      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      release202A();
      await page.unroute('**/api/exports').catch(() => {});
    }

    // 3. Delayed 500 failure & A -> B -> A & same-matter explicit re-preview & selection-change during export
    let release500A!: () => void;
    const gate500A = new Promise<void>((r) => {
      release500A = r;
    });
    let resolve500A!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
    const intercepted500A = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
      resolve500A = r;
    });
    let hold500 = true;
    await page.route('**/api/exports', async (route) => {
      if (route.request().method() === 'POST' && hold500) {
        hold500 = false;
        const settled = trackRequestSettled(page, route.request());
        resolve500A({ settled });
        await gate500A;
        await route
          .fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'خطأ خادم متأخر' }) })
          .catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });
    try {
      // Trigger delayed 500 on Matter B, then A -> B -> A, re-preview, and change selection
      await page.getByTestId('export-request-ZIP').click();
      const { settled: settled500 } = await intercepted500A;

      await page.getByTestId('filter-matter-id').selectOption(matterAId);
      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('3 من 3');
      await page.getByTestId(`archive-doc-checkbox-${docsB[2]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');

      release500A();
      await settled500;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[2]!.id}`)).not.toBeChecked();
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      release500A();
      await page.unroute('**/api/exports').catch(() => {});
    }

    // 4. Control test: current-session 400 STALE_INVENTORY (without switching/re-previewing/changing selection)
    // DOES trigger R13 archive-stale-inventory-alert and disables export-request-ZIP until explicit refresh
    await seedReadyDocs({
      matterId: matterBId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'r14-b-new.pdf',
      titlePrefix: 'مستند R14 باء مستجد',
      baseTimeMs: baseTime + 50_000,
    });
    await page.getByTestId('export-request-ZIP').click();
    await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
    await page.getByTestId('archive-refresh-stale-preview-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('4 من 4');
    await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

    // 5. Retry/idempotency check: network failure on export retains the same idempotencyKey on retry without creating duplicate jobs
    const sentIdempotencyKeys: string[] = [];
    let failFirstExportNet = true;
    await page.route('**/api/exports', async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as { idempotencyKey?: string };
        if (body.idempotencyKey) {
          sentIdempotencyKeys.push(body.idempotencyKey);
        }
        if (failFirstExportNet) {
          failFirstExportNet = false;
          await route.abort('failed').catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.getByTestId('export-request-ZIP').click();
      await expect(page.getByTestId('reports-error-banner')).toBeVisible();

      const retryResPromise = page.waitForResponse(
        (r) => r.url().includes('/api/exports') && r.request().method() === 'POST'
      );
      await page.getByTestId('export-request-ZIP').click();
      const retryRes = await retryResPromise;
      expect(retryRes.status()).toBe(202);
      const retryJobId = ((await retryRes.json()) as { job: { id: string } }).job.id;
      createdExportJobIds.push(retryJobId);

      expect(sentIdempotencyKeys).toHaveLength(2);
      expect(sentIdempotencyKeys[0]).toBe(sentIdempotencyKeys[1]);
    } finally {
      await page.unroute('**/api/exports').catch(() => {});
    }
  });

  test('Reports ZIP Oversized (>200 MiB) Multi-Batch Recovery & Extracted Hash Integrity (P2-04, R02 & R10)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);

    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R02ZIP-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية أرشيف 216 ميجابايت',
        titleNormalized: 'قضيه ارشيف 216 ميجابايت',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const baseDocTime = Date.now() - 200_000;
    const largeDocs = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 9,
      originalFilename: 'big.pdf',
      titlePrefix: 'مستند كبير',
      sizeBytes: 24 * 1024 * 1024,
      baseTimeMs: baseDocTime,
    });
    const smallDocs = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 42,
      originalFilename: 'small.pdf',
      titlePrefix: 'مستند صغير',
      baseTimeMs: baseDocTime + 20_000,
    });
    const all51Docs = [...largeDocs, ...smallDocs];

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
    await page.getByTestId('filter-matter-id').selectOption(matterId);
    await page.getByTestId('preview-report-button').click();

    await expect(page.getByTestId('archive-size-limit-alert')).toBeVisible();
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-zip-blocked-1440.png'), fullPage: true });

    // Clear all -> empty selection alert + disabled export button
    await page.getByTestId('archive-deselect-all-button').click();
    await expect(page.getByTestId('archive-empty-selection-alert')).toBeVisible();
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

    // Cross-page selection check (doc #1 on page 1 + smallDoc #42 on page 2)
    await page.getByTestId(`archive-doc-checkbox-${largeDocs[0]!.id}`).check();
    await page.getByTestId('archive-docs-next-page').click();
    await page.getByTestId(`archive-doc-checkbox-${smallDocs[41]!.id}`).check();
    await page.getByTestId('archive-docs-prev-page').click();
    await expect(page.getByTestId(`archive-doc-checkbox-${largeDocs[0]!.id}`)).toBeChecked();
    await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 51');

    // Batch 1: first 5 large docs
    await page.getByTestId('archive-deselect-all-button').click();
    for (const d of largeDocs.slice(0, 5)) {
      await page.getByTestId(`archive-doc-checkbox-${d.id}`).check();
    }
    const post1 = page.waitForResponse((r) => r.url().includes('/api/exports') && r.request().method() === 'POST');
    await page.getByTestId('export-request-ZIP').click();
    const post1Res = await post1;
    expect(post1Res.status()).toBe(202);
    const job1Id = ((await post1Res.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(job1Id);
    const zip1Bytes = await readDownloadBytes(page, await pollExportReady(page, job1Id));

    // Batch 2: remaining 4 large docs
    await page.getByTestId('archive-deselect-all-button').click();
    for (const d of largeDocs.slice(5)) {
      await page.getByTestId(`archive-doc-checkbox-${d.id}`).check();
    }
    const post2 = page.waitForResponse((r) => r.url().includes('/api/exports') && r.request().method() === 'POST');
    await page.getByTestId('export-request-ZIP').click();
    const post2Res = await post2;
    expect(post2Res.status()).toBe(202);
    const job2Id = ((await post2Res.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(job2Id);
    const zip2Bytes = await readDownloadBytes(page, await pollExportReady(page, job2Id));

    verifyMultiBatchArchiveUnions({
      batches: [
        {
          zipBytes: zip1Bytes,
          expectedDocs: largeDocs.slice(0, 5),
          expectedCoverage: {
            coverageStatus: 'PARTIAL_SELECTION',
            isCompleteArchive: false,
            includedDocumentCount: 5,
            totalReadyDocumentCount: 51,
            omittedReadyDocumentCount: 46,
          },
        },
        {
          zipBytes: zip2Bytes,
          expectedDocs: largeDocs.slice(5),
          expectedCoverage: {
            coverageStatus: 'PARTIAL_SELECTION',
            isCompleteArchive: false,
            includedDocumentCount: 4,
            totalReadyDocumentCount: 51,
            omittedReadyDocumentCount: 47,
          },
        },
      ],
      allMatterReadyDocIds: all51Docs.map((d) => d.id),
      omittedDocIds: smallDocs.map((d) => d.id),
    });

    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-zip-recovery-1440.png'), fullPage: true });
  });

  test('Reports Stale Preview Invalidation & Controlled Stale-Response Ordering (R08)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterAId = crypto.randomUUID();
    const matterBId = crypto.randomUUID();
    createdMatterIds.push(matterAId, matterBId);

    await prisma.matter.createMany({
      data: [
        {
          id: matterAId,
          fileCode: `R08A-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية أصلية ألف R08',
          titleNormalized: 'قضيه اصليه الف R08',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          id: matterBId,
          fileCode: `R08B-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية ثانية باء R08',
          titleNormalized: 'قضيه ثانيه باء R08',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });
    const docsA = await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 2,
      originalFilename: 'alpha.pdf',
      titlePrefix: 'مستند ألف',
    });
    const docsB = await seedReadyDocs({
      matterId: matterBId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'beta.pdf',
      titlePrefix: 'مستند باء',
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();

    await page.getByTestId('filter-matter-id').selectOption(matterAId);
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toBeVisible();
    await expect(page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`)).toBeVisible();
    await page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`).uncheck();

    await page.getByTestId('filter-matter-id').selectOption(matterBId);
    await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
    await expect(page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`)).toHaveCount(0);

    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();

    const postB = page.waitForResponse((r) => r.url().includes('/api/exports') && r.request().method() === 'POST');
    await page.getByTestId('export-request-ZIP').click();
    const postBRes = await postB;
    expect(postBRes.status()).toBe(202);
    const jobBId = ((await postBRes.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(jobBId);
    const zipBBytes = await readDownloadBytes(page, await pollExportReady(page, jobBId));
    verifyExtractedArchiveZip({
      zipBytes: zipBBytes,
      expectedDocs: docsB,
      expectedMatterId: matterBId,
      expectedCoverage: {
        coverageStatus: 'COMPLETE',
        isCompleteArchive: true,
        includedDocumentCount: 1,
        totalReadyDocumentCount: 1,
        omittedReadyDocumentCount: 0,
      },
    });

    // Test A (Normal transport cancellation, no fetch hook):
    // Switching to Matter B aborts in-flight Matter A preview; B renders cleanly with no error banner.
    let releaseCancelA!: () => void;
    const cancelAGate = new Promise<void>((r) => {
      releaseCancelA = r;
    });
    let resolveCancelAReq!: (req: import('@playwright/test').Request) => void;
    const cancelAIntercepted = new Promise<import('@playwright/test').Request>((r) => {
      resolveCancelAReq = r;
    });
    const failedPreviewRequests: import('@playwright/test').Request[] = [];
    const onPreviewReqFailed = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/api/reports/preview')) {
        failedPreviewRequests.push(req);
      }
    };
    page.on('requestfailed', onPreviewReqFailed);
    let holdCancelA = true;
    await page.route('**/api/reports/preview', async (route) => {
      const body = route.request().postDataJSON() as { matterId?: string };
      if (holdCancelA && body.matterId === matterAId) {
        holdCancelA = false;
        resolveCancelAReq(route.request());
        await cancelAGate;
        await route.continue().catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.getByTestId('filter-matter-id').selectOption(matterAId);
      await page.getByTestId('preview-report-button').click();
      const cancelAReq = await cancelAIntercepted;

      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      await expect
        .poll(() => failedPreviewRequests.includes(cancelAReq), { timeout: 10_000 })
        .toBe(true);
      expect(cancelAReq.failure()?.errorText ?? '').toMatch(/ERR_ABORTED|NS_BINDING_ABORTED|aborted|cancelled/i);

      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('1 من 1');
      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('preview-report-button')).toBeEnabled();
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      releaseCancelA();
      page.off('requestfailed', onPreviewReqFailed);
      await page.unroute('**/api/reports/preview').catch(() => {});
    }

    // Test B (Out-of-order late delivery):
    // Narrow test-only window.fetch wrapper for /api/reports/preview strips AbortSignal ONLY for this block
    // so late responses genuinely reach the browser and exercise the generation/scope guard.
    await page.evaluate(() => {
      const w = window as unknown as { __origPreviewFetch?: typeof window.fetch };
      if (!w.__origPreviewFetch) {
        w.__origPreviewFetch = window.fetch.bind(window);
      }
      const orig = w.__origPreviewFetch;
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/reports/preview') && init && 'signal' in init) {
          const rest = { ...init };
          delete rest.signal;
          return orig(input, rest);
        }
        return orig(input, init);
      }) as typeof window.fetch;
    });

    let docA3Id = '';
    try {
      // B1: Start A with exact 2 docs -> intercept & route.fetch() BEFORE adding doc #3 -> A -> B -> A (3 docs) ->
      // uncheck doc #1 (2 من 3) -> fulfill stale 2-doc response -> verify 'finished' & 3-doc state + hash3 preserved
      let releaseFirstA!: () => void;
      const firstAGate = new Promise<void>((r) => {
        releaseFirstA = r;
      });
      let resolveFirstAReq!: (entry: {
        req: import('@playwright/test').Request;
        settled: Promise<'finished' | 'failed'>;
        hash2: string;
      }) => void;
      const firstAIntercepted = new Promise<{
        req: import('@playwright/test').Request;
        settled: Promise<'finished' | 'failed'>;
        hash2: string;
      }>((r) => {
        resolveFirstAReq = r;
      });
      let aCalls = 0;
      await page.route('**/api/reports/preview', async (route) => {
        const body = route.request().postDataJSON() as { matterId?: string };
        if (body.matterId === matterAId && aCalls === 0) {
          aCalls++;
          const settled = trackRequestSettled(page, route.request());
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          const json = (await response.json()) as {
            preview?: {
              data?: {
                totalReadyDocumentsCount?: number;
                readyDocuments?: Array<{ documentId: string }>;
                inventorySnapshotHash?: string;
              };
            };
          };
          const data = json.preview?.data;
          expect(data?.totalReadyDocumentsCount).toBe(2);
          expect(data?.readyDocuments?.map((d) => d.documentId)).toEqual(docsA.map((d) => d.id));
          const hash2 = data?.inventorySnapshotHash ?? '';
          expect(hash2).toMatch(/^[a-f0-9]{64}$/);
          resolveFirstAReq({ req: route.request(), settled, hash2 });
          await firstAGate;
          await route.fulfill({ response }).catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });

      try {
        await page.getByTestId('filter-matter-id').selectOption(matterAId);
        await page.getByTestId('preview-report-button').click();
        const { settled: settledFirstA, hash2 } = await firstAIntercepted;

        await page.getByTestId('filter-matter-id').selectOption(matterBId);
        await page.getByTestId('filter-matter-id').selectOption(matterAId);

        const addedA3 = await seedReadyDocs({
          matterId: matterAId,
          ownerId: owner.id,
          storageRoot,
          count: 1,
          originalFilename: 'alpha-3.pdf',
          titlePrefix: 'مستند ألف ثالث',
          baseTimeMs: Date.now() + 5_000,
        });
        docA3Id = addedA3[0]!.id;

        const secondAResPromise = page.waitForResponse(
          (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
        );
        await page.getByTestId('preview-report-button').click();
        const secondARes = await secondAResPromise;
        expect(secondARes.status()).toBe(200);
        const secondAJson = (await secondARes.json()) as {
          preview?: { data?: { inventorySnapshotHash?: string } };
        };
        const hash3 = secondAJson.preview?.data?.inventorySnapshotHash ?? '';
        expect(hash3).toMatch(/^[a-f0-9]{64}$/);
        expect(hash3).not.toBe(hash2);

        await expect(page.getByTestId(`archive-doc-checkbox-${docA3Id}`)).toBeVisible();
        await expect(page.getByTestId('report-preview-panel')).toContainText('3 من 3');
        await page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`).uncheck();
        await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');

        releaseFirstA();
        expect(await settledFirstA).toBe('finished');
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

        await expect(page.getByTestId(`archive-doc-checkbox-${docA3Id}`)).toBeVisible();
        await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 3');
        await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
        await expect(page.getByTestId('preview-report-button')).toBeEnabled();
        await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

        const exportAReqPromise = page.waitForRequest(
          (req) => req.url().includes('/api/exports') && req.method() === 'POST'
        );
        const exportAResPromise = page.waitForResponse(
          (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
        );
        await page.getByTestId('export-request-ZIP').click();
        const exportAPayload = (await exportAReqPromise).postDataJSON() as {
          matterId?: string;
          expectedInventoryHash?: string;
          excludedDocumentIds?: string[];
        };
        expect(exportAPayload.matterId).toBe(matterAId);
        expect(exportAPayload.expectedInventoryHash).toBe(hash3);
        expect(exportAPayload.excludedDocumentIds).toEqual([docsA[0]!.id]);
        const exportARes = await exportAResPromise;
        expect(exportARes.status()).toBe(202);
        createdExportJobIds.push(((await exportARes.json()) as { job: { id: string } }).job.id);
      } finally {
        releaseFirstA();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // B2: Late HTTP 500 error response for A arriving after B preview -> B intact, no error banner
      let releaseFailA!: () => void;
      const failAGate = new Promise<void>((r) => {
        releaseFailA = r;
      });
      let resolveFailAReq!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
      const failAIntercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
        resolveFailAReq = r;
      });
      let failNextA = true;
      await page.route('**/api/reports/preview', async (route) => {
        const body = route.request().postDataJSON() as { matterId?: string };
        if (failNextA && body.matterId === matterAId) {
          failNextA = false;
          const settled = trackRequestSettled(page, route.request());
          resolveFailAReq({ settled });
          await failAGate;
          await route
            .fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'فشل قديم' }) })
            .catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });
      try {
        await page.getByTestId('filter-matter-id').selectOption(matterAId);
        await page.getByTestId('preview-report-button').click();
        const { settled: settledFailA } = await failAIntercepted;

        await page.getByTestId('filter-matter-id').selectOption(matterBId);
        await page.getByTestId('preview-report-button').click();
        await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();

        releaseFailA();
        expect(await settledFailA).toBe('finished');
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

        await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
        await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
        await expect(page.getByTestId('preview-report-button')).toBeEnabled();
        await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
      } finally {
        releaseFailA();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // B3: Late Matter A page-2 response (fetched with route.fetch() before B, fulfilled after B preview) ->
      // B stays intact & export targets B
      await seedReadyDocs({
        matterId: matterAId,
        ownerId: owner.id,
        storageRoot,
        count: 48,
        originalFilename: 'alpha-page.pdf',
        titlePrefix: 'مستند ألف صفحة',
        baseTimeMs: Date.now() + 10_000,
      });
      await page.getByTestId('filter-matter-id').selectOption(matterAId);
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('51 من 51');

      let releasePage2A!: () => void;
      const page2AGate = new Promise<void>((r) => {
        releasePage2A = r;
      });
      let resolvePage2AReq!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
      const page2AIntercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
        resolvePage2AReq = r;
      });
      let holdPage2A = true;
      await page.route('**/api/reports/preview', async (route) => {
        const body = route.request().postDataJSON() as { matterId?: string; documentsPage?: number };
        if (holdPage2A && body.matterId === matterAId && body.documentsPage === 2) {
          holdPage2A = false;
          const settled = trackRequestSettled(page, route.request());
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          resolvePage2AReq({ settled });
          await page2AGate;
          await route.fulfill({ response }).catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });
      try {
        await page.getByTestId('archive-docs-next-page').click();
        const { settled: settledPage2A } = await page2AIntercepted;

        await page.getByTestId('filter-matter-id').selectOption(matterBId);
        await page.getByTestId('preview-report-button').click();
        await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();

        releasePage2A();
        expect(await settledPage2A).toBe('finished');
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

        await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
        await expect(page.getByTestId(`archive-doc-checkbox-${docA3Id}`)).toHaveCount(0);
        await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
        await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

        const exportBReqPromise = page.waitForRequest(
          (req) => req.url().includes('/api/exports') && req.method() === 'POST'
        );
        const exportBResPromise = page.waitForResponse(
          (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
        );
        await page.getByTestId('export-request-ZIP').click();
        const exportBPayload = (await exportBReqPromise).postDataJSON() as { matterId?: string };
        expect(exportBPayload.matterId).toBe(matterBId);
        const exportBRes = await exportBResPromise;
        expect(exportBRes.status()).toBe(202);
        createdExportJobIds.push(((await exportBRes.json()) as { job: { id: string } }).job.id);
      } finally {
        releasePage2A();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }
    } finally {
      await page.unroute('**/api/reports/preview').catch(() => {});
      await page.evaluate(() => {
        const w = window as unknown as { __origPreviewFetch?: typeof window.fetch };
        if (w.__origPreviewFetch) {
          window.fetch = w.__origPreviewFetch;
          delete w.__origPreviewFetch;
        }
      });
    }

    // 4. Non-ZIP HEARING_LIST scope change clears preview + report-type change clears preview + 503 error & retry
    await page.getByTestId('report-type-HEARING_LIST').click();
    await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
    await page.getByTestId('filter-date-from').fill('2027-03-01');
    await page.getByTestId('filter-date-to').fill('2027-03-05');
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toBeVisible();
    await page.getByTestId('filter-date-to').fill('2027-03-06');
    await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);

    await page.route('**/api/reports/preview', (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'الخدمة غير متاحة مؤقتاً' }) })
    );
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('reports-error-banner')).toBeVisible();
    await page.unroute('**/api/reports/preview');
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
    await expect(page.getByTestId('report-preview-panel')).toBeVisible();
  });

  test('Deadlines Sync (R04 & P1-01): non-default DRAFT tab page 2, confirm/edit/date-change/complete/cancel/create, counts, clamping, reload, back/forward, delayed response race & off-page ?review=', async ({ page }) => {
    const prisma = getPrismaClient();
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R04-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية المواعيد R04',
        titleNormalized: 'قضيه المواعيد R04',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Seed DRAFT deadlines so page 2 has exactly 1 item regardless of prior E2E tests + 1 CONFIRMED deadline
    const existingDraft = await prisma.deadline.count({ where: { status: 'DRAFT' } });
    const existingConfirmed = await prisma.deadline.count({ where: { status: 'CONFIRMED' } });
    const draftToSeed = 51 - (existingDraft % 50);
    const totalDraft = existingDraft + draftToSeed;
    const totalConfirmed = existingConfirmed + 1;

    const draftIds: string[] = [];
    await prisma.deadline.createMany({
      data: Array.from({ length: draftToSeed }, (_, i) => {
        const id = crypto.randomUUID();
        draftIds.push(id);
        return {
          id,
          matterId,
          title: `مسودة ميعاد R04 ${String(i + 1).padStart(2, '0')}`,
          dueDate: new Date(Date.now() + (10 + (i % 20)) * 86_400_000),
          status: 'DRAFT' as const,
          source: 'لائحة الاختبار',
          createdById: owner.id,
          updatedById: owner.id,
        };
      }),
    });
    const offPageDraftId = draftIds[0]!;
    const offPageDraftTitle = 'مسودة ميعاد R04 01';
    const confirmedId = crypto.randomUUID();
    await prisma.deadline.create({
      data: {
        id: confirmedId,
        matterId,
        title: 'ميعاد مؤكد R04',
        dueDate: new Date(Date.now() + 35 * 86_400_000),
        status: 'CONFIRMED',
        source: 'قرار المحكمة',
        basisNotes: 'اعتماد المحامي للاختبار',
        confirmedAt: new Date(),
        confirmedById: owner.id,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    await signInWithTotp(page, owner);
    await page.goto('/deadlines', { waitUntil: 'domcontentloaded' });

    // Switch to non-default DRAFT tab and go to page 2
    await page.getByTestId('deadlines-filter-draft').click();
    await expect(page).toHaveURL(/[?&]tab=DRAFT\b/);
    await expect(page.getByTestId('deadlines-filter-draft')).toContainText(String(totalDraft));
    await expect(page.getByTestId('deadlines-filter-confirmed')).toContainText(String(totalConfirmed));
    await expect(page.getByTestId('deadlines-next-page')).toBeVisible();
    await page.getByTestId('deadlines-next-page').click();
    await expect(page).toHaveURL(/[?&]page=2\b/);
    await expect(page.getByTestId('deadlines-draft-section')).toBeVisible();

    // Confirm the sole item on page 2 -> leaves DRAFT, decrements DRAFT, increments CONFIRMED, and clamps page 2 -> page 1
    const page2DeadlineCard = page.locator('[data-testid^="deadline-card-"]').first();
    await expect(page2DeadlineCard).toBeVisible();
    const page2DraftId = (await page2DeadlineCard.getAttribute('data-testid'))!.replace('deadline-card-', '');
    await page.getByTestId(`open-deadline-button-${page2DraftId}`).click();
    const page2Dialog = page.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
    await expect(page2Dialog).toBeVisible();
    await page2Dialog.getByTestId('deadline-basis-input').fill('سند اعتماد صفحة 2 E2E');
    await page2Dialog.getByTestId('deadline-review-checkbox').check();
    await page2Dialog.getByTestId('confirm-deadline-button').click();
    await expect(page2Dialog).toHaveCount(0);
    await expect(page.getByTestId(`deadline-card-${page2DraftId}`)).toHaveCount(0);
    await expect(page.getByTestId('deadlines-filter-draft')).toContainText(String(totalDraft - 1));
    await expect(page.getByTestId('deadlines-filter-confirmed')).toContainText(String(totalConfirmed + 1));
    await expect(page).not.toHaveURL(/[?&]page=2\b/);

    // Edit draft + reload persistence
    await page.getByTestId(`open-deadline-button-${offPageDraftId}`).click();
    const editDraftDialog = page.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
    const editedDraftTitle = `${offPageDraftTitle} معدلة`;
    await editDraftDialog.getByTestId('deadline-title-input').fill(editedDraftTitle);
    await editDraftDialog.getByTestId('save-deadline-draft-button').click();
    await expect(editDraftDialog).toHaveCount(0);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId(`deadline-card-${offPageDraftId}`)).toContainText(editedDraftTitle);

    // Delayed response race: delay DRAFT fetch while switching to CONFIRMED (deterministic intercepted + settled barriers)
    let releaseDelayedDraft!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayedDraft = resolve;
    });
    let resolveDraftReq!: (entry: { req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }) => void;
    const draftIntercepted = new Promise<{ req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }>((resolve) => {
      resolveDraftReq = resolve;
    });
    let interceptedOnce = false;
    await page.route('**/api/deadlines?*', async (route) => {
      const url = route.request().url();
      if (!interceptedOnce && url.includes('DRAFT')) {
        interceptedOnce = true;
        const settled = trackRequestSettled(page, route.request());
        resolveDraftReq({ req: route.request(), settled });
        await delayedGate;
        await route.continue().catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.getByTestId('deadlines-filter-draft').click();
      const { settled: settledDraft } = await draftIntercepted;
      await page.getByTestId('deadlines-filter-confirmed').click();
      await expect(page).toHaveURL(/[?&]tab=CONFIRMED\b/);
      await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toBeVisible();

      releaseDelayedDraft();
      await settledDraft;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      // Stale delayed DRAFT response must NOT overwrite active CONFIRMED view
      await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toBeVisible();
      await expect(page.getByTestId('error-container')).toHaveCount(0);
      await expect(page.getByTestId('loading-container')).toHaveCount(0);
      await expect(page.getByTestId('new-deadline-button')).toBeEnabled();
    } finally {
      releaseDelayedDraft();
      await page.unroute('**/api/deadlines?*').catch(() => {});
    }

    // Reload & back/forward with explicit URL/tab/list assertions
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/[?&]tab=CONFIRMED\b/);
    await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/[?&]tab=DRAFT\b/);
    await expect(page.getByTestId('deadlines-draft-section')).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(/[?&]tab=CONFIRMED\b/);
    await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toBeVisible();

    // Date-change with reason on CONFIRMED into overdue -> returns to DRAFT, then cancel draft with reason
    const todayCairo = getCairoTodayDateString();
    await page.getByTestId(`change-deadline-date-button-${page2DraftId}`).click();
    await page.getByTestId('deadline-date-input').fill(addCairoDays(todayCairo, -2));
    await page.getByTestId('deadline-date-change-reason-input').fill('تعديل تاريخ للاختبار');
    await page.getByTestId('save-deadline-date-change-button').click();
    await expect(page.getByTestId(`deadline-card-${page2DraftId}`)).toHaveCount(0);

    await page.getByTestId('deadlines-filter-draft').click();
    await page.getByTestId(`cancel-deadline-button-${page2DraftId}`).click();
    await page.getByTestId('deadline-cancel-reason-input').fill('إلغاء ميعاد غير لازم');
    await page.getByTestId('confirm-cancel-deadline-button').click();
    await expect(page.getByTestId(`deadline-card-${page2DraftId}`)).toHaveCount(0);

    // Complete a confirmed deadline and verify counts update
    await page.getByTestId('deadlines-filter-confirmed').click();
    await page.getByTestId(`complete-deadline-button-${confirmedId}`).click();
    await page.getByTestId('deadline-completion-notes-input').fill('تم الإجراء القانوني في الموعد');
    await page.getByTestId('deadline-completion-submit-button').click();
    await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toHaveCount(0);

    // Create + confirm on /deadlines with required basisNotes and Cairo-relative future date
    const futureDateStr = addCairoDays(todayCairo, 30);
    await page.getByTestId('new-deadline-button').click();
    await page.getByTestId('deadline-title-input').fill('ميعاد E2E منشأ حديثاً');
    await page.getByTestId('deadline-matter-select').selectOption(matterId);
    await page.getByTestId('deadline-date-input').fill(futureDateStr);
    await page.getByTestId('deadline-source-input').fill('توجيه المحامي');
    await page.getByTestId('deadline-basis-input').fill('سند احتساب الميعاد E2E');
    await page.getByTestId('deadline-review-checkbox').check();
    await page.getByTestId('confirm-deadline-button').click();
    await expect(page.getByText('ميعاد E2E منشأ حديثاً')).toBeVisible();

    // Off-page ?review= lookup opens review modal for remaining DRAFT deadline
    await page.goto(`/deadlines?review=${offPageDraftId}`, { waitUntil: 'domcontentloaded' });
    const reviewDialog = page.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
    await expect(reviewDialog).toBeVisible();
    await expect(reviewDialog.getByTestId('deadline-title-input')).toHaveValue(editedDraftTitle);
  });

  test('Tasks Sync (R05 & P2-05): >200 DONE + multi-page ACTIVE/OVERDUE/UNDATED, page 2 complete/reopen/edit/cancel/create, last-item clamp, empty filter, reload, back/forward & delayed response race', async ({ page }) => {
    const prisma = getPrismaClient();
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R05-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية المهام R05',
        titleNormalized: 'قضيه المهام R05',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Query existing counts BEFORE seeding so reopening 1 DONE task gives ACTIVE page 2 exactly 1 item regardless of prior E2E tests
    const existingOpen = await prisma.task.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } });
    const existingDone = await prisma.task.count({ where: { status: 'DONE' } });
    const activeToSeed = 50 - (existingOpen % 50);
    const totalOpen = existingOpen + activeToSeed;
    const totalDone = existingDone + 205;

    await prisma.task.createMany({
      data: Array.from({ length: 205 }, (_, i) => ({
        id: crypto.randomUUID(),
        matterId,
        title: `مهمة منجزة R05 ${String(i + 1).padStart(3, '0')}`,
        status: 'DONE' as const,
        priority: 'NORMAL' as const,
        dueDate: new Date(Date.now() + (30 + i) * 86_400_000),
        completedAt: new Date('2025-08-01T10:00:00.000Z'),
        completedById: owner.id,
        createdById: owner.id,
        updatedById: owner.id,
        version: 2,
      })),
    });

    const activeIds: string[] = [];
    await prisma.task.createMany({
      data: Array.from({ length: activeToSeed }, (_, i) => {
        const id = crypto.randomUUID();
        activeIds.push(id);
        return {
          id,
          matterId,
          title: `مهمة نشطة R05 ${String(i + 1).padStart(2, '0')}`,
          status: 'OPEN' as const,
          priority: 'NORMAL' as const,
          dueDate: new Date(Date.now() + (10 + (i % 20)) * 86_400_000),
          createdById: owner.id,
          updatedById: owner.id,
        };
      }),
    });

    await signInWithTotp(page, owner);
    await page.goto('/tasks', { waitUntil: 'domcontentloaded' });

    // DONE tab (>200) -> page 2 -> reopen first card on page 2 -> stays on filter=DONE & page=2
    await page.getByTestId('tasks-filter-done').click();
    await expect(page).toHaveURL(/[?&]filter=DONE\b/);
    await expect(page.getByTestId('tasks-filter-done')).toContainText(String(totalDone));
    await expect(page.getByTestId('tasks-filter-active')).toContainText(String(totalOpen));
    await expect(page.getByTestId('tasks-list')).toBeVisible();
    await page.getByTestId('tasks-next-page').click();
    await expect(page).toHaveURL(/[?&]filter=DONE\b/);
    await expect(page).toHaveURL(/[?&]page=2\b/);
    const donePage2Card = page.locator('[data-testid^="task-card-"]').first();
    await expect(donePage2Card).toBeVisible();
    const reopenedTaskId = (await donePage2Card.getAttribute('data-testid'))!.replace('task-card-', '');
    await page.getByTestId(`reopen-task-button-${reopenedTaskId}`).click();
    await expect(page.getByTestId(`task-card-${reopenedTaskId}`)).toHaveCount(0);
    await expect(page.getByTestId('tasks-filter-done')).toContainText(String(totalDone - 1));
    await expect(page.getByTestId('tasks-filter-active')).toContainText(String(totalOpen + 1));
    await expect(page).toHaveURL(/[?&]filter=DONE\b/);
    await expect(page).toHaveURL(/[?&]page=2\b/);

    // ACTIVE tab -> page 2 -> complete the sole item -> clamps back to page 1
    await page.getByTestId('tasks-filter-active').click();
    await expect(page).toHaveURL(/[?&]filter=ACTIVE\b/);
    await expect(page.getByTestId('tasks-next-page')).toBeVisible();
    await page.getByTestId('tasks-next-page').click();
    await expect(page).toHaveURL(/[?&]page=2\b/);
    const page2Card = page.locator('[data-testid^="task-card-"]').first();
    await expect(page2Card).toBeVisible();
    const page2TaskId = (await page2Card.getAttribute('data-testid'))!.replace('task-card-', '');
    await page.getByTestId(`complete-task-button-${page2TaskId}`).click();
    await expect(page.getByTestId(`task-card-${page2TaskId}`)).toHaveCount(0);
    await expect(page.getByTestId('tasks-filter-active')).toContainText(String(totalOpen));
    await expect(page).not.toHaveURL(/[?&]page=2\b/);

    // Edit task (title/priority/dueDate) + reload persistence
    const editTargetId = activeIds[0]!;
    await page.getByTestId(`edit-task-button-${editTargetId}`).click();
    await page.getByTestId('task-title-input').fill('مهمة محدثة R10');
    await page.getByTestId('task-priority-select').selectOption('HIGH');
    await page.getByTestId('task-due-date-input').fill(addCairoDays(getCairoTodayDateString(), 5));
    await page.getByTestId('task-submit-button').click();
    await expect(page.getByTestId(`task-card-${editTargetId}`)).toContainText('مهمة محدثة R10');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId(`task-card-${editTargetId}`)).toContainText('مهمة محدثة R10');

    // Empty filter state (OVERDUE when none overdue) & UNDATED
    await page.getByTestId('tasks-filter-overdue').click();
    await expect(page).toHaveURL(/[?&]filter=OVERDUE\b/);
    await expect(page.getByTestId('empty-state-container')).toBeVisible();
    await expect(page.getByTestId('tasks-list')).toHaveCount(0);
    await page.getByTestId('tasks-filter-undated').click();
    await expect(page).toHaveURL(/[?&]filter=UNDATED\b/);

    // Delayed response race on /tasks with specific fixture ID check (deterministic intercepted + settled barriers)
    let releaseDelayedTasks!: () => void;
    const delayedTaskGate = new Promise<void>((resolve) => {
      releaseDelayedTasks = resolve;
    });
    let resolveTasksReq!: (entry: { req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }) => void;
    const tasksIntercepted = new Promise<{ req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }>((resolve) => {
      resolveTasksReq = resolve;
    });
    let delayedOnce = false;
    await page.route('**/api/tasks?*', async (route) => {
      if (!delayedOnce && route.request().url().includes('DONE')) {
        delayedOnce = true;
        const settled = trackRequestSettled(page, route.request());
        resolveTasksReq({ req: route.request(), settled });
        await delayedTaskGate;
        await route.continue().catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.getByTestId('tasks-filter-done').click();
      const { settled: settledTasks } = await tasksIntercepted;
      await page.getByTestId('tasks-filter-active').click();
      await expect(page).toHaveURL(/[?&]filter=ACTIVE\b/);
      await expect(page.getByTestId(`task-card-${editTargetId}`)).toBeVisible();

      releaseDelayedTasks();
      await settledTasks;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      await expect(page.getByTestId(`task-card-${editTargetId}`)).toBeVisible();
      await expect(page.getByTestId('error-container')).toHaveCount(0);
      await expect(page.getByTestId('loading-container')).toHaveCount(0);
      await expect(page.getByTestId('new-task-button')).toBeEnabled();
    } finally {
      releaseDelayedTasks();
      await page.unroute('**/api/tasks?*').catch(() => {});
    }

    // Cancel task with reason
    await page.getByTestId(`cancel-task-button-${editTargetId}`).click();
    await page.locator('#cancel-task-reason').fill('إلغاء مهمة اختبارية');
    await page.getByRole('button', { name: 'تأكيد إلغاء المهمة' }).click();
    await expect(page.getByTestId(`task-card-${editTargetId}`)).toHaveCount(0);

    // Create task + reload + back/forward with explicit URL/filter/list assertions
    await page.getByTestId('new-task-button').click();
    await page.getByTestId('task-title-input').fill('مهمة E2E جديدة R05');
    await page.getByTestId('task-due-date-input').fill('2020-01-01');
    await page.getByTestId('task-matter-select').selectOption(matterId);
    await page.getByTestId('task-submit-button').click();
    await expect(page.getByText('مهمة E2E جديدة R05')).toBeVisible();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/[?&]filter=ACTIVE\b/);
    await expect(page.getByTestId('tasks-view')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/[?&]filter=DONE\b/);
    await expect(page.getByTestId('tasks-list')).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(/[?&]filter=ACTIVE\b/);
    await expect(page.getByTestId('tasks-list')).toBeVisible();
  });

  test('Arabic RTL, Responsive, Keyboard, Focus Restoration, 200% Zoom & Error/Retry (@responsive @a11y)', async ({ page }) => {
    await signInWithTotp(page, owner);
    await page.goto('/tasks', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('tasks-view')).toBeVisible();

    // RTL & zero horizontal overflow at current viewport (1440 / 768 / 390)
    const dir = await page.locator('html').getAttribute('dir');
    expect(dir).toBe('rtl');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(2);

    // 200% text scaling overflow check
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const zoomOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(zoomOverflow).toBeLessThanOrEqual(2);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    // Touch target >= 44px
    const newTaskBtn = page.getByTestId('new-task-button');
    await expectTouchTarget(newTaskBtn);

    // Keyboard open + visible focus + Escape focus restoration
    await newTaskBtn.focus();
    await expectVisibleFocus(page, newTaskBtn);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('task-title-input')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('task-title-input')).toHaveCount(0);
    await expect(newTaskBtn).toBeFocused();

    // Simulated 503 error state & retry recovery
    await page.route('**/api/tasks?*', (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'تعذر الاتصال مؤقتاً' }) })
    );
    await page.getByTestId('tasks-refresh-button').click();
    await expect(page.getByTestId('error-container')).toBeVisible();
    await page.unroute('**/api/tasks?*');
    await page.getByTestId('error-retry-button').click();
    await expect(page.getByTestId('error-container')).toHaveCount(0);
    await expect(page.getByTestId('tasks-view')).toBeVisible();

    // 2. /reports RTL, 100% & 200% text scaling, R15 row layout/touch/wrap/bdi/download/checkbox, R07/R12 & 503 retry
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `A11Y-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية التوافق والوصول R15',
        titleNormalized: 'قضيه التوافق والوصول R15',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const baseTime = Date.now() - 300_000;
    const docs50 = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 50,
      originalFilename: 'defense-memo-2026-مذكرة-دفاع-نهائية-v2.pdf',
      titlePrefix: 'مذكرة دفاع ختامية — تعويض مدني',
      baseTimeMs: baseTime,
    });
    const page2Docs = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'lease-contract-051-عقد-إيجار.pdf',
      titlePrefix: 'عقد إيجار',
      baseTimeMs: baseTime + 100_000,
    });
    const page2Doc = page2Docs[0]!;
    await prisma.document.update({
      where: { id: page2Doc.id },
      data: { title: 'عقد إيجار 051', titleNormalized: 'عقد إيجار 051' },
    });
    const expectedPage2Bytes = Buffer.from(`%PDF-1.4 عقد إيجار-001-${page2Doc.id}`, 'utf-8');

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('reports-workspace')).toBeVisible();
    expect(await page.locator('html').getAttribute('dir')).toBe('rtl');

    const vp = page.viewportSize()?.width ?? 1440;
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

    const verifyArchiveRowLayout = async (docId: string, expectShortTitle: boolean) => {
      const row = page.getByTestId(`archive-doc-row-${docId}`);
      const title = page.getByTestId(`archive-doc-title-${docId}`);
      const meta = page.getByTestId(`archive-doc-meta-${docId}`);
      const downloadLink = page.getByTestId(`archive-doc-download-${docId}`);
      const label = row.locator('label');

      await expect(row).toBeVisible();
      await expect(title).toBeVisible();
      await expect(meta).toBeVisible();
      await expect(downloadLink).toBeVisible();
      await expect(meta.locator('bdi[dir="ltr"]')).toBeVisible();

      await expectTouchTarget(label);
      await expectTouchTarget(downloadLink);

      const metrics = await row.evaluate(
        (rowEl, args: { docId: string; expectShortTitle: boolean }) => {
          const titleEl = rowEl.querySelector(`[data-testid="archive-doc-title-${args.docId}"]`) as HTMLElement | null;
          const metaEl = rowEl.querySelector(`[data-testid="archive-doc-meta-${args.docId}"]`) as HTMLElement | null;
          const dlEl = rowEl.querySelector(`[data-testid="archive-doc-download-${args.docId}"]`) as HTMLElement | null;
          const labelEl = rowEl.querySelector('label') as HTMLElement | null;
          if (!titleEl || !metaEl || !dlEl || !labelEl) {
            throw new Error(`Missing row elements for ${args.docId}`);
          }
          const rowRect = rowEl.getBoundingClientRect();
          const titleRect = titleEl.getBoundingClientRect();
          const metaRect = metaEl.getBoundingClientRect();
          const dlRect = dlEl.getBoundingClientRect();
          const labelRect = labelEl.getBoundingClientRect();
          const titleStyle = getComputedStyle(titleEl);
          const fontSize = parseFloat(titleStyle.fontSize) || 14;
          const lineHeight = parseFloat(titleStyle.lineHeight) || fontSize * 1.4;

          const rectsOverlap = (a: DOMRect, b: DOMRect) =>
            !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1);

          return {
            rowWidth: rowRect.width,
            titleWidth: titleRect.width,
            titleHeight: titleRect.height,
            lineHeight,
            labelOverlapsDownload: rectsOverlap(labelRect, dlRect),
            titleOverlapsDownload: rectsOverlap(titleRect, dlRect),
            metaOverlapsDownload: rectsOverlap(metaRect, dlRect),
            rowOverflow: rowEl.scrollWidth - rowEl.clientWidth,
            titleOverflow: titleEl.scrollWidth - titleEl.clientWidth,
            metaOverflow: metaEl.scrollWidth - metaEl.clientWidth,
            dlOverflow: dlEl.scrollWidth - dlEl.clientWidth,
            docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        },
        { docId, expectShortTitle }
      );

      expect(metrics.titleWidth).toBeGreaterThanOrEqual(150);
      expect(metrics.titleWidth).toBeGreaterThanOrEqual(metrics.rowWidth * 0.45);
      if (expectShortTitle) {
        expect(metrics.titleHeight).toBeLessThanOrEqual(metrics.lineHeight * 4);
      }
      expect(metrics.labelOverlapsDownload).toBe(false);
      expect(metrics.titleOverlapsDownload).toBe(false);
      expect(metrics.metaOverlapsDownload).toBe(false);
      expect(metrics.rowOverflow).toBeLessThanOrEqual(2);
      expect(metrics.titleOverflow).toBeLessThanOrEqual(2);
      expect(metrics.metaOverflow).toBeLessThanOrEqual(2);
      expect(metrics.dlOverflow).toBeLessThanOrEqual(2);
      expect(metrics.docOverflow).toBeLessThanOrEqual(2);
    };

    try {
      await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
      await page.getByTestId('filter-matter-id').selectOption(matterId);

      const previewBtn = page.getByTestId('preview-report-button');
      await expectTouchTarget(previewBtn);
      await previewBtn.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expectVisibleFocus(page, previewBtn);
      await previewBtn.click();

      await expect(page.getByTestId(`archive-doc-row-${docs50[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('51 من 51');

      // Measure & capture at 100% zoom on page 1 and page 2
      await verifyArchiveRowLayout(docs50[0]!.id, false);
      await page.getByTestId(`archive-doc-row-${docs50[0]!.id}`).screenshot({
        path: path.join(EVIDENCE_DIR, `reports-row-100pct-${vp}.png`),
      });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `reports-archive-100pct-${vp}.png`),
        fullPage: false,
      });

      const nextPageBtn = page.getByTestId('archive-docs-next-page');
      await expectTouchTarget(nextPageBtn);
      await nextPageBtn.click();
      await expect(page.getByTestId(`archive-doc-row-${page2Doc.id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 2 من 2');
      await verifyArchiveRowLayout(page2Doc.id, true);

      // Actual checkbox uncheck/recheck + actual individual download returning HTTP 200 with exact seeded bytes
      const page2Checkbox = page.getByTestId(`archive-doc-checkbox-${page2Doc.id}`);
      await page2Checkbox.uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('50 من 51');
      await page2Checkbox.check();
      await expect(page.getByTestId('report-preview-panel')).toContainText('51 من 51');

      const dlResponsePromise = page.waitForResponse(
        (r) => r.url().includes(`/api/documents/${page2Doc.id}/content`) && r.request().method() === 'GET'
      );
      const [downloadedBytes, dlResponse] = await Promise.all([
        readDownloadBytes(page, page.getByTestId(`archive-doc-download-${page2Doc.id}`)),
        dlResponsePromise,
      ]);
      expect(dlResponse.status()).toBe(200);
      expect(downloadedBytes.equals(expectedPage2Bytes)).toBe(true);

      // Apply 200% zoom after navigation and re-verify page 2 + page 1
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      const rootFontSize = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      );
      expect(rootFontSize).toBeGreaterThanOrEqual(30);

      await expect(page.getByTestId(`archive-doc-row-${page2Doc.id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 2 من 2');
      await verifyArchiveRowLayout(page2Doc.id, true);
      await page.getByTestId(`archive-doc-row-${page2Doc.id}`).screenshot({
        path: path.join(EVIDENCE_DIR, `reports-row-200pct-${vp}.png`),
      });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `reports-archive-200pct-${vp}.png`),
        fullPage: false,
      });

      // Toggle doc #51 -> 50 من 51, add doc #52 in DB -> click prev page -> stale alert + disabled export -> refresh -> 52 من 52
      await page2Checkbox.uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('50 من 51');
      await seedReadyDocs({
        matterId,
        ownerId: owner.id,
        storageRoot,
        count: 1,
        originalFilename: 'a11y-doc-52.pdf',
        titlePrefix: 'مستند وصول 52',
        baseTimeMs: baseTime + 110_000,
      });
      await page.getByTestId('archive-docs-prev-page').click();
      await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `reports-stale-recovery-200pct-${vp}.png`),
        fullPage: false,
      });

      await page.getByTestId('archive-refresh-stale-preview-button').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('52 من 52');
      await verifyArchiveRowLayout(docs50[0]!.id, false);

      // 503 error & retry on /reports
      await page.route('**/api/reports/preview', (route) =>
        route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'الخدمة غير متاحة مؤقتاً' }),
        })
      );
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('reports-error-banner')).toBeVisible();
      await page.unroute('**/api/reports/preview');
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('report-preview-panel')).toBeVisible();
    } finally {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
    }

    // No sensitive values in browser storage
    const storageSnap = await snapshotStorage(page);
    expectNoSensitiveValues(storageSnap, [
      { label: 'owner-password', value: owner.password },
      { label: 'owner-totp', value: owner.totpSecret },
    ]);
  });

  test('Reports ZIP R18a: Same-report re-click & keyboard activation during stale/pending/interrupted recovery preserve block & recover 99-of-101 ZIP (R18)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterAId = crypto.randomUUID();
    const matterBId = crypto.randomUUID();
    createdMatterIds.push(matterAId, matterBId);

    await prisma.matter.createMany({
      data: [
        {
          id: matterAId,
          fileCode: `R18A-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية استرداد الأرشيف R18 ألف',
          titleNormalized: 'قضيه استرداد الارشيف R18 الف',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          id: matterBId,
          fileCode: `R18B-${crypto.randomUUID().slice(0, 6)}`,
          title: 'قضية استرداد الأرشيف R18 باء',
          titleNormalized: 'قضيه استرداد الارشيف R18 باء',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });

    const baseTime = Date.now() - 300_000;
    const docsA = await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 100,
      originalFilename: 'r18a-doc.pdf',
      titlePrefix: 'مستند R18A',
      baseTimeMs: baseTime,
    });
    const docsB = await seedReadyDocs({
      matterId: matterBId,
      ownerId: owner.id,
      storageRoot,
      count: 2,
      originalFilename: 'r18b-doc.pdf',
      titlePrefix: 'مستند R18B',
      baseTimeMs: baseTime,
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    const zipTypeBtn = page.getByTestId('report-type-MATTER_ARCHIVE_ZIP');
    await zipTypeBtn.click();
    await page.getByTestId('filter-matter-id').selectOption(matterAId);

    const preview1ResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
    );
    await page.getByTestId('preview-report-button').click();
    const preview1Json = (await (await preview1ResPromise).json()) as {
      preview?: { data?: { inventorySnapshotHash?: string } };
    };
    const h1 = preview1Json.preview?.data?.inventorySnapshotHash;
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 100');

    await page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 100');

    const added101 = await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 1,
      originalFilename: 'r18a-doc-101.pdf',
      titlePrefix: 'مستند R18A مستجد',
      baseTimeMs: baseTime + 200_000,
    });

    await page.getByTestId('archive-docs-next-page').click();
    await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
    await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

    const exportPostRequests: import('@playwright/test').Request[] = [];
    const onExportReq = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/api/exports') && req.method() === 'POST') {
        exportPostRequests.push(req);
      }
    };
    page.on('request', onExportReq);
    const baselineJobCount = await prisma.exportJob.count({ where: { requestedById: owner.id } });
    const baselineDownloadLinkCount = await page.locator('[data-testid^="export-download-link-"]').count();

    try {
      // 1. Pending recovery + same-report pointer & keyboard re-activation + 503
      let previewCount = 0;
      let releaseRecovery503!: () => void;
      const recovery503Gate = new Promise<void>((r) => {
        releaseRecovery503 = r;
      });
      let resolveRecovery503Req!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
      const recovery503Intercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
        resolveRecovery503Req = r;
      });
      await page.route('**/api/reports/preview', async (route) => {
        previewCount++;
        const settled = trackRequestSettled(page, route.request());
        resolveRecovery503Req({ settled });
        await recovery503Gate;
        await route
          .fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'تعذر تحديث المعاينة مؤقتاً' }),
          })
          .catch(() => {});
      });

      try {
        await page.getByTestId('archive-refresh-stale-preview-button').click();
        const { settled: settled503 } = await recovery503Intercepted;

        await zipTypeBtn.click();
        await zipTypeBtn.focus();
        await page.keyboard.press('Enter');
        await expect(zipTypeBtn).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByTestId('filter-matter-id')).toHaveValue(matterAId);
        expect(previewCount).toBe(1);
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

        releaseRecovery503();
        await settled503;
        await expect(page.getByTestId('reports-error-banner')).toBeVisible();
      } finally {
        releaseRecovery503();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // 2. Stale recovery after 503 + repeated pointer & keyboard re-activation
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
      await zipTypeBtn.click();
      await zipTypeBtn.click();
      await zipTypeBtn.focus();
      await page.keyboard.press('Enter');
      await zipTypeBtn.focus();
      await page.keyboard.press('Space');

      await expect(zipTypeBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('filter-matter-id')).toHaveValue(matterAId);
      await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
      await expect(page.getByTestId('archive-refresh-stale-preview-button')).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
      expect(exportPostRequests).toHaveLength(0);
      expect(await prisma.exportJob.count({ where: { requestedById: owner.id } })).toBe(baselineJobCount);
      expect(await page.locator('[data-testid^="export-download-link-"]').count()).toBe(baselineDownloadLinkCount);

      // 3. Interrupted pending recovery (abort('failed'))
      let releaseAbort!: () => void;
      const abortGate = new Promise<void>((r) => {
        releaseAbort = r;
      });
      let resolveAbortReq!: (entry: { settled: Promise<'finished' | 'failed'> }) => void;
      const abortIntercepted = new Promise<{ settled: Promise<'finished' | 'failed'> }>((r) => {
        resolveAbortReq = r;
      });
      await page.route('**/api/reports/preview', async (route) => {
        const settled = trackRequestSettled(page, route.request());
        resolveAbortReq({ settled });
        await abortGate;
        await route.abort('failed').catch(() => {});
      });

      try {
        await page.getByTestId('archive-refresh-stale-preview-button').click();
        const { settled: settledAbort } = await abortIntercepted;

        await zipTypeBtn.click();
        await zipTypeBtn.focus();
        await page.keyboard.press('Enter');

        releaseAbort();
        await settledAbort;

        await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
        await expect(page.getByTestId('archive-refresh-stale-preview-button')).toBeVisible();
        await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
        await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
        expect(exportPostRequests).toHaveLength(0);
        expect(await prisma.exportJob.count({ where: { requestedById: owner.id } })).toBe(baselineJobCount);
      } finally {
        releaseAbort();
        await page.unroute('**/api/reports/preview').catch(() => {});
      }

      // 4. Successful recovery & 99-of-101 real worker ZIP
      const recoveryOkPromise = page.waitForResponse(
        (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
      );
      await page.getByTestId('archive-refresh-stale-preview-button').click();
      const recoveryOkRes = await recoveryOkPromise;
      expect(recoveryOkRes.status()).toBe(200);
      const recoveryOkJson = (await recoveryOkRes.json()) as {
        preview?: { data?: { inventorySnapshotHash?: string } };
      };
      const h2 = recoveryOkJson.preview?.data?.inventorySnapshotHash;
      expect(h2).toMatch(/^[a-f0-9]{64}$/);
      expect(h2).not.toBe(h1);
      await expect(page.getByTestId('report-preview-panel')).toContainText('101 من 101');

      await page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('100 من 101');
      await page.getByTestId('archive-docs-next-page').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 2 من 3');
      await page.getByTestId('archive-docs-next-page').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 3 من 3');
      await page.getByTestId(`archive-doc-checkbox-${added101[0]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('99 من 101');

      const exportReqPromise = page.waitForRequest(
        (req) => req.url().includes('/api/exports') && req.method() === 'POST'
      );
      const exportResPromise = page.waitForResponse(
        (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
      );
      await page.getByTestId('export-request-ZIP').click();
      const exportPayload = (await exportReqPromise).postDataJSON() as {
        excludedDocumentIds?: string[];
        expectedInventoryHash?: string;
      };
      expect(exportPayload.expectedInventoryHash).toBe(h2);
      expect(exportPayload.excludedDocumentIds).toEqual(expect.arrayContaining([docsA[0]!.id, added101[0]!.id]));
      expect(exportPayload.excludedDocumentIds).toHaveLength(2);

      const exportRes = await exportResPromise;
      expect(exportRes.status()).toBe(202);
      const jobId = ((await exportRes.json()) as { job: { id: string } }).job.id;
      createdExportJobIds.push(jobId);
      expect(exportPostRequests).toHaveLength(1);
      expect(await prisma.exportJob.count({ where: { requestedById: owner.id } })).toBe(baselineJobCount + 1);

      const zipBytes = await readDownloadBytes(page, await pollExportReady(page, jobId));
      verifyExtractedArchiveZip({
        zipBytes,
        expectedDocs: docsA.slice(1),
        expectedMatterId: matterAId,
        expectedCoverage: {
          coverageStatus: 'PARTIAL_SELECTION',
          isCompleteArchive: false,
          includedDocumentCount: 99,
          totalReadyDocumentCount: 101,
          omittedReadyDocumentCount: 2,
        },
      });

      // 5. Genuine scope change: switch to HEARING_LIST and back + switch to Matter B -> fresh-scope export works
      await page.getByTestId('report-type-HEARING_LIST').click();
      await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);
      await zipTypeBtn.click();
      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      await expect(page.getByTestId('archive-stale-inventory-alert')).toHaveCount(0);
      await expect(page.getByTestId('report-preview-panel')).toHaveCount(0);

      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 2');
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

      const exportBReqPromise = page.waitForRequest(
        (req) => req.url().includes('/api/exports') && req.method() === 'POST'
      );
      const exportBResPromise = page.waitForResponse(
        (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
      );
      await page.getByTestId('export-request-ZIP').click();
      const exportBPayload = (await exportBReqPromise).postDataJSON() as { matterId?: string };
      expect(exportBPayload.matterId).toBe(matterBId);
      const exportBRes = await exportBResPromise;
      expect(exportBRes.status()).toBe(202);
      createdExportJobIds.push(((await exportBRes.json()) as { job: { id: string } }).job.id);
    } finally {
      page.off('request', onExportReq);
    }
  });

  test('Reports ZIP R18b: Same-report re-click preserves REFRESH_REQUIRED on ordinary failed re-preview & healthy cross-page/explicit-subset selections (R18)', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);

    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `R18C-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية التحديد الجزئي R18b',
        titleNormalized: 'قضيه التحديد الجزئي R18b',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const docs = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot,
      count: 55,
      originalFilename: 'r18b-subset-doc.pdf',
      titlePrefix: 'مستند R18b',
      baseTimeMs: Date.now() - 300_000,
    });
    const subsetDbDocs = await prisma.document.findMany({
      where: { id: { in: [docs[1]!.id, docs[2]!.id] } },
      select: { id: true, currentVersionId: true },
    });
    const versionByDocId = new Map(subsetDbDocs.map((d) => [d.id, d.currentVersionId!]));

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    const zipTypeBtn = page.getByTestId('report-type-MATTER_ARCHIVE_ZIP');
    await zipTypeBtn.click();
    await page.getByTestId('filter-matter-id').selectOption(matterId);

    const preview1ResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/reports/preview') && r.request().method() === 'POST'
    );
    await page.getByTestId('preview-report-button').click();
    const preview1Json = (await (await preview1ResPromise).json()) as {
      preview?: { data?: { inventorySnapshotHash?: string } };
    };
    const h1 = preview1Json.preview?.data?.inventorySnapshotHash;
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    await expect(page.getByTestId('report-preview-panel')).toContainText('55 من 55');
    await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 1 من 2');

    // 1. Healthy cross-page exclusions (ALL_MINUS_EXCLUDED)
    await page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('54 من 55');
    await page.getByTestId('archive-docs-next-page').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 2 من 2');
    await page.getByTestId(`archive-doc-checkbox-${docs[54]!.id}`).uncheck();
    await expect(page.getByTestId('report-preview-panel')).toContainText('53 من 55');

    await zipTypeBtn.click();
    await zipTypeBtn.focus();
    await page.keyboard.press('Enter');
    await zipTypeBtn.focus();
    await page.keyboard.press('Space');

    await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 2 من 2');
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[54]!.id}`)).not.toBeChecked();
    await expect(page.getByTestId('report-preview-panel')).toContainText('53 من 55');

    await page.getByTestId('archive-docs-prev-page').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('صفحة 1 من 2');
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`)).not.toBeChecked();

    const exclReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/exports') && req.method() === 'POST'
    );
    const exclResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
    );
    await page.getByTestId('export-request-ZIP').click();
    const exclPayload = (await exclReqPromise).postDataJSON() as {
      expectedInventoryHash?: string;
      excludedDocumentIds?: string[];
    };
    expect(exclPayload.expectedInventoryHash).toBe(h1);
    expect(exclPayload.excludedDocumentIds).toEqual(expect.arrayContaining([docs[0]!.id, docs[54]!.id]));
    expect(exclPayload.excludedDocumentIds).toHaveLength(2);
    const exclRes = await exclResPromise;
    expect(exclRes.status()).toBe(202);
    createdExportJobIds.push(((await exclRes.json()) as { job: { id: string } }).job.id);

    // 2. Healthy explicit manual subset (EXPLICIT_SUBSET)
    await page.getByTestId('archive-deselect-all-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('0 من 55');
    await page.getByTestId(`archive-doc-checkbox-${docs[1]!.id}`).check();
    await page.getByTestId(`archive-doc-checkbox-${docs[2]!.id}`).check();
    await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 55');

    await zipTypeBtn.click();
    await zipTypeBtn.focus();
    await page.keyboard.press('Enter');
    await zipTypeBtn.focus();
    await page.keyboard.press('Space');

    await expect(page.getByTestId(`archive-doc-checkbox-${docs[1]!.id}`)).toBeChecked();
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[2]!.id}`)).toBeChecked();
    await expect(page.getByTestId('report-preview-panel')).toContainText('2 من 55');

    const expectedSelectedIds = [docs[1]!.id, docs[2]!.id].sort();
    const expectedDocVersions = Object.fromEntries(
      expectedSelectedIds.map((id) => [id, versionByDocId.get(id)!])
    );
    const subsetReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/exports') && req.method() === 'POST'
    );
    const subsetResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/exports') && res.request().method() === 'POST'
    );
    await page.getByTestId('export-request-ZIP').click();
    const subsetPayload = (await subsetReqPromise).postDataJSON() as {
      expectedInventoryHash?: string;
      selectedDocumentIds?: string[];
      expectedDocumentVersions?: Record<string, string>;
    };
    expect(subsetPayload.expectedInventoryHash).toBe(h1);
    expect(subsetPayload.selectedDocumentIds).toEqual(expectedSelectedIds);
    expect(subsetPayload.expectedDocumentVersions).toEqual(expectedDocVersions);
    const subsetRes = await subsetResPromise;
    expect(subsetRes.status()).toBe(202);
    createdExportJobIds.push(((await subsetRes.json()) as { job: { id: string } }).job.id);

    // 3. Ordinary failed re-preview (REFRESH_REQUIRED) + same-report re-activation + clean retry
    await page.route('**/api/reports/preview', async (route) => {
      await route
        .fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'تعذر تحديث المعاينة' }),
        })
        .catch(() => {});
    });
    const exportPostRequests: import('@playwright/test').Request[] = [];
    const onExportReq = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/api/exports') && req.method() === 'POST') {
        exportPostRequests.push(req);
      }
    };
    page.on('request', onExportReq);
    const baselineJobCount = await prisma.exportJob.count({ where: { requestedById: owner.id } });

    try {
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('archive-recovery-required-alert')).toBeVisible();
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();

      await zipTypeBtn.click();
      await zipTypeBtn.focus();
      await page.keyboard.press('Enter');
      await zipTypeBtn.focus();
      await page.keyboard.press('Space');

      await expect(page.getByTestId('archive-recovery-required-alert')).toBeVisible();
      await expect(page.getByTestId('archive-retry-preview-button')).toBeVisible();
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
      expect(exportPostRequests).toHaveLength(0);
      expect(await prisma.exportJob.count({ where: { requestedById: owner.id } })).toBe(baselineJobCount);
    } finally {
      page.off('request', onExportReq);
      await page.unroute('**/api/reports/preview').catch(() => {});
    }

    await page.getByTestId('archive-retry-preview-button').click();
    await expect(page.getByTestId('archive-recovery-required-alert')).toHaveCount(0);
    await expect(page.getByTestId('report-preview-panel')).toContainText('55 من 55');
    await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
  });
});