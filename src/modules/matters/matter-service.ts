import { DocumentType, Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { Actor, Permission } from '@/modules/identity/types';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import { assertWritesAllowed, assertWritesAllowedInTx } from '@/modules/operations/backup-gate';
import { DOCUMENT_TYPE_LABELS_AR } from '@/modules/documents/document-types';
import { recordAuditEvent } from '@/lib/audit';
import { MAX_SEARCH_PAGE } from '@/lib/search-params';
import { normalizeArabicDigits, normalizeArabicText, normalizePhone, stripBidiMarks } from '@/lib/normalization';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  resolveConcurrentIdempotency,
  runWithIdempotencyRetry,
  type ClaimReplayResult,
} from '@/lib/idempotency';
import { allocateFileCode } from './file-code-allocator';
import { getCairoTodayDateString, parseCalendarDateToUtcDate } from '@/lib/cairo-date';
import {
  cancelSourceReminderJobsBatch,
  enqueueMissingSourceReminderJobsBatch,
} from '@/modules/reminders/reminder-outbox';
import {
  MatterDTO,
  MatterPartySummaryDTO,
  ProceedingSummaryDTO,
  ProceedingPartySummaryDTO,
  MatterAuthorizationSummaryDTO,
  DuplicateCourtWarningDTO,
  PartyMatterAssociationDTO,
  PartyMatterAssociationsResult,
  GetPartyMatterAssociationsParams,
  FindSimilarProceedingsParams,
  SimilarProceedingCandidateDTO,
  FindSimilarProceedingsResult,
  OpenMatterInput,
  OpenMatterResult,
  UpdateMatterInput,
  UpdateMatterResult,
  LinkMatterPartyInput,
  UpdateMatterPartyInput,
  UnlinkMatterPartyInput,
  AddProceedingInput,
  UpdateProceedingInput,
  LinkProceedingPartyInput,
  UnlinkProceedingPartyInput,
  LinkMatterAuthorizationInput,
  UnlinkMatterAuthorizationInput,
  SearchMattersParams,
  SearchMattersResult,
  MatterListItemDTO,
  ArchiveMatterInput,
  ReopenMatterInput,
  ArchiveProceedingInput,
  ReopenProceedingInput,
  LifecycleCommandResult,
  SearchProceedingsParams,
  SearchProceedingsResult,
  UnifiedSearchParams,
  UnifiedSearchResult,
  UnifiedSearchResultItem,
  openMatterSchema,
  updateMatterSchema,
  linkMatterPartySchema,
  updateMatterPartySchema,
  unlinkMatterPartySchema,
  addProceedingSchema,
  updateProceedingSchema,
  linkProceedingPartySchema,
  unlinkProceedingPartySchema,
  linkMatterAuthorizationSchema,
  unlinkMatterAuthorizationSchema,
  searchMattersParamsSchema,
  getPartyMatterAssociationsSchema,
  findSimilarProceedingsSchema,
  archiveMatterSchema,
  reopenMatterSchema,
  archiveProceedingSchema,
  reopenProceedingSchema,
  searchProceedingsParamsSchema,
  unifiedSearchParamsSchema,
  searchMatterClientsParamsSchema,
  parseCalendarDateToUtc,
  validateStrictCalendarDate,
  UnauthorizedError,
  MatterValidationError,
  LastClientRequiredError,
  PrimaryContactConflictError,
  CrossMatterLinkForbiddenError,
  ProceedingCycleDetectedError,
  ClientPoaDependencyError,
  InactiveReferenceSelectedError,
  ConcurrencyConflictError,
  NotFoundError,
  UnsupportedTransitionError,
  MatterArchivedError,
  ProceedingArchivedError,
  ActiveObligationError,
  hasCompleteProceedingRegistration,
} from './matter-types';

function extractOperationVersion(payload: unknown, fallback: number): number {
  if (payload && typeof payload === 'object' && 'version' in payload) {
    const v = (payload as { version?: unknown }).version;
    if (typeof v === 'number' && Number.isInteger(v)) {
      return v;
    }
  }
  return fallback;
}

export interface ServiceExecutionOptions {
  prismaOverride?: PrismaClient;
  tx?: Prisma.TransactionClient;
}

async function runMatterCommand<T>(
  prisma: PrismaClient,
  params: { actorId: string; commandType: string; key: string; payload: unknown },
  executeTx: (tx: Prisma.TransactionClient) => Promise<T>,
  onConcurrentReplay: (resolved: ClaimReplayResult) => Promise<T>,
  txOverride?: Prisma.TransactionClient
): Promise<T> {
  if (txOverride) {
    return executeTx(txOverride);
  }
  return runWithIdempotencyRetry(
    () =>
      prisma.$transaction(async (tx) => {
        await assertWritesAllowedInTx(tx);
        return executeTx(tx);
      }),
    async () => {
      const resolved = await resolveConcurrentIdempotency(prisma, params);
      if (!resolved) return { resolved: false };
      return { resolved: true, value: await onConcurrentReplay(resolved) };
    }
  );
}

interface MinimalIdempotencyPayload {
  operation?: string;
  resourceId?: string;
  version?: number;
  fileCode?: string;
  acknowledgedAt?: string;
}

function extractResourceId(claim: { resultId?: string | null; resultPayload?: unknown }): string {
  const resourceId = claim.resultId || (claim.resultPayload as MinimalIdempotencyPayload | null)?.resourceId;
  return resourceId ?? '';
}

function extractLifecycleResult(claim: { resultId?: string | null; resultPayload?: unknown }): LifecycleCommandResult | null {
  const payload = claim.resultPayload as Record<string, unknown> | null;
  if (!payload) return null;
  const id = (payload.id as string) || (payload.resourceId as string) || claim.resultId;
  if (!id || payload.version === undefined || !payload.status || !payload.updatedAt) {
    return null;
  }
  return {
    id,
    version: Number(payload.version),
    status: String(payload.status),
    archivedAt: (payload.archivedAt as string | null) ?? null,
    updatedAt: String(payload.updatedAt),
    operationVersion: Number(payload.operationVersion ?? payload.version),
  };
}

function formatZodError(err: z.ZodError): { message: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  let firstMessage: string | undefined;
  for (const issue of err.issues) {
    if (issue.code === 'unrecognized_keys') {
      const keys = (issue as { keys?: string[] }).keys ?? [];
      for (const key of keys) {
        const msg = `الحقل '${key}' غير مدعوم أو غير معترف به.`;
        if (!fieldErrors[key]) {
          fieldErrors[key] = msg;
        }
        if (!firstMessage) firstMessage = msg;
      }
      if (keys.length === 0) {
        const msg = 'يوجد حقول غير مدعومة أو غير معترف بها.';
        if (!fieldErrors['root']) fieldErrors['root'] = msg;
        if (!firstMessage) firstMessage = msg;
      }
    } else {
      const path = issue.path.join('.') || 'root';
      if (!fieldErrors[path]) {
        fieldErrors[path] = issue.message;
      }
      if (!firstMessage) firstMessage = issue.message;
    }
  }
  const message = firstMessage || 'بيانات الإدخال غير صالحة.';
  return { message, fieldErrors };
}

function assertActorAuthorized(actor: Actor | undefined | null, permission: Permission): Actor {
  if (!actor || !actor.id || !actor.role) {
    throw new UnauthorizedError('غير مصرح. يرجى تسجيل الدخول أولاً.');
  }
  assertAuthorized(actor, permission);
  return actor;
}

/**
 * Validates that a reference item is active for assignment under a row-level lock.
 * Preserves unchanged historical links during updates.
 */
async function validateActiveReferenceUnderLock(
  tx: Prisma.TransactionClient,
  type: 'COURT' | 'PRACTICE_AREA' | 'STORAGE_LOCATION',
  id: string | null | undefined,
  existingId?: string | null | undefined
): Promise<void> {
  if (!id) return;
  // Preserve historical unchanged references
  if (existingId && id === existingId) return;

  let isActive: boolean | null = null;
  if (type === 'COURT') {
    const rows = await tx.$queryRaw<Array<{ isActive: boolean }>>`
      SELECT "isActive" FROM "court" WHERE "id" = ${id} FOR SHARE;
    `;
    isActive = rows[0]?.isActive ?? null;
  } else if (type === 'PRACTICE_AREA') {
    const rows = await tx.$queryRaw<Array<{ isActive: boolean }>>`
      SELECT "isActive" FROM "practice_area" WHERE "id" = ${id} FOR SHARE;
    `;
    isActive = rows[0]?.isActive ?? null;
  } else if (type === 'STORAGE_LOCATION') {
    const rows = await tx.$queryRaw<Array<{ isActive: boolean }>>`
      SELECT "isActive" FROM "storage_location" WHERE "id" = ${id} FOR SHARE;
    `;
    isActive = rows[0]?.isActive ?? null;
  }

  if (isActive === null) {
    throw new NotFoundError('العنصر المرجعي المختار غير موجود.');
  }
  if (!isActive) {
    throw new InactiveReferenceSelectedError('العنصر المرجعي المختار غير نشط ولا يمكن استخدامه لقيود جديدة.');
  }
}

/**
 * Validates proceeding hierarchy to prevent cycles, self-linking, and cross-matter parenting.
 * Traverses up to 100 ancestors safely.
 */
async function validateProceedingHierarchy(
  tx: Prisma.TransactionClient,
  matterId: string,
  proceedingId: string | null,
  parentProceedingId: string | null,
  existingParentProceedingId?: string | null
): Promise<void> {
  if (!parentProceedingId) return;

  if (proceedingId && parentProceedingId === proceedingId) {
    throw new ProceedingCycleDetectedError('لا يمكن ربط القيد القضائي بنفسه.');
  }

  const parent = await tx.proceeding.findUnique({
    where: { id: parentProceedingId },
    select: { id: true, matterId: true, parentProceedingId: true, archivedAt: true },
  });

  if (!parent) {
    throw new NotFoundError('القيد القضائي الأصلي غير موجود.');
  }

  if (parent.matterId !== matterId) {
    throw new CrossMatterLinkForbiddenError('لا يمكن ربط قيد قضائي بقيد تابع لملف آخر.');
  }

  const isNewOrChangedParent = !proceedingId || parentProceedingId !== (existingParentProceedingId ?? null);
  if (isNewOrChangedParent && parent.archivedAt !== null) {
    throw new ProceedingArchivedError('لا يمكن ربط القيد القضائي بقيد أصلي مؤرشف.');
  }

  let currentId: string | null = parentProceedingId;
  let depth = 0;
  const MAX_DEPTH = 100;
  const visited = new Set<string>();
  if (proceedingId) visited.add(proceedingId);

  while (currentId) {
    if (visited.has(currentId)) {
      throw new ProceedingCycleDetectedError('تعذر حفظ القيد: تم اكتشاف حلقة تسلسل غير صالحة في درجات التقاضي.');
    }
    visited.add(currentId);
    depth++;
    if (depth > MAX_DEPTH) {
      throw new ProceedingCycleDetectedError('تجاوز الحد الأقصى المسموح به لعمق تسلسل القيود القضائية (100).');
    }

    const ancestor: { parentProceedingId: string | null } | null = await tx.proceeding.findUnique({
      where: { id: currentId },
      select: { parentProceedingId: true },
    });
    currentId = ancestor?.parentProceedingId ?? null;
  }
}

function validateProceedingCompleteness(
  status: string | undefined,
  numberText?: string | null,
  yearLabel?: string | null,
  registerType?: string | null,
  courtId?: string | null
): void {
  if (status && status !== 'DRAFT' && !hasCompleteProceedingRegistration({ numberText, yearLabel, registerType, courtId })) {
    throw new MatterValidationError(
      'لا يمكن تفعيل القيد القضائي بدون استكمال رقم الدعوى وسنة القيد ونوع الجدول والمحكمة.'
    );
  }
}

function resolveDefaultCapacityText(capacityText?: string | null, legalCapacity?: string | null): string {
  if (capacityText && capacityText.trim()) {
    return capacityText.trim().slice(0, 100);
  }
  switch (legalCapacity) {
    case 'PLAINTIFF': return 'مدعي';
    case 'DEFENDANT': return 'مدعى عليه';
    case 'APPELLANT': return 'مستأنف';
    case 'APPELLEE': return 'مستأنف ضده';
    case 'INTERVENOR': return 'متدخل';
    case 'OTHER': return 'صفة أخرى';
    default: return legalCapacity ? String(legalCapacity).slice(0, 100) : '';
  }
}

async function querySimilarProceedingRows(tx: Prisma.TransactionClient, params: FindSimilarProceedingsParams) {
  const normNumber =
    normalizeArabicText(params.numberText) ||
    normalizeArabicDigits(stripBidiMarks(params.numberText).trim()).toLowerCase();
  if (!normNumber) {
    return [];
  }
  const normYear =
    normalizeArabicText(params.yearLabel ?? '') ||
    normalizeArabicDigits(stripBidiMarks(params.yearLabel ?? '').trim()).toLowerCase();
  const registerType = normalizeArabicText(params.registerType ?? '');
  const normCircuit = normalizeArabicText(params.circuit ?? '');
  const normalizedYear = Prisma.sql`COALESCE(p."yearNormalized", btrim(lower(regexp_replace(
    translate(regexp_replace(coalesce(p."yearLabel", ''), '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
      '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'),
    '[[:space:]]+', ' ', 'g'
  ))))`;
  const yearMatches = normYear ? Prisma.sql`${normalizedYear} = ${normYear}` : Prisma.sql`FALSE`;
  const directMatch = normYear && registerType && normCircuit
    ? Prisma.sql`(${yearMatches}
        AND COALESCE(p."registerTypeNormalized", btrim(lower(regexp_replace(
          translate(regexp_replace(coalesce(p."registerType", ''), '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
            '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'),
          '[[:space:]]+', ' ', 'g'
        )))) = ${registerType}
        AND COALESCE(p."circuitNormalized", btrim(lower(regexp_replace(
          translate(regexp_replace(coalesce(p."circuit", ''), '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
            '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'),
          '[[:space:]]+', ' ', 'g'
        )))) = ${normCircuit})`
    : Prisma.sql`FALSE`;
  const exclude = params.excludeProceedingId
    ? Prisma.sql`AND p."id" <> ${params.excludeProceedingId}`
    : Prisma.empty;

  return tx.$queryRaw<Array<{
    id: string;
    matterId: string;
    courtId: string;
    instance: SimilarProceedingCandidateDTO['instance'];
    numberText: string;
    yearLabel: string | null;
    status: SimilarProceedingCandidateDTO['status'];
    matterFileCode: string;
    matterTitle: string;
    courtName: string;
    directMatch: boolean;
    yearMatches: boolean;
  }>>`
    SELECT p."id", p."matterId", p."courtId", p."instance", p."numberText", p."yearLabel", p."status",
      m."fileCode" AS "matterFileCode", m."title" AS "matterTitle", c."name" AS "courtName",
      ${directMatch} AS "directMatch", ${yearMatches} AS "yearMatches"
    FROM "proceeding" p
    JOIN "matter" m ON m."id" = p."matterId"
    JOIN "court" c ON c."id" = p."courtId"
    WHERE p.trashed_at IS NULL AND m.trashed_at IS NULL AND p."courtId" = ${params.courtId}
      AND p."archivedAt" IS NULL
      AND m."archivedAt" IS NULL
      AND m."status" <> 'ARCHIVED'
      AND (
        p."numberNormalized" = ${normNumber}
        OR (p."numberNormalized" IS NULL AND
            btrim(lower(regexp_replace(
              translate(regexp_replace(coalesce(p."numberText", ''), '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
                '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ', '01234567890123456789ااااهييو'),
              '[[:space:]]+', ' ', 'g'
            ))) = ${normNumber})
      )
      ${exclude}
    ORDER BY "directMatch" DESC, "yearMatches" DESC, p."createdAt" DESC, p."id" ASC
    LIMIT ${params.limit ?? 10}
  `;
}

async function checkProceedingCourtDuplicate(
  tx: Prisma.TransactionClient,
  input: Pick<AddProceedingInput, 'courtId' | 'numberText' | 'yearLabel' | 'registerType' | 'circuit'>,
  excludeProceedingId?: string,
): Promise<DuplicateCourtWarningDTO | null> {
  if (!input.numberText || !stripBidiMarks(input.numberText).trim()) return null;
  const [candidate] = await querySimilarProceedingRows(tx, {
    ...input,
    numberText: input.numberText,
    excludeProceedingId,
    limit: 1,
  });
  if (!candidate) return null;
  return {
    detected: true,
    message: candidate.directMatch
      ? 'تنبيه: يوجد قيد آخر مطابق في المحكمة والرقم والسنة ونوع القيد والدائرة.'
      : 'تنبيه: يوجد قيد مشابه في نفس المحكمة. راجع سنة القيد ونوعه ودائرته.',
    existingProceedingId: candidate.id,
    existingNumberText: candidate.numberText,
    existingYearLabel: candidate.yearLabel ?? '',
  };
}

type MatterWithRelations = Prisma.MatterGetPayload<{
  include: {
    practiceArea: true;
    paperLocation: true;
    parties: { include: { party: true } };
    proceedings: {
      include: {
        court: true;
        parentProceeding: { include: { court: true } };
        parties: { include: { matterParty: { include: { party: true } } } };
      };
    };
    authorizations: { include: { powerOfAttorney: { include: { party: true } } } };
  };
}>;

function mapMatterToDTO(raw: MatterWithRelations): MatterDTO {
  return {
    id: raw.id,
    fileCode: raw.fileCode,
    title: raw.title,
    kind: raw.kind,
    status: raw.status,
    archivedAt: raw.archivedAt ? raw.archivedAt.toISOString() : null,
    archiveReason: raw.archiveReason ?? null,
    practiceAreaId: raw.practiceAreaId ?? null,
    practiceAreaName: raw.practiceArea?.name ?? null,
    openingDate: raw.openingDate ? raw.openingDate.toISOString().slice(0, 10) : null,
    closingDate: raw.closingDate ? raw.closingDate.toISOString().slice(0, 10) : null,
    summary: raw.summary ?? null,
    notes: raw.notes ?? null,
    paperLocationId: raw.paperLocationId ?? null,
    paperLocationName: raw.paperLocation?.name ?? null,
    paperFileCode: raw.paperFileCode ?? null,
    verificationStatus: raw.verificationStatus ?? null,
    verifiedByName: raw.verifiedByName ?? null,
    verifiedDate: raw.verifiedDate ? raw.verifiedDate.toISOString().slice(0, 10) : null,
    version: raw.version,
    createdAt: raw.createdAt.toISOString(),
    updatedAt: raw.updatedAt.toISOString(),
    parties: raw.parties?.map((p) => ({
      id: p.id,
      matterId: p.matterId,
      partyId: p.partyId,
      partyName: p.party?.name ?? '',
      role: p.role,
      isPrimaryContact: p.isPrimaryContact,
      billingEnabled: p.billingEnabled,
      notes: p.notes ?? null,
      version: p.version,
      createdAt: p.createdAt.toISOString(),
    })),
    proceedings: raw.proceedings?.map((pr) => ({
      id: pr.id,
      matterId: pr.matterId,
      courtId: pr.courtId,
      courtName: pr.court?.name ?? '',
      instance: pr.instance,
      parentProceedingId: pr.parentProceedingId ?? null,
      parentProceedingSummary: pr.parentProceeding
        ? [
            pr.parentProceeding.court?.name,
            [pr.parentProceeding.numberText, pr.parentProceeding.yearLabel].filter(Boolean).join('/') || null,
          ]
            .filter(Boolean)
            .join(' - ') || null
        : null,
      registerType: pr.registerType ?? null,
      circuit: pr.circuit ?? null,
      numberText: pr.numberText ?? null,
      yearLabel: pr.yearLabel ?? null,
      numberNormalized: pr.numberNormalized ?? null,
      yearNormalized: pr.yearNormalized ?? null,
      filingDate: pr.filingDate ? pr.filingDate.toISOString().slice(0, 10) : null,
      claimAmount: pr.claimAmount ?? null,
      status: pr.status,
      archivedAt: pr.archivedAt ? pr.archivedAt.toISOString() : null,
      archiveReason: pr.archiveReason ?? null,
      version: pr.version,
      createdAt: pr.createdAt.toISOString(),
      parties: pr.parties?.map((pp) => ({
        id: pp.id,
        proceedingId: pp.proceedingId,
        matterPartyId: pp.matterPartyId,
        partyName: pp.matterParty?.party?.name ?? '',
        capacityText: pp.capacityText,
        legalCapacity: pp.legalCapacity ?? null,
        notes: pp.notes ?? null,
      })),
    })),
    authorizations: raw.authorizations?.map((a) => ({
      id: a.id,
      matterId: a.matterId,
      powerOfAttorneyId: a.powerOfAttorneyId,
      poaNumberText: a.powerOfAttorney?.poaNumberText ?? '',
      poaYearLabel: a.powerOfAttorney?.poaYearLabel ?? '',
      notarizationOffice: a.powerOfAttorney?.notarizationOffice ?? '',
      poaType: a.powerOfAttorney?.poaType ?? '',
      humanReviewStatus: a.powerOfAttorney?.humanReviewStatus ?? '',
      partyId: a.powerOfAttorney?.partyId ?? '',
      partyName: a.powerOfAttorney?.party?.name ?? '',
      createdAt: a.createdAt.toISOString(),
    })),
  };
}

async function getMatterInternal(
  prismaOrTx: PrismaClient | Prisma.TransactionClient,
  matterId: string
): Promise<MatterDTO> {
  const matter = await prismaOrTx.matter.findUnique({
    where: { id: matterId },
    include: {
      practiceArea: true,
      paperLocation: true,
      parties: {
        include: { party: true },
        orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      },
      proceedings: {
        include: {
          court: true,
          parentProceeding: { include: { court: true } },
          parties: { include: { matterParty: { include: { party: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      authorizations: {
        include: { powerOfAttorney: { include: { party: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });

  if (!matter) {
    throw new NotFoundError('ملف القضية غير موجود.');
  }

  return mapMatterToDTO(matter);
}

function toEasternArabicDigits(str: string): string {
  return str.replace(/[0-9]/g, (d) => String.fromCharCode(0x0660 + parseInt(d, 10)));
}

function normalizeArabicLetters(str: string): string {
  return str
    .replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/\u0640/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىئ]/g, 'ي')
    .replace(/ؤ/g, 'و');
}

function expandSearchVariants(query: string): string[] {
  const q = query.trim();
  const variants = new Set<string>([q]);

  const asciiDigits = normalizeArabicDigits(q);
  variants.add(asciiDigits);
  const easternDigits = toEasternArabicDigits(asciiDigits);
  variants.add(easternDigits);
  const normalizedText = normalizeArabicText(q);
  if (normalizedText) {
    variants.add(normalizedText);
  }

  for (const base of [q, asciiDigits, easternDigits, ...(normalizedText ? [normalizedText] : [])]) {
    variants.add(normalizeArabicLetters(base));
    const words = base.split(/\s+/);
    const alefVariants = ['ا', 'أ', 'إ', 'آ'];
    for (const alef of alefVariants) {
      const replaced = words.map((w) => w.replace(/^[اأإآٱ]/, alef)).join(' ');
      variants.add(replaced);
    }
    const toTaa = words.map((w) => w.replace(/ه$/, 'ة')).join(' ');
    variants.add(toTaa);
    const toHaa = words.map((w) => w.replace(/ة$/, 'ه')).join(' ');
    variants.add(toHaa);
    const toAlefMaqsura = words.map((w) => w.replace(/ي$/, 'ى')).join(' ');
    variants.add(toAlefMaqsura);
    const toYaa = words.map((w) => w.replace(/ى$/, 'ي')).join(' ');
    variants.add(toYaa);
  }

  return Array.from(variants).filter(Boolean);
}

async function getProceedingDTO(
  tx: PrismaClient | Prisma.TransactionClient,
  proceedingId: string
): Promise<ProceedingSummaryDTO> {
  const proceeding = await tx.proceeding.findUnique({
    where: { id: proceedingId },
    include: {
      court: true,
      parentProceeding: { include: { court: true } },
      parties: { include: { matterParty: { include: { party: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
    },
  });
  if (!proceeding) throw new NotFoundError('القيد القضائي غير موجود.');
  return {
    id: proceeding.id,
    matterId: proceeding.matterId,
    courtId: proceeding.courtId,
    courtName: proceeding.court.name,
    instance: proceeding.instance,
    parentProceedingId: proceeding.parentProceedingId,
    parentProceedingSummary: proceeding.parentProceeding
      ? [
          proceeding.parentProceeding.court.name,
          [proceeding.parentProceeding.numberText, proceeding.parentProceeding.yearLabel].filter(Boolean).join('/') || null,
        ]
          .filter(Boolean)
          .join(' - ') || null
      : null,
    registerType: proceeding.registerType,
    circuit: proceeding.circuit,
    numberText: proceeding.numberText,
    yearLabel: proceeding.yearLabel,
    numberNormalized: proceeding.numberNormalized ?? null,
    yearNormalized: proceeding.yearNormalized ?? null,
    filingDate: proceeding.filingDate ? proceeding.filingDate.toISOString().slice(0, 10) : null,
    claimAmount: proceeding.claimAmount,
    status: proceeding.status,
    archivedAt: proceeding.archivedAt ? proceeding.archivedAt.toISOString() : null,
    archiveReason: proceeding.archiveReason ?? null,
    version: proceeding.version,
    createdAt: proceeding.createdAt.toISOString(),
    parties: proceeding.parties.map((pp) => ({
      id: pp.id,
      proceedingId: pp.proceedingId,
      matterPartyId: pp.matterPartyId,
      partyName: pp.matterParty.party.name,
      capacityText: pp.capacityText,
      legalCapacity: pp.legalCapacity,
      notes: pp.notes,
    })),
  };
}

async function getProceedingPartyDTO(
  tx: PrismaClient | Prisma.TransactionClient,
  id: string
): Promise<ProceedingPartySummaryDTO> {
  const pp = await tx.proceedingParty.findUnique({
    where: { id },
    include: {
      matterParty: { include: { party: true } },
    },
  });
  if (!pp) throw new NotFoundError('صفة التقاضي غير موجودة.');
  return {
    id: pp.id,
    proceedingId: pp.proceedingId,
    matterPartyId: pp.matterPartyId,
    partyName: pp.matterParty.party.name,
    capacityText: pp.capacityText,
    legalCapacity: pp.legalCapacity,
    notes: pp.notes,
  };
}

async function getMatterAuthorizationDTO(
  tx: PrismaClient | Prisma.TransactionClient,
  authId: string
): Promise<MatterAuthorizationSummaryDTO> {
  const auth = await tx.matterAuthorization.findUnique({
    where: { id: authId },
    include: {
      powerOfAttorney: { include: { party: true } },
    },
  });
  if (!auth) throw new NotFoundError('ارتباط التوكيل غير موجود.');
  return {
    id: auth.id,
    matterId: auth.matterId,
    powerOfAttorneyId: auth.powerOfAttorneyId,
    poaNumberText: auth.powerOfAttorney.poaNumberText,
    poaYearLabel: auth.powerOfAttorney.poaYearLabel,
    notarizationOffice: auth.powerOfAttorney.notarizationOffice,
    poaType: auth.powerOfAttorney.poaType,
    humanReviewStatus: auth.powerOfAttorney.humanReviewStatus,
    partyId: auth.powerOfAttorney.partyId,
    partyName: auth.powerOfAttorney.party.name,
    createdAt: auth.createdAt.toISOString(),
  };
}

export async function openMatter(
  actor: Actor,
  rawInput: OpenMatterInput,
  options: ServiceExecutionOptions = {}
): Promise<OpenMatterResult> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: OpenMatterInput;
  try {
    input = openMatterSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const titleNormalized = normalizeArabicText(input.title);
  if (!titleNormalized) {
    throw new MatterValidationError('عنوان الملف لا يمكن أن يتكون من حركات أو تطويل فقط.');
  }

  const targetStatus = input.status ?? 'DRAFT';
  if (targetStatus === 'ACTIVE' && !input.initialClientId) {
    throw new LastClientRequiredError('لا يمكن فتح ملف نشط دون تحديد موكل أساسي على الأقل.');
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  const payloadForIdempotency = {
    title: input.title,
    kind: input.kind,
    status: input.status ?? null,
    practiceAreaId: input.practiceAreaId ?? null,
    openingDate: input.openingDate ?? null,
    summary: input.summary ?? null,
    notes: input.notes ?? null,
    paperLocationId: input.paperLocationId ?? null,
    initialClientId: input.initialClientId ?? null,
  };

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'openMatter',
      key: input.idempotencyKey,
      payload: payloadForIdempotency,
    },
    async (tx) => {
      // 1. Idempotency claim
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'openMatter',
        key: input.idempotencyKey,
        payload: payloadForIdempotency,
      });

      if (claim.isReplay) {
        const resourceId = extractResourceId(claim);
        const currentMatter = await getMatterInternal(tx, resourceId);
        const opVersion = extractOperationVersion(claim.resultPayload, 1);
        return {
          matter: currentMatter,
          fileCode: currentMatter.fileCode,
          operationVersion: opVersion,
        };
      }

      // 2. Validate references under lock
      await validateActiveReferenceUnderLock(tx, 'PRACTICE_AREA', input.practiceAreaId);
      await validateActiveReferenceUnderLock(tx, 'STORAGE_LOCATION', input.paperLocationId);

      // 3. Validate initial client if provided
      if (input.initialClientId) {
        const clientRows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
          SELECT "id", "archivedAt" FROM "party" WHERE "trashed_at" IS NULL AND "id" = ${input.initialClientId} FOR NO KEY UPDATE;
        `;
        const party = clientRows[0];
        if (!party || party.archivedAt !== null) {
          throw new MatterValidationError('الموكل المحدد غير موجود أو مؤرشف.');
        }
      }

      // 4. Atomically allocate fileCode (Cairo year sequence with SELECT ... FOR UPDATE)
      const fileCode = await allocateFileCode(tx);

      // Parse openingDate safely using strict calendar parsing
      const openingDateVal = parseCalendarDateToUtc(input.openingDate);

      // 5. Create Matter
      const matter = await tx.matter.create({
        data: {
          fileCode,
          title: input.title.trim(),
          titleNormalized: normalizeArabicText(input.title),
          kind: input.kind,
          status: targetStatus,
          practiceAreaId: input.practiceAreaId ?? null,
          openingDate: openingDateVal,
          summary: input.summary?.trim() || null,
          notes: input.notes?.trim() || null,
          paperLocationId: input.paperLocationId ?? null,
          version: 1,
          createdById: actor.id,
          updatedById: actor.id,
        },
      });

    if (matter.notes) {
      await tx.matterNoteRevision.create({ data: {
        matterId: matter.id, version: matter.version, notes: matter.notes,
        changedById: actor.id, createdAt: matter.createdAt,
      } });
    }

    // 6. Link initial client if provided
      if (input.initialClientId) {
        const initialMatterParty = await tx.matterParty.create({
          data: {
            matterId: matter.id,
            partyId: input.initialClientId,
            role: 'CLIENT',
            isPrimaryContact: true,
            billingEnabled: true,
            version: 1,
            createdById: actor.id,
            updatedById: actor.id,
          },
        });

        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'LINK_MATTER_PARTY',
          entityType: 'MatterParty',
          entityId: initialMatterParty.id,
          changedFields: { role: 'CLIENT', isPrimaryContact: true },
        });
      }

      // 7. Audit creation
      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'CREATE_MATTER',
        entityType: 'Matter',
        entityId: matter.id,
        changedFields: {
          fileCode: matter.fileCode,
          title: matter.title,
          kind: matter.kind,
          status: matter.status,
          practiceAreaId: matter.practiceAreaId,
          paperLocationId: matter.paperLocationId,
          openingDate: matter.openingDate ? matter.openingDate.toISOString().slice(0, 10) : null,
          summary: matter.summary,
          hasNotes: Boolean(matter.notes),
          initialClientId: input.initialClientId ?? null,
          version: 1,
        },
      });

      // 8. Fetch complete created Matter DTO
      const matterDTO = await getMatterInternal(tx, matter.id);
      const result: OpenMatterResult = {
        matter: matterDTO,
        fileCode,
        operationVersion: 1,
      };

      // 9. Complete idempotency with minimal safe metadata (zero confidential notes or party secrets)
      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'openMatter',
        key: input.idempotencyKey,
        resultType: 'OpenMatterResult',
        resultId: matter.id,
        resultPayload: {
          operation: 'OPEN_MATTER',
          resourceId: matter.id,
          fileCode,
          version: 1,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return result;
    },
    async (resolved) => {
      const resourceId = extractResourceId(resolved);
      const currentMatter = await getMatterInternal(prisma, resourceId);
      const opVersion = extractOperationVersion(resolved.resultPayload, 1);
      return {
        matter: currentMatter,
        fileCode: currentMatter.fileCode,
        operationVersion: opVersion,
      };
    },
    options.tx
  );
}

export async function updateMatter(
  actor: Actor,
  rawInput: UpdateMatterInput,
  options: ServiceExecutionOptions = {}
): Promise<UpdateMatterResult> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: UpdateMatterInput;
  try {
    input = updateMatterSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const statusStr = String(input.status);
  if (statusStr === 'ARCHIVED' || statusStr === 'DELETED') {
    throw new UnsupportedTransitionError('لا يمكن أرشفة الملف أو حذفه عبر التعديل المباشر. استخدم أمر الأرشفة المخصص.');
  }

  if (input.title !== undefined) {
    const titleNorm = normalizeArabicText(input.title);
    if (!titleNorm) {
      throw new MatterValidationError('عنوان الملف لا يمكن أن يتكون من حركات أو تطويل فقط.');
    }
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  const payloadForIdempotency = {
    id: input.id,
    expectedVersion: input.expectedVersion,
    title: input.title,
    kind: input.kind,
    status: input.status,
    practiceAreaId: input.practiceAreaId,
    openingDate: input.openingDate,
    closingDate: input.closingDate,
    summary: input.summary,
    notes: input.notes,
    paperLocationId: input.paperLocationId,
  };

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'updateMatter',
      key: input.idempotencyKey,
      payload: payloadForIdempotency,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'updateMatter',
        key: input.idempotencyKey,
        payload: payloadForIdempotency,
      });

      if (claim.isReplay) {
        const resourceId = extractResourceId(claim);
        const currentMatter = await getMatterInternal(tx, resourceId);
        const opVersion = extractOperationVersion(claim.resultPayload, currentMatter.version);
        return {
          matter: currentMatter,
          operationVersion: opVersion,
        };
      }

      // Lock matter row
      const [existing] = await tx.$queryRaw<Array<{
        id: string;
        version: number;
        status: string;
        archivedAt: Date | null;
        practiceAreaId: string | null;
        paperLocationId: string | null;
        openingDate: Date | null;
        closingDate: Date | null;
        notes: string | null;
        updatedAt: Date;
        updatedById: string;
      }>>`
        SELECT "id", "version", "status", "archivedAt", "practiceAreaId", "paperLocationId", "openingDate", "closingDate", "notes", "updatedAt", "updatedById"
        FROM "matter"
        WHERE "trashed_at" IS NULL AND "id" = ${input.id}
        FOR UPDATE;
      `;

      if (!existing) {
        throw new NotFoundError('ملف القضية غير موجود.');
      }

      if (existing.status === 'ARCHIVED' || existing.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن تعديله. يرجى إلغاء الأرشفة أولاً.');
      }

      if (existing.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      // Validate references under lock (preserving historical unchanged values)
      await validateActiveReferenceUnderLock(tx, 'PRACTICE_AREA', input.practiceAreaId, existing.practiceAreaId);
      await validateActiveReferenceUnderLock(tx, 'STORAGE_LOCATION', input.paperLocationId, existing.paperLocationId);

      // If transitioning to ACTIVE, enforce client check
      if (input.status === 'ACTIVE') {
        const clientCount = await tx.matterParty.count({
          where: { matterId: input.id, role: 'CLIENT', party: { archivedAt: null } },
        });
        if (clientCount === 0) {
          throw new LastClientRequiredError('لا يمكن تفعيل الملف بدون وجود موكل نشط واحد على الأقل.');
        }
      }

      const openingDateVal = input.openingDate !== undefined ? parseCalendarDateToUtc(input.openingDate) : undefined;
      let closingDateVal =
        input.closingDate !== undefined
          ? parseCalendarDateToUtc(input.closingDate)
          : existing.status === 'CLOSED' && input.status !== 'CLOSED'
            ? null
            : undefined;
      if (input.status !== 'CLOSED') {
        if (
          closingDateVal !== undefined &&
          closingDateVal !== null &&
          existing.status === 'CLOSED' &&
          existing.closingDate &&
          closingDateVal.getTime() === existing.closingDate.getTime()
        ) {
          closingDateVal = null;
        } else if (closingDateVal !== undefined && closingDateVal !== null) {
          throw new MatterValidationError(
            'لا يمكن تحديد تاريخ إغلاق لملف قضية غير مغلق.',
            { closingDate: 'تاريخ الإغلاق مخصص للملفات المغلقة فقط.' }
          );
        }
      }
      const effectiveOpeningDate = openingDateVal !== undefined ? openingDateVal : existing.openingDate;
      const effectiveClosingDate = closingDateVal !== undefined ? closingDateVal : existing.closingDate;
      if (
        effectiveOpeningDate &&
        effectiveClosingDate &&
        effectiveOpeningDate.getTime() > effectiveClosingDate.getTime()
      ) {
        throw new MatterValidationError(
          'تاريخ إغلاق الملف لا يمكن أن يكون قبل تاريخ الفتح.',
          { closingDate: 'تاريخ إغلاق الملف لا يمكن أن يكون قبل تاريخ الفتح.' }
        );
      }

      const nextVersion = existing.version + 1;
      const notes = input.notes === undefined ? existing.notes : input.notes?.trim() || null;
      const notesChanged = notes !== (existing.notes || null);
      const paperLocationId = input.paperLocationId === undefined ? existing.paperLocationId : input.paperLocationId;
      if (notesChanged) {
        const hasHistory = await tx.matterNoteRevision.count({ where: { matterId: input.id } });
        if (!hasHistory && existing.notes) {
          await tx.matterNoteRevision.create({ data: {
            matterId: input.id, version: existing.version, notes: existing.notes,
            changedById: existing.updatedById, createdAt: existing.updatedAt,
          } });
        }
        await tx.matterNoteRevision.create({ data: {
          matterId: input.id, version: nextVersion, notes, changedById: actor.id,
        } });
      }

      await tx.matter.update({
        where: { id: input.id },
        data: {
          title: input.title.trim(),
          titleNormalized: normalizeArabicText(input.title),
          kind: input.kind,
          status: input.status,
          ...(input.practiceAreaId !== undefined ? { practiceAreaId: input.practiceAreaId ?? null } : {}),
          ...(openingDateVal !== undefined ? { openingDate: openingDateVal } : {}),
          ...(closingDateVal !== undefined ? { closingDate: closingDateVal } : {}),
          ...(input.summary !== undefined ? { summary: input.summary?.trim() || null } : {}),
          notes,
          paperLocationId,
          version: nextVersion,
          updatedById: actor.id,
        },
      });

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UPDATE_MATTER',
        entityType: 'Matter',
        entityId: input.id,
        changedFields: {
          title: input.title.trim(),
          status: input.status,
          kind: input.kind,
          practiceAreaId: input.practiceAreaId !== undefined ? (input.practiceAreaId ?? null) : existing.practiceAreaId,
          openingDate: effectiveOpeningDate ? effectiveOpeningDate.toISOString().slice(0, 10) : null,
          closingDate: effectiveClosingDate ? effectiveClosingDate.toISOString().slice(0, 10) : null,
          ...(input.summary !== undefined ? { summary: input.summary?.trim() || null } : {}),
          version: nextVersion,
          ...(notesChanged ? { noteRevision: nextVersion } : {}),
          ...(paperLocationId !== existing.paperLocationId ? { paperLocationId: { from: existing.paperLocationId, to: paperLocationId } } : {}),
        },
      });

      const matterDTO = await getMatterInternal(tx, input.id);
      const result: UpdateMatterResult = {
        matter: matterDTO,
        operationVersion: nextVersion,
      };

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'updateMatter',
        key: input.idempotencyKey,
        resultType: 'UpdateMatterResult',
        resultId: input.id,
        resultPayload: {
          operation: 'UPDATE_MATTER',
          resourceId: input.id,
          version: nextVersion,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return result;
    },
    async (resolved) => {
      const resourceId = extractResourceId(resolved);
      const currentMatter = await getMatterInternal(prisma, resourceId);
      const opVersion = extractOperationVersion(resolved.resultPayload, currentMatter.version);
      return {
        matter: currentMatter,
        operationVersion: opVersion,
      };
    },
    options.tx
  );
}

export async function linkMatterParty(
  actor: Actor,
  rawInput: LinkMatterPartyInput,
  options: ServiceExecutionOptions = {}
): Promise<MatterPartySummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: LinkMatterPartyInput;
  try {
    input = linkMatterPartySchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'linkMatterParty',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'linkMatterParty',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const partyId = extractResourceId(claim);
        const createdParty = await tx.matterParty.findUnique({
          where: { id: partyId },
          include: { party: true },
        });
        if (!createdParty) throw new NotFoundError('طرف الملف غير موجود.');
        return {
          id: createdParty.id,
          matterId: createdParty.matterId,
          partyId: createdParty.partyId,
          partyName: createdParty.party.name,
          role: createdParty.role,
          isPrimaryContact: createdParty.isPrimaryContact,
          billingEnabled: createdParty.billingEnabled,
          notes: createdParty.notes,
          version: createdParty.version,
          operationVersion: extractOperationVersion(claim.resultPayload, createdParty.version),
          createdAt: createdParty.createdAt.toISOString(),
        };
      }

      // Lock parent matter row
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن إضافة أطراف إليه.');
      }

      const partyRows = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
        SELECT "id", "archivedAt" FROM "party" WHERE "trashed_at" IS NULL AND "id" = ${input.partyId} FOR NO KEY UPDATE;
      `;
      const party = partyRows[0];
      if (!party) throw new NotFoundError('الطرف غير موجود.');
      if (party.archivedAt !== null) {
        throw new MatterValidationError('الطرف المحدد مؤرشف ولا يمكن ربطه بالملف.');
      }

      // Check unique triple (matterId, partyId, role)
      const existingTriple = await tx.matterParty.findUnique({
        where: {
          matterId_partyId_role: {
            matterId: input.matterId,
            partyId: input.partyId,
            role: input.role,
          },
        },
      });
      if (existingTriple) {
        throw new MatterValidationError('هذا الطرف مضاف بالفعل بهذه الصفة في الملف.');
      }

      // Primary contact check (restricted to CLIENT role)
      const isPrimaryClient = input.role === 'CLIENT' && Boolean(input.isPrimaryContact);
      if (isPrimaryClient) {
        const existingPrimary = await tx.matterParty.findFirst({
          where: { matterId: input.matterId, isPrimaryContact: true },
        });
        if (existingPrimary) {
          throw new PrimaryContactConflictError();
        }
      }

      const created = await tx.matterParty.create({
        data: {
          matterId: input.matterId,
          partyId: input.partyId,
          role: input.role,
          isPrimaryContact: isPrimaryClient,
          billingEnabled: input.role === 'CLIENT' ? Boolean(input.billingEnabled) : false,
          notes: input.notes?.trim() || null,
          version: 1,
          createdById: actor.id,
          updatedById: actor.id,
        },
        include: { party: true },
      });

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'LINK_MATTER_PARTY',
        entityType: 'MatterParty',
        entityId: created.id,
        changedFields: { role: input.role, isPrimaryContact: isPrimaryClient },
      });

      const dto: MatterPartySummaryDTO = {
        id: created.id,
        matterId: created.matterId,
        partyId: created.partyId,
        partyName: created.party.name,
        role: created.role,
        isPrimaryContact: created.isPrimaryContact,
        billingEnabled: created.billingEnabled,
        notes: created.notes,
        version: created.version,
        operationVersion: created.version,
        createdAt: created.createdAt.toISOString(),
      };

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'linkMatterParty',
        key: input.idempotencyKey,
        resultType: 'MatterPartySummaryDTO',
        resultId: created.id,
        resultPayload: {
          operation: 'LINK_MATTER_PARTY',
          resourceId: created.id,
          version: 1,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return dto;
    },
    async (resolved) => {
      const partyId = extractResourceId(resolved);
      const createdParty = await prisma.matterParty.findUnique({
        where: { id: partyId },
        include: { party: true },
      });
      if (!createdParty) throw new NotFoundError('طرف الملف غير موجود.');
      return {
        id: createdParty.id,
        matterId: createdParty.matterId,
        partyId: createdParty.partyId,
        partyName: createdParty.party.name,
        role: createdParty.role,
        isPrimaryContact: createdParty.isPrimaryContact,
        billingEnabled: createdParty.billingEnabled,
        notes: createdParty.notes,
        version: createdParty.version,
        operationVersion: extractOperationVersion(resolved.resultPayload, createdParty.version),
        createdAt: createdParty.createdAt.toISOString(),
      };
    },
    options.tx
  );
}

async function assertNoClientFinancialObligations(
  tx: Prisma.TransactionClient,
  matterPartyId: string
): Promise<void> {
  const linkedFeeAgreement = await tx.feeAgreement.findFirst({
    where: { clientMatterPartyId: matterPartyId },
    select: { id: true },
  });
  const linkedFeeCharge = await tx.feeCharge.findFirst({
    where: { clientMatterPartyId: matterPartyId },
    select: { id: true },
  });
  const linkedMoneyAccount = await tx.moneyAccount.findFirst({
    where: { clientMatterPartyId: matterPartyId },
    select: { id: true },
  });
  const linkedMoneyLine = await tx.moneyLine.findFirst({
    where: { clientMatterPartyId: matterPartyId },
    select: { id: true },
  });
  const linkedExpense = await tx.expense.findFirst({
    where: { clientMatterPartyId: matterPartyId },
    select: { id: true },
  });

  if (linkedFeeAgreement || linkedFeeCharge || linkedMoneyAccount || linkedMoneyLine || linkedExpense) {
    throw new ActiveObligationError(
      'لا يمكن تعديل أو إزالة الموكل لوجود اتفاقات أتعاب أو قيود مالية مرتبطة به في هذا الملف.'
    );
  }
}

export async function updateMatterParty(
  actor: Actor,
  rawInput: UpdateMatterPartyInput,
  options: ServiceExecutionOptions = {}
): Promise<MatterPartySummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: UpdateMatterPartyInput;
  try {
    input = updateMatterPartySchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'updateMatterParty',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'updateMatterParty',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const partyId = extractResourceId(claim);
        const currentParty = await tx.matterParty.findUnique({
          where: { id: partyId },
          include: { party: true },
        });
        if (!currentParty) throw new NotFoundError('طرف الملف غير موجود.');
        const opVersion = extractOperationVersion(claim.resultPayload, currentParty.version);
        return {
          id: currentParty.id,
          matterId: currentParty.matterId,
          partyId: currentParty.partyId,
          partyName: currentParty.party.name,
          role: currentParty.role,
          isPrimaryContact: currentParty.isPrimaryContact,
          billingEnabled: currentParty.billingEnabled,
          notes: currentParty.notes,
          version: currentParty.version,
          operationVersion: opVersion,
          createdAt: currentParty.createdAt.toISOString(),
        };
      }

      // Lock parent matter row
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن تعديل أطرافه.');
      }

      // Lock party row
      const [existing] = await tx.$queryRaw<Array<{
        id: string;
        matterId: string;
        partyId: string;
        role: string;
        isPrimaryContact: boolean;
        billingEnabled: boolean;
        notes: string | null;
        version: number;
      }>>`
        SELECT "id", "matterId", "partyId", "role", "isPrimaryContact", "billingEnabled", "notes", "version"
        FROM "matter_party"
        WHERE "id" = ${input.id}
          AND "matterId" = ${input.matterId}
        FOR UPDATE;
      `;

      if (!existing) {
        const foreignCheck = await tx.matterParty.findUnique({
          where: { id: input.id },
          select: { matterId: true },
        });
        if (foreignCheck && foreignCheck.matterId !== input.matterId) {
          throw new CrossMatterLinkForbiddenError('طرف الملف لا يتبع ملف القضية المحدد.');
        }
        throw new NotFoundError('طرف الملف غير موجود.');
      }

      if (existing.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      if (input.role !== existing.role) {
        if (input.role === 'CLIENT') {
          const [linkedParty] = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
            SELECT "id", "archivedAt" FROM "party" WHERE "trashed_at" IS NULL AND "id" = ${existing.partyId} FOR NO KEY UPDATE;
          `;
          if (!linkedParty || linkedParty.archivedAt !== null) {
            throw new MatterValidationError('لا يمكن ترقية طرف مؤرشف إلى صفة موكل بالملف.');
          }
        }
        const duplicateRole = await tx.matterParty.findUnique({
          where: {
            matterId_partyId_role: {
              matterId: input.matterId,
              partyId: existing.partyId,
              role: input.role,
            },
          },
          select: { id: true },
        });
        if (duplicateRole && duplicateRole.id !== input.id) {
          throw new MatterValidationError('هذا الطرف مضاف بالفعل بهذه الصفة في الملف.');
        }
      }

      // If demoting from CLIENT
      if (existing.role === 'CLIENT' && input.role !== 'CLIENT') {
        // Check POA dependencies under lock first
        const linkedPoas = await tx.matterAuthorization.findFirst({
          where: {
            matterId: input.matterId,
            powerOfAttorney: { partyId: existing.partyId },
          },
        });
        if (linkedPoas) {
          throw new ClientPoaDependencyError('لا يمكن تغيير صفة الموكل لوجود توكيلات مرتبطة بهذا الملف.');
        }

        const poaDocumentDep = await tx.powerOfAttorney.findFirst({
          where: {
            partyId: existing.partyId,
            document: { matterId: input.matterId },
          },
          select: { id: true },
        });
        if (poaDocumentDep) {
          throw new ClientPoaDependencyError('لا يمكن تغيير صفة الموكل لوجود توكيل يخصه مرتبط بمستند تابع لهذا الملف.');
        }

        await assertNoClientFinancialObligations(tx, input.id);

        if (matter.status === 'ACTIVE') {
          const otherClients = await tx.matterParty.count({
            where: {
              matterId: input.matterId,
              role: 'CLIENT',
              id: { not: input.id },
              party: { archivedAt: null },
            },
          });
          if (otherClients === 0) {
            throw new LastClientRequiredError();
          }
        }
      }

      // Primary contact check (restricted to CLIENT role)
      const nextIsPrimary =
        input.role === 'CLIENT' ? (input.isPrimaryContact ?? existing.isPrimaryContact) : false;
      if (nextIsPrimary && !existing.isPrimaryContact) {
        const existingPrimary = await tx.matterParty.findFirst({
          where: { matterId: input.matterId, isPrimaryContact: true, id: { not: input.id } },
        });
        if (existingPrimary) {
          throw new PrimaryContactConflictError();
        }
      }

      if (input.role === 'CLIENT' && existing.billingEnabled && input.billingEnabled === false) {
        await assertNoClientFinancialObligations(tx, input.id);
      }

      const nextVersion = existing.version + 1;

      const updated = await tx.matterParty.update({
        where: { id: input.id },
        data: {
          role: input.role,
          isPrimaryContact: nextIsPrimary,
          billingEnabled:
            input.role === 'CLIENT' ? (input.billingEnabled ?? existing.billingEnabled) : false,
          notes: input.notes !== undefined ? (input.notes?.trim() || null) : existing.notes,
          version: nextVersion,
          updatedById: actor.id,
        },
        include: { party: true },
      });

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UPDATE_MATTER_PARTY',
        entityType: 'MatterParty',
        entityId: updated.id,
        changedFields: { role: input.role, isPrimaryContact: nextIsPrimary },
      });

      const dto: MatterPartySummaryDTO = {
        id: updated.id,
        matterId: updated.matterId,
        partyId: updated.partyId,
        partyName: updated.party.name,
        role: updated.role,
        isPrimaryContact: updated.isPrimaryContact,
        billingEnabled: updated.billingEnabled,
        notes: updated.notes,
        version: updated.version,
        operationVersion: nextVersion,
        createdAt: updated.createdAt.toISOString(),
      };

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'updateMatterParty',
        key: input.idempotencyKey,
        resultType: 'MatterPartySummaryDTO',
        resultId: updated.id,
        resultPayload: {
          operation: 'UPDATE_MATTER_PARTY',
          resourceId: updated.id,
          version: nextVersion,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return dto;
    },
    async (resolved) => {
      const partyId = extractResourceId(resolved);
      const currentParty = await prisma.matterParty.findUnique({
        where: { id: partyId },
        include: { party: true },
      });
      if (!currentParty) throw new NotFoundError('طرف الملف غير موجود.');
      const opVersion = extractOperationVersion(resolved.resultPayload, currentParty.version);
      return {
        id: currentParty.id,
        matterId: currentParty.matterId,
        partyId: currentParty.partyId,
        partyName: currentParty.party.name,
        role: currentParty.role,
        isPrimaryContact: currentParty.isPrimaryContact,
        billingEnabled: currentParty.billingEnabled,
        notes: currentParty.notes,
        version: currentParty.version,
        operationVersion: opVersion,
        createdAt: currentParty.createdAt.toISOString(),
      };
    },
    options.tx
  );
}

export async function unlinkMatterParty(
  actor: Actor,
  rawInput: UnlinkMatterPartyInput,
  options: ServiceExecutionOptions = {}
): Promise<void> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: UnlinkMatterPartyInput;
  try {
    input = unlinkMatterPartySchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'unlinkMatterParty',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'unlinkMatterParty',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        return;
      }

      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن حذف أطراف منه.');
      }

      const [existing] = await tx.$queryRaw<Array<{
        id: string;
        matterId: string;
        partyId: string;
        role: string;
        version: number;
      }>>`
        SELECT "id", "matterId", "partyId", "role", "version"
        FROM "matter_party"
        WHERE "id" = ${input.id}
          AND "matterId" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!existing) {
        const foreignCheck = await tx.matterParty.findUnique({
          where: { id: input.id },
          select: { matterId: true },
        });
        if (foreignCheck && foreignCheck.matterId !== input.matterId) {
          throw new CrossMatterLinkForbiddenError('طرف الملف لا يتبع ملف القضية المحدد.');
        }
        throw new NotFoundError('طرف الملف غير موجود.');
      }

      if (existing.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      if (existing.role === 'CLIENT') {
        const linkedPoas = await tx.matterAuthorization.findFirst({
          where: {
            matterId: input.matterId,
            powerOfAttorney: { partyId: existing.partyId },
          },
          select: { id: true },
        });
        const poaDocumentDep = await tx.powerOfAttorney.findFirst({
          where: {
            partyId: existing.partyId,
            document: { matterId: input.matterId },
          },
          select: { id: true },
        });
        if (linkedPoas) {
          throw new ClientPoaDependencyError('لا يمكن إزالة الموكل لوجود توكيلات مرتبطة بهذا الملف.');
        }
        if (poaDocumentDep) {
          throw new ClientPoaDependencyError('لا يمكن إزالة الموكل لوجود توكيل يخصه مرتبط بمستند تابع لهذا الملف.');
        }
      }

      await assertNoClientFinancialObligations(tx, input.id);

      if (existing.role === 'CLIENT' && matter.status === 'ACTIVE') {
        const otherClients = await tx.matterParty.count({
          where: {
            matterId: input.matterId,
            role: 'CLIENT',
            id: { not: input.id },
            party: { archivedAt: null },
          },
        });
        if (otherClients === 0) {
          throw new LastClientRequiredError();
        }
      }

      // C02: Cascade removal of linked ProceedingParty records with deterministic Proceeding lock order & version bumps
      const linkedProceedingParties = await tx.proceedingParty.findMany({
        where: { matterPartyId: input.id },
        select: {
          id: true,
          proceedingId: true,
          capacityText: true,
          legalCapacity: true,
        },
      });

      if (linkedProceedingParties.length > 0) {
        const affectedProceedingIds = Array.from(
          new Set(linkedProceedingParties.map((p) => p.proceedingId))
        ).sort();

        // Lock proceedings in deterministic order
        const lockedProceedings = await tx.$queryRaw<Array<{
          id: string;
          version: number;
          archivedAt: Date | null;
        }>>`
          SELECT "id", "version", "archivedAt"
          FROM "proceeding"
          WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(affectedProceedingIds)})
          ORDER BY "id" ASC
          FOR UPDATE;
        `;

        const hasArchivedProceeding = lockedProceedings.some((p) => p.archivedAt !== null);
        if (hasArchivedProceeding) {
          throw new ProceedingArchivedError(
            'لا يمكن إزالة طرف الملف لارتباطه بقيد قضائي مؤرشف. يجب إلغاء أرشفة القيد القضائي أولاً.'
          );
        }

        // Advance each affected proceeding's version
        await tx.$executeRaw`
          UPDATE "proceeding"
          SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
          WHERE "id" IN (${Prisma.join(affectedProceedingIds)});
        `;

        // Record audit events for each cascaded removal
        for (const pp of linkedProceedingParties) {
          await recordAuditEvent(tx, {
            userId: actor.id,
            action: 'PROCEEDING_PARTY_CASCADE_REMOVED',
            entityType: 'ProceedingParty',
            entityId: pp.id,
            changedFields: {
              proceedingId: pp.proceedingId,
              matterPartyId: input.id,
              capacityText: pp.capacityText,
              legalCapacity: pp.legalCapacity,
              reason: 'MATTER_PARTY_UNLINKED',
            },
          });
        }
      }

      await tx.matterParty.delete({
        where: { id: input.id },
      });

      const nextMatterVersion = matter.version + 1;
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = ${nextMatterVersion}, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UNLINK_MATTER_PARTY',
        entityType: 'MatterParty',
        entityId: input.id,
        changedFields: { unlinkedPartyId: existing.partyId, role: existing.role },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'unlinkMatterParty',
        key: input.idempotencyKey,
        resultType: 'void',
        resultId: input.id,
        resultPayload: {
          operation: 'UNLINK_MATTER_PARTY',
          resourceId: input.id,
          version: nextMatterVersion,
          acknowledgedAt: new Date().toISOString(),
        },
      });
    },
    async () => undefined,
    options.tx
  );
}

export async function addProceeding(
  actor: Actor,
  rawInput: AddProceedingInput,
  options: ServiceExecutionOptions = {}
): Promise<ProceedingSummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: AddProceedingInput;
  try {
    input = addProceedingSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'addProceeding',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'addProceeding',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const resourceId = extractResourceId(claim);
        const dto = await getProceedingDTO(tx, resourceId);
        const opVersion = extractOperationVersion(claim.resultPayload, dto.version);
        return { ...dto, operationVersion: opVersion };
      }

      // Lock parent matter row
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن إضافة قيود قضائية عليه.');
      }

      // Check active court under lock
      await validateActiveReferenceUnderLock(tx, 'COURT', input.courtId, null);

      // Check parent proceeding cycles and cross-matter boundary
      if (input.parentProceedingId) {
        await validateProceedingHierarchy(tx, input.matterId, null, input.parentProceedingId);
      }

      // Check completeness if status is ACTIVE
      const proceedingStatus = input.status ?? 'DRAFT';
      validateProceedingCompleteness(
        proceedingStatus,
        input.numberText,
        input.yearLabel,
        input.registerType,
        input.courtId
      );

      // Check advisory duplicate
      const duplicateWarning = await checkProceedingCourtDuplicate(tx, input);

      const filingDateVal = parseCalendarDateToUtc(input.filingDate);

      const normNumber = input.numberText?.trim()
        ? normalizeArabicText(input.numberText) ||
          normalizeArabicDigits(stripBidiMarks(input.numberText).trim()).toLowerCase() ||
          null
        : null;
      const normYear = input.yearLabel?.trim()
        ? normalizeArabicText(input.yearLabel) ||
          normalizeArabicDigits(stripBidiMarks(input.yearLabel).trim()).toLowerCase() ||
          null
        : null;
      const normRegisterType = input.registerType?.trim()
        ? normalizeArabicText(input.registerType.trim()) || null
        : null;
      const normCircuit = input.circuit?.trim()
        ? normalizeArabicText(input.circuit.trim()) || null
        : null;

      const proceeding = await tx.proceeding.create({
        data: {
          matterId: input.matterId,
          courtId: input.courtId,
          instance: input.instance,
          parentProceedingId: input.parentProceedingId ?? null,
          registerType: input.registerType?.trim() || null,
          registerTypeNormalized: normRegisterType,
          circuit: input.circuit?.trim() || null,
          circuitNormalized: normCircuit,
          numberText: input.numberText?.trim() || null,
          yearLabel: input.yearLabel?.trim() || null,
          numberNormalized: normNumber,
          yearNormalized: normYear,
          filingDate: filingDateVal,
          claimAmount: input.claimAmount?.trim() || null,
          status: proceedingStatus,
          version: 1,
          createdById: actor.id,
          updatedById: actor.id,
        },
        include: {
          court: true,
          parentProceeding: { include: { court: true } },
          parties: { include: { matterParty: { include: { party: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        },
      });

      // Atomically link initial parties/capacities if provided
      if (input.parties && input.parties.length > 0) {
        const matterPartyRows = await tx.matterParty.findMany({
          where: { id: { in: Array.from(new Set(input.parties.map((p) => p.matterPartyId))) } },
          select: { id: true, matterId: true, partyId: true },
        });
        const matterPartyById = new Map(matterPartyRows.map((row) => [row.id, row]));

        for (const partyInput of input.parties) {
          const matterParty = matterPartyById.get(partyInput.matterPartyId);
          if (!matterParty) throw new NotFoundError('طرف الملف غير موجود.');
          if (matterParty.matterId !== input.matterId) {
            throw new CrossMatterLinkForbiddenError('لا يمكن ربط صفة تقاضي لطرف غير منضم لنفس ملف القضية.');
          }
        }

        const sortedPartyIds = Array.from(
          new Set(matterPartyRows.map((row) => row.partyId))
        ).sort();
        const lockedParties =
          sortedPartyIds.length > 0
            ? await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
                SELECT "id", "archivedAt"
                FROM "party"
                WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(sortedPartyIds)})
                ORDER BY "id" ASC
                FOR NO KEY UPDATE;
              `
            : [];
        const lockedPartyById = new Map(lockedParties.map((row) => [row.id, row]));

        for (const partyInput of input.parties) {
          const matterParty = matterPartyById.get(partyInput.matterPartyId)!;
          const lockedParty = lockedPartyById.get(matterParty.partyId);
          if (!lockedParty || lockedParty.archivedAt !== null) {
            throw new MatterValidationError('الطرف المحدد مؤرشف ولا يمكن ربطه بالقيد القضائي.');
          }
          const capacityVal = resolveDefaultCapacityText(partyInput.capacityText, partyInput.legalCapacity);
          if (!capacityVal) {
            throw new MatterValidationError('الصفة القضائية مطلوبة للطرف في القيد القضائي.');
          }
          const createdParty = await tx.proceedingParty.create({
            data: {
              proceedingId: proceeding.id,
              matterPartyId: partyInput.matterPartyId,
              capacityText: capacityVal,
              legalCapacity: partyInput.legalCapacity ?? null,
              notes: partyInput.notes?.trim() || null,
              createdById: actor.id,
            },
          });
          await recordAuditEvent(tx, {
            userId: actor.id,
            action: 'LINK_PROCEEDING_PARTY',
            entityType: 'ProceedingParty',
            entityId: createdParty.id,
            changedFields: {
              proceedingId: proceeding.id,
              matterPartyId: partyInput.matterPartyId,
              capacityText: capacityVal,
              legalCapacity: partyInput.legalCapacity ?? null,
              ...(partyInput.notes?.trim() ? { hasNotes: true } : {}),
            },
          });
        }
      }

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'ADD_PROCEEDING',
        entityType: 'Proceeding',
        entityId: proceeding.id,
        changedFields: {
          matterId: proceeding.matterId,
          courtId: proceeding.courtId,
          instance: proceeding.instance,
          parentProceedingId: proceeding.parentProceedingId,
          registerType: proceeding.registerType,
          circuit: proceeding.circuit,
          numberText: proceeding.numberText,
          yearLabel: proceeding.yearLabel,
          filingDate: proceeding.filingDate ? proceeding.filingDate.toISOString().slice(0, 10) : null,
          claimAmount: proceeding.claimAmount,
          status: proceeding.status,
          version: 1,
        },
      });

      const dto = await getProceedingDTO(tx, proceeding.id);
      dto.duplicateWarning = duplicateWarning;
      dto.operationVersion = 1;

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'addProceeding',
        key: input.idempotencyKey,
        resultType: 'ProceedingSummaryDTO',
        resultId: proceeding.id,
        resultPayload: {
          operation: 'ADD_PROCEEDING',
          resourceId: proceeding.id,
          version: 1,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return dto;
    },
    async (resolved) => {
      const resourceId = extractResourceId(resolved);
      const dto = await getProceedingDTO(prisma, resourceId);
      const opVersion = extractOperationVersion(resolved.resultPayload, dto.version);
      return { ...dto, operationVersion: opVersion };
    },
    options.tx
  );
}

export async function updateProceeding(
  actor: Actor,
  rawInput: UpdateProceedingInput,
  options: ServiceExecutionOptions = {}
): Promise<ProceedingSummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: UpdateProceedingInput;
  try {
    input = updateProceedingSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  const payloadForIdempotency = {
    id: input.id,
    matterId: input.matterId,
    expectedVersion: input.expectedVersion,
    courtId: input.courtId,
    instance: input.instance,
    parentProceedingId: input.parentProceedingId,
    registerType: input.registerType,
    circuit: input.circuit,
    numberText: input.numberText,
    yearLabel: input.yearLabel,
    filingDate: input.filingDate,
    claimAmount: input.claimAmount,
    status: input.status,
    parties: input.parties?.map((p) => ({
      matterPartyId: p.matterPartyId,
      capacityText: p.capacityText ?? null,
      legalCapacity: p.legalCapacity ?? null,
      notes: p.notes,
    })) ?? null,
  };

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'updateProceeding',
      key: input.idempotencyKey,
      payload: payloadForIdempotency,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'updateProceeding',
        key: input.idempotencyKey,
        payload: payloadForIdempotency,
      });

      if (claim.isReplay) {
        const resourceId = extractResourceId(claim);
        const dto = await getProceedingDTO(tx, resourceId);
        const opVersion = extractOperationVersion(claim.resultPayload, dto.version);
        return { ...dto, operationVersion: opVersion };
      }

      // Lock parent matter row
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن تعديل القيود القضائية التابعة له.');
      }

      // Lock proceeding row
      const [existing] = await tx.$queryRaw<Array<{
        id: string;
        matterId: string;
        courtId: string;
        parentProceedingId: string | null;
        registerType: string | null;
        circuit: string | null;
        numberText: string | null;
        yearLabel: string | null;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "matterId", "courtId", "parentProceedingId", "registerType", "circuit", "numberText", "yearLabel", "version", "status", "archivedAt"
        FROM "proceeding"
        WHERE "trashed_at" IS NULL AND "id" = ${input.id}
          AND "matterId" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!existing || existing.matterId !== input.matterId) {
        throw new NotFoundError('القيد القضائي غير موجود.');
      }

      if (existing.archivedAt !== null) {
        throw new ProceedingArchivedError('القيد القضائي مؤرشف ولا يمكن تعديله. يرجى إلغاء الأرشفة أولاً.');
      }

      if (existing.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      // Validate court reference under lock
      await validateActiveReferenceUnderLock(tx, 'COURT', input.courtId, existing.courtId);

      // Validate cycle and parent archive status
      if (input.parentProceedingId) {
        await validateProceedingHierarchy(tx, input.matterId, input.id, input.parentProceedingId, existing.parentProceedingId);
      }

      const effectiveRegisterType = input.registerType !== undefined ? (input.registerType?.trim() || null) : existing.registerType;
      const effectiveCircuit = input.circuit !== undefined ? (input.circuit?.trim() || null) : existing.circuit;
      const effectiveNumberText = input.numberText !== undefined ? (input.numberText?.trim() || null) : existing.numberText;
      const effectiveYearLabel = input.yearLabel !== undefined ? (input.yearLabel?.trim() || null) : existing.yearLabel;

      // Validate completeness if status is ACTIVE
      validateProceedingCompleteness(
        input.status,
        effectiveNumberText,
        effectiveYearLabel,
        effectiveRegisterType,
        input.courtId
      );

      // Check advisory duplicate
      const duplicateWarning = await checkProceedingCourtDuplicate(
        tx,
        {
          courtId: input.courtId,
          numberText: effectiveNumberText,
          yearLabel: effectiveYearLabel,
          registerType: effectiveRegisterType,
          circuit: effectiveCircuit,
        },
        input.id
      );

      const filingDateVal = input.filingDate !== undefined ? parseCalendarDateToUtc(input.filingDate) : undefined;
      const normNumber = input.numberText !== undefined
        ? (effectiveNumberText
            ? normalizeArabicText(effectiveNumberText) ||
              normalizeArabicDigits(stripBidiMarks(effectiveNumberText).trim()).toLowerCase() ||
              null
            : null)
        : undefined;
      const normYear = input.yearLabel !== undefined
        ? (effectiveYearLabel
            ? normalizeArabicText(effectiveYearLabel) ||
              normalizeArabicDigits(stripBidiMarks(effectiveYearLabel).trim()).toLowerCase() ||
              null
            : null)
        : undefined;
      const normRegisterType = input.registerType !== undefined
        ? (effectiveRegisterType ? normalizeArabicText(effectiveRegisterType) || null : null)
        : undefined;
      const normCircuit = input.circuit !== undefined
        ? (effectiveCircuit ? normalizeArabicText(effectiveCircuit) || null : null)
        : undefined;

      const nextVersion = existing.version + 1;

      const updated = await tx.proceeding.update({
        where: { id: input.id },
        data: {
          courtId: input.courtId,
          instance: input.instance,
          ...(input.parentProceedingId !== undefined ? { parentProceedingId: input.parentProceedingId ?? null } : {}),
          ...(input.registerType !== undefined ? { registerType: effectiveRegisterType, registerTypeNormalized: normRegisterType } : {}),
          ...(input.circuit !== undefined ? { circuit: effectiveCircuit, circuitNormalized: normCircuit } : {}),
          ...(input.numberText !== undefined ? { numberText: effectiveNumberText, numberNormalized: normNumber } : {}),
          ...(input.yearLabel !== undefined ? { yearLabel: effectiveYearLabel, yearNormalized: normYear } : {}),
          ...(filingDateVal !== undefined ? { filingDate: filingDateVal } : {}),
          ...(input.claimAmount !== undefined ? { claimAmount: input.claimAmount?.trim() || null } : {}),
          status: input.status,
          version: nextVersion,
          updatedById: actor.id,
        },
        include: {
          court: true,
          parentProceeding: { include: { court: true } },
          parties: { include: { matterParty: { include: { party: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        },
      });

      // Atomically reconcile proceeding-party membership. `parties: undefined`
      // means "leave membership unchanged"; an explicit array (including [])
      // is the desired set, so links omitted from it are removed with audit.
      if (input.parties !== undefined) {
        const desiredIds = new Set(input.parties.map((p) => p.matterPartyId));
        const existingLinks = await tx.proceedingParty.findMany({
          where: { proceedingId: input.id },
          select: { id: true, matterPartyId: true },
        });
        for (const link of existingLinks) {
          if (!desiredIds.has(link.matterPartyId)) {
            await tx.proceedingParty.delete({ where: { id: link.id } });
            await recordAuditEvent(tx, {
              userId: actor.id,
              action: 'UNLINK_PROCEEDING_PARTY',
              entityType: 'ProceedingParty',
              entityId: link.id,
              changedFields: {
                proceedingId: input.id,
                matterPartyId: link.matterPartyId,
              },
            });
          }
        }

        const matterPartyRows =
          input.parties.length > 0
            ? await tx.matterParty.findMany({
                where: { id: { in: Array.from(new Set(input.parties.map((p) => p.matterPartyId))) } },
                select: { id: true, matterId: true, partyId: true },
              })
            : [];
        const matterPartyById = new Map(matterPartyRows.map((row) => [row.id, row]));

        const existingProceedingParties = await tx.proceedingParty.findMany({
          where: { proceedingId: input.id },
        });
        const existingProceedingPartyByMatterPartyId = new Map(
          existingProceedingParties.map((row) => [row.matterPartyId, row])
        );

        const partyIdsToLock = new Set<string>();
        for (const partyInput of input.parties) {
          const matterParty = matterPartyById.get(partyInput.matterPartyId);
          if (!matterParty) throw new NotFoundError('طرف الملف غير موجود.');
          if (matterParty.matterId !== input.matterId) {
            throw new CrossMatterLinkForbiddenError('لا يمكن ربط صفة تقاضي لطرف غير منضم لنفس ملف القضية.');
          }
          if (!existingProceedingPartyByMatterPartyId.has(partyInput.matterPartyId)) {
            partyIdsToLock.add(matterParty.partyId);
          }
        }

        const sortedPartyIds = Array.from(partyIdsToLock).sort();
        const lockedParties =
          sortedPartyIds.length > 0
            ? await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
                SELECT "id", "archivedAt"
                FROM "party"
                WHERE "trashed_at" IS NULL AND "id" IN (${Prisma.join(sortedPartyIds)})
                ORDER BY "id" ASC
                FOR NO KEY UPDATE;
              `
            : [];
        const lockedPartyById = new Map(lockedParties.map((row) => [row.id, row]));

        for (const partyInput of input.parties) {
          const matterParty = matterPartyById.get(partyInput.matterPartyId)!;
          const existingParty = existingProceedingPartyByMatterPartyId.get(partyInput.matterPartyId);
          if (existingParty) {
            const nextLegalCapacity =
              partyInput.legalCapacity !== undefined
                ? partyInput.legalCapacity
                : existingParty.legalCapacity;
            const nextCapacityVal =
              resolveDefaultCapacityText(partyInput.capacityText, nextLegalCapacity) ??
              existingParty.capacityText;
            if (!nextCapacityVal) {
              throw new MatterValidationError('الصفة القضائية مطلوبة للطرف في القيد القضائي.');
            }
            const nextNotes =
              partyInput.notes !== undefined
                ? (partyInput.notes?.trim() || null)
                : existingParty.notes;

            const hasChanged =
              nextCapacityVal !== existingParty.capacityText ||
              nextLegalCapacity !== existingParty.legalCapacity ||
              nextNotes !== existingParty.notes;

            if (hasChanged) {
              const updatedParty = await tx.proceedingParty.update({
                where: { id: existingParty.id },
                data: {
                  capacityText: nextCapacityVal,
                  legalCapacity: nextLegalCapacity,
                  notes: nextNotes,
                },
              });
              await recordAuditEvent(tx, {
                userId: actor.id,
                action: 'UPDATE_PROCEEDING_PARTY',
                entityType: 'ProceedingParty',
                entityId: updatedParty.id,
                changedFields: {
                  capacityText: nextCapacityVal,
                  legalCapacity: nextLegalCapacity,
                  ...(partyInput.notes !== undefined ? { hasNotes: Boolean(nextNotes) } : {}),
                },
              });
            }
          } else {
            const lockedParty = lockedPartyById.get(matterParty.partyId);
            if (!lockedParty || lockedParty.archivedAt !== null) {
              throw new MatterValidationError('الطرف المحدد مؤرشف ولا يمكن ربطه بالقيد القضائي.');
            }
            const capacityVal = resolveDefaultCapacityText(partyInput.capacityText, partyInput.legalCapacity);
            if (!capacityVal) {
              throw new MatterValidationError('الصفة القضائية مطلوبة للطرف في القيد القضائي.');
            }
            const createdParty = await tx.proceedingParty.create({
              data: {
                proceedingId: input.id,
                matterPartyId: partyInput.matterPartyId,
                capacityText: capacityVal,
                legalCapacity: partyInput.legalCapacity ?? null,
                notes: partyInput.notes?.trim() || null,
                createdById: actor.id,
              },
            });
            await recordAuditEvent(tx, {
              userId: actor.id,
              action: 'LINK_PROCEEDING_PARTY',
              entityType: 'ProceedingParty',
              entityId: createdParty.id,
              changedFields: {
                proceedingId: input.id,
                matterPartyId: partyInput.matterPartyId,
                capacityText: capacityVal,
                legalCapacity: partyInput.legalCapacity ?? null,
                ...(partyInput.notes?.trim() ? { hasNotes: true } : {}),
              },
            });
          }
        }
      }

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UPDATE_PROCEEDING',
        entityType: 'Proceeding',
        entityId: updated.id,
        changedFields: {
          courtId: updated.courtId,
          instance: updated.instance,
          parentProceedingId: updated.parentProceedingId,
          registerType: updated.registerType,
          circuit: updated.circuit,
          numberText: updated.numberText,
          yearLabel: updated.yearLabel,
          filingDate: updated.filingDate ? updated.filingDate.toISOString().slice(0, 10) : null,
          claimAmount: updated.claimAmount,
          status: updated.status,
          version: updated.version,
        },
      });

      const dto = await getProceedingDTO(tx, updated.id);
      dto.duplicateWarning = duplicateWarning;
      dto.operationVersion = nextVersion;

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'updateProceeding',
        key: input.idempotencyKey,
        resultType: 'ProceedingSummaryDTO',
        resultId: updated.id,
        resultPayload: {
          operation: 'UPDATE_PROCEEDING',
          resourceId: updated.id,
          version: nextVersion,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return dto;
    },
    async (resolved) => {
      const resourceId = extractResourceId(resolved);
      const dto = await getProceedingDTO(prisma, resourceId);
      const opVersion = extractOperationVersion(resolved.resultPayload, dto.version);
      return { ...dto, operationVersion: opVersion };
    },
    options.tx
  );
}

export async function linkProceedingParty(
  actor: Actor,
  rawInput: LinkProceedingPartyInput,
  options: ServiceExecutionOptions = {}
): Promise<ProceedingPartySummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: LinkProceedingPartyInput;
  try {
    input = linkProceedingPartySchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'linkProceedingParty',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'linkProceedingParty',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const resourceId = extractResourceId(claim);
        const dto = await getProceedingPartyDTO(tx, resourceId);
        const opVersion = extractOperationVersion(claim.resultPayload, dto.version ?? 1);
        return { ...dto, operationVersion: opVersion };
      }

      // 1. Look up proceeding to get parent matterId
      const procRef = await tx.proceeding.findUnique({
        where: { id: input.proceedingId },
        select: { id: true, matterId: true },
      });
      if (!procRef) throw new NotFoundError('القيد القضائي غير موجود.');

      // 2. Lock parent matter row FIRST
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${procRef.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن تعديل القيود التابعة له.');
      }

      // 3. Lock proceeding row SECOND
      const [proceeding] = await tx.$queryRaw<Array<{ id: string; matterId: string; version: number; archivedAt: Date | null }>>`
        SELECT "id", "matterId", "version", "archivedAt" FROM "proceeding" WHERE "trashed_at" IS NULL AND "id" = ${input.proceedingId} FOR UPDATE;
      `;
      if (!proceeding || proceeding.matterId !== procRef.matterId) {
        throw new NotFoundError('القيد القضائي غير موجود.');
      }

      if (proceeding.archivedAt !== null) {
        throw new ProceedingArchivedError('القيد القضائي مؤرشف ولا يمكن إضافة صفات تقاضي إليه.');
      }

      // 4. Validate expectedVersion unconditionally (C01)
      if (proceeding.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError('رقم نسخة القيد القضائي غير متطابق.');
      }

      const matterParty = await tx.matterParty.findUnique({
        where: { id: input.matterPartyId },
        select: { id: true, matterId: true, partyId: true },
      });
      if (!matterParty) throw new NotFoundError('طرف الملف غير موجود.');

      if (proceeding.matterId !== matterParty.matterId) {
        throw new CrossMatterLinkForbiddenError('لا يمكن ربط صفة تقاضي لطرف غير منضم لنفس ملف القضية.');
      }

      const [lockedParty] = await tx.$queryRaw<Array<{ id: string; name: string; archivedAt: Date | null }>>`
        SELECT "id", "name", "archivedAt" FROM "party" WHERE "trashed_at" IS NULL AND "id" = ${matterParty.partyId} FOR NO KEY UPDATE;
      `;
      if (!lockedParty || lockedParty.archivedAt !== null) {
        throw new MatterValidationError('الطرف المحدد مؤرشف ولا يمكن ربطه بالقيد القضائي.');
      }

      const capacityVal = resolveDefaultCapacityText(input.capacityText, input.legalCapacity);

      const existing = await tx.proceedingParty.findUnique({
        where: {
          proceedingId_matterPartyId: {
            proceedingId: input.proceedingId,
            matterPartyId: input.matterPartyId,
          },
        },
      });

      let partyRecord;
      let auditAction: 'LINK_PROCEEDING_PARTY' | 'UPDATE_PROCEEDING_PARTY';

      if (existing) {
        partyRecord = await tx.proceedingParty.update({
          where: { id: existing.id },
          data: {
            capacityText: capacityVal,
            legalCapacity:
              input.legalCapacity !== undefined ? input.legalCapacity : existing.legalCapacity,
            notes: input.notes !== undefined ? (input.notes?.trim() || null) : existing.notes,
          },
        });
        auditAction = 'UPDATE_PROCEEDING_PARTY';
      } else {
        partyRecord = await tx.proceedingParty.create({
          data: {
            proceedingId: input.proceedingId,
            matterPartyId: input.matterPartyId,
            capacityText: capacityVal,
            legalCapacity: input.legalCapacity ?? null,
            notes: input.notes?.trim() || null,
            createdById: actor.id,
          },
        });
        auditAction = 'LINK_PROCEEDING_PARTY';
      }

      const nextProceedingVersion = proceeding.version + 1;

      // Increment proceeding version
      await tx.$executeRaw`
        UPDATE "proceeding"
        SET "version" = ${nextProceedingVersion}, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${proceeding.id};
      `;

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${proceeding.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: auditAction,
        entityType: 'ProceedingParty',
        entityId: partyRecord.id,
        changedFields: {
          capacityText: capacityVal,
          legalCapacity: partyRecord.legalCapacity,
          ...(input.notes !== undefined ? { hasNotes: Boolean(input.notes?.trim()) } : {}),
        },
      });

      const dto: ProceedingPartySummaryDTO = {
        id: partyRecord.id,
        proceedingId: partyRecord.proceedingId,
        matterPartyId: partyRecord.matterPartyId,
        partyName: lockedParty.name,
        capacityText: partyRecord.capacityText,
        legalCapacity: partyRecord.legalCapacity,
        notes: partyRecord.notes,
        operationVersion: nextProceedingVersion,
      };

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'linkProceedingParty',
        key: input.idempotencyKey,
        resultType: 'ProceedingPartySummaryDTO',
        resultId: partyRecord.id,
        resultPayload: {
          operation: auditAction,
          resourceId: partyRecord.id,
          version: nextProceedingVersion,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return dto;
    },
    async (resolved) => {
      const resourceId = extractResourceId(resolved);
      const dto = await getProceedingPartyDTO(prisma, resourceId);
      const opVersion = extractOperationVersion(resolved.resultPayload, dto.version ?? 1);
      return { ...dto, operationVersion: opVersion };
    },
    options.tx
  );
}

export async function unlinkProceedingParty(
  actor: Actor,
  rawInput: UnlinkProceedingPartyInput,
  options: ServiceExecutionOptions = {}
): Promise<void> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: UnlinkProceedingPartyInput;
  try {
    input = unlinkProceedingPartySchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'unlinkProceedingParty',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'unlinkProceedingParty',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) return;

      // 1. Look up proceeding to get parent matterId
      const procRef = await tx.proceeding.findUnique({
        where: { id: input.proceedingId },
        select: { id: true, matterId: true },
      });
      if (!procRef) throw new NotFoundError('القيد القضائي غير موجود.');

      // 2. Lock parent matter row FIRST
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${procRef.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن تعديل القيود التابعة له.');
      }

      // 3. Lock proceeding row SECOND
      const [proceeding] = await tx.$queryRaw<Array<{ id: string; matterId: string; version: number; archivedAt: Date | null }>>`
        SELECT "id", "matterId", "version", "archivedAt" FROM "proceeding" WHERE "trashed_at" IS NULL AND "id" = ${input.proceedingId} FOR UPDATE;
      `;
      if (!proceeding || proceeding.matterId !== procRef.matterId) {
        throw new NotFoundError('القيد القضائي غير موجود.');
      }

      if (proceeding.archivedAt !== null) {
        throw new ProceedingArchivedError('القيد القضائي مؤرشف ولا يمكن حذف صفات تقاضي منه.');
      }

      // 4. Validate expectedVersion unconditionally (C01)
      if (proceeding.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError('رقم نسخة القيد القضائي غير متطابق.');
      }

      const existing = await tx.proceedingParty.findUnique({
        where: { id: input.id },
      });
      if (!existing || existing.proceedingId !== input.proceedingId) {
        throw new NotFoundError('صفة التقاضي غير موجودة.');
      }

      await tx.proceedingParty.delete({
        where: { id: input.id },
      });

      const nextProceedingVersion = proceeding.version + 1;

      // Increment proceeding version
      await tx.$executeRaw`
        UPDATE "proceeding"
        SET "version" = ${nextProceedingVersion}, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${proceeding.id};
      `;

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${proceeding.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UNLINK_PROCEEDING_PARTY',
        entityType: 'ProceedingParty',
        entityId: input.id,
        changedFields: {
          proceedingId: existing.proceedingId,
          matterPartyId: existing.matterPartyId,
          capacityText: existing.capacityText,
          legalCapacity: existing.legalCapacity,
        },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'unlinkProceedingParty',
        key: input.idempotencyKey,
        resultType: 'void',
        resultId: input.id,
        resultPayload: {
          operation: 'UNLINK_PROCEEDING_PARTY',
          resourceId: input.id,
          version: nextProceedingVersion,
          acknowledgedAt: new Date().toISOString(),
        },
      });
    },
    async () => undefined,
    options.tx
  );
}

export async function linkMatterAuthorization(
  actor: Actor,
  rawInput: LinkMatterAuthorizationInput,
  options: ServiceExecutionOptions = {}
): Promise<MatterAuthorizationSummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: LinkMatterAuthorizationInput;
  try {
    input = linkMatterAuthorizationSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'linkMatterAuthorization',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'linkMatterAuthorization',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const resourceId = extractResourceId(claim);
        const dto = await getMatterAuthorizationDTO(tx, resourceId);
        return {
          ...dto,
          operationVersion: extractOperationVersion(claim.resultPayload, 1),
        };
      }

      // Lock parent matter row
      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن ربط توكيلات به.');
      }

      const poaLookup = await tx.powerOfAttorney.findUnique({
        where: { id: input.powerOfAttorneyId },
        select: { id: true, partyId: true },
      });
      if (!poaLookup) throw new NotFoundError('سند التوكيل غير موجود.');

      // Lock party FOR NO KEY UPDATE, then power_of_attorney FOR SHARE in canonical order
      const [lockedParty] = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
        SELECT "id", "archivedAt" FROM "party" WHERE "trashed_at" IS NULL AND "id" = ${poaLookup.partyId} FOR NO KEY UPDATE;
      `;
      if (!lockedParty) throw new NotFoundError('طرف سند التوكيل غير موجود.');

      const [lockedPoa] = await tx.$queryRaw<Array<{ id: string; humanReviewStatus: string }>>`
        SELECT "id", "humanReviewStatus" FROM "power_of_attorney" WHERE "id" = ${input.powerOfAttorneyId} FOR SHARE;
      `;
      if (!lockedPoa) throw new NotFoundError('سند التوكيل غير موجود.');

      if (lockedParty.archivedAt !== null) {
        throw new MatterValidationError('طرف سند التوكيل مؤرشف ولا يمكن ربطه بالملف.');
      }

      if (
        lockedPoa.humanReviewStatus === 'REVOKED' ||
        lockedPoa.humanReviewStatus === 'EXPIRED' ||
        lockedPoa.humanReviewStatus === 'DEFECTIVE'
      ) {
        throw new MatterValidationError(
          'لا يمكن ربط سند توكيل ملغى أو منتهي الصلاحية أو معيب بملف القضية.'
        );
      }

      const poa = await tx.powerOfAttorney.findUniqueOrThrow({
        where: { id: input.powerOfAttorneyId },
        include: { party: true },
      });

      // Invariant: POA party must be a CLIENT in MatterParty for this matter under the lock
      const clientRelation = await tx.matterParty.findFirst({
        where: {
          matterId: input.matterId,
          partyId: poa.partyId,
          role: 'CLIENT',
        },
      });

      if (!clientRelation) {
        throw new ClientPoaDependencyError('لا يمكن ربط التوكيل إلا إذا كان صاحبه موكلاً في هذا الملف.');
      }

      const existingAuthorization = await tx.matterAuthorization.findUnique({
        where: {
          matterId_powerOfAttorneyId: {
            matterId: input.matterId,
            powerOfAttorneyId: input.powerOfAttorneyId,
          },
        },
        select: { id: true },
      });
      if (existingAuthorization) {
        throw new MatterValidationError('هذا التوكيل مرتبط بالفعل بهذا الملف.');
      }

      const auth = await tx.matterAuthorization.create({
        data: {
          matterId: input.matterId,
          powerOfAttorneyId: input.powerOfAttorneyId,
          createdById: actor.id,
        },
      });

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'LINK_MATTER_AUTHORIZATION',
        entityType: 'MatterAuthorization',
        entityId: auth.id,
        changedFields: { powerOfAttorneyId: input.powerOfAttorneyId },
      });

      const dto: MatterAuthorizationSummaryDTO = {
        id: auth.id,
        matterId: auth.matterId,
        powerOfAttorneyId: auth.powerOfAttorneyId,
        poaNumberText: poa.poaNumberText,
        poaYearLabel: poa.poaYearLabel,
        notarizationOffice: poa.notarizationOffice,
        poaType: poa.poaType,
        humanReviewStatus: poa.humanReviewStatus,
        partyId: poa.partyId,
        partyName: poa.party.name,
        operationVersion: 1,
        createdAt: auth.createdAt.toISOString(),
      };

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'linkMatterAuthorization',
        key: input.idempotencyKey,
        resultType: 'MatterAuthorizationSummaryDTO',
        resultId: auth.id,
        resultPayload: {
          operation: 'LINK_MATTER_AUTHORIZATION',
          resourceId: auth.id,
          version: 1,
          acknowledgedAt: new Date().toISOString(),
        },
      });

      return dto;
    },
    async (resolved) => {
      const resourceId = extractResourceId(resolved);
      const dto = await getMatterAuthorizationDTO(prisma, resourceId);
      return {
        ...dto,
        operationVersion: extractOperationVersion(resolved.resultPayload, 1),
      };
    },
    options.tx
  );
}

export async function unlinkMatterAuthorization(
  actor: Actor,
  rawInput: UnlinkMatterAuthorizationInput,
  options: ServiceExecutionOptions = {}
): Promise<void> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: UnlinkMatterAuthorizationInput;
  try {
    input = unlinkMatterAuthorizationSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'unlinkMatterAuthorization',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'unlinkMatterAuthorization',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) return;

      const [matter] = await tx.$queryRaw<Array<{ id: string; version: number; status: string; archivedAt: Date | null }>>`
        SELECT "id", "version", "status", "archivedAt" FROM "matter" WHERE "trashed_at" IS NULL AND "id" = ${input.matterId} FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن إلغاء ربط توكيلات منه.');
      }

      const existing = await tx.matterAuthorization.findUnique({
        where: { id: input.id },
      });
      if (!existing || existing.matterId !== input.matterId) {
        throw new NotFoundError('ارتباط التوكيل غير موجود.');
      }

      await tx.matterAuthorization.delete({
        where: { id: input.id },
      });

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'UNLINK_MATTER_AUTHORIZATION',
        entityType: 'MatterAuthorization',
        entityId: input.id,
        changedFields: {
          matterId: existing.matterId,
          powerOfAttorneyId: existing.powerOfAttorneyId,
        },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'unlinkMatterAuthorization',
        key: input.idempotencyKey,
        resultType: 'void',
        resultId: input.id,
        resultPayload: {
          operation: 'UNLINK_MATTER_AUTHORIZATION',
          resourceId: input.id,
          acknowledgedAt: new Date().toISOString(),
        },
      });
    },
    async () => undefined,
    options.tx
  );
}

export async function getMatter(
  matterId: string,
  actor?: Actor,
  includeNoteHistory = false,
  options?: { prismaOverride?: PrismaClient }
): Promise<MatterDTO> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');
  if (!z.uuid().safeParse(matterId).success) throw new MatterValidationError('معرف الملف غير صالح.');

  const prisma = options?.prismaOverride ?? getPrismaClient();

  const matter = await prisma.matter.findUnique({
    where: { id: matterId },
    include: {
      practiceArea: true,
      paperLocation: true,
      parties: {
        include: { party: true },
        orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      },
      proceedings: {
        include: {
          court: true,
          parentProceeding: { include: { court: true } },
          parties: { include: { matterParty: { include: { party: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      authorizations: {
        include: { powerOfAttorney: { include: { party: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });

  if (!matter) {
    throw new NotFoundError('ملف القضية غير موجود.');
  }

  const dto = mapMatterToDTO(matter);
  if (includeNoteHistory) {
    const revisions = await prisma.matterNoteRevision.findMany({
      where: { matterId },
      orderBy: { version: 'desc' },
      select: { version: true, notes: true, changedById: true, createdAt: true },
      take: 200,
    });
    dto.noteRevisions = revisions.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }
  return dto;
}

export async function listMatterAuthorizationOptions(matterId: string, actor: Actor) {
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');
  if (!z.uuid().safeParse(matterId).success) throw new MatterValidationError('معرف الملف غير صالح.');
  const prisma = getPrismaClient();
  const matter = await prisma.matter.findUnique({
    where: { id: matterId },
    select: { id: true },
  });
  if (!matter) {
    throw new NotFoundError('ملف القضية غير موجود.');
  }
  const options = await prisma.powerOfAttorney.findMany({
    where: {
      humanReviewStatus: { notIn: ['REVOKED', 'EXPIRED', 'DEFECTIVE'] },
      party: { archivedAt: null, matterParties: { some: { matterId, role: 'CLIENT' } } },
      matterAuthorizations: { none: { matterId } },
    },
    select: {
      id: true,
      poaNumberText: true,
      poaYearLabel: true,
      notarizationOffice: true,
      humanReviewStatus: true,
      party: { select: { name: true } },
    },
    orderBy: [{ party: { name: 'asc' } }, { createdAt: 'desc' }, { id: 'asc' }],
    take: 200,
  });
  return options.map(({ party, ...option }) => ({ ...option, partyName: party.name }));
}

function linkedPartyName(query: string, includeArchived: boolean): Prisma.MatterWhereInput {
  return { parties: { some: { party: {
    ...(includeArchived ? {} : { archivedAt: null }),
    nameNormalized: { contains: query, mode: 'insensitive' },
  } } } };
}

function proceedingDocketPair(query: string): Prisma.ProceedingWhereInput[] {
  const cleanQuery = stripBidiMarks(query).trim();
  const pair = /^([^/]+)\/([^/]+)$/.exec(normalizeArabicDigits(cleanQuery));
  const rawNum = pair?.[1].trim() ?? '';
  const rawYear = pair?.[2].trim() ?? '';
  const number = normalizeArabicText(rawNum) || rawNum;
  const year = normalizeArabicText(rawYear) || rawYear;
  return number && year ? [{
    OR: [{ numberNormalized: { equals: number, mode: 'insensitive' } }, { numberText: { in: expandSearchVariants(rawNum), mode: 'insensitive' } }],
    AND: [{ OR: [{ yearNormalized: { equals: year, mode: 'insensitive' } }, { yearLabel: { in: expandSearchVariants(rawYear), mode: 'insensitive' } }] }],
  }] : [];
}

const PINNED_MATTERS_MAX_IDS = 50;
const MATTER_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MATTER_LIST_ITEM_SELECT = {
  id: true,
  fileCode: true,
  title: true,
  kind: true,
  status: true,
  archivedAt: true,
  openingDate: true,
  paperFileCode: true,
  verificationStatus: true,
  verifiedByName: true,
  verifiedDate: true,
  practiceArea: { select: { name: true } },
  paperLocation: { select: { name: true } },
  parties: {
    where: { role: 'CLIENT' as const, party: { archivedAt: null } },
    orderBy: [{ isPrimaryContact: 'desc' as const }, { createdAt: 'asc' as const }, { id: 'asc' as const }],
    take: 1,
    select: { party: { select: { name: true } } },
  },
  _count: { select: { parties: { where: { role: 'CLIENT' as const, party: { archivedAt: null } } } } },
} satisfies Prisma.MatterSelect;

type MatterListItemRow = Prisma.MatterGetPayload<{ select: typeof MATTER_LIST_ITEM_SELECT }>;

function mapMatterListItem(matter: MatterListItemRow): MatterListItemDTO {
  return {
    id: matter.id,
    fileCode: matter.fileCode,
    title: matter.title,
    kind: matter.kind,
    status: matter.status,
    archivedAt: matter.archivedAt?.toISOString() ?? null,
    openingDate: matter.openingDate?.toISOString().slice(0, 10) ?? null,
    practiceAreaName: matter.practiceArea?.name ?? null,
    paperLocationName: matter.paperLocation?.name ?? null,
    paperFileCode: matter.paperFileCode ?? null,
    verificationStatus: matter.verificationStatus ?? null,
    verifiedByName: matter.verifiedByName ?? null,
    verifiedDate: matter.verifiedDate?.toISOString().slice(0, 10) ?? null,
    primaryClientName: matter.parties[0]?.party.name ?? null,
    clientCount: matter._count.parties,
  };
}

/**
 * Resolves a bounded, authorized set of matters by ID (e.g., pinned matters).
 * Preserves input order, deduplicates, filters invalid UUIDs, caps at 50 IDs,
 * and returns matching matters including archived ones so the UI can badge them.
 */
export async function listMattersByIds(
  actor: Actor,
  rawIds: string[]
): Promise<MatterListItemDTO[]> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const validIds: string[] = [];
  for (const raw of rawIds) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!MATTER_UUID_REGEX.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    validIds.push(lower);
    if (validIds.length >= PINNED_MATTERS_MAX_IDS) break;
  }

  if (validIds.length === 0) {
    return [];
  }

  const prisma = getPrismaClient();
  const rows = await prisma.matter.findMany({
    where: { id: { in: validIds } },
    select: MATTER_LIST_ITEM_SELECT,
  });

  const byId = new Map<string, MatterListItemDTO>();
  for (const row of rows) {
    byId.set(row.id.toLowerCase(), mapMatterListItem(row));
  }

  const ordered: MatterListItemDTO[] = [];
  for (const id of validIds) {
    const item = byId.get(id);
    if (item) ordered.push(item);
  }
  return ordered;
}

export async function searchMatters(
  rawParams: SearchMattersParams = {},
  actor?: Actor
): Promise<SearchMattersResult> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let params: SearchMattersParams;
  try {
    params = searchMattersParamsSchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = getPrismaClient();

  const where: Prisma.MatterWhereInput = {};

  if (params.kind) where.kind = params.kind;
  if (params.practiceAreaId) where.practiceAreaId = params.practiceAreaId;

  if (params.status) {
    where.status = params.status;
  } else if (!params.includeArchived) {
    where.archivedAt = null;
    where.status = { not: 'ARCHIVED' };
  }

  if (params.partyId) {
    where.parties = {
      some: {
        partyId: params.partyId,
        ...(params.role ? { role: params.role } : {}),
      },
    };
  } else if (params.clientId) {
    where.parties = {
      some: {
        partyId: params.clientId,
        role: 'CLIENT',
      },
    };
  } else if (params.role) {
    where.parties = {
      some: {
        role: params.role,
      },
    };
  }

  if (params.courtId) {
    const includeArchivedProceedings = Boolean(params.includeArchived || params.status === 'ARCHIVED');
    where.proceedings = {
      some: {
        courtId: params.courtId,
        ...(includeArchivedProceedings ? {} : { archivedAt: null }),
      },
    };
  }

  if (params.query && stripBidiMarks(params.query).trim().length > 0) {
    const trimmedQuery = stripBidiMarks(params.query).trim();
    const digitsQuery = normalizeArabicDigits(trimmedQuery);
    const normQuery = normalizeArabicText(trimmedQuery);

    const orClauses: Prisma.MatterWhereInput[] = [];
    if (normQuery) {
      orClauses.push({ titleNormalized: { contains: normQuery, mode: 'insensitive' } });
      orClauses.push(linkedPartyName(normQuery, Boolean(params.includeArchived || params.status === 'ARCHIVED')));
    } else {
      orClauses.push({ title: { contains: trimmedQuery, mode: 'insensitive' } });
    }
    for (const codeTerm of Array.from(new Set([trimmedQuery, digitsQuery].filter(Boolean)))) {
      orClauses.push({ fileCode: { contains: codeTerm, mode: 'insensitive' } });
      orClauses.push({ paperFileCode: { contains: codeTerm, mode: 'insensitive' } });
    }
    where.OR = orClauses;
  }

  if (params.incompleteData) {
    const incompleteClauses: Prisma.MatterWhereInput[] = [
      { status: 'ACTIVE', paperLocationId: null },
      { parties: { none: { role: 'CLIENT', party: { archivedAt: null } } } },
      { proceedings: { some: { status: 'DRAFT', archivedAt: null } } },
      { verificationStatus: { in: ['UNREVIEWED', 'DISPUTED'] } },
    ];
    if (where.AND) {
      if (Array.isArray(where.AND)) {
        where.AND.push({ OR: incompleteClauses });
      } else {
        where.AND = [where.AND, { OR: incompleteClauses }];
      }
    } else {
      where.AND = [{ OR: incompleteClauses }];
    }
  }

  const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
  const hasExplicitOffset = params.page === undefined && params.offset !== undefined;
  const total = await prisma.matter.count({ where });
  const totalPages = Math.min(MAX_SEARCH_PAGE, Math.ceil(total / limit) || 1);
  const rawOffset = hasExplicitOffset ? Math.max(0, Math.trunc(params.offset!)) : 0;
  if (hasExplicitOffset && rawOffset >= total) {
    return {
      matters: [],
      total,
      page: totalPages,
      totalPages,
      limit,
    };
  }
  const skip = hasExplicitOffset
    ? rawOffset
    : (Math.min(Math.max(1, params.page ?? 1), totalPages) - 1) * limit;
  const page = hasExplicitOffset
    ? Math.min(Math.floor(skip / limit) + 1, totalPages)
    : Math.min(Math.max(1, params.page ?? 1), totalPages);

  const matters = await prisma.matter.findMany({
      where,
      select: MATTER_LIST_ITEM_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip,
  });

  return {
    matters: matters.map(mapMatterListItem),
    total,
    page,
    totalPages,
    limit,
  };
}

export interface SearchMatterClientsResult {
  clients: Array<{ id: string; name: string }>;
  total: number;
  page: number;
  totalPages: number;
  hasMore: boolean;
}

export async function searchMatterClients(
  actor: Actor,
  rawParams: unknown = {},
  options: ServiceExecutionOptions = {}
): Promise<SearchMatterClientsResult> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let params: z.infer<typeof searchMatterClientsParamsSchema>;
  try {
    params = searchMatterClientsParamsSchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const { page: requestedPage, limit, includeArchived, query } = params;

  const prisma = options.prismaOverride ?? getPrismaClient();

  const where: Prisma.PartyWhereInput = {
    matterParties: {
      some: {
        role: 'CLIENT',
        ...(includeArchived ? {} : { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }),
      },
    },
  };

  if (!includeArchived) {
    where.archivedAt = null;
  }

  const rawQuery = query?.trim();
  if (rawQuery) {
    const textNorm = normalizeArabicText(rawQuery);
    const phoneNorm = normalizePhone(rawQuery);
    const orClauses: Prisma.PartyWhereInput[] = [];
    if (textNorm) {
      orClauses.push({ nameNormalized: { contains: textNorm } });
    }
    if (phoneNorm && !/\p{L}/u.test(rawQuery)) {
      orClauses.push({ primaryPhoneNormalized: { contains: phoneNorm } });
      orClauses.push({ additionalPhonesNormalized: { has: phoneNorm } });
      if (typeof prisma.$queryRaw === 'function') {
        const escapedPhoneLike = `%${phoneNorm.replace(/[!%_]/g, '!$&')}%`;
        const additionalMatches = await prisma.$queryRaw<Array<{ id: string }>>`
          SELECT p."id"
          FROM "party" p
          WHERE p.trashed_at IS NULL AND (${includeArchived} OR p."archivedAt" IS NULL)
            AND EXISTS (
              SELECT 1
              FROM "matter_party" mp
              JOIN "matter" m ON m."id" = mp."matterId"
              WHERE mp."partyId" = p."id"
                AND mp."role" = 'CLIENT'::"MatterPartyRole"
                AND (${includeArchived} OR (m."archivedAt" IS NULL AND m."status" <> 'ARCHIVED'::"MatterStatus"))
            )
            AND EXISTS (
              SELECT 1
              FROM unnest(p."additionalPhonesNormalized") AS ap
              WHERE ap LIKE ${escapedPhoneLike} ESCAPE '!'
            )
          ORDER BY p."id" ASC
          LIMIT 5000
        `;
        if (additionalMatches.length > 0) {
          orClauses.push({ id: { in: additionalMatches.map((m) => m.id) } });
        }
      }
    }
    if (orClauses.length > 0) {
      where.OR = orClauses;
    } else {
      return {
        clients: [],
        total: 0,
        page: 1,
        totalPages: 1,
        hasMore: false,
      };
    }
  }

  const total = await prisma.party.count({ where });
  const totalPages = Math.min(MAX_SEARCH_PAGE, Math.ceil(total / limit) || 1);
  const page = Math.min(requestedPage, totalPages);
  const records = await prisma.party.findMany({
    where,
    skip: (page - 1) * limit,
    take: limit,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true },
  });

  return {
    clients: records,
    total,
    page,
    totalPages,
    hasMore: page < totalPages,
  };
}

export async function getPartyMatterAssociations(
  actor: Actor,
  rawParams: GetPartyMatterAssociationsParams
): Promise<PartyMatterAssociationsResult> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let params: GetPartyMatterAssociationsParams;
  try {
    params = getPartyMatterAssociationsSchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = getPrismaClient();

  const where: Prisma.MatterPartyWhereInput = {
    partyId: params.partyId,
    ...(params.role ? { role: params.role } : {}),
  };

  const rawLimit = params.limit ?? 50;
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 50;
  const rawOffset = params.offset ?? 0;
  const offset = Number.isFinite(rawOffset) ? Math.min(Math.max(Math.trunc(rawOffset), 0), MAX_SEARCH_PAGE * 100) : 0;

  const [associations, total] = await Promise.all([
    prisma.matterParty.findMany({
      where,
      select: {
        id: true,
        role: true,
        isPrimaryContact: true,
        matter: { select: { id: true, fileCode: true, title: true, status: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.matterParty.count({ where }),
  ]);

  const dtos: PartyMatterAssociationDTO[] = associations.map((mp) => ({
    matterPartyId: mp.id,
    matterId: mp.matter.id,
    fileCode: mp.matter.fileCode,
    title: mp.matter.title,
    status: mp.matter.status,
    role: mp.role,
    isPrimaryContact: mp.isPrimaryContact,
  }));

  return {
    associations: dtos,
    total,
  };
}

export async function findSimilarProceedings(
  actor: Actor,
  rawParams: FindSimilarProceedingsParams
): Promise<FindSimilarProceedingsResult> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let params: FindSimilarProceedingsParams;
  try {
    params = findSimilarProceedingsSchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const rows = await querySimilarProceedingRows(getPrismaClient(), params);
  const candidates = rows.map(({ directMatch, yearMatches, ...candidate }): SimilarProceedingCandidateDTO => ({
    ...candidate,
    similarityReason: directMatch
      ? 'تطابق تام في المحكمة ورقم الدعوى وسنة القيد ونوعه ودائرته'
      : yearMatches
        ? 'تطابق في المحكمة والرقم والسنة (نوع القيد أو الدائرة مختلفان أو غير محددين)'
        : 'تطابق في رقم الدعوى في نفس المحكمة (سنة مختلفة أو غير محددة)',
  }));
  return { candidates, hasDirectMatch: rows.some((row) => row.directMatch) };
}

export async function archiveMatter(
  actor: Actor,
  rawInput: ArchiveMatterInput,
  options: ServiceExecutionOptions = {}
): Promise<LifecycleCommandResult> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: ArchiveMatterInput;
  try {
    input = archiveMatterSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'archiveMatter',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'archiveMatter',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const replayResult = extractLifecycleResult(claim);
        if (replayResult) {
          return replayResult;
        }
        const resourceId = extractResourceId(claim);
        const m = await tx.matter.findUnique({
          where: { id: resourceId },
          select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
        });
        if (!m) throw new NotFoundError('ملف القضية غير موجود.');
        const opVersion = extractOperationVersion(claim.resultPayload, m.version);
        return {
          id: m.id,
          version: m.version,
          status: m.status,
          archivedAt: m.archivedAt?.toISOString() ?? null,
          updatedAt: m.updatedAt.toISOString(),
          operationVersion: opVersion,
        };
      }

      // Lock matter row
      const [matter] = await tx.$queryRaw<Array<{
        id: string;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "version", "status", "archivedAt"
        FROM "matter"
        WHERE "trashed_at" IS NULL AND "id" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new UnsupportedTransitionError('ملف القضية مؤرشف بالفعل ولا يمكن إعادة أرشفته.');
      }

      // =========================================================================
      // CRITICAL OBLIGATION EXTENSION POINT (T08 / T09)
      // =========================================================================
      // In accordance with WORKFLOWS.md Section 11:
      // A SCHEDULED hearing or an open CONFIRMED legal deadline blocks archiving the matter.
      const scheduledHearings = await tx.hearing.count({
        where: { proceeding: { matterId: input.matterId }, status: 'SCHEDULED' }
      });
      if (scheduledHearings > 0) throw new ActiveObligationError('لا يمكن أرشفة ملف القضية لوجود جلسات مجدولة قائمة.');
      const openDeadlines = await tx.deadline.count({
        where: { matterId: input.matterId, status: 'CONFIRMED', completedAt: null }
      });
      if (openDeadlines > 0) throw new ActiveObligationError('لا يمكن أرشفة ملف القضية لوجود مواعيد قانونية مؤكدة غير مكتملة.');
      // =========================================================================

      const now = new Date();
      const nextVersion = matter.version + 1;

      const updated = await tx.matter.update({
        where: { id: input.matterId },
        data: {
          status: 'ARCHIVED',
          archivedAt: now,
          archiveReason: input.reason.trim(),
          version: nextVersion,
          updatedById: actor.id,
        },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });

      const openTasks = await tx.task.findMany({
        where: {
          status: { in: ['OPEN', 'IN_PROGRESS'] },
          OR: [
            { matterId: input.matterId },
            { proceeding: { matterId: input.matterId } },
            { hearing: { proceeding: { matterId: input.matterId } } },
            { deadline: { matterId: input.matterId } },
            { deadline: { proceeding: { matterId: input.matterId } } },
          ],
        },
        select: { id: true },
      });
      await cancelSourceReminderJobsBatch(
        tx,
        'Task',
        openTasks.map((t) => t.id),
        now
      );

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'ARCHIVE_MATTER',
        entityType: 'Matter',
        entityId: updated.id,
        changedFields: {
          previousStatus: matter.status,
          newStatus: 'ARCHIVED',
          archiveReason: input.reason.trim(),
          archivedAt: now.toISOString(),
        },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'archiveMatter',
        key: input.idempotencyKey,
        resultType: 'LifecycleCommandResult',
        resultId: updated.id,
        resultPayload: {
          operation: 'ARCHIVE_MATTER',
          id: updated.id,
          resourceId: updated.id,
          version: updated.version,
          status: updated.status,
          archivedAt: updated.archivedAt?.toISOString() ?? null,
          updatedAt: updated.updatedAt.toISOString(),
          operationVersion: updated.version,
        },
      });

      return {
        id: updated.id,
        version: updated.version,
        status: updated.status,
        archivedAt: updated.archivedAt?.toISOString() ?? null,
        updatedAt: updated.updatedAt.toISOString(),
        operationVersion: updated.version,
      };
    },
    async (resolved) => {
      const replayResult = extractLifecycleResult(resolved);
      if (replayResult) {
        return replayResult;
      }
      const resourceId = extractResourceId(resolved);
      const m = await prisma.matter.findUnique({
        where: { id: resourceId },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });
      if (!m) throw new NotFoundError('ملف القضية غير موجود.');
      return {
        id: m.id,
        version: m.version,
        status: m.status,
        archivedAt: m.archivedAt?.toISOString() ?? null,
        updatedAt: m.updatedAt.toISOString(),
        operationVersion: extractOperationVersion(resolved.resultPayload, m.version),
      };
    },
    options.tx
  );
}

export async function reopenMatter(
  actor: Actor,
  rawInput: ReopenMatterInput,
  options: ServiceExecutionOptions = {}
): Promise<LifecycleCommandResult> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: ReopenMatterInput;
  try {
    input = reopenMatterSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'reopenMatter',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'reopenMatter',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const replayResult = extractLifecycleResult(claim);
        if (replayResult) {
          return replayResult;
        }
        const resourceId = extractResourceId(claim);
        const m = await tx.matter.findUnique({
          where: { id: resourceId },
          select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
        });
        if (!m) throw new NotFoundError('ملف القضية غير موجود.');
        const opVersion = extractOperationVersion(claim.resultPayload, m.version);
        return {
          id: m.id,
          version: m.version,
          status: m.status,
          archivedAt: m.archivedAt?.toISOString() ?? null,
          updatedAt: m.updatedAt.toISOString(),
          operationVersion: opVersion,
        };
      }

      // Lock matter row
      const [matter] = await tx.$queryRaw<Array<{
        id: string;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "version", "status", "archivedAt"
        FROM "matter"
        WHERE "trashed_at" IS NULL AND "id" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      if (matter.status !== 'ARCHIVED' || matter.archivedAt === null) {
        throw new UnsupportedTransitionError('لا يمكن إلغاء أرشفة ملف قضية غير مؤرشف.');
      }

      // Check client presence to determine target status (ACTIVE if client present, else DRAFT)
      const clientCount = await tx.matterParty.count({
        where: { matterId: input.matterId, role: 'CLIENT', party: { archivedAt: null } },
      });
      const restoredStatus = clientCount > 0 ? 'ACTIVE' : 'DRAFT';

      const nextVersion = matter.version + 1;

      const updated = await tx.matter.update({
        where: { id: input.matterId },
        data: {
          status: restoredStatus,
          archivedAt: null,
          archiveReason: null,
          closingDate: null,
          version: nextVersion,
          updatedById: actor.id,
        },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });

      const now = new Date();
      const todayUtc = parseCalendarDateToUtcDate(getCairoTodayDateString(now))!;
      const openTasks = await tx.task.findMany({
        where: {
          status: { in: ['OPEN', 'IN_PROGRESS'] },
          dueDate: { gte: todayUtc },
          AND: [
            {
              OR: [
                { matterId: input.matterId },
                { proceeding: { matterId: input.matterId } },
                { hearing: { proceeding: { matterId: input.matterId } } },
                { deadline: { matterId: input.matterId } },
                { deadline: { proceeding: { matterId: input.matterId } } },
              ],
            },
            {
              AND: [
                { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
                { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
                { OR: [{ deadlineId: null }, { deadline: { proceedingId: null } }, { deadline: { proceeding: { archivedAt: null } } }] },
              ],
            },
          ],
        },
        select: {
          id: true,
          version: true,
          matterId: true,
          proceedingId: true,
          dueDate: true,
          dueTime: true,
          createdById: true,
        },
      });
      await enqueueMissingSourceReminderJobsBatch(
        tx,
        'Task',
        openTasks
          .filter((t): t is typeof t & { dueDate: Date } => t.dueDate !== null)
          .map((t) => {
            const dueDateStr = t.dueDate.toISOString().slice(0, 10);
            return {
              sourceId: t.id,
              sourceVersion: t.version,
              eventDateYmd: dueDateStr,
              deduplicationKey: `task_reminder_${t.id}_v${t.version}_reopen_m${updated.version}`,
              payload: {
                taskId: t.id,
                matterId: t.matterId,
                proceedingId: t.proceedingId,
                dueDate: dueDateStr,
                dueTime: t.dueTime,
                sourceVersion: t.version,
                recipientUserId: t.createdById,
              },
            };
          })
      );

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REOPEN_MATTER',
        entityType: 'Matter',
        entityId: updated.id,
        changedFields: {
          previousStatus: matter.status,
          newStatus: restoredStatus,
          reopenReason: input.reason.trim(),
        },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'reopenMatter',
        key: input.idempotencyKey,
        resultType: 'LifecycleCommandResult',
        resultId: updated.id,
        resultPayload: {
          operation: 'REOPEN_MATTER',
          id: updated.id,
          resourceId: updated.id,
          version: updated.version,
          status: updated.status,
          archivedAt: null,
          updatedAt: updated.updatedAt.toISOString(),
          operationVersion: updated.version,
        },
      });

        return {
          id: updated.id,
          version: updated.version,
          status: updated.status,
          archivedAt: null,
          updatedAt: updated.updatedAt.toISOString(),
          operationVersion: updated.version,
        };
      },
      async (resolved) => {
        const replayResult = extractLifecycleResult(resolved);
        if (replayResult) {
          return replayResult;
        }
        const resourceId = extractResourceId(resolved);
        const m = await prisma.matter.findUnique({
          where: { id: resourceId },
          select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
        });
        if (!m) throw new NotFoundError('ملف القضية غير موجود.');
        return {
          id: m.id,
          version: m.version,
          status: m.status,
          archivedAt: m.archivedAt?.toISOString() ?? null,
          updatedAt: m.updatedAt.toISOString(),
          operationVersion: extractOperationVersion(resolved.resultPayload, m.version),
        };
      },
      options.tx
    );
}

export async function archiveProceeding(
  actor: Actor,
  rawInput: ArchiveProceedingInput,
  options: ServiceExecutionOptions = {}
): Promise<LifecycleCommandResult> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: ArchiveProceedingInput;
  try {
    input = archiveProceedingSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'archiveProceeding',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'archiveProceeding',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const replayResult = extractLifecycleResult(claim);
        if (replayResult) {
          return replayResult;
        }
        const resourceId = extractResourceId(claim);
        const p = await tx.proceeding.findUnique({
          where: { id: resourceId },
          select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
        });
        if (!p) throw new NotFoundError('القيد القضائي غير موجود.');
        const opVersion = extractOperationVersion(claim.resultPayload, p.version);
        return {
          id: p.id,
          version: p.version,
          status: p.status,
          archivedAt: p.archivedAt?.toISOString() ?? null,
          updatedAt: p.updatedAt.toISOString(),
          operationVersion: opVersion,
        };
      }

      // Lock parent matter row FIRST
      const [matter] = await tx.$queryRaw<Array<{
        id: string;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "version", "status", "archivedAt"
        FROM "matter"
        WHERE "trashed_at" IS NULL AND "id" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('ملف القضية مؤرشف ولا يمكن تعديل قيوده بشكل منفرد.');
      }

      // Lock proceeding row SECOND
      const [proceeding] = await tx.$queryRaw<Array<{
        id: string;
        matterId: string;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "matterId", "version", "status", "archivedAt"
        FROM "proceeding"
        WHERE "trashed_at" IS NULL AND "id" = ${input.proceedingId}
          AND "matterId" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!proceeding || proceeding.matterId !== input.matterId) {
        throw new NotFoundError('القيد القضائي غير موجود.');
      }

      if (proceeding.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      if (proceeding.archivedAt !== null) {
        throw new UnsupportedTransitionError('القيد القضائي مؤرشف بالفعل ولا يمكن إعادة أرشفته.');
      }

      // =========================================================================
      // CRITICAL OBLIGATION EXTENSION POINT (T08 / T09)
      // =========================================================================
      // In accordance with WORKFLOWS.md Section 11:
      // A SCHEDULED hearing or an open CONFIRMED legal deadline blocks archiving the proceeding.
      const scheduledHearings = await tx.hearing.count({
        where: { proceedingId: input.proceedingId, status: 'SCHEDULED' }
      });
      if (scheduledHearings > 0) throw new ActiveObligationError('لا يمكن أرشفة القيد القضائي لوجود جلسات مجدولة قائمة.');
      const openDeadlines = await tx.deadline.count({
        where: { proceedingId: input.proceedingId, status: 'CONFIRMED', completedAt: null }
      });
      if (openDeadlines > 0) throw new ActiveObligationError('لا يمكن أرشفة القيد القضائي لوجود مواعيد قانونية مؤكدة غير مكتملة.');
      // =========================================================================

      const now = new Date();
      const nextProceedingVersion = proceeding.version + 1;

      const updated = await tx.proceeding.update({
        where: { id: input.proceedingId },
        data: {
          archivedAt: now,
          archiveReason: input.reason.trim(),
          version: nextProceedingVersion,
          updatedById: actor.id,
        },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      const openTasks = await tx.task.findMany({
        where: {
          status: { in: ['OPEN', 'IN_PROGRESS'] },
          OR: [
            { proceedingId: input.proceedingId },
            { hearing: { proceedingId: input.proceedingId } },
            { deadline: { proceedingId: input.proceedingId } },
          ],
        },
        select: { id: true },
      });
      await cancelSourceReminderJobsBatch(
        tx,
        'Task',
        openTasks.map((t) => t.id),
        now
      );

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'ARCHIVE_PROCEEDING',
        entityType: 'Proceeding',
        entityId: updated.id,
        changedFields: {
          matterId: input.matterId,
          archiveReason: input.reason.trim(),
          archivedAt: now.toISOString(),
        },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'archiveProceeding',
        key: input.idempotencyKey,
        resultType: 'LifecycleCommandResult',
        resultId: updated.id,
        resultPayload: {
          operation: 'ARCHIVE_PROCEEDING',
          id: updated.id,
          resourceId: updated.id,
          version: updated.version,
          status: updated.status,
          archivedAt: updated.archivedAt?.toISOString() ?? null,
          updatedAt: updated.updatedAt.toISOString(),
          operationVersion: updated.version,
        },
      });

      return {
        id: updated.id,
        version: updated.version,
        status: updated.status,
        archivedAt: updated.archivedAt?.toISOString() ?? null,
        updatedAt: updated.updatedAt.toISOString(),
        operationVersion: updated.version,
      };
    },
    async (resolved) => {
      const replayResult = extractLifecycleResult(resolved);
      if (replayResult) {
        return replayResult;
      }
      const resourceId = extractResourceId(resolved);
      const p = await prisma.proceeding.findUnique({
        where: { id: resourceId },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });
      if (!p) throw new NotFoundError('القيد القضائي غير موجود.');
      return {
        id: p.id,
        version: p.version,
        status: p.status,
        archivedAt: p.archivedAt?.toISOString() ?? null,
        updatedAt: p.updatedAt.toISOString(),
        operationVersion: extractOperationVersion(resolved.resultPayload, p.version),
      };
    },
    options.tx
  );
}

export async function reopenProceeding(
  actor: Actor,
  rawInput: ReopenProceedingInput,
  options: ServiceExecutionOptions = {}
): Promise<LifecycleCommandResult> {
  assertActorAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);

  let input: ReopenProceedingInput;
  try {
    input = reopenProceedingSchema.parse(rawInput);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = options.prismaOverride ?? getPrismaClient();

  return runMatterCommand(
    prisma,
    {
      actorId: actor.id,
      commandType: 'reopenProceeding',
      key: input.idempotencyKey,
      payload: input,
    },
    async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'reopenProceeding',
        key: input.idempotencyKey,
        payload: input,
      });

      if (claim.isReplay) {
        const replayResult = extractLifecycleResult(claim);
        if (replayResult) {
          return replayResult;
        }
        const resourceId = extractResourceId(claim);
        const p = await tx.proceeding.findUnique({
          where: { id: resourceId },
          select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
        });
        if (!p) throw new NotFoundError('القيد القضائي غير موجود.');
        const opVersion = extractOperationVersion(claim.resultPayload, p.version);
        return {
          id: p.id,
          version: p.version,
          status: p.status,
          archivedAt: p.archivedAt?.toISOString() ?? null,
          updatedAt: p.updatedAt.toISOString(),
          operationVersion: opVersion,
        };
      }

      // Lock parent matter row FIRST
      const [matter] = await tx.$queryRaw<Array<{
        id: string;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "version", "status", "archivedAt"
        FROM "matter"
        WHERE "trashed_at" IS NULL AND "id" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!matter) throw new NotFoundError('ملف القضية غير موجود.');

      if (matter.status === 'ARCHIVED' || matter.archivedAt !== null) {
        throw new MatterArchivedError('لا يمكن إلغاء أرشفة قيد قضائي تابع لملف مؤرشف. يجب إلغاء أرشفة ملف القضية أولاً.');
      }

      // Lock proceeding row SECOND
      const [proceeding] = await tx.$queryRaw<Array<{
        id: string;
        matterId: string;
        version: number;
        status: string;
        archivedAt: Date | null;
      }>>`
        SELECT "id", "matterId", "version", "status", "archivedAt"
        FROM "proceeding"
        WHERE "trashed_at" IS NULL AND "id" = ${input.proceedingId}
          AND "matterId" = ${input.matterId}
        FOR UPDATE;
      `;
      if (!proceeding || proceeding.matterId !== input.matterId) {
        throw new NotFoundError('القيد القضائي غير موجود.');
      }

      if (proceeding.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      if (proceeding.archivedAt === null) {
        throw new UnsupportedTransitionError('لا يمكن إلغاء أرشفة قيد قضائي غير مؤرشف.');
      }

      const nextProceedingVersion = proceeding.version + 1;

      const updated = await tx.proceeding.update({
        where: { id: input.proceedingId },
        data: {
          archivedAt: null,
          archiveReason: null,
          version: nextProceedingVersion,
          updatedById: actor.id,
        },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });

      // Increment parent matter version
      await tx.$executeRaw`
        UPDATE "matter"
        SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedById" = ${actor.id}
        WHERE "id" = ${input.matterId};
      `;

      const now = new Date();
      const todayUtc = parseCalendarDateToUtcDate(getCairoTodayDateString(now))!;
      const openTasks = await tx.task.findMany({
        where: {
          status: { in: ['OPEN', 'IN_PROGRESS'] },
          dueDate: { gte: todayUtc },
          OR: [
            { proceedingId: input.proceedingId },
            { AND: [{ proceedingId: null }, { hearing: { proceedingId: input.proceedingId } }] },
            { AND: [{ proceedingId: null }, { deadline: { proceedingId: input.proceedingId } }] },
          ],
        },
        select: {
          id: true,
          version: true,
          matterId: true,
          proceedingId: true,
          dueDate: true,
          dueTime: true,
          createdById: true,
        },
      });
      await enqueueMissingSourceReminderJobsBatch(
        tx,
        'Task',
        openTasks
          .filter((t): t is typeof t & { dueDate: Date } => t.dueDate !== null)
          .map((t) => {
            const dueDateStr = t.dueDate.toISOString().slice(0, 10);
            return {
              sourceId: t.id,
              sourceVersion: t.version,
              eventDateYmd: dueDateStr,
              deduplicationKey: `task_reminder_${t.id}_v${t.version}_reopen_p${updated.version}`,
              payload: {
                taskId: t.id,
                matterId: t.matterId,
                proceedingId: t.proceedingId,
                dueDate: dueDateStr,
                dueTime: t.dueTime,
                sourceVersion: t.version,
                recipientUserId: t.createdById,
              },
            };
          })
      );

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REOPEN_PROCEEDING',
        entityType: 'Proceeding',
        entityId: updated.id,
        changedFields: {
          matterId: input.matterId,
          reopenReason: input.reason.trim(),
        },
      });

      await completeIdempotencyKey(tx, {
        actorId: actor.id,
        commandType: 'reopenProceeding',
        key: input.idempotencyKey,
        resultType: 'LifecycleCommandResult',
        resultId: updated.id,
        resultPayload: {
          operation: 'REOPEN_PROCEEDING',
          id: updated.id,
          resourceId: updated.id,
          version: updated.version,
          status: updated.status,
          archivedAt: null,
          updatedAt: updated.updatedAt.toISOString(),
          operationVersion: updated.version,
        },
      });

      return {
        id: updated.id,
        version: updated.version,
        status: updated.status,
        archivedAt: null,
        updatedAt: updated.updatedAt.toISOString(),
        operationVersion: updated.version,
      };
    },
    async (resolved) => {
      const replayResult = extractLifecycleResult(resolved);
      if (replayResult) {
        return replayResult;
      }
      const resourceId = extractResourceId(resolved);
      const p = await prisma.proceeding.findUnique({
        where: { id: resourceId },
        select: { id: true, version: true, status: true, archivedAt: true, updatedAt: true },
      });
      if (!p) throw new NotFoundError('القيد القضائي غير موجود.');
      return {
        id: p.id,
        version: p.version,
        status: p.status,
        archivedAt: p.archivedAt?.toISOString() ?? null,
        updatedAt: p.updatedAt.toISOString(),
        operationVersion: extractOperationVersion(resolved.resultPayload, p.version),
      };
    },
    options.tx
  );
}

export async function searchProceedings(
  rawParams: SearchProceedingsParams = {},
  actor?: Actor
): Promise<SearchProceedingsResult> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let params: SearchProceedingsParams;
  try {
    params = searchProceedingsParamsSchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = getPrismaClient();

  const where: Prisma.ProceedingWhereInput = {};

  if (params.courtId) where.courtId = params.courtId;
  if (params.matterId) where.matterId = params.matterId;
  if (params.status) where.status = params.status;
  if (params.instance) where.instance = params.instance;

  if (!params.includeArchived) {
    where.archivedAt = null;
    where.matter = { archivedAt: null, status: { not: 'ARCHIVED' } };
  }

  if (params.query && stripBidiMarks(params.query).trim().length > 0) {
    const q = stripBidiMarks(params.query).trim();
    const normDigits = normalizeArabicDigits(q);
    const normText = normalizeArabicText(q);
    const normDocketTerm = normText || normDigits;

    const orClauses: Prisma.ProceedingWhereInput[] = [
      ...proceedingDocketPair(q),
      { numberNormalized: { contains: normDocketTerm, mode: 'insensitive' } },
      { yearNormalized: { contains: normDocketTerm, mode: 'insensitive' } },
    ];
    if (normDigits !== q) {
      orClauses.push({ numberText: { contains: q, mode: 'insensitive' } });
      orClauses.push({ yearLabel: { contains: q, mode: 'insensitive' } });
    }

    for (const codeTerm of Array.from(new Set([q, normDigits].filter(Boolean)))) {
      orClauses.push({ matter: { fileCode: { contains: codeTerm, mode: 'insensitive' } } });
    }

    if (normText) {
      orClauses.push({ court: { nameNormalized: { contains: normText, mode: 'insensitive' } } });
      orClauses.push({ circuitNormalized: { contains: normText, mode: 'insensitive' } });
      orClauses.push({ registerTypeNormalized: { contains: normText, mode: 'insensitive' } });
      orClauses.push({ matter: { titleNormalized: { contains: normText, mode: 'insensitive' } } });
    } else {
      orClauses.push({ court: { name: { contains: q, mode: 'insensitive' } } });
      orClauses.push({ circuit: { contains: q, mode: 'insensitive' } });
      orClauses.push({ registerType: { contains: q, mode: 'insensitive' } });
      orClauses.push({ matter: { title: { contains: q, mode: 'insensitive' } } });
    }

    where.OR = orClauses;
  }

  const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
  const hasExplicitOffset = params.page === undefined && params.offset !== undefined;
  const total = await prisma.proceeding.count({ where });
  const totalPages = Math.min(MAX_SEARCH_PAGE, Math.ceil(total / limit) || 1);
  const rawOffset = hasExplicitOffset ? Math.max(0, Math.trunc(params.offset!)) : 0;
  if (hasExplicitOffset && rawOffset >= total) {
    return {
      proceedings: [],
      total,
      page: totalPages,
      totalPages,
      limit,
    };
  }
  const rawPage = params.page ?? 1;
  const clampedPage = Number.isFinite(rawPage) ? Math.min(totalPages, Math.max(1, Math.trunc(rawPage))) : 1;
  const skip = hasExplicitOffset
    ? rawOffset
    : (clampedPage - 1) * limit;
  const page = hasExplicitOffset
    ? Math.min(Math.floor(skip / limit) + 1, totalPages)
    : clampedPage;

  const proceedings = await prisma.proceeding.findMany({
    where,
    select: {
      id: true,
      matterId: true,
      courtId: true,
      instance: true,
      registerType: true,
      circuit: true,
      numberText: true,
      yearLabel: true,
      status: true,
      archivedAt: true,
      updatedAt: true,
      court: { select: { name: true } },
      matter: { select: { title: true, fileCode: true } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
    skip,
  });

  return {
    proceedings: proceedings.map((p) => ({
      id: p.id,
      matterId: p.matterId,
      matterTitle: p.matter.title,
      matterFileCode: p.matter.fileCode,
      courtId: p.courtId,
      courtName: p.court.name,
      instance: p.instance,
      registerType: p.registerType,
      circuit: p.circuit,
      numberText: p.numberText,
      yearLabel: p.yearLabel,
      status: p.status,
      archivedAt: p.archivedAt?.toISOString() ?? null,
      updatedAt: p.updatedAt.toISOString(),
    })),
    total,
    page,
    totalPages,
    limit,
  };
}

function mapPartyToUnifiedItem(p: {
  id: string;
  name: string;
  kind: string;
  primaryPhone: string | null;
  archivedAt: Date | null;
  updatedAt: Date;
}): UnifiedSearchResultItem {
  const subtitle = p.primaryPhone ? p.primaryPhone : (p.kind === 'PERSON' ? 'شخص طبيعي' : 'جهة اعتبارية / منشأة');
  return {
    id: p.id,
    entityType: 'PARTY',
    title: p.name,
    subtitle: subtitle || 'طرف',
    badge: p.kind === 'PERSON' ? 'فرد' : 'جهة',
    href: `/parties/${p.id}`,
    isArchived: Boolean(p.archivedAt),
    updatedAt: p.updatedAt.toISOString(),
  };
}

const UNIFIED_MATTER_STATUS_LABELS: Record<string, string> = {
  DRAFT: 'مسودة',
  ACTIVE: 'نشط',
  ON_HOLD: 'معلق مؤقتاً',
  CLOSED: 'منتهي ومغلق',
  ARCHIVED: 'مؤرشف',
};

const UNIFIED_PROCEEDING_STATUS_LABELS: Record<string, string> = {
  DRAFT: 'مسودة قيد',
  ACTIVE: 'متداول بالجلسات',
  AWAITING_JUDGMENT: 'حجز للحكم',
  DECIDED: 'محكوم فيه',
  CLOSED: 'منتهي ومغلق',
};

function mapMatterToUnifiedItem(m: {
  id: string;
  fileCode: string;
  title: string;
  kind: string;
  status: string;
  archivedAt: Date | null;
  updatedAt: Date;
  parties?: Array<{ party: { name: string } }>;
}): UnifiedSearchResultItem {
  const primaryClient = m.parties?.[0]?.party.name;
  const isArchived = Boolean(m.archivedAt) || m.status === 'ARCHIVED';
  return {
    id: m.id,
    entityType: 'MATTER',
    title: m.title,
    subtitle: `${m.fileCode}${primaryClient ? ` • ${primaryClient}` : ''}`,
    code: m.fileCode,
    badge: isArchived ? 'مؤرشف' : (UNIFIED_MATTER_STATUS_LABELS[m.status] ?? m.status),
    href: `/matters/${m.id}`,
    isArchived,
    updatedAt: m.updatedAt.toISOString(),
  };
}

function mapProceedingToUnifiedItem(p: {
  id: string;
  matterId: string;
  courtId: string;
  instance: string;
  registerType: string | null;
  circuit: string | null;
  numberText: string | null;
  yearLabel: string | null;
  status: string;
  archivedAt: Date | null;
  updatedAt: Date;
  court: { name: string };
  matter: { title: string; fileCode: string; status?: string; archivedAt?: Date | null };
}): UnifiedSearchResultItem {
  const docket = p.numberText
    ? p.yearLabel
      ? `${p.numberText}/${p.yearLabel}`
      : p.numberText
    : 'بدون رقم';
  const isArchived = Boolean(p.archivedAt) || Boolean(p.matter.archivedAt) || p.matter.status === 'ARCHIVED';
  const badge = isArchived
    ? 'مؤرشف'
    : (UNIFIED_PROCEEDING_STATUS_LABELS[p.status] ?? p.status);
  return {
    id: p.id,
    entityType: 'PROCEEDING',
    title: `${p.court.name} - ${docket}`,
    subtitle: `${p.matter.fileCode} • ${p.matter.title}`,
    badge,
    href: `/matters/${p.matterId}/proceedings/${p.id}`,
    isArchived,
    updatedAt: p.updatedAt.toISOString(),
  };
}

const DOCUMENT_UNIFIED_SELECT = {
  id: true,
  title: true,
  documentType: true,
  matterId: true,
  partyId: true,
  archivedAt: true,
  updatedAt: true,
  matter: { select: { id: true, fileCode: true, title: true, status: true, archivedAt: true } },
  party: { select: { id: true, name: true, archivedAt: true } },
  proceeding: { select: { archivedAt: true } },
  hearing: { select: { proceeding: { select: { archivedAt: true } } } },
} satisfies Prisma.DocumentSelect;

function mapDocumentToUnifiedItem(d: {
  id: string;
  title: string;
  documentType: DocumentType;
  matterId: string | null;
  partyId: string | null;
  archivedAt: Date | null;
  updatedAt: Date;
  matter: { id: string; fileCode: string; title: string; status: string; archivedAt: Date | null } | null;
  party: { id: string; name: string; archivedAt: Date | null } | null;
  proceeding: { archivedAt: Date | null } | null;
  hearing: { proceeding: { archivedAt: Date | null } } | null;
}): UnifiedSearchResultItem {
  const isArchived =
    Boolean(d.archivedAt) ||
    Boolean(d.matter?.archivedAt) ||
    d.matter?.status === 'ARCHIVED' ||
    Boolean(d.party?.archivedAt) ||
    Boolean(d.proceeding?.archivedAt) ||
    Boolean(d.hearing?.proceeding?.archivedAt);
  const subtitle = d.matter
    ? `${d.matter.fileCode} • ${d.matter.title}`
    : d.party?.name;
  return {
    id: d.id,
    entityType: 'DOCUMENT',
    title: d.title,
    ...(subtitle ? { subtitle } : {}),
    ...(d.matter?.fileCode ? { code: d.matter.fileCode } : {}),
    badge: DOCUMENT_TYPE_LABELS_AR[d.documentType] ?? d.documentType,
    href: `/documents/${d.id}`,
    isArchived,
    updatedAt: d.updatedAt.toISOString(),
  };
}

export async function unifiedSearch(
  rawParams: UnifiedSearchParams = {},
  actor?: Actor
): Promise<UnifiedSearchResult> {
  if (!actor || !actor.id) {
    throw new UnauthorizedError('المستخدم غير مصرح له.');
  }
  assertActorAuthorized(actor, 'READ_CLIENT_DATA');

  let params: UnifiedSearchParams;
  try {
    params = unifiedSearchParamsSchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { message, fieldErrors } = formatZodError(err);
      throw new MatterValidationError(message, fieldErrors);
    }
    throw err;
  }

  const prisma = getPrismaClient();
  const query = stripBidiMarks(params.query ?? '').trim();
  const searchType = params.type ?? 'ALL';
  const includeArchived = params.includeArchived ?? false;
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);

  // 1. Party where clause (additionalPhonesNormalized raw match is resolved inside executeUnifiedSearch on db/tx)
  const buildPartyWhere = async (
    db: PrismaClient | Prisma.TransactionClient
  ): Promise<Prisma.PartyWhereInput> => {
    const pw: Prisma.PartyWhereInput = {};
    if (!includeArchived) {
      pw.archivedAt = null;
    }
    if (query) {
      const qDigits = normalizeArabicDigits(query);
      const qPhone = normalizePhone(query);
      const qText = normalizeArabicText(query);

      const orClauses: Prisma.PartyWhereInput[] = [];
      if (qText) {
        orClauses.push({ nameNormalized: { contains: qText, mode: 'insensitive' } });
      } else {
        orClauses.push({ name: { contains: query, mode: 'insensitive' } });
      }
      if (!/\p{L}/u.test(query)) {
        for (const phoneTerm of Array.from(new Set([query, qDigits].filter(Boolean)))) {
          orClauses.push({ primaryPhone: { contains: phoneTerm, mode: 'insensitive' } });
        }
        for (const normPhoneTerm of Array.from(new Set([qDigits, qPhone].filter(Boolean)))) {
          orClauses.push({ primaryPhoneNormalized: { contains: normPhoneTerm, mode: 'insensitive' } });
        }
        if (qPhone) {
          orClauses.push({ additionalPhonesNormalized: { has: qPhone } });
          if (typeof db.$queryRaw === 'function') {
            const escapedPhoneLike = `%${qPhone.replace(/[!%_]/g, '!$&')}%`;
            const additionalMatches = await db.$queryRaw<Array<{ id: string }>>`
              SELECT p."id"
              FROM "party" p
              WHERE p.trashed_at IS NULL AND EXISTS (
                SELECT 1
                FROM unnest(p."additionalPhonesNormalized") AS ap
                WHERE ap LIKE ${escapedPhoneLike} ESCAPE '!'
              )
              ${!includeArchived ? Prisma.sql`AND p."archivedAt" IS NULL` : Prisma.empty}
              ORDER BY p."id" ASC
              LIMIT 5000
            `;
            if (additionalMatches.length > 0) {
              orClauses.push({ id: { in: additionalMatches.map((m) => m.id) } });
            }
          }
        }
      }
      pw.OR = orClauses;
    }
    return pw;
  };

  // 2. Matter where clause
  const matterWhere: Prisma.MatterWhereInput = {};
  if (!includeArchived) {
    matterWhere.archivedAt = null;
    matterWhere.status = { not: 'ARCHIVED' };
  }
  if (query) {
    const qDigits = normalizeArabicDigits(query);
    const normQuery = normalizeArabicText(query);

    const orClauses: Prisma.MatterWhereInput[] = [];
    if (normQuery) {
      orClauses.push({ titleNormalized: { contains: normQuery, mode: 'insensitive' } });
      orClauses.push(linkedPartyName(normQuery, includeArchived));
    } else {
      orClauses.push({ title: { contains: query, mode: 'insensitive' } });
    }
    for (const codeTerm of Array.from(new Set([query, qDigits].filter(Boolean)))) {
      orClauses.push({ fileCode: { contains: codeTerm, mode: 'insensitive' } });
      orClauses.push({ paperFileCode: { contains: codeTerm, mode: 'insensitive' } });
    }
    matterWhere.OR = orClauses;
  }

  // 3. Proceeding where clause
  const procWhere: Prisma.ProceedingWhereInput = {};
  if (!includeArchived) {
    procWhere.archivedAt = null;
    procWhere.matter = { archivedAt: null, status: { not: 'ARCHIVED' } };
  }
  if (query) {
    const qDigits = normalizeArabicDigits(query);
    const normText = normalizeArabicText(query);
    const normDocketTerm = normText || qDigits;

    const orClauses: Prisma.ProceedingWhereInput[] = [
      ...proceedingDocketPair(query),
      { numberNormalized: { contains: normDocketTerm, mode: 'insensitive' } },
      { yearNormalized: { contains: normDocketTerm, mode: 'insensitive' } },
    ];
    if (qDigits !== query) {
      orClauses.push({ numberText: { contains: query, mode: 'insensitive' } });
      orClauses.push({ yearLabel: { contains: query, mode: 'insensitive' } });
    }

    for (const codeTerm of Array.from(new Set([query, qDigits].filter(Boolean)))) {
      orClauses.push({ matter: { fileCode: { contains: codeTerm, mode: 'insensitive' } } });
    }

    if (normText) {
      orClauses.push({ court: { nameNormalized: { contains: normText, mode: 'insensitive' } } });
      orClauses.push({ circuitNormalized: { contains: normText, mode: 'insensitive' } });
      orClauses.push({ registerTypeNormalized: { contains: normText, mode: 'insensitive' } });
      orClauses.push({ matter: { titleNormalized: { contains: normText, mode: 'insensitive' } } });
    } else {
      orClauses.push({ court: { name: { contains: query, mode: 'insensitive' } } });
      orClauses.push({ circuit: { contains: query, mode: 'insensitive' } });
      orClauses.push({ registerType: { contains: query, mode: 'insensitive' } });
      orClauses.push({ matter: { title: { contains: query, mode: 'insensitive' } } });
    }

    procWhere.OR = orClauses;
  }

  // 4. Document metadata where clause (only when actor has READ_DOCUMENTS)
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const docWhere: Prisma.DocumentWhereInput = {
    currentVersion: {
      is: {
        uploadStatus: 'READY',
        scanStatus: { in: ['NOT_SCANNED_POLICY', 'CLEAN'] },
      },
    },
  };
  if (!includeArchived) {
    docWhere.archivedAt = null;
    docWhere.AND = [
      { OR: [{ matterId: null }, { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }] },
      { OR: [{ partyId: null }, { party: { archivedAt: null } }] },
      { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
      { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
    ];
  }
  if (query) {
    const qDigits = normalizeArabicDigits(query);
    const normQuery = normalizeArabicText(query);
    const variants = expandSearchVariants(query);
    const tagCandidates = Array.from(new Set([query, normQuery, ...variants].filter(Boolean)));

    const orClauses: Prisma.DocumentWhereInput[] = [];
    if (normQuery) {
      orClauses.push({ titleNormalized: { contains: normQuery, mode: 'insensitive' } });
      orClauses.push({ matter: { titleNormalized: { contains: normQuery, mode: 'insensitive' } } });
      orClauses.push({ party: { nameNormalized: { contains: normQuery, mode: 'insensitive' } } });
    } else {
      orClauses.push({ title: { contains: query, mode: 'insensitive' } });
      orClauses.push({ matter: { title: { contains: query, mode: 'insensitive' } } });
      orClauses.push({ party: { name: { contains: query, mode: 'insensitive' } } });
    }
    for (const codeTerm of Array.from(new Set([query, qDigits].filter(Boolean)))) {
      orClauses.push({ matter: { fileCode: { contains: codeTerm, mode: 'insensitive' } } });
    }
    if (tagCandidates.length > 0) {
      orClauses.push({ tags: { hasSome: tagCandidates } });
    }
    if (normQuery) {
      orClauses.push({ tagsNormalized: { has: normQuery } });
    }
    if (validateStrictCalendarDate(qDigits)) {
      const parsedDate = parseCalendarDateToUtc(qDigits);
      if (parsedDate) {
        orClauses.push({ documentDate: parsedDate });
      }
    }
    if (normQuery.length >= 3) {
      for (const [docType, label] of Object.entries(DOCUMENT_TYPE_LABELS_AR)) {
        const normLabel = normalizeArabicText(label);
        if (normLabel.includes(normQuery) || docType.toLowerCase() === query.toLowerCase()) {
          orClauses.push({ documentType: docType as DocumentType });
        }
      }
    }
    if (orClauses.length > 0) {
      docWhere.OR = orClauses;
    }
  }

  const executeUnifiedSearch = async (db: PrismaClient | Prisma.TransactionClient) => {
    const partyWhere = await buildPartyWhere(db);
    // Always compute accurate counts for all categories regardless of active tab
    const [partiesCount, mattersCount, proceedingsCount, documentsCount] = await Promise.all([
      db.party.count({ where: partyWhere }),
      db.matter.count({ where: matterWhere }),
      db.proceeding.count({ where: procWhere }),
      canReadDocuments ? db.document.count({ where: docWhere }) : Promise.resolve(0),
    ]);
    const totalAll = mattersCount + proceedingsCount + partiesCount + documentsCount;

    const counts = {
      all: totalAll,
      parties: partiesCount,
      matters: mattersCount,
      proceedings: proceedingsCount,
      documents: documentsCount,
    };

    let total: number;
    if (searchType === 'PARTY') total = partiesCount;
    else if (searchType === 'MATTER') total = mattersCount;
    else if (searchType === 'PROCEEDING') total = proceedingsCount;
    else if (searchType === 'DOCUMENT') total = documentsCount;
    else total = totalAll;

    const totalPages = Math.min(MAX_SEARCH_PAGE, Math.ceil(total / limit) || 1);
    const page = Math.min(params.page ?? 1, totalPages);
    const skip = (page - 1) * limit;

    let items: UnifiedSearchResultItem[] = [];

    if (searchType === 'PARTY') {
      if (skip < partiesCount) {
        const parties = await db.party.findMany({
          where: partyWhere,
          select: {
            id: true,
            name: true,
            kind: true,
            primaryPhone: true,
            archivedAt: true,
            updatedAt: true,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take: limit,
        });
        items = parties.map(mapPartyToUnifiedItem);
      }
    } else if (searchType === 'MATTER') {
      if (skip < mattersCount) {
        const matters = await db.matter.findMany({
          where: matterWhere,
          select: {
            id: true,
            fileCode: true,
            title: true,
            kind: true,
            status: true,
            archivedAt: true,
            updatedAt: true,
            parties: {
              where: { role: 'CLIENT', party: { archivedAt: null } },
              orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
              take: 1,
              select: { party: { select: { name: true } } },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take: limit,
        });
        items = matters.map(mapMatterToUnifiedItem);
      }
    } else if (searchType === 'PROCEEDING') {
      if (skip < proceedingsCount) {
        const proceedings = await db.proceeding.findMany({
          where: procWhere,
          select: {
            id: true,
            matterId: true,
            courtId: true,
            instance: true,
            registerType: true,
            circuit: true,
            numberText: true,
            yearLabel: true,
            status: true,
            archivedAt: true,
            updatedAt: true,
            court: { select: { name: true } },
            matter: { select: { title: true, fileCode: true, status: true, archivedAt: true } },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take: limit,
        });
        items = proceedings.map(mapProceedingToUnifiedItem);
      }
    } else if (searchType === 'DOCUMENT') {
      if (canReadDocuments && skip < documentsCount) {
        const documents = await db.document.findMany({
          where: docWhere,
          select: DOCUMENT_UNIFIED_SELECT,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take: limit,
        });
        items = documents.map(mapDocumentToUnifiedItem);
      }
    } else {
      // searchType === 'ALL'
      if (skip < totalAll) {
        const s1 = mattersCount;
        const s2 = proceedingsCount;
        const s3 = partiesCount;
        const s4 = documentsCount;

        let take1 = 0;
        let skip1 = 0;
        if (skip < s1) {
          skip1 = skip;
          take1 = Math.min(limit, s1 - skip1);
        }

        let take2 = 0;
        let skip2 = 0;
        const rem1 = limit - take1;
        if (rem1 > 0 && skip < s1 + s2) {
          skip2 = Math.max(0, skip - s1);
          take2 = Math.min(rem1, s2 - skip2);
        }

        let take3 = 0;
        let skip3 = 0;
        const rem2 = rem1 - take2;
        if (rem2 > 0 && skip < s1 + s2 + s3) {
          skip3 = Math.max(0, skip - (s1 + s2));
          take3 = Math.min(rem2, s3 - skip3);
        }

        let take4 = 0;
        let skip4 = 0;
        const rem3 = rem2 - take3;
        if (rem3 > 0 && skip < s1 + s2 + s3 + s4) {
          skip4 = Math.max(0, skip - (s1 + s2 + s3));
          take4 = Math.min(rem3, s4 - skip4);
        }

        const [matters, proceedings, parties, documents] = await Promise.all([
          take1 > 0
            ? db.matter.findMany({
                where: matterWhere,
                select: {
                  id: true,
                  fileCode: true,
                  title: true,
                  kind: true,
                  status: true,
                  archivedAt: true,
                  updatedAt: true,
                  parties: {
                    where: { role: 'CLIENT', party: { archivedAt: null } },
                    orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
                    take: 1,
                    select: { party: { select: { name: true } } },
                  },
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                skip: skip1,
                take: take1,
              })
            : [],
          take2 > 0
            ? db.proceeding.findMany({
                where: procWhere,
                select: {
                  id: true,
                  matterId: true,
                  courtId: true,
                  instance: true,
                  registerType: true,
                  circuit: true,
                  numberText: true,
                  yearLabel: true,
                  status: true,
                  archivedAt: true,
                  updatedAt: true,
                  court: { select: { name: true } },
                  matter: { select: { title: true, fileCode: true, status: true, archivedAt: true } },
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                skip: skip2,
                take: take2,
              })
            : [],
          take3 > 0
            ? db.party.findMany({
                where: partyWhere,
                select: {
                  id: true,
                  name: true,
                  kind: true,
                  primaryPhone: true,
                  archivedAt: true,
                  updatedAt: true,
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                skip: skip3,
                take: take3,
              })
            : [],
          canReadDocuments && take4 > 0
            ? db.document.findMany({
                where: docWhere,
                select: DOCUMENT_UNIFIED_SELECT,
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                skip: skip4,
                take: take4,
              })
            : [],
        ]);

        items = [
          ...matters.map(mapMatterToUnifiedItem),
          ...proceedings.map(mapProceedingToUnifiedItem),
          ...parties.map(mapPartyToUnifiedItem),
          ...documents.map(mapDocumentToUnifiedItem),
        ];
      }
    }

    return {
      query,
      type: searchType,
      includeArchived,
      page,
      limit,
      total,
      totalPages,
      items,
      counts,
    };
  };

  if (searchType === 'ALL') {
    return await prisma.$transaction(
      async (tx) => executeUnifiedSearch(tx),
      { isolationLevel: 'RepeatableRead' }
    );
  }

  return await executeUnifiedSearch(prisma);
}
