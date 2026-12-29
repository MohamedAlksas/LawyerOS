import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasActivePdfFeatures } from '@/modules/documents/content-validator';
import { MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import {
  REMOTE_MAX_DECODED_PIXELS_BYTES,
  ScannerAdapterError,
  WindowsTwainRicohAdapter,
  assembleScannedPagesToPdfFile,
  decodeCcittGroup4,
  encodeCcittGroup4,
  estimatePdfAssemblyOverheadBytes,
  inspectAssembledPdfStructure,
  inspectImageDimensionsAndPixelBudget,
  renderSyntheticSheetPng,
  type ScannerRotation,
  type TwainWorkerProcessHandle,
  type TwainWorkerSpawner,
} from '@/modules/scanner';
import { buildSyntheticJpeg, makePngChunk } from '../helpers/synthetic-files';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function build1bppPng(
  packedRows: Buffer,
  width: number,
  height: number,
  filterTypes?: readonly number[]
): Buffer {
  const rowBytes = Math.ceil(width / 8);
  const raw = Buffer.alloc(height * (1 + rowBytes));
  let prev = Buffer.alloc(rowBytes);
  const tailBits = width & 7;
  const tailMask = tailBits === 0 ? 0xff : (0xff << (8 - tailBits)) & 0xff;

  for (let y = 0; y < height; y++) {
    const filter = filterTypes ? filterTypes[y % filterTypes.length]! : 0;
    const cur = Buffer.from(packedRows.subarray(y * rowBytes, (y + 1) * rowBytes));
    if (tailMask !== 0xff) {
      cur[rowBytes - 1] = cur[rowBytes - 1]! & tailMask;
    }
    const dstStart = y * (1 + rowBytes);
    raw[dstStart] = filter;
    for (let i = 0; i < rowBytes; i++) {
      const x = cur[i]!;
      const left = i >= 1 ? cur[i - 1]! : 0;
      const up = prev[i]!;
      const upLeft = i >= 1 ? prev[i - 1]! : 0;
      if (filter === 0) raw[dstStart + 1 + i] = x;
      else if (filter === 1) raw[dstStart + 1 + i] = (x - left) & 0xff;
      else if (filter === 2) raw[dstStart + 1 + i] = (x - up) & 0xff;
      else if (filter === 3) raw[dstStart + 1 + i] = (x - Math.floor((left + up) / 2)) & 0xff;
      else {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        raw[dstStart + 1 + i] = (x - pred) & 0xff;
      }
    }
    prev = cur;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; // bitDepth
  ihdr[9] = 0; // colorType grayscale
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIndexedPng(
  width: number,
  height: number,
  indices: Buffer,
  paletteRgb: readonly (readonly [number, number, number])[],
  trns?: readonly number[]
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 3; // indexed palette
  const plte = Buffer.alloc(paletteRgb.length * 3);
  paletteRgb.forEach(([r, g, b], idx) => {
    plte[idx * 3] = r;
    plte[idx * 3 + 1] = g;
    plte[idx * 3 + 2] = b;
  });
  const raw = Buffer.alloc(height * (1 + width));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width)] = 0;
    indices.copy(raw, y * (1 + width) + 1, y * width, (y + 1) * width);
  }
  const chunks = [PNG_SIG, makePngChunk('IHDR', ihdr), makePngChunk('PLTE', plte)];
  if (trns) {
    chunks.push(makePngChunk('tRNS', Buffer.from(trns)));
  }
  chunks.push(makePngChunk('IDAT', zlib.deflateSync(raw)));
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function buildGray8Png(width: number, height: number, pixels: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc(height * (1 + width));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width)] = 0;
    pixels.copy(raw, y * (1 + width) + 1, y * width, (y + 1) * width);
  }
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildCustomHeaderPng(width: number, height: number, bitDepth: number, colorType: number, interlace = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return Buffer.concat([PNG_SIG, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

function buildJpegWithDims(width: number, height: number, components: 1 | 3 = 3): Buffer {
  if (components === 1) {
    const base = Buffer.from(buildSyntheticJpeg('GRAY-DIM'));
    const sofIdx = base.indexOf(Buffer.from([0xff, 0xc0]));
    base.writeUInt16BE(height, sofIdx + 5);
    base.writeUInt16BE(width, sofIdx + 7);
    return base;
  }
  const base = Buffer.from(buildSyntheticJpeg(0x2233));
  base.writeUInt16BE(height, 7);
  base.writeUInt16BE(width, 9);
  return base;
}

function makePackedBuffer(width: number, height: number, isWhite: (x: number, y: number) => boolean, dirtyTail = false): { dirty: Buffer; clean: Buffer } {
  const stride = Math.ceil(width / 8);
  const clean = Buffer.alloc(stride * height);
  const dirty = Buffer.alloc(stride * height);
  const tailBits = width & 7;
  const dirtyMask = tailBits === 0 ? 0 : (1 << (8 - tailBits)) - 1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isWhite(x, y)) {
        clean[y * stride + (x >> 3)]! |= 1 << (7 - (x & 7));
        dirty[y * stride + (x >> 3)]! |= 1 << (7 - (x & 7));
      }
    }
    if (dirtyTail && dirtyMask !== 0) {
      dirty[y * stride + stride - 1]! |= dirtyMask;
    }
  }
  return { dirty, clean };
}

function deterministicNoise1bpp(width: number, height: number, seedInit = 0x12345678): Buffer {
  const stride = Math.ceil(width / 8);
  const out = Buffer.alloc(stride * height);
  let s = seedInit >>> 0;
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < stride; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      out[y * stride + i] = (s >>> 24) & 0xff;
    }
    const rem = width & 7;
    if (rem !== 0) {
      out[y * stride + stride - 1]! &= (0xff << (8 - rem)) & 0xff;
    }
  }
  return out;
}

function padGrayscaleJpegByExactDelta(base: Buffer, extraBytes: number): Buffer {
  if (extraBytes === 0) return Buffer.from(base);
  if (extraBytes < 0 || base[0] !== 0xff || base[1] !== 0xd8) {
    throw new Error(`Invalid JPEG padding delta: ${extraBytes}`);
  }
  const chunks: Buffer[] = [];
  let remaining = extraBytes;

  // If the trailing remainder is 1..3 bytes, extend the existing initial COM segment (built by buildSyntheticJpeg).
  const rem = remaining % 65_537;
  let workingBase = base;
  if (rem > 0 && rem < 4) {
    if (base[2] !== 0xff || base[3] !== 0xfe) {
      throw new Error('Expected leading COM marker in synthetic grayscale JPEG');
    }
    const existingLen = base.readUInt16BE(4);
    const grownLen = existingLen + rem;
    if (grownLen > 0xffff) {
      throw new Error('Leading COM marker overflow');
    }
    const patched = Buffer.allocUnsafe(base.byteLength + rem);
    base.copy(patched, 0, 0, 4);
    patched.writeUInt16BE(grownLen, 4);
    base.copy(patched, 6, 6, 4 + existingLen);
    patched.fill(0x41, 4 + existingLen, 4 + existingLen + rem);
    base.copy(patched, 4 + existingLen + rem, 4 + existingLen);
    workingBase = patched;
    remaining -= rem;
  }

  while (remaining > 0) {
    const segTotal = Math.min(65_537, remaining);
    const payloadLen = segTotal - 4;
    const seg = Buffer.allocUnsafe(segTotal);
    seg[0] = 0xff;
    seg[1] = 0xfe;
    seg.writeUInt16BE(payloadLen + 2, 2);
    if (payloadLen > 0) seg.fill(0x50, 4);
    chunks.push(seg);
    remaining -= segTotal;
  }

  return Buffer.concat([workingBase.subarray(0, 2), ...chunks, workingBase.subarray(2)]);
}

describe('T20 Unit: CCITT G4, PDF 1.4 compression optimization, PNG/JPEG budgets & adapter limits', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diwan-t20-comp-'));
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('ITU-T T.6 (CCITT Group 4) bit-exact codec', () => {
    it('round-trips 1x1 white/black, 1x17 alternating, all-white, all-black, checkerboard, grid, and strokes', () => {
      const cases: Array<{ name: string; w: number; h: number; fn: (x: number, y: number) => boolean }> = [
        { name: '1x1-white', w: 1, h: 1, fn: () => true },
        { name: '1x1-black', w: 1, h: 1, fn: () => false },
        { name: '1x17-alternating', w: 1, h: 17, fn: (_, y) => y % 2 === 0 },
        { name: 'all-white-200x40', w: 200, h: 40, fn: () => true },
        { name: 'all-black-200x40', w: 200, h: 40, fn: () => false },
        { name: 'checkerboard-64x32', w: 64, h: 32, fn: (x, y) => ((x + y) & 1) === 0 },
        { name: 'table-grid-320x160', w: 320, h: 160, fn: (x, y) => !(x % 32 === 0 || y % 20 === 0) },
        {
          name: 'text-strokes-400x120',
          w: 400,
          h: 120,
          fn: (x, y) => {
            if (y % 15 >= 3 && y % 15 <= 9) {
              return !(x >= 20 && x < 380 && ((x % 17 < 10 && y % 3 === 0) || x % 29 === 0));
            }
            return true;
          },
        },
      ];

      for (const tc of cases) {
        const { dirty, clean } = makePackedBuffer(tc.w, tc.h, tc.fn, true);
        const encoded = encodeCcittGroup4(dirty, tc.w, tc.h);
        const decoded = decodeCcittGroup4(encoded, tc.w, tc.h);
        expect(decoded.equals(clean), `round-trip mismatch for ${tc.name}`).toBe(true);
      }
    });

    it('handles odd & wide widths including >2560 make-up runs with dirty trailing bits ignored on encode and zeroed on decode', () => {
      const widths = [7, 9, 13, 63, 64, 65, 1728, 2560, 2624, 5200];
      for (const w of widths) {
        const h = w >= 2560 ? 6 : 12;
        const { dirty, clean } = makePackedBuffer(
          w,
          h,
          (x, y) => {
            if (y === 0) return true;
            if (y === 1) return false;
            return !((x >= Math.floor(w / 5) && x < Math.floor(w / 5) + 3) || (y === 3 && x % 11 === 0));
          },
          true
        );
        const encoded = encodeCcittGroup4(dirty, w, h);
        const decoded = decodeCcittGroup4(encoded, w, h);
        expect(decoded.equals(clean), `mismatch for width ${w}`).toBe(true);
        const rem = w & 7;
        if (rem !== 0) {
          const stride = Math.ceil(w / 8);
          const mask = (1 << (8 - rem)) - 1;
          for (let y = 0; y < h; y++) {
            expect(decoded[y * stride + stride - 1]! & mask).toBe(0);
          }
        }
      }
    });

    it('rejects invalid dimensions, short buffers, truncated streams missing EOFB, and corrupted Huffman bits', () => {
      const onePxWhite = Buffer.from([0x80]);
      expect(() => encodeCcittGroup4(onePxWhite, 0, 1)).toThrow();
      expect(() => encodeCcittGroup4(onePxWhite, 16_385, 1)).toThrow();
      expect(() => encodeCcittGroup4(onePxWhite, 1, 0)).toThrow();
      expect(() => encodeCcittGroup4(onePxWhite, 1, 16_385)).toThrow();
      expect(() => encodeCcittGroup4(Buffer.alloc(0), 8, 2)).toThrow();
      expect(() => encodeCcittGroup4(Buffer.alloc(1), 9, 2)).toThrow();

      expect(() => decodeCcittGroup4(Buffer.alloc(0), 1, 1)).toThrow();
      expect(() => decodeCcittGroup4(onePxWhite, 0, 1)).toThrow();
      expect(() => decodeCcittGroup4(onePxWhite, 16_385, 1)).toThrow();

      const valid = encodeCcittGroup4(makePackedBuffer(64, 16, (x, y) => !(x === y)).clean, 64, 16);
      const truncated = valid.subarray(0, Math.max(1, valid.byteLength - 2));
      expect(() => decodeCcittGroup4(truncated, 64, 16)).toThrow();

      const corrupt = Buffer.from([0x00, 0x00, 0x00, 0x00]);
      expect(() => decodeCcittGroup4(corrupt, 32, 8)).toThrow();
    });
  });

  describe('pdf-assembler compression, color space, budget, and 20-page assembly', () => {
    it('embeds 1-bpp PNG (all filter types 0..4, odd width) as /DeviceGray /BitsPerComponent 1 using /CCITTFaxDecode when smaller and /FlateDecode on noise', async () => {
      // Slanted diagonal band at odd width: non-periodic row shifts favor CCITT G4 delta coding over Flate.
      const w = 1003;
      const h = 800;
      const bandRows = makePackedBuffer(w, h, (x, y) => {
        const x0 = 100 + Math.floor(y * 0.6);
        return !(x >= x0 && x < x0 + 200);
      }).clean;
      const bandPng = build1bppPng(bandRows, w, h, [0, 1, 2, 3, 4]);
      const bandPdfPath = path.join(tmpDir, 'mono-ccitt.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [{ bytes: bandPng, mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
        outputPath: bandPdfPath,
      });
      const bandPdf = fs.readFileSync(bandPdfPath);
      expect(hasActivePdfFeatures(bandPdf)).toBe(false);
      expect(inspectAssembledPdfStructure(bandPdf)).toMatchObject({
        pageCount: 1,
        colorSpaces: ['/DeviceGray'],
        bitsPerComponents: [1],
        filters: ['/CCITTFaxDecode'],
      });

      const noise1bpp = deterministicNoise1bpp(160, 120);
      const noisePng = build1bppPng(noise1bpp, 160, 120, [0]);
      const noisePdfPath = path.join(tmpDir, 'mono-noise.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [{ bytes: noisePng, mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
        outputPath: noisePdfPath,
      });
      const noisePdf = fs.readFileSync(noisePdfPath);
      expect(hasActivePdfFeatures(noisePdf)).toBe(false);
      expect(inspectAssembledPdfStructure(noisePdf)).toMatchObject({
        pageCount: 1,
        colorSpaces: ['/DeviceGray'],
        bitsPerComponents: [1],
        filters: ['/FlateDecode'],
      });
    });

    it('emits 1-channel /DeviceGray for indexed grayscale PNG (including tRNS + unused color sentinel) and /DeviceRGB for indexed color PNG', async () => {
      const w = 64;
      const h = 64;
      const indices = Buffer.alloc(w * h);
      for (let i = 0; i < indices.length; i++) {
        indices[i] = i % 3; // only uses entries 0, 1, 2 — entry 3 (red sentinel) is unused!
      }
      const indexedGrayPng = buildIndexedPng(
        w,
        h,
        indices,
        [
          [0, 0, 0],
          [120, 120, 120],
          [240, 240, 240],
          [255, 0, 0], // unused non-gray sentinel
        ],
        [255, 128, 255, 255]
      );
      const indexedColorPng = buildIndexedPng(w, h, indices, [
        [20, 20, 20],
        [200, 10, 10], // used color!
        [250, 250, 250],
      ]);

      const outGray = path.join(tmpDir, 'indexed-gray.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [{ bytes: indexedGrayPng, mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
        outputPath: outGray,
      });
      expect(inspectAssembledPdfStructure(fs.readFileSync(outGray))).toMatchObject({
        pageCount: 1,
        colorSpaces: ['/DeviceGray'],
        bitsPerComponents: [8],
      });

      const outColor = path.join(tmpDir, 'indexed-color.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [{ bytes: indexedColorPng, mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
        outputPath: outColor,
      });
      expect(inspectAssembledPdfStructure(fs.readFileSync(outColor))).toMatchObject({
        pageCount: 1,
        colorSpaces: ['/DeviceRGB'],
        bitsPerComponents: [8],
      });
    });

    it('selects PNG Up-predictor (Predictor 12) over raw FlateDecode level-9 when smaller', async () => {
      const w = 128;
      const h = 128;
      const pixels = Buffer.alloc(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          pixels[y * w + x] = (x * 2 + Math.floor(y / 2)) & 0xff;
        }
      }
      const gradPng = buildGray8Png(w, h, pixels);
      const outPath = path.join(tmpDir, 'up-predictor.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [{ bytes: gradPng, mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
        outputPath: outPath,
      });
      const pdfText = fs.readFileSync(outPath).toString('latin1');
      expect(pdfText).toContain('/Predictor 12');
      expect(inspectAssembledPdfStructure(fs.readFileSync(outPath))).toMatchObject({
        pageCount: 1,
        colorSpaces: ['/DeviceGray'],
        filters: ['/FlateDecode'],
        bitsPerComponents: [8],
      });
    });

    it('embeds JPEG streams zero-recompression with exact SHA-256 and maps 1-comp to /DeviceGray, 3-comp to /DeviceRGB', async () => {
      const grayJpeg = buildSyntheticJpeg('ZERO-RECOMP-GRAY');
      const rgbJpeg = buildSyntheticJpeg(0x4455);
      const outPath = path.join(tmpDir, 'jpeg-zero-recomp.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [
          { bytes: grayJpeg, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 },
          { bytes: rgbJpeg, mimeType: 'image/jpeg', rotation: 90, pageNumber: 2 },
        ],
        outputPath: outPath,
      });
      const struct = inspectAssembledPdfStructure(fs.readFileSync(outPath));
      expect(struct.pageCount).toBe(2);
      expect(struct.colorSpaces).toEqual(['/DeviceGray', '/DeviceRGB']);
      expect(struct.filters).toEqual(['/DCTDecode', '/DCTDecode']);
      expect(struct.bitsPerComponents).toEqual([8, 8]);
      expect(struct.imageStreamSha256s).toEqual([sha256Hex(grayJpeg), sha256Hex(rgbJpeg)]);
      expect(struct.imageStreamBytes).toEqual([grayJpeg.byteLength, rgbJpeg.byteLength]);
    });

    it('computes estimatePdfAssemblyOverheadBytes accurately and enforces exact maxBytes boundary with zero leftover temp files', async () => {
      const oh0 = estimatePdfAssemblyOverheadBytes(0);
      const oh20 = estimatePdfAssemblyOverheadBytes(20);
      const oh20Title = estimatePdfAssemblyOverheadBytes(20, 'Document Title');
      expect(oh20).toBeGreaterThan(oh0);
      expect(oh20Title).toBeGreaterThan(oh20);
      expect(oh20).toBe(1024 + 20 * 768);
      expect(oh20Title).toBe(1024 + 20 * 768 + 160);

      const pageJpeg = buildSyntheticJpeg('EXACT-CAP');
      const probePath = path.join(tmpDir, 'exact-probe.pdf');
      const probe = await assembleScannedPagesToPdfFile({
        pages: [{ bytes: pageJpeg, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 }],
        outputPath: probePath,
      });
      expect(probe.sizeBytes).toBeLessThanOrEqual(pageJpeg.byteLength + estimatePdfAssemblyOverheadBytes(1));

      const exactOk = path.join(tmpDir, 'exact-ok.pdf');
      const okRes = await assembleScannedPagesToPdfFile({
        pages: [{ bytes: pageJpeg, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 }],
        outputPath: exactOk,
        maxBytes: probe.sizeBytes,
      });
      expect(okRes.sizeBytes).toBe(probe.sizeBytes);

      const exactFail = path.join(tmpDir, 'exact-fail.pdf');
      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: pageJpeg, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 }],
          outputPath: exactFail,
          maxBytes: probe.sizeBytes - 1,
        })
      ).rejects.toMatchObject({ name: 'DocumentValidationError', reasonCode: 'PAYLOAD_TOO_LARGE' });
      expect(fs.readdirSync(tmpDir).filter((n) => n.startsWith('exact-fail.pdf'))).toEqual([]);
    });

    it('rejects >64 MiB decoded pixel footprint on both JPEG (5000x5000) and PNG (5000x5000)', async () => {
      expect(5000 * 5000 * 4).toBeGreaterThan(REMOTE_MAX_DECODED_PIXELS_BYTES);
      const hugeJpeg = buildJpegWithDims(5000, 5000, 3);
      const hugePng = buildCustomHeaderPng(5000, 5000, 8, 2);

      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: hugeJpeg, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 }],
          outputPath: path.join(tmpDir, 'huge-jpeg.pdf'),
        })
      ).rejects.toMatchObject({ name: 'DocumentValidationError', reasonCode: 'PAYLOAD_TOO_LARGE' });

      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: hugePng, mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
          outputPath: path.join(tmpDir, 'huge-png.pdf'),
        })
      ).rejects.toMatchObject({ name: 'DocumentValidationError', reasonCode: 'PAYLOAD_TOO_LARGE' });
    });

    it('assembles 20-page mixed PDF (1-bpp, gray PNG, color PNG, gray JPEG, RGB JPEG) with exact metadata and bounded heap', async () => {
      const monoPng = build1bppPng(makePackedBuffer(96, 64, (x, y) => !(x % 16 === 0 || y % 16 === 0)).clean, 96, 64, [0, 2]);
      const colorPng = renderSyntheticSheetPng({ pageNumber: 1, totalPages: 20, colorMode: 'COLOR', source: 'ADF', dpi: 300, paperSize: 'A4' });
      const grayJpg = buildSyntheticJpeg('MIX-GRAY-1');
      const rgbJpg = buildSyntheticJpeg(0x6677);
      const rotCycle: ScannerRotation[] = [0, 90, 180, 270];

      const pages = Array.from({ length: 20 }, (_, i) => {
        const mod = i % 4;
        if (mod === 0) return { bytes: monoPng, mimeType: 'image/png' as const, rotation: rotCycle[i % 4]!, pageNumber: i + 1 };
        if (mod === 1) return { bytes: grayJpg, mimeType: 'image/jpeg' as const, rotation: rotCycle[i % 4]!, pageNumber: i + 1 };
        if (mod === 2) return { bytes: colorPng, mimeType: 'image/png' as const, rotation: rotCycle[i % 4]!, pageNumber: i + 1 };
        return { bytes: rgbJpg, mimeType: 'image/jpeg' as const, rotation: rotCycle[i % 4]!, pageNumber: i + 1 };
      });

      const heapBefore = process.memoryUsage().heapUsed;
      const outPath = path.join(tmpDir, 'mixed-20.pdf');
      const res = await assembleScannedPagesToPdfFile({ pages, outputPath: outPath, title: 'Mixed 20 Pages' });
      const heapAfter = process.memoryUsage().heapUsed;
      const buf = fs.readFileSync(outPath);

      expect(res.pageCount).toBe(20);
      expect(res.sizeBytes).toBeLessThan(MAX_DOCUMENT_BYTES);
      expect(hasActivePdfFeatures(buf)).toBe(false);
      expect(heapAfter - heapBefore).toBeLessThan(64 * 1024 * 1024);

      const struct = inspectAssembledPdfStructure(buf);
      expect(struct.pageCount).toBe(20);
      expect(struct.pageMarkers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(struct.rotations).toEqual(pages.map((p) => p.rotation));
      expect(struct.colorSpaces).toHaveLength(20);
      expect(struct.filters).toHaveLength(20);
      expect(struct.bitsPerComponents).toHaveLength(20);
      expect(struct.imageStreamBytes).toHaveLength(20);
      expect(struct.colorSpaces[0]).toBe('/DeviceGray');
      expect(struct.bitsPerComponents[0]).toBe(1);
      expect(struct.colorSpaces[1]).toBe('/DeviceGray');
      expect(struct.filters[1]).toBe('/DCTDecode');
      expect(struct.colorSpaces[2]).toBe('/DeviceRGB');
      expect(struct.filters[2]).toBe('/FlateDecode');
      expect(struct.colorSpaces[3]).toBe('/DeviceRGB');
      expect(struct.filters[3]).toBe('/DCTDecode');
    });

    it('succeeds at exact MAX_DOCUMENT_BYTES (26,214,400 B) and rejects MAX_DOCUMENT_BYTES - 1 with zero leftover temp files', async () => {
      const exactDir = fs.mkdtempSync(path.join(tmpDir, 'exact-25m-'));
      try {
        const pageCount = 20;
        const basePages = Array.from({ length: pageCount }, (_, i) =>
          buildSyntheticJpeg(`EXACT25-P${String(i + 1).padStart(2, '0')}`)
        );
        const rotCycle: ScannerRotation[] = [0, 90, 180, 270];
        const probePath = path.join(exactDir, 'probe.pdf');
        const probe = await assembleScannedPagesToPdfFile({
          pages: basePages.map((bytes, i) => ({
            bytes,
            mimeType: 'image/jpeg' as const,
            rotation: rotCycle[i % 4]!,
            pageNumber: i + 1,
          })),
          outputPath: probePath,
        });
        fs.unlinkSync(probePath);

        // Iteratively pad valid COM segments across the 20 grayscale JPEGs so assembled size === MAX_DOCUMENT_BYTES exactly.
        const extras = new Array<number>(pageCount).fill(0);
        let diff = MAX_DOCUMENT_BYTES - probe.sizeBytes;
        let exactPages: Buffer[] = [];
        let exactSize = probe.sizeBytes;
        for (let attempt = 0; attempt < 4; attempt++) {
          const perPage = Math.floor(diff / pageCount);
          const rem = diff - perPage * pageCount;
          for (let i = 0; i < pageCount; i++) {
            extras[i] = extras[i]! + perPage + (i < rem ? 1 : 0);
          }
          exactPages = basePages.map((base, i) => padGrayscaleJpegByExactDelta(base, extras[i]!));
          const checkPath = path.join(exactDir, `check-${attempt}.pdf`);
          const checkRes = await assembleScannedPagesToPdfFile({
            pages: exactPages.map((bytes, i) => ({
              bytes,
              mimeType: 'image/jpeg' as const,
              rotation: rotCycle[i % 4]!,
              pageNumber: i + 1,
            })),
            outputPath: checkPath,
            maxBytes: MAX_DOCUMENT_BYTES + 4096,
          });
          exactSize = checkRes.sizeBytes;
          fs.unlinkSync(checkPath);
          diff = MAX_DOCUMENT_BYTES - exactSize;
          if (diff === 0) break;
        }
        expect(exactSize).toBe(MAX_DOCUMENT_BYTES);

        const okPath = path.join(exactDir, 'exact-max-ok.pdf');
        const okRes = await assembleScannedPagesToPdfFile({
          pages: exactPages.map((bytes, i) => ({
            bytes,
            mimeType: 'image/jpeg' as const,
            rotation: rotCycle[i % 4]!,
            pageNumber: i + 1,
          })),
          outputPath: okPath,
          maxBytes: MAX_DOCUMENT_BYTES,
        });
        expect(okRes.sizeBytes).toBe(MAX_DOCUMENT_BYTES);
        expect(okRes.pageCount).toBe(pageCount);
        expect(fs.statSync(okPath).size).toBe(MAX_DOCUMENT_BYTES);
        expect(fs.readdirSync(exactDir)).toEqual(['exact-max-ok.pdf']);
        fs.unlinkSync(okPath);

        const failPath = path.join(exactDir, 'exact-max-fail.pdf');
        await expect(
          assembleScannedPagesToPdfFile({
            pages: exactPages.map((bytes, i) => ({
              bytes,
              mimeType: 'image/jpeg' as const,
              rotation: rotCycle[i % 4]!,
              pageNumber: i + 1,
            })),
            outputPath: failPath,
            maxBytes: MAX_DOCUMENT_BYTES - 1,
          })
        ).rejects.toMatchObject({ name: 'DocumentValidationError', reasonCode: 'PAYLOAD_TOO_LARGE' });
        expect(fs.readdirSync(exactDir)).toEqual([]);
      } finally {
        fs.rmSync(exactDir, { recursive: true, force: true });
      }
    });

    it('assembles 20 distinct grayscale JPEG streams with mixed rotations, zero recompression, bounded overhead, and no active PDF features', async () => {
      const gray20Dir = fs.mkdtempSync(path.join(tmpDir, 'gray20-'));
      try {
        const rotCycle: ScannerRotation[] = [0, 90, 180, 270];
        const pages = Array.from({ length: 20 }, (_, i) => {
          const base = buildSyntheticJpeg(`GRAY20-SHEET-${String(i + 1).padStart(2, '0')}-${'X'.repeat(i)}`);
          const bytes = padGrayscaleJpegByExactDelta(base, 512 + i * 137);
          return {
            bytes,
            mimeType: 'image/jpeg' as const,
            rotation: rotCycle[i % 4]!,
            pageNumber: i + 1,
          };
        });
        const inputShas = pages.map((p) => sha256Hex(p.bytes));
        expect(new Set(inputShas).size).toBe(20);
        const sumPageBytes = pages.reduce((sum, p) => sum + p.bytes.byteLength, 0);

        const outPath = path.join(gray20Dir, 'realistic-gray-20.pdf');
        const res = await assembleScannedPagesToPdfFile({
          pages,
          outputPath: outPath,
          maxBytes: MAX_DOCUMENT_BYTES,
        });
        const pdfBuf = fs.readFileSync(outPath);

        expect(res.pageCount).toBe(20);
        expect(res.rotations).toEqual(pages.map((p) => p.rotation));
        expect(res.sizeBytes - sumPageBytes).toBeGreaterThan(0);
        expect(res.sizeBytes - sumPageBytes).toBeLessThanOrEqual(estimatePdfAssemblyOverheadBytes(20));
        expect(hasActivePdfFeatures(pdfBuf)).toBe(false);
        expect(fs.readdirSync(gray20Dir)).toEqual(['realistic-gray-20.pdf']);

        const struct = inspectAssembledPdfStructure(pdfBuf);
        expect(struct.pageCount).toBe(20);
        expect(struct.pageMarkers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(struct.rotations).toEqual(pages.map((p) => p.rotation));
        expect(struct.colorSpaces).toEqual(Array.from({ length: 20 }, () => '/DeviceGray'));
        expect(struct.filters).toEqual(Array.from({ length: 20 }, () => '/DCTDecode'));
        expect(struct.bitsPerComponents).toEqual(Array.from({ length: 20 }, () => 8));
        expect(struct.imageStreamSha256s).toEqual(inputShas);
      } finally {
        fs.rmSync(gray20Dir, { recursive: true, force: true });
      }
    });

    it('cleans up temp files and leaves no partial output when page 12 of 20 is corrupt', async () => {
      const corruptDir = fs.mkdtempSync(path.join(tmpDir, 'corrupt12-'));
      try {
        const pages = Array.from({ length: 20 }, (_, i) => {
          if (i === 11) {
            return {
              bytes: Buffer.from('CORRUPT-PAGE-12-NOT-A-VALID-IMAGE', 'ascii'),
              mimeType: 'image/jpeg' as const,
              rotation: 0 as ScannerRotation,
              pageNumber: 12,
            };
          }
          return {
            bytes: buildSyntheticJpeg(`VALID-20-P${String(i + 1).padStart(2, '0')}`),
            mimeType: 'image/jpeg' as const,
            rotation: ([0, 90, 180, 270] as ScannerRotation[])[i % 4]!,
            pageNumber: i + 1,
          };
        });

        const outPath = path.join(corruptDir, 'corrupt-mid-batch.pdf');
        await expect(
          assembleScannedPagesToPdfFile({
            pages,
            outputPath: outPath,
            maxBytes: MAX_DOCUMENT_BYTES,
          })
        ).rejects.toMatchObject({
          name: 'DocumentValidationError',
          message: expect.stringContaining('12'),
        });
        expect(fs.readdirSync(corruptDir)).toEqual([]);
      } finally {
        fs.rmSync(corruptDir, { recursive: true, force: true });
      }
    });
  });

  describe('remote-bridge-contract inspectImageDimensionsAndPixelBudget', () => {
    it('accepts 1-bpp grayscale PNG and rejects 1-bpp RGB/palette, interlaced, and oversized-pixel PNG', () => {
      const valid1bpp = buildCustomHeaderPng(2481, 3507, 1, 0, 0);
      expect(inspectImageDimensionsAndPixelBudget(valid1bpp, 'image/png')).toEqual({ widthPx: 2481, heightPx: 3507 });

      expect(() => inspectImageDimensionsAndPixelBudget(buildCustomHeaderPng(100, 100, 1, 2, 0), 'image/png')).toThrow(ScannerAdapterError);
      expect(() => inspectImageDimensionsAndPixelBudget(buildCustomHeaderPng(100, 100, 1, 3, 0), 'image/png')).toThrow(ScannerAdapterError);
      expect(() => inspectImageDimensionsAndPixelBudget(buildCustomHeaderPng(100, 100, 1, 0, 1), 'image/png')).toThrow(ScannerAdapterError);
      expect(() => inspectImageDimensionsAndPixelBudget(buildCustomHeaderPng(5000, 5000, 1, 0, 0), 'image/png')).toThrow(
        expect.objectContaining({ code: 'OVERSIZED_PAGE' })
      );
    });
  });

  describe('WindowsTwainRicohAdapter maxTotalBytes guard and worker CLI flag', () => {
    it('rejects maxTotalBytes <= 0 cleanly and forwards --max-total-bytes to the worker spawner', async () => {
      const exePath = path.join(tmpDir, 'mock-worker.exe');
      fs.writeFileSync(exePath, Buffer.from('MZ-STUB', 'ascii'));
      const seenArgs: string[][] = [];

      const spawner: TwainWorkerSpawner = (_cmd: string, args: string[]): TwainWorkerProcessHandle => {
        seenArgs.push([...args]);
        const emitter = new EventEmitter();
        const stdout = new EventEmitter();
        const stderr = new EventEmitter();
        const outDirIdx = args.indexOf('--out-dir');
        const outDir = outDirIdx >= 0 ? args[outDirIdx + 1]! : tmpDir;
        const pagePath = path.join(outDir, 'page-0001.png');
        const png = renderSyntheticSheetPng({ pageNumber: 1, totalPages: 1, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4' });
        setImmediate(() => {
          fs.writeFileSync(pagePath, png);
          stdout.emit(
            'data',
            JSON.stringify({
              ok: true,
              mode: 'capture',
              capturedPages: 1,
              pages: [{ pageIndex: 1, path: pagePath, mimeType: 'image/png', width: 248, height: 350, bytes: png.byteLength, sha256: sha256Hex(png) }],
            }) + '\n'
          );
          emitter.emit('close', 0, null);
        });
        return {
          pid: 51234,
          stdout,
          stderr,
          once: (ev, listener) => emitter.once(ev, listener),
          kill: () => true,
        };
      };

      const adapter = new WindowsTwainRicohAdapter({
        workerPath: exePath,
        platform: 'win32',
        spawner,
        tempBaseDir: tmpDir,
      });

      await expect(
        adapter.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1, maxTotalBytes: 0 })
      ).rejects.toMatchObject({ code: 'OVERSIZED_PAGE' });

      await expect(
        adapter.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1, maxTotalBytes: -500 })
      ).rejects.toMatchObject({ code: 'OVERSIZED_PAGE' });

      expect(seenArgs).toHaveLength(0);

      await adapter.capture({
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 1,
        maxTotalBytes: 8_388_608,
      });
      expect(seenArgs).toHaveLength(1);
      const flagIdx = seenArgs[0]!.indexOf('--max-total-bytes');
      expect(flagIdx).toBeGreaterThanOrEqual(0);
      expect(seenArgs[0]![flagIdx + 1]).toBe('8388608');
    });

    it('scales default --timeout-sec for large ADF batches while honoring and clamping explicit captureTimeoutSec', async () => {
      const exePath = path.join(tmpDir, 'mock-worker-timeout.exe');
      fs.writeFileSync(exePath, Buffer.from('MZ-STUB', 'ascii'));
      const png = renderSyntheticSheetPng({
        pageNumber: 1,
        totalPages: 1,
        colorMode: 'GRAYSCALE',
        source: 'FLATBED',
        dpi: 300,
        paperSize: 'A4',
      });
      const seenTimeouts: string[] = [];

      const spawner: TwainWorkerSpawner = (_cmd: string, args: string[]): TwainWorkerProcessHandle => {
        const timeoutIdx = args.indexOf('--timeout-sec');
        seenTimeouts.push(timeoutIdx >= 0 ? args[timeoutIdx + 1]! : '');
        const outDirIdx = args.indexOf('--out-dir');
        const outDir = outDirIdx >= 0 ? args[outDirIdx + 1]! : tmpDir;
        const maxPagesIdx = args.indexOf('--max-pages');
        const maxPages = maxPagesIdx >= 0 ? Number.parseInt(args[maxPagesIdx + 1]!, 10) : 1;
        const emitter = new EventEmitter();
        const stdout = new EventEmitter();
        const stderr = new EventEmitter();
        setImmediate(() => {
          const pages = Array.from({ length: maxPages }, (_, idx) => {
            const pagePath = path.join(outDir, `page-${String(idx + 1).padStart(3, '0')}.png`);
            fs.writeFileSync(pagePath, png);
            return {
              pageIndex: idx + 1,
              path: pagePath,
              mimeType: 'image/png',
              width: 248,
              height: 350,
              bytes: png.byteLength,
              sha256: sha256Hex(png),
            };
          });
          stdout.emit(
            'data',
            JSON.stringify({
              ok: true,
              mode: 'capture',
              capturedPages: pages.length,
              pages,
            }) + '\n'
          );
          emitter.emit('close', 0, null);
        });
        return {
          pid: 51235,
          stdout,
          stderr,
          once: (ev, listener) => emitter.once(ev, listener),
          kill: () => true,
        };
      };

      const defaultAdapter = new WindowsTwainRicohAdapter({
        workerPath: exePath,
        platform: 'win32',
        spawner,
        tempBaseDir: tmpDir,
      });
      await defaultAdapter.capture({
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 20,
      });
      await defaultAdapter.capture({
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 1,
      });
      await defaultAdapter.capture({
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 10,
      });

      const explicitAdapter = new WindowsTwainRicohAdapter({
        workerPath: exePath,
        platform: 'win32',
        captureTimeoutSec: 240,
        spawner,
        tempBaseDir: tmpDir,
      });
      await explicitAdapter.capture({
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 20,
      });

      const highClampAdapter = new WindowsTwainRicohAdapter({
        workerPath: exePath,
        platform: 'win32',
        captureTimeoutSec: 999,
        spawner,
        tempBaseDir: tmpDir,
      });
      await highClampAdapter.capture({
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 20,
      });

      const zeroClampAdapter = new WindowsTwainRicohAdapter({
        workerPath: exePath,
        platform: 'win32',
        captureTimeoutSec: 0,
        spawner,
        tempBaseDir: tmpDir,
      });
      await zeroClampAdapter.capture({
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 20,
      });

      expect(seenTimeouts).toEqual(['300', '90', '90', '240', '90', '90']);
    });
  });
});