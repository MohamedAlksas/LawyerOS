import { describe, expect, it } from 'vitest';
import {
  buildImportTemplateCsv,
  buildSyntheticSampleImportCsv,
  decodeStrictUtf8Csv,
  findUnmappedImportHeaders,
  hasMultiValueAmbiguity,
  parseStrictImportDate,
  parseStrictImportTime,
  parseStrictRfc4180Csv,
  resolveImportColumnMapping,
} from '@/modules/operations/import-csv';
import { ImportValidationError, MAX_IMPORT_ROWS } from '@/modules/operations/import-types';

describe('T17 CSV validation & strict parser (unit)', () => {
  it('builds valid UTF-8 BOM template and synthetic sample CSVs', () => {
    const template = buildImportTemplateCsv();
    expect(template.startsWith('\uFEFFsource_row_id,')).toBe(true);

    const sample = buildSyntheticSampleImportCsv();
    const decoded = decodeStrictUtf8Csv(Buffer.from(sample, 'utf-8'));
    const parsed = parseStrictRfc4180Csv(decoded);
    expect(parsed.headers).toHaveLength(17);
    expect(parsed.rows).toHaveLength(2);
    const mapping = resolveImportColumnMapping(parsed.headers);
    expect(mapping.source_row_id).toBe('source_row_id');
    expect(mapping.matter_title).toBe('matter_title');
  });

  it('rejects invalid UTF-8, NUL bytes, empty files, unclosed quotes, and >500 rows', () => {
    expect(() => decodeStrictUtf8Csv(Buffer.from([0xff, 0xfe, 0x00]))).toThrow(ImportValidationError);
    expect(() => decodeStrictUtf8Csv(Buffer.from('source_row_id\u0000,matter_title\n1,a', 'utf-8'))).toThrow(
      ImportValidationError
    );
    expect(() => decodeStrictUtf8Csv(Buffer.alloc(0))).toThrow(ImportValidationError);
    expect(() => parseStrictRfc4180Csv('source_row_id,matter_title\n"unclosed,abc')).toThrow(
      ImportValidationError
    );

    const manyRows = ['source_row_id,matter_title'];
    for (let i = 1; i <= MAX_IMPORT_ROWS + 1; i++) {
      manyRows.push(`ROW-${i},ملف ${i}`);
    }
    expect(() => parseStrictRfc4180Csv(manyRows.join('\n'))).toThrow(ImportValidationError);
  });

  it('rejects forbidden balance/financial columns including plain English headers', () => {
    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title', 'opening_balance'])
    ).toThrow(ImportValidationError);
    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title', 'الرصيد_الافتتاحي'])
    ).toThrow(ImportValidationError);
    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title', 'fees_due'])
    ).toThrow(ImportValidationError);
    for (const forbidden of ['fees', 'fee', 'paid', 'due', 'advance', 'expenses', 'amount', 'balance']) {
      expect(() =>
        resolveImportColumnMapping(['source_row_id', 'matter_title', forbidden])
      ).toThrow(ImportValidationError);
    }
  });

  it('rejects non-string columnMapping values and reports unmapped headers', () => {
    expect(() =>
      resolveImportColumnMapping(
        ['source_row_id', 'matter_title'],
        { client_name: 123 as unknown as string }
      )
    ).toThrow(ImportValidationError);

    const mapping = resolveImportColumnMapping([
      'source_row_id',
      'matter_title',
      'extra_notes_col',
      'legacy_ref',
    ]);
    expect(findUnmappedImportHeaders(['source_row_id', 'matter_title', 'extra_notes_col', 'legacy_ref'], mapping)).toEqual([
      'extra_notes_col',
      'legacy_ref',
    ]);
  });

  it('enforces strict YYYY-MM-DD dates with Arabic digit normalization and rejects ambiguous formats', () => {
    const ok = parseStrictImportDate('٢٠٢٦-١٢-٢٥');
    expect(ok).toEqual({
      ok: true,
      value: '2026-12-25',
      transformed: true,
      originalValue: '٢٠٢٦-١٢-٢٥',
    });

    expect(parseStrictImportDate('25/12/2026').ok).toBe(false);
    expect(parseStrictImportDate('12/25/2026').ok).toBe(false);
    expect(parseStrictImportDate('25-12-26').ok).toBe(false);
    expect(parseStrictImportDate('2026/12/25').ok).toBe(false);
    expect(parseStrictImportDate('2026-02-30').ok).toBe(false);
  });

  it('enforces strict HH:mm times with Arabic digit normalization', () => {
    expect(parseStrictImportTime('٠٩:٣٠')).toEqual({
      ok: true,
      value: '09:30',
      transformed: true,
      originalValue: '٠٩:٣٠',
    });
    expect(parseStrictImportTime('25:00').ok).toBe(false);
    expect(parseStrictImportTime('9:30').ok).toBe(false);
  });

  it('detects multi-party / multi-proceeding cell ambiguity including + delimiter', () => {
    expect(hasMultiValueAmbiguity('أحمد علي، محمود حسن')).toBe(true);
    expect(hasMultiValueAmbiguity('101; 102')).toBe(true);
    expect(hasMultiValueAmbiguity('أحمد + محمود')).toBe(true);
    expect(hasMultiValueAmbiguity('أحمد علي')).toBe(false);
  });

  it('rejects snake_case forbidden financial columns and out-of-range years', () => {
    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title', 'client_balance'])
    ).toThrowError(ImportValidationError);
    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title', 'amount_paid'])
    ).toThrowError(ImportValidationError);
    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title', 'legal_fees'])
    ).toThrowError(ImportValidationError);

    expect(parseStrictImportDate('1899-12-31').ok).toBe(false);
    expect(parseStrictImportDate('2101-01-01').ok).toBe(false);
  });

  it('prefers Pass-1 explicit headers over aliases, normalizes Arabic/BiDi aliases, and rejects unknown mapping keys', () => {
    const mapping = resolveImportColumnMapping(
      ['source_row_id', 'كود الملف الورقي', 'موضوع الملف', '\u200Fإسم الموكل\u200E', 'عنوان_مخصص'],
      { matter_title: 'عنوان_مخصص' }
    );
    expect(mapping.matter_title).toBe('عنوان_مخصص');
    expect(mapping.paper_file_code).toBe('كود الملف الورقي');
    expect(mapping.client_name).toBe('\u200Fإسم الموكل\u200E');

    expect(() =>
      resolveImportColumnMapping(['source_row_id', 'matter_title'], {
        unknown_col: 'matter_title',
      } as Record<string, string>)
    ).toThrowError(ImportValidationError);
  });

  it('rejects BiDi-obfuscated, tatweel, and normalized Arabic financial headers (#35)', () => {
    for (const forbidden of ['امانه', 'أتعـاب', '\u200Fbalance', 'أَمانَـة']) {
      expect(() =>
        resolveImportColumnMapping(['source_row_id', 'matter_title', forbidden])
      ).toThrowError(ImportValidationError);
    }
  });

  it('strips invisible BiDi marks in strict import date and time parsing (#64)', () => {
    expect(parseStrictImportDate('\u200F2026-12-25\u200E')).toEqual({
      ok: true,
      value: '2026-12-25',
      transformed: true,
      originalValue: '\u200F2026-12-25\u200E',
    });
    expect(parseStrictImportTime('\u200E09:30\u200F')).toEqual({
      ok: true,
      value: '09:30',
      transformed: true,
      originalValue: '\u200E09:30\u200F',
    });
  });
});