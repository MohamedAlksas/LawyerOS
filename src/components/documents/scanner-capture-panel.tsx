'use client';

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  MAX_DOCUMENT_BYTES,
  UNSCANNED_POLICY_DETAIL_AR,
  UNSCANNED_POLICY_NOTICE_AR,
  type DocumentDTO,
  type DocumentOriginalPresence,
  type DocumentSensitivity,
  type DocumentType,
  type DuplicateChecksumMatchDTO,
} from '@/modules/documents/document-types';
import {
  MAX_SCAN_PAGES_PER_JOB,
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  type FinalizeScanJobResultDTO,
  type ScannerColorMode,
  type ScannerDeviceCapabilities,
  type ScannerJobDTO,
  type ScannerPageDTO,
  type ScannerPaperSize,
  type ScannerSource,
  type ScannerStatusDTO,
  type ScannerUiConfig,
} from '@/modules/documents/scanner-types';
import { generateClientRequestId } from '@/components/matters/matter-ui-types';
import { normalizeArabicDigits } from '@/lib/normalization';
import { GuardedLink as Link, useLeaveGuard } from '@/components/navigation-guard';
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconDocument,
  IconInfo,
  IconRefresh,
  IconTrash,
  IconWarning,
} from '@/components/stitch-icons';
import {
  DOCUMENT_TYPE_LABELS_AR,
  DOCUMENT_TYPE_OPTIONS,
  ORIGINAL_PRESENCE_OPTIONS,
  SENSITIVITY_OPTIONS,
  formatCairoInstantArabic,
} from './document-ui-helpers';
import {
  LIVE_SCANNER_JOB_STATES,
  REMOTE_ACTIVE_JOB_STATES,
  REMOTE_PC_REQUIRED_NOTE_AR,
  SCANNER_CARD_CLASS,
  SCANNER_COLOR_MODE_LABELS_AR,
  SCANNER_DANGER_BUTTON_CLASS,
  SCANNER_INPUT_CLASS,
  SCANNER_JOB_STATE_LABELS_AR,
  SCANNER_MESSAGE_CLASS,
  SCANNER_PAPER_SIZE_LABELS_AR,
  SCANNER_PRIMARY_BUTTON_CLASS,
  SCANNER_SECONDARY_BUTTON_CLASS,
  SCANNER_SOURCE_LABELS_AR,
  formatBytesLtr,
  getFaultGuidanceAr,
  getRemoteHelperStatusMeta,
  getRemoteProgressMessageAr,
  isLikelyAuthExpired,
  toArabicDigits,
} from './scanner-ui-helpers';

export interface ScannerProceedingOption {
  id: string;
  label: string;
}

export interface ScannerCapturePanelProps {
  matterId: string;
  matterFileCode: string;
  matterTitle: string;
  proceedings: ScannerProceedingOption[];
  defaultProceedingId?: string | null;
  scannerUiConfig: ScannerUiConfig;
  canWriteDocuments: boolean;
  onDocumentFinalized: (doc: DocumentDTO) => void;
  onClose?: () => void;
}

interface ScannerApiFailureBody {
  success: false;
  code?: string;
  faultCode?: string;
  error?: string;
  retryable?: boolean;
  capturedBeforeError?: number;
  fieldErrors?: Record<string, string>;
  existingDocuments?: DuplicateChecksumMatchDTO[];
}

type ScannerApiResponse<T> = { success: true; data: T } | ScannerApiFailureBody;

interface PanelErrorState {
  code?: string;
  faultCode?: string;
  messageAr: string;
  guidanceAr?: string;
  retryable: boolean;
  needsJobRefresh?: boolean;
  isAuthExpired?: boolean;
  isUncertainFinalize?: boolean;
  lastFailedOperation?:
    | 'status'
    | 'pair'
    | 'unpair'
    | 'remote_challenge'
    | 'remote_confirm'
    | 'capture'
    | 'mutate'
    | 'finalize';
}

interface RemoteChallengeCreatedDTO {
  challengeId: string;
  pairingCode: string;
  expiresAt: string;
}

const emptySubscribe = () => () => {};
const getClientBrowserSupport = () =>
  typeof fetch === 'function' && typeof AbortController === 'function';

function ScannerDeviceIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 7V5a1 1 0 011-1h14a1 1 0 011 1v2" />
      <rect x="3" y="9" width="18" height="10" rx="2" />
      <line x1="7" y1="14" x2="17" y2="14" />
      <circle cx="17" cy="12" r="0.6" fill="currentColor" />
    </svg>
  );
}

function RotateCwIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 11-2.12-9.36L23 10" />
    </svg>
  );
}

function pickSafePaperSize(
  device: ScannerDeviceCapabilities,
  source: ScannerSource,
  preferred?: ScannerPaperSize
): ScannerPaperSize {
  const allowed = device.supportedPaperSizes.filter((size) =>
    source === 'FLATBED' ? size !== 'LEGAL' : true
  );
  if (preferred && allowed.includes(preferred)) return preferred;
  if (allowed.includes('A4')) return 'A4';
  if (allowed.includes(device.defaultPaperSize)) return device.defaultPaperSize;
  return allowed[0] ?? 'A4';
}

function notifyAuthExpired(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('lawoffice:recheck-session'));
  }
}

export function ScannerCapturePanel({
  matterId,
  matterFileCode,
  matterTitle,
  proceedings,
  defaultProceedingId = null,
  scannerUiConfig,
  canWriteDocuments,
  onDocumentFinalized,
  onClose,
}: ScannerCapturePanelProps) {
  const browserSupported = useSyncExternalStore(
    emptySubscribe,
    getClientBrowserSupport,
    () => true
  );

  const canInitializeHardware =
    scannerUiConfig.enabled && canWriteDocuments && browserSupported;

  const [status, setStatus] = useState<ScannerStatusDTO | null>(null);
  const [statusLoading, setStatusLoading] = useState<boolean>(canInitializeHardware);
  const [statusError, setStatusError] = useState<PanelErrorState | null>(null);
  const [pairingCode, setPairingCode] = useState<string>('');
  const [isPairing, setIsPairing] = useState<boolean>(false);
  const [remoteOneTimePairingCode, setRemoteOneTimePairingCode] = useState<string | null>(null);
  const [remoteChallengeExpiresAt, setRemoteChallengeExpiresAt] = useState<string | null>(null);
  const [remoteDeviceLabelInput, setRemoteDeviceLabelInput] = useState<string>('');
  const [isRemotePairingAction, setIsRemotePairingAction] = useState<boolean>(false);

  const [selectedProceedingId, setSelectedProceedingId] = useState<string>(
    defaultProceedingId && proceedings.some((p) => p.id === defaultProceedingId)
      ? defaultProceedingId
      : ''
  );

  const [source, setSource] = useState<ScannerSource>('ADF');
  const [colorMode, setColorMode] = useState<ScannerColorMode>('GRAYSCALE');
  const [dpi, setDpi] = useState<number>(300);
  const [paperSize, setPaperSize] = useState<ScannerPaperSize>('A4');
  const [duplex, setDuplex] = useState<boolean>(false);
  const [automaticAdf, setAutomaticAdf] = useState(true);
  const [batchPageCount, setBatchPageCount] = useState('');
  const [shortfalls, setShortfalls] = useState<{ received: number; requested: number }[]>([]);

  const [activeJob, setActiveJob] = useState<ScannerJobDTO | null>(null);
  const [isCapturing, setIsCapturing] = useState<boolean>(false);
  const [isMutatingPages, setIsMutatingPages] = useState<boolean>(false);
  const [isFinalizing, setIsFinalizing] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<PanelErrorState | null>(null);

  const [docTitle, setDocTitle] = useState<string>('');
  const [docType, setDocType] = useState<DocumentType>('EVIDENCE');
  const [docDate, setDocDate] = useState<string>('');
  const [originalPresent, setOriginalPresent] = useState<DocumentOriginalPresence>('UNKNOWN');
  const [originalLocation, setOriginalLocation] = useState<string>('');
  const [sensitivity, setSensitivity] = useState<DocumentSensitivity>('CONFIDENTIAL');
  const [description, setDescription] = useState<string>('');
  const [confirmedReview, setConfirmedReview] = useState<boolean>(false);
  const [titleError, setTitleError] = useState<string | null>(null);

  const [duplicateMatches, setDuplicateMatches] = useState<DuplicateChecksumMatchDTO[]>([]);
  const [isUncertainFinalize, setIsUncertainFinalize] = useState<boolean>(false);
  const [finalizedDocument, setFinalizedDocument] = useState<DocumentDTO | null>(null);

  const mountedRef = useRef<boolean>(false);
  const statusAbortRef = useRef<AbortController | null>(null);
  const captureAbortRef = useRef<AbortController | null>(null);
  const remotePollAbortRef = useRef<AbortController | null>(null);
  const challengePollAbortRef = useRef<AbortController | null>(null);
  const captureAbortReasonRef = useRef<'user' | 'unmount' | null>(null);
  const cancelRequestedRef = useRef<boolean>(false);
  const defaultsAppliedRef = useRef<boolean>(false);
  const finalizeInFlightRef = useRef<boolean>(false);
  const finalizeIdempotencyKeyRef = useRef<string | null>(null);
  const pendingBatchRef = useRef<{
    jobId: string;
    previousCount: number;
    requested: number;
    scanAll: boolean;
  } | null>(null);

  const isRemoteHelperMode = scannerUiConfig.mode === 'remote_windows_helper';
  const device = status?.device ?? null;
  const activePairing = status?.activePairing ?? null;
  const pendingRemoteChallenge = status?.pendingRemoteChallenge ?? null;
  const remoteDevice = status?.remoteDevice ?? null;
  const remoteHelperMeta = useMemo(
    () => getRemoteHelperStatusMeta(remoteDevice),
    [remoteDevice]
  );
  const canCaptureFromDevice = useMemo(() => {
    if (!device || !activePairing) return false;
    if (isRemoteHelperMode) {
      return Boolean(
        remoteDevice &&
          remoteDevice.helperOnline &&
          remoteDevice.scannerOnline &&
          remoteDevice.driverAvailable
      );
    }
    return Boolean(device.online && device.driverAvailable);
  }, [activePairing, device, isRemoteHelperMode, remoteDevice]);
  const isRemoteJobPolling = Boolean(
    isRemoteHelperMode && activeJob && REMOTE_ACTIVE_JOB_STATES.has(activeJob.state)
  );
  const hasLiveJob = Boolean(activeJob && LIVE_SCANNER_JOB_STATES.has(activeJob.state));
  const sortedPages = useMemo<ScannerPageDTO[]>(
    () =>
      [...(activeJob?.pages ?? [])].sort((a, b) => a.orderIndex - b.orderIndex),
    [activeJob]
  );

  const selectedProceedingLabel = useMemo(() => {
    if (activeJob?.proceedingLabel) return activeJob.proceedingLabel;
    if (activeJob?.proceedingId) {
      return proceedings.find((p) => p.id === activeJob.proceedingId)?.label ?? null;
    }
    if (selectedProceedingId) {
      return proceedings.find((p) => p.id === selectedProceedingId)?.label ?? null;
    }
    return null;
  }, [activeJob, proceedings, selectedProceedingId]);

  const maxAdfSheets = Math.min(
    device?.maxAdfSheets ?? RICOH_SP3500SF_MAX_ADF_SHEETS,
    RICOH_SP3500SF_MAX_ADF_SHEETS
  );
  const maxPages = Math.min(activeJob?.maxPages ?? MAX_SCAN_PAGES_PER_JOB, MAX_SCAN_PAGES_PER_JOB);
  const maxTotalBytes = activeJob?.maxTotalBytes ?? MAX_DOCUMENT_BYTES;
  const remainingPages = Math.max(0, maxPages - sortedPages.length);
  const effectiveMaxBatch = Math.min(source === 'FLATBED' ? 1 : maxAdfSheets, remainingPages);
  const scanAll = source === 'ADF' && automaticAdf;
  const manualAdf = source === 'ADF' && !automaticAdf;
  const digits = normalizeArabicDigits(batchPageCount.trim());
  const manualCount = /^\d+$/.test(digits) ? Number(digits) : 0;
  const effectiveBatchCount = manualAdf ? manualCount : effectiveMaxBatch;
  const validBatch = effectiveBatchCount >= 1 && effectiveBatchCount <= effectiveMaxBatch;

  const isBusy =
    isPairing ||
    isRemotePairingAction ||
    isCapturing ||
    isRemoteJobPolling ||
    isMutatingPages ||
    isFinalizing;
  const metadataLocked =
    isBusy || duplicateMatches.length > 0 || isUncertainFinalize;
  const captureDisabled =
    metadataLocked ||
    !canCaptureFromDevice ||
    !validBatch ||
    Boolean(activeJob && (!hasLiveJob || activeJob.state === 'FINALIZING' || panelError?.needsJobRefresh));
  const hasUnsavedPages = Boolean(
    activeJob &&
      sortedPages.length > 0 &&
      hasLiveJob &&
      !finalizedDocument
  );

  useLeaveGuard(hasUnsavedPages, isCapturing || isRemoteJobPolling || isFinalizing);

  const applyDeviceDefaults = useCallback((nextDevice: ScannerDeviceCapabilities) => {
    const initialSource = nextDevice.supportedSources.includes('ADF')
      ? 'ADF'
      : (nextDevice.supportedSources[0] ?? 'FLATBED');
    const initialColor = nextDevice.supportedColorModes.includes(nextDevice.defaultColorMode)
      ? nextDevice.defaultColorMode
      : (nextDevice.supportedColorModes[0] ?? 'GRAYSCALE');
    const initialDpi = nextDevice.supportedDpis.includes(nextDevice.defaultDpi)
      ? nextDevice.defaultDpi
      : (nextDevice.supportedDpis[0] ?? 300);
    const initialPaper = pickSafePaperSize(
      nextDevice,
      initialSource,
      nextDevice.defaultPaperSize
    );

    setSource(initialSource);
    setColorMode(initialColor);
    setDpi(initialDpi);
    setPaperSize(initialPaper);
    setDuplex(false);
    setAutomaticAdf(true);
    setBatchPageCount('');
    defaultsAppliedRef.current = true;
  }, []);
  const buildErrorFromFailure = useCallback(
    (
      httpStatus: number,
      body: ScannerApiFailureBody | null,
      fallbackAr: string,
      operation: PanelErrorState['lastFailedOperation']
    ): PanelErrorState => {
      const code = body?.code;
      const faultCode = body?.faultCode;
      const authExpired = isLikelyAuthExpired(httpStatus, code);
      if (authExpired) {
        notifyAuthExpired();
        return {
          code,
          messageAr:
            body?.error ??
            'انتهت جلستك الحالية. لم تُفقد الصفحات المعروضة هنا؛ يرجى إعادة تسجيل الدخول ثم المتابعة.',
          guidanceAr:
            operation === 'finalize'
              ? 'احتفظنا بنفس مفتاح منع التكرار — بعد إعادة تسجيل الدخول اضغط إعادة المحاولة لمنع حفظ نسختين.'
              : 'بعد إعادة تسجيل الدخول اضغط تحديث الحالة أو إعادة المحاولة.',
          retryable: true,
          isAuthExpired: true,
          isUncertainFinalize: operation === 'finalize',
          lastFailedOperation: operation,
        };
      }

      const guidance = getFaultGuidanceAr(faultCode ?? code);
      if (code === 'CONCURRENCY_CONFLICT' || code === 'SCANNER_JOB_BINDING_MISMATCH') {
        return {
          code,
          faultCode,
          messageAr:
            body?.error ??
            'تغيرت حالة جلسة المسح أو بياناتها من نافذة أخرى. اضغط «تحديث الحالة» قبل المتابعة.',
          retryable: false,
          needsJobRefresh: true,
          lastFailedOperation: operation,
        };
      }

      if (code === 'IDEMPOTENCY_CONCURRENT_CONFLICT') {
        return {
          code,
          faultCode,
          messageAr:
            body?.error ?? 'يوجد طلب حفظ قيد التنفيذ حالياً لنفس المستند. انتظر لحظة ثم أعد المحاولة.',
          retryable: true,
          needsJobRefresh: true,
          isUncertainFinalize: operation === 'finalize',
          lastFailedOperation: operation,
        };
      }

      if (httpStatus === 413 || code === 'PAYLOAD_TOO_LARGE' || faultCode === 'OVERSIZED_PAGE') {
        return {
          code: code ?? 'PAYLOAD_TOO_LARGE',
          faultCode: faultCode ?? 'OVERSIZED_PAGE',
          messageAr:
            body?.error ?? 'حجم الصفحات يتجاوز الحد الأقصى المسموح به (25 ميجابايت).',
          guidanceAr:
            'جرّب تقسيم المسح الكبير (مثل 20 صفحة) إلى دفعات أصغر من 5 إلى 10 صفحات لكل ملف PDF، أو خفّض الدقة إلى 200 DPI أو بدّل إلى التدرج الرمادي.',
          retryable: true,
          lastFailedOperation: operation,
        };
      }

      if (code === 'SCAN_POLICY_UNAVAILABLE') {
        return {
          code,
          faultCode,
          messageAr:
            body?.error ??
            'خدمة فحص الملفات غير متاحة حالياً. يمكنك إعادة المحاولة بنفس الطلب دون فقدان الصفحات.',
          retryable: true,
          lastFailedOperation: operation,
        };
      }

      if (isRemoteHelperMode && (faultCode === 'DEVICE_OFFLINE' || code === 'DEVICE_OFFLINE')) {
        return {
          code,
          faultCode: 'DEVICE_OFFLINE',
          messageAr: body?.error ?? 'برنامج المسح على الكمبيوتر غير متصل.',
          guidanceAr: REMOTE_PC_REQUIRED_NOTE_AR,
          retryable: true,
          lastFailedOperation: operation,
        };
      }

      return {
        code,
        faultCode,
        messageAr: body?.error ?? guidance?.titleAr ?? fallbackAr,
        guidanceAr: guidance?.guidanceAr,
        retryable: body?.retryable ?? guidance?.retryable ?? httpStatus >= 500,
        lastFailedOperation: operation,
      };
    },
    [isRemoteHelperMode]
  );

  const assertJobMatchesMatter = useCallback(
    (job: ScannerJobDTO): boolean => {
      if (job.matterId !== matterId) {
        setPanelError({
          code: 'SCANNER_JOB_BINDING_MISMATCH',
          messageAr:
            'تم إيقاف العملية لأن جلسة المسح لا تطابق ملف القضية المعروض حالياً.',
          guidanceAr: 'أعد فتح لوحة المسح داخل الملف المستهدف قبل المتابعة.',
          retryable: false,
        });
        return false;
      }
      return true;
    },
    [matterId]
  );

  // Remote completions no longer include remoteBatch. Compare only the pages
  // added by this request, even if polling was interrupted and resumed manually.
  const recordBatchResult = useCallback((job: ScannerJobDTO) => {
    const batch = pendingBatchRef.current;
    if (!batch || batch.jobId !== job.jobId || REMOTE_ACTIVE_JOB_STATES.has(job.state)) return;
    pendingBatchRef.current = null;
    const received = job.pages.length - batch.previousCount;
    if (
      job.state === 'READY_FOR_REVIEW' &&
      !batch.scanAll &&
      received > 0 &&
      received < batch.requested
    ) {
      setShortfalls((previous) => [...previous, { received, requested: batch.requested }]);
    }
  }, []);

  const refetchJob = useCallback(
    async (jobId: string, options?: { clearError?: boolean }): Promise<ScannerJobDTO | null> => {
      try {
        const res = await fetch(
          `/api/documents/scanner/jobs/${encodeURIComponent(jobId)}`,
          { method: 'GET', cache: 'no-store' }
        );
        const body = (await res.json().catch(() => null)) as
          | ScannerApiResponse<ScannerJobDTO>
          | null;

        if (isLikelyAuthExpired(res.status, body && !body.success ? body.code : null)) {
          notifyAuthExpired();
          return null;
        }
        if (!mountedRef.current) return null;
        if (!res.ok || !body || !body.success) {
          if (res.status === 404) {
            setActiveJob(null);
            setPanelError({
              code: 'NOT_FOUND',
              messageAr: 'جلسة المسح لم تعد متاحة على الخادم (قد تكون أُلغيت أو انتهت مهلتها).',
              retryable: false,
            });
          }
          return null;
        }
        if (!assertJobMatchesMatter(body.data)) {
          setActiveJob(null);
          return null;
        }
        setActiveJob(body.data);
        recordBatchResult(body.data);
        if (options?.clearError) {
          setPanelError(null);
        } else if (body.data.lastError) {
          const err = body.data.lastError;
          const guidance = getFaultGuidanceAr(err.code);
          setPanelError((prev) => ({
            code: prev?.code ?? err.code,
            faultCode: prev?.faultCode ?? err.code,
            messageAr: prev?.messageAr ?? err.messageAr,
            guidanceAr: prev?.guidanceAr ?? guidance?.guidanceAr,
            retryable: prev?.retryable ?? err.retryable,
            lastFailedOperation: prev?.lastFailedOperation ?? 'capture',
          }));
        }
        if (body.data.state === 'FINALIZED' && body.data.finalizedDocument) {
          setFinalizedDocument(body.data.finalizedDocument);
        }
        return body.data;
      } catch {
        return null;
      }
    },
    [assertJobMatchesMatter, recordBatchResult]
  );

  const fetchScannerStatus = useCallback(
    async (
      signal?: AbortSignal
    ): Promise<
      | { kind: 'ok'; data: ScannerStatusDTO }
      | { kind: 'error'; error: PanelErrorState }
      | { kind: 'aborted' }
    > => {
      try {
        const res = await fetch('/api/documents/scanner/status', {
          method: 'GET',
          cache: 'no-store',
          signal,
        });
        const body = (await res.json().catch(() => null)) as
          | ScannerApiResponse<ScannerStatusDTO>
          | null;

        if (signal?.aborted) return { kind: 'aborted' };

        if (!res.ok || !body || !body.success) {
          return {
            kind: 'error',
            error: buildErrorFromFailure(
              res.status,
              body && !body.success ? body : null,
              'تعذر قراءة حالة الاسكانر من الخادم.',
              'status'
            ),
          };
        }

        return { kind: 'ok', data: body.data };
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return { kind: 'aborted' };
        }
        return {
          kind: 'error',
          error: {
            messageAr: 'تعذر الاتصال بالخادم للتحقق من حالة الاسكانر.',
            guidanceAr: 'تحقق من الاتصال ثم اضغط «تحديث الحالة».',
            retryable: true,
            lastFailedOperation: 'status',
          },
        };
      }
    },
    [buildErrorFromFailure]
  );

  useEffect(() => {
    mountedRef.current = true;
    if (!canInitializeHardware) {
      return () => {
        mountedRef.current = false;
      };
    }

    const controller = new AbortController();
    statusAbortRef.current = controller;
    let cancelled = false;
    void fetchScannerStatus(controller.signal).then((result) => {
      if (cancelled || controller.signal.aborted || !mountedRef.current) return;
      if (result.kind === 'aborted') return;
      if (result.kind === 'error') {
        setStatusError(result.error);
        setStatusLoading(false);
        return;
      }
      setStatus(result.data);
      setStatusError(null);
      setStatusLoading(false);
      if (!defaultsAppliedRef.current) {
        applyDeviceDefaults(result.data.device);
      }
    });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      controller.abort();
      challengePollAbortRef.current?.abort();
      remotePollAbortRef.current?.abort();
      captureAbortReasonRef.current = 'unmount';
      captureAbortRef.current?.abort();
    };
  }, [applyDeviceDefaults, canInitializeHardware, fetchScannerStatus]);

  const fetchJobById = useCallback(
    async (
      jobId: string,
      signal?: AbortSignal
    ): Promise<
      | { kind: 'ok'; data: ScannerJobDTO }
      | { kind: 'auth_expired' }
      | { kind: 'not_found' }
      | { kind: 'error'; messageAr: string }
      | { kind: 'aborted' }
    > => {
      try {
        const res = await fetch(
          `/api/documents/scanner/jobs/${encodeURIComponent(jobId)}`,
          { method: 'GET', cache: 'no-store', signal }
        );
        const body = (await res.json().catch(() => null)) as
          | ScannerApiResponse<ScannerJobDTO>
          | null;
        if (signal?.aborted) return { kind: 'aborted' };
        if (isLikelyAuthExpired(res.status, body && !body.success ? body.code : null)) {
          return { kind: 'auth_expired' };
        }
        if (res.status === 404) return { kind: 'not_found' };
        if (!res.ok || !body || !body.success) {
          return {
            kind: 'error',
            messageAr:
              (body && !body.success && body.error) || 'تعذر تحديث حالة طلب المسح.',
          };
        }
        return { kind: 'ok', data: body.data };
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return { kind: 'aborted' };
        }
        return { kind: 'error', messageAr: 'انقطع الاتصال بالخادم أثناء متابعة المسح.' };
      }
    },
    []
  );

  const remoteChallengePollingKey =
    canInitializeHardware &&
    isRemoteHelperMode &&
    pendingRemoteChallenge &&
    (pendingRemoteChallenge.status === 'OPEN' ||
      pendingRemoteChallenge.status === 'PENDING_OWNER_CONFIRMATION')
      ? `${pendingRemoteChallenge.challengeId}:${pendingRemoteChallenge.status}`
      : null;

  // Poll /status every 2s while a remote pairing challenge is OPEN or awaiting owner confirmation.
  useEffect(() => {
    if (!remoteChallengePollingKey) return;
    let cancelled = false;
    let timerId: number | null = null;
    const wasOpen = remoteChallengePollingKey.endsWith(':OPEN');

    const scheduleNext = () => {
      if (cancelled || !mountedRef.current) return;
      timerId = window.setTimeout(() => {
        if (cancelled || !mountedRef.current) return;
        const controller = new AbortController();
        challengePollAbortRef.current = controller;
        void fetchScannerStatus(controller.signal).then((result) => {
          if (cancelled || controller.signal.aborted || !mountedRef.current) return;
          if (result.kind === 'ok') {
            setStatus(result.data);
            setStatusError(null);
            const nextChallenge = result.data.pendingRemoteChallenge ?? null;
            if (!nextChallenge || nextChallenge.status !== 'OPEN') {
              setRemoteOneTimePairingCode(null);
              setRemoteChallengeExpiresAt(null);
            }
            if (nextChallenge && nextChallenge.status === 'PENDING_OWNER_CONFIRMATION') {
              setStatusBanner(
                'تم استلام طلب الاقتران من كمبيوتر المكتب. طابق رمز التأكيد قبل الموافقة.'
              );
              scheduleNext();
              return;
            }
            if (nextChallenge && nextChallenge.status === 'OPEN') {
              scheduleNext();
              return;
            }
            if (wasOpen && !result.data.activePairing) {
              setStatusBanner('انتهت مهلة رمز الاقتران أو تم إلغاؤه. يمكنك إنشاء رمز جديد.');
            }
            return;
          }
          if (result.kind === 'error' && result.error.isAuthExpired) {
            setStatusError(result.error);
            return;
          }
          scheduleNext();
        });
      }, 2000);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      challengePollAbortRef.current?.abort();
    };
  }, [fetchScannerStatus, remoteChallengePollingKey]);

  const remotePollingJobId =
    canInitializeHardware &&
    isRemoteHelperMode &&
    !panelError?.needsJobRefresh &&
    activeJob &&
    REMOTE_ACTIVE_JOB_STATES.has(activeJob.state)
      ? activeJob.jobId
      : null;

  // Poll every 1.5s while the paired Windows helper prepares or captures a batch.
  useEffect(() => {
    if (!remotePollingJobId) return;
    let cancelled = false;
    let timerId: number | null = null;
    let consecutiveErrors = 0;

    const scheduleNext = () => {
      if (cancelled || !mountedRef.current) return;
      timerId = window.setTimeout(() => {
        if (cancelled || !mountedRef.current) return;
        const controller = new AbortController();
        remotePollAbortRef.current = controller;
        void fetchJobById(remotePollingJobId, controller.signal).then((result) => {
          if (cancelled || controller.signal.aborted || !mountedRef.current) return;
          if (result.kind === 'aborted') return;
          if (result.kind === 'auth_expired') {
            notifyAuthExpired();
            setStatusBanner(null);
            setPanelError({
              messageAr:
                'انتهت جلستك الحالية أثناء متابعة المسح. أعد تسجيل الدخول ثم اضغط «تحديث الحالة».',
              retryable: true,
              isAuthExpired: true,
              needsJobRefresh: true,
              lastFailedOperation: 'capture',
            });
            return;
          }
          if (result.kind === 'not_found') {
            setActiveJob(null);
            setStatusBanner(null);
            setPanelError({
              code: 'NOT_FOUND',
              messageAr: 'جلسة المسح لم تعد متاحة على الخادم (قد تكون أُلغيت أو انتهت مهلتها).',
              retryable: false,
            });
            return;
          }
          if (result.kind === 'error') {
            consecutiveErrors += 1;
            if (consecutiveErrors >= 5) {
              setStatusBanner(null);
              setPanelError({
                messageAr: result.messageAr,
                guidanceAr: 'اضغط «تحديث الحالة» للتحقق من تقدم كمبيوتر المكتب.',
                retryable: true,
                needsJobRefresh: true,
                lastFailedOperation: 'capture',
              });
              return;
            }
            scheduleNext();
            return;
          }

          consecutiveErrors = 0;
          const job = result.data;
          if (!assertJobMatchesMatter(job)) {
            setActiveJob(null);
            return;
          }
          setActiveJob(job);

          if (REMOTE_ACTIVE_JOB_STATES.has(job.state)) {
            setStatusBanner(getRemoteProgressMessageAr(job, pendingBatchRef.current?.scanAll));
            scheduleNext();
            return;
          }
          recordBatchResult(job);
          if (job.state === 'READY_FOR_REVIEW' && !job.lastError) {
            finalizeIdempotencyKeyRef.current = null;
            setDuplicateMatches([]);
            setIsUncertainFinalize(false);
            setConfirmedReview(false);
            setPanelError(null);
            setStatusBanner(
              `إجمالي الصفحات: ${toArabicDigits(job.pages.length)}. راجع الصفحات قبل الحفظ.`
            );
            return;
          }
          if (job.state === 'INTERRUPTED' || (job.state === 'READY_FOR_REVIEW' && job.lastError)) {
            setStatusBanner(null);
            const err = job.lastError;
            const guidance = getFaultGuidanceAr(err?.code);
            setPanelError({
              code: err?.code,
              faultCode: err?.code,
              messageAr: err?.messageAr ?? 'توقف المسح على كمبيوتر المكتب قبل اكتماله.',
              guidanceAr:
                guidance?.guidanceAr ??
                'تحقق من كمبيوتر المكتب والماسح ثم اضغط إعادة المحاولة.',
              retryable: err?.retryable ?? true,
              lastFailedOperation: 'capture',
            });
            return;
          }
          if (job.state === 'FINALIZED' && job.finalizedDocument) {
            setFinalizedDocument(job.finalizedDocument);
            setStatusBanner('تم حفظ المستند الممسوح ضوئياً وربطه بالملف بنجاح.');
            return;
          }
          setStatusBanner(null);
        });
      }, 1500);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      remotePollAbortRef.current?.abort();
    };
  }, [assertJobMatchesMatter, fetchJobById, recordBatchResult, remotePollingJobId]);

  const refreshStatusSilently = useCallback(async () => {
    statusAbortRef.current?.abort();
    const controller = new AbortController();
    statusAbortRef.current = controller;
    const result = await fetchScannerStatus(controller.signal);
    if (controller.signal.aborted || !mountedRef.current || result.kind === 'aborted') return;
    if (result.kind === 'error') {
      setStatusError(result.error);
      return;
    }
    setStatus(result.data);
    setStatusError(null);
    if ((result.data.pendingRemoteChallenge?.status ?? null) !== 'OPEN') {
      setRemoteOneTimePairingCode(null);
      setRemoteChallengeExpiresAt(null);
    }
    if (!defaultsAppliedRef.current) {
      applyDeviceDefaults(result.data.device);
    }
  }, [applyDeviceDefaults, fetchScannerStatus]);

  const handleCreateRemoteChallenge = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (isBusy) return;
    setIsRemotePairingAction(true);
    setPanelError(null);
    setStatusBanner('جارٍ إنشاء رمز اقتران جديد لكمبيوتر المكتب...');

    try {
      const trimmedLabel = remoteDeviceLabelInput.trim();
      const payload: { displayName?: string } = trimmedLabel
        ? { displayName: trimmedLabel }
        : {};
      const res = await fetch('/api/documents/scanner/remote/pairing/challenge', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => null)) as
        | ScannerApiResponse<RemoteChallengeCreatedDTO>
        | null;

      if (!mountedRef.current) return;
      if (!res.ok || !body || !body.success) {
        setStatusBanner(null);
        setPanelError(
          buildErrorFromFailure(
            res.status,
            body && !body.success ? body : null,
            'تعذر إنشاء رمز الاقتران حالياً.',
            'remote_challenge'
          )
        );
        return;
      }

      setRemoteOneTimePairingCode(body.data.pairingCode);
      setRemoteChallengeExpiresAt(body.data.expiresAt);
      setStatusBanner('تم إنشاء رمز الاقتران — أدخله في برنامج المسح على كمبيوتر المكتب.');
      await refreshStatusSilently();
    } catch {
      if (!mountedRef.current) return;
      setStatusBanner(null);
      setPanelError({
        messageAr: 'تعذر الاتصال بالخادم أثناء إنشاء رمز الاقتران.',
        retryable: true,
        lastFailedOperation: 'remote_challenge',
      });
    } finally {
      if (mountedRef.current) setIsRemotePairingAction(false);
    }
  };

  const handleConfirmRemoteChallenge = async (action: 'CONFIRM' | 'REJECT') => {
    if (!pendingRemoteChallenge || isBusy) return;
    setIsRemotePairingAction(true);
    setPanelError(null);
    setStatusBanner(
      action === 'CONFIRM'
        ? 'جارٍ تأكيد اقتران كمبيوتر المكتب...'
        : 'جارٍ رفض طلب الاقتران...'
    );

    try {
      const trimmedLabel = remoteDeviceLabelInput.trim();
      const payload: {
        challengeId: string;
        action: 'CONFIRM' | 'REJECT';
        displayName?: string;
      } = {
        challengeId: pendingRemoteChallenge.challengeId,
        action,
      };
      if (action === 'CONFIRM' && trimmedLabel.length > 0) {
        payload.displayName = trimmedLabel;
      }
      const res = await fetch('/api/documents/scanner/remote/pairing/confirm', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => null)) as
        | ScannerApiResponse<unknown>
        | null;

      if (!mountedRef.current) return;
      if (!res.ok || !body || !body.success) {
        setStatusBanner(null);
        setPanelError(
          buildErrorFromFailure(
            res.status,
            body && !body.success ? body : null,
            action === 'CONFIRM'
              ? 'تعذر تأكيد اقتران الكمبيوتر.'
              : 'تعذر رفض طلب الاقتران.',
            'remote_confirm'
          )
        );
        return;
      }

      setRemoteOneTimePairingCode(null);
      setRemoteChallengeExpiresAt(null);
      if (action === 'CONFIRM') {
        setRemoteDeviceLabelInput('');
        setStatusBanner('تم تأكيد اقتران كمبيوتر المكتب بنجاح.');
      } else {
        setStatusBanner('تم رفض طلب الاقتران وإلغاؤه.');
      }
      await refreshStatusSilently();
    } catch {
      if (!mountedRef.current) return;
      setStatusBanner(null);
      setPanelError({
        messageAr: 'تعذر الاتصال بالخادم أثناء تنفيذ قرار الاقتران.',
        retryable: true,
        lastFailedOperation: 'remote_confirm',
      });
    } finally {
      if (mountedRef.current) setIsRemotePairingAction(false);
    }
  };

  const handleRefreshStatus = async () => {
    statusAbortRef.current?.abort();
    const controller = new AbortController();
    statusAbortRef.current = controller;
    setStatusLoading(true);
    setStatusError(null);
    const result = await fetchScannerStatus(controller.signal);
    if (controller.signal.aborted || !mountedRef.current || result.kind === 'aborted') return;
    if (result.kind === 'error') {
      setStatusError(result.error);
      setStatusLoading(false);
      return;
    }
    setStatus(result.data);
    setStatusError(null);
    setStatusLoading(false);
    if ((result.data.pendingRemoteChallenge?.status ?? null) !== 'OPEN') {
      setRemoteOneTimePairingCode(null);
      setRemoteChallengeExpiresAt(null);
    }
    if (!defaultsAppliedRef.current) {
      applyDeviceDefaults(result.data.device);
    }
  };

  const handlePairDevice = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!device || isBusy) return;
    setIsPairing(true);
    setPanelError(null);
    setStatusBanner('جارٍ إقران الاسكانر بجلستك...');

    try {
      const trimmedCode = pairingCode.trim();
      const payload: { deviceId: string; pairingCode?: string } = {
        deviceId: device.deviceId,
      };
      if (trimmedCode.length > 0) {
        payload.pairingCode = trimmedCode;
      }

      const res = await fetch('/api/documents/scanner/pairing', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => null)) as
        | ScannerApiResponse<ScannerStatusDTO['activePairing']>
        | null;

      if (!mountedRef.current) return;
      if (!res.ok || !body || !body.success) {
        setStatusBanner(null);
        setPanelError(
          buildErrorFromFailure(
            res.status,
            body && !body.success ? body : null,
            'تعذر إقران الاسكانر حالياً.',
            'pair'
          )
        );
        return;
      }

      setPairingCode('');
      setStatusBanner('تم إقران الاسكانر بهذه الجلسة بنجاح.');
      await handleRefreshStatus();
    } catch {
      if (!mountedRef.current) return;
      setStatusBanner(null);
      setPanelError({
        messageAr: 'تعذر الاتصال بالخادم أثناء إقران الاسكانر.',
        retryable: true,
        lastFailedOperation: 'pair',
      });
    } finally {
      if (mountedRef.current) setIsPairing(false);
    }
  };

  const handleUnpairDevice = async () => {
    if (!activePairing || isBusy) return;
    if (
      hasUnsavedPages &&
      typeof window !== 'undefined' &&
      !window.confirm('توجد صفحات غير محفوظة في الجلسة الحالية. هل تريد إلغاء الاقتران؟')
    ) {
      return;
    }

    setIsPairing(true);
    setPanelError(null);
    setStatusBanner('جارٍ إلغاء إقران الاسكانر...');

    try {
      const res = await fetch(
        `/api/documents/scanner/pairing/${encodeURIComponent(activePairing.pairingId)}`,
        { method: 'DELETE', cache: 'no-store' }
      );
      const body = (await res.json().catch(() => null)) as
        | ScannerApiResponse<unknown>
        | null;

      if (!mountedRef.current) return;
      if (!res.ok || !body || !body.success) {
        setStatusBanner(null);
        setPanelError(
          buildErrorFromFailure(
            res.status,
            body && !body.success ? body : null,
            'تعذر إلغاء إقران الاسكانر.',
            'unpair'
          )
        );
        return;
      }

      setRemoteOneTimePairingCode(null);
      setRemoteChallengeExpiresAt(null);
      setStatusBanner('تم إلغاء إقران الاسكانر من هذه الجلسة.');
      await handleRefreshStatus();
    } catch {
      if (!mountedRef.current) return;
      setStatusBanner(null);
      setPanelError({
        messageAr: 'تعذر الاتصال بالخادم أثناء إلغاء الاقتران.',
        retryable: true,
        lastFailedOperation: 'unpair',
      });
    } finally {
      if (mountedRef.current) setIsPairing(false);
    }
  };

  const handleSourceChange = (nextSource: ScannerSource) => {
    setSource(nextSource);
    if (nextSource === 'FLATBED') {
      setAutomaticAdf(true);
      if (paperSize === 'LEGAL') {
        setPaperSize(device ? pickSafePaperSize(device, 'FLATBED', 'A4') : 'A4');
      }
    }
  };

  const cancelServerJobBestEffort = useCallback(
    async (jobId: string, expectedMatterId: string) => {
      try {
        const res = await fetch(
          `/api/documents/scanner/jobs/${encodeURIComponent(jobId)}`,
          {
            method: 'DELETE',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ expectedMatterId }),
          }
        );
        const body = (await res.json().catch(() => null)) as
          | ScannerApiResponse<{ jobId: string; cancelled: boolean; discardedPageCount: number }>
          | null;

        if (isLikelyAuthExpired(res.status, body && !body.success ? body.code : null)) {
          notifyAuthExpired();
          return false;
        }
        return res.ok && Boolean(body?.success);
      } catch {
        return false;
      }
    },
    []
  );

  const handleCancelJob = async () => {
    cancelRequestedRef.current = true;
    const jobToCancel = activeJob;

    if (remotePollAbortRef.current) {
      remotePollAbortRef.current.abort();
      remotePollAbortRef.current = null;
    }

    if (isCapturing && captureAbortRef.current) {
      captureAbortReasonRef.current = 'user';
      captureAbortRef.current.abort();
    }

    if (jobToCancel && LIVE_SCANNER_JOB_STATES.has(jobToCancel.state)) {
      if (!assertJobMatchesMatter(jobToCancel)) return;
      setStatusBanner(
        REMOTE_ACTIVE_JOB_STATES.has(jobToCancel.state)
          ? 'جارٍ إلغاء طلب المسح على كمبيوتر المكتب...'
          : 'جارٍ إلغاء جلسة المسح وحذف الصفحات المؤقتة...'
      );
      const cancelled = await cancelServerJobBestEffort(
        jobToCancel.jobId,
        jobToCancel.matterId
      );
      if (!mountedRef.current) return;
      if (!cancelled) {
        setStatusBanner(null);
        setPanelError({
          messageAr:
            'تعذر تأكيد إلغاء جلسة المسح على الخادم. اضغط «تحديث الحالة» للتأكد.',
          retryable: true,
          needsJobRefresh: true,
        });
        return;
      }
    }

    if (!mountedRef.current) return;
    setActiveJob(null);
    setFinalizedDocument(null);
    pendingBatchRef.current = null;
    setShortfalls([]);
    setAutomaticAdf(true);
    setBatchPageCount('');
    setDuplicateMatches([]);
    setIsUncertainFinalize(false);
    setConfirmedReview(false);
    setTitleError(null);
    setPanelError(null);
    finalizeIdempotencyKeyRef.current = null;
    setStatusBanner('تم إلغاء جلسة المسح وإزالة الصفحات المؤقتة.');
  };

  const resetFinalizeIntentOnContentChange = () => {
    finalizeIdempotencyKeyRef.current = null;
    setDuplicateMatches([]);
    setIsUncertainFinalize(false);
    setConfirmedReview(false);
  };
  const handleCapture = async () => {
    if (!device || !activePairing || captureDisabled || captureAbortRef.current) return;
    if (isRemoteHelperMode) {
      if (!remoteDevice || !remoteDevice.helperOnline) {
        setPanelError({
          faultCode: 'DEVICE_OFFLINE',
          messageAr: 'برنامج المسح على الكمبيوتر غير متصل.',
          guidanceAr: REMOTE_PC_REQUIRED_NOTE_AR,
          retryable: true,
        });
        return;
      }
      if (!remoteDevice.scannerOnline || !remoteDevice.driverAvailable) {
        setPanelError({
          faultCode: !remoteDevice.driverAvailable ? 'MISSING_DRIVER' : 'DEVICE_OFFLINE',
          messageAr: 'الماسح غير متاح.',
          guidanceAr: !remoteDevice.driverAvailable
            ? 'تعريف جهاز المسح غير متاح على كمبيوتر المكتب.'
            : 'تأكد من تشغيل جهاز Ricoh Aficio SP 3500SF وتوصيله بكمبيوتر المكتب.',
          retryable: Boolean(remoteDevice.driverAvailable),
        });
        return;
      }
    } else if (!device.online || !device.driverAvailable) {
      setPanelError({
        faultCode: !device.online ? 'DEVICE_OFFLINE' : 'MISSING_DRIVER',
        messageAr: !device.online
          ? 'الاسكانر غير متصل حالياً.'
          : 'تعريف الاسكانر غير متاح.',
        guidanceAr: !device.online
          ? 'تأكد من تشغيل الجهاز وتوصيله ثم اضغط تحديث الحالة.'
          : 'يمكنك متابعة العمل باستخدام «رفع مستند للملف».',
        retryable: device.online ? false : true,
      });
      return;
    }

    cancelRequestedRef.current = false;
    captureAbortReasonRef.current = null;
    const controller = new AbortController();
    captureAbortRef.current = controller;

    setIsCapturing(true);
    setPanelError(null);
    setFinalizedDocument(null);

    const effectivePaperSize =
      source === 'FLATBED' && paperSize === 'LEGAL' ? 'A4' : paperSize;
    const effectiveDuplex = device.supportsDuplex ? duplex : false;
    const pageCountToScan = effectiveBatchCount;
    let targetJob = activeJob;

    try {
      if (!targetJob) {
        setStatusBanner('جارٍ فتح جلسة مسح جديدة وربطها بالملف...');
        const createRes = await fetch('/api/documents/scanner/jobs', {
          method: 'POST',
          cache: 'no-store',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pairingId: activePairing.pairingId,
            matterId,
            proceedingId: selectedProceedingId || null,
            source,
            colorMode,
            dpi,
            paperSize: effectivePaperSize,
            duplex: effectiveDuplex,
          }),
        });
        const createBody = (await createRes.json().catch(() => null)) as
          | ScannerApiResponse<ScannerJobDTO>
          | null;

        if (!mountedRef.current) return;
        if (!createRes.ok || !createBody || !createBody.success) {
          setStatusBanner(null);
          setPanelError(
            buildErrorFromFailure(
              createRes.status,
              createBody && !createBody.success ? createBody : null,
              'تعذر بدء جلسة المسح الضوئي.',
              'capture'
            )
          );
          return;
        }

        if (cancelRequestedRef.current || controller.signal.aborted) {
          void cancelServerJobBestEffort(createBody.data.jobId, createBody.data.matterId);
          return;
        }

        if (!assertJobMatchesMatter(createBody.data)) {
          return;
        }

        targetJob = createBody.data;
        setShortfalls([]);
        setActiveJob(targetJob);
      } else if (!assertJobMatchesMatter(targetJob)) {
        return;
      }

      resetFinalizeIntentOnContentChange();
      pendingBatchRef.current = {
        jobId: targetJob.jobId,
        previousCount: targetJob.pages.length,
        requested: pageCountToScan,
        scanAll,
      };
      setStatusBanner(
        scanAll
          ? `جارٍ مسح الأوراق المتاحة حتى ${toArabicDigits(pageCountToScan)} ورقة...`
          : `جارٍ المسح عبر ${SCANNER_SOURCE_LABELS_AR[source]}...`
      );

      const captureRes = await fetch(
        `/api/documents/scanner/jobs/${encodeURIComponent(targetJob.jobId)}/capture`,
        {
          method: 'POST',
          cache: 'no-store',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedJobVersion: targetJob.version,
            expectedMatterId: targetJob.matterId,
            expectedProceedingId: targetJob.proceedingId,
            source,
            colorMode,
            dpi,
            paperSize: effectivePaperSize,
            duplex: effectiveDuplex,
            pageCount: pageCountToScan,
          }),
        }
      );

      const captureBody = (await captureRes.json().catch(() => null)) as
        | ScannerApiResponse<ScannerJobDTO>
        | null;

      if (!mountedRef.current || controller.signal.aborted) return;

      if (!captureRes.ok || !captureBody || !captureBody.success) {
        setStatusBanner(null);
        const fail = buildErrorFromFailure(
          captureRes.status,
          captureBody && !captureBody.success ? captureBody : null,
          'توقف المسح الضوئي بسبب خطأ من الجهاز أو الاتصال.',
          'capture'
        );
        setPanelError(fail);
        // Phase 2 contract: job.version increments on device errors; refetch immediately for Retry.
        if (!fail.isAuthExpired) {
          await refetchJob(targetJob.jobId, { clearError: false });
        }
        return;
      }

      if (!assertJobMatchesMatter(captureBody.data)) return;

      setActiveJob(captureBody.data);
      if (isRemoteHelperMode && REMOTE_ACTIVE_JOB_STATES.has(captureBody.data.state)) {
        setStatusBanner(getRemoteProgressMessageAr(captureBody.data, scanAll));
        return;
      }
      recordBatchResult(captureBody.data);
      setStatusBanner(
        `إجمالي الصفحات: ${toArabicDigits(captureBody.data.pages.length)}. راجع الصفحات قبل الحفظ.`
      );
    } catch (err) {
      if (!mountedRef.current) return;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort && captureAbortReasonRef.current === 'user') {
        setStatusBanner('تم إيقاف المسح الضوئي بناءً على طلبك.');
        return;
      }
      if (isAbort && captureAbortReasonRef.current === 'unmount') {
        return;
      }
      setStatusBanner(null);
      setPanelError({
        messageAr: 'انقطع الاتصال بالخادم أثناء المسح الضوئي.',
        guidanceAr: 'اضغط «تحديث الحالة» للتحقق من الصفحات التي وصلت قبل إعادة المحاولة.',
        retryable: true,
        needsJobRefresh: Boolean(targetJob),
        lastFailedOperation: 'capture',
      });
      if (targetJob) {
        await refetchJob(targetJob.jobId, { clearError: true });
      }
    } finally {
      if (mountedRef.current) {
        captureAbortRef.current = null;
        setIsCapturing(false);
      }
    }
  };

  const mutatePages = async (
    payload: Record<string, unknown>,
    successMessageAr: string,
    isRescan = false
  ) => {
    if (!activeJob || isBusy || metadataLocked) return;
    if (!assertJobMatchesMatter(activeJob)) return;

    setIsMutatingPages(true);
    setPanelError(null);
    setStatusBanner(isRescan ? 'جارٍ إعادة مسح الصفحة...' : 'جارٍ تحديث الصفحات...');

    try {
      const res = await fetch(
        `/api/documents/scanner/jobs/${encodeURIComponent(activeJob.jobId)}/pages`,
        {
          method: 'PATCH',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedJobVersion: activeJob.version,
            expectedPageCount: activeJob.pages.length,
            expectedMatterId: activeJob.matterId,
            expectedProceedingId: activeJob.proceedingId,
            ...payload,
          }),
        }
      );

      const body = (await res.json().catch(() => null)) as
        | ScannerApiResponse<ScannerJobDTO>
        | null;

      if (!mountedRef.current) return;

      if (!res.ok || !body || !body.success) {
        setStatusBanner(null);
        const fail = buildErrorFromFailure(
          res.status,
          body && !body.success ? body : null,
          isRescan ? 'تعذر إعادة مسح الصفحة.' : 'تعذر تعديل ترتيب أو حالة الصفحات.',
          'mutate'
        );
        setPanelError(fail);
        if (!fail.isAuthExpired) {
          await refetchJob(activeJob.jobId, { clearError: false });
        }
        return;
      }

      if (!assertJobMatchesMatter(body.data)) return;

      setActiveJob(body.data);
      if (isRemoteHelperMode && REMOTE_ACTIVE_JOB_STATES.has(body.data.state)) {
        setStatusBanner(getRemoteProgressMessageAr(body.data));
        return;
      }
      resetFinalizeIntentOnContentChange();
      setStatusBanner(successMessageAr);
    } catch {
      if (!mountedRef.current) return;
      setStatusBanner(null);
      setPanelError({
        messageAr: 'تعذر الاتصال بالخادم أثناء تعديل الصفحات.',
        retryable: true,
        needsJobRefresh: true,
        lastFailedOperation: 'mutate',
      });
      await refetchJob(activeJob.jobId, { clearError: false });
    } finally {
      if (mountedRef.current) setIsMutatingPages(false);
    }
  };

  const handleRotatePage = (page: ScannerPageDTO) => {
    void mutatePages(
      { action: 'ROTATE', pageId: page.id, deltaDegrees: 90 },
      `تم تدوير الورقة رقم ${toArabicDigits(page.pageNumber)} بمقدار ٩٠°.`
    );
  };

  const handleMovePage = (index: number, direction: 'prev' | 'next') => {
    const targetIndex = direction === 'prev' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= sortedPages.length) return;
    const reordered = sortedPages.map((p) => p.id);
    const moved = reordered[index];
    reordered[index] = reordered[targetIndex];
    reordered[targetIndex] = moved;
    void mutatePages(
      { action: 'REORDER', pageIds: reordered },
      'تم تحديث ترتيب الصفحات.'
    );
  };

  const handleRescanPage = (page: ScannerPageDTO) => {
    const effectivePaperSize =
      source === 'FLATBED' && paperSize === 'LEGAL' ? 'A4' : paperSize;
    void mutatePages(
      {
        action: 'RESCAN',
        pageId: page.id,
        source,
        colorMode,
        dpi,
        paperSize: effectivePaperSize,
      },
      `تمت إعادة مسح الورقة رقم ${toArabicDigits(page.pageNumber)}.`,
      true
    );
  };

  const handleDeletePage = (page: ScannerPageDTO) => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`هل تريد حذف الورقة رقم ${toArabicDigits(page.pageNumber)} من جلسة المسح؟`)
    ) {
      return;
    }
    void mutatePages(
      { action: 'DELETE', pageId: page.id },
      `تم حذف الورقة رقم ${toArabicDigits(page.pageNumber)}.`
    );
  };

  const executeFinalize = async (confirmDuplicate: boolean) => {
    if (finalizeInFlightRef.current || isBusy || !activeJob) return;
    if (!assertJobMatchesMatter(activeJob)) return;

    const trimmedTitle = docTitle.trim();
    if (!trimmedTitle) {
      setTitleError('عنوان المستند مطلوب قبل الحفظ.');
      return;
    }
    if (sortedPages.length === 0) {
      setPanelError({
        messageAr: 'لا توجد صفحات مسحوبة للحفظ.',
        retryable: false,
      });
      return;
    }
    if (!confirmedReview) {
      setPanelError({
        messageAr: 'يرجى تأكيد مراجعة جميع الصفحات والملف المستهدف قبل الحفظ.',
        retryable: false,
      });
      return;
    }

    setTitleError(null);
    finalizeInFlightRef.current = true;
    setIsFinalizing(true);
    setPanelError(null);
    setStatusBanner('جارٍ اعتماد المستند وحفظه في الخزينة الخاصة...');

    if (!finalizeIdempotencyKeyRef.current) {
      finalizeIdempotencyKeyRef.current = generateClientRequestId('scan-fin');
    }
    const idempotencyKey = finalizeIdempotencyKeyRef.current;

    try {
      const res = await fetch(
        `/api/documents/scanner/jobs/${encodeURIComponent(activeJob.jobId)}/finalize`,
        {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedJobVersion: activeJob.version,
            expectedPageCount: sortedPages.length,
            expectedMatterId: activeJob.matterId,
            expectedProceedingId: activeJob.proceedingId,
            title: trimmedTitle,
            documentType: docType,
            documentDate: docDate.trim() || null,
            description: description.trim() || null,
            tags: [],
            originalLocation: originalLocation.trim() || null,
            originalPresent,
            sensitivity,
            confirmed: true,
            confirmDuplicate,
            idempotencyKey,
          }),
        }
      );

      const body = (await res.json().catch(() => null)) as
        | ScannerApiResponse<FinalizeScanJobResultDTO>
        | null;

      if (!mountedRef.current) return;

      if (
        res.status === 409 &&
        body &&
        !body.success &&
        body.code === 'DUPLICATE_CHECKSUM_WARNING'
      ) {
        setStatusBanner(null);
        setDuplicateMatches(body.existingDocuments ?? []);
        setIsUncertainFinalize(false);
        setPanelError({
          code: body.code,
          messageAr:
            body.error ??
            'يوجد مستند مطابق بالفعل لنفس البصمة. تأكد قبل الحفظ كنسخة مستقلة.',
          retryable: false,
          lastFailedOperation: 'finalize',
        });
        return;
      }

      if (!res.ok || !body || !body.success) {
        setStatusBanner(null);
        const fail = buildErrorFromFailure(
          res.status,
          body && !body.success ? body : null,
          'تعذر اعتماد وحفظ المستند.',
          'finalize'
        );
        if (fail.code === 'VALIDATION_ERROR') {
          const fieldErrTitle = body && !body.success ? body.fieldErrors?.title : undefined;
          if (fieldErrTitle) setTitleError(fieldErrTitle);
        }
        if (res.status >= 500 || fail.isAuthExpired || fail.code === 'SCAN_POLICY_UNAVAILABLE') {
          setIsUncertainFinalize(
            Boolean(fail.isAuthExpired) ||
              (res.status >= 500 && fail.code !== 'SCAN_POLICY_UNAVAILABLE')
          );
        }
        setPanelError(fail);
        return;
      }

      if (!assertJobMatchesMatter(body.data.job)) return;

      setActiveJob(body.data.job);
      setFinalizedDocument(body.data.document);
      setDuplicateMatches([]);
      setIsUncertainFinalize(false);
      finalizeIdempotencyKeyRef.current = null;
      setStatusBanner('تم حفظ المستند الممسوح ضوئياً وربطه بالملف بنجاح.');
      onDocumentFinalized(body.data.document);
    } catch {
      if (!mountedRef.current) return;
      setStatusBanner(null);
      setIsUncertainFinalize(true);
      setPanelError({
        messageAr:
          'تعذر التأكد من إتمام الحفظ — اضغط إعادة المحاولة بنفس الطلب لمنع التكرار.',
        guidanceAr:
          'البيانات والصفحات ما زالت محفوظة مؤقتاً في هذه الجلسة ومفتاح منع التكرار لم يتغير.',
        retryable: true,
        isUncertainFinalize: true,
        lastFailedOperation: 'finalize',
      });
    } finally {
      finalizeInFlightRef.current = false;
      if (mountedRef.current) setIsFinalizing(false);
    }
  };

  const handleStartAnotherScan = () => {
    setActiveJob(null);
    pendingBatchRef.current = null;
    setShortfalls([]);
    setAutomaticAdf(true);
    setBatchPageCount('');
    setFinalizedDocument(null);
    setDuplicateMatches([]);
    setIsUncertainFinalize(false);
    setConfirmedReview(false);
    setDocTitle('');
    setDocDate('');
    setOriginalLocation('');
    setOriginalPresent('UNKNOWN');
    setDescription('');
    setTitleError(null);
    setPanelError(null);
    setStatusBanner(null);
    finalizeIdempotencyKeyRef.current = null;
  };

  const totalBytes = activeJob?.totalPageBytes ?? 0;
  const bytesPercent = Math.min(100, Math.round((totalBytes / maxTotalBytes) * 100));
  return (
    <section
      data-testid="scanner-capture-panel"
      dir="rtl"
      lang="ar-EG"
      aria-label="لوحة المسح الضوئي المباشر"
      className={`${SCANNER_CARD_CLASS} p-4 sm:p-5 space-y-5 shadow-xs`}
    >
      {/* Header with Target Matter Binding & Synthetic Badge */}
      <div className="flex flex-col gap-3 pb-3 border-b border-[#E1E5DF]">
        <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <ScannerDeviceIcon className="w-5 h-5 text-[#15594B] shrink-0 mt-1" />
            <div className="min-w-0 space-y-1">
              <h3 className="text-base font-bold text-[#162E2A] break-words">
                المسح الضوئي من الاسكانر
              </h3>
              <p className={`text-xs text-[#586B65] ${SCANNER_MESSAGE_CLASS}`}>
                ملف الشغل المستهدف:{' '}
                <strong className="text-[#162E2A]">
                  <bdi dir="ltr">{matterFileCode}</bdi> — {matterTitle}
                </strong>
              </p>
            </div>
          </div>

          {onClose && (
            <button
              type="button"
              onClick={() => {
                if (hasUnsavedPages && typeof window !== 'undefined') {
                  const ok = window.confirm(
                    'توجد صفحات ممسوحة لم تُحفظ بعد. هل تريد إغلاق لوحة المسح؟'
                  );
                  if (!ok) return;
                }
                onClose();
              }}
              className={SCANNER_SECONDARY_BUTTON_CLASS}
            >
              إغلاق اللوحة
            </button>
          )}
        </div>

        {scannerUiConfig.isSyntheticSimulator && (
          <div
            data-testid="scanner-synthetic-badge"
            role="note"
            className="inline-flex items-start gap-2 rounded-[9px] bg-[#FBF3DF] border border-[#EACA88] px-3 py-2 text-xs text-[#805C24] font-semibold"
          >
            <IconWarning className="w-4 h-4 shrink-0 mt-0.5" />
            <span className={SCANNER_MESSAGE_CLASS}>
              بيئة اختبار: محاكي بيانات وهمية — مش جهاز فعلي
            </span>
          </div>
        )}
      </div>

      {/* Server-Gated Disabled State */}
      {!scannerUiConfig.enabled && (
        <div
          data-testid="scanner-disabled-panel"
          role="status"
          className="rounded-[10px] bg-[#F7F8F5] border border-[#E1E5DF] p-4 space-y-2 text-sm text-[#182E2A]"
        >
          <div className="flex items-start gap-2">
            <IconInfo className="w-5 h-5 text-[#15594B] shrink-0 mt-0.5" />
            <div className="space-y-1 min-w-0">
              <p className="font-bold">المسح الضوئي المباشر متوقف حالياً</p>
              <p className={`text-xs text-[#586B65] leading-relaxed ${SCANNER_MESSAGE_CLASS}`}>
                {scannerUiConfig.messageAr ||
                  'المسح الضوئي من الاسكانر غير متاح حالياً لحين التحقق الفعلي من جهاز Ricoh Aficio SP 3500SF.'}
              </p>
              <p className="text-xs text-[#586B65]">
                يمكنك متابعة إرفاق المستندات عبر زر <strong>«رفع مستند للملف»</strong>.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Permission Denied State */}
      {scannerUiConfig.enabled && !canWriteDocuments && (
        <div
          data-testid="scanner-permission-denied"
          role="alert"
          className="rounded-[10px] bg-red-50 border border-red-200 p-4 text-sm text-[#A4262C] space-y-1"
        >
          <p className="font-bold">لا توجد صلاحية لإضافة المستندات</p>
          <p className="text-xs">
            حسابك لا يملك صلاحية مسح أو رفع مستندات جديدة لهذا الملف.
          </p>
        </div>
      )}

      {/* Unsupported Browser State */}
      {scannerUiConfig.enabled && canWriteDocuments && !browserSupported && (
        <div
          data-testid="scanner-unsupported-browser"
          role="alert"
          className="rounded-[10px] bg-red-50 border border-red-200 p-4 text-sm text-[#A4262C] space-y-2"
        >
          <p className="font-bold">المتصفح الحالي لا يدعم المسح الضوئي المباشر</p>
          <p className="text-xs leading-relaxed">
            يتطلب المسح المباشر متصفحاً حديثاً يدعم واجهات الاتصال الحديثة. يمكنك
            استخدام «رفع مستند للملف» كبديل آمن.
          </p>
        </div>
      )}

      {/* Active Hardware / Simulator Workflow */}
      {canInitializeHardware && (
        <div className="space-y-5">
          {/* Status Loading */}
          {statusLoading && (
            <div
              data-testid="scanner-status-loading"
              role="status"
              aria-live="polite"
              className="rounded-[10px] bg-[#F7F8F5] border border-[#E1E5DF] px-4 py-3 text-sm text-[#586B65] flex items-center gap-2"
            >
              <IconRefresh className="w-4 h-4 text-[#15594B] animate-spin motion-reduce:animate-none shrink-0" />
              <span>جارٍ التحقق من حالة الاسكانر والإعدادات المدعومة...</span>
            </div>
          )}

          {/* Status Error */}
          {!statusLoading && statusError && (
            <div
              data-testid="scanner-status-error"
              role="alert"
              className="rounded-[10px] bg-red-50 border border-red-200 p-4 space-y-3 text-sm text-[#A4262C]"
            >
              <div className="flex items-start gap-2">
                <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0">
                  <p className={`font-bold ${SCANNER_MESSAGE_CLASS}`}>{statusError.messageAr}</p>
                  {statusError.guidanceAr && (
                    <p className={`text-xs ${SCANNER_MESSAGE_CLASS}`}>{statusError.guidanceAr}</p>
                  )}
                </div>
              </div>
              <button
                type="button"
                data-testid="scanner-refresh-status-button"
                onClick={() => void handleRefreshStatus()}
                className={SCANNER_SECONDARY_BUTTON_CLASS}
              >
                <IconRefresh className="w-4 h-4 text-[#15594B]" />
                <span>تحديث الحالة</span>
              </button>
            </div>
          )}

          {/* Device Card & Pairing */}
          {!statusLoading && status && device && (
            <div className="rounded-[10px] bg-[#F7F8F5] border border-[#E1E5DF] p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid="scanner-device-model"
                      className="text-sm font-bold text-[#162E2A]"
                    >
                      <bdi dir="ltr">{device.model}</bdi>
                    </span>
                    {isRemoteHelperMode ? (
                      <span
                        data-testid="scanner-remote-helper-status"
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[9px] border text-xs font-semibold ${remoteHelperMeta.badgeClass}`}
                      >
                        {remoteHelperMeta.kind === 'ready' ? (
                          <IconCheck className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <IconWarning className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>{remoteHelperMeta.labelAr}</span>
                      </span>
                    ) : (
                      <span
                        data-testid="scanner-device-connection-status"
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[9px] border text-xs font-semibold ${
                          !device.driverAvailable || !device.online
                            ? 'bg-red-50 text-[#A4262C] border-red-200'
                            : 'bg-emerald-50 text-[#15594B] border-emerald-200'
                        }`}
                      >
                        {!device.driverAvailable ? (
                          <>
                            <IconWarning className="w-3.5 h-3.5 shrink-0" />
                            <span>التعريف غير متاح</span>
                          </>
                        ) : !device.online ? (
                          <>
                            <IconWarning className="w-3.5 h-3.5 shrink-0" />
                            <span>غير متصل</span>
                          </>
                        ) : (
                          <>
                            <IconCheck className="w-3.5 h-3.5 shrink-0" />
                            <span>متصل وجاهز</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>
                  {isRemoteHelperMode && (
                    <p
                      data-testid="scanner-remote-pc-required-note"
                      className={`text-xs font-semibold text-[#805C24] bg-[#FBF3DF] border border-[#EACA88] rounded-[9px] px-2.5 py-1.5 ${SCANNER_MESSAGE_CLASS}`}
                    >
                      {REMOTE_PC_REQUIRED_NOTE_AR}
                    </p>
                  )}
                  {isRemoteHelperMode && remoteDevice && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#586B65]">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[8px] border border-[#E1E5DF] bg-white">
                        <span>برنامج الكمبيوتر:</span>
                        <strong
                          className={
                            remoteDevice.helperOnline ? 'text-[#15594B]' : 'text-[#A4262C]'
                          }
                        >
                          {remoteDevice.helperOnline ? 'متصل' : 'غير متصل'}
                        </strong>
                      </span>
                      <span
                        data-testid="scanner-device-connection-status"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[8px] border border-[#E1E5DF] bg-white"
                      >
                        <span>الماسح:</span>
                        <strong
                          className={
                            remoteDevice.scannerOnline && remoteDevice.driverAvailable
                              ? 'text-[#15594B]'
                              : 'text-[#805C24]'
                          }
                        >
                          {remoteDevice.scannerOnline && remoteDevice.driverAvailable
                            ? 'جاهز'
                            : 'غير متاح'}
                        </strong>
                      </span>
                      <span className="text-[11px] text-[#586B65]">
                        آخر إشارة اتصال:{' '}
                        <bdi>
                          {remoteDevice.lastHeartbeatAt
                            ? formatCairoInstantArabic(remoteDevice.lastHeartbeatAt)
                            : 'لم تُسجّل إشارة بعد'}
                        </bdi>
                      </span>
                    </div>
                  )}
                  <p className="text-xs text-[#586B65] leading-relaxed">
                    الأوضاع المدعومة:{' '}
                    {device.supportedColorModes
                      .map((m) => SCANNER_COLOR_MODE_LABELS_AR[m])
                      .join('، ')}
                    {' • '}
                    الدقة:{' '}
                    <bdi dir="ltr">
                      {device.supportedDpis.join(' / ')} DPI
                    </bdi>
                    {' • '}
                    أقصى سعة ADF:{' '}
                    <span>{toArabicDigits(maxAdfSheets)} ورقة</span>
                  </p>
                  {!device.supportsDuplex && (
                    <p
                      data-testid="scanner-duplex-note"
                      className="text-xs text-[#586B65] font-medium"
                    >
                      مسح وجه واحد فقط (الجهاز لا يدعم المسح على الوجهين)
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  data-testid="scanner-refresh-status-button"
                  disabled={isBusy}
                  onClick={() => void handleRefreshStatus()}
                  className={SCANNER_SECONDARY_BUTTON_CLASS}
                >
                  <IconRefresh className="w-4 h-4 text-[#15594B]" />
                  <span>تحديث الحالة</span>
                </button>
              </div>

              {/* Pairing Section */}
              {isRemoteHelperMode ? (
                status.pairingRequired || !activePairing ? (
                  <div className="pt-3 border-t border-[#E1E5DF] space-y-3">
                    {pendingRemoteChallenge?.status === 'PENDING_OWNER_CONFIRMATION' ? (
                      <div className="rounded-[10px] bg-white border border-[#15594B]/40 p-3.5 space-y-3">
                        <div className="space-y-1">
                          <p className="text-sm font-bold text-[#162E2A]">
                            طلب اقتران جديد من كمبيوتر المكتب
                          </p>
                          <p className={`text-xs text-[#586B65] ${SCANNER_MESSAGE_CLASS}`}>
                            الجهاز الطالب:{' '}
                            <strong className="text-[#162E2A]">
                              {pendingRemoteChallenge.claimedByLabel || 'كمبيوتر غير مسمى'}
                            </strong>
                            {pendingRemoteChallenge.claimedHelperVersion ? (
                              <>
                                {' • '}الإصدار:{' '}
                                <bdi dir="ltr">
                                  {pendingRemoteChallenge.claimedHelperVersion}
                                </bdi>
                              </>
                            ) : null}
                          </p>
                          <p className="text-xs text-[#586B65]">
                            تحقق أن رمز التأكيد التالي يطابق تماماً ما يظهر على شاشة الكمبيوتر:
                          </p>
                          <div
                            data-testid="scanner-remote-confirmation-code"
                            className="inline-flex items-center px-3.5 py-2 rounded-[9px] bg-[#E8F2ED] border border-[#15594B]/30 text-lg font-bold tracking-widest text-[#15594B]"
                          >
                            <bdi dir="ltr">
                              {pendingRemoteChallenge.confirmationCode ?? '—'}
                            </bdi>
                          </div>
                        </div>

                        <div className="min-w-0">
                          <label
                            htmlFor={`scanner-remote-label-${matterId}`}
                            className="block text-xs font-semibold text-[#586B65] mb-1"
                          >
                            اسم تعريفي للكمبيوتر (اختياري)
                          </label>
                          <input
                            id={`scanner-remote-label-${matterId}`}
                            type="text"
                            maxLength={120}
                            value={remoteDeviceLabelInput}
                            onChange={(e) => setRemoteDeviceLabelInput(e.target.value)}
                            placeholder="مثال: كمبيوتر مكتب المحامي"
                            className={SCANNER_INPUT_CLASS}
                            disabled={isBusy}
                          />
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-testid="scanner-remote-confirm-button"
                            disabled={isBusy}
                            onClick={() => void handleConfirmRemoteChallenge('CONFIRM')}
                            className={SCANNER_PRIMARY_BUTTON_CLASS}
                          >
                            <IconCheck className="w-4 h-4 shrink-0" />
                            <span>تأكيد اقتران هذا الكمبيوتر</span>
                          </button>
                          <button
                            type="button"
                            data-testid="scanner-remote-reject-button"
                            disabled={isBusy}
                            onClick={() => void handleConfirmRemoteChallenge('REJECT')}
                            className={SCANNER_DANGER_BUTTON_CLASS}
                          >
                            <span>رفض</span>
                          </button>
                        </div>
                      </div>
                    ) : pendingRemoteChallenge?.status === 'OPEN' ? (
                      <div className="rounded-[10px] bg-white border border-[#E1E5DF] p-3.5 space-y-3">
                        <p className="text-sm font-bold text-[#162E2A]">
                          بانتظار إدخال رمز الاقتران على كمبيوتر المكتب
                        </p>
                        {remoteOneTimePairingCode ? (
                          <div className="space-y-1.5">
                            <p className="text-xs text-[#586B65]">
                              يُعرض هذا الرمز مرة واحدة فقط في ذاكرة الصفحة الحالية — لا يُحفظ في المتصفح:
                            </p>
                            <div
                              data-testid="scanner-remote-pairing-code"
                              className="inline-flex items-center px-4 py-2 rounded-[9px] bg-[#E8F2ED] border border-[#15594B]/30 text-lg font-bold tracking-widest text-[#15594B] select-all"
                            >
                              <bdi dir="ltr">{remoteOneTimePairingCode}</bdi>
                            </div>
                          </div>
                        ) : (
                          <p
                            data-testid="scanner-remote-pairing-code-hidden"
                            className="text-xs text-[#805C24] bg-[#FBF3DF] border border-[#EACA88] rounded-[9px] px-3 py-2"
                          >
                            الرمز يُعرض مرة واحدة فقط عند الإنشاء. أدخل الرمز في برنامج المسح على كمبيوتر المكتب أو أنشئ رمزاً جديداً.
                          </p>
                        )}
                        <p className="text-xs text-[#586B65]">
                          تنتهي صلاحية الطلب في:{' '}
                          <bdi>
                            {formatCairoInstantArabic(
                              remoteChallengeExpiresAt ?? pendingRemoteChallenge.expiresAt
                            )}
                          </bdi>
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-[#15594B] font-medium inline-flex items-center gap-1.5">
                            <IconRefresh className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none shrink-0" />
                            <span>جارٍ انتظار استجابة برنامج المسح...</span>
                          </span>
                          <button
                            type="button"
                            data-testid="scanner-remote-create-challenge-button"
                            disabled={isBusy}
                            onClick={() => void handleCreateRemoteChallenge()}
                            className={SCANNER_SECONDARY_BUTTON_CLASS}
                          >
                            إنشاء رمز اقتران جديد
                          </button>
                        </div>
                      </div>
                    ) : (
                      <form
                        onSubmit={(e) => void handleCreateRemoteChallenge(e)}
                        className="flex flex-col sm:flex-row sm:items-end gap-2.5"
                      >
                        <div className="flex-1 min-w-0">
                          <label
                            htmlFor={`scanner-remote-label-${matterId}`}
                            className="block text-xs font-semibold text-[#586B65] mb-1"
                          >
                            اسم كمبيوتر المكتب (اختياري)
                          </label>
                          <input
                            id={`scanner-remote-label-${matterId}`}
                            type="text"
                            maxLength={120}
                            value={remoteDeviceLabelInput}
                            onChange={(e) => setRemoteDeviceLabelInput(e.target.value)}
                            placeholder="مثال: كمبيوتر مكتب المحامي"
                            className={SCANNER_INPUT_CLASS}
                            disabled={isBusy}
                          />
                        </div>
                        <button
                          type="submit"
                          data-testid="scanner-remote-create-challenge-button"
                          disabled={isBusy}
                          className={SCANNER_PRIMARY_BUTTON_CLASS}
                        >
                          {isRemotePairingAction
                            ? 'جارٍ إنشاء الرمز...'
                            : 'إنشاء رمز اقتران للكمبيوتر'}
                        </button>
                      </form>
                    )}
                  </div>
                ) : (
                  <div className="pt-3 border-t border-[#E1E5DF] flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-[#15594B] font-semibold inline-flex items-center gap-1.5 min-w-0">
                      <IconCheck className="w-4 h-4 shrink-0" />
                      <span className={SCANNER_MESSAGE_CLASS}>
                        كمبيوتر المكتب المقترن:{' '}
                        <strong>
                          <bdi>{remoteDevice?.displayName ?? activePairing.displayName}</bdi>
                        </strong>
                      </span>
                    </span>
                    <button
                      type="button"
                      data-testid="scanner-unpair-button"
                      disabled={isBusy}
                      onClick={() => void handleUnpairDevice()}
                      className={SCANNER_SECONDARY_BUTTON_CLASS}
                    >
                      إلغاء الاقتران
                    </button>
                  </div>
                )
              ) : status.pairingRequired || !activePairing ? (
                <form
                  onSubmit={(e) => void handlePairDevice(e)}
                  className="pt-3 border-t border-[#E1E5DF] flex flex-col sm:flex-row sm:items-end gap-2.5"
                >
                  <div className="flex-1 min-w-0">
                    <label
                      htmlFor={`scanner-pairing-code-${matterId}`}
                      className="block text-xs font-semibold text-[#586B65] mb-1"
                    >
                      رمز الاقتران (اختياري إن كان الجهاز يطلبه)
                    </label>
                    <input
                      id={`scanner-pairing-code-${matterId}`}
                      data-testid="scanner-pairing-code-input"
                      type="text"
                      autoComplete="one-time-code"
                      dir="ltr"
                      minLength={6}
                      maxLength={64}
                      value={pairingCode}
                      onChange={(e) => setPairingCode(e.target.value)}
                      placeholder="اختياري — 6 أحرف على الأقل"
                      className={SCANNER_INPUT_CLASS}
                      disabled={isBusy}
                    />
                  </div>
                  <button
                    type="submit"
                    data-testid="scanner-pair-button"
                    disabled={isBusy}
                    className={SCANNER_PRIMARY_BUTTON_CLASS}
                  >
                    {isPairing ? 'جارٍ الاقتران...' : 'اقتران الاسكانر'}
                  </button>
                </form>
              ) : (
                <div className="pt-3 border-t border-[#E1E5DF] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-[#15594B] font-semibold inline-flex items-center gap-1.5">
                    <IconCheck className="w-4 h-4 shrink-0" />
                    <span>
                      الجهاز مقترن بهذه الجلسة (<bdi dir="ltr">{activePairing.displayName}</bdi>)
                    </span>
                  </span>
                  <button
                    type="button"
                    data-testid="scanner-unpair-button"
                    disabled={isBusy}
                    onClick={() => void handleUnpairDevice()}
                    className={SCANNER_SECONDARY_BUTTON_CLASS}
                  >
                    إلغاء الاقتران
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Live Status / Progress Banner */}
          {statusBanner && !finalizedDocument && (
            <div
              data-testid="scanner-capturing-status"
              role="status"
              aria-live="polite"
              className="rounded-[9px] bg-[#E8F2ED] border border-[#B6C7BF] px-4 py-3 text-sm text-[#15594B] flex items-center gap-2 font-medium"
            >
              {(isCapturing ||
                isRemoteJobPolling ||
                isFinalizing ||
                isMutatingPages ||
                isPairing ||
                isRemotePairingAction) && (
                <IconRefresh className="w-4 h-4 animate-spin motion-reduce:animate-none shrink-0" />
              )}
              <span className={SCANNER_MESSAGE_CLASS}>{statusBanner}</span>
            </div>
          )}

          {hasLiveJob && shortfalls.length > 0 && !finalizedDocument && (
            <div
              id={`scanner-shortfall-${matterId}`}
              data-testid="scanner-shortfall-alert"
              role="alert"
              className="rounded-[10px] bg-[#FBF3DF] border border-[#EACA88] p-4 space-y-1 text-sm text-[#805C24]"
            >
              <h4 className="font-bold">الدفعة غير مكتملة</h4>
              {shortfalls.map(({ received, requested }, index) => (
                <p key={index}>
                  استلمنا {toArabicDigits(received)} من {toArabicDigits(requested)} فقط.
                </p>
              ))}
              <p>راجع الصفحات وأضف أي أوراق ناقصة قبل الحفظ.</p>
            </div>
          )}

          {/* Warnings Banner (e.g., MISSING_PAGE_DROP) */}
          {activeJob && activeJob.warnings.length > 0 && !finalizedDocument && (
            <div
              data-testid="scanner-warnings-banner"
              role="alert"
              className="rounded-[10px] bg-[#FBF3DF] border border-[#EACA88] p-4 space-y-2 text-sm text-[#805C24]"
            >
              <div className="flex items-start gap-2 font-bold">
                <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
                <span>تنبيهات تحتاج مراجعة قبل الحفظ</span>
              </div>
              <ul className="space-y-1.5 text-xs list-disc pr-5">
                {activeJob.warnings.map((w, idx) => (
                  <li key={`${w.code}-${idx}`} className={SCANNER_MESSAGE_CLASS}>
                    <span className="font-semibold">{w.messageAr}</span>
                    {w.missingPageNumbers && w.missingPageNumbers.length > 0 && (
                      <span className="block mt-0.5">
                        الأوراق المفقودة المحتملة:{' '}
                        <strong>
                          {w.missingPageNumbers.map((n) => toArabicDigits(n)).join('، ')}
                        </strong>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Actionable Error Banner */}
          {panelError && !finalizedDocument && (
            <div
              data-testid="scanner-error-banner"
              role="alert"
              className="rounded-[10px] bg-red-50 border border-red-200 p-4 space-y-3 text-sm text-[#A4262C]"
            >
              <div className="flex items-start gap-2 min-w-0">
                <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0">
                  <p className={`font-bold ${SCANNER_MESSAGE_CLASS}`}>{panelError.messageAr}</p>
                  {panelError.guidanceAr && (
                    <p className={`text-xs leading-relaxed ${SCANNER_MESSAGE_CLASS}`}>
                      {panelError.guidanceAr}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {panelError.needsJobRefresh && activeJob && (
                  <button
                    type="button"
                    data-testid="scanner-refresh-job-button"
                    disabled={isBusy && !isRemoteJobPolling}
                    onClick={() => void refetchJob(activeJob.jobId, { clearError: true })}
                    className={SCANNER_SECONDARY_BUTTON_CLASS}
                  >
                    <IconRefresh className="w-4 h-4 text-[#15594B]" />
                    <span>تحديث الحالة</span>
                  </button>
                )}
                {panelError.retryable &&
                  panelError.lastFailedOperation === 'capture' &&
                  activePairing && (
                    <button
                      type="button"
                      data-testid="scanner-retry-button"
                      disabled={captureDisabled}
                      onClick={() => void handleCapture()}
                      className={SCANNER_SECONDARY_BUTTON_CLASS}
                    >
                      <IconRefresh className="w-4 h-4 text-[#15594B]" />
                      <span>إعادة المحاولة</span>
                    </button>
                  )}
                {panelError.retryable &&
                  panelError.lastFailedOperation === 'finalize' &&
                  activeJob && (
                    <button
                      type="button"
                      data-testid="scanner-retry-button"
                      disabled={isBusy}
                      onClick={() => void executeFinalize(duplicateMatches.length > 0)}
                      className={SCANNER_SECONDARY_BUTTON_CLASS}
                    >
                      <IconRefresh className="w-4 h-4 text-[#15594B]" />
                      <span>إعادة المحاولة بنفس الطلب</span>
                    </button>
                  )}
              </div>
            </div>
          )}

          {/* Confirmed Success Card */}
          {finalizedDocument && (
            <div
              data-testid="scanner-success-panel"
              role="status"
              aria-live="polite"
              className="rounded-[12px] bg-emerald-50 border border-emerald-300 p-4 sm:p-5 space-y-3 text-[#162E2A]"
            >
              <div className="flex items-start gap-2.5">
                <IconCheck className="w-5 h-5 text-[#15594B] shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0">
                  <h4 className="text-base font-bold text-[#15594B]">
                    تم حفظ المستند بنجاح
                  </h4>
                  <p className={`text-sm font-semibold ${SCANNER_MESSAGE_CLASS}`}>
                    {finalizedDocument.title}
                  </p>
                  <p className="text-xs text-[#586B65]">
                    عدد الصفحات المحفوظة:{' '}
                    <strong>{toArabicDigits(sortedPages.length)}</strong>
                    {' • '}
                    <span>{UNSCANNED_POLICY_NOTICE_AR}</span>
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href={`/documents/${finalizedDocument.id}`}
                  data-testid="scanner-open-saved-document"
                  className={SCANNER_PRIMARY_BUTTON_CLASS}
                >
                  <IconDocument className="w-4 h-4" />
                  <span>فتح المستند المحفوظ</span>
                </Link>
                <button
                  type="button"
                  data-testid="scanner-new-scan-button"
                  onClick={handleStartAnotherScan}
                  className={SCANNER_SECONDARY_BUTTON_CLASS}
                >
                  مسح مستند آخر
                </button>
              </div>
            </div>
          )}

          {/* Expired Job State */}
          {activeJob?.state === 'EXPIRED' && !finalizedDocument && (
            <div
              role="alert"
              className="rounded-[10px] bg-[#FBF3DF] border border-[#EACA88] p-4 space-y-2 text-sm text-[#805C24]"
            >
              <p className="font-bold">انتهت مهلة جلسة المسح</p>
              <p className="text-xs">
                لأسباب الخصوصية أُغلقت الجلسة المؤقتة. ابدأ جلسة مسح جديدة للمتابعة.
              </p>
              <button
                type="button"
                onClick={handleStartAnotherScan}
                className={SCANNER_SECONDARY_BUTTON_CLASS}
              >
                بدء جلسة مسح جديدة
              </button>
            </div>
          )}

          {/* Capture Settings & Controls */}
          {!statusLoading && device && !finalizedDocument && activeJob?.state !== 'EXPIRED' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 min-w-0">
                {/* Proceeding Binding (locked once job opens) */}
                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-proceeding-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    القضية القضائية المرتبطة (اختياري)
                  </label>
                  <select
                    id={`scanner-proceeding-${matterId}`}
                    data-testid="scanner-proceeding-select"
                    value={activeJob ? (activeJob.proceedingId ?? '') : selectedProceedingId}
                    onChange={(e) => setSelectedProceedingId(e.target.value)}
                    disabled={hasLiveJob || isBusy}
                    className={SCANNER_INPUT_CLASS}
                  >
                    <option value="">على مستوى ملف الشغل بالكامل</option>
                    {proceedings.map((pr) => (
                      <option key={pr.id} value={pr.id}>
                        {pr.label}
                      </option>
                    ))}
                  </select>
                  {hasLiveJob && (
                    <p className="text-[11px] text-[#586B65] mt-1">
                      مرتبطة بالجلسة المفتوحة لمنع الخلط بين القضايا.
                    </p>
                  )}
                </div>

                {/* Source */}
                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-source-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    مصدر الورق
                  </label>
                  <select
                    id={`scanner-source-${matterId}`}
                    data-testid="scanner-source-select"
                    value={source}
                    onChange={(e) => handleSourceChange(e.target.value as ScannerSource)}
                    disabled={isBusy}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {device.supportedSources.map((src) => (
                      <option key={src} value={src}>
                        {SCANNER_SOURCE_LABELS_AR[src]}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Paper Size */}
                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-paper-size-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    مقاس الورق
                  </label>
                  <select
                    id={`scanner-paper-size-${matterId}`}
                    data-testid="scanner-paper-size-select"
                    value={source === 'FLATBED' && paperSize === 'LEGAL' ? 'A4' : paperSize}
                    onChange={(e) => setPaperSize(e.target.value as ScannerPaperSize)}
                    disabled={isBusy}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {device.supportedPaperSizes
                      .filter((sz) => (source === 'FLATBED' ? sz !== 'LEGAL' : true))
                      .map((sz) => (
                        <option key={sz} value={sz}>
                          {SCANNER_PAPER_SIZE_LABELS_AR[sz]}
                        </option>
                      ))}
                  </select>
                </div>

                {/* DPI */}
                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-dpi-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    دقة المسح (<bdi dir="ltr">DPI</bdi>)
                  </label>
                  <select
                    id={`scanner-dpi-${matterId}`}
                    data-testid="scanner-dpi-select"
                    value={dpi}
                    onChange={(e) => setDpi(Number(e.target.value))}
                    disabled={isBusy}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {device.supportedDpis.map((d) => (
                      <option key={d} value={d}>
                        {d} DPI
                      </option>
                    ))}
                  </select>
                </div>

                {/* Color Mode */}
                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-color-mode-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    وضع الألوان
                  </label>
                  <select
                    id={`scanner-color-mode-${matterId}`}
                    data-testid="scanner-color-mode-select"
                    value={colorMode}
                    onChange={(e) => setColorMode(e.target.value as ScannerColorMode)}
                    disabled={isBusy}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {device.supportedColorModes.map((mode) => (
                      <option key={mode} value={mode}>
                        {SCANNER_COLOR_MODE_LABELS_AR[mode]}
                      </option>
                    ))}
                  </select>
                </div>

                {source === 'ADF' && (
                  <fieldset
                    disabled={isBusy || remainingPages === 0}
                    className="min-w-0 col-span-full text-sm text-[#182E2A]"
                  >
                    <legend className="font-semibold">طريقة سحب الأوراق</legend>
                    <div className="flex flex-wrap gap-x-5 gap-y-1">
                      <label className="inline-flex items-center min-h-[44px] gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name={`scanner-batch-mode-${matterId}`}
                          data-testid="scanner-batch-auto"
                          checked={automaticAdf}
                          onChange={() => setAutomaticAdf(true)}
                          className="w-4 h-4 accent-[#15594B] focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        />
                        مسح كل الأوراق المتاحة
                      </label>
                      <label className="inline-flex items-center min-h-[44px] gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name={`scanner-batch-mode-${matterId}`}
                          data-testid="scanner-batch-manual"
                          checked={!automaticAdf}
                          onChange={() => setAutomaticAdf(false)}
                          className="w-4 h-4 accent-[#15594B] focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        />
                        تحديد عدد الأوراق
                      </label>
                    </div>
                    {scanAll && remainingPages > 0 && (
                      <p className="text-sm text-[#586B65]">
                        يتوقف المسح عند نفاد الورق أو بلوغ حد الدفعة ({toArabicDigits(effectiveMaxBatch)} ورقة).
                      </p>
                    )}
                  </fieldset>
                )}
                {!scanAll && (
                  <div className="min-w-0">
                    <label
                      htmlFor={`scanner-batch-count-${matterId}`}
                      className="block text-xs font-semibold text-[#586B65] mb-1"
                    >
                      عدد الأوراق في الدفعة
                    </label>
                    <input
                      id={`scanner-batch-count-${matterId}`}
                      data-testid="scanner-batch-count-input"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      dir="ltr"
                      value={manualAdf ? batchPageCount : '1'}
                      onChange={(e) => setBatchPageCount(e.target.value)}
                      disabled={isBusy || !manualAdf || remainingPages === 0}
                      aria-invalid={manualAdf && !validBatch && remainingPages > 0}
                      aria-describedby={`scanner-batch-hint-${matterId}`}
                      className={SCANNER_INPUT_CLASS}
                    />
                    <p
                      id={`scanner-batch-hint-${matterId}`}
                      aria-live="polite"
                      className={`text-sm mt-1 ${!validBatch ? 'text-[#A4262C]' : 'text-[#586B65]'}`}
                    >
                      {source === 'FLATBED'
                        ? 'الزجاج المسطح يمسح ورقة واحدة في كل مرة.'
                        : remainingPages > 0 &&
                          `أدخل عددًا صحيحًا من ١ إلى ${toArabicDigits(effectiveMaxBatch)}.`}
                    </p>
                  </div>
                )}
              </div>

              <div className="space-y-1 text-sm text-[#586B65] leading-relaxed">
                <p data-testid="scanner-remaining-pages" role="status">
                  المتبقي في المستند: {toArabicDigits(remainingPages)} من {toArabicDigits(maxPages)} صفحة.
                  {' '}الحد الأقصى للحجم: <bdi dir="ltr">{formatBytesLtr(maxTotalBytes)}</bdi>.
                </p>
                {remainingPages === 0 ? (
                  <p>اكتمل عدد الصفحات. راجع المستند واحفظه أو احذف صفحة لإضافة أخرى.</p>
                ) : (
                  <p>يمكنك إضافة دفعات أخرى وترتيب الصفحات قبل حفظها في ملف <bdi dir="ltr">PDF</bdi> واحد.</p>
                )}
                {isRemoteHelperMode && activePairing && (
                  <p className="font-semibold text-[#182E2A]">
                    يبدأ المسح فور طلبه على كمبيوتر المكتب المقترن دون تأكيد إضافي.
                  </p>
                )}
              </div>

              {/* Duplex toggle rendered ONLY when hardware explicitly reports supportsDuplex === true */}
              {device.supportsDuplex === true && (
                <label className="inline-flex items-center gap-2 min-h-[44px] px-3 py-2 rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] text-sm text-[#182E2A] cursor-pointer focus-within:ring-2 focus-within:ring-[#15594B]">
                  <input
                    data-testid="scanner-duplex-checkbox"
                    type="checkbox"
                    checked={duplex}
                    onChange={(e) => setDuplex(e.target.checked)}
                    disabled={isBusy}
                    className="w-4 h-4 accent-[#15594B]"
                  />
                  <span>مسح على الوجهين (Duplex)</span>
                </label>
              )}

              {/* Primary Capture Action Row */}
              <div className="flex flex-wrap items-center gap-2.5">
                {!hasLiveJob || sortedPages.length === 0 ? (
                  <button
                    type="button"
                    data-testid="scanner-start-capture-button"
                    disabled={captureDisabled}
                    onClick={() => void handleCapture()}
                    className={SCANNER_PRIMARY_BUTTON_CLASS}
                  >
                    <ScannerDeviceIcon className="w-4 h-4" />
                    <span>
                      {isCapturing || isRemoteJobPolling ? 'جارٍ المسح...' : 'ابدأ المسح الضوئي'}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="scanner-add-pages-button"
                    disabled={captureDisabled}
                    onClick={() => void handleCapture()}
                    className={SCANNER_PRIMARY_BUTTON_CLASS}
                  >
                    <ScannerDeviceIcon className="w-4 h-4" />
                    <span>
                      {isCapturing || isRemoteJobPolling ? 'جارٍ المسح...' : 'إضافة صفحات أخرى'}
                    </span>
                  </button>
                )}

                {(isCapturing || isRemoteJobPolling || hasLiveJob) && (
                  <button
                    type="button"
                    data-testid="scanner-cancel-job-button"
                    disabled={isFinalizing}
                    onClick={() => void handleCancelJob()}
                    className={SCANNER_DANGER_BUTTON_CLASS}
                  >
                    <IconTrash className="w-4 h-4" />
                    <span>
                      {isCapturing || isRemoteJobPolling
                        ? 'إيقاف / إلغاء المسح'
                        : 'إلغاء جلسة المسح'}
                    </span>
                  </button>
                )}

                {activeJob && (
                  <span className="text-xs text-[#586B65] font-medium">
                    الحالة: {SCANNER_JOB_STATE_LABELS_AR[activeJob.state]}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Page Review Workspace */}
          {activeJob && sortedPages.length > 0 && !finalizedDocument && (
            <div
              data-testid="scanner-pages-workspace"
              className="pt-4 border-t border-[#E1E5DF] space-y-4"
            >
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div className="space-y-0.5 min-w-0">
                  <h4
                    data-testid="scanner-page-count-counter"
                    role="status"
                    aria-live="polite"
                    className="text-sm font-bold text-[#162E2A]"
                  >
                    إجمالي الصفحات: {toArabicDigits(sortedPages.length)} من {toArabicDigits(maxPages)}
                  </h4>
                  <p className="text-xs text-[#586B65]">
                    الحجم المستخدم:{' '}
                    <bdi dir="ltr">
                      {formatBytesLtr(totalBytes)} / {formatBytesLtr(maxTotalBytes)}
                    </bdi>
                  </p>
                </div>

                <div
                  className="w-full sm:w-48 h-2.5 rounded-full bg-[#E1E5DF] overflow-hidden"
                  role="progressbar"
                  aria-label="نسبة الحجم المستخدم من الحد الأقصى"
                  aria-valuenow={bytesPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full transition-all motion-reduce:transition-none ${
                      bytesPercent >= 90 ? 'bg-[#A4262C]' : 'bg-[#15594B]'
                    }`}
                    style={{ width: `${bytesPercent}%` }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {sortedPages.map((page, idx) => (
                  <article
                    key={page.id}
                    data-testid={`scanner-page-card-${page.id}`}
                    data-page-number={page.pageNumber}
                    data-order-index={page.orderIndex}
                    className="rounded-[10px] border border-[#E1E5DF] bg-white p-3 space-y-3 min-w-0 overflow-hidden"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                      <span className="font-bold text-[#162E2A]">
                        صفحة {toArabicDigits(idx + 1)} من {toArabicDigits(sortedPages.length)}
                      </span>
                      <span className="px-2 py-0.5 rounded-[7px] bg-[#F7F8F5] border border-[#E1E5DF] text-[#586B65] font-semibold">
                        ورقة رقم {toArabicDigits(page.pageNumber)}
                      </span>
                    </div>

                    <div className="aspect-square w-full rounded-[8px] bg-[#F7F8F5] border border-[#E1E5DF] overflow-hidden flex items-center justify-center p-2">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={page.previewUrl}
                        alt={`معاينة الصفحة ${idx + 1} (ورقة أصلية رقم ${page.pageNumber})`}
                        data-testid={`scanner-page-preview-${page.id}`}
                        referrerPolicy="no-referrer"
                        decoding="async"
                        className="max-w-full max-h-full object-contain transition-transform duration-150 motion-reduce:transition-none"
                        style={{
                          transform: `rotate(${page.rotation}deg) scale(${
                            page.rotation === 90 || page.rotation === 270 ? 0.7 : 1
                          })`,
                        }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-[#586B65]">
                      <span>
                        التدوير: <bdi dir="ltr">{page.rotation}°</bdi>
                      </span>
                      <span>
                        <bdi dir="ltr">
                          {page.dpi} DPI • {formatBytesLtr(page.sizeBytes)}
                        </bdi>
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        data-testid={`scanner-page-rotate-${page.id}`}
                        aria-label={`تدوير الورقة رقم ${page.pageNumber} بمقدار 90 درجة`}
                        disabled={metadataLocked}
                        onClick={() => handleRotatePage(page)}
                        className={`${SCANNER_SECONDARY_BUTTON_CLASS} text-xs px-2.5 flex-1 min-w-[96px]`}
                      >
                        <RotateCwIcon className="w-3.5 h-3.5 text-[#15594B] shrink-0" />
                        <span>تدوير ٩٠°</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`scanner-page-move-prev-${page.id}`}
                        aria-label={`نقل الورقة رقم ${page.pageNumber} للأمام`}
                        disabled={metadataLocked || idx === 0}
                        onClick={() => handleMovePage(idx, 'prev')}
                        className={`${SCANNER_SECONDARY_BUTTON_CLASS} text-xs px-2.5 flex-1 min-w-[90px]`}
                      >
                        <IconChevronRight className="w-3.5 h-3.5 shrink-0" />
                        <span>للأمام</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`scanner-page-move-next-${page.id}`}
                        aria-label={`نقل الورقة رقم ${page.pageNumber} للخلف`}
                        disabled={metadataLocked || idx === sortedPages.length - 1}
                        onClick={() => handleMovePage(idx, 'next')}
                        className={`${SCANNER_SECONDARY_BUTTON_CLASS} text-xs px-2.5 flex-1 min-w-[90px]`}
                      >
                        <IconChevronLeft className="w-3.5 h-3.5 shrink-0" />
                        <span>للخلف</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`scanner-page-rescan-${page.id}`}
                        aria-label={`إعادة مسح الورقة رقم ${page.pageNumber}`}
                        disabled={metadataLocked || !canCaptureFromDevice}
                        onClick={() => handleRescanPage(page)}
                        className={`${SCANNER_SECONDARY_BUTTON_CLASS} text-xs px-2.5 flex-1 min-w-[96px]`}
                      >
                        <IconRefresh className="w-3.5 h-3.5 text-[#15594B] shrink-0" />
                        <span>إعادة مسح</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`scanner-page-delete-${page.id}`}
                        aria-label={`حذف الورقة رقم ${page.pageNumber}`}
                        disabled={metadataLocked}
                        onClick={() => handleDeletePage(page)}
                        className={`${SCANNER_DANGER_BUTTON_CLASS} text-xs px-2.5 flex-1 min-w-[80px]`}
                      >
                        <IconTrash className="w-3.5 h-3.5 shrink-0" />
                        <span>حذف</span>
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )}
          {/* Save Metadata & Explicit Confirmation */}
          {activeJob && sortedPages.length > 0 && !finalizedDocument && (
            <div
              data-testid="scanner-finalize-section"
              className="pt-4 border-t border-[#E1E5DF] space-y-4"
            >
              <h4 className="text-sm font-bold text-[#162E2A]">
                بيانات المستند وتأكيد الحفظ
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                <div className="sm:col-span-2 min-w-0">
                  <label
                    htmlFor={`scanner-doc-title-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    عنوان المستند <span className="text-[#A4262C]">*</span>
                  </label>
                  <input
                    id={`scanner-doc-title-${matterId}`}
                    data-testid="scanner-doc-title-input"
                    type="text"
                    required
                    maxLength={200}
                    value={docTitle}
                    onChange={(e) => {
                      setDocTitle(e.target.value);
                      if (titleError) setTitleError(null);
                    }}
                    disabled={metadataLocked}
                    placeholder="مثال: حافظة مستندات جلسة المرافعة"
                    className={SCANNER_INPUT_CLASS}
                  />
                  {titleError && (
                    <p role="alert" className="text-xs text-[#A4262C] mt-1 font-medium">
                      {titleError}
                    </p>
                  )}
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-doc-type-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    نوع المستند
                  </label>
                  <select
                    id={`scanner-doc-type-${matterId}`}
                    data-testid="scanner-doc-type-select"
                    value={docType}
                    onChange={(e) => setDocType(e.target.value as DocumentType)}
                    disabled={metadataLocked}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {DOCUMENT_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-doc-date-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    تاريخ المستند (اختياري)
                  </label>
                  <input
                    id={`scanner-doc-date-${matterId}`}
                    data-testid="scanner-doc-date-input"
                    type="date"
                    dir="ltr"
                    value={docDate}
                    onChange={(e) => setDocDate(e.target.value)}
                    disabled={metadataLocked}
                    className={SCANNER_INPUT_CLASS}
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-original-presence-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    حالة الأصل الورقي
                  </label>
                  <select
                    id={`scanner-original-presence-${matterId}`}
                    data-testid="scanner-doc-original-presence-select"
                    value={originalPresent}
                    onChange={(e) =>
                      setOriginalPresent(e.target.value as DocumentOriginalPresence)
                    }
                    disabled={metadataLocked}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {ORIGINAL_PRESENCE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-original-location-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    مكان حفظ الأصل الورقي (اختياري)
                  </label>
                  <input
                    id={`scanner-original-location-${matterId}`}
                    data-testid="scanner-doc-original-location-input"
                    type="text"
                    maxLength={300}
                    value={originalLocation}
                    onChange={(e) => setOriginalLocation(e.target.value)}
                    disabled={metadataLocked}
                    placeholder="مثال: دولاب القضايا — ملف رقم 12"
                    className={SCANNER_INPUT_CLASS}
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor={`scanner-sensitivity-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    درجة الحساسية
                  </label>
                  <select
                    id={`scanner-sensitivity-${matterId}`}
                    data-testid="scanner-doc-sensitivity-select"
                    value={sensitivity}
                    onChange={(e) => setSensitivity(e.target.value as DocumentSensitivity)}
                    disabled={metadataLocked}
                    className={SCANNER_INPUT_CLASS}
                  >
                    {SENSITIVITY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-2 min-w-0">
                  <label
                    htmlFor={`scanner-description-${matterId}`}
                    className="block text-xs font-semibold text-[#586B65] mb-1"
                  >
                    ملاحظات إضافية (اختياري)
                  </label>
                  <textarea
                    id={`scanner-description-${matterId}`}
                    data-testid="scanner-doc-description-input"
                    rows={2}
                    maxLength={2000}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    disabled={metadataLocked}
                    className={SCANNER_INPUT_CLASS}
                  />
                </div>
              </div>

              {/* Pre-save Summary Card */}
              <div
                data-testid="scanner-save-summary"
                className="rounded-[10px] bg-[#F7F8F5] border border-[#E1E5DF] p-4 space-y-2 text-xs text-[#182E2A]"
              >
                <p className="font-bold text-sm text-[#162E2A]">ملخص الحفظ قبل الاعتماد</p>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5">
                  <div className="min-w-0">
                    <dt className="text-[#586B65]">المستند:</dt>
                    <dd className={`font-semibold ${SCANNER_MESSAGE_CLASS}`}>
                      {docTitle.trim() || 'لم يُكتب عنوان بعد'}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[#586B65]">النوع:</dt>
                    <dd className="font-semibold">{DOCUMENT_TYPE_LABELS_AR[docType]}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[#586B65]">عدد الصفحات:</dt>
                    <dd className="font-semibold">{toArabicDigits(sortedPages.length)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[#586B65]">ملف الشغل المستهدف:</dt>
                    <dd className={`font-semibold ${SCANNER_MESSAGE_CLASS}`}>
                      <bdi dir="ltr">{activeJob.matterFileCode}</bdi> — {activeJob.matterTitle}
                    </dd>
                  </div>
                  {selectedProceedingLabel && (
                    <div className="sm:col-span-2 min-w-0">
                      <dt className="text-[#586B65]">القضية القضائية:</dt>
                      <dd className={`font-semibold ${SCANNER_MESSAGE_CLASS}`}>
                        <bdi>{selectedProceedingLabel}</bdi>
                      </dd>
                    </div>
                  )}
                </dl>
                <p className="pt-2 border-t border-[#E1E5DF] text-[#805C24] font-semibold">
                  ملاحظة: {UNSCANNED_POLICY_DETAIL_AR}
                </p>
              </div>

              {/* Duplicate Checksum Warning */}
              {duplicateMatches.length > 0 && (
                <div
                  data-testid="scanner-duplicate-warning"
                  role="alert"
                  className="rounded-[10px] bg-[#FBF3DF] border border-[#EACA88] p-4 space-y-3 text-xs text-[#805C24]"
                >
                  <p className="font-bold text-sm">
                    تنبيه: تم العثور على مستندات مطابقة لنفس البصمة الرقمية
                  </p>
                  <ul className="space-y-1 list-disc pr-5">
                    {duplicateMatches.map((m) => (
                      <li key={m.versionId} className={SCANNER_MESSAGE_CLASS}>
                        <strong>{m.title}</strong>
                        {m.matterFileCode ? (
                          <>
                            {' '}
                            — <bdi dir="ltr">{m.matterFileCode}</bdi>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="scanner-confirm-duplicate-button"
                      disabled={isBusy}
                      onClick={() => void executeFinalize(true)}
                      className={SCANNER_PRIMARY_BUTTON_CLASS}
                    >
                      حفظ كنسخة مستقلة رغم التشابه
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleCancelJob()}
                      className={SCANNER_DANGER_BUTTON_CLASS}
                    >
                      إلغاء جلسة المسح
                    </button>
                  </div>
                </div>
              )}

              {/* Explicit Confirmation Checkbox */}
              <label className="flex items-start gap-2.5 min-h-[44px] px-3 py-2.5 rounded-[9px] border border-[#B6C7BF] bg-white text-sm text-[#182E2A] cursor-pointer focus-within:ring-2 focus-within:ring-[#15594B]">
                <input
                  data-testid="scanner-confirm-checkbox"
                  type="checkbox"
                  aria-describedby={shortfalls.length ? `scanner-shortfall-${matterId}` : undefined}
                  checked={confirmedReview}
                  onChange={(e) => setConfirmedReview(e.target.checked)}
                  disabled={metadataLocked}
                  className="w-4 h-4 mt-1 shrink-0 accent-[#15594B]"
                />
                <span className="leading-relaxed">
                  أؤكد مراجعة جميع الصفحات وترتيبها وصحة الملف المستهدف
                  {shortfalls.length > 0 && (
                    <strong className="block text-[#805C24]">وراجعت تنبيه نقص الأوراق</strong>
                  )}
                </span>
              </label>

              {/* Finalize CTA */}
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  data-testid="scanner-finalize-button"
                  disabled={
                    isBusy ||
                    !confirmedReview ||
                    sortedPages.length === 0 ||
                    !docTitle.trim() ||
                    duplicateMatches.length > 0
                  }
                  onClick={() => void executeFinalize(false)}
                  className={SCANNER_PRIMARY_BUTTON_CLASS}
                >
                  <IconCheck className="w-4 h-4" />
                  <span>{isFinalizing ? 'جارٍ حفظ المستند...' : 'تأكيد وحفظ المستند'}</span>
                </button>
                <span className="text-xs text-[#586B65]">
                  تُحفظ الصفحات المؤقتة في الذاكرة الخاصة للجلسة فقط ولا تُخزّن على المتصفح.
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
