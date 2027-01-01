import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Prisma, type PrismaClient, type UploadAttemptStatus } from '@prisma/client';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent, sanitizeAuditPayload } from '@/lib/audit';
import { formatUtcDateToIsoDate, parseCalendarDateToUtcDate } from '@/lib/cairo-date';
import { isRestoreModeEnvActive, redactErrorMessage } from '@/lib/env';
import {
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
  claimIdempotencyKey,
  completeIdempotencyKey,
  computePayloadHash,
  resolveConcurrentIdempotency,
  runWithIdempotencyRetry,
} from '@/lib/idempotency';
import { normalizeArabicDigits, normalizeArabicText } from '@/lib/normalization';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor, Permission } from '@/modules/identity/types';
import {
  assertWritesAllowed,
  assertWritesAllowedInTx,
  isBackupWriteGateActive,
  isBackupWriteGateActiveInTx,
  isMaintenanceWriteBlockedError,
} from '@/modules/operations/backup-gate';
import {
  hasActivePdfFeatures,
  inspectFileContent,
  sanitizeDisplayFilename,
  validateMimeAndExtension,
} from './content-validator';
import {
  createLocalDocumentStorage,
  resolveSafeZoneBase,
  type DocumentStorageAdapter,
  type DocumentStorageSource,
  type StoredZoneFile,
} from './document-storage';
import {
  ALLOWED_DOCUMENT_MIMES,
  ConcurrencyConflictError,
  CrossMatterLinkForbiddenError,
  DOWNLOAD_DEVICE_RETENTION_NOTICE_AR,
  DocumentNotFoundError,
  DocumentNotReadyError,
  DocumentScanPolicyUnavailableError,
  DocumentStoragePathError,
  DocumentValidationError,
  DuplicateChecksumWarningError,
  MAX_DOCUMENT_BYTES,
  UPLOAD_ATTEMPT_EXPIRY_MS,
  UnauthorizedError,
  beginUploadSchema,
  beginVersionUploadSchema,
  finalizeUploadSchema,
  getScanStatusLabel,
  listDocumentsSchema,
  updateDocumentMetadataSchema,
  type BeginUploadInput,
  type BeginVersionUploadInput,
  type CleanupExpiredUploadsResult,
  type DocumentDTO,
  type DocumentDetailDTO,
  type DocumentVersionDTO,
  type DuplicateChecksumMatchDTO,
  type FinalizeUploadInput,
  type LinkableDocumentSummary,
  type ListDocumentsParams,
  type ListDocumentsResult,
  type PinDocumentVersionsResult,
  type ReconcileDocumentStorageResult,
  type ReleaseBackupFilePinsResult,
  type UpdateDocumentMetadataInput,
  type UploadAttemptDTO,
} from './document-types';
import { evaluateDocumentScanPolicy, type ScanPolicyMode } from './scan-policy';

export type { LinkableDocumentSummary };

export type DocumentLinkScope =
  | { kind: 'MATTER'; matterId: string; proceedingId?: string | null; hearingId?: string | null }
  | { kind: 'PARTY_POA'; partyId: string };

const GENERIC_UPLOAD_FAILURE_AR = 'تعذر إتمام معالجة الملف بسبب خطأ تقني مؤقت.';

function toSafeFailureReason(err: unknown): string {
  if (
    err instanceof DocumentValidationError ||
    err instanceof DocumentStoragePathError ||
    err instanceof CrossMatterLinkForbiddenError ||
    err instanceof DocumentNotFoundError ||
    err instanceof DocumentScanPolicyUnavailableError ||
    err instanceof ConcurrencyConflictError ||
    err instanceof IdempotencyPayloadMismatchError ||
    err instanceof IdempotencyConcurrentConflictError
  ) {
    return redactErrorMessage(err.message);
  }
  return GENERIC_UPLOAD_FAILURE_AR;
}

const MAX_ACTIVE_PDF_CACHE_ENTRIES = 500;
const activePdfFeaturesCache = new Map<string, boolean>();
const inFlightFinalizeKeys = new Map<string, { actorId: string; idemKey: string }>();

function getActivePdfCacheKey(versionId: string, sha256: string): string {
  return `${versionId}:${sha256}`;
}

function getCachedActivePdfFeatures(versionId: string, sha256: string): boolean | undefined {
  const key = getActivePdfCacheKey(versionId, sha256);
  const cached = activePdfFeaturesCache.get(key);
  if (cached !== undefined) {
    activePdfFeaturesCache.delete(key);
    activePdfFeaturesCache.set(key, cached);
  }
  return cached;
}

function setCachedActivePdfFeatures(versionId: string, sha256: string, hasActive: boolean): void {
  const key = getActivePdfCacheKey(versionId, sha256);
  if (activePdfFeaturesCache.has(key)) {
    activePdfFeaturesCache.delete(key);
  } else if (activePdfFeaturesCache.size >= MAX_ACTIVE_PDF_CACHE_ENTRIES) {
    const oldestKey = activePdfFeaturesCache.keys().next().value;
    if (oldestKey !== undefined) {
      activePdfFeaturesCache.delete(oldestKey);
    }
  }
  activePdfFeaturesCache.set(key, hasActive);
}

function buildRejectedAttemptRetryMessage(failureReason: string | null | undefined): string {
  const base = failureReason?.trim() || 'تم رفض محاولة الرفع هذه ولا يمكن إعادة استخدامها.';
  return base.includes('يرجى بدء محاولة رفع جديدة')
    ? base
    : `${base} يرجى بدء محاولة رفع جديدة.`;
}

const prisma = new Proxy({} as ReturnType<typeof getPrismaClient>, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

const uuidSchema = z.string().uuid('المعرف غير صالح.');

export interface DocumentServiceOptions {
  now?: Date;
  storage?: DocumentStorageAdapter;
  prismaOverride?: PrismaClient;
}

export interface FinalizeUploadOptions extends DocumentServiceOptions {
  scanPolicyMode?: ScanPolicyMode | string;
  beforeCommit?: (tx: Prisma.TransactionClient) => Promise<void> | void;
  _beforeClaimValidating?: () => Promise<void>;
  simulateDbFailure?: boolean;
}

export interface AuthorizeDownloadOptions extends DocumentServiceOptions {
  disposition?: 'inline' | 'attachment';
  requestId?: string | null;
}

export interface AuthorizedDownloadResult {
  document: DocumentDTO;
  version: DocumentVersionDTO;
  headers: Record<string, string>;
  openStream: () => Promise<Readable>;
  readBytes: () => Promise<Buffer>;
  close?: () => Promise<void>;
}

function getDb(options?: DocumentServiceOptions): PrismaClient {
  return options?.prismaOverride ?? (prisma as unknown as PrismaClient);
}

function getStorage(options?: DocumentServiceOptions): DocumentStorageAdapter {
  return options?.storage ?? createLocalDocumentStorage();
}

function assertActorAuthorized(actor: Actor | undefined | null, permission: Permission): Actor {
  if (!actor || !actor.id || !actor.role) {
    throw new UnauthorizedError('غير مصرح. يرجى تسجيل الدخول أولاً.');
  }
  assertAuthorized(actor, permission);
  return actor;
}

function parseOrThrow<T>(
  schema: {
    safeParse: (v: unknown) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
  },
  raw: unknown,
  fallbackMessage: string
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.map((segment) => String(segment)).join('.') || 'input';
      fieldErrors[key] = issue.message;
    }
    throw new DocumentValidationError(fallbackMessage, fieldErrors);
  }
  return parsed.data;
}

function assertUuidOrThrow(value: string, label: string): string {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) {
    throw new DocumentValidationError(`معرف ${label} غير صالح.`);
  }
  return parsed.data;
}

function buildProceedingLabel(
  proceeding:
    | {
        court?: { name: string } | null;
        numberText?: string | null;
        yearLabel?: string | null;
      }
    | null
    | undefined
): string | null {
  if (!proceeding) return null;
  const court = proceeding.court?.name ?? 'محكمة غير محددة';
  const docket = proceeding.numberText
    ? `${proceeding.numberText}${proceeding.yearLabel ? ` / ${proceeding.yearLabel}` : ''}`
    : 'الرقم غير مستكمل';
  return `${court} — ${docket}`;
}

type DocumentVersionRow = Prisma.DocumentVersionGetPayload<object>;

type DocumentWithRelations = Prisma.DocumentGetPayload<{
  include: {
    matter: { select: { id: true; fileCode: true; title: true; status: true; archivedAt: true } };
    party: { select: { id: true; name: true; archivedAt: true } };
    proceeding: {
      select: {
        id: true;
        numberText: true;
        yearLabel: true;
        archivedAt: true;
        court: { select: { name: true } };
      };
    };
    hearing: { select: { id: true; hearingDate: true; proceeding: { select: { archivedAt: true } } } };
    currentVersion: true;
    versions: true;
  };
}>;

/** List rows need the current version only; skip loading every version of every document. */
const documentListInclude = {
  matter: { select: { id: true, fileCode: true, title: true, status: true, archivedAt: true } },
  party: { select: { id: true, name: true, archivedAt: true } },
  proceeding: {
    select: {
      id: true,
      numberText: true,
      yearLabel: true,
      archivedAt: true,
      court: { select: { name: true } },
    },
  },
  hearing: { select: { id: true, hearingDate: true, proceeding: { select: { archivedAt: true } } } },
  currentVersion: true,
} satisfies Prisma.DocumentInclude;

const documentInclude = {
  ...documentListInclude,
  versions: {
    orderBy: { versionNumber: 'desc' as const },
  },
} satisfies Prisma.DocumentInclude;

function mapVersionToDTO(ver: DocumentVersionRow): DocumentVersionDTO {
  const isReady =
    ver.uploadStatus === 'READY' &&
    (ver.scanStatus === 'NOT_SCANNED_POLICY' || ver.scanStatus === 'CLEAN');
  const isAllowlistedMime =
    typeof ver.detectedMime === 'string' &&
    (ALLOWED_DOCUMENT_MIMES as readonly string[]).includes(ver.detectedMime);

  return {
    id: ver.id,
    documentId: ver.documentId,
    versionNumber: ver.versionNumber,
    originalFilename: ver.originalFilename,
    declaredMime: ver.declaredMime,
    detectedMime: ver.detectedMime,
    sizeBytes: ver.sizeBytes,
    sha256: ver.sha256,
    uploadStatus: ver.uploadStatus,
    scanStatus: ver.scanStatus,
    scanPolicyCode: ver.scanPolicyCode,
    scanPolicyVersion: ver.scanPolicyVersion,
    scanCheckedAt: ver.scanCheckedAt ? ver.scanCheckedAt.toISOString() : null,
    scanError: ver.scanError,
    scanStatusLabel: getScanStatusLabel(ver.scanStatus),
    isReady,
    inlinePreviewSafe:
      !isReady || !isAllowlistedMime
        ? false
        : ver.detectedMime !== 'application/pdf'
          ? (ver.inlinePreviewSafe ?? true)
          : (ver.inlinePreviewSafe ?? null),
    createdAt: ver.createdAt.toISOString(),
    createdById: ver.createdById,
  };
}

function mapDocumentToDTO(
  doc: Omit<DocumentWithRelations, 'versions'> & { versions?: DocumentVersionRow[] },
  includeVersions = true
): DocumentDTO {
  return {
    id: doc.id,
    matterId: doc.matterId,
    matterFileCode: doc.matter?.fileCode ?? null,
    matterTitle: doc.matter?.title ?? null,
    partyId: doc.partyId,
    partyName: doc.party?.name ?? null,
    proceedingId: doc.proceedingId,
    proceedingLabel: buildProceedingLabel(doc.proceeding),
    hearingId: doc.hearingId,
    hearingDate: doc.hearing ? formatUtcDateToIsoDate(doc.hearing.hearingDate) : null,
    title: doc.title,
    documentType: doc.documentType,
    documentDate: formatUtcDateToIsoDate(doc.documentDate),
    description: doc.description,
    tags: doc.tags ?? [],
    originalLocation: doc.originalLocation,
    originalPresent: doc.originalPresent,
    sensitivity: doc.sensitivity,
    currentVersionId: doc.currentVersionId,
    currentVersion: doc.currentVersion ? mapVersionToDTO(doc.currentVersion) : null,
    ...(includeVersions ? { versions: (doc.versions ?? []).map(mapVersionToDTO) } : {}),
    archivedAt: doc.archivedAt ? doc.archivedAt.toISOString() : null,
    parentArchived: Boolean(
      doc.matter?.archivedAt ||
        doc.matter?.status === 'ARCHIVED' ||
        doc.party?.archivedAt ||
        doc.proceeding?.archivedAt ||
        doc.hearing?.proceeding?.archivedAt
    ),
    version: doc.version,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    createdById: doc.createdById,
    updatedById: doc.updatedById,
    downloadDeviceNotice: DOWNLOAD_DEVICE_RETENTION_NOTICE_AR,
  };
}

function mapUploadAttemptToDTO(attempt: Prisma.UploadAttemptGetPayload<object>): UploadAttemptDTO {
  return {
    id: attempt.id,
    documentId: attempt.documentId,
    targetDocumentVersionId: attempt.targetDocumentVersionId,
    expectedDocumentVersion: attempt.expectedDocumentVersion,
    matterId: attempt.matterId,
    partyId: attempt.partyId,
    proceedingId: attempt.proceedingId,
    hearingId: attempt.hearingId,
    title: attempt.title,
    documentType: attempt.documentType,
    documentDate: formatUtcDateToIsoDate(attempt.documentDate),
    description: attempt.description,
    tags: attempt.tags ?? [],
    originalLocation: attempt.originalLocation,
    originalPresent: attempt.originalPresent,
    sensitivity: attempt.sensitivity,
    originalFilename: attempt.originalFilename,
    declaredMime: attempt.declaredMime,
    expectedSizeBytes: attempt.expectedSizeBytes,
    bytesWritten: attempt.bytesWritten,
    sha256: attempt.sha256,
    status: attempt.status,
    failureReason: attempt.failureReason,
    expiresAt: attempt.expiresAt.toISOString(),
    finalizedAt: attempt.finalizedAt ? attempt.finalizedAt.toISOString() : null,
    createdAt: attempt.createdAt.toISOString(),
    updatedAt: attempt.updatedAt.toISOString(),
  };
}

async function assertValidParentLinks(
  client: PrismaClient | Prisma.TransactionClient,
  links: {
    matterId?: string | null;
    partyId?: string | null;
    proceedingId?: string | null;
    hearingId?: string | null;
  },
  options?: { lockParents?: boolean }
): Promise<void> {
  const matterId = links.matterId ?? null;
  const partyId = links.partyId ?? null;
  const proceedingId = links.proceedingId ?? null;
  const hearingId = links.hearingId ?? null;
  const lockParents = options?.lockParents ?? false;

  if (Boolean(matterId) === Boolean(partyId)) {
    throw new DocumentValidationError(
      'يجب ربط المستند بملف قضية واحد أو بطرف واحد فقط.'
    );
  }

  if ((proceedingId || hearingId) && !matterId) {
    throw new CrossMatterLinkForbiddenError(
      'لا يمكن ربط القيد القضائي أو الجلسة بمستند غير تابع لملف قضية.'
    );
  }

  if (matterId) {
    const matter = lockParents
      ? (
          await client.$queryRaw<
            Array<{ id: string; status: string; archivedAt: Date | null }>
          >`
            SELECT "id", "status", "archivedAt"
            FROM "matter"
            WHERE "trashed_at" IS NULL AND "id" = ${matterId}
            FOR UPDATE
          `
        )[0] ?? null
      : await client.matter.findUnique({
          where: { id: matterId },
          select: { id: true, status: true, archivedAt: true },
        });
    if (!matter) {
      throw new DocumentNotFoundError('ملف القضية المحدد غير موجود.');
    }
    if (matter.archivedAt !== null || matter.status === 'ARCHIVED') {
      throw new DocumentValidationError('لا يمكن رفع مستند على ملف قضية مؤرشف.');
    }
  }

  if (partyId) {
    const party = lockParents
      ? (
          await client.$queryRaw<
            Array<{ id: string; archivedAt: Date | null }>
          >`
            SELECT "id", "archivedAt"
            FROM "party"
            WHERE "trashed_at" IS NULL AND "id" = ${partyId}
            FOR UPDATE
          `
        )[0] ?? null
      : await client.party.findUnique({
          where: { id: partyId },
          select: { id: true, archivedAt: true },
        });
    if (!party) {
      throw new DocumentNotFoundError('الطرف المحدد غير موجود.');
    }
    if (party.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن رفع مستند على طرف مؤرشف.');
    }
  }

  if (proceedingId) {
    const proceeding = lockParents
      ? (
          await client.$queryRaw<
            Array<{ id: string; matterId: string; archivedAt: Date | null }>
          >`
            SELECT "id", "matterId", "archivedAt"
            FROM "proceeding"
            WHERE "trashed_at" IS NULL AND "id" = ${proceedingId}
            FOR UPDATE
          `
        )[0] ?? null
      : await client.proceeding.findUnique({
          where: { id: proceedingId },
          select: { id: true, matterId: true, archivedAt: true },
        });
    if (!proceeding) {
      throw new DocumentNotFoundError('القيد القضائي المحدد غير موجود.');
    }
    if (proceeding.matterId !== matterId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط المستند بقيد قضائي يتبع ملف قضية آخر.'
      );
    }
    if (proceeding.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن رفع مستند على قيد قضائي مؤرشف.');
    }
  }

  if (hearingId) {
    const hearing = await client.hearing.findUnique({
      where: { id: hearingId },
      select: {
        id: true,
        proceedingId: true,
        proceeding: { select: { id: true, matterId: true, archivedAt: true } },
      },
    });
    if (!hearing) {
      throw new DocumentNotFoundError('الجلسة المحددة غير موجودة.');
    }
    if (lockParents && !proceedingId) {
      const [lockedProceeding] = await client.$queryRaw<
        Array<{ id: string; matterId: string; archivedAt: Date | null }>
      >`
        SELECT "id", "matterId", "archivedAt"
        FROM "proceeding"
        WHERE "trashed_at" IS NULL AND "id" = ${hearing.proceedingId}
        FOR UPDATE
      `;
      if (!lockedProceeding) {
        throw new DocumentNotFoundError('القيد القضائي المحدد غير موجود.');
      }
      if (lockedProceeding.matterId !== matterId) {
        throw new CrossMatterLinkForbiddenError(
          'لا يمكن ربط المستند بجلسة تتبع ملف قضية آخر.'
        );
      }
      if (lockedProceeding.archivedAt !== null) {
        throw new DocumentValidationError('لا يمكن رفع مستند على جلسة في قيد قضائي مؤرشف.');
      }
    } else {
      if (hearing.proceeding.matterId !== matterId) {
        throw new CrossMatterLinkForbiddenError(
          'لا يمكن ربط المستند بجلسة تتبع ملف قضية آخر.'
        );
      }
      if (proceedingId && hearing.proceedingId !== proceedingId) {
        throw new CrossMatterLinkForbiddenError(
          'الجلسة المحددة لا تتبع القيد القضائي المختار.'
        );
      }
      if (hearing.proceeding.archivedAt !== null) {
        throw new DocumentValidationError('لا يمكن رفع مستند على جلسة في قيد قضائي مؤرشف.');
      }
    }
  }
}

function buildContentDisposition(
  disposition: 'inline' | 'attachment',
  originalFilename: string
): string {
  const safeBase = originalFilename
    .replace(/[\r\n\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069"/\\;]/g, '_')
    .trim();
  const dot = safeBase.lastIndexOf('.');
  const stem = dot > 0 ? safeBase.slice(0, dot) : safeBase;
  const ext = dot > 0 ? safeBase.slice(dot).replace(/[^A-Za-z0-9.]/g, '') : '';
  const asciiStem = stem.replace(/[^\x20-\x7e]/g, '_').replace(/^[_ ]+|[_ ]+$/g, '');
  const asciiFallback = `${/[A-Za-z0-9]/.test(asciiStem) ? asciiStem : 'document'}${ext}`;
  const encodedUtf8 = encodeURIComponent(safeBase || 'document').replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

/** Attempt states that may still receive bytes and be expired/failed/rejected by an upload or cleanup. */
const OPEN_UPLOAD_STATUSES: UploadAttemptStatus[] = ['INITIATED', 'UPLOADED', 'FAILED'];

/**
 * Moves an open attempt to a terminal state, and unlinks its quarantine file ONLY when this call
 * made the transition, so a late failing upload can never delete bytes out from under a
 * concurrent VALIDATING finalize (or a FINALIZED/REJECTED attempt).
 */
async function closeOpenAttempt(
  db: PrismaClient,
  storage: DocumentStorageAdapter,
  attempt: { id: string; quarantineKey: string },
  data: Prisma.UploadAttemptUpdateManyMutationInput,
  now: Date = new Date()
): Promise<boolean> {
  const res = await db.$transaction(async (tx) => {
    await assertWritesAllowedInTx(tx, { now });
    return tx.uploadAttempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: OPEN_UPLOAD_STATUSES },
        quarantineKey: attempt.quarantineKey,
      },
      data,
    });
  });
  if (res.count > 0) {
    await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
  }
  return res.count > 0;
}

const EXPIRED_ATTEMPT_REASON_AR = 'انتهت صلاحية محاولة الرفع.';

async function loadOwnedAttempt(db: PrismaClient, actor: Actor, attemptId: string) {
  const attempt = await db.uploadAttempt.findUnique({ where: { id: attemptId } });
  if (!attempt) {
    throw new DocumentNotFoundError('محاولة الرفع غير موجودة.');
  }
  if (attempt.actorId !== actor.id && actor.role !== 'OWNER') {
    assertAuthorized(actor, 'MANAGE_SECURITY');
  }
  return attempt;
}

/**
 * Records an oversized `Content-Length` pre-check as a REJECTED attempt (same state a streamed
 * oversize produces) and throws the 413 `PAYLOAD_TOO_LARGE` validation error.
 */
export async function rejectOversizedUpload(
  actor: Actor,
  attemptId: string,
  options?: DocumentServiceOptions
): Promise<never> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const validAttemptId = assertUuidOrThrow(attemptId, 'محاولة الرفع');
  const db = getDb(options);
  const storage = getStorage(options);
  const now = options?.now ?? new Date();
  const attempt = await loadOwnedAttempt(db, actor, validAttemptId);

  if (attempt.status === 'FINALIZED') {
    throw new ConcurrencyConflictError('تم اعتماد محاولة الرفع هذه مسبقاً ولا يمكن تعديل بياناتها.');
  }
  if (attempt.status === 'VALIDATING') {
    throw new ConcurrencyConflictError('محاولة الرفع قيد التحقق والاعتماد حالياً، لا يمكن تعديل بياناتها.');
  }
  if (attempt.status === 'REJECTED') {
    throw new DocumentValidationError(buildRejectedAttemptRetryMessage(attempt.failureReason));
  }
  if (attempt.status === 'EXPIRED' || attempt.expiresAt.getTime() <= now.getTime()) {
    await closeOpenAttempt(
      db,
      storage,
      attempt,
      {
        status: 'EXPIRED',
        failureReason: EXPIRED_ATTEMPT_REASON_AR,
      },
      now
    );
    throw new DocumentValidationError('انتهت صلاحية محاولة الرفع. يرجى بدء محاولة رفع جديدة.');
  }

  const err = new DocumentValidationError(
    'حجم الملف يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
    { file: 'حجم الملف يتجاوز 25 ميجابايت' },
    'PAYLOAD_TOO_LARGE'
  );
  const safeReason = toSafeFailureReason(err);
  const closed = await db.$transaction(async (tx) => {
    await assertWritesAllowedInTx(tx, { now });
    const res = await tx.uploadAttempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: OPEN_UPLOAD_STATUSES },
        quarantineKey: attempt.quarantineKey,
        expiresAt: { gt: now },
      },
      data: {
        status: 'REJECTED',
        bytesWritten: 0,
        sha256: null,
        failureReason: safeReason,
      },
    });
    if (res.count === 0) {
      return false;
    }
    await recordAuditEvent(tx, {
      userId: actor.id,
      action: 'REJECT_DOCUMENT_UPLOAD',
      entityType: 'UploadAttempt',
      entityId: attempt.id,
      changedFields: {
        status: 'REJECTED',
        documentId: attempt.documentId ?? null,
        originalFilename: attempt.originalFilename,
        declaredMime: attempt.declaredMime,
        expectedSizeBytes: attempt.expectedSizeBytes,
      },
      reason: safeReason,
    });
    return true;
  });
  if (!closed) {
    throw new ConcurrencyConflictError(
      'تغيرت حالة محاولة الرفع أو انتهت صلاحيتها قبل تسجيل رفض الحجم.'
    );
  }
  await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
  throw err;
}

export async function beginUpload(
  actor: Actor,
  input: BeginUploadInput,
  options?: DocumentServiceOptions
): Promise<UploadAttemptDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const parsed = parseOrThrow(beginUploadSchema, input, 'بيانات بدء رفع المستند غير صالحة.');

  const { displayFilename, extension } = sanitizeDisplayFilename(parsed.originalFilename);
  const declaredMime = validateMimeAndExtension(parsed.declaredMime, extension);
  const documentDate = parseCalendarDateToUtcDate(parsed.documentDate ?? null);
  const titleNormalized = normalizeArabicText(parsed.title);

  if (!titleNormalized) {
    throw new DocumentValidationError('عنوان المستند يجب أن يحتوي على أحرف أو أرقام صالحة.', {
      title: 'عنوان المستند غير صالح للبحث',
    });
  }

  const tags = Array.from(new Set(parsed.tags.map((t) => t.trim()).filter(Boolean)));
  const description = parsed.description || null;
  const originalLocation = parsed.originalLocation || null;
  const db = getDb(options);
  const storage = getStorage(options);
  const now = options?.now ?? new Date();

  const payloadForIdempotency = {
    matterId: parsed.matterId ?? null,
    partyId: parsed.partyId ?? null,
    proceedingId: parsed.proceedingId ?? null,
    hearingId: parsed.hearingId ?? null,
    title: parsed.title,
    documentType: parsed.documentType,
    documentDate: parsed.documentDate ?? null,
    description,
    tags,
    originalLocation,
    originalPresent: parsed.originalPresent,
    sensitivity: parsed.sensitivity,
    originalFilename: displayFilename,
    declaredMime,
    expectedSizeBytes: parsed.expectedSizeBytes,
  };

  const attemptId = await runWithIdempotencyRetry(
    async () =>
      await db.$transaction(async (tx) => {
        await assertWritesAllowedInTx(tx, { now: options?.now });
        const claim = await claimIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'beginDocumentUpload',
          key: parsed.idempotencyKey,
          payload: payloadForIdempotency,
        });

        if (claim.isReplay && claim.resultId) {
          return claim.resultId;
        }

        await assertValidParentLinks(tx, {
          matterId: parsed.matterId,
          partyId: parsed.partyId,
          proceedingId: parsed.proceedingId,
          hearingId: parsed.hearingId,
        });

        let effectiveProceedingId = parsed.proceedingId ?? null;
        if (!effectiveProceedingId && parsed.hearingId) {
          const h = await tx.hearing.findUnique({
            where: { id: parsed.hearingId },
            select: { proceedingId: true },
          });
          if (h?.proceedingId) {
            effectiveProceedingId = h.proceedingId;
          }
        }

        const idemRecord = await tx.idempotencyRecord.findUniqueOrThrow({
          where: {
            actorId_commandType_key: {
              actorId: actor.id,
              commandType: 'beginDocumentUpload',
              key: parsed.idempotencyKey,
            },
          },
          select: { id: true },
        });

        const newAttemptId = crypto.randomUUID();
        const quarantineKey = storage.generateQuarantineKey(newAttemptId, extension, now);
        const expiresAt = new Date(now.getTime() + UPLOAD_ATTEMPT_EXPIRY_MS);

        await tx.uploadAttempt.create({
          data: {
            id: newAttemptId,
            idempotencyRecordId: idemRecord.id,
            actorId: actor.id,
            matterId: parsed.matterId ?? null,
            partyId: parsed.partyId ?? null,
            proceedingId: effectiveProceedingId,
            hearingId: parsed.hearingId ?? null,
            title: parsed.title,
            documentType: parsed.documentType,
            documentDate,
            description,
            tags,
            originalLocation,
            originalPresent: parsed.originalPresent,
            sensitivity: parsed.sensitivity,
            originalFilename: displayFilename,
            declaredMime,
            expectedSizeBytes: parsed.expectedSizeBytes,
            quarantineKey,
            bytesWritten: 0,
            status: 'INITIATED',
            expiresAt,
          },
        });

        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'INITIATE_DOCUMENT_UPLOAD',
          entityType: 'UploadAttempt',
          entityId: newAttemptId,
          changedFields: {
            matterId: parsed.matterId ?? null,
            partyId: parsed.partyId ?? null,
            proceedingId: effectiveProceedingId,
            hearingId: parsed.hearingId ?? null,
            documentType: parsed.documentType,
            originalFilename: displayFilename,
            declaredMime,
            expectedSizeBytes: parsed.expectedSizeBytes,
          },
        });

        await completeIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'beginDocumentUpload',
          key: parsed.idempotencyKey,
          resultType: 'UploadAttempt',
          resultId: newAttemptId,
          resultPayload: { attemptId: newAttemptId, status: 'INITIATED' },
        });

        return newAttemptId;
      }),
    async () => {
      const resolved = await resolveConcurrentIdempotency(db, {
        actorId: actor.id,
        commandType: 'beginDocumentUpload',
        key: parsed.idempotencyKey,
        payload: payloadForIdempotency,
      });
      if (!resolved || !resolved.resultId) return { resolved: false };
      return { resolved: true, value: resolved.resultId };
    }
  );

  const attempt = await db.uploadAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  return mapUploadAttemptToDTO(attempt);
}

async function assertActiveDocumentParentForVersion(
  tx: Prisma.TransactionClient,
  doc: {
    matterId: string | null;
    partyId: string | null;
    proceedingId?: string | null;
    hearingId?: string | null;
  },
  options?: { actionLabel?: string; allowArchived?: boolean }
): Promise<void> {
  const actionLabel = options?.actionLabel ?? 'إضافة نسخة جديدة لمستند';
  const allowArchived = options?.allowArchived ?? false;

  if (doc.matterId) {
    const [matter] = await tx.$queryRaw<
      Array<{ id: string; status: string; archivedAt: Date | null }>
    >`
      SELECT "id", "status", "archivedAt"
      FROM "matter"
      WHERE "trashed_at" IS NULL AND "id" = ${doc.matterId}
      FOR UPDATE
    `;
    if (!matter) {
      throw new DocumentNotFoundError('ملف القضية المرتبط بالمستند غير موجود.');
    }
    if (!allowArchived && (matter.archivedAt !== null || matter.status === 'ARCHIVED')) {
      throw new DocumentValidationError(`لا يمكن ${actionLabel} في ملف قضية مؤرشف.`);
    }

    let proceedingIdToCheck = doc.proceedingId ?? null;
    if (!proceedingIdToCheck && doc.hearingId) {
      const hearing = await tx.hearing.findUnique({
        where: { id: doc.hearingId },
        select: { proceedingId: true },
      });
      if (!hearing) {
        throw new DocumentNotFoundError('الجلسة المرتبطة بالمستند غير موجودة.');
      }
      proceedingIdToCheck = hearing.proceedingId;
    }

    if (proceedingIdToCheck) {
      const [proceeding] = await tx.$queryRaw<
        Array<{ id: string; archivedAt: Date | null }>
      >`
        SELECT "id", "archivedAt"
        FROM "proceeding"
        WHERE "trashed_at" IS NULL AND "id" = ${proceedingIdToCheck}
        FOR UPDATE
      `;
      if (!proceeding) {
        throw new DocumentNotFoundError('القيد القضائي المرتبط بالمستند غير موجود.');
      }
      if (!allowArchived && proceeding.archivedAt !== null) {
        throw new DocumentValidationError(`لا يمكن ${actionLabel} في قيد قضائي مؤرشف.`);
      }
    }
  } else if (doc.partyId) {
    const [party] = await tx.$queryRaw<Array<{ id: string; archivedAt: Date | null }>>`
      SELECT "id", "archivedAt"
      FROM "party"
      WHERE "trashed_at" IS NULL AND "id" = ${doc.partyId}
      FOR UPDATE
    `;
    if (!party) {
      throw new DocumentNotFoundError('الطرف المرتبط بالمستند غير موجود.');
    }
    if (!allowArchived && party.archivedAt !== null) {
      throw new DocumentValidationError(`لا يمكن ${actionLabel} تابع لطرف مؤرشف.`);
    }
  }
}

/**
 * Canonical lock order: read parent IDs without locking -> lock matter -> proceeding (or party)
 * FOR UPDATE -> lock document FOR UPDATE LAST -> re-read locked document and assert active state.
 */
async function lockActiveDocumentForMutation(
  tx: Prisma.TransactionClient,
  documentId: string,
  options?: {
    actionLabel?: string;
    archivedDocumentMessage?: string;
    allowArchived?: boolean;
  }
) {
  const actionLabel = options?.actionLabel ?? 'إضافة نسخة جديدة لمستند';
  const archivedDocumentMessage =
    options?.archivedDocumentMessage ?? 'لا يمكن إضافة نسخة جديدة لمستند مؤرشف.';
  const allowArchived = options?.allowArchived ?? false;

  const docRef = await tx.document.findUnique({
    where: { id: documentId },
    select: { id: true, matterId: true, partyId: true, proceedingId: true, hearingId: true },
  });
  if (!docRef) {
    throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
  }

  await assertActiveDocumentParentForVersion(tx, docRef, { actionLabel, allowArchived });

  const lockedDocs = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "document" WHERE "id" = ${documentId} FOR UPDATE
  `;
  if (lockedDocs.length === 0) {
    throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
  }

  const lockedDoc = await tx.document.findUniqueOrThrow({
    where: { id: documentId },
  });
  if (!allowArchived && lockedDoc.archivedAt !== null) {
    throw new DocumentValidationError(archivedDocumentMessage);
  }
  if (
    lockedDoc.matterId !== docRef.matterId ||
    lockedDoc.partyId !== docRef.partyId ||
    lockedDoc.proceedingId !== docRef.proceedingId ||
    lockedDoc.hearingId !== docRef.hearingId
  ) {
    await assertActiveDocumentParentForVersion(tx, lockedDoc, { actionLabel, allowArchived });
  }

  return lockedDoc;
}

export async function beginVersionUpload(
  actor: Actor,
  input: BeginVersionUploadInput,
  options?: DocumentServiceOptions
): Promise<UploadAttemptDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const parsed = parseOrThrow(
    beginVersionUploadSchema,
    input,
    'بيانات بدء رفع نسخة جديدة غير صالحة.'
  );

  const { displayFilename, extension } = sanitizeDisplayFilename(parsed.originalFilename);
  const declaredMime = validateMimeAndExtension(parsed.declaredMime, extension);
  const db = getDb(options);
  const storage = getStorage(options);
  const now = options?.now ?? new Date();

  const payloadForIdempotency = {
    documentId: parsed.documentId,
    expectedDocumentVersion: parsed.expectedDocumentVersion,
    originalFilename: displayFilename,
    declaredMime,
    expectedSizeBytes: parsed.expectedSizeBytes,
  };

  const attemptId = await runWithIdempotencyRetry(
    async () =>
      await db.$transaction(async (tx) => {
        await assertWritesAllowedInTx(tx, { now: options?.now });
        const claim = await claimIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'beginDocumentVersionUpload',
          key: parsed.idempotencyKey,
          payload: payloadForIdempotency,
        });

        if (claim.isReplay && claim.resultId) {
          return claim.resultId;
        }

        const doc = await lockActiveDocumentForMutation(tx, parsed.documentId);

        if (doc.version !== parsed.expectedDocumentVersion) {
          throw new ConcurrencyConflictError(
            'تم تعديل حالة المستند من جلسة أخرى. يرجى التحديث وإعادة المحاولة.'
          );
        }

        const idemRecord = await tx.idempotencyRecord.findUniqueOrThrow({
          where: {
            actorId_commandType_key: {
              actorId: actor.id,
              commandType: 'beginDocumentVersionUpload',
              key: parsed.idempotencyKey,
            },
          },
          select: { id: true },
        });

        const newAttemptId = crypto.randomUUID();
        const quarantineKey = storage.generateQuarantineKey(newAttemptId, extension, now);
        const expiresAt = new Date(now.getTime() + UPLOAD_ATTEMPT_EXPIRY_MS);

        await tx.uploadAttempt.create({
          data: {
            id: newAttemptId,
            documentId: doc.id,
            expectedDocumentVersion: parsed.expectedDocumentVersion,
            idempotencyRecordId: idemRecord.id,
            actorId: actor.id,
            matterId: doc.matterId,
            partyId: doc.partyId,
            proceedingId: doc.proceedingId,
            hearingId: doc.hearingId,
            title: doc.title,
            documentType: doc.documentType,
            documentDate: doc.documentDate,
            description: doc.description,
            tags: doc.tags,
            originalLocation: doc.originalLocation,
            originalPresent: doc.originalPresent,
            sensitivity: doc.sensitivity,
            originalFilename: displayFilename,
            declaredMime,
            expectedSizeBytes: parsed.expectedSizeBytes,
            quarantineKey,
            bytesWritten: 0,
            status: 'INITIATED',
            expiresAt,
          },
        });

        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'INITIATE_DOCUMENT_VERSION_UPLOAD',
          entityType: 'UploadAttempt',
          entityId: newAttemptId,
          changedFields: {
            documentId: doc.id,
            expectedDocumentVersion: parsed.expectedDocumentVersion,
            originalFilename: displayFilename,
            declaredMime,
            expectedSizeBytes: parsed.expectedSizeBytes,
          },
        });

        await completeIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'beginDocumentVersionUpload',
          key: parsed.idempotencyKey,
          resultType: 'UploadAttempt',
          resultId: newAttemptId,
          resultPayload: {
            attemptId: newAttemptId,
            documentId: doc.id,
            status: 'INITIATED',
          },
        });

        return newAttemptId;
      }),
    async () => {
      const resolved = await resolveConcurrentIdempotency(db, {
        actorId: actor.id,
        commandType: 'beginDocumentVersionUpload',
        key: parsed.idempotencyKey,
        payload: payloadForIdempotency,
      });
      if (!resolved || !resolved.resultId) return { resolved: false };
      return { resolved: true, value: resolved.resultId };
    }
  );

  const attempt = await db.uploadAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  return mapUploadAttemptToDTO(attempt);
}

export async function uploadAttemptBytes(
  actor: Actor,
  attemptId: string,
  source: DocumentStorageSource,
  options?: DocumentServiceOptions
): Promise<UploadAttemptDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const validAttemptId = assertUuidOrThrow(attemptId, 'محاولة الرفع');

  const db = getDb(options);
  const storage = getStorage(options);
  const now = options?.now ?? new Date();

  const attempt = await loadOwnedAttempt(db, actor, validAttemptId);

  // Terminal/in-flight states win over expiry so lazy expiry never overwrites them.
  if (attempt.status === 'FINALIZED') {
    throw new ConcurrencyConflictError('تم اعتماد محاولة الرفع هذه مسبقاً ولا يمكن تعديل بياناتها.');
  }

  if (attempt.status === 'VALIDATING') {
    throw new ConcurrencyConflictError('محاولة الرفع قيد التحقق والاعتماد حالياً، لا يمكن تعديل بياناتها.');
  }

  if (attempt.status === 'REJECTED') {
    throw new DocumentValidationError(buildRejectedAttemptRetryMessage(attempt.failureReason));
  }

  if (attempt.status === 'EXPIRED' || attempt.expiresAt.getTime() <= now.getTime()) {
    await closeOpenAttempt(
      db,
      storage,
      attempt,
      {
        status: 'EXPIRED',
        failureReason: EXPIRED_ATTEMPT_REASON_AR,
      },
      now
    );
    throw new DocumentValidationError('انتهت صلاحية محاولة الرفع. يرجى بدء محاولة رفع جديدة.');
  }

  if (!OPEN_UPLOAD_STATUSES.includes(attempt.status)) {
    throw new DocumentValidationError('حالة محاولة الرفع لا تسمح باستقبال البيانات حالياً.');
  }

  const { extension } = sanitizeDisplayFilename(attempt.originalFilename);
  const newQuarantineKey = storage.generateQuarantineKey(attempt.id, extension, now);

  let alreadyRecordedFailure = false;
  try {
    const written = await storage.writeQuarantineStream(
      newQuarantineKey,
      source,
      Math.min(attempt.expectedSizeBytes, MAX_DOCUMENT_BYTES)
    );

    if (written.bytesWritten !== attempt.expectedSizeBytes) {
      await storage.deleteQuarantine(newQuarantineKey).catch(() => false);
      const mismatchMsg =
        written.bytesWritten < attempt.expectedSizeBytes
          ? 'انقطع الرفع أو لم يكتمل حجم الملف المتوقع في الحجر.'
          : 'حجم البيانات المستلمة لا يطابق الحجم المتوقع للملف.';
      await closeOpenAttempt(
        db,
        storage,
        attempt,
        {
          status: 'FAILED',
          bytesWritten: 0,
          sha256: null,
          failureReason: mismatchMsg,
        },
        now
      );
      alreadyRecordedFailure = true;
      throw new DocumentValidationError(mismatchMsg, { file: mismatchMsg });
    }

    const updatedRes = await db.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      return tx.uploadAttempt.updateMany({
        where: {
          id: attempt.id,
          status: { in: OPEN_UPLOAD_STATUSES },
          quarantineKey: attempt.quarantineKey,
          expiresAt: { gt: now },
        },
        data: {
          status: 'UPLOADED',
          quarantineKey: newQuarantineKey,
          bytesWritten: written.bytesWritten,
          sha256: written.sha256,
          failureReason: null,
        },
      });
    });

    if (updatedRes.count === 0) {
      await storage.deleteQuarantine(newQuarantineKey).catch(() => false);
      throw new ConcurrencyConflictError('تغيرت حالة محاولة الرفع أثناء استلام الملف. يرجى التحديث.');
    }

    if (attempt.quarantineKey !== newQuarantineKey) {
      await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
    }

    const updated = await db.uploadAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    return mapUploadAttemptToDTO(updated);
  } catch (err) {
    if (isMaintenanceWriteBlockedError(err)) {
      await storage.deleteQuarantine(newQuarantineKey).catch(() => false);
      throw err;
    }
    if (alreadyRecordedFailure || err instanceof ConcurrencyConflictError) {
      throw err;
    }

    await storage.deleteQuarantine(newQuarantineKey).catch(() => false);

    const isOversized =
      err instanceof DocumentValidationError && err.reasonCode === 'PAYLOAD_TOO_LARGE';
    const finalErr = err;
    const safeReason = toSafeFailureReason(finalErr);

    const closed = await db
      .$transaction(async (tx) => {
        await assertWritesAllowedInTx(tx, { now });
        const res = await tx.uploadAttempt.updateMany({
          where: {
            id: attempt.id,
            status: { in: OPEN_UPLOAD_STATUSES },
            quarantineKey: attempt.quarantineKey,
          },
          data: {
            status: isOversized ? 'REJECTED' : 'FAILED',
            bytesWritten: 0,
            sha256: null,
            failureReason: safeReason,
          },
        });
        if (res.count === 0) {
          return false;
        }
        if (isOversized) {
          await recordAuditEvent(tx, {
            userId: actor.id,
            action: 'REJECT_DOCUMENT_UPLOAD',
            entityType: 'UploadAttempt',
            entityId: attempt.id,
            changedFields: {
              status: 'REJECTED',
              documentId: attempt.documentId ?? null,
              originalFilename: attempt.originalFilename,
              declaredMime: attempt.declaredMime,
              expectedSizeBytes: attempt.expectedSizeBytes,
            },
            reason: safeReason,
          });
        }
        return true;
      })
      .catch((txErr) => {
        if (isMaintenanceWriteBlockedError(txErr)) {
          throw txErr;
        }
        return false;
      });

    if (closed) {
      await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
    }

    throw finalErr;
  }
}
export async function finalizeUpload(
  actor: Actor,
  input: FinalizeUploadInput,
  options?: FinalizeUploadOptions
): Promise<DocumentDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const parsed = parseOrThrow(finalizeUploadSchema, input, 'بيانات اعتماد المستند غير صالحة.');

  const db = getDb(options);
  const storage = getStorage(options);
  const now = options?.now ?? new Date();
  const idemKey = parsed.idempotencyKey ?? parsed.attemptId;
  const payloadForIdempotency = {
    attemptId: parsed.attemptId,
    confirmDuplicate: parsed.confirmDuplicate,
  };
  const expectedHash = computePayloadHash(payloadForIdempotency);

  // Fast replay check before claiming VALIDATING
  const existingIdem = await db.idempotencyRecord.findUnique({
    where: {
      actorId_commandType_key: {
        actorId: actor.id,
        commandType: 'finalizeDocumentUpload',
        key: idemKey,
      },
    },
  });

  if (existingIdem) {
    if (existingIdem.payloadHash !== expectedHash) {
      throw new IdempotencyPayloadMismatchError();
    }
    if (existingIdem.status === 'COMPLETED' && existingIdem.resultId) {
      const existingDoc = await db.document.findUnique({
        where: { id: existingIdem.resultId },
        include: documentInclude,
      });
      if (existingDoc) {
        return mapDocumentToDTO(existingDoc);
      }
    }
  }

  const attempt = await db.uploadAttempt.findUnique({ where: { id: parsed.attemptId } });
  if (!attempt) {
    throw new DocumentNotFoundError('محاولة الرفع غير موجودة.');
  }

  if (attempt.actorId !== actor.id && actor.role !== 'OWNER') {
    assertAuthorized(actor, 'MANAGE_SECURITY');
  }

  if (attempt.status === 'FINALIZED') {
    throw new ConcurrencyConflictError('تم اعتماد محاولة الرفع هذه مسبقاً.');
  }

  if (attempt.status === 'REJECTED') {
    throw new DocumentValidationError(buildRejectedAttemptRetryMessage(attempt.failureReason));
  }

  const attemptId = attempt.id;

  async function tryResolveValidatingReplay(): Promise<DocumentDTO | 'RETRY_CLAIM' | null> {
    const maxPolls = 8;
    const pollDelayMs = 100;
    for (let i = 0; i < maxPolls; i++) {
      const resolved = await resolveConcurrentIdempotency(db, {
        actorId: actor.id,
        commandType: 'finalizeDocumentUpload',
        key: idemKey,
        payload: payloadForIdempotency,
      });
      if (resolved?.resultId) {
        const existingDoc = await db.document.findUnique({
          where: { id: resolved.resultId },
          include: documentInclude,
        });
        if (existingDoc) {
          return mapDocumentToDTO(existingDoc);
        }
      }

      const currentAttempt = await db.uploadAttempt.findUnique({
        where: { id: attemptId },
        select: { status: true, failureReason: true, bytesWritten: true },
      });
      if (!currentAttempt || currentAttempt.status !== 'VALIDATING') {
        if (currentAttempt?.status === 'FINALIZED') {
          const finalResolved = await resolveConcurrentIdempotency(db, {
            actorId: actor.id,
            commandType: 'finalizeDocumentUpload',
            key: idemKey,
            payload: payloadForIdempotency,
          });
          if (finalResolved?.resultId) {
            const existingDoc = await db.document.findUnique({
              where: { id: finalResolved.resultId },
              include: documentInclude,
            });
            if (existingDoc) {
              return mapDocumentToDTO(existingDoc);
            }
          }
        }
        if (currentAttempt?.status === 'REJECTED') {
          throw new DocumentValidationError(
            buildRejectedAttemptRetryMessage(currentAttempt.failureReason)
          );
        }
        if (currentAttempt?.status === 'FAILED') {
          if (currentAttempt.bytesWritten === 0) {
            throw new DocumentValidationError(
              'فشلت محاولة الرفع السابقة قبل كتابة أي بيانات. يرجى إعادة محاولة رفع الملف أولاً.'
            );
          }
          throw new Error(currentAttempt.failureReason?.trim() || GENERIC_UPLOAD_FAILURE_AR);
        }
        if (currentAttempt?.status === 'UPLOADED') {
          return 'RETRY_CLAIM';
        }
        break;
      }

      if (i < maxPolls - 1) {
        await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
      }
    }
    return null;
  }

  async function throwValidatingConflict(): Promise<never> {
    const inFlight = inFlightFinalizeKeys.get(attemptId);
    const sameKeyInFlight =
      (inFlight?.actorId === actor.id && inFlight?.idemKey === idemKey) ||
      Boolean(
        await db.idempotencyRecord.findUnique({
          where: {
            actorId_commandType_key: {
              actorId: actor.id,
              commandType: 'finalizeDocumentUpload',
              key: idemKey,
            },
          },
          select: { id: true },
        })
      );
    if (sameKeyInFlight) {
      throw new IdempotencyConcurrentConflictError(
        'محاولة الرفع قيد التحقق والاعتماد حالياً، يرجى الانتظار.'
      );
    }
    throw new ConcurrencyConflictError(
      'محاولة الرفع قيد المعالجة أو تم اعتمادها في طلب متزامن.'
    );
  }

  if (attempt.status === 'VALIDATING') {
    const replayedDoc = await tryResolveValidatingReplay();
    if (replayedDoc && replayedDoc !== 'RETRY_CLAIM') {
      return replayedDoc;
    }
    if (replayedDoc !== 'RETRY_CLAIM') {
      return await throwValidatingConflict();
    }
    await options?._beforeClaimValidating?.();
    const retryClaim = await db.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      return tx.uploadAttempt.updateMany({
        where: {
          id: attempt.id,
          status: 'UPLOADED',
          quarantineKey: attempt.quarantineKey,
          expiresAt: { gt: now },
        },
        data: { status: 'VALIDATING' },
      });
    });
    if (retryClaim.count === 0) {
      return await throwValidatingConflict();
    }
  } else {
    if (attempt.status === 'EXPIRED' || attempt.expiresAt.getTime() <= now.getTime()) {
      await closeOpenAttempt(
        db,
        storage,
        attempt,
        {
          status: 'EXPIRED',
          failureReason: EXPIRED_ATTEMPT_REASON_AR,
        },
        now
      );
      throw new DocumentValidationError('انتهت صلاحية محاولة الرفع. يرجى بدء رفع جديد.');
    }
    if (attempt.status !== 'UPLOADED' && attempt.status !== 'FAILED') {
      throw new DocumentValidationError(
        'لم يكتمل رفع بيانات الملف إلى الحجر بعد (الرفع غير مكتمل).'
      );
    }

    if (attempt.status === 'FAILED' && attempt.bytesWritten === 0) {
      throw new DocumentValidationError(
        'فشلت محاولة الرفع السابقة قبل كتابة أي بيانات. يرجى إعادة محاولة رفع الملف أولاً.'
      );
    }

    // Atomically check backup write gate and claim VALIDATING before reading quarantine bytes
    await options?._beforeClaimValidating?.();
    const claimValidating = await db.$transaction(async (tx) => {
      await assertWritesAllowedInTx(tx, { now });
      return tx.uploadAttempt.updateMany({
        where: {
          id: attempt.id,
          OR: [
            { status: 'UPLOADED' },
            { status: 'FAILED', bytesWritten: { gt: 0 } },
          ],
          quarantineKey: attempt.quarantineKey,
          expiresAt: { gt: now },
        },
        data: { status: 'VALIDATING' },
      });
    });

    if (claimValidating.count === 0) {
      const replayedDoc = await tryResolveValidatingReplay();
      if (replayedDoc && replayedDoc !== 'RETRY_CLAIM') {
        return replayedDoc;
      }
      if (replayedDoc === 'RETRY_CLAIM') {
        await options?._beforeClaimValidating?.();
        const retryClaim = await db.$transaction(async (tx) => {
          await assertWritesAllowedInTx(tx, { now });
          return tx.uploadAttempt.updateMany({
            where: {
              id: attempt.id,
              status: 'UPLOADED',
              quarantineKey: attempt.quarantineKey,
              expiresAt: { gt: now },
            },
            data: { status: 'VALIDATING' },
          });
        });
        if (retryClaim.count > 0) {
          // Proceed with claimed VALIDATING attempt
        } else {
          return await throwValidatingConflict();
        }
      } else {
        return await throwValidatingConflict();
      }
    }
  }

  inFlightFinalizeKeys.set(attemptId, { actorId: actor.id, idemKey });

  const isVersionUpload = attempt.documentId !== null || attempt.expectedDocumentVersion !== null;
  const documentId = attempt.documentId ?? crypto.randomUUID();
  const versionId = crypto.randomUUID();
  let readyKey: string | null = null;
  let statusFinalizedOrReverted = false;
  let ownsValidatingClaim = true;

  try {
    const qStat = await storage.stat('quarantine', attempt.quarantineKey);
    if (!qStat || qStat.sizeBytes <= 0 || qStat.sizeBytes !== attempt.expectedSizeBytes) {
      throw new DocumentValidationError(
        'بيانات الملف في الحجر مفقودة أو غير مكتملة. يرجى إعادة رفع الملف.'
      );
    }

    let rawBytes: Buffer | null = await storage.readQuarantineBytes(attempt.quarantineKey, MAX_DOCUMENT_BYTES);

    let inspected;
    try {
      inspected = inspectFileContent(rawBytes, {
        originalFilename: attempt.originalFilename,
        declaredMime: attempt.declaredMime,
        maxBytes: MAX_DOCUMENT_BYTES,
      });
    } catch (err) {
      rawBytes = null;
      const safeReason = toSafeFailureReason(err);
      const rejected = await db.$transaction(async (tx) => {
        const res = await tx.uploadAttempt.updateMany({
          where: { id: attempt.id, status: 'VALIDATING' },
          data: {
            status: 'REJECTED',
            failureReason: safeReason,
          },
        });
        if (res.count === 0) {
          return false;
        }
        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'REJECT_DOCUMENT_UPLOAD',
          entityType: 'UploadAttempt',
          entityId: attempt.id,
          changedFields: {
            status: 'REJECTED',
            documentId: attempt.documentId ?? null,
            originalFilename: attempt.originalFilename,
            declaredMime: attempt.declaredMime,
            expectedSizeBytes: attempt.expectedSizeBytes,
          },
          reason: safeReason,
        });
        return true;
      });
      if (rejected) {
        await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
      }
      statusFinalizedOrReverted = true;
      throw err;
    }

    if (!attempt.sha256 || attempt.sha256 !== inspected.sha256) {
      rawBytes = null;
      throw new DocumentValidationError('بصمة الملف الفعلي لا تطابق الملف المرفوع.');
    }

    // Evaluate ADR 0003 scan policy (fails closed if REQUIRED); revert VALIDATING -> UPLOADED on policy block
    let scanPolicy;
    try {
      scanPolicy = evaluateDocumentScanPolicy(options?.scanPolicyMode, now);
    } catch (err) {
      const reverted = await db.uploadAttempt
        .updateMany({
          where: { id: attempt.id, status: 'VALIDATING' },
          data: { status: 'UPLOADED' },
        })
        .catch(() => ({ count: 0 }));
      statusFinalizedOrReverted = reverted.count > 0;
      throw err;
    }

    // Check duplicate SHA-256 against existing READY DocumentVersions of non-archived documents/parents
    const duplicateVersions = await db.documentVersion.findMany({
      where: {
        sha256: inspected.sha256,
        uploadStatus: 'READY',
        document: {
          archivedAt: null,
          AND: [
            { OR: [{ matterId: null }, { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }] },
            { OR: [{ partyId: null }, { party: { archivedAt: null } }] },
            { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
            { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
          ],
        },
      },
      include: {
        document: {
          include: {
            matter: { select: { id: true, fileCode: true, title: true } },
            party: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    if (duplicateVersions.length > 0 && !parsed.confirmDuplicate) {
      const matches: DuplicateChecksumMatchDTO[] = duplicateVersions.map((dv) => ({
        documentId: dv.document.id,
        title: dv.document.title,
        documentType: dv.document.documentType,
        matterId: dv.document.matterId,
        matterFileCode: dv.document.matter?.fileCode ?? null,
        partyId: dv.document.partyId,
        partyName: dv.document.party?.name ?? null,
        versionId: dv.id,
        originalFilename: dv.originalFilename,
        createdAt: dv.createdAt.toISOString(),
      }));
      const reverted = await db.uploadAttempt
        .updateMany({
          where: { id: attempt.id, status: 'VALIDATING' },
          data: { status: 'UPLOADED' },
        })
        .catch(() => ({ count: 0 }));
      statusFinalizedOrReverted = reverted.count > 0;
      throw new DuplicateChecksumWarningError(matches, inspected.sha256);
    }

    const inlinePreviewSafe =
      inspected.detectedMime === 'application/pdf' ? !hasActivePdfFeatures(rawBytes) : true;
    const titleNormalized = normalizeArabicText(attempt.title);
    let tentativeVersionNumber = 1;
    if (!isVersionUpload) {
      readyKey = storage.generateReadyKey(documentId, 1, inspected.extension, now);
      // Promote the exact validated buffer in memory into private ready/ storage inside try/catch
      await storage.writeReadyBytes(readyKey, rawBytes);
    } else {
      if (attempt.documentId == null) {
        throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
      }
      if (attempt.expectedDocumentVersion == null) {
        throw new DocumentValidationError(
          'رقم إصدار المستند المتوقع مفقود في محاولة رفع النسخة.'
        );
      }
      const targetDoc = await db.document.findUnique({
        where: { id: documentId },
        include: {
          matter: { select: { id: true, status: true, archivedAt: true } },
          party: { select: { id: true, archivedAt: true } },
          proceeding: { select: { id: true, archivedAt: true } },
          hearing: {
            select: {
              id: true,
              proceeding: { select: { id: true, archivedAt: true } },
            },
          },
        },
      });
      if (!targetDoc) {
        throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
      }
      if (targetDoc.archivedAt !== null) {
        throw new DocumentValidationError('لا يمكن إضافة نسخة جديدة لمستند مؤرشف.');
      }
      if (targetDoc.matterId) {
        if (!targetDoc.matter) {
          throw new DocumentNotFoundError('ملف القضية المرتبط بالمستند غير موجود.');
        }
        if (targetDoc.matter.archivedAt !== null || targetDoc.matter.status === 'ARCHIVED') {
          throw new DocumentValidationError('لا يمكن إضافة نسخة جديدة لمستند في ملف قضية مؤرشف.');
        }
        if (targetDoc.proceedingId) {
          if (!targetDoc.proceeding) {
            throw new DocumentNotFoundError('القيد القضائي المرتبط بالمستند غير موجود.');
          }
          if (targetDoc.proceeding.archivedAt !== null) {
            throw new DocumentValidationError('لا يمكن إضافة نسخة جديدة لمستند في قيد قضائي مؤرشف.');
          }
        } else if (targetDoc.hearingId) {
          if (!targetDoc.hearing) {
            throw new DocumentNotFoundError('الجلسة المرتبطة بالمستند غير موجودة.');
          }
          if (targetDoc.hearing.proceeding.archivedAt !== null) {
            throw new DocumentValidationError('لا يمكن إضافة نسخة جديدة لمستند في قيد قضائي مؤرشف.');
          }
        }
      } else if (targetDoc.partyId) {
        if (!targetDoc.party) {
          throw new DocumentNotFoundError('الطرف المرتبط بالمستند غير موجود.');
        }
        if (targetDoc.party.archivedAt !== null) {
          throw new DocumentValidationError('لا يمكن إضافة نسخة جديدة لمستند تابع لطرف مؤرشف.');
        }
      }
      if (targetDoc.version !== attempt.expectedDocumentVersion) {
        throw new ConcurrencyConflictError(
          'تم تعديل حالة المستند من جلسة أخرى قبل اعتماد النسخة الجديدة. يرجى إعادة المحاولة.'
        );
      }

      const maxVersionAgg = await db.documentVersion.aggregate({
        where: { documentId: targetDoc.id },
        _max: { versionNumber: true },
      });
      tentativeVersionNumber = (maxVersionAgg._max.versionNumber ?? 0) + 1;
      const versionReadyKey = storage.generateReadyKey(
        targetDoc.id,
        tentativeVersionNumber,
        inspected.extension,
        now
      );
      readyKey = versionReadyKey;
      // Write candidate bytes before opening the DB transaction so fsync never holds row locks.
      await storage.writeReadyBytes(versionReadyKey, rawBytes);
    }
    rawBytes = null;

    const txResult = await runWithIdempotencyRetry(
      async () =>
        await db.$transaction(async (tx) => {
          const claim = await claimIdempotencyKey(tx, {
            actorId: actor.id,
            commandType: 'finalizeDocumentUpload',
            key: idemKey,
            payload: payloadForIdempotency,
          });

          if (claim.isReplay && claim.resultId) {
            return {
              isReplay: true,
              documentId: claim.resultId,
              quarantineKey: attempt.quarantineKey,
            };
          }

          const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "upload_attempt" WHERE "id" = ${attempt.id} FOR UPDATE
          `;
          if (lockedRows.length === 0) {
            ownsValidatingClaim = false;
            throw new DocumentNotFoundError('محاولة الرفع غير موجودة.');
          }

          const lockedAttempt = await tx.uploadAttempt.findUniqueOrThrow({
            where: { id: attempt.id },
          });
          if (lockedAttempt.status === 'FINALIZED') {
            ownsValidatingClaim = false;
            throw new ConcurrencyConflictError('تم اعتماد محاولة الرفع هذه مسبقاً.');
          }
          if (lockedAttempt.status === 'REJECTED') {
            ownsValidatingClaim = false;
            throw new DocumentValidationError('تم رفض محاولة الرفع ولا يمكن اعتمادها.');
          }
          if (lockedAttempt.status !== 'VALIDATING') {
            ownsValidatingClaim = false;
            throw new ConcurrencyConflictError('تغيرت حالة محاولة الرفع أثناء الاعتماد.');
          }
          if (lockedAttempt.quarantineKey !== attempt.quarantineKey) {
            ownsValidatingClaim = false;
            throw new ConcurrencyConflictError('تغيرت بيانات محاولة الرفع أثناء المعالجة.');
          }
          if (!lockedAttempt.sha256 || lockedAttempt.sha256 !== inspected.sha256) {
            throw new DocumentValidationError('بصمة الملف تغيرت أثناء المعالجة.');
          }

          if (lockedAttempt.documentId != null || lockedAttempt.expectedDocumentVersion != null) {
            if (lockedAttempt.documentId == null) {
              throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
            }
            const lockedDoc = await lockActiveDocumentForMutation(tx, lockedAttempt.documentId);

            if (lockedAttempt.expectedDocumentVersion == null) {
              throw new DocumentValidationError(
                'رقم إصدار المستند المتوقع مفقود في محاولة رفع النسخة.'
              );
            }
            if (lockedDoc.version !== lockedAttempt.expectedDocumentVersion) {
              throw new ConcurrencyConflictError(
                'تم تعديل حالة المستند من جلسة أخرى قبل اعتماد النسخة الجديدة. يرجى إعادة المحاولة.'
              );
            }

            const maxVersionAgg = await tx.documentVersion.aggregate({
              where: { documentId: lockedDoc.id },
              _max: { versionNumber: true },
            });
            const nextVersionNumber = (maxVersionAgg._max.versionNumber ?? 0) + 1;
            if (nextVersionNumber !== tentativeVersionNumber) {
              throw new ConcurrencyConflictError(
                'تم تسجيل إصدار أحدث للمستند بالتزامن. يرجى إعادة المحاولة.'
              );
            }
            const versionReadyKey = readyKey!;

            await tx.documentVersion.create({
              data: {
                id: versionId,
                documentId: lockedDoc.id,
                versionNumber: nextVersionNumber,
                objectKey: versionReadyKey,
                originalFilename: inspected.displayFilename,
                declaredMime: inspected.declaredMime,
                detectedMime: inspected.detectedMime,
                sizeBytes: inspected.sizeBytes,
                sha256: inspected.sha256,
                uploadStatus: 'READY',
                scanStatus: scanPolicy.scanStatus,
                scanPolicyCode: scanPolicy.policyCode,
                scanPolicyVersion: scanPolicy.policyVersion,
                scanCheckedAt: scanPolicy.checkedAt,
                inlinePreviewSafe,
                createdById: actor.id,
              },
            });

            await tx.document.update({
              where: { id: lockedDoc.id },
              data: {
                currentVersionId: versionId,
                version: { increment: 1 },
                updatedById: actor.id,
              },
            });

            await tx.uploadAttempt.update({
              where: { id: lockedAttempt.id },
              data: {
                status: 'FINALIZED',
                documentId: lockedDoc.id,
                targetDocumentVersionId: versionId,
                bytesWritten: inspected.sizeBytes,
                sha256: inspected.sha256,
                finalizedAt: now,
                failureReason: null,
              },
            });

            await recordAuditEvent(tx, {
              userId: actor.id,
              action: 'ADD_DOCUMENT_VERSION',
              entityType: 'Document',
              entityId: lockedDoc.id,
              changedFields: {
                versionId,
                versionNumber: nextVersionNumber,
                previousVersionId: lockedDoc.currentVersionId,
                previousDocumentVersion: lockedDoc.version,
                newDocumentVersion: lockedDoc.version + 1,
                originalFilename: inspected.displayFilename,
                detectedMime: inspected.detectedMime,
                sizeBytes: inspected.sizeBytes,
                sha256: inspected.sha256,
                uploadStatus: 'READY',
                scanStatus: scanPolicy.scanStatus,
                scanPolicyCode: scanPolicy.policyCode,
                scanPolicyVersion: scanPolicy.policyVersion,
                duplicateConfirmed: parsed.confirmDuplicate,
                duplicateMatchCount: duplicateVersions.length,
              },
            });

            await completeIdempotencyKey(tx, {
              actorId: actor.id,
              commandType: 'finalizeDocumentUpload',
              key: idemKey,
              resultType: 'Document',
              resultId: lockedDoc.id,
              resultPayload: {
                documentId: lockedDoc.id,
                versionId,
                versionNumber: nextVersionNumber,
                sha256: inspected.sha256,
                scanStatus: scanPolicy.scanStatus,
                scanPolicyCode: scanPolicy.policyCode,
              },
            });

            if (options?.simulateDbFailure) {
              throw new Error('SIMULATED_DB_FINALIZATION_FAILURE');
            }
            if (options?.beforeCommit) {
              await options.beforeCommit(tx);
            }

            return {
              isReplay: false,
              documentId: lockedDoc.id,
              quarantineKey: lockedAttempt.quarantineKey,
            };
          }

          let finalProceedingId = lockedAttempt.proceedingId;
          if (!finalProceedingId && lockedAttempt.hearingId) {
            const h = await tx.hearing.findUnique({
              where: { id: lockedAttempt.hearingId },
              select: { proceedingId: true },
            });
            if (h?.proceedingId) {
              finalProceedingId = h.proceedingId;
            }
          }

          // Re-validate and lock parent links inside the DB transaction (matter -> proceeding)
          await assertValidParentLinks(
            tx,
            {
              matterId: lockedAttempt.matterId,
              partyId: lockedAttempt.partyId,
              proceedingId: finalProceedingId,
              hearingId: lockedAttempt.hearingId,
            },
            { lockParents: true }
          );

          await tx.document.create({
            data: {
              id: documentId,
              matterId: lockedAttempt.matterId,
              partyId: lockedAttempt.partyId,
              proceedingId: finalProceedingId,
              hearingId: lockedAttempt.hearingId,
              title: lockedAttempt.title,
              titleNormalized,
              documentType: lockedAttempt.documentType,
              documentDate: lockedAttempt.documentDate,
              description: lockedAttempt.description,
              tags: lockedAttempt.tags,
              tagsNormalized: Array.from(
                new Set(lockedAttempt.tags.map((t) => normalizeArabicText(t)).filter(Boolean))
              ),
              originalLocation: lockedAttempt.originalLocation,
              originalPresent: lockedAttempt.originalPresent,
              sensitivity: lockedAttempt.sensitivity,
              currentVersionId: null,
              version: 1,
              createdById: actor.id,
              updatedById: actor.id,
            },
          });

          await tx.documentVersion.create({
            data: {
              id: versionId,
              documentId,
              versionNumber: 1,
              objectKey: readyKey!,
              originalFilename: inspected.displayFilename,
              declaredMime: inspected.declaredMime,
              detectedMime: inspected.detectedMime,
              sizeBytes: inspected.sizeBytes,
              sha256: inspected.sha256,
              uploadStatus: 'READY',
              scanStatus: scanPolicy.scanStatus,
              scanPolicyCode: scanPolicy.policyCode,
              scanPolicyVersion: scanPolicy.policyVersion,
              scanCheckedAt: scanPolicy.checkedAt,
              inlinePreviewSafe,
              createdById: actor.id,
            },
          });

          await tx.document.update({
            where: { id: documentId },
            data: { currentVersionId: versionId },
          });

          await tx.uploadAttempt.update({
            where: { id: lockedAttempt.id },
            data: {
              status: 'FINALIZED',
              documentId,
              targetDocumentVersionId: versionId,
              bytesWritten: inspected.sizeBytes,
              sha256: inspected.sha256,
              finalizedAt: now,
              failureReason: null,
            },
          });

          await recordAuditEvent(tx, {
            userId: actor.id,
            action: 'CREATE_DOCUMENT',
            entityType: 'Document',
            entityId: documentId,
            changedFields: {
              versionId,
              versionNumber: 1,
              matterId: lockedAttempt.matterId,
              partyId: lockedAttempt.partyId,
              proceedingId: finalProceedingId,
              hearingId: lockedAttempt.hearingId,
              documentType: lockedAttempt.documentType,
              originalFilename: inspected.displayFilename,
              detectedMime: inspected.detectedMime,
              sizeBytes: inspected.sizeBytes,
              sha256: inspected.sha256,
              uploadStatus: 'READY',
              scanStatus: scanPolicy.scanStatus,
              scanPolicyCode: scanPolicy.policyCode,
              scanPolicyVersion: scanPolicy.policyVersion,
              duplicateConfirmed: parsed.confirmDuplicate,
              duplicateMatchCount: duplicateVersions.length,
            },
          });

          await completeIdempotencyKey(tx, {
            actorId: actor.id,
            commandType: 'finalizeDocumentUpload',
            key: idemKey,
            resultType: 'Document',
            resultId: documentId,
            resultPayload: {
              documentId,
              versionId,
              sha256: inspected.sha256,
              scanStatus: scanPolicy.scanStatus,
              scanPolicyCode: scanPolicy.policyCode,
            },
          });

          if (options?.simulateDbFailure) {
            throw new Error('SIMULATED_DB_FINALIZATION_FAILURE');
          }
          if (options?.beforeCommit) {
            await options.beforeCommit(tx);
          }

          return { isReplay: false, documentId, quarantineKey: lockedAttempt.quarantineKey };
        }),
      async () => {
        const resolved = await resolveConcurrentIdempotency(db, {
          actorId: actor.id,
          commandType: 'finalizeDocumentUpload',
          key: idemKey,
          payload: payloadForIdempotency,
        });
        if (!resolved || !resolved.resultId) return { resolved: false };
        return {
          resolved: true,
          value: {
            isReplay: true,
            documentId: resolved.resultId,
            quarantineKey: attempt.quarantineKey,
          },
        };
      }
    );

    statusFinalizedOrReverted = true;

    // Committed: from here no failure may delete the ready/ file this transaction (or its replay winner) owns.
    const promotedReadyKey = readyKey;
    readyKey = null;
    if (txResult.isReplay) {
      if (promotedReadyKey) {
        await storage.deleteReady(promotedReadyKey).catch(() => false);
      }
    } else {
      if (inspected.detectedMime === 'application/pdf') {
        setCachedActivePdfFeatures(versionId, inspected.sha256, !inlinePreviewSafe);
      }
      await storage.deleteQuarantine(txResult.quarantineKey).catch(() => false);
    }

    const committedDoc = await db.document.findUniqueOrThrow({
      where: { id: txResult.documentId },
      include: documentInclude,
    });
    return mapDocumentToDTO(committedDoc);
  } catch (err) {
    if (readyKey) {
      // Only remove the promoted ready/ object if no committed DocumentVersion owns it.
      const committedOwner = await db.documentVersion
        .findFirst({ where: { objectKey: readyKey }, select: { id: true } })
        .catch(() => ({ id: 'unknown' }));
      if (!committedOwner) {
        await storage.deleteReady(readyKey).catch(() => false);
      }
    }

    if (!statusFinalizedOrReverted && ownsValidatingClaim) {
      // Idempotency conflicts say nothing about the bytes: return the attempt to UPLOADED so the caller can retry.
      const retryable =
        err instanceof IdempotencyPayloadMismatchError ||
        err instanceof IdempotencyConcurrentConflictError;
      // Stale expectedDocumentVersion / missing or archived parents cannot succeed on retry.
      const terminalRejected =
        err instanceof ConcurrencyConflictError ||
        err instanceof DocumentNotFoundError ||
        err instanceof CrossMatterLinkForbiddenError ||
        err instanceof DocumentValidationError;
      const safeReason = toSafeFailureReason(err);
      const updatedCount = await db
        .$transaction(async (tx) => {
          const res = await tx.uploadAttempt.updateMany({
            where: { id: attempt.id, status: 'VALIDATING' },
            data: retryable
              ? { status: 'UPLOADED' }
              : {
                  status: terminalRejected ? 'REJECTED' : 'FAILED',
                  failureReason: safeReason,
                },
          });
          if (res.count === 0) {
            return 0;
          }
          if (terminalRejected) {
            await recordAuditEvent(tx, {
              userId: actor.id,
              action: 'REJECT_DOCUMENT_UPLOAD',
              entityType: 'UploadAttempt',
              entityId: attempt.id,
              changedFields: {
                status: 'REJECTED',
                documentId: attempt.documentId ?? null,
                failureReason: safeReason,
              },
              reason: safeReason,
            });
          }
          return res.count;
        })
        .catch(() => 0);
      if (terminalRejected && updatedCount > 0) {
        await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
      }
    }

    throw err;
  } finally {
    const inFlight = inFlightFinalizeKeys.get(attemptId);
    if (inFlight?.actorId === actor.id && inFlight?.idemKey === idemKey) {
      inFlightFinalizeKeys.delete(attemptId);
    }
  }
}

export async function authorizeDownload(
  actor: Actor,
  documentId: string,
  versionId?: string,
  options?: AuthorizeDownloadOptions
): Promise<AuthorizedDownloadResult> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const validDocId = assertUuidOrThrow(documentId, 'المستند');
  const validVersionId = versionId ? assertUuidOrThrow(versionId, 'نسخة المستند') : undefined;

  const db = getDb(options);
  const storage = getStorage(options);

  const doc = await db.document.findUnique({
    where: { id: validDocId },
    include: {
      ...documentListInclude,
      ...(validVersionId ? { versions: { where: { id: validVersionId } } } : {}),
    },
  });

  if (!doc) {
    throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
  }

  let targetVersion: DocumentVersionRow | null = null;
  if (validVersionId) {
    const requestedVersions = 'versions' in doc && Array.isArray(doc.versions) ? doc.versions : [];
    targetVersion = requestedVersions[0] ?? null;
    if (!targetVersion) {
      throw new DocumentNotFoundError('نسخة المستند المطلوبة غير موجودة.');
    }
  } else {
    if (!doc.currentVersion) {
      throw new DocumentNotReadyError(
        'المستند غير جاهز للعرض أو التحميل بعد (لم تكتمل مرحلة التحقق والاعتماد).'
      );
    }
    targetVersion = doc.currentVersion;
  }

  const isScanApproved =
    targetVersion.scanStatus === 'NOT_SCANNED_POLICY' ||
    targetVersion.scanStatus === 'CLEAN';

  if (targetVersion.uploadStatus !== 'READY' || !isScanApproved) {
    throw new DocumentNotReadyError(
      'المستند غير جاهز للعرض أو التحميل بعد (لم تكتمل مرحلة التحقق والاعتماد).'
    );
  }

  const openedFile = await storage.openReadyHandle(targetVersion.objectKey);

  try {
    if (openedFile.sizeBytes <= 0 || openedFile.sizeBytes !== targetVersion.sizeBytes) {
      throw new DocumentNotFoundError('تعذر العثور على ملف المستند في التخزين الخاص أو عدم تطابق حجمه.');
    }

    const detectedMime = targetVersion.detectedMime ?? 'application/octet-stream';
    const isSafePreviewMime = (ALLOWED_DOCUMENT_MIMES as readonly string[]).includes(detectedMime);
    const requestedDisposition = options?.disposition === 'inline' ? 'inline' : 'attachment';
    let effectiveDisposition: 'inline' | 'attachment' =
      requestedDisposition === 'inline' && isSafePreviewMime ? 'inline' : 'attachment';

    if (effectiveDisposition === 'inline' && detectedMime === 'application/pdf') {
      if (targetVersion.inlinePreviewSafe === false) {
        effectiveDisposition = 'attachment';
      } else if (targetVersion.inlinePreviewSafe == null) {
        const cachedActive = targetVersion.sha256
          ? getCachedActivePdfFeatures(targetVersion.id, targetVersion.sha256)
          : undefined;
        if (cachedActive !== undefined) {
          targetVersion.inlinePreviewSafe = !cachedActive;
          if (doc.currentVersion && doc.currentVersion.id === targetVersion.id) {
            doc.currentVersion.inlinePreviewSafe = targetVersion.inlinePreviewSafe;
          }
          if (cachedActive) {
            effectiveDisposition = 'attachment';
          }
        } else {
          const pdfBytes = await openedFile.readBytesForInspection();
          if (pdfBytes.byteLength !== openedFile.sizeBytes) {
            throw new DocumentNotFoundError(
              'تعذر العثور على ملف المستند في التخزين الخاص أو عدم تطابق حجمه.'
            );
          }
          const hasActive = hasActivePdfFeatures(pdfBytes);
          if (targetVersion.sha256) {
            setCachedActivePdfFeatures(targetVersion.id, targetVersion.sha256, hasActive);
          }
          await db.documentVersion
            .updateMany({
              where: { id: targetVersion.id, inlinePreviewSafe: null },
              data: { inlinePreviewSafe: !hasActive },
            })
            .catch(() => {});
          targetVersion.inlinePreviewSafe = !hasActive;
          if (doc.currentVersion && doc.currentVersion.id === targetVersion.id) {
            doc.currentVersion.inlinePreviewSafe = targetVersion.inlinePreviewSafe;
          }
          if (hasActive) {
            effectiveDisposition = 'attachment';
          }
        }
      }
    }

    await db.auditEvent.create({
      data: {
        userId: actor.id,
        action: 'DOWNLOAD_DOCUMENT',
        entityType: 'Document',
        entityId: doc.id,
        changedFields: sanitizeAuditPayload({
          versionId: targetVersion.id,
          versionNumber: targetVersion.versionNumber,
          disposition: effectiveDisposition,
          detectedMime,
          sizeBytes: targetVersion.sizeBytes,
          scanStatus: targetVersion.scanStatus,
          scanPolicyCode: targetVersion.scanPolicyCode,
        }),
        requestId: options?.requestId ?? null,
      },
    });

    const isInline = effectiveDisposition === 'inline';
    const isInlinePdf = isInline && detectedMime === 'application/pdf';
    const contentSecurityPolicy = isInlinePdf
      ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
      : isInline
        ? "default-src 'none'; sandbox; frame-ancestors 'self'"
        : "default-src 'none'; sandbox; frame-ancestors 'none'";

    const headers: Record<string, string> = {
      'Content-Type': detectedMime,
      'Content-Length': String(openedFile.sizeBytes),
      'Content-Disposition': buildContentDisposition(
        effectiveDisposition,
        targetVersion.originalFilename
      ),
      'Accept-Ranges': 'none',
      'Cache-Control': 'private, no-store, max-age=0',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': isInline ? 'SAMEORIGIN' : 'DENY',
      'Content-Security-Policy': contentSecurityPolicy,
    };

    return {
      document: mapDocumentToDTO(doc, false),
      version: mapVersionToDTO(targetVersion),
      headers,
      openStream: async () => openedFile.createStream(),
      readBytes: async () => await openedFile.readBytes(),
      close: () => openedFile.close(),
    };
  } catch (err) {
    await openedFile.close().catch(() => {});
    throw err;
  }
}

export async function listDocuments(
  actor: Actor,
  params: ListDocumentsParams = {},
  options?: DocumentServiceOptions
): Promise<ListDocumentsResult> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const parsed = parseOrThrow(listDocumentsSchema, params, 'معايير البحث في المستندات غير صالحة.');
  const db = getDb(options);

  const normalizedQuery = parsed.q ? normalizeArabicText(parsed.q) : '';

  if (parsed.q?.trim() && !normalizedQuery) {
    return {
      documents: [],
      total: 0,
      page: 1,
      totalPages: 1,
      limit: parsed.limit,
    };
  }

  const andClauses: Prisma.DocumentWhereInput[] = [];
  if (parsed.decisionForHearingId) {
    assertActorAuthorized(actor, 'READ_CLIENT_DATA');
    if (!parsed.matterId || parsed.includeArchived) {
      throw new DocumentValidationError('يجب تحديد ملف القضية واستبعاد المستندات المؤرشفة.');
    }
    const hearing = await db.hearing.findFirst({
      where: {
        id: parsed.decisionForHearingId,
        trashedAt: null,
        proceeding: {
          matterId: parsed.matterId, archivedAt: null, trashedAt: null,
          matter: { archivedAt: null, trashedAt: null, status: { not: 'ARCHIVED' } },
        },
      },
      select: { proceedingId: true },
    });
    if (!hearing) throw new DocumentValidationError('الجلسة غير متاحة في هذا الملف.');
    // Filter before counting and paging so unrelated documents never displace decisions.
    andClauses.push(
      { currentVersion: { is: { uploadStatus: 'READY', scanStatus: { in: ['CLEAN', 'NOT_SCANNED_POLICY'] } } } },
      { OR: [{ proceedingId: null }, { proceedingId: hearing.proceedingId }] },
      { OR: [{ hearingId: null }, { hearingId: parsed.decisionForHearingId }] },
    );
  }
  if (!parsed.includeArchived) {
    andClauses.push({
      archivedAt: null,
      AND: [
        { OR: [{ matterId: null }, { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } }] },
        { OR: [{ partyId: null }, { party: { archivedAt: null } }] },
        { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
        { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
      ],
    });
  }

  if (parsed.proceedingId) {
    andClauses.push({
      OR: [
        { proceedingId: parsed.proceedingId },
        { hearing: { proceedingId: parsed.proceedingId } },
      ],
    });
  }

  if (normalizedQuery) {
    const trimmedRaw = parsed.q!.trim();
    const digitNormalizedRaw = normalizeArabicDigits(trimmedRaw);
    andClauses.push({
      OR: [
        { titleNormalized: { contains: normalizedQuery } },
        {
          currentVersion: {
            is: {
              originalFilename: { contains: trimmedRaw, mode: 'insensitive' },
            },
          },
        },
        ...(digitNormalizedRaw && digitNormalizedRaw !== trimmedRaw
          ? [
              {
                currentVersion: {
                  is: {
                    originalFilename: { contains: digitNormalizedRaw, mode: 'insensitive' as const },
                  },
                },
              },
            ]
          : []),
      ],
    });
  }

  const where: Prisma.DocumentWhereInput = {
    ...(andClauses.length > 0 ? { AND: andClauses } : {}),
    ...(parsed.matterId ? { matterId: parsed.matterId } : {}),
    ...(parsed.partyId ? { partyId: parsed.partyId } : {}),
    ...(parsed.hearingId ? { hearingId: parsed.hearingId } : {}),
    ...(parsed.documentType ? { documentType: parsed.documentType } : {}),
  };

  const total = await db.document.count({ where });
  const totalPages = Math.max(1, Math.min(1000, Math.ceil(total / parsed.limit)));
  const page = Math.min(parsed.page, totalPages);
  const skip = (page - 1) * parsed.limit;
  const rows = await db.document.findMany({
    where,
    include: documentListInclude,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    skip,
    take: parsed.limit,
  });

  return {
    documents: rows.map((row) => mapDocumentToDTO(row, false)),
    total,
    page,
    totalPages,
    limit: parsed.limit,
  };
}

/**
 * Fetches linkable ready documents for a party's POA selector in one indexed query
 * (documents directly attached to the party OR to active matters where the party is CLIENT).
 */
export async function listPartyLinkableDocuments(
  actor: Actor,
  partyId: string,
  options?: DocumentServiceOptions
): Promise<LinkableDocumentSummary[]> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const validPartyId = assertUuidOrThrow(partyId, 'الطرف');
  const db = getDb(options);

  const rows = await db.document.findMany({
    where: {
      archivedAt: null,
      currentVersionId: { not: null },
      currentVersion: {
        is: {
          uploadStatus: 'READY',
          scanStatus: { in: ['NOT_SCANNED_POLICY', 'CLEAN'] },
        },
      },
      AND: [
        { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
        { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
        { OR: [{ partyId: null }, { party: { archivedAt: null } }] },
      ],
      OR: [
        {
          partyId: validPartyId,
          party: { archivedAt: null },
        },
        {
          matter: {
            archivedAt: null,
            status: { not: 'ARCHIVED' },
            parties: { some: { partyId: validPartyId, role: 'CLIENT', party: { archivedAt: null } } },
          },
        },
      ],
    },
    select: {
      id: true,
      title: true,
      documentType: true,
      currentVersionId: true,
      proceedingId: true,
      hearingId: true,
      currentVersion: {
        select: {
          scanStatus: true,
        },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: 200,
  });

  return rows.flatMap((doc) =>
    doc.currentVersionId && doc.currentVersion
      ? [
          {
            id: doc.id,
            title: doc.title,
            documentType: doc.documentType,
            currentVersionId: doc.currentVersionId,
            scanStatus: doc.currentVersion.scanStatus,
            scanStatusLabel: getScanStatusLabel(doc.currentVersion.scanStatus),
            proceedingId: doc.proceedingId,
            hearingId: doc.hearingId,
          },
        ]
      : []
  );
}

export async function getDocumentDetail(
  actor: Actor,
  documentId: string,
  options?: DocumentServiceOptions
): Promise<DocumentDetailDTO> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const validDocId = assertUuidOrThrow(documentId, 'المستند');
  const db = getDb(options);

  const doc = await db.document.findUnique({
    where: { id: validDocId },
    include: documentInclude,
  });

  if (!doc) {
    throw new DocumentNotFoundError('المستند المطلوب غير موجود.');
  }

  const dto = mapDocumentToDTO(doc, true) as DocumentDetailDTO;
  const seenVersionIds = new Set<string>();
  const candidatePdfVersions = [
    ...(Array.isArray(doc.versions) ? doc.versions : []),
    ...(doc.currentVersion ? [doc.currentVersion] : []),
  ].filter((version) => {
    if (seenVersionIds.has(version.id)) return false;
    seenVersionIds.add(version.id);
    return (
      version.detectedMime === 'application/pdf' &&
      version.inlinePreviewSafe == null &&
      version.uploadStatus === 'READY'
    );
  });

  for (const cv of candidatePdfVersions) {
    let resolvedSafe: boolean | null = null;
    const cachedActive = cv.sha256 ? getCachedActivePdfFeatures(cv.id, cv.sha256) : undefined;
    if (cachedActive !== undefined) {
      resolvedSafe = !cachedActive;
    } else {
      const storage = getStorage(options);
      try {
        const openedFile = await storage.openReadyHandle(cv.objectKey);
        try {
          if (openedFile.sizeBytes > 0 && openedFile.sizeBytes === cv.sizeBytes) {
            const pdfBytes = await openedFile.readBytesForInspection();
            if (pdfBytes.byteLength === openedFile.sizeBytes) {
              const hasActive = hasActivePdfFeatures(pdfBytes);
              if (cv.sha256) {
                setCachedActivePdfFeatures(cv.id, cv.sha256, hasActive);
              }
              resolvedSafe = !hasActive;
            }
          }
        } finally {
          await openedFile.close().catch(() => {});
        }
      } catch {
        // Leave null on storage read error; authorizeDownload still enforces attachment fallback.
      }
    }
    if (resolvedSafe !== null) {
      if (dto.currentVersion?.id === cv.id) {
        dto.currentVersion.inlinePreviewSafe = resolvedSafe;
      }
      if (Array.isArray(dto.versions)) {
        for (const ver of dto.versions) {
          if (ver.id === cv.id) {
            ver.inlinePreviewSafe = resolvedSafe;
          }
        }
      }
      await db.documentVersion
        .updateMany({
          where: { id: cv.id, inlinePreviewSafe: null },
          data: { inlinePreviewSafe: resolvedSafe },
        })
        .catch(() => {});
    }
  }
  return dto;
}

export async function getDocument(
  actor: Actor,
  documentId: string,
  options?: DocumentServiceOptions
): Promise<DocumentDetailDTO> {
  return await getDocumentDetail(actor, documentId, options);
}

export async function updateDocumentMetadata(
  actor: Actor,
  input: UpdateDocumentMetadataInput,
  options?: DocumentServiceOptions
): Promise<DocumentDetailDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const parsed = parseOrThrow(
    updateDocumentMetadataSchema,
    input,
    'بيانات تحديث المستند غير صالحة.'
  );

  let titleNormalized: string | undefined;
  if (parsed.title !== undefined) {
    titleNormalized = normalizeArabicText(parsed.title);
    if (!titleNormalized) {
      throw new DocumentValidationError('عنوان المستند يجب أن يحتوي على أحرف أو أرقام صالحة.', {
        title: 'عنوان المستند غير صالح للبحث',
      });
    }
  }

  const documentDate =
    parsed.documentDate === undefined
      ? undefined
      : parseCalendarDateToUtcDate(parsed.documentDate);
  const description =
    parsed.description === undefined ? undefined : parsed.description || null;
  const originalLocation =
    parsed.originalLocation === undefined ? undefined : parsed.originalLocation || null;
  const tags =
    parsed.tags === undefined
      ? undefined
      : Array.from(new Set(parsed.tags.map((t) => t.trim()).filter(Boolean)));

  const db = getDb(options);
  const payloadForIdempotency = {
    documentId: parsed.documentId,
    expectedVersion: parsed.expectedVersion,
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    ...(parsed.documentType !== undefined ? { documentType: parsed.documentType } : {}),
    ...(parsed.documentDate !== undefined ? { documentDate: parsed.documentDate } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(originalLocation !== undefined ? { originalLocation } : {}),
    ...(parsed.originalPresent !== undefined ? { originalPresent: parsed.originalPresent } : {}),
    ...(parsed.sensitivity !== undefined ? { sensitivity: parsed.sensitivity } : {}),
  };

  const updatedDocId = await runWithIdempotencyRetry(
    async () =>
      await db.$transaction(async (tx) => {
        await assertWritesAllowedInTx(tx, { now: options?.now });
        const claim = await claimIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'updateDocumentMetadata',
          key: parsed.idempotencyKey,
          payload: payloadForIdempotency,
        });

        if (claim.isReplay && claim.resultId) {
          return claim.resultId;
        }

        const existing = await lockActiveDocumentForMutation(tx, parsed.documentId, {
          actionLabel: 'تعديل بيانات مستند',
          archivedDocumentMessage: 'لا يمكن تعديل بيانات مستند مؤرشف.',
        });
        if (existing.version !== parsed.expectedVersion) {
          throw new ConcurrencyConflictError(
            'تم تعديل بيانات المستند من جلسة أخرى. يرجى تحديث البيانات والمحاولة مجدداً.'
          );
        }

        const updateData: Prisma.DocumentUpdateManyMutationInput = {
          ...(parsed.title !== undefined ? { title: parsed.title, titleNormalized } : {}),
          ...(parsed.documentType !== undefined ? { documentType: parsed.documentType } : {}),
          ...(documentDate !== undefined ? { documentDate } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(tags !== undefined
            ? {
                tags,
                tagsNormalized: Array.from(
                  new Set(tags.map((t) => normalizeArabicText(t)).filter(Boolean))
                ),
              }
            : {}),
          ...(originalLocation !== undefined ? { originalLocation } : {}),
          ...(parsed.originalPresent !== undefined
            ? { originalPresent: parsed.originalPresent }
            : {}),
          ...(parsed.sensitivity !== undefined ? { sensitivity: parsed.sensitivity } : {}),
          version: { increment: 1 },
          updatedById: actor.id,
        };

        const updateRes = await tx.document.updateMany({
          where: { id: existing.id, version: parsed.expectedVersion },
          data: updateData,
        });
        if (updateRes.count !== 1) {
          throw new ConcurrencyConflictError(
            'تم تعديل بيانات المستند من جلسة أخرى. يرجى تحديث البيانات والمحاولة مجدداً.'
          );
        }

        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'UPDATE_DOCUMENT_METADATA',
          entityType: 'Document',
          entityId: existing.id,
          changedFields: {
            previousVersion: existing.version,
            newVersion: existing.version + 1,
            ...(parsed.title !== undefined
              ? { title: { before: existing.title, after: parsed.title } }
              : {}),
            ...(parsed.documentType !== undefined
              ? { documentType: { before: existing.documentType, after: parsed.documentType } }
              : {}),
            ...(documentDate !== undefined
              ? {
                  documentDate: {
                    before: formatUtcDateToIsoDate(existing.documentDate),
                    after: parsed.documentDate ?? null,
                  },
                }
              : {}),
            ...(description !== undefined
              ? { description: { before: existing.description, after: description } }
              : {}),
            ...(tags !== undefined ? { tags: { before: existing.tags, after: tags } } : {}),
            ...(originalLocation !== undefined
              ? { originalLocation: { before: existing.originalLocation, after: originalLocation } }
              : {}),
            ...(parsed.originalPresent !== undefined
              ? {
                  originalPresent: {
                    before: existing.originalPresent,
                    after: parsed.originalPresent,
                  },
                }
              : {}),
            ...(parsed.sensitivity !== undefined
              ? { sensitivity: { before: existing.sensitivity, after: parsed.sensitivity } }
              : {}),
          },
        });

        await completeIdempotencyKey(tx, {
          actorId: actor.id,
          commandType: 'updateDocumentMetadata',
          key: parsed.idempotencyKey,
          resultType: 'Document',
          resultId: existing.id,
          resultPayload: {
            documentId: existing.id,
            version: existing.version + 1,
          },
        });

        return existing.id;
      }),
    async () => {
      const resolved = await resolveConcurrentIdempotency(db, {
        actorId: actor.id,
        commandType: 'updateDocumentMetadata',
        key: parsed.idempotencyKey,
        payload: payloadForIdempotency,
      });
      if (!resolved || !resolved.resultId) return { resolved: false };
      return { resolved: true, value: resolved.resultId };
    }
  );

  const doc = await db.document.findUniqueOrThrow({
    where: { id: updatedDocId },
    include: documentInclude,
  });
  return mapDocumentToDTO(doc, true) as DocumentDetailDTO;
}

export async function assertLinkableDocument(
  tx: Prisma.TransactionClient,
  documentId: string,
  scope: DocumentLinkScope,
  options?: { allowExistingArchived?: boolean }
): Promise<LinkableDocumentSummary> {
  const validDocId = assertUuidOrThrow(documentId, 'المستند');
  const allowExistingArchived = options?.allowExistingArchived ?? false;
  if (scope.kind === 'MATTER') {
    assertUuidOrThrow(scope.matterId, 'ملف القضية');
    if (scope.proceedingId) {
      assertUuidOrThrow(scope.proceedingId, 'القيد القضائي');
    }
    if (scope.hearingId) {
      assertUuidOrThrow(scope.hearingId, 'الجلسة');
    }
  } else {
    assertUuidOrThrow(scope.partyId, 'الطرف');
  }

  const linkableInclude = {
    currentVersion: true,
    matter: { select: { id: true, status: true, archivedAt: true } },
    party: { select: { id: true, archivedAt: true } },
    proceeding: { select: { id: true, archivedAt: true } },
    hearing: {
      select: {
        id: true,
        proceedingId: true,
        proceeding: { select: { id: true, archivedAt: true } },
      },
    },
  } as const;

  // Verify scope ownership before locking so cross-matter/cross-principal checks fail fast without foreign locks.
  const preDoc = await tx.document.findUnique({
    where: { id: validDocId },
    include: linkableInclude,
  });
  if (!preDoc) {
    throw new DocumentNotFoundError('المستند المحدد غير موجود.');
  }

  let scopeProceedingId: string | null = null;
  if (scope.kind === 'MATTER') {
    if (preDoc.matterId !== scope.matterId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند لا يتبع ملف القضية المحدد.'
      );
    }
    scopeProceedingId = scope.proceedingId ?? null;
    if (!scopeProceedingId && scope.hearingId) {
      const scopeHearing = await tx.hearing.findUnique({
        where: { id: scope.hearingId },
        select: { proceedingId: true },
      });
      scopeProceedingId = scopeHearing?.proceedingId ?? null;
    }
    const preDocProceedingId = preDoc.proceedingId ?? preDoc.hearing?.proceedingId ?? null;
    if (preDocProceedingId && scopeProceedingId && preDocProceedingId !== scopeProceedingId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند مرتبط بقيد قضائي مختلف.'
      );
    }
    if (preDoc.hearingId && scope.hearingId && preDoc.hearingId !== scope.hearingId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند مرتبط بجلسة مختلفة.'
      );
    }
  } else if (preDoc.partyId !== scope.partyId) {
    if (preDoc.matterId === null) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند يخص طرفاً آخر بهذا التوكيل.'
      );
    }
    const clientLink = await tx.matterParty.findFirst({
      where: {
        matterId: preDoc.matterId,
        partyId: scope.partyId,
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

  await lockActiveDocumentForMutation(tx, validDocId, {
    actionLabel: 'ربط مستند',
    archivedDocumentMessage: 'لا يمكن ربط مستند مؤرشف.',
    allowArchived: allowExistingArchived,
  });

  const doc = await tx.document.findUnique({
    where: { id: validDocId },
    include: linkableInclude,
  });

  if (!doc) {
    throw new DocumentNotFoundError('المستند المحدد غير موجود.');
  }

  if (!allowExistingArchived) {
    if (doc.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن ربط مستند مؤرشف.');
    }
    if (doc.matter && (doc.matter.archivedAt !== null || doc.matter.status === 'ARCHIVED')) {
      throw new DocumentValidationError('لا يمكن ربط مستند تابع لملف قضية مؤرشف.');
    }
    if (doc.party && doc.party.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن ربط مستند تابع لطرف مؤرشف.');
    }
    if (doc.proceeding && doc.proceeding.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن ربط مستند تابع لقيد قضائي مؤرشف.');
    }
    if (doc.hearing?.proceeding && doc.hearing.proceeding.archivedAt !== null) {
      throw new DocumentValidationError('لا يمكن ربط مستند تابع لجلسة في قيد قضائي مؤرشف.');
    }
  }

  const ver = doc.currentVersion;
  const isScanApproved =
    ver !== null &&
    (ver.scanStatus === 'NOT_SCANNED_POLICY' || ver.scanStatus === 'CLEAN');

  if (!doc.currentVersionId || !ver || ver.uploadStatus !== 'READY' || !isScanApproved) {
    throw new DocumentNotReadyError(
      'المستند المحدد غير جاهز للربط بعد (لم تكتمل مرحلة التحقق والاعتماد).'
    );
  }

  if (scope.kind === 'MATTER') {
    if (doc.matterId !== scope.matterId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند لا يتبع ملف القضية المحدد.'
      );
    }
    const docProceedingId = doc.proceedingId ?? doc.hearing?.proceedingId ?? null;
    if (docProceedingId && scopeProceedingId && docProceedingId !== scopeProceedingId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند مرتبط بقيد قضائي مختلف.'
      );
    }
    if (doc.hearingId && scope.hearingId && doc.hearingId !== scope.hearingId) {
      throw new CrossMatterLinkForbiddenError(
        'لا يمكن ربط مستند مرتبط بجلسة مختلفة.'
      );
    }
  } else {
    if (doc.partyId !== scope.partyId) {
      if (doc.matterId === null) {
        throw new CrossMatterLinkForbiddenError(
          'لا يمكن ربط مستند يخص طرفاً آخر بهذا التوكيل.'
        );
      }
      const clientLink = await tx.matterParty.findFirst({
        where: {
          matterId: doc.matterId,
          partyId: scope.partyId,
          role: 'CLIENT',
          ...(allowExistingArchived
            ? {}
            : {
                matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
                party: { archivedAt: null },
              }),
        },
        select: { id: true },
      });
      if (!clientLink) {
        throw new CrossMatterLinkForbiddenError(
          'لا يمكن ربط هذا المستند بالتوكيل لأنه لا يتبع الموكل أو ملف قضية يمثله الموكل.'
        );
      }
    }
  }

  return {
    id: doc.id,
    title: doc.title,
    documentType: doc.documentType,
    proceedingId: doc.proceedingId ?? null,
    hearingId: doc.hearingId ?? null,
    currentVersionId: doc.currentVersionId,
    scanStatus: ver.scanStatus,
    scanStatusLabel: getScanStatusLabel(ver.scanStatus),
  };
}

export async function getUploadAttempt(
  actor: Actor,
  attemptId: string,
  options?: DocumentServiceOptions
): Promise<UploadAttemptDTO> {
  assertActorAuthorized(actor, 'READ_DOCUMENTS');
  const validAttemptId = assertUuidOrThrow(attemptId, 'محاولة الرفع');
  const db = getDb(options);

  const attempt = await db.uploadAttempt.findUnique({
    where: { id: validAttemptId },
  });

  if (!attempt) {
    throw new DocumentNotFoundError('محاولة الرفع غير موجودة.');
  }

  if (attempt.actorId !== actor.id && actor.role !== 'OWNER') {
    assertAuthorized(actor, 'MANAGE_SECURITY');
  }

  return mapUploadAttemptToDTO(attempt);
}

export async function cancelUploadAttempt(
  actor: Actor,
  attemptId: string,
  options?: DocumentServiceOptions
): Promise<{ attempt: UploadAttemptDTO; deletedQuarantine: boolean }> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  await assertWritesAllowed(options?.prismaOverride, { now: options?.now });
  const validAttemptId = assertUuidOrThrow(attemptId, 'محاولة الرفع');
  const db = getDb(options);
  const storage = getStorage(options);
  const now = options?.now ?? new Date();

  const txResult = await db.$transaction(async (tx) => {
    await assertWritesAllowedInTx(tx, { now });
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "upload_attempt" WHERE "id" = ${validAttemptId} FOR UPDATE
    `;
    if (lockedRows.length === 0) {
      throw new DocumentNotFoundError('محاولة الرفع غير موجودة.');
    }

    const attempt = await tx.uploadAttempt.findUniqueOrThrow({
      where: { id: validAttemptId },
    });

    if (attempt.actorId !== actor.id && actor.role !== 'OWNER') {
      assertAuthorized(actor, 'MANAGE_SECURITY');
    }

    if (attempt.status === 'EXPIRED' || attempt.status === 'REJECTED') {
      return { attempt, shouldDeleteQuarantine: false };
    }

    if (!OPEN_UPLOAD_STATUSES.includes(attempt.status)) {
      if (attempt.status === 'FINALIZED') {
        throw new ConcurrencyConflictError('تم اعتماد محاولة الرفع هذه بالفعل ولا يمكن إلغاؤها.');
      }
      throw new ConcurrencyConflictError('محاولة الرفع قيد التحقق والاعتماد حالياً، لا يمكن إلغاؤها.');
    }

    const updated = await tx.uploadAttempt.update({
      where: { id: attempt.id },
      data: {
        status: 'EXPIRED',
        failureReason: 'CANCELLED_BY_USER',
      },
    });

    await recordAuditEvent(tx, {
      userId: actor.id,
      action: 'CANCEL_DOCUMENT_UPLOAD',
      entityType: 'UploadAttempt',
      entityId: attempt.id,
      changedFields: {
        previousStatus: attempt.status,
        status: 'EXPIRED',
        documentId: attempt.documentId ?? null,
      },
      reason: 'CANCELLED_BY_USER',
    });

    return { attempt: updated, shouldDeleteQuarantine: true };
  });

  const deletedQuarantine = txResult.shouldDeleteQuarantine
    ? await storage.deleteQuarantine(txResult.attempt.quarantineKey).catch(() => false)
    : false;

  return {
    attempt: mapUploadAttemptToDTO(txResult.attempt),
    deletedQuarantine,
  };
}

function assertValidBackupId(backupId: string): string {
  if (typeof backupId !== 'string') {
    throw new DocumentValidationError('معرف النسخة الاحتياطية مطلوب.', {
      backupId: 'معرف النسخة الاحتياطية غير صالح',
    });
  }
  const trimmed = backupId.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new DocumentValidationError('معرف النسخة الاحتياطية غير صالح.', {
      backupId: 'معرف النسخة الاحتياطية مطلوب ولا يتجاوز 128 حرفاً',
    });
  }
  return trimmed;
}

function isRestoreModeEnabled(): boolean {
  return isRestoreModeEnvActive();
}

export async function pinDocumentVersionsForBackup(
  params: { backupId: string; documentVersionIds?: string[]; actor?: Actor },
  options?: DocumentServiceOptions
): Promise<PinDocumentVersionsResult> {
  if (params.actor !== undefined) {
    assertActorAuthorized(params.actor, 'MANAGE_OPERATIONS');
  }
  const backupId = assertValidBackupId(params.backupId);
  const requestedIds =
    params.documentVersionIds !== undefined
      ? Array.from(
          new Set(params.documentVersionIds.map((id) => assertUuidOrThrow(id, 'نسخة المستند')))
        )
      : undefined;

  if (isRestoreModeEnabled()) {
    throw new DocumentValidationError(
      'لا يمكن تعديل تثبيتات النسخ الاحتياطي أثناء تفعيل وضع الاستعادة (RESTORE_MODE).'
    );
  }

  const db = getDb(options);
  const now = options?.now ?? new Date();

  const targetIds = await db.$transaction(async (tx) => {
    const versionClient = tx.documentVersion;

    let resolvedIds: string[];
    if (requestedIds !== undefined) {
      if (requestedIds.length > 0) {
        const found = await versionClient.findMany({
          where: { id: { in: requestedIds } },
          select: { id: true },
        });
        if (found.length !== requestedIds.length) {
          throw new DocumentNotFoundError(
            'إحدى نسخ المستندات المطلوب تثبيتها للنسخة الاحتياطية غير موجودة.'
          );
        }
      }
      resolvedIds = requestedIds;
    } else {
      const activeVersions = await versionClient.findMany({
        where: {
          OR: [{ uploadStatus: 'READY' }, { currentForDocument: { isNot: null } }],
        },
        select: { id: true },
      });
      resolvedIds = activeVersions.map((v) => v.id);
    }

    if (resolvedIds.length > 0) {
      await tx.backupFilePin.createMany({
        data: resolvedIds.map((documentVersionId) => ({
          backupId,
          documentVersionId,
          pinnedAt: now,
          releasedAt: null,
        })),
        skipDuplicates: true,
      });

      await tx.backupFilePin.updateMany({
        where: {
          backupId,
          documentVersionId: { in: resolvedIds },
          releasedAt: { not: null },
        },
        data: {
          pinnedAt: now,
          releasedAt: null,
        },
      });
    }

    if (params.actor) {
      await recordAuditEvent(tx, {
        userId: params.actor.id,
        action: 'PIN_DOCUMENT_VERSIONS_FOR_BACKUP',
        entityType: 'BackupFilePin',
        entityId: backupId,
        changedFields: {
          backupId,
          pinnedCount: resolvedIds.length,
        },
      });
    }

    return resolvedIds;
  });

  return {
    backupId,
    pinnedCount: targetIds.length,
    documentVersionIds: targetIds,
  };
}

export async function releaseBackupFilePins(
  params: { backupId: string; releasedAt?: Date; actor?: Actor },
  options?: DocumentServiceOptions
): Promise<ReleaseBackupFilePinsResult> {
  if (params.actor !== undefined) {
    assertActorAuthorized(params.actor, 'MANAGE_OPERATIONS');
  }
  const backupId = assertValidBackupId(params.backupId);
  if (isRestoreModeEnabled()) {
    throw new DocumentValidationError(
      'لا يمكن تحرير تثبيتات النسخ الاحتياطي أثناء تفعيل وضع الاستعادة (RESTORE_MODE).'
    );
  }
  const db = getDb(options);
  const releasedAt = params.releasedAt ?? options?.now ?? new Date();

  const res = await db.$transaction(async (tx) => {
    const updated = await tx.backupFilePin.updateMany({
      where: {
        backupId,
        releasedAt: null,
      },
      data: { releasedAt },
    });

    if (params.actor) {
      await recordAuditEvent(tx, {
        userId: params.actor.id,
        action: 'RELEASE_BACKUP_FILE_PINS',
        entityType: 'BackupFilePin',
        entityId: backupId,
        changedFields: {
          backupId,
          releasedCount: updated.count,
          releasedAt: releasedAt.toISOString(),
        },
      });
    }
    return updated;
  });

  return {
    backupId,
    releasedCount: res.count,
    releasedAt: releasedAt.toISOString(),
  };
}

/** Open statuses + VALIDATING stale window that transition to EXPIRED during cleanup. */
const STALE_VALIDATING_MIN_WINDOW_MS = 5 * 60_000;
const DEFAULT_RECONCILE_GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 200;
const MAX_CLEANUP_BATCHES = 500;

/**
 * Protect ALL current & prior READY DocumentVersions, ANY DocumentVersion with an active BackupFilePin
 * (even orphan or non-READY), and any DocumentVersion belonging to a linked reference document.
 */
const protectedVersionWhere: Prisma.DocumentVersionWhereInput = {
  OR: [
    { uploadStatus: 'READY' },
    { currentForDocument: { isNot: null } },
    { backupPins: { some: { releasedAt: null } } },
    {
      document: {
        OR: [
          { powersOfAttorney: { some: {} } },
          { hearingResultDecisions: { some: {} } },
          { deadlineSources: { some: {} } },
          { feeAgreements: { some: {} } },
          { expenses: { some: {} } },
        ],
      },
    },
  ],
};

const protectedAttemptWhere: Prisma.UploadAttemptWhereInput = {
  targetDocumentVersion: {
    is: protectedVersionWhere,
  },
};

async function runExpiredUploadAttemptCleanup(
  storage: DocumentStorageAdapter,
  nowOrOptions?:
    | Date
    | { now?: Date; gracePeriodMs?: number; prismaOverride?: PrismaClient }
): Promise<CleanupExpiredUploadsResult & { deletedKeys: string[] }> {
  if (isRestoreModeEnabled()) {
    return {
      skipped: true,
      reason: 'RESTORE_MODE',
      expiredAttemptCount: 0,
      deletedQuarantineCount: 0,
      skippedProtectedCount: 0,
      deletedKeys: [],
    };
  }

  const cleanupNow =
    nowOrOptions instanceof Date
      ? nowOrOptions
      : (nowOrOptions?.now ?? new Date());
  const cleanupPrisma =
    nowOrOptions instanceof Date ? undefined : nowOrOptions?.prismaOverride;
  if (await isBackupWriteGateActive(cleanupPrisma, cleanupNow)) {
    return {
      skipped: true,
      reason: 'BACKUP_MAINTENANCE_ACTIVE',
      expiredAttemptCount: 0,
      deletedQuarantineCount: 0,
      skippedProtectedCount: 0,
      deletedKeys: [],
    };
  }

  const now =
    nowOrOptions instanceof Date
      ? nowOrOptions
      : (nowOrOptions?.now ?? new Date());
  const gracePeriodMs =
    nowOrOptions instanceof Date ? 0 : (nowOrOptions?.gracePeriodMs ?? 0);
  const db =
    nowOrOptions instanceof Date
      ? (prisma as unknown as PrismaClient)
      : getDb({ prismaOverride: nowOrOptions?.prismaOverride });

  const cutoff = new Date(now.getTime() - Math.max(0, gracePeriodMs));
  const staleValidatingCutoff = new Date(
    now.getTime() - Math.max(Math.max(0, gracePeriodMs), STALE_VALIDATING_MIN_WINDOW_MS)
  );
  const expirableCleanupWhere: Prisma.UploadAttemptWhereInput = {
    OR: [
      { status: { in: OPEN_UPLOAD_STATUSES }, expiresAt: { lte: cutoff } },
      { status: 'VALIDATING', updatedAt: { lte: staleValidatingCutoff } },
    ],
  };

  let skippedProtectedCount = await db.uploadAttempt.count({
    where: {
      AND: [expirableCleanupWhere, protectedAttemptWhere],
    },
  });

  let expiredAttemptCount = 0;
  let deletedQuarantineCount = 0;
  const deletedKeys: string[] = [];

  async function findProtectedQuarantineKeySet(keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await db.documentVersion.findMany({
      where: {
        AND: [{ objectKey: { in: keys } }, protectedVersionWhere],
      },
      select: { objectKey: true },
    });
    return new Set(rows.map((v) => v.objectKey));
  }

  // Phase 1A: Drain all eligible open and stale-VALIDATING expired attempts in bounded cursor batches
  // so >200 rows are never stranded non-EXPIRED before Phase 2 reconciliation runs.
  let cursorId: string | undefined;
  for (let batchIdx = 0; batchIdx < MAX_CLEANUP_BATCHES; batchIdx++) {
    if (await isBackupWriteGateActiveInTx(db, { now })) {
      return {
        skipped: true,
        reason: 'BACKUP_MAINTENANCE_ACTIVE',
        expiredAttemptCount,
        deletedQuarantineCount,
        skippedProtectedCount,
        deletedKeys,
      };
    }
    const candidates = await db.uploadAttempt.findMany({
      where: {
        AND: [
          expirableCleanupWhere,
          { NOT: protectedAttemptWhere },
          ...(cursorId ? [{ id: { gt: cursorId } }] : []),
        ],
      },
      orderBy: { id: 'asc' },
      take: CLEANUP_BATCH_SIZE,
    });
    if (candidates.length === 0) break;
    cursorId = candidates[candidates.length - 1].id;

    const protectedKeySet = await findProtectedQuarantineKeySet(
      Array.from(new Set(candidates.map((a) => a.quarantineKey)))
    );

    for (const attempt of candidates) {
      if (protectedKeySet.has(attempt.quarantineKey)) {
        skippedProtectedCount++;
        continue;
      }

      const claimed = await db.uploadAttempt.updateMany({
        where: {
          id: attempt.id,
          quarantineKey: attempt.quarantineKey,
          ...expirableCleanupWhere,
        },
        data: {
          status: 'EXPIRED',
          failureReason: attempt.failureReason ?? 'انتهت مهلة محاولة الرفع وتم تنظيف الملف المؤقت.',
        },
      });
      if (claimed.count === 0) {
        continue;
      }

      expiredAttemptCount++;
      const deleted = await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
      if (deleted) {
        deletedQuarantineCount++;
        deletedKeys.push(attempt.quarantineKey);
      }
    }

    if (candidates.length < CLEANUP_BATCH_SIZE) break;
  }

  // Phase 1B: Unlink leftover quarantine bytes for already-EXPIRED / REJECTED rows ONLY when the key
  // still exists on disk, avoiding repeatedly touching already-cleaned terminal rows.
  const qFilesOnDisk = storage.listKeys
    ? await storage.listKeys('quarantine')
    : await listZoneFilesFallback(storage.quarantineDir);
  const candidateDiskKeys = Array.from(
    new Set(qFilesOnDisk.filter((f) => !f.key.includes('.part-')).map((f) => f.key))
  );

  for (let offset = 0; offset < candidateDiskKeys.length; offset += CLEANUP_BATCH_SIZE) {
    if (await isBackupWriteGateActiveInTx(db, { now })) {
      return {
        skipped: true,
        reason: 'BACKUP_MAINTENANCE_ACTIVE',
        expiredAttemptCount,
        deletedQuarantineCount,
        skippedProtectedCount,
        deletedKeys,
      };
    }
    const keyChunk = candidateDiskKeys.slice(offset, offset + CLEANUP_BATCH_SIZE);
    const terminalAttempts = await db.uploadAttempt.findMany({
      where: {
        AND: [
          {
            status: { in: ['EXPIRED', 'REJECTED'] },
            expiresAt: { lte: cutoff },
            quarantineKey: { in: keyChunk },
          },
          { NOT: protectedAttemptWhere },
        ],
      },
    });
    if (terminalAttempts.length === 0) continue;

    const protectedKeySet = await findProtectedQuarantineKeySet(
      Array.from(new Set(terminalAttempts.map((a) => a.quarantineKey)))
    );

    for (const attempt of terminalAttempts) {
      if (protectedKeySet.has(attempt.quarantineKey)) {
        skippedProtectedCount++;
        continue;
      }

      const stillEligible = await db.uploadAttempt.findFirst({
        where: {
          AND: [
            {
              id: attempt.id,
              status: attempt.status,
              quarantineKey: attempt.quarantineKey,
              expiresAt: { lte: cutoff },
            },
            { NOT: protectedAttemptWhere },
          ],
        },
        select: { id: true },
      });
      if (!stillEligible) {
        continue;
      }

      const deleted = await storage.deleteQuarantine(attempt.quarantineKey).catch(() => false);
      if (deleted) {
        deletedQuarantineCount++;
        deletedKeys.push(attempt.quarantineKey);
      }
    }
  }

  return {
    skipped: false,
    expiredAttemptCount,
    deletedQuarantineCount,
    skippedProtectedCount,
    deletedKeys,
  };
}

export async function cleanupExpiredUploadAttempts(
  storage: DocumentStorageAdapter = createLocalDocumentStorage(),
  nowOrOptions?: Date | { now?: Date; gracePeriodMs?: number; prismaOverride?: PrismaClient }
): Promise<CleanupExpiredUploadsResult> {
  const res = await runExpiredUploadAttemptCleanup(storage, nowOrOptions);
  return {
    skipped: res.skipped,
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
    expiredAttemptCount: res.expiredAttemptCount,
    deletedQuarantineCount: res.deletedQuarantineCount,
    skippedProtectedCount: res.skippedProtectedCount,
  };
}

async function listZoneFilesFallback(baseDir: string): Promise<StoredZoneFile[]> {
  const safeBaseDir = resolveSafeZoneBase(baseDir);
  const results: StoredZoneFile[] = [];
  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relKey = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relKey);
      } else if (entry.isFile()) {
        let st: fs.Stats;
        try {
          st = await fs.promises.lstat(fullPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') continue;
          throw err;
        }
        if (st.isFile()) {
          results.push({ key: relKey, sizeBytes: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }
  }
  await walk(safeBaseDir, '');
  results.sort((a, b) => a.key.localeCompare(b.key));
  return results;
}

async function computeZoneSha256(
  storage: DocumentStorageAdapter,
  zone: 'quarantine' | 'ready',
  key: string
): Promise<string | null> {
  if (storage.computeSha256) {
    return await storage.computeSha256(zone, key);
  }
  try {
    const bytes =
      zone === 'ready'
        ? await storage.readReadyBytes(key)
        : await storage.readQuarantineBytes(key);
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    return null;
  }
}

export async function reconcileAndCleanupDocumentStorage(
  storage: DocumentStorageAdapter = createLocalDocumentStorage(),
  options?: {
    now?: Date;
    gracePeriodMs?: number;
    prismaOverride?: PrismaClient;
    actor?: Actor;
    includeChecksums?: boolean;
  }
): Promise<ReconcileDocumentStorageResult> {
  if (options?.actor !== undefined) {
    assertActorAuthorized(options.actor, 'MANAGE_OPERATIONS');
  }

  if (isRestoreModeEnabled()) {
    return {
      skipped: true,
      reason: 'RESTORE_MODE',
      deletedKeys: [],
      protectedKeys: [],
      expiredAttemptCount: 0,
      deletedQuarantineCount: 0,
      skippedProtectedCount: 0,
      checksums: {},
    };
  }

  const now = options?.now ?? new Date();
  if (await isBackupWriteGateActive(options?.prismaOverride, now)) {
    return {
      skipped: true,
      reason: 'BACKUP_MAINTENANCE_ACTIVE',
      deletedKeys: [],
      protectedKeys: [],
      expiredAttemptCount: 0,
      deletedQuarantineCount: 0,
      skippedProtectedCount: 0,
      checksums: {},
    };
  }
  const gracePeriodMs = options?.gracePeriodMs ?? DEFAULT_RECONCILE_GRACE_PERIOD_MS;

  const cleanupRes = await runExpiredUploadAttemptCleanup(storage, {
    now,
    gracePeriodMs,
    prismaOverride: options?.prismaOverride,
  });
  if (cleanupRes.skipped) {
    return {
      skipped: true,
      ...(cleanupRes.reason !== undefined ? { reason: cleanupRes.reason } : {}),
      deletedKeys: [],
      protectedKeys: [],
      expiredAttemptCount: 0,
      deletedQuarantineCount: 0,
      skippedProtectedCount: 0,
      checksums: {},
    };
  }

  const db = getDb({ prismaOverride: options?.prismaOverride });
  const cutoff = new Date(now.getTime() - Math.max(0, gracePeriodMs));
  const staleValidatingCutoff = new Date(
    now.getTime() - Math.max(Math.max(0, gracePeriodMs), STALE_VALIDATING_MIN_WINDOW_MS)
  );

  // List disk keys BEFORE querying DB so concurrent finalizeUpload writes/commits cannot fall
  // between an earlier DB snapshot and a later disk scan.
  const quarantineFiles = storage.listKeys
    ? await storage.listKeys('quarantine')
    : await listZoneFilesFallback(storage.quarantineDir);
  const readyFiles = storage.listKeys
    ? await storage.listKeys('ready')
    : await listZoneFilesFallback(storage.readyDir);

  // Protect Phase-1 protected attempts, active un-expired UploadAttempts, and non-stale VALIDATING attempts.
  const activeAttemptWhere: Prisma.UploadAttemptWhereInput = {
    OR: [
      { AND: [{ status: { not: 'FINALIZED' } }, protectedAttemptWhere] },
      {
        status: { in: OPEN_UPLOAD_STATUSES },
        expiresAt: { gt: cutoff },
      },
      {
        status: 'VALIDATING',
        updatedAt: { gt: staleValidatingCutoff },
      },
    ],
  };

  async function loadAllProtectedVersionKeys(): Promise<Set<string>> {
    const keys = new Set<string>();
    let cursorId: string | undefined;
    while (true) {
      const rows = await db.documentVersion.findMany({
        where: cursorId
          ? { AND: [protectedVersionWhere, { id: { gt: cursorId } }] }
          : protectedVersionWhere,
        select: { id: true, objectKey: true },
        orderBy: { id: 'asc' },
        take: 500,
      });
      for (const r of rows) keys.add(r.objectKey);
      if (rows.length < 500) break;
      cursorId = rows[rows.length - 1].id;
    }
    return keys;
  }

  async function loadAllActiveQuarantineKeys(): Promise<Set<string>> {
    const keys = new Set<string>();
    let cursorId: string | undefined;
    while (true) {
      const rows = await db.uploadAttempt.findMany({
        where: cursorId
          ? { AND: [activeAttemptWhere, { id: { gt: cursorId } }] }
          : activeAttemptWhere,
        select: { id: true, quarantineKey: true },
        orderBy: { id: 'asc' },
        take: 500,
      });
      for (const r of rows) keys.add(r.quarantineKey);
      if (rows.length < 500) break;
      cursorId = rows[rows.length - 1].id;
    }
    return keys;
  }

  const [protectedVersionKeySet, activeQuarantineKeySet] = await Promise.all([
    loadAllProtectedVersionKeys(),
    loadAllActiveQuarantineKeys(),
  ]);

  const deletedKeys = [...cleanupRes.deletedKeys];
  let deletedQuarantineCount = cleanupRes.deletedQuarantineCount;
  const protectedKeySet = new Set<string>();
  const checksums: Record<string, string> = {};
  const refNowMs = now.getTime();
  const graceWindowMs = Math.max(Math.max(0, gracePeriodMs), STALE_VALIDATING_MIN_WINDOW_MS);
  const activePartThresholdMs = refNowMs - graceWindowMs;
  const unreferencedGraceThresholdMs = refNowMs - graceWindowMs;

  async function isKeyReferencedInDb(zone: 'quarantine' | 'ready', key: string): Promise<boolean> {
    if (zone === 'ready') {
      const versionMatch = await db.documentVersion.findFirst({
        where: {
          AND: [{ objectKey: key }, protectedVersionWhere],
        },
        select: { id: true },
      });
      return Boolean(versionMatch);
    }
    const attemptMatch = await db.uploadAttempt.findFirst({
      where: {
        AND: [{ quarantineKey: key }, activeAttemptWhere],
      },
      select: { id: true },
    });
    if (attemptMatch) return true;
    const versionMatch = await db.documentVersion.findFirst({
      where: {
        AND: [{ objectKey: key }, protectedVersionWhere],
      },
      select: { id: true },
    });
    return Boolean(versionMatch);
  }

  const includeChecksums = options?.includeChecksums ?? false;

  async function recordProtectedFile(zone: 'quarantine' | 'ready', key: string): Promise<void> {
    protectedKeySet.add(key);
    if (!includeChecksums) {
      return;
    }
    const sha = await computeZoneSha256(storage, zone, key);
    if (sha) {
      checksums[key] = sha;
    }
  }

  async function unlinkZoneFile(zone: 'quarantine' | 'ready', key: string): Promise<void> {
    if (await isBackupWriteGateActiveInTx(db, { now })) {
      return;
    }
    const deleted =
      zone === 'ready'
        ? await storage.deleteReady(key).catch(() => false)
        : await storage.deleteQuarantine(key).catch(() => false);
    if (deleted) {
      deletedKeys.push(key);
      if (zone === 'quarantine') {
        deletedQuarantineCount++;
      }
    }
  }

  async function reconcileZoneFiles(
    zone: 'quarantine' | 'ready',
    files: StoredZoneFile[]
  ): Promise<void> {
    for (const file of files) {
      if (file.key.includes('.part-')) {
        if (file.mtimeMs > activePartThresholdMs) {
          continue;
        }
        await unlinkZoneFile(zone, file.key);
        continue;
      }

      const isInitiallyProtected =
        (zone === 'ready' && protectedVersionKeySet.has(file.key)) ||
        (zone === 'quarantine' && (activeQuarantineKeySet.has(file.key) || protectedVersionKeySet.has(file.key)));
      if (isInitiallyProtected) {
        await recordProtectedFile(zone, file.key);
        continue;
      }

      // Skip unreferenced files newer than the conservative mtime grace window so concurrent
      // finalizeUpload writes/moves cannot be deleted before their DB commit becomes visible.
      if (file.mtimeMs > unreferencedGraceThresholdMs) {
        continue;
      }

      if (await isKeyReferencedInDb(zone, file.key)) {
        await recordProtectedFile(zone, file.key);
        continue;
      }

      await unlinkZoneFile(zone, file.key);
    }
  }

  await reconcileZoneFiles('quarantine', quarantineFiles);
  await reconcileZoneFiles('ready', readyFiles);

  const uniqueDeletedKeys = Array.from(new Set(deletedKeys)).sort();
  const sortedProtectedKeys = Array.from(protectedKeySet).sort();

  if (options?.actor) {
    await recordAuditEvent(db, {
      userId: options.actor.id,
      action: 'RECONCILE_DOCUMENT_STORAGE',
      entityType: 'DocumentStorage',
      entityId: 'document-storage',
      changedFields: {
        deletedCount: uniqueDeletedKeys.length,
        protectedCount: sortedProtectedKeys.length,
        expiredAttemptCount: cleanupRes.expiredAttemptCount,
        deletedQuarantineCount,
        skippedProtectedCount: cleanupRes.skippedProtectedCount,
      },
    });
  }

  return {
    skipped: false,
    deletedKeys: uniqueDeletedKeys,
    protectedKeys: sortedProtectedKeys,
    expiredAttemptCount: cleanupRes.expiredAttemptCount,
    deletedQuarantineCount,
    skippedProtectedCount: cleanupRes.skippedProtectedCount,
    checksums,
  };
}
