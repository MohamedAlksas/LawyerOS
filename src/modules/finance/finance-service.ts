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
import { assertWritesAllowed, assertWritesAllowedInTx } from '@/modules/operations/backup-gate';
import type { Actor, Permission } from '@/modules/identity/types';
import { getCairoYear } from '@/modules/matters/file-code-allocator';
import { allocateReceiptNumber } from './receipt-allocator';
import {
  ADMINISTRATIVE_RECEIPT_NOTICE_AR,
  AlreadyPostedError,
  AlreadyReversedError,
  ConcurrencyConflictError,
  DOCUMENTED_FUTURE_TRANSACTION_KINDS,
  EGP_CURRENCY,
  ExcessAllocationError,
  FinanceValidationError,
  ImmutablePostedRecordError,
  InsufficientAdvanceError,
  MatterArchivedError,
  NotFoundError,
  OpeningBalanceConflictError,
  RefundCapacityExceededError,
  ReversalBlockedError,
  SUPPORTED_FINANCE_TRANSACTION_KINDS,
  ScopeMismatchError,
  UnauthorizedError,
  UnsupportedTransactionKindError,
  UnsupportedTransitionError,
  approveFeeAgreementSchema,
  assertNoPartialReversalFields,
  formatEgpPiastres,
  getClientStatementSchema,
  listExpensesSchema,
  listFinanceOverviewSchema,
  postAdvanceReceiptSchema,
  postAdvanceSpendSchema,
  postAdvanceToFeeSchema,
  postExpenseReimbursementSchema,
  postFeeAdjustmentSchema,
  postFeePaymentSchema,
  postMixedReceiptSchema,
  postOpeningBalanceSchema,
  postRefundSchema,
  postReimbursableExpenseSchema,
  reverseTransactionSchema,
  saveFeeAgreementDraftSchema,
  type AdvanceApplicationDTO,
  type ApproveFeeAgreementInput,
  type ApproveFeeAgreementResult,
  type ClientMatterBalanceDTO,
  type ClientStatementDTO,
  type ClientStatementMatterBreakdownDTO,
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
  type OpeningReceivableLineDTO,
  type PaymentMethod,
  type PostAdvanceReceiptInput,
  type PostAdvanceSpendInput,
  type PostAdvanceToFeeInput,
  type PostExpenseReimbursementInput,
  type PostFeeAdjustmentInput,
  type PostFeePaymentInput,
  type PostMixedReceiptInput,
  type PostNonReceiptTransactionResult,
  type PostOpeningBalanceInput,
  type PostReceiptTransactionResult,
  type PostRefundInput,
  type PostReimbursableExpenseInput,
  type PostTransactionInput,
  type PostTransactionResult,
  type ReceiptDTO,
  type ReceiptHeaderSnapshot,
  type RefundPreviewDTO,
  type ReversalBlockerDTO,
  type ReversalPreviewDTO,
  type ReverseTransactionInput,
  type ReverseTransactionResult,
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

const NORMALIZED_UNSUPPORTED_OFFICE_EXPENSE_CATEGORIES = new Set(
  Array.from(UNSUPPORTED_OFFICE_EXPENSE_CATEGORY_KEYS).map((k) =>
    normalizeArabicText(k).toUpperCase()
  )
);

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
  const normCategory = rawCategory ? normalizeArabicText(rawCategory).toUpperCase() : '';
  if (
    rawCategory &&
    (UNSUPPORTED_OFFICE_EXPENSE_CATEGORY_KEYS.has(rawCategory) ||
      UNSUPPORTED_OFFICE_EXPENSE_CATEGORY_KEYS.has(rawCategory.toUpperCase()) ||
      NORMALIZED_UNSUPPORTED_OFFICE_EXPENSE_CATEGORIES.has(normCategory))
  ) {
    throw new FinanceValidationError(
      'تصنيف مصاريف التشغيل المكتبية (إيجار/إنترنت/مرافق/أدوات مكتبية) مستبعد من الإصدار الأول وفق قرار ADR 0004.',
      { category: 'تصنيف مصاريف المكتب الإدارية غير مدعوم في هذا الإصدار' }
    );
  }
  if (
    obj.reimbursable === false &&
    (rawKind === 'REIMBURSABLE_EXPENSE' || rawFundingMode === 'LAWYER' || rawFundingMode === 'MIXED')
  ) {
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
      await assertWritesAllowedInTx(tx);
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

async function ensureOpeningBridgeAccount(tx: Prisma.TransactionClient): Promise<string> {
  const existing = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "money_account"
    WHERE "type" = 'OPENING_BRIDGE'::"MoneyAccountType"
  `;
  if (existing.length > 0) {
    return existing[0].id;
  }

  const candidateId = crypto.randomUUID();
  await tx.$executeRaw`
    INSERT INTO "money_account" ("id", "type", "matter_id", "client_matter_party_id", "cash_method", "currency", "created_at")
    VALUES (${candidateId}, 'OPENING_BRIDGE'::"MoneyAccountType", NULL, NULL, NULL, 'EGP', NOW())
    ON CONFLICT ("type")
    WHERE "type" = 'OPENING_BRIDGE'
    DO NOTHING
  `;

  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "money_account"
    WHERE "type" = 'OPENING_BRIDGE'::"MoneyAccountType"
  `;

  if (!rows || rows.length === 0) {
    throw new Error('Failed to resolve OPENING_BRIDGE account');
  }
  return rows[0].id;
}

async function loadOpeningReceivableLinesDTO(
  tx: Prisma.TransactionClient | PrismaClient,
  filter: {
    matterId?: string;
    clientMatterPartyIds?: string[];
    onlyActiveMatters?: boolean;
  } = {}
): Promise<OpeningReceivableLineDTO[]> {
  if (filter.clientMatterPartyIds && filter.clientMatterPartyIds.length === 0) {
    return [];
  }

  const rows = await tx.moneyLine.findMany({
    where: {
      side: 'DEBIT',
      account: { type: { in: ['FEE_RECEIVABLE', 'EXPENSE_RECEIVABLE'] } },
      ...(filter.matterId ? { matterId: filter.matterId } : {}),
      ...(filter.clientMatterPartyIds
        ? { clientMatterPartyId: { in: filter.clientMatterPartyIds } }
        : {}),
      ...(filter.onlyActiveMatters
        ? { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }
        : {}),
      transaction: {
        kind: 'OPENING_BALANCE',
        status: 'POSTED',
        NOT: { reversedBy: { is: { status: 'POSTED', kind: 'REVERSAL' } } },
      },
    },
    include: {
      account: { select: { type: true } },
      matter: { select: { id: true, fileCode: true, title: true, status: true, archivedAt: true } },
      clientMatterParty: {
        select: {
          id: true,
          partyId: true,
          party: { select: { name: true } },
        },
      },
      transaction: {
        select: {
          id: true,
          transactionDate: true,
          reference: true,
          description: true,
        },
      },
    },
    orderBy: [{ transaction: { transactionDate: 'asc' } }, { createdAt: 'asc' }, { id: 'asc' }],
  });

  if (rows.length === 0) return [];
  const allocatedMap = await computeNetAllocatedMap(
    tx,
    rows.map((r) => r.id)
  );

  return rows
    .filter((r) => r.matter && r.clientMatterParty)
    .map((r) => {
      const allocated = allocatedMap.get(r.id) ?? 0n;
      const remaining = r.amountPiastres - allocated;
      return {
        lineId: r.id,
        transactionId: r.transaction.id,
        matterId: r.matter!.id,
        matterFileCode: r.matter!.fileCode,
        matterTitle: r.matter!.title,
        matterArchived: r.matter!.archivedAt !== null || r.matter!.status === 'ARCHIVED',
        clientMatterPartyId: r.clientMatterParty!.id,
        clientPartyId: r.clientMatterParty!.partyId,
        clientName: r.clientMatterParty!.party.name,
        accountType: r.account.type as 'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE',
        cutoverDate: formatUtcDateToIsoDate(r.transaction.transactionDate) ?? '',
        sourceReference: r.transaction.reference ?? '',
        description: r.description ?? r.transaction.description,
        amountPiastres: r.amountPiastres.toString(),
        allocatedPiastres: allocated.toString(),
        remainingPiastres: remaining.toString(),
      };
    });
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
        {
          adjustmentTransaction: {
            status: 'POSTED',
            NOT: {
              kind: { in: ['REFUND', 'FEE_ADJUSTMENT'] },
              reversedBy: { is: { status: 'POSTED', kind: 'REVERSAL' } },
            },
          },
        },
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
      approvedTransaction: {
        select: {
          reversedBy: {
            select: { id: true, status: true, kind: true },
          },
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

  return rows.map((ag) => {
    const isApprovedTxReversed =
      ag.approvedTransaction?.reversedBy?.status === 'POSTED' &&
      ag.approvedTransaction?.reversedBy?.kind === 'REVERSAL';
    return {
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
    isReversed: isApprovedTxReversed,
    charges: ag.charges.map((c) => {
      const allocated = allocatedMap.get(c.receivableLineId) ?? 0n;
      const remaining = isApprovedTxReversed ? 0n : c.amountPiastres - allocated;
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
        isReversed: isApprovedTxReversed,
        createdAt: c.createdAt.toISOString(),
      };
    }),
  };
  });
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
      transaction: {
        select: {
          reversedBy: {
            select: { id: true, status: true, kind: true },
          },
        },
      },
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
    const isTxReversed =
      row.transaction?.reversedBy?.status === 'POSTED' &&
      row.transaction?.reversedBy?.kind === 'REVERSAL';
    const allocated = row.funding === 'LAWYER' ? (allocatedMap.get(row.ledgerLineId) ?? 0n) : 0n;
    const remaining = row.funding === 'LAWYER' && !isTxReversed ? row.amountPiastres - allocated : 0n;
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
      isReversed: isTxReversed,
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
      payeeParty: { select: { name: true } },
      receipt: { select: { id: true, receiptNumber: true } },
      reversalOf: {
        select: {
          id: true,
          kind: true,
          description: true,
          receipt: { select: { receiptNumber: true } },
        },
      },
      reversedBy: {
        select: {
          id: true,
          status: true,
          kind: true,
          transactionDate: true,
          reason: true,
        },
      },
      refundOf: {
        select: {
          id: true,
          kind: true,
          receipt: { select: { receiptNumber: true } },
        },
      },
      refunds: {
        where: { status: 'POSTED', kind: 'REFUND' },
        select: {
          id: true,
          totalAmountPiastres: true,
          reversedBy: { select: { status: true, kind: true } },
        },
      },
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
          matter: { select: { status: true, archivedAt: true } },
          settlementAllocations: {
            include: {
              receivableLine: {
                include: {
                  feeCharge: { select: { id: true, description: true } },
                  expense: { select: { id: true, description: true } },
                },
              },
              adjustmentTransaction: {
                select: {
                  kind: true,
                  reversedBy: { select: { status: true, kind: true } },
                },
              },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
          advanceDebitApplications: {
            where: { reversalOfId: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
          advanceSourceApplications: {
            select: {
              amountPiastres: true,
              reversalOfId: true,
            },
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

  const multiLineRefundTargetIds = rows
    .filter(
      (r) =>
        r.kind === 'FEE_PAYMENT' ||
        r.kind === 'EXPENSE_REIMBURSEMENT' ||
        r.kind === 'ADVANCE_RECEIPT' ||
        r.kind === 'MIXED_RECEIPT' ||
        r.kind === 'OPENING_BALANCE' ||
        r.kind === 'FEE_ADJUSTMENT'
    )
    .flatMap((r) =>
      r.lines
        .filter(
          (l) =>
            l.side === 'CREDIT' &&
            (r.kind === 'OPENING_BALANCE' || r.kind === 'FEE_ADJUSTMENT'
              ? l.account.type === 'CLIENT_ADVANCE'
              : r.kind === 'FEE_PAYMENT'
                ? l.account.type === 'FEE_RECEIVABLE'
                : r.kind === 'EXPENSE_REIMBURSEMENT'
                  ? l.account.type === 'EXPENSE_RECEIVABLE'
                  : r.kind === 'ADVANCE_RECEIPT'
                    ? l.account.type === 'CLIENT_ADVANCE'
                    : l.account.type === 'FEE_RECEIVABLE' ||
                      l.account.type === 'EXPENSE_RECEIVABLE' ||
                      l.account.type === 'CLIENT_ADVANCE')
        )
        .map((l) => l.id)
    );

  const lineRefundedMap = new Map<string, bigint>();
  if (multiLineRefundTargetIds.length > 0) {
    const lineRefundRows = await tx.moneyLine.findMany({
      where: {
        originalLineId: { in: multiLineRefundTargetIds },
        side: 'DEBIT',
        transaction: {
          status: 'POSTED',
          kind: 'REFUND',
          NOT: {
            reversedBy: { is: { status: 'POSTED', kind: 'REVERSAL' } },
          },
        },
      },
      select: { originalLineId: true, amountPiastres: true },
    });
    for (const lr of lineRefundRows) {
      if (!lr.originalLineId) continue;
      lineRefundedMap.set(
        lr.originalLineId,
        (lineRefundedMap.get(lr.originalLineId) ?? 0n) + lr.amountPiastres
      );
    }
  }

  return rows.map((row) => {
    const isTxReversed =
      row.reversedBy?.status === 'POSTED' && row.reversedBy?.kind === 'REVERSAL';
    const lines: MoneyLineDTO[] = row.lines.map((l) => {
      const lineArchived =
        l.matter !== null && (l.matter.archivedAt !== null || l.matter.status === 'ARCHIVED');
      let reclassifiableRemainingPiastres: string | undefined;
      if (
        !isTxReversed &&
        row.status === 'POSTED' &&
        (row.kind === 'FEE_PAYMENT' || row.kind === 'MIXED_RECEIPT') &&
        l.account.type === 'FEE_RECEIVABLE' &&
        l.side === 'CREDIT'
      ) {
        if (lineArchived) {
          reclassifiableRemainingPiastres = '0';
        } else {
          const lineRefunded = lineRefundedMap.get(l.id) ?? 0n;
          const lineReclassified = l.settlementAllocations
            .filter(
              (a) =>
                a.action === 'RELEASE' &&
                a.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT' &&
                !(
                  a.adjustmentTransaction.reversedBy?.status === 'POSTED' &&
                  a.adjustmentTransaction.reversedBy?.kind === 'REVERSAL'
                )
            )
            .reduce((acc, a) => acc + a.amountPiastres, 0n);
          const rem = l.amountPiastres - lineRefunded - lineReclassified;
          reclassifiableRemainingPiastres = (rem > 0n ? rem : 0n).toString();
        }
      }
      let lineRefundedPiastres: string | undefined;
      let lineRefundableRemainingPiastres: string | undefined;
      if (
        !isTxReversed &&
        row.status === 'POSTED' &&
        l.side === 'CREDIT' &&
        (row.kind === 'FEE_PAYMENT' ||
          row.kind === 'EXPENSE_REIMBURSEMENT' ||
          row.kind === 'ADVANCE_RECEIPT' ||
          row.kind === 'MIXED_RECEIPT' ||
          row.kind === 'OPENING_BALANCE' ||
          row.kind === 'FEE_ADJUSTMENT')
      ) {
        const isEligibleLine =
          row.kind === 'OPENING_BALANCE' || row.kind === 'FEE_ADJUSTMENT'
            ? l.account.type === 'CLIENT_ADVANCE'
            : l.account.type === 'FEE_RECEIVABLE' ||
              l.account.type === 'EXPENSE_RECEIVABLE' ||
              l.account.type === 'CLIENT_ADVANCE';
        if (isEligibleLine) {
          const lr = lineRefundedMap.get(l.id) ?? 0n;
          lineRefundedPiastres = lr.toString();
          if (lineArchived) {
            lineRefundableRemainingPiastres = '0';
          } else if (l.account.type === 'CLIENT_ADVANCE') {
            const spent = l.advanceSourceApplications.reduce(
              (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
              0n
            );
            const rem = l.amountPiastres - lr - spent;
            lineRefundableRemainingPiastres = (rem > 0n ? rem : 0n).toString();
          } else {
            const reclassified = l.settlementAllocations
              .filter(
                (a) =>
                  a.action === 'RELEASE' &&
                  a.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT' &&
                  !(
                    a.adjustmentTransaction.reversedBy?.status === 'POSTED' &&
                    a.adjustmentTransaction.reversedBy?.kind === 'REVERSAL'
                  )
              )
              .reduce((acc, a) => acc + a.amountPiastres, 0n);
            const rem = l.amountPiastres - lr - reclassified;
            lineRefundableRemainingPiastres = (rem > 0n ? rem : 0n).toString();
          }
        }
      }
      return {
        id: l.id,
        transactionId: l.transactionId,
        accountId: l.accountId,
        accountType: l.account.type,
        side: l.side,
        amountPiastres: l.amountPiastres.toString(),
        currency: EGP_CURRENCY,
        matterId: l.matterId,
        clientMatterPartyId: l.clientMatterPartyId,
        originalLineId: l.originalLineId,
        ...(reclassifiableRemainingPiastres !== undefined ? { reclassifiableRemainingPiastres } : {}),
        ...(lineRefundedPiastres !== undefined ? { refundedPiastres: lineRefundedPiastres } : {}),
        ...(lineRefundableRemainingPiastres !== undefined
          ? { refundableRemainingPiastres: lineRefundableRemainingPiastres }
          : {}),
        description: l.description,
      };
    });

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
          releasesAllocationId: a.releasesAllocationId,
          adjustmentTransactionId: a.adjustmentTransactionId,
          createdAt: a.createdAt.toISOString(),
        };
      })
    );

    const expenses: ExpenseDTO[] = row.expenses.map((e) => {
      const allocated = e.funding === 'LAWYER' ? (expAllocatedMap.get(e.ledgerLineId) ?? 0n) : 0n;
      const remaining = e.funding === 'LAWYER' && !isTxReversed ? e.amountPiastres - allocated : 0n;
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
        isReversed: isTxReversed,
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
        reversalOfId: app.reversalOfId,
        reversalTransactionId: app.reversalTransactionId,
        createdAt: app.createdAt.toISOString(),
      }))
    );

    const activeRefundedTotal = row.refunds
      .filter((rf) => !(rf.reversedBy?.status === 'POSTED' && rf.reversedBy?.kind === 'REVERSAL'))
      .reduce((acc, rf) => acc + rf.totalAmountPiastres, 0n);

    const isRefundableKind =
      row.status === 'POSTED' &&
      !isTxReversed &&
      (row.kind === 'FEE_PAYMENT' ||
        row.kind === 'EXPENSE_REIMBURSEMENT' ||
        row.kind === 'ADVANCE_RECEIPT' ||
        row.kind === 'MIXED_RECEIPT' ||
        row.kind === 'OPENING_BALANCE' ||
        row.kind === 'FEE_ADJUSTMENT');

    const lineMatters = row.lines
      .map((l) => l.matter)
      .filter((m): m is NonNullable<typeof m> => Boolean(m));
    const matterArchived =
      Boolean(row.matter && (row.matter.archivedAt !== null || row.matter.status === 'ARCHIVED')) ||
      (lineMatters.length > 0 &&
        lineMatters.every((m) => m.archivedAt !== null || m.status === 'ARCHIVED'));

    let refundableRemaining = 0n;
    if (isRefundableKind && (!matterArchived || row.kind === 'MIXED_RECEIPT')) {
      if (row.kind === 'ADVANCE_RECEIPT') {
        const spent = row.lines
          .filter((l) => l.account.type === 'CLIENT_ADVANCE' && l.side === 'CREDIT')
          .flatMap((l) => l.advanceSourceApplications)
          .reduce(
            (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
            0n
          );
        const rem = row.totalAmountPiastres - activeRefundedTotal - spent;
        refundableRemaining = rem > 0n ? rem : 0n;
      } else if (row.kind === 'OPENING_BALANCE' || row.kind === 'FEE_ADJUSTMENT') {
        for (const l of row.lines) {
          if (l.account.type !== 'CLIENT_ADVANCE' || l.side !== 'CREDIT') continue;
          const lineRefunded = lineRefundedMap.get(l.id) ?? 0n;
          const spent = l.advanceSourceApplications.reduce(
            (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
            0n
          );
          const rem = l.amountPiastres - lineRefunded - spent;
          if (rem > 0n) refundableRemaining += rem;
        }
      } else if (row.kind === 'MIXED_RECEIPT') {
        for (const l of row.lines) {
          if (l.side !== 'CREDIT') continue;
          const lineArchived =
            l.matter !== null && (l.matter.archivedAt !== null || l.matter.status === 'ARCHIVED');
          if (lineArchived) continue;
          if (l.account.type === 'CLIENT_ADVANCE') {
            const lineRefunded = lineRefundedMap.get(l.id) ?? 0n;
            const spent = l.advanceSourceApplications.reduce(
              (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
              0n
            );
            const rem = l.amountPiastres - lineRefunded - spent;
            if (rem > 0n) refundableRemaining += rem;
          } else if (
            l.account.type === 'FEE_RECEIVABLE' ||
            l.account.type === 'EXPENSE_RECEIVABLE'
          ) {
            const lineRefunded = lineRefundedMap.get(l.id) ?? 0n;
            const reclassified = l.settlementAllocations
              .filter(
                (a) =>
                  a.action === 'RELEASE' &&
                  a.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT' &&
                  !(
                    a.adjustmentTransaction.reversedBy?.status === 'POSTED' &&
                    a.adjustmentTransaction.reversedBy?.kind === 'REVERSAL'
                  )
              )
              .reduce((acc, a) => acc + a.amountPiastres, 0n);
            const rem = l.amountPiastres - lineRefunded - reclassified;
            if (rem > 0n) refundableRemaining += rem;
          }
        }
      } else {
        const reclassifiedTotal = row.lines
          .flatMap((l) => l.settlementAllocations)
          .filter(
            (a) =>
              a.action === 'RELEASE' &&
              a.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT' &&
              !(
                a.adjustmentTransaction.reversedBy?.status === 'POSTED' &&
                a.adjustmentTransaction.reversedBy?.kind === 'REVERSAL'
              )
          )
          .reduce((acc, a) => acc + a.amountPiastres, 0n);
        const rem = row.totalAmountPiastres - activeRefundedTotal - reclassifiedTotal;
        refundableRemaining = rem > 0n ? rem : 0n;
      }
    }

    const adjustmentType: TransactionDTO['adjustmentType'] =
      row.kind === 'FEE_ADJUSTMENT'
        ? row.lines.some((l) => l.account.type === 'CLIENT_ADVANCE')
          ? 'RECLASSIFY_FEE_TO_ADVANCE'
          : 'FEE_REDUCTION'
        : null;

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
      matterArchived,
      payerPartyId: row.payerPartyId,
      payerName: row.payerParty?.name ?? null,
      payeePartyId: row.payeePartyId,
      payeeName: row.payeeParty?.name ?? null,
      postedById: row.postedById,
      postedAt: row.postedAt ? row.postedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      lines,
      allocations,
      expenses,
      advanceApplications,
      receiptId: row.receipt?.id ?? null,
      receiptNumber: row.receipt?.receiptNumber ?? null,
      reversalOfId: row.reversalOfId,
      reversalOfKind: row.reversalOf?.kind ?? null,
      reversalOfDescription: row.reversalOf?.description ?? null,
      reversalOfReceiptNumber: row.reversalOf?.receipt?.receiptNumber ?? null,
      refundOfId: row.refundOfId,
      refundOfKind: row.refundOf?.kind ?? null,
      refundOfReceiptNumber: row.refundOf?.receipt?.receiptNumber ?? null,
      refundedTotalPiastres: activeRefundedTotal.toString(),
      refundableRemainingPiastres: refundableRemaining.toString(),
      adjustmentType,
      isReversed: isTxReversed,
      reversedById: isTxReversed ? row.reversedBy!.id : null,
      reversedByDate: isTxReversed
        ? (formatUtcDateToIsoDate(row.reversedBy!.transactionDate) ?? null)
        : null,
      reversedByReason: isTxReversed ? row.reversedBy!.reason : null,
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
  transaction?: {
    reversedBy?: {
      id: string;
      status: string;
      kind: string;
      transactionDate: Date;
      reason: string | null;
    } | null;
    refunds?: Array<{
      id: string;
      status: string;
      kind: string;
      transactionDate: Date;
      totalAmountPiastres: bigint;
      paymentMethod: PaymentMethod | null;
      reason: string | null;
      reversedBy?: {
        status: string;
        kind: string;
      } | null;
    }>;
  } | null;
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

  const rev =
    row.transaction?.reversedBy?.status === 'POSTED' &&
    row.transaction?.reversedBy?.kind === 'REVERSAL'
      ? row.transaction.reversedBy
      : null;

  const postedRefunds = (row.transaction?.refunds ?? []).filter(
    (rf) => rf.status === 'POSTED' && rf.kind === 'REFUND'
  );
  const activeRefundedTotal = postedRefunds
    .filter((rf) => !(rf.reversedBy?.status === 'POSTED' && rf.reversedBy?.kind === 'REVERSAL'))
    .reduce((acc, rf) => acc + rf.totalAmountPiastres, 0n);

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
    isReversed: rev !== null,
    reversalTransactionId: rev?.id ?? null,
    reversalTransactionDate: rev ? (formatUtcDateToIsoDate(rev.transactionDate) ?? null) : null,
    reversalReason: rev?.reason ?? null,
    refundedTotalPiastres: activeRefundedTotal.toString(),
    refundCount: postedRefunds.length,
    refunds: postedRefunds.map((rf) => ({
      id: rf.id,
      transactionDate: formatUtcDateToIsoDate(rf.transactionDate) ?? '',
      amountPiastres: rf.totalAmountPiastres.toString(),
      paymentMethod: rf.paymentMethod,
      reason: rf.reason,
      isReversed:
        rf.reversedBy?.status === 'POSTED' && rf.reversedBy?.kind === 'REVERSAL',
    })),
  };
}

export interface AccountBucketTotals {
  feeReceivableDebit: bigint;
  feeReceivableCredit: bigint;
  feesCashCollected: bigint;
  feesSettledFromAdvance: bigint;
  expenseReceivableDebit: bigint;
  expenseReceivableCredit: bigint;
  openingExpenseDebit: bigint;
  openingExpenseCredit: bigint;
  expensesSpentFromAdvance: bigint;
  clientAdvanceCredit: bigint;
  clientAdvanceDebit: bigint;
  advancesReceived: bigint;
  openingAdvanceRefunded: bigint;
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
    openingExpenseDebit: 0n,
    openingExpenseCredit: 0n,
    expensesSpentFromAdvance: 0n,
    clientAdvanceCredit: 0n,
    clientAdvanceDebit: 0n,
    advancesReceived: 0n,
    openingAdvanceRefunded: 0n,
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
  txKind?: string,
  originalTxKind?: string,
  reversedRefundOrigKind?: string,
  isReclassification = false
): void {
  if (accountType === 'FEE_RECEIVABLE') {
    if (
      txKind === 'FEE_CHARGE' ||
      txKind === 'OPENING_BALANCE' ||
      (txKind === 'FEE_ADJUSTMENT' && !isReclassification)
    ) {
      if (side === 'DEBIT') bucket.feeReceivableDebit += amount;
      else bucket.feeReceivableDebit -= amount;
    } else if (txKind === 'FEE_ADJUSTMENT' && isReclassification) {
      if (side === 'DEBIT') {
        bucket.feeReceivableCredit -= amount;
        bucket.feesCashCollected -= amount;
      } else {
        bucket.feeReceivableCredit += amount;
        bucket.feesCashCollected += amount;
      }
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
      if (
        txKind === 'REVERSAL' &&
        originalTxKind === 'FEE_ADJUSTMENT' &&
        isReclassification
      ) {
        if (side === 'CREDIT') {
          bucket.feeReceivableCredit += amount;
          bucket.feesCashCollected += amount;
        } else {
          bucket.feeReceivableCredit -= amount;
          bucket.feesCashCollected -= amount;
        }
      } else if (
        txKind === 'REVERSAL' &&
        (originalTxKind === 'FEE_ADJUSTMENT' ||
          originalTxKind === 'FEE_CHARGE' ||
          originalTxKind === 'OPENING_BALANCE')
      ) {
        if (side === 'CREDIT') {
          bucket.feeReceivableDebit -= amount;
        } else {
          bucket.feeReceivableDebit += amount;
        }
      } else if (txKind === 'REVERSAL' && originalTxKind === 'REFUND') {
        if (side === 'CREDIT') {
          bucket.feeReceivableCredit += amount;
          bucket.feesCashCollected += amount;
        } else {
          bucket.feeReceivableDebit += amount;
        }
      } else if (side === 'CREDIT') {
        bucket.feeReceivableDebit -= amount;
      } else {
        bucket.feeReceivableCredit -= amount;
        if (originalTxKind === 'ADVANCE_TO_FEE') {
          bucket.feesSettledFromAdvance -= amount;
        } else {
          bucket.feesCashCollected -= amount;
        }
      }
    } else {
      if (side === 'DEBIT') bucket.feeReceivableDebit += amount;
      else bucket.feeReceivableCredit += amount;
    }
  } else if (accountType === 'EXPENSE_RECEIVABLE') {
    if (txKind === 'REVERSAL') {
      if (originalTxKind === 'REFUND') {
        if (side === 'CREDIT') {
          bucket.expenseReceivableCredit += amount;
        } else {
          bucket.expenseReceivableDebit += amount;
        }
      } else if (side === 'CREDIT') {
        bucket.expenseReceivableDebit -= amount;
        if (originalTxKind === 'OPENING_BALANCE') {
          bucket.openingExpenseDebit -= amount;
        }
      } else {
        bucket.expenseReceivableCredit -= amount;
        if (originalTxKind === 'OPENING_BALANCE') {
          bucket.openingExpenseCredit -= amount;
        }
      }
    } else if (txKind === 'REFUND') {
      if (side === 'DEBIT') bucket.expenseReceivableCredit -= amount;
      else bucket.expenseReceivableDebit -= amount;
    } else if (txKind === 'OPENING_BALANCE') {
      if (side === 'DEBIT') {
        bucket.expenseReceivableDebit += amount;
        bucket.openingExpenseDebit += amount;
      } else {
        bucket.expenseReceivableCredit += amount;
        bucket.openingExpenseCredit += amount;
      }
    } else {
      if (side === 'DEBIT') bucket.expenseReceivableDebit += amount;
      else bucket.expenseReceivableCredit += amount;
    }
  } else if (accountType === 'CLIENT_ADVANCE') {
    if (side === 'CREDIT') {
      bucket.clientAdvanceCredit += amount;
      if (
        txKind === 'ADVANCE_RECEIPT' ||
        txKind === 'MIXED_RECEIPT' ||
        (txKind === 'FEE_ADJUSTMENT' && isReclassification)
      ) {
        bucket.advancesReceived += amount;
      } else if (txKind === 'REVERSAL') {
        if (originalTxKind === 'ADVANCE_TO_FEE') {
          bucket.advancesTransferredToFees -= amount;
        } else if (originalTxKind === 'REFUND') {
          if (reversedRefundOrigKind === 'OPENING_BALANCE') {
            bucket.openingAdvanceRefunded -= amount;
          } else {
            bucket.advancesReceived += amount;
          }
        } else {
          bucket.advancesSpent -= amount;
          bucket.expensesSpentFromAdvance -= amount;
        }
      }
    } else {
      bucket.clientAdvanceDebit += amount;
      if (txKind === 'ADVANCE_TO_FEE') {
        bucket.advancesTransferredToFees += amount;
      } else if (txKind === 'ADVANCE_SPEND' || txKind === 'REIMBURSABLE_EXPENSE') {
        bucket.advancesSpent += amount;
        bucket.expensesSpentFromAdvance += amount;
      } else if (txKind === 'REFUND') {
        if (originalTxKind === 'OPENING_BALANCE') {
          bucket.openingAdvanceRefunded += amount;
        } else {
          bucket.advancesReceived -= amount;
        }
      } else if (txKind === 'REVERSAL') {
        if (
          originalTxKind === 'ADVANCE_RECEIPT' ||
          originalTxKind === 'MIXED_RECEIPT' ||
          (originalTxKind === 'FEE_ADJUSTMENT' && isReclassification)
        ) {
          bucket.advancesReceived -= amount;
        }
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
  const cashExpensesOutflow = bucket.expenseReceivableDebit - bucket.openingExpenseDebit;
  const cashExpensesReimbursed = bucket.expenseReceivableCredit - bucket.openingExpenseCredit;
  const recordedCashNet = useDirectCashClearing
    ? bucket.cashClearingDebit - bucket.cashClearingCredit
    : bucket.feesCashCollected +
      cashExpensesReimbursed +
      bucket.advancesReceived -
      bucket.openingAdvanceRefunded -
      cashExpensesOutflow -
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
        include: { party: { select: { name: true, archivedAt: true } } },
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
                currentVersion: {
                  uploadStatus: 'READY',
                  scanStatus: { in: ['NOT_SCANNED_POLICY', 'CLEAN'] },
                },
                AND: [
                  { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
                  { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
                ],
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
      transaction: {
        select: {
          kind: true,
          lines: {
            select: { account: { select: { type: true } } },
          },
          reversalOf: {
            select: {
              kind: true,
              lines: {
                select: { account: { select: { type: true } } },
              },
              refundOf: { select: { kind: true } },
            },
          },
          refundOf: { select: { kind: true } },
        },
      },
    },
  });

  const matterBucket = emptyBucket();
  const perClientBuckets = new Map<string, AccountBucketTotals>();

  for (const line of postedLines) {
    const origKind = line.transaction.reversalOf?.kind ?? line.transaction.refundOf?.kind;
    const revRefOrigKind = line.transaction.reversalOf?.refundOf?.kind;
    const isReclassification =
      (line.transaction.kind === 'FEE_ADJUSTMENT' &&
        line.transaction.lines.some((l) => l.account.type === 'CLIENT_ADVANCE')) ||
      (line.transaction.kind === 'REVERSAL' &&
        line.transaction.reversalOf?.kind === 'FEE_ADJUSTMENT' &&
        line.transaction.reversalOf.lines.some((l) => l.account.type === 'CLIENT_ADVANCE'));
    applyLineToBucket(
      matterBucket,
      line.account.type,
      line.side,
      line.amountPiastres,
      line.transaction.kind,
      origKind,
      revRefOrigKind,
      isReclassification
    );
    if (line.clientMatterPartyId) {
      const cb = perClientBuckets.get(line.clientMatterPartyId) ?? emptyBucket();
      applyLineToBucket(
        cb,
        line.account.type,
        line.side,
        line.amountPiastres,
        line.transaction.kind,
        origKind,
        revRefOrigKind,
        isReclassification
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
      partyArchived: mp.party.archivedAt !== null,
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
  const openingReceivableLines = await loadOpeningReceivableLinesDTO(tx, { matterId });
  const rawTransactions = await loadTransactionsDTO(
    tx,
    {
      status: 'POSTED',
      OR: [{ matterId }, { lines: { some: { matterId } } }],
    },
    undefined,
    { canReadDocuments }
  );
  const transactions = scopeTransactionsForDTO(rawTransactions, matterId, null);

  const proceedings = matter.proceedings.map((p) => ({
    id: p.id,
    label: formatProceedingLabel(p) ?? p.instance,
  }));

  const linkableDocuments =
    canReadDocuments && 'documents' in matter && Array.isArray(matter.documents)
      ? matter.documents.map((d) => ({ id: d.id, title: d.title }))
      : [];

  const selectableParties = await tx.party.findMany({
    where: { archivedAt: null },
    select: { id: true, name: true },
    orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
    take: 100,
  });

  return {
    matterId: matter.id,
    matterFileCode: matter.fileCode,
    matterTitle: matter.title,
    matterArchived: matter.archivedAt !== null || matter.status === 'ARCHIVED',
    matterStatus: matter.status,
    currency: EGP_CURRENCY,
    ...bucketToBreakdown(matterBucket, false),
    clients,
    agreements,
    charges,
    expenses,
    openReimbursableExpenses,
    openingReceivableLines,
    proceedings,
    linkableDocuments,
    transactions,
    selectableParties,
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
  await assertWritesAllowed(prisma);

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
        SELECT "id", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE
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
        WHERE "trashed_at" IS NULL AND "id" = ${clientLink.partyId}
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
  await assertWritesAllowed(prisma);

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
          agreement_document_id: string | null;
          status: string;
          version: number;
        }>
      >`
        SELECT "id", "matter_id", "client_matter_party_id", "description",
               "total_amount_piastres", "agreement_date", "charging_method"::text,
               "agreement_document_id", "status"::text, "version"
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

      if (ag.agreement_document_id) {
        await assertLinkableDocument(
          tx,
          ag.agreement_document_id,
          { kind: 'MATTER', matterId: ag.matter_id },
          { allowExistingArchived: true }
        );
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

      if (ag.charging_method === 'FIXED' && input.installments && input.installments.length > 1) {
        throw new FinanceValidationError(
          'الاتفاق الثابت لا يقبل تقسيمه إلى أكثر من قسط واحد؛ اختر طريقة الأقساط إذا أردت دفعات متعددة.',
          { installments: 'الاتفاق الثابت يقبل دفعة واحدة فقط' }
        );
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
      const [transaction] = await loadTransactionsDTO(tx, { id: moneyTx.id }, undefined, {
        canReadDocuments,
      });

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
      const [transaction] = await loadTransactionsDTO(
        tx,
        { id: feeAgreement.approvedTransactionId },
        undefined,
        { canReadDocuments }
      );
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
    WHERE "trashed_at" IS NULL AND "id" = ${params.matterId}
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
  if (clientParty.archivedAt !== null) {
    throw new FinanceValidationError('الموكل المحدد مؤرشف ولا يمكن تسجيل معاملة مالية جديدة باسمه.');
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
    payerParty = { id: clientParty.id, name: clientParty.name };
  }

  return { matter, clientLink, clientParty, payerParty };
}

async function lockProceedingAndEvidence(
  tx: Prisma.TransactionClient,
  actor: Actor,
  params: {
    matterId: string;
    proceedingId?: string | null;
    evidenceDocumentId?: string | null;
  }
) {
  if (params.evidenceDocumentId) {
    assertActorAuthorized(actor, 'READ_DOCUMENTS');
  }

  if (params.proceedingId) {
    const procRows = await tx.$queryRaw<
      Array<{ id: string; matterId: string; archivedAt: Date | null }>
    >`
      SELECT "id", "matterId", "archivedAt"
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
    if (proc.archivedAt !== null) {
      throw new MatterArchivedError('الإجراء القضائي المحدد مؤرشف ولا يمكن تسجيل مصاريف عليه.');
    }
  }

  if (params.evidenceDocumentId) {
    await assertLinkableDocument(tx, params.evidenceDocumentId, {
      kind: 'MATTER',
      matterId: params.matterId,
      ...(params.proceedingId ? { proceedingId: params.proceedingId } : {}),
    });
  }
}

async function assertSufficientClientAdvance(
  tx: Prisma.TransactionClient,
  advanceAccountId: string,
  amountNeeded: bigint
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM public."money_account"
    WHERE "id" = ${advanceAccountId}
    FOR NO KEY UPDATE
  `;

  const balRows = await tx.$queryRaw<Array<{ available: string }>>`
    SELECT (
      COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
    )::text AS available
    FROM public."money_line" ml
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."account_id" = ${advanceAccountId}
      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
  `;
  const available = BigInt(balRows[0]?.available ?? '0');
  if (available < amountNeeded) {
    throw new InsufficientAdvanceError(
      `رصيد الدفعة المقدمة المتاح (${formatEgpPiastres(available)}) أقل من المبلغ المطلوب (${formatEgpPiastres(amountNeeded)}).`
    );
  }
}

async function computeClientMatterReceiptBalances(
  tx: Prisma.TransactionClient,
  matterId: string,
  clientMatterPartyId: string
): Promise<{
  feesRemainingAfterPiastres: string;
  expensesRemainingAfterPiastres: string;
  advanceAvailableAfterPiastres: string;
}> {
  const rows = await tx.$queryRaw<Array<{ account_type: string; net_balance: string }>>`
    SELECT ma."type"::text AS account_type,
           (
             COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
             COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
           )::text AS net_balance
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."matter_id" = ${matterId}
      AND ml."client_matter_party_id" = ${clientMatterPartyId}
      AND ma."type" IN (
        'FEE_RECEIVABLE'::"MoneyAccountType",
        'EXPENSE_RECEIVABLE'::"MoneyAccountType",
        'CLIENT_ADVANCE'::"MoneyAccountType"
      )
      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
    GROUP BY ma."type"::text
  `;
  let fees = 0n;
  let expenses = 0n;
  let advance = 0n;
  for (const r of rows) {
    const val = BigInt(r.net_balance);
    if (r.account_type === 'FEE_RECEIVABLE') fees = val;
    else if (r.account_type === 'EXPENSE_RECEIVABLE') expenses = val;
    else if (r.account_type === 'CLIENT_ADVANCE') advance = -val;
  }
  return {
    feesRemainingAfterPiastres: fees.toString(),
    expensesRemainingAfterPiastres: expenses.toString(),
    advanceAvailableAfterPiastres: advance.toString(),
  };
}

async function resolveReplayMatterId(
  tx: Prisma.TransactionClient,
  resultId: string,
  resultPayload: unknown
): Promise<string> {
  const payloadObj =
    resultPayload && typeof resultPayload === 'object'
      ? (resultPayload as Record<string, unknown>)
      : {};
  if (typeof payloadObj.matterId === 'string') {
    return payloadObj.matterId;
  }
  const row = await tx.moneyTransaction.findUnique({
    where: { id: resultId },
    select: { matterId: true },
  });
  if (!row?.matterId) {
    throw new NotFoundError('الحركة المالية غير موجودة.');
  }
  return row.matterId;
}

async function resolveReplayReceiptResult(
  tx: Prisma.TransactionClient,
  resultId: string,
  resultPayload: unknown
): Promise<{ transactionId: string; matterId: string; receipt: ReceiptDTO }> {
  const receipt = await tx.receipt.findUnique({
    where: { transactionId: resultId },
    include: {
      transaction: {
        select: {
          reversedBy: {
            select: {
              id: true,
              status: true,
              kind: true,
              transactionDate: true,
              reason: true,
            },
          },
          refunds: {
            where: { status: 'POSTED', kind: 'REFUND' },
            select: {
              id: true,
              status: true,
              kind: true,
              transactionDate: true,
              totalAmountPiastres: true,
              paymentMethod: true,
              reason: true,
              reversedBy: { select: { status: true, kind: true } },
            },
            orderBy: [{ transactionDate: 'asc' }, { createdAt: 'asc' }],
          },
        },
      },
    },
  });
  if (!receipt) {
    throw new NotFoundError('الإيصال المطلوب غير موجود.');
  }
  const matterId = await resolveReplayMatterId(tx, resultId, resultPayload);
  return { transactionId: resultId, matterId, receipt: mapReceiptToDTO(receipt) };
}

async function consumeClientAdvanceFifo(
  tx: Prisma.TransactionClient,
  params: {
    advanceAccountId: string;
    advanceDebitLineId: string;
    targetLineId: string;
    amountNeeded: bigint;
    actorId: string;
    prechecked?: boolean;
  }
): Promise<void> {
  if (!params.prechecked) {
    await tx.$queryRaw`
      SELECT "id" FROM public."money_account"
      WHERE "id" = ${params.advanceAccountId}
      FOR NO KEY UPDATE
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
  }

  const creditSources = await tx.$queryRaw<
    Array<{ id: string; amount_piastres: bigint; used_piastres: string }>
  >`
    SELECT ml."id",
           ml."amount_piastres",
           (
             COALESCE((
               SELECT SUM(
                 CASE WHEN aa."reversal_of_id" IS NULL THEN aa."amount_piastres" ELSE -aa."amount_piastres" END
               )
               FROM public."advance_application" aa
               WHERE aa."advance_source_credit_line_id" = ml."id"
             ), 0) +
             COALESCE((
               SELECT SUM(dl."amount_piastres")
               FROM public."money_line" dl
               JOIN public."money_transaction" dt ON dt."id" = dl."transaction_id"
               WHERE dl."original_line_id" = ml."id"
                 AND dl."side" = 'DEBIT'::"MoneyLineSide"
                 AND dt."status" = 'POSTED'::"MoneyTransactionStatus"
                 AND dt."kind" IN ('REFUND'::"MoneyTransactionKind", 'REVERSAL'::"MoneyTransactionKind")
                 AND NOT EXISTS (
                   SELECT 1
                   FROM public."money_transaction" drev
                   WHERE drev."reversal_of_id" = dt."id"
                     AND drev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND drev."status" = 'POSTED'::"MoneyTransactionStatus"
                 )
             ), 0)
           )::text AS used_piastres
    FROM public."money_line" ml
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."account_id" = ${params.advanceAccountId}
      AND ml."side" = 'CREDIT'::"MoneyLineSide"
      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
      AND mt."kind" IN (
        'ADVANCE_RECEIPT'::"MoneyTransactionKind",
        'MIXED_RECEIPT'::"MoneyTransactionKind",
        'OPENING_BALANCE'::"MoneyTransactionKind",
        'FEE_ADJUSTMENT'::"MoneyTransactionKind"
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public."money_transaction" rev
        WHERE rev."reversal_of_id" = mt."id"
          AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
          AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
      )
    ORDER BY mt."transaction_date" ASC, ml."created_at" ASC, ml."id" ASC
    FOR NO KEY UPDATE OF ml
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
  rawInput:
    | PostFeePaymentInput
    | PostAdvanceReceiptInput
    | PostExpenseReimbursementInput
    | PostMixedReceiptInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult>;
export async function postTransaction(
  actor: Actor,
  rawInput:
    | PostReimbursableExpenseInput
    | PostAdvanceSpendInput
    | PostAdvanceToFeeInput
    | PostOpeningBalanceInput
    | PostRefundInput
    | PostFeeAdjustmentInput,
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
  if (rawKind === 'FEE_CHARGE') {
    throw new UnsupportedTransactionKindError(
      'نوع الحركة المالية (FEE_CHARGE) يتم إنشاؤه تلقائياً عند اعتماد اتفاق الأتعاب ولا يمكن ترحيله يدوياً عبر نقطة الحركات المالية.'
    );
  }
  if (rawKind === 'REVERSAL') {
    throw new UnsupportedTransactionKindError(
      'عكس السجل المالي (REVERSAL) يتم حصراً عبر مسار عكس المعاملة المخصص (reverseTransaction) ولا يُرحّل عبر نقطة ترحيل الحركات الجديدة.'
    );
  }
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
    case 'MIXED_RECEIPT':
      return postMixedReceiptInternal(actor, rawInput as PostMixedReceiptInput, options);
    case 'OPENING_BALANCE':
      return postOpeningBalanceInternal(actor, rawInput as PostOpeningBalanceInput, options);
    case 'REFUND':
      return postRefundInternal(actor, rawInput as PostRefundInput, options);
    case 'FEE_ADJUSTMENT':
      return postFeeAdjustmentInternal(actor, rawInput as PostFeeAdjustmentInput, options);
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
      .sort((a, b) => {
        const ka = a.feeChargeId ? `c:${a.feeChargeId}` : `o:${a.openingReceivableLineId ?? ''}`;
        const kb = b.feeChargeId ? `c:${b.feeChargeId}` : `o:${b.openingReceivableLineId ?? ''}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      })
      .map((a) =>
        a.feeChargeId
          ? { feeChargeId: a.feeChargeId, amountPiastres: a.amountPiastres }
          : { openingReceivableLineId: a.openingReceivableLineId!, amountPiastres: a.amountPiastres }
      ),
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);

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
      const { matter, clientLink, clientParty, payerParty } =
        await lockMatterAndClientAndParties(tx, {
          matterId: input.matterId,
          clientMatterPartyId: input.clientMatterPartyId,
          payerPartyId: input.payerPartyId,
        });

      const requestedChargeIds = input.allocations
        .map((a) => a.feeChargeId)
        .filter((id): id is string => Boolean(id))
        .sort();
      const requestedOpeningLineIds = input.allocations
        .map((a) => a.openingReceivableLineId)
        .filter((id): id is string => Boolean(id))
        .sort();

      let lockedCharges: Array<{
        id: string;
        fee_agreement_id: string;
        matter_id: string;
        client_matter_party_id: string;
        installment_number: number;
        description: string;
        amount_piastres: bigint;
        receivable_line_id: string;
        agreement_status: string;
        is_reversed: boolean;
      }> = [];

      if (requestedChargeIds.length > 0) {
        // Non-locking pre-check so foreign-matter or unknown charges fail fast before acquiring locks
        const precheckCharges = await tx.$queryRaw<
          Array<{
            id: string;
            matter_id: string;
            client_matter_party_id: string;
            agreement_status: string;
            is_reversed: boolean;
          }>
        >`
          SELECT fc."id", fc."matter_id", fc."client_matter_party_id",
                 fa."status"::text AS agreement_status,
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = fa."approved_transaction_id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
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
          if (pre.is_reversed) {
            throw new UnsupportedTransitionError('لا يمكن التحصيل على اتفاق أتعاب تم عكس قيده.');
          }
        }

        // Lock scoped FeeCharge rows in deterministic ID order to serialize concurrent collections
        lockedCharges = await tx.$queryRaw`
          SELECT fc."id", fc."fee_agreement_id", fc."matter_id", fc."client_matter_party_id",
                 fc."installment_number", fc."description", fc."amount_piastres", fc."receivable_line_id",
                 fa."status"::text AS agreement_status,
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = fa."approved_transaction_id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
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
      }

      let lockedOpeningLines: Array<{
        id: string;
        matter_id: string | null;
        client_matter_party_id: string | null;
        side: string;
        amount_piastres: bigint;
        line_description: string | null;
        account_type: string;
        tx_kind: string;
        tx_status: string;
        tx_description: string;
        is_reversed: boolean;
      }> = [];

      if (requestedOpeningLineIds.length > 0) {
        const precheckOpeningLines = await tx.moneyLine.findMany({
          where: { id: { in: requestedOpeningLineIds } },
          select: { id: true, matterId: true, clientMatterPartyId: true },
        });
        if (precheckOpeningLines.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية للأتعاب غير موجود.');
        }
        for (const ol of precheckOpeningLines) {
          if (
            ol.matterId !== input.matterId ||
            ol.clientMatterPartyId !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
        }
        lockedOpeningLines = await tx.$queryRaw`
          SELECT ml."id", ml."matter_id", ml."client_matter_party_id", ml."side"::text AS side,
                 ml."amount_piastres", ml."description" AS line_description,
                 ma."type"::text AS account_type, mt."kind"::text AS tx_kind,
                 mt."status"::text AS tx_status, mt."description" AS tx_description,
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = mt."id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
          FROM public."money_line" ml
          JOIN public."money_account" ma ON ma."id" = ml."account_id"
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE ml."id" = ANY(${requestedOpeningLineIds}::text[])
          ORDER BY ml."id" ASC
          FOR NO KEY UPDATE OF ml
        `;
        if (lockedOpeningLines.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية للأتعاب غير موجود.');
        }
        for (const ol of lockedOpeningLines) {
          if (
            ol.matter_id !== input.matterId ||
            ol.client_matter_party_id !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
          if (
            ol.tx_kind !== 'OPENING_BALANCE' ||
            ol.tx_status !== 'POSTED' ||
            ol.account_type !== 'FEE_RECEIVABLE' ||
            ol.side !== 'DEBIT' ||
            ol.is_reversed
          ) {
            throw new UnsupportedTransitionError('سطر الرصيد الافتتاحي المحدد غير صالح للتحصيل عليه.');
          }
        }
      }

      const chargeById = new Map(lockedCharges.map((c) => [c.id, c]));
      const openingLineById = new Map(lockedOpeningLines.map((l) => [l.id, l]));
      const receivableLineIds = [
        ...lockedCharges.map((c) => c.receivable_line_id),
        ...lockedOpeningLines.map((l) => l.id),
      ];
      const allocatedMap = await computeNetAllocatedMap(tx, receivableLineIds);

      const snapshotAllocations: ReceiptHeaderSnapshot['allocations'] = [];

      for (const alloc of input.allocations) {
        const requested = BigInt(alloc.amountPiastres);
        if (alloc.feeChargeId) {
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
          if (charge.is_reversed) {
            throw new UnsupportedTransitionError('لا يمكن التحصيل على اتفاق أتعاب تم عكس قيده.');
          }

          const chargeAmount = BigInt(charge.amount_piastres);
          const alreadyAllocated = allocatedMap.get(charge.receivable_line_id) ?? 0n;
          const remaining = chargeAmount - alreadyAllocated;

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
        } else {
          const ol = openingLineById.get(alloc.openingReceivableLineId!)!;
          const lineAmount = BigInt(ol.amount_piastres);
          const alreadyAllocated = allocatedMap.get(ol.id) ?? 0n;
          const remaining = lineAmount - alreadyAllocated;
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب تحصيله (${formatEgpPiastres(requested)}) يتجاوز الرصيد الافتتاحي المستحق (${formatEgpPiastres(remaining)}).`
            );
          }
          snapshotAllocations.push({
            feeChargeId: ol.id,
            installmentNumber: 0,
            description: ol.line_description ?? ol.tx_description,
            amountPiastres: requested.toString(),
            targetKind: 'OPENING_RECEIVABLE',
            openingReceivableLineId: ol.id,
          });
        }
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
            const receivableLineId = alloc.feeChargeId
              ? chargeById.get(alloc.feeChargeId)!.receivable_line_id
              : alloc.openingReceivableLineId!;
            return {
              settlementLineId: creditLineId,
              receivableLineId,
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

      const receiptBalances = await computeClientMatterReceiptBalances(
        tx,
        input.matterId,
        input.clientMatterPartyId
      );

      const officeSettings = await tx.officeSettings.findUnique({
        where: { id: 'singleton' },
      });

      const { year, receiptNumber } = await allocateReceiptNumber(tx, getCairoYear(postedAt));

      const headerSnapshot: ReceiptHeaderSnapshot = {
        kind: 'FEE_PAYMENT',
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
        ...receiptBalances,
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
    async (tx, resultId, resultPayload) =>
      resolveReplayReceiptResult(tx, resultId, resultPayload)
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostReceiptTransactionResult;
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
    const debitLines = input.lines.filter((l) => l.side === 'DEBIT');
    const creditCash = input.lines.filter(
      (l) =>
        l.side === 'CREDIT' &&
        (!l.accountType || l.accountType === 'CASH_CLEARING') &&
        BigInt(l.amountPiastres) === totalAmount
    );
    let debitsValid = false;
    if (isMixed) {
      if (debitLines.length === 2) {
        const expIdx = debitLines.findIndex(
          (l) => l.accountType === 'EXPENSE_RECEIVABLE' && BigInt(l.amountPiastres) === lawyerPart
        );
        const advIdx = debitLines.findIndex(
          (l, i) =>
            i !== expIdx &&
            l.accountType === 'CLIENT_ADVANCE' &&
            BigInt(l.amountPiastres) === advancePart
        );
        const used = new Set<number>();
        let matchedExp = expIdx !== -1;
        if (expIdx !== -1) used.add(expIdx);
        let matchedAdv = advIdx !== -1;
        if (advIdx !== -1) used.add(advIdx);
        if (!matchedExp) {
          const i = debitLines.findIndex(
            (l, idx) => !used.has(idx) && !l.accountType && BigInt(l.amountPiastres) === lawyerPart
          );
          if (i !== -1) {
            used.add(i);
            matchedExp = true;
          }
        }
        if (!matchedAdv) {
          const i = debitLines.findIndex(
            (l, idx) => !used.has(idx) && !l.accountType && BigInt(l.amountPiastres) === advancePart
          );
          if (i !== -1) {
            used.add(i);
            matchedAdv = true;
          }
        }
        debitsValid = matchedExp && matchedAdv;
      }
    } else {
      debitsValid =
        debitLines.length === 1 &&
        (!debitLines[0].accountType || debitLines[0].accountType === 'EXPENSE_RECEIVABLE') &&
        BigInt(debitLines[0].amountPiastres) === lawyerPart;
    }
    const valid = isMixed
      ? input.lines.length === 3 && debitsValid && creditCash.length === 1
      : input.lines.length === 2 && debitsValid && creditCash.length === 1;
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
  await assertWritesAllowed(prisma);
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
      await lockProceedingAndEvidence(tx, actor, {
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
      if (isMixed && clientAdvanceAccountId) {
        await assertSufficientClientAdvance(tx, clientAdvanceAccountId, advancePart);
      }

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
          prechecked: true,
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
    async (tx, resultId, resultPayload) => ({
      transactionId: resultId,
      matterId: await resolveReplayMatterId(tx, resultId, resultPayload),
      receipt: null,
    })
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
  await assertWritesAllowed(prisma);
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
      await lockProceedingAndEvidence(tx, actor, {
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
      await assertSufficientClientAdvance(tx, clientAdvanceAccountId, totalAmount);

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
        prechecked: true,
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
    async (tx, resultId, resultPayload) => ({
      transactionId: resultId,
      matterId: await resolveReplayMatterId(tx, resultId, resultPayload),
      receipt: null,
    })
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
  await assertWritesAllowed(prisma);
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
        FOR NO KEY UPDATE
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

      const receiptBalances = await computeClientMatterReceiptBalances(
        tx,
        input.matterId,
        input.clientMatterPartyId
      );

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
        ...receiptBalances,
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
    async (tx, resultId, resultPayload) =>
      resolveReplayReceiptResult(tx, resultId, resultPayload)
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
      .sort((a, b) => {
        const ka = a.expenseId ? `e:${a.expenseId}` : `o:${a.openingReceivableLineId ?? ''}`;
        const kb = b.expenseId ? `e:${b.expenseId}` : `o:${b.openingReceivableLineId ?? ''}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      })
      .map((a) =>
        a.expenseId
          ? { expenseId: a.expenseId, amountPiastres: a.amountPiastres }
          : { openingReceivableLineId: a.openingReceivableLineId!, amountPiastres: a.amountPiastres }
      ),
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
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

      const requestedExpenseIds = input.allocations
        .map((a) => a.expenseId)
        .filter((id): id is string => Boolean(id))
        .sort();
      const requestedOpeningLineIds = input.allocations
        .map((a) => a.openingReceivableLineId)
        .filter((id): id is string => Boolean(id))
        .sort();

      let lockedExpenses: Array<{
        id: string;
        description: string;
        amount_piastres: bigint;
        ledger_line_id: string;
        is_reversed: boolean;
      }> = [];

      if (requestedExpenseIds.length > 0) {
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

        lockedExpenses = await tx.$queryRaw`
          SELECT e."id", e."description", e."amount_piastres", e."ledger_line_id",
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = e."transaction_id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
          FROM public."expense" e
          WHERE e."id" = ANY(${requestedExpenseIds}::text[])
            AND e."matter_id" = ${input.matterId}
            AND e."client_matter_party_id" = ${input.clientMatterPartyId}
          ORDER BY e."id" ASC
          FOR UPDATE OF e
        `;
        if (lockedExpenses.length !== requestedExpenseIds.length) {
          throw new ConcurrencyConflictError();
        }
      }

      let lockedOpeningLines: Array<{
        id: string;
        matter_id: string | null;
        client_matter_party_id: string | null;
        side: string;
        amount_piastres: bigint;
        line_description: string | null;
        account_type: string;
        tx_kind: string;
        tx_status: string;
        tx_description: string;
        is_reversed: boolean;
      }> = [];

      if (requestedOpeningLineIds.length > 0) {
        const precheckOpeningLines = await tx.moneyLine.findMany({
          where: { id: { in: requestedOpeningLineIds } },
          select: { id: true, matterId: true, clientMatterPartyId: true },
        });
        if (precheckOpeningLines.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية للمصاريف غير موجود.');
        }
        for (const ol of precheckOpeningLines) {
          if (
            ol.matterId !== input.matterId ||
            ol.clientMatterPartyId !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
        }
        lockedOpeningLines = await tx.$queryRaw`
          SELECT ml."id", ml."matter_id", ml."client_matter_party_id", ml."side"::text AS side,
                 ml."amount_piastres", ml."description" AS line_description,
                 ma."type"::text AS account_type, mt."kind"::text AS tx_kind,
                 mt."status"::text AS tx_status, mt."description" AS tx_description,
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = mt."id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
          FROM public."money_line" ml
          JOIN public."money_account" ma ON ma."id" = ml."account_id"
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE ml."id" = ANY(${requestedOpeningLineIds}::text[])
          ORDER BY ml."id" ASC
          FOR NO KEY UPDATE OF ml
        `;
        if (lockedOpeningLines.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية للمصاريف غير موجود.');
        }
        for (const ol of lockedOpeningLines) {
          if (
            ol.matter_id !== input.matterId ||
            ol.client_matter_party_id !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
          if (
            ol.tx_kind !== 'OPENING_BALANCE' ||
            ol.tx_status !== 'POSTED' ||
            ol.account_type !== 'EXPENSE_RECEIVABLE' ||
            ol.side !== 'DEBIT' ||
            ol.is_reversed
          ) {
            throw new UnsupportedTransitionError('سطر الرصيد الافتتاحي المحدد غير صالح لسداد المصروف عليه.');
          }
        }
      }

      const expById = new Map(lockedExpenses.map((e) => [e.id, e]));
      const openingLineById = new Map(lockedOpeningLines.map((l) => [l.id, l]));
      const allocatedMap = await computeNetAllocatedMap(tx, [
        ...lockedExpenses.map((e) => e.ledger_line_id),
        ...lockedOpeningLines.map((l) => l.id),
      ]);
      const expenseAllocationsSnapshot: NonNullable<ReceiptHeaderSnapshot['expenseAllocations']> = [];

      for (const alloc of input.allocations) {
        const requested = BigInt(alloc.amountPiastres);
        if (alloc.expenseId) {
          const exp = expById.get(alloc.expenseId)!;
          if (exp.is_reversed) {
            throw new UnsupportedTransitionError('لا يمكن سداد مصروف تم عكس قيده المالي.');
          }
          const alreadyAllocated = allocatedMap.get(exp.ledger_line_id) ?? 0n;
          const remaining = BigInt(exp.amount_piastres) - alreadyAllocated;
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
        } else {
          const ol = openingLineById.get(alloc.openingReceivableLineId!)!;
          const alreadyAllocated = allocatedMap.get(ol.id) ?? 0n;
          const remaining = BigInt(ol.amount_piastres) - alreadyAllocated;
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب سداده (${formatEgpPiastres(requested)}) يتجاوز الرصيد الافتتاحي المستحق (${formatEgpPiastres(remaining)}).`
            );
          }
          expenseAllocationsSnapshot.push({
            expenseId: ol.id,
            description: ol.line_description ?? ol.tx_description,
            amountPiastres: requested.toString(),
            targetKind: 'OPENING_RECEIVABLE',
            openingReceivableLineId: ol.id,
          });
        }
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
            const receivableLineId = alloc.expenseId
              ? expById.get(alloc.expenseId)!.ledger_line_id
              : alloc.openingReceivableLineId!;
            return {
              settlementLineId: creditLineId,
              receivableLineId,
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

      const receiptBalances = await computeClientMatterReceiptBalances(
        tx,
        input.matterId,
        input.clientMatterPartyId
      );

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
        ...receiptBalances,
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
    async (tx, resultId, resultPayload) =>
      resolveReplayReceiptResult(tx, resultId, resultPayload)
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
      .sort((a, b) => {
        const ka = a.feeChargeId ? `c:${a.feeChargeId}` : `o:${a.openingReceivableLineId ?? ''}`;
        const kb = b.feeChargeId ? `c:${b.feeChargeId}` : `o:${b.openingReceivableLineId ?? ''}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      })
      .map((a) =>
        a.feeChargeId
          ? { feeChargeId: a.feeChargeId, amountPiastres: a.amountPiastres }
          : { openingReceivableLineId: a.openingReceivableLineId!, amountPiastres: a.amountPiastres }
      ),
    lines: normalizeExplicitLinesForIntent(input.lines),
  };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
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

      const requestedChargeIds = input.allocations
        .map((a) => a.feeChargeId)
        .filter((id): id is string => Boolean(id))
        .sort();
      const requestedOpeningLineIds = input.allocations
        .map((a) => a.openingReceivableLineId)
        .filter((id): id is string => Boolean(id))
        .sort();

      let lockedCharges: Array<{
        id: string;
        amount_piastres: bigint;
        receivable_line_id: string;
        agreement_status: string;
        is_reversed: boolean;
      }> = [];

      if (requestedChargeIds.length > 0) {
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

        lockedCharges = await tx.$queryRaw`
          SELECT fc."id", fc."amount_piastres", fc."receivable_line_id",
                 fa."status"::text AS agreement_status,
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = fa."approved_transaction_id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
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
      }

      let lockedOpeningLines: Array<{
        id: string;
        matter_id: string | null;
        client_matter_party_id: string | null;
        side: string;
        amount_piastres: bigint;
        account_type: string;
        tx_kind: string;
        tx_status: string;
        is_reversed: boolean;
      }> = [];

      if (requestedOpeningLineIds.length > 0) {
        const precheckOpeningLines = await tx.moneyLine.findMany({
          where: { id: { in: requestedOpeningLineIds } },
          select: { id: true, matterId: true, clientMatterPartyId: true },
        });
        if (precheckOpeningLines.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية للأتعاب غير موجود.');
        }
        for (const ol of precheckOpeningLines) {
          if (
            ol.matterId !== input.matterId ||
            ol.clientMatterPartyId !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
        }
        lockedOpeningLines = await tx.$queryRaw`
          SELECT ml."id", ml."matter_id", ml."client_matter_party_id", ml."side"::text AS side,
                 ml."amount_piastres", ma."type"::text AS account_type, mt."kind"::text AS tx_kind,
                 mt."status"::text AS tx_status,
                 EXISTS (
                   SELECT 1 FROM public."money_transaction" rev
                   WHERE rev."reversal_of_id" = mt."id"
                     AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                     AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                 ) AS is_reversed
          FROM public."money_line" ml
          JOIN public."money_account" ma ON ma."id" = ml."account_id"
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE ml."id" = ANY(${requestedOpeningLineIds}::text[])
          ORDER BY ml."id" ASC
          FOR NO KEY UPDATE OF ml
        `;
        if (lockedOpeningLines.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية للأتعاب غير موجود.');
        }
        for (const ol of lockedOpeningLines) {
          if (
            ol.matter_id !== input.matterId ||
            ol.client_matter_party_id !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
          if (
            ol.tx_kind !== 'OPENING_BALANCE' ||
            ol.tx_status !== 'POSTED' ||
            ol.account_type !== 'FEE_RECEIVABLE' ||
            ol.side !== 'DEBIT' ||
            ol.is_reversed
          ) {
            throw new UnsupportedTransitionError('سطر الرصيد الافتتاحي المحدد غير صالح للتحويل عليه.');
          }
        }
      }

      const chargeById = new Map(lockedCharges.map((c) => [c.id, c]));
      const openingLineById = new Map(lockedOpeningLines.map((l) => [l.id, l]));
      const allocatedMap = await computeNetAllocatedMap(tx, [
        ...lockedCharges.map((c) => c.receivable_line_id),
        ...lockedOpeningLines.map((l) => l.id),
      ]);
      for (const alloc of input.allocations) {
        const requested = BigInt(alloc.amountPiastres);
        if (alloc.feeChargeId) {
          const charge = chargeById.get(alloc.feeChargeId)!;
          if (charge.agreement_status !== 'APPROVED') {
            throw new UnsupportedTransitionError('لا يمكن التحويل إلى اتفاق أتعاب غير معتمد.');
          }
          if (charge.is_reversed) {
            throw new UnsupportedTransitionError('لا يمكن التحويل إلى اتفاق أتعاب تم عكس قيده.');
          }
          const remaining =
            BigInt(charge.amount_piastres) - (allocatedMap.get(charge.receivable_line_id) ?? 0n);
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب تحويله (${formatEgpPiastres(requested)}) يتجاوز الرصيد المستحق على القسط (${formatEgpPiastres(remaining)}).`
            );
          }
        } else {
          const ol = openingLineById.get(alloc.openingReceivableLineId!)!;
          const remaining = BigInt(ol.amount_piastres) - (allocatedMap.get(ol.id) ?? 0n);
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب تحويله (${formatEgpPiastres(requested)}) يتجاوز الرصيد الافتتاحي المستحق (${formatEgpPiastres(remaining)}).`
            );
          }
        }
      }

      const clientAdvanceAccountId = await ensureMatterClientAccount(
        tx,
        'CLIENT_ADVANCE',
        input.matterId,
        input.clientMatterPartyId
      );
      await assertSufficientClientAdvance(tx, clientAdvanceAccountId, totalAmount);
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
            const receivableLineId = alloc.feeChargeId
              ? chargeById.get(alloc.feeChargeId)!.receivable_line_id
              : alloc.openingReceivableLineId!;
            return {
              settlementLineId: feeCreditLineId,
              receivableLineId,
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
        prechecked: true,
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
    async (tx, resultId, resultPayload) => ({
      transactionId: resultId,
      matterId: await resolveReplayMatterId(tx, resultId, resultPayload),
      receipt: null,
    })
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostNonReceiptTransactionResult;
}

export async function postMixedReceipt(
  actor: Actor,
  rawInput: PostMixedReceiptInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  return postMixedReceiptInternal(actor, rawInput, options);
}

async function postMixedReceiptInternal(
  actor: Actor,
  rawInput: PostMixedReceiptInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  const parsed = postMixedReceiptSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات التوزيع المجمع غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;
  const totalAmount = BigInt(input.totalAmountPiastres);

  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ الحركة المالية غير صالح.');
  }

  const resolvedDescription =
    input.description && input.description.length > 0
      ? input.description
      : 'تحصيل مجمع موزع على بنود وموكلين محددين';

  const intent = {
    kind: input.kind,
    payerPartyId: input.payerPartyId,
    transactionDate: input.transactionDate,
    paymentMethod: input.paymentMethod,
    totalAmountPiastres: input.totalAmountPiastres,
    reference: input.reference ?? null,
    description: resolvedDescription,
    distributions: [...input.distributions]
      .map((d) => ({
        targetKind: d.targetKind,
        matterId: d.matterId,
        clientMatterPartyId: d.clientMatterPartyId,
        amountPiastres: d.amountPiastres,
        feeChargeId: d.feeChargeId ?? null,
        expenseId: d.expenseId ?? null,
        receivableLineId: d.receivableLineId ?? null,
      }))
      .sort((a, b) => {
        const ka = `${a.targetKind}:${a.matterId}:${a.clientMatterPartyId}:${a.feeChargeId ?? a.expenseId ?? a.receivableLineId ?? ''}`;
        const kb = `${b.targetKind}:${b.matterId}:${b.clientMatterPartyId}:${b.feeChargeId ?? b.expenseId ?? b.receivableLineId ?? ''}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
  };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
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
      const distinctMatterIds = Array.from(new Set(input.distributions.map((d) => d.matterId))).sort();
      const lockedMatters = await tx.$queryRaw<
        Array<{ id: string; fileCode: string; title: string; status: string; archivedAt: Date | null }>
      >`
        SELECT "id", "fileCode", "title", "status"::text AS status, "archivedAt"
        FROM public."matter"
        WHERE "id" = ANY(${distinctMatterIds}::text[])
        ORDER BY "id" ASC
        FOR UPDATE
      `;
      if (lockedMatters.length !== distinctMatterIds.length) {
        throw new NotFoundError('أحد ملفات القضايا المحددة في التوزيع غير موجود.');
      }
      const matterById = new Map(lockedMatters.map((m) => [m.id, m]));
      for (const m of lockedMatters) {
        if (m.archivedAt !== null || m.status === 'ARCHIVED') {
          throw new MatterArchivedError(
            `ملف القضية (${m.fileCode}) مؤرشف ولا يمكن تسجيل تحصيل مالي جديد عليه.`
          );
        }
      }

      const distinctCmpIds = Array.from(
        new Set(input.distributions.map((d) => d.clientMatterPartyId))
      ).sort();
      const lockedCmps = await tx.$queryRaw<
        Array<{ id: string; matterId: string; partyId: string; role: string }>
      >`
        SELECT "id", "matterId", "partyId", "role"::text AS role
        FROM public."matter_party"
        WHERE "id" = ANY(${distinctCmpIds}::text[])
        ORDER BY "id" ASC
        FOR UPDATE
      `;
      if (lockedCmps.length !== distinctCmpIds.length) {
        throw new NotFoundError('أحد الموكلين المرتبطين بالملفات غير موجود.');
      }
      const cmpById = new Map(lockedCmps.map((c) => [c.id, c]));
      for (const d of input.distributions) {
        const cmp = cmpById.get(d.clientMatterPartyId);
        if (!cmp || cmp.role !== 'CLIENT' || cmp.matterId !== d.matterId) {
          throw new ScopeMismatchError('الموكل المحدد لا يتبع ملف القضية المحدد بصفة موكل.');
        }
      }

      const distinctPartyIds = Array.from(
        new Set([input.payerPartyId, ...lockedCmps.map((c) => c.partyId)])
      ).sort();
      const lockedParties = await tx.$queryRaw<
        Array<{ id: string; name: string; archivedAt: Date | null }>
      >`
        SELECT "id", "name", "archivedAt"
        FROM public."party"
        WHERE "id" = ANY(${distinctPartyIds}::text[])
        ORDER BY "id" ASC
        FOR SHARE
      `;
      if (lockedParties.length !== distinctPartyIds.length) {
        throw new NotFoundError('الدافع الفعلي أو أحد الموكلين غير موجود.');
      }
      const partyById = new Map(lockedParties.map((p) => [p.id, p]));
      const payerParty = partyById.get(input.payerPartyId)!;
      if (payerParty.archivedAt !== null) {
        throw new FinanceValidationError('الطرف المحدد كدافع فعلي مؤرشف ولا يمكن التسجيل باسمه.');
      }
      for (const cmp of lockedCmps) {
        const cmpParty = partyById.get(cmp.partyId);
        if (cmpParty && cmpParty.archivedAt !== null) {
          throw new FinanceValidationError('أحد الموكلين المحددين في التوزيع مؤرشف ولا يمكن التسجيل باسمه.');
        }
      }

      const requestedChargeIds = Array.from(
        new Set(
          input.distributions
            .filter((d) => d.targetKind === 'FEE_CHARGE')
            .map((d) => d.feeChargeId!)
        )
      ).sort();
      const requestedExpenseIds = Array.from(
        new Set(
          input.distributions
            .filter((d) => d.targetKind === 'EXPENSE')
            .map((d) => d.expenseId!)
        )
      ).sort();
      const requestedOpeningLineIds = Array.from(
        new Set(
          input.distributions
            .filter(
              (d) =>
                d.targetKind === 'OPENING_FEE_LINE' || d.targetKind === 'OPENING_EXPENSE_LINE'
            )
            .map((d) => d.receivableLineId!)
        )
      ).sort();

      if (requestedChargeIds.length > 0) {
        const preCharges = await tx.feeCharge.findMany({
          where: { id: { in: requestedChargeIds } },
          select: { id: true, matterId: true, clientMatterPartyId: true },
        });
        if (preCharges.length !== requestedChargeIds.length) {
          throw new NotFoundError('أحد بنود الأتعاب المحددة في التوزيع غير موجود.');
        }
        const preChargeMap = new Map(preCharges.map((c) => [c.id, c]));
        for (const d of input.distributions) {
          if (d.targetKind !== 'FEE_CHARGE') continue;
          const ch = preChargeMap.get(d.feeChargeId!);
          if (!ch || ch.matterId !== d.matterId || ch.clientMatterPartyId !== d.clientMatterPartyId) {
            throw new ScopeMismatchError('بند الأتعاب المحدد في التوزيع لا يطابق الملف أو الموكل.');
          }
        }
      }
      if (requestedExpenseIds.length > 0) {
        const preExpenses = await tx.expense.findMany({
          where: { id: { in: requestedExpenseIds } },
          select: { id: true, matterId: true, clientMatterPartyId: true },
        });
        if (preExpenses.length !== requestedExpenseIds.length) {
          throw new NotFoundError('أحد بنود المصاريف المحددة في التوزيع غير موجود.');
        }
        const preExpenseMap = new Map(preExpenses.map((e) => [e.id, e]));
        for (const d of input.distributions) {
          if (d.targetKind !== 'EXPENSE') continue;
          const ex = preExpenseMap.get(d.expenseId!);
          if (!ex || ex.matterId !== d.matterId || ex.clientMatterPartyId !== d.clientMatterPartyId) {
            throw new ScopeMismatchError('المصروف المحدد في التوزيع لا يطابق الملف أو الموكل.');
          }
        }
      }
      if (requestedOpeningLineIds.length > 0) {
        const preOpening = await tx.moneyLine.findMany({
          where: { id: { in: requestedOpeningLineIds } },
          select: { id: true, matterId: true, clientMatterPartyId: true },
        });
        if (preOpening.length !== requestedOpeningLineIds.length) {
          throw new NotFoundError('أحد سطور الأرصدة الافتتاحية المحددة غير موجود.');
        }
        const preOpeningMap = new Map(preOpening.map((l) => [l.id, l]));
        for (const d of input.distributions) {
          if (d.targetKind !== 'OPENING_FEE_LINE' && d.targetKind !== 'OPENING_EXPENSE_LINE') continue;
          const ol = preOpeningMap.get(d.receivableLineId!);
          if (!ol || ol.matterId !== d.matterId || ol.clientMatterPartyId !== d.clientMatterPartyId) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي في التوزيع لا يطابق الملف أو الموكل.');
          }
        }
      }

      const lockedCharges =
        requestedChargeIds.length > 0
          ? await tx.$queryRaw<
              Array<{
                id: string;
                matter_id: string;
                client_matter_party_id: string;
                description: string;
                amount_piastres: bigint;
                receivable_line_id: string;
                agreement_status: string;
                is_reversed: boolean;
              }>
            >`
              SELECT fc."id", fc."matter_id", fc."client_matter_party_id",
                     fc."description", fc."amount_piastres", fc."receivable_line_id",
                     fa."status"::text AS agreement_status,
                     EXISTS (
                       SELECT 1 FROM public."money_transaction" rev
                       WHERE rev."reversal_of_id" = fa."approved_transaction_id"
                         AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                         AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                     ) AS is_reversed
              FROM public."fee_charge" fc
              JOIN public."fee_agreement" fa ON fa."id" = fc."fee_agreement_id"
              WHERE fc."id" = ANY(${requestedChargeIds}::text[])
              ORDER BY fc."id" ASC
              FOR UPDATE OF fc
            `
          : [];
      if (lockedCharges.length !== requestedChargeIds.length) {
        throw new NotFoundError('أحد بنود الأتعاب المحددة في التوزيع غير موجود.');
      }
      const chargeById = new Map(lockedCharges.map((c) => [c.id, c]));

      const lockedExpenses =
        requestedExpenseIds.length > 0
          ? await tx.$queryRaw<
              Array<{
                id: string;
                matter_id: string;
                client_matter_party_id: string;
                funding: string;
                description: string;
                amount_piastres: bigint;
                ledger_line_id: string;
                is_reversed: boolean;
              }>
            >`
              SELECT e."id", e."matter_id", e."client_matter_party_id", e."funding"::text AS funding,
                     e."description", e."amount_piastres", e."ledger_line_id",
                     EXISTS (
                       SELECT 1 FROM public."money_transaction" rev
                       WHERE rev."reversal_of_id" = e."transaction_id"
                         AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                         AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                     ) AS is_reversed
              FROM public."expense" e
              WHERE e."id" = ANY(${requestedExpenseIds}::text[])
              ORDER BY e."id" ASC
              FOR UPDATE OF e
            `
          : [];
      if (lockedExpenses.length !== requestedExpenseIds.length) {
        throw new NotFoundError('أحد بنود المصاريف المحددة في التوزيع غير موجود.');
      }
      const expenseById = new Map(lockedExpenses.map((e) => [e.id, e]));

      const lockedOpeningLines =
        requestedOpeningLineIds.length > 0
          ? await tx.$queryRaw<
              Array<{
                id: string;
                matter_id: string | null;
                client_matter_party_id: string | null;
                side: string;
                amount_piastres: bigint;
                line_description: string | null;
                account_type: string;
                tx_kind: string;
                tx_status: string;
                tx_description: string;
                is_reversed: boolean;
              }>
            >`
              SELECT ml."id", ml."matter_id", ml."client_matter_party_id", ml."side"::text AS side,
                     ml."amount_piastres", ml."description" AS line_description,
                     ma."type"::text AS account_type, mt."kind"::text AS tx_kind,
                     mt."status"::text AS tx_status, mt."description" AS tx_description,
                     EXISTS (
                       SELECT 1 FROM public."money_transaction" rev
                       WHERE rev."reversal_of_id" = mt."id"
                         AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                         AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                     ) AS is_reversed
              FROM public."money_line" ml
              JOIN public."money_account" ma ON ma."id" = ml."account_id"
              JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
              WHERE ml."id" = ANY(${requestedOpeningLineIds}::text[])
              ORDER BY ml."id" ASC
              FOR NO KEY UPDATE OF ml
            `
          : [];
      if (lockedOpeningLines.length !== requestedOpeningLineIds.length) {
        throw new NotFoundError('أحد سطور الأرصدة الافتتاحية المحددة غير موجود.');
      }
      const openingLineById = new Map(lockedOpeningLines.map((l) => [l.id, l]));

      const allReceivableLineIds = [
        ...lockedCharges.map((c) => c.receivable_line_id),
        ...lockedExpenses.map((e) => e.ledger_line_id),
        ...lockedOpeningLines.map((l) => l.id),
      ];
      const allocatedMap = await computeNetAllocatedMap(tx, allReceivableLineIds);

      const snapshotDistributions: NonNullable<ReceiptHeaderSnapshot['distributions']> = [];
      const pendingAllocations: Array<{
        groupKey: string;
        receivableLineId: string;
        amountPiastres: bigint;
      }> = [];
      const groupTotals = new Map<
        string,
        {
          matterId: string;
          clientMatterPartyId: string;
          accountType: 'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE' | 'CLIENT_ADVANCE';
          amountPiastres: bigint;
        }
      >();

      for (const dist of input.distributions) {
        const m = matterById.get(dist.matterId)!;
        const cmp = cmpById.get(dist.clientMatterPartyId)!;
        const cp = partyById.get(cmp.partyId)!;
        const requested = BigInt(dist.amountPiastres);
        let accountType: 'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE' | 'CLIENT_ADVANCE';
        let targetDescription: string;
        let receivableLineId: string | null = null;

        if (dist.targetKind === 'FEE_CHARGE') {
          const charge = chargeById.get(dist.feeChargeId!)!;
          if (
            charge.matter_id !== dist.matterId ||
            charge.client_matter_party_id !== dist.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('بند الأتعاب المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
          if (charge.agreement_status !== 'APPROVED' || charge.is_reversed) {
            throw new UnsupportedTransitionError('بند الأتعاب المحدد غير قابل للتحصيل.');
          }
          const remaining =
            BigInt(charge.amount_piastres) - (allocatedMap.get(charge.receivable_line_id) ?? 0n);
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب تحصيله (${formatEgpPiastres(requested)}) يتجاوز الرصيد المستحق على القسط (${formatEgpPiastres(remaining)}).`
            );
          }
          accountType = 'FEE_RECEIVABLE';
          targetDescription = charge.description;
          receivableLineId = charge.receivable_line_id;
        } else if (dist.targetKind === 'EXPENSE') {
          const exp = expenseById.get(dist.expenseId!)!;
          if (
            exp.matter_id !== dist.matterId ||
            exp.client_matter_party_id !== dist.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('بند المصروف المحدد لا يخص هذا الموكل أو ملف هذه القضية.');
          }
          if (exp.funding !== 'LAWYER') {
            throw new FinanceValidationError('لا يمكن تحصيل استرداد لمصروف ممول من الدفعة المقدمة.');
          }
          if (exp.is_reversed) {
            throw new UnsupportedTransitionError('لا يمكن سداد مصروف تم عكس قيده المالي.');
          }
          const remaining =
            BigInt(exp.amount_piastres) - (allocatedMap.get(exp.ledger_line_id) ?? 0n);
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب سداده (${formatEgpPiastres(requested)}) يتجاوز الرصيد المستحق على المصروف (${formatEgpPiastres(remaining)}).`
            );
          }
          accountType = 'EXPENSE_RECEIVABLE';
          targetDescription = exp.description;
          receivableLineId = exp.ledger_line_id;
        } else if (
          dist.targetKind === 'OPENING_FEE_LINE' ||
          dist.targetKind === 'OPENING_EXPENSE_LINE'
        ) {
          const expectedAcct =
            dist.targetKind === 'OPENING_FEE_LINE' ? 'FEE_RECEIVABLE' : 'EXPENSE_RECEIVABLE';
          const ol = openingLineById.get(dist.receivableLineId!)!;
          if (
            ol.matter_id !== dist.matterId ||
            ol.client_matter_party_id !== dist.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي لا يخص هذا الموكل أو ملف هذه القضية.');
          }
          if (
            ol.tx_kind !== 'OPENING_BALANCE' ||
            ol.tx_status !== 'POSTED' ||
            ol.account_type !== expectedAcct ||
            ol.side !== 'DEBIT' ||
            ol.is_reversed
          ) {
            throw new UnsupportedTransitionError('سطر الرصيد الافتتاحي المحدد غير صالح للتحصيل عليه.');
          }
          const remaining = BigInt(ol.amount_piastres) - (allocatedMap.get(ol.id) ?? 0n);
          if (requested > remaining) {
            throw new ExcessAllocationError(
              `المبلغ المطلوب (${formatEgpPiastres(requested)}) يتجاوز الرصيد الافتتاحي المستحق (${formatEgpPiastres(remaining)}).`
            );
          }
          accountType = expectedAcct;
          targetDescription = ol.line_description ?? ol.tx_description;
          receivableLineId = ol.id;
        } else {
          accountType = 'CLIENT_ADVANCE';
          targetDescription = 'دفعة مقدمة لحساب مصاريف الموكل';
        }

        const groupKey = `${dist.matterId}:${dist.clientMatterPartyId}:${accountType}`;
        const existingGroup = groupTotals.get(groupKey);
        if (existingGroup) {
          existingGroup.amountPiastres += requested;
        } else {
          groupTotals.set(groupKey, {
            matterId: dist.matterId,
            clientMatterPartyId: dist.clientMatterPartyId,
            accountType,
            amountPiastres: requested,
          });
        }

        if (receivableLineId) {
          pendingAllocations.push({
            groupKey,
            receivableLineId,
            amountPiastres: requested,
          });
        }

        snapshotDistributions.push({
          targetKind: dist.targetKind,
          matterId: m.id,
          matterFileCode: m.fileCode,
          matterTitle: m.title,
          clientMatterPartyId: cmp.id,
          clientName: cp.name,
          targetDescription,
          amountPiastres: requested.toString(),
        });
      }

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const sortedGroupEntries = Array.from(groupTotals.entries()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      );

      const groupLineIds = new Map<string, string>();
      const groupAccountIds = new Map<string, string>();
      for (const [key, grp] of sortedGroupEntries) {
        const acctId = await ensureMatterClientAccount(
          tx,
          grp.accountType,
          grp.matterId,
          grp.clientMatterPartyId
        );
        groupAccountIds.set(key, acctId);
        groupLineIds.set(key, crypto.randomUUID());
      }

      const txMatterId = distinctMatterIds.length === 1 ? distinctMatterIds[0] : null;
      const summaryMatterId = snapshotDistributions[0]?.matterId ?? distinctMatterIds[0];
      const postedAt = new Date();

      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'MIXED_RECEIPT',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: resolvedDescription,
          matterId: txMatterId,
          payerPartyId: payerParty.id,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const debitLineId = crypto.randomUUID();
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
          ...sortedGroupEntries.map(([key, grp]) => ({
            id: groupLineIds.get(key)!,
            transactionId: moneyTx.id,
            accountId: groupAccountIds.get(key)!,
            side: 'CREDIT' as const,
            amountPiastres: grp.amountPiastres,
            currency: EGP_CURRENCY,
            matterId: grp.matterId,
            clientMatterPartyId: grp.clientMatterPartyId,
            description: resolvedDescription,
          })),
        ],
      });

      if (pendingAllocations.length > 0) {
        await tx.moneyAllocation.createMany({
          data: pendingAllocations
            .map((pa) => ({
              settlementLineId: groupLineIds.get(pa.groupKey)!,
              receivableLineId: pa.receivableLineId,
              amountPiastres: pa.amountPiastres,
              currency: EGP_CURRENCY,
              action: 'APPLY' as const,
              createdById: actor.id,
            }))
            .sort((a, b) =>
              a.receivableLineId < b.receivableLineId
                ? -1
                : a.receivableLineId > b.receivableLineId
                  ? 1
                  : 0
            ),
        });
      }

      const firstDist = snapshotDistributions[0]!;
      const firstMatter = matterById.get(firstDist.matterId)!;
      const receiptBalances = await computeClientMatterReceiptBalances(
        tx,
        firstDist.matterId,
        firstDist.clientMatterPartyId
      );

      const officeSettings = await tx.officeSettings.findUnique({ where: { id: 'singleton' } });
      const { year, receiptNumber } = await allocateReceiptNumber(tx, getCairoYear(postedAt));

      const headerSnapshot: ReceiptHeaderSnapshot = {
        kind: 'MIXED_RECEIPT',
        officeName: officeSettings?.officeName ?? 'مكتب المحاماة',
        lawyerName: officeSettings?.lawyerName ?? null,
        phone: officeSettings?.phone ?? null,
        address: officeSettings?.address ?? null,
        matterId: firstMatter.id,
        matterFileCode: firstMatter.fileCode,
        matterTitle: firstMatter.title,
        clientMatterPartyId: firstDist.clientMatterPartyId,
        clientName: firstDist.clientName,
        payerPartyId: payerParty.id,
        payerName: payerParty.name,
        paymentMethod: input.paymentMethod,
        transactionDate: input.transactionDate,
        reference: input.reference ?? null,
        description: resolvedDescription,
        allocations: [],
        distributions: snapshotDistributions,
        isMultiScope: distinctMatterIds.length > 1 || distinctCmpIds.length > 1,
        ...receiptBalances,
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
          action: 'POST_MIXED_RECEIPT',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'MIXED_RECEIPT',
            payerPartyId: payerParty.id,
            totalAmountPiastres: totalAmount.toString(),
            paymentMethod: input.paymentMethod,
            distributionCount: snapshotDistributions.length,
            receiptId: receipt.id,
            receiptNumber: receipt.receiptNumber,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: {
          transactionId: moneyTx.id,
          matterId: summaryMatterId,
          receipt: mapReceiptToDTO(receipt),
        },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: {
          transactionId: moneyTx.id,
          receiptId: receipt.id,
          receiptNumber: receipt.receiptNumber,
          matterId: summaryMatterId,
        },
      };
    },
    async (tx, resultId, resultPayload) =>
      resolveReplayReceiptResult(tx, resultId, resultPayload)
  );

  return (await finalizePostedTransactionResult(
    prisma,
    actor,
    posted
  )) as PostReceiptTransactionResult;
}

export async function postOpeningBalance(
  actor: Actor,
  rawInput: PostOpeningBalanceInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  return postOpeningBalanceInternal(actor, rawInput, options);
}

async function postOpeningBalanceInternal(
  actor: Actor,
  rawInput: PostOpeningBalanceInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  const parsed = postOpeningBalanceSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError(
      'بيانات الرصيد الافتتاحي غير صالحة.',
      formatZodIssues(parsed.error)
    );
  }
  const input = parsed.data;

  const cutoverDateUtc = parseCalendarDateToUtcDate(input.cutoverDate);
  if (!cutoverDateUtc) {
    throw new FinanceValidationError('تاريخ القطع الافتتاحي غير صالح.');
  }

  const fees = input.openingFeesPiastres ? BigInt(input.openingFeesPiastres) : 0n;
  const expenses = input.openingExpensesPiastres ? BigInt(input.openingExpensesPiastres) : 0n;
  const advance = input.openingAdvancePiastres ? BigInt(input.openingAdvancePiastres) : 0n;
  const totalAmount = fees + expenses + advance;

  const resolvedDescription =
    input.description && input.description.length > 0
      ? input.description
      : `رصيد افتتاحي مراجَع (${input.sourceReference})`;

  const intent = {
    kind: input.kind,
    matterId: input.matterId,
    clientMatterPartyId: input.clientMatterPartyId,
    cutoverDate: input.cutoverDate,
    sourceReference: input.sourceReference,
    description: resolvedDescription,
    ownerReviewConfirmed: input.ownerReviewConfirmed,
    openingFeesPiastres: input.openingFeesPiastres ?? null,
    openingExpensesPiastres: input.openingExpensesPiastres ?? null,
    openingAdvancePiastres: input.openingAdvancePiastres ?? null,
  };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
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

      const requestedAccountTypes: Array<'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE' | 'CLIENT_ADVANCE'> = [];
      if (fees > 0n) requestedAccountTypes.push('FEE_RECEIVABLE');
      if (expenses > 0n) requestedAccountTypes.push('EXPENSE_RECEIVABLE');
      if (advance > 0n) requestedAccountTypes.push('CLIENT_ADVANCE');

      // 1. Reject duplicate active sourceReference for (matterId, clientMatterPartyId)
      const dupSource = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT mt."id"
        FROM public."money_transaction" mt
        WHERE mt."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          AND mt."matter_id" = ${input.matterId}
          AND mt."reference" = ${input.sourceReference}
          AND EXISTS (
            SELECT 1 FROM public."money_line" ml
            WHERE ml."transaction_id" = mt."id"
              AND ml."client_matter_party_id" = ${input.clientMatterPartyId}
          )
          AND NOT EXISTS (
            SELECT 1 FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = mt."id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          )
        LIMIT 1
      `;
      if (dupSource.length > 0) {
        throw new OpeningBalanceConflictError(
          `مرجع الرصيد الافتتاحي (${input.sourceReference}) مسجل مسبقاً لنفس الموكل والملف.`
        );
      }

      // 2. Reject duplicate active OPENING_BALANCE on any requested account type
      const dupAcct = await tx.$queryRaw<Array<{ account_type: string }>>`
        SELECT ma."type"::text AS account_type
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."matter_id" = ${input.matterId}
          AND ml."client_matter_party_id" = ${input.clientMatterPartyId}
          AND ma."type"::text = ANY(${requestedAccountTypes}::text[])
          AND mt."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          AND NOT EXISTS (
            SELECT 1 FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = mt."id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          )
        LIMIT 1
      `;
      if (dupAcct.length > 0) {
        throw new OpeningBalanceConflictError(
          'يوجد رصيد افتتاحي نشط مسجل مسبقاً لهذا البند على نفس الموكل والملف.'
        );
      }

      // 3. Reject historical overlap on any requested account type
      const histOverlap = await tx.$queryRaw<Array<{ account_type: string }>>`
        SELECT ma."type"::text AS account_type
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."matter_id" = ${input.matterId}
          AND ml."client_matter_party_id" = ${input.clientMatterPartyId}
          AND ma."type"::text = ANY(${requestedAccountTypes}::text[])
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          AND mt."kind" NOT IN (
            'OPENING_BALANCE'::"MoneyTransactionKind",
            'REVERSAL'::"MoneyTransactionKind"
          )
          AND NOT EXISTS (
            SELECT 1 FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = mt."id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          )
        LIMIT 1
      `;
      if (histOverlap.length > 0) {
        throw new OpeningBalanceConflictError(
          'لا يمكن تسجيل رصيد افتتاحي لبند توجد عليه حركات مالية تاريخية مسجلة بالفعل.'
        );
      }

      const bridgeAccountId = await ensureOpeningBridgeAccount(tx);
      const postedAt = new Date();
      const moneyTx = await tx.moneyTransaction.create({
        data: {
          kind: 'OPENING_BALANCE',
          status: 'POSTED',
          transactionDate: cutoverDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: totalAmount,
          paymentMethod: null,
          reference: input.sourceReference,
          description: resolvedDescription,
          matterId: input.matterId,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt,
          createdById: actor.id,
        },
      });

      const linesData: Prisma.MoneyLineCreateManyInput[] = [];
      if (fees > 0n) {
        const feeAcctId = await ensureMatterClientAccount(
          tx,
          'FEE_RECEIVABLE',
          input.matterId,
          input.clientMatterPartyId
        );
        linesData.push(
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: feeAcctId,
            side: 'DEBIT',
            amountPiastres: fees,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: `رصيد افتتاحي للأتعاب (${input.sourceReference})`,
          },
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: bridgeAccountId,
            side: 'CREDIT',
            amountPiastres: fees,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: `مقابل رصيد افتتاحي للأتعاب (${input.sourceReference})`,
          }
        );
      }
      if (expenses > 0n) {
        const expAcctId = await ensureMatterClientAccount(
          tx,
          'EXPENSE_RECEIVABLE',
          input.matterId,
          input.clientMatterPartyId
        );
        linesData.push(
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: expAcctId,
            side: 'DEBIT',
            amountPiastres: expenses,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: `رصيد افتتاحي للمصاريف المستردة (${input.sourceReference})`,
          },
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: bridgeAccountId,
            side: 'CREDIT',
            amountPiastres: expenses,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: `مقابل رصيد افتتاحي للمصاريف المستردة (${input.sourceReference})`,
          }
        );
      }
      if (advance > 0n) {
        const advAcctId = await ensureMatterClientAccount(
          tx,
          'CLIENT_ADVANCE',
          input.matterId,
          input.clientMatterPartyId
        );
        linesData.push(
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: bridgeAccountId,
            side: 'DEBIT',
            amountPiastres: advance,
            currency: EGP_CURRENCY,
            matterId: null,
            clientMatterPartyId: null,
            description: `مقابل رصيد افتتاحي للدفعة المقدمة (${input.sourceReference})`,
          },
          {
            id: crypto.randomUUID(),
            transactionId: moneyTx.id,
            accountId: advAcctId,
            side: 'CREDIT',
            amountPiastres: advance,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: `رصيد افتتاحي للدفعة المقدمة (${input.sourceReference})`,
          }
        );
      }

      await tx.moneyLine.createMany({ data: linesData });

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'POST_OPENING_BALANCE',
          entityType: 'MoneyTransaction',
          entityId: moneyTx.id,
          changedFields: {
            kind: 'OPENING_BALANCE',
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            cutoverDate: input.cutoverDate,
            sourceReference: input.sourceReference,
            openingFeesPiastres: fees.toString(),
            openingExpensesPiastres: expenses.toString(),
            openingAdvancePiastres: advance.toString(),
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      return {
        value: {
          transactionId: moneyTx.id,
          matterId: input.matterId,
          receipt: null,
        },
        resultType: 'MoneyTransaction',
        resultId: moneyTx.id,
        resultPayload: {
          transactionId: moneyTx.id,
          matterId: input.matterId,
        },
      };
    },
    async (tx, resultId, resultPayload) => ({
      transactionId: resultId,
      matterId: await resolveReplayMatterId(tx, resultId, resultPayload),
      receipt: null,
    })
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
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new FinanceValidationError('بيانات المصروف المالي غير صالحة.');
  }
  assertNotOfficeOperatingExpense(rawInput);
  const rawKind = (rawInput as Record<string, unknown>).kind;
  if (rawKind !== 'REIMBURSABLE_EXPENSE' && rawKind !== 'ADVANCE_SPEND') {
    throw new UnsupportedTransactionKindError(
      'تسجيل المصروف يدعم فقط مصروف المحامي المسترد أو الصرف من الدفعة المقدمة.'
    );
  }
  return postTransaction(actor, rawInput, options);
}

function coerceWrapperTransactionInput<T extends { kind?: unknown }>(
  rawInput: unknown,
  expectedKind: PostTransactionInput['kind']
): PostTransactionInput {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new FinanceValidationError('بيانات العملية المالية غير صالحة.');
  }
  const obj = rawInput as T;
  if (obj.kind !== undefined && obj.kind !== expectedKind) {
    throw new UnsupportedTransactionKindError(
      `نوع الحركة المالية (${String(obj.kind)}) لا يطابق العملية المطلوبة (${expectedKind}).`
    );
  }
  return { ...(obj as Record<string, unknown>), kind: expectedKind } as PostTransactionInput;
}

export async function reimburseMatterExpense(
  actor: Actor,
  rawInput: PostExpenseReimbursementInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  return postTransaction(
    actor,
    coerceWrapperTransactionInput(rawInput, 'EXPENSE_REIMBURSEMENT'),
    options
  ) as Promise<PostReceiptTransactionResult>;
}

export async function receiveClientAdvance(
  actor: Actor,
  rawInput: PostAdvanceReceiptInput,
  options?: FinanceExecutionOptions
): Promise<PostReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  return postTransaction(
    actor,
    coerceWrapperTransactionInput(rawInput, 'ADVANCE_RECEIPT'),
    options
  ) as Promise<PostReceiptTransactionResult>;
}

export async function transferAdvanceToFee(
  actor: Actor,
  rawInput: PostAdvanceToFeeInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNotOfficeOperatingExpense(rawInput);
  return postTransaction(
    actor,
    coerceWrapperTransactionInput(rawInput, 'ADVANCE_TO_FEE'),
    options
  ) as Promise<PostNonReceiptTransactionResult>;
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

  return prisma.$transaction(
    async (tx) => {
      const total = await tx.expense.count({ where });
      const totalPages = Math.max(1, Math.ceil(total / params.limit));
      const effectivePage = Math.min(params.page, totalPages);
      const skip = (effectivePage - 1) * params.limit;
      const items = await loadExpensesDTO(tx, where, {
        skip,
        take: params.limit,
        canReadDocuments,
      });
      return { items, total, page: effectivePage, limit: params.limit };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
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
          settlementAllocations: { select: { id: true }, take: 1 },
          transaction: {
            select: {
              kind: true,
              lines: {
                select: { account: { select: { type: true } } },
              },
              adjustmentAllocations: { select: { id: true }, take: 1 },
              reversalOf: {
                select: {
                  kind: true,
                  lines: {
                    select: { account: { select: { type: true } } },
                  },
                  refundOf: { select: { kind: true } },
                },
              },
              refundOf: { select: { kind: true } },
              reversedBy: { select: { status: true, kind: true } },
            },
          },
        },
      });

      const bucket = emptyBucket();
      const txIds = new Set<string>();
      const perMatterBuckets = new Map<string, AccountBucketTotals>();
      const perMatterExtras = new Map<
        string,
        {
          clientMatterPartyId: string;
          openingFees: bigint;
          openingExpenses: bigint;
          openingAdvances: bigint;
          refundsTotal: bigint;
          feeReductions: bigint;
        }
      >();
      let openingFees = 0n;
      let openingExpenses = 0n;
      let openingAdvances = 0n;
      let refundsTotal = 0n;
      let feeReductions = 0n;

      for (const l of postedLines) {
        txIds.add(l.transactionId);
        const origKind = l.transaction.reversalOf?.kind ?? l.transaction.refundOf?.kind;
        const revRefOrigKind = l.transaction.reversalOf?.refundOf?.kind;
        const isReclassification =
          (l.transaction.kind === 'FEE_ADJUSTMENT' &&
            l.transaction.lines.some((tl) => tl.account.type === 'CLIENT_ADVANCE')) ||
          (l.transaction.kind === 'REVERSAL' &&
            l.transaction.reversalOf?.kind === 'FEE_ADJUSTMENT' &&
            l.transaction.reversalOf.lines.some((tl) => tl.account.type === 'CLIENT_ADVANCE'));
        applyLineToBucket(
          bucket,
          l.account.type,
          l.side,
          l.amountPiastres,
          l.transaction.kind,
          origKind,
          revRefOrigKind,
          isReclassification
        );

        const isTxReversed =
          l.transaction.reversedBy?.status === 'POSTED' &&
          l.transaction.reversedBy?.kind === 'REVERSAL';

        if (l.matterId) {
          const mb = perMatterBuckets.get(l.matterId) ?? emptyBucket();
          applyLineToBucket(
            mb,
            l.account.type,
            l.side,
            l.amountPiastres,
            l.transaction.kind,
            origKind,
            revRefOrigKind,
            isReclassification
          );
          perMatterBuckets.set(l.matterId, mb);
          if (l.clientMatterPartyId) {
            const existingExtra = perMatterExtras.get(l.matterId);
            if (!existingExtra) {
              perMatterExtras.set(l.matterId, {
                clientMatterPartyId: l.clientMatterPartyId,
                openingFees: 0n,
                openingExpenses: 0n,
                openingAdvances: 0n,
                refundsTotal: 0n,
                feeReductions: 0n,
              });
            } else if (
              existingExtra.clientMatterPartyId &&
              existingExtra.clientMatterPartyId !== l.clientMatterPartyId
            ) {
              existingExtra.clientMatterPartyId = '';
            }
          }
        }

        if (!isTxReversed && l.transaction.kind !== 'REVERSAL') {
          const mExtra = l.matterId ? perMatterExtras.get(l.matterId) : undefined;
          if (l.transaction.kind === 'OPENING_BALANCE') {
            if (l.account.type === 'FEE_RECEIVABLE' && l.side === 'DEBIT') {
              openingFees += l.amountPiastres;
              if (mExtra) mExtra.openingFees += l.amountPiastres;
            } else if (l.account.type === 'EXPENSE_RECEIVABLE' && l.side === 'DEBIT') {
              openingExpenses += l.amountPiastres;
              if (mExtra) mExtra.openingExpenses += l.amountPiastres;
            } else if (l.account.type === 'CLIENT_ADVANCE' && l.side === 'CREDIT') {
              openingAdvances += l.amountPiastres;
              if (mExtra) mExtra.openingAdvances += l.amountPiastres;
            }
          } else if (
            l.transaction.kind === 'REFUND' &&
            l.account.type !== 'CASH_CLEARING' &&
            l.side === 'DEBIT'
          ) {
            refundsTotal += l.amountPiastres;
            if (mExtra) mExtra.refundsTotal += l.amountPiastres;
          } else if (
            l.transaction.kind === 'FEE_ADJUSTMENT' &&
            !isReclassification &&
            l.account.type === 'FEE_RECEIVABLE' &&
            l.side === 'CREDIT'
          ) {
            feeReductions += l.amountPiastres;
            if (mExtra) mExtra.feeReductions += l.amountPiastres;
          }
        }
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
          feeAgreement: {
            select: {
              approvedTransaction: {
                select: {
                  reversedBy: {
                    select: { id: true, status: true, kind: true },
                  },
                },
              },
            },
          },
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
        const isApprovedTxReversed =
          c.feeAgreement.approvedTransaction?.reversedBy?.status === 'POSTED' &&
          c.feeAgreement.approvedTransaction?.reversedBy?.kind === 'REVERSAL';
        const allocated = allocatedMap.get(c.receivableLineId) ?? 0n;
        const remaining = isApprovedTxReversed ? 0n : c.amountPiastres - allocated;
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
          isReversed: isApprovedTxReversed,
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

      const rawTransactions =
        txIds.size > 0
          ? await loadTransactionsDTO(
              tx,
              { id: { in: Array.from(txIds) }, status: 'POSTED' },
              undefined,
              { canReadDocuments }
            )
          : [];

      const cmpScopeSet = matchingMatterPartyIds !== null ? new Set(matchingMatterPartyIds) : null;
      const transactions = scopeTransactionsForDTO(rawTransactions, matterId, cmpScopeSet);

      const feesDue = bucket.feeReceivableDebit - bucket.feeReceivableCredit;
      const chargesRemainingSum = charges.reduce((s, c) => s + BigInt(c.remainingPiastres), 0n);
      const expensesDue = bucket.expenseReceivableDebit - bucket.expenseReceivableCredit;
      const expensesRemainingSum = expenses
        .filter((e) => e.funding === 'LAWYER')
        .reduce((s, e) => s + BigInt(e.remainingPiastres), 0n);

      const chargeReceivableIds = new Set(charges.map((c) => c.receivableLineId));
      const expenseReceivableIds = new Set(
        expenses.filter((e) => e.funding === 'LAWYER').map((e) => e.ledgerLineId)
      );
      const unbackedDebitLineIds: string[] = [];
      for (const l of postedLines) {
        const isReversed =
          l.transaction.reversedBy?.status === 'POSTED' && l.transaction.reversedBy?.kind === 'REVERSAL';
        if (isReversed) continue;
        if (
          l.account.type === 'FEE_RECEIVABLE' &&
          l.side === 'DEBIT' &&
          (l.transaction.kind === 'OPENING_BALANCE' || l.transaction.kind === 'FEE_ADJUSTMENT') &&
          !chargeReceivableIds.has(l.id)
        ) {
          unbackedDebitLineIds.push(l.id);
        } else if (
          l.account.type === 'EXPENSE_RECEIVABLE' &&
          l.side === 'DEBIT' &&
          l.transaction.kind === 'OPENING_BALANCE' &&
          !expenseReceivableIds.has(l.id)
        ) {
          unbackedDebitLineIds.push(l.id);
        }
      }
      const unbackedAllocMap = await computeNetAllocatedMap(tx, unbackedDebitLineIds);
      let unbackedFeeNet = 0n;
      let unbackedExpenseNet = 0n;
      for (const l of postedLines) {
        const isReversed =
          l.transaction.reversedBy?.status === 'POSTED' && l.transaction.reversedBy?.kind === 'REVERSAL';
        if (isReversed) continue;
        if (
          l.account.type === 'FEE_RECEIVABLE' &&
          (l.transaction.kind === 'OPENING_BALANCE' || l.transaction.kind === 'FEE_ADJUSTMENT') &&
          !chargeReceivableIds.has(l.id) &&
          !(
            l.transaction.kind === 'FEE_ADJUSTMENT' &&
            (l.settlementAllocations.length > 0 || l.transaction.adjustmentAllocations.length > 0)
          )
        ) {
          if (l.side === 'DEBIT') {
            unbackedFeeNet += l.amountPiastres - (unbackedAllocMap.get(l.id) ?? 0n);
          } else {
            unbackedFeeNet -= l.amountPiastres;
          }
        } else if (
          l.account.type === 'EXPENSE_RECEIVABLE' &&
          l.transaction.kind === 'OPENING_BALANCE' &&
          !expenseReceivableIds.has(l.id)
        ) {
          if (l.side === 'DEBIT') {
            unbackedExpenseNet += l.amountPiastres - (unbackedAllocMap.get(l.id) ?? 0n);
          } else {
            unbackedExpenseNet -= l.amountPiastres;
          }
        }
      }

      const openingReceivableLines = await loadOpeningReceivableLinesDTO(tx, {
        ...(matterId ? { matterId } : {}),
        ...(matchingMatterPartyIds !== null ? { clientMatterPartyIds: matchingMatterPartyIds } : {}),
      });

      const matterIdsList = Array.from(perMatterBuckets.keys());
      const matterInfoRows =
        matterIdsList.length > 0
          ? await tx.matter.findMany({
              where: { id: { in: matterIdsList } },
              select: { id: true, fileCode: true, title: true, status: true, archivedAt: true },
              orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            })
          : [];
      const matters: ClientStatementMatterBreakdownDTO[] = matterInfoRows.map((m) => {
        const mb = perMatterBuckets.get(m.id) ?? emptyBucket();
        const extra = perMatterExtras.get(m.id);
        return {
          matterId: m.id,
          matterFileCode: m.fileCode,
          matterTitle: m.title,
          matterStatus: m.status,
          matterArchived: m.archivedAt !== null || m.status === 'ARCHIVED',
          clientMatterPartyId: extra?.clientMatterPartyId ?? '',
          ...bucketToBreakdown(mb, false),
          openingFeesPiastres: (extra?.openingFees ?? 0n).toString(),
          openingExpensesPiastres: (extra?.openingExpenses ?? 0n).toString(),
          openingAdvancesPiastres: (extra?.openingAdvances ?? 0n).toString(),
          refundsTotalPiastres: (extra?.refundsTotal ?? 0n).toString(),
          feeReductionsPiastres: (extra?.feeReductions ?? 0n).toString(),
        };
      });

      const archivedMatters = matters.filter((m) => m.matterArchived);
      const archivedFeesDue = archivedMatters.reduce((s, m) => s + BigInt(m.feesDuePiastres), 0n);
      const archivedExpensesDue = archivedMatters.reduce(
        (s, m) => s + BigInt(m.expensesDuePiastres),
        0n
      );
      const archivedAdvanceAvailable = archivedMatters.reduce(
        (s, m) => s + BigInt(m.advanceAvailablePiastres),
        0n
      );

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
        openingFeesPiastres: openingFees.toString(),
        openingExpensesPiastres: openingExpenses.toString(),
        openingAdvancesPiastres: openingAdvances.toString(),
        refundsTotalPiastres: refundsTotal.toString(),
        feeReductionsPiastres: feeReductions.toString(),
        archivedFeesDuePiastres: archivedFeesDue.toString(),
        archivedExpensesDuePiastres: archivedExpensesDue.toString(),
        archivedAdvanceAvailablePiastres: archivedAdvanceAvailable.toString(),
        matters,
        openingReceivableLines,
        charges,
        expenses,
        transactions,
        reconciled:
          chargesRemainingSum + unbackedFeeNet === feesDue &&
          expensesRemainingSum + unbackedExpenseNet === expensesDue,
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
      let partyClientMatterPartyIds: string[] | undefined;
      if (params.partyId) {
        const existingParty = await tx.party.findUnique({
          where: { id: params.partyId },
          select: { id: true },
        });
        if (!existingParty) {
          throw new NotFoundError('الموكل المطلوب غير موجود.');
        }
        if (params.matterId) {
          const existingMatter = await tx.matter.findUnique({
            where: { id: params.matterId },
            select: { id: true },
          });
          if (!existingMatter) {
            throw new NotFoundError('ملف القضية المطلوب غير موجود.');
          }
          const clientLink = await tx.matterParty.findUnique({
            where: {
              matterId_partyId_role: {
                matterId: params.matterId,
                partyId: params.partyId,
                role: 'CLIENT',
              },
            },
            select: { id: true },
          });
          if (!clientLink) {
            throw new ScopeMismatchError('هذا الطرف غير مسجل كموكل في ملف القضية المحدد.');
          }
        }
        const partyLinks = await tx.matterParty.findMany({
          where: {
            partyId: params.partyId,
            role: 'CLIENT',
            ...(params.matterId ? { matterId: params.matterId } : {}),
          },
          select: { id: true },
        });
        partyClientMatterPartyIds = partyLinks.map((l) => l.id);
      }

      const selectedMatterSummary =
        params.matterId && !params.partyId
          ? await computeMatterFinanceSummaryInternal(tx, params.matterId, canReadDocuments)
          : null;

      let selectedMatterArchived = Boolean(
        selectedMatterSummary &&
          (selectedMatterSummary.matterArchived || selectedMatterSummary.matterStatus === 'ARCHIVED')
      );
      if (params.matterId && !selectedMatterSummary) {
        const mRow = await tx.matter.findUnique({
          where: { id: params.matterId },
          select: { archivedAt: true, status: true },
        });
        selectedMatterArchived = Boolean(mRow && (mRow.archivedAt !== null || mRow.status === 'ARCHIVED'));
      }

      let totals: FinanceOverviewDTO['totals'];
      if (selectedMatterSummary && partyClientMatterPartyIds === undefined) {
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
        const totalConditions: Prisma.Sql[] = [
          Prisma.sql`mt."status" = 'POSTED'::"MoneyTransactionStatus"`,
        ];
        if (params.matterId) {
          totalConditions.push(
            Prisma.sql`COALESCE(ml."matter_id", mt."matter_id") = ${params.matterId}`
          );
        }
        if (partyClientMatterPartyIds !== undefined) {
          if (partyClientMatterPartyIds.length === 0) {
            totalConditions.push(Prisma.sql`FALSE`);
          } else {
            totalConditions.push(
              Prisma.sql`ml."client_matter_party_id" = ANY(${partyClientMatterPartyIds}::text[])`
            );
          }
        }
        if (!params.matterId && params.includeArchived === false) {
          totalConditions.push(
            Prisma.sql`(m."id" IS NULL OR (m."archivedAt" IS NULL AND m."status" <> 'ARCHIVED'::"MatterStatus"))`
          );
        }
        const groupedTotals = await tx.$queryRaw<
          Array<{
            account_type: MoneyAccountType;
            side: 'DEBIT' | 'CREDIT';
            tx_kind: string;
            orig_kind: string | null;
            rev_ref_kind: string | null;
            is_reclassification: boolean;
            total_piastres: string;
          }>
        >`
          SELECT ma."type"::text AS account_type,
                 ml."side"::text AS side,
                 mt."kind"::text AS tx_kind,
                 COALESCE(orig_rev."kind", orig_ref."kind")::text AS orig_kind,
                 orig_rev_ref."kind"::text AS rev_ref_kind,
                 EXISTS (
                   SELECT 1
                   FROM public."money_line" ml2
                   JOIN public."money_account" ma2 ON ma2."id" = ml2."account_id"
                   WHERE ml2."transaction_id" = COALESCE(orig_rev."id", mt."id")
                     AND ma2."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
                 ) AS is_reclassification,
                 COALESCE(SUM(ml."amount_piastres"), 0)::text AS total_piastres
          FROM public."money_line" ml
          JOIN public."money_account" ma ON ma."id" = ml."account_id"
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          LEFT JOIN public."matter" m ON m."id" = COALESCE(ml."matter_id", mt."matter_id")
          LEFT JOIN public."money_transaction" orig_rev ON orig_rev."id" = mt."reversal_of_id"
          LEFT JOIN public."money_transaction" orig_rev_ref ON orig_rev_ref."id" = orig_rev."refund_of_id"
          LEFT JOIN public."money_transaction" orig_ref ON orig_ref."id" = mt."refund_of_id"
          WHERE ${Prisma.join(totalConditions, ' AND ')}
          GROUP BY ma."type"::text, ml."side"::text, mt."kind"::text, COALESCE(orig_rev."kind", orig_ref."kind")::text, orig_rev_ref."kind"::text,
                   EXISTS (
                     SELECT 1
                     FROM public."money_line" ml2
                     JOIN public."money_account" ma2 ON ma2."id" = ml2."account_id"
                     WHERE ml2."transaction_id" = COALESCE(orig_rev."id", mt."id")
                       AND ma2."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
                   )
        `;
        const bucket = emptyBucket();
        for (const row of groupedTotals) {
          applyLineToBucket(
            bucket,
            row.account_type,
            row.side,
            BigInt(row.total_piastres),
            row.tx_kind,
            row.orig_kind ?? undefined,
            row.rev_ref_kind ?? undefined,
            Boolean(row.is_reclassification)
          );
        }
        totals = bucketToBreakdown(
          bucket,
          !params.matterId && partyClientMatterPartyIds === undefined && params.includeArchived !== false
        );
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

      const selectableParties = await tx.party.findMany({
        where: { archivedAt: null },
        select: { id: true, name: true },
        orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
        take: 100,
      });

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
        ...(partyClientMatterPartyIds !== undefined
          ? { clientMatterPartyId: { in: partyClientMatterPartyIds } }
          : {}),
        ...(!params.matterId && params.includeArchived === false
          ? { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }
          : {}),
        ...(qOrConditions.length > 0 ? { OR: qOrConditions } : {}),
      };

      let totalAgreements: number;
      let effectivePage: number;
      let agreements: FeeAgreementDTO[];
      let openCharges: FeeChargeDTO[];

      if (selectedMatterSummary && partyClientMatterPartyIds === undefined && !qRaw) {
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
          Prisma.sql`NOT EXISTS (
            SELECT 1 FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = fa."approved_transaction_id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          )`,
        ];
        if (params.matterId) {
          sqlConditions.push(Prisma.sql`fc."matter_id" = ${params.matterId}`);
        } else {
          sqlConditions.push(Prisma.sql`m."archivedAt" IS NULL`);
          sqlConditions.push(Prisma.sql`m."status" <> 'ARCHIVED'::"MatterStatus"`);
        }
        if (partyClientMatterPartyIds !== undefined) {
          if (partyClientMatterPartyIds.length === 0) {
            sqlConditions.push(Prisma.sql`FALSE`);
          } else {
            sqlConditions.push(
              Prisma.sql`fc."client_matter_party_id" = ANY(${partyClientMatterPartyIds}::text[])`
            );
          }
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
                    AND NOT (
                      ma."action" = 'RELEASE'::"MoneyAllocationAction"
                      AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                      AND EXISTS (
                        SELECT 1
                        FROM public."money_transaction" rev
                        WHERE rev."reversal_of_id" = adj."id"
                          AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                          AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      )
                    )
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
                  AND NOT (
                    ma."action" = 'RELEASE'::"MoneyAllocationAction"
                    AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                    AND EXISTS (
                      SELECT 1
                      FROM public."money_transaction" rev
                      WHERE rev."reversal_of_id" = adj."id"
                        AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                        AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                    )
                  )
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
            expenses: {
              some: { description: { contains: term, mode: 'insensitive' } },
            },
          });
          txOrConditions.push({
            lines: {
              some: {
                OR: [
                  { feeCharge: { description: { contains: term, mode: 'insensitive' } } },
                  { expense: { description: { contains: term, mode: 'insensitive' } } },
                  {
                    settlementAllocations: {
                      some: {
                        receivableLine: {
                          OR: [
                            { feeCharge: { description: { contains: term, mode: 'insensitive' } } },
                            { expense: { description: { contains: term, mode: 'insensitive' } } },
                          ],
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
          txOrConditions.push({
            lines: { some: { matter: { fileCode: { contains: qDigits, mode: 'insensitive' } } } },
          });
        }
        if (qNorm) {
          txOrConditions.push({
            matter: { titleNormalized: { contains: qNorm, mode: 'insensitive' } },
          });
          txOrConditions.push({
            lines: { some: { matter: { titleNormalized: { contains: qNorm, mode: 'insensitive' } } } },
          });
          txOrConditions.push({
            payerParty: { nameNormalized: { contains: qNorm, mode: 'insensitive' } },
          });
          txOrConditions.push({
            payeeParty: { nameNormalized: { contains: qNorm, mode: 'insensitive' } },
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

      const rawRecentTransactions =
        selectedMatterSummary && !qRaw && partyClientMatterPartyIds === undefined
          ? selectedMatterSummary.transactions.slice(0, 30)
          : await loadTransactionsDTO(
              tx,
              {
                status: 'POSTED',
                AND: [
                  ...(params.matterId && partyClientMatterPartyIds !== undefined
                    ? [
                        {
                          lines: {
                            some: {
                              matterId: params.matterId,
                              clientMatterPartyId: { in: partyClientMatterPartyIds },
                            },
                          },
                        },
                      ]
                    : [
                        ...(params.matterId
                          ? [
                              {
                                OR: [
                                  { matterId: params.matterId },
                                  { lines: { some: { matterId: params.matterId } } },
                                ],
                              },
                            ]
                          : []),
                        ...(partyClientMatterPartyIds !== undefined
                          ? [
                              {
                                lines: {
                                  some: {
                                    clientMatterPartyId: { in: partyClientMatterPartyIds },
                                  },
                                },
                              },
                            ]
                          : []),
                      ]),
                  ...(!params.matterId && params.includeArchived === false
                    ? [
                        {
                          OR: [
                            {
                              matter: {
                                archivedAt: null,
                                status: { not: 'ARCHIVED' as const },
                              },
                            },
                            {
                              matterId: null,
                              lines: {
                                some: {
                                  matter: {
                                    archivedAt: null,
                                    status: { not: 'ARCHIVED' as const },
                                  },
                                },
                              },
                            },
                          ],
                        },
                      ]
                    : []),
                  ...(txOrConditions.length > 0 ? [{ OR: txOrConditions }] : []),
                ],
              },
              30,
              { canReadDocuments }
            );
      const excludeArchivedLines = !params.matterId && params.includeArchived === false;
      let archivedMatterIds: Set<string> | null = null;
      if (excludeArchivedLines && rawRecentTransactions.length > 0) {
        const lineMatterIds = Array.from(
          new Set(
            rawRecentTransactions
              .flatMap((t) => t.lines.map((l) => l.matterId))
              .filter((id): id is string => Boolean(id))
          )
        );
        if (lineMatterIds.length > 0) {
          const archivedRows = await tx.matter.findMany({
            where: {
              id: { in: lineMatterIds },
              OR: [{ archivedAt: { not: null } }, { status: 'ARCHIVED' }],
            },
            select: { id: true },
          });
          if (archivedRows.length > 0) {
            archivedMatterIds = new Set(archivedRows.map((m) => m.id));
          }
        }
      }
      const recentTransactions =
        partyClientMatterPartyIds !== undefined ||
        Boolean(params.matterId && qRaw) ||
        (archivedMatterIds !== null && archivedMatterIds.size > 0)
          ? scopeTransactionsForDTO(
              rawRecentTransactions,
              params.matterId ?? null,
              partyClientMatterPartyIds !== undefined ? new Set(partyClientMatterPartyIds) : null,
              archivedMatterIds
            )
          : rawRecentTransactions;

      const expenseOrConditions: Prisma.ExpenseWhereInput[] = [];
      if (qRaw) {
        expenseOrConditions.push({ description: { contains: qRaw, mode: 'insensitive' } });
        if (qDigits && qDigits !== qRaw) {
          expenseOrConditions.push({ description: { contains: qDigits, mode: 'insensitive' } });
        }
        if (qNorm && qNorm !== qRaw && qNorm !== qDigits) {
          expenseOrConditions.push({ description: { contains: qNorm, mode: 'insensitive' } });
        }
        if (qDigits) {
          expenseOrConditions.push({ matter: { fileCode: { contains: qDigits, mode: 'insensitive' } } });
        }
        if (qNorm) {
          expenseOrConditions.push({
            matter: { titleNormalized: { contains: qNorm, mode: 'insensitive' } },
          });
          expenseOrConditions.push({
            clientMatterParty: {
              party: { nameNormalized: { contains: qNorm, mode: 'insensitive' } },
            },
          });
        }
      }

      const expenses =
        selectedMatterSummary && !qRaw && partyClientMatterPartyIds === undefined
          ? selectedMatterSummary.expenses.slice(0, 50)
          : await loadExpensesDTO(
              tx,
              {
                ...(params.matterId ? { matterId: params.matterId } : {}),
                ...(partyClientMatterPartyIds !== undefined
                  ? { clientMatterPartyId: { in: partyClientMatterPartyIds } }
                  : {}),
                ...(!params.matterId && params.includeArchived === false
                  ? { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }
                  : {}),
                ...(expenseOrConditions.length > 0 ? { OR: expenseOrConditions } : {}),
              },
              { take: 50, canReadDocuments }
            );

      let openReimbursableExpenses: ExpenseDTO[];
      if (selectedMatterSummary && !qRaw && partyClientMatterPartyIds === undefined) {
        openReimbursableExpenses = selectedMatterSummary.openReimbursableExpenses.slice(0, 200);
      } else {
        const expSqlConds: Prisma.Sql[] = [
          Prisma.sql`e."funding" = 'LAWYER'::"ExpenseFunding"`,
          Prisma.sql`NOT EXISTS (
            SELECT 1 FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = e."transaction_id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          )`,
        ];
        if (params.matterId) {
          expSqlConds.push(Prisma.sql`e."matter_id" = ${params.matterId}`);
        } else {
          expSqlConds.push(Prisma.sql`m."archivedAt" IS NULL`);
          expSqlConds.push(Prisma.sql`m."status" <> 'ARCHIVED'::"MatterStatus"`);
        }
        if (partyClientMatterPartyIds !== undefined) {
          if (partyClientMatterPartyIds.length === 0) {
            expSqlConds.push(Prisma.sql`FALSE`);
          } else {
            expSqlConds.push(
              Prisma.sql`e."client_matter_party_id" = ANY(${partyClientMatterPartyIds}::text[])`
            );
          }
        }
        if (qRaw) {
          const likeRaw = `%${escapeSqlLike(qRaw)}%`;
          const expOrSql: Prisma.Sql[] = [
            Prisma.sql`e."description" ILIKE ${likeRaw} ESCAPE '\\'`,
          ];
          if (qDigits) {
            const likeDigits = `%${escapeSqlLike(qDigits)}%`;
            if (qDigits !== qRaw) {
              expOrSql.push(Prisma.sql`e."description" ILIKE ${likeDigits} ESCAPE '\\'`);
            }
            expOrSql.push(Prisma.sql`m."fileCode" ILIKE ${likeDigits} ESCAPE '\\'`);
          }
          if (qNorm) {
            const likeNorm = `%${escapeSqlLike(qNorm)}%`;
            if (qNorm !== qRaw && qNorm !== qDigits) {
              expOrSql.push(Prisma.sql`e."description" ILIKE ${likeNorm} ESCAPE '\\'`);
            }
            expOrSql.push(Prisma.sql`m."titleNormalized" ILIKE ${likeNorm} ESCAPE '\\'`);
            expOrSql.push(Prisma.sql`p."nameNormalized" ILIKE ${likeNorm} ESCAPE '\\'`);
          }
          expSqlConds.push(Prisma.sql`(${Prisma.join(expOrSql, ' OR ')})`);
        }
        const openExpRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT e."id"
          FROM public."expense" e
          JOIN public."matter" m ON m."id" = e."matter_id"
          JOIN public."matter_party" mp ON mp."id" = e."client_matter_party_id"
          JOIN public."party" p ON p."id" = mp."partyId"
          LEFT JOIN public."money_allocation" ma ON ma."receivable_line_id" = e."ledger_line_id"
          LEFT JOIN public."money_line" ml ON ml."id" = ma."settlement_line_id"
          LEFT JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
          WHERE ${Prisma.join(expSqlConds, ' AND ')}
          GROUP BY e."id"
          HAVING e."amount_piastres" > COALESCE(
            SUM(
              CASE
                WHEN mt."status" = 'POSTED'::"MoneyTransactionStatus"
                  AND (ma."adjustment_transaction_id" IS NULL OR adj."status" = 'POSTED'::"MoneyTransactionStatus")
                  AND NOT (
                    ma."action" = 'RELEASE'::"MoneyAllocationAction"
                    AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                    AND EXISTS (
                      SELECT 1
                      FROM public."money_transaction" rev
                      WHERE rev."reversal_of_id" = adj."id"
                        AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                        AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                    )
                  )
                THEN CASE
                  WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
                  ELSE -ma."amount_piastres"
                END
                ELSE 0
              END
            ),
            0
          )
          ORDER BY e."expense_date" DESC, e."created_at" DESC, e."id" ASC
          LIMIT 200
        `;
        const openIds = openExpRows.map((r) => r.id);
        openReimbursableExpenses =
          openIds.length > 0
            ? await loadExpensesDTO(tx, { id: { in: openIds } }, { canReadDocuments })
            : [];
      }

      const rawOpeningLines =
        selectedMatterSummary && partyClientMatterPartyIds === undefined && !qRaw
          ? selectedMatterSummary.openingReceivableLines.filter((l) => BigInt(l.remainingPiastres) > 0n)
          : (
              await loadOpeningReceivableLinesDTO(tx, {
                ...(params.matterId ? { matterId: params.matterId } : {}),
                ...(partyClientMatterPartyIds !== undefined
                  ? { clientMatterPartyIds: partyClientMatterPartyIds }
                  : {}),
                onlyActiveMatters: !params.matterId,
              })
            ).filter((l) => BigInt(l.remainingPiastres) > 0n);

      const openingReceivableLines = qRaw
        ? rawOpeningLines.filter((ol) => {
            const qLower = qRaw.toLowerCase();
            const qDigitsLower = qDigits.toLowerCase();
            const qNormLower = qNorm.toLowerCase();
            const haystacks = [
              ol.description,
              ol.sourceReference,
              ol.matterFileCode,
              ol.matterTitle,
              ol.clientName,
              normalizeArabicText(ol.matterTitle),
              normalizeArabicText(ol.clientName),
            ].map((s) => s.toLowerCase());
            return haystacks.some(
              (h) =>
                h.includes(qLower) ||
                (qDigitsLower && h.includes(qDigitsLower)) ||
                (qNormLower && h.includes(qNormLower))
            );
          })
        : rawOpeningLines;

      return {
        currency: EGP_CURRENCY,
        totals,
        selectableMatters,
        selectableParties,
        agreements,
        openCharges,
        expenses,
        openReimbursableExpenses,
        openingReceivableLines,
        recentTransactions,
        selectedMatterSummary,
        selectedMatterArchived,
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
    include: {
      transaction: {
        select: {
          reversedBy: {
            select: {
              id: true,
              status: true,
              kind: true,
              transactionDate: true,
              reason: true,
            },
          },
          refunds: {
            where: { status: 'POSTED', kind: 'REFUND' },
            select: {
              id: true,
              status: true,
              kind: true,
              transactionDate: true,
              totalAmountPiastres: true,
              paymentMethod: true,
              reason: true,
              reversedBy: { select: { status: true, kind: true } },
            },
            orderBy: [{ transactionDate: 'asc' }, { createdAt: 'asc' }],
          },
        },
      },
    },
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

interface ReversalCandidateLoaded {
  id: string;
  kind: TransactionDTO['kind'];
  status: TransactionDTO['status'];
  transactionDate: Date;
  totalAmountPiastres: bigint;
  paymentMethod: PaymentMethod | null;
  reference: string | null;
  description: string;
  matterId: string | null;
  payerPartyId: string | null;
  payeePartyId: string | null;
  matter: {
    id: string;
    fileCode: string;
    title: string;
    status: string;
    archivedAt: Date | null;
  } | null;
  receipt: { id: string; receiptNumber: string } | null;
  refundOf: { kind: TransactionDTO['kind'] } | null;
  reversedBy: { id: string; status: TransactionDTO['status']; kind: TransactionDTO['kind'] } | null;
  refunds: Array<{
    id: string;
    status: TransactionDTO['status'];
    reversedBy: { id: string; status: TransactionDTO['status']; kind: TransactionDTO['kind'] } | null;
  }>;
  lines: Array<{
    id: string;
    accountId: string;
    side: 'DEBIT' | 'CREDIT';
    amountPiastres: bigint;
    matterId: string | null;
    matter: {
      id: string;
      fileCode: string;
      status: string;
      archivedAt: Date | null;
    } | null;
    clientMatterPartyId: string | null;
    description: string | null;
    account: { type: MoneyAccountType };
    receivableAllocations: Array<{
      id: string;
      action: 'APPLY' | 'RELEASE';
      amountPiastres: bigint;
      adjustmentTransaction: {
        kind: TransactionDTO['kind'];
        reversedBy: { status: TransactionDTO['status']; kind: TransactionDTO['kind'] } | null;
      } | null;
    }>;
    settlementAllocations: Array<{
      id: string;
      action: 'APPLY' | 'RELEASE';
      amountPiastres: bigint;
      receivableLineId: string;
      settlementLineId: string;
      releasesAllocationId: string | null;
      adjustmentTransaction: {
        kind: TransactionDTO['kind'];
        reversedBy: { status: TransactionDTO['status']; kind: TransactionDTO['kind'] } | null;
      } | null;
    }>;
    advanceSourceApplications: Array<{
      id: string;
      amountPiastres: bigint;
      reversalOfId: string | null;
    }>;
    advanceDebitApplications: Array<{
      id: string;
      advanceSourceCreditLineId: string;
      advanceDebitLineId: string;
      targetLineId: string;
      amountPiastres: bigint;
      reversalOfId: string | null;
      reversedBy: { id: string } | null;
    }>;
  }>;
}

async function loadReversalCandidate(
  tx: Prisma.TransactionClient,
  transactionId: string
): Promise<ReversalCandidateLoaded | null> {
  return tx.moneyTransaction.findUnique({
    where: { id: transactionId },
    select: {
      id: true,
      kind: true,
      status: true,
      transactionDate: true,
      totalAmountPiastres: true,
      paymentMethod: true,
      reference: true,
      description: true,
      matterId: true,
      payerPartyId: true,
      payeePartyId: true,
      matter: {
        select: { id: true, fileCode: true, title: true, status: true, archivedAt: true },
      },
      receipt: { select: { id: true, receiptNumber: true } },
      refundOf: { select: { kind: true } },
      reversedBy: { select: { id: true, status: true, kind: true } },
      refunds: {
        select: {
          id: true,
          status: true,
          reversedBy: { select: { id: true, status: true, kind: true } },
        },
      },
      lines: {
        select: {
          id: true,
          accountId: true,
          side: true,
          amountPiastres: true,
          matterId: true,
          matter: {
            select: { id: true, fileCode: true, status: true, archivedAt: true },
          },
          clientMatterPartyId: true,
          description: true,
          account: { select: { type: true } },
          receivableAllocations: {
            select: {
              id: true,
              action: true,
              amountPiastres: true,
              adjustmentTransaction: {
                select: {
                  kind: true,
                  reversedBy: { select: { status: true, kind: true } },
                },
              },
            },
          },
          settlementAllocations: {
            select: {
              id: true,
              action: true,
              amountPiastres: true,
              receivableLineId: true,
              settlementLineId: true,
              releasesAllocationId: true,
              adjustmentTransaction: {
                select: {
                  kind: true,
                  reversedBy: { select: { status: true, kind: true } },
                },
              },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
          advanceSourceApplications: {
            select: {
              id: true,
              amountPiastres: true,
              reversalOfId: true,
            },
          },
          advanceDebitApplications: {
            select: {
              id: true,
              advanceSourceCreditLineId: true,
              advanceDebitLineId: true,
              targetLineId: true,
              amountPiastres: true,
              reversalOfId: true,
              reversedBy: { select: { id: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });
}

function scopeTransactionsForDTO(
  rawTransactions: TransactionDTO[],
  matterId: string | null,
  cmpScopeSet: Set<string> | null,
  excludedMatterIds: Set<string> | null = null
): TransactionDTO[] {
  return rawTransactions.map((t) => {
    const hasExternalLines = t.lines.some((l) => {
      if (l.accountType === 'CASH_CLEARING' || l.accountType === 'OPENING_BRIDGE') return false;
      if (matterId && l.matterId !== matterId) return true;
      if (excludedMatterIds && l.matterId && excludedMatterIds.has(l.matterId)) return true;
      if (cmpScopeSet && (!l.clientMatterPartyId || !cmpScopeSet.has(l.clientMatterPartyId))) {
        return true;
      }
      return false;
    });
    if (!hasExternalLines) {
      return t;
    }
    const scopedLines = t.lines.filter((l) => {
      if (l.accountType === 'CASH_CLEARING' || l.accountType === 'OPENING_BRIDGE') return false;
      if (matterId && l.matterId !== matterId) return false;
      if (excludedMatterIds && l.matterId && excludedMatterIds.has(l.matterId)) return false;
      if (cmpScopeSet && (!l.clientMatterPartyId || !cmpScopeSet.has(l.clientMatterPartyId))) {
        return false;
      }
      return true;
    });
    const scopedLineIds = new Set(scopedLines.map((l) => l.id));
    const scopedAllocations = t.allocations.filter((a) => scopedLineIds.has(a.settlementLineId));
    let debitSum = 0n;
    let creditSum = 0n;
    for (const sl of scopedLines) {
      const amt = BigInt(sl.amountPiastres);
      if (sl.side === 'DEBIT') debitSum += amt;
      else creditSum += amt;
    }
    const scopedAmount = creditSum > debitSum ? creditSum : debitSum;
    let scopedRefundedTotal = 0n;
    let scopedRefundableRemaining = 0n;
    let hasLineRefundStats = false;
    for (const sl of scopedLines) {
      if (sl.refundedPiastres !== undefined) {
        hasLineRefundStats = true;
        scopedRefundedTotal += BigInt(sl.refundedPiastres);
      }
      if (sl.refundableRemainingPiastres !== undefined) {
        hasLineRefundStats = true;
        scopedRefundableRemaining += BigInt(sl.refundableRemainingPiastres);
      }
    }
    return {
      ...t,
      lines: scopedLines,
      allocations: scopedAllocations,
      scopedAmountPiastres: scopedAmount.toString(),
      ...(hasLineRefundStats
        ? {
            refundedTotalPiastres: scopedRefundedTotal.toString(),
            refundableRemainingPiastres: scopedRefundableRemaining.toString(),
          }
        : {}),
    };
  });
}

async function evaluateReversalRestoreOverflowBlocker(
  tx: Prisma.TransactionClient,
  orig: ReversalCandidateLoaded
): Promise<ReversalBlockerDTO | null> {
  const isReclassAdj =
    orig.kind === 'FEE_ADJUSTMENT' &&
    orig.lines.some((l) => l.account.type === 'CLIENT_ADVANCE');
  if (orig.kind !== 'REFUND' && !isReclassAdj) {
    return null;
  }

  const releaseRows = await tx.moneyAllocation.findMany({
    where: {
      adjustmentTransactionId: orig.id,
      action: 'RELEASE',
    },
    select: {
      receivableLineId: true,
      settlementLineId: true,
      amountPiastres: true,
    },
  });
  if (releaseRows.length === 0) {
    return null;
  }

  const restoredByReceivable = new Map<string, bigint>();
  const restoredBySettlement = new Map<string, bigint>();
  for (const r of releaseRows) {
    restoredByReceivable.set(
      r.receivableLineId,
      (restoredByReceivable.get(r.receivableLineId) ?? 0n) + r.amountPiastres
    );
    restoredBySettlement.set(
      r.settlementLineId,
      (restoredBySettlement.get(r.settlementLineId) ?? 0n) + r.amountPiastres
    );
  }

  const recvIds = Array.from(restoredByReceivable.keys());
  const recvLines = await tx.moneyLine.findMany({
    where: { id: { in: recvIds } },
    select: {
      id: true,
      amountPiastres: true,
      transaction: {
        select: {
          reversedBy: { select: { status: true, kind: true } },
        },
      },
    },
  });
  const recvAllocatedMap = await computeNetAllocatedMap(tx, recvIds);
  for (const rl of recvLines) {
    if (
      rl.transaction.reversedBy?.status === 'POSTED' &&
      rl.transaction.reversedBy?.kind === 'REVERSAL'
    ) {
      return {
        code: 'RESTORED_ALLOCATION_EXCEEDS_BOUNDS',
        message:
          'لا يمكن عكس هذه المعاملة لأن البند المستحق المرتبط بالتخصيص المفرج عنه تم عكسه مسبقاً.',
      };
    }
    const currentNet = recvAllocatedMap.get(rl.id) ?? 0n;
    const restored = restoredByReceivable.get(rl.id) ?? 0n;
    if (currentNet + restored > rl.amountPiastres) {
      return {
        code: 'RESTORED_ALLOCATION_EXCEEDS_BOUNDS',
        message:
          'لا يمكن عكس هذه المعاملة لأن استعادة التخصيص المفرج عنه ستتجاوز الرصيد المتاح في البند المستحق بعد تسويات أو تعديلات لاحقة.',
      };
    }
  }

  const settleIds = Array.from(restoredBySettlement.keys());
  const settleLines = await tx.moneyLine.findMany({
    where: { id: { in: settleIds } },
    select: {
      id: true,
      amountPiastres: true,
      transaction: {
        select: {
          reversedBy: { select: { status: true, kind: true } },
        },
      },
    },
  });
      const settleAllocs = await tx.moneyAllocation.findMany({
        where: { settlementLineId: { in: settleIds } },
        include: {
          adjustmentTransaction: {
            select: {
              kind: true,
              status: true,
              reversedBy: { select: { status: true, kind: true } },
            },
          },
        },
      });
      const settleRefundRows = await tx.moneyLine.findMany({
        where: {
          originalLineId: { in: settleIds },
          side: 'DEBIT',
          transaction: {
            id: { not: orig.id },
            status: 'POSTED',
            kind: 'REFUND',
            NOT: { reversedBy: { is: { status: 'POSTED', kind: 'REVERSAL' } } },
          },
        },
        select: { originalLineId: true, amountPiastres: true },
      });
      const settleRefundedMap = new Map<string, bigint>();
      for (const sr of settleRefundRows) {
        if (!sr.originalLineId) continue;
        settleRefundedMap.set(
          sr.originalLineId,
          (settleRefundedMap.get(sr.originalLineId) ?? 0n) + sr.amountPiastres
        );
      }
      const settleNetMap = new Map<string, bigint>();
      const settleReclassifiedMap = new Map<string, bigint>();
      for (const sa of settleAllocs) {
        if (isReversedAdjustmentRelease(sa)) continue;
        const prev = settleNetMap.get(sa.settlementLineId) ?? 0n;
        settleNetMap.set(
          sa.settlementLineId,
          prev + (sa.action === 'APPLY' ? sa.amountPiastres : -sa.amountPiastres)
        );
        if (
          sa.action === 'RELEASE' &&
          sa.adjustmentTransactionId !== orig.id &&
          sa.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT' &&
          sa.adjustmentTransaction?.status === 'POSTED'
        ) {
          settleReclassifiedMap.set(
            sa.settlementLineId,
            (settleReclassifiedMap.get(sa.settlementLineId) ?? 0n) + sa.amountPiastres
          );
        }
      }
      for (const sl of settleLines) {
        if (
          sl.transaction.reversedBy?.status === 'POSTED' &&
          sl.transaction.reversedBy?.kind === 'REVERSAL'
        ) {
          return {
            code: 'RESTORED_ALLOCATION_EXCEEDS_BOUNDS',
            message:
              'لا يمكن عكس هذه المعاملة لأن سطر التحصيل المرتبط بالتخصيص المفرج عنه تم عكسه مسبقاً.',
          };
        }
        const currentNet = settleNetMap.get(sl.id) ?? 0n;
        const refundedOnLine = settleRefundedMap.get(sl.id) ?? 0n;
        const reclassifiedOnLine = settleReclassifiedMap.get(sl.id) ?? 0n;
        const restored = restoredBySettlement.get(sl.id) ?? 0n;
        if (currentNet + refundedOnLine + reclassifiedOnLine + restored > sl.amountPiastres) {
          return {
            code: 'RESTORED_ALLOCATION_EXCEEDS_BOUNDS',
            message:
              'لا يمكن عكس هذه المعاملة لأن استعادة التخصيص المفرج عنه ستتجاوز قيمة سطر التحصيل الأصلي.',
          };
        }
      }

  return null;
}

function isReversedAdjustmentRelease(alloc: {
  action: 'APPLY' | 'RELEASE';
  adjustmentTransaction: {
    kind: TransactionDTO['kind'];
    reversedBy: { status: TransactionDTO['status']; kind: TransactionDTO['kind'] } | null;
  } | null;
}): boolean {
  return (
    alloc.action === 'RELEASE' &&
    (alloc.adjustmentTransaction?.kind === 'REFUND' ||
      alloc.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT') &&
    alloc.adjustmentTransaction.reversedBy?.status === 'POSTED' &&
    alloc.adjustmentTransaction.reversedBy?.kind === 'REVERSAL'
  );
}

function computeActiveSettlementAllocationsToRelease(orig: ReversalCandidateLoaded): Array<{
  applyAllocationId: string;
  receivableLineId: string;
  settlementLineId: string;
  remainingPiastres: bigint;
}> {
  const result: Array<{
    applyAllocationId: string;
    receivableLineId: string;
    settlementLineId: string;
    remainingPiastres: bigint;
  }> = [];

  for (const line of orig.lines) {
    if (
      (line.account.type !== 'FEE_RECEIVABLE' && line.account.type !== 'EXPENSE_RECEIVABLE') ||
      line.side !== 'CREDIT'
    ) {
      continue;
    }
    const releasedByTarget = new Map<string, bigint>();
    for (const a of line.settlementAllocations) {
      if (a.action === 'RELEASE' && a.releasesAllocationId && !isReversedAdjustmentRelease(a)) {
        releasedByTarget.set(
          a.releasesAllocationId,
          (releasedByTarget.get(a.releasesAllocationId) ?? 0n) + a.amountPiastres
        );
      }
    }
    for (const a of line.settlementAllocations) {
      if (a.action !== 'APPLY') continue;
      const released = releasedByTarget.get(a.id) ?? 0n;
      const remaining = a.amountPiastres - released;
      if (remaining > 0n) {
        result.push({
          applyAllocationId: a.id,
          receivableLineId: a.receivableLineId,
          settlementLineId: a.settlementLineId,
          remainingPiastres: remaining,
        });
      }
    }
  }
  return result;
}

function evaluateReversalBlockers(orig: ReversalCandidateLoaded): ReversalBlockerDTO[] {
  const blockers: ReversalBlockerDTO[] = [];

  if (orig.status !== 'POSTED') {
    blockers.push({
      code: 'DRAFT_TRANSACTION',
      message: 'لا يمكن عكس قيد مالي في حالة المسودة؛ التعديل أو الإلغاء يتم قبل الترحيل فقط.',
    });
  }

  if (orig.kind === 'REVERSAL') {
    blockers.push({
      code: 'CANNOT_REVERSE_REVERSAL',
      message: 'لا يمكن عكس قيد عكس محاسبي.',
    });
  }

  if (orig.reversedBy && orig.reversedBy.status === 'POSTED') {
    blockers.push({
      code: 'ALREADY_REVERSED',
      message: 'تم عكس هذا السجل المالي بالكامل مسبقاً ولا يمكن عكسه مرة أخرى.',
    });
  }

  const hasArchivedLineMatter = orig.lines.some(
    (l) => l.matter && (l.matter.archivedAt !== null || l.matter.status === 'ARCHIVED')
  );
  if (
    (orig.matter && (orig.matter.archivedAt !== null || orig.matter.status === 'ARCHIVED')) ||
    hasArchivedLineMatter
  ) {
    blockers.push({
      code: 'MATTER_ARCHIVED',
      message: 'ملف القضية مؤرشف؛ يجب إعادة فتح الملف أولاً قبل تسجيل أي عكس مالي.',
    });
  }

  const hasActiveRefund = orig.refunds.some(
    (r) =>
      r.status === 'POSTED' &&
      !(r.reversedBy?.status === 'POSTED' && r.reversedBy?.kind === 'REVERSAL')
  );
  if (hasActiveRefund) {
    blockers.push({
      code: 'HAS_LATER_REFUND',
      message: 'توجد عمليات رد مبلغ فعلي لاحقة مرتبطة بهذا السجل، مما يمنع العكس الكامل المباشر.',
    });
  }

  const hasActiveAdjustment = orig.lines.some((line) =>
    line.settlementAllocations.some(
      (a) =>
        a.action === 'RELEASE' &&
        a.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT' &&
        !isReversedAdjustmentRelease(a)
    )
  );
  if (hasActiveAdjustment) {
    blockers.push({
      code: 'HAS_LATER_ADJUSTMENT',
      message:
        'توجد عملية إعادة تصنيف غير نقدية نشطة مرتبطة بهذا السجل؛ يجب عكس عملية إعادة التصنيف أولاً قبل عكس القيد الأصلي.',
    });
  }

  let hasUnresolvedSettlements = false;
  for (const line of orig.lines) {
    if (
      (line.account.type === 'FEE_RECEIVABLE' || line.account.type === 'EXPENSE_RECEIVABLE') &&
      line.side === 'DEBIT'
    ) {
      let net = 0n;
      for (const a of line.receivableAllocations) {
        if (isReversedAdjustmentRelease(a)) continue;
        net += a.action === 'APPLY' ? a.amountPiastres : -a.amountPiastres;
      }
      if (net > 0n) {
        hasUnresolvedSettlements = true;
        break;
      }
    }
  }
  if (hasUnresolvedSettlements) {
    blockers.push({
      code: 'HAS_UNRESOLVED_SETTLEMENTS',
      message: 'توجد تسويات أو مدفوعات مخصصة على هذا المستحق يجب عكسها أولاً قبل عكس القيد الأصلي.',
    });
  }

  let hasConsumedAdvance = false;
  for (const line of orig.lines) {
    if (line.account.type === 'CLIENT_ADVANCE' && line.side === 'CREDIT') {
      let netUsed = 0n;
      for (const app of line.advanceSourceApplications) {
        netUsed += app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres;
      }
      if (netUsed > 0n) {
        hasConsumedAdvance = true;
        break;
      }
    }
  }
  if (hasConsumedAdvance) {
    blockers.push({
      code: 'ADVANCE_CONSUMED',
      message: 'تم استخدام جزء أو كل هذه الدفعة المقدمة في مصروفات أو تسويات؛ يجب عكس عمليات الصرف/التحويل أولاً.',
    });
  }

  return blockers;
}

export async function getTransactionReversalPreview(
  actor: Actor,
  transactionId: string,
  options?: FinanceExecutionOptions
): Promise<ReversalPreviewDTO> {
  assertActorAuthorized(actor, 'READ_FINANCE');
  const validId = assertValidUuid(transactionId, 'السجل المالي');
  const prisma = getDb(options);

  return prisma.$transaction(
    async (tx) => {
      const orig = await loadReversalCandidate(tx, validId);
      if (!orig) {
        throw new NotFoundError('السجل المالي المطلوب غير موجود.');
      }

      const blockers = evaluateReversalBlockers(orig);
      const restoreOverflowBlocker = await evaluateReversalRestoreOverflowBlocker(tx, orig);
      if (restoreOverflowBlocker) {
        blockers.push(restoreOverflowBlocker);
      }
      const allocsToRelease = computeActiveSettlementAllocationsToRelease(orig);
      const releasedAllocationTotal = allocsToRelease.reduce(
        (sum, a) => sum + a.remainingPiastres,
        0n
      );

      const activeAdvanceApps = orig.lines.flatMap((l) =>
        l.account.type === 'CLIENT_ADVANCE' && l.side === 'DEBIT'
          ? l.advanceDebitApplications.filter((app) => app.reversalOfId === null && !app.reversedBy)
          : []
      );

      let beforeBalances: FinanceBalanceBreakdown | null = null;
      let afterBalances: FinanceBalanceBreakdown | null = null;

      const distinctMatterIds = Array.from(
        new Set([
          ...(orig.matterId ? [orig.matterId] : []),
          ...orig.lines.map((l) => l.matterId).filter((id): id is string => Boolean(id)),
        ])
      );

      if (distinctMatterIds.length > 0) {
        const postedLines = await tx.moneyLine.findMany({
          where: {
            transaction: { status: 'POSTED' },
            OR: [
              { matterId: { in: distinctMatterIds } },
              { transaction: { matterId: { in: distinctMatterIds } } },
            ],
          },
          include: {
            account: { select: { type: true } },
            transaction: {
              select: {
                kind: true,
                lines: {
                  select: { account: { select: { type: true } } },
                },
                reversalOf: {
                  select: {
                    kind: true,
                    lines: {
                      select: { account: { select: { type: true } } },
                    },
                    refundOf: { select: { kind: true } },
                  },
                },
                refundOf: { select: { kind: true } },
              },
            },
          },
        });

        const beforeBucket = emptyBucket();
        const afterBucket = emptyBucket();
        for (const pl of postedLines) {
          const isReclassification =
            (pl.transaction.kind === 'FEE_ADJUSTMENT' &&
              pl.transaction.lines.some((l) => l.account.type === 'CLIENT_ADVANCE')) ||
            (pl.transaction.kind === 'REVERSAL' &&
              pl.transaction.reversalOf?.kind === 'FEE_ADJUSTMENT' &&
              pl.transaction.reversalOf.lines.some((l) => l.account.type === 'CLIENT_ADVANCE'));
          const origKind = pl.transaction.reversalOf?.kind ?? pl.transaction.refundOf?.kind;
          applyLineToBucket(
            beforeBucket,
            pl.account.type,
            pl.side,
            pl.amountPiastres,
            pl.transaction.kind,
            origKind,
            pl.transaction.reversalOf?.refundOf?.kind,
            isReclassification
          );
          applyLineToBucket(
            afterBucket,
            pl.account.type,
            pl.side,
            pl.amountPiastres,
            pl.transaction.kind,
            origKind,
            pl.transaction.reversalOf?.refundOf?.kind,
            isReclassification
          );
        }

        if (
          blockers.length === 0 &&
          orig.status === 'POSTED' &&
          orig.kind !== 'REVERSAL' &&
          !(orig.reversedBy?.status === 'POSTED' && orig.reversedBy?.kind === 'REVERSAL')
        ) {
          const origIsReclassification =
            orig.kind === 'FEE_ADJUSTMENT' &&
            orig.lines.some((l) => l.account.type === 'CLIENT_ADVANCE');
          for (const ol of orig.lines) {
            const oppositeSide = ol.side === 'DEBIT' ? 'CREDIT' : 'DEBIT';
            applyLineToBucket(
              afterBucket,
              ol.account.type,
              oppositeSide,
              ol.amountPiastres,
              'REVERSAL',
              orig.kind,
              orig.refundOf?.kind,
              origIsReclassification
            );
          }
          afterBalances = bucketToBreakdown(afterBucket, false);
        }

        beforeBalances = bucketToBreakdown(beforeBucket, false);
      }

      const isReclassOrig =
        orig.kind === 'FEE_ADJUSTMENT' &&
        orig.lines.some((l) => l.account.type === 'CLIENT_ADVANCE');
      const restoredAllocs =
        orig.kind === 'REFUND' || isReclassOrig
          ? await tx.moneyAllocation.findMany({
              where: { adjustmentTransactionId: orig.id, action: 'RELEASE' },
              select: { amountPiastres: true },
            })
          : [];
      const restoredTotal = restoredAllocs.reduce((acc, a) => acc + a.amountPiastres, 0n);

      const formattedAmount = formatEgpPiastres(orig.totalAmountPiastres);
      const effectParts = [
        `سيتم إنشاء قيد عكس محاسبي كامل بقيمة ${formattedAmount} لتصحيح السجل الدفتري فقط دون أي صرف نقدي فعلي.`,
      ];
      if (allocsToRelease.length > 0) {
        effectParts.push(
          `سيتم تحرير ${allocsToRelease.length} تخصيص/تخصيصات بقيمة إجمالية ${formatEgpPiastres(releasedAllocationTotal)} وإعادة فتح المستحق المقابل.`
        );
      }
      if (restoredAllocs.length > 0) {
        effectParts.push(
          `سيتم استعادة ${restoredAllocs.length} تخصيص/تخصيصات محرّرة سابقاً بقيمة إجمالية ${formatEgpPiastres(restoredTotal)} على المستحقات الأصلية.`
        );
      }
      if (activeAdvanceApps.length > 0) {
        effectParts.push(
          `سيتم عكس ${activeAdvanceApps.length} استخدام/استخدامات للدفعة المقدمة واستعادة رصيدها المتاح.`
        );
      }

      let affectedMatters: ReversalPreviewDTO['affectedMatters'];
      if (distinctMatterIds.length > 1) {
        const matterMetaRows = await tx.matter.findMany({
          where: { id: { in: distinctMatterIds } },
          select: { id: true, fileCode: true, title: true },
        });
        const metaById = new Map(matterMetaRows.map((m) => [m.id, m]));
        const amtByMatter = new Map<string, bigint>();
        for (const ol of orig.lines) {
          if (!ol.matterId || ol.account.type === 'CASH_CLEARING' || ol.account.type === 'OPENING_BRIDGE') {
            continue;
          }
          amtByMatter.set(ol.matterId, (amtByMatter.get(ol.matterId) ?? 0n) + ol.amountPiastres);
        }
        affectedMatters = distinctMatterIds.map((mId) => {
          const meta = metaById.get(mId);
          return {
            matterId: mId,
            fileCode: meta?.fileCode ?? mId.slice(0, 8),
            title: meta?.title ?? 'ملف قضية',
            amountPiastres: (amtByMatter.get(mId) ?? 0n).toString(),
          };
        });
      }

      return {
        transactionId: orig.id,
        canReverse: blockers.length === 0,
        isLedgerCorrectionOnly: true,
        blockers,
        originalKind: orig.kind,
        originalDate: formatUtcDateToIsoDate(orig.transactionDate) ?? '',
        originalDescription: orig.description,
        totalAmountPiastres: orig.totalAmountPiastres.toString(),
        currency: EGP_CURRENCY,
        receiptNumber: orig.receipt?.receiptNumber ?? null,
        matterId: orig.matterId,
        matterFileCode: orig.matter?.fileCode ?? null,
        matterTitle: orig.matter?.title ?? null,
        releasedAllocationCount: allocsToRelease.length,
        releasedAllocationTotalPiastres: releasedAllocationTotal.toString(),
        reversedAdvanceApplicationCount: activeAdvanceApps.length,
        effectSummaryAr: effectParts.join(' '),
        beforeBalances,
        afterBalances,
        ...(affectedMatters ? { affectedMatters } : {}),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

export async function reverseTransaction(
  actor: Actor,
  rawInput: ReverseTransactionInput,
  options?: FinanceExecutionOptions
): Promise<ReverseTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  assertNoPartialReversalFields(rawInput);

  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new FinanceValidationError('بيانات طلب العكس المالي غير صالحة.');
  }

  const parsed = reverseTransactionSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات عكس السجل المالي غير صالحة.', formatZodIssues(parsed.error));
  }

  const input = parsed.data;
  const txDateStr = input.transactionDate ?? getCairoTodayDateString();
  const txDate = parseCalendarDateToUtcDate(txDateStr);
  if (!txDate) {
    throw new FinanceValidationError('تاريخ قيد العكس غير صالح.');
  }
  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');

  const idempotencyPayload = {
    transactionId: input.transactionId,
    transactionDate: input.transactionDate ?? null,
    reason: input.reason,
  };

  const lightResult = await runFinanceCommand<{
    reversalTransactionId: string;
    originalTransactionId: string;
    matterId: string | null;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'reverseTransaction',
      key: input.idempotencyKey,
      payload: idempotencyPayload,
    },
    async (tx, idempotencyRecordId) => {
      // Non-locking scope discovery
      const scopeRow = await tx.moneyTransaction.findUnique({
        where: { id: input.transactionId },
        select: {
          id: true,
          matterId: true,
          lines: {
            select: { id: true, matterId: true, accountId: true },
          },
        },
      });
      if (!scopeRow) {
        throw new NotFoundError('السجل المالي المطلوب غير موجود.');
      }

      const distinctMatterIds = Array.from(
        new Set([
          ...(scopeRow.matterId ? [scopeRow.matterId] : []),
          ...scopeRow.lines.map((l) => l.matterId).filter((id): id is string => Boolean(id)),
        ])
      ).sort();

      // Strict lock order: matters -> original money_transaction -> matter-scoped money_accounts -> original money_lines
      if (distinctMatterIds.length > 0) {
        await tx.$queryRaw`
          SELECT "id"
          FROM public."matter"
          WHERE "id" = ANY(${distinctMatterIds}::text[])
          ORDER BY "id" ASC
          FOR UPDATE
        `;
      }

      await tx.$queryRaw`
        SELECT "id"
        FROM "money_transaction"
        WHERE "id" = ${input.transactionId}
        FOR UPDATE
      `;

      const accountIds = Array.from(new Set(scopeRow.lines.map((l) => l.accountId))).sort();
      if (accountIds.length > 0) {
        await tx.$queryRaw`
          SELECT "id"
          FROM "money_account"
          WHERE "id" = ANY(${accountIds}::text[])
            AND "type" NOT IN ('CASH_CLEARING'::"MoneyAccountType", 'OPENING_BRIDGE'::"MoneyAccountType")
          ORDER BY "id" ASC
          FOR NO KEY UPDATE
        `;
      }

      const lineIds = scopeRow.lines.map((l) => l.id).sort();
      if (lineIds.length > 0) {
        await tx.$queryRaw`
          SELECT "id"
          FROM "money_line"
          WHERE "id" = ANY(${lineIds}::text[])
          ORDER BY "id" ASC
          FOR NO KEY UPDATE
        `;
      }

      const orig = await loadReversalCandidate(tx, input.transactionId);
      if (!orig) {
        throw new NotFoundError('السجل المالي المطلوب غير موجود.');
      }

      if (orig.reversedBy && orig.reversedBy.status === 'POSTED') {
        throw new AlreadyReversedError();
      }

      const isReclassAdj =
        orig.kind === 'FEE_ADJUSTMENT' &&
        orig.lines.some((l) => l.account.type === 'CLIENT_ADVANCE');
      if (orig.kind === 'REFUND' || isReclassAdj) {
        const parentTxRows = await tx.$queryRaw<Array<{ tx_id: string }>>`
          SELECT DISTINCT ml."transaction_id" AS tx_id
          FROM public."money_allocation" ma
          JOIN public."money_line" ml
            ON ml."id" = ma."receivable_line_id" OR ml."id" = ma."settlement_line_id"
          WHERE ma."adjustment_transaction_id" = ${orig.id}
            AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
          ORDER BY ml."transaction_id" ASC
        `;
        const parentTxIds = parentTxRows.map((r) => r.tx_id);
        if (parentTxIds.length > 0) {
          await tx.$queryRaw`
            SELECT "id"
            FROM public."money_transaction"
            WHERE "id" = ANY(${parentTxIds}::text[])
            ORDER BY "id" ASC
            FOR SHARE
          `;
        }
      }

      const blockers = evaluateReversalBlockers(orig);
      const restoreOverflowBlocker = await evaluateReversalRestoreOverflowBlocker(tx, orig);
      if (restoreOverflowBlocker) {
        blockers.push(restoreOverflowBlocker);
      }
      if (blockers.length > 0) {
        throw new ReversalBlockedError(blockers[0].message, blockers);
      }

      const postedAt = new Date();
      let reversalTx: { id: string };
      try {
        reversalTx = await tx.moneyTransaction.create({
          data: {
            kind: 'REVERSAL',
            status: 'POSTED',
            transactionDate: txDate,
            currency: EGP_CURRENCY,
            totalAmountPiastres: orig.totalAmountPiastres,
            paymentMethod: orig.paymentMethod,
            reference: orig.reference,
            description: `عكس قيد: ${orig.description}`,
            matterId: orig.matterId,
            payerPartyId: orig.payerPartyId,
            payeePartyId: orig.payeePartyId,
            idempotencyRecordId,
            postedById: actor.id,
            postedAt,
            reversalOfId: orig.id,
            refundOfId: null,
            reason: input.reason,
            createdById: actor.id,
          },
          select: { id: true },
        });
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new AlreadyReversedError();
        }
        throw err;
      }

      // Insert exact opposite MoneyLine rows referencing originalLineId
      if (orig.lines.length > 0) {
        await tx.moneyLine.createMany({
          data: orig.lines.map((origLine) => ({
            transactionId: reversalTx.id,
            accountId: origLine.accountId,
            side: origLine.side === 'DEBIT' ? ('CREDIT' as const) : ('DEBIT' as const),
            amountPiastres: origLine.amountPiastres,
            currency: EGP_CURRENCY,
            matterId: origLine.matterId,
            clientMatterPartyId: origLine.clientMatterPartyId,
            originalLineId: origLine.id,
            description: origLine.description,
          })),
        });
      }

      if (options?.simulateAllocationFailure) {
        throw new Error('Simulated allocation release failure for T15a atomicity test');
      }

      // Release active allocations on original settlement lines in deterministic receivableLineId order
      const allocsToRelease = computeActiveSettlementAllocationsToRelease(orig).sort((a, b) =>
        a.receivableLineId < b.receivableLineId
          ? -1
          : a.receivableLineId > b.receivableLineId
            ? 1
            : a.applyAllocationId < b.applyAllocationId
              ? -1
              : a.applyAllocationId > b.applyAllocationId
                ? 1
                : 0
      );
      if (allocsToRelease.length > 0) {
        await tx.moneyAllocation.createMany({
          data: allocsToRelease.map((alloc) => ({
            settlementLineId: alloc.settlementLineId,
            receivableLineId: alloc.receivableLineId,
            amountPiastres: alloc.remainingPiastres,
            currency: EGP_CURRENCY,
            action: 'RELEASE' as const,
            releasesAllocationId: alloc.applyAllocationId,
            adjustmentTransactionId: reversalTx.id,
            createdById: actor.id,
          })),
        });
      }

      // Compensate active AdvanceApplication rows on original CLIENT_ADVANCE DEBIT lines
      const advanceReversalsData: Prisma.AdvanceApplicationCreateManyInput[] = [];
      for (const origLine of orig.lines) {
        if (origLine.account.type !== 'CLIENT_ADVANCE' || origLine.side !== 'DEBIT') {
          continue;
        }
        for (const app of origLine.advanceDebitApplications) {
          if (app.reversalOfId !== null || app.reversedBy) continue;
          advanceReversalsData.push({
            advanceSourceCreditLineId: app.advanceSourceCreditLineId,
            advanceDebitLineId: app.advanceDebitLineId,
            targetLineId: app.targetLineId,
            amountPiastres: app.amountPiastres,
            currency: EGP_CURRENCY,
            reversalOfId: app.id,
            reversalTransactionId: reversalTx.id,
            createdById: actor.id,
          });
        }
      }
      if (advanceReversalsData.length > 0) {
        await tx.advanceApplication.createMany({
          data: advanceReversalsData,
        });
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'FINANCE_TRANSACTION_REVERSED',
          entityType: 'MoneyTransaction',
          entityId: reversalTx.id,
          reason: input.reason,
          changedFields: {
            reversalOfId: orig.id,
            originalKind: orig.kind,
            matterId: orig.matterId,
            totalAmountPiastres: orig.totalAmountPiastres.toString(),
            releasedAllocationCount: allocsToRelease.length,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      const lightPayload = {
        reversalTransactionId: reversalTx.id,
        originalTransactionId: orig.id,
        matterId: orig.matterId,
      };
      return {
        value: lightPayload,
        resultType: 'MoneyTransaction',
        resultId: reversalTx.id,
        resultPayload: lightPayload,
      };
    },
    async (_tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object' && !Array.isArray(resultPayload)
          ? (resultPayload as Record<string, unknown>)
          : {};
      return {
        reversalTransactionId: resultId,
        originalTransactionId:
          typeof payloadObj.originalTransactionId === 'string'
            ? payloadObj.originalTransactionId
            : input.transactionId,
        matterId: typeof payloadObj.matterId === 'string' ? payloadObj.matterId : null,
      };
    }
  );

  return prisma.$transaction(
    async (tx) => {
      const loaded = await loadTransactionsDTO(
        tx,
        { id: { in: [lightResult.reversalTransactionId, lightResult.originalTransactionId] } },
        undefined,
        { canReadDocuments }
      );
      const reversalDTO = loaded.find((t) => t.id === lightResult.reversalTransactionId);
      const originalDTO = loaded.find((t) => t.id === lightResult.originalTransactionId);
      if (!reversalDTO || !originalDTO) {
        throw new NotFoundError('تعذر استرجاع نتيجة عكس السجل المالي.');
      }
      const matterId = lightResult.matterId ?? reversalDTO.matterId ?? originalDTO.matterId;
      const matterSummary = matterId
        ? await computeMatterFinanceSummaryInternal(tx, matterId, canReadDocuments)
        : null;
      return {
        reversalTransaction: reversalDTO,
        originalTransaction: originalDTO,
        matterSummary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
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

export async function getTransactionRefundPreview(
  actor: Actor,
  transactionId: string,
  options?: FinanceExecutionOptions & { matterId?: string; partyId?: string }
): Promise<RefundPreviewDTO> {
  assertActorAuthorized(actor, 'READ_FINANCE');
  const validId = assertValidUuid(transactionId, 'السجل المالي');
  const scopeMatterId = options?.matterId ? assertValidUuid(options.matterId, 'ملف القضية') : undefined;
  const scopePartyId = options?.partyId ? assertValidUuid(options.partyId, 'الموكل') : undefined;
  const prisma = getDb(options);

  return prisma.$transaction(
    async (tx) => {
      const orig = await tx.moneyTransaction.findUnique({
        where: { id: validId },
        include: {
          matter: { select: { id: true, fileCode: true, title: true, archivedAt: true, status: true } },
          payerParty: { select: { id: true, name: true, archivedAt: true } },
          receipt: { select: { id: true, receiptNumber: true } },
          reversedBy: { select: { id: true, status: true, kind: true } },
          refunds: {
            where: { status: 'POSTED', kind: 'REFUND' },
            select: {
              id: true,
              totalAmountPiastres: true,
              reversedBy: { select: { status: true, kind: true } },
            },
          },
          lines: {
            include: {
              account: { select: { id: true, type: true } },
              matter: { select: { id: true, fileCode: true, title: true, archivedAt: true, status: true } },
              clientMatterParty: {
                select: { id: true, party: { select: { id: true, name: true, archivedAt: true } } },
              },
              settlementAllocations: {
                include: {
                  receivableLine: {
                    include: {
                      feeCharge: { select: { id: true, description: true } },
                      expense: { select: { id: true, description: true } },
                    },
                  },
                  adjustmentTransaction: {
                    select: {
                      kind: true,
                      reversedBy: { select: { status: true, kind: true } },
                    },
                  },
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              },
              advanceSourceApplications: {
                select: { amountPiastres: true, reversalOfId: true },
              },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
      });

      if (!orig) {
        throw new NotFoundError('السجل المالي المطلوب غير موجود.');
      }

      const isReversed =
        orig.reversedBy?.status === 'POSTED' && orig.reversedBy?.kind === 'REVERSAL';
      const isArchived =
        orig.matter !== null &&
        (orig.matter.archivedAt !== null || orig.matter.status === 'ARCHIVED');

      const alreadyRefunded = orig.refunds
        .filter((rf) => !(rf.reversedBy?.status === 'POSTED' && rf.reversedBy?.kind === 'REVERSAL'))
        .reduce((acc, rf) => acc + rf.totalAmountPiastres, 0n);

      const candidateLines = orig.lines.filter((l) => {
        if (l.side !== 'CREDIT') return false;
        if (scopeMatterId && l.matter?.id !== scopeMatterId) return false;
        if (scopePartyId && l.clientMatterParty?.party?.id !== scopePartyId) return false;
        if (orig.kind === 'OPENING_BALANCE' || orig.kind === 'FEE_ADJUSTMENT') {
          return l.account.type === 'CLIENT_ADVANCE';
        }
        return (
          l.account.type === 'FEE_RECEIVABLE' ||
          l.account.type === 'EXPENSE_RECEIVABLE' ||
          l.account.type === 'CLIENT_ADVANCE'
        );
      });

      const lineRefundedMap = new Map<string, bigint>();
      if (candidateLines.length > 0) {
        const lineRefundRows = await tx.moneyLine.findMany({
          where: {
            originalLineId: { in: candidateLines.map((l) => l.id) },
            side: 'DEBIT',
            transaction: {
              status: 'POSTED',
              kind: 'REFUND',
              NOT: { reversedBy: { is: { status: 'POSTED', kind: 'REVERSAL' } } },
            },
          },
          select: { originalLineId: true, amountPiastres: true },
        });
        for (const lr of lineRefundRows) {
          if (!lr.originalLineId) continue;
          lineRefundedMap.set(
            lr.originalLineId,
            (lineRefundedMap.get(lr.originalLineId) ?? 0n) + lr.amountPiastres
          );
        }
      }

      const advBalCache = new Map<string, bigint>();
      const advAccountIds = Array.from(
        new Set(
          candidateLines
            .filter((cl) => cl.account.type === 'CLIENT_ADVANCE')
            .map((cl) => cl.accountId)
        )
      );
      if (advAccountIds.length > 0) {
        const acctBalRows = await tx.$queryRaw<Array<{ account_id: string; available: string }>>`
          SELECT ml."account_id",
            (
              COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
              COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
            )::text AS available
          FROM public."money_line" ml
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE ml."account_id" = ANY(${advAccountIds}::text[])
            AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          GROUP BY ml."account_id"
        `;
        for (const row of acctBalRows) {
          advBalCache.set(row.account_id, BigInt(row.available));
        }
      }
      const refundableLines: NonNullable<RefundPreviewDTO['refundableLines']> = [];
      let totalRefundableAcrossLines = 0n;
      let maxSingleRefund = 0n;
      let firstEligibleLine: (typeof candidateLines)[number] | null = null;
      let hasNonArchivedCandidate = false;

      for (const cl of candidateLines) {
        const lineArchived =
          cl.matter !== null && (cl.matter.archivedAt !== null || cl.matter.status === 'ARCHIVED');
        if (!lineArchived) {
          hasNonArchivedCandidate = true;
        }
        const lineRefunded = lineRefundedMap.get(cl.id) ?? 0n;
        let lineRem = 0n;
        if (cl.account.type === 'CLIENT_ADVANCE') {
          const spentOnLine = cl.advanceSourceApplications.reduce(
            (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
            0n
          );
          const acctAvailable = advBalCache.get(cl.accountId) ?? 0n;
          const rawRem = cl.amountPiastres - lineRefunded - spentOnLine;
          const minRem = rawRem < acctAvailable ? rawRem : acctAvailable;
          lineRem = minRem > 0n ? minRem : 0n;
        } else {
          let reclassifiedTotal = 0n;
          for (const alloc of cl.settlementAllocations) {
            if (alloc.action !== 'RELEASE' || !alloc.releasesAllocationId) continue;
            if (isReversedAdjustmentRelease(alloc)) continue;
            if (alloc.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT') {
              reclassifiedTotal += alloc.amountPiastres;
            }
          }
          const rawRem = cl.amountPiastres - lineRefunded - reclassifiedTotal;
          lineRem = rawRem > 0n ? rawRem : 0n;
        }

        if (!lineArchived && lineRem > 0n) {
          totalRefundableAcrossLines += lineRem;
          if (lineRem > maxSingleRefund) maxSingleRefund = lineRem;
          if (!firstEligibleLine) firstEligibleLine = cl;
          refundableLines.push({
            lineId: cl.id,
            accountType: cl.account.type as 'FEE_RECEIVABLE' | 'EXPENSE_RECEIVABLE' | 'CLIENT_ADVANCE',
            matterId: cl.matter?.id ?? null,
            matterFileCode: cl.matter?.fileCode ?? null,
            matterTitle: cl.matter?.title ?? null,
            clientPartyId: cl.clientMatterParty?.party?.archivedAt === null ? cl.clientMatterParty.party.id : null,
            clientMatterPartyId: cl.clientMatterPartyId ?? null,
            clientName: cl.clientMatterParty?.party?.name ?? null,
            amountPiastres: cl.amountPiastres.toString(),
            alreadyRefundedPiastres: lineRefunded.toString(),
            refundableRemainingPiastres: lineRem.toString(),
          });
        }
      }

      const targetLine = firstEligibleLine ?? candidateLines[0] ?? null;
      const effectiveArchived =
        isArchived || (candidateLines.length > 0 && !hasNonArchivedCandidate);

      let blockerMessage: string | null = null;
      if (orig.status !== 'POSTED') {
        blockerMessage = 'لا يمكن رد مبلغ لحركة غير مرحلة.';
      } else if (isReversed) {
        blockerMessage = 'تم عكس هذا السجل المالي بالكامل مسبقاً ولا يمكن رد مبلغ منه.';
      } else if (effectiveArchived) {
        blockerMessage = 'ملف القضية مؤرشف ولا يمكن تسجيل عمليات رد مالية عليه.';
      } else if (
        orig.kind !== 'FEE_PAYMENT' &&
        orig.kind !== 'EXPENSE_REIMBURSEMENT' &&
        orig.kind !== 'ADVANCE_RECEIPT' &&
        orig.kind !== 'MIXED_RECEIPT' &&
        orig.kind !== 'OPENING_BALANCE' &&
        orig.kind !== 'FEE_ADJUSTMENT'
      ) {
        blockerMessage = 'هذا النوع من الحركات المالية غير قابل للاسترداد النقدي المباشر.';
      } else if (!targetLine) {
        blockerMessage =
          orig.kind === 'FEE_ADJUSTMENT'
            ? 'تخفيض الأتعاب غير النقدي غير قابل للاسترداد النقدي المباشر.'
            : 'تعذر تحديد الحساب المستهدف للاسترداد في هذه المعاملة.';
      }

      const refundableRemaining =
        refundableLines.length > 1
          ? totalRefundableAcrossLines
          : BigInt(refundableLines[0]?.refundableRemainingPiastres ?? '0');
      const allocations: RefundPreviewDTO['allocations'] = [];

      const refundableLineIds = new Set(refundableLines.map((l) => l.lineId));
      const allocSourceLines = candidateLines.filter(
        (cl) =>
          cl.account.type !== 'CLIENT_ADVANCE' &&
          (refundableLines.length === 0 ? cl.id === targetLine?.id : refundableLineIds.has(cl.id))
      );

      for (const cl of allocSourceLines) {
        const releasedByAllocId = new Map<string, bigint>();
        for (const alloc of cl.settlementAllocations) {
          if (alloc.action !== 'RELEASE' || !alloc.releasesAllocationId) continue;
          if (isReversedAdjustmentRelease(alloc)) continue;
          releasedByAllocId.set(
            alloc.releasesAllocationId,
            (releasedByAllocId.get(alloc.releasesAllocationId) ?? 0n) + alloc.amountPiastres
          );
        }

        for (const alloc of cl.settlementAllocations) {
          if (alloc.action !== 'APPLY') continue;
          const released = releasedByAllocId.get(alloc.id) ?? 0n;
          const rem = alloc.amountPiastres - released;
          const feeCharge = alloc.receivableLine.feeCharge;
          const expense = alloc.receivableLine.expense;
          allocations.push({
            allocationId: alloc.id,
            sourceLineId: cl.id,
            targetType: cl.account.type === 'EXPENSE_RECEIVABLE' ? 'EXPENSE' : 'FEE_CHARGE',
            targetId: feeCharge?.id ?? expense?.id ?? alloc.receivableLineId,
            targetDescription:
              feeCharge?.description ??
              expense?.description ??
              alloc.receivableLine.description ??
              'بند مستحق',
            appliedAmountPiastres: alloc.amountPiastres.toString(),
            alreadyReleasedPiastres: released.toString(),
            remainingReleasablePiastres: (rem > 0n ? rem : 0n).toString(),
          });
        }
      }

      if (!blockerMessage && refundableRemaining <= 0n) {
        blockerMessage = 'لا يوجد رصيد متبقٍ قابل للاسترداد في هذه المعاملة.';
      }

      const canRefund = blockerMessage === null && refundableRemaining > 0n;
      const summaryMatterId = orig.matterId ?? targetLine?.matterId ?? null;
      const matterSummary = summaryMatterId
        ? await computeMatterFinanceSummaryInternal(tx, summaryMatterId, false)
        : null;

      let effectSummaryAr = '';
      if (orig.kind === 'FEE_PAYMENT') {
        effectSummaryAr =
          'سيتم تسجيل حركة صرف نقدي فعلية (رد أتعاب) تُنقص صافي النقدية وتُعيد فتح مديونية الأتعاب بنفس المبلغ دون تعديل الإيصال الأصلي.';
      } else if (orig.kind === 'EXPENSE_REIMBURSEMENT') {
        effectSummaryAr =
          'سيتم تسجيل حركة صرف نقدي فعلية (رد سداد مصروف) تُنقص صافي النقدية وتُعيد فتح مديونية المصروف المسترد دون المساس بالأتعاب.';
      } else if (
        orig.kind === 'ADVANCE_RECEIPT' ||
        orig.kind === 'OPENING_BALANCE' ||
        orig.kind === 'FEE_ADJUSTMENT'
      ) {
        effectSummaryAr =
          'سيتم تسجيل حركة صرف نقدي فعلية (رد دفعة مقدمة) تُنقص رصيد الدفعة المقدمة المتاح وصافي النقدية دون التأثير على الأتعاب.';
      } else if (orig.kind === 'MIXED_RECEIPT') {
        effectSummaryAr =
          'سيتم تسجيل حركة صرف نقدي فعلية على البند المحدد من الإيصال المجمع تُنقص صافي النقدية وتُعيد فتح المديونية أو تخفض الدفعة المقدمة دون تعديل الإيصال الأصلي.';
      } else {
        effectSummaryAr = 'هذا السجل غير مؤهل للرد النقدي المباشر.';
      }

      const activeDefaultPayer =
        orig.payerParty && orig.payerParty.archivedAt === null ? orig.payerParty : null;
      const activeDefaultClient =
        targetLine?.clientMatterParty?.party && targetLine.clientMatterParty.party.archivedAt === null
          ? targetLine.clientMatterParty.party
          : null;
      const defaultPayee = activeDefaultPayer ?? activeDefaultClient ?? null;

      const isScopedPreview = Boolean(scopeMatterId || scopePartyId);
      const effectiveOriginalAmountPiastres =
        (isScopedPreview || orig.kind === 'OPENING_BALANCE') && candidateLines.length > 0
          ? candidateLines.reduce((acc, l) => acc + l.amountPiastres, 0n).toString()
          : isScopedPreview
            ? '0'
            : orig.totalAmountPiastres.toString();

      const effectiveAlreadyRefundedPiastres =
        isScopedPreview || orig.kind === 'OPENING_BALANCE'
          ? candidateLines.reduce((acc, l) => acc + (lineRefundedMap.get(l.id) ?? 0n), 0n).toString()
          : alreadyRefunded.toString();

      return {
        transactionId: orig.id,
        canRefund,
        isCashDisbursement: true,
        blockerMessage,
        originalKind: orig.kind,
        originalDate: formatUtcDateToIsoDate(orig.transactionDate) ?? '',
        originalDescription: orig.description,
        originalAmountPiastres: effectiveOriginalAmountPiastres,
        alreadyRefundedPiastres: effectiveAlreadyRefundedPiastres,
        refundableRemainingPiastres: refundableRemaining.toString(),
        maxSingleRefundPiastres: (canRefund ? maxSingleRefund : 0n).toString(),
        currency: EGP_CURRENCY,
        receiptNumber: orig.receipt?.receiptNumber ?? null,
        matterId: orig.matter?.id ?? targetLine?.matter?.id ?? null,
        matterFileCode: orig.matter?.fileCode ?? targetLine?.matter?.fileCode ?? null,
        matterTitle: orig.matter?.title ?? targetLine?.matter?.title ?? null,
        clientMatterPartyId: targetLine?.clientMatterPartyId ?? null,
        clientName: targetLine?.clientMatterParty?.party?.name ?? null,
        defaultPayeePartyId: defaultPayee?.id ?? null,
        defaultPayeeName: defaultPayee?.name ?? null,
        allocations,
        refundableLines,
        effectSummaryAr,
        beforeBalances: matterSummary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

export async function postRefund(
  actor: Actor,
  rawInput: PostRefundInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  return postRefundInternal(actor, rawInput, options);
}

async function postRefundInternal(
  actor: Actor,
  rawInput: PostRefundInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  const parsed = postRefundSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات رد المبلغ غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;
  const amount = BigInt(input.totalAmountPiastres);
  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ الاسترداد غير صالح.');
  }

  const intent = {
    kind: input.kind,
    refundOfId: input.refundOfId,
    transactionDate: input.transactionDate,
    paymentMethod: input.paymentMethod,
    payeePartyId: input.payeePartyId ?? null,
    totalAmountPiastres: input.totalAmountPiastres,
    reason: input.reason,
    reference: input.reference ?? null,
    description: input.description ?? null,
    sourceLineId: input.sourceLineId ?? null,
    allocationReleases: input.allocationReleases
      ? [...input.allocationReleases].sort((a, b) =>
          a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0
        )
      : null,
  };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');

  const lightResult = await runFinanceCommand<{
    transactionId: string;
    matterId: string | null;
  }>(
    prisma,
    {
      actorId: actor.id,
      commandType: 'postTransaction',
      key: input.idempotencyKey,
      payload: intent,
    },
    async (tx, idempotencyRecordId) => {
      const origHeader = await tx.moneyTransaction.findUnique({
        where: { id: input.refundOfId },
        select: {
          id: true,
          matterId: true,
          lines: { where: { matterId: { not: null } }, select: { matterId: true } },
        },
      });
      if (!origHeader) {
        throw new NotFoundError('المعاملة الأصلية المطلوب ردها غير موجودة.');
      }

      const distinctMatterIds = Array.from(
        new Set([
          ...(origHeader.matterId ? [origHeader.matterId] : []),
          ...origHeader.lines.map((l) => l.matterId).filter((id): id is string => Boolean(id)),
        ])
      ).sort();

      const matterStatusById = new Map<string, { status: string; archivedAt: Date | null }>();
      if (distinctMatterIds.length > 0) {
        const lockedMatters = await tx.$queryRaw<
          Array<{ id: string; status: string; archivedAt: Date | null }>
        >`
          SELECT "id", "status"::text AS status, "archivedAt"
          FROM public."matter"
          WHERE "id" = ANY(${distinctMatterIds}::text[])
          ORDER BY "id" ASC
          FOR UPDATE
        `;
        for (const lm of lockedMatters) {
          matterStatusById.set(lm.id, { status: lm.status, archivedAt: lm.archivedAt });
        }
        if (origHeader.matterId) {
          const headerMatter = matterStatusById.get(origHeader.matterId);
          if (!headerMatter) {
            throw new NotFoundError('ملف القضية غير موجود.');
          }
          if (headerMatter.archivedAt !== null || headerMatter.status === 'ARCHIVED') {
            throw new MatterArchivedError();
          }
        }
      }

      await tx.$queryRaw`
        SELECT "id" FROM public."money_transaction"
        WHERE "id" = ${input.refundOfId}
        FOR UPDATE
      `;

      const txLineRefs = await tx.moneyLine.findMany({
        where: { transactionId: input.refundOfId },
        select: { id: true, accountId: true },
      });
      const accountIds = Array.from(new Set(txLineRefs.map((l) => l.accountId))).sort();
      if (accountIds.length > 0) {
        await tx.$queryRaw`
          SELECT "id" FROM public."money_account"
          WHERE "id" = ANY(${accountIds}::text[])
            AND "type" NOT IN ('CASH_CLEARING'::"MoneyAccountType", 'OPENING_BRIDGE'::"MoneyAccountType")
          ORDER BY "id" ASC
          FOR NO KEY UPDATE
        `;
      }

      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM public."money_line"
        WHERE "transaction_id" = ${input.refundOfId}
        ORDER BY "id" ASC
        FOR NO KEY UPDATE
      `;

      if (input.payeePartyId) {
        const partyRows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
          SELECT "id", "archivedAt" FROM public."party"
          WHERE "id" = ${input.payeePartyId}
          FOR SHARE
        `;
        const payeeParty = partyRows[0];
        if (!payeeParty) {
          throw new NotFoundError('بيانات المستلم المحدد غير موجودة.');
        }
        if (payeeParty.archivedAt !== null) {
          throw new FinanceValidationError('طرف المستلم المحدد مؤرشف ولا يمكن تسجيل رد مبلغ باسمه.');
        }
      }

      const orig = await tx.moneyTransaction.findUnique({
        where: { id: input.refundOfId },
        include: {
          reversedBy: { select: { id: true, status: true, kind: true } },
          refunds: {
            where: { status: 'POSTED', kind: 'REFUND' },
            select: {
              id: true,
              totalAmountPiastres: true,
              reversedBy: { select: { status: true, kind: true } },
            },
          },
          lines: {
            include: {
              account: { select: { id: true, type: true } },
              clientMatterParty: { select: { partyId: true } },
              settlementAllocations: {
                include: {
                  adjustmentTransaction: {
                    select: {
                      kind: true,
                      reversedBy: { select: { status: true, kind: true } },
                    },
                  },
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              },
              advanceSourceApplications: {
                select: { amountPiastres: true, reversalOfId: true },
              },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
      });

      if (!orig) {
        throw new NotFoundError('المعاملة الأصلية المطلوب ردها غير موجودة.');
      }
      if (orig.status !== 'POSTED') {
        throw new FinanceValidationError('لا يمكن رد مبلغ لحركة مالية غير مرحلة.');
      }
      if (orig.reversedBy?.status === 'POSTED' && orig.reversedBy?.kind === 'REVERSAL') {
        throw new AlreadyReversedError('تم عكس هذه المعاملة مسبقاً بالكامل ولا يمكن رد مبلغ منها.');
      }
      if (
        orig.kind !== 'FEE_PAYMENT' &&
        orig.kind !== 'EXPENSE_REIMBURSEMENT' &&
        orig.kind !== 'ADVANCE_RECEIPT' &&
        orig.kind !== 'MIXED_RECEIPT' &&
        orig.kind !== 'OPENING_BALANCE' &&
        orig.kind !== 'FEE_ADJUSTMENT'
      ) {
        throw new FinanceValidationError(
          `نوع الحركة المالية (${orig.kind}) غير قابل للاسترداد النقدي المباشر.`
        );
      }

      const candidateLines = orig.lines.filter((l) => {
        if (l.side !== 'CREDIT') return false;
        if (orig.kind === 'OPENING_BALANCE' || orig.kind === 'FEE_ADJUSTMENT') {
          return l.account.type === 'CLIENT_ADVANCE';
        }
        return (
          l.account.type === 'FEE_RECEIVABLE' ||
          l.account.type === 'EXPENSE_RECEIVABLE' ||
          l.account.type === 'CLIENT_ADVANCE'
        );
      });

      let origCreditLine = candidateLines[0];
      if (input.sourceLineId) {
        const matched = candidateLines.find((l) => l.id === input.sourceLineId);
        if (!matched) {
          throw new FinanceValidationError('السطر المالي المحدد لا ينتمي إلى هذه المعاملة أو غير صالح للرد.');
        }
        origCreditLine = matched;
      } else if (candidateLines.length > 1) {
        if (input.allocationReleases && input.allocationReleases.length > 0) {
          const matchedLines = new Set<string>();
          for (const rel of input.allocationReleases) {
            const ownerLine = candidateLines.find((cl) =>
              cl.settlementAllocations.some(
                (a) => a.action === 'APPLY' && a.id === rel.allocationId
              )
            );
            if (!ownerLine) {
              throw new FinanceValidationError('أحد التوزيعات المحددة لا ينتمي إلى أي سطر صالح للاسترداد في هذه المعاملة.');
            }
            matchedLines.add(ownerLine.id);
          }
          if (matchedLines.size !== 1) {
            throw new FinanceValidationError(
              'التوزيعات المحددة تنتمي إلى أكثر من سطر مالي؛ يجب رد كل سطر في معاملة مستقلة.'
            );
          }
          const inferredId = Array.from(matchedLines)[0]!;
          const matchedLine = candidateLines.find((cl) => cl.id === inferredId);
          if (!matchedLine) {
            throw new FinanceValidationError('تعذر تحديد السطر المالي المستهدف للاسترداد.');
          }
          origCreditLine = matchedLine;
        } else {
          const candIds = candidateLines.map((l) => l.id);
          const candRefundRows = await tx.$queryRaw<Array<{ original_line_id: string; total: string }>>`
            SELECT ml."original_line_id", COALESCE(SUM(ml."amount_piastres"), 0)::text AS total
            FROM public."money_line" ml
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."original_line_id" = ANY(${candIds}::text[])
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
              AND NOT EXISTS (
                SELECT 1
                FROM public."money_transaction" rev
                WHERE rev."reversal_of_id" = mt."id"
                  AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                  AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
            GROUP BY ml."original_line_id"
          `;
          const candRefundMap = new Map(candRefundRows.map((r) => [r.original_line_id, BigInt(r.total)]));
          const eligibleLines = candidateLines.filter((cl) => {
            if (cl.matterId) {
              const lm = matterStatusById.get(cl.matterId);
              if (lm && (lm.archivedAt !== null || lm.status === 'ARCHIVED')) return false;
            }
            const refunded = candRefundMap.get(cl.id) ?? 0n;
            if (cl.account.type === 'CLIENT_ADVANCE') {
              const spent = cl.advanceSourceApplications.reduce(
                (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
                0n
              );
              return cl.amountPiastres - refunded - spent > 0n;
            }
            const reclassified = cl.settlementAllocations
              .filter(
                (a) =>
                  a.action === 'RELEASE' &&
                  Boolean(a.releasesAllocationId) &&
                  !(
                    a.adjustmentTransaction?.reversedBy?.status === 'POSTED' &&
                    a.adjustmentTransaction?.reversedBy?.kind === 'REVERSAL'
                  ) &&
                  a.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT'
              )
              .reduce((acc, a) => acc + a.amountPiastres, 0n);
            return cl.amountPiastres - refunded - reclassified > 0n;
          });
          if (eligibleLines.length !== 1) {
            throw new FinanceValidationError('تعذر تحديد السطر المالي المستهدف للاسترداد.');
          }
          origCreditLine = eligibleLines[0]!;
        }
      } else if (candidateLines.length !== 1) {
        throw new FinanceValidationError('تعذر تحديد السطر المالي المستهدف للاسترداد.');
      }

      if (!origCreditLine) {
        throw new FinanceValidationError('تعذر تحديد السطر المالي المستهدف للاسترداد.');
      }
      if (origCreditLine.matterId) {
        const lineMatter = matterStatusById.get(origCreditLine.matterId);
        if (lineMatter && (lineMatter.archivedAt !== null || lineMatter.status === 'ARCHIVED')) {
          throw new MatterArchivedError();
        }
      }

      const refundedOnLineRows = await tx.$queryRaw<Array<{ total: string }>>`
        SELECT COALESCE(SUM(ml."amount_piastres"), 0)::text AS total
        FROM public."money_line" ml
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."original_line_id" = ${origCreditLine.id}
          AND ml."side" = 'DEBIT'::"MoneyLineSide"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
          AND NOT EXISTS (
            SELECT 1
            FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = mt."id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          )
      `;
      const alreadyRefunded = BigInt(refundedOnLineRows[0]?.total ?? '0');

      const releasesPlan: Array<{
        allocationId: string;
        receivableLineId: string;
        amountPiastres: bigint;
      }> = [];

      if (origCreditLine.account.type === 'CLIENT_ADVANCE') {
        if (input.allocationReleases && input.allocationReleases.length > 0) {
          throw new FinanceValidationError('رد الدفعة المقدمة لا يقبل فك توزيعات أتعاب أو مصاريف.');
        }
        const spentOnLine = origCreditLine.advanceSourceApplications.reduce(
          (acc, app) => acc + (app.reversalOfId === null ? app.amountPiastres : -app.amountPiastres),
          0n
        );
        const sourceRemaining = origCreditLine.amountPiastres - alreadyRefunded - spentOnLine;

        const acctBalRows = await tx.$queryRaw<Array<{ available: string }>>`
          SELECT (
            COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
          )::text AS available
          FROM public."money_line" ml
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE ml."account_id" = ${origCreditLine.accountId}
            AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
        `;
        const acctBalance = BigInt(acctBalRows[0]?.available ?? '0');

        if (amount > sourceRemaining || amount > acctBalance) {
          throw new RefundCapacityExceededError(
            `مبلغ رد الدفعة المقدمة المطلوب (${formatEgpPiastres(amount)}) يتجاوز الرصيد المتاح القابل للرد في المصدر (${formatEgpPiastres(sourceRemaining > 0n ? sourceRemaining : 0n)}) أو رصيد حساب الموكل (${formatEgpPiastres(acctBalance > 0n ? acctBalance : 0n)}).`
          );
        }
      } else {
        const releasedByAllocId = new Map<string, bigint>();
        let reclassifiedTotal = 0n;
        for (const alloc of origCreditLine.settlementAllocations) {
          if (alloc.action !== 'RELEASE' || !alloc.releasesAllocationId) continue;
          const adjRev =
            alloc.adjustmentTransaction?.reversedBy?.status === 'POSTED' &&
            alloc.adjustmentTransaction?.reversedBy?.kind === 'REVERSAL';
          if (adjRev) continue;
          releasedByAllocId.set(
            alloc.releasesAllocationId,
            (releasedByAllocId.get(alloc.releasesAllocationId) ?? 0n) + alloc.amountPiastres
          );
          if (alloc.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT') {
            reclassifiedTotal += alloc.amountPiastres;
          }
        }

        const lineRemaining = origCreditLine.amountPiastres - alreadyRefunded - reclassifiedTotal;
        if (amount > lineRemaining) {
          throw new RefundCapacityExceededError(
            `مبلغ الاسترداد المطلوب (${formatEgpPiastres(amount)}) يتجاوز الرصيد المتاح القابل للرد (${formatEgpPiastres(lineRemaining > 0n ? lineRemaining : 0n)}).`
          );
        }

        const applyAllocs = origCreditLine.settlementAllocations.filter((a) => a.action === 'APPLY');
        if (input.allocationReleases && input.allocationReleases.length > 0) {
          for (const reqRel of input.allocationReleases) {
            const targetAlloc = applyAllocs.find((a) => a.id === reqRel.allocationId);
            if (!targetAlloc) {
              throw new ScopeMismatchError('معرف التوزيع المحدد لا يتبع المعاملة الأصلية.');
            }
            const relAmt = BigInt(reqRel.amountPiastres);
            const alreadyRel = releasedByAllocId.get(targetAlloc.id) ?? 0n;
            const remAlloc = targetAlloc.amountPiastres - alreadyRel;
            if (relAmt > remAlloc) {
              throw new RefundCapacityExceededError(
                'مبلغ فك التوزيع المطلوب يتجاوز المتبقي من التوزيع الأصلي.'
              );
            }
            releasesPlan.push({
              allocationId: targetAlloc.id,
              receivableLineId: targetAlloc.receivableLineId,
              amountPiastres: relAmt,
            });
          }
        } else {
          let remainingToRelease = amount;
          for (const alloc of applyAllocs) {
            if (remainingToRelease <= 0n) break;
            const alreadyRel = releasedByAllocId.get(alloc.id) ?? 0n;
            const remAlloc = alloc.amountPiastres - alreadyRel;
            if (remAlloc <= 0n) continue;
            const take = remAlloc < remainingToRelease ? remAlloc : remainingToRelease;
            releasesPlan.push({
              allocationId: alloc.id,
              receivableLineId: alloc.receivableLineId,
              amountPiastres: take,
            });
            remainingToRelease -= take;
          }
          if (remainingToRelease > 0n) {
            throw new RefundCapacityExceededError(
              'لا توجد توزيعات نشطة كافية لفكها مقابل مبلغ الاسترداد المطلوب.'
            );
          }
        }
      }

      const cashClearingAccountId = await ensureCashClearingAccount(tx, input.paymentMethod);
      const defaultDescription =
        origCreditLine.account.type === 'FEE_RECEIVABLE'
          ? `رد مبلغ فعلي من تحصيل أتعاب (${orig.description})`
          : origCreditLine.account.type === 'EXPENSE_RECEIVABLE'
            ? `رد مبلغ فعلي من استرداد مصروف (${orig.description})`
            : `رد مبلغ فعلي من دفعة مقدمة (${orig.description})`;

      let resolvedPayeePartyId: string | null = input.payeePartyId ?? null;
      if (!resolvedPayeePartyId) {
        const candidateIds = Array.from(
          new Set(
            [orig.payerPartyId, origCreditLine.clientMatterParty?.partyId].filter(
              (id): id is string => Boolean(id)
            )
          )
        );
        if (candidateIds.length > 0) {
          const candidateRows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
            SELECT "id", "archivedAt" FROM public."party"
            WHERE "id" = ANY(${candidateIds}::text[])
            ORDER BY "id" ASC
            FOR SHARE
          `;
          const candidateMap = new Map(candidateRows.map((p) => [p.id, p]));
          const origPayer = orig.payerPartyId ? candidateMap.get(orig.payerPartyId) : undefined;
          const lineClient = origCreditLine.clientMatterParty?.partyId
            ? candidateMap.get(origCreditLine.clientMatterParty.partyId)
            : undefined;
          if (origPayer && origPayer.archivedAt === null) {
            resolvedPayeePartyId = origPayer.id;
          } else if (lineClient && lineClient.archivedAt === null) {
            resolvedPayeePartyId = lineClient.id;
          } else if (origPayer || lineClient) {
            throw new FinanceValidationError(
              'الطرف المستلم الافتراضي مؤرشف؛ يرجى تحديد مستلم نشط للرد الفعلي.'
            );
          }
        }
      }

      const refundTxMatterId = orig.matterId ?? origCreditLine.matterId;
      const refundTx = await tx.moneyTransaction.create({
        data: {
          kind: 'REFUND',
          status: 'POSTED',
          transactionDate: txDateUtc,
          currency: EGP_CURRENCY,
          totalAmountPiastres: amount,
          paymentMethod: input.paymentMethod,
          reference: input.reference ?? null,
          description: input.description ?? defaultDescription,
          reason: input.reason,
          matterId: refundTxMatterId,
          payerPartyId: null,
          payeePartyId: resolvedPayeePartyId,
          refundOfId: orig.id,
          idempotencyRecordId,
          postedById: actor.id,
          postedAt: new Date(),
          createdById: actor.id,
        },
      });

      await tx.moneyLine.create({
        data: {
          transactionId: refundTx.id,
          accountId: origCreditLine.accountId,
          side: 'DEBIT',
          amountPiastres: amount,
          currency: EGP_CURRENCY,
          matterId: origCreditLine.matterId,
          clientMatterPartyId: origCreditLine.clientMatterPartyId,
          originalLineId: origCreditLine.id,
          description: input.reason,
        },
      });

      await tx.moneyLine.create({
        data: {
          transactionId: refundTx.id,
          accountId: cashClearingAccountId,
          side: 'CREDIT',
          amountPiastres: amount,
          currency: EGP_CURRENCY,
          matterId: null,
          clientMatterPartyId: null,
          description: input.reason,
        },
      });

      if (options?.simulateAllocationFailure) {
        throw new Error('Simulated allocation failure during refund');
      }

      if (releasesPlan.length > 0) {
        const sortedReleases = [...releasesPlan].sort((a, b) =>
          a.receivableLineId < b.receivableLineId
            ? -1
            : a.receivableLineId > b.receivableLineId
              ? 1
              : a.allocationId < b.allocationId
                ? -1
                : a.allocationId > b.allocationId
                  ? 1
                  : 0
        );
        await tx.moneyAllocation.createMany({
          data: sortedReleases.map((rel) => ({
            settlementLineId: origCreditLine.id,
            receivableLineId: rel.receivableLineId,
            amountPiastres: rel.amountPiastres,
            currency: EGP_CURRENCY,
            action: 'RELEASE' as const,
            releasesAllocationId: rel.allocationId,
            adjustmentTransactionId: refundTx.id,
            createdById: actor.id,
          })),
        });
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'FINANCE_REFUND_POSTED',
          entityType: 'MoneyTransaction',
          entityId: refundTx.id,
          reason: input.reason,
          changedFields: {
            refundOfId: orig.id,
            originalKind: orig.kind,
            matterId: refundTxMatterId,
            totalAmountPiastres: amount.toString(),
            paymentMethod: input.paymentMethod,
            releasedAllocationCount: releasesPlan.length,
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      const lightPayload = {
        transactionId: refundTx.id,
        matterId: refundTxMatterId,
      };
      return {
        value: lightPayload,
        resultType: 'MoneyTransaction',
        resultId: refundTx.id,
        resultPayload: lightPayload,
      };
    },
    async (_tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object' && !Array.isArray(resultPayload)
          ? (resultPayload as Record<string, unknown>)
          : {};
      return {
        transactionId: resultId,
        matterId: typeof payloadObj.matterId === 'string' ? payloadObj.matterId : null,
      };
    }
  );

  return prisma.$transaction(
    async (tx) => {
      const loaded = await loadTransactionsDTO(
        tx,
        { id: lightResult.transactionId },
        undefined,
        { canReadDocuments }
      );
      const refundDTO = loaded[0];
      if (!refundDTO) {
        throw new NotFoundError('تعذر استرجاع نتيجة حركة الاسترداد.');
      }
      const matterId = lightResult.matterId ?? refundDTO.matterId;
      if (!matterId) {
        throw new NotFoundError('تعذر تحديد ملف القضية لحركة الاسترداد.');
      }
      const matterSummary = await computeMatterFinanceSummaryInternal(
        tx,
        matterId,
        canReadDocuments
      );
      return {
        transaction: refundDTO,
        receipt: null,
        matterSummary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}

export async function postFeeAdjustment(
  actor: Actor,
  rawInput: PostFeeAdjustmentInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  assertActorAuthorized(actor, 'WRITE_FINANCE');
  return postFeeAdjustmentInternal(actor, rawInput, options);
}

async function postFeeAdjustmentInternal(
  actor: Actor,
  rawInput: PostFeeAdjustmentInput,
  options?: FinanceExecutionOptions
): Promise<PostNonReceiptTransactionResult> {
  const parsed = postFeeAdjustmentSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new FinanceValidationError('بيانات تعديل الأتعاب غير صالحة.', formatZodIssues(parsed.error));
  }
  const input = parsed.data;
  const amount = BigInt(input.totalAmountPiastres);
  const txDateUtc = parseCalendarDateToUtcDate(input.transactionDate);
  if (!txDateUtc) {
    throw new FinanceValidationError('تاريخ التعديل غير صالح.');
  }

  const intent =
    input.adjustmentType === 'FEE_REDUCTION'
      ? {
          kind: input.kind,
          adjustmentType: input.adjustmentType,
          matterId: input.matterId,
          clientMatterPartyId: input.clientMatterPartyId,
          feeChargeId: input.feeChargeId ?? null,
          openingReceivableLineId: input.openingReceivableLineId ?? null,
          transactionDate: input.transactionDate,
          totalAmountPiastres: input.totalAmountPiastres,
          reason: input.reason,
          reference: input.reference ?? null,
          description: input.description ?? null,
        }
      : {
          kind: input.kind,
          adjustmentType: input.adjustmentType,
          matterId: input.matterId,
          clientMatterPartyId: input.clientMatterPartyId,
          sourceTransactionId: input.sourceTransactionId,
          allocationId: input.allocationId ?? null,
          transactionDate: input.transactionDate,
          totalAmountPiastres: input.totalAmountPiastres,
          reason: input.reason,
          explicitReviewConfirmed: input.explicitReviewConfirmed,
          reference: input.reference ?? null,
          description: input.description ?? null,
        };

  const prisma = getDb(options);
  await assertWritesAllowed(prisma);
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');

  const lightResult = await runFinanceCommand<{
    transactionId: string;
    matterId: string;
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

      let adjTxId = '';

      if (input.adjustmentType === 'FEE_REDUCTION') {
        let targetReceivableLineId = '';
        let targetDescription = '';
        let targetOriginalAmount = 0n;

        if (input.feeChargeId) {
          const precheckCharge = await tx.feeCharge.findUnique({
            where: { id: input.feeChargeId },
            select: { id: true, matterId: true, clientMatterPartyId: true },
          });
          if (!precheckCharge) {
            throw new NotFoundError('بند الأتعاب المطلوب تخفيضه غير موجود.');
          }
          if (
            precheckCharge.matterId !== input.matterId ||
            precheckCharge.clientMatterPartyId !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('بند الأتعاب المحدد لا يتبع نفس الملف أو الموكل.');
          }

          const feeChargeRows = await tx.$queryRaw<
            Array<{
              id: string;
              matter_id: string;
              client_matter_party_id: string;
              fee_agreement_id: string;
              receivable_line_id: string;
              amount_piastres: bigint;
              description: string;
            }>
          >`
            SELECT "id", "matter_id", "client_matter_party_id", "fee_agreement_id", "receivable_line_id", "amount_piastres", "description"
            FROM public."fee_charge"
            WHERE "id" = ${input.feeChargeId}
            FOR UPDATE
          `;
          const charge = feeChargeRows[0];
          if (!charge) {
            throw new NotFoundError('بند الأتعاب المطلوب تخفيضه غير موجود.');
          }
          if (
            charge.matter_id !== input.matterId ||
            charge.client_matter_party_id !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('بند الأتعاب المحدد لا يتبع نفس الملف أو الموكل.');
          }

          const agreement = await tx.feeAgreement.findUnique({
            where: { id: charge.fee_agreement_id },
            select: {
              status: true,
              approvedTransaction: {
                select: { reversedBy: { select: { status: true, kind: true } } },
              },
            },
          });
          if (!agreement || agreement.status !== 'APPROVED') {
            throw new FinanceValidationError('لا يمكن تخفيض بند أتعاب من اتفاق غير معتمد.');
          }
          if (
            agreement.approvedTransaction?.reversedBy?.status === 'POSTED' &&
            agreement.approvedTransaction?.reversedBy?.kind === 'REVERSAL'
          ) {
            throw new AlreadyReversedError('تم عكس اتفاق الأتعاب بالكامل ولا يمكن تعديل بنوده.');
          }

          targetReceivableLineId = charge.receivable_line_id;
          targetDescription = charge.description;
          targetOriginalAmount = charge.amount_piastres;
        } else if (input.openingReceivableLineId) {
          const precheckOpening = await tx.moneyLine.findUnique({
            where: { id: input.openingReceivableLineId },
            select: { id: true, matterId: true, clientMatterPartyId: true },
          });
          if (!precheckOpening) {
            throw new NotFoundError('سطر الرصيد الافتتاحي المطلوب تخفيضه غير موجود.');
          }
          if (
            precheckOpening.matterId !== input.matterId ||
            precheckOpening.clientMatterPartyId !== input.clientMatterPartyId
          ) {
            throw new ScopeMismatchError('سطر الرصيد الافتتاحي المحدد لا يتبع نفس الملف أو الموكل.');
          }

          const openingRows = await tx.$queryRaw<
            Array<{
              id: string;
              matter_id: string | null;
              client_matter_party_id: string | null;
              side: string;
              amount_piastres: bigint;
              line_description: string | null;
              account_type: string;
              tx_kind: string;
              tx_status: string;
              tx_description: string;
              is_reversed: boolean;
            }>
          >`
            SELECT ml."id", ml."matter_id", ml."client_matter_party_id", ml."side"::text AS side,
                   ml."amount_piastres", ml."description" AS line_description,
                   ma."type"::text AS account_type, mt."kind"::text AS tx_kind,
                   mt."status"::text AS tx_status, mt."description" AS tx_description,
                   EXISTS (
                     SELECT 1 FROM public."money_transaction" rev
                     WHERE rev."reversal_of_id" = mt."id"
                       AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                       AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                   ) AS is_reversed
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."id" = ${input.openingReceivableLineId}
            FOR NO KEY UPDATE OF ml
          `;
          const ol = openingRows[0];
          if (!ol) {
            throw new NotFoundError('سطر الرصيد الافتتاحي المطلوب تخفيضه غير موجود.');
          }
          if (ol.is_reversed) {
            throw new AlreadyReversedError('تم عكس الرصيد الافتتاحي بالكامل ولا يمكن تخفيضه.');
          }
          if (
            ol.tx_kind !== 'OPENING_BALANCE' ||
            ol.tx_status !== 'POSTED' ||
            ol.account_type !== 'FEE_RECEIVABLE' ||
            ol.side !== 'DEBIT'
          ) {
            throw new UnsupportedTransitionError('سطر الرصيد الافتتاحي المحدد غير صالح للتخفيض.');
          }
          targetReceivableLineId = ol.id;
          targetDescription = ol.line_description ?? ol.tx_description ?? 'رصيد أتعاب افتتاحي';
          targetOriginalAmount = ol.amount_piastres;
        }

        const allocMap = await computeNetAllocatedMap(tx, [targetReceivableLineId]);
        const allocated = allocMap.get(targetReceivableLineId) ?? 0n;
        const remaining = targetOriginalAmount - allocated;
        if (amount > remaining) {
          throw new ExcessAllocationError(
            `مبلغ تخفيض الأتعاب (${formatEgpPiastres(amount)}) يتجاوز الرصيد المتبقي المستحق على البند (${formatEgpPiastres(remaining > 0n ? remaining : 0n)}).`
          );
        }

        const feeBasisAccountId = await ensureMatterClientAccount(
          tx,
          'FEE_BASIS',
          input.matterId,
          input.clientMatterPartyId
        );
        const feeReceivableAccountId = await ensureMatterClientAccount(
          tx,
          'FEE_RECEIVABLE',
          input.matterId,
          input.clientMatterPartyId
        );

        const adjTx = await tx.moneyTransaction.create({
          data: {
            kind: 'FEE_ADJUSTMENT',
            status: 'POSTED',
            transactionDate: txDateUtc,
            currency: EGP_CURRENCY,
            totalAmountPiastres: amount,
            paymentMethod: null,
            reference: input.reference ?? null,
            description: input.description ?? `تخفيض أتعاب غير نقدي (${targetDescription})`,
            reason: input.reason,
            matterId: input.matterId,
            idempotencyRecordId,
            postedById: actor.id,
            postedAt: new Date(),
            createdById: actor.id,
          },
        });
        adjTxId = adjTx.id;

        await tx.moneyLine.create({
          data: {
            transactionId: adjTx.id,
            accountId: feeBasisAccountId,
            side: 'DEBIT',
            amountPiastres: amount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.reason,
          },
        });

        const crRecvLine = await tx.moneyLine.create({
          data: {
            transactionId: adjTx.id,
            accountId: feeReceivableAccountId,
            side: 'CREDIT',
            amountPiastres: amount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.reason,
          },
        });

        if (options?.simulateAllocationFailure) {
          throw new Error('Simulated allocation failure for T15b fee adjustment atomicity test');
        }

        await tx.moneyAllocation.create({
          data: {
            settlementLineId: crRecvLine.id,
            receivableLineId: targetReceivableLineId,
            amountPiastres: amount,
            currency: EGP_CURRENCY,
            action: 'APPLY',
            createdById: actor.id,
          },
        });
      } else {
        const precheckSource = await tx.moneyTransaction.findUnique({
          where: { id: input.sourceTransactionId },
          select: {
            id: true,
            matterId: true,
            status: true,
            kind: true,
            reversedBy: { select: { status: true, kind: true } },
            lines: {
              select: {
                id: true,
                matterId: true,
                clientMatterPartyId: true,
                side: true,
                account: { select: { type: true } },
              },
            },
          },
        });
        if (!precheckSource) {
          throw new NotFoundError('معاملة التحصيل الأصلية غير موجودة.');
        }
        if (precheckSource.matterId !== null && precheckSource.matterId !== input.matterId) {
          throw new ScopeMismatchError('معاملة التحصيل الأصلية لا تتبع نفس ملف القضية.');
        }
        if (precheckSource.status !== 'POSTED') {
          throw new FinanceValidationError('لا يمكن إعادة تصنيف معاملة غير مرحلة.');
        }
        if (
          precheckSource.reversedBy?.status === 'POSTED' &&
          precheckSource.reversedBy?.kind === 'REVERSAL'
        ) {
          throw new AlreadyReversedError('تم عكس معاملة التحصيل الأصلية بالكامل مسبقاً.');
        }
        if (precheckSource.kind !== 'FEE_PAYMENT' && precheckSource.kind !== 'MIXED_RECEIPT') {
          throw new FinanceValidationError(
            'إعادة التصنيف إلى دفعة مقدمة متاحة فقط لمعاملات تحصيل الأتعاب.'
          );
        }
        const precheckFeeLine = precheckSource.lines.find(
          (l) =>
            l.account.type === 'FEE_RECEIVABLE' &&
            l.side === 'CREDIT' &&
            l.matterId === input.matterId &&
            l.clientMatterPartyId === input.clientMatterPartyId
        );
        if (!precheckFeeLine) {
          throw new ScopeMismatchError(
            'لم يتم العثور على سطر تحصيل أتعاب مطابق لهذا الموكل في المعاملة المحددة.'
          );
        }

        await tx.$queryRaw`
          SELECT "id" FROM public."money_transaction"
          WHERE "id" = ${input.sourceTransactionId}
          FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT "id" FROM public."money_line"
          WHERE "id" = ${precheckFeeLine.id}
          FOR NO KEY UPDATE
        `;

        const sourceTx = await tx.moneyTransaction.findUnique({
          where: { id: input.sourceTransactionId },
          include: {
            reversedBy: { select: { status: true, kind: true } },
            lines: {
              include: {
                account: { select: { id: true, type: true } },
                settlementAllocations: {
                  include: {
                    adjustmentTransaction: {
                      select: {
                        kind: true,
                        reversedBy: { select: { status: true, kind: true } },
                      },
                    },
                  },
                  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
        });

        if (!sourceTx) {
          throw new NotFoundError('معاملة التحصيل الأصلية غير موجودة.');
        }
        if (sourceTx.matterId !== null && sourceTx.matterId !== input.matterId) {
          throw new ScopeMismatchError('معاملة التحصيل الأصلية لا تتبع نفس ملف القضية.');
        }
        if (sourceTx.status !== 'POSTED') {
          throw new FinanceValidationError('لا يمكن إعادة تصنيف معاملة غير مرحلة.');
        }
        if (
          sourceTx.reversedBy?.status === 'POSTED' &&
          sourceTx.reversedBy?.kind === 'REVERSAL'
        ) {
          throw new AlreadyReversedError('تم عكس معاملة التحصيل الأصلية بالكامل مسبقاً.');
        }
        if (sourceTx.kind !== 'FEE_PAYMENT' && sourceTx.kind !== 'MIXED_RECEIPT') {
          throw new FinanceValidationError(
            'إعادة التصنيف إلى دفعة مقدمة متاحة فقط لمعاملات تحصيل الأتعاب.'
          );
        }

        const feeCreditLine = sourceTx.lines.find(
          (l) =>
            l.account.type === 'FEE_RECEIVABLE' &&
            l.side === 'CREDIT' &&
            l.matterId === input.matterId &&
            l.clientMatterPartyId === input.clientMatterPartyId
        );
        if (!feeCreditLine) {
          throw new ScopeMismatchError(
            'لم يتم العثور على سطر تحصيل أتعاب مطابق لهذا الموكل في المعاملة المحددة.'
          );
        }

        const refundedRows = await tx.$queryRaw<Array<{ total: string }>>`
          SELECT COALESCE(SUM(ml."amount_piastres"), 0)::text AS total
          FROM public."money_line" ml
          JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
          WHERE ml."original_line_id" = ${feeCreditLine.id}
            AND ml."side" = 'DEBIT'::"MoneyLineSide"
            AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
            AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
            AND NOT EXISTS (
              SELECT 1 FROM public."money_transaction" rev
              WHERE rev."reversal_of_id" = mt."id"
                AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
            )
        `;
        const alreadyRefunded = BigInt(refundedRows[0]?.total ?? '0');

        const releasedByAllocId = new Map<string, bigint>();
        let alreadyReclassified = 0n;
        for (const alloc of feeCreditLine.settlementAllocations) {
          if (alloc.action !== 'RELEASE' || !alloc.releasesAllocationId) continue;
          const adjRev =
            alloc.adjustmentTransaction?.reversedBy?.status === 'POSTED' &&
            alloc.adjustmentTransaction?.reversedBy?.kind === 'REVERSAL';
          if (adjRev) continue;
          releasedByAllocId.set(
            alloc.releasesAllocationId,
            (releasedByAllocId.get(alloc.releasesAllocationId) ?? 0n) + alloc.amountPiastres
          );
          if (alloc.adjustmentTransaction?.kind === 'FEE_ADJUSTMENT') {
            alreadyReclassified += alloc.amountPiastres;
          }
        }

        const lineAvailable = feeCreditLine.amountPiastres - alreadyRefunded - alreadyReclassified;
        if (amount > lineAvailable) {
          throw new RefundCapacityExceededError(
            `مبلغ إعادة التصنيف المطلوب (${formatEgpPiastres(amount)}) يتجاوز الرصيد المتاح من تحصيل الأتعاب (${formatEgpPiastres(lineAvailable > 0n ? lineAvailable : 0n)}).`
          );
        }

        const applyAllocs = feeCreditLine.settlementAllocations.filter((a) => a.action === 'APPLY');
        const releasePlan: Array<{
          allocationId: string;
          receivableLineId: string;
          amountPiastres: bigint;
        }> = [];

        if (input.allocationId) {
          const target = applyAllocs.find((a) => a.id === input.allocationId);
          if (!target) {
            throw new ScopeMismatchError('معرف التوزيع المحدد لا يتبع معاملة التحصيل.');
          }
          const rem = target.amountPiastres - (releasedByAllocId.get(target.id) ?? 0n);
          if (amount > rem) {
            throw new RefundCapacityExceededError('مبلغ إعادة التصنيف يتجاوز المتبقي من التوزيع المحدد.');
          }
          releasePlan.push({
            allocationId: target.id,
            receivableLineId: target.receivableLineId,
            amountPiastres: amount,
          });
        } else {
          let remainingToRelease = amount;
          for (const alloc of applyAllocs) {
            if (remainingToRelease <= 0n) break;
            const rem = alloc.amountPiastres - (releasedByAllocId.get(alloc.id) ?? 0n);
            if (rem <= 0n) continue;
            const take = rem < remainingToRelease ? rem : remainingToRelease;
            releasePlan.push({
              allocationId: alloc.id,
              receivableLineId: alloc.receivableLineId,
              amountPiastres: take,
            });
            remainingToRelease -= take;
          }
          if (remainingToRelease > 0n) {
            throw new RefundCapacityExceededError('لا توجد توزيعات نشطة كافية لإعادة تصنيف المبلغ المطلوب.');
          }
        }

        const feeReceivableAccountId = await ensureMatterClientAccount(
          tx,
          'FEE_RECEIVABLE',
          input.matterId,
          input.clientMatterPartyId
        );
        const clientAdvanceAccountId = await ensureMatterClientAccount(
          tx,
          'CLIENT_ADVANCE',
          input.matterId,
          input.clientMatterPartyId
        );

        const adjTx = await tx.moneyTransaction.create({
          data: {
            kind: 'FEE_ADJUSTMENT',
            status: 'POSTED',
            transactionDate: txDateUtc,
            currency: EGP_CURRENCY,
            totalAmountPiastres: amount,
            paymentMethod: null,
            reference: input.reference ?? null,
            description:
              input.description ?? `إعادة تصنيف غير نقدية من أتعاب إلى دفعة مقدمة (${sourceTx.description})`,
            reason: input.reason,
            matterId: input.matterId,
            idempotencyRecordId,
            postedById: actor.id,
            postedAt: new Date(),
            createdById: actor.id,
          },
        });
        adjTxId = adjTx.id;

        await tx.moneyLine.create({
          data: {
            transactionId: adjTx.id,
            accountId: feeReceivableAccountId,
            side: 'DEBIT',
            amountPiastres: amount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.reason,
          },
        });

        await tx.moneyLine.create({
          data: {
            transactionId: adjTx.id,
            accountId: clientAdvanceAccountId,
            side: 'CREDIT',
            amountPiastres: amount,
            currency: EGP_CURRENCY,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            description: input.reason,
          },
        });

        if (options?.simulateAllocationFailure) {
          throw new Error('Simulated allocation failure for T15b fee adjustment atomicity test');
        }

        if (releasePlan.length > 0) {
          const sortedReleasePlan = [...releasePlan].sort((a, b) =>
            a.receivableLineId < b.receivableLineId
              ? -1
              : a.receivableLineId > b.receivableLineId
                ? 1
                : a.allocationId < b.allocationId
                  ? -1
                  : a.allocationId > b.allocationId
                    ? 1
                    : 0
          );
          await tx.moneyAllocation.createMany({
            data: sortedReleasePlan.map((rel) => ({
              settlementLineId: feeCreditLine.id,
              receivableLineId: rel.receivableLineId,
              amountPiastres: rel.amountPiastres,
              currency: EGP_CURRENCY,
              action: 'RELEASE' as const,
              releasesAllocationId: rel.allocationId,
              adjustmentTransactionId: adjTx.id,
              createdById: actor.id,
            })),
          });
        }
      }

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'FINANCE_FEE_ADJUSTMENT_POSTED',
          entityType: 'MoneyTransaction',
          entityId: adjTxId,
          reason: input.reason,
          changedFields: {
            adjustmentType: input.adjustmentType,
            matterId: input.matterId,
            clientMatterPartyId: input.clientMatterPartyId,
            totalAmountPiastres: amount.toString(),
          },
        },
        { simulateFailure: options?.simulateFailure }
      );

      const lightPayload = {
        transactionId: adjTxId,
        matterId: input.matterId,
      };
      return {
        value: lightPayload,
        resultType: 'MoneyTransaction',
        resultId: adjTxId,
        resultPayload: lightPayload,
      };
    },
    async (_tx, resultId, resultPayload) => {
      const payloadObj =
        resultPayload && typeof resultPayload === 'object' && !Array.isArray(resultPayload)
          ? (resultPayload as Record<string, unknown>)
          : {};
      return {
        transactionId: resultId,
        matterId: typeof payloadObj.matterId === 'string' ? payloadObj.matterId : input.matterId,
      };
    }
  );

  return prisma.$transaction(
    async (tx) => {
      const loaded = await loadTransactionsDTO(
        tx,
        { id: lightResult.transactionId },
        undefined,
        { canReadDocuments }
      );
      const adjDTO = loaded[0];
      if (!adjDTO) {
        throw new NotFoundError('تعذر استرجاع نتيجة تسوية الأتعاب.');
      }
      const matterId = lightResult.matterId || adjDTO.matterId;
      if (!matterId) {
        throw new NotFoundError('تعذر تحديد ملف القضية لتسوية الأتعاب.');
      }
      const matterSummary = await computeMatterFinanceSummaryInternal(
        tx,
        matterId,
        canReadDocuments
      );
      return {
        transaction: adjDTO,
        receipt: null,
        matterSummary,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}
