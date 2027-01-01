import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type TestInfo } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
import { closeDbPool } from '@/lib/db';
import {
  ADR_0003_POLICY_CODE,
  ADR_0003_POLICY_VERSION,
  UNSCANNED_POLICY_NOTICE_AR,
} from '@/modules/documents/document-types';
import { extractPdfText, verifyPdfContent } from '../../ops/scripts/pdf-verify.mjs';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { deleteT04Owner, seedT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { expectNoPageOverflow, expectShellReady, expectVisibleFocus } from '../helpers/t04-layout';
import { deleteAuditEventsForTest, deleteHearingResultsForTest } from '../helpers/test-db';

const SENTINEL_LAWYER = 'SENTINEL-LAWYER-XYZ';
const SENTINEL_PHONE = '01999998888';
const SENTINEL_EMAIL = 'sentinel-b@example.test';
const SENTINEL_ADDR = 'SENTINEL-ADDR-99';
const CONFIGURED_OFFICE_NAME = 'مكتب ديوان النموذجي';

function artifactPath(testInfo: TestInfo, filename: string): string {
  const configuredDir = process.env.T20_UX_B_ARTIFACTS_DIR?.trim();
  if (configuredDir) {
    fs.mkdirSync(configuredDir, { recursive: true });
    return path.join(configuredDir, filename);
  }
  return testInfo.outputPath(filename);
}

test.describe('T20 UX-B E2E: Court roll heading, Home print removal, Hearing summary, and Copy/ADR0003', () => {
  const runId = randomUUID().slice(0, 6);
  let owner: T04Owner;
  let originalOffice: {
    officeName: string;
    lawyerName: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
  } | null = null;
  let courtId: string;
  let partyId: string;
  let matterId: string;
  let proceedingId: string;
  let routineDocId: string;
  let todayHearingId: string;
  let resultHearingId: string;
  let mutationHearingId: string;

  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];
  const createdDocIds: string[] = [];
  let cairoToday: string;
  let tomorrow: string;

  test.beforeAll(async () => {
    setupTestEncryptionKeys();
    const prisma = getPrismaClient();
    owner = await seedT04Owner({ label: `uxb-${runId}`, name: `الأستاذ اختبار ${runId}` });

    cairoToday = getCairoTodayDateString();
    tomorrow = addCairoDays(cairoToday, 1);

    originalOffice = await prisma.officeSettings.findUnique({
      where: { id: 'singleton' },
      select: { officeName: true, lawyerName: true, phone: true, email: true, address: true },
    });

    await prisma.officeSettings.upsert({
      where: { id: 'singleton' },
      update: {
        officeName: CONFIGURED_OFFICE_NAME,
        lawyerName: SENTINEL_LAWYER,
        phone: SENTINEL_PHONE,
        email: SENTINEL_EMAIL,
        address: SENTINEL_ADDR,
        updatedById: owner.id,
      },
      create: {
        id: 'singleton',
        officeName: CONFIGURED_OFFICE_NAME,
        lawyerName: SENTINEL_LAWYER,
        phone: SENTINEL_PHONE,
        email: SENTINEL_EMAIL,
        address: SENTINEL_ADDR,
        updatedById: owner.id,
      },
    });

    const court = await prisma.court.create({
      data: {
        name: `محكمة شمال القاهرة UXB ${runId}`,
        code: `UXB-${runId.toUpperCase()}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtId = court.id;
    createdCourtIds.push(courtId);

    const client = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `عبد الرحمن محمود الشربيني UXB-LONG-MIXED-${runId}`,
        nameNormalized: `عبد الرحمن محمود الشربيني uxb long mixed ${runId}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    partyId = client.id;
    createdPartyIds.push(partyId);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `UXB-E2E-${runId.toUpperCase()}`,
        title: `دعوى تجربة UXB ${runId}`,
        titleNormalized: `دعوى تجربة uxb ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterId = matter.id;
    createdMatterIds.push(matterId);

    const mp = await prisma.matterParty.create({
      data: {
        matterId,
        partyId,
        role: 'CLIENT',
        isPrimaryContact: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const proc = await prisma.proceeding.create({
      data: {
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        registerType: 'مدني كلي',
        circuit: 'الدائرة الأولى',
        numberText: '0412',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    proceedingId = proc.id;

    await prisma.proceedingParty.create({
      data: {
        proceedingId,
        matterPartyId: mp.id,
        capacityText: 'مدعي',
        legalCapacity: 'PLAINTIFF',
        createdById: owner.id,
      },
    });

    const todayH = await prisma.hearing.create({
      data: {
        proceedingId,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '10:00',
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    todayHearingId = todayH.id;

    const resultH = await prisma.hearing.create({
      data: {
        proceedingId,
        hearingDate: new Date(`${addCairoDays(cairoToday, -2)}T00:00:00.000Z`),
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    resultHearingId = resultH.id;

    // Dedicated scheduled hearing mutated only by desktop-1440 so 768/390 stay pristine.
    const mutationH = await prisma.hearing.create({
      data: {
        proceedingId,
        hearingDate: new Date(`${addCairoDays(cairoToday, -1)}T00:00:00.000Z`),
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    mutationHearingId = mutationH.id;

    // 54 additional rows across tomorrow and +2 days (27/day) for genuine >=3-page PDF rendering
    const day2 = addCairoDays(cairoToday, 2);
    await prisma.hearing.createMany({
      data: Array.from({ length: 54 }, (_, idx) => ({
        proceedingId,
        hearingDate: new Date(`${idx < 27 ? tomorrow : day2}T00:00:00.000Z`),
        hearingTime: idx % 2 === 0 ? null : `${String(9 + (idx % 5)).padStart(2, '0')}:30`,
        status: 'SCHEDULED' as const,
        createdById: owner.id,
        updatedById: owner.id,
      })),
    });

    // Seed routine NOT_SCANNED_POLICY document for B4 UI assertions
    const docId = randomUUID();
    const verId = randomUUID();
    const sha256 = createHash('sha256').update(`uxb-doc-${runId}`).digest('hex');
    await prisma.document.create({
      data: {
        id: docId,
        matterId,
        proceedingId,
        title: `مستند عادي UXB ${runId}`,
        titleNormalized: `مستند عادي uxb ${runId}`,
        documentType: 'MEMORANDUM',
        sensitivity: 'CONFIDENTIAL',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await prisma.documentVersion.create({
      data: {
        id: verId,
        documentId: docId,
        versionNumber: 1,
        objectKey: `uxb-synthetic-${verId}.pdf`,
        originalFilename: `memo_${runId}.pdf`,
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: 1024,
        sha256,
        uploadStatus: 'READY',
        scanStatus: 'NOT_SCANNED_POLICY',
        scanPolicyCode: ADR_0003_POLICY_CODE,
        scanPolicyVersion: ADR_0003_POLICY_VERSION,
        scanCheckedAt: new Date(),
        inlinePreviewSafe: true,
        createdById: owner.id,
      },
    });
    await prisma.document.update({
      where: { id: docId },
      data: { currentVersionId: verId },
    });
    routineDocId = docId;
    createdDocIds.push(docId);
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    if (createdDocIds.length > 0) {
      await prisma.document.updateMany({
        where: { id: { in: createdDocIds } },
        data: { currentVersionId: null },
      });
      await prisma.documentVersion.deleteMany({ where: { documentId: { in: createdDocIds } } });
      await prisma.document.deleteMany({ where: { id: { in: createdDocIds } } });
    }
    if (originalOffice) {
      await prisma.officeSettings.update({
        where: { id: 'singleton' },
        data: { ...originalOffice, updatedById: owner.id },
      }).catch(() => {});
    }
    await deleteHearingResultsForTest(prisma, { createdById: owner.id }).catch(() => {});
    await deleteAuditEventsForTest(prisma, { userId: owner.id }).catch(() => {});
    await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
    await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
    await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds }).catch(() => {});
    await deleteT04Owner(owner.id).catch(() => {});
    await closeDbPool().catch(() => {});
  });

  test('B1: Court roll displays officeName only across preview & PDF with zero contact sentinels @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const vp = testInfo.project.use.viewport?.width ?? 1440;
    await signInWithTotp(page, owner);

    await page.goto(`/agenda/court-roll?preset=TODAY&courtId=${courtId}`);
    await expectShellReady(page);
    await expect(page.getByTestId('court-roll-sheet')).toBeVisible();
    await expect(page.getByTestId('court-roll-sheet')).toContainText(CONFIGURED_OFFICE_NAME);
    const sheetText = await page.getByTestId('court-roll-sheet').innerText();
    for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
      expect(sheetText).not.toContain(sentinel);
    }
    await expect(page.getByTestId('court-roll-office-fallback-notice')).toHaveCount(0);
    if (vp === 1440) {
      const todayRowCells = page.getByTestId(`court-roll-row-${todayHearingId}`).locator('td');
      await expect(todayRowCells).toHaveCount(8);
      expect((await todayRowCells.nth(6).textContent())?.trim() ?? '').toBe('');
      expect((await todayRowCells.nth(7).textContent())?.trim() ?? '').toBe('');
    }
    await expectNoPageOverflow(page);
    await page.screenshot({ path: artifactPath(testInfo, `b1-court-roll-single-${vp}.png`), fullPage: true });

    // Multi-day >=3-page PDF check (only save PDFs once on desktop-1440)
    const multiEnd = addCairoDays(cairoToday, 2);
    await page.goto(`/agenda/court-roll?preset=CUSTOM&dateFrom=${cairoToday}&dateTo=${multiEnd}&courtId=${courtId}`);
    await expect(page.getByTestId('court-roll-sheet')).toBeVisible();
    if (vp === 1440) {
      await page.emulateMedia({ media: 'print' });
      try {
        const browserPdfBytes = await page.pdf({
          path: artifactPath(testInfo, 'b1-court-roll-browser-print.pdf'),
          format: 'A4',
          printBackground: true,
        });
        const browserPdfText = extractPdfText(browserPdfBytes);
        expect(browserPdfText.pageCount).toBeGreaterThanOrEqual(3);
        for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
          expect(browserPdfText.text).not.toContain(sentinel);
          expect(browserPdfText.normalizedText).not.toContain(sentinel);
        }
      } finally {
        await page.emulateMedia({ media: 'screen' });
      }
    }
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('court-roll-pdf-button').click(),
    ]);
    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    const pdfBytes = fs.readFileSync(dlPath!);
    const verified = verifyPdfContent(pdfBytes, {
      expectedIdentifiers: ['0412', '2026'],
      expectedArabicTokens: ['شمال القاهرة'],
    });
    expect(verified.pageCount).toBeGreaterThanOrEqual(3);
    for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
      expect(verified.text).not.toContain(sentinel);
      expect(verified.normalizedText).not.toContain(sentinel);
    }
    if (vp === 1440) {
      fs.writeFileSync(artifactPath(testInfo, 'b1-court-roll-multipage.pdf'), pdfBytes);
    }
    await expect(page.getByTestId(`court-roll-row-${todayHearingId}`)).toBeVisible();

    // Empty date range check: no fallback notice, zero sentinels, no overflow
    const emptyFrom = addCairoDays(cairoToday, 30);
    const emptyTo = addCairoDays(cairoToday, 31);
    await page.goto(`/agenda/court-roll?preset=CUSTOM&dateFrom=${emptyFrom}&dateTo=${emptyTo}&courtId=${courtId}`);
    await expectShellReady(page);
    await expect(page.getByTestId('court-roll-empty-state')).toBeVisible();
    await expect(page.getByTestId('court-roll-office-fallback-notice')).toHaveCount(0);
    const emptyMainText = await page.locator('main').innerText();
    for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
      expect(emptyMainText).not.toContain(sentinel);
    }
    await expectNoPageOverflow(page);
  });

  test('B2: Home removes print-day button, keeps Court Mode & privacy eye, and prints pointer notice @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const vp = testInfo.project.use.viewport?.width ?? 1440;
    const printTaskRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/home/print-tasks')) printTaskRequests.push(req.url());
    });

    await signInWithTotp(page, owner);
    await page.goto('/');
    await expectShellReady(page);
    await expect(page.getByTestId('home-print-day-button')).toHaveCount(0);
    await expect(page.locator('#printDay')).toHaveCount(0);
    const courtLink = page.getByTestId('home-court-mode-link');
    await expect(courtLink).toBeVisible();
    await courtLink.focus();
    await expectVisibleFocus(page, courtLink);
    await expectNoPageOverflow(page);
    await page.screenshot({ path: artifactPath(testInfo, `b2-home-${vp}.png`), fullPage: true });

    if (vp === 1440) {
      try {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '200%';
        });
        await expectNoPageOverflow(page);
        await page.screenshot({ path: artifactPath(testInfo, 'b2-home-200pct.png'), fullPage: true });
      } finally {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '';
        });
      }
    }

    await page.emulateMedia({ media: 'print' });
    try {
      const notice = page.getByTestId('home-browser-print-notice');
      await expect(notice).toBeVisible();
      await expect(notice).toContainText('طباعة رول الجلسات');
      await expect(notice).toContainText('التقارير');
      const noticeText = await notice.innerText();
      expect(noticeText).not.toContain('ج.م');
      expect(noticeText).not.toContain('••••');
      if (vp === 1440) {
        const pdfBytes = await page.pdf({
          path: artifactPath(testInfo, 'b2-home-print-notice.pdf'),
          format: 'A4',
          printBackground: true,
        });
        const text = extractPdfText(pdfBytes).normalizedText;
        expect(text).not.toContain('ج.م');
      }
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
    expect(printTaskRequests).toEqual([]);
  });

  test('B3: Hearing outcome summary omits empty state, handles unknown time/tasks/failed save/correction & persists in DB @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const vp = testInfo.project.use.viewport?.width ?? 1440;
    await signInWithTotp(page, owner);
    await page.goto(`/hearings/${resultHearingId}/result`);
    await expectShellReady(page);

    // Empty state omits summary card
    await expect(page.getByTestId('presave-summary-banner')).toHaveCount(0);
    const bodyText = await page.locator('main').innerText();
    expect(bodyText).not.toContain('ذري');
    expect(bodyText).not.toContain('مفتاح الطلب');
    expect(bodyText).not.toContain('عدم يقين');

    // Fill next date only with unknown time
    await page.getByText('نعم، يوجد موعد قادم (تأجيل لتاريخ محدد)').click();
    await expect(page.getByRole('radio', { name: /نعم، يوجد موعد قادم/ })).toBeChecked();
    const nextDate = addCairoDays(cairoToday, 10);
    await page.getByTestId('next-hearing-date-input').fill(nextDate);
    const card = page.getByTestId('presave-summary-banner');
    await expect(card).toBeVisible();
    await expect(card).not.toHaveAttribute('aria-live');
    await expect(card).toContainText('الساعة غير محددة');

    // Add 1 task -> edit title live -> 2 tasks -> 3 tasks -> remove 1 -> 2 tasks
    await page.getByTestId('add-task-button').click();
    const originalTaskTitle = `مهمة أولى REF-MIX-${runId}`;
    const editedTaskTitle = `مهمة أولى محدثة REF-MIX-${runId}`;
    await page.getByTestId('task-title-0').fill(originalTaskTitle);
    await expect(card).toContainText('مهمة واحدة');
    await expect(card).toContainText(originalTaskTitle);
    await page.getByTestId('task-title-0').fill(editedTaskTitle);
    await expect(card).toContainText(editedTaskTitle);
    await expect(card).not.toContainText(originalTaskTitle);
    await page.getByTestId('add-task-button').click();
    await page.getByTestId('task-title-1').fill('مهمة ثانية طويلة جداً للتحقق من الالتفاف بدون اقتصاص');
    await expect(card).toContainText('مهمتان');
    await page.getByTestId('add-task-button').click();
    await page.getByTestId('task-title-2').fill('مهمة ثالثة لإلغائها والتحقق من العدد');
    await expect(card).toContainText('3 مهام');
    await page.getByTestId('task-item-2').getByRole('button', { name: /حذف/ }).click();
    await expect(card).toContainText('مهمتان');
    await expect(card).not.toContainText('مهمة ثالثة لإلغائها');
    await page.getByTestId('hearing-decision-textarea').fill('تأجيل لتقديم المذكرات والمستندات');
    await expect(card).toContainText('تأجيل لتقديم المذكرات والمستندات');
    await expectNoPageOverflow(page);
    await page.screenshot({ path: artifactPath(testInfo, `b3-hearing-summary-${vp}.png`), fullPage: true });

    if (vp === 1440) {
      try {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '200%';
        });
        await expectNoPageOverflow(page);
        await page.screenshot({ path: artifactPath(testInfo, 'b3-hearing-summary-200pct.png'), fullPage: true });
      } finally {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '';
        });
      }

      // Use dedicated mutationHearingId so resultHearingId stays SCHEDULED for 768/390
      const savedNextDate = addCairoDays(cairoToday, 12);
      const savedDecisionText = 'تأجيل لتقديم المذكرات والمستندات';
      const initialSavedTaskTitle = `مهمة حفظ ${runId}`;
      const editedSavedTaskTitle = `مهمة حفظ محدثة ${runId}`;
      await page.goto(`/hearings/${mutationHearingId}/result`);
      await expectShellReady(page);
      await expect(page.getByTestId('presave-summary-banner')).toHaveCount(0);
      await page.getByTestId('hearing-decision-textarea').fill(savedDecisionText);
      await page.getByText('نعم، يوجد موعد قادم (تأجيل لتاريخ محدد)').click();
    await expect(page.getByRole('radio', { name: /نعم، يوجد موعد قادم/ })).toBeChecked();
      await page.getByTestId('next-hearing-date-input').fill(savedNextDate);
      await page.getByTestId('add-task-button').click();
      await page.getByTestId('task-title-0').fill(initialSavedTaskTitle);
      await expect(page.getByTestId('presave-summary-banner')).toContainText(initialSavedTaskTitle);
      await page.getByTestId('task-title-0').fill(editedSavedTaskTitle);
      await expect(page.getByTestId('presave-summary-banner')).toContainText(editedSavedTaskTitle);
      await expect(page.getByTestId('presave-summary-banner')).not.toContainText(initialSavedTaskTitle);

      let aborted = false;
      await page.route(`**/api/scheduling/hearings/${mutationHearingId}/result`, async (route) => {
        if (!aborted) {
          aborted = true;
          await route.abort('failed');
          return;
        }
        await route.continue();
      });
      await page.getByTestId('save-hearing-result-btn').click();
      await expect(page.getByTestId('uncertainty-error-banner')).toBeVisible();
      await expect(page.getByTestId('uncertainty-error-banner')).not.toContainText('عدم يقين');
      await page.unroute(`**/api/scheduling/hearings/${mutationHearingId}/result`);
      await page.getByTestId('record-result-retry-btn').click();
      await expect(page.getByTestId('save-success-banner')).toBeVisible();

      const prisma = getPrismaClient();
      const saved = await prisma.hearing.findUniqueOrThrow({ where: { id: mutationHearingId } });
      expect(saved.status).toBe('COMPLETED');
      const rev1 = await prisma.hearingResult.findFirstOrThrow({
        where: { hearingId: mutationHearingId, revision: 1 },
      });
      expect(rev1.decisionText).toBe(savedDecisionText);

      const followUpHearing = await prisma.hearing.findFirst({
        where: {
          proceedingId,
          hearingDate: new Date(`${savedNextDate}T00:00:00.000Z`),
          id: { not: mutationHearingId },
        },
      });
      expect(followUpHearing).not.toBeNull();
      expect(followUpHearing?.hearingTime).toBeNull();
      expect(followUpHearing?.status).toBe('SCHEDULED');

      const followUpTask = await prisma.task.findFirst({
        where: { matterId, title: editedSavedTaskTitle },
      });
      expect(followUpTask).not.toBeNull();

      // Enter correction mode, confirm summary card omits next hearing/tasks, submit correction & verify DB revision 2
      const correctionReasonText = 'تصحيح لفظي تجريبي';
      const correctedDecisionText = 'تأجيل لتقديم المذكرات الختامية والمستندات';
      await page.getByTestId('post-save-correct-result-button').click();
      await page.locator('#correction-reason').fill(correctionReasonText);
      await page.locator('#corrected-decision').fill(correctedDecisionText);
      const corrCard = page.getByTestId('correction-summary-banner');
      await expect(corrCard).toBeVisible();
      await expect(corrCard).not.toHaveAttribute('aria-live');
      await expect(corrCard).toContainText(correctionReasonText);
      await expect(corrCard).toContainText(correctedDecisionText);
      await expect(corrCard).not.toContainText('الجلسة القادمة');
      await expect(corrCard).not.toContainText('مهام المتابعة');
      await page.screenshot({ path: artifactPath(testInfo, 'b3-hearing-correction-1440.png'), fullPage: true });

      await page.getByTestId('save-correction-btn').click();
      await expect(page.getByText(/تم حفظ التصحيح بنجاح/)).toBeVisible();
      const rev2 = await prisma.hearingResult.findFirstOrThrow({
        where: { hearingId: mutationHearingId, revision: 2 },
      });
      expect(rev2.correctionReason).toBe(correctionReasonText);
      expect(rev2.decisionText).toBe(correctedDecisionText);
    }
  });

  test('B4: Consolidates ADR 0003 notices, hides SHA-256 behind disclosure, and removes everyday jargon @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const vp = testInfo.project.use.viewport?.width ?? 1440;
    await signInWithTotp(page, owner);

    await page.goto(`/documents?matterId=${matterId}`);
    await expectShellReady(page);
    await expect(page.getByTestId('documents-adr0003-banner')).toHaveCount(0);
    await expect(page.getByTestId('documents-safety-note')).toBeVisible();
    await expect(page.getByTestId(`document-scan-badge-${routineDocId}`)).toHaveCount(0);
    await expectNoPageOverflow(page);
    await page.screenshot({ path: artifactPath(testInfo, `b4-documents-list-${vp}.png`), fullPage: true });

    if (vp === 1440) {
      try {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '200%';
        });
        await expectNoPageOverflow(page);
        const filters = page.getByTestId('documents-filter-form');
        const controls = filters.locator('input[type="search"], select');
        await expect(controls).toHaveCount(4);
        const widthsFit = await controls.evaluateAll((fields) => fields.every((field) => {
          const grid = field.parentElement!.parentElement!;
          const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
          return field.getBoundingClientRect().width >= Math.min(grid.clientWidth, 18 * rem) - 1;
        }));
        expect(widthsFit).toBe(true);
        await expect(filters.getByText(`دعوى تجربة UXB ${runId}`, { exact: true })).toBeVisible();
        const search = page.getByTestId('documents-search-input');
        await search.focus();
        await page.keyboard.press('Tab');
        await expect(page.getByTestId('documents-type-filter')).toBeFocused();
        await page.screenshot({ path: artifactPath(testInfo, 'b4-documents-list-200pct.png'), fullPage: true });
      } finally {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '';
        });
      }
    }

    await page.goto(`/documents/${routineDocId}`);
    await expectShellReady(page);
    await expect(page.getByTestId('detail-scan-status-badge')).toContainText(UNSCANNED_POLICY_NOTICE_AR);
    await expect(page.getByTestId('detail-adr0003-notice')).toContainText(UNSCANNED_POLICY_NOTICE_AR);
    await expect(page.getByTestId('detail-sha256')).toBeHidden();
    await page.getByRole('button', { name: 'تفاصيل فنية للملف' }).first().click();
    await expect(page.getByTestId('detail-sha256')).toBeVisible();
    await page.screenshot({ path: artifactPath(testInfo, `b4-document-detail-${vp}.png`), fullPage: true });

    await page.goto(`/matters/${matterId}`);
    await expectShellReady(page);
    await expect(page.locator('main')).not.toContainText(UNSCANNED_POLICY_NOTICE_AR);

    await page.goto('/matters/new');
    await expectShellReady(page);
    await expect(page.locator('main')).not.toContainText('التوحيد اللغوي');

    await page.goto('/parties/new');
    await expectShellReady(page);
    await expect(page.locator('main')).not.toContainText('AES-256-GCM');

    await page.goto('/settings/operations');
    await expectShellReady(page);
    await expect(page.getByTestId('ops-scan-badge')).toContainText(UNSCANNED_POLICY_NOTICE_AR);
  });

  test('B2: Home labels recent, pinned and visited matters by kind @responsive @a11y', async ({ page }) => {
    const prisma = getPrismaClient();
    const kinds = [
      ['LITIGATION', 'قضايا ومنازعات'],
      ['CONSULTATION', 'استشارات قانونية'],
      ['CONTRACT', 'عقود وصياغة'],
      ['OTHER', 'أعمال أخرى'],
    ] as const;
    const rows: { id: string; title: string; label: string }[] = [];
    for (const [kind, label] of kinds) {
      const title = `ملف اختبار ${runId} ${kind}`;
      const { id } = await prisma.matter.create({
        data: {
          fileCode: `B-${runId}-${rows.length}`,
          title, titleNormalized: title.toLowerCase(), kind, status: 'ACTIVE',
          verificationStatus: 'VERIFIED', createdById: owner.id, updatedById: owner.id,
        },
      });
      createdMatterIds.push(id);
      rows.push({ id, title, label });
    }
    await signInWithTotp(page, owner);
    await page.goto('/');
    await expectShellReady(page);
    const panel = page.locator('#home-matters-tabpanel');
    const recentTab = page.getByTestId('home-matters-tab-recent');
    await recentTab.click();
    for (const row of rows) {
      const link = panel.locator(`a[href="/matters/${row.id}"]`);
      await expect(link.getByText(row.label, { exact: true })).toBeVisible();
    }
    const consultation = rows[1];
    await panel.getByRole('button', { name: `تثبيت ${consultation.title}`, exact: true }).click();
    await page.getByTestId('home-matters-tab-pinned').click();
    const pinned = page.getByTestId(`home-pinned-matter-${consultation.id}`);
    await expect(pinned.getByText(consultation.label, { exact: true })).toBeVisible();
    await expectNoPageOverflow(page);
    await pinned.getByRole('button').click();
    await expect(pinned).toHaveCount(0);
    await recentTab.click();
    const contract = rows[2];
    const contractLink = panel.locator(`a[href="/matters/${contract.id}"]`);
    await contractLink.click();
    await expect(page).toHaveURL(new RegExp(`/matters/${contract.id}(?:[?#]|$)`));
    await expect(page.getByRole('heading', { level: 1, name: contract.title, exact: true })).toBeVisible();
    await page.getByTestId('nav-link-home').filter({ visible: true }).click();
    await expect(recentTab).toBeVisible();
    await recentTab.click();
    await expect(panel.locator('a[href^="/matters/"]')).toHaveCount(1);
    await expect(contractLink.getByText(contract.label, { exact: true })).toBeVisible();
  });
});
