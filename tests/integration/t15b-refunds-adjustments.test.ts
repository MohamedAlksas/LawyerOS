import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import {
  AlreadyReversedError,
  ExcessAllocationError,
  FinanceValidationError,
  RefundCapacityExceededError,
  ReversalBlockedError,
  ScopeMismatchError,
  approveFeeAgreement,
  getClientStatement,
  getMatterFinanceSummary,
  getReceipt,
  getTransactionRefundPreview,
  getTransactionReversalPreview,
  postTransaction,
  receiveClientAdvance,
  recordMatterExpense,
  reverseTransaction,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { POST as transactionsPOST } from '@/app/api/finance/transactions/route';
import { GET as refundPreviewGET } from '@/app/api/finance/transactions/[id]/refund-preview/route';
import {
  createSyntheticActor,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import { createDedicatedTestDatabase } from '../helpers/test-db';

async function clearGlobalSingletons(): Promise<void> {
  const g = globalThis as Record<string, unknown> & {
    __lawoffice_prisma?: { $disconnect?: () => Promise<void> };
  };
  await g.__lawoffice_prisma?.$disconnect?.().catch(() => {});
  await closeDbPool().catch(() => {});
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

function runPrismaMigrateDeploy(dbUrl: string) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const res = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    throw new Error(`Prisma migrate deploy failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

function signSessionTokenCookie(token: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

describe('T15b Integration Tests: Actual Refunds and Fee Adjustments (PG + HTTP)', () => {
  let dedicated: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let owner: ReturnType<typeof createSyntheticActor>;
  let staffUserId = '';
  let trustedOrigin = '';
  let ownerCookie = '';
  let ownerCookie2 = '';
  let staffCookie = '';

  let prevTestDbUrl: string | undefined;

  const prevEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    NODE_ENV: process.env.NODE_ENV,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  };

  async function seedMatterWithClient(label: string) {
    const prisma = getPrismaClient();
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل ${label}`,
        nameNormalized: `موكل ${label}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const matter = await prisma.matter.create({
      data: {
        fileCode: `2026-T15B-${crypto.randomUUID().slice(0, 6)}`,
        title: `قضية ${label}`,
        titleNormalized: `قضية ${label}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const mp = await prisma.matterParty.create({
      data: {
        matterId: matter.id,
        partyId: party.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    return { partyId: party.id, matterId: matter.id, clientMatterPartyId: mp.id };
  }

  beforeAll(async () => {
    setupTestEncryptionKeys();
    dedicated = await createDedicatedTestDatabase(
      `t15b_refunds_${crypto.randomUUID().slice(0, 8)}_test`
    );
    await clearGlobalSingletons();
    prevTestDbUrl = process.env.TEST_DATABASE_URL;
    process.env.TEST_DATABASE_URL = dedicated.url;
    Reflect.set(process.env, 'NODE_ENV', 'test');
    process.env.BETTER_AUTH_SECRET = 't15b-test-secret-key-min-32-chars-long-12345';
    process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000';
    trustedOrigin = 'http://127.0.0.1:3000';
    getEnv(true);

    runPrismaMigrateDeploy(dedicated.url);

    const prisma = getPrismaClient();
    const ownerId = crypto.randomUUID();
    staffUserId = crypto.randomUUID();
    await prisma.user.createMany({
      data: [
        {
          id: ownerId,
          email: 'owner-t15b@lawoffice.test',
          name: 'مالك المكتب T15b',
          role: 'OWNER',
          emailVerified: true,
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
        {
          id: staffUserId,
          email: 'maint-t15b@lawoffice.test',
          name: 'مسؤول صيانة T15b',
          role: 'MAINTAINER',
          emailVerified: true,
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
      ],
    });
    await prisma.twoFactor.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          userId: ownerId,
          secret: 'synthetic-encrypted-secret',
          backupCodes: 'synthetic-backup-codes',
          verified: true,
        },
        {
          id: crypto.randomUUID(),
          userId: staffUserId,
          secret: 'synthetic-encrypted-secret',
          backupCodes: 'synthetic-backup-codes',
          verified: true,
        },
      ],
    });
    owner = createSyntheticActor({
      id: ownerId,
      email: 'owner-t15b@lawoffice.test',
      role: 'OWNER',
      name: 'مالك المكتب T15b',
    });

    const authSecret = getEnv().BETTER_AUTH_SECRET;
    await getAuth();

    const sess1Token = `t15b-owner-sess-1-${crypto.randomUUID()}`;
    const sess2Token = `t15b-owner-sess-2-${crypto.randomUUID()}`;
    const staffToken = `t15b-staff-sess-${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.session.createMany({
      data: [
        { id: crypto.randomUUID(), userId: owner.id, token: sess1Token, expiresAt, credentialVersion: 1 },
        { id: crypto.randomUUID(), userId: owner.id, token: sess2Token, expiresAt, credentialVersion: 1 },
        { id: crypto.randomUUID(), userId: staffUserId, token: staffToken, expiresAt, credentialVersion: 1 },
      ],
    });

    ownerCookie = signSessionTokenCookie(sess1Token, authSecret);
    ownerCookie2 = signSessionTokenCookie(sess2Token, authSecret);
    staffCookie = signSessionTokenCookie(staffToken, authSecret);
  }, 120000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (prevTestDbUrl !== undefined) {
      process.env.TEST_DATABASE_URL = prevTestDbUrl;
    } else {
      delete process.env.TEST_DATABASE_URL;
    }
    process.env.DATABASE_URL = prevEnv.DATABASE_URL;
    Reflect.set(process.env, 'NODE_ENV', prevEnv.NODE_ENV);
    process.env.BETTER_AUTH_SECRET = prevEnv.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_URL = prevEnv.BETTER_AUTH_URL;
    getEnv(true);
    await dedicated?.drop().catch(() => {});
  });

  it('T15b-TC-01: Fee payment 5,000 then partial refund 1,000 -> net cash 4,000, fees due 11,000, idempotent replay & immutable receipt', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('TC01');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب TC01',
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: 'tc01-draft',
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: 'tc01-approve',
    });
    const chargeId = approved.charges[0].id;

    const payment = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '500000' }],
      idempotencyKey: 'tc01-pay-5000',
    });

    const preview = await getTransactionRefundPreview(owner, payment.transaction.id);
    expect(preview.canRefund).toBe(true);
    expect(preview.refundableRemainingPiastres).toBe('500000');
    expect(preview.receiptNumber).toBe(payment.receipt!.receiptNumber);

    const refundPayload = {
      kind: 'REFUND' as const,
      refundOfId: payment.transaction.id,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH' as const,
      totalAmountPiastres: '100000',
      reason: 'رد جزئي بالاتفاق مع الموكل',
      idempotencyKey: 'tc01-refund-1000',
    };

    const ref1 = await postTransaction(owner, refundPayload);
    const ref2 = await postTransaction(owner, refundPayload);

    expect(ref1.receipt).toBeNull();
    expect(ref1.transaction.id).toBe(ref2.transaction.id);
    expect(ref1.transaction.kind).toBe('REFUND');
    expect(ref1.transaction.refundOfId).toBe(payment.transaction.id);
    expect(ref1.matterSummary.recordedCashNetPiastres).toBe('400000');
    expect(ref1.matterSummary.feesCashCollectedPiastres).toBe('400000');
    expect(ref1.matterSummary.feesDuePiastres).toBe('1100000');

    const refundRows = await prisma.moneyTransaction.findMany({
      where: { refundOfId: payment.transaction.id, kind: 'REFUND', status: 'POSTED' },
    });
    expect(refundRows).toHaveLength(1);

    const reversalRows = await prisma.moneyTransaction.findMany({
      where: { reversalOfId: payment.transaction.id, kind: 'REVERSAL', status: 'POSTED' },
    });
    expect(reversalRows).toHaveLength(0);

    const receiptAfter = await getReceipt(owner, payment.receipt!.id);
    expect(receiptAfter.amountPiastres).toBe('500000');
    expect(receiptAfter.isReversed).toBe(false);
    expect(receiptAfter.refundCount).toBe(1);
    expect(receiptAfter.refundedTotalPiastres).toBe('100000');

    const statement = await getClientStatement(owner, { matterId, clientMatterPartyId });
    expect(statement.reconciled).toBe(true);
    expect(statement.feesDuePiastres).toBe('1100000');
    expect(statement.recordedCashNetPiastres).toBe('400000');
  });

  it('T15b-TC-02: Advance 2,000 with 700 spent -> refund 400 leaves 900; 901 fails; source-level cap enforced even when other funds exist', async () => {
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('TC02');

    const adv1 = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-01',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      idempotencyKey: 'tc02-adv-1',
    });

    await postTransaction(owner, {
      kind: 'ADVANCE_SPEND',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-02',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم قضائية من العهدة',
      totalAmountPiastres: '70000',
      idempotencyKey: 'tc02-spend-700',
    });

    const ref400 = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: adv1.transaction.id,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '40000',
      reason: 'رد جزء من الدفعة المقدمة',
      idempotencyKey: 'tc02-refund-400',
    });

    expect(ref400.matterSummary.advanceAvailablePiastres).toBe('90000');
    expect(ref400.matterSummary.recordedCashNetPiastres).toBe('90000');
    expect(ref400.matterSummary.feesCashCollectedPiastres).toBe('0');

    // Attempt 901 EGP return against adv1 (only 900 EGP available)
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: adv1.transaction.id,
        transactionDate: '2026-12-04',
        paymentMethod: 'CASH',
        totalAmountPiastres: '90100',
        reason: 'محاولة رد زائدة',
        idempotencyKey: 'tc02-refund-901-fail',
      })
    ).rejects.toThrow(RefundCapacityExceededError);

    // Add a second 1,000 EGP advance receipt so total matter advance balance is 1,900 EGP
    await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      idempotencyKey: 'tc02-adv-2',
    });

    // Refunding 901 EGP against adv1 must STILL fail because adv1 only has 900 EGP remaining
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: adv1.transaction.id,
        transactionDate: '2026-12-05',
        paymentMethod: 'CASH',
        totalAmountPiastres: '90100',
        reason: 'محاولة تجاوز رصيد المصدر رغم وجود رصيد آخر',
        idempotencyKey: 'tc02-refund-source-cap-fail',
      })
    ).rejects.toThrow(RefundCapacityExceededError);
  });

  it('T15b-TC-03: Reimbursement refund 300 reopens expense debt by 300 without altering fee debt or collection', async () => {
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('TC03');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب TC03',
      totalAmountPiastres: '500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: 'tc03-draft',
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: 'tc03-approve',
    });

    await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '200000' }],
      idempotencyKey: 'tc03-fee-pay',
    });

    const exp = await recordMatterExpense(owner, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-02',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'مراسلات ومستندات',
      totalAmountPiastres: '120000',
      fundingMode: 'LAWYER',
      idempotencyKey: 'tc03-exp',
    });

    const reimb = await postTransaction(owner, {
      kind: 'EXPENSE_REIMBURSEMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '120000',
      allocations: [{ expenseId: exp.transaction.expenses[0].id, amountPiastres: '120000' }],
      idempotencyKey: 'tc03-reimb',
    });

    const ref300 = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: reimb.transaction.id,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '30000',
      reason: 'رد جزء من استرداد المصروف',
      idempotencyKey: 'tc03-refund-300',
    });

    expect(ref300.matterSummary.expensesDuePiastres).toBe('30000');
    expect(ref300.matterSummary.feesDuePiastres).toBe('300000');
    expect(ref300.matterSummary.feesCashCollectedPiastres).toBe('200000');
  });

  it('T15b-TC-04: Noncash FEE_REDUCTION (500 on 2,000) and RECLASSIFY_FEE_TO_ADVANCE (1,000) leave cash unchanged & allow advance spend', async () => {
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('TC04');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب TC04',
      totalAmountPiastres: '200000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: 'tc04-draft',
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: 'tc04-approve',
    });
    const chargeId = approved.charges[0].id;

    // 1. FEE_REDUCTION 500 EGP -> 1,500 EGP due, cash = 0
    const red = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'FEE_REDUCTION',
      matterId,
      clientMatterPartyId,
      feeChargeId: chargeId,
      transactionDate: '2026-12-02',
      totalAmountPiastres: '50000',
      reason: 'تخفيض ودي معتمد',
      idempotencyKey: 'tc04-red-500',
    });
    expect(red.receipt).toBeNull();
    expect(red.matterSummary.feesDuePiastres).toBe('150000');
    expect(red.matterSummary.recordedCashNetPiastres).toBe('0');

    // Exceeding remaining 1,500 EGP rejected
    await expect(
      postTransaction(owner, {
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId,
        clientMatterPartyId,
        feeChargeId: chargeId,
        transactionDate: '2026-12-02',
        totalAmountPiastres: '150100',
        reason: 'تخفيض زائد',
        idempotencyKey: 'tc04-red-excess',
      })
    ).rejects.toThrow(ExcessAllocationError);

    // 2. Collect 1,500 EGP, then reclassify 1,000 EGP to advance
    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '150000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '150000' }],
      idempotencyKey: 'tc04-pay-1500',
    });

    const reclass = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
      matterId,
      clientMatterPartyId,
      sourceTransactionId: pay.transaction.id,
      transactionDate: '2026-12-04',
      totalAmountPiastres: '100000',
      reason: 'إعادة تصنيف 1000 ج.م إلى دفعة مقدمة بناءً على مراجعة المحامي',
      explicitReviewConfirmed: true,
      idempotencyKey: 'tc04-reclass-1000',
    });

    expect(reclass.receipt).toBeNull();
    expect(reclass.matterSummary.feesDuePiastres).toBe('100000');
    expect(reclass.matterSummary.feesCashCollectedPiastres).toBe('50000');
    expect(reclass.matterSummary.advanceAvailablePiastres).toBe('100000');
    expect(reclass.matterSummary.recordedCashNetPiastres).toBe('150000');

    // Double-deduction prevention: only 500 EGP remains refundable on pay
    const payPreview = await getTransactionRefundPreview(owner, pay.transaction.id);
    expect(payPreview.refundableRemainingPiastres).toBe('50000');

    // Reclassified advance credit line is spendable via ADVANCE_SPEND (tests trg_advance_application_integrity)
    const spend = await postTransaction(owner, {
      kind: 'ADVANCE_SPEND',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-05',
      paymentMethod: 'CASH',
      category: 'EXPERT_FEES',
      description: 'سداد من الرصيد المعاد تصنيفه',
      totalAmountPiastres: '40000',
      idempotencyKey: 'tc04-spend-reclassified',
    });
    expect(spend.matterSummary.advanceAvailablePiastres).toBe('60000');
    expect(spend.matterSummary.recordedCashNetPiastres).toBe('110000');

    const stmt = await getClientStatement(owner, { matterId, clientMatterPartyId });
    expect(stmt.reconciled).toBe(true);
  });

  it('T15b-TC-05: Concurrent refund race (two 600 EGP on 1,000 EGP), invalid inputs, cross-client, already-reversed, and unauthorized HTTP', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('TC05-A');
    const other = await seedMatterWithClient('TC05-B');

    const adv = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-01',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      idempotencyKey: 'tc05-adv-1000',
    });

    // Race two 600 EGP refunds over HTTP with two distinct authorized sessions
    const makeRefundReq = (cookie: string, key: string) =>
      new NextRequest(`${trustedOrigin}/api/finance/transactions`, {
        method: 'POST',
        headers: {
          cookie,
          origin: trustedOrigin,
          host: '127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'REFUND',
          refundOfId: adv.transaction.id,
          transactionDate: '2026-12-02',
          paymentMethod: 'CASH',
          totalAmountPiastres: '60000',
          reason: 'سباق تزامن على الرد',
          idempotencyKey: key,
        }),
      });

    const [res1, res2] = await Promise.all([
      transactionsPOST(makeRefundReq(ownerCookie, 'tc05-race-1')),
      transactionsPOST(makeRefundReq(ownerCookie2, 'tc05-race-2')),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses[0]).toBe(200);
    expect(statuses[1]).toBe(409);

    const summaryAfterRace = await getMatterFinanceSummary(owner, matterId);
    expect(summaryAfterRace.advanceAvailablePiastres).toBe('40000');

    // Unauthorized staff preview + post rejected (403) with no side effects
    const staffPreviewRes = await refundPreviewGET(
      new NextRequest(`${trustedOrigin}/api/finance/transactions/${adv.transaction.id}/refund-preview`, {
        method: 'GET',
        headers: { cookie: staffCookie, host: '127.0.0.1:3000' },
      }),
      { params: Promise.resolve({ id: adv.transaction.id }) }
    );
    expect(staffPreviewRes.status).toBe(403);

    const staffPostRes = await transactionsPOST(makeRefundReq(staffCookie, 'tc05-staff-forbidden'));
    expect(staffPostRes.status).toBe(403);

    // Zero/negative/absent reason rejected
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: adv.transaction.id,
        transactionDate: '2026-12-02',
        paymentMethod: 'CASH',
        totalAmountPiastres: '0',
        reason: 'مبلغ صفر',
        idempotencyKey: 'tc05-zero',
      })
    ).rejects.toThrow(FinanceValidationError);

    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: adv.transaction.id,
        transactionDate: '2026-12-02',
        paymentMethod: 'CASH',
        totalAmountPiastres: '10000',
        reason: '   ',
        idempotencyKey: 'tc05-no-reason',
      })
    ).rejects.toThrow(FinanceValidationError);

    // Cross-client fee adjustment rejected
    const otherDraft = await saveFeeAgreementDraft(owner, {
      matterId: other.matterId,
      clientMatterPartyId: other.clientMatterPartyId,
      description: 'اتفاق ملف آخر',
      totalAmountPiastres: '100000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: 'tc05-other-draft',
    });
    const otherApproved = await approveFeeAgreement(owner, {
      feeAgreementId: otherDraft.id,
      expectedVersion: otherDraft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: 'tc05-other-approve',
    });

    await expect(
      postTransaction(owner, {
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId,
        clientMatterPartyId,
        feeChargeId: otherApproved.charges[0].id,
        transactionDate: '2026-12-02',
        totalAmountPiastres: '10000',
        reason: 'محاولة ربط عابر للملفات',
        idempotencyKey: 'tc05-cross-matter',
      })
    ).rejects.toThrow(ScopeMismatchError);

    // Already-reversed source rejected
    const advToReverse = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: other.matterId,
      clientMatterPartyId: other.clientMatterPartyId,
      transactionDate: '2026-12-01',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      idempotencyKey: 'tc05-adv-to-rev',
    });
    await reverseTransaction(owner, {
      transactionId: advToReverse.transaction.id,
      transactionDate: '2026-12-02',
      reason: 'عكس كامل للاختبار',
      idempotencyKey: 'tc05-rev-adv',
    });
    const auditCountBefore = await prisma.auditEvent.count({
      where: { action: 'FINANCE_REFUND_POSTED' },
    });
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: advToReverse.transaction.id,
        transactionDate: '2026-12-03',
        paymentMethod: 'CASH',
        totalAmountPiastres: '10000',
        reason: 'رد على قيد معكوس',
        idempotencyKey: 'tc05-refund-reversed',
      })
    ).rejects.toThrow(AlreadyReversedError);

    const auditCountAfter = await prisma.auditEvent.count({
      where: { action: 'FINANCE_REFUND_POSTED' },
    });
    expect(auditCountAfter).toBe(auditCountBefore);
  });

  it('T15b-TC-06: Allocation failure & audit failure roll everything back cleanly, then retry with same idempotencyKey succeeds', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('TC06');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب TC06',
      totalAmountPiastres: '500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: 'tc06-draft',
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: 'tc06-approve',
    });
    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '300000',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '300000' }],
      idempotencyKey: 'tc06-pay-3000',
    });

    const refundInput = {
      kind: 'REFUND' as const,
      refundOfId: pay.transaction.id,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH' as const,
      totalAmountPiastres: '100000',
      reason: 'اختبار التراجع عند فشل التوزيع أو التدقيق',
      idempotencyKey: 'tc06-refund-rollback-retry',
    };

    // 1. Allocation failure
    await expect(
      postTransaction(owner, refundInput, { simulateAllocationFailure: true })
    ).rejects.toThrow(/Simulated allocation failure/i);

    expect(
      await prisma.moneyTransaction.count({
        where: { refundOfId: pay.transaction.id, kind: 'REFUND' },
      })
    ).toBe(0);

    // 2. Audit failure
    await expect(
      postTransaction(owner, refundInput, { simulateFailure: true })
    ).rejects.toThrow();

    expect(
      await prisma.moneyTransaction.count({
        where: { refundOfId: pay.transaction.id, kind: 'REFUND' },
      })
    ).toBe(0);

    const summaryBeforeRetry = await getMatterFinanceSummary(owner, matterId);
    expect(summaryBeforeRetry.recordedCashNetPiastres).toBe('300000');
    expect(summaryBeforeRetry.feesDuePiastres).toBe('200000');

    // 3. Retry with original key succeeds cleanly
    const retried = await postTransaction(owner, refundInput);
    expect(retried.transaction.kind).toBe('REFUND');
    expect(retried.matterSummary.recordedCashNetPiastres).toBe('200000');
    expect(retried.matterSummary.feesDuePiastres).toBe('300000');
    expect(
      await prisma.moneyTransaction.count({
        where: { refundOfId: pay.transaction.id, kind: 'REFUND', status: 'POSTED' },
      })
    ).toBe(1);
  });

  it('T15-Hardening: blocks reversing FEE_PAYMENT with active RECLASSIFY_FEE_TO_ADVANCE, restores reconciliation on adjustment reversal, and enforces idempotencyRecordId + archived payeePartyId', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMatterPartyId, partyId } = await seedMatterWithClient('HARDEN-B');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب تحصين T15b',
      totalAmountPiastres: '500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `hb-draft-${crypto.randomUUID()}`,
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `hb-approve-${crypto.randomUUID()}`,
    });
    const chargeId = approved.charges[0]!.id;

    const sharedKey = `hb-shared-${crypto.randomUUID()}`;
    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '500000' }],
      idempotencyKey: sharedKey,
    });

    // Cross-kind idempotencyKey reuse between FEE_PAYMENT and REFUND/FEE_ADJUSTMENT must reject with payload mismatch
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: pay.transaction.id,
        transactionDate: '2026-12-03',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        reason: 'اختبار تعارض مفتاح التكرار',
        idempotencyKey: sharedKey,
      })
    ).rejects.toThrow(/Idempotency|مفتاح|مختلفة/i);

    const adjKey = `hb-reclass-${crypto.randomUUID()}`;
    const adj = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
      matterId,
      clientMatterPartyId,
      sourceTransactionId: pay.transaction.id,
      transactionDate: '2026-12-03',
      totalAmountPiastres: '200000',
      reason: 'إعادة تصنيف 2000 إلى دفعة مقدمة',
      explicitReviewConfirmed: true,
      idempotencyKey: adjKey,
    });

    const adjTxRow = await prisma.moneyTransaction.findUnique({
      where: { id: adj.transaction.id },
      select: { idempotencyRecordId: true },
    });
    expect(adjTxRow?.idempotencyRecordId).not.toBeNull();

    // Reversing FEE_PAYMENT while RECLASSIFY_FEE_TO_ADVANCE is active must be blocked
    const revPreview = await getTransactionReversalPreview(owner, pay.transaction.id);
    expect(revPreview.canReverse).toBe(false);
    expect(revPreview.blockers.some((b) => b.code === 'HAS_LATER_ADJUSTMENT')).toBe(true);

    await expect(
      reverseTransaction(owner, {
        transactionId: pay.transaction.id,
        transactionDate: '2026-12-04',
        reason: 'محاولة عكس قبل عكس إعادة التصنيف',
        idempotencyKey: `hb-rev-blocked-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ReversalBlockedError);

    // Reverse the RECLASSIFY_FEE_TO_ADVANCE -> FeeCharge remaining must return to 0 and statement reconciled = true
    await reverseTransaction(owner, {
      transactionId: adj.transaction.id,
      transactionDate: '2026-12-04',
      reason: 'عكس إعادة التصنيف',
      idempotencyKey: `hb-rev-adj-${crypto.randomUUID()}`,
    });

    const stmtAfterAdjRev = await getClientStatement(owner, { partyId });
    expect(stmtAfterAdjRev.feesDuePiastres).toBe('0');
    expect(stmtAfterAdjRev.charges[0]!.remainingPiastres).toBe('0');
    expect(stmtAfterAdjRev.reconciled).toBe(true);

    // Now reversing original FEE_PAYMENT succeeds cleanly
    await reverseTransaction(owner, {
      transactionId: pay.transaction.id,
      transactionDate: '2026-12-04',
      reason: 'عكس التحصيل بعد عكس إعادة التصنيف',
      idempotencyKey: `hb-rev-pay-${crypto.randomUUID()}`,
    });

    const stmtAfterPayRev = await getClientStatement(owner, { partyId });
    expect(stmtAfterPayRev.feesDuePiastres).toBe('500000');
    expect(stmtAfterPayRev.advanceAvailablePiastres).toBe('0');
    expect(stmtAfterPayRev.recordedCashNetPiastres).toBe('0');
    expect(stmtAfterPayRev.reconciled).toBe(true);

    // Archived payeePartyId rejected on REFUND
    const archivedPayee = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'مستلم مؤرشف',
        nameNormalized: 'مستلم مؤرشف',
        archivedAt: new Date(),
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const adv2 = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-05',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      idempotencyKey: `hb-adv2-${crypto.randomUUID()}`,
    });
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: adv2.transaction.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        payeePartyId: archivedPayee.id,
        totalAmountPiastres: '50000',
        reason: 'اختبار مستلم مؤرشف',
        idempotencyKey: `hb-ref-arch-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    const validRefund = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: adv2.transaction.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      reason: 'رد صحيح',
      idempotencyKey: `hb-ref-ok-${crypto.randomUUID()}`,
    });
    const refTxRow = await prisma.moneyTransaction.findUnique({
      where: { id: validRefund.transaction.id },
      select: { idempotencyRecordId: true },
    });
    expect(refTxRow?.idempotencyRecordId).not.toBeNull();

    await prisma.party.delete({ where: { id: archivedPayee.id } }).catch(() => {});
  });

  it('supports refunding RECLASSIFY_FEE_TO_ADVANCE, opening FEE_REDUCTION, and blocks refund reversal when re-settled', async () => {
    const { matterId, clientMatterPartyId } = await seedMatterWithClient('ملف-مراجعة-15b');

    // 1. Opening balance FEE_RECEIVABLE + FEE_REDUCTION against openingReceivableLineId
    const openRes = await postTransaction(owner, {
      kind: 'OPENING_BALANCE',
      matterId,
      clientMatterPartyId,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-RED-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '200000',
      idempotencyKey: `t15b-open-${crypto.randomUUID()}`,
    });
    const openFeeLineId = openRes.matterSummary.openingReceivableLines.find(
      (l) => l.accountType === 'FEE_RECEIVABLE'
    )!.lineId;

    const openRedRes = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'FEE_REDUCTION',
      matterId,
      clientMatterPartyId,
      openingReceivableLineId: openFeeLineId,
      transactionDate: '2026-12-06',
      totalAmountPiastres: '50000',
      reason: 'تخفيض أتعاب افتتاحية',
      idempotencyKey: `t15b-open-red-${crypto.randomUUID()}`,
    });
    expect(openRedRes.matterSummary.feesDuePiastres).toBe('150000');

    // 2. Approve fee agreement -> pay 100,000 -> reclassify 60,000 to advance -> refund 40,000 from FEE_ADJUSTMENT
    const ag = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق مراجعة 15b',
      totalAmountPiastres: '100000',
      agreementDate: '2026-12-02',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15b-ag-${crypto.randomUUID()}`,
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: ag.id,
      expectedVersion: ag.version,
      transactionDate: '2026-12-02',
      idempotencyKey: `t15b-ag-app-${crypto.randomUUID()}`,
    });
    const chargeId = approved.charges[0]!.id;

    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '100000' }],
      idempotencyKey: `t15b-pay-${crypto.randomUUID()}`,
    });

    const reclass = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
      matterId,
      clientMatterPartyId,
      sourceTransactionId: pay.transaction.id,
      transactionDate: '2026-12-04',
      totalAmountPiastres: '60000',
      reason: 'إعادة تصنيف إلى دفعة مقدمة',
      explicitReviewConfirmed: true,
      idempotencyKey: `t15b-reclass-${crypto.randomUUID()}`,
    });
    expect(reclass.matterSummary.advanceAvailablePiastres).toBe('60000');
    expect(reclass.transaction.refundableRemainingPiastres).toBe('60000');

    const reclassPreview = await getTransactionRefundPreview(owner, reclass.transaction.id);
    expect(reclassPreview.canRefund).toBe(true);
    expect(reclassPreview.refundableRemainingPiastres).toBe('60000');

    const reclassRefund = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: reclass.transaction.id,
      transactionDate: '2026-12-05',
      paymentMethod: 'CASH',
      totalAmountPiastres: '40000',
      reason: 'رد من رصيد إعادة التصنيف',
      idempotencyKey: `t15b-reclass-ref-${crypto.randomUUID()}`,
    });
    expect(reclassRefund.matterSummary.advanceAvailablePiastres).toBe('20000');
    expect(reclassRefund.matterSummary.recordedCashNetPiastres).toBe('60000');

    // 3. Re-settle reopened charge (60,000 due) with 50,000 -> reversing earlier refund or reclass would overflow
    // First create a fresh charge + payment + refund, then re-settle, then verify RESTORED_ALLOCATION_EXCEEDS_BOUNDS
    const ag2 = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق استرداد وعكس',
      totalAmountPiastres: '80000',
      agreementDate: '2026-12-02',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15b-ag2-${crypto.randomUUID()}`,
    });
    const app2 = await approveFeeAgreement(owner, {
      feeAgreementId: ag2.id,
      expectedVersion: ag2.version,
      transactionDate: '2026-12-02',
      idempotencyKey: `t15b-ag2-app-${crypto.randomUUID()}`,
    });
    const ch2Id = app2.charges[0]!.id;

    const pay2 = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '80000',
      allocations: [{ feeChargeId: ch2Id, amountPiastres: '80000' }],
      idempotencyKey: `t15b-pay2-${crypto.randomUUID()}`,
    });
    const ref2 = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: pay2.transaction.id,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      reason: 'رد جزئي لإعادة فتح القسط',
      idempotencyKey: `t15b-ref2-${crypto.randomUUID()}`,
    });
    // Now re-settle the reopened 50,000
    await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-05',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      allocations: [{ feeChargeId: ch2Id, amountPiastres: '50000' }],
      idempotencyKey: `t15b-pay2b-${crypto.randomUUID()}`,
    });

    const revPreview = await getTransactionReversalPreview(owner, ref2.transaction.id);
    expect(revPreview.canReverse).toBe(false);
    expect(revPreview.blockers.some((b) => b.code === 'RESTORED_ALLOCATION_EXCEEDS_BOUNDS')).toBe(
      true
    );
    await expect(
      reverseTransaction(owner, {
        transactionId: ref2.transaction.id,
        transactionDate: '2026-12-06',
        reason: 'محاولة عكس بعد إعادة التسوية',
        idempotencyKey: `t15b-rev-overflow-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow();
  });

  it('T15b-Reg-01: FEE_REDUCTION refund-preview is false, reversed advance refund restores spendable advance, and refund handles archived default payer', async () => {
    const prisma = getPrismaClient();
    const { matterId, partyId, clientMatterPartyId } = await seedMatterWithClient('ملف انحدار T15b');

    const ag = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: 'اتفاق انحدار',
      totalAmountPiastres: '100000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15b-reg-ag-${crypto.randomUUID()}`,
    });
    const app = await approveFeeAgreement(owner, {
      feeAgreementId: ag.id,
      expectedVersion: ag.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t15b-reg-app-${crypto.randomUUID()}`,
    });
    const chId = app.charges[0]!.id;

    // 1. FEE_REDUCTION -> refund-preview returns canRefund: false
    const red = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'FEE_REDUCTION',
      matterId,
      clientMatterPartyId,
      feeChargeId: chId,
      transactionDate: '2026-12-02',
      totalAmountPiastres: '20000',
      reason: 'تخفيض أتعاب لاختبار المعاينة',
      idempotencyKey: `t15b-reg-red-${crypto.randomUUID()}`,
    });
    const redPreview = await getTransactionRefundPreview(owner, red.transaction.id);
    expect(redPreview.canRefund).toBe(false);

    // 2. ADVANCE_RECEIPT -> REFUND -> REVERSAL -> ADVANCE_SPEND
    const adv = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-12-03',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      idempotencyKey: `t15b-reg-adv-${crypto.randomUUID()}`,
    });
    const advRef = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: adv.transaction.id,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      reason: 'رد دفعة مقدمة بالخطأ',
      idempotencyKey: `t15b-reg-adv-ref-${crypto.randomUUID()}`,
    });
    await reverseTransaction(owner, {
      transactionId: advRef.transaction.id,
      transactionDate: '2026-12-04',
      reason: 'عكس الرد لاستعادة الرصيد',
      idempotencyKey: `t15b-reg-adv-rev-${crypto.randomUUID()}`,
    });
    const spend = await postTransaction(owner, {
      kind: 'ADVANCE_SPEND',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-05',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'صرف من الدفعة بعد عكس الرد',
      totalAmountPiastres: '50000',
      idempotencyKey: `t15b-reg-adv-spend-${crypto.randomUUID()}`,
    });
    expect(spend.matterSummary.advanceAvailablePiastres).toBe('0');

    // 3. Archived default payer fallback on REFUND: third-party payer archived -> falls back to active line client; if line client also archived -> requires explicit active payeePartyId
    const thirdPayer = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'دافع ثالث مؤرشف',
        nameNormalized: 'دافع ثالث مؤرشف',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const adv2 = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId,
      payerPartyId: thirdPayer.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '30000',
      idempotencyKey: `t15b-reg-adv2-${crypto.randomUUID()}`,
    });
    await prisma.party.update({
      where: { id: thirdPayer.id },
      data: { archivedAt: new Date('2026-12-06T12:00:00Z') },
    });
    const refFallback = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: adv2.transaction.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '10000',
      reason: 'رد مع أرشفة الدافع الثالث والرجوع للموكل النشط',
      idempotencyKey: `t15b-reg-fallback-ref-${crypto.randomUUID()}`,
    });
    expect(refFallback.transaction.status).toBe('POSTED');

    // Now archive the line client too -> omitting payeePartyId throws FinanceValidationError
    await prisma.party.update({
      where: { id: partyId },
      data: { archivedAt: new Date('2026-12-06T12:05:00Z') },
    });
    await expect(
      postTransaction(owner, {
        kind: 'REFUND',
        refundOfId: adv2.transaction.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '10000',
        reason: 'رد بدون مستلم نشط',
        idempotencyKey: `t15b-reg-arch-err-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    // M2 + H11: getTransactionRefundPreview returns defaultPayeePartyId=null & defaultPayeeName=null when both payer & client are archived,
    // and exposes alreadyRefundedPiastres on refundableLines
    const previewBothArchived = await getTransactionRefundPreview(owner, adv2.transaction.id);
    expect(previewBothArchived.defaultPayeePartyId).toBeNull();
    expect(previewBothArchived.defaultPayeeName).toBeNull();
    expect(previewBothArchived.refundableLines?.[0]?.alreadyRefundedPiastres).toBe('10000');

    // Final-audit regressions (T15b):
    // 1. RECLASSIFY_FEE_TO_ADVANCE against same-matter ADVANCE_RECEIPT throws FinanceValidationError (400), not ScopeMismatchError (403)
    const fSeed = await seedMatterWithClient('T15b-Final-Reg');
    const advSame = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: fSeed.matterId,
      clientMatterPartyId: fSeed.clientMatterPartyId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      idempotencyKey: `t15b-final-adv-${crypto.randomUUID()}`,
    });
    await expect(
      postTransaction(owner, {
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
        matterId: fSeed.matterId,
        clientMatterPartyId: fSeed.clientMatterPartyId,
        sourceTransactionId: advSame.transaction.id,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '10000',
        reason: 'اختبار نوع خاطئ',
        explicitReviewConfirmed: true,
        idempotencyKey: `t15b-final-reclass-badkind-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    // 2. postFeeAdjustment with simulateAllocationFailure rolls back cleanly
    const agF = await saveFeeAgreementDraft(owner, {
      matterId: fSeed.matterId,
      clientMatterPartyId: fSeed.clientMatterPartyId,
      description: 'اتفاق لاختبار تراجع التخصيص',
      totalAmountPiastres: '100000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15b-final-agd-${crypto.randomUUID()}`,
    });
    const agFApp = await approveFeeAgreement(owner, {
      feeAgreementId: agF.id,
      expectedVersion: agF.version,
      idempotencyKey: `t15b-final-aga-${crypto.randomUUID()}`,
    });
    await expect(
      postTransaction(
        owner,
        {
          kind: 'FEE_ADJUSTMENT',
          adjustmentType: 'FEE_REDUCTION',
          matterId: fSeed.matterId,
          clientMatterPartyId: fSeed.clientMatterPartyId,
          feeChargeId: agFApp.charges[0]!.id,
          transactionDate: '2026-12-06',
          totalAmountPiastres: '20000',
          reason: 'فشل تخصيص محاكى',
          idempotencyKey: `t15b-final-red-fail-${crypto.randomUUID()}`,
        },
        { simulateAllocationFailure: true }
      )
    ).rejects.toThrow(/Simulated allocation failure/i);
    const sumAfterFail = await getMatterFinanceSummary(owner, fSeed.matterId);
    expect(sumAfterFail.feesDuePiastres).toBe('100000');

    // 3. Payment & advance on archived client with active third-party payerPartyId are rejected
    const activePayer = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'دافع نشط لموكل مؤرشف',
        nameNormalized: 'دافع نشط لموكل مؤرشف',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const payF = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId: fSeed.matterId,
      clientMatterPartyId: fSeed.clientMatterPartyId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      allocations: [{ feeChargeId: agFApp.charges[0]!.id, amountPiastres: '50000' }],
      idempotencyKey: `t15b-final-pay-${crypto.randomUUID()}`,
    });
    await prisma.party.update({
      where: { id: fSeed.partyId },
      data: { archivedAt: new Date() },
    });
    await expect(
      postTransaction(owner, {
        kind: 'ADVANCE_RECEIPT',
        matterId: fSeed.matterId,
        clientMatterPartyId: fSeed.clientMatterPartyId,
        payerPartyId: activePayer.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '10000',
        idempotencyKey: `t15b-final-arch-client-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    // 4. Archived matter sets tx.refundableRemainingPiastres = '0' and line.reclassifiableRemainingPiastres = '0'
    await prisma.matter.update({
      where: { id: fSeed.matterId },
      data: { status: 'ARCHIVED', archivedAt: new Date() },
    });
    const sumArchived = await getMatterFinanceSummary(owner, fSeed.matterId);
    const archivedPayTx = sumArchived.transactions.find((t) => t.id === payF.transaction.id);
    expect(archivedPayTx?.matterArchived).toBe(true);
    expect(archivedPayTx?.refundableRemainingPiastres).toBe('0');
    expect(
      archivedPayTx?.lines.find((l) => l.accountType === 'FEE_RECEIVABLE')?.reclassifiableRemainingPiastres
    ).toBe('0');
  });
});
