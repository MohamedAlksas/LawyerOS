import { resolveScannerRuntimePolicy, type ScannerRuntimePolicyOptions } from './release-guard';
import { SyntheticRicohSimulatorAdapter } from './synthetic-simulator-adapter';
import { WindowsTwainRicohAdapter } from './windows-twain-adapter';
import {
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  SCANNER_DEFAULT_DPI,
  SCANNER_DEFAULT_PAPER_SIZE,
  ScannerAdapterError,
  type ScannerCaptureRequest,
  type ScannerCaptureResult,
  type ScannerDeviceAdapter,
  type ScannerDeviceCapabilities,
  type ScannerRuntimePolicy,
} from './types';

function buildDisabledCapabilities(): ScannerDeviceCapabilities {
  return {
    deviceId: 'unverified-ricoh-sp3500sf',
    displayName: 'Ricoh Aficio SP 3500SF (غير موثق بعد)',
    model: 'Ricoh Aficio SP 3500SF',
    transport: 'NONE',
    isSynthetic: false,
    online: false,
    driverAvailable: false,
    supportedSources: ['FLATBED', 'ADF'],
    supportedColorModes: ['COLOR', 'GRAYSCALE', 'MONOCHROME'],
    supportedDpis: [150, 200, 300, 600],
    supportedPaperSizes: ['A4', 'LETTER', 'LEGAL'],
    supportsDuplex: false,
    maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
    defaultSource: 'FLATBED',
    defaultColorMode: 'GRAYSCALE',
    defaultDpi: SCANNER_DEFAULT_DPI,
    defaultPaperSize: SCANNER_DEFAULT_PAPER_SIZE,
  };
}

export class DisabledScannerAdapter implements ScannerDeviceAdapter {
  private readonly messageAr: string;

  constructor(
    messageAr = 'الماسح الضوئي الفعلي (Ricoh Aficio SP 3500SF) غير متصل أو لم يتم التحقق من توافقه الميداني بعد.'
  ) {
    this.messageAr = messageAr;
  }

  async getCapabilities(): Promise<ScannerDeviceCapabilities> {
    return buildDisabledCapabilities();
  }

  async capture(request: ScannerCaptureRequest): Promise<ScannerCaptureResult> {
    void request;
    throw new ScannerAdapterError('DEVICE_OFFLINE', this.messageAr, false);
  }
}

export class RemoteWindowsHelperStubAdapter implements ScannerDeviceAdapter {
  private readonly messageAr: string;

  constructor(
    messageAr = 'يُنفّذ المسح عبر برنامج كمبيوتر المكتب (Windows) المقترن بشكل غير متزامن. يجب أن يكون كمبيوتر المكتب مفتوحاً ومتصلاً.'
  ) {
    this.messageAr = messageAr;
  }

  async getCapabilities(): Promise<ScannerDeviceCapabilities> {
    return {
      deviceId: 'remote-windows-helper-ricoh-sp3500sf',
      displayName: 'Ricoh Aficio SP 3500SF (عبر برنامج كمبيوتر المكتب — Windows)',
      model: 'Ricoh Aficio SP 3500SF',
      transport: 'REMOTE_WINDOWS_HELPER',
      isSynthetic: false,
      online: false,
      driverAvailable: false,
      supportedSources: ['FLATBED', 'ADF'],
      supportedColorModes: ['GRAYSCALE', 'COLOR', 'MONOCHROME'],
      supportedDpis: [150, 200, 300],
      supportedPaperSizes: ['A4'],
      supportsDuplex: false,
      maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
      defaultSource: 'FLATBED',
      defaultColorMode: 'GRAYSCALE',
      defaultDpi: SCANNER_DEFAULT_DPI,
      defaultPaperSize: SCANNER_DEFAULT_PAPER_SIZE,
      helperOnline: false,
      helperLabel: null,
      helperLastHeartbeatAt: null,
      helperVersion: null,
      protocolVersion: null,
      requiresWindowsPcOnline: true,
    };
  }

  async capture(request: ScannerCaptureRequest): Promise<ScannerCaptureResult> {
    void request;
    throw new ScannerAdapterError('UNSUPPORTED_CAPABILITY', this.messageAr, false);
  }
}

export function createConfiguredScannerAdapter(
  policy?: ScannerRuntimePolicy,
  options?: ScannerRuntimePolicyOptions & { batchLabel?: string }
): ScannerDeviceAdapter {
  const effectivePolicy = policy ?? resolveScannerRuntimePolicy(options);

  if (
    effectivePolicy.enabled &&
    effectivePolicy.mode === 'simulator' &&
    effectivePolicy.isSyntheticSimulator &&
    !effectivePolicy.simulatorForbidden
  ) {
    return new SyntheticRicohSimulatorAdapter({
      nodeEnvOverride: options?.nodeEnvOverride,
      env: options?.env,
      batchLabel: options?.batchLabel,
    });
  }

  if (
    effectivePolicy.enabled &&
    effectivePolicy.mode === 'ricoh_twain_helper' &&
    !effectivePolicy.isSyntheticSimulator
  ) {
    const envMap = options?.env ?? (process.env as Record<string, string | undefined>);
    const workerPath = (
      options?.workerPathOverride ?? envMap.SCANNER_TWAIN_WORKER_PATH ?? ''
    ).trim();
    return new WindowsTwainRicohAdapter({
      workerPath,
      platform: options?.platformOverride,
      env: envMap,
    });
  }

  if (
    effectivePolicy.enabled &&
    effectivePolicy.mode === 'remote_windows_helper' &&
    !effectivePolicy.isSyntheticSimulator
  ) {
    return new RemoteWindowsHelperStubAdapter(effectivePolicy.messageAr);
  }

  return new DisabledScannerAdapter(effectivePolicy.messageAr);
}