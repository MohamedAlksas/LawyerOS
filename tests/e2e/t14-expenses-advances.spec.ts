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
  tabToTestId,
} from '../helpers/t04-layout';
import {
  expectNoSensitiveValues,
  sensitiveNeedles,
  snapshotStorage,
} from '../helpers/t04-storage';

test.describe('T14 E2E: Reimbursable Matter Expenses & Client Advances (S11 RTL)', () => {
  let owner: T04Owner;
  let matterId: string;
  let readyDocId: string;
  let partyId: string;

  test.beforeEach(async () => {
    setupTestEncryptionKeys();
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t14-${suffix}` });
    const ownerId = owner.id;
    const actor = createSyntheticActor({ id: ownerId, email: owner.email, name: owner.name });

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل مصاريف T14 ${suffix}`,
        nameNormalized: `موكل مصاريف t14 ${suffix}`,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    partyId = party.id;

    const matter = await prisma.matter.create({
      data: {
        fileCode: `M-2026-E14-${suffix}`,
        title: `قضية مصاريف وعُهد ${suffix}`,
        titleNormalized: `قضية مصاريف وعهد ${suffix}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    matterId = matter.id;

    const mp = await prisma.matterParty.create({
      data: {
        matterId: matter.id,
        partyId: party.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const doc = await prisma.document.create({
      data: {
        matterId: matter.id,
        title: 'إيصال محضرين رسمي',
        titleNormalized: 'ايصال محضرين رسمي',
        documentType: 'RECEIPT_COPY',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const dv = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNumber: 1,
        objectKey: `test/t14-e2e/${doc.id}/v1.pdf`,
        originalFilename: 'bailiff.pdf',
        sizeBytes: 1024,
        uploadStatus: 'READY',
        scanStatus: 'NOT_SCANNED_POLICY',
        createdById: ownerId,
      },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: dv.id } });
    readyDocId = doc.id;

    // Seed 15,000 fees + 5,000 collected so fees due = 10,000
    const draft = await saveFeeAgreementDraft(actor, {
      matterId: matter.id,
      clientMatterPartyId: mp.id,
      description: 'أتعاب الدعوى الأساسية',
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t14-e2e-ag-${suffix}`,
    });
    const approved = await approveFeeAgreement(actor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t14-e2e-app-${suffix}`,
    });
    await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId: matter.id,
      clientMatterPartyId: mp.id,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '500000' }],
      idempotencyKey: `t14-e2e-pay-${suffix}`,
    });
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    if (matterId) {
      await cleanupMatterFixtures(prisma, [matterId]);
    }
    if (partyId) {
      await prisma.party.deleteMany({ where: { id: partyId } });
    }
    if (owner?.id) {
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await deleteAuditEventsForTest(prisma, { userId: owner.id });
      await deleteT04Owner(owner.id);
    }
  });

  test.afterAll(async () => {
    await closeDbPool();
  });

  test('T14-TC-01..03 & T14-TC-05: lawyer expense, reimbursement, advance receipt/spend, mixed funding with evidence, no office expense', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);

    await expect(page.getByTestId('finance-card-fees')).toContainText('مفعّل');
    await expect(page.getByTestId('finance-card-expenses')).toContainText('مفعّل');
    await expect(page.getByTestId('finance-card-advances')).toContainText('مفعّل');
    await expect(page.getByTestId('finance-card-cash')).toBeVisible();
    await expect(page.getByTestId('fees-due-value')).toContainText('10,000');

    // T14-TC-05: Verify no office operating expense categories exist in UI
    await page.getByTestId('toggle-record-expense-button').click();
    const categoryText = await page.getByTestId('exp-category-select').innerText();
    expect(categoryText).not.toContain('إيجار');
    expect(categoryText).not.toContain('إنترنت');

    // T14-TC-01: Record 1,200 lawyer-funded expense
    await page.getByTestId('exp-funding-lawyer').check();
    await page.getByTestId('exp-amount-input').fill('1200');
    await page.getByTestId('exp-desc-input').fill('رسوم إقامة دعوى التحدي');
    await page.getByTestId('submit-record-expense-button').click();
    await expect(page.getByTestId('expenses-due-value')).toContainText('1,200');
    await expect(page.getByTestId('fees-due-value')).toContainText('10,000');

    // Reimburse 1,200
    await page.getByTestId('toggle-reimburse-expense-button').click();
    await page.getByTestId('reimb-amount-input').fill('1200');
    await page.locator('[data-testid^="reimb-alloc-input-"]').first().fill('1200');
    await page.getByTestId('submit-reimburse-expense-button').click();
    await expect(page.getByTestId('finance-receipt-dialog')).toBeVisible();
    await page.getByTestId('close-receipt-dialog-button').click();
    await expect(page.getByTestId('expenses-due-value')).toContainText('0');
    await expect(page.getByTestId('fees-collected-value')).toContainText('5,000');

    // T14-TC-02: Receive 2,000 advance then spend 700
    await page.getByTestId('toggle-receive-advance-button').click();
    await page.getByTestId('adv-amount-input').fill('2000');
    await page.getByTestId('submit-receive-advance-button').click();
    await expect(page.getByTestId('finance-receipt-dialog')).toBeVisible();
    await page.getByTestId('close-receipt-dialog-button').click();
    await expect(page.getByTestId('advances-available-value')).toContainText('2,000');

    await page.getByTestId('toggle-record-expense-button').click();
    await page.getByTestId('exp-funding-advance').check();
    await page.getByTestId('exp-amount-input').fill('700');
    await page.getByTestId('exp-desc-input').fill('أمانة خبير حسابي');
    await page.getByTestId('submit-record-expense-button').click();
    await expect(page.getByTestId('advances-available-value')).toContainText('1,300');
    await expect(page.getByTestId('expenses-due-value')).toContainText('0');

    // T14-TC-03: Mixed funding 900 (400 advance + 500 lawyer) with READY evidence
    await page.getByTestId('toggle-record-expense-button').click();
    await page.getByTestId('exp-funding-mixed').check();
    await page.getByTestId('exp-amount-input').fill('900');
    await page.getByTestId('exp-adv-part-input').fill('400');
    await page.getByTestId('exp-law-part-input').fill('500');
    await page.getByTestId('exp-desc-input').fill('إعلان محضرين مختلط');
    await page.getByTestId('exp-evidence-select').selectOption(readyDocId);
    await page.getByTestId('submit-record-expense-button').click();
    await expect(page.getByTestId('advances-available-value')).toContainText('900');
    await expect(page.getByTestId('expenses-due-value')).toContainText('500');
    await expect(page.locator(`[href="/documents/${readyDocId}"]`).first()).toBeVisible();

    // Explicit ADVANCE_TO_FEE UI flow: blocked without checkbox + reason, succeeds when confirmed
    await page.getByTestId('toggle-advance-to-fee-button').click();
    await page.getByTestId('atf-amount-input').fill('400');
    await page.locator('[data-testid^="atf-alloc-input-"]').first().fill('400');
    await page.getByTestId('submit-advance-to-fee-button').click();
    await expect(page.getByTestId('advance-to-fee-form')).toBeVisible();
    await expect(page.getByTestId('advances-available-value')).toContainText('900');

    await page.getByTestId('atf-reason-input').fill('موافقة الموكل الصريحة على تسوية جزء من الأتعاب');
    await page.getByTestId('atf-confirm-checkbox').check();
    await page.getByTestId('submit-advance-to-fee-button').click();
    await expect(page.getByTestId('advances-available-value')).toContainText('500');
    await expect(page.getByTestId('fees-due-value')).toContainText('9,600');
    await expect(page.getByTestId('fees-from-advance-value')).toContainText('400');
    await expect(page.getByTestId('fees-collected-value')).toContainText('5,000');

    // Verify Matter Finance tab (/matters/[id] -> tab-finance) displays the 4 separated summary cards
    await page.goto(`/matters/${matterId}`);
    await page.getByTestId('tab-finance').click();
    await expect(page.getByTestId('finance-card-fees')).toBeVisible();
    await expect(page.getByTestId('finance-card-expenses')).toBeVisible();
    await expect(page.getByTestId('finance-card-advances')).toBeVisible();
    await expect(page.getByTestId('finance-card-cash')).toBeVisible();
    await expect(page.getByTestId('expenses-advances-section')).toBeVisible();

    const storageSnap = await snapshotStorage(page);
    const cookies = await page.context().cookies();
    expectNoSensitiveValues(storageSnap, [
      ...sensitiveNeedles(owner, cookies),
      { label: 'expense description 1', value: 'رسوم إقامة دعوى التحدي' },
      { label: 'expense description 2', value: 'إعلان محضرين مختلط' },
    ]);

    const shot = await page.screenshot({ fullPage: true });
    await testInfo.attach('t14-finance-desktop-1440', { body: shot, contentType: 'image/png' });
  });

  test('T14-TC-07 @responsive @a11y: 4 separate summary cards, touch targets, keyboard nav, storage privacy, and 200% zoom without horizontal overflow', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto(`/finance?matterId=${matterId}`);

    await expect(page.getByTestId('finance-card-fees')).toBeVisible();
    await expect(page.getByTestId('finance-card-expenses')).toBeVisible();
    await expect(page.getByTestId('finance-card-advances')).toBeVisible();
    await expect(page.getByTestId('finance-card-cash')).toBeVisible();

    // Touch target checks (>= 44px) on key T14 controls
    await expectTouchTarget(page.getByTestId('toggle-record-expense-button'));
    await expectTouchTarget(page.getByTestId('toggle-receive-advance-button'));
    await expectTouchTarget(page.getByTestId('toggle-reimburse-expense-button'));
    await expectTouchTarget(page.getByTestId('toggle-advance-to-fee-button'));

    await page.getByTestId('toggle-record-expense-button').click();
    await expectTouchTarget(page.getByTestId('exp-client-select'));
    await expectTouchTarget(page.getByTestId('exp-category-select'));
    await expectTouchTarget(page.getByTestId('exp-amount-input'));
    await expectTouchTarget(page.getByTestId('submit-record-expense-button'));

    const vp = page.viewportSize();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);

    // Keyboard Tab focus & visible focus check from start of main landmark
    await page.getByTestId('main-content').focus();
    const tabbed = await tabToTestId(page, 'toggle-record-expense-button', 30);
    expect(tabbed).toBe(true);
    await expectVisibleFocus(page, page.getByTestId('toggle-record-expense-button'));

    const storageSnap = await snapshotStorage(page);
    const cookies = await page.context().cookies();
    expectNoSensitiveValues(storageSnap, sensitiveNeedles(owner, cookies));

    // 200% text zoom check
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const overflowZoom = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2
    );
    expect(overflowZoom).toBe(false);

    const shot = await page.screenshot({ fullPage: true });
    await testInfo.attach(`t14-responsive-${vp?.width ?? 'unknown'}`, {
      body: shot,
      contentType: 'image/png',
    });
  });
});

