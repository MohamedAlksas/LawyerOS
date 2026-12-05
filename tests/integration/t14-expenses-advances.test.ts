import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { IdempotencyPayloadMismatchError } from '@/lib/idempotency';
import { DocumentNotReadyError } from '@/modules/documents/document-types';
import { CrossMatterLinkForbiddenError } from '@/modules/matters/matter-types';
import {
  approveFeeAgreement,
  getClientStatement,
  getMatterFinanceSummary,
  InsufficientAdvanceError,
  listExpenses,
  listFinanceOverview,
  postTransaction,
  receiveClientAdvance,
  recordMatterExpense,
  reimburseMatterExpense,
  saveFeeAgreementDraft,
  ScopeMismatchError,
  transferAdvanceToFee,
} from '@/modules/finance';
import { POST as postTransactionsRoute } from '@/app/api/finance/transactions/route';
import { AuthorizationError } from '@/modules/identity/types';
import {
  createSyntheticActor,
  createSyntheticMaintainer,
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

describe('T14 Integration Tests: Reimbursable Matter Expenses & Client Advances (PG)', () => {
  let dedicated: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let prevTestDbUrl: string | undefined;
  let trustedOrigin: string;
  let ownerCookie: string;

  const owner = createSyntheticActor({
    id: `t14-owner-${crypto.randomUUID().slice(0, 8)}`,
    name: 'الأستاذ أحمد المحامي T14',
    email: `t14.owner.${crypto.randomUUID().slice(0, 8)}@lawoffice.test`,
  });
  const maintainer = createSyntheticMaintainer({
    id: `t14-maint-${crypto.randomUUID().slice(0, 8)}`,
    email: `t14.maint.${crypto.randomUUID().slice(0, 8)}@lawoffice.test`,
  });

  let matter1Id: string;
  let matter1ClientAMpId: string;
  let matter2Id: string;
  let matter2ClientBMpId: string;
  let readyDocM1Id: string;
  let quarantineDocM1Id: string;
  let readyDocM2Id: string;

  beforeAll(async () => {
    setupTestEncryptionKeys();
    prevTestDbUrl = process.env.TEST_DATABASE_URL;
    dedicated = await createDedicatedTestDatabase();
    runPrismaMigrateDeploy(dedicated.url);

    await clearGlobalSingletons();
    process.env.TEST_DATABASE_URL = dedicated.url;
    getEnv(true);
    getAuth();

    const env = getEnv();
    trustedOrigin = new URL(env.BETTER_AUTH_URL).origin;
    const prisma = getPrismaClient();

    await prisma.officeSettings.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        officeName: 'مكتب الأستاذ أحمد للمحاماة',
        lawyerName: owner.name,
        currency: 'EGP',
        timeZone: 'Africa/Cairo',
        version: 1,
        updatedById: owner.id,
      },
      update: {},
    });

    await prisma.user.createMany({
      data: [
        {
          id: owner.id,
          name: owner.name,
          email: owner.email,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
        {
          id: maintainer.id,
          name: maintainer.name,
          email: maintainer.email,
          emailVerified: true,
          role: 'MAINTAINER',
          twoFactorEnabled: false,
          credentialVersion: 1,
        },
      ],
    });

    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: owner.id,
        secret: 'SYNTHETIC_T14_TOTP_SECRET',
        backupCodes: '[]',
        verified: true,
      },
    });

    const ownerToken = crypto.randomBytes(24).toString('hex');
    await prisma.session.create({
      data: {
        id: crypto.randomUUID(),
        userId: owner.id,
        token: ownerToken,
        expiresAt: new Date(Date.now() + 6 * 60 * 60 * 1000),
        credentialVersion: 1,
      },
    });
    ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);

    const pA = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'خالد محمود عبد الرحمن',
        nameNormalized: 'خالد محمود عبد الرحمن',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const pB = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'منى سعيد إبراهيم',
        nameNormalized: 'منى سعيد ابراهيم',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const m1 = await prisma.matter.create({
      data: {
        fileCode: 'M-2026-1401',
        title: 'دعوى تعويض مدني',
        titleNormalized: 'دعوى تعويض مدني',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const m2 = await prisma.matter.create({
      data: {
        fileCode: 'M-2026-1402',
        title: 'منازعة إدارية',
        titleNormalized: 'منازعة ادارية',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matter1Id = m1.id;
    matter2Id = m2.id;

    const mp1 = await prisma.matterParty.create({
      data: {
        matterId: m1.id,
        partyId: pA.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const mp2 = await prisma.matterParty.create({
      data: {
        matterId: m2.id,
        partyId: pB.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matter1ClientAMpId = mp1.id;
    matter2ClientBMpId = mp2.id;

    // Create READY document on M1, QUARANTINED document on M1, READY document on M2
    const d1 = await prisma.document.create({
      data: {
        matterId: m1.id,
        title: 'إيصال رسوم المحكمة',
        titleNormalized: 'ايصال رسوم المحكمة',
        documentType: 'RECEIPT_COPY',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const dv1 = await prisma.documentVersion.create({
      data: {
        documentId: d1.id,
        versionNumber: 1,
        objectKey: `test/t14/${d1.id}/v1.pdf`,
        originalFilename: 'receipt.pdf',
        sizeBytes: 1024,
        uploadStatus: 'READY',
        scanStatus: 'NOT_SCANNED_POLICY',
        createdById: owner.id,
      },
    });
    await prisma.document.update({ where: { id: d1.id }, data: { currentVersionId: dv1.id } });
    readyDocM1Id = d1.id;

    const d1q = await prisma.document.create({
      data: {
        matterId: m1.id,
        title: 'مستند قيد الفحص',
        titleNormalized: 'مستند قيد الفحص',
        documentType: 'EVIDENCE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const dv1q = await prisma.documentVersion.create({
      data: {
        documentId: d1q.id,
        versionNumber: 1,
        objectKey: `test/t14/${d1q.id}/v1.pdf`,
        originalFilename: 'q.pdf',
        sizeBytes: 512,
        uploadStatus: 'QUARANTINED',
        scanStatus: 'PENDING',
        createdById: owner.id,
      },
    });
    await prisma.document.update({ where: { id: d1q.id }, data: { currentVersionId: dv1q.id } });
    quarantineDocM1Id = d1q.id;

    const d2 = await prisma.document.create({
      data: {
        matterId: m2.id,
        title: 'مستند قضية ثانية',
        titleNormalized: 'مستند قضية ثانية',
        documentType: 'RECEIPT_COPY',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const dv2 = await prisma.documentVersion.create({
      data: {
        documentId: d2.id,
        versionNumber: 1,
        objectKey: `test/t14/${d2.id}/v1.pdf`,
        originalFilename: 'm2.pdf',
        sizeBytes: 1024,
        uploadStatus: 'READY',
        scanStatus: 'NOT_SCANNED_POLICY',
        createdById: owner.id,
      },
    });
    await prisma.document.update({ where: { id: d2.id }, data: { currentVersionId: dv2.id } });
    readyDocM2Id = d2.id;
  }, 60_000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (prevTestDbUrl !== undefined) {
      process.env.TEST_DATABASE_URL = prevTestDbUrl;
    } else {
      delete process.env.TEST_DATABASE_URL;
    }
    if (dedicated) {
      await dedicated.drop();
    }
  });

  it('T14-TC-01: 15,000 fees / 5,000 collected + 1,200 lawyer-funded expense + 1,200 reimbursement', async () => {
    const draft = await saveFeeAgreementDraft(owner, {
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      description: 'اتفاق أتعاب 15,000',
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: 't14-tc01-ag',
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: 't14-tc01-app',
    });
    await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '500000' }],
      idempotencyKey: 't14-tc01-feepay',
    });

    const expRes = await recordMatterExpense(owner, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      expenseDate: '2026-12-03',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم إقامة دعوى',
      totalAmountPiastres: '120000',
      fundingMode: 'LAWYER',
      idempotencyKey: 't14-tc01-exp',
    });
    expect(expRes.matterSummary.feesDuePiastres).toBe('1000000');
    expect(expRes.matterSummary.expensesDuePiastres).toBe('120000');
    expect(expRes.matterSummary.feesCashCollectedPiastres).toBe('500000');

    const expId = expRes.matterSummary.openReimbursableExpenses[0].id;
    const reimbRes = await reimburseMatterExpense(owner, {
      kind: 'EXPENSE_REIMBURSEMENT',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '120000',
      allocations: [{ expenseId: expId, amountPiastres: '120000' }],
      idempotencyKey: 't14-tc01-reimb',
    });
    expect(reimbRes.receipt.receiptNumber).toMatch(/^RCP-\d{4}-\d{4,}$/);
    expect(reimbRes.matterSummary.feesDuePiastres).toBe('1000000');
    expect(reimbRes.matterSummary.expensesDuePiastres).toBe('0');
    expect(reimbRes.matterSummary.feesCashCollectedPiastres).toBe('500000');
    expect(reimbRes.matterSummary.expensesReimbursedPiastres).toBe('120000');
  });

  it('T14-TC-02: receive 2,000 advance then spend 700 -> 1,300 available, zero fee income', async () => {
    const advRec = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      transactionDate: '2026-12-04',
      paymentMethod: 'BANK_TRANSFER',
      totalAmountPiastres: '200000',
      idempotencyKey: 't14-tc02-adv',
    });
    expect(advRec.receipt.receiptNumber).toMatch(/^RCP-\d{4}-\d{4,}$/);
    expect(advRec.matterSummary.advanceAvailablePiastres).toBe('200000');

    const spendRes = await recordMatterExpense(owner, {
      kind: 'ADVANCE_SPEND',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'EXPERT_FEES',
      description: 'أمانة خبير من الدفعة المقدمة',
      totalAmountPiastres: '70000',
      idempotencyKey: 't14-tc02-spend',
    });
    expect(spendRes.matterSummary.advanceAvailablePiastres).toBe('130000');
    expect(spendRes.matterSummary.expensesDuePiastres).toBe('0');
    expect(spendRes.matterSummary.feesCashCollectedPiastres).toBe('500000');
  });

  it('T14-TC-03: mixed funding 900 (400 advance + 500 lawyer) with READY evidence, rejects invalid split or unrelated/non-READY evidence', async () => {
    const mixed = await recordMatterExpense(owner, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'BAILIFF_FEES',
      description: 'إعلان محضرين مختلط',
      totalAmountPiastres: '90000',
      fundingMode: 'MIXED',
      advancePartPiastres: '40000',
      lawyerPartPiastres: '50000',
      evidenceDocumentId: readyDocM1Id,
      idempotencyKey: 't14-tc03-mixed',
    });
    const groupExpenses = mixed.matterSummary.expenses.filter(
      (e) => e.expenseGroupId === mixed.matterSummary.expenses[0].expenseGroupId
    );
    expect(groupExpenses).toHaveLength(2);
    expect(groupExpenses[0].transactionId).toBe(groupExpenses[1].transactionId);
    expect(groupExpenses[0].evidenceDocumentId).toBe(readyDocM1Id);
    expect(groupExpenses[1].evidenceDocumentId).toBe(readyDocM1Id);
    expect(mixed.matterSummary.advanceAvailablePiastres).toBe('90000'); // 130,000 - 40,000
    expect(mixed.matterSummary.expensesDuePiastres).toBe('50000');

    // Non-READY evidence rejected
    await expect(
      recordMatterExpense(owner, {
        kind: 'REIMBURSABLE_EXPENSE',
        matterId: matter1Id,
        clientMatterPartyId: matter1ClientAMpId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'OTHER_MATTER_EXPENSE',
        description: 'مستند غير جاهز',
        totalAmountPiastres: '10000',
        fundingMode: 'LAWYER',
        evidenceDocumentId: quarantineDocM1Id,
        idempotencyKey: 't14-tc03-bad-doc1',
      })
    ).rejects.toThrow(DocumentNotReadyError);

    // Cross-matter evidence rejected
    await expect(
      recordMatterExpense(owner, {
        kind: 'REIMBURSABLE_EXPENSE',
        matterId: matter1Id,
        clientMatterPartyId: matter1ClientAMpId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'OTHER_MATTER_EXPENSE',
        description: 'مستند قضية أخرى',
        totalAmountPiastres: '10000',
        fundingMode: 'LAWYER',
        evidenceDocumentId: readyDocM2Id,
        idempotencyKey: 't14-tc03-bad-doc2',
      })
    ).rejects.toThrow(CrossMatterLinkForbiddenError);
  });

  it('T14-TC-04: concurrent advance spends race + cross-client scope isolation', async () => {
    // M2 starts with 700 EGP advance
    await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: matter2Id,
      clientMatterPartyId: matter2ClientBMpId,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '70000',
      idempotencyKey: 't14-tc04-m2-adv',
    });

    // Race two 500 EGP spends against M2 (700 available)
    const [r1, r2] = await Promise.allSettled([
      recordMatterExpense(owner, {
        kind: 'ADVANCE_SPEND',
        matterId: matter2Id,
        clientMatterPartyId: matter2ClientBMpId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'CERTIFICATES_EXTRACTS',
        description: 'شهادة رسمية 1',
        totalAmountPiastres: '50000',
        idempotencyKey: 't14-tc04-race-1',
      }),
      recordMatterExpense(owner, {
        kind: 'ADVANCE_SPEND',
        matterId: matter2Id,
        clientMatterPartyId: matter2ClientBMpId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'CERTIFICATES_EXTRACTS',
        description: 'شهادة رسمية 2',
        totalAmountPiastres: '50000',
        idempotencyKey: 't14-tc04-race-2',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    if (fulfilled.length !== 1) {
      throw new Error(
        `Expected 1 fulfilled, got ${fulfilled.length}. Rejections: ${rejected
          .map((r) => (r.status === 'rejected' ? String(r.reason) : ''))
          .join(' | ')}`
      );
    }
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0].status === 'rejected') {
      expect(rejected[0].reason).toBeInstanceOf(InsufficientAdvanceError);
    }

    const m2Summary = await getMatterFinanceSummary(owner, matter2Id);
    expect(m2Summary.advanceAvailablePiastres).toBe('20000');

    // Cross-client scope rejected
    await expect(
      recordMatterExpense(owner, {
        kind: 'ADVANCE_SPEND',
        matterId: matter1Id,
        clientMatterPartyId: matter2ClientBMpId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'COURT_FEES',
        description: 'محاولة ربط خاطئ',
        totalAmountPiastres: '10000',
        idempotencyKey: 't14-tc04-cross',
      })
    ).rejects.toThrow(ScopeMismatchError);
  });

  it('T14-TC-05: rejects OFFICE_EXPENSE and office rent/internet inputs + unauthorized calls', async () => {
    const prisma = getPrismaClient();
    const txCountBefore = await prisma.moneyTransaction.count();

    for (const badPayload of [
      { kind: 'OFFICE_EXPENSE', description: 'إيجار المكتب' },
      { kind: 'REIMBURSABLE_EXPENSE', category: 'RENT', description: 'إيجار' },
      { kind: 'REIMBURSABLE_EXPENSE', fundingMode: 'OFFICE', description: 'إنترنت المكتب' },
    ]) {
      await expect(
        postTransaction(owner, {
          matterId: matter1Id,
          clientMatterPartyId: matter1ClientAMpId,
          transactionDate: '2026-12-04',
          expenseDate: '2026-12-04',
          paymentMethod: 'CASH',
          totalAmountPiastres: '10000',
          idempotencyKey: `t14-tc05-${crypto.randomUUID()}`,
          ...badPayload,
        } as unknown as Parameters<typeof postTransaction>[1])
      ).rejects.toThrow();
    }

    const req = new NextRequest(`${trustedOrigin}/api/finance/transactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: trustedOrigin,
        cookie: ownerCookie,
      },
      body: JSON.stringify({
        kind: 'OFFICE_EXPENSE',
        matterId: matter1Id,
        clientMatterPartyId: matter1ClientAMpId,
        transactionDate: '2026-12-04',
        paymentMethod: 'CASH',
        totalAmountPiastres: '10000',
        idempotencyKey: 't14-tc05-http',
      }),
    });
    const res = await postTransactionsRoute(req);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('UNSUPPORTED_TRANSACTION_KIND');

    await expect(
      listExpenses(maintainer, { matterId: matter1Id })
    ).rejects.toThrow(AuthorizationError);

    expect(await prisma.moneyTransaction.count()).toBe(txCountBefore);
  });

  it('T14-TC-06: audit failure rollback, retry, identical replay, and altered replay rejection', async () => {
    const prisma = getPrismaClient();
    const expCountBefore = await prisma.expense.count();
    const key = 't14-tc06-frozen-key';
    const basePayload = {
      kind: 'REIMBURSABLE_EXPENSE' as const,
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH' as const,
      category: 'TRANSPORTATION' as const,
      description: 'انتقالات جلسة',
      totalAmountPiastres: '30000',
      fundingMode: 'MIXED' as const,
      advancePartPiastres: '10000',
      lawyerPartPiastres: '20000',
      idempotencyKey: key,
    };

    await expect(
      recordMatterExpense(owner, basePayload, { simulateFailure: true })
    ).rejects.toThrow();
    expect(await prisma.expense.count()).toBe(expCountBefore);

    const committed = await recordMatterExpense(owner, basePayload);
    expect(committed.transaction.id).toBeTruthy();

    const replay = await recordMatterExpense(owner, basePayload);
    expect(replay.transaction.id).toBe(committed.transaction.id);

    await expect(
      recordMatterExpense(owner, {
        ...basePayload,
        advancePartPiastres: '15000',
        lawyerPartPiastres: '15000',
      })
    ).rejects.toThrow(IdempotencyPayloadMismatchError);
  });

  it('ADVANCE_TO_FEE & Statement reconciliation + immutability', async () => {
    const summaryBefore = await getMatterFinanceSummary(owner, matter1Id);
    const openCharge = summaryBefore.charges.find((c) => BigInt(c.remainingPiastres) > 0n)!;

    const transferRes = await transferAdvanceToFee(owner, {
      kind: 'ADVANCE_TO_FEE',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      transactionDate: '2026-12-04',
      totalAmountPiastres: '50000',
      reason: 'موافقة كتابية من الموكل على تسوية جزء من الأتعاب من الدفعة المقدمة',
      explicitClientApprovalConfirmed: true,
      allocations: [{ feeChargeId: openCharge.id, amountPiastres: '50000' }],
      idempotencyKey: 't14-adv-to-fee-1',
    });
    expect(transferRes.matterSummary.feesSettledFromAdvancePiastres).toBe('50000');
    expect(transferRes.matterSummary.feesCashCollectedPiastres).toBe('500000');

    const statement = await getClientStatement(owner, {
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
    });
    expect(statement.reconciled).toBe(true);

    const overview = await listFinanceOverview(owner, { matterId: matter1Id });
    expect(overview.selectedMatterSummary?.matterId).toBe(matter1Id);
  });

  it('Audit hardening: concurrent cross-matter CASH tx do not deadlock, DRAFT->POSTED negative advance fails, receipt feesRemainingAfterPiastres is accurate, and 50/50 MIXED untyped lines succeed', async () => {
    const prisma = getPrismaClient();

    // 1. Concurrent CASH transactions on two distinct matters complete without 40P01 deadlock
    const concurrentResults = await Promise.all([
      receiveClientAdvance(owner, {
        kind: 'ADVANCE_RECEIPT',
        matterId: matter1Id,
        clientMatterPartyId: matter1ClientAMpId,
        transactionDate: '2026-12-05',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        idempotencyKey: `t14-conc-m1-${crypto.randomUUID()}`,
      }),
      receiveClientAdvance(owner, {
        kind: 'ADVANCE_RECEIPT',
        matterId: matter2Id,
        clientMatterPartyId: matter2ClientBMpId,
        transactionDate: '2026-12-05',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        idempotencyKey: `t14-conc-m2-${crypto.randomUUID()}`,
      }),
    ]);
    expect(concurrentResults).toHaveLength(2);
    // matter1ClientAMpId still has unpaid fees > 0; receipt snapshot must NOT hardcode '0'
    const m1SummaryAfterAdv = await getMatterFinanceSummary(owner, matter1Id);
    expect(concurrentResults[0].receipt.headerSnapshot.feesRemainingAfterPiastres).toBe(
      m1SummaryAfterAdv.feesDuePiastres
    );
    expect(BigInt(concurrentResults[0].receipt.headerSnapshot.feesRemainingAfterPiastres)).toBeGreaterThan(0n);

    // 2. 50/50 MIXED split with untyped explicit DEBIT lines succeeds
    const splitRes = await recordMatterExpense(owner, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: matter1Id,
      clientMatterPartyId: matter1ClientAMpId,
      expenseDate: '2026-12-05',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم 50/50 بدون accountType',
      totalAmountPiastres: '20000',
      fundingMode: 'MIXED',
      advancePartPiastres: '10000',
      lawyerPartPiastres: '10000',
      lines: [
        { side: 'DEBIT', amountPiastres: '10000' },
        { side: 'DEBIT', amountPiastres: '10000' },
        { side: 'CREDIT', amountPiastres: '20000' },
      ],
      idempotencyKey: `t14-split5050-${crypto.randomUUID()}`,
    });
    expect(splitRes.transaction.id).toBeTruthy();

    // 3. DRAFT -> POSTED transition that would make CLIENT_ADVANCE negative is rejected by DB trigger
    const advAcct = await prisma.moneyAccount.findFirstOrThrow({
      where: { type: 'CLIENT_ADVANCE', matterId: matter2Id, clientMatterPartyId: matter2ClientBMpId },
    });
    const cashAcct = await prisma.moneyAccount.findFirstOrThrow({
      where: { type: 'CASH_CLEARING', cashMethod: 'CASH' },
    });
    const draftTx = await prisma.moneyTransaction.create({
      data: {
        kind: 'ADVANCE_SPEND',
        status: 'DRAFT',
        transactionDate: new Date('2026-12-05T00:00:00.000Z'),
        totalAmountPiastres: 999_999_999n,
        paymentMethod: 'CASH',
        description: 'محاولة سحب مفرط عبر مسودة',
        matterId: matter2Id,
        createdById: owner.id,
        lines: {
          create: [
            {
              accountId: advAcct.id,
              side: 'DEBIT',
              amountPiastres: 999_999_999n,
              matterId: matter2Id,
              clientMatterPartyId: matter2ClientBMpId,
            },
            {
              accountId: cashAcct.id,
              side: 'CREDIT',
              amountPiastres: 999_999_999n,
            },
          ],
        },
      },
    });
    await expect(
      prisma.moneyTransaction.update({
        where: { id: draftTx.id },
        data: { status: 'POSTED', postedById: owner.id, postedAt: new Date() },
      })
    ).rejects.toThrow();

    // 4. Reversing a REFUND of ADVANCE_RECEIPT restores spendable balance in DB trigger & statement,
    //    and reversed LAWYER expense shows remainingPiastres === '0' in listFinanceOverview
    const advReceiptTx = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: matter2Id,
      clientMatterPartyId: matter2ClientBMpId,
      transactionDate: '2026-12-05',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      description: 'دفعة مقدمة لاختبار عكس رد الدفعة',
      idempotencyKey: `t14-rev-ref-adv-${crypto.randomUUID()}`,
    });

    const summaryBeforeRefund = await getMatterFinanceSummary(owner, matter2Id);
    const advAvailBeforeRefund = BigInt(summaryBeforeRefund.advanceAvailablePiastres);

    const advReceiptDebitLine = await prisma.moneyLine.findFirstOrThrow({
      where: {
        transactionId: advReceiptTx.transaction.id,
        side: 'CREDIT',
        account: { type: 'CLIENT_ADVANCE' },
      },
    });
    const m2AdvAcct = await prisma.moneyAccount.findFirstOrThrow({
      where: { type: 'CLIENT_ADVANCE', matterId: matter2Id, clientMatterPartyId: matter2ClientBMpId },
    });

    // Post a REFUND of the advance receipt (40000) via SQL DRAFT -> POSTED
    const refundTxId = crypto.randomUUID();
    const refundAdvLineId = crypto.randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.moneyTransaction.create({
        data: {
          id: refundTxId,
          kind: 'REFUND',
          status: 'DRAFT',
          transactionDate: new Date('2026-12-05T00:00:00.000Z'),
          totalAmountPiastres: 40000n,
          paymentMethod: 'CASH',
          description: 'رد جزء من الدفعة المقدمة',
          reason: 'رد جزء من الدفعة للموكل',
          matterId: matter2Id,
          refundOfId: advReceiptTx.transaction.id,
          createdById: owner.id,
          lines: {
            create: [
              {
                id: refundAdvLineId,
                accountId: m2AdvAcct.id,
                side: 'DEBIT',
                amountPiastres: 40000n,
                matterId: matter2Id,
                clientMatterPartyId: matter2ClientBMpId,
                originalLineId: advReceiptDebitLine.id,
              },
              {
                accountId: cashAcct.id,
                side: 'CREDIT',
                amountPiastres: 40000n,
              },
            ],
          },
        },
      });
      await tx.moneyTransaction.update({
        where: { id: refundTxId },
        data: { status: 'POSTED', postedById: owner.id, postedAt: new Date() },
      });
    });

    // Now reverse that REFUND so the full 40000 becomes spendable again in PostgreSQL trigger & TS service
    const reverseRefundTxId = crypto.randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.moneyTransaction.create({
        data: {
          id: reverseRefundTxId,
          kind: 'REVERSAL',
          status: 'DRAFT',
          transactionDate: new Date('2026-12-05T00:00:00.000Z'),
          totalAmountPiastres: 40000n,
          paymentMethod: 'CASH',
          description: 'عكس رد الدفعة المقدمة',
          reason: 'خطأ في الرد',
          matterId: matter2Id,
          reversalOfId: refundTxId,
          createdById: owner.id,
          lines: {
            create: [
              {
                accountId: m2AdvAcct.id,
                side: 'CREDIT',
                amountPiastres: 40000n,
                matterId: matter2Id,
                clientMatterPartyId: matter2ClientBMpId,
                originalLineId: refundAdvLineId,
              },
              {
                accountId: cashAcct.id,
                side: 'DEBIT',
                amountPiastres: 40000n,
              },
            ],
          },
        },
      });
      await tx.moneyTransaction.update({
        where: { id: reverseRefundTxId },
        data: { status: 'POSTED', postedById: owner.id, postedAt: new Date() },
      });
    });

    const summaryAfterReverseRefund = await getMatterFinanceSummary(owner, matter2Id);
    expect(BigInt(summaryAfterReverseRefund.advanceAvailablePiastres)).toBe(advAvailBeforeRefund);

    // Spend the restored advance (proves trg_advance_application_bounds ignores reversed REFUNDs)
    const spendRestoredRes = await recordMatterExpense(owner, {
      kind: 'ADVANCE_SPEND',
      matterId: matter2Id,
      clientMatterPartyId: matter2ClientBMpId,
      expenseDate: '2026-12-05',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'صرف من دفعة أُعيد رصيدها بعكس الرد',
      totalAmountPiastres: advAvailBeforeRefund.toString(),
      idempotencyKey: `t14-spend-after-rev-ref-${crypto.randomUUID()}`,
    });
    expect(spendRestoredRes.transaction.id).toBeTruthy();

    const m2Statement = await getClientStatement(owner, {
      matterId: matter2Id,
      clientMatterPartyId: matter2ClientBMpId,
    });
    expect(m2Statement.reconciled).toBe(true);

    // Reversed LAWYER expense reports remainingPiastres === '0' in listFinanceOverview transactions
    const revExpRes = await recordMatterExpense(owner, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: matter2Id,
      clientMatterPartyId: matter2ClientBMpId,
      expenseDate: '2026-12-05',
      paymentMethod: 'CASH',
      category: 'PHOTOCOPY_PRINTING',
      description: 'مصروف سيتم عكسه',
      totalAmountPiastres: '15000',
      fundingMode: 'LAWYER',
      idempotencyKey: `t14-rev-lawyer-exp-${crypto.randomUUID()}`,
    });
    const m2ExpRecvAcct = await prisma.moneyAccount.findFirstOrThrow({
      where: { type: 'EXPENSE_RECEIVABLE', matterId: matter2Id, clientMatterPartyId: matter2ClientBMpId },
    });
    const revLawyerExpTxId = crypto.randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.moneyTransaction.create({
        data: {
          id: revLawyerExpTxId,
          kind: 'REVERSAL',
          status: 'DRAFT',
          transactionDate: new Date('2026-12-05T00:00:00.000Z'),
          totalAmountPiastres: 15000n,
          paymentMethod: 'CASH',
          description: 'عكس مصروف محامي',
          reason: 'إلغاء القيد',
          matterId: matter2Id,
          reversalOfId: revExpRes.transaction.id,
          createdById: owner.id,
          lines: {
            create: [
              {
                accountId: m2ExpRecvAcct.id,
                side: 'CREDIT',
                amountPiastres: 15000n,
                matterId: matter2Id,
                clientMatterPartyId: matter2ClientBMpId,
              },
              {
                accountId: cashAcct.id,
                side: 'DEBIT',
                amountPiastres: 15000n,
              },
            ],
          },
        },
      });
      await tx.moneyTransaction.update({
        where: { id: revLawyerExpTxId },
        data: { status: 'POSTED', postedById: owner.id, postedAt: new Date() },
      });
    });

    const m2OverviewAfterRev = await listFinanceOverview(owner, { matterId: matter2Id });
    const reversedExpenseTxRow = m2OverviewAfterRev.recentTransactions.find(
      (t) => t.id === revExpRes.transaction.id
    );
    expect(reversedExpenseTxRow?.expenses[0]?.remainingPiastres).toBe('0');
  });
});