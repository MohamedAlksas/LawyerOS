import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const SYNTHETIC_ARABIC_BANNER = 'مستند تجريبي — لا يحتوي على بيانات حقيقية';
export const SYNTHETIC_ENGLISH_MARKER = 'SYNTHETIC T20 PILOT DOCUMENT - NO REAL CLIENT DATA';

function escapePdfString(input: string): string {
  return input
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Counts leaf /Type /Page objects in a PDF buffer (excluding /Type /Pages).
 */
export function countPdfPages(pdfBuffer: Buffer): number {
  const latin1 = pdfBuffer.toString('latin1');
  const matches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

/**
 * Pure-Node deterministic 20-page PDF 1.4 generator with valid xref table.
 * Each page is an actual /Type /Page entry displaying the synthetic marker.
 * Used in unit/integration tests and as a non-Chromium fallback.
 */
export function buildSynthetic20PagePdfPure(
  title = 'T20 Synthetic 20-Page Litigation File',
  pageCount = 20
): Buffer {
  const safeTitle = escapePdfString(title);
  const objects: string[] = [];

  // Object 1: Catalog
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // Object 2: Pages (kids are 3, 5, 7, ..., 3 + 2*(pageCount-1))
  const kidRefs: string[] = [];
  for (let i = 0; i < pageCount; i++) {
    kidRefs.push(`${3 + i * 2} 0 R`);
  }
  const fontObjId = 3 + pageCount * 2;
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${pageCount} >>\nendobj\n`
  );

  for (let i = 0; i < pageCount; i++) {
    const pageObjId = 3 + i * 2;
    const contentObjId = pageObjId + 1;
    const textLines = [
      'BT',
      '/F1 14 Tf',
      '50 760 Td',
      `(${SYNTHETIC_ENGLISH_MARKER}) Tj`,
      '0 -28 Td',
      '/F1 12 Tf',
      `(${safeTitle}) Tj`,
      '0 -24 Td',
      `(Page ${i + 1} of ${pageCount} - Synthetic Case Reference SUP-2026-410) Tj`,
      '0 -24 Td',
      '(Notice: This file contains fictional data generated for T20 pilot testing only.) Tj',
      'ET',
    ].join('\n');
    const contentBytes = Buffer.byteLength(textLines, 'ascii');
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${contentBytes} >>\nstream\n${textLines}\nendstream\nendobj\n`
    );
  }

  objects.push(
    `${fontObjId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );

  const header = '%PDF-1.4\n';
  const offsets: number[] = [0];
  let cursor = Buffer.byteLength(header, 'ascii');
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += Buffer.byteLength(obj, 'ascii');
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(header + objects.join('') + xrefLines.join('') + trailer, 'ascii');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates clean Arabic RTL HTML producing exactly 20 A4 PDF pages when rendered
 * through the application's existing Playwright Chromium `renderHtmlToPdfBuffer`.
 */
export function buildSyntheticArabic20PagePdfHtml(
  title: string,
  referenceCode = 'SUP-2026-410',
  pageCount = 20
): string {
  const safeTitle = escapeHtml(title);
  const safeRef = escapeHtml(referenceCode);
  const pages: string[] = [];

  for (let i = 1; i <= pageCount; i++) {
    const breakRule = i < pageCount ? 'page-break-after: always; break-after: page;' : '';
    pages.push(`
      <section class="page" style="${breakRule}">
        <header class="banner">${SYNTHETIC_ARABIC_BANNER}</header>
        <div class="meta">
          <span>رقم الملف المرجعي: <bdi dir="ltr">${safeRef}</bdi></span>
          <span>صفحة ${i} من ${pageCount}</span>
        </div>
        <h1>${safeTitle}</h1>
        <h2>بيان تجريبي — القسم رقم ${i}</h2>
        <p>
          هذه الصفحة تمثل جزءاً من مستند تجريبي مكون من ${pageCount} صفحة فعلية، أُعدّ خصيصاً
          لتجربة الاستخدام (T20) على نظام ديوان لإدارة مكتب المحاماة. لا تتضمن هذه الوثيقة أي
          أسماء حقيقية أو أرقام قومية أو مستندات موكلين فعلية.
        </p>
        <div class="box">
          <strong>بيانات مرجعية مختلطة للتجربة:</strong>
          <ul>
            <li>رمز القضية: <bdi dir="ltr">${safeRef}</bdi> — أول درجة رقم <bdi dir="ltr">1420 / 2026</bdi></li>
            <li>الموكل التجريبي: أحمد محمود عبد الرحمن الشربيني (بيانات وهمية)</li>
            <li>الخصم التجريبي: شركة النيل للتوريدات التجريبية ش.م.م</li>
            <li>مكان الأصل الورقي التجريبي: دولاب أ — رف 1 — حافظة <bdi dir="ltr">T20-01</bdi></li>
            <li>بصمة الصفحة التجريبية: <bdi dir="ltr">T20-PAGE-${String(i).padStart(2, '0')}-OF-${String(pageCount).padStart(2, '0')}</bdi></li>
          </ul>
        </div>
        <footer>
          <span>${SYNTHETIC_ARABIC_BANNER}</span>
          <span>ديوان — حزمة التجهيز للتجربة T20</span>
        </footer>
      </section>
    `);
  }

  return `<!doctype html>
<html lang="ar-EG" dir="rtl">
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <style>
    @page { size: A4; margin: 14mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Noto Sans Arabic", Tahoma, Arial, sans-serif;
      color: #162e2a;
      background: #ffffff;
      direction: rtl;
      font-size: 13px;
      line-height: 1.7;
    }
    .page {
      min-height: 255mm;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
      padding: 6mm;
      border: 1px solid #d7e0d9;
      border-radius: 6px;
    }
    .banner {
      background: #fff0e8;
      color: #944224;
      border: 1px solid #e7c2b0;
      padding: 8px 12px;
      font-weight: 700;
      text-align: center;
      border-radius: 6px;
      margin-bottom: 12px;
    }
    .meta {
      display: flex;
      justify-content: space-between;
      color: #586e68;
      border-bottom: 1px solid #dfe6df;
      padding-bottom: 8px;
      margin-bottom: 18px;
      font-size: 12px;
    }
    h1 { font-size: 18px; margin: 0 0 8px; color: #102f2b; }
    h2 { font-size: 15px; margin: 16px 0 8px; color: #15594b; }
    .box {
      margin-top: 16px;
      padding: 12px 16px;
      background: #f5f6f2;
      border-right: 4px solid #15594b;
      border-radius: 4px;
    }
    ul { margin: 8px 0 0; padding-right: 20px; }
    li { margin-bottom: 6px; }
    footer {
      margin-top: auto;
      padding-top: 10px;
      border-top: 1px solid #dfe6df;
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: #586e68;
    }
  </style>
</head>
<body>
  ${pages.join('\n')}
</body>
</html>`;
}

/**
 * Generates clean Arabic RTL HTML for a short 1-page synthetic PDF fixture.
 */
export function buildSyntheticArabicSinglePagePdfHtml(
  title: string,
  subtitle: string,
  lines: string[]
): string {
  return `<!doctype html>
<html lang="ar-EG" dir="rtl">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4; margin: 16mm; }
    body {
      margin: 0;
      font-family: "Noto Sans Arabic", Tahoma, Arial, sans-serif;
      color: #162e2a;
      direction: rtl;
      font-size: 13px;
      line-height: 1.75;
    }
    .banner {
      background: #fff0e8;
      color: #944224;
      border: 1px solid #e7c2b0;
      padding: 10px;
      font-weight: 700;
      text-align: center;
      border-radius: 6px;
      margin-bottom: 18px;
    }
    h1 { font-size: 19px; color: #102f2b; margin: 0 0 6px; }
    h2 { font-size: 14px; color: #586e68; margin: 0 0 18px; font-weight: 500; }
    ul { padding-right: 20px; }
    li { margin-bottom: 8px; }
  </style>
</head>
<body>
  <div class="banner">${SYNTHETIC_ARABIC_BANNER}</div>
  <h1>${escapeHtml(title)}</h1>
  <h2>${escapeHtml(subtitle)}</h2>
  <ul>
    ${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('\n    ')}
  </ul>
</body>
</html>`;
}

const BASE_1X1_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

/**
 * Valid synthetic JPEG with COM comment banner (safe for pure-Node tests).
 */
export function buildSyntheticCameraPhotoJpeg(marker = SYNTHETIC_ENGLISH_MARKER): Buffer {
  const base = Buffer.from(BASE_1X1_JPEG_B64, 'base64');
  const commentData = Buffer.from(marker, 'ascii');
  const comHeader = Buffer.alloc(4);
  comHeader[0] = 0xff;
  comHeader[1] = 0xfe;
  comHeader.writeUInt16BE(commentData.byteLength + 2, 2);
  return Buffer.concat([base.subarray(0, 2), comHeader, commentData, base.subarray(2)]);
}

/**
 * Synthetic rejected-upload payload starting with Windows MZ header bytes so
 * upload validation rejects it during Training Session 3 (never executable).
 */
export function buildSyntheticRejectedExe(): Buffer {
  return Buffer.from(
    'MZ\x90\x00SYNTHETIC-T20-REJECTED-FILE-NOT-EXECUTABLE - مستند تجريبي مرفوض للتدريب فقط',
    'utf8'
  );
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function buildSyntheticReceiptPng(label = SYNTHETIC_ENGLISH_MARKER): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const width = 200;
  const height = 120;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    const start = y * rowStride;
    raw[start] = 0;
    for (let x = 0; x < width; x++) {
      const px = start + 1 + x * 3;
      const border = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
      raw[px] = border ? 0x15 : 0xf5;
      raw[px + 1] = border ? 0x59 : 0xf6;
      raw[px + 2] = border ? 0x4b : 0xf2;
    }
  }
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('tEXt', Buffer.from(`Comment\0${label}`, 'ascii')),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function buildSyntheticPdfSimple(marker: string): Buffer {
  const safe = escapePdfString(marker);
  const content = `BT\n/F1 12 Tf\n50 760 Td\n(${SYNTHETIC_ENGLISH_MARKER}) Tj\n0 -24 Td\n(${safe}) Tj\nET`;
  const obj1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const obj2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
  const obj3 =
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n';
  const obj4 = `4 0 obj\n<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream\nendobj\n`;
  const obj5 = '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n';
  const header = '%PDF-1.4\n';
  const objs = [obj1, obj2, obj3, obj4, obj5];
  const offsets = [0];
  let cursor = header.length;
  for (const o of objs) {
    offsets.push(cursor);
    cursor += o.length;
  }
  const xref =
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets
      .slice(1)
      .map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)
      .join('');
  return Buffer.from(
    header + objs.join('') + xref + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`,
    'ascii'
  );
}

/**
 * Writes the local sample files used by the lawyer during Training Session 3.
 */
export function writeLocalFixtureBundle(
  outputDir: string,
  buffers: {
    pdf20Pages: Buffer;
    cameraJpeg: Buffer;
    longMixedPdf: Buffer;
    versionCandidatePdf: Buffer;
    rejectedExe: Buffer;
  }
): Record<string, { fileName: string; path: string; bytes: number }> {
  fs.mkdirSync(outputDir, { recursive: true });
  const files = {
    pdf20Pages: {
      fileName: 'T20-حافظة-مستندات-20-صفحة-تجريبي.pdf',
      buf: buffers.pdf20Pages,
    },
    cameraJpeg: {
      fileName: 'T20-صورة-موبايل-تجريبية-SUP-2026-410.jpg',
      buf: buffers.cameraJpeg,
    },
    longMixedPdf: {
      fileName: 'T20-مستند-طويل-الاسم-مع-مرجع-BL-2026-8891-EG-بيانات-تجريبية.pdf',
      buf: buffers.longMixedPdf,
    },
    versionCandidatePdf: {
      fileName: 'T20-نسخة-جديدة-للتدريب-v3-تجريبي.pdf',
      buf: buffers.versionCandidatePdf,
    },
    rejectedExe: {
      fileName: 'T20-ملف-مرفوض-للتدريب.exe',
      buf: buffers.rejectedExe,
    },
  };

  const result: Record<string, { fileName: string; path: string; bytes: number }> = {};
  for (const [key, item] of Object.entries(files)) {
    const filePath = path.join(outputDir, item.fileName);
    fs.writeFileSync(filePath, item.buf);
    result[key] = { fileName: item.fileName, path: filePath, bytes: item.buf.byteLength };
  }
  return result;
}
