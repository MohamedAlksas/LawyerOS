import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImportBatchStatus, ImportRowStatus, type PrismaClient } from '@prisma/client';
import type { Actor } from '@/modules/identity/types';
import {
  InactiveReferenceSelectedError,
  MatterArchivedError,
  NotFoundError,
  ProceedingArchivedError,
} from '@/modules/matters/matter-types';
import {
  cleanupExpiredImportStaging,
  commitImport,
  inspectImportBatchRollback,
  previewImport,
} from '@/modules/operations/import-service';
import {
  sweepStaleImportTempFiles,
  verifyImportStagingExists,
  writeImportStagingAtomically,
} from '@/modules/operations/import-storage';
import { ImportStorageError } from '@/modules/operations/import-types';

const mockOpenMatter = vi.fn();
const mockAddProceeding = vi.fn();
const mockSaveParty = vi.fn();
const mockScheduleHearing = vi.fn();

vi.mock('@/modules/matters/matter-service', () => ({
  openMatter: (...args: unknown[]) => mockOpenMatter(...args),
  addProceeding: (...args: unknown[]) => mockAddProceeding(...args),
}));

vi.mock('@/modules/parties/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/parties/service')>();
  return {
    ...actual,
    findDuplicateWarnings: vi.fn().mockResolvedValue([]),
    saveParty: (...args: unknown[]) => mockSaveParty(...args),
  };
});

vi.mock('@/modules/scheduling/hearing-service', () => ({
  scheduleHearing: (...args: unknown[]) => mockScheduleHearing(...args),
}));

vi.mock('@/lib/audit', () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

const ACTOR: Actor = {
  id: '00000000-0000-0000-0000-000000000001',
  name: 'محامي الاختبار',
  email: 'lawyer@example.test',
  role: 'OWNER',
  sessionId: 'sess-1',
  twoFactorVerified: true,
};

describe('T17 import-storage fixes (#34, #65)', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lawoffice-import-storage-'));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('verifyImportStagingExists maps DocumentStoragePathError to ImportStorageError (#65)', async () => {
    await expect(verifyImportStagingExists('../escape.csv', tempRoot)).rejects.toThrow(
      ImportStorageError
    );
  });

  it('sweepStaleImportTempFiles skips unsafe filenames without aborting the sweep (#34)', async () => {
    const tmpDir = path.join(tempRoot, 'imports', 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const staleFile = path.join(tmpDir, 'stale-valid.part');
    await fs.writeFile(staleFile, 'old', 'utf8');
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(staleFile, oldTime, oldTime);

    const symlinkPath = path.join(tmpDir, 'bad-link.part');
    try {
      await fs.symlink(path.join(tempRoot, 'outside.txt'), symlinkPath);
    } catch {
      // On Windows without symlink privilege, test still verifies normal sweep
    }

    const deleted = await sweepStaleImportTempFiles(60 * 60 * 1000, tempRoot, Date.now());
    expect(deleted).toBe(1);
    await expect(fs.stat(staleFile)).rejects.toThrow();
  });
});

describe('T17 import-service fixes (#7, #8, #9, #10, #11, #32, #33, #37, #66)', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lawoffice-import-svc-'));
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('passes courtId to hasCompleteProceedingRegistration (#7) and matches all Arabic work_type & review_status literals (#8)', async () => {
    let createdRows: Array<Record<string, unknown>> = [];
    const now = new Date('2026-12-14T10:00:00.000Z');
    const storedBatch = {
      id: 'batch-1',
      sourceNamespace: 'test-ns',
      templateType: 'V1_LIMITED_SINGLE_FILE_MATTERS',
      templateVersion: '1.0',
      originalFilename: 'test.csv',
      fileSha256: 'abc',
      fileSizeBytes: 100,
      stagingStorageKey: 'i/2026/12/b1.csv',
      columnMapping: {},
      status: ImportBatchStatus.VALIDATED,
      approvalMode: null,
      totalRows: 3,
      validRows: 3,
      invalidRows: 0,
      duplicateRows: 0,
      committedRows: 0,
      skippedRows: 0,
      draftRecordRows: 0,
      ownerId: ACTOR.id,
      ownerName: ACTOR.name,
      previewedAt: now,
      committedAt: null,
      closedAt: null,
      expiresAt: new Date(now.getTime() + 86400_000),
      stagingCleanedUpAt: null,
      rolledBackAt: null,
      rollbackReason: null,
      lastError: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    const prismaMock = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      court: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'court-1', name: 'محكمة القاهرة الابتدائية', nameNormalized: 'محكمه القاهره الابتداييه' },
        ]),
      },
      practiceArea: { findMany: vi.fn().mockResolvedValue([]) },
      storageLocation: { findMany: vi.fn().mockResolvedValue([]) },
      importSourceLink: { findMany: vi.fn().mockResolvedValue([]) },
      importBatch: {
        findUnique: vi.fn().mockImplementation(async () => ({
          ...storedBatch,
          rows: createdRows.map((r, i) => ({
            ...r,
            id: `row-${i + 1}`,
            committedAt: null,
          })),
        })),
      },
      $transaction: vi.fn().mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
          importBatch: {
            create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
              storedBatch.id = data.id as string;
              return storedBatch;
            }),
          },
          importRow: {
            createMany: vi.fn().mockImplementation(async ({ data }: { data: Array<Record<string, unknown>> }) => {
              createdRows = data;
              return { count: data.length };
            }),
          },
        };
        return cb(tx);
      }),
    } as unknown as PrismaClient;

    const csv = [
      'source_row_id,matter_title,client_name,work_type,court_name,register_type,case_number,case_year,review_status',
      'R-1,دعوى 1,عميل 1,قضائي,محكمة القاهرة الابتدائية,مدني كلي,100,2026,تحتاج مراجعة',
      'R-2,دعوى 2,عميل 2,دعوى,محكمة القاهرة الابتدائية,مدني كلي,101,2026,بانتظار المراجعة',
      'R-3,ملف 3,عميل 3,أخرى,محكمة القاهرة الابتدائية,مدني كلي,102,2026,تمت المراجعة',
    ].join('\n');

    const detail = await previewImport(
      ACTOR,
      {
        sourceNamespace: 'test-ns',
        filename: 'test.csv',
        csvBytes: Buffer.from(csv, 'utf-8'),
      },
      { prismaOverride: prismaMock, storageRoot: tempRoot, now: () => now }
    );

    expect(detail.invalidRows).toBe(0);
    expect(detail.validRows).toBe(3);
    expect(detail.draftRecordRows).toBe(0);
    expect(createdRows).toHaveLength(3);
    expect(createdRows.every((r) => r.willCreateDraftProceeding === false)).toBe(true);
    expect((createdRows[0]!.normalizedPayload as Record<string, unknown>).work_type).toBe('LITIGATION');
    expect((createdRows[0]!.normalizedPayload as Record<string, unknown>).review_status).toBe('UNREVIEWED');
    expect((createdRows[1]!.normalizedPayload as Record<string, unknown>).work_type).toBe('LITIGATION');
    expect((createdRows[1]!.normalizedPayload as Record<string, unknown>).review_status).toBe('UNREVIEWED');
    expect((createdRows[2]!.normalizedPayload as Record<string, unknown>).work_type).toBe('OTHER');
    expect((createdRows[2]!.normalizedPayload as Record<string, unknown>).review_status).toBe('VERIFIED');
  });

  it('VALID_ONLY commit records per-row INVALID failures for InactiveReferenceSelectedError, NotFoundError, MatterArchivedError, ProceedingArchivedError (#9)', async () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    const rowsState = [
      {
        id: 'row-1',
        batchId: 'batch-1',
        rowNumber: 1,
        sourceRowId: 'R-1',
        entityType: 'MATTER',
        rowHash: 'h1',
        isDuplicateInBatch: false,
        rawPayload: {},
        normalizedPayload: { matter_title: 'M1', work_type: 'LITIGATION' },
        transformations: [],
        errors: [],
        warnings: [],
        similarPartyCandidates: null,
        partyResolution: null,
        willCreateDraftMatter: true,
        willCreateDraftProceeding: false,
        status: ImportRowStatus.PENDING as ImportRowStatus,
        outcomeCode: null as string | null,
        resultPartyId: null,
        resultMatterId: null,
        resultProceedingId: null,
        resultHearingId: null,
        committedAt: null,
      },
      {
        id: 'row-2',
        batchId: 'batch-1',
        rowNumber: 2,
        sourceRowId: 'R-2',
        entityType: 'MATTER',
        rowHash: 'h2',
        isDuplicateInBatch: false,
        rawPayload: {},
        normalizedPayload: { matter_title: 'M2', work_type: 'LITIGATION' },
        transformations: [],
        errors: [],
        warnings: [],
        similarPartyCandidates: null,
        partyResolution: null,
        willCreateDraftMatter: true,
        willCreateDraftProceeding: false,
        status: ImportRowStatus.PENDING as ImportRowStatus,
        outcomeCode: null as string | null,
        resultPartyId: null,
        resultMatterId: null,
        resultProceedingId: null,
        resultHearingId: null,
        committedAt: null,
      },
      {
        id: 'row-3',
        batchId: 'batch-1',
        rowNumber: 3,
        sourceRowId: 'R-3',
        entityType: 'MATTER',
        rowHash: 'h3',
        isDuplicateInBatch: false,
        rawPayload: {},
        normalizedPayload: { matter_title: 'M3', work_type: 'LITIGATION' },
        transformations: [],
        errors: [],
        warnings: [],
        similarPartyCandidates: null,
        partyResolution: null,
        willCreateDraftMatter: true,
        willCreateDraftProceeding: false,
        status: ImportRowStatus.PENDING as ImportRowStatus,
        outcomeCode: null as string | null,
        resultPartyId: null,
        resultMatterId: null,
        resultProceedingId: null,
        resultHearingId: null,
        committedAt: null,
      },
      {
        id: 'row-4',
        batchId: 'batch-1',
        rowNumber: 4,
        sourceRowId: 'R-4',
        entityType: 'MATTER',
        rowHash: 'h4',
        isDuplicateInBatch: false,
        rawPayload: {},
        normalizedPayload: { matter_title: 'M4', work_type: 'LITIGATION' },
        transformations: [],
        errors: [],
        warnings: [],
        similarPartyCandidates: null,
        partyResolution: null,
        willCreateDraftMatter: true,
        willCreateDraftProceeding: false,
        status: ImportRowStatus.PENDING as ImportRowStatus,
        outcomeCode: null as string | null,
        resultPartyId: null,
        resultMatterId: null,
        resultProceedingId: null,
        resultHearingId: null,
        committedAt: null,
      },
    ];

    const batchState: Record<string, unknown> = {
      id: 'batch-1',
      sourceNamespace: 'test-ns',
      templateType: 'V1_LIMITED_SINGLE_FILE_MATTERS',
      templateVersion: '1.0',
      originalFilename: 'test.csv',
      fileSha256: 'abc',
      fileSizeBytes: 100,
      stagingStorageKey: 'i/2026/12/b1.csv',
      columnMapping: {},
      status: ImportBatchStatus.VALIDATED,
      approvalMode: null,
      totalRows: 4,
      validRows: 4,
      invalidRows: 0,
      duplicateRows: 0,
      committedRows: 0,
      skippedRows: 0,
      draftRecordRows: 4,
      ownerId: ACTOR.id,
      ownerName: ACTOR.name,
      previewedAt: now,
      committedAt: null,
      closedAt: null,
      expiresAt: new Date(now.getTime() + 86400_000),
      stagingCleanedUpAt: null,
      rolledBackAt: null,
      rollbackReason: null,
      commitIdempotencyKey: null,
      commitPayloadHash: null,
      commitLeaseUntil: null,
      idempotencyRecordId: null,
      lastError: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    mockOpenMatter
      .mockRejectedValueOnce(new InactiveReferenceSelectedError('inactive ref'))
      .mockRejectedValueOnce(new NotFoundError('not found'))
      .mockRejectedValueOnce(new MatterArchivedError('matter archived'))
      .mockRejectedValueOnce(new ProceedingArchivedError('proc archived'));

    const prismaMock = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      importBatch: {
        findUnique: vi.fn().mockImplementation(async () => ({ ...batchState, rows: rowsState })),
        findUniqueOrThrow: vi.fn().mockImplementation(async () => ({ ...batchState, rows: rowsState })),
        update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(batchState, data);
          return batchState;
        }),
      },
      importRow: {
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) =>
          rowsState.find((r) => r.id === where.id) ?? null
        ),
        findUniqueOrThrow: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) =>
          rowsState.find((r) => r.id === where.id)!
        ),
        findMany: vi.fn().mockImplementation(async () => rowsState),
        update: vi.fn().mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = rowsState.find((r) => r.id === where.id)!;
          Object.assign(row, data);
          return row;
        }),
      },
      idempotencyRecord: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'idem-1' }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      importSourceLink: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      party: { findMany: vi.fn().mockResolvedValue([]) },
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'batch-1', rolledBackAt: null, commitIdempotencyKey: 'key-1' }]),
      $transaction: vi.fn().mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prismaMock)),
    } as unknown as PrismaClient;

    const result = await commitImport(
      ACTOR,
      { batchId: 'batch-1', approvalMode: 'VALID_ONLY', idempotencyKey: 'key-1' },
      { prismaOverride: prismaMock, now: () => now }
    );

    expect(result.status).toBe('FAILED');
    expect(result.invalidRows).toBe(4);
    expect(rowsState.every((r) => r.status === ImportRowStatus.INVALID && r.outcomeCode === 'ROW_COMMIT_FAILED')).toBe(true);
  });

  it('constrains loopErr updateMany with commitIdempotencyKey (#10), sets committedAt on PARTIALLY_COMMITTED (#66), and updates exact IdempotencyRecord on IN_PROGRESS retry (#32)', async () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    const rowsState = [
      {
        id: 'row-1',
        batchId: 'batch-1',
        rowNumber: 1,
        sourceRowId: 'R-1',
        entityType: 'MATTER',
        rowHash: 'h1',
        isDuplicateInBatch: false,
        rawPayload: {},
        normalizedPayload: { matter_title: 'M1', work_type: 'LITIGATION' },
        transformations: [],
        errors: [],
        warnings: [],
        similarPartyCandidates: null,
        partyResolution: null,
        willCreateDraftMatter: true,
        willCreateDraftProceeding: false,
        status: ImportRowStatus.PENDING as ImportRowStatus,
        outcomeCode: null as string | null,
        resultPartyId: null,
        resultMatterId: null,
        resultProceedingId: null,
        resultHearingId: null,
        committedAt: null,
      },
      {
        id: 'row-2',
        batchId: 'batch-1',
        rowNumber: 2,
        sourceRowId: 'R-2',
        entityType: 'MATTER',
        rowHash: 'h2',
        isDuplicateInBatch: false,
        rawPayload: {},
        normalizedPayload: { matter_title: 'M2', work_type: 'LITIGATION' },
        transformations: [],
        errors: [],
        warnings: [],
        similarPartyCandidates: null,
        partyResolution: null,
        willCreateDraftMatter: true,
        willCreateDraftProceeding: false,
        status: ImportRowStatus.PENDING as ImportRowStatus,
        outcomeCode: null as string | null,
        resultPartyId: null,
        resultMatterId: null,
        resultProceedingId: null,
        resultHearingId: null,
        committedAt: null,
      },
    ];

    const batchState: Record<string, unknown> = {
      id: 'batch-1',
      sourceNamespace: 'test-ns',
      templateType: 'V1_LIMITED_SINGLE_FILE_MATTERS',
      templateVersion: '1.0',
      originalFilename: 'test.csv',
      fileSha256: 'abc',
      fileSizeBytes: 100,
      stagingStorageKey: 'i/2026/12/b1.csv',
      columnMapping: {},
      status: ImportBatchStatus.VALIDATED,
      approvalMode: null,
      totalRows: 2,
      validRows: 2,
      invalidRows: 0,
      duplicateRows: 0,
      committedRows: 0,
      skippedRows: 0,
      draftRecordRows: 2,
      ownerId: ACTOR.id,
      ownerName: ACTOR.name,
      previewedAt: now,
      committedAt: null,
      closedAt: null,
      expiresAt: new Date(now.getTime() + 86400_000),
      stagingCleanedUpAt: null,
      rolledBackAt: null,
      rollbackReason: null,
      commitIdempotencyKey: 'other-stale-key',
      commitPayloadHash: null,
      commitLeaseUntil: null,
      idempotencyRecordId: 'other-idem-id',
      lastError: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    mockOpenMatter.mockResolvedValue({ matter: { id: 'matter-1' } });

    const updateManyBatchCalls: Array<Record<string, unknown>> = [];
    const updateManyIdemCalls: Array<Record<string, unknown>> = [];
    const existingIdem = {
      id: 'idem-retry-1',
      payloadHash: '03037e102e9f2f2b74d6e80ec68e6b4fd3eb1e8375a6f33a8955d7c6a43e15ea', // will be overridden below
      status: 'IN_PROGRESS',
    };

    const prismaMock = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      importBatch: {
        findUnique: vi.fn().mockImplementation(async () => ({ ...batchState, rows: rowsState })),
        findUniqueOrThrow: vi.fn().mockImplementation(async () => ({ ...batchState, rows: rowsState })),
        update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(batchState, data);
          return batchState;
        }),
        updateMany: vi.fn().mockImplementation(async (arg: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          updateManyBatchCalls.push(arg);
          if (arg.where.commitIdempotencyKey === batchState.commitIdempotencyKey) {
            Object.assign(batchState, arg.data);
            return { count: 1 };
          }
          return { count: 0 };
        }),
      },
      importRow: {
        findUniqueOrThrow: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) =>
          rowsState.find((r) => r.id === where.id)!
        ),
        findMany: vi.fn().mockImplementation(async () => rowsState),
        update: vi.fn().mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = rowsState.find((r) => r.id === where.id)!;
          Object.assign(row, data);
          return row;
        }),
      },
      idempotencyRecord: {
        findUnique: vi.fn().mockImplementation(async () => existingIdem),
        updateMany: vi.fn().mockImplementation(async (arg: Record<string, unknown>) => {
          updateManyIdemCalls.push(arg);
          return { count: 1 };
        }),
      },
      importSourceLink: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({}),
      },
      matter: {
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([]),
      },
      task: { findFirst: vi.fn().mockResolvedValue(null) },
      deadline: { findFirst: vi.fn().mockResolvedValue(null) },
      document: { findFirst: vi.fn().mockResolvedValue(null) },
      uploadAttempt: { findFirst: vi.fn().mockResolvedValue(null) },
      moneyTransaction: { findFirst: vi.fn().mockResolvedValue(null) },
      feeAgreement: { findFirst: vi.fn().mockResolvedValue(null) },
      expense: { findFirst: vi.fn().mockResolvedValue(null) },
      moneyLine: { findFirst: vi.fn().mockResolvedValue(null) },
      communicationNote: { findFirst: vi.fn().mockResolvedValue(null) },
      matterAuthorization: { findFirst: vi.fn().mockResolvedValue(null) },
      proceeding: { findFirst: vi.fn().mockResolvedValue(null) },
      matterParty: { findMany: vi.fn().mockResolvedValue([]) },
      $queryRaw: vi.fn().mockImplementation(async () => [
        { id: 'batch-1', rolledBackAt: null, commitIdempotencyKey: batchState.commitIdempotencyKey },
      ]),
      $transaction: vi.fn().mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prismaMock)),
    } as unknown as PrismaClient;

    // Match the canonical payload hash for { batchId: 'batch-1', approvalMode: 'VALID_ONLY', partyResolutions: {} }
    const crypto = await import('node:crypto');
    existingIdem.payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ batchId: 'batch-1', approvalMode: 'VALID_ONLY', partyResolutions: {} }))
      .digest('hex');

    await expect(
      commitImport(
        ACTOR,
        { batchId: 'batch-1', approvalMode: 'VALID_ONLY', idempotencyKey: 'retry-key-1' },
        { prismaOverride: prismaMock, now: () => now, _faultInjectAfterUnits: 1 }
      )
    ).rejects.toThrow();

    // #10: loopErr updateMany constrained by commitIdempotencyKey
    expect(updateManyBatchCalls[0]?.where).toMatchObject({
      id: 'batch-1',
      rolledBackAt: null,
      commitIdempotencyKey: 'retry-key-1',
    });
    // #66: committedAt set when PARTIALLY_COMMITTED
    expect(batchState.status).toBe(ImportBatchStatus.PARTIALLY_COMMITTED);
    expect(batchState.committedAt).toEqual(now);
    // #32: batch.idempotencyRecordId updated to existing IN_PROGRESS record, not left as 'other-idem-id'
    expect(batchState.idempotencyRecordId).toBe('idem-retry-1');

    // Retry same IN_PROGRESS key to completion -> updates exact IdempotencyRecord by key/scope
    const completed = await commitImport(
      ACTOR,
      { batchId: 'batch-1', approvalMode: 'VALID_ONLY', idempotencyKey: 'retry-key-1' },
      { prismaOverride: prismaMock, now: () => now }
    );
    expect(completed.status).toBe(ImportBatchStatus.COMMITTED);
    expect(updateManyIdemCalls[0]?.where).toEqual({
      actorId: ACTOR.id,
      commandType: 'commitImport',
      key: 'retry-key-1',
    });
  });

  it('rollback inspection blocks party deletion when MoneyTransaction.payeePartyId or UploadAttempt.partyId exists (#33)', async () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    const makePrisma = (hasPayeeTx: boolean, hasUpload: boolean) =>
      ({
        importBatch: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'batch-1',
            status: ImportBatchStatus.COMMITTED,
            rolledBackAt: null,
            commitLeaseUntil: null,
            rows: [
              {
                id: 'row-1',
                status: ImportRowStatus.COMMITTED,
                resultMatterId: null,
                resultProceedingId: null,
                resultHearingId: null,
                resultPartyId: 'party-created-1',
                partyResolution: { action: 'CREATE_NEW' },
              },
            ],
          }),
        },
        party: { findMany: vi.fn().mockResolvedValue([]) },
        matterParty: { findFirst: vi.fn().mockResolvedValue(null) },
        powerOfAttorney: { findFirst: vi.fn().mockResolvedValue(null) },
        communicationNote: { findFirst: vi.fn().mockResolvedValue(null) },
        document: { findFirst: vi.fn().mockResolvedValue(null) },
        uploadAttempt: {
          findFirst: vi.fn().mockResolvedValue(hasUpload ? { partyId: 'party-created-1' } : null),
        },
        moneyTransaction: {
          findFirst: vi
            .fn()
            .mockResolvedValue(
              hasPayeeTx ? { payerPartyId: 'other-party', payeePartyId: 'party-created-1' } : null
            ),
        },
      }) as unknown as PrismaClient;

    const payeeBlocked = await inspectImportBatchRollback(ACTOR, 'batch-1', {
      prismaOverride: makePrisma(true, false),
      now: () => now,
    });
    expect(payeeBlocked.canRollback).toBe(false);
    expect(payeeBlocked.blockers[0]?.entityId).toBe('party-created-1');
    expect(payeeBlocked.blockers[0]?.reasonCode).toBe('PARTY_LINKED_TO_OTHER_ACTIVITY');

    const uploadBlocked = await inspectImportBatchRollback(ACTOR, 'batch-1', {
      prismaOverride: makePrisma(false, true),
      now: () => now,
    });
    expect(uploadBlocked.canRollback).toBe(false);
    expect(uploadBlocked.blockers[0]?.entityId).toBe('party-created-1');
  });

  it('cleanupExpiredImportStaging locks and verifies batch state BEFORE unlinking staged CSV (#11)', async () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    const staged = await writeImportStagingAtomically({
      batchId: 'batch-lock-1',
      bytes: Buffer.from('source_row_id,matter_title\n1,test\n', 'utf-8'),
      overrideRoot: tempRoot,
      now,
    });

    const prismaLockedByAnother = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      importBatch: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'batch-lock-1',
            stagingStorageKey: staged.stagingStorageKey,
            commitLeaseUntil: null,
            expiresAt: new Date(now.getTime() - 1000),
          },
        ]),
      },
      $transaction: vi.fn().mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(0),
          // Simulate FOR UPDATE SKIP LOCKED returning no rows because another worker holds the lock
          $queryRaw: vi.fn().mockResolvedValue([]),
        };
        return cb(tx);
      }),
    } as unknown as PrismaClient;

    const res = await cleanupExpiredImportStaging({
      prismaOverride: prismaLockedByAnother,
      storageRoot: tempRoot,
      now: () => now,
    });

    expect(res.cleanedBatchesCount).toBe(0);
    expect(res.deletedFilesCount).toBe(0);
    // File must still exist on disk because lock was skipped!
    expect(await verifyImportStagingExists(staged.stagingStorageKey, tempRoot)).toBe(true);
  });
});
