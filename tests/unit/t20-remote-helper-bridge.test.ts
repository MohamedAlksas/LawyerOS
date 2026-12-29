import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_MAX_DECODED_PIXELS_BYTES,
  RemoteWindowsHelperStubAdapter,
  WindowsTwainRicohAdapter,
  createConfiguredScannerAdapter,
  generateConfirmationCode,
  generateRemotePairingCode,
  inspectImageDimensionsAndPixelBudget,
  mintRemoteDeviceToken,
  normalizeRemotePairingCode,
  parseRemoteDeviceToken,
  renderSyntheticSheetPng,
  resolveScannerRuntimePolicy,
  validateRemoteBridgeOrigin,
  verifyRemoteDeviceToken,
  type TwainWorkerProcessHandle,
  type TwainWorkerSpawner,
} from '@/modules/scanner';
import { computeRemoteBatchMaxTotalMs } from '@/modules/scanner/remote-bridge-contract';
import { withScannerFileLock } from '@/modules/documents/scanner-storage';
import { buildSyntheticJpeg, buildSyntheticPng, makePngChunk } from '../helpers/synthetic-files';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createSinglePageMockSpawner(
  pngBytes: Buffer,
  onOutDir: (outDir: string) => void
): TwainWorkerSpawner {
  return (_cmd, args) => {
    const outIdx = args.indexOf('--out-dir');
    const outDir = outIdx >= 0 && outIdx + 1 < args.length ? args[outIdx + 1]! : '';
    onOutDir(outDir);

    const emitter = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const handle: TwainWorkerProcessHandle = {
      pid: 51515,
      stdout,
      stderr,
      once: emitter.once.bind(emitter),
      kill() {
        queueMicrotask(() => emitter.emit('close', null, 'SIGKILL'));
        return true;
      },
    };

    queueMicrotask(() => {
      const filePath = path.join(outDir, 'page-001.png');
      fs.writeFileSync(filePath, pngBytes);
      stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            ok: true,
            mode: 'capture',
            capturedPages: 1,
            pages: [
              {
                pageIndex: 1,
                path: filePath,
                mimeType: 'image/png',
                width: 248,
                height: 350,
                dpiX: 300,
                dpiY: 300,
                bytes: pngBytes.byteLength,
                sha256: sha256Hex(pngBytes),
              },
            ],
          }) + '\n',
          'utf8'
        )
      );
      emitter.emit('close', 0, null);
    });

    return handle;
  };
}

function buildPngWithHeader(width: number, height: number, interlace = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('T20 RED proof: remote_windows_helper cross-OS gap & P3-NEW-1 worker lock leak', () => {
  let tmpDir: string;
  let stubExePath: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t20-red-'));
    stubExePath = path.join(tmpDir, 'DiwanTwainWorker.exe');
    fs.writeFileSync(stubExePath, Buffer.from('MZ-STUB', 'ascii'));
  });

  afterAll(() => {
    vi.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps local ricoh_twain_helper disabled on Linux and enables remote_windows_helper when explicitly opted in', () => {
    const localLinuxPolicy = resolveScannerRuntimePolicy({
      nodeEnvOverride: 'production',
      platformOverride: 'linux',
      adapterModeOverride: 'ricoh_twain_helper',
      env: {
        SCANNER_HARDWARE_VERIFIED: 'true',
        SCANNER_TWAIN_WORKER_PATH: '/opt/fake/DiwanTwainWorker.exe',
      },
    });
    expect(localLinuxPolicy).toMatchObject({
      enabled: false,
      mode: 'disabled',
      reasonCode: 'HARDWARE_UNVERIFIED',
    });

    const remoteLinuxPolicy = resolveScannerRuntimePolicy({
      nodeEnvOverride: 'production',
      platformOverride: 'linux',
      adapterModeOverride: 'remote_windows_helper',
      env: {
        SCANNER_REMOTE_HELPER_ENABLED: 'true',
        BETTER_AUTH_URL: 'https://diwan.local.test',
      },
    });
    expect(remoteLinuxPolicy).toMatchObject({
      enabled: true,
      mode: 'remote_windows_helper',
      isSyntheticSimulator: false,
      simulatorForbidden: false,
      reasonCode: 'REMOTE_WINDOWS_HELPER_ACTIVE',
    });
  });

  it('P3-NEW-1: releases global worker lock if fs.mkdtempSync throws before capture begins', async () => {
    const pngBytes = renderSyntheticSheetPng({
      pageNumber: 1,
      totalPages: 1,
      colorMode: 'GRAYSCALE',
      source: 'FLATBED',
      dpi: 300,
      paperSize: 'A4',
    });
    let observedOutDir = '';
    const adapter = new WindowsTwainRicohAdapter({
      workerPath: stubExePath,
      platform: 'win32',
      tempBaseDir: tmpDir,
      spawner: createSinglePageMockSpawner(pngBytes, (outDir) => {
        observedOutDir = outDir;
      }),
    });

    const mkdtempSpy = vi.spyOn(fs, 'mkdtempSync').mockImplementationOnce(() => {
      throw new Error('Simulated ENOSPC');
    });

    try {
      await expect(
        adapter.capture({
          source: 'FLATBED',
          colorMode: 'GRAYSCALE',
          dpi: 300,
          paperSize: 'A4',
          pageCount: 1,
        })
      ).rejects.toThrow('Simulated ENOSPC');
    } finally {
      mkdtempSpy.mockRestore();
    }

    const second = await adapter.capture({
      source: 'FLATBED',
      colorMode: 'GRAYSCALE',
      dpi: 300,
      paperSize: 'A4',
      pageCount: 1,
    });
    expect(second.pages).toHaveLength(1);
    expect(observedOutDir).toBeTruthy();
    expect(fs.existsSync(observedOutDir)).toBe(false);
  });
});

describe('T20 Unit: Remote Windows helper contract, origin validation, image budget, lock & stub adapter', () => {
  const testSecret = 'remote-helper-unit-secret-0123456789abcdef';
  let lockStorageRoot: string;

  beforeAll(() => {
    lockStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t20-lock-'));
  });

  afterAll(() => {
    if (lockStorageRoot && fs.existsSync(lockStorageRoot)) {
      fs.rmSync(lockStorageRoot, { recursive: true, force: true });
    }
  });

  it('enforces remote_windows_helper fail-closed policy matrix across OS and origin schemes', () => {
    // Disabled when SCANNER_REMOTE_HELPER_ENABLED !== 'true'
    for (const flag of [undefined, '', 'false', '1']) {
      expect(
        resolveScannerRuntimePolicy({
          nodeEnvOverride: 'production',
          platformOverride: 'linux',
          adapterModeOverride: 'remote_windows_helper',
          env: {
            ...(flag !== undefined ? { SCANNER_REMOTE_HELPER_ENABLED: flag } : {}),
            BETTER_AUTH_URL: 'https://diwan.local.test',
          },
        })
      ).toMatchObject({ enabled: false, mode: 'disabled', reasonCode: 'HARDWARE_UNVERIFIED' });
    }

    // Disabled for http:// in production/release and non-loopback http:// even in test
    expect(
      resolveScannerRuntimePolicy({
        nodeEnvOverride: 'production',
        platformOverride: 'linux',
        adapterModeOverride: 'remote_windows_helper',
        env: {
          SCANNER_REMOTE_HELPER_ENABLED: 'true',
          BETTER_AUTH_URL: 'http://127.0.0.1:3333',
        },
      })
    ).toMatchObject({ enabled: false, mode: 'disabled', reasonCode: 'HARDWARE_UNVERIFIED' });

    expect(
      resolveScannerRuntimePolicy({
        nodeEnvOverride: 'test',
        platformOverride: 'linux',
        adapterModeOverride: 'remote_windows_helper',
        env: {
          SCANNER_REMOTE_HELPER_ENABLED: 'true',
          BETTER_AUTH_URL: 'http://192.168.1.50:3333',
        },
      })
    ).toMatchObject({ enabled: false, mode: 'disabled', reasonCode: 'HARDWARE_UNVERIFIED' });

    // Enabled on win32 + linux with https:// in release and loopback http:// in test
    for (const platformOverride of ['linux', 'win32'] as const) {
      expect(
        resolveScannerRuntimePolicy({
          nodeEnvOverride: 'production',
          platformOverride,
          adapterModeOverride: 'remote_windows_helper',
          env: {
            SCANNER_REMOTE_HELPER_ENABLED: 'true',
            BETTER_AUTH_URL: 'https://diwan.local.test',
          },
        })
      ).toMatchObject({
        enabled: true,
        mode: 'remote_windows_helper',
        isSyntheticSimulator: false,
        simulatorForbidden: false,
        reasonCode: 'REMOTE_WINDOWS_HELPER_ACTIVE',
      });
    }

    const testLoopback = resolveScannerRuntimePolicy({
      nodeEnvOverride: 'test',
      platformOverride: 'linux',
      adapterModeOverride: 'remote_windows_helper',
      env: {
        SCANNER_REMOTE_HELPER_ENABLED: 'true',
        BETTER_AUTH_URL: 'http://127.0.0.1:3333',
      },
    });
    expect(testLoopback).toMatchObject({
      enabled: true,
      mode: 'remote_windows_helper',
      reasonCode: 'REMOTE_WINDOWS_HELPER_ACTIVE',
    });

    const created = createConfiguredScannerAdapter(testLoopback);
    expect(created).toBeInstanceOf(RemoteWindowsHelperStubAdapter);
  });

  it('generates and normalizes unambiguous Base32 pairing and confirmation codes', () => {
    const code = generateRemotePairingCode();
    expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
    const norm = normalizeRemotePairingCode(`  ${code.toLowerCase().replace(/-/g, ' ')}  `);
    expect(norm).toBe(code.replace(/-/g, ''));

    expect(normalizeRemotePairingCode('AAAA-BBBB-OOO1')).toBeNull(); // ambiguous O/1 rejected
    expect(normalizeRemotePairingCode('TOO-SHORT')).toBeNull();
    expect(normalizeRemotePairingCode('AAAA-BBBB-CCCC-DDDD')).toBeNull();

    const confirm = generateConfirmationCode();
    expect(confirm).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{3}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{3}$/);
  });

  it('mints, parses, and verifies canonical remote device tokens without throwing on untrusted input', () => {
    const deviceId = '11111111-2222-4333-8444-555555555555';
    const minted = mintRemoteDeviceToken(deviceId, testSecret);
    expect(minted.token.startsWith(`dwh1.${deviceId}.`)).toBe(true);
    const parts = minted.token.split('.');
    expect(parts[2]).toHaveLength(43);

    expect(parseRemoteDeviceToken(minted.token)?.deviceId).toBe(deviceId);
    expect(
      verifyRemoteDeviceToken(minted.token, deviceId, minted.saltHex, minted.verifierHex, testSecret)
    ).toBe(true);

    // Trailing-bit non-canonical base64url flip rejected (flip LSB padding bit on 43rd char)
    const b64uAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = b64uAlphabet.indexOf(parts[2]!.slice(-1));
    const flippedLast = parts[2]!.slice(0, -1) + b64uAlphabet[lastIdx ^ 1]!;
    const badCanon = `dwh1.${deviceId}.${flippedLast}`;
    expect(parseRemoteDeviceToken(badCanon)).toBeNull();
    expect(
      verifyRemoteDeviceToken(badCanon, deviceId, minted.saltHex, minted.verifierHex, testSecret)
    ).toBe(false);

    // Wrong deviceId / secret / malformed inputs return false cleanly
    expect(
      verifyRemoteDeviceToken(
        minted.token,
        '99999999-2222-4333-8444-555555555555',
        minted.saltHex,
        minted.verifierHex,
        testSecret
      )
    ).toBe(false);
    expect(
      verifyRemoteDeviceToken(minted.token, deviceId, minted.saltHex, minted.verifierHex, 'different-secret-0123456789abcdef')
    ).toBe(false);
    expect(verifyRemoteDeviceToken('garbage', deviceId, minted.saltHex, minted.verifierHex, testSecret)).toBe(false);
    expect(verifyRemoteDeviceToken(minted.token, deviceId, 'zz', minted.verifierHex, testSecret)).toBe(false);
    expect(() => mintRemoteDeviceToken('not-a-uuid', testSecret)).toThrow();
  });

  it('validates remote bridge origins strictly', () => {
    expect(validateRemoteBridgeOrigin('https://diwan.local.test', true)).toBe('https://diwan.local.test');
    expect(validateRemoteBridgeOrigin('http://127.0.0.1:3333', true)).toBeNull();
    expect(validateRemoteBridgeOrigin('http://127.0.0.1:3333', false)).toBe('http://127.0.0.1:3333');
    expect(validateRemoteBridgeOrigin('http://localhost:3333', false)).toBe('http://localhost:3333');
    expect(validateRemoteBridgeOrigin('http://192.168.1.10:3333', false)).toBeNull();
    expect(validateRemoteBridgeOrigin('https://diwan.local.test/', true)).toBeNull();
    expect(validateRemoteBridgeOrigin('https://diwan.local.test/api', true)).toBeNull();
    expect(validateRemoteBridgeOrigin('https://user:pass@diwan.local.test', true)).toBeNull();
  });

  it('enforces image dimensions, interlace ban, and 64 MiB pixel budget', () => {
    const validPng = buildSyntheticPng({ r: 10, g: 20, b: 30, width: 120, height: 80 });
    const validJpeg = buildSyntheticJpeg('REMOTE-UNIT-JPG');
    expect(inspectImageDimensionsAndPixelBudget(validPng, 'image/png')).toEqual({ widthPx: 120, heightPx: 80 });
    expect(inspectImageDimensionsAndPixelBudget(validJpeg, 'image/jpeg')).toEqual({ widthPx: 1, heightPx: 1 });

    expect(() => inspectImageDimensionsAndPixelBudget(buildPngWithHeader(0, 100), 'image/png')).toThrow();
    expect(() => inspectImageDimensionsAndPixelBudget(buildPngWithHeader(16385, 100), 'image/png')).toThrow();
    expect(() => inspectImageDimensionsAndPixelBudget(buildPngWithHeader(100, 100, 1), 'image/png')).toThrow();

    // 5000 * 5000 * 4 = 100 MiB > 64 MiB pixel budget
    expect(5000 * 5000 * 4).toBeGreaterThan(REMOTE_MAX_DECODED_PIXELS_BYTES);
    expect(() => inspectImageDimensionsAndPixelBudget(buildPngWithHeader(5000, 5000), 'image/png')).toThrow();

    const zeroJpeg = Buffer.from(buildSyntheticJpeg(0x1122));
    zeroJpeg.writeUInt16BE(0, 9);
    expect(() => inspectImageDimensionsAndPixelBudget(zeroJpeg, 'image/jpeg')).toThrow();
  });

  it('serializes contention, reclaims stale locks, and never deletes another holder lockId', async () => {
    const events: string[] = [];
    const opts = { storageRoot: lockStorageRoot, waitTimeoutMs: 2_000, staleMs: 2_000 };

    await Promise.all([
      withScannerFileLock('unit-scope-serial', async () => {
        events.push('enter-1');
        await new Promise((r) => setTimeout(r, 25));
        events.push('exit-1');
      }, opts),
      withScannerFileLock('unit-scope-serial', async () => {
        events.push('enter-2');
        await new Promise((r) => setTimeout(r, 10));
        events.push('exit-2');
      }, opts),
    ]);
    expect(
      (events[0] === 'enter-1' && events[1] === 'exit-1') ||
        (events[0] === 'enter-2' && events[1] === 'exit-2')
    ).toBe(true);

    // Stale lock reclamation
    const locksDir = path.join(lockStorageRoot, 'scanner-staging', 'locks');
    fs.mkdirSync(locksDir, { recursive: true });
    const scopeKey = 'unit-stale-lock';
    const lockHash = crypto.createHash('sha256').update(scopeKey, 'utf8').digest('hex');
    const lockFile = path.join(locksDir, `${lockHash}.lock`);
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ lockId: 'stale-holder', pid: 99999, acquiredAtMs: 1, expiresAtMs: 2 }),
      'utf8'
    );
    const reclaimed = await withScannerFileLock(scopeKey, async () => 'ok', {
      storageRoot: lockStorageRoot,
      staleMs: 1_000,
    });
    expect(reclaimed).toBe('ok');
    expect(fs.existsSync(lockFile)).toBe(false);

    // Never deletes another holder's lockId if replaced mid-flight
    const replaceScope = 'unit-replace-lock';
    const replaceHash = crypto.createHash('sha256').update(replaceScope, 'utf8').digest('hex');
    const replaceFile = path.join(locksDir, `${replaceHash}.lock`);
    await withScannerFileLock(replaceScope, async () => {
      fs.writeFileSync(
        replaceFile,
        JSON.stringify({
          lockId: 'other-holder-lock-id',
          pid: 88888,
          acquiredAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        }),
        'utf8'
      );
    }, { storageRoot: lockStorageRoot, staleMs: 2_000 });
    expect(fs.existsSync(replaceFile)).toBe(true);
    const remaining = JSON.parse(fs.readFileSync(replaceFile, 'utf8')) as { lockId: string };
    expect(remaining.lockId).toBe('other-holder-lock-id');
    fs.unlinkSync(replaceFile);
  });

  it('reports truthful offline remote state and rejects sync capture on RemoteWindowsHelperStubAdapter', async () => {
    const adapter = new RemoteWindowsHelperStubAdapter();
    const caps = await adapter.getCapabilities();
    expect(caps).toMatchObject({
      transport: 'REMOTE_WINDOWS_HELPER',
      isSynthetic: false,
      online: false,
      driverAvailable: false,
      helperOnline: false,
      requiresWindowsPcOnline: true,
      supportsDuplex: false,
      maxAdfSheets: 35,
    });
    await expect(
      adapter.capture({
        source: 'FLATBED',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        pageCount: 1,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
  });

  it('scales computeRemoteBatchMaxTotalMs for large ADF batches and clamps invalid/flatbed inputs to 180s', () => {
    expect(computeRemoteBatchMaxTotalMs('FLATBED', 1)).toBe(180_000);
    expect(computeRemoteBatchMaxTotalMs('FLATBED', 20)).toBe(180_000);

    for (let pages = 1; pages <= 10; pages++) {
      expect(computeRemoteBatchMaxTotalMs('ADF', pages)).toBe(180_000);
    }

    expect(computeRemoteBatchMaxTotalMs('ADF', 11)).toBe(198_000);
    expect(computeRemoteBatchMaxTotalMs('ADF', 20)).toBe(360_000);
    expect(computeRemoteBatchMaxTotalMs('ADF', 35)).toBe(480_000);
    expect(computeRemoteBatchMaxTotalMs('ADF', 50)).toBe(480_000);

    expect(computeRemoteBatchMaxTotalMs('ADF', 11.5)).toBe(180_000);
    expect(computeRemoteBatchMaxTotalMs('ADF', Number.NaN)).toBe(180_000);
    expect(computeRemoteBatchMaxTotalMs('ADF', 0)).toBe(180_000);
    expect(computeRemoteBatchMaxTotalMs('ADF', -5)).toBe(180_000);
  });
});
