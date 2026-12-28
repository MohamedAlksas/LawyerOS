import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Actor } from '@/modules/identity/types';
import {
  clearArchiveSelection,
  computeArchiveSelectionStats,
  createInitialArchiveSelectionState,
  isArchiveDocumentChecked,
  selectArchivePage,
  toggleArchiveDocument,
  buildArchiveExportSelectionPayload,
  evaluateArchiveExportEligibility,
  hasRestrictedArchiveSelection,
  isValidReviewableArchivePreview,
  type ArchiveDocMeta,
  type ArchiveSelectionStats,
} from '@/components/reports/archive-selection-state';
import {
  deleteImportStagingIfExists,
  writeImportStagingAtomically,
} from '@/modules/operations/import-storage';
import { ImportStorageError } from '@/modules/operations/import-types';
import { MAX_MATTER_ARCHIVE_BYTES } from '@/modules/operations/export-zip';
import type { MatterArchiveZipData } from '@/modules/operations/export-types';
import { verifyExtractedArchiveZip } from '../helpers/zip-integrity';
import {
  assertOrderedHearingCsv,
  computeExpectedHearingOrder,
  type HearingFixtureRecord,
} from '../helpers/csv-ordering-oracle';

const ACTOR: Actor = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'محامي الاختبار',
  email: 'lawyer@example.test',
  role: 'OWNER',
  sessionId: 'sess-1',
  twoFactorVerified: true,
};

describe('Pre-merge unit tests (P1-02, P1-03, P2-01, P2-03, P2-04)', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lawoffice-premerge-unit-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  describe('P1-02: deleteImportStagingIfExists', () => {
    it('enforces batch-ID prefix guard, returns DELETED vs NOT_FOUND, and redacts raw fs errors', async () => {
      const batchId = 'batch_123';
      const { stagingStorageKey } = await writeImportStagingAtomically({
        batchId,
        bytes: Buffer.from('source_row_id,matter_title\nM-1,قضية\n', 'utf8'),
        overrideRoot: tempRoot,
      });

      await expect(
        deleteImportStagingIfExists(stagingStorageKey, tempRoot, 'other_batch_999')
      ).rejects.toThrow(ImportStorageError);

      const errWithPath = Object.assign(new Error(`EACCES: permission denied, unlink '${tempRoot}'`), {
        code: 'EACCES',
      });
      await expect(
        deleteImportStagingIfExists(stagingStorageKey, tempRoot, batchId, async () => {
          throw errWithPath;
        })
      ).rejects.toMatchObject({
        name: 'ImportStorageError',
        message: 'تعذر حذف ملف الاستيراد المنتهي.',
      });

      const first = await deleteImportStagingIfExists(stagingStorageKey, tempRoot, batchId);
      expect(first).toBe('DELETED');

      const second = await deleteImportStagingIfExists(stagingStorageKey, tempRoot, batchId);
      expect(second).toBe('NOT_FOUND');
    });
  });

  describe('P1-03: CSV chunked reading & maxCsvRows ceiling', () => {
    it('reads hearings in 500-row chunks and rejects when count exceeds maxCsvRows', async () => {
      vi.resetModules();
      const { buildAuthorizedReportData } = await import('@/modules/operations/export-data');

      const makeHearing = (idx: number) => ({
        id: `h-${idx}`,
        hearingDate: new Date('2026-12-10T00:00:00.000Z'),
        hearingTime: '10:00',
        status: 'SCHEDULED',
        purpose: `جلسة ${idx}`,
        results: [],
        proceeding: {
          court: { id: 'c1', name: 'محكمة القاهرة' },
          circuit: null,
          numberText: String(idx),
          yearLabel: '2026',
          matter: {
            id: `m-${idx}`,
            fileCode: `M-${idx}`,
            title: `قضية ${idx}`,
            paperLocation: null,
            parties: [],
          },
        },
      });

      const findManyMock = vi.fn().mockImplementation(async ({ skip = 0, take = 500 }) => {
        const total = 1001;
        const end = Math.min(skip + take, total);
        const rows = [];
        for (let i = skip; i < end; i++) rows.push(makeHearing(i));
        return rows;
      });
      const countMock = vi.fn().mockResolvedValue(1001);

      const prismaMock = {
        officeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'singleton',
            officeName: 'مكتب اختبار',
            phone: null,
            email: null,
            address: null,
            timeZone: 'Africa/Cairo',
            version: 1,
            updatedAt: new Date('2026-12-01T00:00:00.000Z'),
          }),
        },
        $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            hearing: { count: countMock, findMany: findManyMock },
          })
        ),
        hearing: { count: countMock, findMany: findManyMock },
      } as never;

      const report = await buildAuthorizedReportData(
        ACTOR,
        {
          reportType: 'HEARING_LIST',
          dateFrom: '2026-12-01',
          dateTo: '2026-12-31',
          includeFinancialDetails: false,
          includeDocuments: false,
        },
        { prisma: prismaMock, outputMode: 'CSV', maxCsvRows: 1200 }
      );

      expect(report.kind).toBe('HEARING_LIST');
      if (report.kind === 'HEARING_LIST') {
        expect(report.rows).toHaveLength(1001);
        expect(report.truncated).toBe(false);
        expect(report.totalRowCount).toBe(1001);
      }
      expect(findManyMock).toHaveBeenCalledTimes(3);
      expect(findManyMock.mock.calls.map((c) => c[0].skip)).toEqual([0, 500, 1000]);

      await expect(
        buildAuthorizedReportData(
          ACTOR,
          {
            reportType: 'HEARING_LIST',
            dateFrom: '2026-12-01',
            dateTo: '2026-12-31',
            includeFinancialDetails: false,
            includeDocuments: false,
          },
          { prisma: prismaMock, outputMode: 'CSV', maxCsvRows: 1000 }
        )
      ).rejects.toMatchObject({ name: 'ExportValidationError' });
    });
  });

  describe('P2-01: SAME_BATCH_SHARED_CLIENT_INFO warning instead of INVALID error', () => {
    it('flags shared client_name/client_phone across distinct source_row_ids as WARNING, not INVALID', async () => {
      vi.resetModules();

      const createdRows: Array<{ rowNumber: number; status: string; warnings: unknown[]; errors: unknown[] }> = [];
      const storedBatch: Record<string, unknown> = {
        id: 'batch-p201',
        sourceNamespace: 'test-ns',
        templateType: 'V1_LIMITED_SINGLE_FILE_MATTERS',
        templateVersion: '1.0',
        originalFilename: 'shared-client.csv',
        fileSha256: 'hash',
        fileSizeBytes: 120,
        stagingStorageKey: 'i/2026/12/batch-p201.csv',
        columnMapping: {},
        status: 'VALIDATED',
        approvalMode: null,
        totalRows: 0,
        validRows: 0,
        invalidRows: 0,
        duplicateRows: 0,
        committedRows: 0,
        skippedRows: 0,
        draftRecordRows: 0,
        ownerId: ACTOR.id,
        ownerName: ACTOR.name,
        previewedAt: new Date(),
        committedAt: null,
        closedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        stagingCleanedUpAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        rows: createdRows,
      };
      const txMock = {
        systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
        importBatch: {
          create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
            Object.assign(storedBatch, data);
            return storedBatch;
          }),
          update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
            Object.assign(storedBatch, data);
            return storedBatch;
          }),
        },
        importRow: {
          createMany: vi.fn().mockImplementation(async ({ data }) => {
            createdRows.push(...data);
            return { count: data.length };
          }),
        },
      };

      const prismaMock = {
        systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
        importBatch: {
          findFirst: vi.fn().mockResolvedValue(null),
          findUnique: vi.fn().mockImplementation(async () => storedBatch),
        },
        importSourceLink: { findMany: vi.fn().mockResolvedValue([]) },
        matter: { findMany: vi.fn().mockResolvedValue([]) },
        party: { findMany: vi.fn().mockResolvedValue([]) },
        court: { findMany: vi.fn().mockResolvedValue([{ id: 'c1', name: 'محكمة القاهرة', isActive: true }]) },
        practiceArea: { findMany: vi.fn().mockResolvedValue([]) },
        storageLocation: { findMany: vi.fn().mockResolvedValue([]) },
        $transaction: vi.fn().mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>) =>
          fn(txMock)
        ),
      } as never;

      vi.doMock('@/lib/auth', () => ({ getPrismaClient: () => prismaMock }));
      vi.doMock('@/lib/prisma', () => ({ getPrismaClient: () => prismaMock }));
      vi.doMock('@/modules/parties/service', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@/modules/parties/service')>();
        return {
          ...actual,
          findDuplicateWarnings: vi.fn().mockResolvedValue([]),
        };
      });
      vi.doMock('@/lib/audit', () => ({
        recordAuditEvent: vi.fn().mockResolvedValue(undefined),
      }));

      const { previewImport } = await import('@/modules/operations/import-service');
      const { ImportRowStatus } = await import('@prisma/client');

      const csv = [
        'source_row_id,matter_title,client_name,client_phone,court_name,proceeding_number,proceeding_year',
        'SRC-1,قضية أولى,أحمد علي,+201000000001,محكمة القاهرة,101,2026',
        'SRC-2,قضية ثانية,أحمد علي,+201000000001,محكمة القاهرة,102,2026',
      ].join('\n');

      const preview = await previewImport(
        ACTOR,
        {
          sourceNamespace: 'test-ns',
          filename: 'shared-client.csv',
          csvBytes: Buffer.from(csv, 'utf8'),
        },
        { storageRoot: tempRoot }
      );

      expect(preview.validRows).toBe(2);
      expect(preview.invalidRows).toBe(0);
      expect(createdRows).toHaveLength(2);
      for (const row of createdRows) {
        expect(row.status).toBe(ImportRowStatus.PENDING);
        expect(row.errors).toEqual([]);
        expect(row.warnings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'SAME_BATCH_SHARED_CLIENT_INFO' }),
          ])
        );
      }
    });
  });

  describe('P2-03: 3-way commit verification in runExportWorkerTick', () => {
    it('handles CONFIRMED_COMMITTED, CONFIRMED_UNREFERENCED, and UNKNOWN accurately', async () => {
      vi.resetModules();

      const deleteMock = vi.fn().mockResolvedValue('DELETED');
      let lastWrittenKey: string | null = null;

      vi.doMock('@/modules/operations/export-storage', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@/modules/operations/export-storage')>();
        return {
          ...actual,
          writeExportArtifactAtomically: vi.fn().mockImplementation(async (params) => {
            lastWrittenKey = `${params.exportJobId}.${params.ext}`;
            return { storageKey: lastWrittenKey, sizeBytes: params.bytes.byteLength, sha256: 'abc' };
          }),
          deleteExportArtifactIfExists: (...args: unknown[]) => deleteMock(...args),
        };
      });

      vi.doMock('@/lib/env', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@/lib/env')>();
        return {
          ...actual,
          isWorkerDispatchDisabled: () => false,
          getEnv: () => ({ EXPORT_MAX_CONCURRENCY: 1, EXPORT_RETENTION_HOURS: 24 }),
        };
      });
      vi.doMock('@/modules/operations/export-data', () => ({
        buildAuthorizedReportData: vi.fn().mockResolvedValue({
          kind: 'HEARING_LIST',
          meta: { titleAr: 'كشف الجلسات', generatedAtIso: new Date().toISOString(), generatedByName: ACTOR.name },
          office: { officeName: 'مكتب', phone: null, email: null, address: null, timeZone: 'Africa/Cairo' },
          dateFrom: '2026-12-01',
          dateTo: '2026-12-31',
          rows: [],
          truncated: false,
          totalRowCount: 0,
        }),
        buildReportCsvBuffer: vi.fn().mockReturnValue(Buffer.from('a,b\n1,2\n', 'utf8')),
        buildCsvForReport: vi.fn().mockReturnValue(Buffer.from('a,b\n1,2\n', 'utf8')),
      }));
      vi.doMock('@/lib/audit', () => ({
        recordAuditEvent: vi.fn().mockResolvedValue(undefined),
      }));

      const { runExportWorkerTick } = await import('@/modules/operations/export-service');

      const makePrisma = (mode: 'COMMITTED' | 'UNREFERENCED' | 'UNKNOWN') => {
        let claimed = false;
        let txIdx = 0;
        let capturedLockedBy = 'w';
        const now = new Date();
        const prisma = {
          systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
          user: {
            findUnique: vi.fn().mockResolvedValue({
              id: ACTOR.id,
              name: ACTOR.name,
              email: ACTOR.email,
              role: ACTOR.role,
              twoFactorEnabled: true,
              credentialVersion: 1,
              twoFactors: [{ verified: true }],
              accounts: [],
            }),
          },
          session: {
            findUnique: vi.fn().mockResolvedValue({
              id: ACTOR.sessionId,
              userId: ACTOR.id,
              expiresAt: new Date(now.getTime() + 3600_000),
              createdAt: now,
              updatedAt: now,
              credentialVersion: 1,
            }),
          },
          $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
            txIdx++;
            if (txIdx === 1) {
              return fn({
                $executeRaw: vi.fn().mockResolvedValue(1),
                $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
                  const sql = strings.join(' ');
                  if (sql.includes('FROM "export_job" ej')) return [];
                  if (sql.includes('COUNT(*)::int')) return [{ cnt: 0 }];
                  if (sql.includes('WHERE "status" = \'QUEUED\'')) {
                    if (!claimed) {
                      claimed = true;
                      return [{ id: `job-${mode}` }];
                    }
                    return [];
                  }
                  return [];
                }),
                exportJob: {
                  update: vi.fn().mockResolvedValue({
                    id: `job-${mode}`,
                    reportType: 'HEARING_LIST',
                    format: 'CSV',
                    requestedById: ACTOR.id,
                    requestedSessionId: ACTOR.sessionId,
                    scope: { reportType: 'HEARING_LIST', dateFrom: '2026-12-01', dateTo: '2026-12-31' },
                    jobRunId: `jr-${mode}`,
                  }),
                },
                jobRun: {
                  update: vi.fn().mockImplementation(async ({ data }: { data: { lockedBy?: string } }) => {
                    if (data?.lockedBy) capturedLockedBy = data.lockedBy;
                    return {};
                  }),
                },
              });
            }
            if (txIdx === 2) {
              if (mode === 'UNREFERENCED') {
                throw new Error('transaction rolled back');
              }
              return fn({
                $queryRaw: vi.fn().mockResolvedValue([
                  { id: `jr-${mode}`, status: 'RUNNING', lockedBy: capturedLockedBy, leaseUntil: new Date(Date.now() + 60_000) },
                ]),
                exportJob: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
                jobRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
                auditEvent: { create: vi.fn() },
              });
            }
            return fn({
              exportJob: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
              jobRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
            });
          }),
          exportJob: {
            findUnique: vi.fn().mockImplementation(async () => {
              if (mode === 'COMMITTED') return { id: `job-${mode}`, status: 'READY', storageKey: lastWrittenKey };
              if (mode === 'UNREFERENCED') return { id: `job-${mode}`, status: 'GENERATING', storageKey: null };
              return null;
            }),
          },
        } as never;

        return prisma;
      };

      // 1. CONFIRMED_COMMITTED
      deleteMock.mockClear();
      const resCommitted = await runExportWorkerTick({
        prisma: makePrisma('COMMITTED'),
        storageRoot: tempRoot,
        maxJobs: 1,
        _faultInject: 'afterCommitLostAck',
      });
      expect(resCommitted.succeededCount).toBe(1);
      expect(resCommitted.failedCount).toBe(0);
      expect(deleteMock).not.toHaveBeenCalled();

      // 2. CONFIRMED_UNREFERENCED
      deleteMock.mockClear();
      const resUnref = await runExportWorkerTick({
        prisma: makePrisma('UNREFERENCED'),
        storageRoot: tempRoot,
        maxJobs: 1,
      });
      expect(resUnref.succeededCount).toBe(0);
      expect(resUnref.failedCount).toBe(1);
      expect(deleteMock).toHaveBeenCalledTimes(1);

      // 3. UNKNOWN
      deleteMock.mockClear();
      const resUnknown = await runExportWorkerTick({
        prisma: makePrisma('UNKNOWN'),
        storageRoot: tempRoot,
        maxJobs: 1,
        _faultInject: 'afterCommitLostAckAndVerifyFail',
      });
      expect(resUnknown.failedCount).toBe(1);
      expect(deleteMock).not.toHaveBeenCalled();
    });
  });

  describe('P2-04: buildMatterArchiveZipBuffer byte limits, duplicate filenames & manifest coverage', () => {
    it('enforces MAX_MATTER_ARCHIVE_BYTES (limit - 1, limit, limit + 1), deduplicates filenames, and writes coverage', async () => {
      vi.resetModules();
      vi.doMock('@/modules/operations/print-templates', () => ({
        renderPrintHtmlDocument: vi.fn().mockReturnValue('<html><body>stub</body></html>'),
      }));
      vi.doMock('@/modules/operations/pdf-renderer', () => ({
        renderHtmlToPdfBuffer: vi.fn().mockResolvedValue(Buffer.from('%PDF-1.4\nstub\n', 'utf8')),
      }));
      vi.doMock('@/modules/documents/document-service', () => ({
        authorizeDownload: vi.fn().mockImplementation(async (_actor, docId: string) => ({
          document: { id: docId, matterId: 'matter-1' },
          readBytes: async () => Buffer.from(`bytes-for-${docId}`, 'utf8'),
          close: async () => {},
        })),
      }));

      const { buildMatterArchiveZipBuffer: buildZip, MAX_MATTER_ARCHIVE_BYTES: LIMIT } = await import(
        '@/modules/operations/export-zip'
      );

      const baseSummary = {
        kind: 'MATTER_SUMMARY' as const,
        meta: {
          titleAr: 'ملخص قضية',
        },
        matter: {
          id: 'matter-1',
          fileCode: 'M-100',
          title: 'قضية اختبار',
        },
        hearings: [],
        financeSummary: null,
      };

      const zipMeta = {
        reportType: 'MATTER_ARCHIVE_ZIP' as const,
        titleAr: 'أرشيف القضية',
        office: { officeName: 'مكتب', address: null, contactLine: null },
        generatedById: ACTOR.id,
        generatedByName: ACTOR.name,
        generatedAtIso: '2026-12-15T10:00:00.000Z',
        generatedAtArabic: '2026-12-15 12:00',
        filterSummary: 'بدون تصفية',
      };

      const zipBuf = await buildZip({
        actor: ACTOR,
        data: {
          kind: 'MATTER_ARCHIVE_ZIP',
          summary: baseSummary as never,
          meta: zipMeta,
          readyDocuments: [
            {
              documentId: 'd1',
              versionId: 'v1',
              title: 'عقد',
              originalFileName: 'contract.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 12,
            },
            {
              documentId: 'd2',
              versionId: 'v2',
              title: 'عقد 2',
              originalFileName: 'contract.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 12,
            },
          ],
          totalReadyDocumentsCount: 3,
          totalReadyDocumentsBytes: 36,
          unavailableDocumentsCount: 1,
          documentsIntentionallyExcluded: false,
          documentsAccessRestricted: false,
          documentsPage: 1,
          documentsPageSize: 50,
          documentsTotalPages: 1,
          estimatedDocumentsBytes: 24,
          maxArchiveDocuments: 1000,
          maxArchiveBytes: LIMIT,
          exceedsDocumentCountLimit: false,
          exceedsByteLimit: false,
          exceedsArchiveLimit: false,
          isPartialSelection: true,
          selectedDocumentIds: ['d1', 'd2'],
        },
      });

      const entries = unzipSync(new Uint8Array(zipBuf));
      expect(Object.keys(entries)).toEqual(
        expect.arrayContaining([
          'matter-summary.pdf',
          'documents/001-contract.pdf',
          'documents/002-contract.pdf',
          'manifest.json',
        ])
      );
      const manifest = JSON.parse(strFromU8(entries['manifest.json']!));
      expect(manifest.coverage).toEqual({
        coverageStatus: 'PARTIAL_SELECTION',
        isCompleteArchive: false,
        includedDocumentCount: 2,
        totalReadyDocumentCount: 3,
        omittedReadyDocumentCount: 1,
        unavailableDocumentsCount: 1,
        documentsIntentionallyExcluded: false,
        documentsAccessRestricted: false,
        isPartialSelection: true,
        selectedDocumentIds: ['d1', 'd2'],
      });

      expect(LIMIT).toBe(MAX_MATTER_ARCHIVE_BYTES);
      const pdfLen = Buffer.from('%PDF-1.4\nstub\n', 'utf8').byteLength;

      // Note: authorizeDownload mock returns `bytes-for-${docId}` (tiny), while doc.sizeBytes is checked pre-download,
      // so mock authorizeDownload to return exact target byte length for true limit - 1 / limit / limit + 1 verification.
      const { authorizeDownload } = await import('@/modules/documents/document-service');
      const mockedAuthDownload = vi.mocked(authorizeDownload);
      mockedAuthDownload.mockImplementation(async (_actor, docId: string) => {
        const lenMatch = docId.match(/^d-exact-(\d+)$/);
        const buf = lenMatch ? Buffer.alloc(Number(lenMatch[1]), 0x41) : Buffer.from(`bytes-for-${docId}`, 'utf8');
        return {
          document: { id: docId, matterId: 'matter-1' } as never,
          readBytes: async () => buf,
          close: async () => {},
        } as never;
      });

      // Measure exact manifest.json byte length with a 9-digit sizeBytes (same digit width as ~209MB)
      const probeZip = await buildZip({
        actor: ACTOR,
        data: {
          kind: 'MATTER_ARCHIVE_ZIP',
          summary: baseSummary as never,
          meta: zipMeta,
          readyDocuments: [
            {
              documentId: 'd-exact-100000000',
              versionId: 'v-limit',
              title: 'حد أقصى',
              originalFileName: 'edge.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 100_000_000,
            },
          ],
          totalReadyDocumentsCount: 1,
          totalReadyDocumentsBytes: 100_000_000,
          unavailableDocumentsCount: 0,
          documentsIntentionallyExcluded: false,
          documentsAccessRestricted: false,
          documentsPage: 1,
          documentsPageSize: 50,
          documentsTotalPages: 1,
          estimatedDocumentsBytes: 100_000_000,
          maxArchiveDocuments: 1000,
          maxArchiveBytes: LIMIT,
          exceedsDocumentCountLimit: false,
          exceedsByteLimit: false,
          exceedsArchiveLimit: false,
          isPartialSelection: false,
          selectedDocumentIds: null,
        },
      });
      const probeEntries = unzipSync(new Uint8Array(probeZip));
      const manifestLen = probeEntries['manifest.json']!.byteLength;
      const remainingAtLimit = LIMIT - pdfLen - manifestLen;

      await expect(
        buildZip({
          actor: ACTOR,
          data: {
            kind: 'MATTER_ARCHIVE_ZIP',
            summary: baseSummary as never,
            meta: zipMeta,
            readyDocuments: [
              {
                documentId: `d-exact-${remainingAtLimit + 1}`,
                versionId: 'v-over',
                title: 'حد أقصى',
                originalFileName: 'edge.pdf',
                mimeType: 'application/pdf',
                sizeBytes: remainingAtLimit + 1,
              },
            ],
            totalReadyDocumentsCount: 1,
            totalReadyDocumentsBytes: remainingAtLimit + 1,
            unavailableDocumentsCount: 0,
            documentsIntentionallyExcluded: false,
            documentsAccessRestricted: false,
            documentsPage: 1,
            documentsPageSize: 50,
            documentsTotalPages: 1,
            estimatedDocumentsBytes: remainingAtLimit + 1,
            maxArchiveDocuments: 1000,
            maxArchiveBytes: LIMIT,
            exceedsDocumentCountLimit: false,
            exceedsByteLimit: true,
            exceedsArchiveLimit: true,
            isPartialSelection: false,
            selectedDocumentIds: null,
          },
        })
      ).rejects.toMatchObject({ name: 'ExportValidationError' });

      for (const delta of [-1, 0]) {
        const exactSize = remainingAtLimit + delta;
        const res = await buildZip({
          actor: ACTOR,
          data: {
            kind: 'MATTER_ARCHIVE_ZIP',
            summary: baseSummary as never,
            meta: zipMeta,
            readyDocuments: [
              {
                documentId: `d-exact-${exactSize}`,
                versionId: `v-${delta}`,
                title: 'حد أقصى',
                originalFileName: 'edge.pdf',
                mimeType: 'application/pdf',
                sizeBytes: exactSize,
              },
            ],
            totalReadyDocumentsCount: 1,
            totalReadyDocumentsBytes: exactSize,
            unavailableDocumentsCount: 0,
            documentsIntentionallyExcluded: false,
            documentsAccessRestricted: false,
            documentsPage: 1,
            documentsPageSize: 50,
            documentsTotalPages: 1,
            estimatedDocumentsBytes: exactSize,
            maxArchiveDocuments: 1000,
            maxArchiveBytes: LIMIT,
            exceedsDocumentCountLimit: false,
            exceedsByteLimit: false,
            exceedsArchiveLimit: false,
            isPartialSelection: false,
            selectedDocumentIds: null,
          },
        });
        expect(res.byteLength).toBeGreaterThan(0);
      }
    });
  });

  describe('R07: Archive cross-page selection state (50, 51, 80, 100 docs)', () => {
    const makeArchiveData = (total: number, page = 1, pageSize = 50, sizeEach = 1000): MatterArchiveZipData => {
      const start = (page - 1) * pageSize;
      const end = Math.min(start + pageSize, total);
      const readyDocuments = Array.from({ length: Math.max(0, end - start) }, (_, i) => {
        const idx = start + i + 1;
        return {
          documentId: `doc-${idx}`,
          versionId: `ver-${idx}`,
          title: `مستند ${idx}`,
          originalFileName: `doc-${idx}.pdf`,
          mimeType: 'application/pdf',
          sizeBytes: sizeEach,
        };
      });
      return {
        kind: 'MATTER_ARCHIVE_ZIP',
        meta: {
          reportType: 'MATTER_ARCHIVE_ZIP',
          titleAr: 'أرشيف القضية',
          office: { officeName: 'مكتب', address: null, contactLine: null },
          generatedById: ACTOR.id,
          generatedByName: ACTOR.name,
          generatedAtIso: '2026-12-15T10:00:00.000Z',
          generatedAtArabic: '2026-12-15 12:00',
          filterSummary: 'بدون تصفية',
        },
        summary: {
          kind: 'MATTER_SUMMARY',
          meta: {
            reportType: 'MATTER_SUMMARY',
            titleAr: 'ملخص قضية',
            office: { officeName: 'مكتب', address: null, contactLine: null },
            generatedById: ACTOR.id,
            generatedByName: ACTOR.name,
            generatedAtIso: '2026-12-15T10:00:00.000Z',
            generatedAtArabic: '2026-12-15 12:00',
            filterSummary: '',
          },
          matter: { id: 'm-1', fileCode: 'M-1', title: 'قضية' } as never,
          hearings: [],
          deadlines: [],
          tasks: [],
          financeSummary: null,
        } as never,
        readyDocuments,
        totalReadyDocumentsCount: total,
        totalReadyDocumentsBytes: total * sizeEach,
        unavailableDocumentsCount: 0,
        documentsIntentionallyExcluded: false,
        documentsAccessRestricted: false,
        documentsPage: page,
        documentsPageSize: pageSize,
        documentsTotalPages: Math.max(1, Math.ceil(total / pageSize)),
        estimatedDocumentsBytes: total * sizeEach,
        maxArchiveDocuments: 1000,
        maxArchiveBytes: MAX_MATTER_ARCHIVE_BYTES,
        exceedsDocumentCountLimit: total > 1000,
        exceedsByteLimit: total * sizeEach > MAX_MATTER_ARCHIVE_BYTES,
        exceedsArchiveLimit: total > 1000 || total * sizeEach > MAX_MATTER_ARCHIVE_BYTES,
        isPartialSelection: false,
        selectedDocumentIds: null,
        inventorySnapshotHash: 'a'.repeat(64),
      };
    };

    const toMeta = (d: MatterArchiveZipData['readyDocuments'][number]): ArchiveDocMeta => ({
      documentId: d.documentId,
      versionId: d.versionId,
      sizeBytes: d.sizeBytes,
      title: d.title,
      originalFileName: d.originalFileName,
    });

    it('preserves cross-page selections from default full-selection mode across 50, 51, 80, and 100 docs', () => {
      for (const n of [50, 51, 80, 100]) {
        const page1Data = makeArchiveData(n, 1, 50);
        const page1Docs = page1Data.readyDocuments.map(toMeta);
        let state = createInitialArchiveSelectionState();
        expect(computeArchiveSelectionStats(state, page1Data, true).selectedCount).toBe(n);

        // Uncheck 1 doc on page 1 without clearing first
        state = toggleArchiveDocument(state, page1Docs[0]!, false);
        expect(computeArchiveSelectionStats(state, page1Data, true).selectedCount).toBe(n - 1);
        expect(isArchiveDocumentChecked(state, page1Docs[0]!.documentId)).toBe(false);

        // Recheck restores N without duplicates
        state = toggleArchiveDocument(state, page1Docs[0]!, true);
        expect(computeArchiveSelectionStats(state, page1Data, true).selectedCount).toBe(n);
        expect(buildArchiveExportSelectionPayload(state, page1Data).excludedDocumentIds).toBeUndefined();

        if (n > 50) {
          const page2Data = makeArchiveData(n, 2, 50);
          const page2Docs = page2Data.readyDocuments.map(toMeta);
          // Uncheck 1 doc on page 2 directly from initial state
          const p2State = toggleArchiveDocument(createInitialArchiveSelectionState(), page2Docs[0]!, false);
          expect(computeArchiveSelectionStats(p2State, page2Data, true).selectedCount).toBe(n - 1);
          expect(buildArchiveExportSelectionPayload(p2State, page2Data)).toEqual({
            excludedDocumentIds: [page2Docs[0]!.documentId],
            expectedInventoryHash: 'a'.repeat(64),
          });
        }
      }

      // selectArchivePage preserves selections from other pages
      const data100P1 = makeArchiveData(100, 1, 50);
      const data100P2 = makeArchiveData(100, 2, 50);
      let subsetState = clearArchiveSelection();
      expect(buildArchiveExportSelectionPayload(subsetState, data100P1).selectedDocumentIds).toEqual([]);
      expect(computeArchiveSelectionStats(subsetState, data100P1, true).isEmptySubset).toBe(true);

      subsetState = toggleArchiveDocument(subsetState, toMeta(data100P1.readyDocuments[0]!), true);
      subsetState = selectArchivePage(subsetState, data100P2.readyDocuments.map(toMeta), false);
      expect(computeArchiveSelectionStats(subsetState, data100P2, true).selectedCount).toBe(51);
      expect(isArchiveDocumentChecked(subsetState, data100P1.readyDocuments[0]!.documentId)).toBe(true);

      const boundHash = 'b'.repeat(64);
      const crossPagePayload = buildArchiveExportSelectionPayload(
        toggleArchiveDocument(createInitialArchiveSelectionState(), toMeta(data100P2.readyDocuments[0]!), false),
        data100P2,
        boundHash
      );
      expect(crossPagePayload).toEqual({
        excludedDocumentIds: [data100P2.readyDocuments[0]!.documentId],
        expectedInventoryHash: boundHash,
      });

      const explicitPayload = buildArchiveExportSelectionPayload(subsetState, data100P2, boundHash);
      expect(explicitPayload.expectedInventoryHash).toBe(boundHash);
      expect(explicitPayload.selectedDocumentIds).toHaveLength(51);
      expect(explicitPayload.expectedDocumentVersions?.[data100P1.readyDocuments[0]!.documentId]).toBe(
        data100P1.readyDocuments[0]!.versionId
      );
      expect(explicitPayload.expectedDocumentVersions?.[data100P2.readyDocuments[0]!.documentId]).toBe(
        data100P2.readyDocuments[0]!.versionId
      );

      // Oversized transition (>200 MiB or 1001 docs)
      const oversized1001 = makeArchiveData(1001, 1, 50, 1000);
      const oversizedStats = computeArchiveSelectionStats(createInitialArchiveSelectionState(), oversized1001, true);
      expect(oversizedStats.exceedsCount).toBe(true);
      expect(oversizedStats.isOversized).toBe(true);

      // Single-doc final page (51 docs -> page 2 has 1 doc)
      const data51P2 = makeArchiveData(51, 2, 50);
      expect(data51P2.readyDocuments).toHaveLength(1);
      const singleFinalState = toggleArchiveDocument(
        createInitialArchiveSelectionState(),
        toMeta(data51P2.readyDocuments[0]!),
        false
      );
      expect(computeArchiveSelectionStats(singleFinalState, data51P2, true).selectedCount).toBe(50);
    });
  });

  describe('R10: verifyExtractedArchiveZip negative tamper detection', () => {
    it('passes on untampered ZIP and throws on tampered bytes, missing doc, swapped same-name contents, or extra file', () => {
      const buf1 = Buffer.from('%PDF-1.4 content-one-111', 'utf-8');
      const buf2 = Buffer.from('%PDF-1.4 content-two-222', 'utf-8');
      const sha1 = crypto.createHash('sha256').update(buf1).digest('hex');
      const sha2 = crypto.createHash('sha256').update(buf2).digest('hex');
      const expectedDocs = [
        { id: 'doc-1', originalFilename: 'doc.pdf', sha256: sha1, sizeBytes: buf1.byteLength },
        { id: 'doc-2', originalFilename: 'doc.pdf', sha256: sha2, sizeBytes: buf2.byteLength },
      ];
      const expectedCoverage = {
        coverageStatus: 'COMPLETE',
        isCompleteArchive: true,
        includedDocumentCount: 2,
        totalReadyDocumentCount: 2,
        omittedReadyDocumentCount: 0,
      };
      const baseManifest = {
        archiveType: 'PRIVATE_MATTER_EXPORT',
        matterId: 'm-1',
        coverage: expectedCoverage,
        entries: [
          { path: 'matter-summary.pdf', sizeBytes: 8, sha256: '0'.repeat(64) },
          { path: 'documents/001-doc.pdf', sizeBytes: buf1.byteLength, sha256: sha1, documentId: 'doc-1' },
          { path: 'documents/002-doc.pdf', sizeBytes: buf2.byteLength, sha256: sha2, documentId: 'doc-2' },
        ],
      };

      const validZip = zipSync({
        'matter-summary.pdf': strToU8('%PDF-1.4'),
        'documents/001-doc.pdf': buf1,
        'documents/002-doc.pdf': buf2,
        'manifest.json': strToU8(JSON.stringify(baseManifest)),
      });
      expect(
        verifyExtractedArchiveZip({ zipBytes: validZip, expectedDocs, expectedCoverage, expectedMatterId: 'm-1' })
          .extractedDocIds
      ).toEqual(['doc-1', 'doc-2']);

      // (a) 1 byte altered
      const alteredBuf1 = Buffer.from(buf1);
      alteredBuf1[alteredBuf1.length - 1] = 0x58;
      const alteredZip = zipSync({
        'matter-summary.pdf': strToU8('%PDF-1.4'),
        'documents/001-doc.pdf': alteredBuf1,
        'documents/002-doc.pdf': buf2,
        'manifest.json': strToU8(JSON.stringify(baseManifest)),
      });
      expect(() => verifyExtractedArchiveZip({ zipBytes: alteredZip, expectedDocs, expectedCoverage })).toThrow();

      // (b) 1 document entry missing
      const missingZip = zipSync({
        'matter-summary.pdf': strToU8('%PDF-1.4'),
        'documents/001-doc.pdf': buf1,
        'manifest.json': strToU8(JSON.stringify(baseManifest)),
      });
      expect(() => verifyExtractedArchiveZip({ zipBytes: missingZip, expectedDocs, expectedCoverage })).toThrow();

      // (c) swapped contents of the 2 same-named documents
      const swappedZip = zipSync({
        'matter-summary.pdf': strToU8('%PDF-1.4'),
        'documents/001-doc.pdf': buf2,
        'documents/002-doc.pdf': buf1,
        'manifest.json': strToU8(JSON.stringify(baseManifest)),
      });
      expect(() => verifyExtractedArchiveZip({ zipBytes: swappedZip, expectedDocs, expectedCoverage })).toThrow();

      // (d) unexpected extra file
      const extraFileZip = zipSync({
        'matter-summary.pdf': strToU8('%PDF-1.4'),
        'documents/001-doc.pdf': buf1,
        'documents/002-doc.pdf': buf2,
        'unexpected-secret.txt': strToU8('oops'),
        'manifest.json': strToU8(JSON.stringify(baseManifest)),
      });
      expect(() => verifyExtractedArchiveZip({ zipBytes: extraFileZip, expectedDocs, expectedCoverage })).toThrow();
    });
  });

  describe('R09: buildAuthorizedReportData default 25,000 CSV ceiling (mock-Prisma)', () => {
    it('allows 25,000 rows without maxCsvRows and rejects 25,001 with ExportValidationError', async () => {
      vi.doUnmock('@/modules/operations/export-data');
      vi.resetModules();
      const { buildAuthorizedReportData } = await import('@/modules/operations/export-data');

      const makeRow = (idx: number) => ({
        id: `h-${idx}`,
        hearingDate: new Date('2026-12-10T00:00:00.000Z'),
        hearingTime: '10:00',
        status: 'SCHEDULED',
        purpose: `جلسة ${idx}`,
        results: [],
        proceeding: {
          court: { id: 'c1', name: 'محكمة القاهرة' },
          circuit: null,
          numberText: String(idx),
          yearLabel: '2026',
          matter: { id: `m-${idx}`, fileCode: `M-${idx}`, title: `قضية ${idx}`, paperLocation: null, parties: [] },
        },
      });

      let mockTotal = 25_000;
      const prismaMock = {
        officeSettings: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'singleton',
            officeName: 'مكتب اختبار',
            phone: null,
            email: null,
            address: null,
            timeZone: 'Africa/Cairo',
            version: 1,
            updatedAt: new Date('2026-12-01T00:00:00.000Z'),
          }),
        },
        $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            hearing: {
              count: vi.fn().mockImplementation(async () => mockTotal),
              findMany: vi.fn().mockImplementation(async ({ skip = 0, take = 500 }) => {
                const end = Math.min(skip + take, mockTotal);
                const rows = [];
                for (let i = skip; i < end; i++) rows.push(makeRow(i));
                return rows;
              }),
            },
          })
        ),
      } as never;

      const okReport = await buildAuthorizedReportData(
        ACTOR,
        {
          reportType: 'HEARING_LIST',
          dateFrom: '2026-12-01',
          dateTo: '2026-12-31',
          includeFinancialDetails: false,
          includeDocuments: false,
        },
        { prisma: prismaMock, outputMode: 'CSV' }
      );
      expect(okReport.kind).toBe('HEARING_LIST');
      if (okReport.kind === 'HEARING_LIST') {
        expect(okReport.rows).toHaveLength(25_000);
        expect(okReport.truncated).toBe(false);
      }

      mockTotal = 25_001;
      await expect(
        buildAuthorizedReportData(
          ACTOR,
          {
            reportType: 'HEARING_LIST',
            dateFrom: '2026-12-01',
            dateTo: '2026-12-31',
            includeFinancialDetails: false,
            includeDocuments: false,
          },
          { prisma: prismaMock, outputMode: 'CSV' }
        )
      ).rejects.toMatchObject({ name: 'ExportValidationError' });
    }, 30_000);
  });

  describe('R11: assertOrderedHearingCsv negative detection', () => {
    it('passes on valid 505-row ordered CSV and throws on swapped 499/500 boundary, missing row, duplicate row, or excluded marker', () => {
      const fixtures: HearingFixtureRecord[] = Array.from({ length: 505 }, (_, i) => ({
        id: `00000000-0000-4000-8000-0001${String(i).padStart(8, '0')}`,
        hearingDateIso: '2027-02-10',
        hearingTime: i % 3 === 0 ? null : '10:00',
        createdAtMs: 1_700_000_000_000 + Math.floor(i / 5) * 1000,
        purposeMarker: `R11-M-${String(i).padStart(4, '0')}`,
      }));

      const expected = computeExpectedHearingOrder(fixtures);
      const header = ['رقم القضية', 'المحكمة', 'التاريخ', 'الوقت', 'الغرض', 'الحالة'];
      const toCsvRow = (f: HearingFixtureRecord) => [
        'M-1',
        'محكمة القاهرة',
        f.hearingDateIso,
        f.hearingTime ?? '',
        f.purposeMarker,
        'محددة',
      ];
      const validParsedRows = [header, ...expected.map(toCsvRow)];

      expect(() =>
        assertOrderedHearingCsv({
          parsedRows: validParsedRows,
          expectedFixtures: fixtures,
          excludedMarkers: ['R11-OUT-SCOPE'],
        })
      ).not.toThrow();

      // (a) Deliberately swapped pair across 500-row chunk boundary (499 / 500)
      const swappedRows = validParsedRows.map((r) => [...r]);
      const tmp = swappedRows[500]!;
      swappedRows[500] = swappedRows[501]!;
      swappedRows[501] = tmp;
      expect(() =>
        assertOrderedHearingCsv({ parsedRows: swappedRows, expectedFixtures: fixtures })
      ).toThrow();

      // (b) Missing record
      const missingRows = [...validParsedRows.slice(0, 250), ...validParsedRows.slice(251)];
      expect(() =>
        assertOrderedHearingCsv({ parsedRows: missingRows, expectedFixtures: fixtures })
      ).toThrow();

      // (c) Duplicated record (replaces row 251 with row 250)
      const duplicatedRows = validParsedRows.map((r) => [...r]);
      duplicatedRows[251] = [...validParsedRows[250]!];
      expect(() =>
        assertOrderedHearingCsv({ parsedRows: duplicatedRows, expectedFixtures: fixtures })
      ).toThrow();

      // (d) Out-of-scope marker present
      const excludedRows = validParsedRows.map((r) => [...r]);
      excludedRows[10]![4] = `${excludedRows[10]![4]} R11-OUT-SCOPE`;
      expect(() =>
        assertOrderedHearingCsv({
          parsedRows: excludedRows,
          expectedFixtures: fixtures,
          excludedMarkers: ['R11-OUT-SCOPE'],
        })
      ).toThrow();
    });
  });

  describe('R13: Archive export eligibility & reviewable preview validation', () => {
    const validHash = 'a'.repeat(64);
    const sampleDoc: ArchiveDocMeta = {
      documentId: 'doc-1',
      versionId: 'ver-1',
      sizeBytes: 1024,
      title: 'مستند اختبار',
      originalFileName: 'doc-1.pdf',
    };
    const okStats: ArchiveSelectionStats = {
      selectedCount: 1,
      selectedBytes: 1024,
      maxArchiveBytes: MAX_MATTER_ARCHIVE_BYTES,
      maxArchiveDocuments: 500,
      exceedsBytes: false,
      exceedsCount: false,
      isOversized: false,
      isEmptySubset: false,
      isPartialSubset: false,
    };

    it('evaluateArchiveExportEligibility enforces guard, preview, and selection rules', () => {
      const freshState = createInitialArchiveSelectionState();

      // non-MATTER_ARCHIVE_ZIP -> allowed
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'HEARING_LIST',
          isPreviewLoading: true,
          guardStatus: 'STALE_RECOVERY',
          includeDocuments: true,
          hasActiveArchivePreview: false,
          boundInventoryHash: null,
          selectionState: freshState,
          selectionStats: null,
        })
      ).toMatchObject({ allowed: true, reason: 'ALLOWED' });

      // FRESH scope without preview -> allowed (fresh-scope direct export preserved)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'FRESH',
          includeDocuments: true,
          hasActiveArchivePreview: false,
          boundInventoryHash: null,
          selectionState: freshState,
          selectionStats: null,
        })
      ).toMatchObject({ allowed: true, reason: 'ALLOWED' });

      // includeDocuments: false -> allowed (when not loading / not in recovery guard)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: false,
          hasActiveArchivePreview: false,
          boundInventoryHash: null,
          selectionState: { mode: 'EXPLICIT_SUBSET', selectedDocs: {} },
          selectionStats: { ...okStats, isEmptySubset: true },
        })
      ).toMatchObject({ allowed: true, reason: 'ALLOWED' });

      // isPreviewLoading: true -> blocked (PREVIEW_LOADING)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: true,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: validHash,
          selectionState: freshState,
          selectionStats: okStats,
        })
      ).toMatchObject({ allowed: false, reason: 'PREVIEW_LOADING' });

      // guardStatus === 'STALE_RECOVERY' -> blocked (STALE_RECOVERY_REQUIRED)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'STALE_RECOVERY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: validHash,
          selectionState: freshState,
          selectionStats: okStats,
        })
      ).toMatchObject({ allowed: false, reason: 'STALE_RECOVERY_REQUIRED' });

      // guardStatus === 'REFRESH_REQUIRED' -> blocked (REFRESH_REQUIRED)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'REFRESH_REQUIRED',
          includeDocuments: true,
          hasActiveArchivePreview: false,
          boundInventoryHash: null,
          selectionState: freshState,
          selectionStats: okStats,
        })
      ).toMatchObject({ allowed: false, reason: 'REFRESH_REQUIRED' });

      // restricted selection (excludedDocs / EXPLICIT_SUBSET / isOversized / isEmptySubset) with missing active preview or missing boundInventoryHash -> blocked (MISSING_PREVIEW_FOR_RESTRICTED_SELECTION)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: false,
          boundInventoryHash: validHash,
          selectionState: { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: { [sampleDoc.documentId]: sampleDoc } },
          selectionStats: { ...okStats, isPartialSubset: true },
        })
      ).toMatchObject({ allowed: false, reason: 'MISSING_PREVIEW_FOR_RESTRICTED_SELECTION' });

      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: null,
          selectionState: { mode: 'EXPLICIT_SUBSET', selectedDocs: { [sampleDoc.documentId]: sampleDoc } },
          selectionStats: { ...okStats, isPartialSubset: true },
        })
      ).toMatchObject({ allowed: false, reason: 'MISSING_PREVIEW_FOR_RESTRICTED_SELECTION' });

      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: false,
          boundInventoryHash: null,
          selectionState: freshState,
          selectionStats: { ...okStats, isOversized: true },
        })
      ).toMatchObject({ allowed: false, reason: 'MISSING_PREVIEW_FOR_RESTRICTED_SELECTION' });

      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: null,
          selectionState: freshState,
          selectionStats: { ...okStats, isEmptySubset: true },
        })
      ).toMatchObject({ allowed: false, reason: 'MISSING_PREVIEW_FOR_RESTRICTED_SELECTION' });

      // selectionStats.isOversized (with active preview & hash) -> blocked (OVERSIZED)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: validHash,
          selectionState: freshState,
          selectionStats: { ...okStats, isOversized: true, exceedsBytes: true },
        })
      ).toMatchObject({ allowed: false, reason: 'OVERSIZED' });

      // selectionStats.isEmptySubset (with active preview & hash) -> blocked (EMPTY_SUBSET)
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: validHash,
          selectionState: { mode: 'EXPLICIT_SUBSET', selectedDocs: {} },
          selectionStats: { ...okStats, selectedCount: 0, isEmptySubset: true },
        })
      ).toMatchObject({ allowed: false, reason: 'EMPTY_SUBSET' });

      // READY with valid preview + boundInventoryHash within limits -> allowed
      expect(
        evaluateArchiveExportEligibility({
          reportType: 'MATTER_ARCHIVE_ZIP',
          isPreviewLoading: false,
          guardStatus: 'READY',
          includeDocuments: true,
          hasActiveArchivePreview: true,
          boundInventoryHash: validHash,
          selectionState: { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: { [sampleDoc.documentId]: sampleDoc } },
          selectionStats: { ...okStats, isPartialSubset: true },
        })
      ).toMatchObject({ allowed: true, reason: 'ALLOWED' });
    });

    it('isValidReviewableArchivePreview validates shape, matter ID, pagination, and 64-hex hash', () => {
      const makePreview = (overrides: Record<string, unknown> = {}) => ({
        data: {
          kind: 'MATTER_ARCHIVE_ZIP',
          totalReadyDocumentsCount: 1,
          readyDocuments: [],
          documentsPage: 1,
          documentsTotalPages: 1,
          inventorySnapshotHash: validHash,
          summary: { matter: { id: 'matter-1' } },
          ...overrides,
        },
      });

      expect(isValidReviewableArchivePreview(makePreview(), 'matter-1', true)).toBe(true);
      expect(isValidReviewableArchivePreview(makePreview({ inventorySnapshotHash: null }), 'matter-1', false)).toBe(true);

      // Missing/invalid hash when includeDocuments: true
      expect(isValidReviewableArchivePreview(makePreview({ inventorySnapshotHash: null }), 'matter-1', true)).toBe(false);
      expect(isValidReviewableArchivePreview(makePreview({ inventorySnapshotHash: 'not-64-hex' }), 'matter-1', true)).toBe(false);
      expect(isValidReviewableArchivePreview(makePreview({ inventorySnapshotHash: 'A'.repeat(64) }), 'matter-1', true)).toBe(false);

      // Wrong matter.id
      expect(isValidReviewableArchivePreview(makePreview(), 'matter-2', true)).toBe(false);

      // Negative totalReadyDocumentsCount, missing readyDocuments, invalid documentsPage < 1
      expect(isValidReviewableArchivePreview(makePreview({ totalReadyDocumentsCount: -1 }), 'matter-1', true)).toBe(false);
      expect(isValidReviewableArchivePreview(makePreview({ readyDocuments: null }), 'matter-1', true)).toBe(false);
      expect(isValidReviewableArchivePreview(makePreview({ documentsPage: 0 }), 'matter-1', true)).toBe(false);
      expect(isValidReviewableArchivePreview(makePreview({ documentsTotalPages: 0 }), 'matter-1', true)).toBe(false);
      expect(isValidReviewableArchivePreview({ data: { kind: 'HEARING_LIST' } }, 'matter-1', true)).toBe(false);
    });

    it('hasRestrictedArchiveSelection detects subset/exclusion/limit states vs fresh state', () => {
      const freshState = createInitialArchiveSelectionState();
      expect(hasRestrictedArchiveSelection(freshState, okStats)).toBe(false);
      expect(hasRestrictedArchiveSelection(freshState, null)).toBe(false);

      expect(
        hasRestrictedArchiveSelection({ mode: 'EXPLICIT_SUBSET', selectedDocs: {} }, okStats)
      ).toBe(true);
      expect(
        hasRestrictedArchiveSelection(
          { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: { [sampleDoc.documentId]: sampleDoc } },
          okStats
        )
      ).toBe(true);
      expect(
        hasRestrictedArchiveSelection(freshState, { ...okStats, isPartialSubset: true })
      ).toBe(true);
      expect(
        hasRestrictedArchiveSelection(freshState, { ...okStats, isOversized: true })
      ).toBe(true);
      expect(
        hasRestrictedArchiveSelection(freshState, { ...okStats, isEmptySubset: true })
      ).toBe(true);
    });
  });
});
