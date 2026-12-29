export type ScannerSource = 'FLATBED' | 'ADF';

export type ScannerColorMode = 'COLOR' | 'GRAYSCALE' | 'MONOCHROME';

export type ScannerPaperSize = 'A4' | 'LETTER' | 'LEGAL';

export type ScannerRotation = 0 | 90 | 180 | 270;

export type ScannerAdapterMode =
  | 'disabled'
  | 'simulator'
  | 'hardware_unverified'
  | 'ricoh_lan'
  | 'ricoh_twain_helper'
  | 'remote_windows_helper';

export type ScannerRuntimeReasonCode =
  | 'HARDWARE_UNVERIFIED'
  | 'SIMULATOR_FORBIDDEN_IN_RELEASE'
  | 'SIMULATOR_ACTIVE'
  | 'RICOH_TWAIN_HELPER_ACTIVE'
  | 'REMOTE_WINDOWS_HELPER_ACTIVE'
  | 'ADAPTER_DISABLED';

export type ScannerFaultCode =
  | 'DEVICE_OFFLINE'
  | 'MISSING_DRIVER'
  | 'UNPAIRED_DEVICE'
  | 'PAPER_JAM'
  | 'DISCONNECT_DURING_TRANSFER'
  | 'MISSING_PAGE_DROP'
  | 'OVERSIZED_PAGE'
  | 'CORRUPT_PAGE_BYTES'
  | 'UNSUPPORTED_CAPABILITY'
  | 'CANCELLED'
  | 'UNSUPPORTED_BROWSER';

export interface ScannerRuntimePolicy {
  enabled: boolean;
  mode: 'disabled' | 'simulator' | 'ricoh_twain_helper' | 'remote_windows_helper';
  requestedMode: string;
  isSyntheticSimulator: boolean;
  simulatorForbidden: boolean;
  reasonCode: ScannerRuntimeReasonCode;
  messageAr: string;
}

export interface ScannerDeviceCapabilities {
  deviceId: string;
  displayName: string;
  model: string;
  transport:
    | 'SIMULATOR'
    | 'NONE'
    | 'LAN_UNVERIFIED'
    | 'TWAIN_32_UNVERIFIED'
    | 'TWAIN_32_VERIFIED'
    | 'REMOTE_WINDOWS_HELPER';
  isSynthetic: boolean;
  online: boolean;
  driverAvailable: boolean;
  supportedSources: ScannerSource[];
  supportedColorModes: ScannerColorMode[];
  supportedDpis: number[];
  supportedPaperSizes: ScannerPaperSize[];
  supportsDuplex: boolean;
  maxAdfSheets: number;
  defaultSource: ScannerSource;
  defaultColorMode: ScannerColorMode;
  defaultDpi: number;
  defaultPaperSize: ScannerPaperSize;
  helperOnline?: boolean;
  helperLabel?: string | null;
  helperLastHeartbeatAt?: string | null;
  helperVersion?: string | null;
  protocolVersion?: number | null;
  requiresWindowsPcOnline?: boolean;
}

export interface ScannerCaptureProgress {
  capturedCount: number;
  expectedCount: number;
  currentPageNumber: number;
}

export interface ScannerCaptureRequest {
  source: ScannerSource;
  colorMode: ScannerColorMode;
  dpi: number;
  paperSize: ScannerPaperSize;
  duplex?: boolean;
  pageCount: number;
  startPageNumber?: number;
  totalExpectedPages?: number;
  maxTotalBytes?: number;
  simulatedFault?: ScannerFaultCode;
  signal?: AbortSignal;
  onProgress?: (progress: ScannerCaptureProgress) => void;
}

export interface CapturedPageArtifact {
  pageNumber: number;
  mimeType: 'image/png' | 'image/jpeg';
  bytes: Buffer;
  widthPx: number;
  heightPx: number;
  dpi: number;
  colorMode: ScannerColorMode;
  source: ScannerSource;
  sha256: string;
}

export interface ScannerCaptureWarning {
  code: ScannerFaultCode;
  messageAr: string;
  missingPageNumbers?: number[];
}

export interface ScannerCaptureResult {
  pages: CapturedPageArtifact[];
  warnings: ScannerCaptureWarning[];
  device: ScannerDeviceCapabilities;
}

export class ScannerAdapterError extends Error {
  public readonly code: ScannerFaultCode;
  public readonly retryable: boolean;
  public readonly messageAr: string;
  public readonly capturedBeforeError?: number;

  constructor(
    code: ScannerFaultCode,
    messageAr: string,
    retryable = false,
    capturedBeforeError?: number
  ) {
    super(messageAr);
    this.name = 'ScannerAdapterError';
    this.code = code;
    this.retryable = retryable;
    this.messageAr = messageAr;
    this.capturedBeforeError = capturedBeforeError;
  }
}

export interface ScannerDeviceAdapter {
  getCapabilities(): Promise<ScannerDeviceCapabilities>;
  capture(request: ScannerCaptureRequest): Promise<ScannerCaptureResult>;
}

/** Ricoh Aficio SP 3500SF official simplex ADF sheet capacity (do not confuse with SP 3510SF 50-sheet ARDF). */
export const RICOH_SP3500SF_MAX_ADF_SHEETS = 35;

export const SCANNER_DEFAULT_DPI = 300;

export const SCANNER_DEFAULT_PAPER_SIZE: ScannerPaperSize = 'A4';

export const MAX_SCAN_PAGES_PER_JOB = 50;