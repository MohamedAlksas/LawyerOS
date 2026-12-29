import fs from 'node:fs';
import path from 'node:path';
import { ScannerAdapterError, type ScannerRuntimePolicy } from './types';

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

function isValidWorkerExecutablePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    !(path.win32.isAbsolute(trimmed) || path.isAbsolute(trimmed)) ||
    !trimmed.toLowerCase().endsWith('.exe')
  ) {
    return false;
  }
  try {
    const stat = fs.lstatSync(trimmed);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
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

    if (
      effectivePlatform === 'win32' &&
      hardwareVerified === 'true' &&
      isValidWorkerExecutablePath(workerPath)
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