import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { deleteAuditEventsForTest } from '../helpers/test-db';
import {
  approveFeeAgreement,
  postTransaction,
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

test.describe('T15a E2E: Full Reversal of Erroneous Financial Records (S11 RTL)', () => {
  let owner: T04Owner;
  let matterId: string;
  let partyId: string;
  let dupTxId: string;
  let dupReceiptId: string;
  let origTxId: string;

  test.beforeEach(async () => {
    setupTestEncryptionKeys();
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t15a-${suffix}` });
    const ownerId = owner.id;
    const actor = createSyntheticActor({ id: ownerId, email: owner.email, name: owner.name });

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل عكس T15a ${suffix}`,
        nameNormalized: `موكل عكس t15a ${suffix}`,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    partyId = party.id;

    const matter = await prisma.matter.create({
      data: {
        fileCode: `M-2026-E15A-${suffix}`,
        title: `قضية عكس مالي ${suffix}`,
        titleNormalized: `قضية عكس مالي ${suffix}`,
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

    const draft = await saveFeeAgreementDraft(actor, {
      matterId,
      clientMatterPartyId: mp.id,
      description: 'اتفاق أتعاب 15000 ج.م',
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `e2e-draft-${suffix}`,
    });
    const approved = await approveFeeAgreement(actor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      idempotencyKey: `e2e-app-${suffix}`,
    });

    const p1 = await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: mp.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      description: 'تحصيل أول فعلي 5000',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '500000' }],
      idempotencyKey: `e2e-p1-${suffix}`,
    });
    origTxId = p1.transaction.id;

    const p2 = await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: mp.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      description: 'تحصيل مكرر بالخطأ 5000',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '500000' }],
      idempotencyKey: `e2e-p2-${suffix}`,
    });
    dupTxId = p2.transaction.id;
    dupReceiptId = p2.receipt!.id;
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    if (matterId) {
      await cleanupMatterFixtures(prisma, [matterId]).catch((err) => {
        console.warn('[t15a.spec] cleanupMatterFixtures failed:', err);
      });
    }
    if (partyId) {
      await prisma.party.deleteMany({ where: { id: partyId } }).catch((err) => {
        console.warn('[t15a.spec] party cleanup failed:', err);
      });
    }
    if (owner?.id) {
      await deleteAuditEventsForTest(prisma, { userId: owner.id }).catch((err) => {
        console.warn('[t15a.spec] audit cleanup failed:', err);
      });
      await deleteT04Owner(owner.id).catch((err) => {
        console.warn('[t15a.spec] owner cleanup failed:', err);
      });
    }
    await closeDbPool().catch((err) => {
      console.warn('[t15a.spec] closeDbPool failed:', err);
    });
  });

  test('T15a-TC-01 (browser): reverses duplicate 5,000 EGP receipt in S11 UI, shows reversed badge and receipt notice', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);
    await expect(page.getByTestId(`posted-tx-row-${dupTxId}`)).toBeVisible();

    const reverseBtn = page.getByTestId(`open-reverse-tx-button-${dupTxId}`);
    await expect(reverseBtn).toBeVisible();
    await reverseBtn.click();

    const dialog = page.getByTestId('transaction-reversal-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('reversal-ledger-only-notice')).toContainText('لا يصرف أموالاً فعلية');
    await expect(dialog.getByTestId('reversal-readonly-amount')).toContainText('5,000');
    await expect(dialog.getByTestId('reversal-effect-preview')).toBeVisible();

    await dialog.getByTestId('reversal-reason-input').fill('قيد مكرر بالخطأ في الواجهة');
    await dialog.getByTestId('confirm-reverse-tx-button').click();

    await expect(dialog).toBeHidden();
    await expect(page.getByTestId(`tx-reversed-badge-${dupTxId}`)).toBeVisible();
    await expect(page.getByTestId(`open-reverse-tx-button-${dupTxId}`)).toHaveCount(0);
    await expect(page.getByTestId(`posted-tx-row-${origTxId}`)).toBeVisible();

    // Open receipt of reversed transaction and verify immutable receipt + reversal notice
    await page.getByTestId(`reprint-receipt-button-${dupReceiptId}`).click();
    const receiptDialog = page.getByTestId('finance-receipt-dialog');
    await expect(receiptDialog).toBeVisible();
    await expect(receiptDialog.getByTestId('receipt-reversed-notice')).toContainText('قيد مكرر بالخطأ في الواجهة');
    await receiptDialog.getByTestId('close-receipt-dialog-button').click();

    await testInfo.attach('t15a-tc01-after-reversal', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
  });

  test('T15a-TC-06 (@responsive @a11y): reversal dialog is read-only full amount, accessible at 390/768/1440px and 200% zoom, with zero confidential storage', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);

    const reverseBtn = page.getByTestId(`open-reverse-tx-button-${dupTxId}`);
    await expectTouchTarget(reverseBtn);
    await reverseBtn.focus();
    await expectVisibleFocus(page, reverseBtn);
    await reverseBtn.click();

    const dialog = page.getByTestId('transaction-reversal-dialog');
    await expect(dialog).toBeVisible();

    // No partial amount input and no edit/delete or cash-disbursement control
    await expect(dialog.locator('input[name="amountPiastres"], input[name="partialAmount"]')).toHaveCount(0);
    await expect(dialog.getByText('رد مبلغ فعلي')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /حذف|تعديل/ })).toHaveCount(0);

    await expectTouchTarget(dialog.getByTestId('confirm-reverse-tx-button'));
    await expectTouchTarget(dialog.getByTestId('close-reversal-dialog-button'));

    // Check 200% text zoom on desktop/current viewport
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 2
    );
    expect(noOverflow).toBe(true);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    await testInfo.attach(`t15a-tc06-dialog-${testInfo.project.name}`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });

    const storage = await snapshotStorage(page);
    expectNoSensitiveValues(storage, [
      ...sensitiveNeedles(owner, [
        { name: 'dup-desc', value: 'تحصيل مكرر بالخطأ 5000' },
        { name: 'rev-reason', value: 'قيد مكرر بالخطأ' },
      ]),
    ]);
  });
});
