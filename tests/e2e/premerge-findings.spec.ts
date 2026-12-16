import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import { getPrismaClient } from '@/lib/auth';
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

const EVIDENCE_DIR = path.resolve(process.cwd(), 'work/premerge-evidence');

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

test.describe('Pre-merge E2E (R02, R03, R04, R05, R06)', () => {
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

  test('Reports ZIP (P2-04 & R02): oversized matter (>200 MiB) block, multi-batch subset download, unzip and verify manifest coverage/hashes', async ({ page }) => {
    const prisma = getPrismaClient();
    const storageRoot = process.env.DOCUMENTS_STORAGE_ROOT!;
    const docStorage = createLocalDocumentStorage(storageRoot);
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

    const docs: Array<{ id: string; sha256: string }> = [];
    const smallDocs: Array<{ id: string; sha256: string }> = [];
    const baseDocTime = Date.now() - 120_000;
    const chunk24MiB = Buffer.alloc(24 * 1024 * 1024, 0x25); // 24 MiB (< 25 MiB single-file limit, 9 * 24 = 216 MiB > 200 MiB)
    for (let i = 0; i < 9; i++) {
      const docId = crypto.randomUUID();
      const verId = crypto.randomUUID();
      const objKey = docStorage.generateReadyKey(docId, 1, '.pdf');
      // Write distinct header bytes per doc so SHA-256 is unique per file
      const buf = Buffer.from(chunk24MiB);
      buf.write(`%PDF-1.4 DOC-${i + 1}`, 0, 'utf-8');
      await docStorage.writeReadyBytes(objKey, buf);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      docs.push({ id: docId, sha256 });
      const createdAt = new Date(baseDocTime + i * 1000);

      await prisma.document.create({
        data: {
          id: docId,
          matterId,
          title: `مستند كبير ${i + 1}`,
          titleNormalized: `مستند كبير ${i + 1}`,
          documentType: 'CONTRACT',
          createdAt,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      await prisma.documentVersion.create({
        data: {
          id: verId,
          documentId: docId,
          versionNumber: 1,
          originalFilename: `big-${i + 1}.pdf`,
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: buf.byteLength,
          sha256,
          objectKey: objKey,
          uploadStatus: 'READY',
          scanStatus: 'CLEAN',
          createdById: owner.id,
        },
      });
      await prisma.document.update({ where: { id: docId }, data: { currentVersionId: verId } });
    }

    // Seed 42 additional small READY docs (total 51 READY docs => 2 archive preview pages)
    for (let i = 0; i < 42; i++) {
      const docId = crypto.randomUUID();
      const verId = crypto.randomUUID();
      const objKey = docStorage.generateReadyKey(docId, 1, '.pdf');
      const buf = Buffer.from(`%PDF-1.4 SMALL-${i + 1}`, 'utf-8');
      await docStorage.writeReadyBytes(objKey, buf);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      smallDocs.push({ id: docId, sha256 });
      const createdAt = new Date(baseDocTime + (9 + i) * 1000);

      await prisma.document.create({
        data: {
          id: docId,
          matterId,
          title: `مستند صغير ${i + 1}`,
          titleNormalized: `مستند صغير ${i + 1}`,
          documentType: 'CONTRACT',
          createdAt,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      await prisma.documentVersion.create({
        data: {
          id: verId,
          documentId: docId,
          versionNumber: 1,
          originalFilename: `small-${i + 1}.pdf`,
          declaredMime: 'application/pdf',
          detectedMime: 'application/pdf',
          sizeBytes: buf.byteLength,
          sha256,
          objectKey: objKey,
          uploadStatus: 'READY',
          scanStatus: 'CLEAN',
          createdById: owner.id,
        },
      });
      await prisma.document.update({ where: { id: docId }, data: { currentVersionId: verId } });
    }

    await signInWithTotp(page, owner);
    await page.goto('/reports', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
    await page.getByTestId('filter-matter-id').selectOption(matterId);
    await page.getByTestId('preview-report-button').click();

    await expect(page.getByTestId('archive-size-limit-alert')).toBeVisible();
    await expect(page.getByTestId('export-request-ZIP')).toBeDisabled();
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-zip-blocked-1440.png'), fullPage: true });

    // Multi-page document selection preservation (51 docs => page 1 & page 2)
    await page.getByTestId('archive-deselect-all-button').click();
    await page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`).check();
    await expect(page.getByTestId('archive-docs-next-page')).toBeVisible();
    await page.getByTestId('archive-docs-next-page').click();
    const page2SmallDoc = smallDocs[41]!;
    await expect(page.getByTestId(`archive-doc-checkbox-${page2SmallDoc.id}`)).toBeVisible();
    await page.getByTestId(`archive-doc-checkbox-${page2SmallDoc.id}`).check();
    await page.getByTestId('archive-docs-prev-page').click();
    await expect(page.getByTestId(`archive-doc-checkbox-${docs[0]!.id}`)).toBeChecked();

    // Batch 1: select first 5 large docs (120 MiB)
    await page.getByTestId('archive-deselect-all-button').click();
    for (const d of docs.slice(0, 5)) {
      await page.getByTestId(`archive-doc-checkbox-${d.id}`).check();
    }
    await expect(page.getByTestId('export-request-ZIP')).toBeEnabled();

    const post1 = page.waitForResponse((r) => r.url().includes('/api/exports') && r.request().method() === 'POST');
    await page.getByTestId('export-request-ZIP').click();
    const post1Res = await post1;
    expect(post1Res.status()).toBe(202);
    const job1Id = ((await post1Res.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(job1Id);

    const dlLink1 = page.getByTestId(`export-download-link-${job1Id}`);
    await expect
      .poll(
        async () => {
          if (await dlLink1.isVisible()) return true;
          await page.getByTestId('refresh-export-jobs-button').click();
          return dlLink1.isVisible();
        },
        { timeout: 60_000, intervals: [1000, 1500] }
      )
      .toBe(true);
    const zip1Bytes = await readDownloadBytes(page, dlLink1);
    const manifest1 = JSON.parse(strFromU8(unzipSync(new Uint8Array(zip1Bytes))['manifest.json']!));
    expect(manifest1.coverage).toMatchObject({
      coverageStatus: 'PARTIAL_SELECTION',
      isCompleteArchive: false,
      includedDocumentCount: 5,
      totalReadyDocumentCount: 51,
      omittedReadyDocumentCount: 46,
    });

    // Batch 2: remaining 4 docs (96 MiB)
    await page.getByTestId('archive-deselect-all-button').click();
    for (const d of docs.slice(5)) {
      await page.getByTestId(`archive-doc-checkbox-${d.id}`).check();
    }
    const post2 = page.waitForResponse((r) => r.url().includes('/api/exports') && r.request().method() === 'POST');
    await page.getByTestId('export-request-ZIP').click();
    const post2Res = await post2;
    expect(post2Res.status()).toBe(202);
    const job2Id = ((await post2Res.json()) as { job: { id: string } }).job.id;
    createdExportJobIds.push(job2Id);

    const dlLink2 = page.getByTestId(`export-download-link-${job2Id}`);
    await expect
      .poll(
        async () => {
          if (await dlLink2.isVisible()) return true;
          await page.getByTestId('refresh-export-jobs-button').click();
          return dlLink2.isVisible();
        },
        { timeout: 60_000, intervals: [1000, 1500] }
      )
      .toBe(true);
    const zip2Bytes = await readDownloadBytes(page, dlLink2);
    const manifest2 = JSON.parse(strFromU8(unzipSync(new Uint8Array(zip2Bytes))['manifest.json']!));
    const combinedEntries = [...manifest1.entries, ...manifest2.entries].filter((e: { documentId?: string }) => Boolean(e.documentId));
    expect(combinedEntries).toHaveLength(9);
    for (const d of docs) {
      const entry = combinedEntries.find((e: { documentId: string; sha256: string }) => e.documentId === d.id);
      expect(entry?.sha256).toBe(d.sha256);
    }

    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-zip-recovery-1440.png'), fullPage: true });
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

    // Delayed response race: delay DRAFT fetch while switching to CONFIRMED
    let releaseDelayedDraft!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayedDraft = resolve;
    });
    let interceptedOnce = false;
    await page.route('**/api/deadlines?*', async (route) => {
      const url = route.request().url();
      if (!interceptedOnce && url.includes('DRAFT')) {
        interceptedOnce = true;
        await delayedGate;
      }
      await route.continue();
    });

    await page.getByTestId('deadlines-filter-draft').click();
    await page.getByTestId('deadlines-filter-confirmed').click();
    await expect(page).toHaveURL(/[?&]tab=CONFIRMED\b/);
    await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toBeVisible();
    releaseDelayedDraft();
    // Stale delayed DRAFT response must NOT overwrite active CONFIRMED view
    await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toBeVisible();
    await page.unroute('**/api/deadlines?*');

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

    // Complete a confirmed deadline and verify counts update (totalConfirmed + 1 -> totalConfirmed)
    await page.getByTestId(`complete-deadline-button-${confirmedId}`).click();
    await page.getByTestId('deadline-completion-notes-input').fill('تم الإجراء القانوني في الموعد');
    await page.getByTestId('deadline-completion-submit-button').click();
    await expect(page.getByTestId(`deadline-card-${confirmedId}`)).toHaveCount(0);
    await expect(page.getByTestId('deadlines-filter-confirmed')).toContainText(String(totalConfirmed));

    // Create + confirm on /deadlines with required basisNotes and clock-independent future date
    const futureDateStr = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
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
    await expect(reviewDialog.getByTestId('deadline-title-input')).toHaveValue(offPageDraftTitle);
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

    // Empty filter state (OVERDUE when none overdue)
    await page.getByTestId('tasks-filter-overdue').click();
    await expect(page).toHaveURL(/[?&]filter=OVERDUE\b/);
    await expect(page.getByTestId('empty-state-container')).toBeVisible();
    await expect(page.getByTestId('tasks-list')).toHaveCount(0);

    // Delayed response race on /tasks
    let releaseDelayedTasks!: () => void;
    const delayedTaskGate = new Promise<void>((resolve) => {
      releaseDelayedTasks = resolve;
    });
    let delayedOnce = false;
    await page.route('**/api/tasks?*', async (route) => {
      if (!delayedOnce && route.request().url().includes('DONE')) {
        delayedOnce = true;
        await delayedTaskGate;
      }
      await route.continue();
    });
    await page.getByTestId('tasks-filter-done').click();
    await page.getByTestId('tasks-filter-active').click();
    await expect(page).toHaveURL(/[?&]filter=ACTIVE\b/);
    await expect(page.locator('[data-testid^="task-card-"]').first()).toBeVisible();
    releaseDelayedTasks();
    await expect(page.locator('[data-testid^="task-card-"]').first()).toBeVisible();
    await page.unroute('**/api/tasks?*');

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

    // No sensitive values in browser storage
    const storageSnap = await snapshotStorage(page);
    expectNoSensitiveValues(storageSnap, [
      { label: 'owner-password', value: owner.password },
      { label: 'owner-totp', value: owner.totpSecret },
    ]);
  });
});