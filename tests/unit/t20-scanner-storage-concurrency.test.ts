import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentNotFoundError, DocumentStoragePathError } from '@/modules/documents/document-types';
import {
  DOCUMENT_NO_STORE_HEADERS,
  remoteHelperErrorResponse,
  scannerHttpErrorResponse,
} from '@/modules/documents/scanner-http';
import { getScanJob } from '@/modules/documents/scanner-service';
import {
  openScannerPagePreview,
  readScannerJobRecord,
  resolveScannerPageFilePath,
  sweepExpiredScannerStaging,
  withScannerFileLock,
  writeScannerJobRecord,
  writeScannerPageBytes,
  type StoredScannerJobRecord,
  type StoredScannerPageRecord,
} from '@/modules/documents/scanner-storage';
import {
  SCANNER_MAX_PAGES_PER_JOB,
  SCANNER_MAX_TOTAL_BYTES,
  ScannerJobBindingMismatchError,
  ScannerJobNotFoundError,
  ScannerTransientStorageError,
} from '@/modules/documents/scanner-types';
import type { Actor } from '@/modules/identity/types';

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeJobRecord(overrides?: Partial<StoredScannerJobRecord>): StoredScannerJobRecord {
  const nowIso = new Date('2026-12-29T10:00:00.000Z').toISOString();
  const expiresIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  return {
    jobId: crypto.randomUUID(),
    state: 'OPEN',
    version: 1,
    actorId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    origin: 'http://127.0.0.1:3000',
    matterId: crypto.randomUUID(),
    proceedingId: null,
    deviceId: 'remote-device-synthetic-1',
    pairingId: crypto.randomUUID(),
    transport: 'REMOTE_WINDOWS_HELPER',
    isSynthetic: true,
    ephemeralGrantId: crypto.randomUUID(),
    ephemeralGrantExpiresAt: expiresIso,
    settings: {
      source: 'ADF',
      colorMode: 'GRAYSCALE',
      dpi: 200,
      paperSize: 'A4',
      duplex: false,
    },
    pages: [],
    totalPageBytes: 0,
    maxTotalBytes: SCANNER_MAX_TOTAL_BYTES,
    maxPages: SCANNER_MAX_PAGES_PER_JOB,
    warnings: [],
    lastError: null,
    finalizedDocumentId: null,
    finalizeAttemptId: null,
    finalizeIdempotencyKey: null,
    finalizeRequestHash: null,
    finalizeStartedAt: null,
    expiresAt: expiresIso,
    createdAt: nowIso,
    updatedAt: nowIso,
    remoteBatch: null,
    ...overrides,
  };
}

function makePageRecord(pageNumber: number, orderIndex: number): StoredScannerPageRecord {
  const sizeBytes = 1024 + pageNumber;
  return {
    id: crypto.randomUUID(),
    pageNumber,
    orderIndex,
    mimeType: 'image/png',
    extension: 'png',
    widthPx: 100,
    heightPx: 100,
    dpi: 200,
    colorMode: 'GRAYSCALE',
    source: 'ADF',
    rotation: 0,
    sizeBytes,
    sha256: crypto.createHash('sha256').update(`page-${pageNumber}`).digest('hex'),
    createdAt: new Date().toISOString(),
  };
}

function getJobJsonPath(storageRoot: string, jobId: string): string {
  return path.join(storageRoot, 'scanner-staging', 'jobs', jobId.toLowerCase(), 'job.json');
}

function getJobDirPath(storageRoot: string, jobId: string): string {
  return path.join(storageRoot, 'scanner-staging', 'jobs', jobId.toLowerCase());
}

describe('T20 Unit: R2-01 scanner storage concurrency and transient error resilience', () => {
  let storageRoot: string;

  beforeEach(() => {
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'diwan-t20-r2-01-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (storageRoot && fs.existsSync(storageRoot)) {
      fs.rmSync(storageRoot, { recursive: true, force: true });
    }
  });

  it('retries cleanly on deterministic inode-replacement race and returns latest metadata', async () => {
    const v1 = makeJobRecord({ state: 'OPEN', version: 1 });
    const v2 = { ...v1, state: 'CAPTURING' as const, version: 2 };
    await writeScannerJobRecord(v1, { storageRoot });

    const jobJsonPath = getJobJsonPath(storageRoot, v1.jobId);
    const realOpen = fs.promises.open.bind(fs.promises);
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    let injectedMismatch = false;
    let swappedToV2 = false;
    let openCalls = 0;

    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (path.resolve(target) === path.resolve(jobJsonPath)) {
        openCalls += 1;
        if (!injectedMismatch) {
          injectedMismatch = true;
          const handle = await realOpen(...args);
          const realStat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementation(async (opts?: unknown) => {
            const st = await realStat(opts as Parameters<typeof realStat>[0]);
            const bumpedIno = typeof st.ino === 'bigint' ? st.ino + 1n : st.ino + 1024;
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              ino: bumpedIno,
            });
          });
          return handle;
        }
      }
      return await realOpen(...args);
    });

    // Replace job.json with v2 strictly during the backoff between attempt 1 (closed) and attempt 2.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => {
      if (injectedMismatch && !swappedToV2 && ms === 10) {
        swappedToV2 = true;
        void writeScannerJobRecord(v2, { storageRoot }).then(() => realSetTimeout(cb, 0));
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(cb, ms);
    }) as typeof setTimeout);

    const result = await readScannerJobRecord(v1.jobId, { storageRoot });
    expect(result).not.toBeNull();
    expect(result?.version).toBe(2);
    expect(result?.state).toBe('CAPTURING');
    expect(injectedMismatch).toBe(true);
    expect(swappedToV2).toBe(true);
    expect(openCalls).toBe(2);
  });

  it('retries cleanly on transient ENOENT during open after lstat saw a regular file', async () => {
    const job = makeJobRecord({ state: 'QUEUED_FOR_HELPER', version: 3 });
    await writeScannerJobRecord(job, { storageRoot });

    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const realOpen = fs.promises.open.bind(fs.promises);
    let transientCount = 0;

    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (path.resolve(target) === path.resolve(jobJsonPath) && transientCount < 2) {
        transientCount += 1;
        throw makeErrno('ENOENT', 'simulated mid-rename ENOENT on open');
      }
      return await realOpen(...args);
    });

    const result = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(result).not.toBeNull();
    expect(result?.version).toBe(3);
    expect(result?.state).toBe('QUEUED_FOR_HELPER');
    expect(transientCount).toBe(2);
  });

  it('retries cleanly on transient ENOENT during lstat while the job directory exists', async () => {
    const job = makeJobRecord({ state: 'AWAITING_CAPTURE_START', version: 4 });
    await writeScannerJobRecord(job, { storageRoot });

    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let jobJsonMisses = 0;

    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (path.resolve(target) === path.resolve(jobJsonPath) && jobJsonMisses < 2) {
        jobJsonMisses += 1;
        throw makeErrno('ENOENT', 'simulated bind-mount rename ENOENT on lstat');
      }
      return await realLstat(...args);
    });

    const result = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(result).not.toBeNull();
    expect(result?.version).toBe(4);
    expect(result?.state).toBe('AWAITING_CAPTURE_START');
    expect(jobJsonMisses).toBe(2);
  });

  it('throws ScannerTransientStorageError after 6 exhausted replacement attempts and maps to HTTP 503', async () => {
    const job = makeJobRecord({ state: 'CAPTURING', version: 2 });
    await writeScannerJobRecord(job, { storageRoot });

    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const realOpen = fs.promises.open.bind(fs.promises);
    let openCalls = 0;

    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const target = String(args[0]);
      const handle = await realOpen(...args);
      if (path.resolve(target) === path.resolve(jobJsonPath)) {
        openCalls += 1;
        const realStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async (opts?: unknown) => {
          const st = await realStat(opts as Parameters<typeof realStat>[0]);
          const bumpedIno = typeof st.ino === 'bigint' ? st.ino + 99n : st.ino + 1024;
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            ino: bumpedIno,
          });
        });
      }
      return handle;
    });

    let caught: unknown;
    try {
      await readScannerJobRecord(job.jobId, { storageRoot });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ScannerTransientStorageError);
    expect(openCalls).toBe(6);

    const err = caught as ScannerTransientStorageError;
    expect(err.name).toBe('ScannerTransientStorageError');
    expect(err.code).toBe('SCANNER_STORAGE_BUSY');
    expect(err.retryable).toBe(true);

    const res = scannerHttpErrorResponse(err);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    for (const [k, v] of Object.entries(DOCUMENT_NO_STORE_HEADERS)) {
      expect(res.headers.get(k)).toBe(v);
    }
    const body = await res.json();
    expect(body).toEqual({
      success: false,
      code: 'SCANNER_STORAGE_BUSY',
      error: err.message,
      retryable: true,
    });
  });

  it('throws ScannerTransientStorageError after persistent transient FS errors (ESTALE / EBUSY)', async () => {
    const job = makeJobRecord({ state: 'CAPTURING', version: 2 });
    await writeScannerJobRecord(job, { storageRoot });

    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let lstatCalls = 0;

    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (path.resolve(target) === path.resolve(jobJsonPath)) {
        lstatCalls += 1;
        throw makeErrno(lstatCalls % 2 === 0 ? 'ESTALE' : 'EBUSY');
      }
      return await realLstat(...args);
    });

    await expect(readScannerJobRecord(job.jobId, { storageRoot })).rejects.toBeInstanceOf(
      ScannerTransientStorageError
    );
    expect(lstatCalls).toBe(6);
  });

  it('retries cleanly on transient EAGAIN/ESTALE during handle.read and exhausts to 503 error if persistent', async () => {
    const job = makeJobRecord({ state: 'READY_FOR_REVIEW', version: 5 });
    await writeScannerJobRecord(job, { storageRoot });

    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const realOpen = fs.promises.open.bind(fs.promises);
    let readErrors = 0;

    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const target = String(args[0]);
      const handle = await realOpen(...args);
      if (path.resolve(target) === path.resolve(jobJsonPath) && readErrors < 2) {
        readErrors += 1;
        vi.spyOn(handle, 'read').mockRejectedValueOnce(makeErrno('ESTALE'));
      }
      return handle;
    });

    const ok = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(ok?.version).toBe(5);
    expect(readErrors).toBe(2);
  });

  it('withstands high-concurrency rapid state transitions with 16 readers and >= 320 reads with 0 false nulls/404s', async () => {
    const job = makeJobRecord({ state: 'OPEN', version: 1 });
    await writeScannerJobRecord(job, { storageRoot });

    const pages: StoredScannerPageRecord[] = [];
    const sequence: Array<() => StoredScannerJobRecord> = [];
    let nextVersion = 1;

    const pushState = (state: StoredScannerJobRecord['state'], nextPages?: StoredScannerPageRecord[]) => {
      nextVersion += 1;
      const snapshotPages = nextPages ? nextPages.map((p) => ({ ...p })) : pages.map((p) => ({ ...p }));
      const totalPageBytes = snapshotPages.reduce((sum, p) => sum + p.sizeBytes, 0);
      sequence.push(() => ({
        ...job,
        state,
        version: nextVersion,
        pages: snapshotPages,
        totalPageBytes,
        updatedAt: new Date().toISOString(),
      }));
    };

    for (let round = 0; round < 3; round++) {
      pushState('QUEUED_FOR_HELPER');
      pushState('AWAITING_CAPTURE_START');
      pushState('CAPTURING');
      for (let p = 0; p < 4; p++) {
        const pageNum = pages.length + 1;
        pages.push(makePageRecord(pageNum, pages.length));
        pushState('CAPTURING', pages);
      }
      pushState('READY_FOR_REVIEW', pages);
    }

    let writerDone = false;
    let writesCompleted = 0;
    const readerCount = 16;
    const readsPerReader = 25; // 16 * 25 = 400 total reads (>= 320)

    const writerPromise = (async () => {
      for (let cycle = 0; cycle < 4; cycle++) {
        for (const buildNext of sequence) {
          const rec = buildNext();
          // Recompute monotonic version strictly increasing across cycles.
          writesCompleted += 1;
          await writeScannerJobRecord(
            {
              ...rec,
              version: writesCompleted + 1,
            },
            { storageRoot }
          );
        }
      }
      writerDone = true;
    })();

    let totalReads = 0;
    let nullReads = 0;
    let transientErrors = 0;
    let writerError: unknown = null;

    const readerPromises = Array.from({ length: readerCount }, async (_, readerIdx) => {
      // Stagger wakeups across ticks so 16 readers genuinely overlap the writer without starving Windows NTFS MoveFileExW.
      await new Promise((resolve) => setTimeout(resolve, readerIdx * 2));
      let lastSeenVersion = 0;
      for (let i = 0; i < readsPerReader; i++) {
        totalReads += 1;
        let rec: StoredScannerJobRecord | null;
        try {
          rec = await readScannerJobRecord(job.jobId, { storageRoot });
        } catch (err) {
          if (err instanceof ScannerTransientStorageError) {
            transientErrors += 1;
            continue;
          }
          throw err;
        }
        if (!rec) {
          nullReads += 1;
          continue;
        }
        expect(rec.jobId).toBe(job.jobId.toLowerCase());
        expect(rec.version).toBeGreaterThanOrEqual(lastSeenVersion);
        lastSeenVersion = rec.version;

        const seenIds = new Set<string>();
        const seenPageNums = new Set<number>();
        let sumBytes = 0;
        for (let idx = 0; idx < rec.pages.length; idx++) {
          const page = rec.pages[idx]!;
          expect(page.orderIndex).toBe(idx);
          expect(seenIds.has(page.id)).toBe(false);
          expect(seenPageNums.has(page.pageNumber)).toBe(false);
          seenIds.add(page.id);
          seenPageNums.add(page.pageNumber);
          sumBytes += page.sizeBytes;
        }
        expect(rec.totalPageBytes).toBe(sumBytes);

        // Keep reads overlapping the active writer while avoiding synchronous handle-starvation on Windows NTFS.
        if (!writerDone) {
          await new Promise((resolve) =>
            setTimeout(resolve, 15 + ((readerIdx * 7 + i * 11) % 25))
          );
        }
      }
    });

    const settled = await Promise.allSettled([
      writerPromise.catch((err) => {
        writerError = err;
        writerDone = true;
      }),
      ...readerPromises,
    ]);
    for (const item of settled) {
      if (item.status === 'rejected') {
        throw item.reason;
      }
    }
    if (writerError) {
      throw writerError;
    }

    expect(totalReads).toBe(readerCount * readsPerReader);
    expect(totalReads).toBeGreaterThanOrEqual(320);
    expect(nullReads).toBe(0);
    expect(transientErrors).toBe(0);
    expect(writesCompleted).toBe(sequence.length * 4);

    const finalRecord = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(finalRecord?.version).toBe(writesCompleted + 1);
    expect(finalRecord?.state).toBe('READY_FOR_REVIEW');
    expect(finalRecord?.pages).toHaveLength(12);
  });

  it('returns null immediately for genuinely missing job UUID and maps ScannerJobNotFoundError to 404', async () => {
    const missingId = crypto.randomUUID();
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const started = Date.now();

    const result = await readScannerJobRecord(missingId, { storageRoot });
    const elapsedMs = Date.now() - started;

    expect(result).toBeNull();
    // 1 lstat(job.json) + 1 lstat(jobDir) -> zero retries!
    expect(lstatSpy).toHaveBeenCalledTimes(2);
    expect(elapsedMs).toBeLessThan(100);

    const res = scannerHttpErrorResponse(new ScannerJobNotFoundError());
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('NOT_FOUND');
    expect(body.success).toBe(false);
  });

  it('returns null immediately with zero retries after job directory is deleted', async () => {
    const job = makeJobRecord({ state: 'READY_FOR_REVIEW', version: 2 });
    await writeScannerJobRecord(job, { storageRoot });
    const jobDir = getJobDirPath(storageRoot, job.jobId);
    fs.rmSync(jobDir, { recursive: true, force: true });

    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const openSpy = vi.spyOn(fs.promises, 'open');

    const result = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(result).toBeNull();
    expect(lstatSpy).toHaveBeenCalledTimes(2);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('fails closed immediately with zero retries on symlink job.json, symlink parent dir, and ELOOP', async () => {
    const job = makeJobRecord();
    const jobDir = getJobDirPath(storageRoot, job.jobId);
    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const secretFile = path.join(storageRoot, 'outside-secret.json');
    fs.writeFileSync(secretFile, JSON.stringify(job), 'utf8');

    // Attempt real symlink first; if Windows denies symlink creation without elevation, mock lstat.
    let createdRealSymlink = false;
    try {
      fs.symlinkSync(secretFile, jobJsonPath, 'file');
      createdRealSymlink = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') {
        throw err;
      }
    }

    const openSpy = vi.spyOn(fs.promises, 'open');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    if (createdRealSymlink) {
      // Real paths are checked before the asynchronous read. The target is outside staging.
      await expect(readScannerJobRecord(job.jobId, { storageRoot })).rejects.toBeInstanceOf(
        DocumentStoragePathError
      );
      expect(lstatSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      fs.unlinkSync(jobJsonPath);
    }

    // Independently simulate a link swapped in after the initial path check.
    lstatSpy.mockResolvedValueOnce({
      isSymbolicLink: () => true,
      isFile: () => false,
      isDirectory: () => false,
    } as fs.Stats);
    expect(await readScannerJobRecord(job.jobId, { storageRoot })).toBeNull();
    expect(lstatSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();

    // ELOOP during open (symlink swapped after lstat) must also fail closed immediately.
    vi.restoreAllMocks();
    if (fs.existsSync(jobJsonPath)) fs.unlinkSync(jobJsonPath);
    await writeScannerJobRecord(job, { storageRoot });
    const openEloopSpy = vi.spyOn(fs.promises, 'open').mockRejectedValue(makeErrno('ELOOP'));
    expect(await readScannerJobRecord(job.jobId, { storageRoot })).toBeNull();
    expect(openEloopSpy).toHaveBeenCalledTimes(1);

    // Symlink parent directory with missing job.json must fail closed immediately with zero retries.
    vi.restoreAllMocks();
    const otherJobId = crypto.randomUUID();
    const otherJobJsonPath = getJobJsonPath(storageRoot, otherJobId);
    const otherJobDirPath = getJobDirPath(storageRoot, otherJobId);
    const parentCheckSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target) => {
      const resolved = path.resolve(String(target));
      if (resolved === path.resolve(otherJobJsonPath)) {
        throw makeErrno('ENOENT');
      }
      if (resolved === path.resolve(otherJobDirPath)) {
        return {
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => true,
        } as fs.Stats;
      }
      throw makeErrno('ENOENT');
    });
    expect(await readScannerJobRecord(otherJobId, { storageRoot })).toBeNull();
    expect(parentCheckSpy).toHaveBeenCalledTimes(2);
  });

  it('fails closed cleanly on permanently corrupt JSON after at most 1 retry, and recovers from 1 transient bad read', async () => {
    const job = makeJobRecord();
    const jobDir = getJobDirPath(storageRoot, job.jobId);
    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(jobJsonPath, '{truncated-corrupt-json', 'utf8');

    const openSpy = vi.spyOn(fs.promises, 'open');
    const corruptResult = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(corruptResult).toBeNull();
    expect(openSpy).toHaveBeenCalledTimes(2);

    // Now test 1 transient corrupt read followed by valid JSON.
    vi.restoreAllMocks();
    const realOpen = fs.promises.open.bind(fs.promises);
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    let targetOpens = 0;
    let swapped = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (path.resolve(target) === path.resolve(jobJsonPath)) {
        targetOpens += 1;
      }
      return await realOpen(...args);
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => {
      if (targetOpens === 1 && !swapped && ms === 10) {
        swapped = true;
        void writeScannerJobRecord({ ...job, version: 7 }, { storageRoot }).then(() =>
          realSetTimeout(cb, 0)
        );
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(cb, ms);
    }) as typeof setTimeout);

    const recovered = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(recovered?.version).toBe(7);
    expect(swapped).toBe(true);
    expect(targetOpens).toBe(2);
  });

  it('retries transient EBUSY/ESTALE renames and unlinks the temp file on final failure', async () => {
    const job = makeJobRecord({ version: 1 });
    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const jobDir = getJobDirPath(storageRoot, job.jobId);
    const realRename = fs.promises.rename.bind(fs.promises);
    let failCount = 0;

    vi.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (path.resolve(String(newPath)) === path.resolve(jobJsonPath) && failCount < 2) {
        failCount += 1;
        throw makeErrno(failCount === 1 ? 'EBUSY' : 'ESTALE');
      }
      return await realRename(oldPath, newPath);
    });

    await writeScannerJobRecord(job, { storageRoot });
    expect(failCount).toBe(2);
    expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.version).toBe(1);
    const filesAfterSuccess = fs.readdirSync(jobDir);
    expect(filesAfterSuccess.filter((f) => f.includes('.tmp-'))).toHaveLength(0);

    // Final failure after 5 rename attempts must rethrow AND remove the temp file.
    vi.restoreAllMocks();
    let totalRenameAttempts = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (_oldPath, newPath) => {
      if (path.resolve(String(newPath)) === path.resolve(jobJsonPath)) {
        totalRenameAttempts += 1;
        throw makeErrno('EBUSY', 'persistent busy');
      }
      return await realRename(_oldPath, newPath);
    });

    await expect(
      writeScannerJobRecord({ ...job, version: 2 }, { storageRoot })
    ).rejects.toMatchObject({ code: 'EBUSY' });
    expect(totalRenameAttempts).toBe(5);

    const filesAfterFailure = fs.readdirSync(jobDir);
    expect(filesAfterFailure.filter((f) => f.includes('.tmp-'))).toHaveLength(0);
    // Original v1 record remains intact.
    expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.version).toBe(1);
  });

  it.each(['EPERM', 'EACCES'])('treats rename %s as transient only on Windows', async (code) => {
    const job = makeJobRecord({ version: 1 });
    await writeScannerJobRecord(job, { storageRoot });
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(makeErrno(code));
    const update = writeScannerJobRecord({ ...job, version: 2 }, { storageRoot });
    if (process.platform === 'win32') {
      await update;
      expect(rename).toHaveBeenCalledTimes(2);
      expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.version).toBe(2);
    } else {
      await expect(update).rejects.toMatchObject({ code });
      expect(rename).toHaveBeenCalledTimes(1);
      expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.version).toBe(1);
    }
    expect(fs.readdirSync(getJobDirPath(storageRoot, job.jobId))).toEqual(['job.json']);
  });

  it('retries openScannerPagePreview on inode replacement and fails closed immediately on missing file', async () => {
    const jobId = crypto.randomUUID();
    const pageId = crypto.randomUUID();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await writeScannerPageBytes(jobId, pageId, 'png', pngBytes, { storageRoot });

    const pagePath = resolveScannerPageFilePath(jobId, pageId, 'png', { storageRoot });
    const realOpen = fs.promises.open.bind(fs.promises);
    let injected = false;

    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) === path.resolve(pagePath) && !injected) {
        injected = true;
        const realStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async (opts?: unknown) => {
          const st = await realStat(opts as Parameters<typeof realStat>[0]);
          const bumpedIno = typeof st.ino === 'bigint' ? st.ino + 1n : st.ino + 1024;
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            ino: bumpedIno,
          });
        });
      }
      return handle;
    });

    const preview = await openScannerPagePreview(jobId, pageId, 'png', { storageRoot });
    try {
      expect(injected).toBe(true);
      expect(preview.sizeBytes).toBe(pngBytes.byteLength);
      const chunks: Buffer[] = [];
      for await (const chunk of preview.createStream()) {
        chunks.push(Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).equals(pngBytes)).toBe(true);
    } finally {
      await preview.close();
    }

    vi.restoreAllMocks();
    const missingOpenSpy = vi.spyOn(fs.promises, 'open');
    await expect(
      openScannerPagePreview(jobId, crypto.randomUUID(), 'png', { storageRoot })
    ).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(missingOpenSpy).not.toHaveBeenCalled();
  });

  it('preserves cross-actor 403 and propagates ScannerTransientStorageError (503) in getScanJob', async () => {
    const ownerActor: Actor = {
      id: crypto.randomUUID(),
      email: 'owner@example.test',
      name: 'Owner Test',
      role: 'OWNER',
      sessionId: crypto.randomUUID(),
      twoFactorVerified: true,
    };
    const otherActor: Actor = {
      id: crypto.randomUUID(),
      email: 'other-owner@example.test',
      name: 'Other Owner Test',
      role: 'OWNER',
      sessionId: crypto.randomUUID(),
      twoFactorVerified: true,
    };
    const job = makeJobRecord({
      actorId: ownerActor.id,
      sessionId: ownerActor.sessionId,
      origin: 'http://127.0.0.1:3000',
      state: 'READY_FOR_REVIEW',
    });
    await writeScannerJobRecord(job, { storageRoot });

    const stubDb = {} as PrismaClient;

    let forbiddenErr: unknown;
    try {
      await getScanJob(otherActor, job.jobId, {
        storageRoot,
        origin: 'http://127.0.0.1:3000',
        db: stubDb,
      });
    } catch (err) {
      forbiddenErr = err;
    }
    expect(forbiddenErr).toBeInstanceOf(ScannerJobBindingMismatchError);
    const forbiddenRes = scannerHttpErrorResponse(forbiddenErr);
    expect(forbiddenRes.status).toBe(403);

    const jobJsonPath = getJobJsonPath(storageRoot, job.jobId);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(jobJsonPath)) {
        throw makeErrno('ESTALE');
      }
      return await realLstat(...args);
    });

    let busyErr: unknown;
    try {
      await getScanJob(ownerActor, job.jobId, {
        storageRoot,
        origin: 'http://127.0.0.1:3000',
        db: stubDb,
      });
    } catch (err) {
      busyErr = err;
    }
    expect(busyErr).toBeInstanceOf(ScannerTransientStorageError);
    const busyRes = scannerHttpErrorResponse(busyErr);
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get('retry-after')).toBe('1');
  });

  it('skips orphaned empty jobDir in sweepExpiredScannerStaging and cleans subsequent expired jobs', async () => {
    const orphanId = '00000000-0000-4000-8000-000000000001';
    const expiredId = '00000000-0000-4000-8000-000000000002';
    const orphanDir = path.join(storageRoot, 'scanner-staging', 'jobs', orphanId);
    fs.mkdirSync(orphanDir, { recursive: true });
    await writeScannerJobRecord(
      makeJobRecord({
        jobId: expiredId,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      { storageRoot }
    );

    const stubDb = {
      systemMaintenanceGate: {
        findUnique: async () => null,
      },
    } as unknown as PrismaClient;

    const result = await sweepExpiredScannerStaging({ storageRoot, db: stubDb });
    expect(result.skipped).toBe(false);
    expect(result.deletedJobCount).toBe(1);
    expect(fs.existsSync(path.join(storageRoot, 'scanner-staging', 'jobs', expiredId))).toBe(false);
    expect(fs.existsSync(orphanDir)).toBe(true);
  });

  it('only removes expired staging after a restart, preserving live captures, leases and published bytes', async () => {
    const now = new Date();
    const expired = new Date(now.getTime() - 7_200_000).toISOString();
    const abandoned = makeJobRecord({ state: 'CAPTURING', updatedAt: expired, expiresAt: expired });
    const kept = [
      makeJobRecord(),
      makeJobRecord({ state: 'CAPTURING', expiresAt: expired, updatedAt: now.toISOString() }),
      makeJobRecord({ state: 'CAPTURING', expiresAt: expired, updatedAt: expired,
        remoteBatch: { leaseExpiresAt: new Date(now.getTime() + 60_000).toISOString() } as StoredScannerJobRecord['remoteBatch'] }),
      makeJobRecord({ state: 'FINALIZING', expiresAt: expired }),
      makeJobRecord({ expiresAt: 'invalid' }),
      makeJobRecord({ expiresAt: expired }),
    ];
    for (const record of [abandoned, ...kept]) await writeScannerJobRecord(record, { storageRoot });
    const published = path.join(storageRoot, 'published.pdf');
    fs.writeFileSync(published, 'synthetic');
    const staged = path.join(getJobDirPath(storageRoot, abandoned.jobId), 'assembled.pdf');
    fs.writeFileSync(staged, 'temporary');
    const gate = { findUnique: async () => null };
    const db = {
      systemMaintenanceGate: gate,
      $transaction: (fn: (tx: unknown) => Promise<boolean>) => fn({ systemMaintenanceGate: gate }),
    } as unknown as PrismaClient;
    const periodic = { db, shouldStop: () => false };
    await withScannerFileLock(`job:${kept[5]!.jobId}`, async () => {
      const result = await sweepExpiredScannerStaging({ storageRoot, periodic, now });
      expect(result.deletedJobCount).toBe(1);
      expect(fs.existsSync(staged)).toBe(false);
      expect(fs.readFileSync(published, 'utf8')).toBe('synthetic');
      for (const record of kept) expect(await readScannerJobRecord(record.jobId, { storageRoot })).toEqual(record);
    }, { storageRoot });
    expect((await sweepExpiredScannerStaging({ storageRoot, periodic, now })).deletedJobCount).toBe(1);
    expect((await sweepExpiredScannerStaging({ storageRoot, periodic, now })).deletedJobCount).toBe(0);
  });

  it('fails closed on restore, backup gate errors, maintenance starting mid-sweep and shutdown', async () => {
    const job = makeJobRecord({ expiresAt: new Date(Date.now() - 60_000).toISOString() });
    await writeScannerJobRecord(job, { storageRoot });
    const findUnique = vi.fn().mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ active: true }).mockResolvedValue(null);
    const db = {
      systemMaintenanceGate: { findUnique },
      $transaction: (fn: (tx: unknown) => Promise<boolean>) =>
        fn({ systemMaintenanceGate: { findUnique: async () => ({ active: true }) } }),
    } as unknown as PrismaClient;
    const periodic = { db, shouldStop: () => false };
    const sweep = () => sweepExpiredScannerStaging({ storageRoot, periodic });
    vi.stubEnv('RESTORE_MODE', 'true');
    try {
      expect((await sweep()).reason).toBe('RESTORE_MODE_ACTIVE');
      expect(findUnique).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await sweep()).reason).toBe('BACKUP_GATE_CHECK_FAILED');
    expect((await sweep()).reason).toBe('BACKUP_MAINTENANCE_ACTIVE');
    expect((await sweep()).deletedJobCount).toBe(0);
    periodic.shouldStop = () => true;
    expect((await sweep()).deletedJobCount).toBe(0);
    expect(await readScannerJobRecord(job.jobId, { storageRoot })).toEqual(job);
  });

  it('preserves fn() result in withScannerFileLock finally when lock read hits transient FS errors', async () => {
    const locksDir = path.join(storageRoot, 'scanner-staging', 'locks');
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let insideFn = false;

    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const target = path.resolve(String(args[0]));
      if (insideFn && target.startsWith(path.resolve(locksDir)) && target.endsWith('.lock')) {
        throw makeErrno('ESTALE');
      }
      return await realLstat(...args);
    });

    const outcome = await withScannerFileLock(
      'transient-lock-finally-test',
      async () => {
        insideFn = true;
        return 'ok-value';
      },
      { storageRoot }
    );
    expect(outcome).toBe('ok-value');
  });

  it('returns { ok: false, code: SCANNER_STORAGE_BUSY } 503 envelope from remoteHelperErrorResponse', async () => {
    const res = remoteHelperErrorResponse(new ScannerTransientStorageError());
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.code).toBe('SCANNER_STORAGE_BUSY');
    expect(body.retryable).toBe(true);
  });
});
