import { describe, expect, it } from 'vitest';
import {
  buildCsvDocument,
  createExportJobSchema,
  escapeHtml,
  parseCsv,
  previewReportSchema,
  renderPrintHtmlDocument,
  sanitizeCsvCell,
  sanitizeExportRequestId,
  sanitizeZipFileName,
} from '@/modules/operations';
import { HEAD as exportDownloadHead, POST as exportDownloadPost } from '@/app/api/exports/[id]/download/route';

describe('T16 CSV formula neutralization & RFC 4180 (T16-TC-03)', () => {
  it('neutralizes all OWASP formula prefixes including whitespace/control-padded cells', () => {
    const payloads = [
      '=1+1',
      '+CMD("calc")',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '  =HYPERLINK("http://evil.example","click")',
      '\u0000+1+1',
    ];

    for (const p of payloads) {
      const neutralized = sanitizeCsvCell(p);
      expect(neutralized.startsWith("'")).toBe(true);
    }

    expect(sanitizeCsvCell('أحمد محمد علي')).toBe('أحمد محمد علي');
    expect(sanitizeCsvCell('15000.00')).toBe('15000.00');
  });

  it('round-trips Arabic text, commas, quotes, newlines, and neutralized formulas with UTF-8 BOM', () => {
    const headers = ['الاسم', 'الملاحظات', 'الصيغة'];
    const rows = [
      ['محمد "أبو" علي، المحامي', 'سطر أول\nسطر ثاني', '=CMD|"/C calc"!A0'],
      ['مكتب القصاص', 'قيمة عادية', '+1234'],
    ];

    const buf = buildCsvDocument(headers, rows);
    expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);

    const parsed = parseCsv(buf);
    expect(parsed).toEqual([
      headers,
      ['محمد "أبو" علي، المحامي', 'سطر أول\nسطر ثاني', '\'=CMD|"/C calc"!A0'],
      ['مكتب القصاص', 'قيمة عادية', "'+1234"],
    ]);
  });
});

describe('T16 ZIP filename sanitizer', () => {
  it('strips traversal, control characters, and Windows reserved names', () => {
    expect(sanitizeZipFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeZipFileName('..\\..\\secret\\file?.pdf')).toBe('file_.pdf');
    expect(sanitizeZipFileName('CON.txt')).toBe('file_CON.txt');
    expect(sanitizeZipFileName('توكيل رسمي عام.pdf')).toBe('توكيل رسمي عام.pdf');
    expect(sanitizeZipFileName('...')).toBe('document');
  });
});

describe('T16 Print HTML templates & Zod validation', () => {
  it('escapes HTML injection and preserves RTL, local font, unknown-time label, and administrative notice', () => {
    const html = renderPrintHtmlDocument({
      kind: 'HEARING_LIST',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-07',
      courtName: null,
      matterFileCode: null,
      meta: {
        reportType: 'HEARING_LIST',
        titleAr: 'كشف الجلسات',
        office: {
          officeName: 'مكتب <script>alert(1)</script> للمحاماة',
          contactLine: '01000000000',
          address: 'القاهرة',
        },
        generatedById: 'u1',
        generatedByName: 'الأستاذ أحمد',
        generatedAtIso: '2026-12-07T10:00:00.000Z',
        generatedAtArabic: '٧ ديسمبر ٢٠٢٦',
        filterSummary: 'الفترة: 2026-12-01 إلى 2026-12-07',
      },
      rows: [
        {
          hearingId: 'h1',
          hearingDate: '2026-12-07',
          hearingDateArabic: 'الإثنين 7 ديسمبر 2026',
          hearingTime: null,
          hearingTimeDisplay: 'الساعة غير محددة',
          status: 'مجدولة',
          matterId: 'm1',
          matterFileCode: 'M-2026-001',
          matterTitle: 'دعوى تعويض <b>مدني</b>',
          clientNames: 'موكل أول',
          courtName: 'محكمة شمال القاهرة',
          circuitName: 'الدائرة 3',
          caseNumberLabel: '1234 / 2026',
          paperLocationName: 'دولاب 2 - رف 4',
          purpose: 'تقديم مستندات',
          resultSummary: null,
        },
      ],
    });

    expect(html).toContain('<html lang="ar-EG" dir="rtl">');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain(escapeHtml('مكتب <script>alert(1)</script> للمحاماة'));
    expect(html).toContain('الساعة غير محددة');
    expect(html).toContain('LawOfficeArabic');
    expect(html).toContain('<bdi dir="ltr">M-2026-001</bdi>');
  });

  it('renders Cairo date (not UTC) for administrative receipts, Arabic payment method, and Arabic Matter/Statement labels', () => {
    // 22:30 UTC on Dec 8 is 00:30 Cairo (UTC+2) on Dec 9
    const receiptHtml = renderPrintHtmlDocument({
      kind: 'ADMINISTRATIVE_RECEIPT',
      meta: {
        reportType: 'ADMINISTRATIVE_RECEIPT',
        titleAr: 'إيصال سداد إداري',
        office: { officeName: 'مكتب اختبار', contactLine: null, address: null },
        generatedById: 'u1',
        generatedByName: 'المحامي',
        generatedAtIso: '2026-12-08T22:30:00.000Z',
        generatedAtArabic: '٩ ديسمبر ٢٠٢٦',
        filterSummary: 'إيصال رقم: R-2026-0001',
      },
      receipt: {
        id: 'r1',
        receiptNumber: 'R-2026-0001',
        year: 2026,
        sequence: 1,
        transactionId: 'tx1',
        payerPartyId: 'p1',
        payerName: 'أحمد علي',
        amountPiastres: '250000',
        paymentMethod: 'CASH',
        issuedAt: '2026-12-08T22:30:00.000Z',
        headerSnapshot: {
          officeName: 'مكتب اختبار',
          matterFileCode: 'M-2026-001',
          matterTitle: 'دعوى مدنية',
        } as never,
        administrativeNotice: 'إيصال سداد إداري — لا يُعد فاتورة ضريبية معتمدة.',
        isReversed: false,
        reversalTransactionDate: null,
        reversalReason: null,
      } as never,
    });
    expect(receiptHtml).toContain('٩ ديسمبر ٢٠٢٦');
    expect(receiptHtml).not.toContain('٨ ديسمبر ٢٠٢٦');
    expect(receiptHtml).toContain('نقدي');
    expect(receiptHtml).not.toContain('>CASH<');

    const matterHtml = renderPrintHtmlDocument({
      kind: 'MATTER_SUMMARY',
      meta: {
        reportType: 'MATTER_SUMMARY',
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
        paperLocationName: 'دولاب 1',
        parties: [
          {
            id: 'mp1',
            partyId: 'p1',
            partyName: 'موكل أول',
            role: 'CLIENT',
            isPrimaryContact: true,
          },
        ],
      } as never,
      hearings: [],
      deadlines: [
        {
          id: 'd1',
          title: 'موعد طعن بالاستئناف',
          dueDate: '2026-12-20',
          dueDateArabic: 'الأحد 20 ديسمبر 2026',
          status: 'مؤكد',
          priority: 'عادية',
        },
      ],
      tasks: [
        {
          id: 't1',
          title: 'تجهيز حافظة المستندات',
          dueDate: '2026-12-15',
          dueDateArabic: 'الثلاثاء 15 ديسمبر 2026',
          status: 'مفتوحة',
          priority: 'مرتفعة',
        },
      ],
      financeSummary: null,
      documents: [
        {
          id: 'doc1',
          title: 'صحيفة الدعوى',
          documentType: 'PLEADING',
          currentVersion: { originalFilename: 'claim.pdf' },
        } as never,
      ],
    });
    expect(matterHtml).toContain('نشطة');
    expect(matterHtml).toContain('موكل');
    expect(matterHtml).toContain('عريضة / صحيفة دعوى');
    expect(matterHtml).toContain('المواعيد القانونية');
    expect(matterHtml).toContain('موعد طعن بالاستئناف');
    expect(matterHtml).toContain('المهام');
    expect(matterHtml).toContain('تجهيز حافظة المستندات');
    expect(matterHtml).not.toContain('>ACTIVE<');
    expect(matterHtml).not.toContain('>CLIENT<');
    expect(matterHtml).not.toContain('>PLEADING<');

    const statementHtml = renderPrintHtmlDocument({
      kind: 'CLIENT_STATEMENT',
      meta: {
        reportType: 'CLIENT_STATEMENT',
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
        feesChargedPiastres: 100000n,
        feesCollectedPiastres: 50000n,
        feesDuePiastres: 50000n,
        expensesDuePiastres: 0n,
        expensesReimbursedPiastres: 0n,
        advanceAvailablePiastres: 0n,
        advancesReceivedPiastres: 0n,
        transactions: [],
      } as never,
      dateFrom: null,
      dateTo: null,
      filteredTransactions: [
        {
          id: 'tx1',
          kind: 'FEE_PAYMENT',
          status: 'POSTED',
          transactionDate: '2026-12-05',
          description: 'سداد دفعة',
          receiptNumber: 'R-2026-0001',
          reference: null,
          totalAmountPiastres: 50000n,
          isReversed: false,
        } as never,
      ],
      filteredOutCount: 0,
    });
    expect(statementHtml).toContain('سداد أتعاب');
    expect(statementHtml).toContain('مرحّل');
    expect(statementHtml).not.toContain('>FEE_PAYMENT<');
    expect(statementHtml).not.toContain('>POSTED<');
  });

  it('validates report scope and allowed formats via Zod', () => {
    expect(
      previewReportSchema.safeParse({
        reportType: 'HEARING_LIST',
        dateFrom: '2026-12-07',
        dateTo: '2026-12-01',
      }).success
    ).toBe(false);

    expect(
      createExportJobSchema.safeParse({
        reportType: 'ADMINISTRATIVE_RECEIPT',
        format: 'CSV',
        receiptId: '00000000-0000-4000-8000-000000000001',
        idempotencyKey: 'valid-key-1234',
      }).success
    ).toBe(false);

    expect(
      createExportJobSchema.safeParse({
        reportType: 'MATTER_ARCHIVE_ZIP',
        format: 'ZIP',
        matterId: '00000000-0000-4000-8000-000000000001',
        idempotencyKey: 'valid-key-1234',
      }).success
    ).toBe(true);
  });

  it('sanitizes x-request-id and rejects HEAD/POST on export download route with 405', async () => {
    expect(sanitizeExportRequestId('req-123_abc:1')).toBe('req-123_abc:1');
    expect(sanitizeExportRequestId('bad\r\nid')).toBeNull();
    expect(sanitizeExportRequestId('x'.repeat(129))).toBeNull();

    const headRes = await exportDownloadHead();
    expect(headRes.status).toBe(405);
    expect(headRes.headers.get('Allow')).toBe('GET');
    expect(headRes.headers.get('Cache-Control')).toBe('private, no-store');

    const postRes = await exportDownloadPost();
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('Allow')).toBe('GET');
  });

  it('neutralizes Unicode whitespace/BiDi before formula chars and strips RLO/trailing dots in zip names', () => {
    expect(sanitizeCsvCell('\u200F=SUM(A1)').startsWith("'")).toBe(true);
    expect(sanitizeCsvCell('\u3000+1+1').startsWith("'")).toBe(true);

    const sanitizedZip = sanitizeZipFileName(`\u202e${'a'.repeat(119)}.`);
    expect(sanitizedZip.includes('\u202e')).toBe(false);
    expect(sanitizedZip.endsWith('.')).toBe(false);
  });
});