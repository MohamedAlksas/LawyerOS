import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import {
  approveFeeAgreement,
  receiveClientAdvance,
  recordMatterExpense,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { cleanupMatterFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures, createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { deleteT04Owner, seedT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';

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

test.describe('T20-C E2E: T13 Finance Searchable Matter & Party Pickers', () => {
  let owner: T04Owner;
  let runId = '';
  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  let oldestActiveMatterId = '';
  let oldestActiveFileCode = '';
  let client150Id = '';
  let client150Name = '';
  let client150MpId = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    setupTestEncryptionKeys();
    runId = crypto.randomUUID().slice(0, 6);
    owner = await seedT04Owner({ label: `t20c-t13-${runId}` });
    const actor = createSyntheticActor({
      id: owner.id,
      name: owner.name,
      email: owner.email,
      role: 'OWNER',
    });
    const prisma = getPrismaClient();
    const baseTime = Date.now() - 10 * 86_400_000;

    // Seed 255 parties (CL13-<runId>-001 .. CL13-<runId>-255)
    const partyRows = Array.from({ length: 255 }, (_, i) => {
      const id = crypto.randomUUID();
      createdPartyIds.push(id);
      const rank = String(i + 1).padStart(3, '0');
      const name =
        i === 149
          ? `CL13-${runId}-${rank} موكل مالي مئة وخمسون`
          : `CL13-${runId}-${rank} موكل مالي`;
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

    // Seed 255 active matters with staggered updatedAt (#255 is oldest active)
    const matterRows = Array.from({ length: 255 }, (_, i) => {
      const id = crypto.randomUUID();
      createdMatterIds.push(id);
      const rank = String(i + 1).padStart(3, '0');
      const fileCode = `MF-T20C-${runId}-${rank}`;
      const title =
        i === 254
          ? `ملف مالي أقدم ${runId}-255`
          : `ملف مالي ${runId}-${rank}`;
      if (i === 254) {
        oldestActiveMatterId = id;
        oldestActiveFileCode = fileCode;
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
      const partyId = i === 149 ? createdPartyIds[254]! : i === 254 ? client150Id : createdPartyIds[i]!;
      if (i === 254) client150MpId = id;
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

    // Seed fee 15,000 EGP + lawyer expense 1,200 EGP + client advance 2,000 EGP on oldestActiveMatterId
    const draft = await saveFeeAgreementDraft(actor, {
      matterId: oldestActiveMatterId,
      clientMatterPartyId: client150MpId,
      description: `اتفاق أتعاب أقدم ملف ${runId}`,
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t20c-t13-draft-${runId}`,
    });
    await approveFeeAgreement(actor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t20c-t13-approve-${runId}`,
    });
    await recordMatterExpense(actor, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: oldestActiveMatterId,
      clientMatterPartyId: client150MpId,
      expenseDate: '2026-12-02',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: `رسوم قضائية ${runId}`,
      totalAmountPiastres: '120000',
      fundingMode: 'LAWYER',
      idempotencyKey: `t20c-t13-exp-${runId}`,
    });
    await receiveClientAdvance(actor, {
      kind: 'ADVANCE_RECEIPT',
      matterId: oldestActiveMatterId,
      clientMatterPartyId: client150MpId,
      transactionDate: '2026-12-03',
      paymentMethod: 'BANK_TRANSFER',
      totalAmountPiastres: '200000',
      idempotencyKey: `t20c-t13-adv-${runId}`,
    });
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
    await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
    if (owner?.id) {
      await deleteT04Owner(owner.id).catch(() => {});
    }
    await closeDbPool().catch(() => {});
  });

  test('picks oldest active matter #255 & 150th client on unfiltered /finance, posts 5,000 EGP payment, verifies opening/mixed/statement pickers & direct URLs', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);
    await page.goto('/finance');

    // Immediate initialTotal hints visible on load with 255 seeded records
    await expect(page.getByTestId('pay-matter-select-hint')).toBeVisible();
    await expect(page.getByTestId('mixed-payer-select-hint')).toBeVisible();
    await expect(page.getByTestId('statement-party-select-hint')).toBeVisible();

    // 1. Unfiltered pay-matter-select finds #255 and loads open charge targets
    await page.getByTestId('pay-matter-select-search-toggle').click();
    await page.getByTestId('pay-matter-select-search-input').fill(oldestActiveFileCode);
    await page.getByTestId(`pay-matter-select-option-${oldestActiveMatterId}`).click();
    await expect(page.getByTestId('pay-matter-select')).toHaveValue(oldestActiveMatterId);
    await expect(page.getByTestId('allocation-amount-0')).toBeVisible();

    // Post 5,000 EGP fee collection -> fees due 10,000, expenses due 1,200, advance available 2,000
    await page.getByTestId('pay-amount-egp-input').fill('5000');
    await page.getByTestId('allocation-amount-0').fill('5000');
    await page.getByTestId('submit-payment-button').click();
    const receiptDialog = page.getByTestId('finance-receipt-dialog');
    await expect(receiptDialog).toBeVisible();
    await expect(page.getByTestId('receipt-amount')).toContainText('5,000 ج.م.');
    await page.getByTestId('close-receipt-dialog-button').click();
    await expect(receiptDialog).toBeHidden();

    // 2. Verify opening-matter-select finds #255
    await page.getByTestId('opening-matter-select-search-toggle').click();
    await page.getByTestId('opening-matter-select-search-input').fill(oldestActiveFileCode);
    await page.getByTestId(`opening-matter-select-option-${oldestActiveMatterId}`).click();
    await expect(page.getByTestId('opening-matter-select')).toHaveValue(oldestActiveMatterId);

    // 3. Verify mixed-payer-select finds 150th party & mixed-row-matter-0 finds #255 and loads open target
    await page.getByTestId('mixed-payer-select-search-toggle').click();
    await page.getByTestId('mixed-payer-select-search-input').fill(`CL13-${runId}-150`);
    await page.getByTestId(`mixed-payer-select-option-${client150Id}`).click();
    await expect(page.getByTestId('mixed-payer-select')).toHaveValue(client150Id);

    await page.getByTestId('mixed-row-matter-0-search-toggle').click();
    await page.getByTestId('mixed-row-matter-0-search-input').fill(oldestActiveFileCode);
    await page.getByTestId(`mixed-row-matter-0-option-${oldestActiveMatterId}`).click();
    await expect(page.getByTestId('mixed-row-matter-0')).toHaveValue(oldestActiveMatterId);
    await expect(page.getByTestId('mixed-row-target-0')).toBeVisible();
    await expect(page.getByTestId('mixed-row-target-0')).toContainText('10,000');

    // 4. Verify statement-party-select finds 150th client and loads statement
    await page.getByTestId('statement-party-select-search-toggle').click();
    await page.getByTestId('statement-party-select-search-input').fill(`CL13-${runId}-150`);
    await page.getByTestId(`statement-party-select-option-${client150Id}`).click();
    const stmt = page.getByTestId('client-statement-summary');
    await expect(stmt).toBeVisible();
    await expect(stmt).toContainText(client150Name);
    await expect(stmt).toContainText('10,000 ج.م.');
    await expect(stmt).toContainText('1,200 ج.م.');
    await expect(stmt).toContainText('2,000 ج.م.');

    // 5. Direct URL /finance?matterId=<oldestActive>
    await page.goto(`/finance?matterId=${oldestActiveMatterId}`);
    await expect(page.getByTestId('fees-due-value')).toContainText('10,000 ج.م.');
    await expect(page.getByTestId('expenses-due-value')).toContainText('1,200 ج.م.');
    await expect(page.getByTestId('advances-available-value')).toContainText('2,000 ج.م.');

    // 6. Direct URL /finance?partyId=<client150>
    await page.goto(`/finance?partyId=${client150Id}`);
    await expect(page.getByTestId('statement-party-select')).toHaveValue(client150Id);
    await expect(page.getByTestId('client-statement-summary')).toBeVisible();
    await expect(page.getByTestId('client-statement-summary')).toContainText('10,000 ج.م.');
  });

  test('keyboard RTL navigation, role=status, mobile 390 overflow, and light/dark themes on /finance @responsive @a11y', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);
    await page.goto('/finance');

    const toggleBtn = page.getByTestId('pay-matter-select-search-toggle');
    // The server-rendered form is hidden until the session check unlocks the shell.
    const matterSelect = page.getByTestId('pay-matter-select');
    await expect(page.getByTestId('protected-view-lock')).toHaveCount(0);
    await expect(matterSelect).toBeVisible();
    await matterSelect.focus();
    await expect(matterSelect).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(toggleBtn).toBeFocused();
    await expect.poll(() => toggleBtn.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await page.keyboard.press('Enter');
    const searchInput = page.getByTestId('pay-matter-select-search-input');
    await expect(searchInput).toBeFocused();
    await expect.poll(() => searchInput.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await expect(page.getByTestId('pay-matter-select-status')).toHaveAttribute('role', 'status');
    await expect(page.getByTestId('pay-matter-select-status')).toContainText('صفحة 1');

    await toggleThemeAndAssert(page);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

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

    await searchInput.press('ArrowDown');
    await searchInput.press('ArrowUp');
    await searchInput.press('ArrowDown');
    await searchInput.press('Enter');
    await expect(page.getByTestId('pay-matter-select-panel')).toHaveCount(0);
    await expect(page.getByTestId('pay-matter-select')).not.toHaveValue('');

    await page.getByTestId('pay-matter-select-search-toggle').click();
    await page.getByTestId('pay-matter-select-search-input').press('Escape');
    await expect(page.getByTestId('pay-matter-select-panel')).toHaveCount(0);
  });
});
