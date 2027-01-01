import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import {
  approveFeeAgreement,
  postTransaction,
  receiveClientAdvance,
  recordMatterExpense,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures, createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { deleteT04Owner, seedT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { expectNoSensitiveValues, sensitiveNeedles, snapshotStorage } from '../helpers/t04-storage';

async function toggleThemeAndAssert(page: Page): Promise<void> {
  const toggle = page.getByTestId('appearance-toggle');
  await expect(toggle).toBeVisible();
  const snapshotTheme = () =>
    page.evaluate(() => {
      const style = getComputedStyle(document.body);
      return {
        theme: document.documentElement.dataset.diwanTheme ?? 'light',
        color: style.color,
        backgroundColor: style.backgroundColor,
      };
    });
  const initial = await snapshotTheme();
  await toggle.click();
  await expect.poll(snapshotTheme).not.toEqual(initial);
  const toggled = await snapshotTheme();
  expect(toggled.theme).toBe(initial.theme === 'dark' ? 'light' : 'dark');
  expect(
    toggled.color !== initial.color || toggled.backgroundColor !== initial.backgroundColor,
    'Theme toggle must change computed body color or backgroundColor'
  ).toBe(true);
  await toggle.click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.diwanTheme ?? 'light')).toBe(initial.theme);
}

test.describe('T20-C E2E: T16 Reports Searchable Pickers (110 Matters, 110 Courts, 160 Clients, 55 Receipts)', () => {
  let owner: T04Owner;
  let runId = '';
  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];
  let matter110Id = '';
  let matter110FileCode = '';
  let matter110Title = '';
  let court105Id = '';
  let court105Name = '';
  let client150Id = '';
  let client150Name = '';
  let client150MpId = '';
  let receipt55Id = '';
  let receipt55Number = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    setupTestEncryptionKeys();
    runId = crypto.randomUUID().slice(0, 6);
    owner = await seedT04Owner({ label: `t20c-t16-${runId}` });
    const actor = createSyntheticActor({
      id: owner.id,
      name: owner.name,
      email: owner.email,
      role: 'OWNER',
    });
    const prisma = getPrismaClient();
    const baseTime = Date.now() - 10 * 86_400_000;

    // 1. Seed 110 active courts
    const courtRows = Array.from({ length: 110 }, (_, i) => {
      const id = crypto.randomUUID();
      createdCourtIds.push(id);
      const rank = String(i + 1).padStart(3, '0');
      const name = `CT16-${runId}-${rank} محكمة تقارير ${rank}`;
      if (i === 104) {
        court105Id = id;
        court105Name = name;
      }
      return {
        id,
        name,
        nameNormalized: normalizeArabicText(name),
        code: `R${runId.slice(0, 2)}${rank}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      };
    });
    await prisma.court.createMany({ data: courtRows });

    // 2. Seed 160 alphabetical clients (CL16-<runId>-001..160)
    const partyRows = Array.from({ length: 160 }, (_, i) => {
      const id = crypto.randomUUID();
      createdPartyIds.push(id);
      const rank = String(i + 1).padStart(3, '0');
      const name =
        i === 149
          ? `CL16-${runId}-${rank} موكل تقارير مئة وخمسون`
          : `CL16-${runId}-${rank} موكل تقارير`;
      if (i === 149) {
        client150Id = id;
        client150Name = name;
      }
      return {
        id,
        kind: 'PERSON' as const,
        name,
        nameNormalized: normalizeArabicText(name),
        updatedAt: new Date(baseTime - i * 60_000),
        createdById: owner.id,
        updatedById: owner.id,
      };
    });
    await prisma.party.createMany({ data: partyRows });

    // 3. Seed 110 active matters (#110 oldest)
    const matterRows = Array.from({ length: 110 }, (_, i) => {
      const id = crypto.randomUUID();
      createdMatterIds.push(id);
      const rank = String(i + 1).padStart(3, '0');
      const fileCode = `MR-T20C-${runId}-${rank}`;
      const title =
        i === 109
          ? `ملف تقارير أقدم ${runId}-110`
          : `ملف تقارير ${runId}-${rank}`;
      if (i === 109) {
        matter110Id = id;
        matter110FileCode = fileCode;
        matter110Title = title;
      }
      return {
        id,
        fileCode,
        title,
        titleNormalized: normalizeArabicText(title),
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        updatedAt: new Date(baseTime - i * 60_000),
        createdById: owner.id,
        updatedById: owner.id,
      };
    });
    await prisma.matter.createMany({ data: matterRows });
    const archivedId = crypto.randomUUID();
    await prisma.matter.create({
      data: {
        ...matterRows[0], id: archivedId, fileCode: `ARC-${runId}`,
        status: 'ARCHIVED', archivedAt: new Date(),
      },
    });
    await prisma.$executeRawUnsafe(
      `UPDATE public."matter" AS m
       SET "updatedAt" = v.ts::timestamptz
       FROM unnest($1::text[], $2::text[]) AS v(id, ts)
       WHERE m."id" = v.id`,
      matterRows.map((m) => m.id),
      matterRows.map((m) => m.updatedAt.toISOString())
    );

    const mpRows = createdMatterIds.map((matterId, i) => {
      const id = crypto.randomUUID();
      const partyId = i === 109 ? client150Id : createdPartyIds[i]!;
      if (i === 109) client150MpId = id;
      return {
        id,
        matterId,
        partyId,
        role: 'CLIENT' as const,
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      };
    });
    await prisma.matterParty.createMany({ data: mpRows });

    createdMatterIds.push(archivedId);
    // 4. Financial postings on matter110 / client150:
    //    Fee 15,000 - Payment 5,000 = 10,000; Expense 1,200; Advance 2,000 - Spend 700 = 1,300
    const draft = await saveFeeAgreementDraft(actor, {
      matterId: matter110Id,
      clientMatterPartyId: client150MpId,
      description: `اتفاق تقارير ${runId}`,
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t20c-t16-draft-${runId}`,
    });
    const approved = await approveFeeAgreement(actor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t20c-t16-app-${runId}`,
    });
    const feePay = await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId: matter110Id,
      clientMatterPartyId: client150MpId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      description: `تحصيل تقارير ${runId}`,
      allocations: [{ feeChargeId: approved.charges[0]!.id, amountPiastres: '500000' }],
      idempotencyKey: `t20c-t16-pay-${runId}`,
    });
    if ('receipt' in feePay && feePay.receipt) {
      receipt55Id = feePay.receipt.id;
      receipt55Number = feePay.receipt.receiptNumber;
    }

    await recordMatterExpense(actor, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: matter110Id,
      clientMatterPartyId: client150MpId,
      expenseDate: '2026-12-03',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: `مصروف تقارير ${runId}`,
      totalAmountPiastres: '120000',
      fundingMode: 'LAWYER',
      idempotencyKey: `t20c-t16-exp-${runId}`,
    });
    await receiveClientAdvance(actor, {
      kind: 'ADVANCE_RECEIPT',
      matterId: matter110Id,
      clientMatterPartyId: client150MpId,
      transactionDate: '2026-12-04',
      paymentMethod: 'BANK_TRANSFER',
      totalAmountPiastres: '200000',
      idempotencyKey: `t20c-t16-adv-${runId}`,
    });
    await recordMatterExpense(actor, {
      kind: 'ADVANCE_SPEND',
      matterId: matter110Id,
      clientMatterPartyId: client150MpId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'EXPERT_FEES',
      description: `صرف مقدم تقارير ${runId}`,
      totalAmountPiastres: '70000',
      idempotencyKey: `t20c-t16-spend-${runId}`,
    });

    // Seed 53 extra advance receipts on filler matter #001 => total 55 receipts!
    const fillerMatterId = createdMatterIds[0]!;
    const fillerMpId = mpRows[0]!.id;
    for (let i = 0; i < 53; i++) {
      await receiveClientAdvance(actor, {
        kind: 'ADVANCE_RECEIPT',
        matterId: fillerMatterId,
        clientMatterPartyId: fillerMpId,
        transactionDate: '2026-12-05',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500',
        description: `إيصال تعبئة تقارير ${runId}-${String(i + 1).padStart(2, '0')}`,
        idempotencyKey: `t20c-t16-fill-${runId}-${i}`,
      });
    }
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
    await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
    await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds }).catch(() => {});
    if (owner?.id) {
      await deleteT04Owner(owner.id).catch(() => {});
    }
    await closeDbPool().catch(() => {});
  });

  test('picks 150th client (reconciling 10,000 / 1,200 / 1,300), matter #110, court #105, receipt #55, and direct URL', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);
    await page.goto('/reports');

    // 1. CLIENT_STATEMENT for 150th alphabetical client
    await page.getByTestId('report-type-CLIENT_STATEMENT').click();
    await page.getByTestId('filter-party-id-search-toggle').click();
    await page.getByTestId('filter-party-id-search-input').fill(`CL16-${runId}-150`);
    await page.getByTestId(`filter-party-id-option-${client150Id}`).click();
    await expect(page.getByTestId('filter-party-id')).toHaveValue(client150Id);
    await page.getByTestId('preview-report-button').click();

    const preview = page.getByTestId('report-preview-panel');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('10,000.00 ج.م.');
    await expect(preview).toContainText('1,200.00 ج.م.');
    await expect(preview).toContainText('1,300.00 ج.م.');

    // 2. MATTER_SUMMARY picker finds matter #110
    await page.getByTestId('report-type-MATTER_SUMMARY').click();
    await page.getByTestId('filter-matter-id-search-toggle').click();
    await page.getByTestId('filter-matter-id-search-input').fill(matter110FileCode);
    await page.getByTestId(`filter-matter-id-option-${matter110Id}`).click();
    await expect(page.getByTestId('filter-matter-id')).toHaveValue(matter110Id);

    // 3. HEARING_LIST picker finds court #105
    await page.getByTestId('report-type-HEARING_LIST').click();
    await expect(page.getByTestId('filter-matter-id')).toHaveValue(matter110Id);
    await page.getByTestId('filter-court-id-search-toggle').click();
    await page.getByTestId('filter-court-id-search-input').fill(`CT16-${runId}-105`);
    await page.getByTestId(`filter-court-id-option-${court105Id}`).click();
    await expect(page.getByTestId('filter-court-id')).toHaveValue(court105Id);
    await expect(page.getByTestId('filter-court-id')).toContainText(court105Name);

    // 4. ADMINISTRATIVE_RECEIPT picker finds receipt #55
    await page.getByTestId('report-type-ADMINISTRATIVE_RECEIPT').click();
    await page.getByTestId('filter-receipt-id-search-toggle').click();
    await page.getByTestId('filter-receipt-id-search-input').fill(receipt55Number);
    await page.getByTestId(`filter-receipt-id-option-${receipt55Id}`).click();
    await expect(page.getByTestId('filter-receipt-id')).toHaveValue(receipt55Id);
    // Leaving an all-matters report must drop archived filters and pinned options.
    const archived = await getPrismaClient().matter.findFirstOrThrow({ where: { fileCode: `ARC-${runId}` } });
    await page.goto(`/reports?reportType=MATTER_SUMMARY&matterId=${archived.id}`);
    const filter = page.getByTestId('filter-matter-id');
    await expect(filter).toHaveValue(archived.id);
    await page.getByTestId('report-type-HEARING_LIST').click();
    await expect(filter).toHaveValue('');
    await expect(filter.locator(`option[value="${archived.id}"]`)).toHaveCount(0);
    await page.getByTestId('report-type-MATTER_SUMMARY').click();
    await expect(filter.locator(`option[value="${archived.id}"]`)).toHaveCount(1);

    // 5. Direct URL deep-link for 150th client statement
    await page.goto(`/reports?reportType=CLIENT_STATEMENT&partyId=${client150Id}`);
    await expect(page.getByTestId('filter-party-id')).toHaveValue(client150Id);
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toBeVisible();
    await expect(page.getByTestId('report-preview-panel')).toContainText('10,000.00 ج.م.');
    await expect(page.getByTestId('report-preview-panel')).toContainText('1,200.00 ج.م.');
    await expect(page.getByTestId('report-preview-panel')).toContainText('1,300.00 ج.م.');
  });

  test('keyboard RTL navigation, 200% zoom & 390px overflow, light/dark themes, and storage privacy on /reports @responsive @a11y', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);
    await page.goto('/reports');

    await page.getByTestId('report-type-CLIENT_STATEMENT').click();
    const toggleBtn = page.getByTestId('filter-party-id-search-toggle');
    await page.getByTestId('filter-party-id').focus();
    await page.keyboard.press('Tab');
    await expect(toggleBtn).toBeFocused();
    await expect.poll(() => toggleBtn.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await page.keyboard.press('Enter');
    const searchInput = page.getByTestId('filter-party-id-search-input');
    await expect(searchInput).toBeFocused();
    await expect.poll(() => searchInput.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await expect(page.getByTestId('filter-party-id-status')).toHaveAttribute('role', 'status');
    await expect(page.getByTestId('filter-party-id-status')).toContainText('صفحة 1');

    await toggleThemeAndAssert(page);

    // Base viewport overflow check
    const baseOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(baseOverflow).toBeLessThanOrEqual(1);

    // 200% text scaling reflow check
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const zoomOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(zoomOverflow).toBeLessThanOrEqual(2);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    // Keyboard navigation & Escape isolation
    await searchInput.press('ArrowDown');
    await searchInput.press('ArrowUp');
    await searchInput.press('ArrowDown');
    await searchInput.press('Enter');
    await expect(page.getByTestId('filter-party-id-panel')).toHaveCount(0);
    await expect(page.getByTestId('filter-party-id')).not.toHaveValue('');

    await page.getByTestId('filter-party-id-search-toggle').click();
    await page.getByTestId('filter-party-id-search-input').press('Escape');
    await expect(page.getByTestId('filter-party-id-panel')).toHaveCount(0);

    // Storage privacy check: zero confidential client/matter/session strings in localStorage / sessionStorage / IndexedDB / CacheStorage
    const snapshot = await snapshotStorage(page);
    const cookies = await page.context().cookies();
    const needles = [
      ...sensitiveNeedles(owner, cookies.map((c) => ({ name: c.name, value: c.value }))),
      { label: 'client150 name', value: client150Name },
      { label: 'matter110 title', value: matter110Title },
      { label: 'receipt55 number', value: receipt55Number },
    ];
    expectNoSensitiveValues(snapshot, needles);
  });
});
