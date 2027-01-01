import type { DocumentScanStatus, Prisma, PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  normalizeArabicDigits,
  normalizeArabicText,
  normalizePhone,
  stripBidiMarks,
} from '@/lib/normalization';
import { getScanStatusLabel } from '@/modules/documents/document-types';
import {
  DEFAULT_PICKER_LIMIT,
  MAX_PICKER_LIMIT,
  MAX_PICKER_PAGE,
  type CourtPickerItemDTO,
  type DeadlineDocumentPickerItemDTO,
  type FinanceMatterPickerItemDTO,
  type PartyPickerContext,
  type PartyPickerItemDTO,
  type PickerPageDTO,
  type PickerQueryOptions,
  type PickerResolveDTO,
  type ProductivityMatterPickerItemDTO,
  type ReceiptPickerItemDTO,
  type ReportMatterPickerItemDTO,
} from './picker-types';

// Exact labels matching src/modules/productivity/productivity-service.ts
function buildDocketLabel(proceeding: {
  numberText?: string | null;
  yearLabel?: string | null;
}): string {
  return proceeding.numberText
    ? `${proceeding.numberText}${proceeding.yearLabel ? ` / ${proceeding.yearLabel}` : ''}`
    : 'الرقم غير مستكمل';
}

function buildProceedingLabel(proceeding: {
  court?: { name: string } | null;
  numberText?: string | null;
  yearLabel?: string | null;
}): string {
  const court = proceeding.court?.name ?? 'محكمة غير محددة';
  return `${court} — ${buildDocketLabel(proceeding)}`;
}

interface ParsedSearchQuery {
  raw: string;
  digits: string;
  arabic: string;
  phone: string | null;
  docketPair: {
    number: string;
    year: string;
    rawNumber: string;
    rawYear: string;
  } | null;
}

const SLASH_DOCKET_RE = /^([^/\s]+)\s*\/\s*([^/\s]+)$/;
const LETTER_RE = /\p{L}/u;

function parseSearchQuery(q: string | undefined): ParsedSearchQuery | null {
  if (!q) return null;
  const raw = stripBidiMarks(q).trim();
  if (!raw) return null;

  const digits = normalizeArabicDigits(raw);
  const arabic = normalizeArabicText(raw);

  let docketPair: ParsedSearchQuery['docketPair'] = null;
  const pairMatch = SLASH_DOCKET_RE.exec(raw);
  if (pairMatch) {
    const rawNumber = pairMatch[1];
    const rawYear = pairMatch[2];
    const number = normalizeArabicText(rawNumber);
    const year = normalizeArabicText(rawYear);
    if (number && year) {
      docketPair = { number, year, rawNumber, rawYear };
    }
  }

  let phone: string | null = null;
  if (!docketPair && !LETTER_RE.test(raw)) {
    const normalizedPhone = normalizePhone(raw);
    if (normalizedPhone.length >= 2) {
      phone = normalizedPhone;
    }
  }

  return { raw, digits, arabic, phone, docketPair };
}

function normalizePagination(page: number, limit: number): {
  page: number;
  limit: number;
  skip: number;
} {
  const safePage = Number.isFinite(page)
    ? Math.min(Math.max(Math.trunc(page), 1), MAX_PICKER_PAGE)
    : 1;
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 1), MAX_PICKER_LIMIT)
    : DEFAULT_PICKER_LIMIT;
  return {
    page: safePage,
    limit: safeLimit,
    skip: (safePage - 1) * safeLimit,
  };
}

type PickerDbClient = PrismaClient | Prisma.TransactionClient;

type PickerQueryCallOptions = Omit<PickerQueryOptions, 'prisma'> & {
  prisma?: PickerDbClient;
};

function resolveDb(opts?: PickerQueryCallOptions): PickerDbClient {
  return opts?.prisma ?? getPrismaClient();
}

function buildEmptyPage<T>(
  page: number,
  limit: number,
  total: number
): PickerPageDTO<T> {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    items: [],
    page,
    limit,
    total,
    totalPages,
    hasMore: false,
  };
}

function buildPageResult<T>(
  items: T[],
  page: number,
  limit: number,
  total: number
): PickerPageDTO<T> {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    items,
    page,
    limit,
    total,
    totalPages,
    hasMore: page < totalPages && items.length === limit,
  };
}

function buildProceedingSearchOr(search: ParsedSearchQuery): Prisma.ProceedingWhereInput[] {
  const clauses: Prisma.ProceedingWhereInput[] = [];

  if (search.docketPair) {
    const pairBranches: Prisma.ProceedingWhereInput[] = [
      {
        numberNormalized: { contains: search.docketPair.number, mode: 'insensitive' },
        yearNormalized: { contains: search.docketPair.year, mode: 'insensitive' },
      },
    ];
    if (
      search.docketPair.rawNumber !== search.docketPair.number ||
      search.docketPair.rawYear !== search.docketPair.year
    ) {
      pairBranches.push({
        numberText: { contains: search.docketPair.rawNumber, mode: 'insensitive' },
        yearLabel: { contains: search.docketPair.rawYear, mode: 'insensitive' },
      });
    }
    clauses.push({ OR: pairBranches });
  }

  clauses.push({ numberText: { contains: search.raw, mode: 'insensitive' } });
  clauses.push({ yearLabel: { contains: search.raw, mode: 'insensitive' } });
  if (search.digits !== search.raw) {
    clauses.push({ numberText: { contains: search.digits, mode: 'insensitive' } });
    clauses.push({ yearLabel: { contains: search.digits, mode: 'insensitive' } });
  }

  if (search.arabic.length > 0) {
    clauses.push({ numberNormalized: { contains: search.arabic, mode: 'insensitive' } });
    clauses.push({ yearNormalized: { contains: search.arabic, mode: 'insensitive' } });
    clauses.push({ court: { nameNormalized: { contains: search.arabic, mode: 'insensitive' } } });
  }

  return clauses;
}

function buildMatterSearchClause(
  search: ParsedSearchQuery,
  includeArchivedLinks: boolean
): Prisma.MatterWhereInput {
  const orClauses: Prisma.MatterWhereInput[] = [
    { fileCode: { contains: search.raw, mode: 'insensitive' } },
    { paperFileCode: { contains: search.raw, mode: 'insensitive' } },
    { title: { contains: search.raw, mode: 'insensitive' } },
  ];

  if (search.digits !== search.raw) {
    orClauses.push({ fileCode: { contains: search.digits, mode: 'insensitive' } });
    orClauses.push({ paperFileCode: { contains: search.digits, mode: 'insensitive' } });
  }

  if (search.arabic.length > 0) {
    orClauses.push({ titleNormalized: { contains: search.arabic, mode: 'insensitive' } });
    // Explicit trashedAt: null on singular MatterParty.party (not auto-scoped by visibleClient).
    orClauses.push({
      parties: {
        some: {
          party: {
            trashedAt: null,
            ...(includeArchivedLinks ? {} : { archivedAt: null }),
            nameNormalized: { contains: search.arabic, mode: 'insensitive' },
          },
        },
      },
    });
  }

  // Explicit trashedAt: null on Proceeding inside relation predicate.
  orClauses.push({
    proceedings: {
      some: {
        trashedAt: null,
        ...(includeArchivedLinks ? {} : { archivedAt: null }),
        OR: buildProceedingSearchOr(search),
      },
    },
  });

  return { OR: orClauses };
}

const MATTER_PICKER_ORDER_BY: Prisma.MatterOrderByWithRelationInput[] = [
  { updatedAt: 'desc' },
  { fileCode: 'asc' },
  { id: 'asc' },
];

const ACTIVE_MATTER_WHERE: Prisma.MatterWhereInput = {
  trashedAt: null,
  archivedAt: null,
  status: { not: 'ARCHIVED' },
};

const PRODUCTIVITY_MATTER_SELECT = {
  id: true,
  fileCode: true,
  title: true,
  status: true,
  parties: {
    where: {
      role: 'CLIENT',
      party: { trashedAt: null, archivedAt: null },
    },
    select: {
      party: {
        select: { name: true },
      },
    },
    orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    take: 1,
  },
  proceedings: {
    where: { trashedAt: null, archivedAt: null },
    select: {
      id: true,
      courtId: true,
      numberText: true,
      yearLabel: true,
      court: { select: { name: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.MatterSelect;

type ProductivityMatterRow = Prisma.MatterGetPayload<{
  select: typeof PRODUCTIVITY_MATTER_SELECT;
}>;

function mapProductivityMatter(row: ProductivityMatterRow): ProductivityMatterPickerItemDTO {
  return {
    id: row.id,
    fileCode: row.fileCode,
    title: row.title,
    status: row.status,
    primaryClientName: row.parties[0]?.party.name ?? null,
    proceedings: row.proceedings.map((p) => ({
      id: p.id,
      label: buildProceedingLabel(p),
      courtId: p.courtId,
      courtName: p.court.name,
    })),
  };
}

function buildFinanceMatterSelect(includeArchivedClients: boolean) {
  return {
    id: true,
    fileCode: true,
    title: true,
    status: true,
    archivedAt: true,
    parties: {
      where: {
        role: 'CLIENT',
        party: {
          trashedAt: null,
          ...(includeArchivedClients ? {} : { archivedAt: null }),
        },
      },
      select: {
        id: true,
        partyId: true,
        isPrimaryContact: true,
        billingEnabled: true,
        party: {
          select: { name: true },
        },
      },
      orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    },
  } satisfies Prisma.MatterSelect;
}

const FINANCE_MATTER_ACTIVE_SELECT = buildFinanceMatterSelect(false);
const FINANCE_MATTER_ALL_SELECT = buildFinanceMatterSelect(true);

type FinanceMatterRow = Prisma.MatterGetPayload<{
  select: typeof FINANCE_MATTER_ALL_SELECT;
}>;

function mapFinanceMatter(row: FinanceMatterRow): FinanceMatterPickerItemDTO {
  return {
    matterId: row.id,
    fileCode: row.fileCode,
    title: row.title,
    status: row.status,
    archived: row.archivedAt !== null || row.status === 'ARCHIVED',
    clients: row.parties.map((mp) => ({
      clientMatterPartyId: mp.id,
      partyId: mp.partyId,
      partyName: mp.party.name,
      isPrimaryContact: mp.isPrimaryContact,
      billingEnabled: mp.billingEnabled,
    })),
  };
}

function buildReportMatterSelect(includeArchivedClients: boolean) {
  return {
    id: true,
    fileCode: true,
    title: true,
    status: true,
    archivedAt: true,
    parties: {
      where: {
        role: 'CLIENT',
        party: {
          trashedAt: null,
          ...(includeArchivedClients ? {} : { archivedAt: null }),
        },
      },
      select: {
        party: {
          select: { name: true },
        },
      },
      orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: 1,
    },
  } satisfies Prisma.MatterSelect;
}

const REPORT_MATTER_ACTIVE_SELECT = buildReportMatterSelect(false);
const REPORT_MATTER_ALL_SELECT = buildReportMatterSelect(true);

type ReportMatterRow = Prisma.MatterGetPayload<{
  select: typeof REPORT_MATTER_ALL_SELECT;
}>;

function mapReportMatter(row: ReportMatterRow): ReportMatterPickerItemDTO {
  return {
    id: row.id,
    fileCode: row.fileCode,
    title: row.title,
    status: row.status,
    archived: row.archivedAt !== null || row.status === 'ARCHIVED',
    primaryClientName: row.parties[0]?.party.name ?? null,
  };
}

const PARTY_PICKER_SELECT = {
  id: true,
  name: true,
  kind: true,
  archivedAt: true,
  matterParties: {
    where: {
      role: 'CLIENT',
      matter: {
        trashedAt: null,
        archivedAt: null,
        status: { not: 'ARCHIVED' },
      },
    },
    select: {
      matter: {
        select: { fileCode: true },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 1,
  },
  _count: {
    select: {
      matterParties: {
        where: {
          role: 'CLIENT',
          matter: {
            trashedAt: null,
            archivedAt: null,
            status: { not: 'ARCHIVED' },
          },
        },
      },
    },
  },
} satisfies Prisma.PartySelect;

type PartyPickerRow = Prisma.PartyGetPayload<{
  select: typeof PARTY_PICKER_SELECT;
}>;

function mapParty(row: PartyPickerRow): PartyPickerItemDTO {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    archived: row.archivedAt !== null,
    primaryMatterFileCode: row.matterParties[0]?.matter.fileCode ?? null,
    activeClientMatterCount: row._count.matterParties,
  };
}

const COURT_PICKER_SELECT = {
  id: true,
  name: true,
  code: true,
  isActive: true,
} satisfies Prisma.CourtSelect;

type CourtPickerRow = Prisma.CourtGetPayload<{
  select: typeof COURT_PICKER_SELECT;
}>;

function mapCourt(row: CourtPickerRow): CourtPickerItemDTO {
  return {
    id: row.id,
    name: row.name,
    nameAr: row.name,
    code: row.code,
    isActive: row.isActive,
  };
}

const RECEIPT_PICKER_SELECT = {
  id: true,
  receiptNumber: true,
  payerName: true,
  amountPiastres: true,
  issuedAt: true,
} satisfies Prisma.ReceiptSelect;

type ReceiptPickerRow = Prisma.ReceiptGetPayload<{
  select: typeof RECEIPT_PICKER_SELECT;
}>;

function mapReceipt(row: ReceiptPickerRow): ReceiptPickerItemDTO {
  return {
    id: row.id,
    receiptNumber: row.receiptNumber,
    payerName: row.payerName,
    amountPiastres: row.amountPiastres.toString(),
    issuedAt: row.issuedAt.toISOString(),
  };
}

const DEADLINE_DOCUMENT_SELECT = {
  id: true,
  title: true,
  documentType: true,
  currentVersionId: true,
  proceedingId: true,
  hearingId: true,
  archivedAt: true,
  currentVersion: {
    select: {
      scanStatus: true,
    },
  },
} satisfies Prisma.DocumentSelect;

type DeadlineDocumentRow = Prisma.DocumentGetPayload<{
  select: typeof DEADLINE_DOCUMENT_SELECT;
}>;

function mapDeadlineDocument(row: DeadlineDocumentRow): DeadlineDocumentPickerItemDTO {
  const scanStatus: DocumentScanStatus = row.currentVersion?.scanStatus ?? 'PENDING';
  return {
    id: row.id,
    title: row.title,
    documentType: row.documentType,
    currentVersionId: row.currentVersionId,
    scanStatus,
    scanStatusLabel: row.currentVersion
      ? getScanStatusLabel(row.currentVersion.scanStatus)
      : 'غير جاهز',
    proceedingId: row.proceedingId,
    hearingId: row.hearingId,
    archived: row.archivedAt !== null,
  };
}

// 1. Productivity matters (paged)
export async function queryProductivityMattersPage(
  params: { q?: string; page: number; limit: number },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<ProductivityMatterPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);

  const where: Prisma.MatterWhereInput = search
    ? { AND: [ACTIVE_MATTER_WHERE, buildMatterSearchClause(search, false)] }
    : ACTIVE_MATTER_WHERE;

  opts?.onQuery?.('matter.count');
  const total = await db.matter.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('matter.findMany');
  const rows = await db.matter.findMany({
    where,
    select: PRODUCTIVITY_MATTER_SELECT,
    orderBy: MATTER_PICKER_ORDER_BY,
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapProductivityMatter), page, limit, total);
}

// 2. Productivity matter (direct ID resolve)
export async function resolveProductivityMatterById(
  id: string,
  opts?: PickerQueryCallOptions
): Promise<PickerResolveDTO<ProductivityMatterPickerItemDTO>> {
  const trimmedId = id.trim();
  if (!trimmedId) return { item: null };

  const db = resolveDb(opts);
  opts?.onQuery?.('matter.findFirst');
  const row = await db.matter.findFirst({
    where: {
      id: trimmedId,
      ...ACTIVE_MATTER_WHERE,
    },
    select: PRODUCTIVITY_MATTER_SELECT,
  });

  return { item: row ? mapProductivityMatter(row) : null };
}

// 3. Finance matters (paged)
export async function queryFinanceMattersPage(
  params: {
    context: 'finance_write' | 'finance_filter';
    includeArchived?: boolean;
    q?: string;
    page: number;
    limit: number;
  },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<FinanceMatterPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);
  const includeArchived =
    params.context === 'finance_filter' && params.includeArchived === true;

  const baseWhere: Prisma.MatterWhereInput = includeArchived
    ? { trashedAt: null }
    : {
        ...ACTIVE_MATTER_WHERE,
        parties: {
          some: {
            role: 'CLIENT',
            party: { trashedAt: null, archivedAt: null },
          },
        },
      };

  const where: Prisma.MatterWhereInput = search
    ? { AND: [baseWhere, buildMatterSearchClause(search, includeArchived)] }
    : baseWhere;

  opts?.onQuery?.('matter.count');
  const total = await db.matter.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('matter.findMany');
  const rows = await db.matter.findMany({
    where,
    select: includeArchived ? FINANCE_MATTER_ALL_SELECT : FINANCE_MATTER_ACTIVE_SELECT,
    orderBy: MATTER_PICKER_ORDER_BY,
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapFinanceMatter), page, limit, total);
}

// 4. Finance matter (direct ID resolve)
export async function resolveFinanceMatterById(
  id: string,
  context: 'finance_write' | 'finance_filter',
  opts?: PickerQueryCallOptions & { includeArchived?: boolean }
): Promise<PickerResolveDTO<FinanceMatterPickerItemDTO>> {
  const trimmedId = id.trim();
  if (!trimmedId) return { item: null };

  const db = resolveDb(opts);
  const includeArchived = context === 'finance_filter' && opts?.includeArchived === true;

  const where: Prisma.MatterWhereInput = includeArchived
    ? { id: trimmedId, trashedAt: null }
    : {
        id: trimmedId,
        ...ACTIVE_MATTER_WHERE,
        parties: {
          some: {
            role: 'CLIENT',
            party: { trashedAt: null, archivedAt: null },
          },
        },
      };

  opts?.onQuery?.('matter.findFirst');
  const row = await db.matter.findFirst({
    where,
    select: includeArchived ? FINANCE_MATTER_ALL_SELECT : FINANCE_MATTER_ACTIVE_SELECT,
  });

  return { item: row ? mapFinanceMatter(row) : null };
}

// 5. Report matters (paged)
export async function queryReportMattersPage(
  params: {
    context: 'reports_active' | 'reports_all';
    includeArchived?: boolean;
    q?: string;
    page: number;
    limit: number;
  },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<ReportMatterPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);
  const includeArchived =
    params.context === 'reports_all' ? (params.includeArchived ?? true) : false;

  const baseWhere: Prisma.MatterWhereInput = includeArchived
    ? { trashedAt: null }
    : ACTIVE_MATTER_WHERE;

  const where: Prisma.MatterWhereInput = search
    ? { AND: [baseWhere, buildMatterSearchClause(search, includeArchived)] }
    : baseWhere;

  opts?.onQuery?.('matter.count');
  const total = await db.matter.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('matter.findMany');
  const rows = await db.matter.findMany({
    where,
    select: includeArchived ? REPORT_MATTER_ALL_SELECT : REPORT_MATTER_ACTIVE_SELECT,
    orderBy: MATTER_PICKER_ORDER_BY,
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapReportMatter), page, limit, total);
}

// 6. Report matter (direct ID resolve)
export async function resolveReportMatterById(
  id: string,
  context: 'reports_active' | 'reports_all',
  opts?: PickerQueryCallOptions & { includeArchived?: boolean }
): Promise<PickerResolveDTO<ReportMatterPickerItemDTO>> {
  const trimmedId = id.trim();
  if (!trimmedId) return { item: null };

  const db = resolveDb(opts);
  const includeArchived = context === 'reports_all' ? (opts?.includeArchived ?? true) : false;

  opts?.onQuery?.('matter.findFirst');
  const row = await db.matter.findFirst({
    where: includeArchived
      ? { id: trimmedId, trashedAt: null }
      : { id: trimmedId, ...ACTIVE_MATTER_WHERE },
    select: includeArchived ? REPORT_MATTER_ALL_SELECT : REPORT_MATTER_ACTIVE_SELECT,
  });

  return { item: row ? mapReportMatter(row) : null };
}

function buildPartySearchClause(
  search: ParsedSearchQuery,
  context: PartyPickerContext,
  includeArchived: boolean
): Prisma.PartyWhereInput {
  const isClientContext =
    context === 'finance_statement' || context === 'reports_client';
  const orClauses: Prisma.PartyWhereInput[] = [
    { name: { contains: search.raw, mode: 'insensitive' } },
  ];

  if (search.arabic.length > 0) {
    orClauses.push({ nameNormalized: { contains: search.arabic, mode: 'insensitive' } });
  }

  if (search.phone) {
    orClauses.push({ primaryPhoneNormalized: { contains: search.phone, mode: 'insensitive' } });
    orClauses.push({ additionalPhonesNormalized: { has: search.phone } });
  }

  const matterOr: Prisma.MatterWhereInput[] = [
    { fileCode: { contains: search.raw, mode: 'insensitive' } },
    { paperFileCode: { contains: search.raw, mode: 'insensitive' } },
    {
      proceedings: {
        some: {
          trashedAt: null,
          ...(includeArchived ? {} : { archivedAt: null }),
          OR: buildProceedingSearchOr(search),
        },
      },
    },
  ];
  if (search.digits !== search.raw) {
    matterOr.push({ fileCode: { contains: search.digits, mode: 'insensitive' } });
    matterOr.push({ paperFileCode: { contains: search.digits, mode: 'insensitive' } });
  }

  // Explicit trashedAt: null on singular MatterParty.matter (not auto-scoped by visibleClient).
  orClauses.push({
    matterParties: {
      some: {
        ...(isClientContext ? { role: 'CLIENT' as const } : {}),
        matter: {
          trashedAt: null,
          ...(includeArchived ? {} : { archivedAt: null, status: { not: 'ARCHIVED' } }),
          OR: matterOr,
        },
      },
    },
  });

  return { OR: orClauses };
}

function getPartyOrderBy(context: PartyPickerContext): Prisma.PartyOrderByWithRelationInput[] {
  if (context === 'reports_client') {
    return [{ name: 'asc' }, { id: 'asc' }];
  }
  return [{ updatedAt: 'desc' }, { name: 'asc' }, { id: 'asc' }];
}

// 7. Parties (paged)
export async function queryPartiesPage(
  params: {
    context: PartyPickerContext;
    includeArchived?: boolean;
    q?: string;
    page: number;
    limit: number;
  },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<PartyPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);

  const isClientContext =
    params.context === 'finance_statement' || params.context === 'reports_client';
  const includeArchived = isClientContext && params.includeArchived === true;

  const baseWhere: Prisma.PartyWhereInput = {
    trashedAt: null,
    ...(includeArchived ? {} : { archivedAt: null }),
    ...(isClientContext
      ? {
          matterParties: {
            some: {
              role: 'CLIENT',
              matter: { trashedAt: null },
            },
          },
        }
      : {}),
  };

  const where: Prisma.PartyWhereInput = search
    ? { AND: [baseWhere, buildPartySearchClause(search, params.context, includeArchived)] }
    : baseWhere;

  opts?.onQuery?.('party.count');
  const total = await db.party.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('party.findMany');
  const rows = await db.party.findMany({
    where,
    select: PARTY_PICKER_SELECT,
    orderBy: getPartyOrderBy(params.context),
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapParty), page, limit, total);
}

// 8. Party (direct ID resolve)
export async function resolvePartyById(
  id: string,
  params: { context: PartyPickerContext; includeArchived?: boolean },
  opts?: PickerQueryCallOptions
): Promise<PickerResolveDTO<PartyPickerItemDTO>> {
  const trimmedId = id.trim();
  if (!trimmedId) return { item: null };

  const db = resolveDb(opts);
  const isClientContext =
    params.context === 'finance_statement' || params.context === 'reports_client';
  const includeArchived = isClientContext && params.includeArchived === true;

  const where: Prisma.PartyWhereInput = isClientContext
    ? {
        id: trimmedId,
        trashedAt: null,
        ...(includeArchived ? {} : { archivedAt: null }),
        matterParties: {
          some: {
            role: 'CLIENT',
            matter: { trashedAt: null },
          },
        },
      }
    : {
        id: trimmedId,
        trashedAt: null,
        archivedAt: null,
      };

  opts?.onQuery?.('party.findFirst');
  const row = await db.party.findFirst({
    where,
    select: PARTY_PICKER_SELECT,
  });

  return { item: row ? mapParty(row) : null };
}

// 9. Courts (paged)
export async function queryCourtsPage(
  params: { includeInactive?: boolean; q?: string; page: number; limit: number },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<CourtPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);

  const baseWhere: Prisma.CourtWhereInput = params.includeInactive ? {} : { isActive: true };
  let where: Prisma.CourtWhereInput = baseWhere;
  if (search) {
    const orClauses: Prisma.CourtWhereInput[] = [
      { name: { contains: search.raw, mode: 'insensitive' } },
      { code: { contains: search.raw, mode: 'insensitive' } },
    ];
    if (search.digits !== search.raw) {
      orClauses.push({ code: { contains: search.digits, mode: 'insensitive' } });
    }
    if (search.arabic.length > 0) {
      orClauses.push({ nameNormalized: { contains: search.arabic, mode: 'insensitive' } });
    }
    where = { AND: [baseWhere, { OR: orClauses }] };
  }

  opts?.onQuery?.('court.count');
  const total = await db.court.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('court.findMany');
  const rows = await db.court.findMany({
    where,
    select: COURT_PICKER_SELECT,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapCourt), page, limit, total);
}

// 10. Court (direct ID resolve)
export async function resolveCourtById(
  id: string,
  params: { includeInactive?: boolean },
  opts?: PickerQueryCallOptions
): Promise<PickerResolveDTO<CourtPickerItemDTO>> {
  const trimmedId = id.trim();
  if (!trimmedId) return { item: null };

  const db = resolveDb(opts);
  opts?.onQuery?.('court.findFirst');
  const row = await db.court.findFirst({
    where: {
      id: trimmedId,
      ...(params.includeInactive ? {} : { isActive: true }),
    },
    select: COURT_PICKER_SELECT,
  });

  return { item: row ? mapCourt(row) : null };
}

// 11. Receipts (paged) — posted immutable receipts are NEVER filtered by matter/party trashedAt
export async function queryReceiptsPage(
  params: { q?: string; page: number; limit: number },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<ReceiptPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);

  let where: Prisma.ReceiptWhereInput = {};
  if (search) {
    const orClauses: Prisma.ReceiptWhereInput[] = [
      { receiptNumber: { contains: search.raw, mode: 'insensitive' } },
      { payerName: { contains: search.raw, mode: 'insensitive' } },
      {
        transaction: {
          matter: {
            is: { fileCode: { contains: search.raw, mode: 'insensitive' } },
          },
        },
      },
    ];
    if (search.digits !== search.raw) {
      orClauses.push({ receiptNumber: { contains: search.digits, mode: 'insensitive' } });
      orClauses.push({
        transaction: {
          matter: {
            is: { fileCode: { contains: search.digits, mode: 'insensitive' } },
          },
        },
      });
    }
    if (search.arabic.length > 0) {
      orClauses.push({
        transaction: {
          payerParty: {
            is: { nameNormalized: { contains: search.arabic, mode: 'insensitive' } },
          },
        },
      });
      orClauses.push({
        transaction: {
          matter: {
            is: { titleNormalized: { contains: search.arabic, mode: 'insensitive' } },
          },
        },
      });
    }
    where = { OR: orClauses };
  }

  opts?.onQuery?.('receipt.count');
  const total = await db.receipt.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('receipt.findMany');
  const rows = await db.receipt.findMany({
    where,
    select: RECEIPT_PICKER_SELECT,
    orderBy: [{ issuedAt: 'desc' }, { receiptNumber: 'desc' }, { id: 'asc' }],
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapReceipt), page, limit, total);
}

// 12. Receipt (direct ID resolve) — posted immutable receipts remain resolvable
export async function resolveReceiptById(
  id: string,
  opts?: PickerQueryCallOptions
): Promise<PickerResolveDTO<ReceiptPickerItemDTO>> {
  const trimmedId = id.trim();
  if (!trimmedId) return { item: null };

  const db = resolveDb(opts);
  opts?.onQuery?.('receipt.findFirst');
  const row = await db.receipt.findFirst({
    where: { id: trimmedId },
    select: RECEIPT_PICKER_SELECT,
  });

  return { item: row ? mapReceipt(row) : null };
}

// 13. Deadline linkable documents (paged)
export async function queryDeadlineDocumentsPage(
  params: {
    matterId: string;
    proceedingId?: string;
    q?: string;
    page: number;
    limit: number;
  },
  opts?: PickerQueryCallOptions
): Promise<PickerPageDTO<DeadlineDocumentPickerItemDTO>> {
  const db = resolveDb(opts);
  const { page, limit, skip } = normalizePagination(params.page, params.limit);
  const search = parseSearchQuery(params.q);

  // Explicit trashedAt: null on nullable singular Document.matter / proceeding / hearing links.
  const andClauses: Prisma.DocumentWhereInput[] = [
    { matterId: params.matterId },
    { matter: { is: { trashedAt: null } } },
    { archivedAt: null },
    { currentVersionId: { not: null } },
    {
      currentVersion: {
        is: {
          uploadStatus: 'READY',
          scanStatus: { in: ['NOT_SCANNED_POLICY', 'CLEAN'] },
        },
      },
    },
    {
      OR: [
        { proceedingId: null },
        { proceeding: { is: { archivedAt: null, trashedAt: null } } },
      ],
    },
    {
      OR: [
        { hearingId: null },
        {
          hearing: {
            is: {
              trashedAt: null,
              proceeding: { archivedAt: null, trashedAt: null },
            },
          },
        },
      ],
    },
  ];

  if (params.proceedingId) {
    andClauses.push({
      OR: [
        { proceedingId: null, hearingId: null },
        { proceedingId: params.proceedingId },
        {
          hearing: {
            is: {
              proceedingId: params.proceedingId,
              trashedAt: null,
              proceeding: { archivedAt: null, trashedAt: null },
            },
          },
        },
      ],
    });
  }

  if (search) {
    const orClauses: Prisma.DocumentWhereInput[] = [
      { title: { contains: search.raw, mode: 'insensitive' } },
      {
        currentVersion: {
          is: { originalFilename: { contains: search.raw, mode: 'insensitive' } },
        },
      },
    ];
    if (search.digits !== search.raw) {
      orClauses.push({
        currentVersion: {
          is: { originalFilename: { contains: search.digits, mode: 'insensitive' } },
        },
      });
    }
    if (search.arabic.length > 0) {
      orClauses.push({ titleNormalized: { contains: search.arabic, mode: 'insensitive' } });
    }
    andClauses.push({ OR: orClauses });
  }

  const where: Prisma.DocumentWhereInput = { AND: andClauses };

  opts?.onQuery?.('document.count');
  const total = await db.document.count({ where });
  if (total === 0 || skip >= total) {
    return buildEmptyPage(page, limit, total);
  }

  opts?.onQuery?.('document.findMany');
  const rows = await db.document.findMany({
    where,
    select: DEADLINE_DOCUMENT_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    skip,
    take: limit,
  });

  return buildPageResult(rows.map(mapDeadlineDocument), page, limit, total);
}

// 14. Deadline linkable document (direct ID resolve) — preserves archived sourceDocumentId
export async function resolveDeadlineDocumentById(
  id: string,
  matterId: string,
  opts?: PickerQueryCallOptions
): Promise<PickerResolveDTO<DeadlineDocumentPickerItemDTO>> {
  const trimmedId = id.trim();
  const trimmedMatterId = matterId.trim();
  if (!trimmedId || !trimmedMatterId) return { item: null };

  const db = resolveDb(opts);
  opts?.onQuery?.('document.findFirst');
  const row = await db.document.findFirst({
    where: {
      id: trimmedId,
      matterId: trimmedMatterId,
      matter: { is: { trashedAt: null } },
    },
    select: DEADLINE_DOCUMENT_SELECT,
  });

  return { item: row ? mapDeadlineDocument(row) : null };
}
