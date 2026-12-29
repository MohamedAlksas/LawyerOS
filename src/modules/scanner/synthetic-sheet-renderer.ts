import { crc32, deflateSync } from 'node:zlib';
import type { ScannerColorMode, ScannerPaperSize, ScannerSource } from './types';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_WIDTH_PX = 248;
const DEFAULT_HEIGHT_PX = 350;
const MIN_DIMENSION_PX = 64;
const MAX_DIMENSION_PX = 2048;

type Rgb = readonly [number, number, number];

interface SheetPalette {
  background: Rgb;
  border: Rgb;
  headerBg: Rgb;
  headerAccent: Rgb;
  headerText: Rgb;
  ink: Rgb;
  mutedInk: Rgb;
  ruleLine: Rgb;
  footerBg: Rgb;
}

const PALETTES: Record<ScannerColorMode, SheetPalette> = {
  COLOR: {
    background: [252, 250, 245],
    border: [15, 76, 92],
    headerBg: [15, 76, 92],
    headerAccent: [217, 119, 6],
    headerText: [255, 255, 255],
    ink: [17, 24, 39],
    mutedInk: [55, 95, 110],
    ruleLine: [194, 214, 222],
    footerBg: [232, 240, 243],
  },
  GRAYSCALE: {
    background: [248, 248, 248],
    border: [52, 52, 52],
    headerBg: [64, 64, 64],
    headerAccent: [148, 148, 148],
    headerText: [255, 255, 255],
    ink: [24, 24, 24],
    mutedInk: [92, 92, 92],
    ruleLine: [204, 204, 204],
    footerBg: [230, 230, 230],
  },
  MONOCHROME: {
    background: [255, 255, 255],
    border: [0, 0, 0],
    headerBg: [0, 0, 0],
    headerAccent: [255, 255, 255],
    headerText: [255, 255, 255],
    ink: [0, 0, 0],
    mutedInk: [0, 0, 0],
    ruleLine: [0, 0, 0],
    footerBg: [255, 255, 255],
  },
};

// Minimal 5x7 uppercase ASCII bitmap font (each row is a 5-bit mask).
const FONT_5X7: Record<string, readonly number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 12, 12],
  '/': [1, 2, 2, 4, 8, 8, 16],
  ':': [0, 12, 12, 0, 12, 12, 0],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 2, 4, 8, 31],
  '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 16, 30, 1, 1, 30],
  '6': [14, 16, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 1, 14],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 18, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
};

function sanitizeAsciiMetadata(input: string, maxLen: number): string {
  return input
    .toUpperCase()
    .replace(/[^A-Z0-9 .:/-]/g, '')
    .trim()
    .slice(0, maxLen);
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function padPageNum(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export interface SyntheticSheetRenderOptions {
  pageNumber: number;
  totalPages: number;
  colorMode: ScannerColorMode;
  source: ScannerSource;
  dpi: number;
  paperSize: ScannerPaperSize;
  batchLabel?: string;
  widthPx?: number;
  heightPx?: number;
}

/**
 * Renders a valid 8-bit RGB PNG synthetic A4 test sheet with an unmistakable
 * TOP orientation bar, bold page number, metadata lines, and ruled content.
 */
export function renderSyntheticSheetPng(opts: SyntheticSheetRenderOptions): Buffer {
  const width = opts.widthPx ?? DEFAULT_WIDTH_PX;
  const height = opts.heightPx ?? DEFAULT_HEIGHT_PX;

  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < MIN_DIMENSION_PX ||
    width > MAX_DIMENSION_PX ||
    height < MIN_DIMENSION_PX ||
    height > MAX_DIMENSION_PX
  ) {
    throw new Error(`Invalid synthetic sheet dimensions: ${width}x${height}`);
  }
  if (!Number.isInteger(opts.pageNumber) || opts.pageNumber < 1) {
    throw new Error(`Invalid synthetic sheet pageNumber: ${opts.pageNumber}`);
  }
  if (!Number.isInteger(opts.totalPages) || opts.totalPages < 1) {
    throw new Error(`Invalid synthetic sheet totalPages: ${opts.totalPages}`);
  }

  const palette = PALETTES[opts.colorMode];
  const stride = 1 + width * 3;
  const rawScanlines = Buffer.alloc(stride * height);

  const setPixel = (x: number, y: number, color: Rgb): void => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const offset = y * stride + 1 + x * 3;
    rawScanlines[offset] = color[0];
    rawScanlines[offset + 1] = color[1];
    rawScanlines[offset + 2] = color[2];
  };

  const fillRect = (x: number, y: number, w: number, h: number, color: Rgb): void => {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(width, Math.floor(x + w));
    const y1 = Math.min(height, Math.floor(y + h));
    for (let py = y0; py < y1; py++) {
      let rowOffset = py * stride + 1 + x0 * 3;
      for (let px = x0; px < x1; px++) {
        rawScanlines[rowOffset] = color[0];
        rawScanlines[rowOffset + 1] = color[1];
        rawScanlines[rowOffset + 2] = color[2];
        rowOffset += 3;
      }
    }
  };

  const drawText = (
    text: string,
    x: number,
    y: number,
    scale: number,
    color: Rgb,
    spacing = 1
  ): void => {
    const upper = text.toUpperCase();
    let cursorX = Math.floor(x);
    for (let i = 0; i < upper.length; i++) {
      const glyph = FONT_5X7[upper[i]!] ?? FONT_5X7[' ']!;
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row]!;
        for (let col = 0; col < 5; col++) {
          if ((bits >> (4 - col)) & 1) {
            fillRect(cursorX + col * scale, y + row * scale, scale, scale, color);
          }
        }
      }
      cursorX += (5 + spacing) * scale;
    }
  };

  const measureText = (text: string, scale: number, spacing = 1): number => {
    if (text.length === 0) return 0;
    return (text.length * 5 + (text.length - 1) * spacing) * scale;
  };

  // Fill background (scanline filter bytes remain 0)
  fillRect(0, 0, width, height, palette.background);

  // Outer border (4 px inset)
  fillRect(4, 4, width - 8, 2, palette.border);
  fillRect(4, height - 6, width - 8, 2, palette.border);
  fillRect(4, 4, 2, height - 8, palette.border);
  fillRect(width - 6, 4, 2, height - 8, palette.border);

  // Top orientation header bar + accent stripe + upward arrow + right corner marker
  const headerHeight = Math.max(30, Math.floor(height * 0.11));
  fillRect(6, 6, width - 12, headerHeight, palette.headerBg);
  fillRect(6, 6 + headerHeight, width - 12, 5, palette.headerAccent);

  const topLabel = 'TOP';
  const topScale = 2;
  drawText(
    topLabel,
    Math.floor((width - measureText(topLabel, topScale)) / 2),
    6 + Math.floor((headerHeight - 7 * topScale) / 2),
    topScale,
    palette.headerText
  );

  const arrowCenterX = 24;
  const arrowTopY = 12;
  for (let row = 0; row < 12; row++) {
    for (let dx = -row; dx <= row; dx++) {
      setPixel(arrowCenterX + dx, arrowTopY + row, palette.headerAccent);
    }
  }
  fillRect(width - 32, 14, 12, 12, palette.headerAccent);

  // Bold page label centered near upper-middle
  const pageText = `PAGE ${padPageNum(opts.pageNumber)} / ${padPageNum(opts.totalPages)}`;
  const maxPageScale = width >= 220 && pageText.length <= 12 ? 3 : 2;
  const pageScale = measureText(pageText, maxPageScale) <= width - 24 ? maxPageScale : 2;
  const pageY = headerHeight + 28;
  drawText(pageText, Math.floor((width - measureText(pageText, pageScale)) / 2), pageY, pageScale, palette.ink);

  // Large standalone numeral badge for thumbnail readability
  const badgeText = padPageNum(opts.pageNumber);
  const badgeScale = width >= 200 ? 4 : 3;
  const badgeW = measureText(badgeText, badgeScale) + 20;
  const badgeH = 7 * badgeScale + 16;
  const badgeX = Math.floor((width - badgeW) / 2);
  const badgeY = pageY + 7 * pageScale + 14;
  fillRect(badgeX, badgeY, badgeW, badgeH, palette.footerBg);
  fillRect(badgeX, badgeY, badgeW, 2, palette.border);
  fillRect(badgeX, badgeY + badgeH - 2, badgeW, 2, palette.border);
  fillRect(badgeX, badgeY, 2, badgeH, palette.border);
  fillRect(badgeX + badgeW - 2, badgeY, 2, badgeH, palette.border);
  drawText(badgeText, badgeX + 10, badgeY + 8, badgeScale, palette.ink);

  // Metadata lines
  const sourceCode = opts.source === 'FLATBED' ? 'FB' : 'ADF';
  const modeCode =
    opts.colorMode === 'MONOCHROME'
      ? 'MONO'
      : opts.colorMode === 'GRAYSCALE'
        ? 'GRAY'
        : 'COLOR';
  const metaY = badgeY + badgeH + 14;
  const metaLine1 = `SRC:${sourceCode} DPI:${opts.dpi}`;
  const metaLine2 = `${opts.paperSize} ${modeCode}`;
  drawText(metaLine1, Math.floor((width - measureText(metaLine1, 1)) / 2), metaY, 1, palette.mutedInk);
  drawText(metaLine2, Math.floor((width - measureText(metaLine2, 1)) / 2), metaY + 12, 1, palette.mutedInk);

  const safeBatch = opts.batchLabel ? sanitizeAsciiMetadata(opts.batchLabel, 24) : '';
  if (safeBatch) {
    drawText(safeBatch, Math.floor((width - measureText(safeBatch, 1)) / 2), metaY + 24, 1, palette.mutedInk);
  }

  // Ruled synthetic document body lines
  const rulesStartY = metaY + (safeBatch ? 40 : 30);
  const footerHeight = 24;
  const rulesEndY = height - footerHeight - 14;
  let lineIndex = 0;
  for (let ry = rulesStartY; ry < rulesEndY; ry += 12) {
    const variance = ((opts.pageNumber * 7 + lineIndex * 13) % 5) * 10;
    const lineWidth = Math.max(40, width - 44 - variance);
    fillRect(22, ry, lineWidth, 2, palette.ruleLine);
    lineIndex++;
  }

  // Footer band
  const footerY = height - 6 - footerHeight;
  fillRect(6, footerY, width - 12, footerHeight, palette.footerBg);
  fillRect(6, footerY, width - 12, 1, palette.border);
  const footerText = 'SYNTHETIC TEST SHEET';
  drawText(
    footerText,
    Math.floor((width - measureText(footerText, 1)) / 2),
    footerY + 9,
    1,
    palette.ink
  );

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const commentPayload = [
    `DIWAN_SYNTH_PAGE=${opts.pageNumber}/${opts.totalPages}`,
    `SRC=${opts.source}`,
    `DPI=${opts.dpi}`,
    `MODE=${opts.colorMode}`,
    ...(safeBatch ? [`BATCH=${safeBatch}`] : []),
  ].join('|');
  const textData = Buffer.from(`Comment\0${commentPayload}`, 'latin1');
  const idatData = deflateSync(rawScanlines);

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('tEXt', textData),
    makePngChunk('IDAT', idatData),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Appends a valid PNG tEXt padding chunk immediately before IEND so oversized-page
 * tests still deliver a structurally valid PNG exceeding MAX_DOCUMENT_BYTES.
 */
export function padValidPngToSize(pngBytes: Buffer, targetBytes: number): Buffer {
  if (pngBytes.byteLength >= targetBytes) {
    return pngBytes;
  }
  const iendLen = 12;
  const beforeIend = pngBytes.subarray(0, pngBytes.byteLength - iendLen);
  const iendChunk = pngBytes.subarray(pngBytes.byteLength - iendLen);
  const prefix = Buffer.from('Padding\0', 'latin1');
  const neededDataLen = Math.max(prefix.byteLength, targetBytes - pngBytes.byteLength - 12);
  const padData = Buffer.alloc(neededDataLen, 0x20);
  prefix.copy(padData, 0);
  return Buffer.concat([beforeIend, makePngChunk('tEXt', padData), iendChunk]);
}