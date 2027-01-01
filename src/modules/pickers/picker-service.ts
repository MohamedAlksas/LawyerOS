import { z } from 'zod';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import {
  queryCourtsPage,
  queryDeadlineDocumentsPage,
  queryFinanceMattersPage,
  queryPartiesPage,
  queryProductivityMattersPage,
  queryReceiptsPage,
  queryReportMattersPage,
  resolveCourtById,
  resolveDeadlineDocumentById,
  resolveFinanceMatterById,
  resolvePartyById,
  resolveProductivityMatterById,
  resolveReceiptById,
  resolveReportMatterById,
} from './picker-queries';
import {
  courtPickerQuerySchema,
  documentPickerQuerySchema,
  matterPickerQuerySchema,
  partyPickerQuerySchema,
  PickerValidationError,
  receiptPickerQuerySchema,
  type CourtPickerItemDTO,
  type CourtPickerQueryInput,
  type DeadlineDocumentPickerItemDTO,
  type DocumentPickerQueryInput,
  type FinanceMatterPickerItemDTO,
  type MatterPickerContext,
  type MatterPickerQueryInput,
  type PartyPickerContext,
  type PartyPickerItemDTO,
  type PartyPickerQueryInput,
  type PickerPageDTO,
  type PickerQueryOptions,
  type PickerResolveDTO,
  type ProductivityMatterPickerItemDTO,
  type ReceiptPickerItemDTO,
  type ReceiptPickerQueryInput,
  type ReportMatterPickerItemDTO,
} from './picker-types';

function parsePickerInput<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fieldErrors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path.length > 0 ? issue.path.join('.') : '_root';
    if (!(key in fieldErrors)) {
      fieldErrors[key] = issue.message;
    }
  }
  throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', fieldErrors);
}

function assertMatterContextAuthorized(actor: Actor, context: MatterPickerContext): void {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  if (context === 'finance_write' || context === 'finance_filter') {
    assertAuthorized(actor, 'READ_FINANCE');
  } else if (context === 'reports_active' || context === 'reports_all') {
    assertAuthorized(actor, 'EXPORT_DATA');
  }
}

function assertPartyContextAuthorized(actor: Actor, context: PartyPickerContext): void {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  assertAuthorized(actor, 'READ_FINANCE');
  if (context === 'reports_client') {
    assertAuthorized(actor, 'EXPORT_DATA');
  }
}

function assertCourtAuthorized(actor: Actor): void {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');
}

function assertReceiptAuthorized(actor: Actor): void {
  assertAuthorized(actor, 'EXPORT_DATA');
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  assertAuthorized(actor, 'READ_FINANCE');
}

function assertDocumentAuthorized(actor: Actor): void {
  assertAuthorized(actor, 'READ_DOCUMENTS');
  assertAuthorized(actor, 'READ_CLIENT_DATA');
}

function assertNoIdForList(raw: unknown): void {
  if (raw && typeof raw === 'object' && 'id' in raw && (raw as { id?: unknown }).id !== undefined) {
    throw new PickerValidationError('معاملات البحث أو العرض غير صالحة.', {
      id: 'لا يمكن تمرير معرف السجل في استعلام الصفحة.',
    });
  }
}

function peekRawContext(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && 'context' in raw) {
    return (raw as { context?: unknown }).context;
  }
  return undefined;
}

// ---------- Matters ----------

export async function listPickerProductivityMatters(
  actor: Actor,
  rawInput: { q?: string; page?: number; limit?: number } = {},
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<ProductivityMatterPickerItemDTO>> {
  assertMatterContextAuthorized(actor, 'productivity');
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(matterPickerQuerySchema, {
    ...rawInput,
    context: 'productivity',
  });
  return queryProductivityMattersPage(
    { q: parsed.q, page: parsed.page, limit: parsed.limit },
    opts
  );
}

export async function resolvePickerProductivityMatter(
  actor: Actor,
  id: string,
  opts?: PickerQueryOptions
): Promise<PickerResolveDTO<ProductivityMatterPickerItemDTO>> {
  assertMatterContextAuthorized(actor, 'productivity');
  const parsed = parsePickerInput(matterPickerQuerySchema, {
    context: 'productivity',
    id,
  });
  return resolveProductivityMatterById(parsed.id!, opts);
}

export async function listPickerFinanceMatters(
  actor: Actor,
  rawInput: {
    context: 'finance_write' | 'finance_filter';
    includeArchived?: boolean;
    q?: string;
    page?: number;
    limit?: number;
  },
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<FinanceMatterPickerItemDTO>> {
  assertMatterContextAuthorized(actor, 'finance_write');
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(matterPickerQuerySchema, rawInput);
  if (parsed.context !== 'finance_write' && parsed.context !== 'finance_filter') {
    throw new PickerValidationError('سياق البحث عن ملفات الحسابات غير صالح.', {
      context: 'يجب تحديد finance_write أو finance_filter.',
    });
  }
  return queryFinanceMattersPage(
    {
      context: parsed.context,
      includeArchived: parsed.includeArchived,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

export async function resolvePickerFinanceMatter(
  actor: Actor,
  id: string,
  context: 'finance_write' | 'finance_filter' = 'finance_write',
  opts?: PickerQueryOptions
): Promise<PickerResolveDTO<FinanceMatterPickerItemDTO>> {
  assertMatterContextAuthorized(actor, 'finance_write');
  const parsed = parsePickerInput(matterPickerQuerySchema, {
    context,
    id,
    ...(opts?.includeArchived !== undefined ? { includeArchived: opts.includeArchived } : {}),
  });
  if (parsed.context !== 'finance_write' && parsed.context !== 'finance_filter') {
    throw new PickerValidationError('سياق البحث عن ملفات الحسابات غير صالح.', {
      context: 'يجب تحديد finance_write أو finance_filter.',
    });
  }
  return resolveFinanceMatterById(parsed.id!, parsed.context, {
    ...opts,
    includeArchived: parsed.includeArchived,
  });
}

export async function listPickerReportMatters(
  actor: Actor,
  rawInput: {
    context: 'reports_active' | 'reports_all';
    includeArchived?: boolean;
    q?: string;
    page?: number;
    limit?: number;
  },
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<ReportMatterPickerItemDTO>> {
  assertMatterContextAuthorized(actor, 'reports_active');
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(matterPickerQuerySchema, rawInput);
  if (parsed.context !== 'reports_active' && parsed.context !== 'reports_all') {
    throw new PickerValidationError('سياق البحث عن ملفات التقارير غير صالح.', {
      context: 'يجب تحديد reports_active أو reports_all.',
    });
  }
  return queryReportMattersPage(
    {
      context: parsed.context,
      includeArchived: parsed.includeArchived,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

export async function resolvePickerReportMatter(
  actor: Actor,
  id: string,
  context: 'reports_active' | 'reports_all' = 'reports_all',
  opts?: PickerQueryOptions
): Promise<PickerResolveDTO<ReportMatterPickerItemDTO>> {
  assertMatterContextAuthorized(actor, 'reports_active');
  const parsed = parsePickerInput(matterPickerQuerySchema, {
    context,
    id,
    ...(opts?.includeArchived !== undefined ? { includeArchived: opts.includeArchived } : {}),
  });
  if (parsed.context !== 'reports_active' && parsed.context !== 'reports_all') {
    throw new PickerValidationError('سياق البحث عن ملفات التقارير غير صالح.', {
      context: 'يجب تحديد reports_active أو reports_all.',
    });
  }
  return resolveReportMatterById(parsed.id!, parsed.context, {
    ...opts,
    includeArchived: parsed.includeArchived,
  });
}

export async function searchPickerMatters(
  actor: Actor,
  rawInput: MatterPickerQueryInput,
  opts?: PickerQueryOptions
): Promise<
  | PickerPageDTO<ProductivityMatterPickerItemDTO>
  | PickerResolveDTO<ProductivityMatterPickerItemDTO>
  | PickerPageDTO<FinanceMatterPickerItemDTO>
  | PickerResolveDTO<FinanceMatterPickerItemDTO>
  | PickerPageDTO<ReportMatterPickerItemDTO>
  | PickerResolveDTO<ReportMatterPickerItemDTO>
> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  const rawContext = peekRawContext(rawInput);
  if (
    rawContext === 'productivity' ||
    rawContext === 'finance_write' ||
    rawContext === 'finance_filter' ||
    rawContext === 'reports_active' ||
    rawContext === 'reports_all'
  ) {
    assertMatterContextAuthorized(actor, rawContext);
  }
  const parsed = parsePickerInput(matterPickerQuerySchema, rawInput);
  assertMatterContextAuthorized(actor, parsed.context);

  if (parsed.context === 'productivity') {
    if (parsed.id !== undefined) {
      return resolveProductivityMatterById(parsed.id, opts);
    }
    return queryProductivityMattersPage(
      { q: parsed.q, page: parsed.page, limit: parsed.limit },
      opts
    );
  }
  if (parsed.context === 'finance_write' || parsed.context === 'finance_filter') {
    if (parsed.id !== undefined) {
      return resolveFinanceMatterById(parsed.id, parsed.context, {
        ...opts,
        includeArchived: parsed.includeArchived,
      });
    }
    return queryFinanceMattersPage(
      {
        context: parsed.context,
        includeArchived: parsed.includeArchived,
        q: parsed.q,
        page: parsed.page,
        limit: parsed.limit,
      },
      opts
    );
  }
  if (parsed.id !== undefined) {
    return resolveReportMatterById(parsed.id, parsed.context, {
      ...opts,
      includeArchived: parsed.includeArchived,
    });
  }
  return queryReportMattersPage(
    {
      context: parsed.context,
      includeArchived: parsed.includeArchived,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

// ---------- Parties ----------

export async function listPickerParties(
  actor: Actor,
  rawInput: Omit<PartyPickerQueryInput, 'id'>,
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<PartyPickerItemDTO>> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  assertAuthorized(actor, 'READ_FINANCE');
  if (peekRawContext(rawInput) === 'reports_client') {
    assertAuthorized(actor, 'EXPORT_DATA');
  }
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(partyPickerQuerySchema, rawInput);
  assertPartyContextAuthorized(actor, parsed.context);
  return queryPartiesPage(
    {
      context: parsed.context,
      includeArchived: parsed.includeArchived,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

export async function resolvePickerParty(
  actor: Actor,
  id: string,
  context: PartyPickerContext,
  opts?: PickerQueryOptions & { includeArchived?: boolean }
): Promise<PickerResolveDTO<PartyPickerItemDTO>> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  assertAuthorized(actor, 'READ_FINANCE');
  if (context === 'reports_client') {
    assertAuthorized(actor, 'EXPORT_DATA');
  }
  const parsed = parsePickerInput(partyPickerQuerySchema, {
    context,
    id,
    ...(opts?.includeArchived !== undefined ? { includeArchived: opts.includeArchived } : {}),
  });
  assertPartyContextAuthorized(actor, parsed.context);
  return resolvePartyById(
    parsed.id!,
    { context: parsed.context, includeArchived: parsed.includeArchived },
    opts
  );
}

export async function searchPickerParties(
  actor: Actor,
  rawInput: PartyPickerQueryInput,
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<PartyPickerItemDTO> | PickerResolveDTO<PartyPickerItemDTO>> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  assertAuthorized(actor, 'READ_FINANCE');
  if (peekRawContext(rawInput) === 'reports_client') {
    assertAuthorized(actor, 'EXPORT_DATA');
  }
  const parsed = parsePickerInput(partyPickerQuerySchema, rawInput);
  assertPartyContextAuthorized(actor, parsed.context);
  if (parsed.id !== undefined) {
    return resolvePartyById(
      parsed.id,
      { context: parsed.context, includeArchived: parsed.includeArchived },
      opts
    );
  }
  return queryPartiesPage(
    {
      context: parsed.context,
      includeArchived: parsed.includeArchived,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

// ---------- Courts ----------

export async function listPickerCourts(
  actor: Actor,
  rawInput: Omit<CourtPickerQueryInput, 'id'> = {},
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<CourtPickerItemDTO>> {
  assertCourtAuthorized(actor);
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(courtPickerQuerySchema, rawInput);
  return queryCourtsPage(
    {
      includeInactive: parsed.includeInactive,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

export async function resolvePickerCourt(
  actor: Actor,
  id: string,
  opts?: PickerQueryOptions & { includeInactive?: boolean }
): Promise<PickerResolveDTO<CourtPickerItemDTO>> {
  assertCourtAuthorized(actor);
  const parsed = parsePickerInput(courtPickerQuerySchema, {
    context: 'reports',
    id,
    ...(opts?.includeInactive !== undefined ? { includeInactive: opts.includeInactive } : {}),
  });
  return resolveCourtById(parsed.id!, { includeInactive: parsed.includeInactive }, opts);
}

export async function searchPickerCourts(
  actor: Actor,
  rawInput: CourtPickerQueryInput = {},
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<CourtPickerItemDTO> | PickerResolveDTO<CourtPickerItemDTO>> {
  assertCourtAuthorized(actor);
  const parsed = parsePickerInput(courtPickerQuerySchema, rawInput);
  if (parsed.id !== undefined) {
    return resolveCourtById(parsed.id, { includeInactive: parsed.includeInactive }, opts);
  }
  return queryCourtsPage(
    {
      includeInactive: parsed.includeInactive,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

// ---------- Receipts ----------

export async function listPickerReceipts(
  actor: Actor,
  rawInput: Omit<ReceiptPickerQueryInput, 'id'> = {},
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<ReceiptPickerItemDTO>> {
  assertReceiptAuthorized(actor);
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(receiptPickerQuerySchema, rawInput);
  return queryReceiptsPage({ q: parsed.q, page: parsed.page, limit: parsed.limit }, opts);
}

export async function resolvePickerReceipt(
  actor: Actor,
  id: string,
  opts?: PickerQueryOptions
): Promise<PickerResolveDTO<ReceiptPickerItemDTO>> {
  assertReceiptAuthorized(actor);
  const parsed = parsePickerInput(receiptPickerQuerySchema, { id });
  return resolveReceiptById(parsed.id!, opts);
}

export async function searchPickerReceipts(
  actor: Actor,
  rawInput: ReceiptPickerQueryInput = {},
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<ReceiptPickerItemDTO> | PickerResolveDTO<ReceiptPickerItemDTO>> {
  assertReceiptAuthorized(actor);
  const parsed = parsePickerInput(receiptPickerQuerySchema, rawInput);
  if (parsed.id !== undefined) {
    return resolveReceiptById(parsed.id, opts);
  }
  return queryReceiptsPage({ q: parsed.q, page: parsed.page, limit: parsed.limit }, opts);
}

// ---------- Deadline linkable documents ----------

export async function listPickerDeadlineDocuments(
  actor: Actor,
  rawInput: Omit<DocumentPickerQueryInput, 'id'>,
  opts?: PickerQueryOptions
): Promise<PickerPageDTO<DeadlineDocumentPickerItemDTO>> {
  assertDocumentAuthorized(actor);
  assertNoIdForList(rawInput);
  const parsed = parsePickerInput(documentPickerQuerySchema, rawInput);
  return queryDeadlineDocumentsPage(
    {
      matterId: parsed.matterId,
      proceedingId: parsed.proceedingId,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}

export async function resolvePickerDeadlineDocument(
  actor: Actor,
  id: string,
  matterId: string,
  opts?: PickerQueryOptions
): Promise<PickerResolveDTO<DeadlineDocumentPickerItemDTO>> {
  assertDocumentAuthorized(actor);
  const parsed = parsePickerInput(documentPickerQuerySchema, { id, matterId });
  return resolveDeadlineDocumentById(parsed.id!, parsed.matterId, opts);
}

export async function searchPickerDeadlineDocuments(
  actor: Actor,
  rawInput: DocumentPickerQueryInput,
  opts?: PickerQueryOptions
): Promise<
  PickerPageDTO<DeadlineDocumentPickerItemDTO> | PickerResolveDTO<DeadlineDocumentPickerItemDTO>
> {
  assertDocumentAuthorized(actor);
  const parsed = parsePickerInput(documentPickerQuerySchema, rawInput);
  if (parsed.id !== undefined) {
    return resolveDeadlineDocumentById(parsed.id, parsed.matterId, opts);
  }
  return queryDeadlineDocumentsPage(
    {
      matterId: parsed.matterId,
      proceedingId: parsed.proceedingId,
      q: parsed.q,
      page: parsed.page,
      limit: parsed.limit,
    },
    opts
  );
}
