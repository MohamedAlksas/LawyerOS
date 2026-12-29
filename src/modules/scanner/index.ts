export {
  MAX_SCAN_PAGES_PER_JOB,
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  SCANNER_DEFAULT_DPI,
  SCANNER_DEFAULT_PAPER_SIZE,
  ScannerAdapterError,
  type CapturedPageArtifact,
  type ScannerAdapterMode,
  type ScannerCaptureProgress,
  type ScannerCaptureRequest,
  type ScannerCaptureResult,
  type ScannerCaptureWarning,
  type ScannerColorMode,
  type ScannerDeviceAdapter,
  type ScannerDeviceCapabilities,
  type ScannerFaultCode,
  type ScannerPaperSize,
  type ScannerRotation,
  type ScannerRuntimePolicy,
  type ScannerRuntimeReasonCode,
  type ScannerSource,
} from './types';

export {
  assertSimulatorAllowed,
  getRuntimeNodeEnv,
  isReleaseRuntime,
  resolveScannerRuntimePolicy,
  type ScannerRuntimePolicyOptions,
} from './release-guard';

export {
  DisabledScannerAdapter,
  createConfiguredScannerAdapter,
} from './disabled-adapter';

export {
  padValidPngToSize,
  renderSyntheticSheetPng,
  type SyntheticSheetRenderOptions,
} from './synthetic-sheet-renderer';

export {
  SyntheticRicohSimulatorAdapter,
  type SyntheticRicohSimulatorOptions,
} from './synthetic-simulator-adapter';

export {
  WindowsTwainRicohAdapter,
  type TwainWorkerKiller,
  type TwainWorkerProcessHandle,
  type TwainWorkerSpawner,
  type TwainWorkerStreamLike,
  type WindowsTwainRicohAdapterOptions,
} from './windows-twain-adapter';

export {
  assembleScannedPagesToPdfFile,
  inspectAssembledPdfStructure,
  type AssembleScannedPagesOptions,
  type AssembledPdfResult,
  type InspectedPdfStructure,
  type PdfPageInput,
} from './pdf-assembler';

export {
  DEFAULT_EPHEMERAL_GRANT_TTL_MS,
  EPHEMERAL_GRANT_HKDF_INFO,
  MAX_EPHEMERAL_GRANT_TTL_MS,
  SCANNER_HELPER_BRIDGE_POLICY,
  generatePairingSecretHash,
  mintEphemeralScanGrant,
  verifyEphemeralScanGrant,
  verifyPairingCode,
  type MintEphemeralScanGrantInput,
  type MintedEphemeralScanGrant,
  type ScannerEphemeralGrantPayload,
  type ScannerHelperBridgeContract,
  type ScannerPairingRecord,
  type ScannerPairingStatus,
  type VerifyEphemeralScanGrantExpected,
  type VerifyEphemeralScanGrantResult,
} from './pairing-contract';