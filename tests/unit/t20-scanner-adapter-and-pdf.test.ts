import crypto from 'node:crypto';
import type { SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  detectDocumentMimeFromBytes,
  hasActivePdfFeatures,
  inspectFileContent,
} from '@/modules/documents/content-validator';
import { DocumentValidationError, MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import {
  DisabledScannerAdapter,
  MAX_EPHEMERAL_GRANT_TTL_MS,
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  SCANNER_DEFAULT_DPI,
  SCANNER_DEFAULT_PAPER_SIZE,
  SCANNER_HELPER_BRIDGE_POLICY,
  ScannerAdapterError,
  SyntheticRicohSimulatorAdapter,
  WindowsTwainRicohAdapter,
  assertSimulatorAllowed,
  assembleScannedPagesToPdfFile,
  createConfiguredScannerAdapter,
  generatePairingSecretHash,
  inspectAssembledPdfStructure,
  isReleaseRuntime,
  mintEphemeralScanGrant,
  padValidPngToSize,
  renderSyntheticSheetPng,
  resolveScannerRuntimePolicy,
  verifyEphemeralScanGrant,
  verifyPairingCode,
  type ScannerColorMode,
  type ScannerPaperSize,
  type ScannerRotation,
  type ScannerSource,
  type TwainWorkerProcessHandle,
  type TwainWorkerSpawner,
} from '@/modules/scanner';
import { buildSyntheticJpeg } from '../helpers/synthetic-files';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('T20 Unit: Scanner release guard, SP 3500SF simulator, streaming PDF assembler, and pairing grant contract', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t20-unit-'));
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('Release-mode impossibility & unproven hardware fail-closed guard', () => {
    it('classifies production, unset, empty, and unknown NODE_ENV values as release runtime', () => {
      expect(isReleaseRuntime('production')).toBe(true);
      expect(isReleaseRuntime('PRODUCTION')).toBe(true);
      expect(isReleaseRuntime('')).toBe(true);
      expect(isReleaseRuntime('   ')).toBe(true);
      expect(isReleaseRuntime('staging')).toBe(true);
      expect(isReleaseRuntime('qa')).toBe(true);
      expect(isReleaseRuntime('prod')).toBe(true);
      expect(isReleaseRuntime('test')).toBe(false);
      expect(isReleaseRuntime('development')).toBe(false);
    });

    it('forbids simulator mode in production, unset, unknown, and development environments', () => {
      const prodPolicy = resolveScannerRuntimePolicy({
        nodeEnvOverride: 'production',
        adapterModeOverride: 'simulator',
      });
      expect(prodPolicy).toMatchObject({
        enabled: false,
        mode: 'disabled',
        requestedMode: 'simulator',
        isSyntheticSimulator: false,
        simulatorForbidden: true,
        reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
      });

      const unsetEnvPolicy = resolveScannerRuntimePolicy({
        env: { SCANNER_ADAPTER_MODE: 'simulator' },
      });
      expect(unsetEnvPolicy).toMatchObject({
        enabled: false,
        mode: 'disabled',
        isSyntheticSimulator: false,
        simulatorForbidden: true,
        reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
      });

      const unknownEnvPolicy = resolveScannerRuntimePolicy({
        env: { NODE_ENV: 'staging', SCANNER_ADAPTER_MODE: 'simulator' },
      });
      expect(unknownEnvPolicy).toMatchObject({
        enabled: false,
        mode: 'disabled',
        isSyntheticSimulator: false,
        simulatorForbidden: true,
        reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
      });

      const devPolicy = resolveScannerRuntimePolicy({
        nodeEnvOverride: 'development',
        adapterModeOverride: 'simulator',
      });
      expect(devPolicy).toMatchObject({
        enabled: false,
        mode: 'disabled',
        isSyntheticSimulator: false,
        simulatorForbidden: true,
        reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
      });

      const testPolicy = resolveScannerRuntimePolicy({
        nodeEnvOverride: 'test',
        adapterModeOverride: 'simulator',
      });
      expect(testPolicy).toMatchObject({
        enabled: true,
        mode: 'simulator',
        isSyntheticSimulator: true,
        simulatorForbidden: false,
        reasonCode: 'SIMULATOR_ACTIVE',
      });
    });

    it('blocks direct simulator construction and factory creation outside NODE_ENV=test', async () => {
      expect(() => assertSimulatorAllowed({ nodeEnvOverride: 'production' })).toThrow(
        ScannerAdapterError
      );
      expect(() => assertSimulatorAllowed({ nodeEnvOverride: 'development' })).toThrow(
        ScannerAdapterError
      );
      expect(() => assertSimulatorAllowed({ env: {} })).toThrow(ScannerAdapterError);
      expect(() => assertSimulatorAllowed({ nodeEnvOverride: 'test' })).not.toThrow();

      expect(
        () => new SyntheticRicohSimulatorAdapter({ nodeEnvOverride: 'production' })
      ).toThrow(ScannerAdapterError);
      expect(
        () => new SyntheticRicohSimulatorAdapter({ nodeEnvOverride: 'development' })
      ).toThrow(ScannerAdapterError);
      expect(() => new SyntheticRicohSimulatorAdapter({ env: {} })).toThrow(
        ScannerAdapterError
      );

      const prodAdapter = createConfiguredScannerAdapter(undefined, {
        env: { NODE_ENV: 'production', SCANNER_ADAPTER_MODE: 'simulator' },
      });
      expect(prodAdapter).toBeInstanceOf(DisabledScannerAdapter);
      await expect(
        prodAdapter.capture({
          source: 'FLATBED',
          colorMode: 'GRAYSCALE',
          dpi: 300,
          paperSize: 'A4',
          pageCount: 1,
        })
      ).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', retryable: false });

      const devAdapter = createConfiguredScannerAdapter(undefined, {
        env: { NODE_ENV: 'development', SCANNER_ADAPTER_MODE: 'simulator' },
      });
      expect(devAdapter).toBeInstanceOf(DisabledScannerAdapter);

      expect(() =>
        createConfiguredScannerAdapter(
          {
            enabled: true,
            mode: 'simulator',
            requestedMode: 'simulator',
            isSyntheticSimulator: true,
            simulatorForbidden: false,
            reasonCode: 'SIMULATOR_ACTIVE',
            messageAr: 'spoofed',
          },
          { nodeEnvOverride: 'production' }
        )
      ).toThrow(ScannerAdapterError);
    });

    it('keeps unproven physical provider modes disabled with HARDWARE_UNVERIFIED', async () => {
      const modes = ['hardware_unverified', 'ricoh_lan', 'ricoh_twain_helper'];
      const envs = ['test', 'development', 'production'];
      for (const mode of modes) {
        for (const nodeEnv of envs) {
          const policy = resolveScannerRuntimePolicy({
            nodeEnvOverride: nodeEnv,
            adapterModeOverride: mode,
          });
          expect(policy).toMatchObject({
            enabled: false,
            mode: 'disabled',
            isSyntheticSimulator: false,
            simulatorForbidden: false,
            reasonCode: 'HARDWARE_UNVERIFIED',
          });
        }
        const adapter = createConfiguredScannerAdapter(undefined, {
          env: { NODE_ENV: 'test', SCANNER_ADAPTER_MODE: mode },
        });
        expect(adapter).toBeInstanceOf(DisabledScannerAdapter);
        const caps = await adapter.getCapabilities();
        expect(caps).toMatchObject({
          model: 'Ricoh Aficio SP 3500SF',
          transport: 'NONE',
          isSynthetic: false,
          online: false,
          driverAvailable: false,
          supportsDuplex: false,
          maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
        });
      }

      const defaultTestPolicy = resolveScannerRuntimePolicy({
        env: { NODE_ENV: 'test' },
      });
      expect(defaultTestPolicy).toMatchObject({
        enabled: false,
        mode: 'disabled',
        reasonCode: 'ADAPTER_DISABLED',
      });
    });
  });

  describe('Ricoh Aficio SP 3500SF capability matrix & validation', () => {
    const adapter = new SyntheticRicohSimulatorAdapter({
      nodeEnvOverride: 'test',
      batchLabel: 'UNIT-CAPS',
    });

    it('reports exact SP 3500SF simplex defaults and limits', async () => {
      const caps = await adapter.getCapabilities();
      expect(caps.model).toBe('Ricoh Aficio SP 3500SF');
      expect(caps.isSynthetic).toBe(true);
      expect(caps.supportsDuplex).toBe(false);
      expect(caps.maxAdfSheets).toBe(35);
      expect(caps.defaultSource).toBe('ADF');
      expect(caps.defaultPaperSize).toBe(SCANNER_DEFAULT_PAPER_SIZE);
      expect(caps.defaultPaperSize).toBe('A4');
      expect(caps.defaultDpi).toBe(SCANNER_DEFAULT_DPI);
      expect(caps.defaultDpi).toBe(300);
      expect(caps.defaultColorMode).toBe('GRAYSCALE');
    });

    it('rejects duplex, flatbed LEGAL, flatbed count != 1, ADF count > 35, and unsupported settings', async () => {
      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: true, pageCount: 2,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 0,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'LEGAL', pageCount: 1,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 0,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 36,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 1200, paperSize: 'A4', pageCount: 1,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'CMYK' as unknown as ScannerColorMode, dpi: 300, paperSize: 'A4', pageCount: 1,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A3' as unknown as ScannerPaperSize, pageCount: 1,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      await expect(
        adapter.capture({
          source: 'DRUM' as unknown as ScannerSource, colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1,
        })
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

      const adfMax = await adapter.capture({
        source: 'ADF', colorMode: 'MONOCHROME', dpi: 150, paperSize: 'LEGAL', pageCount: 35,
      });
      expect(adfMax.pages).toHaveLength(35);
      expect(adfMax.pages[0]?.pageNumber).toBe(1);
      expect(adfMax.pages[34]?.pageNumber).toBe(35);
    });
  });
  describe('Synthetic sheet renderer & streaming PDF assembler', () => {
    it('renders valid distinct PNG sheets with page metadata across color modes', () => {
      const p1Gray = renderSyntheticSheetPng({
        pageNumber: 1, totalPages: 2, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4', batchLabel: 'UNIT-PNG',
      });
      const p2Gray = renderSyntheticSheetPng({
        pageNumber: 2, totalPages: 2, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4', batchLabel: 'UNIT-PNG',
      });
      const p1Color = renderSyntheticSheetPng({
        pageNumber: 1, totalPages: 2, colorMode: 'COLOR', source: 'FLATBED', dpi: 300, paperSize: 'A4',
      });

      expect(detectDocumentMimeFromBytes(p1Gray)).toBe('image/png');
      expect(detectDocumentMimeFromBytes(p2Gray)).toBe('image/png');
      expect(detectDocumentMimeFromBytes(p1Color)).toBe('image/png');
      expect(p1Gray.toString('latin1')).toContain('DIWAN_SYNTH_PAGE=1/2');
      expect(p2Gray.toString('latin1')).toContain('DIWAN_SYNTH_PAGE=2/2');
      expect(sha256Hex(p1Gray)).not.toBe(sha256Hex(p2Gray));
      expect(sha256Hex(p1Gray)).not.toBe(sha256Hex(p1Color));

      expect(() =>
        renderSyntheticSheetPng({
          pageNumber: 0, totalPages: 1, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4',
        })
      ).toThrow();
      expect(() =>
        renderSyntheticSheetPng({
          pageNumber: 1, totalPages: 1, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4', widthPx: 16,
        })
      ).toThrow();
    });

    it('assembles a 1-page flatbed PDF and a 20-page rotated ADF PDF with zero active features', async () => {
      const adapter = new SyntheticRicohSimulatorAdapter({
        nodeEnvOverride: 'test',
        batchLabel: 'UNIT-PDF',
      });

      const fbCapture = await adapter.capture({
        source: 'FLATBED', colorMode: 'COLOR', dpi: 300, paperSize: 'A4', pageCount: 1,
      });
      const fbOut = path.join(tmpDir, 'flatbed-1.pdf');
      const fbResult = await assembleScannedPagesToPdfFile({
        pages: fbCapture.pages.map((p) => ({
          bytes: p.bytes, mimeType: p.mimeType, rotation: 0, pageNumber: p.pageNumber,
        })),
        outputPath: fbOut,
        title: '/JavaScript (should-be-sanitized)',
      });
      const fbBytes = fs.readFileSync(fbOut);
      expect(fbResult.sha256).toBe(sha256Hex(fbBytes));
      expect(fbResult.sizeBytes).toBe(fbBytes.byteLength);
      const fbInspected = inspectFileContent(fbBytes, {
        originalFilename: 'flatbed-1.pdf',
        declaredMime: 'application/pdf',
      });
      expect(fbInspected.detectedMime).toBe('application/pdf');
      expect(hasActivePdfFeatures(fbBytes)).toBe(false);
      expect(inspectAssembledPdfStructure(fbBytes)).toMatchObject({
        pageCount: 1, pageMarkers: [1], rotations: [0],
      });

      const adfCapture = await adapter.capture({
        source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 20,
      });
      const rotCycle: ScannerRotation[] = [0, 90, 180, 270];
      const expectedRotations = adfCapture.pages.map((_, idx) => rotCycle[idx % 4]!);
      const expectedMarkers = Array.from({ length: 20 }, (_, i) => i + 1);
      const adfOut = path.join(tmpDir, 'adf-20.pdf');
      const adfResult = await assembleScannedPagesToPdfFile({
        pages: adfCapture.pages.map((p, idx) => ({
          bytes: p.bytes, mimeType: p.mimeType, rotation: expectedRotations[idx]!, pageNumber: p.pageNumber,
        })),
        outputPath: adfOut,
        title: 'ADF 20 Pages Synthetic',
      });
      const adfBytes = fs.readFileSync(adfOut);
      expect(adfResult.sha256).toBe(sha256Hex(adfBytes));
      expect(
        inspectFileContent(adfBytes, {
          originalFilename: 'adf-20.pdf',
          declaredMime: 'application/pdf',
        }).detectedMime
      ).toBe('application/pdf');
      expect(hasActivePdfFeatures(adfBytes)).toBe(false);
      const adfStructure = inspectAssembledPdfStructure(adfBytes);
      expect(adfStructure.pageCount).toBe(20);
      expect(adfStructure.pageMarkers).toEqual(expectedMarkers);
      expect(adfStructure.rotations).toEqual(expectedRotations);
      expect(adfStructure.imageStreamSha256s).toHaveLength(20);
      expect(new Set(adfStructure.imageStreamSha256s).size).toBe(20);
    });

    it('preserves reorder, delete, and rescan byte identity in assembled PDF', async () => {
      const makeSheet = (pageNumber: number, batchLabel: string) =>
        renderSyntheticSheetPng({
          pageNumber, totalPages: 5, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4', batchLabel,
        });

      const beforeOut = path.join(tmpDir, 'order-before.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [1, 2, 3, 4, 5].map((n) => ({
          bytes: makeSheet(n, 'INITIAL'), mimeType: 'image/png', rotation: 0, pageNumber: n,
        })),
        outputPath: beforeOut,
      });
      const beforeStruct = inspectAssembledPdfStructure(fs.readFileSync(beforeOut));

      const afterOut = path.join(tmpDir, 'order-after.pdf');
      await assembleScannedPagesToPdfFile({
        pages: [
          { bytes: makeSheet(3, 'INITIAL'), mimeType: 'image/png', rotation: 90, pageNumber: 3 },
          { bytes: makeSheet(1, 'INITIAL'), mimeType: 'image/png', rotation: 0, pageNumber: 1 },
          { bytes: makeSheet(5, 'INITIAL'), mimeType: 'image/png', rotation: 270, pageNumber: 5 },
          { bytes: makeSheet(2, 'RESCAN-V2'), mimeType: 'image/png', rotation: 180, pageNumber: 2 },
        ],
        outputPath: afterOut,
      });
      const afterStruct = inspectAssembledPdfStructure(fs.readFileSync(afterOut));

      expect(afterStruct.pageCount).toBe(4);
      expect(afterStruct.pageMarkers).toEqual([3, 1, 5, 2]);
      expect(afterStruct.rotations).toEqual([90, 0, 270, 180]);
      expect(afterStruct.imageStreamSha256s[0]).toBe(beforeStruct.imageStreamSha256s[2]);
      expect(afterStruct.imageStreamSha256s[1]).toBe(beforeStruct.imageStreamSha256s[0]);
      expect(afterStruct.imageStreamSha256s[2]).toBe(beforeStruct.imageStreamSha256s[4]);
      expect(afterStruct.imageStreamSha256s[3]).not.toBe(beforeStruct.imageStreamSha256s[1]);
    });

    it('embeds valid JPEG streams cleanly with /DCTDecode and zero active PDF features', async () => {
      const jpeg1 = buildSyntheticJpeg('DIWAN-JPEG-01');
      const jpeg2 = buildSyntheticJpeg(0x3344);
      expect(detectDocumentMimeFromBytes(jpeg1)).toBe('image/jpeg');
      expect(detectDocumentMimeFromBytes(jpeg2)).toBe('image/jpeg');

      const outPath = path.join(tmpDir, 'jpeg-scan.pdf');
      const res = await assembleScannedPagesToPdfFile({
        pages: [
          { bytes: jpeg1, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 },
          { bytes: jpeg2, mimeType: 'image/jpeg', rotation: 90, pageNumber: 2 },
        ],
        outputPath: outPath,
        title: 'JPEG Scan Batch',
      });
      const pdfBuf = fs.readFileSync(outPath);
      expect(res.sha256).toBe(sha256Hex(pdfBuf));
      expect(pdfBuf.toString('latin1')).toContain('/DCTDecode');
      expect(hasActivePdfFeatures(pdfBuf)).toBe(false);
      expect(
        inspectFileContent(pdfBuf, {
          originalFilename: 'jpeg-scan.pdf',
          declaredMime: 'application/pdf',
        }).detectedMime
      ).toBe('application/pdf');
      expect(inspectAssembledPdfStructure(pdfBuf)).toMatchObject({
        pageCount: 2, pageMarkers: [1, 2], rotations: [0, 90],
      });
    });

    it('enforces incremental maxBytes cap and rejects corrupt/invalid inputs with zero leftover temp files', async () => {
      const p1 = renderSyntheticSheetPng({
        pageNumber: 1, totalPages: 2, colorMode: 'COLOR', source: 'ADF', dpi: 300, paperSize: 'A4',
      });
      const p2 = renderSyntheticSheetPng({
        pageNumber: 2, totalPages: 2, colorMode: 'COLOR', source: 'ADF', dpi: 300, paperSize: 'A4',
      });

      const assertNoOutputOrTemp = (outputPath: string) => {
        expect(fs.existsSync(outputPath)).toBe(false);
        const dir = path.dirname(outputPath);
        const base = path.basename(outputPath);
        const leftovers = fs
          .readdirSync(dir)
          .filter((name) => name === base || name.startsWith(`${base}.tmp`));
        expect(leftovers).toEqual([]);
      };

      const cappedOut = path.join(tmpDir, 'capped.pdf');
      await expect(
        assembleScannedPagesToPdfFile({
          pages: [
            { bytes: p1, mimeType: 'image/png', rotation: 0, pageNumber: 1 },
            { bytes: p2, mimeType: 'image/png', rotation: 0, pageNumber: 2 },
          ],
          outputPath: cappedOut,
          maxBytes: 1024,
        })
      ).rejects.toMatchObject({ name: 'DocumentValidationError', reasonCode: 'PAYLOAD_TOO_LARGE' });
      assertNoOutputOrTemp(cappedOut);

      const corruptOut = path.join(tmpDir, 'corrupt.pdf');
      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: Buffer.from('CORRUPT_NOT_AN_IMAGE', 'ascii'), mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
          outputPath: corruptOut,
        })
      ).rejects.toBeInstanceOf(DocumentValidationError);
      assertNoOutputOrTemp(corruptOut);

      const mismatchOut = path.join(tmpDir, 'mismatch.pdf');
      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: p1, mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 }],
          outputPath: mismatchOut,
        })
      ).rejects.toBeInstanceOf(DocumentValidationError);
      assertNoOutputOrTemp(mismatchOut);

      const emptyOut = path.join(tmpDir, 'empty.pdf');
      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: Buffer.alloc(0), mimeType: 'image/png', rotation: 0, pageNumber: 1 }],
          outputPath: emptyOut,
        })
      ).rejects.toBeInstanceOf(DocumentValidationError);
      assertNoOutputOrTemp(emptyOut);

      const badRotOut = path.join(tmpDir, 'bad-rot.pdf');
      await expect(
        assembleScannedPagesToPdfFile({
          pages: [{ bytes: p1, mimeType: 'image/png', rotation: 45 as unknown as ScannerRotation, pageNumber: 1 }],
          outputPath: badRotOut,
        })
      ).rejects.toBeInstanceOf(DocumentValidationError);
      assertNoOutputOrTemp(badRotOut);

      // P2-2 regression: reject JPEG SOF0 declaring zero or oversized (> 16384) dimensions
      const buildJpegWithDims = (width: number, height: number): Buffer => {
        const buf = Buffer.from(buildSyntheticJpeg(0x1122));
        buf.writeUInt16BE(height, 7);
        buf.writeUInt16BE(width, 9);
        return buf;
      };
      for (const [label, width, height] of [
        ['w0', 0, 100],
        ['h0', 100, 0],
        ['w16385', 16385, 100],
        ['h16385', 100, 16385],
      ] as const) {
        const badJpegOut = path.join(tmpDir, `bad-jpeg-${label}.pdf`);
        await expect(
          assembleScannedPagesToPdfFile({
            pages: [{ bytes: buildJpegWithDims(width, height), mimeType: 'image/jpeg', rotation: 0, pageNumber: 1 }],
            outputPath: badJpegOut,
          })
        ).rejects.toBeInstanceOf(DocumentValidationError);
        assertNoOutputOrTemp(badJpegOut);
      }
    });
  });

  describe('Deterministic simulator fault matrix', () => {
    const adapter = new SyntheticRicohSimulatorAdapter({
      nodeEnvOverride: 'test',
      batchLabel: 'FAULT-MATRIX',
    });

    it('emits every deterministic fault code accurately including AbortSignal cancellation', async () => {
      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2, simulatedFault: 'DEVICE_OFFLINE',
        })
      ).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', retryable: true });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2, simulatedFault: 'MISSING_DRIVER',
        })
      ).rejects.toMatchObject({ code: 'MISSING_DRIVER', retryable: false });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2, simulatedFault: 'UNPAIRED_DEVICE',
        })
      ).rejects.toMatchObject({ code: 'UNPAIRED_DEVICE', retryable: false });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 4, simulatedFault: 'PAPER_JAM',
        })
      ).rejects.toMatchObject({ code: 'PAPER_JAM', retryable: true, capturedBeforeError: 2 });

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 4, simulatedFault: 'DISCONNECT_DURING_TRANSFER',
        })
      ).rejects.toMatchObject({ code: 'DISCONNECT_DURING_TRANSFER', retryable: true, capturedBeforeError: 2 });

      const dropResult = await adapter.capture({
        source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 4, simulatedFault: 'MISSING_PAGE_DROP',
      });
      expect(dropResult.pages.map((p) => p.pageNumber)).toEqual([1, 2, 4]);
      expect(dropResult.warnings).toHaveLength(1);
      expect(dropResult.warnings[0]).toMatchObject({
        code: 'MISSING_PAGE_DROP',
        missingPageNumbers: [3],
      });

      const oversized = await adapter.capture({
        source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1, simulatedFault: 'OVERSIZED_PAGE',
      });
      expect(oversized.pages).toHaveLength(1);
      expect(oversized.pages[0]!.bytes.byteLength).toBeGreaterThan(MAX_DOCUMENT_BYTES);
      expect(detectDocumentMimeFromBytes(oversized.pages[0]!.bytes)).toBe('image/png');
      expect(padValidPngToSize(oversized.pages[0]!.bytes, 1024).byteLength).toBe(oversized.pages[0]!.bytes.byteLength);

      const corrupt = await adapter.capture({
        source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1, simulatedFault: 'CORRUPT_PAGE_BYTES',
      });
      expect(corrupt.pages).toHaveLength(1);
      expect(detectDocumentMimeFromBytes(corrupt.pages[0]!.bytes)).toBeNull();

      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2, simulatedFault: 'CANCELLED',
        })
      ).rejects.toMatchObject({ code: 'CANCELLED', capturedBeforeError: 0 });

      const abortController = new AbortController();
      abortController.abort();
      await expect(
        adapter.capture({
          source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 3, signal: abortController.signal,
        })
      ).rejects.toMatchObject({ code: 'CANCELLED', capturedBeforeError: 0 });
    });
  });

  describe('Ephemeral pairing grant contract & bridge policy', () => {
    const testSecret = 'synthetic-scanner-grant-secret-0123456789abcdef';
    const baseNow = 1_760_000_000_000;
    const baseGrantInput = {
      pairingId: '11111111-1111-4111-8111-111111111111',
      jobId: '22222222-2222-4222-8222-222222222222',
      actorId: 'actor-owner-1',
      sessionId: 'session-owner-1',
      matterId: '33333333-3333-4333-8333-333333333333',
      proceedingId: '44444444-4444-4444-8444-444444444444',
      origin: 'https://diwan.local.test',
      ttlMs: 60_000,
      secret: testSecret,
      nowMs: baseNow,
    };

    it('enforces loopback-only bridge policy without cookies or wildcard CORS', () => {
      expect(SCANNER_HELPER_BRIDGE_POLICY).toMatchObject({
        allowedBindHost: '127.0.0.1',
        allowOpenLanListener: false,
        allowWildcardCors: false,
        allowDiwanSessionCookie: false,
        requireSameOriginHttpsBridge: true,
      });
    });

    it('mints and verifies tightly bound grants and fails closed on every mismatch or tamper', () => {
      const minted = mintEphemeralScanGrant(baseGrantInput);
      expect(minted.token.startsWith('v1.')).toBe(true);
      expect(minted.token).not.toContain('better-auth');

      const valid = verifyEphemeralScanGrant(minted.token, {
        pairingId: baseGrantInput.pairingId,
        jobId: baseGrantInput.jobId,
        actorId: baseGrantInput.actorId,
        sessionId: baseGrantInput.sessionId,
        matterId: baseGrantInput.matterId,
        proceedingId: baseGrantInput.proceedingId,
        origin: baseGrantInput.origin,
        secret: testSecret,
        nowMs: baseNow + 30_000,
      });
      expect(valid.valid).toBe(true);
      if (valid.valid) {
        expect(valid.payload.grantId).toBe(minted.grantId);
        expect(valid.payload.origin).toBe(baseGrantInput.origin);
      }

      const nullProcMinted = mintEphemeralScanGrant({ ...baseGrantInput, proceedingId: null });
      expect(verifyEphemeralScanGrant(nullProcMinted.token, { ...baseGrantInput, proceedingId: null, nowMs: baseNow + 1000 }).valid).toBe(true);
      expect(verifyEphemeralScanGrant(nullProcMinted.token, { ...baseGrantInput, proceedingId: '44444444-4444-4444-8444-444444444444', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'PROCEEDING_MISMATCH' });

      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, actorId: 'other-actor', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'ACTOR_MISMATCH' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, sessionId: 'other-session', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'SESSION_MISMATCH' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, matterId: '99999999-9999-4999-8999-999999999999', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'MATTER_MISMATCH' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, proceedingId: null, nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'PROCEEDING_MISMATCH' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, jobId: '88888888-8888-4888-8888-888888888888', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'JOB_MISMATCH' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, pairingId: '77777777-7777-4777-8777-777777777777', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'PAIRING_MISMATCH' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, origin: 'https://evil.example', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'ORIGIN_MISMATCH' });

      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, nowMs: baseNow + 60_000 })).toEqual({ valid: false, reason: 'EXPIRED' });
      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, nowMs: baseNow - 1 })).toEqual({ valid: false, reason: 'NOT_YET_VALID' });

      const [ver, payloadB64, sigB64] = minted.token.split('.');
      // Flip last char (catches non-canonical base64url trailing-bit malleability)
      const tamperedSigLast = sigB64!.slice(0, -1) + (sigB64!.endsWith('A') ? 'B' : 'A');
      expect(verifyEphemeralScanGrant(`${ver}.${payloadB64}.${tamperedSigLast}`, { ...baseGrantInput, nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'INVALID_SIGNATURE' });
      // Flip a middle signature char (catches decoded byte tampering)
      const midIdx = Math.floor(sigB64!.length / 2);
      const midChar = sigB64![midIdx]!;
      const tamperedSigMid = sigB64!.slice(0, midIdx) + (midChar === 'A' ? 'B' : 'A') + sigB64!.slice(midIdx + 1);
      expect(verifyEphemeralScanGrant(`${ver}.${payloadB64}.${tamperedSigMid}`, { ...baseGrantInput, nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'INVALID_SIGNATURE' });

      const forgedPayload = Buffer.from(JSON.stringify({ ...baseGrantInput, actorId: 'attacker' }), 'utf8').toString('base64url');
      expect(verifyEphemeralScanGrant(`${ver}.${forgedPayload}.${sigB64}`, { ...baseGrantInput, nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'INVALID_SIGNATURE' });

      expect(verifyEphemeralScanGrant('not-a-valid-token', { ...baseGrantInput, nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'MALFORMED_TOKEN' });

      expect(verifyEphemeralScanGrant(minted.token, { ...baseGrantInput, secret: 'too-short', nowMs: baseNow + 1000 })).toEqual({ valid: false, reason: 'GRANT_SECRET_UNAVAILABLE' });
      expect(() => mintEphemeralScanGrant({ ...baseGrantInput, secret: 'too-short' })).toThrow();
      expect(() => mintEphemeralScanGrant({ ...baseGrantInput, ttlMs: MAX_EPHEMERAL_GRANT_TTL_MS + 1 })).toThrow();
      expect(() => mintEphemeralScanGrant({ ...baseGrantInput, origin: 'https://diwan.local.test/with-path' })).toThrow();
    });

    it('hashes and verifies pairing codes with random salts and constant-time comparison', () => {
      const h1 = generatePairingSecretHash('RICOH-123456');
      const h2 = generatePairingSecretHash('RICOH-123456');
      expect(h1.saltHex).not.toBe(h2.saltHex);
      expect(verifyPairingCode('RICOH-123456', h1.saltHex, h1.hashHex)).toBe(true);
      expect(verifyPairingCode('  RICOH-123456  ', h1.saltHex, h1.hashHex)).toBe(true);
      expect(verifyPairingCode('RICOH-654321', h1.saltHex, h1.hashHex)).toBe(false);
      expect(verifyPairingCode('short', h1.saltHex, h1.hashHex)).toBe(false);
      expect(verifyPairingCode('RICOH-123456', 'zz-invalid', h1.hashHex)).toBe(false);
      expect(() => generatePairingSecretHash('12345')).toThrow();
    });
  });

  describe('Phase E: ricoh_twain_helper release guard & WindowsTwainRicohAdapter', () => {
    function createTwainFixtures() {
      const fixtureDir = fs.mkdtempSync(path.join(tmpDir, 'twain-fix-'));
      const validExe = path.join(fixtureDir, 'DiwanTwainWorker.exe');
      const nonExe = path.join(fixtureDir, 'worker.bin');
      const dirExe = path.join(fixtureDir, 'folder-worker.exe');
      const symlinkExe = path.join(fixtureDir, 'link-worker.exe');
      fs.writeFileSync(validExe, Buffer.from('MZ-STUB', 'ascii'));
      fs.writeFileSync(nonExe, Buffer.from('NOT-EXE', 'ascii'));
      fs.mkdirSync(dirExe);

      let symlinkCreated = false;
      try {
        fs.symlinkSync(validExe, symlinkExe, 'file');
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      return { fixtureDir, validExe, nonExe, dirExe, symlinkExe, symlinkCreated };
    }

    interface MockWorkerControl {
      readonly pid: number;
      killed: boolean;
      emitStdout(text: string): void;
      emitClose(code: number | null, signal?: NodeJS.Signals | null): void;
    }

    function createMockSpawner(
      handler: (
        cmd: string,
        args: string[],
        options: SpawnOptions,
        ctrl: MockWorkerControl
      ) => void
    ): {
      spawner: TwainWorkerSpawner;
      calls: Array<{ cmd: string; args: string[]; options: SpawnOptions; ctrl: MockWorkerControl }>;
    } {
      const calls: Array<{
        cmd: string;
        args: string[];
        options: SpawnOptions;
        ctrl: MockWorkerControl;
      }> = [];
      let nextPid = 42400;

      const spawner: TwainWorkerSpawner = (cmd, args, options) => {
        const pid = ++nextPid;
        const emitter = new EventEmitter();
        const stdout = new EventEmitter();
        const stderr = new EventEmitter();
        let closed = false;

        const ctrl: MockWorkerControl = {
          pid,
          killed: false,
          emitStdout(text: string) {
            stdout.emit('data', Buffer.from(text, 'utf8'));
          },
          emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
            if (closed) return;
            closed = true;
            emitter.emit('close', code, signal);
          },
        };

        const handle: TwainWorkerProcessHandle = {
          pid,
          stdout,
          stderr,
          once: emitter.once.bind(emitter),
          kill() {
            ctrl.killed = true;
            queueMicrotask(() => ctrl.emitClose(null, 'SIGKILL'));
            return true;
          },
        };

        calls.push({ cmd, args: [...args], options, ctrl });
        handler(cmd, args, options, ctrl);
        return handle;
      };

      return { spawner, calls };
    }

    function argValue(args: string[], flag: string): string | undefined {
      const idx = args.indexOf(flag);
      return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
    }

    it('enables ricoh_twain_helper ONLY when all 4 gates hold and keeps simulator forbidden even with SCANNER_HARDWARE_VERIFIED=true', () => {
      const fx = createTwainFixtures();

      const active = resolveScannerRuntimePolicy({
        adapterModeOverride: 'ricoh_twain_helper',
        platformOverride: 'win32',
        workerPathOverride: fx.validExe,
        env: { NODE_ENV: 'production', SCANNER_HARDWARE_VERIFIED: 'true' },
      });
      expect(active).toMatchObject({
        enabled: true,
        mode: 'ricoh_twain_helper',
        requestedMode: 'ricoh_twain_helper',
        isSyntheticSimulator: false,
        simulatorForbidden: false,
        reasonCode: 'RICOH_TWAIN_HELPER_ACTIVE',
      });

      const created = createConfiguredScannerAdapter(undefined, {
        adapterModeOverride: 'ricoh_twain_helper',
        platformOverride: 'win32',
        workerPathOverride: fx.validExe,
        env: { NODE_ENV: 'production', SCANNER_HARDWARE_VERIFIED: 'true' },
      });
      expect(created).toBeInstanceOf(WindowsTwainRicohAdapter);

      // Fail closed when any single gate is missing or invalid
      const failCases: Array<{
        platformOverride: NodeJS.Platform;
        workerPathOverride?: string;
        verified?: string;
      }> = [
        { platformOverride: 'linux', workerPathOverride: fx.validExe, verified: 'true' },
        { platformOverride: 'win32', workerPathOverride: fx.validExe, verified: undefined },
        { platformOverride: 'win32', workerPathOverride: fx.validExe, verified: 'false' },
        { platformOverride: 'win32', workerPathOverride: path.join(fx.fixtureDir, 'missing.exe'), verified: 'true' },
        { platformOverride: 'win32', workerPathOverride: fx.dirExe, verified: 'true' },
        { platformOverride: 'win32', workerPathOverride: fx.nonExe, verified: 'true' },
        ...(fx.symlinkCreated
          ? [{ platformOverride: 'win32' as const, workerPathOverride: fx.symlinkExe, verified: 'true' }]
          : []),
      ];

      for (const tc of failCases) {
        const res = resolveScannerRuntimePolicy({
          adapterModeOverride: 'ricoh_twain_helper',
          platformOverride: tc.platformOverride,
          workerPathOverride: tc.workerPathOverride,
          env: {
            NODE_ENV: 'production',
            ...(tc.verified !== undefined ? { SCANNER_HARDWARE_VERIFIED: tc.verified } : {}),
          },
        });
        expect(res).toMatchObject({
          enabled: false,
          mode: 'disabled',
          requestedMode: 'ricoh_twain_helper',
          isSyntheticSimulator: false,
          simulatorForbidden: false,
          reasonCode: 'HARDWARE_UNVERIFIED',
        });
      }

      // Simulator remains strictly forbidden outside NODE_ENV=test even when SCANNER_HARDWARE_VERIFIED=true
      for (const envMap of [
        { NODE_ENV: 'production', SCANNER_ADAPTER_MODE: 'simulator', SCANNER_HARDWARE_VERIFIED: 'true' },
        { NODE_ENV: 'development', SCANNER_ADAPTER_MODE: 'simulator', SCANNER_HARDWARE_VERIFIED: 'true' },
        { SCANNER_ADAPTER_MODE: 'simulator', SCANNER_HARDWARE_VERIFIED: 'true' },
        { NODE_ENV: 'staging', SCANNER_ADAPTER_MODE: 'simulator', SCANNER_HARDWARE_VERIFIED: 'true' },
      ]) {
        expect(resolveScannerRuntimePolicy({ env: envMap })).toMatchObject({
          enabled: false,
          mode: 'disabled',
          isSyntheticSimulator: false,
          simulatorForbidden: true,
          reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
        });
      }
    });

    it('rejects invalid worker paths/platforms in constructor and sanitizes child env', async () => {
      const fx = createTwainFixtures();

      expect(
        () => new WindowsTwainRicohAdapter({ workerPath: fx.validExe, platform: 'linux' })
      ).toThrow(ScannerAdapterError);
      expect(
        () => new WindowsTwainRicohAdapter({ workerPath: path.join(fx.fixtureDir, 'absent.exe'), platform: 'win32' })
      ).toThrow(ScannerAdapterError);
      expect(
        () => new WindowsTwainRicohAdapter({ workerPath: fx.nonExe, platform: 'win32' })
      ).toThrow(ScannerAdapterError);
      expect(
        () => new WindowsTwainRicohAdapter({ workerPath: fx.dirExe, platform: 'win32' })
      ).toThrow(ScannerAdapterError);
      if (fx.symlinkCreated) {
        expect(
          () => new WindowsTwainRicohAdapter({ workerPath: fx.symlinkExe, platform: 'win32' })
        ).toThrow(ScannerAdapterError);
      }

      const { spawner, calls } = createMockSpawner((_cmd, _args, _opts, ctrl) => {
        queueMicrotask(() => {
          ctrl.emitStdout(JSON.stringify({ ok: true, driverAvailable: true, online: true }) + '\n');
          ctrl.emitClose(0);
        });
      });

      const adapter = new WindowsTwainRicohAdapter({
        workerPath: fx.validExe,
        platform: 'win32',
        tempBaseDir: tmpDir,
        env: {
          SystemRoot: 'C:\\Windows',
          TEMP: tmpDir,
          PATH: 'C:\\Windows\\System32',
          BETTER_AUTH_SECRET: 'must-not-leak-auth',
          DATABASE_URL: 'postgresql://secret:pass@127.0.0.1:5432/db',
          PARTY_IDENTITY_ENCRYPTION_KEY: 'must-not-leak-key',
        },
        spawner,
      });

      const caps = await adapter.getCapabilities();
      expect(caps).toMatchObject({
        deviceId: 'ricoh-sp3500sf-twain32',
        transport: 'TWAIN_32_VERIFIED',
        isSynthetic: false,
        online: true,
        driverAvailable: true,
        supportsDuplex: false,
        maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.options.shell).toBe(false);
      expect(calls[0]!.options.windowsHide).toBe(true);
      expect(calls[0]!.options.env?.SystemRoot).toBe('C:\\Windows');
      expect(calls[0]!.options.env?.TEMP).toBe(tmpDir);
      expect(calls[0]!.options.env?.BETTER_AUTH_SECRET).toBeUndefined();
      expect(calls[0]!.options.env?.DATABASE_URL).toBeUndefined();
      expect(calls[0]!.options.env?.PARTY_IDENTITY_ENCRYPTION_KEY).toBeUndefined();
    });

    it('maps probe responses for offline, missing driver, DEVICE_BUSY, and malformed stdout without throwing', async () => {
      const fx = createTwainFixtures();
      const responses: Array<{ stdout: string; code: number; expectedOnline: boolean; expectedDriver: boolean }> = [
        { stdout: JSON.stringify({ ok: false, driverAvailable: true, online: false }), code: 4, expectedOnline: false, expectedDriver: true },
        { stdout: JSON.stringify({ ok: false, driverAvailable: false, online: false, errorCode: 'MISSING_DRIVER' }), code: 3, expectedOnline: false, expectedDriver: false },
        { stdout: JSON.stringify({ ok: false, driverAvailable: true, online: false, errorCode: 'DEVICE_BUSY' }), code: 7, expectedOnline: false, expectedDriver: true },
        { stdout: 'not-valid-json{', code: 1, expectedOnline: false, expectedDriver: false },
      ];

      for (const tc of responses) {
        const { spawner } = createMockSpawner((_cmd, _args, _opts, ctrl) => {
          queueMicrotask(() => {
            ctrl.emitStdout(tc.stdout + '\n');
            ctrl.emitClose(tc.code);
          });
        });
        const adapter = new WindowsTwainRicohAdapter({
          workerPath: fx.validExe,
          platform: 'win32',
          tempBaseDir: tmpDir,
          spawner,
        });
        const caps = await adapter.getCapabilities();
        expect(caps.transport).toBe('TWAIN_32_VERIFIED');
        expect(caps.isSynthetic).toBe(false);
        expect(caps.online).toBe(tc.expectedOnline);
        expect(caps.driverAvailable).toBe(tc.expectedDriver);
      }
    });

    it('captures validated gray/bw PNG and color JPEG pages, enforces capability bounds, and blocks simulatedFault', async () => {
      const fx = createTwainFixtures();
      const observedDirs: string[] = [];

      const { spawner, calls } = createMockSpawner((_cmd, args, _opts, ctrl) => {
        const outDir = argValue(args, '--out-dir')!;
        const colorArg = argValue(args, '--color')!;
        observedDirs.push(outDir);

        queueMicrotask(() => {
          const isColor = colorArg === 'color';
          const ext = isColor ? 'jpg' : 'png';
          const mimeType = isColor ? 'image/jpeg' : 'image/png';
          const bytes = isColor
            ? buildSyntheticJpeg('TWAIN-COLOR-1')
            : renderSyntheticSheetPng({
                pageNumber: 1,
                totalPages: 1,
                colorMode: colorArg === 'bw' ? 'MONOCHROME' : 'GRAYSCALE',
                source: argValue(args, '--source') === 'adf' ? 'ADF' : 'FLATBED',
                dpi: Number(argValue(args, '--dpi') ?? 300),
                paperSize: 'A4',
              });
          const filePath = path.join(outDir, `page-001.${ext}`);
          fs.writeFileSync(filePath, bytes);
          ctrl.emitStdout(
            JSON.stringify({
              ok: true,
              mode: 'capture',
              capturedPages: 1,
              pages: [
                {
                  pageIndex: 1,
                  path: filePath,
                  mimeType,
                  width: isColor ? 1 : 248,
                  height: isColor ? 1 : 350,
                  dpiX: Number(argValue(args, '--dpi') ?? 300),
                  dpiY: Number(argValue(args, '--dpi') ?? 300),
                  bytes: bytes.byteLength,
                  sha256: sha256Hex(bytes),
                },
              ],
            }) + '\n'
          );
          ctrl.emitClose(0);
        });
      });

      const adapter = new WindowsTwainRicohAdapter({
        workerPath: fx.validExe,
        platform: 'win32',
        tempBaseDir: tmpDir,
        spawner,
      });

      const invalidRequests = [
        { source: 'ADF' as const, colorMode: 'GRAYSCALE' as const, dpi: 300, paperSize: 'A4' as const, duplex: true, pageCount: 2 },
        { source: 'ADF' as const, colorMode: 'GRAYSCALE' as const, dpi: 300, paperSize: 'LEGAL' as const, pageCount: 1 },
        { source: 'FLATBED' as const, colorMode: 'GRAYSCALE' as const, dpi: 600, paperSize: 'A4' as const, pageCount: 1 },
        { source: 'FLATBED' as const, colorMode: 'GRAYSCALE' as const, dpi: 300, paperSize: 'A4' as const, pageCount: 2 },
        { source: 'ADF' as const, colorMode: 'GRAYSCALE' as const, dpi: 300, paperSize: 'A4' as const, pageCount: 36 },
        { source: 'FLATBED' as const, colorMode: 'GRAYSCALE' as const, dpi: 300, paperSize: 'A4' as const, pageCount: 1, simulatedFault: 'PAPER_JAM' as const },
      ];
      for (const req of invalidRequests) {
        await expect(adapter.capture(req)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      }
      expect(calls).toHaveLength(0);

      for (const [colorMode, expectedMime, expectedArg] of [
        ['GRAYSCALE', 'image/png', 'gray'],
        ['MONOCHROME', 'image/png', 'bw'],
        ['COLOR', 'image/jpeg', 'color'],
      ] as const) {
        const res = await adapter.capture({
          source: 'FLATBED',
          colorMode,
          dpi: 300,
          paperSize: 'A4',
          pageCount: 1,
        });
        expect(res.pages).toHaveLength(1);
        expect(res.pages[0]!.mimeType).toBe(expectedMime);
        expect(res.pages[0]!.sha256).toBe(sha256Hex(res.pages[0]!.bytes));
        expect(argValue(calls[calls.length - 1]!.args, '--color')).toBe(expectedArg);
      }
      expect(observedDirs).toHaveLength(3);
      for (const dir of observedDirs) {
        expect(fs.existsSync(dir)).toBe(false);
      }
    });

    it('rejects path traversal, MIME mismatch, SHA-256 mismatch, and oversized pages and deletes tempDir', async () => {
      const fx = createTwainFixtures();
      const pngBytes = renderSyntheticSheetPng({
        pageNumber: 1, totalPages: 1, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4',
      });
      const pngSha = sha256Hex(pngBytes);

      const cases: Array<{
        name: string;
        expectedCode: 'CORRUPT_PAGE_BYTES' | 'OVERSIZED_PAGE';
        setup: (outDir: string) => Record<string, unknown>;
      }> = [
        {
          name: 'traversal',
          expectedCode: 'CORRUPT_PAGE_BYTES',
          setup: (outDir) => ({
            pageIndex: 1,
            path: path.join(outDir, '..', 'escape.png'),
            mimeType: 'image/png',
            width: 248,
            height: 350,
            bytes: pngBytes.byteLength,
            sha256: pngSha,
          }),
        },
        {
          name: 'mime-mismatch',
          expectedCode: 'CORRUPT_PAGE_BYTES',
          setup: (outDir) => {
            const p = path.join(outDir, 'page-1.png');
            fs.writeFileSync(p, pngBytes);
            return { pageIndex: 1, path: p, mimeType: 'image/jpeg', width: 248, height: 350, bytes: pngBytes.byteLength, sha256: pngSha };
          },
        },
        {
          name: 'sha-mismatch',
          expectedCode: 'CORRUPT_PAGE_BYTES',
          setup: (outDir) => {
            const p = path.join(outDir, 'page-1.png');
            fs.writeFileSync(p, pngBytes);
            return { pageIndex: 1, path: p, mimeType: 'image/png', width: 248, height: 350, bytes: pngBytes.byteLength, sha256: '0'.repeat(64) };
          },
        },
        {
          name: 'oversized',
          expectedCode: 'OVERSIZED_PAGE',
          setup: (outDir) => {
            const p = path.join(outDir, 'page-1.png');
            fs.writeFileSync(p, pngBytes);
            fs.truncateSync(p, MAX_DOCUMENT_BYTES + 1);
            return { pageIndex: 1, path: p, mimeType: 'image/png', width: 248, height: 350, bytes: MAX_DOCUMENT_BYTES + 1, sha256: pngSha };
          },
        },
      ];

      for (const tc of cases) {
        let observedOutDir = '';
        const { spawner } = createMockSpawner((_cmd, args, _opts, ctrl) => {
          observedOutDir = argValue(args, '--out-dir')!;
          queueMicrotask(() => {
            const pagePayload = tc.setup(observedOutDir);
            ctrl.emitStdout(
              JSON.stringify({ ok: true, mode: 'capture', capturedPages: 1, pages: [pagePayload] }) + '\n'
            );
            ctrl.emitClose(0);
          });
        });

        const adapter = new WindowsTwainRicohAdapter({
          workerPath: fx.validExe,
          platform: 'win32',
          tempBaseDir: tmpDir,
          spawner,
        });

        await expect(
          adapter.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1 })
        ).rejects.toMatchObject({ code: tc.expectedCode });
        expect(observedOutDir).toBeTruthy();
        expect(fs.existsSync(observedOutDir)).toBe(false);
      }
    });

    it('enforces single-flight lock, HW-10 watchdog PID-tree kill, and AbortSignal cancellation with temp cleanup', async () => {
      const fx = createTwainFixtures();

      // 1) Single-flight lock
      let releaseFirst!: () => void;
      let firstOutDir = '';
      const pngBytes = renderSyntheticSheetPng({
        pageNumber: 1, totalPages: 1, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4',
      });
      const singleMock = createMockSpawner((_cmd, args, _opts, ctrl) => {
        firstOutDir = argValue(args, '--out-dir')!;
        releaseFirst = () => {
          const filePath = path.join(firstOutDir, 'page-001.png');
          fs.writeFileSync(filePath, pngBytes);
          ctrl.emitStdout(
            JSON.stringify({
              ok: true,
              mode: 'capture',
              capturedPages: 1,
              pages: [{ pageIndex: 1, path: filePath, mimeType: 'image/png', width: 248, height: 350, bytes: pngBytes.byteLength, sha256: sha256Hex(pngBytes) }],
            }) + '\n'
          );
          ctrl.emitClose(0);
        };
      });
      const lockAdapter = new WindowsTwainRicohAdapter({
        workerPath: fx.validExe,
        platform: 'win32',
        tempBaseDir: tmpDir,
        spawner: singleMock.spawner,
      });

      const p1 = lockAdapter.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1 });
      await expect(
        lockAdapter.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1 })
      ).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', retryable: true });
      expect(singleMock.calls).toHaveLength(1);
      releaseFirst();
      await expect(p1).resolves.toMatchObject({ pages: [{ pageNumber: 1 }] });
      expect(fs.existsSync(firstOutDir)).toBe(false);

      // 2) HW-10 watchdog timeout: kills hung worker + exact PID tree, returns retryable DEVICE_OFFLINE, removes tempDir
      const killedWatchdogPids: number[] = [];
      let watchdogOutDir = '';
      const watchdogMock = createMockSpawner((_cmd, args) => {
        watchdogOutDir = argValue(args, '--out-dir')!;
      });
      const watchdogAdapter = new WindowsTwainRicohAdapter({
        workerPath: fx.validExe,
        platform: 'win32',
        tempBaseDir: tmpDir,
        watchdogTimeoutMs: 60,
        spawner: watchdogMock.spawner,
        killTree: (pid) => {
          killedWatchdogPids.push(pid);
        },
      });
      await expect(
        watchdogAdapter.capture({ source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2 })
      ).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', retryable: true });
      expect(watchdogMock.calls[0]!.ctrl.killed).toBe(true);
      expect(killedWatchdogPids).toEqual([watchdogMock.calls[0]!.ctrl.pid]);
      expect(fs.existsSync(watchdogOutDir)).toBe(false);

      // 3) AbortSignal mid-flight cancellation: kills worker + exact PID tree, throws CANCELLED, removes tempDir
      const killedAbortPids: number[] = [];
      let abortOutDir = '';
      const abortMock = createMockSpawner((_cmd, args) => {
        abortOutDir = argValue(args, '--out-dir')!;
      });
      const abortAdapter = new WindowsTwainRicohAdapter({
        workerPath: fx.validExe,
        platform: 'win32',
        tempBaseDir: tmpDir,
        spawner: abortMock.spawner,
        killTree: (pid) => {
          killedAbortPids.push(pid);
        },
      });
      const controller = new AbortController();
      const abortPromise = abortAdapter.capture({
        source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2, signal: controller.signal,
      });
      queueMicrotask(() => controller.abort());
      await expect(abortPromise).rejects.toMatchObject({ code: 'CANCELLED', capturedBeforeError: 0 });
      expect(abortMock.calls[0]!.ctrl.killed).toBe(true);
      expect(killedAbortPids).toEqual([abortMock.calls[0]!.ctrl.pid]);
      expect(fs.existsSync(abortOutDir)).toBe(false);
    });

    describe('CP6 hardening: UNC/device paths, SHA-256 pinning, cross-instance lock, matchFilter, dimensions & duplicate paths', () => {
      it('rejects UNC and Windows device paths in both release guard and adapter constructor', () => {
        const forbiddenPaths = [
          '\\\\server\\share\\worker.exe',
          '\\\\?\\C:\\worker.exe',
          '\\\\.\\pipe\\worker.exe',
          '//host/share/worker.exe',
        ];
        for (const badPath of forbiddenPaths) {
          expect(
            resolveScannerRuntimePolicy({
              adapterModeOverride: 'ricoh_twain_helper',
              platformOverride: 'win32',
              workerPathOverride: badPath,
              env: { NODE_ENV: 'production', SCANNER_HARDWARE_VERIFIED: 'true' },
            })
          ).toMatchObject({
            enabled: false,
            mode: 'disabled',
            reasonCode: 'HARDWARE_UNVERIFIED',
          });
          expect(
            () => new WindowsTwainRicohAdapter({ workerPath: badPath, platform: 'win32' })
          ).toThrow(ScannerAdapterError);
        }
      });

      it('enforces optional SCANNER_TWAIN_WORKER_SHA256 / expectedWorkerSha256 binary pinning', () => {
        const fx = createTwainFixtures();
        const validSha = sha256Hex(fs.readFileSync(fx.validExe));
        const mismatchSha = validSha.startsWith('a') ? 'b'.repeat(64) : 'a'.repeat(64);

        expect(
          resolveScannerRuntimePolicy({
            adapterModeOverride: 'ricoh_twain_helper',
            platformOverride: 'win32',
            workerPathOverride: fx.validExe,
            env: {
              NODE_ENV: 'production',
              SCANNER_HARDWARE_VERIFIED: 'true',
              SCANNER_TWAIN_WORKER_SHA256: validSha,
            },
          })
        ).toMatchObject({
          enabled: true,
          mode: 'ricoh_twain_helper',
          reasonCode: 'RICOH_TWAIN_HELPER_ACTIVE',
        });
        expect(
          () =>
            new WindowsTwainRicohAdapter({
              workerPath: fx.validExe,
              platform: 'win32',
              expectedWorkerSha256: validSha,
            })
        ).not.toThrow();

        for (const badSha of [mismatchSha, 'not-a-hash']) {
          expect(
            resolveScannerRuntimePolicy({
              adapterModeOverride: 'ricoh_twain_helper',
              platformOverride: 'win32',
              workerPathOverride: fx.validExe,
              env: {
                NODE_ENV: 'production',
                SCANNER_HARDWARE_VERIFIED: 'true',
                SCANNER_TWAIN_WORKER_SHA256: badSha,
              },
            })
          ).toMatchObject({
            enabled: false,
            mode: 'disabled',
            reasonCode: 'HARDWARE_UNVERIFIED',
          });
          expect(
            () =>
              new WindowsTwainRicohAdapter({
                workerPath: fx.validExe,
                platform: 'win32',
                expectedWorkerSha256: badSha,
              })
          ).toThrow(ScannerAdapterError);
        }
      });

      it('enforces cross-instance single-flight locking across distinct adapter instances for the same workerPath', async () => {
        const fx = createTwainFixtures();
        const pngBytes = renderSyntheticSheetPng({
          pageNumber: 1, totalPages: 1, colorMode: 'GRAYSCALE', source: 'FLATBED', dpi: 300, paperSize: 'A4',
        });
        let releaseFirst!: () => void;
        let firstOutDir = '';
        const mock = createMockSpawner((_cmd, args, _opts, ctrl) => {
          firstOutDir = argValue(args, '--out-dir')!;
          releaseFirst = () => {
            const filePath = path.join(firstOutDir, 'page-001.png');
            fs.writeFileSync(filePath, pngBytes);
            ctrl.emitStdout(
              JSON.stringify({
                ok: true,
                mode: 'capture',
                capturedPages: 1,
                pages: [{ pageIndex: 1, path: filePath, mimeType: 'image/png', width: 248, height: 350, bytes: pngBytes.byteLength, sha256: sha256Hex(pngBytes) }],
              }) + '\n'
            );
            ctrl.emitClose(0);
          };
        });

        const adapterA = new WindowsTwainRicohAdapter({
          workerPath: fx.validExe,
          platform: 'win32',
          tempBaseDir: tmpDir,
          spawner: mock.spawner,
        });
        const adapterB = new WindowsTwainRicohAdapter({
          workerPath: fx.validExe,
          platform: 'win32',
          tempBaseDir: tmpDir,
          spawner: mock.spawner,
        });

        const firstCapture = adapterA.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1 });
        await expect(
          adapterB.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1 })
        ).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', retryable: true });
        expect(mock.calls).toHaveLength(1);
        releaseFirst();
        await expect(firstCapture).resolves.toMatchObject({ pages: [{ pageNumber: 1 }] });
        expect(fs.existsSync(firstOutDir)).toBe(false);
      });

      it('rejects invalid matchFilter, oversized image dimensions (> 16384), and duplicate page paths with temp cleanup', async () => {
        const fx = createTwainFixtures();
        expect(
          () => new WindowsTwainRicohAdapter({ workerPath: fx.validExe, platform: 'win32', matchFilter: 'A'.repeat(65) })
        ).toThrow(ScannerAdapterError);
        expect(
          () => new WindowsTwainRicohAdapter({ workerPath: fx.validExe, platform: 'win32', matchFilter: 'SP 3500SF\nBAD' })
        ).toThrow(ScannerAdapterError);

        const pngBytes = renderSyntheticSheetPng({
          pageNumber: 1, totalPages: 2, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4',
        });
        const pngSha = sha256Hex(pngBytes);

        // Dimension ceiling check (width: 20_000)
        let dimOutDir = '';
        const dimMock = createMockSpawner((_cmd, args, _opts, ctrl) => {
          dimOutDir = argValue(args, '--out-dir')!;
          queueMicrotask(() => {
            const p = path.join(dimOutDir, 'page-001.png');
            fs.writeFileSync(p, pngBytes);
            ctrl.emitStdout(
              JSON.stringify({
                ok: true,
                mode: 'capture',
                capturedPages: 1,
                pages: [{ pageIndex: 1, path: p, mimeType: 'image/png', width: 20_000, height: 350, bytes: pngBytes.byteLength, sha256: pngSha }],
              }) + '\n'
            );
            ctrl.emitClose(0);
          });
        });
        const dimAdapter = new WindowsTwainRicohAdapter({
          workerPath: fx.validExe,
          platform: 'win32',
          tempBaseDir: tmpDir,
          spawner: dimMock.spawner,
        });
        await expect(
          dimAdapter.capture({ source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 1 })
        ).rejects.toMatchObject({ code: 'CORRUPT_PAGE_BYTES' });
        expect(dimOutDir).toBeTruthy();
        expect(fs.existsSync(dimOutDir)).toBe(false);

        // Duplicate entry.path rejection
        let dupOutDir = '';
        const dupMock = createMockSpawner((_cmd, args, _opts, ctrl) => {
          dupOutDir = argValue(args, '--out-dir')!;
          queueMicrotask(() => {
            const p = path.join(dupOutDir, 'page-001.png');
            fs.writeFileSync(p, pngBytes);
            const entry = { path: p, mimeType: 'image/png', width: 248, height: 350, bytes: pngBytes.byteLength, sha256: pngSha };
            ctrl.emitStdout(
              JSON.stringify({
                ok: true,
                mode: 'capture',
                capturedPages: 2,
                pages: [
                  { pageIndex: 1, ...entry },
                  { pageIndex: 2, ...entry },
                ],
              }) + '\n'
            );
            ctrl.emitClose(0);
          });
        });
        const dupAdapter = new WindowsTwainRicohAdapter({
          workerPath: fx.validExe,
          platform: 'win32',
          tempBaseDir: tmpDir,
          spawner: dupMock.spawner,
        });
        await expect(
          dupAdapter.capture({ source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', pageCount: 2 })
        ).rejects.toMatchObject({ code: 'CORRUPT_PAGE_BYTES' });
        expect(dupOutDir).toBeTruthy();
        expect(fs.existsSync(dupOutDir)).toBe(false);
      });
    });
  });
});
