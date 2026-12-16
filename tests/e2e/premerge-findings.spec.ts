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

    // 1. Stale success A released after B finishes -> B intact (with intercepted + settled barriers)
    let releaseStaleA!: () => void;
    const staleAGate = new Promise<void>((r) => {
      releaseStaleA = r;
    });
    let resolveStaleAReq!: (entry: { req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }) => void;
    const staleAIntercepted = new Promise<{ req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }>((r) => {
      resolveStaleAReq = r;
    });
    let holdNextA = true;
    await page.route('**/api/reports/preview', async (route) => {
      const body = route.request().postDataJSON() as { matterId?: string };
      if (holdNextA && body.matterId === matterAId) {
        holdNextA = false;
        const settled = trackRequestSettled(page, route.request());
        resolveStaleAReq({ req: route.request(), settled });
        await staleAGate;
        await route.continue().catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.getByTestId('filter-matter-id').selectOption(matterAId);
      await page.getByTestId('preview-report-button').click();
      const { settled: settledStaleA } = await staleAIntercepted;

      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('1 من 1');

      releaseStaleA();
      await settledStaleA;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId(`archive-doc-checkbox-${docsA[0]!.id}`)).toHaveCount(0);
      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('preview-report-button')).toBeEnabled();
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      releaseStaleA();
      await page.unroute('**/api/reports/preview').catch(() => {});
    }

    // 2. Stale 500 failure A released after B finishes -> B intact, no error banner
    let releaseFailA!: () => void;
    const failAGate = new Promise<void>((r) => {
      releaseFailA = r;
    });
    let resolveFailAReq!: (entry: { req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }) => void;
    const failAIntercepted = new Promise<{ req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }>((r) => {
      resolveFailAReq = r;
    });
    let failNextA = true;
    await page.route('**/api/reports/preview', async (route) => {
      const body = route.request().postDataJSON() as { matterId?: string };
      if (failNextA && body.matterId === matterAId) {
        failNextA = false;
        const settled = trackRequestSettled(page, route.request());
        resolveFailAReq({ req: route.request(), settled });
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
      await settledFailA;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId(`archive-doc-checkbox-${docsB[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId('preview-report-button')).toBeEnabled();
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      releaseFailA();
      await page.unroute('**/api/reports/preview').catch(() => {});
    }

    // 3. A -> B -> A with distinguishable 2-doc vs 3-doc A responses + generation-guard completion
    let releaseFirstA!: () => void;
    const firstAGate = new Promise<void>((r) => {
      releaseFirstA = r;
    });
    let resolveFirstAReq!: (entry: { req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }) => void;
    const firstAIntercepted = new Promise<{ req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }>((r) => {
      resolveFirstAReq = r;
    });
    let aCalls = 0;
    await page.route('**/api/reports/preview', async (route) => {
      const body = route.request().postDataJSON() as { matterId?: string };
      if (body.matterId === matterAId) {
        aCalls++;
        if (aCalls === 1) {
          const settled = trackRequestSettled(page, route.request());
          resolveFirstAReq({ req: route.request(), settled });
          await firstAGate;
          await route.continue().catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
    let docA3Id = '';
    try {
      await page.getByTestId('filter-matter-id').selectOption(matterAId);
      await page.getByTestId('preview-report-button').click();
      const { settled: settledFirstA } = await firstAIntercepted;

      await page.getByTestId('filter-matter-id').selectOption(matterBId);
      await page.getByTestId('filter-matter-id').selectOption(matterAId);

      // Seed 3rd doc on Matter A right before second A preview so 2-doc stale vs 3-doc latest is distinguishable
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

      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId(`archive-doc-checkbox-${docA3Id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('3 من 3');

      releaseFirstA();
      await settledFirstA;
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

      await expect(page.getByTestId(`archive-doc-checkbox-${docA3Id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('3 من 3');
      await expect(page.getByTestId('reports-error-banner')).toHaveCount(0);
      await expect(page.getByTestId('preview-report-button')).toBeEnabled();
      await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();
    } finally {
      releaseFirstA();
      await page.unroute('**/api/reports/preview').catch(() => {});
    }

    // 3b. Delayed Matter A page-2 request while switching to B -> B stays intact & export targets B
    await seedReadyDocs({
      matterId: matterAId,
      ownerId: owner.id,
      storageRoot,
      count: 48,
      originalFilename: 'alpha-page.pdf',
      titlePrefix: 'مستند ألف صفحة',
      baseTimeMs: Date.now() + 10_000,
    });
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toContainText('51 من 51');

    let releasePage2A!: () => void;
    const page2AGate = new Promise<void>((r) => {
      releasePage2A = r;
    });
    let resolvePage2AReq!: (entry: { req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }) => void;
    const page2AIntercepted = new Promise<{ req: import('@playwright/test').Request; settled: Promise<'finished' | 'failed'> }>((r) => {
      resolvePage2AReq = r;
    });
    let holdPage2A = true;
    await page.route('**/api/reports/preview', async (route) => {
      const body = route.request().postDataJSON() as { matterId?: string; documentsPage?: number };
      if (holdPage2A && body.matterId === matterAId && body.documentsPage === 2) {
        holdPage2A = false;
        const settled = trackRequestSettled(page, route.request());
        resolvePage2AReq({ req: route.request(), settled });
        await page2AGate;
        await route.continue().catch(() => {});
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
      await settledPage2A;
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

    // 2. /reports RTL, 200% text scaling, R07/R12 interactions, overflow, <bdi dir="ltr">, focus, touch targets & 503 retry
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);
    const prisma = getPrismaClient();
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `A11Y-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية التوافق والوصول R10',
        titleNormalized: 'قضيه التوافق والوصول R10',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const docs51 = await seedReadyDocs({
      matterId,
      ownerId: owner.id,
      storageRoot: process.env.DOCUMENTS_STORAGE_ROOT!,
      count: 51,
      originalFilename: 'a11y-doc.pdf',
      titlePrefix: 'مستند وصول',
    });

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('reports-workspace')).toBeVisible();
    expect(await page.locator('html').getAttribute('dir')).toBe('rtl');

    const vp = page.viewportSize()?.width ?? 1440;
    try {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      const rootFontSize = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      );
      expect(rootFontSize).toBeGreaterThanOrEqual(30);

      await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
      await page.getByTestId('filter-matter-id').selectOption(matterId);

      const previewBtn = page.getByTestId('preview-report-button');
      await expectTouchTarget(previewBtn);
      await previewBtn.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expectVisibleFocus(page, previewBtn);
      await previewBtn.click();

      await expect(page.getByTestId(`archive-doc-checkbox-${docs51[0]!.id}`)).toBeVisible();
      await expect(page.getByTestId('report-preview-panel')).toContainText('51 من 51');
      await expect(page.locator('bdi[dir="ltr"]').first()).toBeVisible();

      const previewOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(previewOverflow).toBeLessThanOrEqual(2);

      // Toggle doc #1 -> 50 من 51, navigate to page 2 -> 50 من 51 persists
      await page.getByTestId(`archive-doc-checkbox-${docs51[0]!.id}`).uncheck();
      await expect(page.getByTestId('report-preview-panel')).toContainText('50 من 51');
      const nextPageBtn = page.getByTestId('archive-docs-next-page');
      await expectTouchTarget(nextPageBtn);
      await nextPageBtn.click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('50 من 51');
      await page.screenshot({ path: path.join(EVIDENCE_DIR, `reports-archive-200pct-${vp}.png`), fullPage: true });

      // Add doc #52 in DB -> click prev page -> stale alert + disabled export -> refresh -> 52 من 52
      await seedReadyDocs({
        matterId,
        ownerId: owner.id,
        storageRoot: process.env.DOCUMENTS_STORAGE_ROOT!,
        count: 1,
        originalFilename: 'a11y-doc-52.pdf',
        titlePrefix: 'مستند وصول 52',
        baseTimeMs: Date.now() + 10_000,
      });
      await page.getByTestId('archive-docs-prev-page').click();
      await expect(page.getByTestId('archive-stale-inventory-alert')).toBeVisible();
      await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `reports-stale-recovery-200pct-${vp}.png`),
        fullPage: true,
      });

      await page.getByTestId('archive-refresh-stale-preview-button').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('52 من 52');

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
});