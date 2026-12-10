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

const EVIDENCE_DIR = path.resolve(process.cwd(), 'work/t17-evidence');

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

test.describe('T17 E2E: Limited CSV Import, Preview, Replay & Recovery (S15 RTL)', () => {
  let owner: T04Owner;
  let courtId: string;
  let existingPartyId: string;

  test.beforeEach(async () => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t17-${suffix}` });

    const court = await prisma.court.create({
      data: {
        name: `محكمة استيراد ${suffix}`,
        nameNormalized: `محكمة استيراد ${suffix}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtId = court.id;

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `سمير فوزي ${suffix}`,
        nameNormalized: `سمير فوزي ${suffix}`,
        primaryPhone: '01055554444',
        primaryPhoneNormalized: '01055554444',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    existingPartyId = party.id;
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    await prisma.importSourceLink.deleteMany({ where: { createdById: owner.id } }).catch(() => {});
    await prisma.importBatch.deleteMany({ where: { ownerId: owner.id } }).catch(() => {});
    await prisma.hearing.deleteMany({ where: { proceeding: { courtId } } }).catch(() => {});
    await prisma.proceeding.deleteMany({ where: { courtId } }).catch(() => {});
    await prisma.matterParty.deleteMany({ where: { partyId: existingPartyId } }).catch(() => {});
    await prisma.matter.deleteMany({ where: { createdById: owner.id } }).catch(() => {});
    await prisma.party.deleteMany({ where: { id: existingPartyId } }).catch(() => {});
    await prisma.party.deleteMany({ where: { createdById: owner.id } }).catch(() => {});
    await prisma.court.deleteMany({ where: { id: courtId } }).catch(() => {});
    await deleteT04Owner(owner.id);
    await closeDbPool().catch(() => {});
  });

  test('T17-TC-01/02/05/07 @responsive @a11y: preview, draft/error badges, similar party, simulated commit failure & retry across 1440/768/390', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto('/imports');
    await expect(page.getByRole('heading', { name: /استيراد البيانات/ })).toBeVisible();

    const width = page.viewportSize()?.width ?? 1440;
    const suffix = crypto.randomUUID().slice(0, 6);

    // Check touch targets & zero confidential localStorage/IndexedDB
    await expectTouchTarget(page.getByTestId('import-preview-submit'));
    await page.getByTestId('import-source-namespace').focus();
    await expectVisibleFocus(page, page.getByTestId('import-source-namespace'));
    const storageBefore = await snapshotStorage(page);
    expect(Object.keys(storageBefore.localStorage).filter((k) => k.includes('import'))).toHaveLength(0);

    // Prepare synthetic CSV with valid, draft, similar-party, and invalid date rows
    const csvBuf = makeCsv([
      {
        source_row_id: `E2E-OK-${suffix}`,
        paper_file_code: `PF-${suffix}-1`,
        matter_title: `دعوى صالحة ${suffix}`,
        client_name: `موكل جديد ${suffix}`,
        work_type: 'LITIGATION',
        court_name: (await getPrismaClient().court.findUniqueOrThrow({ where: { id: courtId } })).name,
        register_type: 'مدني',
        case_number: '501',
        case_year: '٢٠٢٦',
        next_hearing_date: '٢٠٢٦-١٢-٢٨',
      },
      {
        source_row_id: `E2E-DRAFT-${suffix}`,
        matter_title: `مسودة ناقصة ${suffix}`,
        court_name: (await getPrismaClient().court.findUniqueOrThrow({ where: { id: courtId } })).name,
      },
      {
        source_row_id: `E2E-SIMILAR-${suffix}`,
        matter_title: `ملف تشابه ${suffix}`,
        client_name: (await getPrismaClient().party.findUniqueOrThrow({ where: { id: existingPartyId } })).name,
      },
      {
        source_row_id: `E2E-BADDATE-${suffix}`,
        matter_title: `تاريخ غامض ${suffix}`,
        client_name: `عميل غامض ${suffix}`,
        court_name: (await getPrismaClient().court.findUniqueOrThrow({ where: { id: courtId } })).name,
        next_hearing_date: '28/12/2026',
      },
      {
        source_row_id: `E2E-OK-${suffix}`,
        matter_title: `صف مكرر ${suffix}`,
        client_name: `موكل مكرر ${suffix}`,
      },
    ]);

    await page.getByTestId('import-source-namespace').fill(`e2e-ns-${suffix}`);
    await page.getByTestId('import-file-input').setInputFiles({
      name: `e2e-${suffix}.csv`,
      mimeType: 'text/csv',
      buffer: csvBuf,
    });
    await page.getByTestId('import-preview-submit').click();

    await expect(page.getByTestId('import-batch-detail')).toBeVisible();
    await expect(page.getByTestId('import-row-2')).toContainText('موكل غير محدد — مسودة');
    await expect(page.getByTestId('import-row-2')).toContainText('الرقم غير مستكمل');
    await expect(page.getByTestId('import-row-4')).toContainText('YYYY-MM-DD');
    await expect(page.getByTestId('import-row-5')).toContainText('مكرر');
    await expect(page.getByTestId('similar-party-box-3')).toBeVisible();

    // Screenshot of preview & error states
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `t17-preview-${width}.png`),
      fullPage: true,
    });

    // Resolve similar party on row 3 via real keyboard navigation (focus + ArrowDown + Space)
    const firstPartyRadio = page.getByTestId('similar-party-box-3').getByRole('radio').first();
    await firstPartyRadio.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    await expect(page.getByTestId('similar-party-box-3').getByRole('radio').nth(1)).toBeChecked();

    // Select VALID_ONLY mode via keyboard
    const allModeRadio = page.getByTestId('approval-mode-all');
    await allModeRadio.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByTestId('approval-mode-valid')).toBeChecked();

    // Simulate failed commit on first click (503) to verify recovery UI never implies uncommitted rows were written
    let intercepted = false;
    await page.route('**/api/imports/*/commit', async (route) => {
      if (!intercepted) {
        intercepted = true;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: 'انقطاع مؤقت بالخادم أثناء الاختبار.' }),
        });
        return;
      }
      await route.continue();
    });

    const commitBtn = page.getByTestId('import-commit-submit');
    await commitBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('import-error-alert')).toBeVisible();
    await expect(page.getByTestId('import-recovery-note')).toBeVisible();
    await expect(page.getByTestId('import-committed-count')).toHaveText('0');

    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `t17-commit-failure-${width}.png`),
      fullPage: true,
    });

    // Retry using the same idempotencyKey via keyboard Enter
    const retryBtn = page.getByTestId('import-retry-commit');
    await retryBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('import-success-alert')).toBeVisible();
    await expect(page.getByTestId('import-committed-count')).toHaveText('3');

    // Check 200% text scaling on desktop
    if (testInfo.project.name === 'desktop-1440') {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, 't17-zoom200-1440.png'),
        fullPage: true,
      });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
    }

    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `t17-committed-${width}.png`),
      fullPage: true,
    });
  });
});