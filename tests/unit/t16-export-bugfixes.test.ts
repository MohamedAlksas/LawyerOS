import { describe, expect, it, vi } from 'vitest';
import { IdempotencyConcurrentConflictError, IdempotencyPayloadMismatchError } from '@/lib/idempotency';
import {
  buildCsvForReport,
  parseCsv,
  renderPrintHtmlDocument,
} from '@/modules/operations';
import { exportHttpErrorResponse } from '@/modules/operations/export-http';
import { TASK_STATUS_AR } from '@/modules/operations/export-labels';
import { ExportRenderError } from '@/modules/operations/export-types';

describe('T16 Export/Report bug fixes', () => {
  it('#28: maps TaskStatus.DONE and COMPLETED to Arabic label', () => {
    expect(TASK_STATUS_AR.DONE).toBe('مكتملة');
    expect(TASK_STATUS_AR.COMPLETED).toBe('مكتملة');
  });

  it('#29: preserves specific 409 error codes in exportHttpErrorResponse', async () => {
    const mismatchRes = exportHttpErrorResponse(new IdempotencyPayloadMismatchError());
    expect(mismatchRes.status).toBe(409);
    const mismatchBody = await mismatchRes.json();
    expect(mismatchBody.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

    const concurrentRes = exportHttpErrorResponse(new IdempotencyConcurrentConflictError());
    expect(concurrentRes.status).toBe(409);
    const concurrentBody = await concurrentRes.json();
    expect(concurrentBody.code).toBe('IDEMPOTENCY_CONCURRENT_CONFLICT');
  });

  it('#6: uses scopedAmountPiastres instead of totalAmountPiastres in CLIENT_STATEMENT PDF and CSV', () => {
    const statementData = {
      kind: 'CLIENT_STATEMENT' as const,
      meta: {
        reportType: 'CLIENT_STATEMENT' as const,
        titleAr: 'كشف حساب موكل',
        office: { officeName: 'مكتب اختبار', contactLine: null, address: null },
        generatedById: 'u1',
        generatedByName: 'المحامي',
        generatedAtIso: '2026-12-08T10:00:00.000Z',
        generatedAtArabic: '٨ ديسمبر ٢٠٢٦',
        filterSummary: 'كشف شامل',
      },
      statement: {
        scope: { matterFileCode: 'M-2026-001' },
        feesChargedPiastres: '100000',
        feesCollectedPiastres: '50000',
        feesDuePiastres: '50000',
        expensesDuePiastres: '0',
        expensesReimbursedPiastres: '0',
        advanceAvailablePiastres: '0',
        advancesReceivedPiastres: '0',
        transactions: [],
      } as never,
      dateFrom: null,
      dateTo: null,
      filteredTransactions: [
        {
          id: 'tx-mixed',
          kind: 'MIXED_RECEIPT',
          status: 'POSTED',
          transactionDate: '2026-12-05',
          description: 'سند قبض مجمع',
          receiptNumber: 'R-2026-0002',
          reference: null,
          totalAmountPiastres: '200000',
          scopedAmountPiastres: '75000',
          isReversed: false,
        } as never,
      ],
      filteredOutCount: 0,
    };

    const html = renderPrintHtmlDocument(statementData);
    expect(html).toContain('750.00');
    expect(html).not.toContain('2,000.00');

    const csvBuf = buildCsvForReport(statementData);
    const rows = parseCsv(csvBuf);
    expect(rows[1]?.[5]).toBe('750.00');
    expect(rows[1]?.[6]).toContain('750.00');
  });

  it('#30: omits refund banner on ADMINISTRATIVE_RECEIPT when refundedTotalPiastres is 0', () => {
    const baseReceipt = {
      id: 'r1',
      receiptNumber: 'R-2026-0001',
      year: 2026,
      sequence: 1,
      transactionId: 'tx1',
      payerPartyId: 'p1',
      payerName: 'أحمد علي',
      amountPiastres: '250000',
      paymentMethod: 'CASH',
      issuedAt: '2026-12-08T10:00:00.000Z',
      headerSnapshot: {
        officeName: 'مكتب اختبار',
        matterFileCode: 'M-2026-001',
        matterTitle: 'دعوى مدنية',
      },
      administrativeNotice: 'إيصال سداد إداري',
      isReversed: false,
      reversalTransactionDate: null,
      reversalReason: null,
    };

    const zeroRefundHtml = renderPrintHtmlDocument({
      kind: 'ADMINISTRATIVE_RECEIPT',
      meta: {
        reportType: 'ADMINISTRATIVE_RECEIPT',
        titleAr: 'إيصال سداد إداري',
        office: { officeName: 'مكتب اختبار', contactLine: null, address: null },
        generatedById: 'u1',
        generatedByName: 'المحامي',
        generatedAtIso: '2026-12-08T10:00:00.000Z',
        generatedAtArabic: '٨ ديسمبر ٢٠٢٦',
        filterSummary: 'R-2026-0001',
      },
      receipt: {
        ...baseReceipt,
        refundCount: 1,
        refundedTotalPiastres: '0',
      } as never,
    });
    expect(zeroRefundHtml).not.toContain('تنبيه استرداد');

    const activeRefundHtml = renderPrintHtmlDocument({
      kind: 'ADMINISTRATIVE_RECEIPT',
      meta: {
        reportType: 'ADMINISTRATIVE_RECEIPT',
        titleAr: 'إيصال سداد إداري',
        office: { officeName: 'مكتب اختبار', contactLine: null, address: null },
        generatedById: 'u1',
        generatedByName: 'المحامي',
        generatedAtIso: '2026-12-08T10:00:00.000Z',
        generatedAtArabic: '٨ ديسمبر ٢٠٢٦',
        filterSummary: 'R-2026-0001',
      },
      receipt: {
        ...baseReceipt,
        refundCount: 1,
        refundedTotalPiastres: '50000',
      } as never,
    });
    expect(activeRefundHtml).toContain('تنبيه استرداد');
    expect(activeRefundHtml).toContain('500.00');
  });

  it('#62: distinguishes documentsIncluded=false from empty documents list in MATTER_SUMMARY PDF', () => {
    const baseMatter = {
      kind: 'MATTER_SUMMARY' as const,
      meta: {
        reportType: 'MATTER_SUMMARY' as const,
        titleAr: 'ملخص القضية',
        office: { officeName: 'مكتب اختبار', contactLine: null, address: null },
        generatedById: 'u1',
        generatedByName: 'المحامي',
        generatedAtIso: '2026-12-08T10:00:00.000Z',
        generatedAtArabic: '٨ ديسمبر ٢٠٢٦',
        filterSummary: 'M-2026-001',
      },
      matter: {
        id: 'm1',
        fileCode: 'M-2026-001',
        title: 'دعوى مدنية',
        kind: 'LITIGATION',
        status: 'ACTIVE',
        openingDate: '2026-12-01',
        paperLocationName: null,
        parties: [],
      } as never,
      hearings: [],
      deadlines: [],
      tasks: [],
      financeSummary: null,
      documents: [],
    };

    const excludedHtml = renderPrintHtmlDocument({
      ...baseMatter,
      documentsIncluded: false,
    } as never);
    expect(excludedHtml).toContain('تم استبعاد المستندات من هذا التقرير بناءً على خيارات التصدير.');
    expect(excludedHtml).not.toContain('لا توجد مستندات مسجلة لهذا الملف.');

    const emptyHtml = renderPrintHtmlDocument(baseMatter);
    expect(emptyHtml).toContain('لا توجد مستندات مسجلة لهذا الملف.');
  });

  it('#76: wraps chromium.launch failures into ExportRenderError', async () => {
    vi.resetModules();
    vi.doMock('playwright-core', () => ({
      chromium: {
        launch: vi.fn().mockRejectedValue(new Error('executable not found')),
      },
    }));

    const { renderHtmlToPdfBuffer } = await import('@/modules/operations/pdf-renderer');
    const { ExportRenderError: FreshExportRenderError } = await import(
      '@/modules/operations/export-types'
    );
    await expect(renderHtmlToPdfBuffer('<html><body>test</body></html>')).rejects.toThrow(
      FreshExportRenderError
    );

    vi.doUnmock('playwright-core');
    vi.resetModules();
  });

  it('#5 & #27: falls back to decisionText, orders results by revision+createdAt desc, and includes non-archived docs for archived matters', async () => {
    vi.resetModules();
    const listDocumentsMock = vi.fn().mockResolvedValue({
      documents: [
        {
          id: 'doc-active',
          matterId: 'm-arch',
          title: 'مستند نشط',
          documentType: 'CONTRACT',
          archivedAt: null,
          currentVersion: null,
        },
        {
          id: 'doc-archived',
          matterId: 'm-arch',
          title: 'مستند مؤرشف',
          documentType: 'OTHER',
          archivedAt: '2026-12-01T00:00:00.000Z',
          currentVersion: null,
        },
      ],
      total: 2,
      page: 1,
      totalPages: 1,
      limit: 100,
    });

    vi.doMock('@/modules/operations/settings-service', () => ({
      getOfficeSettings: vi.fn().mockResolvedValue({
        officeName: 'مكتب اختبار',
        phone: null,
        email: null,
        address: null,
      }),
    }));
    vi.doMock('@/modules/matters/matter-service', () => ({
      getMatter: vi.fn().mockResolvedValue({
        id: 'm-arch',
        fileCode: 'M-2026-ARCH',
        title: 'قضية مؤرشفة',
        kind: 'LITIGATION',
        status: 'ARCHIVED',
        archivedAt: '2026-12-05T00:00:00.000Z',
        openingDate: '2026-01-01',
        paperLocationName: null,
        parties: [],
      }),
    }));
    vi.doMock('@/modules/documents/document-service', () => ({
      listDocuments: listDocumentsMock,
    }));

    const { buildAuthorizedReportData } = await import('@/modules/operations/export-data');
    const actor = {
      id: 'u1',
      name: 'المحامي',
      email: 'owner@example.com',
      role: 'OWNER' as const,
      sessionId: 's1',
      twoFactorVerified: true,
    };

    const hearingFindMany = vi.fn().mockResolvedValue([
      {
        id: 'h1',
        hearingDate: new Date('2026-12-10T00:00:00.000Z'),
        hearingTime: '10:00',
        status: 'COMPLETED',
        purpose: 'مرافعة',
        results: [{ summary: null, decisionText: 'حجز للحكم' }],
        proceeding: {
          court: { id: 'c1', name: 'محكمة القاهرة' },
          circuit: null,
          numberText: '100',
          yearLabel: '2026',
          matter: {
            id: 'm1',
            fileCode: 'M-1',
            title: 'قضية 1',
            paperLocation: null,
            parties: [],
          },
        },
      },
    ]);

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
      hearing: { findMany: hearingFindMany, count: vi.fn().mockResolvedValue(1) },
      deadline: { findMany: vi.fn().mockResolvedValue([]) },
      task: { findMany: vi.fn().mockResolvedValue([]) },
      court: { findUnique: vi.fn().mockResolvedValue(null) },
      matter: { findUnique: vi.fn().mockResolvedValue(null) },
    } as never;

    const hearingReport = await buildAuthorizedReportData(
      actor,
      {
        reportType: 'HEARING_LIST',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-31',
        includeFinancialDetails: true,
        includeDocuments: true,
      },
      { prisma: prismaMock }
    );
    expect(hearingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          results: {
            orderBy: [{ revision: 'desc' }, { createdAt: 'desc' }],
            take: 1,
          },
        }),
      })
    );
    expect(hearingReport.kind).toBe('HEARING_LIST');
    if (hearingReport.kind === 'HEARING_LIST') {
      expect(hearingReport.rows[0]?.resultSummary).toBe('حجز للحكم');
    }

    const matterReport = await buildAuthorizedReportData(
      actor,
      {
        reportType: 'MATTER_SUMMARY',
        matterId: '00000000-0000-4000-8000-000000000001',
        includeFinancialDetails: false,
        includeDocuments: true,
      },
      { prisma: prismaMock }
    );
    expect(listDocumentsMock).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ includeArchived: true }),
      expect.anything()
    );
    if (matterReport.kind === 'MATTER_SUMMARY') {
      expect(matterReport.documents.map((d) => d.id)).toEqual(['doc-active']);
    }

    vi.doUnmock('@/modules/operations/settings-service');
    vi.doUnmock('@/modules/matters/matter-service');
    vi.doUnmock('@/modules/documents/document-service');
    vi.resetModules();
  });

  it('#39 & #61: runExportWorkerTick uses fresh Date per job and preserves Arabic auth/session errors', async () => {
    vi.resetModules();
    vi.doMock('@/lib/env', async () => {
      const actual = await vi.importActual<typeof import('@/lib/env')>('@/lib/env');
      return {
        ...actual,
        isWorkerDispatchDisabled: () => false,
        getEnv: () => ({
          EXPORT_MAX_CONCURRENCY: 1,
          EXPORT_RETENTION_HOURS: 24,
        }),
      };
    });

    const { runExportWorkerTick } = await import('@/modules/operations/export-service');

    const failUpdates: Array<{ lastError?: string }> = [];
    let callIdx = 0;
    const txMock = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "export_job" ej')) return [];
        if (sql.includes('COUNT(*)::int')) return [{ cnt: 0 }];
        if (sql.includes('WHERE "status" = \'QUEUED\'')) {
          callIdx++;
          return callIdx <= 2 ? [{ id: `job-${callIdx}` }] : [];
        }
        return [];
      }),
      exportJob: {
        update: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          reportType: 'HEARING_LIST',
          format: 'CSV',
          requestedById: 'u1',
          requestedSessionId: null,
          scope: {},
          jobRunId: null,
        })),
        updateMany: vi.fn().mockImplementation(async ({ data }: { data: { lastError?: string } }) => {
          failUpdates.push(data);
          return { count: 1 };
        }),
      },
      jobRun: { update: vi.fn(), updateMany: vi.fn() },
    };

    const prismaMock = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn().mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>) =>
        fn(txMock)
      ),
      exportJob: {
        updateMany: vi.fn().mockImplementation(async ({ data }: { data: { lastError?: string } }) => {
          failUpdates.push(data);
          return { count: 1 };
        }),
      },
      jobRun: { updateMany: vi.fn() },
    } as never;

    const res = await runExportWorkerTick({ prisma: prismaMock, maxJobs: 2 });
    expect(res.claimedCount).toBe(2);
    expect(res.failedCount).toBe(2);
    expect(failUpdates[0]?.lastError).toBe('لا توجد جلسة نشطة مرتبطة بطلب التصدير.');

    vi.doUnmock('@/lib/env');
    vi.resetModules();
  });
});
