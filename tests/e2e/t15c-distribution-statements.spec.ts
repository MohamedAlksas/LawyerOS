import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { deleteAuditEventsForTest } from '../helpers/test-db';
import {
  approveFeeAgreement,
  postOpeningBalance,
  postTransaction,
  receiveClientAdvance,
  recordMatterExpense,
  reimburseMatterExpense,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import {
  createSyntheticActor,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import { cleanupMatterFixtures } from '../helpers/matter-test-helper';
import {
  deleteT04Owner,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { expectTouchTarget, expectVisibleFocus } from '../helpers/t04-layout';
import {
  expectNoSensitiveValues,
  sensitiveNeedles,
  snapshotStorage,
} from '../helpers/t04-storage';

test.describe('T15c E2E: Multi-Client Distribution, Statements & Opening Balances (S09/S11/S13 RTL)', () => {
  let owner: T04Owner;
  let matterSId: string;
  let matterTId: string;
  let partyAId: string;
  let partyBId: string;
  let payerPId: string;
  let cmpAId: string;
  let cmpBId: string;
  let chargeAId: string;

  test.beforeEach(async () => {
    setupTestEncryptionKeys();
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t15c-${suffix}` });
    const ownerId = owner.id;
    const actor = createSyntheticActor({ id: ownerId, email: owner.email, name: owner.name });

    const [partyA, partyB, payerP] = await Promise.all([
      prisma.party.create({
        data: {
          kind: 'PERSON',
          name: `موكل أ ${suffix}`,
          nameNormalized: `موكل ا ${suffix}`,
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
      prisma.party.create({
        data: {
          kind: 'PERSON',
          name: `موكل ب ${suffix}`,
          nameNormalized: `موكل ب ${suffix}`,
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
      prisma.party.create({
        data: {
          kind: 'PERSON',
          name: `دافع ثالث ${suffix}`,
          nameNormalized: `دافع ثالث ${suffix}`,
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
    ]);
    partyAId = partyA.id;
    partyBId = partyB.id;
    payerPId = payerP.id;

    const [matterS, matterT] = await Promise.all([
      prisma.matter.create({
        data: {
          fileCode: `M-2026-S-${suffix}`,
          title: `ملف س ${suffix}`,
          titleNormalized: `ملف س ${suffix}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
      prisma.matter.create({
        data: {
          fileCode: `M-2026-T-${suffix}`,
          title: `ملف ت ${suffix}`,
          titleNormalized: `ملف ت ${suffix}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
    ]);
    matterSId = matterS.id;
    matterTId = matterT.id;

    const [mpA, mpB] = await Promise.all([
      prisma.matterParty.create({
        data: {
          matterId: matterSId,
          partyId: partyAId,
          role: 'CLIENT',
          isPrimaryContact: true,
          billingEnabled: true,
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
      prisma.matterParty.create({
        data: {
          matterId: matterTId,
          partyId: partyBId,
          role: 'CLIENT',
          isPrimaryContact: true,
          billingEnabled: true,
          createdById: ownerId,
          updatedById: ownerId,
        },
      }),
    ]);
    cmpAId = mpA.id;
    cmpBId = mpB.id;

    const draftA = await saveFeeAgreementDraft(actor, {
      matterId: matterSId,
      clientMatterPartyId: cmpAId,
      description: `اتفاق أتعاب س ${suffix}`,
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15c-e2e-draft-${suffix}`,
    });
    const approvedA = await approveFeeAgreement(actor, {
      feeAgreementId: draftA.id,
      expectedVersion: draftA.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t15c-e2e-approve-${suffix}`,
    });
    chargeAId = approvedA.charges[0]!.id;
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    await deleteAuditEventsForTest(prisma, { userId: owner.id }).catch((err) => {
      console.warn('[t15c.spec] audit cleanup failed:', err);
    });
    await cleanupMatterFixtures(prisma, [matterSId, matterTId]).catch((err) => {
      console.warn('[t15c.spec] cleanupMatterFixtures failed:', err);
    });
    await prisma.party
      .deleteMany({ where: { id: { in: [partyAId, partyBId, payerPId].filter(Boolean) } } })
      .catch((err) => {
        console.warn('[t15c.spec] party cleanup failed:', err);
      });
    await deleteT04Owner(owner.id).catch((err) => {
      console.warn('[t15c.spec] owner cleanup failed:', err);
    });
    await closeDbPool().catch((err) => {
      console.warn('[t15c.spec] closeDbPool failed:', err);
    });
  });

  test('T15c-TC-01 & T15c-TC-07 @responsive @a11y: defaults to 1 client, adds second allocation deliberately, posts multi-client receipt and inspects statement at 1440/768/390 + 200% zoom', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto('/finance');

    const section = page.getByTestId('mixed-receipt-section');
    await expect(section).toBeVisible();
    await expect(page.getByTestId('mixed-dist-row-0')).toBeVisible();
    await expect(page.getByTestId('mixed-dist-row-1')).toHaveCount(0);

    // Keyboard Tab focus & touch target checks
    const addBtn = page.getByTestId('mixed-add-distribution-btn');
    await expectTouchTarget(addBtn);
    await expectTouchTarget(page.getByTestId('mixed-submit-btn'));
    await addBtn.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expectVisibleFocus(page, addBtn);

    // Deliberately add second distribution
    await addBtn.click();
    await expect(page.getByTestId('mixed-dist-row-1')).toBeVisible();

    await page.getByTestId('mixed-payer-select').selectOption(payerPId);
    await page.getByTestId('mixed-total-input').fill('3000');

    // Row 0: Matter S, Client A, Fee Charge, 2,000 EGP
    await page.getByTestId('mixed-row-matter-0').selectOption(matterSId);
    await page.getByTestId('mixed-row-client-0').selectOption(cmpAId);
    await page.getByTestId('mixed-row-kind-0').selectOption('FEE_CHARGE');
    await page.getByTestId('mixed-row-target-0').selectOption(chargeAId);
    await page.getByTestId('mixed-row-amount-0').fill('2000');

    // Row 1: Matter T, Client B, Client Advance, 1,000 EGP
    await page.getByTestId('mixed-row-matter-1').selectOption(matterTId);
    await page.getByTestId('mixed-row-client-1').selectOption(cmpBId);
    await page.getByTestId('mixed-row-kind-1').selectOption('CLIENT_ADVANCE');
    await page.getByTestId('mixed-row-amount-1').fill('1000');

    await expect(page.getByTestId('mixed-parity-summary')).toContainText('3,000');

    await page.getByTestId('mixed-submit-btn').click();

    const receiptDialog = page.getByTestId('receipt-distributions-list');
    await expect(receiptDialog).toBeVisible();
    await expect(receiptDialog).toContainText('2,000');
    await expect(receiptDialog).toContainText('1,000');

    const receiptShot = await page.screenshot({ fullPage: false });
    await testInfo.attach(`t15c-mixed-receipt-${testInfo.project.name}`, {
      body: receiptShot,
      contentType: 'image/png',
    });

    const closeReceiptBtn = page.getByTestId('close-receipt-dialog-button');
    await expect(closeReceiptBtn).toBeVisible({ timeout: 5000 });
    await closeReceiptBtn.click();

    // Check Client A statement via ?partyId=
    await page.goto(`/finance?partyId=${partyAId}`);
    await expect(page.getByTestId('finance-party-scope-banner')).toBeVisible();
    await expect(page.getByTestId('clear-party-scope-button')).toBeVisible();
    const stmt = page.getByTestId('client-statement-summary');
    await expect(stmt).toBeVisible();
    await expect(stmt).toContainText('13,000');

    // 200% zoom reflow check
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2
    );
    expect(hasOverflow).toBe(false);

    const stmtShot = await page.screenshot({ fullPage: true });
    await testInfo.attach(`t15c-statement-${testInfo.project.name}`, {
      body: stmtShot,
      contentType: 'image/png',
    });

    const storageSnap = await snapshotStorage(page);
    expectNoSensitiveValues(storageSnap, sensitiveNeedles(owner, []));
  });

  test('T15c-TC-05 & T15c-TC-06: reference scenario statement and archived matter unpaid fees remain visible', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const actor = createSyntheticActor({ id: owner.id, email: owner.email, name: owner.name });

    await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId: matterSId,
      clientMatterPartyId: cmpAId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: chargeAId, amountPiastres: '500000' }],
      idempotencyKey: `t15c-e2e-pay5k-${crypto.randomUUID()}`,
    });
    const exp = await recordMatterExpense(actor, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: matterSId,
      clientMatterPartyId: cmpAId,
      expenseDate: '2026-12-03',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم',
      totalAmountPiastres: '120000',
      fundingMode: 'LAWYER',
      reimbursable: true,
      idempotencyKey: `t15c-e2e-exp-${crypto.randomUUID()}`,
    });
    await reimburseMatterExpense(actor, {
      kind: 'EXPENSE_REIMBURSEMENT',
      matterId: matterSId,
      clientMatterPartyId: cmpAId,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '120000',
      allocations: [{ expenseId: exp.transaction.expenses[0]!.id, amountPiastres: '120000' }],
      idempotencyKey: `t15c-e2e-reimb-${crypto.randomUUID()}`,
    });
    await receiveClientAdvance(actor, {
      kind: 'ADVANCE_RECEIPT',
      matterId: matterSId,
      clientMatterPartyId: cmpAId,
      transactionDate: '2026-12-05',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      idempotencyKey: `t15c-e2e-adv-${crypto.randomUUID()}`,
    });
    await postTransaction(actor, {
      kind: 'ADVANCE_SPEND',
      matterId: matterSId,
      clientMatterPartyId: cmpAId,
      expenseDate: '2026-12-06',
      paymentMethod: 'CASH',
      category: 'EXPERT_FEES',
      description: 'خبرة',
      totalAmountPiastres: '70000',
      idempotencyKey: `t15c-e2e-spend-${crypto.randomUUID()}`,
    });

    // Archive Matter S with unpaid 10,000 EGP fees
    await prisma.matter.update({
      where: { id: matterSId },
      data: {
        status: 'ARCHIVED',
        archivedAt: new Date('2026-12-06T11:00:00Z'),
        archiveReason: 'إغلاق مهني مع بقاء الأتعاب مستحقة',
      },
    });

    await signInWithTotp(page, owner);
    await page.goto(`/finance?partyId=${partyAId}`);

    const stmt = page.getByTestId('client-statement-summary');
    await expect(stmt).toBeVisible();
    await expect(stmt).toContainText('10,000');
    await expect(stmt).toContainText('1,300');
    await expect(page.getByTestId('statement-archived-debt-notice')).toBeVisible();
    await expect(page.getByTestId(`statement-matter-archived-${matterSId}`)).toBeVisible();
  });

  test('T15c-Reg-01: opening-only fee balance is payable via standard fee payment form and statement-party-select loads consolidated statement', async ({
    page,
  }) => {
    const actor = createSyntheticActor({ id: owner.id, email: owner.email, name: owner.name });
    await postOpeningBalance(actor, {
      kind: 'OPENING_BALANCE',
      matterId: matterTId,
      clientMatterPartyId: cmpBId,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-ONLY-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '150000',
      idempotencyKey: `t15c-e2e-open-only-${crypto.randomUUID()}`,
    });

    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterTId}`);

    const form = page.getByTestId('fee-payment-form');
    await expect(form).toBeVisible();
    await expect(form.getByTestId('allocation-opening-amount-0')).toBeVisible();
    await form.getByTestId('pay-amount-egp-input').fill('500');
    await form.getByTestId('submit-payment-button').click();

    await expect(page.getByTestId('finance-receipt-dialog')).toBeVisible();
    await page.getByTestId('close-receipt-dialog-button').click();

    await page.goto('/finance');
    const partySelect = page.getByTestId('statement-party-select');
    await expect(partySelect).toBeVisible();
    await partySelect.selectOption(partyBId);
    const stmt = page.getByTestId('client-statement-summary');
    await expect(stmt).toBeVisible();
    await expect(stmt).toContainText('1,000');

    // Final-audit regression: on /finance?partyId=partyAId, adding a distribution row in MixedReceiptSection
    // for matterT (Client B) fetches matterT's open targets when isPartyScoped is active
    await page.goto(`/finance?partyId=${partyAId}`);
    const mixed = page.getByTestId('mixed-receipt-section');
    await expect(mixed).toBeVisible();
    await mixed.getByTestId('mixed-add-distribution-btn').click();
    await mixed.getByTestId('mixed-row-matter-1').selectOption(matterTId);
    await mixed.getByTestId('mixed-row-kind-1').selectOption('OPENING_FEE_LINE');
    await expect(mixed.getByTestId('mixed-row-target-1')).toContainText('1,000');
  });
});
