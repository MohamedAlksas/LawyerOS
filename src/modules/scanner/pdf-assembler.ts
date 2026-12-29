import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { detectDocumentMimeFromBytes } from '@/modules/documents/content-validator';
import { DocumentValidationError, MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import type { ScannerRotation } from './types';

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
const MAX_JPEG_DIMENSION = 16_384;
const MAX_PNG_INFLATED_BYTES = 64 * 1024 * 1024;
const VALID_ROTATIONS = new Set<number>([0, 90, 180, 270]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface PdfPageInput {
  filePath?: string;
  bytes?: Buffer;
  mimeType?: 'image/png' | 'image/jpeg';
  rotation: ScannerRotation;
  pageNumber?: number;
}

export interface AssembleScannedPagesOptions {
  pages: PdfPageInput[];
  outputPath: string;
  maxBytes?: number;
  title?: string;
}

export interface AssembledPdfResult {
  outputPath: string;
  sizeBytes: number;
  sha256: string;
  pageCount: number;
  pageOrder: number[];
  rotations: ScannerRotation[];
}

export interface InspectedPdfStructure {
  pageCount: number;
  rotations: number[];
  imageStreamSha256s: string[];
  pageMarkers: Array<number | null>;
}

interface DecodedPdfImage {
  widthPx: number;
  heightPx: number;
  colorSpace: '/DeviceRGB' | '/DeviceGray';
  filter: '/FlateDecode' | '/DCTDecode';
  streamData: Buffer;
}

function isJpegSof(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpegForPdf(buffer: Buffer): DecodedPdfImage {
  let pos = 2;
  while (pos < buffer.byteLength) {
    if (buffer[pos] !== 0xff) {
      break;
    }
    while (pos < buffer.byteLength && buffer[pos] === 0xff) {
      pos++;
    }
    if (pos >= buffer.byteLength) {
      break;
    }
    const marker = buffer[pos++];
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (pos + 2 > buffer.byteLength) {
      break;
    }
    const segLen = buffer.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buffer.byteLength) {
      break;
    }
    if (isJpegSof(marker)) {
      if (segLen < 8) {
        throw new DocumentValidationError('بيانات أبعاد صورة JPEG غير صالحة.');
      }
      const precision = buffer[pos + 2]!;
      const heightPx = buffer.readUInt16BE(pos + 3);
      const widthPx = buffer.readUInt16BE(pos + 5);
      const components = buffer[pos + 7]!;
      if (
        widthPx <= 0 ||
        heightPx <= 0 ||
        widthPx > MAX_JPEG_DIMENSION ||
        heightPx > MAX_JPEG_DIMENSION
      ) {
        throw new DocumentValidationError(
          'أبعاد صورة JPEG غير صالحة أو تتجاوز الحد الأقصى المسموح به (16384 بكسل).'
        );
      }
      if (precision !== 8) {
        throw new DocumentValidationError('عمق ألوان صورة JPEG غير مدعوم (المطلوب 8 بت).');
      }
      if (components !== 1 && components !== 3) {
        throw new DocumentValidationError(
          'نطاق ألوان صورة JPEG غير مدعوم (المسموح Grayscale أو RGB فقط).'
        );
      }
      return {
        widthPx,
        heightPx,
        colorSpace: components === 1 ? '/DeviceGray' : '/DeviceRGB',
        filter: '/DCTDecode',
        streamData: buffer,
      };
    }
    pos += segLen;
  }
  throw new DocumentValidationError('تعذر قراءة ترويسة أبعاد صورة JPEG.');
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function compositeOnWhite(channel: number, alpha: number): number {
  return Math.min(255, Math.max(0, Math.round((channel * alpha + 255 * (255 - alpha)) / 255)));
}

function decodePngForPdf(buffer: Buffer): DecodedPdfImage {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new DocumentValidationError('توقيع ملف PNG غير صالح.');
  }

  let offset = 8;
  let widthPx = 0;
  let heightPx = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buffer.byteLength) {
    const length = buffer.readUInt32BE(offset);
    const chunkType = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.byteLength) {
      throw new DocumentValidationError('ملف PNG تالف أو مبتور.');
    }

    if (chunkType === 'IHDR') {
      widthPx = buffer.readUInt32BE(dataStart);
      heightPx = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8]!;
      colorType = buffer[dataStart + 9]!;
      interlace = buffer[dataStart + 12]!;
    } else if (chunkType === 'PLTE') {
      palette = buffer.subarray(dataStart, dataEnd);
    } else if (chunkType === 'tRNS') {
      trns = buffer.subarray(dataStart, dataEnd);
    } else if (chunkType === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (widthPx <= 0 || heightPx <= 0 || idatChunks.length === 0) {
    throw new DocumentValidationError('بيانات صورة PNG ناقصة أو غير صالحة.');
  }
  if (interlace !== 0) {
    throw new DocumentValidationError('صور PNG المتداخلة (interlaced) غير مدعومة حالياً.');
  }
  if (bitDepth !== 8) {
    throw new DocumentValidationError('عمق ألوان صورة PNG غير مدعوم (المطلوب 8 بت).');
  }

  let bytesPerPixel: number;
  switch (colorType) {
    case 0: // Grayscale
    case 3: // Indexed palette
      bytesPerPixel = 1;
      break;
    case 2: // RGB
      bytesPerPixel = 3;
      break;
    case 4: // Grayscale + Alpha
      bytesPerPixel = 2;
      break;
    case 6: // RGBA
      bytesPerPixel = 4;
      break;
    default:
      throw new DocumentValidationError('نمط ألوان صورة PNG غير مدعوم.');
  }

  if (colorType === 3 && (!palette || palette.byteLength < 3 || palette.byteLength % 3 !== 0)) {
    throw new DocumentValidationError('لوحة ألوان صورة PNG (PLTE) غير صالحة.');
  }

  const rowBytes = widthPx * bytesPerPixel;
  const expectedInflated = heightPx * (1 + rowBytes);
  if (expectedInflated > MAX_PNG_INFLATED_BYTES) {
    throw new DocumentValidationError(
      'أبعاد صورة PNG المفكوكة تتجاوز الحد الأمني المسموح به.',
      { file: 'حجم الصورة المفكوك كبير جداً' },
      'PAYLOAD_TOO_LARGE'
    );
  }

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: expectedInflated,
    });
  } catch {
    throw new DocumentValidationError('فشل فك ضغط بيانات صورة PNG.');
  }
  if (inflated.byteLength !== expectedInflated) {
    throw new DocumentValidationError('طول بيانات صورة PNG بعد فك الضغط غير مطابق للأبعاد.');
  }

  const isGray = colorType === 0 || colorType === 4;
  const outChannels = isGray ? 1 : 3;
  const outPixels = Buffer.alloc(widthPx * heightPx * outChannels);

  let prevRow = Buffer.alloc(rowBytes);
  let curRow = Buffer.alloc(rowBytes);

  for (let y = 0; y < heightPx; y++) {
    const rowStart = y * (1 + rowBytes);
    const filterType = inflated[rowStart]!;
    if (filterType > 4) {
      throw new DocumentValidationError('مرشح مسح PNG غير صالح.');
    }

    for (let i = 0; i < rowBytes; i++) {
      const raw = inflated[rowStart + 1 + i]!;
      const left = i >= bytesPerPixel ? curRow[i - bytesPerPixel]! : 0;
      const up = prevRow[i]!;
      const upLeft = i >= bytesPerPixel ? prevRow[i - bytesPerPixel]! : 0;

      let recon: number;
      if (filterType === 0) {
        recon = raw;
      } else if (filterType === 1) {
        recon = (raw + left) & 0xff;
      } else if (filterType === 2) {
        recon = (raw + up) & 0xff;
      } else if (filterType === 3) {
        recon = (raw + Math.floor((left + up) / 2)) & 0xff;
      } else {
        recon = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      }
      curRow[i] = recon;
    }

    const outRowStart = y * widthPx * outChannels;
    if (colorType === 0 || colorType === 2) {
      curRow.copy(outPixels, outRowStart);
    } else if (colorType === 3 && palette) {
      const maxIndex = palette.byteLength / 3;
      for (let x = 0; x < widthPx; x++) {
        const idx = curRow[x]!;
        if (idx >= maxIndex) {
          throw new DocumentValidationError('مؤشر لون غير صالح داخل صورة PNG.');
        }
        const r = palette[idx * 3]!;
        const g = palette[idx * 3 + 1]!;
        const b = palette[idx * 3 + 2]!;
        const alpha = trns && idx < trns.byteLength ? trns[idx]! : 255;
        const dst = outRowStart + x * 3;
        outPixels[dst] = alpha === 255 ? r : compositeOnWhite(r, alpha);
        outPixels[dst + 1] = alpha === 255 ? g : compositeOnWhite(g, alpha);
        outPixels[dst + 2] = alpha === 255 ? b : compositeOnWhite(b, alpha);
      }
    } else if (colorType === 4) {
      for (let x = 0; x < widthPx; x++) {
        const gray = curRow[x * 2]!;
        const alpha = curRow[x * 2 + 1]!;
        outPixels[outRowStart + x] = alpha === 255 ? gray : compositeOnWhite(gray, alpha);
      }
    } else if (colorType === 6) {
      for (let x = 0; x < widthPx; x++) {
        const src = x * 4;
        const dst = outRowStart + x * 3;
        const alpha = curRow[src + 3]!;
        outPixels[dst] = alpha === 255 ? curRow[src]! : compositeOnWhite(curRow[src]!, alpha);
        outPixels[dst + 1] =
          alpha === 255 ? curRow[src + 1]! : compositeOnWhite(curRow[src + 1]!, alpha);
        outPixels[dst + 2] =
          alpha === 255 ? curRow[src + 2]! : compositeOnWhite(curRow[src + 2]!, alpha);
      }
    }

    const swap = prevRow;
    prevRow = curRow;
    curRow = swap;
  }

  return {
    widthPx,
    heightPx,
    colorSpace: isGray ? '/DeviceGray' : '/DeviceRGB',
    filter: '/FlateDecode',
    streamData: zlib.deflateSync(outPixels),
  };
}

function sanitizePdfTitle(raw: string): string {
  return raw
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/[()/\\#<>[\]{}%]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function formatXrefEntry(offset: number): string {
  return `${String(offset).padStart(10, '0')} 00000 n \n`;
}

function createPayloadTooLargeError(maxBytes: number): DocumentValidationError {
  const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
  return new DocumentValidationError(
    `حجم ملف PDF المجمع يتجاوز الحد الأقصى المسموح به (${limitMb} ميجابايت).`,
    { file: 'حجم الملف يتجاوز الحد الأقصى المسموح به' },
    'PAYLOAD_TOO_LARGE'
  );
}

async function loadPageBytes(page: PdfPageInput, pageIndex: number): Promise<Buffer> {
  if (page.bytes) {
    return page.bytes;
  }
  if (page.filePath) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(page.filePath);
    } catch {
      throw new DocumentValidationError(`تعذر الوصول إلى ملف الصفحة رقم ${pageIndex + 1}.`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new DocumentValidationError(
        `مسار الصفحة رقم ${pageIndex + 1} غير مسموح به (يجب أن يكون ملفاً عادياً وليس رابطاً رمزياً).`
      );
    }

    const openFlags =
      fs.constants.O_RDONLY |
      (process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
        ? fs.constants.O_NOFOLLOW
        : 0);
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(page.filePath, openFlags);
      const fhStat = await fh.stat();
      if (!fhStat.isFile()) {
        throw new DocumentValidationError(
          `مسار الصفحة رقم ${pageIndex + 1} غير مسموح به (يجب أن يكون ملفاً عادياً).`
        );
      }
      return await fh.readFile();
    } catch (err) {
      if (err instanceof DocumentValidationError) {
        throw err;
      }
      throw new DocumentValidationError(`تعذر قراءة ملف الصفحة رقم ${pageIndex + 1}.`);
    } finally {
      if (fh) {
        try {
          await fh.close();
        } catch {
          // Ignore close failure on read handle
        }
      }
    }
  }
  throw new DocumentValidationError(`بيانات الصفحة رقم ${pageIndex + 1} مفقودة.`);
}

/**
 * Incrementally assembles validated PNG/JPEG page artifacts into a clean,
 * active-content-free PDF 1.4 file (one page processed in memory at a time).
 */
export async function assembleScannedPagesToPdfFile(
  options: AssembleScannedPagesOptions
): Promise<AssembledPdfResult> {
  const { pages, outputPath } = options;
  const maxBytes = options.maxBytes ?? MAX_DOCUMENT_BYTES;

  if (!Array.isArray(pages) || pages.length === 0) {
    throw new DocumentValidationError('يجب تضمين صفحة واحدة على الأقل لتجميع ملف PDF.');
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new DocumentValidationError('حد حجم الملف الأقصى غير صالح.');
  }

  const sanitizedTitle = options.title ? sanitizePdfTitle(options.title) : '';
  const hasInfo = sanitizedTitle.length > 0;
  const firstPageObjId = hasInfo ? 4 : 3;
  const totalObjects = (hasInfo ? 3 : 2) + pages.length * 3;
  const offsets = new Array<number>(totalObjects + 1).fill(0);
  const pageObjIds: number[] = [];
  const pageOrder: number[] = [];
  const rotations: ScannerRotation[] = [];

  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${outputPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let handle: fs.promises.FileHandle | null = null;
  let createdTmp = false;
  const hash = crypto.createHash('sha256');
  let bytesWritten = 0;

  const writeChunk = async (chunk: Buffer): Promise<void> => {
    if (bytesWritten + chunk.byteLength > maxBytes) {
      throw createPayloadTooLargeError(maxBytes);
    }
    let written = 0;
    while (written < chunk.byteLength) {
      const res = await handle!.write(chunk, written, chunk.byteLength - written);
      written += res.bytesWritten;
    }
    hash.update(chunk);
    bytesWritten += chunk.byteLength;
  };

  try {
    handle = await fs.promises.open(tmpPath, 'wx', 0o600);
    createdTmp = true;

    // Standard PDF 1.4 header with binary comment marker
    await writeChunk(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i]!;
      if (!VALID_ROTATIONS.has(page.rotation)) {
        throw new DocumentValidationError(
          `قيمة التدوير غير صالحة للصفحة رقم ${i + 1} (المسموح: 0، 90، 180، 270).`
        );
      }

      const logicalPageNumber = page.pageNumber ?? i + 1;
      if (!Number.isInteger(logicalPageNumber) || logicalPageNumber < 1) {
        throw new DocumentValidationError(`رقم الصفحة غير صالح عند الفهرس ${i}.`);
      }

      const pageBytes = await loadPageBytes(page, i);
      if (pageBytes.byteLength === 0) {
        throw new DocumentValidationError(`ملف الصفحة رقم ${i + 1} فارغ (0 بايت).`);
      }

      const detectedMime = detectDocumentMimeFromBytes(pageBytes);
      if (detectedMime !== 'image/png' && detectedMime !== 'image/jpeg') {
        throw new DocumentValidationError(
          `محتوى الصفحة رقم ${i + 1} لا يطابق صورة PNG أو JPEG صالحة.`
        );
      }
      if (page.mimeType && page.mimeType !== detectedMime) {
        throw new DocumentValidationError(
          `صيغة الصفحة رقم ${i + 1} المعلنة لا تطابق توقيعها الفعلي.`
        );
      }

      const decoded =
        detectedMime === 'image/jpeg' ? parseJpegForPdf(pageBytes) : decodePngForPdf(pageBytes);

      const imageObjId = firstPageObjId + i * 3;
      const contentObjId = imageObjId + 1;
      const pageObjId = imageObjId + 2;
      const imName = `/Im${i + 1}`;

      // Image XObject
      offsets[imageObjId] = bytesWritten;
      const imgHeader = Buffer.from(
        `${imageObjId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${decoded.widthPx} /Height ${decoded.heightPx} /ColorSpace ${decoded.colorSpace} /BitsPerComponent 8 /Filter ${decoded.filter} /Length ${decoded.streamData.byteLength} >>\nstream\n`,
        'ascii'
      );
      await writeChunk(imgHeader);
      await writeChunk(decoded.streamData);
      await writeChunk(Buffer.from('\nendstream\nendobj\n', 'ascii'));

      // Aspect-preserving placement centered on A4 MediaBox
      const scale = Math.min(A4_WIDTH_PT / decoded.widthPx, A4_HEIGHT_PT / decoded.heightPx);
      const drawW = decoded.widthPx * scale;
      const drawH = decoded.heightPx * scale;
      const offsetX = (A4_WIDTH_PT - drawW) / 2;
      const offsetY = (A4_HEIGHT_PT - drawH) / 2;
      const contentStream = Buffer.from(
        `% DIWAN_PAGE=${logicalPageNumber} ROT=${page.rotation}\nq\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${offsetX.toFixed(2)} ${offsetY.toFixed(2)} cm\n${imName} Do\nQ\n`,
        'ascii'
      );

      // Page content stream (uncompressed tiny text for deterministic inspection)
      offsets[contentObjId] = bytesWritten;
      await writeChunk(
        Buffer.from(
          `${contentObjId} 0 obj\n<< /Length ${contentStream.byteLength} >>\nstream\n`,
          'ascii'
        )
      );
      await writeChunk(contentStream);
      await writeChunk(Buffer.from('\nendstream\nendobj\n', 'ascii'));

      // Page dictionary
      offsets[pageObjId] = bytesWritten;
      await writeChunk(
        Buffer.from(
          `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_WIDTH_PT.toFixed(2)} ${A4_HEIGHT_PT.toFixed(2)}] /Rotate ${page.rotation} /Resources << /XObject << ${imName} ${imageObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
          'ascii'
        )
      );

      pageObjIds.push(pageObjId);
      pageOrder.push(logicalPageNumber);
      rotations.push(page.rotation);
    }

    // Object 2: Pages tree
    offsets[2] = bytesWritten;
    const kidsRef = pageObjIds.map((id) => `${id} 0 R`).join(' ');
    await writeChunk(
      Buffer.from(
        `2 0 obj\n<< /Type /Pages /Kids [ ${kidsRef} ] /Count ${pageObjIds.length} >>\nendobj\n`,
        'ascii'
      )
    );

    // Object 3: Optional sanitized Info dictionary
    if (hasInfo) {
      offsets[3] = bytesWritten;
      await writeChunk(
        Buffer.from(`3 0 obj\n<< /Title (${sanitizedTitle}) >>\nendobj\n`, 'ascii')
      );
    }

    // Object 1: Document Catalog
    offsets[1] = bytesWritten;
    await writeChunk(
      Buffer.from(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`, 'ascii')
    );

    // Cross-reference table & trailer
    const xrefOffset = bytesWritten;
    const xrefLines: string[] = [
      `xref\n0 ${totalObjects + 1}\n`,
      '0000000000 65535 f \n',
    ];
    for (let objId = 1; objId <= totalObjects; objId++) {
      xrefLines.push(formatXrefEntry(offsets[objId]!));
    }
    const infoTrailer = hasInfo ? ' /Info 3 0 R' : '';
    const trailer = `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R${infoTrailer} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    await writeChunk(Buffer.from(xrefLines.join('') + trailer, 'ascii'));

    if (process.platform !== 'win32') {
      try {
        await handle.chmod(0o600);
      } catch {
        // Best-effort POSIX permission hardening
      }
    }
    await handle.sync();
    await handle.close();
    handle = null;

    await fs.promises.rename(tmpPath, outputPath);
    createdTmp = false;

    return {
      outputPath,
      sizeBytes: bytesWritten,
      sha256: hash.digest('hex'),
      pageCount: pages.length,
      pageOrder,
      rotations,
    };
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure during rollback cleanup
      }
    }
    if (createdTmp) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // Temp file may already have been removed
      }
    }
    throw err;
  }
}

function parsePdfXrefOffsets(buf: Buffer): Map<number, number> {
  const offsets = new Map<number, number>();
  const tailText = buf.subarray(Math.max(0, buf.byteLength - 2048)).toString('latin1');
  const startxrefMatch = /startxref\s+(\d+)\s+%%EOF/.exec(tailText);
  if (!startxrefMatch) {
    return offsets;
  }
  const xrefStart = Number.parseInt(startxrefMatch[1]!, 10);
  if (!Number.isInteger(xrefStart) || xrefStart < 0 || xrefStart >= buf.byteLength) {
    return offsets;
  }
  const xrefText = buf.subarray(xrefStart).toString('latin1');
  const headerMatch = /^xref\s+(\d+)\s+(\d+)\s*\r?\n/.exec(xrefText);
  if (!headerMatch) {
    return offsets;
  }
  const firstId = Number.parseInt(headerMatch[1]!, 10);
  const count = Number.parseInt(headerMatch[2]!, 10);
  let cursor = headerMatch[0].length;
  for (let i = 0; i < count; i++) {
    const line = xrefText.slice(cursor, cursor + 20);
    cursor += 20;
    const entryMatch = /^(\d{10})\s+\d{5}\s+([nf])/.exec(line);
    if (!entryMatch) {
      break;
    }
    if (entryMatch[2] === 'n') {
      offsets.set(firstId + i, Number.parseInt(entryMatch[1]!, 10));
    }
  }
  return offsets;
}

function readPdfObjectHeaderAndStream(
  buf: Buffer,
  offset: number
): { header: string; streamBytes: Buffer | null } | null {
  if (offset < 0 || offset >= buf.byteLength) {
    return null;
  }
  const windowEnd = Math.min(buf.byteLength, offset + 4096);
  const sliceText = buf.subarray(offset, windowEnd).toString('latin1');
  const streamIdx = sliceText.indexOf('stream\n');
  const endObjIdx = sliceText.indexOf('endobj');

  if (streamIdx !== -1 && (endObjIdx === -1 || streamIdx < endObjIdx)) {
    const header = sliceText.slice(0, streamIdx);
    const lenMatch = /\/Length\s+(\d+)/.exec(header);
    if (!lenMatch) {
      return { header, streamBytes: null };
    }
    const streamLen = Number.parseInt(lenMatch[1]!, 10);
    const streamStart = offset + streamIdx + 'stream\n'.length;
    const streamEnd = streamStart + streamLen;
    if (streamEnd > buf.byteLength) {
      return null;
    }
    return {
      header,
      streamBytes: buf.subarray(streamStart, streamEnd),
    };
  }

  if (endObjIdx !== -1) {
    return { header: sliceText.slice(0, endObjIdx), streamBytes: null };
  }
  return null;
}

/**
 * Parses an assembled PDF 1.4 buffer via its xref table to verify exact page order,
 * rotation metadata, page markers, and embedded image stream SHA-256 digests.
 */
export function inspectAssembledPdfStructure(buf: Buffer): InspectedPdfStructure {
  const offsets = parsePdfXrefOffsets(buf);
  const pagesObjOffset = offsets.get(2);
  const pageIds: number[] = [];

  if (pagesObjOffset !== undefined) {
    const pagesObj = readPdfObjectHeaderAndStream(buf, pagesObjOffset);
    if (pagesObj) {
      const kidsMatch = /\/Kids\s*\[\s*([^\]]*)\s*\]/.exec(pagesObj.header);
      if (kidsMatch) {
        const refRe = /(\d+)\s+0\s+R/g;
        let match: RegExpExecArray | null;
        while ((match = refRe.exec(kidsMatch[1]!)) !== null) {
          pageIds.push(Number.parseInt(match[1]!, 10));
        }
      }
    }
  }

  const rotations: number[] = [];
  const imageStreamSha256s: string[] = [];
  const pageMarkers: Array<number | null> = [];

  for (const pageId of pageIds) {
    const pageOffset = offsets.get(pageId);
    if (pageOffset === undefined) continue;
    const pageObj = readPdfObjectHeaderAndStream(buf, pageOffset);
    if (!pageObj) continue;

    const rotMatch = /\/Rotate\s+(-?\d+)/.exec(pageObj.header);
    rotations.push(rotMatch ? Number.parseInt(rotMatch[1]!, 10) : 0);

    const contentsMatch = /\/Contents\s+(\d+)\s+0\s+R/.exec(pageObj.header);
    let marker: number | null = null;
    if (contentsMatch) {
      const contentId = Number.parseInt(contentsMatch[1]!, 10);
      const contentOffset = offsets.get(contentId);
      if (contentOffset !== undefined) {
        const contentObj = readPdfObjectHeaderAndStream(buf, contentOffset);
        if (contentObj?.streamBytes) {
          const contentText = contentObj.streamBytes.toString('latin1');
          const markerMatch = /% DIWAN_PAGE=(\d+)/.exec(contentText);
          if (markerMatch) {
            marker = Number.parseInt(markerMatch[1]!, 10);
          }
        }
      }
    }
    pageMarkers.push(marker);

    const xobjMatch = /\/XObject\s*<<\s*[^>]+\s+(\d+)\s+0\s+R\s*>>/.exec(pageObj.header);
    if (xobjMatch) {
      const imageId = Number.parseInt(xobjMatch[1]!, 10);
      const imageOffset = offsets.get(imageId);
      if (imageOffset !== undefined) {
        const imageObj = readPdfObjectHeaderAndStream(buf, imageOffset);
        if (imageObj?.streamBytes) {
          imageStreamSha256s.push(
            crypto.createHash('sha256').update(imageObj.streamBytes).digest('hex')
          );
        }
      }
    }
  }

  return {
    pageCount: pageIds.length,
    rotations,
    imageStreamSha256s,
    pageMarkers,
  };
}