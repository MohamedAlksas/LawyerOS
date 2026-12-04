import crypto from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import {
  formatUtcDateToIsoDate,
  getCairoTodayDateString,
  parseCalendarDateToUtcDate,
} from '@/lib/cairo-date';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  resolveConcurrentIdempotency,
  runWithIdempotencyRetry,
} from '@/lib/idempotency';
import { normalizeArabicDigits, normalizeArabicText } from '@/lib/normalization';
import { assertLinkableDocument } from '@/modules/documents/document-service';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import type { Actor, Permission } from '@/modules/identity/types';
import { getCairoYear } from '@/modules/matters/file-code-allocator';
import { allocateReceiptNumber } from './receipt-allocator';
import {
  ADMINISTRATIVE_RECEIPT_NOTICE_AR,
  AlreadyPostedError,
  ConcurrencyConflictError,
  DOCUMENTED_FUTURE_TRANSACTION_KINDS,
  EGP_CURRENCY,
  ExcessAllocationError,
  FinanceValidationError,
  ImmutablePostedRecordError,
  InsufficientAdvanceError,
  MatterArchivedError,
  NotFoundError,
  SUPPORTED_FINANCE_TRANSACTION_KINDS,
  ScopeMismatchError,
  UnauthorizedError,
  UnsupportedTransactionKindError,
  UnsupportedTransitionError,
  approveFeeAgreementSchema,
  formatEgpPiastres,
  getClientStatementSchema,
  listExpensesSchema,
  listFinanceOverviewSchema,
  postAdvanceReceiptSchema,
  postAdvanceSpendSchema,
  postAdvanceToFeeSchema,
  postExpenseReimbursementSchema,
  postFeePaymentSchema,
  postReimbursableExpenseSchema,
  saveFeeAgreementDraftSchema,
  type AdvanceApplicationDTO,
  type ApproveFeeAgreementInput,
  type ApproveFeeAgreementResult,
  type ClientMatterBalanceDTO,
  type ClientStatementDTO,
  type ExpenseDTO,
  type FeeAgreementDTO,
  type FeeChargeDTO,
  type FinanceBalanceBreakdown,
  type FinanceExecutionOptions,
  type FinanceOverviewDTO,
  type GetClientStatementParams,
  type ListExpensesParams,
  type ListFinanceOverviewParams,
  type MatterFinanceSummaryDTO,
  type MoneyAccountType,
  type MoneyAllocationDTO,
  type MoneyLineDTO,
  type PaymentMethod,
  type PostAdvanceReceiptInput,
  type PostAdvanceSpendInput,
  type PostAdvanceToFeeInput,
  type PostExpenseReimbursementInput,
  type PostFeePaymentInput,
  type PostNonReceiptTransactionResult,
  type PostReceiptTransactionResult,
  type PostReimbursableExpenseInput,
  type PostTransactionInput,
  type PostTransactionResult,
  type ReceiptDTO,
  type ReceiptHeaderSnapshot,
  type SaveFeeAgreementDraftInput,
  type SelectableFinanceMatterDTO,
  type TransactionDTO,
} from './finance-types';

const UNSUPPORTED_OFFICE_EXPENSE_CATEGORY_KEYS = new Set([
  'RENT',
  'OFFICE_RENT',
  'INTERNET',
  'UTILITIES',
  'OFFICE_SUPPLIES',
  'OVERHEAD',
  'OFFICE_EXPENSE',
  'OFFICE_OPERATING',
  'إيجار',
  'ايجار',
  'إيجار المكتب',
  'ايجار المكتب',
  'إنترنت',
  'انترنت',
  'مرافق',
  'كهرباء',
  'مياه',
  'أدوات مكتبية',
  'ادوات مكتبية',
  'مصاريف مكتب',
  'مصاريف إدارية',
  'مصاريف ادارية',
  'نثريات مكتب',
]);

export function assertNotOfficeOperatingExpense(rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return;
  }
  const obj = rawInput as Record<string, unknown>;
  const rawKind = typeof obj.kind === 'string' ? obj.kind.trim().toUpperCase() : '';
  if (rawKind === 'OFFICE_EXPENSE') {
    throw new UnsupportedTransactionKindError(
      'مصاريف التشغيل الإدارية للمكتب (OFFICE_EXPENSE) مستبعدة من النظام وفق قرار ADR 0004 ولا يمكن تسجيلها.'
    );
  }
  const rawFundingMode =
    typeof obj.fundingMode === 'string' ? obj.fundingMode.trim().toUpperCase() : '';
  const rawFunding = typeof obj.funding === 'string' ? obj.funding.trim().toUpperCase() : '';
  if (rawFundingMode === 'OFFICE' || rawFunding === 'OFFICE') {
    throw new UnsupportedTransactionKindError(
      'تمويل مصاريف التشغيل المكتبية (OFFICE) مستبعد من النظام وفق قرار ADR 0004 ولا يمكن تسجيله.'
    );
  }
  const rawCategory = typeof obj.category === 'string' ? obj.category.trim() : '';
  if (
    rawCategory &&
    (UNSUPPORTED_OFFICE_EXPENSE_CATEGORY_KEYS.has(rawCategory) ||
      UNSUPPORTED_OFFICE_EXPENSE_CATEGORY_KEYS.has(rawCategory.toUpperCase()))
  ) {
    throw new FinanceValidationError(
      'تصنيف مصاريف التشغيل المكتبية (إيجار/إنترنت/مرافق/أدوات مكتبية) مستبعد من الإصدار الأول وفق قرار ADR 0004.',
      { category: 'تصنيف مصاريف المكتب الإدارية غير مدعوم في هذا الإصدار' }
    );
  }
  if (rawFundingMode === 'LAWYER' && obj.reimbursable === false) {
    throw new FinanceValidationError(
      'المصاريف غير القابلة للاسترداد من الموكل مستبعدة من الإصدار الأول وفق قرار ADR 0004.',
      { reimbursable: 'مصروف المحامي على القضية يجب أن يكون قابلاً للاسترداد من الموكل' }
    );
  }
}

function getDb(options?: FinanceExecutionOptions): PrismaClient {
  return options?.prismaOverride ?? getPrismaClient();
}

function assertActorAuthorized(actor: Actor | undefined | null, permission: Permission): Actor {
  if (!actor || !actor.id || !actor.role) {
    throw new UnauthorizedError('غير مصرح. يرجى تسجيل الدخول أولاً.');
  }
  assertAuthorized(actor, permission);
  return actor;
}

function assertValidUuid(value: string | undefined | null, label: string): string {
  const parsed = z
    .string()
    .uuid()
    .safeParse(typeof value === 'string' ? value.trim() : value);
  if (!parsed.success) {
    throw new FinanceValidationError(`معرف ${label} غير صالح.`);
  }
  return parsed.data;
}

function formatZodIssues(err: {
  issues: Array<{ code?: string; path: PropertyKey[]; message: string; keys?: PropertyKey[] }>;
}): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of err.issues) {
    if (issue.code === 'unrecognized_keys') {
      const prefix = issue.path.map(String).join('.');
      const keys = Array.isArray(issue.keys) ? issue.keys.map(String) : [];
      if (keys.length > 0) {
        for (const unknownKey of keys) {
          const fullKey = prefix ? `${prefix}.${unknownKey}` : unknownKey;
          if (!fieldErrors[fullKey]) {
            fieldErrors[fullKey] = `حقل غير معروف في الطلب: ${unknownKey}`;
          }
        }
      } else {
        const key = prefix || 'input';
        if (!fieldErrors[key]) {
          fieldErrors[key] = 'حقل غير معروف في الطلب.';
        }
      }
      continue;
    }
    const key = issue.path.map(String).join('.') || 'input';
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return fieldErrors;
}

async function runFinanceCommand<T>(
  prisma: PrismaClient,
  params: { actorId: string; commandType: string; key: string; payload: unknown },
  executeTx: (tx: Prisma.TransactionClient, idempotencyRecordId: string) => Promise<{
    value: T;
    resultType: string;
    resultId: string;
    resultPayload: Record<string, unknown>;
  }>,
  loadReplay: (tx: Prisma.TransactionClient, resultId: string, resultPayload: unknown) => Promise<T>
): Promise<T> {
  const runOnce = () =>
    prisma.$transaction(async (tx) => {
      const claim = await claimIdempotencyKey(tx, params);
      if (claim.isReplay) {
        if (!claim.resultId) {
          throw new FinanceValidationError('تعذر استرجاع نتيجة العملية المكررة.');
        }
        return loadReplay(tx, claim.resultId, claim.resultPayload);
      }

      const idempRow = await tx.idempotencyRecord.findUniqueOrThrow({
        where: {
          actorId_commandType_key: {
            actorId: params.actorId,
            commandType: params.commandType,
            key: params.key,
          },
        },
        select: { id: true },
      });

      const outcome = await executeTx(tx, idempRow.id);

      await completeIdempotencyKey(tx, {
        actorId: params.actorId,
        commandType: params.commandType,
        key: params.key,
        resultType: outcome.resultType,
        resultId: outcome.resultId,
        resultPayload: outcome.resultPayload,
      });

      return outcome.value;
    });

  return runWithIdempotencyRetry(runOnce, async () => {
    const resolved = await resolveConcurrentIdempotency(prisma, params);
    if (!resolved?.resultId) return { resolved: false };
    const value = await prisma.$transaction((tx) =>
      loadReplay(tx, resolved.resultId!, resolved.resultPayload)
    );
    return { resolved: true, value };
  });
}

async function ensureMatterClientAccount(
  tx: Prisma.TransactionClient,
  type: 'FEE_RECEIVABLE' | 'FEE_BASIS' | 'EXPENSE_RECEIVABLE' | 'CLIENT_ADVANCE',
  matterId: string,
  clientMatterPartyId: string
): Promise<string> {
  const existing = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "money_account"
    WHERE "type" = ${type}::"MoneyAccountType"
      AND "matter_id" = ${matterId}
      AND "client_matter_party_id" = ${clientMatterPartyId}
  `;
  if (existing.length > 0) {
    return existing[0].id;
  }

  const candidateId = crypto.randomUUID();
  await tx.$executeRaw`
    INSERT INTO "money_account" ("id", "type", "matter_id", "client_matter_party_id", "cash_method", "currency", "created_at")
    VALUES (${candidateId}, ${type}::"MoneyAccountType", ${matterId}, ${clientMatterPartyId}, NULL, 'EGP', NOW())
    ON CONFLICT ("type", "matter_id", "client_matter_party_id")
    WHERE "type" IN ('FEE_RECEIVABLE', 'FEE_BASIS', 'EXPENSE_RECEIVABLE', 'CLIENT_ADVANCE')
      AND "matter_id" IS NOT NULL
      AND "client_matter_party_id" IS NOT NULL
    DO NOTHING
  `;

  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "money_account"
    WHERE "type" = ${type}::"MoneyAccountType"
      AND "matter_id" = ${matterId}
      AND "client_matter_party_id" = ${clientMatterPartyId}
  `;

  if (!rows || rows.length === 0) {
    throw new Error(`Failed to resolve money account ${type} for matter ${matterId}`);
  }
  return rows[0].id;
}

async function ensureCashClearingAccount(
  tx: Prisma.TransactionClient,
  cashMethod: PaymentMethod
): Promise<string> {
  const existing = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "money_account"
    WHERE "type" = 'CASH_CLEARING'::"MoneyAccountType"
      AND "cash_method" = ${cashMethod}::"PaymentMethod"
  `;
  if (existing.length > 0) {
    return existing[0].id;
  }

  const candidateId = crypto.randomUUID();
  await tx.$executeRaw`
    INSERT INTO "money_account" ("id", "type", "matter_id", "client_matter_party_id", "cash_method", "currency", "created_at")
    VALUES (${candidateId}, 'CASH_CLEARING'::"MoneyAccountType", NULL, NULL, ${cashMethod}::"PaymentMethod", 'EGP', NOW())
    ON CONFLICT ("type", "cash_method")
    WHERE "type" = 'CASH_CLEARING' AND "cash_method" IS NOT NULL
    DO NOTHING
  `;

  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "money_account"
    WHERE "type" = 'CASH_CLEARING'::"MoneyAccountType"
      AND "cash_method" = ${cashMethod}::"PaymentMethod"
  `;

  if (!rows || rows.length === 0) {
    throw new Error(`Failed to resolve CASH_CLEARING account for method ${cashMethod}`);
  }
  return rows[0].id;
}

async function computeNetAllocatedMap(
  tx: Prisma.TransactionClient | PrismaClient,
  receivableLineIds: string[]
): Promise<Map<string, bigint>> {
  const map = new Map<string, bigint>();
  if (receivableLineIds.length === 0) return map;

  const allocs = await tx.moneyAllocation.findMany({
    where: {
      receivableLineId: { in: receivableLineIds },
      settlementLine: { transaction: { status: 'POSTED' } },
      OR: [
        { adjustmentTransactionId: null },
        { adjustmentTransaction: { status: 'POSTED' } },
      ],
    },
    select: {
      receivableLineId: true,
      action: true,
      amountPiastres: true,
    },
  });

  for (const row of allocs) {
    const prev = map.get(row.receivableLineId) ?? 0n;
    const delta = row.action === 'APPLY' ? row.amountPiastres : -row.amountPiastres;
    map.set(row.receivableLineId, prev + delta);
  }
  return map;
}

async function loadFeeAgreementsDTO(
  tx: Prisma.TransactionClient | PrismaClient,
  where: Prisma.FeeAgreementWhereInput,
  options?: { skip?: number; take?: number; canReadDocuments?: boolean }
): Promise<FeeAgreementDTO[]> {
  const rows = await tx.feeAgreement.findMany({
    where,
    include: {
      matter: { select: { fileCode: true, title: true, status: true, archivedAt: true } },
      clientMatterParty: {
        select: {
          partyId: true,
          party: { select: { name: true } },
        },
      },
      charges: {
        orderBy: [{ installmentNumber: 'asc' }, { id: 'asc' }],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(options?.skip !== undefined ? { skip: options.skip } : {}),
    ...(options?.take !== undefined ? { take: options.take } : {}),
  });

  const receivableLineIds = rows.flatMap((ag) => ag.charges.map((c) => c.receivableLineId));
  const allocatedMap = await computeNetAllocatedMap(tx, receivableLineIds);
  const canReadDocuments = options?.canReadDocuments ?? true;

  return rows.map((ag) => ({
    id: ag.id,
    matterId: ag.matterId,
    matterFileCode: ag.matter.fileCode,
    matterTitle: ag.matter.title,
    matterArchived: ag.matter.archivedAt !== null || ag.matter.status === 'ARCHIVED',
    clientMatterPartyId: ag.clientMatterPartyId,
    clientPartyId: ag.clientMatterParty.partyId,
    clientName: ag.clientMatterParty.party.name,
    description: ag.description,
    totalAmountPiastres: ag.totalAmountPiastres.toString(),
    currency: EGP_CURRENCY,
    agreementDate: formatUtcDateToIsoDate(ag.agreementDate) ?? '',
    chargingMethod: ag.chargingMethod,
    agreementDocumentId: canReadDocuments ? ag.agreementDocumentId : null,
    status: ag.status,
    approvedTransactionId: ag.approvedTransactionId,
    approvedAt: ag.approvedAt ? ag.approvedAt.toISOString() : null,
    approvedById: ag.approvedById,
    notes: ag.notes,
    version: ag.version,
    createdAt: ag.createdAt.toISOString(),
    updatedAt: ag.updatedAt.toISOString(),
    charges: ag.charges.map((c) => {
      const allocated = allocatedMap.get(c.receivableLineId) ?? 0n;
      const remaining = c.amountPiastres - allocated;
      return {
        id: c.id,
        feeAgreementId: c.feeAgreementId,
        matterId: c.matterId,
        clientMatterPartyId: c.clientMatterPartyId,
        clientPartyId: ag.clientMatterParty.partyId,
        clientName: ag.clientMatterParty.party.name,
        installmentNumber: c.installmentNumber,
        description: c.description,
        dueDate: formatUtcDateToIsoDate(c.dueDate),
        amountPiastres: c.amountPiastres.toString(),
        allocatedPiastres: allocated.toString(),
        remainingPiastres: remaining.toString(),
        currency: EGP_CURRENCY,
        receivableLineId: c.receivableLineId,
        createdAt: c.createdAt.toISOString(),
      };
    }),
  }));
}

function formatProceedingLabel(proc: {
  instance: string;
  numberText: string | null;
  yearLabel: string | null;
  court: { name: string };
} | null): string | null {
  if (!proc) return null;
  const numPart =
    proc.numberText && proc.yearLabel
      ? `${proc.numberText}/${proc.yearLabel}`
      : proc.numberText ?? proc.yearLabel ?? '';
  return [proc.court.name, numPart].filter(Boolean).join(' — ') || proc.instance;
}

async function loadExpensesDTO(
  tx: Prisma.TransactionClient | PrismaClient,
  where: Prisma.ExpenseWhereInput,
  options?: { skip?: number; take?: number; canReadDocuments?: boolean }
): Promise<ExpenseDTO[]> {
  const rows = await tx.expense.findMany({
    where,
    include: {
      matter: { select: { fileCode: true, title: true } },
      proceeding: {
        select: {
          instance: true,
          numberText: true,
          yearLabel: true,
          court: { select: { name: true } },
        },
      },
      clientMatterParty: {
        select: {
          partyId: true,
          party: { select: { name: true } },
        },
      },
      evidenceDocument: { select: { title: true } },
    },
    orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
    ...(options?.skip !== undefined ? { skip: options.skip } : {}),
    ...(options?.take !== undefined ? { take: options.take } : {}),
  });

  const lawyerLineIds = rows
    .filter((r) => r.funding === 'LAWYER')
    .map((r) => r.ledgerLineId);
  const allocatedMap = await computeNetAllocatedMap(tx, lawyerLineIds);
  const canReadDocuments = options?.canReadDocuments ?? true;

  return rows.map((row) => {
    const allocated = row.funding === 'LAWYER' ? (allocatedMap.get(row.ledgerLineId) ?? 0n) : 0n;
    const remaining = row.funding === 'LAWYER' ? row.amountPiastres - allocated : 0n;
    return {
      id: row.id,
      expenseGroupId: row.expenseGroupId,
      matterId: row.matterId,
      matterFileCode: row.matter.fileCode,
      matterTitle: row.matter.title,
      proceedingId: row.proceedingId,
      proceedingLabel: formatProceedingLabel(row.proceeding),
      clientMatterPartyId: row.clientMatterPartyId,
      clientPartyId: row.clientMatterParty.partyId,
      clientName: row.clientMatterParty.party.name,
      description: row.description,
      category: row.category,
      expenseDate: formatUtcDateToIsoDate(row.expenseDate) ?? '',
      amountPiastres: row.amountPiastres.toString(),
      allocatedPiastres: allocated.toString(),
      remainingPiastres: remaining.toString(),
      currency: EGP_CURRENCY,
      funding: row.funding,
      reimbursable: row.reimbursable,
      evidenceDocumentId: canReadDocuments ? row.evidenceDocumentId : null,
      evidenceDocumentTitle: canReadDocuments ? (row.evidenceDocument?.title ?? null) : null,
      transactionId: row.transactionId,
      ledgerLineId: row.ledgerLineId,
      createdAt: row.createdAt.toISOString(),
      createdById: row.createdById,
    };
  });
}

async function loadTransactionsDTO(
  tx: Prisma.TransactionClient | PrismaClient,
  where: Prisma.MoneyTransactionWhereInput,
  take?: number,
  options?: { canReadDocuments?: boolean }
): Promise<TransactionDTO[]> {
  const canReadDocuments = options?.canReadDocuments ?? true;
  const rows = await tx.moneyTransaction.findMany({
    where,
    include: {
      matter: { select: { fileCode: true, title: true, status: true, archivedAt: true } },
      payerParty: { select: { name: true } },
      receipt: { select: { id: true, receiptNumber: true } },
      expenses: {
        include: {
          matter: { select: { fileCode: true, title: true } },
          proceeding: {
            select: {
              instance: true,
              numberText: true,
              yearLabel: true,
              court: { select: { name: true } },
            },
          },
          clientMatterParty: {
            select: { partyId: true, party: { select: { name: true } } },
          },
          evidenceDocument: { select: { title: true } },
        },
        orderBy: [{ funding: 'asc' }, { id: 'asc' }],
      },
      lines: {
        include: {
          account: { select: { type: true } },
          settlementAllocations: {
            include: {
              receivableLine: {
                include: {
                  feeCharge: { select: { id: true, description: true } },
                  expense: { select: { id: true, description: true } },
                },
              },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
          advanceDebitApplications: {
            where: { reversalOfId: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
    orderBy: [{ transactionDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    ...(take ? { take } : {}),
  });

  const lawyerExpenseLineIds = rows.flatMap((r) =>
    r.expenses.filter((e) => e.funding === 'LAWYER').map((e) => e.ledgerLineId)
  );
  const expAllocatedMap = await computeNetAllocatedMap(tx, lawyerExpenseLineIds);

  return rows.map((row) => {
    const lines: MoneyLineDTO[] = row.lines.map((l) => ({
      id: l.id,
      transactionId: l.transactionId,
      accountId: l.accountId,
      accountType: l.account.type,
      side: l.side,
      amountPiastres: l.amountPiastres.toString(),
      currency: EGP_CURRENCY,
      matterId: l.matterId,
      clientMatterPartyId: l.clientMatterPartyId,
      description: l.description,
    }));

    const allocations: MoneyAllocationDTO[] = row.lines.flatMap((l) =>
      l.settlementAllocations.map((a) => {
        const feeCharge = a.receivableLine.feeCharge ?? null;
        const expense = a.receivableLine.expense ?? null;
        return {
          id: a.id,
          settlementLineId: a.settlementLineId,
          receivableLineId: a.receivableLineId,
          feeChargeId: feeCharge?.id ?? null,
          feeChargeDescription: feeCharge?.description ?? null,
          expenseId: expense?.id ?? null,
          expenseDescription: expense?.description ?? null,
          amountPiastres: a.amountPiastres.toString(),
          currency: EGP_CURRENCY,
          action: a.action,
          createdAt: a.createdAt.toISOString(),
        };
      })
    );

    const expenses: ExpenseDTO[] = row.expenses.map((e) => {
      const allocated = e.funding === 'LAWYER' ? (expAllocatedMap.get(e.ledgerLineId) ?? 0n) : 0n;
      const remaining = e.funding === 'LAWYER' ? e.amountPiastres - allocated : 0n;
      return {
        id: e.id,
        expenseGroupId: e.expenseGroupId,
        matterId: e.matterId,
        matterFileCode: e.matter.fileCode,
        matterTitle: e.matter.title,
        proceedingId: e.proceedingId,
        proceedingLabel: formatProceedingLabel(e.proceeding),
        clientMatterPartyId: e.clientMatterPartyId,
        clientPartyId: e.clientMatterParty.partyId,
        clientName: e.clientMatterParty.party.name,
        description: e.description,
        category: e.category,
        expenseDate: formatUtcDateToIsoDate(e.expenseDate) ?? '',
        amountPiastres: e.amountPiastres.toString(),
        allocatedPiastres: allocated.toString(),
        remainingPiastres: remaining.toString(),
        currency: EGP_CURRENCY,
        funding: e.funding,
        reimbursable: e.reimbursable,
        evidenceDocumentId: canReadDocuments ? e.evidenceDocumentId : null,
        evidenceDocumentTitle: canReadDocuments ? (e.evidenceDocument?.title ?? null) : null,
        transactionId: e.transactionId,
        ledgerLineId: e.ledgerLineId,
        createdAt: e.createdAt.toISOString(),
        createdById: e.createdById,
      };
    });

    const advanceApplications: AdvanceApplicationDTO[] = row.lines.flatMap((l) =>
      l.advanceDebitApplications.map((app) => ({
        id: app.id,
        advanceSourceCreditLineId: app.advanceSourceCreditLineId,
        advanceDebitLineId: app.advanceDebitLineId,
        targetLineId: app.targetLineId,
        amountPiastres: app.amountPiastres.toString(),
        currency: EGP_CURRENCY,
        createdAt: app.createdAt.toISOString(),
      }))
    );

    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      transactionDate: formatUtcDateToIsoDate(row.transactionDate) ?? '',
      currency: EGP_CURRENCY,
      totalAmountPiastres: row.totalAmountPiastres.toString(),
      paymentMethod: row.paymentMethod,
      reference: row.reference,
      description: row.description,
      reason: row.reason,
      matterId: row.matterId,
      matterFileCode: row.matter?.fileCode ?? null,
      matterTitle: row.matter?.title ?? null,
      payerPartyId: row.payerPartyId,
      payerName: row.payerParty?.name ?? null,
      postedById: row.postedById,
      postedAt: row.postedAt ? row.postedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      lines,
      allocations,
      expenses,
      advanceApplications,
      receiptId: row.receipt?.id ?? null,
      receiptNumber: row.receipt?.receiptNumber ?? null,
    };
  });
}

function mapReceiptToDTO(row: {
  id: string;
  transactionId: string;
  receiptNumber: string;
  year: number;
  paymentMethod: PaymentMethod;
  payerName: string;
  amountPiastres: bigint;
  issuedAt: Date;
  issuedById: string;
  headerSnapshot: Prisma.JsonValue;
}): ReceiptDTO {
  const rawSnapshot =
    row.headerSnapshot && typeof row.headerSnapshot === 'object' && !Array.isArray(row.headerSnapshot)
      ? (row.headerSnapshot as Record<string, unknown>)
      : {};
  const headerSnapshot: ReceiptHeaderSnapshot = {
    ...(rawSnapshot as unknown as ReceiptHeaderSnapshot),
    allocations: Array.isArray(rawSnapshot.allocations)
      ? (rawSnapshot.allocations as ReceiptHeaderSnapshot['allocations'])
      : [],
  };

  return {
    id: row.id,
    transactionId: row.transactionId,
    receiptNumber: row.receiptNumber,
    year: row.year,
    paymentMethod: row.paymentMethod,
    payerName: row.payerName,
    amountPiastres: row.amountPiastres.toString(),
    currency: EGP_CURRENCY,
    issuedAt: row.issuedAt.toISOString(),
    issuedById: row.issuedById,
    headerSnapshot,
    administrativeNotice: ADMINISTRATIVE_RECEIPT_NOTICE_AR,
  };
}

interface AccountBucketTotals {
  feeReceivableDebit: bigint;
  feeReceivableCredit: bigint;
  feesCashCollected: bigint;
  feesSettledFromAdvance: bigint;
  expenseReceivableDebit: bigint;
  expenseReceivableCredit: bigint;
  expensesSpentFromAdvance: bigint;
  clientAdvanceCredit: bigint;
  clientAdvanceDebit: bigint;
  advancesReceived: bigint;
  advancesSpent: bigint;
  advancesTransferredToFees: bigint;
  cashClearingDebit: bigint;
  cashClearingCredit: bigint;
}

export function emptyBucket(): AccountBucketTotals {
  return {
    feeReceivableDebit: 0n,
    feeReceivableCredit: 0n,
    feesCashCollected: 0n,
    feesSettledFromAdvance: 0n,
    expenseReceivableDebit: 0n,
    expenseReceivableCredit: 0n,
    expensesSpentFromAdvance: 0n,
    clientAdvanceCredit: 0n,
    clientAdvanceDebit: 0n,
    advancesReceived: 0n,
    advancesSpent: 0n,
    advancesTransferredToFees: 0n,
    cashClearingDebit: 0n,
    cashClearingCredit: 0n,
  };
}

export function applyLineToBucket(
  bucket: AccountBucketTotals,
  accountType: MoneyAccountType,
  side: 'DEBIT' | 'CREDIT',
  amount: bigint,
  txKind?: string
): void {
  if (accountType === 'FEE_RECEIVABLE') {
    if (
      txKind === 'FEE_CHARGE' ||
      txKind === 'OPENING_BALANCE' ||
      txKind === 'FEE_ADJUSTMENT'
    ) {
      if (side === 'DEBIT') bucket.feeReceivableDebit += amount;
      else bucket.feeReceivableDebit -= amount;
    } else if (
      txKind === 'FEE_PAYMENT' ||
      txKind === 'ADVANCE_TO_FEE' ||
      txKind === 'MIXED_RECEIPT'
    ) {
      if (side === 'CREDIT') {
        bucket.feeReceivableCredit += amount;
        if (txKind === 'ADVANCE_TO_FEE') {
          bucket.feesSettledFromAdvance += amount;
        } else {
          bucket.feesCashCollected += amount;
        }
      } else {
        bucket.feeReceivableCredit -= amount;
        if (txKind === 'ADVANCE_TO_FEE') {
          bucket.feesSettledFromAdvance -= amount;
        } else {
          bucket.feesCashCollected -= amount;
        }
      }
    } else if (txKind === 'REVERSAL' || txKind === 'REFUND') {
      if (side === 'CREDIT') bucket.feeReceivableDebit -= amount;
      else bucket.feeReceivableCredit -= amount;
    } else {
      if (side === 'DEBIT') bucket.feeReceivableDebit += amount;
      else bucket.feeReceivableCredit += amount;
    }
  } else if (accountType === 'EXPENSE_RECEIVABLE') {
    if (side === 'DEBIT') bucket.expenseReceivableDebit += amount;
    else bucket.expenseReceivableCredit += amount;
  } else if (accountType === 'CLIENT_ADVANCE') {
    if (side === 'CREDIT') {
      bucket.clientAdvanceCredit += amount;
      if (txKind === 'ADVANCE_RECEIPT' || txKind === 'MIXED_RECEIPT') {
        bucket.advancesReceived += amount;
      }
    } else {
      bucket.clientAdvanceDebit += amount;
      if (txKind === 'ADVANCE_TO_FEE') {
        bucket.advancesTransferredToFees += amount;
      } else if (txKind === 'ADVANCE_SPEND' || txKind === 'REIMBURSABLE_EXPENSE') {
        bucket.advancesSpent += amount;
        bucket.expensesSpentFromAdvance += amount;
      }
    }
  } else if (accountType === 'CASH_CLEARING') {
    if (side === 'DEBIT') bucket.cashClearingDebit += amount;
    else bucket.cashClearingCredit += amount;
  }
}

function bucketToBreakdown(
  bucket: AccountBucketTotals,
  useDirectCashClearing = true
): FinanceBalanceBreakdown {
  const recordedCashNet = useDirectCashClearing
    ? bucket.cashClearingDebit - bucket.cashClearingCredit
    : bucket.feesCashCollected +
      bucket.expenseReceivableCredit +
      bucket.advancesReceived -
      bucket.expenseReceivableDebit -
      bucket.advancesSpent;

  return {
    feesChargedPiastres: bucket.feeReceivableDebit.toString(),
    feesCollectedPiastres: bucket.feeReceivableCredit.toString(),
    feesDuePiastres: (bucket.feeReceivableDebit - bucket.feeReceivableCredit).toString(),
    feesCashCollectedPiastres: bucket.feesCashCollected.toString(),
    feesSettledFromAdvancePiastres: bucket.feesSettledFromAdvance.toString(),
    expensesDuePiastres: (bucket.expenseReceivableDebit - bucket.expenseReceivableCredit).toString(),
    expensesIncurredLawyerPiastres: bucket.expenseReceivableDebit.toString(),
    expensesReimbursedPiastres: bucket.expenseReceivableCredit.toString(),
    expensesSpentFromAdvancePiastres: bucket.expensesSpentFromAdvance.toString(),
    advanceAvailablePiastres: (bucket.clientAdvanceCredit - bucket.clientAdvanceDebit).toString(),
    advancesReceivedPiastres: bucket.advancesReceived.toString(),
    advancesSpentPiastres: bucket.advancesSpent.toString(),
    advancesTransferredToFeesPiastres: bucket.advancesTransferredToFees.toString(),
    recordedCashNetPiastres: recordedCashNet.toString(),
  };
}

async function computeMatterFinanceSummaryInternal(
  tx: Prisma.TransactionClient | PrismaClient,
  matterId: string,
  canReadDocuments: boolean = true
): Promise<MatterFinanceSummaryDTO> {
  const matter = await tx.matter.findUnique({
    where: { id: matterId },
    include: {
      parties: {
        where: { role: 'CLIENT' },
        include: { party: { select: { name: true } } },
        orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      },
      proceedings: {
        where: { archivedAt: null },
        include: { court: { select: { name: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      ...(canReadDocuments
        ? {
            documents: {
              where: {
                archivedAt: null,
                currentVersion: { uploadStatus: 'READY' },
              },
              select: { id: true, title: true },
              orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
              take: 100,
            },
          }
        : {}),
    },
  });
  if (!matter) {
    throw new NotFoundError('ملف القضية المطلوب غير موجود.');
  }

  const postedLines = await tx.moneyLine.findMany({
    where: {
      transaction: { status: 'POSTED' },
      OR: [{ matterId }, { transaction: { matterId } }],
    },
    include: {
      account: { select: { type: true } },
      transaction: { select: { kind: true } },
    },
  });

  const matterBucket = emptyBucket();
  const perClientBuckets = new Map<string, AccountBucketTotals>();

  for (const line of postedLines) {
    applyLineToBucket(
      matterBucket,
      line.account.type,
      line.side,
      line.amountPiastres,
      line.transaction.kind
    );
    if (line.clientMatterPartyId) {
      const cb = perClientBuckets.get(line.clientMatterPartyId) ?? emptyBucket();
      applyLineToBucket(
        cb,
        line.account.type,
        line.side,
        line.amountPiastres,
        line.transaction.kind
      );
      perClientBuckets.set(line.clientMatterPartyId, cb);
    }
  }

  const clients: ClientMatterBalanceDTO[] = matter.parties.map((mp) => {
    const b = perClientBuckets.get(mp.id) ?? emptyBucket();
    return {
      clientMatterPartyId: mp.id,
      partyId: mp.partyId,
      partyName: mp.party.name,
      isPrimaryContact: mp.isPrimaryContact,
      billingEnabled: mp.billingEnabled,
      ...bucketToBreakdown(b, false),
    };
  });

  const agreements = await loadFeeAgreementsDTO(tx, { matterId }, { canReadDocuments });
  const charges = agreements
    .filter((ag) => ag.status === 'APPROVED')
    .flatMap((ag) => ag.charges);
  const expenses = await loadExpensesDTO(tx, { matterId }, { canReadDocuments });
  const openReimbursableExpenses = expenses.filter(
    (e) => e.funding === 'LAWYER' && BigInt(e.remainingPiastres) > 0n
  );
  const transactions = await loadTransactionsDTO(
    tx,
    { matterId, status: 'POSTED' },
    undefined,
    { canReadDocuments }
  );

  const proceedings = matter.proceedings.map((p) => ({
    id: p.id,
    label: formatProceedingLabel(p) ?? p.instance,
  }));

  const linkableDocuments =
    canReadDocuments && 'documents' in matter && Array.isArray(matter.documents)
      ? matter.documents.map((d) => ({ id: d.id, title: d.title }))
      : [];

  return {
    matterId: matter.id,
    matterFileCode: matter.fileCode,
    matterTitle: matter.title,
    matterArchived: matter.archivedAt !== null || matter.status === 'ARCHIVED',
    matterStatus: matter.status,
    currency: EGP_CURRENCY,
    ...bucketToBreakdown(matterBucket, true),
    clients,
    agreements,
    charges,
    expenses,
    openReimbursableExpenses,
    proceedings,
    linkableDocuments,
    transactions,
  };
}
async function lockScopedClientMatterParty(
  tx: Prisma.TransactionClient,
  clientMatterPartyId: string,
  matterId: string
): Promise<{ id: string; matterId: string; partyId: string; role: string }> {
  const clientLinks = await tx.$queryRaw<
    Array<{ id: string; matterId: string; partyId: string; role: string }>
  >`
    SELECT "id", "matterId", "partyId", "role"
    FROM public."matter_party"
    WHERE "id" = ${clientMatterPartyId}
      AND "matterId" = ${matterId}
    FOR UPDATE
  `;
  const clientLink = clientLinks[0];
  if (clientLink) {
    return clientLink;
  }

  const existingLink = await tx.matterParty.findUnique({
    where: { id: clientMatterPartyId },
    select: { matterId: true },
  });
  if (!existingLink) {
    throw new NotFoundError('رابط الموكل بالملف غير موجود.');
  }
  if (existingLink.matterId !== matterId) {
    throw new ScopeMismatchError('الموكل المحدد لا يتبع ملف هذه القضية.');
  }
  throw new ConcurrencyConflictError();
}

export async function saveFeeAgreementDraft(
  actor: Actor,
  rawInput: SaveFeeAgreementDraftInput,
  options?: FinanceExecutionOptions
): Promise<FeeAgreementDTO> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');

  const parsed = saveFeeAgreementDraftSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات اتفاق الأتعاب غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);
  const agreementDateUtc = parseCalendarDateToUtcDate(input.agreementDate);
  if (!agreementDateUtc) {
    throw new FinanceValidationError('تاريخ الاتفاق غير صالح.');
  }

  if (input.agreementDocumentId) {
    assertAuthorized(actor, 'READ_DOCUMENTS');
  }

  const intent = {
    feeAgreementId: input.feeAgreementId ?? null,
    expectedVersion: input.expectedVersion ?? null,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    description: input.description,
    totalAmountPiastres: input.totalAmountPiastres,
    agreementDate: input.agreementDate,
    chargingMethod: input.chargingMethod,
    ...(input.agreementDocumentId !== undefined
      ? { agreementDocumentId: input.agreementDocumentId }
      : {}),
    notes: input.notes ?? null,
  };

  const prisma = getDb(options);

  return runFinanceCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'saveFeeAgreementDraft',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx) => {
      const matters = await tx.$queryRaw<Array<{ id: string; status: string; archivedAt: Date | null }>>`
        SELECT "id", "status", "archivedAt" FROM "matter" WHERE "id" = ${input.matterId} FOR UPDATE
      `;
      const matter = matters[0];
      if (!matter) {
        throw new NotFoundError('ملف القضية المطلوب غير موجود.');
      }
      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError();
      }

      const clientLink = await lockScopedClientMatterParty(
        tx,
        input.clientMatterPartyId,
        input.matterId
      );
      if (clientLink.role !== 'CLIENT') {
        throw new FinanceValidationError('الطرف المحدد في اتفاق الأتعاب يجب أن يكون موكلاً في الملف.');
      }

      let existing: {
        id: string;
        matter_id: string;
        status: string;
        version: number;
        agreement_document_id: string | null;
      } | null = null;

      if (input.feeAgreementId) {
        const existingRows = await tx.$queryRaw<
          Array<{
            id: string;
            matter_id: string;
            status: string;
            version: number;
            agreement_document_id: string | null;
          }>
        >`
          SELECT "id", "matter_id", "status"::text, "version", "agreement_document_id"
          FROM "fee_agreement"
          WHERE "id" = ${input.feeAgreementId}
            AND "matter_id" = ${input.matterId}
          FOR UPDATE
        `;
        existing = existingRows[0] ?? null;
        if (!existing) {
          const existingScope = await tx.feeAgreement.findUnique({
            where: { id: input.feeAgreementId },
            select: { matterId: true },
          });
          if (!existingScope) {
            throw new NotFoundError('مسودة اتفاق الأتعاب غير موجودة.');
          }
          if (existingScope.matterId !== input.matterId) {
            throw new ScopeMismatchError('اتفاق الأتعاب لا يتبع ملف القضية المحدد.');
          }
          throw new ConcurrencyConflictError();
        }
        if (existing.status === 'APPROVED') {
          throw new AlreadyPostedError();
        }
        if (existing.status !== 'DRAFT') {
          throw new UnsupportedTransitionError('لا يمكن تعديل اتفاق أتعاب ملغى.');
        }
        if (existing.version !== input.expectedVersion) {
          throw new ConcurrencyConflictError();
        }
      }

      const partyRows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
        SELECT "id", "archivedAt"
        FROM "party"
        WHERE "id" = ${clientLink.partyId}
        FOR SHARE
      `;
      const party = partyRows[0];
      if (!party || party.archivedAt !== null) {
        throw new FinanceValidationError('الموكل المحدد مؤرشف ولا يمكن إنشاء أو تعديل اتفاق أتعاب له.');
      }

      if (
        existing &&
        existing.agreement_document_id !== null &&
        input.agreementDocumentId !== undefined &&
        input.agreementDocumentId !== existing.agreement_document_id
      ) {
        assertAuthorized(actor, 'READ_DOCUMENTS');
      }

      const resolvedAgreementDocumentId =
        input.agreementDocumentId === undefined
          ? (existing?.agreement_document_id ?? null)
          : input.agreementDocumentId;

      if (resolvedAgreementDocumentId) {
        await assertLinkableDocument(
          tx,
          resolvedAgreementDocumentId,
          {
            kind: 'MATTER',
            matterId: input.matterId,
          },
          {
            allowExistingArchived:
              existing !== null && resolvedAgreementDocumentId === existing.agreement_document_id,
          }
        );
      }

      let agreementId: string;
      let nextVersion = 1;

      if (existing) {
        nextVersion = existing.version + 1;
        await tx.feeAgreement.update({
          where: { id: existing.id },
          data: {
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.description,
            totalAmountPiastres: totalAmount,
            agreementDate: agreementDateUtc,
            chargingMethod: input.chargingMethod,
            agreementDocumentId: resolvedAgreementDocumentId,
            notes: input.notes ?? null,
            version: nextVersion,
            updatedById: actor.id,
          },
        });
        agreementId = existing.id;
      } else {
        const created = await tx.feeAgreement.create({
          data: {
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.description,
            totalAmountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            agreementDate: agreementDateUtc,
            chargingMethod: input.chargingMethod,
            agreementDocumentId: resolvedAgreementDocumentId,
            status: 'DRAFT',
            notes: input.notes ?? null,
            version: 1,
            createdById: actor.id,
            updatedById: actor.id,
          },
        });
        agreementId = created.id;
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: input.feeAgreementId ? 'UPDATE_FEE_AGREEMENT_DRAFT' : 'CREATE_FEE_AGREEMENT_DRAFT',
          entityType: 'FeeAgreement',
          entityId: agreementId,
          changedFields: {
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            totalAmountPiastres: totalAmount.toString(),
            chargingMethod: input.chargingMethod,
            agreementDocumentId: resolvedAgreementDocumentId,
            status: 'DRAFT',
            version: nextVersion,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const [dto] = await loadFeeAgreementsDTO(tx, { id: agreementId }, { canReadDocuments });
      return {
        value: dto,
        resultType: 'FeeAgreement',
        resultId: dto.id,
        resultPayload: {
          feeAgreementId: dto.id,
          version: dto.version,
          status: dto.status,
        },
      };
    },
    async (tx, resultId) => {
      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const [dto] = await loadFeeAgreementsDTO(tx, { id: resultId }, { canReadDocuments });
      if (!dto) throw new NotFoundError('اتفاق الأتعاب غير موجود.');
      return dto;
    }
  );
}

export async function approveFeeAgreement(
  actor: Actor,
  rawInput: ApproveFeeAgreementInput,
  options?: FinanceExecutionOptions
): Promise<ApproveFeeAgreementResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');

  const parsed = approveFeeAgreementSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات اعتماد اتفاق الأتعاب غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;

  const intent = {
    feeAgreementId: input.feeAgreementId,
    expectedVersion: input.expectedVersion,
    transactionDate: input.transactionDate ?? null,
    installments: input.installments?.length ? input.installments : null,
  };

  const prisma = getDb(options);

  return runFinanceCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'approveFeeAgreement',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      // Non-locking scope discovery first so locks strictly follow: matter -> matter_party -> fee_agreement
      const scopeRows = await tx.$queryRaw<
        Array<{ matter_id: string; client_matter_party_id: string }>
      >`
        SELECT "matter_id", "client_matter_party_id"
        FROM public."fee_agreement"
        WHERE "id" = ${input.feeAgreementId}
      `;
      const scope = scopeRows[0];
      if (!scope) {
        throw new NotFoundError('اتفاق الأتعاب المطلوب غير موجود.');
      }

      const matters = await tx.$queryRaw<Array<{ id: string; status: string; archivedAt: Date | null }>>`
        SELECT "id", "status", "archivedAt" FROM public."matter" WHERE "id" = ${scope.matter_id} FOR UPDATE
      `;
      const matter = matters[0];
      if (!matter) {
        throw new NotFoundError('ملف القضية غير موجود.');
      }
      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError();
      }

      const clientLinks = await tx.$queryRaw<
        Array<{ id: string; matterId: string; partyId: string; role: string }>
      >`
        SELECT "id", "matterId", "partyId", "role"
        FROM public."matter_party"
        WHERE "id" = ${scope.client_matter_party_id}
        FOR UPDATE
      `;
      const clientLink = clientLinks[0];

      const agRows = await tx.$queryRaw<
        Array<{
          id: string;
          matter_id: string;
          client_matter_party_id: string;
          description: string;
          total_amount_piastres: bigint;
          agreement_date: Date;
          charging_method: string;
          status: string;
          version: number;
        }>
      >`
        SELECT "id", "matter_id", "client_matter_party_id", "description",
               "total_amount_piastres", "agreement_date", "charging_method"::text,
               "status"::text, "version"
        FROM public."fee_agreement"
        WHERE "id" = ${input.feeAgreementId}
        FOR UPDATE
      `;
      const ag = agRows[0];
      if (!ag) {
        throw new NotFoundError('اتفاق الأتعاب المطلوب غير موجود.');
      }
      if (ag.status === 'APPROVED') {
        throw new AlreadyPostedError();
      }
      if (ag.status !== 'DRAFT') {
        throw new UnsupportedTransitionError('لا يمكن اعتماد اتفاق أتعاب ملغى.');
      }
      if (ag.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }
      if (
        ag.matter_id !== scope.matter_id ||
        ag.client_matter_party_id !== scope.client_matter_party_id
      ) {
        throw new ConcurrencyConflictError();
      }
      if (!clientLink) {
        throw new ConcurrencyConflictError();
      }
      if (clientLink.matterId !== ag.matter_id || clientLink.role !== 'CLIENT') {
        throw new ScopeMismatchError('الموكل المسؤول لم يعد صالحاً في هذا الملف.');
      }

      const clientPartyRows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
        SELECT "id", "archivedAt"
        FROM public."party"
        WHERE "id" = ${clientLink.partyId}
        FOR SHARE
      `;
      const party = clientPartyRows[0];
      if (!party || party.archivedAt !== null) {
        throw new FinanceValidationError('الموكل المحدد مؤرشف ولا يمكن اعتماد اتفاق أتعاب له.');
      }

      const agreementTotal = BigInt(ag.total_amount_piastres);
      const installmentPlan =
        input.installments && input.installments.length > 0
          ? input.installments.map((inst, idx) => ({
              installmentNumber: idx + 1,
              description: inst.description,
              dueDate: inst.dueDate ?? null,
              amountPiastres: BigInt(inst.amountPiastres),
            }))
          : ag.charging_method === 'INSTALLMENTS'
            ? (() => {
                throw new FinanceValidationError(
                  'طريقة السداد بالأقساط تتطلب تحديد قسط واحد على الأقل عند الاعتماد.',
                  { installments: 'أدخل تفاصيل الأقساط بحيث يساوي مجموعها قيمة الاتفاق' }
                );
              })()
            : [
                {
                  installmentNumber: 1,
                  description: ag.description,
                  dueDate: null as string | null,
                  amountPiastres: agreementTotal,
                },
              ];

      const installmentSum = installmentPlan.reduce((sum, item) => sum + item.amountPiastres, 0n);
      if (installmentSum !== agreementTotal) {
        throw new FinanceValidationError(
          `مجموع مبالغ الأقساط (${formatEgpPiastres(installmentSum)}) لا يطابق إجمالي الاتفاق (${formatEgpPiastres(agreementTotal)}).`,
          { installments: 'يجب أن يساوي مجموع الأقساط إجمالي قيمة اتفاق الأتعاب' }
        );
      }

      const txDateStr =
        input.transactionDate ?? formatUtcDateToIsoDate(ag.agreement_date) ?? getCairoTodayDateString();
      const txDateUtc = parseCalendarDateToUtcDate(txDateStr);
      if (!txDateUtc) {
        throw new FinanceValidationError('تاريخ الترحيل غير صالح.');
      }

      const feeReceivableAccountId = await ensureMatterClientAccount(
        tx,
        'FEE_RECEIVABLE',
        ag.matter_id,
        ag.client_matter_party_id
      );
      const feeBasisAccountId = await ensureMatterClientAccount(
        tx,
        'FEE_BASIS',
        ag.matter_id,
        ag.client_matter_party_id
      );

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'FEE_CHARGE',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: agreementTotal,
          description: ag.description,
          matterId: ag.matter_id,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const moneyLineRows: Prisma.MoneyLineCreateManyInput[] = [];
      const feeChargeRows: Prisma.FeeChargeCreateManyInput[] = [];

      for (const item of installmentPlan) {
        const receivableLineId = crypto.randomUUID();
        moneyLineRows.push({
          id: receivableLineId,
          transactionId: moneyTx.id,
          accountId: feeReceivableAccountId,
          side: 'DEBIT',
          amountPiastres: item.amountPiastres,
          currency: EGP_CURRENCY,
          matterId: ag.matter_id,
          clientMatterPartyId: ag.client_matter_party_id,
          description: item.description,
        });

        feeChargeRows.push({
          id: crypto.randomUUID(),
          feeAgreementId: ag.id,
          matterId: ag.matter_id,
          clientMatterPartyId: ag.client_matter_party_id,
          installmentNumber: item.installmentNumber,
          description: item.description,
          dueDate: parseCalendarDateToUtcDate(item.dueDate),
          amountPiastres: item.amountPiastres,
          currency: EGP_CURRENCY,
          receivableLineId,
          createdById: actor.id,
        });
      }

      moneyLineRows.push({
        id: crypto.randomUUID(),
        transactionId: moneyTx.id,
        accountId: feeBasisAccountId,
        side: 'CREDIT',
        amountPiastres: agreementTotal,
        currency: EGP_CURRENCY,
        matterId: ag.matter_id,
        clientMatterPartyId: ag.client_matter_party_id,
        description: ag.description,
      });

      await tx.moneyLine.createMany({ data: moneyLineRows });
      await tx.feeCharge.createMany({ data: feeChargeRows });

      const nextVersion = ag.version + 1;
      await tx.feeAgreement.update({
        where: { id: ag.id },
        data: {
          status: 'APPROVED',
          approvedTransactionId: moneyTx.id,
          approvedAt: postedAt,
          approvedById: actor.id,
          version: nextVersion,
          updatedById: actor.id,
        },
      });

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'APPROVE_FEE_AGREEMENT',
          entityType: 'FeeAgreement',
          entityId: ag.id,
          changedFields: {
            matterId: ag.matter_id,
            clientMatterPartyId: ag.client_matter_party_id,
            totalAmountPiastres: agreementTotal.toString(),
            installmentCount: installmentPlan.length,
            approvedTransactionId: moneyTx.id,
            version: nextVersion,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const [feeAgreement] = await loadFeeAgreementsDTO(tx, { id: ag.id }, { canReadDocuments });
      const [transaction] = await loadTransactionsDTO(tx, { id: moneyTx.id });

      return {
        value: {
          feeAgreement,
          transaction,
          charges: feeAgreement.charges,
        },
        resultType: 'FeeAgreementApproval',
        resultId: ag.id,
        resultPayload: {
          feeAgreementId: ag.id,
          transactionId: moneyTx.id,
          version: nextVersion,
        },
      };
    },
    async (tx, resultId) => {
      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const [feeAgreement] = await loadFeeAgreementsDTO(tx, { id: resultId }, { canReadDocuments });
      if (!feeAgreement || !feeAgreement.approvedTransactionId) {
        throw new NotFoundError('اتفاق الأتعاب المعتمد غير موجود.');
      }
      const [transaction] = await loadTransactionsDTO(tx, {
        id: feeAgreement.approvedTransactionId,
      });
      return {
        feeAgreement,
        transaction,
        charges: feeAgreement.charges,
      };
    }
  );
}
async function lockMatterAndClientAndParties(
  tx: Prisma.TransactionClient,
  params: {
    matterId: string;
    clientMatterPartyId: string;
    payerPartyId?: string | null;
  }
) {
  const matters = await tx.$queryRaw<
    Array<{ id: string; fileCode: string; title: string; status: string; archivedAt: Date | null }>
  >`
    SELECT "id", "fileCode", "title", "status", "archivedAt"
    FROM "matter"
    WHERE "id" = ${params.matterId}
    FOR UPDATE
  `;
  const matter = matters[0];
  if (!matter) {
    throw new NotFoundError('ملف القضية المطلوب غير موجود.');
  }
  if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
    throw new MatterArchivedError();
  }

  const clientLink = await lockScopedClientMatterParty(
    tx,
    params.clientMatterPartyId,
    params.matterId
  );
  if (clientLink.role !== 'CLIENT') {
    throw new FinanceValidationError('الطرف المخصص له المعاملة يجب أن يكون موكلاً في الملف.');
  }

  const sortedPartyIds = Array.from(
    new Set([clientLink.partyId, ...(params.payerPartyId ? [params.payerPartyId] : [])])
  ).sort();
  const partyRows = await tx.$queryRaw<
    Array<{ id: string; name: string; archivedAt: Date | null }>
  >`
    SELECT "id", "name", "archivedAt"
    FROM public."party"
    WHERE "id" = ANY(${sortedPartyIds}::text[])
    ORDER BY "id" ASC
    FOR SHARE
  `;
  const partyById = new Map(partyRows.map((row) => [row.id, row]));
  const clientParty = partyById.get(clientLink.partyId);
  if (!clientParty) {
    throw new NotFoundError('الموكل المحدد غير موجود.');
  }

  let payerParty: { id: string; name: string };
  if (params.payerPartyId) {
    const foundPayer = partyById.get(params.payerPartyId);
    if (!foundPayer) {
      throw new NotFoundError('طرف الدافع المحدد غير موجود.');
    }
    if (foundPayer.archivedAt !== null) {
      throw new FinanceValidationError('طرف الدافع المحدد مؤرشف ولا يمكن تسجيل معاملة باسمه.');
    }
    payerParty = { id: foundPayer.id, name: foundPayer.name };
  } else {
    if (clientParty.archivedAt !== null) {
      throw new FinanceValidationError('الموكل المحدد مؤرشف ولا يمكن تسجيل معاملة باسمه تلقائياً.');
    }
    payerParty = { id: clientParty.id, name: clientParty.name };
  }

  return { matter, clientLink, clientParty, payerParty };
}

async function lockProceedingAndEvidence(
  tx: Prisma.TransactionClient,
  params: {
    matterId: string;
    proceedingId?: string | null;
    evidenceDocumentId?: string | null;
  }
) {
  if (params.proceedingId) {
    const procRows = await tx.$queryRaw<Array<{ id: string; matterId: string }>>`
      SELECT "id", "matterId"
      FROM public."proceeding"
      WHERE "id" = ${params.proceedingId}
      FOR SHARE
    `;
    const proc = procRows[0];
    if (!proc) {
      throw new NotFoundError('الإجراء القضائي المحدد غير موجود.');
    }
    if (proc.matterId !== params.matterId) {
      throw new ScopeMismatchError('الإجراء القضائي المحدد لا يتبع ملف هذه القضية.');
    }
  }

  if (params.evidenceDocumentId) {
    await assertLinkableDocument(tx, params.evidenceDocumentId, {
      kind: 'MATTER',
      matterId: params.matterId,
    });
  }
}

async function consumeClientAdvanceFifo(
  tx: Prisma.TransactionClient,
  params: {
    advanceAccountId: string;
    advanceDebitLineId: string;
    targetLineId: string;
    amountNeeded: bigint;
    actorId: string;
  }
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM public."money_account"
    WHERE "id" = ${params.advanceAccountId}
    FOR UPDATE
  `;

  const balRows = await tx.$queryRaw<Array<{ available: string }>>`
    SELECT (
      COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
    )::text AS available
    FROM public."money_line" ml
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."account_id" = ${params.advanceAccountId}
      AND ml."id" <> ${params.advanceDebitLineId}
      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
  `;
  const available = BigInt(balRows[0]?.available ?? '0');
  if (available < params.amountNeeded) {
    throw new InsufficientAdvanceError(
      `رصيد الدفعة المقدمة المتاح (${formatEgpPiastres(available)}) أقل من المبلغ المطلوب (${formatEgpPiastres(params.amountNeeded)}).`
    );
  }

  const creditSources = await tx.$queryRaw<
    Array<{ id: string; amount_piastres: bigint; used_piastres: string }>
  >`
    SELECT ml."id",
           ml."amount_piastres",
           COALESCE((
             SELECT SUM(aa."amount_piastres")
             FROM public."advance_application" aa
             WHERE aa."advance_source_credit_line_id" = ml."id"
               AND aa."reversal_of_id" IS NULL
           ), 0)::text AS used_piastres
    FROM public."money_line" ml
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."account_id" = ${params.advanceAccountId}
      AND ml."side" = 'CREDIT'::"MoneyLineSide"
      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
    ORDER BY mt."transaction_date" ASC, ml."created_at" ASC, ml."id" ASC
    FOR UPDATE OF ml
  `;

  let remainingToApply = params.amountNeeded;
  const applicationsToInsert: Array<{
    id: string;
    advanceSourceCreditLineId: string;
    advanceDebitLineId: string;
    targetLineId: string;
    amountPiastres: bigint;
    currency: string;
    createdById: string;
  }> = [];

  for (const src of creditSources) {
    if (remainingToApply <= 0n) break;
    const srcAvail = BigInt(src.amount_piastres) - BigInt(src.used_piastres);
    if (srcAvail <= 0n) continue;
    const take = srcAvail < remainingToApply ? srcAvail : remainingToApply;
    applicationsToInsert.push({
      id: crypto.randomUUID(),
      advanceSourceCreditLineId: src.id,
      advanceDebitLineId: params.advanceDebitLineId,
      targetLineId: params.targetLineId,
      amountPiastres: take,
      currency: EGP_CURRENCY,
      createdById: params.actorId,
    });
    remainingToApply -= take;
  }

  if (remainingToApply > 0n) {
    throw new InsufficientAdvanceError();
  }

  await tx.advanceApplication.createMany({
    data: applicationsToInsert,
  });
}

function normalizeExplicitLinesForIntent(
  lines: Array<{ accountType?: string; side: 'DEBIT' | 'CREDIT'; amountPiastres: string }> | undefined
) {
  if (!lines) return null;
  return [...lines]
    .map((l) => ({
      accountType: l.accountType ?? null,
      side: l.side,
      amountPiastres: l.amountPiastres,
    }))
    .sort((a, b) => {
      const ka = `${a.side}:${a.accountType ?? ''}:${a.amountPiastres}`;
      const kb = `${b.side}:${b.accountType ?? ''}:${b.amountPiastres}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}

async function finalizePostedTransactionResult(
  prisma: PrismaClient,
  actor: Actor,
  posted: { transactionId: string; matterId: string; receipt: ReceiptDTO | null }
): Promise<PostTransactionResult> {
  return prisma.$transaction(
    async (tx) => {
      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const [transaction] = await loadTransactionsDTO(
        tx,
        { id: posted.transactionId },
        undefined,
        { canReadDocuments }
      );
      if (!transaction) {
        throw new NotFoundError('الحركة المالية غير موجودة.');
      }
      const matterSummary = await computeMatterFinanceSummaryInternal(
        tx,
        posted.matterId,
        canReadDocuments
      );
      return {
        transaction,
        receipt: posted.receipt,
        matterSummary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

export async function postTransaction(
  actor: Actor,
  rawInput: PostFeePaymentInput | PostAdvanceReceiptInput | PostExpenseReimbursementInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult>;
export async function postTransaction(
  actor: Actor,
  rawInput: PostReimbursableExpenseInput | PostAdvanceSpendInput | PostAdvanceToFeeInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult>;
export async function postTransaction(
  actor: Actor,
  rawInput: PostTransactionInput,
  options?: FinanceExecutionOptions
): Promise<PostTransactionResult>;
export async function postTransaction(
  actor: Actor,
  rawInput: PostTransactionInput,
  options?: FinanceExecutionOptions
): Promise<PostTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');

  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new FinanceValidationError('بيانات الحركة المالية غير صالحة.');
  }

  assertNotOfficeOperatingExpense(rawInput);

  const rawKind = (rawInput as Record<string, unknown>).kind;
  if (
    typeof rawKind === 'string' &&
    (DOCUMENTED_FUTURE_TRANSACTION_KINDS as readonly string[]).includes(rawKind)
  ) {
    throw new UnsupportedTransactionKindError(
      `نوع الحركة المالية (${rawKind}) غير مفعل في هذه المرحلة.`
    );
  }
  if (
    typeof rawKind !== 'string' ||
    !(SUPPORTED_FINANCE_TRANSACTION_KINDS as readonly string[]).includes(rawKind)
  ) {
    throw new UnsupportedTransactionKindError('نوع الحركة المالية غير مدعوم أو غير صالح.');
  }

  switch (rawKind) {
    case 'FEE_PAYMENT':
      return postFeePaymentInternal(actor, rawInput as PostFeePaymentInput, options);
    case 'REIMBURSABLE_EXPENSE':
      return postReimbursableExpenseInternal(
        actor,
        rawInput as PostReimbursableExpenseInput,
        options
      );
    case 'ADVANCE_SPEND':
      return postAdvanceSpendInternal(actor, rawInput as PostAdvanceSpendInput, options);
    case 'ADVANCE_RECEIPT':
      return postAdvanceReceiptInternal(actor, rawInput as PostAdvanceReceiptInput, options);
    case 'EXPENSE_REIMBURSEMENT':
      return postExpenseReimbursementInternal(
        actor,
        rawInput as PostExpenseReimbursementInput,
        options
      );
    case 'ADVANCE_TO_FEE':
      return postAdvanceToFeeInternal(actor, rawInput as PostAdvanceToFeeInput, options);
    default:
      throw new UnsupportedTransactionKindError('نوع الحركة المالية غير مدعوم.');
  }
}

async function postFeePaymentInternal(
  actor: Actor,
  rawInput: PostFeePaymentInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  const parsed = postFeePaymentSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات تحصيل الأتعاب غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);

  if (input.lines !== undefined) {
    const allowedSidesOk =
      input.lines.length === 2 &&
      input.lines.some(
        (l) =>
          l.side === 'DEBIT' &&
          (!l.accountType || l.accountType === 'CASH_CLEARING') &&
          BigInt(l.amountPiastres) === totalAmount
      ) &&
      input.lines.some(
        (l) =>
          l.side === 'CREDIT' &&
          (!l.accountType || l.accountType === 'FEE_RECEIVABLE') &&
          BigInt(l.amountPiastres) === totalAmount
      );
    if (!allowedSidesOk) {
      throw new FinanceValidationError(
        'تركيب الحسابات المدخلة لا يطابق قيد تحصيل الأتعاب المتوازن.',
        { lines: 'تحصيل الأتعاب يتطلب مديناً في حساب الصندوق/التحصيل ودائناً في ذمم الأتعاب بنفس المبلغ' }
      );
    }
  }

  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ الحركة المالية غير صالح.');
  }

  const resolvedDescription =
    input.description && input.description.length > 0
      ? input.description
      : 'تحصيل دفعة أتعاب';

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    payerPartyId: input.payerPartyId ?? null,
    transactionDate: input.transactionDate,
    paymentMethod: input.paymentMethod,
    totalAmountPiastres: input.totalAmountPiastres,
    reference: input.reference ?? null,
    description: resolvedDescription,
    allocations: [...input.allocations]
      .sort((a, b) => a.feeChargeId.localeCompare(b.feeChargeId))
      .map((a) => ({
        feeChargeId: a.feeChargeId,
        amountPiastres: a.amountPiastres,
      })),
    lines: input.lines
      ? [...input.lines]
          .map((l) => ({
            accountType: l.accountType ?? null,
            side: l.side,
            amountPiastres: l.amountPiastres,
          }))
          .sort((a, b) => {
            const ka = `${a.side}:${a.accountType ?? ''}:${a.amountPiastres}`;
            const kb = `${b.side}:${b.accountType ?? ''}:${b.amountPiastres}`;
            return ka < kb ? -1 : ka > kb ? 1 : 0;
          })
      : null,
  };

  const prisma = getDb(options);

  const posted = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
    receipt: ReceiptDTO;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      const matters = await tx.$queryRaw<
        Array<{ id: string; fileCode: string; title: string; status: string; archivedAt: Date | null }>
      >`
        SELECT "id", "fileCode", "title", "status", "archivedAt"
        FROM "matter"
        WHERE "id" = ${input.matterId}
        FOR UPDATE
      `;
      const matter = matters[0];
      if (!matter) {
        throw new NotFoundError('ملف القضية المطلوب غير موجود.');
      }
      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError();
      }

      const clientLink = await lockScopedClientMatterParty(
        tx,
        input.clientMatterPartyId,
        input.matterId
      );
      if (clientLink.role !== 'CLIENT') {
        throw new FinanceValidationError('الطرف المخصص له السداد يجب أن يكون موكلاً في الملف.');
      }

      const sortedPartyIds = Array.from(
        new Set([clientLink.partyId, ...(input.payerPartyId ? [input.payerPartyId] : [])])
      ).sort();
      const partyRows = await tx.$queryRaw<
        Array<{ id: string; name: string; archivedAt: Date | null }>
      >`
        SELECT "id", "name", "archivedAt"
        FROM public."party"
        WHERE "id" = ANY(${sortedPartyIds}::text[])
        ORDER BY "id" ASC
        FOR SHARE
      `;
      const partyById = new Map(partyRows.map((row) => [row.id, row]));
      const clientParty = partyById.get(clientLink.partyId);
      if (!clientParty) {
        throw new NotFoundError('الموكل المحدد غير موجود.');
      }

      let payerParty: { id: string; name: string };
      if (input.payerPartyId) {
        const foundPayer = partyById.get(input.payerPartyId);
        if (!foundPayer) {
          throw new NotFoundError('طرف الدافع المحدد غير موجود.');
        }
        if (foundPayer.archivedAt !== null) {
          throw new FinanceValidationError('طرف الدافع المحدد مؤرشف ولا يمكن تسجيل سداد باسمه.');
        }
        payerParty = { id: foundPayer.id, name: foundPayer.name };
      } else {
        if (clientParty.archivedAt !== null) {
          throw new FinanceValidationError('الموكل المحدد مؤرشف ولا يمكن تسجيل سداد باسمه تلقائياً.');
        }
        payerParty = { id: clientParty.id, name: clientParty.name };
      }

      // Non-locking pre-check so foreign-matter or unknown charges fail fast before acquiring locks
      const requestedChargeIds = input.allocations.map((a) => a.feeChargeId).sort();
      const precheckCharges = await tx.$queryRaw<
        Array<{
          id: string;
          matter_id: string;
          client_matter_party_id: string;
          agreement_status: string;
        }>
      >`
        SELECT fc."id", fc."matter_id", fc."client_matter_party_id",
               fa."status"::text AS agreement_status
        FROM "fee_charge" fc
        JOIN "fee_agreement" fa ON fa."id" = fc."fee_agreement_id"
        WHERE fc."id" = ANY(${requestedChargeIds}::text[])
      `;
      if (precheckCharges.length !== requestedChargeIds.length) {
        throw new NotFoundError('أحد بنود الأتعاب المحددة غير موجود.');
      }
      for (const pre of precheckCharges) {
        if (
          pre.matter_id !== input.matterId ||
          pre.client_matter_party_id !== input.clientMatterPartyId
        ) {
          throw new ScopeMismatchError('بند الأتعاب المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
        }
        if (pre.agreement_status !== 'APPROVED') {
          throw new UnsupportedTransitionError('لا يمكن التحصيل على اتفاق أتعاب غير معتمد.');
        }
      }

      // Lock scoped FeeCharge rows in deterministic ID order to serialize concurrent collections
      const lockedCharges = await tx.$queryRaw<
        Array<{
          id: string;
          fee_agreement_id: string;
          matter_id: string;
          client_matter_party_id: string;
          installment_number: number;
          description: string;
          amount_piastres: bigint;
          receivable_line_id: string;
          agreement_status: string;
        }>
      >`
        SELECT fc."id", fc."fee_agreement_id", fc."matter_id", fc."client_matter_party_id",
               fc."installment_number", fc."description", fc."amount_piastres", fc."receivable_line_id",
               fa."status"::text AS agreement_status
        FROM "fee_charge" fc
        JOIN "fee_agreement" fa ON fa."id" = fc."fee_agreement_id"
        WHERE fc."id" = ANY(${requestedChargeIds}::text[])
          AND fc."matter_id" = ${input.matterId}
          AND fc."client_matter_party_id" = ${input.clientMatterPartyId}
        ORDER BY fc."id" ASC
        FOR UPDATE OF fc
      `;

      if (lockedCharges.length !== requestedChargeIds.length) {
        throw new ConcurrencyConflictError();
      }

      const chargeById = new Map(lockedCharges.map((c) => [c.id, c]));
      const receivableLineIds = lockedCharges.map((c) => c.receivable_line_id);
      const allocatedMap = await computeNetAllocatedMap(tx, receivableLineIds);

      const snapshotAllocations: ReceiptHeaderSnapshot['allocations'] = [];

      for (const alloc of input.allocations) {
        const charge = chargeById.get(alloc.feeChargeId)!;
        if (
          charge.matter_id !== input.matterId ||
          charge.client_matter_party_id !== input.clientMatterPartyId
        ) {
          throw new ScopeMismatchError('بند الأتعاب المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
        }
        if (charge.agreement_status !== 'APPROVED') {
          throw new UnsupportedTransitionError('لا يمكن التحصيل على اتفاق أتعاب غير معتمد.');
        }

        const chargeAmount = BigInt(charge.amount_piastres);
        const alreadyAllocated = allocatedMap.get(charge.receivable_line_id) ?? 0n;
        const remaining = chargeAmount - alreadyAllocated;
        const requested = BigInt(alloc.amountPiastres);

        if (requested > remaining) {
          throw new ExcessAllocationError(
            `المبلغ المطلوب تحصيله (${formatEgpPiastres(requested)}) يتجاوز الرصيد المستحق على البند (${formatEgpPiastres(remaining)}). لا يتم تحويل الفائض تلقائياً إلى دفعة مقدمة.`
          );
        }

        snapshotAllocations.push({
          feeChargeId: charge.id,
          installmentNumber: charge.installment_number,
          description: charge.description,
          amountPiastres: requested.toString(),
        });
      }

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const feeReceivableAccountId = await ensureMatterClientAccount(
        tx,
        'FEE_RECEIVABLE',
        input.matterId,
        input.clientMatterPartyId
      );

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'FEE_PAYMENT',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: resolvedDescription,
          matterId: input.matterId,
          payerPartyId: payerParty.id,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const debitLineId = crypto.randomUUID();
      const creditLineId = crypto.randomUUID();
      await tx.moneyLine.createMany({
        data: [
          {
            id: debitLineId,
            transactionId: moneyTx.id,
            accountId: cashClearingAccountId,
            side: 'DEBIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: resolvedDescription,
          },
          {
            id: creditLineId,
            transactionId: moneyTx.id,
            accountId: feeReceivableAccountId,
            side: 'CREDIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: resolvedDescription,
          },
        ],
      });

      await tx.moneyAllocation.createMany({
        data: input.allocations
          .map((alloc) => {
            const charge = chargeById.get(alloc.feeChargeId)!;
            return {
              settlementLineId: creditLineId,
              receivableLineId: charge.receivable_line_id,
              amountPiastres: BigInt(alloc.amountPiastres),
              currency: EGP_CURRENCY,
              action: 'APPLY' as const,
              createdById: actor.id,
            };
          })
          .sort((a, b) =>
            a.receivableLineId < b.receivableLineId
              ? -1
              : a.receivableLineId > b.receivableLineId
                ? 1
                : 0
          ),
      });

      const feeSumRows = await tx.$queryRaw<Array<{ fees_remaining: string }>>`
        SELECT (
          COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
        )::text AS fees_remaining
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."matter_id" = ${input.matterId}
          AND ml."client_matter_party_id" = ${input.clientMatterPartyId}
          AND ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
      `;
      const feesRemainingAfter = BigInt(feeSumRows[0]?.fees_remaining ?? '0');

      const officeSettings = await tx.officeSettings.findUnique({
        where: { id: 'singleton' },
      });

      const { year, receiptNumber } = await allocateReceiptNumber(tx, getCairoYear(postedAt));

      const headerSnapshot: ReceiptHeaderSnapshot = {
        officeName: officeSettings?.officeName ?? 'مكتب المحاماة',
        lawyerName: officeSettings?.lawyerName ?? null,
        phone: officeSettings?.phone ?? null,
        address: officeSettings?.address ?? null,
        matterId: matter.id,
        matterFileCode: matter.fileCode,
        matterTitle: matter.title,
        clientMatterPartyId: clientLink.id,
        clientName: clientParty.name,
        payerPartyId: payerParty.id,
        payerName: payerParty.name,
        paymentMethod: input.paymentMethod,
        transactionDate: input.transactionDate,
        reference: input.reference ?? null,
        description: resolvedDescription,
        allocations: snapshotAllocations,
        feesRemainingAfterPiastres: feesRemainingAfter.toString(),
        administrativeNotice: ADMINISTRATIVE_RECEIPT_NOTICE_AR,
      };

      const receipt = await tx.receipt.create({
        data: {
          transactionId: moneyTx.id,
          receiptNumber,
          year,
          paymentMethod: input.paymentMethod,
          payerName: payerParty.name,
          amountPiastres: totalAmount,
          currency: EGP_CURRENCY,
          issuedAt: postedAt,
          issuedById: actor.id,
          headerSnapshot: headerSnapshot as unknown as Prisma.InputJsonValue,
        },
      });

      // NOTE: Use receiptNumber (never a field literally named "number", which audit.ts masks)
      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_FEE_PAYMENT',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'FEE_PAYMENT',
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            payerPartyId: payerParty.id,
            totalAmountPiastres: totalAmount.toString(),
            paymentMethod: input.paymentMethod,
            receiptId: receipt.id,
            receiptNumber: receipt.receiptNumber,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: {
          transactionId: moneyTx.id,
          matterId: input.matterId,
          receipt: mapReceiptToDTO(receipt),
        },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: {
          transactionId: moneyTx.id,
          receiptId: receipt.id,
          receiptNumber: receipt.receiptNumber,
          matterId: input.matterId,
        },
      };
    },
    async (tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object'
          ? (resultPayload as Record<string, unknown>)
          : {};
      const payloadMatterId =
        typeof payloadObj.matterId === 'string' ? payloadObj.matterId : null;
      const receipt = await tx.receipt.findUniqueOrThrow({
        where: { transactionId: resultId },
      });
      const resolvedMatterId =
        payloadMatterId ??
        (
          await tx.moneyTransaction.findUniqueOrThrow({
            where: { id: resultId },
            select: { matterId: true },
          })
        ).matterId;
      if (!resolvedMatterId) {
        throw new NotFoundError('الحركة المالية غير موجودة.');
      }
      return {
        transactionId: resultId,
        matterId: resolvedMatterId,
        receipt: mapReceiptToDTO(receipt),
      };
    }
  );

  return prisma.$transaction(
    async (tx) => {
      const [transaction] = await loadTransactionsDTO(tx, { id: posted.transactionId });
      if (!transaction) {
        throw new NotFoundError('الحركة المالية غير موجودة.');
      }
      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const matterSummary = await computeMatterFinanceSummaryInternal(
        tx,
        posted.matterId,
        canReadDocuments
      );
      return {
        transaction,
        receipt: posted.receipt,
        matterSummary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

async function postReimbursableExpenseInternal(
  actor: Actor,
  rawInput: PostReimbursableExpenseInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  const parsed = postReimbursableExpenseSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات تسجيل المصروف غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);
  const isMixed = input.fundingMode === 'MIXED';
  const advancePart = isMixed ? BigInt(input.advancePartPiastres!) : 0n;
  const lawyerPart = isMixed ? BigInt(input.lawyerPartPiastres!) : totalAmount;

  if (input.lines !== undefined) {
    const debitExp = input.lines.filter(
      (l) =>
        l.side === 'DEBIT' &&
        (!l.accountType || l.accountType === 'EXPENSE_RECEIVABLE') &&
        BigInt(l.amountPiastres) === lawyerPart
    );
    const debitAdv = isMixed
      ? input.lines.filter(
          (l) =>
            l.side === 'DEBIT' &&
            (!l.accountType || l.accountType === 'CLIENT_ADVANCE') &&
            BigInt(l.amountPiastres) === advancePart
        )
      : [];
    const creditCash = input.lines.filter(
      (l) =>
        l.side === 'CREDIT' &&
        (!l.accountType || l.accountType === 'CASH_CLEARING') &&
        BigInt(l.amountPiastres) === totalAmount
    );
    const valid = isMixed
      ? input.lines.length === 3 &&
        debitExp.length === 1 &&
        debitAdv.length === 1 &&
        creditCash.length === 1
      : input.lines.length === 2 && debitExp.length === 1 && creditCash.length === 1;
    if (!valid) {
      throw new FinanceValidationError(
        'تركيب الحسابات المدخلة لا يطابق قيد تسجيل مصروف القضية المتوازن.',
        { lines: 'قيد المصروف يتطلب مديناً في ذمم المصاريف (والدفعة المقدمة في التمويل المختلط) ودائناً في الصندوق' }
      );
    }
  }

  const expDateUtc = parseCalendarDateToUtcDate(input.expenseDate);
  if (!expDateUtc) {
    throw new FinanceValidationError('تاريخ المصروف غير صالح.');
  }

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    proceedingId: input.proceedingId ?? null,
    expenseDate: input.expenseDate,
    paymentMethod: input.paymentMethod,
    category: input.category,
    description: input.description,
    totalAmountPiastres: input.totalAmountPiastres,
    fundingMode: input.fundingMode,
    advancePartPiastres: isMixed ? advancePart.toString() : null,
    lawyerPartPiastres: lawyerPart.toString(),
    evidenceDocumentId: input.evidenceDocumentId ?? null,
    reference: input.reference ?? null,
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  const posted = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
    receipt: null;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      await lockMatterAndClientAndParties(tx, {
        matterId: input.matterId,
        clientMatterPartyId: input.clientMatterPartyId,
      });
      await lockProceedingAndEvidence(tx, {
        matterId: input.matterId,
        proceedingId: input.proceedingId ?? null,
        evidenceDocumentId: input.evidenceDocumentId ?? null,
      });

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const expenseReceivableAccountId = await ensureMatterClientAccount(
        tx,
        'EXPENSE_RECEIVABLE',
        input.matterId,
        input.clientMatterPartyId
      );
      const clientAdvanceAccountId = isMixed
        ? await ensureMatterClientAccount(
            tx,
            'CLIENT_ADVANCE',
            input.matterId,
            input.clientMatterPartyId
          )
        : null;

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'REIMBURSABLE_EXPENSE',
          status: 'POSTED',
          transactionDate: expDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: input.description,
          matterId: input.matterId,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const cashCreditLineId = crypto.randomUUID();
      const lawyerDebitLineId = crypto.randomUUID();
      const advanceDebitLineId = isMixed ? crypto.randomUUID() : null;

      const lineData: Prisma.MoneyLineCreateManyInput[] = [
        {
          id: lawyerDebitLineId,
          transactionId: moneyTx.id,
          accountId: expenseReceivableAccountId,
          side: 'DEBIT',
          amountPiastres: lawyerPart,
          currency: EGP_CURRENCY,
          matterId: input.matterId,
          clientMatterPartyId: input.clientMatterPartyId,
          description: input.description,
        },
        ...(isMixed && clientAdvanceAccountId && advanceDebitLineId
          ? [
              {
                id: advanceDebitLineId,
                transactionId: moneyTx.id,
                accountId: clientAdvanceAccountId,
                side: 'DEBIT' as const,
                amountPiastres: advancePart,
                currency: EGP_CURRENCY,
                matterId: input.matterId,
                clientMatterPartyId: input.clientMatterPartyId,
                description: input.description,
              },
            ]
          : []),
        {
          id: cashCreditLineId,
          transactionId: moneyTx.id,
          accountId: cashClearingAccountId,
          side: 'CREDIT',
          amountPiastres: totalAmount,
          currency: EGP_CURRENCY,
          matterId: null,
          clientMatterPartyId: null,
          description: input.description,
        },
      ];
      await tx.moneyLine.createMany({ data: lineData });

      const expenseGroupId = crypto.randomUUID();
      const expenseRows: Prisma.ExpenseCreateManyInput[] = [
        {
          id: crypto.randomUUID(),
          expenseGroupId,
          matterId: input.matterId,
          proceedingId: input.proceedingId ?? null,
          clientMatterPartyId: input.clientMatterPartyId,
          description: input.description,
          category: input.category,
          expenseDate: expDateUtc,
          amountPiastres: lawyerPart,
          currency: EGP_CURRENCY,
          funding: 'LAWYER',
          reimbursable: true,
          evidenceDocumentId: input.evidenceDocumentId ?? null,
          transactionId: moneyTx.id,
          ledgerLineId: lawyerDebitLineId,
          createdById: actor.id,
        },
        ...(isMixed && advanceDebitLineId
          ? [
              {
                id: crypto.randomUUID(),
                expenseGroupId,
                matterId: input.matterId,
                proceedingId: input.proceedingId ?? null,
                clientMatterPartyId: input.clientMatterPartyId,
                description: input.description,
                category: input.category,
                expenseDate: expDateUtc,
                amountPiastres: advancePart,
                currency: EGP_CURRENCY,
                funding: 'CLIENT_ADVANCE' as const,
                reimbursable: false,
                evidenceDocumentId: input.evidenceDocumentId ?? null,
                transactionId: moneyTx.id,
                ledgerLineId: advanceDebitLineId,
                createdById: actor.id,
              },
            ]
          : []),
      ];
      await tx.expense.createMany({ data: expenseRows });

      if (isMixed && clientAdvanceAccountId && advanceDebitLineId) {
        await consumeClientAdvanceFifo(tx, {
          advanceAccountId: clientAdvanceAccountId,
          advanceDebitLineId,
          targetLineId: cashCreditLineId,
          amountNeeded: advancePart,
          actorId: actor.id,
        });
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_REIMBURSABLE_EXPENSE',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'REIMBURSABLE_EXPENSE',
            fundingMode: input.fundingMode,
            expenseGroupId,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            totalAmountPiastres: totalAmount.toString(),
            lawyerPartPiastres: lawyerPart.toString(),
            advancePartPiastres: advancePart.toString(),
            paymentMethod: input.paymentMethod,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: { transactionId: moneyTx.id, matterId: input.matterId, receipt: null },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: { transactionId: moneyTx.id, matterId: input.matterId },
      };
    },
    async (tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object'
          ? (resultPayload as Record<string, unknown>)
          : {};
      const resolvedMatterId =
        typeof payloadObj.matterId === 'string'
          ? payloadObj.matterId
          : (
              await tx.moneyTransaction.findUniqueOrThrow({
                where: { id: resultId },
                select: { matterId: true },
              })
            ).matterId!;
      return { transactionId: resultId, matterId: resolvedMatterId, receipt: null };
    }
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostNonReceiptTransactionResult;
}

async function postAdvanceSpendInternal(
  actor: Actor,
  rawInput: PostAdvanceSpendInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  const parsed = postAdvanceSpendSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError(
      'بيانات الصرف من الدفعة المقدمة غير صالحة.',
      formatZodIssues(parsed.error)
    );
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);

  if (input.lines !== undefined) {
    const valid =
      input.lines.length === 2 &&
      input.lines.some(
        (l) =>
          l.side === 'DEBIT' &&
          (!l.accountType || l.accountType === 'CLIENT_ADVANCE') &&
          BigInt(l.amountPiastres) === totalAmount
      ) &&
      input.lines.some(
        (l) =>
          l.side === 'CREDIT' &&
          (!l.accountType || l.accountType === 'CASH_CLEARING') &&
          BigInt(l.amountPiastres) === totalAmount
      );
    if (!valid) {
      throw new FinanceValidationError(
        'تركيب الحسابات المدخلة لا يطابق قيد الصرف من الدفعة المقدمة.',
        { lines: 'الصرف من الدفعة المقدمة يتطلب مديناً في الدفعة المقدمة ودائناً في الصندوق' }
      );
    }
  }

  const expDateUtc = parseCalendarDateToUtcDate(input.expenseDate);
  if (!expDateUtc) {
    throw new FinanceValidationError('تاريخ المصروف غير صالح.');
  }

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    proceedingId: input.proceedingId ?? null,
    expenseDate: input.expenseDate,
    paymentMethod: input.paymentMethod,
    category: input.category,
    description: input.description,
    totalAmountPiastres: input.totalAmountPiastres,
    evidenceDocumentId: input.evidenceDocumentId ?? null,
    reference: input.reference ?? null,
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  const posted = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
    receipt: null;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      await lockMatterAndClientAndParties(tx, {
        matterId: input.matterId,
        clientMatterPartyId: input.clientMatterPartyId,
      });
      await lockProceedingAndEvidence(tx, {
        matterId: input.matterId,
        proceedingId: input.proceedingId ?? null,
        evidenceDocumentId: input.evidenceDocumentId ?? null,
      });

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const clientAdvanceAccountId = await ensureMatterClientAccount(
        tx,
        'CLIENT_ADVANCE',
        input.matterId,
        input.clientMatterPartyId
      );

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'ADVANCE_SPEND',
          status: 'POSTED',
          transactionDate: expDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: input.description,
          matterId: input.matterId,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const advanceDebitLineId = crypto.randomUUID();
      const cashCreditLineId = crypto.randomUUID();
      await tx.moneyLine.createMany({
        data: [
          {
            id: advanceDebitLineId,
            transactionId: moneyTx.id,
            accountId: clientAdvanceAccountId,
            side: 'DEBIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.description,
          },
          {
            id: cashCreditLineId,
            transactionId: moneyTx.id,
            accountId: cashClearingAccountId,
            side: 'CREDIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: input.description,
          },
        ],
      });

      const expenseGroupId = crypto.randomUUID();
      await tx.expense.create({
        data: {
          id: crypto.randomUUID(),
          expenseGroupId,
          matterId: input.matterId,
          proceedingId: input.proceedingId ?? null,
          clientMatterPartyId: input.clientMatterPartyId,
          description: input.description,
          category: input.category,
          expenseDate: expDateUtc,
          amountPiastres: totalAmount,
          currency: EGP_CURRENCY,
          funding: 'CLIENT_ADVANCE',
          reimbursable: false,
          evidenceDocumentId: input.evidenceDocumentId ?? null,
          transactionId: moneyTx.id,
          ledgerLineId: advanceDebitLineId,
          createdById: actor.id,
        },
      });

      await consumeClientAdvanceFifo(tx, {
        advanceAccountId: clientAdvanceAccountId,
        advanceDebitLineId,
        targetLineId: cashCreditLineId,
        amountNeeded: totalAmount,
        actorId: actor.id,
      });

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_ADVANCE_SPEND',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'ADVANCE_SPEND',
            expenseGroupId,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            totalAmountPiastres: totalAmount.toString(),
            paymentMethod: input.paymentMethod,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: { transactionId: moneyTx.id, matterId: input.matterId, receipt: null },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: { transactionId: moneyTx.id, matterId: input.matterId },
      };
    },
    async (tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object'
          ? (resultPayload as Record<string, unknown>)
          : {};
      const resolvedMatterId =
        typeof payloadObj.matterId === 'string'
          ? payloadObj.matterId
          : (
              await tx.moneyTransaction.findUniqueOrThrow({
                where: { id: resultId },
                select: { matterId: true },
              })
            ).matterId!;
      return { transactionId: resultId, matterId: resolvedMatterId, receipt: null };
    }
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostNonReceiptTransactionResult;
}

async function postAdvanceReceiptInternal(
  actor: Actor,
  rawInput: PostAdvanceReceiptInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  const parsed = postAdvanceReceiptSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError(
      'بيانات استلام الدفعة المقدمة غير صالحة.',
      formatZodIssues(parsed.error)
    );
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);

  if (input.lines !== undefined) {
    const valid =
      input.lines.length === 2 &&
      input.lines.some(
        (l) =>
          l.side === 'DEBIT' &&
          (!l.accountType || l.accountType === 'CASH_CLEARING') &&
          BigInt(l.amountPiastres) === totalAmount
      ) &&
      input.lines.some(
        (l) =>
          l.side === 'CREDIT' &&
          (!l.accountType || l.accountType === 'CLIENT_ADVANCE') &&
          BigInt(l.amountPiastres) === totalAmount
      );
    if (!valid) {
      throw new FinanceValidationError(
        'تركيب الحسابات المدخلة لا يطابق قيد استلام الدفعة المقدمة.',
        { lines: 'استلام الدفعة المقدمة يتطلب مديناً في الصندوق ودائناً في أمانات الموكل' }
      );
    }
  }

  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ الحركة المالية غير صالح.');
  }

  const resolvedDescription =
    input.description && input.description.length > 0
      ? input.description
      : 'استلام دفعة مقدمة على حساب مصاريف القضية';

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    payerPartyId: input.payerPartyId ?? null,
    transactionDate: input.transactionDate,
    paymentMethod: input.paymentMethod,
    totalAmountPiastres: input.totalAmountPiastres,
    reference: input.reference ?? null,
    description: resolvedDescription,
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  const posted = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
    receipt: ReceiptDTO;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      const { matter, clientLink, clientParty, payerParty } = await lockMatterAndClientAndParties(
        tx,
        {
          matterId: input.matterId,
          clientMatterPartyId: input.clientMatterPartyId,
          payerPartyId: input.payerPartyId ?? null,
        }
      );

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const clientAdvanceAccountId = await ensureMatterClientAccount(
        tx,
        'CLIENT_ADVANCE',
        input.matterId,
        input.clientMatterPartyId
      );
      await tx.$queryRaw`
        SELECT "id" FROM public."money_account"
        WHERE "id" = ${clientAdvanceAccountId}
        FOR UPDATE
      `;

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'ADVANCE_RECEIPT',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: resolvedDescription,
          matterId: input.matterId,
          payerPartyId: payerParty.id,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      await tx.moneyLine.createMany({
        data: [
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: cashClearingAccountId,
            side: 'DEBIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: resolvedDescription,
          },
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: clientAdvanceAccountId,
            side: 'CREDIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: resolvedDescription,
          },
        ],
      });

      const advBalRows = await tx.$queryRaw<Array<{ adv_avail: string }>>`
        SELECT (
          COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
        )::text AS adv_avail
        FROM public."money_line" ml
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."account_id" = ${clientAdvanceAccountId}
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
      `;
      const advanceAvailableAfter = BigInt(advBalRows[0]?.adv_avail ?? '0');

      const officeSettings = await tx.officeSettings.findUnique({
        where: { id: 'singleton' },
      });
      const { year, receiptNumber } = await allocateReceiptNumber(tx, getCairoYear(postedAt));

      const headerSnapshot: ReceiptHeaderSnapshot = {
        kind: 'ADVANCE_RECEIPT',
        officeName: officeSettings?.officeName ?? 'مكتب المحاماة',
        lawyerName: officeSettings?.lawyerName ?? null,
        phone: officeSettings?.phone ?? null,
        address: officeSettings?.address ?? null,
        matterId: matter.id,
        matterFileCode: matter.fileCode,
        matterTitle: matter.title,
        clientMatterPartyId: clientLink.id,
        clientName: clientParty.name,
        payerPartyId: payerParty.id,
        payerName: payerParty.name,
        paymentMethod: input.paymentMethod,
        transactionDate: input.transactionDate,
        reference: input.reference ?? null,
        description: resolvedDescription,
        allocations: [],
        feesRemainingAfterPiastres: '0',
        advanceAvailableAfterPiastres: advanceAvailableAfter.toString(),
        administrativeNotice: ADMINISTRATIVE_RECEIPT_NOTICE_AR,
      };

      const receipt = await tx.receipt.create({
        data: {
          transactionId: moneyTx.id,
          receiptNumber,
          year,
          paymentMethod: input.paymentMethod,
          payerName: payerParty.name,
          amountPiastres: totalAmount,
          currency: EGP_CURRENCY,
          issuedAt: postedAt,
          issuedById: actor.id,
          headerSnapshot: headerSnapshot as unknown as Prisma.InputJsonValue,
        },
      });

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_ADVANCE_RECEIPT',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'ADVANCE_RECEIPT',
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            payerPartyId: payerParty.id,
            totalAmountPiastres: totalAmount.toString(),
            paymentMethod: input.paymentMethod,
            receiptId: receipt.id,
            receiptNumber: receipt.receiptNumber,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: {
          transactionId: moneyTx.id,
          matterId: input.matterId,
          receipt: mapReceiptToDTO(receipt),
        },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: {
          transactionId: moneyTx.id,
          receiptId: receipt.id,
          receiptNumber: receipt.receiptNumber,
          matterId: input.matterId,
        },
      };
    },
    async (tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object'
          ? (resultPayload as Record<string, unknown>)
          : {};
      const receipt = await tx.receipt.findUniqueOrThrow({ where: { transactionId: resultId } });
      const resolvedMatterId =
        typeof payloadObj.matterId === 'string'
          ? payloadObj.matterId
          : (
              await tx.moneyTransaction.findUniqueOrThrow({
                where: { id: resultId },
                select: { matterId: true },
              })
            ).matterId!;
      return {
        transactionId: resultId,
        matterId: resolvedMatterId,
        receipt: mapReceiptToDTO(receipt),
      };
    }
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostReceiptTransactionResult;
}

async function postExpenseReimbursementInternal(
  actor: Actor,
  rawInput: PostExpenseReimbursementInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  const parsed = postExpenseReimbursementSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError(
      'بيانات استرداد المصاريف غير صالحة.',
      formatZodIssues(parsed.error)
    );
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);

  if (input.lines !== undefined) {
    const valid =
      input.lines.length === 2 &&
      input.lines.some(
        (l) =>
          l.side === 'DEBIT' &&
          (!l.accountType || l.accountType === 'CASH_CLEARING') &&
          BigInt(l.amountPiastres) === totalAmount
      ) &&
      input.lines.some(
        (l) =>
          l.side === 'CREDIT' &&
          (!l.accountType || l.accountType === 'EXPENSE_RECEIVABLE') &&
          BigInt(l.amountPiastres) === totalAmount
      );
    if (!valid) {
      throw new FinanceValidationError(
        'تركيب الحسابات المدخلة لا يطابق قيد استرداد المصاريف.',
        { lines: 'استرداد المصاريف يتطلب مديناً في الصندوق ودائناً في ذمم المصاريف' }
      );
    }
  }

  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ الحركة المالية غير صالح.');
  }

  const resolvedDescription =
    input.description && input.description.length > 0
      ? input.description
      : 'سداد مصاريف قضية مستردة';

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    payerPartyId: input.payerPartyId ?? null,
    transactionDate: input.transactionDate,
    paymentMethod: input.paymentMethod,
    totalAmountPiastres: input.totalAmountPiastres,
    reference: input.reference ?? null,
    description: resolvedDescription,
    allocations: [...input.allocations]
      .sort((a, b) => a.expenseId.localeCompare(b.expenseId))
      .map((a) => ({ expenseId: a.expenseId, amountPiastres: a.amountPiastres })),
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  const posted = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
    receipt: ReceiptDTO;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      const { matter, clientLink, clientParty, payerParty } = await lockMatterAndClientAndParties(
        tx,
        {
          matterId: input.matterId,
          clientMatterPartyId: input.clientMatterPartyId,
          payerPartyId: input.payerPartyId ?? null,
        }
      );

      const requestedExpenseIds = input.allocations.map((a) => a.expenseId).sort();
      const precheckExpenses = await tx.$queryRaw<
        Array<{ id: string; matter_id: string; client_matter_party_id: string; funding: string }>
      >`
        SELECT "id", "matter_id", "client_matter_party_id", "funding"::text AS funding
        FROM public."expense"
        WHERE "id" = ANY(${requestedExpenseIds}::text[])
      `;
      if (precheckExpenses.length !== requestedExpenseIds.length) {
        throw new NotFoundError('أحد بنود المصاريف المحددة غير موجود.');
      }
      for (const pre of precheckExpenses) {
        if (
          pre.matter_id !== input.matterId ||
          pre.client_matter_party_id !== input.clientMatterPartyId
        ) {
          throw new ScopeMismatchError('بند المصروف المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
        }
        if (pre.funding !== 'LAWYER') {
          throw new FinanceValidationError('لا يمكن تحصيل استرداد لمصروف تم تمويله من الدفعة المقدمة.');
        }
      }

      const lockedExpenses = await tx.$queryRaw<
        Array<{
          id: string;
          description: string;
          amount_piastres: bigint;
          ledger_line_id: string;
        }>
      >`
        SELECT "id", "description", "amount_piastres", "ledger_line_id"
        FROM public."expense"
        WHERE "id" = ANY(${requestedExpenseIds}::text[])
          AND "matter_id" = ${input.matterId}
          AND "client_matter_party_id" = ${input.clientMatterPartyId}
        ORDER BY "id" ASC
        FOR UPDATE
      `;
      if (lockedExpenses.length !== requestedExpenseIds.length) {
        throw new ConcurrencyConflictError();
      }

      const expById = new Map(lockedExpenses.map((e) => [e.id, e]));
      const allocatedMap = await computeNetAllocatedMap(
        tx,
        lockedExpenses.map((e) => e.ledger_line_id)
      );
      const expenseAllocationsSnapshot: NonNullable<ReceiptHeaderSnapshot['expenseAllocations']> = [];

      for (const alloc of input.allocations) {
        const exp = expById.get(alloc.expenseId)!;
        const alreadyAllocated = allocatedMap.get(exp.ledger_line_id) ?? 0n;
        const remaining = BigInt(exp.amount_piastres) - alreadyAllocated;
        const requested = BigInt(alloc.amountPiastres);
        if (requested > remaining) {
          throw new ExcessAllocationError(
            `المبلغ المطلوب سداده (${formatEgpPiastres(requested)}) يتجاوز الرصيد المستحق على المصروف (${formatEgpPiastres(remaining)}).`
          );
        }
        expenseAllocationsSnapshot.push({
          expenseId: exp.id,
          description: exp.description,
          amountPiastres: requested.toString(),
        });
      }

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const expenseReceivableAccountId = await ensureMatterClientAccount(
        tx,
        'EXPENSE_RECEIVABLE',
        input.matterId,
        input.clientMatterPartyId
      );

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'EXPENSE_REIMBURSEMENT',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: resolvedDescription,
          matterId: input.matterId,
          payerPartyId: payerParty.id,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const debitLineId = crypto.randomUUID();
      const creditLineId = crypto.randomUUID();
      await tx.moneyLine.createMany({
        data: [
          {
            id: debitLineId,
            transactionId: moneyTx.id,
            accountId: cashClearingAccountId,
            side: 'DEBIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: resolvedDescription,
          },
          {
            id: creditLineId,
            transactionId: moneyTx.id,
            accountId: expenseReceivableAccountId,
            side: 'CREDIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: resolvedDescription,
          },
        ],
      });

      await tx.moneyAllocation.createMany({
        data: input.allocations
          .map((alloc) => {
            const exp = expById.get(alloc.expenseId)!;
            return {
              settlementLineId: creditLineId,
              receivableLineId: exp.ledger_line_id,
              amountPiastres: BigInt(alloc.amountPiastres),
              currency: EGP_CURRENCY,
              action: 'APPLY' as const,
              createdById: actor.id,
            };
          })
          .sort((a, b) =>
            a.receivableLineId < b.receivableLineId
              ? -1
              : a.receivableLineId > b.receivableLineId
                ? 1
                : 0
          ),
      });

      const expSumRows = await tx.$queryRaw<Array<{ expenses_remaining: string }>>`
        SELECT (
          COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
        )::text AS expenses_remaining
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."matter_id" = ${input.matterId}
          AND ml."client_matter_party_id" = ${input.clientMatterPartyId}
          AND ma."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
      `;
      const expensesRemainingAfter = BigInt(expSumRows[0]?.expenses_remaining ?? '0');

      const officeSettings = await tx.officeSettings.findUnique({ where: { id: 'singleton' } });
      const { year, receiptNumber } = await allocateReceiptNumber(tx, getCairoYear(postedAt));

      const headerSnapshot: ReceiptHeaderSnapshot = {
        kind: 'EXPENSE_REIMBURSEMENT',
        officeName: officeSettings?.officeName ?? 'مكتب المحاماة',
        lawyerName: officeSettings?.lawyerName ?? null,
        phone: officeSettings?.phone ?? null,
        address: officeSettings?.address ?? null,
        matterId: matter.id,
        matterFileCode: matter.fileCode,
        matterTitle: matter.title,
        clientMatterPartyId: clientLink.id,
        clientName: clientParty.name,
        payerPartyId: payerParty.id,
        payerName: payerParty.name,
        paymentMethod: input.paymentMethod,
        transactionDate: input.transactionDate,
        reference: input.reference ?? null,
        description: resolvedDescription,
        allocations: [],
        expenseAllocations: expenseAllocationsSnapshot,
        feesRemainingAfterPiastres: '0',
        expensesRemainingAfterPiastres: expensesRemainingAfter.toString(),
        administrativeNotice: ADMINISTRATIVE_RECEIPT_NOTICE_AR,
      };

      const receipt = await tx.receipt.create({
        data: {
          transactionId: moneyTx.id,
          receiptNumber,
          year,
          paymentMethod: input.paymentMethod,
          payerName: payerParty.name,
          amountPiastres: totalAmount,
          currency: EGP_CURRENCY,
          issuedAt: postedAt,
          issuedById: actor.id,
          headerSnapshot: headerSnapshot as unknown as Prisma.InputJsonValue,
        },
      });

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_EXPENSE_REIMBURSEMENT',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'EXPENSE_REIMBURSEMENT',
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            payerPartyId: payerParty.id,
            totalAmountPiastres: totalAmount.toString(),
            paymentMethod: input.paymentMethod,
            receiptId: receipt.id,
            receiptNumber: receipt.receiptNumber,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: {
          transactionId: moneyTx.id,
          matterId: input.matterId,
          receipt: mapReceiptToDTO(receipt),
        },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: {
          transactionId: moneyTx.id,
          receiptId: receipt.id,
          receiptNumber: receipt.receiptNumber,
          matterId: input.matterId,
        },
      };
    },
    async (tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object'
          ? (resultPayload as Record<string, unknown>)
          : {};
      const receipt = await tx.receipt.findUniqueOrThrow({ where: { transactionId: resultId } });
      const resolvedMatterId =
        typeof payloadObj.matterId === 'string'
          ? payloadObj.matterId
          : (
              await tx.moneyTransaction.findUniqueOrThrow({
                where: { id: resultId },
                select: { matterId: true },
              })
            ).matterId!;
      return {
        transactionId: resultId,
        matterId: resolvedMatterId,
        receipt: mapReceiptToDTO(receipt),
      };
    }
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostReceiptTransactionResult;
}

async function postAdvanceToFeeInternal(
  actor: Actor,
  rawInput: PostAdvanceToFeeInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  const parsed = postAdvanceToFeeSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError(
      'بيانات تحويل الدفعة المقدمة إلى الأتعاب غير صالحة.',
      formatZodIssues(parsed.error)
    );
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);

  if (input.lines !== undefined) {
    const valid =
      input.lines.length === 2 &&
      input.lines.some(
        (l) =>
          l.side === 'DEBIT' &&
          (!l.accountType || l.accountType === 'CLIENT_ADVANCE') &&
          BigInt(l.amountPiastres) === totalAmount
      ) &&
      input.lines.some(
        (l) =>
          l.side === 'CREDIT' &&
          (!l.accountType || l.accountType === 'FEE_RECEIVABLE') &&
          BigInt(l.amountPiastres) === totalAmount
      );
    if (!valid) {
      throw new FinanceValidationError(
        'تركيب الحسابات المدخلة لا يطابق قيد تحويل الدفعة المقدمة إلى الأتعاب.',
        { lines: 'تحويل الدفعة للأتعاب يتطلب مديناً في الدفعة المقدمة ودائناً في ذمم الأتعاب بدون حركة نقدية' }
      );
    }
  }

  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ الحركة المالية غير صالح.');
  }

  const resolvedDescription =
    input.description && input.description.length > 0
      ? input.description
      : 'تحويل صريح من الدفعة المقدمة إلى الأتعاب المستحقة';

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    transactionDate: input.transactionDate,
    totalAmountPiastres: input.totalAmountPiastres,
    reason: input.reason,
    explicitClientApprovalConfirmed: input.explicitClientApprovalConfirmed,
    description: resolvedDescription,
    allocations: [...input.allocations]
      .sort((a, b) => a.feeChargeId.localeCompare(b.feeChargeId))
      .map((a) => ({ feeChargeId: a.feeChargeId, amountPiastres: a.amountPiastres })),
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  const posted = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
    receipt: null;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      await lockMatterAndClientAndParties(tx, {
        matterId: input.matterId,
        clientMatterPartyId: input.clientMatterPartyId,
      });

      const requestedChargeIds = input.allocations.map((a) => a.feeChargeId).sort();
      const precheckCharges = await tx.$queryRaw<
        Array<{
          id: string;
          matter_id: string;
          client_matter_party_id: string;
          agreement_status: string;
        }>
      >`
        SELECT fc."id", fc."matter_id", fc."client_matter_party_id",
               fa."status"::text AS agreement_status
        FROM "fee_charge" fc
        JOIN "fee_agreement" fa ON fa."id" = fc."fee_agreement_id"
        WHERE fc."id" = ANY(${requestedChargeIds}::text[])
      `;
      if (precheckCharges.length !== requestedChargeIds.length) {
        throw new NotFoundError('أحد بنود الأتعاب المحددة غير موجود.');
      }
      for (const pre of precheckCharges) {
        if (
          pre.matter_id !== input.matterId ||
          pre.client_matter_party_id !== input.clientMatterPartyId
        ) {
          throw new ScopeMismatchError('بند الأتعاب المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
        }
        if (pre.agreement_status !== 'APPROVED') {
          throw new UnsupportedTransitionError('لا يمكن التحويل إلى اتفاق أتعاب غير معتمد.');
        }
      }

      const lockedCharges = await tx.$queryRaw<
        Array<{
          id: string;
          amount_piastres: bigint;
          receivable_line_id: string;
        }>
      >`
        SELECT fc."id", fc."amount_piastres", fc."receivable_line_id"
        FROM "fee_charge" fc
        WHERE fc."id" = ANY(${requestedChargeIds}::text[])
          AND fc."matter_id" = ${input.matterId}
          AND fc."client_matter_party_id" = ${input.clientMatterPartyId}
        ORDER BY fc."id" ASC
        FOR UPDATE
      `;
      if (lockedCharges.length !== requestedChargeIds.length) {
        throw new ConcurrencyConflictError();
      }

      const chargeById = new Map(lockedCharges.map((c) => [c.id, c]));
      const allocatedMap = await computeNetAllocatedMap(
        tx,
        lockedCharges.map((c) => c.receivable_line_id)
      );
      for (const alloc of input.allocations) {
        const charge = chargeById.get(alloc.feeChargeId)!;
        const remaining =
          BigInt(charge.amount_piastres) - (allocatedMap.get(charge.receivable_line_id) ?? 0n);
        const requested = BigInt(alloc.amountPiastres);
        if (requested > remaining) {
          throw new ExcessAllocationError(
            `المبلغ المطلوب تحويله (${formatEgpPiastres(requested)}) يتجاوز الرصيد المستحق على القسط (${formatEgpPiastres(remaining)}).`
          );
        }
      }

      const clientAdvanceAccountId = await ensureMatterClientAccount(
        tx,
        'CLIENT_ADVANCE',
        input.matterId,
        input.clientMatterPartyId
      );
      const feeReceivableAccountId = await ensureMatterClientAccount(
        tx,
        'FEE_RECEIVABLE',
        input.matterId,
        input.clientMatterPartyId
      );

      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'ADVANCE_TO_FEE',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: null,
          reference: null,
          description: resolvedDescription,
          reason: input.reason,
          matterId: input.matterId,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const advanceDebitLineId = crypto.randomUUID();
      const feeCreditLineId = crypto.randomUUID();
      await tx.moneyLine.createMany({
        data: [
          {
            id: advanceDebitLineId,
            transactionId: moneyTx.id,
            accountId: clientAdvanceAccountId,
            side: 'DEBIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: resolvedDescription,
          },
          {
            id: feeCreditLineId,
            transactionId: moneyTx.id,
            accountId: feeReceivableAccountId,
            side: 'CREDIT',
            amountPiastres: totalAmount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: resolvedDescription,
          },
        ],
      });

      await tx.moneyAllocation.createMany({
        data: input.allocations
          .map((alloc) => {
            const charge = chargeById.get(alloc.feeChargeId)!;
            return {
              settlementLineId: feeCreditLineId,
              receivableLineId: charge.receivable_line_id,
              amountPiastres: BigInt(alloc.amountPiastres),
              currency: EGP_CURRENCY,
              action: 'APPLY' as const,
              createdById: actor.id,
            };
          })
          .sort((a, b) =>
            a.receivableLineId < b.receivableLineId
              ? -1
              : a.receivableLineId > b.receivableLineId
                ? 1
                : 0
          ),
      });

      await consumeClientAdvanceFifo(tx, {
        advanceAccountId: clientAdvanceAccountId,
        advanceDebitLineId,
        targetLineId: feeCreditLineId,
        amountNeeded: totalAmount,
        actorId: actor.id,
      });

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_ADVANCE_TO_FEE',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          reason: input.reason,
          changedFields: {
            kind: 'ADVANCE_TO_FEE',
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            totalAmountPiastres: totalAmount.toString(),
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: { transactionId: moneyTx.id, matterId: input.matterId, receipt: null },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: { transactionId: moneyTx.id, matterId: input.matterId },
      };
    },
    async (tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object'
          ? (resultPayload as Record<string, unknown>)
          : {};
      const resolvedMatterId =
        typeof payloadObj.matterId === 'string'
          ? payloadObj.matterId
          : (
              await tx.moneyTransaction.findUniqueOrThrow({
                where: { id: resultId },
                select: { matterId: true },
              })
            ).matterId!;
      return { transactionId: resultId, matterId: resolvedMatterId, receipt: null };
    }
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostNonReceiptTransactionResult;
}

export async function recordMatterExpense(
  actor: Actor,
  rawInput: PostReimbursableExpenseInput | PostAdvanceSpendInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  const rawKind =
    rawInput && typeof rawInput === 'object'
      ? (rawInput as Record<string, unknown>).kind
      : undefined;
  if (rawKind !== 'REIMBURSABLE_EXPENSE' && rawKind !== 'ADVANCE_SPEND') {
    throw new UnsupportedTransactionKindError(
      'تسجيل المصروف يدعم فقط مصروف المحامي المسترد أو الصرف من الدفعة المقدمة.'
    );
  }
  return postTransaction(actor, rawInput, options);
}

export async function reimburseMatterExpense(
  actor: Actor,
  rawInput: PostExpenseReimbursementInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  return postTransaction(actor, { ...rawInput, kind: 'EXPENSE_REIMBURSEMENT' }, options);
}

export async function receiveClientAdvance(
  actor: Actor,
  rawInput: PostAdvanceReceiptInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  return postTransaction(actor, { ...rawInput, kind: 'ADVANCE_RECEIPT' }, options);
}

export async function transferAdvanceToFee(
  actor: Actor,
  rawInput: PostAdvanceToFeeInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  return postTransaction(actor, { ...rawInput, kind: 'ADVANCE_TO_FEE' }, options);
}

export async function listExpenses(
  actor: Actor,
  rawParams: ListExpensesParams = {},
  options?: FinanceExecutionOptions
): Promise<{ items: ExpenseDTO[]; total: number; page: number; limit: number }> {
  assertActorAuthorized(actor, 'READ_FINANCE');
  const parsed = listExpensesSchema.safeParse(rawParams);
  if (!parsed.success) {
    throw new FinanceValidationError('معايير عرض المصاريف غير صالحة.', formatZodIssues(parsed.error));
  }
  const params = parsed.data;
  const prisma = getDb(options);
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');

  const where: Prisma.ExpenseWhereInput = {
    ...(params.matterId ? { matterId: params.matterId } : {}),
    ...(params.clientMatterPartyId ? { clientMatterPartyId: params.clientMatterPartyId } : {}),
    ...(params.funding ? { funding: params.funding } : {}),
  };

  const total = await prisma.expense.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / params.limit));
  const effectivePage = Math.min(params.page, totalPages);
  const skip = (effectivePage - 1) * params.limit;
  const items = await loadExpensesDTO(prisma, where, {
    skip,
    take: params.limit,
    canReadDocuments,
  });
  return { items, total, page: effectivePage, limit: params.limit };
}

export async function getMatterFinanceSummary(
  actor: Actor,
  matterId: string,
  options?: FinanceExecutionOptions
): Promise<MatterFinanceSummaryDTO> {
  assertActorAuthorized(actor, 'READ_FINANCE');
  const validMatterId = assertValidUuid(matterId, 'ملف القضية');
  const prisma = getDb(options);
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  return prisma.$transaction(
    (tx) => computeMatterFinanceSummaryInternal(tx, validMatterId, canReadDocuments),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

export async function getClientStatement(
  actor: Actor,
  rawParams: GetClientStatementParams,
  options?: FinanceExecutionOptions
): Promise<ClientStatementDTO> {
  assertActorAuthorized(actor, 'READ_FINANCE');

  const parsed = getClientStatementSchema.safeParse(rawParams);
  if (!parsed.success) {
    throw new FinanceValidationError('معايير كشف الحساب غير صالحة.', formatZodIssues(parsed.error));
  }
  const params = parsed.data;
  const prisma = getDb(options);

  return prisma.$transaction(
    async (tx) => {
      let matterId = params.matterId ?? null;
      let clientMatterPartyId = params.clientMatterPartyId ?? null;
      let partyId = params.partyId ?? null;
      let matterFileCode: string | null = null;
      let matterTitle: string | null = null;
      let partyName: string | null = null;

      if (clientMatterPartyId) {
        const mp = await tx.matterParty.findUnique({
          where: { id: clientMatterPartyId },
          include: {
            matter: { select: { id: true, fileCode: true, title: true } },
            party: { select: { id: true, name: true } },
          },
        });
        if (!mp) {
          throw new NotFoundError('ارتباط الموكل بالملف غير موجود.');
        }
        if (mp.role !== 'CLIENT') {
          throw new ScopeMismatchError('الطرف المحدد لا يحمل صفة موكل في هذا الملف.');
        }
        if (matterId && mp.matterId !== matterId) {
          throw new ScopeMismatchError('الموكل المحدد لا يتبع ملف القضية المطلوب.');
        }
        if (partyId && mp.partyId !== partyId) {
          throw new ScopeMismatchError('معرف الطرف لا يطابق ارتباط الموكل بالملف.');
        }
        matterId = mp.matter.id;
        matterFileCode = mp.matter.fileCode;
        matterTitle = mp.matter.title;
        partyId = mp.party.id;
        partyName = mp.party.name;
      } else {
        if (matterId) {
          const m = await tx.matter.findUnique({
            where: { id: matterId },
            select: { id: true, fileCode: true, title: true },
          });
          if (!m) throw new NotFoundError('ملف القضية غير موجود.');
          matterFileCode = m.fileCode;
          matterTitle = m.title;
        }
        if (partyId) {
          const p = await tx.party.findUnique({
            where: { id: partyId },
            select: { id: true, name: true },
          });
          if (!p) throw new NotFoundError('الموكل المطلوب غير موجود.');
          partyName = p.name;
        }
        if (matterId && partyId) {
          const mp = await tx.matterParty.findUnique({
            where: {
              matterId_partyId_role: { matterId, partyId, role: 'CLIENT' },
            },
            select: { id: true },
          });
          if (!mp) {
            throw new ScopeMismatchError('هذا الطرف غير مسجل كموكل في ملف القضية المحدد.');
          }
          clientMatterPartyId = mp.id;
        }
      }

      let matchingMatterPartyIds: string[] | null = null;
      if (clientMatterPartyId) {
        matchingMatterPartyIds = [clientMatterPartyId];
      } else if (partyId) {
        const links = await tx.matterParty.findMany({
          where: {
            partyId,
            role: 'CLIENT',
            ...(matterId ? { matterId } : {}),
          },
          select: { id: true },
        });
        matchingMatterPartyIds = links.map((l) => l.id);
      }

      const lineWhere: Prisma.MoneyLineWhereInput = {
        transaction: { status: 'POSTED' },
        ...(matterId ? { matterId } : {}),
        ...(matchingMatterPartyIds !== null
          ? { clientMatterPartyId: { in: matchingMatterPartyIds } }
          : {}),
      };

      const postedLines = await tx.moneyLine.findMany({
        where: lineWhere,
        include: {
          account: { select: { type: true } },
          transaction: { select: { kind: true } },
        },
      });

      const bucket = emptyBucket();
      const txIds = new Set<string>();
      for (const l of postedLines) {
        txIds.add(l.transactionId);
        applyLineToBucket(bucket, l.account.type, l.side, l.amountPiastres, l.transaction.kind);
      }

      const chargeWhere: Prisma.FeeChargeWhereInput = {
        feeAgreement: { status: 'APPROVED' },
        ...(matterId ? { matterId } : {}),
        ...(matchingMatterPartyIds !== null
          ? { clientMatterPartyId: { in: matchingMatterPartyIds } }
          : {}),
      };

      const chargeRows = await tx.feeCharge.findMany({
        where: chargeWhere,
        include: {
          clientMatterParty: {
            select: { partyId: true, party: { select: { name: true } } },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { installmentNumber: 'asc' }, { id: 'asc' }],
      });

      const allocatedMap = await computeNetAllocatedMap(
        tx,
        chargeRows.map((c) => c.receivableLineId)
      );

      const charges: FeeChargeDTO[] = chargeRows.map((c) => {
        const allocated = allocatedMap.get(c.receivableLineId) ?? 0n;
        const remaining = c.amountPiastres - allocated;
        return {
          id: c.id,
          feeAgreementId: c.feeAgreementId,
          matterId: c.matterId,
          clientMatterPartyId: c.clientMatterPartyId,
          clientPartyId: c.clientMatterParty.partyId,
          clientName: c.clientMatterParty.party.name,
          installmentNumber: c.installmentNumber,
          description: c.description,
          dueDate: formatUtcDateToIsoDate(c.dueDate),
          amountPiastres: c.amountPiastres.toString(),
          allocatedPiastres: allocated.toString(),
          remainingPiastres: remaining.toString(),
          currency: EGP_CURRENCY,
          receivableLineId: c.receivableLineId,
          createdAt: c.createdAt.toISOString(),
        };
      });

      const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
      const expenses = await loadExpensesDTO(
        tx,
        {
          ...(matterId ? { matterId } : {}),
          ...(matchingMatterPartyIds !== null
            ? { clientMatterPartyId: { in: matchingMatterPartyIds } }
            : {}),
        },
        { canReadDocuments }
      );

      const transactions =
        txIds.size > 0
          ? await loadTransactionsDTO(
              tx,
              { id: { in: Array.from(txIds) }, status: 'POSTED' },
              undefined,
              { canReadDocuments }
            )
          : [];

      const feesDue = bucket.feeReceivableDebit - bucket.feeReceivableCredit;
      const chargesRemainingSum = charges.reduce((s, c) => s + BigInt(c.remainingPiastres), 0n);
      const expensesDue = bucket.expenseReceivableDebit - bucket.expenseReceivableCredit;
      const expensesRemainingSum = expenses
        .filter((e) => e.funding === 'LAWYER')
        .reduce((s, e) => s + BigInt(e.remainingPiastres), 0n);

      return {
        scope: {
          matterId,
          matterFileCode,
          matterTitle,
          partyId,
          partyName,
          clientMatterPartyId,
        },
        currency: EGP_CURRENCY,
        ...bucketToBreakdown(bucket, false),
        charges,
        expenses,
        transactions,
        reconciled: chargesRemainingSum === feesDue && expensesRemainingSum === expensesDue,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

function escapeSqlLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

export async function listFinanceOverview(
  actor: Actor,
  rawParams: ListFinanceOverviewParams = {},
  options?: FinanceExecutionOptions
): Promise<FinanceOverviewDTO> {
  assertActorAuthorized(actor, 'READ_FINANCE');

  const parsed = listFinanceOverviewSchema.safeParse(rawParams);
  if (!parsed.success) {
    throw new FinanceValidationError('معايير عرض الحسابات غير صالحة.', formatZodIssues(parsed.error));
  }
  const params = parsed.data;
  const prisma = getDb(options);

  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');

  return prisma.$transaction(
    async (tx) => {
      const selectedMatterSummary = params.matterId
        ? await computeMatterFinanceSummaryInternal(tx, params.matterId, canReadDocuments)
        : null;

      let totals: FinanceOverviewDTO['totals'];
      if (selectedMatterSummary) {
        totals = {
          feesChargedPiastres: selectedMatterSummary.feesChargedPiastres,
          feesCollectedPiastres: selectedMatterSummary.feesCollectedPiastres,
          feesDuePiastres: selectedMatterSummary.feesDuePiastres,
          feesCashCollectedPiastres: selectedMatterSummary.feesCashCollectedPiastres,
          feesSettledFromAdvancePiastres: selectedMatterSummary.feesSettledFromAdvancePiastres,
          expensesDuePiastres: selectedMatterSummary.expensesDuePiastres,
          expensesIncurredLawyerPiastres: selectedMatterSummary.expensesIncurredLawyerPiastres,
          expensesReimbursedPiastres: selectedMatterSummary.expensesReimbursedPiastres,
          expensesSpentFromAdvancePiastres: selectedMatterSummary.expensesSpentFromAdvancePiastres,
          advanceAvailablePiastres: selectedMatterSummary.advanceAvailablePiastres,
          advancesReceivedPiastres: selectedMatterSummary.advancesReceivedPiastres,
          advancesSpentPiastres: selectedMatterSummary.advancesSpentPiastres,
          advancesTransferredToFeesPiastres: selectedMatterSummary.advancesTransferredToFeesPiastres,
          recordedCashNetPiastres: selectedMatterSummary.recordedCashNetPiastres,
        };
      } else {
        const groupedTotals = await tx.$queryRaw<
          Array<{
            account_type: MoneyAccountType;
            side: 'DEBIT' | 'CREDIT';
            tx_kind: string;
            total_piastres: string;
          }>
        >`
          SELECT ma."type"::text AS account_type,
                 ml."side"::text AS side,
                 mt."kind"::text AS tx_kind,
                 COALESCE(SUM(ml."amount_piastres"), 0)::text AS total_piastres
          FROM public."money_line" ml
          JOIN public."money_account" ma ON ma."id" = ml."account_id"
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE mt."status" = 'POSTED'::"MoneyTransactionStatus"
          GROUP BY ma."type"::text, ml."side"::text, mt."kind"::text
        `;
        const bucket = emptyBucket();
        for (const row of groupedTotals) {
          applyLineToBucket(
            bucket,
            row.account_type,
            row.side,
            BigInt(row.total_piastres),
            row.tx_kind
          );
        }
        totals = bucketToBreakdown(bucket, true);
      }

      const selectableMatterSelect = {
        id: true,
        fileCode: true,
        title: true,
        status: true,
        parties: {
          where: { role: 'CLIENT', party: { archivedAt: null } },
          select: {
            id: true,
            partyId: true,
            isPrimaryContact: true,
            billingEnabled: true,
            party: { select: { name: true } },
          },
          orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        },
      } satisfies Prisma.MatterSelect;

      const matterRows = await tx.matter.findMany({
        where: {
          archivedAt: null,
          status: { not: 'ARCHIVED' },
          parties: { some: { role: 'CLIENT', party: { archivedAt: null } } },
        },
        select: selectableMatterSelect,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: 100,
      });

      if (params.matterId && !matterRows.some((m) => m.id === params.matterId)) {
        const requestedMatter = await tx.matter.findFirst({
          where: {
            id: params.matterId,
            archivedAt: null,
            status: { not: 'ARCHIVED' },
            parties: { some: { role: 'CLIENT', party: { archivedAt: null } } },
          },
          select: selectableMatterSelect,
        });
        if (requestedMatter) {
          matterRows.unshift(requestedMatter);
        }
      }

      const selectableMatters: SelectableFinanceMatterDTO[] = matterRows.map((m) => ({
        matterId: m.id,
        fileCode: m.fileCode,
        title: m.title,
        status: m.status,
        clients: m.parties.map((p) => ({
          clientMatterPartyId: p.id,
          partyId: p.partyId,
          partyName: p.party.name,
          isPrimaryContact: p.isPrimaryContact,
          billingEnabled: p.billingEnabled,
        })),
      }));

      const qRaw = params.q?.trim() ?? '';
      const qDigits = qRaw ? normalizeArabicDigits(qRaw) : '';
      const qNorm = qRaw ? normalizeArabicText(qRaw) : '';

      const qOrConditions: Prisma.FeeAgreementWhereInput[] = [];
      if (qRaw) {
        qOrConditions.push({ description: { contains: qRaw, mode: 'insensitive' } });
        qOrConditions.push({
          charges: { some: { description: { contains: qRaw, mode: 'insensitive' } } },
        });
        if (qDigits && qDigits !== qRaw) {
          qOrConditions.push({ description: { contains: qDigits, mode: 'insensitive' } });
          qOrConditions.push({
            charges: { some: { description: { contains: qDigits, mode: 'insensitive' } } },
          });
        }
        if (qNorm && qNorm !== qRaw && qNorm !== qDigits) {
          qOrConditions.push({ description: { contains: qNorm, mode: 'insensitive' } });
          qOrConditions.push({
            charges: { some: { description: { contains: qNorm, mode: 'insensitive' } } },
          });
        }
        if (qDigits) {
          qOrConditions.push({ matter: { fileCode: { contains: qDigits, mode: 'insensitive' } } });
        }
        if (qNorm) {
          qOrConditions.push({
            matter: { titleNormalized: { contains: qNorm, mode: 'insensitive' } },
          });
          qOrConditions.push({
            clientMatterParty: {
              party: { nameNormalized: { contains: qNorm, mode: 'insensitive' } },
            },
          });
        }
      }

      const agreementWhere: Prisma.FeeAgreementWhereInput = {
        ...(params.matterId ? { matterId: params.matterId } : {}),
        ...(qOrConditions.length > 0 ? { OR: qOrConditions } : {}),
      };

      let totalAgreements: number;
      let effectivePage: number;
      let agreements: FeeAgreementDTO[];
      let openCharges: FeeChargeDTO[];

      if (selectedMatterSummary && !qRaw) {
        totalAgreements = selectedMatterSummary.agreements.length;
        const totalPages = Math.max(1, Math.ceil(totalAgreements / params.limit));
        effectivePage = Math.min(params.page, totalPages);
        const skip = (effectivePage - 1) * params.limit;
        agreements = selectedMatterSummary.agreements.slice(skip, skip + params.limit);
        openCharges = selectedMatterSummary.charges
          .filter((c) => BigInt(c.remainingPiastres) > 0n)
          .sort((a, b) => {
            if (a.dueDate !== b.dueDate) {
              if (!a.dueDate) return 1;
              if (!b.dueDate) return -1;
              return a.dueDate < b.dueDate ? -1 : 1;
            }
            if (a.createdAt !== b.createdAt) {
              return a.createdAt > b.createdAt ? -1 : 1;
            }
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          })
          .slice(0, 200);
      } else {
        const sqlConditions: Prisma.Sql[] = [
          Prisma.sql`fa."status" = 'APPROVED'::"FeeAgreementStatus"`,
        ];
        if (params.matterId) {
          sqlConditions.push(Prisma.sql`fc."matter_id" = ${params.matterId}`);
        } else {
          sqlConditions.push(Prisma.sql`m."archivedAt" IS NULL`);
          sqlConditions.push(Prisma.sql`m."status" <> 'ARCHIVED'::"MatterStatus"`);
        }
        if (qRaw) {
          const likeRaw = `%${escapeSqlLike(qRaw)}%`;
          const sqlOrClauses: Prisma.Sql[] = [
            Prisma.sql`fa."description" ILIKE ${likeRaw} ESCAPE '\\'`,
            Prisma.sql`fc."description" ILIKE ${likeRaw} ESCAPE '\\'`,
          ];
          if (qDigits) {
            const likeDigits = `%${escapeSqlLike(qDigits)}%`;
            if (qDigits !== qRaw) {
              sqlOrClauses.push(Prisma.sql`fa."description" ILIKE ${likeDigits} ESCAPE '\\'`);
              sqlOrClauses.push(Prisma.sql`fc."description" ILIKE ${likeDigits} ESCAPE '\\'`);
            }
            sqlOrClauses.push(Prisma.sql`m."fileCode" ILIKE ${likeDigits} ESCAPE '\\'`);
          }
          if (qNorm) {
            const likeNorm = `%${escapeSqlLike(qNorm)}%`;
            if (qNorm !== qRaw && qNorm !== qDigits) {
              sqlOrClauses.push(Prisma.sql`fa."description" ILIKE ${likeNorm} ESCAPE '\\'`);
              sqlOrClauses.push(Prisma.sql`fc."description" ILIKE ${likeNorm} ESCAPE '\\'`);
            }
            sqlOrClauses.push(Prisma.sql`m."titleNormalized" ILIKE ${likeNorm} ESCAPE '\\'`);
            sqlOrClauses.push(Prisma.sql`p."nameNormalized" ILIKE ${likeNorm} ESCAPE '\\'`);
          }
          sqlConditions.push(Prisma.sql`(${Prisma.join(sqlOrClauses, ' OR ')})`);
        }

        const whereSql = Prisma.join(sqlConditions, ' AND ');

        const count = await tx.feeAgreement.count({ where: agreementWhere });
        const totalPages = Math.max(1, Math.ceil(count / params.limit));
        effectivePage = Math.min(params.page, totalPages);
        const skip = (effectivePage - 1) * params.limit;
        const pagedAgreements = await loadFeeAgreementsDTO(tx, agreementWhere, {
          skip,
          take: params.limit,
          canReadDocuments,
        });
        const openChargeRows = await tx.$queryRaw<
          Array<{
            id: string;
            fee_agreement_id: string;
            matter_id: string;
            client_matter_party_id: string;
            client_party_id: string;
            client_name: string;
            installment_number: number;
            description: string;
            due_date: Date | null;
            amount_piastres: bigint;
            allocated_piastres: string;
            receivable_line_id: string;
            created_at: Date;
          }>
        >`
          SELECT
            fc."id",
            fc."fee_agreement_id",
            fc."matter_id",
            fc."client_matter_party_id",
            mp."partyId" AS client_party_id,
            p."name" AS client_name,
            fc."installment_number",
            fc."description",
            fc."due_date",
            fc."amount_piastres",
            COALESCE(
              SUM(
                CASE
                  WHEN mt."status" = 'POSTED'::"MoneyTransactionStatus"
                    AND (ma."adjustment_transaction_id" IS NULL OR adj."status" = 'POSTED'::"MoneyTransactionStatus")
                  THEN CASE
                    WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
                    ELSE -ma."amount_piastres"
                  END
                  ELSE 0
                END
              ),
              0
            )::text AS allocated_piastres,
            fc."receivable_line_id",
            fc."created_at"
          FROM public."fee_charge" fc
          JOIN public."fee_agreement" fa ON fa."id" = fc."fee_agreement_id"
          JOIN public."matter" m ON m."id" = fc."matter_id"
          JOIN public."matter_party" mp ON mp."id" = fc."client_matter_party_id"
          JOIN public."party" p ON p."id" = mp."partyId"
          LEFT JOIN public."money_allocation" ma ON ma."receivable_line_id" = fc."receivable_line_id"
          LEFT JOIN public."money_line" ml ON ml."id" = ma."settlement_line_id"
          LEFT JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
          WHERE ${whereSql}
          GROUP BY fc."id", mp."partyId", p."name"
          HAVING fc."amount_piastres" > COALESCE(
            SUM(
              CASE
                WHEN mt."status" = 'POSTED'::"MoneyTransactionStatus"
                  AND (ma."adjustment_transaction_id" IS NULL OR adj."status" = 'POSTED'::"MoneyTransactionStatus")
                THEN CASE
                  WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
                  ELSE -ma."amount_piastres"
                END
                ELSE 0
              END
            ),
            0
          )
          ORDER BY fc."due_date" ASC NULLS LAST, fc."created_at" DESC, fc."id" ASC
          LIMIT 200
        `;
        totalAgreements = count;
        agreements = pagedAgreements;
        openCharges = openChargeRows.map((c) => {
          const amount = BigInt(c.amount_piastres);
          const allocated = BigInt(c.allocated_piastres);
          const remaining = amount - allocated;
          return {
            id: c.id,
            feeAgreementId: c.fee_agreement_id,
            matterId: c.matter_id,
            clientMatterPartyId: c.client_matter_party_id,
            clientPartyId: c.client_party_id,
            clientName: c.client_name,
            installmentNumber: c.installment_number,
            description: c.description,
            dueDate: formatUtcDateToIsoDate(c.due_date),
            amountPiastres: amount.toString(),
            allocatedPiastres: allocated.toString(),
            remainingPiastres: remaining.toString(),
            currency: EGP_CURRENCY,
            receivableLineId: c.receivable_line_id,
            createdAt: c.created_at.toISOString(),
          };
        });
      }

      const txOrConditions: Prisma.MoneyTransactionWhereInput[] = [];
      if (qRaw) {
        const pushTxTextTerm = (term: string) => {
          txOrConditions.push({ description: { contains: term, mode: 'insensitive' } });
          txOrConditions.push({ reference: { contains: term, mode: 'insensitive' } });
          txOrConditions.push({
            lines: {
              some: {
                OR: [
                  { feeCharge: { description: { contains: term, mode: 'insensitive' } } },
                  {
                    settlementAllocations: {
                      some: {
                        receivableLine: {
                          feeCharge: { description: { contains: term, mode: 'insensitive' } },
                        },
                      },
                    },
                  },
                ],
              },
            },
          });
        };
        pushTxTextTerm(qRaw);
        if (qDigits && qDigits !== qRaw) {
          pushTxTextTerm(qDigits);
        }
        if (qNorm && qNorm !== qRaw && qNorm !== qDigits) {
          pushTxTextTerm(qNorm);
        }
        if (qDigits) {
          txOrConditions.push({
            receipt: { receiptNumber: { contains: qDigits, mode: 'insensitive' } },
          });
          txOrConditions.push({ matter: { fileCode: { contains: qDigits, mode: 'insensitive' } } });
        }
        if (qNorm) {
          txOrConditions.push({
            matter: { titleNormalized: { contains: qNorm, mode: 'insensitive' } },
          });
          txOrConditions.push({
            payerParty: { nameNormalized: { contains: qNorm, mode: 'insensitive' } },
          });
          txOrConditions.push({
            lines: {
              some: {
                clientMatterParty: {
                  party: { nameNormalized: { contains: qNorm, mode: 'insensitive' } },
                },
              },
            },
          });
        }
      }

      const recentTransactions =
        selectedMatterSummary && !qRaw
          ? selectedMatterSummary.transactions.slice(0, 30)
          : await loadTransactionsDTO(
              tx,
              {
                status: 'POSTED',
                ...(params.matterId ? { matterId: params.matterId } : {}),
                ...(txOrConditions.length > 0 ? { OR: txOrConditions } : {}),
              },
              30,
              { canReadDocuments }
            );

      const expenses =
        selectedMatterSummary && !qRaw
          ? selectedMatterSummary.expenses.slice(0, 50)
          : await loadExpensesDTO(
              tx,
              {
                ...(params.matterId ? { matterId: params.matterId } : {}),
                ...(qRaw ? { description: { contains: qRaw, mode: 'insensitive' } } : {}),
              },
              { take: 50, canReadDocuments }
            );

      const openReimbursableExpenses =
        selectedMatterSummary && !qRaw
          ? selectedMatterSummary.openReimbursableExpenses
          : expenses.filter((e) => e.funding === 'LAWYER' && BigInt(e.remainingPiastres) > 0n);

      return {
        currency: EGP_CURRENCY,
        totals,
        selectableMatters,
        agreements,
        openCharges,
        expenses,
        openReimbursableExpenses,
        recentTransactions,
        selectedMatterSummary,
        page: effectivePage,
        limit: params.limit,
        totalAgreements,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

export async function getReceipt(
  actor: Actor,
  receiptId: string,
  options?: FinanceExecutionOptions
): Promise<ReceiptDTO> {
  assertActorAuthorized(actor, 'READ_FINANCE');
  const validId = assertValidUuid(receiptId, 'الإيصال');
  const prisma = getDb(options);

  const receipt = await prisma.receipt.findUnique({
    where: { id: validId },
  });
  if (!receipt) {
    throw new NotFoundError('إيصال التحصيل المطلوب غير موجود.');
  }

  return mapReceiptToDTO(receipt);
}

export async function reprintReceipt(
  actor: Actor,
  receiptId: string,
  options?: FinanceExecutionOptions
): Promise<ReceiptDTO> {
  return getReceipt(actor, receiptId, options);
}

export async function updatePostedTransaction(
  actor: Actor,
  input?: unknown
): Promise<never> {
  void input;
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  throw new ImmutablePostedRecordError();
}

export async function deletePostedTransaction(
  actor: Actor,
  input?: unknown
): Promise<never> {
  void input;
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  throw new ImmutablePostedRecordError();
}
