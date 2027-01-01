import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import {
  ConcurrencyConflictError,
  ExcessAllocationError,
  FinanceValidationError,
  OpeningBalanceConflictError,
  ScopeMismatchError,
  approveFeeAgreement,
  getClientStatement,
  getMatterFinanceSummary,
  getReceipt,
  getTransactionRefundPreview,
  getTransactionReversalPreview,
  listFinanceOverview,
  postMixedReceipt,
  postOpeningBalance,
  postRefund,
  postTransaction,
  receiveClientAdvance,
  recordMatterExpense,
  reimburseMatterExpense,
  reverseTransaction,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { AuthorizationError } from '@/modules/identity/types';
import { archiveMatter } from '@/modules/matters';
import { POST as transactionsPOST } from '@/app/api/finance/transactions/route';
import { GET as financeGET } from '@/app/api/finance/route';
import { GET as statementGET } from '@/app/api/finance/statement/route';
import {
  createSyntheticActor,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import { cleanupMatterFixtures } from '../helpers/matter-test-helper';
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

describe('T15c Integration Tests: Multi-Client Distribution, Statements & Opening Balances (PG + HTTP)', () => {
  let dedicated: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let owner: ReturnType<typeof createSyntheticActor>;
  let staffUserId = '';
  let staffActor: ReturnType<typeof createSyntheticActor>;
  let trustedOrigin = '';
  let ownerCookie = '';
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
        fileCode: `2026-T15C-${crypto.randomUUID().slice(0, 6)}`,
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
    return { party, matter, mp };
  }

  async function seedStandaloneParty(label: string) {
    const prisma = getPrismaClient();
    return prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `طرف ${label}`,
        nameNormalized: `طرف ${label}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
  }

  async function createApprovedFeeAgreement(
    matterId: string,
    clientMatterPartyId: string,
    amountPiastres: string,
    label: string
  ) {
    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId,
      description: `اتفاق أتعاب ${label}`,
      totalAmountPiastres: amountPiastres,
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15c-draft-${crypto.randomUUID()}`,
    });
    return approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `t15c-approve-${crypto.randomUUID()}`,
    });
  }

  beforeAll(async () => {
    setupTestEncryptionKeys();
    dedicated = await createDedicatedTestDatabase(
      `t15c_dist_${crypto.randomUUID().slice(0, 8)}_test`
    );
    await clearGlobalSingletons();

    prevTestDbUrl = process.env.TEST_DATABASE_URL;
    process.env.TEST_DATABASE_URL = dedicated.url;
    Reflect.set(process.env, 'NODE_ENV', 'test');
    process.env.BETTER_AUTH_SECRET = 't15c-test-secret-0123456789abcdef0123456789abcdef';
    process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000';
    trustedOrigin = 'http://127.0.0.1:3000';
    try {
      getEnv(true);
    } catch {}

    runPrismaMigrateDeploy(dedicated.url);

    const env = getEnv();
    const prisma = getPrismaClient();
    await getAuth();

    const ownerId = crypto.randomUUID();
    staffUserId = crypto.randomUUID();
    const ownerEmail = 't15c-owner@lawoffice.local';
    const staffEmail = 't15c-maint@lawoffice.local';

    await prisma.user.createMany({
      data: [
        {
          id: ownerId,
          email: ownerEmail,
          name: 'محامي المكتب',
          role: 'OWNER',
          emailVerified: true,
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
        {
          id: staffUserId,
          email: staffEmail,
          name: 'مسؤول صيانة T15c',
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
      email: ownerEmail,
      name: 'محامي المكتب',
      role: 'OWNER',
    });
    staffActor = createSyntheticActor({
      id: staffUserId,
      email: staffEmail,
      name: 'مسؤول صيانة T15c',
      role: 'MAINTAINER',
    });

    const ownerToken = `t15c-owner-sess-${crypto.randomUUID()}`;
    const staffToken = `t15c-staff-sess-${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + 86_400_000);
    await prisma.session.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          token: ownerToken,
          userId: ownerId,
          expiresAt,
          credentialVersion: 1,
        },
        {
          id: crypto.randomUUID(),
          token: staffToken,
          userId: staffUserId,
          expiresAt,
          credentialVersion: 1,
        },
      ],
    });
    ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);
    staffCookie = signSessionTokenCookie(staffToken, env.BETTER_AUTH_SECRET);
  }, 120_000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (prevTestDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = prevTestDbUrl;
    if (prevEnv.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevEnv.DATABASE_URL;
    if (prevEnv.NODE_ENV === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
    else Reflect.set(process.env, 'NODE_ENV', prevEnv.NODE_ENV);
    if (prevEnv.BETTER_AUTH_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevEnv.BETTER_AUTH_SECRET;
    if (prevEnv.BETTER_AUTH_URL === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = prevEnv.BETTER_AUTH_URL;
    try {
      getEnv(true);
    } catch {}
    await dedicated?.drop().catch(() => {});
  });

  it('T15c-TC-01: splits 3,000 EGP mixed receipt across two clients/matters with third-party payer and single cash/receipt', async () => {
    const prisma = getPrismaClient();
    const a = await seedMatterWithClient('أ-T15c-01');
    const b = await seedMatterWithClient('ب-T15c-01');
    const payer = await seedStandaloneParty('دافع-ثالث-01');

    const approvedA = await createApprovedFeeAgreement(a.matter.id, a.mp.id, '500000', 'أ');
    const chargeA = approvedA.charges[0]!;

    const cashBeforeRows = await prisma.moneyLine.findMany({
      where: { account: { type: 'CASH_CLEARING' } },
      select: { side: true, amountPiastres: true },
    });
    const cashBefore = cashBeforeRows.reduce(
      (sum, row) => sum + (row.side === 'DEBIT' ? row.amountPiastres : -row.amountPiastres),
      0n
    );

    const res = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: payer.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'BANK_TRANSFER',
      totalAmountPiastres: '300000',
      reference: 'MIX-3000-01',
      description: 'تحصيل مجمع موزع على موكلين',
      distributions: [
        {
          targetKind: 'FEE_CHARGE',
          matterId: a.matter.id,
          clientMatterPartyId: a.mp.id,
          feeChargeId: chargeA.id,
          amountPiastres: '200000',
        },
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: b.matter.id,
          clientMatterPartyId: b.mp.id,
          amountPiastres: '100000',
        },
      ],
      idempotencyKey: `t15c-tc01-${crypto.randomUUID()}`,
    });

    expect(res.transaction.kind).toBe('MIXED_RECEIPT');
    expect(res.transaction.payerPartyId).toBe(payer.id);
    expect(res.receipt).not.toBeNull();
    expect(res.receipt!.headerSnapshot.distributions).toHaveLength(2);

    const cashAfterRows = await prisma.moneyLine.findMany({
      where: { account: { type: 'CASH_CLEARING' } },
      select: { side: true, amountPiastres: true },
    });
    const cashAfter = cashAfterRows.reduce(
      (sum, row) => sum + (row.side === 'DEBIT' ? row.amountPiastres : -row.amountPiastres),
      0n
    );
    expect(cashAfter - cashBefore).toBe(300000n);

    const stmtA = await getClientStatement(owner, { partyId: a.party.id });
    expect(stmtA.feesDuePiastres).toBe('300000');
    expect(stmtA.feesCashCollectedPiastres).toBe('200000');
    expect(stmtA.advanceAvailablePiastres).toBe('0');
    expect(stmtA.reconciled).toBe(true);

    const stmtB = await getClientStatement(owner, { partyId: b.party.id });
    expect(stmtB.feesDuePiastres).toBe('0');
    expect(stmtB.advanceAvailablePiastres).toBe('100000');
    expect(stmtB.reconciled).toBe(true);

    const stmtPayer = await getClientStatement(owner, { partyId: payer.id });
    expect(stmtPayer.feesDuePiastres).toBe('0');
    expect(stmtPayer.expensesDuePiastres).toBe('0');
    expect(stmtPayer.advanceAvailablePiastres).toBe('0');

    const receiptLoaded = await getReceipt(owner, res.receipt!.id);
    expect(receiptLoaded.receiptNumber).toBe(res.receipt!.receiptNumber);
    expect(receiptLoaded.headerSnapshot.distributions).toHaveLength(2);

    // Cross-client settlement rejected
    await expect(
      postMixedReceipt(owner, {
        kind: 'MIXED_RECEIPT',
        payerPartyId: payer.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '50000',
        distributions: [
          {
            targetKind: 'FEE_CHARGE',
            matterId: a.matter.id,
            clientMatterPartyId: b.mp.id,
            feeChargeId: chargeA.id,
            amountPiastres: '50000',
          },
        ],
        idempotencyKey: `t15c-tc01-cross-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ScopeMismatchError);
  });

  it('T15c-TC-02: posts reviewed OPENING_BALANCE (10,000 fees, 1,200 expenses, 1,300 advance), replays idempotently, and collects 2,000 against opening fee line', async () => {
    const open = await seedMatterWithClient('افتتاحي-02');
    const idemKey = `t15c-tc02-open-${crypto.randomUUID()}`;

    const opened = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: open.matter.id,
      clientMatterPartyId: open.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: 'PAPER-REG-2026-001',
      description: 'أرصدة افتتاحية مراجعة من الدفتر الورقي',
      ownerReviewConfirmed: true,
      openingFeesPiastres: '1000000',
      openingExpensesPiastres: '120000',
      openingAdvancePiastres: '130000',
      idempotencyKey: idemKey,
    });

    expect(opened.transaction.kind).toBe('OPENING_BALANCE');
    expect(opened.receipt).toBeNull();
    expect(opened.transaction.lines.some((l) => l.accountType === 'OPENING_BRIDGE')).toBe(true);
    expect(opened.transaction.lines.some((l) => l.accountType === 'CASH_CLEARING')).toBe(false);

    // Replay returns same transaction
    const replayed = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: open.matter.id,
      clientMatterPartyId: open.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: 'PAPER-REG-2026-001',
      description: 'أرصدة افتتاحية مراجعة من الدفتر الورقي',
      ownerReviewConfirmed: true,
      openingFeesPiastres: '1000000',
      openingExpensesPiastres: '120000',
      openingAdvancePiastres: '130000',
      idempotencyKey: idemKey,
    });
    expect(replayed.transaction.id).toBe(opened.transaction.id);

    const stmtBeforePay = await getClientStatement(owner, { partyId: open.party.id });
    expect(stmtBeforePay.openingFeesPiastres).toBe('1000000');
    expect(stmtBeforePay.openingExpensesPiastres).toBe('120000');
    expect(stmtBeforePay.openingAdvancesPiastres).toBe('130000');
    expect(stmtBeforePay.feesDuePiastres).toBe('1000000');
    expect(stmtBeforePay.expensesDuePiastres).toBe('120000');
    expect(stmtBeforePay.advanceAvailablePiastres).toBe('130000');
    expect(stmtBeforePay.feesCashCollectedPiastres).toBe('0');
    expect(stmtBeforePay.reconciled).toBe(true);

    const openingFeeLine = stmtBeforePay.openingReceivableLines.find(
      (l) => l.accountType === 'FEE_RECEIVABLE'
    );
    expect(openingFeeLine).toBeDefined();

    // Collect 2,000 EGP against the opening fee line
    await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId: open.matter.id,
      clientMatterPartyId: open.mp.id,
      payerPartyId: open.party.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      allocations: [
        {
          openingReceivableLineId: openingFeeLine!.lineId,
          amountPiastres: '200000',
        },
      ],
      idempotencyKey: `t15c-tc02-pay-${crypto.randomUUID()}`,
    });

    const stmtAfterPay = await getClientStatement(owner, { partyId: open.party.id });
    expect(stmtAfterPay.feesDuePiastres).toBe('800000');
    expect(stmtAfterPay.feesCashCollectedPiastres).toBe('200000');
    expect(stmtAfterPay.openingFeesPiastres).toBe('1000000');
    expect(stmtAfterPay.reconciled).toBe(true);
  });

  it('T15c-TC-03: rejects duplicate opening positions, historical overlap, missing confirmation/source, and unauthorized requests', async () => {
    const dup = await seedMatterWithClient('تكرار-03');
    await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: dup.matter.id,
      clientMatterPartyId: dup.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: 'DUP-REF-01',
      ownerReviewConfirmed: true,
      openingFeesPiastres: '500000',
      idempotencyKey: `t15c-tc03-1-${crypto.randomUUID()}`,
    });

    // Duplicate same account type
    await expect(
      postOpeningBalance(owner, {
        kind: 'OPENING_BALANCE',
        matterId: dup.matter.id,
        clientMatterPartyId: dup.mp.id,
        cutoverDate: '2026-12-01',
        sourceReference: 'DUP-REF-02',
        ownerReviewConfirmed: true,
        openingFeesPiastres: '100000',
        idempotencyKey: `t15c-tc03-dup-acct-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(OpeningBalanceConflictError);

    // Duplicate sourceReference even on different category
    await expect(
      postOpeningBalance(owner, {
        kind: 'OPENING_BALANCE',
        matterId: dup.matter.id,
        clientMatterPartyId: dup.mp.id,
        cutoverDate: '2026-12-01',
        sourceReference: 'DUP-REF-01',
        ownerReviewConfirmed: true,
        openingExpensesPiastres: '50000',
        idempotencyKey: `t15c-tc03-dup-src-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(OpeningBalanceConflictError);

    // Historical overlap
    const hist = await seedMatterWithClient('تاريخي-03');
    await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: hist.matter.id,
      clientMatterPartyId: hist.mp.id,
      transactionDate: '2026-12-01',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      idempotencyKey: `t15c-tc03-hist-adv-${crypto.randomUUID()}`,
    });
    await expect(
      postOpeningBalance(owner, {
        kind: 'OPENING_BALANCE',
        matterId: hist.matter.id,
        clientMatterPartyId: hist.mp.id,
        cutoverDate: '2026-12-01',
        sourceReference: 'HIST-REF-01',
        ownerReviewConfirmed: true,
        openingAdvancePiastres: '100000',
        idempotencyKey: `t15c-tc03-hist-open-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(OpeningBalanceConflictError);

    // Missing owner confirmation / empty sourceReference
    await expect(
      postTransaction(owner, {
        kind: 'OPENING_BALANCE',
        matterId: hist.matter.id,
        clientMatterPartyId: hist.mp.id,
        cutoverDate: '2026-12-01',
        sourceReference: '   ',
        ownerReviewConfirmed: false,
        openingFeesPiastres: '100000',
        idempotencyKey: `t15c-tc03-invalid-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    // Unauthorized service & HTTP
    await expect(
      postOpeningBalance(staffActor, {
        kind: 'OPENING_BALANCE',
        matterId: hist.matter.id,
        clientMatterPartyId: hist.mp.id,
        cutoverDate: '2026-12-01',
        sourceReference: 'UNAUTH-REF',
        ownerReviewConfirmed: true,
        openingFeesPiastres: '100000',
        idempotencyKey: `t15c-tc03-unauth-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(AuthorizationError);

    const unauthPostReq = new NextRequest(`${trustedOrigin}/api/finance/transactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: trustedOrigin,
        cookie: staffCookie,
      },
      body: JSON.stringify({
        kind: 'OPENING_BALANCE',
        matterId: hist.matter.id,
        clientMatterPartyId: hist.mp.id,
        cutoverDate: '2026-12-01',
        sourceReference: 'UNAUTH-HTTP',
        ownerReviewConfirmed: true,
        openingFeesPiastres: '100000',
        idempotencyKey: `t15c-tc03-unauth-http-${crypto.randomUUID()}`,
      }),
    });
    const unauthPostRes = await transactionsPOST(unauthPostReq);
    expect(unauthPostRes.status).toBe(403);

    const unauthStmtReq = new NextRequest(
      `${trustedOrigin}/api/finance/statement?partyId=${hist.party.id}`,
      {
        method: 'GET',
        headers: { origin: trustedOrigin, cookie: staffCookie },
      }
    );
    const unauthStmtRes = await statementGET(unauthStmtReq);
    expect(unauthStmtRes.status).toBe(403);

    const authStmtReq = new NextRequest(
      `${trustedOrigin}/api/finance/statement?partyId=${hist.party.id}`,
      {
        method: 'GET',
        headers: { origin: trustedOrigin, cookie: ownerCookie },
      }
    );
    const authStmtRes = await statementGET(authStmtReq);
    expect(authStmtRes.status).toBe(200);
  });

  it('T15c-TC-04: rejects mismatched totals, prevents concurrent over-allocation, preserves replay receipt, and rolls back on audit failure', async () => {
    const prisma = getPrismaClient();
    const c = await seedMatterWithClient('تزامن-04');
    const approved = await createApprovedFeeAgreement(c.matter.id, c.mp.id, '200000', 'تزامن');
    const chargeId = approved.charges[0]!.id;

    // Mismatched total
    await expect(
      postMixedReceipt(owner, {
        kind: 'MIXED_RECEIPT',
        payerPartyId: c.party.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '300000',
        distributions: [
          {
            targetKind: 'FEE_CHARGE',
            matterId: c.matter.id,
            clientMatterPartyId: c.mp.id,
            feeChargeId: chargeId,
            amountPiastres: '200000',
          },
        ],
        idempotencyKey: `t15c-tc04-mismatch-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    // Audit failure rollback
    const txCountBefore = await prisma.moneyTransaction.count();
    await expect(
      postMixedReceipt(
        owner,
        {
          kind: 'MIXED_RECEIPT',
          payerPartyId: c.party.id,
          transactionDate: '2026-12-06',
          paymentMethod: 'CASH',
          totalAmountPiastres: '150000',
          distributions: [
            {
              targetKind: 'FEE_CHARGE',
              matterId: c.matter.id,
              clientMatterPartyId: c.mp.id,
              feeChargeId: chargeId,
              amountPiastres: '150000',
            },
          ],
          idempotencyKey: `t15c-tc04-audit-fail-${crypto.randomUUID()}`,
        },
        { simulateFailure: true }
      )
    ).rejects.toThrow();
    expect(await prisma.moneyTransaction.count()).toBe(txCountBefore);

    // Concurrent race for 150,000 each against 200,000 charge
    const key1 = `t15c-tc04-race1-${crypto.randomUUID()}`;
    const key2 = `t15c-tc04-race2-${crypto.randomUUID()}`;
    const [r1, r2] = await Promise.allSettled([
      postMixedReceipt(owner, {
        kind: 'MIXED_RECEIPT',
        payerPartyId: c.party.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '150000',
        distributions: [
          {
            targetKind: 'FEE_CHARGE',
            matterId: c.matter.id,
            clientMatterPartyId: c.mp.id,
            feeChargeId: chargeId,
            amountPiastres: '150000',
          },
        ],
        idempotencyKey: key1,
      }),
      postMixedReceipt(owner, {
        kind: 'MIXED_RECEIPT',
        payerPartyId: c.party.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '150000',
        distributions: [
          {
            targetKind: 'FEE_CHARGE',
            matterId: c.matter.id,
            clientMatterPartyId: c.mp.id,
            feeChargeId: chargeId,
            amountPiastres: '150000',
          },
        ],
        idempotencyKey: key2,
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const err = (rejected[0] as PromiseRejectedResult).reason;
    expect(err instanceof ExcessAllocationError || err instanceof ConcurrencyConflictError).toBe(true);

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof postMixedReceipt>>>)
      .value;
    const winningKey = r1.status === 'fulfilled' ? key1 : key2;
    const replayed = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: c.party.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '150000',
      distributions: [
        {
          targetKind: 'FEE_CHARGE',
          matterId: c.matter.id,
          clientMatterPartyId: c.mp.id,
          feeChargeId: chargeId,
          amountPiastres: '150000',
        },
      ],
      idempotencyKey: winningKey,
    });
    expect(replayed.receipt!.id).toBe(winner.receipt!.id);
  });

  it('T15c-TC-05: reconciles full reference scenario (10,000 fees due, 0 expenses due, 1,300 advance) plus refund and reversal', async () => {
    const ref = await seedMatterWithClient('مرجعي-05');
    const approved = await createApprovedFeeAgreement(ref.matter.id, ref.mp.id, '1500000', 'مرجعي');
    const chargeId = approved.charges[0]!.id;

    // Collect 5,000
    const pay5k = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId: ref.matter.id,
      clientMatterPartyId: ref.mp.id,
      transactionDate: '2026-12-02',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '500000' }],
      idempotencyKey: `t15c-tc05-pay5k-${crypto.randomUUID()}`,
    });

    // Lawyer-funded expense 1,200 + reimbursement 1,200
    const exp = await recordMatterExpense(owner, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: ref.matter.id,
      clientMatterPartyId: ref.mp.id,
      expenseDate: '2026-12-03',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم قضائية',
      totalAmountPiastres: '120000',
      fundingMode: 'LAWYER',
      reimbursable: true,
      idempotencyKey: `t15c-tc05-exp-${crypto.randomUUID()}`,
    });

    await reimburseMatterExpense(owner, {
      kind: 'EXPENSE_REIMBURSEMENT',
      matterId: ref.matter.id,
      clientMatterPartyId: ref.mp.id,
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '120000',
      allocations: [{ expenseId: exp.transaction.expenses[0]!.id, amountPiastres: '120000' }],
      idempotencyKey: `t15c-tc05-reimb-${crypto.randomUUID()}`,
    });

    // Advance 2,000 + spend 700
    await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId: ref.matter.id,
      clientMatterPartyId: ref.mp.id,
      transactionDate: '2026-12-05',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      idempotencyKey: `t15c-tc05-adv-${crypto.randomUUID()}`,
    });

    await postTransaction(owner, {
      kind: 'ADVANCE_SPEND',
      matterId: ref.matter.id,
      clientMatterPartyId: ref.mp.id,
      expenseDate: '2026-12-06',
      paymentMethod: 'CASH',
      category: 'EXPERT_FEES',
      description: 'أمانة خبير من الدفعة',
      totalAmountPiastres: '70000',
      idempotencyKey: `t15c-tc05-spend-${crypto.randomUUID()}`,
    });

    const stmtRef = await getClientStatement(owner, { partyId: ref.party.id });
    expect(stmtRef.feesDuePiastres).toBe('1000000');
    expect(stmtRef.expensesDuePiastres).toBe('0');
    expect(stmtRef.advanceAvailablePiastres).toBe('130000');
    expect(stmtRef.reconciled).toBe(true);

    // Linked refund of 1,000 EGP + erroneous payment reversed
    await postRefund(owner, {
      kind: 'REFUND',
      refundOfId: pay5k.transaction.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      reason: 'رد جزء من الأتعاب للموكل',
      idempotencyKey: `t15c-tc05-refund-${crypto.randomUUID()}`,
    });

    const errPay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId: ref.matter.id,
      clientMatterPartyId: ref.mp.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '50000' }],
      idempotencyKey: `t15c-tc05-errpay-${crypto.randomUUID()}`,
    });

    await reverseTransaction(owner, {
      transactionId: errPay.transaction.id,
      transactionDate: '2026-12-06',
      reason: 'تسجيل مكرر بالخطأ',
      idempotencyKey: `t15c-tc05-rev-${crypto.randomUUID()}`,
    });

    const stmtAfterCorr = await getClientStatement(owner, { partyId: ref.party.id });
    expect(stmtAfterCorr.feesDuePiastres).toBe('1100000');
    expect(stmtAfterCorr.refundsTotalPiastres).toBe('100000');
    expect(stmtAfterCorr.feesCashCollectedPiastres).toBe('400000');
    expect(stmtAfterCorr.reconciled).toBe(true);
  });

  it('T15c-TC-06: retains unpaid fees on archived matter in consolidated statement and finance overview', async () => {
    const arch = await seedMatterWithClient('مؤرشف-06');
    await createApprovedFeeAgreement(arch.matter.id, arch.mp.id, '450000', 'مؤرشف');

    await archiveMatter(owner, {
      matterId: arch.matter.id,
      expectedVersion: arch.matter.version,
      reason: 'انتهاء العمل المهني مع بقاء الأتعاب مستحقة',
      idempotencyKey: `t15c-tc06-arch-${crypto.randomUUID()}`,
    });

    const stmt = await getClientStatement(owner, { partyId: arch.party.id });
    expect(stmt.feesDuePiastres).toBe('450000');
    expect(stmt.archivedFeesDuePiastres).toBe('450000');
    expect(stmt.matters).toHaveLength(1);
    expect(stmt.matters[0]!.matterArchived).toBe(true);
    expect(stmt.matters[0]!.feesDuePiastres).toBe('450000');
    expect(stmt.reconciled).toBe(true);

    const overview = await listFinanceOverview(owner, {
      partyId: arch.party.id,
      includeArchived: true,
    });
    expect(overview.selectableMatters.some((m) => m.matterId === arch.matter.id)).toBe(false);
    expect(overview.totals.feesDuePiastres).toBe('450000');

    const matterSummary = await getMatterFinanceSummary(owner, arch.matter.id);
    expect(matterSummary.matterArchived).toBe(true);
    expect(matterSummary.feesDuePiastres).toBe('450000');
  });

  it('T15-Hardening: scopes MIXED_RECEIPT in statements, filters overview by partyId/includeArchived, supports MIXED_RECEIPT refund & adjustment, and blocks reversing MIXED_RECEIPT with an archived line matter', async () => {
    const prisma = getPrismaClient();
    const s = await seedMatterWithClient('ملف-س-تحصين');
    const t = await seedMatterWithClient('ملف-ت-تحصين');
    const approvedS = await createApprovedFeeAgreement(s.matter.id, s.mp.id, '500000', 'س');
    const chargeS = approvedS.charges[0]!;
    await createApprovedFeeAgreement(t.matter.id, t.mp.id, '400000', 'ت');

    const payer = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: 'دافع تحصين',
        nameNormalized: 'دافع تحصين',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const mixed = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: payer.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '300000',
      distributions: [
        {
          targetKind: 'FEE_CHARGE',
          matterId: s.matter.id,
          clientMatterPartyId: s.mp.id,
          feeChargeId: chargeS.id,
          amountPiastres: '200000',
        },
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: t.matter.id,
          clientMatterPartyId: t.mp.id,
          amountPiastres: '100000',
        },
      ],
      idempotencyKey: `t15c-hard-mix-${crypto.randomUUID()}`,
    });

    // 1. Statement for Client S scopes out Client T's lines and sets scopedAmountPiastres = 200000
    const stmtS = await getClientStatement(owner, { partyId: s.party.id });
    const mixedInStmt = stmtS.transactions.find((tx) => tx.id === mixed.transaction.id);
    expect(mixedInStmt?.scopedAmountPiastres).toBe('200000');
    expect(mixedInStmt?.lines.every((l) => l.matterId === s.matter.id)).toBe(true);

    // 2. listFinanceOverview(partyId) filters agreements, openCharges, and recentTransactions to that party
    const ovS = await listFinanceOverview(owner, { partyId: s.party.id });
    expect(ovS.agreements.every((ag) => ag.clientPartyId === s.party.id)).toBe(true);
    expect(ovS.openCharges.every((ch) => ch.clientPartyId === s.party.id)).toBe(true);
    expect(ovS.recentTransactions.some((tx) => tx.id === mixed.transaction.id)).toBe(true);

    // 3. Reversal preview on Matter S matches Matter S recordedCashNetPiastres (200000)
    const revPrevS = await getTransactionReversalPreview(owner, mixed.transaction.id);
    expect(revPrevS.canReverse).toBe(true);
    const singleMatterPay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId: s.matter.id,
      clientMatterPartyId: s.mp.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      allocations: [{ feeChargeId: chargeS.id, amountPiastres: '50000' }],
      idempotencyKey: `t15c-hard-single-${crypto.randomUUID()}`,
    });
    const revPrevSingle = await getTransactionReversalPreview(owner, singleMatterPay.transaction.id);
    const summaryS = await getMatterFinanceSummary(owner, s.matter.id);
    expect(revPrevSingle.beforeBalances?.recordedCashNetPiastres).toBe(summaryS.recordedCashNetPiastres);
    await reverseTransaction(owner, {
      transactionId: singleMatterPay.transaction.id,
      transactionDate: '2026-12-06',
      reason: 'تراجع للاختبار',
      idempotencyKey: `t15c-hard-rev-single-${crypto.randomUUID()}`,
    });

    // 4. Reclassify 50,000 from multi-matter MIXED_RECEIPT on Matter S -> succeeds
    const reclassMix = await postTransaction(owner, {
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
      matterId: s.matter.id,
      clientMatterPartyId: s.mp.id,
      sourceTransactionId: mixed.transaction.id,
      transactionDate: '2026-12-06',
      totalAmountPiastres: '50000',
      reason: 'إعادة تصنيف من إيصال مجمع',
      explicitReviewConfirmed: true,
      idempotencyKey: `t15c-hard-reclass-${crypto.randomUUID()}`,
    });
    expect(reclassMix.transaction.kind).toBe('FEE_ADJUSTMENT');

    // Reverse the reclassification so we can test archiving Matter T and blocking MIXED_RECEIPT reversal
    await reverseTransaction(owner, {
      transactionId: reclassMix.transaction.id,
      transactionDate: '2026-12-06',
      reason: 'تراجع للاختبار',
      idempotencyKey: `t15c-hard-rev-reclass-${crypto.randomUUID()}`,
    });

    // 5. Refunding Matter T's advance line from MIXED_RECEIPT via sourceLineId succeeds
    const tAdvanceLine = mixed.transaction.lines.find(
      (l) => l.matterId === t.matter.id && l.accountType === 'CLIENT_ADVANCE'
    )!;
    const refundMix = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: mixed.transaction.id,
      sourceLineId: tAdvanceLine.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '40000',
      reason: 'رد جزء من المقدم في إيصال مجمع',
      idempotencyKey: `t15c-hard-refund-mix-${crypto.randomUUID()}`,
    });
    expect(refundMix.matterSummary.advanceAvailablePiastres).toBe('60000');

    // Reverse the refund and archive Matter T -> reversing MIXED_RECEIPT must now be blocked by MATTER_ARCHIVED
    await reverseTransaction(owner, {
      transactionId: refundMix.transaction.id,
      transactionDate: '2026-12-06',
      reason: 'إلغاء الرد للاختبار',
      idempotencyKey: `t15c-hard-rev-ref-${crypto.randomUUID()}`,
    });

    await prisma.matter.update({
      where: { id: t.matter.id },
      data: {
        status: 'ARCHIVED',
        archivedAt: new Date('2026-12-06T12:00:00Z'),
        archiveReason: 'أرشفة لاختبار حجب عكس الإيصال المجمع',
      },
    });

    const revPrevArch = await getTransactionReversalPreview(owner, mixed.transaction.id);
    expect(revPrevArch.canReverse).toBe(false);
    expect(revPrevArch.blockers.some((b) => b.code === 'MATTER_ARCHIVED')).toBe(true);

    // listFinanceOverview with includeArchived=false excludes Matter T's 100,000 from recordedCashNetPiastres
    const ovAll = await listFinanceOverview(owner, { includeArchived: true });
    const ovActiveOnly = await listFinanceOverview(owner, { includeArchived: false });
    expect(
      BigInt(ovAll.totals.recordedCashNetPiastres) - BigInt(ovActiveOnly.totals.recordedCashNetPiastres)
    ).toBe(100000n);

    // 6. postAdvanceToFee with openingReceivableLineId + postRefund on OPENING_BALANCE CLIENT_ADVANCE
    const openSeed = await seedMatterWithClient('ملف-افتتاحي-تحصين');
    const openTx = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: openSeed.matter.id,
      clientMatterPartyId: openSeed.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-HARD-${crypto.randomUUID().slice(0, 8)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '150000',
      openingAdvancePiastres: '100000',
      idempotencyKey: `t15c-hard-open-${crypto.randomUUID()}`,
    });
    const openFeeLineId = openTx.matterSummary.openingReceivableLines.find(
      (l) => l.accountType === 'FEE_RECEIVABLE'
    )!.lineId;
    const advToOpenFee = await postTransaction(owner, {
      kind: 'ADVANCE_TO_FEE',
      matterId: openSeed.matter.id,
      clientMatterPartyId: openSeed.mp.id,
      transactionDate: '2026-12-06',
      totalAmountPiastres: '40000',
      reason: 'تحويل من المقدم إلى أتعاب افتتاحية',
      explicitClientApprovalConfirmed: true,
      allocations: [{ openingReceivableLineId: openFeeLineId, amountPiastres: '40000' }],
      idempotencyKey: `t15c-hard-adv-open-${crypto.randomUUID()}`,
    });
    expect(advToOpenFee.matterSummary.feesDuePiastres).toBe('110000');
    expect(advToOpenFee.matterSummary.advanceAvailablePiastres).toBe('60000');

    const openAdvanceLine = openTx.transaction.lines.find(
      (l) => l.accountType === 'CLIENT_ADVANCE' && l.side === 'CREDIT'
    )!;
    const refundOpenAdv = await postRefund(owner, {
      kind: 'REFUND',
      refundOfId: openTx.transaction.id,
      sourceLineId: openAdvanceLine.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '20000',
      reason: 'رد من دفعة مقدمة افتتاحية',
      idempotencyKey: `t15c-hard-ref-open-${crypto.randomUUID()}`,
    });
    expect(refundOpenAdv.matterSummary.advanceAvailablePiastres).toBe('40000');

    // 7. GET /api/finance?includeArchived=invalid returns 400
    const badIncludeRes = await financeGET(
      new NextRequest(`${trustedOrigin}/api/finance?includeArchived=invalid`, {
        method: 'GET',
        headers: { cookie: ownerCookie, host: new URL(trustedOrigin).host },
      })
    );
    expect(badIncludeRes.status).toBe(400);

    // 8. Archived debtor in postMixedReceipt is rejected; multi-matter MIXED_RECEIPT reversal preview & scoped summary
    const mA = await seedMatterWithClient('ملف-مجمع-أ');
    const mB = await seedMatterWithClient('ملف-مجمع-ب');
    const archDebtorSeed = await seedMatterWithClient('ملف-مدين-مؤرشف');
    await prisma.party.update({
      where: { id: archDebtorSeed.party.id },
      data: { archivedAt: new Date() },
    });
    await expect(
      postMixedReceipt(owner, {
        kind: 'MIXED_RECEIPT',
        payerPartyId: mA.party.id,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '50000',
        distributions: [
          {
            targetKind: 'CLIENT_ADVANCE',
            matterId: archDebtorSeed.matter.id,
            clientMatterPartyId: archDebtorSeed.mp.id,
            amountPiastres: '50000',
          },
        ],
        idempotencyKey: `t15c-arch-debtor-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow();

    // Multi-matter MIXED_RECEIPT across mA (opening fee) and mB (client advance)
    const openA = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: mA.matter.id,
      clientMatterPartyId: mA.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-MA-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '100000',
      idempotencyKey: `t15c-open-ma-${crypto.randomUUID()}`,
    });
    const openALineId = openA.matterSummary.openingReceivableLines.find(
      (l) => l.accountType === 'FEE_RECEIVABLE'
    )!.lineId;

    const multiMix = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: mA.party.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '120000',
      distributions: [
        {
          targetKind: 'OPENING_FEE_LINE',
          matterId: mA.matter.id,
          clientMatterPartyId: mA.mp.id,
          receivableLineId: openALineId,
          amountPiastres: '70000',
        },
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: mB.matter.id,
          clientMatterPartyId: mB.mp.id,
          amountPiastres: '50000',
        },
      ],
      idempotencyKey: `t15c-multi-mix-${crypto.randomUUID()}`,
    });

    // Scoped summary on mA shows scopedAmountPiastres = 70000 instead of 120000
    const ovMa = await listFinanceOverview(owner, { matterId: mA.matter.id });
    const mixTxOnMa = ovMa.selectedMatterSummary!.transactions.find(
      (t) => t.id === multiMix.transaction.id
    )!;
    expect(mixTxOnMa.scopedAmountPiastres).toBe('70000');

    // listFinanceOverview with mismatched matterId + partyId rejects with ScopeMismatchError (403)
    await expect(
      listFinanceOverview(owner, {
        matterId: mA.matter.id,
        partyId: mB.party.id,
      })
    ).rejects.toThrow(ScopeMismatchError);
    // listFinanceOverview with partyId only scopes totals to mB's party
    const ovPartyBOnly = await listFinanceOverview(owner, { partyId: mB.party.id });
    expect(ovPartyBOnly.totals.feesDuePiastres).toBe('0');
    expect(ovPartyBOnly.totals.advanceAvailablePiastres).toBe('50000');

    // Reversal preview for multi-matter MIXED_RECEIPT populates beforeBalances/afterBalances
    const revMixPreview = await getTransactionReversalPreview(owner, multiMix.transaction.id);
    expect(revMixPreview.canReverse).toBe(true);
    expect(revMixPreview.beforeBalances).not.toBeNull();
    expect(revMixPreview.afterBalances).not.toBeNull();

    // Refund preview for multi-line MIXED_RECEIPT includes allocations across lines + opening description
    const refMixPreview = await getTransactionRefundPreview(owner, multiMix.transaction.id);
    expect(refMixPreview.canRefund).toBe(true);
    expect(refMixPreview.refundableLines?.length).toBe(2);
    expect(refMixPreview.allocations.length).toBe(1);
    expect(refMixPreview.allocations[0]?.sourceLineId).toBeTruthy();
  }, 30000);

  it('T15c-Reg-01: enforces partyId 404/403/recentTransactions scoping and multi-matter cleanupMatterFixtures', async () => {
    const prisma = getPrismaClient();
    const mA = await seedMatterWithClient('ملف-انحدار-أ');
    const mB = await seedMatterWithClient('ملف-انحدار-ب');
    const openA = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: mA.matter.id,
      clientMatterPartyId: mA.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-REG-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '100000',
      idempotencyKey: `t15c-reg-open-${crypto.randomUUID()}`,
    });
    const openALineId = openA.matterSummary.openingReceivableLines.find(
      (l) => l.accountType === 'FEE_RECEIVABLE'
    )!.lineId;
    const multiMix = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: mA.party.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '120000',
      distributions: [
        {
          targetKind: 'OPENING_FEE_LINE',
          matterId: mA.matter.id,
          clientMatterPartyId: mA.mp.id,
          receivableLineId: openALineId,
          amountPiastres: '70000',
        },
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: mB.matter.id,
          clientMatterPartyId: mB.mp.id,
          amountPiastres: '50000',
        },
      ],
      idempotencyKey: `t15c-reg-mix-${crypto.randomUUID()}`,
    });

    const unknownPartyRes = await financeGET(
      new NextRequest(`${trustedOrigin}/api/finance?partyId=${crypto.randomUUID()}`, {
        method: 'GET',
        headers: { cookie: ownerCookie, host: new URL(trustedOrigin).host },
      })
    );
    expect(unknownPartyRes.status).toBe(404);

    const mismatchRes = await financeGET(
      new NextRequest(
        `${trustedOrigin}/api/finance?matterId=${mA.matter.id}&partyId=${mB.party.id}`,
        {
          method: 'GET',
          headers: { cookie: ownerCookie, host: new URL(trustedOrigin).host },
        }
      )
    );
    expect(mismatchRes.status).toBe(403);

    const ovPartyA = await listFinanceOverview(owner, { partyId: mA.party.id });
    expect(ovPartyA.recentTransactions.some((t) => t.id === multiMix.transaction.id)).toBe(true);
    expect(
      ovPartyA.recentTransactions.every(
        (t) =>
          t.matterId === mA.matter.id ||
          t.lines.some((l) => l.matterId === mA.matter.id)
      )
    ).toBe(true);

    await cleanupMatterFixtures(prisma, [mA.matter.id, mB.matter.id]);
    const remainingMix = await prisma.moneyTransaction.findUnique({
      where: { id: multiMix.transaction.id },
    });
    expect(remainingMix).toBeNull();
  }, 30000);

  it('T15c-Reg-02: exposes selectableParties in matter summary (M1), line matterFileCode search & openingReceivableLines filtering (H4), and MIXED_RECEIPT per-line refundableRemainingPiastres (M3)', async () => {
    const mA = await seedMatterWithClient('ملف-بحث-أ');
    const mB = await seedMatterWithClient('ملف-بحث-ب');
    const thirdPayee = await seedStandaloneParty('مسترد-بحث');

    const openA = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: mA.matter.id,
      clientMatterPartyId: mA.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-SRCH-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '100000',
      idempotencyKey: `t15c-reg2-open-${crypto.randomUUID()}`,
    });
    const openB = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: mB.matter.id,
      clientMatterPartyId: mB.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-OTHER-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '80000',
      idempotencyKey: `t15c-reg2-openb-${crypto.randomUUID()}`,
    });
    expect(openB.transaction.id).toBeTruthy();

    const mix = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: mA.party.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '90000',
      distributions: [
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: mA.matter.id,
          clientMatterPartyId: mA.mp.id,
          amountPiastres: '40000',
        },
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: mB.matter.id,
          clientMatterPartyId: mB.mp.id,
          amountPiastres: '50000',
        },
      ],
      idempotencyKey: `t15c-reg2-mix-${crypto.randomUUID()}`,
    });

    await postRefund(owner, {
      kind: 'REFUND',
      refundOfId: mix.transaction.id,
      payeePartyId: thirdPayee.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '15000',
      reason: 'رد جزئي على بند واحد',
      sourceLineId: mix.transaction.lines.find((l) => l.matterId === mA.matter.id)!.id,
      idempotencyKey: `t15c-reg2-ref-${crypto.randomUUID()}`,
    });

    // M1: selectableParties populated on getMatterFinanceSummary
    const summaryA = await getMatterFinanceSummary(owner, mA.matter.id);
    expect(summaryA.selectableParties?.some((p) => p.id === thirdPayee.id)).toBe(true);

    // H4: search by payeeName and by line matterFileCode, and filter openingReceivableLines
    const ovByPayee = await listFinanceOverview(owner, { q: 'مسترد-بحث' });
    expect(ovByPayee.recentTransactions.some((t) => t.payeeName?.includes('مسترد-بحث'))).toBe(true);
    expect(ovByPayee.openingReceivableLines).toHaveLength(0);

    const ovByOpenRef = await listFinanceOverview(owner, {
      q: openA.transaction.reference ?? 'OPEN-SRCH',
    });
    expect(
      ovByOpenRef.openingReceivableLines.every((l) => l.matterId === mA.matter.id)
    ).toBe(true);

    // M3: per-line refundedPiastres / refundableRemainingPiastres on MIXED_RECEIPT
    const ovMix = await listFinanceOverview(owner, { matterId: mA.matter.id });
    const scopedMix = ovMix.recentTransactions.find((t) => t.id === mix.transaction.id);
    expect(scopedMix?.refundedTotalPiastres).toBe('15000');
    expect(scopedMix?.refundableRemainingPiastres).toBe('25000');
    const lineA = scopedMix?.lines.find((l) => l.matterId === mA.matter.id);
    expect(lineA?.refundedPiastres).toBe('15000');
    expect(lineA?.refundableRemainingPiastres).toBe('25000');

    // Final-audit regressions (T15c):
    // 1. listFinanceOverview({ matterId: mA, partyId: mB.party }) does NOT leak phantom zero-line MIXED_RECEIPT
    const mAWithB = await getPrismaClient().matterParty.create({
      data: {
        matterId: mA.matter.id,
        partyId: mB.party.id,
        role: 'CLIENT',
        isPrimaryContact: false,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    expect(mAWithB.id).toBeTruthy();
    const ovPhantom = await listFinanceOverview(owner, {
      matterId: mA.matter.id,
      partyId: mB.party.id,
    });
    expect(ovPhantom.recentTransactions.some((t) => t.id === mix.transaction.id)).toBe(false);

    // 2. postMixedReceipt returns matterSummary matching snapshotDistributions[0].matterId regardless of UUID sort
    const sortedAsc = [mA.matter.id, mB.matter.id].sort();
    const firstIsSmaller = sortedAsc[0] === mA.matter.id;
    const largerMatter = firstIsSmaller ? mB : mA;
    const smallerMatter = firstIsSmaller ? mA : mB;
    const mixOrder = await postMixedReceipt(owner, {
      kind: 'MIXED_RECEIPT',
      payerPartyId: thirdPayee.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '20000',
      distributions: [
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: largerMatter.matter.id,
          clientMatterPartyId: largerMatter.mp.id,
          amountPiastres: '10000',
        },
        {
          targetKind: 'CLIENT_ADVANCE',
          matterId: smallerMatter.matter.id,
          clientMatterPartyId: smallerMatter.mp.id,
          amountPiastres: '10000',
        },
      ],
      idempotencyKey: `t15c-final-order-${crypto.randomUUID()}`,
    });
    expect(mixOrder.matterSummary.matterId).toBe(largerMatter.matter.id);
    expect(mixOrder.receipt.headerSnapshot.matterId).toBe(largerMatter.matter.id);

    // 3. postRefund without sourceLineId succeeds on 2-line MIXED_RECEIPT when one line is exhausted
    const remA = await postRefund(owner, {
      kind: 'REFUND',
      refundOfId: mix.transaction.id,
      payeePartyId: thirdPayee.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '25000',
      reason: 'استنفاد بند أ',
      sourceLineId: lineA!.id,
      idempotencyKey: `t15c-final-exhaust-a-${crypto.randomUUID()}`,
    });
    expect(remA.transaction.status).toBe('POSTED');
    const autoLineRefund = await postRefund(owner, {
      kind: 'REFUND',
      refundOfId: mix.transaction.id,
      payeePartyId: thirdPayee.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '10000',
      reason: 'رد تلقائي للبند الوحيد المتبقي',
      idempotencyKey: `t15c-final-auto-b-${crypto.randomUUID()}`,
    });
    expect(autoLineRefund.transaction.status).toBe('POSTED');

    // 4. OPENING_BALANCE refund preview reports advance portion as originalAmountPiastres
    const openMix = await seedMatterWithClient('افتتاحي-مختلط');
    const openMixedTx = await postOpeningBalance(owner, {
      kind: 'OPENING_BALANCE',
      matterId: openMix.matter.id,
      clientMatterPartyId: openMix.mp.id,
      cutoverDate: '2026-12-01',
      sourceReference: `OPEN-MIX-${crypto.randomUUID().slice(0, 6)}`,
      ownerReviewConfirmed: true,
      openingFeesPiastres: '100000',
      openingAdvancePiastres: '30000',
      idempotencyKey: `t15c-final-openmix-${crypto.randomUUID()}`,
    });
    const openPreview = await getTransactionRefundPreview(owner, openMixedTx.transaction.id);
    expect(openPreview.originalAmountPiastres).toBe('30000');
    expect(openPreview.refundableRemainingPiastres).toBe('30000');

    // 5. listFinanceOverview({ matterId: archived, partyId, includeArchived: false }) returns non-zero totals
    await archiveMatter(owner, {
      matterId: openMix.matter.id,
      reason: 'أرشفة لفحص إجماليات',
      expectedVersion: openMix.matter.version,
      idempotencyKey: `t15c-final-arch-${crypto.randomUUID()}`,
    });
    const ovArchived = await listFinanceOverview(owner, {
      matterId: openMix.matter.id,
      partyId: openMix.party.id,
      includeArchived: false,
    });
    expect(ovArchived.totals.feesDuePiastres).toBe('100000');
  }, 30000);
});

import { registerT20CRecordPickersSuite } from './t20-c-record-pickers.suite';
registerT20CRecordPickersSuite();
