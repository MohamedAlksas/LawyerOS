import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectDocumentMimeFromBytes } from '@/modules/documents/content-validator';
import { MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import {
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  SCANNER_DEFAULT_DPI,
  SCANNER_DEFAULT_PAPER_SIZE,
  ScannerAdapterError,
  type CapturedPageArtifact,
  type ScannerCaptureRequest,
  type ScannerCaptureResult,
  type ScannerColorMode,
  type ScannerDeviceAdapter,
  type ScannerDeviceCapabilities,
  type ScannerPaperSize,
  type ScannerSource,
} from './types';

const SUPPORTED_SOURCES: readonly ScannerSource[] = ['FLATBED', 'ADF'];
const SUPPORTED_COLOR_MODES: readonly ScannerColorMode[] = ['GRAYSCALE', 'COLOR', 'MONOCHROME'];
const SUPPORTED_DPIS: readonly number[] = [150, 200, 300];
const SUPPORTED_PAPER_SIZES: readonly ScannerPaperSize[] = ['A4'];
const MAX_STDIO_BYTES = 1024 * 1024;
const MAX_PAGE_DIMENSION = 16_384;
const DEFAULT_MATCH_FILTER = 'SP 3500SF';
const DEFAULT_CAPTURE_TIMEOUT_SEC = 90;
const DEFAULT_PROBE_TIMEOUT_SEC = 15;
const MAX_PROBE_TIMEOUT_SEC = 60;
const MAX_CAPTURE_TIMEOUT_SEC = 420;
const LARGE_ADF_MIN_PAGES = 11;
const LARGE_ADF_PER_PAGE_TIMEOUT_SEC = 15;
const DEFAULT_WATCHDOG_EXTRA_MS = 5_000;
const MATCH_FILTER_RE = /^[\x20-\x7e]{1,64}$/;
const WORKER_SHA256_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:\\/;
const WORKER_LOCKS_KEY = '__diwan_twain_worker_locks';

function getGlobalWorkerLocks(): Set<string> {
  const g = globalThis as typeof globalThis & {
    [WORKER_LOCKS_KEY]?: Set<string>;
  };
  if (!(g[WORKER_LOCKS_KEY] instanceof Set)) {
    g[WORKER_LOCKS_KEY] = new Set<string>();
  }
  return g[WORKER_LOCKS_KEY];
}

const ALLOWED_CHILD_ENV_KEYS = new Set([
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
  'PATH',
  'COMPUTERNAME',
]);

export interface TwainWorkerStreamLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

export interface TwainWorkerProcessHandle {
  readonly pid?: number;
  readonly stdout: TwainWorkerStreamLike | null;
  readonly stderr: TwainWorkerStreamLike | null;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type TwainWorkerSpawner = (
  command: string,
  args: string[],
  options: SpawnOptions
) => TwainWorkerProcessHandle;

export type TwainWorkerKiller = (pid: number) => void | Promise<void>;

export interface WindowsTwainRicohAdapterOptions {
  workerPath: string;
  expectedWorkerSha256?: string;
  matchFilter?: string;
  captureTimeoutSec?: number;
  probeTimeoutSec?: number;
  watchdogTimeoutMs?: number;
  tempBaseDir?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  spawner?: TwainWorkerSpawner;
  killTree?: TwainWorkerKiller;
}

interface ProbeWorkerSummary {
  ok?: boolean;
  mode?: string;
  driverAvailable?: boolean;
  online?: boolean;
  productName?: string | null;
  manufacturer?: string | null;
  supportsDuplex?: boolean;
  maxAdfSheets?: number;
  errorCode?: string | null;
  error?: string | null;
}

interface CaptureWorkerPage {
  pageIndex?: number;
  path?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  dpiX?: number;
  dpiY?: number;
  bytes?: number;
  sha256?: string;
  encoding?: string;
  quality?: number;
  components?: number;
  bitsPerComponent?: number;
  compressionAttempts?: number;
}

interface CaptureWorkerSummary {
  ok?: boolean;
  mode?: string;
  capturedPages?: number;
  timedOut?: boolean;
  statusCode?: number;
  conditionCode?: number;
  elapsedMs?: number;
  errorCode?: string | null;
  error?: string | null;
  pages?: CaptureWorkerPage[];
}

interface WorkerRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  watchdogTriggered: boolean;
  aborted: boolean;
  overflowed: boolean;
}

function clampTimeoutSec(value: number | undefined, fallback: number, maxSec: number): number {
  const candidate = value ?? fallback;
  if (!Number.isInteger(candidate) || candidate < 5 || candidate > maxSec) {
    return fallback;
  }
  return candidate;
}

function buildSanitizedChildEnv(
  sourceEnv: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val !== undefined && ALLOWED_CHILD_ENV_KEYS.has(key.toUpperCase())) {
      out[key] = val;
    }
  }
  return out as unknown as NodeJS.ProcessEnv;
}

function defaultKillTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  try {
    execFile(
      'taskkill.exe',
      ['/PID', String(pid), '/T', '/F'],
      { shell: false, windowsHide: true },
      () => {
        // Process may already have exited cleanly
      }
    );
  } catch {
    // Best-effort process-tree termination for hung driver threads
  }
}

function computeFileSha256Descriptor(fd: number): Buffer {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (true) {
    const bytesRead = fs.readSync(fd, buf, 0, buf.byteLength, position);
    if (bytesRead <= 0) break;
    hash.update(buf.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest();
}

function assertValidWorkerExecutable(
  workerPath: string,
  platform: NodeJS.Platform,
  expectedWorkerSha256?: string
): string {
  if (platform !== 'win32') {
    throw new ScannerAdapterError(
      'UNSUPPORTED_CAPABILITY',
      'محوّل Ricoh TWAIN (32-bit) متاح فقط على نظام Windows.',
      false
    );
  }

  const trimmed = typeof workerPath === 'string' ? workerPath.trim() : '';
  if (
    !trimmed ||
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    !(path.win32.isAbsolute(trimmed) || path.isAbsolute(trimmed)) ||
    !trimmed.toLowerCase().endsWith('.exe') ||
    (process.platform === 'win32' && !WINDOWS_DRIVE_ABS_RE.test(trimmed))
  ) {
    throw new ScannerAdapterError(
      'MISSING_DRIVER',
      'مسار أداة المسح الضوئي (DiwanTwainWorker.exe) غير صالح أو غير مضبوط.',
      false
    );
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(trimmed);
  } catch {
    throw new ScannerAdapterError(
      'MISSING_DRIVER',
      'أداة المسح الضوئي (DiwanTwainWorker.exe) غير موجودة في المسار المحدد.',
      false
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ScannerAdapterError(
      'MISSING_DRIVER',
      'مسار أداة المسح الضوئي غير مسموح به (يجب أن يكون ملفاً تنفيذياً عادياً وليس رابطاً رمزياً).',
      false
    );
  }

  const trimmedPin = (expectedWorkerSha256 ?? '').trim();
  if (trimmedPin) {
    if (!WORKER_SHA256_RE.test(trimmedPin)) {
      throw new ScannerAdapterError(
        'MISSING_DRIVER',
        'بصمة التحقق (SHA-256) المحددة لأداة المسح الضوئي غير صالحة.',
        false
      );
    }
    const openFlags =
      fs.constants.O_RDONLY |
      (process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
        ? fs.constants.O_NOFOLLOW
        : 0);
    let fd: number | null = null;
    try {
      fd = fs.openSync(trimmed, openFlags);
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile()) {
        throw new ScannerAdapterError(
          'MISSING_DRIVER',
          'مسار أداة المسح الضوئي يجب أن يشير إلى ملف تنفيذي عادي.',
          false
        );
      }
      if (stat.ino !== 0 && (fdStat.dev !== stat.dev || fdStat.ino !== stat.ino)) {
        throw new ScannerAdapterError(
          'MISSING_DRIVER',
          'تغيّر ملف أداة المسح الضوئي أثناء التحقق الأمني.',
          false
        );
      }
      const computed = computeFileSha256Descriptor(fd);
      const expected = Buffer.from(trimmedPin, 'hex');
      if (
        computed.byteLength !== expected.byteLength ||
        !crypto.timingSafeEqual(computed, expected)
      ) {
        throw new ScannerAdapterError(
          'MISSING_DRIVER',
          'بصمة أداة المسح الضوئي (SHA-256) لا تطابق القيمة المعتمدة.',
          false
        );
      }
    } catch (err) {
      if (err instanceof ScannerAdapterError) {
        throw err;
      }
      throw new ScannerAdapterError(
        'MISSING_DRIVER',
        'تعذر التحقق من بصمة أداة المسح الضوئي (SHA-256).',
        false
      );
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error on read descriptor
        }
      }
    }
  }

  return trimmed;
}

function parseLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

function isContainedInsideDir(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function readRegularFileNoFollow(filePath: string, platform: NodeJS.Platform): Buffer {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    throw new ScannerAdapterError(
      'CORRUPT_PAGE_BYTES',
      'تعذر الوصول إلى ملف الصفحة الصادر من أداة المسح.',
      false
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ScannerAdapterError(
      'CORRUPT_PAGE_BYTES',
      'تم رفض ملف صفحة غير عادي أو رابط رمزي صادر من أداة المسح.',
      false
    );
  }
  if (stat.size <= 0) {
    throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'أداة المسح أعادت صفحة فارغة.', false);
  }
  if (stat.size > MAX_DOCUMENT_BYTES) {
    throw new ScannerAdapterError(
      'OVERSIZED_PAGE',
      'حجم الصفحة الممسوحة يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
      false
    );
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
      ? fs.constants.O_NOFOLLOW
      : 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch {
    throw new ScannerAdapterError(
      'CORRUPT_PAGE_BYTES',
      'تعذر فتح ملف الصفحة الصادر من أداة المسح (قد يكون رابطاً رمزياً أو ملفاً غير متاح).',
      false
    );
  }
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new ScannerAdapterError(
        'CORRUPT_PAGE_BYTES',
        'تم رفض مسار صفحة غير عادي صادر من أداة المسح.',
        false
      );
    }
    if (stat.ino !== 0 && (fdStat.dev !== stat.dev || fdStat.ino !== stat.ino)) {
      throw new ScannerAdapterError(
        'CORRUPT_PAGE_BYTES',
        'تغيّر ملف الصفحة أثناء القراءة الأمنية.',
        false
      );
    }
    if (fdStat.size > MAX_DOCUMENT_BYTES) {
      throw new ScannerAdapterError(
        'OVERSIZED_PAGE',
        'حجم الصفحة الممسوحة يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
        false
      );
    }
    return fs.readFileSync(fd);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on read descriptor
    }
  }
}

function mapColorModeToWorker(colorMode: ScannerColorMode): 'gray' | 'color' | 'bw' {
  switch (colorMode) {
    case 'COLOR':
      return 'color';
    case 'MONOCHROME':
      return 'bw';
    default:
      return 'gray';
  }
}

function buildBaseCapabilities(online: boolean, driverAvailable: boolean): ScannerDeviceCapabilities {
  return {
    deviceId: 'ricoh-sp3500sf-twain32',
    displayName: 'Ricoh Aficio SP 3500SF (LAN TWAIN 32-bit)',
    model: 'Ricoh Aficio SP 3500SF',
    transport: 'TWAIN_32_VERIFIED',
    isSynthetic: false,
    online,
    driverAvailable,
    supportedSources: [...SUPPORTED_SOURCES],
    supportedColorModes: [...SUPPORTED_COLOR_MODES],
    supportedDpis: [...SUPPORTED_DPIS],
    supportedPaperSizes: [...SUPPORTED_PAPER_SIZES],
    supportsDuplex: false,
    maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
    defaultSource: 'FLATBED',
    defaultColorMode: 'GRAYSCALE',
    defaultDpi: SCANNER_DEFAULT_DPI,
    defaultPaperSize: SCANNER_DEFAULT_PAPER_SIZE,
  };
}

/**
 * Hardware adapter driving the user-level 32-bit Ricoh Aficio SP 3500SF TWAIN worker.
 * Enforces single-flight device locking, sanitized child env, strict temp-dir containment,
 * content/SHA-256 verification, and external watchdog PID termination (mitigating HW-10).
 */
export class WindowsTwainRicohAdapter implements ScannerDeviceAdapter {
  private readonly workerPath: string;
  private readonly workerLockKey: string;
  private readonly matchFilter: string;
  private readonly captureTimeoutSec: number;
  private readonly hasExplicitCaptureTimeout: boolean;
  private readonly probeTimeoutSec: number;
  private readonly watchdogTimeoutMsOverride?: number;
  private readonly tempBaseDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly sourceEnv: Record<string, string | undefined>;
  private readonly spawner: TwainWorkerSpawner;
  private readonly killTree: TwainWorkerKiller;

  constructor(options: WindowsTwainRicohAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.sourceEnv = options.env ?? (process.env as Record<string, string | undefined>);
    const expectedWorkerSha256 =
      options.expectedWorkerSha256 ?? this.sourceEnv.SCANNER_TWAIN_WORKER_SHA256;
    this.workerPath = assertValidWorkerExecutable(
      options.workerPath,
      this.platform,
      expectedWorkerSha256
    );
    this.workerLockKey = path.resolve(this.workerPath).toLowerCase();
    const rawMatchFilter = options.matchFilter ?? DEFAULT_MATCH_FILTER;
    const trimmedMatchFilter = typeof rawMatchFilter === 'string' ? rawMatchFilter.trim() : '';
    if (!MATCH_FILTER_RE.test(trimmedMatchFilter)) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'معرّف مطابقة الماسح الضوئي (matchFilter) غير صالح.',
        false
      );
    }
    this.matchFilter = trimmedMatchFilter;
    this.hasExplicitCaptureTimeout = options.captureTimeoutSec !== undefined;
    this.captureTimeoutSec = clampTimeoutSec(
      options.captureTimeoutSec,
      DEFAULT_CAPTURE_TIMEOUT_SEC,
      MAX_CAPTURE_TIMEOUT_SEC
    );
    this.probeTimeoutSec = clampTimeoutSec(
      options.probeTimeoutSec,
      DEFAULT_PROBE_TIMEOUT_SEC,
      MAX_PROBE_TIMEOUT_SEC
    );
    this.watchdogTimeoutMsOverride = options.watchdogTimeoutMs;
    this.tempBaseDir = options.tempBaseDir ?? os.tmpdir();
    this.spawner = options.spawner ?? ((cmd, args, opts) => spawn(cmd, args, opts));
    this.killTree = options.killTree ?? defaultKillTree;
  }

  private async runWorker(
    args: string[],
    timeoutSec: number,
    signal?: AbortSignal
  ): Promise<WorkerRunResult> {
    const watchdogMs =
      this.watchdogTimeoutMsOverride ?? timeoutSec * 1000 + DEFAULT_WATCHDOG_EXTRA_MS;
    const childEnv = buildSanitizedChildEnv(this.sourceEnv);

    return await new Promise<WorkerRunResult>((resolve, reject) => {
      let child: TwainWorkerProcessHandle;
      try {
        child = this.spawner(this.workerPath, args, {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv,
        });
      } catch {
        reject(
          new ScannerAdapterError(
            'MISSING_DRIVER',
            'تعذر تشغيل أداة المسح الضوئي (DiwanTwainWorker.exe).',
            false
          )
        );
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let settled = false;
      let killIssued = false;
      let watchdogTriggered = false;
      let aborted = false;
      let overflowed = false;

      const terminateChild = (): void => {
        if (killIssued) return;
        killIssued = true;
        try {
          child.kill();
        } catch {
          // Child may already be exiting
        }
        if (
          this.platform === 'win32' &&
          typeof child.pid === 'number' &&
          Number.isInteger(child.pid) &&
          child.pid > 0
        ) {
          try {
            void this.killTree(child.pid);
          } catch {
            // Best-effort process-tree cleanup
          }
        }
      };

      const onAbort = (): void => {
        aborted = true;
        terminateChild();
      };

      const watchdog = setTimeout(() => {
        watchdogTriggered = true;
        terminateChild();
      }, Math.max(50, watchdogMs));

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const cleanup = (): void => {
        clearTimeout(watchdog);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          watchdogTriggered,
          aborted,
          overflowed,
        });
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        stdoutLen += buf.byteLength;
        if (stdoutLen > MAX_STDIO_BYTES) {
          overflowed = true;
          terminateChild();
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        if (stderrLen < MAX_STDIO_BYTES) {
          const remaining = MAX_STDIO_BYTES - stderrLen;
          stderrChunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
          stderrLen += Math.min(buf.byteLength, remaining);
        }
      });

      child.once('error', () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new ScannerAdapterError(
            'MISSING_DRIVER',
            'تعذر تنفيذ أداة المسح الضوئي أو انقطع تشغيلها.',
            false
          )
        );
      });

      child.once('close', (code) => {
        finish(code);
      });
    });
  }

  async getCapabilities(): Promise<ScannerDeviceCapabilities> {
    const locks = getGlobalWorkerLocks();
    if (locks.has(this.workerLockKey)) {
      return buildBaseCapabilities(false, true);
    }

    locks.add(this.workerLockKey);
    try {
      const result = await this.runWorker(
        [
          '--mode',
          'probe',
          '--match',
          this.matchFilter,
          '--timeout-sec',
          String(this.probeTimeoutSec),
        ],
        this.probeTimeoutSec
      );

      if (result.watchdogTriggered || result.overflowed || result.aborted) {
        return buildBaseCapabilities(false, true);
      }

      const parsed = parseLastJsonLine(result.stdout) as ProbeWorkerSummary | null;
      if (!parsed) {
        return buildBaseCapabilities(false, false);
      }

      const driverAvailable = Boolean(parsed.driverAvailable);
      const online = Boolean(parsed.ok && parsed.online && driverAvailable);
      return buildBaseCapabilities(online, driverAvailable);
    } catch {
      return buildBaseCapabilities(false, false);
    } finally {
      locks.delete(this.workerLockKey);
    }
  }

  async capture(request: ScannerCaptureRequest): Promise<ScannerCaptureResult> {
    if (request.simulatedFault !== undefined) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'لا يمكن تفعيل أعطال المحاكي التجريبي مع الماسح الضوئي الفعلي.',
        false
      );
    }

    if (request.signal?.aborted) {
      throw new ScannerAdapterError('CANCELLED', 'تم إلغاء عملية المسح الضوئي.', false, 0);
    }

    if (request.duplex === true) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'جهاز Ricoh Aficio SP 3500SF لا يدعم المسح على الوجهين تلقائياً (CAP_DUPLEX=0).',
        false
      );
    }
    if (!SUPPORTED_SOURCES.includes(request.source)) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'مصدر المسح غير مدعوم.', false);
    }
    if (!SUPPORTED_COLOR_MODES.includes(request.colorMode)) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'وضع الألوان المطلوب غير مدعوم.', false);
    }
    if (!SUPPORTED_DPIS.includes(request.dpi)) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'دقة المسح المدعومة فعلياً هي 150 أو 200 أو 300 DPI فقط.',
        false
      );
    }
    if (request.paperSize !== 'A4') {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'المقاس المعتمد للمسح الفعلي حالياً هو A4 فقط.',
        false
      );
    }
    if (request.source === 'FLATBED' && request.pageCount !== 1) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        'الزجاج المسطح يمسح ورقة واحدة فقط في كل عملية.',
        false
      );
    }
    if (
      request.source === 'ADF' &&
      (!Number.isInteger(request.pageCount) ||
        request.pageCount < 1 ||
        request.pageCount > RICOH_SP3500SF_MAX_ADF_SHEETS)
    ) {
      throw new ScannerAdapterError(
        'UNSUPPORTED_CAPABILITY',
        `سعة المُغذّي التلقائي (ADF) هي من 1 إلى ${RICOH_SP3500SF_MAX_ADF_SHEETS} ورقة أحادية الوجه فقط.`,
        false
      );
    }

    const startPageNumber = request.startPageNumber ?? 1;
    if (!Number.isInteger(startPageNumber) || startPageNumber < 1) {
      throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', 'أرقام الصفحات غير صالحة.', false);
    }

    if (
      request.maxTotalBytes !== undefined &&
      (!Number.isFinite(request.maxTotalBytes) || request.maxTotalBytes <= 0)
    ) {
      throw new ScannerAdapterError(
        'OVERSIZED_PAGE',
        'حجم الصفحات الممسوحة يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
        false
      );
    }

    const rawBudget =
      request.maxTotalBytes !== undefined
        ? Math.floor(request.maxTotalBytes)
        : Math.max(1_048_576, MAX_DOCUMENT_BYTES - (2048 + request.pageCount * 768));
    const maxTotalBytes = Math.min(MAX_DOCUMENT_BYTES, Math.max(1_048_576, rawBudget));

    const locks = getGlobalWorkerLocks();
    if (locks.has(this.workerLockKey)) {
      throw new ScannerAdapterError(
        'DEVICE_OFFLINE',
        'الماسح الضوئي مشغول حالياً بعملية مسح أخرى. انتظر انتهاء العملية ثم أعد المحاولة.',
        true
      );
    }

    locks.add(this.workerLockKey);
    let tempDir: string | null = null;
    try {
      tempDir = fs.mkdtempSync(path.join(this.tempBaseDir, 'diwan-twain-'));
      if (this.platform !== 'win32') {
        try {
          fs.chmodSync(tempDir, 0o700);
        } catch {
          // Best-effort POSIX hardening
        }
      }
      const realTempDir = fs.realpathSync(tempDir);
      const captureTimeoutSec =
        !this.hasExplicitCaptureTimeout &&
        request.source === 'ADF' &&
        request.pageCount >= LARGE_ADF_MIN_PAGES
          ? Math.min(
              MAX_CAPTURE_TIMEOUT_SEC,
              Math.max(135, request.pageCount * LARGE_ADF_PER_PAGE_TIMEOUT_SEC)
            )
          : this.captureTimeoutSec;

      const args = [
        '--mode',
        'capture',
        '--match',
        this.matchFilter,
        '--source',
        request.source === 'ADF' ? 'adf' : 'flatbed',
        '--dpi',
        String(request.dpi),
        '--color',
        mapColorModeToWorker(request.colorMode),
        '--format',
        'auto',
        '--max-pages',
        String(request.pageCount),
        '--max-total-bytes',
        String(maxTotalBytes),
        '--timeout-sec',
        String(captureTimeoutSec),
        '--show-ui',
        'false',
        '--out-dir',
        tempDir,
      ];

      const runResult = await this.runWorker(args, captureTimeoutSec, request.signal);

      if (runResult.aborted) {
        throw new ScannerAdapterError('CANCELLED', 'تم إلغاء عملية المسح الضوئي.', false, 0);
      }
      if (runResult.overflowed) {
        throw new ScannerAdapterError(
          'DEVICE_OFFLINE',
          'أصدرت أداة المسح الضوئي مخرجات غير متوقعة. أعد المحاولة بعد التحقق من الجهاز.',
          false
        );
      }

      const summary = parseLastJsonLine(runResult.stdout) as CaptureWorkerSummary | null;

      if (runResult.watchdogTriggered || summary?.timedOut === true || runResult.exitCode === 124) {
        if (request.source === 'ADF') {
          throw new ScannerAdapterError(
            'DEVICE_OFFLINE',
            'انتهت مهلة المسح من المُغذّي التلقائي (ADF). تأكد من وضع الأوراق ومن اتصال الجهاز ثم أعد المحاولة.',
            true
          );
        }
        throw new ScannerAdapterError(
          'DEVICE_OFFLINE',
          'انتهت مهلة المسح الضوئي. تأكد من اتصال الجهاز وجاهزيته ثم أعد المحاولة.',
          true
        );
      }

      if (!summary) {
        throw new ScannerAdapterError(
          'DEVICE_OFFLINE',
          'لم تُرجع أداة المسح الضوئي نتيجة صالحة. تأكد من اتصال الجهاز ثم أعد المحاولة.',
          true
        );
      }

      if (!summary.ok || runResult.exitCode !== 0) {
        if (summary.errorCode === 'DEVICE_BUSY' || runResult.exitCode === 7) {
          throw new ScannerAdapterError(
            'DEVICE_OFFLINE',
            'الماسح الضوئي مشغول حالياً بعملية مسح أخرى. انتظر انتهاء العملية ثم أعد المحاولة.',
            true
          );
        }
        if (summary.errorCode === 'MISSING_DRIVER' || runResult.exitCode === 3) {
          throw new ScannerAdapterError(
            'MISSING_DRIVER',
            'تعريف الماسح الضوئي (Ricoh Network TWAIN 32-bit) غير متاح على هذا الجهاز.',
            false
          );
        }
        if (summary.errorCode === 'CANCELLED' || runResult.exitCode === 8) {
          throw new ScannerAdapterError('CANCELLED', 'تم إلغاء عملية المسح الضوئي.', false, 0);
        }
        if (summary.errorCode === 'UNSUPPORTED_CAPABILITY') {
          throw new ScannerAdapterError(
            'UNSUPPORTED_CAPABILITY',
            'الإعداد المطلوب غير مدعوم في جهاز Ricoh Aficio SP 3500SF.',
            false
          );
        }
        throw new ScannerAdapterError(
          'DEVICE_OFFLINE',
          'تعذر إتمام عملية المسح من جهاز Ricoh Aficio SP 3500SF. تأكد من اتصال الجهاز ووجود الأوراق ثم أعد المحاولة.',
          true
        );
      }

      const rawPages = Array.isArray(summary.pages) ? summary.pages : [];
      if (rawPages.length === 0) {
        throw new ScannerAdapterError(
          'DEVICE_OFFLINE',
          'لم يتم التقاط أي صفحة من الماسح الضوئي. تأكد من وضع الأوراق ثم أعد المحاولة.',
          true
        );
      }
      if (rawPages.length > request.pageCount) {
        throw new ScannerAdapterError(
          'CORRUPT_PAGE_BYTES',
          'أداة المسح الضوئي أعادت عدداً من الصفحات يتجاوز الحد المطلوب.',
          false
        );
      }

      const pages: CapturedPageArtifact[] = [];
      const seenPagePaths = new Set<string>();
      for (let i = 0; i < rawPages.length; i++) {
        const entry = rawPages[i]!;
        if (typeof entry.path !== 'string' || !entry.path.trim()) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'أداة المسح لم تُرجع مسار صفحة صالح.',
            false
          );
        }
        if (!isContainedInsideDir(tempDir, entry.path)) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'تم رفض مسار صفحة خارج المجلد المؤقت المعزول.',
            false
          );
        }

        let realPagePath: string;
        try {
          const leafStat = fs.lstatSync(entry.path);
          if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
            throw new ScannerAdapterError(
              'CORRUPT_PAGE_BYTES',
              'تم رفض ملف صفحة غير عادي أو رابط رمزي صادر من أداة المسح.',
              false
            );
          }
          const realParentDir = fs.realpathSync(path.dirname(entry.path));
          const realCandidate = path.join(realParentDir, path.basename(entry.path));
          if (!isContainedInsideDir(realTempDir, realCandidate)) {
            throw new ScannerAdapterError(
              'CORRUPT_PAGE_BYTES',
              'تم رفض مسار صفحة يتجاوز المجلد المؤقت الحقيقي.',
              false
            );
          }
          realPagePath = fs.realpathSync(entry.path);
        } catch (err) {
          if (err instanceof ScannerAdapterError) {
            throw err;
          }
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'تعذر التحقق من المسار الحقيقي لملف الصفحة.',
            false
          );
        }
        if (!isContainedInsideDir(realTempDir, realPagePath)) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'تم رفض مسار صفحة خارج المجلد المؤقت الحقيقي.',
            false
          );
        }
        const canonicalPageKey =
          this.platform === 'win32' ? realPagePath.toLowerCase() : realPagePath;
        if (seenPagePaths.has(canonicalPageKey)) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'أداة المسح الضوئي أعادت مسار صفحة مكرراً.',
            false
          );
        }
        seenPagePaths.add(canonicalPageKey);

        const bytes = readRegularFileNoFollow(realPagePath, this.platform);
        const detectedMime = detectDocumentMimeFromBytes(bytes);
        if (detectedMime !== 'image/png' && detectedMime !== 'image/jpeg') {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'محتوى الصفحة الممسوحة لا يطابق صورة PNG أو JPEG صالحة.',
            false
          );
        }
        if (entry.mimeType !== detectedMime) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'صيغة الصفحة المبلغ عنها لا تطابق توقيع الصورة الفعلي.',
            false
          );
        }

        const computedSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        if (
          typeof entry.sha256 !== 'string' ||
          entry.sha256.trim().toLowerCase() !== computedSha256
        ) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'بصمة SHA-256 للصفحة الممسوحة لا تطابق محتوى الملف.',
            false
          );
        }

        const widthPx =
          typeof entry.width === 'number' &&
          Number.isInteger(entry.width) &&
          entry.width > 0 &&
          entry.width <= MAX_PAGE_DIMENSION
            ? entry.width
            : 0;
        const heightPx =
          typeof entry.height === 'number' &&
          Number.isInteger(entry.height) &&
          entry.height > 0 &&
          entry.height <= MAX_PAGE_DIMENSION
            ? entry.height
            : 0;
        if (widthPx === 0 || heightPx === 0) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'أبعاد الصفحة الممسوحة غير صالحة.',
            false
          );
        }

        const pageNumber = startPageNumber + i;
        pages.push({
          pageNumber,
          mimeType: detectedMime,
          bytes,
          widthPx,
          heightPx,
          dpi: request.dpi,
          colorMode: request.colorMode,
          source: request.source,
          sha256: computedSha256,
        });

        request.onProgress?.({
          capturedCount: pages.length,
          expectedCount: request.pageCount,
          currentPageNumber: pageNumber,
        });
      }

      return {
        pages,
        warnings: [],
        device: buildBaseCapabilities(true, true),
      };
    } finally {
      locks.delete(this.workerLockKey);
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          console.warn(
            '[scanner] Failed to clean up temporary TWAIN capture directory after retries.'
          );
        }
      }
    }
  }
}