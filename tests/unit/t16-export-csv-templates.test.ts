import { describe, expect, it } from 'vitest';
import {
  buildCsvDocument,
  createExportJobSchema,
  escapeHtml,
  parseCsv,
  previewReportSchema,
  renderPrintHtmlDocument,
  sanitizeCsvCell,
  sanitizeZipFileName,
} from '@/modules/operations';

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
});