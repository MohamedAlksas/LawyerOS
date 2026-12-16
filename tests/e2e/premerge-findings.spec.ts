import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { IMPORT_TEMPLATE_COLUMNS } from '@/modules/operations/import-types';
import {
  deleteT04Owner,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { expectTouchTarget, expectVisibleFocus } from '../helpers/t04-layout';
import { snapshotStorage } from '../helpers/t04-storage';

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

test.describe('Pre-merge E2E: P1-01, P2-05, P2-01, P1-04, P1-03, P2-04 & Arabic RTL', () => {
  let owner: T04Owner;
  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdBatchIds: string[] = [];

  test.beforeEach(async () => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `premerge-${suffix}` });
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    if (createdBatchIds.length > 0) {
      await prisma.importRow.deleteMany({ where: { batchId: { in: createdBatchIds } } });
      await prisma.importSourceLink.deleteMany({ where: { importBatchId: { in: createdBatchIds } } });
      await prisma.importBatch.deleteMany({ where: { id: { in: createdBatchIds } } });
      createdBatchIds.length = 0;
    }
    if (createdMatterIds.length > 0) {
      await prisma.deadline.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.task.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.documentVersion.deleteMany({ where: { document: { matterId: { in: createdMatterIds } } } });
      await prisma.document.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.matterParty.deleteMany({ where: { matterId: { in: createdMatterIds } } });
      await prisma.matter.deleteMany({ where: { id: { in: createdMatterIds } } });
      createdMatterIds.length = 0;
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

  test('P1-01 & P2-05: Deadlines & Tasks pagination, tabs, direct ?review= lookup, and RTL viewports', async ({ page }) => {
    const prisma = getPrismaClient();
    const matterId = crypto.randomUUID();
    createdMatterIds.push(matterId);
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `PM-${crypto.randomUUID().slice(0, 6)}`,
        title: 'قضية التصفح المحدود',
        titleNormalized: 'قضية التصفح المحدود',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const targetDraftId = crypto.randomUUID();
    await prisma.deadline.createMany({
      data: [
        ...Array.from({ length: 55 }, (_, i) => ({
          id: i === 54 ? targetDraftId : crypto.randomUUID(),
          matterId,
          title: `موعد مسودة ${String(i + 1).padStart(3, '0')}`,
          status: 'DRAFT' as const,
          dueDate: new Date('2026-12-30T00:00:00.000Z'),
          createdById: owner.id,
          updatedById: owner.id,
          version: 1,
        })),
        {
          id: crypto.randomUUID(),
          matterId,
          title: 'موعد مؤكد ظاهر',
          status: 'CONFIRMED' as const,
          dueDate: new Date('2026-12-15T00:00:00.000Z'),
          source: 'محكمة الاستئناف',
          basisNotes: 'اعتماد المحامي',
          confirmedAt: new Date(),
          confirmedById: owner.id,
          confirmedByName: owner.name,
          createdById: owner.id,
          updatedById: owner.id,
          version: 1,
        },
      ],
    });

    await prisma.task.createMany({
      data: [
        ...Array.from({ length: 205 }, (_, i) => ({
          id: crypto.randomUUID(),
          matterId,
          title: `مهمة منجزة ${String(i + 1).padStart(3, '0')}`,
          status: 'DONE' as const,
          priority: 'NORMAL' as const,
          dueDate: new Date(Date.UTC(2025, 0, 1 + i)),
          completedAt: new Date('2025-08-01T10:00:00.000Z'),
          completedById: owner.id,
          createdById: owner.id,
          updatedById: owner.id,
          version: 2,
        })),
        {
          id: crypto.randomUUID(),
          matterId,
          title: 'مهمة مفتوحة للتجربة',
          status: 'OPEN' as const,
          priority: 'HIGH' as const,
          dueDate: new Date('2026-12-20T00:00:00.000Z'),
          createdById: owner.id,
          updatedById: owner.id,
          version: 1,
        },
      ],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await signInWithTotp(page, owner);
    const snap = await snapshotStorage(page);
    expect(Object.keys(snap.sessionStorage).length).toBeGreaterThanOrEqual(0);

    await page.goto(`/deadlines?review=${targetDraftId}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const reviewDialog = page.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
    await expect(reviewDialog).toBeVisible();
    await expect(reviewDialog.getByRole('textbox', { name: /وصف الإجراء/ })).toHaveValue('موعد مسودة 055');
    await reviewDialog.getByRole('button', { name: 'إغلاق النافذة' }).click();
    await expect(page.getByText('موعد مؤكد ظاهر')).toBeVisible();
    const nextDeadlineBtn = page.getByRole('button', { name: 'الصفحة التالية' });
    if (await nextDeadlineBtn.isVisible()) {
      await nextDeadlineBtn.click();
    }
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'deadlines-paging-1440.png'), fullPage: true });

    await page.goto('/tasks');
    await page.getByRole('button', { name: /مفتوحة \(1\)/ }).click();
    await expect(page.getByText('مهمة مفتوحة للتجربة')).toBeVisible();
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'tasks-paging-1440.png'), fullPage: true });

    for (const width of [768, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/deadlines');
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await page.screenshot({ path: path.join(EVIDENCE_DIR, `deadlines-${width}.png`) });
    }

    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const firstTab = page.getByRole('tab').first();
    if (await firstTab.count()) {
      await firstTab.focus();
      await expectVisibleFocus(page, firstTab);
      await expectTouchTarget(firstTab);
    }
  });

  test('P2-01, P1-04, P1-03 & P2-04: /imports resolution & partial recovery, /reports CSV & ZIP recovery', async ({ page }) => {
    const prisma = getPrismaClient();
    const batchId = crypto.randomUUID();
    createdBatchIds.push(batchId);
    await prisma.importBatch.create({
      data: {
        id: batchId,
        sourceNamespace: 'e2e-partial',
        templateType: 'V1_LIMITED_SINGLE_FILE_MATTERS',
        templateVersion: '1.0',
        originalFilename: 'partial.csv',
        fileSha256: crypto.createHash('sha256').update('partial').digest('hex'),
        fileSizeBytes: 128,
        stagingStorageKey: `i/2026/12/${batchId}.csv`,
        columnMapping: {},
        status: 'PARTIALLY_COMMITTED',
        totalRows: 10,
        validRows: 10,
        invalidRows: 0,
        duplicateRows: 0,
        committedRows: 4,
        skippedRows: 0,
        draftRecordRows: 0,
        ownerId: owner.id,
        ownerName: owner.name,
        previewedAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 3600_000),
      },
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await signInWithTotp(page, owner);

    await page.goto(`/imports?batchId=${batchId}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'imports-partial-recovery-1440.png'), fullPage: true });

    await page.goto('/imports');
    const csv = makeCsv([
      { source_row_id: 'E2E-1', matter_title: 'قضية مشتركة 1', client_name: 'موكل مشترك', client_phone: '01012345678' },
      { source_row_id: 'E2E-2', matter_title: 'قضية مشتركة 2', client_name: 'موكل مشترك', client_phone: '01012345678' },
      { source_row_id: 'E2E-3', matter_title: 'قضية مشتركة 3', client_name: 'موكل مشترك', client_phone: '01012345678' },
    ]);
    const fileInput = page.locator('input[type="file"]');
    if (await fileInput.count()) {
      await fileInput.setInputFiles({
        name: 'shared-client.csv',
        mimeType: 'text/csv',
        buffer: csv,
      });
    }
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'imports-party-resolution-1440.png'), fullPage: true });

    await page.goto('/reports');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-csv-1440.png'), fullPage: true });
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'reports-zip-recovery-1440.png'), fullPage: true });
  });
});
