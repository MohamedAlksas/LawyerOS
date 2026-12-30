import { PrismaClient, Prisma } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { Actor } from '@/modules/identity/types';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import { assertWritesAllowed, assertWritesAllowedInTx } from '@/modules/operations/backup-gate';
import { normalizeArabicDigits, normalizeArabicText, normalizePhone } from '@/lib/normalization';
import { MAX_SEARCH_PAGE } from '@/lib/search-params';
import { assertLinkableDocument } from '@/modules/documents/document-service';
import {
  CrossMatterLinkForbiddenError,
  LINKABLE_DOCUMENT_SELECT,
  mapLinkableDocumentSummary,
  type LinkableDocumentRow,
} from '@/modules/documents/document-types';
import {
  encryptPartyIdentity,
  decryptPartyIdentity,
  getIdentityMaskSuffix,
} from '@/lib/crypto/party-identity';
import { recordAuditEvent } from '@/lib/audit';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  IdempotencyConcurrentConflictError,
  isIdempotencyUniqueConflict,
  resolveConcurrentIdempotency,
} from '@/lib/idempotency';
import {
  SavePartyInput,
  SavePartyResult,
  SearchPartiesParams,
  SearchPartiesResult,
  ClientProfileDTO,
  AddCommunicationNoteInput,
  CommunicationNoteSummaryDTO,
  SavePowerOfAttorneyInput,
  PoASummaryDTO,
  PartySummaryDTO,
  DuplicateWarningDTO,
} from './types';
import {
  savePartySchema,
  addCommunicationNoteSchema,
  savePowerOfAttorneySchema,
  searchPartiesSchema,
  partyIdSchema,
  revealPartyIdentitySchema,
  validateInput,
  ValidationError,
} from './validation';

export class ConcurrencyConflictError extends Error {
  constructor(message = 'تعذر حفظ التعديلات نظراً لتعديل السجل بواسطة مستخدم آخر. يرجى إعادة التحميل والمحاولة مجدداً.') {
    super(message);
    this.name = 'ConcurrencyConflictError';
  }
}

export class NotFoundError extends Error {
  constructor(message = 'السجل المطلوب غير موجود.') {
    super(message);
    this.name = 'NotFoundError';
  }
}

export interface ServiceExecutionOptions {
  prismaOverride?: PrismaClient;
  simulateAuditFailure?: boolean;
  tx?: Prisma.TransactionClient;
}

const PARTY_IDENTITY_INCLUDE = {
  identities: {
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  },
} satisfies Prisma.PartyInclude;

const POA_DOCUMENT_INCLUDE = {
  document: {
    select: LINKABLE_DOCUMENT_SELECT,
  },
} satisfies Prisma.PowerOfAttorneyInclude;

type PowerOfAttorneyRow = Prisma.PowerOfAttorneyGetPayload<object> & {
  document?: LinkableDocumentRow | null;
};

function mapPoaToDTO(poa: PowerOfAttorneyRow, canReadDocuments: boolean): PoASummaryDTO {
  return {
    id: poa.id,
    partyId: poa.partyId,
    documentId: canReadDocuments ? (poa.documentId ?? null) : null,
    linkedDocument: canReadDocuments ? mapLinkableDocumentSummary(poa.document) : null,
    poaNumberText: poa.poaNumberText,
    poaYearLabel: poa.poaYearLabel,
    notarizationOffice: poa.notarizationOffice,
    poaType: poa.poaType,
    issueDate: poa.issueDate
      ? poa.issueDate instanceof Date
        ? poa.issueDate.toISOString().slice(0, 10)
        : String(poa.issueDate).slice(0, 10)
      : null,
    humanReviewStatus: poa.humanReviewStatus,
    humanReviewedAt: poa.humanReviewedAt ? poa.humanReviewedAt.toISOString() : null,
    humanReviewedById: poa.humanReviewedById,
    notes: poa.notes,
    version: poa.version,
    createdAt: poa.createdAt.toISOString(),
    updatedAt: poa.updatedAt.toISOString(),
  };
}

function mapPartySummary(
  party: Prisma.PartyGetPayload<{ include: { identities: true } }>
): PartySummaryDTO {
  const primaryIdentity = party.identities[0];
  return {
    id: party.id,
    kind: party.kind,
    name: party.name,
    primaryPhone: party.primaryPhone,
    additionalPhones: party.additionalPhones,
    email: party.email,
    address: party.address,
    notes: party.notes,
    version: party.version,
    createdAt: party.createdAt.toISOString(),
    updatedAt: party.updatedAt.toISOString(),
    identityMask: primaryIdentity
      ? {
          identificationType: primaryIdentity.identificationType,
          lastFour: getIdentityMaskSuffix(primaryIdentity),
        }
      : null,
  };
}

/**
 * Searches for potential duplicate parties by normalized name and phone.
 * Advisory warning only — does not block party creation.
 */
export async function findDuplicateWarnings(
  prisma: PrismaClient | Prisma.TransactionClient,
  name: string,
  primaryPhone?: string | null,
  excludePartyId?: string,
  additionalPhones?: string[]
): Promise<DuplicateWarningDTO[]> {
  const normalizedName = normalizeArabicText(name);
  const inputPhones = Array.from(
    new Set(
      [primaryPhone, ...(additionalPhones ?? [])]
        .map((p) => normalizePhone(p))
        .filter((p): p is string => Boolean(p))
    )
  );

  const orConditions: Prisma.PartyWhereInput[] = [];

  if (normalizedName) {
    orConditions.push({ nameNormalized: normalizedName });
  }

  for (const phone of inputPhones) {
    orConditions.push({ primaryPhoneNormalized: phone });
    orConditions.push({ additionalPhonesNormalized: { has: phone } });
  }

  if (orConditions.length === 0) {
    return [];
  }

  const matches = await prisma.party.findMany({
    where: {
      archivedAt: null,
      ...(excludePartyId ? { id: { not: excludePartyId } } : {}),
      OR: orConditions,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: 10,
  });

  const phoneSet = new Set(inputPhones);
  return matches.map((match) => {
    const nameMatches = match.nameNormalized === normalizedName;
    const phoneMatches = Boolean(
      phoneSet.size > 0 &&
        ((match.primaryPhoneNormalized && phoneSet.has(match.primaryPhoneNormalized)) ||
          match.additionalPhonesNormalized.some((ap) => phoneSet.has(ap)))
    );

    let matchType: 'NAME' | 'PHONE' | 'BOTH' = 'NAME';
    if (nameMatches && phoneMatches) {
      matchType = 'BOTH';
    } else if (phoneMatches) {
      matchType = 'PHONE';
    }

    return {
      id: match.id,
      name: match.name,
      primaryPhone: match.primaryPhone,
      matchType,
    };
  });
}

async function buildReplaySavePartyResult(
  txOrPrisma: PrismaClient | Prisma.TransactionClient,
  claim: { resultId: string | null; resultPayload: unknown }
): Promise<SavePartyResult> {
  const payload = (claim.resultPayload as Record<string, unknown>) || {};
  const partyId = claim.resultId || (payload.partyId as string);
  if (!partyId) {
    throw new NotFoundError('الطرف المطلوب غير موجود.');
  }
  const party = await txOrPrisma.party.findUnique({
    where: { id: partyId },
    include: PARTY_IDENTITY_INCLUDE,
  });
  if (!party) {
    throw new NotFoundError('الطرف المطلوب غير موجود.');
  }

  const operationVersion =
    typeof payload.operationVersion === 'number'
      ? payload.operationVersion
      : typeof payload.version === 'number'
      ? payload.version
      : party.version;

  const partySummary = mapPartySummary(party);

  return {
    success: true,
    party: partySummary,
    duplicateWarnings: [],
    isReplay: true,
    operationVersion,
    currentVersion: party.version,
  };
}

async function buildReplayCommunicationNoteResult(
  txOrPrisma: PrismaClient | Prisma.TransactionClient,
  claim: { resultId: string | null; resultPayload: unknown }
): Promise<CommunicationNoteSummaryDTO> {
  const payload = (claim.resultPayload as Record<string, unknown>) || {};
  const noteId = claim.resultId || (payload.noteId as string);
  if (!noteId) {
    throw new NotFoundError('الملاحظة المطلوبة غير موجودة.');
  }
  const note = await txOrPrisma.communicationNote.findUnique({
    where: { id: noteId },
  });
  if (!note) {
    throw new NotFoundError('الملاحظة المطلوبة غير موجودة.');
  }
  return {
    id: note.id,
    partyId: note.partyId,
    matterId: note.matterId,
    communicationAt: note.communicationAt.toISOString(),
    channel: note.channel,
    summary: note.summary,
    followUpRequired: note.followUpRequired,
    followUpDate: note.followUpDate
      ? note.followUpDate instanceof Date
        ? note.followUpDate.toISOString().slice(0, 10)
        : String(note.followUpDate).slice(0, 10)
      : null,
    createdAt: note.createdAt.toISOString(),
    createdById: note.createdById,
    isReplay: true,
  };
}

async function buildReplayPowerOfAttorneyResult(
  txOrPrisma: PrismaClient | Prisma.TransactionClient,
  claim: { resultId: string | null; resultPayload: unknown },
  canReadDocuments: boolean
): Promise<PoASummaryDTO> {
  const payload = (claim.resultPayload as Record<string, unknown>) || {};
  const poaId = claim.resultId || (payload.poaId as string);
  if (!poaId) {
    throw new NotFoundError('التوكيل المطلوب غير موجود.');
  }
  const poa = await txOrPrisma.powerOfAttorney.findUnique({
    where: { id: poaId },
    ...(canReadDocuments ? { include: POA_DOCUMENT_INCLUDE } : {}),
  });
  if (!poa) {
    throw new NotFoundError('التوكيل المطلوب غير موجود.');
  }

  const operationVersion =
    typeof payload.operationVersion === 'number'
      ? payload.operationVersion
      : typeof payload.version === 'number'
      ? payload.version
      : poa.version;

  return {
    ...mapPoaToDTO(poa, canReadDocuments),
    isReplay: true,
    operationVersion,
    currentVersion: poa.version,
  };
}

/**
 * Saves a party record (Create or Update) within an atomic transaction.
 * Enforces server authorization, optimistic version checks, AES-256-GCM context-bound identity
 * encryption, immutable audit logging, and scoped idempotency.
 */
export async function saveParty(
  actor: Actor,
  rawInput: SavePartyInput,
  options: ServiceExecutionOptions = {}
): Promise<SavePartyResult> {
  assertAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);
  const input = validateInput(savePartySchema, rawInput);
  const prisma = options.prismaOverride ?? getPrismaClient();

  const nameNormalized = normalizeArabicText(input.name);
  if (!nameNormalized) {
    throw new ValidationError('اسم الطرف غير صالح ولا يمكن أن يحتوي فقط على علامات تشكيل أو تطويل.', {
      name: 'اسم الطرف غير صالح',
    });
  }

  const payloadForIdempotency = input;

  const executeSaveParty = async (tx: Prisma.TransactionClient): Promise<SavePartyResult> => {
        await assertWritesAllowedInTx(tx);
        // 1. Claim or verify idempotency token
        const claim = await claimIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'saveParty',
          key: input.idempotencyKey,
          payload: payloadForIdempotency,
          privateHashSecret: getEnv().PARTY_IDEMPOTENCY_SECRET ?? getEnv().BETTER_AUTH_SECRET,
        });

        if (claim.isReplay) {
          return await buildReplaySavePartyResult(tx, claim);
        }

        const duplicateWarnings = await findDuplicateWarnings(
          tx,
          input.name,
          input.primaryPhone,
          input.id,
          input.additionalPhones
        );

        const primaryPhoneNormalized = normalizePhone(input.primaryPhone) || null;
        const additionalPhonesNormalized =
          input.additionalPhones !== undefined
            ? Array.from(
                new Set(
                  input.additionalPhones
                    .map((p) => normalizePhone(p))
                    .filter((p) => p.length > 0)
                )
              )
            : undefined;

    let targetPartyId: string;
    let resultingParty: Prisma.PartyGetPayload<{ include: { identities: true } }>;

    if (input.id) {
      // UPDATE PATH
      const existing = await tx.party.findUnique({
        where: { id: input.id, archivedAt: null },
        include: PARTY_IDENTITY_INCLUDE,
      });

      if (!existing) {
        throw new NotFoundError('الطرف المطلوب تعديله غير موجود.');
      }

      if (existing.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError();
      }

      targetPartyId = input.id;

      // Atomic optimistic concurrency control: condition on expectedVersion in the database UPDATE
      const updateResult = await tx.party.updateMany({
        where: {
          id: input.id,
          version: input.expectedVersion,
          archivedAt: null,
        },
        data: {
          kind: input.kind,
          name: input.name,
          nameNormalized,
          primaryPhone: input.primaryPhone,
          primaryPhoneNormalized: input.primaryPhone === undefined ? undefined : primaryPhoneNormalized,
          additionalPhones: input.additionalPhones,
          ...(additionalPhonesNormalized !== undefined ? { additionalPhonesNormalized } : {}),
          email: input.email,
          address: input.address,
          notes: input.notes,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });

      if (updateResult.count === 0) {
        const current = await tx.party.findUnique({
          where: { id: input.id, archivedAt: null },
        });
        if (!current) {
          throw new NotFoundError('الطرف المطلوب تعديله غير موجود.');
        }
        throw new ConcurrencyConflictError();
      }

      // Handle optional identity update
      if (input.identity) {
        const encrypted = encryptPartyIdentity({
          plaintext: input.identity.number,
          partyId: targetPartyId,
          identificationType: input.identity.identificationType,
        });

        if (existing.identities.length > 0) {
          await tx.partyIdentity.update({
            where: { id: existing.identities[0].id },
            data: {
              identificationType: input.identity.identificationType,
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              authTag: encrypted.authTag,
              keyId: encrypted.keyId,
              encryptionVersion: encrypted.encryptionVersion,
              lastFour: encrypted.lastFour,
            },
          });
        } else {
          await tx.partyIdentity.create({
            data: {
              partyId: targetPartyId,
              identificationType: input.identity.identificationType,
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              authTag: encrypted.authTag,
              keyId: encrypted.keyId,
              encryptionVersion: encrypted.encryptionVersion,
              lastFour: encrypted.lastFour,
              createdById: actor.id,
            },
          });
        }
      } else if (input.identity === null && existing.identities.length > 0) {
        await tx.partyIdentity.deleteMany({
          where: { partyId: targetPartyId },
        });
      }

      resultingParty = (await tx.party.findUniqueOrThrow({
        where: { id: targetPartyId },
        include: PARTY_IDENTITY_INCLUDE,
      })) as Prisma.PartyGetPayload<{ include: { identities: true } }>;

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'UPDATE_PARTY',
          entityType: 'Party',
          entityId: targetPartyId,
          changedFields: {
            kind: input.kind,
            name: input.name,
            primaryPhone: input.primaryPhone,
            ...(input.additionalPhones !== undefined
              ? { additionalPhones: resultingParty.additionalPhones }
              : {}),
            email: input.email,
            ...(input.address !== undefined ? { address: resultingParty.address } : {}),
            ...(input.notes !== undefined ? { hasNotes: Boolean(resultingParty.notes) } : {}),
            version: resultingParty.version,
            ...(input.identity
              ? {
                  identity: {
                    identificationType: input.identity.identificationType,
                  },
                }
              : input.identity === null && existing.identities.length > 0
              ? {
                  identity: {
                    deleted: true,
                    identificationType: existing.identities[0].identificationType,
                  },
                }
              : {}),
          },
        },
        { simulateFailure: options.simulateAuditFailure }
      );
    } else {
      // CREATE PATH
      const created = await tx.party.create({
        data: {
          kind: input.kind,
          name: input.name,
          nameNormalized,
          primaryPhone: input.primaryPhone,
          primaryPhoneNormalized,
          additionalPhones: input.additionalPhones ?? [],
          additionalPhonesNormalized: additionalPhonesNormalized ?? [],
          email: input.email,
          address: input.address,
          notes: input.notes,
          version: 1,
          createdById: actor.id,
          updatedById: actor.id,
        },
      });

      targetPartyId = created.id;

      if (input.identity) {
        const encrypted = encryptPartyIdentity({
          plaintext: input.identity.number,
          partyId: targetPartyId,
          identificationType: input.identity.identificationType,
        });

        await tx.partyIdentity.create({
          data: {
            partyId: targetPartyId,
            identificationType: input.identity.identificationType,
            ciphertext: encrypted.ciphertext,
            iv: encrypted.iv,
            authTag: encrypted.authTag,
            keyId: encrypted.keyId,
            encryptionVersion: encrypted.encryptionVersion,
            lastFour: encrypted.lastFour,
            createdById: actor.id,
          },
        });
      }

      resultingParty = (await tx.party.findUniqueOrThrow({
        where: { id: targetPartyId },
        include: PARTY_IDENTITY_INCLUDE,
      })) as Prisma.PartyGetPayload<{ include: { identities: true } }>;

      await recordAuditEvent(
        tx,
        {
          userId: actor.id,
          action: 'CREATE_PARTY',
          entityType: 'Party',
          entityId: targetPartyId,
          changedFields: {
            kind: input.kind,
            name: input.name,
            primaryPhone: input.primaryPhone,
            additionalPhones: resultingParty.additionalPhones,
            email: input.email,
            address: resultingParty.address,
            ...(resultingParty.notes ? { hasNotes: true } : {}),
            version: 1,
            ...(input.identity
              ? {
                  identity: {
                    identificationType: input.identity.identificationType,
                  },
                }
              : {}),
          },
        },
        { simulateFailure: options.simulateAuditFailure }
      );
    }

    const partySummary = mapPartySummary(resultingParty);

    // Complete idempotency with minimal identifiers and safe metadata (STD-01, R2-04)
    await completeIdempotencyKey(tx, {
      actorId: actor.id,
      commandType: 'saveParty',
      key: input.idempotencyKey,
      resultType: 'Party',
      resultId: targetPartyId,
      resultPayload: {
        command: 'saveParty',
        partyId: targetPartyId,
        operationVersion: resultingParty.version,
      },
    });

    return {
      success: true,
      party: partySummary,
      duplicateWarnings,
    };
  };

  if (options.tx) {
    return await executeSaveParty(options.tx);
  }

  let attempts = 0;
  while (attempts < 3) {
    attempts++;
    try {
      return await prisma.$transaction(executeSaveParty);
    } catch (error) {
      if (isIdempotencyUniqueConflict(error)) {
        const concurrent = await resolveConcurrentIdempotency(prisma, {
          actorId: actor.id,
          commandType: 'saveParty',
          key: input.idempotencyKey,
          payload: payloadForIdempotency,
          privateHashSecret: getEnv().PARTY_IDEMPOTENCY_SECRET ?? getEnv().BETTER_AUTH_SECRET,
        });
        if (!concurrent) {
          // Winner transaction aborted/rolled back, retry cleanly
          continue;
        }
        return await buildReplaySavePartyResult(prisma, concurrent);
      }
      throw error;
    }
  }

  throw new IdempotencyConcurrentConflictError();
}

/**
 * Searches active parties by normalized query across name and phone.
 * Strictly avoids searching or indexing national identity numbers.
 */
export async function searchParties(
  actor: Actor,
  rawParams: SearchPartiesParams = {},
  options: ServiceExecutionOptions = {}
): Promise<SearchPartiesResult> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  const params = validateInput(searchPartiesSchema, rawParams);
  const prisma = options.prismaOverride ?? getPrismaClient();

  const rawPage = params.page ?? 1;
  const requestedPage = Number.isFinite(rawPage) ? Math.min(MAX_SEARCH_PAGE, Math.max(1, Math.trunc(rawPage))) : 1;
  const rawLimit = params.limit ?? 20;
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 20;

  const where: Prisma.PartyWhereInput = {};
  if (!params.includeArchived) {
    where.archivedAt = null;
  }

  if (params.kind) {
    where.kind = params.kind;
  }

  const matterArchiveFilter: Prisma.MatterWhereInput = params.includeArchived
    ? {}
    : { archivedAt: null };
  const proceedingArchiveFilter: Prisma.ProceedingWhereInput = params.includeArchived
    ? {}
    : { archivedAt: null };

  const roleFilter: Prisma.MatterPartyWhereInput = params.role ? { role: params.role } : {};

  if (params.role) {
    where.matterParties = {
      some: {
        ...roleFilter,
        ...(!params.includeArchived ? { matter: { archivedAt: null } } : {}),
      },
    };
  }

  const rawQuery = params.query?.trim();
  if (rawQuery) {
    const textNorm = normalizeArabicText(rawQuery);
    const phoneNorm = normalizePhone(rawQuery);
    const digitQuery = normalizeArabicDigits(rawQuery).trim();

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
          WHERE p.trashed_at IS NULL AND EXISTS (
            SELECT 1
            FROM unnest(p."additionalPhonesNormalized") AS ap
            WHERE ap LIKE ${escapedPhoneLike} ESCAPE '!'
          )
          ${!params.includeArchived ? Prisma.sql`AND p."archivedAt" IS NULL` : Prisma.empty}
          ${params.kind ? Prisma.sql`AND p."kind" = ${params.kind}::"PartyKind"` : Prisma.empty}
          ORDER BY p."id" ASC
          LIMIT 5000
        `;
        if (additionalMatches.length > 0) {
          orClauses.push({ id: { in: additionalMatches.map((m) => m.id) } });
        }
      }
    }

    if (digitQuery) {
      orClauses.push({
        matterParties: {
          some: {
            ...roleFilter,
            matter: {
              ...matterArchiveFilter,
              fileCode: { contains: digitQuery, mode: 'insensitive' },
            },
          },
        },
      });

      const proceedingOrClauses: Prisma.ProceedingWhereInput[] = [
        { numberText: { contains: digitQuery, mode: 'insensitive' } },
        { numberNormalized: { contains: digitQuery, mode: 'insensitive' } },
      ];
      if (rawQuery !== digitQuery) {
        proceedingOrClauses.push({ numberText: { contains: rawQuery, mode: 'insensitive' } });
      }
      const slashIndex = digitQuery.indexOf('/');
      if (slashIndex > 0 && slashIndex < digitQuery.length - 1) {
        const numPart = digitQuery.slice(0, slashIndex).trim();
        const yearPart = digitQuery.slice(slashIndex + 1).trim();
        if (numPart && yearPart && !yearPart.includes('/')) {
          proceedingOrClauses.push({
            AND: [
              {
                OR: [
                  { numberText: { contains: numPart, mode: 'insensitive' } },
                  { numberNormalized: { contains: numPart, mode: 'insensitive' } },
                ],
              },
              {
                OR: [
                  { yearLabel: { contains: yearPart, mode: 'insensitive' } },
                  { yearNormalized: { contains: yearPart, mode: 'insensitive' } },
                ],
              },
            ],
          });
        }
      }

      orClauses.push({
        matterParties: {
          some: {
            ...roleFilter,
            matter: {
              ...matterArchiveFilter,
              proceedings: {
                some: {
                  ...proceedingArchiveFilter,
                  OR: proceedingOrClauses,
                },
              },
            },
          },
        },
      });
    }

    if (orClauses.length > 0) {
      where.OR = orClauses;
    } else {
      return {
        parties: [],
        totalCount: 0,
        page: 1,
        totalPages: 1,
      };
    }
  }

  const totalCount = await prisma.party.count({ where });
  const totalPages = Math.max(1, Math.min(MAX_SEARCH_PAGE, Math.ceil(totalCount / limit)));
  const page = Math.min(requestedPage, totalPages);
  const skip = (page - 1) * limit;

  const records = await prisma.party.findMany({
    where,
    skip,
    take: limit,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: {
      id: true,
      kind: true,
      name: true,
      primaryPhone: true,
      createdAt: true,
      identities: {
        take: 1,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { identificationType: true, ciphertext: true, lastFour: true },
      },
      matterParties: {
        where: !params.includeArchived ? { matter: { archivedAt: null } } : undefined,
        select: { role: true },
      },
    },
  });

  return {
    parties: records.map(
      ({ id, kind, name, primaryPhone, createdAt, identities: [identity], matterParties }) => ({
        id,
        kind,
        name,
        primaryPhone,
        createdAt: createdAt.toISOString(),
        identityMask: identity
          ? {
              identificationType: identity.identificationType,
              lastFour: getIdentityMaskSuffix(identity),
            }
          : null,
        matterRoles: Array.from(new Set(matterParties.map((mp) => mp.role))).sort(),
      })
    ),
    totalCount,
    page,
    totalPages,
  };
}

/**
 * Retrieves the full client profile including masked identity, communication notes timeline,
 * and powers of attorney list.
 */
export async function getClientProfile(
  actor: Actor,
  partyId: string,
  options: ServiceExecutionOptions = {}
): Promise<ClientProfileDTO> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  const validatedPartyId = validateInput(partyIdSchema, partyId);
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const prisma = options.prismaOverride ?? getPrismaClient();

  const party = await prisma.party.findUnique({
    where: { id: validatedPartyId },
    include: {
      ...PARTY_IDENTITY_INCLUDE,
      communicationNotes: {
        orderBy: [{ communicationAt: 'desc' }, { id: 'asc' }],
        take: 200,
      },
      powersOfAttorney: {
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: 200,
        ...(canReadDocuments ? { include: POA_DOCUMENT_INCLUDE } : {}),
      },
    },
  });

  if (!party) {
    throw new NotFoundError('الطرف المطلوب غير موجود.');
  }

  const primaryIdentity = party.identities[0];

  return {
    id: party.id,
    kind: party.kind,
    name: party.name,
    primaryPhone: party.primaryPhone,
    additionalPhones: party.additionalPhones,
    email: party.email,
    address: party.address,
    notes: party.notes,
    version: party.version,
    createdAt: party.createdAt.toISOString(),
    updatedAt: party.updatedAt.toISOString(),
    archivedAt: party.archivedAt ? party.archivedAt.toISOString() : null,
    identityMask: primaryIdentity
      ? {
          identificationType: primaryIdentity.identificationType,
          lastFour: getIdentityMaskSuffix(primaryIdentity),
        }
      : null,
    communicationNotes: party.communicationNotes.map((note) => ({
      id: note.id,
      partyId: note.partyId,
      matterId: note.matterId,
      communicationAt: note.communicationAt.toISOString(),
      channel: note.channel,
      summary: note.summary,
      followUpRequired: note.followUpRequired,
      followUpDate: note.followUpDate ? note.followUpDate.toISOString().slice(0, 10) : null,
      createdAt: note.createdAt.toISOString(),
      createdById: note.createdById,
    })),
    powersOfAttorney: party.powersOfAttorney.map((poa) => mapPoaToDTO(poa, canReadDocuments)),
  };
}

/**
 * Records a new communication note for a party.
 */
export async function addCommunicationNote(
  actor: Actor,
  rawInput: AddCommunicationNoteInput,
  options: ServiceExecutionOptions = {}
): Promise<CommunicationNoteSummaryDTO> {
  assertAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);
  const input = validateInput(addCommunicationNoteSchema, rawInput);
  const prisma = options.prismaOverride ?? getPrismaClient();

  const executeAddCommunicationNote = async (
    tx: Prisma.TransactionClient
  ): Promise<CommunicationNoteSummaryDTO> => {
        await assertWritesAllowedInTx(tx);
        const claim = await claimIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'addCommunicationNote',
          key: input.idempotencyKey,
          payload: input,
        });

        if (claim.isReplay) {
          return await buildReplayCommunicationNoteResult(tx, claim);
        }

        const [party] = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
          SELECT "id", "archivedAt"
          FROM "party"
          WHERE "trashed_at" IS NULL AND "id" = ${input.partyId}
          FOR NO KEY UPDATE
        `;

        if (!party || party.archivedAt !== null) {
          throw new NotFoundError('الطرف المحدد لتسجيل الملاحظة غير موجود.');
        }

        const followUpRequired = input.followUpRequired ?? false;
        const note = await tx.communicationNote.create({
          data: {
            partyId: input.partyId,
            communicationAt: new Date(input.communicationAt),
            channel: input.channel,
            summary: input.summary,
            followUpRequired,
            followUpDate: followUpRequired && input.followUpDate ? new Date(input.followUpDate) : null,
            createdById: actor.id,
          },
        });

        const result: CommunicationNoteSummaryDTO = {
          id: note.id,
          partyId: note.partyId,
          matterId: note.matterId,
          communicationAt: note.communicationAt.toISOString(),
          channel: note.channel,
          summary: note.summary,
          followUpRequired: note.followUpRequired,
          followUpDate: note.followUpDate ? note.followUpDate.toISOString().slice(0, 10) : null,
          createdAt: note.createdAt.toISOString(),
          createdById: note.createdById,
        };

        await recordAuditEvent(
          tx,
          {
            userId: actor.id,
            action: 'RECORD_COMMUNICATION',
            entityType: 'CommunicationNote',
            entityId: note.id,
            changedFields: {
              partyId: note.partyId,
              matterId: note.matterId,
              channel: note.channel,
              communicationAt: note.communicationAt.toISOString(),
              summaryLength: note.summary.length,
              followUpRequired: note.followUpRequired,
              followUpDate: result.followUpDate,
            },
          },
          { simulateFailure: options.simulateAuditFailure }
        );

        await completeIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'addCommunicationNote',
          key: input.idempotencyKey,
          resultType: 'CommunicationNote',
          resultId: note.id,
          resultPayload: {
            command: 'addCommunicationNote',
            noteId: note.id,
            partyId: input.partyId,
          },
        });

        return result;
  };

  if (options.tx) {
    return await executeAddCommunicationNote(options.tx);
  }

  let attempts = 0;
  while (attempts < 3) {
    attempts++;
    try {
      return await prisma.$transaction(executeAddCommunicationNote);
    } catch (error) {
      if (isIdempotencyUniqueConflict(error)) {
        const concurrent = await resolveConcurrentIdempotency(prisma, {
          actorId: actor.id,
          commandType: 'addCommunicationNote',
          key: input.idempotencyKey,
          payload: input,
        });
        if (!concurrent) {
          continue;
        }
        return await buildReplayCommunicationNoteResult(prisma, concurrent);
      }
      throw error;
    }
  }

  throw new IdempotencyConcurrentConflictError();
}

/**
 * Saves a power of attorney record (Create or Update).
 * Preserves leading zeros in poaNumberText and manages optimistic version concurrency.
 */
export async function savePowerOfAttorney(
  actor: Actor,
  rawInput: SavePowerOfAttorneyInput,
  options: ServiceExecutionOptions = {}
): Promise<PoASummaryDTO> {
  assertAuthorized(actor, 'WRITE_CLIENT_DATA');
  await assertWritesAllowed(options.prismaOverride);
  const input = validateInput(savePowerOfAttorneySchema, rawInput);
  if (input.documentId) {
    assertAuthorized(actor, 'READ_DOCUMENTS');
  }
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const prisma = options.prismaOverride ?? getPrismaClient();

  const payloadForIdempotency = input;

  const executeSavePowerOfAttorney = async (
    tx: Prisma.TransactionClient
  ): Promise<PoASummaryDTO> => {
        await assertWritesAllowedInTx(tx);
        const claim = await claimIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'savePowerOfAttorney',
          key: input.idempotencyKey,
          payload: payloadForIdempotency,
          digestVersion: 'poa-v2',
          legacyPayload: input.id && input.humanReviewStatus === undefined
            ? { ...input, humanReviewStatus: 'UNREVIEWED' }
            : undefined,
        });

        if (claim.isReplay) {
          return await buildReplayPowerOfAttorneyResult(tx, claim, canReadDocuments);
        }

        let lockPartyForUpdate = false;

        if (input.documentId) {
          const doc = await tx.document.findUnique({
            where: { id: input.documentId },
            select: {
              partyId: true,
              matterId: true,
              proceedingId: true,
              hearing: { select: { proceedingId: true } },
            },
          });
          if (doc) {
            if (doc.partyId !== input.partyId) {
              if (doc.matterId === null) {
                throw new CrossMatterLinkForbiddenError(
                  'لا يمكن ربط مستند يخص طرفاً آخر بهذا التوكيل.'
                );
              }
              const clientLink = await tx.matterParty.findFirst({
                where: {
                  matterId: doc.matterId,
                  partyId: input.partyId,
                  role: 'CLIENT',
                },
                select: { id: true },
              });
              if (!clientLink) {
                throw new CrossMatterLinkForbiddenError(
                  'لا يمكن ربط هذا المستند بالتوكيل لأنه لا يتبع الموكل أو ملف قضية يمثله الموكل.'
                );
              }
            }
            if (doc.matterId) {
              await tx.$queryRaw`
                SELECT "id"
                FROM "matter"
                WHERE "trashed_at" IS NULL AND "id" = ${doc.matterId}
                FOR UPDATE
              `;
            } else if (doc.partyId === input.partyId) {
              lockPartyForUpdate = true;
            }
            const effectiveProceedingId = doc.proceedingId ?? doc.hearing?.proceedingId;
            if (effectiveProceedingId) {
              await tx.$queryRaw`
                SELECT "id"
                FROM "proceeding"
                WHERE "trashed_at" IS NULL AND "id" = ${effectiveProceedingId}
                FOR UPDATE
              `;
            }
          }
        }

        const [party] = lockPartyForUpdate
          ? await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
              SELECT "id", "archivedAt"
              FROM "party"
              WHERE "trashed_at" IS NULL AND "id" = ${input.partyId}
              FOR UPDATE
            `
          : await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
              SELECT "id", "archivedAt"
              FROM "party"
              WHERE "trashed_at" IS NULL AND "id" = ${input.partyId}
              FOR NO KEY UPDATE
            `;

        if (!party || party.archivedAt !== null) {
          throw new NotFoundError('الطرف المحدد لإصدار التوكيل غير موجود.');
        }

        let poaRecord;

        if (input.id) {
          const existing = await tx.powerOfAttorney.findUnique({
            where: { id: input.id, partyId: input.partyId },
          });

          if (!existing) {
            throw new NotFoundError('التوكيل المطلوب تعديله غير موجود.');
          }

          if (existing.version !== input.expectedVersion) {
            throw new ConcurrencyConflictError('تعذر تعديل التوكيل نظراً لتعديله بواسطة مستخدم آخر.');
          }

          if (
            existing.documentId !== null &&
            input.documentId !== undefined &&
            input.documentId !== existing.documentId
          ) {
            assertAuthorized(actor, 'READ_DOCUMENTS');
          }

          if (input.documentId) {
            await assertLinkableDocument(
              tx,
              input.documentId,
              {
                kind: 'PARTY_POA',
                partyId: input.partyId,
              },
              { allowExistingArchived: input.documentId === existing.documentId }
            );
          }

          const isStatusChanged =
            input.humanReviewStatus && input.humanReviewStatus !== existing.humanReviewStatus;

          const updateResult = await tx.powerOfAttorney.updateMany({
            where: {
              id: input.id,
              partyId: input.partyId,
              version: input.expectedVersion,
            },
            data: {
              poaNumberText: input.poaNumberText,
              poaYearLabel: input.poaYearLabel,
              notarizationOffice: input.notarizationOffice,
              poaType: input.poaType,
              ...(input.issueDate !== undefined
                ? { issueDate: input.issueDate ? new Date(input.issueDate) : null }
                : {}),
              ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
              humanReviewStatus: input.humanReviewStatus ?? existing.humanReviewStatus,
              humanReviewedAt: isStatusChanged
                ? input.humanReviewStatus === 'UNREVIEWED' ? null : new Date()
                : existing.humanReviewedAt,
              humanReviewedById: isStatusChanged
                ? input.humanReviewStatus === 'UNREVIEWED' ? null : actor.id
                : existing.humanReviewedById,
              notes: input.notes,
              version: { increment: 1 },
              updatedById: actor.id,
            },
          });

          if (updateResult.count === 0) {
            const current = await tx.powerOfAttorney.findUnique({
              where: { id: input.id, partyId: input.partyId },
            });
            if (!current) {
              throw new NotFoundError('التوكيل المطلوب تعديله غير موجود.');
            }
            throw new ConcurrencyConflictError('تعذر تعديل التوكيل نظراً لتعديله بواسطة مستخدم آخر.');
          }

          poaRecord = await tx.powerOfAttorney.findUniqueOrThrow({
            where: { id: input.id },
            ...(canReadDocuments ? { include: POA_DOCUMENT_INCLUDE } : {}),
          });

          await recordAuditEvent(
            tx,
            {
              userId: actor.id,
              action: 'UPDATE_POA',
              entityType: 'PowerOfAttorney',
              entityId: poaRecord.id,
              changedFields: {
                partyId: poaRecord.partyId,
                poaNumberText: poaRecord.poaNumberText,
                poaYearLabel: poaRecord.poaYearLabel,
                notarizationOffice: poaRecord.notarizationOffice,
                poaType: poaRecord.poaType,
                issueDate: poaRecord.issueDate ? poaRecord.issueDate.toISOString().slice(0, 10) : null,
                documentId: poaRecord.documentId,
                humanReviewStatus: poaRecord.humanReviewStatus,
                hasNotes: Boolean(poaRecord.notes),
                version: poaRecord.version,
              },
            },
            { simulateFailure: options.simulateAuditFailure }
          );
        } else {
          if (input.documentId) {
            await assertLinkableDocument(tx, input.documentId, {
              kind: 'PARTY_POA',
              partyId: input.partyId,
            });
          }

          const isReviewed = input.humanReviewStatus && input.humanReviewStatus !== 'UNREVIEWED';

          poaRecord = await tx.powerOfAttorney.create({
            data: {
              partyId: input.partyId,
              documentId: input.documentId ?? null,
              poaNumberText: input.poaNumberText,
              poaYearLabel: input.poaYearLabel,
              notarizationOffice: input.notarizationOffice,
              poaType: input.poaType,
              issueDate: input.issueDate ? new Date(input.issueDate) : null,
              humanReviewStatus: input.humanReviewStatus ?? 'UNREVIEWED',
              humanReviewedAt: isReviewed ? new Date() : null,
              humanReviewedById: isReviewed ? actor.id : null,
              notes: input.notes,
              version: 1,
              createdById: actor.id,
              updatedById: actor.id,
            },
            ...(canReadDocuments ? { include: POA_DOCUMENT_INCLUDE } : {}),
          });

          await recordAuditEvent(
            tx,
            {
              userId: actor.id,
              action: 'RECORD_POA',
              entityType: 'PowerOfAttorney',
              entityId: poaRecord.id,
              changedFields: {
                partyId: poaRecord.partyId,
                poaNumberText: poaRecord.poaNumberText,
                poaYearLabel: poaRecord.poaYearLabel,
                notarizationOffice: poaRecord.notarizationOffice,
                poaType: poaRecord.poaType,
                issueDate: poaRecord.issueDate ? poaRecord.issueDate.toISOString().slice(0, 10) : null,
                documentId: poaRecord.documentId,
                humanReviewStatus: poaRecord.humanReviewStatus,
                ...(poaRecord.notes ? { hasNotes: true } : {}),
                version: 1,
              },
            },
            { simulateFailure: options.simulateAuditFailure }
          );
        }

        const result: PoASummaryDTO = mapPoaToDTO(poaRecord, canReadDocuments);

        await completeIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'savePowerOfAttorney',
          key: input.idempotencyKey,
          resultType: 'PowerOfAttorney',
          resultId: poaRecord.id,
          resultPayload: {
            command: 'savePowerOfAttorney',
            poaId: poaRecord.id,
            partyId: input.partyId,
            operationVersion: poaRecord.version,
          },
        });

        return result;
  };

  if (options.tx) {
    return await executeSavePowerOfAttorney(options.tx);
  }

  let attempts = 0;
  while (attempts < 3) {
    attempts++;
    try {
      return await prisma.$transaction(executeSavePowerOfAttorney);
    } catch (error) {
      if (isIdempotencyUniqueConflict(error)) {
        const concurrent = await resolveConcurrentIdempotency(prisma, {
          actorId: actor.id,
          commandType: 'savePowerOfAttorney',
          key: input.idempotencyKey,
          payload: payloadForIdempotency,
          digestVersion: 'poa-v2',
          legacyPayload: input.id && input.humanReviewStatus === undefined
            ? { ...input, humanReviewStatus: 'UNREVIEWED' }
            : undefined,
        });
        if (!concurrent) {
          continue;
        }
        return await buildReplayPowerOfAttorneyResult(prisma, concurrent, canReadDocuments);
      }
      throw error;
    }
  }

  throw new IdempotencyConcurrentConflictError();
}

/**
 * Authoritative, audited revelation of party identity number.
 * Decrypts identity number via context-bound AES-256-GCM.
 * Emits an immutable audit event recording the viewing actor and reason.
 */
const ALLOWED_IDENTITY_REVEAL_REASONS = new Set([
  'عرض رسمي للتحقق أمام المحكمة',
  'استعراض رقم الهوية لأغراض التحقق القانوني بالمكتب',
]);

export async function revealPartyIdentity(
  actor: Actor,
  partyId: string,
  reason?: string,
  options: ServiceExecutionOptions = {}
): Promise<{ identificationType: string; number: string }> {
  assertAuthorized(actor, 'WRITE_CLIENT_DATA'); // Requires full OWNER permission
  const validated = validateInput(revealPartyIdentitySchema, { partyId, reason });
  const prisma = options.prismaOverride ?? getPrismaClient();

  const party = await prisma.party.findUnique({
    where: { id: validated.partyId },
    include: PARTY_IDENTITY_INCLUDE,
  });

  if (!party || party.identities.length === 0) {
    throw new NotFoundError('لا توجد بيانات هوية مسجلة لهذا الطرف.');
  }

  const identity = party.identities[0];

  const decryptedNumber = decryptPartyIdentity({
    ciphertext: identity.ciphertext,
    iv: identity.iv,
    authTag: identity.authTag,
    partyId: party.id,
    identificationType: identity.identificationType,
    keyId: identity.keyId,
    encryptionVersion: identity.encryptionVersion,
  });

  await recordAuditEvent(
    prisma,
    {
      userId: actor.id,
      action: 'REVEAL_IDENTITY',
      entityType: 'PartyIdentity',
      entityId: identity.id,
      changedFields: {
        partyId: party.id,
        identificationType: identity.identificationType,
      },
      reason:
        validated.reason && ALLOWED_IDENTITY_REVEAL_REASONS.has(validated.reason)
          ? validated.reason
          : 'Authoritative identity view',
    },
    { simulateFailure: options.simulateAuditFailure }
  );

  return {
    identificationType: identity.identificationType,
    number: decryptedNumber,
  };
}
