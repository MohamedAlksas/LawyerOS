import crypto from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/parties/party-1',
}));
import { authorize } from '@/modules/identity/authorize';
import { PartyProfileClient } from '@/components/parties/party-profile-client';
import {
  EGP_CURRENCY as EGP_CURRENCY_DIRECT,
  MAX_PIASTRE_AMOUNT as MAX_PIASTRE_DIRECT,
  formatEgpPiastres as formatEgpDirect,
  parseEgpToPiastres as parseEgpDirect,
  parsePositivePiastres as parsePositiveDirect,
  piastresToEgpDecimalString as piastresToEgpDirect,
} from '@/lib/egp-money';
import {
  AlreadyReversedError,
  OpeningBalanceConflictError,
  ReversalBlockedError,
  applyLineToBucket,
  approveFeeAgreement,
  assertNotOfficeOperatingExpense,
  emptyBucket,
  getClientStatement,
  listFinanceOverview,
  postTransaction,
  recordMatterExpense,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { NotFoundError } from '@/modules/finance/finance-types';
import { financeError } from '@/modules/finance/finance-errors';
import { EgpAmount } from '@/components/finance/finance-ui-helpers';
import { statusFromFinanceErrorCode } from '@/modules/finance/finance-http';
import {
  FinanceValidationError,
  MAX_PIASTRE_AMOUNT,
  approveFeeAgreementSchema,
  assertNoPartialReversalFields,
  explicitLedgerLineInputSchema,
  feeAllocationInputSchema,
  feeInstallmentInputSchema,
  reverseTransactionSchema,
  formatEgpPiastres,
  getClientStatementSchema,
  listFinanceOverviewSchema,
  parseEgpToPiastres,
  parsePositivePiastres,
  piastresToEgpDecimalString,
  positivePiastresSchema,
  postTransactionSchema,
  saveFeeAgreementDraftSchema,
  postReimbursableExpenseSchema,
  postAdvanceSpendSchema,
  postAdvanceReceiptSchema,
  postExpenseReimbursementSchema,
  postAdvanceToFeeSchema,
  postRefundSchema,
  postFeeAdjustmentSchema,
  listExpensesSchema,
  InsufficientAdvanceError,
  RefundCapacityExceededError,
  UnsupportedTransactionKindError,
} from '@/modules/finance/finance-types';
import { createSyntheticActor } from '../helpers/party-test-helper';

describe('T13 Unit Tests: Finance Validation, Arabic/Latin Digits & BigInt Piastres', () => {
  it('parses Arabic-Indic, Persian, and Latin digits into exact BigInt piastres without floats', () => {
    expect(parsePositivePiastres('1500000')).toBe(1500000n);
    expect(parsePositivePiastres('١٥٠٠٠٠٠')).toBe(1500000n);
    expect(parsePositivePiastres('۵۰۰۰۰۰')).toBe(500000n);
    expect(parsePositivePiastres(600000)).toBe(600000n);
    expect(parsePositivePiastres(900000n)).toBe(900000n);
    expect(parsePositivePiastres('9007199254740993')).toBe(9007199254740993n);

    expect(parseEgpToPiastres('15000')).toBe(1500000n);
    expect(parseEgpToPiastres('١٥٠٠٠')).toBe(1500000n);
    expect(parseEgpToPiastres('15,000.50')).toBe(1500050n);
    expect(parseEgpToPiastres('١٥٬٠٠٠٫٢٥')).toBe(1500025n);
    expect(parseEgpToPiastres('٥٠٠٠.٥')).toBe(500050n);
  });

  it('rejects zero, negative, float, >2 decimal places, and malformed amounts', () => {
    for (const badPiastres of ['0', '٠', '-100', '-١٠٠', '12.5', 12.5, 0, -50, 0n, -1n, '1e5', 'abc', '']) {
      expect(() => parsePositivePiastres(badPiastres), String(badPiastres)).toThrow();
    }

    for (const badEgp of ['0', '0.00', '٠٫٠٠', '-500', '100.123', '١٠٠٫١٢٣', '10.5.2', 'abc', '', 15000 as unknown]) {
      expect(() => parseEgpToPiastres(badEgp as string), String(badEgp)).toThrow();
    }
  });

  it('formats exact BigInt piastres to EGP strings without float precision loss', () => {
    expect(piastresToEgpDecimalString(1500000n)).toBe('15000.00');
    expect(piastresToEgpDecimalString(500025n)).toBe('5000.25');
    expect(piastresToEgpDecimalString(9007199254740993n)).toBe('90071992547409.93');

    expect(formatEgpPiastres(1500000n)).toBe('15,000 ج.م.');
    expect(formatEgpPiastres(1500000n, { showZeroDecimals: true })).toBe('15,000.00 ج.م.');
    expect(formatEgpPiastres(1000050n, { includeCurrency: false })).toBe('10,000.50');
  });

  it('validates saveFeeAgreementDraftSchema and approveFeeAgreementSchema', () => {
    const matterId = crypto.randomUUID();
    const clientMatterPartyId = crypto.randomUUID();
    const feeAgreementId = crypto.randomUUID();

    const draftOk = saveFeeAgreementDraftSchema.safeParse({
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب الدعوى المدنية',
      totalAmountPiastres: '١٥٠٠٠٠٠',
      agreementDate: '2026-11-27',
      chargingMethod: 'INSTALLMENTS',
      idempotencyKey: 't13-draft-1',
    });
    expect(draftOk.success).toBe(true);
    if (draftOk.success) {
      expect(draftOk.data.totalAmountPiastres).toBe('1500000');
    }

    // Update without expectedVersion rejected
    expect(
      saveFeeAgreementDraftSchema.safeParse({
        feeAgreementId,
        matterId,
        clientMatterPartyId,
        description: 'تحديث',
        totalAmountPiastres: '1500000',
        agreementDate: '2026-11-27',
        chargingMethod: 'FIXED',
        idempotencyKey: 't13-draft-2',
      }).success
    ).toBe(false);

    // Zero or float rejected
    expect(
      saveFeeAgreementDraftSchema.safeParse({
        matterId,
        clientMatterPartyId,
        description: 'مرفوض',
        totalAmountPiastres: '150.5',
        agreementDate: '2026-11-27',
        chargingMethod: 'FIXED',
        idempotencyKey: 't13-draft-3',
      }).success
    ).toBe(false);

    const approveOk = approveFeeAgreementSchema.safeParse({
      feeAgreementId,
      expectedVersion: 1,
      installments: [
        { description: 'الدفعة الأولى', amountPiastres: '٦٠٠٠٠٠', dueDate: '2026-12-01' },
        { description: 'الدفعة الثانية', amountPiastres: '900000', dueDate: '2027-01-01' },
      ],
      idempotencyKey: 't13-approve-1',
    });
    expect(approveOk.success).toBe(true);
    if (approveOk.success) {
      const sum = approveOk.data.installments!.reduce((s, i) => s + BigInt(i.amountPiastres), 0n);
      expect(sum).toBe(1500000n);
    }
  });

  it('rejects unsupported kinds (OFFICE_EXPENSE, T14/T15), unbalanced allocations, empty postings, and duplicate charges', () => {
    const matterId = crypto.randomUUID();
    const clientMatterPartyId = crypto.randomUUID();
    const chargeA = crypto.randomUUID();
    const chargeB = crypto.randomUUID();

    // Valid FEE_PAYMENT with Arabic digits
    const valid = postTransactionSchema.safeParse({
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId,
      transactionDate: '2026-11-27',
      paymentMethod: 'CASH',
      totalAmountPiastres: '٥٠٠٠٠٠',
      allocations: [{ feeChargeId: chargeA, amountPiastres: '500000' }],
      idempotencyKey: 't13-pay-1',
    });
    expect(valid.success).toBe(true);

    // Unsupported OFFICE_EXPENSE and remaining future REVERSAL kind rejected
    for (const kind of ['OFFICE_EXPENSE', 'REVERSAL']) {
      expect(
        postTransactionSchema.safeParse({
          kind,
          matterId,
          clientMatterPartyId,
          transactionDate: '2026-11-27',
          paymentMethod: 'CASH',
          totalAmountPiastres: '500000',
          allocations: [{ feeChargeId: chargeA, amountPiastres: '500000' }],
          idempotencyKey: `t13-bad-kind-${kind}`,
        }).success,
        kind
      ).toBe(false);
    }

    // Empty allocations rejected
    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_PAYMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-11-27',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        allocations: [],
        idempotencyKey: 't13-empty-alloc',
      }).success
    ).toBe(false);

    // Unbalanced allocations (sum !== total) rejected
    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_PAYMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-11-27',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        allocations: [{ feeChargeId: chargeA, amountPiastres: '400000' }],
        idempotencyKey: 't13-unbal-alloc',
      }).success
    ).toBe(false);

    // Duplicate feeChargeId rejected
    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_PAYMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-11-27',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        allocations: [
          { feeChargeId: chargeA, amountPiastres: '250000' },
          { feeChargeId: chargeA, amountPiastres: '250000' },
        ],
        idempotencyKey: 't13-dup-charge',
      }).success
    ).toBe(false);

    // Explicit unbalanced or empty lines rejected
    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_PAYMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-11-27',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        allocations: [{ feeChargeId: chargeA, amountPiastres: '500000' }],
        lines: [{ side: 'DEBIT', amountPiastres: '500000' }],
        idempotencyKey: 't13-single-line',
      }).success
    ).toBe(false);

    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_PAYMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-11-27',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        allocations: [{ feeChargeId: chargeB, amountPiastres: '500000' }],
        lines: [
          { side: 'DEBIT', amountPiastres: '500000' },
          { side: 'CREDIT', amountPiastres: '400000' },
        ],
        idempotencyKey: 't13-unbal-lines',
      }).success
    ).toBe(false);

    // Empty statement scope rejected
    expect(getClientStatementSchema.safeParse({}).success).toBe(false);
    expect(getClientStatementSchema.safeParse({ matterId }).success).toBe(true);
  });

  it('maps PostgreSQL deadlock SQLSTATE 40P01 and lock contention to CONCURRENCY_CONFLICT (409)', () => {
    const rawPgDeadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    expect(financeError(rawPgDeadlock)).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });

    const prismaRawDeadlock = new Prisma.PrismaClientKnownRequestError('Raw query failed', {
      code: 'P2010',
      clientVersion: '7.10.1',
      meta: {
        code: '40P01',
        driverAdapterError: { cause: { originalCode: '40P01' } },
      },
    });
    expect(financeError(prismaRawDeadlock)).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });

    const prismaWriteConflict = new Prisma.PrismaClientKnownRequestError('Transaction deadlock', {
      code: 'P2034',
      clientVersion: '7.10.1',
    });
    expect(financeError(prismaWriteConflict)).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });

    expect(statusFromFinanceErrorCode('CONCURRENCY_CONFLICT')).toBe(409);
  });

  it('enforces boundary limits for parsePositivePiastres, parseEgpToPiastres, and formatEgpPiastres', () => {
    expect(parsePositivePiastres(MAX_PIASTRE_AMOUNT)).toBe(MAX_PIASTRE_AMOUNT);
    expect(parsePositivePiastres(MAX_PIASTRE_AMOUNT.toString())).toBe(MAX_PIASTRE_AMOUNT);
    expect(parsePositivePiastres(Number.MAX_SAFE_INTEGER)).toBe(BigInt(Number.MAX_SAFE_INTEGER));

    // > MAX_PIASTRE_AMOUNT
    expect(() => parsePositivePiastres(MAX_PIASTRE_AMOUNT + 1n)).toThrow();
    expect(() => parsePositivePiastres((MAX_PIASTRE_AMOUNT + 1n).toString())).toThrow();
    // > 32 chars
    expect(() => parsePositivePiastres('1'.repeat(33))).toThrow();
    // Unsafe / non-finite numbers
    expect(() => parsePositivePiastres(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => parsePositivePiastres(Infinity)).toThrow();
    expect(() => parsePositivePiastres(-Infinity)).toThrow();
    expect(() => parsePositivePiastres(NaN)).toThrow();

    // parseEgpToPiastres boundaries
    expect(() => parseEgpToPiastres('0,500')).toThrow();
    expect(() => parseEgpToPiastres('1 5')).toThrow();
    expect(() => parseEgpToPiastres((MAX_PIASTRE_AMOUNT / 100n + 1n).toString())).toThrow();
    expect(() => parseEgpToPiastres('1'.repeat(33))).toThrow();

    // formatEgpPiastres edge values: 0n, negative, and numeric strings
    expect(formatEgpPiastres(0n)).toBe('0 ج.م.');
    expect(formatEgpPiastres(0n, { showZeroDecimals: true })).toBe('0.00 ج.م.');
    expect(formatEgpPiastres(-1500000n)).toBe('-15,000 ج.م.');
    expect(formatEgpPiastres('1500000')).toBe('15,000 ج.م.');
    expect(formatEgpPiastres('0')).toBe('0 ج.م.');
    expect(formatEgpPiastres('-250050')).toBe('-2,500.50 ج.م.');
  });

  it('maps 40001, 55P03, sqlState, deep cause chains, and all HTTP status codes accurately', () => {
    expect(financeError({ code: '40001' })).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });
    expect(financeError({ code: '55P03' })).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });
    expect(financeError({ sqlState: '40001' })).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });
    expect(financeError({ sqlState: '55P03' })).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });

    const deepCause = {
      cause: {
        cause: {
          cause: {
            cause: {
              driverAdapterError: { sqlState: '40P01' },
            },
          },
        },
      },
    };
    expect(financeError(deepCause)).toMatchObject({
      success: false,
      code: 'CONCURRENCY_CONFLICT',
    });

    expect(statusFromFinanceErrorCode('VALIDATION_ERROR')).toBe(400);
    expect(statusFromFinanceErrorCode('UNSUPPORTED_TRANSACTION_KIND')).toBe(400);
    expect(statusFromFinanceErrorCode(undefined)).toBe(400);
    expect(statusFromFinanceErrorCode('UNAUTHENTICATED')).toBe(401);
    expect(statusFromFinanceErrorCode('MFA_REQUIRED')).toBe(401);
    expect(statusFromFinanceErrorCode('SESSION_EXPIRED')).toBe(401);
    expect(statusFromFinanceErrorCode('SESSION_INACTIVE')).toBe(401);
    expect(statusFromFinanceErrorCode('FORBIDDEN')).toBe(403);
    expect(statusFromFinanceErrorCode('CROSS_MATTER_LINK_FORBIDDEN')).toBe(403);
    expect(statusFromFinanceErrorCode('NOT_FOUND')).toBe(404);
    expect(statusFromFinanceErrorCode('CONCURRENCY_CONFLICT')).toBe(409);
    expect(statusFromFinanceErrorCode('IDEMPOTENCY_PAYLOAD_MISMATCH')).toBe(409);
    expect(statusFromFinanceErrorCode('IDEMPOTENCY_CONCURRENT_CONFLICT')).toBe(409);
    expect(statusFromFinanceErrorCode('IMMUTABLE_POSTED_RECORD')).toBe(409);
    expect(statusFromFinanceErrorCode('EXCESS_OVERPAYMENT')).toBe(409);
    expect(statusFromFinanceErrorCode('ALREADY_POSTED')).toBe(409);
    expect(statusFromFinanceErrorCode('MATTER_ARCHIVED')).toBe(409);
    expect(statusFromFinanceErrorCode('UNSUPPORTED_TRANSITION')).toBe(409);
    expect(statusFromFinanceErrorCode('DOCUMENT_NOT_READY')).toBe(409);
    expect(statusFromFinanceErrorCode('PAYLOAD_TOO_LARGE')).toBe(413);
    expect(statusFromFinanceErrorCode('INTERNAL_ERROR')).toBe(500);
  });

  it('rejects unknown/typoed keys via .strict() and maps them to Arabic messages via formatZodIssues', async () => {
    const owner = createSyntheticActor();
    const matterId = crypto.randomUUID();
    const clientMatterPartyId = crypto.randomUUID();
    const feeAgreementId = crypto.randomUUID();
    const feeChargeId = crypto.randomUUID();

    // 1. saveFeeAgreementDraftSchema: currency & documentId typo
    const draftUnknown = saveFeeAgreementDraftSchema.safeParse({
      matterId,
      clientMatterPartyId,
      description: 'اتفاق أتعاب',
      totalAmountPiastres: '150000',
      agreementDate: '2026-11-27',
      chargingMethod: 'FIXED',
      currency: 'USD',
      documentId: crypto.randomUUID(),
      idempotencyKey: 'strict-draft-1',
    });
    expect(draftUnknown.success).toBe(false);
    if (!draftUnknown.success) {
      expect(draftUnknown.error.issues.some((i) => i.code === 'unrecognized_keys')).toBe(true);
    }

    let draftErr: unknown;
    try {
      await saveFeeAgreementDraft(owner, {
        matterId,
        clientMatterPartyId,
        description: 'اتفاق أتعاب',
        totalAmountPiastres: '150000',
        agreementDate: '2026-11-27',
        chargingMethod: 'FIXED',
        currency: 'USD',
        documentId: crypto.randomUUID(),
        idempotencyKey: 'strict-draft-svc-1',
      } as unknown as Parameters<typeof saveFeeAgreementDraft>[1]);
    } catch (e) {
      draftErr = e;
    }
    expect(draftErr).toBeInstanceOf(FinanceValidationError);
    const draftFieldErrors = (draftErr as FinanceValidationError).fieldErrors ?? {};
    expect(draftFieldErrors.currency).toBe('حقل غير معروف في الطلب: currency');
    expect(draftFieldErrors.documentId).toBe('حقل غير معروف في الطلب: documentId');

    // 2. approveFeeAgreementSchema: installment typo & nested currency on installment item
    const approveTypo = approveFeeAgreementSchema.safeParse({
      feeAgreementId,
      expectedVersion: 1,
      installment: [{ description: 'قسط', amountPiastres: '100000' }],
      idempotencyKey: 'strict-approve-1',
    });
    expect(approveTypo.success).toBe(false);

    let approveErr: unknown;
    try {
      await approveFeeAgreement(owner, {
        feeAgreementId,
        expectedVersion: 1,
        installment: [{ description: 'قسط', amountPiastres: '100000' }],
        idempotencyKey: 'strict-approve-svc-1',
      } as unknown as Parameters<typeof approveFeeAgreement>[1]);
    } catch (e) {
      approveErr = e;
    }
    expect(approveErr).toBeInstanceOf(FinanceValidationError);
    expect((approveErr as FinanceValidationError).fieldErrors?.installment).toBe(
      'حقل غير معروف في الطلب: installment'
    );

    expect(
      feeInstallmentInputSchema.safeParse({
        description: 'قسط',
        amountPiastres: '100000',
        currency: 'USD',
      }).success
    ).toBe(false);

    // 3. postTransactionSchema & nested allocation/line schemas: unknown keys rejected in Arabic
    let postErr: unknown;
    try {
      await postTransaction(owner, {
        kind: 'FEE_PAYMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-11-27',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        currency: 'USD',
        allocations: [{ feeChargeId, amountPiastres: '100000', extraAllocKey: true }],
        idempotencyKey: 'strict-post-svc-1',
      } as unknown as Parameters<typeof postTransaction>[1]);
    } catch (e) {
      postErr = e;
    }
    expect(postErr).toBeInstanceOf(FinanceValidationError);
    const postFieldErrors = (postErr as FinanceValidationError).fieldErrors ?? {};
    expect(postFieldErrors.currency).toBe('حقل غير معروف في الطلب: currency');
    expect(postFieldErrors['allocations.0.extraAllocKey']).toBe(
      'حقل غير معروف في الطلب: extraAllocKey'
    );

    expect(
      feeAllocationInputSchema.safeParse({
        feeChargeId,
        amountPiastres: '100000',
        currency: 'USD',
      }).success
    ).toBe(false);
    expect(
      explicitLedgerLineInputSchema.safeParse({
        side: 'DEBIT',
        amountPiastres: '100000',
        currency: 'USD',
      }).success
    ).toBe(false);

    // 4. getClientStatementSchema & listFinanceOverviewSchema: unknown keys rejected in Arabic
    let stmtErr: unknown;
    try {
      await getClientStatement(owner, {
        matterId,
        currency: 'USD',
      } as unknown as Parameters<typeof getClientStatement>[1]);
    } catch (e) {
      stmtErr = e;
    }
    expect(stmtErr).toBeInstanceOf(FinanceValidationError);
    expect((stmtErr as FinanceValidationError).fieldErrors?.currency).toBe(
      'حقل غير معروف في الطلب: currency'
    );

    let ovErr: unknown;
    try {
      await listFinanceOverview(owner, {
        unknownFilter: 'x',
      } as unknown as Parameters<typeof listFinanceOverview>[1]);
    } catch (e) {
      ovErr = e;
    }
    expect(ovErr).toBeInstanceOf(FinanceValidationError);
    expect((ovErr as FinanceValidationError).fieldErrors?.unknownFilter).toBe(
      'حقل غير معروف في الطلب: unknownFilter'
    );
    expect(listFinanceOverviewSchema.safeParse({ unknownFilter: 'x' }).success).toBe(false);
  });

  it('returns Arabic validation messages (never English "Invalid input") for missing or wrong-type base fields', async () => {
    const owner = createSyntheticActor();

    const assertArabicMessages = (messages: string[], context: string) => {
      expect(messages.length, context).toBeGreaterThan(0);
      for (const msg of messages) {
        expect(msg, `${context}: ${msg}`).not.toMatch(/Invalid input|Expected |Required/i);
        expect(msg, `${context}: ${msg}`).toMatch(/[\u0600-\u06FF]/);
      }
    };

    const schemaCases: Array<{
      name: string;
      result: { success: boolean; error?: { issues: Array<{ message: string }> } };
    }> = [
      {
        name: 'saveFeeAgreementDraftSchema missing/wrong-type',
        result: saveFeeAgreementDraftSchema.safeParse({
          matterId: 123,
          clientMatterPartyId: null,
          description: 99,
          totalAmountPiastres: { invalid: true },
          agreementDate: 20261127,
          chargingMethod: 'INVALID_METHOD',
          idempotencyKey: undefined,
        }),
      },
      {
        name: 'approveFeeAgreementSchema missing/wrong-type',
        result: approveFeeAgreementSchema.safeParse({
          feeAgreementId: 42,
          expectedVersion: '1',
          transactionDate: 12345,
          installments: 'not-an-array',
          idempotencyKey: null,
        }),
      },
      {
        name: 'postTransactionSchema missing/wrong-type',
        result: postTransactionSchema.safeParse({
          kind: 'FEE_PAYMENT',
          matterId: undefined,
          clientMatterPartyId: 100,
          payerPartyId: 200,
          transactionDate: null,
          paymentMethod: 55,
          totalAmountPiastres: true,
          reference: 123,
          description: ['bad'],
          allocations: 'bad',
          lines: 42,
          idempotencyKey: 1,
        }),
      },
      {
        name: 'getClientStatementSchema wrong-type',
        result: getClientStatementSchema.safeParse({
          matterId: 123,
          partyId: false,
          clientMatterPartyId: {},
        }),
      },
      {
        name: 'listFinanceOverviewSchema wrong-type',
        result: listFinanceOverviewSchema.safeParse({
          matterId: 123,
          q: 456,
          page: '1',
          limit: '20',
        }),
      },
    ];

    for (const c of schemaCases) {
      expect(c.result.success, c.name).toBe(false);
      assertArabicMessages(
        c.result.error!.issues.map((i) => i.message),
        c.name
      );
    }

    // Verify service boundary formatting via formatZodIssues as well
    const serviceCalls: Array<() => Promise<unknown>> = [
      () =>
        saveFeeAgreementDraft(
          owner,
          {
            matterId: 123,
            totalAmountPiastres: { bad: 1 },
            agreementDate: null,
            idempotencyKey: undefined,
          } as unknown as Parameters<typeof saveFeeAgreementDraft>[1]
        ),
      () =>
        approveFeeAgreement(
          owner,
          {
            feeAgreementId: null,
            expectedVersion: '1',
            idempotencyKey: 123,
          } as unknown as Parameters<typeof approveFeeAgreement>[1]
        ),
      () =>
        postTransaction(
          owner,
          {
            kind: 'FEE_PAYMENT',
            matterId: 123,
            totalAmountPiastres: false,
            transactionDate: 123,
            allocations: 'bad',
            idempotencyKey: undefined,
          } as unknown as Parameters<typeof postTransaction>[1]
        ),
      () =>
        getClientStatement(
          owner,
          { matterId: 123 } as unknown as Parameters<typeof getClientStatement>[1]
        ),
      () =>
        listFinanceOverview(
          owner,
          { page: 'abc', limit: false } as unknown as Parameters<typeof listFinanceOverview>[1]
        ),
    ];

    for (const fn of serviceCalls) {
      let caught: unknown;
      try {
        await fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(FinanceValidationError);
      const msgs = Object.values((caught as FinanceValidationError).fieldErrors ?? {});
      assertArabicMessages(msgs, 'service formatZodIssues');
    }
  });

  it('gates party-finance-link by canReadFinance and authorize READ_FINANCE', () => {
    const owner = createSyntheticActor({ role: 'OWNER' });
    const maintainer = createSyntheticActor({ role: 'MAINTAINER' });
    expect(authorize(owner, 'READ_FINANCE')).toBe(true);
    expect(authorize(maintainer, 'READ_FINANCE')).toBe(false);

    const sampleParty = {
      id: crypto.randomUUID(),
      kind: 'PERSON' as const,
      name: 'موكل تجريبي',
      primaryPhone: null,
      additionalPhones: [],
      email: null,
      address: null,
      notes: null,
      identityMask: null,
      archivedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      version: 1,
      powersOfAttorney: [],
      communicationNotes: [],
    };

    const htmlHidden = renderToStaticMarkup(
      React.createElement(PartyProfileClient, {
        ownerId: owner.id,
        party: sampleParty,
        canReadFinance: false,
      })
    );
    expect(htmlHidden).not.toContain('data-testid="party-finance-link"');

    const htmlVisible = renderToStaticMarkup(
      React.createElement(PartyProfileClient, {
        ownerId: owner.id,
        party: sampleParty,
        canReadFinance: true,
      })
    );
    expect(htmlVisible).toContain('data-testid="party-finance-link"');
  });
});

describe('T14 Unit Tests: Reimbursable Expenses, Client Advances, Mixed Funding & ADR 0004 Rejection', () => {
  it('validates T14 expense, advance, reimbursement, and advance-to-fee schemas with Arabic digits', () => {
    const matterId = crypto.randomUUID();
    const clientMatterPartyId = crypto.randomUUID();
    const expenseId = crypto.randomUUID();
    const feeChargeId = crypto.randomUUID();

    // 1. Lawyer-funded reimbursable expense
    const lawyerExp = postReimbursableExpenseSchema.safeParse({
      kind: 'REIMBURSABLE_EXPENSE',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم إقامة دعوى',
      totalAmountPiastres: '١٢٠٠٠٠',
      fundingMode: 'LAWYER',
      idempotencyKey: 't14-u-1',
    });
    expect(lawyerExp.success).toBe(true);
    if (lawyerExp.success) {
      expect(lawyerExp.data.totalAmountPiastres).toBe('120000');
    }

    // 2. Mixed funding expense (400 advance + 500 lawyer = 900)
    const mixedExp = postReimbursableExpenseSchema.safeParse({
      kind: 'REIMBURSABLE_EXPENSE',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'BAILIFF_FEES',
      description: 'إعلان محضرين',
      totalAmountPiastres: '90000',
      fundingMode: 'MIXED',
      advancePartPiastres: '40000',
      lawyerPartPiastres: '50000',
      idempotencyKey: 't14-u-2',
    });
    expect(mixedExp.success).toBe(true);

    // Mismatched mixed split total rejected
    const badMixed = postReimbursableExpenseSchema.safeParse({
      kind: 'REIMBURSABLE_EXPENSE',
      matterId,
      clientMatterPartyId,
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'BAILIFF_FEES',
      description: 'إعلان محضرين',
      totalAmountPiastres: '90000',
      fundingMode: 'MIXED',
      advancePartPiastres: '40000',
      lawyerPartPiastres: '40000',
      idempotencyKey: 't14-u-3',
    });
    expect(badMixed.success).toBe(false);

    // 3. Advance spend
    expect(
      postAdvanceSpendSchema.safeParse({
        kind: 'ADVANCE_SPEND',
        matterId,
        clientMatterPartyId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'EXPERT_FEES',
        description: 'أمانة خبير',
        totalAmountPiastres: '70000',
        idempotencyKey: 't14-u-4',
      }).success
    ).toBe(true);

    // 4. Advance receipt
    expect(
      postAdvanceReceiptSchema.safeParse({
        kind: 'ADVANCE_RECEIPT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-12-04',
        paymentMethod: 'BANK_TRANSFER',
        totalAmountPiastres: '200000',
        idempotencyKey: 't14-u-5',
      }).success
    ).toBe(true);

    // 5. Expense reimbursement
    expect(
      postExpenseReimbursementSchema.safeParse({
        kind: 'EXPENSE_REIMBURSEMENT',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-12-04',
        paymentMethod: 'CASH',
        totalAmountPiastres: '120000',
        allocations: [{ expenseId, amountPiastres: '120000' }],
        idempotencyKey: 't14-u-6',
      }).success
    ).toBe(true);

    // 6. Advance to fee requires explicitClientApprovalConfirmed === true and non-empty reason
    expect(
      postAdvanceToFeeSchema.safeParse({
        kind: 'ADVANCE_TO_FEE',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-12-04',
        totalAmountPiastres: '50000',
        reason: 'موافقة الموكل كتابياً على التحويل',
        explicitClientApprovalConfirmed: true,
        allocations: [{ feeChargeId, amountPiastres: '50000' }],
        idempotencyKey: 't14-u-7',
      }).success
    ).toBe(true);

    expect(
      postAdvanceToFeeSchema.safeParse({
        kind: 'ADVANCE_TO_FEE',
        matterId,
        clientMatterPartyId,
        transactionDate: '2026-12-04',
        totalAmountPiastres: '50000',
        reason: 'موافقة الموكل',
        explicitClientApprovalConfirmed: false,
        allocations: [{ feeChargeId, amountPiastres: '50000' }],
        idempotencyKey: 't14-u-8',
      }).success
    ).toBe(false);

    // 7. listExpensesSchema
    expect(listExpensesSchema.safeParse({ matterId, page: 1, limit: 20 }).success).toBe(true);
  });

  it('maps InsufficientAdvanceError to INSUFFICIENT_ADVANCE (HTTP 409)', () => {
    const err = new InsufficientAdvanceError();
    const mapped = financeError(err);
    expect(mapped.success).toBe(false);
    if (!mapped.success) {
      expect(mapped.code).toBe('INSUFFICIENT_ADVANCE');
      expect(statusFromFinanceErrorCode(mapped.code)).toBe(409);
    }
  });

  it('handles REFUND, REVERSAL, and OPENING_BALANCE symmetrically in applyLineToBucket', () => {
    const b = emptyBucket();
    // 1. Fee payment of 1000 EGP then 400 EGP refund
    applyLineToBucket(b, 'FEE_RECEIVABLE', 'DEBIT', 100000n, 'FEE_CHARGE');
    applyLineToBucket(b, 'FEE_RECEIVABLE', 'CREDIT', 100000n, 'FEE_PAYMENT');
    applyLineToBucket(b, 'FEE_RECEIVABLE', 'DEBIT', 40000n, 'REFUND', 'FEE_PAYMENT');
    expect(b.feeReceivableCredit).toBe(60000n);
    expect(b.feesCashCollected).toBe(60000n);

    // 2. Reversal of ADVANCE_TO_FEE decrements feesSettledFromAdvance and advancesTransferredToFees
    applyLineToBucket(b, 'FEE_RECEIVABLE', 'CREDIT', 30000n, 'ADVANCE_TO_FEE');
    applyLineToBucket(b, 'CLIENT_ADVANCE', 'DEBIT', 30000n, 'ADVANCE_TO_FEE');
    applyLineToBucket(b, 'FEE_RECEIVABLE', 'DEBIT', 30000n, 'REVERSAL', 'ADVANCE_TO_FEE');
    applyLineToBucket(b, 'CLIENT_ADVANCE', 'CREDIT', 30000n, 'REVERSAL', 'ADVANCE_TO_FEE');
    expect(b.feesSettledFromAdvance).toBe(0n);
    expect(b.advancesTransferredToFees).toBe(0n);

    // 3. Reversal of REIMBURSABLE_EXPENSE reduces expenseReceivableDebit (not reimbursed)
    applyLineToBucket(b, 'EXPENSE_RECEIVABLE', 'DEBIT', 50000n, 'REIMBURSABLE_EXPENSE');
    applyLineToBucket(b, 'EXPENSE_RECEIVABLE', 'CREDIT', 50000n, 'REVERSAL', 'REIMBURSABLE_EXPENSE');
    expect(b.expenseReceivableDebit).toBe(0n);
    expect(b.expenseReceivableCredit).toBe(0n);

    // 4. OPENING_BALANCE on EXPENSE_RECEIVABLE tracks openingExpenseDebit
    applyLineToBucket(b, 'EXPENSE_RECEIVABLE', 'DEBIT', 25000n, 'OPENING_BALANCE');
    expect(b.openingExpenseDebit).toBe(25000n);
  });

  it('rejects defaulted LAWYER reimbursable:false and unnormalized Arabic office expense categories, accepts null description, and preserves MAX_PIASTRE_AMOUNT error', () => {
    expect(() =>
      assertNotOfficeOperatingExpense({
        kind: 'REIMBURSABLE_EXPENSE',
        reimbursable: false,
      })
    ).toThrow(FinanceValidationError);

    expect(() =>
      assertNotOfficeOperatingExpense({
        kind: 'REIMBURSABLE_EXPENSE',
        category: 'مصاريف اداريه',
      })
    ).toThrow(FinanceValidationError);

    const parsedNullDesc = postAdvanceReceiptSchema.safeParse({
      kind: 'ADVANCE_RECEIPT',
      matterId: crypto.randomUUID(),
      clientMatterPartyId: crypto.randomUUID(),
      transactionDate: '2026-12-04',
      paymentMethod: 'CASH',
      totalAmountPiastres: '10000',
      description: null,
      idempotencyKey: 'null-desc-1',
    });
    expect(parsedNullDesc.success).toBe(true);

    const overMax = positivePiastresSchema.safeParse((MAX_PIASTRE_AMOUNT + 1n).toString());
    expect(overMax.success).toBe(false);
    if (!overMax.success) {
      expect(overMax.error.issues[0]?.message).toContain('الحد الأقصى');
    }
  });

  it('handles all 4 H8 REVERSAL cases in applyLineToBucket', () => {
    // 1. FEE_RECEIVABLE: FEE_ADJUSTMENT credit reversal (DEBIT) restores feeReceivableDebit
    const feeBucket = emptyBucket();
    applyLineToBucket(feeBucket, 'FEE_RECEIVABLE', 'DEBIT', 100000n, 'FEE_CHARGE');
    applyLineToBucket(feeBucket, 'FEE_RECEIVABLE', 'CREDIT', 20000n, 'FEE_ADJUSTMENT');
    expect(feeBucket.feeReceivableDebit).toBe(80000n);
    applyLineToBucket(feeBucket, 'FEE_RECEIVABLE', 'DEBIT', 20000n, 'REVERSAL', 'FEE_ADJUSTMENT');
    expect(feeBucket.feeReceivableDebit).toBe(100000n);
    expect(feeBucket.feeReceivableCredit).toBe(0n);
    expect(feeBucket.feesCashCollected).toBe(0n);

    // 2. EXPENSE_RECEIVABLE: OPENING_BALANCE reversal decrements openingExpenseDebit
    const expBucket = emptyBucket();
    applyLineToBucket(expBucket, 'EXPENSE_RECEIVABLE', 'DEBIT', 45000n, 'OPENING_BALANCE');
    expect(expBucket.openingExpenseDebit).toBe(45000n);
    applyLineToBucket(expBucket, 'EXPENSE_RECEIVABLE', 'CREDIT', 45000n, 'REVERSAL', 'OPENING_BALANCE');
    expect(expBucket.expenseReceivableDebit).toBe(0n);
    expect(expBucket.openingExpenseDebit).toBe(0n);

    // 3. CLIENT_ADVANCE CREDIT: REFUND reversal restores advancesReceived instead of decrementing advancesSpent
    const advRefundBucket = emptyBucket();
    applyLineToBucket(advRefundBucket, 'CLIENT_ADVANCE', 'CREDIT', 60000n, 'ADVANCE_RECEIPT');
    applyLineToBucket(advRefundBucket, 'CLIENT_ADVANCE', 'DEBIT', 25000n, 'REFUND', 'ADVANCE_RECEIPT');
    expect(advRefundBucket.advancesReceived).toBe(35000n);
    applyLineToBucket(advRefundBucket, 'CLIENT_ADVANCE', 'CREDIT', 25000n, 'REVERSAL', 'REFUND');
    expect(advRefundBucket.advancesReceived).toBe(60000n);
    expect(advRefundBucket.advancesSpent).toBe(0n);
    expect(advRefundBucket.clientAdvanceCredit - advRefundBucket.clientAdvanceDebit).toBe(60000n);

    // 4. CLIENT_ADVANCE DEBIT: REVERSAL only decrements advancesReceived for ADVANCE_RECEIPT/MIXED_RECEIPT
    const advRevBucket = emptyBucket();
    applyLineToBucket(advRevBucket, 'CLIENT_ADVANCE', 'CREDIT', 50000n, 'ADVANCE_RECEIPT');
    applyLineToBucket(advRevBucket, 'CLIENT_ADVANCE', 'CREDIT', 30000n, 'OPENING_BALANCE');
    applyLineToBucket(advRevBucket, 'CLIENT_ADVANCE', 'DEBIT', 30000n, 'REVERSAL', 'OPENING_BALANCE');
    expect(advRevBucket.advancesReceived).toBe(50000n);
    applyLineToBucket(advRevBucket, 'CLIENT_ADVANCE', 'DEBIT', 50000n, 'REVERSAL', 'ADVANCE_RECEIPT');
    expect(advRevBucket.advancesReceived).toBe(0n);

    // 5. FEE_RECEIVABLE & EXPENSE_RECEIVABLE: REVERSAL of REFUND restores credits and feesCashCollected
    const feeRefundRevBucket = emptyBucket();
    applyLineToBucket(feeRefundRevBucket, 'FEE_RECEIVABLE', 'DEBIT', 100000n, 'FEE_CHARGE');
    applyLineToBucket(feeRefundRevBucket, 'FEE_RECEIVABLE', 'CREDIT', 100000n, 'FEE_PAYMENT');
    applyLineToBucket(feeRefundRevBucket, 'FEE_RECEIVABLE', 'DEBIT', 40000n, 'REFUND', 'FEE_PAYMENT');
    expect(feeRefundRevBucket.feeReceivableCredit).toBe(60000n);
    expect(feeRefundRevBucket.feesCashCollected).toBe(60000n);
    applyLineToBucket(feeRefundRevBucket, 'FEE_RECEIVABLE', 'CREDIT', 40000n, 'REVERSAL', 'REFUND');
    expect(feeRefundRevBucket.feeReceivableDebit).toBe(100000n);
    expect(feeRefundRevBucket.feeReceivableCredit).toBe(100000n);
    expect(feeRefundRevBucket.feesCashCollected).toBe(100000n);

    const expRefundRevBucket = emptyBucket();
    applyLineToBucket(expRefundRevBucket, 'EXPENSE_RECEIVABLE', 'DEBIT', 35000n, 'REIMBURSABLE_EXPENSE');
    applyLineToBucket(expRefundRevBucket, 'EXPENSE_RECEIVABLE', 'CREDIT', 35000n, 'EXPENSE_REIMBURSEMENT');
    applyLineToBucket(expRefundRevBucket, 'EXPENSE_RECEIVABLE', 'DEBIT', 15000n, 'REFUND', 'EXPENSE_REIMBURSEMENT');
    expect(expRefundRevBucket.expenseReceivableCredit).toBe(20000n);
    applyLineToBucket(expRefundRevBucket, 'EXPENSE_RECEIVABLE', 'CREDIT', 15000n, 'REVERSAL', 'REFUND');
    expect(expRefundRevBucket.expenseReceivableDebit).toBe(35000n);
    expect(expRefundRevBucket.expenseReceivableCredit).toBe(35000n);

    // 6. T15b: Noncash FEE_ADJUSTMENT reclassification (FEE -> ADVANCE) and its REVERSAL
    const reclassBucket = emptyBucket();
    applyLineToBucket(reclassBucket, 'FEE_RECEIVABLE', 'DEBIT', 150000n, 'FEE_CHARGE');
    applyLineToBucket(reclassBucket, 'FEE_RECEIVABLE', 'CREDIT', 50000n, 'FEE_PAYMENT');
    applyLineToBucket(reclassBucket, 'CASH_CLEARING', 'DEBIT', 50000n, 'FEE_PAYMENT');
    applyLineToBucket(reclassBucket, 'FEE_RECEIVABLE', 'DEBIT', 20000n, 'FEE_ADJUSTMENT', undefined, undefined, true);
    applyLineToBucket(reclassBucket, 'CLIENT_ADVANCE', 'CREDIT', 20000n, 'FEE_ADJUSTMENT', undefined, undefined, true);
    expect(reclassBucket.feeReceivableDebit).toBe(150000n);
    expect(reclassBucket.feeReceivableCredit).toBe(30000n);
    expect(reclassBucket.feesCashCollected).toBe(30000n);
    expect(reclassBucket.clientAdvanceCredit).toBe(20000n);
    expect(reclassBucket.advancesReceived).toBe(20000n);
    expect(reclassBucket.cashClearingDebit - reclassBucket.cashClearingCredit).toBe(50000n);

    // Reverse the reclassification
    applyLineToBucket(reclassBucket, 'FEE_RECEIVABLE', 'CREDIT', 20000n, 'REVERSAL', 'FEE_ADJUSTMENT', undefined, true);
    applyLineToBucket(reclassBucket, 'CLIENT_ADVANCE', 'DEBIT', 20000n, 'REVERSAL', 'FEE_ADJUSTMENT', undefined, true);
    expect(reclassBucket.feeReceivableCredit).toBe(50000n);
    expect(reclassBucket.feesCashCollected).toBe(50000n);
    expect(reclassBucket.clientAdvanceCredit - reclassBucket.clientAdvanceDebit).toBe(0n);
    expect(reclassBucket.advancesReceived).toBe(0n);
  });

  it('validates T15b postRefundSchema, postFeeAdjustmentSchema, and RefundCapacityExceededError mapping', () => {
    const matterId = crypto.randomUUID();
    const clientMatterPartyId = crypto.randomUUID();
    const feeChargeId = crypto.randomUUID();
    const refundOfId = crypto.randomUUID();
    const sourceTransactionId = crypto.randomUUID();

    // Valid refund
    expect(
      postRefundSchema.safeParse({
        kind: 'REFUND',
        refundOfId,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        reason: 'رد جزء من الأتعاب بالاتفاق',
        idempotencyKey: 't15b-ref-1',
      }).success
    ).toBe(true);

    // Missing reason / zero amount rejected
    expect(
      postRefundSchema.safeParse({
        kind: 'REFUND',
        refundOfId,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        reason: '   ',
        idempotencyKey: 't15b-ref-2',
      }).success
    ).toBe(false);

    expect(
      postRefundSchema.safeParse({
        kind: 'REFUND',
        refundOfId,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '0',
        reason: 'سبب',
        idempotencyKey: 't15b-ref-3',
      }).success
    ).toBe(false);

    // Valid FEE_REDUCTION
    expect(
      postFeeAdjustmentSchema.safeParse({
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId,
        clientMatterPartyId,
        feeChargeId,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '50000',
        reason: 'خصم ودي معتمد',
        idempotencyKey: 't15b-adj-1',
      }).success
    ).toBe(true);

    // Valid RECLASSIFY_FEE_TO_ADVANCE
    expect(
      postFeeAdjustmentSchema.safeParse({
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
        matterId,
        clientMatterPartyId,
        sourceTransactionId,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '50000',
        reason: 'إعادة تصنيف إلى دفعة مقدمة',
        explicitReviewConfirmed: true,
        idempotencyKey: 't15b-adj-2',
      }).success
    ).toBe(true);

    // Missing explicitReviewConfirmed rejected
    expect(
      postFeeAdjustmentSchema.safeParse({
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
        matterId,
        clientMatterPartyId,
        sourceTransactionId,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '50000',
        reason: 'إعادة تصنيف',
        explicitReviewConfirmed: false,
        idempotencyKey: 't15b-adj-3',
      }).success
    ).toBe(false);

    // Error mapping
    const errRes = financeError(new RefundCapacityExceededError());
    expect(errRes.success).toBe(false);
    if (!errRes.success) {
      expect(errRes.code).toBe('REFUND_EXCEEDS_AVAILABLE');
      expect(statusFromFinanceErrorCode(errRes.code)).toBe(409);
    }
  });

  it('rejects FEE_CHARGE in postTransaction with explicit message and rejects null/array in recordMatterExpense', async () => {
    const owner = createSyntheticActor({ role: 'OWNER' });

    await expect(
      postTransaction(owner, {
        kind: 'FEE_CHARGE',
        matterId: crypto.randomUUID(),
      } as unknown as Parameters<typeof postTransaction>[1])
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof UnsupportedTransactionKindError &&
        err.message.includes('FEE_CHARGE') &&
        err.message.includes('اتفاق الأتعاب')
      );
    });

    await expect(
      recordMatterExpense(owner, null as unknown as Parameters<typeof recordMatterExpense>[1])
    ).rejects.toThrow(FinanceValidationError);

    await expect(
      recordMatterExpense(owner, [] as unknown as Parameters<typeof recordMatterExpense>[1])
    ).rejects.toThrow(FinanceValidationError);

    const lawyerWithNullParts = postReimbursableExpenseSchema.safeParse({
      kind: 'REIMBURSABLE_EXPENSE',
      matterId: crypto.randomUUID(),
      clientMatterPartyId: crypto.randomUUID(),
      expenseDate: '2026-12-04',
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: 'رسوم',
      totalAmountPiastres: '10000',
      fundingMode: 'LAWYER',
      advancePartPiastres: null,
      lawyerPartPiastres: null,
      idempotencyKey: 'null-parts-1',
    });
    expect(lawyerWithNullParts.success).toBe(true);
  });

  it('exports client-safe BigInt money helpers from src/lib/egp-money.ts', () => {
    expect(EGP_CURRENCY_DIRECT).toBe('EGP');
    expect(MAX_PIASTRE_DIRECT).toBe(MAX_PIASTRE_AMOUNT);
    expect(parsePositiveDirect(15000)).toBe(15000n);
    expect(parseEgpDirect('١٥٬٠٠٠٫٥٠')).toBe(1500050n);
    expect(piastresToEgpDirect(1500050n)).toBe('15000.50');
    expect(formatEgpDirect(1500050n)).toBe('15,000.50 ج.م.');
  });

  it('validates reverseTransactionSchema, rejects partial-reversal fields, and maps T15a error codes to HTTP 409', () => {
    const txId = crypto.randomUUID();

    // Valid full reversal payload
    const valid = reverseTransactionSchema.safeParse({
      transactionId: txId,
      transactionDate: '2026-12-06',
      reason: 'قيد مكرر بالخطأ - لم يتم تحصيل المبلغ مرتين',
      idempotencyKey: 't15a-rev-1',
    });
    expect(valid.success).toBe(true);

    // Missing/whitespace reason rejected
    expect(
      reverseTransactionSchema.safeParse({
        transactionId: txId,
        reason: '   ',
        idempotencyKey: 't15a-rev-empty-reason',
      }).success
    ).toBe(false);

    // Unknown strict key rejected
    expect(
      reverseTransactionSchema.safeParse({
        transactionId: txId,
        reason: 'سبب صحيح',
        idempotencyKey: 't15a-rev-extra',
        unknownField: 'x',
      }).success
    ).toBe(false);

    // Explicit pre-check helper rejects partial-reversal fields
    for (const forbiddenKey of ['amountPiastres', 'partialAmountPiastres', 'amount', 'partial', 'partialAmount', 'lines']) {
      expect(() =>
        assertNoPartialReversalFields({
          transactionId: txId,
          reason: 'سبب صحيح',
          idempotencyKey: `t15a-${forbiddenKey}`,
          [forbiddenKey]: '1000',
        })
      ).toThrow(FinanceValidationError);
    }

    // postTransactionSchema continues rejecting REVERSAL
    expect(
      postTransactionSchema.safeParse({
        kind: 'REVERSAL',
        matterId: crypto.randomUUID(),
        clientMatterPartyId: crypto.randomUUID(),
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        idempotencyKey: 't15a-post-rev',
      }).success
    ).toBe(false);

    // Error mapping to 409
    const alreadyErr = new AlreadyReversedError();
    expect(financeError(alreadyErr)).toMatchObject({
      success: false,
      code: 'ALREADY_REVERSED',
    });
    expect(statusFromFinanceErrorCode('ALREADY_REVERSED')).toBe(409);

    const blockedErr = new ReversalBlockedError('محظور', [
      { code: 'HAS_UNRESOLVED_SETTLEMENTS', message: 'توجد تسويات' },
    ]);
    expect(financeError(blockedErr)).toMatchObject({
      success: false,
      code: 'REVERSAL_BLOCKED',
      blockers: [{ code: 'HAS_UNRESOLVED_SETTLEMENTS', message: 'توجد تسويات' }],
    });
    expect(statusFromFinanceErrorCode('REVERSAL_BLOCKED')).toBe(409);

    const adjBlockedErr = new ReversalBlockedError('محظور تعديل', [
      { code: 'HAS_LATER_ADJUSTMENT', message: 'توجد إعادة تصنيف' },
    ]);
    expect(financeError(adjBlockedErr)).toMatchObject({
      success: false,
      code: 'REVERSAL_BLOCKED',
      blockers: [{ code: 'HAS_LATER_ADJUSTMENT', message: 'توجد إعادة تصنيف' }],
    });

    // Synthetic ledger effect: 15,000 EGP fee + 5,000 EGP payment entered twice + 1 reversal => 10,000 EGP due, 5,000 EGP net cash
    const bucket = emptyBucket();
    applyLineToBucket(bucket, 'FEE_RECEIVABLE', 'DEBIT', 1_500_000n, 'FEE_CHARGE');
    applyLineToBucket(bucket, 'CASH_CLEARING', 'DEBIT', 500_000n, 'FEE_PAYMENT');
    applyLineToBucket(bucket, 'FEE_RECEIVABLE', 'CREDIT', 500_000n, 'FEE_PAYMENT');
    applyLineToBucket(bucket, 'CASH_CLEARING', 'DEBIT', 500_000n, 'FEE_PAYMENT');
    applyLineToBucket(bucket, 'FEE_RECEIVABLE', 'CREDIT', 500_000n, 'FEE_PAYMENT');
    // Reversal of duplicate FEE_PAYMENT
    applyLineToBucket(bucket, 'CASH_CLEARING', 'CREDIT', 500_000n, 'REVERSAL', 'FEE_PAYMENT');
    applyLineToBucket(bucket, 'FEE_RECEIVABLE', 'DEBIT', 500_000n, 'REVERSAL', 'FEE_PAYMENT');

    expect(bucket.feeReceivableDebit - bucket.feeReceivableCredit).toBe(1_000_000n);
    expect(bucket.cashClearingDebit - bucket.cashClearingCredit).toBe(500_000n);
    expect(bucket.feesCashCollected).toBe(500_000n);
  });

  it('T15c schemas validate mixed receipt distributions, opening balance requirements, and mutual exclusion on openingReceivableLineId', () => {
    const m1 = crypto.randomUUID();
    const c1 = crypto.randomUUID();
    const payer = crypto.randomUUID();
    const chargeId = crypto.randomUUID();
    const openLineId = crypto.randomUUID();

    // Valid mixed receipt
    expect(
      postTransactionSchema.safeParse({
        kind: 'MIXED_RECEIPT',
        payerPartyId: payer,
        transactionDate: '2026-12-06',
        paymentMethod: 'BANK_TRANSFER',
        totalAmountPiastres: '300000',
        distributions: [
          {
            targetKind: 'FEE_CHARGE',
            matterId: m1,
            clientMatterPartyId: c1,
            feeChargeId: chargeId,
            amountPiastres: '200000',
          },
          {
            targetKind: 'CLIENT_ADVANCE',
            matterId: m1,
            clientMatterPartyId: c1,
            amountPiastres: '100000',
          },
        ],
        idempotencyKey: 't15c-unit-mix-1',
      }).success
    ).toBe(true);

    // Mismatched sum rejected
    expect(
      postTransactionSchema.safeParse({
        kind: 'MIXED_RECEIPT',
        payerPartyId: payer,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '300000',
        distributions: [
          {
            targetKind: 'CLIENT_ADVANCE',
            matterId: m1,
            clientMatterPartyId: c1,
            amountPiastres: '200000',
          },
        ],
        idempotencyKey: 't15c-unit-mix-bad',
      }).success
    ).toBe(false);

    // Opening balance requires ownerReviewConfirmed: true, sourceReference, and >= 1 positive amount
    expect(
      postTransactionSchema.safeParse({
        kind: 'OPENING_BALANCE',
        matterId: m1,
        clientMatterPartyId: c1,
        cutoverDate: '2026-12-01',
        sourceReference: 'PAPER-01',
        ownerReviewConfirmed: true,
        openingFeesPiastres: '100000',
        idempotencyKey: 't15c-unit-open-ok',
      }).success
    ).toBe(true);

    expect(
      postTransactionSchema.safeParse({
        kind: 'OPENING_BALANCE',
        matterId: m1,
        clientMatterPartyId: c1,
        cutoverDate: '2026-12-01',
        sourceReference: 'PAPER-01',
        ownerReviewConfirmed: true,
        idempotencyKey: 't15c-unit-open-empty',
      }).success
    ).toBe(false);

    // Mutual exclusion on feeAllocationInputSchema
    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_PAYMENT',
        matterId: m1,
        clientMatterPartyId: c1,
        transactionDate: '2026-12-06',
        paymentMethod: 'CASH',
        totalAmountPiastres: '100000',
        allocations: [
          {
            feeChargeId: chargeId,
            openingReceivableLineId: openLineId,
            amountPiastres: '100000',
          },
        ],
        idempotencyKey: 't15c-unit-alloc-both',
      }).success
    ).toBe(false);
  });

  it('validates FEE_REDUCTION with openingReceivableLineId and rejects providing both or neither', () => {
    const m1 = '00000000-0000-4000-8000-000000000001';
    const c1 = '00000000-0000-4000-8000-000000000002';
    const chargeId = '00000000-0000-4000-8000-000000000003';
    const openLineId = '00000000-0000-4000-8000-000000000004';

    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId: m1,
        clientMatterPartyId: c1,
        openingReceivableLineId: openLineId,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '50000',
        reason: 'تخفيض رصيد افتتاحي',
        idempotencyKey: 't15b-unit-red-open-ok',
      }).success
    ).toBe(true);

    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId: m1,
        clientMatterPartyId: c1,
        feeChargeId: chargeId,
        openingReceivableLineId: openLineId,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '50000',
        reason: 'تخفيض مكرر',
        idempotencyKey: 't15b-unit-red-both',
      }).success
    ).toBe(false);

    expect(
      postTransactionSchema.safeParse({
        kind: 'FEE_ADJUSTMENT',
        adjustmentType: 'FEE_REDUCTION',
        matterId: m1,
        clientMatterPartyId: c1,
        transactionDate: '2026-12-06',
        totalAmountPiastres: '50000',
        reason: 'بدون هدف',
        idempotencyKey: 't15b-unit-red-none',
      }).success
    ).toBe(false);
  });

  it('maps OpeningBalanceConflictError to HTTP 409 and preserves postFeeAdjustmentSchema discriminatedUnion fieldErrors', () => {
    const conflictErr = new OpeningBalanceConflictError('مرجع مكرر');
    expect(conflictErr.code).toBe('OPENING_BALANCE_CONFLICT');
    expect(statusFromFinanceErrorCode(conflictErr.code)).toBe(409);

    const parsedInvalid = postFeeAdjustmentSchema.safeParse({
      kind: 'FEE_ADJUSTMENT',
      adjustmentType: 'RECLASSIFY_FEE_TO_ADVANCE',
      matterId: '00000000-0000-4000-8000-000000000001',
      clientMatterPartyId: '00000000-0000-4000-8000-000000000002',
      transactionDate: '2026-12-06',
      totalAmountPiastres: '10000',
      reason: 'اختبار التحقق',
      idempotencyKey: 't15b-unit-reclass-no-target',
    });
    expect(parsedInvalid.success).toBe(false);
    if (!parsedInvalid.success) {
      const flat = parsedInvalid.error.flatten();
      const fieldErrors = flat.fieldErrors as Record<string, string[] | undefined>;
      expect(fieldErrors.sourceTransactionId).toBeDefined();
    }
  });

  it('rejects empty string in piastresToEgpDecimalString and formatEgpPiastres instead of returning 0.00', () => {
    expect(() => piastresToEgpDirect('')).toThrow();
    expect(() => formatEgpDirect('')).toThrow();
  });

  it('renders EgpAmount with only numeric amount inside <bdi dir="ltr"> and currency outside', () => {
    const html = renderToStaticMarkup(React.createElement(EgpAmount, { piastres: '150000' }));
    expect(html).toContain('<bdi dir="ltr">1,500</bdi>');
    expect(html).toContain('<span>ج.م.</span>');
    expect(html).not.toContain('ج.م.</bdi>');
  });

  it('listFinanceOverview checks matter existence before party-matter scope mismatch (404 before 403)', async () => {
    const owner = {
      id: 'owner-1',
      email: 'owner@example.com',
      name: 'Owner',
      role: 'OWNER' as const,
      sessionId: 'sess-1',
      twoFactorVerified: true,
    };
    const fakeTx = {
      party: {
        findUnique: vi.fn().mockResolvedValue({ id: '00000000-0000-4000-8000-000000000001' }),
      },
      matter: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      matterParty: {
        findUnique: vi.fn(),
      },
    };
    const fakeDb = {
      $transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) => fn(fakeTx),
    };

    await expect(
      listFinanceOverview(
        owner,
        {
          partyId: '00000000-0000-4000-8000-000000000001',
          matterId: '00000000-0000-4000-8000-000000000099',
        },
        { prismaOverride: fakeDb as unknown as Parameters<typeof listFinanceOverview>[2] extends { prismaOverride?: infer D } ? D : never }
      )
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(fakeTx.matterParty.findUnique).not.toHaveBeenCalled();
  });
});
