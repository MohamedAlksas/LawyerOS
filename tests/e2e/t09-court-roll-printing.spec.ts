import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import {
  addCairoDays,
  getCairoTodayDateString,
  getCairoWeekRange,
} from '@/lib/cairo-date';
import { closeDbPool } from '@/lib/db';
import { verifyPdfContent } from '../../ops/scripts/pdf-verify.mjs';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import {
  deleteT04Owner,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import {
  expectNoPageOverflow,
  expectShellReady,
  expectVisibleFocus,
  nextPaint,
  tabToTestId,
} from '../helpers/t04-layout';
import {
  expectNoSensitiveValues,
  expectSessionCookiesHardened,
  sensitiveNeedles,
  snapshotCookies,
  snapshotStorage,
} from '../helpers/t04-storage';
import { deleteAuditEventsForTest, deleteHearingResultsForTest } from '../helpers/test-db';

test.describe('T20 Court Roll Printing E2E', () => {
  const runId = randomUUID().slice(0, 6);
  const SECRET_ROLL_TOKEN = `E2E-ROLL-SEC-${runId}`;
  const SECRET_DECISION_TOKEN = `E2E-DEC-SEC-${runId}`;
  const SECRET_SUMMARY_TOKEN = `E2E-SUM-SEC-${runId}`;

  let owner: T04Owner;
  let courtAId: string;
  let courtAName: string;
  let courtBId: string;
  let courtBName: string;
  let emptyCourtId: string;

  let clientName: string;
  let opponentName: string;
  let matterTitle: string;

  let cairoToday: string;
  let tomorrow: string;
  let thisWeekStart: string;
  let thisWeekEnd: string;
  let nextWeekStart: string;
  let nextWeekEnd: string;

  let hTodayAId: string;
  let hTodayBId: string;
  let hTomorrowAId: string;
  let hNextWeekAId: string;
  let hUnreviewedAId: string;

  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];

  test.beforeAll(async () => {
    setupTestEncryptionKeys();
    const prisma = getPrismaClient();
    owner = await seedT04Owner({ label: `cr-${runId}`, name: `الأستاذ رول ${runId}` });

    cairoToday = getCairoTodayDateString();
    tomorrow = addCairoDays(cairoToday, 1);
    const thisWeek = getCairoWeekRange(cairoToday);
    thisWeekStart = thisWeek.startDate;
    thisWeekEnd = thisWeek.endDate;
    const nextWeek = getCairoWeekRange(addCairoDays(cairoToday, 7));
    nextWeekStart = nextWeek.startDate;
    nextWeekEnd = nextWeek.endDate;

    courtAName = `محكمة الرول الأولى ${runId}`;
    courtBName = `محكمة الرول الثانية ${runId}`;
    const courtA = await prisma.court.create({
      data: { name: courtAName, code: `CRA-${runId.toUpperCase()}`, isActive: true, createdById: owner.id, updatedById: owner.id },
    });
    const courtB = await prisma.court.create({
      data: { name: courtBName, code: `CRB-${runId.toUpperCase()}`, isActive: true, createdById: owner.id, updatedById: owner.id },
    });
    const emptyCourt = await prisma.court.create({
      data: { name: `محكمة رول خالية ${runId}`, code: `CRE-${runId.toUpperCase()}`, isActive: true, createdById: owner.id, updatedById: owner.id },
    });
    courtAId = courtA.id;
    courtBId = courtB.id;
    emptyCourtId = emptyCourt.id;
    createdCourtIds.push(courtAId, courtBId, emptyCourtId);

    clientName = `موكل رول اختبار ${runId}`;
    opponentName = `خصم رول اختبار ${runId}`;
    matterTitle = `قضية رول سرية ${runId}`;

    const clientParty = await prisma.party.create({
      data: { kind: 'PERSON', name: clientName, nameNormalized: clientName, createdById: owner.id, updatedById: owner.id },
    });
    const oppParty = await prisma.party.create({
      data: { kind: 'PERSON', name: opponentName, nameNormalized: opponentName, createdById: owner.id, updatedById: owner.id },
    });
    createdPartyIds.push(clientParty.id, oppParty.id);

    const matterA = await prisma.matter.create({
      data: {
        fileCode: `CR-E2E-A-${runId}`,
        title: matterTitle,
        titleNormalized: matterTitle,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdMatterIds.push(matterA.id);
    const mpClient = await prisma.matterParty.create({
      data: { matterId: matterA.id, partyId: clientParty.id, role: 'CLIENT', isPrimaryContact: true, createdById: owner.id, updatedById: owner.id },
    });
    const mpOpp = await prisma.matterParty.create({
      data: { matterId: matterA.id, partyId: oppParty.id, role: 'OPPONENT', isPrimaryContact: false, createdById: owner.id, updatedById: owner.id },
    });

    const procA = await prisma.proceeding.create({
      data: {
        matterId: matterA.id,
        courtId: courtAId,
        instance: 'FIRST_INSTANCE',
        registerType: 'مدني كلي',
        circuit: 'الدائرة الأولى',
        numberText: '0007',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await prisma.proceedingParty.createMany({
      data: [
        { proceedingId: procA.id, matterPartyId: mpClient.id, capacityText: 'مدعي', legalCapacity: 'PLAINTIFF', createdById: owner.id },
        { proceedingId: procA.id, matterPartyId: mpOpp.id, capacityText: 'مدعى عليه', legalCapacity: 'DEFENDANT', createdById: owner.id },
      ],
    });

    const hTodayA = await prisma.hearing.create({
      data: {
        proceedingId: procA.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '09:30',
        status: 'COMPLETED',
        rollNumber: SECRET_ROLL_TOKEN,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    hTodayAId = hTodayA.id;
    await prisma.hearingResult.create({
      data: {
        hearingId: hTodayA.id,
        decisionText: SECRET_DECISION_TOKEN,
        summary: SECRET_SUMMARY_TOKEN,
        nextDateDisposition: 'NONE',
        recordedAt: new Date(),
        revision: 1,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Tomorrow and next week on courtA
    const hTomA = await prisma.hearing.create({
      data: {
        proceedingId: procA.id,
        hearingDate: new Date(`${tomorrow}T00:00:00.000Z`),
        hearingTime: '10:00',
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    hTomorrowAId = hTomA.id;

    // On Fridays, tomorrow is also the first day of next week. Two unlinked
    // hearings on that date would correctly suppress the previous result.
    const nextWeekHearing = addCairoDays(nextWeekStart, 1);
    const hNextA = await prisma.hearing.create({
      data: {
        proceedingId: procA.id,
        hearingDate: new Date(`${nextWeekHearing}T00:00:00.000Z`),
        hearingTime: '11:00',
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    hNextWeekAId = hNextA.id;

    // Court B today hearing (must be excluded while filtered to courtA)
    const matterB = await prisma.matter.create({
      data: {
        fileCode: `CR-E2E-B-${runId}`,
        title: `قضية محكمة ثانية ${runId}`,
        titleNormalized: `قضية محكمة ثانية ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdMatterIds.push(matterB.id);
    const procB = await prisma.proceeding.create({
      data: {
        matterId: matterB.id,
        courtId: courtBId,
        instance: 'FIRST_INSTANCE',
        numberText: '0088',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const hTodayB = await prisma.hearing.create({
      data: {
        proceedingId: procB.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '12:00',
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    hTodayBId = hTodayB.id;

    // UNREVIEWED matter on courtA today to exercise review notices banner
    const matterUnrev = await prisma.matter.create({
      data: {
        fileCode: `CR-E2E-U-${runId}`,
        title: `قضية غير مراجعة ${runId}`,
        titleNormalized: `قضية غير مراجعة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'UNREVIEWED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdMatterIds.push(matterUnrev.id);
    const procUnrev = await prisma.proceeding.create({
      data: {
        matterId: matterUnrev.id,
        courtId: courtAId,
        instance: 'FIRST_INSTANCE',
        numberText: '0099',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const hUnrev = await prisma.hearing.create({
      data: {
        proceedingId: procUnrev.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    hUnreviewedAId = hUnrev.id;
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    await deleteHearingResultsForTest(prisma, { createdById: owner.id }).catch(() => {});
    await deleteAuditEventsForTest(prisma, { userId: owner.id }).catch(() => {});
    await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
    await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
    await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds }).catch(() => {});
    await deleteT04Owner(owner.id).catch(() => {});
    await closeDbPool().catch(() => {});
  });

  test('print and PDF use only applied dates and court, including native print media', async ({ page }) => {
    await page.addInitScript(() => {
      window.print = () => { document.body.dataset.printRequested = 'yes'; };
    });
    await signInWithTotp(page, owner);
    await page.goto('/agenda/court-roll?preset=TODAY');
    await expectShellReady(page);
    const print = page.getByTestId('court-roll-print-button');
    const pdf = page.getByTestId('court-roll-pdf-button');
    const from = page.getByTestId('court-roll-date-from');
    const to = page.getByTestId('court-roll-date-to');
    const apply = page.getByTestId('court-roll-apply-custom-button');
    const assertPending = async () => {
      await expect(page.getByTestId('court-roll-pending')).toBeVisible();
      await expect(print).toBeDisabled();
      await expect(pdf).toBeDisabled();
    };
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toBeVisible();
    await page.getByTestId('court-roll-preset-custom').click();
    await to.fill(tomorrow);
    await assertPending();
    await from.fill(tomorrow);
    await assertPending();
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByTestId('court-roll-sheet')).toBeHidden();
    await expect(page.getByTestId('court-roll-print-blocked')).toBeVisible();
    await page.emulateMedia({ media: 'screen' });
    await apply.click();
    await expect(page.getByTestId(`court-roll-row-${hTomorrowAId}`)).toBeVisible();
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toHaveCount(0);
    await from.fill(cairoToday);
    await assertPending();
    await from.fill(tomorrow);
    await expect(print).toBeEnabled();
    await to.fill(cairoToday);
    await page.getByTestId('court-roll-court-select').selectOption(courtAId);
    await expect(page.getByTestId('court-roll-date-error')).toBeVisible();
    await to.fill(tomorrow);
    await assertPending();
    await apply.click();
    await expect(print).toBeEnabled();
    const expected = { preset: 'CUSTOM', dateFrom: tomorrow, dateTo: tomorrow, courtId: courtAId };
    const [request] = await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/agenda/court-roll') && r.method() === 'POST'),
      print.click(),
    ]);
    expect(request.postDataJSON()).toMatchObject(expected);
    await expect(page.locator('body')).toHaveAttribute('data-print-requested', 'yes');
    const [download, exportRequest] = await Promise.all([
      page.waitForEvent('download'),
      page.waitForRequest(r => r.url().endsWith('/api/agenda/court-roll/pdf')),
      pdf.click(),
    ]);
    expect(exportRequest.postDataJSON()).toMatchObject(expected);
    expect(download.suggestedFilename()).toBe(`court-roll-${tomorrow}-${tomorrow}.pdf`);
    const result = verifyPdfContent(fs.readFileSync((await download.path())!), {
      expectedIdentifiers: ['0007', runId],
    });
    // The random fixture suffix can itself contain a case number.
    const caseText = result.normalizedText.replaceAll(runId.toLowerCase(), '');
    expect(caseText).not.toContain('0088');
    expect(caseText).not.toContain('0099');
  });

  test('Desktop journey: agenda entry, filter preservation, presets, validation, review notices, stale snapshot, print media, and PDF download', async ({
    page,
  }) => {
    const prisma = getPrismaClient();

    await page.addInitScript(() => {
      const w = window as unknown as { __courtRollPrintCount?: number };
      w.__courtRollPrintCount = 0;
      window.print = () => {
        w.__courtRollPrintCount = (w.__courtRollPrintCount ?? 0) + 1;
      };
    });

    await signInWithTotp(page, owner);

    const startAgendaUrl = `/agenda?view=week&anchorDate=${cairoToday}&courtId=${courtAId}&types=HEARING`;
    await page.goto(startAgendaUrl);
    await expectShellReady(page);
    const rollLink = page.getByTestId('agenda-court-roll-button');
    await expect(rollLink).toBeVisible();
    const dateBox = await page.getByTestId('agenda-date-input').boundingBox();
    const rollBox = await rollLink.boundingBox();
    if (!dateBox || !rollBox) throw new Error('Missing agenda date or roll control');
    expect(rollBox.x + rollBox.width).toBeLessThan(dateBox.x);
    expect(Math.abs(rollBox.y - dateBox.y)).toBeLessThan(dateBox.height / 2);

    await page.getByTestId('agenda-next-period').focus();
    expect(await tabToTestId(page, 'agenda-court-roll-button', 3)).toBe(true);
    await expectVisibleFocus(page, rollLink);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/agenda\/court-roll\?/);
    await expect(page.getByTestId('court-roll-sheet')).toBeVisible();

    // Verify exact 8 RTL headings in order
    const headings = await page
      .getByTestId('court-roll-table')
      .locator('thead th')
      .allTextContents();
    expect(headings.map((h) => h.trim())).toEqual([
      'م',
      'المحكمة',
      'رقم الدعوى',
      'اسم الموكل وصفته',
      'الخصم وصفته',
      'الجلسة السابقة',
      'رول',
      'القرار',
    ]);

    // Verify scoped courtA row present, courtB row excluded, blank cols 7 & 8 empty, zero outcome leakage
    const rowA = page.getByTestId(`court-roll-row-${hTodayAId}`);
    await expect(rowA).toBeVisible();
    await expect(rowA).toContainText('0007 / 2026');
    await expect(rowA).toContainText(courtAName);
    await expect(rowA).toContainText(clientName);
    await expect(rowA).toContainText(opponentName);
    await expect(page.getByTestId(`court-roll-row-${hTodayBId}`)).toHaveCount(0);

    const rowACells = rowA.locator('td');
    await expect(rowACells).toHaveCount(8);
    expect((await rowACells.nth(5).textContent())?.trim() ?? '').toBe('أول جلسة');
    expect((await rowACells.nth(6).textContent())?.trim() ?? '').toBe('');
    expect((await rowACells.nth(7).textContent())?.trim() ?? '').toBe('');

    const rowAText = await rowA.innerText();
    for (const secret of [SECRET_ROLL_TOKEN, SECRET_DECISION_TOKEN, SECRET_SUMMARY_TOKEN]) {
      expect(rowAText).not.toContain(secret);
    }

    // Same proceeding's next-day hearing (when inside the current Sat-Fri week) shows today's summary ONLY in column 6
    const assertTomorrowRowIsolation = async () => {
      const rowTomorrow = page.getByTestId(`court-roll-row-${hTomorrowAId}`);
      await expect(rowTomorrow).toBeVisible();
      const rowTomorrowCells = rowTomorrow.locator('td');
      await expect(rowTomorrowCells).toHaveCount(8);
      for (let col = 0; col < 8; col += 1) {
        const cellText = (await rowTomorrowCells.nth(col).textContent())?.trim() ?? '';
        expect(cellText).not.toContain(SECRET_ROLL_TOKEN);
        expect(cellText).not.toContain(SECRET_DECISION_TOKEN);
        if (col === 5) {
          expect(cellText).toContain(SECRET_SUMMARY_TOKEN);
        } else {
          expect(cellText).not.toContain(SECRET_SUMMARY_TOKEN);
        }
        if (col === 6 || col === 7) {
          expect(cellText).toBe('');
        }
      }
    };
    if (tomorrow <= thisWeekEnd) {
      await assertTomorrowRowIsolation();
    }

    const sheetText = await page.getByTestId('court-roll-sheet').innerText();
    expect(sheetText).not.toContain(SECRET_ROLL_TOKEN);
    expect(sheetText).not.toContain(SECRET_DECISION_TOKEN);

    // Back link preserves exact prior /agenda URL and filters
    await page.getByTestId('court-roll-back-link').click();
    await expect(page).toHaveURL((u) => {
      return (
        u.pathname === '/agenda' &&
        u.searchParams.get('view') === 'week' &&
        u.searchParams.get('anchorDate') === cairoToday &&
        u.searchParams.get('courtId') === courtAId &&
        u.searchParams.get('types') === 'HEARING'
      );
    });

    // Return to court-roll for full preset, validation, stale, print, and PDF checks
    await page.getByTestId('agenda-court-roll-button').click();
    await expect(page.getByTestId('court-roll-workspace')).toBeVisible();

    // Presets
    await page.getByTestId('court-roll-preset-today').click();
    await expect(page.getByTestId('court-roll-preset-today')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toBeVisible();
    await expect(page.getByTestId('court-roll-review-notices')).toBeVisible();
    await expect(page.getByTestId(`court-roll-row-${hUnreviewedAId}`)).toBeVisible();

    await page.getByTestId('court-roll-preset-tomorrow').click();
    await expect(page.getByTestId('court-roll-preset-tomorrow')).toHaveAttribute('aria-pressed', 'true');
    await assertTomorrowRowIsolation();
    await expect(page.getByTestId(`court-roll-row-${hNextWeekAId}`)).toHaveCount(0);
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toHaveCount(0);

    await page.getByTestId('court-roll-preset-this-week').click();
    await expect(page.getByTestId('court-roll-preset-this-week')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toBeVisible();
    expect(thisWeekStart <= cairoToday && cairoToday <= thisWeekEnd).toBe(true);

    await page.getByTestId('court-roll-preset-next-week').click();
    await expect(page.getByTestId('court-roll-preset-next-week')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId(`court-roll-row-${hNextWeekAId}`)).toBeVisible();
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toHaveCount(0);
    expect(nextWeekStart <= nextWeekEnd).toBe(true);

    // Custom preset + inverted range validation error
    await page.getByTestId('court-roll-preset-custom').click();
    await expect(page.getByTestId('court-roll-pending')).toBeVisible();
    await page.getByTestId('court-roll-date-from').fill(nextWeekEnd);
    await page.getByTestId('court-roll-date-to').fill(cairoToday);
    await page.getByTestId('court-roll-apply-custom-button').click();

    const dateError = page.getByTestId('court-roll-date-error');
    await expect(dateError).toBeVisible();
    await expect(dateError).toHaveAttribute('role', 'alert');
    await expect(page.getByTestId('court-roll-date-from')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('court-roll-date-to')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('court-roll-print-button')).toBeDisabled();
    await expect(page.getByTestId('court-roll-pdf-button')).toBeDisabled();

    // Switch back to TODAY + test empty court filter + restore all courts
    await page.getByTestId('court-roll-preset-today').click();
    await expect(page.getByTestId('court-roll-date-error')).toHaveCount(0);

    await page.getByTestId('court-roll-court-select').selectOption(emptyCourtId);
    await expect(page.getByTestId('court-roll-empty-state')).toBeVisible();
    await expect(page.getByTestId('court-roll-print-button')).toBeDisabled();
    await expect(page.getByTestId('court-roll-pdf-button')).toBeDisabled();

    await page.getByTestId('court-roll-court-select').selectOption('');
    await expect(page.getByTestId(`court-roll-row-${hTodayAId}`)).toBeVisible();
    await expect(page.getByTestId(`court-roll-row-${hTodayBId}`)).toContainText(courtBName);
    await expect(page.getByTestId('court-roll-print-button')).toBeEnabled();

    const refreshFromStaleBanner = async () => {
      const [refreshRes] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes('/api/agenda/court-roll') &&
            !r.url().includes('/pdf') &&
            r.request().method() === 'POST'
        ),
        page.getByTestId('court-roll-snapshot-stale').getByRole('button', { name: 'تحديث المعاينة' }).click(),
      ]);
      expect(refreshRes.status()).toBe(200);
      await expect(page.getByTestId('court-roll-snapshot-stale')).toHaveCount(0);
      await expect(page.getByTestId('court-roll-loading')).toHaveCount(0);
      await expect(page.getByTestId('court-roll-sheet')).toBeVisible();
    };

    // Snapshot mismatch on Print button (real DB mutation blocks window.print)
    await prisma.hearing.update({
      where: { id: hTodayAId },
      data: { version: { increment: 1 }, courtHall: `قاعة ١ ${runId}` },
    });
    const [stalePrintRes] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/agenda/court-roll') && r.request().method() === 'POST'),
      page.getByTestId('court-roll-print-button').click(),
    ]);
    expect(stalePrintRes.status()).toBe(409);
    await expect(page.getByTestId('court-roll-snapshot-stale')).toBeVisible();
    await page.emulateMedia({ media: 'print' });
    try {
      await expect(page.getByTestId('court-roll-sheet')).toBeHidden();
      await expect(page.getByTestId('court-roll-print-blocked')).toBeVisible();
      const blocked = verifyPdfContent(await page.pdf({ format: 'A4', preferCSSPageSize: true }));
      expect(blocked.normalizedText).not.toContain('0007');
      expect(blocked.normalizedText).not.toContain(runId.toLowerCase());
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
    expect(
      await page.evaluate(() => (window as unknown as { __courtRollPrintCount?: number }).__courtRollPrintCount ?? 0)
    ).toBe(0);

    await refreshFromStaleBanner();

    // Snapshot mismatch on PDF button (real HTTP 409 SNAPSHOT_CHANGED)
    await prisma.hearing.update({
      where: { id: hTodayAId },
      data: { version: { increment: 1 }, courtHall: `قاعة ٢ ${runId}` },
    });
    const [stalePdfRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/agenda/court-roll/pdf') && r.request().method() === 'POST'),
      page.getByTestId('court-roll-pdf-button').click(),
    ]);
    expect(stalePdfRes.status()).toBe(409);
    await expect(page.getByTestId('court-roll-snapshot-stale')).toBeVisible();

    await refreshFromStaleBanner();

    // Fresh print revalidates and calls window.print() once
    await page.getByTestId('court-roll-print-button').click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __courtRollPrintCount?: number }).__courtRollPrintCount ?? 0)
      )
      .toBe(1);

    // @media print checks: chrome hidden, black-on-white, repeating thead, blank cols 7-8
    await page.emulateMedia({ media: 'print' });
    try {
      await expect(page.getByTestId('desktop-sidebar')).toBeHidden();
      await expect(page.getByTestId('court-roll-print-button')).toBeHidden();
      await expect(page.getByTestId('court-roll-back-link')).toBeHidden();
      await expect(page.getByTestId('court-roll-sheet')).toBeVisible();

      const printStyles = await page.evaluate(() => {
        const sheet = document.querySelector('[data-testid="court-roll-sheet"]');
        const thead = document.querySelector('[data-testid="court-roll-table"] thead');
        const ss = sheet ? getComputedStyle(sheet) : null;
        const ts = thead ? getComputedStyle(thead) : null;
        return {
          color: ss?.color,
          bg: ss?.backgroundColor,
          theadDisplay: ts?.display,
        };
      });
      expect(printStyles.color).toBe('rgb(0, 0, 0)');
      expect(printStyles.bg).toBe('rgb(255, 255, 255)');
      expect(printStyles.theadDisplay).toBe('table-header-group');
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }

    // Real PDF download & searchable content verification via ops/scripts/pdf-verify.mjs
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('court-roll-pdf-button').click(),
    ]);
    const downloadPath = await download.path();
    expect(downloadPath).toBeTruthy();
    const pdfBuf = fs.readFileSync(downloadPath!);
    expect(pdfBuf.subarray(0, 4).toString('ascii')).toBe('%PDF');

    const verified = verifyPdfContent(pdfBuf, {
      expectedIdentifiers: ['0007', '0088', '0099', runId],
      expectedArabicTokens: [
        'محكمة الرول',
        'الأولى',
        'الثانية',
        'موكل رول اختبار',
        'خصم رول اختبار',
      ],
    });
    // Confirm each full court name stays contiguous in logical, full-reversed, or 2-line wrapped visual order (with optional LTR runId between lines)
    const reverseChars = (s: string) => s.split('').reverse().join('');
    const compactPdfText = verified.normalizedText.replace(/\s+/g, '');
    const runIdLower = runId.toLowerCase();
    for (const ordinal of ['الأولى', 'الثانية'] as const) {
      const prefix = 'محكمةالرول';
      const validForms = [
        prefix + ordinal,
        reverseChars(prefix + ordinal),
        reverseChars(prefix) + runIdLower + reverseChars(ordinal),
        reverseChars(prefix) + reverseChars(ordinal),
      ];
      expect(
        validForms.some((form) => compactPdfText.includes(form)),
        `Expected wrapped court name "محكمة الرول ${ordinal}" in one of ${validForms.join(' | ')}`
      ).toBe(true);
    }
    // TODAY-only PDF must not contain today's own roll number, decision text, or summary
    expect(verified.text).not.toContain(SECRET_ROLL_TOKEN);
    expect(verified.text).not.toContain(SECRET_DECISION_TOKEN);
    expect(verified.text).not.toContain(SECRET_SUMMARY_TOKEN);
    expect(verified.normalizedText).not.toContain(SECRET_ROLL_TOKEN);
    expect(verified.normalizedText).not.toContain(SECRET_DECISION_TOKEN);
    expect(verified.normalizedText).not.toContain(SECRET_SUMMARY_TOKEN);
  });

  test('Responsive 320/390/768/1440, 200% zoom, keyboard focus, and storage/SW privacy @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const startWidth = testInfo.project.use.viewport?.width ?? 1440;
    await signInWithTotp(page, owner);

    await page.goto('/agenda');
    await expectShellReady(page);
    if (startWidth < 1024) {
      const toolsToggle = page.getByTestId('agenda-tools-toggle');
      await expect(toolsToggle).toBeVisible();
      await toolsToggle.click();
      await expect(toolsToggle).toHaveAttribute('aria-expanded', 'true');
    }
    await page.getByTestId('agenda-court-roll-button').click();
    await expect(page.getByTestId('court-roll-workspace')).toBeVisible();
    await expect(page.getByTestId('court-roll-sheet')).toBeVisible();

    for (const vp of [
      { width: 320, height: 568 },
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(vp);
      await nextPaint(page);
      await expectNoPageOverflow(page);
    }

    // 200% text scaling reflow without horizontal document overflow
    await page.setViewportSize({ width: startWidth, height: 900 });
    const baselineFontSize = await page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    );
    await page.addStyleTag({
      content: `html { font-size: ${baselineFontSize * 2}px !important; }`,
    });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await nextPaint(page);
    await expectNoPageOverflow(page);

    // Keyboard navigation & visible focus outline
    await page.reload();
    await expectShellReady(page);
    await expect(page.getByTestId('court-roll-workspace')).toBeVisible();
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    const reachedPrint = await tabToTestId(page, 'court-roll-print-button', 40);
    expect(reachedPrint, 'court-roll-print-button must be reachable by Tab').toBe(true);
    await expectVisibleFocus(page, page.getByTestId('court-roll-print-button'));

    // Storage & Service Worker cache privacy
    const storage = await snapshotStorage(page);
    expect(storage.indexedDbErrors).toEqual([]);
    expect(storage.cacheErrors).toEqual([]);

    const rawCookies = await page.context().cookies();
    const rawSessionCookies = rawCookies
      .filter((c) => /session/i.test(c.name))
      .map((c) => ({ name: c.name, value: c.value }));
    expectSessionCookiesHardened(await snapshotCookies(page));

    const suspiciousKeys = [
      ...Object.keys(storage.localStorage),
      ...Object.keys(storage.sessionStorage),
    ].filter((key) =>
      /session|token|secret|password|mfa|totp|agenda|deadline|task|matter|client|court.?roll/i.test(key)
    );
    expect(suspiciousKeys).toEqual([]);

    const forbiddenCacheEntries = storage.caches.filter((entry) =>
      /\/(?:api\/)?agenda\/court-roll/i.test(entry.url)
    );
    expect(forbiddenCacheEntries).toEqual([]);

    expectNoSensitiveValues(storage, [
      ...sensitiveNeedles(owner, rawSessionCookies),
      { label: 'clientName', value: clientName },
      { label: 'opponentName', value: opponentName },
      { label: 'matterTitle', value: matterTitle },
      { label: 'secretRoll', value: SECRET_ROLL_TOKEN },
      { label: 'secretDecision', value: SECRET_DECISION_TOKEN },
    ]);
  });
});
