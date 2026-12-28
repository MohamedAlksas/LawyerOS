import { resolveScannerRuntimePolicy } from './release-guard';
import { SyntheticRicohSimulatorAdapter } from './synthetic-simulator-adapter';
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

export function createConfiguredScannerAdapter(
  policy?: ScannerRuntimePolicy,
  options?: {
    nodeEnvOverride?: string;
    env?: Record<string, string | undefined>;
    batchLabel?: string;
  }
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

  return new DisabledScannerAdapter(effectivePolicy.messageAr);
}