import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateRemoteBridgeOrigin } from './remote-bridge-contract';
import { ScannerAdapterError, type ScannerRuntimePolicy } from './types';

const WORKER_SHA256_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:\\/;

const HARDWARE_UNVERIFIED_MODES = new Set([
  'hardware_unverified',
  'ricoh_lan',
  'ricoh_twain_helper',
]);

/**
 * Reads process environment variables dynamically via indirect indexing so
 * Next.js / Webpack / Turbopack build-time DefinePlugin cannot inline NODE_ENV.
 */
function readRuntimeEnv(key: string): string | undefined {
  const env = process.env as Record<string, string | undefined>;
  return env[key];
}

export function getRuntimeNodeEnv(): string {
  return (readRuntimeEnv('NODE_ENV') ?? '').trim().toLowerCase();
}

/**
 * Fail-closed release runtime check: returns true for 'production' and for any
 * unset or unrecognized NODE_ENV value (only 'test' and 'development' return false).
 */
export function isReleaseRuntime(nodeEnvOverride?: string): boolean {
  const nodeEnv = (nodeEnvOverride ?? getRuntimeNodeEnv()).trim().toLowerCase();
  return nodeEnv === 'production' || (nodeEnv !== 'test' && nodeEnv !== 'development');
}

export interface ScannerRuntimePolicyOptions {
  env?: Record<string, string | undefined>;
  nodeEnvOverride?: string;
  adapterModeOverride?: string;
  platformOverride?: NodeJS.Platform;
  workerPathOverride?: string;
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

function isValidWorkerExecutablePath(
  rawPath: string,
  expectedSha256?: string
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return false;
  }
  if (
    !(path.win32.isAbsolute(trimmed) || path.isAbsolute(trimmed)) ||
    !trimmed.toLowerCase().endsWith('.exe')
  ) {
    return false;
  }
  if (process.platform === 'win32' && !WINDOWS_DRIVE_ABS_RE.test(trimmed)) {
    return false;
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(trimmed);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return false;
  }

  const trimmedPin = (expectedSha256 ?? '').trim();
  if (!trimmedPin) {
    return true;
  }
  if (!WORKER_SHA256_RE.test(trimmedPin)) {
    return false;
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
      return false;
    }
    if (stat.ino !== 0 && (fdStat.dev !== stat.dev || fdStat.ino !== stat.ino)) {
      return false;
    }
    const computed = computeFileSha256Descriptor(fd);
    const expected = Buffer.from(trimmedPin, 'hex');
    return computed.byteLength === expected.byteLength && crypto.timingSafeEqual(computed, expected);
  } catch {
    return false;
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

export function resolveScannerRuntimePolicy(
  options?: ScannerRuntimePolicyOptions
): ScannerRuntimePolicy {
  const rawNodeEnv =
    options?.nodeEnvOverride ??
    (options?.env ? options.env.NODE_ENV : readRuntimeEnv('NODE_ENV')) ??
    '';
  const effectiveNodeEnv = rawNodeEnv.trim().toLowerCase();

  const rawRequestedMode =
    options?.adapterModeOverride ??
    (options?.env ? options.env.SCANNER_ADAPTER_MODE : readRuntimeEnv('SCANNER_ADAPTER_MODE')) ??
    'disabled';
  const requestedMode = rawRequestedMode.trim().toLowerCase() || 'disabled';

  if (requestedMode === 'remote_windows_helper') {
    const remoteEnabled = (
      (options?.env
        ? options.env.SCANNER_REMOTE_HELPER_ENABLED
        : readRuntimeEnv('SCANNER_REMOTE_HELPER_ENABLED')) ?? ''
    )
      .trim()
      .toLowerCase();
    const rawOrigin =
      (options?.env ? options.env.BETTER_AUTH_URL : readRuntimeEnv('BETTER_AUTH_URL')) ?? '';

    if (
      remoteEnabled === 'true' &&
      validateRemoteBridgeOrigin(rawOrigin, isReleaseRuntime(effectiveNodeEnv)) !== null
    ) {
      return {
        enabled: true,
        mode: 'remote_windows_helper',
        requestedMode,
        isSyntheticSimulator: false,
        simulatorForbidden: false,
        reasonCode: 'REMOTE_WINDOWS_HELPER_ACTIVE',
        messageAr:
          'وضع ربط برنامج المسح على كمبيوتر المكتب (Windows) مفعّل — يجب أن يكون الكمبيوتر المقترن مفتوحاً ومتصلاً لإجراء المسح.',
      };
    }

    return {
      enabled: false,
      mode: 'disabled',
      requestedMode,
      isSyntheticSimulator: false,
      simulatorForbidden: false,
      reasonCode: 'HARDWARE_UNVERIFIED',
      messageAr:
        'تم إبقاء ربط برنامج المسح البعيد على Windows متوقفاً لعدم تفعيله صراحة أو لعدم أمان عنوان الخادم.',
    };
  }

  if (requestedMode === 'ricoh_twain_helper') {
    const effectivePlatform = options?.platformOverride ?? process.platform;
    const hardwareVerified = (
      (options?.env
        ? options.env.SCANNER_HARDWARE_VERIFIED
        : readRuntimeEnv('SCANNER_HARDWARE_VERIFIED')) ?? ''
    )
      .trim()
      .toLowerCase();
    const workerPath = (
      options?.workerPathOverride ??
      (options?.env
        ? options.env.SCANNER_TWAIN_WORKER_PATH
        : readRuntimeEnv('SCANNER_TWAIN_WORKER_PATH')) ??
      ''
    ).trim();
    const expectedWorkerSha256 = (
      (options?.env
        ? options.env.SCANNER_TWAIN_WORKER_SHA256
        : readRuntimeEnv('SCANNER_TWAIN_WORKER_SHA256')) ?? ''
    ).trim();

    if (
      effectivePlatform === 'win32' &&
      hardwareVerified === 'true' &&
      isValidWorkerExecutablePath(workerPath, expectedWorkerSha256)
    ) {
      return {
        enabled: true,
        mode: 'ricoh_twain_helper',
        requestedMode,
        isSyntheticSimulator: false,
        simulatorForbidden: false,
        reasonCode: 'RICOH_TWAIN_HELPER_ACTIVE',
        messageAr:
          'تم تفعيل المسح المباشر عبر أداة Ricoh Aficio SP 3500SF المحلية (TWAIN 32-bit).',
      };
    }

    return {
      enabled: false,
      mode: 'disabled',
      requestedMode,
      isSyntheticSimulator: false,
      simulatorForbidden: false,
      reasonCode: 'HARDWARE_UNVERIFIED',
      messageAr:
        'تم إبقاء المسح المباشر عبر TWAIN متوقفاً لعدم اكتمال شروط التحقق الميداني أو غياب مسار الأداة المعتمدة على Windows.',
    };
  }

  if (isReleaseRuntime(effectiveNodeEnv)) {
    if (requestedMode === 'simulator') {
      return {
        enabled: false,
        mode: 'disabled',
        requestedMode,
        isSyntheticSimulator: false,
        simulatorForbidden: true,
        reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
        messageAr:
          'تم إيقاف محاكي الماسح الضوئي التجريبي لأنه ممنوع في بيئة التشغيل الفعلية.',
      };
    }

    return {
      enabled: false,
      mode: 'disabled',
      requestedMode,
      isSyntheticSimulator: false,
      simulatorForbidden: false,
      reasonCode: 'HARDWARE_UNVERIFIED',
      messageAr:
        'ميزة المسح المباشر غير مفعّلة بعد لأن جهاز Ricoh Aficio SP 3500SF لم يُختبر ميدانياً حتى الآن.',
    };
  }

  if (requestedMode === 'simulator') {
    if (effectiveNodeEnv === 'test') {
      return {
        enabled: true,
        mode: 'simulator',
        requestedMode,
        isSyntheticSimulator: true,
        simulatorForbidden: false,
        reasonCode: 'SIMULATOR_ACTIVE',
        messageAr:
          'وضع المحاكي التجريبي مفعّل (بيانات اختبار وهمية فقط — لا يمثل جهازاً فعلياً).',
      };
    }

    return {
      enabled: false,
      mode: 'disabled',
      requestedMode,
      isSyntheticSimulator: false,
      simulatorForbidden: true,
      reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
      messageAr:
        'محاكي الماسح الضوئي مسموح به فقط في بيئة الاختبار المعزولة (NODE_ENV=test).',
    };
  }

  if (HARDWARE_UNVERIFIED_MODES.has(requestedMode)) {
    return {
      enabled: false,
      mode: 'disabled',
      requestedMode,
      isSyntheticSimulator: false,
      simulatorForbidden: false,
      reasonCode: 'HARDWARE_UNVERIFIED',
      messageAr:
        'تم إبقاء المسح المباشر متوقفاً لحين إتمام الاختبار الفعلي لجهاز Ricoh Aficio SP 3500SF.',
    };
  }

  return {
    enabled: false,
    mode: 'disabled',
    requestedMode,
    isSyntheticSimulator: false,
    simulatorForbidden: false,
    reasonCode: 'ADAPTER_DISABLED',
    messageAr: 'محوّل الماسح الضوئي معطّل حالياً وفق إعدادات التشغيل.',
  };
}

export function assertSimulatorAllowed(options?: {
  nodeEnvOverride?: string;
  env?: Record<string, string | undefined>;
}): void {
  const rawNodeEnv =
    options?.nodeEnvOverride ??
    (options?.env ? options.env.NODE_ENV : readRuntimeEnv('NODE_ENV')) ??
    '';
  const effectiveNodeEnv = rawNodeEnv.trim().toLowerCase();

  if (isReleaseRuntime(effectiveNodeEnv) || effectiveNodeEnv !== 'test') {
    throw new ScannerAdapterError(
      'UNSUPPORTED_CAPABILITY',
      'محاكي الماسح الضوئي التجريبي مسموح به فقط في بيئة الاختبار المعزولة (NODE_ENV=test) وممنوع خارجها.',
      false
    );
  }
}