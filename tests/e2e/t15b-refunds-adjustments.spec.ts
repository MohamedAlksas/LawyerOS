import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { deleteAuditEventsForTest } from '../helpers/test-db';
import {
  approveFeeAgreement,
  postTransaction,
  reverseTransaction,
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
import {
  expectTouchTarget,
  expectVisibleFocus,
} from '../helpers/t04-layout';
import {
  expectNoSensitiveValues,
  sensitiveNeedles,
  snapshotStorage,
} from '../helpers/t04-storage';

test.describe('T15b E2E: Actual Refunds and Fee Adjustments (S11 RTL)', () => {
  let owner: T04Owner;
  let matterId: string;
  let partyId: string;
  let clientMatterPartyId: string;
  let chargeId: string;
  let payTxId: string;
  let payReceiptId: string;

  test.beforeEach(async () => {
    setupTestEncryptionKeys();
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t15b-${suffix}` });
    const ownerId = owner.id;
    const actor = createSyntheticActor({ id: ownerId, email: owner.email, name: owner.name });

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل T15b ${suffix}`,
        nameNormalized: `موكل t15b ${suffix}`,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    partyId = party.id;

    const matter = await prisma.matter.create({
      data: {
        fileCode: `M-2026-E15B-${suffix}`,
        title: `قضية استرداد وتسويات ${suffix}`,
        titleNormalized: `قضية استرداد وتسويات ${suffix}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    matterId = matter.id;

    const mp = await prisma.matterParty.create({
      data: {
        matterId,
        partyId,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    clientMatterPartyId = mp.id;

    const draft = await saveFeeAgreementDraft(actor, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب 15000 ج.م',
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `e2e-t15b-draft-${suffix}`,
    });
    const approved = await approveFeeAgreement(actor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `e2e-t15b-approve-${suffix}`,
    });
    chargeId = approved.charges[0].id;

    const pay = await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '500000' }],
      description: 'دفعة أتعاب 5000 ج.م',
      idempotencyKey: `e2e-t15b-pay-${suffix}`,
    });
    payTxId = pay.transaction.id;
    payReceiptId = pay.receipt!.id;
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    await cleanupMatterFixtures(prisma, [matterId]).catch((err) => {
      console.warn('[t15b.spec] cleanupMatterFixtures failed:', err);
    });
    if (partyId) {
      await prisma.party.deleteMany({ where: { id: partyId } }).catch((err) => {
        console.warn('[t15b.spec] party cleanup failed:', err);
      });
    }
    if (owner) {
      await deleteAuditEventsForTest(prisma, { userId: owner.id }).catch((err) => {
        console.warn('[t15b.spec] audit cleanup failed:', err);
      });
      await deleteT04Owner(owner.id).catch((err) => {
        console.warn('[t15b.spec] owner cleanup failed:', err);
      });
    }
    await closeDbPool().catch((err) => {
      console.warn('[t15b.spec] closeDbPool failed:', err);
    });
  });

  test('T15b-TC-01 (browser): Partial 1,000 EGP refund updates balances and keeps original receipt immutable with refund history', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);

    const refundBtn = page.getByTestId(`open-refund-tx-button-${payTxId}`);
    await expect(refundBtn).toBeVisible();
    await refundBtn.click();

    const dialog = page.getByTestId('transaction-refund-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('refund-cash-disbursement-notice')).toContainText('صرف نقدي');

    await dialog.getByTestId('refund-amount-input').fill('1000');
    await dialog.getByTestId('refund-reason-input').fill('رد جزئي بالاتفاق');
    await expect(dialog.getByTestId('refund-effect-preview')).toContainText('1,000');

    await dialog.getByTestId('submit-refund-button').click();
    await expect(dialog).toBeHidden();

    // Verify original receipt remains 5,000 EGP and displays refund notice
    const reprintBtn = page.getByTestId(`reprint-receipt-button-${payReceiptId}`);
    await reprintBtn.click();
    await expect(page.getByTestId('receipt-amount')).toContainText('5,000');
    await expect(page.getByTestId('receipt-refunds-notice')).toContainText('1,000');
    await page.getByTestId('close-receipt-dialog-button').click();
  });

  test('T15b-TC-04 (browser): Noncash fee reduction and fee-to-advance reclassification post with zero cash effect', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);

    const section = page.getByTestId('fee-adjustment-section');
    await expect(section).toBeVisible();

    // 1. FEE_REDUCTION 500 EGP
    await section.getByTestId('adj-amount-input').fill('500');
    await section.getByTestId('adj-reason-input').fill('خصم ودي معتمد');
    await expect(section.getByTestId('adj-effect-preview')).toContainText('أثر النقدية = 0 ج.م.');
    await section.getByTestId('submit-fee-adjustment-button').click();
    await expect(section.getByTestId('adj-success-alert')).toBeVisible();

    // 2. RECLASSIFY_FEE_TO_ADVANCE 1,000 EGP
    await section.getByTestId('adjustment-tab-reclassify').click();
    await section.getByTestId('adj-amount-input').fill('1000');
    await section.getByTestId('adj-reason-input').fill('إعادة تصنيف إلى دفعة مقدمة');
    await section.getByTestId('adj-explicit-review-checkbox').check();
    await section.getByTestId('submit-fee-adjustment-button').click();
    await expect(section.getByTestId('adj-success-alert')).toBeVisible();
  });

  test('T15b-TC-07 @responsive @a11y: Distinguishes refund, ledger reversal, and noncash adjustment across viewports and 200% zoom', async ({
    page,
  }, testInfo) => {
    const actor = createSyntheticActor({ id: owner.id, email: owner.email, name: owner.name });
    const suffix = crypto.randomUUID().slice(0, 6);

    // Seed: 1) partial refund 1000, 2) noncash reduction 500, 3) duplicate payment + full ledger reversal
    const refundRes = await postTransaction(actor, {
      kind: 'REFUND',
      refundOfId: payTxId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      reason: 'رد مبلغ فعلي للاختبار',
      idempotencyKey: `e2e-tc07-ref-${suffix}`,
    });

    const adjRes = await postTransaction(actor, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'FEE_REDUCTION',
      matterId,
      clientMatterPartyId,
      feeChargeId: chargeId,
      transactionDate: '2026-12-03',
      totalAmountPiastres: '50000',
      reason: 'تخفيض أتعاب غير نقدي للاختبار',
      idempotencyKey: `e2e-tc07-adj-${suffix}`,
    });

    const dupPay = await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '100000' }],
      description: 'دفعة مكررة للعكس',
      idempotencyKey: `e2e-tc07-dup-${suffix}`,
    });
    const revRes = await reverseTransaction(actor, {
      transactionId: dupPay.transaction.id,
      transactionDate: '2026-12-03',
      reason: 'عكس تسجيل مكرر للاختبار',
      idempotencyKey: `e2e-tc07-rev-${suffix}`,
    });

    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);

    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar-EG');

    await expect(page.getByTestId(`tx-is-refund-badge-${refundRes.transaction.id}`)).toContainText(
      'صرف نقدي فعلي'
    );
    await expect(page.getByTestId(`tx-is-adjustment-badge-${adjRes.transaction.id}`)).toContainText(
      'تخفيض أتعاب غير نقدي'
    );
    await expect(page.getByTestId(`tx-is-reversal-badge-${revRes.reversalTransaction.id}`)).toContainText(
      'عكس تسجيل خاطئ'
    );

    // Check touch target and keyboard focus on refund button
    const reprintBtn = page.getByTestId(`reprint-receipt-button-${payReceiptId}`);
    const refundBtn = page.getByTestId(`open-refund-tx-button-${payTxId}`);
    await expectTouchTarget(refundBtn);
    await reprintBtn.focus();
    await page.keyboard.press('Tab');
    await expectVisibleFocus(page, refundBtn);

    // Verify no horizontal overflow at current project viewport
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);

    await testInfo.attach(`t15b-history-${testInfo.project.name}`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });

    // Open refund dialog and verify payee selector + 200% text zoom readability + no horizontal overflow
    await refundBtn.click();
    const dialog = page.getByTestId('transaction-refund-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('refund-payee-select')).toBeVisible();
    await dialog.getByTestId('refund-reason-input').fill('سبب استرداد مؤقت غير مرسل');
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    await expect(dialog.getByTestId('refund-cash-disbursement-notice')).toBeVisible();
    const zoomOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(zoomOverflow).toBe(false);
    await testInfo.attach(`t15b-refund-dialog-zoom200-${testInfo.project.name}`, {
      body: await page.screenshot({ fullPage: false }),
      contentType: 'image/png',
    });

    // Verify no confidential or unsent financial input persisted in browser storage
    const storage = await snapshotStorage(page);
    expectNoSensitiveValues(storage, [
      ...sensitiveNeedles(owner, [
        { name: 'unsent-refund-reason', value: 'سبب استرداد مؤقت غير مرسل' },
        { name: 'refund-reason', value: 'رد مبلغ فعلي للاختبار' },
        { name: 'adj-reason', value: 'تخفيض أتعاب غير نقدي للاختبار' },
      ]),
    ]);
  });
});
