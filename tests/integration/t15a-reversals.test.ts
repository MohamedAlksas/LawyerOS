import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { IdempotencyPayloadMismatchError } from '@/lib/idempotency';
import {
  AlreadyReversedError,
  FinanceValidationError,
  ReversalBlockedError,
  approveFeeAgreement,
  getClientStatement,
  getMatterFinanceSummary,
  getReceipt,
  getTransactionReversalPreview,
  postTransaction,
  receiveClientAdvance,
  reverseTransaction,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { POST as reverseRoutePOST } from '@/app/api/finance/transactions/[id]/reverse/route';
import { GET as reversalPreviewRouteGET } from '@/app/api/finance/transactions/[id]/reversal-preview/route';
import { PATCH as txRoutePATCH, DELETE as txRouteDELETE } from '@/app/api/finance/transactions/[id]/route';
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

describe('T15a Integration Tests: Full Reversal of Erroneous Financial Records (PG + HTTP)', () => {
  let dedicated: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let prevTestDbUrl: string | undefined;
  let trustedOrigin: string;
  let ownerCookie: string;
  let maintainerCookie: string;

  const owner = createSyntheticActor({
    id: `t15a-owner-${crypto.randomUUID().slice(0, 8)}`,
    name: 'الأستاذ أحمد المحامي T15a',
    email: `t15a.owner.${crypto.randomUUID().slice(0, 8)}@lawoffice.test`,
  });
  const maintainer = createSyntheticMaintainer({
    id: `t15a-maint-${crypto.randomUUID().slice(0, 8)}`,
    email: `t15a.maint.${crypto.randomUUID().slice(0, 8)}@lawoffice.test`,
  });

  async function seedMatterWithClient(label: string) {
    const prisma = getPrismaClient();
    const partyId = crypto.randomUUID();
    const matterId = crypto.randomUUID();
    const clientMpId = crypto.randomUUID();

    await prisma.party.create({
      data: {
        id: partyId,
        kind: 'PERSON',
        name: `موكل ${label}`,
        nameNormalized: `موكل ${label}`.toLowerCase(),
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await prisma.matter.create({
      data: {
        id: matterId,
        fileCode: `2026/${Math.floor(1000 + Math.random() * 8999)}-${crypto.randomUUID().slice(0, 4)}`,
        title: `ملف ${label}`,
        titleNormalized: `ملف ${label}`.toLowerCase(),
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    await prisma.matterParty.create({
      data: {
        id: clientMpId,
        matterId,
        partyId,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    return { partyId, matterId, clientMpId };
  }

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
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
      ],
    });

    await prisma.twoFactor.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          userId: owner.id,
          secret: 'synthetic-encrypted-secret',
          backupCodes: 'synthetic-backup-codes',
          verified: true,
        },
        {
          id: crypto.randomUUID(),
          userId: maintainer.id,
          secret: 'synthetic-encrypted-secret',
          backupCodes: 'synthetic-backup-codes',
          verified: true,
        },
      ],
    });

    const ownerToken = `t15a-owner-sess-${crypto.randomUUID()}`;
    const maintToken = `t15a-maint-sess-${crypto.randomUUID()}`;
    await prisma.session.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          userId: owner.id,
          token: ownerToken,
          expiresAt: new Date(Date.now() + 3600_000),
          credentialVersion: 1,
        },
        {
          id: crypto.randomUUID(),
          userId: maintainer.id,
          token: maintToken,
          expiresAt: new Date(Date.now() + 3600_000),
          credentialVersion: 1,
        },
      ],
    });
    ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);
    maintainerCookie = signSessionTokenCookie(maintToken, env.BETTER_AUTH_SECRET);
  }, 120000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (prevTestDbUrl !== undefined) {
      process.env.TEST_DATABASE_URL = prevTestDbUrl;
    } else {
      delete process.env.TEST_DATABASE_URL;
    }
    getEnv(true);
    await dedicated?.drop().catch(() => {});
  });

  it('T15a-TC-01: reverses only the duplicate 5,000 EGP receipt out of 15,000 EGP agreement, leaving 10,000 EGP due and 5,000 EGP net cash with no REFUND', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMpId } = await seedMatterWithClient('T15a-TC-01');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: clientMpId,
      description: 'اتفاق أتعاب 15000 ج.م',
      totalAmountPiastres: '1500000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `tc01-draft-${crypto.randomUUID()}`,
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      idempotencyKey: `tc01-approve-${crypto.randomUUID()}`,
    });
    const chargeId = approved.charges[0].id;

    // Enter the same 5,000 EGP receipt twice
    const p1 = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      description: 'دفعة أولى 5000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '500000' }],
      idempotencyKey: `tc01-pay1-${crypto.randomUUID()}`,
    });
    expect(p1.receipt).not.toBeNull();
    const p2 = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '500000',
      description: 'دفعة أولى مكررة بالخطأ',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '500000' }],
      idempotencyKey: `tc01-pay2-${crypto.randomUUID()}`,
    });

    // Preview duplicate reversal
    const preview = await getTransactionReversalPreview(owner, p2.transaction.id);
    expect(preview.canReverse).toBe(true);
    expect(preview.isLedgerCorrectionOnly).toBe(true);
    expect(preview.beforeBalances?.feesDuePiastres).toBe('500000');
    expect(preview.afterBalances?.feesDuePiastres).toBe('1000000');
    expect(preview.afterBalances?.recordedCashNetPiastres).toBe('500000');

    // Reverse only duplicate p2
    const revResult = await reverseTransaction(owner, {
      transactionId: p2.transaction.id,
      transactionDate: '2026-12-06',
      reason: 'قيد مكرر بالخطأ لنفس السداد',
      idempotencyKey: `tc01-rev-${crypto.randomUUID()}`,
    });

    expect(revResult.reversalTransaction.kind).toBe('REVERSAL');
    expect(revResult.reversalTransaction.reversalOfId).toBe(p2.transaction.id);
    expect(revResult.originalTransaction.isReversed).toBe(true);
    expect(revResult.matterSummary?.feesDuePiastres).toBe('1000000');
    expect(revResult.matterSummary?.feesCashCollectedPiastres).toBe('500000');
    expect(revResult.matterSummary?.recordedCashNetPiastres).toBe('500000');

    // Both originals remain visible & no REFUND created
    const allTxs = await prisma.moneyTransaction.findMany({ where: { matterId } });
    expect(allTxs.filter((t) => t.kind === 'FEE_PAYMENT')).toHaveLength(2);
    expect(allTxs.filter((t) => t.kind === 'REFUND')).toHaveLength(0);

    // Reversed receipt retains immutable receiptNumber and exposes reversal lineage
    const receipt2 = await getReceipt(owner, p2.receipt!.id);
    expect(receipt2.receiptNumber).toBe(p2.receipt!.receiptNumber);
    expect(receipt2.isReversed).toBe(true);
    expect(receipt2.reversalTransactionId).toBe(revResult.reversalTransaction.id);
    expect(receipt2.reversalReason).toBe('قيد مكرر بالخطأ لنفس السداد');
  });

  it('T15a-TC-02: mirrors opposite lines with originalLineId, releases only its allocations, reopens debt once, and compensates ADVANCE_SPEND', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMpId } = await seedMatterWithClient('T15a-TC-02');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: clientMpId,
      description: 'اتفاق أتعاب TC-02',
      totalAmountPiastres: '1000000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `tc02-draft-${crypto.randomUUID()}`,
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      idempotencyKey: `tc02-app-${crypto.randomUUID()}`,
    });
    const chargeId = approved.charges[0].id;

    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'BANK_TRANSFER',
      totalAmountPiastres: '400000',
      description: 'سداد أتعاب 4000',
      allocations: [{ feeChargeId: chargeId, amountPiastres: '400000' }],
      idempotencyKey: `tc02-pay-${crypto.randomUUID()}`,
    });

    const rev = await reverseTransaction(owner, {
      transactionId: pay.transaction.id,
      reason: 'خطأ في التحويل',
      idempotencyKey: `tc02-rev-${crypto.randomUUID()}`,
    });

    // Exact opposite lines referencing originalLineId
    expect(rev.reversalTransaction.lines).toHaveLength(pay.transaction.lines.length);
    for (const origLine of pay.transaction.lines) {
      const mirror = rev.reversalTransaction.lines.find((l) => l.originalLineId === origLine.id);
      expect(mirror).toBeDefined();
      expect(mirror!.accountId).toBe(origLine.accountId);
      expect(mirror!.amountPiastres).toBe(origLine.amountPiastres);
      expect(mirror!.side).toBe(origLine.side === 'DEBIT' ? 'CREDIT' : 'DEBIT');
    }

    // Allocation released exactly once
    const releases = await prisma.moneyAllocation.findMany({
      where: { adjustmentTransactionId: rev.reversalTransaction.id },
    });
    expect(releases).toHaveLength(1);
    expect(releases[0].action).toBe('RELEASE');
    expect(releases[0].amountPiastres).toBe(400000n);
    expect(rev.matterSummary?.charges[0].remainingPiastres).toBe('1000000');

    // Audit event recorded
    const audit = await prisma.auditEvent.findFirst({
      where: {
        entityType: 'MoneyTransaction',
        entityId: rev.reversalTransaction.id,
        action: 'FINANCE_TRANSACTION_REVERSED',
      },
    });
    expect(audit).not.toBeNull();
    expect(audit?.reason).toBe('خطأ في التحويل');

    // Also verify ADVANCE_SPEND reversal compensates AdvanceApplication and restores advance balance
    const advRec = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      description: 'عهدة 2000',
      idempotencyKey: `tc02-adv-${crypto.randomUUID()}`,
    });
    const advSpend = await postTransaction(owner, {
      kind: 'ADVANCE_SPEND',
      matterId,
      clientMatterPartyId: clientMpId,
      expenseDate: '2026-12-06',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'مصروف عهدة خاطئ',
      totalAmountPiastres: '70000',
      idempotencyKey: `tc02-spend-${crypto.randomUUID()}`,
    });

    const revSpend = await reverseTransaction(owner, {
      transactionId: advSpend.transaction.id,
      reason: 'صرف عهدة مسجل على ملف خاطئ',
      idempotencyKey: `tc02-rev-spend-${crypto.randomUUID()}`,
    });
    expect(revSpend.matterSummary?.advanceAvailablePiastres).toBe('200000');

    // Now the advance receipt itself can be reversed because its consumption was reversed!
    const revAdv = await reverseTransaction(owner, {
      transactionId: advRec.transaction.id,
      reason: 'عكس العهدة بعد عكس الصرف',
      idempotencyKey: `tc02-rev-adv-${crypto.randomUUID()}`,
    });
    expect(revAdv.matterSummary?.advanceAvailablePiastres).toBe('0');
  });

  it('T15a-TC-03: enforces single reversal under concurrent race, replays winning key, and rejects altered payload under same key', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMpId } = await seedMatterWithClient('T15a-TC-03');

    const adv = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '300000',
      description: 'عهدة سباق التزامن',
      idempotencyKey: `tc03-adv-${crypto.randomUUID()}`,
    });

    const key1 = `tc03-race-1-${crypto.randomUUID()}`;
    const key2 = `tc03-race-2-${crypto.randomUUID()}`;

    const results = await Promise.allSettled([
      reverseTransaction(owner, {
        transactionId: adv.transaction.id,
        transactionDate: '2026-12-06',
        reason: 'طلب عكس متزامن 1',
        idempotencyKey: key1,
      }),
      reverseTransaction(owner, {
        transactionId: adv.transaction.id,
        transactionDate: '2026-12-06',
        reason: 'طلب عكس متزامن 2',
        idempotencyKey: key2,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winnerIdx = results[0].status === 'fulfilled' ? 0 : 1;
    const winningKey = winnerIdx === 0 ? key1 : key2;
    const winningReason = winnerIdx === 0 ? 'طلب عكس متزامن 1' : 'طلب عكس متزامن 2';
    const winnerId = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof reverseTransaction>>>).value
      .reversalTransaction.id;

    // Only one reversal row in DB
    const revRows = await prisma.moneyTransaction.findMany({
      where: { reversalOfId: adv.transaction.id },
    });
    expect(revRows).toHaveLength(1);

    // Replay winning key returns identical result
    const replay = await reverseTransaction(owner, {
      transactionId: adv.transaction.id,
      transactionDate: '2026-12-06',
      reason: winningReason,
      idempotencyKey: winningKey,
    });
    expect(replay.reversalTransaction.id).toBe(winnerId);

    // Altered payload under same key fails
    await expect(
      reverseTransaction(owner, {
        transactionId: adv.transaction.id,
        transactionDate: '2026-12-06',
        reason: 'سبب مختلف لنفس المفتاح',
        idempotencyKey: winningKey,
      })
    ).rejects.toThrow(IdempotencyPayloadMismatchError);
  });

  it('T15a-TC-04: rejects draft, already reversed, unresolved settlements, consumed advance, later refund, missing reason, partial reversal, immutable PATCH/DELETE, and Maintainer HTTP requests', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMpId } = await seedMatterWithClient('T15a-TC-04');

    // 1. Draft transaction
    const draftTxId = crypto.randomUUID();
    await prisma.moneyTransaction.create({
      data: {
        id: draftTxId,
        kind: 'FEE_PAYMENT',
        status: 'DRAFT',
        transactionDate: new Date('2026-12-06T00:00:00Z'),
        currency: 'EGP',
        totalAmountPiastres: 100000n,
        paymentMethod: 'CASH',
        description: 'مسودة غير مرحلة',
        matterId,
        createdById: owner.id,
      },
    });
    await expect(
      reverseTransaction(owner, {
        transactionId: draftTxId,
        reason: 'محاولة عكس مسودة',
        idempotencyKey: `tc04-draft-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ReversalBlockedError);

    // 2. Charge with unresolved settlements + already reversed payment
    const draftAg = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: clientMpId,
      description: 'اتفاق TC-04',
      totalAmountPiastres: '1000000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `tc04-draft-ag-${crypto.randomUUID()}`,
    });
    const approvedAg = await approveFeeAgreement(owner, {
      feeAgreementId: draftAg.id,
      expectedVersion: draftAg.version,
      idempotencyKey: `tc04-app-${crypto.randomUUID()}`,
    });
    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '300000',
      description: 'سداد TC-04',
      allocations: [{ feeChargeId: approvedAg.charges[0].id, amountPiastres: '300000' }],
      idempotencyKey: `tc04-pay-${crypto.randomUUID()}`,
    });

    // Charge reversal blocked while settlement active
    await expect(
      reverseTransaction(owner, {
        transactionId: approvedAg.transaction.id,
        reason: 'محاولة عكس مستحق مسدد',
        idempotencyKey: `tc04-charge-blocked-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ReversalBlockedError);

    // Reverse payment once, then second attempt throws AlreadyReversedError
    await reverseTransaction(owner, {
      transactionId: pay.transaction.id,
      reason: 'عكس أول صحيح',
      idempotencyKey: `tc04-pay-rev1-${crypto.randomUUID()}`,
    });
    await expect(
      reverseTransaction(owner, {
        transactionId: pay.transaction.id,
        reason: 'عكس مكرر',
        idempotencyKey: `tc04-pay-rev2-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(AlreadyReversedError);

    // 3. Advance with spending
    const adv = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '200000',
      description: 'عهدة TC-04',
      idempotencyKey: `tc04-adv-${crypto.randomUUID()}`,
    });
    await postTransaction(owner, {
      kind: 'ADVANCE_SPEND',
      matterId,
      clientMatterPartyId: clientMpId,
      expenseDate: '2026-12-06',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'صرف عهدة TC-04',
      totalAmountPiastres: '50000',
      idempotencyKey: `tc04-spend-${crypto.randomUUID()}`,
    });
    await expect(
      reverseTransaction(owner, {
        transactionId: adv.transaction.id,
        reason: 'محاولة عكس عهدة مستخدمة',
        idempotencyKey: `tc04-adv-blocked-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ReversalBlockedError);

    // 4. Source with a later POSTED REFUND
    const advForRefund = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      description: 'عهدة لها رد لاحق',
      idempotencyKey: `tc04-advref-${crypto.randomUUID()}`,
    });
    const advCreditLine = advForRefund.transaction.lines.find((l) => l.side === 'CREDIT')!;
    const cashDebitLine = advForRefund.transaction.lines.find((l) => l.side === 'DEBIT')!;
    await prisma.$transaction(async (tx) => {
      const refTxId = crypto.randomUUID();
      await tx.moneyTransaction.create({
        data: {
          id: refTxId,
          kind: 'REFUND',
          status: 'POSTED',
          transactionDate: new Date('2026-12-06T00:00:00Z'),
          currency: 'EGP',
          totalAmountPiastres: 40000n,
          paymentMethod: 'CASH',
          description: 'رد فعلي لاحق',
          matterId,
          refundOfId: advForRefund.transaction.id,
          reason: 'رد فعلي للاختبار',
          postedById: owner.id,
          postedAt: new Date(),
          createdById: owner.id,
        },
      });
      await tx.moneyLine.createMany({
        data: [
          {
            transactionId: refTxId,
            accountId: advCreditLine.accountId,
            side: 'DEBIT',
            amountPiastres: 40000n,
            currency: 'EGP',
            matterId,
            clientMatterPartyId: clientMpId,
            originalLineId: advCreditLine.id,
          },
          {
            transactionId: refTxId,
            accountId: cashDebitLine.accountId,
            side: 'CREDIT',
            amountPiastres: 40000n,
            currency: 'EGP',
            matterId: null,
            clientMatterPartyId: null,
          },
        ],
      });
    });
    await expect(
      reverseTransaction(owner, {
        transactionId: advForRefund.transaction.id,
        reason: 'محاولة عكس أصل له رد لاحق',
        idempotencyKey: `tc04-ref-blocked-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ReversalBlockedError);

    // 5. Missing reason & partial reversal rejected
    await expect(
      reverseTransaction(owner, {
        transactionId: advForRefund.transaction.id,
        reason: '   ',
        idempotencyKey: `tc04-no-reason-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(FinanceValidationError);

    await expect(
      reverseTransaction(owner, {
        transactionId: advForRefund.transaction.id,
        reason: 'عكس جزئي مرفوض',
        amountPiastres: '1000',
        idempotencyKey: `tc04-partial-${crypto.randomUUID()}`,
      } as unknown as Parameters<typeof reverseTransaction>[1])
    ).rejects.toThrow(FinanceValidationError);

    // 6. Maintainer HTTP requests rejected 403; PATCH/DELETE posted tx rejected 409
    const maintPreviewRes = await reversalPreviewRouteGET(
      new NextRequest(`${trustedOrigin}/api/finance/transactions/${advForRefund.transaction.id}/reversal-preview`, {
        method: 'GET',
        headers: { cookie: maintainerCookie, origin: trustedOrigin },
      }),
      { params: Promise.resolve({ id: advForRefund.transaction.id }) }
    );
    expect(maintPreviewRes.status).toBe(403);

    const maintPostRes = await reverseRoutePOST(
      new NextRequest(`${trustedOrigin}/api/finance/transactions/${advForRefund.transaction.id}/reverse`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: maintainerCookie,
          origin: trustedOrigin,
        },
        body: JSON.stringify({
          reason: 'غير مصرح',
          idempotencyKey: `tc04-maint-${crypto.randomUUID()}`,
        }),
      }),
      { params: Promise.resolve({ id: advForRefund.transaction.id }) }
    );
    expect(maintPostRes.status).toBe(403);

    const patchRes = await txRoutePATCH(
      new NextRequest(`${trustedOrigin}/api/finance/transactions/${advForRefund.transaction.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: trustedOrigin },
        body: JSON.stringify({ description: 'تعديل مرفوض' }),
      }),
      { params: Promise.resolve({ id: advForRefund.transaction.id }) }
    );
    expect(patchRes.status).toBe(409);

    const deleteRes = await txRouteDELETE(
      new NextRequest(`${trustedOrigin}/api/finance/transactions/${advForRefund.transaction.id}`, {
        method: 'DELETE',
        headers: { cookie: ownerCookie, origin: trustedOrigin },
      }),
      { params: Promise.resolve({ id: advForRefund.transaction.id }) }
    );
    expect(deleteRes.status).toBe(409);
  });

  it('T15a-TC-05: rolls back completely on simulated allocation-release or audit-write failure', async () => {
    const prisma = getPrismaClient();
    const { matterId, clientMpId } = await seedMatterWithClient('T15a-TC-05');

    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: clientMpId,
      description: 'اتفاق TC-05',
      totalAmountPiastres: '800000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `tc05-draft-${crypto.randomUUID()}`,
    });
    const approved = await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      idempotencyKey: `tc05-app-${crypto.randomUUID()}`,
    });
    const pay = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '300000',
      description: 'سداد TC-05',
      allocations: [{ feeChargeId: approved.charges[0].id, amountPiastres: '300000' }],
      idempotencyKey: `tc05-pay-${crypto.randomUUID()}`,
    });

    const allocFailKey = `tc05-alloc-fail-${crypto.randomUUID()}`;
    await expect(
      reverseTransaction(
        owner,
        {
          transactionId: pay.transaction.id,
          reason: 'اختبار فشل التخصيص',
          idempotencyKey: allocFailKey,
        },
        { simulateAllocationFailure: true }
      )
    ).rejects.toThrow(/Simulated allocation release failure/);

    const auditFailKey = `tc05-audit-fail-${crypto.randomUUID()}`;
    await expect(
      reverseTransaction(
        owner,
        {
          transactionId: pay.transaction.id,
          reason: 'اختبار فشل التدقيق',
          idempotencyKey: auditFailKey,
        },
        { simulateFailure: true }
      )
    ).rejects.toThrow();

    // No reversal, no release, no completed idempotency record, original receipt/balance intact
    expect(await prisma.moneyTransaction.count({ where: { reversalOfId: pay.transaction.id } })).toBe(0);
    expect(await prisma.moneyAllocation.count({ where: { action: 'RELEASE', settlementLineId: { in: pay.transaction.lines.map((l) => l.id) } } })).toBe(0);
    expect(
      await prisma.idempotencyRecord.count({
        where: { key: { in: [allocFailKey, auditFailKey] } },
      })
    ).toBe(0);

    const summaryAfter = await getMatterFinanceSummary(owner, matterId);
    expect(summaryAfter.feesDuePiastres).toBe('500000');
    const receiptAfter = await getReceipt(owner, pay.receipt!.id);
    expect(receiptAfter.isReversed).toBe(false);
  });

  it('T15a-Reg-01: blocks reversal-of-reversal, guards preview on REVERSAL/already-reversed tx (M5), and hashes transactionDate in idempotency (L1)', async () => {
    const { matterId, clientMpId } = await seedMatterWithClient('T15a-Reg-01');
    const adv = await receiveClientAdvance(owner, {
      kind: 'ADVANCE_RECEIPT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '100000',
      idempotencyKey: `t15a-reg-adv-${crypto.randomUUID()}`,
    });

    const idemKey = `t15a-reg-rev-${crypto.randomUUID()}`;
    const rev = await reverseTransaction(owner, {
      transactionId: adv.transaction.id,
      transactionDate: '2026-12-06',
      reason: 'عكس للتحقق',
      idempotencyKey: idemKey,
    });

    // L1: different transactionDate with same idempotencyKey must throw IdempotencyPayloadMismatchError
    await expect(
      reverseTransaction(owner, {
        transactionId: adv.transaction.id,
        transactionDate: '2026-12-07',
        reason: 'عكس للتحقق',
        idempotencyKey: idemKey,
      })
    ).rejects.toThrow(IdempotencyPayloadMismatchError);

    // M5: reversal preview on already-reversed original & on REVERSAL tx returns canReverse=false with no simulated releases
    const origPreview = await getTransactionReversalPreview(owner, adv.transaction.id);
    expect(origPreview.canReverse).toBe(false);
    expect(origPreview.releasedAllocationCount).toBe(0);

    const revPreview = await getTransactionReversalPreview(owner, rev.reversalTransaction.id);
    expect(revPreview.canReverse).toBe(false);
    expect(revPreview.releasedAllocationCount).toBe(0);

    // C1: reversing a REVERSAL transaction is blocked
    await expect(
      reverseTransaction(owner, {
        transactionId: rev.reversalTransaction.id,
        transactionDate: '2026-12-06',
        reason: 'محاولة عكس العكس',
        idempotencyKey: `t15a-reg-revrev-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow(ReversalBlockedError);

    // Final-audit regressions:
    // 1. FeeChargeDTO.isReversed is true on reversed agreement in getClientStatement & getMatterFinanceSummary
    const agDraft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: clientMpId,
      description: 'اتفاق لفحص isReversed',
      totalAmountPiastres: '100000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15a-reg-ag-d-${crypto.randomUUID()}`,
    });
    const agApp = await approveFeeAgreement(owner, {
      feeAgreementId: agDraft.id,
      expectedVersion: agDraft.version,
      idempotencyKey: `t15a-reg-ag-a-${crypto.randomUUID()}`,
    });
    await reverseTransaction(owner, {
      transactionId: agApp.feeAgreement.approvedTransactionId!,
      transactionDate: '2026-12-06',
      reason: 'عكس الاتفاق للتحقق',
      idempotencyKey: `t15a-reg-ag-rev-${crypto.randomUUID()}`,
    });
    const stmtAfterAgRev = await getClientStatement(owner, { clientMatterPartyId: clientMpId });
    const revCharge = stmtAfterAgRev.charges.find((c) => c.feeAgreementId === agApp.feeAgreement.id);
    expect(revCharge?.isReversed).toBe(true);
    const sumAfterAgRev = await getMatterFinanceSummary(owner, matterId);
    expect(
      sumAfterAgRev.charges.find((c) => c.feeAgreementId === agApp.feeAgreement.id)?.isReversed
    ).toBe(true);

    // 2. Blocked reversal preview returns afterBalances = null
    expect(origPreview.afterBalances).toBeNull();
    expect(revPreview.afterBalances).toBeNull();

    // 3. Reversal preview of REFUND mentions restoring released allocations
    const ag2Draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: clientMpId,
      description: 'اتفاق 2 للرد',
      totalAmountPiastres: '200000',
      agreementDate: '2026-12-06',
      chargingMethod: 'FIXED',
      idempotencyKey: `t15a-reg-ag2-d-${crypto.randomUUID()}`,
    });
    const ag2App = await approveFeeAgreement(owner, {
      feeAgreementId: ag2Draft.id,
      expectedVersion: ag2Draft.version,
      idempotencyKey: `t15a-reg-ag2-a-${crypto.randomUUID()}`,
    });
    const pay2 = await postTransaction(owner, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: clientMpId,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '150000',
      allocations: [{ feeChargeId: ag2App.charges[0]!.id, amountPiastres: '150000' }],
      idempotencyKey: `t15a-reg-pay2-${crypto.randomUUID()}`,
    });
    const ref2 = await postTransaction(owner, {
      kind: 'REFUND',
      refundOfId: pay2.transaction.id,
      transactionDate: '2026-12-06',
      paymentMethod: 'CASH',
      totalAmountPiastres: '50000',
      reason: 'رد لاختبار معاينة العكس',
      idempotencyKey: `t15a-reg-ref2-${crypto.randomUUID()}`,
    });
    const refRevPreview = await getTransactionReversalPreview(owner, ref2.transaction.id);
    expect(refRevPreview.canReverse).toBe(true);
    expect(refRevPreview.effectSummaryAr).toContain('استعادة');
  });
});
