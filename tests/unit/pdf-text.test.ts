import { deflateSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import { extractPdfText, normalizePdfText } from '../helpers/pdf-text';

function buildMinimalPdf(objects: Array<{ dict?: string; stream?: Buffer }>): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [0];
  let cursor = chunks[0].length;

  objects.forEach((obj, idx) => {
    const id = idx + 1;
    offsets.push(cursor);
    const header = Buffer.from(`${id} 0 obj\n${obj.dict ?? ''}`, 'latin1');
    const body = obj.stream
      ? Buffer.concat([
          header,
          Buffer.from('\nstream\n', 'latin1'),
          obj.stream,
          Buffer.from('\nendstream\nendobj\n', 'latin1'),
        ])
      : Buffer.concat([header, Buffer.from('\nendobj\n', 'latin1')]);
    chunks.push(body);
    cursor += body.length;
  });

  const xrefPos = cursor;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

describe('pdf-text helper', () => {
  it('decodes compressed streams, beginbfchar, beginbfrange range & array, and indirect /Resources and /Font', () => {
    const cmap = [
      '/CIDInit /ProcSet findresource begin',
      '12 dict begin',
      'begincmap',
      '1 begincodespacerange',
      '<0000> <FFFF>',
      'endcodespacerange',
      '2 beginbfchar',
      '<0001> <0044>', // D
      '<0002> <002F>', // /
      'endbfchar',
      '2 beginbfrange',
      '<0010> <0012> <0031>', // 1, 2, 3
      '<0020> <0021> [<0041> <0042>]', // A, B
      'endbfrange',
      'endcmap',
    ].join('\n');
    const compressedCMap = deflateSync(Buffer.from(cmap, 'latin1'));

    const page1Content = 'BT /F1 12 Tf 1 0 0 1 10 700 Tm <00010010> Tj 0 -14 Td <0002> Tj 0 -14 Td <0011> Tj ET';
    const compressedPage1 = deflateSync(Buffer.from(page1Content, 'latin1'));

    const page2Content = 'BT /F1 12 Tf /Span << /MCID 0 >> BDC 1 0 0 1 10 700 Tm <00200021> Tj EMC ( \\(OK\\)) Tj ET';

    const pdf = buildMinimalPdf([
      // 1: Catalog
      { dict: '<< /Type /Catalog /Pages 2 0 R >>' },
      // 2: Pages
      { dict: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
      // 3: Page 1 (indirect Resources & indirect Font dict)
      { dict: '<< /Type /Page /Parent 2 0 R /Resources 5 0 R /Contents 8 0 R >>' },
      // 4: Page 2 (uncompressed literal + hex)
      { dict: '<< /Type /Page /Parent 2 0 R /Resources 5 0 R /Contents 9 0 R >>' },
      // 5: Resources
      { dict: '<< /Font 6 0 R >>' },
      // 6: Font dict
      { dict: '<< /F1 7 0 R >>' },
      // 7: Font object
      { dict: '<< /Type /Font /Subtype /Type0 /ToUnicode 10 0 R >>' },
      // 8: Page 1 compressed content
      { dict: `<< /Filter /FlateDecode /Length ${compressedPage1.length} >>`, stream: compressedPage1 },
      // 9: Page 2 literal + hex content
      { dict: `<< /Length ${Buffer.byteLength(page2Content, 'latin1')} >>`, stream: Buffer.from(page2Content, 'latin1') },
      // 10: Compressed ToUnicode CMap
      { dict: `<< /Filter /FlateDecode /Length ${compressedCMap.length} >>`, stream: compressedCMap },
    ]);

    const raw = extractPdfText(pdf);
    const pages = raw.split('\f');
    expect(pages).toHaveLength(2);
    expect(normalizePdfText(pages[0])).toBe('D1 / 2');
    expect(pages[1]).toContain('AB (OK)');
  });

  it('normalizes Chromium split ratios and keeps ASCII tokens intact', () => {
    const raw = '\u20661\n / \n2\u2069  \n  NEW-TASK-03\tD2R2R06-T01\n2\n/\n3';
    expect(normalizePdfText(raw)).toBe('1 / 2 NEW-TASK-03 D2R2R06-T01 2 / 3');
  });
});