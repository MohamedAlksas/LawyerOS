import crypto from 'node:crypto';
import path from 'node:path';
import {
  ImportApprovalMode,
  ImportBatchStatus,
  ImportEntityType,
  ImportRowStatus,
  MatterKind,
  MigrationVerificationStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { getEnv, isWorkerDispatchDisabled, redactErrorMessage } from '@/lib/env';
import {
  IdempotencyConcurrentConflictError,
  IdempotencyPayloadMismatchError,
} from '@/lib/idempotency';
import { normalizeArabicDigits, normalizeArabicText, normalizePhone } from '@/lib/normalization';
import { assertAuthorized } from '@/modules/identity/authorize';
import { type Actor, AuthenticationError } from '@/modules/identity/types';
import { addProceeding, openMatter } from '@/modules/matters/matter-service';
import { MatterValidationError } from '@/modules/matters/matter-types';
import { findDuplicateWarnings, saveParty } from '@/modules/parties/service';
import { isValidPhoneNumber, ValidationError } from '@/modules/parties/validation';
import { cancelSourceReminderJobsBatch } from '@/modules/reminders/reminder-outbox';
import { scheduleHearing } from '@/modules/scheduling/hearing-service';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';
import {
  decodeStrictUtf8Csv,
  findUnmappedImportHeaders,
  hasMultiValueAmbiguity,
  parseStrictImportDate,
  parseStrictImportTime,
  parseStrictRfc4180Csv,
  resolveImportColumnMapping,
} from './import-csv';
import {
  deleteImportStagingIfExists,
  sweepStaleImportTempFiles,
  writeImportStagingAtomically,
} from './import-storage';
import {
  type CommitImportInput,
  IMPORT_TEMPLATE_COLUMNS,
  IMPORT_TEMPLATE_TYPE,
  IMPORT_TEMPLATE_VERSION,
  type ImportBatchDetailDTO,
  type ImportBatchSummaryDTO,
  ImportConflictError,
  ImportExpiredError,
  ImportNotFoundError,
  type ImportRollbackBlockerDTO,
  ImportRollbackBlockedError,
  type ImportRollbackInspectionDTO,
  type ImportRollbackResultDTO,
  type ImportRowDTO,
  type ImportRowIssueDTO,
  type ImportTemplateColumn,
  type ImportTransformationDTO,
  ImportValidationError,
  type MigrationVerificationStatusValue,
  type PartyResolutionChoice,
  type PreviewImportInput,
  type RollbackImportInput,
  SOURCE_NAMESPACE_RE,
  type SimilarPartyCandidateDTO,
} from './import-types';

const COMMIT_LEASE_MS = 60_000;

export interface ImportServiceOptions {
  prismaOverride?: PrismaClient;
  storageRoot?: string;
  now?: () => Date;
  _faultInjectAfterUnits?: number;
}

function assertImportActor(actor: Actor | null | undefined): Actor {
  if (!actor || !actor.id || !actor.role) {
    throw new AuthenticationError('UNAUTHENTICATED', 'غير مصرح. يرجى تسجيل الدخول أولاً.');
  }
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  assertAuthorized(actor, 'WRITE_CLIENT_DATA');
  return actor;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRowDomainCommitError(err: unknown): boolean {
  if (
    err instanceof ValidationError ||
    err instanceof MatterValidationError ||
    err instanceof SchedulingValidationError ||
    err instanceof ImportValidationError
  ) {
    return true;
  }
  const code = (err as { code?: unknown } | null)?.code;
  return (
    code === 'VALIDATION_ERROR' ||
    code === 'NOT_FOUND' ||
    code === 'ARCHIVED' ||
    code === 'MATTER_ARCHIVED' ||
    code === 'PROCEEDING_ARCHIVED' ||
    code === 'PARTY_ARCHIVED'
  );
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw.trim() || 'import.csv').replace(/[\u0000-\u001f\u007f]/g, '');
  if (!base) return 'import.csv';
  return base.slice(0, 160);
}

function normalizeWorkType(
  raw: string
): { ok: true; value: MatterKind; transformed: boolean } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: 'LITIGATION', transformed: true };
  }
  const upper = trimmed.toUpperCase();
  if (upper === 'LITIGATION' || upper === 'CONSULTATION' || upper === 'CONTRACT' || upper === 'OTHER') {
    return { ok: true, value: upper, transformed: trimmed !== upper };
  }
  const norm = normalizeArabicText(trimmed);
  if (norm === 'قضائي' || norm === 'دعوى' || norm === 'تقاضي') {
    return { ok: true, value: 'LITIGATION', transformed: true };
  }
  if (norm === 'استشارة' || norm === 'استشاره') {
    return { ok: true, value: 'CONSULTATION', transformed: true };
  }
  if (norm === 'عقد' || norm === 'عقود') {
    return { ok: true, value: 'CONTRACT', transformed: true };
  }
  if (norm === 'اخرى' || norm === 'أخرى') {
    return { ok: true, value: 'OTHER', transformed: true };
  }
  return { ok: false };
}

function normalizeReviewStatus(
  raw: string
): { ok: true; value: MigrationVerificationStatusValue; transformed: boolean } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: 'UNREVIEWED', transformed: true };
  }
  const upper = trimmed.toUpperCase();
  if (upper === 'UNREVIEWED' || upper === 'VERIFIED' || upper === 'DISPUTED') {
    return { ok: true, value: upper, transformed: trimmed !== upper };
  }
  const norm = normalizeArabicText(trimmed);
  if (norm === 'تحتاج مراجعة' || norm === 'غير مراجع' || norm === 'بانتظار المراجعة') {
    return { ok: true, value: 'UNREVIEWED', transformed: true };
  }
  if (norm === 'تمت المراجعة' || norm === 'مراجع' || norm === 'معتمد') {
    return { ok: true, value: 'VERIFIED', transformed: true };
  }
  if (norm === 'متنازع عليه' || norm === 'محل خلاف') {
    return { ok: true, value: 'DISPUTED', transformed: true };
  }
  return { ok: false };
}

function computeRowHash(normalizedFields: Record<string, string | null>): string {
  const ordered: Record<string, string | null> = {};
  for (const col of IMPORT_TEMPLATE_COLUMNS) {
    ordered[col] = normalizedFields[col] ?? null;
  }
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

function mapBatchSummary(batch: Prisma.ImportBatchGetPayload<object>): ImportBatchSummaryDTO {
  return {
    id: batch.id,
    sourceNamespace: batch.sourceNamespace,
    templateType: batch.templateType,
    templateVersion: batch.templateVersion,
    originalFilename: batch.originalFilename,
    fileSha256: batch.fileSha256,
    fileSizeBytes: batch.fileSizeBytes,
    status: batch.status,
    approvalMode: batch.approvalMode,
    totalRows: batch.totalRows,
    validRows: batch.validRows,
    invalidRows: batch.invalidRows,
    duplicateRows: batch.duplicateRows,
    committedRows: batch.committedRows,
    skippedRows: batch.skippedRows,
    draftRecordRows: batch.draftRecordRows,
    ownerId: batch.ownerId,
    ownerName: batch.ownerName,
    previewedAt: batch.previewedAt.toISOString(),
    committedAt: batch.committedAt ? batch.committedAt.toISOString() : null,
    closedAt: batch.closedAt ? batch.closedAt.toISOString() : null,
    expiresAt: batch.expiresAt.toISOString(),
    stagingCleanedUpAt: batch.stagingCleanedUpAt ? batch.stagingCleanedUpAt.toISOString() : null,
    rolledBackAt: batch.rolledBackAt ? batch.rolledBackAt.toISOString() : null,
    rollbackReason: batch.rollbackReason,
    lastError: batch.lastError,
    version: batch.version,
    createdAt: batch.createdAt.toISOString(),
    updatedAt: batch.updatedAt.toISOString(),
  };
}

function mapRowDTO(row: Prisma.ImportRowGetPayload<object>): ImportRowDTO {
  return {
    id: row.id,
    rowNumber: row.rowNumber,
    sourceRowId: row.sourceRowId,
    entityType: row.entityType,
    rowHash: row.rowHash,
    isDuplicateInBatch: row.isDuplicateInBatch,
    rawPayload: (row.rawPayload as Record<string, string> | null) ?? null,
    normalizedPayload: (row.normalizedPayload as Record<string, string | null> | null) ?? null,
    transformations: (row.transformations as ImportTransformationDTO[] | null) ?? null,
    errors: Array.isArray(row.errors) ? (row.errors as unknown as ImportRowIssueDTO[]) : [],
    warnings: Array.isArray(row.warnings) ? (row.warnings as unknown as ImportRowIssueDTO[]) : [],
    similarPartyCandidates:
      (row.similarPartyCandidates as SimilarPartyCandidateDTO[] | null) ?? null,
    partyResolution: (row.partyResolution as PartyResolutionChoice | null) ?? null,
    willCreateDraftMatter: row.willCreateDraftMatter,
    willCreateDraftProceeding: row.willCreateDraftProceeding,
    status: row.status,
    outcomeCode: row.outcomeCode,
    resultPartyId: row.resultPartyId,
    resultMatterId: row.resultMatterId,
    resultProceedingId: row.resultProceedingId,
    resultHearingId: row.resultHearingId,
    committedAt: row.committedAt ? row.committedAt.toISOString() : null,
  };
}

export async function previewImport(
  actor: Actor,
  input: PreviewImportInput,
  options: ImportServiceOptions = {}
): Promise<ImportBatchDetailDTO> {
  const authorizedActor = assertImportActor(actor);
  const prisma = options.prismaOverride ?? getPrismaClient();
  const now = options.now ? options.now() : new Date();

  const sourceNamespace = input.sourceNamespace?.trim() ?? '';
  if (!SOURCE_NAMESPACE_RE.test(sourceNamespace)) {
    throw new ImportValidationError(
      'نطاق المصدر (sourceNamespace) مطلوب ويجب أن يتكون من أحرف وأرقام إنجليزية ورموز (._:-) فقط بطول 2 إلى 64 حرفاً.',
      { sourceNamespace: 'نطاق المصدر غير صالح' }
    );
  }

  const filename = sanitizeFilename(input.filename);
  const csvText = decodeStrictUtf8Csv(input.csvBytes);
  const parsed = parseStrictRfc4180Csv(csvText);
  const columnMapping = resolveImportColumnMapping(parsed.headers, input.columnMapping);
  const unmappedHeaders = findUnmappedImportHeaders(parsed.headers, columnMapping);

  const headerIndex = new Map<string, number>();
  parsed.headers.forEach((h, i) => headerIndex.set(h, i));

  const [courts, practiceAreas, storageLocations] = await Promise.all([
    prisma.court.findMany({ where: { isActive: true }, select: { id: true, name: true, nameNormalized: true } }),
    prisma.practiceArea.findMany({ where: { isActive: true }, select: { id: true, name: true, nameNormalized: true } }),
    prisma.storageLocation.findMany({
      where: { isActive: true },
      select: { id: true, name: true, nameNormalized: true, code: true },
    }),
  ]);

  const courtByNorm = new Map<string, { id: string; name: string }>();
  for (const c of courts) {
    courtByNorm.set(normalizeArabicText(c.name), { id: c.id, name: c.name });
    if (c.nameNormalized) {
      courtByNorm.set(c.nameNormalized, { id: c.id, name: c.name });
    }
  }
  const practiceByNorm = new Map<string, { id: string; name: string }>();
  for (const p of practiceAreas) {
    practiceByNorm.set(normalizeArabicText(p.name), { id: p.id, name: p.name });
    if (p.nameNormalized) {
      practiceByNorm.set(p.nameNormalized, { id: p.id, name: p.name });
    }
  }
  const locationByKey = new Map<string, { id: string; label: string }>();
  for (const l of storageLocations) {
    locationByKey.set(normalizeArabicText(l.name), { id: l.id, label: l.name });
    if (l.nameNormalized) {
      locationByKey.set(l.nameNormalized, { id: l.id, label: l.name });
    }
    if (l.code) {
      locationByKey.set(l.code.trim().toLowerCase(), { id: l.id, label: l.name });
    }
  }

  const extractCell = (values: string[], col: ImportTemplateColumn): string => {
    const mappedHeader = columnMapping[col];
    if (!mappedHeader) return '';
    const idx = headerIndex.get(mappedHeader);
    if (idx === undefined) return '';
    return (values[idx] ?? '').trim();
  };

  const candidateSourceRowIds = Array.from(
    new Set(
      parsed.rows
        .map((r) => extractCell(r.values, 'source_row_id'))
        .filter((v) => v.length > 0)
    )
  );

  const existingLinks =
    candidateSourceRowIds.length > 0
      ? await prisma.importSourceLink.findMany({
          where: {
            sourceNamespace,
            entityType: ImportEntityType.MATTER,
            sourceRowId: { in: candidateSourceRowIds },
          },
        })
      : [];
  const existingLinkMap = new Map(existingLinks.map((l) => [l.sourceRowId, l]));

  const seenSourceIds = new Set<string>();
  const seenBatchClientByName = new Map<string, number>();
  const seenBatchClientByPhone = new Map<string, number>();
  const batchId = crypto.randomUUID();
  const retentionDays = getEnv().IMPORT_STAGING_RETENTION_DAYS;
  const expiresAt = new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000);

  const stagingResult = await writeImportStagingAtomically({
    batchId,
    bytes: input.csvBytes,
    overrideRoot: options.storageRoot,
    now,
  });

  const preparedRows: Array<{
    rowNumber: number;
    sourceRowId: string;
    rowHash: string;
    isDuplicateInBatch: boolean;
    rawPayload: Record<string, string>;
    normalizedPayload: Record<string, string | null>;
    transformations: ImportTransformationDTO[];
    errors: ImportRowIssueDTO[];
    warnings: ImportRowIssueDTO[];
    similarPartyCandidates: SimilarPartyCandidateDTO[] | null;
    willCreateDraftMatter: boolean;
    willCreateDraftProceeding: boolean;
    status: ImportRowStatus;
    outcomeCode: string | null;
    resultMatterId: string | null;
  }> = [];

  let validRows = 0;
  let invalidRows = 0;
  let duplicateRows = 0;
  let skippedRows = 0;
  let draftRecordRows = 0;

  for (const row of parsed.rows) {
    const rawPayload: Record<string, string> = {};
    for (const col of IMPORT_TEMPLATE_COLUMNS) {
      rawPayload[col] = extractCell(row.values, col);
    }

    const errors: ImportRowIssueDTO[] = [];
    const warnings: ImportRowIssueDTO[] = [];
    const transformations: ImportTransformationDTO[] = [];

    if (row.rowNumber === 1 && unmappedHeaders.length > 0) {
      warnings.push({
        code: 'UNMAPPED_COLUMNS_IGNORED',
        message: `تم تجاهل الأعمدة غير المعينة في القالب: ${unmappedHeaders.join('، ')}`,
      });
    }

    const sourceRowId = rawPayload.source_row_id ?? '';
    const effectiveSourceRowId = sourceRowId || `__MISSING_ROW_${row.rowNumber}`;
    if (!sourceRowId) {
      errors.push({
        code: 'MISSING_SOURCE_ROW_ID',
        field: 'source_row_id',
        message: 'معرّف الصف المصدري (source_row_id) مطلوب.',
      });
    } else if (sourceRowId.length > 120) {
      errors.push({
        code: 'SOURCE_ROW_ID_TOO_LONG',
        field: 'source_row_id',
        message: 'معرّف الصف المصدري يتجاوز 120 حرفاً.',
      });
    }

    let isDuplicateInBatch = false;
    if (sourceRowId) {
      if (seenSourceIds.has(sourceRowId)) {
        isDuplicateInBatch = true;
        duplicateRows++;
        errors.push({
          code: 'DUPLICATE_SOURCE_ROW_IN_BATCH',
          field: 'source_row_id',
          message: `معرّف الصف المصدري "${sourceRowId}" مكرر داخل نفس الدفعة.`,
        });
      } else {
        seenSourceIds.add(sourceRowId);
      }
    }

    if (rawPayload.paper_file_code && rawPayload.paper_file_code.length > 100) {
      errors.push({
        code: 'INVALID_FIELD_LENGTH',
        field: 'paper_file_code',
        message: 'كود الملف الورقي يتجاوز الحد الأقصى (100 حرف).',
      });
    }
    if (rawPayload.reviewer_name && rawPayload.reviewer_name.length > 150) {
      errors.push({
        code: 'INVALID_FIELD_LENGTH',
        field: 'reviewer_name',
        message: 'اسم المراجع يتجاوز الحد الأقصى (150 حرفاً).',
      });
    }

    const matterTitle = rawPayload.matter_title ?? '';
    if (!matterTitle) {
      errors.push({
        code: 'MISSING_MATTER_TITLE',
        field: 'matter_title',
        message: 'عنوان الملف (matter_title) مطلوب.',
      });
    } else if (matterTitle.length > 200 || !normalizeArabicText(matterTitle)) {
      errors.push({
        code: 'INVALID_MATTER_TITLE',
        field: 'matter_title',
        message: 'عنوان الملف غير صالح أو يتجاوز 200 حرف.',
      });
    }

    const workTypeRes = normalizeWorkType(rawPayload.work_type ?? '');
    let normalizedWorkType: MatterKind = 'LITIGATION';
    if (!workTypeRes.ok) {
      errors.push({
        code: 'INVALID_WORK_TYPE',
        field: 'work_type',
        message: `نوع العمل "${rawPayload.work_type}" غير مدعوم.`,
      });
    } else {
      normalizedWorkType = workTypeRes.value;
      if (workTypeRes.transformed) {
        transformations.push({
          field: 'work_type',
          originalValue: rawPayload.work_type ?? '',
          normalizedValue: workTypeRes.value,
          rule: rawPayload.work_type ? 'WORK_TYPE_NORMALIZED' : 'DEFAULT_WORK_TYPE',
        });
      }
    }

    let practiceAreaId: string | null = null;
    if (rawPayload.practice_area) {
      const matched = practiceByNorm.get(normalizeArabicText(rawPayload.practice_area));
      if (!matched) {
        errors.push({
          code: 'UNKNOWN_OR_INACTIVE_PRACTICE_AREA',
          field: 'practice_area',
          message: `التخصص "${rawPayload.practice_area}" غير موجود أو غير نشط في المرجعيات.`,
        });
      } else {
        practiceAreaId = matched.id;
      }
    }

    let paperLocationId: string | null = null;
    if (rawPayload.paper_location) {
      const matched =
        locationByKey.get(normalizeArabicText(rawPayload.paper_location)) ??
        locationByKey.get(rawPayload.paper_location.trim().toLowerCase());
      if (!matched) {
        errors.push({
          code: 'UNKNOWN_OR_INACTIVE_PAPER_LOCATION',
          field: 'paper_location',
          message: `مكان الملف الورقي "${rawPayload.paper_location}" غير موجود أو غير نشط.`,
        });
      } else {
        paperLocationId = matched.id;
      }
    }

    const clientName = rawPayload.client_name ?? '';
    let clientPhoneNorm: string | null = null;
    let willCreateDraftMatter = false;
    let similarPartyCandidates: SimilarPartyCandidateDTO[] | null = null;

    if (clientName && hasMultiValueAmbiguity(clientName, false)) {
      errors.push({
        code: 'AMBIGUOUS_MULTI_PARTY',
        field: 'client_name',
        message: 'تم رصد أكثر من اسم موكل في خلية واحدة؛ قالب V1 يقبل موكلاً واحداً فقط لكل صف.',
      });
    } else if (!clientName) {
      willCreateDraftMatter = true;
      warnings.push({
        code: 'MISSING_CLIENT_DRAFT_MATTER',
        field: 'client_name',
        message: 'موكل غير محدد — سيُحفظ الملف كمسودة تحتاج مراجعة.',
      });
    } else if (clientName.length > 200 || !normalizeArabicText(clientName)) {
      errors.push({
        code: 'INVALID_CLIENT_NAME',
        field: 'client_name',
        message: 'اسم الموكل غير صالح أو يتجاوز 200 حرف.',
      });
    }

    if (rawPayload.client_phone) {
      if (!isValidPhoneNumber(rawPayload.client_phone)) {
        errors.push({
          code: 'INVALID_CLIENT_PHONE',
          field: 'client_phone',
          message: `رقم هاتف الموكل "${rawPayload.client_phone}" غير صالح.`,
        });
      }
      const digitsNorm = normalizeArabicDigits(rawPayload.client_phone);
      clientPhoneNorm = normalizePhone(digitsNorm) || digitsNorm;
      if (digitsNorm !== rawPayload.client_phone) {
        transformations.push({
          field: 'client_phone',
          originalValue: rawPayload.client_phone,
          normalizedValue: digitsNorm,
          rule: 'ARABIC_DIGITS_NORMALIZED',
        });
      }
    }

    if (clientName && !hasMultiValueAmbiguity(clientName, false)) {
      const dupes = await findDuplicateWarnings(prisma, clientName, clientPhoneNorm);
      if (dupes.length > 0) {
        similarPartyCandidates = dupes.map((d) => ({
          partyId: d.id,
          name: d.name,
          primaryPhone: d.primaryPhone,
          matchReason:
            normalizeArabicText(d.name) === normalizeArabicText(clientName)
              ? 'EXACT_NAME'
              : clientPhoneNorm && d.primaryPhone === clientPhoneNorm
                ? 'PHONE'
                : 'SIMILAR_NAME',
        }));
        warnings.push({
          code: 'SIMILAR_PARTY_FOUND',
          field: 'client_name',
          message: 'يوجد طرف مشابه مسجل مسبقاً؛ يلزم اختيار ربطه أو إنشاء سجل جديد يدوياً.',
        });
      }

      if (!isDuplicateInBatch) {
        const normClientName = normalizeArabicText(clientName);
        const dupRowNumByName = normClientName ? seenBatchClientByName.get(normClientName) : undefined;
        const dupRowNumByPhone = clientPhoneNorm ? seenBatchClientByPhone.get(clientPhoneNorm) : undefined;
        const dupRowNum = dupRowNumByName ?? dupRowNumByPhone;
        if (dupRowNum !== undefined && (!similarPartyCandidates || similarPartyCandidates.length === 0)) {
          errors.push({
            code: 'SAME_BATCH_DUPLICATE_CLIENT',
            field: dupRowNumByName !== undefined ? 'client_name' : 'client_phone',
            message: `بيانات الموكل مطابقة للصف #${dupRowNum} في نفس الملف؛ يجب توحيد بيانات الموكل أو ربطه بطرف قائم لتجنب التكرار.`,
          });
        } else {
          if (normClientName && !seenBatchClientByName.has(normClientName)) {
            seenBatchClientByName.set(normClientName, row.rowNumber);
          }
          if (clientPhoneNorm && !seenBatchClientByPhone.has(clientPhoneNorm)) {
            seenBatchClientByPhone.set(clientPhoneNorm, row.rowNumber);
          }
        }
      }
    }

    const courtName = rawPayload.court_name ?? '';
    const registerType = rawPayload.register_type ?? '';
    const caseNumber = rawPayload.case_number ?? '';
    const caseYearRaw = rawPayload.case_year ?? '';
    const caseYearNorm = caseYearRaw ? normalizeArabicDigits(caseYearRaw) : '';
    if (registerType.length > 100) {
      errors.push({
        code: 'INVALID_FIELD_LENGTH',
        field: 'register_type',
        message: 'نوع الجدول يتجاوز الحد الأقصى (100 حرف).',
      });
    }
    if (caseNumber.length > 100) {
      errors.push({
        code: 'INVALID_FIELD_LENGTH',
        field: 'case_number',
        message: 'رقم القضية يتجاوز الحد الأقصى (100 حرف).',
      });
    }
    if (caseYearNorm.length > 20) {
      errors.push({
        code: 'INVALID_FIELD_LENGTH',
        field: 'case_year',
        message: 'سنة القضية تتجاوز الحد الأقصى (20 حرفاً).',
      });
    }
    if (caseYearRaw && caseYearNorm !== caseYearRaw) {
      transformations.push({
        field: 'case_year',
        originalValue: caseYearRaw,
        normalizedValue: caseYearNorm,
        rule: 'ARABIC_DIGITS_NORMALIZED',
      });
    }

    if (courtName && hasMultiValueAmbiguity(courtName, false)) {
      errors.push({
        code: 'AMBIGUOUS_MULTI_PROCEEDING',
        field: 'court_name',
        message: 'تم رصد أكثر من محكمة في خلية واحدة؛ أضف القيود المتعددة يدوياً بعد الاستيراد.',
      });
    }
    if (caseNumber && hasMultiValueAmbiguity(caseNumber, false)) {
      errors.push({
        code: 'AMBIGUOUS_MULTI_PROCEEDING',
        field: 'case_number',
        message: 'تم رصد أكثر من رقم قضية في خلية واحدة؛ قالب V1 يقبل قيداً واحداً فقط لكل صف.',
      });
    }

    let courtId: string | null = null;
    let willCreateDraftProceeding = false;
    const hasAnyProceedingField = Boolean(registerType || caseNumber || caseYearNorm || rawPayload.next_hearing_date);

    if (!courtName && hasAnyProceedingField) {
      errors.push({
        code: 'COURT_REQUIRED_FOR_PROCEEDING_OR_HEARING',
        field: 'court_name',
        message: 'المحكمة مطلوبة لإنشاء قيد قضائي أو جلسة؛ لا يتم تخمين المحكمة تلقائياً.',
      });
    } else if (courtName && !hasMultiValueAmbiguity(courtName, false)) {
      const matchedCourt = courtByNorm.get(normalizeArabicText(courtName));
      if (!matchedCourt) {
        errors.push({
          code: 'UNKNOWN_OR_INACTIVE_COURT',
          field: 'court_name',
          message: `المحكمة "${courtName}" غير موجودة أو غير نشطة في المرجعيات.`,
        });
      } else {
        courtId = matchedCourt.id;
        if (!registerType || !caseNumber || !caseYearNorm) {
          willCreateDraftProceeding = true;
          warnings.push({
            code: 'INCOMPLETE_PROCEEDING_DRAFT',
            field: 'case_number',
            message: 'الرقم غير مستكمل — سيُحفظ القيد القضائي كمسودة دون اختراع رقم أو سنة.',
          });
        }
      }
    }

    let nextHearingDate: string | null = null;
    if (rawPayload.next_hearing_date) {
      const dateRes = parseStrictImportDate(rawPayload.next_hearing_date);
      if (!dateRes.ok) {
        errors.push({
          code: dateRes.code,
          field: 'next_hearing_date',
          message: dateRes.message,
        });
      } else {
        nextHearingDate = dateRes.value;
        if (dateRes.transformed) {
          transformations.push({
            field: 'next_hearing_date',
            originalValue: dateRes.originalValue,
            normalizedValue: dateRes.value,
            rule: 'ARABIC_DIGITS_NORMALIZED',
          });
        }
      }
    }

    let nextHearingTime: string | null = null;
    if (rawPayload.next_hearing_time) {
      if (!rawPayload.next_hearing_date) {
        errors.push({
          code: 'HEARING_TIME_WITHOUT_DATE',
          field: 'next_hearing_time',
          message: 'لا يمكن تحديد وقت الجلسة دون تاريخ الجلسة القادمة.',
        });
      }
      const timeRes = parseStrictImportTime(rawPayload.next_hearing_time);
      if (!timeRes.ok) {
        errors.push({
          code: timeRes.code,
          field: 'next_hearing_time',
          message: timeRes.message,
        });
      } else {
        nextHearingTime = timeRes.value;
        if (timeRes.transformed) {
          transformations.push({
            field: 'next_hearing_time',
            originalValue: timeRes.originalValue,
            normalizedValue: timeRes.value,
            rule: 'ARABIC_DIGITS_NORMALIZED',
          });
        }
      }
    }

    const reviewStatusRes = normalizeReviewStatus(rawPayload.review_status ?? '');
    let reviewStatus: MigrationVerificationStatusValue = 'UNREVIEWED';
    if (!reviewStatusRes.ok) {
      errors.push({
        code: 'INVALID_REVIEW_STATUS',
        field: 'review_status',
        message: `حالة المراجعة "${rawPayload.review_status}" غير صالحة.`,
      });
    } else {
      reviewStatus = reviewStatusRes.value;
      if (reviewStatusRes.transformed) {
        transformations.push({
          field: 'review_status',
          originalValue: rawPayload.review_status ?? '',
          normalizedValue: reviewStatusRes.value,
          rule: rawPayload.review_status ? 'REVIEW_STATUS_NORMALIZED' : 'DEFAULT_REVIEW_STATUS',
        });
      }
    }

    let reviewDate: string | null = null;
    if (rawPayload.review_date) {
      const rDateRes = parseStrictImportDate(rawPayload.review_date);
      if (!rDateRes.ok) {
        errors.push({
          code: rDateRes.code,
          field: 'review_date',
          message: rDateRes.message,
        });
      } else {
        reviewDate = rDateRes.value;
        if (rDateRes.transformed) {
          transformations.push({
            field: 'review_date',
            originalValue: rDateRes.originalValue,
            normalizedValue: rDateRes.value,
            rule: 'ARABIC_DIGITS_NORMALIZED',
          });
        }
      }
    }

    const normalizedPayload: Record<string, string | null> = {
      source_row_id: sourceRowId || null,
      paper_file_code: rawPayload.paper_file_code || null,
      matter_title: matterTitle || null,
      client_name: clientName || null,
      client_phone: clientPhoneNorm,
      work_type: normalizedWorkType,
      practice_area: practiceAreaId,
      court_name: courtId,
      register_type: registerType || null,
      case_number: caseNumber || null,
      case_year: caseYearNorm || null,
      next_hearing_date: nextHearingDate,
      next_hearing_time: nextHearingTime,
      paper_location: paperLocationId,
      review_status: reviewStatus,
      reviewer_name: rawPayload.reviewer_name || null,
      review_date: reviewDate,
    };

    const rowHash = computeRowHash(normalizedPayload);

    let status: ImportRowStatus = ImportRowStatus.PENDING;
    let outcomeCode: string | null = null;
    let resultMatterId: string | null = null;

    if (!isDuplicateInBatch && sourceRowId) {
      const existingLink = existingLinkMap.get(sourceRowId);
      if (existingLink) {
        if (existingLink.payloadHash === rowHash) {
          status = ImportRowStatus.SKIPPED;
          outcomeCode = 'ALREADY_LINKED_IDENTICAL';
          resultMatterId = existingLink.targetId;
          warnings.push({
            code: 'ALREADY_LINKED_IDENTICAL',
            field: 'source_row_id',
            message: 'هذا الصف مرتبط مسبقاً بنفس البيانات ولن يتم تكراره.',
          });
        } else {
          errors.push({
            code: 'SOURCE_LINK_PAYLOAD_CONFLICT',
            field: 'source_row_id',
            message: 'معرّف الصف المصدري مرتبط مسبقاً ببيانات مختلفة؛ إعادة الاستيراد لا تستبدل السجل القائم.',
          });
        }
      }
    }

    if (errors.length > 0) {
      status = ImportRowStatus.INVALID;
      invalidRows++;
    } else if (status === ImportRowStatus.SKIPPED) {
      skippedRows++;
    } else {
      validRows++;
      if (willCreateDraftMatter || willCreateDraftProceeding) {
        draftRecordRows++;
      }
    }

    preparedRows.push({
      rowNumber: row.rowNumber,
      sourceRowId: effectiveSourceRowId,
      rowHash,
      isDuplicateInBatch,
      rawPayload,
      normalizedPayload,
      transformations,
      errors,
      warnings,
      similarPartyCandidates,
      willCreateDraftMatter,
      willCreateDraftProceeding,
      status,
      outcomeCode,
      resultMatterId,
    });
  }

  try {
    const createdBatch = await prisma.$transaction(async (tx) => {
      const batch = await tx.importBatch.create({
        data: {
          id: batchId,
          sourceNamespace,
          templateType: IMPORT_TEMPLATE_TYPE,
          templateVersion: IMPORT_TEMPLATE_VERSION,
          originalFilename: filename,
          fileSha256: stagingResult.sha256,
          fileSizeBytes: stagingResult.sizeBytes,
          stagingStorageKey: stagingResult.stagingStorageKey,
          columnMapping: columnMapping as unknown as Prisma.InputJsonValue,
          status: ImportBatchStatus.VALIDATED,
          totalRows: preparedRows.length,
          validRows,
          invalidRows,
          duplicateRows,
          committedRows: 0,
          skippedRows,
          draftRecordRows,
          ownerId: authorizedActor.id,
          ownerName: authorizedActor.name,
          previewedAt: now,
          expiresAt,
        },
      });

      for (const r of preparedRows) {
        await tx.importRow.create({
          data: {
            batchId: batch.id,
            rowNumber: r.rowNumber,
            sourceRowId: r.sourceRowId,
            entityType: ImportEntityType.MATTER,
            rowHash: r.rowHash,
            isDuplicateInBatch: r.isDuplicateInBatch,
            rawPayload: r.rawPayload as Prisma.InputJsonValue,
            normalizedPayload: r.normalizedPayload as Prisma.InputJsonValue,
            transformations: r.transformations as unknown as Prisma.InputJsonValue,
            errors: r.errors as unknown as Prisma.InputJsonValue,
            warnings: r.warnings as unknown as Prisma.InputJsonValue,
            similarPartyCandidates: r.similarPartyCandidates
              ? (r.similarPartyCandidates as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
            willCreateDraftMatter: r.willCreateDraftMatter,
            willCreateDraftProceeding: r.willCreateDraftProceeding,
            status: r.status,
            outcomeCode: r.outcomeCode,
            resultMatterId: r.resultMatterId,
          },
        });
      }

      await recordAuditEvent(tx, {
        userId: authorizedActor.id,
        action: 'PREVIEW_IMPORT_BATCH',
        entityType: 'ImportBatch',
        entityId: batch.id,
        changedFields: {
          sourceNamespace,
          fileSha256: stagingResult.sha256,
          totalRows: preparedRows.length,
          validRows,
          invalidRows,
          duplicateRows,
          skippedRows,
          draftRecordRows,
        },
      });

      return batch;
    });

    return await getImportBatch(authorizedActor, createdBatch.id, options);
  } catch (err) {
    await deleteImportStagingIfExists(stagingResult.stagingStorageKey, options.storageRoot).catch(() => {});
    throw err;
  }
}
export async function commitImport(
  actor: Actor,
  input: CommitImportInput,
  options: ImportServiceOptions = {}
): Promise<ImportBatchDetailDTO> {
  const authorizedActor = assertImportActor(actor);
  const prisma = options.prismaOverride ?? getPrismaClient();
  const now = options.now ? options.now() : new Date();

  const batchId = input.batchId?.trim();
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!batchId || !idempotencyKey) {
    throw new ImportValidationError('معرف الدفعة ومفتاح عدم التكرار مطلوبان.');
  }
  if (input.approvalMode !== 'ALL_OR_NOTHING' && input.approvalMode !== 'VALID_ONLY') {
    throw new ImportValidationError('وضع الاعتماد غير صالح.');
  }

  const normalizedResolutions: Record<string, PartyResolutionChoice> = {};
  if (input.partyResolutions !== undefined) {
    if (
      typeof input.partyResolutions !== 'object' ||
      input.partyResolutions === null ||
      Array.isArray(input.partyResolutions)
    ) {
      throw new ImportValidationError('تنسيق قرارات حسم تشابه الأطراف (partyResolutions) غير صالح.');
    }
    for (const key of Object.keys(input.partyResolutions).sort()) {
      const choice = input.partyResolutions[key] as unknown;
      if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) {
        throw new ImportValidationError(`قرار حسم الطرف للصف "${key}" غير صالح.`);
      }
      const action = (choice as { action?: unknown }).action;
      if (action === 'CREATE_NEW') {
        normalizedResolutions[key] = { action: 'CREATE_NEW' };
      } else if (action === 'LINK_EXISTING') {
        const partyId = (choice as { partyId?: unknown }).partyId;
        if (typeof partyId !== 'string' || !UUID_RE.test(partyId)) {
          throw new ImportValidationError(
            `معرّف الطرف المحدد للربط في "${key}" غير صالح؛ يجب أن يكون UUID صحيحاً.`
          );
        }
        normalizedResolutions[key] = { action: 'LINK_EXISTING', partyId };
      } else {
        throw new ImportValidationError(`إجراء حسم الطرف للصف "${key}" غير مدعوم.`);
      }
    }
  }

  const canonicalPayload = {
    batchId,
    approvalMode: input.approvalMode,
    partyResolutions: normalizedResolutions,
  };
  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');

  const prep = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "import_batch" WHERE "id" = ${batchId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new ImportNotFoundError();
    }

    const batch = await tx.importBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: { rows: { orderBy: { rowNumber: 'asc' } } },
    });

    if (batch.status === ImportBatchStatus.EXPIRED || batch.expiresAt <= now) {
      throw new ImportExpiredError();
    }
    if (batch.rolledBackAt) {
      throw new ImportConflictError('تم التراجع عن هذه الدفعة ولا يمكن اعتمادها.');
    }

    const existingIdem = await tx.idempotencyRecord.findUnique({
      where: {
        actorId_commandType_key: {
          actorId: authorizedActor.id,
          commandType: 'commitImport',
          key: idempotencyKey,
        },
      },
    });

    let createdFreshIdemId: string | null = null;
    if (existingIdem) {
      if (existingIdem.payloadHash !== payloadHash) {
        throw new IdempotencyPayloadMismatchError();
      }
      if (existingIdem.status === 'COMPLETED') {
        return { mode: 'REPLAY_COMPLETED' as const };
      }
      if (batch.commitLeaseUntil && batch.commitLeaseUntil > now) {
        throw new IdempotencyConcurrentConflictError();
      }
    } else {
      const createdIdem = await tx.idempotencyRecord.create({
        data: {
          actorId: authorizedActor.id,
          commandType: 'commitImport',
          key: idempotencyKey,
          payloadHash,
          status: 'IN_PROGRESS',
        },
      });
      createdFreshIdemId = createdIdem.id;
    }

    if (
      batch.status === ImportBatchStatus.COMMITTED ||
      (batch.closedAt !== null && !batch.rows.some((r) => r.status === ImportRowStatus.PENDING))
    ) {
      throw new ImportConflictError('تم إغلاق هذه الدفعة بالفعل ولا توجد صفوف معلقة للاعتماد.');
    }

    for (const row of batch.rows) {
      const choice =
        normalizedResolutions[row.id] ?? normalizedResolutions[row.sourceRowId] ?? null;
      if (choice && row.status === ImportRowStatus.PENDING) {
        if (choice.action === 'LINK_EXISTING') {
          const targetParty = await tx.party.findFirst({
            where: { id: choice.partyId, archivedAt: null },
            select: { id: true },
          });
          if (!targetParty) {
            throw new ImportValidationError(`الطرف المحدد للربط غير موجود أو مؤرشف: ${choice.partyId}`);
          }
        }
        await tx.importRow.update({
          where: { id: row.id },
          data: { partyResolution: choice as unknown as Prisma.InputJsonValue },
        });
        row.partyResolution = choice as unknown as Prisma.JsonValue;
      }
    }

    const unresolvedSimilarRows = batch.rows.filter(
      (r) =>
        r.status === ImportRowStatus.PENDING &&
        Array.isArray(r.similarPartyCandidates) &&
        r.similarPartyCandidates.length > 0 &&
        !r.partyResolution
    );

    const invalidRowsInBatch = batch.rows.filter((r) => r.status === ImportRowStatus.INVALID);

    if (
      input.approvalMode === 'ALL_OR_NOTHING' &&
      (invalidRowsInBatch.length > 0 || unresolvedSimilarRows.length > 0)
    ) {
      if (createdFreshIdemId) {
        await tx.idempotencyRecord.delete({ where: { id: createdFreshIdemId } });
      }
      throw new ImportValidationError(
        'وضع "تصحيح الدفعة بالكامل" يرفض الاعتماد لوجود صفوف غير صالحة أو أسماء متشابهة تحتاج مراجعة.'
      );
    }

    if (input.approvalMode === 'VALID_ONLY' && unresolvedSimilarRows.length > 0) {
      for (const r of unresolvedSimilarRows) {
        const currentWarnings = Array.isArray(r.warnings)
          ? (r.warnings as unknown as ImportRowIssueDTO[])
          : [];
        if (!currentWarnings.some((w) => w.code === 'SIMILAR_PARTY_REVIEW_REQUIRED')) {
          await tx.importRow.update({
            where: { id: r.id },
            data: {
              warnings: [
                ...currentWarnings,
                {
                  code: 'SIMILAR_PARTY_REVIEW_REQUIRED',
                  field: 'client_name',
                  message: 'بانتظار حسم تشابه الاسم يدوياً (ربط بموجود أو إنشاء جديد) قبل اعتماد الصف.',
                },
              ] as unknown as Prisma.InputJsonValue,
            },
          });
        }
      }
    }

    const leaseUntil = new Date(now.getTime() + COMMIT_LEASE_MS);
    await tx.importBatch.update({
      where: { id: batch.id },
      data: {
        approvalMode: input.approvalMode as ImportApprovalMode,
        commitIdempotencyKey: idempotencyKey,
        commitPayloadHash: payloadHash,
        commitLeaseUntil: leaseUntil,
        ...(createdFreshIdemId ? { idempotencyRecordId: createdFreshIdemId } : {}),
      },
    });

    const pendingRowIds = batch.rows
      .filter(
        (r) =>
          r.status === ImportRowStatus.PENDING &&
          !(
            input.approvalMode === 'VALID_ONLY' &&
            Array.isArray(r.similarPartyCandidates) &&
            r.similarPartyCandidates.length > 0 &&
            !r.partyResolution
          )
      )
      .map((r) => r.id);

    if (pendingRowIds.length === 0 && unresolvedSimilarRows.length > 0) {
      throw new ImportValidationError(
        'لا توجد صفوف جاهزة للاعتماد؛ يرجى حسم تشابه أسماء الأطراف يدوياً أولاً.'
      );
    }

    return {
      mode: 'EXECUTE' as const,
      sourceNamespace: batch.sourceNamespace,
      pendingRowIds,
    };
  });

  if (prep.mode === 'REPLAY_COMPLETED') {
    return await getImportBatch(authorizedActor, batchId, options);
  }

  let processedUnits = 0;

  try {
    for (const rowId of prep.pendingRowIds) {
      if (
        options._faultInjectAfterUnits !== undefined &&
        processedUnits >= options._faultInjectAfterUnits
      ) {
        throw new ImportConflictError('توقفت عملية الاعتماد قبل إتمام جميع الوحدات؛ أعد المحاولة لاستئناف المتبقي.');
      }

      try {
        await prisma.$transaction(async (tx) => {
          const row = await tx.importRow.findUniqueOrThrow({ where: { id: rowId } });
          if (row.status !== ImportRowStatus.PENDING) {
            return;
          }

          const existingLink = await tx.importSourceLink.findUnique({
            where: {
              sourceNamespace_entityType_sourceRowId: {
                sourceNamespace: prep.sourceNamespace,
                entityType: ImportEntityType.MATTER,
                sourceRowId: row.sourceRowId,
              },
            },
          });

          if (existingLink) {
            if (existingLink.payloadHash === row.rowHash) {
              await tx.importRow.update({
                where: { id: row.id },
                data: {
                  status: ImportRowStatus.SKIPPED,
                  outcomeCode: 'ALREADY_LINKED_IDENTICAL',
                  resultMatterId: existingLink.targetId,
                },
              });
            } else {
              const prevErrors = Array.isArray(row.errors) ? (row.errors as unknown as ImportRowIssueDTO[]) : [];
              await tx.importRow.update({
                where: { id: row.id },
                data: {
                  status: ImportRowStatus.INVALID,
                  outcomeCode: 'SOURCE_LINK_PAYLOAD_CONFLICT',
                  errors: [
                    ...prevErrors,
                    {
                      code: 'SOURCE_LINK_PAYLOAD_CONFLICT',
                      field: 'source_row_id',
                      message: 'معرّف الصف المصدري مرتبط مسبقاً ببيانات مختلفة.',
                    },
                  ] as unknown as Prisma.InputJsonValue,
                },
              });
            }
            return;
          }

          const norm = (row.normalizedPayload ?? {}) as Record<string, string | null>;
          const partyResolution = row.partyResolution as PartyResolutionChoice | null;

          let resultPartyId: string | null = null;
          if (norm.client_name) {
            if (partyResolution?.action === 'LINK_EXISTING') {
              resultPartyId = partyResolution.partyId;
            } else {
              const savedParty = await saveParty(
                authorizedActor,
                {
                  kind: 'PERSON',
                  name: norm.client_name,
                  primaryPhone: norm.client_phone ?? undefined,
                  idempotencyKey: `import:${batchId}:${row.id}:party`,
                },
                { prismaOverride: prisma, tx }
              );
              resultPartyId = savedParty.party.id;
            }

            await tx.importSourceLink.upsert({
              where: {
                sourceNamespace_entityType_sourceRowId: {
                  sourceNamespace: prep.sourceNamespace,
                  entityType: ImportEntityType.PARTY,
                  sourceRowId: row.sourceRowId,
                },
              },
              create: {
                sourceNamespace: prep.sourceNamespace,
                entityType: ImportEntityType.PARTY,
                sourceRowId: row.sourceRowId,
                targetId: resultPartyId,
                payloadHash: row.rowHash,
                importBatchId: batchId,
                importRowId: row.id,
                createdById: authorizedActor.id,
              },
              update: {},
            });
          }

          const matterResult = await openMatter(
            authorizedActor,
            {
              title: norm.matter_title || `ملف مستورد ${row.sourceRowId}`,
              kind: (norm.work_type as MatterKind) || 'LITIGATION',
              status: resultPartyId ? 'ACTIVE' : 'DRAFT',
              practiceAreaId: norm.practice_area ?? undefined,
              paperLocationId: norm.paper_location ?? undefined,
              initialClientId: resultPartyId ?? undefined,
              idempotencyKey: `import:${batchId}:${row.id}:matter`,
            },
            { prismaOverride: prisma, tx }
          );
          const resultMatterId = matterResult.matter.id;

          await tx.matter.update({
            where: { id: resultMatterId },
            data: {
              paperFileCode: norm.paper_file_code ?? null,
              verificationStatus:
                (norm.review_status as MigrationVerificationStatus | null) ?? 'UNREVIEWED',
              verifiedByName: norm.reviewer_name ?? null,
              verifiedDate: norm.review_date ? new Date(`${norm.review_date}T00:00:00.000Z`) : null,
            },
          });

          await tx.importSourceLink.create({
            data: {
              sourceNamespace: prep.sourceNamespace,
              entityType: ImportEntityType.MATTER,
              sourceRowId: row.sourceRowId,
              targetId: resultMatterId,
              payloadHash: row.rowHash,
              importBatchId: batchId,
              importRowId: row.id,
              createdById: authorizedActor.id,
            },
          });

          let resultProceedingId: string | null = null;
          let resultHearingId: string | null = null;

          if (norm.court_name) {
            const isCompleteProceeding = Boolean(
              norm.register_type && norm.case_number && norm.case_year
            );
            const proceedingDto = await addProceeding(
              authorizedActor,
              {
                matterId: resultMatterId,
                courtId: norm.court_name,
                instance: 'FIRST_INSTANCE',
                registerType: norm.register_type ?? undefined,
                numberText: norm.case_number ?? undefined,
                yearLabel: norm.case_year ?? undefined,
                status: isCompleteProceeding ? 'ACTIVE' : 'DRAFT',
                idempotencyKey: `import:${batchId}:${row.id}:proceeding`,
              },
              { prismaOverride: prisma, tx }
            );
            resultProceedingId = proceedingDto.id;

            await tx.importSourceLink.create({
              data: {
                sourceNamespace: prep.sourceNamespace,
                entityType: ImportEntityType.PROCEEDING,
                sourceRowId: row.sourceRowId,
                targetId: resultProceedingId,
                payloadHash: row.rowHash,
                importBatchId: batchId,
                importRowId: row.id,
                createdById: authorizedActor.id,
              },
            });

            if (norm.next_hearing_date) {
              const hearingDto = await scheduleHearing(
                authorizedActor,
                {
                  proceedingId: resultProceedingId,
                  hearingDate: norm.next_hearing_date,
                  hearingTime: norm.next_hearing_time ?? undefined,
                  idempotencyKey: `import:${batchId}:${row.id}:hearing`,
                },
                { prismaOverride: prisma, tx }
              );
              resultHearingId = hearingDto.id;

              await tx.importSourceLink.create({
                data: {
                  sourceNamespace: prep.sourceNamespace,
                  entityType: ImportEntityType.HEARING,
                  sourceRowId: row.sourceRowId,
                  targetId: resultHearingId,
                  payloadHash: row.rowHash,
                  importBatchId: batchId,
                  importRowId: row.id,
                  createdById: authorizedActor.id,
                },
              });
            }
          }

          const outcomeCode =
            row.willCreateDraftMatter || row.willCreateDraftProceeding
              ? 'COMMITTED_DRAFT'
              : 'COMMITTED';

          await tx.importRow.update({
            where: { id: row.id },
            data: {
              status: ImportRowStatus.COMMITTED,
              outcomeCode,
              resultPartyId,
              resultMatterId,
              resultProceedingId,
              resultHearingId,
              committedAt: now,
            },
          });
        });
      } catch (rowErr) {
        if (!isRowDomainCommitError(rowErr)) {
          throw rowErr;
        }
        const existingRow = await prisma.importRow.findUnique({
          where: { id: rowId },
          select: { errors: true },
        });
        const prevErrors = Array.isArray(existingRow?.errors)
          ? (existingRow.errors as unknown as ImportRowIssueDTO[])
          : [];
        await prisma.importRow.update({
          where: { id: rowId },
          data: {
            status: ImportRowStatus.INVALID,
            outcomeCode: 'ROW_COMMIT_FAILED',
            errors: [
              ...prevErrors,
              {
                code: 'ROW_COMMIT_FAILED',
                message: redactErrorMessage(rowErr),
              },
            ] as unknown as Prisma.InputJsonValue,
          },
        });
      }

      processedUnits++;
    }
  } catch (loopErr) {
    await prisma.$transaction(async (tx) => {
      const allRows = await tx.importRow.findMany({ where: { batchId } });
      const committedCount = allRows.filter((r) => r.status === ImportRowStatus.COMMITTED).length;
      const skippedCount = allRows.filter((r) => r.status === ImportRowStatus.SKIPPED).length;
      const invalidCount = allRows.filter((r) => r.status === ImportRowStatus.INVALID).length;
      await tx.importBatch.update({
        where: { id: batchId },
        data: {
          status: committedCount > 0 ? ImportBatchStatus.PARTIALLY_COMMITTED : ImportBatchStatus.FAILED,
          committedRows: committedCount,
          skippedRows: skippedCount,
          invalidRows: invalidCount,
          commitLeaseUntil: null,
          lastError: redactErrorMessage(loopErr),
          version: { increment: 1 },
        },
      });
    });
    throw loopErr;
  }

  await prisma.$transaction(async (tx) => {
    const allRows = await tx.importRow.findMany({ where: { batchId } });
    const committedCount = allRows.filter((r) => r.status === ImportRowStatus.COMMITTED).length;
    const skippedCount = allRows.filter((r) => r.status === ImportRowStatus.SKIPPED).length;
    const invalidCount = allRows.filter((r) => r.status === ImportRowStatus.INVALID).length;
    const pendingCount = allRows.filter((r) => r.status === ImportRowStatus.PENDING).length;

    const finalStatus: ImportBatchStatus =
      pendingCount === 0 && invalidCount === 0
        ? ImportBatchStatus.COMMITTED
        : committedCount > 0
          ? ImportBatchStatus.PARTIALLY_COMMITTED
          : ImportBatchStatus.FAILED;

    const refreshedExpiresAt = new Date(
      now.getTime() + getEnv().IMPORT_STAGING_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );

    const batch = await tx.importBatch.update({
      where: { id: batchId },
      data: {
        status: finalStatus,
        committedRows: committedCount,
        skippedRows: skippedCount,
        invalidRows: invalidCount,
        committedAt: now,
        closedAt: pendingCount === 0 ? now : null,
        ...(pendingCount === 0 ? { expiresAt: refreshedExpiresAt } : {}),
        commitLeaseUntil: null,
        lastError: null,
        version: { increment: 1 },
      },
    });

    if (batch.idempotencyRecordId) {
      await tx.idempotencyRecord.update({
        where: { id: batch.idempotencyRecordId },
        data: {
          status: 'COMPLETED',
          resultType: 'ImportBatch',
          resultId: batch.id,
          resultPayload: {
            batchId: batch.id,
            status: finalStatus,
            committedRows: committedCount,
            skippedRows: skippedCount,
            invalidRows: invalidCount,
          },
          completedAt: now,
        },
      });
    }

    await recordAuditEvent(tx, {
      userId: authorizedActor.id,
      action: 'COMMIT_IMPORT_BATCH',
      entityType: 'ImportBatch',
      entityId: batch.id,
      changedFields: {
        approvalMode: input.approvalMode,
        status: finalStatus,
        committedRows: committedCount,
        skippedRows: skippedCount,
        invalidRows: invalidCount,
      },
    });
  });

  return await getImportBatch(authorizedActor, batchId, options);
}

export async function listImportBatches(
  actor: Actor,
  limit = 20,
  options: ImportServiceOptions = {}
): Promise<ImportBatchSummaryDTO[]> {
  assertImportActor(actor);
  const prisma = options.prismaOverride ?? getPrismaClient();
  const batches = await prisma.importBatch.findMany({
    orderBy: [{ createdAt: 'desc' }],
    take: Math.min(Math.max(1, limit), 100),
  });
  return batches.map(mapBatchSummary);
}

export async function getImportBatch(
  actor: Actor,
  batchId: string,
  options: ImportServiceOptions = {}
): Promise<ImportBatchDetailDTO> {
  assertImportActor(actor);
  const prisma = options.prismaOverride ?? getPrismaClient();
  const batch = await prisma.importBatch.findUnique({
    where: { id: batchId },
    include: { rows: { orderBy: { rowNumber: 'asc' } } },
  });
  if (!batch) {
    throw new ImportNotFoundError();
  }
  const rollbackInspection = await inspectImportBatchRollbackInternal(prisma, batch);
  return {
    ...mapBatchSummary(batch),
    columnMapping: (batch.columnMapping as Record<string, string>) ?? {},
    rows: batch.rows.map(mapRowDTO),
    stagingRedacted: Boolean(batch.stagingCleanedUpAt),
    rollbackInspection,
  };
}

async function inspectImportBatchRollbackInternal(
  prisma: PrismaClient | Prisma.TransactionClient,
  batch: Prisma.ImportBatchGetPayload<{ include: { rows: true } }>
): Promise<ImportRollbackInspectionDTO> {
  if (batch.rolledBackAt) {
    return {
      canRollback: false,
      mode: 'ALREADY_ROLLED_BACK',
      blockers: [],
      summaryMessage: 'تم التراجع عن هذه الدفعة مسبقاً.',
    };
  }

  const committedRows = batch.rows.filter((r) => r.status === ImportRowStatus.COMMITTED);
  if (committedRows.length === 0) {
    return {
      canRollback: true,
      mode: 'DISCARD_UNCOMMITTED',
      blockers: [],
      summaryMessage: 'لم يتم اعتماد أي صفوف بعد؛ يمكن إلغاء المسودة بأمان.',
    };
  }

  const matterIds = Array.from(
    new Set(committedRows.map((r) => r.resultMatterId).filter((v): v is string => Boolean(v)))
  );
  const proceedingIds = Array.from(
    new Set(committedRows.map((r) => r.resultProceedingId).filter((v): v is string => Boolean(v)))
  );
  const hearingIds = Array.from(
    new Set(committedRows.map((r) => r.resultHearingId).filter((v): v is string => Boolean(v)))
  );

  const blockers: ImportRollbackBlockerDTO[] = [];

  if (matterIds.length > 0) {
    const [
      matters,
      taskBlocker,
      deadlineBlocker,
      docBlocker,
      uploadBlocker,
      txBlocker,
      feeBlocker,
      expenseBlocker,
      moneyLineBlocker,
      commNoteBlocker,
      authBlocker,
      extraProceedingBlocker,
      matterParties,
    ] = await Promise.all([
      prisma.matter.findMany({
        where: { id: { in: matterIds } },
        select: { id: true, version: true },
      }),
      prisma.task.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.deadline.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.document.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.uploadAttempt.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.moneyTransaction.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.feeAgreement.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.expense.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.moneyLine.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.communicationNote.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.matterAuthorization.findFirst({ where: { matterId: { in: matterIds } }, select: { matterId: true } }),
      prisma.proceeding.findFirst({
        where: {
          matterId: { in: matterIds },
          ...(proceedingIds.length > 0 ? { id: { notIn: proceedingIds } } : {}),
        },
        select: { matterId: true },
      }),
      prisma.matterParty.findMany({
        where: { matterId: { in: matterIds } },
        select: { matterId: true, partyId: true },
      }),
    ]);

    const expectedVersionByMatter = new Map<string, number>();
    const importedPartyByMatter = new Map<string, string | null>();
    for (const r of committedRows) {
      if (r.resultMatterId) {
        expectedVersionByMatter.set(r.resultMatterId, r.resultProceedingId ? 2 : 1);
        importedPartyByMatter.set(r.resultMatterId, r.resultPartyId ?? null);
      }
    }

    for (const m of matters) {
      const expectedVer = expectedVersionByMatter.get(m.id) ?? 1;
      if (m.version > expectedVer) {
        blockers.push({
          entityType: 'MATTER',
          entityId: m.id,
          reasonCode: 'MATTER_MODIFIED_AFTER_IMPORT',
          message: 'تم تعديل الملف بعد الاستيراد.',
        });
      }
    }

    const extraMatterParty = matterParties.find((mp) => {
      const expectedPartyId = importedPartyByMatter.get(mp.matterId) ?? null;
      return mp.partyId !== expectedPartyId;
    });

    const firstBlockingMatterId =
      taskBlocker?.matterId ??
      deadlineBlocker?.matterId ??
      docBlocker?.matterId ??
      uploadBlocker?.matterId ??
      txBlocker?.matterId ??
      feeBlocker?.matterId ??
      expenseBlocker?.matterId ??
      moneyLineBlocker?.matterId ??
      commNoteBlocker?.matterId ??
      authBlocker?.matterId ??
      extraProceedingBlocker?.matterId ??
      extraMatterParty?.matterId ??
      null;

    if (firstBlockingMatterId) {
      blockers.push({
        entityType: 'MATTER',
        entityId: firstBlockingMatterId,
        reasonCode: 'SUBSEQUENT_ACTIVITY_LINKED',
        message: 'توجد معاملات أو مستندات أو مهام أو قيود لاحقة مرتبطة بملفات هذه الدفعة.',
      });
    }
  }

  if (proceedingIds.length > 0) {
    const [extraHearingBlocker, modifiedProceedings] = await Promise.all([
      prisma.hearing.findFirst({
        where: {
          proceedingId: { in: proceedingIds },
          ...(hearingIds.length > 0 ? { id: { notIn: hearingIds } } : {}),
        },
        select: { proceedingId: true },
      }),
      prisma.proceeding.findMany({
        where: { id: { in: proceedingIds }, version: { gt: 1 } },
        select: { id: true },
      }),
    ]);
    if (extraHearingBlocker) {
      blockers.push({
        entityType: 'PROCEEDING',
        entityId: extraHearingBlocker.proceedingId,
        reasonCode: 'SUBSEQUENT_HEARINGS_LINKED',
        message: 'تمت إضافة جلسات لاحقة على القيد المستورد.',
      });
    }
    for (const p of modifiedProceedings) {
      blockers.push({
        entityType: 'PROCEEDING',
        entityId: p.id,
        reasonCode: 'PROCEEDING_MODIFIED_AFTER_IMPORT',
        message: 'تم تعديل القيد القضائي بعد الاستيراد.',
      });
    }
  }

  if (hearingIds.length > 0) {
    const [hearingResultBlocker, modifiedHearings] = await Promise.all([
      prisma.hearingResult.findFirst({
        where: { hearingId: { in: hearingIds } },
        select: { hearingId: true },
      }),
      prisma.hearing.findMany({
        where: { id: { in: hearingIds }, version: { gt: 1 } },
        select: { id: true },
      }),
    ]);
    if (hearingResultBlocker) {
      blockers.push({
        entityType: 'HEARING',
        entityId: hearingResultBlocker.hearingId,
        reasonCode: 'HEARING_RESULT_RECORDED',
        message: 'تم تسجيل نتيجة جلسة على موعد مستورد.',
      });
    }
    for (const h of modifiedHearings) {
      blockers.push({
        entityType: 'HEARING',
        entityId: h.id,
        reasonCode: 'HEARING_MODIFIED_AFTER_IMPORT',
        message: 'تم تعديل الجلسة بعد الاستيراد.',
      });
    }
  }

  if (blockers.length > 0) {
    return {
      canRollback: false,
      mode: 'BLOCKED_LATER_ACTIVITY',
      blockers,
      summaryMessage:
        'لا يمكن التراجع الحذفي عن الدفعة لوجود نشاط لاحق مرتبط بالسجلات؛ يجب استخدام التصحيحات الموثقة.',
    };
  }

  return {
    canRollback: true,
    mode: 'ARCHIVE_UNLINKED_RECORDS',
    blockers: [],
    summaryMessage: 'لا يوجد نشاط لاحق؛ يمكن أرشفة السجلات المستوردة وإلغاء جلساتها بأمان.',
  };
}

export async function inspectImportBatchRollback(
  actor: Actor,
  batchId: string,
  options: ImportServiceOptions = {}
): Promise<ImportRollbackInspectionDTO> {
  assertImportActor(actor);
  const prisma = options.prismaOverride ?? getPrismaClient();
  const batch = await prisma.importBatch.findUnique({
    where: { id: batchId },
    include: { rows: true },
  });
  if (!batch) {
    throw new ImportNotFoundError();
  }
  return inspectImportBatchRollbackInternal(prisma, batch);
}

export async function rollbackImportBatch(
  actor: Actor,
  input: RollbackImportInput,
  options: ImportServiceOptions = {}
): Promise<ImportRollbackResultDTO> {
  const authorizedActor = assertImportActor(actor);
  const prisma = options.prismaOverride ?? getPrismaClient();
  const now = options.now ? options.now() : new Date();

  const reason = input.reason?.trim() ?? '';
  if (reason.length < 3 || reason.length > 300) {
    throw new ImportValidationError('سبب التراجع مطلوب (من 3 إلى 300 حرف).', {
      reason: 'سبب التراجع غير صالح',
    });
  }

  const outcome = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "import_batch" WHERE "id" = ${input.batchId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new ImportNotFoundError();
    }

    const batch = await tx.importBatch.findUniqueOrThrow({
      where: { id: input.batchId },
      include: { rows: true },
    });

    if (batch.status === ImportBatchStatus.EXPIRED) {
      throw new ImportExpiredError('انتهت صلاحية هذه الدفعة ولا يمكن التراجع عنها.');
    }
    if (batch.rolledBackAt) {
      throw new ImportConflictError('تم التراجع عن هذه الدفعة مسبقاً.');
    }

    const inspection = await inspectImportBatchRollbackInternal(tx, batch);
    if (!inspection.canRollback) {
      await recordAuditEvent(tx, {
        userId: authorizedActor.id,
        action: 'IMPORT_ROLLBACK_BLOCKED',
        entityType: 'ImportBatch',
        entityId: batch.id,
        changedFields: {
          blockerCount: inspection.blockers.length,
          reasonCodes: inspection.blockers.map((b) => b.reasonCode),
        },
      });
      return { blocked: true as const, inspection };
    }

    const committedRows = batch.rows.filter((r) => r.status === ImportRowStatus.COMMITTED);
    const matterIds = Array.from(
      new Set(committedRows.map((r) => r.resultMatterId).filter((v): v is string => Boolean(v)))
    );
    const proceedingIds = Array.from(
      new Set(committedRows.map((r) => r.resultProceedingId).filter((v): v is string => Boolean(v)))
    );
    const hearingIds = Array.from(
      new Set(committedRows.map((r) => r.resultHearingId).filter((v): v is string => Boolean(v)))
    );

    if (hearingIds.length > 0) {
      await cancelSourceReminderJobsBatch(tx, 'Hearing', hearingIds, now);
      await tx.hearing.updateMany({
        where: { id: { in: hearingIds }, status: 'SCHEDULED' },
        data: {
          status: 'CANCELLED',
          cancellationReason: `تراجع دفعة استيراد: ${reason}`,
          updatedById: authorizedActor.id,
          version: { increment: 1 },
        },
      });
    }

    if (proceedingIds.length > 0) {
      await tx.proceeding.updateMany({
        where: { id: { in: proceedingIds }, archivedAt: null },
        data: {
          archivedAt: now,
          archiveReason: `تراجع دفعة استيراد: ${reason}`,
          updatedById: authorizedActor.id,
          version: { increment: 1 },
        },
      });
    }

    if (matterIds.length > 0) {
      await tx.matter.updateMany({
        where: { id: { in: matterIds }, archivedAt: null },
        data: {
          status: 'ARCHIVED',
          archivedAt: now,
          archiveReason: `تراجع دفعة استيراد: ${reason}`,
          updatedById: authorizedActor.id,
          version: { increment: 1 },
        },
      });
    }

    await tx.importRow.updateMany({
      where: { batchId: batch.id, status: ImportRowStatus.PENDING },
      data: {
        status: ImportRowStatus.SKIPPED,
        outcomeCode: 'BATCH_ROLLED_BACK',
      },
    });

    await tx.importRow.updateMany({
      where: { batchId: batch.id },
      data: {
        rawPayload: Prisma.DbNull,
        normalizedPayload: Prisma.DbNull,
        transformations: Prisma.DbNull,
        similarPartyCandidates: Prisma.DbNull,
      },
    });

    const previousStorageKey = batch.stagingStorageKey;

    await tx.importBatch.update({
      where: { id: batch.id },
      data: {
        rolledBackAt: now,
        rollbackReason: reason,
        closedAt: batch.closedAt ?? now,
        stagingStorageKey: null,
        stagingCleanedUpAt: batch.stagingCleanedUpAt ?? now,
        version: { increment: 1 },
      },
    });

    await recordAuditEvent(tx, {
      userId: authorizedActor.id,
      action: 'ROLLBACK_IMPORT_BATCH',
      entityType: 'ImportBatch',
      entityId: batch.id,
      changedFields: {
        mode: inspection.mode,
        archivedMatterCount: matterIds.length,
        cancelledHearingCount: hearingIds.length,
      },
    });

    return {
      blocked: false as const,
      archivedMatterIds: matterIds,
      cancelledHearingIds: hearingIds,
      previousStorageKey,
    };
  });

  if (outcome.blocked) {
    throw new ImportRollbackBlockedError(
      outcome.inspection.summaryMessage,
      outcome.inspection.blockers
    );
  }

  if (outcome.previousStorageKey) {
    await deleteImportStagingIfExists(outcome.previousStorageKey, options.storageRoot).catch(
      () => false
    );
  }

  const updated = await getImportBatch(authorizedActor, input.batchId, options);
  return {
    batch: updated,
    archivedMatterIds: outcome.archivedMatterIds,
    cancelledHearingIds: outcome.cancelledHearingIds,
  };
}

export interface ImportCleanupResult {
  expiredBatchesCount: number;
  cleanedBatchesCount: number;
  deletedFilesCount: number;
  sweptTempCount: number;
  restoreMode: boolean;
}

export async function cleanupExpiredImportStaging(
  options: ImportServiceOptions = {}
): Promise<ImportCleanupResult> {
  if (isWorkerDispatchDisabled()) {
    return {
      expiredBatchesCount: 0,
      cleanedBatchesCount: 0,
      deletedFilesCount: 0,
      sweptTempCount: 0,
      restoreMode: true,
    };
  }

  const prisma = options.prismaOverride ?? getPrismaClient();
  const now = options.now ? options.now() : new Date();

  const candidates = await prisma.importBatch.findMany({
    where: {
      expiresAt: { lte: now },
      OR: [
        { stagingCleanedUpAt: null },
        { status: { in: [ImportBatchStatus.DRAFT, ImportBatchStatus.VALIDATED] } },
      ],
    },
    take: 50,
    orderBy: { expiresAt: 'asc' },
  });

  let expiredBatchesCount = 0;
  let cleanedBatchesCount = 0;
  let deletedFilesCount = 0;

  for (const batch of candidates) {
    try {
      const txResult = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "import_batch" WHERE "id" = ${batch.id} FOR UPDATE SKIP LOCKED
        `;
        if (locked.length === 0) {
          return { skipped: true as const };
        }

        const fresh = await tx.importBatch.findUnique({ where: { id: batch.id } });
        if (
          !fresh ||
          fresh.expiresAt > now ||
          (fresh.commitLeaseUntil && fresh.commitLeaseUntil > now)
        ) {
          return { skipped: true as const };
        }

        const isUnapprovedAbandoned =
          fresh.status === ImportBatchStatus.DRAFT || fresh.status === ImportBatchStatus.VALIDATED;
        const storageKeyToDelete = fresh.stagingStorageKey;

        await tx.importRow.updateMany({
          where: { batchId: fresh.id },
          data: {
            rawPayload: Prisma.DbNull,
            normalizedPayload: Prisma.DbNull,
            transformations: Prisma.DbNull,
            similarPartyCandidates: Prisma.DbNull,
          },
        });

        await tx.importRow.updateMany({
          where: { batchId: fresh.id, status: ImportRowStatus.PENDING },
          data: {
            status: ImportRowStatus.SKIPPED,
            outcomeCode: 'BATCH_EXPIRED',
          },
        });

        await tx.importBatch.update({
          where: { id: fresh.id },
          data: {
            stagingStorageKey: null,
            stagingCleanedUpAt: fresh.stagingCleanedUpAt ?? now,
            ...(isUnapprovedAbandoned
              ? {
                  status: ImportBatchStatus.EXPIRED,
                  closedAt: fresh.closedAt ?? now,
                }
              : {}),
            version: { increment: 1 },
          },
        });

        return {
          skipped: false as const,
          isUnapprovedAbandoned,
          storageKeyToDelete,
        };
      });

      if (txResult.skipped) {
        continue;
      }

      if (txResult.storageKeyToDelete) {
        const deleted = await deleteImportStagingIfExists(
          txResult.storageKeyToDelete,
          options.storageRoot
        );
        if (deleted) {
          deletedFilesCount++;
        }
      }

      if (txResult.isUnapprovedAbandoned) {
        expiredBatchesCount++;
      }
      cleanedBatchesCount++;
    } catch (err) {
      await prisma.importBatch
        .update({
          where: { id: batch.id },
          data: {
            lastError: redactErrorMessage(err),
          },
        })
        .catch(() => {});
    }
  }

  const sweptTempCount = await sweepStaleImportTempFiles(
    60 * 60 * 1000,
    options.storageRoot,
    now.getTime()
  ).catch(() => 0);

  return {
    expiredBatchesCount,
    cleanedBatchesCount,
    deletedFilesCount,
    sweptTempCount,
    restoreMode: false,
  };
}